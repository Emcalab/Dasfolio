"""SQLite WAL database layer with single-writer serialization, FTS5, and online backup."""

from __future__ import annotations

import json
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from .similar import PhotoStacks, SCHEMA as STACK_SCHEMA
from .config import RuntimeSettings, merge_settings_dict
from .search_expand import dasfolio_contains_any


SCHEMA_SQL = """
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 10000;

CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS storages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    volume_uuid TEXT,
    volume_name TEXT,
    root_rel_path TEXT NOT NULL DEFAULT '',
    last_mount_path TEXT NOT NULL,
    root_abs_path TEXT NOT NULL,
    preview_cache_dir TEXT,
    thumb_location TEXT NOT NULL DEFAULT 'local',
    exclude_patterns_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'offline',
    auto_sync_enabled INTEGER NOT NULL DEFAULT 1,
    last_seen_at TEXT,
    last_synced_at TEXT,
    last_backup_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_storages_root_abs ON storages(root_abs_path);
CREATE INDEX IF NOT EXISTS idx_storages_volume_uuid ON storages(volume_uuid);

CREATE TABLE IF NOT EXISTS media_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    storage_id INTEGER NOT NULL REFERENCES storages(id) ON DELETE CASCADE,
    rel_path TEXT NOT NULL,
    dir_path TEXT NOT NULL,
    filename TEXT NOT NULL,
    stem TEXT NOT NULL,
    ext TEXT NOT NULL,
    media_type TEXT NOT NULL,
    pair_group_id TEXT,
    file_size INTEGER NOT NULL DEFAULT 0,
    fast_hash TEXT,
    full_sha256 TEXT,
    mtime_ns INTEGER NOT NULL DEFAULT 0,
    is_missing INTEGER NOT NULL DEFAULT 0,
    index_stage TEXT NOT NULL DEFAULT 'discovered',
    index_error TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    captured_at TEXT,
    date_source TEXT,
    capture_year INTEGER,
    capture_month INTEGER,
    capture_day INTEGER,
    camera_make TEXT,
    camera_model TEXT,
    lens_model TEXT,
    focal_length REAL,
    aperture REAL,
    shutter_speed TEXT,
    iso INTEGER,
    width INTEGER,
    height INTEGER,
    orientation INTEGER DEFAULT 1,
    duration_sec REAL,
    video_codec TEXT,
    gps_lat REAL,
    gps_lon REAL,
    gps_source TEXT,
    gps_confidence REAL,
    place_country TEXT,
    place_admin1 TEXT,
    place_admin2 TEXT,
    place_locality TEXT,
    place_display TEXT,
    place_aliases_en TEXT,
    thumb_rel_path TEXT,
    thumb_location TEXT,
    preview_rel_path TEXT,
    preview_location TEXT,
    preview_cached_at TEXT,
    favorite INTEGER NOT NULL DEFAULT 0,
    rating INTEGER NOT NULL DEFAULT 0,
    pick_flag TEXT NOT NULL DEFAULT 'none',
    hidden INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(storage_id, rel_path)
);

CREATE INDEX IF NOT EXISTS idx_media_timeline ON media_items(captured_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_media_storage_dir ON media_items(storage_id, dir_path);
CREATE INDEX IF NOT EXISTS idx_media_pair_lookup ON media_items(storage_id, dir_path, stem);
CREATE INDEX IF NOT EXISTS idx_media_pair_group ON media_items(pair_group_id);
CREATE INDEX IF NOT EXISTS idx_media_fast_hash ON media_items(fast_hash, file_size);
CREATE INDEX IF NOT EXISTS idx_media_full_sha ON media_items(full_sha256);
CREATE INDEX IF NOT EXISTS idx_media_type ON media_items(media_type, captured_at DESC);
CREATE INDEX IF NOT EXISTS idx_media_stage ON media_items(index_stage, is_missing);
CREATE INDEX IF NOT EXISTS idx_media_place ON media_items(place_country, place_admin1, place_admin2);
CREATE INDEX IF NOT EXISTS idx_media_gps ON media_items(gps_lat, gps_lon) WHERE gps_lat IS NOT NULL AND gps_lon IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_media_culling ON media_items(favorite, rating, pick_flag, hidden);

CREATE TABLE IF NOT EXISTS tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    normalized_name TEXT NOT NULL,
    category TEXT NOT NULL,
    parent_id INTEGER REFERENCES tags(id) ON DELETE SET NULL,
    UNIQUE(normalized_name, category)
);

CREATE INDEX IF NOT EXISTS idx_tags_category ON tags(category, normalized_name);

CREATE TABLE IF NOT EXISTS media_tags (
    media_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    source TEXT NOT NULL DEFAULT 'auto',
    confidence REAL NOT NULL DEFAULT 1.0,
    created_at TEXT NOT NULL,
    PRIMARY KEY (media_id, tag_id, source)
);

CREATE INDEX IF NOT EXISTS idx_media_tags_tag ON media_tags(tag_id, media_id);

CREATE TABLE IF NOT EXISTS albums (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    cover_media_id INTEGER REFERENCES media_items(id) ON DELETE SET NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS album_items (
    album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    media_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
    added_at TEXT NOT NULL,
    PRIMARY KEY (album_id, media_id)
);

CREATE INDEX IF NOT EXISTS idx_album_items_media ON album_items(media_id);

CREATE TABLE IF NOT EXISTS smart_categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    icon TEXT NOT NULL DEFAULT 'sparkles',
    filter_json TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS index_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_type TEXT NOT NULL,
    storage_id INTEGER REFERENCES storages(id) ON DELETE SET NULL,
    status TEXT NOT NULL,
    stage_label TEXT NOT NULL DEFAULT '',
    total_discovered INTEGER NOT NULL DEFAULT 0,
    processed_count INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0,
    skipped_count INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_index_jobs_status ON index_jobs(status, started_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS media_fts USING fts5(
    media_id UNINDEXED,
    filename,
    dir_path,
    place_display,
    place_aliases_en,
    camera_model,
    lens_model,
    tag_names,
    tokenize = 'unicode61'
);

-- Phase 2 AI Readiness Tables (Face Re-ID + SigLIP 2 Scene Queue)
CREATE TABLE IF NOT EXISTS people (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    cover_face_id INTEGER,
    hidden INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS face_detections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    media_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
    bbox_x REAL NOT NULL,
    bbox_y REAL NOT NULL,
    bbox_w REAL NOT NULL,
    bbox_h REAL NOT NULL,
    det_score REAL NOT NULL DEFAULT 0.0,
    blur_score REAL,
    pose_yaw REAL,
    quality_pass INTEGER NOT NULL DEFAULT 1,
    person_id INTEGER REFERENCES people(id) ON DELETE SET NULL,
    match_state TEXT NOT NULL DEFAULT 'unassigned',
    match_score REAL,
    margin_score REAL,
    embedding_blob BLOB,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_face_det_media ON face_detections(media_id);
CREATE INDEX IF NOT EXISTS idx_face_det_person ON face_detections(person_id, match_state);
CREATE INDEX IF NOT EXISTS idx_face_det_person_media ON face_detections(person_id, match_state, media_id);

CREATE TABLE IF NOT EXISTS face_prototypes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    face_id INTEGER NOT NULL REFERENCES face_detections(id) ON DELETE CASCADE,
    is_primary INTEGER NOT NULL DEFAULT 0,
    added_by TEXT NOT NULL DEFAULT 'user',
    created_at TEXT NOT NULL,
    UNIQUE(person_id, face_id)
);

CREATE TABLE IF NOT EXISTS ai_media_state (
    media_id INTEGER PRIMARY KEY REFERENCES media_items(id) ON DELETE CASCADE,
    face_stage TEXT NOT NULL DEFAULT 'pending',
    scene_stage TEXT NOT NULL DEFAULT 'pending',
    geoclip_stage TEXT NOT NULL DEFAULT 'pending',
    scene_embedding_blob BLOB,
    updated_at TEXT NOT NULL
);

-- Phase 3 External Sharing Readiness Table
CREATE TABLE IF NOT EXISTS share_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_hash TEXT NOT NULL UNIQUE,
    album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    expires_at TEXT,
    allow_download INTEGER NOT NULL DEFAULT 0,
    revoked INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
"""


def utcnow_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class Database:
    """Thread-safe SQLite manager with WAL mode and serialized write lock."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path).expanduser().resolve()
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._write_lock = threading.RLock()
        self.photo_stacks = PhotoStacks(self)
        self._init_schema()

    def _connect(self, readonly: bool = False) -> sqlite3.Connection:
        if readonly and self.db_path.exists():
            uri = f"file:{self.db_path}?mode=ro"
            conn = sqlite3.connect(uri, uri=True, timeout=15.0, check_same_thread=False)
        else:
            conn = sqlite3.connect(str(self.db_path), timeout=15.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.create_function("dasfolio_contains_any", 2, dasfolio_contains_any)
        conn.execute("PRAGMA busy_timeout = 10000")
        conn.execute("PRAGMA foreign_keys = ON")
        if not readonly:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute("PRAGMA synchronous = NORMAL")
        return conn

    def _init_schema(self) -> None:
        with self._write_lock:
            conn = self._connect(readonly=False)
            try:
                conn.executescript(SCHEMA_SQL + STACK_SCHEMA)
                # H2 migration: ensure media_fts rowid always equals media_id for O(log N) updates
                bad_fts = conn.execute(
                    "SELECT 1 FROM media_fts WHERE rowid != media_id LIMIT 1"
                ).fetchone()
                if bad_fts is not None:
                    conn.execute("DELETE FROM media_fts")
                    mids = [
                        int(r["id"])
                        for r in conn.execute("SELECT id FROM media_items").fetchall()
                    ]
                    for mid in mids:
                        self.refresh_fts_for_media(conn, mid)
                conn.commit()
            finally:
                conn.close()

    @contextmanager
    def read(self) -> Iterator[sqlite3.Connection]:
        conn = self._connect(readonly=True)
        try:
            yield conn
        finally:
            conn.close()

    @contextmanager
    def write(self) -> Iterator[sqlite3.Connection]:
        with self._write_lock:
            conn = self._connect(readonly=False)
            try:
                yield conn
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            finally:
                conn.close()

    def wal_checkpoint(self) -> dict[str, Any]:
        """Flush WAL into the main DB file and verify busy == 0."""
        with self._write_lock:
            conn = self._connect(readonly=False)
            try:
                row = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
                if row is None:
                    return {"ok": False, "busy": 1, "log": 0, "checkpointed": 0}
                busy, log, ckpt = int(row[0]), int(row[1]), int(row[2])
                return {"ok": busy == 0, "busy": busy, "log": log, "checkpointed": ckpt}
            finally:
                conn.close()

    @staticmethod
    def validate_backup_file(src_path: Path) -> None:
        """Strictly validate a backup SQLite file via PRAGMA integrity_check and required schema."""
        if not src_path.is_file() or src_path.stat().st_size == 0:
            raise ValueError("백업 파일이 비어 있거나 존재하지 않습니다.")
        uri = f"file:{src_path}?mode=ro"
        try:
            conn = sqlite3.connect(uri, uri=True, timeout=5.0)
        except sqlite3.Error as exc:
            raise ValueError(f"손상되었거나 유효하지 않은 SQLite 파일입니다: {exc}") from exc
        try:
            res = conn.execute("PRAGMA integrity_check").fetchone()
            if not res or str(res[0]).lower() != "ok":
                raise ValueError(f"백업 DB 무결성 검사 실패: {res[0] if res else 'unknown'}")
            tables = {
                str(r[0])
                for r in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table'"
                ).fetchall()
            }
            required = {"storages", "media_items", "tags", "app_settings"}
            missing = required - tables
            if missing:
                raise ValueError(f"유효한 Dasfolio 백업 스키마가 아닙니다 (누락 테이블: {', '.join(sorted(missing))})")
        except sqlite3.Error as exc:
            raise ValueError(f"손상되었거나 유효하지 않은 SQLite 파일입니다: {exc}") from exc
        finally:
            conn.close()

    def backup_to(self, dest_path: Path) -> Path:
        """Perform a safe online SQLite backup to dest_path."""
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_dest = dest_path.with_suffix(".db.tmp")
        with self._write_lock:
            src = self._connect(readonly=False)
            dst = sqlite3.connect(str(tmp_dest))
            try:
                src.backup(dst)
                dst.commit()
            finally:
                dst.close()
                src.close()
        tmp_dest.replace(dest_path)
        return dest_path

    def get_runtime_settings(self) -> RuntimeSettings:
        defaults = RuntimeSettings().model_dump()
        with self.read() as conn:
            rows = conn.execute("SELECT key, value_json FROM app_settings").fetchall()
        stored: dict[str, Any] = {}
        for row in rows:
            try:
                stored[row["key"]] = json.loads(row["value_json"])
            except Exception:
                pass
        return RuntimeSettings(**merge_settings_dict(defaults, stored))

    def save_runtime_settings(self, updates: dict[str, Any]) -> RuntimeSettings:
        current = self.get_runtime_settings().model_dump()
        merged = merge_settings_dict(current, updates)
        validated = RuntimeSettings(**merged)
        now = utcnow_iso()
        with self.write() as conn:
            for k, v in validated.model_dump().items():
                conn.execute(
                    """
                    INSERT INTO app_settings (key, value_json, updated_at)
                    VALUES (?, ?, ?)
                    ON CONFLICT(key) DO UPDATE SET
                        value_json = excluded.value_json,
                        updated_at = excluded.updated_at
                    """,
                    (k, json.dumps(v, ensure_ascii=False), now),
                )
        return validated

    def upsert_tag(
        self, conn: sqlite3.Connection, name: str, category: str, parent_id: int | None = None
    ) -> int:
        clean = name.strip()
        norm = clean.lower()
        row = conn.execute(
            "SELECT id FROM tags WHERE normalized_name = ? AND category = ?",
            (norm, category),
        ).fetchone()
        if row:
            return int(row["id"])
        cur = conn.execute(
            "INSERT INTO tags (name, normalized_name, category, parent_id) VALUES (?, ?, ?, ?)",
            (clean, norm, category, parent_id),
        )
        return int(cur.lastrowid)

    def attach_tag(
        self,
        conn: sqlite3.Connection,
        media_id: int,
        name: str,
        category: str,
        source: str = "auto",
        confidence: float = 1.0,
        parent_id: int | None = None,
    ) -> int:
        tag_id = self.upsert_tag(conn, name, category, parent_id=parent_id)
        conn.execute(
            """
            INSERT INTO media_tags (media_id, tag_id, source, confidence, created_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(media_id, tag_id, source) DO UPDATE SET
                confidence = excluded.confidence
            """,
            (media_id, tag_id, source, confidence, utcnow_iso()),
        )
        return tag_id

    def refresh_fts_for_media(self, conn: sqlite3.Connection, media_id: int) -> None:
        row = conn.execute(
            """
            SELECT id, filename, dir_path, place_display, place_aliases_en,
                   camera_model, lens_model
            FROM media_items WHERE id = ?
            """,
            (media_id,),
        ).fetchone()
        # O(log N) deletion via FTS5 rowid (avoids O(N) full scan on UNINDEXED media_id!)
        conn.execute("DELETE FROM media_fts WHERE rowid = ?", (media_id,))
        if not row:
            return
        tag_rows = conn.execute(
            """
            SELECT t.name FROM tags t
            JOIN media_tags mt ON mt.tag_id = t.id
            WHERE mt.media_id = ?
            """,
            (media_id,),
        ).fetchall()
        tag_names = " ".join(r["name"] for r in tag_rows)
        conn.execute(
            """
            INSERT INTO media_fts (
                rowid, media_id, filename, dir_path, place_display, place_aliases_en,
                camera_model, lens_model, tag_names
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                row["id"],
                row["id"],
                row["filename"] or "",
                row["dir_path"] or "",
                row["place_display"] or "",
                row["place_aliases_en"] or "",
                row["camera_model"] or "",
                row["lens_model"] or "",
                tag_names,
            ),
        )

    def db_size_bytes(self) -> int:
        total = 0
        for suffix in ("", "-wal", "-shm"):
            p = Path(str(self.db_path) + suffix)
            if p.exists():
                total += p.stat().st_size
        return total
