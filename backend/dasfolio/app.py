"""FastAPI application: REST API, SSE status stream, HTTP Range media server, Finder bridge, and SPA hosting."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import mimetypes
import os
import re
import secrets
import shutil
import subprocess
import threading
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote

from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from . import __version__
from .ai_face import (
    build_representative_face_proposals,
    deduplicate_same_name_people,
    cross_species_name_conflict_detail,
    find_existing_person_any_species,
    find_existing_person_id,
    get_face_engine,
    normalize_person_name,
    run_high_precision_reid,
)
from .ai_geo import get_geo_engine
from .ai_pet import (
    close_pet_vision_worker,
    get_pet_embedding_engine,
    get_pet_runtime_info,
)
from .ai_models import (
    AIModelLifecycleManager,
    build_model_comparison,
    get_model_cache_path,
    get_model_cache_paths,
    get_model_spec,
    inspect_local_model,
    serialize_catalog,
)
from .ai_scene import get_scene_engine, semantic_search_db
from .ai_worker import ResumableAIWorker
from .face_directory import CANDIDATE_LIMIT
from .audit import run_integrity_audit
from .config import (
    BootstrapConfig,
    load_bootstrap_config,
    match_folder_tag_rules,
    save_bootstrap_config,
)
from .similar import timeline_key
from .db import Database, utcnow_iso
from .folder_geo import run_folder_location_inference
from .indexer import EventBroadcaster, ResumableIndexer
from .media_utils import (
    compute_dir_size_bytes,
    evict_lru_cache,
    find_binary,
    generate_webp_image,
)
from .mobile_backup import MobileBackupService, record_presence_event
from .mobile_security import ALL_SCOPES, PRESET_SCOPES, MobileSecurityStore
from .public_share import PublicShareError, PublicShareManager
from .mount_watcher import DasMountWatcher
from .album_rules import (
    BEST_SHOT_SCORE_SQL,
    _build_media_filter_sql,
    add_rules,
    match_sql,
    select_dashboard_featured_rows,
    update_rule,
)
from .storage_coord import StorageOperationCoordinator, StorageQuiescingError, canonical_volume_key, parse_http_range
from .workspace_runtime import WorkspaceManager
from .volumes import (
    compute_root_rel_path,
    eject_external_volume,
    get_storage_backup_dir,
    get_storage_preview_cache_dir,
    get_storage_thumb_dir,
    get_volume_info_for_path,
    is_external_volume_mount,
    is_managed_cache_dir,
    is_path_within_root,
    list_mounted_volumes,
    mark_managed_cache_dir,
    resolve_storage_mount,
    validate_custom_cache_dir,
)

logger = logging.getLogger(__name__)


class FaceAdmission:
    """Keep a registration and its enqueue on the same catalog across both APIs."""

    def __init__(self):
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


class AppState:
    """Mutable container holding active DB, bootstrap config, indexer, and mount watcher."""

    def __init__(self) -> None:
        self.face_admission = FaceAdmission()
        self.bootstrap: BootstrapConfig = load_bootstrap_config()
        self.db: Database = Database(self.bootstrap.db_path)
        self.broadcaster: EventBroadcaster = EventBroadcaster()
        self.mobile_security: MobileSecurityStore = MobileSecurityStore()
        self.indexer: ResumableIndexer = ResumableIndexer(
            self.db,
            self.bootstrap,
            self.broadcaster,
            workspace_id="owner",
            excluded_paths_provider=self.get_excluded_owner_paths_for_storage,
        )
        self.ai_worker: ResumableAIWorker = ResumableAIWorker(
            self.db, self.bootstrap, self.broadcaster
        )
        self.model_lifecycle: AIModelLifecycleManager = AIModelLifecycleManager(
            emit_cb=lambda payload: self.broadcaster.publish("ai_readiness", payload)
        )
        self.ai_worker._model_lifecycle = self.model_lifecycle
        self.storage_coord: StorageOperationCoordinator = StorageOperationCoordinator()
        self.workspace_manager: WorkspaceManager = WorkspaceManager(
            owner_db_getter=lambda: self.db,
            mobile_security=self.mobile_security,
            storage_coord=self.storage_coord,
            shared_ai_worker=self.ai_worker,
        )
        self._sse_host_lock = threading.Lock()
        self._sse_queues_by_host: dict[str, list[tuple[asyncio.AbstractEventLoop, asyncio.Queue]]] = {}
        self.instance_id: str = os.environ.get("DASFOLIO_INSTANCE_ID", "").strip() or secrets.token_hex(8)
        self._instance_id_enforced: bool = bool(os.environ.get("DASFOLIO_INSTANCE_ID", "").strip())
        self._background_started: bool = False
        self._shutdown_watchdog_lock = threading.Lock()
        self._shutdown_watchdog: threading.Timer | None = None
        from .self_diagnostics import SelfDiagnosticMonitor
        self.diagnostics: SelfDiagnosticMonitor = SelfDiagnosticMonitor()
        self.public_share_csrf_token: str = secrets.token_urlsafe(32)
        self.public_share: PublicShareManager = PublicShareManager()
        self.mobile_backup: MobileBackupService = MobileBackupService(
            self.db, self.storage_coord, self.indexer, self.broadcaster
        )
        self.mobile_backup.set_device_name_lookup(self.mobile_security.get_device_name)
        self.mount_watcher: DasMountWatcher = DasMountWatcher(
            self.db,
            self.indexer,
            self.broadcaster,
            storage_coord=self.storage_coord,
            mobile_backup=self.mobile_backup,
            workspace_manager=self.workspace_manager,
        )

    def get_excluded_owner_paths_for_storage(self, st: dict[str, Any]) -> set[str]:
        return set(
            self.mobile_security.get_excluded_owner_paths(
                storage_id=int(st["id"]) if st.get("id") is not None else None,
                volume_uuid=st.get("volume_uuid") or None,
            )
        )

    def recover_from_aborted_shutdown(self) -> None:
        """Restore complete service lifecycle (storage, SSE broadcaster, DB workers, mobile backup, workspaces)."""
        self.cancel_shutdown_watchdog()
        self.broadcaster.reopen()
        self.storage_coord.resume()
        self.workspace_manager.resume_all()
        self.db.start_background(self)
        self.mobile_backup.start()
        self.diagnostics.clear_incidents(
            {"preview_quiesce_fallback", "video_quiesce_blocked", "background_worker_stopped"}
        )

    def schedule_shutdown_watchdog(self, delay_sec: float = 20.0) -> None:
        """Auto-resume storage, SSE, mobile backup & background workers if SIGTERM never arrived."""
        with self._shutdown_watchdog_lock:
            if self._shutdown_watchdog is not None:
                self._shutdown_watchdog.cancel()

            def _recover() -> None:
                logger.warning(
                    "prepare-shutdown watchdog fired after %.1fs without SIGTERM — restoring full service lifecycle",
                    delay_sec,
                )
                self.recover_from_aborted_shutdown()

            t = threading.Timer(delay_sec, _recover)
            t.daemon = True
            t.name = "shutdown-watchdog"
            self._shutdown_watchdog = t
            t.start()

    def cancel_shutdown_watchdog(self) -> None:
        with self._shutdown_watchdog_lock:
            if self._shutdown_watchdog is not None:
                self._shutdown_watchdog.cancel()
                self._shutdown_watchdog = None

    def switch_database(self, new_db_path: str, mode: Literal["create", "connect", "migrate"]) -> None:
        if not self.ai_worker.stop_and_wait(timeout=10.0):
            raise RuntimeError("AI 작업이 아직 종료되지 않았습니다. 잠시 후 다시 시도해 주세요.")
        idx_res = self.indexer.request_safe_eject(wait_timeout=10.0)
        if not idx_res.get("quiesced", False):
            raise RuntimeError("인덱서 작업이 아직 종료되지 않았습니다. 잠시 후 다시 시도해 주세요.")
        if not self.storage_coord.quiesce_and_wait(timeout=8.0, reason="db_switch"):
            self.storage_coord.resume()
            raise RuntimeError("모바일 미디어 스트림이 아직 종료되지 않았습니다. 잠시 후 다시 시도해 주세요.")
        if not self.db.stop_background():
            self.storage_coord.resume()
            raise RuntimeError("사진 묶음 작업이 종료 대기 중입니다.")
        self.mobile_backup.stop()
        try:
            target = Path(new_db_path).expanduser().resolve()
            target.parent.mkdir(parents=True, exist_ok=True)
            if mode == "migrate":
                self.db.backup_to(target)
            elif mode == "connect":
                if not target.exists():
                    raise FileNotFoundError(f"지정한 DB 파일이 존재하지 않습니다: {target}")
                Database.validate_backup_file(target)
            self.bootstrap.db_path = str(target)
            save_bootstrap_config(self.bootstrap)
            self.db = Database(self.bootstrap.db_path)
            self.indexer.update_dependencies(self.db, self.bootstrap)
            self.ai_worker.update_dependencies(self.db, self.bootstrap)
            self.mount_watcher.update_db(self.db)
            self.mobile_backup.update_db(self.db)
            self.mobile_security.bump_catalog_epoch()
        finally:
            self.storage_coord.resume()
            self.db.start_background(self)
            self.mobile_backup.start()


def _find_frontend_dist() -> Path | None:
    env_dir = os.environ.get("DASFOLIO_FRONTEND_DIST")
    if env_dir and Path(env_dir).is_dir():
        return Path(env_dir)
    # backend/dasfolio/app.py -> repo_root/frontend/dist
    repo_root = Path(__file__).resolve().parents[2]
    candidate = repo_root / "frontend" / "dist"
    if candidate.is_dir() and (candidate / "index.html").exists():
        return candidate
    return None


# Request schemas
class StorageCreateReq(BaseModel):
    name: str
    root_abs_path: str
    thumb_location: Literal["local", "das"] = "local"
    preview_cache_dir: str | None = None
    mobile_backup_base_rel_path: str | None = None
    exclude_patterns: list[str] = Field(default_factory=list)
    auto_sync_enabled: bool = True
    start_scan_now: bool = True


class StorageUpdateReq(BaseModel):
    name: str | None = None
    thumb_location: Literal["local", "das"] | None = None
    preview_cache_dir: str | None = None
    mobile_backup_base_rel_path: str | None = None
    exclude_patterns: list[str] | None = None
    auto_sync_enabled: bool | None = None


class DbPathSwitchReq(BaseModel):
    db_path: str
    mode: Literal["create", "connect", "migrate"] = "migrate"


class BootstrapUpdateReq(BaseModel):
    local_thumb_dir: str | None = None
    local_preview_dir: str | None = None
    host: str | None = None
    port: int | None = None
    auth_mode: Literal["none", "owner_token"] | None = None
    owner_password: str | None = Field(default=None, max_length=256)
    app_window_mode: Literal["browser", "webview"] | None = None
    auto_open_browser: bool | None = None
    mobile_enabled: bool | None = None
    mobile_port: int | None = None
    mobile_tailscale_origin: str | None = None


class OwnerLoginReq(BaseModel):
    password: str = Field(..., min_length=1, max_length=256)


class MobilePassphraseReq(BaseModel):
    passphrase: str
    hint: str = ""


class MobilePairingCreateReq(BaseModel):
    preset: Literal["owner", "friend_curate", "friend_readonly"] = "friend_readonly"
    role_id: str | None = None
    extra_scopes: list[str] = Field(default_factory=list)
    label: str = ""
    ttl_seconds: int = Field(default=120, ge=30, le=600)


class MobilePairingApproveReq(BaseModel):
    preset: Literal["owner", "friend_curate", "friend_readonly"] | None = None
    role_id: str | None = None
    extra_scopes: list[str] | None = None
    display_name: str | None = None


class MobileDeviceUpdateReq(BaseModel):
    preset: Literal["owner", "friend_curate", "friend_readonly"] | None = None
    role_id: str | None = None
    scopes: list[str] | None = None
    toggle_scope: Literal["original:read", "metadata:write"] | None = None
    toggle_enabled: bool | None = None


class MobileCustomRoleCreateReq(BaseModel):
    name: str
    base_preset: Literal["friend_curate", "friend_readonly"] = "friend_readonly"
    allow_backup: bool = True
    backup_storage_id: int | None = None
    backup_target_subdir: str | None = None


class MobileCustomRoleUpdateReq(BaseModel):
    name: str | None = None
    base_preset: Literal["friend_curate", "friend_readonly"] | None = None
    allow_backup: bool | None = None
    backup_storage_id: int | None = None
    backup_target_subdir: str | None = None


class IndexStartReq(BaseModel):
    storage_id: int | None = None
    job_type: str = "incremental"
    retry_failed: bool = False


class SafeEjectReq(BaseModel):
    eject_volumes: bool = False
    storage_id: int | None = None


class MediaUpdateReq(BaseModel):
    favorite: bool | None = None
    rating: int | None = Field(default=None, ge=0, le=5)
    pick_flag: Literal["none", "pick", "reject"] | None = None
    hidden: bool | None = None
    exclude_from_cover: bool | None = None


class RotateMediaReq(BaseModel):
    degrees: Literal[90, -90, 180, 270] = 90


class BatchMediaReq(BaseModel):
    media_ids: list[int]
    favorite: bool | None = None
    rating: int | None = Field(default=None, ge=0, le=5)
    pick_flag: Literal["none", "pick", "reject"] | None = None
    hidden: bool | None = None
    exclude_from_cover: bool | None = None
    add_tags: list[str] = Field(default_factory=list)
    remove_tag_ids: list[int] = Field(default_factory=list)
    add_album_id: int | None = None
    remove_album_id: int | None = None


class AlbumCreateReq(BaseModel):
    name: str
    description: str = ""
    media_ids: list[int] = Field(default_factory=list)
    category_ids: list[int] | None = Field(default=None, max_length=100)


class AlbumUpdateReq(BaseModel):
    name: str | None = None
    description: str | None = None
    cover_media_id: int | None = None
    clear_cover: bool = False
    category_ids: list[int] | None = Field(default=None, max_length=100)


class AlbumCategoryCreateReq(BaseModel):
    name: str
    color: str = "#0A84FF"


class AlbumCategoryUpdateReq(BaseModel):
    name: str | None = None
    color: str | None = None
    sort_order: int | None = None


class AlbumCategoryReorderReq(BaseModel):
    category_ids: list[int] = Field(..., min_length=1, max_length=200)


class AlbumBatchCategoriesReq(BaseModel):
    album_ids: list[int] = Field(..., min_length=1, max_length=500)
    category_ids: list[int] = Field(default_factory=list, max_length=100)
    mode: Literal["add", "remove", "replace"] = "add"


class AlbumItemsReq(BaseModel):
    media_ids: list[int]


class AlbumFolder(BaseModel):
    storage_id: int
    dir_path: str


class AlbumRuleUpdateReq(BaseModel):
    filter: dict[str, Any] | None = None
    recursive: bool | None = None


class AlbumSaveFromFilterReq(BaseModel):
    auto_add: bool = False
    recursive: bool = False
    folders: list[AlbumFolder] = Field(default_factory=list, max_length=100)
    mode: Literal["create", "append"] = "create"
    album_id: int | None = None
    name: str | None = None
    description: str = ""
    filter: dict[str, Any] = Field(default_factory=dict)
    media_ids: list[int] | None = None
    category_ids: list[int] | None = Field(default=None, max_length=100)


class SmartCategoryReq(BaseModel):
    name: str
    icon: str = "sparkles"
    filter: dict[str, Any] = Field(default_factory=dict)


class FinderRevealReq(BaseModel):
    media_id: int | None = None
    storage_id: int | None = None
    dir_path: str | None = None
    mode: Literal["reveal", "open_dir"] = "reveal"


class RestoreBackupReq(BaseModel):
    backup_path: str


class ExportBackupReq(BaseModel):
    dest_dir: str
    filename: str | None = None


class AIStartReq(BaseModel):
    mode: Literal["both", "face", "scene", "geo", "pet", "all"] = "both"
    storage_id: int | None = None
    year: int | None = None
    dir_path: str | None = None
    reprocess_errors: bool = False
    reprocess_all_geo: bool = False
    reprocess_all_pet: bool = False


class FaceLabelReq(BaseModel):
    background_reid: bool = False
    face_id: int
    name: str | None = None
    person_id: int | None = None
    expected_person_id: int | None = None
    add_as_prototype: bool = True
    run_reid_now: bool = True
    cluster_face_ids: list[int] | None = Field(default=None, max_length=500)


class FaceReviewReq(BaseModel):
    background_reid: bool = False
    expected_person_id: int | None = None
    expand_duplicates: bool = True
    action: Literal["confirm", "confirm_as_prototype", "reject", "ignore"]


class IgnoreProposalReq(BaseModel):
    face_ids: list[int] = Field(min_length=1, max_length=CANDIDATE_LIMIT)


class FaceBatchReviewReq(BaseModel):
    expected_people: dict[int, int] | None = None
    background_reid: bool = False
    face_ids: list[int] = Field(min_length=1, max_length=500)
    action: Literal["confirm", "confirm_as_prototype", "reject", "ignore"]


class PersonUpdateReq(BaseModel):
    expected_name: str | None = None
    name: str | None = None
    cover_face_id: int | None = None
    is_group: bool | None = None


class PersonMergeReq(BaseModel):
    source_person_id: int
    target_person_id: int


class ModelActionReq(BaseModel):
    kind: Literal["face", "scene", "geo", "pet"]
    target_model_id: str
    reembed_now: bool = True
    download_now: bool = True


class ModelInstallReq(BaseModel):
    kind: Literal["both", "face", "scene", "geo", "pet", "all"] = "both"


class PublicShareConfigReq(BaseModel):
    provider: Literal["cloudflare_r2"] = "cloudflare_r2"
    worker_url: str = Field(..., min_length=8, max_length=256)
    admin_token: str | None = Field(default=None, max_length=256)


class PublicSharePreflightReq(BaseModel):
    album_id: int | None = None
    media_ids: list[int] | None = None


class PublicShareCreateReq(BaseModel):
    album_id: int | None = None
    media_ids: list[int] | None = None
    title: str = Field(default="공유 사진첩", max_length=100)
    ttl_hours: int = Field(default=72, ge=1, le=720)
    allow_download: bool = True
    show_captured_date: bool = False
    pin: str | None = Field(default=None, max_length=16)
    skip_offline: bool = False


class PublicSharePinResetReq(BaseModel):
    pin: str | None = Field(default=None, max_length=16)


def create_app(
    enable_mount_watcher: bool = True,
    shared_state: AppState | None = None,
) -> FastAPI:
    state = shared_state if shared_state is not None else AppState()

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if enable_mount_watcher:
            state.mount_watcher.check_once()
            state.mount_watcher.start()
        state.db.start_background(state)
        state.mobile_backup.start()
        threading.Thread(
            target=state.public_share.recover_orphaned_jobs,
            daemon=True,
            name="public-share-recovery",
        ).start()
        from .original_rotation import reconcile_pending_rotations
        reconcile_pending_rotations(state.db, storage_coord=state.storage_coord)

        # Quietly backfill SigLIP 2 aesthetic best-shot scores for already-embedded photos (no image re-read)
        if enable_mount_watcher:
            def _bg_aesthetic_backfill() -> None:
                try:
                    rt = state.db.get_runtime_settings()
                    readiness = state.model_lifecycle.get_readiness(
                        rt.face_model_id, rt.scene_model_id, rt.geo_model_id, rt.pet_model_id
                    )
                    if not (readiness.get("scene") or {}).get("ready"):
                        return
                    from .ai_scene import backfill_aesthetic_scores_db
                    scored = backfill_aesthetic_scores_db(state.db, model_id=rt.scene_model_id)
                    if scored > 0:
                        logger.info("[aesthetic] Backfilled SigLIP 2 aesthetic scores for %d photos", scored)
                        state.broadcaster.publish("albums_updated", {"aesthetic_scored": scored})
                except Exception:
                    logger.exception("Background aesthetic score backfill failed")

            threading.Thread(
                target=_bg_aesthetic_backfill,
                daemon=True,
                name="aesthetic-backfill",
            ).start()
        try:
            state._background_started = True
            yield
        finally:
            state.cancel_shutdown_watchdog()
            state._background_started = False
            state.workspace_manager.stop_all(timeout=5.0)
            state.mobile_backup.stop()
            state.db.stop_background()
            state.storage_coord.quiesce_and_wait(timeout=3.0, reason="shutdown")
            state.broadcaster.close_all()
            if enable_mount_watcher:
                state.mount_watcher.stop()
            if state.ai_worker.is_running():
                try:
                    state.ai_worker.stop_and_wait(timeout=10.0)
                except Exception:
                    pass
            close_pet_vision_worker()
            if state.indexer.is_running():
                state.indexer.request_safe_eject()
            else:
                try:
                    state.db.wal_checkpoint()
                except Exception:
                    pass

    app = FastAPI(title="Dasfolio API", version=__version__, lifespan=lifespan)
    app.state.dasfolio = state

    app.add_middleware(
        CORSMiddleware,
        allow_origins=[
            "http://127.0.0.1:5173",
            "http://localhost:5173",
            "http://127.0.0.1:8765",
            "http://localhost:8765",
        ],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    # Auth middleware slot (Phase 1 default: auth_mode == "none"; ready for Phase 3 external access)
    def _owner_session_cookie_value(owner_token_hash: str) -> str:
        # Derive a pure-ASCII opaque session token bound to this server's local secret & password hash.
        # Raw password is never placed in cookies (safe for Unicode passwords & cross-port isolation).
        return hmac.new(
            state.mobile_security._hmac_key,
            f"dasfolio-owner-session-v1:{owner_token_hash}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()

    def _is_owner_request_authenticated(request: Request) -> bool:
        if state.bootstrap.auth_mode == "none":
            return True
        if not state.bootstrap.owner_token_hash:
            return False
        bearer = request.headers.get("Authorization", "").removeprefix("Bearer ").strip()
        if bearer:
            digest = hashlib.sha256(bearer.encode("utf-8")).hexdigest()
            if hmac.compare_digest(digest, state.bootstrap.owner_token_hash):
                return True
        cookie_val = request.cookies.get("dasfolio_token", "")
        if cookie_val:
            expected_cookie = _owner_session_cookie_value(state.bootstrap.owner_token_hash)
            if hmac.compare_digest(cookie_val, expected_cookie):
                return True
        return False

    def _set_owner_session_cookie(response: Response, request: Request, owner_token_hash: str) -> None:
        response.set_cookie(
            key="dasfolio_token",
            value=_owner_session_cookie_value(owner_token_hash),
            httponly=True,
            secure=request.url.scheme == "https",
            samesite="lax",
            path="/",
            max_age=60 * 60 * 24 * 30,
        )

    def _content_disposition_inline(filename: str) -> str:
        safe_name = Path(filename or "media").name
        ascii_fallback = (
            "".join(ch if 32 <= ord(ch) < 127 and ch not in {'"', "\\", ";"} else "_" for ch in safe_name)
            or "media"
        )
        encoded = quote(safe_name, safe="")
        return f'inline; filename="{ascii_fallback}"; filename*=UTF-8\'\'{encoded}'

    def require_access(request: Request) -> None:
        if state.bootstrap.auth_mode == "none":
            return
        if not _is_owner_request_authenticated(request):
            raise HTTPException(status_code=401, detail="인증이 필요합니다.")

    _REMOTE_PROXY_HEADERS = (
        "x-forwarded-for",
        "x-forwarded-host",
        "x-forwarded-proto",
        "forwarded",
        "cf-connecting-ip",
        "tailscale-user-login",
        "tailscale-user-name",
    )

    def _is_local_request(request: Request) -> bool:
        host = request.client.host if request.client else ""
        if host not in ("127.0.0.1", "::1", "localhost", "testclient"):
            return False
        for header_name in _REMOTE_PROXY_HEADERS:
            if request.headers.get(header_name):
                return False
        return True

    def _require_local_admin(request: Request) -> None:
        if not _is_local_request(request):
            raise HTTPException(
                status_code=403,
                detail="이 관리 기능은 로컬 Mac 접속에서만 허용됩니다.",
            )

    def _require_public_share_guard(request: Request) -> None:
        """Strict defense against DNS rebinding, CSRF, and remote/friend access on /api/public-share/*."""
        _require_local_admin(request)
        require_access(request)

        port = state.bootstrap.port
        allowed_hosts = {
            f"127.0.0.1:{port}",
            f"localhost:{port}",
            f"[::1]:{port}",
            "127.0.0.1:8765",
            "localhost:8765",
            "[::1]:8765",
            "127.0.0.1:5173",
            "localhost:5173",
        }
        client_host = request.client.host if request.client else ""
        if client_host == "testclient":
            allowed_hosts.add("testserver")

        host_hdr = (request.headers.get("host") or "").strip().lower()
        if host_hdr not in allowed_hosts:
            raise HTTPException(status_code=403, detail="허용되지 않은 Host 헤더입니다.")

        if request.method in ("POST", "PUT", "DELETE", "PATCH"):
            csrf_hdr = (request.headers.get("x-dasfolio-csrf") or "").strip()
            if not csrf_hdr or not hmac.compare_digest(csrf_hdr, state.public_share_csrf_token):
                raise HTTPException(status_code=403, detail="유효한 CSRF 토큰이 필요합니다.")

            allowed_origins = {f"http://{h}" for h in allowed_hosts}
            origin_hdr = (request.headers.get("origin") or "").strip().lower()
            fetch_site = (request.headers.get("sec-fetch-site") or "").strip().lower()
            if origin_hdr:
                if origin_hdr == "null" or origin_hdr not in allowed_origins:
                    raise HTTPException(status_code=403, detail="허용되지 않은 Origin입니다.")
            elif fetch_site:
                if fetch_site != "same-origin":
                    raise HTTPException(status_code=403, detail="교차 출처 요청이 차단되었습니다.")
            else:
                raise HTTPException(status_code=403, detail="Origin 또는 Sec-Fetch-Site 헤더가 필요합니다.")

            if request.method in ("POST", "PUT", "PATCH"):
                cl = request.headers.get("content-length")
                has_body = cl is not None and cl not in ("", "0")
                ct = (request.headers.get("content-type") or "").lower()
                if has_body and "application/json" not in ct:
                    raise HTTPException(status_code=415, detail="application/json 본문만 허용됩니다.")

    def _raise_share_http(exc: PublicShareError) -> None:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"code": exc.code, "message": str(exc)},
        )

    def _enrich_media_row(row: dict[str, Any], storage_status_map: dict[int, str]) -> dict[str, Any]:
        item = dict(row)
        item.pop("timeline_key", None)
        if item.get("date_source") == "mtime":
            item.update(captured_at=None, date_source=None, capture_year=None, capture_month=None, capture_day=None)
        item["storage_status"] = storage_status_map.get(item["storage_id"], "offline")
        item["is_online"] = item["storage_status"] == "online"
        raw_ver = item.get("updated_at") or item.get("mtime_ns")
        ver_token = re.sub(r"[^0-9A-Za-z._-]", "", str(raw_ver)) if raw_ver else ""
        qs = f"?v={ver_token}" if ver_token else ""
        item["thumb_url"] = f"/api/media/{item['id']}/thumb{qs}"
        item["preview_url"] = f"/api/media/{item['id']}/preview{qs}"
        item["original_url"] = f"/api/media/{item['id']}/original{qs}"
        return item

    # -------------------- HEALTH & SYSTEM --------------------
    @app.get("/api/health")
    def health() -> dict[str, Any]:
        issues, _ = state.diagnostics.collect_issues(state)
        return {
            "status": "ok",
            "version": __version__,
            "pid": os.getpid(),
            "instance_id": state.instance_id,
            "degraded": len(issues) > 0,
            "issues_count": len(issues),
            "auth_mode": state.bootstrap.auth_mode,
            "indexer_state": state.indexer.get_status()["state"],
        }

    @app.get("/api/system/diagnostics", dependencies=[Depends(require_access)])
    def get_system_diagnostics() -> dict[str, Any]:
        _, report = state.diagnostics.collect_issues(state)
        rt = state.db.get_runtime_settings()
        return {
            **report,
            "auto_self_heal": bool(rt.auto_self_heal),
        }

    @app.post("/api/system/self-heal", dependencies=[Depends(require_access)])
    def run_system_self_heal(
        request: Request,
        action: str = Query(default="all"),
        enable_auto_heal: bool | None = Query(default=None),
    ) -> dict[str, Any]:
        _require_local_admin(request)
        if enable_auto_heal is not None:
            state.db.save_runtime_settings({"auto_self_heal": bool(enable_auto_heal)})
        res = state.diagnostics.run_self_heal(state, action=action)
        rt_after = state.db.get_runtime_settings()
        return {
            **res,
            "auto_self_heal": bool(rt_after.auto_self_heal),
        }

    @app.get("/api/auth/status")
    def auth_status(request: Request) -> dict[str, Any]:
        return {
            "auth_mode": state.bootstrap.auth_mode,
            "authenticated": _is_owner_request_authenticated(request),
            "password_configured": bool(state.bootstrap.owner_token_hash),
        }

    @app.post("/api/auth/login")
    def auth_login(req: OwnerLoginReq, request: Request, response: Response) -> dict[str, Any]:
        if state.bootstrap.auth_mode == "none":
            return {"ok": True, "auth_mode": "none"}
        if not state.bootstrap.owner_token_hash:
            raise HTTPException(status_code=503, detail="소유자 비밀번호가 설정되어 있지 않습니다.")
        digest = hashlib.sha256(req.password.encode("utf-8")).hexdigest()
        if not hmac.compare_digest(digest, state.bootstrap.owner_token_hash):
            raise HTTPException(status_code=401, detail="비밀번호가 일치하지 않습니다.")
        _set_owner_session_cookie(response, request, state.bootstrap.owner_token_hash)
        return {"ok": True, "auth_mode": state.bootstrap.auth_mode}

    @app.post("/api/auth/logout")
    def auth_logout(response: Response) -> dict[str, Any]:
        response.delete_cookie(key="dasfolio_token", path="/")
        return {"ok": True}

    @app.get("/api/system/browse-dirs", dependencies=[Depends(require_access)])
    def browse_dirs(
        request: Request,
        path: str | None = None,
        file_ext: str | None = None,
        include_hidden: bool = False,
    ) -> dict[str, Any]:
        if not _is_local_request(request):
            raise HTTPException(status_code=403, detail="로컬 접속에서만 폴더 탐색이 가능합니다.")
        base = Path(path).expanduser() if path else Path("/Volumes")
        if not base.exists() or not base.is_dir():
            base = Path.home()
        want_ext = (
            ("." + file_ext.lstrip(".")).lower()
            if file_ext and file_ext.strip()
            else None
        )
        entries = []
        files = []
        try:
            for p in sorted(base.iterdir(), key=lambda x: x.name.lower()):
                is_hidden = p.name.startswith(".")
                if is_hidden and not (include_hidden and p.name == ".dasfolio_cache"):
                    continue
                if p.is_dir():
                    entries.append({"name": p.name, "path": str(p)})
                elif want_ext and p.is_file():
                    lower_name = p.name.lower()
                    if lower_name.endswith(want_ext) and not lower_name.endswith(
                        ("-wal", "-shm", ".tmp", ".restore_tmp")
                    ):
                        try:
                            st = p.stat()
                            files.append(
                                {
                                    "name": p.name,
                                    "path": str(p),
                                    "size_bytes": st.st_size,
                                    "mtime": st.st_mtime,
                                }
                            )
                        except OSError:
                            pass
        except PermissionError:
            pass
        files.sort(key=lambda item: item["mtime"], reverse=True)
        shortcuts = [
            {"name": "외장 디스크 (/Volumes)", "path": "/Volumes"},
            {"name": "홈 폴더", "path": str(Path.home())},
            {"name": "데스크톱 (Desktop)", "path": str(Path.home() / "Desktop")},
            {"name": "다운로드 (Downloads)", "path": str(Path.home() / "Downloads")},
            {"name": "사진 (Pictures)", "path": str(Path.home() / "Pictures")},
            {
                "name": "Dasfolio 기본 폴더",
                "path": str(Path(state.bootstrap.db_path).parent),
            },
        ]
        return {
            "current": str(base),
            "parent": str(base.parent) if base.parent != base else None,
            "entries": entries[:300],
            "files": files[:300],
            "shortcuts": [s for s in shortcuts if os.path.isdir(s["path"])],
            "mounted_volumes": [v.__dict__ for v in list_mounted_volumes()],
        }

    @app.post("/api/system/reveal-in-finder", dependencies=[Depends(require_access)])
    def reveal_in_finder(req: FinderRevealReq, request: Request) -> dict[str, Any]:
        if not _is_local_request(request):
            raise HTTPException(
                status_code=403, detail="Finder 열기는 로컬 Mac 접속에서만 허용됩니다."
            )
        runtime = state.db.get_runtime_settings()
        if not runtime.finder_integration_enabled:
            raise HTTPException(status_code=403, detail="설정에서 Finder 연동이 비활성화되어 있습니다.")

        target_path: Path | None = None
        storage_row: dict[str, Any] | None = None

        with state.db.read() as conn:
            if req.media_id is not None:
                m = conn.execute(
                    "SELECT * FROM media_items WHERE id = ?", (req.media_id,)
                ).fetchone()
                if not m:
                    raise HTTPException(status_code=404, detail="미디어를 찾을 수 없습니다.")
                s = conn.execute(
                    "SELECT * FROM storages WHERE id = ?", (m["storage_id"],)
                ).fetchone()
                if not s:
                    raise HTTPException(status_code=404, detail="스토리지를 찾을 수 없습니다.")
                storage_row = dict(s)
                is_online, root_abs, _ = resolve_storage_mount(storage_row)
                if not is_online:
                    raise HTTPException(status_code=409, detail="DAS 스토리지가 연결되어 있지 않습니다.")
                file_abs = Path(root_abs) / m["rel_path"]
                target_path = file_abs.parent if req.mode == "open_dir" else file_abs
            elif req.storage_id is not None:
                s = conn.execute(
                    "SELECT * FROM storages WHERE id = ?", (req.storage_id,)
                ).fetchone()
                if not s:
                    raise HTTPException(status_code=404, detail="스토리지를 찾을 수 없습니다.")
                storage_row = dict(s)
                is_online, root_abs, _ = resolve_storage_mount(storage_row)
                if not is_online:
                    raise HTTPException(status_code=409, detail="DAS 스토리지가 연결되어 있지 않습니다.")
                target_path = Path(root_abs) / (req.dir_path or "")
                req.mode = "open_dir"
            else:
                raise HTTPException(status_code=400, detail="media_id 또는 storage_id가 필요합니다.")

        if not target_path or not is_path_within_root(target_path, root_abs):
            raise HTTPException(status_code=403, detail="등록된 DAS 루트 외부 경로는 열 수 없습니다.")
        if not target_path.exists():
            raise HTTPException(status_code=404, detail="디스크에서 해당 경로를 찾을 수 없습니다.")

        cmd = ["/usr/bin/open", "-R", str(target_path)] if req.mode == "reveal" else ["/usr/bin/open", str(target_path)]
        subprocess.Popen(cmd)
        return {"ok": True, "opened_path": str(target_path), "mode": req.mode}

    # -------------------- SETTINGS & BACKUP --------------------
    @app.get("/api/settings", dependencies=[Depends(require_access)])
    def get_settings(request: Request) -> dict[str, Any]:
        runtime = state.db.get_runtime_settings()
        local_thumb_dir = Path(state.bootstrap.local_thumb_dir).expanduser()
        local_preview_dir = Path(state.bootstrap.local_preview_dir).expanduser()
        return {
            "bootstrap": state.bootstrap.model_dump(exclude={"owner_token_hash"}),
            "runtime": runtime.model_dump(),
            "is_local_client": _is_local_request(request),
            "catalog_epoch": state.mobile_security.get_server_meta()["catalog_epoch"],
            "stats": {
                "db_size_bytes": state.db.db_size_bytes(),
                "local_thumb_size_bytes": compute_dir_size_bytes(local_thumb_dir),
                "local_preview_size_bytes": compute_dir_size_bytes(local_preview_dir),
                "mounted_volumes": [v.__dict__ for v in list_mounted_volumes()],
                "binaries": {
                    "exiftool": find_binary("exiftool"),
                    "ffmpeg": find_binary("ffmpeg"),
                    "ffprobe": find_binary("ffprobe"),
                },
            },
        }

    @app.patch("/api/settings/runtime", dependencies=[Depends(require_access)])
    def patch_runtime_settings(payload: dict[str, Any]) -> dict[str, Any]:
        previous = state.db.get_runtime_settings().model_dump()
        for mk in ("face_model_id", "scene_model_id", "geo_model_id", "pet_model_id"):
            if mk in payload and payload[mk] != previous.get(mk):
                raise HTTPException(
                    status_code=400,
                    detail="AI 모델 변경은 전용 모델 교체 API(/api/ai/models/switch)를 사용해 주세요.",
                )
        updated = state.db.save_runtime_settings(payload)
        updated_dict = updated.model_dump()
        face_changed = any(k.startswith("face_reid_") and previous.get(k) != updated_dict.get(k) for k in updated_dict)
        pet_changed = any(
            (k.startswith("pet_reid_") or k == "pet_auto_confirm_enabled") and previous.get(k) != updated_dict.get(k)
            for k in updated_dict
        )
        reid_stats = None
        reid_entities: list[str] = []
        if face_changed:
            reid_entities.append("person")
        if pet_changed:
            reid_entities.extend(updated.enabled_pet_species())
        if reid_entities:
            reid_stats = state.ai_worker.run_reid_tracked(
                auto_threshold=updated.face_reid_auto_threshold,
                review_threshold=updated.face_reid_review_threshold,
                margin_threshold=updated.face_reid_margin_threshold,
                entity_types=tuple(reid_entities),
                pet_auto_confirm_enabled=updated.pet_auto_confirm_enabled,
                pet_auto_threshold=updated.pet_reid_auto_threshold,
                pet_review_threshold=updated.pet_reid_review_threshold,
                pet_margin_threshold=updated.pet_reid_margin_threshold,
            )
        return {"runtime": updated_dict, "reid": reid_stats}

    @app.patch("/api/settings/bootstrap", dependencies=[Depends(require_access)])
    def patch_bootstrap_settings(
        req: BootstrapUpdateReq, request: Request, response: Response
    ) -> dict[str, Any]:
        _require_local_admin(request)
        data = req.model_dump(exclude_none=True)
        owner_pw = data.pop("owner_password", None)
        next_port = int(data["port"]) if "port" in data else state.bootstrap.port
        next_mobile_port = int(data["mobile_port"]) if "mobile_port" in data else state.bootstrap.mobile_port
        if "mobile_port" in data:
            if next_mobile_port < 1024 or next_mobile_port > 65535 or next_mobile_port == next_port:
                raise HTTPException(status_code=400, detail="모바일 포트는 데스크톱 포트와 다른 1024~65535 값이어야 합니다.")
        if "mobile_tailscale_origin" in data:
            origin = str(data["mobile_tailscale_origin"]).strip().rstrip("/")
            if origin and not origin.startswith("https://"):
                raise HTTPException(status_code=400, detail="Tailscale 주소는 https:// 형식이어야 합니다.")
            data["mobile_tailscale_origin"] = origin or None

        next_auth_mode = data.get("auth_mode", state.bootstrap.auth_mode)
        next_hash = (
            hashlib.sha256(owner_pw.encode("utf-8")).hexdigest()
            if owner_pw
            else state.bootstrap.owner_token_hash
        )
        if next_auth_mode == "owner_token" and not next_hash:
            raise HTTPException(
                status_code=400,
                detail="소유자 인증(owner_token)을 활성화하려면 먼저 비밀번호를 입력해 주세요.",
            )

        # Apply mutations ONLY after all validations succeed
        if owner_pw:
            state.bootstrap.owner_token_hash = next_hash
        for k, v in data.items():
            setattr(state.bootstrap, k, v)
        save_bootstrap_config(state.bootstrap)
        state.indexer.update_dependencies(state.db, state.bootstrap)
        if owner_pw and state.bootstrap.auth_mode == "owner_token" and state.bootstrap.owner_token_hash:
            _set_owner_session_cookie(response, request, state.bootstrap.owner_token_hash)
        elif state.bootstrap.auth_mode == "none":
            response.delete_cookie(key="dasfolio_token", path="/")
        return {
            "bootstrap": state.bootstrap.model_dump(exclude={"owner_token_hash"}),
            "restart_required": any(k in data for k in ("host", "port", "mobile_enabled", "mobile_port")),
        }

    # -------------------- MOBILE ADMIN (MAC LOCAL ONLY) --------------------
    def _detect_tailscale_info() -> dict[str, Any]:
        ts_bin = shutil.which("tailscale") or (
            "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
            if Path("/Applications/Tailscale.app/Contents/MacOS/Tailscale").is_file()
            else None
        )
        info: dict[str, Any] = {
            "installed": bool(ts_bin),
            "connected": False,
            "dns_name": None,
            "recommended_origin": state.bootstrap.mobile_tailscale_origin,
            "serve_command": f"tailscale serve --bg --https=443 http://127.0.0.1:{state.bootstrap.mobile_port}",
            "stop_command": "tailscale serve --https=443 off",
        }
        if not ts_bin:
            return info
        try:
            proc = subprocess.run(
                [ts_bin, "status", "--json"],
                capture_output=True,
                text=True,
                timeout=2.5,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                parsed = json.loads(proc.stdout)
                self_node = parsed.get("Self") or {}
                dns = (self_node.get("DNSName") or "").rstrip(".")
                online = bool(self_node.get("Online")) or parsed.get("BackendState") == "Running"
                info["connected"] = online
                if dns:
                    info["dns_name"] = dns
                    if not info["recommended_origin"]:
                        info["recommended_origin"] = f"https://{dns}"
        except Exception:
            pass
        return info

    def _subdir_within_base(target_subdir: str | None, base_rel: str | None) -> bool:
        """Match mobile_backup.resolve_anchored_backup_subdir: base itself or 1 direct child level only."""
        if not target_subdir or not base_rel:
            return False
        t_parts = [p for p in target_subdir.strip().replace("\\", "/").strip("/").split("/") if p]
        b_parts = [p for p in base_rel.strip().replace("\\", "/").strip("/").split("/") if p]
        if not t_parts or not b_parts or len(t_parts) < len(b_parts):
            return False
        if [p.casefold() for p in t_parts[: len(b_parts)]] != [p.casefold() for p in b_parts]:
            return False
        return (len(t_parts) - len(b_parts)) <= 1

    def _enrich_mobile_devices(devices: list[dict[str, Any]]) -> list[dict[str, Any]]:
        storage_map: dict[int, dict[str, Any]] = {}
        available_base_storages: list[dict[str, Any]] = []
        latest_target_by_dev: dict[str, tuple[int, str, str]] = {}
        dev_folder_counts: dict[tuple[str, int, str], tuple[int, str | None]] = {}
        folder_counts: dict[tuple[int, str], tuple[int, str | None]] = {}

        with state.db.read() as conn:
            conn.execute("BEGIN DEFERRED")
            try:
                for row in conn.execute(
                    "SELECT id, name, status, mobile_backup_base_rel_path FROM storages ORDER BY id ASC"
                ).fetchall():
                    sid = int(row["id"])
                    base_rel = (row["mobile_backup_base_rel_path"] or "").strip() or None
                    st_info = {
                        "id": sid,
                        "name": row["name"],
                        "status": row["status"],
                        "base_rel_path": base_rel,
                    }
                    storage_map[sid] = st_info
                    if base_rel:
                        available_base_storages.append(
                            {
                                "storage_id": sid,
                                "storage_name": row["name"],
                                "base_rel_path": base_rel,
                                "status": row["status"],
                            }
                        )

                # Single grouped scan over committed uploads -> consistent snapshot & O(device x folder) rows
                for row in conn.execute(
                    """
                    SELECT
                        COALESCE(device_id, '') AS device_id,
                        storage_id,
                        target_subdir,
                        COUNT(*) AS cnt,
                        MAX(updated_at) AS last_at
                    FROM backup_uploads
                    WHERE phase = 'committed'
                      AND target_subdir IS NOT NULL
                      AND target_subdir != ''
                    GROUP BY COALESCE(device_id, ''), storage_id, target_subdir
                    """
                ).fetchall():
                    did = str(row["device_id"])
                    sid = int(row["storage_id"])
                    subdir = str(row["target_subdir"])
                    cnt = int(row["cnt"])
                    last_at = row["last_at"]

                    prev_fc = folder_counts.get((sid, subdir))
                    if prev_fc is None:
                        folder_counts[(sid, subdir)] = (cnt, last_at)
                    else:
                        merged_last = max(
                            (ts for ts in (prev_fc[1], last_at) if ts),
                            default=None,
                        )
                        folder_counts[(sid, subdir)] = (prev_fc[0] + cnt, merged_last)

                    if did:
                        dev_folder_counts[(did, sid, subdir)] = (cnt, last_at)
                        prev_latest = latest_target_by_dev.get(did)
                        cmp_ts = str(last_at or "")
                        if prev_latest is None or cmp_ts > prev_latest[2]:
                            latest_target_by_dev[did] = (sid, subdir, cmp_ts)
            finally:
                try:
                    conn.execute("COMMIT")
                except Exception:
                    pass

        enriched: list[dict[str, Any]] = []
        for raw_dev in devices:
            dev = dict(raw_dev)
            dev_id = str(dev["id"])
            role_id = dev.get("role_id")
            if role_id:
                if dev.get("role_allow_backup"):
                    sid = dev.get("role_backup_storage_id")
                    st = storage_map.get(int(sid)) if sid is not None else None
                    subdir = (dev.get("role_backup_subdir") or "").strip() or None
                    ws_stats = state.workspace_manager.peek_workspace_backup_stats(
                        str(role_id), device_id=dev_id
                    )
                    if sid is None or not subdir:
                        dest_status = "unconfigured"
                    elif st is None:
                        dest_status = "storage_removed"
                    elif st["status"] != "online":
                        dest_status = "offline"
                    else:
                        dest_status = "active"
                    dev["backup_summary"] = {
                        "mode": "isolated_role",
                        "configured": dest_status == "active",
                        "destination_status": dest_status,
                        "storage_id": int(sid) if sid is not None else None,
                        "storage_name": st["name"] if st else None,
                        "target_subdir": subdir,
                        "device_uploaded_count": ws_stats["device_uploaded_count"],
                        "folder_uploaded_count": ws_stats["folder_uploaded_count"],
                        "last_backup_at": ws_stats["device_last_backup_at"],
                        "folder_last_backup_at": ws_stats["folder_last_backup_at"],
                        "stats_unavailable": ws_stats["stats_unavailable"],
                        "available_base_storages": [],
                    }
                else:
                    dev["backup_summary"] = {
                        "mode": "disabled",
                        "configured": False,
                        "destination_status": "unconfigured",
                        "storage_id": None,
                        "storage_name": None,
                        "target_subdir": None,
                        "device_uploaded_count": 0,
                        "folder_uploaded_count": 0,
                        "last_backup_at": None,
                        "folder_last_backup_at": None,
                        "stats_unavailable": False,
                        "available_base_storages": [],
                    }
            elif dev.get("preset") == "owner":
                latest = latest_target_by_dev.get(dev_id)
                if latest is not None:
                    sid, subdir, _ = latest
                    st = storage_map.get(sid)
                    dev_cnt, dev_last = dev_folder_counts.get((dev_id, sid, subdir), (0, None))
                    fld_cnt, fld_last = folder_counts.get((sid, subdir), (dev_cnt, dev_last))
                    # Note: deleting an owner storage cascades backup_uploads, naturally resetting owner_shared
                    # to unconfigured; storage_removed applies to isolated_role whose storage_id persists in mobile-security.db.
                    if st is None or not _subdir_within_base(subdir, st.get("base_rel_path")):
                        dest_status = "base_changed"
                    elif st["status"] != "online":
                        dest_status = "offline"
                    else:
                        dest_status = "active"
                    dev["backup_summary"] = {
                        "mode": "owner_shared",
                        "configured": dest_status == "active",
                        "destination_status": dest_status,
                        "storage_id": sid,
                        "storage_name": st["name"] if st else None,
                        "target_subdir": subdir,
                        "device_uploaded_count": dev_cnt,
                        "folder_uploaded_count": max(dev_cnt, fld_cnt),
                        "last_backup_at": dev_last,
                        "folder_last_backup_at": fld_last,
                        "stats_unavailable": False,
                        "available_base_storages": available_base_storages,
                    }
                else:
                    dev["backup_summary"] = {
                        "mode": "owner_shared",
                        "configured": False,
                        "destination_status": "unconfigured",
                        "storage_id": None,
                        "storage_name": None,
                        "target_subdir": None,
                        "device_uploaded_count": 0,
                        "folder_uploaded_count": 0,
                        "last_backup_at": None,
                        "folder_last_backup_at": None,
                        "stats_unavailable": False,
                        "available_base_storages": available_base_storages,
                    }
            else:
                dev["backup_summary"] = {
                    "mode": "disabled",
                    "configured": False,
                    "destination_status": "unconfigured",
                    "storage_id": None,
                    "storage_name": None,
                    "target_subdir": None,
                    "device_uploaded_count": 0,
                    "folder_uploaded_count": 0,
                    "last_backup_at": None,
                    "folder_last_backup_at": None,
                    "stats_unavailable": False,
                    "available_base_storages": [],
                }
            enriched.append(dev)
        return enriched

    @app.get("/api/mobile-admin/status", dependencies=[Depends(require_access)])
    def mobile_admin_status(request: Request) -> dict[str, Any]:
        _require_local_admin(request)
        meta = state.mobile_security.get_server_meta()
        return {
            "mobile_enabled": state.bootstrap.mobile_enabled,
            "mobile_host": state.bootstrap.mobile_host,
            "mobile_port": state.bootstrap.mobile_port,
            "mobile_tailscale_origin": state.bootstrap.mobile_tailscale_origin,
            "server_id": meta["server_id"],
            "catalog_epoch": meta["catalog_epoch"],
            "passphrase_configured": meta["passphrase_configured"],
            "passphrase_hint": meta["passphrase_hint"],
            "tailscale": _detect_tailscale_info(),
            "presets": {k: list(v) for k, v in PRESET_SCOPES.items()},
            "all_scopes": list(ALL_SCOPES),
            "custom_roles": state.mobile_security.list_custom_roles(),
            "pairings": state.mobile_security.list_pairings(),
            "devices": _enrich_mobile_devices(state.mobile_security.list_devices(include_revoked=True)),
            "events": state.mobile_security.list_security_events(limit=30),
            "active_mobile_reads": state.storage_coord.active_count(),
        }

    def _resolve_role_storage_context(
        storage_id: int | None, subdir: str | None
    ) -> tuple[str | None, str | None, Path | None, Any]:
        if storage_id is None or not (subdir or "").strip():
            return None, None, None, None
        with state.db.read() as conn:
            st_row = conn.execute("SELECT * FROM storages WHERE id = ?", (storage_id,)).fetchone()
        if not st_row:
            raise HTTPException(404, detail="지정한 DAS 저장소를 찾을 수 없습니다.")
        st = dict(st_row)
        clean_sub = (subdir or "").strip().replace("\\", "/").strip("/")
        vol_uuid = (st.get("volume_uuid") or "").strip() or None
        is_online, resolved_root, mount_path = resolve_storage_mount(st)
        root_p = Path(resolved_root).expanduser()
        target_abs = (root_p / clean_sub) if (is_online and st.get("status") == "online" and root_p.is_dir()) else None
        vol_rel = (
            compute_root_rel_path(str(root_p / clean_sub), mount_path or st.get("last_mount_path") or "")
            if (mount_path or st.get("last_mount_path"))
            else clean_sub
        ) or clean_sub

        def _has_owner_media() -> bool:
            prefix = clean_sub.rstrip("/")
            with state.db.read() as conn:
                hit = conn.execute(
                    """
                    SELECT 1 FROM media_items
                    WHERE storage_id = ? AND is_missing = 0
                      AND (lower(rel_path) = lower(?) OR lower(rel_path) LIKE lower(?) || '/%')
                    LIMIT 1
                    """,
                    (storage_id, prefix, prefix),
                ).fetchone()
            return hit is not None

        return vol_uuid, vol_rel, target_abs, _has_owner_media

    @app.get("/api/mobile-admin/roles", dependencies=[Depends(require_access)])
    def mobile_admin_list_roles(request: Request) -> dict[str, Any]:
        _require_local_admin(request)
        return {"roles": state.mobile_security.list_custom_roles()}

    @app.post("/api/mobile-admin/roles", dependencies=[Depends(require_access)])
    def mobile_admin_create_role(req: MobileCustomRoleCreateReq, request: Request) -> dict[str, Any]:
        _require_local_admin(request)
        vol_uuid, vol_rel, target_abs, owner_check = _resolve_role_storage_context(
            req.backup_storage_id if req.allow_backup else None,
            req.backup_target_subdir if req.allow_backup else None,
        )
        try:
            role = state.mobile_security.create_custom_role(
                name=req.name,
                base_preset=req.base_preset,
                allow_backup=req.allow_backup,
                backup_storage_id=req.backup_storage_id if req.allow_backup else None,
                backup_volume_uuid=vol_uuid,
                backup_volume_rel_path=vol_rel,
                backup_target_subdir=req.backup_target_subdir if req.allow_backup else None,
                existing_owner_paths_check=owner_check,
                target_abs_path=target_abs,
            )
            return {"ok": True, "role": role}
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.patch("/api/mobile-admin/roles/{role_id}", dependencies=[Depends(require_access)])
    def mobile_admin_update_role(
        role_id: str, req: MobileCustomRoleUpdateReq, request: Request
    ) -> dict[str, Any]:
        _require_local_admin(request)
        existing = state.mobile_security.get_custom_role(role_id)
        if not existing:
            raise HTTPException(status_code=404, detail="커스텀 권한을 찾을 수 없습니다.")
        eff_allow = existing["allow_backup"] if req.allow_backup is None else req.allow_backup
        eff_sid = req.backup_storage_id if req.backup_storage_id is not None else existing["backup_storage_id"]
        eff_sub = req.backup_target_subdir if req.backup_target_subdir is not None else existing["backup_target_subdir"]
        vol_uuid, vol_rel, target_abs, owner_check = _resolve_role_storage_context(
            eff_sid if eff_allow else None,
            eff_sub if eff_allow else None,
        )
        try:
            updated = state.mobile_security.update_custom_role(
                role_id,
                name=req.name,
                base_preset=req.base_preset,
                allow_backup=req.allow_backup,
                backup_storage_id=req.backup_storage_id,
                backup_volume_uuid=vol_uuid if eff_allow else None,
                backup_volume_rel_path=vol_rel if eff_allow else None,
                backup_target_subdir=req.backup_target_subdir,
                existing_owner_paths_check=owner_check,
                target_abs_path=target_abs,
            )
            for dev_id in updated.get("affected_device_ids") or []:
                state.storage_coord.cancel_device_operations(dev_id)
            state.workspace_manager.evict_workspace(role_id)
            return {"ok": True, "role": updated}
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.delete("/api/mobile-admin/roles/{role_id}", dependencies=[Depends(require_access)])
    def mobile_admin_delete_role(role_id: str, request: Request) -> dict[str, Any]:
        _require_local_admin(request)
        try:
            res = state.mobile_security.delete_custom_role(role_id)
            for dev_id in res.get("affected_device_ids") or []:
                state.storage_coord.cancel_device_operations(dev_id)
            state.workspace_manager.evict_workspace(role_id)
            return res
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.post("/api/mobile-admin/passphrase", dependencies=[Depends(require_access)])
    def mobile_admin_set_passphrase(req: MobilePassphraseReq, request: Request) -> dict[str, Any]:
        _require_local_admin(request)
        try:
            state.mobile_security.set_personal_passphrase(req.passphrase, req.hint)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"ok": True, "passphrase_configured": True, "passphrase_hint": req.hint.strip()[:120]}

    @app.post("/api/mobile-admin/pairings", dependencies=[Depends(require_access)])
    def mobile_admin_create_pairing(req: MobilePairingCreateReq, request: Request) -> dict[str, Any]:
        _require_local_admin(request)
        ts_info = _detect_tailscale_info()
        origin = state.bootstrap.mobile_tailscale_origin or ts_info.get("recommended_origin")
        try:
            created = state.mobile_security.create_pairing(
                preset=req.preset,
                extra_scopes=req.extra_scopes,
                label=req.label,
                ttl_seconds=req.ttl_seconds,
                origin=origin,
                role_id=req.role_id,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return created

    @app.post("/api/mobile-admin/pairings/{pair_id}/approve", dependencies=[Depends(require_access)])
    def mobile_admin_approve_pairing(
        pair_id: str, request: Request, req: MobilePairingApproveReq | None = None
    ) -> dict[str, Any]:
        _require_local_admin(request)
        try:
            return state.mobile_security.approve_pairing(
                pair_id,
                preset_override=req.preset if req else None,
                extra_scopes=req.extra_scopes if req else None,
                display_name_override=req.display_name if req else None,
                role_id_override=req.role_id if req else None,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/mobile-admin/pairings/{pair_id}/reject", dependencies=[Depends(require_access)])
    def mobile_admin_reject_pairing(pair_id: str, request: Request) -> dict[str, Any]:
        _require_local_admin(request)
        ok = state.mobile_security.reject_pairing(pair_id)
        if not ok:
            raise HTTPException(status_code=404, detail="진행 중인 페어링 요청이 없습니다.")
        return {"ok": True}

    @app.patch("/api/mobile-admin/devices/{device_id}", dependencies=[Depends(require_access)])
    def mobile_admin_update_device(
        device_id: str, req: MobileDeviceUpdateReq, request: Request
    ) -> dict[str, Any]:
        _require_local_admin(request)
        if req.toggle_scope is not None:
            if req.toggle_enabled is None:
                raise HTTPException(status_code=400, detail="toggle_enabled 값을 지정해 주세요.")
            if req.preset is not None or req.role_id is not None or req.scopes is not None:
                raise HTTPException(
                    status_code=400,
                    detail="세부 권한 토글 요청은 preset/role_id/scopes와 함께 보낼 수 없습니다.",
                )
            try:
                return state.mobile_security.toggle_owner_optional_scope(
                    device_id, scope=req.toggle_scope, enabled=req.toggle_enabled
                )
            except LookupError as exc:
                raise HTTPException(status_code=404, detail=str(exc)) from exc
            except PermissionError as exc:
                raise HTTPException(status_code=409, detail=str(exc)) from exc
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
        try:
            updated = state.mobile_security.update_device_scopes(
                device_id, preset=req.preset, scopes=req.scopes, role_id=req.role_id
            )
            if (
                (updated.get("preset") != "owner" and not updated.get("role_id"))
                or "upload:append" not in (updated.get("scopes") or [])
            ):
                state.storage_coord.cancel_device_operations(device_id)
            return updated
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.delete("/api/mobile-admin/devices/{device_id}", dependencies=[Depends(require_access)])
    def mobile_admin_revoke_device(device_id: str, request: Request) -> dict[str, Any]:
        _require_local_admin(request)
        revoked = state.mobile_security.revoke_device(device_id, reason="owner_revoked")
        terminated = state.storage_coord.revoke_device_streams(device_id)
        if not revoked:
            raise HTTPException(status_code=404, detail="활성 기기를 찾을 수 없습니다.")
        return {"ok": True, "device_id": device_id, "terminated_streams": terminated}

    @app.post("/api/settings/db-path", dependencies=[Depends(require_access), Depends(state.face_admission.change)])
    def switch_db_path(req: DbPathSwitchReq, request: Request) -> dict[str, Any]:
        _require_local_admin(request)
        try:
            state.switch_database(req.db_path, req.mode)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"ok": True, "db_path": state.bootstrap.db_path, "mode": req.mode}

    @app.get("/api/settings/backups", dependencies=[Depends(require_access)])
    def list_backups() -> dict[str, Any]:
        backups: list[dict[str, Any]] = []
        with state.db.read() as conn:
            storages = [dict(r) for r in conn.execute("SELECT * FROM storages").fetchall()]
        for st in storages:
            is_online, root_abs, mount_path = resolve_storage_mount(st)
            st["status"] = "online" if is_online else "offline"
            st["root_abs_path"] = root_abs
            st["last_mount_path"] = mount_path
            bdir = get_storage_backup_dir(st)
            if bdir and bdir.is_dir():
                for f in sorted(bdir.glob("dasfolio_*.db"), reverse=True):
                    stat = f.stat()
                    backups.append(
                        {
                            "storage_id": st["id"],
                            "storage_name": st["name"],
                            "path": str(f),
                            "filename": f.name,
                            "size_bytes": stat.st_size,
                            "mtime": stat.st_mtime,
                        }
                    )
        return {"backups": backups}

    @app.post("/api/settings/backup", dependencies=[Depends(require_access)])
    def trigger_backup(storage_id: int | None = None) -> dict[str, Any]:
        settings = state.db.get_runtime_settings()
        created: list[str] = []
        with state.db.read() as conn:
            if storage_id is not None:
                storages = [dict(r) for r in conn.execute("SELECT * FROM storages WHERE id = ?", (storage_id,)).fetchall()]
            else:
                storages = [dict(r) for r in conn.execute("SELECT * FROM storages").fetchall()]
        for st in storages:
            is_online, root_abs, mount_path = resolve_storage_mount(st)
            if is_online:
                st["status"] = "online"
                st["root_abs_path"] = root_abs
                st["last_mount_path"] = mount_path
                path = state.indexer.run_das_backup_for_storage(st, settings.backup_keep_count)
                if path:
                    created.append(path)
        return {"ok": True, "created": created}

    @app.post("/api/settings/backup/export", dependencies=[Depends(require_access)])
    async def export_backup(req: ExportBackupReq, request: Request) -> dict[str, Any]:
        _require_local_admin(request)
        dest_dir = Path(req.dest_dir).expanduser().resolve()
        if not dest_dir.exists() or not dest_dir.is_dir():
            raise HTTPException(status_code=400, detail="내보낼 대상 폴더를 찾을 수 없습니다.")
        if not os.access(dest_dir, os.W_OK):
            raise HTTPException(status_code=403, detail="선택한 폴더에 쓰기 권한이 없습니다.")

        if req.filename and req.filename.strip():
            raw_name = req.filename.strip()
            if "/" in raw_name or "\\" in raw_name or raw_name in (".", "..") or ".." in raw_name:
                raise HTTPException(status_code=400, detail="올바른 백업 파일 이름이 아닙니다.")
            clean_name = raw_name if raw_name.lower().endswith(".db") else f"{raw_name}.db"
        else:
            stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
            clean_name = f"dasfolio_{stamp}.db"

        target = (dest_dir / clean_name).resolve()
        active_db = Path(state.bootstrap.db_path).expanduser().resolve()
        reserved_db_paths = {
            active_db,
            Path(f"{active_db}-wal"),
            Path(f"{active_db}-shm"),
            Path(f"{active_db}-journal"),
        }
        if target in reserved_db_paths or target.parent != dest_dir:
            raise HTTPException(
                status_code=400,
                detail="현재 실행 중인 데이터베이스 파일 위치에는 직접 내보낼 수 없습니다. 다른 폴더나 파일명을 선택해 주세요.",
            )
        if target.exists():
            raise HTTPException(
                status_code=409,
                detail=f"이미 같은 이름의 파일이 존재합니다: {clean_name}. 다른 파일명을 입력해 주세요.",
            )

        def _do_export() -> int:
            import tempfile

            fd, tmp_str = tempfile.mkstemp(prefix=f".{clean_name}.", suffix=".export_tmp", dir=str(dest_dir))
            os.close(fd)
            tmp_path = Path(tmp_str)
            try:
                state.db.backup_to(tmp_path)
                Database.validate_backup_file(tmp_path)
                try:
                    os.link(tmp_path, target)
                except FileExistsError as exc:
                    raise HTTPException(
                        status_code=409,
                        detail=f"이미 같은 이름의 파일이 생성되었습니다: {clean_name}",
                    ) from exc
                finally:
                    if tmp_path.exists():
                        try:
                            tmp_path.unlink()
                        except OSError:
                            pass
                return target.stat().st_size
            except Exception:
                if tmp_path.exists():
                    try:
                        tmp_path.unlink()
                    except OSError:
                        pass
                raise

        try:
            size_bytes = await run_in_threadpool(_do_export)
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(status_code=500, detail=f"DB 백업 내보내기 실패: {exc}") from exc

        return {
            "ok": True,
            "path": str(target),
            "filename": clean_name,
            "size_bytes": size_bytes,
        }

    @app.post("/api/settings/restore", dependencies=[Depends(require_access), Depends(state.face_admission.change)])
    def restore_backup(req: RestoreBackupReq, request: Request) -> dict[str, Any]:
        _require_local_admin(request)
        src = Path(req.backup_path).expanduser().resolve()
        if not src.exists():
            raise HTTPException(status_code=404, detail="백업 파일을 찾을 수 없습니다.")

        # C4: Validate backup integrity & schema BEFORE stopping or modifying active DB
        try:
            Database.validate_backup_file(src)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        # Stop BOTH AI worker & indexer and verify complete quiesce
        if not state.ai_worker.stop_and_wait(timeout=10.0):
            raise HTTPException(
                status_code=409,
                detail="AI 분석 작업이 종료 대기 중입니다. 잠시 후 다시 시도해 주세요.",
            )
        idx_res = state.indexer.request_safe_eject(wait_timeout=10.0)
        if not idx_res.get("quiesced", False):
            raise HTTPException(
                status_code=409,
                detail="인덱서 작업이 완전히 종료되지 않아 복원을 보류했습니다.",
            )
        if not state.storage_coord.quiesce_and_wait(timeout=8.0, reason="restore"):
            state.storage_coord.resume()
            raise HTTPException(
                status_code=409,
                detail="모바일 미디어 스트림이 아직 종료되지 않아 복원을 보류했습니다.",
            )

        if not state.db.stop_background():
            state.storage_coord.resume()
            raise HTTPException(409, detail="사진 묶음 작업이 종료 대기 중입니다.")
        state.mobile_backup.stop()
        dest = Path(state.bootstrap.db_path).expanduser().resolve()
        tmp_restore = dest.with_suffix(".db.restore_tmp")
        rollback_bak = dest.with_suffix(".db.pre_restore.bak")
        backed_up = replaced = False

        try:
            shutil.copy2(src, tmp_restore)
            Database.validate_backup_file(tmp_restore)
            if dest.exists():
                state.db.backup_to(rollback_bak)
                backed_up = True
            os.replace(tmp_restore, dest)
            replaced = True
            for suffix in ("-wal", "-shm"):
                p = Path(str(dest) + suffix)
                if p.exists():
                    try:
                        p.unlink()
                    except OSError:
                        pass
            new_db = Database(dest)
        except Exception as exc:
            if tmp_restore.exists():
                try:
                    tmp_restore.unlink()
                except OSError:
                    pass
            # C4 automatic rollback if new DB failed to initialize after swap
            rollback_note = "원본 DB 유지"
            if replaced:
                if backed_up and rollback_bak.exists():
                    try:
                        shutil.copy2(rollback_bak, dest)
                        state.db = Database(dest)
                        rollback_note = "원본 자동 복구됨"
                    except Exception as rb_exc:
                        logger.exception("Restore rollback failed")
                        rollback_note = f"원본 자동 복구 실패({rb_exc}) — 백업 파일({rollback_bak.name})을 확인해 주세요"
                else:
                    rollback_note = "사전 백업이 없어 자동 복구하지 못했습니다"
            state.mobile_backup.update_db(state.db)
            state.storage_coord.resume()
            state.db.start_background(state)
            state.mobile_backup.start()
            raise HTTPException(status_code=500, detail=f"DB 복원 중 오류({rollback_note}): {exc}") from exc

        state.db = new_db
        state.indexer.update_dependencies(state.db, state.bootstrap)
        state.ai_worker.update_dependencies(state.db, state.bootstrap)
        state.mount_watcher.update_db(state.db)
        state.mobile_backup.update_db(state.db)
        state.mobile_security.bump_catalog_epoch()
        from .original_rotation import reconcile_pending_rotations
        reconcile_pending_rotations(state.db, storage_coord=state.storage_coord)
        state.storage_coord.resume()
        state.db.start_background(state)
        state.mobile_backup.start()
        threading.Thread(
            target=state.public_share.recover_orphaned_jobs,
            daemon=True,
            name="public-share-recovery",
        ).start()
        return {"ok": True, "restored_from": str(src), "rollback_backup": str(rollback_bak)}

    @app.post("/api/settings/clear-cache", dependencies=[Depends(require_access)])
    def clear_cache(request: Request, target: Literal["previews", "local_thumbs"] = "previews") -> dict[str, Any]:
        _require_local_admin(request)
        removed = 0
        settings = state.db.get_runtime_settings()

        def _safe_clear_webp_dir(d: Path) -> int:
            # C1: NEVER delete any files unless Dasfolio's managed cache marker exists
            if not d.exists() or not is_managed_cache_dir(d):
                return 0
            cnt = 0
            for p in d.rglob("*.webp"):
                try:
                    p.unlink()
                    cnt += 1
                except OSError:
                    pass
            return cnt

        if target == "local_thumbs":
            tdir = Path(state.bootstrap.local_thumb_dir).expanduser()
            removed += _safe_clear_webp_dir(tdir)
        else:
            pdir = Path(state.bootstrap.local_preview_dir).expanduser()
            removed += _safe_clear_webp_dir(pdir)
            with state.db.read() as conn:
                storages = [dict(r) for r in conn.execute("SELECT * FROM storages").fetchall()]
            for st in storages:
                is_online, root_abs, mount_path = resolve_storage_mount(st)
                if is_online:
                    st["status"] = "online"
                    st["root_abs_path"] = root_abs
                    st["last_mount_path"] = mount_path
                    cdir, _ = get_storage_preview_cache_dir(
                        st, pdir, "das", strict_das_readonly=settings.strict_das_readonly
                    )
                    removed += _safe_clear_webp_dir(cdir)
        return {"ok": True, "removed_files": removed}

    # -------------------- STORAGES --------------------
    @app.get("/api/storages", dependencies=[Depends(require_access)])
    def list_storages() -> dict[str, Any]:
        mounted = list_mounted_volumes()
        with state.db.read() as conn:
            rows = conn.execute(
                """
                SELECT s.*,
                    (SELECT COUNT(*) FROM media_items m WHERE m.storage_id = s.id AND m.is_missing = 0) AS item_count,
                    (SELECT COUNT(*) FROM media_items m WHERE m.storage_id = s.id AND m.media_type = 'raw' AND m.is_missing = 0) AS raw_count,
                    (SELECT COALESCE(SUM(file_size), 0) FROM media_items m WHERE m.storage_id = s.id AND m.is_missing = 0) AS total_bytes
                FROM storages s
                ORDER BY s.id ASC
                """
            ).fetchall()
        result = []
        for r in rows:
            d = dict(r)
            is_online, resolved_root, _ = resolve_storage_mount(d, mounted)
            d["status"] = "online" if is_online else "offline"
            d["root_abs_path"] = resolved_root
            d["exclude_patterns"] = json.loads(d.get("exclude_patterns_json") or "[]")
            result.append(d)
        return {"storages": result}

    @app.post("/api/storages", dependencies=[Depends(require_access)])
    def create_storage(req: StorageCreateReq, request: Request) -> dict[str, Any]:
        _require_local_admin(request)
        root = Path(req.root_abs_path).expanduser().resolve()
        if not root.exists() or not root.is_dir():
            raise HTTPException(status_code=400, detail=f"유효한 디렉토리가 아닙니다: {root}")
        validated_cache_dir: str | None = None
        if req.preview_cache_dir and req.preview_cache_dir.strip():
            with state.db.read() as conn:
                existing_roots = [
                    r["root_abs_path"]
                    for r in conn.execute("SELECT root_abs_path FROM storages").fetchall()
                ]
            try:
                safe_cache = validate_custom_cache_dir(
                    req.preview_cache_dir.strip(), [*existing_roots, str(root)]
                )
                if not state.db.get_runtime_settings().strict_das_readonly:
                    mark_managed_cache_dir(safe_cache)
                validated_cache_dir = str(safe_cache)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
        vol = get_volume_info_for_path(root)
        root_rel = compute_root_rel_path(root, vol.mount_point)
        from .mobile_backup import normalize_storage_backup_base_rel_path
        validated_backup_base = normalize_storage_backup_base_rel_path(
            req.mobile_backup_base_rel_path, root
        )
        now = utcnow_iso()
        with state.db.write() as conn:
            existing = conn.execute(
                "SELECT id FROM storages WHERE root_abs_path = ?", (str(root),)
            ).fetchone()
            if existing:
                raise HTTPException(status_code=409, detail="이미 등록된 경로입니다.")
            cur = conn.execute(
                """
                INSERT INTO storages (
                    name, volume_uuid, volume_name, root_rel_path, last_mount_path,
                    root_abs_path, preview_cache_dir, thumb_location, mobile_backup_base_rel_path,
                    exclude_patterns_json, status, auto_sync_enabled, last_seen_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'online', ?, ?, ?, ?)
                """,
                (
                    req.name.strip() or root.name,
                    vol.volume_uuid,
                    vol.volume_name,
                    root_rel,
                    vol.mount_point,
                    str(root),
                    validated_cache_dir,
                    req.thumb_location,
                    validated_backup_base,
                    json.dumps(req.exclude_patterns, ensure_ascii=False),
                    1 if req.auto_sync_enabled else 0,
                    now,
                    now,
                    now,
                ),
            )
            sid = int(cur.lastrowid)
        if req.start_scan_now and not state.indexer.is_running():
            state.indexer.start_scan(storage_id=sid, job_type="full_scan")
        state.broadcaster.publish(
            "storage_status",
            {"storage_id": sid, "name": req.name.strip() or root.name, "status": "online", "action": "created"},
        )
        return {"id": sid, "volume_uuid": vol.volume_uuid, "volume_name": vol.volume_name}

    @app.patch("/api/storages/{storage_id}", dependencies=[Depends(require_access)])
    def update_storage(storage_id: int, req: StorageUpdateReq, request: Request) -> dict[str, Any]:
        _require_local_admin(request)
        updates: list[str] = []
        params: list[Any] = []
        if req.name is not None:
            updates.append("name = ?")
            params.append(req.name.strip())
        if req.thumb_location is not None:
            updates.append("thumb_location = ?")
            params.append(req.thumb_location)
        if req.preview_cache_dir is not None:
            if req.preview_cache_dir.strip():
                with state.db.read() as conn:
                    existing_roots = [
                        r["root_abs_path"]
                        for r in conn.execute("SELECT root_abs_path FROM storages").fetchall()
                    ]
                try:
                    safe_cache = validate_custom_cache_dir(
                        req.preview_cache_dir.strip(), existing_roots
                    )
                    if not state.db.get_runtime_settings().strict_das_readonly:
                        mark_managed_cache_dir(safe_cache)
                    updates.append("preview_cache_dir = ?")
                    params.append(str(safe_cache))
                except ValueError as exc:
                    raise HTTPException(status_code=400, detail=str(exc)) from exc
            else:
                updates.append("preview_cache_dir = ?")
                params.append(None)
        if "mobile_backup_base_rel_path" in req.model_fields_set:
            from .mobile_backup import normalize_storage_backup_base_rel_path
            with state.db.read() as conn:
                st_row = conn.execute("SELECT * FROM storages WHERE id = ?", (storage_id,)).fetchone()
            if not st_row:
                raise HTTPException(status_code=404, detail="저장소를 찾을 수 없습니다.")
            is_online, resolved_root, _ = resolve_storage_mount(dict(st_row))
            root_path = Path(resolved_root).expanduser().resolve() if resolved_root else None
            raw_base = (req.mobile_backup_base_rel_path or "").strip()
            if raw_base and not is_online:
                raise HTTPException(409, detail="온라인 상태인 DAS 저장소에서만 기준 폴더를 지정할 수 있습니다.")
            normalized_base = normalize_storage_backup_base_rel_path(
                raw_base, root_path
            )
            updates.append("mobile_backup_base_rel_path = ?")
            params.append(normalized_base)
        if req.exclude_patterns is not None:
            updates.append("exclude_patterns_json = ?")
            params.append(json.dumps(req.exclude_patterns, ensure_ascii=False))
        if req.auto_sync_enabled is not None:
            updates.append("auto_sync_enabled = ?")
            params.append(1 if req.auto_sync_enabled else 0)
        if not updates:
            return {"ok": True}
        updates.append("updated_at = ?")
        params.append(utcnow_iso())
        params.append(storage_id)
        with state.db.write() as conn:
            conn.execute(f"UPDATE storages SET {', '.join(updates)} WHERE id = ?", params)
        state.broadcaster.publish(
            "storage_status",
            {"storage_id": storage_id, "action": "updated"},
        )
        return {"ok": True}

    @app.delete("/api/storages/{storage_id}", dependencies=[Depends(require_access)])
    def delete_storage(storage_id: int, request: Request) -> dict[str, Any]:
        _require_local_admin(request)
        was_running = state.indexer.is_running()
        if was_running:
            state.indexer.pause()
        vol_uuid: str | None = None
        with state.db.read() as conn:
            st_row = conn.execute(
                "SELECT volume_uuid FROM storages WHERE id = ?", (storage_id,)
            ).fetchone()
            if st_row and st_row["volume_uuid"]:
                vol_uuid = str(st_row["volume_uuid"])
        state.storage_coord.quiesce_and_wait(
            storage_id=storage_id, volume_uuid=vol_uuid, timeout=5.0, reason="delete_storage"
        )
        state.workspace_manager.quiesce_for_eject(
            owner_storage_id=storage_id, volume_key=vol_uuid, timeout=4.0
        )
        try:
            with state.db.write() as conn:
                del_ids = [
                    int(r["id"])
                    for r in conn.execute(
                        "SELECT id FROM media_items WHERE storage_id = ?", (storage_id,)
                    ).fetchall()
                ]
                conn.execute(
                    "DELETE FROM media_fts WHERE rowid IN (SELECT id FROM media_items WHERE storage_id = ?)",
                    (storage_id,),
                )
                conn.execute("DELETE FROM storages WHERE id = ?", (storage_id,))
                for mid in del_ids:
                    record_presence_event(
                        conn, media_id=mid, storage_id=storage_id, event_type="deleted"
                    )
                record_presence_event(
                    conn, media_id=0, storage_id=storage_id, event_type="storage_state"
                )
        finally:
            state.storage_coord.resume(storage_id=storage_id, volume_uuid=vol_uuid)
            if was_running:
                state.indexer.clear_quiesce()
        state.broadcaster.publish(
            "storage_status",
            {"storage_id": storage_id, "action": "deleted"},
        )
        return {"ok": True}

    @app.post("/api/storages/refresh", dependencies=[Depends(require_access)])
    def refresh_storages(request: Request) -> dict[str, Any]:
        _require_local_admin(request)
        state.storage_coord.resume()
        state.indexer.clear_quiesce()
        state.db.start_background(state)
        transitions = state.mount_watcher.check_once()
        return {"transitions": transitions}

    # -------------------- INDEXER & SSE --------------------
    @app.get("/api/indexer/status", dependencies=[Depends(require_access)])
    def get_indexer_status() -> dict[str, Any]:
        return state.indexer.get_status()

    @app.post("/api/indexer/start", dependencies=[Depends(require_access)])
    def start_indexer(req: IndexStartReq) -> dict[str, Any]:
        vol_uuid: str | None = None
        if req.storage_id is not None:
            with state.db.read() as conn:
                st_row = conn.execute(
                    "SELECT volume_uuid FROM storages WHERE id = ?", (req.storage_id,)
                ).fetchone()
                if st_row and st_row["volume_uuid"]:
                    vol_uuid = str(st_row["volume_uuid"])
        state.storage_coord.resume(storage_id=req.storage_id, volume_uuid=vol_uuid)
        state.db.start_background(state)
        return state.indexer.start_scan(
            storage_id=req.storage_id,
            job_type=req.job_type,
            retry_failed=req.retry_failed,
        )

    @app.post("/api/indexer/pause", dependencies=[Depends(require_access)])
    def pause_indexer() -> dict[str, Any]:
        return state.indexer.pause()

    @app.post("/api/indexer/resume", dependencies=[Depends(require_access)])
    def resume_indexer() -> dict[str, Any]:
        state.storage_coord.resume()
        state.db.start_background(state)
        return state.indexer.resume()

    @app.post("/api/indexer/safe-eject", dependencies=[Depends(require_access), Depends(state.face_admission.change)])
    def safe_eject(
        request: Request, req: SafeEjectReq | None = None
    ) -> dict[str, Any]:
        eject_volumes = bool(req and req.eject_volumes)
        target_storage_id = req.storage_id if req else None

        if eject_volumes and not _is_local_request(request):
            raise HTTPException(
                status_code=403,
                detail="디스크 자동 추출(eject)은 로컬 Mac 접속에서만 허용됩니다.",
            )

        # C2: Verify AI worker is FULLY stopped FIRST before ever marking indexer `safe_to_eject`!
        ai_stopped = state.ai_worker.stop_and_wait(timeout=10.0)
        if not ai_stopped:
            if state.indexer.is_running():
                state.indexer.pause()
            return {
                **state.indexer.get_status(),
                "quiesced": False,
                "eject_requested": eject_volumes,
                "ejected": [],
                "skipped_internal": [],
                "failed": [],
                "safe_to_unplug": False,
                "ai_stopped": False,
                "message": (
                    "⚠ AI 분석 작업이 아직 종료되지 않아 안전 분리를 보류했습니다. "
                    "잠시 후 다시 시도해 주세요."
                ),
            }

        if not state.db.stop_background():
            raise HTTPException(409, detail="사진 묶음 작업이 종료 대기 중입니다.")
        target_vol_uuid: str | None = None
        if target_storage_id is not None:
            with state.db.read() as conn:
                st_row = conn.execute(
                    "SELECT volume_uuid FROM storages WHERE id = ?",
                    (target_storage_id,),
                ).fetchone()
                if st_row and st_row["volume_uuid"]:
                    target_vol_uuid = str(st_row["volume_uuid"])
        # Drain mobile reads/uploads/SHA & personal workspaces BEFORE running indexer safe_eject (which runs WAL checkpoint)
        mobile_drained = state.storage_coord.quiesce_and_wait(
            storage_id=target_storage_id,
            volume_uuid=target_vol_uuid,
            timeout=8.0,
            reason="safe_eject",
        )
        ws_drained = state.workspace_manager.quiesce_for_eject(
            owner_storage_id=target_storage_id,
            volume_key=target_vol_uuid,
            timeout=6.0,
        )
        mobile_drained = mobile_drained and ws_drained
        idx_status = state.indexer.request_safe_eject(wait_timeout=12.0)
        quiesced = bool(idx_status.get("quiesced"))

        if not quiesced or not mobile_drained:
            state.db.start_background(state)
            state.storage_coord.resume(storage_id=target_storage_id, volume_uuid=target_vol_uuid)
            return {
                **idx_status,
                "quiesced": False,
                "eject_requested": eject_volumes,
                "ejected": [],
                "skipped_internal": [],
                "failed": [],
                "safe_to_unplug": False,
                "ai_stopped": True,
                "mobile_drained": mobile_drained,
                "message": (
                    "⚠ 진행 중인 디스크 또는 모바일 스트림 작업이 아직 종료되지 않아 안전 분리를 보류했습니다. "
                    "잠시 후 다시 시도해 주세요."
                ),
            }

        if not eject_volumes:
            return {
                **idx_status,
                "eject_requested": False,
                "tasks_quiesced": True,
                "volumes_ejected": False,
                "ejected": [],
                "skipped_internal": [],
                "failed": [],
                "safe_to_unplug": False,
                "ai_stopped": True,
                "message": "모든 인덱싱·AI 작업과 DB 체크포인트를 안전하게 멈췄습니다. 이제 Finder에서 DAS를 추출한 뒤 케이블을 분리하세요.",
            }

        with state.db.read() as conn:
            if target_storage_id is not None:
                storages = [
                    dict(r)
                    for r in conn.execute(
                        "SELECT * FROM storages WHERE id = ?", (target_storage_id,)
                    ).fetchall()
                ]
            else:
                storages = [
                    dict(r)
                    for r in conn.execute("SELECT * FROM storages ORDER BY id ASC").fetchall()
                ]

        mounted = list_mounted_volumes()
        ejected: list[dict[str, Any]] = []
        skipped_internal: list[dict[str, Any]] = []
        failed: list[dict[str, Any]] = []
        seen_mounts: set[str] = set()
        ejected_storage_ids: list[int] = []

        for st in storages:
            is_online, _root_abs, mount_path = resolve_storage_mount(st, mounted)
            if not is_online:
                continue
            if not is_external_volume_mount(mount_path):
                skipped_internal.append(
                    {
                        "storage_id": st["id"],
                        "storage_name": st["name"],
                        "mount_point": mount_path,
                        "reason": "내장 디스크 경로이므로 자동 추출에서 제외되었습니다.",
                    }
                )
                continue
            if mount_path in seen_mounts:
                ejected_storage_ids.append(st["id"])
                continue
            seen_mounts.add(mount_path)
            ok, detail = eject_external_volume(mount_path)
            if ok:
                ejected.append(
                    {
                        "storage_id": st["id"],
                        "storage_name": st["name"],
                        "mount_point": mount_path,
                        "detail": detail,
                    }
                )
                ejected_storage_ids.append(st["id"])
            else:
                failed.append(
                    {
                        "storage_id": st["id"],
                        "storage_name": st["name"],
                        "mount_point": mount_path,
                        "error": detail,
                    }
                )

        if ejected_storage_ids:
            now = utcnow_iso()
            with state.db.write() as conn:
                for sid in ejected_storage_ids:
                    conn.execute(
                        "UPDATE storages SET status = 'offline', updated_at = ? WHERE id = ?",
                        (now, sid),
                    )
            for ej in ejected:
                state.broadcaster.publish(
                    "storage_status",
                    {
                        "storage_id": ej["storage_id"],
                        "name": ej["storage_name"],
                        "status": "offline",
                    },
                )

        safe_to_unplug = len(failed) == 0
        if failed:
            names = ", ".join(f"{f['storage_name']}({f['error']})" for f in failed)
            msg = f"일부 DAS 추출이 보류되었습니다: {names}"
        elif ejected:
            names = ", ".join(e["storage_name"] for e in ejected)
            msg = f"✓ '{names}' 디스크 추출 완료! 이제 케이블을 뽑거나 전원을 꺼도 됩니다."
        else:
            msg = "✓ 모든 작업과 DB 체크포인트 정리 완료! (추출할 외장 /Volumes DAS가 없어 안전 일시정지만 수행했습니다.)"

        return {
            **idx_status,
            "eject_requested": True,
            "tasks_quiesced": True,
            "volumes_ejected": len(failed) == 0 and len(ejected) > 0,
            "ejected": ejected,
            "skipped_internal": skipped_internal,
            "failed": failed,
            "safe_to_unplug": safe_to_unplug,
            "message": msg,
        }

    @app.post("/api/indexer/cancel", dependencies=[Depends(require_access)])
    def cancel_indexer() -> dict[str, Any]:
        return state.indexer.cancel()

    @app.post("/api/system/prepare-shutdown", dependencies=[Depends(require_access), Depends(state.face_admission.change)])
    def prepare_shutdown(request: Request, force: bool = Query(default=False)) -> dict[str, Any]:
        """Gracefully quiesce workers, mobile reads, close SSE streams, and checkpoint SQLite WAL before SIGTERM."""
        _require_local_admin(request)
        if state._instance_id_enforced and not force:
            req_iid = (request.headers.get("X-Dasfolio-Instance-Id") or "").strip()
            if req_iid != state.instance_id:
                raise HTTPException(
                    status_code=409,
                    detail="다른 앱 인스턴스의 종료 요청이므로 이 서버는 종료 대기 상태로 전환하지 않습니다.",
                )
        mobile_drained = state.storage_coord.quiesce_and_wait(timeout=5.0, reason="prepare_shutdown")
        state.workspace_manager.stop_all(timeout=4.0)
        state.mobile_backup.stop()
        stacks_stopped = state.db.stop_background()
        closed_streams = state.broadcaster.close_all()
        ai_stopped = state.ai_worker.stop_and_wait(timeout=5.0)
        close_pet_vision_worker()
        idx_res = state.indexer.request_safe_eject(wait_timeout=6.0)
        # Safety watchdog: if SIGTERM never arrives within 20s, auto-resume so this server can never stay wedged.
        state.schedule_shutdown_watchdog(delay_sec=20.0)
        return {
            "ok": bool(stacks_stopped and mobile_drained and ai_stopped and idx_res.get("quiesced", False)),
            "closed_sse_streams": closed_streams,
            "mobile_drained": mobile_drained,
            "ai_stopped": ai_stopped,
            "indexer_quiesced": bool(idx_res.get("quiesced", False)),
        }

    @app.get("/api/mobile-backup/activity", dependencies=[Depends(require_access)])
    def mobile_backup_activity(limit: int = Query(50, ge=1, le=100)) -> dict[str, Any]:
        return state.mobile_backup.get_activity_snapshot(limit=limit)

    @app.post("/api/mobile-backup/sha-backfill/pause", dependencies=[Depends(require_access)])
    def pause_mobile_backup_sha_backfill() -> dict[str, Any]:
        return state.mobile_backup.pause_sha_backfill()

    @app.post("/api/mobile-backup/sha-backfill/resume", dependencies=[Depends(require_access)])
    def resume_mobile_backup_sha_backfill() -> dict[str, Any]:
        return state.mobile_backup.resume_sha_backfill()

    @app.get("/api/events", dependencies=[Depends(require_access)])
    async def sse_events(request: Request):
        loop = asyncio.get_running_loop()
        client_host = (request.client.host if request.client else None) or "unknown"
        max_sse_per_host = 3
        with state._sse_host_lock:
            host_list = state._sse_queues_by_host.setdefault(client_host, [])
            if len(host_list) >= max_sse_per_host:
                # HTTP 204 tells browsers' EventSource to stop auto-reconnecting
                # (prevents reconnect ping-pong storms and HTTP/1.1 6-socket exhaustion).
                return Response(status_code=204)
            q = state.broadcaster.subscribe(loop)
            host_list.append((loop, q))

        async def event_gen():
            try:
                if state.broadcaster.is_closed:
                    return
                # Immediately emit current indexer & AI status on connect (offload DB/FS I/O from event loop)
                idx_status = await run_in_threadpool(state.indexer.get_status)
                init_payload = {
                    "type": "indexer_status",
                    "data": idx_status,
                    "ts": utcnow_iso(),
                }
                yield f"data: {json.dumps(init_payload, ensure_ascii=False)}\n\n"
                ai_status = await run_in_threadpool(state.ai_worker.get_status)
                init_ai = {
                    "type": "ai_status",
                    "data": ai_status,
                    "ts": utcnow_iso(),
                }
                yield f"data: {json.dumps(init_ai, ensure_ascii=False)}\n\n"
                rt = await run_in_threadpool(state.db.get_runtime_settings)
                ready_status = await run_in_threadpool(
                    state.model_lifecycle.get_readiness,
                    rt.face_model_id,
                    rt.scene_model_id,
                    rt.geo_model_id,
                    rt.pet_model_id,
                )
                init_ready = {
                    "type": "ai_readiness",
                    "data": ready_status,
                    "ts": utcnow_iso(),
                }
                yield f"data: {json.dumps(init_ready, ensure_ascii=False)}\n\n"
                backup_status = await run_in_threadpool(state.mobile_backup.get_activity_snapshot)
                init_backup = {
                    "type": "mobile_backup_status",
                    "data": backup_status,
                    "ts": utcnow_iso(),
                }
                yield f"data: {json.dumps(init_backup, ensure_ascii=False)}\n\n"
                while not state.broadcaster.is_closed:
                    if await request.is_disconnected():
                        break
                    try:
                        msg = await asyncio.wait_for(q.get(), timeout=2.0)
                        if msg.get("type") == "__shutdown__":
                            yield f"data: {json.dumps({'type': 'server_shutdown', 'ts': utcnow_iso()})}\n\n"
                            break
                        if msg.get("type") == "__replaced__":
                            yield f"data: {json.dumps({'type': 'sse_replaced', 'ts': utcnow_iso()})}\n\n"
                            break
                        yield f"data: {json.dumps(msg, ensure_ascii=False)}\n\n"
                    except asyncio.TimeoutError:
                        yield ": keepalive\n\n"
            finally:
                state.broadcaster.unsubscribe(q)
                with state._sse_host_lock:
                    host_list = state._sse_queues_by_host.get(client_host)
                    if host_list is not None:
                        state._sse_queues_by_host[client_host] = [
                            pair for pair in host_list if pair[1] is not q
                        ]
                        if not state._sse_queues_by_host[client_host]:
                            state._sse_queues_by_host.pop(client_host, None)

        return StreamingResponse(
            event_gen(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    # -------------------- MEDIA QUERY, TIMELINE, RAW, DIRECTORIES --------------------
    @app.get("/api/media", dependencies=[Depends(require_access)])
    def query_media(
        q: str | None = None,
        storage_id: int | None = None,
        dir_path: str | None = None,
        media_type: str | None = None,  # photo | raw | video
        raw_ext: str | None = None,
        raw_pair_filter: str | None = None,  # paired | raw_only
        stack_pairs: bool = True,
        stack_similar: bool = False,
        tag_ids: str | None = None,  # comma-separated tag IDs
        tag_match: Literal["and", "or"] = "and",
        album_id: int | None = None,
        person_id: int | None = None,
        place_country: str | None = None,
        place_admin1: str | None = None,
        place_admin2: str | None = None,
        gps_source: str | None = None,  # exif | inferred_time | inferred_folder | ai_estimated | none
        min_lat: float | None = None,
        max_lat: float | None = None,
        min_lon: float | None = None,
        max_lon: float | None = None,
        year: int | None = None,
        month: int | None = None,
        camera_model: str | None = None,
        lens_model: str | None = None,
        favorite: bool | None = None,
        min_rating: int | None = None,
        pick_flag: str | None = None,
        include_hidden: bool = False,
        sort: Literal["newest", "oldest"] = "newest",
        cursor_captured_at: str | None = None,
        cursor_id: int | None = None,
        limit: int = Query(default=120, ge=1, le=500),
    ) -> dict[str, Any]:
        where, params = _build_media_filter_sql(
            q=q,
            storage_id=storage_id,
            dir_path=dir_path,
            media_type=media_type,
            raw_ext=raw_ext,
            raw_pair_filter=raw_pair_filter,
            stack_pairs=stack_pairs,
            tag_ids=tag_ids,
            tag_match=tag_match,
            album_id=album_id,
            person_id=person_id,
            place_country=place_country,
            place_admin1=place_admin1,
            place_admin2=place_admin2,
            gps_source=gps_source,
            min_lat=min_lat,
            max_lat=max_lat,
            min_lon=min_lon,
            max_lon=max_lon,
            year=year,
            month=month,
            camera_model=camera_model,
            lens_model=lens_model,
            favorite=favorite,
            min_rating=min_rating,
            pick_flag=pick_flag,
            include_hidden=include_hidden,
        )

        where_base_sql = " AND ".join(where)
        base_params = list(params)

        # Keyset pagination
        page_where = list(where)
        page_params = list(params)
        is_oldest = sort == "oldest"
        order_dir = "ASC" if is_oldest else "DESC"
        key = timeline_key(order_dir)
        if cursor_captured_at is not None and cursor_id is not None:
            cmp = ">" if is_oldest else "<"
            page_where.append(f"({key},m.id) {cmp} (?,?)")
            page_params.extend([cursor_captured_at, cursor_id])

        page_where_sql = " AND ".join(page_where)

        with state.db.read() as conn:
            st_rows = conn.execute("SELECT id, status FROM storages").fetchall()
            st_map = {int(r["id"]): r["status"] for r in st_rows}

            if stack_similar:
                cursor = (cursor_captured_at, cursor_id) if cursor_captured_at is not None and cursor_id is not None else None
                rows, total_count = state.db.photo_stacks.page(
                    conn, where_base_sql, base_params, order_dir, limit + 1, cursor=cursor
                )
            else:
                total_count = int(
                    conn.execute(
                        f"SELECT COUNT(*) FROM media_items m WHERE {where_base_sql}",
                        base_params,
                    ).fetchone()[0]
                )

                rows = conn.execute(
                    f"""
                    SELECT m.*, {key} AS timeline_key,
                           (SELECT COUNT(*) FROM media_items p WHERE p.pair_group_id = m.pair_group_id AND p.is_missing = 0) AS pair_count
                    FROM media_items m
                    WHERE {page_where_sql}
                    ORDER BY {key} {order_dir}, m.id {order_dir}
                    LIMIT ?
                    """,
                    (*page_params, limit + 1),
                ).fetchall()

            stacks_pending = stack_similar and state.db.photo_stacks.pending(conn)

        has_more = len(rows) > limit
        page_rows = rows[:limit]
        items = [_enrich_media_row(dict(r), st_map) for r in page_rows]

        next_cursor = None
        if has_more and items:
            last = items[-1]
            next_cursor = {
                "captured_at": page_rows[-1]["timeline_key"],
                "id": last["id"],
            }

        return {
            "items": items,
            "total": total_count,
            "stacks_pending": stacks_pending,
            "has_more": has_more,
            "next_cursor": next_cursor,
        }

    @app.get("/api/map/clusters", dependencies=[Depends(require_access)])
    def get_map_clusters(
        north: float | None = Query(default=None, ge=-90.0, le=90.0),
        south: float | None = Query(default=None, ge=-90.0, le=90.0),
        east: float | None = Query(default=None, ge=-180.0, le=180.0),
        west: float | None = Query(default=None, ge=-180.0, le=180.0),
        zoom: float = Query(default=2.0, ge=0.0, le=22.0),
        year: int | None = None,
        gps_source: str | None = None,
        media_type: str | None = None,
        favorite: bool | None = None,
        pick_flag: str | None = None,
        stack_pairs: bool = True,
    ) -> dict[str, Any]:
        """Viewport-aware grid-clustered map pins + summary stats + heatmap points."""
        base_where, base_params = _build_media_filter_sql(
            media_type=media_type,
            stack_pairs=stack_pairs,
            gps_source=gps_source if gps_source != "none" else None,
            year=year,
            favorite=favorite,
            pick_flag=pick_flag,
        )
        base_where.append("m.gps_lat IS NOT NULL AND m.gps_lon IS NOT NULL")
        base_sql = " AND ".join(base_where)

        vp_where = list(base_where)
        vp_params = list(base_params)
        if north is not None and south is not None:
            vp_where.append("m.gps_lat BETWEEN ? AND ?")
            vp_params.extend([float(min(south, north)), float(max(south, north))])
        if east is not None and west is not None:
            lo, hi = float(west), float(east)
            if lo <= hi:
                vp_where.append("m.gps_lon BETWEEN ? AND ?")
                vp_params.extend([lo, hi])
            else:
                vp_where.append("(m.gps_lon >= ? OR m.gps_lon <= ?)")
                vp_params.extend([lo, hi])
        vp_sql = " AND ".join(vp_where)

        # Adaptive grid cell size in degrees based on zoom level
        # z=1 -> ~14 deg, z=4 -> ~2.0 deg, z=8 -> ~0.12 deg, z=12 -> ~0.008 deg, z=16 -> ~0.0005 deg
        cell_deg = max(0.00035, 32.0 / (2.0 ** max(0.0, zoom)))
        heat_deg = max(0.0003, cell_deg / 3.0)

        with state.db.read() as conn:
            # 1. Global summary for current non-viewport filters
            sum_row = conn.execute(
                f"""
                SELECT
                    COUNT(*) AS total_geotagged,
                    COUNT(DISTINCT NULLIF(TRIM(COALESCE(m.place_country, '')), '')) AS country_count,
                    COUNT(DISTINCT NULLIF(TRIM(COALESCE(m.place_country, '') || '|' || COALESCE(NULLIF(m.place_admin1, ''), COALESCE(m.place_admin2, ''))), '|')) AS city_count,
                    SUM(CASE WHEN m.gps_source IN ('exif', 'inferred_time') OR m.gps_source IS NULL THEN 1 ELSE 0 END) AS exif_count,
                    SUM(CASE WHEN m.gps_source = 'inferred_folder' THEN 1 ELSE 0 END) AS folder_count,
                    SUM(CASE WHEN m.gps_source = 'ai_estimated' THEN 1 ELSE 0 END) AS ai_count,
                    MIN(m.gps_lat) AS min_lat,
                    MAX(m.gps_lat) AS max_lat,
                    MIN(m.gps_lon) AS min_lon,
                    MAX(m.gps_lon) AS max_lon
                FROM media_items m
                WHERE {base_sql}
                """,
                base_params,
            ).fetchone()

            top_country_rows = conn.execute(
                f"""
                SELECT
                    m.place_country AS country,
                    COUNT(*) AS count,
                    AVG(m.gps_lat) AS lat,
                    AVG(m.gps_lon) AS lon,
                    MIN(m.gps_lat) AS min_lat,
                    MAX(m.gps_lat) AS max_lat,
                    MIN(m.gps_lon) AS min_lon,
                    MAX(m.gps_lon) AS max_lon,
                    MAX(CASE WHEN m.favorite = 1 THEN m.id ELSE 0 END) AS fav_id,
                    MAX(m.id) AS any_id
                FROM media_items m
                WHERE {base_sql}
                  AND m.place_country IS NOT NULL AND TRIM(m.place_country) != ''
                GROUP BY m.place_country
                ORDER BY count DESC
                LIMIT 24
                """,
                base_params,
            ).fetchall()

            year_rows = conn.execute(
                """
                SELECT m.capture_year AS year, COUNT(*) AS count
                FROM media_items m
                WHERE m.is_missing = 0 AND m.hidden = 0 AND m.index_stage = 'geocoded'
                  AND m.index_error IS NULL AND m.gps_lat IS NOT NULL AND m.gps_lon IS NOT NULL
                  AND m.capture_year IS NOT NULL AND m.date_source IS NOT 'mtime'
                GROUP BY m.capture_year
                ORDER BY m.capture_year DESC
                """
            ).fetchall()

            # 2. Viewport grid clusters (capped at 140 largest clusters so DOM markers stay 60fps)
            cluster_rows = conn.execute(
                f"""
                SELECT
                    CAST(FLOOR(m.gps_lat / ?) AS INTEGER) AS gx,
                    CAST(FLOOR(m.gps_lon / ?) AS INTEGER) AS gy,
                    COUNT(*) AS count,
                    AVG(m.gps_lat) AS lat,
                    AVG(m.gps_lon) AS lon,
                    MIN(m.gps_lat) AS min_lat,
                    MAX(m.gps_lat) AS max_lat,
                    MIN(m.gps_lon) AS min_lon,
                    MAX(m.gps_lon) AS max_lon,
                    MAX(CASE WHEN m.favorite = 1 AND m.thumb_rel_path IS NOT NULL THEN m.id ELSE 0 END) AS fav_cover_id,
                    MAX(CASE WHEN m.pick_flag = 'pick' AND m.thumb_rel_path IS NOT NULL THEN m.id ELSE 0 END) AS pick_cover_id,
                    MAX(CASE WHEN m.thumb_rel_path IS NOT NULL THEN m.id ELSE 0 END) AS thumb_cover_id,
                    MAX(m.id) AS any_id,
                    SUM(CASE WHEN m.gps_source IN ('exif', 'inferred_time') OR m.gps_source IS NULL THEN 1 ELSE 0 END) AS exif_count,
                    SUM(CASE WHEN m.gps_source = 'inferred_folder' THEN 1 ELSE 0 END) AS folder_count,
                    SUM(CASE WHEN m.gps_source = 'ai_estimated' THEN 1 ELSE 0 END) AS ai_count
                FROM media_items m
                WHERE {vp_sql}
                GROUP BY gx, gy
                ORDER BY count DESC
                LIMIT 140
                """,
                (cell_deg, cell_deg, *vp_params),
            ).fetchall()

            # Fetch place labels for cover media IDs in a single indexed lookup
            cover_ids: list[int] = []
            for r in cluster_rows:
                cid = int(r["fav_cover_id"] or r["pick_cover_id"] or r["thumb_cover_id"] or r["any_id"])
                cover_ids.append(cid)

            cover_meta: dict[int, dict[str, Any]] = {}
            if cover_ids:
                ph = ",".join("?" for _ in cover_ids)
                for mr in conn.execute(
                    f"""
                    SELECT id, place_country, place_admin1, place_admin2, place_locality,
                           place_display, captured_at, filename
                    FROM media_items
                    WHERE id IN ({ph})
                    """,
                    cover_ids,
                ).fetchall():
                    cover_meta[int(mr["id"])] = dict(mr)

            # 3. Finer-grained heatmap density points (up to 800 points for WebGL heatmap layer)
            heat_rows = conn.execute(
                f"""
                SELECT
                    AVG(m.gps_lat) AS lat,
                    AVG(m.gps_lon) AS lon,
                    COUNT(*) AS weight
                FROM media_items m
                WHERE {vp_sql}
                GROUP BY CAST(FLOOR(m.gps_lat / ?) AS INTEGER), CAST(FLOOR(m.gps_lon / ?) AS INTEGER)
                ORDER BY weight DESC
                LIMIT 800
                """,
                (*vp_params, heat_deg, heat_deg),
            ).fetchall()

        clusters: list[dict[str, Any]] = []
        viewport_photos = 0
        for r in cluster_rows:
            cnt = int(r["count"])
            viewport_photos += cnt
            cid = int(r["fav_cover_id"] or r["pick_cover_id"] or r["thumb_cover_id"] or r["any_id"])
            meta = cover_meta.get(cid, {})
            exif_c = int(r["exif_count"] or 0)
            folder_c = int(r["folder_count"] or 0)
            ai_c = int(r["ai_count"] or 0)
            if exif_c >= folder_c and exif_c >= ai_c and exif_c > 0:
                primary_src = "exif"
            elif folder_c >= ai_c and folder_c > 0:
                primary_src = "inferred_folder"
            else:
                primary_src = "ai_estimated"

            label_parts = [
                p
                for p in (
                    meta.get("place_admin2") or meta.get("place_admin1"),
                    meta.get("place_country"),
                )
                if p
            ]
            # Avoid duplicate when admin1 == country
            if len(label_parts) == 2 and label_parts[0] == label_parts[1]:
                label_parts = [label_parts[0]]
            place_label = (
                f"{meta.get('place_country')} · {meta.get('place_admin1') or meta.get('place_admin2')}"
                if meta.get("place_country") and (meta.get("place_admin1") or meta.get("place_admin2"))
                else (meta.get("place_display") or meta.get("place_country") or f"{float(r['lat']):.2f}, {float(r['lon']):.2f}")
            )

            clusters.append(
                {
                    "id": f"{r['gx']}_{r['gy']}",
                    "lat": round(float(r["lat"]), 6),
                    "lon": round(float(r["lon"]), 6),
                    "min_lat": round(float(r["min_lat"]), 6),
                    "max_lat": round(float(r["max_lat"]), 6),
                    "min_lon": round(float(r["min_lon"]), 6),
                    "max_lon": round(float(r["max_lon"]), 6),
                    "count": cnt,
                    "cover_media_id": cid,
                    "thumb_url": f"/api/media/{cid}/thumb",
                    "place_label": place_label,
                    "place_country": meta.get("place_country"),
                    "place_admin1": meta.get("place_admin1"),
                    "place_admin2": meta.get("place_admin2"),
                    "primary_gps_source": primary_src,
                    "exif_count": exif_c,
                    "folder_count": folder_c,
                    "ai_count": ai_c,
                }
            )

        top_countries = [
            {
                "country": r["country"],
                "count": int(r["count"]),
                "lat": round(float(r["lat"]), 5),
                "lon": round(float(r["lon"]), 5),
                "min_lat": round(float(r["min_lat"]), 5),
                "max_lat": round(float(r["max_lat"]), 5),
                "min_lon": round(float(r["min_lon"]), 5),
                "max_lon": round(float(r["max_lon"]), 5),
                "cover_media_id": int(r["fav_id"] or r["any_id"]),
            }
            for r in top_country_rows
        ]

        heatmap_points = [
            {
                "lat": round(float(r["lat"]), 5),
                "lon": round(float(r["lon"]), 5),
                "weight": int(r["weight"]),
            }
            for r in heat_rows
        ]

        bounds = None
        if sum_row and sum_row["min_lat"] is not None:
            bounds = {
                "min_lat": round(float(sum_row["min_lat"]), 5),
                "max_lat": round(float(sum_row["max_lat"]), 5),
                "min_lon": round(float(sum_row["min_lon"]), 5),
                "max_lon": round(float(sum_row["max_lon"]), 5),
            }

        return {
            "clusters": clusters,
            "heatmap_points": heatmap_points,
            "summary": {
                "total_geotagged": int((sum_row["total_geotagged"] if sum_row else 0) or 0),
                "viewport_photos": viewport_photos,
                "country_count": int((sum_row["country_count"] if sum_row else 0) or 0),
                "city_count": int((sum_row["city_count"] if sum_row else 0) or 0),
                "exif_count": int((sum_row["exif_count"] if sum_row else 0) or 0),
                "folder_count": int((sum_row["folder_count"] if sum_row else 0) or 0),
                "ai_count": int((sum_row["ai_count"] if sum_row else 0) or 0),
                "bounds": bounds,
                "top_countries": top_countries,
                "years": [{"year": int(r["year"]), "count": int(r["count"])} for r in year_rows],
            },
        }

    @app.get("/api/timeline/buckets", dependencies=[Depends(require_access)])
    def timeline_buckets(
        q: str | None = None,
        storage_id: int | None = None,
        dir_path: str | None = None,
        media_type: str | None = None,
        raw_ext: str | None = None,
        raw_pair_filter: str | None = None,
        stack_pairs: bool = True,
        tag_ids: str | None = None,
        tag_match: Literal["and", "or"] = "and",
        album_id: int | None = None,
        person_id: int | None = None,
        place_country: str | None = None,
        place_admin1: str | None = None,
        place_admin2: str | None = None,
        gps_source: str | None = None,
        min_lat: float | None = None,
        max_lat: float | None = None,
        min_lon: float | None = None,
        max_lon: float | None = None,
        camera_model: str | None = None,
        lens_model: str | None = None,
        favorite: bool | None = None,
        min_rating: int | None = None,
        pick_flag: str | None = None,
        include_hidden: bool = False,
        sort: Literal["newest", "oldest"] = "newest",
    ) -> dict[str, Any]:
        where, params = _build_media_filter_sql(
            q=q,
            storage_id=storage_id,
            dir_path=dir_path,
            media_type=media_type,
            raw_ext=raw_ext,
            raw_pair_filter=raw_pair_filter,
            stack_pairs=stack_pairs,
            tag_ids=tag_ids,
            tag_match=tag_match,
            album_id=album_id,
            person_id=person_id,
            place_country=place_country,
            place_admin1=place_admin1,
            place_admin2=place_admin2,
            gps_source=gps_source,
            min_lat=min_lat,
            max_lat=max_lat,
            min_lon=min_lon,
            max_lon=max_lon,
            year=None,
            month=None,
            camera_model=camera_model,
            lens_model=lens_model,
            favorite=favorite,
            min_rating=min_rating,
            pick_flag=pick_flag,
            include_hidden=include_hidden,
        )
        where.append("m.capture_year IS NOT NULL")
        where.append("m.date_source IS NOT 'mtime'")
        order_dir = "ASC" if sort == "oldest" else "DESC"
        where_sql = " AND ".join(where)
        with state.db.read() as conn:
            rows = conn.execute(
                f"""
                SELECT m.capture_year AS year, m.capture_month AS month, COUNT(*) AS count
                FROM media_items m
                WHERE {where_sql}
                GROUP BY m.capture_year, m.capture_month
                ORDER BY m.capture_year {order_dir}, m.capture_month {order_dir}
                """,
                params,
            ).fetchall()
        return {"buckets": [dict(r) for r in rows]}

    @app.get("/api/media/{media_id}/similar", dependencies=[Depends(require_access)])
    def similar_photos(media_id: int) -> list[dict]:
        with state.db.read() as conn:
            return state.db.photo_stacks.details(conn, media_id)

    @app.get("/api/media/{media_id}", dependencies=[Depends(require_access)])
    def get_media_detail(media_id: int) -> dict[str, Any]:
        with state.db.read() as conn:
            row = conn.execute(
                "SELECT * FROM media_items WHERE id = ?", (media_id,)
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="미디어를 찾을 수 없습니다.")
            st = conn.execute(
                "SELECT * FROM storages WHERE id = ?", (row["storage_id"],)
            ).fetchone()
            st_map = {int(st["id"]): st["status"]} if st else {}
            item = _enrich_media_row(dict(row), st_map)
            item["storage_name"] = st["name"] if st else ""

            tags = [
                dict(r)
                for r in conn.execute(
                    """
                    SELECT t.id, t.name, t.category, mt.source, mt.confidence
                    FROM tags t
                    JOIN media_tags mt ON mt.tag_id = t.id
                    WHERE mt.media_id = ?
                    ORDER BY t.category, t.name
                    """,
                    (media_id,),
                ).fetchall()
            ]
            albums = [
                {
                    "id": r["id"],
                    "name": r["name"],
                    "is_cover": bool(r["is_cover"]),
                }
                for r in conn.execute(
                    """
                    SELECT a.id, a.name,
                           CASE WHEN a.cover_media_id = ? THEN 1 ELSE 0 END AS is_cover
                    FROM albums a
                    JOIN album_items ai ON ai.album_id = a.id
                    WHERE ai.media_id = ?
                    """,
                    (media_id, media_id),
                ).fetchall()
            ]
            siblings = []
            if row["pair_group_id"]:
                sib_rows = conn.execute(
                    """
                    SELECT id, filename, ext, media_type, file_size
                    FROM media_items
                    WHERE pair_group_id = ? AND id != ? AND is_missing = 0
                    """,
                    (row["pair_group_id"], media_id),
                ).fetchall()
                siblings = [dict(r) for r in sib_rows]

            face_rows = conn.execute(
                """
                SELECT f.id, COALESCE(f.entity_type, 'person') AS entity_type,
                       f.bbox_x, f.bbox_y, f.bbox_w, f.bbox_h,
                       f.crop_source, f.has_landmarks,
                       f.det_score, f.blur_score, f.pose_yaw, f.quality_pass,
                       f.person_id, p.name AS person_name,
                       f.match_state, f.match_score, f.margin_score
                FROM face_detections f
                LEFT JOIN people p ON p.id = f.person_id
                WHERE f.media_id = ? AND f.match_state != 'ignored'
                ORDER BY f.bbox_x ASC
                """,
                (media_id,),
            ).fetchall()
            faces = [
                {**dict(fr), "crop_url": f"/api/ai/faces/{fr['id']}/crop"}
                for fr in face_rows
            ]

        item["tags"] = tags
        item["albums"] = albums
        item["pair_siblings"] = siblings
        item["faces"] = faces
        return item

    @app.patch("/api/media/{media_id}", dependencies=[Depends(require_access)])
    def patch_media(media_id: int, req: MediaUpdateReq) -> dict[str, Any]:
        updates: list[str] = []
        params: list[Any] = []
        if req.favorite is not None:
            updates.append("favorite = ?")
            params.append(1 if req.favorite else 0)
        if req.rating is not None:
            updates.append("rating = ?")
            params.append(req.rating)
        if req.pick_flag is not None:
            updates.append("pick_flag = ?")
            params.append(req.pick_flag)
        if req.hidden is not None:
            updates.append("hidden = ?")
            params.append(1 if req.hidden else 0)
        if req.exclude_from_cover is not None:
            updates.append("exclude_from_cover = ?")
            params.append(1 if req.exclude_from_cover else 0)
        if not updates:
            return {"ok": True}
        updates.append("updated_at = ?")
        params.append(utcnow_iso())
        params.append(media_id)
        with state.db.write() as conn:
            conn.execute(f"UPDATE media_items SET {', '.join(updates)} WHERE id = ?", params)
            if req.exclude_from_cover is True:
                conn.execute(
                    "UPDATE albums SET cover_media_id = NULL WHERE cover_media_id = ?",
                    (media_id,),
                )
        return {"ok": True}

    @app.post("/api/media/{media_id}/rotate", dependencies=[Depends(_require_public_share_guard)])
    def rotate_media(media_id: int, req: RotateMediaReq) -> dict[str, Any]:
        from .original_rotation import rotate_media_original

        res = rotate_media_original(state, media_id, req.degrees, client_id="desktop")
        return {
            "ok": True,
            "degrees": res["cw_degrees"],
            "cache_refreshed": bool(res.get("cache_refreshed", True)),
            "item": get_media_detail(media_id),
        }

    @app.post("/api/media/batch", dependencies=[Depends(require_access)])
    def batch_update_media(req: BatchMediaReq) -> dict[str, Any]:
        if not req.media_ids:
            return {"updated": 0}
        now = utcnow_iso()
        with state.db.write() as conn:
            ph = ",".join("?" for _ in req.media_ids)
            updates: list[str] = []
            params: list[Any] = []
            if req.favorite is not None:
                updates.append("favorite = ?")
                params.append(1 if req.favorite else 0)
            if req.rating is not None:
                updates.append("rating = ?")
                params.append(req.rating)
            if req.pick_flag is not None:
                updates.append("pick_flag = ?")
                params.append(req.pick_flag)
            if req.hidden is not None:
                updates.append("hidden = ?")
                params.append(1 if req.hidden else 0)
            if req.exclude_from_cover is not None:
                updates.append("exclude_from_cover = ?")
                params.append(1 if req.exclude_from_cover else 0)
            if updates:
                updates.append("updated_at = ?")
                params.append(now)
                conn.execute(
                    f"UPDATE media_items SET {', '.join(updates)} WHERE id IN ({ph})",
                    (*params, *req.media_ids),
                )
                if req.exclude_from_cover is True:
                    conn.execute(
                        f"UPDATE albums SET cover_media_id = NULL WHERE cover_media_id IN ({ph})",
                        (*req.media_ids,),
                    )

            for tag_name in req.add_tags:
                if not tag_name.strip():
                    continue
                for mid in req.media_ids:
                    state.db.attach_tag(conn, mid, tag_name.strip(), "user", "user", 1.0)

            if req.remove_tag_ids:
                tph = ",".join("?" for _ in req.remove_tag_ids)
                conn.execute(
                    f"DELETE FROM media_tags WHERE media_id IN ({ph}) AND tag_id IN ({tph})",
                    (*req.media_ids, *req.remove_tag_ids),
                )

            if req.add_album_id is not None:
                conn.executemany(
                    "INSERT OR IGNORE INTO album_items (album_id, media_id, added_at) VALUES (?, ?, ?)",
                    [(req.add_album_id, mid, now) for mid in req.media_ids],
                )
            if req.remove_album_id is not None:
                conn.execute(
                    f"DELETE FROM album_items WHERE album_id = ? AND media_id IN ({ph})",
                    (req.remove_album_id, *req.media_ids),
                )
                conn.execute(
                    f"UPDATE albums SET cover_media_id = NULL WHERE id = ? AND cover_media_id IN ({ph})",
                    (req.remove_album_id, *req.media_ids),
                )

            if req.add_tags or req.remove_tag_ids:
                for mid in req.media_ids:
                    state.db.refresh_fts_for_media(conn, mid)

        return {"updated": len(req.media_ids)}

    @app.delete("/api/media/{media_id}/ai-location", dependencies=[Depends(require_access)])
    def dismiss_ai_location(media_id: int) -> dict[str, Any]:
        """Clear an AI-estimated or folder-inferred location on a photo."""
        now = utcnow_iso()
        with state.db.write() as conn:
            row = conn.execute(
                "SELECT id, gps_source FROM media_items WHERE id = ?",
                (media_id,),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="미디어를 찾을 수 없습니다.")
            src = row["gps_source"]
            if src not in ("ai_estimated", "inferred_folder"):
                raise HTTPException(
                    status_code=400,
                    detail="AI 추정 또는 폴더 추정 위치가 아닌 항목은 삭제할 수 없습니다.",
                )
            conn.execute(
                """
                UPDATE media_items SET
                    gps_lat = NULL, gps_lon = NULL, gps_source = NULL, gps_confidence = NULL,
                    place_country = NULL, place_admin1 = NULL, place_admin2 = NULL,
                    place_locality = NULL, place_display = NULL, place_aliases_en = NULL,
                    updated_at = ?
                WHERE id = ? AND gps_source = ?
                """,
                (now, media_id, src),
            )
            conn.execute(
                "DELETE FROM media_tags WHERE media_id = ? AND source = ?",
                (media_id, src),
            )
            if src == "ai_estimated":
                conn.execute(
                    """
                    INSERT INTO ai_media_state (media_id, geoclip_stage, updated_at)
                    VALUES (?, 'rejected', ?)
                    ON CONFLICT(media_id) DO UPDATE SET
                        geoclip_stage = 'rejected',
                        updated_at = excluded.updated_at
                    """,
                    (media_id, now),
                )
            state.db.refresh_fts_for_media(conn, media_id)
        return {"ok": True, "media_id": media_id, "cleared_source": src}

    @app.post("/api/locations/infer-folders", dependencies=[Depends(require_access)])
    def infer_locations_from_folders(storage_id: int | None = None) -> dict[str, Any]:
        """Run Tier-3 folder-based location inference (same-folder EXIF consensus + folder-name places)."""
        stats = run_folder_location_inference(state.db, storage_id=storage_id)
        return {"ok": True, **stats}

    @app.delete("/api/ai/geo/clear", dependencies=[Depends(require_access)])
    def clear_all_ai_locations(include_folder: bool = False) -> dict[str, Any]:
        """Clear all GeoCLIP AI-estimated locations (and optionally folder-inferred ones) while preserving EXIF & time-interpolated GPS."""
        sources = ("ai_estimated", "inferred_folder") if include_folder else ("ai_estimated",)
        ph = ",".join("?" for _ in sources)
        now = utcnow_iso()
        with state.db.write() as conn:
            mids = [
                int(r["id"])
                for r in conn.execute(
                    f"SELECT id FROM media_items WHERE gps_source IN ({ph})",
                    sources,
                ).fetchall()
            ]
            if mids:
                conn.execute(
                    f"""
                    UPDATE media_items SET
                        gps_lat = NULL, gps_lon = NULL, gps_source = NULL, gps_confidence = NULL,
                        place_country = NULL, place_admin1 = NULL, place_admin2 = NULL,
                        place_locality = NULL, place_display = NULL, place_aliases_en = NULL,
                        updated_at = ?
                    WHERE gps_source IN ({ph})
                    """,
                    (now, *sources),
                )
                conn.execute(
                    f"DELETE FROM media_tags WHERE source IN ({ph})",
                    sources,
                )
                for mid in mids:
                    state.db.refresh_fts_for_media(conn, mid)
            conn.execute(
                "UPDATE ai_media_state SET geoclip_stage = 'pending' WHERE geoclip_stage != 'rejected'"
            )
        return {"ok": True, "cleared": len(mids)}

    # -------------------- SHARED LIBRARY AGGREGATES & DASHBOARD --------------------
    def _get_library_aggregates() -> dict[str, Any]:
        """Single-scan aggregation of core library stats shared by /api/dashboard and /api/facets."""
        def _compute() -> dict[str, Any]:
            from collections import Counter

            total = total_bytes = photo_c = photo_b = raw_c = raw_b = video_c = video_b = 0
            indexed_ok = place_tagged = gps_exif = gps_inf = gps_fold = gps_ai = 0
            fav_c = rated_c = pick_c = reject_c = raw_paired = 0
            by_year_map: dict[int, list[int]] = {}
            by_raw_ext_map: dict[str, list[int]] = {}
            places_counter: Counter[tuple[Any, Any, Any]] = Counter()
            cameras_counter: Counter[str] = Counter()
            lenses_counter: Counter[str] = Counter()

            with state.db.read() as conn:
                cur = conn.execute(
                    """
                    SELECT media_type, file_size, index_stage, index_error,
                           place_country, place_admin1, place_admin2, gps_source,
                           favorite, rating, pick_flag, pair_group_id,
                           capture_year, date_source, ext, camera_model, lens_model
                    FROM media_items
                    WHERE is_missing = 0 AND hidden = 0
                    """
                )
                for (
                    mt, fsz, stage, err, pc, pa1, pa2, gsrc,
                    fav, rat, pflag, pg, cy, dsrc, ext, cam, lens,
                ) in cur:
                    total += 1
                    fsz_i = int(fsz or 0)
                    total_bytes += fsz_i
                    if mt == "photo":
                        photo_c += 1
                        photo_b += fsz_i
                    elif mt == "raw":
                        raw_c += 1
                        raw_b += fsz_i
                        if pg is not None:
                            raw_paired += 1
                        if ext is not None:
                            entry = by_raw_ext_map.get(ext)
                            if entry is None:
                                by_raw_ext_map[ext] = [1, fsz_i]
                            else:
                                entry[0] += 1
                                entry[1] += fsz_i
                    elif mt == "video":
                        video_c += 1
                        video_b += fsz_i

                    if stage == "geocoded" and err is None:
                        indexed_ok += 1
                    if pc is not None:
                        place_tagged += 1
                        places_counter[(pc, pa1, pa2)] += 1
                    if gsrc == "exif":
                        gps_exif += 1
                    elif gsrc == "inferred_time":
                        gps_inf += 1
                    elif gsrc == "inferred_folder":
                        gps_fold += 1
                    elif gsrc == "ai_estimated":
                        gps_ai += 1
                    if fav == 1:
                        fav_c += 1
                    if rat and rat > 0:
                        rated_c += 1
                    if pflag == "pick":
                        pick_c += 1
                    elif pflag == "reject":
                        reject_c += 1
                    if cy is not None and dsrc != "mtime":
                        cy_i = int(cy)
                        y = by_year_map.get(cy_i)
                        if y is None:
                            by_year_map[cy_i] = [
                                1,
                                1 if mt == "photo" else 0,
                                1 if mt == "raw" else 0,
                                1 if mt == "video" else 0,
                                fsz_i,
                            ]
                        else:
                            y[0] += 1
                            if mt == "photo":
                                y[1] += 1
                            elif mt == "raw":
                                y[2] += 1
                            elif mt == "video":
                                y[3] += 1
                            y[4] += fsz_i
                    if cam and cam.strip():
                        cameras_counter[cam] += 1
                    if lens and lens.strip():
                        lenses_counter[lens] += 1

            by_year_asc = [
                {
                    "year": yr,
                    "total": vals[0],
                    "photo_count": vals[1],
                    "raw_count": vals[2],
                    "video_count": vals[3],
                    "total_bytes": vals[4],
                }
                for yr, vals in sorted(by_year_map.items())
            ]
            years_desc = [
                {"year": yr, "count": vals[0]}
                for yr, vals in sorted(by_year_map.items(), reverse=True)
            ]
            by_raw_ext = [
                {"ext": ext, "count": vals[0], "total_bytes": vals[1]}
                for ext, vals in sorted(by_raw_ext_map.items(), key=lambda kv: (-kv[1][0], kv[0]))[:8]
            ]
            all_places = [
                {"country": k[0], "admin1": k[1], "admin2": k[2], "count": cnt}
                for k, cnt in sorted(places_counter.items(), key=lambda kv: -kv[1])
            ]
            all_cameras = [
                {"camera_model": k, "count": cnt}
                for k, cnt in sorted(cameras_counter.items(), key=lambda kv: -kv[1])
            ]
            all_lenses = [
                {"lens_model": k, "count": cnt}
                for k, cnt in sorted(lenses_counter.items(), key=lambda kv: -kv[1])
            ]

            return {
                "overview_base": {
                    "total_items": total,
                    "total_bytes": total_bytes,
                    "photo_count": photo_c,
                    "photo_bytes": photo_b,
                    "raw_count": raw_c,
                    "raw_bytes": raw_b,
                    "video_count": video_c,
                    "video_bytes": video_b,
                    "indexed_ok": indexed_ok,
                    "place_tagged": place_tagged,
                    "gps_exif_count": gps_exif,
                    "gps_inferred_count": gps_inf,
                    "gps_folder_count": gps_fold,
                    "gps_ai_estimated_count": gps_ai,
                    "favorite_count": fav_c,
                    "rated_count": rated_c,
                    "pick_count": pick_c,
                    "reject_count": reject_c,
                    "raw_paired_count": raw_paired,
                },
                "by_year": by_year_asc,
                "years_desc": years_desc,
                "by_raw_ext": by_raw_ext,
                "places": all_places,
                "cameras": all_cameras,
                "lenses": all_lenses,
            }

        return state.db.query_cache.get_or_compute(
            ("library_aggregates",),
            ("media",),
            _compute,
        )

    @app.get("/api/dashboard", dependencies=[Depends(require_access)])
    def get_dashboard() -> dict[str, Any]:
        agg = _get_library_aggregates()

        def _compute_dynamic() -> dict[str, Any]:
            with state.db.read() as conn:
                curated_count = int(
                    conn.execute(
                        """
                        SELECT COUNT(*) FROM (
                            SELECT id FROM media_items
                            WHERE is_missing = 0 AND hidden = 0
                              AND (favorite = 1 OR rating > 0 OR pick_flag != 'none')
                            UNION
                            SELECT ai.media_id FROM album_items ai
                            CROSS JOIN media_items m ON m.id = ai.media_id
                            WHERE m.is_missing = 0 AND m.hidden = 0
                            UNION
                            SELECT mt.media_id FROM media_tags mt
                            JOIN tags t ON t.id = mt.tag_id
                            CROSS JOIN media_items m ON m.id = mt.media_id
                            WHERE t.category = 'user' AND m.is_missing = 0 AND m.hidden = 0
                        )
                        """
                    ).fetchone()[0]
                )
                top_user_tags = [
                    dict(r)
                    for r in conn.execute(
                        """
                        SELECT t.id, t.name, COUNT(mt.media_id) AS count
                        FROM tags t
                        JOIN media_tags mt ON mt.tag_id = t.id
                        JOIN media_items m ON m.id = mt.media_id
                        WHERE m.is_missing = 0 AND m.hidden = 0 AND t.category = 'user'
                        GROUP BY t.id
                        ORDER BY count DESC
                        LIMIT 10
                        """
                    ).fetchall()
                ]
                featured_rows = [
                    dict(r)
                    for r in select_dashboard_featured_rows(
                        conn,
                        limit=36,
                        visible_where=(
                            "m.is_missing = 0 AND m.hidden = 0 AND m.index_stage = 'geocoded' "
                            "AND m.index_error IS NULL AND m.thumb_rel_path IS NOT NULL"
                        ),
                        order_fallback_sql=f"{timeline_key('DESC')} DESC",
                    )
                ]
                album_count = int(conn.execute("SELECT COUNT(*) FROM albums").fetchone()[0])
                smart_cat_count = int(
                    conn.execute("SELECT COUNT(*) FROM smart_categories").fetchone()[0]
                )
            return {
                "curated_count": curated_count,
                "top_user_tags": top_user_tags,
                "featured_rows": featured_rows,
                "album_count": album_count,
                "smart_cat_count": smart_cat_count,
            }

        dyn = state.db.query_cache.get_or_compute(
            ("dashboard_dynamic",),
            ("media", "albums", "tags", "faces"),
            _compute_dynamic,
        )

        # Always read current storage online status live so mount transitions reflect immediately
        with state.db.read() as conn:
            st_map = {int(r["id"]): r["status"] for r in conn.execute("SELECT id, status FROM storages").fetchall()}

        ov = {**agg["overview_base"], "curated_count": dyn["curated_count"]}
        total_items = int(ov.get("total_items") or 0)
        denom = max(1, total_items)

        rates = {
            "indexed_rate": round((int(ov.get("indexed_ok") or 0) / denom) * 100.0, 1) if total_items else 0.0,
            "place_rate": round((int(ov.get("place_tagged") or 0) / denom) * 100.0, 1) if total_items else 0.0,
            "curated_rate": round((int(ov.get("curated_count") or 0) / denom) * 100.0, 1) if total_items else 0.0,
            "raw_ratio": round((int(ov.get("raw_count") or 0) / denom) * 100.0, 1) if total_items else 0.0,
        }

        featured = [_enrich_media_row(dict(r), st_map) for r in dyn["featured_rows"]]

        return {
            "overview": {
                **ov,
                "album_count": dyn["album_count"],
                "smart_category_count": dyn["smart_cat_count"],
            },
            "rates": rates,
            "by_year": agg["by_year"],
            "by_raw_ext": agg["by_raw_ext"],
            "top_places": agg["places"][:8],
            "top_cameras": agg["cameras"][:6],
            "top_lenses": agg["lenses"][:6],
            "top_user_tags": dyn["top_user_tags"],
            "featured": featured,
        }

    @app.get("/api/raw/summary", dependencies=[Depends(require_access)])
    def raw_summary() -> dict[str, Any]:
        with state.db.read() as conn:
            totals = conn.execute(
                """
                SELECT
                    COUNT(*) AS total_raw,
                    COALESCE(SUM(file_size), 0) AS total_bytes,
                    COUNT(*) FILTER (WHERE pair_group_id IS NOT NULL) AS paired_count,
                    COUNT(*) FILTER (WHERE pair_group_id IS NULL) AS raw_only_count
                FROM media_items
                WHERE media_type = 'raw' AND is_missing = 0 AND hidden = 0
                """
            ).fetchone()
            by_ext = conn.execute(
                """
                SELECT ext, COUNT(*) AS count, COALESCE(SUM(file_size), 0) AS total_bytes
                FROM media_items
                WHERE media_type = 'raw' AND is_missing = 0 AND hidden = 0
                GROUP BY ext
                ORDER BY count DESC
                """
            ).fetchall()
        return {
            "summary": dict(totals) if totals else {},
            "by_ext": [dict(r) for r in by_ext],
        }

    @app.get("/api/directories", dependencies=[Depends(require_access)])
    def list_directories(
        storage_id: int | None = None,
        album_id: int | None = None,
    ) -> dict[str, Any]:
        domains = (
            ("media", "storages", "faces", "albums")
            if album_id is not None
            else ("media", "storages", "faces")
        )

        def _compute() -> list[dict[str, Any]]:
            with state.db.read() as conn:
                where = "m.is_missing = 0 AND m.hidden = 0"
                params: list[Any] = []
                if album_id is not None:
                    from_clause = (
                        "FROM album_items ai "
                        "CROSS JOIN media_items m ON m.id = ai.media_id "
                        "JOIN storages s ON s.id = m.storage_id"
                    )
                    where = "ai.album_id = ? AND " + where
                    params.append(album_id)
                else:
                    from_clause = (
                        "FROM media_items m "
                        "JOIN storages s ON s.id = m.storage_id"
                    )
                if storage_id is not None:
                    where += " AND m.storage_id = ?"
                    params.append(storage_id)
                rows = conn.execute(
                    f"""
                    WITH filtered AS (
                        SELECT m.id, m.storage_id, m.dir_path, m.media_type, m.file_size,
                               s.name AS storage_name, s.status AS storage_status,
                               ROW_NUMBER() OVER (
                                   PARTITION BY m.storage_id, m.dir_path
                                   ORDER BY {BEST_SHOT_SCORE_SQL} DESC,
                                            COALESCE(m.captured_at, m.created_at) DESC,
                                            m.id DESC
                               ) AS best_rn
                        {from_clause}
                        WHERE {where}
                    )
                    SELECT storage_id, storage_name, storage_status,
                           dir_path,
                           COUNT(*) AS item_count,
                           COUNT(*) FILTER (WHERE media_type = 'raw') AS raw_count,
                           COUNT(*) FILTER (WHERE media_type = 'video') AS video_count,
                           COALESCE(SUM(file_size), 0) AS total_bytes,
                           MAX(CASE WHEN best_rn = 1 THEN id END) AS cover_media_id
                    FROM filtered
                    GROUP BY storage_id, dir_path
                    ORDER BY storage_id ASC, dir_path ASC
                    """,
                    params,
                ).fetchall()
            return [dict(r) for r in rows]

        dirs = state.db.query_cache.get_or_compute(
            ("directories", storage_id, album_id),
            domains,
            _compute,
        )
        return {"directories": dirs}

    @app.post("/api/tags/apply-folder-rules", dependencies=[Depends(require_access)])
    def apply_folder_tag_rules_now() -> dict[str, Any]:
        """Retroactively apply folder-name auto-tag rules across all indexed media (works offline)."""
        settings = state.db.get_runtime_settings()
        rules = settings.folder_tag_rules
        scanned = 0
        matched_media = 0
        tags_attached = 0

        with state.db.read() as conn:
            rows = conn.execute(
                """
                SELECT m.id, m.dir_path, s.root_abs_path
                FROM media_items m
                JOIN storages s ON s.id = m.storage_id
                WHERE m.is_missing = 0
                """
            ).fetchall()
            existing_rows = conn.execute(
                """
                SELECT mt.media_id, t.name
                FROM media_tags mt
                JOIN tags t ON t.id = mt.tag_id
                WHERE mt.source = 'folder_rule'
                """
            ).fetchall()

        existing_map: dict[int, set[str]] = {}
        for er in existing_rows:
            existing_map.setdefault(int(er["media_id"]), set()).add(str(er["name"]))

        with state.db.write() as conn:
            for r in rows:
                scanned += 1
                mid = int(r["id"])
                new_tags = match_folder_tag_rules(
                    r["dir_path"], r["root_abs_path"], rules
                )
                if new_tags:
                    matched_media += 1
                    tags_attached += len(new_tags)
                prev_tags = existing_map.get(mid, set())
                if set(new_tags) == prev_tags:
                    continue
                conn.execute(
                    "DELETE FROM media_tags WHERE media_id = ? AND source = 'folder_rule'",
                    (mid,),
                )
                for tag_name in new_tags:
                    state.db.attach_tag(conn, mid, tag_name, "folder", "folder_rule")
                state.db.refresh_fts_for_media(conn, mid)

            # Remove now-unused orphan folder tags
            conn.execute(
                """
                DELETE FROM tags
                WHERE category = 'folder'
                  AND id NOT IN (SELECT DISTINCT tag_id FROM media_tags)
                """
            )

        return {
            "ok": True,
            "scanned_media": scanned,
            "matched_media": matched_media,
            "tags_attached": tags_attached,
        }

    @app.get("/api/facets", dependencies=[Depends(require_access)])
    def get_facets() -> dict[str, Any]:
        agg = _get_library_aggregates()

        def _compute_tags() -> list[dict[str, Any]]:
            with state.db.read() as conn:
                return [
                    dict(r)
                    for r in conn.execute(
                        """
                        SELECT t.id, t.name, t.category, COUNT(mt.media_id) AS count
                        FROM tags t
                        JOIN media_tags mt ON mt.tag_id = t.id
                        JOIN media_items m ON m.id = mt.media_id
                        WHERE m.is_missing = 0 AND m.hidden = 0
                        GROUP BY t.id
                        ORDER BY t.category, count DESC, t.name
                        """
                    ).fetchall()
                ]

        tags = state.db.query_cache.get_or_compute(
            ("facets_tags",),
            ("media", "tags"),
            _compute_tags,
        )
        return {
            "tags": tags,
            "places": agg["places"],
            "cameras": agg["cameras"],
            "lenses": agg["lenses"],
            "years": agg["years_desc"],
        }

    # -------------------- ALBUMS & SMART CATEGORIES --------------------
    def _normalize_album_category_name(raw_name: str | None) -> tuple[str, str]:
        import unicodedata

        clean = unicodedata.normalize("NFC", (raw_name or "")).strip()
        if not clean:
            raise HTTPException(status_code=400, detail="카테고리 이름을 입력해 주세요.")
        if len(clean) > 40:
            raise HTTPException(status_code=422, detail="카테고리 이름은 40자 이하로 입력해 주세요.")
        return clean, clean.casefold()

    def _normalize_hex_color(raw_color: str | None) -> str:
        val = (raw_color or "#0A84FF").strip()
        if not re.fullmatch(r"#[0-9A-Fa-f]{6}", val):
            raise HTTPException(status_code=422, detail="올바른 색상 코드(#RRGGBB)를 입력해 주세요.")
        return val.upper()

    def _validate_album_category_ids(conn, raw_ids: list[int]) -> list[int]:
        deduped = list(dict.fromkeys(int(cid) for cid in raw_ids))
        if not deduped:
            return []
        ph = ",".join("?" for _ in deduped)
        found = {
            int(r["id"])
            for r in conn.execute(
                f"SELECT id FROM album_categories WHERE id IN ({ph})",
                deduped,
            ).fetchall()
        }
        if len(found) != len(deduped):
            raise HTTPException(status_code=400, detail="존재하지 않는 앨범 카테고리가 포함되어 있습니다.")
        return deduped

    def _list_album_categories_in_conn(conn) -> list[dict[str, Any]]:
        rows = conn.execute(
            """
            SELECT c.id, c.name, c.color, c.sort_order, c.created_at, c.updated_at,
                   COUNT(l.album_id) AS album_count
            FROM album_categories c
            LEFT JOIN album_category_links l ON l.category_id = c.id
            GROUP BY c.id
            ORDER BY c.sort_order ASC, c.id ASC
            """
        ).fetchall()
        return [
            {
                "id": int(r["id"]),
                "name": str(r["name"]),
                "color": str(r["color"] or "#0A84FF"),
                "sort_order": int(r["sort_order"] or 0),
                "album_count": int(r["album_count"] or 0),
                "created_at": r["created_at"],
                "updated_at": r["updated_at"],
            }
            for r in rows
        ]

    @app.get("/api/album-categories", dependencies=[Depends(require_access)])
    def list_album_categories() -> dict[str, Any]:
        with state.db.read() as conn:
            return {"categories": _list_album_categories_in_conn(conn)}

    @app.post("/api/album-categories", dependencies=[Depends(require_access)])
    def create_album_category(req: AlbumCategoryCreateReq) -> dict[str, Any]:
        clean_name, name_norm = _normalize_album_category_name(req.name)
        color = _normalize_hex_color(req.color)
        now = utcnow_iso()
        with state.db.write(domains=("albums",)) as conn:
            conn.execute("BEGIN IMMEDIATE")
            exists = conn.execute(
                "SELECT id FROM album_categories WHERE name_norm = ?",
                (name_norm,),
            ).fetchone()
            if exists:
                raise HTTPException(
                    status_code=409,
                    detail=f"'{clean_name}' 카테고리가 이미 존재합니다.",
                )
            next_order = int(
                conn.execute(
                    "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM album_categories"
                ).fetchone()[0]
            )
            cur = conn.execute(
                """
                INSERT INTO album_categories (name, name_norm, color, sort_order, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (clean_name, name_norm, color, next_order, now, now),
            )
            cid = int(cur.lastrowid)
        return {
            "id": cid,
            "name": clean_name,
            "color": color,
            "sort_order": next_order,
            "album_count": 0,
        }

    @app.patch("/api/album-categories/{category_id}", dependencies=[Depends(require_access)])
    def update_album_category(category_id: int, req: AlbumCategoryUpdateReq) -> dict[str, Any]:
        updates: list[str] = []
        params: list[Any] = []
        new_norm: str | None = None
        clean_name: str | None = None
        if req.name is not None:
            clean_name, new_norm = _normalize_album_category_name(req.name)
            updates.extend(["name = ?", "name_norm = ?"])
            params.extend([clean_name, new_norm])
        if req.color is not None:
            updates.append("color = ?")
            params.append(_normalize_hex_color(req.color))
        if req.sort_order is not None:
            updates.append("sort_order = ?")
            params.append(int(req.sort_order))
        if not updates:
            return {"ok": True}
        now = utcnow_iso()
        updates.append("updated_at = ?")
        params.append(now)
        params.append(category_id)
        with state.db.write(domains=("albums",)) as conn:
            conn.execute("BEGIN IMMEDIATE")
            existing = conn.execute(
                "SELECT id FROM album_categories WHERE id = ?", (category_id,)
            ).fetchone()
            if not existing:
                raise HTTPException(status_code=404, detail="카테고리를 찾을 수 없습니다.")
            if new_norm is not None:
                dup = conn.execute(
                    "SELECT id FROM album_categories WHERE name_norm = ? AND id != ?",
                    (new_norm, category_id),
                ).fetchone()
                if dup:
                    raise HTTPException(
                        status_code=409,
                        detail=f"'{clean_name}' 카테고리가 이미 존재합니다.",
                    )
            conn.execute(f"UPDATE album_categories SET {', '.join(updates)} WHERE id = ?", params)
        return {"ok": True}

    @app.delete("/api/album-categories/{category_id}", dependencies=[Depends(require_access)])
    def delete_album_category(category_id: int) -> dict[str, Any]:
        with state.db.write(domains=("albums",)) as conn:
            cur = conn.execute("DELETE FROM album_categories WHERE id = ?", (category_id,))
            if cur.rowcount == 0:
                raise HTTPException(status_code=404, detail="카테고리를 찾을 수 없습니다.")
        return {"ok": True}

    @app.post("/api/album-categories/reorder", dependencies=[Depends(require_access)])
    def reorder_album_categories(req: AlbumCategoryReorderReq) -> dict[str, Any]:
        now = utcnow_iso()
        with state.db.write(domains=("albums",)) as conn:
            conn.execute("BEGIN IMMEDIATE")
            if len(req.category_ids) != len(set(int(cid) for cid in req.category_ids)):
                raise HTTPException(status_code=400, detail="중복된 카테고리 ID가 포함되어 있습니다.")
            existing_ids = {
                int(r["id"])
                for r in conn.execute("SELECT id FROM album_categories").fetchall()
            }
            provided_ids = [int(cid) for cid in req.category_ids]
            if set(provided_ids) != existing_ids:
                raise HTTPException(
                    status_code=400,
                    detail="전체 카테고리 목록이 최신 상태와 일치하지 않습니다. 새로고침 후 다시 시도해 주세요.",
                )
            conn.executemany(
                "UPDATE album_categories SET sort_order = ?, updated_at = ? WHERE id = ?",
                [(idx, now, cid) for idx, cid in enumerate(provided_ids)],
            )
        return {"ok": True}

    @app.post("/api/albums/batch-categories", dependencies=[Depends(require_access)])
    def batch_update_album_categories(req: AlbumBatchCategoriesReq) -> dict[str, Any]:
        now = utcnow_iso()
        album_ids = list(dict.fromkeys(int(aid) for aid in req.album_ids))
        with state.db.write(domains=("albums",)) as conn:
            conn.execute("BEGIN IMMEDIATE")
            aph = ",".join("?" for _ in album_ids)
            existing_aids = {
                int(r["id"])
                for r in conn.execute(
                    f"SELECT id FROM albums WHERE id IN ({aph})",
                    album_ids,
                ).fetchall()
            }
            if len(existing_aids) != len(album_ids):
                raise HTTPException(status_code=404, detail="존재하지 않는 앨범이 포함되어 있습니다.")
            cat_ids = _validate_album_category_ids(conn, req.category_ids)
            if req.mode in ("add", "remove") and not cat_ids:
                raise HTTPException(status_code=400, detail="적용할 카테고리를 하나 이상 선택해 주세요.")
            if req.mode == "add":
                conn.executemany(
                    "INSERT OR IGNORE INTO album_category_links (album_id, category_id, created_at) VALUES (?, ?, ?)",
                    [(aid, cid, now) for aid in album_ids for cid in cat_ids],
                )
            elif req.mode == "remove":
                cph = ",".join("?" for _ in cat_ids)
                conn.execute(
                    f"DELETE FROM album_category_links WHERE album_id IN ({aph}) AND category_id IN ({cph})",
                    (*album_ids, *cat_ids),
                )
            else:
                conn.execute(
                    f"DELETE FROM album_category_links WHERE album_id IN ({aph})",
                    album_ids,
                )
                if cat_ids:
                    conn.executemany(
                        "INSERT OR IGNORE INTO album_category_links (album_id, category_id, created_at) VALUES (?, ?, ?)",
                        [(aid, cid, now) for aid in album_ids for cid in cat_ids],
                    )
            conn.execute(
                f"UPDATE albums SET updated_at = ? WHERE id IN ({aph})",
                (now, *album_ids),
            )
        return {"ok": True, "updated_albums": len(album_ids), "mode": req.mode}

    @app.get("/api/albums", dependencies=[Depends(require_access)])
    def list_albums() -> dict[str, Any]:
        def _compute() -> dict[str, Any]:
            with state.db.read() as conn:
                rows = conn.execute(
                    f"""
                    SELECT a.*,
                           COUNT(ai.media_id) AS item_count,
                           (
                               SELECT MAX(m3.captured_at)
                               FROM album_items ai3
                               CROSS JOIN media_items m3 ON m3.id = ai3.media_id
                               WHERE ai3.album_id = a.id
                                 AND m3.is_missing = 0
                                 AND m3.hidden = 0
                                 AND m3.captured_at IS NOT NULL
                                 AND m3.date_source IS NOT 'mtime'
                           ) AS latest_captured_at,
                           COALESCE(
                               (
                                   SELECT mc.id
                                   FROM media_items mc
                                   WHERE mc.id = a.cover_media_id
                                     AND mc.is_missing = 0
                                     AND mc.hidden = 0
                                     AND COALESCE(mc.exclude_from_cover, 0) = 0
                                   LIMIT 1
                               ),
                               (
                                   SELECT m.id
                                   FROM album_items ai2
                                   CROSS JOIN media_items m ON m.id = ai2.media_id
                                   WHERE ai2.album_id = a.id
                                     AND m.is_missing = 0
                                     AND m.hidden = 0
                                     AND COALESCE(m.exclude_from_cover, 0) = 0
                                   ORDER BY {BEST_SHOT_SCORE_SQL} DESC,
                                            COALESCE(m.captured_at, m.created_at) DESC,
                                            m.id DESC
                                   LIMIT 1
                               )
                           ) AS effective_cover_id
                    FROM albums a
                    LEFT JOIN album_items ai ON ai.album_id = a.id
                    GROUP BY a.id
                    ORDER BY a.sort_order ASC, a.updated_at DESC
                    """
                ).fetchall()
                albums = {r["id"]: dict(r, rules=[], categories=[], category_ids=[]) for r in rows}
                for rule in conn.execute("SELECT * FROM album_rules ORDER BY id"):
                    if rule["album_id"] in albums:
                        albums[rule["album_id"]]["rules"].append({
                            "id": rule["id"], "filter": json.loads(rule["filter_json"]),
                            "recursive": bool(rule["recursive"]),
                        })
                categories = _list_album_categories_in_conn(conn)
                cat_map = {c["id"]: c for c in categories}
                for link in conn.execute(
                    """
                    SELECT l.album_id, l.category_id
                    FROM album_category_links l
                    JOIN album_categories c ON c.id = l.category_id
                    ORDER BY c.sort_order ASC, c.id ASC
                    """
                ):
                    aid = int(link["album_id"])
                    cid = int(link["category_id"])
                    if aid in albums and cid in cat_map:
                        cat = cat_map[cid]
                        albums[aid]["categories"].append({
                            "id": cat["id"],
                            "name": cat["name"],
                            "color": cat["color"],
                            "sort_order": cat["sort_order"],
                        })
                        albums[aid]["category_ids"].append(cid)
            return {"albums": list(albums.values()), "categories": categories}

        return state.db.query_cache.get_or_compute(
            ("albums_list_v2",),
            ("media", "albums", "faces"),
            _compute,
        )

    @app.patch("/api/albums/{album_id}/rules/{rule_id}", dependencies=[Depends(require_access)])
    def edit_album_rule(album_id: int, rule_id: int, req: AlbumRuleUpdateReq) -> dict[str, Any]:
        now = utcnow_iso()
        with state.db.write(domains=("albums",)) as conn:
            result = update_rule(conn, album_id, rule_id, req.filter, req.recursive, now)
            total_in_album = int(
                conn.execute("SELECT COUNT(*) FROM album_items WHERE album_id = ?", (album_id,)).fetchone()[0]
            )
            total_rules = int(
                conn.execute("SELECT COUNT(*) FROM album_rules WHERE album_id = ?", (album_id,)).fetchone()[0]
            )
        return {
            "ok": True,
            **result,
            "total_in_album": total_in_album,
            "total_rules": total_rules,
        }

    @app.delete("/api/albums/{album_id}/rules/{rule_id}", dependencies=[Depends(require_access)])
    def unlink_album(album_id: int, rule_id: int):
        with state.db.write(domains=("albums",)) as conn:
            if not conn.execute("DELETE FROM album_rules WHERE id=? AND album_id=?", (rule_id, album_id)).rowcount:
                raise HTTPException(404, "연동 조건을 찾을 수 없습니다.")
        return {"ok": True}

    def _find_recent_duplicate_album(
        conn, clean_name: str, now_dt: datetime, window_seconds: int = 5
    ) -> int | None:
        """Prevent IME double-Enter / double-click bursts from creating twin albums."""
        cutoff = (now_dt - timedelta(seconds=window_seconds)).isoformat()
        row = conn.execute(
            """
            SELECT id FROM albums
            WHERE LOWER(TRIM(name)) = LOWER(?)
              AND created_at >= ?
            ORDER BY id DESC
            LIMIT 1
            """,
            (clean_name, cutoff),
        ).fetchone()
        return int(row["id"]) if row else None

    @app.post("/api/albums", dependencies=[Depends(require_access)])
    def create_album(req: AlbumCreateReq) -> dict[str, Any]:
        clean_name = req.name.strip()
        if not clean_name:
            raise HTTPException(status_code=400, detail="새 앨범 이름을 입력해 주세요.")
        now_dt = datetime.now(timezone.utc)
        now = now_dt.isoformat()
        with state.db.write(domains=("albums",)) as conn:
            existing_id = _find_recent_duplicate_album(conn, clean_name, now_dt)
            if existing_id is not None:
                aid = existing_id
                conn.execute("UPDATE albums SET updated_at = ? WHERE id = ?", (now, aid))
            else:
                cur = conn.execute(
                    "INSERT INTO albums (name, description, created_at, updated_at) VALUES (?, ?, ?, ?)",
                    (clean_name, req.description.strip(), now, now),
                )
                aid = int(cur.lastrowid)
            if req.media_ids:
                conn.executemany(
                    "INSERT OR IGNORE INTO album_items (album_id, media_id, added_at) VALUES (?, ?, ?)",
                    [(aid, mid, now) for mid in req.media_ids],
                )
            if req.category_ids:
                cat_ids = _validate_album_category_ids(conn, req.category_ids)
                conn.executemany(
                    "INSERT OR IGNORE INTO album_category_links (album_id, category_id, created_at) VALUES (?, ?, ?)",
                    [(aid, cid, now) for cid in cat_ids],
                )
        return {"id": aid}

    @app.post("/api/albums/save-from-filter", dependencies=[Depends(require_access)])
    def save_to_album_from_filter(req: AlbumSaveFromFilterReq) -> dict[str, Any]:
        """Create a new album or append to an existing album using either explicit media_ids or all photos matching a filter."""
        now_dt = datetime.now(timezone.utc)
        now = now_dt.isoformat()
        with state.db.write(domains=("albums",)) as conn:
            if req.mode == "create":
                clean_name = (req.name or "").strip()
                if not clean_name:
                    raise HTTPException(status_code=400, detail="새 앨범 이름을 입력해 주세요.")
                existing_id = _find_recent_duplicate_album(conn, clean_name, now_dt)
                if existing_id is not None:
                    aid = existing_id
                    conn.execute("UPDATE albums SET updated_at = ? WHERE id = ?", (now, aid))
                else:
                    cur = conn.execute(
                        "INSERT INTO albums (name, description, created_at, updated_at) VALUES (?, ?, ?, ?)",
                        (clean_name, req.description.strip(), now, now),
                    )
                    aid = int(cur.lastrowid)
                if req.category_ids:
                    cat_ids = _validate_album_category_ids(conn, req.category_ids)
                    conn.executemany(
                        "INSERT OR IGNORE INTO album_category_links (album_id, category_id, created_at) VALUES (?, ?, ?)",
                        [(aid, cid, now) for cid in cat_ids],
                    )
                album_name = clean_name
            else:
                if req.album_id is None:
                    raise HTTPException(status_code=400, detail="추가할 기존 앨범을 선택해 주세요.")
                row = conn.execute(
                    "SELECT id, name FROM albums WHERE id = ?", (req.album_id,)
                ).fetchone()
                if not row:
                    raise HTTPException(status_code=404, detail="선택한 앨범을 찾을 수 없습니다.")
                aid = int(row["id"])
                album_name = str(row["name"])
                conn.execute("UPDATE albums SET updated_at = ? WHERE id = ?", (now, aid))

            before_cnt = int(
                conn.execute(
                    "SELECT COUNT(*) FROM album_items WHERE album_id = ?", (aid,)
                ).fetchone()[0]
            )
            before_rules = int(
                conn.execute(
                    "SELECT COUNT(*) FROM album_rules WHERE album_id = ?", (aid,)
                ).fetchone()[0]
            )

            if req.media_ids is not None:
                if req.auto_add:
                    raise HTTPException(422, "직접 선택한 사진은 자동 추가 대상이 아닙니다.")
                if req.media_ids:
                    conn.executemany(
                        "INSERT OR IGNORE INTO album_items (album_id, media_id, added_at) VALUES (?, ?, ?)",
                        [(aid, int(mid), now) for mid in req.media_ids],
                    )
            elif req.auto_add:
                filters = [{**req.filter, **folder.model_dump()} for folder in req.folders] or [req.filter]
                add_rules(conn, aid, filters, req.recursive, now)
            elif req.folders:
                for folder in req.folders:
                    folder_filter = {**req.filter, **folder.model_dump()}
                    where_sql, params = match_sql(folder_filter, req.recursive)
                    conn.execute(
                        f"""
                        INSERT OR IGNORE INTO album_items (album_id, media_id, added_at)
                        SELECT ?, m.id, ? FROM media_items m WHERE {where_sql}
                        """,
                        (aid, now, *params),
                    )
            else:
                where_sql, params = match_sql(req.filter, req.recursive)
                conn.execute(
                    f"""
                    INSERT OR IGNORE INTO album_items (album_id, media_id, added_at)
                    SELECT ?, m.id, ? FROM media_items m WHERE {where_sql}
                    """,
                    (aid, now, *params),
                )

            after_cnt = int(
                conn.execute(
                    "SELECT COUNT(*) FROM album_items WHERE album_id = ?", (aid,)
                ).fetchone()[0]
            )
            after_rules = int(
                conn.execute(
                    "SELECT COUNT(*) FROM album_rules WHERE album_id = ?", (aid,)
                ).fetchone()[0]
            )

        return {
            "ok": True,
            "album_id": aid,
            "album_name": album_name,
            "added_count": max(0, after_cnt - before_cnt),
            "total_in_album": after_cnt,
            "rules_added": max(0, after_rules - before_rules),
            "total_rules": after_rules,
        }

    @app.patch("/api/albums/{album_id}", dependencies=[Depends(require_access)])
    def update_album(album_id: int, req: AlbumUpdateReq) -> dict[str, Any]:
        updates: list[str] = []
        params: list[Any] = []
        if req.name is not None:
            clean_name = req.name.strip()
            if not clean_name:
                raise HTTPException(status_code=400, detail="앨범 이름을 입력해 주세요.")
            updates.append("name = ?")
            params.append(clean_name)
        if req.description is not None:
            updates.append("description = ?")
            params.append(req.description.strip())
        if req.clear_cover:
            updates.append("cover_media_id = NULL")
        elif req.cover_media_id is not None:
            updates.append("cover_media_id = ?")
            params.append(req.cover_media_id)
        if updates or req.category_ids is not None:
            now = utcnow_iso()
            updates.append("updated_at = ?")
            params.append(now)
            params.append(album_id)
            with state.db.write() as conn:
                conn.execute("BEGIN IMMEDIATE")
                if not req.clear_cover and req.cover_media_id is not None:
                    in_album = conn.execute(
                        "SELECT 1 FROM album_items WHERE album_id = ? AND media_id = ?",
                        (album_id, req.cover_media_id),
                    ).fetchone()
                    if not in_album:
                        raise HTTPException(
                            status_code=400,
                            detail="해당 앨범에 포함된 사진만 대표 사진으로 지정할 수 있습니다.",
                        )
                cur = conn.execute(f"UPDATE albums SET {', '.join(updates)} WHERE id = ?", params)
                if cur.rowcount == 0:
                    raise HTTPException(status_code=404, detail="앨범을 찾을 수 없습니다.")
                if req.category_ids is not None:
                    cat_ids = _validate_album_category_ids(conn, req.category_ids)
                    conn.execute("DELETE FROM album_category_links WHERE album_id = ?", (album_id,))
                    if cat_ids:
                        conn.executemany(
                            "INSERT OR IGNORE INTO album_category_links (album_id, category_id, created_at) VALUES (?, ?, ?)",
                            [(album_id, cid, now) for cid in cat_ids],
                        )
                if not req.clear_cover and req.cover_media_id is not None:
                    conn.execute(
                        "UPDATE media_items SET exclude_from_cover = 0 WHERE id = ? AND exclude_from_cover = 1",
                        (req.cover_media_id,),
                    )
        return {"ok": True}

    @app.delete("/api/albums/{album_id}", dependencies=[Depends(require_access)])
    def delete_album(album_id: int) -> dict[str, Any]:
        with state.db.write(domains=("albums",)) as conn:
            conn.execute("DELETE FROM albums WHERE id = ?", (album_id,))
        return {"ok": True}

    @app.post("/api/albums/{album_id}/items", dependencies=[Depends(require_access)])
    def add_album_items(album_id: int, req: AlbumItemsReq) -> dict[str, Any]:
        now = utcnow_iso()
        with state.db.write() as conn:
            conn.executemany(
                "INSERT OR IGNORE INTO album_items (album_id, media_id, added_at) VALUES (?, ?, ?)",
                [(album_id, mid, now) for mid in req.media_ids],
            )
            conn.execute("UPDATE albums SET updated_at = ? WHERE id = ?", (now, album_id))
        return {"ok": True}

    @app.get("/api/smart-categories", dependencies=[Depends(require_access)])
    def list_smart_categories() -> dict[str, Any]:
        with state.db.read() as conn:
            rows = conn.execute(
                "SELECT * FROM smart_categories ORDER BY sort_order ASC, id ASC"
            ).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d["filter"] = json.loads(d.pop("filter_json") or "{}")
            out.append(d)
        return {"smart_categories": out}

    @app.post("/api/smart-categories", dependencies=[Depends(require_access)])
    def create_smart_category(req: SmartCategoryReq) -> dict[str, Any]:
        now = utcnow_iso()
        with state.db.write() as conn:
            cur = conn.execute(
                """
                INSERT INTO smart_categories (name, icon, filter_json, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (req.name.strip(), req.icon, json.dumps(req.filter, ensure_ascii=False), now, now),
            )
            cid = int(cur.lastrowid)
        return {"id": cid}

    @app.delete("/api/smart-categories/{cat_id}", dependencies=[Depends(require_access)])
    def delete_smart_category(cat_id: int) -> dict[str, Any]:
        with state.db.write() as conn:
            conn.execute("DELETE FROM smart_categories WHERE id = ?", (cat_id,))
        return {"ok": True}

    # -------------------- PHASE 2: LOCAL AI (FACE RE-ID & SIGLIP 2) --------------------
    def _sync_person_tags_for_media(conn: Any, media_id: int) -> None:
        conn.execute(
            "DELETE FROM media_tags WHERE media_id = ? AND source = 'person'",
            (media_id,),
        )
        rows = conn.execute(
            """
            SELECT DISTINCT p.name, MAX(COALESCE(f.match_score, 1.0)) AS conf
            FROM face_detections f
            JOIN people p ON p.id = f.person_id
            WHERE f.media_id = ? AND f.match_state IN ('auto_confirmed', 'user_confirmed')
            GROUP BY p.id
            """,
            (media_id,),
        ).fetchall()
        for r in rows:
            state.db.attach_tag(conn, media_id, r["name"], "person", "person", float(r["conf"]))
        state.db.refresh_fts_for_media(conn, media_id)

    def _get_current_readiness() -> dict[str, Any]:
        rt = state.db.get_runtime_settings()
        return state.model_lifecycle.get_readiness(
            rt.face_model_id, rt.scene_model_id, rt.geo_model_id, rt.pet_model_id
        )

    @app.get("/api/ai/status", dependencies=[Depends(require_access)])
    def get_ai_status() -> dict[str, Any]:
        out = state.ai_worker.get_status()
        out["readiness"] = _get_current_readiness()
        return out

    @app.get("/api/ai/models", dependencies=[Depends(require_access)])
    def list_ai_models() -> dict[str, Any]:
        settings = state.db.get_runtime_settings()
        enabled_species = settings.enabled_pet_species()
        with state.db.read() as conn:
            row = conn.execute(
                """
                SELECT
                    COUNT(*) FILTER (WHERE face_stage = 'done') AS face_done,
                    COUNT(*) FILTER (WHERE scene_stage = 'done') AS scene_done,
                    COUNT(*) FILTER (WHERE geoclip_stage = 'done') AS geo_done
                FROM ai_media_state
                """
            ).fetchone()
            if enabled_species:
                sp_ph = ",".join("?" for _ in enabled_species)
                pet_done = int(
                    conn.execute(
                        f"SELECT COUNT(DISTINCT media_id) FROM ai_pet_media_state WHERE species IN ({sp_ph}) AND stage = 'done'",
                        enabled_species,
                    ).fetchone()[0]
                )
            else:
                pet_done = int(
                    conn.execute(
                        "SELECT COUNT(DISTINCT media_id) FROM ai_pet_media_state WHERE stage = 'done'"
                    ).fetchone()[0]
                )
        return {
            "active": {
                "face_model_id": settings.face_model_id,
                "scene_model_id": settings.scene_model_id,
                "geo_model_id": settings.geo_model_id,
                "pet_model_id": settings.pet_model_id,
            },
            "readiness": state.model_lifecycle.get_readiness(
                settings.face_model_id,
                settings.scene_model_id,
                settings.geo_model_id,
                settings.pet_model_id,
            ),
            "affected_counts": {
                "face": int(row["face_done"] or 0) if row else 0,
                "scene": int(row["scene_done"] or 0) if row else 0,
                "geo": int(row["geo_done"] or 0) if row else 0,
                "pet": pet_done,
            },
            "face_models": serialize_catalog("face", settings.face_model_id),
            "scene_models": serialize_catalog("scene", settings.scene_model_id),
            "geo_models": serialize_catalog("geo", settings.geo_model_id),
            "pet_models": serialize_catalog("pet", settings.pet_model_id),
        }

    @app.get("/api/ai/models/compare", dependencies=[Depends(require_access)])
    def compare_ai_models(
        kind: Literal["face", "scene", "geo", "pet"],
        target_model_id: str,
    ) -> dict[str, Any]:
        settings = state.db.get_runtime_settings()
        if kind == "face":
            current_id = settings.face_model_id
        elif kind == "scene":
            current_id = settings.scene_model_id
        elif kind == "geo":
            current_id = settings.geo_model_id
        elif kind == "pet":
            current_id = settings.pet_model_id
        else:
            raise HTTPException(status_code=400, detail=f"지원하지 않는 모델 종류입니다: {kind}")

        with state.db.read() as conn:
            if kind == "pet":
                affected = int(
                    conn.execute(
                        "SELECT COUNT(DISTINCT media_id) FROM ai_pet_media_state WHERE stage = 'done'"
                    ).fetchone()[0]
                )
            else:
                col_map = {"face": "face_stage", "scene": "scene_stage", "geo": "geoclip_stage"}
                col = col_map[kind]
                affected = int(
                    conn.execute(
                        f"SELECT COUNT(*) FROM ai_media_state WHERE {col} = 'done'"
                    ).fetchone()[0]
                )
        try:
            return build_model_comparison(kind, current_id, target_model_id, affected)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    def _emit_readiness_now() -> dict[str, Any]:
        rt_now = state.db.get_runtime_settings()
        return state.model_lifecycle.emit(
            rt_now.face_model_id,
            rt_now.scene_model_id,
            rt_now.geo_model_id,
            rt_now.pet_model_id,
        )

    def _load_model_with_progress(
        kind: Literal["face", "scene", "geo", "pet"],
        model_id: str,
        op_state: Literal["installing", "updating"] = "installing",
    ) -> None:
        """Download/load an AI model with structured 4-step progress, live MB/%, and terminal+UI logs."""
        import threading
        import time

        spec = get_model_spec(kind, model_id)
        expected_mb = spec.download_size_mb if spec else 1000
        label = spec.name if spec else model_id
        cache_dirs = get_model_cache_paths(kind, model_id)
        zip_path = (
            (Path.home() / ".insightface" / "models" / f"{model_id}.zip")
            if kind == "face"
            else None
        )
        already_cached = inspect_local_model(kind, model_id)["downloaded"]

        state.model_lifecycle.update_step(
            kind,
            "prepare",
            "done",
            detail="캐시 확인 완료" if already_cached else f"다운로드 대상 (~{expected_mb} MB)",
            percent=8.0,
            message=f"{label} 준비 완료",
        )
        state.model_lifecycle.append_log(
            kind,
            "step",
            f"[1/4] {label} ({model_id}) 캐시 확인 — {'로컬 캐시 감지됨' if already_cached else f'신규 다운로드 (~{expected_mb} MB)'}",
        )

        if already_cached:
            state.model_lifecycle.update_step(
                kind,
                "download",
                "done",
                detail="로컬 캐시 사용 (다운로드 생략)",
                percent=80.0,
            )
            state.model_lifecycle.update_step(
                kind,
                "load",
                "running",
                detail="Apple Silicon 엔진 초기화 중...",
                percent=85.0,
                message=f"{label} 엔진 로딩 중...",
            )
            state.model_lifecycle.append_log(
                kind,
                "step",
                f"[3/4] {label} 무결성 확인 및 {'CoreML/ANE' if kind == 'face' else 'MPS BF16'} 엔진 로딩 시작...",
            )
        else:
            state.model_lifecycle.update_step(
                kind,
                "download",
                "running",
                detail=f"0 MB / ~{expected_mb} MB (0%)",
                percent=10.0,
                downloaded_mb=0.0,
                message=f"{label} 다운로드 시작...",
            )
            state.model_lifecycle.append_log(
                kind,
                "step",
                f"[2/4] {label} 가중치 다운로드 시작 (예상 ~{expected_mb} MB)...",
            )
        _emit_readiness_now()

        stop_ev = threading.Event()
        last_logged_mb = -10.0
        switched_to_load = already_cached

        def _monitor() -> None:
            nonlocal last_logged_mb, switched_to_load
            tick = 0
            while not stop_ev.wait(1.0):
                tick += 1
                size_bytes = sum(compute_dir_size_bytes(d) for d in cache_dirs)
                if zip_path and zip_path.is_file():
                    try:
                        size_bytes = max(size_bytes, zip_path.stat().st_size)
                    except OSError:
                        pass
                cur_mb = size_bytes / (1024 * 1024)
                dl_ratio = min(1.0, cur_mb / max(1.0, float(expected_mb))) if cur_mb > 0 else 0.0

                if not switched_to_load and (
                    inspect_local_model(kind, model_id)["downloaded"] or dl_ratio >= 0.98
                ):
                    switched_to_load = True
                    state.model_lifecycle.update_step(
                        kind,
                        "download",
                        "done",
                        detail=f"{cur_mb:.0f} MB 다운로드 완료",
                        percent=82.0,
                        downloaded_mb=cur_mb,
                    )
                    state.model_lifecycle.update_step(
                        kind,
                        "load",
                        "running",
                        detail=f"{'CoreML/ANE 컴파일 · 로딩 중...' if kind == 'face' else 'MPS BF16 가중치 적재 중...'}",
                        percent=86.0,
                        message=f"{label} 엔진 초기화 중...",
                    )
                    state.model_lifecycle.append_log(
                        kind,
                        "step",
                        f"[3/4] {label} 다운로드 완료 ({cur_mb:.1f} MB) → Apple Silicon 엔진 로딩 중...",
                    )
                    _emit_readiness_now()
                    continue

                if switched_to_load:
                    # Smoothly advance 86% -> 96% while CoreML/MPS warms up
                    warm_pct = min(96.0, 86.0 + tick * 0.8)
                    state.model_lifecycle.update_step(
                        kind,
                        "load",
                        "running",
                        detail="CoreML/ANE 컴파일 및 워밍업 중..."
                        if kind == "face"
                        else (
                            "MPS 100K GPS 갤러리 임베딩 사전 계산 중..."
                            if kind == "geo"
                            else (
                                "Apple Vision + DINOv2-Reg 엔진 워밍업 중..."
                                if kind == "pet"
                                else "MPS BF16 메모리 적재 및 텍스트 임베딩 준비 중..."
                            )
                        ),
                        percent=warm_pct,
                        message=f"{label} 엔진 워밍업 중 ({warm_pct:.0f}%)...",
                    )
                    _emit_readiness_now()
                    continue

                # Active downloading phase: map 0..100% download -> 10%..82% overall bar
                overall_pct = round(10.0 + dl_ratio * 72.0, 1)
                dl_pct = round(dl_ratio * 100.0, 0)
                detail_str = (
                    f"{cur_mb:.0f} MB / ~{expected_mb} MB ({dl_pct:.0f}%)"
                    if cur_mb > 0.2
                    else "서버 연결 및 파일 스트림 수신 대기 중..."
                )
                state.model_lifecycle.update_step(
                    kind,
                    "download",
                    "running",
                    detail=detail_str,
                    percent=overall_pct,
                    downloaded_mb=cur_mb,
                    message=f"{label} 다운로드 중... {detail_str}",
                )
                if cur_mb - last_logged_mb >= 25.0 or tick in (1, 5):
                    last_logged_mb = cur_mb
                    state.model_lifecycle.append_log(
                        kind,
                        "info",
                        f"{label} 수신 중: {detail_str}",
                    )
                _emit_readiness_now()

        mon = threading.Thread(target=_monitor, name=f"dasfolio-dl-mon-{kind}", daemon=True)
        mon.start()
        t0 = time.monotonic()
        try:
            if kind == "face":
                get_face_engine()._ensure_loaded(model_id=model_id)
            elif kind == "geo":
                get_geo_engine()._ensure_loaded(model_id=model_id)
            elif kind == "pet":
                get_pet_embedding_engine()._ensure_loaded(model_id=model_id)
            elif kind == "scene":
                get_scene_engine()._ensure_loaded(model_id=model_id)
            else:
                raise ValueError(f"지원하지 않는 모델 종류입니다: {kind}")
            elapsed = time.monotonic() - t0
            final_bytes = inspect_local_model(kind, model_id)["disk_bytes"]
            final_mb = final_bytes / (1024 * 1024)
            state.model_lifecycle.update_step(
                kind,
                "load",
                "done",
                detail="엔진 로딩 및 검증 완료",
                percent=98.0,
                downloaded_mb=final_mb,
            )
            state.model_lifecycle.update_step(
                kind,
                "ready",
                "done",
                detail=f"완료 ({elapsed:.1f}초 · {final_mb:.0f} MB)",
                percent=100.0,
                downloaded_mb=final_mb,
                message=f"{label} 준비 완료 ({elapsed:.1f}s)",
            )
            state.model_lifecycle.append_log(
                kind,
                "success",
                f"[4/4] ✓ {label} 설치 및 로딩 완료 ({elapsed:.1f}초 · {final_mb:.0f} MB)",
            )
        except Exception as exc:
            err_text = f"{type(exc).__name__}: {exc}" if str(exc) else type(exc).__name__
            state.model_lifecycle.append_log(
                kind,
                "error",
                f"✗ {label} 실패 — {err_text}",
            )
            raise RuntimeError(err_text) from exc
        finally:
            stop_ev.set()

    @app.post("/api/ai/models/install", dependencies=[Depends(require_access)])
    def install_active_models(req: ModelInstallReq) -> dict[str, Any]:
        import threading

        settings = state.db.get_runtime_settings()
        kinds: list[Literal["face", "scene", "geo", "pet"]] = (
            ["face", "scene", "geo", "pet"]
            if req.kind == "all"
            else (["face", "scene"] if req.kind == "both" else [req.kind])
        )
        model_id_map = {
            "face": settings.face_model_id,
            "scene": settings.scene_model_id,
            "geo": settings.geo_model_id,
            "pet": settings.pet_model_id,
        }
        to_install: list[tuple[Literal["face", "scene", "geo", "pet"], str]] = []
        for k in kinds:
            mid = model_id_map[k]
            if not inspect_local_model(k, mid)["downloaded"]:
                to_install.append((k, mid))

        if not to_install:
            readiness = _emit_readiness_now()
            return {"ok": True, "already_installed": True, "readiness": readiness}

        state.model_lifecycle.start_session([(k, mid, "installing") for k, mid in to_install])
        state.model_lifecycle.append_log(
            "system",
            "step",
            f"AI 모델 1회성 설치 세션 시작 ({len(to_install)}개 모델)",
        )
        readiness = _emit_readiness_now()

        def _bg_install() -> None:
            for k, mid in to_install:
                try:
                    _load_model_with_progress(k, mid, op_state="installing")
                    state.model_lifecycle.set_op_state(k, "idle", None, None)
                except Exception as exc:
                    state.model_lifecycle.set_op_state(
                        k, "error", target_model_id=mid, message=f"설치 실패: {exc}"
                    )
                finally:
                    _emit_readiness_now()

        threading.Thread(target=_bg_install, name="dasfolio-model-install", daemon=True).start()
        return {"ok": True, "already_installed": False, "readiness": readiness}

    @app.post("/api/ai/models/download", dependencies=[Depends(require_access)])
    def download_ai_model(req: ModelActionReq) -> dict[str, Any]:
        import threading

        spec = get_model_spec(req.kind, req.target_model_id)
        if spec is None:
            raise HTTPException(status_code=400, detail="지원하지 않는 모델 ID입니다.")
        state.model_lifecycle.start_session([(req.kind, req.target_model_id, "installing")])
        state.model_lifecycle.append_log(
            req.kind,
            "step",
            f"개별 모델 다운로드 시작: {spec.name} ({req.target_model_id})",
        )
        readiness = _emit_readiness_now()

        def _bg_download() -> None:
            try:
                _load_model_with_progress(req.kind, req.target_model_id, op_state="installing")
                state.model_lifecycle.set_op_state(req.kind, "idle", None, None)
            except Exception as exc:
                state.model_lifecycle.set_op_state(
                    req.kind, "error", target_model_id=req.target_model_id, message=f"다운로드 실패: {exc}"
                )
            finally:
                _emit_readiness_now()

        threading.Thread(target=_bg_download, name="dasfolio-model-download", daemon=True).start()
        return {"ok": True, "model_id": req.target_model_id, "kind": req.kind, "readiness": readiness}

    @app.post("/api/ai/models/switch", dependencies=[Depends(require_access), Depends(state.face_admission.change)])
    def switch_ai_model(req: ModelActionReq) -> dict[str, Any]:
        import threading

        spec = get_model_spec(req.kind, req.target_model_id)
        if spec is None:
            raise HTTPException(status_code=400, detail="지원하지 않는 모델 ID입니다.")

        if not state.ai_worker.stop_and_wait(timeout=10.0):
            raise HTTPException(
                status_code=409,
                detail="진행 중인 AI 작업이 아직 종료되지 않았습니다. 잠시 후 다시 시도해 주세요.",
            )

        setting_key_map = {
            "face": "face_model_id",
            "scene": "scene_model_id",
            "geo": "geo_model_id",
            "pet": "pet_model_id",
        }
        if req.kind not in setting_key_map:
            raise HTTPException(status_code=400, detail=f"지원하지 않는 모델 종류입니다: {req.kind}")
        setting_key = setting_key_map[req.kind]

        # Atomically persist new model ID + invalidate ONLY the switched model's embedding space
        # (clearing ALL rows of that entity_type including ignored so undo cannot resurrect stale dims)
        # while strictly preserving user_confirmed labels, prototypes, named people/pets, albums, and tags!
        now_sw = utcnow_iso()
        with state.db.write() as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                """
                INSERT INTO app_settings (key, value_json, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET
                    value_json = excluded.value_json,
                    updated_at = excluded.updated_at
                """,
                (setting_key, json.dumps(req.target_model_id, ensure_ascii=False), now_sw),
            )
            if req.kind == "face":
                conn.execute("UPDATE ai_media_state SET face_stage = 'pending'")
                reset_media = conn.execute(
                    """SELECT DISTINCT media_id FROM face_detections
                       WHERE COALESCE(entity_type, 'person') = 'person'
                         AND match_state = 'auto_confirmed'
                         AND id NOT IN (SELECT face_id FROM face_prototypes)"""
                ).fetchall()
                conn.execute(
                    """
                    UPDATE face_detections
                    SET embedding_blob = NULL, embedding_space = NULL, embedding_dim = NULL
                    WHERE COALESCE(entity_type, 'person') = 'person'
                    """
                )
                conn.execute(
                    """
                    UPDATE face_detections
                    SET match_state = 'unassigned', person_id = NULL,
                        match_score = NULL, margin_score = NULL
                    WHERE COALESCE(entity_type, 'person') = 'person'
                      AND match_state NOT IN ('ignored', 'user_confirmed')
                      AND id NOT IN (SELECT face_id FROM face_prototypes)
                    """
                )
                for media in reset_media:
                    _sync_person_tags_for_media(conn, int(media["media_id"]))
            elif req.kind == "pet":
                conn.execute("UPDATE ai_pet_media_state SET stage = 'pending'")
                reset_media = conn.execute(
                    """SELECT DISTINCT media_id FROM face_detections
                       WHERE entity_type IN ('cat', 'dog')
                         AND match_state = 'auto_confirmed'
                         AND id NOT IN (SELECT face_id FROM face_prototypes)"""
                ).fetchall()
                conn.execute(
                    """
                    UPDATE face_detections
                    SET embedding_blob = NULL, embedding_space = NULL, embedding_dim = NULL
                    WHERE entity_type IN ('cat', 'dog')
                    """
                )
                conn.execute(
                    """
                    UPDATE face_detections
                    SET match_state = 'unassigned', person_id = NULL,
                        match_score = NULL, margin_score = NULL
                    WHERE entity_type IN ('cat', 'dog')
                      AND match_state NOT IN ('ignored', 'user_confirmed')
                      AND id NOT IN (SELECT face_id FROM face_prototypes)
                    """
                )
                for media in reset_media:
                    _sync_person_tags_for_media(conn, int(media["media_id"]))
            elif req.kind == "geo":
                conn.execute(
                    "UPDATE ai_media_state SET geoclip_stage = 'pending' WHERE geoclip_stage != 'rejected'"
                )
            elif req.kind == "scene":
                conn.execute(
                    "UPDATE ai_media_state SET scene_stage = 'pending', scene_embedding_blob = NULL"
                )
            else:
                raise HTTPException(status_code=400, detail=f"지원하지 않는 모델 종류입니다: {req.kind}")

        # Bump worker generation so any in-flight work cannot commit stale vectors
        with state.ai_worker._lock:
            state.ai_worker._generation += 1
        updated_settings = state.db.get_runtime_settings()

        already_downloaded = inspect_local_model(req.kind, req.target_model_id)["downloaded"]
        if not req.download_now:
            state.model_lifecycle.set_op_state(req.kind, "idle", None, None)
            readiness = state.model_lifecycle.emit(
                updated_settings.face_model_id,
                updated_settings.scene_model_id,
                updated_settings.geo_model_id,
                updated_settings.pet_model_id,
            )
            return {
                "ok": True,
                "kind": req.kind,
                "active_model_id": req.target_model_id,
                "reembed_started": False,
                "readiness": readiness,
                "runtime": updated_settings.model_dump(),
            }

        state.model_lifecycle.start_session([(req.kind, req.target_model_id, "updating")])
        state.model_lifecycle.append_log(
            req.kind,
            "step",
            f"모델 교체 · 업데이트 세션 시작: {spec.name} ({req.target_model_id})",
        )
        readiness = _emit_readiness_now()

        def _can_auto_reembed_pet(rt: Any) -> bool:
            return bool(rt.enabled_pet_species()) and bool(get_pet_runtime_info().get("vision_available"))

        def _bg_update() -> None:
            try:
                _load_model_with_progress(req.kind, req.target_model_id, op_state="updating")
                state.model_lifecycle.set_op_state(req.kind, "idle", None, None)
                rt = state.db.get_runtime_settings()
                state.model_lifecycle.emit(
                    rt.face_model_id, rt.scene_model_id, rt.geo_model_id, rt.pet_model_id
                )
                if req.reembed_now and (req.kind != "pet" or _can_auto_reembed_pet(rt)):
                    state.ai_worker.start(mode=req.kind)
            except Exception as exc:
                state.model_lifecycle.set_op_state(
                    req.kind,
                    "error",
                    target_model_id=req.target_model_id,
                    message=f"모델 업데이트 실패: {exc}",
                )
                rt = state.db.get_runtime_settings()
                state.model_lifecycle.emit(
                    rt.face_model_id, rt.scene_model_id, rt.geo_model_id, rt.pet_model_id
                )

        if already_downloaded:
            _bg_update()
            readiness = _get_current_readiness()
        else:
            threading.Thread(target=_bg_update, name="dasfolio-model-update", daemon=True).start()

        return {
            "ok": True,
            "kind": req.kind,
            "active_model_id": req.target_model_id,
            "reembed_started": req.reembed_now and already_downloaded and (
                req.kind != "pet" or _can_auto_reembed_pet(updated_settings)
            ),
            "readiness": readiness,
            "runtime": updated_settings.model_dump(),
        }

    @app.post("/api/ai/start", dependencies=[Depends(require_access)])
    def start_ai_worker(req: AIStartReq) -> dict[str, Any]:
        readiness = _get_current_readiness()
        settings = state.db.get_runtime_settings()
        if req.mode in ("face", "both", "all") and not readiness["face"]["ready"]:
            raise HTTPException(
                status_code=409,
                detail="얼굴 Re-ID 모델이 설치되지 않았거나 업데이트 중입니다. 먼저 AI 모델을 설치/완료해 주세요.",
            )
        if req.mode in ("scene", "both", "all") and not readiness["scene"]["ready"]:
            raise HTTPException(
                status_code=409,
                detail="SigLIP 2 장면 모델이 설치되지 않았거나 업데이트 중입니다. 먼저 AI 모델을 설치/완료해 주세요.",
            )
        if req.mode in ("geo", "all") and not readiness["geo"]["ready"]:
            raise HTTPException(
                status_code=409,
                detail="GeoCLIP 위치 추정 모델이 설치되지 않았거나 업데이트 중입니다. 설정에서 위치 추정 모델을 먼저 설치해 주세요.",
            )
        if req.mode in ("both", "all") and settings.enabled_pet_species():
            pet_op = str((readiness.get("pet") or {}).get("op_state") or "idle")
            if pet_op in ("installing", "updating"):
                raise HTTPException(
                    status_code=409,
                    detail="반려동물 Re-ID 모델(DINOv2) 설치 또는 교체가 진행 중입니다. 완료 후 다시 시도해 주세요.",
                )
        if req.mode == "pet":
            if not settings.enabled_pet_species():
                raise HTTPException(
                    status_code=400,
                    detail="설정에서 고양이 또는 강아지 중 하나 이상을 먼저 선택해 주세요.",
                )
            if not get_pet_runtime_info().get("vision_available"):
                raise HTTPException(
                    status_code=409,
                    detail="이 환경에서는 Apple Vision 반려동물 감지를 사용할 수 없습니다 (Apple Silicon macOS 필요).",
                )
            if not (readiness.get("pet") or {}).get("ready"):
                raise HTTPException(
                    status_code=409,
                    detail="반려동물 Re-ID 모델(DINOv2)이 설치되지 않았거나 업데이트 중입니다. 설정에서 먼저 설치해 주세요.",
                )
        state.db.start_background(state)
        return state.ai_worker.start(
            mode=req.mode,
            storage_id=req.storage_id,
            year=req.year,
            dir_path=req.dir_path,
            reprocess_errors=req.reprocess_errors,
            reprocess_all_geo=req.reprocess_all_geo,
            reprocess_all_pet=req.reprocess_all_pet,
        )

    @app.post("/api/ai/pause", dependencies=[Depends(require_access)])
    def pause_ai_worker() -> dict[str, Any]:
        return state.ai_worker.pause()

    @app.post("/api/ai/resume", dependencies=[Depends(require_access)])
    def resume_ai_worker() -> dict[str, Any]:
        state.db.start_background(state)
        return state.ai_worker.resume()

    @app.get("/api/ai/faces/{face_id}/crop", dependencies=[Depends(require_access)])
    def serve_face_crop(face_id: int):
        p = Path(state.bootstrap.local_thumb_dir).expanduser() / "faces" / f"{face_id}.webp"
        if not p.exists():
            raise HTTPException(status_code=404, detail="얼굴 크롭 이미지를 찾을 수 없습니다.")
        return FileResponse(
            p,
            media_type="image/webp",
            headers={"Cache-Control": "private, max-age=86400"},
        )

    def _resolve_entity_types_filter(entity_type: str) -> tuple[str, ...]:
        et = (entity_type or "all").strip().lower()
        if et == "person":
            return ("person",)
        if et == "pet":
            return ("cat", "dog")
        if et in ("cat", "dog"):
            return (et,)
        return ("person", "cat", "dog")

    @app.get("/api/ai/faces/proposals", dependencies=[Depends(require_access)])
    def get_face_proposals(
        sim_threshold: float = Query(default=0.56, ge=0.35, le=0.85),
        max_proposals: int = Query(default=100, ge=1, le=1000),
        offset: int = Query(default=0, ge=0),
        cached: bool = False,
        entity_type: Literal["all", "person", "pet", "cat", "dog"] = Query(default="all"),
    ) -> dict[str, Any]:
        if cached and sim_threshold == 0.56:
            return state.db.face_directory.cached_response(
                max_proposals, offset=offset, entity_type=entity_type
            )
        proposals = build_representative_face_proposals(
            state.db,
            sim_threshold=sim_threshold,
            max_proposals=offset + max_proposals,
            entity_types=_resolve_entity_types_filter(entity_type),
        )
        return {"proposals": proposals[offset:]}

    @app.get("/api/ai/faces/review-queue", dependencies=[Depends(require_access)])
    def get_face_review_queue(
        limit: int = Query(default=100, ge=1, le=500),
        entity_type: Literal["all", "person", "pet", "cat", "dog"] = Query(default="all"),
    ) -> dict[str, Any]:
        allowed_entities = _resolve_entity_types_filter(entity_type)
        eph = ",".join("?" for _ in allowed_entities)
        with state.db.read() as conn:
            rows = conn.execute(
                f"""
                SELECT f.id AS face_id, f.media_id, f.person_id,
                       COALESCE(f.entity_type, 'person') AS entity_type,
                       f.match_score, f.margin_score,
                       f.det_score, f.quality_pass,
                       p.name AS person_name, p.cover_face_id,
                       m.filename, m.file_size, m.captured_at
                FROM face_detections f
                JOIN people p ON p.id = f.person_id
                JOIN media_items m ON m.id = f.media_id
                WHERE f.match_state = 'needs_review'
                  AND COALESCE(f.entity_type, 'person') IN ({eph})
                  AND m.is_missing = 0 AND m.hidden = 0 AND p.hidden = 0
                ORDER BY f.match_score DESC, f.id ASC
                LIMIT ?
                """,
                (*allowed_entities, min(1500, limit * 4)),
            ).fetchall()

        # Group duplicate copies of the same photo (same person + filename + file_size) into one card
        grouped: dict[tuple[int, str, int], dict[str, Any]] = {}
        ordered_items: list[dict[str, Any]] = []
        for r in rows:
            d = dict(r)
            key = (int(d["person_id"]), str(d["filename"] or ""), int(d.get("file_size") or 0))
            existing = grouped.get(key)
            if existing is not None:
                existing["duplicate_face_ids"].append(int(d["face_id"]))
                existing["duplicate_count"] += 1
                continue
            if len(ordered_items) >= limit:
                continue
            item = {
                **d,
                "face_crop_url": f"/api/ai/faces/{d['face_id']}/crop",
                "person_crop_url": f"/api/ai/faces/{d['cover_face_id']}/crop"
                if d["cover_face_id"]
                else None,
                "duplicate_face_ids": [int(d["face_id"])],
                "duplicate_count": 1,
            }
            grouped[key] = item
            ordered_items.append(item)
        return {"items": ordered_items}

    @app.post("/api/ai/faces/label", dependencies=[Depends(require_access), Depends(state.face_admission.register)])
    def label_face(req: FaceLabelReq) -> dict[str, Any]:
        from .face_history import _repair_person_cover, record_face_action, snapshot_faces_before

        now = utcnow_iso()
        db = state.db
        face_entity_type = "person"
        target_entity_type = "person"
        corrected_cluster_count = 0
        with db.write() as conn:
            f = conn.execute(
                """
                SELECT id, media_id, person_id, COALESCE(entity_type, 'person') AS entity_type,
                       embedding_blob, embedding_space
                FROM face_detections WHERE id = ?
                """,
                (req.face_id,),
            ).fetchone()
            if not f:
                raise HTTPException(status_code=404, detail="얼굴을 찾을 수 없습니다.")
            face_entity_type = str(f["entity_type"] or "person")
            target_entity_type = face_entity_type
            if req.expected_person_id is not None and f["person_id"] != req.expected_person_id:
                raise HTTPException(
                    status_code=409,
                    detail="대상 얼굴의 인물이 이미 변경되었습니다. 새로고침 후 다시 시도해 주세요.",
                )

            created_person_id: int | None = None
            person_name = ""

            pid = req.person_id
            if pid is None:
                clean_name = normalize_person_name(req.name)
                if not clean_name:
                    raise HTTPException(status_code=400, detail="이름 또는 기존 대상 ID가 필요합니다.")
                conflict = find_existing_person_any_species(conn, clean_name)
                if conflict is not None:
                    ex_pid, ex_name, ex_etype = conflict
                    if ex_etype != face_entity_type:
                        if not (ex_etype in ("cat", "dog") and face_entity_type in ("cat", "dog")):
                            raise HTTPException(
                                status_code=409,
                                detail=cross_species_name_conflict_detail(ex_name, ex_etype),
                            )
                        target_entity_type = ex_etype
                    pid = ex_pid
                    person_name = ex_name
                else:
                    cur = conn.execute(
                        """
                        INSERT INTO people (name, name_norm, entity_type, cover_face_id, hidden, created_at, updated_at)
                        VALUES (?, ?, ?, ?, 0, ?, ?)
                        """,
                        (clean_name, clean_name.casefold(), face_entity_type, req.face_id, now, now),
                    )
                    pid = int(cur.lastrowid)
                    created_person_id = pid
                    person_name = clean_name
            else:
                p_row = conn.execute(
                    "SELECT id, name, cover_face_id, COALESCE(entity_type, 'person') AS entity_type FROM people WHERE id = ? AND hidden = 0",
                    (pid,),
                ).fetchone()
                if not p_row:
                    raise HTTPException(status_code=404, detail="지정한 대상을 찾을 수 없습니다.")
                p_etype = str(p_row["entity_type"] or "person")
                if p_etype != face_entity_type:
                    if not (p_etype in ("cat", "dog") and face_entity_type in ("cat", "dog")):
                        raise HTTPException(
                            status_code=400,
                            detail="사람과 반려동물 간에는 연결할 수 없습니다.",
                        )
                    target_entity_type = p_etype
                person_name = str(p_row["name"] or "")

            species_corrected = target_entity_type != face_entity_type
            eligible_cluster_ids: list[int] = []
            if species_corrected and req.cluster_face_ids:
                import numpy as np

                cand_ids = [
                    int(cid)
                    for cid in dict.fromkeys(req.cluster_face_ids)
                    if int(cid) != int(req.face_id) and int(cid) > 0
                ]
                seed_blob = f["embedding_blob"]
                seed_space = f["embedding_space"]
                if cand_ids and seed_blob:
                    seed_vec = np.frombuffer(seed_blob, dtype=np.float32)
                    seed_norm = float(np.linalg.norm(seed_vec))
                    if seed_norm > 0 and np.isfinite(seed_norm):
                        seed_unit = seed_vec / seed_norm
                        cph = ",".join("?" for _ in cand_ids)
                        cand_rows = conn.execute(
                            f"""
                            SELECT id, embedding_blob, embedding_space
                            FROM face_detections
                            WHERE id IN ({cph})
                              AND person_id IS NULL
                              AND match_state = 'unassigned'
                              AND COALESCE(entity_type, 'person') = ?
                              AND embedding_blob IS NOT NULL
                              AND NOT EXISTS (SELECT 1 FROM face_prototypes fp WHERE fp.face_id = face_detections.id)
                              AND NOT EXISTS (SELECT 1 FROM people p WHERE p.cover_face_id = face_detections.id)
                            """,
                            (*cand_ids, face_entity_type),
                        ).fetchall()
                        for cr in cand_rows:
                            if seed_space and cr["embedding_space"] != seed_space:
                                continue
                            cvec = np.frombuffer(cr["embedding_blob"], dtype=np.float32)
                            if cvec.shape != seed_unit.shape:
                                continue
                            cnorm = float(np.linalg.norm(cvec))
                            if cnorm <= 0 or not np.isfinite(cnorm):
                                continue
                            sim = float(np.dot(seed_unit, cvec / cnorm))
                            if np.isfinite(sim) and sim >= 0.56:
                                eligible_cluster_ids.append(int(cr["id"]))

            before_faces = snapshot_faces_before(conn, [req.face_id, *eligible_cluster_ids])

            # Remove stale prototype links & clear stale cover references on any previous owner before mutating entity_type/person_id.
            affected_prev_pids: set[int] = set()
            if f["person_id"] is not None and int(f["person_id"]) != pid:
                affected_prev_pids.add(int(f["person_id"]))
            for r in conn.execute(
                "SELECT DISTINCT person_id FROM face_prototypes WHERE face_id = ? AND person_id != ?",
                (req.face_id, pid),
            ).fetchall():
                affected_prev_pids.add(int(r["person_id"]))
            for r in conn.execute(
                "SELECT id FROM people WHERE cover_face_id = ? AND id != ?",
                (req.face_id, pid),
            ).fetchall():
                affected_prev_pids.add(int(r["id"]))
            conn.execute(
                "DELETE FROM face_prototypes WHERE face_id = ? AND person_id != ?",
                (req.face_id, pid),
            )
            if affected_prev_pids:
                conn.execute(
                    "UPDATE people SET cover_face_id = NULL, updated_at = ? WHERE cover_face_id = ? AND id != ?",
                    (now, req.face_id, pid),
                )

            conn.execute(
                """
                UPDATE face_detections
                SET entity_type = ?, person_id = ?, match_state = 'user_confirmed', match_score = 1.0, margin_score = 1.0
                WHERE id = ?
                """,
                (target_entity_type, pid, req.face_id),
            )
            if eligible_cluster_ids:
                conn.executemany(
                    """
                    UPDATE face_detections
                    SET entity_type = ?
                    WHERE id = ? AND person_id IS NULL AND match_state = 'unassigned'
                    """,
                    [(target_entity_type, cid) for cid in eligible_cluster_ids],
                )
                corrected_cluster_count = len(eligible_cluster_ids)

            if created_person_id is None:
                cover_row = conn.execute(
                    "SELECT cover_face_id FROM people WHERE id = ?",
                    (pid,),
                ).fetchone()
                if cover_row and not cover_row["cover_face_id"]:
                    conn.execute(
                        "UPDATE people SET cover_face_id = ?, updated_at = ? WHERE id = ?",
                        (req.face_id, now, pid),
                    )
            if req.add_as_prototype:
                conn.execute(
                    """
                    INSERT OR IGNORE INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at)
                    VALUES (?, ?, 1, 'user', ?)
                    """,
                    (pid, req.face_id, now),
                )
            for prev_pid in affected_prev_pids:
                _repair_person_cover(conn, prev_pid)
            _sync_person_tags_for_media(conn, int(f["media_id"]))
            summary_text = (
                f"'{person_name}' 대표 이미지 지정 (종 교정 {1 + corrected_cluster_count}건)"
                if species_corrected
                else f"'{person_name}' {'대표 얼굴 지정' if req.add_as_prototype else '얼굴 지정'}"
            )
            record_face_action(
                conn,
                action_type="label",
                person_id=pid,
                person_name=person_name,
                summary=summary_text,
                before={"faces": before_faces, "created_person_id": created_person_id},
                primary_face_id=int(req.face_id),
                primary_media_id=int(f["media_id"]),
                face_count=1 + corrected_cluster_count,
                created_at=now,
            )

        suggest_group_reason: str | None = None
        if target_entity_type == "person":
            try:
                from .ai_face import detect_group_mode_candidates

                with db.read() as rconn:
                    suggest_group_reason = detect_group_mode_candidates(rconn, [pid]).get(pid)
            except Exception:
                suggest_group_reason = None

        reid_entities = tuple(sorted({face_entity_type, target_entity_type}))
        reid_stats = None
        if req.background_reid and req.run_reid_now:
            state.ai_worker.queue_reid(db, entity_types=reid_entities)
        elif req.run_reid_now:
            settings = state.db.get_runtime_settings()
            reid_stats = state.ai_worker.run_reid_tracked(
                auto_threshold=settings.face_reid_auto_threshold,
                review_threshold=settings.face_reid_review_threshold,
                margin_threshold=settings.face_reid_margin_threshold,
                entity_types=reid_entities,
                pet_auto_confirm_enabled=settings.pet_auto_confirm_enabled,
                pet_auto_threshold=settings.pet_reid_auto_threshold,
                pet_review_threshold=settings.pet_reid_review_threshold,
                pet_margin_threshold=settings.pet_reid_margin_threshold,
            )
        return {
            "ok": True,
            "person_id": pid,
            "person_name": person_name,
            "entity_type": target_entity_type,
            "corrected_cluster_count": corrected_cluster_count,
            "reid": reid_stats,
            "suggest_group_mode": suggest_group_reason is not None,
            "suggest_group_reason": suggest_group_reason,
        }

    def _apply_face_review_in_conn(
        conn: Any,
        face_ids: list[int],
        action: str,
        *,
        expand_duplicates: bool = True,
    ) -> int:
        now = utcnow_iso()
        target_ids: list[int] = []
        seen_ids: set[int] = set()
        for raw_fid in face_ids:
            fid = int(raw_fid)
            if fid in seen_ids:
                continue
            seen_ids.add(fid)
            target_ids.append(fid)

        if expand_duplicates and target_ids:
            ph = ",".join("?" for _ in target_ids)
            seed_rows = conn.execute(
                f"""
                SELECT f.id, f.person_id, m.filename, m.file_size
                FROM face_detections f
                JOIN media_items m ON m.id = f.media_id
                WHERE f.id IN ({ph})
                """,
                target_ids,
            ).fetchall()
            for sr in seed_rows:
                if sr["person_id"] is None:
                    continue
                dup_rows = conn.execute(
                    """
                    SELECT f.id
                    FROM face_detections f
                    JOIN media_items m ON m.id = f.media_id
                    WHERE f.match_state = 'needs_review'
                      AND f.person_id = ?
                      AND m.filename = ?
                      AND COALESCE(m.file_size, 0) = ?
                    """,
                    (int(sr["person_id"]), sr["filename"], int(sr["file_size"] or 0)),
                ).fetchall()
                for dr in dup_rows:
                    dfid = int(dr["id"])
                    if dfid not in seen_ids:
                        seen_ids.add(dfid)
                        target_ids.append(dfid)

        from .face_history import _repair_person_cover, record_face_action, snapshot_faces_before

        before_map = {s["id"]: s for s in snapshot_faces_before(conn, target_ids)}
        mutated_snaps: list[dict[str, Any]] = []
        affected_mids: set[int] = set()
        cover_repair_pids: set[int] = set()
        processed = 0
        for fid in target_ids:
            f = conn.execute(
                "SELECT id, media_id, person_id FROM face_detections WHERE id = ?", (fid,)
            ).fetchone()
            if not f:
                continue
            mid = int(f["media_id"])
            pid = f["person_id"]

            if action in ("confirm", "confirm_as_prototype"):
                if pid is None:
                    continue
                conn.execute(
                    "UPDATE face_detections SET match_state = 'user_confirmed', match_score = 1.0 WHERE id = ?",
                    (fid,),
                )
                if action == "confirm_as_prototype":
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at)
                        VALUES (?, ?, 0, 'user', ?)
                        """,
                        (pid, fid, now),
                    )
            elif action == "reject":
                if pid is not None:
                    cover_repair_pids.add(int(pid))
                for cr in conn.execute("SELECT id FROM people WHERE cover_face_id = ?", (fid,)).fetchall():
                    cover_repair_pids.add(int(cr["id"]))
                conn.execute(
                    """
                    UPDATE face_detections
                    SET person_id = NULL, match_state = 'unassigned', match_score = NULL, margin_score = NULL
                    WHERE id = ?
                    """,
                    (fid,),
                )
                conn.execute("DELETE FROM face_prototypes WHERE face_id = ?", (fid,))
            elif action == "ignore":
                if pid is not None:
                    cover_repair_pids.add(int(pid))
                for cr in conn.execute("SELECT id FROM people WHERE cover_face_id = ?", (fid,)).fetchall():
                    cover_repair_pids.add(int(cr["id"]))
                conn.execute(
                    """
                    UPDATE face_detections
                    SET person_id = NULL, match_state = 'ignored', match_score = NULL, margin_score = NULL
                    WHERE id = ?
                    """,
                    (fid,),
                )
                conn.execute("DELETE FROM face_prototypes WHERE face_id = ?", (fid,))

            if fid in before_map:
                mutated_snaps.append(before_map[fid])
            affected_mids.add(mid)
            processed += 1

        for cpid in cover_repair_pids:
            _repair_person_cover(conn, cpid)
        for mid in affected_mids:
            _sync_person_tags_for_media(conn, mid)

        if mutated_snaps:
            action_key_map = {
                "confirm": "review_confirm",
                "confirm_as_prototype": "review_prototype",
                "reject": "review_reject",
                "ignore": "review_ignore",
            }
            label_map = {
                "confirm": "검토 확정",
                "confirm_as_prototype": "대표 얼굴 추가",
                "reject": "매칭 해제",
                "ignore": "얼굴 무시",
            }
            first_snap = mutated_snaps[0]
            first_pid = first_snap.get("person_id")
            first_pname = ""
            if first_pid is not None:
                pr = conn.execute("SELECT name FROM people WHERE id = ?", (first_pid,)).fetchone()
                first_pname = str(pr["name"]) if pr else ""
            prefix = f"'{first_pname}' " if first_pname else ""
            suffix = f" ({len(mutated_snaps)}건)" if len(mutated_snaps) > 1 else ""
            record_face_action(
                conn,
                action_type=action_key_map.get(action, f"review_{action}"),
                person_id=first_pid,
                person_name=first_pname,
                summary=f"{prefix}{label_map.get(action, action)}{suffix}",
                before={"faces": mutated_snaps, "created_person_id": None},
                primary_face_id=int(first_snap["id"]),
                primary_media_id=int(first_snap["media_id"]),
                face_count=len(mutated_snaps),
                created_at=now,
            )
        return processed

    @app.post("/api/ai/faces/proposals/ignore", dependencies=[Depends(require_access), Depends(state.face_admission.register)])
    def ignore_face_proposal(req: IgnoreProposalReq) -> dict[str, Any]:
        from .face_history import record_face_action, snapshot_faces_before

        # A queued Re-ID may have assigned some members since the card was shown.
        ids = list(dict.fromkeys(int(fid) for fid in req.face_ids))
        with state.db.write() as conn:
            ph = ",".join("?" for _ in ids)
            eligible = [
                int(r["id"])
                for r in conn.execute(
                    f"""
                    SELECT id FROM face_detections
                    WHERE id IN ({ph}) AND match_state = 'unassigned' AND person_id IS NULL
                    """,
                    ids,
                ).fetchall()
            ]
            before_faces = snapshot_faces_before(conn, eligible)
            processed = 0
            if eligible:
                processed = conn.executemany(
                    """
                    UPDATE face_detections
                    SET match_state = 'ignored', match_score = NULL, margin_score = NULL
                    WHERE id = ? AND match_state = 'unassigned' AND person_id IS NULL
                    """,
                    [(fid,) for fid in eligible],
                ).rowcount
                if before_faces:
                    record_face_action(
                        conn,
                        action_type="proposal_ignore",
                        person_id=None,
                        person_name="",
                        summary=f"대표 얼굴 제안 무시 ({len(before_faces)}건)",
                        before={"faces": before_faces, "created_person_id": None},
                        primary_face_id=int(before_faces[0]["id"]),
                        primary_media_id=int(before_faces[0]["media_id"]),
                        face_count=len(before_faces),
                    )
        return {"ok": True, "processed": processed, "skipped": len(ids) - processed}

    @app.post("/api/ai/faces/review/batch", dependencies=[Depends(require_access), Depends(state.face_admission.register)])
    def review_faces_batch(req: FaceBatchReviewReq) -> dict[str, Any]:
        db = state.db
        had_removed_protos = False
        affected_entities: set[str] = set()
        with db.write() as conn:
            if req.action == "ignore":
                from .person_edit import check_pending_batch
                check_pending_batch(conn, req.face_ids, req.expected_people)
            if req.face_ids:
                ph = ",".join("?" for _ in req.face_ids)
                for er in conn.execute(
                    f"SELECT DISTINCT COALESCE(entity_type, 'person') AS et FROM face_detections WHERE id IN ({ph})",
                    [int(fid) for fid in req.face_ids],
                ).fetchall():
                    affected_entities.add(str(er["et"] or "person"))
                if req.action in ("reject", "ignore"):
                    had_removed_protos = bool(
                        conn.execute(
                            f"SELECT 1 FROM face_prototypes WHERE face_id IN ({ph}) LIMIT 1",
                            [int(fid) for fid in req.face_ids],
                        ).fetchone()
                    )
            processed = _apply_face_review_in_conn(conn, req.face_ids, req.action, expand_duplicates=True)
        reid_stats = None
        should_reid = (req.action == "confirm_as_prototype" or had_removed_protos) and processed > 0
        reid_entities = tuple(sorted(affected_entities)) if affected_entities else ("person",)
        if req.background_reid and should_reid:
            state.ai_worker.queue_reid(db, entity_types=reid_entities)
        elif should_reid:
            settings = state.db.get_runtime_settings()
            reid_stats = state.ai_worker.run_reid_tracked(
                auto_threshold=settings.face_reid_auto_threshold,
                review_threshold=settings.face_reid_review_threshold,
                margin_threshold=settings.face_reid_margin_threshold,
                entity_types=reid_entities,
                pet_auto_confirm_enabled=settings.pet_auto_confirm_enabled,
                pet_auto_threshold=settings.pet_reid_auto_threshold,
                pet_review_threshold=settings.pet_reid_review_threshold,
                pet_margin_threshold=settings.pet_reid_margin_threshold,
            )
        return {"ok": True, "processed": processed, "reid": reid_stats}

    @app.post("/api/ai/faces/{face_id}/review", dependencies=[Depends(require_access), Depends(state.face_admission.register)])
    def review_face(face_id: int, req: FaceReviewReq) -> dict[str, Any]:
        reid_stats = None
        db = state.db
        face_entity = "person"
        with db.write() as conn:
            if req.action == "ignore":
                from .person_edit import check_pending_batch
                check_pending_batch(conn, [face_id])
            f = conn.execute(
                "SELECT id, media_id, person_id, COALESCE(entity_type, 'person') AS entity_type FROM face_detections WHERE id = ?",
                (face_id,),
            ).fetchone()
            if not f:
                raise HTTPException(status_code=404, detail="얼굴을 찾을 수 없습니다.")
            face_entity = str(f["entity_type"] or "person")
            if req.expected_person_id is not None and f["person_id"] != req.expected_person_id:
                raise HTTPException(409, detail="후보 인물이 바뀌었습니다. 다시 확인해 주세요.")
            if req.action in ("confirm", "confirm_as_prototype") and f["person_id"] is None:
                raise HTTPException(status_code=400, detail="연결된 후보 인물이 없습니다.")
            had_removed_proto = False
            if req.action in ("reject", "ignore"):
                had_removed_proto = bool(
                    conn.execute("SELECT 1 FROM face_prototypes WHERE face_id = ? LIMIT 1", (face_id,)).fetchone()
                )
            processed = _apply_face_review_in_conn(
                conn, [face_id], req.action, expand_duplicates=req.expand_duplicates
            )

        should_reid = req.action == "confirm_as_prototype" or had_removed_proto
        if req.background_reid and should_reid:
            state.ai_worker.queue_reid(db, entity_types=(face_entity,))
        elif should_reid:
            settings = state.db.get_runtime_settings()
            reid_stats = state.ai_worker.run_reid_tracked(
                auto_threshold=settings.face_reid_auto_threshold,
                review_threshold=settings.face_reid_review_threshold,
                margin_threshold=settings.face_reid_margin_threshold,
                entity_types=(face_entity,),
                pet_auto_confirm_enabled=settings.pet_auto_confirm_enabled,
                pet_auto_threshold=settings.pet_reid_auto_threshold,
                pet_review_threshold=settings.pet_reid_review_threshold,
                pet_margin_threshold=settings.pet_reid_margin_threshold,
            )
        return {"ok": True, "processed": processed, "reid": reid_stats}

    @app.post("/api/ai/reid/run", dependencies=[Depends(require_access), Depends(state.face_admission.register)])
    def trigger_reid(
        entity_type: Literal["all", "person", "pet", "cat", "dog"] = Query(default="all"),
    ) -> dict[str, Any]:
        settings = state.db.get_runtime_settings()
        if entity_type == "all":
            entities: tuple[str, ...] = ("person",) + settings.enabled_pet_species()
        elif entity_type == "pet":
            entities = settings.enabled_pet_species() or ("cat", "dog")
        else:
            entities = (entity_type,)
        stats = state.ai_worker.run_reid_tracked(
            auto_threshold=settings.face_reid_auto_threshold,
            review_threshold=settings.face_reid_review_threshold,
            margin_threshold=settings.face_reid_margin_threshold,
            entity_types=entities,
            pet_auto_confirm_enabled=settings.pet_auto_confirm_enabled,
            pet_auto_threshold=settings.pet_reid_auto_threshold,
            pet_review_threshold=settings.pet_reid_review_threshold,
            pet_margin_threshold=settings.pet_reid_margin_threshold,
        )
        return {"ok": True, "reid": stats}

    @app.post("/api/ai/reid/flush", dependencies=[Depends(require_access), Depends(state.face_admission.register)])
    def flush_reid_now() -> dict[str, Any]:
        status = state.ai_worker.flush_reid_now(state.db)
        return {"ok": True, "reid": status}

    @app.get("/api/ai/faces/history", dependencies=[Depends(require_access)])
    def get_face_history(
        limit: int = Query(default=100, ge=1, le=500),
        offset: int = Query(default=0, ge=0),
        person_id: int | None = Query(default=None),
        include_undone: bool = Query(default=True),
    ) -> dict[str, Any]:
        from .face_history import list_face_history

        with state.db.read() as conn:
            return list_face_history(
                conn,
                limit=limit,
                offset=offset,
                person_id=person_id,
                include_undone=include_undone,
            )

    @app.post("/api/ai/faces/history/{history_id}/undo", dependencies=[Depends(require_access), Depends(state.face_admission.register)])
    def undo_face_history_item(history_id: int) -> dict[str, Any]:
        from .face_history import undo_face_action

        with state.db.write() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                res = undo_face_action(state.db, conn, history_id, _sync_person_tags_for_media)
            except KeyError as exc:
                raise HTTPException(status_code=404, detail=str(exc).strip("'"))
            except ValueError as exc:
                raise HTTPException(status_code=409, detail=str(exc))

        reid_queued = False
        if res.get("needs_reid"):
            ents = tuple(res.get("entity_types") or ("person",))
            state.ai_worker.queue_reid(state.db, entity_types=ents)
            reid_queued = True
        return {**res, "reid_queued": reid_queued}

    @app.get("/api/ai/people", dependencies=[Depends(require_access)])
    def list_people(
        entity_type: Literal["all", "person", "pet", "cat", "dog"] = Query(default="all"),
    ) -> dict[str, Any]:
        rows = state.db.face_directory.people(entity_type=entity_type)
        people = [
            {
                **dict(r),
                "entity_type": str(r.get("entity_type") or "person"),
                "is_group": bool(r.get("is_group", 0)),
                "suggest_group_mode": bool(r.get("suggest_group_mode", False)),
                "suggest_group_reason": r.get("suggest_group_reason"),
                "outlier_prototype_count": int(r.get("outlier_prototype_count") or 0),
                "crop_url": f"/api/ai/faces/{r['cover_face_id']}/crop" if r["cover_face_id"] else None,
            }
            for r in rows
        ]
        return {"people": people}

    @app.get("/api/ai/people/{person_id}/prototypes", dependencies=[Depends(require_access)])
    def get_person_prototypes(person_id: int) -> dict[str, Any]:
        from .ai_face import inspect_person_prototypes

        with state.db.read() as conn:
            result = inspect_person_prototypes(conn, person_id)
        if result is None:
            raise HTTPException(status_code=404, detail="인물을 찾을 수 없습니다.")
        return result

    @app.post(
        "/api/ai/people/{person_id}/prototypes/{face_id}/confirm",
        dependencies=[Depends(require_access), Depends(state.face_admission.register)],
    )
    def confirm_person_prototype_outlier(person_id: int, face_id: int) -> dict[str, Any]:
        from .face_history import record_face_action

        db = state.db
        now = utcnow_iso()
        entity_type = "person"
        with db.write(domains=("faces",)) as conn:
            row = conn.execute(
                """
                SELECT fp.person_id, fp.face_id, COALESCE(fp.outlier_dismissed, 0) AS outlier_dismissed,
                       COALESCE(p.is_group, 0) AS is_group,
                       COALESCE(p.entity_type, 'person') AS entity_type,
                       p.name AS person_name, f.media_id, f.embedding_blob
                FROM face_prototypes fp
                JOIN people p ON p.id = fp.person_id
                JOIN face_detections f ON f.id = fp.face_id
                JOIN media_items m ON m.id = f.media_id
                WHERE fp.person_id = ? AND fp.face_id = ?
                  AND p.hidden = 0 AND m.is_missing = 0 AND m.hidden = 0
                """,
                (person_id, face_id),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="해당 대상의 대표 이미지를 찾을 수 없습니다.")
            entity_type = str(row["entity_type"] or "person")
            if int(row["is_group"] or 0) == 1:
                raise HTTPException(status_code=400, detail="그룹(여러 명) 모드 인물에는 적용할 수 없습니다.")
            if not row["embedding_blob"]:
                raise HTTPException(status_code=400, detail="임베딩이 없는 항목입니다.")
            prev_val = int(row["outlier_dismissed"] or 0)
            if prev_val != 1:
                conn.execute(
                    "UPDATE face_prototypes SET outlier_dismissed = 1 WHERE person_id = ? AND face_id = ?",
                    (person_id, face_id),
                )
                conn.execute("UPDATE face_directory_state SET dirty = 1 WHERE id = 1")
                record_face_action(
                    conn,
                    action_type="confirm_prototype_outlier",
                    person_id=person_id,
                    person_name=str(row["person_name"] or ""),
                    summary=f"'{row['person_name']}' 대표 이미지 동일 개체 확정 (특징 반영)",
                    before={
                        "person_id": person_id,
                        "face_id": face_id,
                        "prev_outlier_dismissed": prev_val,
                    },
                    primary_face_id=face_id,
                    primary_media_id=int(row["media_id"]),
                    face_count=1,
                    created_at=now,
                )
        if prev_val != 1:
            state.ai_worker.queue_reid(db, entity_types=(entity_type,))
        return {"ok": True, "person_id": person_id, "face_id": face_id, "reid": state.ai_worker.reid.status()}

    @app.patch("/api/ai/people/{person_id}", dependencies=[Depends(require_access), Depends(state.face_admission.register)])
    def update_person(person_id: int, req: PersonUpdateReq) -> dict[str, Any]:
        from .face_history import record_face_action
        from .person_edit import rename_person

        entity_type = "person"
        with state.db.write() as conn:
            conn.execute("BEGIN IMMEDIATE")
            before_row = conn.execute(
                "SELECT id, name, cover_face_id, COALESCE(entity_type, 'person') AS entity_type, COALESCE(is_group, 0) AS is_group FROM people WHERE id=? AND hidden=0",
                (person_id,),
            ).fetchone()
            if before_row:
                entity_type = str(before_row["entity_type"] or "person")
            if req.is_group and entity_type != "person":
                raise HTTPException(status_code=400, detail="반려동물 개체는 그룹(여러 명) 모드를 지원하지 않습니다.")
            if req.name is not None:
                rename_person(state.db, conn, person_id, req.name, req.expected_name)
                if before_row:
                    after_name = normalize_person_name(req.name)
                    if after_name and after_name != str(before_row["name"]):
                        record_face_action(
                            conn,
                            action_type="rename",
                            person_id=person_id,
                            person_name=after_name,
                            summary=f"이름 변경: '{before_row['name']}' → '{after_name}'",
                            before={"person_id": person_id, "old_name": str(before_row["name"])},
                            primary_face_id=int(before_row["cover_face_id"]) if before_row["cover_face_id"] else None,
                            primary_media_id=None,
                            face_count=0,
                        )
            if req.cover_face_id is not None:
                cf_row = conn.execute(
                    "SELECT COALESCE(entity_type, 'person') AS entity_type FROM face_detections WHERE id = ?",
                    (req.cover_face_id,),
                ).fetchone()
                if not cf_row or str(cf_row["entity_type"] or "person") != entity_type:
                    raise HTTPException(status_code=400, detail="대표 이미지의 종류가 일치하지 않습니다.")
                conn.execute("UPDATE people SET cover_face_id=?, updated_at=? WHERE id=?",
                             (req.cover_face_id, utcnow_iso(), person_id))
            if req.is_group is not None:
                cur = conn.execute(
                    "UPDATE people SET is_group=?, updated_at=? WHERE id=? AND hidden=0",
                    (1 if req.is_group else 0, utcnow_iso(), person_id),
                )
                if cur.rowcount == 0:
                    raise HTTPException(status_code=404, detail="인물을 찾을 수 없습니다.")
                if before_row and bool(before_row["is_group"]) != bool(req.is_group):
                    cur_name = str(
                        (conn.execute("SELECT name FROM people WHERE id=?", (person_id,)).fetchone() or {})["name"]
                        if before_row
                        else ""
                    )
                    record_face_action(
                        conn,
                        action_type="group_toggle",
                        person_id=person_id,
                        person_name=cur_name,
                        summary=f"'{cur_name}' {'그룹(여러 명)' if req.is_group else '일반(1인)'} 모드 전환",
                        before={"person_id": person_id, "old_is_group": int(before_row["is_group"])},
                        primary_face_id=int(before_row["cover_face_id"]) if before_row["cover_face_id"] else None,
                        primary_media_id=None,
                        face_count=0,
                    )
        if req.is_group is not None:
            state.ai_worker.queue_reid(state.db, entity_types=(entity_type,))
        return {"ok": True}

    @app.post("/api/ai/people/merge", dependencies=[Depends(require_access), Depends(state.face_admission.register)])
    def merge_people(req: PersonMergeReq) -> dict[str, Any]:
        if req.source_person_id == req.target_person_id:
            raise HTTPException(status_code=400, detail="서로 다른 두 대상을 선택해 주세요.")
        target_entity_type = "person"
        with state.db.write() as conn:
            src_row = conn.execute(
                "SELECT id, COALESCE(entity_type, 'person') AS entity_type FROM people WHERE id = ? AND hidden = 0",
                (req.source_person_id,),
            ).fetchone()
            tgt_row = conn.execute(
                "SELECT id, COALESCE(entity_type, 'person') AS entity_type FROM people WHERE id = ? AND hidden = 0",
                (req.target_person_id,),
            ).fetchone()
            if not src_row or not tgt_row:
                raise HTTPException(status_code=404, detail="병합할 대상을 찾을 수 없습니다.")
            src_entity_type = str(src_row["entity_type"])
            target_entity_type = str(tgt_row["entity_type"])
            if src_entity_type != target_entity_type:
                if not (src_entity_type in ("cat", "dog") and target_entity_type in ("cat", "dog")):
                    raise HTTPException(
                        status_code=400,
                        detail="사람과 반려동물 간에는 병합할 수 없습니다.",
                    )
            from .face_history import _repair_person_cover

            moved_fids = [
                int(r["id"])
                for r in conn.execute(
                    "SELECT id FROM face_detections WHERE person_id = ?",
                    (req.source_person_id,),
                ).fetchall()
            ]
            other_cover_pids: set[int] = set()
            if moved_fids:
                mph = ",".join("?" for _ in moved_fids)
                for r in conn.execute(
                    f"SELECT id FROM people WHERE cover_face_id IN ({mph}) AND id NOT IN (?, ?)",
                    (*moved_fids, req.source_person_id, req.target_person_id),
                ).fetchall():
                    other_cover_pids.add(int(r["id"]))
                if other_cover_pids:
                    conn.execute(
                        f"UPDATE people SET cover_face_id = NULL, updated_at = ? WHERE cover_face_id IN ({mph}) AND id NOT IN (?, ?)",
                        (utcnow_iso(), *moved_fids, req.source_person_id, req.target_person_id),
                    )
            mids = [
                int(r["media_id"])
                for r in conn.execute(
                    "SELECT DISTINCT media_id FROM face_detections WHERE person_id IN (?, ?)",
                    (req.source_person_id, req.target_person_id),
                ).fetchall()
            ]
            conn.execute(
                "UPDATE face_detections SET person_id = ?, entity_type = ? WHERE person_id = ?",
                (req.target_person_id, target_entity_type, req.source_person_id),
            )
            conn.execute(
                """
                INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, outlier_dismissed, created_at)
                SELECT ?, face_id, 0, added_by, COALESCE(outlier_dismissed, 0), created_at FROM face_prototypes WHERE person_id = ?
                ON CONFLICT(person_id, face_id) DO UPDATE SET
                    outlier_dismissed = MAX(outlier_dismissed, excluded.outlier_dismissed)
                """,
                (req.target_person_id, req.source_person_id),
            )
            conn.execute("DELETE FROM people WHERE id = ?", (req.source_person_id,))
            for cpid in other_cover_pids:
                _repair_person_cover(conn, cpid)
            _repair_person_cover(conn, req.target_person_id)
            for mid in mids:
                _sync_person_tags_for_media(conn, mid)

        reid_entities = tuple(sorted({src_entity_type, target_entity_type}))
        settings = state.db.get_runtime_settings()
        reid_stats = state.ai_worker.run_reid_tracked(
            auto_threshold=settings.face_reid_auto_threshold,
            review_threshold=settings.face_reid_review_threshold,
            margin_threshold=settings.face_reid_margin_threshold,
            entity_types=reid_entities,
            pet_auto_confirm_enabled=settings.pet_auto_confirm_enabled,
            pet_auto_threshold=settings.pet_reid_auto_threshold,
            pet_review_threshold=settings.pet_reid_review_threshold,
            pet_margin_threshold=settings.pet_reid_margin_threshold,
        )
        return {"ok": True, "reid": reid_stats}

    @app.delete("/api/ai/people/{person_id}", dependencies=[Depends(require_access), Depends(state.face_admission.register)])
    def delete_person(person_id: int) -> dict[str, Any]:
        with state.db.write() as conn:
            mids = [
                int(r["media_id"])
                for r in conn.execute(
                    "SELECT DISTINCT media_id FROM face_detections WHERE person_id = ?",
                    (person_id,),
                ).fetchall()
            ]
            conn.execute(
                """
                UPDATE face_detections
                SET person_id = NULL, match_state = 'unassigned', match_score = NULL, margin_score = NULL
                WHERE person_id = ?
                """,
                (person_id,),
            )
            conn.execute("DELETE FROM people WHERE id = ?", (person_id,))
            for mid in mids:
                _sync_person_tags_for_media(conn, mid)
        return {"ok": True}

    @app.get("/api/ai/semantic-search", dependencies=[Depends(require_access)])
    def ai_semantic_search(
        stack_similar: bool = False,
        q: str = Query(..., min_length=1),
        limit: int = Query(default=60, ge=1, le=200),
    ) -> dict[str, Any]:
        readiness = _get_current_readiness()
        if not readiness["scene"]["ready"]:
            raise HTTPException(
                status_code=409,
                detail="SigLIP 2 장면 모델이 설치되지 않았거나 업데이트 중입니다.",
            )
        with state.db.read() as conn:
            groups = state.db.photo_stacks.index(conn) if stack_similar else {}
        scored = semantic_search_db(state.db, q.strip(), top_k=limit, groups=groups)
        if not scored:
            return {"items": [], "total": 0}
        score_map = {mid: sc for mid, sc in scored}
        mids = [mid for mid, _ in scored]
        ph = ",".join("?" for _ in mids)
        with state.db.read() as conn:
            st_rows = conn.execute("SELECT id, status FROM storages").fetchall()
            st_map = {int(r["id"]): r["status"] for r in st_rows}
            rows = conn.execute(
                f"SELECT * FROM media_items WHERE id IN ({ph})", mids
            ).fetchall()
        row_by_id = {int(r["id"]): dict(r) for r in rows}
        items = []
        for mid in mids:
            group = groups.get(mid, [mid])
            r = row_by_id.get(mid)
            if r:
                enriched = _enrich_media_row(r, st_map)
                enriched["stack_count"] = len(group)
                enriched["ai_score"] = score_map[mid]
                items.append(enriched)
        return {"items": items, "total": len(items)}

    # -------------------- AUDIT --------------------
    @app.get("/api/audit/summary", dependencies=[Depends(require_access)])
    def audit_summary(
        storage_id: int | None = None, verify_duplicates: bool = True
    ) -> dict[str, Any]:
        return run_integrity_audit(
            state.db,
            state.bootstrap,
            storage_id=storage_id,
            verify_duplicates_sha256=verify_duplicates,
            excluded_paths_provider=state.get_excluded_owner_paths_for_storage,
        )

    @app.post("/api/audit/purge-orphans", dependencies=[Depends(require_access)])
    def purge_orphans(storage_id: int | None = None) -> dict[str, Any]:
        with state.db.write() as conn:
            if storage_id is not None:
                orphan_rows = conn.execute(
                    "SELECT id, storage_id FROM media_items WHERE storage_id = ? AND is_missing = 1",
                    (storage_id,),
                ).fetchall()
            else:
                orphan_rows = conn.execute(
                    "SELECT id, storage_id FROM media_items WHERE is_missing = 1"
                ).fetchall()
            ids = [int(r["id"]) for r in orphan_rows]
            if ids:
                ph = ",".join("?" for _ in ids)
                conn.execute(f"DELETE FROM media_fts WHERE rowid IN ({ph})", ids)
                conn.execute(f"DELETE FROM media_items WHERE id IN ({ph})", ids)
                for r in orphan_rows:
                    record_presence_event(
                        conn,
                        media_id=int(r["id"]),
                        storage_id=int(r["storage_id"]),
                        event_type="deleted",
                    )
        return {"purged": len(ids)}

    @app.post("/api/audit/retry-failed", dependencies=[Depends(require_access)])
    def retry_failed(storage_id: int | None = None) -> dict[str, Any]:
        return state.indexer.start_scan(
            storage_id=storage_id, job_type="retry_failed", retry_failed=True
        )

    @app.post("/api/audit/rebuild-missing-thumbs", dependencies=[Depends(require_access)])
    def rebuild_missing_thumbs(storage_id: int | None = None) -> dict[str, Any]:
        audit = run_integrity_audit(
            state.db,
            state.bootstrap,
            storage_id=storage_id,
            verify_duplicates_sha256=False,
            excluded_paths_provider=state.get_excluded_owner_paths_for_storage,
        )
        ids = [x["id"] for x in audit["missing_thumbs"]]
        if ids:
            with state.db.write() as conn:
                ph = ",".join("?" for _ in ids)
                conn.execute(
                    f"UPDATE media_items SET index_stage = 'discovered', index_error = NULL WHERE id IN ({ph})",
                    ids,
                )
            state.indexer.start_scan(storage_id=storage_id, job_type="rebuild_thumbs")
        return {"queued": len(ids)}

    def _serve_thumb_response(media_id: int, *, fallback: bool = False):
        with state.db.read() as conn:
            m = conn.execute(
                "SELECT storage_id, thumb_rel_path, thumb_location FROM media_items WHERE id = ?",
                (media_id,),
            ).fetchone()
            if not m or not m["thumb_rel_path"]:
                raise HTTPException(status_code=404, detail="썸네일이 없습니다.")
            st = conn.execute("SELECT * FROM storages WHERE id = ?", (m["storage_id"],)).fetchone()

        if m["thumb_location"] == "das" and st:
            st_dict = dict(st)
            is_online, root_abs, mount_path = resolve_storage_mount(st_dict)
            if not is_online:
                raise HTTPException(status_code=503, detail="DAS 미연결 상태입니다.")
            st_dict["status"] = "online"
            st_dict["root_abs_path"] = root_abs
            st_dict["last_mount_path"] = mount_path
            base, _ = get_storage_thumb_dir(st_dict, state.bootstrap.local_thumb_dir, "das")
        else:
            base = Path(state.bootstrap.local_thumb_dir).expanduser()

        p = base / m["thumb_rel_path"]
        if not p.exists():
            raise HTTPException(status_code=404, detail="썸네일 파일을 찾을 수 없습니다.")
        headers = (
            {"Cache-Control": "no-store", "X-Dasfolio-Preview-Fallback": "thumb"}
            if fallback
            else {"Cache-Control": "private, max-age=86400"}
        )
        return FileResponse(p, media_type="image/webp", headers=headers)

    # -------------------- MEDIA STREAMING & PREVIEWS --------------------
    @app.get("/api/media/{media_id}/thumb", dependencies=[Depends(require_access)])
    def serve_thumb(media_id: int):
        return _serve_thumb_response(media_id, fallback=False)

    @app.get("/api/media/{media_id}/preview", dependencies=[Depends(require_access)])
    def serve_preview(media_id: int):
        settings = state.db.get_runtime_settings()
        with state.db.read() as conn:
            m = conn.execute(
                "SELECT * FROM media_items WHERE id = ?", (media_id,)
            ).fetchone()
            if not m:
                raise HTTPException(status_code=404, detail="미디어를 찾을 수 없습니다.")
            st = conn.execute("SELECT * FROM storages WHERE id = ?", (m["storage_id"],)).fetchone()
            if not st:
                raise HTTPException(status_code=404, detail="스토리지가 없습니다.")

        st_dict = dict(st)
        is_online, root_abs, mount_path = resolve_storage_mount(st_dict)
        st_dict["status"] = "online" if is_online else "offline"
        st_dict["root_abs_path"] = root_abs
        st_dict["last_mount_path"] = mount_path

        cache_base, cache_loc = get_storage_preview_cache_dir(
            st_dict,
            state.bootstrap.local_preview_dir,
            settings.default_preview_location,
            strict_das_readonly=settings.strict_das_readonly,
        )
        bucket = f"{media_id // 1000:04d}"
        preview_rel = f"{bucket}/{media_id}_1920.webp"
        preview_path = cache_base / preview_rel

        if preview_path.exists():
            try:
                os.utime(preview_path, None)  # refresh atime for LRU
            except OSError:
                pass
            return FileResponse(
                preview_path,
                media_type="image/webp",
                headers={"Cache-Control": "private, max-age=86400"},
            )

        if not is_online:
            # Graceful fallback to local grid thumb when DAS is offline (never cache under /preview)
            return _serve_thumb_response(media_id, fallback=True)

        vol_uuid = (st_dict.get("volume_uuid") or "").strip() or None
        try:
            with state.storage_coord.track_read(int(m["storage_id"]), volume_uuid=vol_uuid) as cancel_ev:
                if cancel_ev.is_set():
                    state.diagnostics.record_incident(
                        "preview_quiesce_fallback",
                        feature="사진 프리뷰",
                        target=str(m["filename"] or f"media#{media_id}"),
                        detail="온라인 저장소 읽기 취소로 고해상도 프리뷰 대신 저해상도 썸네일이 표시되었습니다.",
                        severity="warning",
                        heal_action="resume_storage",
                    )
                    return _serve_thumb_response(media_id, fallback=True)
                src_path = Path(root_abs) / m["rel_path"]
                if not src_path.exists():
                    raise HTTPException(status_code=404, detail="원본 파일을 찾을 수 없습니다.")

                mark_managed_cache_dir(cache_base)
                with state.storage_coord.get_preview_lock(media_id):
                    if not preview_path.exists():
                        generate_webp_image(
                            src_path=src_path,
                            dest_path=preview_path,
                            media_type=m["media_type"],
                            max_edge=1920,
                            quality=86,
                        )
                        evict_lru_cache(cache_base, settings.preview_cache_max_gb)
        except StorageQuiescingError:
            state.diagnostics.record_incident(
                "preview_quiesce_fallback",
                feature="사진 프리뷰",
                target=str(m["filename"] or f"media#{media_id}"),
                detail="저장소 읽기 잠김(quiesce)으로 인해 고해상도 프리뷰 대신 400px 썸네일이 반환되었습니다.",
                severity="critical",
                heal_action="resume_storage",
            )
            return _serve_thumb_response(media_id, fallback=True)

        with state.db.write() as conn:
            conn.execute(
                """
                UPDATE media_items
                SET preview_rel_path = ?, preview_location = ?, preview_cached_at = ?
                WHERE id = ?
                """,
                (preview_rel, cache_loc, utcnow_iso(), media_id),
            )

        return FileResponse(
            preview_path,
            media_type="image/webp",
            headers={"Cache-Control": "private, max-age=86400"},
        )

    @app.get("/api/media/{media_id}/original", dependencies=[Depends(require_access)])
    def serve_original(media_id: int, request: Request):
        with state.db.read() as conn:
            m = conn.execute(
                "SELECT storage_id, rel_path, filename FROM media_items WHERE id = ?",
                (media_id,),
            ).fetchone()
            if not m:
                raise HTTPException(status_code=404, detail="미디어를 찾을 수 없습니다.")
            st = conn.execute("SELECT * FROM storages WHERE id = ?", (m["storage_id"],)).fetchone()
            if not st:
                raise HTTPException(status_code=404, detail="스토리지가 없습니다.")

        st_dict = dict(st)
        vol_uuid = (st_dict.get("volume_uuid") or "").strip() or None
        storage_id_val = int(m["storage_id"])
        is_online, root_abs, _ = resolve_storage_mount(st_dict)
        if not is_online:
            raise HTTPException(status_code=503, detail="DAS가 연결되어 있지 않습니다.")

        file_path = Path(root_abs) / m["rel_path"]
        if not is_path_within_root(file_path, root_abs) or not file_path.exists():
            raise HTTPException(status_code=404, detail="원본 파일을 찾을 수 없습니다.")

        if state.storage_coord.is_quiescing(storage_id_val, vol_uuid):
            state.diagnostics.record_incident(
                "video_quiesce_blocked",
                feature="원본 · 동영상 재생",
                target=str(m["filename"] or f"media#{media_id}"),
                detail="저장소 읽기 잠김(quiesce) 상태로 원본 파일/동영상 스트리밍이 차단되었습니다.",
                severity="critical",
                heal_action="resume_storage",
            )
            raise HTTPException(status_code=503, detail="DAS 안전 분리가 진행 중입니다.")

        file_size = file_path.stat().st_size
        mime, _ = mimetypes.guess_type(m["filename"])
        media_type_hdr = mime or "application/octet-stream"
        range_header = request.headers.get("range")

        if not range_header:
            def iter_full():
                try:
                    with state.storage_coord.track_read(storage_id_val, volume_uuid=vol_uuid) as cancel_ev:
                        with file_path.open("rb") as f:
                            while not cancel_ev.is_set():
                                chunk = f.read(65536)
                                if not chunk:
                                    break
                                yield chunk
                except StorageQuiescingError:
                    return

            return StreamingResponse(
                iter_full(),
                media_type=media_type_hdr,
                headers={
                    "Accept-Ranges": "bytes",
                    "Content-Length": str(file_size),
                    "Content-Disposition": _content_disposition_inline(m["filename"]),
                },
            )

        # HTTP Range streaming for video scrubbing (RFC 9110 including suffix ranges like bytes=-500)
        try:
            start, end = parse_http_range(range_header, file_size)
        except ValueError:
            raise HTTPException(
                status_code=416,
                detail="Invalid Range",
                headers={"Content-Range": f"bytes */{file_size}"},
            )

        length = end - start + 1

        def iter_range():
            try:
                with state.storage_coord.track_read(storage_id_val, volume_uuid=vol_uuid) as cancel_ev:
                    with file_path.open("rb") as f:
                        f.seek(start)
                        remaining = length
                        while remaining > 0 and not cancel_ev.is_set():
                            chunk = f.read(min(65536, remaining))
                            if not chunk:
                                break
                            remaining -= len(chunk)
                            yield chunk
            except StorageQuiescingError:
                return

        return StreamingResponse(
            iter_range(),
            status_code=206,
            media_type=media_type_hdr,
            headers={
                "Content-Range": f"bytes {start}-{end}/{file_size}",
                "Accept-Ranges": "bytes",
                "Content-Length": str(length),
            },
        )

    # -------------------- PUBLIC LINK SHARE (LOCAL OWNER ONLY) --------------------
    @app.get("/api/public-share/csrf", dependencies=[Depends(_require_public_share_guard)])
    def get_public_share_csrf():
        return {"csrf_token": state.public_share_csrf_token}

    @app.get("/api/public-share/config", dependencies=[Depends(_require_public_share_guard)])
    def get_public_share_config():
        return state.public_share.get_config_status()

    @app.put("/api/public-share/config", dependencies=[Depends(_require_public_share_guard)])
    async def save_public_share_config(req: PublicShareConfigReq):
        try:
            return await run_in_threadpool(
                state.public_share.save_config,
                worker_url=req.worker_url,
                admin_token=req.admin_token,
                provider=req.provider,
            )
        except PublicShareError as exc:
            _raise_share_http(exc)

    @app.delete("/api/public-share/config", dependencies=[Depends(_require_public_share_guard)])
    def clear_public_share_config():
        return state.public_share.clear_config()

    @app.post("/api/public-share/test", dependencies=[Depends(_require_public_share_guard)])
    async def test_public_share_connection():
        try:
            return await run_in_threadpool(state.public_share.test_connection)
        except PublicShareError as exc:
            _raise_share_http(exc)

    @app.post("/api/public-share/preflight", dependencies=[Depends(_require_public_share_guard)])
    def preflight_public_share(req: PublicSharePreflightReq):
        try:
            return state.public_share.preflight(
                state.db, album_id=req.album_id, media_ids=req.media_ids
            )
        except PublicShareError as exc:
            _raise_share_http(exc)

    @app.post("/api/public-share/shares", dependencies=[Depends(_require_public_share_guard)])
    def create_public_share(req: PublicShareCreateReq):
        try:
            return state.public_share.start_share_job(
                state.db,
                album_id=req.album_id,
                media_ids=req.media_ids,
                title=req.title,
                ttl_hours=req.ttl_hours,
                allow_download=req.allow_download,
                show_captured_date=req.show_captured_date,
                pin=req.pin,
                skip_offline=req.skip_offline,
            )
        except PublicShareError as exc:
            _raise_share_http(exc)

    @app.get("/api/public-share/jobs/{job_id}", dependencies=[Depends(_require_public_share_guard)])
    def get_public_share_job(job_id: str):
        job = state.public_share.get_job(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="공유 작업을 찾을 수 없습니다.")
        return job

    @app.post(
        "/api/public-share/jobs/{job_id}/cancel",
        dependencies=[Depends(_require_public_share_guard)],
    )
    def cancel_public_share_job(job_id: str):
        try:
            return state.public_share.cancel_job(job_id)
        except PublicShareError as exc:
            _raise_share_http(exc)

    @app.post(
        "/api/public-share/jobs/{job_id}/ack-pin",
        dependencies=[Depends(_require_public_share_guard)],
    )
    def ack_public_share_job_pin(job_id: str):
        state.public_share.ack_job_pin(job_id)
        return {"ok": True}

    @app.get("/api/public-share/shares", dependencies=[Depends(_require_public_share_guard)])
    async def list_public_shares(sync: bool = Query(default=True)):
        return await run_in_threadpool(state.public_share.list_shares, sync_remote=sync)

    @app.post(
        "/api/public-share/shares/{share_id}/pin",
        dependencies=[Depends(_require_public_share_guard)],
    )
    async def reset_public_share_pin(share_id: str, req: PublicSharePinResetReq):
        try:
            return await run_in_threadpool(
                state.public_share.reset_share_pin, share_id, req.pin
            )
        except PublicShareError as exc:
            _raise_share_http(exc)

    @app.delete(
        "/api/public-share/shares/{share_id}",
        dependencies=[Depends(_require_public_share_guard)],
    )
    async def revoke_public_share(share_id: str):
        try:
            return await run_in_threadpool(state.public_share.revoke_share, share_id)
        except PublicShareError as exc:
            _raise_share_http(exc)

    # -------------------- STATIC FRONTEND SPA --------------------
    frontend_dist = _find_frontend_dist()
    if frontend_dist is not None:
        assets_dir = frontend_dist / "assets"
        if assets_dir.is_dir():
            app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

        frontend_root = frontend_dist.resolve()

        @app.get("/{full_path:path}")
        def serve_spa(full_path: str):
            if full_path.startswith("api/"):
                return JSONResponse({"detail": "Not Found"}, status_code=404)
            if full_path:
                try:
                    candidate = (frontend_root / full_path).resolve()
                    if candidate.is_relative_to(frontend_root) and candidate.is_file():
                        return FileResponse(candidate)
                except (OSError, ValueError):
                    pass
            return FileResponse(
                frontend_root / "index.html",
                headers={"Cache-Control": "no-store, no-cache, must-revalidate"},
            )

    return app

