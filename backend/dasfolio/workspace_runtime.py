"""Per-role isolated personal workspace runtime manager (independent SQLite DB + local-only cache).

Every custom backup role (identified by immutable UUID `role_id`) gets:
- Its own SQLite database: `<app_support_dir>/workspaces/<role_id>/dasfolio.db`
- Its own local-only cache: `<app_support_dir>/workspaces/<role_id>/cache/{thumbs,previews,faces}`
  (NEVER writes to shared `<mount>/.dasfolio_cache/` or `<mount>/.dasfolio_backup/`)
- Its own `ResumableIndexer`, `MobileBackupService(root_target_mode=True)`, `ReIDQueue`, and
  `EventBroadcaster`, while sharing the process-wide `StorageOperationCoordinator` and AI models.
"""

from __future__ import annotations

import logging
import sqlite3
import threading
import time
from collections import OrderedDict
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from fastapi import HTTPException

from .ai_worker import ReIDQueue
from .config import BootstrapConfig, get_app_support_dir
from .db import Database, utcnow_iso
from .indexer import EventBroadcaster, ResumableIndexer
from .mobile_backup import MobileBackupService, update_storage_inventory_state
from .mobile_security import MobileSecurityStore, write_personal_vault_marker
from .storage_coord import StorageOperationCoordinator, canonical_volume_key
from .volumes import compute_root_rel_path, resolve_storage_mount

logger = logging.getLogger(__name__)


class _NullAIWorker:
    def is_running(self) -> bool:
        return False


class WorkspaceFaceAdmission:
    """Per-workspace admission gate matching AppState.face_admission."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._writers = 0
        self._changing = False

    def register(self):
        with self._lock:
            if self._changing:
                raise HTTPException(409, detail="카탈로그 변경 중입니다. 잠시 후 다시 시도해 주세요.")
            self._writers += 1
        try:
            yield
        finally:
            with self._lock:
                self._writers -= 1

    def change(self):
        with self._lock:
            if self._changing or self._writers:
                raise HTTPException(409, detail="인물 저장 또는 카탈로그 변경이 진행 중입니다.")
            self._changing = True
        try:
            yield
        finally:
            with self._lock:
                self._changing = False


class WorkspaceRuntime:
    """Self-contained runtime & facade for a single personal role catalog."""

    def __init__(
        self,
        *,
        workspace_id: str,
        workspace_dir: Path,
        storage_coord: StorageOperationCoordinator,
        shared_ai_worker: Any,
        device_name_lookup: Any = None,
    ) -> None:
        self.workspace_id = workspace_id
        self.workspace_dir = workspace_dir
        self.workspace_dir.mkdir(parents=True, exist_ok=True)

        db_path = self.workspace_dir / "dasfolio.db"
        cache_dir = self.workspace_dir / "cache"
        cache_dir.mkdir(parents=True, exist_ok=True)

        self.bootstrap = BootstrapConfig(
            db_path=str(db_path),
            local_thumb_dir=str(cache_dir / "thumbs"),
            local_preview_dir=str(cache_dir / "previews"),
        )
        Path(self.bootstrap.local_thumb_dir).mkdir(parents=True, exist_ok=True)
        (Path(self.bootstrap.local_thumb_dir) / "faces").mkdir(parents=True, exist_ok=True)
        Path(self.bootstrap.local_preview_dir).mkdir(parents=True, exist_ok=True)

        self.db = Database(db_path)
        # Enforce local-only cache & zero shared DAS backup inside personal DBs
        self.db.save_runtime_settings(
            {
                "default_thumb_location": "local",
                "default_preview_location": "local",
                "auto_backup_to_das": False,
            }
        )

        self.broadcaster = EventBroadcaster()
        self.storage_coord = storage_coord
        self.ai_worker = shared_ai_worker if shared_ai_worker is not None else _NullAIWorker()
        self.face_admission = WorkspaceFaceAdmission()

        self.indexer = ResumableIndexer(
            self.db,
            self.bootstrap,
            self.broadcaster,
            workspace_id=workspace_id,
        )
        self.mobile_backup = MobileBackupService(
            self.db,
            self.storage_coord,
            self.indexer,
            self.broadcaster,
            workspace_id=workspace_id,
            root_target_mode=True,
        )
        if device_name_lookup is not None:
            self.mobile_backup.set_device_name_lookup(device_name_lookup)

        self.reid_queue = ReIDQueue(
            self.broadcaster,
            get_analysis_thread=(
                (lambda: getattr(shared_ai_worker, "_thread", None))
                if shared_ai_worker is not None
                else None
            ),
        )

        self.owner_storage_id: int | None = None
        self.volume_key: str | None = None
        self.active_leases: int = 0
        self._started: bool = False
        self._closed: bool = False
        self._sync_lock = threading.Lock()

    def start(self) -> None:
        if self._started or self._closed:
            return
        self.db.start_background(self)
        self.mobile_backup.start()
        self._started = True

    def _mark_personal_storage_offline(self) -> None:
        now = utcnow_iso()
        with self.db.write() as conn:
            conn.execute(
                "UPDATE storages SET status = 'offline', updated_at = ? WHERE id = 1",
                (now,),
            )
        self.owner_storage_id = None
        self.volume_key = None

    def sync_personal_storage(self, owner_db: Database, role: dict[str, Any]) -> dict[str, Any] | None:
        """Upsert personal DB storage row id=1 so its root_abs_path points to <DAS>/<role.backup_target_subdir>."""
        with self._sync_lock:
            if not role.get("allow_backup") or not role.get("backup_storage_id") or not role.get("backup_target_subdir"):
                self._mark_personal_storage_offline()
                return None

            owner_sid = int(role["backup_storage_id"])
            with owner_db.read() as conn:
                st_row = conn.execute("SELECT * FROM storages WHERE id = ?", (owner_sid,)).fetchone()
            if not st_row:
                self._mark_personal_storage_offline()
                return None

            st = dict(st_row)
            is_online, resolved_owner_root, mount_path = resolve_storage_mount(st)
            owner_root = Path(resolved_owner_root).expanduser()
            target_abs = owner_root / str(role["backup_target_subdir"])

            status = "online" if (is_online and st.get("status") == "online" and owner_root.is_dir()) else "offline"
            if status == "online":
                try:
                    write_personal_vault_marker(target_abs, role["id"], role.get("name", ""))
                except ValueError as exc:
                    self._mark_personal_storage_offline()
                    raise HTTPException(
                        409,
                        f"개인 보관함 마커 검증에 실패하여 마운트를 차단했습니다: {exc}",
                    ) from exc
                except OSError as exc:
                    self._mark_personal_storage_offline()
                    logger.warning("Failed to access personal vault directory for role %s: %s", role["id"], exc)
                    return None

            vol_uuid = (st.get("volume_uuid") or role.get("backup_volume_uuid") or "").strip() or None
            effective_mount = mount_path or st.get("last_mount_path") or str(owner_root)
            rel_from_mount = (
                compute_root_rel_path(str(target_abs), effective_mount)
                if effective_mount
                else ""
            )

            now = utcnow_iso()
            with self.db.write() as conn:
                existing = conn.execute("SELECT id FROM storages WHERE id = 1").fetchone()
                if existing:
                    conn.execute(
                        """
                        UPDATE storages
                        SET name = 'Personal Backup',
                            root_abs_path = ?,
                            root_rel_path = ?,
                            last_mount_path = ?,
                            volume_uuid = ?,
                            status = ?,
                            auto_sync_enabled = 0,
                            last_seen_at = CASE WHEN ? = 'online' THEN ? ELSE last_seen_at END,
                            updated_at = ?
                        WHERE id = 1
                        """,
                        (
                            str(target_abs),
                            rel_from_mount,
                            effective_mount,
                            vol_uuid,
                            status,
                            status,
                            now,
                            now,
                        ),
                    )
                else:
                    conn.execute(
                        """
                        INSERT INTO storages (
                            id, name, root_abs_path, root_rel_path, last_mount_path,
                            volume_uuid, status, auto_sync_enabled, last_seen_at, created_at, updated_at
                        ) VALUES (1, 'Personal Backup', ?, ?, ?, ?, ?, 0, ?, ?, ?)
                        """,
                        (
                            str(target_abs),
                            rel_from_mount,
                            effective_mount,
                            vol_uuid,
                            status,
                            now if status == "online" else None,
                            now,
                            now,
                        ),
                    )
                row = dict(conn.execute("SELECT * FROM storages WHERE id = 1").fetchone())
                inv_row = conn.execute(
                    "SELECT inventory_complete FROM storage_inventory_state WHERE storage_id = 1"
                ).fetchone()
                if inv_row is None and status == "online":
                    # For a freshly initialized personal vault with no existing non-dot entries,
                    # mark inventory_complete=1 immediately so first backup is never blocked by verification_pending.
                    has_existing_entries = False
                    if target_abs.is_dir():
                        try:
                            for entry in target_abs.iterdir():
                                if not entry.name.startswith("."):
                                    has_existing_entries = True
                                    break
                        except OSError:
                            has_existing_entries = True
                    update_storage_inventory_state(
                        conn,
                        storage_id=1,
                        complete=not has_existing_entries,
                        error_count=0,
                        volume_identity=vol_uuid,
                    )

            self.owner_storage_id = owner_sid
            self.volume_key = canonical_volume_key(
                vol_uuid, target_abs if target_abs.exists() else (owner_root if owner_root.exists() else None)
            )
            return row

    def quiesce_for_eject(self, timeout: float = 8.0) -> bool:
        """Stop I/O, drain active ops on this personal workspace, and checkpoint WAL."""
        self.indexer.request_safe_eject(wait_timeout=min(4.0, timeout))
        drained = self.storage_coord.quiesce_and_wait(
            storage_id=1,
            timeout=max(0.5, timeout),
            workspace_id=self.workspace_id,
            volume_uuid=self.volume_key,
            reason="personal_workspace_eject",
        )
        try:
            self.db.checkpoint_wal_truncate(timeout_ms=500, skip_if_busy=True)
        except Exception:
            pass
        return drained

    def stop(self, timeout: float = 6.0) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self.mobile_backup.stop()
        except Exception:
            pass
        try:
            self.reid_queue.stop(timeout=min(2.0, timeout))
        except Exception:
            pass
        try:
            self.indexer.request_safe_eject(wait_timeout=min(2.5, timeout))
        except Exception:
            pass
        try:
            self.db.stop_background(timeout=min(2.0, timeout))
        except Exception:
            pass
        try:
            self.db.checkpoint_wal_truncate(timeout_ms=500, skip_if_busy=True)
        except Exception:
            pass
        self._started = False


class WorkspaceManager:
    """Manages bounded LRU pool of personal WorkspaceRuntime instances with drain/eject gates."""

    def __init__(
        self,
        *,
        owner_db_getter: Any,
        mobile_security: MobileSecurityStore,
        storage_coord: StorageOperationCoordinator,
        shared_ai_worker: Any,
        support_dir: Path | str | None = None,
        max_loaded: int = 8,
    ) -> None:
        self._owner_db_getter = owner_db_getter
        self._mobile_security = mobile_security
        self._storage_coord = storage_coord
        self._shared_ai_worker = shared_ai_worker
        base_dir = Path(support_dir).expanduser().resolve() if support_dir else get_app_support_dir()
        self._workspaces_root = base_dir / "workspaces"
        self._workspaces_root.mkdir(parents=True, exist_ok=True)
        self._max_loaded = max(2, int(max_loaded))

        self._lock = threading.RLock()
        self._runtimes: OrderedDict[str, WorkspaceRuntime] = OrderedDict()
        self._accepting_requests: bool = True

    def _get_or_create_unlocked(self, role_id: str) -> WorkspaceRuntime:
        if not self._accepting_requests:
            raise HTTPException(503, "서버 종료 또는 저장소 안전 분리 중이라 개인 보관함에 접근할 수 없습니다.")
        clean_id = (role_id or "").strip()
        if not clean_id or "/" in clean_id or "\\" in clean_id or ".." in clean_id:
            raise HTTPException(400, "유효하지 않은 개인 워크스페이스 ID입니다.")

        role = self._mobile_security.get_custom_role(clean_id)
        if not role:
            raise HTTPException(404, "개인 권한 워크스페이스를 찾을 수 없습니다.")

        rt = self._runtimes.get(clean_id)
        if rt is not None and not rt._closed:
            self._runtimes.move_to_end(clean_id)
            rt.sync_personal_storage(self._owner_db_getter(), role)
            return rt

        # Evict oldest idle workspace if at capacity
        while len(self._runtimes) >= self._max_loaded:
            evict_id: str | None = None
            for cand_id, cand_rt in self._runtimes.items():
                if cand_rt.active_leases <= 0 and not cand_rt.indexer.is_running():
                    evict_id = cand_id
                    break
            if evict_id is None:
                break
            evicted = self._runtimes.pop(evict_id)
            try:
                evicted.stop(timeout=2.0)
            except Exception:
                pass

        rt = WorkspaceRuntime(
            workspace_id=clean_id,
            workspace_dir=self._workspaces_root / clean_id,
            storage_coord=self._storage_coord,
            shared_ai_worker=self._shared_ai_worker,
            device_name_lookup=self._mobile_security.get_device_name,
        )
        rt.sync_personal_storage(self._owner_db_getter(), role)
        rt.start()
        self._runtimes[clean_id] = rt
        return rt

    def get_workspace(self, role_id: str) -> WorkspaceRuntime:
        with self._lock:
            return self._get_or_create_unlocked(role_id)

    @contextmanager
    def lease(self, role_id: str) -> Iterator[WorkspaceRuntime]:
        """Acquire an active lease on a personal workspace so LRU eviction cannot close it mid-request."""
        with self._lock:
            rt = self._get_or_create_unlocked(role_id)
            rt.active_leases += 1
        try:
            yield rt
        finally:
            with self._lock:
                rt.active_leases = max(0, rt.active_leases - 1)

    def get_loaded_workspaces(self) -> list[WorkspaceRuntime]:
        with self._lock:
            return [rt for rt in self._runtimes.values() if not rt._closed]

    def peek_workspace_backup_stats(
        self, role_id: str, device_id: str | None = None
    ) -> dict[str, Any]:
        """Read committed backup counts for a personal workspace in one SQLite snapshot without creating DB files."""
        empty = {
            "device_uploaded_count": 0,
            "folder_uploaded_count": 0,
            "device_last_backup_at": None,
            "folder_last_backup_at": None,
            "stats_unavailable": False,
        }
        unavailable = {
            "device_uploaded_count": 0,
            "folder_uploaded_count": 0,
            "device_last_backup_at": None,
            "folder_last_backup_at": None,
            "stats_unavailable": True,
        }
        clean_id = (role_id or "").strip()
        if not clean_id or "/" in clean_id or "\\" in clean_id or ".." in clean_id:
            return unavailable

        def _query(conn: sqlite3.Connection) -> dict[str, Any]:
            if device_id:
                row = conn.execute(
                    """
                    SELECT
                        COUNT(*) AS folder_cnt,
                        MAX(updated_at) AS folder_last_at,
                        COALESCE(SUM(CASE WHEN device_id = ? THEN 1 ELSE 0 END), 0) AS dev_cnt,
                        MAX(CASE WHEN device_id = ? THEN updated_at ELSE NULL END) AS dev_last_at
                    FROM backup_uploads
                    WHERE phase = 'committed'
                    """,
                    (device_id, device_id),
                ).fetchone()
                folder_cnt = int(row["folder_cnt"]) if row and row["folder_cnt"] is not None else 0
                dev_cnt = int(row["dev_cnt"]) if row and row["dev_cnt"] is not None else 0
                return {
                    "device_uploaded_count": dev_cnt,
                    "folder_uploaded_count": folder_cnt,
                    "device_last_backup_at": row["dev_last_at"] if row else None,
                    "folder_last_backup_at": row["folder_last_at"] if row else None,
                    "stats_unavailable": False,
                }
            row = conn.execute(
                """
                SELECT COUNT(*) AS folder_cnt, MAX(updated_at) AS folder_last_at
                FROM backup_uploads
                WHERE phase = 'committed'
                """
            ).fetchone()
            folder_cnt = int(row["folder_cnt"]) if row and row["folder_cnt"] is not None else 0
            last_at = row["folder_last_at"] if row else None
            return {
                "device_uploaded_count": folder_cnt,
                "folder_uploaded_count": folder_cnt,
                "device_last_backup_at": last_at,
                "folder_last_backup_at": last_at,
                "stats_unavailable": False,
            }

        rt: WorkspaceRuntime | None = None
        with self._lock:
            cand = self._runtimes.get(clean_id)
            if cand is not None and not cand._closed:
                cand.active_leases += 1
                rt = cand
        if rt is not None:
            try:
                with rt.db.read() as conn:
                    return _query(conn)
            except Exception as exc:
                logger.warning("Failed reading loaded personal workspace %s backup stats: %s", clean_id, exc)
                return unavailable
            finally:
                with self._lock:
                    rt.active_leases = max(0, rt.active_leases - 1)

        db_path = self._workspaces_root / clean_id / "dasfolio.db"
        if not db_path.is_file():
            return empty
        conn: sqlite3.Connection | None = None
        try:
            conn = sqlite3.connect(f"{db_path.as_uri()}?mode=ro", uri=True, timeout=1.0)
            conn.row_factory = sqlite3.Row
            return _query(conn)
        except Exception as exc:
            logger.warning("Failed reading on-disk personal workspace %s backup stats: %s", clean_id, exc)
            return unavailable
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    def evict_workspace(self, role_id: str) -> None:
        """Stop and remove a workspace from the pool (e.g. on role delete or target folder change)."""
        with self._lock:
            rt = self._runtimes.pop((role_id or "").strip(), None)
        if rt is not None:
            rt.stop(timeout=4.0)

    def sync_all_for_mount_change(self) -> None:
        """Re-sync personal storage mount status & recover interrupted uploads on DAS reconnect."""
        owner_db = self._owner_db_getter()
        for rt in self.get_loaded_workspaces():
            role = self._mobile_security.get_custom_role(rt.workspace_id)
            if not role:
                continue
            row = rt.sync_personal_storage(owner_db, role)
            if row and row.get("status") == "online":
                self._storage_coord.resume(
                    storage_id=1,
                    workspace_id=rt.workspace_id,
                    volume_uuid=rt.volume_key,
                )
                try:
                    rt.mobile_backup.recover_storage(1)
                except Exception:
                    pass

    def quiesce_for_eject(
        self,
        *,
        volume_key: str | None = None,
        owner_storage_id: int | None = None,
        timeout: float = 10.0,
    ) -> bool:
        """Quiesce all loaded personal workspaces bound to the given volume or owner storage."""
        deadline = time.monotonic() + max(0.5, timeout)
        all_ok = True
        for rt in self.get_loaded_workspaces():
            matches = (
                (volume_key is None and owner_storage_id is None)
                or (owner_storage_id is not None and rt.owner_storage_id == owner_storage_id)
                or (volume_key is not None and rt.volume_key == volume_key)
            )
            if not matches:
                continue
            rem = max(0.5, deadline - time.monotonic())
            if not rt.quiesce_for_eject(timeout=rem):
                all_ok = False
        return all_ok

    def stop_all(self, timeout: float = 10.0) -> None:
        """Reject new workspace requests and cleanly shut down all loaded personal workspaces."""
        with self._lock:
            self._accepting_requests = False
            runtimes = list(self._runtimes.values())
            self._runtimes.clear()

        deadline = time.monotonic() + max(0.5, timeout)
        for rt in runtimes:
            rem = max(0.5, deadline - time.monotonic())
            rt.stop(timeout=rem)

    def resume_all(self) -> None:
        """Re-open workspace manager after an aborted shutdown."""
        with self._lock:
            self._accepting_requests = True
            for rt in self._runtimes.values():
                if not rt._closed:
                    rt.start()
