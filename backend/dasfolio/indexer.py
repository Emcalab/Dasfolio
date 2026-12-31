"""Resumable checkpoint-based media indexer with Pause, Safe Eject Quiesce, RAW+JPG pairing, and SSE events."""

from __future__ import annotations

import asyncio
import bisect
import json
import logging
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from .config import BootstrapConfig, RuntimeSettings, match_folder_tag_rules
from .db import Database, utcnow_iso
from .folder_geo import run_folder_location_inference
from .geocoder import get_geocoder
from .media_utils import (
    classify_media_type,
    compute_fast_hash,
    dir_has_personal_vault_marker,
    extract_metadata_batch_exiftool,
    generate_webp_image,
    is_path_under_excluded_prefixes,
    matches_exclude,
    path_or_ancestor_has_personal_vault_marker,
    build_extracted_metadata,
)

logger = logging.getLogger(__name__)
from .mobile_backup import record_presence_event, update_storage_inventory_state
from .storage_coord import StorageQuiescingError, canonical_volume_key
from .volumes import (
    get_storage_backup_dir,
    get_storage_preview_cache_dir,
    get_storage_thumb_dir,
    is_managed_cache_dir,
    mark_managed_cache_dir,
    probe_volume_publish_capabilities,
    resolve_storage_mount,
)


@dataclass
class IndexerStatus:
    state: str = "idle"  # idle | running | pausing | paused | paused_disconnected | safe_to_eject | completed | error
    job_id: int | None = None
    job_type: str | None = None
    storage_id: int | None = None
    storage_name: str | None = None
    stage_label: str = "대기 중"
    total: int = 0
    processed: int = 0
    failed: int = 0
    percent: float = 0.0
    items_per_sec: float = 0.0
    eta_seconds: float | None = None
    current_file: str | None = None
    message: str | None = None
    last_completed_at: str | None = None
    total_library_items: int = 0
    total_failed_items: int = 0

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class EventBroadcaster:
    """Thread-safe pub-sub for SSE status and DAS mount notifications."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._closed = False
        self._subscribers: list[tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]]] = []

    @property
    def is_closed(self) -> bool:
        with self._lock:
            return self._closed

    def subscribe(self, loop: asyncio.AbstractEventLoop) -> asyncio.Queue[dict[str, Any]]:
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=100)
        with self._lock:
            if not self._closed:
                self._subscribers.append((loop, q))
        return q

    def unsubscribe(self, q: asyncio.Queue[dict[str, Any]]) -> None:
        with self._lock:
            self._subscribers = [(lp, sub) for lp, sub in self._subscribers if sub is not q]

    def reopen(self) -> None:
        """Re-enable SSE subscriptions after an aborted shutdown recovery."""
        with self._lock:
            self._closed = False

    def close_all(self) -> int:
        """Signal all active SSE streams to close immediately so uvicorn exits cleanly."""
        msg = {"type": "__shutdown__", "data": {"reason": "server_shutdown"}, "ts": utcnow_iso()}
        with self._lock:
            self._closed = True
            subs = list(self._subscribers)
        for loop, q in subs:
            if loop.is_closed():
                continue
            try:
                loop.call_soon_threadsafe(self._put_nowait, q, msg)
            except Exception:
                pass
        return len(subs)

    def publish(self, event_type: str, payload: dict[str, Any]) -> None:
        msg = {"type": event_type, "data": payload, "ts": utcnow_iso()}
        with self._lock:
            subs = list(self._subscribers)
        for loop, q in subs:
            if loop.is_closed():
                continue
            try:
                loop.call_soon_threadsafe(self._put_nowait, q, msg)
            except Exception:
                pass

    @staticmethod
    def _put_nowait(q: asyncio.Queue[dict[str, Any]], msg: dict[str, Any]) -> None:
        if q.full():
            try:
                q.get_nowait()
            except asyncio.QueueEmpty:
                pass
        try:
            q.put_nowait(msg)
        except asyncio.QueueFull:
            pass


class ResumableIndexer:
    """Background worker managing resumable indexing, incremental DAS sync, and Safe Eject Quiesce."""

    def __init__(
        self,
        db: Database,
        bootstrap: BootstrapConfig,
        broadcaster: EventBroadcaster,
        *,
        workspace_id: str = "owner",
        excluded_paths_provider: Callable[[dict[str, Any]], set[str]] | None = None,
    ) -> None:
        self.db = db
        self.bootstrap = bootstrap
        self.broadcaster = broadcaster
        self.workspace_id = workspace_id
        self.excluded_paths_provider = excluded_paths_provider
        self._lock = threading.RLock()
        self._pause_event = threading.Event()
        self._cancel_event = threading.Event()
        self._quiesce_requested = False
        self._worker_thread: threading.Thread | None = None
        self._targeted_active: int = 0
        self._targeted_done = threading.Condition(self._lock)
        self._status = IndexerStatus()
        self._refresh_library_totals()

    def update_dependencies(self, db: Database, bootstrap: BootstrapConfig) -> None:
        with self._lock:
            if db is not self.db:
                self._quiesce_requested = False
                self._status = IndexerStatus()
            self.db = db
            self.bootstrap = bootstrap
            self._refresh_library_totals()
            self._emit_status()

    def get_status(self) -> dict[str, Any]:
        with self._lock:
            self._refresh_library_totals()
            return self._status.to_dict()

    def _refresh_library_totals(self) -> None:
        try:
            with self.db.read() as conn:
                row = conn.execute(
                    """
                    SELECT
                        COUNT(*) FILTER (WHERE is_missing = 0) AS total_items,
                        COUNT(*) FILTER (WHERE index_error IS NOT NULL AND is_missing = 0) AS failed_items
                    FROM media_items
                    """
                ).fetchone()
                last_job = conn.execute(
                    """
                    SELECT finished_at FROM index_jobs
                    WHERE status = 'completed'
                    ORDER BY finished_at DESC LIMIT 1
                    """
                ).fetchone()
            if row:
                self._status.total_library_items = int(row["total_items"] or 0)
                self._status.total_failed_items = int(row["failed_items"] or 0)
            if last_job and last_job["finished_at"]:
                self._status.last_completed_at = str(last_job["finished_at"])
        except Exception:
            pass

    def _emit_status(self) -> None:
        self.broadcaster.publish("indexer_status", self._status.to_dict())

    def is_running(self) -> bool:
        with self._lock:
            return (
                (self._worker_thread is not None and self._worker_thread.is_alive())
                or self._targeted_active > 0
            )

    def schedule_album_scan(self, db, storage_id, stopped):
        with self._lock:
            if (stopped.is_set() or self.db is not db or self._quiesce_requested
                    or self._status.state not in ("idle", "completed") or self.is_running()):
                return
            self.start_scan(storage_id=storage_id, job_type="incremental")

    def start_scan(
        self,
        storage_id: int | None = None,
        job_type: str = "incremental",
        retry_failed: bool = False,
    ) -> dict[str, Any]:
        with self._lock:
            if self.is_running():
                return self._status.to_dict()
            self._pause_event.clear()
            self._cancel_event.clear()
            self._quiesce_requested = False
            self._status.state = "running"
            self._status.job_type = job_type
            self._status.storage_id = storage_id
            self._status.stage_label = "인덱싱 시작 중..."
            self._status.percent = 0.0
            self._emit_status()
            self._worker_thread = threading.Thread(
                target=self._run_job,
                args=(storage_id, job_type, retry_failed),
                name="dasfolio-indexer",
                daemon=True,
            )
            self._worker_thread.start()
            return self._status.to_dict()

    def resume(self) -> dict[str, Any]:
        with self._lock:
            if self.is_running():
                return self._status.to_dict()
            target_storage = self._status.storage_id
            return self.start_scan(storage_id=target_storage, job_type="resume")

    def pause(self) -> dict[str, Any]:
        with self._lock:
            if not self.is_running():
                if self._status.state not in ("paused", "safe_to_eject"):
                    self._status.state = "paused"
                    self._status.stage_label = "일시정지됨"
                    self._emit_status()
                return self._status.to_dict()
            self._pause_event.set()
            self._status.state = "pausing"
            self._status.stage_label = "안전하게 일시정지하는 중..."
            self._emit_status()
            return self._status.to_dict()

    def clear_quiesce(self) -> None:
        """Clear pause/quiesce flags when no scan worker is running so post-backup indexing can run."""
        with self._lock:
            if self._worker_thread is not None and self._worker_thread.is_alive():
                return
            self._quiesce_requested = False
            self._pause_event.clear()
            if self._status.state in ("paused", "safe_to_eject"):
                self._status.state = "idle"
                self._status.stage_label = "대기 중"
                self._emit_status()

    def request_safe_eject(self, wait_timeout: float = 12.0) -> dict[str, Any]:
        """Stop all DAS I/O, flush SQLite WAL, and verify worker actually stopped before reporting safe."""
        with self._lock:
            self._quiesce_requested = True
            self._pause_event.set()
            if self.is_running():
                self._status.state = "pausing"
                self._status.stage_label = "DAS 안전 분리 준비 중 (파일 핸들 정리)..."
                self._emit_status()
                thread = self._worker_thread
            else:
                thread = None

        if thread is not None:
            thread.join(timeout=wait_timeout)

        # Also wait for any in-flight targeted post-backup indexing to drain before reporting safe_to_eject
        deadline = time.monotonic() + wait_timeout
        with self._lock:
            while self._targeted_active > 0:
                rem = deadline - time.monotonic()
                if rem <= 0:
                    break
                self._targeted_done.wait(timeout=rem)
            targeted_still_active = self._targeted_active > 0

        still_alive = (thread is not None and thread.is_alive()) or targeted_still_active

        # Flush SQLite WAL and verify busy == 0
        wal_info: dict[str, Any]
        try:
            wal_info = self.db.wal_checkpoint()
        except Exception as exc:
            wal_info = {"ok": False, "busy": 1, "error": str(exc)}

        quiesced = (not still_alive) and bool(wal_info.get("ok"))

        with self._lock:
            if quiesced:
                self._status.state = "safe_to_eject"
                self._status.stage_label = "DAS를 안전하게 분리할 수 있습니다"
                self._status.message = "모든 디스크 작업과 DB 체크포인트가 안전하게 정리되었습니다."
            else:
                self._status.state = "pausing" if still_alive else "paused"
                self._status.stage_label = "안전 분리 보류 — 진행 중인 작업 종료 대기 필요"
                self._status.message = (
                    "인덱서 작업이 아직 진행 중이거나 DB 체크포인트가 보류되었습니다. "
                    "잠시 후 다시 시도해 주세요."
                )
            self._emit_status()
            return {
                **self._status.to_dict(),
                "quiesced": quiesced,
                "still_running": still_alive,
                "wal_checkpoint": wal_info,
            }

    def cancel(self) -> dict[str, Any]:
        with self._lock:
            self._cancel_event.set()
            self._pause_event.set()
            if self.is_running():
                self._status.state = "pausing"
                self._status.stage_label = "작업 취소 중..."
                self._emit_status()
            else:
                self._status.state = "idle"
                self._status.stage_label = "대기 중"
                self._emit_status()
            return self._status.to_dict()

    def _run_job(self, storage_id: int | None, job_type: str, retry_failed: bool) -> None:
        settings = self.db.get_runtime_settings()
        with self.db.read() as conn:
            if storage_id is not None:
                rows = conn.execute(
                    "SELECT * FROM storages WHERE id = ?", (storage_id,)
                ).fetchall()
            else:
                rows = conn.execute("SELECT * FROM storages ORDER BY id ASC").fetchall()
            storages = [dict(r) for r in rows]

        if not storages:
            with self._lock:
                self._status.state = "idle"
                self._status.stage_label = "등록된 DAS 경로가 없습니다"
                self._emit_status()
            return

        now = utcnow_iso()
        with self.db.write() as conn:
            cur = conn.execute(
                """
                INSERT INTO index_jobs (job_type, storage_id, status, stage_label, started_at, updated_at)
                VALUES (?, ?, 'running', '시작 중', ?, ?)
                """,
                (job_type, storage_id, now, now),
            )
            job_id = int(cur.lastrowid)

        start_ts = time.monotonic()
        with self._lock:
            self._status = IndexerStatus(
                state="running",
                job_id=job_id,
                job_type=job_type,
                storage_id=storage_id,
                storage_name=storages[0]["name"] if len(storages) == 1 else f"전체 ({len(storages)}개)",
                stage_label="스토리지 확인 중...",
                total=0,
                processed=0,
                failed=0,
                percent=0.0,
                total_library_items=self._status.total_library_items,
                total_failed_items=self._status.total_failed_items,
                last_completed_at=self._status.last_completed_at,
            )
            self._emit_status()

        final_state = "completed"
        final_message: str | None = None

        try:
            # 1) Discovery phase across all target online storages (unless resume with pending items only)
            online_storages: list[dict[str, Any]] = []
            for st in storages:
                if self._pause_event.is_set():
                    final_state = "paused"
                    break
                is_online, resolved_root, mount_path = resolve_storage_mount(st)
                if not is_online:
                    with self.db.write() as conn:
                        conn.execute(
                            "UPDATE storages SET status = 'offline', updated_at = ? WHERE id = ?",
                            (utcnow_iso(), st["id"]),
                        )
                    continue
                st["root_abs_path"] = resolved_root
                st["last_mount_path"] = mount_path
                st["status"] = "online"
                with self.db.write() as conn:
                    conn.execute(
                        """
                        UPDATE storages
                        SET status = 'online', root_abs_path = ?, last_mount_path = ?,
                            last_seen_at = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        (resolved_root, mount_path, utcnow_iso(), utcnow_iso(), st["id"]),
                    )
                online_storages.append(st)

            if not online_storages and final_state != "paused":
                final_state = "paused_disconnected"
                final_message = "연결된 DAS 스토리지가 없습니다. DAS를 연결하면 자동으로 이어집니다."
            elif final_state != "paused":
                if retry_failed:
                    with self.db.write() as conn:
                        if storage_id is not None:
                            conn.execute(
                                """
                                UPDATE media_items
                                SET index_stage = 'discovered', index_error = NULL
                                WHERE storage_id = ? AND index_error IS NOT NULL AND is_missing = 0
                                """,
                                (storage_id,),
                            )
                        else:
                            conn.execute(
                                """
                                UPDATE media_items
                                SET index_stage = 'discovered', index_error = NULL
                                WHERE index_error IS NOT NULL AND is_missing = 0
                                """
                            )

                for st in online_storages:
                    if self._pause_event.is_set():
                        final_state = "paused"
                        break
                    with self._lock:
                        self._status.storage_id = st["id"]
                        self._status.storage_name = st["name"]
                        self._status.stage_label = f"파일 탐색 중 ({st['name']})"
                        self._emit_status()
                    ok = self._discover_storage(st, settings)
                    if not ok:
                        final_state = "paused_disconnected" if not os.path.isdir(st["root_abs_path"]) else "paused"
                        break

            # 2) Processing phase (resumable batched checkpoint loop, newest first)
            if final_state == "completed":
                storage_map = {st["id"]: st for st in online_storages}
                storage_ids = list(storage_map.keys())
                placeholders = ",".join("?" for _ in storage_ids)

                with self.db.read() as conn:
                    total_pending = int(
                        conn.execute(
                            f"""
                            SELECT COUNT(*) FROM media_items
                            WHERE storage_id IN ({placeholders})
                              AND is_missing = 0
                              AND index_stage != 'geocoded'
                            """,
                            storage_ids,
                        ).fetchone()[0]
                    )

                with self._lock:
                    self._status.total = total_pending
                    self._status.processed = 0
                    self._status.failed = 0
                    self._status.percent = 100.0 if total_pending == 0 else 0.0
                    self._status.stage_label = (
                        "변경사항 없음 (최신 상태)" if total_pending == 0 else "메타데이터·썸네일 생성 중"
                    )
                    self._emit_status()

                processed_total = 0
                failed_total = 0
                batch_size = max(10, min(200, int(settings.indexer_batch_size)))
                workers = 2 if settings.low_power_mode else max(1, min(8, int(settings.indexer_workers)))

                while total_pending > 0:
                    if self._pause_event.is_set():
                        final_state = "cancelled" if self._cancel_event.is_set() else "paused"
                        break

                    with self.db.read() as conn:
                        batch_rows = [
                            dict(r)
                            for r in conn.execute(
                                f"""
                                SELECT * FROM media_items
                                WHERE storage_id IN ({placeholders})
                                  AND is_missing = 0
                                  AND index_stage != 'geocoded'
                                ORDER BY mtime_ns DESC, id DESC
                                LIMIT ?
                                """,
                                (*storage_ids, batch_size),
                            ).fetchall()
                        ]

                    if not batch_rows:
                        break

                    # C3: Verify each storage in this batch is still genuinely mounted (Volume UUID check!)
                    disconnected = False
                    checked_sids: set[int] = set()
                    for r in batch_rows:
                        sid = r["storage_id"]
                        if sid in checked_sids:
                            continue
                        checked_sids.add(sid)
                        st = storage_map[sid]
                        still_on, _, _ = resolve_storage_mount(st)
                        if not still_on:
                            disconnected = True
                            break
                    if disconnected:
                        final_state = "paused_disconnected"
                        final_message = "인덱싱 중 DAS 연결이 끊어지거나 볼륨이 변경되어 안전하게 일시정지되었습니다."
                        break

                    b_ok, b_fail = self._process_batch(
                        batch_rows, storage_map, settings, workers
                    )
                    processed_total += b_ok + b_fail
                    failed_total += b_fail

                    elapsed = max(0.05, time.monotonic() - start_ts)
                    rate = processed_total / elapsed
                    remaining = max(0, total_pending - processed_total)
                    eta = remaining / rate if rate > 0.01 else None
                    pct = min(99.9, round((processed_total / max(1, total_pending)) * 100.0, 1))

                    with self._lock:
                        self._status.processed = processed_total
                        self._status.failed = failed_total
                        self._status.percent = pct
                        self._status.items_per_sec = round(rate, 2)
                        self._status.eta_seconds = round(eta, 1) if eta is not None else None
                        self._status.current_file = batch_rows[-1]["filename"]
                        self._refresh_library_totals()
                        self._emit_status()

                    with self.db.write() as conn:
                        conn.execute(
                            """
                            UPDATE index_jobs
                            SET total_discovered = ?, processed_count = ?, failed_count = ?,
                                stage_label = ?, updated_at = ?
                            WHERE id = ?
                            """,
                            (
                                total_pending,
                                processed_total,
                                failed_total,
                                self._status.stage_label,
                                utcnow_iso(),
                                job_id,
                            ),
                        )

            # 3) Post-processing: RAW+JPG pairing + Time-proximity GPS interpolation + Auto-backup
            if final_state == "completed" and online_storages:
                with self._lock:
                    self._status.stage_label = "RAW+JPG 페어링 및 GPS 시간 보간 중..."
                    self._emit_status()

                for st in online_storages:
                    if self._pause_event.is_set():
                        final_state = "paused"
                        break
                    self._update_raw_jpg_pairs(st["id"])
                    if settings.gps_time_interpolation_enabled:
                        self._interpolate_gps_by_time(
                            st["id"], settings.gps_time_interpolation_hours
                        )
                    run_folder_location_inference(
                        self.db,
                        storage_id=st["id"],
                        match_storage_name=(self.workspace_id == "owner"),
                    )
                    with self.db.write() as conn:
                        conn.execute(
                            "UPDATE storages SET last_synced_at = ?, updated_at = ? WHERE id = ?",
                            (utcnow_iso(), utcnow_iso(), st["id"]),
                        )

                # Automated rotating online SQLite backup to DAS (owner workspace only: never overwrite owner backups!)
                if (
                    self.workspace_id == "owner"
                    and final_state == "completed"
                    and settings.auto_backup_to_das
                ):
                    with self._lock:
                        self._status.stage_label = "DAS 코어 DB 스냅샷 백업 중..."
                        self._emit_status()
                    for st in online_storages:
                        self.run_das_backup_for_storage(st, settings.backup_keep_count)

        except Exception as exc:
            final_state = "error"
            final_message = str(exc)

        finished_ts = utcnow_iso()
        if self._quiesce_requested and final_state in ("paused", "cancelled"):
            final_state = "safe_to_eject"

        with self.db.write() as conn:
            conn.execute(
                """
                UPDATE index_jobs
                SET status = ?, error_message = ?, updated_at = ?, finished_at = ?
                WHERE id = ?
                """,
                (
                    final_state,
                    final_message,
                    finished_ts,
                    finished_ts if final_state in ("completed", "cancelled", "error") else None,
                    job_id,
                ),
            )

        with self._lock:
            self._status.state = final_state
            self._status.message = final_message
            self._status.current_file = None
            self._status.eta_seconds = None
            if final_state == "completed":
                self._status.percent = 100.0
                self._status.stage_label = "인덱싱 완료"
                self._status.last_completed_at = finished_ts
            elif final_state == "paused":
                self._status.stage_label = f"일시정지됨 ({self._status.percent:.1f}%)"
            elif final_state == "paused_disconnected":
                self._status.stage_label = f"DAS 연결 대기 중 ({self._status.percent:.1f}%)"
            elif final_state == "safe_to_eject":
                self._status.stage_label = "DAS를 안전하게 분리할 수 있습니다"
            elif final_state == "cancelled":
                self._status.stage_label = "취소됨"
            elif final_state == "error":
                self._status.stage_label = f"오류 발생: {final_message}"
            self._refresh_library_totals()
            self._emit_status()

    def _discover_storage(self, st: dict[str, Any], settings: RuntimeSettings) -> bool:
        root = Path(st["root_abs_path"])
        if not root.is_dir():
            return False
        if self.workspace_id == "owner" and path_or_ancestor_has_personal_vault_marker(root):
            logger.error("Refusing to index owner storage inside protected personal vault: %s", root)
            return False

        try:
            custom_excludes = json.loads(st.get("exclude_patterns_json") or "[]")
        except Exception:
            custom_excludes = []
        exclude_patterns = list(settings.global_exclude_patterns) + list(custom_excludes)

        excluded_prefixes: set[str] = set()
        if self.workspace_id == "owner" and self.excluded_paths_provider is not None:
            try:
                excluded_prefixes = set(self.excluded_paths_provider(st) or ())
            except Exception as exc:
                # Fail-closed: never walk owner storage if protected personal-vault exclusions cannot be read
                logger.error("Failed to load excluded personal vault paths (fail-closed): %s", exc)
                return False

        # Snapshot existing DB items for this storage
        scan_started_at = utcnow_iso()
        with self.db.read() as conn:
            existing_rows = conn.execute(
                """
                SELECT id, rel_path, file_size, mtime_ns, fast_hash, index_stage, is_missing
                FROM media_items WHERE storage_id = ?
                """,
                (st["id"],),
            ).fetchall()

        existing_by_rel = {r["rel_path"]: dict(r) for r in existing_rows}
        missing_by_size: dict[int, list[dict[str, Any]]] = {}
        seen_rels: set[str] = set()
        new_candidates: list[tuple[str, str, str, str, str, str, int, int]] = []
        restored_missing_ids: list[int] = []  # was missing, returned unchanged
        content_changed_ids: list[tuple[int, int, int]] = []  # (size, mtime_ns, id)
        meta_only_changed_ids: list[tuple[int, int, int]] = []  # (size, mtime_ns, id) — same fast_hash

        walk_errors = 0
        stat_errors = 0

        def _on_walk_error(_exc: OSError) -> None:
            nonlocal walk_errors
            walk_errors += 1

        for dirpath, dirnames, filenames in os.walk(root, onerror=_on_walk_error):
            if self._pause_event.is_set():
                return False
            if not root.is_dir():
                return False

            rel_dir_path = os.path.relpath(dirpath, root)
            if rel_dir_path == ".":
                rel_dir_path = ""

            # Filter excluded subdirectories in-place (including personal vault marker & protected prefixes)
            kept_dirs: list[str] = []
            for d in dirnames:
                sub_rel = f"{rel_dir_path}/{d}".lstrip("/")
                if matches_exclude(d, sub_rel, exclude_patterns):
                    continue
                if self.workspace_id == "owner":
                    if is_path_under_excluded_prefixes(sub_rel, excluded_prefixes):
                        continue
                    if dir_has_personal_vault_marker(Path(dirpath) / d):
                        continue
                kept_dirs.append(d)
            dirnames[:] = kept_dirs

            for fn in filenames:
                rel_path = f"{rel_dir_path}/{fn}".lstrip("/")
                if matches_exclude(fn, rel_path, exclude_patterns):
                    continue
                ext = Path(fn).suffix.lower()
                media_type = classify_media_type(ext)
                if not media_type:
                    continue

                full_path = Path(dirpath) / fn
                try:
                    stat_res = full_path.stat()
                except OSError:
                    stat_errors += 1
                    continue
                if stat_res.st_size <= 0:
                    continue

                seen_rels.add(rel_path)
                prev = existing_by_rel.get(rel_path)
                if prev is not None:
                    same_meta = (
                        prev["file_size"] == stat_res.st_size
                        and prev["mtime_ns"] == stat_res.st_mtime_ns
                    )
                    if prev["is_missing"] and same_meta:
                        restored_missing_ids.append(prev["id"])
                    elif not same_meta:
                        # Verify actual content change before destructive AI/identity invalidation:
                        # timestamp-only edits (touch, backup restore, Finder metadata) share the same fast_hash.
                        prev_fh = prev.get("fast_hash")
                        content_actually_changed = True
                        if prev_fh:
                            try:
                                cur_fh = compute_fast_hash(full_path, stat_res.st_size)
                                if cur_fh == prev_fh:
                                    content_actually_changed = False
                            except OSError:
                                content_actually_changed = False
                        elif prev["file_size"] == stat_res.st_size:
                            # Same size without prior fast_hash (e.g. legacy/synthetic row): preserve identities
                            content_actually_changed = False
                        if content_actually_changed:
                            content_changed_ids.append((stat_res.st_size, stat_res.st_mtime_ns, prev["id"]))
                        else:
                            meta_only_changed_ids.append((stat_res.st_size, stat_res.st_mtime_ns, prev["id"]))
                else:
                    stem = Path(fn).stem
                    new_candidates.append(
                        (
                            rel_path,
                            rel_dir_path,
                            fn,
                            stem,
                            ext,
                            media_type,
                            stat_res.st_size,
                            stat_res.st_mtime_ns,
                        )
                    )

        # Verify storage volume is STILL genuinely mounted (UUID verified) before marking anything missing
        still_online, _, _ = resolve_storage_mount(st)
        if not still_online:
            return False

        # Build missing candidates list (existing DB paths no longer found on disk)
        active_existing_count = sum(1 for r in existing_by_rel.values() if not r["is_missing"])
        newly_missing_ids: list[int] = []
        for rel, row in existing_by_rel.items():
            if rel not in seen_rels:
                if not row["is_missing"]:
                    newly_missing_ids.append(row["id"])
                if row.get("fast_hash"):
                    missing_by_size.setdefault(row["file_size"], []).append(row)

        # Try automatic move/rename reconnection using fast_hash before inserting new rows!
        reconnected_updates: list[tuple[str, str, str, str, int, str, int]] = []
        truly_new: list[tuple[str, str, str, str, str, str, int, int, str | None]] = []
        reconnected_ids: set[int] = set()

        # Sort newest first so discovery inserts recent photos first
        new_candidates.sort(key=lambda x: x[7], reverse=True)

        now = utcnow_iso()
        for item in new_candidates:
            if self._pause_event.is_set():
                return False
            rel_path, rel_dir, fn, stem, ext, mtype, fsize, mtime_ns = item
            matched_old: dict[str, Any] | None = None
            computed_fh: str | None = None
            possible_old = missing_by_size.get(fsize)
            if possible_old:
                try:
                    computed_fh = compute_fast_hash(root / rel_path, fsize)
                    for cand in possible_old:
                        if cand["id"] not in reconnected_ids and cand.get("fast_hash") == computed_fh:
                            matched_old = cand
                            break
                except OSError:
                    pass

            if matched_old is not None:
                reconnected_ids.add(matched_old["id"])
                reconnected_updates.append(
                    (rel_path, rel_dir, fn, stem, mtime_ns, now, matched_old["id"])
                )
            else:
                truly_new.append((*item, computed_fh))

        # H1 Guard: ONLY finalize `is_missing = 1` if walk had ZERO I/O errors and didn't suffer catastrophic empty-mount wipe
        final_missing_ids = [mid for mid in newly_missing_ids if mid not in reconnected_ids]
        skip_missing_mark = False
        if walk_errors > 0 or stat_errors > 0:
            skip_missing_mark = True
        elif (
            active_existing_count >= 50
            and len(seen_rels) == 0
            and len(final_missing_ids) >= int(active_existing_count * 0.6)
        ):
            skip_missing_mark = True

        # H4: Unlink stale cached previews for content-changed files (only inside managed cache dirs)
        if content_changed_ids:
            p_base, _ = get_storage_preview_cache_dir(
                st,
                self.bootstrap.local_preview_dir,
                settings.default_preview_location,
                strict_das_readonly=settings.strict_das_readonly,
            )
            if is_managed_cache_dir(p_base):
                for _, _, mid in content_changed_ids:
                    stale_preview = p_base / f"{mid // 1000:04d}" / f"{mid}_1920.webp"
                    try:
                        if stale_preview.exists():
                            stale_preview.unlink()
                    except OSError:
                        pass

        caps = probe_volume_publish_capabilities(root)
        with self.db.write() as conn:
            if final_missing_ids and not skip_missing_mark:
                for mid in final_missing_ids:
                    cur = conn.execute(
                        "UPDATE media_items SET is_missing = 1, updated_at = ? WHERE id = ? AND updated_at <= ?",
                        (now, mid, scan_started_at),
                    )
                    if cur.rowcount > 0:
                        record_presence_event(
                            conn,
                            media_id=mid,
                            storage_id=st["id"],
                            event_type="missing",
                        )
            if restored_missing_ids:
                conn.executemany(
                    "UPDATE media_items SET is_missing = 0, full_sha256 = NULL, updated_at = ? WHERE id = ?",
                    [(now, mid) for mid in restored_missing_ids],
                )
                for mid in restored_missing_ids:
                    record_presence_event(
                        conn,
                        media_id=mid,
                        storage_id=st["id"],
                        event_type="indexed",
                    )
            if reconnected_updates:
                conn.executemany(
                    """
                    UPDATE media_items
                    SET rel_path = ?, dir_path = ?, filename = ?, stem = ?,
                        mtime_ns = ?, full_sha256 = NULL, is_missing = 0, updated_at = ?
                    WHERE id = ?
                    """,
                    reconnected_updates,
                )
                for upd in reconnected_updates:
                    estimate = conn.execute("""SELECT id,rel_path,captured_at,date_source FROM media_items
                                               WHERE id=?""", (upd[6],)).fetchone()
                    self.db.correct_folder_date(conn, estimate, now, moved=True,
                                                enabled=settings.date_fallback_filename)
                    self.db.refresh_fts_for_media(conn, upd[6])
                    record_presence_event(
                        conn,
                        media_id=upd[6],
                        storage_id=st["id"],
                        event_type="indexed",
                    )
            if meta_only_changed_ids:
                conn.executemany(
                    """
                    UPDATE media_items
                    SET file_size = ?, mtime_ns = ?, is_missing = 0, updated_at = ?
                    WHERE id = ?
                    """,
                    [(sz, mt, now, mid) for sz, mt, mid in meta_only_changed_ids],
                )
            if content_changed_ids:
                conn.executemany(
                    """
                    UPDATE media_items
                    SET file_size = ?, mtime_ns = ?, fast_hash = NULL, full_sha256 = NULL,
                        preview_rel_path = NULL, preview_location = NULL,
                        is_missing = 0, index_stage = 'discovered', index_error = NULL, updated_at = ?
                    WHERE id = ?
                    """,
                    [(sz, mt, now, mid) for sz, mt, mid in content_changed_ids],
                )
                # Invalidate stale AI results, pet states, identities & AI tags for replaced files
                conn.executemany(
                    """
                    UPDATE ai_media_state
                    SET face_stage = 'pending', scene_stage = 'pending',
                        scene_embedding_blob = NULL, updated_at = ?
                    WHERE media_id = ?
                    """,
                    [(now, mid) for _, _, mid in content_changed_ids],
                )
                conn.executemany(
                    "DELETE FROM ai_pet_media_state WHERE media_id = ?",
                    [(mid,) for _, _, mid in content_changed_ids],
                )
                affected_cover_pids: set[int] = set()
                for _, _, mid in content_changed_ids:
                    for pr in conn.execute(
                        "SELECT DISTINCT person_id FROM face_detections WHERE media_id = ? AND person_id IS NOT NULL",
                        (mid,),
                    ).fetchall():
                        affected_cover_pids.add(int(pr["person_id"]))
                    for cr in conn.execute(
                        "SELECT id FROM people WHERE cover_face_id IN (SELECT id FROM face_detections WHERE media_id = ?)",
                        (mid,),
                    ).fetchall():
                        affected_cover_pids.add(int(cr["id"]))
                conn.executemany(
                    "DELETE FROM face_detections WHERE media_id = ?",
                    [(mid,) for _, _, mid in content_changed_ids],
                )
                conn.executemany(
                    "DELETE FROM media_tags WHERE media_id = ? AND source IN ('ai_feature', 'person')",
                    [(mid,) for _, _, mid in content_changed_ids],
                )
                if affected_cover_pids:
                    from .face_history import _repair_person_cover

                    for cpid in affected_cover_pids:
                        _repair_person_cover(conn, cpid)
                for sz, _, mid in content_changed_ids:
                    self.db.refresh_fts_for_media(conn, mid)
                    record_presence_event(
                        conn,
                        media_id=mid,
                        storage_id=st["id"],
                        event_type="indexed",
                        file_size=sz,
                    )
            if truly_new:
                for rel, rdir, fn, stem, ext, mtype, fsize, mt, fh in truly_new:
                    cur = conn.execute(
                        """
                        INSERT OR IGNORE INTO media_items (
                            storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                            file_size, fast_hash, mtime_ns, is_missing, index_stage,
                            created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'discovered', ?, ?)
                        """,
                        (
                            st["id"],
                            rel,
                            rdir,
                            fn,
                            stem,
                            ext,
                            mtype,
                            fsize,
                            fh,
                            mt,
                            now,
                            now,
                        ),
                    )
                    if cur.rowcount > 0 and cur.lastrowid:
                        record_presence_event(
                            conn,
                            media_id=int(cur.lastrowid),
                            storage_id=st["id"],
                            event_type="indexed",
                            file_size=fsize,
                        )
            update_storage_inventory_state(
                conn,
                storage_id=st["id"],
                complete=(walk_errors == 0 and stat_errors == 0 and not skip_missing_mark),
                error_count=walk_errors + stat_errors,
                volume_identity=st.get("volume_uuid") or None,
                supports_rename_excl=caps.supports_rename_excl if caps.publish_mode != "unsupported" else None,
            )

        return True

    def _process_batch(
        self,
        batch_rows: list[dict[str, Any]],
        storage_map: dict[int, dict[str, Any]],
        settings: RuntimeSettings,
        workers: int,
    ) -> tuple[int, int]:
        # Batch exiftool call for all non-video files in this batch
        exif_targets: list[str] = []
        abs_paths: dict[int, Path] = {}
        for row in batch_rows:
            st = storage_map[row["storage_id"]]
            p = Path(st["root_abs_path"]) / row["rel_path"]
            abs_paths[row["id"]] = p
            if row["media_type"] != "video" and p.exists():
                exif_targets.append(str(p))

        exif_map = extract_metadata_batch_exiftool(exif_targets)
        geocoder = get_geocoder()

        def _work_one(row: dict[str, Any]) -> dict[str, Any]:
            mid = row["id"]
            st = storage_map[row["storage_id"]]
            src_path = abs_paths[mid]
            if not src_path.exists():
                return {"id": mid, "missing": True}
            try:
                fast_hash = row.get("fast_hash") or compute_fast_hash(
                    src_path, row["file_size"]
                )
                exif_dict = exif_map.get(str(src_path))
                meta = build_extracted_metadata(
                    file_path=src_path,
                    rel_path=row["rel_path"],
                    media_type=row["media_type"],
                    mtime_ns=row["mtime_ns"],
                    exif_dict=exif_dict,
                    date_fallback_filename=settings.date_fallback_filename,
                )

                # Generate ~400px WebP grid thumbnail
                thumb_base, thumb_loc = get_storage_thumb_dir(
                    st,
                    self.bootstrap.local_thumb_dir,
                    settings.default_thumb_location,
                    strict_das_readonly=settings.strict_das_readonly,
                )
                mark_managed_cache_dir(thumb_base)
                bucket = f"{mid // 1000:04d}"
                thumb_rel = f"{bucket}/{mid}.webp"
                thumb_dest = thumb_base / thumb_rel
                tw, th = generate_webp_image(
                    src_path=src_path,
                    dest_path=thumb_dest,
                    media_type=row["media_type"],
                    max_edge=400,
                    quality=80,
                )
                if not meta.width or not meta.height:
                    meta.width = meta.width or tw
                    meta.height = meta.height or th

                place = None
                if meta.gps_lat is not None and meta.gps_lon is not None:
                    place = geocoder.lookup(meta.gps_lat, meta.gps_lon)

                return {
                    "id": mid,
                    "ok": True,
                    "fast_hash": fast_hash,
                    "meta": meta,
                    "thumb_rel": thumb_rel,
                    "thumb_loc": thumb_loc,
                    "place": place,
                    "ext": row["ext"],
                    "media_type": row["media_type"],
                    "dir_path": row.get("dir_path") or "",
                    "root_abs_path": st["root_abs_path"],
                }
            except Exception as exc:
                return {"id": mid, "ok": False, "error": str(exc)[:500]}

        with ThreadPoolExecutor(max_workers=workers) as pool:
            results = list(pool.map(_work_one, batch_rows))

        ok_count = 0
        fail_count = 0
        now = utcnow_iso()

        with self.db.write() as conn:
            for res in results:
                mid = res["id"]
                row_sid = next((int(r["storage_id"]) for r in batch_rows if r["id"] == mid), 0)
                if res.get("missing"):
                    conn.execute(
                        "UPDATE media_items SET is_missing = 1, updated_at = ? WHERE id = ?",
                        (now, mid),
                    )
                    if row_sid:
                        record_presence_event(conn, media_id=mid, storage_id=row_sid, event_type="missing")
                    continue
                if not res.get("ok"):
                    fail_count += 1
                    conn.execute(
                        """
                        UPDATE media_items
                        SET index_stage = 'geocoded', index_error = ?,
                            retry_count = retry_count + 1, updated_at = ?
                        WHERE id = ?
                        """,
                        (res.get("error", "Unknown error"), now, mid),
                    )
                    continue

                ok_count += 1
                meta = res["meta"]
                place = res["place"]
                # Check after acquiring the write lock, in case the user edited
                # this item while its source metadata was being extracted.
                manual = conn.execute("""SELECT captured_at,capture_year,capture_month,capture_day
                    FROM media_items WHERE id=? AND date_source='manual'""", (mid,)).fetchone()
                if manual:
                    meta.date_source = "manual"
                    meta.captured_at, meta.capture_year, meta.capture_month, meta.capture_day = manual
                conn.execute(
                    """
                    UPDATE media_items SET
                        fast_hash = ?,
                        captured_at = ?, date_source = ?,
                        capture_year = ?, capture_month = ?, capture_day = ?,
                        camera_make = ?, camera_model = ?, lens_model = ?,
                        focal_length = ?, aperture = ?, shutter_speed = ?, iso = ?,
                        width = ?, height = ?, orientation = ?,
                        duration_sec = ?, video_codec = ?,
                        gps_lat = ?, gps_lon = ?, gps_source = ?,
                        place_country = ?, place_admin1 = ?, place_admin2 = ?,
                        place_locality = ?, place_display = ?, place_aliases_en = ?,
                        thumb_rel_path = ?, thumb_location = ?,
                        index_stage = 'geocoded', index_error = NULL, updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        res["fast_hash"],
                        meta.captured_at,
                        meta.date_source,
                        meta.capture_year,
                        meta.capture_month,
                        meta.capture_day,
                        meta.camera_make,
                        meta.camera_model,
                        meta.lens_model,
                        meta.focal_length,
                        meta.aperture,
                        meta.shutter_speed,
                        meta.iso,
                        meta.width,
                        meta.height,
                        meta.orientation,
                        meta.duration_sec,
                        meta.video_codec,
                        meta.gps_lat,
                        meta.gps_lon,
                        meta.gps_source,
                        place.country if place else None,
                        place.admin1 if place else None,
                        place.admin2 if place else None,
                        place.locality if place else None,
                        place.display if place else None,
                        place.aliases_en if place else None,
                        res["thumb_rel"],
                        res["thumb_loc"],
                        now,
                        mid,
                    ),
                )

                # Refresh auto tags for this media item
                conn.execute(
                    "DELETE FROM media_tags WHERE media_id = ? AND source = 'auto'",
                    (mid,),
                )
                self.db.attach_date_tags(conn, mid, meta.capture_year, meta.capture_month)
                if meta.camera_model:
                    self.db.attach_tag(conn, mid, meta.camera_model, "camera", "auto")
                if meta.lens_model:
                    self.db.attach_tag(conn, mid, meta.lens_model, "lens", "auto")

                ext_tag = res["ext"].lstrip(".").upper()
                self.db.attach_tag(conn, mid, ext_tag, "format", "auto")
                if res["media_type"] == "raw":
                    self.db.attach_tag(conn, mid, "RAW", "format", "auto")
                elif res["media_type"] == "video":
                    self.db.attach_tag(conn, mid, "동영상", "format", "auto")

                if place:
                    if place.country:
                        c_id = self.db.attach_tag(conn, mid, place.country, "place", "auto")
                        if place.admin1:
                            a1_id = self.db.attach_tag(
                                conn, mid, place.admin1, "place", "auto", parent_id=c_id
                            )
                            if place.admin2:
                                self.db.attach_tag(
                                    conn, mid, place.admin2, "place", "auto", parent_id=a1_id
                                )

                # Refresh folder-name inherited tags for this media item
                conn.execute(
                    "DELETE FROM media_tags WHERE media_id = ? AND source = 'folder_rule'",
                    (mid,),
                )
                for folder_tag in match_folder_tag_rules(
                    res.get("dir_path"),
                    res.get("root_abs_path"),
                    settings.folder_tag_rules,
                ):
                    self.db.attach_tag(conn, mid, folder_tag, "folder", "folder_rule")

                self.db.refresh_fts_for_media(conn, mid)
                if row_sid:
                    sha_row = conn.execute(
                        "SELECT file_size, full_sha256 FROM media_items WHERE id = ?",
                        (mid,),
                    ).fetchone()
                    record_presence_event(
                        conn,
                        media_id=mid,
                        storage_id=row_sid,
                        event_type="indexed",
                        file_size=int(sha_row["file_size"]) if sha_row and sha_row["file_size"] is not None else None,
                        full_sha256=sha_row["full_sha256"] if sha_row else None,
                    )

        return ok_count, fail_count

    def _update_raw_jpg_pairs_for_keys(
        self, storage_id: int, keys: set[tuple[str, str]]
    ) -> None:
        """Recompute RAW+JPG pairs strictly for affected (dir_path, stem_lower) groups.

        Queries once per unique dir_path and groups in Python using str.lower() so Unicode
        case-folding matches _update_raw_jpg_pairs() identically and uses idx_media_pair_lookup.
        """
        if not keys:
            return
        by_dir: dict[str, set[str]] = {}
        for dpath, stem_low in keys:
            by_dir.setdefault(dpath, set()).add(stem_low)

        with self.db.write() as conn:
            updates: list[tuple[str | None, int]] = []
            for dpath, target_stems in by_dir.items():
                rows = conn.execute(
                    """
                    SELECT id, dir_path, stem, media_type, pair_group_id
                    FROM media_items
                    WHERE storage_id = ? AND dir_path = ?
                      AND is_missing = 0 AND media_type IN ('raw', 'photo')
                    """,
                    (storage_id, dpath),
                ).fetchall()
                groups: dict[str, list[dict[str, Any]]] = {}
                for r in rows:
                    s_low = str(r["stem"]).lower()
                    if s_low in target_stems:
                        groups.setdefault(s_low, []).append(dict(r))
                for stem_low, items in groups.items():
                    types = {it["media_type"] for it in items}
                    target_gid = (
                        f"{storage_id}:{dpath}:{stem_low}"
                        if ("raw" in types and "photo" in types)
                        else None
                    )
                    for it in items:
                        if it.get("pair_group_id") != target_gid:
                            updates.append((target_gid, int(it["id"])))

            if updates:
                conn.executemany(
                    "UPDATE media_items SET pair_group_id = ? WHERE id = ?", updates
                )
                for _, mid in updates:
                    record_presence_event(
                        conn, media_id=mid, storage_id=storage_id, event_type="group_changed"
                    )

    def index_media_ids(
        self,
        storage_id: int,
        media_ids: list[int],
        *,
        coord: Any = None,
    ) -> dict[str, Any]:
        """Targeted post-backup indexing for a bounded set of newly published media IDs.

        Invariants enforced:
        - NEVER promotes storage_inventory_state.inventory_complete.
        - NEVER runs os.walk, never triggers start_scan, and never marks unvisited files missing.
        - Serialized with full scans and request_safe_eject via _targeted_active under self._lock.
        - Re-verifies online mount, volume UUID, and quiescing state before touching disk.
        - Re-evaluates RAW+JPG pairs for affected (storage_id, dir_path, stem) keys.
        """
        unique_ids = sorted({int(mid) for mid in media_ids if int(mid) > 0})
        if not unique_ids:
            return {"ran": True, "processed": 0, "ok": 0, "failed": 0}

        with self._lock:
            if (
                self._quiesce_requested
                or self._pause_event.is_set()
                or (self._worker_thread is not None and self._worker_thread.is_alive())
                or self._targeted_active > 0
            ):
                return {"ran": False, "reason": "indexer_busy", "processed": 0, "ok": 0, "failed": 0}
            self._targeted_active += 1

        try:
            with self.db.read() as conn:
                st_row = conn.execute("SELECT * FROM storages WHERE id = ?", (storage_id,)).fetchone()
            if not st_row:
                return {"ran": False, "reason": "storage_not_found", "processed": 0, "ok": 0, "failed": 0}

            st = dict(st_row)
            is_online, resolved_root, _mount_path = resolve_storage_mount(st)
            root_path = Path(resolved_root).expanduser().resolve()
            vol_key = canonical_volume_key(st.get("volume_uuid"), root_path)
            if coord is not None and coord.is_quiescing(
                storage_id, vol_key, workspace_id=self.workspace_id
            ):
                return {"ran": False, "reason": "storage_quiescing", "processed": 0, "ok": 0, "failed": 0}

            if not is_online or st.get("status") != "online" or not root_path.is_dir():
                return {"ran": False, "reason": "storage_offline", "processed": 0, "ok": 0, "failed": 0}

            st["root_abs_path"] = str(root_path)
            settings = self.db.get_runtime_settings()
            placeholders = ",".join("?" for _ in unique_ids)

            def _execute() -> dict[str, Any]:
                with self.db.read() as conn:
                    rows = [
                        dict(r)
                        for r in conn.execute(
                            f"""
                            SELECT * FROM media_items
                            WHERE storage_id = ? AND id IN ({placeholders})
                              AND is_missing = 0 AND index_stage != 'geocoded'
                            ORDER BY id ASC
                            """,
                            (storage_id, *unique_ids),
                        ).fetchall()
                    ]
                if not rows:
                    return {"ran": True, "processed": 0, "ok": 0, "failed": 0}

                workers = 2 if settings.low_power_mode else max(1, min(4, int(settings.indexer_workers)))
                ok_count, fail_count = self._process_batch(
                    rows,
                    {storage_id: st},
                    settings,
                    workers=workers,
                )
                affected_keys: set[tuple[str, str]] = {
                    (str(r["dir_path"]), str(r["stem"]).lower())
                    for r in rows
                    if r.get("media_type") in ("raw", "photo")
                }
                if affected_keys:
                    self._update_raw_jpg_pairs_for_keys(storage_id, affected_keys)
                return {
                    "ran": True,
                    "processed": len(rows),
                    "ok": ok_count,
                    "failed": fail_count,
                }

            if coord is not None:
                try:
                    with coord.track_operation(
                        storage_id,
                        kind="targeted_index",
                        volume_uuid=vol_key,
                        workspace_id=self.workspace_id,
                    ) as cancel_ev:
                        if cancel_ev.is_set():
                            return {"ran": False, "reason": "storage_quiescing", "processed": 0, "ok": 0, "failed": 0}
                        return _execute()
                except StorageQuiescingError:
                    return {"ran": False, "reason": "storage_quiescing", "processed": 0, "ok": 0, "failed": 0}
            return _execute()
        finally:
            with self._lock:
                self._targeted_active = max(0, self._targeted_active - 1)
                if self._targeted_active == 0:
                    self._targeted_done.notify_all()

    def _update_raw_jpg_pairs(self, storage_id: int) -> None:
        """Detect and link RAW+JPG pairs sharing the same folder and filename stem."""
        with self.db.write() as conn:
            rows = conn.execute(
                """
                SELECT id, dir_path, stem, media_type, pair_group_id
                FROM media_items
                WHERE storage_id = ? AND is_missing = 0 AND media_type IN ('raw', 'photo')
                """,
                (storage_id,),
            ).fetchall()

            groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
            for r in rows:
                key = (r["dir_path"], r["stem"].lower())
                groups.setdefault(key, []).append(dict(r))

            updates: list[tuple[str | None, int]] = []
            for (dpath, stem_low), items in groups.items():
                types = {it["media_type"] for it in items}
                target_gid = f"{storage_id}:{dpath}:{stem_low}" if ("raw" in types and "photo" in types) else None
                for it in items:
                    if it.get("pair_group_id") != target_gid:
                        updates.append((target_gid, it["id"]))

            if updates:
                conn.executemany(
                    "UPDATE media_items SET pair_group_id = ? WHERE id = ?", updates
                )
                for _, mid in updates:
                    record_presence_event(
                        conn, media_id=mid, storage_id=storage_id, event_type="group_changed"
                    )

    def _interpolate_gps_by_time(self, storage_id: int, max_hours: float) -> None:
        """Infer approximate GPS for GPS-less photos/RAWs using nearby GPS-tagged items captured within ±max_hours."""
        max_sec = max(60.0, float(max_hours) * 3600.0)
        with self.db.read() as conn:
            gps_rows = conn.execute(
                """
                SELECT captured_at, gps_lat, gps_lon
                FROM media_items
                WHERE is_missing = 0 AND gps_lat IS NOT NULL AND gps_lon IS NOT NULL
                  AND gps_source = 'exif' AND captured_at IS NOT NULL
                """
            ).fetchall()
            target_rows = conn.execute(
                """
                SELECT id, captured_at
                FROM media_items
                WHERE storage_id = ? AND is_missing = 0
                  AND gps_lat IS NULL AND captured_at IS NOT NULL
                  AND date_source = 'exif'
                """,
                (storage_id,),
            ).fetchall()

        if not gps_rows or not target_rows:
            return

        anchors: list[tuple[float, float, float]] = []
        for r in gps_rows:
            try:
                ts = datetime.fromisoformat(r["captured_at"]).timestamp()
                anchors.append((ts, float(r["gps_lat"]), float(r["gps_lon"])))
            except Exception:
                continue
        if not anchors:
            return
        anchors.sort(key=lambda x: x[0])
        anchor_ts = [a[0] for a in anchors]

        geocoder = get_geocoder()
        updates: list[tuple[Any, ...]] = []
        for r in target_rows:
            try:
                ts = datetime.fromisoformat(r["captured_at"]).timestamp()
            except Exception:
                continue
            idx = bisect.bisect_left(anchor_ts, ts)
            best: tuple[float, float, float] | None = None
            best_diff = max_sec + 1.0
            for cand_idx in (idx - 1, idx):
                if 0 <= cand_idx < len(anchors):
                    diff = abs(anchors[cand_idx][0] - ts)
                    if diff < best_diff:
                        best_diff = diff
                        best = anchors[cand_idx]
            if best is not None and best_diff <= max_sec:
                lat, lon = best[1], best[2]
                conf = round(max(0.55, 1.0 - (best_diff / max_sec) * 0.4), 2)
                place = geocoder.lookup(lat, lon)
                updates.append((r["id"], lat, lon, conf, place))

        if not updates:
            return

        now = utcnow_iso()
        with self.db.write() as conn:
            for mid, lat, lon, conf, place in updates:
                conn.execute(
                    """
                    UPDATE media_items SET
                        gps_lat = ?, gps_lon = ?, gps_source = 'inferred_time',
                        gps_confidence = ?,
                        place_country = ?, place_admin1 = ?, place_admin2 = ?,
                        place_locality = ?, place_display = ?, place_aliases_en = ?,
                        updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        lat,
                        lon,
                        conf,
                        place.country if place else None,
                        place.admin1 if place else None,
                        place.admin2 if place else None,
                        place.locality if place else None,
                        place.display if place else None,
                        place.aliases_en if place else None,
                        now,
                        mid,
                    ),
                )
                if place:
                    if place.country:
                        c_id = self.db.attach_tag(
                            conn, mid, place.country, "place", "inferred_time", conf
                        )
                        if place.admin1:
                            a1_id = self.db.attach_tag(
                                conn,
                                mid,
                                place.admin1,
                                "place",
                                "inferred_time",
                                conf,
                                parent_id=c_id,
                            )
                            if place.admin2:
                                self.db.attach_tag(
                                    conn,
                                    mid,
                                    place.admin2,
                                    "place",
                                    "inferred_time",
                                    conf,
                                    parent_id=a1_id,
                                )
                self.db.refresh_fts_for_media(conn, mid)

    def run_das_backup_for_storage(
        self, st: dict[str, Any], keep_count: int = 5
    ) -> str | None:
        if self.workspace_id != "owner":
            return None
        settings = self.db.get_runtime_settings()
        backup_dir = get_storage_backup_dir(
            st, strict_das_readonly=settings.strict_das_readonly
        )
        if backup_dir is None:
            return None
        try:
            stamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
            dest = backup_dir / f"dasfolio_{stamp}.db"
            self.db.backup_to(dest)
            # Rotate old backups
            backups = sorted(backup_dir.glob("dasfolio_*.db"), reverse=True)
            for old in backups[max(1, keep_count) :]:
                try:
                    old.unlink()
                except OSError:
                    pass
            with self.db.write() as conn:
                conn.execute(
                    "UPDATE storages SET last_backup_at = ?, updated_at = ? WHERE id = ?",
                    (utcnow_iso(), utcnow_iso(), st["id"]),
                )
            return str(dest)
        except Exception:
            return None
