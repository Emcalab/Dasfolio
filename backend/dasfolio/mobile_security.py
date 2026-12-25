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

CREATE TABLE IF NOT EXISTS mobile_devices (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    platform TEXT NOT NULL,
    app_version TEXT NOT NULL DEFAULT '',
    preset TEXT NOT NULL DEFAULT 'friend_readonly',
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

    # -------------------- 3-FACTOR PAIRING FLOW --------------------
    def resolve_scopes(
        self, preset: str, extra_scopes: list[str] | None = None
    ) -> list[str]:
        if preset not in PRESET_SCOPES:
            raise ValueError(f"지원하지 않는 권한 프리셋입니다: {preset}")
        allowed = set(ALL_SCOPES)
        scopes = set(PRESET_SCOPES[preset])
        for sc in extra_scopes or []:
            if sc in allowed and (sc not in ("metadata:write", "upload:append") or preset == "owner"):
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
    ) -> dict[str, Any]:
        meta = self.get_server_meta()
        if not meta["passphrase_configured"]:
            raise ValueError("먼저 전화 확인용 개인 비밀 암호문을 설정해 주세요.")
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
                    id, label, preset, scopes_json, secret_hmac, code_hmac,
                    status, failed_attempts, max_attempts, created_at, expires_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'open', 0, 3, ?, ?)
                """,
                (
                    pair_id,
                    (label or "").strip()[:80],
                    preset,
                    json.dumps(scopes),
                    self._mac(secret),
                    self._mac(_normalize_code(human_code)),
                    now.isoformat(),
                    expires_at,
                ),
            )
            self._log_event(conn, "pairing_created", detail=f"preset={preset}")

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
                SELECT id, label, preset, scopes_json, status, failed_attempts, max_attempts,
                       device_name, platform, app_version, sas_code, approved_device_id,
                       created_at, expires_at, consumed_at
                FROM mobile_pairings
                WHERE status IN ('open', 'pending_approval')
                ORDER BY created_at DESC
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

            preset = preset_override or row["preset"]
            if preset_override or extra_scopes is not None:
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
                    id, display_name, platform, app_version, preset, created_at, last_seen_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (device_id, display_name, platform, app_version, preset, now_iso, now_iso),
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
                    scopes_json = ?,
                    approved_device_id = ?,
                    consumed_at = ?
                WHERE id = ?
                """,
                (preset, json.dumps(scopes), device_id, now_iso, pair_id),
            )
            meta_rows = {
                r["key"]: r["value"]
                for r in conn.execute("SELECT key, value FROM installation_meta").fetchall()
            }
            self._log_event(conn, "pairing_approved", device_id=device_id, detail=f"preset={preset}")
            self.invalidate_device_name_cache()

            handoff_payload = {
                "status": "approved",
                "token": raw_token,
                "token_id": token_id,
                "expires_at": token_exp,
                "device_id": device_id,
                "display_name": display_name,
                "preset": preset,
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
                       d.display_name, d.platform, d.preset, d.revoked_at AS device_revoked_at
                FROM mobile_tokens t
                JOIN mobile_devices d ON d.id = t.device_id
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
            where = "" if include_revoked else "WHERE revoked_at IS NULL"
            rows = conn.execute(
                f"SELECT * FROM mobile_devices {where} ORDER BY created_at DESC"
            ).fetchall()
            scope_rows = conn.execute("SELECT device_id, scope FROM mobile_device_scopes").fetchall()
        scopes_by_dev: dict[str, list[str]] = {}
        for sr in scope_rows:
            scopes_by_dev.setdefault(sr["device_id"], []).append(sr["scope"])
        out = []
        for r in rows:
            d = dict(r)
            d["scopes"] = sorted(scopes_by_dev.get(d["id"], []))
            out.append(d)
        return out

    def update_device_scopes(
        self, device_id: str, *, preset: str | None = None, scopes: list[str] | None = None
    ) -> dict[str, Any]:
        with self._write() as conn:
            row = conn.execute(
                "SELECT * FROM mobile_devices WHERE id = ? AND revoked_at IS NULL",
                (device_id,),
            ).fetchone()
            if not row:
                raise ValueError("활성 기기를 찾을 수 없습니다.")
            next_preset = preset or row["preset"]
            if scopes is not None:
                allowed = set(ALL_SCOPES)
                next_scopes = sorted(
                    s
                    for s in scopes
                    if s in allowed
                    and (s not in ("metadata:write", "upload:append") or next_preset == "owner")
                )
            else:
                next_scopes = self.resolve_scopes(next_preset)
            conn.execute(
                "UPDATE mobile_devices SET preset = ? WHERE id = ?",
                (next_preset, device_id),
            )
            conn.execute("DELETE FROM mobile_device_scopes WHERE device_id = ?", (device_id,))
            for sc in next_scopes:
                conn.execute(
                    "INSERT INTO mobile_device_scopes (device_id, scope) VALUES (?, ?)",
                    (device_id, sc),
                )
            self._log_event(conn, "device_scopes_updated", device_id=device_id, detail=f"preset={next_preset}")
        return {"ok": True, "device_id": device_id, "preset": next_preset, "scopes": next_scopes}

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
