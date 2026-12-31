"""Curated catalog of local Apple Silicon AI models with honest benchmarks, cache inspection, readiness state, and upgrade comparison."""

from __future__ import annotations

import threading
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable, Literal

from .media_utils import compute_dir_size_bytes


ModelKind = Literal["face", "scene", "geo", "pet"]
DEFAULT_GEO_MODEL_ID = "VicenteVivanco/geoclip-geolocation"
GEOCLIP_BACKBONE_ID = "openai/clip-vit-large-patch14"
DEFAULT_PET_MODEL_ID = "facebook/dinov2-with-registers-base"
PET_EMBEDDING_PREPROC_VERSION = "pad_cls_patch_v1"
FACE_EMBEDDING_VERSION = "v1"


@dataclass(frozen=True)
class ModelSpec:
    id: str
    kind: ModelKind
    name: str
    tier_label: str
    recommended: bool
    architecture: str
    embedding_dim: int
    download_size_mb: int
    ram_gb: float
    accuracy_score: int  # 0-100
    speed_score: int  # 0-100
    specialty_score: int  # face: side-profile/age/low-light; scene: Korean/fine-detail
    specialty_label: str
    relative_speed_text: str
    strengths: tuple[str, ...]
    tradeoffs: tuple[str, ...]
    recommended_for: str


FACE_MODELS: list[ModelSpec] = [
    ModelSpec(
        id="buffalo_s",
        kind="face",
        name="InsightFace buffalo_s (경량·고속)",
        tier_label="경량",
        recommended=False,
        architecture="SCRFD-500MF + MobileFaceNet (WebFace600K)",
        embedding_dim=512,
        download_size_mb=159,
        ram_gb=0.4,
        accuracy_score=82,
        speed_score=95,
        specialty_score=74,
        specialty_label="측면·저조도 강인성",
        relative_speed_text="표준 대비 약 1.7배 빠름",
        strengths=(
            "10만 장 이상 초대량 라이브러리의 초고속 1차 얼굴 스캔에 유리",
            "메모리 및 발열 부담이 가장 적음",
        ),
        tradeoffs=(
            "측면 얼굴·어두운 실내·작은 단체사진에서 Re-ID 정밀도가 표준 대비 낮음",
            "확인 필요(Review) 큐로 빠지는 건수가 다소 늘어날 수 있음",
        ),
        recommended_for="배터리·발열을 최소화하며 빠르게 전체 스캔하고 싶을 때",
    ),
    ModelSpec(
        id="buffalo_l",
        kind="face",
        name="InsightFace buffalo_l (표준·균형)",
        tier_label="표준 · 추천",
        recommended=True,
        architecture="SCRFD-10GF + ArcFace ResNet-50 (w600k_r50)",
        embedding_dim=512,
        download_size_mb=281,
        ram_gb=0.7,
        accuracy_score=93,
        speed_score=78,
        specialty_score=89,
        specialty_label="측면·저조도 강인성",
        relative_speed_text="기준 속도 (1.0x)",
        strengths=(
            "동양인 포함 다인종 Re-ID 정확도와 Apple Neural Engine 속도의 최적 균형",
            "안경 착용·자연스러운 표정 변화에서도 안정적인 클러스터링",
        ),
        tradeoffs=(
            "어린 시절↔성인처럼 큰 연령 변화나 매우 비슷한 가족 구분은 R100 대비 약간 열세",
        ),
        recommended_for="대부분의 개인·가족 DAS 사진 아카이브 (기본 추천)",
    ),
    ModelSpec(
        id="antelopev2",
        kind="face",
        name="InsightFace antelopev2 (초고정밀 R100)",
        tier_label="초고정밀",
        recommended=False,
        architecture="SCRFD-10GF + Glint-ResNet100 (glintr100 · Glint360K)",
        embedding_dim=512,
        download_size_mb=360,
        ram_gb=1.1,
        accuracy_score=97,
        speed_score=58,
        specialty_score=96,
        specialty_label="측면·저조도 강인성",
        relative_speed_text="표준 대비 약 1.5배 시간 소요",
        strengths=(
            "Glint360K 초대규모 데이터로 학습된 100층 ResNet 백본으로 최고 수준 Re-ID 정확도",
            "닮은 가족·형제 구분, 측면·저조도·역광·연령 변화 환경에서 오매칭 대폭 감소",
        ),
        tradeoffs=(
            "표준(buffalo_l) 대비 처리 시간이 약 1.5배 더 걸리고 메모리 사용량 증가",
        ),
        recommended_for="속도보다 얼굴 Re-ID 정확도를 최우선으로 두고 싶을 때",
    ),
]


SCENE_MODELS: list[ModelSpec] = [
    ModelSpec(
        id="google/siglip2-base-patch16-256",
        kind="scene",
        name="SigLIP 2 Base-256 (표준·균형)",
        tier_label="표준 · 추천",
        recommended=True,
        architecture="SigLIP 2 ViT-B/16 (256×256 · MPS BF16 · Gemma 다국어)",
        embedding_dim=768,
        download_size_mb=1500,
        ram_gb=0.7,
        accuracy_score=88,
        speed_score=86,
        specialty_score=87,
        specialty_label="한국어·세부 장면 이해",
        relative_speed_text="기준 속도 (1.0x)",
        strengths=(
            "한국어 자연어 검색과 보정된 시그모이드 피처 태깅이 빠르고 정확함",
            "256px 입력이라 수만 장 대량 처리 시 Mac 메모리·발열 부담이 적음",
        ),
        tradeoffs=(
            "사진 구석의 아주 작은 사물이나 미세한 랜드마크 구분은 384px 상위 모델 대비 다소 약함",
        ),
        recommended_for="빠른 대량 인덱싱과 쾌적한 한국어 장면 검색 (기본 추천)",
    ),
    ModelSpec(
        id="google/siglip2-large-patch16-384",
        kind="scene",
        name="SigLIP 2 Large-384 (고정밀)",
        tier_label="고정밀",
        recommended=False,
        architecture="SigLIP 2 ViT-L/16 (384×384 · MPS BF16 · Gemma 다국어)",
        embedding_dim=1024,
        download_size_mb=3500,
        ram_gb=1.3,
        accuracy_score=94,
        speed_score=62,
        specialty_score=94,
        specialty_label="한국어·세부 장면 이해",
        relative_speed_text="표준 대비 약 2.2배 시간 소요",
        strengths=(
            "384×384 고해상도 입력으로 작은 피사체·복합 장면·계절 분위기 인식 대폭 향상",
            "AI 피처 태그의 정밀도(오탐 감소)와 한국어 검색 상위 랭킹 개선",
        ),
        tradeoffs=(
            "디스크 ~3.5GB 필요, 처리 시간이 표준 모델 대비 약 2.2배 소요",
        ),
        recommended_for="16GB 이상 Apple Silicon Mac에서 더 정밀한 장면 검색을 원할 때",
    ),
    ModelSpec(
        id="google/siglip2-so400m-patch14-384",
        kind="scene",
        name="SigLIP 2 SO400M-384 (플래그십 초고정밀)",
        tier_label="초고정밀",
        recommended=False,
        architecture="SigLIP 2 Shape-Optimized 400M/14 (384×384 · MPS BF16 · 1B급)",
        embedding_dim=1152,
        download_size_mb=4500,
        ram_gb=1.8,
        accuracy_score=98,
        speed_score=45,
        specialty_score=98,
        specialty_label="한국어·세부 장면 이해",
        relative_speed_text="표준 대비 약 3.0배 시간 소요",
        strengths=(
            "Google SigLIP 2 최상위 비전 인코더 — 랜드마크·세부 사물·한국어 자연어 검색 품질 최상급",
            "애매한 풍경/실내/전통 건축물 구분 능력이 가장 뛰어남",
        ),
        tradeoffs=(
            "디스크 ~4.5GB · RAM ~1.8GB(BF16) 필요, 대량 사진 분석 시 시간이 가장 오래 걸림",
        ),
        recommended_for="최고 수준의 로컬 AI 검색·자동 태깅 품질이 필요할 때 (16GB+ RAM 권장)",
    ),
]


GEO_MODELS: list[ModelSpec] = [
    ModelSpec(
        id=DEFAULT_GEO_MODEL_ID,
        kind="geo",
        name="GeoCLIP Worldwide (전용 위치 추정 · MIT)",
        tier_label="전용 · 추천",
        recommended=True,
        architecture="GeoCLIP (CLIP ViT-L/14 + RFF 100K GPS Gallery · MPS BF16)",
        embedding_dim=512,
        download_size_mb=1730,
        ram_gb=1.2,
        accuracy_score=88,
        speed_score=84,
        specialty_score=90,
        specialty_label="글로벌 GPS 좌표 추정",
        relative_speed_text="약 25~50장/초 (100K 갤러리 캐시)",
        strengths=(
            "EXIF GPS·촬영 날짜가 모두 없는 옛날 사진도 100K 글로벌 좌표 갤러리로 직접 위치 추정",
            "50km/250km 공간 클러스터 신뢰도 필터 + 100% 오프라인 한국어 역지오코더 연동",
        ),
        tradeoffs=(
            "실내·근접 인물·특징 없는 배경은 신뢰도 미달로 보류되며, 야외 풍경·랜드마크에서 가장 정확함",
        ),
        recommended_for="GPS와 날짜 정보가 없는 옛날 디지털카메라·스캔 사진의 촬영 지역을 자동 분류할 때",
    ),
]


PET_MODELS: list[ModelSpec] = [
    ModelSpec(
        id="facebook/dinov2-with-registers-small",
        kind="pet",
        name="DINOv2-Reg Small (경량·고속 · Apache 2.0)",
        tier_label="경량",
        recommended=False,
        architecture="Apple Vision (Cat/Dog) + DINOv2-with-Registers ViT-S/14 (384-d)",
        embedding_dim=384,
        download_size_mb=88,
        ram_gb=0.3,
        accuracy_score=83,
        speed_score=95,
        specialty_score=82,
        specialty_label="무늬·얼굴 개체 구분",
        relative_speed_text="표준 대비 약 2.0배 빠름",
        strengths=(
            "약 88MB 초경량 다운로드와 매우 낮은 메모리 점유로 부담 없이 시작 가능",
            "서로 다른 털 색·무늬를 가진 반려동물 구분에 빠르고 충분한 정확도",
        ),
        tradeoffs=(
            "비슷한 품종이나 단색(검은 고양이·치즈 태비 등) 개체 구분 정밀도는 Base/Large 대비 다소 낮음",
        ),
        recommended_for="저장 공간과 메모리를 최소화하며 반려동물 분류를 가볍게 써보고 싶을 때",
    ),
    ModelSpec(
        id=DEFAULT_PET_MODEL_ID,
        kind="pet",
        name="DINOv2-Reg Base (표준·균형 · Apache 2.0)",
        tier_label="표준 · 추천",
        recommended=True,
        architecture="Apple Vision (Cat/Dog) + DINOv2-with-Registers ViT-B/14 (768-d)",
        embedding_dim=768,
        download_size_mb=345,
        ram_gb=0.5,
        accuracy_score=91,
        speed_score=82,
        specialty_score=90,
        specialty_label="무늬·얼굴 개체 구분",
        relative_speed_text="기준 속도 (1.0x)",
        strengths=(
            "레지스터 토큰으로 배경 노이즈를 억제해 얼굴·귀·털 무늬 특징을 또렷하게 추출",
            "Apache 2.0 무로그인 로컬 실행과 Apple Silicon MPS 속도·정확도의 최적 균형",
        ),
        tradeoffs=(
            "조명이 크게 다르거나 얼굴이 완전히 가려진 뒷모습 사진은 검토 필요(Review) 큐로 분류될 수 있음",
        ),
        recommended_for="대부분의 반려묘·반려견 사진 아카이브 개체 Re-ID (기본 추천)",
    ),
    ModelSpec(
        id="facebook/dinov2-with-registers-large",
        kind="pet",
        name="DINOv2-Reg Large (초고정밀 · Apache 2.0)",
        tier_label="초고정밀",
        recommended=False,
        architecture="Apple Vision (Cat/Dog) + DINOv2-with-Registers ViT-L/14 (1024-d)",
        embedding_dim=1024,
        download_size_mb=1200,
        ram_gb=1.1,
        accuracy_score=96,
        speed_score=58,
        specialty_score=96,
        specialty_label="무늬·얼굴 개체 구분",
        relative_speed_text="표준 대비 약 2.2배 시간 소요",
        strengths=(
            "1024차원 고밀도 특징으로 닮은 품종·형제 반려동물 간 미세한 얼굴·털 패턴 차이까지 정밀 분리",
            "다양한 각도·실내 저조도 환경에서도 높은 대표 유사도 일관성 유지",
        ),
        tradeoffs=(
            "디스크 ~1.2GB · RAM ~1.1GB 필요, 대량 반려동물 사진 임베딩 시 처리 시간 증가",
        ),
        recommended_for="닮은 고양이·강아지 여러 마리를 최고 정밀도로 구분하고 싶을 때",
    ),
]


def embedding_space_for_model(kind: Literal["face", "pet"], model_id: str) -> str:
    if kind == "face":
        return f"face:{model_id}:{FACE_EMBEDDING_VERSION}"
    if kind == "pet":
        return f"pet:{model_id}:{PET_EMBEDDING_PREPROC_VERSION}"
    raise ValueError(f"임베딩 공간을 지원하지 않는 모델 종류입니다: {kind}")


def expected_embedding_dim(kind: Literal["face", "pet"], model_id: str) -> int:
    spec = get_model_spec(kind, model_id)
    if spec is None:
        raise ValueError(f"지원하지 않는 모델 ID입니다: {kind}/{model_id}")
    return int(spec.embedding_dim)


def get_catalog(kind: ModelKind) -> list[ModelSpec]:
    if kind == "face":
        return FACE_MODELS
    if kind == "scene":
        return SCENE_MODELS
    if kind == "geo":
        return GEO_MODELS
    if kind == "pet":
        return PET_MODELS
    raise ValueError(f"지원하지 않는 모델 종류입니다: {kind}")


def get_model_spec(kind: ModelKind, model_id: str) -> ModelSpec | None:
    for spec in get_catalog(kind):
        if spec.id == model_id:
            return spec
    return None


def _hf_cache_dir(repo_id: str) -> Path:
    safe_name = "models--" + repo_id.replace("/", "--")
    return Path.home() / ".cache" / "huggingface" / "hub" / safe_name


def get_model_cache_path(kind: ModelKind, model_id: str) -> Path:
    if kind == "face":
        return Path.home() / ".insightface" / "models" / model_id
    if kind in ("scene", "geo", "pet"):
        return _hf_cache_dir(model_id)
    raise ValueError(f"지원하지 않는 모델 종류입니다: {kind}")


def get_model_cache_paths(kind: ModelKind, model_id: str) -> list[Path]:
    if kind == "geo":
        return [_hf_cache_dir(model_id), _hf_cache_dir(GEOCLIP_BACKBONE_ID)]
    if kind in ("face", "scene", "pet"):
        return [get_model_cache_path(kind, model_id)]
    raise ValueError(f"지원하지 않는 모델 종류입니다: {kind}")


def _has_hf_weights(
    cache_dir: Path,
    min_weight_bytes: int,
    require_csv: bool = False,
    require_preprocessor: bool = False,
) -> bool:
    snaps = cache_dir / "snapshots"
    if not snaps.is_dir():
        return False
    for snap in snaps.iterdir():
        if not snap.is_dir():
            continue
        has_cfg = (snap / "config.json").is_file()
        has_preproc = (not require_preprocessor) or (snap / "preprocessor_config.json").is_file()
        has_weights = any(
            (p.is_file() or p.is_symlink())
            and p.exists()
            and p.stat().st_size > min_weight_bytes
            for pat in ("*.safetensors", "*.bin")
            for p in snap.glob(pat)
        )
        has_csv = (not require_csv) or any(snap.glob("*.csv"))
        if has_cfg and has_preproc and has_weights and has_csv:
            return True
    return False


def normalize_insightface_model_dir(model_id: str) -> bool:
    """Fix InsightFace's known double-nested zip extraction (e.g. `antelopev2/antelopev2/*.onnx`).

    Moves `.onnx` files up into `~/.insightface/models/<model_id>/` automatically.
    Returns True if flattening was performed.
    """
    cache_dir = get_model_cache_path("face", model_id)
    nested = cache_dir / model_id
    if not nested.is_dir():
        return False
    top_onnx = list(cache_dir.glob("*.onnx"))
    nested_onnx = list(nested.glob("*.onnx"))
    if top_onnx or not nested_onnx:
        return False
    for child in list(nested.iterdir()):
        dest = cache_dir / child.name
        if not dest.exists():
            child.rename(dest)
    try:
        if not any(nested.iterdir()):
            nested.rmdir()
    except OSError:
        pass
    return True


def inspect_local_model(kind: ModelKind, model_id: str) -> dict[str, Any]:
    """L1: Verify actual required model weights exist with non-trivial size (not partial/empty downloads)."""
    if kind == "face":
        normalize_insightface_model_dir(model_id)
    cache_dir = get_model_cache_path(kind, model_id)
    downloaded = False
    if kind == "face":
        if cache_dir.is_dir():
            # InsightFace packs require both detector + recognition ONNX models (> 1MB each)
            valid_onnx = [
                p for p in cache_dir.glob("*.onnx") if p.is_file() and p.stat().st_size > 1_000_000
            ]
            downloaded = len(valid_onnx) >= 2
    elif kind == "geo":
        head_ok = _has_hf_weights(cache_dir, min_weight_bytes=5_000_000, require_csv=True)
        backbone_ok = _has_hf_weights(_hf_cache_dir(GEOCLIP_BACKBONE_ID), min_weight_bytes=100_000_000)
        downloaded = head_ok and backbone_ok
    elif kind == "pet":
        downloaded = _has_hf_weights(
            cache_dir,
            min_weight_bytes=50_000_000,
            require_preprocessor=True,
        )
    elif kind == "scene":
        downloaded = _has_hf_weights(cache_dir, min_weight_bytes=10_000_000)
    else:
        raise ValueError(f"지원하지 않는 모델 종류입니다: {kind}")
    if downloaded:
        disk_bytes = sum(compute_dir_size_bytes(p) for p in get_model_cache_paths(kind, model_id))
    else:
        disk_bytes = 0
    return {
        "downloaded": downloaded,
        "cache_path": str(cache_dir),
        "disk_bytes": disk_bytes,
    }


def serialize_catalog(kind: ModelKind, active_id: str) -> list[dict[str, Any]]:
    out = []
    for spec in get_catalog(kind):
        local = inspect_local_model(kind, spec.id)
        d = asdict(spec)
        d["strengths"] = list(spec.strengths)
        d["tradeoffs"] = list(spec.tradeoffs)
        d["is_active"] = spec.id == active_id
        d.update(local)
        out.append(d)
    return out


def build_model_comparison(
    kind: ModelKind,
    current_id: str,
    target_id: str,
    affected_items: int,
) -> dict[str, Any]:
    cur = get_model_spec(kind, current_id) or get_catalog(kind)[0]
    tgt = get_model_spec(kind, target_id)
    if tgt is None:
        raise ValueError(f"지원하지 않는 모델 ID입니다: {target_id}")

    acc_delta = tgt.accuracy_score - cur.accuracy_score
    spd_delta = tgt.speed_score - cur.speed_score
    spec_delta = tgt.specialty_score - cur.specialty_score
    size_delta_mb = tgt.download_size_mb - cur.download_size_mb
    ram_delta_gb = round(tgt.ram_gb - cur.ram_gb, 2)

    highlights: list[str] = []
    if acc_delta > 0:
        highlights.append(f"정확도 +{acc_delta}점 향상 ({cur.accuracy_score} → {tgt.accuracy_score})")
    elif acc_delta < 0:
        highlights.append(f"정확도 {acc_delta}점 감소 ({cur.accuracy_score} → {tgt.accuracy_score})")

    if spd_delta > 0:
        highlights.append(f"처리 속도 +{spd_delta}점 향상 ({tgt.relative_speed_text})")
    elif spd_delta < 0:
        highlights.append(f"처리 속도 {spd_delta}점 ({tgt.relative_speed_text})")

    if spec_delta != 0:
        sign = "+" if spec_delta > 0 else ""
        highlights.append(f"{tgt.specialty_label} {sign}{spec_delta}점")

    if size_delta_mb != 0:
        sign = "+" if size_delta_mb > 0 else ""
        highlights.append(f"모델 디스크 용량 {sign}{size_delta_mb} MB")

    return {
        "kind": kind,
        "current": {**asdict(cur), **inspect_local_model(kind, cur.id)},
        "target": {**asdict(tgt), **inspect_local_model(kind, tgt.id)},
        "deltas": {
            "accuracy": acc_delta,
            "speed": spd_delta,
            "specialty": spec_delta,
            "download_size_mb": size_delta_mb,
            "ram_gb": ram_delta_gb,
        },
        "highlights": highlights,
        "requires_reembed": cur.id != tgt.id and affected_items > 0,
        "affected_items": affected_items,
        "preservation_note": (
            "기존에 지정한 인물 이름 · 수동 태그 · 앨범 · 별점 · 즐겨찾기는 그대로 보존되며, "
            "새 모델의 벡터 공간에 맞춰 AI 임베딩만 백그라운드에서 안전하게 다시 계산됩니다."
        ),
    }


DEFAULT_INSTALL_STEPS: tuple[tuple[str, str], ...] = (
    ("prepare", "캐시 확인 및 다운로드 준비"),
    ("download", "모델 가중치 다운로드"),
    ("load", "무결성 검증 · Apple Silicon 엔진 로딩"),
    ("ready", "준비 완료 · AI 기능 활성화"),
)


def _make_initial_steps() -> list[dict[str, Any]]:
    return [
        {"id": sid, "title": title, "status": "pending", "detail": None}
        for sid, title in DEFAULT_INSTALL_STEPS
    ]


class AIModelLifecycleManager:
    """Tracks one-shot install & update/switch states, 4-step progress, and live logs."""

    def __init__(self, emit_cb: Callable[[dict[str, Any]], None] | None = None) -> None:
        self._lock = threading.RLock()
        self._emit_cb = emit_cb
        self._ops: dict[str, dict[str, Any]] = {
            "face": self._empty_op(),
            "scene": self._empty_op(),
            "geo": self._empty_op(),
            "pet": self._empty_op(),
        }
        self._logs: list[dict[str, Any]] = []

    @staticmethod
    def _empty_op() -> dict[str, Any]:
        return {
            "op_state": "idle",
            "target_model_id": None,
            "target_model_name": None,
            "message": None,
            "percent": 0.0,
            "downloaded_mb": 0.0,
            "expected_mb": 0,
            "current_step": 0,
            "steps": _make_initial_steps(),
        }

    def start_session(
        self,
        entries: list[tuple[ModelKind, str, Literal["installing", "updating"]]],
    ) -> None:
        """Reset logs and initialize structured 4-step state for a new install/update session."""
        with self._lock:
            self._logs = []
            for kind, mid, op_state in entries:
                spec = get_model_spec(kind, mid)
                steps = _make_initial_steps()
                steps[0]["status"] = "running"
                self._ops[kind] = {
                    "op_state": op_state,
                    "target_model_id": mid,
                    "target_model_name": spec.name if spec else mid,
                    "message": "캐시 확인 및 다운로드 준비 중...",
                    "percent": 2.0,
                    "downloaded_mb": 0.0,
                    "expected_mb": spec.download_size_mb if spec else 1000,
                    "current_step": 1,
                    "steps": steps,
                }

    def append_log(
        self,
        kind: ModelKind | Literal["system"],
        level: Literal["step", "info", "success", "error"],
        text: str,
    ) -> None:
        from datetime import datetime

        ts = datetime.now().strftime("%H:%M:%S")
        entry = {"ts": ts, "kind": kind, "level": level, "text": text}
        with self._lock:
            self._logs.append(entry)
            if len(self._logs) > 200:
                self._logs = self._logs[-200:]
        print(f"[Dasfolio AI][{ts}][{kind.upper()}][{level.upper()}] {text}", flush=True)

    def update_step(
        self,
        kind: ModelKind,
        step_id: Literal["prepare", "download", "load", "ready"],
        status: Literal["pending", "running", "done", "error"],
        detail: str | None = None,
        percent: float | None = None,
        downloaded_mb: float | None = None,
        message: str | None = None,
    ) -> None:
        with self._lock:
            op = self._ops[kind]
            order = [s["id"] for s in op["steps"]]
            target_idx = order.index(step_id) if step_id in order else 0
            for idx, s in enumerate(op["steps"]):
                if idx < target_idx and s["status"] != "error":
                    s["status"] = "done"
                elif idx == target_idx:
                    s["status"] = status
                    if detail is not None:
                        s["detail"] = detail
            op["current_step"] = target_idx + 1
            if percent is not None:
                op["percent"] = round(max(0.0, min(100.0, float(percent))), 1)
            if downloaded_mb is not None:
                op["downloaded_mb"] = round(max(0.0, float(downloaded_mb)), 1)
            if message is not None:
                op["message"] = message

    def set_op_state(
        self,
        kind: ModelKind,
        op_state: Literal["idle", "installing", "updating", "error"],
        target_model_id: str | None = None,
        message: str | None = None,
    ) -> None:
        with self._lock:
            op = self._ops[kind]
            op["op_state"] = op_state
            if target_model_id is not None or op_state == "idle":
                op["target_model_id"] = target_model_id
                if target_model_id:
                    spec = get_model_spec(kind, target_model_id)
                    op["target_model_name"] = spec.name if spec else target_model_id
                    op["expected_mb"] = spec.download_size_mb if spec else op["expected_mb"]
            if message is not None or op_state == "idle":
                op["message"] = message
            if op_state == "idle":
                op["percent"] = 100.0
                for s in op["steps"]:
                    if s["status"] != "error":
                        s["status"] = "done"
            elif op_state == "error":
                # Mark currently running step as error
                marked = False
                for s in op["steps"]:
                    if s["status"] == "running":
                        s["status"] = "error"
                        s["detail"] = message
                        marked = True
                        break
                if not marked and op["steps"]:
                    idx = max(0, min(len(op["steps"]) - 1, op["current_step"] - 1))
                    op["steps"][idx]["status"] = "error"
                    op["steps"][idx]["detail"] = message

    def get_readiness(
        self,
        face_model_id: str,
        scene_model_id: str,
        geo_model_id: str = DEFAULT_GEO_MODEL_ID,
        pet_model_id: str = DEFAULT_PET_MODEL_ID,
    ) -> dict[str, Any]:
        with self._lock:
            face_local = inspect_local_model("face", face_model_id)
            scene_local = inspect_local_model("scene", scene_model_id)
            geo_local = inspect_local_model("geo", geo_model_id)
            pet_local = inspect_local_model("pet", pet_model_id)
            f_op = {**self._ops["face"], "steps": [dict(s) for s in self._ops["face"]["steps"]]}
            s_op = {**self._ops["scene"], "steps": [dict(s) for s in self._ops["scene"]["steps"]]}
            g_op = {**self._ops["geo"], "steps": [dict(s) for s in self._ops["geo"]["steps"]]}
            p_op = {**self._ops["pet"], "steps": [dict(s) for s in self._ops["pet"]["steps"]]}
            logs = [dict(l) for l in self._logs]

        face_busy = f_op["op_state"] in ("installing", "updating")
        scene_busy = s_op["op_state"] in ("installing", "updating")
        geo_busy = g_op["op_state"] in ("installing", "updating")
        pet_busy = p_op["op_state"] in ("installing", "updating")
        face_ready = bool(face_local["downloaded"]) and not face_busy
        scene_ready = bool(scene_local["downloaded"]) and not scene_busy
        geo_ready = bool(geo_local["downloaded"]) and not geo_busy
        pet_ready = bool(pet_local["downloaded"]) and not pet_busy

        return {
            "face": {
                "model_id": face_model_id,
                "installed": bool(face_local["downloaded"]),
                "disk_bytes": int(face_local["disk_bytes"]),
                "op_state": f_op["op_state"],
                "target_model_id": f_op["target_model_id"],
                "target_model_name": f_op["target_model_name"],
                "message": f_op["message"],
                "percent": 100.0 if face_ready and f_op["op_state"] == "idle" else f_op["percent"],
                "downloaded_mb": f_op["downloaded_mb"],
                "expected_mb": f_op["expected_mb"],
                "current_step": f_op["current_step"],
                "steps": f_op["steps"],
                "ready": face_ready,
            },
            "scene": {
                "model_id": scene_model_id,
                "installed": bool(scene_local["downloaded"]),
                "disk_bytes": int(scene_local["disk_bytes"]),
                "op_state": s_op["op_state"],
                "target_model_id": s_op["target_model_id"],
                "target_model_name": s_op["target_model_name"],
                "message": s_op["message"],
                "percent": 100.0 if scene_ready and s_op["op_state"] == "idle" else s_op["percent"],
                "downloaded_mb": s_op["downloaded_mb"],
                "expected_mb": s_op["expected_mb"],
                "current_step": s_op["current_step"],
                "steps": s_op["steps"],
                "ready": scene_ready,
            },
            "geo": {
                "model_id": geo_model_id,
                "installed": bool(geo_local["downloaded"]),
                "disk_bytes": int(geo_local["disk_bytes"]),
                "op_state": g_op["op_state"],
                "target_model_id": g_op["target_model_id"],
                "target_model_name": g_op["target_model_name"],
                "message": g_op["message"],
                "percent": 100.0 if geo_ready and g_op["op_state"] == "idle" else g_op["percent"],
                "downloaded_mb": g_op["downloaded_mb"],
                "expected_mb": g_op["expected_mb"],
                "current_step": g_op["current_step"],
                "steps": g_op["steps"],
                "ready": geo_ready,
            },
            "pet": {
                "model_id": pet_model_id,
                "installed": bool(pet_local["downloaded"]),
                "disk_bytes": int(pet_local["disk_bytes"]),
                "op_state": p_op["op_state"],
                "target_model_id": p_op["target_model_id"],
                "target_model_name": p_op["target_model_name"],
                "message": p_op["message"],
                "percent": 100.0 if pet_ready and p_op["op_state"] == "idle" else p_op["percent"],
                "downloaded_mb": p_op["downloaded_mb"],
                "expected_mb": p_op["expected_mb"],
                "current_step": p_op["current_step"],
                "steps": p_op["steps"],
                "ready": pet_ready,
            },
            "any_ready": face_ready or scene_ready or geo_ready or pet_ready,
            "all_ready": face_ready and scene_ready,
            "any_busy": face_busy or scene_busy or geo_busy or pet_busy,
            "has_error": (
                f_op["op_state"] == "error"
                or s_op["op_state"] == "error"
                or g_op["op_state"] == "error"
                or p_op["op_state"] == "error"
            ),
            "logs": logs,
        }

    def emit(
        self,
        face_model_id: str,
        scene_model_id: str,
        geo_model_id: str = DEFAULT_GEO_MODEL_ID,
        pet_model_id: str = DEFAULT_PET_MODEL_ID,
    ) -> dict[str, Any]:
        payload = self.get_readiness(
            face_model_id,
            scene_model_id,
            geo_model_id,
            pet_model_id,
        )
        if self._emit_cb is not None:
            self._emit_cb(payload)
        return payload
