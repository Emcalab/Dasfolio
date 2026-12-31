"""Isolated Mac-local mobile security store: 3-factor out-of-band pairing, RBAC scopes, and device tokens.

Stored in `mobile-security.db` (separate from `dasfolio.db`, never backed up to DAS) so restoring an
older catalog backup can never resurrect a revoked mobile device token.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator

from .config import get_app_support_dir
from .media_utils import (
    PERSONAL_VAULT_MARKER,
    normalize_rel_path_folded,
)


ALL_SCOPES: tuple[str, ...] = (
    "library:read",
    "preview:read",
    "ai:search",
    "people:read",
    "people:review",
    "video:stream",
    "curate:write",
    "search:folders",
    "indexer:control",
    "audit:read",
    "original:read",
    "metadata:write",
    "upload:append",  # Reserved for future append-only mobile upload folder
)

PRESET_SCOPES: dict[str, tuple[str, ...]] = {
    "owner": (
        "library:read",
        "preview:read",
        "ai:search",
        "people:read",
        "people:review",
        "video:stream",
        "curate:write",
        "search:folders",
        "indexer:control",
        "audit:read",
        "upload:append",
    ),
    "friend_curate": (
        "library:read",
        "preview:read",
        "ai:search",
        "people:read",
        "video:stream",
        "curate:write",
    ),
    "friend_readonly": (
        "library:read",
        "preview:read",
        "ai:search",
        "people:read",
        "video:stream",
    ),
}

SECURITY_SCHEMA_SQL = """
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 10000;

CREATE TABLE IF NOT EXISTS installation_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS security_migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mobile_custom_roles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    base_preset TEXT NOT NULL DEFAULT 'friend_readonly',
    allow_backup INTEGER NOT NULL DEFAULT 1,
    backup_storage_id INTEGER,
    backup_volume_uuid TEXT,
    backup_volume_rel_path TEXT,
    backup_target_subdir TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mobile_excluded_owner_paths (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    volume_uuid TEXT NOT NULL DEFAULT '',
    volume_rel_path_nfc_folded TEXT NOT NULL,
    storage_id INTEGER,
    rel_path_nfc_folded TEXT NOT NULL,
    role_id TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(volume_uuid, volume_rel_path_nfc_folded)
);

CREATE INDEX IF NOT EXISTS idx_mobile_excl_vol ON mobile_excluded_owner_paths(volume_uuid);
CREATE INDEX IF NOT EXISTS idx_mobile_excl_storage ON mobile_excluded_owner_paths(storage_id);

CREATE TABLE IF NOT EXISTS mobile_devices (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    platform TEXT NOT NULL,
    app_version TEXT NOT NULL DEFAULT '',
    preset TEXT NOT NULL DEFAULT 'friend_readonly',
    role_id TEXT,
    created_at TEXT NOT NULL,
    last_seen_at TEXT,
    revoked_at TEXT,
    revoked_reason TEXT
);

CREATE TABLE IF NOT EXISTS mobile_device_scopes (
    device_id TEXT NOT NULL REFERENCES mobile_devices(id) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    PRIMARY KEY (device_id, scope)
);

CREATE TABLE IF NOT EXISTS mobile_tokens (
    token_id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL REFERENCES mobile_devices(id) ON DELETE CASCADE,
    secret_hmac TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_mobile_tokens_device ON mobile_tokens(device_id, revoked_at);

CREATE TABLE IF NOT EXISTS mobile_pairings (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL DEFAULT '',
    preset TEXT NOT NULL DEFAULT 'friend_readonly',
    role_id TEXT,
    scopes_json TEXT NOT NULL,
    secret_hmac TEXT NOT NULL,
    code_hmac TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    device_name TEXT,
    platform TEXT,
    app_version TEXT,
    sas_code TEXT,
    poll_secret_hmac TEXT,
    approved_device_id TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    consumed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_mobile_pairings_status ON mobile_pairings(status, expires_at);

CREATE TABLE IF NOT EXISTS mobile_security_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type TEXT NOT NULL,
    device_id TEXT,
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mobile_sec_events_ts ON mobile_security_events(created_at DESC);
"""


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _utcnow_iso() -> str:
    return _utcnow().isoformat()


def _parse_iso(ts: str | None) -> datetime | None:
    if not ts:
        return None
    try:
        dt = datetime.fromisoformat(ts)
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _hash_passphrase_scrypt(passphrase: str) -> str:
    """Memory-hard scrypt KDF (N=32768, r=8, p=1 -> 32 MiB RAM) for personal out-of-band passphrase."""
    salt = secrets.token_bytes(16)
    n, r, p = 2**15, 8, 1
    dk = hashlib.scrypt(
        passphrase.encode("utf-8"),
        salt=salt,
        n=n,
        r=r,
        p=p,
        maxmem=64 * 1024 * 1024,
        dklen=32,
    )
    return (
        f"scrypt${n}${r}${p}$"
        f"{base64.urlsafe_b64encode(salt).decode('ascii')}$"
        f"{base64.urlsafe_b64encode(dk).decode('ascii')}"
    )


def _verify_passphrase_scrypt(passphrase: str, encoded: str) -> bool:
    try:
        scheme, n_s, r_s, p_s, salt_b64, dk_b64 = encoded.split("$")
        if scheme != "scrypt":
            return False
        n, r, p = int(n_s), int(r_s), int(p_s)
        salt = base64.urlsafe_b64decode(salt_b64.encode("ascii"))
        expected = base64.urlsafe_b64decode(dk_b64.encode("ascii"))
        actual = hashlib.scrypt(
            passphrase.encode("utf-8"),
            salt=salt,
            n=n,
            r=r,
            p=p,
            maxmem=64 * 1024 * 1024,
            dklen=len(expected),
        )
        return hmac.compare_digest(actual, expected)
    except Exception:
        return False


def _format_human_code() -> str:
    """Generate an easy-to-dictate 8-character pairing code (excludes ambiguous 0/O/1/I)."""
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    chars = "".join(secrets.choice(alphabet) for _ in range(8))
    return f"{chars[:4]}-{chars[4:]}"


def _format_sas_code() -> str:
    """Generate a 6-digit Short Authentication String (SAS) for phone verification."""
    num = secrets.randbelow(1_000_000)
    s = f"{num:06d}"
    return f"{s[:3]}-{s[3:]}"


def _normalize_code(raw: str) -> str:
    return "".join(ch for ch in (raw or "").upper() if ch.isalnum())


def _load_or_create_hmac_key(support_dir: Path) -> bytes:
    """Load/create 256-bit HMAC master key using macOS Keychain when available, else 0600 key file."""
    use_keychain = (
        sys.platform == "darwin"
        and not os.environ.get("DASFOLIO_CONFIG_DIR")
        and os.environ.get("DASFOLIO_DISABLE_KEYCHAIN") != "1"
    )
    service_name = "com.dasfolio.mobile.hmac"
    account_name = "dasfolio-mobile-master"

    if use_keychain:
        try:
            proc = subprocess.run(
                [
                    "/usr/bin/security",
                    "find-generic-password",
                    "-s",
                    service_name,
                    "-a",
                    account_name,
                    "-w",
                ],
                capture_output=True,
                text=True,
                timeout=3,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                return bytes.fromhex(proc.stdout.strip())
            new_key = secrets.token_bytes(32)
            add_proc = subprocess.run(
                [
                    "/usr/bin/security",
                    "add-generic-password",
                    "-U",
                    "-s",
                    service_name,
                    "-a",
                    account_name,
                    "-w",
                    new_key.hex(),
                ],
                capture_output=True,
                text=True,
                timeout=3,
                check=False,
            )
            if add_proc.returncode == 0:
                return new_key
        except Exception:
            pass

    key_file = support_dir / "mobile-hmac.key"
    if key_file.exists():
        raw = key_file.read_text(encoding="utf-8").strip()
        try:
            return bytes.fromhex(raw)
        except ValueError:
            pass
    new_key = secrets.token_bytes(32)
    fd = os.open(str(key_file), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, new_key.hex().encode("ascii"))
    finally:
        os.close(fd)
    try:
        os.chmod(key_file, 0o600)
    except OSError:
        pass
    return new_key


def _validate_backup_subdir(raw: str | None) -> str:
    """Validate and normalize a relative backup subfolder path (reject traversal / absolute / empty)."""
    cleaned = (raw or "").strip().replace("\\", "/").strip("/")
    if not cleaned:
        raise ValueError("백업 대상 폴더 경로를 입력해 주세요.")
    if "\x00" in cleaned or cleaned.startswith("/") or ":" in cleaned.split("/")[0]:
        raise ValueError("유효하지 않은 백업 폴더 경로입니다.")
    parts = [p for p in cleaned.split("/") if p]
    if not parts or any(p in (".", "..") for p in parts):
        raise ValueError("상위 경로(..) 또는 특수 경로는 사용할 수 없습니다.")
    return "/".join(parts)


def _paths_overlap_folded(a: str, b: str) -> bool:
    if not a or not b:
        return False
    return a == b or a.startswith(b + "/") or b.startswith(a + "/")


def write_personal_vault_marker(folder_abs_path: Path, role_id: str, role_name: str = "") -> Path:
    """Create the personal vault directory (if needed) and write the immutable .dasfolio_personal_vault marker.

    Refuses to overwrite an existing marker belonging to a different role_id to prevent vault hijacking.
    """
    folder = Path(folder_abs_path)
    folder.mkdir(parents=True, exist_ok=True)
    marker = folder / PERSONAL_VAULT_MARKER
    if marker.exists():
        try:
            existing = json.loads(marker.read_text(encoding="utf-8"))
            existing_rid = existing.get("role_id") if isinstance(existing, dict) else None
            if existing_rid and existing_rid != role_id:
                raise ValueError("이 폴더는 이미 다른 개인 권한의 보관함으로 사용 중입니다.")
            return marker
        except ValueError:
            raise
        except Exception:
            raise ValueError("이 폴더에 손상된 개인 보관함 마커가 있어 사용할 수 없습니다.")
    payload = {
        "marker_version": 1,
        "role_id": role_id,
        "role_name": (role_name or "")[:60],
        "created_at": _utcnow_iso(),
    }
    fd = os.open(str(marker), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        os.write(fd, json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8"))
    finally:
        os.close(fd)
    return marker


@dataclass(frozen=True)
class AuthenticatedDevice:
    device_id: str
    display_name: str
    platform: str
    preset: str
    scopes: frozenset[str]
    token_id: str
    expires_at: str
    server_id: str
    catalog_epoch: int
    role_id: str | None = None
    role_name: str | None = None
    workspace_id: str = "owner"
    pinned_backup_storage_id: int | None = None
    pinned_backup_subdir: str | None = None
    pinned_backup_volume_uuid: str | None = None
    real_preset: str = ""
    debug_impersonating: bool = False

    def __post_init__(self) -> None:
        if not self.real_preset:
            object.__setattr__(self, "real_preset", self.preset)


class AuthError(Exception):
    def __init__(self, code: str, message: str, status_code: int = 401) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


class MobileSecurityStore:
    """Thread-safe SQLite store for Mac-local mobile authentication, 3-factor pairing, and RBAC."""

    TOKEN_PREFIX = "dfm1"
    TOKEN_TTL_DAYS = 180
    LAST_SEEN_WRITE_INTERVAL_SEC = 60.0
    DEVICE_NAME_CACHE_TTL_SEC = 30.0

    def __init__(self, support_dir: Path | str | None = None) -> None:
        self._support_dir = (
            Path(support_dir).expanduser().resolve() if support_dir else get_app_support_dir()
        )
        self._support_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self._support_dir / "mobile-security.db"
        self._hmac_key = _load_or_create_hmac_key(self._support_dir)
        self._write_lock = threading.RLock()
        self._last_seen_lock = threading.Lock()
        self._token_last_write: dict[str, float] = {}
        self._device_last_write: dict[str, float] = {}
        self._device_name_cache: dict[str, str] = {}
        self._device_name_cache_ts: float | None = None
        # Ephemeral in-memory single-read token handoff after Mac approval (never written plaintext to DB)
        self._approved_handoff: dict[str, tuple[dict[str, Any], float]] = {}
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=10.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON;")
        conn.execute("PRAGMA busy_timeout = 10000;")
        return conn

    def _init_db(self) -> None:
        with self._write_lock:
            conn = self._connect()
            try:
                conn.executescript(SECURITY_SCHEMA_SQL)
                now = _utcnow_iso()
                conn.execute(
                    "INSERT OR IGNORE INTO installation_meta (key, value, updated_at) VALUES ('server_id', ?, ?)",
                    (str(uuid.uuid4()), now),
                )
                conn.execute(
                    "INSERT OR IGNORE INTO installation_meta (key, value, updated_at) VALUES ('catalog_epoch', '1', ?)",
                    (now,),
                )
                conn.commit()
                # Idempotent column migrations for existing mobile-security.db files
                dev_cols = {
                    r["name"] for r in conn.execute("PRAGMA table_info(mobile_devices)").fetchall()
                }
                if "role_id" not in dev_cols:
                    conn.execute("ALTER TABLE mobile_devices ADD COLUMN role_id TEXT")
                pair_cols = {
                    r["name"] for r in conn.execute("PRAGMA table_info(mobile_pairings)").fetchall()
                }
                if "role_id" not in pair_cols:
                    conn.execute("ALTER TABLE mobile_pairings ADD COLUMN role_id TEXT")
                conn.commit()
                # One-time migration: grant upload:append to pre-existing active owner devices without
                # ever resurrecting scopes explicitly revoked after this migration ran.
                conn.execute("BEGIN IMMEDIATE")
                migrated = conn.execute(
                    "SELECT 1 FROM security_migrations WHERE name = 'backfill_owner_upload_append_v1'"
                ).fetchone()
                if not migrated:
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO mobile_device_scopes (device_id, scope)
                        SELECT id, 'upload:append'
                        FROM mobile_devices
                        WHERE preset = 'owner' AND revoked_at IS NULL
                        """
                    )
                    conn.execute(
                        "INSERT INTO security_migrations (name, applied_at) VALUES ('backfill_owner_upload_append_v1', ?)",
                        (now,),
                    )
                conn.commit()
            finally:
                conn.close()
        try:
            os.chmod(self.db_path, 0o600)
        except OSError:
            pass

    @contextmanager
    def _read(self) -> Iterator[sqlite3.Connection]:
        conn = self._connect()
        try:
            yield conn
        finally:
            conn.close()

    @contextmanager
    def _write(self) -> Iterator[sqlite3.Connection]:
        with self._write_lock:
            conn = self._connect()
            try:
                yield conn
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            finally:
                conn.close()

    def _mac(self, value: str) -> str:
        return hmac.new(self._hmac_key, value.encode("utf-8"), hashlib.sha256).hexdigest()

    def _prune_handoff(self) -> None:
        now_ts = _utcnow().timestamp()
        expired = [k for k, (_, exp) in self._approved_handoff.items() if exp <= now_ts]
        for k in expired:
            self._approved_handoff.pop(k, None)

    def _log_event(
        self, conn: sqlite3.Connection, event_type: str, device_id: str | None = None, detail: str = ""
    ) -> None:
        now = _utcnow_iso()
        conn.execute(
            "INSERT INTO mobile_security_events (event_type, device_id, detail, created_at) VALUES (?, ?, ?, ?)",
            (event_type, device_id, detail[:200], now),
        )
        cutoff = (_utcnow() - timedelta(days=30)).isoformat()
        conn.execute("DELETE FROM mobile_security_events WHERE created_at < ?", (cutoff,))

    # -------------------- META & PASSPHRASE --------------------
    def get_server_meta(self) -> dict[str, Any]:
        with self._read() as conn:
            rows = {
                r["key"]: r["value"]
                for r in conn.execute("SELECT key, value FROM installation_meta").fetchall()
            }
        return {
            "server_id": rows.get("server_id", ""),
            "catalog_epoch": int(rows.get("catalog_epoch", "1")),
            "passphrase_configured": bool(rows.get("passphrase_hash")),
            "passphrase_hint": rows.get("passphrase_hint", ""),
        }

    def bump_catalog_epoch(self) -> int:
        with self._write() as conn:
            row = conn.execute(
                "SELECT value FROM installation_meta WHERE key = 'catalog_epoch'"
            ).fetchone()
            next_epoch = int(row["value"]) + 1 if row else 2
            conn.execute(
                "INSERT OR REPLACE INTO installation_meta (key, value, updated_at) VALUES ('catalog_epoch', ?, ?)",
                (str(next_epoch), _utcnow_iso()),
            )
            self._log_event(conn, "catalog_epoch_bumped", detail=f"epoch={next_epoch}")
            return next_epoch

    def set_personal_passphrase(self, passphrase: str, hint: str = "") -> None:
        clean = (passphrase or "").strip()
        if len(clean) < 4:
            raise ValueError("개인 비밀 암호문은 최소 4자 이상이어야 합니다.")
        encoded = _hash_passphrase_scrypt(clean)
        now = _utcnow_iso()
        with self._write() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO installation_meta (key, value, updated_at) VALUES ('passphrase_hash', ?, ?)",
                (encoded, now),
            )
            conn.execute(
                "INSERT OR REPLACE INTO installation_meta (key, value, updated_at) VALUES ('passphrase_hint', ?, ?)",
                ((hint or "").strip()[:120], now),
            )
            self._log_event(conn, "passphrase_updated")

    def verify_personal_passphrase(self, passphrase: str) -> bool:
        with self._read() as conn:
            row = conn.execute(
                "SELECT value FROM installation_meta WHERE key = 'passphrase_hash'"
            ).fetchone()
        if not row or not row["value"]:
            return False
        return _verify_passphrase_scrypt((passphrase or "").strip(), row["value"])

    # -------------------- CUSTOM BACKUP ROLES & EXCLUSIONS --------------------
    def _serialize_role_row(self, row: sqlite3.Row, device_count: int = 0) -> dict[str, Any]:
        return {
            "id": row["id"],
            "name": row["name"],
            "base_preset": row["base_preset"],
            "allow_backup": bool(row["allow_backup"]),
            "backup_storage_id": row["backup_storage_id"],
            "backup_volume_uuid": row["backup_volume_uuid"],
            "backup_volume_rel_path": row["backup_volume_rel_path"],
            "backup_target_subdir": row["backup_target_subdir"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "device_count": device_count,
        }

    def list_custom_roles(self) -> list[dict[str, Any]]:
        with self._read() as conn:
            rows = conn.execute(
                "SELECT * FROM mobile_custom_roles ORDER BY created_at ASC, name ASC"
            ).fetchall()
            counts = {
                r["role_id"]: int(r["cnt"])
                for r in conn.execute(
                    "SELECT role_id, COUNT(*) AS cnt FROM mobile_devices WHERE role_id IS NOT NULL AND revoked_at IS NULL GROUP BY role_id"
                ).fetchall()
            }
        return [self._serialize_role_row(r, counts.get(r["id"], 0)) for r in rows]

    def get_custom_role(self, role_id: str) -> dict[str, Any] | None:
        if not role_id:
            return None
        with self._read() as conn:
            row = conn.execute(
                "SELECT * FROM mobile_custom_roles WHERE id = ?", (role_id.strip(),)
            ).fetchone()
            if not row:
                return None
            cnt_row = conn.execute(
                "SELECT COUNT(*) AS cnt FROM mobile_devices WHERE role_id = ? AND revoked_at IS NULL",
                (row["id"],),
            ).fetchone()
            return self._serialize_role_row(row, int(cnt_row["cnt"]) if cnt_row else 0)

    def _check_role_folder_conflicts(
        self,
        conn: sqlite3.Connection,
        *,
        exclude_role_id: str | None,
        backup_storage_id: int | None,
        backup_volume_uuid: str | None,
        rel_folded: str,
        vol_rel_folded: str,
    ) -> None:
        rows = conn.execute("SELECT * FROM mobile_custom_roles").fetchall()
        for other in rows:
            if exclude_role_id and other["id"] == exclude_role_id:
                continue
            if not other["allow_backup"] or not other["backup_target_subdir"]:
                continue
            same_vol = bool(
                backup_volume_uuid
                and other["backup_volume_uuid"]
                and backup_volume_uuid == other["backup_volume_uuid"]
            )
            same_storage = (
                backup_storage_id is not None
                and other["backup_storage_id"] is not None
                and int(backup_storage_id) == int(other["backup_storage_id"])
            )
            if not (same_vol or same_storage):
                continue
            other_rel = normalize_rel_path_folded(other["backup_target_subdir"])
            other_vol_rel = normalize_rel_path_folded(
                other["backup_volume_rel_path"] or other["backup_target_subdir"]
            )
            if (same_storage and _paths_overlap_folded(rel_folded, other_rel)) or (
                same_vol and _paths_overlap_folded(vol_rel_folded, other_vol_rel)
            ):
                raise ValueError(
                    f"백업 폴더가 기존 권한 '{other['name']}'의 폴더({other['backup_target_subdir']})와 겹칩니다."
                )

    def create_custom_role(
        self,
        *,
        name: str,
        base_preset: str = "friend_readonly",
        allow_backup: bool = True,
        backup_storage_id: int | None = None,
        backup_volume_uuid: str | None = None,
        backup_volume_rel_path: str | None = None,
        backup_target_subdir: str | None = None,
        existing_owner_paths_check: Any | None = None,
        target_abs_path: Path | None = None,
    ) -> dict[str, Any]:
        clean_name = (name or "").strip()
        if not clean_name or len(clean_name) > 60:
            raise ValueError("권한 이름은 1~60자 사이로 입력해 주세요.")
        if base_preset not in ("friend_readonly", "friend_curate"):
            raise ValueError(f"커스텀 권한의 기본 프리셋으로 사용할 수 없습니다: {base_preset}")

        clean_subdir: str | None = None
        clean_vol_rel: str | None = None
        clean_vol_uuid = (backup_volume_uuid or "").strip() or None
        rel_folded = ""
        vol_rel_folded = ""
        if allow_backup:
            if backup_storage_id is None:
                raise ValueError("개인 백업을 허용하려면 대상 외장하드(저장소)를 지정해야 합니다.")
            clean_subdir = _validate_backup_subdir(backup_target_subdir)
            clean_vol_rel = (
                _validate_backup_subdir(backup_volume_rel_path)
                if backup_volume_rel_path
                else clean_subdir
            )
            rel_folded = normalize_rel_path_folded(clean_subdir)
            vol_rel_folded = normalize_rel_path_folded(clean_vol_rel)
        else:
            backup_storage_id = None
            clean_vol_uuid = None

        role_id = str(uuid.uuid4())
        now_iso = _utcnow_iso()

        with self._write() as conn:
            dup = conn.execute(
                "SELECT id FROM mobile_custom_roles WHERE lower(name) = lower(?)", (clean_name,)
            ).fetchone()
            if dup:
                raise ValueError(f"이미 같은 이름의 권한이 존재합니다: {clean_name}")

            if allow_backup:
                self._check_role_folder_conflicts(
                    conn,
                    exclude_role_id=None,
                    backup_storage_id=backup_storage_id,
                    backup_volume_uuid=clean_vol_uuid,
                    rel_folded=rel_folded,
                    vol_rel_folded=vol_rel_folded,
                )
                if existing_owner_paths_check is not None and existing_owner_paths_check():
                    raise ValueError(
                        "이미 소유자 사진이 인덱싱된 폴더는 개인 백업 폴더로 지정할 수 없습니다. 빈 폴더나 새 하위 폴더를 지정해 주세요."
                    )
                if target_abs_path is not None:
                    write_personal_vault_marker(target_abs_path, role_id, clean_name)

            conn.execute(
                """
                INSERT INTO mobile_custom_roles (
                    id, name, base_preset, allow_backup, backup_storage_id,
                    backup_volume_uuid, backup_volume_rel_path, backup_target_subdir,
                    created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    role_id,
                    clean_name,
                    base_preset,
                    1 if allow_backup else 0,
                    backup_storage_id,
                    clean_vol_uuid,
                    clean_vol_rel,
                    clean_subdir,
                    now_iso,
                    now_iso,
                ),
            )
            if allow_backup:
                conn.execute(
                    """
                    INSERT OR IGNORE INTO mobile_excluded_owner_paths (
                        volume_uuid, volume_rel_path_nfc_folded, storage_id,
                        rel_path_nfc_folded, role_id, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (
                        clean_vol_uuid or "",
                        vol_rel_folded,
                        backup_storage_id,
                        rel_folded,
                        role_id,
                        now_iso,
                    ),
                )
            self._log_event(
                conn,
                "custom_role_created",
                detail=f"role={clean_name}, preset={base_preset}, backup={allow_backup}",
            )
            row = conn.execute(
                "SELECT * FROM mobile_custom_roles WHERE id = ?", (role_id,)
            ).fetchone()
            return self._serialize_role_row(row, 0)

    def update_custom_role(
        self,
        role_id: str,
        *,
        name: str | None = None,
        base_preset: str | None = None,
        allow_backup: bool | None = None,
        backup_storage_id: int | None = None,
        backup_volume_uuid: str | None = None,
        backup_volume_rel_path: str | None = None,
        backup_target_subdir: str | None = None,
        existing_owner_paths_check: Any | None = None,
        target_abs_path: Path | None = None,
    ) -> dict[str, Any]:
        now_iso = _utcnow_iso()
        with self._write() as conn:
            row = conn.execute(
                "SELECT * FROM mobile_custom_roles WHERE id = ?", (role_id.strip(),)
            ).fetchone()
            if not row:
                raise ValueError("수정할 커스텀 권한을 찾을 수 없습니다.")

            next_name = (name if name is not None else row["name"]).strip()
            if not next_name or len(next_name) > 60:
                raise ValueError("권한 이름은 1~60자 사이로 입력해 주세요.")
            dup = conn.execute(
                "SELECT id FROM mobile_custom_roles WHERE lower(name) = lower(?) AND id != ?",
                (next_name, row["id"]),
            ).fetchone()
            if dup:
                raise ValueError(f"이미 같은 이름의 권한이 존재합니다: {next_name}")

            next_preset = base_preset if base_preset is not None else row["base_preset"]
            if next_preset not in ("friend_readonly", "friend_curate"):
                raise ValueError(f"커스텀 권한의 기본 프리셋으로 사용할 수 없습니다: {next_preset}")

            next_allow = bool(row["allow_backup"]) if allow_backup is None else bool(allow_backup)
            next_storage_id = (
                backup_storage_id if backup_storage_id is not None else row["backup_storage_id"]
            )
            next_vol_uuid = (
                (backup_volume_uuid or "").strip() or None
                if backup_volume_uuid is not None
                else row["backup_volume_uuid"]
            )
            next_subdir_raw = (
                backup_target_subdir
                if backup_target_subdir is not None
                else row["backup_target_subdir"]
            )
            next_vol_rel_raw = (
                backup_volume_rel_path
                if backup_volume_rel_path is not None
                else (
                    backup_target_subdir
                    if backup_target_subdir is not None
                    else row["backup_volume_rel_path"]
                )
            )

            next_subdir: str | None = None
            next_vol_rel: str | None = None
            rel_folded = ""
            vol_rel_folded = ""
            folder_changed = False
            if next_allow:
                if next_storage_id is None:
                    raise ValueError("개인 백업을 허용하려면 대상 외장하드(저장소)를 지정해야 합니다.")
                next_subdir = _validate_backup_subdir(next_subdir_raw)
                next_vol_rel = (
                    _validate_backup_subdir(next_vol_rel_raw) if next_vol_rel_raw else next_subdir
                )
                rel_folded = normalize_rel_path_folded(next_subdir)
                vol_rel_folded = normalize_rel_path_folded(next_vol_rel)
                old_rel_folded = normalize_rel_path_folded(row["backup_target_subdir"] or "")
                folder_changed = (
                    next_storage_id != row["backup_storage_id"]
                    or rel_folded != old_rel_folded
                    or not bool(row["allow_backup"])
                )
                self._check_role_folder_conflicts(
                    conn,
                    exclude_role_id=row["id"],
                    backup_storage_id=next_storage_id,
                    backup_volume_uuid=next_vol_uuid,
                    rel_folded=rel_folded,
                    vol_rel_folded=vol_rel_folded,
                )
                if folder_changed:
                    if existing_owner_paths_check is not None and existing_owner_paths_check():
                        raise ValueError(
                            "이미 소유자 사진이 인덱싱된 폴더는 개인 백업 폴더로 지정할 수 없습니다."
                        )
                    if target_abs_path is not None:
                        write_personal_vault_marker(target_abs_path, row["id"], next_name)
            else:
                next_storage_id = None
                next_vol_uuid = None

            conn.execute(
                """
                UPDATE mobile_custom_roles
                SET name = ?, base_preset = ?, allow_backup = ?, backup_storage_id = ?,
                    backup_volume_uuid = ?, backup_volume_rel_path = ?, backup_target_subdir = ?,
                    updated_at = ?
                WHERE id = ?
                """,
                (
                    next_name,
                    next_preset,
                    1 if next_allow else 0,
                    next_storage_id,
                    next_vol_uuid,
                    next_vol_rel,
                    next_subdir,
                    now_iso,
                    row["id"],
                ),
            )
            if next_allow:
                # Always append new excluded path; never delete prior exclusions so owner never re-ingests old vault files.
                conn.execute(
                    """
                    INSERT OR IGNORE INTO mobile_excluded_owner_paths (
                        volume_uuid, volume_rel_path_nfc_folded, storage_id,
                        rel_path_nfc_folded, role_id, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (
                        next_vol_uuid or "",
                        vol_rel_folded,
                        next_storage_id,
                        rel_folded,
                        row["id"],
                        now_iso,
                    ),
                )

            # Sync bound active devices' preset & scopes
            bound_devices = [
                r["id"]
                for r in conn.execute(
                    "SELECT id FROM mobile_devices WHERE role_id = ? AND revoked_at IS NULL",
                    (row["id"],),
                ).fetchall()
            ]
            next_scopes = self.resolve_scopes(
                next_preset, role_id=row["id"], allow_backup=next_allow
            )
            for dev_id in bound_devices:
                conn.execute(
                    "UPDATE mobile_devices SET preset = ? WHERE id = ?",
                    (next_preset, dev_id),
                )
                conn.execute("DELETE FROM mobile_device_scopes WHERE device_id = ?", (dev_id,))
                for sc in next_scopes:
                    conn.execute(
                        "INSERT INTO mobile_device_scopes (device_id, scope) VALUES (?, ?)",
                        (dev_id, sc),
                    )

            self._log_event(
                conn,
                "custom_role_updated",
                detail=f"role={next_name}, preset={next_preset}, backup={next_allow}, devices={len(bound_devices)}",
            )
            updated = conn.execute(
                "SELECT * FROM mobile_custom_roles WHERE id = ?", (row["id"],)
            ).fetchone()
            result = self._serialize_role_row(updated, len(bound_devices))
            result["affected_device_ids"] = bound_devices
            return result

    def delete_custom_role(self, role_id: str) -> dict[str, Any]:
        """Delete a custom role, downgrade bound devices to friend_readonly, and keep owner path exclusions forever."""
        with self._write() as conn:
            row = conn.execute(
                "SELECT * FROM mobile_custom_roles WHERE id = ?", (role_id.strip(),)
            ).fetchone()
            if not row:
                raise ValueError("삭제할 커스텀 권한을 찾을 수 없습니다.")

            bound_devices = [
                r["id"]
                for r in conn.execute(
                    "SELECT id FROM mobile_devices WHERE role_id = ? AND revoked_at IS NULL",
                    (row["id"],),
                ).fetchall()
            ]
            readonly_scopes = sorted(PRESET_SCOPES["friend_readonly"])
            for dev_id in bound_devices:
                conn.execute(
                    "UPDATE mobile_devices SET role_id = NULL, preset = 'friend_readonly' WHERE id = ?",
                    (dev_id,),
                )
                conn.execute("DELETE FROM mobile_device_scopes WHERE device_id = ?", (dev_id,))
                for sc in readonly_scopes:
                    conn.execute(
                        "INSERT INTO mobile_device_scopes (device_id, scope) VALUES (?, ?)",
                        (dev_id, sc),
                    )

            # Detach open/pending pairings referencing this role
            conn.execute(
                "UPDATE mobile_pairings SET status = 'rejected', role_id = NULL WHERE role_id = ? AND status IN ('open', 'pending_approval')",
                (row["id"],),
            )
            # Keep mobile_excluded_owner_paths intact so owner indexer/audit never absorbs old personal files!
            conn.execute("DELETE FROM mobile_custom_roles WHERE id = ?", (row["id"],))
            self._log_event(
                conn,
                "custom_role_deleted",
                detail=f"role={row['name']}, downgraded_devices={len(bound_devices)}",
            )
        return {
            "ok": True,
            "role_id": row["id"],
            "name": row["name"],
            "affected_device_ids": bound_devices,
        }

    def get_excluded_owner_paths(
        self, storage_id: int | None = None, volume_uuid: str | None = None
    ) -> tuple[str, ...]:
        """Return NFC-folded relative path prefixes excluded from owner indexing/audit for this storage/volume."""
        prefixes: set[str] = set()
        clean_vol = (volume_uuid or "").strip()
        with self._read() as conn:
            if clean_vol:
                for r in conn.execute(
                    "SELECT volume_rel_path_nfc_folded, rel_path_nfc_folded FROM mobile_excluded_owner_paths WHERE volume_uuid = ?",
                    (clean_vol,),
                ).fetchall():
                    if r["volume_rel_path_nfc_folded"]:
                        prefixes.add(r["volume_rel_path_nfc_folded"])
                    if r["rel_path_nfc_folded"]:
                        prefixes.add(r["rel_path_nfc_folded"])
            if storage_id is not None:
                for r in conn.execute(
                    "SELECT rel_path_nfc_folded, volume_rel_path_nfc_folded FROM mobile_excluded_owner_paths WHERE storage_id = ?",
                    (int(storage_id),),
                ).fetchall():
                    if r["rel_path_nfc_folded"]:
                        prefixes.add(r["rel_path_nfc_folded"])
                    if r["volume_rel_path_nfc_folded"]:
                        prefixes.add(r["volume_rel_path_nfc_folded"])
        return tuple(sorted(prefixes))

    def list_debug_role_options(self) -> list[dict[str, Any]]:
        """List roles available for owner-only Read-Only Debug Role Preview."""
        options: list[dict[str, Any]] = [
            {
                "debug_role": "preset:friend_readonly",
                "label": "공유 전용 (읽기)",
                "kind": "preset",
                "base_preset": "friend_readonly",
                "allow_backup": False,
                "role_id": None,
                "backup_target_subdir": None,
            },
            {
                "debug_role": "preset:friend_curate",
                "label": "가족/편집",
                "kind": "preset",
                "base_preset": "friend_curate",
                "allow_backup": False,
                "role_id": None,
                "backup_target_subdir": None,
            },
        ]
        for role in self.list_custom_roles():
            options.append(
                {
                    "debug_role": f"role:{role['id']}",
                    "label": role["name"],
                    "kind": "custom_role",
                    "base_preset": role["base_preset"],
                    "allow_backup": role["allow_backup"],
                    "role_id": role["id"],
                    "backup_storage_id": role["backup_storage_id"],
                    "backup_target_subdir": role["backup_target_subdir"],
                }
            )
        return options

    def apply_debug_role_override(
        self, device: AuthenticatedDevice, debug_role: str | None
    ) -> AuthenticatedDevice:
        """Apply owner-only Read-Only Debug Role Preview from X-Dasfolio-Debug-Role header.

        Non-owner tokens ALWAYS ignore this header and return `device` unchanged.
        """
        raw = (debug_role or "").strip()
        if not raw or device.real_preset != "owner":
            return device

        if raw in ("preset:friend_readonly", "friend_readonly"):
            return AuthenticatedDevice(
                device_id=device.device_id,
                display_name=device.display_name,
                platform=device.platform,
                preset="friend_readonly",
                scopes=frozenset(PRESET_SCOPES["friend_readonly"]),
                token_id=device.token_id,
                expires_at=device.expires_at,
                server_id=device.server_id,
                catalog_epoch=device.catalog_epoch,
                role_id=None,
                role_name="공유 전용 (읽기)",
                workspace_id="owner",
                pinned_backup_storage_id=None,
                pinned_backup_subdir=None,
                pinned_backup_volume_uuid=None,
                real_preset="owner",
                debug_impersonating=True,
            )
        if raw in ("preset:friend_curate", "friend_curate"):
            return AuthenticatedDevice(
                device_id=device.device_id,
                display_name=device.display_name,
                platform=device.platform,
                preset="friend_curate",
                scopes=frozenset(PRESET_SCOPES["friend_curate"]),
                token_id=device.token_id,
                expires_at=device.expires_at,
                server_id=device.server_id,
                catalog_epoch=device.catalog_epoch,
                role_id=None,
                role_name="가족/편집",
                workspace_id="owner",
                pinned_backup_storage_id=None,
                pinned_backup_subdir=None,
                pinned_backup_volume_uuid=None,
                real_preset="owner",
                debug_impersonating=True,
            )

        target_role_id = raw[5:] if raw.startswith("role:") else raw
        role = self.get_custom_role(target_role_id)
        if not role:
            raise AuthError(
                "DEBUG_ROLE_NOT_FOUND",
                "디버그 미리보기 대상 권한을 찾을 수 없습니다.",
                404,
            )
        eff_scopes = frozenset(
            self.resolve_scopes(
                role["base_preset"],
                role_id=role["id"],
                allow_backup=bool(role["allow_backup"]),
            )
        )
        return AuthenticatedDevice(
            device_id=device.device_id,
            display_name=device.display_name,
            platform=device.platform,
            preset=role["base_preset"],
            scopes=eff_scopes,
            token_id=device.token_id,
            expires_at=device.expires_at,
            server_id=device.server_id,
            catalog_epoch=device.catalog_epoch,
            role_id=role["id"],
            role_name=role["name"],
            workspace_id=role["id"],
            pinned_backup_storage_id=role["backup_storage_id"] if role["allow_backup"] else None,
            pinned_backup_subdir=role["backup_target_subdir"] if role["allow_backup"] else None,
            pinned_backup_volume_uuid=role["backup_volume_uuid"] if role["allow_backup"] else None,
            real_preset="owner",
            debug_impersonating=True,
        )

    # -------------------- 3-FACTOR PAIRING FLOW --------------------
    def resolve_scopes(
        self,
        preset: str,
        extra_scopes: list[str] | None = None,
        *,
        role_id: str | None = None,
        allow_backup: bool = False,
    ) -> list[str]:
        if preset not in PRESET_SCOPES:
            raise ValueError(f"지원하지 않는 권한 프리셋입니다: {preset}")
        allowed = set(ALL_SCOPES)
        scopes = set(PRESET_SCOPES[preset])
        if role_id is not None and allow_backup:
            scopes.add("upload:append")
        for sc in extra_scopes or []:
            if sc not in allowed:
                continue
            if sc == "metadata:write" and preset != "owner":
                continue
            if sc == "upload:append" and preset != "owner" and not (role_id is not None and allow_backup):
                continue
            scopes.add(sc)
        return sorted(scopes)

    def create_pairing(
        self,
        *,
        preset: str = "friend_readonly",
        extra_scopes: list[str] | None = None,
        label: str = "",
        ttl_seconds: int = 120,
        origin: str | None = None,
        role_id: str | None = None,
    ) -> dict[str, Any]:
        meta = self.get_server_meta()
        if not meta["passphrase_configured"]:
            raise ValueError("먼저 전화 확인용 개인 비밀 암호문을 설정해 주세요.")
        clean_role_id: str | None = (role_id or "").strip() or None
        role_name: str | None = None
        if clean_role_id:
            role = self.get_custom_role(clean_role_id)
            if not role:
                raise ValueError("선택한 커스텀 권한을 찾을 수 없습니다.")
            preset = role["base_preset"]
            role_name = role["name"]
            scopes = self.resolve_scopes(
                preset, extra_scopes, role_id=clean_role_id, allow_backup=bool(role["allow_backup"])
            )
        else:
            scopes = self.resolve_scopes(preset, extra_scopes)
        pair_id = str(uuid.uuid4())
        secret = secrets.token_urlsafe(32)
        human_code = _format_human_code()
        now = _utcnow()
        expires_at = (now + timedelta(seconds=max(30, min(600, ttl_seconds)))).isoformat()

        with self._write() as conn:
            conn.execute(
                """
                INSERT INTO mobile_pairings (
                    id, label, preset, role_id, scopes_json, secret_hmac, code_hmac,
                    status, failed_attempts, max_attempts, created_at, expires_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', 0, 3, ?, ?)
                """,
                (
                    pair_id,
                    (label or "").strip()[:80],
                    preset,
                    clean_role_id,
                    json.dumps(scopes),
                    self._mac(secret),
                    self._mac(_normalize_code(human_code)),
                    now.isoformat(),
                    expires_at,
                ),
            )
            self._log_event(
                conn,
                "pairing_created",
                detail=f"preset={preset}" + (f", role={role_name}" if role_name else ""),
            )

        qr_payload: dict[str, Any] = {
            "v": 1,
            "pair_id": pair_id,
            "secret": secret,
            "server_id": meta["server_id"],
            "expires_at": expires_at,
        }
        if origin:
            qr_payload["origin"] = origin.rstrip("/")

        return {
            "pair_id": pair_id,
            "code": human_code,
            "secret": secret,
            "preset": preset,
            "role_id": clean_role_id,
            "role_name": role_name,
            "scopes": scopes,
            "label": (label or "").strip()[:80],
            "expires_at": expires_at,
            "server_id": meta["server_id"],
            "qr_payload": qr_payload,
        }

    def submit_pairing(
        self,
        *,
        pair_id: str | None,
        secret_or_code: str,
        passphrase: str,
        device_name: str,
        platform: str,
        app_version: str = "",
    ) -> dict[str, Any]:
        """Mobile device submits one-time code/secret + personal passphrase -> moves to pending_approval."""
        now = _utcnow()
        raw_input = (secret_or_code or "").strip()
        norm_code = _normalize_code(raw_input)
        clean_device = (device_name or "Unknown Device").strip()[:80]
        clean_platform = (platform or "unknown").strip().lower()[:32]
        clean_ver = (app_version or "").strip()[:32]

        err_to_raise: AuthError | None = None
        with self._write() as conn:
            row = None
            if pair_id:
                row = conn.execute(
                    "SELECT * FROM mobile_pairings WHERE id = ?", (pair_id.strip(),)
                ).fetchone()
            elif norm_code:
                code_mac = self._mac(norm_code)
                row = conn.execute(
                    "SELECT * FROM mobile_pairings WHERE code_hmac = ? AND status = 'open' ORDER BY created_at DESC LIMIT 1",
                    (code_mac,),
                ).fetchone()

            if not row:
                self._log_event(conn, "pairing_submit_not_found")
                err_to_raise = AuthError("INVALID_PAIRING", "페어링 코드가 유효하지 않거나 만료되었습니다.", 401)
            elif row["status"] != "open":
                err_to_raise = AuthError("PAIRING_CLOSED", "이미 사용되었거나 잠긴 페어링 코드입니다.", 401)
            else:
                exp_dt = _parse_iso(row["expires_at"])
                if not exp_dt or exp_dt <= now:
                    conn.execute("UPDATE mobile_pairings SET status = 'expired' WHERE id = ?", (row["id"],))
                    err_to_raise = AuthError("PAIRING_EXPIRED", "페어링 코드가 만료되었습니다. Mac에서 새로 발급해 주세요.", 401)
                else:
                    secret_ok = hmac.compare_digest(self._mac(raw_input), row["secret_hmac"])
                    code_ok = bool(norm_code) and hmac.compare_digest(self._mac(norm_code), row["code_hmac"])
                    pass_row = conn.execute(
                        "SELECT value FROM installation_meta WHERE key = 'passphrase_hash'"
                    ).fetchone()
                    pass_ok = bool(pass_row) and _verify_passphrase_scrypt(
                        (passphrase or "").strip(), pass_row["value"]
                    )

                    if not ((secret_ok or code_ok) and pass_ok):
                        next_attempts = int(row["failed_attempts"]) + 1
                        next_status = "locked" if next_attempts >= int(row["max_attempts"]) else "open"
                        conn.execute(
                            "UPDATE mobile_pairings SET failed_attempts = ?, status = ? WHERE id = ?",
                            (next_attempts, next_status, row["id"]),
                        )
                        self._log_event(
                            conn,
                            "pairing_submit_failed",
                            detail=f"attempts={next_attempts}/{row['max_attempts']}, status={next_status}",
                        )
                        err_to_raise = AuthError(
                            "PAIRING_LOCKED" if next_status == "locked" else "INVALID_CREDENTIALS",
                            "페어링 코드 또는 개인 비밀 암호문이 일치하지 않습니다."
                            + (" (시도 횟수 초과로 코드가 폐기되었습니다)" if next_status == "locked" else ""),
                            401,
                        )
                    else:
                        sas_code = _format_sas_code()
                        poll_secret = secrets.token_urlsafe(32)
                        approval_expires = (now + timedelta(seconds=180)).isoformat()
                        conn.execute(
                            """
                            UPDATE mobile_pairings
                            SET status = 'pending_approval',
                                device_name = ?,
                                platform = ?,
                                app_version = ?,
                                sas_code = ?,
                                poll_secret_hmac = ?,
                                expires_at = ?
                            WHERE id = ?
                            """,
                            (
                                clean_device,
                                clean_platform,
                                clean_ver,
                                sas_code,
                                self._mac(poll_secret),
                                approval_expires,
                                row["id"],
                            ),
                        )
                        self._log_event(conn, "pairing_pending_approval", detail=f"platform={clean_platform}")

        if err_to_raise is not None:
            raise err_to_raise

        return {
            "pair_id": row["id"],
            "status": "pending_approval",
            "sas_code": sas_code,
            "poll_secret": poll_secret,
            "expires_at": approval_expires,
            "message": "소유자의 Mac 화면에서 6자리 확인 번호(SAS)를 대조하고 승인해야 완료됩니다.",
        }

    def list_pairings(self) -> list[dict[str, Any]]:
        now = _utcnow()
        with self._write() as conn:
            conn.execute(
                "UPDATE mobile_pairings SET status = 'expired' WHERE status IN ('open', 'pending_approval') AND expires_at <= ?",
                (now.isoformat(),),
            )
            rows = conn.execute(
                """
                SELECT p.id, p.label, p.preset, p.role_id, r.name AS role_name,
                       p.scopes_json, p.status, p.failed_attempts, p.max_attempts,
                       p.device_name, p.platform, p.app_version, p.sas_code, p.approved_device_id,
                       p.created_at, p.expires_at, p.consumed_at
                FROM mobile_pairings p
                LEFT JOIN mobile_custom_roles r ON r.id = p.role_id
                WHERE p.status IN ('open', 'pending_approval')
                ORDER BY p.created_at DESC
                LIMIT 20
                """
            ).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d["scopes"] = json.loads(d.pop("scopes_json", "[]"))
            out.append(d)
        return out

    def approve_pairing(
        self,
        pair_id: str,
        *,
        preset_override: str | None = None,
        extra_scopes: list[str] | None = None,
        display_name_override: str | None = None,
        role_id_override: str | None = None,
    ) -> dict[str, Any]:
        """Mac local owner approves a pending device after verifying 6-digit SAS over phone."""
        now = _utcnow()
        now_iso = now.isoformat()
        with self._write() as conn:
            row = conn.execute(
                "SELECT * FROM mobile_pairings WHERE id = ?", (pair_id,)
            ).fetchone()
            if not row:
                raise ValueError("승인 요청을 찾을 수 없습니다.")
            if row["status"] != "pending_approval":
                raise ValueError(f"승인 대기 상태가 아닙니다 (현재: {row['status']}).")
            exp_dt = _parse_iso(row["expires_at"])
            if not exp_dt or exp_dt <= now:
                conn.execute("UPDATE mobile_pairings SET status = 'expired' WHERE id = ?", (pair_id,))
                raise ValueError("승인 대기 시간이 만료되었습니다.")

            # Resolve role_id: empty string explicitly clears role; None inherits from pairing
            if role_id_override is not None:
                eff_role_id = role_id_override.strip() or None
            else:
                eff_role_id = row["role_id"]

            role_row = None
            if eff_role_id:
                role_row = conn.execute(
                    "SELECT * FROM mobile_custom_roles WHERE id = ?", (eff_role_id,)
                ).fetchone()
                if not role_row:
                    raise ValueError("지정한 커스텀 권한을 찾을 수 없습니다.")
                preset = role_row["base_preset"]
                scopes = self.resolve_scopes(
                    preset,
                    extra_scopes,
                    role_id=eff_role_id,
                    allow_backup=bool(role_row["allow_backup"]),
                )
            else:
                preset = preset_override or row["preset"]
                if preset_override or extra_scopes is not None or role_id_override is not None:
                    scopes = self.resolve_scopes(preset, extra_scopes)
                else:
                    scopes = json.loads(row["scopes_json"])

            device_id = str(uuid.uuid4())
            display_name = (
                (display_name_override or "").strip()
                or (row["label"] or "").strip()
                or (row["device_name"] or "Mobile Device").strip()
            )[:80]
            platform = row["platform"] or "unknown"
            app_version = row["app_version"] or ""

            conn.execute(
                """
                INSERT INTO mobile_devices (
                    id, display_name, platform, app_version, preset, role_id, created_at, last_seen_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (device_id, display_name, platform, app_version, preset, eff_role_id, now_iso, now_iso),
            )
            for sc in scopes:
                conn.execute(
                    "INSERT INTO mobile_device_scopes (device_id, scope) VALUES (?, ?)",
                    (device_id, sc),
                )

            token_id, raw_token, token_exp = self._issue_token_unlocked(conn, device_id, now)
            conn.execute(
                """
                UPDATE mobile_pairings
                SET status = 'approved',
                    preset = ?,
                    role_id = ?,
                    scopes_json = ?,
                    approved_device_id = ?,
                    consumed_at = ?
                WHERE id = ?
                """,
                (preset, eff_role_id, json.dumps(scopes), device_id, now_iso, pair_id),
            )
            meta_rows = {
                r["key"]: r["value"]
                for r in conn.execute("SELECT key, value FROM installation_meta").fetchall()
            }
            self._log_event(
                conn,
                "pairing_approved",
                device_id=device_id,
                detail=f"preset={preset}" + (f", role={role_row['name']}" if role_row else ""),
            )
            self.invalidate_device_name_cache()

            handoff_payload = {
                "status": "approved",
                "token": raw_token,
                "token_id": token_id,
                "expires_at": token_exp,
                "device_id": device_id,
                "display_name": display_name,
                "preset": preset,
                "role_id": eff_role_id,
                "role_name": role_row["name"] if role_row else None,
                "workspace_id": eff_role_id if role_row else "owner",
                "pinned_backup_storage_id": (
                    role_row["backup_storage_id"]
                    if role_row and role_row["allow_backup"]
                    else None
                ),
                "pinned_backup_subdir": (
                    role_row["backup_target_subdir"]
                    if role_row and role_row["allow_backup"]
                    else None
                ),
                "scopes": scopes,
                "server_id": meta_rows.get("server_id", ""),
                "catalog_epoch": int(meta_rows.get("catalog_epoch", "1")),
            }
            self._prune_handoff()
            self._approved_handoff[pair_id] = (handoff_payload, now.timestamp() + 120.0)

        return {
            "ok": True,
            "device_id": device_id,
            "display_name": display_name,
            "preset": preset,
            "role_id": eff_role_id,
            "role_name": role_row["name"] if role_row else None,
            "scopes": scopes,
        }

    def reject_pairing(self, pair_id: str) -> bool:
        with self._write() as conn:
            cur = conn.execute(
                "UPDATE mobile_pairings SET status = 'rejected', consumed_at = ? WHERE id = ? AND status IN ('open', 'pending_approval')",
                (_utcnow_iso(), pair_id),
            )
            self._approved_handoff.pop(pair_id, None)
            if cur.rowcount > 0:
                self._log_event(conn, "pairing_rejected", detail=f"pair_id={pair_id[:8]}")
                return True
        return False

    def poll_pairing(self, pair_id: str, poll_secret: str) -> dict[str, Any]:
        """Mobile device polls using its poll_secret to retrieve its token exactly once upon approval."""
        now = _utcnow()
        with self._write() as conn:
            row = conn.execute(
                "SELECT * FROM mobile_pairings WHERE id = ?", (pair_id,)
            ).fetchone()
            if not row or not row["poll_secret_hmac"]:
                raise AuthError("INVALID_PAIRING", "페어링 요청을 찾을 수 없습니다.", 401)
            if not hmac.compare_digest(self._mac((poll_secret or "").strip()), row["poll_secret_hmac"]):
                raise AuthError("INVALID_POLL_SECRET", "유효하지 않은 페어링 확인 키입니다.", 401)

            status = row["status"]
            if status == "pending_approval":
                exp_dt = _parse_iso(row["expires_at"])
                if not exp_dt or exp_dt <= now:
                    conn.execute("UPDATE mobile_pairings SET status = 'expired' WHERE id = ?", (pair_id,))
                    return {"status": "expired"}
                return {
                    "status": "pending_approval",
                    "sas_code": row["sas_code"],
                    "expires_at": row["expires_at"],
                }
            if status == "rejected":
                return {"status": "rejected"}
            if status == "expired":
                return {"status": "expired"}
            if status == "approved":
                self._prune_handoff()
                entry = self._approved_handoff.pop(pair_id, None)
                if not entry:
                    raise AuthError(
                        "TOKEN_ALREADY_CLAIMED",
                        "이미 수령되었거나 수령 가능 시간이 만료된 토큰입니다. 다시 페어링해 주세요.",
                        410,
                    )
                payload, _exp = entry
                conn.execute(
                    "UPDATE mobile_pairings SET status = 'claimed', consumed_at = ? WHERE id = ?",
                    (now.isoformat(), pair_id),
                )
                return payload
        return {"status": "expired"}

    # -------------------- TOKENS & DEVICES --------------------
    def _issue_token_unlocked(
        self, conn: sqlite3.Connection, device_id: str, now: datetime
    ) -> tuple[str, str, str]:
        token_id = secrets.token_hex(8)
        secret = secrets.token_urlsafe(32)
        raw_token = f"{self.TOKEN_PREFIX}.{token_id}.{secret}"
        expires_at = (now + timedelta(days=self.TOKEN_TTL_DAYS)).isoformat()
        conn.execute(
            """
            INSERT INTO mobile_tokens (token_id, device_id, secret_hmac, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (token_id, device_id, self._mac(secret), now.isoformat(), expires_at),
        )
        return token_id, raw_token, expires_at

    def authenticate_token(self, raw_token: str) -> AuthenticatedDevice:
        parts = (raw_token or "").strip().split(".")
        if len(parts) != 3 or parts[0] != self.TOKEN_PREFIX:
            raise AuthError("INVALID_TOKEN", "유효한 모바일 인증 토큰이 아닙니다.", 401)
        _prefix, token_id, secret = parts
        if not token_id or not secret:
            raise AuthError("INVALID_TOKEN", "유효한 모바일 인증 토큰이 아닙니다.", 401)

        now = _utcnow()
        with self._read() as conn:
            row = conn.execute(
                """
                SELECT t.token_id, t.device_id, t.secret_hmac, t.expires_at, t.revoked_at AS token_revoked_at,
                       d.display_name, d.platform, d.preset, d.role_id, d.revoked_at AS device_revoked_at,
                       r.id AS resolved_role_id, r.name AS role_name, r.allow_backup AS role_allow_backup,
                       r.backup_storage_id AS role_backup_storage_id,
                       r.backup_target_subdir AS role_backup_subdir,
                       r.backup_volume_uuid AS role_backup_volume_uuid
                FROM mobile_tokens t
                JOIN mobile_devices d ON d.id = t.device_id
                LEFT JOIN mobile_custom_roles r ON r.id = d.role_id
                WHERE t.token_id = ?
                """,
                (token_id,),
            ).fetchone()
            if not row:
                raise AuthError("INVALID_TOKEN", "등록되지 않은 토큰입니다.", 401)
            if not hmac.compare_digest(self._mac(secret), row["secret_hmac"]):
                raise AuthError("INVALID_TOKEN", "토큰 서명이 일치하지 않습니다.", 401)
            if row["device_revoked_at"] is not None:
                raise AuthError("DEVICE_REVOKED", "이 기기는 연결이 해제되었습니다.", 401)
            if row["token_revoked_at"] is not None:
                raise AuthError("TOKEN_REVOKED", "만료되었거나 교체된 토큰입니다.", 401)
            exp_dt = _parse_iso(row["expires_at"])
            if not exp_dt or exp_dt <= now:
                raise AuthError("TOKEN_EXPIRED", "인증 토큰이 만료되었습니다.", 401)

            scopes = frozenset(
                r["scope"]
                for r in conn.execute(
                    "SELECT scope FROM mobile_device_scopes WHERE device_id = ?",
                    (row["device_id"],),
                ).fetchall()
            )
            meta = {
                r["key"]: r["value"]
                for r in conn.execute("SELECT key, value FROM installation_meta").fetchall()
            }

        # Best-effort throttled last_seen update (NEVER caches auth decision; only throttles write fsyncs)
        now_mono = time.monotonic()
        device_id = row["device_id"]
        with self._last_seen_lock:
            prev_tok = self._token_last_write.get(token_id)
            prev_dev = self._device_last_write.get(device_id)
            update_token = prev_tok is None or (now_mono - prev_tok) >= self.LAST_SEEN_WRITE_INTERVAL_SEC
            update_device = prev_dev is None or (now_mono - prev_dev) >= self.LAST_SEEN_WRITE_INTERVAL_SEC

        if update_token or update_device:
            try:
                with self._write() as conn:
                    now_iso = now.isoformat()
                    if update_token:
                        conn.execute(
                            "UPDATE mobile_tokens SET last_used_at = ? WHERE token_id = ? AND revoked_at IS NULL",
                            (now_iso, token_id),
                        )
                    if update_device:
                        conn.execute(
                            "UPDATE mobile_devices SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL",
                            (now_iso, device_id),
                        )
                with self._last_seen_lock:
                    if update_token:
                        self._token_last_write[token_id] = now_mono
                    if update_device:
                        self._device_last_write[device_id] = now_mono
                    if len(self._token_last_write) > 2048:
                        cutoff = now_mono - self.LAST_SEEN_WRITE_INTERVAL_SEC * 2
                        self._token_last_write = {k: v for k, v in self._token_last_write.items() if v >= cutoff}
                    if len(self._device_last_write) > 1024:
                        cutoff = now_mono - self.LAST_SEEN_WRITE_INTERVAL_SEC * 2
                        self._device_last_write = {k: v for k, v in self._device_last_write.items() if v >= cutoff}
            except Exception:
                pass

        resolved_role_id = row["resolved_role_id"]
        role_allow_backup = bool(row["role_allow_backup"]) if resolved_role_id else False
        # Fail-closed: if device had a dangling role_id that no longer exists, strip upload:append
        if row["role_id"] and not resolved_role_id:
            scopes = frozenset(s for s in scopes if s != "upload:append")

        return AuthenticatedDevice(
            device_id=row["device_id"],
            display_name=row["display_name"],
            platform=row["platform"],
            preset=row["preset"],
            scopes=scopes,
            token_id=row["token_id"],
            expires_at=row["expires_at"],
            server_id=meta.get("server_id", ""),
            catalog_epoch=int(meta.get("catalog_epoch", "1")),
            role_id=resolved_role_id,
            role_name=row["role_name"] if resolved_role_id else None,
            workspace_id=resolved_role_id if resolved_role_id else "owner",
            pinned_backup_storage_id=row["role_backup_storage_id"] if role_allow_backup else None,
            pinned_backup_subdir=row["role_backup_subdir"] if role_allow_backup else None,
            pinned_backup_volume_uuid=row["role_backup_volume_uuid"] if role_allow_backup else None,
            real_preset=row["preset"],
            debug_impersonating=False,
        )

    def rotate_token(self, device: AuthenticatedDevice) -> dict[str, Any]:
        now = _utcnow()
        with self._write() as conn:
            d = conn.execute(
                "SELECT revoked_at FROM mobile_devices WHERE id = ?", (device.device_id,)
            ).fetchone()
            if not d or d["revoked_at"] is not None:
                raise AuthError("DEVICE_REVOKED", "연결이 해제된 기기입니다.", 401)
            cur = conn.execute(
                "UPDATE mobile_tokens SET revoked_at = ? WHERE token_id = ? AND revoked_at IS NULL",
                (now.isoformat(), device.token_id),
            )
            if cur.rowcount != 1:
                raise AuthError("TOKEN_REVOKED", "이미 교체되었거나 만료된 토큰입니다.", 401)
            new_tid, raw_token, expires_at = self._issue_token_unlocked(conn, device.device_id, now)
            self._log_event(conn, "token_rotated", device_id=device.device_id)
        return {
            "token": raw_token,
            "token_id": new_tid,
            "expires_at": expires_at,
        }

    def get_device_name(self, device_id: str | None) -> str | None:
        if not device_id:
            return None
        now_mono = time.monotonic()
        with self._last_seen_lock:
            if (
                self._device_name_cache_ts is not None
                and (now_mono - self._device_name_cache_ts) < self.DEVICE_NAME_CACHE_TTL_SEC
            ):
                return self._device_name_cache.get(device_id) or None
        with self._read() as conn:
            rows = conn.execute("SELECT id, display_name FROM mobile_devices").fetchall()
        mapping = {str(r["id"]): str(r["display_name"] or "") for r in rows}
        with self._last_seen_lock:
            self._device_name_cache = mapping
            self._device_name_cache_ts = now_mono
        return mapping.get(device_id) or None

    def invalidate_device_name_cache(self) -> None:
        with self._last_seen_lock:
            self._device_name_cache.clear()
            self._device_name_cache_ts = None

    def list_devices(self, include_revoked: bool = False) -> list[dict[str, Any]]:
        with self._read() as conn:
            where = "" if include_revoked else "WHERE d.revoked_at IS NULL"
            rows = conn.execute(
                f"""
                SELECT d.*, r.name AS role_name, r.allow_backup AS role_allow_backup,
                       r.backup_storage_id AS role_backup_storage_id,
                       r.backup_target_subdir AS role_backup_subdir
                FROM mobile_devices d
                LEFT JOIN mobile_custom_roles r ON r.id = d.role_id
                {where}
                ORDER BY d.created_at DESC
                """
            ).fetchall()
            scope_rows = conn.execute("SELECT device_id, scope FROM mobile_device_scopes").fetchall()
        scopes_by_dev: dict[str, list[str]] = {}
        for sr in scope_rows:
            scopes_by_dev.setdefault(sr["device_id"], []).append(sr["scope"])
        out = []
        for r in rows:
            d = dict(r)
            d["scopes"] = sorted(scopes_by_dev.get(d["id"], []))
            d["role_allow_backup"] = bool(d["role_allow_backup"]) if d.get("role_id") else False
            out.append(d)
        return out

    def update_device_scopes(
        self,
        device_id: str,
        *,
        preset: str | None = None,
        scopes: list[str] | None = None,
        role_id: str | None = None,
    ) -> dict[str, Any]:
        with self._write() as conn:
            if not conn.in_transaction:
                conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT * FROM mobile_devices WHERE id = ? AND revoked_at IS NULL",
                (device_id,),
            ).fetchone()
            if not row:
                raise ValueError("활성 기기를 찾을 수 없습니다.")

            # role_id == "" explicitly detaches custom role; None keeps existing unless preset is explicitly set to owner
            if role_id is not None:
                next_role_id = role_id.strip() or None
            elif preset == "owner":
                next_role_id = None
            else:
                next_role_id = row["role_id"]

            role_row = None
            if next_role_id:
                role_row = conn.execute(
                    "SELECT * FROM mobile_custom_roles WHERE id = ?", (next_role_id,)
                ).fetchone()
                if not role_row:
                    raise ValueError("지정한 커스텀 권한을 찾을 수 없습니다.")
                next_preset = role_row["base_preset"]
                role_allow_backup = bool(role_row["allow_backup"])
            else:
                next_preset = preset or row["preset"]
                role_allow_backup = False

            if scopes is not None:
                allowed = set(ALL_SCOPES)
                next_scopes = sorted(
                    s
                    for s in scopes
                    if s in allowed
                    and (s != "metadata:write" or next_preset == "owner")
                    and (
                        s != "upload:append"
                        or next_preset == "owner"
                        or (next_role_id is not None and role_allow_backup)
                    )
                )
            else:
                next_scopes = self.resolve_scopes(
                    next_preset, role_id=next_role_id, allow_backup=role_allow_backup
                )

            conn.execute(
                "UPDATE mobile_devices SET preset = ?, role_id = ? WHERE id = ?",
                (next_preset, next_role_id, device_id),
            )
            conn.execute("DELETE FROM mobile_device_scopes WHERE device_id = ?", (device_id,))
            for sc in next_scopes:
                conn.execute(
                    "INSERT INTO mobile_device_scopes (device_id, scope) VALUES (?, ?)",
                    (device_id, sc),
                )
            self._log_event(
                conn,
                "device_scopes_updated",
                device_id=device_id,
                detail=f"preset={next_preset}" + (f", role={role_row['name']}" if role_row else ""),
            )
        return {
            "ok": True,
            "device_id": device_id,
            "preset": next_preset,
            "role_id": next_role_id,
            "role_name": role_row["name"] if role_row else None,
            "scopes": next_scopes,
        }

    def toggle_owner_optional_scope(
        self,
        device_id: str,
        *,
        scope: str,
        enabled: bool,
    ) -> dict[str, Any]:
        """Atomically toggle a single optional owner scope without altering preset or custom role.

        Rejects stale requests with PermissionError if the device is no longer a plain owner device.
        """
        if scope not in ("original:read", "metadata:write"):
            raise ValueError(f"토글할 수 없는 권한입니다: {scope}")
        with self._write() as conn:
            if not conn.in_transaction:
                conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT * FROM mobile_devices WHERE id = ? AND revoked_at IS NULL",
                (device_id,),
            ).fetchone()
            if not row:
                raise LookupError("활성 기기를 찾을 수 없습니다.")
            if row["preset"] != "owner" or row["role_id"]:
                raise PermissionError(
                    "기기 권한이 이미 변경되어 소유자 확장 권한을 수정할 수 없습니다. 화면을 새로고침해 주세요."
                )
            if enabled:
                conn.execute(
                    "INSERT OR IGNORE INTO mobile_device_scopes (device_id, scope) VALUES (?, ?)",
                    (device_id, scope),
                )
            else:
                conn.execute(
                    "DELETE FROM mobile_device_scopes WHERE device_id = ? AND scope = ?",
                    (device_id, scope),
                )
            scopes = sorted(
                r["scope"]
                for r in conn.execute(
                    "SELECT scope FROM mobile_device_scopes WHERE device_id = ?",
                    (device_id,),
                ).fetchall()
            )
            self._log_event(
                conn,
                "device_scopes_updated",
                device_id=device_id,
                detail=f"scope={scope}:{'on' if enabled else 'off'}",
            )
        return {
            "ok": True,
            "device_id": device_id,
            "preset": row["preset"],
            "role_id": None,
            "role_name": None,
            "scopes": scopes,
        }

    def revoke_device(self, device_id: str, reason: str = "owner_revoked") -> bool:
        now_iso = _utcnow_iso()
        with self._write() as conn:
            cur = conn.execute(
                "UPDATE mobile_devices SET revoked_at = ?, revoked_reason = ? WHERE id = ? AND revoked_at IS NULL",
                (now_iso, reason[:80], device_id),
            )
            conn.execute(
                "UPDATE mobile_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL",
                (now_iso, device_id),
            )
            if cur.rowcount > 0:
                self._log_event(conn, "device_revoked", device_id=device_id, detail=reason[:80])
                self.invalidate_device_name_cache()
                return True
        return False

    def list_security_events(self, limit: int = 40) -> list[dict[str, Any]]:
        with self._read() as conn:
            rows = conn.execute(
                "SELECT id, event_type, device_id, detail, created_at FROM mobile_security_events ORDER BY id DESC LIMIT ?",
                (max(1, min(200, limit)),),
            ).fetchall()
        return [dict(r) for r in rows]
