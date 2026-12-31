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

