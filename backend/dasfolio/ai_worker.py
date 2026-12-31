"""Independent resumable Phase 2 AI worker queue (Face Re-ID + SigLIP 2 Scene/Feature tagging)."""

from __future__ import annotations

import logging
import threading
import time
from collections import Counter
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from .ai_face import (
    embedding_to_blob,
    get_face_engine,
    get_face_runtime_info,
    run_high_precision_reid,
    save_face_crop,
)
from .ai_geo import (
    get_geo_engine,
    get_geo_runtime_info,
)
from .ai_models import inspect_local_model
from .ai_scene import (
    get_scene_engine,
    get_scene_runtime_info,
)
from .config import BootstrapConfig
from .db import Database, utcnow_iso
from .folder_geo import run_folder_location_inference
from .indexer import EventBroadcaster
from .volumes import (
    get_storage_preview_cache_dir,
    get_storage_thumb_dir,
    resolve_storage_mount,
)


@dataclass
class AIWorkerStatus:
    state: str = "idle"  # idle | loading_models | running | pausing | paused | completed | error
    mode: str = "both"  # face | scene | both | geo | all
    stage_label: str = "AI 분석 대기 중"
    total: int = 0
    processed: int = 0
    failed: int = 0
    faces_found: int = 0
    tags_added: int = 0
    places_estimated: int = 0
    percent: float = 0.0
    items_per_sec: float = 0.0
    eta_seconds: float | None = None
    current_file: str | None = None
    message: str | None = None
    # Library-wide AI stats
    total_eligible: int = 0
    face_done_count: int = 0
    scene_done_count: int = 0
    geo_eligible: int = 0
    geo_done_count: int = 0
    geo_estimated_count: int = 0
    total_faces: int = 0
    named_people_count: int = 0
    needs_review_count: int = 0

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _bbox_iou(
    a: tuple[float, float, float, float], b: tuple[float, float, float, float]
) -> float:
    ax1, ay1, aw, ah = a
    bx1, by1, bw, bh = b
    ax2, ay2 = ax1 + aw, ay1 + ah
    bx2, by2 = bx1 + bw, by1 + bh
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    inter = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
    if inter <= 0.0:
        return 0.0
    union = max(0.0, aw * ah) + max(0.0, bw * bh) - inter
    return inter / union if union > 1e-9 else 0.0


DEFAULT_REID_IDLE_DELAY_SEC = 600.0


_WORKSPACE_AI_LOCK = threading.Lock()


class ReIDQueue:
    """Quiet-window idle batch Re-ID queue with instant manual flush.

    Face labels/confirmations accumulate without blocking or hammering SQLite;
    once the user stops labeling for `idle_delay_sec` (default 10m / 600s) OR clicks
    "인물 일괄 매칭" (`flush_now`), a single background pass runs across all
    pending changes.
    """

    def __init__(
        self,
        broadcaster: EventBroadcaster,
        idle_delay_sec: float = DEFAULT_REID_IDLE_DELAY_SEC,
        get_analysis_thread: Any = None,
    ):
        self._events = broadcaster
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._wake = threading.Event()
        self._sync_serial_lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._get_analysis_thread = get_analysis_thread
        self._idle_delay_sec = max(0.0, float(idle_delay_sec))
        self._requested = 0
        self._consumed_revision = 0
        self._pending_changes = 0
        self._deadline = 0.0
        self._auto_run_at: float | None = None
        self._shutdown_requested = False
        self._sync_active_count = 0
        self._sync_owner_rev = 0
        self._status: dict[str, Any] = {
            "state": "idle",
            "percent": 0,
            "revision": 0,
            "pending_changes": 0,
            "auto_run_at": None,
        }

    def set_idle_delay(self, seconds: float) -> None:
        with self._lock:
            self._idle_delay_sec = max(0.0, float(seconds))
            if self._status["state"] == "queued" and self._deadline > 0.0:
                self._deadline = time.monotonic() + self._idle_delay_sec
                self._auto_run_at = time.time() + self._idle_delay_sec
                self._publish("queued", 0, self._requested)
                self._wake.set()

    def status(self) -> dict[str, Any]:
        with self._lock:
            return self._status.copy()

    def _publish(self, state: str, percent: int, revision: int) -> None:
        self._status = {
            "state": state,
            "percent": percent,
            "revision": revision,
            "pending_changes": self._pending_changes if state == "queued" else 0,
            "auto_run_at": self._auto_run_at if state == "queued" else None,
        }
        self._events.publish("reid_status", self._status.copy())

    def _ensure_drain_thread_locked(self, db, analysis) -> None:
        if self._thread is None:
            self._thread = threading.Thread(
                target=self._drain,
                args=(db, analysis),
                name="dasfolio-reid",
                daemon=True,
            )
            self._thread.start()

    def enqueue(self, db, analysis) -> int:
        with self._lock:
            self._shutdown_requested = False
            self._requested += 1
            self._pending_changes += 1
            now_mono = time.monotonic()
            self._deadline = now_mono + self._idle_delay_sec
            self._auto_run_at = time.time() + self._idle_delay_sec
            if self._sync_active_count > 0:
                # Keep status as "running" while a synchronous run holds ownership;
                # finish_sync_run will spawn/wake the follow-up drain cleanly.
                return self._requested
            if self._thread is None:
                self._publish("queued", 0, self._requested)
                self._ensure_drain_thread_locked(db, analysis)
            else:
                if self._status["state"] == "queued":
                    self._publish("queued", 0, self._requested)
                self._wake.set()
            return self._requested

    def flush_now(self, db, analysis) -> dict[str, Any]:
        """Start a queued Re-ID pass immediately (0s delay), or start a fresh one if idle."""
        with self._lock:
            self._shutdown_requested = False
            self._deadline = 0.0
            self._auto_run_at = None
            if self._sync_active_count > 0:
                # Synchronous run is already active; ensure any queued changes run right after
                return self._status.copy()
            if self._thread is not None:
                if self._status["state"] == "queued":
                    self._publish("queued", 0, self._requested)
                self._wake.set()
                return self._status.copy()
            self._requested += 1
            self._publish("queued", 0, self._requested)
            self._ensure_drain_thread_locked(db, analysis)
            return self._status.copy()

    def begin_sync_run(self) -> int:
        """Acquire synchronous run ownership and retire any waiting queued revisions."""
        self._sync_serial_lock.acquire()
        with self._lock:
            self._requested += 1
            revision = self._requested
            self._consumed_revision = max(self._consumed_revision, revision)
            self._pending_changes = 0
            self._deadline = 0.0
            self._auto_run_at = None
            self._sync_active_count += 1
            self._sync_owner_rev = revision
            self._publish("running", 0, revision)
            self._wake.set()
            return revision

    def update_sync_progress(self, percent: int, revision: int) -> None:
        with self._lock:
            if self._sync_active_count > 0 and self._sync_owner_rev == revision and percent != self._status["percent"]:
                self._publish("running", percent, revision)

    def finish_sync_run(self, result: str, revision: int, db=None, analysis=None) -> None:
        try:
            with self._lock:
                if self._sync_active_count > 0:
                    self._sync_active_count -= 1
                self._consumed_revision = max(self._consumed_revision, revision)
                if self._sync_active_count == 0 and self._sync_owner_rev == revision:
                    if self._requested > self._consumed_revision and not self._shutdown_requested and db is not None:
                        self._publish("queued", 0, self._requested)
                        self._ensure_drain_thread_locked(db, analysis)
                        self._wake.set()
                    else:
                        self._pending_changes = 0
                        self._auto_run_at = None
                        self._publish(result, 100 if result == "completed" else 0, revision)
                self._cond.notify_all()
        finally:
            self._sync_serial_lock.release()

    def active(self) -> bool:
        with self._lock:
            return self._sync_active_count > 0 or (self._thread is not None and self._status["state"] == "running")

    def is_busy(self) -> bool:
        with self._lock:
            return self._sync_active_count > 0 or self._thread is not None

    def wait(self, timeout: float, cancel_queued: bool = True) -> bool:
        deadline = time.monotonic() + max(0.0, timeout)
        with self._lock:
            if cancel_queued:
                self._shutdown_requested = True
                self._wake.set()
            thread = self._thread
        if thread:
            thread.join(max(0.0, deadline - time.monotonic()))
        with self._cond:
            while self._sync_active_count > 0:
                rem = deadline - time.monotonic()
                if rem <= 0:
                    break
                self._cond.wait(rem)
            return self._thread is None and self._sync_active_count == 0

    def _join_live_analysis(self, initial_analysis) -> None:
        live = self._get_analysis_thread() if callable(self._get_analysis_thread) else initial_analysis
        if live is not None and live.is_alive():
            live.join()

    def _drain(self, db, analysis) -> None:
        self._join_live_analysis(analysis)
        while True:
            # Wait through the quiet-window idle countdown; any new enqueue resets _deadline,
            # flush_now sets _deadline=0, and shutdown/sync-run sets _shutdown_requested or advances _consumed_revision.
            while True:
                with self._lock:
                    if self._shutdown_requested or self._requested <= self._consumed_revision:
                        self._thread = None
                        self._auto_run_at = None
                        if self._sync_active_count == 0 and self._status["state"] == "queued":
                            self._publish("idle", 0, self._requested)
                        self._cond.notify_all()
                        return
                    if self._sync_active_count > 0:
                        # A synchronous run is currently executing; exit this waiter cleanly.
                        # finish_sync_run will respawn a drain if newer changes arrive.
                        self._thread = None
                        self._cond.notify_all()
                        return
                    remaining = self._deadline - time.monotonic()
                    if remaining <= 0.0:
                        # Recheck if AI analysis started during the countdown before transitioning to running
                        live_analysis = self._get_analysis_thread() if callable(self._get_analysis_thread) else None
                        if live_analysis is not None and live_analysis.is_alive():
                            pass  # wait outside lock below, then recheck
                        else:
                            revision = self._requested
                            self._pending_changes = 0
                            self._auto_run_at = None
                            self._publish("running", 0, revision)
                            break
                    else:
                        live_analysis = None
                    self._wake.clear()
                if live_analysis is not None and live_analysis.is_alive():
                    live_analysis.join()
                    continue
                self._wake.wait(min(remaining, 1.0))

            def progress(done, total, label):
                percent = min(99, int(100 * done / max(total, 1)))
                with self._lock:
                    if self._sync_active_count == 0 and percent != self._status["percent"]:
                        self._publish("running", percent, revision)

            try:
                settings = db.get_runtime_settings()
                run_high_precision_reid(
                    db,
                    auto_threshold=settings.face_reid_auto_threshold,
                    review_threshold=settings.face_reid_review_threshold,
                    margin_threshold=settings.face_reid_margin_threshold,
                    on_progress=progress,
                )
                db.checkpoint_wal_truncate()
                result = "completed"
            except Exception:
                logging.getLogger(__name__).exception("Background face matching failed")
                result = "error"
            with self._lock:
                self._consumed_revision = max(self._consumed_revision, revision)
                if self._sync_active_count > 0:
                    self._thread = None
                    self._cond.notify_all()
                    return
                if revision >= self._requested or self._shutdown_requested:
                    self._thread = None
                    self._auto_run_at = None
                    self._pending_changes = 0
                    self._publish(result, 100 if result == "completed" else 0, revision)
                    self._cond.notify_all()
                    return
                self._publish("queued", 0, self._requested)


class ResumableAIWorker:
    """Decoupled background worker for Apple Silicon Face Re-ID & SigLIP 2 analysis."""

    def __init__(
        self,
        db: Database,
        bootstrap: BootstrapConfig,
        broadcaster: EventBroadcaster,
    ) -> None:
        self.db = db
        self.bootstrap = bootstrap
        self.broadcaster = broadcaster
        self._lock = threading.RLock()
        self._pause_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._status = AIWorkerStatus()
        self._last_scope: dict[str, Any] = {}
        self._generation: int = 0
        self.reid = ReIDQueue(broadcaster, get_analysis_thread=self._get_analysis_thread)
        self._last_totals_ts: float = 0.0
        self._refresh_totals()

    def _get_analysis_thread(self) -> threading.Thread | None:
        with self._lock:
            return self._thread

    def update_dependencies(self, db: Database, bootstrap: BootstrapConfig) -> None:
        with self._lock:
            self.reid = ReIDQueue(self.broadcaster, get_analysis_thread=self._get_analysis_thread)
            self._generation += 1
            self.db = db
            self.bootstrap = bootstrap
            self._refresh_totals()
            self._emit()

    def stop_and_wait(self, timeout: float = 10.0) -> bool:
        """Request pause and block until background AI thread actually exits (returns True if stopped)."""
        deadline = time.monotonic() + timeout
        with self._lock:
            thread = self._thread
            queue = self.reid
            if thread and thread.is_alive():
                self._pause_event.set()
                self._status.state = "pausing"
                self._status.stage_label = "AI 작업 안전 정지 대기 중..."
                self._emit()
        # A progress callback may need the worker lock while draining.
        if thread and thread.is_alive():
            thread.join(max(0, deadline - time.monotonic()))
            if thread.is_alive():
                return False
        return queue.wait(max(0, deadline - time.monotonic()))

    def queue_reid(self, db):
        with self._lock:
            if db is not self.db:
                raise RuntimeError("Catalog changed during face registration")
            return self.reid.enqueue(db, self._thread)

    def flush_reid_now(self, db) -> dict[str, Any]:
        with self._lock:
            if db is not self.db:
                raise RuntimeError("Catalog changed during face registration")
            return self.reid.flush_now(db, self._thread)

    def is_running(self) -> bool:
        with self._lock:
            return self.reid.active() or (self._thread is not None and self._thread.is_alive()) or self._status.state in (
                "running",
                "loading_models",
                "pausing",
            )

    def run_reid_tracked(
        self,
        auto_threshold: float = 0.65,
        review_threshold: float = 0.45,
        margin_threshold: float = 0.08,
    ) -> dict[str, int]:
        """Run Face Re-ID while streaming live progress to the SSE monitor & status bar."""
        started_at = time.monotonic()
        reid_rev = self.reid.begin_sync_run()
        with self._lock:
            self._status.state = "running"
            self._status.mode = "face"
            self._status.stage_label = "인물 일괄 매칭 준비 중..."
            self._status.processed = 0
            self._status.total = 0
            self._status.percent = 0.0
            self._status.eta_seconds = None
            self._status.message = None
            self._emit()

        def _on_progress(done: int, total: int, label: str) -> None:
            elapsed = max(0.1, time.monotonic() - started_at)
            pct = round((done / total) * 100.0, 1) if total > 0 else 0.0
            rate = done / elapsed if done > 0 else 0.0
            eta = (total - done) / rate if rate > 0 and total > done else None
            self.reid.update_sync_progress(min(99, int(pct)), reid_rev)
            with self._lock:
                self._status.state = "running"
                self._status.stage_label = label
                self._status.processed = done
                self._status.total = total
                self._status.percent = min(99.0, pct)
                self._status.items_per_sec = round(rate, 1)
                self._status.eta_seconds = round(eta, 1) if eta is not None else None
                self._emit()

        try:
            stats = run_high_precision_reid(
                self.db,
                auto_threshold=auto_threshold,
                review_threshold=review_threshold,
                margin_threshold=margin_threshold,
                on_progress=_on_progress,
            )
            self.db.checkpoint_wal_truncate()
            self.reid.finish_sync_run("completed", reid_rev, db=self.db, analysis=self._get_analysis_thread())
            with self._lock:
                self._status.state = "completed"
                self._status.stage_label = (
                    f"인물 일괄 매칭 완료 (확정 {stats['auto_confirmed']:,} · 확인 필요 {stats['needs_review']:,})"
                )
                self._status.percent = 100.0
                self._status.eta_seconds = 0.0
                self._refresh_totals()
                self._emit()
            return stats
        except Exception as exc:
            self.reid.finish_sync_run("error", reid_rev, db=self.db, analysis=self._get_analysis_thread())
            with self._lock:
                self._status.state = "error"
                self._status.stage_label = "인물 일괄 매칭 오류"
                self._status.message = str(exc)
                self._emit()
            raise

    def process_workspace_pending(
        self,
        target_db: Database,
        target_bootstrap: BootstrapConfig,
        *,
        max_items: int = 24,
    ) -> dict[str, int]:
        """Run shared-model Face detection + Re-ID on a personal workspace DB without duplicating models in RAM."""
        if self._pause_event.is_set():
            return {"processed": 0, "faces_found": 0}
        owner_rt = self.db.get_runtime_settings()
        face_model_id = owner_rt.face_model_id
        if not inspect_local_model("face", face_model_id).get("ready"):
            return {"processed": 0, "faces_found": 0}

        if not _WORKSPACE_AI_LOCK.acquire(blocking=False):
            return {"processed": 0, "faces_found": 0}
        try:
            with target_db.read() as conn:
                pending_rows = [
                    dict(r)
                    for r in conn.execute(
                        """
                        SELECT m.*
                        FROM media_items m
                        LEFT JOIN ai_media_state a ON a.media_id = m.id
                        WHERE m.is_missing = 0 AND m.hidden = 0
                          AND m.index_stage = 'geocoded' AND m.index_error IS NULL
                          AND m.thumb_rel_path IS NOT NULL
                          AND COALESCE(a.face_stage, 'pending') = 'pending'
                        ORDER BY COALESCE(m.captured_at, '') DESC, m.id DESC
                        LIMIT ?
                        """,
                        (max(1, min(100, max_items)),),
                    ).fetchall()
                ]
            if not pending_rows:
                return {"processed": 0, "faces_found": 0}

            face_engine = get_face_engine()
            face_crop_dir = Path(target_bootstrap.local_thumb_dir).expanduser() / "faces"
            face_crop_dir.mkdir(parents=True, exist_ok=True)
            processed = 0
            faces_found = 0
            for row in pending_rows:
                if self._pause_event.is_set():
                    break
                mid = int(row["id"])
                thumb_rel = row.get("thumb_rel_path")
                if not thumb_rel:
                    continue
                img_path = Path(target_bootstrap.local_thumb_dir).expanduser() / thumb_rel
                if not img_path.is_file():
                    continue
                now = utcnow_iso()
                try:
                    detected, pil_img = face_engine.detect_faces(img_path, model_id=face_model_id)
                    with target_db.write() as conn:
                        conn.execute(
                            """
                            INSERT INTO ai_media_state (media_id, face_stage, face_model_id, updated_at)
                            VALUES (?, 'done', ?, ?)
                            ON CONFLICT(media_id) DO UPDATE SET
                                face_stage = 'done', face_model_id = excluded.face_model_id, updated_at = excluded.updated_at
                            """,
                            (mid, face_model_id, now),
                        )
                        for face in detected:
                            cur = conn.execute(
                                """
                                INSERT INTO face_detections (
                                    media_id, bbox_x, bbox_y, bbox_w, bbox_h,
                                    det_score, blur_score, pose_yaw, quality_pass,
                                    embedding_blob, match_state, created_at
                                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unassigned', ?)
                                """,
                                (
                                    mid,
                                    face.bbox_x,
                                    face.bbox_y,
                                    face.bbox_w,
                                    face.bbox_h,
                                    face.det_score,
                                    face.blur_score,
                                    face.pose_yaw,
                                    1 if face.quality_pass else 0,
                                    embedding_to_blob(face.embedding),
                                    now,
                                ),
                            )
                            fid = int(cur.lastrowid)
                            crop_rel = f"{fid}.jpg"
                            try:
                                save_face_crop(pil_img, face.pixel_box, face_crop_dir / crop_rel)
                                conn.execute(
                                    "UPDATE face_detections SET crop_rel_path = ? WHERE id = ?",
                                    (crop_rel, fid),
                                )
                            except Exception:
                                pass
                            faces_found += 1
                    processed += 1
                except Exception:
                    with target_db.write() as conn:
                        conn.execute(
                            """
                            INSERT INTO ai_media_state (media_id, face_stage, face_error, updated_at)
                            VALUES (?, 'error', 'face_detect_failed', ?)
                            ON CONFLICT(media_id) DO UPDATE SET
                                face_stage = 'error', face_error = 'face_detect_failed', updated_at = excluded.updated_at
                            """,
                            (mid, now),
                        )
            if faces_found > 0:
                try:
                    run_high_precision_reid(target_db)
                except Exception:
                    pass
            return {"processed": processed, "faces_found": faces_found}
        finally:
            _WORKSPACE_AI_LOCK.release()

    def get_status(self) -> dict[str, Any]:
        with self._lock:
            self._refresh_totals()
            out = self._status.to_dict()
            out["reid"] = self.reid.status()
            out["hardware"] = {
                "face": get_face_runtime_info(),
                "scene": get_scene_runtime_info(),
                "geo": get_geo_runtime_info(),
            }
            return out

    def _refresh_totals(self) -> None:
        try:
            with self.db.read() as conn:
                eligible = int(
                    conn.execute(
                        """
                        SELECT COUNT(*) FROM media_items
                        WHERE is_missing = 0 AND hidden = 0 AND index_stage = 'geocoded'
                          AND index_error IS NULL AND thumb_rel_path IS NOT NULL
                          AND NOT (media_type = 'raw' AND pair_group_id IS NOT NULL)
                        """
                    ).fetchone()[0]
                )
                geo_eligible = int(
                    conn.execute(
                        """
                        SELECT COUNT(*) FROM media_items
                        WHERE is_missing = 0 AND hidden = 0 AND index_stage = 'geocoded'
                          AND index_error IS NULL AND thumb_rel_path IS NOT NULL
                          AND NOT (media_type = 'raw' AND pair_group_id IS NOT NULL)
                          AND (gps_lat IS NULL OR gps_source = 'ai_estimated')
                        """
                    ).fetchone()[0]
                )
                geo_estimated = int(
                    conn.execute(
                        """
                        SELECT COUNT(*) FROM media_items
                        WHERE is_missing = 0 AND hidden = 0 AND gps_source = 'ai_estimated'
                        """
                    ).fetchone()[0]
                )
                ai_row = conn.execute(
                    """
                    SELECT
                        COUNT(*) FILTER (WHERE face_stage = 'done') AS face_done,
                        COUNT(*) FILTER (WHERE scene_stage = 'done') AS scene_done,
                        COUNT(*) FILTER (WHERE geoclip_stage IN ('done', 'skipped', 'rejected')) AS geo_done
                    FROM ai_media_state
                    """
                ).fetchone()
                face_row = conn.execute(
                    """
                    SELECT
                        COUNT(*) AS total_faces,
                        COUNT(*) FILTER (WHERE match_state = 'needs_review') AS review_cnt
                    FROM face_detections
                    """
                ).fetchone()
                people_cnt = int(
                    conn.execute("SELECT COUNT(*) FROM people WHERE hidden = 0").fetchone()[0]
                )

            self._status.total_eligible = eligible
            self._status.geo_eligible = geo_eligible
            self._status.geo_estimated_count = geo_estimated
            if ai_row:
                self._status.face_done_count = int(ai_row["face_done"] or 0)
                self._status.scene_done_count = int(ai_row["scene_done"] or 0)
                self._status.geo_done_count = int(ai_row["geo_done"] or 0)
            if face_row:
                self._status.total_faces = int(face_row["total_faces"] or 0)
                self._status.needs_review_count = int(face_row["review_cnt"] or 0)
            self._status.named_people_count = people_cnt
        except Exception:
            pass

    def _emit(self) -> None:
        self.broadcaster.publish("ai_status", self._status.to_dict())

    def start(
        self,
        mode: str = "both",
        storage_id: int | None = None,
        year: int | None = None,
        dir_path: str | None = None,
        reprocess_errors: bool = False,
        reprocess_all_geo: bool = False,
    ) -> dict[str, Any]:
        with self._lock:
            if self.is_running():
                return self.get_status()
            self._pause_event.clear()
            self._last_scope = {
                "mode": mode,
                "storage_id": storage_id,
                "year": year,
                "dir_path": dir_path,
                "reprocess_errors": reprocess_errors,
                "reprocess_all_geo": reprocess_all_geo,
            }
            self._status.state = "loading_models"
            self._status.mode = mode
            self._status.stage_label = "Apple Silicon AI 모델 준비 중 (최초 1회 다운로드 포함)..."
            self._status.percent = 0.0
            self._status.message = None
            self._emit()
            self._thread = threading.Thread(
                target=self._run,
                args=(mode, storage_id, year, dir_path, reprocess_errors, reprocess_all_geo),
                name="dasfolio-ai-worker",
                daemon=True,
            )
            self._thread.start()
            return self.get_status()

    def pause(self) -> dict[str, Any]:
        with self._lock:
            if self.reid.active() and not (self._thread and self._thread.is_alive()):
                return self.get_status()
            if not self.is_running():
                if self._status.state not in ("paused", "completed"):
                    self._status.state = "paused"
                    self._status.stage_label = "AI 분석 일시정지됨"
                    self._emit()
                return self.get_status()
            self._pause_event.set()
            self._status.state = "pausing"
            self._status.stage_label = "AI 분석을 안전하게 일시정지하는 중..."
            self._emit()
            return self.get_status()

    def resume(self) -> dict[str, Any]:
        scope = dict(self._last_scope) if self._last_scope else {"mode": "both"}
        return self.start(**scope)

    def _resolve_input_image(
        self,
        row: dict[str, Any],
        storage_map: dict[int, dict[str, Any]],
        prefer_high_res: bool,
    ) -> Path | None:
        st = storage_map.get(row["storage_id"])
        # 1) Try high-res preview or online standard photo for sharper face detection
        if prefer_high_res and st and st.get("status") == "online":
            if row["media_type"] == "photo":
                orig = Path(st["root_abs_path"]) / row["rel_path"]
                if orig.exists():
                    return orig
            if row.get("preview_rel_path"):
                pbase, _ = get_storage_preview_cache_dir(
                    st, self.bootstrap.local_preview_dir, row.get("preview_location") or "das"
                )
                pp = pbase / row["preview_rel_path"]
                if pp.exists():
                    return pp

        # 2) Fallback to grid thumbnail (works 100% offline if stored on local SSD!)
        if row.get("thumb_rel_path"):
            if row.get("thumb_location") == "das" and st and st.get("status") == "online":
                tbase, _ = get_storage_thumb_dir(st, self.bootstrap.local_thumb_dir, "das")
            else:
                tbase = Path(self.bootstrap.local_thumb_dir).expanduser()
            tp = tbase / row["thumb_rel_path"]
            if tp.exists():
                return tp
        return None

    def _run(
        self,
        mode: str,
        storage_id: int | None,
        year: int | None,
        dir_path: str | None,
        reprocess_errors: bool,
        reprocess_all_geo: bool = False,
    ) -> None:
        with self._lock:
            run_db = self.db
            run_gen = self._generation

        settings = run_db.get_runtime_settings()
        do_face = mode in ("face", "both", "all")
        do_scene = mode in ("scene", "both", "all")
        do_geo = mode in ("geo", "all") or (
            mode == "both"
            and settings.ai_geoclip_enabled
            and bool(inspect_local_model("geo", settings.geo_model_id)["downloaded"])
        )

        # Load models first using configured model versions
        face_engine = None
        scene_engine = None
        geo_engine = None
        try:
            if do_face:
                with self._lock:
                    self._status.stage_label = f"얼굴 인식 모델 로딩 중 ({settings.face_model_id})..."
                    self._emit()
                face_engine = get_face_engine()
                face_engine._ensure_loaded(model_id=settings.face_model_id)
            if do_scene:
                with self._lock:
                    self._status.stage_label = f"장면·피처 모델 로딩 중 ({settings.scene_model_id.split('/')[-1]})..."
                    self._emit()
                scene_engine = get_scene_engine()
                scene_engine._ensure_loaded(model_id=settings.scene_model_id)
            if do_geo:
                with self._lock:
                    self._status.stage_label = f"위치 추정 모델 로딩 중 ({settings.geo_model_id.split('/')[-1]})..."
                    self._emit()
                geo_engine = get_geo_engine()
                geo_engine._ensure_loaded(model_id=settings.geo_model_id)
        except Exception as exc:
            with self._lock:
                self._status.state = "error"
                self._status.stage_label = f"AI 모델 로딩 실패: {exc}"
                self._status.message = str(exc)
                self._emit()
            return

        if self._pause_event.is_set():
            with self._lock:
                self._status.state = "paused"
                self._status.stage_label = "AI 분석 일시정지됨"
                self._emit()
            return

        # Tier 3 FIRST: Run folder-based location inference (EXIF folder consensus + folder-name places)
        # before pixel-based GeoCLIP so folders with explicit place info never get pixel-guessed!
        if do_geo:
            with self._lock:
                self._status.stage_label = "1/2 폴더 기반 위치 자동 분류 중 (폴더명 · 폴더 내 GPS 합의)..."
                self._emit()
            run_folder_location_inference(run_db, storage_id=storage_id)

        # Build storage map
        with self.db.read() as conn:
            storages = [dict(r) for r in conn.execute("SELECT * FROM storages").fetchall()]
        storage_map: dict[int, dict[str, Any]] = {}
        for st in storages:
            is_online, resolved_root, mount_path = resolve_storage_mount(st)
            st["status"] = "online" if is_online else "offline"
            st["root_abs_path"] = resolved_root
            st["last_mount_path"] = mount_path
            storage_map[st["id"]] = st

        # Build pending media query respecting scope & priority (newest first)
        where = [
            "m.is_missing = 0",
            "m.hidden = 0",
            "m.index_stage = 'geocoded'",
            "m.index_error IS NULL",
            "m.thumb_rel_path IS NOT NULL",
            "NOT (m.media_type = 'raw' AND m.pair_group_id IS NOT NULL)",
        ]
        params: list[Any] = []
        if storage_id is not None:
            where.append("m.storage_id = ?")
            params.append(storage_id)
        if year is not None:
            where.append("m.capture_year = ?")
            params.append(year)
        if dir_path is not None:
            where.append("m.dir_path = ?")
            params.append(dir_path)

        stage_conds: list[str] = []
        if do_face:
            if reprocess_errors:
                stage_conds.append("COALESCE(a.face_stage, 'pending') != 'done'")
            else:
                stage_conds.append("COALESCE(a.face_stage, 'pending') = 'pending'")
        if do_scene:
            if reprocess_errors:
                stage_conds.append("COALESCE(a.scene_stage, 'pending') != 'done'")
            else:
                stage_conds.append("COALESCE(a.scene_stage, 'pending') = 'pending'")
        if do_geo:
            if reprocess_all_geo:
                # Re-evaluate all GPS-less or previously AI-estimated photos (never touch exif/inferred_time/rejected)
                stage_conds.append(
                    "((m.gps_lat IS NULL OR m.gps_source = 'ai_estimated') "
                    "AND COALESCE(a.geoclip_stage, 'pending') != 'rejected')"
                )
            elif reprocess_errors:
                stage_conds.append(
                    "(m.gps_lat IS NULL AND COALESCE(a.geoclip_stage, 'pending') NOT IN ('done', 'skipped', 'rejected'))"
                )
            else:
                stage_conds.append(
                    "(m.gps_lat IS NULL AND COALESCE(a.geoclip_stage, 'pending') = 'pending')"
                )
        where.append(f"({' OR '.join(stage_conds)})")

        with self.db.read() as conn:
            pending_rows = [
                dict(r)
                for r in conn.execute(
                    f"""
                    SELECT m.*,
                           COALESCE(a.face_stage, 'pending') AS face_stage,
                           COALESCE(a.scene_stage, 'pending') AS scene_stage,
                           COALESCE(a.geoclip_stage, 'pending') AS geoclip_stage
                    FROM media_items m
                    LEFT JOIN ai_media_state a ON a.media_id = m.id
                    WHERE {' AND '.join(where)}
                    ORDER BY COALESCE(m.captured_at, '') DESC, m.id DESC
                    """,
                    params,
                ).fetchall()
            ]

        total = len(pending_rows)
        start_ts = time.monotonic()
        face_crop_dir = Path(self.bootstrap.local_thumb_dir).expanduser() / "faces"
        face_crop_dir.mkdir(parents=True, exist_ok=True)

        with self._lock:
            self._status.state = "running"
            self._status.total = total
            self._status.processed = 0
            self._status.failed = 0
            self._status.faces_found = 0
            self._status.tags_added = 0
            self._status.places_estimated = 0
            self._status.percent = 100.0 if total == 0 else 0.0
            self._status.stage_label = (
                "AI 분석할 새 항목 없음"
                if total == 0
                else (
                    "얼굴 + SigLIP 2 + GeoCLIP AI 분석 중"
                    if (do_face and do_scene and do_geo)
                    else (
                        "얼굴 + SigLIP 2 AI 분석 중"
                        if mode == "both"
                        else (
                            "GeoCLIP AI 위치 추정 중"
                            if mode == "geo"
                            else (
                                "얼굴 검출 · 임베딩 분석 중"
                                if mode == "face"
                                else "SigLIP 2 장면 · 피처 분석 중"
                            )
                        )
                    )
                )
            )
            self._emit()

        final_state = "completed"
        processed = 0
        failed = 0
        faces_found_total = 0
        tags_added_total = 0
        places_estimated_total = 0

        try:
            for row in pending_rows:
                with self._lock:
                    if self._generation != run_gen:
                        final_state = "paused"
                        break
                if self._pause_event.is_set():
                    final_state = "paused"
                    break

                mid = int(row["id"])
                need_face = do_face and row["face_stage"] != "done"
                need_scene = do_scene and row["scene_stage"] != "done"
                has_non_ai_gps = (
                    row.get("gps_lat") is not None
                    and row.get("gps_source") not in (None, "ai_estimated")
                )
                need_geo = (
                    do_geo
                    and not has_non_ai_gps
                    and row["geoclip_stage"] != "rejected"
                    and (reprocess_all_geo or row["geoclip_stage"] not in ("done", "skipped"))
                )
                now = utcnow_iso()

                img_path_face = self._resolve_input_image(row, storage_map, prefer_high_res=True)
                img_path_scene = self._resolve_input_image(row, storage_map, prefer_high_res=False) or img_path_face

                new_face_stage = row["face_stage"]
                new_scene_stage = row["scene_stage"]
                new_geo_stage = "skipped" if (do_geo and has_non_ai_gps) else row["geoclip_stage"]
                scene_blob: bytes | None = None
                scene_tags: list[tuple[str, float]] = []
                aesthetic_score: float | None = None
                geo_pred = None
                detected_faces = []
                pil_for_crop = None
                had_err = False

                if need_face:
                    if img_path_face is None:
                        new_face_stage = "error"
                        had_err = True
                    else:
                        try:
                            assert face_engine is not None
                            detected_faces, pil_for_crop = face_engine.detect_faces(
                                img_path_face, model_id=settings.face_model_id
                            )
                            new_face_stage = "done"
                        except Exception:
                            new_face_stage = "error"
                            had_err = True

                if need_scene:
                    if img_path_scene is None:
                        new_scene_stage = "error"
                        had_err = True
                    else:
                        try:
                            assert scene_engine is not None
                            s_vec, scene_tags = scene_engine.embed_and_classify(
                                img_path_scene,
                                confidence_threshold=settings.ai_feature_confidence_threshold,
                                model_id=settings.scene_model_id,
                            )
                            scene_blob = embedding_to_blob(s_vec)
                            try:
                                aesthetic_score = scene_engine.score_aesthetic_vector(
                                    s_vec, model_id=settings.scene_model_id
                                )
                            except Exception:
                                aesthetic_score = None
                            new_scene_stage = "done"
                        except Exception:
                            new_scene_stage = "error"
                            had_err = True

                if need_geo:
                    if img_path_scene is None:
                        new_geo_stage = "error"
                        had_err = True
                    else:
                        try:
                            assert geo_engine is not None
                            geo_pred = geo_engine.predict_location(
                                img_path_scene,
                                model_id=settings.geo_model_id,
                            )
                            new_geo_stage = "done"
                        except Exception:
                            new_geo_stage = "error"
                            had_err = True

                # H5: Verify DB generation hasn't changed before writing!
                with self._lock:
                    if self._generation != run_gen:
                        final_state = "paused"
                        break

                # Commit AI results for this item
                saved_face_rows: list[tuple[int, tuple[int, int, int, int]]] = []
                with run_db.write() as conn:
                    if need_face and new_face_stage == "done":
                        # H3: Preserve user_confirmed, ignored, and prototype faces across re-analysis/model upgrades!
                        conn.execute(
                            """
                            DELETE FROM face_detections
                            WHERE media_id = ?
                              AND match_state NOT IN ('user_confirmed', 'ignored')
                              AND id NOT IN (SELECT face_id FROM face_prototypes)
                            """,
                            (mid,),
                        )
                        preserved_rows = conn.execute(
                            """
                            SELECT id, bbox_x, bbox_y, bbox_w, bbox_h, match_state
                            FROM face_detections
                            WHERE media_id = ?
                            """,
                            (mid,),
                        ).fetchall()
                        matched_preserved: set[int] = set()
                        for f in detected_faces:
                            best_pid: int | None = None
                            best_iou = 0.0
                            f_box = (f.bbox_x, f.bbox_y, f.bbox_w, f.bbox_h)
                            for pr in preserved_rows:
                                prid = int(pr["id"])
                                if prid in matched_preserved:
                                    continue
                                iou = _bbox_iou(
                                    f_box,
                                    (
                                        float(pr["bbox_x"]),
                                        float(pr["bbox_y"]),
                                        float(pr["bbox_w"]),
                                        float(pr["bbox_h"]),
                                    ),
                                )
                                if iou > best_iou:
                                    best_iou = iou
                                    best_pid = prid
                            if best_pid is not None and best_iou >= 0.35:
                                # Update preserved face's embedding in-place -> keeps face_id, person_id & prototypes!
                                matched_preserved.add(best_pid)
                                conn.execute(
                                    """
                                    UPDATE face_detections
                                    SET bbox_x = ?, bbox_y = ?, bbox_w = ?, bbox_h = ?,
                                        det_score = ?, blur_score = ?, pose_yaw = ?, quality_pass = ?,
                                        embedding_blob = ?
                                    WHERE id = ?
                                    """,
                                    (
                                        f.bbox_x,
                                        f.bbox_y,
                                        f.bbox_w,
                                        f.bbox_h,
                                        f.det_score,
                                        f.blur_score,
                                        f.pose_yaw,
                                        1 if f.quality_pass else 0,
                                        embedding_to_blob(f.embedding),
                                        best_pid,
                                    ),
                                )
                                saved_face_rows.append((best_pid, f.pixel_box))
                            else:
                                cur = conn.execute(
                                    """
                                    INSERT INTO face_detections (
                                        media_id, bbox_x, bbox_y, bbox_w, bbox_h,
                                        det_score, blur_score, pose_yaw, quality_pass,
                                        match_state, embedding_blob, created_at
                                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'unassigned', ?, ?)
                                    """,
                                    (
                                        mid,
                                        f.bbox_x,
                                        f.bbox_y,
                                        f.bbox_w,
                                        f.bbox_h,
                                        f.det_score,
                                        f.blur_score,
                                        f.pose_yaw,
                                        1 if f.quality_pass else 0,
                                        embedding_to_blob(f.embedding),
                                        now,
                                    ),
                                )
                                fid = int(cur.lastrowid)
                                saved_face_rows.append((fid, f.pixel_box))
                        faces_found_total += len(detected_faces)

                    if need_scene and new_scene_stage == "done":
                        if aesthetic_score is not None:
                            conn.execute(
                                "UPDATE media_items SET aesthetic_score = ? WHERE id = ?",
                                (aesthetic_score, mid),
                            )
                        conn.execute(
                            "DELETE FROM media_tags WHERE media_id = ? AND source = 'ai_feature'",
                            (mid,),
                        )
                        if settings.ai_feature_tags_enabled:
                            for tname, conf in scene_tags:
                                run_db.attach_tag(
                                    conn, mid, tname, "ai_feature", "ai_feature", conf
                                )
                                tags_added_total += 1
                        run_db.refresh_fts_for_media(conn, mid)

                    if need_geo and new_geo_stage == "done":
                        # Double-check GPS wasn't filled by EXIF/inferred_time in the meantime
                        cur_gps = conn.execute(
                            "SELECT gps_lat, gps_source FROM media_items WHERE id = ?",
                            (mid,),
                        ).fetchone()
                        can_write_geo = cur_gps is not None and (
                            cur_gps["gps_lat"] is None
                            or cur_gps["gps_source"] == "ai_estimated"
                        )
                        if can_write_geo:
                            conn.execute(
                                "DELETE FROM media_tags WHERE media_id = ? AND source = 'ai_estimated'",
                                (mid,),
                            )
                            if (
                                geo_pred is not None
                                and geo_pred.place is not None
                                and geo_pred.confidence >= settings.ai_geoclip_confidence_threshold
                            ):
                                pl = geo_pred.place
                                conn.execute(
                                    """
                                    UPDATE media_items SET
                                        gps_lat = ?, gps_lon = ?, gps_source = 'ai_estimated',
                                        gps_confidence = ?,
                                        place_country = ?, place_admin1 = ?, place_admin2 = ?,
                                        place_locality = ?, place_display = ?, place_aliases_en = ?,
                                        updated_at = ?
                                    WHERE id = ?
                                    """,
                                    (
                                        geo_pred.lat,
                                        geo_pred.lon,
                                        geo_pred.confidence,
                                        pl.country or None,
                                        pl.admin1 or None,
                                        pl.admin2 or None,
                                        pl.locality or None,
                                        pl.display or None,
                                        pl.aliases_en or None,
                                        now,
                                        mid,
                                    ),
                                )
                                if pl.country:
                                    c_id = run_db.attach_tag(
                                        conn, mid, pl.country, "place", "ai_estimated", geo_pred.confidence
                                    )
                                    if pl.admin1:
                                        a1_id = run_db.attach_tag(
                                            conn,
                                            mid,
                                            pl.admin1,
                                            "place",
                                            "ai_estimated",
                                            geo_pred.confidence,
                                            parent_id=c_id,
                                        )
                                        if pl.admin2:
                                            run_db.attach_tag(
                                                conn,
                                                mid,
                                                pl.admin2,
                                                "place",
                                                "ai_estimated",
                                                geo_pred.confidence,
                                                parent_id=a1_id,
                                            )
                                places_estimated_total += 1
                            elif cur_gps["gps_source"] == "ai_estimated":
                                # Below updated threshold -> clear previous AI estimate cleanly
                                conn.execute(
                                    """
                                    UPDATE media_items SET
                                        gps_lat = NULL, gps_lon = NULL, gps_source = NULL,
                                        gps_confidence = NULL,
                                        place_country = NULL, place_admin1 = NULL, place_admin2 = NULL,
                                        place_locality = NULL, place_display = NULL, place_aliases_en = NULL,
                                        updated_at = ?
                                    WHERE id = ? AND gps_source = 'ai_estimated'
                                    """,
                                    (now, mid),
                                )
                            run_db.refresh_fts_for_media(conn, mid)

                    conn.execute(
                        """
                        INSERT INTO ai_media_state (
                            media_id, face_stage, scene_stage, geoclip_stage, scene_embedding_blob, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?)
                        ON CONFLICT(media_id) DO UPDATE SET
                            face_stage = excluded.face_stage,
                            scene_stage = excluded.scene_stage,
                            geoclip_stage = excluded.geoclip_stage,
                            scene_embedding_blob = COALESCE(excluded.scene_embedding_blob, ai_media_state.scene_embedding_blob),
                            updated_at = excluded.updated_at
                        """,
                        (mid, new_face_stage, new_scene_stage, new_geo_stage, scene_blob, now),
                    )

                # Save square face crops outside DB lock
                if pil_for_crop is not None:
                    for fid, pbox in saved_face_rows:
                        try:
                            save_face_crop(pil_for_crop, pbox, face_crop_dir / f"{fid}.webp")
                        except Exception:
                            pass

                processed += 1
                if had_err:
                    failed += 1

                elapsed = max(0.05, time.monotonic() - start_ts)
                rate = processed / elapsed
                remaining = max(0, total - processed)
                eta = remaining / rate if rate > 0.01 else None
                pct = min(99.9, round((processed / max(1, total)) * 100.0, 1))

                with self._lock:
                    self._status.processed = processed
                    self._status.failed = failed
                    self._status.faces_found = faces_found_total
                    self._status.tags_added = tags_added_total
                    self._status.places_estimated = places_estimated_total
                    self._status.percent = pct
                    self._status.items_per_sec = round(rate, 2)
                    self._status.eta_seconds = round(eta, 1) if eta is not None else None
                    self._status.current_file = row["filename"]
                    now_mono = time.monotonic()
                    # M3: Throttle full-table aggregate queries to once every 3s (avoids 20k full scans at 100k scale)
                    if processed == total or (now_mono - self._last_totals_ts) >= 3.0:
                        self._last_totals_ts = now_mono
                        self._refresh_totals()
                        self._emit()
                    elif processed % 5 == 0:
                        self._emit()

            # Automatically run folder/date majority consensus pruning after GeoCLIP
            if final_state == "completed" and do_geo:
                with self._lock:
                    same_gen = self._generation == run_gen
                if same_gen:
                    with self._lock:
                        self._status.stage_label = "폴더·날짜 다수결 합의 검증 중 (단독 오탐 제거)..."
                        self._emit()
                    pruned = self._prune_geoclip_outliers(
                        run_db,
                        storage_id=storage_id,
                        min_solo_conf=max(settings.ai_geoclip_confidence_threshold, 0.93),
                    )
                    if pruned > 0:
                        places_estimated_total = max(0, places_estimated_total - pruned)
                        with self._lock:
                            self._status.places_estimated = places_estimated_total

            # Automatically run high-precision Re-ID after face detection if named people exist
            if final_state == "completed" and do_face:
                with self._lock:
                    same_gen = self._generation == run_gen
                if same_gen:
                    with self._lock:
                        self._status.stage_label = "고정밀 Face Re-ID 매칭 중..."
                        self._emit()
                    run_high_precision_reid(
                        run_db,
                        auto_threshold=settings.face_reid_auto_threshold,
                        review_threshold=settings.face_reid_review_threshold,
                        margin_threshold=settings.face_reid_margin_threshold,
                    )
            run_db.checkpoint_wal_truncate()

        except Exception as exc:
            final_state = "error"
            with self._lock:
                self._status.message = str(exc)

        with self._lock:
            self._status.state = final_state
            self._status.current_file = None
            self._status.eta_seconds = None
            if final_state == "completed":
                self._status.percent = 100.0
                self._status.stage_label = "AI 분석 완료"
            elif final_state == "paused":
                self._status.stage_label = f"AI 분석 일시정지됨 ({self._status.percent:.1f}%)"
            elif final_state == "error":
                self._status.stage_label = f"AI 분석 오류: {self._status.message}"
            self._refresh_totals()
            self._emit()

    @staticmethod
    def _prune_geoclip_outliers(
        db: Database,
        storage_id: int | None = None,
        min_solo_conf: float = 0.93,
    ) -> int:
        """Prune isolated GeoCLIP single-photo hallucinations using folder/day majority consensus."""
        where_st = " AND storage_id = ?" if storage_id is not None else ""
        params: list[Any] = [storage_id] if storage_id is not None else []

        with db.read() as conn:
            folder_totals = {
                (int(r["storage_id"]), str(r["dir_path"] or "")): int(r["cnt"])
                for r in conn.execute(
                    f"""
                    SELECT storage_id, dir_path, COUNT(*) AS cnt
                    FROM media_items
                    WHERE is_missing = 0 AND hidden = 0 {where_st}
                    GROUP BY storage_id, dir_path
                    """,
                    params,
                ).fetchall()
            }
            ai_rows = conn.execute(
                f"""
                SELECT id, storage_id, dir_path, capture_year, capture_month, capture_day,
                       place_country, gps_confidence
                FROM media_items
                WHERE is_missing = 0 AND hidden = 0
                  AND gps_source = 'ai_estimated'
                  AND place_country IS NOT NULL
                  {where_st}
                """,
                params,
            ).fetchall()

        if not ai_rows:
            return 0

        # Group by (storage_id, dir_path, day_key) when dated, or (storage_id, dir_path, None)
        groups: dict[tuple[int, str, str | None], list[dict[str, Any]]] = {}
        folder_groups: dict[tuple[int, str], list[dict[str, Any]]] = {}
        for r in ai_rows:
            d = dict(r)
            sid = int(d["storage_id"])
            dp = str(d["dir_path"] or "")
            day_key = (
                f"{d['capture_year']}-{d['capture_month']}-{d['capture_day']}"
                if d["capture_year"] and d["capture_month"] and d["capture_day"]
                else None
            )
            groups.setdefault((sid, dp, day_key), []).append(d)
            folder_groups.setdefault((sid, dp), []).append(d)

        to_prune: set[int] = set()

        # Rule 1: Folder-level majority consensus when >= 3 AI estimates exist in the same folder
        for (sid, dp), members in folder_groups.items():
            n = len(members)
            if n >= 3:
                counts = Counter(str(m["place_country"]) for m in members)
                for m in members:
                    c_cnt = counts[str(m["place_country"])]
                    if c_cnt < 3 and (c_cnt / n) < 0.35:
                        to_prune.add(int(m["id"]))
            elif folder_totals.get((sid, dp), 0) >= 5:
                # Rule 2: Isolated 1-2 guesses inside a larger folder require ultra-strict confidence
                for m in members:
                    if float(m["gps_confidence"] or 0.0) < min_solo_conf:
                        to_prune.add(int(m["id"]))

        # Rule 3: Same-day consensus inside multi-day travel folders
        for (_sid, _dp, day_key), members in groups.items():
            if day_key is None or len(members) < 3:
                continue
            counts = Counter(str(m["place_country"]) for m in members)
            for m in members:
                c_cnt = counts[str(m["place_country"])]
                if c_cnt < 2 and (c_cnt / len(members)) < 0.30:
                    to_prune.add(int(m["id"]))

        if not to_prune:
            return 0

        now = utcnow_iso()
        with db.write() as conn:
            for mid in to_prune:
                conn.execute(
                    """
                    UPDATE media_items SET
                        gps_lat = NULL, gps_lon = NULL, gps_source = NULL, gps_confidence = NULL,
                        place_country = NULL, place_admin1 = NULL, place_admin2 = NULL,
                        place_locality = NULL, place_display = NULL, place_aliases_en = NULL,
                        updated_at = ?
                    WHERE id = ? AND gps_source = 'ai_estimated'
                    """,
                    (now, mid),
                )
                conn.execute(
                    "DELETE FROM media_tags WHERE media_id = ? AND source = 'ai_estimated'",
                    (mid,),
                )
                db.refresh_fts_for_media(conn, mid)
        return len(to_prune)
