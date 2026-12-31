"""Media classification, fast fingerprinting, EXIF/ffprobe extraction, and WebP thumbnail/preview generation."""

from __future__ import annotations

import fnmatch
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import threading
import time
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

try:
    import pillow_heif

    pillow_heif.register_heif_opener()
except Exception:
    pass


PHOTO_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".tif", ".tiff", ".bmp"}
RAW_EXTS = {
    ".arw",
    ".cr2",
    ".cr3",
    ".nef",
    ".nrw",
    ".dng",
    ".raf",
    ".orf",
    ".rw2",
    ".pef",
    ".srw",
    ".sr2",
    ".srf",
    ".kdc",
    ".dcr",
    ".mrw",
    ".rwl",
    ".3fr",
    ".iiq",
    ".gpr",
}
VIDEO_EXTS = {".mp4", ".mov", ".m4v", ".mkv", ".avi", ".mts", ".m2ts", ".3gp"}
ALL_MEDIA_EXTS = PHOTO_EXTS | RAW_EXTS | VIDEO_EXTS

CHUNK_SIZE = 65536  # 64KB


def find_binary(name: str) -> str | None:
    found = shutil.which(name)
    if found:
        return found
    for candidate in (f"/opt/homebrew/bin/{name}", f"/usr/local/bin/{name}", f"/usr/bin/{name}"):
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def classify_media_type(ext: str) -> str | None:
    low = ext.lower()
    if low in RAW_EXTS:
        return "raw"
    if low in PHOTO_EXTS:
        return "photo"
    if low in VIDEO_EXTS:
        return "video"
    return None


PERSONAL_VAULT_MARKER = ".dasfolio_personal_vault"
FORCED_EXCLUDE_NAMES: frozenset[str] = frozenset({".dasfolio_uploads", PERSONAL_VAULT_MARKER})


def normalize_rel_path_folded(path: str) -> str:
    """Normalize a relative path (NFC, forward slashes, trimmed, casefolded) for safe prefix matching."""
    cleaned = unicodedata.normalize("NFC", path or "").replace("\\", "/").strip("/")
    parts = [p for p in cleaned.split("/") if p and p != "."]
    return "/".join(parts).casefold()


def is_path_under_excluded_prefixes(rel_path: str, excluded_prefixes: set[str] | frozenset[str]) -> bool:
    """Return True if rel_path equals or is nested under any normalized prefix in excluded_prefixes."""
    if not excluded_prefixes:
        return False
    norm = normalize_rel_path_folded(rel_path)
    if not norm:
        return False
    for prefix in excluded_prefixes:
        p = normalize_rel_path_folded(prefix)
        if not p:
            continue
        if norm == p or norm.startswith(p + "/"):
            return True
    return False


def dir_has_personal_vault_marker(dir_path: Path) -> bool:
    """Defense-in-depth: detect personal workspace vault marker file inside a directory."""
    try:
        return (dir_path / PERSONAL_VAULT_MARKER).exists()
    except OSError:
        return False


def path_or_ancestor_has_personal_vault_marker(path: Path) -> bool:
    """Return True if `path` itself or any ancestor directory on the same filesystem contains `.dasfolio_personal_vault`."""
    try:
        cur = path.expanduser().resolve()
        root_dev = cur.stat().st_dev
    except OSError:
        return False
    for candidate in (cur, *cur.parents):
        try:
            if candidate.stat().st_dev != root_dev:
                break
            if (candidate / PERSONAL_VAULT_MARKER).exists():
                return True
        except OSError:
            break
    return False


def matches_exclude(name: str, rel_path: str, patterns: list[str]) -> bool:
    nfc_name = unicodedata.normalize("NFC", name)
    nfc_rel = unicodedata.normalize("NFC", rel_path) if rel_path else ""
    if nfc_name in FORCED_EXCLUDE_NAMES:
        return True
    if nfc_rel:
        parts = nfc_rel.replace("\\", "/").split("/")
        if any(p in FORCED_EXCLUDE_NAMES for p in parts):
            return True
    for pat in patterns:
        if not pat:
            continue
        nfc_pat = unicodedata.normalize("NFC", pat)
        if fnmatch.fnmatch(nfc_name, nfc_pat) or fnmatch.fnmatch(nfc_rel, nfc_pat):
            return True
    return False


def compute_fast_hash(file_path: Path, file_size: int | None = None) -> str:
    """
    Ultra-fast fingerprint: file_size + BLAKE2b(first 64KB + mid 64KB + last 64KB).
    For files < 192KB, hashes the entire file.
    """
    size = file_size if file_size is not None else file_path.stat().st_size
    h = hashlib.blake2b(digest_size=16)
    h.update(str(size).encode("ascii"))
    with file_path.open("rb") as f:
        if size <= CHUNK_SIZE * 3:
            h.update(f.read())
        else:
            h.update(f.read(CHUNK_SIZE))
            f.seek(size // 2 - CHUNK_SIZE // 2)
            h.update(f.read(CHUNK_SIZE))
            f.seek(max(0, size - CHUNK_SIZE))
            h.update(f.read(CHUNK_SIZE))
    return h.hexdigest()


def compute_full_sha256_fd(
    fd: int,
    *,
    cancel_event: threading.Event | None = None,
) -> tuple[str, os.stat_result]:
    """Stream full SHA-256 directly from an open file descriptor with generation verification."""
    st_before = os.fstat(fd)
    os.lseek(fd, 0, os.SEEK_SET)
    h = hashlib.sha256()
    while True:
        if cancel_event is not None and cancel_event.is_set():
            raise InterruptedError("SHA-256 계산이 취소되었습니다.")
        buf = os.read(fd, 1024 * 1024)
        if not buf:
            break
        h.update(buf)
    st_after = os.fstat(fd)
    if (
        st_before.st_dev != st_after.st_dev
        or st_before.st_ino != st_after.st_ino
        or st_before.st_size != st_after.st_size
        or st_before.st_mtime_ns != st_after.st_mtime_ns
        or st_before.st_ctime_ns != st_after.st_ctime_ns
    ):
        raise OSError("해시 계산 도중 파일이 변경되었습니다.")
    return h.hexdigest(), st_after


def compute_full_sha256(file_path: Path) -> str:
    h = hashlib.sha256()
    with file_path.open("rb") as f:
        while True:
            buf = f.read(1024 * 1024)
            if not buf:
                break
            h.update(buf)
    return h.hexdigest()


_DATE_PATTERNS = [
    re.compile(r"(?<!\d)(19\d{2}|20\d{2})[-_.]?(0[1-9]|1[0-2])[-_.]?(0[1-9]|[12]\d|3[01])(?:[-_ T]([01]\d|2[0-3])[-_:.]?([0-5]\d)[-_:.]?([0-5]\d))?(?!\d)"),
    re.compile(r"(?<!\d)(19\d{2}|20\d{2})[-_.](0[1-9]|1[0-2])(?!\d)"),
]


def path_date(rel_path: str):
    day = parse_date_from_text(Path(rel_path).name)
    if day:
        return day, "filename"
    day = direct_folder_date(rel_path)
    return day, "folder" if day else None


def direct_folder_date(rel_path: str) -> datetime | None:
    return parse_date_from_text(Path(rel_path).parent.name)


def parse_date_from_text(text: str) -> datetime | None:
    for idx, pat in enumerate(_DATE_PATTERNS):
        m = pat.search(text)
        if not m:
            continue
        try:
            year = int(m.group(1))
            month = int(m.group(2))
            day = int(m.group(3)) if idx == 0 else 1
            hour = int(m.group(4)) if idx == 0 and m.group(4) else 12
            minute = int(m.group(5)) if idx == 0 and m.group(5) else 0
            second = int(m.group(6)) if idx == 0 and m.group(6) else 0
            return datetime(year, month, day, hour, minute, second, tzinfo=timezone.utc)
        except ValueError:
            continue
    return None


def _parse_exif_datetime(val: Any) -> datetime | None:
    if not val:
        return None
    s = str(val).strip()
    # Normalize EXIF "YYYY:MM:DD HH:MM:SS" or ISO
    s = re.sub(r"^(\d{4}):(\d{2}):(\d{2})", r"\1-\2-\3", s)
    s = s.replace("Z", "+00:00")
    for fmt in (
        "%Y-%m-%d %H:%M:%S%z",
        "%Y-%m-%dT%H:%M:%S%z",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%d %H:%M:%S.%f%z",
        "%Y-%m-%dT%H:%M:%S.%f%z",
        "%Y-%m-%d %H:%M:%S.%f",
        "%Y-%m-%dT%H:%M:%S.%f",
        "%Y-%m-%d",
    ):
        try:
            dt = datetime.strptime(s[:26], fmt)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            if 1970 <= dt.year <= 2100:
                return dt
        except ValueError:
            continue
    try:
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        if 1970 <= dt.year <= 2100:
            return dt
    except ValueError:
        pass
    return None


def _parse_float(val: Any) -> float | None:
    if val is None:
        return None
    if isinstance(val, (int, float)):
        return float(val)
    s = str(val).strip()
    m = re.search(r"[-+]?\d+(?:\.\d+)?", s)
    if m:
        try:
            return float(m.group(0))
        except ValueError:
            return None
    return None


def _parse_int(val: Any) -> int | None:
    f = _parse_float(val)
    return int(round(f)) if f is not None else None


def _format_shutter(val: Any) -> str | None:
    if val is None:
        return None
    if isinstance(val, str):
        return val.strip() or None
    try:
        f = float(val)
        if f <= 0:
            return None
        if f < 0.5:
            denom = int(round(1.0 / f))
            return f"1/{denom}s"
        return f"{f:.1f}s"
    except Exception:
        return str(val)


@dataclass
class ExtractedMetadata:
    captured_at: str | None = None
    date_source: str | None = None
    capture_year: int | None = None
    capture_month: int | None = None
    capture_day: int | None = None
    camera_make: str | None = None
    camera_model: str | None = None
    lens_model: str | None = None
    focal_length: float | None = None
    aperture: float | None = None
    shutter_speed: str | None = None
    iso: int | None = None
    width: int | None = None
    height: int | None = None
    orientation: int = 1
    duration_sec: float | None = None
    video_codec: str | None = None
    gps_lat: float | None = None
    gps_lon: float | None = None
    gps_source: str | None = None


def extract_metadata_batch_exiftool(file_paths: list[str]) -> dict[str, dict[str, Any]]:
    """Run exiftool in batch JSON mode for a list of image/RAW files."""
    if not file_paths:
        return {}
    exiftool_bin = find_binary("exiftool")
    if not exiftool_bin:
        return {}
    cmd = [
        exiftool_bin,
        "-j",
        "-n",
        "-fast2",
        "-DateTimeOriginal",
        "-CreateDate",
        "-MediaCreateDate",
        "-Make",
        "-Model",
        "-LensModel",
        "-LensID",
        "-FocalLength",
        "-FNumber",
        "-ExposureTime",
        "-ISO",
        "-ImageWidth",
        "-ImageHeight",
        "-Orientation",
        "-GPSLatitude",
        "-GPSLongitude",
        "-Duration",
        *file_paths,
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60, check=False)
        if proc.returncode in (0, 1) and proc.stdout.strip():
            items = json.loads(proc.stdout)
            return {str(it.get("SourceFile")): it for it in items if isinstance(it, dict)}
    except Exception:
        pass
    return {}


def extract_video_metadata_ffprobe(file_path: Path) -> dict[str, Any]:
    ffprobe_bin = find_binary("ffprobe")
    if not ffprobe_bin:
        return {}
    cmd = [
        ffprobe_bin,
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(file_path),
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=20, check=False)
        if proc.returncode == 0 and proc.stdout.strip():
            return json.loads(proc.stdout)
    except Exception:
        pass
    return {}


def _parse_iso6709_location(loc: str) -> tuple[float | None, float | None]:
    # Example: "+37.5172+127.0473+035.0/"
    m = re.match(r"^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)", loc.strip())
    if not m:
        return None, None
    try:
        return float(m.group(1)), float(m.group(2))
    except ValueError:
        return None, None


def build_extracted_metadata(
    file_path: Path,
    rel_path: str,
    media_type: str,
    mtime_ns: int,
    exif_dict: dict[str, Any] | None = None,
    date_fallback_filename: bool = True,
) -> ExtractedMetadata:
    meta = ExtractedMetadata()
    exif = exif_dict or {}

    if media_type == "video":
        probe = extract_video_metadata_ffprobe(file_path)
        fmt = probe.get("format") or {}
        tags = fmt.get("tags") or {}
        meta.duration_sec = _parse_float(fmt.get("duration"))
        for stream in probe.get("streams") or []:
            if stream.get("codec_type") == "video":
                meta.width = _parse_int(stream.get("width"))
                meta.height = _parse_int(stream.get("height"))
                meta.video_codec = stream.get("codec_name")
                break
        dt = _parse_exif_datetime(
            tags.get("creation_time")
            or tags.get("com.apple.quicktime.creationdate")
            or exif.get("MediaCreateDate")
            or exif.get("CreateDate")
        )
        if dt:
            meta.captured_at = dt.isoformat()
            meta.date_source = "exif"
        loc = tags.get("location") or tags.get("com.apple.quicktime.location.ISO6709")
        if loc:
            lat, lon = _parse_iso6709_location(str(loc))
            if lat is not None and lon is not None:
                meta.gps_lat, meta.gps_lon, meta.gps_source = lat, lon, "exif"
        meta.camera_make = tags.get("com.apple.quicktime.make") or exif.get("Make")
        meta.camera_model = tags.get("com.apple.quicktime.model") or exif.get("Model")
    else:
        dt = _parse_exif_datetime(
            exif.get("DateTimeOriginal") or exif.get("CreateDate")
        )
        if dt:
            meta.captured_at = dt.isoformat()
            meta.date_source = "exif"

        # Pillow fallback if exiftool returned nothing for standard images
        if not exif and media_type == "photo":
            try:
                with Image.open(file_path) as im:
                    meta.width, meta.height = im.size
                    pi_exif = im.getexif()
                    if pi_exif:
                        raw_dt = pi_exif.get(36867) or pi_exif.get(306)
                        dt_p = _parse_exif_datetime(raw_dt)
                        if dt_p:
                            meta.captured_at = dt_p.isoformat()
                            meta.date_source = "exif"
                        meta.camera_make = pi_exif.get(271)
                        meta.camera_model = pi_exif.get(272)
                        meta.orientation = _parse_int(pi_exif.get(274)) or 1
            except Exception:
                pass
        else:
            meta.camera_make = str(exif["Make"]).strip() if exif.get("Make") else None
            meta.camera_model = str(exif["Model"]).strip() if exif.get("Model") else None
            lens = exif.get("LensModel") or exif.get("LensID")
            meta.lens_model = str(lens).strip() if lens else None
            meta.focal_length = _parse_float(exif.get("FocalLength"))
            meta.aperture = _parse_float(exif.get("FNumber"))
            meta.shutter_speed = _format_shutter(exif.get("ExposureTime"))
            meta.iso = _parse_int(exif.get("ISO"))
            meta.width = _parse_int(exif.get("ImageWidth"))
            meta.height = _parse_int(exif.get("ImageHeight"))
            meta.orientation = _parse_int(exif.get("Orientation")) or 1

            lat = _parse_float(exif.get("GPSLatitude"))
            lon = _parse_float(exif.get("GPSLongitude"))
            if lat is not None and lon is not None and (abs(lat) > 1e-6 or abs(lon) > 1e-6):
                meta.gps_lat = lat
                meta.gps_lon = lon
                meta.gps_source = "exif"

    # Preserve optional filename/folder estimates for searches and details.
    if not meta.captured_at and date_fallback_filename:
        estimate, meta.date_source = path_date(rel_path)
        if estimate:
            meta.captured_at = estimate.isoformat()

    if not meta.captured_at:
        # File modifications (including copies/imports) are not capture events.
        return meta

    try:
        parsed = datetime.fromisoformat(meta.captured_at)
        meta.capture_year = parsed.year
        meta.capture_month = parsed.month
        meta.capture_day = parsed.day
    except Exception:
        pass

    return meta


def _open_raw_as_pil(file_path: Path, prefer_embedded: bool = True) -> Image.Image:
    import rawpy

    with rawpy.imread(str(file_path)) as raw:
        if prefer_embedded:
            try:
                thumb = raw.extract_thumb()
                if thumb.format == rawpy.ThumbFormat.JPEG:
                    im = Image.open(io.BytesIO(thumb.data))
                    im.load()
                    return ImageOps.exif_transpose(im)
                if thumb.format == rawpy.ThumbFormat.BITMAP:
                    return Image.fromarray(thumb.data)
            except Exception:
                pass
        rgb = raw.postprocess(half_size=True, use_camera_wb=True, no_auto_bright=False)
        return Image.fromarray(rgb)


def generate_webp_image(
    src_path: Path,
    dest_path: Path,
    media_type: str,
    max_edge: int = 400,
    quality: int = 80,
) -> tuple[int, int]:
    """Generate a WebP thumbnail or high-res preview for photo, RAW, or video."""
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = dest_path.with_name(f"{dest_path.stem}.tmp.webp")

    if media_type == "video":
        ffmpeg_bin = find_binary("ffmpeg")
        if not ffmpeg_bin:
            raise RuntimeError("ffmpeg binary not found for video thumbnail generation")
        vf = f"scale='min({max_edge},iw)':'min({max_edge},ih)':force_original_aspect_ratio=decrease"
        frame_bytes = b""
        for seek in ("00:00:01", "00:00:00"):
            cmd = [
                ffmpeg_bin,
                "-v",
                "error",
                "-ss",
                seek,
                "-i",
                str(src_path),
                "-frames:v",
                "1",
                "-vf",
                vf,
                "-f",
                "image2pipe",
                "-vcodec",
                "mjpeg",
                "-q:v",
                "3",
                "pipe:1",
            ]
            proc = subprocess.run(cmd, capture_output=True, timeout=30, check=False)
            if proc.returncode == 0 and proc.stdout:
                frame_bytes = proc.stdout
                break
        if not frame_bytes:
            raise RuntimeError(f"ffmpeg failed to extract frame from {src_path.name}")
        with Image.open(io.BytesIO(frame_bytes)) as vid_im:
            im_rgb = vid_im.convert("RGB")
            w, h = im_rgb.size
            im_rgb.save(tmp_path, format="WEBP", quality=quality, method=4)
        os.replace(tmp_path, dest_path)
        return w, h

    if media_type == "raw":
        im = _open_raw_as_pil(src_path, prefer_embedded=True)
    else:
        with Image.open(src_path) as opened:
            im = ImageOps.exif_transpose(opened).copy()

    if im.mode not in ("RGB", "RGBA"):
        im = im.convert("RGB")
    im.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
    w, h = im.size
    im.save(tmp_path, format="WEBP", quality=quality, method=4)
    os.replace(tmp_path, dest_path)
    return w, h


_EVICT_LAST_TS: dict[str, float] = {}
_EVICT_CALL_COUNT: dict[str, int] = {}
_MANAGED_CACHE_MARKER = ".dasfolio_managed_cache"


def evict_lru_cache(
    cache_dir: Path,
    max_gb: float,
    force: bool = False,
    min_interval_sec: float = 30.0,
    every_n_calls: int = 25,
) -> int:
    """Enforce LRU size cap on a Dasfolio-managed cache directory.

    Safety guarantees:
    - Refuses to delete ANY file unless `.dasfolio_managed_cache` ownership marker exists.
    - Throttled by default (every 30s or 25 writes) to avoid repeated `os.walk` on every photo open.
    """
    if max_gb <= 0 or not cache_dir.exists():
        return 0
    if not (cache_dir / _MANAGED_CACHE_MARKER).is_file():
        return 0

    key = os.path.realpath(str(cache_dir))
    now = time.monotonic()
    cnt = _EVICT_CALL_COUNT.get(key, 0) + 1
    _EVICT_CALL_COUNT[key] = cnt
    last_ts = _EVICT_LAST_TS.get(key, 0.0)
    if not force and cnt < every_n_calls and (now - last_ts) < min_interval_sec:
        return 0
    _EVICT_LAST_TS[key] = now
    _EVICT_CALL_COUNT[key] = 0

    max_bytes = int(max_gb * (1024**3))
    entries: list[tuple[float, int, Path]] = []
    total = 0
    for root, _, files in os.walk(cache_dir):
        for fn in files:
            if not fn.endswith(".webp"):
                continue
            p = Path(root) / fn
            try:
                st = p.stat()
                total += st.st_size
                entries.append((st.st_atime, st.st_size, p))
            except OSError:
                continue
    if total <= max_bytes:
        return 0
    entries.sort(key=lambda x: x[0])  # oldest access first
    removed = 0
    for _, sz, p in entries:
        if total <= int(max_bytes * 0.85):
            break
        try:
            p.unlink()
            total -= sz
            removed += 1
        except OSError:
            pass
    return removed


def compute_dir_size_bytes(directory: Path) -> int:
    if not directory.exists():
        return 0
    total = 0
    for root, _, files in os.walk(directory):
        for fn in files:
            try:
                total += (Path(root) / fn).stat().st_size
            except OSError:
                pass
    return total
