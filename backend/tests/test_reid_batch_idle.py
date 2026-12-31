"""Tests for idle-deferred batch Re-ID queue, instant flush, chunked writes, and WAL passive checkpoint."""

from __future__ import annotations

import threading
import time
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np

from dasfolio.ai_face import embedding_to_blob, run_high_precision_reid
from dasfolio.ai_worker import DEFAULT_REID_IDLE_DELAY_SEC, ReIDQueue, ResumableAIWorker
from dasfolio.db import Database, utcnow_iso


def _make_db(tmp_path) -> Database:
    db = Database(tmp_path / "reid_batch.db")
    now = utcnow_iso()
    with db.write() as conn:
        conn.execute(
            "INSERT INTO storages (name, last_mount_path, root_abs_path, status, created_at, updated_at) VALUES (?, ?, ?, 'online', ?, ?)",
            ("DAS", str(tmp_path), str(tmp_path), now, now),
        )
        sid = conn.execute("SELECT id FROM storages").fetchone()["id"]
        for i in range(1, 6):
            conn.execute(
                """
                INSERT INTO media_items (storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                                         file_size, mtime_ns, is_missing, index_stage, hidden, created_at, updated_at)
                VALUES (?, ?, '', ?, ?, '.jpg', 'photo', 1000, 1, 0, 'geocoded', 0, ?, ?)
                """,
                (sid, f"img_{i}.jpg", f"img_{i}.jpg", f"img_{i}", now, now),
            )
    return db


def test_reid_queue_coalesces_burst_during_idle_window_and_flushes_immediately(tmp_path, monkeypatch):
    db = _make_db(tmp_path)
    events = Mock()
    queue = ReIDQueue(events, idle_delay_sec=30.0)
    calls: list[int] = []
    done = threading.Event()

    def fake_reid(target_db, **kwargs):
        calls.append(1)
        kwargs["on_progress"](10, 10, "done")
        done.set()
        return {"auto_confirmed": 1, "needs_review": 0, "unassigned": 0}

    monkeypatch.setattr("dasfolio.ai_worker.run_high_precision_reid", fake_reid)

    # Burst of 3 edits during 30s quiet window must stay queued without launching Re-ID prematurely
    queue.enqueue(db, None)
    queue.enqueue(db, None)
    queue.enqueue(db, None)
    time.sleep(0.15)
    st = queue.status()
    assert st["state"] == "queued"
    assert st["pending_changes"] == 3
    assert st["auto_run_at"] is not None
    assert calls == []
    assert queue.is_busy() is True
    assert queue.active() is False

    # Manual "인물 일괄 매칭" flush triggers immediately (0s delay) and runs once for all 3 changes
    queue.flush_now(db, None)
    assert done.wait(3.0)
    assert queue.wait(3.0, cancel_queued=False)
    assert calls == [1]
    final_st = queue.status()
    assert final_st["state"] == "completed"
    assert final_st["percent"] == 100
    assert final_st["pending_changes"] == 0
    assert final_st["auto_run_at"] is None
    assert queue.is_busy() is False


def test_reid_queue_shutdown_cancels_sleeping_idle_wait_immediately(tmp_path, monkeypatch):
    db = _make_db(tmp_path)
    events = Mock()
    queue = ReIDQueue(events, idle_delay_sec=60.0)
    called = False

    def fake_reid(target_db, **kwargs):
        nonlocal called
        called = True
        return {"auto_confirmed": 0, "needs_review": 0, "unassigned": 0}

    monkeypatch.setattr("dasfolio.ai_worker.run_high_precision_reid", fake_reid)
    queue.enqueue(db, None)
    assert queue.status()["state"] == "queued"

    t0 = time.monotonic()
    stopped = queue.wait(2.0, cancel_queued=True)
    elapsed = time.monotonic() - t0
    assert stopped is True
    assert elapsed < 1.0
    assert called is False
    assert queue.status()["state"] == "idle"


def test_face_directory_defers_background_rebuild_while_reid_busy(tmp_path):
    db = _make_db(tmp_path)
    events = Mock()
    worker = ResumableAIWorker(
        db,
        SimpleNamespace(
            db_path=str(db.db_path),
            local_thumb_cache_dir=str(tmp_path / "thumbs"),
            local_preview_cache_dir=str(tmp_path / "previews"),
        ),
        events,
    )
    assert worker.reid._idle_delay_sec == DEFAULT_REID_IDLE_DELAY_SEC
    state = SimpleNamespace(ai_worker=worker)
    db.face_directory._state = state
    assert db.face_directory._should_defer_background() is False
    worker.reid.set_idle_delay(60.0)
    worker.queue_reid(db)
    try:
        assert db.face_directory._should_defer_background() is True
    finally:
        assert worker.stop_and_wait(2.0) is True
    assert db.face_directory._should_defer_background() is False


def test_streaming_chunked_reid_matches_and_checkpoints_wal(tmp_path):
    db = _make_db(tmp_path)
    now = utcnow_iso()
    vec_a = np.zeros(512, dtype=np.float32)
    vec_a[0] = 1.0
    vec_b = np.zeros(512, dtype=np.float32)
    vec_b[1] = 1.0

    with db.write() as conn:
        conn.execute(
            "INSERT INTO people (name, hidden, created_at, updated_at) VALUES ('Alice', 0, ?, ?)",
            (now, now),
        )
        pid = conn.execute("SELECT id FROM people WHERE name = 'Alice'").fetchone()["id"]
        # Face 1: user_confirmed prototype for Alice
        conn.execute(
            """
            INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                         person_id, match_state, match_score, margin_score, embedding_blob, created_at)
            VALUES (1, 0.1, 0.1, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
            """,
            (pid, embedding_to_blob(vec_a), now),
        )
        proto_fid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        conn.execute(
            "INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at) VALUES (?, ?, 1, 'user', ?)",
            (pid, proto_fid, now),
        )
        # Unassigned faces across multiple media items: 2 match Alice, 1 does not
        for mid, vec in [(2, vec_a), (3, vec_a), (4, vec_b)]:
            conn.execute(
                """
                INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                             person_id, match_state, embedding_blob, created_at)
                VALUES (?, 0.1, 0.1, 0.2, 0.2, 0.95, 1, NULL, 'unassigned', ?, ?)
                """,
                (mid, embedding_to_blob(vec), now),
            )

    progress_events: list[tuple[int, int]] = []
    stats = run_high_precision_reid(
        db,
        auto_threshold=0.65,
        review_threshold=0.45,
        margin_threshold=0.08,
        on_progress=lambda done, total, _lbl: progress_events.append((done, total)),
    )
    assert stats["auto_confirmed"] == 2
    assert stats["unassigned"] == 1
    assert progress_events[-1] == (3, 3)

    # Verify person tags & passive WAL checkpoint
    with db.read() as conn:
        tagged = [
            r["media_id"]
            for r in conn.execute(
                "SELECT mt.media_id FROM media_tags mt JOIN tags t ON t.id = mt.tag_id WHERE t.name = 'Alice' ORDER BY mt.media_id"
            ).fetchall()
        ]
    assert tagged == [2, 3]
    assert DEFAULT_REID_IDLE_DELAY_SEC == 600.0
    res = db.checkpoint_wal_truncate()
    assert res is not None and len(res) == 3 and res[0] == 0
    wal_path = tmp_path / "reid_batch.db-wal"
    if wal_path.exists():
        assert wal_path.stat().st_size == 0

    # Pinned-reader contention: checkpoint_wal_truncate must return promptly without raising
    with db.read() as reader:
        reader.execute("BEGIN")
        reader.execute("SELECT COUNT(*) FROM media_items").fetchone()
        with db.write() as conn:
            conn.execute("UPDATE people SET name = 'Alice2' WHERE name = 'Alice'")
        t0 = time.monotonic()
        busy_res = db.checkpoint_wal_truncate(timeout_ms=100, skip_if_busy=True)
        elapsed = time.monotonic() - t0
        reader.rollback()
    assert elapsed < 1.0
    assert busy_res is None or busy_res[0] == 1


def test_reid_group_matches_second_face_in_same_photo_alongside_confirmed_member(tmp_path):
    """M3 regression: group labels allow multiple faces in the same photo even if one is user_confirmed."""
    db = _make_db(tmp_path)
    now = utcnow_iso()
    vec = np.zeros(512, dtype=np.float32)
    vec[2] = 1.0

    with db.write() as conn:
        conn.execute(
            "INSERT INTO people (name, is_group, hidden, created_at, updated_at) VALUES ('동창회', 1, 0, ?, ?)",
            (now, now),
        )
        gid = conn.execute("SELECT id FROM people WHERE name = '동창회'").fetchone()["id"]
        # Face 1 on media 1: user_confirmed prototype for the group
        conn.execute(
            """
            INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                         person_id, match_state, match_score, margin_score, embedding_blob, created_at)
            VALUES (1, 0.1, 0.1, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
            """,
            (gid, embedding_to_blob(vec), now),
        )
        pfid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        conn.execute(
            "INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at) VALUES (?, ?, 1, 'user', ?)",
            (gid, pfid, now),
        )
        # Face 2 on the SAME media 1: unassigned, matches group prototype
        conn.execute(
            """
            INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                         person_id, match_state, embedding_blob, created_at)
            VALUES (1, 0.5, 0.1, 0.2, 0.2, 0.95, 1, NULL, 'unassigned', ?, ?)
            """,
            (embedding_to_blob(vec), now),
        )

    stats = run_high_precision_reid(db, auto_threshold=0.65, review_threshold=0.45, margin_threshold=0.08)
    assert stats["auto_confirmed"] == 1
    with db.read() as conn:
        states = [r["match_state"] for r in conn.execute("SELECT match_state FROM face_detections ORDER BY id").fetchall()]
    assert states == ["user_confirmed", "auto_confirmed"]


def test_reid_queue_serializes_overlapping_sync_runs_and_enqueues_followup(tmp_path, monkeypatch):
    """H1 + M1 regression: overlapping sync runs serialize and wait() waits for all active sync runs."""
    db = _make_db(tmp_path)
    events = Mock()
    queue = ReIDQueue(events, idle_delay_sec=0.05)

    first_started = threading.Event()
    release_first = threading.Event()
    second_started = threading.Event()
    order: list[str] = []

    def run_first():
        rev = queue.begin_sync_run()
        order.append("first_begin")
        first_started.set()
        assert release_first.wait(3.0)
        order.append("first_end")
        queue.finish_sync_run("completed", rev, db=db, analysis=None)

    def run_second():
        rev = queue.begin_sync_run()
        order.append("second_begin")
        second_started.set()
        queue.finish_sync_run("completed", rev, db=db, analysis=None)

    t1 = threading.Thread(target=run_first)
    t1.start()
    assert first_started.wait(2.0)

    # Enqueue while sync run 1 holds ownership must NOT overwrite running -> queued
    queue.enqueue(db, None)
    assert queue.status()["state"] == "running"
    assert queue.active() is True
    assert queue.wait(0.02, cancel_queued=False) is False

    # Overlapping sync run 2 waits for sync run 1 to finish before entering
    t2 = threading.Thread(target=run_second)
    t2.start()
    time.sleep(0.05)
    assert not second_started.is_set()

    release_first.set()
    t1.join(3.0)
    t2.join(3.0)
    assert order == ["first_begin", "first_end", "second_begin"]
    assert queue.wait(3.0, cancel_queued=True) is True


def test_reid_multi_chunk_atomic_media_commits(tmp_path):
    """H2 + H3 regression: >100 media items commit face updates + tags atomically across batch boundaries."""
    db = _make_db(tmp_path)
    now = utcnow_iso()
    vec = np.zeros(512, dtype=np.float32)
    vec[3] = 1.0
    blob = embedding_to_blob(vec)

    with db.write() as conn:
        sid = conn.execute("SELECT id FROM storages").fetchone()["id"]
        conn.execute(
            "INSERT INTO people (name, hidden, created_at, updated_at) VALUES ('Bob', 0, ?, ?)",
            (now, now),
        )
        pid = conn.execute("SELECT id FROM people WHERE name = 'Bob'").fetchone()["id"]
        conn.execute(
            """
            INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                         person_id, match_state, match_score, margin_score, embedding_blob, created_at)
            VALUES (1, 0.1, 0.1, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
            """,
            (pid, blob, now),
        )
        pfid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        conn.execute(
            "INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at) VALUES (?, ?, 1, 'user', ?)",
            (pid, pfid, now),
        )
        # Insert 120 extra media items (> 100 chunk boundary), each with 1 unassigned face matching Bob
        for i in range(6, 126):
            conn.execute(
                """
                INSERT INTO media_items (storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                                         file_size, mtime_ns, is_missing, index_stage, hidden, created_at, updated_at)
                VALUES (?, ?, '', ?, ?, '.jpg', 'photo', 1000, 1, 0, 'geocoded', 0, ?, ?)
                """,
                (sid, f"chunk_{i}.jpg", f"chunk_{i}.jpg", f"chunk_{i}", now, now),
            )
            mid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
            conn.execute(
                """
                INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                             person_id, match_state, embedding_blob, created_at)
                VALUES (?, 0.1, 0.1, 0.2, 0.2, 0.95, 1, NULL, 'unassigned', ?, ?)
                """,
                (mid, blob, now),
            )

    stats = run_high_precision_reid(db, auto_threshold=0.65, review_threshold=0.45, margin_threshold=0.08)
    assert stats["auto_confirmed"] == 120
    with db.read() as conn:
        tag_count = conn.execute(
            "SELECT COUNT(*) FROM media_tags mt JOIN tags t ON t.id = mt.tag_id WHERE t.name = 'Bob'"
        ).fetchone()[0]
    assert tag_count == 120


def test_detect_group_mode_candidates_and_people_rows(tmp_path):
    """Auto group-mode detection flags same-photo multi-face and divergent-prototype non-groups without false positives."""
    from dasfolio.ai_face import detect_group_mode_candidates
    from dasfolio.face_directory import people_rows

    db = _make_db(tmp_path)
    now = utcnow_iso()

    def unit_vec(idx: int, mix_idx: int | None = None, mix_w: float = 0.0) -> bytes:
        v = np.zeros(512, dtype=np.float32)
        v[idx] = 1.0
        if mix_idx is not None:
            v[mix_idx] = mix_w
        v /= np.linalg.norm(v)
        return embedding_to_blob(v)

    with db.write() as conn:
        # 1) Same-photo multi-face (2 faces in media 1 under same non-group person)
        conn.execute(
            "INSERT INTO people (name, is_group, hidden, created_at, updated_at) VALUES ('팀회식', 0, 0, ?, ?)",
            (now, now),
        )
        p_same = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        for bx in (0.1, 0.5):
            conn.execute(
                """
                INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                             person_id, match_state, match_score, margin_score, embedding_blob, created_at)
                VALUES (1, ?, 0.1, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
                """,
                (bx, p_same, unit_vec(10 if bx < 0.3 else 11), now),
            )

        # 2) Divergent prototypes (3 orthogonal people across media 1..3, is_group=0)
        conn.execute(
            "INSERT INTO people (name, is_group, hidden, created_at, updated_at) VALUES ('동아리', 0, 0, ?, ?)",
            (now, now),
        )
        p_div = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        for i, mid in enumerate((1, 2, 3)):
            conn.execute(
                """
                INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                             person_id, match_state, match_score, margin_score, embedding_blob, created_at)
                VALUES (?, 0.2, 0.2, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
                """,
                (mid, p_div, unit_vec(20 + i), now),
            )
            fid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
            conn.execute(
                "INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at) VALUES (?, ?, 1, 'user', ?)",
                (p_div, fid, now),
            )

        # 3) Real single person (3 cohesive prototypes, pairwise cosine > 0.6)
        conn.execute(
            "INSERT INTO people (name, is_group, hidden, created_at, updated_at) VALUES ('김철수', 0, 0, ?, ?)",
            (now, now),
        )
        p_single = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        for i, mid in enumerate((1, 2, 3)):
            conn.execute(
                """
                INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                             person_id, match_state, match_score, margin_score, embedding_blob, created_at)
                VALUES (?, 0.3, 0.3, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
                """,
                (mid, p_single, unit_vec(50, mix_idx=51 + i, mix_w=0.3), now),
            )
            fid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
            conn.execute(
                "INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at) VALUES (?, ?, 1, 'user', ?)",
                (p_single, fid, now),
            )

        # 4) Already enabled group (is_group=1) with orthogonal prototypes -> must NOT be suggested
        conn.execute(
            "INSERT INTO people (name, is_group, hidden, created_at, updated_at) VALUES ('완료그룹', 1, 0, ?, ?)",
            (now, now),
        )
        p_done = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        for i, mid in enumerate((1, 2, 3)):
            conn.execute(
                """
                INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                             person_id, match_state, match_score, margin_score, embedding_blob, created_at)
                VALUES (?, 0.4, 0.4, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
                """,
                (mid, p_done, unit_vec(80 + i), now),
            )
            fid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
            conn.execute(
                "INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at) VALUES (?, ?, 1, 'user', ?)",
                (p_done, fid, now),
            )

    with db.read() as conn:
        found = detect_group_mode_candidates(conn)
        assert found == {
            p_same: "same_photo_multi_face",
            p_div: "divergent_prototypes",
        }
        desktop_people = {r["id"]: r for r in people_rows(conn, mobile=False)}
        assert desktop_people[p_same]["suggest_group_mode"] is True
        assert desktop_people[p_same]["suggest_group_reason"] == "same_photo_multi_face"
        assert desktop_people[p_div]["suggest_group_mode"] is True
        assert desktop_people[p_div]["suggest_group_reason"] == "divergent_prototypes"
        assert desktop_people[p_single]["suggest_group_mode"] is False
        assert desktop_people[p_done]["suggest_group_mode"] is False

        mobile_people = people_rows(conn, mobile=True)
        assert all("suggest_group_mode" not in r for r in mobile_people)


def test_detect_group_mode_edge_cases_chunking_hidden_media_and_invalid_embeddings(tmp_path):
    """Codex review regressions: >1000 IDs chunking, hidden media excluded, corrupt/Inf/mixed-dim blobs ignored."""
    from dasfolio.ai_face import detect_group_mode_candidates

    db = _make_db(tmp_path)
    now = utcnow_iso()

    with db.write() as conn:
        sid = conn.execute("SELECT id FROM storages").fetchone()["id"]
        # Hidden photo should NOT trigger same_photo_multi_face
        conn.execute(
            """
            INSERT INTO media_items (storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                                     file_size, mtime_ns, is_missing, index_stage, hidden, created_at, updated_at)
            VALUES (?, 'hidden.jpg', '', 'hidden.jpg', 'hidden', '.jpg', 'photo', 1000, 1, 0, 'geocoded', 1, ?, ?)
            """,
            (sid, now, now),
        )
        hidden_mid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        conn.execute(
            "INSERT INTO people (name, is_group, hidden, created_at, updated_at) VALUES ('숨김사진인물', 0, 0, ?, ?)",
            (now, now),
        )
        p_hidden = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        for bx in (0.1, 0.5):
            conn.execute(
                """
                INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                             person_id, match_state, match_score, margin_score, embedding_blob, created_at)
                VALUES (?, ?, 0.1, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
                """,
                (hidden_mid, bx, p_hidden, embedding_to_blob(np.ones(512, dtype=np.float32)), now),
            )

        # Corrupt / Inf / NaN / mismatched-dim embeddings must be safely skipped
        conn.execute(
            "INSERT INTO people (name, is_group, hidden, created_at, updated_at) VALUES ('손상임베딩', 0, 0, ?, ?)",
            (now, now),
        )
        p_bad = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        bad_blobs = [
            b"\x01\x02\x03",  # non-multiple of 4
            np.full(512, np.inf, dtype=np.float32).tobytes(),
            np.full(512, np.nan, dtype=np.float32).tobytes(),
            np.zeros(512, dtype=np.float32).tobytes(),
            np.ones(128, dtype=np.float32).tobytes(),  # wrong dim
        ]
        for idx, blob in enumerate(bad_blobs):
            conn.execute(
                """
                INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                             person_id, match_state, match_score, margin_score, embedding_blob, created_at)
                VALUES (?, 0.1, 0.1, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
                """,
                ((idx % 5) + 1, p_bad, blob, now),
            )
            fid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
            conn.execute(
                "INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at) VALUES (?, ?, 1, 'user', ?)",
                (p_bad, fid, now),
            )

    with db.read() as conn:
        oversized_ids = [p_hidden, p_bad] + list(range(10000, 11200))
        assert detect_group_mode_candidates(conn, oversized_ids) == {}

    # Mixed-dim ordering: a 128-dim blob arriving FIRST must not suppress 3 valid orthogonal 512-dim prototypes
    with db.write() as conn:
        conn.execute(
            "INSERT INTO people (name, is_group, hidden, created_at, updated_at) VALUES ('혼합차원그룹', 0, 0, ?, ?)",
            (now, now),
        )
        p_mix = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        mixed_blobs = [np.ones(128, dtype=np.float32).tobytes()]
        for axis in (1, 2, 3):
            v = np.zeros(512, dtype=np.float32)
            v[axis] = 1.0
            mixed_blobs.append(embedding_to_blob(v))
        for idx, blob in enumerate(mixed_blobs):
            conn.execute(
                """
                INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                             person_id, match_state, match_score, margin_score, embedding_blob, created_at)
                VALUES (?, 0.1, 0.1, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
                """,
                ((idx % 5) + 1, p_mix, blob, now),
            )
            fid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
            conn.execute(
                "INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at) VALUES (?, ?, 1, 'user', ?)",
                (p_mix, fid, now),
            )

        # Simulate a legacy clean cached face_directory snapshot missing suggest_group_mode
        import json as _json
        legacy_snapshot = _json.dumps([{"id": p_mix, "name": "혼합차원그룹", "is_group": 0, "cover_face_id": None, "photo_count": 4, "review_count": 0, "prototype_count": 4}])
        conn.execute("INSERT OR REPLACE INTO face_directory (mobile, people, proposals) VALUES (0, ?, '[]')", (legacy_snapshot,))
        conn.execute("UPDATE face_directory_state SET dirty = 0 WHERE id = 1")

    with db.read() as conn:
        assert detect_group_mode_candidates(conn, [p_mix]) == {p_mix: "divergent_prototypes"}
    backfilled = db.face_directory.people(mobile=False)
    assert len(backfilled) == 1 and backfilled[0]["suggest_group_mode"] is True
    assert backfilled[0]["suggest_group_reason"] == "divergent_prototypes"

    # Collage / mirror reflection of the SAME person in one photo (cosine >= 0.25) must NOT trigger same_photo_multi_face
    with db.write() as conn:
        conn.execute(
            "INSERT INTO people (name, is_group, hidden, created_at, updated_at) VALUES ('콜라주본인', 0, 0, ?, ?)",
            (now, now),
        )
        p_collage = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        v1 = np.zeros(512, dtype=np.float32)
        v1[7] = 1.0
        v2 = np.zeros(512, dtype=np.float32)
        v2[7] = 0.85
        v2[8] = 0.52
        v2 /= np.linalg.norm(v2)
        for bx, vec in ((0.1, v1), (0.5, v2)):
            conn.execute(
                """
                INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                             person_id, match_state, match_score, margin_score, embedding_blob, created_at)
                VALUES (1, ?, 0.1, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
                """,
                (bx, p_collage, embedding_to_blob(vec), now),
            )
    with db.read() as conn:
        assert detect_group_mode_candidates(conn, [p_collage]) == {}


def test_prototype_outlier_detection_and_inspection_suggests_closest_other_person(tmp_path):
    """Outlier prototype on a single person is flagged first and suggests the closest registered person."""
    from dasfolio.ai_face import count_prototype_outliers, inspect_person_prototypes
    from dasfolio.face_directory import people_rows

    db = _make_db(tmp_path)
    now = utcnow_iso()

    def make_vec(primary_axis: int, jitter_axis: int = 0, jitter: float = 0.0) -> bytes:
        v = np.zeros(512, dtype=np.float32)
        v[primary_axis] = 1.0
        if jitter:
            v[jitter_axis] = jitter
        v /= np.linalg.norm(v)
        return embedding_to_blob(v)

    with db.write() as conn:
        conn.execute(
            "INSERT INTO people (name, is_group, hidden, created_at, updated_at) VALUES ('엄마', 0, 0, ?, ?)",
            (now, now),
        )
        p_mom = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        conn.execute(
            "INSERT INTO people (name, is_group, hidden, created_at, updated_at) VALUES ('아빠', 0, 0, ?, ?)",
            (now, now),
        )
        p_dad = conn.execute("SELECT last_insert_rowid()").fetchone()[0]

        # 3 cohesive prototypes for Mom (axis 10)
        mom_fids = []
        for idx, mid in enumerate((1, 2, 3)):
            conn.execute(
                """
                INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                             person_id, match_state, match_score, margin_score, embedding_blob, created_at)
                VALUES (?, 0.1, 0.1, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
                """,
                (mid, p_mom, make_vec(10, 11 + idx, 0.15), now),
            )
            fid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
            mom_fids.append(fid)
            conn.execute(
                "INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at) VALUES (?, ?, 1, 'user', ?)",
                (p_mom, fid, now),
            )

        # 1 misassigned Dad face (axis 40) accidentally attached to Mom
        conn.execute(
            """
            INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                         person_id, match_state, match_score, margin_score, embedding_blob, created_at)
            VALUES (4, 0.1, 0.1, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
            """,
            (p_mom, make_vec(40, 41, 0.1), now),
        )
        bad_fid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        conn.execute(
            "INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at) VALUES (?, ?, 1, 'user', ?)",
            (p_mom, bad_fid, now),
        )

        # Dad's real prototype (axis 40)
        conn.execute(
            """
            INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                         person_id, match_state, match_score, margin_score, embedding_blob, created_at)
            VALUES (5, 0.1, 0.1, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
            """,
            (p_dad, make_vec(40), now),
        )
        dad_fid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        conn.execute(
            "INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at) VALUES (?, ?, 1, 'user', ?)",
            (p_dad, dad_fid, now),
        )

    with db.read() as conn:
        assert count_prototype_outliers(conn) == {p_mom: 1}
        desktop_people = {r["id"]: r for r in people_rows(conn, mobile=False)}
        assert desktop_people[p_mom]["outlier_prototype_count"] == 1
        assert desktop_people[p_dad]["outlier_prototype_count"] == 0

        inspected = inspect_person_prototypes(conn, p_mom)
        assert inspected is not None
        assert inspected["total"] == 4
        assert inspected["outlier_count"] == 1
        first = inspected["prototypes"][0]
        assert first["face_id"] == bad_fid
        assert first["is_outlier"] is True
        assert first["suggested_person_id"] == p_dad
        assert first["suggested_person_name"] == "아빠"
        assert first["suggested_person_sim"] is not None and first["suggested_person_sim"] > 0.95

        # Single prototype person reports None similarity (not fake 1.0)
        dad_inspected = inspect_person_prototypes(conn, p_dad)
        assert dad_inspected is not None and dad_inspected["total"] == 1
        assert dad_inspected["prototypes"][0]["sim_to_centroid"] is None
        assert dad_inspected["prototypes"][0]["nearest_sim"] is None


def test_label_reassign_cleans_stale_prototype_cover_and_undo_restores_both(tmp_path):
    """Reassigning a face removes stale prototype + repairs cover on old person, checks expected_person_id, and undo restores metadata."""
    from fastapi.testclient import TestClient
    from dasfolio.app import create_app
    from dasfolio.config import BootstrapConfig, save_bootstrap_config

    import os
    old_cfg = os.environ.get("DASFOLIO_CONFIG_DIR")
    old_kc = os.environ.get("DASFOLIO_DISABLE_KEYCHAIN")
    os.environ["DASFOLIO_CONFIG_DIR"] = str(tmp_path / "cfg")
    os.environ["DASFOLIO_DISABLE_KEYCHAIN"] = "1"
    try:
        save_bootstrap_config(
            BootstrapConfig(
                db_path=str(tmp_path / "reassign.db"),
                local_thumb_dir=str(tmp_path / "thumbs"),
                local_preview_dir=str(tmp_path / "previews"),
                auth_mode="none",
            )
        )
        app = create_app(enable_mount_watcher=False)
        state = app.state.dasfolio
        now = utcnow_iso()
        vec = np.zeros(512, dtype=np.float32)
        vec[1] = 1.0
        blob = embedding_to_blob(vec)

        with state.db.write() as conn:
            conn.execute(
                "INSERT INTO storages (name, root_abs_path, last_mount_path, thumb_location, status, created_at, updated_at) VALUES ('S', ?, ?, 'local', 'online', ?, ?)",
                (str(tmp_path), str(tmp_path), now, now),
            )
            sid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
            conn.execute(
                """
                INSERT INTO media_items (storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                                         file_size, mtime_ns, is_missing, index_stage, hidden, created_at, updated_at)
                VALUES (?, 'a.jpg', '', 'a.jpg', 'a', '.jpg', 'photo', 1000, 1, 0, 'geocoded', 0, ?, ?)
                """,
                (sid, now, now),
            )
            mid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
            conn.execute(
                "INSERT INTO people (name, is_group, hidden, created_at, updated_at) VALUES ('엄마', 0, 0, ?, ?)",
                (now, now),
            )
            p_mom = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
            conn.execute(
                "INSERT INTO people (name, is_group, hidden, created_at, updated_at) VALUES ('아빠', 0, 0, ?, ?)",
                (now, now),
            )
            p_dad = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
            conn.execute(
                """
                INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                             person_id, match_state, match_score, margin_score, embedding_blob, created_at)
                VALUES (?, 0.1, 0.1, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
                """,
                (mid, p_mom, blob, now),
            )
            fid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
            conn.execute(
                "INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at) VALUES (?, ?, 0, 'custom', '2025-01-01T00:00:00Z')",
                (p_mom, fid),
            )
            conn.execute("UPDATE people SET cover_face_id = ? WHERE id = ?", (fid, p_mom))

        client = TestClient(app)
        # Wrong expected_person_id -> 409 Conflict
        r_conflict = client.post(
            "/api/ai/faces/label",
            json={"face_id": fid, "person_id": p_dad, "expected_person_id": p_dad, "add_as_prototype": True, "background_reid": True},
        )
        assert r_conflict.status_code == 409

        # Valid reassignment from Mom -> Dad cleans Mom's stale prototype & cover_face_id
        r_ok = client.post(
            "/api/ai/faces/label",
            json={"face_id": fid, "person_id": p_dad, "expected_person_id": p_mom, "add_as_prototype": True, "background_reid": True},
        )
        assert r_ok.status_code == 200
        with state.db.read() as conn:
            assert conn.execute("SELECT COUNT(*) FROM face_prototypes WHERE person_id = ? AND face_id = ?", (p_mom, fid)).fetchone()[0] == 0
            assert conn.execute("SELECT COUNT(*) FROM face_prototypes WHERE person_id = ? AND face_id = ?", (p_dad, fid)).fetchone()[0] == 1
            assert conn.execute("SELECT cover_face_id FROM people WHERE id = ?", (p_mom,)).fetchone()[0] is None
            hist_id = conn.execute("SELECT MAX(id) FROM face_action_history").fetchone()[0]

        # Undo restores Mom's prototype metadata AND original cover_face_id
        r_undo = client.post(f"/api/ai/faces/history/{hist_id}/undo")
        assert r_undo.status_code == 200
        with state.db.read() as conn:
            pr = conn.execute(
                "SELECT person_id, is_primary, added_by, created_at FROM face_prototypes WHERE face_id = ?", (fid,)
            ).fetchone()
            assert pr is not None and pr["person_id"] == p_mom and pr["is_primary"] == 0 and pr["added_by"] == "custom"
            assert conn.execute("SELECT cover_face_id FROM people WHERE id = ?", (p_mom,)).fetchone()[0] == fid
    finally:
        if old_cfg is None:
            os.environ.pop("DASFOLIO_CONFIG_DIR", None)
        else:
            os.environ["DASFOLIO_CONFIG_DIR"] = old_cfg
        if old_kc is None:
            os.environ.pop("DASFOLIO_DISABLE_KEYCHAIN", None)
        else:
            os.environ["DASFOLIO_DISABLE_KEYCHAIN"] = old_kc


def test_reid_allows_same_person_collage_and_photobooth_while_blocking_lookalike_sibling(tmp_path):
    """Collages/multi-cut strips auto-confirm all faces of the same person, while normal look-alike pairs remain mutually excluded."""
    db = _make_db(tmp_path)
    now = utcnow_iso()

    def unit_vec(axis: int, mix_axis: int | None = None, mix_w: float = 0.0) -> bytes:
        v = np.zeros(512, dtype=np.float32)
        v[axis] = 1.0
        if mix_axis is not None:
            v[mix_axis] = mix_w
        v /= np.linalg.norm(v)
        return embedding_to_blob(v)

    with db.write() as conn:
        sid = conn.execute("SELECT id FROM storages").fetchone()["id"]
        conn.execute("INSERT INTO people (name, is_group, hidden, created_at, updated_at) VALUES ('꽃돼지', 0, 0, ?, ?)", (now, now))
        p_kid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        conn.execute("INSERT INTO people (name, is_group, hidden, created_at, updated_at) VALUES ('엄마', 0, 0, ?, ?)", (now, now))
        p_mom = conn.execute("SELECT last_insert_rowid()").fetchone()[0]

        # Prototypes on media 1 & 2
        for mid, pid, axis in ((1, p_kid, 10), (2, p_mom, 20)):
            conn.execute(
                """
                INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                             person_id, match_state, match_score, margin_score, embedding_blob, created_at)
                VALUES (?, 0.1, 0.1, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
                """,
                (mid, pid, unit_vec(axis), now),
            )
            fid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
            conn.execute(
                "INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at) VALUES (?, ?, 1, 'user', ?)",
                (pid, fid, now),
            )

        # Case A (media 3): 4-cut photo booth of 꽃돼지 (1 user_confirmed + 3 strong unassigned + 1 weak 0.52 face)
        # The 3 strong faces must auto_confirm; the weak 0.52 face must remain unassigned (NOT slip into needs_review).
        conn.execute(
            """
            INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                         person_id, match_state, match_score, margin_score, embedding_blob, created_at)
            VALUES (3, 0.1, 0.1, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
            """,
            (p_kid, unit_vec(10), now),
        )
        for bx in (0.3, 0.5, 0.7):
            conn.execute(
                """
                INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                             person_id, match_state, embedding_blob, created_at)
                VALUES (3, ?, 0.1, 0.2, 0.2, 0.95, 1, NULL, 'unassigned', ?, ?)
                """,
                (bx, unit_vec(10, 30, 0.95), now),  # cosine ~0.725 with axis 10, 0.0 with axis 20
            )
        conn.execute(
            """
            INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                         person_id, match_state, embedding_blob, created_at)
            VALUES (3, 0.85, 0.1, 0.1, 0.1, 0.90, 1, NULL, 'unassigned', ?, ?)
            """,
            (unit_vec(10, 32, 1.65), now),  # cosine ~0.518 (weak review band) -> must stay unassigned
        )

        # Case B (media 4 renamed to IMG_0066-COLLAGE.jpg): 2-cut collage at ~0.68 score -> both should auto_confirm
        conn.execute("UPDATE media_items SET filename = 'IMG_0066-COLLAGE.jpg' WHERE id = 4")
        for bx in (0.1, 0.5):
            conn.execute(
                """
                INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                             person_id, match_state, embedding_blob, created_at)
                VALUES (4, ?, 0.1, 0.2, 0.2, 0.95, 1, NULL, 'unassigned', ?, ?)
                """,
                (bx, unit_vec(10, 31, 1.05), now),  # cosine ~0.690 with axis 10, margin ~0.69
            )

        # Case C (media 5, normal photo): two high-scoring (>=0.80, strong margin) identical-twin faces
        # on a non-collage photo must STILL enforce mutual exclusion (only 1 auto_confirmed).
        conn.execute(
            """
            INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                         person_id, match_state, embedding_blob, created_at)
            VALUES (5, 0.1, 0.1, 0.2, 0.2, 0.99, 1, NULL, 'unassigned', ?, ?)
            """,
            (unit_vec(10), now),
        )
        conn.execute(
            """
            INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                         person_id, match_state, embedding_blob, created_at)
            VALUES (5, 0.6, 0.1, 0.2, 0.2, 0.95, 1, NULL, 'unassigned', ?, ?)
            """,
            (unit_vec(10, 35, 0.5), now),  # cosine ~0.894 with axis 10, margin ~0.894 -> STILL blocked on non-collage
        )

    run_high_precision_reid(db, auto_threshold=0.65, review_threshold=0.45, margin_threshold=0.08)

    with db.read() as conn:
        m3 = [r["match_state"] for r in conn.execute("SELECT match_state FROM face_detections WHERE media_id = 3 ORDER BY id").fetchall()]
        m4 = [r["match_state"] for r in conn.execute("SELECT match_state FROM face_detections WHERE media_id = 4 ORDER BY id").fetchall()]
        m5 = [r["match_state"] for r in conn.execute("SELECT match_state FROM face_detections WHERE media_id = 5 ORDER BY id").fetchall()]

    assert m3 == ["user_confirmed", "auto_confirmed", "auto_confirmed", "auto_confirmed", "unassigned"]
    assert m4 == ["auto_confirmed", "auto_confirmed"]
    assert m5 == ["auto_confirmed", "unassigned"]


def test_confirm_prototype_outlier_boosts_distinct_appearance_reid_and_supports_undo(tmp_path):
    """Confirming an outlier prototype clears outlier count, boosts Re-ID for matching distinct-era faces (0.90*best+0.10*centroid), and undoes cleanly."""
    import os
    from fastapi.testclient import TestClient
    from dasfolio.ai_face import count_prototype_outliers, inspect_person_prototypes
    from dasfolio.app import create_app
    from dasfolio.config import BootstrapConfig, save_bootstrap_config

    old_cfg = os.environ.get("DASFOLIO_CONFIG_DIR")
    old_kc = os.environ.get("DASFOLIO_DISABLE_KEYCHAIN")
    os.environ["DASFOLIO_CONFIG_DIR"] = str(tmp_path / "cfg")
    os.environ["DASFOLIO_DISABLE_KEYCHAIN"] = "1"
    try:
        save_bootstrap_config(
            BootstrapConfig(
                db_path=str(tmp_path / "confirm_outlier.db"),
                local_thumb_dir=str(tmp_path / "thumbs"),
                local_preview_dir=str(tmp_path / "previews"),
                auth_mode="none",
            )
        )
        app = create_app(enable_mount_watcher=False)
        state = app.state.dasfolio
        now = utcnow_iso()

        def unit_vec(axis: int, mix_axis: int | None = None, mix_w: float = 0.0) -> bytes:
            v = np.zeros(512, dtype=np.float32)
            v[axis] = 1.0
            if mix_axis is not None:
                v[mix_axis] = mix_w
            v /= np.linalg.norm(v)
            return embedding_to_blob(v)

        with state.db.write() as conn:
            conn.execute(
                "INSERT INTO storages (name, root_abs_path, last_mount_path, thumb_location, status, created_at, updated_at) VALUES ('S', ?, ?, 'local', 'online', ?, ?)",
                (str(tmp_path), str(tmp_path), now, now),
            )
            sid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
            mids = []
            for idx in range(1, 6):
                conn.execute(
                    """
                    INSERT INTO media_items (storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                                             file_size, mtime_ns, is_missing, index_stage, hidden, created_at, updated_at)
                    VALUES (?, ?, '', ?, ?, '.jpg', 'photo', 1000, 1, 0, 'geocoded', 0, ?, ?)
                    """,
                    (sid, f"f{idx}.jpg", f"f{idx}.jpg", f"f{idx}", now, now),
                )
                mids.append(conn.execute("SELECT last_insert_rowid()").fetchone()[0])

            conn.execute(
                "INSERT INTO people (name, is_group, hidden, created_at, updated_at) VALUES ('울아부지', 0, 0, ?, ?)",
                (now, now),
            )
            p_dad = conn.execute("SELECT last_insert_rowid()").fetchone()[0]

            # 3 normal prototypes (axis 10)
            for idx in range(3):
                conn.execute(
                    """
                    INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                                 person_id, match_state, match_score, margin_score, embedding_blob, created_at)
                    VALUES (?, 0.1, 0.1, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
                    """,
                    (mids[idx], p_dad, unit_vec(10, 11 + idx, 0.1), now),
                )
                fid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
                conn.execute(
                    "INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at) VALUES (?, ?, 1, 'user', ?)",
                    (p_dad, fid, now),
                )

            # 1 distinct-angle/era prototype (axis 40, cosine ~0.0 to axis 10 -> flagged as outlier)
            conn.execute(
                """
                INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                             person_id, match_state, match_score, margin_score, embedding_blob, created_at)
                VALUES (?, 0.1, 0.1, 0.2, 0.2, 0.99, 1, ?, 'user_confirmed', 1.0, 1.0, ?, ?)
                """,
                (mids[3], p_dad, unit_vec(40), now),
            )
            distinct_fid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
            conn.execute(
                "INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at) VALUES (?, ?, 1, 'user', ?)",
                (p_dad, distinct_fid, now),
            )

            # 1 unassigned target photo matching the distinct-era prototype at cosine ~0.78
            # Before confirmation: 0.72 * 0.78 + 0.28 * 0.24 = 0.629 < 0.65 (only needs_review)
            # After confirmation: 0.90 * 0.78 + 0.10 * 0.24 = 0.726 >= 0.65 (auto_confirmed!)
            conn.execute(
                """
                INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, quality_pass,
                                             person_id, match_state, embedding_blob, created_at)
                VALUES (?, 0.1, 0.1, 0.2, 0.2, 0.98, 1, NULL, 'unassigned', ?, ?)
                """,
                (mids[4], unit_vec(40, 41, 0.80), now),  # cosine ~0.781 with axis 40
            )
            target_fid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]

        # Before confirming outlier: flagged as 1 outlier, and target photo fails 0.65 auto threshold
        with state.db.read() as conn:
            assert count_prototype_outliers(conn) == {p_dad: 1}
        run_high_precision_reid(state.db, auto_threshold=0.65, review_threshold=0.45, margin_threshold=0.08)
        with state.db.read() as conn:
            before_state = conn.execute("SELECT match_state FROM face_detections WHERE id = ?", (target_fid,)).fetchone()[0]
        assert before_state == "needs_review"

        # Confirm '본인 맞음' via API -> outlier count drops to 0, Re-ID now auto-confirms target photo!
        client = TestClient(app)
        resp = client.post(f"/api/ai/people/{p_dad}/prototypes/{distinct_fid}/confirm")
        assert resp.status_code == 200
        with state.db.read() as conn:
            assert count_prototype_outliers(conn) == {}
            insp = inspect_person_prototypes(conn, p_dad)
            assert insp is not None and insp["outlier_count"] == 0
            distinct_item = next(x for x in insp["prototypes"] if x["face_id"] == distinct_fid)
            assert distinct_item["outlier_dismissed"] is True
            assert distinct_item["is_outlier"] is False
            hist_id = conn.execute("SELECT MAX(id) FROM face_action_history").fetchone()[0]

        run_high_precision_reid(state.db, auto_threshold=0.65, review_threshold=0.45, margin_threshold=0.08)
        with state.db.read() as conn:
            after_state = conn.execute("SELECT match_state FROM face_detections WHERE id = ?", (target_fid,)).fetchone()[0]
        assert after_state == "auto_confirmed"

        # Undo restores outlier_dismissed = 0 cleanly
        r_undo = client.post(f"/api/ai/faces/history/{hist_id}/undo")
        assert r_undo.status_code == 200
        with state.db.read() as conn:
            assert count_prototype_outliers(conn) == {p_dad: 1}

        # Re-confirm and verify merge_people preserves outlier_dismissed=1 on merged target
        assert client.post(f"/api/ai/people/{p_dad}/prototypes/{distinct_fid}/confirm").status_code == 200
        with state.db.write() as conn:
            conn.execute(
                "INSERT INTO people (name, is_group, hidden, created_at, updated_at) VALUES ('아부지병합대상', 0, 0, ?, ?)",
                (now, now),
            )
            p_target = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
            conn.execute(
                "INSERT INTO people (name, is_group, hidden, created_at, updated_at) VALUES ('그룹테스트', 1, 0, ?, ?)",
                (now, now),
            )
            p_grp = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
            conn.execute(
                "INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at) VALUES (?, ?, 1, 'user', ?)",
                (p_grp, distinct_fid, now),
            )
        assert client.post(f"/api/ai/people/{p_grp}/prototypes/{distinct_fid}/confirm").status_code == 400
        assert client.post(
            "/api/ai/people/merge",
            json={"source_person_id": p_dad, "target_person_id": p_target},
        ).status_code == 200
        with state.db.read() as conn:
            merged_flag = conn.execute(
                "SELECT outlier_dismissed FROM face_prototypes WHERE person_id = ? AND face_id = ?",
                (p_target, distinct_fid),
            ).fetchone()[0]
        assert merged_flag == 1
    finally:
        if old_cfg is None:
            os.environ.pop("DASFOLIO_CONFIG_DIR", None)
        else:
            os.environ["DASFOLIO_CONFIG_DIR"] = old_cfg
        if old_kc is None:
            os.environ.pop("DASFOLIO_DISABLE_KEYCHAIN", None)
        else:
            os.environ["DASFOLIO_DISABLE_KEYCHAIN"] = old_kc





