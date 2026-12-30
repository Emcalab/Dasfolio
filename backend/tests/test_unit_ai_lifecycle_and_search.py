"""Unit tests for AI model lifecycle 4-step tracking, antelopev2 flattening, IoU, and chunked semantic search."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest

from dasfolio.ai_face import embedding_to_blob
from dasfolio.ai_models import (
    AIModelLifecycleManager,
    build_model_comparison,
    inspect_local_model,
    normalize_insightface_model_dir,
)
from dasfolio.ai_scene import semantic_search_db
from dasfolio.ai_worker import _bbox_iou
from dasfolio.db import Database


def test_normalize_insightface_model_dir_flattens_double_nested_antelopev2(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    nested = tmp_path / ".insightface" / "models" / "antelopev2" / "antelopev2"
    nested.mkdir(parents=True)
    # Two >1MB ONNX files simulating detector + recognition model
    (nested / "scrfd_10g_bnkps.onnx").write_bytes(b"\x00" * 1_100_000)
    (nested / "glintr100.onnx").write_bytes(b"\x00" * 1_200_000)

    changed = normalize_insightface_model_dir("antelopev2")
    assert changed is True
    top = tmp_path / ".insightface" / "models" / "antelopev2"
    assert (top / "scrfd_10g_bnkps.onnx").is_file()
    assert (top / "glintr100.onnx").is_file()
    assert not nested.exists()

    # Now inspect_local_model must report installed=True
    info = inspect_local_model("face", "antelopev2")
    assert info["downloaded"] is True
    assert info["disk_bytes"] >= 2_300_000


def test_inspect_local_model_rejects_partial_downloads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))

    # Only 1 tiny ONNX file -> NOT complete
    fdir = tmp_path / ".insightface" / "models" / "buffalo_l"
    fdir.mkdir(parents=True)
    (fdir / "det.onnx").write_bytes(b"tiny")
    assert inspect_local_model("face", "buffalo_l")["downloaded"] is False

    # Scene snapshot with config.json only (missing safetensors weights) -> NOT complete
    snap = (
        tmp_path
        / ".cache"
        / "huggingface"
        / "hub"
        / "models--google--siglip2-base-patch16-256"
        / "snapshots"
        / "rev1"
    )
    snap.mkdir(parents=True)
    (snap / "config.json").write_text("{}", encoding="utf-8")
    assert inspect_local_model("scene", "google/siglip2-base-patch16-256")["downloaded"] is False

    # Adding >10MB safetensors completes it
    (snap / "model.safetensors").write_bytes(b"\x00" * 10_500_000)
    assert inspect_local_model("scene", "google/siglip2-base-patch16-256")["downloaded"] is True


def test_ai_lifecycle_manager_steps_progress_and_error_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    emitted: list[dict] = []
    mgr = AIModelLifecycleManager(emit_cb=lambda p: emitted.append(p))

    mgr.start_session([("face", "buffalo_l", "installing"), ("scene", "google/siglip2-base-patch16-256", "installing")])
    mgr.update_step("face", "download", "running", detail="120 MB / ~281 MB (43%)", percent=42.0, downloaded_mb=120.0)
    mgr.append_log("face", "step", "[2/4] buffalo_l 다운로드 중")

    r1 = mgr.emit("buffalo_l", "google/siglip2-base-patch16-256")
    assert r1["any_busy"] is True
    assert r1["face"]["percent"] == 42.0
    assert r1["face"]["steps"][0]["status"] == "done"
    assert r1["face"]["steps"][1]["status"] == "running"
    assert len(r1["logs"]) == 1
    assert len(emitted) == 1

    # Triggering error marks the running step as error and sets has_error=True
    mgr.append_log("face", "error", "네트워크 타임아웃")
    mgr.set_op_state("face", "error", target_model_id="buffalo_l", message="네트워크 타임아웃")
    r2 = mgr.get_readiness("buffalo_l", "google/siglip2-base-patch16-256")
    assert r2["has_error"] is True
    assert r2["face"]["op_state"] == "error"
    assert r2["face"]["steps"][1]["status"] == "error"
    assert any(l["level"] == "error" for l in r2["logs"])


def test_bbox_iou_and_model_comparison() -> None:
    assert _bbox_iou((0.1, 0.1, 0.4, 0.4), (0.1, 0.1, 0.4, 0.4)) == pytest.approx(1.0)
    assert _bbox_iou((0.0, 0.0, 0.2, 0.2), (0.5, 0.5, 0.2, 0.2)) == 0.0
    assert _bbox_iou((0.1, 0.1, 0.4, 0.4), (0.2, 0.2, 0.4, 0.4)) > 0.35

    cmp_scene = build_model_comparison(
        "scene",
        "google/siglip2-base-patch16-256",
        "google/siglip2-so400m-patch14-384",
        affected_items=500,
    )
    assert cmp_scene["deltas"]["accuracy"] > 0
    assert cmp_scene["requires_reembed"] is True
    assert cmp_scene["affected_items"] == 500


def test_chunked_semantic_search_db_top_k_accuracy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = Database(tmp_path / "sem.db")
    rng = np.random.default_rng(7)
    q_vec = rng.normal(size=768).astype(np.float32)
    q_vec /= np.linalg.norm(q_vec)

    class _FakeSceneEngine:
        def encode_query(self, query: str, model_id: str = "") -> np.ndarray:
            return q_vec

    monkeypatch.setattr("dasfolio.ai_scene.get_scene_engine", lambda: _FakeSceneEngine())

    with db.write() as conn:
        sid = int(
            conn.execute(
                "INSERT INTO storages (name, root_abs_path, last_mount_path, status, created_at, updated_at) VALUES ('S', '/tmp', '/', 'online', '2026-01-01', '2026-01-01')"
            ).lastrowid
        )
        best_mid = -1
        for i in range(35):
            mid = int(
                conn.execute(
                    """
                    INSERT INTO media_items (
                        storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                        file_size, mtime_ns, created_at, updated_at
                    ) VALUES (?, ?, '', ?, ?, '.jpg', 'photo', 100, ?, '2026-01-01', '2026-01-01')
                    """,
                    (sid, f"img_{i}.jpg", f"img_{i}.jpg", f"img_{i}", i),
                ).lastrowid
            )
            if i == 27:
                v = q_vec.copy()
                best_mid = mid
            else:
                noise = rng.normal(size=768).astype(np.float32)
                noise /= np.linalg.norm(noise)
                v = 0.2 * q_vec + 0.8 * noise
                v /= np.linalg.norm(v)
            conn.execute(
                "INSERT INTO ai_media_state (media_id, face_stage, scene_stage, scene_embedding_blob, updated_at) VALUES (?, 'done', 'done', ?, '2026-01-01')",
                (mid, embedding_to_blob(v)),
            )

    # Use tiny chunk_size=10 to force 4 chunks across 35 items
    hits = semantic_search_db(db, "sunset", top_k=5, min_score=0.01, chunk_size=10)
    assert len(hits) == 5
    assert hits[0][0] == best_mid
    assert hits[0][1] == pytest.approx(1.0, abs=1e-3)
    # Strictly sorted descending
    scores = [sc for _, sc in hits]
    assert scores == sorted(scores, reverse=True)

    # Copies can cross score chunks. Rank one winner per group before top-k.
    members = [mid for mid, _ in hits[:3]]
    groups = {mid: members for mid in members}
    grouped = semantic_search_db(db, "sunset", top_k=3, min_score=0.01, chunk_size=2, groups=groups)
    assert grouped == [hits[0], *hits[3:5]]
    filtered = semantic_search_db(db, "sunset", top_k=2, min_score=0.01, chunk_size=2,
                                  groups=groups, allowed_ids={mid for mid, _ in hits[1:]})
    assert filtered == [hits[1], hits[3]]


def test_face_reid_group_mode_prevents_centroid_dilution_and_allows_same_photo_multi_match(
    tmp_path: Path,
) -> None:
    from dasfolio.ai_face import run_high_precision_reid

    db = Database(tmp_path / "group_reid.db")

    # Four mutually orthogonal unit embeddings (simulating 4 distinct colleagues)
    e = np.eye(512, dtype=np.float32)
    v0, v1, v2, v3 = e[0], e[1], e[2], e[3]

    with db.write() as conn:
        sid = int(
            conn.execute(
                "INSERT INTO storages (name, root_abs_path, last_mount_path, status, created_at, updated_at) "
                "VALUES ('S', '/tmp', '/', 'online', '2026-01-01', '2026-01-01')"
            ).lastrowid
        )
        mids = []
        for i in range(5):
            mid = int(
                conn.execute(
                    "INSERT INTO media_items ("
                    "storage_id, rel_path, dir_path, filename, stem, ext, media_type, "
                    "file_size, mtime_ns, created_at, updated_at"
                    ") VALUES (?, ?, '', ?, ?, '.jpg', 'photo', 100, ?, '2026-01-01', '2026-01-01')",
                    (sid, f"g_{i}.jpg", f"g_{i}.jpg", f"g_{i}", i),
                ).lastrowid
            )
            mids.append(mid)

        pid = int(
            conn.execute(
                "INSERT INTO people (name, cover_face_id, hidden, is_group, created_at, updated_at) "
                "VALUES ('출사 동호회', NULL, 0, 0, '2026-01-01', '2026-01-01')"
            ).lastrowid
        )
        # 4 completely distinct people registered as prototypes on one person_id
        for idx, vec in enumerate((v0, v1, v2, v3)):
            fid = int(
                conn.execute(
                    "INSERT INTO face_detections ("
                    "media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass, "
                    "person_id, match_state, embedding_blob, created_at"
                    ") VALUES (?, 0.1, 0.1, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', ?, '2026-01-01')",
                    (mids[idx], pid, embedding_to_blob(vec)),
                ).lastrowid
            )
            conn.execute(
                "INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at) "
                "VALUES (?, ?, 1, 'user', '2026-01-01')",
                (pid, fid),
            )

        # Group photo (mids[4]) containing TWO colleagues (v0 and v1) in the same image
        f_colleague_a = int(
            conn.execute(
                "INSERT INTO face_detections ("
                "media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass, "
                "person_id, match_state, embedding_blob, created_at"
                ") VALUES (?, 0.1, 0.1, 0.2, 0.2, 0.98, 1, NULL, 'unassigned', ?, '2026-01-01')",
                (mids[4], embedding_to_blob(v0)),
            ).lastrowid
        )
        f_colleague_b = int(
            conn.execute(
                "INSERT INTO face_detections ("
                "media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass, "
                "person_id, match_state, embedding_blob, created_at"
                ") VALUES (?, 0.5, 0.1, 0.2, 0.2, 0.98, 1, NULL, 'unassigned', ?, '2026-01-01')",
                (mids[4], embedding_to_blob(v1)),
            ).lastrowid
        )

    # 1) With is_group=0 (default individual mode):
    #    Centroid is diluted (dot=0.5 => score = 0.72*1.0 + 0.28*0.5 = 0.86) and same-photo exclusion
    #    allows at most 1 auto_confirmed face in mids[4].
    run_high_precision_reid(db, auto_threshold=0.90, review_threshold=0.70, margin_threshold=0.05)
    with db.read() as conn:
        rows_ind = {
            int(r["id"]): (r["match_state"], float(r["match_score"] or 0.0))
            for r in conn.execute(
                "SELECT id, match_state, match_score FROM face_detections WHERE id IN (?, ?)",
                (f_colleague_a, f_colleague_b),
            ).fetchall()
        }
    assert rows_ind[f_colleague_a][0] != "auto_confirmed"
    assert rows_ind[f_colleague_b][0] != "auto_confirmed"
    assert rows_ind[f_colleague_a][1] == pytest.approx(0.86, abs=1e-3)

    # 2) Enable is_group=1:
    #    Pure max-prototype matching (score=1.0) + same-photo multi-match => BOTH colleagues auto_confirmed!
    with db.write() as conn:
        conn.execute("UPDATE people SET is_group = 1 WHERE id = ?", (pid,))
    run_high_precision_reid(db, auto_threshold=0.90, review_threshold=0.70, margin_threshold=0.05)
    with db.read() as conn:
        rows_grp = {
            int(r["id"]): (r["person_id"], r["match_state"], float(r["match_score"] or 0.0))
            for r in conn.execute(
                "SELECT id, person_id, match_state, match_score FROM face_detections WHERE id IN (?, ?)",
                (f_colleague_a, f_colleague_b),
            ).fetchall()
        }
    assert rows_grp[f_colleague_a] == (pid, "auto_confirmed", pytest.approx(1.0, abs=1e-3))
    assert rows_grp[f_colleague_b] == (pid, "auto_confirmed", pytest.approx(1.0, abs=1e-3))


def test_face_action_history_record_and_undo_lifecycle(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from fastapi.testclient import TestClient
    from dasfolio.app import AppState, create_app

    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "cfg"))
    state = AppState()
    app = create_app(enable_mount_watcher=False, shared_state=state)

    with state.db.write() as conn:
        sid = int(
            conn.execute(
                "INSERT INTO storages (name, root_abs_path, last_mount_path, status, created_at, updated_at) "
                "VALUES ('S', '/tmp', '/', 'online', '2026-01-01', '2026-01-01')"
            ).lastrowid
        )
        mid = int(
            conn.execute(
                "INSERT INTO media_items ("
                "storage_id, rel_path, dir_path, filename, stem, ext, media_type, "
                "file_size, mtime_ns, created_at, updated_at"
                ") VALUES (?, 'a.jpg', '', 'a.jpg', 'a', '.jpg', 'photo', 100, 1, '2026-01-01', '2026-01-01')",
                (sid,),
            ).lastrowid
        )
        vec = np.eye(512, dtype=np.float32)[0]
        fid1 = int(
            conn.execute(
                "INSERT INTO face_detections ("
                "media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass, "
                "person_id, match_state, embedding_blob, created_at"
                ") VALUES (?, 0.1, 0.1, 0.2, 0.2, 0.99, 1, NULL, 'unassigned', ?, '2026-01-01')",
                (mid, embedding_to_blob(vec)),
            ).lastrowid
        )
        fid2 = int(
            conn.execute(
                "INSERT INTO face_detections ("
                "media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass, "
                "person_id, match_state, embedding_blob, created_at"
                ") VALUES (?, 0.5, 0.1, 0.2, 0.2, 0.98, 1, NULL, 'unassigned', ?, '2026-01-01')",
                (mid, embedding_to_blob(vec)),
            ).lastrowid
        )

    with TestClient(app) as client:
        # 1. Label fid1 as a new person
        r_lbl = client.post(
            "/api/ai/faces/label",
            json={"face_id": fid1, "name": "잘못지정", "add_as_prototype": True, "run_reid_now": False},
        )
        assert r_lbl.status_code == 200
        pid = r_lbl.json()["person_id"]

        # 2. Ignore proposal fid2
        r_ign = client.post("/api/ai/faces/proposals/ignore", json={"face_ids": [fid2]})
        assert r_ign.status_code == 200

        # 3. History lists both actions newest-first
        r_hist = client.get("/api/ai/faces/history")
        assert r_hist.status_code == 200
        items = r_hist.json()["items"]
        assert len(items) == 2
        assert items[0]["action_type"] == "proposal_ignore"
        assert items[1]["action_type"] == "label"
        assert items[1]["person_name"] == "잘못지정"

        # 4. Undo label -> fid1 back to unassigned, prototype deleted, empty newly-created person deleted
        label_hist_id = items[1]["id"]
        r_undo1 = client.post(f"/api/ai/faces/history/{label_hist_id}/undo")
        assert r_undo1.status_code == 200
        assert r_undo1.json()["restored_faces"] == 1
        assert r_undo1.json()["reid_queued"] is True

        # Double undo returns 409 Conflict
        assert client.post(f"/api/ai/faces/history/{label_hist_id}/undo").status_code == 409

        with state.db.read() as conn:
            f1 = conn.execute("SELECT person_id, match_state FROM face_detections WHERE id=?", (fid1,)).fetchone()
            assert (f1["person_id"], f1["match_state"]) == (None, "unassigned")
            assert conn.execute("SELECT COUNT(*) FROM face_prototypes WHERE face_id=?", (fid1,)).fetchone()[0] == 0
            assert conn.execute("SELECT COUNT(*) FROM people WHERE id=?", (pid,)).fetchone()[0] == 0

        # 5. Undo proposal ignore -> fid2 returns to unassigned
        ign_hist_id = items[0]["id"]
        r_undo2 = client.post(f"/api/ai/faces/history/{ign_hist_id}/undo")
        assert r_undo2.status_code == 200
        with state.db.read() as conn:
            f2 = conn.execute("SELECT match_state FROM face_detections WHERE id=?", (fid2,)).fetchone()
            assert f2["match_state"] == "unassigned"

        # 6. Label fid1 again, toggle group mode, rename, review_reject fid2 -> undo each in reverse
        r_lbl2 = client.post(
            "/api/ai/faces/label",
            json={"face_id": fid1, "name": "동호회A", "add_as_prototype": True, "run_reid_now": False},
        )
        assert r_lbl2.status_code == 200
        pid2 = r_lbl2.json()["person_id"]

        assert client.patch(f"/api/ai/people/{pid2}", json={"is_group": True}).status_code == 200
        assert client.patch(f"/api/ai/people/{pid2}", json={"name": "동호회B", "expected_name": "동호회A"}).status_code == 200

        with state.db.write() as conn:
            conn.execute(
                "UPDATE face_detections SET person_id=?, match_state='needs_review', match_score=0.61 WHERE id=?",
                (pid2, fid2),
            )
        assert client.post(f"/api/ai/faces/{fid2}/review", json={"action": "reject", "expected_person_id": pid2}).status_code == 200

        h_latest = client.get("/api/ai/faces/history?include_undone=false").json()["items"]
        types = [it["action_type"] for it in h_latest[:4]]
        assert types == ["review_reject", "rename", "group_toggle", "label"]

        # Undo review_reject -> fid2 returns to needs_review for pid2
        assert client.post(f"/api/ai/faces/history/{h_latest[0]['id']}/undo").status_code == 200
        with state.db.read() as conn:
            f2_restored = conn.execute("SELECT person_id, match_state FROM face_detections WHERE id=?", (fid2,)).fetchone()
            assert (f2_restored["person_id"], f2_restored["match_state"]) == (pid2, "needs_review")

        # Undo rename -> back to '동호회A'
        assert client.post(f"/api/ai/faces/history/{h_latest[1]['id']}/undo").status_code == 200
        with state.db.read() as conn:
            assert conn.execute("SELECT name FROM people WHERE id=?", (pid2,)).fetchone()["name"] == "동호회A"

        # Undo group_toggle -> back to is_group=0
        assert client.post(f"/api/ai/faces/history/{h_latest[2]['id']}/undo").status_code == 200
        with state.db.read() as conn:
            assert conn.execute("SELECT is_group FROM people WHERE id=?", (pid2,)).fetchone()["is_group"] == 0
