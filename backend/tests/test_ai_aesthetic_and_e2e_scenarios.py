"""End-to-end and scenario unit tests filling coverage gaps for:
1. SigLIP 2 zero-shot aesthetic scoring, DB backfill, and BEST_SHOT cover selection.
2. Mobile backup upload -> targeted indexing -> immediate /api/media gallery visibility.
3. SSE /api/events initial 4-snapshot streaming (via run_in_threadpool).
4. GET /api/directories 6-column projection with storage_id & album_id filters.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from types import SimpleNamespace

import numpy as np
from fastapi.testclient import TestClient
from PIL import Image

from dasfolio import ai_scene
from dasfolio.album_rules import BEST_SHOT_SCORE_SQL
from dasfolio.app import create_app
from dasfolio.config import BootstrapConfig
from dasfolio.db import Database, utcnow_iso
from dasfolio.indexer import EventBroadcaster, ResumableIndexer
from dasfolio.mobile_backup import MobileBackupService, update_storage_inventory_state
from dasfolio.storage_coord import StorageOperationCoordinator


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# ---------------------------------------------------------------------------
# 1. SigLIP 2 Aesthetic Scoring, DB Backfill & Best-Shot Cover Selection
# ---------------------------------------------------------------------------


def test_aesthetic_scoring_backfill_and_best_shot_cover_selection(tmp_path, monkeypatch):
    db = Database(tmp_path / "aes.db")
    now = utcnow_iso()

    # Deterministic 4-D synthetic SigLIP 2 positive/negative prompt embeddings
    engine = ai_scene.SigLIP2Engine()
    engine._aesthetic_pos_embs = np.array([[1.0, 0.0, 0.0, 0.0]], dtype=np.float32)
    engine._aesthetic_neg_embs = np.array([[0.0, 1.0, 0.0, 0.0]], dtype=np.float32)
    monkeypatch.setattr(engine, "_ensure_loaded", lambda model_id=ai_scene.MODEL_ID: None)
    monkeypatch.setattr(ai_scene, "get_scene_engine", lambda: engine)

    good_vec = np.array([0.98, 0.02, 0.1, 0.0], dtype=np.float32)
    bad_vec = np.array([0.02, 0.98, 0.1, 0.0], dtype=np.float32)

    scores = engine.score_aesthetic_matrix(np.stack([good_vec, bad_vec]))
    assert scores[0] > 0.0 and scores[0] <= 80.0
    assert scores[1] < 0.0 and scores[1] >= -80.0
    assert engine.score_aesthetic_vector(good_vec) == float(scores[0])

    with db.write() as conn:
        conn.execute(
            "INSERT INTO storages (id, name, root_abs_path, last_mount_path, status, created_at, updated_at) VALUES (1, 'S1', ?, ?, 'online', ?, ?)",
            (str(tmp_path), str(tmp_path), now, now),
        )
        for mid, fname in [(1, "UGLY_BLUR.jpg"), (2, "STUNNING_SHOT.jpg"), (3, "BAD_DIM.jpg")]:
            conn.execute(
                """
                INSERT INTO media_items (
                    id, storage_id, rel_path, filename, dir_path, stem, ext, media_type,
                    file_size, mtime_ns, full_sha256, index_stage, is_missing, hidden,
                    width, height, captured_at, date_source, created_at, updated_at
                ) VALUES (?, 1, ?, ?, 'Trip', ?, '.jpg', 'photo', 5000, 100, ?, 'geocoded', 0, 0,
                          4000, 3000, '2025-05-01T12:00:00', 'exif', ?, ?)
                """,
                (mid, f"Trip/{fname}", fname, f"S{mid}", f"sha_{mid}", now, now),
            )
        conn.execute(
            "INSERT INTO ai_media_state (media_id, scene_stage, scene_embedding_blob, updated_at) VALUES (1, 'done', ?, ?)",
            (bad_vec.tobytes(), now),
        )
        conn.execute(
            "INSERT INTO ai_media_state (media_id, scene_stage, scene_embedding_blob, updated_at) VALUES (2, 'done', ?, ?)",
            (good_vec.tobytes(), now),
        )
        # Mismatched vector byte length (e.g. from older model) must be skipped safely without crashing
        conn.execute(
            "INSERT INTO ai_media_state (media_id, scene_stage, scene_embedding_blob, updated_at) VALUES (3, 'done', ?, ?)",
            (b"\x00" * 8, now),
        )

    updated = ai_scene.backfill_aesthetic_scores_db(db)
    assert updated == 2

    with db.read() as conn:
        rows = conn.execute(
            f"""
            SELECT m.id, m.aesthetic_score, {BEST_SHOT_SCORE_SQL} AS best_score
            FROM media_items m
            WHERE m.is_missing = 0 AND m.hidden = 0
            ORDER BY best_score DESC, m.id DESC
            """
        ).fetchall()
    # High-aesthetic photo (id=2) MUST rank #1 ahead of low-aesthetic photo (id=1)
    assert rows[0]["id"] == 2
    assert rows[0]["aesthetic_score"] > 0.0
    assert rows[-1]["id"] == 1
    assert rows[-1]["aesthetic_score"] < 0.0


# ---------------------------------------------------------------------------
# 2. Mobile Backup Upload -> Targeted Index -> Immediate /api/media Visibility
# ---------------------------------------------------------------------------


def test_mobile_backup_upload_to_targeted_index_to_gallery_e2e(tmp_path, monkeypatch):
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "cfg"))
    monkeypatch.setenv("DASFOLIO_DISABLE_KEYCHAIN", "1")
    das_root = tmp_path / "das_e2e"
    (das_root / "MobileBackup" / "UserA").mkdir(parents=True)

    app = create_app(
        BootstrapConfig(
            db_path=str(tmp_path / "e2e.db"),
            local_thumb_dir=str(tmp_path / "thumbs"),
            local_preview_dir=str(tmp_path / "previews"),
            auth_mode="none",
        )
    )
    state = app.state.dasfolio
    now = utcnow_iso()
    with state.db.write() as conn:
        conn.execute(
            """
            INSERT INTO storages (
                id, name, root_abs_path, last_mount_path, status,
                mobile_backup_base_rel_path, created_at, updated_at
            ) VALUES (1, 'E2E-DAS', ?, ?, 'online', 'MobileBackup', ?, ?)
            """,
            (str(das_root), str(tmp_path), now, now),
        )
        update_storage_inventory_state(conn, storage_id=1, complete=True, error_count=0)

    # Create a real JPEG payload in memory
    tmp_jpg = tmp_path / "phone_photo.jpg"
    Image.new("RGB", (120, 90), (40, 120, 240)).save(tmp_jpg, format="JPEG")
    payload = tmp_jpg.read_bytes()
    sha = _sha256(payload)

    # 1. check_batch -> upload_required
    chk = state.mobile_backup.check_batch(
        items=[{"client_id": "0", "file_size": len(payload), "sha256": sha}],
        mode="backup",
    )
    assert chk["results"][0]["status"] == "upload_required"

    # 2. init_upload -> put_chunk -> complete_upload
    init_res = state.mobile_backup.init_upload(
        device_id="dev-e2e",
        principal_id="dev-e2e",
        catalog_epoch=1,
        storage_id=1,
        target_subdir="MobileBackup/UserA",
        filename="IMG_E2E_001.jpg",
        file_size=len(payload),
        sha256=sha,
        captured_at_ms=1746000000000,
        captured_local_yymmdd="250501",
        live_group_id=None,
    )
    uid = init_res["upload_id"]
    lease = init_res["lease_generation"]
    state.mobile_backup.put_chunk(
        upload_id=uid,
        device_id="dev-e2e",
        catalog_epoch=1,
        offset=0,
        lease_generation=lease,
        data=payload,
        recheck_auth=lambda: None,
    )
    comp = state.mobile_backup.complete_upload(
        upload_id=uid,
        device_id="dev-e2e",
        catalog_epoch=1,
        lease_generation=lease,
        recheck_auth=lambda: None,
    )
    assert comp["status"] == "uploaded"
    media_id = comp["media_id"]

    # 3. Targeted indexing drains the queue immediately (no full os.walk!)
    state.mobile_backup.drain_index_queue_once()

    # 4. Uploaded photo is immediately geocoded, has a thumbnail, and appears in GET /api/media
    client = TestClient(app)
    res = client.get("/api/media", params={"storage_id": 1, "stack_similar": False})
    assert res.status_code == 200
    items = res.json()["items"]
    assert any(it["id"] == media_id and it["index_stage"] == "geocoded" for it in items)
    thumb_res = client.get(f"/api/media/{media_id}/thumb")
    assert thumb_res.status_code == 200


# ---------------------------------------------------------------------------
# 3. SSE /api/events Initial 4 Snapshots (via run_in_threadpool)
# ---------------------------------------------------------------------------


def test_sse_events_initial_four_snapshots(tmp_path, monkeypatch):
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "cfg_sse"))
    monkeypatch.setenv("DASFOLIO_DISABLE_KEYCHAIN", "1")
    app = create_app(
        BootstrapConfig(
            db_path=str(tmp_path / "sse.db"),
            local_thumb_dir=str(tmp_path / "thumbs"),
            local_preview_dir=str(tmp_path / "previews"),
            auth_mode="none",
        )
    )
    state = app.state.dasfolio
    client = TestClient(app)
    seen_types: list[str] = []
    with client.stream("GET", "/api/events") as resp:
        assert resp.status_code == 200
        for line in resp.iter_lines():
            if not line or not line.startswith("data: "):
                continue
            msg = json.loads(line[6:])
            seen_types.append(msg["type"])
            if len(seen_types) >= 4:
                state.broadcaster.close_all()
                break

    assert seen_types == [
        "indexer_status",
        "ai_status",
        "ai_readiness",
        "mobile_backup_status",
    ]


# ---------------------------------------------------------------------------
# 4. GET /api/directories 6-Column Projection + storage_id & album_id Filters
# ---------------------------------------------------------------------------


def test_list_directories_projection_filters_and_counts(tmp_path, monkeypatch):
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "cfg_dir"))
    monkeypatch.setenv("DASFOLIO_DISABLE_KEYCHAIN", "1")
    app = create_app(
        BootstrapConfig(
            db_path=str(tmp_path / "dirs.db"),
            local_thumb_dir=str(tmp_path / "thumbs"),
            local_preview_dir=str(tmp_path / "previews"),
            auth_mode="none",
        )
    )
    state = app.state.dasfolio
    now = utcnow_iso()
    with state.db.write() as conn:
        for sid in (1, 2):
            conn.execute(
                "INSERT INTO storages (id, name, root_abs_path, last_mount_path, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'online', ?, ?)",
                (sid, f"DAS-{sid}", str(tmp_path / f"das_{sid}"), str(tmp_path), now, now),
            )
        # Storage 1, DirA: 1 photo (high aesthetic), 1 raw, 1 video
        conn.execute(
            """
            INSERT INTO media_items (
                id, storage_id, rel_path, filename, dir_path, stem, ext, media_type,
                file_size, mtime_ns, full_sha256, index_stage, is_missing, hidden,
                aesthetic_score, created_at, updated_at
            ) VALUES
                (10, 1, 'DirA/best.jpg', 'best.jpg', 'DirA', 'best', '.jpg', 'photo', 1000, 1, 's10', 'geocoded', 0, 0, 55.0, ?, ?),
                (11, 1, 'DirA/raw.dng', 'raw.dng', 'DirA', 'raw', '.dng', 'raw', 2000, 1, 's11', 'geocoded', 0, 0, 5.0, ?, ?),
                (12, 1, 'DirA/vid.mov', 'vid.mov', 'DirA', 'vid', '.mov', 'video', 3000, 1, 's12', 'geocoded', 0, 0, NULL, ?, ?),
                (20, 2, 'DirB/other.jpg', 'other.jpg', 'DirB', 'other', '.jpg', 'photo', 4000, 1, 's20', 'geocoded', 0, 0, 10.0, ?, ?)
            """,
            (now, now, now, now, now, now, now, now),
        )
        conn.execute(
            "INSERT INTO albums (id, name, created_at, updated_at) VALUES (1, 'FavAlbum', ?, ?)",
            (now, now),
        )
        conn.execute(
            "INSERT INTO album_items (album_id, media_id, added_at) VALUES (1, 10, ?)",
            (now,),
        )

    client = TestClient(app)

    # All storages
    all_dirs = client.get("/api/directories").json()["directories"]
    assert len(all_dirs) == 2
    dir_a = next(d for d in all_dirs if d["dir_path"] == "DirA")
    assert dir_a["item_count"] == 3
    assert dir_a["raw_count"] == 1
    assert dir_a["video_count"] == 1
    assert dir_a["total_bytes"] == 6000
    assert dir_a["cover_media_id"] == 10  # Highest aesthetic_score photo chosen as cover!

    # Filtered by storage_id=2
    s2_dirs = client.get("/api/directories", params={"storage_id": 2}).json()["directories"]
    assert [d["dir_path"] for d in s2_dirs] == ["DirB"]

    # Filtered by album_id=1
    alb_dirs = client.get("/api/directories", params={"album_id": 1}).json()["directories"]
    assert len(alb_dirs) == 1
    assert alb_dirs[0]["dir_path"] == "DirA"
    assert alb_dirs[0]["item_count"] == 1
