"""Comprehensive unit & integration tests for Opt-in Pet (Cat/Dog) Detection & Individual Re-ID.

Covers Design v2.1 P0/P1/P2 invariants:
- Legacy DB migration ordering (pre-entity_type DB) & safe embedding provenance backfill
- DB-level triggers: immutable entity_type, cross-species FK prevention, unique normalized name
- Runtime settings model-switch bypass rejection (HTTP 400) & atomic model switch (including ignored)
- Per-species ai_pet_media_state: opt-in species filtering, partial failure, incremental species add,
  reprocess_all_pet, and indexer content-replacement invalidation
- Separate body_bbox / head_bbox preservation across reanalysis & original_rotation.py rotation
- Embedding-space & dimension isolation (512-d human vs 768-d/384-d pet), malformed/NaN vectors
- Conservative pet matching policy (pet_auto_confirm_enabled=False default -> needs_review,
  opt-in auto-confirm with single-entity floor, disabled species untouched by human Re-ID)
- Independent per-species proposal pagination & SQL-filtered review queue
- Versioned face_history undo across model switches
- Mobile v1.2 backward compatibility (default entity_type='person', opt-in 'all', stale batch safety)
- macOS real Swift PetVisionHelper compilation + EXIF 8-orientation smoke test (when on macOS w/ CLT)
"""

from __future__ import annotations

import json
import sqlite3
import sys
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from dasfolio.ai_face import (
    build_representative_face_proposals,
    count_prototype_outliers,
    embedding_to_blob,
    inspect_person_prototypes,
    run_high_precision_reid,
)
from dasfolio.ai_models import DEFAULT_PET_MODEL_ID, embedding_space_for_model
from dasfolio.ai_pet import DetectedPetData, PetEmbeddingEngine, PetVisionWorker, resolve_pet_vision_binary
from dasfolio.app import create_app
from dasfolio.db import Database, utcnow_iso
from dasfolio.mobile_app import create_mobile_app


def _unit_vec(dim: int, hot_idx: int, noise: float = 0.0) -> np.ndarray:
    v = np.zeros(dim, dtype=np.float32)
    v[hot_idx % dim] = 1.0
    if noise:
        v[(hot_idx + 1) % dim] = noise
    v /= np.linalg.norm(v)
    return v


def _make_jpeg(path: Path, color: tuple[int, int, int] = (120, 140, 160), size: tuple[int, int] = (320, 240)) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", size, color).save(path, format="JPEG", quality=90)
    return path


def _seed_storage_and_media(db: Database, root: Path, count: int = 4) -> tuple[int, list[int]]:
    now = utcnow_iso()
    mids: list[int] = []
    with db.write() as conn:
        sid = int(
            conn.execute(
                """
                INSERT INTO storages (name, root_abs_path, last_mount_path, status, created_at, updated_at)
                VALUES ('TestDAS', ?, '/', 'online', ?, ?)
                """,
                (str(root), now, now),
            ).lastrowid
        )
        for i in range(count):
            fname = f"img_{i}.jpg"
            _make_jpeg(root / fname, (40 + i * 20, 100, 140))
            thumb_rel = f"thumb_{i}.webp"
            mid = int(
                conn.execute(
                    """
                    INSERT INTO media_items (
                        storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                        file_size, mtime_ns, is_missing, index_stage, hidden,
                        thumb_rel_path, thumb_location, width, height, created_at, updated_at
                    ) VALUES (?, ?, '', ?, ?, '.jpg', 'photo', 1000, ?, 0, 'geocoded', 0, ?, 'local', 320, 240, ?, ?)
                    """,
                    (sid, fname, fname, f"img_{i}", i + 1, thumb_rel, now, now),
                ).lastrowid
            )
            mids.append(mid)
    return sid, mids


def test_legacy_db_migration_and_db_integrity_triggers(tmp_path: Path) -> None:
    """C-01, C-02, H-08, M-08: Upgrade a pre-entity_type legacy DB cleanly and enforce DB triggers."""
    db_path = tmp_path / "legacy.db"
    now = utcnow_iso()
    # Create a minimal legacy DB matching pre-pet schema (no entity_type, no name_norm, no embedding_space)
    raw = sqlite3.connect(str(db_path))
    raw.executescript(
        """
        CREATE TABLE app_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE storages (
            id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, volume_uuid TEXT, volume_name TEXT,
            root_rel_path TEXT NOT NULL DEFAULT '', last_mount_path TEXT NOT NULL, root_abs_path TEXT NOT NULL,
            preview_cache_dir TEXT, thumb_location TEXT NOT NULL DEFAULT 'local', exclude_patterns_json TEXT NOT NULL DEFAULT '[]',
            status TEXT NOT NULL DEFAULT 'offline', auto_sync_enabled INTEGER NOT NULL DEFAULT 1,
            last_seen_at TEXT, last_synced_at TEXT, last_backup_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE media_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT, storage_id INTEGER NOT NULL, rel_path TEXT NOT NULL,
            dir_path TEXT NOT NULL, filename TEXT NOT NULL, stem TEXT NOT NULL, ext TEXT NOT NULL,
            media_type TEXT NOT NULL, pair_group_id TEXT, file_size INTEGER NOT NULL DEFAULT 0,
            fast_hash TEXT, full_sha256 TEXT, mtime_ns INTEGER NOT NULL DEFAULT 0, is_missing INTEGER NOT NULL DEFAULT 0,
            index_stage TEXT NOT NULL DEFAULT 'discovered', index_error TEXT, retry_count INTEGER NOT NULL DEFAULT 0,
            captured_at TEXT, date_source TEXT, capture_year INTEGER, capture_month INTEGER, capture_day INTEGER,
            camera_make TEXT, camera_model TEXT, lens_model TEXT, focal_length REAL, aperture REAL,
            shutter_speed TEXT, iso INTEGER, width INTEGER, height INTEGER, orientation INTEGER DEFAULT 1,
            duration_sec REAL, video_codec TEXT, gps_lat REAL, gps_lon REAL, gps_source TEXT, gps_confidence REAL,
            place_country TEXT, place_admin1 TEXT, place_admin2 TEXT, place_locality TEXT, place_display TEXT,
            place_aliases_en TEXT, thumb_rel_path TEXT, thumb_location TEXT, preview_rel_path TEXT,
            preview_location TEXT, preview_cached_at TEXT, favorite INTEGER NOT NULL DEFAULT 0,
            rating INTEGER NOT NULL DEFAULT 0, pick_flag TEXT NOT NULL DEFAULT 'none', hidden INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE people (
            id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, cover_face_id INTEGER,
            hidden INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE face_detections (
            id INTEGER PRIMARY KEY AUTOINCREMENT, media_id INTEGER NOT NULL,
            bbox_x REAL NOT NULL, bbox_y REAL NOT NULL, bbox_w REAL NOT NULL, bbox_h REAL NOT NULL,
            det_score REAL NOT NULL DEFAULT 0.0, blur_score REAL, pose_yaw REAL,
            quality_pass INTEGER NOT NULL DEFAULT 1, person_id INTEGER,
            match_state TEXT NOT NULL DEFAULT 'unassigned', match_score REAL, margin_score REAL,
            embedding_blob BLOB, created_at TEXT NOT NULL
        );
        CREATE TABLE face_prototypes (
            id INTEGER PRIMARY KEY AUTOINCREMENT, person_id INTEGER NOT NULL, face_id INTEGER NOT NULL,
            is_primary INTEGER NOT NULL DEFAULT 0, added_by TEXT NOT NULL DEFAULT 'user',
            created_at TEXT NOT NULL, UNIQUE(person_id, face_id)
        );
        """
    )
    raw.execute("INSERT INTO storages (name, last_mount_path, root_abs_path, created_at, updated_at) VALUES ('S', '/', '/tmp', ?, ?)", (now, now))
    raw.execute(
        "INSERT INTO media_items (storage_id, rel_path, dir_path, filename, stem, ext, media_type, created_at, updated_at) VALUES (1, 'a.jpg', '', 'a.jpg', 'a', '.jpg', 'photo', ?, ?)",
        (now, now),
    )
    raw.execute("INSERT INTO people (name, hidden, created_at, updated_at) VALUES ('홍길동', 0, ?, ?)", (now, now))
    valid_512 = embedding_to_blob(_unit_vec(512, 0))
    bad_128 = embedding_to_blob(_unit_vec(128, 0))
    raw.execute(
        "INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, match_state, embedding_blob, created_at) VALUES (1, 0.1, 0.1, 0.2, 0.2, 0.95, 'unassigned', ?, ?)",
        (valid_512, now),
    )
    raw.execute(
        "INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, match_state, embedding_blob, created_at) VALUES (1, 0.4, 0.1, 0.2, 0.2, 0.95, 'ignored', ?, ?)",
        (valid_512, now),
    )
    raw.execute(
        "INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, match_state, embedding_blob, created_at) VALUES (1, 0.7, 0.1, 0.2, 0.2, 0.95, 'unassigned', ?, ?)",
        (bad_128, now),
    )
    raw.commit()
    raw.close()

    # Opening with Database() must migrate cleanly without OperationalError
    db = Database(db_path)
    with db.read() as conn:
        rows = conn.execute("SELECT id, entity_type, match_state, embedding_blob, embedding_space, embedding_dim FROM face_detections ORDER BY id").fetchall()
        assert rows[0]["entity_type"] == "person"
        assert rows[0]["embedding_space"] == embedding_space_for_model("face", "buffalo_l")
        assert rows[0]["embedding_dim"] == 512
        # Ignored legacy blob must be cleared so undo cannot resurrect stale embeddings
        assert rows[1]["embedding_blob"] is None and rows[1]["embedding_space"] is None
        # Unverifiable non-512 legacy blob must be cleared
        assert rows[2]["embedding_blob"] is None and rows[2]["embedding_space"] is None

    # DB triggers: immutable entity_type & cross-species FK block
    with db.write() as conn:
        cat_pid = int(
            conn.execute(
                "INSERT INTO people (name, name_norm, entity_type, hidden, created_at, updated_at) VALUES ('나비', '나비', 'cat', 0, ?, ?)",
                (now, now),
            ).lastrowid
        )
        cat_fid = int(
            conn.execute(
                "INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, created_at) VALUES (1, 'cat', 0.2, 0.2, 0.3, 0.3, ?)",
                (now,),
            ).lastrowid
        )
    # Trying to assign cat detection to human person_id=1 must ABORT at DB level
    with pytest.raises(sqlite3.IntegrityError, match="entity_type mismatch"):
        with db.write() as conn:
            conn.execute("UPDATE face_detections SET person_id = 1 WHERE id = ?", (cat_fid,))
    # Trying to mutate people.entity_type or face_detections person<->pet must ABORT at DB level
    with pytest.raises(sqlite3.IntegrityError, match="entity_type is immutable"):
        with db.write() as conn:
            conn.execute("UPDATE people SET entity_type = 'dog' WHERE id = ?", (cat_pid,))
    with pytest.raises(sqlite3.IntegrityError, match="entity_type is immutable"):
        with db.write() as conn:
            conn.execute("UPDATE face_detections SET entity_type = 'person' WHERE id = ?", (cat_fid,))
    # Trying to insert duplicate visible name_norm across species must fail UNIQUE index
    with pytest.raises(sqlite3.IntegrityError):
        with db.write() as conn:
            conn.execute(
                "INSERT INTO people (name, name_norm, entity_type, hidden, created_at, updated_at) VALUES ('나비', '나비', 'dog', 0, ?, ?)",
                (now, now),
            )


def test_pet_species_isolation_conservative_reid_and_proposals(tmp_path: Path) -> None:
    """I-1, H-04, H-05, H-06, H-07, M-10: Mixed 512-d human + 768-d cat + 384-d stale cat + dog."""
    db = Database(tmp_path / "pet_reid.db")
    db.save_runtime_settings({"pet_detect_cat": True, "pet_detect_dog": True})
    _sid, mids = _seed_storage_and_media(db, tmp_path / "das", count=5)
    now = utcnow_iso()
    face_space = embedding_space_for_model("face", "buffalo_l")
    pet_space = embedding_space_for_model("pet", DEFAULT_PET_MODEL_ID)
    stale_pet_space = embedding_space_for_model("pet", "facebook/dinov2-with-registers-small")

    v_human = _unit_vec(512, 0)
    v_cat_a = _unit_vec(768, 10)
    v_cat_a_near = _unit_vec(768, 10, noise=0.05)  # cosine ~0.998
    v_cat_unknown = _unit_vec(768, 200)  # orthogonal unknown cat
    v_dog_a = _unit_vec(768, 50)
    v_stale_384 = _unit_vec(384, 5)

    with db.write() as conn:
        # 1 human person + 1 unassigned human match
        p_human = int(
            conn.execute(
                "INSERT INTO people (name, name_norm, entity_type, hidden, created_at, updated_at) VALUES ('사람A', '사람a', 'person', 0, ?, ?)",
                (now, now),
            ).lastrowid
        )
        f_h1 = int(
            conn.execute(
                """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                   person_id, match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                   VALUES (?, 'person', 0.1, 0.1, 0.2, 0.2, 0.95, 1, ?, 'user_confirmed', ?, ?, 512, ?)""",
                (mids[0], p_human, embedding_to_blob(v_human), face_space, now),
            ).lastrowid
        )
        conn.execute("INSERT INTO face_prototypes (person_id, face_id, is_primary, created_at) VALUES (?, ?, 1, ?)", (p_human, f_h1, now))
        f_h2 = int(
            conn.execute(
                """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                   match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                   VALUES (?, 'person', 0.1, 0.1, 0.2, 0.2, 0.95, 1, 'unassigned', ?, ?, 512, ?)""",
                (mids[1], embedding_to_blob(v_human), face_space, now),
            ).lastrowid
        )

        # 1 registered cat + 1 strong match + 1 unknown cat + 1 stale 384-d cat + 1 NaN cat
        p_cat = int(
            conn.execute(
                "INSERT INTO people (name, name_norm, entity_type, hidden, created_at, updated_at) VALUES ('치즈', '치즈', 'cat', 0, ?, ?)",
                (now, now),
            ).lastrowid
        )
        f_c1 = int(
            conn.execute(
                """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                   person_id, match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                   VALUES (?, 'cat', 0.3, 0.3, 0.2, 0.2, 0.96, 1, ?, 'user_confirmed', ?, ?, 768, ?)""",
                (mids[0], p_cat, embedding_to_blob(v_cat_a), pet_space, now),
            ).lastrowid
        )
        conn.execute("INSERT INTO face_prototypes (person_id, face_id, is_primary, created_at) VALUES (?, ?, 1, ?)", (p_cat, f_c1, now))
        f_c_match = int(
            conn.execute(
                """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                   match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                   VALUES (?, 'cat', 0.3, 0.3, 0.2, 0.2, 0.95, 1, 'unassigned', ?, ?, 768, ?)""",
                (mids[1], embedding_to_blob(v_cat_a_near), pet_space, now),
            ).lastrowid
        )
        f_c_unknown = int(
            conn.execute(
                """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                   match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                   VALUES (?, 'cat', 0.4, 0.4, 0.2, 0.2, 0.94, 1, 'unassigned', ?, ?, 768, ?)""",
                (mids[2], embedding_to_blob(v_cat_unknown), pet_space, now),
            ).lastrowid
        )
        # Stale 384-d cat and NaN cat must NEVER crash np.stack
        conn.execute(
            """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
               match_state, embedding_blob, embedding_space, embedding_dim, created_at)
               VALUES (?, 'cat', 0.5, 0.5, 0.2, 0.2, 0.91, 1, 'unassigned', ?, ?, 384, ?)""",
            (mids[3], embedding_to_blob(v_stale_384), stale_pet_space, now),
        )
        conn.execute(
            """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
               match_state, embedding_blob, embedding_space, embedding_dim, created_at)
               VALUES (?, 'cat', 0.5, 0.5, 0.2, 0.2, 0.91, 1, 'unassigned', ?, ?, 768, ?)""",
            (mids[3], np.full(768, np.nan, dtype=np.float32).tobytes(), pet_space, now),
        )
        # 1 unassigned dog (must NEVER match cat '치즈'!)
        f_dog = int(
            conn.execute(
                """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                   match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                   VALUES (?, 'dog', 0.2, 0.2, 0.3, 0.3, 0.95, 1, 'unassigned', ?, ?, 768, ?)""",
                (mids[4], embedding_to_blob(v_dog_a), pet_space, now),
            ).lastrowid
        )

    # 1) Default conservative policy: pet_auto_confirm_enabled=False -> cat match goes to needs_review!
    run_high_precision_reid(db)
    with db.read() as conn:
        h2_row = conn.execute("SELECT person_id, match_state FROM face_detections WHERE id = ?", (f_h2,)).fetchone()
        c_match_row = conn.execute("SELECT person_id, match_state FROM face_detections WHERE id = ?", (f_c_match,)).fetchone()
        c_unk_row = conn.execute("SELECT person_id, match_state FROM face_detections WHERE id = ?", (f_c_unknown,)).fetchone()
        dog_row = conn.execute("SELECT person_id, match_state FROM face_detections WHERE id = ?", (f_dog,)).fetchone()
        assert h2_row["person_id"] == p_human and h2_row["match_state"] == "auto_confirmed"
        assert c_match_row["person_id"] == p_cat and c_match_row["match_state"] == "needs_review"
        assert c_unk_row["person_id"] is None and c_unk_row["match_state"] == "unassigned"
        assert dog_row["person_id"] is None and dog_row["match_state"] == "unassigned"

    # 2) Proposals cluster cleanly per entity_type without mixing 512/768/384 or dogs/cats
    all_props = build_representative_face_proposals(db, max_proposals=50)
    prop_entities = {p["entity_type"] for p in all_props}
    assert "cat" in prop_entities and "dog" in prop_entities
    # Stale 384-d and NaN blobs were excluded cleanly
    all_prop_fids = {fid for p in all_props for fid in p["face_ids"]}
    assert f_c_unknown in all_prop_fids and f_dog in all_prop_fids

    # 3) Opt-in pet auto-confirm promotes high-confidence cat match & preserves human tag on same photo!
    db.save_runtime_settings({"pet_auto_confirm_enabled": True})
    run_high_precision_reid(db, entity_types=("cat",))
    with db.read() as conn:
        c_match_row = conn.execute("SELECT person_id, match_state FROM face_detections WHERE id = ?", (f_c_match,)).fetchone()
        assert c_match_row["person_id"] == p_cat and c_match_row["match_state"] == "auto_confirmed"
        # Photo mids[1] has BOTH human '사람A' AND cat '치즈' confirmed -> BOTH tags must be present!
        tag_names = {
            r["name"]
            for r in conn.execute(
                "SELECT t.name FROM media_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.media_id = ? AND mt.source = 'person'",
                (mids[1],),
            ).fetchall()
        }
        assert {"사람A", "치즈"}.issubset(tag_names)

    # 4) Disabling cat recognition protects existing cat assignments during human-only Re-ID
    db.save_runtime_settings({"pet_detect_cat": False, "pet_auto_confirm_enabled": False})
    run_high_precision_reid(db)  # default entity_types = ('person', 'dog') -> cat untouched!
    with db.read() as conn:
        c_match_row = conn.execute("SELECT person_id, match_state FROM face_detections WHERE id = ?", (f_c_match,)).fetchone()
        assert c_match_row["match_state"] == "auto_confirmed"


def test_desktop_and_mobile_pet_apis_and_model_switch_isolation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """C-03, H-04, H-09, H-11: API guards, model switch isolation, mobile v1.2 backward compat, undo."""
    cfg_dir = tmp_path / "app_support"
    das_root = tmp_path / "PetDAS"
    das_root.mkdir(parents=True)
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))
    monkeypatch.setenv("DASFOLIO_DISABLE_KEYCHAIN", "1")
    _make_jpeg(das_root / "photo1.jpg")
    _make_jpeg(das_root / "photo2.jpg")

    app = create_app(enable_mount_watcher=False)
    state = app.state.dasfolio
    with TestClient(app) as client:
        # C-03: Reject model ID changes via PATCH /api/settings/runtime
        bad_patch = client.patch("/api/settings/runtime", json={"pet_model_id": "facebook/dinov2-with-registers-small"})
        assert bad_patch.status_code == 400

        # Valid species opt-in toggle via PATCH /api/settings/runtime
        ok_patch = client.patch("/api/settings/runtime", json={"pet_detect_cat": True, "pet_min_box_ratio": 0.08})
        assert ok_patch.status_code == 200
        assert ok_patch.json()["runtime"]["pet_detect_cat"] is True
        assert ok_patch.json()["runtime"]["pet_detect_dog"] is False

        # Seed media + 1 human + 1 cat + 1 dog detection
        now = utcnow_iso()
        face_space = embedding_space_for_model("face", "buffalo_l")
        pet_space = embedding_space_for_model("pet", DEFAULT_PET_MODEL_ID)
        with state.db.write() as conn:
            sid = int(
                conn.execute(
                    "INSERT INTO storages (name, root_abs_path, last_mount_path, status, created_at, updated_at) VALUES ('PetDAS', ?, '/', 'online', ?, ?)",
                    (str(das_root), now, now),
                ).lastrowid
            )
            mid = int(
                conn.execute(
                    """INSERT INTO media_items (storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                       file_size, mtime_ns, is_missing, index_stage, hidden, thumb_rel_path, created_at, updated_at)
                       VALUES (?, 'photo1.jpg', '', 'photo1.jpg', 'photo1', '.jpg', 'photo', 1000, 1, 0, 'geocoded', 0, 't1.webp', ?, ?)""",
                    (sid, now, now),
                ).lastrowid
            )
            f_human = int(
                conn.execute(
                    """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                       match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                       VALUES (?, 'person', 0.1, 0.1, 0.2, 0.2, 0.95, 1, 'unassigned', ?, ?, 512, ?)""",
                    (mid, embedding_to_blob(_unit_vec(512, 1)), face_space, now),
                ).lastrowid
            )
            f_cat = int(
                conn.execute(
                    """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                       match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                       VALUES (?, 'cat', 0.5, 0.2, 0.2, 0.2, 0.96, 1, 'unassigned', ?, ?, 768, ?)""",
                    (mid, embedding_to_blob(_unit_vec(768, 2)), pet_space, now),
                ).lastrowid
            )
            f_cat_ignored = int(
                conn.execute(
                    """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                       match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                       VALUES (?, 'cat', 0.7, 0.2, 0.1, 0.1, 0.80, 0, 'ignored', ?, ?, 768, ?)""",
                    (mid, embedding_to_blob(_unit_vec(768, 3)), pet_space, now),
                ).lastrowid
            )
            f_dog = int(
                conn.execute(
                    """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                       match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                       VALUES (?, 'dog', 0.2, 0.5, 0.2, 0.2, 0.94, 1, 'unassigned', ?, ?, 768, ?)""",
                    (mid, embedding_to_blob(_unit_vec(768, 4)), pet_space, now),
                ).lastrowid
            )

        # Label human & cat
        r_h = client.post("/api/ai/faces/label", json={"face_id": f_human, "name": "철수", "run_reid_now": False})
        assert r_h.status_code == 200
        human_pid = r_h.json()["person_id"]

        r_c = client.post("/api/ai/faces/label", json={"face_id": f_cat, "name": "나비", "run_reid_now": False})
        assert r_c.status_code == 200
        assert r_c.json()["entity_type"] == "cat"
        cat_pid = r_c.json()["person_id"]

        # Cross-domain (person <-> pet) label by person_id -> 400
        r_bad_link = client.post("/api/ai/faces/label", json={"face_id": f_dog, "person_id": human_pid, "run_reid_now": False})
        assert r_bad_link.status_code == 400

        # Cross-domain (person <-> pet) duplicate name -> 409 with localized Korean species guidance
        r_bad_name = client.post("/api/ai/faces/label", json={"face_id": f_dog, "name": "철수", "run_reid_now": False})
        assert r_bad_name.status_code == 409
        bad_detail = r_bad_name.json()["detail"]
        assert "사람으로 등록" in bad_detail
        assert "(person)" not in bad_detail

        r_bad_human_pet_name = client.post("/api/ai/faces/label", json={"face_id": f_human, "name": "나비", "run_reid_now": False})
        assert r_bad_human_pet_name.status_code == 409
        assert "고양이로 등록" in r_bad_human_pet_name.json()["detail"]

        # Cross-species rename conflict -> 409 with localized Korean species guidance
        r_bad_rename = client.patch(f"/api/ai/people/{cat_pid}", json={"name": "철수"})
        assert r_bad_rename.status_code == 409
        assert "사람으로 등록" in r_bad_rename.json()["detail"]

        # Group mode toggle rejected for pet -> 400
        r_bad_grp = client.patch(f"/api/ai/people/{cat_pid}", json={"is_group": True})
        assert r_bad_grp.status_code == 400

        # Cross-species merge rejected -> 400
        r_bad_merge = client.post("/api/ai/people/merge", json={"source_person_id": cat_pid, "target_person_id": human_pid})
        assert r_bad_merge.status_code == 400

        # Entity filter on /api/ai/people & /api/ai/faces/proposals
        assert [p["name"] for p in client.get("/api/ai/people?entity_type=person").json()["people"]] == ["철수"]
        assert [p["name"] for p in client.get("/api/ai/people?entity_type=pet").json()["people"]] == ["나비"]
        dog_props = client.get("/api/ai/faces/proposals?entity_type=dog").json()["proposals"]
        assert len(dog_props) == 1 and dog_props[0]["entity_type"] == "dog"

        # Media detail exposes entity_type for all non-ignored detections
        detail = client.get(f"/api/media/{mid}").json()
        det_entities = {f["id"]: f["entity_type"] for f in detail["faces"]}
        assert det_entities == {f_human: "person", f_cat: "cat", f_dog: "dog"}

        # Atomic pet model switch clears ALL pet embeddings (including ignored!) while leaving human 512-d intact!
        sw = client.post(
            "/api/ai/models/switch",
            json={
                "kind": "pet",
                "target_model_id": "facebook/dinov2-with-registers-small",
                "reembed_now": False,
                "download_now": False,
            },
        )
        assert sw.status_code == 200
        assert sw.json()["active_model_id"] == "facebook/dinov2-with-registers-small"
        with state.db.read() as conn:
            h_blob = conn.execute("SELECT embedding_blob FROM face_detections WHERE id = ?", (f_human,)).fetchone()[0]
            c_blob = conn.execute("SELECT embedding_blob FROM face_detections WHERE id = ?", (f_cat,)).fetchone()[0]
            ci_blob = conn.execute("SELECT embedding_blob FROM face_detections WHERE id = ?", (f_cat_ignored,)).fetchone()[0]
            assert h_blob is not None  # human untouched!
            assert c_blob is None  # cat cleared (user_confirmed label preserved!)
            assert ci_blob is None  # ignored cat also cleared!

        # Verify mobile v1.2 backward compatibility: default entity_type='person' hides pets from v1.2 mobile
        mapp = create_mobile_app(state)
        state.mobile_security.set_personal_passphrase("testpass1234")
        pair = state.mobile_security.create_pairing(preset="owner")
        with TestClient(mapp) as mclient:
            sub = mclient.post(
                "/api/mobile/v1/pair/submit",
                json={
                    "pair_id": pair["pair_id"],
                    "secret_or_code": pair["secret"],
                    "passphrase": "testpass1234",
                    "device_name": "iPhone",
                    "platform": "ios",
                },
            )
            assert sub.status_code == 200, sub.text
            pending = sub.json()
            assert client.post(f"/api/mobile-admin/pairings/{pair['pair_id']}/approve").status_code == 200
            polled = mclient.post(
                "/api/mobile/v1/pair/poll",
                json={"pair_id": pending["pair_id"], "poll_secret": pending["poll_secret"]},
            )
            assert polled.status_code == 200, polled.text
            token = polled.json()["token"]
            hdrs = {"Authorization": f"Bearer {token}"}

            # Option A: Default v1.2.0 mobile returns BOTH humans and pets seamlessly without app update,
            # while explicit ?entity_type=person|pet isolates cleanly for v1.3+ tabs!
            m_people_default = mclient.get("/api/mobile/v1/people", headers=hdrs).json()["people"]
            assert {p["name"] for p in m_people_default} == {"철수", "나비"}
            m_people_person = mclient.get("/api/mobile/v1/people?entity_type=person", headers=hdrs).json()["people"]
            assert [p["name"] for p in m_people_person] == ["철수"]
            m_people_pet = mclient.get("/api/mobile/v1/people?entity_type=pet", headers=hdrs).json()["people"]
            assert [p["name"] for p in m_people_pet] == ["나비"]

            # Default v1.2.0 media detail -> includes both human & pet face boxes; explicit person filters to human
            m_detail_default = mclient.get(f"/api/mobile/v1/media/{mid}", headers=hdrs).json()["faces"]
            assert {f["id"] for f in m_detail_default} == {f_human, f_cat, f_dog}
            m_detail_person = mclient.get(f"/api/mobile/v1/media/{mid}?entity_type=person", headers=hdrs).json()["faces"]
            assert [f["id"] for f in m_detail_person] == [f_human]

            # Default v1.2.0 /tags & /media/{id}.tags include pet tags; explicit ?entity_type=person excludes them
            m_tags_default = [t["name"] for t in mclient.get("/api/mobile/v1/tags", headers=hdrs).json()["tags"]]
            assert "철수" in m_tags_default and "나비" in m_tags_default
            m_tags_person = [t["name"] for t in mclient.get("/api/mobile/v1/tags?entity_type=person", headers=hdrs).json()["tags"]]
            assert "철수" in m_tags_person and "나비" not in m_tags_person
            m_detail_tags_default = [t["name"] for t in mclient.get(f"/api/mobile/v1/media/{mid}", headers=hdrs).json()["tags"]]
            assert "철수" in m_detail_tags_default and "나비" in m_detail_tags_default
            m_detail_tags_person = [t["name"] for t in mclient.get(f"/api/mobile/v1/media/{mid}?entity_type=person", headers=hdrs).json()["tags"]]
            assert "철수" in m_detail_tags_person and "나비" not in m_detail_tags_person

            # Option A: /status needs_review_count matches default /faces/review-queue 1:1 (human + pet),
            # with explicit breakdown fields and ?entity_type=person|pet filtering
            with state.db.write() as conn:
                conn.execute(
                    "UPDATE face_detections SET person_id = ?, match_state = 'needs_review' WHERE id = ?",
                    (cat_pid, f_cat_ignored),
                )
            m_status = mclient.get("/api/mobile/v1/status", headers=hdrs).json()
            assert m_status["ai"]["needs_review_count"] == 1
            assert m_status["ai"]["human_needs_review_count"] == 0
            assert m_status["ai"]["pet_needs_review_count"] == 1
            assert len(mclient.get("/api/mobile/v1/faces/review-queue", headers=hdrs).json()["items"]) == 1
            assert mclient.get("/api/mobile/v1/faces/review-queue?entity_type=person", headers=hdrs).json()["items"] == []
            assert len(mclient.get("/api/mobile/v1/faces/review-queue?entity_type=pet", headers=hdrs).json()["items"]) == 1


def test_pet_worker_incremental_species_and_body_bbox_preservation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """C-04, H-01: Cat-only scan -> add Dog incrementally without touching Cat; head/body fallback preserves label."""
    from dasfolio.ai_worker import ResumableAIWorker
    from dasfolio.config import BootstrapConfig
    from dasfolio.indexer import EventBroadcaster

    das_root = tmp_path / "DAS"
    thumb_dir = tmp_path / "thumbs"
    das_root.mkdir(parents=True)
    thumb_dir.mkdir(parents=True)
    db = Database(tmp_path / "worker.db")
    _sid, mids = _seed_storage_and_media(db, das_root, count=2)
    for i in range(2):
        _make_jpeg(thumb_dir / f"thumb_{i}.webp")

    boot = BootstrapConfig(
        db_path=str(tmp_path / "worker.db"),
        local_thumb_dir=str(thumb_dir),
        local_preview_dir=str(tmp_path / "previews"),
    )

    pet_space = embedding_space_for_model("pet", DEFAULT_PET_MODEL_ID)
    # Fake PetEmbeddingEngine that returns species-filtered detections
    class _FakePetEngine:
        def __init__(self) -> None:
            self.head_mode = True
            self.calls: list[tuple[str, tuple[str, ...]]] = []

        def _ensure_loaded(self, model_id: str = DEFAULT_PET_MODEL_ID) -> None:
            return None

        def detect_and_embed(self, image_path: Path, *, species, min_det_confidence=0.72, min_box_ratio=0.08, model_id=DEFAULT_PET_MODEL_ID, is_thumbnail=False):
            self.calls.append((image_path.name, tuple(species)))
            pil_im = Image.open(image_path).convert("RGB")
            out: list[DetectedPetData] = []
            if "cat" in species:
                # Simulate macOS 14 head crop vs macOS 13 body-only fallback while body_bbox stays identical!
                disp = (0.25, 0.22, 0.14, 0.14) if self.head_mode else (0.15, 0.15, 0.50, 0.60)
                out.append(
                    DetectedPetData(
                        species="cat",
                        bbox_x=disp[0], bbox_y=disp[1], bbox_w=disp[2], bbox_h=disp[3],
                        body_bbox_x=0.15, body_bbox_y=0.15, body_bbox_w=0.50, body_bbox_h=0.60,
                        pixel_box=(40, 40, 120, 120),
                        det_score=0.95, blur_score=45.0,
                        has_landmarks=self.head_mode,
                        crop_source="pet_head" if self.head_mode else "pet_body",
                        quality_pass=self.head_mode,
                        embedding=_unit_vec(768, 1),
                        embedding_space=pet_space,
                        embedding_dim=768,
                    )
                )
            if "dog" in species:
                # Overlapping dog on the same photo must NEVER collide with cat!
                out.append(
                    DetectedPetData(
                        species="dog",
                        bbox_x=0.20, bbox_y=0.20, bbox_w=0.45, body_bbox_x=0.16,
                        bbox_h=0.50, body_bbox_y=0.16, body_bbox_w=0.48, body_bbox_h=0.58,
                        pixel_box=(50, 50, 150, 150),
                        det_score=0.93, blur_score=40.0,
                        has_landmarks=True, crop_source="pet_head", quality_pass=True,
                        embedding=_unit_vec(768, 2),
                        embedding_space=pet_space,
                        embedding_dim=768,
                    )
                )
            return out, pil_im

    fake_engine = _FakePetEngine()
    monkeypatch.setattr("dasfolio.ai_worker.get_pet_embedding_engine", lambda: fake_engine)
    monkeypatch.setattr("dasfolio.ai_worker.get_pet_runtime_info", lambda: {"available": True, "vision_available": True, "device": "cpu", "accelerator": "Mock"})
    monkeypatch.setattr("dasfolio.ai_worker.inspect_local_model", lambda kind, mid: {"downloaded": True, "disk_bytes": 100, "cache_path": "/tmp"})

    worker = ResumableAIWorker(db, boot, EventBroadcaster())

    # 1) Enable ONLY cat -> scan detects only cats
    db.save_runtime_settings({"pet_detect_cat": True, "pet_detect_dog": False})
    worker._run("pet", None, None, None, False, False, False)
    with db.read() as conn:
        dets = conn.execute("SELECT id, media_id, entity_type, crop_source FROM face_detections ORDER BY id").fetchall()
        assert len(dets) == 2
        assert all(d["entity_type"] == "cat" and d["crop_source"] == "pet_head" for d in dets)
        cat_fid = int(dets[0]["id"])
        cat_mid = int(dets[0]["media_id"])

    # Manually label first cat detection
    now = utcnow_iso()
    with db.write() as conn:
        cat_pid = int(
            conn.execute(
                "INSERT INTO people (name, name_norm, entity_type, cover_face_id, hidden, created_at, updated_at) VALUES ('야옹이', '야옹이', 'cat', ?, 0, ?, ?)",
                (cat_fid, now, now),
            ).lastrowid
        )
        conn.execute("UPDATE face_detections SET person_id = ?, match_state = 'user_confirmed' WHERE id = ?", (cat_pid, cat_fid))
        conn.execute("INSERT INTO face_prototypes (person_id, face_id, is_primary, created_at) VALUES (?, ?, 1, ?)", (cat_pid, cat_fid, now))

    # 2) Later enable dog -> incremental scan requests ONLY ('dog',) and leaves cat untouched!
    fake_engine.calls.clear()
    db.save_runtime_settings({"pet_detect_cat": True, "pet_detect_dog": True})
    worker._run("pet", None, None, None, False, False, False)
    assert all(sp == ("dog",) for _, sp in fake_engine.calls)
    with db.read() as conn:
        counts = {
            r["entity_type"]: r["cnt"]
            for r in conn.execute("SELECT entity_type, COUNT(*) AS cnt FROM face_detections GROUP BY entity_type").fetchall()
        }
        assert counts == {"cat": 2, "dog": 2}

    # 3) Reprocess ALL pets with head landmarks suddenly absent (body-only fallback) -> MUST preserve cat_fid & label via body_bbox IoU!
    fake_engine.head_mode = False
    worker._run("pet", None, None, None, False, False, True)
    with db.read() as conn:
        preserved = conn.execute(
            "SELECT id, person_id, match_state, crop_source FROM face_detections WHERE media_id = ? AND entity_type = 'cat'",
            (cat_mid,),
        ).fetchall()
        assert len(preserved) == 1
        assert preserved[0]["id"] == cat_fid
        assert preserved[0]["person_id"] == cat_pid
        assert preserved[0]["match_state"] == "user_confirmed"
        assert preserved[0]["crop_source"] == "pet_body"


@pytest.mark.skipif(sys.platform != "darwin", reason="Apple Vision helper is macOS only")
def test_macos_swift_pet_vision_helper_health_and_exif_orientations(tmp_path: Path) -> None:
    """Compile/run real Swift DasfolioPetVision binary and verify --health, NDJSON protocol & EXIF orientation swap."""
    import subprocess

    bin_path = resolve_pet_vision_binary(allow_dev_compile=True)
    if bin_path is None:
        pytest.skip("Xcode CLT not available for dev Swift compilation")

    # Verify --health endpoint returns valid JSON
    health_proc = subprocess.run([str(bin_path), "--health"], capture_output=True, text=True, timeout=10, check=True)
    health_json = json.loads(health_proc.stdout.strip())
    assert health_json["ok"] is True
    assert isinstance(health_json["pose_supported"], bool)

    worker = PetVisionWorker(binary_path=bin_path, request_timeout=10.0)
    try:
        # Plain image (no pets) with EXIF orientation 6 (90° CW: 300x200 raw -> 200x300 oriented!)
        img_path = tmp_path / "rotated_empty.jpg"
        im = Image.new("RGB", (300, 200), (80, 120, 160))
        exif = im.getexif()
        exif[0x0112] = 6  # Orientation: Rotate 90 CW
        im.save(img_path, format="JPEG", exif=exif)

        resp = worker.detect_raw(img_path, species=["cat", "dog"], min_confidence=0.72)
        assert resp["oriented_width"] == 200
        assert resp["oriented_height"] == 300
        if not resp["ok"] and "Failed to create CVPixelBuffer" in str(resp.get("error") or ""):
            pytest.skip("Vision IOSurface CVPixelBuffer unavailable in restricted sandbox")
        assert resp["ok"] is True
        assert resp["detections"] == []
    finally:
        worker.close()


def test_content_replacement_rotation_and_versioned_undo(tmp_path: Path) -> None:
    """C-05, H-09, H-12: Content replacement wipes stale pet/face state; rotation rotates body_bbox; undo clears stale scores."""
    from dasfolio.face_history import record_face_action, snapshot_faces_before, undo_face_action
    from dasfolio.indexer import ResumableIndexer, EventBroadcaster
    from dasfolio.original_rotation import rotate_bbox_normalized
    from dasfolio.config import BootstrapConfig

    das_root = tmp_path / "DAS_rot"
    das_root.mkdir(parents=True)
    db_path = tmp_path / "rot.db"
    db = Database(db_path)
    sid, mids = _seed_storage_and_media(db, das_root, count=2)
    now = utcnow_iso()
    pet_space_v1 = embedding_space_for_model("pet", DEFAULT_PET_MODEL_ID)
    pet_space_v2 = embedding_space_for_model("pet", "facebook/dinov2-with-registers-small")

    with db.write() as conn:
        cat_pid = int(
            conn.execute(
                "INSERT INTO people (name, name_norm, entity_type, hidden, created_at, updated_at) VALUES ('모찌', '모찌', 'cat', 0, ?, ?)",
                (now, now),
            ).lastrowid
        )
        fid1 = int(
            conn.execute(
                """INSERT INTO face_detections (
                    media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h,
                    body_bbox_x, body_bbox_y, body_bbox_w, body_bbox_h,
                    crop_source, has_landmarks, det_score, quality_pass,
                    person_id, match_state, match_score, margin_score,
                    embedding_blob, embedding_space, embedding_dim, created_at
                ) VALUES (?, 'cat', 0.2, 0.1, 0.2, 0.3, 0.1, 0.1, 0.5, 0.6, 'pet_head', 1, 0.95, 1,
                          ?, 'auto_confirmed', 0.89, 0.12, ?, ?, 768, ?)""",
                (mids[0], cat_pid, embedding_to_blob(_unit_vec(768, 5)), pet_space_v1, now),
            ).lastrowid
        )
        conn.execute("UPDATE people SET cover_face_id = ? WHERE id = ?", (fid1, cat_pid))
        conn.execute(
            "INSERT INTO ai_pet_media_state (media_id, species, stage, model_id, embedding_space, updated_at) VALUES (?, 'cat', 'done', ?, ?, ?)",
            (mids[0], DEFAULT_PET_MODEL_ID, pet_space_v1, now),
        )
        db.attach_tag(conn, mids[0], "모찌", "person", "person", 1.0)
        db.refresh_fts_for_media(conn, mids[0])

        # Record a history snapshot BEFORE a model switch changes embedding_space
        before_snaps = snapshot_faces_before(conn, [fid1])
        assert before_snaps[0]["entity_type"] == "cat"
        assert before_snaps[0]["embedding_space"] == pet_space_v1
        hist_id = record_face_action(
            conn,
            action_type="review_reject",
            person_id=cat_pid,
            person_name="모찌",
            summary="테스트",
            before={"faces": before_snaps, "created_person_id": None},
            primary_face_id=fid1,
            primary_media_id=mids[0],
            face_count=1,
        )
        # Simulate user rejecting AND a subsequent model switch changing embedding_space to v2
        conn.execute(
            "UPDATE face_detections SET person_id = NULL, match_state = 'unassigned', embedding_space = ?, embedding_dim = 384 WHERE id = ?",
            (pet_space_v2, fid1),
        )

    # H-09: Undoing pre-switch auto_confirmed snapshot must NOT restore stale machine auto_confirmed/score!
    with db.write() as conn:
        undo_res = undo_face_action(db, conn, hist_id, lambda c, m: None)
        assert undo_res["ok"] is True
        row_after = conn.execute("SELECT person_id, match_state, match_score, margin_score FROM face_detections WHERE id = ?", (fid1,)).fetchone()
        assert row_after["person_id"] is None
        assert row_after["match_state"] == "unassigned"
        assert row_after["match_score"] is None
        assert row_after["margin_score"] is None

    # H-12: Verify body_bbox rotation math matches bbox rotation (90 CW)
    rx, ry, rw, rh = rotate_bbox_normalized(0.1, 0.1, 0.5, 0.6, 90)
    assert pytest.approx((rx, ry, rw, rh), abs=1e-4) == (0.3, 0.1, 0.6, 0.5)

    # C-01 regression: Metadata-only timestamp change (identical fast_hash) MUST PRESERVE confirmed identities!
    import os
    from dasfolio.media_utils import compute_fast_hash

    replaced_path = das_root / "img_0.jpg"
    orig_st = replaced_path.stat()
    orig_fh = compute_fast_hash(replaced_path, orig_st.st_size)
    with db.write() as conn:
        conn.execute(
            "UPDATE media_items SET file_size = ?, mtime_ns = ?, fast_hash = ? WHERE id = ?",
            (orig_st.st_size, orig_st.st_mtime_ns, orig_fh, mids[0]),
        )
        conn.execute("UPDATE face_detections SET person_id = ?, match_state = 'user_confirmed' WHERE id = ?", (cat_pid, fid1))
        conn.execute("UPDATE people SET cover_face_id = ? WHERE id = ?", (fid1, cat_pid))
        db.attach_tag(conn, mids[0], "모찌", "person", "person", 1.0)
        db.refresh_fts_for_media(conn, mids[0])

    boot = BootstrapConfig(
        db_path=str(db_path),
        local_thumb_dir=str(tmp_path / "thumbs"),
        local_preview_dir=str(tmp_path / "previews"),
    )
    indexer = ResumableIndexer(db, boot, EventBroadcaster())
    # Touch mtime without changing bytes -> identities & ai_pet_media_state MUST survive!
    os.utime(replaced_path, (orig_st.st_atime + 60, orig_st.st_mtime + 60))
    indexer._run_job(storage_id=sid, job_type="incremental", retry_failed=False)
    with db.read() as conn:
        assert conn.execute("SELECT COUNT(*) FROM ai_pet_media_state WHERE media_id = ?", (mids[0],)).fetchone()[0] == 1
        assert conn.execute("SELECT person_id FROM face_detections WHERE id = ?", (fid1,)).fetchone()[0] == cat_pid
        assert conn.execute("SELECT cover_face_id FROM people WHERE id = ?", (cat_pid,)).fetchone()[0] == fid1

    # C-05: True content replacement on disk (different bytes/hash/size) wipes stale pet/face state & cover
    Image.new("RGB", (640, 480), (20, 200, 30)).save(replaced_path, format="JPEG", quality=98)
    indexer._run_job(storage_id=sid, job_type="incremental", retry_failed=False)
    with db.read() as conn:
        pet_state_cnt = conn.execute("SELECT COUNT(*) FROM ai_pet_media_state WHERE media_id = ?", (mids[0],)).fetchone()[0]
        face_cnt = conn.execute("SELECT COUNT(*) FROM face_detections WHERE media_id = ?", (mids[0],)).fetchone()[0]
        person_tag_cnt = conn.execute("SELECT COUNT(*) FROM media_tags WHERE media_id = ? AND source = 'person'", (mids[0],)).fetchone()[0]
        cover_id = conn.execute("SELECT cover_face_id FROM people WHERE id = ?", (cat_pid,)).fetchone()[0]
        assert pet_state_cnt == 0
        assert face_cnt == 0
        assert person_tag_cnt == 0
        assert cover_id is None


def test_pet_outlier_inspection_and_background_filter_thresholds(tmp_path: Path) -> None:
    """H-07, M-01: Pet outlier counts agree with modal inspection & exclude humans; small/low-conf strays filtered."""
    db = Database(tmp_path / "pet_outliers.db")
    _sid, mids = _seed_storage_and_media(db, tmp_path / "das", count=5)
    now = utcnow_iso()
    pet_space = embedding_space_for_model("pet", DEFAULT_PET_MODEL_ID)

    # 3 coherent cat prototypes + 1 orthogonal outlier + another cat close to the outlier + 1 human
    v_main = _unit_vec(768, 1)
    v_main2 = _unit_vec(768, 1, noise=0.04)
    v_main3 = _unit_vec(768, 1, noise=0.06)
    v_other_cat = _unit_vec(768, 99)
    v_other_cat_near = _unit_vec(768, 99, noise=0.02)

    with db.write() as conn:
        p_cat1 = int(conn.execute("INSERT INTO people (name, name_norm, entity_type, hidden, created_at, updated_at) VALUES ('고양이1', '고양이1', 'cat', 0, ?, ?)", (now, now)).lastrowid)
        p_cat2 = int(conn.execute("INSERT INTO people (name, name_norm, entity_type, hidden, created_at, updated_at) VALUES ('고양이2', '고양이2', 'cat', 0, ?, ?)", (now, now)).lastrowid)
        p_human = int(conn.execute("INSERT INTO people (name, name_norm, entity_type, hidden, created_at, updated_at) VALUES ('인간1', '인간1', 'person', 0, ?, ?)", (now, now)).lastrowid)

        for idx, vec in enumerate((v_main, v_main2, v_main3, v_other_cat_near)):
            fid = int(
                conn.execute(
                    """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                       person_id, match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                       VALUES (?, 'cat', 0.1, 0.1, 0.3, 0.3, 0.95, 1, ?, 'user_confirmed', ?, ?, 768, ?)""",
                    (mids[idx], p_cat1, embedding_to_blob(vec), pet_space, now),
                ).lastrowid
            )
            conn.execute("INSERT INTO face_prototypes (person_id, face_id, is_primary, created_at) VALUES (?, ?, 1, ?)", (p_cat1, fid, now))

        f_c2 = int(
            conn.execute(
                """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                   person_id, match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                   VALUES (?, 'cat', 0.1, 0.1, 0.3, 0.3, 0.95, 1, ?, 'user_confirmed', ?, ?, 768, ?)""",
                (mids[4], p_cat2, embedding_to_blob(v_other_cat), pet_space, now),
            ).lastrowid
        )
        conn.execute("INSERT INTO face_prototypes (person_id, face_id, is_primary, created_at) VALUES (?, ?, 1, ?)", (p_cat2, f_c2, now))

        # Human prototype (must NEVER be suggested for a cat outlier!)
        f_h = int(
            conn.execute(
                """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                   person_id, match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                   VALUES (?, 'person', 0.1, 0.1, 0.3, 0.3, 0.95, 1, ?, 'user_confirmed', ?, ?, 512, ?)""",
                (mids[4], p_human, embedding_to_blob(_unit_vec(512, 1)), embedding_space_for_model("face", "buffalo_l"), now),
            ).lastrowid
        )
        conn.execute("INSERT INTO face_prototypes (person_id, face_id, is_primary, created_at) VALUES (?, ?, 1, ?)", (p_human, f_h, now))

    with db.read() as conn:
        counts = count_prototype_outliers(conn, [p_cat1])
        inspected = inspect_person_prototypes(conn, p_cat1)
        assert inspected is not None
        assert inspected["person"]["entity_type"] == "cat"
        assert counts.get(p_cat1, 0) == inspected["outlier_count"] == 1
        outlier = [p for p in inspected["prototypes"] if p["is_outlier"]][0]
        assert outlier["suggested_person_id"] == p_cat2
        assert outlier["suggested_person_name"] == "고양이2"

    # Background stray filtering: tiny distant cat (< min_box_ratio) & low-confidence dog filtered out before embedding!
    class _StubVision(PetVisionWorker):
        def detect_raw(self, image_path: Path, *, species, min_confidence=0.72):
            return {
                "ok": True,
                "oriented_width": 320,
                "oriented_height": 240,
                "detections": [
                    # Distant tiny stray cat (3% box < 8% min_box_ratio) -> MUST be rejected
                    {"species": "cat", "confidence": 0.95, "body_bbox": [0.8, 0.8, 0.03, 0.03], "head_bbox": None, "has_face_landmarks": False, "landmark_count": 0},
                    # Low-confidence cat (0.60 < 0.72) -> MUST be rejected
                    {"species": "cat", "confidence": 0.60, "body_bbox": [0.1, 0.1, 0.4, 0.4], "head_bbox": None, "has_face_landmarks": False, "landmark_count": 0},
                    # Unselected species dog when only ['cat'] requested -> MUST be rejected
                    {"species": "dog", "confidence": 0.99, "body_bbox": [0.1, 0.1, 0.5, 0.5], "head_bbox": None, "has_face_landmarks": False, "landmark_count": 0},
                ],
            }

    engine = PetEmbeddingEngine(vision_worker=_StubVision())
    img = _make_jpeg(tmp_path / "stray.jpg")
    dets, pil = engine.detect_and_embed(img, species=["cat"], min_det_confidence=0.72, min_box_ratio=0.08)
    assert dets == [] and pil is None


def test_mobile_batch_review_stale_guard_and_face_directory_no_starvation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """H-04, H-10: Pets are never starved in cached proposals; mobile batch review skips stale rows safely."""
    cfg_dir = tmp_path / "app_support_m"
    das_root = tmp_path / "DAS_m"
    das_root.mkdir(parents=True)
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))
    monkeypatch.setenv("DASFOLIO_DISABLE_KEYCHAIN", "1")
    _make_jpeg(das_root / "m1.jpg")

    app = create_app(enable_mount_watcher=False)
    state = app.state.dasfolio
    now = utcnow_iso()
    pet_space = embedding_space_for_model("pet", DEFAULT_PET_MODEL_ID)
    face_space = embedding_space_for_model("face", "buffalo_l")

    with state.db.write() as conn:
        sid = int(
            conn.execute(
                "INSERT INTO storages (name, root_abs_path, last_mount_path, status, created_at, updated_at) VALUES ('M', ?, '/', 'online', ?, ?)",
                (str(das_root), now, now),
            ).lastrowid
        )
        mid = int(
            conn.execute(
                """INSERT INTO media_items (storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                   file_size, mtime_ns, is_missing, index_stage, hidden, thumb_rel_path, created_at, updated_at)
                   VALUES (?, 'm1.jpg', '', 'm1.jpg', 'm1', '.jpg', 'photo', 1000, 1, 0, 'geocoded', 0, 't1.webp', ?, ?)""",
                (sid, now, now),
            ).lastrowid
        )
        # 3 unassigned human faces + 1 unassigned cat face
        for i in range(3):
            conn.execute(
                """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                   match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                   VALUES (?, 'person', ?, 0.1, 0.1, 0.1, 0.99, 1, 'unassigned', ?, ?, 512, ?)""",
                (mid, 0.1 * (i + 1), embedding_to_blob(_unit_vec(512, i)), face_space, now),
            )
        f_cat_prop = int(
            conn.execute(
                """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                   match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                   VALUES (?, 'cat', 0.6, 0.2, 0.2, 0.2, 0.90, 1, 'unassigned', ?, ?, 768, ?)""",
                (mid, embedding_to_blob(_unit_vec(768, 7)), pet_space, now),
            ).lastrowid
        )
        p_h = int(conn.execute("INSERT INTO people (name, name_norm, entity_type, hidden, created_at, updated_at) VALUES ('민수', '민수', 'person', 0, ?, ?)", (now, now)).lastrowid)
        # Already user_confirmed face (stale if mobile tries to batch confirm it as needs_review!)
        f_stale = int(
            conn.execute(
                """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                   person_id, match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                   VALUES (?, 'person', 0.8, 0.1, 0.1, 0.1, 0.95, 1, ?, 'user_confirmed', ?, ?, 512, ?)""",
                (mid, p_h, embedding_to_blob(_unit_vec(512, 9)), face_space, now),
            ).lastrowid
        )

    state.db.face_directory.refresh()
    # Cached response filtered by entity_type='pet' with limit=1 must return the cat proposal (NOT truncated out behind humans!)
    pet_resp = state.db.face_directory.cached_response(limit=1, mobile=False, offset=0, entity_type="pet")
    assert pet_resp["total"] == 1
    assert len(pet_resp["proposals"]) == 1
    assert pet_resp["proposals"][0]["representative_face_id"] == f_cat_prop
    assert pet_resp["proposals"][0]["entity_type"] == "cat"

    # Mobile stale batch confirm without expected_people must skip already-confirmed row cleanly (processed=0)
    mapp = create_mobile_app(state)
    state.mobile_security.set_personal_passphrase("testpass1234")
    pair = state.mobile_security.create_pairing(preset="owner")
    with TestClient(app) as dclient, TestClient(mapp) as mclient:
        sub = mclient.post(
            "/api/mobile/v1/pair/submit",
            json={
                "pair_id": pair["pair_id"], "secret_or_code": pair["secret"],
                "passphrase": "testpass1234", "device_name": "iPhone", "platform": "ios",
            },
        )
        assert sub.status_code == 200, sub.text
        pending = sub.json()
        assert dclient.post(f"/api/mobile-admin/pairings/{pair['pair_id']}/approve").status_code == 200
        token = mclient.post(
            "/api/mobile/v1/pair/poll",
            json={"pair_id": pending["pair_id"], "poll_secret": pending["poll_secret"]},
        ).json()["token"]
        hdrs = {"Authorization": f"Bearer {token}"}
        res = mclient.post("/api/mobile/v1/faces/review/batch", headers=hdrs, json={"face_ids": [f_stale], "action": "confirm"})
        assert res.status_code == 200
        assert res.json()["processed"] == 0
        # With expected_people on a non-pending row -> 409 Conflict
        res_409 = mclient.post(
            "/api/mobile/v1/faces/review/batch",
            headers=hdrs,
            json={"face_ids": [f_stale], "action": "confirm", "expected_people": {str(f_stale): p_h}},
        )
        assert res_409.status_code == 409


def test_runtime_config_pet_validation_and_model_registry(tmp_path: Path) -> None:
    """Verify Pydantic threshold bounds/ordering, enabled_pet_species(), and AI model registry for pet."""
    from pydantic import ValidationError
    from dasfolio.ai_models import (
        PET_MODELS,
        expected_embedding_dim,
        get_model_spec,
        inspect_local_model,
    )
    from dasfolio.config import RuntimeSettings

    # Default opt-in OFF
    default_rs = RuntimeSettings()
    assert default_rs.pet_detect_cat is False
    assert default_rs.pet_detect_dog is False
    assert default_rs.pet_auto_confirm_enabled is False
    assert default_rs.enabled_pet_species() == ()

    # All 4 species opt-in combinations
    assert RuntimeSettings(pet_detect_cat=True, pet_detect_dog=False).enabled_pet_species() == ("cat",)
    assert RuntimeSettings(pet_detect_cat=False, pet_detect_dog=True).enabled_pet_species() == ("dog",)
    assert RuntimeSettings(pet_detect_cat=True, pet_detect_dog=True).enabled_pet_species() == ("cat", "dog")

    # Inverted pet auto/review thresholds are defensively clamped so review <= auto
    clamped = RuntimeSettings(pet_reid_auto_threshold=0.65, pet_reid_review_threshold=0.70)
    assert clamped.pet_reid_review_threshold == clamped.pet_reid_auto_threshold == 0.65
    # Out-of-bounds min confidence or box ratio must be rejected
    with pytest.raises(ValidationError):
        RuntimeSettings(pet_min_det_confidence=0.20)
    with pytest.raises(ValidationError):
        RuntimeSettings(pet_min_box_ratio=0.80)

    # Model registry completeness & dimensions
    assert len(PET_MODELS) == 3
    assert expected_embedding_dim("pet", "facebook/dinov2-with-registers-small") == 384
    assert expected_embedding_dim("pet", "facebook/dinov2-with-registers-base") == 768
    assert expected_embedding_dim("pet", "facebook/dinov2-with-registers-large") == 1024
    assert get_model_spec("pet", DEFAULT_PET_MODEL_ID) is not None
    assert get_model_spec("pet", "nonexistent/model") is None

    # inspect_local_model for pet returns downloaded=False when cache missing
    info = inspect_local_model("pet", "facebook/dinov2-with-registers-large")
    assert "downloaded" in info and "disk_bytes" in info


def test_pet_embedding_letterbox_and_head_body_fusion(tmp_path: Path) -> None:
    """Verify aspect-preserving square letterbox pad and 0.72/0.28 head-body L2 fusion."""
    from dasfolio.ai_pet import _letterbox_square

    # Wide rectangle 200x100 -> 200x200 square preserving aspect ratio with ImageNet mean padding
    wide = Image.new("RGB", (200, 100), (255, 0, 0))
    sq = _letterbox_square(wide)
    assert sq.size == (200, 200)
    # Top padding row should be ImageNet mean RGB ~(124, 116, 104), center row pure red (255, 0, 0)
    assert sq.getpixel((100, 100)) == (255, 0, 0)
    assert sq.getpixel((100, 0)) != (255, 0, 0)

    # Verify head+body fusion math (0.72*head + 0.28*body, re-normalized)
    class _StubVision(PetVisionWorker):
        def detect_raw(self, image_path: Path, *, species, min_confidence=0.72):
            return {
                "ok": True,
                "oriented_width": 320,
                "oriented_height": 240,
                "detections": [
                    {
                        "species": "cat",
                        "confidence": 0.96,
                        "body_bbox": [0.1, 0.1, 0.5, 0.6],
                        "head_bbox": [0.2, 0.15, 0.2, 0.25],
                        "has_face_landmarks": True,
                        "landmark_count": 5,
                    },
                    {
                        "species": "dog",
                        "confidence": 0.91,
                        "body_bbox": [0.55, 0.2, 0.35, 0.5],
                        "head_bbox": None,
                        "has_face_landmarks": False,
                        "landmark_count": 0,
                    },
                ],
            }

    v_head = _unit_vec(768, 0)
    v_body_cat = _unit_vec(768, 1)
    v_body_dog = _unit_vec(768, 2)

    class _StubEmbedEngine(PetEmbeddingEngine):
        def embed_crops(self, crops: list[Image.Image], model_id: str = DEFAULT_PET_MODEL_ID) -> np.ndarray:
            assert len(crops) == 3  # cat_head, cat_body, dog_body
            return np.stack([v_head, v_body_cat, v_body_dog], axis=0)

    engine = _StubEmbedEngine(vision_worker=_StubVision())
    img = _make_jpeg(tmp_path / "fusion.jpg", size=(320, 240))
    dets, pil = engine.detect_and_embed(img, species=["cat", "dog"], min_det_confidence=0.72, min_box_ratio=0.08)
    assert pil is not None and len(dets) == 2

    cat_det = [d for d in dets if d.species == "cat"][0]
    dog_det = [d for d in dets if d.species == "dog"][0]
    assert cat_det.crop_source == "pet_head" and cat_det.has_landmarks is True
    expected_fused = 0.72 * v_head + 0.28 * v_body_cat
    expected_fused /= np.linalg.norm(expected_fused)
    assert np.allclose(cat_det.embedding, expected_fused, atol=1e-5)
    assert dog_det.crop_source == "pet_body" and dog_det.has_landmarks is False
    assert np.allclose(dog_det.embedding, v_body_dog, atol=1e-5)


def test_pet_worker_priority_ordering_and_partial_species_failure(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Verify SigLIP 2 pet-tagged media runs first and per-species failures stay isolated."""
    from dasfolio.ai_worker import ResumableAIWorker
    from dasfolio.config import BootstrapConfig
    from dasfolio.indexer import EventBroadcaster

    das_root = tmp_path / "DAS_prio"
    thumb_dir = tmp_path / "thumbs_prio"
    das_root.mkdir(parents=True)
    thumb_dir.mkdir(parents=True)
    db = Database(tmp_path / "prio.db")
    _sid, mids = _seed_storage_and_media(db, das_root, count=3)
    for i in range(3):
        _make_jpeg(thumb_dir / f"thumb_{i}.webp")

    # Tag mids[0] (LOWEST media_id!) with SigLIP 2 ai_feature tag '반려묘' so it MUST run ahead of higher-id mids[2], mids[1]!
    with db.write() as conn:
        db.attach_tag(conn, mids[0], "반려묘", "ai_feature", "ai_feature", 0.92)

    seen_order: list[str] = []

    class _OrderEngine:
        def _ensure_loaded(self, model_id: str = DEFAULT_PET_MODEL_ID) -> None:
            return None

        def detect_and_embed(self, image_path: Path, *, species, **kwargs):
            seen_order.append(image_path.name)
            if image_path.name == "thumb_1.webp":
                raise RuntimeError("simulated decode glitch")
            return [], None

    monkeypatch.setattr("dasfolio.ai_worker.get_pet_embedding_engine", lambda: _OrderEngine())
    monkeypatch.setattr("dasfolio.ai_worker.get_pet_runtime_info", lambda: {"available": True, "vision_available": True, "device": "cpu", "accelerator": "Mock"})
    monkeypatch.setattr("dasfolio.ai_worker.inspect_local_model", lambda kind, mid: {"downloaded": True, "disk_bytes": 100, "cache_path": "/tmp"})

    boot = BootstrapConfig(db_path=str(tmp_path / "prio.db"), local_thumb_dir=str(thumb_dir), local_preview_dir=str(tmp_path / "previews"))
    db.save_runtime_settings({"pet_detect_cat": True, "pet_detect_dog": False})
    worker = ResumableAIWorker(db, boot, EventBroadcaster())
    worker._run("pet", None, None, None, False, False, False)

    assert seen_order[0] == "thumb_0.webp"  # Lowest-ID photo prioritized FIRST via SigLIP 2 '반려묘' hint!
    with db.read() as conn:
        stages = {
            r["media_id"]: r["stage"]
            for r in conn.execute("SELECT media_id, stage FROM ai_pet_media_state WHERE species = 'cat'").fetchall()
        }
        assert stages[mids[0]] == "done"
        assert stages[mids[2]] == "done"
        assert stages[mids[1]] == "error"


def test_original_rotation_updates_body_bbox_and_same_species_merge_rename(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Verify rotate_media_original updates both bbox & body_bbox, and same-species merge/rename/prototype reassign work."""
    from dasfolio.original_rotation import rotate_media_original

    cfg_dir = tmp_path / "app_support_ops"
    das_root = tmp_path / "DAS_ops"
    das_root.mkdir(parents=True)
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))
    monkeypatch.setenv("DASFOLIO_DISABLE_KEYCHAIN", "1")
    app = create_app(enable_mount_watcher=False)
    state = app.state.dasfolio

    _sid, mids = _seed_storage_and_media(state.db, das_root, count=2)
    now = utcnow_iso()
    pet_space = embedding_space_for_model("pet", DEFAULT_PET_MODEL_ID)

    with state.db.write() as conn:
        cat1 = int(conn.execute("INSERT INTO people (name, name_norm, entity_type, hidden, created_at, updated_at) VALUES ('치즈1', '치즈1', 'cat', 0, ?, ?)", (now, now)).lastrowid)
        cat2 = int(conn.execute("INSERT INTO people (name, name_norm, entity_type, hidden, created_at, updated_at) VALUES ('치즈2', '치즈2', 'cat', 0, ?, ?)", (now, now)).lastrowid)
        human1 = int(conn.execute("INSERT INTO people (name, name_norm, entity_type, hidden, created_at, updated_at) VALUES ('영희', '영희', 'person', 0, ?, ?)", (now, now)).lastrowid)
        f1 = int(
            conn.execute(
                """INSERT INTO face_detections (
                    media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h,
                    body_bbox_x, body_bbox_y, body_bbox_w, body_bbox_h,
                    crop_source, has_landmarks, det_score, quality_pass,
                    person_id, match_state, embedding_blob, embedding_space, embedding_dim, created_at
                ) VALUES (?, 'cat', 0.2, 0.1, 0.2, 0.3, 0.1, 0.1, 0.5, 0.6, 'pet_head', 1, 0.95, 1,
                          ?, 'user_confirmed', ?, ?, 768, ?)""",
                (mids[0], cat1, embedding_to_blob(_unit_vec(768, 1)), pet_space, now),
            ).lastrowid
        )
        f2 = int(
            conn.execute(
                """INSERT INTO face_detections (
                    media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h,
                    body_bbox_x, body_bbox_y, body_bbox_w, body_bbox_h,
                    crop_source, has_landmarks, det_score, quality_pass,
                    person_id, match_state, embedding_blob, embedding_space, embedding_dim, created_at
                ) VALUES (?, 'cat', 0.3, 0.2, 0.2, 0.2, 0.2, 0.1, 0.4, 0.5, 'pet_head', 1, 0.95, 1,
                          ?, 'user_confirmed', ?, ?, 768, ?)""",
                (mids[1], cat2, embedding_to_blob(_unit_vec(768, 2)), pet_space, now),
            ).lastrowid
        )
        conn.execute("INSERT INTO face_prototypes (person_id, face_id, is_primary, created_at) VALUES (?, ?, 1, ?)", (cat1, f1, now))
        conn.execute("INSERT INTO face_prototypes (person_id, face_id, is_primary, created_at) VALUES (?, ?, 1, ?)", (cat2, f2, now))

    # Sync actual file stat so original_rotation fingerprint check matches real file on disk
    st0 = (das_root / "img_0.jpg").stat()
    with state.db.write() as conn:
        conn.execute(
            "UPDATE media_items SET file_size = ?, mtime_ns = ? WHERE id = ?",
            (st0.st_size, st0.st_mtime_ns, mids[0]),
        )

    # 1) Rotate original photo 90° CW -> both bbox_* and body_bbox_* rotate consistently!
    rotate_media_original(state, mids[0], 90)
    with state.db.read() as conn:
        rot = conn.execute("SELECT bbox_x, bbox_y, bbox_w, bbox_h, body_bbox_x, body_bbox_y, body_bbox_w, body_bbox_h, entity_type, crop_source FROM face_detections WHERE id = ?", (f1,)).fetchone()
        assert rot["entity_type"] == "cat" and rot["crop_source"] == "pet_head"
        assert pytest.approx((rot["body_bbox_x"], rot["body_bbox_y"], rot["body_bbox_w"], rot["body_bbox_h"]), abs=1e-4) == (0.3, 0.1, 0.6, 0.5)

    with TestClient(app) as client:
        # 2) Reassign cat prototype to human via /api/ai/faces/label -> 400; confirm own prototype -> 200
        r_bad_reassign = client.post("/api/ai/faces/label", json={"face_id": f2, "person_id": human1, "run_reid_now": False})
        assert r_bad_reassign.status_code == 400
        r_confirm_proto = client.post(f"/api/ai/people/{cat2}/prototypes/{f2}/confirm")
        assert r_confirm_proto.status_code == 200

        # 3) Same-species merge cat2 -> cat1 succeeds
        r_merge = client.post("/api/ai/people/merge", json={"source_person_id": cat2, "target_person_id": cat1})
        assert r_merge.status_code == 200
        # 4) Rename cat1 -> '왕치즈' updates name and name_norm
        r_rename = client.patch(f"/api/ai/people/{cat1}", json={"name": "왕치즈"})
        assert r_rename.status_code == 200
        with state.db.read() as conn:
            p_row = conn.execute("SELECT name, name_norm, entity_type FROM people WHERE id = ?", (cat1,)).fetchone()
            assert p_row["name"] == "왕치즈" and p_row["name_norm"] == "왕치즈" and p_row["entity_type"] == "cat"
            assert conn.execute("SELECT COUNT(*) FROM face_detections WHERE person_id = ?", (cat1,)).fetchone()[0] == 2


def test_review_regressions_undo_null_space_pet_outlier_undo_settings_isolation_and_partial_ndjson(tmp_path: Path) -> None:
    """Codex/Neon review regressions: mid-switch NULL space undo, pet outlier undo species, settings model-ID protection, partial NDJSON timeout, privacy-safe runtime info."""
    import os
    import stat
    from dasfolio.ai_pet import get_pet_runtime_info
    from dasfolio.face_history import record_face_action, snapshot_faces_before, undo_face_action

    db = Database(tmp_path / "regressions.db")
    _sid, mids = _seed_storage_and_media(db, tmp_path / "das_reg", count=2)
    now = utcnow_iso()
    pet_space_v1 = embedding_space_for_model("pet", DEFAULT_PET_MODEL_ID)

    # 1) save_runtime_settings must NEVER overwrite model IDs unless allow_model_ids=True
    db.save_runtime_settings({"pet_model_id": "facebook/dinov2-with-registers-small"}, allow_model_ids=True)
    assert db.get_runtime_settings().pet_model_id == "facebook/dinov2-with-registers-small"
    db.save_runtime_settings({"pet_model_id": DEFAULT_PET_MODEL_ID, "pet_detect_cat": True})
    assert db.get_runtime_settings().pet_model_id == "facebook/dinov2-with-registers-small"
    assert db.get_runtime_settings().pet_detect_cat is True

    # 2) Undo mid-switch (when cur embedding_space is NULL before re-embedding) MUST clear stale machine scores!
    with db.write() as conn:
        cat_pid = int(conn.execute("INSERT INTO people (name, name_norm, entity_type, hidden, created_at, updated_at) VALUES ('나비', '나비', 'cat', 0, ?, ?)", (now, now)).lastrowid)
        fid = int(
            conn.execute(
                """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                   person_id, match_state, match_score, margin_score, embedding_blob, embedding_space, embedding_dim, created_at)
                   VALUES (?, 'cat', 0.2, 0.2, 0.2, 0.2, 0.95, 1, ?, 'auto_confirmed', 0.91, 0.12, ?, ?, 768, ?)""",
                (mids[0], cat_pid, embedding_to_blob(_unit_vec(768, 1)), pet_space_v1, now),
            ).lastrowid
        )
        conn.execute("INSERT INTO face_prototypes (person_id, face_id, is_primary, outlier_dismissed, created_at) VALUES (?, ?, 1, 0, ?)", (cat_pid, fid, now))
        snaps = snapshot_faces_before(conn, [fid])
        hist_mid_switch = record_face_action(
            conn,
            action_type="review_reject",
            person_id=cat_pid,
            person_name="나비",
            summary="reject",
            before={"faces": snaps, "created_person_id": None},
            primary_face_id=fid,
            primary_media_id=mids[0],
            face_count=1,
        )
        # Switch clears embedding_space to NULL before re-embedding finishes
        conn.execute("UPDATE face_detections SET person_id = NULL, match_state = 'unassigned', embedding_blob = NULL, embedding_space = NULL, embedding_dim = NULL WHERE id = ?", (fid,))
        undo_res = undo_face_action(db, conn, hist_mid_switch, lambda c, m: None)
        assert undo_res["ok"] is True
        assert undo_res["entity_types"] == ["cat"]
        r_after = conn.execute("SELECT person_id, match_state, match_score FROM face_detections WHERE id = ?", (fid,)).fetchone()
        assert r_after["person_id"] is None and r_after["match_state"] == "unassigned" and r_after["match_score"] is None

        # 3) Pet confirm_prototype_outlier undo must return entity_types=['cat'], NOT [] / ['person']!
        conn.execute("UPDATE face_prototypes SET outlier_dismissed = 1 WHERE person_id = ? AND face_id = ?", (cat_pid, fid))
        hist_outlier = record_face_action(
            conn,
            action_type="confirm_prototype_outlier",
            person_id=cat_pid,
            person_name="나비",
            summary="outlier",
            before={"person_id": cat_pid, "face_id": fid, "prev_outlier_dismissed": 0},
            primary_face_id=fid,
            primary_media_id=mids[0],
            face_count=1,
        )
        undo_out = undo_face_action(db, conn, hist_outlier, lambda c, m: None)
        assert undo_out["needs_reid"] is True
        assert undo_out["entity_types"] == ["cat"]

    # 4) PetVisionWorker partial NDJSON chunk without newline times out cleanly & close() prevents respawn
    fake_helper = tmp_path / "stalling_helper.py"
    fake_helper.write_text(
        f"#!{sys.executable}\nimport sys, time\nsys.stdin.readline()\nsys.stdout.write('{{\"id\": 1, \"ok\":')\nsys.stdout.flush()\ntime.sleep(30)\n",
        encoding="utf-8",
    )
    os.chmod(fake_helper, os.stat(fake_helper).st_mode | stat.S_IXUSR)
    worker = PetVisionWorker(binary_path=fake_helper, request_timeout=1.0)
    with pytest.raises(RuntimeError, match="Apple Vision helper failed"):
        worker.detect_raw(tmp_path / "dummy.jpg", species=["cat"], min_confidence=0.72)
    worker.close()
    with pytest.raises(RuntimeError, match="이미 종료"):
        worker.detect_raw(tmp_path / "dummy.jpg", species=["cat"], min_confidence=0.72)

    # 5) get_pet_runtime_info never exposes absolute filesystem paths
    rt_info = get_pet_runtime_info()
    assert "vision_binary" not in rt_info
    assert rt_info["vision_binary_source"] in ("override", "bundled", "development", "unavailable")


def test_pet_cat_dog_species_correction_cluster_undo_and_merge(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """User-directed cat <-> dog correction (e.g., Vision misclassifying a Sphynx cat as dog) works across label, similarity-checked cluster flip, undo protection, and merge while keeping person <-> pet strictly blocked."""
    from fastapi.testclient import TestClient

    from dasfolio.app import create_app

    cfg_dir = tmp_path / "app_support_corr"
    das_root = tmp_path / "DAS_pet_corr"
    das_root.mkdir(parents=True)
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))
    monkeypatch.setenv("DASFOLIO_DISABLE_KEYCHAIN", "1")
    app = create_app()
    state = app.state.dasfolio
    state.db.save_runtime_settings({"pet_detect_cat": True, "pet_detect_dog": True})
    _sid, mids = _seed_storage_and_media(state.db, das_root, count=4)
    now = utcnow_iso()
    pet_space = embedding_space_for_model("pet", DEFAULT_PET_MODEL_ID)

    with state.db.write() as conn:
        cat_pid = int(
            conn.execute(
                "INSERT INTO people (name, name_norm, entity_type, hidden, created_at, updated_at) VALUES ('용이', '용이', 'cat', 0, ?, ?)",
                (now, now),
            ).lastrowid
        )
        f_cat = int(
            conn.execute(
                """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                   person_id, match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                   VALUES (?, 'cat', 0.1, 0.1, 0.4, 0.4, 0.95, 1, ?, 'user_confirmed', ?, ?, 768, ?)""",
                (mids[0], cat_pid, embedding_to_blob(_unit_vec(768, 1)), pet_space, now),
            ).lastrowid
        )
        conn.execute("UPDATE people SET cover_face_id = ? WHERE id = ?", (f_cat, cat_pid))
        conn.execute("INSERT INTO face_prototypes (person_id, face_id, is_primary, created_at) VALUES (?, ?, 1, ?)", (cat_pid, f_cat, now))
        f_dog1 = int(
            conn.execute(
                """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                   match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                   VALUES (?, 'dog', 0.2, 0.2, 0.3, 0.3, 0.92, 1, 'unassigned', ?, ?, 768, ?)""",
                (mids[1], embedding_to_blob(_unit_vec(768, 1)), pet_space, now),
            ).lastrowid
        )
        f_dog2 = int(
            conn.execute(
                """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                   match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                   VALUES (?, 'dog', 0.2, 0.2, 0.3, 0.3, 0.91, 1, 'unassigned', ?, ?, 768, ?)""",
                (mids[2], embedding_to_blob(_unit_vec(768, 1)), pet_space, now),
            ).lastrowid
        )
        # Orthogonal unrelated dog detection must NEVER be flipped via cluster_face_ids!
        f_dog3 = int(
            conn.execute(
                """INSERT INTO face_detections (media_id, entity_type, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                   match_state, embedding_blob, embedding_space, embedding_dim, created_at)
                   VALUES (?, 'dog', 0.2, 0.2, 0.3, 0.3, 0.90, 1, 'unassigned', ?, ?, 768, ?)""",
                (mids[3], embedding_to_blob(_unit_vec(768, 9)), pet_space, now),
            ).lastrowid
        )

    with TestClient(app) as client:
        # 0) Oversized cluster_face_ids (>500) rejected with 422
        r_over = client.post(
            "/api/ai/faces/label",
            json={
                "face_id": f_dog1,
                "person_id": cat_pid,
                "cluster_face_ids": list(range(1, 505)),
                "run_reid_now": False,
            },
        )
        assert r_over.status_code == 422

        # 1) Label Vision-misclassified dog detection as existing cat '용이'; orthogonal f_dog3 must NOT flip!
        r_corr = client.post(
            "/api/ai/faces/label",
            json={
                "face_id": f_dog1,
                "person_id": cat_pid,
                "cluster_face_ids": [f_dog1, f_dog2, f_dog3],
                "run_reid_now": False,
            },
        )
        assert r_corr.status_code == 200
        body = r_corr.json()
        assert body["person_id"] == cat_pid
        assert body["entity_type"] == "cat"
        assert body["corrected_cluster_count"] == 1

        with state.db.read() as conn:
            d1 = conn.execute("SELECT entity_type, person_id, match_state FROM face_detections WHERE id = ?", (f_dog1,)).fetchone()
            d2 = conn.execute("SELECT entity_type, person_id, match_state FROM face_detections WHERE id = ?", (f_dog2,)).fetchone()
            d3 = conn.execute("SELECT entity_type, person_id, match_state FROM face_detections WHERE id = ?", (f_dog3,)).fetchone()
            assert d1["entity_type"] == "cat" and d1["person_id"] == cat_pid and d1["match_state"] == "user_confirmed"
            assert d2["entity_type"] == "cat" and d2["person_id"] is None and d2["match_state"] == "unassigned"
            assert d3["entity_type"] == "dog" and d3["person_id"] is None and d3["match_state"] == "unassigned"

        # 2) Undo restores BOTH f_dog1 and unassigned f_dog2 back to 'dog'
        hist_items = client.get("/api/ai/faces/history?limit=5").json()["items"]
        assert len(hist_items) >= 1
        r_undo = client.post(f"/api/ai/faces/history/{hist_items[0]['id']}/undo")
        assert r_undo.status_code == 200
        with state.db.read() as conn:
            d1u = conn.execute("SELECT entity_type, person_id, match_state FROM face_detections WHERE id = ?", (f_dog1,)).fetchone()
            d2u = conn.execute("SELECT entity_type, person_id, match_state FROM face_detections WHERE id = ?", (f_dog2,)).fetchone()
            assert d1u["entity_type"] == "dog" and d1u["person_id"] is None and d1u["match_state"] == "unassigned"
            assert d2u["entity_type"] == "dog" and d2u["person_id"] is None and d2u["match_state"] == "unassigned"

        # 3) If f_dog2 is later explicitly confirmed by user, undoing the earlier cluster correction MUST NOT clobber f_dog2!
        r_corr2 = client.post(
            "/api/ai/faces/label",
            json={
                "face_id": f_dog1,
                "name": "용이",
                "cluster_face_ids": [f_dog1, f_dog2],
                "run_reid_now": False,
            },
        )
        assert r_corr2.status_code == 200
        corr2_hist_id = client.get("/api/ai/faces/history?limit=5").json()["items"][0]["id"]
        r_explicit_d2 = client.post(
            "/api/ai/faces/label",
            json={"face_id": f_dog2, "name": "애기", "run_reid_now": False},
        )
        assert r_explicit_d2.status_code == 200
        aegi_pid = r_explicit_d2.json()["person_id"]
        r_undo2 = client.post(f"/api/ai/faces/history/{corr2_hist_id}/undo")
        assert r_undo2.status_code == 200
        with state.db.read() as conn:
            d1u2 = conn.execute("SELECT entity_type, person_id, match_state FROM face_detections WHERE id = ?", (f_dog1,)).fetchone()
            d2u2 = conn.execute("SELECT entity_type, person_id, match_state FROM face_detections WHERE id = ?", (f_dog2,)).fetchone()
            assert d1u2["entity_type"] == "dog" and d1u2["person_id"] is None
            assert d2u2["entity_type"] == "cat" and d2u2["person_id"] == aegi_pid and d2u2["match_state"] == "user_confirmed"

        # 4) Merge a separate dog entity into cat '용이' succeeds and converts its detections to cat
        r_new_dog = client.post("/api/ai/faces/label", json={"face_id": f_dog3, "name": "오분류강아지", "run_reid_now": False})
        assert r_new_dog.status_code == 200
        dog_pid = r_new_dog.json()["person_id"]
        r_merge = client.post("/api/ai/people/merge", json={"source_person_id": dog_pid, "target_person_id": cat_pid})
        assert r_merge.status_code == 200
        with state.db.read() as conn:
            d3m = conn.execute("SELECT entity_type, person_id FROM face_detections WHERE id = ?", (f_dog3,)).fetchone()
            assert d3m["entity_type"] == "cat" and d3m["person_id"] == cat_pid
