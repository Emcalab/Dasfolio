"""Safe, strictly lossless metadata-only original-file rotation
(JPEG, non-animated WebP, single-track MP4/MOV/M4V) with atomic staging,
durable crash-recovery journal, fsync barriers, face bbox/crop sync, and cache refresh.
"""
from __future__ import annotations

import errno
import json
import logging
import os
import shutil
import stat as stat_mod
import subprocess
import sys
import tempfile
from contextlib import ExitStack, contextmanager
from pathlib import Path
from typing import Any, Callable
from uuid import uuid4

from fastapi import HTTPException
from PIL import Image, ImageOps

from .db import utcnow_iso
from .media_utils import (
    compute_fast_hash,
    compute_full_sha256,
    extract_video_metadata_ffprobe,
    find_binary,
    generate_webp_image,
)
from .original_metadata import check_file, identity
from .volumes import (
    get_storage_preview_cache_dir,
    get_storage_thumb_dir,
    resolve_storage_mount,
)

logger = logging.getLogger(__name__)

# Strictly metadata-only lossless formats (zero pixel re-encoding, preserves ACL/xattrs & stream data).
EXIF_PHOTO_EXTS = frozenset({".jpg", ".jpeg", ".webp"})
VIDEO_ROTATE_EXTS = frozenset({".mp4", ".mov", ".m4v"})

_HARDLINK_UNSUPPORTED_ERRNOS = frozenset(
    {
        errno.EPERM,
        errno.ENOTSUP,
        getattr(errno, "EOPNOTSUPP", errno.ENOTSUP),
        errno.EXDEV,
    }
)

# Exact dihedral D4 mapping for 90° clockwise rotation across all 8 EXIF orientations,
# verified against PIL.ImageOps.exif_transpose.
EXIF_CW_90_MAP: dict[int, int] = {
    1: 6,
    2: 7,
    3: 8,
    4: 5,
    5: 2,
    6: 3,
    7: 4,
    8: 1,
}


def normalize_rotation_degrees(degrees: int) -> int:
    """Normalize clockwise rotation degrees into {90, 180, 270} (accepts -90 as 270)."""
    if degrees == -90:
        return 270
    if degrees in (90, 180, 270):
        return degrees
    raise HTTPException(
        status_code=422,
        detail="회전 각도는 90, -90, 180, 270 중 하나여야 합니다.",
    )


def rotate_exif_orientation(current: int, cw_degrees: int) -> int:
    """Compose an existing EXIF orientation (1..8) with a clockwise rotation."""
    orient = current if current in EXIF_CW_90_MAP else 1
    steps = (normalize_rotation_degrees(cw_degrees) // 90) % 4
    for _ in range(steps):
        orient = EXIF_CW_90_MAP[orient]
    return orient


def rotate_bbox_normalized(
    x: float,
    y: float,
    w: float,
    h: float,
    cw_degrees: int,
) -> tuple[float, float, float, float]:
    """Rotate a normalized [0, 1] bounding box clockwise by 90 / 180 / 270 degrees."""
    deg = normalize_rotation_degrees(cw_degrees)
    if deg == 90:
        nx, ny, nw, nh = 1.0 - (y + h), x, h, w
    elif deg == 180:
        nx, ny, nw, nh = 1.0 - (x + w), 1.0 - (y + h), w, h
    else:  # 270 (90 CCW)
        nx, ny, nw, nh = y, 1.0 - (x + w), h, w
    nx = max(0.0, min(1.0, nx))
    ny = max(0.0, min(1.0, ny))
    nw = max(0.0, min(1.0 - nx, nw))
    nh = max(0.0, min(1.0 - ny, nh))
    return nx, ny, nw, nh


def is_rotatable_original(media_type: str, rel_path: str) -> bool:
    ext = Path(rel_path).suffix.lower()
    if media_type == "photo":
        return ext in EXIF_PHOTO_EXTS
    if media_type == "video":
        return ext in VIDEO_ROTATE_EXTS
    return False


_FSYNC_UNSUPPORTED_ERRNOS = frozenset(
    {
        errno.EINVAL,
        errno.ENOTSUP,
        getattr(errno, "EOPNOTSUPP", errno.ENOTSUP),
        errno.EROFS,
    }
)


def _fsync_file(path: Path) -> None:
    try:
        fd = os.open(str(path), os.O_RDWR)
    except OSError:
        fd = os.open(str(path), os.O_RDONLY)
    try:
        os.fsync(fd)
    except OSError as exc:
        if exc.errno not in _FSYNC_UNSUPPORTED_ERRNOS:
            raise
    finally:
        os.close(fd)


def _fsync_dir(dir_path: Path) -> None:
    fd = os.open(str(dir_path), os.O_RDONLY)
    try:
        os.fsync(fd)
    except OSError as exc:
        if exc.errno not in _FSYNC_UNSUPPORTED_ERRNOS:
            raise
    finally:
        os.close(fd)


def _copy_preserving_metadata(src: Path, dst: Path) -> None:
    if sys.platform == "darwin":
        subprocess.run(["/bin/cp", "-p", str(src), str(dst)], check=True, capture_output=True)
    else:
        shutil.copy2(src, dst)


def _create_verified_backup(path: Path, backup: Path, expected_sha256: str) -> bool:
    """Create a crash-safe backup of `path` at `backup` (hardlink first, verified copy on exFAT).

    Returns True if a hardlink was created, False if a verified copy was created.
    """
    try:
        os.link(path, backup)
        return True
    except OSError as exc:
        if exc.errno not in _HARDLINK_UNSUPPORTED_ERRNOS:
            raise
    # Filesystem does not support hardlinks (e.g., exFAT DAS volume): copy exclusively and verify hash
    tmp_bak = backup.with_name(f"{backup.name}.part")
    try:
        fd = os.open(str(tmp_bak), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.close(fd)
        tmp_bak.unlink()
        _copy_preserving_metadata(path, tmp_bak)
        if compute_full_sha256(tmp_bak) != expected_sha256:
            raise HTTPException(status_code=409, detail="백업 파일 무결성 검증에 실패했습니다.")
        _fsync_file(tmp_bak)
        os.replace(tmp_bak, backup)
        _fsync_dir(backup.parent)
        return False
    except BaseException:
        tmp_bak.unlink(missing_ok=True)
        backup.unlink(missing_ok=True)
        raise


def _run_exiftool(tool: str, *args: str) -> bytes:
    proc = subprocess.run(
        [tool, "-config", "", *args],
        capture_output=True,
        timeout=30,
        check=True,
    )
    return proc.stdout


def _rotate_exif_photo_copy(
    copy_path: Path, cw_degrees: int
) -> tuple[int, int, int]:
    tool = find_binary("exiftool")
    if not tool:
        raise HTTPException(status_code=503, detail="서버에 ExifTool이 필요합니다.")

    with Image.open(copy_path) as before_im:
        if getattr(before_im, "is_animated", False) or getattr(before_im, "n_frames", 1) > 1:
            raise HTTPException(
                status_code=422,
                detail="애니메이션 WebP/이미지는 원본 무손실 회전을 지원하지 않습니다.",
            )
        before_tr = ImageOps.exif_transpose(before_im)
        before_w, before_h = before_tr.size

    info = json.loads(
        _run_exiftool(
            tool, "-j", "-n", "-FileType", "-IFD0:Orientation", "-Orientation", str(copy_path)
        )
    )[0]
    _family_map = {"JPEG": "JPEG", "WEBP": "WEBP", "EXTENDED WEBP": "WEBP"}
    ftype = _family_map.get(str(info.get("FileType") or "").upper())
    if not ftype:
        raise HTTPException(status_code=422, detail="지원하지 않는 이미지 파일 형식입니다.")

    raw_orient = info.get("Orientation")
    try:
        cur_orient = int(raw_orient) if raw_orient is not None else 1
    except (TypeError, ValueError):
        cur_orient = 1
    next_orient = rotate_exif_orientation(cur_orient, cw_degrees)

    # Set authoritative IFD0 Orientation and clear conflicting XMP orientation if any
    _run_exiftool(
        tool,
        "-overwrite_original_in_place",
        f"-IFD0:Orientation#={next_orient}",
        "-XMP-tiff:Orientation=",
        "-n",
        str(copy_path),
    )

    verify = json.loads(
        _run_exiftool(tool, "-j", "-n", "-FileType", "-Orientation", str(copy_path))
    )[0]
    if _family_map.get(str(verify.get("FileType") or "").upper()) != ftype:
        raise HTTPException(status_code=422, detail="이미지 파일 형식 검증에 실패했습니다.")
    if int(verify.get("Orientation") or 0) != next_orient:
        raise HTTPException(status_code=422, detail="이미지 회전 메타데이터 검증에 실패했습니다.")

    with Image.open(copy_path) as opened:
        tr = ImageOps.exif_transpose(opened)
        after_w, after_h = tr.size
    expected_size = (before_h, before_w) if cw_degrees in (90, 270) else (before_w, before_h)
    if (after_w, after_h) != expected_size:
        raise HTTPException(status_code=422, detail="회전 후 이미지 해상도 검증에 실패했습니다.")
    return after_w, after_h, next_orient


def _count_video_streams(path: Path) -> int:
    ffprobe = find_binary("ffprobe")
    if not ffprobe:
        raise HTTPException(
            status_code=503,
            detail="동영상 원본 무손실 회전을 검증하려면 서버에 ffprobe가 필요합니다.",
        )
    try:
        proc = subprocess.run(
            [
                ffprobe,
                "-v",
                "error",
                "-select_streams",
                "v",
                "-show_entries",
                "stream=index",
                "-of",
                "json",
                str(path),
            ],
            capture_output=True,
            text=True,
            timeout=15,
            check=True,
        )
        data = json.loads(proc.stdout or "{}")
        return len(data.get("streams") or [])
    except Exception as exc:
        raise HTTPException(
            status_code=422,
            detail="동영상 스트림 구조를 확인할 수 없어 원본 회전을 중단했습니다.",
        ) from exc


def _rotate_video_copy(
    copy_path: Path, cw_degrees: int, cur_w: int | None, cur_h: int | None
) -> tuple[int | None, int | None, int]:
    tool = find_binary("exiftool")
    if not tool:
        raise HTTPException(status_code=503, detail="서버에 ExifTool이 필요합니다.")

    v_streams = _count_video_streams(copy_path)
    if v_streams != 1:
        raise HTTPException(
            status_code=422,
            detail="단일 비디오 트랙 MP4·MOV 동영상만 원본 무손실 회전을 지원합니다.",
        )

    info = json.loads(_run_exiftool(tool, "-j", "-n", "-FileType", "-Rotation", str(copy_path)))[0]
    ftype = str(info.get("FileType") or "").upper()
    if ftype not in ("MP4", "MOV", "M4V", "QUICKTIME"):
        raise HTTPException(status_code=422, detail="지원하지 않는 동영상 파일 형식입니다.")

    raw_rot = info.get("Rotation")
    if raw_rot is not None:
        try:
            rot_float = float(raw_rot)
        except (TypeError, ValueError):
            raise HTTPException(status_code=422, detail="동영상 회전 각도를 해석할 수 없습니다.")
        if abs((rot_float % 90.0)) > 0.01 and abs(90.0 - (rot_float % 90.0)) > 0.01:
            raise HTTPException(
                status_code=422,
                detail="90° 단위가 아닌 회전 각도가 포함된 동영상은 지원하지 않습니다.",
            )
        cur_rot = int(round(rot_float)) % 360
    else:
        cur_rot = 0

    next_rot = (cur_rot + cw_degrees) % 360

    _run_exiftool(
        tool,
        "-overwrite_original_in_place",
        f"-Rotation={next_rot}",
        "-n",
        str(copy_path),
    )

    verify = json.loads(_run_exiftool(tool, "-j", "-n", "-FileType", "-Rotation", str(copy_path)))[0]
    if str(verify.get("FileType") or "").upper() != ftype:
        raise HTTPException(status_code=422, detail="동영상 형식 검증에 실패했습니다.")
    v_raw = verify.get("Rotation")
    if v_raw is None:
        raise HTTPException(status_code=422, detail="동영상 회전 메타데이터 검증에 실패했습니다.")
    v_rot = int(round(float(v_raw))) % 360
    if v_rot != next_rot:
        raise HTTPException(status_code=422, detail="동영상 회전 메타데이터 검증에 실패했습니다.")

    # Read actual resulting display dimensions from rotated video via ffprobe when available
    meta = extract_video_metadata_ffprobe(copy_path)
    if meta.get("width") and meta.get("height"):
        raw_w, raw_h = int(meta["width"]), int(meta["height"])
        if next_rot in (90, 270):
            return raw_h, raw_w, 1
        return raw_w, raw_h, 1
    if cw_degrees in (90, 270) and cur_w and cur_h:
        return int(cur_h), int(cur_w), 1
    return (int(cur_w) if cur_w else None), (int(cur_h) if cur_h else None), 1


def _assert_not_symlink_and_matches(
    path: Path,
    root: Path,
    row: dict[str, Any],
    fingerprint: tuple[int, int, int],
) -> None:
    lst = os.lstat(path)
    if stat_mod.S_ISLNK(lst.st_mode) or not stat_mod.S_ISREG(lst.st_mode):
        raise HTTPException(status_code=409, detail="원본 파일이 심볼릭 링크로 변경되었습니다.")
    if fingerprint != check_file(path, root, row):
        raise HTTPException(status_code=409, detail="저장소 또는 원본이 변경되었습니다.")


def _assert_post_backup_matches(
    path: Path,
    root: Path,
    row: dict[str, Any],
    expected: tuple[int, int, int, int],
) -> None:
    lst = os.lstat(path)
    if stat_mod.S_ISLNK(lst.st_mode) or not stat_mod.S_ISREG(lst.st_mode):
        raise HTTPException(status_code=409, detail="원본 파일이 심볼릭 링크로 변경되었습니다.")
    if (
        path.resolve() != path
        or not path.is_relative_to(root)
        or lst.st_size != row["file_size"]
        or lst.st_mtime_ns != row["mtime_ns"]
        or not os.access(path, os.W_OK)
        or (lst.st_dev, lst.st_ino, lst.st_ctime_ns, lst.st_nlink) != expected
    ):
        raise HTTPException(status_code=409, detail="저장소 또는 원본이 변경되었습니다.")


@contextmanager
def staged_rotate(
    db: Any,
    root_path: str | Path,
    row: dict[str, Any],
    degrees: int,
    cancelled,
):
    """Stage a strictly lossless metadata-only original rotation with crash-recovery journal."""
    cw_degrees = normalize_rotation_degrees(degrees)
    media_type = str(row["media_type"])
    rel_path = str(row["rel_path"])
    ext = Path(rel_path).suffix.lower()

    if not is_rotatable_original(media_type, rel_path):
        raise HTTPException(
            status_code=422,
            detail="원본 무손실 회전은 JPEG·WebP 사진과 MP4·MOV 동영상을 지원합니다. (PNG·HEIC·RAW는 픽셀 재인코딩·HDR 보호를 위해 제외)",
        )

    root = Path(root_path).resolve(strict=True)
    path = root / rel_path
    backup_name = f".dasfolio-rot-{row['id']}-{uuid4().hex}.bak"
    backup = path.with_name(backup_name)
    backup_created = False
    committed = False
    journal_id: int | None = None
    old_sha: str | None = None
    post_backup_fp: tuple[int, int, int, int] | None = None

    try:
        fingerprint = check_file(path, root, row)
        with tempfile.TemporaryDirectory(dir=path.parent, prefix=".dasfolio-rot-") as folder:
            copy = Path(folder) / f"media{ext}"
            _copy_preserving_metadata(path, copy)
            old_fast = compute_fast_hash(copy)
            old_sha = compute_full_sha256(copy)
            if (row.get("fast_hash") and old_fast != row["fast_hash"]) or (
                row.get("full_sha256") and old_sha != row["full_sha256"]
            ):
                raise HTTPException(
                    status_code=409,
                    detail="원본이 변경되었습니다. 다시 인덱싱해 주세요.",
                )

            if media_type == "photo" and ext in EXIF_PHOTO_EXTS:
                new_w, new_h, new_orient = _rotate_exif_photo_copy(copy, cw_degrees)
            else:
                new_w, new_h, new_orient = _rotate_video_copy(
                    copy, cw_degrees, row.get("width"), row.get("height")
                )

            old_st, new_st = path.stat(), copy.stat()
            if (old_st.st_uid, old_st.st_gid, old_st.st_mode) != (
                new_st.st_uid,
                new_st.st_gid,
                new_st.st_mode,
            ):
                raise HTTPException(
                    status_code=409,
                    detail="파일 소유자와 권한을 유지할 수 없습니다.",
                )

            _fsync_file(copy)
            fast = compute_fast_hash(copy)
            full = compute_full_sha256(copy)

            def prepare_journal_and_backup() -> None:
                nonlocal backup_created, journal_id, post_backup_fp
                if cancelled.is_set():
                    raise HTTPException(status_code=409, detail="저장소 작업이 취소되었습니다.")
                _assert_not_symlink_and_matches(path, root, row, fingerprint)
                # Write WAL journal row BEFORE creating backup so even a crash mid-backup is tracked
                with db.write() as jconn:
                    jcur = jconn.execute(
                        """
                        INSERT INTO original_mutation_journal
                            (media_id, storage_id, rel_path, backup_name, old_sha256, new_sha256, state, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
                        """,
                        (
                            int(row["id"]),
                            int(row["storage_id"]),
                            rel_path,
                            backup_name,
                            old_sha,
                            full,
                            utcnow_iso(),
                        ),
                    )
                    journal_id = int(jcur.lastrowid)
                used_hardlink = _create_verified_backup(path, backup, old_sha)
                backup_created = True
                post_lst = os.lstat(path)
                expected_nlink = 2 if used_hardlink else 1
                if (
                    stat_mod.S_ISLNK(post_lst.st_mode)
                    or not stat_mod.S_ISREG(post_lst.st_mode)
                    or post_lst.st_dev != fingerprint[0]
                    or post_lst.st_ino != fingerprint[1]
                    or post_lst.st_size != row["file_size"]
                    or post_lst.st_mtime_ns != row["mtime_ns"]
                    or post_lst.st_nlink != expected_nlink
                ):
                    raise HTTPException(status_code=409, detail="저장소 또는 원본이 변경되었습니다.")
                post_backup_fp = (
                    post_lst.st_dev,
                    post_lst.st_ino,
                    post_lst.st_ctime_ns,
                    post_lst.st_nlink,
                )

            def apply(conn, current, rollback) -> dict[str, Any]:
                replaced = False
                if cancelled.is_set() or identity(row) != identity(current) or post_backup_fp is None:
                    raise HTTPException(
                        status_code=409,
                        detail="저장소 또는 원본이 변경되었습니다.",
                    )
                _assert_post_backup_matches(path, root, row, post_backup_fp)
                try:
                    os.replace(copy, path)
                    replaced = True
                    rollback.callback(_fsync_dir, path.parent)
                    rollback.callback(os.replace, backup, path)
                    _fsync_dir(path.parent)
                finally:
                    if not replaced and backup.exists():
                        backup.unlink(missing_ok=True)

                stat = path.stat()
                now = utcnow_iso()
                w_val = new_w if new_w is not None else current["width"]
                h_val = new_h if new_h is not None else current["height"]
                conn.execute(
                    """
                    UPDATE media_items
                    SET file_size = ?, mtime_ns = ?, fast_hash = ?, full_sha256 = ?,
                        width = ?, height = ?, orientation = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        stat.st_size,
                        stat.st_mtime_ns,
                        fast,
                        full,
                        w_val,
                        h_val,
                        new_orient,
                        now,
                        row["id"],
                    ),
                )

                # Mark journal committed inside main DB transaction; only delete row AFTER backup unlink
                if journal_id is not None:
                    conn.execute(
                        "UPDATE original_mutation_journal SET state = 'committed' WHERE id = ?",
                        (journal_id,),
                    )

                # Rotate stored face/pet bounding boxes (both display bbox and body_bbox) so overlays & preservation stay aligned
                face_rows = conn.execute(
                    """
                    SELECT id, bbox_x, bbox_y, bbox_w, bbox_h,
                           body_bbox_x, body_bbox_y, body_bbox_w, body_bbox_h
                    FROM face_detections WHERE media_id = ?
                    """,
                    (row["id"],),
                ).fetchall()
                updated_faces: list[tuple[int, float, float, float, float]] = []
                for fr in face_rows:
                    nx, ny, nw, nh = rotate_bbox_normalized(
                        float(fr["bbox_x"]),
                        float(fr["bbox_y"]),
                        float(fr["bbox_w"]),
                        float(fr["bbox_h"]),
                        cw_degrees,
                    )
                    if (
                        fr["body_bbox_x"] is not None
                        and fr["body_bbox_y"] is not None
                        and fr["body_bbox_w"] is not None
                        and fr["body_bbox_h"] is not None
                    ):
                        bnx, bny, bnw, bnh = rotate_bbox_normalized(
                            float(fr["body_bbox_x"]),
                            float(fr["body_bbox_y"]),
                            float(fr["body_bbox_w"]),
                            float(fr["body_bbox_h"]),
                            cw_degrees,
                        )
                    else:
                        bnx = bny = bnw = bnh = None
                    conn.execute(
                        """
                        UPDATE face_detections
                        SET bbox_x = ?, bbox_y = ?, bbox_w = ?, bbox_h = ?,
                            body_bbox_x = ?, body_bbox_y = ?, body_bbox_w = ?, body_bbox_h = ?
                        WHERE id = ?
                        """,
                        (nx, ny, nw, nh, bnx, bny, bnw, bnh, fr["id"]),
                    )
                    updated_faces.append((int(fr["id"]), nx, ny, nw, nh))

                from .mobile_backup import record_presence_event

                record_presence_event(
                    conn,
                    media_id=int(row["id"]),
                    storage_id=int(row["storage_id"]),
                    event_type="sha_confirmed",
                    file_size=stat.st_size,
                    full_sha256=full,
                )
                return {
                    "path": path,
                    "media_type": media_type,
                    "file_size": stat.st_size,
                    "width": w_val,
                    "height": h_val,
                    "orientation": new_orient,
                    "mtime_ns": stat.st_mtime_ns,
                    "updated_at": now,
                    "faces": updated_faces,
                    "cw_degrees": cw_degrees,
                }

            def mark_committed() -> None:
                nonlocal committed
                committed = True

            yield prepare_journal_and_backup, apply, mark_committed
    except HTTPException:
        raise
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        raise HTTPException(
            status_code=409,
            detail="원본 회전에 실패했습니다. 파일 형식과 저장소 공간·쓰기 권한을 확인해 주세요.",
        ) from exc
    finally:
        if committed:
            backup_cleaned = True
            if backup_created:
                try:
                    backup.unlink(missing_ok=True)
                    _fsync_dir(path.parent)
                except OSError:
                    backup_cleaned = False
                    logger.warning("Failed to remove rotation backup file %s; keeping journal row", backup)
            if backup_cleaned and journal_id is not None:
                try:
                    with db.write() as jconn:
                        jconn.execute(
                            "DELETE FROM original_mutation_journal WHERE id = ?",
                            (journal_id,),
                        )
                except Exception:
                    logger.warning("Failed to delete committed journal row %s", journal_id, exc_info=True)
        else:
            # Clean up unused backup & journal entry ONLY after positive verification that live file == old_sha
            try:
                live_ok = (
                    path.is_file()
                    and not path.is_symlink()
                    and bool(old_sha)
                    and compute_full_sha256(path) == old_sha
                )
                if backup_created and backup.exists():
                    if live_ok:
                        backup.unlink(missing_ok=True)
                        _fsync_dir(path.parent)
                        if journal_id is not None:
                            with db.write() as jconn:
                                jconn.execute(
                                    "DELETE FROM original_mutation_journal WHERE id = ?",
                                    (journal_id,),
                                )
                    else:
                        logger.error(
                            "Rotation rollback could not verify live file == old_sha; preserving backup %s and journal %s",
                            backup,
                            journal_id,
                        )
                elif journal_id is not None and not backup.exists() and live_ok:
                    with db.write() as jconn:
                        jconn.execute(
                            "DELETE FROM original_mutation_journal WHERE id = ?",
                            (journal_id,),
                        )
            except Exception:
                logger.warning("Cleanup after aborted rotation failed for %s", backup, exc_info=True)


def reconcile_pending_rotations(db: Any, storage_coord: Any | None = None) -> int:
    """Recover or clean up any rotation journal entries interrupted by crash/power loss."""
    recovered = 0
    try:
        with db.read() as conn:
            pending = [
                dict(r)
                for r in conn.execute(
                    """
                    SELECT * FROM original_mutation_journal
                    WHERE state IN ('pending', 'committed')
                    ORDER BY id ASC
                    """
                ).fetchall()
            ]
    except Exception:
        return 0

    for entry in pending:
        try:
            lock_ctx = (
                storage_coord.get_preview_lock(int(entry["media_id"]))
                if storage_coord is not None
                else ExitStack()
            )
            with lock_ctx:
                with db.read() as conn:
                    st_row = conn.execute(
                        "SELECT * FROM storages WHERE id = ?", (entry["storage_id"],)
                    ).fetchone()
                    m_row = conn.execute(
                        "SELECT full_sha256 FROM media_items WHERE id = ?", (entry["media_id"],)
                    ).fetchone()
                if not st_row:
                    logger.warning(
                        "[rotation-recovery] Storage %s missing for journal %s; preserving entry",
                        entry["storage_id"],
                        entry["id"],
                    )
                    continue
                online, root_abs, _ = resolve_storage_mount(dict(st_row))
                if not online:
                    continue
                root = Path(root_abs).resolve(strict=True)
                path = root / entry["rel_path"]
                backup = path.with_name(entry["backup_name"])
                if not path.is_relative_to(root) or not backup.is_relative_to(root):
                    continue

                db_sha = m_row["full_sha256"] if m_row else None
                live_sha = compute_full_sha256(path) if path.is_file() and not path.is_symlink() else None
                resolved = False

                is_committed = entry["state"] == "committed" or db_sha == entry["new_sha256"]
                if is_committed:
                    if live_sha == entry["new_sha256"]:
                        # Commit succeeded and live file verified to match new_sha256; remove leftover backup
                        backup.unlink(missing_ok=True)
                        _fsync_dir(path.parent)
                        resolved = True
                    else:
                        logger.error(
                            "[rotation-recovery] Committed entry %s live hash != new_sha256; preserving backup & journal",
                            entry["id"],
                        )
                elif live_sha == entry["new_sha256"] and backup.is_file() and not backup.is_symlink():
                    # Crash happened after os.replace but before DB commit; restore original from verified backup
                    if compute_full_sha256(backup) == entry["old_sha256"]:
                        os.replace(backup, path)
                        _fsync_dir(path.parent)
                        recovered += 1
                        resolved = True
                        logger.warning(
                            "[rotation-recovery] Restored interrupted rotation for media %s from backup",
                            entry["media_id"],
                        )
                    else:
                        logger.error(
                            "[rotation-recovery] Backup hash mismatch for media %s; preserving journal %s",
                            entry["media_id"],
                            entry["id"],
                        )
                elif live_sha == entry["old_sha256"]:
                    # Pending entry interrupted before os.replace (or rolled back); clean up stale backup/hardlink
                    backup.unlink(missing_ok=True)
                    _fsync_dir(path.parent)
                    resolved = True
                else:
                    logger.warning(
                        "[rotation-recovery] Unrecognized state for media %s (live=%s, backup_exists=%s); keeping journal %s",
                        entry["media_id"],
                        bool(live_sha),
                        backup.exists(),
                        entry["id"],
                    )

                if resolved:
                    with db.write() as conn:
                        conn.execute("DELETE FROM original_mutation_journal WHERE id = ?", (entry["id"],))
        except Exception:
            logger.warning(
                "[rotation-recovery] Deferred journal entry %s", entry.get("id"), exc_info=True
            )
    return recovered


def _safe_resolve_under(base: Path, target: Path) -> Path | None:
    try:
        base_res = base.resolve()
        if target.is_symlink():
            return None
        resolved_parent = target.parent.resolve()
        if not resolved_parent.is_relative_to(base_res):
            return None
        return resolved_parent / target.name
    except OSError:
        return None


def refresh_rotated_caches(
    state: Any,
    media_id: int,
    storage_row: dict[str, Any],
    media_row: dict[str, Any],
    result: dict[str, Any],
    *,
    preview_locked: bool = False,
) -> bool:
    """Regenerate cached thumb, invalidate cached preview, and rebuild upright face crops.

    Returns True if all derivative refreshes succeeded, False if any derivative failed
    (never raises so an already-committed original mutation is never reported as failed).
    """
    ok = True
    src_path: Path = result["path"]
    media_type: str = result["media_type"]
    cw_degrees: int = result["cw_degrees"]
    faces: list[tuple[int, float, float, float, float]] = result.get("faces") or []

    try:
        settings = state.db.get_runtime_settings()
        st_dict = dict(storage_row)
        is_online, root_abs, mount_path = resolve_storage_mount(st_dict)
        st_dict["status"] = "online" if is_online else "offline"
        st_dict["root_abs_path"] = root_abs
        st_dict["last_mount_path"] = mount_path

        # 1. Regenerate thumbnail in place (unlink stale thumb if regeneration fails)
        thumb_rel = media_row.get("thumb_rel_path")
        if thumb_rel:
            if media_row.get("thumb_location") == "das":
                thumb_base, _ = get_storage_thumb_dir(
                    st_dict,
                    state.bootstrap.local_thumb_dir,
                    "das",
                    strict_das_readonly=settings.strict_das_readonly,
                )
            else:
                thumb_base = Path(state.bootstrap.local_thumb_dir).expanduser()
            safe_thumb = _safe_resolve_under(thumb_base, thumb_base / thumb_rel)
            if safe_thumb is not None:
                try:
                    generate_webp_image(src_path, safe_thumb, media_type, max_edge=400, quality=80)
                except Exception:
                    ok = False
                    logger.warning("Failed to regenerate rotated thumbnail for media %s", media_id, exc_info=True)
                    try:
                        safe_thumb.unlink(missing_ok=True)
                    except OSError:
                        pass

        # 2. Invalidate cached 1920px preview in both configured & local preview cache dirs
        preview_base, _ = get_storage_preview_cache_dir(
            st_dict,
            state.bootstrap.local_preview_dir,
            settings.default_preview_location,
            strict_das_readonly=settings.strict_das_readonly,
        )
        local_preview_base = Path(state.bootstrap.local_preview_dir).expanduser()
        bucket = f"{media_id // 1000:04d}"
        preview_rel = f"{bucket}/{media_id}_1920.webp"

        def _unlink_preview() -> None:
            nonlocal ok
            for base in (preview_base, local_preview_base):
                safe_p = _safe_resolve_under(base, base / preview_rel)
                if safe_p is None:
                    continue
                try:
                    safe_p.unlink(missing_ok=True)
                except OSError:
                    ok = False

        if preview_locked:
            _unlink_preview()
        else:
            with state.storage_coord.get_preview_lock(media_id):
                _unlink_preview()

        # 3. Rebuild upright face crops directly from rotated original (zero cumulative WebP loss)
        if faces:
            faces_dir = Path(state.bootstrap.local_thumb_dir).expanduser() / "faces"
            faces_dir.mkdir(parents=True, exist_ok=True)
            transpose_op = {
                90: Image.Transpose.ROTATE_270,
                180: Image.Transpose.ROTATE_180,
                270: Image.Transpose.ROTATE_90,
            }[cw_degrees]

            source_img: Image.Image | None = None
            if media_type == "photo" and src_path.is_file():
                try:
                    with Image.open(src_path) as opened:
                        source_img = ImageOps.exif_transpose(opened).convert("RGB")
                except Exception:
                    source_img = None

            try:
                for fid, bx, by, bw, bh in faces:
                    crop_path = _safe_resolve_under(faces_dir, faces_dir / f"{fid}.webp")
                    if crop_path is None:
                        continue
                    tmp_crop = faces_dir / f".{fid}.{uuid4().hex}.tmp.webp"
                    try:
                        if source_img is not None:
                            sw, sh = source_img.size
                            pad_x = bw * 0.25
                            pad_y = bh * 0.25
                            x1 = max(0, int((bx - pad_x) * sw))
                            y1 = max(0, int((by - pad_y) * sh))
                            x2 = min(sw, int((bx + bw + pad_x) * sw))
                            y2 = min(sh, int((by + bh + pad_y) * sh))
                            if x2 > x1 and y2 > y1:
                                cropped = source_img.crop((x1, y1, x2, y2))
                                cropped.thumbnail((256, 256), Image.Resampling.LANCZOS)
                                cropped.save(tmp_crop, format="WEBP", quality=85)
                                os.replace(tmp_crop, crop_path)
                                continue
                        if crop_path.exists():
                            with Image.open(crop_path) as cim:
                                rot = cim.transpose(transpose_op)
                                rot.save(tmp_crop, format="WEBP", quality=85)
                            os.replace(tmp_crop, crop_path)
                    except Exception:
                        ok = False
                        logger.warning("Failed to refresh face crop %s", fid, exc_info=True)
                    finally:
                        tmp_crop.unlink(missing_ok=True)
            finally:
                if source_img is not None:
                    source_img.close()
    except Exception:
        ok = False
        logger.exception("Derivative refresh error after committed rotation for media %s", media_id)
    return ok


def rotate_media_original(
    state: Any,
    media_id: int,
    degrees: int,
    *,
    client_id: str = "desktop",
    verify_access: Callable[[], None] | None = None,
    load_row: Callable[[Any, int], Any] | None = None,
) -> dict[str, Any]:
    """Shared end-to-end lossless original rotation orchestrator for desktop & mobile APIs."""
    cw_degrees = normalize_rotation_degrees(degrees)

    def _check_writable() -> None:
        if verify_access is not None:
            verify_access()
        if state.db.get_runtime_settings().strict_das_readonly:
            raise HTTPException(
                status_code=403,
                detail="저장소가 읽기 전용 모드입니다. 설정에서 읽기 전용 모드를 해제한 뒤 원본을 회전할 수 있습니다.",
            )
        if state.indexer.is_running():
            raise HTTPException(
                status_code=409,
                detail="인덱싱 완료 후 원본을 회전해 주세요.",
            )
        ai_worker = getattr(state, "ai_worker", None)
        if ai_worker is not None and callable(getattr(ai_worker, "is_running", None)) and ai_worker.is_running():
            raise HTTPException(
                status_code=409,
                detail="AI 분석 완료 후 원본을 회전해 주세요.",
            )

    def _default_load_row(conn, mid: int):
        r = conn.execute(
            "SELECT * FROM media_items WHERE id = ? AND is_missing = 0 AND hidden = 0",
            (mid,),
        ).fetchone()
        if not r:
            raise HTTPException(status_code=404, detail="미디어를 찾을 수 없습니다.")
        return r

    loader = load_row or _default_load_row

    with state.storage_coord.get_preview_lock(media_id):
        _check_writable()
        with state.db.read() as conn:
            row = dict(loader(conn, media_id))
            st_row = conn.execute(
                "SELECT * FROM storages WHERE id = ?", (row["storage_id"],)
            ).fetchone()
            if not st_row:
                raise HTTPException(status_code=404, detail="스토리지를 찾을 수 없습니다.")
            storage = dict(st_row)

        vol_uuid = (storage.get("volume_uuid") or "").strip() or None
        with ExitStack() as stack:
            cancelled = stack.enter_context(
                state.storage_coord.track_read(
                    int(row["storage_id"]), client_id, volume_uuid=vol_uuid
                )
            )
            online, root_abs, _ = resolve_storage_mount(storage)
            if not online:
                raise HTTPException(status_code=409, detail="저장소 연결을 확인해 주세요.")

            prepare_fn, apply_fn, mark_committed = stack.enter_context(
                staged_rotate(state.db, root_abs, row, cw_degrees, cancelled)
            )
            prepare_fn()
            rollback = stack.enter_context(ExitStack())
            with state.db.write() as conn:
                conn.execute("BEGIN IMMEDIATE")
                _check_writable()
                current = dict(loader(conn, media_id))
                result = apply_fn(conn, current, rollback)
            rollback.pop_all()
            mark_committed()

            cache_ok = refresh_rotated_caches(
                state,
                media_id,
                storage,
                row,
                result,
                preview_locked=True,
            )
            result["cache_refreshed"] = cache_ok

    try:
        state.db.query_cache.revisions.bump("media", "albums", "faces")
        state.broadcaster.publish(
            "media_updated",
            {"media_id": media_id, "action": "rotate", "degrees": cw_degrees},
        )
    except Exception:
        logger.warning("Post-commit notification error after rotating media %s", media_id, exc_info=True)
    return result
