"""Bootstrap configuration and runtime settings for Dasfolio."""

from __future__ import annotations

import json
import os
import unicodedata
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field, model_validator


APP_NAME = "Dasfolio"

DEFAULT_EXCLUDE_PATTERNS: list[str] = [
    "._*",
    ".DS_Store",
    ".Trashes",
    ".Spotlight-V100",
    ".fseventsd",
    ".TemporaryItems",
    "@eaDir",
    "#recycle",
    ".dasfolio_cache",
    ".dasfolio_backup",
    ".dasfolio_uploads",
    "*.lrprev",
    "*.lrcat-data",
    "Thumbs.db",
]


def get_app_support_dir() -> Path:
    override = os.environ.get("DASFOLIO_CONFIG_DIR")
    if override:
        path = Path(override).expanduser().resolve()
    else:
        path = Path.home() / "Library" / "Application Support" / APP_NAME
    path.mkdir(parents=True, exist_ok=True)
    return path


def get_bootstrap_config_path() -> Path:
    return get_app_support_dir() / "config.json"


class BootstrapConfig(BaseModel):
    """Minimal local config storing DB/cache paths and server binding."""

    db_path: str = Field(
        default_factory=lambda: str(get_app_support_dir() / "dasfolio.db")
    )
    local_thumb_dir: str = Field(
        default_factory=lambda: str(get_app_support_dir() / "cache" / "thumbs")
    )
    local_preview_dir: str = Field(
        default_factory=lambda: str(get_app_support_dir() / "cache" / "previews")
    )
    host: str = "127.0.0.1"
    port: int = 8765
    auth_mode: Literal["none", "owner_token"] = "none"
    owner_token_hash: str | None = None
    app_window_mode: Literal["browser", "webview"] = "browser"
    auto_open_browser: bool = True
    # Dedicated loopback-only mobile API listener (exposed strictly via Tailscale Serve)
    mobile_enabled: bool = False
    mobile_host: str = "127.0.0.1"
    mobile_port: int = 8766
    mobile_tailscale_origin: str | None = None


class FolderTagRule(BaseModel):
    """Rule mapping an ancestor folder name keyword to an automatic photo tag."""

    keyword: str
    tag_name: str = ""
    match_mode: Literal["contains", "exact"] = "contains"
    enabled: bool = True


def match_folder_tag_rules(
    dir_path: str | None,
    storage_root_path: str | None,
    rules: list[FolderTagRule],
) -> list[str]:
    """Return deduplicated tag names whose rule matches any ancestor folder segment.

    Normalizes all segments and keywords to Unicode NFC (casefolded) so macOS APFS/HFS+
    NFD Korean folder names always match NFC user input cleanly.
    """
    if not rules:
        return []

    segments: list[str] = []
    if storage_root_path:
        root_parts = [
            p for p in Path(storage_root_path).parts if p not in ("/", "", "Volumes")
        ]
        segments.extend(root_parts)
    if dir_path:
        rel_clean = dir_path.replace("\\", "/").strip("/")
        if rel_clean and rel_clean != ".":
            segments.extend(p for p in rel_clean.split("/") if p and p != ".")

    if not segments:
        return []

    norm_segments = [unicodedata.normalize("NFC", s).strip().casefold() for s in segments if s.strip()]
    matched: list[str] = []
    seen_norm: set[str] = set()

    for rule in rules:
        if not rule.enabled:
            continue
        kw = unicodedata.normalize("NFC", rule.keyword).strip().casefold()
        if not kw:
            continue
        if rule.match_mode == "exact":
            hit = any(seg == kw for seg in norm_segments)
        else:
            hit = any(kw in seg for seg in norm_segments)
        if not hit:
            continue

        raw_tag = (rule.tag_name or rule.keyword).strip()
        tag = unicodedata.normalize("NFC", raw_tag)
        tag_norm = tag.casefold()
        if tag and tag_norm not in seen_norm:
            seen_norm.add(tag_norm)
            matched.append(tag)

    return matched


class RuntimeSettings(BaseModel):
    """User-configurable runtime preferences persisted in SQLite app_settings."""

    # Storage & cache policies
    strict_das_readonly: bool = False
    default_thumb_location: Literal["local", "das"] = "local"
    default_preview_location: Literal["das", "local"] = "das"
    local_thumb_max_gb: float = 10.0
    preview_cache_max_gb: float = 20.0
    auto_backup_to_das: bool = True
    backup_keep_count: int = 5

    # DAS mount & indexing policies
    on_das_connect: Literal["auto_sync", "notify_only", "manual"] = "auto_sync"
    album_scan_hours: Literal[0, 1, 6, 12, 24, 48, 168] = 24
    indexer_workers: int = 4
    indexer_batch_size: int = 50
    low_power_mode: bool = False
    date_fallback_filename: bool = True
    gps_time_interpolation_enabled: bool = True
    gps_time_interpolation_hours: float = 2.0
    stack_raw_jpg_default: bool = True
    global_exclude_patterns: list[str] = Field(
        default_factory=lambda: list(DEFAULT_EXCLUDE_PATTERNS)
    )
    folder_tag_rules: list[FolderTagRule] = Field(default_factory=list)

    # Phase 2 AI readiness thresholds & active model versions
    face_model_id: str = "buffalo_l"
    scene_model_id: str = "google/siglip2-base-patch16-256"
    geo_model_id: str = "VicenteVivanco/geoclip-geolocation"
    pet_model_id: str = "facebook/dinov2-with-registers-base"
    ai_feature_tags_enabled: bool = True
    ai_feature_confidence_threshold: float = 0.78
    ai_geoclip_enabled: bool = False
    ai_geoclip_confidence_threshold: float = 0.85
    face_reid_auto_threshold: float = Field(default=0.65, ge=0.40, le=0.95)
    face_reid_review_threshold: float = Field(default=0.45, ge=0.25, le=0.90)
    face_reid_margin_threshold: float = Field(default=0.08, ge=0.01, le=0.30)

    # Opt-in Pet (Cat/Dog) recognition & individual Re-ID
    pet_detect_cat: bool = False
    pet_detect_dog: bool = False
    pet_min_det_confidence: float = Field(default=0.72, ge=0.50, le=0.95)
    pet_min_box_ratio: float = Field(default=0.08, ge=0.02, le=0.40)
    pet_auto_confirm_enabled: bool = False
    pet_reid_auto_threshold: float = Field(default=0.84, ge=0.55, le=0.98)
    pet_reid_review_threshold: float = Field(default=0.66, ge=0.40, le=0.95)
    pet_reid_margin_threshold: float = Field(default=0.08, ge=0.01, le=0.30)

    # System & Finder
    auto_self_heal: bool = False
    finder_integration_enabled: bool = True

    @model_validator(mode="after")
    def _validate_threshold_ordering(self) -> "RuntimeSettings":
        if self.face_reid_review_threshold > self.face_reid_auto_threshold:
            self.face_reid_review_threshold = self.face_reid_auto_threshold
        if self.pet_reid_review_threshold > self.pet_reid_auto_threshold:
            self.pet_reid_review_threshold = self.pet_reid_auto_threshold
        return self

    def enabled_pet_species(self) -> tuple[str, ...]:
        species: list[str] = []
        if self.pet_detect_cat:
            species.append("cat")
        if self.pet_detect_dog:
            species.append("dog")
        return tuple(species)


def load_bootstrap_config() -> BootstrapConfig:
    cfg_path = get_bootstrap_config_path()
    if not cfg_path.exists():
        cfg = BootstrapConfig()
        save_bootstrap_config(cfg)
        return cfg
    try:
        data = json.loads(cfg_path.read_text(encoding="utf-8"))
        return BootstrapConfig(**data)
    except Exception:
        cfg = BootstrapConfig()
        save_bootstrap_config(cfg)
        return cfg


def save_bootstrap_config(cfg: BootstrapConfig) -> BootstrapConfig:
    cfg_path = get_bootstrap_config_path()
    cfg_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = cfg_path.with_suffix(".json.tmp")
    tmp_path.write_text(
        json.dumps(cfg.model_dump(), indent=2, ensure_ascii=False),
        encoding="utf-8",
    )
    os.replace(tmp_path, cfg_path)
    # Ensure local directories exist
    Path(cfg.db_path).expanduser().parent.mkdir(parents=True, exist_ok=True)
    Path(cfg.local_thumb_dir).expanduser().mkdir(parents=True, exist_ok=True)
    Path(cfg.local_preview_dir).expanduser().mkdir(parents=True, exist_ok=True)
    return cfg


def merge_settings_dict(defaults: dict[str, Any], stored: dict[str, Any]) -> dict[str, Any]:
    merged = dict(defaults)
    for k, v in stored.items():
        if k in merged:
            merged[k] = v
    return merged
