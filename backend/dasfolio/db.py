"""SQLite WAL database layer with single-writer serialization, FTS5, and online backup."""

from __future__ import annotations

import json
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from .album_rules import AlbumSync, SCHEMA as ALBUM_SCHEMA
from .face_directory import CANDIDATE_LIMIT, FaceDirectory, SCHEMA as DIRECTORY_SCHEMA
from .face_history import FACE_HISTORY_SCHEMA, backfill_existing_prototypes
from .query_cache import ALL_DOMAINS, DomainQueryCache, DomainRevisionTracker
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
    mobile_backup_base_rel_path TEXT,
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
    aesthetic_score REAL,
    hidden INTEGER NOT NULL DEFAULT 0,
    exclude_from_cover INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(storage_id, rel_path)
);

-- A custom caption must survive geocoding and rescans without altering GPS.
CREATE TABLE IF NOT EXISTS media_place_overrides (
    media_id INTEGER PRIMARY KEY REFERENCES media_items(id) ON DELETE CASCADE,
    label TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS preserve_custom_place
AFTER UPDATE OF place_display ON media_items
WHEN EXISTS (SELECT 1 FROM media_place_overrides WHERE media_id=NEW.id AND label IS NOT NEW.place_display)
BEGIN
    UPDATE media_items SET place_display=(SELECT label FROM media_place_overrides WHERE media_id=NEW.id)
    WHERE id=NEW.id;
END;

CREATE INDEX IF NOT EXISTS idx_media_timeline ON media_items(captured_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_media_storage_dir ON media_items(storage_id, dir_path);
CREATE INDEX IF NOT EXISTS idx_media_pair_lookup ON media_items(storage_id, dir_path, stem);
CREATE INDEX IF NOT EXISTS idx_media_pair_group ON media_items(pair_group_id);
CREATE INDEX IF NOT EXISTS idx_media_fast_hash ON media_items(fast_hash, file_size);
CREATE INDEX IF NOT EXISTS idx_media_storage_missing_sha ON media_items(storage_id, is_missing, full_sha256, file_size);
CREATE INDEX IF NOT EXISTS idx_media_timeline_desc ON media_items(
    CASE WHEN date_source = 'mtime' OR captured_at IS NULL OR captured_at = '' THEN '' ELSE captured_at END DESC,
    id DESC
) WHERE is_missing = 0 AND hidden = 0;
CREATE INDEX IF NOT EXISTS idx_media_timeline_asc ON media_items(
    CASE WHEN date_source = 'mtime' OR captured_at IS NULL OR captured_at = '' THEN '~' ELSE captured_at END ASC,
    id ASC
) WHERE is_missing = 0 AND hidden = 0;
CREATE INDEX IF NOT EXISTS idx_media_full_sha ON media_items(full_sha256);
CREATE INDEX IF NOT EXISTS idx_media_pending_sha_size ON media_items(file_size) WHERE is_missing = 0 AND full_sha256 IS NULL;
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

CREATE TABLE IF NOT EXISTS album_categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    name_norm TEXT NOT NULL UNIQUE,
    color TEXT NOT NULL DEFAULT '#0A84FF',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS album_category_links (
    album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    category_id INTEGER NOT NULL REFERENCES album_categories(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (album_id, category_id)
);

CREATE INDEX IF NOT EXISTS idx_album_cat_links_cat ON album_category_links(category_id, album_id);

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

CREATE TABLE IF NOT EXISTS original_mutation_journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    media_id INTEGER NOT NULL,
    storage_id INTEGER NOT NULL,
    rel_path TEXT NOT NULL,
    backup_name TEXT NOT NULL,
    old_sha256 TEXT NOT NULL,
    new_sha256 TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL
);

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

-- Phase 2 AI Readiness Tables (Face Re-ID + SigLIP 2 Scene Queue + Opt-in Pet Re-ID)
CREATE TABLE IF NOT EXISTS people (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    name_norm TEXT,
    entity_type TEXT NOT NULL DEFAULT 'person' CHECK(entity_type IN ('person', 'cat', 'dog')),
    cover_face_id INTEGER,
    hidden INTEGER NOT NULL DEFAULT 0,
    is_group INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS face_detections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    media_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
    entity_type TEXT NOT NULL DEFAULT 'person' CHECK(entity_type IN ('person', 'cat', 'dog')),
    bbox_x REAL NOT NULL,
    bbox_y REAL NOT NULL,
    bbox_w REAL NOT NULL,
    bbox_h REAL NOT NULL,
    body_bbox_x REAL,
    body_bbox_y REAL,
    body_bbox_w REAL,
    body_bbox_h REAL,
    crop_source TEXT NOT NULL DEFAULT 'face',
    has_landmarks INTEGER NOT NULL DEFAULT 1,
    det_score REAL NOT NULL DEFAULT 0.0,
    blur_score REAL,
    pose_yaw REAL,
    quality_pass INTEGER NOT NULL DEFAULT 1,
    person_id INTEGER REFERENCES people(id) ON DELETE SET NULL,
    match_state TEXT NOT NULL DEFAULT 'unassigned',
    match_score REAL,
    margin_score REAL,
    embedding_blob BLOB,
    embedding_space TEXT,
    embedding_dim INTEGER,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_face_det_media ON face_detections(media_id);
CREATE INDEX IF NOT EXISTS idx_face_det_media_quality_match ON face_detections(media_id, match_state) WHERE quality_pass = 1;
CREATE INDEX IF NOT EXISTS idx_face_det_person ON face_detections(person_id, match_state);
CREATE INDEX IF NOT EXISTS idx_face_det_person_media ON face_detections(person_id, match_state, media_id);

CREATE TABLE IF NOT EXISTS face_prototypes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    face_id INTEGER NOT NULL REFERENCES face_detections(id) ON DELETE CASCADE,
    is_primary INTEGER NOT NULL DEFAULT 0,
    added_by TEXT NOT NULL DEFAULT 'user',
    outlier_dismissed INTEGER NOT NULL DEFAULT 0,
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

CREATE TABLE IF NOT EXISTS ai_pet_media_state (
    media_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
    species TEXT NOT NULL CHECK(species IN ('cat', 'dog')),
    stage TEXT NOT NULL DEFAULT 'pending' CHECK(stage IN ('pending', 'done', 'error')),
    model_id TEXT,
    embedding_space TEXT,
    source_kind TEXT,
    min_confidence REAL,
    min_box_ratio REAL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (media_id, species)
);

CREATE INDEX IF NOT EXISTS idx_ai_pet_state_species_stage
    ON ai_pet_media_state(species, stage, media_id);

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

-- Mobile Auto Photo Backup (Step 2.1): storage inventory completeness, chunked upload claims,
-- persistent post-upload indexing queue, and incremental presence revision log.
CREATE TABLE IF NOT EXISTS storage_inventory_state (
    storage_id INTEGER PRIMARY KEY REFERENCES storages(id) ON DELETE CASCADE,
    inventory_generation INTEGER NOT NULL DEFAULT 0,
    inventory_complete INTEGER NOT NULL DEFAULT 0,
    last_successful_inventory_at TEXT,
    inventory_error_count INTEGER NOT NULL DEFAULT 0,
    verified_volume_identity TEXT,
    supports_rename_excl INTEGER,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS backup_uploads (
    upload_id TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
    file_size INTEGER NOT NULL CHECK(file_size > 0),
    catalog_epoch INTEGER NOT NULL,
    principal_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    storage_id INTEGER NOT NULL REFERENCES storages(id) ON DELETE CASCADE,
    volume_identity TEXT NOT NULL,
    root_identity TEXT NOT NULL,
    target_subdir TEXT NOT NULL,
    original_filename TEXT NOT NULL,
    resource_type TEXT NOT NULL DEFAULT 'primary' CHECK(resource_type IN ('primary','live_video')),
    live_group_id TEXT,
    captured_local_yymmdd TEXT,
    captured_at_ms INTEGER,
    source_mtime_ms INTEGER,
    tmp_rel_path TEXT NOT NULL,
    publish_candidate_rel_path TEXT,
    accepted_offset INTEGER NOT NULL DEFAULT 0,
    chunk_size INTEGER NOT NULL DEFAULT 8388608,
    lease_generation INTEGER NOT NULL DEFAULT 1,
    phase TEXT NOT NULL CHECK(phase IN ('reserved','receiving','publishing','committed','aborted')),
    committed_media_id INTEGER REFERENCES media_items(id) ON DELETE SET NULL,
    committed_rel_path TEXT,
    lease_until INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_backup_uploads_active_claim
ON backup_uploads(sha256, file_size)
WHERE phase IN ('reserved', 'receiving', 'publishing');

CREATE INDEX IF NOT EXISTS idx_backup_uploads_device_phase
ON backup_uploads(device_id, phase, lease_until);

CREATE TABLE IF NOT EXISTS backup_index_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    storage_id INTEGER NOT NULL REFERENCES storages(id) ON DELETE CASCADE,
    media_id INTEGER REFERENCES media_items(id) ON DELETE CASCADE,
    rel_path TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','processing','done','failed')),
    lease_until INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_backup_index_queue_state
ON backup_index_queue(state, storage_id, id);

CREATE TABLE IF NOT EXISTS backup_presence_events (
    revision INTEGER PRIMARY KEY AUTOINCREMENT,
    media_id INTEGER NOT NULL,
    storage_id INTEGER NOT NULL,
    event_type TEXT NOT NULL CHECK(event_type IN ('sha_confirmed','indexed','deleted','missing','group_changed','storage_state')),
    file_size INTEGER,
    full_sha256 TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_backup_presence_events_media
ON backup_presence_events(media_id, revision DESC);
"""


def utcnow_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class Database:
    """Thread-safe SQLite manager with WAL mode and serialized write lock."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path).expanduser().resolve()
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._write_lock = threading.RLock()
        self.reid_lock = threading.Lock()
        self.revisions = DomainRevisionTracker()
        self.query_cache = DomainQueryCache(self.revisions, maxsize=64)
        self.album_sync = AlbumSync(self)
        self.photo_stacks = PhotoStacks(self)
        self.face_directory = FaceDirectory(self)
        self._init_schema()

    def invalidate_caches(self, *domains: str) -> None:
        if domains:
            self.revisions.bump(*domains)
        else:
            self.revisions.reset_all()
            self.query_cache.clear()

    def start_background(self, state):
        self.face_directory.start(state)
        self.photo_stacks.start(state)
        self.album_sync.start(state)

    def checkpoint_wal_passive(self) -> tuple[int, int, int] | None:
        """Run a non-blocking PASSIVE WAL checkpoint."""
        try:
            conn = self._connect(readonly=False)
            try:
                row = conn.execute("PRAGMA wal_checkpoint(PASSIVE)").fetchone()
                if row is not None:
                    return (int(row[0]), int(row[1]), int(row[2]))
                return None
            finally:
                conn.close()
        except Exception:
            return None

    def checkpoint_wal_truncate(
        self,
        timeout_ms: int = 500,
        skip_if_busy: bool = False,
    ) -> tuple[int, int, int] | None:
        """Checkpoint and truncate the -wal file back to 0 bytes when no long reader blocks it."""
        acquired = (
            self._write_lock.acquire(blocking=False)
            if skip_if_busy
            else self._write_lock.acquire(timeout=max(0.05, timeout_ms / 1000.0))
        )
        if not acquired:
            return None
        try:
            conn = self._connect(readonly=False, busy_timeout_ms=max(50, int(timeout_ms)))
            try:
                row = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
                if row is not None:
                    return (int(row[0]), int(row[1]), int(row[2]))
                return None
            finally:
                conn.close()
        except Exception:
            return None
        finally:
            self._write_lock.release()

    def stop_background(self):
        albums = self.album_sync.stop()
        directory = self.face_directory.stop()
        return self.photo_stacks.stop() and directory and albums

    def _connect(self, readonly: bool = False, busy_timeout_ms: int = 10000) -> sqlite3.Connection:
        timeout_sec = max(0.05, busy_timeout_ms / 1000.0)
        if readonly and self.db_path.exists():
            uri = f"file:{self.db_path}?mode=ro"
            conn = sqlite3.connect(uri, uri=True, timeout=timeout_sec, check_same_thread=False)
        else:
            conn = sqlite3.connect(str(self.db_path), timeout=timeout_sec, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.create_function("dasfolio_contains_any", 2, dasfolio_contains_any)
        conn.execute(f"PRAGMA busy_timeout = {max(50, int(busy_timeout_ms))}")
        conn.execute("PRAGMA foreign_keys = ON")
        if not readonly:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute("PRAGMA synchronous = NORMAL")
            conn.execute("PRAGMA journal_size_limit = 67108864")
        return conn

    def _init_schema(self) -> None:
        with self._write_lock:
            conn = self._connect(readonly=False)
            try:
                conn.executescript(SCHEMA_SQL + STACK_SCHEMA + DIRECTORY_SCHEMA + ALBUM_SCHEMA + FACE_HISTORY_SCHEMA)
                # A larger candidate pool needs a new snapshot, not a library rescan.
                conn.execute("BEGIN IMMEDIATE")
                columns = {r["name"] for r in conn.execute("PRAGMA table_info(face_directory_state)")}
                if "candidate_limit" not in columns:
                    conn.execute("ALTER TABLE face_directory_state ADD COLUMN candidate_limit INTEGER DEFAULT 0")
                storage_cols = {r["name"] for r in conn.execute("PRAGMA table_info(storages)")}
                if "mobile_backup_base_rel_path" not in storage_cols:
                    conn.execute("ALTER TABLE storages ADD COLUMN mobile_backup_base_rel_path TEXT")
                media_cols = {r["name"] for r in conn.execute("PRAGMA table_info(media_items)")}
                if "aesthetic_score" not in media_cols:
                    conn.execute("ALTER TABLE media_items ADD COLUMN aesthetic_score REAL")
                if "exclude_from_cover" not in media_cols:
                    conn.execute(
                        "ALTER TABLE media_items ADD COLUMN exclude_from_cover INTEGER NOT NULL DEFAULT 0"
                    )
                people_cols = {r["name"] for r in conn.execute("PRAGMA table_info(people)")}
                if "is_group" not in people_cols:
                    conn.execute("ALTER TABLE people ADD COLUMN is_group INTEGER NOT NULL DEFAULT 0")
                    conn.execute("UPDATE face_directory_state SET dirty=1 WHERE id=1")
                if "entity_type" not in people_cols:
                    conn.execute(
                        "ALTER TABLE people ADD COLUMN entity_type TEXT NOT NULL DEFAULT 'person' CHECK(entity_type IN ('person', 'cat', 'dog'))"
                    )
                    conn.execute("UPDATE face_directory_state SET dirty=1 WHERE id=1")
                if "name_norm" not in people_cols:
                    conn.execute("ALTER TABLE people ADD COLUMN name_norm TEXT")
                    conn.execute("UPDATE face_directory_state SET dirty=1 WHERE id=1")

                face_cols = {r["name"] for r in conn.execute("PRAGMA table_info(face_detections)")}
                for col_name, col_ddl in (
                    ("entity_type", "TEXT NOT NULL DEFAULT 'person' CHECK(entity_type IN ('person', 'cat', 'dog'))"),
                    ("body_bbox_x", "REAL"),
                    ("body_bbox_y", "REAL"),
                    ("body_bbox_w", "REAL"),
                    ("body_bbox_h", "REAL"),
                    ("crop_source", "TEXT NOT NULL DEFAULT 'face'"),
                    ("has_landmarks", "INTEGER NOT NULL DEFAULT 1"),
                    ("embedding_space", "TEXT"),
                    ("embedding_dim", "INTEGER"),
                ):
                    if col_name not in face_cols:
                        conn.execute(f"ALTER TABLE face_detections ADD COLUMN {col_name} {col_ddl}")
                        conn.execute("UPDATE face_directory_state SET dirty=1 WHERE id=1")

                proto_cols = {r["name"] for r in conn.execute("PRAGMA table_info(face_prototypes)")}
                if "outlier_dismissed" not in proto_cols:
                    conn.execute("ALTER TABLE face_prototypes ADD COLUMN outlier_dismissed INTEGER NOT NULL DEFAULT 0")
                    conn.execute("DROP TRIGGER IF EXISTS directory_face_prototypes_UPDATE")
                    conn.execute(
                        """
                        CREATE TRIGGER IF NOT EXISTS directory_face_prototypes_UPDATE
                        AFTER UPDATE OF person_id,face_id,outlier_dismissed ON face_prototypes
                        WHEN (OLD.person_id IS NOT NEW.person_id OR OLD.face_id IS NOT NEW.face_id OR OLD.outlier_dismissed IS NOT NEW.outlier_dismissed)
                        BEGIN
                            UPDATE face_directory_state SET dirty=1 WHERE id=1 AND dirty<>1;
                        END;
                        """
                    )
                    conn.execute("UPDATE face_directory_state SET dirty=1 WHERE id=1")

                # Backfill people.name_norm safely (merging any legacy same-name visible duplicates first)
                import unicodedata

                existing_people = conn.execute(
                    """
                    SELECT p.id, p.name, p.name_norm, p.entity_type, p.cover_face_id, p.hidden,
                           (SELECT COUNT(*) FROM face_detections f WHERE f.person_id = p.id) AS face_cnt
                    FROM people p
                    ORDER BY face_cnt DESC, p.id ASC
                    """
                ).fetchall()
                seen_visible_norm: dict[str, tuple[int, str, int | None]] = {}
                now_norm = utcnow_iso()
                for pr in existing_people:
                    pid = int(pr["id"])
                    clean_name = unicodedata.normalize("NFC", str(pr["name"] or "")).strip()
                    norm_key = clean_name.casefold()
                    etype = str(pr["entity_type"] or "person")
                    is_hidden = int(pr["hidden"] or 0) != 0
                    if not is_hidden and norm_key:
                        prev = seen_visible_norm.get(norm_key)
                        if prev is not None and prev[1] == etype:
                            primary_id, _pet, primary_cover = prev
                            if not primary_cover and pr["cover_face_id"]:
                                conn.execute(
                                    "UPDATE people SET cover_face_id = ?, updated_at = ? WHERE id = ?",
                                    (pr["cover_face_id"], now_norm, primary_id),
                                )
                                seen_visible_norm[norm_key] = (primary_id, etype, int(pr["cover_face_id"]))
                            conn.execute(
                                "UPDATE face_detections SET person_id = ? WHERE person_id = ?",
                                (primary_id, pid),
                            )
                            conn.execute(
                                """
                                INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, outlier_dismissed, created_at)
                                SELECT ?, face_id, 0, added_by, COALESCE(outlier_dismissed, 0), created_at
                                FROM face_prototypes WHERE person_id = ?
                                ON CONFLICT(person_id, face_id) DO UPDATE SET
                                    outlier_dismissed = MAX(outlier_dismissed, excluded.outlier_dismissed)
                                """,
                                (primary_id, pid),
                            )
                            conn.execute("DELETE FROM people WHERE id = ?", (pid,))
                            continue
                        if prev is not None:
                            # Cross-species duplicate in malformed DB: disambiguate safely without colliding
                            base_name = clean_name
                            cand_name = f"{base_name} ({etype}#{pid})"
                            cand_norm = cand_name.casefold()
                            suffix_n = 2
                            while cand_norm in seen_visible_norm:
                                cand_name = f"{base_name} ({etype}#{pid}-{suffix_n})"
                                cand_norm = cand_name.casefold()
                                suffix_n += 1
                            clean_name = cand_name
                            norm_key = cand_norm
                            conn.execute(
                                "UPDATE people SET name = ?, name_norm = ?, updated_at = ? WHERE id = ?",
                                (clean_name, norm_key, now_norm, pid),
                            )
                        elif pr["name_norm"] != norm_key:
                            conn.execute(
                                "UPDATE people SET name_norm = ? WHERE id = ?",
                                (norm_key, pid),
                            )
                        seen_visible_norm[norm_key] = (
                            pid,
                            etype,
                            int(pr["cover_face_id"]) if pr["cover_face_id"] is not None else None,
                        )
                    elif pr["name_norm"] != (norm_key or None):
                        conn.execute(
                            "UPDATE people SET name_norm = ? WHERE id = ?",
                            (norm_key or None, pid),
                        )

                # Post-migration indexes & DB-level cross-species + immutability integrity triggers
                # Executed via conn.execute() inside the active BEGIN IMMEDIATE transaction (never executescript!)
                for ddl_stmt in (
                    """CREATE INDEX IF NOT EXISTS idx_people_entity_type
                        ON people(entity_type, hidden)""",
                    """CREATE UNIQUE INDEX IF NOT EXISTS idx_people_visible_name_norm
                        ON people(name_norm)
                        WHERE hidden = 0 AND name_norm IS NOT NULL AND name_norm != ''""",
                    """CREATE INDEX IF NOT EXISTS idx_face_det_entity_match
                        ON face_detections(entity_type, match_state, person_id)""",
                    """CREATE INDEX IF NOT EXISTS idx_face_proposal_entity_rank
                        ON face_detections(entity_type, quality_pass DESC, det_score DESC, id)
                        WHERE match_state = 'unassigned' AND person_id IS NULL AND embedding_blob IS NOT NULL""",
                    "DROP TRIGGER IF EXISTS directory_face_detections_UPDATE",
                    """CREATE TRIGGER directory_face_detections_UPDATE
                    AFTER UPDATE OF media_id,entity_type,match_state,person_id,embedding_blob,embedding_space,quality_pass,det_score,blur_score,pose_yaw,bbox_x,bbox_y,bbox_w,bbox_h ON face_detections
                    WHEN (
                        OLD.media_id IS NOT NEW.media_id OR OLD.entity_type IS NOT NEW.entity_type
                        OR OLD.match_state IS NOT NEW.match_state OR OLD.person_id IS NOT NEW.person_id
                        OR OLD.embedding_blob IS NOT NEW.embedding_blob OR OLD.embedding_space IS NOT NEW.embedding_space
                        OR OLD.quality_pass IS NOT NEW.quality_pass OR OLD.det_score IS NOT NEW.det_score
                        OR OLD.blur_score IS NOT NEW.blur_score OR OLD.pose_yaw IS NOT NEW.pose_yaw
                        OR OLD.bbox_x IS NOT NEW.bbox_x OR OLD.bbox_y IS NOT NEW.bbox_y
                        OR OLD.bbox_w IS NOT NEW.bbox_w OR OLD.bbox_h IS NOT NEW.bbox_h
                    )
                    BEGIN
                        UPDATE face_directory_state SET dirty=1 WHERE id=1 AND dirty<>1;
                    END""",
                    "DROP TRIGGER IF EXISTS directory_people_UPDATE",
                    """CREATE TRIGGER directory_people_UPDATE
                    AFTER UPDATE OF name,name_norm,entity_type,cover_face_id,hidden,is_group,updated_at ON people
                    WHEN (
                        OLD.name IS NOT NEW.name OR OLD.name_norm IS NOT NEW.name_norm
                        OR OLD.entity_type IS NOT NEW.entity_type OR OLD.cover_face_id IS NOT NEW.cover_face_id
                        OR OLD.hidden IS NOT NEW.hidden OR OLD.is_group IS NOT NEW.is_group
                        OR OLD.updated_at IS NOT NEW.updated_at
                    )
                    BEGIN
                        UPDATE face_directory_state SET dirty=1 WHERE id=1 AND dirty<>1;
                    END""",
                    """CREATE TRIGGER IF NOT EXISTS enforce_people_entity_immutable
                    BEFORE UPDATE OF entity_type ON people
                    WHEN OLD.entity_type != NEW.entity_type
                    BEGIN
                        SELECT RAISE(ABORT, 'entity_type is immutable');
                    END""",
                    "DROP TRIGGER IF EXISTS enforce_face_entity_immutable",
                    """CREATE TRIGGER enforce_face_entity_immutable
                    BEFORE UPDATE OF entity_type ON face_detections
                    WHEN OLD.entity_type != NEW.entity_type
                     AND NOT (OLD.entity_type IN ('cat', 'dog') AND NEW.entity_type IN ('cat', 'dog'))
                    BEGIN
                        SELECT RAISE(ABORT, 'entity_type is immutable');
                    END""",
                    "DROP TRIGGER IF EXISTS enforce_people_name_norm_insert",
                    "DROP TRIGGER IF EXISTS enforce_people_name_norm_update",
                    """CREATE TRIGGER enforce_people_name_norm_insert
                    BEFORE INSERT ON people
                    WHEN NEW.hidden = 0 AND trim(COALESCE(NEW.name, '')) = ''
                    BEGIN
                        SELECT RAISE(ABORT, 'visible people require non-empty name');
                    END""",
                    """CREATE TRIGGER enforce_people_name_norm_update
                    BEFORE UPDATE OF name, name_norm, hidden ON people
                    WHEN NEW.hidden = 0 AND trim(COALESCE(NEW.name, '')) = ''
                    BEGIN
                        SELECT RAISE(ABORT, 'visible people require non-empty name');
                    END""",
                    """CREATE TRIGGER IF NOT EXISTS autofill_people_name_norm_insert
                    AFTER INSERT ON people
                    WHEN NEW.hidden = 0 AND (NEW.name_norm IS NULL OR trim(NEW.name_norm) = '')
                    BEGIN
                        UPDATE people SET name_norm = lower(trim(NEW.name)) WHERE id = NEW.id;
                    END""",
                    """CREATE TRIGGER IF NOT EXISTS autofill_people_name_norm_update
                    AFTER UPDATE OF name, name_norm, hidden ON people
                    WHEN NEW.hidden = 0 AND (NEW.name_norm IS NULL OR trim(NEW.name_norm) = '')
                    BEGIN
                        UPDATE people SET name_norm = lower(trim(NEW.name)) WHERE id = NEW.id;
                    END""",
                    """CREATE TRIGGER IF NOT EXISTS enforce_face_person_entity_insert
                    BEFORE INSERT ON face_detections
                    WHEN NEW.person_id IS NOT NULL
                     AND COALESCE((SELECT entity_type FROM people WHERE id = NEW.person_id), '') != NEW.entity_type
                    BEGIN
                        SELECT RAISE(ABORT, 'entity_type mismatch between face_detections and people');
                    END""",
                    """CREATE TRIGGER IF NOT EXISTS enforce_face_person_entity_update
                    BEFORE UPDATE OF person_id, entity_type ON face_detections
                    WHEN NEW.person_id IS NOT NULL
                     AND COALESCE((SELECT entity_type FROM people WHERE id = NEW.person_id), '') != NEW.entity_type
                    BEGIN
                        SELECT RAISE(ABORT, 'entity_type mismatch between face_detections and people');
                    END""",
                    """CREATE TRIGGER IF NOT EXISTS enforce_prototype_entity_insert
                    BEFORE INSERT ON face_prototypes
                    WHEN COALESCE((SELECT entity_type FROM people WHERE id = NEW.person_id), '')
                      != COALESCE((SELECT entity_type FROM face_detections WHERE id = NEW.face_id), '')
                    BEGIN
                        SELECT RAISE(ABORT, 'entity_type mismatch in face_prototypes');
                    END""",
                    """CREATE TRIGGER IF NOT EXISTS enforce_prototype_entity_update
                    BEFORE UPDATE OF person_id, face_id ON face_prototypes
                    WHEN COALESCE((SELECT entity_type FROM people WHERE id = NEW.person_id), '')
                      != COALESCE((SELECT entity_type FROM face_detections WHERE id = NEW.face_id), '')
                    BEGIN
                        SELECT RAISE(ABORT, 'entity_type mismatch in face_prototypes');
                    END""",
                    """CREATE TRIGGER IF NOT EXISTS enforce_people_cover_entity_insert
                    BEFORE INSERT ON people
                    WHEN NEW.cover_face_id IS NOT NULL
                     AND COALESCE((SELECT entity_type FROM face_detections WHERE id = NEW.cover_face_id), '') != NEW.entity_type
                    BEGIN
                        SELECT RAISE(ABORT, 'entity_type mismatch in people.cover_face_id');
                    END""",
                    """CREATE TRIGGER IF NOT EXISTS enforce_people_cover_entity_update
                    BEFORE UPDATE OF cover_face_id, entity_type ON people
                    WHEN NEW.cover_face_id IS NOT NULL
                     AND COALESCE((SELECT entity_type FROM face_detections WHERE id = NEW.cover_face_id), '') != NEW.entity_type
                    BEGIN
                        SELECT RAISE(ABORT, 'entity_type mismatch in people.cover_face_id');
                    END""",
                ):
                    conn.execute(ddl_stmt)
                # Seed storage_inventory_state once for pre-existing storages that already completed indexing
                now_seed = utcnow_iso()
                conn.execute(
                    """
                    INSERT OR IGNORE INTO storage_inventory_state (
                        storage_id, inventory_generation, inventory_complete,
                        last_successful_inventory_at, inventory_error_count, updated_at
                    )
                    SELECT s.id, 1, 1, COALESCE(s.last_synced_at, s.updated_at), 0, ?
                    FROM storages s
                    WHERE s.last_synced_at IS NOT NULL
                       OR EXISTS (
                           SELECT 1 FROM media_items m
                           WHERE m.storage_id = s.id AND m.is_missing = 0
                       )
                    """,
                    (now_seed,),
                )
                conn.execute("UPDATE face_directory_state SET dirty=1, candidate_limit=? WHERE candidate_limit<>?",
                             (CANDIDATE_LIMIT, CANDIDATE_LIMIT))
                conn.commit()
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
                conn.execute("BEGIN IMMEDIATE")
                conn.execute("CREATE TABLE IF NOT EXISTS catalog_migrations (name TEXT PRIMARY KEY)")
                if conn.execute("INSERT OR IGNORE INTO catalog_migrations VALUES ('direct_folder_date_v1')").rowcount:
                    now = utcnow_iso()
                    rows = conn.execute("""SELECT id,rel_path,captured_at,date_source FROM media_items
                                         WHERE date_source='folder'""").fetchall()
                    for row in rows:
                        if self.correct_folder_date(conn, row, now):
                            self.refresh_fts_for_media(conn, row["id"])
                if conn.execute("INSERT OR IGNORE INTO catalog_migrations VALUES ('face_action_history_backfill_v1')").rowcount:
                    backfill_existing_prototypes(conn)
                if conn.execute("INSERT OR IGNORE INTO catalog_migrations VALUES ('pet_entity_embedding_provenance_v1')").rowcount:
                    from .ai_models import embedding_space_for_model

                    face_mid_row = conn.execute(
                        "SELECT value_json FROM app_settings WHERE key = 'face_model_id'"
                    ).fetchone()
                    active_face_model = "buffalo_l"
                    if face_mid_row:
                        try:
                            active_face_model = str(json.loads(face_mid_row["value_json"]) or "buffalo_l")
                        except Exception:
                            active_face_model = "buffalo_l"
                    face_space = embedding_space_for_model("face", active_face_model)
                    # Clear ignored blobs so legacy pre-switch ignored faces cannot restore stale vectors on undo
                    conn.execute(
                        """
                        UPDATE face_detections
                        SET embedding_blob = NULL, embedding_space = NULL, embedding_dim = NULL
                        WHERE match_state = 'ignored'
                        """
                    )
                    # Only stamp finite, nonzero-norm 512-dim ArcFace blobs; quarantine invalid or non-512 blobs
                    import numpy as _np

                    legacy_rows = conn.execute(
                        """
                        SELECT id, media_id, embedding_blob
                        FROM face_detections
                        WHERE entity_type = 'person'
                          AND match_state != 'ignored'
                          AND embedding_blob IS NOT NULL
                          AND embedding_space IS NULL
                        """
                    ).fetchall()
                    valid_fids: list[tuple[str, int]] = []
                    invalid_fids: list[tuple[int]] = []
                    invalid_mids: set[int] = set()
                    for lr in legacy_rows:
                        blob = lr["embedding_blob"]
                        ok_blob = False
                        if isinstance(blob, (bytes, bytearray, memoryview)) and len(blob) == 2048:
                            vec = _np.frombuffer(blob, dtype=_np.float32)
                            if vec.size == 512 and bool(_np.all(_np.isfinite(vec))):
                                norm = float(_np.linalg.norm(vec))
                                if _np.isfinite(norm) and norm > 1e-6:
                                    ok_blob = True
                        if ok_blob:
                            valid_fids.append((face_space, int(lr["id"])))
                        else:
                            invalid_fids.append((int(lr["id"]),))
                            invalid_mids.add(int(lr["media_id"]))
                    if valid_fids:
                        conn.executemany(
                            "UPDATE face_detections SET embedding_space = ?, embedding_dim = 512 WHERE id = ?",
                            valid_fids,
                        )
                    if invalid_fids:
                        conn.executemany(
                            "UPDATE face_detections SET embedding_blob = NULL, embedding_space = NULL, embedding_dim = NULL WHERE id = ?",
                            invalid_fids,
                        )
                        conn.executemany(
                            "UPDATE ai_media_state SET face_stage = 'pending' WHERE media_id = ?",
                            [(m,) for m in invalid_mids],
                        )
                    conn.execute("UPDATE face_directory_state SET dirty=1 WHERE id=1")
                conn.commit()
            finally:
                conn.close()

    def correct_folder_date(self, conn, row, now, *, moved=False, enabled=True):
        """Reconcile path estimates without accessing the source volume."""
        from .media_utils import direct_folder_date, path_date

        if row["date_source"] not in (None, "folder", "filename", "mtime"):
            return False
        if moved:
            day, source = path_date(row["rel_path"]) if enabled else (None, None)
        else:
            day = direct_folder_date(row["rel_path"])
            source = "folder" if day else None
        stamp = day.isoformat() if day else None
        if row["date_source"] == source and row["captured_at"] == stamp:
            return False
        mid = row["id"]
        year, month, number = (day.year, day.month, day.day) if day else (None, None, None)
        conn.execute("""UPDATE media_items SET captured_at=?, date_source=?, capture_year=?,
                     capture_month=?, capture_day=?, updated_at=? WHERE id=?""",
                     (stamp, source, year, month, number, now, mid))
        conn.execute("""DELETE FROM media_tags WHERE media_id=? AND source='auto'
                     AND tag_id IN (SELECT id FROM tags WHERE category='date')""", (mid,))
        self.attach_date_tags(conn, mid, year, month)
        return True

    @contextmanager
    def read(self) -> Iterator[sqlite3.Connection]:
        conn = self._connect(readonly=True)
        try:
            yield conn
        finally:
            conn.close()

    @contextmanager
    def write(self, domains: tuple[str, ...] | None = None) -> Iterator[sqlite3.Connection]:
        with self._write_lock:
            conn = self._connect(readonly=False)
            try:
                yield conn
                changes = conn.total_changes
                conn.commit()
                if changes > 0:
                    if domains is None:
                        self.revisions.bump(*ALL_DOMAINS)
                    elif domains:
                        self.revisions.bump(*domains)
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

    def save_runtime_settings(
        self,
        updates: dict[str, Any],
        *,
        allow_model_ids: bool = False,
    ) -> RuntimeSettings:
        """Atomically read, merge, validate, and persist runtime settings inside a single write lock.

        Model ID keys are excluded unless allow_model_ids=True so concurrent ordinary settings writes
        can never silently overwrite an atomic /api/ai/models/switch transaction.
        """
        _model_keys = {"face_model_id", "scene_model_id", "geo_model_id", "pet_model_id"}
        safe_updates = (
            dict(updates)
            if allow_model_ids
            else {k: v for k, v in updates.items() if k not in _model_keys}
        )
        defaults = RuntimeSettings().model_dump()
        now = utcnow_iso()
        with self.write() as conn:
            rows = conn.execute("SELECT key, value_json FROM app_settings").fetchall()
            stored: dict[str, Any] = {}
            for row in rows:
                try:
                    stored[row["key"]] = json.loads(row["value_json"])
                except Exception:
                    pass
            current = RuntimeSettings(**merge_settings_dict(defaults, stored)).model_dump()
            merged = merge_settings_dict(current, safe_updates)
            validated = RuntimeSettings(**merged)
            validated_dump = validated.model_dump()
            keys_to_write = (
                validated_dump.keys()
                if allow_model_ids
                else [k for k in validated_dump.keys() if k not in _model_keys]
            )
            for k in keys_to_write:
                conn.execute(
                    """
                    INSERT INTO app_settings (key, value_json, updated_at)
                    VALUES (?, ?, ?)
                    ON CONFLICT(key) DO UPDATE SET
                        value_json = excluded.value_json,
                        updated_at = excluded.updated_at
                    """,
                    (k, json.dumps(validated_dump[k], ensure_ascii=False), now),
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

    def attach_date_tags(self, conn, mid, year, month):
        if year:
            self.attach_tag(conn, mid, f"{year}년", "date", "auto")
            if month:
                self.attach_tag(conn, mid, f"{year}-{month:02d}", "date", "auto")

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
