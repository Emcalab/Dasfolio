"""Isolated, allowlisted mobile API over the desktop's shared state."""
import contextvars
import mimetypes
import sqlite3
from contextlib import ExitStack, contextmanager
from datetime import date, datetime
from pathlib import Path
from typing import Literal

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import AliasChoices, BaseModel, ConfigDict, Field, ValidationError
from starlette.concurrency import run_in_threadpool

from .ai_face import (
    build_representative_face_proposals,
    cross_species_name_conflict_detail,
    find_existing_person_any_species,
    find_existing_person_id,
    normalize_person_name,
    run_high_precision_reid,
)
from .ai_scene import semantic_search_db
from .app import (AlbumCreateReq, AlbumSaveFromFilterReq, AppState, BatchMediaReq,
                  FaceBatchReviewReq, FaceLabelReq, FaceReviewReq, IgnoreProposalReq, MediaUpdateReq,
                  RotateMediaReq, SmartCategoryReq)
from .album_rules import (
    BEST_SHOT_SCORE_SQL,
    add_rules,
    append_mobile_query,
    build_media_types_clause,
    parse_media_types,
    select_dashboard_featured_rows,
)
from .similar import timeline_key
from .db import utcnow_iso
from .face_directory import MOBILE_VISIBLE as VISIBLE
from .media_utils import generate_webp_image
from .mobile_backup import MAX_CHUNK_BYTES, MobileBackupService, attach_backup_members
from .mobile_security import AuthenticatedDevice, AuthError
from .storage_coord import StorageQuiescingError, parse_http_range
from .volumes import get_storage_thumb_dir, resolve_storage_mount

BASE = "/api/mobile/v1"
MOBILE_ALLOWED_ROUTES: frozenset[tuple[str, str]] = frozenset(
    (method, BASE + "/" + path)
    for method, paths in {
        "GET": """health session debug/roles dashboard timeline/buckets media media/{media_id}
            media/{media_id}/similar media/{media_id}/thumb media/{media_id}/preview media/{media_id}/stream
            media/{media_id}/original facets tags map/clusters raw/summary directories albums smart-categories
            people faces/{face_id}/crop faces/proposals faces/review-queue faces/reid/status status audit/summary changes
            backup/targets backup/folders backup/uploads/{upload_id} backup/presence/changes""",
        "POST": """pair/submit pair/poll session/rotate media/batch media/metadata media/{media_id}/rotate search search/semantic
            albums albums/save-from-filter smart-categories faces/label faces/proposals/ignore faces/review/batch faces/{face_id}/review
            indexer/pause indexer/resume indexer/sync
            backup/folders backup/check backup/uploads/init backup/uploads/{upload_id}/complete""",
        "PATCH": "media/{media_id} people/{person_id}",
        "PUT": "albums/{album_id}/items/{media_id} backup/uploads/{upload_id}/chunk",
        "DELETE": """session media/{media_id}/ai-location albums/{album_id}/items/{media_id}
            albums/{album_id} smart-categories/{cat_id} backup/uploads/{upload_id}""",
    }.items() for path in paths.split()
)

FACES = f"""FROM face_detections f JOIN media_items m ON f.media_id=m.id
            LEFT JOIN people p ON p.id=f.person_id WHERE {VISIBLE} AND coalesce(p.hidden,0)=0"""


class Pair(BaseModel):
    pair_id: str | None = None
    secret_or_code: str = Field(validation_alias=AliasChoices("secret_or_code", "code", "secret"))
    passphrase: str
    device_name: str = "Mobile"
    platform: str = "unknown"
    app_version: str = ""


class Poll(BaseModel):
    pair_id: str
    poll_secret: str


class BackupMemberDTO(BaseModel):
    id: int
    kind: str
    storage_id: int


class Media(BaseModel):
    stack_count: int | None = None
    id: int
    storage_id: int
    filename: str
    ext: str = ""
    media_type: str
    file_size: int = 0
    captured_at: str | None
    date_estimated: bool | None = None
    width: int | None
    height: int | None
    duration_sec: float | None
    place_display: str | None
    place_country: str | None = None
    gps_source: str | None = None
    gps_confidence: float | None = None
    camera_model: str | None
    lens_model: str | None = None
    focal_length: float | None = None
    aperture: float | None = None
    shutter_speed: str | None = None
    iso: int | None = None
    pair_group_id: str | None = None
    favorite: bool
    rating: int
    pick_flag: str
    updated_at: str
    is_online: bool = False
    dir_path: str | None = None
    ai_score: float | None = None
    backup_members: list[BackupMemberDTO] | None = None


class MediaTagDTO(BaseModel):
    id: int
    name: str
    category: str
    source: str
    confidence: float


class MediaAlbumDTO(BaseModel):
    id: int
    name: str


class MediaFaceDTO(BaseModel):
    id: int
    entity_type: str = "person"
    bbox_x: float
    bbox_y: float
    bbox_w: float
    bbox_h: float
    person_id: int | None = None
    person_name: str | None = None
    match_state: str
    match_score: float | None = None


class PhotoMatch(BaseModel):
    id: int
    filename: str
    kind: Literal["original", "exact", "similar"]


class MediaDetail(Media):
    tags: list[MediaTagDTO] = Field(default_factory=list)
    albums: list[MediaAlbumDTO] = Field(default_factory=list)
    faces: list[MediaFaceDTO] = Field(default_factory=list)


class PersonRename(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=100)
    expected_name: str


class MetadataEdit(BaseModel):
    write_originals: bool = Field(default=False, strict=True)
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    media_ids: list[int] = Field(min_length=1, max_length=1000)
    capture_date: str | None = Field(default=None, pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
    place_name: str | None = Field(default=None, min_length=1, max_length=150)


class BackupCheckItemReq(BaseModel):
    model_config = ConfigDict(extra="forbid")
    client_id: str = Field(min_length=1, max_length=256)
    file_size: int = Field(gt=0)
    sha256: str = Field(min_length=64, max_length=64, pattern=r"^[0-9a-fA-F]{64}$")
    resource_type: Literal["primary", "live_video"] = "primary"
    filename: str | None = Field(default=None, max_length=255)


class BackupCheckReq(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode: Literal["backup", "badge_only"] = "backup"
    items: list[BackupCheckItemReq] = Field(min_length=1, max_length=200)


class BackupUploadInitReq(BaseModel):
    model_config = ConfigDict(extra="forbid")
    storage_id: int = Field(gt=0)
    target_subdir: str = Field(min_length=1, max_length=512)
    filename: str = Field(min_length=1, max_length=255)
    file_size: int = Field(gt=0)
    sha256: str = Field(min_length=64, max_length=64, pattern=r"^[0-9a-fA-F]{64}$")
    resource_type: Literal["primary", "live_video"] = "primary"
    live_group_id: str | None = Field(default=None, max_length=256)
    captured_local_yymmdd: str | None = Field(default=None, pattern=r"^[0-9]{6}$")
    captured_at_ms: int | None = None
    source_mtime_ms: int | None = None


class BackupFolderCreateReq(BaseModel):
    model_config = ConfigDict(extra="forbid")
    storage_id: int = Field(gt=0)
    folder_name: str = Field(min_length=1, max_length=120)


class BackupUploadCompleteReq(BaseModel):
    model_config = ConfigDict(extra="forbid")
    lease_generation: int = Field(ge=1)


class MediaPage(BaseModel):
    items: list[Media]
    total: int


class Changes(BaseModel):
    items: list[Media]
    catalog_epoch: int


class Filters(BaseModel):
    model_config = ConfigDict(extra="forbid")
    workspace: Literal["shared", "personal"] | None = None
    q: str = Field("", max_length=256, validation_alias=AliasChoices("q", "query"))
    media_type: str | None = None
    raw_ext: str | None = None
    raw_pair_filter: str | None = None
    stack_pairs: bool = False
    storage_id: int | None = None
    favorite: bool | None = None
    rating: int | None = None
    min_rating: int | None = None
    pick_flag: str | None = None
    year: int | None = None
    month: int | None = None
    start_year: int | None = Field(default=None, ge=1900, le=2100)
    start_month: int | None = Field(default=None, ge=1, le=12)
    place_country: str | None = None
    gps_source: str | None = None
    camera_model: str | None = None
    lens_model: str | None = None
    dir_path: str | None = None
    album_id: int | None = None
    tag_id: int | None = None
    tag_ids: list[int] | None = None
    tag_match: Literal["and", "or"] = "and"
    person_id: int | None = None
    min_lat: float | None = Field(default=None, ge=-90.0, le=90.0)
    max_lat: float | None = Field(default=None, ge=-90.0, le=90.0)
    min_lon: float | None = Field(default=None, ge=-180.0, le=180.0)
    max_lon: float | None = Field(default=None, ge=-180.0, le=180.0)
    sort: Literal["newest", "oldest"] = "newest"


class Search(Filters):
    stack_similar: bool = False
    limit: int = Field(60, ge=1, le=200)
    offset: int = Field(0, ge=0)


class Semantic(BaseModel):
    filters: Filters | None = None
    stack_similar: bool = False
    q: str = Field(min_length=1, max_length=256, validation_alias=AliasChoices("q", "query"))
    limit: int = Field(60, ge=1, le=200)


def require(device, scope):
    if scope not in device.scopes:
        raise AuthError("INSUFFICIENT_SCOPE", "권한이 부족합니다.", 403)


def media_dto(row, device, score=None, online_storages: set[int] | None = None):
    data = dict(row)
    if data.get("date_source") in ("filename", "folder"):
        data["date_estimated"] = True
    if data.get("date_source") == "mtime":
        data["captured_at"] = None
    if "search:folders" not in device.scopes:
        data.pop("dir_path", None)
        # The catalog pair key embeds a folder path. Only the badge is needed here.
        if data.get("pair_group_id"):
            data["pair_group_id"] = f"paired-{data['id']}"
    is_online = (int(data["storage_id"]) in online_storages) if online_storages is not None else False
    return Media(**data, is_online=is_online, ai_score=score)


def conditions(filters, device):
    clauses, args = [VISIBLE], []
    if filters.year is not None or filters.month is not None:
        clauses.append("m.date_source IS NOT 'mtime'")
    if filters.start_year is not None:
        order_dir = "ASC" if getattr(filters, "sort", "newest") == "oldest" else "DESC"
        key = timeline_key(order_dir)
        if order_dir == "DESC":
            if filters.start_month is not None and filters.start_month < 12:
                bound = f"{filters.start_year:04d}-{filters.start_month + 1:02d}-01"
            else:
                bound = f"{filters.start_year + 1:04d}-01-01"
            clauses.append(f"({key}, m.id) < (?, 0)")
            args.append(bound)
        else:
            month_val = filters.start_month if filters.start_month is not None else 1
            bound = f"{filters.start_year:04d}-{month_val:02d}-01"
            clauses.append(f"({key}, m.id) > (?, 0)")
            args.append(bound)
    if filters.dir_path is not None:
        require(device, "search:folders")
    if filters.person_id is not None:
        require(device, "people:read")
    for key in (
        "storage_id",
        "favorite",
        "rating",
        "pick_flag",
        "year",
        "month",
        "place_country",
        "camera_model",
        "lens_model",
        "dir_path",
    ):
        value = getattr(filters, key)
        if value is not None:
            column = "capture_" + key if key in ("year", "month") else key
            clauses.append(f"m.{column}=?")
            args.append(value)
    media_types = parse_media_types(filters.media_type, strict=True)
    mt_clause, mt_params = build_media_types_clause(media_types, "m")
    if mt_clause:
        clauses.append(mt_clause)
        args.extend(mt_params)
    if filters.min_rating is not None and filters.min_rating > 0:
        clauses.append("m.rating >= ?")
        args.append(filters.min_rating)
    if filters.raw_ext:
        ext_norm = filters.raw_ext if filters.raw_ext.startswith(".") else f".{filters.raw_ext}"
        clauses.append("lower(m.ext)=?")
        args.append(ext_norm.lower())
    if filters.raw_pair_filter == "paired":
        clauses.append("m.pair_group_id IS NOT NULL")
    elif filters.raw_pair_filter == "raw_only":
        clauses.append("m.media_type='raw' AND m.pair_group_id IS NULL")
    if filters.stack_pairs and "raw" not in media_types:
        clauses.append("NOT (m.media_type='raw' AND m.pair_group_id IS NOT NULL)")
    if filters.gps_source == "none":
        clauses.append("m.gps_lat IS NULL")
    elif filters.gps_source in ("exif", "inferred_time", "inferred_folder", "ai_estimated"):
        clauses.append("m.gps_source=?")
        args.append(filters.gps_source)
    if filters.min_lat is not None and filters.max_lat is not None:
        clauses.append("m.gps_lat IS NOT NULL AND m.gps_lat BETWEEN ? AND ?")
        args.extend([float(min(filters.min_lat, filters.max_lat)), float(max(filters.min_lat, filters.max_lat))])
    if filters.min_lon is not None and filters.max_lon is not None:
        lo, hi = float(filters.min_lon), float(filters.max_lon)
        if lo <= hi:
            clauses.append("m.gps_lon IS NOT NULL AND m.gps_lon BETWEEN ? AND ?")
            args.extend([lo, hi])
        else:
            clauses.append("m.gps_lon IS NOT NULL AND (m.gps_lon >= ? OR m.gps_lon <= ?)")
            args.extend([lo, hi])
    if filters.album_id is not None:
        clauses.append("m.id IN (SELECT media_id FROM album_items WHERE album_id=?)")
        args.append(filters.album_id)
    if filters.person_id is not None:
        clauses.append("""m.id IN (SELECT f.media_id FROM face_detections f JOIN people p
            ON p.id=f.person_id WHERE p.hidden=0 AND p.id=? AND
            f.match_state IN ('user_confirmed','auto_confirmed'))""")
        args.append(filters.person_id)
    tags = "FROM media_tags mt JOIN tags t ON mt.tag_id=t.id WHERE mt.media_id=m.id"
    if "search:folders" not in device.scopes:
        tags += " AND t.category!='folder' AND mt.source!='folder_rule'"
    if "people:read" not in device.scopes:
        tags += " AND t.category!='person'"
    selected_tag_ids: list[int] = []
    if filters.tag_id is not None:
        selected_tag_ids.append(int(filters.tag_id))
    if filters.tag_ids:
        for tid in filters.tag_ids:
            itid = int(tid)
            if itid not in selected_tag_ids:
                selected_tag_ids.append(itid)
    if selected_tag_ids:
        if filters.tag_match == "or" and len(selected_tag_ids) > 1:
            placeholders = ",".join("?" for _ in selected_tag_ids)
            clauses.append(f"EXISTS (SELECT 1 {tags} AND t.id IN ({placeholders}))")
            args.extend(selected_tag_ids)
        else:
            for tid in selected_tag_ids:
                clauses.append(f"EXISTS (SELECT 1 {tags} AND t.id=?)")
                args.append(tid)
    append_mobile_query(clauses, args, filters.q, tags, "search:folders" in device.scopes)
    return " AND ".join(clauses), args


def one(conn, sql, params):
    row = conn.execute(sql, params).fetchone()
    if row is None:
        raise HTTPException(404)
    return row


def visible(conn, mid):
    return one(conn, f"SELECT m.* FROM media_items m WHERE {VISIBLE} AND m.id=?", (mid,))


def inside(base, relative):
    root = Path(base).expanduser().resolve()
    path = (root / relative).resolve()
    if not relative or Path(relative).is_absolute() or not path.is_relative_to(root):
        raise HTTPException(404)
    return path


class _AIWorkerWorkspaceProxy:
    """Routes .reid / queue_reid to the active personal workspace's ReIDQueue while dynamically delegating to owner's ai_worker."""

    def __init__(self, owner_state: AppState, get_ws):
        self._owner_state = owner_state
        self._get_ws = get_ws

    @property
    def _owner_ai(self):
        return getattr(self._owner_state, "ai_worker", None)

    @property
    def reid(self):
        ws = self._get_ws()
        if ws is not None:
            return ws.reid_queue
        ai = self._owner_ai
        return ai.reid if ai is not None else None

    def queue_reid(self, db=None, entity_types: tuple[str, ...] | None = None):
        ws = self._get_ws()
        if ws is not None:
            target_db = db if db is not None else ws.db
            ai = self._owner_ai
            analysis = getattr(ai, "_thread", None) if ai is not None else None
            return ws.reid_queue.enqueue(target_db, analysis, entity_types=entity_types)
        return self._owner_ai.queue_reid(db, entity_types=entity_types)

    def __getattr__(self, name: str):
        ai = self._owner_ai
        if ai is None:
            raise AttributeError(name)
        return getattr(ai, name)


class _WorkspaceStateProxy:
    """Request-scoped proxy over AppState that isolates db/bootstrap/indexer/mobile_backup/reid per workspace."""

    def __init__(self, owner_state: AppState, ws_var: contextvars.ContextVar):
        self._owner = owner_state
        self._ws_var = ws_var
        self._ai_proxy = _AIWorkerWorkspaceProxy(owner_state, ws_var.get)

    @property
    def workspace_id(self) -> str:
        ws = self._ws_var.get()
        return ws.workspace_id if ws is not None else "owner"

    @property
    def db(self):
        ws = self._ws_var.get()
        return ws.db if ws is not None else self._owner.db

    @property
    def bootstrap(self):
        ws = self._ws_var.get()
        return ws.bootstrap if ws is not None else self._owner.bootstrap

    @property
    def indexer(self):
        ws = self._ws_var.get()
        return ws.indexer if ws is not None else self._owner.indexer

    @property
    def mobile_backup(self):
        ws = self._ws_var.get()
        return ws.mobile_backup if ws is not None else self._owner.mobile_backup

    @property
    def face_admission(self):
        ws = self._ws_var.get()
        return ws.face_admission if ws is not None else self._owner.face_admission

    @property
    def ai_worker(self):
        if self._ws_var.get() is None and getattr(self._owner, "ai_worker", None) is None:
            return None
        return self._ai_proxy

    def __getattr__(self, name: str):
        return getattr(self._owner, name)


def create_mobile_app(owner_state: AppState, *, include_openapi: bool = False) -> FastAPI:
    app = FastAPI(docs_url=None, redoc_url=None, redirect_slashes=False,
                  openapi_url=BASE + "/openapi.json" if include_openapi else None)
    active_ws_var: contextvars.ContextVar = contextvars.ContextVar("dasfolio_mobile_active_ws", default=None)
    active_ws_mode_var: contextvars.ContextVar[str] = contextvars.ContextVar("dasfolio_mobile_ws_mode", default="shared")
    state = _WorkspaceStateProxy(owner_state, active_ws_var)
    security = owner_state.mobile_security
    coord = owner_state.storage_coord
    backup_service = getattr(owner_state, "mobile_backup", None)
    if backup_service is None:
        backup_service = MobileBackupService(
            owner_state.db, coord, owner_state.indexer, getattr(owner_state, "broadcaster", None)
        )
        owner_state.mobile_backup = backup_service

    def _face_admission_register():
        yield from state.face_admission.register()

    def _resolve_device_from_headers(authorization: str, debug_role: str | None) -> AuthenticatedDevice:
        scheme, _, token = (authorization or "").partition(" ")
        dev = security.authenticate_token(token.strip() if scheme.lower() == "bearer" else "")
        if debug_role:
            dev = security.apply_debug_role_override(dev, debug_role)
        return dev

    @app.middleware("http")
    async def workspace_and_debug_middleware(request: Request, call_next):
        path = request.url.path
        method = request.method.upper()
        auth_header = request.headers.get("authorization", "")
        debug_role = request.headers.get("x-dasfolio-debug-role")
        raw_ws = (request.query_params.get("workspace") or "").strip().lower()
        if raw_ws and raw_ws not in ("shared", "personal"):
            return JSONResponse({"detail": "Invalid workspace parameter", "code": "INVALID_WORKSPACE"}, 400)

        # Public unauthenticated routes bypass workspace resolution
        if not auth_header.strip() or path in (
            BASE + "/health",
            BASE + "/pair/submit",
            BASE + "/pair/poll",
            BASE + "/openapi.json",
        ):
            return await call_next(request)

        try:
            dev = _resolve_device_from_headers(auth_header, debug_role)
        except AuthError as err:
            return JSONResponse({"detail": err.message, "code": err.code}, err.status_code)
        request.state.dasfolio_device = dev

        # Enforce strict Read-Only mode for owner Debug Role Preview!
        if dev.debug_impersonating:
            is_readonly_post = method == "POST" and path in (
                BASE + "/search",
                BASE + "/search/semantic",
            )
            is_blocked_get = method == "GET" and path == BASE + "/backup/presence/changes"
            if (method in ("POST", "PUT", "PATCH", "DELETE") and not is_readonly_post) or is_blocked_get:
                return JSONResponse(
                    {
                        "detail": "디버그 미리보기(읽기 전용) 중에는 변경이나 백업 동기화를 실행할 수 없습니다.",
                        "code": "DEBUG_PREVIEW_READONLY",
                    },
                    403,
                )

        # Determine workspace mode: /backup/* for custom roles is ALWAYS forced to personal!
        is_backup_route = path.startswith(BASE + "/backup/")
        if is_backup_route and dev.role_id is not None:
            if raw_ws == "shared":
                return JSONResponse(
                    {
                        "detail": "커스텀 권한 기기는 개인 백업 워크스페이스만 사용할 수 있습니다.",
                        "code": "FORBIDDEN",
                    },
                    403,
                )
            ws_mode = "personal"
        else:
            ws_mode = raw_ws or "shared"

        if ws_mode == "personal":
            if not dev.role_id:
                return JSONResponse(
                    {
                        "detail": "이 계정에는 개인 보관함 워크스페이스가 설정되어 있지 않습니다.",
                        "code": "NO_PERSONAL_WORKSPACE",
                    },
                    403,
                )
            wm = getattr(owner_state, "workspace_manager", None)
            if wm is None:
                return JSONResponse(
                    {"detail": "개인 워크스페이스 관리자가 초기화되지 않았습니다.", "code": "WORKSPACE_UNAVAILABLE"},
                    503,
                )
            try:
                with wm.lease(dev.role_id) as ws_rt:
                    tok_ws = active_ws_var.set(ws_rt)
                    tok_mode = active_ws_mode_var.set("personal")
                    try:
                        return await call_next(request)
                    finally:
                        active_ws_mode_var.reset(tok_mode)
                        active_ws_var.reset(tok_ws)
            except HTTPException as exc:
                return JSONResponse({"detail": exc.detail}, exc.status_code)

        tok_mode = active_ws_mode_var.set("shared")
        try:
            return await call_next(request)
        finally:
            active_ws_mode_var.reset(tok_mode)

    @app.exception_handler(AuthError)
    async def auth_error(request, err):
        return JSONResponse({"detail": err.message, "code": err.code}, err.status_code)

    @app.exception_handler(RequestValidationError)
    async def invalid(request, err):
        return JSONResponse({"detail": "Invalid request"}, 422)

    @app.exception_handler(sqlite3.IntegrityError)
    async def conflict(request, err):
        return JSONResponse({"detail": "Conflict"}, 409)

    @app.exception_handler(StorageQuiescingError)
    async def quiescing(request, err):
        return JSONResponse({"detail": "Storage unavailable"}, 503)

    def authenticate(
        request: Request,
        authorization: str = Header(""),
        debug_role: str | None = Header(default=None, alias="X-Dasfolio-Debug-Role"),
    ) -> AuthenticatedDevice:
        cached = getattr(request.state, "dasfolio_device", None)
        dev = cached if cached is not None else _resolve_device_from_headers(authorization, debug_role)
        ws = active_ws_var.get()
        if ws is not None and dev.role_id != ws.workspace_id:
            raise HTTPException(409, "워크스페이스 바인딩이 변경되었습니다.")
        return dev

    def recheck(request, device):
        # A revoke, preset downgrade, scope change, role change, or catalog swap may have completed while waiting for a lock.
        current = _resolve_device_from_headers(
            request.headers.get("authorization", ""),
            request.headers.get("x-dasfolio-debug-role"),
        )
        if (
            current.catalog_epoch != device.catalog_epoch
            or current.scopes != device.scopes
            or current.preset != device.preset
            or current.role_id != device.role_id
            or current.workspace_id != device.workspace_id
            or current.pinned_backup_storage_id != device.pinned_backup_storage_id
            or current.pinned_backup_subdir != device.pinned_backup_subdir
            or current.debug_impersonating != device.debug_impersonating
        ):
            raise HTTPException(409)

    def scoped(scope):
        def check(device=Depends(authenticate)):
            # Inside a custom role's OWN personal catalog (non-debug), allow curate:write & people:review
            if (
                active_ws_mode_var.get() == "personal"
                and device.role_id is not None
                and not device.debug_impersonating
                and scope in ("curate:write", "people:review")
            ):
                return device
            require(device, scope)
            return device
        return Depends(check)

    library = scoped("library:read")
    curate = scoped("curate:write")
    review = scoped("people:review")
    control = scoped("indexer:control")

    @app.get(BASE + "/health")
    def health():
        return {"ok": True}

    @app.post(BASE + "/pair/submit")
    def pair(req: Pair):
        return security.submit_pairing(**req.model_dump())

    @app.post(BASE + "/pair/poll")
    def poll(req: Poll):
        return security.poll_pairing(req.pair_id, req.poll_secret)

    @app.get(BASE + "/session")
    def session(device=Depends(authenticate)):
        return {
            "device_id": device.device_id,
            "display_name": device.display_name,
            "platform": device.platform,
            "preset": device.preset,
            "scopes": sorted(device.scopes),
            "token_id": device.token_id,
            "expires_at": device.expires_at,
            "server_id": device.server_id,
            "catalog_epoch": device.catalog_epoch,
            "role_id": device.role_id,
            "role_name": device.role_name,
            "workspace_id": device.workspace_id,
            "pinned_backup_storage_id": device.pinned_backup_storage_id,
            "pinned_backup_subdir": device.pinned_backup_subdir,
            "real_preset": device.real_preset,
            "debug_impersonating": device.debug_impersonating,
            "workspace_capabilities": {
                "shared": {
                    "can_curate": (not device.debug_impersonating) and ("curate:write" in device.scopes),
                    "can_review_people": (not device.debug_impersonating) and ("people:review" in device.scopes),
                    "can_upload": (not device.debug_impersonating) and (device.preset == "owner") and ("upload:append" in device.scopes),
                },
                "personal": {
                    "enabled": device.role_id is not None,
                    "can_curate": (not device.debug_impersonating) and (device.role_id is not None),
                    "can_review_people": (not device.debug_impersonating) and (device.role_id is not None),
                    "can_upload": (not device.debug_impersonating) and (device.role_id is not None) and ("upload:append" in device.scopes),
                },
            },
        }

    @app.get(BASE + "/debug/roles")
    def debug_roles(device=Depends(authenticate)):
        if device.real_preset != "owner":
            raise AuthError("FORBIDDEN", "소유자 기기만 디버그 권한 목록을 조회할 수 있습니다.", 403)
        return {"roles": security.list_debug_role_options()}

    @app.post(BASE + "/session/rotate")
    def rotate(device=Depends(authenticate)):
        return security.rotate_token(device)

    @app.delete(BASE + "/session")
    def logout(device=Depends(authenticate)):
        security.revoke_device(device.device_id, "logout")
        coord.revoke_device_streams(device.device_id)
        return {"ok": True}

    def rows(sql, args=()):
        with state.db.read() as conn:
            return [dict(r) for r in conn.execute(sql, args)]

    def online_storage_ids(conn) -> set[int]:
        return {
            int(r["id"])
            for r in conn.execute("SELECT id FROM storages WHERE status='online'").fetchall()
        }

    def listing(req, device):
        where, args = conditions(req, device)
        source = " FROM media_items m WHERE " + where
        order_dir = "ASC" if getattr(req, "sort", "newest") == "oldest" else "DESC"
        with state.db.read() as conn:
            online_ids = online_storage_ids(conn)
            if req.stack_similar:
                items, total = state.db.photo_stacks.page(
                    conn, where, args, order_dir, req.limit, offset=req.offset
                )
                item_dicts = [dict(r) for r in items]
            else:
                total = conn.execute("SELECT count(*)" + source, args).fetchone()[0]
                item_dicts = [
                    dict(r)
                    for r in conn.execute(
                        f"SELECT m.*{source} ORDER BY {timeline_key(order_dir)} {order_dir}, id {order_dir} LIMIT ? OFFSET ?",
                        (*args, req.limit, req.offset),
                    )
                ]
            if device.preset == "owner" or active_ws_mode_var.get() == "personal":
                attach_backup_members(
                    conn,
                    item_dicts,
                    stack_pairs=bool(req.stack_pairs),
                    stack_similar=bool(req.stack_similar),
                )
            return {"items": [media_dto(r, device, online_storages=online_ids) for r in item_dicts], "total": total}

    @app.get(BASE + "/media", response_model=MediaPage, response_model_exclude_none=True)
    def media(req: Search = Query(), device=library):
        return listing(req, device)

    @app.post(BASE + "/search", response_model=MediaPage, response_model_exclude_none=True)
    def search(req: Search, device=library):
        return listing(req, device)

    @app.post(BASE + "/search/semantic", response_model=MediaPage, response_model_exclude_none=True)
    def semantic(req: Semantic, device=scoped("ai:search")):
        rt = state.db.get_runtime_settings()
        ready = state.model_lifecycle.get_readiness(
            rt.face_model_id, rt.scene_model_id, rt.geo_model_id, rt.pet_model_id
        )
        if not ready["scene"]["ready"]:
            raise HTTPException(409)
        allowed = None
        with state.db.read() as conn:
            groups = state.db.photo_stacks.index(conn) if req.stack_similar else {}
            if req.filters:
                where, args = conditions(req.filters.model_copy(update={"q": ""}), device)
                allowed = {r[0] for r in conn.execute(f"SELECT m.id FROM media_items m WHERE {where}", args)}
        scored = semantic_search_db(VisibleCatalog(), req.q, top_k=req.limit,
                                    model_id=rt.scene_model_id, groups=groups, allowed_ids=allowed)
        ids = [mid for mid, _ in scored]
        if not ids:
            return {"items": [], "total": 0}
        marks = ",".join("?" for _ in ids)
        with state.db.read() as conn:
            online_ids = online_storage_ids(conn)
            found = [dict(r) for r in conn.execute(f"SELECT m.* FROM media_items m WHERE {VISIBLE} AND m.id IN ({marks})", ids)]
            for row in found:
                group = groups.get(row["id"])
                if group:
                    row.update(stack_count=len(group))
            if device.preset == "owner" or active_ws_mode_var.get() == "personal":
                attach_backup_members(
                    conn,
                    found,
                    stack_pairs=bool(req.filters.stack_pairs) if req.filters else False,
                    stack_similar=bool(req.stack_similar),
                )
        by_id = {r["id"]: r for r in found}
        items = [media_dto(by_id[mid], device, score, online_storages=online_ids) for mid, score in scored if mid in by_id]
        return {"items": items, "total": len(items)}

    @app.get(BASE + "/changes", response_model=Changes, response_model_exclude_none=True)
    def changes(since: str = "", after_id: int = 0, limit: int = Query(100, ge=1, le=500), device=library):
        with state.db.read() as conn:
            online_ids = online_storage_ids(conn)
            items = [
                dict(r)
                for r in conn.execute(
                    f"""SELECT m.* FROM media_items m WHERE {VISIBLE}
                        AND (updated_at,id) > (?,?) ORDER BY updated_at,id LIMIT ?""",
                    (since, after_id, limit),
                ).fetchall()
            ]
        return {
            "catalog_epoch": device.catalog_epoch,
            "items": [media_dto(r, device, online_storages=online_ids) for r in items],
        }

    def etag(device, row, kind="media"):
        return f'"{device.catalog_epoch}-{kind}-{row["id"]}-{row["updated_at"]}"'

    @app.get(BASE + "/media/{media_id}/similar", response_model=list[PhotoMatch])
    def similar_photos(media_id: int, device=library):
        with state.db.read() as conn:
            visible(conn, media_id)
            return state.db.photo_stacks.details(conn, media_id)

    def _mobile_entity_types(entity_type: str) -> tuple[str, ...]:
        et = (entity_type or "person").strip().lower()
        if et == "all":
            return ("person", "cat", "dog")
        if et == "pet":
            return ("cat", "dog")
        if et in ("cat", "dog"):
            return (et,)
        return ("person",)

    @app.get(BASE + "/media/{media_id}", response_model=MediaDetail, response_model_exclude_none=True)
    def detail(
        media_id: int,
        response: Response,
        entity_type: Literal["person", "pet", "cat", "dog", "all"] = Query(default="all"),
        device=library,
    ):
        with state.db.read() as conn:
            row = visible(conn, media_id)
            online_ids = online_storage_ids(conn)
            response.headers["ETag"] = etag(device, row)
            row_dict = dict(row)
            if device.preset == "owner" or active_ws_mode_var.get() == "personal":
                attach_backup_members(
                    conn,
                    [row_dict],
                    stack_pairs=True,
                    stack_similar=False,
                )
            base = media_dto(row_dict, device, online_storages=online_ids).model_dump()

            tag_clauses = ["mt.media_id=?"]
            if "search:folders" not in device.scopes:
                tag_clauses.append("t.category!='folder' AND mt.source!='folder_rule'")
            if "people:read" not in device.scopes:
                tag_clauses.append("t.category!='person'")
            elif entity_type == "person":
                tag_clauses.append(
                    "NOT (t.category='person' AND EXISTS ("
                    "SELECT 1 FROM people p WHERE p.hidden=0 "
                    "AND p.name_norm=lower(trim(t.name)) "
                    "AND COALESCE(p.entity_type,'person')!='person'))"
                )
            tags = [
                MediaTagDTO(**dict(r))
                for r in conn.execute(
                    f"""SELECT t.id,t.name,t.category,mt.source,mt.confidence
                        FROM media_tags mt JOIN tags t ON t.id=mt.tag_id
                        WHERE {' AND '.join(tag_clauses)} ORDER BY t.category,t.name""",
                    (media_id,),
                ).fetchall()
            ]
            albums_list = [
                MediaAlbumDTO(**dict(r))
                for r in conn.execute(
                    """SELECT a.id,a.name FROM albums a
                       JOIN album_items ai ON ai.album_id=a.id
                       WHERE ai.media_id=? ORDER BY a.sort_order,a.id""",
                    (media_id,),
                ).fetchall()
            ]
            faces_list: list[MediaFaceDTO] = []
            if "people:read" in device.scopes:
                allowed_ents = _mobile_entity_types(entity_type)
                eph = ",".join("?" for _ in allowed_ents)
                faces_list = [
                    MediaFaceDTO(**dict(r))
                    for r in conn.execute(
                        f"""SELECT f.id, COALESCE(f.entity_type, 'person') AS entity_type,
                                   f.bbox_x,f.bbox_y,f.bbox_w,f.bbox_h,
                                   f.person_id,p.name person_name,f.match_state,f.match_score
                            FROM face_detections f
                            LEFT JOIN people p ON p.id=f.person_id
                            WHERE f.media_id=? AND f.match_state!='ignored'
                              AND COALESCE(f.entity_type, 'person') IN ({eph})
                              AND coalesce(p.hidden,0)=0
                            ORDER BY f.bbox_x ASC""",
                        (media_id, *allowed_ents),
                    ).fetchall()
                ]
            return MediaDetail(**base, tags=tags, albums=albums_list, faces=faces_list)

    def update(conn, mid, req):
        values = req.model_dump(include=set(MediaUpdateReq.model_fields), exclude_none=True)
        values["updated_at"] = utcnow_iso()
        assignments = ",".join(f"{key}=?" for key in values)
        conn.execute(f"UPDATE media_items SET {assignments} WHERE id=?", (*values.values(), mid))

    @app.patch(BASE + "/media/{media_id}")
    def patch(media_id: int, req: MediaUpdateReq, if_match: str | None = Header(None), device=curate):
        with state.db.write() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = visible(conn, media_id)
            if if_match is not None and if_match != "*" and etag(device, row) not in map(str.strip, if_match.split(",")):
                raise HTTPException(412)
            update(conn, media_id, req)
        return {"ok": True}

    @app.post(BASE + "/media/{media_id}/rotate")
    def rotate_media(media_id: int, req: RotateMediaReq, request: Request, device=curate):
        from .original_rotation import rotate_media_original

        def _verify_owner() -> None:
            recheck(request, device)
            if (
                device.debug_impersonating
                or active_ws_mode_var.get() != "shared"
                or device.preset != "owner"
                or "metadata:write" not in device.scopes
            ):
                raise HTTPException(403, "원본 회전 권한이 없습니다.")

        res = rotate_media_original(
            state,
            media_id,
            req.degrees,
            client_id=device.device_id,
            verify_access=_verify_owner,
            load_row=visible,
        )
        return {
            "ok": True,
            "media_id": media_id,
            "width": res["width"],
            "height": res["height"],
            "file_size": res["file_size"],
            "updated_at": res["updated_at"],
            "degrees": res["cw_degrees"],
        }

    def check_album(conn, aid):
        one(conn, f"""SELECT a.id FROM albums a WHERE a.id=? AND (
            NOT EXISTS (SELECT 1 FROM album_items WHERE album_id=a.id) OR EXISTS (
            SELECT 1 FROM album_items i JOIN media_items m ON m.id=i.media_id
            WHERE i.album_id=a.id AND {VISIBLE}))""", (aid,))

    def membership(conn, aid, mid, add):
        if add:
            return conn.execute("INSERT OR IGNORE INTO album_items VALUES (?,?,?)", (aid, mid, utcnow_iso())).rowcount
        else:
            conn.execute("DELETE FROM album_items WHERE album_id=? AND media_id=?", (aid, mid))

    @app.post(BASE + "/media/metadata", dependencies=[Depends(_face_admission_register)])
    def edit_metadata(req: MetadataEdit, request: Request, device=curate):
        if not req.capture_date and not req.place_name:
            raise HTTPException(422, "수정할 날짜나 장소명을 입력해 주세요.")
        try:
            day = date.fromisoformat(req.capture_date) if req.capture_date else None
        except ValueError as exc:
            raise HTTPException(422, "올바른 날짜를 입력해 주세요.") from exc
        ids = set(req.media_ids)
        db = state.db
        def timestamp(row):
            if not day:
                return None
            stamp = day.isoformat() + "T00:00:00"
            if row["captured_at"] and row["date_source"] not in ("mtime", "folder", "filename"):
                try:
                    prior = datetime.fromisoformat(row["captured_at"])
                    stamp = datetime.combine(day, prior.timetz()).isoformat()
                except ValueError:
                    pass
            return stamp

        def writable():
            if device.preset != "owner" or "metadata:write" not in device.scopes:
                raise HTTPException(403, "원본 수정 권한이 없습니다.")
            if db.get_runtime_settings().strict_das_readonly:
                raise HTTPException(403, "저장소가 읽기 전용입니다.")
            if state.indexer.is_running():
                raise HTTPException(409, "인덱싱 완료 후 원본을 수정해 주세요.")

        with ExitStack() as stack:
            plans = {}
            if req.write_originals:
                from .original_metadata import staged
                writable()
                if len(ids) > 20:
                    raise HTTPException(422, "원본 수정은 한 번에 20개까지 가능합니다.")
                mounts = {}
                for mid in ids:
                    row, storage = source(mid)
                    sid = row["storage_id"]
                    if sid not in mounts:
                        cancelled = stack.enter_context(
                            coord.track_read(sid, device.device_id, workspace_id=state.workspace_id, volume_uuid=storage.get("volume_uuid"))
                        )
                        online, root, _ = resolve_storage_mount(storage)
                        if not online:
                            raise HTTPException(409, "저장소 연결을 확인해 주세요.")
                        mounts[sid] = root, cancelled
                    root, cancelled = mounts[sid]
                    plans[mid] = stack.enter_context(staged(root, row, timestamp(row), req.place_name, cancelled))
            rollback = stack.enter_context(ExitStack())
            with db.write() as conn:
                conn.execute("BEGIN IMMEDIATE")
                recheck(request, device)
                if plans:
                    writable()
                now = utcnow_iso()
                for mid in ids:
                    row = visible(conn, mid)
                    if plans:
                        plans[mid](conn, row, rollback)
                    if day:
                        stamp = timestamp(row)
                        conn.execute("""UPDATE media_items SET captured_at=?,date_source='manual',
                            capture_year=?,capture_month=?,capture_day=?,updated_at=? WHERE id=?""",
                            (stamp, day.year, day.month, day.day, now, mid))
                        conn.execute("""DELETE FROM media_tags WHERE media_id=? AND source='auto'
                            AND tag_id IN (SELECT id FROM tags WHERE category='date')""", (mid,))
                        db.attach_date_tags(conn, mid, day.year, day.month)
                    if req.place_name:
                        conn.execute("""INSERT INTO media_place_overrides(media_id,label) VALUES (?,?)
                            ON CONFLICT(media_id) DO UPDATE SET label=excluded.label""", (mid, req.place_name))
                        conn.execute("UPDATE media_items SET place_display=?,updated_at=? WHERE id=?",
                                     (req.place_name, now, mid))
                    db.refresh_fts_for_media(conn, mid)
            rollback.pop_all()
        return {"updated": len(ids)}

    @app.post(BASE + "/media/batch")
    def batch(req: BatchMediaReq, device=curate):
        ids = set(req.media_ids)
        with state.db.write() as conn:
            for aid in (req.add_album_id, req.remove_album_id):
                if aid is not None:
                    check_album(conn, aid)
            for mid in ids:
                visible(conn, mid)
                update(conn, mid, req)
                for tag in req.add_tags:
                    if tag.strip():
                        state.db.attach_tag(conn, mid, tag.strip(), "user", "user", 1.0)
                for tid in req.remove_tag_ids:
                    conn.execute("DELETE FROM media_tags WHERE media_id=? AND tag_id=? AND source='user'", (mid, tid))
                if req.add_tags or req.remove_tag_ids:
                    state.db.refresh_fts_for_media(conn, mid)
                for aid, add in ((req.add_album_id, True), (req.remove_album_id, False)):
                    if aid is not None:
                        membership(conn, aid, mid, add)
        return {"updated": len(ids)}

    @app.delete(BASE + "/media/{media_id}/ai-location")
    def dismiss(media_id: int, device=curate):
        with state.db.write() as conn:
            source = visible(conn, media_id)["gps_source"]
            if source not in ("ai_estimated", "inferred_folder"):
                raise HTTPException(400)
            now = utcnow_iso()
            conn.execute("""UPDATE media_items SET gps_lat=NULL,gps_lon=NULL,gps_source=NULL,
                gps_confidence=NULL,place_country=NULL,place_admin1=NULL,place_admin2=NULL,
                place_locality=NULL,place_display=NULL,place_aliases_en=NULL,updated_at=? WHERE id=?""",
                         (now, media_id))
            conn.execute("DELETE FROM media_tags WHERE media_id=? AND source=?", (media_id, source))
            if source == "ai_estimated":
                conn.execute("""INSERT INTO ai_media_state(media_id,geoclip_stage,updated_at)
                    VALUES (?,'rejected',?) ON CONFLICT(media_id) DO UPDATE SET
                    geoclip_stage='rejected', updated_at=excluded.updated_at""", (media_id, now))
            state.db.refresh_fts_for_media(conn, media_id)
        return {"ok": True}

    class VisibleCatalog:
        """Limit the input to clustering and vector ranking before either applies top-k."""
        @contextmanager
        def read(self):
            with state.db.read() as conn:
                conn.execute(f"CREATE TEMP VIEW media_items AS SELECT m.* FROM main.media_items m WHERE {VISIBLE}")
                yield conn

    def headers(device, row, kind):
        return {"Cache-Control": "private, no-store", "ETag": etag(device, row, kind)}

    def source(media_id):
        with state.db.read() as conn:
            row = visible(conn, media_id)
            storage = one(conn, "SELECT * FROM storages WHERE id=?", (row["storage_id"],))
            return row, dict(storage)

    def webp(path, device, row, kind):
        if not path.is_file():
            raise HTTPException(404)
        return Response(path.read_bytes(), media_type="image/webp", headers=headers(device, row, kind))

    def local_thumb(row, device):
        path = inside(state.bootstrap.local_thumb_dir, row["thumb_rel_path"] or "")
        return webp(path, device, row, "thumb")

    @app.get(BASE + "/media/{media_id}/thumb")
    def thumb(media_id: int, request: Request, device=scoped("preview:read")):
        row, storage = source(media_id)
        if row["thumb_location"] != "das":
            return local_thumb(row, device)
        with coord.track_read(row["storage_id"], device.device_id, workspace_id=state.workspace_id, volume_uuid=storage.get("volume_uuid")):
            recheck(request, device)
            online, root, mount = resolve_storage_mount(storage)
            if not online:
                return local_thumb(row, device)
            storage.update(status="online", root_abs_path=root, last_mount_path=mount, thumb_location="das")
            base, _ = get_storage_thumb_dir(storage, state.bootstrap.local_thumb_dir, "das")
            return webp(inside(base, row["thumb_rel_path"] or ""), device, row, "thumb")

    @app.get(BASE + "/media/{media_id}/preview")
    def preview(media_id: int, request: Request, device=scoped("preview:read")):
        with coord.get_preview_lock(media_id, workspace_id=state.workspace_id):
            row, storage = source(media_id)
            with coord.track_read(row["storage_id"], device.device_id, workspace_id=state.workspace_id, volume_uuid=storage.get("volume_uuid")) as cancelled:
                recheck(request, device)
                name = f'mobile-{device.catalog_epoch}-{media_id}-{row["mtime_ns"]}.webp'
                target = inside(state.bootstrap.local_preview_dir, name)
                if not target.is_file():
                    online, root, _ = resolve_storage_mount(storage)
                    if not online:
                        return local_thumb(row, device)
                    original = inside(root, row["rel_path"])
                    if not original.is_file():
                        return local_thumb(row, device)
                    if target.is_relative_to(Path(root).resolve()) or target.with_suffix(".tmp.webp").is_symlink():
                        raise HTTPException(503)
                    try:
                        generate_webp_image(original, target, row["media_type"], max_edge=1920, quality=85)
                    except (OSError, RuntimeError, ValueError):
                        return local_thumb(row, device)
                if cancelled.is_set():
                    raise StorageQuiescingError()
                return webp(target, device, row, "preview")

    class TrackedStream(StreamingResponse):
        """Keep the read registered through the last send, even on disconnect."""
        def __init__(self, resources, *args, **kwargs):
            super().__init__(*args, **kwargs)
            self.resources = resources.pop_all()

        async def __call__(self, scope, receive, send):
            with self.resources:
                await super().__call__(scope, receive, send)

    def transfer(media_id, request, device, video_only):
        row, storage = source(media_id)
        if video_only and row["media_type"] != "video":
            raise HTTPException(404)
        with ExitStack() as stack:
            cancelled = stack.enter_context(
                coord.track_read(row["storage_id"], device.device_id, workspace_id=state.workspace_id, volume_uuid=storage.get("volume_uuid"))
            )
            recheck(request, device)
            online, root, _ = resolve_storage_mount(storage)
            if not online:
                raise HTTPException(503)
            path = inside(root, row["rel_path"])
            if not path.is_file():
                raise HTTPException(404)
            file = stack.enter_context(path.open("rb"))
            size = file.seek(0, 2)
            requested = request.headers.get("range")
            start, end = 0, size - 1
            meta = headers(device, row, "file")
            meta["Accept-Ranges"] = "bytes"
            meta["X-Content-Type-Options"] = "nosniff"
            if requested is not None:
                try:
                    start, end = parse_http_range(requested, size)
                except ValueError:
                    raise HTTPException(416, headers={"Content-Range": f"bytes */{size}"})
                meta["Content-Range"] = f"bytes {start}-{end}/{size}"
            meta["Content-Length"] = str(end - start + 1)
            file.seek(start)

            def chunks():
                remaining = end - start + 1
                while remaining and not cancelled.is_set():
                    data = file.read(min(256 * 1024, remaining))
                    if not data or cancelled.is_set():
                        break
                    remaining -= len(data)
                    yield data

            response = TrackedStream(stack, chunks(), status_code=206 if requested else 200,
                                     headers=meta, media_type=mimetypes.guess_type(path)[0]
                                     or "application/octet-stream")
            return response

    @app.get(BASE + "/media/{media_id}/stream")
    def stream(media_id: int, request: Request, device=scoped("video:stream")):
        return transfer(media_id, request, device, True)

    @app.get(BASE + "/media/{media_id}/original")
    def original(media_id: int, request: Request, device=scoped("original:read")):
        return transfer(media_id, request, device, False)

    @app.get(BASE + "/map/clusters")
    def map_clusters(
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
        device=library,
    ):
        req_filters = Filters(
            year=year,
            gps_source=gps_source if gps_source != "none" else None,
            media_type=media_type,
            favorite=favorite,
            pick_flag=pick_flag,
            stack_pairs=stack_pairs,
        )
        base_where, base_args = conditions(req_filters, device)
        base_sql = f"({base_where}) AND m.gps_lat IS NOT NULL AND m.gps_lon IS NOT NULL"

        vp_clauses = [base_sql]
        vp_args = list(base_args)
        if north is not None and south is not None:
            vp_clauses.append("m.gps_lat BETWEEN ? AND ?")
            vp_args.extend([float(min(south, north)), float(max(south, north))])
        if east is not None and west is not None:
            lo, hi = float(west), float(east)
            if lo <= hi:
                vp_clauses.append("m.gps_lon BETWEEN ? AND ?")
                vp_args.extend([lo, hi])
            else:
                vp_clauses.append("(m.gps_lon >= ? OR m.gps_lon <= ?)")
                vp_args.extend([lo, hi])
        vp_sql = " AND ".join(vp_clauses)

        cell_deg = max(0.00035, 32.0 / (2.0 ** max(0.0, zoom)))
        heat_deg = max(0.0003, cell_deg / 3.0)

        with state.db.read() as conn:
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
                base_args,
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
                base_args,
            ).fetchall()

            year_rows = conn.execute(
                f"""
                SELECT m.capture_year AS year, COUNT(*) AS count
                FROM media_items m
                WHERE {VISIBLE} AND m.gps_lat IS NOT NULL AND m.gps_lon IS NOT NULL
                  AND m.capture_year IS NOT NULL AND m.date_source IS NOT 'mtime'
                GROUP BY m.capture_year
                ORDER BY m.capture_year DESC
                """
            ).fetchall()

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
                (cell_deg, cell_deg, *vp_args),
            ).fetchall()

            cover_ids = [
                int(r["fav_cover_id"] or r["pick_cover_id"] or r["thumb_cover_id"] or r["any_id"])
                for r in cluster_rows
            ]
            cover_meta: dict[int, dict] = {}
            if cover_ids:
                ph = ",".join("?" for _ in cover_ids)
                for mr in conn.execute(
                    f"""
                    SELECT id, place_country, place_admin1, place_admin2, place_locality, place_display
                    FROM media_items
                    WHERE id IN ({ph})
                    """,
                    cover_ids,
                ).fetchall():
                    cover_meta[int(mr["id"])] = dict(mr)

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
                LIMIT 600
                """,
                (*vp_args, heat_deg, heat_deg),
            ).fetchall()

        clusters = []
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
            {"lat": round(float(r["lat"]), 5), "lon": round(float(r["lon"]), 5), "weight": int(r["weight"])}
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

    @app.get(BASE + "/dashboard")
    def dashboard(device=library):
        with state.db.read() as conn:
            online_ids = online_storage_ids(conn)
            summary = dict(
                conn.execute(
                    f"""SELECT count(*) total, coalesce(sum(file_size),0) total_bytes,
                        count(*) FILTER (WHERE media_type='photo') photos,
                        count(*) FILTER (WHERE media_type='raw') raws,
                        count(*) FILTER (WHERE media_type='video') videos,
                        count(*) FILTER (WHERE favorite=1) favorites,
                        count(*) FILTER (WHERE place_display IS NOT NULL) place_tagged,
                        count(*) FILTER (WHERE gps_source='exif') gps_exif_count,
                        count(*) FILTER (WHERE gps_source='inferred_time') gps_inferred_count,
                        count(*) FILTER (WHERE gps_source='inferred_folder') gps_folder_count,
                        count(*) FILTER (WHERE gps_source='ai_estimated') gps_ai_estimated_count,
                        count(*) FILTER (WHERE favorite=1 OR rating>0 OR pick_flag!='none') curated_count
                        FROM media_items m WHERE {VISIBLE}"""
                ).fetchone()
            )
            st_tot = conn.execute("SELECT count(*) FROM storages").fetchone()[0]
            album_cnt = conn.execute(
                f"""SELECT count(*) FROM (
                    SELECT a.id FROM albums a
                    LEFT JOIN album_items i ON i.album_id=a.id
                    LEFT JOIN media_items m ON m.id=i.media_id AND {VISIBLE}
                    GROUP BY a.id HAVING count(m.id)>0 OR count(i.media_id)=0)"""
            ).fetchone()[0]
            smart_cnt = conn.execute("SELECT count(*) FROM smart_categories").fetchone()[0]
            featured_rows = select_dashboard_featured_rows(
                conn,
                limit=8,
                visible_where=VISIBLE,
                order_fallback_sql=f"{timeline_key('DESC')} DESC",
            )
            summary["storages_online"] = len(online_ids)
            summary["storages_total"] = int(st_tot)
            summary["album_count"] = int(album_cnt)
            summary["smart_category_count"] = int(smart_cnt)
            summary["featured"] = [
                media_dto(r, device, online_storages=online_ids).model_dump(exclude_none=True)
                for r in featured_rows
            ]
            return summary

    @app.get(BASE + "/timeline/buckets")
    def timeline(req: Filters = Query(), device=library):
        base_filters = req.model_copy(
            update={"year": None, "month": None, "start_year": None, "start_month": None}
        )
        where, args = conditions(base_filters, device)
        order_dir = "ASC" if req.sort == "oldest" else "DESC"
        return {
            "buckets": rows(
                f"""SELECT m.capture_year year, m.capture_month month, count(*) count
            FROM media_items m WHERE {where} AND m.capture_year IS NOT NULL AND m.date_source IS NOT 'mtime'
            GROUP BY year, month ORDER BY year {order_dir}, month {order_dir}""",
                args,
            )
        }

    @app.get(BASE + "/facets")
    def facets(device=library):
        out = {}
        for key in ("media_type", "capture_year", "camera_model", "lens_model", "place_country"):
            order = "value DESC" if key == "capture_year" else "count DESC"
            date_filter = "AND m.date_source IS NOT 'mtime'" if key == "capture_year" else ""
            out[key] = rows(
                f"SELECT {key} value,count(*) count FROM media_items m "
                f"WHERE {VISIBLE} {date_filter} AND {key} IS NOT NULL GROUP BY {key} ORDER BY {order}"
            )
        return out

    @app.get(BASE + "/tags")
    def list_tags(
        category: str | None = None,
        q: str = "",
        limit: int = Query(300, ge=1, le=1000),
        entity_type: Literal["person", "pet", "cat", "dog", "all"] = Query(default="all"),
        device=library,
    ):
        clauses = [VISIBLE]
        args: list = []
        if "search:folders" not in device.scopes:
            clauses.append("t.category != 'folder' AND mt.source != 'folder_rule'")
        if "people:read" not in device.scopes:
            clauses.append("t.category != 'person'")
        elif entity_type == "person":
            clauses.append(
                "NOT (t.category = 'person' AND EXISTS ("
                "SELECT 1 FROM people p WHERE p.hidden = 0 "
                "AND p.name_norm = lower(trim(t.name)) "
                "AND COALESCE(p.entity_type, 'person') != 'person'))"
            )
        elif entity_type in ("pet", "cat", "dog"):
            allowed_ents = _mobile_entity_types(entity_type)
            eph = ",".join("?" for _ in allowed_ents)
            clauses.append(
                f"(t.category != 'person' OR EXISTS ("
                f"SELECT 1 FROM people p WHERE p.hidden = 0 "
                f"AND p.name_norm = lower(trim(t.name)) "
                f"AND COALESCE(p.entity_type, 'person') IN ({eph})))"
            )
            args.extend(allowed_ents)
        if category:
            clauses.append("t.category = ?")
            args.append(category)
        if q.strip():
            clauses.append("LOWER(t.name) LIKE ?")
            args.append(f"%{q.strip().lower()}%")
        where = " AND ".join(clauses)
        tag_rows = rows(
            f"""SELECT t.id, t.name, t.category, COUNT(DISTINCT mt.media_id) AS count
                FROM tags t
                JOIN media_tags mt ON mt.tag_id = t.id
                JOIN media_items m ON m.id = mt.media_id
                WHERE {where}
                GROUP BY t.id
                ORDER BY count DESC, t.name ASC
                LIMIT ?""",
            (*args, limit),
        )
        return {"tags": tag_rows}

    @app.get(BASE + "/raw/summary")
    def raw(device=library):
        source_sql = f" FROM media_items m WHERE {VISIBLE} AND media_type='raw'"
        return {
            "summary": rows("""SELECT count(*) total_raw,coalesce(sum(file_size),0) total_bytes,
                count(pair_group_id) paired_count,count(*)-count(pair_group_id) raw_only_count""" + source_sql)[0],
            "by_ext": rows("SELECT ext,count(*) count,sum(file_size) total_bytes" + source_sql + " GROUP BY ext"),
        }

    @app.get(BASE + "/directories")
    def directories(
        storage_id: int | None = None,
        album_id: int | None = None,
        device=scoped("search:folders"),
    ):
        return {"directories": rows(f"""
            WITH filtered AS (
                SELECT m.id, m.storage_id, m.dir_path,
                       ROW_NUMBER() OVER (
                           PARTITION BY m.storage_id, m.dir_path
                           ORDER BY {BEST_SHOT_SCORE_SQL} DESC,
                                    COALESCE(m.captured_at, m.created_at) DESC,
                                    m.id DESC
                       ) AS best_rn
                FROM media_items m
                WHERE {VISIBLE} AND (? IS NULL OR m.storage_id=?)
                  AND (? IS NULL OR m.id IN (SELECT ai.media_id FROM album_items ai WHERE ai.album_id=?))
            )
            SELECT storage_id, dir_path, count(*) count,
                   max(CASE WHEN best_rn = 1 THEN id END) cover_media_id
            FROM filtered
            GROUP BY storage_id, dir_path
            ORDER BY storage_id ASC, dir_path ASC""",
                                    (storage_id, storage_id, album_id, album_id))}

    @app.get(BASE + "/albums")
    def albums(device=library):
        album_list = rows(f"""SELECT a.id,a.name,a.description,a.updated_at,count(m.id) media_count,
            (
                SELECT MAX(m3.captured_at)
                FROM album_items ai3
                CROSS JOIN media_items m3 ON m3.id=ai3.media_id
                WHERE ai3.album_id=a.id AND m3.is_missing=0 AND m3.hidden=0
                  AND m3.index_stage='geocoded' AND m3.index_error IS NULL
                  AND m3.captured_at IS NOT NULL AND m3.date_source IS NOT 'mtime'
            ) latest_captured_at,
            coalesce(
                max(m.id) FILTER (WHERE m.id=a.cover_media_id AND COALESCE(m.exclude_from_cover, 0)=0),
                (
                    SELECT m2.id
                    FROM album_items ai2
                    CROSS JOIN media_items m2 ON m2.id=ai2.media_id
                    WHERE ai2.album_id=a.id AND m2.is_missing=0 AND m2.hidden=0
                      AND COALESCE(m2.exclude_from_cover, 0)=0
                      AND m2.index_stage='geocoded' AND m2.index_error IS NULL
                    ORDER BY {BEST_SHOT_SCORE_SQL.replace('m.', 'm2.')} DESC,
                             COALESCE(m2.captured_at, m2.created_at) DESC,
                             m2.id DESC
                    LIMIT 1
                )
            ) cover_media_id
            FROM albums a LEFT JOIN album_items i ON i.album_id=a.id
            LEFT JOIN media_items m ON m.id=i.media_id AND {VISIBLE}
            GROUP BY a.id HAVING count(m.id)>0 OR count(i.media_id)=0 ORDER BY a.sort_order ASC, a.updated_at DESC, a.id DESC""")
        cat_rows = rows(
            """SELECT c.id, c.name, c.color, c.sort_order
               FROM album_categories c
               ORDER BY c.sort_order ASC, c.id ASC"""
        )
        cat_map = {int(c["id"]): c for c in cat_rows}
        album_map = {int(a["id"]): a for a in album_list}
        for a in album_list:
            a["categories"] = []
            a["category_ids"] = []
        visible_counts: dict[int, int] = {int(c["id"]): 0 for c in cat_rows}
        for link in rows(
            """SELECT l.album_id, l.category_id
               FROM album_category_links l
               JOIN album_categories c ON c.id = l.category_id
               ORDER BY c.sort_order ASC, c.id ASC"""
        ):
            aid = int(link["album_id"])
            cid = int(link["category_id"])
            if aid in album_map and cid in cat_map:
                cat = cat_map[cid]
                album_map[aid]["categories"].append({
                    "id": int(cat["id"]),
                    "name": str(cat["name"]),
                    "color": str(cat["color"] or "#0A84FF"),
                })
                album_map[aid]["category_ids"].append(cid)
                visible_counts[cid] = visible_counts.get(cid, 0) + 1
        categories_out = [
            {
                "id": int(c["id"]),
                "name": str(c["name"]),
                "color": str(c["color"] or "#0A84FF"),
                "sort_order": int(c["sort_order"] or 0),
                "album_count": visible_counts[int(c["id"])],
            }
            for c in cat_rows
            if visible_counts.get(int(c["id"]), 0) > 0
        ]
        # Use "album_categories" (not "categories") to avoid colliding with smart-category payloads
        # in deployed mobile clients (library.tsx discriminated smart categories via `'categories' in data`).
        return {"albums": album_list, "album_categories": categories_out}

    def save(req, device):
        with state.db.write() as conn:
            conn.execute("BEGIN IMMEDIATE")
            aid = req.album_id
            now = utcnow_iso()
            if req.mode == "create":
                if not (req.name or "").strip():
                    raise HTTPException(422)
                aid = conn.execute("""INSERT INTO albums(name,description,created_at,updated_at)
                    VALUES (?,?,?,?)""", (req.name.strip(), req.description, now, now)).lastrowid
            else:
                check_album(conn, aid)
            if req.auto_add:
                if device.preset != "owner":
                    raise HTTPException(403, "자동 추가 설정은 소유자만 가능합니다.")
                if req.media_ids is not None or req.folders:
                    raise HTTPException(422, "검색 조건 또는 폴더 한 곳을 선택해 주세요.")
                filters = parse_filter(req.filter)
                conditions(filters, device)
                data = filters.model_dump(exclude_unset=True, exclude_none=True)
                data["stack_pairs"] = filters.stack_pairs
                require(device, "search:folders")
                require(device, "people:read")
                if data.get("q"):
                    data["_mobile_query"] = True
                added = add_rules(conn, aid, [data], req.recursive, now)
            elif req.media_ids is None:
                where, args = conditions(parse_filter(req.filter), device)
                added = conn.execute(f"""INSERT OR IGNORE INTO album_items(album_id,media_id,added_at)
                    SELECT ?,m.id,? FROM media_items m WHERE {where}""", (aid, now, *args)).rowcount
            else:
                added = 0
                for mid in set(req.media_ids):
                    visible(conn, mid)
                    added += membership(conn, aid, mid, True)
        return {"album_id": aid, "added": added}

    @app.post(BASE + "/albums")
    def create_album(req: AlbumCreateReq, device=curate):
        return save(AlbumSaveFromFilterReq(**req.model_dump()), device)

    @app.post(BASE + "/albums/save-from-filter")
    def save_filter(req: AlbumSaveFromFilterReq, device=curate):
        return save(req, device)

    @app.put(BASE + "/albums/{album_id}/items/{media_id}")
    @app.delete(BASE + "/albums/{album_id}/items/{media_id}")
    def member(album_id: int, media_id: int, request: Request, device=curate):
        with state.db.write() as conn:
            visible(conn, media_id)
            check_album(conn, album_id)
            membership(conn, album_id, media_id, request.method == "PUT")
        return {"ok": True}

    @app.delete(BASE + "/albums/{album_id}")
    def delete_album(album_id: int, device=curate):
        if device.preset != "owner":
            raise AuthError("FORBIDDEN", "앨범 삭제는 소유자 기기에서만 허용됩니다.", 403)
        with state.db.write() as conn:
            check_album(conn, album_id)
            conn.execute("DELETE FROM albums WHERE id=?", (album_id,))
        return {"ok": True}

    def parse_filter(data):
        try:
            return Filters.model_validate(data)
        except ValidationError:
            raise HTTPException(422)

    @app.get(BASE + "/smart-categories")
    def categories(device=library):
        items = []
        for item in rows("SELECT id,name,icon,filter_json FROM smart_categories ORDER BY sort_order,id"):
            try:
                filters = Filters.model_validate_json(item.pop("filter_json"))
                conditions(filters, device)
            except (ValidationError, AuthError):
                continue
            items.append(dict(item, filter=filters.model_dump(exclude_unset=True, exclude_none=True)))
        return {"categories": items}

    @app.post(BASE + "/smart-categories")
    def create_category(req: SmartCategoryReq, device=curate):
        filters = parse_filter(req.filter)
        conditions(filters, device)
        now = utcnow_iso()
        with state.db.write() as conn:
            cid = conn.execute("""INSERT INTO smart_categories(name,icon,filter_json,created_at,updated_at)
                VALUES (?,?,?,?,?)""", (req.name, req.icon, filters.model_dump_json(exclude_unset=True), now, now)).lastrowid
        return {"id": cid}

    @app.delete(BASE + "/smart-categories/{cat_id}")
    def delete_category(cat_id: int, device=curate):
        if device.preset != "owner":
            raise AuthError("FORBIDDEN", "스마트 카테고리 삭제는 소유자 기기에서만 허용됩니다.", 403)
        with state.db.write() as conn:
            if not conn.execute("DELETE FROM smart_categories WHERE id=?", (cat_id,)).rowcount:
                raise HTTPException(404)
        return {"ok": True}

    @app.patch(BASE + "/people/{person_id}", dependencies=[Depends(_face_admission_register)])
    def edit_person(person_id: int, req: PersonRename, request: Request, device=review):
        from .person_edit import rename_person

        with state.db.write() as conn:
            conn.execute("BEGIN IMMEDIATE")
            recheck(request, device)
            rename_person(state.db, conn, person_id, req.name, req.expected_name)
        return {"ok": True}

    @app.get(BASE + "/people")
    def people(
        entity_type: Literal["person", "pet", "cat", "dog", "all"] = Query(default="all"),
        device=scoped("people:read"),
    ):
        return {"people": state.db.face_directory.people(mobile=True, entity_type=entity_type)}

    def face(conn, fid):
        return one(conn, f"SELECT m.*,f.person_id,COALESCE(f.entity_type,'person') AS entity_type {FACES} AND f.id=?", (fid,))

    @app.get(BASE + "/faces/{face_id}/crop")
    def crop(face_id: int, device=scoped("people:read")):
        with state.db.read() as conn:
            row = face(conn, face_id)
        path = inside(state.bootstrap.local_thumb_dir, f"faces/{face_id}.webp")
        return webp(path, device, row, f"face-{face_id}")

    @app.get(BASE + "/faces/reid/status")
    def reid_status(device=review):
        return state.ai_worker.reid.status()

    @app.get(BASE + "/faces/proposals")
    def proposals(
        max_proposals: int = Query(100, ge=1, le=1000),
        offset: int = Query(0, ge=0),
        cached: bool = False,
        entity_type: Literal["person", "pet", "cat", "dog", "all"] = Query(default="all"),
        device=review,
    ):
        if cached:
            result = state.db.face_directory.cached_response(
                max_proposals, mobile=True, offset=offset, entity_type=entity_type
            )
            groups = result["proposals"]
        else:
            groups = build_representative_face_proposals(
                state.db,
                max_proposals=offset + max_proposals,
                mobile=True,
                entity_types=_mobile_entity_types(entity_type),
            )[offset:]
        for group in groups:
            group["crop_url"] = BASE + f'/faces/{group["representative_face_id"]}/crop'
            for sample in group["samples"]:
                sample["crop_url"] = BASE + f'/faces/{sample["face_id"]}/crop'
        return result if cached else {"proposals": groups}

    @app.get(BASE + "/faces/review-queue")
    def queue(
        limit: int = Query(100, ge=1, le=300),
        entity_type: Literal["person", "pet", "cat", "dog", "all"] = Query(default="all"),
        device=review,
    ):
        allowed_ents = _mobile_entity_types(entity_type)
        eph = ",".join("?" for _ in allowed_ents)
        raw = rows(
            f"""SELECT f.id face_id,f.media_id,f.person_id,COALESCE(f.entity_type,'person') entity_type,
                p.name person_name,p.cover_face_id,
                f.match_score,f.margin_score,m.filename,m.file_size
                {FACES} AND f.match_state='needs_review' AND p.id IS NOT NULL
                AND COALESCE(f.entity_type,'person') IN ({eph})
                ORDER BY f.match_score DESC, f.id ASC LIMIT ?""",
            (*allowed_ents, min(1200, limit * 4)),
        )
        grouped: dict[tuple[int, str, int], dict] = {}
        items: list[dict] = []
        for r in raw:
            key = (int(r["person_id"]), str(r.get("filename") or ""), int(r.get("file_size") or 0))
            ex = grouped.get(key)
            if ex is not None:
                ex["duplicate_face_ids"].append(int(r["face_id"]))
                ex["duplicate_count"] += 1
                continue
            if len(items) >= limit:
                continue
            entry = {
                "face_id": int(r["face_id"]),
                "media_id": int(r["media_id"]),
                "person_id": int(r["person_id"]),
                "entity_type": str(r.get("entity_type") or "person"),
                "person_name": r["person_name"],
                "cover_face_id": r["cover_face_id"],
                "match_score": r["match_score"],
                "margin_score": r["margin_score"],
                "filename": r["filename"],
                "duplicate_face_ids": [int(r["face_id"])],
                "duplicate_count": 1,
            }
            grouped[key] = entry
            items.append(entry)
        return {"items": items}

    def assign(conn, fid, mid, pid, prototype, ignored=False, face_entity_type: str | None = None):
        now = utcnow_iso()
        if pid is None:
            conn.execute("""UPDATE face_detections SET person_id=NULL,match_score=NULL,
                margin_score=NULL,match_state=? WHERE id=?""", ("ignored" if ignored else "unassigned", fid))
            conn.execute("DELETE FROM face_prototypes WHERE face_id=?", (fid,))
        else:
            p_row = one(conn, "SELECT id, COALESCE(entity_type,'person') AS entity_type FROM people WHERE id=? AND hidden=0", (pid,))
            f_et = face_entity_type
            if f_et is None:
                f_row = one(conn, "SELECT COALESCE(entity_type,'person') AS entity_type FROM face_detections WHERE id=?", (fid,))
                f_et = str(f_row["entity_type"] or "person")
            from .face_history import _repair_person_cover

            p_et = str(p_row["entity_type"] or "person")
            if p_et != f_et:
                if not (p_et in ("cat", "dog") and f_et in ("cat", "dog")):
                    raise HTTPException(400, detail="사람과 반려동물 간에는 연결할 수 없습니다.")
            stale_cover_pids = [
                int(r["id"])
                for r in conn.execute(
                    "SELECT id FROM people WHERE cover_face_id=? AND id<>?",
                    (fid, pid),
                ).fetchall()
            ]
            conn.execute("DELETE FROM face_prototypes WHERE face_id=? AND person_id<>?", (fid, pid))
            if stale_cover_pids:
                conn.execute(
                    "UPDATE people SET cover_face_id=NULL, updated_at=? WHERE cover_face_id=? AND id<>?",
                    (now, fid, pid),
                )
            conn.execute("""UPDATE face_detections SET entity_type=?,person_id=?,match_score=1,
                match_state='user_confirmed' WHERE id=?""", (p_et, pid, fid))
            if prototype:
                conn.execute("""INSERT OR IGNORE INTO face_prototypes(person_id,face_id,created_at)
                    VALUES (?,?,?)""", (pid, fid, now))
            for cpid in stale_cover_pids:
                _repair_person_cover(conn, cpid)
        conn.execute("UPDATE media_items SET updated_at=? WHERE id=?", (now, mid))
        conn.execute("DELETE FROM media_tags WHERE media_id=? AND source='person'", (mid,))
        for tag in conn.execute(f"""SELECT DISTINCT p.name {FACES} AND f.media_id=?
                AND p.id IS NOT NULL AND f.match_state IN ('auto_confirmed','user_confirmed')""", (mid,)):
            state.db.attach_tag(conn, mid, tag["name"], "person", "person", 1.0)
        state.db.refresh_fts_for_media(conn, mid)
        return {"ok": True, "person_id": pid}

    def _expand_duplicate_review_faces(conn, face_ids: list[int]) -> list[tuple[int, int, int | None, str]]:
        seen: set[int] = set()
        result: list[tuple[int, int, int | None, str]] = []
        for raw_fid in face_ids:
            fid = int(raw_fid)
            if fid in seen:
                continue
            r = conn.execute(
                f"SELECT f.id AS fid, m.id AS mid, f.person_id, COALESCE(f.entity_type,'person') AS et, m.filename, m.file_size {FACES} AND f.id=?",
                (fid,),
            ).fetchone()
            if not r:
                continue
            seen.add(fid)
            et = str(r["et"] or "person")
            result.append((fid, int(r["mid"]), r["person_id"], et))
            if r["person_id"] is not None:
                for dr in conn.execute(
                    f"""SELECT f.id AS fid, m.id AS mid, f.person_id, COALESCE(f.entity_type,'person') AS et
                        {FACES} AND f.match_state='needs_review' AND f.person_id=?
                        AND COALESCE(f.entity_type,'person')=?
                        AND m.filename=? AND COALESCE(m.file_size, 0)=?""",
                    (int(r["person_id"]), et, r["filename"], int(r["file_size"] or 0)),
                ).fetchall():
                    dfid = int(dr["fid"])
                    if dfid not in seen:
                        seen.add(dfid)
                        result.append((dfid, int(dr["mid"]), dr["person_id"], str(dr["et"] or "person")))
        return result

    @app.post(BASE + "/faces/label", dependencies=[Depends(_face_admission_register)])
    def label(req: FaceLabelReq, device=review):
        db = state.db
        face_entity = "person"
        target_entity = "person"
        with db.write() as conn:
            row = face(conn, req.face_id)
            face_entity = str(row["entity_type"] or "person")
            target_entity = face_entity
            pid = req.person_id
            if pid is None:
                name = normalize_person_name(req.name)
                if not name:
                    raise HTTPException(422)
                conflict = find_existing_person_any_species(conn, name)
                if conflict is not None:
                    ex_pid, ex_name, ex_et = conflict
                    if ex_et != face_entity:
                        if not (ex_et in ("cat", "dog") and face_entity in ("cat", "dog")):
                            raise HTTPException(
                                409,
                                detail=cross_species_name_conflict_detail(ex_name, ex_et),
                            )
                        target_entity = ex_et
                    pid = ex_pid
                else:
                    now = utcnow_iso()
                    pid = conn.execute(
                        """INSERT INTO people(name,name_norm,entity_type,cover_face_id,created_at,updated_at)
                           VALUES (?,?,?,?,?,?)""",
                        (name, name.casefold(), face_entity, req.face_id, now, now),
                    ).lastrowid
            else:
                p_row = one(conn, "SELECT COALESCE(entity_type,'person') AS entity_type FROM people WHERE id=? AND hidden=0", (pid,))
                p_et = str(p_row["entity_type"] or "person")
                if p_et != face_entity and p_et in ("cat", "dog") and face_entity in ("cat", "dog"):
                    target_entity = p_et
            res = assign(conn, req.face_id, row["id"], pid, req.add_as_prototype, face_entity_type=face_entity)
        reid_entities = tuple(sorted({face_entity, target_entity}))
        if req.background_reid and req.run_reid_now:
            state.ai_worker.queue_reid(db, entity_types=reid_entities)
        elif req.run_reid_now:
            settings = state.db.get_runtime_settings()
            run_high_precision_reid(
                state.db,
                auto_threshold=settings.face_reid_auto_threshold,
                review_threshold=settings.face_reid_review_threshold,
                margin_threshold=settings.face_reid_margin_threshold,
                entity_types=reid_entities,
                pet_auto_confirm_enabled=settings.pet_auto_confirm_enabled,
                pet_auto_threshold=settings.pet_reid_auto_threshold,
                pet_review_threshold=settings.pet_reid_review_threshold,
                pet_margin_threshold=settings.pet_reid_margin_threshold,
            )
        return res

    @app.post(BASE + "/faces/proposals/ignore", dependencies=[Depends(_face_admission_register)])
    def ignore_proposal(req: IgnoreProposalReq, device=review):
        ids = set(req.face_ids)
        with state.db.write() as conn:
            # Visibility and assignments can change while the card is queued.
            processed = conn.executemany(f"""
                UPDATE face_detections
                SET match_state='ignored', match_score=NULL, margin_score=NULL
                WHERE id=? AND person_id IS NULL AND match_state='unassigned'
                  AND EXISTS (SELECT 1 FROM media_items m
                              WHERE m.id=face_detections.media_id AND {VISIBLE})
            """, [(fid,) for fid in ids]).rowcount
        return {"ok": True, "processed": processed, "skipped": len(ids) - processed}

    @app.post(BASE + "/faces/review/batch", dependencies=[Depends(_face_admission_register)])
    def review_faces_batch(req: FaceBatchReviewReq, device=review):
        processed = 0
        db = state.db
        affected_entities: set[str] = set()
        with db.write() as conn:
            if req.action == "ignore" or req.expected_people is not None:
                from .person_edit import check_pending_batch
                check_pending_batch(conn, req.face_ids, req.expected_people)
            targets = _expand_duplicate_review_faces(conn, req.face_ids)
            for fid, mid, existing_pid, et in targets:
                cur_state = conn.execute(
                    "SELECT match_state, person_id FROM face_detections WHERE id=?", (fid,)
                ).fetchone()
                if not cur_state or cur_state["match_state"] != "needs_review":
                    continue
                pid = None
                if req.action.startswith("confirm"):
                    pid = cur_state["person_id"]
                    if pid is None:
                        continue
                assign(
                    conn,
                    fid,
                    mid,
                    pid,
                    req.action == "confirm_as_prototype",
                    req.action == "ignore",
                    face_entity_type=et,
                )
                affected_entities.add(et)
                processed += 1
        reid_entities = tuple(sorted(affected_entities)) if affected_entities else ("person",)
        if req.background_reid and req.action == "confirm_as_prototype" and processed > 0:
            state.ai_worker.queue_reid(db, entity_types=reid_entities)
        elif req.action == "confirm_as_prototype" and processed > 0:
            settings = state.db.get_runtime_settings()
            run_high_precision_reid(
                state.db,
                auto_threshold=settings.face_reid_auto_threshold,
                review_threshold=settings.face_reid_review_threshold,
                margin_threshold=settings.face_reid_margin_threshold,
                entity_types=reid_entities,
                pet_auto_confirm_enabled=settings.pet_auto_confirm_enabled,
                pet_auto_threshold=settings.pet_reid_auto_threshold,
                pet_review_threshold=settings.pet_reid_review_threshold,
                pet_margin_threshold=settings.pet_reid_margin_threshold,
            )
        return {"ok": True, "processed": processed}

    @app.post(BASE + "/faces/{face_id}/review", dependencies=[Depends(_face_admission_register)])
    def review_face(face_id: int, req: FaceReviewReq, device=review):
        db = state.db
        face_entity = "person"
        with db.write() as conn:
            if req.action == "ignore":
                from .person_edit import check_pending_batch
                check_pending_batch(conn, [face_id])
            row = face(conn, face_id)
            face_entity = str(row["entity_type"] or "person")
            if req.expected_person_id is not None and row["person_id"] != req.expected_person_id:
                raise HTTPException(409, detail="후보 인물이 바뀌었습니다. 다시 확인해 주세요.")
            if req.action.startswith("confirm") and row["person_id"] is None:
                raise HTTPException(400)
            targets = _expand_duplicate_review_faces(conn, [face_id])
            last_res = {"ok": True, "person_id": row["person_id"]}
            for fid, mid, existing_pid, et in targets:
                pid = existing_pid if req.action.startswith("confirm") else None
                last_res = assign(
                    conn,
                    fid,
                    mid,
                    pid,
                    req.action == "confirm_as_prototype",
                    req.action == "ignore",
                    face_entity_type=et,
                )
        if req.background_reid and req.action == "confirm_as_prototype":
            state.ai_worker.queue_reid(db, entity_types=(face_entity,))
        elif req.action == "confirm_as_prototype":
            settings = state.db.get_runtime_settings()
            run_high_precision_reid(
                state.db,
                auto_threshold=settings.face_reid_auto_threshold,
                review_threshold=settings.face_reid_review_threshold,
                margin_threshold=settings.face_reid_margin_threshold,
                entity_types=(face_entity,),
                pet_auto_confirm_enabled=settings.pet_auto_confirm_enabled,
                pet_auto_threshold=settings.pet_reid_auto_threshold,
                pet_review_threshold=settings.pet_reid_review_threshold,
                pet_margin_threshold=settings.pet_reid_margin_threshold,
            )
        return last_res

    @app.get(BASE + "/status")
    def status(device=library):
        idx = state.indexer.get_status()
        ai_worker = getattr(state, "ai_worker", None)
        ai = ai_worker.get_status() if ai_worker is not None else {}
        with state.db.read() as conn:
            st_rows = conn.execute("SELECT id, name, status FROM storages ORDER BY id").fetchall()
            # Option A: v1.2.0 mobile default entity_type='all' includes both human and pet reviews,
            # so needs_review_count matches /faces/review-queue 1:1 while exposing per-kind breakdown.
            rev_row = conn.execute(
                f"""SELECT
                        SUM(CASE WHEN COALESCE(f.entity_type, 'person') = 'person' THEN 1 ELSE 0 END) AS human_rev,
                        SUM(CASE WHEN COALESCE(f.entity_type, 'person') IN ('cat', 'dog') THEN 1 ELSE 0 END) AS pet_rev
                    {FACES} AND f.match_state='needs_review' AND p.id IS NOT NULL"""
            ).fetchone()
        storages_online = sum(1 for r in st_rows if r["status"] == "online")
        human_needs_review = int(rev_row["human_rev"] or 0) if rev_row else 0
        pet_needs_review = int(rev_row["pet_rev"] or 0) if rev_row else 0
        return {
            "catalog_epoch": device.catalog_epoch,
            "state": idx["state"],
            "indexer": {
                "state": idx["state"],
                "stage_label": idx.get("stage_label", ""),
                "percent": idx.get("percent", 0.0),
                "processed": idx.get("processed", 0),
                "total": idx.get("total", 0),
            },
            "ai": {
                "state": ai.get("state", "idle"),
                "stage_label": ai.get("stage_label", ""),
                "percent": ai.get("percent", 0.0),
                "needs_review_count": human_needs_review + pet_needs_review,
                "human_needs_review_count": human_needs_review,
                "pet_needs_review_count": pet_needs_review,
                "scene_ready": bool((ai.get("readiness") or {}).get("scene", {}).get("ready")),
                "face_ready": bool((ai.get("readiness") or {}).get("face", {}).get("ready")),
            },
            "storages_online": storages_online,
            "storages_total": len(st_rows),
        }

    @app.post(BASE + "/indexer/pause")
    def pause(device=control):
        state.indexer.pause()
        return status(device)

    def check_storage(storage_id=None):
        if coord.is_quiescing(storage_id, workspace_id=state.workspace_id):
            raise StorageQuiescingError()
        if storage_id is None and any(coord.is_quiescing(r["id"], workspace_id=state.workspace_id) for r in rows("SELECT id FROM storages")):
            raise StorageQuiescingError()

    @app.post(BASE + "/indexer/resume")
    def resume(device=control):
        check_storage()
        state.indexer.resume()
        return status(device)

    @app.post(BASE + "/indexer/sync")
    def sync(storage_id: int | None = None, device=control):
        check_storage(storage_id)
        state.indexer.start_scan(storage_id=storage_id, job_type="incremental", retry_failed=False)
        return status(device)

    @app.get(BASE + "/audit/summary")
    def audit(device=scoped("audit:read")):
        return {"summary": rows(f"""SELECT count(*) total_indexed,
            count(*) FILTER (WHERE thumb_rel_path IS NULL) missing_thumbs,
            count(full_sha256)-count(DISTINCT full_sha256) duplicate_files
            FROM media_items m WHERE {VISIBLE}""")[0]}

    # -------------------- PER-DEVICE AUTO PHOTO BACKUP (OWNER & CUSTOM BACKUP ROLES) --------------------

    def require_backup_capable(device: AuthenticatedDevice) -> AuthenticatedDevice:
        if device.preset == "owner":
            return device
        if device.role_id is not None and device.pinned_backup_storage_id is not None and "upload:append" in device.scopes:
            return device
        raise AuthError("FORBIDDEN", "백업 권한이 있는 기기만 사진 백업 기능을 사용할 수 있습니다.", 403)

    def backup_library(device=Depends(authenticate)) -> AuthenticatedDevice:
        require_backup_capable(device)
        require(device, "library:read")
        return device

    def backup_upload(device=Depends(authenticate)) -> AuthenticatedDevice:
        require_backup_capable(device)
        require(device, "library:read")
        require(device, "upload:append")
        return device

    def _resolve_backup_storage_id(device: AuthenticatedDevice, requested_storage_id: int) -> int:
        if device.role_id is None:
            return requested_storage_id
        # Custom role personal DB always stores its pinned vault at storage_id = 1.
        # Accept either the owner's pinned_backup_storage_id or 1, and reject all other IDs!
        if requested_storage_id in (1, device.pinned_backup_storage_id):
            return 1
        raise AuthError(
            "PINNED_TARGET_MISMATCH",
            "서버에서 지정된 개인 백업 저장소로만 백업할 수 있습니다.",
            403,
        )

    @app.get(BASE + "/backup/targets")
    def backup_targets(device=Depends(backup_library)):
        payload = state.mobile_backup.get_targets()
        payload["can_upload"] = (not device.debug_impersonating) and ("upload:append" in device.scopes)
        if device.role_id is not None:
            payload["pinned_target"] = {
                "storage_id": device.pinned_backup_storage_id,
                "personal_storage_id": 1,
                "target_subdir": device.pinned_backup_subdir,
                "role_id": device.role_id,
                "role_name": device.role_name,
            }
            # Populate effective backup_base_dir for pinned personal vaults so mobile clients
            # (including already-deployed builds) recognize the server-pinned vault as configured.
            pinned_sub = (device.pinned_backup_subdir or "").strip("/")
            pinned_base = pinned_sub.rsplit("/", 1)[0] if "/" in pinned_sub else pinned_sub
            if pinned_base:
                for st in payload.get("storages") or []:
                    if not st.get("backup_base_dir"):
                        st["backup_base_dir"] = pinned_base
        return payload

    @app.get(BASE + "/backup/folders")
    def backup_folders(
        storage_id: int = Query(..., gt=0),
        device=Depends(backup_library),
    ):
        if device.role_id is not None:
            raise AuthError("FORBIDDEN", "서버에서 지정한 개인 백업 폴더만 사용할 수 있습니다.", 403)
        return state.mobile_backup.list_backup_folders(
            storage_id=storage_id,
            device_id=device.device_id,
        )

    @app.post(BASE + "/backup/folders")
    def backup_folder_create(
        req: BackupFolderCreateReq,
        request: Request,
        device=Depends(backup_upload),
    ):
        if device.role_id is not None:
            raise AuthError("FORBIDDEN", "서버에서 지정한 개인 백업 폴더 외에는 폴더를 생성할 수 없습니다.", 403)
        return state.mobile_backup.create_backup_folder(
            storage_id=req.storage_id,
            folder_name=req.folder_name,
            device_id=device.device_id,
            recheck_auth=lambda: recheck(request, device),
        )

    @app.post(BASE + "/backup/check")
    def backup_check(req: BackupCheckReq, device=Depends(backup_library)):
        if req.mode == "backup":
            require(device, "upload:append")
        return state.mobile_backup.check_batch(
            items=[it.model_dump() for it in req.items],
            mode=req.mode,
            device_id=device.device_id,
        )

    @app.post(BASE + "/backup/uploads/init")
    def backup_upload_init(req: BackupUploadInitReq, device=Depends(backup_upload)):
        eff_storage_id = _resolve_backup_storage_id(device, req.storage_id)
        return state.mobile_backup.init_upload(
            device_id=device.device_id,
            principal_id=device.workspace_id,
            catalog_epoch=device.catalog_epoch,
            storage_id=eff_storage_id,
            target_subdir="" if device.role_id is not None else req.target_subdir,
            filename=req.filename,
            file_size=req.file_size,
            sha256=req.sha256,
            resource_type=req.resource_type,
            live_group_id=req.live_group_id,
            captured_local_yymmdd=req.captured_local_yymmdd,
            captured_at_ms=req.captured_at_ms,
            source_mtime_ms=req.source_mtime_ms,
        )

    @app.get(BASE + "/backup/uploads/{upload_id}")
    def backup_upload_status(upload_id: str, request: Request, device=Depends(backup_upload)):
        return state.mobile_backup.get_upload_status(
            upload_id=upload_id,
            device_id=device.device_id,
            recheck_auth=lambda: recheck(request, device),
        )

    @app.put(BASE + "/backup/uploads/{upload_id}/chunk")
    async def backup_upload_chunk(
        upload_id: str,
        request: Request,
        offset: int = Query(..., ge=0),
        lease_generation: int = Header(..., alias="X-Lease-Generation", ge=1),
        device=Depends(backup_upload),
    ):
        chunks = bytearray()
        async for piece in request.stream():
            chunks.extend(piece)
            if len(chunks) > MAX_CHUNK_BYTES:
                raise HTTPException(413, "단일 청크 크기가 제한(8MiB)을 초과했습니다.")
        return await run_in_threadpool(
            state.mobile_backup.put_chunk,
            upload_id=upload_id,
            device_id=device.device_id,
            catalog_epoch=device.catalog_epoch,
            offset=offset,
            lease_generation=lease_generation,
            data=bytes(chunks),
            recheck_auth=lambda: recheck(request, device),
        )

    @app.post(BASE + "/backup/uploads/{upload_id}/complete")
    def backup_upload_complete(
        upload_id: str,
        req: BackupUploadCompleteReq,
        request: Request,
        device=Depends(backup_upload),
    ):
        return state.mobile_backup.complete_upload(
            upload_id=upload_id,
            device_id=device.device_id,
            catalog_epoch=device.catalog_epoch,
            lease_generation=req.lease_generation,
            recheck_auth=lambda: recheck(request, device),
        )

    @app.delete(BASE + "/backup/uploads/{upload_id}")
    def backup_upload_abort(upload_id: str, request: Request, device=Depends(backup_upload)):
        return state.mobile_backup.abort_upload(
            upload_id=upload_id,
            device_id=device.device_id,
            catalog_epoch=device.catalog_epoch,
            recheck_auth=lambda: recheck(request, device),
        )

    @app.get(BASE + "/backup/presence/changes")
    def backup_presence_changes(
        since_revision: int = Query(0, ge=0),
        limit: int = Query(500, ge=1, le=1000),
        device=Depends(backup_library),
    ):
        res = state.mobile_backup.get_presence_changes(
            since_revision=since_revision,
            limit=limit,
        )
        res["catalog_epoch"] = device.catalog_epoch
        return res

    return app
