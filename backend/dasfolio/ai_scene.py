"""Local SigLIP 2 (Apple Silicon MPS) scene embedding, semantic natural-language search, and strict-threshold AI feature tags."""

from __future__ import annotations

import threading
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageOps

from .db import Database


MODEL_ID = "google/siglip2-base-patch16-256"

# Curated bilingual scene/subject/atmosphere vocabulary for strict-threshold auto-tagging.
# Format: (korean_tag_name, prompt_text)
SCENE_VOCABULARY: list[tuple[str, str]] = [
    ("바다·해변", "a photo of an ocean beach coastline sea"),
    ("산·등산", "a photo of a mountain peak ridge hiking landscape"),
    ("숲·자연", "a photo of a dense green forest trees nature trail"),
    ("호수·강", "a photo of a lake river waterfall water reflection"),
    ("하늘·구름", "a photo of a scenic blue sky and dramatic clouds"),
    ("노을·일몰", "a photo of a colorful sunset golden hour sky"),
    ("야경", "a photo of a night cityscape illuminated skyline at night"),
    ("눈·겨울", "a photo of snowy winter scenery snow covered landscape"),
    ("벚꽃·봄", "a photo of pink cherry blossoms spring flowers"),
    ("단풍·가을", "a photo of autumn foliage red and yellow fall leaves"),
    ("꽃·식물", "a close up photo of blooming flowers or botanical plants"),
    ("도시·거리", "a street photography photo of an urban city street"),
    ("건축물", "an architectural photo of a landmark building or bridge"),
    ("전통·한옥", "a photo of traditional Korean hanok palace temple architecture"),
    ("일본풍경", "a photo of a traditional Japanese street shrine or torii gate"),
    ("유럽풍경", "a photo of classic European historic town plaza architecture"),
    ("카페·디저트", "a photo of a cozy cafe coffee cup pastry or dessert"),
    ("음식·요리", "a photo of delicious plated restaurant food meal dish"),
    ("실내", "an interior indoor room photo"),
    ("인물사진", "a portrait photo of a person"),
    ("단체사진", "a group photo of multiple people together"),
    ("어린이·가족", "a candid photo of a child baby or family moment"),
    ("반려견", "a photo of a cute dog puppy"),
    ("반려묘", "a photo of a cute cat kitten"),
    ("동물·야생", "a photo of wildlife birds or animals"),
    ("자동차·탈것", "a photo of a car motorcycle train or bicycle"),
    ("비행기·여행", "a photo of an airplane airport window or travel luggage"),
    ("콘서트·공연", "a photo of a live music concert stage performance crowd"),
    ("스포츠·액티비티", "a photo of sports outdoor exercise or water activity"),
    ("캠핑·아웃도어", "a photo of a camping tent campfire outdoors"),
    ("박물관·전시", "a photo of an art gallery museum exhibition"),
    ("불꽃놀이", "a photo of bright fireworks exploding in the night sky"),
    ("흑백사진", "a black and white monochrome artistic photograph"),
    ("문서·메모", "a photo of a printed document receipt book page or whiteboard"),
    ("스크린샷·화면", "a computer or smartphone digital screen screenshot"),
]


def _select_scene_dtype(device: Any) -> Any:
    """Use bfloat16 on Apple Silicon MPS when verified supported; safely fall back to float32."""
    import torch

    if getattr(device, "type", "") == "mps":
        try:
            a = torch.ones((4, 4), device=device, dtype=torch.bfloat16)
            c = (a @ a).float().cpu()
            if bool(torch.isfinite(c).all()):
                return torch.bfloat16
        except Exception:
            pass
    return torch.float32


def get_scene_runtime_info() -> dict[str, Any]:
    try:
        import torch

        has_mps = bool(torch.backends.mps.is_available())
        device = torch.device("mps" if has_mps else "cpu")
        dtype = _select_scene_dtype(device)
        dtype_name = "bfloat16" if dtype == torch.bfloat16 else "float32"
        return {
            "available": True,
            "model_id": MODEL_ID,
            "device": "mps" if has_mps else "cpu",
            "dtype": dtype_name,
            "accelerator": (
                f"Apple Silicon GPU (MPS · {'BF16' if dtype_name == 'bfloat16' else 'FP32'})"
                if has_mps
                else "CPU (FP32)"
            ),
        }
    except Exception as exc:
        return {
            "available": False,
            "model_id": MODEL_ID,
            "device": "unavailable",
            "dtype": "unavailable",
            "accelerator": "Unavailable",
            "error": str(exc),
        }


class SigLIP2Engine:
    """Lazy-loaded SigLIP 2 engine running on Apple Silicon MPS (auto BF16 with FP32 fallback)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._model: Any = None
        self._loaded_model_id: str | None = None
        self._processor: Any = None
        self._device: Any = None
        self._dtype: Any = None
        self._vocab_embs: np.ndarray | None = None
        self._logit_scale: float = 100.0
        self._logit_bias: float = -10.0

    def _move_inputs(self, inputs: dict[str, Any]) -> dict[str, Any]:
        moved: dict[str, Any] = {}
        for k, v in inputs.items():
            if hasattr(v, "is_floating_point") and v.is_floating_point():
                moved[k] = v.to(device=self._device, dtype=self._dtype)
            else:
                moved[k] = v.to(device=self._device)
        return moved

    def _ensure_loaded(self, model_id: str = MODEL_ID) -> None:
        with self._lock:
            if self._model is not None and self._loaded_model_id == model_id:
                return
            import torch
            from transformers import AutoModel, AutoProcessor

            self._device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
            self._dtype = _select_scene_dtype(self._device)
            self._processor = AutoProcessor.from_pretrained(model_id)
            self._model = AutoModel.from_pretrained(model_id, dtype=self._dtype)
            self._model.to(device=self._device, dtype=self._dtype)
            self._model.eval()
            self._loaded_model_id = model_id

            # Read native SigLIP 2 logit_scale & logit_bias in FP32 for calibrated sigmoid probabilities
            try:
                self._logit_scale = float(self._model.logit_scale.float().exp().item())
                self._logit_bias = float(self._model.logit_bias.float().item())
            except Exception:
                self._logit_scale = 110.0
                self._logit_bias = -12.0

            # Precompute vocabulary text embeddings once
            prompts = [p for _, p in SCENE_VOCABULARY]
            self._vocab_embs = self._encode_texts_unlocked(prompts)

    def _encode_texts_unlocked(self, texts: list[str]) -> np.ndarray:
        import torch

        inputs = self._processor(
            text=texts,
            padding="max_length",
            max_length=64,
            truncation=True,
            return_tensors="pt",
        )
        inputs = self._move_inputs(inputs)
        with torch.no_grad():
            feats = self._model.get_text_features(**inputs)
            if hasattr(feats, "pooler_output"):
                feats = feats.pooler_output
            # Always upcast to FP32 before L2 normalization and NumPy export
            feats = feats.float()
            feats = feats / feats.norm(dim=-1, keepdim=True).clamp(min=1e-8)
        return feats.detach().cpu().numpy().astype(np.float32)

    def encode_query(self, query: str, model_id: str = MODEL_ID) -> np.ndarray:
        self._ensure_loaded(model_id=model_id)
        with self._lock:
            # SigLIP 2 uses a multilingual Gemma tokenizer; lowercase per official SigLIP 2 guidance
            vec = self._encode_texts_unlocked([query.strip().lower()])[0]
        return vec

    def embed_and_classify(
        self,
        image_path: Path,
        confidence_threshold: float = 0.78,
        max_tags: int = 5,
        model_id: str = MODEL_ID,
    ) -> tuple[np.ndarray, list[tuple[str, float]]]:
        """
        Compute L2-normalized SigLIP 2 image embedding and return ONLY high-confidence AI feature tags
        whose calibrated sigmoid probability >= confidence_threshold.
        """
        import torch

        self._ensure_loaded(model_id=model_id)
        with Image.open(image_path) as opened:
            im = ImageOps.exif_transpose(opened).convert("RGB")

        with self._lock:
            inputs = self._processor(images=[im], return_tensors="pt")
            inputs = self._move_inputs(inputs)
            with torch.no_grad():
                feats = self._model.get_image_features(**inputs)
                if hasattr(feats, "pooler_output"):
                    feats = feats.pooler_output
                # Always upcast to FP32 before L2 normalization and NumPy export
                feats = feats.float()
                feats = feats / feats.norm(dim=-1, keepdim=True).clamp(min=1e-8)
            img_vec = feats[0].detach().cpu().numpy().astype(np.float32)

            # Calibrated SigLIP 2 sigmoid scores
            assert self._vocab_embs is not None
            sims = self._vocab_embs @ img_vec
            logits = sims * self._logit_scale + self._logit_bias
            probs = 1.0 / (1.0 + np.exp(-np.clip(logits, -30.0, 30.0)))

        accepted: list[tuple[str, float]] = []
        for idx, prob in enumerate(probs):
            p = float(prob)
            if p >= confidence_threshold:
                accepted.append((SCENE_VOCABULARY[idx][0], round(p, 4)))

        accepted.sort(key=lambda x: x[1], reverse=True)
        return img_vec, accepted[:max_tags]


def semantic_search_db(
    db: Database,
    query: str,
    top_k: int = 80,
    min_score: float = 0.04,
    model_id: str | None = None,
    chunk_size: int = 2048,
    groups: dict[int, list[int]] | None = None,
    allowed_ids: set[int] | None = None,
) -> list[tuple[int, float]]:
    """Run local chunked vectorized cosine similarity search against stored SigLIP 2 embeddings.

    M4: Streams embeddings in fixed-size chunks (2,048 rows) keeping only top_k in a min-heap
    so 100k+ photo semantic search uses ~8 MB peak RAM instead of ~600 MB.
    """
    import heapq

    engine = get_scene_engine()
    active_model_id = model_id or db.get_runtime_settings().scene_model_id
    q_vec = engine.encode_query(query, model_id=active_model_id)
    q_dim = q_vec.shape[0]
    expected_bytes = q_dim * 4

    stack_best: dict[int, tuple[float, int]] = {}
    top_heap: list[tuple[float, int]] = []  # min-heap of (score, media_id)

    with db.read() as conn:
        cur = conn.execute(
            """
            SELECT a.media_id, a.scene_embedding_blob
            FROM ai_media_state a
            JOIN media_items m ON m.id = a.media_id
            WHERE a.scene_embedding_blob IS NOT NULL
              AND m.is_missing = 0 AND m.hidden = 0
            """
        )
        while True:
            rows = cur.fetchmany(chunk_size)
            if not rows:
                break
            ids: list[int] = []
            bufs: list[np.ndarray] = []
            for r in rows:
                blob = r["scene_embedding_blob"]
                if blob and len(blob) == expected_bytes:
                    ids.append(int(r["media_id"]))
                    bufs.append(np.frombuffer(blob, dtype=np.float32))
            if not bufs:
                continue
            mat = np.stack(bufs, axis=0)
            scores = mat @ q_vec
            # Filter quickly inside chunk before pushing to heap
            mask = scores >= min_score
            if not np.any(mask):
                continue
            hit_indices = np.nonzero(mask)[0]
            for idx in hit_indices:
                sc = float(scores[idx])
                mid = ids[int(idx)]
                if allowed_ids is not None and mid not in allowed_ids:
                    continue
                if groups and mid in groups:
                    key = groups[mid][0]
                    if key not in stack_best or sc > stack_best[key][0]:
                        stack_best[key] = (sc, mid)
                    continue
                if len(top_heap) < top_k:
                    heapq.heappush(top_heap, (sc, mid))
                elif sc > top_heap[0][0]:
                    heapq.heapreplace(top_heap, (sc, mid))

    for candidate in stack_best.values():
        if len(top_heap) < top_k:
            heapq.heappush(top_heap, candidate)
        elif candidate[0] > top_heap[0][0]:
            heapq.heapreplace(top_heap, candidate)
    top_heap.sort(key=lambda x: x[0], reverse=True)
    return [(mid, round(sc, 4)) for sc, mid in top_heap]


_SCENE_ENGINE: SigLIP2Engine | None = None


def get_scene_engine() -> SigLIP2Engine:
    global _SCENE_ENGINE
    if _SCENE_ENGINE is None:
        _SCENE_ENGINE = SigLIP2Engine()
    return _SCENE_ENGINE
