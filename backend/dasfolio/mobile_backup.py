"""Per-device mobile automatic photo backup: whole-DAS SHA-256 dedup, chunked resumable upload,
no-overwrite publish (APFS/HFS+ RENAME_EXCL & exFAT 1A locked rename with _YYMMDD collision naming),
persistent indexing queue, crash recovery, and presence cursor.
"""

from __future__ import annotations

import errno
import hashlib
import logging
import os
import shutil
import sqlite3
import stat
import threading
import time
import unicodedata
import uuid
from collections import deque
from concurrent.futures import Future, ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from fastapi import HTTPException

from .db import Database, utcnow_iso
from .media_utils import (
    PHOTO_EXTS,
    RAW_EXTS,
    VIDEO_EXTS,
    classify_media_type,
    compute_fast_hash,
    compute_full_sha256_fd,
)
from .storage_coord import StorageOperationCoordinator, StorageQuiescingError
from .volumes import (
    VolumePublishCapabilities,
    fsync_dir,
    fsync_fd,
    get_volume_info_for_path,
    is_external_volume_mount,
    probe_volume_publish_capabilities,
    renameatx_np_excl,
    resolve_storage_mount,
)

logger = logging.getLogger(__name__)

UPLOAD_STAGING_DIR = ".dasfolio_uploads"
DEFAULT_CHUNK_SIZE = 8 * 1024 * 1024  # 8 MiB
MAX_CHUNK_BYTES = DEFAULT_CHUNK_SIZE
MAX_BACKUP_FILE_BYTES = 4 * 1024 * 1024 * 1024  # 4 GiB (supports 4K videos via chunked upload)
UPLOAD_LEASE_TTL_SEC = 600  # 10 minutes; renewed on every chunk
MIN_FREE_DISK_RESERVE_BYTES = 50 * 1024 * 1024  # 50 MiB safety floor
ON_DEMAND_SHA_MAX_FILES = 10
ON_DEMAND_SHA_MAX_BYTES = 256 * 1024 * 1024
ON_DEMAND_SHA_MAX_SECONDS = 1.5

ALLOWED_BACKUP_EXTS: frozenset[str] = frozenset(PHOTO_EXTS | RAW_EXTS | VIDEO_EXTS)
RESERVED_DIR_SEGMENTS: frozenset[str] = frozenset({
    ".dasfolio_uploads",
    ".dasfolio_cache",
    ".dasfolio_backup",
    ".dasfolio_thumbs",
    ".dasfolio_previews",
    ".Trashes",
    ".Spotlight-V100",
    ".fseventsd",
    ".TemporaryItems",
    "@eaDir",
    "#recycle",
})


RESERVED_DIR_SEGMENTS_FOLDED: frozenset[str] = frozenset(
    s.casefold() for s in RESERVED_DIR_SEGMENTS
)
WINDOWS_RESERVED_NAMES: frozenset[str] = frozenset({
    "CON",
    "PRN",
    "AUX",
    "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
})
EXFAT_FORBIDDEN_CHARS: frozenset[str] = frozenset('<>:"|?*')


def _is_forbidden_control_char(c: str) -> bool:
    code = ord(c)
    return code < 32 or code == 127 or (0x80 <= code <= 0x9F)


def _raise_os_http_error(exc: OSError) -> None:
    if exc.errno in (errno.ELOOP, errno.ENOTDIR):
        raise HTTPException(403, "심볼릭 링크 또는 비정상 경로는 허용되지 않습니다.") from exc
    if exc.errno in (errno.EACCES, errno.EPERM, errno.EROFS):
        raise HTTPException(403, "저장소 폴더에 접근하거나 쓸 권한이 없습니다.") from exc
    if exc.errno == errno.ENOSPC:
        raise HTTPException(507, "저장소 여유 공간이 부족합니다.") from exc
    if exc.errno == errno.ENAMETOOLONG:
        raise HTTPException(422, "폴더 경로가 너무 깁니다.") from exc
    raise exc


def _validate_dir_segment(part: str) -> None:
    base_upper = part.split(".", 1)[0].strip().upper()
    if (
        not part
        or part in (".", "..")
        or part.casefold() in RESERVED_DIR_SEGMENTS_FOLDED
        or base_upper in WINDOWS_RESERVED_NAMES
        or part.startswith(".")
        or part.endswith(".")
        or part.endswith(" ")
        or "\x00" in part
        or any(_is_forbidden_control_char(c) or c in EXFAT_FORBIDDEN_CHARS for c in part)
    ):
        raise HTTPException(422, "허용되지 않는 폴더 경로입니다.")


def normalize_storage_backup_base_rel_path(
    raw: str | None,
    storage_root: Path | None = None,
) -> str | None:
    """Validate and normalize a per-storage mobile backup base folder relative to storage_root.

    Returns None when raw is empty (clearing the configuration).
    Accepts either a relative path inside storage_root or an absolute path inside storage_root
    (e.g. from the web DirPickerModal), rejecting paths outside storage_root, the storage root
    itself, symlinks (including internal/dangling symlinks), '..' traversal, dotfiles,
    reserved dirs, and exFAT/Windows forbidden names.
    """
    raw_input = raw or ""
    if "\x00" in raw_input:
        raise HTTPException(422, "허용되지 않는 폴더 경로입니다.")
    raw_str = unicodedata.normalize("NFC", raw_input.strip())
    if not raw_str:
        return None

    is_abs_or_home = raw_str.startswith(("/", "\\", "~")) or Path(raw_str).is_absolute()
    if is_abs_or_home:
        if storage_root is None:
            raise HTTPException(422, "저장소 기준 상대 경로만 허용됩니다.")
        expanded_raw = os.path.expanduser(raw_str).replace("\\", "/")
        raw_root_str = os.path.expanduser(str(storage_root)).replace("\\", "/").rstrip("/")
        res_root_str = str(Path(storage_root).expanduser().resolve()).replace("\\", "/").rstrip("/")

        # Match lexical prefix against raw or resolved storage root WITHOUT resolving child segments
        rel_str: str | None = None
        for prefix in (res_root_str, raw_root_str):
            if not prefix:
                continue
            if expanded_raw.rstrip("/") == prefix:
                raise HTTPException(
                    422,
                    "저장소 최상단 대신 내부 하위 폴더를 모바일 백업 기준 폴더로 지정해 주세요.",
                )
            if expanded_raw.startswith(prefix + "/"):
                rel_str = expanded_raw[len(prefix) + 1 :]
                break
        if rel_str is None:
            raise HTTPException(422, "선택한 폴더가 해당 DAS 저장소 내부에 있지 않습니다.")
    else:
        rel_str = raw_str.replace("\\", "/")

    cleaned = unicodedata.normalize("NFC", rel_str).strip("/")
    parts = [p for p in cleaned.split("/") if p]
    if not parts:
        raise HTTPException(422, "저장소 최상단 대신 내부 하위 폴더를 모바일 백업 기준 폴더로 지정해 주세요.")
    for part in parts:
        _validate_dir_segment(part)
    joined = unicodedata.normalize("NFC", "/".join(parts))
    if len(joined.encode("utf-8")) > 180:
        raise HTTPException(422, "기준 폴더 경로가 너무 깁니다.")

    if storage_root is not None and storage_root.is_dir():
        root_res = Path(storage_root).expanduser().resolve()
        try:
            fd = _open_dir_nofollow(root_res, joined, create=False)
            os.close(fd)
        except HTTPException as exc:
            if exc.status_code != 404:
                raise
    return joined


def sanitize_backup_folder_name(raw: str) -> str:
    """Validate a single direct child folder name created under a storage's backup base dir."""
    name = unicodedata.normalize("NFC", (raw or "").strip())
    if not name:
        raise HTTPException(422, "폴더 이름을 입력해 주세요.")
    if "/" in name or "\\" in name:
        raise HTTPException(422, "폴더 이름에 슬래시(/)를 포함할 수 없습니다.")
    _validate_dir_segment(name)
    return name


def resolve_anchored_backup_subdir(base_rel_path: str, raw_target_subdir: str) -> str:
    """Anchor a mobile backup target_subdir strictly inside the storage's configured base_rel_path.

    Accepts either:
      - "<base_rel_path>/<child_name>" (full rel_path under storage root), or
      - "<child_name>" (single child folder name relative to base_rel_path), or
      - "<base_rel_path>" (bare base dir itself).
    """
    base_clean = normalize_storage_backup_base_rel_path(base_rel_path)
    if not base_clean:
        raise HTTPException(409, "웹 설정에서 이 DAS 저장소의 모바일 백업 기준 폴더를 먼저 지정해 주세요.")
    base_parts = base_clean.split("/")

    cleaned = unicodedata.normalize("NFC", (raw_target_subdir or "").strip().replace("\\", "/")).strip("/")
    parts = [p for p in cleaned.split("/") if p]
    if not parts:
        raise HTTPException(422, "백업 폴더를 선택해 주세요.")
    for part in parts:
        if part in (".", ".."):
            raise HTTPException(422, "허용되지 않는 폴더 경로입니다.")

    if (
        len(parts) >= len(base_parts)
        and [p.casefold() for p in parts[: len(base_parts)]] == [p.casefold() for p in base_parts]
    ):
        child_parts = parts[len(base_parts) :]
    else:
        child_parts = parts

    if len(child_parts) > 1:
        raise HTTPException(422, "기준 폴더 바로 아래 1단계 폴더만 백업 대상으로 지정할 수 있습니다.")
    for part in child_parts:
        _validate_dir_segment(part)

    joined = f"{base_clean}/{child_parts[0]}" if child_parts else base_clean
    if len(joined.encode("utf-8")) > 240:
        raise HTTPException(422, "폴더 경로가 너무 깁니다.")
    return joined


def sanitize_backup_filename(raw: str) -> str:
    name = unicodedata.normalize("NFC", Path((raw or "").replace("\\", "/")).name.strip())
    if (
        not name
        or name in (".", "..")
        or name.startswith(".")
        or name.endswith(".")
        or "\x00" in name
        or any(ord(c) < 32 or c in EXFAT_FORBIDDEN_CHARS for c in name)
    ):
        raise HTTPException(422, "올바른 파일명이 아닙니다.")
    ext = Path(name).suffix.lower()
    if ext not in ALLOWED_BACKUP_EXTS:
        raise HTTPException(422, f"지원하지 않는 미디어 형식입니다: {ext or '(확장자 없음)'}")
    return name


def sanitize_yymmdd(raw: str | None, fallback_iso: str | None = None) -> str:
    if raw and len(raw) == 6 and raw.isdigit():
        return raw
    if fallback_iso:
        try:
            dt = datetime.fromisoformat(fallback_iso.replace("Z", "+00:00"))
            return dt.strftime("%y%m%d")
        except Exception:
            pass
    return datetime.now(timezone.utc).strftime("%y%m%d")


def _truncate_stem_utf8(stem: str, max_bytes: int) -> str:
    encoded = stem.encode("utf-8")
    if len(encoded) <= max_bytes:
        return stem
    cut = encoded[: max(1, max_bytes)]
    while cut:
        try:
            return cut.decode("utf-8")
        except UnicodeDecodeError:
            cut = cut[:-1]
    return "photo"


def build_collision_candidate(filename: str, yymmdd: str, attempt: int) -> str:
    """Build filename candidate: attempt 0 = original, 1 = <stem>_YYMMDD<ext>, 2+ = <stem>_YYMMDD_2<ext>.
    Avoids duplicating _YYMMDD when stem already inherited _YYMMDD from a Live Photo sibling.
    """
    p = Path(filename)
    stem = p.stem or "photo"
    ext = p.suffix
    already_dated = stem.endswith(f"_{yymmdd}")
    if attempt <= 0:
        suffix = ""
    elif already_dated:
        suffix = f"_{attempt + 1}"
    elif attempt == 1:
        suffix = f"_{yymmdd}"
    else:
        suffix = f"_{yymmdd}_{attempt}"
    max_stem_bytes = max(8, 240 - len(suffix.encode("utf-8")) - len(ext.encode("utf-8")))
    safe_stem = _truncate_stem_utf8(stem, max_stem_bytes)
    return f"{safe_stem}{suffix}{ext}"


def verify_media_signature_bytes(head: bytes, ext: str) -> bool:
    """Cross-check file magic bytes against declared media extension to reject disguised payloads."""
    ext_l = ext.lower()
    if len(head) < 4:
        return False

    if ext_l in (".jpg", ".jpeg"):
        return head.startswith(b"\xff\xd8\xff")
    if ext_l == ".png":
        return head.startswith(b"\x89PNG\r\n\x1a\n")
    if ext_l == ".gif":
        return head.startswith((b"GIF87a", b"GIF89a"))
    if ext_l == ".webp":
        return len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP"
    if ext_l in (".heic", ".heif", ".avif", ".mp4", ".mov", ".m4v", ".3gp", ".cr3"):
        return len(head) >= 12 and head[4:8] in (b"ftyp", b"wide", b"mdat", b"moov", b"free", b"skip")
    if ext_l in (".tif", ".tiff", ".dng", ".cr2", ".nef", ".arw", ".pef", ".srw", ".orf", ".rw2"):
        return head[:4] in (b"II*\x00", b"MM\x00*", b"II+\x00", b"MM\x00+", b"IIRO", b"IIRS", b"IIU\x00")
    if ext_l == ".raf":
        return head.startswith(b"FUJIFILMCCD-RAW")
    if ext_l == ".mkv" or ext_l == ".webm":
        return head.startswith(b"\x1a\x45\xdf\xa3")
    if ext_l == ".avi":
        return len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"AVI "
    # Remaining allowed RAW/photo/video formats: reject obvious scripts/executables
    if head.startswith((b"#!", b"\x7fELF", b"MZ", b"\xcf\xfa\xed\xfe", b"\xfe\xed\xfa\xcf", b"<?php", b"<html", b"<!DOC")):
        return False
    return True


def verify_media_signature_fd(fd: int, ext: str) -> bool:
    try:
        head = os.pread(fd, 32, 0)
    except OSError:
        return False
    return verify_media_signature_bytes(head, ext)


def verify_media_signature(path: Path, ext: str) -> bool:
    flags = os.O_RDONLY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        fd = os.open(str(path), flags)
    except OSError:
        return False
    try:
        return verify_media_signature_fd(fd, ext)
    finally:
        os.close(fd)


def _find_nfc_entry_in_dir(dir_fd: int, target_nfc: str) -> str | None:
    """Match an existing directory entry by Unicode NFC equality (handles NFD-on-disk vs NFC query)."""
    try:
        for entry in os.listdir(dir_fd):
            if unicodedata.normalize("NFC", entry) == target_nfc:
                return entry
    except OSError:
        return None
    return None


def _open_dir_nofollow(root: Path, rel_dir: str, *, create: bool = False) -> int:
    """Walk rel_dir component-by-component from root using O_NOFOLLOW + same-st_dev check."""
    dir_flags = os.O_RDONLY
    if hasattr(os, "O_DIRECTORY"):
        dir_flags |= os.O_DIRECTORY
    if hasattr(os, "O_NOFOLLOW"):
        dir_flags |= os.O_NOFOLLOW

    try:
        cur_fd = os.open(str(root), dir_flags)
    except OSError as exc:
        _raise_os_http_error(exc)
    try:
        root_dev = os.fstat(cur_fd).st_dev
        parts = [p for p in rel_dir.replace("\\", "/").split("/") if p]
        for part in parts:
            if part in (".", ".."):
                raise HTTPException(422, "허용되지 않은 경로입니다.")
            try:
                next_fd = os.open(part, dir_flags, dir_fd=cur_fd)
            except FileNotFoundError:
                # Try Unicode NFC-equivalent on-disk entry (e.g. NFD macOS/Linux folder)
                alt_name = _find_nfc_entry_in_dir(cur_fd, unicodedata.normalize("NFC", part))
                if alt_name is not None:
                    try:
                        next_fd = os.open(alt_name, dir_flags, dir_fd=cur_fd)
                    except OSError as exc_alt:
                        _raise_os_http_error(exc_alt)
                elif not create:
                    raise HTTPException(404, "대상 디렉터리를 찾을 수 없습니다.")
                else:
                    try:
                        os.mkdir(part, 0o755, dir_fd=cur_fd)
                        try:
                            fsync_fd(cur_fd)
                        except OSError:
                            pass
                    except FileExistsError:
                        pass
                    except OSError as exc_mk:
                        _raise_os_http_error(exc_mk)
                    try:
                        next_fd = os.open(part, dir_flags, dir_fd=cur_fd)
                    except OSError as exc2:
                        _raise_os_http_error(exc2)
            except OSError as exc:
                _raise_os_http_error(exc)
            st = os.fstat(next_fd)
            if st.st_dev != root_dev:
                os.close(next_fd)
                raise HTTPException(403, "다른 마운트 볼륨으로의 경로 이동은 허용되지 않습니다.")
            os.close(cur_fd)
            cur_fd = next_fd
        return cur_fd
    except Exception:
        os.close(cur_fd)
        raise


def record_presence_event(
    conn: sqlite3.Connection,
    *,
    media_id: int,
    storage_id: int,
    event_type: str,
    file_size: int | None = None,
    full_sha256: str | None = None,
) -> int:
    cur = conn.execute(
        """
        INSERT INTO backup_presence_events (
            media_id, storage_id, event_type, file_size, full_sha256, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        """,
        (media_id, storage_id, event_type, file_size, full_sha256, utcnow_iso()),
    )
    return int(cur.lastrowid)


def update_storage_inventory_state(
    conn: sqlite3.Connection,
    *,
    storage_id: int,
    complete: bool,
    error_count: int = 0,
    volume_identity: str | None = None,
    supports_rename_excl: bool | None = None,
) -> None:
    now = utcnow_iso()
    existing = conn.execute(
        "SELECT inventory_generation, verified_volume_identity, supports_rename_excl FROM storage_inventory_state WHERE storage_id = ?",
        (storage_id,),
    ).fetchone()
    gen = (int(existing["inventory_generation"]) if existing else 0) + (1 if complete else 0)
    vol_id = volume_identity if volume_identity is not None else (existing["verified_volume_identity"] if existing else None)
    ren = (
        int(bool(supports_rename_excl))
        if supports_rename_excl is not None
        else (existing["supports_rename_excl"] if existing else None)
    )
    conn.execute(
        """
        INSERT INTO storage_inventory_state (
            storage_id, inventory_generation, inventory_complete,
            last_successful_inventory_at, inventory_error_count,
            verified_volume_identity, supports_rename_excl, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(storage_id) DO UPDATE SET
            inventory_generation = excluded.inventory_generation,
            inventory_complete = excluded.inventory_complete,
            last_successful_inventory_at = COALESCE(excluded.last_successful_inventory_at, storage_inventory_state.last_successful_inventory_at),
            inventory_error_count = excluded.inventory_error_count,
            verified_volume_identity = COALESCE(excluded.verified_volume_identity, storage_inventory_state.verified_volume_identity),
            supports_rename_excl = COALESCE(excluded.supports_rename_excl, storage_inventory_state.supports_rename_excl),
            updated_at = excluded.updated_at
        """,
        (
            storage_id,
            gen,
            1 if complete else 0,
            now if complete else None,
            int(error_count),
            vol_id,
            ren,
            now,
        ),
    )


class MobileBackupService:
    """Coordinates whole-DAS SHA-256 dedup, chunked resumable uploads, no-overwrite publishing,
    bounded SHA workers, crash recovery, persistent index queue, and presence events.
    """

    def __init__(
        self,
        db: Database,
        coord: StorageOperationCoordinator,
        indexer: Any,
        broadcaster: Any,
        *,
        workspace_id: str = "owner",
        root_target_mode: bool = False,
    ) -> None:
        self.db = db
        self.coord = coord
        self.indexer = indexer
        self.broadcaster = broadcaster
        self.workspace_id = workspace_id
        self.root_target_mode = root_target_mode

        self._lock = threading.Lock()
        self._upload_stripes: list[threading.Lock] = [threading.Lock() for _ in range(128)]
        self._publish_stripes: list[threading.Lock] = [threading.Lock() for _ in range(128)]
        self._volume_sha_sems: dict[str, threading.Semaphore] = {}
        self._inflight_sha: dict[tuple[int, int], Future[str | None]] = {}
        self._sha_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="backup-sha")

        self._stop_event = threading.Event()
        self._wake_event = threading.Event()
        self._worker_thread: threading.Thread | None = None
        self._backfill_paused = False
        self._backfill_running = False
        self._backfill_current_storage: str | None = None
        self._backfill_current_file: str | None = None
        self._backfill_failed_until: dict[int, float] = {}
        self._activity_logs: deque[dict[str, Any]] = deque(maxlen=100)
        self._activity_seq = 0
        self._last_chunk_broadcast = 0.0
        self._device_name_lookup: Callable[[str], str | None] | None = None
        self._sha_backfill_cache: tuple[int, int] = (0, 0)
        self._sha_backfill_cache_ts: float = 0.0
        self._sha_cache_epoch: int = 0

    def _get_sha_backfill_counts(self, conn: sqlite3.Connection, *, force: bool = False) -> tuple[int, int]:
        now = time.monotonic()
        with self._lock:
            if not force and self._sha_backfill_cache_ts > 0.0 and (now - self._sha_backfill_cache_ts) < 20.0:
                return self._sha_backfill_cache
            epoch = self._sha_cache_epoch
            db_ref = self.db
        bf = conn.execute(
            """
            SELECT COUNT(*) AS total_files,
                   SUM(CASE WHEN full_sha256 IS NOT NULL THEN 1 ELSE 0 END) AS hashed_files
            FROM media_items
            WHERE is_missing = 0
            """
        ).fetchone()
        tf = int((bf["total_files"] if bf else 0) or 0)
        hf = int((bf["hashed_files"] if bf else 0) or 0)
        with self._lock:
            if self._sha_cache_epoch == epoch and self.db is db_ref:
                self._sha_backfill_cache = (tf, hf)
                self._sha_backfill_cache_ts = time.monotonic()
        return tf, hf

    def _bump_sha_backfill_cache(self, *, delta_total: int = 0, delta_hashed: int = 0) -> None:
        with self._lock:
            self._sha_cache_epoch += 1
            if self._sha_backfill_cache_ts > 0.0:
                tf, hf = self._sha_backfill_cache
                new_tf = max(0, tf + delta_total)
                new_hf = max(0, min(new_tf, hf + delta_hashed))
                self._sha_backfill_cache = (new_tf, new_hf)

    def set_device_name_lookup(self, fn: Callable[[str], str | None] | None) -> None:
        self._device_name_lookup = fn

    def _resolve_device_name(self, device_id: str | None) -> str | None:
        if not device_id or self._device_name_lookup is None:
            return None
        try:
            return self._device_name_lookup(device_id)
        except Exception:
            return None

    def get_activity_snapshot(self, limit: int = 50) -> dict[str, Any]:
        """Return currently active mobile backup uploads, SHA backfill summary, and recent activity logs."""
        active_uploads: list[dict[str, Any]] = []
        now_ts = int(time.time())
        try:
            with self.db.read() as conn:
                rows = conn.execute(
                    """
                    SELECT u.upload_id, u.device_id, u.storage_id, s.name AS storage_name,
                           u.target_subdir, u.original_filename, u.file_size, u.accepted_offset,
                           u.phase, u.updated_at
                    FROM backup_uploads u
                    LEFT JOIN storages s ON s.id = u.storage_id
                    WHERE u.phase IN ('reserved', 'receiving', 'publishing')
                      AND (u.phase = 'publishing' OR u.lease_until >= ?)
                    ORDER BY u.updated_at DESC
                    LIMIT 20
                    """,
                    (now_ts,),
                ).fetchall()
                tf, hf = self._get_sha_backfill_counts(conn)
            for r in rows:
                fsize = int(r["file_size"] or 0)
                acc = int(r["accepted_offset"] or 0)
                pct = round(min(100.0, (acc / fsize) * 100.0), 1) if fsize > 0 else 0.0
                if r["phase"] == "publishing":
                    pct = 100.0
                did = str(r["device_id"])
                active_uploads.append({
                    "upload_id": str(r["upload_id"]),
                    "device_id": did,
                    "device_name": self._resolve_device_name(did),
                    "storage_id": int(r["storage_id"]),
                    "storage_name": r["storage_name"] or f"DAS #{r['storage_id']}",
                    "target_subdir": str(r["target_subdir"]),
                    "filename": str(r["original_filename"]),
                    "file_size": fsize,
                    "accepted_offset": acc,
                    "percent": pct,
                    "phase": str(r["phase"]),
                    "updated_at": str(r["updated_at"]),
                })
        except Exception:
            tf, hf = 0, 0

        with self._lock:
            logs = list(self._activity_logs)[-max(1, min(limit, 100)) :][::-1]
            paused = self._backfill_paused
            active_now = self._backfill_running
            current_storage = self._backfill_current_storage
            current_file = self._backfill_current_file
            worker_alive = bool(self._worker_thread is not None and self._worker_thread.is_alive())
            now_mono = time.monotonic()
            backed_off = sum(1 for exp in self._backfill_failed_until.values() if exp > now_mono)

        pending_files = max(0, tf - hf)
        eligible_online_pending = 0
        if pending_files > 0 and not paused and worker_alive and not self.indexer.is_running():
            try:
                with self.db.read() as conn:
                    st_map, _ = self._load_storage_status_map(conn)
                    online_sids = [
                        sid
                        for sid, info in st_map.items()
                        if info["online"] and not self.coord.is_quiescing(
                            sid, info["volume_uuid"], workspace_id=self.workspace_id
                        )
                    ]
                    if online_sids:
                        ph = ",".join("?" for _ in online_sids)
                        online_unhashed = int(
                            conn.execute(
                                f"""
                                SELECT COUNT(*) FROM media_items
                                WHERE is_missing = 0 AND index_stage = 'geocoded'
                                  AND storage_id IN ({ph})
                                  AND (full_sha256 IS NULL OR full_sha256 = '')
                                """,
                                online_sids,
                            ).fetchone()[0]
                        )
                        eligible_online_pending = max(0, online_unhashed - backed_off)
            except Exception:
                eligible_online_pending = 0

        running = bool(active_now or eligible_online_pending > 0)

        return {
            "active_count": len(active_uploads),
            "active_uploads": active_uploads,
            "sha_backfill": {
                "hashed_files": hf,
                "total_files": tf,
                "pending_files": pending_files,
                "percent": round((hf / tf) * 100.0, 1) if tf > 0 else 100.0,
                "running": running,
                "active_now": active_now,
                "paused": paused,
                "current_storage": current_storage if running else None,
                "current_file": current_file if running else None,
            },
            "recent_logs": logs,
        }

    def pause_sha_backfill(self) -> dict[str, Any]:
        with self._lock:
            self._backfill_paused = True
            if not self._backfill_running:
                self._backfill_current_storage = None
                self._backfill_current_file = None
        self._publish_activity()
        return self.get_activity_snapshot()

    def resume_sha_backfill(self) -> dict[str, Any]:
        with self._lock:
            self._backfill_paused = False
        self._wake_event.set()
        self._publish_activity()
        return self.get_activity_snapshot()

    def _publish_activity(self) -> None:
        try:
            self.broadcaster.publish("mobile_backup_status", self.get_activity_snapshot())
        except Exception:
            pass

    def _broadcast_activity_throttled(self, min_interval_sec: float = 0.4) -> None:
        now = time.monotonic()
        with self._lock:
            if now - self._last_chunk_broadcast < min_interval_sec:
                return
            self._last_chunk_broadcast = now
        self._publish_activity()

    def _record_activity(
        self,
        event: str,
        *,
        device_id: str | None = None,
        storage_id: int | None = None,
        storage_name: str | None = None,
        filename: str | None = None,
        rel_path: str | None = None,
        file_size: int | None = None,
        detail: str | None = None,
    ) -> None:
        dev_name = self._resolve_device_name(device_id)
        with self._lock:
            self._activity_seq += 1
            entry = {
                "id": self._activity_seq,
                "at": utcnow_iso(),
                "event": event,
                "device_id": device_id,
                "device_name": dev_name,
                "storage_id": storage_id,
                "storage_name": storage_name,
                "filename": filename,
                "rel_path": rel_path,
                "file_size": file_size,
                "detail": detail,
            }
            self._activity_logs.append(entry)
        logger.info(
            "[mobile-backup] event=%s device=%s storage=%s file=%s path=%s size=%s detail=%s",
            event,
            dev_name or device_id or "-",
            storage_name or storage_id or "-",
            filename or "-",
            rel_path or "-",
            file_size if file_size is not None else "-",
            detail or "",
        )
        self._publish_activity()

    def start(self) -> None:
        with self._lock:
            if self._worker_thread and self._worker_thread.is_alive():
                return
            self._stop_event.clear()
            self._wake_event.clear()
            if getattr(self._sha_executor, "_shutdown", False):
                self._sha_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="backup-sha")
            try:
                self.recover_on_startup()
            except Exception:
                logger.exception("Backup startup recovery encountered an error")
            self._worker_thread = threading.Thread(
                target=self._background_loop,
                daemon=True,
                name="mobile-backup-worker",
            )
            self._worker_thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        self._wake_event.set()
        with self._lock:
            t = self._worker_thread
            self._worker_thread = None
        if t and t.is_alive():
            t.join(timeout=5.0)
        self._sha_executor.shutdown(wait=False, cancel_futures=True)

    def update_db(self, db: Database) -> None:
        with self._lock:
            self.db = db
            self._backfill_failed_until.clear()
            self._inflight_sha.clear()
            self._sha_backfill_cache_ts = 0.0
            self._sha_cache_epoch += 1

    @staticmethod
    def _stripe_idx(key: str, count: int) -> int:
        return int.from_bytes(hashlib.blake2b(key.encode("utf-8"), digest_size=4).digest(), "big") % count

    def _get_upload_lock(self, upload_id: str) -> threading.Lock:
        return self._upload_stripes[self._stripe_idx(upload_id, len(self._upload_stripes))]

    def _get_publish_lock(self, volume_key: str, subdir: str) -> threading.Lock:
        norm = f"{volume_key}:{unicodedata.normalize('NFC', subdir).casefold()}"
        return self._publish_stripes[self._stripe_idx(norm, len(self._publish_stripes))]

    def _get_volume_sem(self, vol_key: str) -> threading.Semaphore:
        with self._lock:
            sem = self._volume_sha_sems.get(vol_key)
            if sem is None:
                sem = threading.Semaphore(1)
                self._volume_sha_sems[vol_key] = sem
            return sem

    # -------------------- STORAGE RESOLUTION & CAPABILITY CHECKS --------------------

    def _get_storage_row(self, storage_id: int) -> dict[str, Any]:
        with self.db.read() as conn:
            row = conn.execute("SELECT * FROM storages WHERE id = ?", (storage_id,)).fetchone()
        if not row:
            raise HTTPException(404, "저장소를 찾을 수 없습니다.")
        return dict(row)

    def _resolve_verified_storage(
        self,
        storage_id: int,
        *,
        for_write: bool = False,
    ) -> tuple[dict[str, Any], Path, str, VolumePublishCapabilities]:
        settings = self.db.get_runtime_settings()
        if for_write and settings.strict_das_readonly:
            raise HTTPException(403, "DAS 읽기 전용 모드(strict_das_readonly)가 활성화되어 백업 쓰기가 차단되었습니다.")

        st = self._get_storage_row(storage_id)
        vol_uuid = (st.get("volume_uuid") or "").strip()
        if self.coord.is_quiescing(storage_id, vol_uuid or None, workspace_id=self.workspace_id):
            raise StorageQuiescingError("DAS 안전 분리 또는 종료 중이라 백업 작업을 진행할 수 없습니다.")

        is_online, resolved_root, mount_path = resolve_storage_mount(st)
        root = Path(resolved_root).expanduser().resolve()
        if not is_online or st.get("status") != "online" or not root.is_dir():
            raise HTTPException(503, "선택한 저장소가 현재 오프라인 상태입니다.")

        # Strict external volume identity verification for writes (uses mount_path, not subdir root!)
        if for_write and not vol_uuid:
            check_mp = mount_path
            if not check_mp:
                try:
                    check_mp = get_volume_info_for_path(root).mount_point
                except Exception:
                    check_mp = str(root)
            is_ext = is_external_volume_mount(check_mp) or str(root).startswith("/Volumes/")
            if is_ext:
                raise HTTPException(403, "외장 볼륨 UUID가 확인되지 않은 저장소에는 백업 쓰기를 허용하지 않습니다.")

        vol_identity = vol_uuid or f"dev:{os.stat(root).st_dev}"
        caps = probe_volume_publish_capabilities(root)
        if for_write and caps.publish_mode == "unsupported":
            raise HTTPException(403, f"안전한 파일 게시를 지원하지 않는 볼륨 형식입니다({caps.fs_type or 'unknown'}).")

        return st, root, vol_identity, caps

    @staticmethod
    def _verify_online_media_row(
        row: Any, st_map: dict[int, dict[str, Any]]
    ) -> tuple[bool, bool]:
        """Verify whether a media_items row exists live on an online storage with matching size/mtime.

        Returns (verified_online, is_offline).
        """
        sid = int(row["storage_id"])
        sinfo = st_map.get(sid)
        if not sinfo or not sinfo["online"] or sinfo["root"] is None:
            return False, True
        fpath = sinfo["root"] / row["rel_path"]
        try:
            st = os.lstat(fpath)
        except OSError:
            return False, False
        if not stat.S_ISREG(st.st_mode):
            return False, False
        if st.st_size != int(row["file_size"]):
            return False, False
        db_mtime = row["mtime_ns"] if "mtime_ns" in row.keys() else None
        if db_mtime is not None and int(db_mtime) > 0 and st.st_mtime_ns != int(db_mtime):
            return False, False
        return True, False

    @staticmethod
    def _unlink_staging_file(root: Path, tmp_rel_path: str) -> None:
        """Unlink a staging .tmp file strictly via O_NOFOLLOW dir_fd."""
        tmp_name = Path(tmp_rel_path).name
        if not tmp_name or tmp_name in (".", ".."):
            return
        try:
            sfd = _open_dir_nofollow(root, UPLOAD_STAGING_DIR, create=False)
        except (HTTPException, OSError):
            return
        try:
            os.unlink(tmp_name, dir_fd=sfd)
        except OSError:
            pass
        finally:
            os.close(sfd)

    # -------------------- BOUNDED FD-BASED SHA-256 WORKER --------------------

    def _compute_and_store_media_sha(
        self,
        storage_id: int,
        media_id: int,
        abs_path: Path,
        volume_key: str,
        volume_uuid: str | None,
    ) -> str | None:
        sem = self._get_volume_sem(volume_key)
        with sem:
            try:
                with self.coord.track_operation(
                    storage_id,
                    kind="sha",
                    volume_uuid=volume_uuid,
                    workspace_id=self.workspace_id,
                ) as cancel_ev:
                    flags = os.O_RDONLY
                    if hasattr(os, "O_NOFOLLOW"):
                        flags |= os.O_NOFOLLOW
                    fd = os.open(str(abs_path), flags)
                    try:
                        sha, st_stat = compute_full_sha256_fd(fd, cancel_event=cancel_ev)
                    finally:
                        os.close(fd)
            except (StorageQuiescingError, InterruptedError, OSError):
                return None

            now = utcnow_iso()
            did_update = False
            with self.db.write() as conn:
                cur = conn.execute(
                    """
                    UPDATE media_items
                    SET full_sha256 = ?, updated_at = ?
                    WHERE id = ? AND storage_id = ? AND is_missing = 0
                      AND full_sha256 IS NULL
                      AND file_size = ? AND mtime_ns = ?
                    """,
                    (sha, now, media_id, storage_id, int(st_stat.st_size), int(st_stat.st_mtime_ns)),
                )
                if cur.rowcount > 0:
                    did_update = True
                    record_presence_event(
                        conn,
                        media_id=media_id,
                        storage_id=storage_id,
                        event_type="sha_confirmed",
                        file_size=int(st_stat.st_size),
                        full_sha256=sha,
                    )
            if did_update:
                self._bump_sha_backfill_cache(delta_hashed=1)
                self._broadcast_activity_throttled(min_interval_sec=0.8)
                return sha
            return None

    def _submit_media_sha(
        self,
        storage_id: int,
        media_id: int,
        abs_path: Path,
        volume_key: str,
        volume_uuid: str | None,
    ) -> Future[str | None]:
        key = (storage_id, media_id)
        with self._lock:
            existing = self._inflight_sha.get(key)
            if existing is not None and not existing.done():
                return existing
            fut = self._sha_executor.submit(
                self._compute_and_store_media_sha,
                storage_id,
                media_id,
                abs_path,
                volume_key,
                volume_uuid,
            )
            self._inflight_sha[key] = fut

            def _cleanup(_f: Future[str | None]) -> None:
                with self._lock:
                    if self._inflight_sha.get(key) is _f:
                        self._inflight_sha.pop(key, None)

            fut.add_done_callback(_cleanup)
            return fut

    # -------------------- TARGETS & SHA BACKFILL PROGRESS --------------------

    def get_targets(self) -> dict[str, Any]:
        settings = self.db.get_runtime_settings()
        with self.db.read() as conn:
            st_rows = conn.execute(
                """
                SELECT s.id, s.name, s.root_abs_path, s.root_rel_path, s.volume_uuid,
                       s.last_mount_path, s.status, s.mobile_backup_base_rel_path,
                       inv.inventory_complete, inv.inventory_generation,
                       inv.last_successful_inventory_at, inv.inventory_error_count,
                       COALESCE(agg.total_files, 0) AS total_files,
                       COALESCE(agg.hashed_files, 0) AS hashed_files,
                       COALESCE(agg.total_bytes, 0) AS total_bytes,
                       COALESCE(agg.hashed_bytes, 0) AS hashed_bytes
                FROM storages s
                LEFT JOIN storage_inventory_state inv ON inv.storage_id = s.id
                LEFT JOIN (
                    SELECT storage_id,
                           COUNT(*) AS total_files,
                           SUM(CASE WHEN full_sha256 IS NOT NULL THEN 1 ELSE 0 END) AS hashed_files,
                           COALESCE(SUM(file_size), 0) AS total_bytes,
                           COALESCE(SUM(CASE WHEN full_sha256 IS NOT NULL THEN file_size ELSE 0 END), 0) AS hashed_bytes
                    FROM media_items
                    WHERE is_missing = 0
                    GROUP BY storage_id
                ) agg ON agg.storage_id = s.id
                ORDER BY CASE WHEN s.status = 'online' THEN 0 ELSE 1 END, s.id ASC
                """
            ).fetchall()

        storages_out: list[dict[str, Any]] = []
        total_files_all = 0
        hashed_files_all = 0
        total_bytes_all = 0
        hashed_bytes_all = 0

        for r in st_rows:
            rd = dict(r)
            is_online, resolved_root, mount_path = resolve_storage_mount(rd)
            online = bool(is_online and rd["status"] == "online" and os.path.isdir(resolved_root))
            publish_mode = "offline"
            ext_missing_uuid = False
            if online:
                caps = probe_volume_publish_capabilities(resolved_root)
                publish_mode = caps.publish_mode
                vol_uuid = (rd.get("volume_uuid") or "").strip()
                if not vol_uuid:
                    check_mp = mount_path or ""
                    if not check_mp:
                        vi = get_volume_info_for_path(resolved_root)
                        check_mp = vi.mount_point if vi is not None else str(Path(resolved_root).expanduser().resolve())
                    ext_missing_uuid = is_external_volume_mount(check_mp) or str(resolved_root).startswith("/Volumes/")
            tf = int(rd["total_files"] or 0)
            hf = int(rd["hashed_files"] or 0)
            tb = int(rd["total_bytes"] or 0)
            hb = int(rd["hashed_bytes"] or 0)
            total_files_all += tf
            hashed_files_all += hf
            total_bytes_all += tb
            hashed_bytes_all += hb
            if self.root_target_mode:
                backup_base_dir = ""
                can_write_base = True
            else:
                raw_base = rd.get("mobile_backup_base_rel_path")
                try:
                    backup_base_dir = normalize_storage_backup_base_rel_path(raw_base)
                except HTTPException:
                    backup_base_dir = None
                can_write_base = bool(backup_base_dir)
            storages_out.append({
                "id": int(rd["id"]),
                "name": rd["name"],
                "status": "online" if online else "offline",
                "publish_mode": publish_mode,
                "backup_base_dir": backup_base_dir,
                "writable": online and can_write_base and (not settings.strict_das_readonly) and (not ext_missing_uuid) and publish_mode not in ("unsupported", "offline"),
                "inventory_complete": bool(rd["inventory_complete"]),
                "inventory_generation": int(rd["inventory_generation"] or 0),
                "total_files": tf,
                "hashed_files": hf,
                "sha_backfill_pct": round((hf / tf) * 100.0, 1) if tf > 0 else 100.0,
            })

        return {
            "readonly_blocked": bool(settings.strict_das_readonly),
            "chunk_size": DEFAULT_CHUNK_SIZE,
            "max_file_bytes": MAX_BACKUP_FILE_BYTES,
            "sha_backfill": {
                "hashed_files": hashed_files_all,
                "total_files": total_files_all,
                "hashed_bytes": hashed_bytes_all,
                "total_bytes": total_bytes_all,
                "pending_count": max(0, total_files_all - hashed_files_all),
                "failed_count": len(self._backfill_failed_until),
                "paused": self._backfill_paused,
                "percent": round((hashed_files_all / total_files_all) * 100.0, 1) if total_files_all > 0 else 100.0,
            },
            "storages": storages_out,
        }

    def _require_storage_backup_base_dir(self, st_row: dict[str, Any]) -> str:
        raw_base = st_row.get("mobile_backup_base_rel_path")
        base_dir = normalize_storage_backup_base_rel_path(raw_base)
        if not base_dir:
            raise HTTPException(
                409,
                "웹 설정(DAS 저장소)에서 이 저장소의 모바일 백업 기준 폴더를 먼저 지정해 주세요.",
            )
        return base_dir

    def list_backup_folders(
        self,
        *,
        storage_id: int,
        device_id: str | None = None,
    ) -> dict[str, Any]:
        """List direct 1-level subfolders inside the storage's configured mobile_backup_base_rel_path.

        Never browses nested subtrees and never exposes any folder outside the configured base dir.
        """
        if self.root_target_mode:
            raise HTTPException(403, "서버에서 지정한 개인 백업 폴더만 사용할 수 있습니다.")
        st_row, root, _vol_identity, _caps = self._resolve_verified_storage(storage_id, for_write=False)
        base_dir = normalize_storage_backup_base_rel_path(st_row.get("mobile_backup_base_rel_path"))
        if not base_dir:
            return {
                "storage_id": storage_id,
                "configured": False,
                "base_dir": None,
                "exists": False,
                "folders": [],
            }

        vol_uuid = (st_row.get("volume_uuid") or "").strip() or None
        folders: list[dict[str, Any]] = []
        seen_rel_folded: set[str] = set()
        with self.coord.track_operation(
            storage_id,
            kind="read",
            device_id=device_id,
            volume_uuid=vol_uuid,
            workspace_id=self.workspace_id,
        ) as cancel_ev:
            if cancel_ev.is_set():
                raise StorageQuiescingError("저장소 분리 또는 취소가 진행 중입니다.")
            try:
                dir_fd = _open_dir_nofollow(root, base_dir, create=False)
            except HTTPException as exc:
                if exc.status_code == 404:
                    return {
                        "storage_id": storage_id,
                        "configured": True,
                        "base_dir": base_dir,
                        "exists": False,
                        "folders": [],
                    }
                raise

            try:
                root_dev = os.fstat(dir_fd).st_dev
                try:
                    raw_entries = os.listdir(dir_fd)
                except OSError as exc:
                    _raise_os_http_error(exc)
                entries = sorted(
                    raw_entries,
                    key=lambda s: unicodedata.normalize("NFC", s).casefold(),
                )
                for raw_name in entries:
                    if cancel_ev.is_set():
                        raise StorageQuiescingError("저장소 분리 또는 취소가 진행 중입니다.")
                    norm_name = unicodedata.normalize("NFC", raw_name)
                    if (
                        norm_name.startswith(".")
                        or norm_name.casefold() in RESERVED_DIR_SEGMENTS_FOLDED
                        or norm_name in (".", "..")
                    ):
                        continue
                    try:
                        _validate_dir_segment(norm_name)
                    except HTTPException:
                        continue
                    try:
                        st_entry = os.lstat(raw_name, dir_fd=dir_fd)
                    except OSError:
                        continue
                    if not stat.S_ISDIR(st_entry.st_mode) or st_entry.st_dev != root_dev:
                        continue
                    child_rel = f"{base_dir}/{norm_name}"
                    if len(child_rel.encode("utf-8")) > 240:
                        continue
                    rel_key = child_rel.casefold()
                    if rel_key in seen_rel_folded:
                        continue
                    seen_rel_folded.add(rel_key)
                    folders.append({
                        "name": norm_name,
                        "rel_path": child_rel,
                    })
            finally:
                os.close(dir_fd)

        return {
            "storage_id": storage_id,
            "configured": True,
            "base_dir": base_dir,
            "exists": True,
            "folders": folders,
        }

    def create_backup_folder(
        self,
        *,
        storage_id: int,
        folder_name: str,
        device_id: str,
        recheck_auth: Callable[[], None] | None = None,
    ) -> dict[str, Any]:
        """Safely create a direct 1-level folder inside the storage's configured mobile_backup_base_rel_path."""
        if self.root_target_mode:
            raise HTTPException(403, "서버에서 지정한 개인 백업 폴더 외에는 폴더를 생성할 수 없습니다.")
        clean_name = sanitize_backup_folder_name(folder_name)
        st, root, _vol_identity, _caps = self._resolve_verified_storage(storage_id, for_write=True)
        base_dir = self._require_storage_backup_base_dir(st)

        full_rel = f"{base_dir}/{clean_name}"
        if len(full_rel.encode("utf-8")) > 240:
            raise HTTPException(422, "폴더 경로가 너무 깁니다.")

        vol_uuid = (st.get("volume_uuid") or "").strip() or None
        dir_flags = os.O_RDONLY
        if hasattr(os, "O_DIRECTORY"):
            dir_flags |= os.O_DIRECTORY
        if hasattr(os, "O_NOFOLLOW"):
            dir_flags |= os.O_NOFOLLOW

        with self.coord.track_operation(
            storage_id,
            kind="mkdir",
            device_id=device_id,
            volume_uuid=vol_uuid,
            workspace_id=self.workspace_id,
        ) as cancel_ev:
            if cancel_ev.is_set():
                raise StorageQuiescingError("저장소 분리 또는 취소가 진행 중입니다.")
            if recheck_auth is not None:
                recheck_auth()
            if self.db.get_runtime_settings().strict_das_readonly:
                raise HTTPException(403, "DAS 읽기 전용 보호 모드가 켜져 있어 폴더를 생성할 수 없습니다.")
            # Re-check configured base_dir inside lock/op in case web settings changed concurrently
            latest_st = self._get_storage_row(storage_id)
            if normalize_storage_backup_base_rel_path(latest_st.get("mobile_backup_base_rel_path")) != base_dir:
                raise HTTPException(409, "모바일 백업 기준 폴더 설정이 변경되었습니다. 다시 시도해 주세요.")

            parent_fd = _open_dir_nofollow(root, base_dir, create=True)
            try:
                parent_dev = os.fstat(parent_fd).st_dev
                try:
                    existing_entries = os.listdir(parent_fd)
                except OSError as exc:
                    _raise_os_http_error(exc)
                target_folded = clean_name.casefold()
                for entry in existing_entries:
                    if unicodedata.normalize("NFC", entry).casefold() == target_folded:
                        raise HTTPException(409, "이미 같은 이름의 폴더가 존재합니다.")

                try:
                    os.mkdir(clean_name, 0o755, dir_fd=parent_fd)
                except FileExistsError as exc:
                    raise HTTPException(409, "이미 같은 이름의 폴더가 존재합니다.") from exc
                except OSError as exc:
                    _raise_os_http_error(exc)

                try:
                    fsync_fd(parent_fd)
                except OSError:
                    pass

                try:
                    child_fd = os.open(clean_name, dir_flags, dir_fd=parent_fd)
                except OSError as exc:
                    _raise_os_http_error(exc)
                try:
                    if os.fstat(child_fd).st_dev != parent_dev:
                        raise HTTPException(403, "다른 마운트 볼륨으로의 경로 이동은 허용되지 않습니다.")
                    try:
                        fsync_fd(child_fd)
                    except OSError:
                        pass
                finally:
                    os.close(child_fd)
            finally:
                os.close(parent_fd)

        self._record_activity(
            "folder_created",
            device_id=device_id,
            storage_id=storage_id,
            storage_name=st.get("name"),
            rel_path=full_rel,
            detail=f"백업 폴더 생성: {full_rel}",
        )
        return {
            "ok": True,
            "storage_id": storage_id,
            "base_dir": base_dir,
            "name": clean_name,
            "rel_path": full_rel,
        }

    # -------------------- WHOLE-DAS DEDUP CHECK --------------------

    def _load_storage_status_map(self, conn: sqlite3.Connection) -> tuple[dict[int, dict[str, Any]], bool]:
        rows = conn.execute(
            """
            SELECT s.id, s.name, s.root_abs_path, s.root_rel_path, s.volume_uuid, s.last_mount_path, s.status,
                   inv.inventory_complete
            FROM storages s
            LEFT JOIN storage_inventory_state inv ON inv.storage_id = s.id
            """
        ).fetchall()
        st_map: dict[int, dict[str, Any]] = {}
        all_complete = True
        for r in rows:
            rd = dict(r)
            is_online, resolved_root, _ = resolve_storage_mount(rd)
            online = bool(is_online and rd["status"] == "online" and os.path.isdir(resolved_root))
            inv_ok = bool(rd["inventory_complete"])
            if not inv_ok:
                all_complete = False
            st_map[int(rd["id"])] = {
                "name": rd.get("name") or f"DAS #{rd['id']}",
                "online": online,
                "root": Path(resolved_root).expanduser().resolve() if online else None,
                "volume_uuid": (rd.get("volume_uuid") or "").strip() or None,
                "inventory_complete": inv_ok,
            }
        return st_map, all_complete

    def check_batch(
        self,
        *,
        items: list[dict[str, Any]],
        mode: str = "backup",
        device_id: str | None = None,
    ) -> dict[str, Any]:
        """Whole-DAS exact SHA-256 + file_size dedup check across all registered storages."""
        now_ts = int(time.time())
        deadline = time.monotonic() + ON_DEMAND_SHA_MAX_SECONDS
        hashed_files_budget = 0
        hashed_bytes_budget = 0

        with self.db.read() as conn:
            st_map, all_inventories_complete = self._load_storage_status_map(conn)
            prefetched: list[tuple[list[Any], Any, list[Any]]] = []
            for item in items:
                fsize = int(item["file_size"])
                sha = str(item["sha256"]).lower().strip()
                sha_matches = conn.execute(
                    """
                    SELECT id, storage_id, rel_path, file_size, mtime_ns
                    FROM media_items
                    WHERE full_sha256 = ? AND file_size = ? AND is_missing = 0
                    """,
                    (sha, fsize),
                ).fetchall()
                active_claim = conn.execute(
                    """
                    SELECT upload_id, phase, lease_until
                    FROM backup_uploads
                    WHERE sha256 = ? AND file_size = ?
                      AND phase IN ('reserved', 'receiving', 'publishing')
                      AND (phase = 'publishing' OR lease_until >= ?)
                    LIMIT 1
                    """,
                    (sha, fsize, now_ts),
                ).fetchone()
                pending_same_size = conn.execute(
                    """
                    SELECT id, storage_id, rel_path, file_size, mtime_ns
                    FROM media_items
                    WHERE file_size = ? AND is_missing = 0 AND full_sha256 IS NULL
                    """,
                    (fsize,),
                ).fetchall()
                prefetched.append((sha_matches, active_claim, pending_same_size))

        results: list[dict[str, Any]] = []
        any_offline_storage = any(not info["online"] for info in st_map.values())
        resolved_sha_by_mid: dict[int, str] = {}

        for item, (sha_matches, active_claim, pending_same_size) in zip(items, prefetched):
            cid = str(item["client_id"])
            fsize = int(item["file_size"])
            sha = str(item["sha256"]).lower().strip()

            # 1. Verify online SHA matches (exact live disk size+mtime check — independent of offline storages!)
            online_matched: list[dict[str, int]] = []
            offline_matched: list[dict[str, int]] = []
            for m in sha_matches:
                ok_online, is_offline = self._verify_online_media_row(m, st_map)
                if ok_online:
                    online_matched.append({"id": int(m["id"]), "storage_id": int(m["storage_id"])})
                elif is_offline:
                    offline_matched.append({"id": int(m["id"]), "storage_id": int(m["storage_id"])})

            # Enqueue any remaining unhashed same-size online candidates in background for AC9 completeness
            if online_matched:
                for cand in pending_same_size:
                    ok_c, _ = self._verify_online_media_row(cand, st_map)
                    if ok_c:
                        sid = int(cand["storage_id"])
                        sinfo = st_map[sid]
                        fpath = sinfo["root"] / cand["rel_path"]
                        vol_key = sinfo["volume_uuid"] or f"st:{sid}"
                        self._submit_media_sha(sid, int(cand["id"]), fpath, vol_key, sinfo["volume_uuid"])
                results.append({
                    "client_id": cid,
                    "status": "verified_existing",
                    "matched_media_ids": [x["id"] for x in online_matched],
                    "matched_media": online_matched,
                    "reason": "matched_online_das",
                })
                continue

            # 2. Active in-flight upload claim across any device
            if active_claim is not None:
                results.append({
                    "client_id": cid,
                    "status": "in_progress",
                    "matched_media_ids": [],
                    "matched_media": [],
                    "reason": "active_upload_in_progress",
                })
                continue

            # 3. Online same-size unhashed candidates: compute SHA on-demand within strict time/size budget
            unresolved_online_pending = False
            unresolved_offline_pending = False
            newly_matched: list[dict[str, int]] = []

            for cand in pending_same_size:
                sid = int(cand["storage_id"])
                mid = int(cand["id"])
                prev_sha = resolved_sha_by_mid.get(mid)
                if prev_sha is not None:
                    if prev_sha == sha:
                        newly_matched.append({"id": mid, "storage_id": sid})
                    continue
                ok_c, is_off_c = self._verify_online_media_row(cand, st_map)
                if is_off_c:
                    unresolved_offline_pending = True
                    continue
                if not ok_c:
                    # File externally modified or removed on disk; do not loop forever
                    continue
                sinfo = st_map[sid]
                fpath = sinfo["root"] / cand["rel_path"]
                vol_key = sinfo["volume_uuid"] or f"st:{sid}"
                fut = self._submit_media_sha(sid, mid, fpath, vol_key, sinfo["volume_uuid"])
                if newly_matched:
                    # Already found a verified match; keep hashing remaining siblings asynchronously only
                    continue
                can_wait = (
                    hashed_files_budget < ON_DEMAND_SHA_MAX_FILES
                    and hashed_bytes_budget + fsize <= ON_DEMAND_SHA_MAX_BYTES
                    and time.monotonic() < deadline
                )
                if can_wait:
                    hashed_files_budget += 1
                    hashed_bytes_budget += fsize
                    rem = max(0.05, deadline - time.monotonic())
                    try:
                        computed = fut.result(timeout=rem)
                        if computed is not None:
                            resolved_sha_by_mid[mid] = computed
                        if computed == sha:
                            newly_matched.append({"id": mid, "storage_id": sid})
                        elif computed is None:
                            unresolved_online_pending = True
                    except Exception:
                        unresolved_online_pending = True
                else:
                    unresolved_online_pending = True

            if newly_matched:
                results.append({
                    "client_id": cid,
                    "status": "verified_existing",
                    "matched_media_ids": [x["id"] for x in newly_matched],
                    "matched_media": newly_matched,
                    "reason": "matched_on_demand_sha",
                })
                continue

            # 4. Offline-only SHA match or offline unhashed candidate or incomplete inventory -> verification_pending
            if offline_matched:
                results.append({
                    "client_id": cid,
                    "status": "verification_pending",
                    "matched_media_ids": [x["id"] for x in offline_matched] if mode == "badge_only" else [],
                    "matched_media": offline_matched if mode == "badge_only" else [],
                    "reason": "offline_storage_unverified",
                })
                continue

            if unresolved_online_pending:
                results.append({
                    "client_id": cid,
                    "status": "verification_pending",
                    "matched_media_ids": [],
                    "matched_media": [],
                    "reason": "hashing_in_progress",
                })
                continue

            if unresolved_offline_pending or (mode == "backup" and (not all_inventories_complete or any_offline_storage)):
                reason = (
                    "offline_storage_unverified"
                    if (unresolved_offline_pending or any_offline_storage)
                    else "incomplete_inventory"
                )
                results.append({
                    "client_id": cid,
                    "status": "verification_pending",
                    "matched_media_ids": [],
                    "matched_media": [],
                    "reason": reason,
                })
                continue

            results.append({
                "client_id": cid,
                "status": "upload_required",
                "matched_media_ids": [],
                "matched_media": [],
                "reason": "not_found_in_das",
            })

        # Fetch latest_revision AFTER on-demand SHA computations so newly confirmed revisions are reflected
        with self.db.read() as conn:
            rev_row = conn.execute("SELECT COALESCE(MAX(revision), 0) FROM backup_presence_events").fetchone()
            latest_revision = int(rev_row[0] if rev_row else 0)

        if results and mode == "backup":
            up_cnt = sum(1 for r in results if r["status"] == "upload_required")
            dup_cnt = sum(1 for r in results if r["status"] == "verified_existing")
            pend_cnt = sum(1 for r in results if r["status"] == "verification_pending")
            reasons = sorted({str(r.get("reason") or "") for r in results if r["status"] == "verification_pending" and r.get("reason")})
            reason_ko_map = {
                "incomplete_inventory": "미스캔 저장소 있음(Mac에서 동기화 1회 필요)",
                "offline_storage_unverified": "오프라인 DAS 연결 대기",
                "hashing_in_progress": "기존 파일 해시 계산 중",
            }
            reason_txt = ", ".join(reason_ko_map.get(x, x) for x in reasons)
            parts = [f"중복 확인 {len(results)}건: 업로드 대상 {up_cnt} · 기존 중복 {dup_cnt}"]
            if pend_cnt > 0:
                parts.append(f"대기 {pend_cnt}" + (f" ({reason_txt})" if reason_txt else ""))
            self._record_activity(
                "check_batch",
                device_id=device_id,
                detail=" · ".join(parts),
            )

        return {
            "presence_revision": latest_revision,
            "results": results,
        }

    # -------------------- CHUNKED UPLOAD LIFECYCLE --------------------

    def init_upload(
        self,
        *,
        device_id: str,
        principal_id: str,
        catalog_epoch: int,
        storage_id: int,
        target_subdir: str,
        filename: str,
        file_size: int,
        sha256: str,
        resource_type: str = "primary",
        live_group_id: str | None = None,
        captured_local_yymmdd: str | None = None,
        captured_at_ms: int | None = None,
        source_mtime_ms: int | None = None,
    ) -> dict[str, Any]:
        if file_size <= 0 or file_size > MAX_BACKUP_FILE_BYTES:
            raise HTTPException(413, "허용된 파일 크기 범위를 초과했습니다.")
        sha = sha256.lower().strip()
        if len(sha) != 64 or any(c not in "0123456789abcdef" for c in sha):
            raise HTTPException(422, "올바른 SHA-256 해시가 아닙니다.")

        clean_name = sanitize_backup_filename(filename)
        st, root, vol_identity, _caps = self._resolve_verified_storage(storage_id, for_write=True)
        if self.root_target_mode:
            clean_subdir = ""
        else:
            base_dir = self._require_storage_backup_base_dir(st)
            clean_subdir = resolve_anchored_backup_subdir(base_dir, target_subdir)
        vol_uuid = (st.get("volume_uuid") or "").strip() or None

        # Free space guard (507 Insufficient Storage)
        usage = shutil.disk_usage(root)
        if usage.free < file_size + MIN_FREE_DISK_RESERVE_BYTES:
            raise HTTPException(507, "대상 저장소의 여유 공간이 부족합니다.")

        # Whole-DAS dedup gate before reserving
        chk = self.check_batch(
            items=[{"client_id": "init", "file_size": file_size, "sha256": sha}],
            mode="backup",
            device_id=device_id,
        )["results"][0]
        if chk["status"] == "verified_existing":
            return {
                "status": "verified_existing",
                "matched_media_ids": chk["matched_media_ids"],
                "matched_media": chk.get("matched_media", []),
            }
        if chk["status"] == "verification_pending":
            return {
                "status": "verification_pending",
                "reason": chk["reason"],
            }

        now_iso = utcnow_iso()
        now_ts = int(time.time())
        lease_until = now_ts + UPLOAD_LEASE_TTL_SEC
        yymmdd = sanitize_yymmdd(captured_local_yymmdd, now_iso)
        root_identity = str(root)
        new_upload_id = uuid.uuid4().hex
        tmp_rel_path = f"{UPLOAD_STAGING_DIR}/{new_upload_id}.tmp"

        expired_to_unlink: list[tuple[int, str]] = []
        resumed_result: dict[str, Any] | None = None
        early_result: dict[str, Any] | None = None

        # Load storage status map outside write lock to verify any concurrent media_items match
        with self.db.read() as conn:
            st_map, _ = self._load_storage_status_map(conn)

        # Clean up expired claims for this content first, then reserve atomically
        with self.db.write() as conn:
            conn.execute("BEGIN IMMEDIATE")
            expired = conn.execute(
                """
                SELECT upload_id, storage_id, tmp_rel_path
                FROM backup_uploads
                WHERE sha256 = ? AND file_size = ?
                  AND phase IN ('reserved', 'receiving')
                  AND lease_until < ?
                """,
                (sha, file_size, now_ts),
            ).fetchall()
            for exp in expired:
                conn.execute(
                    "UPDATE backup_uploads SET phase = 'aborted', updated_at = ? WHERE upload_id = ?",
                    (now_iso, exp["upload_id"]),
                )
                expired_to_unlink.append((int(exp["storage_id"]), str(exp["tmp_rel_path"])))

            # Re-verify no existing online media_items inside the BEGIN IMMEDIATE transaction
            dups = conn.execute(
                "SELECT id, storage_id, rel_path, file_size, mtime_ns FROM media_items WHERE full_sha256 = ? AND file_size = ? AND is_missing = 0",
                (sha, file_size),
            ).fetchall()
            online_dups: list[dict[str, int]] = []
            offline_dup_found = False
            for d in dups:
                ok_on, is_off = self._verify_online_media_row(d, st_map)
                if ok_on:
                    online_dups.append({"id": int(d["id"]), "storage_id": int(d["storage_id"])})
                elif is_off:
                    offline_dup_found = True
            if online_dups:
                early_result = {
                    "status": "verified_existing",
                    "matched_media_ids": [x["id"] for x in online_dups],
                    "matched_media": online_dups,
                }
            elif offline_dup_found:
                early_result = {"status": "verification_pending", "reason": "offline_storage_unverified"}
            else:
                # Check active claim
                existing = conn.execute(
                    """
                    SELECT * FROM backup_uploads
                    WHERE sha256 = ? AND file_size = ?
                      AND phase IN ('reserved', 'receiving', 'publishing')
                    LIMIT 1
                    """,
                    (sha, file_size),
                ).fetchone()
                if existing is not None:
                    if (
                        existing["device_id"] == device_id
                        and existing["principal_id"] == principal_id
                        and int(existing["catalog_epoch"]) == catalog_epoch
                        and existing["phase"] in ("reserved", "receiving")
                        and int(existing["storage_id"]) == storage_id
                        and existing["volume_identity"] == vol_identity
                    ):
                        same_dest = (
                            unicodedata.normalize("NFC", str(existing["target_subdir"])).casefold()
                            == clean_subdir.casefold()
                        )
                        # Verify staging .tmp still exists for accepted_offset > 0
                        tmp_ok = False
                        if same_dest:
                            try:
                                sfd_chk = _open_dir_nofollow(root, UPLOAD_STAGING_DIR, create=False)
                                try:
                                    st_tmp = os.lstat(Path(existing["tmp_rel_path"]).name, dir_fd=sfd_chk)
                                    tmp_ok = stat.S_ISREG(st_tmp.st_mode) and st_tmp.st_size >= int(existing["accepted_offset"])
                                finally:
                                    os.close(sfd_chk)
                            except (HTTPException, OSError):
                                tmp_ok = False
                        if same_dest and tmp_ok:
                            new_gen = int(existing["lease_generation"]) + 1
                            conn.execute(
                                """
                                UPDATE backup_uploads
                                SET lease_generation = ?, lease_until = ?, updated_at = ?
                                WHERE upload_id = ?
                                """,
                                (new_gen, lease_until, now_iso, existing["upload_id"]),
                            )
                            resumed_result = {
                                "status": "resumed",
                                "upload_id": existing["upload_id"],
                                "chunk_size": int(existing["chunk_size"]),
                                "accepted_offset": int(existing["accepted_offset"]),
                                "lease_generation": new_gen,
                            }
                        else:
                            # Missing/corrupt .tmp: abort stale session and reserve cleanly below
                            conn.execute(
                                "UPDATE backup_uploads SET phase = 'aborted', updated_at = ? WHERE upload_id = ?",
                                (now_iso, existing["upload_id"]),
                            )
                            expired_to_unlink.append((int(existing["storage_id"]), str(existing["tmp_rel_path"])))
                    else:
                        early_result = {"status": "in_progress", "reason": "active_upload_in_progress"}

                if early_result is None and resumed_result is None:
                    conn.execute(
                        """
                        INSERT INTO backup_uploads (
                            upload_id, sha256, file_size, catalog_epoch, principal_id, device_id,
                            storage_id, volume_identity, root_identity, target_subdir, original_filename,
                            resource_type, live_group_id, captured_local_yymmdd, captured_at_ms, source_mtime_ms,
                            tmp_rel_path, accepted_offset, chunk_size, lease_generation, phase,
                            lease_until, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 1, 'reserved', ?, ?, ?)
                        """,
                        (
                            new_upload_id, sha, file_size, catalog_epoch, principal_id, device_id,
                            storage_id, vol_identity, root_identity, clean_subdir, clean_name,
                            resource_type, live_group_id, yymmdd, captured_at_ms, source_mtime_ms,
                            tmp_rel_path, DEFAULT_CHUNK_SIZE, lease_until, now_iso, now_iso,
                        ),
                    )

        # Unlink expired staging files OUTSIDE DB lock on each row's OWN storage root
        if expired_to_unlink and not self.db.get_runtime_settings().strict_das_readonly:
            for exp_sid, exp_tmp in expired_to_unlink:
                exp_info = st_map.get(exp_sid)
                if exp_info and exp_info["online"] and exp_info["root"] is not None:
                    self._unlink_staging_file(exp_info["root"], exp_tmp)

        if early_result is not None:
            return early_result
        if resumed_result is not None:
            self._record_activity(
                "upload_resumed",
                device_id=device_id,
                storage_id=storage_id,
                storage_name=st.get("name"),
                filename=clean_name,
                rel_path=clean_subdir,
                file_size=file_size,
                detail="중단된 업로드 이어서 전송",
            )
            return resumed_result

        # Create exclusive staging file on target volume (tracked & guarded outside DB lock!)
        staging_dir_fd: int | None = None
        try:
            with self.coord.track_operation(
                storage_id,
                kind="upload_init",
                device_id=device_id,
                volume_uuid=vol_uuid,
                workspace_id=self.workspace_id,
            ) as cancel_ev:
                if cancel_ev.is_set():
                    raise StorageQuiescingError("저장소 분리 또는 취소가 진행 중입니다.")
                staging_dir_fd = _open_dir_nofollow(root, UPLOAD_STAGING_DIR, create=True)
                tmp_name = f"{new_upload_id}.tmp"
                oflags = os.O_CREAT | os.O_EXCL | os.O_WRONLY
                if hasattr(os, "O_NOFOLLOW"):
                    oflags |= os.O_NOFOLLOW
                fd = os.open(tmp_name, oflags, 0o600, dir_fd=staging_dir_fd)
                os.close(fd)
        except Exception:
            with self.db.write() as conn:
                conn.execute(
                    "UPDATE backup_uploads SET phase = 'aborted', updated_at = ? WHERE upload_id = ?",
                    (utcnow_iso(), new_upload_id),
                )
            raise
        finally:
            if staging_dir_fd is not None:
                os.close(staging_dir_fd)

        self._record_activity(
            "upload_started",
            device_id=device_id,
            storage_id=storage_id,
            storage_name=st.get("name"),
            filename=clean_name,
            rel_path=clean_subdir,
            file_size=file_size,
            detail="업로드 시작",
        )
        return {
            "status": "reserved",
            "upload_id": new_upload_id,
            "chunk_size": DEFAULT_CHUNK_SIZE,
            "accepted_offset": 0,
            "lease_generation": 1,
        }

    def get_upload_status(
        self,
        *,
        upload_id: str,
        device_id: str,
        recheck_auth: Callable[[], None] | None = None,
    ) -> dict[str, Any]:
        if recheck_auth is not None:
            recheck_auth()
        with self.db.read() as conn:
            row = conn.execute(
                "SELECT * FROM backup_uploads WHERE upload_id = ? AND device_id = ?",
                (upload_id, device_id),
            ).fetchone()
        if not row:
            raise HTTPException(404, "업로드 세션을 찾을 수 없습니다.")
        return {
            "upload_id": row["upload_id"],
            "phase": row["phase"],
            "accepted_offset": int(row["accepted_offset"]),
            "file_size": int(row["file_size"]),
            "chunk_size": int(row["chunk_size"]),
            "lease_generation": int(row["lease_generation"]),
            "committed_media_id": row["committed_media_id"],
        }

    def put_chunk(
        self,
        *,
        upload_id: str,
        device_id: str,
        catalog_epoch: int,
        offset: int,
        lease_generation: int,
        data: bytes,
        recheck_auth: Callable[[], None],
    ) -> dict[str, Any]:
        if offset < 0:
            raise HTTPException(422, "잘못된 청크 오프셋입니다.")
        if not data:
            raise HTTPException(422, "빈 청크는 업로드할 수 없습니다.")

        with self._get_upload_lock(upload_id):
            recheck_auth()
            with self.db.read() as conn:
                row = conn.execute(
                    "SELECT * FROM backup_uploads WHERE upload_id = ? AND device_id = ?",
                    (upload_id, device_id),
                ).fetchone()
            if not row:
                raise HTTPException(404, "업로드 세션을 찾을 수 없습니다.")
            if int(row["catalog_epoch"]) != catalog_epoch:
                raise HTTPException(409, "카탈로그 세대가 변경되어 업로드를 다시 시작해야 합니다.")
            if row["phase"] == "committed":
                return {
                    "ok": True,
                    "accepted_offset": int(row["file_size"]),
                    "phase": "committed",
                    "committed_media_id": row["committed_media_id"],
                }
            if row["phase"] not in ("reserved", "receiving"):
                raise HTTPException(409, f"업로드할 수 없는 상태입니다: {row['phase']}")
            if int(row["lease_generation"]) != lease_generation:
                raise HTTPException(409, "만료되었거나 갱신된 업로드 세션입니다.")
            if int(row["lease_until"]) < int(time.time()):
                raise HTTPException(409, "업로드 임대 시간이 만료되었습니다.")

            accepted = int(row["accepted_offset"])
            fsize = int(row["file_size"])
            chunk_limit = int(row["chunk_size"])
            if len(data) > chunk_limit:
                raise HTTPException(413, "청크 크기가 허용 한도를 초과했습니다.")

            # Idempotent duplicate chunk ACK
            if offset + len(data) <= accepted:
                return {
                    "ok": True,
                    "accepted_offset": accepted,
                    "phase": row["phase"],
                }
            if offset != accepted:
                raise HTTPException(
                    409,
                    detail=f"오프셋 불일치 (expected={accepted}, got={offset})",
                )
            if offset + len(data) > fsize:
                raise HTTPException(422, "전송 데이터가 선언된 파일 크기를 초과합니다.")

            sid = int(row["storage_id"])
            st, root, vol_identity, _caps = self._resolve_verified_storage(sid, for_write=True)
            if vol_identity != row["volume_identity"]:
                raise HTTPException(503, "대상 볼륨이 변경되어 업로드를 중단합니다.")

            vol_uuid = (st.get("volume_uuid") or "").strip() or None
            with self.coord.track_operation(
                sid,
                kind="upload_chunk",
                device_id=device_id,
                volume_uuid=vol_uuid,
                workspace_id=self.workspace_id,
            ) as cancel_ev:
                if cancel_ev.is_set():
                    raise StorageQuiescingError("작업이 취소되었습니다.")
                staging_fd = _open_dir_nofollow(root, UPLOAD_STAGING_DIR, create=False)
                try:
                    tmp_name = Path(row["tmp_rel_path"]).name
                    wflags = os.O_RDWR
                    if hasattr(os, "O_NOFOLLOW"):
                        wflags |= os.O_NOFOLLOW
                    try:
                        fd = os.open(tmp_name, wflags, dir_fd=staging_fd)
                    except FileNotFoundError as exc:
                        raise HTTPException(409, "임시 업로드 파일을 찾을 수 없습니다. 업로드를 다시 시작해 주세요.") from exc
                    except OSError as exc:
                        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                            raise HTTPException(403, "심볼릭 링크 파일은 허용되지 않습니다.") from exc
                        raise
                    try:
                        cur_size = os.fstat(fd).st_size
                        if cur_size > accepted:
                            os.ftruncate(fd, accepted)
                        elif cur_size < accepted:
                            raise HTTPException(409, "임시 파일 상태가 불일치합니다. 업로드를 다시 시작해 주세요.")
                        os.lseek(fd, offset, os.SEEK_SET)
                        written = 0
                        while written < len(data):
                            if cancel_ev.is_set():
                                raise StorageQuiescingError("업로드 도중 작업이 취소되었습니다.")
                            n = os.write(fd, data[written:])
                            if n <= 0:
                                raise OSError("short write")
                            written += n
                        fsync_fd(fd)
                    except OSError as exc:
                        if exc.errno == errno.ENOSPC:
                            raise HTTPException(507, "대상 저장소의 여유 공간이 부족합니다.") from exc
                        raise
                    finally:
                        os.close(fd)
                finally:
                    os.close(staging_fd)

            recheck_auth()
            next_offset = offset + len(data)
            next_lease = int(time.time()) + UPLOAD_LEASE_TTL_SEC
            now_iso = utcnow_iso()
            with self.db.write() as conn:
                cur = conn.execute(
                    """
                    UPDATE backup_uploads
                    SET accepted_offset = ?, phase = 'receiving', lease_until = ?, updated_at = ?
                    WHERE upload_id = ? AND lease_generation = ?
                      AND phase IN ('reserved', 'receiving') AND accepted_offset = ?
                    """,
                    (next_offset, next_lease, now_iso, upload_id, lease_generation, accepted),
                )
                if cur.rowcount == 0:
                    raise HTTPException(409, "업로드 세션 상태가 변경되었습니다.")

            self._broadcast_activity_throttled()
            return {
                "ok": True,
                "accepted_offset": next_offset,
                "phase": "receiving",
            }

    def _resolve_live_sibling_stem(
        self,
        conn: sqlite3.Connection,
        *,
        device_id: str,
        storage_id: int,
        target_subdir: str,
        live_group_id: str | None,
        exclude_upload_id: str,
    ) -> str | None:
        if not live_group_id:
            return None
        sib = conn.execute(
            """
            SELECT committed_rel_path, publish_candidate_rel_path
            FROM backup_uploads
            WHERE device_id = ? AND storage_id = ? AND target_subdir = ?
              AND live_group_id = ? AND upload_id != ?
              AND phase IN ('publishing', 'committed')
            ORDER BY updated_at DESC
            LIMIT 1
            """,
            (device_id, storage_id, target_subdir, live_group_id, exclude_upload_id),
        ).fetchone()
        if not sib:
            return None
        rel = sib["committed_rel_path"] or sib["publish_candidate_rel_path"]
        return Path(rel).stem if rel else None

    def _compute_file_sha_dirfd(self, dir_fd: int, name: str) -> tuple[str | None, os.stat_result | None]:
        flags = os.O_RDONLY
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        try:
            fd = os.open(name, flags, dir_fd=dir_fd)
        except OSError:
            return None, None
        try:
            st_before = os.fstat(fd)
            if not stat.S_ISREG(st_before.st_mode):
                return None, None
            sha, st_after = compute_full_sha256_fd(fd)
            return sha, st_after
        except OSError:
            return None, None
        finally:
            os.close(fd)

    def _compute_file_sha_path(self, path: Path) -> str | None:
        try:
            flags = os.O_RDONLY
            if hasattr(os, "O_NOFOLLOW"):
                flags |= os.O_NOFOLLOW
            fd = os.open(str(path), flags)
            try:
                sha, _ = compute_full_sha256_fd(fd)
                return sha
            finally:
                os.close(fd)
        except OSError:
            return None

    def _commit_published_media(
        self,
        *,
        upload_id: str,
        storage_id: int,
        rel_path: str,
        dir_path: str,
        filename: str,
        file_size: int,
        mtime_ns: int,
        sha256: str,
        fast_hash: str,
        captured_at_ms: int | None,
    ) -> int:
        now_iso = utcnow_iso()
        ext = Path(filename).suffix.lower()
        stem = Path(filename).stem
        mtype = classify_media_type(ext) or "photo"

        cap_iso: str | None = None
        cap_year: int | None = None
        cap_month: int | None = None
        cap_day: int | None = None
        date_source = "mtime"
        if captured_at_ms and captured_at_ms > 0:
            try:
                dt = datetime.fromtimestamp(captured_at_ms / 1000.0, tz=timezone.utc)
                cap_iso = dt.isoformat()
                cap_year, cap_month, cap_day = dt.year, dt.month, dt.day
                date_source = "exif"
            except Exception:
                pass

        with self.db.write() as conn:
            conn.execute("BEGIN IMMEDIATE")
            existing = conn.execute(
                "SELECT id, is_missing, full_sha256, file_size, mtime_ns FROM media_items WHERE storage_id = ? AND rel_path = ?",
                (storage_id, rel_path),
            ).fetchone()

            media_id: int
            if existing is not None:
                is_same_live_file = (
                    int(existing["is_missing"]) == 0
                    and int(existing["file_size"]) == file_size
                    and int(existing["mtime_ns"] or 0) == mtime_ns
                )
                is_same_missing_file = (
                    int(existing["is_missing"]) == 1
                    and existing["full_sha256"] == sha256
                    and int(existing["file_size"]) == file_size
                )
                if is_same_missing_file:
                    # D10 restore/re-backup of exact same missing file
                    media_id = int(existing["id"])
                    conn.execute(
                        """
                        UPDATE media_items
                        SET is_missing = 0, mtime_ns = ?, fast_hash = ?, full_sha256 = ?,
                            index_stage = 'discovered', index_error = NULL, updated_at = ?
                        WHERE id = ?
                        """,
                        (mtime_ns, fast_hash, sha256, now_iso, media_id),
                    )
                elif is_same_live_file:
                    # Indexer raced and already discovered this exact published file (same size + mtime)
                    media_id = int(existing["id"])
                    conn.execute(
                        """
                        UPDATE media_items
                        SET fast_hash = COALESCE(fast_hash, ?),
                            full_sha256 = ?,
                            updated_at = ?
                        WHERE id = ?
                        """,
                        (fast_hash, sha256, now_iso, media_id),
                    )
                else:
                    # Different content occupying either an is_missing=1 row OR an unscanned externally-deleted row!
                    old_id = int(existing["id"])
                    conn.execute("DELETE FROM media_fts WHERE rowid = ?", (old_id,))
                    conn.execute("DELETE FROM media_items WHERE id = ?", (old_id,))
                    record_presence_event(
                        conn, media_id=old_id, storage_id=storage_id, event_type="deleted"
                    )
                    cur = conn.execute(
                        """
                        INSERT INTO media_items (
                            storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                            file_size, fast_hash, full_sha256, mtime_ns, is_missing, index_stage,
                            captured_at, date_source, capture_year, capture_month, capture_day,
                            created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'discovered', ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            storage_id, rel_path, dir_path, filename, stem, ext, mtype,
                            file_size, fast_hash, sha256, mtime_ns,
                            cap_iso, date_source, cap_year, cap_month, cap_day,
                            now_iso, now_iso,
                        ),
                    )
                    media_id = int(cur.lastrowid)
            else:
                cur = conn.execute(
                    """
                    INSERT INTO media_items (
                        storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                        file_size, fast_hash, full_sha256, mtime_ns, is_missing, index_stage,
                        captured_at, date_source, capture_year, capture_month, capture_day,
                        created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'discovered', ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        storage_id, rel_path, dir_path, filename, stem, ext, mtype,
                        file_size, fast_hash, sha256, mtime_ns,
                        cap_iso, date_source, cap_year, cap_month, cap_day,
                        now_iso, now_iso,
                    ),
                )
                media_id = int(cur.lastrowid)

            conn.execute(
                """
                INSERT INTO backup_index_queue (storage_id, media_id, rel_path, state, created_at, updated_at)
                VALUES (?, ?, ?, 'pending', ?, ?)
                """,
                (storage_id, media_id, rel_path, now_iso, now_iso),
            )
            record_presence_event(
                conn,
                media_id=media_id,
                storage_id=storage_id,
                event_type="sha_confirmed",
                file_size=file_size,
                full_sha256=sha256,
            )
            conn.execute(
                """
                UPDATE backup_uploads
                SET phase = 'committed', committed_media_id = ?, committed_rel_path = ?, updated_at = ?
                WHERE upload_id = ?
                """,
                (media_id, rel_path, now_iso, upload_id),
            )
        self._wake_event.set()
        return media_id

    def _commit_existing_dedup(
        self,
        *,
        upload_id: str,
        storage_id: int,
        rel_path: str,
        dir_path: str,
        filename: str,
        file_size: int,
        mtime_ns: int,
        sha256: str,
        fast_hash: str,
        captured_at_ms: int | None,
        known_media_id: int | None = None,
    ) -> int:
        """Commit an idempotent dedup completion (ensuring media_id is non-null & phase='committed')."""
        if known_media_id is not None:
            with self.db.write() as conn:
                conn.execute(
                    """
                    UPDATE backup_uploads
                    SET phase = 'committed', committed_media_id = ?, committed_rel_path = ?, updated_at = ?
                    WHERE upload_id = ?
                    """,
                    (known_media_id, rel_path, utcnow_iso(), upload_id),
                )
            return known_media_id
        return self._commit_published_media(
            upload_id=upload_id,
            storage_id=storage_id,
            rel_path=rel_path,
            dir_path=dir_path,
            filename=filename,
            file_size=file_size,
            mtime_ns=mtime_ns,
            sha256=sha256,
            fast_hash=fast_hash,
            captured_at_ms=captured_at_ms,
        )

    def complete_upload(
        self,
        *,
        upload_id: str,
        device_id: str,
        catalog_epoch: int,
        lease_generation: int,
        recheck_auth: Callable[[], None],
    ) -> dict[str, Any]:
        with self._get_upload_lock(upload_id):
            recheck_auth()
            with self.db.read() as conn:
                row = conn.execute(
                    "SELECT * FROM backup_uploads WHERE upload_id = ? AND device_id = ?",
                    (upload_id, device_id),
                ).fetchone()
            if not row:
                raise HTTPException(404, "업로드 세션을 찾을 수 없습니다.")
            if row["phase"] == "committed":
                # Idempotent completion receipt for same device
                return {
                    "ok": True,
                    "status": "uploaded",
                    "media_id": row["committed_media_id"],
                    "storage_id": int(row["storage_id"]),
                    "rel_path": row["committed_rel_path"],
                    "sha256": row["sha256"],
                    "file_size": int(row["file_size"]),
                }
            if int(row["catalog_epoch"]) != catalog_epoch:
                raise HTTPException(409, "카탈로그 세대가 변경되어 업로드를 완료할 수 없습니다.")
            if int(row["lease_generation"]) != lease_generation:
                raise HTTPException(409, "만료되었거나 갱신된 업로드 세션입니다.")
            if row["phase"] not in ("reserved", "receiving", "publishing"):
                raise HTTPException(409, f"완료할 수 없는 업로드 상태입니다: {row['phase']}")

            now_ts = int(time.time())
            if row["phase"] != "publishing" and int(row["lease_until"]) < now_ts:
                raise HTTPException(409, "업로드 세션 임대가 만료되었습니다. 다시 시도해 주세요.")

            expected_size = int(row["file_size"])
            expected_sha = row["sha256"]
            if int(row["accepted_offset"]) != expected_size:
                raise HTTPException(
                    409,
                    f"아직 모든 청크가 전송되지 않았습니다 ({row['accepted_offset']}/{expected_size}).",
                )

            sid = int(row["storage_id"])
            st, root, vol_identity, caps = self._resolve_verified_storage(sid, for_write=True)
            if vol_identity != row["volume_identity"]:
                raise HTTPException(503, "대상 볼륨이 변경되어 게시를 중단합니다.")

            vol_uuid = (st.get("volume_uuid") or "").strip() or None
            tmp_name = Path(row["tmp_rel_path"]).name

            # Idempotent retry recovery if a previous attempt renamed the file before failing DB commit
            if row["phase"] == "publishing" and row["publish_candidate_rel_path"]:
                cand_rel_prev = str(row["publish_candidate_rel_path"])
                cand_parent = str(Path(cand_rel_prev).parent).replace("\\", "/")
                if cand_parent == ".":
                    cand_parent = ""
                cand_base = Path(cand_rel_prev).name
                try:
                    pfd = _open_dir_nofollow(root, cand_parent, create=False)
                except (HTTPException, OSError):
                    pfd = None
                if pfd is not None:
                    try:
                        prev_sha, prev_stat = self._compute_file_sha_dirfd(pfd, cand_base)
                    finally:
                        os.close(pfd)
                    if prev_sha == expected_sha and prev_stat is not None and prev_stat.st_size == expected_size:
                        fh_prev = compute_fast_hash(root / cand_rel_prev, expected_size)
                        media_id = self._commit_published_media(
                            upload_id=upload_id,
                            storage_id=sid,
                            rel_path=cand_rel_prev,
                            dir_path=cand_parent,
                            filename=cand_base,
                            file_size=expected_size,
                            mtime_ns=prev_stat.st_mtime_ns,
                            sha256=expected_sha,
                            fast_hash=fh_prev,
                            captured_at_ms=row["captured_at_ms"],
                        )
                        self._unlink_staging_file(root, row["tmp_rel_path"])
                        return {
                            "ok": True,
                            "status": "uploaded",
                            "media_id": media_id,
                            "storage_id": sid,
                            "rel_path": cand_rel_prev,
                            "sha256": expected_sha,
                            "file_size": expected_size,
                        }

            # Validate configured base dir & anchored target_subdir BEFORE hashing large files
            if self.root_target_mode:
                base_dir = ""
                target_subdir = ""
            else:
                base_dir = self._require_storage_backup_base_dir(st)
                target_subdir = resolve_anchored_backup_subdir(base_dir, row["target_subdir"])

            # Renew lease before hashing large files so another device cannot expire us mid-SHA
            with self.db.write() as conn:
                cur = conn.execute(
                    """
                    UPDATE backup_uploads
                    SET lease_until = ?, updated_at = ?
                    WHERE upload_id = ? AND lease_generation = ?
                      AND phase IN ('reserved', 'receiving', 'publishing')
                    """,
                    (now_ts + UPLOAD_LEASE_TTL_SEC, utcnow_iso(), upload_id, lease_generation),
                )
                if cur.rowcount == 0:
                    raise HTTPException(409, "업로드 세션 상태가 변경되었습니다.")

            with self.coord.track_operation(
                sid,
                kind="publish",
                device_id=device_id,
                volume_uuid=vol_uuid,
                workspace_id=self.workspace_id,
            ) as cancel_ev:
                # 1. Verify full SHA-256, exact byte length, media signature, timestamp & fsync via O_NOFOLLOW FD
                sfd_verify = _open_dir_nofollow(root, UPLOAD_STAGING_DIR, create=False)
                try:
                    rflags = os.O_RDONLY
                    if hasattr(os, "O_NOFOLLOW"):
                        rflags |= os.O_NOFOLLOW
                    try:
                        tmp_fd = os.open(tmp_name, rflags, dir_fd=sfd_verify)
                    except FileNotFoundError as exc:
                        raise HTTPException(409, "임시 업로드 파일을 찾을 수 없습니다.") from exc
                    except OSError as exc:
                        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                            raise HTTPException(403, "심볼릭 링크 파일은 허용되지 않습니다.") from exc
                        raise
                    try:
                        st_before = os.fstat(tmp_fd)
                        if not stat.S_ISREG(st_before.st_mode):
                            raise HTTPException(403, "일반 파일만 업로드할 수 있습니다.")
                        actual_sha, st_stat = compute_full_sha256_fd(tmp_fd, cancel_event=cancel_ev)
                        ext = Path(row["original_filename"]).suffix.lower()
                        sig_ok = verify_media_signature_fd(tmp_fd, ext)
                        if st_stat.st_size == expected_size and actual_sha == expected_sha and sig_ok:
                            ts_ms = row["captured_at_ms"] or row["source_mtime_ms"]
                            if ts_ms and int(ts_ms) > 0:
                                ts_sec = int(ts_ms) / 1000.0
                                if 0 < ts_sec <= 4102444800:
                                    try:
                                        if os.utime in os.supports_fd:
                                            os.utime(tmp_fd, (ts_sec, ts_sec))
                                    except OSError:
                                        pass
                            fsync_fd(tmp_fd)
                            final_mtime_ns = os.fstat(tmp_fd).st_mtime_ns
                        else:
                            final_mtime_ns = st_stat.st_mtime_ns
                    finally:
                        os.close(tmp_fd)
                finally:
                    os.close(sfd_verify)

                if st_stat.st_size != expected_size or actual_sha != expected_sha:
                    self._unlink_staging_file(root, row["tmp_rel_path"])
                    with self.db.write() as conn:
                        conn.execute(
                            "UPDATE backup_uploads SET phase = 'aborted', updated_at = ? WHERE upload_id = ?",
                            (utcnow_iso(), upload_id),
                        )
                    raise HTTPException(422, "업로드된 파일의 무결성(SHA-256/크기) 검증에 실패했습니다.")

                if not sig_ok:
                    self._unlink_staging_file(root, row["tmp_rel_path"])
                    with self.db.write() as conn:
                        conn.execute(
                            "UPDATE backup_uploads SET phase = 'aborted', updated_at = ? WHERE upload_id = ?",
                            (utcnow_iso(), upload_id),
                        )
                    raise HTTPException(422, "손상되었거나 유효하지 않은 미디어 파일입니다.")

                # 2. Final whole-DAS duplicate check before publishing (strictly online + live disk verified!)
                with self.db.read() as conn:
                    st_map, _ = self._load_storage_status_map(conn)
                    dups = conn.execute(
                        "SELECT id, storage_id, rel_path, file_size, mtime_ns FROM media_items WHERE full_sha256 = ? AND file_size = ? AND is_missing = 0",
                        (actual_sha, expected_size),
                    ).fetchall()
                verified_dup: Any | None = None
                offline_dup_only = False
                for d in dups:
                    ok_on, is_off = self._verify_online_media_row(d, st_map)
                    if ok_on:
                        # Re-verify live content SHA on disk before discarding newly uploaded bytes
                        # (guards against in-place edits that preserve file_size + mtime_ns).
                        sinfo_d = st_map.get(int(d["storage_id"]))
                        live_sha = (
                            self._compute_file_sha_path(sinfo_d["root"] / d["rel_path"])
                            if sinfo_d and sinfo_d.get("root") is not None
                            else None
                        )
                        if live_sha == actual_sha:
                            verified_dup = d
                            break
                        # Stale SHA detected on disk -> invalidate cached full_sha256 so future checks stay accurate
                        with self.db.write() as conn:
                            conn.execute(
                                "UPDATE media_items SET full_sha256 = ?, updated_at = ? WHERE id = ?",
                                (live_sha, utcnow_iso(), int(d["id"])),
                            )
                        continue
                    if is_off:
                        offline_dup_only = True

                if verified_dup is not None:
                    self._unlink_staging_file(root, row["tmp_rel_path"])
                    dedup_mid = self._commit_existing_dedup(
                        upload_id=upload_id,
                        storage_id=int(verified_dup["storage_id"]),
                        rel_path=str(verified_dup["rel_path"]),
                        dir_path=str(Path(verified_dup["rel_path"]).parent).replace("\\", "/"),
                        filename=Path(verified_dup["rel_path"]).name,
                        file_size=expected_size,
                        mtime_ns=final_mtime_ns,
                        sha256=actual_sha,
                        fast_hash="",
                        captured_at_ms=row["captured_at_ms"],
                        known_media_id=int(verified_dup["id"]),
                    )
                    self._record_activity(
                        "dedup_skipped",
                        device_id=device_id,
                        storage_id=int(verified_dup["storage_id"]),
                        filename=str(row["original_filename"]),
                        rel_path=str(verified_dup["rel_path"]),
                        file_size=expected_size,
                        detail="기존 DAS 파일과 동일하여 중복 건너뜀",
                    )
                    return {
                        "ok": True,
                        "status": "verified_existing",
                        "media_id": dedup_mid,
                        "storage_id": int(verified_dup["storage_id"]),
                        "rel_path": str(verified_dup["rel_path"]),
                        "sha256": actual_sha,
                        "file_size": expected_size,
                    }
                if offline_dup_only:
                    # Do NOT unlink .tmp or falsely claim verified_existing when only an offline DAS matches
                    raise HTTPException(
                        409,
                        "오프라인 저장소에서 동일 해시가 감지되어 중복 여부를 확정할 수 없습니다. DAS 연결 후 다시 시도해 주세요.",
                    )

                fast_hash = compute_fast_hash(root / row["tmp_rel_path"], expected_size)
                yymmdd = sanitize_yymmdd(row["captured_local_yymmdd"], row["created_at"])

                # 3. Publish safely under per-(volume, directory) lock (APFS/HFS+ RENAME_EXCL or exFAT 1A locked rename)
                with self._get_publish_lock(vol_identity, target_subdir):
                    # Re-check configured base_dir inside lock in case web settings changed during hashing
                    if not self.root_target_mode:
                        latest_st = self._get_storage_row(sid)
                        if normalize_storage_backup_base_rel_path(latest_st.get("mobile_backup_base_rel_path")) != base_dir:
                            raise HTTPException(
                                409,
                                "모바일 백업 기준 폴더 설정이 변경되었습니다. 백업 폴더를 다시 지정해 주세요.",
                            )
                    # Resolve Live Photo shared stem INSIDE publish lock so concurrent HEIC+MOV never race
                    base_filename = row["original_filename"]
                    if row["live_group_id"]:
                        with self.db.read() as conn:
                            sib_stem = self._resolve_live_sibling_stem(
                                conn,
                                device_id=device_id,
                                storage_id=sid,
                                target_subdir=target_subdir,
                                live_group_id=row["live_group_id"],
                                exclude_upload_id=upload_id,
                            )
                        if sib_stem:
                            base_filename = f"{sib_stem}{Path(base_filename).suffix}"

                    dest_dir_fd = _open_dir_nofollow(root, target_subdir, create=True)
                    try:
                        staging_dir_fd = _open_dir_nofollow(root, UPLOAD_STAGING_DIR, create=False)
                        try:
                            published_name: str | None = None
                            published_rel: str | None = None
                            dedup_result: dict[str, Any] | None = None
                            did_set_publishing = False

                            def _handle_same_file_collision(existing_name: str) -> dict[str, Any] | None:
                                ex_sha, ex_stat = self._compute_file_sha_dirfd(dest_dir_fd, existing_name)
                                if ex_sha == actual_sha and ex_stat is not None and ex_stat.st_size == expected_size:
                                    ex_rel = f"{target_subdir}/{existing_name}" if target_subdir else existing_name
                                    try:
                                        os.unlink(tmp_name, dir_fd=staging_dir_fd)
                                    except OSError:
                                        pass
                                    mid = self._commit_existing_dedup(
                                        upload_id=upload_id,
                                        storage_id=sid,
                                        rel_path=ex_rel,
                                        dir_path=target_subdir,
                                        filename=existing_name,
                                        file_size=expected_size,
                                        mtime_ns=ex_stat.st_mtime_ns,
                                        sha256=actual_sha,
                                        fast_hash=fast_hash,
                                        captured_at_ms=row["captured_at_ms"],
                                    )
                                    return {
                                        "ok": True,
                                        "status": "verified_existing",
                                        "media_id": mid,
                                        "storage_id": sid,
                                        "rel_path": ex_rel,
                                        "sha256": actual_sha,
                                        "file_size": expected_size,
                                    }
                                return None

                            try:
                                # Hoist case-insensitive directory scan once per publish critical section
                                # (pre-publish lstat / renameatx_np_excl collision checks remain enforced per attempt)
                                existing_entries: dict[str, str] | None = None
                                if not caps.case_sensitive:
                                    existing_entries = {
                                        unicodedata.normalize("NFC", e).casefold(): e
                                        for e in os.listdir(dest_dir_fd)
                                    }

                                for attempt in range(0, 200):
                                    # Final pre-publish verification inside critical section
                                    recheck_auth()
                                    if cancel_ev.is_set() or self.coord.is_quiescing(
                                        sid, vol_uuid, workspace_id=self.workspace_id
                                    ):
                                        raise StorageQuiescingError("게시 직전 저장소 분리 또는 취소가 감지되었습니다.")
                                    if self.db.get_runtime_settings().strict_das_readonly:
                                        raise HTTPException(403, "DAS 읽기 전용 모드가 활성화되어 게시를 중단합니다.")

                                    cand_name = build_collision_candidate(base_filename, yymmdd, attempt)
                                    cand_rel = f"{target_subdir}/{cand_name}" if target_subdir else cand_name

                                    # Case-insensitive & NFC/NFD collision check via dir_fd
                                    if existing_entries is not None:
                                        cand_key = unicodedata.normalize("NFC", cand_name).casefold()
                                        if cand_key in existing_entries:
                                            actual_ex_name = existing_entries[cand_key]
                                            dedup_result = _handle_same_file_collision(actual_ex_name)
                                            if dedup_result is not None:
                                                break
                                            continue

                                    # Pre-commit publish intent BEFORE rename (crash-recovery invariant!)
                                    with self.db.write() as conn:
                                        cur = conn.execute(
                                            """
                                            UPDATE backup_uploads
                                            SET phase = 'publishing', publish_candidate_rel_path = ?, updated_at = ?
                                            WHERE upload_id = ? AND lease_generation = ?
                                              AND phase IN ('reserved', 'receiving', 'publishing')
                                            """,
                                            (cand_rel, utcnow_iso(), upload_id, lease_generation),
                                        )
                                        if cur.rowcount == 0:
                                            raise HTTPException(409, "업로드 세션이 만료되었거나 취소되었습니다.")
                                        did_set_publishing = True

                                    if caps.publish_mode == "rename_excl":
                                        try:
                                            renameatx_np_excl(staging_dir_fd, tmp_name, dest_dir_fd, cand_name)
                                            published_name = cand_name
                                            published_rel = cand_rel
                                            break
                                        except (FileExistsError, IsADirectoryError):
                                            dedup_result = _handle_same_file_collision(cand_name)
                                            if dedup_result is not None:
                                                break
                                            continue
                                    elif caps.publish_mode == "exfat_locked_rename":
                                        # Prefer atomic link()+unlink() (never overwrites existing targets)
                                        # and only fall back to locked lstat+rename on filesystems without hardlinks (exFAT).
                                        linked = False
                                        try:
                                            os.link(
                                                tmp_name,
                                                cand_name,
                                                src_dir_fd=staging_dir_fd,
                                                dst_dir_fd=dest_dir_fd,
                                            )
                                            linked = True
                                        except FileExistsError:
                                            dedup_result = _handle_same_file_collision(cand_name)
                                            if dedup_result is not None:
                                                break
                                            continue
                                        except OSError:
                                            linked = False

                                        if linked:
                                            try:
                                                os.unlink(tmp_name, dir_fd=staging_dir_fd)
                                            except OSError:
                                                pass
                                            published_name = cand_name
                                            published_rel = cand_rel
                                            break

                                        # exFAT fallback: os.lstat(dir_fd=...) detects regular files, dirs, AND dangling symlinks
                                        target_exists = True
                                        try:
                                            os.lstat(cand_name, dir_fd=dest_dir_fd)
                                        except FileNotFoundError:
                                            target_exists = False
                                        if target_exists:
                                            dedup_result = _handle_same_file_collision(cand_name)
                                            if dedup_result is not None:
                                                break
                                            continue
                                        os.rename(
                                            tmp_name,
                                            cand_name,
                                            src_dir_fd=staging_dir_fd,
                                            dst_dir_fd=dest_dir_fd,
                                        )
                                        published_name = cand_name
                                        published_rel = cand_rel
                                        break
                                    else:
                                        raise HTTPException(403, "안전한 파일 게시를 지원하지 않는 볼륨입니다.")

                                if dedup_result is not None:
                                    return dedup_result

                                if not published_name or not published_rel:
                                    raise HTTPException(409, "충돌 없는 파일명을 확보하지 못했습니다.")

                                try:
                                    fsync_fd(dest_dir_fd)
                                except OSError:
                                    pass
                            finally:
                                # Roll back phase to 'receiving' if rename never happened and .tmp is still intact
                                if did_set_publishing and not published_name and dedup_result is None:
                                    tmp_still_there = False
                                    try:
                                        os.lstat(tmp_name, dir_fd=staging_dir_fd)
                                        tmp_still_there = True
                                    except OSError:
                                        tmp_still_there = False
                                    if tmp_still_there:
                                        with self.db.write() as conn:
                                            conn.execute(
                                                """
                                                UPDATE backup_uploads
                                                SET phase = 'receiving', publish_candidate_rel_path = NULL, updated_at = ?
                                                WHERE upload_id = ? AND phase = 'publishing'
                                                """,
                                                (utcnow_iso(), upload_id),
                                            )
                        finally:
                            os.close(staging_dir_fd)
                    finally:
                        os.close(dest_dir_fd)

            media_id = self._commit_published_media(
                upload_id=upload_id,
                storage_id=sid,
                rel_path=published_rel,
                dir_path=target_subdir,
                filename=published_name,
                file_size=expected_size,
                mtime_ns=final_mtime_ns,
                sha256=actual_sha,
                fast_hash=fast_hash,
                captured_at_ms=row["captured_at_ms"],
            )
            self._record_activity(
                "uploaded",
                device_id=device_id,
                storage_id=sid,
                storage_name=st.get("name"),
                filename=published_name,
                rel_path=published_rel,
                file_size=expected_size,
                detail="백업 업로드 완료",
            )
            return {
                "ok": True,
                "status": "uploaded",
                "media_id": media_id,
                "storage_id": sid,
                "rel_path": published_rel,
                "sha256": actual_sha,
                "file_size": expected_size,
            }

    def abort_upload(
        self,
        *,
        upload_id: str,
        device_id: str,
        catalog_epoch: int | None = None,
        recheck_auth: Callable[[], None] | None = None,
    ) -> dict[str, Any]:
        with self._get_upload_lock(upload_id):
            if recheck_auth is not None:
                recheck_auth()
            with self.db.read() as conn:
                row = conn.execute(
                    "SELECT * FROM backup_uploads WHERE upload_id = ? AND device_id = ?",
                    (upload_id, device_id),
                ).fetchone()
            if not row:
                raise HTTPException(404, "업로드 세션을 찾을 수 없습니다.")
            if catalog_epoch is not None and int(row["catalog_epoch"]) != catalog_epoch:
                raise HTTPException(409, "카탈로그 세대가 변경되었습니다.")
            if row["phase"] == "committed":
                return {"ok": True, "phase": "committed"}
            if row["phase"] == "publishing":
                raise HTTPException(409, "파일 게시 확정 단계에서는 취소할 수 없습니다.")

            if not self.db.get_runtime_settings().strict_das_readonly:
                try:
                    st = self._get_storage_row(int(row["storage_id"]))
                    is_online, resolved_root, _ = resolve_storage_mount(st)
                    if is_online and os.path.isdir(resolved_root):
                        root = Path(resolved_root).expanduser().resolve()
                        vol_uuid = (st.get("volume_uuid") or "").strip()
                        cur_vol_id = vol_uuid or f"dev:{os.stat(root).st_dev}"
                        if not row["volume_identity"] or cur_vol_id == row["volume_identity"]:
                            self._unlink_staging_file(root, row["tmp_rel_path"])
                except Exception:
                    pass

            with self.db.write() as conn:
                conn.execute(
                    "UPDATE backup_uploads SET phase = 'aborted', updated_at = ? WHERE upload_id = ?",
                    (utcnow_iso(), upload_id),
                )
            self._record_activity(
                "aborted",
                device_id=device_id,
                storage_id=int(row["storage_id"]),
                filename=str(row["original_filename"]),
                rel_path=str(row["target_subdir"]),
                file_size=int(row["file_size"] or 0),
                detail="업로드 취소됨",
            )
            return {"ok": True, "phase": "aborted"}

    # -------------------- CRASH RECOVERY & PERSISTENT INDEX / SHA WORKER --------------------

    def recover_storage(self, storage_id: int) -> dict[str, int]:
        return self._recover_rows(storage_id=storage_id)

    def recover_on_startup(self) -> dict[str, int]:
        """Recover interrupted publishing uploads and reconcile expired/truncated receiving files."""
        return self._recover_rows(storage_id=None)

    def _recover_rows(self, *, storage_id: int | None) -> dict[str, int]:
        recovered = 0
        aborted = 0
        now_ts = int(time.time())
        now_iso = utcnow_iso()
        is_readonly = self.db.get_runtime_settings().strict_das_readonly

        with self.db.read() as conn:
            if storage_id is not None:
                rows = conn.execute(
                    "SELECT * FROM backup_uploads WHERE storage_id = ? AND phase IN ('reserved', 'receiving', 'publishing')",
                    (storage_id,),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM backup_uploads WHERE phase IN ('reserved', 'receiving', 'publishing')"
                ).fetchall()

        for r in rows:
            rd = dict(r)
            sid = int(rd["storage_id"])
            try:
                st = self._get_storage_row(sid)
            except HTTPException:
                continue
            is_online, resolved_root, _ = resolve_storage_mount(st)
            if not is_online or not os.path.isdir(resolved_root):
                continue  # Leave for recovery when DAS reconnects via recover_storage()
            root = Path(resolved_root).expanduser().resolve()
            vol_uuid = (st.get("volume_uuid") or "").strip()
            cur_vol_id = vol_uuid or f"dev:{os.stat(root).st_dev}"
            if rd.get("volume_identity") and cur_vol_id != rd["volume_identity"]:
                continue

            tmp_name = Path(rd["tmp_rel_path"]).name

            if rd["phase"] == "publishing":
                cand_rel = rd.get("publish_candidate_rel_path")
                if cand_rel:
                    cand_parent = str(Path(cand_rel).parent).replace("\\", "/")
                    cand_base = Path(cand_rel).name
                    try:
                        pfd = _open_dir_nofollow(root, cand_parent, create=False)
                    except (HTTPException, OSError):
                        pfd = None
                    if pfd is not None:
                        try:
                            actual_sha, st_stat = self._compute_file_sha_dirfd(pfd, cand_base)
                        finally:
                            os.close(pfd)
                        if (
                            actual_sha == rd["sha256"]
                            and st_stat is not None
                            and st_stat.st_size == int(rd["file_size"])
                        ):
                            fh = compute_fast_hash(root / cand_rel, st_stat.st_size)
                            self._commit_published_media(
                                upload_id=rd["upload_id"],
                                storage_id=sid,
                                rel_path=cand_rel,
                                dir_path=cand_parent,
                                filename=cand_base,
                                file_size=st_stat.st_size,
                                mtime_ns=st_stat.st_mtime_ns,
                                sha256=actual_sha,
                                fast_hash=fh,
                                captured_at_ms=rd["captured_at_ms"],
                            )
                            if not is_readonly:
                                self._unlink_staging_file(root, rd["tmp_rel_path"])
                            recovered += 1
                            continue

                # Candidate was NOT our file (or not yet moved): check staging tmp via dir_fd
                tmp_matches_size = False
                try:
                    sfd = _open_dir_nofollow(root, UPLOAD_STAGING_DIR, create=False)
                    try:
                        st_t = os.lstat(tmp_name, dir_fd=sfd)
                        tmp_matches_size = stat.S_ISREG(st_t.st_mode) and st_t.st_size == int(rd["file_size"])
                    finally:
                        os.close(sfd)
                except (HTTPException, OSError):
                    tmp_matches_size = False

                if tmp_matches_size:
                    with self.db.write() as conn:
                        conn.execute(
                            "UPDATE backup_uploads SET phase = 'receiving', publish_candidate_rel_path = NULL, lease_until = ?, updated_at = ? WHERE upload_id = ?",
                            (now_ts + UPLOAD_LEASE_TTL_SEC, now_iso, rd["upload_id"]),
                        )
                else:
                    with self.db.write() as conn:
                        conn.execute(
                            "UPDATE backup_uploads SET phase = 'aborted', updated_at = ? WHERE upload_id = ?",
                            (now_iso, rd["upload_id"]),
                        )
                    aborted += 1
                continue

            # reserved / receiving: clean expired leases or trim unacknowledged tails via O_NOFOLLOW dir_fd
            if int(rd["lease_until"]) < now_ts:
                if not is_readonly:
                    self._unlink_staging_file(root, rd["tmp_rel_path"])
                with self.db.write() as conn:
                    conn.execute(
                        "UPDATE backup_uploads SET phase = 'aborted', updated_at = ? WHERE upload_id = ?",
                        (now_iso, rd["upload_id"]),
                    )
                aborted += 1
            else:
                accepted = int(rd["accepted_offset"])
                try:
                    sfd = _open_dir_nofollow(root, UPLOAD_STAGING_DIR, create=False)
                except (HTTPException, OSError):
                    sfd = None
                if sfd is None:
                    with self.db.write() as conn:
                        conn.execute(
                            "UPDATE backup_uploads SET phase = 'aborted', updated_at = ? WHERE upload_id = ?",
                            (now_iso, rd["upload_id"]),
                        )
                    aborted += 1
                    continue
                try:
                    try:
                        st_t = os.lstat(tmp_name, dir_fd=sfd)
                    except OSError:
                        st_t = None
                    if st_t is None or not stat.S_ISREG(st_t.st_mode) or st_t.st_size < accepted:
                        if not is_readonly and st_t is not None and stat.S_ISREG(st_t.st_mode):
                            try:
                                os.unlink(tmp_name, dir_fd=sfd)
                            except OSError:
                                pass
                        with self.db.write() as conn:
                            conn.execute(
                                "UPDATE backup_uploads SET phase = 'aborted', updated_at = ? WHERE upload_id = ?",
                                (now_iso, rd["upload_id"]),
                            )
                        aborted += 1
                    elif st_t.st_size > accepted and not is_readonly:
                        rwflags = os.O_RDWR
                        if hasattr(os, "O_NOFOLLOW"):
                            rwflags |= os.O_NOFOLLOW
                        try:
                            tfd = os.open(tmp_name, rwflags, dir_fd=sfd)
                            try:
                                os.ftruncate(tfd, accepted)
                            finally:
                                os.close(tfd)
                        except OSError:
                            pass
                finally:
                    os.close(sfd)

        return {"recovered": recovered, "aborted": aborted}

    def drain_index_queue_once(self) -> int:
        """Mark indexed items done/failed and trigger incremental scan for online non-quiescing pending storages."""
        now_iso = utcnow_iso()
        now_ts = int(time.time())
        with self.db.write() as conn:
            # Mark items truly indexed (PK-indexed EXISTS instead of full-table IN scan)
            done_cur = conn.execute(
                """
                UPDATE backup_index_queue
                SET state = 'done', updated_at = ?
                WHERE state IN ('pending', 'processing')
                  AND EXISTS (
                      SELECT 1 FROM media_items m
                      WHERE m.id = backup_index_queue.media_id
                        AND m.is_missing = 0 AND m.index_stage = 'geocoded' AND m.index_error IS NULL
                  )
                """,
                (now_iso,),
            )
            # Mark items that failed indexing or went missing so they don't loop infinitely
            conn.execute(
                """
                UPDATE backup_index_queue
                SET state = 'failed',
                    last_error = COALESCE(
                        (SELECT COALESCE(index_error, 'missing') FROM media_items WHERE id = backup_index_queue.media_id),
                        'missing'
                    ),
                    updated_at = ?
                WHERE state IN ('pending', 'processing')
                  AND (
                      NOT EXISTS (
                          SELECT 1 FROM media_items m WHERE m.id = backup_index_queue.media_id
                      )
                      OR EXISTS (
                          SELECT 1 FROM media_items m
                          WHERE m.id = backup_index_queue.media_id
                            AND (m.is_missing = 1 OR (m.index_stage = 'geocoded' AND m.index_error IS NOT NULL))
                      )
                  )
                """,
                (now_iso,),
            )
            # Reclaim stale processing leases
            conn.execute(
                """
                UPDATE backup_index_queue
                SET state = 'pending', updated_at = ?
                WHERE state = 'processing' AND lease_until IS NOT NULL AND lease_until < ?
                """,
                (now_iso, now_ts),
            )
            pending_storages = [
                int(r[0])
                for r in conn.execute(
                    "SELECT DISTINCT storage_id FROM backup_index_queue WHERE state = 'pending' ORDER BY storage_id"
                ).fetchall()
            ]
            st_map, _ = self._load_storage_status_map(conn)

        triggered = 0
        if pending_storages and not self.indexer.is_running():
            # Pick the first ONLINE & non-quiescing pending storage (prevents offline storage starvation)
            for sid in pending_storages:
                sinfo = st_map.get(sid)
                if not sinfo or not sinfo["online"]:
                    continue
                if self.coord.is_quiescing(sid, sinfo.get("volume_uuid"), workspace_id=self.workspace_id):
                    continue
                # Atomically claim a bounded batch of pending rows BEFORE indexing so concurrent
                # uploads stay 'pending' instead of being stranded for 300s.
                claimed_qids: list[int] = []
                claimed_mids: list[int] = []
                with self.db.write() as conn:
                    conn.execute("BEGIN IMMEDIATE")
                    claim_ts = int(time.time())
                    claim_iso = utcnow_iso()
                    claim_rows = conn.execute(
                        """
                        SELECT id, media_id
                        FROM backup_index_queue
                        WHERE storage_id = ? AND state = 'pending' AND media_id IS NOT NULL
                        ORDER BY id ASC
                        LIMIT 32
                        """,
                        (sid,),
                    ).fetchall()
                    if claim_rows:
                        claimed_qids = [int(r["id"]) for r in claim_rows]
                        claimed_mids = [int(r["media_id"]) for r in claim_rows]
                        q_ph = ",".join("?" for _ in claimed_qids)
                        conn.execute(
                            f"""
                            UPDATE backup_index_queue
                            SET state = 'processing', lease_until = ?, attempts = attempts + 1, updated_at = ?
                            WHERE id IN ({q_ph}) AND state = 'pending'
                            """,
                            (claim_ts + 300, claim_iso, *claimed_qids),
                        )
                if not claimed_qids:
                    continue

                ran_targeted = False
                try:
                    index_fn = getattr(self.indexer, "index_media_ids", None)
                    if callable(index_fn):
                        res = index_fn(storage_id=sid, media_ids=claimed_mids, coord=self.coord)
                        if isinstance(res, dict) and res.get("ran") is False:
                            ran_targeted = False
                        else:
                            ran_targeted = True
                            triggered = 1
                    else:
                        self.indexer.start_scan(storage_id=sid, job_type="incremental", retry_failed=False)
                        ran_targeted = True
                        triggered = 1
                except Exception:
                    logger.exception("Failed to trigger targeted indexing for backup_index_queue storage %s", sid)
                    ran_targeted = False

                # Reconcile claimed rows immediately: mark done/failed or release lease back to pending
                q_ph = ",".join("?" for _ in claimed_qids)
                finish_iso = utcnow_iso()
                with self.db.write() as conn:
                    if not ran_targeted:
                        conn.execute(
                            f"""
                            UPDATE backup_index_queue
                            SET state = 'pending', lease_until = NULL,
                                attempts = MAX(0, attempts - 1), updated_at = ?
                            WHERE id IN ({q_ph}) AND state = 'processing'
                            """,
                            (finish_iso, *claimed_qids),
                        )
                    else:
                        conn.execute(
                            f"""
                            UPDATE backup_index_queue
                            SET state = 'done', lease_until = NULL, updated_at = ?
                            WHERE id IN ({q_ph}) AND state = 'processing'
                              AND EXISTS (
                                  SELECT 1 FROM media_items m
                                  WHERE m.id = backup_index_queue.media_id
                                    AND m.is_missing = 0 AND m.index_stage = 'geocoded' AND m.index_error IS NULL
                              )
                            """,
                            (finish_iso, *claimed_qids),
                        )
                        conn.execute(
                            f"""
                            UPDATE backup_index_queue
                            SET state = 'failed',
                                lease_until = NULL,
                                last_error = COALESCE(
                                    (SELECT COALESCE(index_error, 'missing') FROM media_items WHERE id = backup_index_queue.media_id),
                                    'missing'
                                ),
                                updated_at = ?
                            WHERE id IN ({q_ph}) AND state = 'processing'
                              AND (
                                  NOT EXISTS (SELECT 1 FROM media_items m WHERE m.id = backup_index_queue.media_id)
                                  OR EXISTS (
                                      SELECT 1 FROM media_items m
                                      WHERE m.id = backup_index_queue.media_id
                                        AND (m.is_missing = 1 OR (m.index_stage = 'geocoded' AND m.index_error IS NOT NULL))
                                  )
                              )
                            """,
                            (finish_iso, *claimed_qids),
                        )
                break
        return int(done_cur.rowcount) + triggered

    def _run_sha_backfill_step(self, batch_limit: int = 8) -> int:
        if self._backfill_paused or self.indexer.is_running():
            return 0
        now_mono = time.monotonic()
        with self._lock:
            # Prune expired failure cooldowns (10-minute backoff)
            self._backfill_failed_until = {
                mid: exp for mid, exp in self._backfill_failed_until.items() if exp > now_mono
            }
            skip_ids = list(self._backfill_failed_until.keys())[:500]

        with self.db.read() as conn:
            st_map, _ = self._load_storage_status_map(conn)
            online_sids = [sid for sid, info in st_map.items() if info["online"]]
            if not online_sids:
                return 0
            sid_ph = ",".join("?" for _ in online_sids)
            params: list[Any] = list(online_sids)
            skip_clause = ""
            if skip_ids:
                skip_ph = ",".join("?" for _ in skip_ids)
                skip_clause = f"AND id NOT IN ({skip_ph})"
                params.extend(skip_ids)
            params.append(batch_limit)
            rows = conn.execute(
                f"""
                SELECT id, storage_id, rel_path, file_size, mtime_ns
                FROM media_items
                WHERE storage_id IN ({sid_ph})
                  AND is_missing = 0 AND full_sha256 IS NULL
                  {skip_clause}
                ORDER BY id DESC
                LIMIT ?
                """,
                params,
            ).fetchall()

        if not rows:
            return 0

        processed = 0
        with self._lock:
            self._backfill_running = True
        try:
            for r in rows:
                if self._stop_event.is_set() or self._backfill_paused or self.indexer.is_running():
                    break
                mid = int(r["id"])
                sid = int(r["storage_id"])
                sinfo = st_map.get(sid)
                if not sinfo or not sinfo["online"] or self.coord.is_quiescing(
                    sid, sinfo["volume_uuid"], workspace_id=self.workspace_id
                ):
                    continue
                ok_live, _ = self._verify_online_media_row(r, st_map)
                if not ok_live:
                    with self._lock:
                        self._backfill_failed_until[mid] = time.monotonic() + 600.0
                    continue
                fpath = sinfo["root"] / r["rel_path"]
                with self._lock:
                    self._backfill_current_storage = sinfo.get("name") or f"DAS #{sid}"
                    self._backfill_current_file = Path(r["rel_path"]).name
                self._broadcast_activity_throttled(min_interval_sec=0.8)
                vol_key = sinfo["volume_uuid"] or f"st:{sid}"
                fut = self._submit_media_sha(sid, mid, fpath, vol_key, sinfo["volume_uuid"])
                try:
                    res = fut.result(timeout=30.0)
                    if res is not None:
                        processed += 1
                    else:
                        with self._lock:
                            self._backfill_failed_until[mid] = time.monotonic() + 600.0
                except Exception:
                    with self._lock:
                        self._backfill_failed_until[mid] = time.monotonic() + 600.0
        finally:
            with self._lock:
                self._backfill_running = False
                self._backfill_current_storage = None
                self._backfill_current_file = None
            self._publish_activity()
        return processed

    def _background_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                self.drain_index_queue_once()
                self._run_sha_backfill_step(batch_limit=4)
            except Exception:
                if not self._stop_event.is_set():
                    logger.exception("Mobile backup background worker step failed")
            self._wake_event.wait(timeout=15.0)
            self._wake_event.clear()

    # -------------------- PRESENCE CURSOR & BACKUP_MEMBERS --------------------

    def get_presence_changes(self, *, since_revision: int = 0, limit: int = 500) -> dict[str, Any]:
        with self.db.read() as conn:
            st_map, _ = self._load_storage_status_map(conn)
            latest_row = conn.execute(
                "SELECT COALESCE(MAX(revision), 0) FROM backup_presence_events"
            ).fetchone()
            latest_rev = int(latest_row[0] if latest_row else 0)
            events = [
                dict(r)
                for r in conn.execute(
                    """
                    SELECT revision, media_id, storage_id, event_type, file_size, full_sha256, created_at
                    FROM backup_presence_events
                    WHERE revision > ?
                    ORDER BY revision ASC
                    LIMIT ?
                    """,
                    (since_revision, min(max(1, limit), 1000)),
                ).fetchall()
            ]
        return {
            "latest_revision": latest_rev,
            "has_more": len(events) == min(max(1, limit), 1000) and (events[-1]["revision"] < latest_rev if events else False),
            "storages": [
                {"storage_id": sid, "online": info["online"]}
                for sid, info in sorted(st_map.items())
            ],
            "events": events,
        }


def attach_backup_members(
    conn: sqlite3.Connection,
    items: list[dict[str, Any]],
    *,
    stack_pairs: bool,
    stack_similar: bool,
) -> list[dict[str, Any]]:
    """Attach owner-only `backup_members: [{id, kind, storage_id}]` in one batched SQL query per page.

    Ensures the mobile `사진` tab badge accurately computes partial matches for `stack_pairs` (RAW+JPG)
    and `stack_similar` stacks without exposing internal `pair_group_id` paths or hidden items.
    """
    if not items:
        return items

    ids = [int(it["id"]) for it in items]
    placeholders = ",".join("?" for _ in ids)

    # Fetch base pair_group_id and stack group memberships for visible rows on this page
    base_rows = conn.execute(
        f"""
        SELECT id, storage_id, media_type, pair_group_id
        FROM media_items
        WHERE id IN ({placeholders})
          AND is_missing = 0 AND hidden = 0
        """,
        ids,
    ).fetchall()
    base_by_id = {int(r["id"]): dict(r) for r in base_rows}

    members_by_item: dict[int, dict[int, dict[str, Any]]] = {}
    for mid, br in base_by_id.items():
        members_by_item[mid] = {
            mid: {"id": mid, "kind": br["media_type"], "storage_id": int(br["storage_id"])}
        }

    # 1. Expand similar photo stack members FIRST when stack_similar is active
    if stack_similar:
        try:
            stack_links = conn.execute(
                f"""
                SELECT sm_rep.media_id AS rep_id, m.id, m.storage_id, m.media_type, m.pair_group_id
                FROM photo_stack_members sm_rep
                CROSS JOIN photo_stack_members sm_all INDEXED BY idx_stack_leader
                  ON sm_all.leader_id = sm_rep.leader_id
                CROSS JOIN media_items m ON m.id = sm_all.media_id
                WHERE sm_rep.media_id IN ({placeholders})
                  AND m.is_missing = 0 AND m.hidden = 0
                  AND m.index_stage = 'geocoded' AND m.index_error IS NULL
                """,
                ids,
            ).fetchall()
            for sl in stack_links:
                rep_id = int(sl["rep_id"])
                if rep_id in members_by_item:
                    members_by_item[rep_id][int(sl["id"])] = {
                        "id": int(sl["id"]),
                        "kind": sl["media_type"],
                        "storage_id": int(sl["storage_id"]),
                    }
                    if sl["pair_group_id"]:
                        base_by_id.setdefault(int(sl["id"]), dict(sl))
        except sqlite3.OperationalError:
            pass

    # 2. Expand RAW+JPG paired members across ALL collected members (including similar stack non-reps!)
    if stack_pairs:
        pair_keys_by_rep: dict[int, set[str]] = {}
        all_pair_keys: set[str] = set()
        for rep_id, mdict in members_by_item.items():
            for mem_id in mdict:
                br = base_by_id.get(mem_id)
                pk = br.get("pair_group_id") if br else None
                if pk:
                    pair_keys_by_rep.setdefault(rep_id, set()).add(pk)
                    all_pair_keys.add(pk)
        if all_pair_keys:
            sorted_pks = sorted(all_pair_keys)
            pk_ph = ",".join("?" for _ in sorted_pks)
            pair_rows = conn.execute(
                f"""
                SELECT id, storage_id, media_type, pair_group_id
                FROM media_items
                WHERE pair_group_id IN ({pk_ph})
                  AND is_missing = 0 AND hidden = 0
                  AND index_stage = 'geocoded' AND index_error IS NULL
                """,
                sorted_pks,
            ).fetchall()
            by_pk: dict[str, list[dict[str, Any]]] = {}
            for pr in pair_rows:
                by_pk.setdefault(pr["pair_group_id"], []).append(dict(pr))
            for rep_id, pks in pair_keys_by_rep.items():
                for pk in pks:
                    for pr in by_pk.get(pk, []):
                        members_by_item[rep_id][int(pr["id"])] = {
                            "id": int(pr["id"]),
                            "kind": pr["media_type"],
                            "storage_id": int(pr["storage_id"]),
                        }

    for it in items:
        mid = int(it["id"])
        m_dict = members_by_item.get(mid)
        if m_dict:
            it["backup_members"] = list(m_dict.values())
    return items
