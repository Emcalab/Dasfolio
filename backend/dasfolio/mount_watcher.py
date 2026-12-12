"""Lightweight macOS Volume UUID mount watcher that auto-updates DAS storages on connect."""

from __future__ import annotations

import threading
import time
from typing import Any

from .db import Database, utcnow_iso
from .indexer import EventBroadcaster, ResumableIndexer
from .volumes import list_mounted_volumes, resolve_storage_mount


class DasMountWatcher:
    """Polls registered storage roots every few seconds and triggers auto-sync on DAS reconnect."""

    def __init__(
        self,
        db: Database,
        indexer: ResumableIndexer,
        broadcaster: EventBroadcaster,
        interval_sec: float = 4.0,
    ) -> None:
        self.db = db
        self.indexer = indexer
        self.broadcaster = broadcaster
        self.interval_sec = interval_sec
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None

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
                event = {
                    "storage_id": st["id"],
                    "name": st["name"],
                    "status": new_status,
                    "root_abs_path": resolved_root,
                }
                transitions.append(event)
                self.broadcaster.publish("storage_status", event)

                # Newly connected DAS -> resume / auto-sync per settings
                if not was_online and is_online:
                    if settings.on_das_connect == "auto_sync" and st.get("auto_sync_enabled", 1):
                        if not self.indexer.is_running():
                            self.indexer.start_scan(
                                storage_id=st["id"], job_type="incremental"
                            )
                    elif settings.on_das_connect == "notify_only":
                        self.broadcaster.publish(
                            "das_connected_notice",
                            {
                                "storage_id": st["id"],
                                "name": st["name"],
                                "message": f"'{st['name']}' DAS가 연결되었습니다. 변경사항을 동기화할까요?",
                            },
                        )

        return transitions

    def _loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                self.check_once()
            except Exception:
                pass
            self._stop_event.wait(self.interval_sec)
