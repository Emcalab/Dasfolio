"""Public Link Share engine: Mac Keychain secrets, isolated mobile-security.db ledger,
ICC-preserving zero-EXIF photo sanitizer, DFTP01 thumbnail packer, and pluggable Publisher adapter.

v1.0 implements `CloudflareR2Publisher` (BYOC Cloudflare Worker + SQLite DO + Private R2).
The `SharePublisher` protocol cleanly allows adding local isolated tunnel adapters (Tailscale Funnel
/ Cloudflare Quick Tunnel) in v1.2+ without schema or API changes.
"""

from __future__ import annotations

import concurrent.futures
import hashlib
import io
import ipaddress
import json
import logging
import os
import re
import secrets
import shutil
import socket
import sqlite3
import ssl
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator, Literal, Protocol
from urllib.parse import urlparse

from PIL import Image, ImageCms, ImageOps

try:
    import pillow_heif

    pillow_heif.register_heif_opener()
except Exception:
    pass

from .config import get_app_support_dir
from .media_utils import _open_raw_as_pil
from .volumes import is_path_within_root

logger = logging.getLogger(__name__)

# Decoder safety ceiling against decompression bombs
MAX_DECODER_PIXELS = 150_000_000
MAX_MEDIA_BYTES_V1 = 24 * 1024 * 1024  # Safely below Worker's 25 MiB per-media ceiling
DFTP_MAGIC = b"DFTP01"
THUMBS_PER_PACK = 48
PIN_RE = re.compile(r"^[A-Za-z0-9]{6,16}$")
SHARE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{32}$")

PUBLIC_SHARE_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS public_share_config (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    provider TEXT NOT NULL DEFAULT 'cloudflare_r2',
    worker_url TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS public_share_jobs (
    job_id TEXT PRIMARY KEY,
    provider TEXT NOT NULL DEFAULT 'cloudflare_r2',
    share_id TEXT,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    phase TEXT NOT NULL,
    total_items INTEGER NOT NULL DEFAULT 0,
    converted_items INTEGER NOT NULL DEFAULT 0,
    uploaded_items INTEGER NOT NULL DEFAULT 0,
    total_bytes INTEGER NOT NULL DEFAULT 0,
    uploaded_bytes INTEGER NOT NULL DEFAULT 0,
    skipped_videos INTEGER NOT NULL DEFAULT 0,
    skipped_offline INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    share_url TEXT,
    expires_at TEXT,
    pin_required INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ps_jobs_status ON public_share_jobs(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS public_share_history (
    share_id TEXT PRIMARY KEY,
    internal_id TEXT,
    provider TEXT NOT NULL DEFAULT 'cloudflare_r2',
    title TEXT NOT NULL,
    share_url TEXT NOT NULL,
    status TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    allow_download INTEGER NOT NULL DEFAULT 1,
    show_captured_date INTEGER NOT NULL DEFAULT 0,
    pin_required INTEGER NOT NULL DEFAULT 0,
    pin_version INTEGER NOT NULL DEFAULT 1,
    pin_locked INTEGER NOT NULL DEFAULT 0,
    item_count INTEGER NOT NULL DEFAULT 0,
    committed_bytes INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ps_history_created ON public_share_history(created_at DESC);

CREATE TABLE IF NOT EXISTS public_share_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type TEXT NOT NULL,
    share_id TEXT,
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ps_audit_ts ON public_share_audit(created_at DESC);
"""


def _utcnow_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class PublicShareError(RuntimeError):
    """Structured error with machine-readable code and optional HTTP status."""

    def __init__(self, message: str, *, code: str = "share_error", status_code: int = 400):
        super().__init__(message)
        self.code = code
        self.status_code = status_code


class MetadataSanitizationError(PublicShareError):
    """Raised if output JPEG still contains any EXIF/XMP/IPTC/COM segment."""


# ---------------------------------------------------------------------------
# Secret storage (macOS Keychain primary, pluggable in-memory for pytest/CI)
# ---------------------------------------------------------------------------


class SecretStore(Protocol):
    def get_admin_token(self, origin: str = "") -> str | None: ...
    def set_admin_token(self, token: str, origin: str = "") -> None: ...
    def delete_admin_token(self, origin: str = "") -> None: ...


class MacKeychainSecretStore:
    """Stores ADMIN_TOKEN per Worker origin inside macOS Login Keychain via stdin (never argv)."""

    SERVICE = "com.dasfolio.public-share"

    @staticmethod
    def _account_for_origin(origin: str) -> str:
        norm = (origin or "").strip().rstrip("/").lower()
        if not norm:
            return "cloudflare_admin_token"
        digest = hashlib.sha256(norm.encode("utf-8")).hexdigest()[:16]
        return f"cloudflare_admin_token:{digest}"

    def get_admin_token(self, origin: str = "") -> str | None:
        if sys.platform != "darwin":
            return None
        account = self._account_for_origin(origin)
        proc = subprocess.run(
            [
                "/usr/bin/security",
                "find-generic-password",
                "-s",
                self.SERVICE,
                "-a",
                account,
                "-w",
            ],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        if proc.returncode != 0:
            return None
        val = proc.stdout.strip()
        return val or None

    def set_admin_token(self, token: str, origin: str = "") -> None:
        if sys.platform != "darwin":
            raise PublicShareError(
                "macOS Keychain을 사용할 수 없는 환경입니다.", code="keychain_unavailable", status_code=500
            )
        account = self._account_for_origin(origin)
        # Pass token strictly over stdin (`security -i` with hex `-X`) so it NEVER appears in `ps` argv!
        token_hex = token.encode("utf-8").hex()
        stdin_cmd = f"add-generic-password -U -s {self.SERVICE} -a {account} -X {token_hex}\n"
        proc = subprocess.run(
            ["/usr/bin/security", "-i"],
            input=stdin_cmd,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        if proc.returncode != 0:
            raise PublicShareError(
                "macOS Keychain에 관리자 토큰을 저장하지 못했습니다.",
                code="keychain_write_failed",
                status_code=500,
            )

    def delete_admin_token(self, origin: str = "") -> None:
        if sys.platform != "darwin":
            return
        account = self._account_for_origin(origin)
        subprocess.run(
            [
                "/usr/bin/security",
                "delete-generic-password",
                "-s",
                self.SERVICE,
                "-a",
                account,
            ],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )


class InMemorySecretStore:
    """Test / non-macOS origin-scoped secret store."""

    def __init__(self, initial: str | None = None, origin: str = "") -> None:
        self._tokens: dict[str, str] = {}
        if initial:
            self._tokens[origin.strip().rstrip("/").lower()] = initial

    def _key(self, origin: str) -> str:
        return (origin or "").strip().rstrip("/").lower()

    def get_admin_token(self, origin: str = "") -> str | None:
        k = self._key(origin)
        return self._tokens.get(k) or self._tokens.get("")

    def set_admin_token(self, token: str, origin: str = "") -> None:
        self._tokens[self._key(origin)] = token

    def delete_admin_token(self, origin: str = "") -> None:
        self._tokens.pop(self._key(origin), None)
        if not origin:
            self._tokens.clear()


# ---------------------------------------------------------------------------
# Anti-SSRF URL validation
# ---------------------------------------------------------------------------


def _is_forbidden_ip(ip_str: str) -> bool:
    try:
        ip = ipaddress.ip_address(ip_str)
    except ValueError:
        return True
    return (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    )


def validate_worker_url(
    raw_url: str,
    *,
    allow_http_for_test: bool = False,
    resolve_dns: bool = True,
) -> str:
    """Strict Anti-SSRF validator for Cloudflare Share Worker base URL."""
    url = (raw_url or "").strip().rstrip("/")
    if not url:
        raise PublicShareError("Worker URL을 입력해 주세요.", code="invalid_worker_url")

    parsed = urlparse(url)
    allowed_schemes = ("https", "http") if allow_http_for_test else ("https",)
    if parsed.scheme not in allowed_schemes:
        raise PublicShareError(
            "Worker URL은 반드시 https:// 주소여야 합니다.", code="invalid_worker_url"
        )
    if parsed.username or parsed.password:
        raise PublicShareError(
            "Worker URL에 사용자 인증 정보를 포함할 수 없습니다.", code="invalid_worker_url"
        )
    if parsed.query or parsed.fragment:
        raise PublicShareError(
            "Worker URL에 쿼리스트링이나 프래그먼트를 포함할 수 없습니다.",
            code="invalid_worker_url",
        )
    if parsed.path not in ("", "/"):
        raise PublicShareError(
            "Worker URL은 경로 없이 기본 오리진(예: https://dasfolio-share.example.workers.dev)만 입력하세요.",
            code="invalid_worker_url",
        )
    hostname = (parsed.hostname or "").strip().lower()
    if not hostname or hostname in ("localhost", "localhost.localdomain"):
        if not allow_http_for_test:
            raise PublicShareError(
                "로컬 호스트 주소는 Worker URL로 사용할 수 없습니다.", code="ssrf_blocked"
            )
    if not allow_http_for_test and parsed.port not in (None, 443):
        raise PublicShareError(
            "표준 HTTPS(443) 포트만 허용됩니다.", code="invalid_worker_url"
        )

    if not allow_http_for_test:
        # Reject raw IP literals in forbidden ranges
        try:
            ipaddress.ip_address(hostname)
            if _is_forbidden_ip(hostname):
                raise PublicShareError(
                    "사설·루프백 IP 주소는 Worker URL로 사용할 수 없습니다.",
                    code="ssrf_blocked",
                )
        except ValueError:
            pass

        if resolve_dns:
            try:
                infos = socket.getaddrinfo(hostname, 443, type=socket.SOCK_STREAM)
            except socket.gaierror as exc:
                raise PublicShareError(
                    f"Worker 호스트 이름을 확인할 수 없습니다: {hostname}",
                    code="dns_lookup_failed",
                ) from exc
            if not infos:
                raise PublicShareError(
                    f"Worker 호스트 IP를 확인할 수 없습니다: {hostname}",
                    code="dns_lookup_failed",
                )
            for info in infos:
                addr = info[4][0]
                if _is_forbidden_ip(addr):
                    raise PublicShareError(
                        "Worker 호스트가 사설/로컬 IP로 해석되어 차단되었습니다.",
                        code="ssrf_blocked",
                    )

    if allow_http_for_test and parsed.port is not None:
        return f"{parsed.scheme}://{hostname}:{parsed.port}"
    return f"{parsed.scheme}://{hostname}"


# ---------------------------------------------------------------------------
# Isolated SQLite store inside mobile-security.db (0600, never backed up to DAS)
# ---------------------------------------------------------------------------


class PublicShareStore:
    """Stores public share config, job journal, share history, and audit log inside mobile-security.db."""

    def __init__(self, db_path: Path | str | None = None) -> None:
        self.db_path = Path(db_path) if db_path else (get_app_support_dir() / "mobile-security.db")
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._init_schema()

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(str(self.db_path), timeout=15.0)
        conn.row_factory = sqlite3.Row
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._lock, self._connect() as conn:
            conn.executescript(PUBLIC_SHARE_SCHEMA_SQL)
        try:
            os.chmod(self.db_path, 0o600)
        except OSError:
            pass
        if sys.platform == "darwin":
            # Best-effort Time Machine backup exclusion
            try:
                subprocess.run(
                    ["/usr/bin/tmutil", "addexclusion", str(self.db_path)],
                    capture_output=True,
                    timeout=5,
                    check=False,
                )
            except Exception:
                pass

    def get_config(self) -> dict[str, Any]:
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT provider, worker_url, updated_at FROM public_share_config WHERE id = 1"
            ).fetchone()
            if not row:
                return {"provider": "cloudflare_r2", "worker_url": "", "updated_at": None}
            return dict(row)

    def set_config(self, worker_url: str, provider: str = "cloudflare_r2") -> dict[str, Any]:
        now = _utcnow_iso()
        with self._lock, self._connect() as conn:
            conn.execute(
                """INSERT INTO public_share_config (id, provider, worker_url, updated_at)
                   VALUES (1, ?, ?, ?)
                   ON CONFLICT(id) DO UPDATE SET
                     provider = excluded.provider,
                     worker_url = excluded.worker_url,
                     updated_at = excluded.updated_at""",
                (provider, worker_url, now),
            )
        return {"provider": provider, "worker_url": worker_url, "updated_at": now}

    def add_audit(self, event_type: str, share_id: str | None = None, detail: str = "") -> None:
        # Never store full share_id capability token in plain audit detail; store only short prefix
        safe_sid = share_id[:10] + "..." if share_id and len(share_id) > 12 else share_id
        with self._lock, self._connect() as conn:
            conn.execute(
                """INSERT INTO public_share_audit (event_type, share_id, detail, created_at)
                   VALUES (?, ?, ?, ?)""",
                (event_type, safe_sid, detail[:300], _utcnow_iso()),
            )
            conn.execute(
                """DELETE FROM public_share_audit
                   WHERE id NOT IN (SELECT id FROM public_share_audit ORDER BY id DESC LIMIT 200)"""
            )

    def list_audit(self, limit: int = 40) -> list[dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT id, event_type, share_id, detail, created_at FROM public_share_audit ORDER BY id DESC LIMIT ?",
                (limit,),
            ).fetchall()
            return [dict(r) for r in rows]

    def upsert_job(self, job: dict[str, Any]) -> None:
        now = _utcnow_iso()
        with self._lock, self._connect() as conn:
            conn.execute(
                """INSERT INTO public_share_jobs (
                    job_id, provider, share_id, title, status, phase,
                    total_items, converted_items, uploaded_items,
                    total_bytes, uploaded_bytes, skipped_videos, skipped_offline,
                    error, share_url, expires_at, pin_required, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(job_id) DO UPDATE SET
                    share_id = excluded.share_id,
                    status = excluded.status,
                    phase = excluded.phase,
                    total_items = excluded.total_items,
                    converted_items = excluded.converted_items,
                    uploaded_items = excluded.uploaded_items,
                    total_bytes = excluded.total_bytes,
                    uploaded_bytes = excluded.uploaded_bytes,
                    skipped_videos = excluded.skipped_videos,
                    skipped_offline = excluded.skipped_offline,
                    error = excluded.error,
                    share_url = excluded.share_url,
                    expires_at = excluded.expires_at,
                    pin_required = excluded.pin_required,
                    updated_at = excluded.updated_at""",
                (
                    job["job_id"],
                    job.get("provider", "cloudflare_r2"),
                    job.get("share_id"),
                    job["title"],
                    job["status"],
                    job["phase"],
                    int(job.get("total_items", 0)),
                    int(job.get("converted_items", 0)),
                    int(job.get("uploaded_items", 0)),
                    int(job.get("total_bytes", 0)),
                    int(job.get("uploaded_bytes", 0)),
                    int(job.get("skipped_videos", 0)),
                    int(job.get("skipped_offline", 0)),
                    job.get("error"),
                    job.get("share_url"),
                    job.get("expires_at"),
                    1 if job.get("pin_required") else 0,
                    job.get("created_at", now),
                    now,
                ),
            )

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM public_share_jobs WHERE job_id = ?", (job_id,)
            ).fetchone()
            if not row:
                return None
            d = dict(row)
            d["pin_required"] = bool(d["pin_required"])
            return d

    def list_incomplete_jobs(self) -> list[dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM public_share_jobs WHERE status IN ('queued', 'converting', 'uploading', 'finalizing', 'unknown_commit')"
            ).fetchall()
            return [dict(r) for r in rows]

    def upsert_history(self, rec: dict[str, Any]) -> None:
        now = _utcnow_iso()
        with self._lock, self._connect() as conn:
            conn.execute(
                """INSERT INTO public_share_history (
                    share_id, internal_id, provider, title, share_url, status,
                    expires_at, allow_download, show_captured_date,
                    pin_required, pin_version, pin_locked,
                    item_count, committed_bytes, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(share_id) DO UPDATE SET
                    internal_id = COALESCE(excluded.internal_id, public_share_history.internal_id),
                    title = excluded.title,
                    share_url = excluded.share_url,
                    status = excluded.status,
                    expires_at = excluded.expires_at,
                    allow_download = excluded.allow_download,
                    show_captured_date = excluded.show_captured_date,
                    pin_required = excluded.pin_required,
                    pin_version = excluded.pin_version,
                    pin_locked = excluded.pin_locked,
                    item_count = excluded.item_count,
                    committed_bytes = excluded.committed_bytes,
                    updated_at = excluded.updated_at""",
                (
                    rec["share_id"],
                    rec.get("internal_id"),
                    rec.get("provider", "cloudflare_r2"),
                    rec["title"],
                    rec["share_url"],
                    rec["status"],
                    rec["expires_at"],
                    1 if rec.get("allow_download", True) else 0,
                    1 if rec.get("show_captured_date", False) else 0,
                    1 if rec.get("pin_required", False) else 0,
                    int(rec.get("pin_version", 1)),
                    1 if rec.get("pin_locked", False) else 0,
                    int(rec.get("item_count", 0)),
                    int(rec.get("committed_bytes", 0)),
                    rec.get("created_at", now),
                    now,
                ),
            )

    def update_history_status(self, share_id: str, status: str) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                "UPDATE public_share_history SET status = ?, updated_at = ? WHERE share_id = ?",
                (status, _utcnow_iso(), share_id),
            )

    def update_history_pin(
        self, share_id: str, pin_required: bool, pin_version: int
    ) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                """UPDATE public_share_history
                   SET pin_required = ?, pin_version = ?, pin_locked = 0, updated_at = ?
                   WHERE share_id = ?""",
                (1 if pin_required else 0, pin_version, _utcnow_iso(), share_id),
            )

    def list_history(self) -> list[dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM public_share_history ORDER BY created_at DESC LIMIT 100"
            ).fetchall()
            out: list[dict[str, Any]] = []
            for r in rows:
                d = dict(r)
                d["allow_download"] = bool(d["allow_download"])
                d["show_captured_date"] = bool(d["show_captured_date"])
                d["pin_required"] = bool(d["pin_required"])
                d["pin_locked"] = bool(d["pin_locked"])
                out.append(d)
            return out


# ---------------------------------------------------------------------------
# ICC-preserving, zero-EXIF/XMP/IPTC photo sanitizer & DFTP01 thumbnail packer
# ---------------------------------------------------------------------------

_SRGB_PROFILE_BYTES: bytes | None = None


def _get_srgb_profile_bytes() -> bytes:
    global _SRGB_PROFILE_BYTES
    if _SRGB_PROFILE_BYTES is None:
        prof = ImageCms.createProfile("sRGB")
        _SRGB_PROFILE_BYTES = ImageCms.ImageCmsProfile(prof).tobytes()
    return _SRGB_PROFILE_BYTES


def _convert_image_to_clean_srgb(im: Image.Image) -> Image.Image:
    """Convert Display P3 / AdobeRGB / RGBA / 16-bit images cleanly into 8-bit sRGB pixels."""
    icc_bytes = im.info.get("icc_profile")

    # Normalize transparency onto a clean dark/neutral canvas before ICC/JPEG encoding
    if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
        rgba = im.convert("RGBA")
        bg = Image.new("RGB", rgba.size, (18, 20, 26))
        bg.paste(rgba, mask=rgba.split()[3])
        working = bg
    elif im.mode == "CMYK":
        working = im
    elif im.mode != "RGB":
        working = im.convert("RGB")
    else:
        working = im

    if icc_bytes:
        try:
            src_profile = ImageCms.ImageCmsProfile(io.BytesIO(icc_bytes))
            dst_profile = ImageCms.createProfile("sRGB")
            converted = ImageCms.profileToProfile(
                working,
                src_profile,
                dst_profile,
                renderingIntent=ImageCms.Intent.PERCEPTUAL,
                outputMode="RGB",
            )
            if converted is not None:
                working = converted
        except Exception:
            if working.mode != "RGB":
                working = working.convert("RGB")
    elif working.mode != "RGB":
        working = working.convert("RGB")

    # Construct a fresh pixel-only Image so no residual .info metadata can carry over
    clean = Image.frombytes("RGB", working.size, working.tobytes())
    return clean


def verify_clean_jpeg(jpeg_path: Path) -> None:
    """Parse raw JPEG markers and fail closed if any EXIF/XMP (APP1), IPTC (APP13), or COM exists."""
    data = jpeg_path.read_bytes()
    if len(data) < 4 or data[0:2] != b"\xff\xd8":
        raise MetadataSanitizationError(
            "유효하지 않은 JPEG 출력 파일입니다.", code="invalid_jpeg_output", status_code=500
        )

    pos = 2
    n = len(data)
    while pos + 2 <= n:
        if data[pos] != 0xFF:
            break
        while pos < n and data[pos] == 0xFF:
            pos += 1
        if pos >= n:
            break
        marker = data[pos]
        pos += 1
        if marker in (0xD9, 0xDA):  # EOI or SOS (entropy-coded image data starts)
            break
        if marker in (0x01,) or (0xD0 <= marker <= 0xD7):  # standalone markers
            continue
        if pos + 2 > n:
            break
        seg_len = int.from_bytes(data[pos : pos + 2], "big")
        if seg_len < 2 or pos + seg_len > n:
            break
        # Block APP1 (EXIF/XMP), APP13 (IPTC/Photoshop), COM (comments), APP12/APP14/other vendor tags
        # Permit ONLY APP0 (0xE0 JFIF) and APP2 (0xE2 ICC_PROFILE)
        if marker == 0xFE or (0xE1 <= marker <= 0xEF and marker != 0xE2):
            raise MetadataSanitizationError(
                f"메타데이터 정화 검증 실패: 허용되지 않은 JPEG 마커(0xFF{marker:02X})가 감지되었습니다.",
                code="metadata_leak_blocked",
                status_code=500,
            )
        pos += seg_len


def _is_valid_jpeg_file(path: Path) -> bool:
    try:
        with path.open("rb") as fh:
            return fh.read(3) == b"\xff\xd8\xff"
    except OSError:
        return False


def _extract_normalized_exif_bytes(im: Image.Image) -> bytes | None:
    """Extract EXIF bytes with Orientation reset to 1 (pixels already transposed)."""
    try:
        exif = im.getexif()
        if exif:
            exif[0x0112] = 1
            raw = exif.tobytes()
            if raw:
                return raw
    except Exception:
        pass
    raw_info = im.info.get("exif")
    return raw_info if isinstance(raw_info, (bytes, bytearray)) and raw_info else None


def _copy_raw_exif_with_exiftool(src_path: Path, dest_jpeg: Path) -> None:
    """Best-effort copy of camera/GPS/EXIF metadata from RAW source into converted JPEG."""
    exiftool = shutil.which("exiftool")
    if not exiftool:
        return
    try:
        subprocess.run(
            [
                exiftool,
                "-q",
                "-q",
                "-TagsFromFile",
                str(src_path),
                "-all:all",
                "-Orientation=1",
                "-n",
                "-overwrite_original",
                str(dest_jpeg),
            ],
            capture_output=True,
            timeout=15,
            check=False,
        )
    except Exception:
        pass


def _save_jpeg_under_limit(
    img: Image.Image,
    tmp_jpeg: Path,
    *,
    max_bytes: int,
    exif_bytes: bytes | None,
    icc_bytes: bytes | None,
) -> tuple[int, int]:
    """Save full-res JPEG preserving EXIF/ICC; step down quality/edge only if > max_bytes."""
    attempts: list[tuple[int | None, int]] = [
        (None, 94),
        (None, 88),
        (None, 82),
        (4096, 86),
        (2560, 85),
    ]
    for edge, quality in attempts:
        candidate = img
        if edge is not None and max(img.size) > edge:
            candidate = img.copy()
            candidate.thumbnail((edge, edge), Image.Resampling.LANCZOS)
        save_kwargs: dict[str, Any] = {
            "format": "JPEG",
            "quality": quality,
            "optimize": True,
            "progressive": True,
        }
        if exif_bytes:
            save_kwargs["exif"] = exif_bytes
        if icc_bytes:
            save_kwargs["icc_profile"] = icc_bytes
        try:
            candidate.save(tmp_jpeg, **save_kwargs)
        except Exception:
            # Retry without exif only if malformed exif crashes encoder
            save_kwargs.pop("exif", None)
            candidate.save(tmp_jpeg, **save_kwargs)
        if tmp_jpeg.stat().st_size <= max_bytes:
            return candidate.size
    return candidate.size


def _build_thumb_webp(im_srgb: Image.Image, thumb_edge: int, thumb_quality: int) -> bytes:
    thumb_img = im_srgb.copy()
    thumb_img.thumbnail((thumb_edge, thumb_edge), Image.Resampling.LANCZOS)
    thumb_buf = io.BytesIO()
    thumb_img.save(
        thumb_buf,
        format="WEBP",
        quality=thumb_quality,
        method=4,
        icc_profile=_get_srgb_profile_bytes(),
    )
    return thumb_buf.getvalue()


def sanitize_photo_for_share(
    src_path: Path,
    media_type: str,
    dest_jpeg: Path,
    *,
    max_edge: int = 2560,
    thumb_edge: int = 480,
    jpeg_quality: int = 85,
    thumb_quality: int = 78,
    preserve_original: bool = True,
) -> tuple[int, int, int, bytes]:
    """Prepare photo/RAW for sharing + 480px WebP thumbnail bytes.

    By default (`preserve_original=True`):
    - Original JPEGs (<= 24 MiB) are copied byte-for-byte untouched (original resolution,
      quality, EXIF/GPS, XMP/IPTC, and ICC profile 100% preserved).
    - Non-JPEG photos (HEIC/PNG/WebP/TIFF) and oversized JPEGs are encoded at full resolution
      as high-quality JPEGs with EXIF (Orientation normalized to 1) and ICC preserved.
    - RAW files are converted at full resolution and receive original EXIF via exiftool when available.

    Returns (width, height, jpeg_bytes_size, thumb_webp_bytes).
    """
    prev_max_pixels = Image.MAX_IMAGE_PIXELS
    Image.MAX_IMAGE_PIXELS = MAX_DECODER_PIXELS
    try:
        dest_jpeg.parent.mkdir(parents=True, exist_ok=True)
        tmp_jpeg = dest_jpeg.with_suffix(".tmp.jpg")

        if preserve_original:
            is_jpeg_ext = src_path.suffix.lower() in (".jpg", ".jpeg")
            if (
                media_type != "raw"
                and is_jpeg_ext
                and _is_valid_jpeg_file(src_path)
                and src_path.stat().st_size <= MAX_MEDIA_BYTES_V1
            ):
                # Byte-for-byte original JPEG passthrough (zero re-encoding, full EXIF preserved)
                with Image.open(src_path) as raw_im:
                    raw_im.load()
                    icc_orig = raw_im.info.get("icc_profile")
                    transposed = ImageOps.exif_transpose(raw_im)
                    if icc_orig and "icc_profile" not in transposed.info:
                        transposed.info["icc_profile"] = icc_orig
                    w, h = transposed.size
                    thumb_srgb = _convert_image_to_clean_srgb(transposed)
                shutil.copyfile(src_path, tmp_jpeg)
                os.replace(tmp_jpeg, dest_jpeg)
                jpeg_size = dest_jpeg.stat().st_size
                return w, h, jpeg_size, _build_thumb_webp(thumb_srgb, thumb_edge, thumb_quality)

            if media_type == "raw":
                opened = _open_raw_as_pil(src_path, prefer_embedded=True)
                icc_orig = opened.info.get("icc_profile")
                rgb_img = opened if opened.mode == "RGB" else _convert_image_to_clean_srgb(opened)
                w, h = _save_jpeg_under_limit(
                    rgb_img,
                    tmp_jpeg,
                    max_bytes=MAX_MEDIA_BYTES_V1,
                    exif_bytes=None,
                    icc_bytes=icc_orig or _get_srgb_profile_bytes(),
                )
                _copy_raw_exif_with_exiftool(src_path, tmp_jpeg)
                os.replace(tmp_jpeg, dest_jpeg)
                jpeg_size = dest_jpeg.stat().st_size
                thumb_srgb = _convert_image_to_clean_srgb(opened)
                return w, h, jpeg_size, _build_thumb_webp(thumb_srgb, thumb_edge, thumb_quality)

            # Non-JPEG photo (HEIC/PNG/WebP/TIFF) or oversized (>24 MiB) JPEG
            with Image.open(src_path) as raw_im:
                raw_im.load()
                icc_orig = raw_im.info.get("icc_profile")
                # Transpose FIRST using original EXIF Orientation, THEN normalize EXIF Orientation=1
                transposed = ImageOps.exif_transpose(raw_im)
                exif_bytes = _extract_normalized_exif_bytes(raw_im)
                if icc_orig and "icc_profile" not in transposed.info:
                    transposed.info["icc_profile"] = icc_orig
                if transposed.mode == "RGB":
                    save_img = transposed
                    save_icc = icc_orig or _get_srgb_profile_bytes()
                else:
                    save_img = _convert_image_to_clean_srgb(transposed)
                    save_icc = _get_srgb_profile_bytes()
                w, h = _save_jpeg_under_limit(
                    save_img,
                    tmp_jpeg,
                    max_bytes=MAX_MEDIA_BYTES_V1,
                    exif_bytes=exif_bytes,
                    icc_bytes=save_icc,
                )
                os.replace(tmp_jpeg, dest_jpeg)
                jpeg_size = dest_jpeg.stat().st_size
                thumb_srgb = _convert_image_to_clean_srgb(transposed)
                return w, h, jpeg_size, _build_thumb_webp(thumb_srgb, thumb_edge, thumb_quality)

        # Legacy explicit strip mode (preserve_original=False)
        if media_type == "raw":
            opened = _open_raw_as_pil(src_path, prefer_embedded=True)
            clean_rgb = _convert_image_to_clean_srgb(opened)
        else:
            with Image.open(src_path) as raw_im:
                raw_im.load()
                icc_orig = raw_im.info.get("icc_profile")
                transposed = ImageOps.exif_transpose(raw_im)
                if icc_orig and "icc_profile" not in transposed.info:
                    transposed.info["icc_profile"] = icc_orig
                clean_rgb = _convert_image_to_clean_srgb(transposed)

        # Resize for web full view
        full_img = clean_rgb.copy()
        full_img.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
        w, h = full_img.size

        full_img.save(
            tmp_jpeg,
            format="JPEG",
            quality=jpeg_quality,
            optimize=True,
            progressive=True,
            icc_profile=_get_srgb_profile_bytes(),
        )
        verify_clean_jpeg(tmp_jpeg)
        os.replace(tmp_jpeg, dest_jpeg)
        jpeg_size = dest_jpeg.stat().st_size
        return w, h, jpeg_size, _build_thumb_webp(full_img, thumb_edge, thumb_quality)
    finally:
        Image.MAX_IMAGE_PIXELS = prev_max_pixels


def build_dftp_pack(webp_entries: list[bytes]) -> bytes:
    """Pack up to 48 WebP thumbnails into the DFTP01 binary bundle format."""
    if not webp_entries:
        raise ValueError("Cannot pack empty thumbnail list")
    parts = [DFTP_MAGIC, struct.pack("<H", len(webp_entries))]
    for entry in webp_entries:
        parts.append(struct.pack("<I", len(entry)))
        parts.append(entry)
    return b"".join(parts)


# ---------------------------------------------------------------------------
# Pluggable Publisher Protocol + Cloudflare R2 Worker Publisher
# ---------------------------------------------------------------------------


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        raise urllib.error.HTTPError(
            req.full_url,
            code,
            f"Redirects are forbidden for security (HTTP {code})",
            headers,
            fp,
        )


class SharePublisher(Protocol):
    provider_name: str

    def health(self) -> dict[str, Any]: ...
    def create_share(self, payload: dict[str, Any]) -> dict[str, Any]: ...
    def upload_object(
        self, share_id: str, kind: Literal["pack", "media"], object_id: str, data: bytes
    ) -> dict[str, Any]: ...
    def finalize_share(
        self, share_id: str, packs: list[str], items: list[dict[str, Any]]
    ) -> dict[str, Any]: ...
    def get_share(self, share_id: str) -> dict[str, Any] | None: ...
    def list_shares(self) -> dict[str, Any]: ...
    def reset_pin(self, share_id: str, pin: str | None) -> dict[str, Any]: ...
    def revoke_share(self, share_id: str) -> dict[str, Any]: ...


class CloudflareR2Publisher:
    """Outbound HTTPS client talking strictly to the user's BYOC Cloudflare Share Worker."""

    provider_name = "cloudflare_r2"

    def __init__(self, worker_url: str, admin_token: str, timeout_sec: float = 30.0) -> None:
        self.worker_url = worker_url.rstrip("/")
        self._admin_token = admin_token
        self.timeout_sec = timeout_sec
        self._opener = urllib.request.build_opener(
            _NoRedirectHandler(),
            urllib.request.HTTPSHandler(context=ssl.create_default_context()),
        )

    def _request_json(
        self,
        method: str,
        path: str,
        *,
        json_body: dict[str, Any] | None = None,
        raw_body: bytes | None = None,
        content_type: str = "application/json",
    ) -> tuple[int, dict[str, Any]]:
        url = f"{self.worker_url}{path}"
        headers = {
            "Authorization": f"Bearer {self._admin_token}",
            "User-Agent": "Dasfolio-PublicShare/1.0",
        }
        data: bytes | None = None
        if json_body is not None:
            data = json.dumps(json_body).encode("utf-8")
            headers["Content-Type"] = "application/json"
            headers["Content-Length"] = str(len(data))
        elif raw_body is not None:
            data = raw_body
            headers["Content-Type"] = content_type
            headers["Content-Length"] = str(len(data))

        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with self._opener.open(req, timeout=self.timeout_sec) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                return resp.status, (json.loads(raw) if raw else {})
        except urllib.error.HTTPError as exc:
            err_body = ""
            try:
                err_body = exc.read().decode("utf-8", errors="replace")
            except Exception:
                pass
            if exc.code == 429 or "1027" in err_body:
                raise PublicShareError(
                    "Cloudflare Workers 일일 무료 요청 한도(Error 1027) 또는 속도 제한에 도달했습니다.",
                    code="worker_quota_exhausted",
                    status_code=503,
                ) from exc
            parsed_err: dict[str, Any] = {}
            try:
                parsed_err = json.loads(err_body)
            except Exception:
                pass
            if exc.code == 404:
                return 404, parsed_err
            if exc.code == 401:
                raise PublicShareError(
                    "Cloudflare Worker 관리자 토큰 인증에 실패했습니다.",
                    code="worker_unauthorized",
                    status_code=401,
                ) from exc
            if exc.code == 507:
                raise PublicShareError(
                    "Cloudflare 공유 용량(3 GB) 또는 활성 공유 개수(15개) 상한에 도달했습니다.",
                    code=str(parsed_err.get("error", "quota_exceeded")),
                    status_code=507,
                ) from exc
            raise PublicShareError(
                f"Worker 요청 실패 (HTTP {exc.code}): {parsed_err.get('error', err_body[:160])}",
                code=str(parsed_err.get("error", f"http_{exc.code}")),
                status_code=502 if exc.code >= 500 else exc.code,
            ) from exc
        except urllib.error.URLError as exc:
            raise PublicShareError(
                f"Cloudflare Worker에 연결할 수 없습니다: {exc.reason}",
                code="worker_unreachable",
                status_code=503,
            ) from exc

    def health(self) -> dict[str, Any]:
        status, data = self._request_json("GET", "/admin/v1/health")
        if status != 200:
            raise PublicShareError("Worker 상태 확인에 실패했습니다.", code="worker_health_failed", status_code=502)
        return data

    def create_share(self, payload: dict[str, Any]) -> dict[str, Any]:
        status, data = self._request_json("POST", "/admin/v1/shares", json_body=payload)
        if status not in (200, 201):
            raise PublicShareError("공유 세션 생성에 실패했습니다.", code="create_failed", status_code=502)
        return data

    def upload_object(
        self, share_id: str, kind: Literal["pack", "media"], object_id: str, data: bytes
    ) -> dict[str, Any]:
        ct = "application/octet-stream" if kind == "pack" else "image/jpeg"
        status, res = self._request_json(
            "PUT",
            f"/admin/v1/shares/{share_id}/objects/{kind}/{object_id}",
            raw_body=data,
            content_type=ct,
        )
        if status != 200:
            raise PublicShareError(f"오브젝트 업로드 실패 ({kind}/{object_id})", code="upload_failed", status_code=502)
        return res

    def finalize_share(
        self, share_id: str, packs: list[str], items: list[dict[str, Any]]
    ) -> dict[str, Any]:
        status, res = self._request_json(
            "POST",
            f"/admin/v1/shares/{share_id}/finalize",
            json_body={"packs": packs, "items": items},
        )
        if status != 200:
            raise PublicShareError("공유 게시 확정에 실패했습니다.", code="finalize_failed", status_code=502)
        return res

    def get_share(self, share_id: str) -> dict[str, Any] | None:
        status, res = self._request_json("GET", f"/admin/v1/shares/{share_id}")
        if status == 404:
            return None
        return res

    def list_shares(self) -> dict[str, Any]:
        status, res = self._request_json("GET", "/admin/v1/shares")
        if status != 200:
            raise PublicShareError("공유 목록 조회에 실패했습니다.", code="list_failed", status_code=502)
        return res

    def reset_pin(self, share_id: str, pin: str | None) -> dict[str, Any]:
        status, res = self._request_json(
            "POST", f"/admin/v1/shares/{share_id}/pin", json_body={"pin": pin}
        )
        if status != 200:
            raise PublicShareError("PIN 재설정에 실패했습니다.", code="pin_reset_failed", status_code=502)
        return res

    def revoke_share(self, share_id: str) -> dict[str, Any]:
        status, res = self._request_json("DELETE", f"/admin/v1/shares/{share_id}")
        if status == 404:
            return {"ok": True, "status": "deleted", "already_deleted": True}
        return res


# ---------------------------------------------------------------------------
# Frozen snapshot item & PublicShareManager orchestrator
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class FrozenPhotoSource:
    media_id: int
    storage_id: int
    storage_name: str
    storage_root: Path
    abs_path: Path
    rel_path: str
    media_type: str
    file_size: int
    mtime_ns: int
    captured_date: str | None


class PublicShareManager:
    """Coordinates local media sanitization, Keychain credentials, job lifecycle, and remote sync."""

    MAX_ITEMS_V1 = 150
    MAX_SHARE_BYTES_V1 = 500_000_000

    def __init__(
        self,
        store: PublicShareStore | None = None,
        secret_store: SecretStore | None = None,
        staging_root: Path | None = None,
        publisher_factory: Any | None = None,
        allow_http_for_test: bool = False,
        resolve_dns: bool = True,
    ) -> None:
        self.store = store or PublicShareStore()
        self.secret_store: SecretStore = (
            secret_store
            if secret_store is not None
            else (
                MacKeychainSecretStore()
                if (sys.platform == "darwin" and os.environ.get("DASFOLIO_DISABLE_KEYCHAIN") != "1")
                else InMemorySecretStore()
            )
        )
        self.staging_root = staging_root or (get_app_support_dir() / "tmp_share_staging")
        self.staging_root.mkdir(parents=True, exist_ok=True)
        self._publisher_factory = publisher_factory
        self._allow_http_for_test = allow_http_for_test
        self._resolve_dns = resolve_dns

        self._lock = threading.RLock()
        self._cancel_events: dict[str, threading.Event] = {}
        # Ephemeral PIN cache: held strictly in RAM for 10 min after job completion, never persisted to SQLite
        self._ephemeral_pins: dict[str, tuple[str, float]] = {}

    def _build_publisher(self) -> SharePublisher:
        with self._lock:
            cfg = self.store.get_config()
            worker_url = (cfg.get("worker_url") or "").strip().rstrip("/")
            if not worker_url:
                raise PublicShareError(
                    "외부 링크 공유가 설정되지 않았습니다. 설정 → 외부 링크 공유에서 Worker URL과 토큰을 입력해 주세요.",
                    code="not_configured",
                    status_code=400,
                )
            token = self.secret_store.get_admin_token(worker_url)
            if not token:
                raise PublicShareError(
                    "Keychain에 관리자 토큰이 저장되어 있지 않습니다. 설정에서 토큰을 다시 입력해 주세요.",
                    code="missing_admin_token",
                    status_code=400,
                )
        if self._publisher_factory is not None:
            return self._publisher_factory(worker_url, token)
        return CloudflareR2Publisher(worker_url, token)

    def get_config_status(self) -> dict[str, Any]:
        with self._lock:
            cfg = self.store.get_config()
            worker_url = (cfg.get("worker_url") or "").strip().rstrip("/")
            has_token = bool(worker_url and self.secret_store.get_admin_token(worker_url))
        return {
            "provider": cfg.get("provider", "cloudflare_r2"),
            "worker_url": worker_url,
            "has_admin_token": has_token,
            "configured": bool(worker_url and has_token),
            "updated_at": cfg.get("updated_at"),
            "token_storage": "macos_keychain" if isinstance(self.secret_store, MacKeychainSecretStore) else "memory",
        }

    def save_config(
        self,
        *,
        worker_url: str,
        admin_token: str | None = None,
        provider: str = "cloudflare_r2",
    ) -> dict[str, Any]:
        normalized_url = validate_worker_url(
            worker_url,
            allow_http_for_test=self._allow_http_for_test,
            resolve_dns=self._resolve_dns,
        )
        with self._lock:
            prev = self.store.get_config()
            prev_url = (prev.get("worker_url") or "").strip().rstrip("/")
            url_changed = bool(prev_url and prev_url != normalized_url)

            token_clean = (admin_token or "").strip()
            if url_changed and not token_clean:
                # P0/P1 security rule: delete previous origin token and refuse cross-origin reuse
                self.secret_store.delete_admin_token(prev_url)
                raise PublicShareError(
                    "Worker URL을 변경할 때는 보안을 위해 관리자 토큰도 함께 새로 입력해야 합니다. (기존 토큰은 안전을 위해 삭제되었습니다.)",
                    code="token_required_on_url_change",
                    status_code=400,
                )

            if token_clean:
                if len(token_clean) < 16:
                    raise PublicShareError(
                        "관리자 토큰은 최소 16자 이상이어야 합니다.", code="weak_admin_token"
                    )
                # Store strictly bound to the NEW origin so old Worker can NEVER receive it
                self.secret_store.set_admin_token(token_clean, normalized_url)
                if url_changed and prev_url:
                    self.secret_store.delete_admin_token(prev_url)
            elif not self.secret_store.get_admin_token(normalized_url):
                raise PublicShareError(
                    "관리자 토큰을 입력해 주세요.", code="missing_admin_token"
                )

            self.store.set_config(normalized_url, provider=provider)
            self.store.add_audit("config_updated", detail=f"provider={provider} origin={normalized_url}")
            return self.get_config_status()

    def clear_config(self) -> dict[str, Any]:
        with self._lock:
            prev_url = (self.store.get_config().get("worker_url") or "").strip().rstrip("/")
            if prev_url:
                self.secret_store.delete_admin_token(prev_url)
            self.secret_store.delete_admin_token("")
            self.store.set_config("", provider="cloudflare_r2")
            self.store.add_audit("config_cleared", detail="worker_url and keychain token removed")
            return self.get_config_status()

    def test_connection(self) -> dict[str, Any]:
        pub = self._build_publisher()
        health = pub.health()
        return {"ok": True, "provider": pub.provider_name, "health": health}

    def _resolve_selection(
        self,
        db: Any,
        *,
        album_id: int | None,
        media_ids: list[int] | None,
    ) -> dict[str, Any]:
        with db.read() as conn:
            if album_id is not None:
                album_row = conn.execute(
                    "SELECT id, name FROM albums WHERE id = ?", (album_id,)
                ).fetchone()
                if not album_row:
                    raise PublicShareError("앨범을 찾을 수 없습니다.", code="album_not_found", status_code=404)
                rows = conn.execute(
                    """SELECT m.id, m.storage_id, m.rel_path, m.media_type, m.file_size,
                              m.mtime_ns, m.captured_at, m.date_source, m.pair_group_id,
                              s.name AS storage_name, s.root_abs_path, s.status AS storage_status
                       FROM album_items ai
                       JOIN media_items m ON m.id = ai.media_id
                       JOIN storages s ON s.id = m.storage_id
                       WHERE ai.album_id = ? AND m.is_missing = 0 AND m.hidden = 0
                       ORDER BY m.captured_at ASC, m.id ASC""",
                    (album_id,),
                ).fetchall()
            elif media_ids:
                unique_ids = list(dict.fromkeys(int(mid) for mid in media_ids))
                placeholders = ",".join("?" for _ in unique_ids)
                rows = conn.execute(
                    f"""SELECT m.id, m.storage_id, m.rel_path, m.media_type, m.file_size,
                               m.mtime_ns, m.captured_at, m.date_source, m.pair_group_id,
                               s.name AS storage_name, s.root_abs_path, s.status AS storage_status
                        FROM media_items m
                        JOIN storages s ON s.id = m.storage_id
                        WHERE m.id IN ({placeholders}) AND m.is_missing = 0 AND m.hidden = 0
                        ORDER BY m.captured_at ASC, m.id ASC""",
                    unique_ids,
                ).fetchall()
            else:
                raise PublicShareError("공유할 앨범 또는 사진을 선택해 주세요.", code="empty_selection")

        # Collapse RAW+JPEG pairs so we don't duplicate the same shot twice (prefer photo JPEG over RAW for speed)
        by_pair: dict[str, list[dict[str, Any]]] = {}
        standalone: list[dict[str, Any]] = []
        for r in rows:
            d = dict(r)
            pg = d.get("pair_group_id")
            if pg and d["media_type"] in ("photo", "raw"):
                by_pair.setdefault(str(pg), []).append(d)
            else:
                standalone.append(d)

        deduped: list[dict[str, Any]] = list(standalone)
        for group in by_pair.values():
            photos = [g for g in group if g["media_type"] == "photo"]
            deduped.append(photos[0] if photos else group[0])
        deduped.sort(key=lambda x: ((x.get("captured_at") or ""), int(x["id"])))

        online_photos: list[FrozenPhotoSource] = []
        skipped_videos = 0
        offline_by_storage: dict[str, int] = {}

        for d in deduped:
            mtype = d["media_type"]
            if mtype == "video":
                skipped_videos += 1
                continue
            if mtype not in ("photo", "raw"):
                continue

            root = Path(d["root_abs_path"])
            abs_p = (root / d["rel_path"]).resolve()
            if d["storage_status"] != "online" or not abs_p.is_file():
                sname = str(d.get("storage_name") or f"Storage #{d['storage_id']}")
                offline_by_storage[sname] = offline_by_storage.get(sname, 0) + 1
                continue
            if not is_path_within_root(abs_p, root):
                continue

            cap_date: str | None = None
            raw_cap = d.get("captured_at") or ""
            if d.get("date_source") != "mtime" and len(raw_cap) >= 10:
                cand = raw_cap[:10]
                if re.match(r"^\d{4}-\d{2}-\d{2}$", cand):
                    cap_date = cand

            st = abs_p.stat()
            online_photos.append(
                FrozenPhotoSource(
                    media_id=int(d["id"]),
                    storage_id=int(d["storage_id"]),
                    storage_name=str(d["storage_name"]),
                    storage_root=root,
                    abs_path=abs_p,
                    rel_path=str(d["rel_path"]),
                    media_type=mtype,
                    file_size=int(st.st_size),
                    mtime_ns=int(st.st_mtime_ns),
                    captured_date=cap_date,
                )
            )

        estimated_bytes = 0
        for p in online_photos:
            if p.media_type != "raw" and p.abs_path.suffix.lower() in (".jpg", ".jpeg"):
                estimated_bytes += min(p.file_size, MAX_MEDIA_BYTES_V1) + 60_000
            else:
                estimated_bytes += min(max(p.file_size, 1_500_000), 6_000_000) + 60_000

        return {
            "online_photos": online_photos,
            "skipped_videos": skipped_videos,
            "offline_by_storage": offline_by_storage,
            "offline_count": sum(offline_by_storage.values()),
            "estimated_bytes": estimated_bytes,
        }

    def preflight(
        self,
        db: Any,
        *,
        album_id: int | None = None,
        media_ids: list[int] | None = None,
    ) -> dict[str, Any]:
        sel = self._resolve_selection(db, album_id=album_id, media_ids=media_ids)
        return {
            "shareable_photos": len(sel["online_photos"]),
            "skipped_videos": sel["skipped_videos"],
            "offline_count": sel["offline_count"],
            "offline_storages": [
                {"name": name, "count": cnt}
                for name, cnt in sel["offline_by_storage"].items()
            ],
            "estimated_bytes": sel["estimated_bytes"],
            "max_items": self.MAX_ITEMS_V1,
            "max_share_bytes": self.MAX_SHARE_BYTES_V1,
            "configured": self.get_config_status()["configured"],
        }

    def start_share_job(
        self,
        db: Any,
        *,
        album_id: int | None = None,
        media_ids: list[int] | None = None,
        title: str = "공유 사진첩",
        ttl_hours: int = 72,
        allow_download: bool = True,
        show_captured_date: bool = False,
        pin: str | None = None,
        skip_offline: bool = False,
    ) -> dict[str, Any]:
        # Verify configured publisher before creating job
        publisher = self._build_publisher()

        clean_title = (title or "").strip() or "공유 사진첩"
        if len(clean_title) > 100:
            raise PublicShareError("공유 제목은 100자 이하로 입력해 주세요.", code="title_too_long")
        if ttl_hours < 1 or ttl_hours > 30 * 24:
            raise PublicShareError("만료 기간은 1시간~30일 사이여야 합니다.", code="invalid_ttl")

        clean_pin: str | None = None
        if pin is not None and pin.strip() != "":
            clean_pin = pin.strip()
            if not PIN_RE.match(clean_pin):
                raise PublicShareError(
                    "비밀번호(PIN)는 영문/숫자 6~16자여야 합니다.", code="invalid_pin"
                )

        sel = self._resolve_selection(db, album_id=album_id, media_ids=media_ids)
        if sel["offline_count"] > 0 and not skip_offline:
            storages_str = ", ".join(
                f"{k} ({v}장)" for k, v in sel["offline_by_storage"].items()
            )
            raise PublicShareError(
                f"오프라인 DAS에 있는 사진이 포함되어 있습니다: {storages_str}",
                code="offline_das_present",
                status_code=409,
            )

        photos: list[FrozenPhotoSource] = sel["online_photos"]
        if not photos:
            if sel["skipped_videos"] > 0:
                raise PublicShareError(
                    "v1.0 외부 링크 공유는 사진·RAW만 지원합니다. (선택된 동영상은 제외됨)",
                    code="no_shareable_photos",
                )
            raise PublicShareError("공유할 수 있는 온라인 사진이 없습니다.", code="no_shareable_photos")

        if len(photos) > self.MAX_ITEMS_V1:
            raise PublicShareError(
                f"한 번에 최대 {self.MAX_ITEMS_V1}장까지 공유할 수 있습니다. (현재 {len(photos)}장)",
                code="too_many_items",
            )

        # Pre-check local disk headroom (estimated staging × 1.5, minimum 64 MB)
        free_disk = shutil.disk_usage(self.staging_root).free
        needed_disk = max(64 * 1024 * 1024, int(sel["estimated_bytes"] * 1.5))
        if free_disk < needed_disk:
            raise PublicShareError(
                "로컬 임시 스테이징 디스크 공간이 부족합니다.",
                code="insufficient_local_disk",
                status_code=507,
            )

        job_id = secrets.token_hex(12)
        cancel_ev = threading.Event()
        with self._lock:
            self._cancel_events[job_id] = cancel_ev

        job_rec = {
            "job_id": job_id,
            "provider": publisher.provider_name,
            "share_id": None,
            "title": clean_title,
            "status": "queued",
            "phase": "preparing",
            "total_items": len(photos),
            "converted_items": 0,
            "uploaded_items": 0,
            "total_bytes": 0,
            "uploaded_bytes": 0,
            "skipped_videos": sel["skipped_videos"],
            "skipped_offline": sel["offline_count"] if skip_offline else 0,
            "error": None,
            "share_url": None,
            "expires_at": None,
            "pin_required": bool(clean_pin),
            "created_at": _utcnow_iso(),
        }
        self.store.upsert_job(job_rec)

        t = threading.Thread(
            target=self._run_job_thread,
            args=(
                job_id,
                publisher,
                photos,
                clean_title,
                ttl_hours,
                allow_download,
                show_captured_date,
                clean_pin,
                cancel_ev,
                job_rec,
            ),
            daemon=True,
            name=f"public-share-{job_id[:8]}",
        )
        t.start()
        return self.get_job(job_id) or job_rec

    def _run_job_thread(
        self,
        job_id: str,
        publisher: SharePublisher,
        photos: list[FrozenPhotoSource],
        title: str,
        ttl_hours: int,
        allow_download: bool,
        show_captured_date: bool,
        pin: str | None,
        cancel_ev: threading.Event,
        job: dict[str, Any],
    ) -> None:
        stage_dir = self.staging_root / job_id
        stage_dir.mkdir(parents=True, exist_ok=True)
        caffeinate_proc: subprocess.Popen[bytes] | None = None
        share_id: str | None = None
        published = False

        try:
            if sys.platform == "darwin" and shutil.which("caffeinate"):
                try:
                    caffeinate_proc = subprocess.Popen(
                        ["caffeinate", "-i", "-w", str(os.getpid())],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                except Exception:
                    caffeinate_proc = None

            # Phase 1: Convert ALL photos locally first (before opening any remote session)
            job["status"] = "converting"
            job["phase"] = "converting"
            self.store.upsert_job(job)

            media_files: list[tuple[str, Path, dict[str, Any]]] = []
            pack_thumbs: list[list[bytes]] = []

            for idx, src in enumerate(photos, start=1):
                if cancel_ev.is_set():
                    raise PublicShareError("사용자가 공유를 취소했습니다.", code="cancelled")

                # TOCTOU check: verify source file hasn't disappeared or mutated
                if not src.abs_path.is_file() or not is_path_within_root(src.abs_path, src.storage_root):
                    raise PublicShareError(
                        "공유 준비 중 원본 파일 접근이 끊겼습니다(DAS 연결 확인 필요).",
                        code="source_changed",
                    )
                st = src.abs_path.stat()
                if st.st_size != src.file_size or st.st_mtime_ns != src.mtime_ns:
                    raise PublicShareError(
                        "공유 준비 중 원본 파일이 변경되어 안전을 위해 게시를 중단했습니다.",
                        code="source_mutated",
                    )

                item_id = f"{idx:04d}"
                dest_jpg = stage_dir / f"{item_id}.jpg"
                w, h, jpg_size, thumb_webp = sanitize_photo_for_share(
                    src.abs_path, src.media_type, dest_jpg
                )

                pack_idx = (idx - 1) // THUMBS_PER_PACK
                if len(pack_thumbs) <= pack_idx:
                    pack_thumbs.append([])
                in_pack_idx = len(pack_thumbs[pack_idx])
                pack_thumbs[pack_idx].append(thumb_webp)

                manifest_item = {
                    "id": item_id,
                    "media_type": "photo",
                    "display_name": f"photo_{item_id}.jpg",
                    "width": w,
                    "height": h,
                    "captured_date": src.captured_date if show_captured_date else None,
                    "pack_id": f"pack_{pack_idx:03d}",
                    "pack_index": in_pack_idx,
                    "media_bytes": jpg_size,
                }
                media_files.append((item_id, dest_jpg, manifest_item))
                job["converted_items"] = idx
                self.store.upsert_job(job)

            # Build DFTP01 thumbnail packs
            pack_blobs: list[tuple[str, bytes]] = []
            for p_idx, thumbs in enumerate(pack_thumbs):
                pack_id = f"pack_{p_idx:03d}"
                pack_blobs.append((pack_id, build_dftp_pack(thumbs)))

            exact_total_bytes = sum(len(b) for _, b in pack_blobs) + sum(
                item["media_bytes"] for _, _, item in media_files
            )
            if exact_total_bytes > self.MAX_SHARE_BYTES_V1:
                raise PublicShareError(
                    f"변환된 전체 용량({exact_total_bytes / 1e6:.1f} MB)이 단일 공유 상한(500 MB)을 초과했습니다.",
                    code="share_bytes_exceeded",
                )

            if cancel_ev.is_set():
                raise PublicShareError("사용자가 공유를 취소했습니다.", code="cancelled")

            # Phase 2: Reserve exact quota in ShareCoordinatorDO
            job["status"] = "uploading"
            job["phase"] = "reserving"
            job["total_bytes"] = exact_total_bytes
            self.store.upsert_job(job)

            created = publisher.create_share(
                {
                    "title": title,
                    "ttl_hours": ttl_hours,
                    "allow_download": allow_download,
                    "show_captured_date": show_captured_date,
                    "pin": pin,
                    "declared_bytes": exact_total_bytes,
                    "item_count": len(media_files),
                }
            )
            share_id = str(created["share_id"])
            internal_id = str(created.get("internal_id") or "")
            share_url = str(created["share_url"])
            expires_at = str(created["expires_at"])

            # Journal remote share_id IMMEDIATELY for crash rollback safety
            job["share_id"] = share_id
            job["share_url"] = share_url
            job["expires_at"] = expires_at
            job["phase"] = "uploading"
            self.store.upsert_job(job)

            # Phase 3: Upload packs + sanitized JPEGs with bounded concurrency & retry
            upload_tasks: list[tuple[Literal["pack", "media"], str, bytes]] = []
            for pack_id, pbytes in pack_blobs:
                upload_tasks.append(("pack", pack_id, pbytes))
            for item_id, jpg_path, _ in media_files:
                upload_tasks.append(("media", item_id, jpg_path.read_bytes()))

            upload_lock = threading.Lock()
            uploaded_media_count = 0
            uploaded_bytes = 0

            def _upload_one(task: tuple[Literal["pack", "media"], str, bytes]) -> None:
                nonlocal uploaded_media_count, uploaded_bytes
                kind, obj_id, payload = task
                last_err: Exception | None = None
                for attempt in range(3):
                    if cancel_ev.is_set():
                        raise PublicShareError("사용자가 공유를 취소했습니다.", code="cancelled")
                    try:
                        publisher.upload_object(share_id, kind, obj_id, payload)  # type: ignore[arg-type]
                        with upload_lock:
                            uploaded_bytes += len(payload)
                            if kind == "media":
                                uploaded_media_count += 1
                            job["uploaded_bytes"] = uploaded_bytes
                            job["uploaded_items"] = uploaded_media_count
                            self.store.upsert_job(job)
                        return
                    except PublicShareError as exc:
                        if exc.status_code in (400, 401, 409, 413, 507):
                            raise
                        last_err = exc
                    except Exception as exc:
                        last_err = exc
                    time.sleep(0.6 * (2**attempt))
                raise last_err or PublicShareError("오브젝트 업로드 재시도 초과", code="upload_failed")

            with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
                futs = [pool.submit(_upload_one, t) for t in upload_tasks]
                for fut in concurrent.futures.as_completed(futs):
                    fut.result()

            if cancel_ev.is_set():
                raise PublicShareError("사용자가 공유를 취소했습니다.", code="cancelled")

            # Phase 4: Atomic finalize with UNKNOWN_COMMIT recovery
            job["status"] = "finalizing"
            job["phase"] = "finalizing"
            self.store.upsert_job(job)

            pack_ids = [p for p, _ in pack_blobs]
            items_payload = [m for _, _, m in media_files]
            try:
                fin = publisher.finalize_share(share_id, pack_ids, items_payload)
            except PublicShareError as exc:
                if exc.code == "worker_unreachable":
                    # Recover UNKNOWN_COMMIT by querying authoritative DO state
                    job["status"] = "unknown_commit"
                    self.store.upsert_job(job)
                    remote = publisher.get_share(share_id)
                    if remote and remote.get("status") == "active":
                        fin = remote
                    else:
                        raise
                else:
                    raise

            published = True
            committed_bytes = int(fin.get("committed_bytes") or exact_total_bytes)
            final_url = str(fin.get("share_url") or share_url)
            final_exp = str(fin.get("expires_at") or expires_at)

            self.store.upsert_history(
                {
                    "share_id": share_id,
                    "internal_id": internal_id or fin.get("internal_id"),
                    "provider": publisher.provider_name,
                    "title": title,
                    "share_url": final_url,
                    "status": "active",
                    "expires_at": final_exp,
                    "allow_download": allow_download,
                    "show_captured_date": show_captured_date,
                    "pin_required": bool(pin),
                    "pin_version": 1,
                    "pin_locked": False,
                    "item_count": len(media_files),
                    "committed_bytes": committed_bytes,
                }
            )
            self.store.add_audit(
                "share_created",
                share_id=share_id,
                detail=f"items={len(media_files)} bytes={committed_bytes} pin={bool(pin)}",
            )

            if pin:
                with self._lock:
                    self._ephemeral_pins[job_id] = (pin, time.monotonic() + 600.0)

            job["status"] = "done"
            job["phase"] = "done"
            job["share_url"] = final_url
            job["expires_at"] = final_exp
            job["uploaded_bytes"] = committed_bytes
            self.store.upsert_job(job)
        except Exception as exc:
            err_code = exc.code if isinstance(exc, PublicShareError) else "unexpected_error"
            is_cancel = cancel_ev.is_set() or err_code == "cancelled"
            job["status"] = "cancelled" if is_cancel else "failed"
            job["phase"] = job["status"]
            job["error"] = str(exc)
            self.store.upsert_job(job)
            if share_id and not published:
                try:
                    publisher.revoke_share(share_id)
                except Exception:
                    logger.warning("Failed to rollback incomplete remote share %s", share_id[:8])
            self.store.add_audit(
                "share_cancelled" if is_cancel else "share_failed",
                share_id=share_id,
                detail=str(exc)[:200],
            )
        finally:
            if caffeinate_proc is not None:
                try:
                    caffeinate_proc.terminate()
                except Exception:
                    pass
            shutil.rmtree(stage_dir, ignore_errors=True)
            with self._lock:
                self._cancel_events.pop(job_id, None)

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        job = self.store.get_job(job_id)
        if not job:
            return None
        with self._lock:
            entry = self._ephemeral_pins.get(job_id)
            if entry:
                pin_val, exp_ts = entry
                if time.monotonic() < exp_ts:
                    job["ephemeral_pin"] = pin_val
                else:
                    self._ephemeral_pins.pop(job_id, None)
        return job

    def ack_job_pin(self, job_id: str) -> None:
        with self._lock:
            self._ephemeral_pins.pop(job_id, None)

    def cancel_job(self, job_id: str) -> dict[str, Any]:
        with self._lock:
            ev = self._cancel_events.get(job_id)
            if ev is not None:
                ev.set()
        job = self.store.get_job(job_id)
        if not job:
            raise PublicShareError("작업을 찾을 수 없습니다.", code="job_not_found", status_code=404)
        return job

    def list_shares(self, *, sync_remote: bool = True) -> dict[str, Any]:
        cfg_status = self.get_config_status()
        remote_usage: dict[str, Any] | None = None
        sync_error: str | None = None

        if sync_remote and cfg_status["configured"]:
            try:
                pub = self._build_publisher()
                res = pub.list_shares()
                remote_usage = res.get("usage")
                remote_shares = res.get("shares") or []
                remote_ids = set()
                base_url = cfg_status["worker_url"].rstrip("/")
                for rs in remote_shares:
                    sid = str(rs["share_id"])
                    remote_ids.add(sid)
                    self.store.upsert_history(
                        {
                            "share_id": sid,
                            "internal_id": rs.get("internal_id"),
                            "provider": pub.provider_name,
                            "title": rs.get("title", "공유 사진첩"),
                            "share_url": f"{base_url}/s/{sid}",
                            "status": rs.get("status", "active"),
                            "expires_at": rs.get("expires_at", ""),
                            "allow_download": rs.get("allow_download", True),
                            "show_captured_date": rs.get("show_captured_date", False),
                            "pin_required": rs.get("pin_required", False),
                            "pin_version": rs.get("pin_version", 1),
                            "pin_locked": rs.get("pin_locked", False),
                            "item_count": rs.get("item_count", 0),
                            "committed_bytes": rs.get("committed_bytes") or rs.get("declared_bytes") or 0,
                            "created_at": rs.get("created_at") or _utcnow_iso(),
                        }
                    )
                # Reconcile ONLY shares belonging to this exact Worker origin, and confirm 404 individually
                # so shares on another origin or beyond LIMIT 100 are NEVER falsely marked deleted!
                origin_prefix = f"{base_url}/s/"
                for loc in self.store.list_history():
                    if (
                        loc["status"] in ("active", "revoke_pending")
                        and str(loc.get("share_url") or "").startswith(origin_prefix)
                        and loc["share_id"] not in remote_ids
                    ):
                        try:
                            remote_one = pub.get_share(loc["share_id"])
                            if remote_one is None:
                                self.store.update_history_status(loc["share_id"], "deleted")
                            elif remote_one.get("status"):
                                self.store.update_history_status(
                                    loc["share_id"], str(remote_one["status"])
                                )
                        except PublicShareError:
                            # Keep existing status if individual lookup failed
                            pass
            except PublicShareError as exc:
                sync_error = str(exc)

        return {
            "config": cfg_status,
            "usage": remote_usage,
            "sync_error": sync_error,
            "shares": self.store.list_history(),
            "audit": self.store.list_audit(30),
        }

    def reset_share_pin(self, share_id: str, pin: str | None) -> dict[str, Any]:
        if not SHARE_ID_RE.match(share_id):
            raise PublicShareError("유효하지 않은 공유 ID입니다.", code="invalid_share_id")
        clean_pin: str | None = None
        if pin is not None and pin.strip() != "":
            clean_pin = pin.strip()
            if not PIN_RE.match(clean_pin):
                raise PublicShareError("비밀번호(PIN)는 영문/숫자 6~16자여야 합니다.", code="invalid_pin")
        pub = self._build_publisher()
        res = pub.reset_pin(share_id, clean_pin)
        self.store.update_history_pin(
            share_id,
            bool(res.get("pin_required", bool(clean_pin))),
            int(res.get("pin_version", 1)),
        )
        self.store.add_audit(
            "pin_reset",
            share_id=share_id,
            detail=f"pin_required={bool(clean_pin)} pin_version={res.get('pin_version')}",
        )
        return res

    def revoke_share(self, share_id: str) -> dict[str, Any]:
        if not SHARE_ID_RE.match(share_id):
            raise PublicShareError("유효하지 않은 공유 ID입니다.", code="invalid_share_id")
        pub = self._build_publisher()
        try:
            res = pub.revoke_share(share_id)
        except PublicShareError as exc:
            # Confirm-before-Revoke: NEVER pretend a share is revoked if Worker couldn't be reached!
            self.store.update_history_status(share_id, "revoke_pending")
            self.store.add_audit("revoke_pending", share_id=share_id, detail=exc.code)
            if exc.code == "worker_quota_exhausted":
                raise PublicShareError(
                    "Cloudflare Workers 일일 요청 한도 초과(Error 1027)로 원격 폐기 API가 차단되었습니다. "
                    "Cloudflare 대시보드(R2 → dasfolio-shares) 또는 Wrangler CLI에서 해당 공유 오브젝트를 직접 삭제해 주세요.",
                    code="revoke_blocked_quota",
                    status_code=503,
                ) from exc
            raise

        final_status = str(res.get("status") or "revoked")
        self.store.update_history_status(share_id, final_status)
        self.store.add_audit("share_revoked", share_id=share_id, detail=f"status={final_status}")
        return {"ok": True, "share_id": share_id, "status": final_status}

    def recover_orphaned_jobs(self) -> int:
        """Startup crash recovery: roll back interrupted uploads and clean orphaned staging folders."""
        incomplete = self.store.list_incomplete_jobs()
        recovered = 0
        pub: SharePublisher | None = None
        if self.get_config_status()["configured"]:
            try:
                pub = self._build_publisher()
            except Exception:
                pub = None

        for job in incomplete:
            sid = job.get("share_id")
            if sid and pub is not None:
                try:
                    remote = pub.get_share(sid)
                    if remote and remote.get("status") == "active":
                        job["status"] = "done"
                        job["phase"] = "done"
                        self.store.upsert_job(job)
                        continue
                    pub.revoke_share(sid)
                except Exception:
                    pass
            job["status"] = "failed"
            job["phase"] = "recovered_after_crash"
            job["error"] = "앱 재시작으로 중단된 공유 작업을 정리했습니다."
            self.store.upsert_job(job)
            recovered += 1

        # Remove any leftover staging subdirectories (no jobs are active on fresh startup)
        if self.staging_root.is_dir():
            for child in self.staging_root.iterdir():
                if child.is_dir():
                    shutil.rmtree(child, ignore_errors=True)
        return recovered
