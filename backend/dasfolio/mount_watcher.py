"""Lightweight macOS Volume UUID mount watcher that auto-updates DAS storages on connect."""

from __future__ import annotations

import threading
import time
from typing import Any

from .db import Database, utcnow_iso
from .indexer import EventBroadcaster, ResumableIndexer
from .mobile_backup import record_presence_event, update_storage_inventory_state
from .volumes import list_mounted_volumes, resolve_storage_mount


class DasMountWatcher:
    """Polls registered storage roots every few seconds and triggers auto-sync on DAS reconnect."""

    def __init__(
        self,
        db: Database,
        indexer: ResumableIndexer,
        broadcaster: EventBroadcaster,
        interval_sec: float = 4.0,
        storage_coord: Any | None = None,
        mobile_backup: Any | None = None,
        workspace_manager: Any | None = None,
    ) -> None:
        self.db = db
        self.indexer = indexer
        self.broadcaster = broadcaster
        self.interval_sec = interval_sec
        self.storage_coord = storage_coord
        self.mobile_backup = mobile_backup
        self.workspace_manager = workspace_manager
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._incomplete_sync_cooldown: dict[int, float] = {}

    def update_db(self, db: Database) -> None:
        self.db = db

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(
            target=self._loop, name="dasfolio-mount-watcher", daemon=True
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        if self._thread is not None:
            self._thread.join(timeout=3.0)

    def check_once(self) -> list[dict[str, Any]]:
        """Check mount states of all registered storages and react to online/offline transitions."""
        with self.db.read() as conn:
            storages = [dict(r) for r in conn.execute("SELECT * FROM storages").fetchall()]
        if not storages:
            return []

        mounted = list_mounted_volumes()
        settings = self.db.get_runtime_settings()
        transitions: list[dict[str, Any]] = []
        now = utcnow_iso()

        newly_reconnected_auto: list[int] = []

        for st in storages:
            was_online = st["status"] == "online"
            is_online, resolved_root, mount_path = resolve_storage_mount(st, mounted)
            new_status = "online" if is_online else "offline"

            if (
                new_status != st["status"]
                or resolved_root != st["root_abs_path"]
                or mount_path != st["last_mount_path"]
            ):
                with self.db.write() as conn:
                    conn.execute(
                        """
                        UPDATE storages
                        SET status = ?, root_abs_path = ?, last_mount_path = ?,
                            last_seen_at = CASE WHEN ? = 'online' THEN ? ELSE last_seen_at END,
                            updated_at = ?
                        WHERE id = ?
                        """,
                        (
                            new_status,
                            resolved_root,
                            mount_path,
                            new_status,
                            now,
                            now,
                            st["id"],
                        ),
                    )
                    if not was_online and is_online:
                        update_storage_inventory_state(
                            conn,
                            storage_id=st["id"],
                            complete=False,
                            error_count=0,
                            volume_identity=st.get("volume_uuid") or None,
                        )
                    record_presence_event(
                        conn,
                        media_id=0,
                        storage_id=st["id"],
                        event_type="storage_state",
                    )
                event = {
                    "storage_id": st["id"],
                    "name": st["name"],
                    "status": new_status,
                    "root_abs_path": resolved_root,
                }
                transitions.append(event)
                self.broadcaster.publish("storage_status", event)

                # Newly connected DAS -> resume quiesced ops, recover interrupted publishes, auto-sync per settings
                if not was_online and is_online:
                    if self.storage_coord is not None:
                        self.storage_coord.resume(
                            storage_id=st["id"],
                            volume_uuid=st.get("volume_uuid") or None,
                        )
                    if self.mobile_backup is not None:
                        try:
                            self.mobile_backup.recover_storage(st["id"])
                        except Exception:
                            pass
                    if self.workspace_manager is not None:
                        try:
                            self.workspace_manager.sync_all_for_mount_change()
                        except Exception:
                            pass
                    if settings.on_das_connect == "auto_sync" and st.get("auto_sync_enabled", 1):
                        newly_reconnected_auto.append(int(st["id"]))
                        self._incomplete_sync_cooldown.pop(int(st["id"]), None)
                    elif settings.on_das_connect == "notify_only":
                        self.broadcaster.publish(
                            "das_connected_notice",
                            {
                                "storage_id": st["id"],
                                "name": st["name"],
                                "message": f"'{st['name']}' DAS가 연결되었습니다. 변경사항을 동기화할까요?",
                            },
                        )

        # Drain auto-sync for newly reconnected AND any remaining online storages with inventory_complete = 0.
        # Prevents multi-storage volumes (e.g. 9 folders on one HDD) from leaving storages 2..N stuck at
        # inventory_complete=0 when storage 1 occupies the indexer during the initial reconnect tick.
        if settings.on_das_connect == "auto_sync" and not self.indexer.is_running():
            now_mono = time.monotonic()
            candidate_ids: list[int] = list(newly_reconnected_auto)
            try:
                with self.db.read() as conn:
                    rows = conn.execute(
                        """
                        SELECT s.id
                        FROM storages s
                        JOIN storage_inventory_state inv ON inv.storage_id = s.id
                        WHERE s.status = 'online'
                          AND COALESCE(s.auto_sync_enabled, 1) = 1
                          AND inv.inventory_complete = 0
                        ORDER BY s.id ASC
                        """
                    ).fetchall()
                for r in rows:
                    sid = int(r["id"])
                    if sid not in candidate_ids:
                        candidate_ids.append(sid)
            except Exception:
                pass

            for sid in candidate_ids:
                last_try = self._incomplete_sync_cooldown.get(sid)
                if last_try is not None and (now_mono - last_try) < 120.0:
                    continue
                if self.storage_coord is not None and self.storage_coord.is_quiescing(sid):
                    continue
                self._incomplete_sync_cooldown[sid] = now_mono
                self.indexer.start_scan(storage_id=sid, job_type="incremental")
                break

        return transitions

    def _loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                self.check_once()
            except Exception:
                pass
            self._stop_event.wait(self.interval_sec)
