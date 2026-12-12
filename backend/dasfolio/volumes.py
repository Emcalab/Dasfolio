"""macOS volume UUID detection, DAS mount resolution, and path safety checks."""

from __future__ import annotations

import os
import plistlib
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any


_DISKUTIL_CACHE_LOCK = threading.Lock()
_DISKUTIL_CACHE: dict[tuple[str, int], tuple[float, dict[str, Any]]] = {}
_DISKUTIL_TTL_SEC = 3.0


@dataclass(frozen=True)
class VolumeInfo:
    mount_point: str
    volume_uuid: str | None
    volume_name: str


def _diskutil_info(path: str) -> dict[str, Any]:
    try:
        st_dev = os.stat(path).st_dev
    except OSError:
        return {}
    cache_key = (path, st_dev)
    now = time.monotonic()
    with _DISKUTIL_CACHE_LOCK:
        cached = _DISKUTIL_CACHE.get(cache_key)
        if cached and (now - cached[0]) < _DISKUTIL_TTL_SEC:
            return cached[1]
    try:
        proc = subprocess.run(
            ["/usr/sbin/diskutil", "info", "-plist", path],
            capture_output=True,
            timeout=3,
            check=False,
        )
        if proc.returncode == 0 and proc.stdout:
            parsed = plistlib.loads(proc.stdout)
            with _DISKUTIL_CACHE_LOCK:
                _DISKUTIL_CACHE[cache_key] = (time.monotonic(), parsed)
            return parsed
    except Exception:
        pass
    return {}


def get_volume_info_for_path(abs_path: str | Path) -> VolumeInfo:
    """Resolve the macOS volume mount point, UUID, and volume name for an absolute path."""
    p = Path(abs_path).expanduser().resolve()
    # Walk up to find mount point
    cur = p
    while cur != cur.parent and not os.path.ismount(cur):
        cur = cur.parent
    mount_point = str(cur)
    info = _diskutil_info(mount_point)
    uuid = info.get("VolumeUUID") or info.get("DiskUUID")
    name = info.get("VolumeName") or (cur.name if cur.name else "Macintosh HD")
    return VolumeInfo(
        mount_point=mount_point,
        volume_uuid=str(uuid) if uuid else None,
        volume_name=str(name),
    )


def list_mounted_volumes() -> list[VolumeInfo]:
    """List currently mounted volumes under /Volumes (and root)."""
    results: list[VolumeInfo] = []
    seen_mounts: set[str] = set()
    volumes_dir = Path("/Volumes")
    if volumes_dir.exists():
        try:
            for entry in sorted(volumes_dir.iterdir()):
                if entry.is_symlink() and str(entry.resolve()) == "/":
                    continue
                if entry.is_dir():
                    mp = str(entry)
                    if mp in seen_mounts:
                        continue
                    seen_mounts.add(mp)
                    info = _diskutil_info(mp)
                    uuid = info.get("VolumeUUID") or info.get("DiskUUID")
                    name = info.get("VolumeName") or entry.name
                    results.append(
                        VolumeInfo(
                            mount_point=mp,
                            volume_uuid=str(uuid) if uuid else None,
                            volume_name=str(name),
                        )
                    )
        except OSError:
            pass
    return results


def compute_root_rel_path(root_abs_path: str | Path, mount_point: str) -> str:
    root = Path(root_abs_path).expanduser().resolve()
    mp = Path(mount_point).resolve()
    try:
        rel = root.relative_to(mp)
        return "" if str(rel) == "." else str(rel)
    except ValueError:
        return ""


MANAGED_CACHE_MARKER = ".dasfolio_managed_cache"


def resolve_storage_mount(
    storage_row: dict[str, Any], mounted_volumes: list[VolumeInfo] | None = None
) -> tuple[bool, str, str]:
    """
    Determine whether a storage root is currently online.
    Returns (is_online, resolved_root_abs_path, current_mount_path).
    Strictly verifies Volume UUID when registered so a different disk mounted at the
    same `/Volumes/<name>` path is never mistaken for the original DAS.
    """
    uuid = (storage_row.get("volume_uuid") or "").strip()
    root_rel = storage_row.get("root_rel_path") or ""
    last_root = storage_row.get("root_abs_path") or ""
    last_mount = storage_row.get("last_mount_path") or ""

    # Fast check using already-fetched mounted_volumes first (avoids N redundant diskutil calls)
    if uuid and mounted_volumes is not None:
        for vol in mounted_volumes:
            if vol.volume_uuid == uuid:
                candidate = (
                    Path(vol.mount_point) / root_rel if root_rel else Path(vol.mount_point)
                )
                if candidate.is_dir():
                    return True, str(candidate), vol.mount_point
                if last_root and is_path_within_root(last_root, vol.mount_point) and os.path.isdir(last_root):
                    return True, last_root, vol.mount_point
        # If last_root sits on a volume present in mounted_volumes with a DIFFERENT UUID, treat as mismatch
        if last_root and os.path.isdir(last_root):
            for vol in mounted_volumes:
                if vol.mount_point and is_path_within_root(last_root, vol.mount_point):
                    return False, last_root, last_mount

    # Direct path check (e.g. internal `/` volume or when mounted_volumes was not supplied)
    if last_root and os.path.isdir(last_root):
        if not uuid:
            return True, last_root, last_mount
        actual_vol = get_volume_info_for_path(last_root)
        if actual_vol and actual_vol.volume_uuid == uuid:
            return True, last_root, actual_vol.mount_point or last_mount
        # UUID mismatch or unreadable -> do NOT trust last_root; search mounted volumes for true UUID

    # UUID reconnection for external volumes whose mount point shifted (e.g., `/Volumes/DAS 1`)
    if uuid:
        vols = mounted_volumes if mounted_volumes is not None else list_mounted_volumes()
        for vol in vols:
            if vol.volume_uuid == uuid:
                candidate = (
                    Path(vol.mount_point) / root_rel if root_rel else Path(vol.mount_point)
                )
                if candidate.is_dir():
                    return True, str(candidate), vol.mount_point

    return False, last_root, last_mount


def is_path_within_root(target: str | Path, root: str | Path) -> bool:
    """Strictly verify realpath(target) is inside realpath(root) to prevent traversal."""
    try:
        real_target = Path(os.path.realpath(str(target)))
        real_root = Path(os.path.realpath(str(root)))
        real_target.relative_to(real_root)
        return True
    except ValueError:
        return False


def mark_managed_cache_dir(cache_dir: Path) -> Path:
    """Ensure cache_dir exists and carries Dasfolio's ownership marker.

    C1 safety: NEVER writes the ownership marker into a pre-existing non-empty
    directory that doesn't already belong to Dasfolio (prevents claiming arbitrary user folders).
    """
    marker = cache_dir / MANAGED_CACHE_MARKER
    if marker.is_file():
        return cache_dir
    if cache_dir.exists():
        # Allow claiming only if directory is empty OR contains only Dasfolio's own numeric bucket subdirs (0000..9999)
        entries = list(cache_dir.iterdir())
        non_bucket = [
            e for e in entries if not (e.is_dir() and len(e.name) == 4 and e.name.isdigit())
        ]
        if non_bucket:
            return cache_dir
    cache_dir.mkdir(parents=True, exist_ok=True)
    try:
        marker.write_text("dasfolio-managed-cache-v1\n", encoding="utf-8")
    except OSError:
        pass
    return cache_dir


def is_managed_cache_dir(cache_dir: Path) -> bool:
    """Return True only if cache_dir explicitly carries Dasfolio's ownership marker."""
    try:
        return (cache_dir / MANAGED_CACHE_MARKER).is_file()
    except OSError:
        return False


def validate_custom_cache_dir(
    cache_dir: str | Path, forbidden_roots: list[str | Path]
) -> Path:
    """Reject unsafe custom cache paths and always isolate into a dedicated Dasfolio subdirectory."""
    raw = Path(str(cache_dir)).expanduser()
    resolved = Path(os.path.realpath(str(raw)))
    home_resolved = Path(os.path.realpath(str(Path.home())))
    if resolved in (Path("/"), Path("/Volumes"), home_resolved):
        raise ValueError("시스템 루트나 홈 디렉터리 자체는 캐시 경로로 지정할 수 없습니다.")

    for root in forbidden_roots:
        if not root:
            continue
        real_root = Path(os.path.realpath(str(Path(str(root)).expanduser())))
        # Block equal or parent of photo root (would risk scanning/deleting originals!)
        if resolved == real_root or is_path_within_root(real_root, resolved):
            raise ValueError(
                f"캐시 경로({resolved})는 사진 원본 폴더({real_root})와 같거나 상위 경로일 수 없습니다."
            )
        # If placed inside photo root, ONLY allow dedicated `.dasfolio_cache` subdir
        if is_path_within_root(resolved, real_root):
            rel_parts = resolved.relative_to(real_root).parts
            if not rel_parts or rel_parts[0] != ".dasfolio_cache":
                raise ValueError(
                    "사진 원본 폴더 내부에는 전용 `.dasfolio_cache` 하위 폴더만 캐시 경로로 허용됩니다."
                )

    # C1: Always isolate arbitrary user folders into a dedicated Dasfolio-owned subdirectory
    if resolved.name not in (".dasfolio_cache", "dasfolio_cache", "previews", "thumbs"):
        resolved = resolved / "dasfolio_cache"
    return resolved


def get_storage_preview_cache_dir(
    storage_row: dict[str, Any],
    local_preview_dir: str | Path,
    default_location: str,
    strict_das_readonly: bool = False,
) -> tuple[Path, str]:
    """Resolve where heavy previews should be stored for a given storage."""
    if strict_das_readonly:
        return Path(local_preview_dir).expanduser(), "local"
    custom_dir = storage_row.get("preview_cache_dir")
    if custom_dir:
        p = Path(custom_dir).expanduser()
        return p, "custom"
    if default_location == "das" and storage_row.get("status") == "online":
        mount = storage_row.get("last_mount_path") or ""
        root_abs = storage_row.get("root_abs_path") or ""
        if mount and mount != "/" and os.path.isdir(mount):
            return Path(mount) / ".dasfolio_cache" / "previews", "das"
        if root_abs and os.path.isdir(root_abs):
            return Path(root_abs) / ".dasfolio_cache" / "previews", "das"
    return Path(local_preview_dir).expanduser(), "local"


def get_storage_thumb_dir(
    storage_row: dict[str, Any],
    local_thumb_dir: str | Path,
    default_location: str,
    strict_das_readonly: bool = False,
) -> tuple[Path, str]:
    """Resolve where grid thumbnails should be stored for a given storage."""
    if strict_das_readonly:
        return Path(local_thumb_dir).expanduser(), "local"
    loc = storage_row.get("thumb_location") or default_location
    if loc == "das" and storage_row.get("status") == "online":
        mount = storage_row.get("last_mount_path") or ""
        root_abs = storage_row.get("root_abs_path") or ""
        if mount and mount != "/" and os.path.isdir(mount):
            return Path(mount) / ".dasfolio_cache" / "thumbs", "das"
        if root_abs and os.path.isdir(root_abs):
            return Path(root_abs) / ".dasfolio_cache" / "thumbs", "das"
    return Path(local_thumb_dir).expanduser(), "local"


def get_storage_backup_dir(
    storage_row: dict[str, Any], strict_das_readonly: bool = False
) -> Path | None:
    """Resolve `<DAS>/.dasfolio_backup/` for automated rotating Core DB snapshots."""
    if strict_das_readonly or storage_row.get("status") != "online":
        return None
    mount = storage_row.get("last_mount_path") or ""
    root_abs = storage_row.get("root_abs_path") or ""
    if mount and mount != "/" and os.path.isdir(mount):
        return Path(mount) / ".dasfolio_backup"
    if root_abs and os.path.isdir(root_abs):
        return Path(root_abs) / ".dasfolio_backup"
    return None


def is_external_volume_mount(mount_point: str) -> bool:
    """Strictly verify mount_point is a direct external volume under /Volumes (never /)."""
    if not mount_point or mount_point == "/":
        return False
    p = Path(mount_point)
    # Never eject symlinks pointing to / (e.g., /Volumes/Macintosh HD)
    try:
        if os.path.realpath(mount_point) == "/":
            return False
    except OSError:
        return False
    return p.parent == Path("/Volumes") and p.name not in ("", ".", "..")


def eject_external_volume(mount_point: str) -> tuple[bool, str]:
    """Safely eject an external macOS volume via `diskutil eject`. Blocks internal root volumes."""
    if not is_external_volume_mount(mount_point):
        return False, "내장 시스템 디스크는 자동 추출 대상이 아닙니다."
    if not os.path.exists(mount_point):
        return True, "이미 분리된 볼륨입니다."
    try:
        proc = subprocess.run(
            ["/usr/sbin/diskutil", "eject", mount_point],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        out = (proc.stdout or "").strip()
        err = (proc.stderr or "").strip()
        if proc.returncode == 0:
            return True, out or f"{Path(mount_point).name} 추출 완료"
        return False, err or out or "다른 앱에서 파일을 사용 중이어서 추출에 실패했습니다."
    except subprocess.TimeoutExpired:
        return False, "디스크 추출 시간이 초과되었습니다. Finder나 다른 앱에서 열려있는 파일을 확인해 주세요."
    except Exception as exc:
        return False, str(exc)
