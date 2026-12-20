"""Stage JPEG edits before opening the catalog write transaction."""
import json
import os
import shutil
import subprocess
import tempfile
import sys
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

from fastapi import HTTPException

from .media_utils import compute_fast_hash, compute_full_sha256, find_binary


def identity(row):
    return tuple(row[k] for k in ("storage_id", "rel_path", "file_size", "mtime_ns",
                                  "fast_hash", "full_sha256", "captured_at", "date_source"))


def check_file(path, root, row):
    stat = path.stat()
    if (path.resolve() != path or not path.is_relative_to(root) or not path.is_file()
            or stat.st_nlink != 1 or stat.st_size != row["file_size"]
            or stat.st_mtime_ns != row["mtime_ns"] or not os.access(path, os.W_OK)):
        raise HTTPException(409, "원본 경로와 쓰기 권한, 인덱싱 상태를 확인해 주세요.")
    return stat.st_dev, stat.st_ino, stat.st_ctime_ns


def tag_copy(path, stamp, place):
    tool = find_binary("exiftool")
    if not tool:
        raise HTTPException(503, "서버에 ExifTool이 필요합니다.")

    def run(*args):
        return subprocess.run([tool, "-config", "", *args, str(path)], capture_output=True,
                              timeout=20, check=True).stdout

    tags = {}
    if stamp:
        tags["EXIF:DateTimeOriginal"] = stamp[:10].replace("-", ":") + " " + stamp[11:19]
    if place:
        tags["XMP-iptcCore:Location"] = place
    run("-overwrite_original_in_place", *(f"-{key}={value}" for key, value in tags.items()))
    result = json.loads(run("-j", "-FileType", *("-" + key for key in tags)))[0]
    if result.get("FileType") != "JPEG" or any(
            str(result.get(k.split(":")[1], "")) != v for k, v in tags.items()):
        raise HTTPException(422, "JPEG 메타데이터 검증에 실패했습니다.")


@contextmanager
def staged(root_path, row, stamp, place, cancelled):
    if row["media_type"] != "photo" or Path(row["rel_path"]).suffix.lower() not in (".jpg", ".jpeg"):
        raise HTTPException(422, "원본 수정은 JPEG 사진만 선택해 주세요.")
    root = Path(root_path).resolve(strict=True)
    path = root / row["rel_path"]
    backup = path.with_name(f".dasfolio-{row['id']}-{uuid4().hex}.bak")
    try:
        fingerprint = check_file(path, root, row)
        with tempfile.TemporaryDirectory(dir=path.parent, prefix=".dasfolio-") as folder:
            copy = Path(folder) / "photo.tmp"
            if sys.platform == "darwin":
                # Preserve ACLs, resource forks and Finder metadata on the staged inode.
                subprocess.run(["/bin/cp", "-p", str(path), str(copy)], check=True, capture_output=True)
            else:
                shutil.copy2(path, copy)
            if ((row["fast_hash"] and compute_fast_hash(copy) != row["fast_hash"]) or
                    (row["full_sha256"] and compute_full_sha256(copy) != row["full_sha256"])):
                raise HTTPException(409, "원본이 변경되었습니다. 다시 인덱싱해 주세요.")
            tag_copy(copy, stamp, place)
            old, new = path.stat(), copy.stat()
            if (old.st_uid, old.st_gid, old.st_mode) != (new.st_uid, new.st_gid, new.st_mode):
                raise HTTPException(409, "파일 소유자와 권한을 유지할 수 없습니다.")
            fast, full = compute_fast_hash(copy), compute_full_sha256(copy)

            def apply(conn, current, rollback):
                replaced = False
                if (cancelled.is_set() or identity(row) != identity(current)
                        or fingerprint != check_file(path, root, row)):
                    raise HTTPException(409, "저장소 또는 원본이 변경되었습니다.")
                os.link(path, backup)
                try:
                    os.replace(copy, path)
                    replaced = True
                    rollback.callback(os.replace, backup, path)
                finally:
                    if not replaced:
                        backup.unlink()
                stat = path.stat()
                conn.execute("""UPDATE media_items SET file_size=?,mtime_ns=?,fast_hash=?,
                             full_sha256=? WHERE id=?""",
                             (stat.st_size, stat.st_mtime_ns, fast, full, row["id"]))
                from .mobile_backup import record_presence_event
                record_presence_event(
                    conn,
                    media_id=int(row["id"]),
                    storage_id=int(row["storage_id"]),
                    event_type="sha_confirmed",
                    file_size=stat.st_size,
                    full_sha256=full,
                )

            yield apply
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        raise HTTPException(409, "원본 수정 실패. JPEG 형식과 저장소의 공간·쓰기·하드링크 지원을 확인해 주세요.") from exc
