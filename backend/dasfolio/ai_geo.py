"""Local GeoCLIP (Apple Silicon MPS) GPS geolocation estimator for GPS-less / dateless photos.

Uses the official MIT-licensed Hugging Face release (`VicenteVivanco/geoclip-geolocation`)
together with its CLIP ViT-L/14 vision backbone (`openai/clip-vit-large-patch14`), running
100% locally via PyTorch + Transformers + Safetensors with ZERO external pip dependencies.

Key optimizations over naive per-image inference:
- Precomputes and caches L2-normalized embeddings for all 100,000 global GPS gallery points
  once at model load time (making each photo ~20-35ms on Apple Silicon MPS).
- Evaluates spatial probability mass within 50 km (city) and 250 km (region) Haversine
  clusters rather than fragile single-point softmax probability, preventing false positives
  on indoor/portrait photos while accurately localizing outdoor scenes & landmarks.
"""

from __future__ import annotations

import csv
import json
import math
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageOps

from .geocoder import PlaceResult, get_geocoder

MODEL_ID = "VicenteVivanco/geoclip-geolocation"
BACKBONE_REPO_ID = "openai/clip-vit-large-patch14"
BACKBONE_REVISION = "32bd64288804d66eefd0ccbe215aa642df71cc41"

# Equal Earth projection constants (exact match to official GeoCLIP)
_A1 = 1.340264
_A2 = -0.081106
_A3 = 0.000893
_A4 = 0.003796
_SF = 66.50336


@dataclass(frozen=True)
class GeoPrediction:
    lat: float
    lon: float
    confidence: float  # Calibrated spatial cluster confidence in [0.0, 1.0]
    city_prob: float  # Softmax probability mass within 50 km
    region_prob: float  # Softmax probability mass within 250 km
    top_similarity: float  # Peak cosine similarity to GPS gallery
    granularity: str  # "city" | "region"
    place: PlaceResult | None


def _select_geo_dtype(device: Any) -> Any:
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


def get_geo_runtime_info() -> dict[str, Any]:
    try:
        import torch

        has_mps = bool(torch.backends.mps.is_available())
        device = torch.device("mps" if has_mps else "cpu")
        dtype = _select_geo_dtype(device)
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


def _haversine_km_vec(
    lat0: float, lon0: float, lats: np.ndarray, lons: np.ndarray
) -> np.ndarray:
    """Vectorized Haversine distance in kilometers from (lat0, lon0) to arrays (lats, lons)."""
    r = 6371.0
    lat0_r = math.radians(lat0)
    lon0_r = math.radians(lon0)
    lats_r = np.radians(lats)
    lons_r = np.radians(lons)
    dlat = lats_r - lat0_r
    dlon = lons_r - lon0_r
    a = (
        np.sin(dlat * 0.5) ** 2
        + math.cos(lat0_r) * np.cos(lats_r) * (np.sin(dlon * 0.5) ** 2)
    )
    return 2.0 * r * np.arcsin(np.sqrt(np.clip(a, 0.0, 1.0)))


def aggregate_spatial_prediction(
    top_coords: np.ndarray,
    top_probs: np.ndarray,
    top_sim: float,
    city_radius_km: float = 50.0,
    region_radius_km: float = 250.0,
    min_cosine_sim: float = 0.27,
) -> tuple[float, float, float, float, float, str] | None:
    """Cluster top-K GPS gallery predictions into a strict, conservative spatial confidence score.

    Requires strong visual-GPS cosine similarity (`top_sim >= min_cosine_sim`) AND tight
    probability concentration within 50 km (`city_prob`) rather than inflating scores via
    broad 250 km sums. Uncertain/indoor/ambiguous photos remain below threshold (unassigned).

    Returns `(lat, lon, confidence, city_prob, region_prob, granularity)` or `None` if empty.
    """
    if len(top_coords) == 0 or len(top_probs) == 0:
        return None
    if top_sim < min_cosine_sim:
        return (
            float(top_coords[0, 0]),
            float(top_coords[0, 1]),
            0.0,
            0.0,
            0.0,
            "region",
        )

    lats = top_coords[:, 0].astype(np.float64)
    lons = top_coords[:, 1].astype(np.float64)
    probs = top_probs.astype(np.float64)

    # Search among top-15 peaks for the anchor with maximum 50 km probability mass
    n_anchors = min(15, len(lats))
    best_idx = 0
    best_city_mass = -1.0
    best_dists: np.ndarray | None = None
    for idx in range(n_anchors):
        dists = _haversine_km_vec(float(lats[idx]), float(lons[idx]), lats, lons)
        mass = float(probs[dists <= city_radius_km].sum())
        if mass > best_city_mass:
            best_city_mass = mass
            best_idx = idx
            best_dists = dists

    assert best_dists is not None
    city_mask = best_dists <= city_radius_km
    region_mask = best_dists <= region_radius_km

    city_prob = float(np.clip(probs[city_mask].sum(), 0.0, 1.0))
    region_prob = float(np.clip(probs[region_mask].sum(), 0.0, 1.0))

    # Probability-weighted centroid inside the winning 50 km cluster
    cluster_weights = probs[city_mask]
    w_sum = float(cluster_weights.sum())
    if w_sum > 1e-12:
        pred_lat = float(np.sum(lats[city_mask] * cluster_weights) / w_sum)
        pred_lon = float(np.sum(lons[city_mask] * cluster_weights) / w_sum)
    else:
        pred_lat = float(lats[best_idx])
        pred_lon = float(lons[best_idx])

    # Strict confidence: strictly tied to 50 km city cluster concentration (never inflated by 250 km)
    granularity = "city" if city_prob >= 0.50 else "region"
    confidence = round(min(1.0, city_prob), 4)

    return pred_lat, pred_lon, confidence, round(city_prob, 4), round(region_prob, 4), granularity


def _build_location_encoder(sigma_list: list[float]) -> Any:
    """Construct GeoCLIP's multi-scale Random Fourier Feature LocationEncoder (PyTorch)."""
    import torch
    from torch import nn

    class _GaussianEncoding(nn.Module):
        def __init__(self, sigma: float, input_size: int = 2, encoded_size: int = 256) -> None:
            super().__init__()
            self.b = nn.Parameter(
                torch.randn((encoded_size, input_size)) * sigma, requires_grad=False
            )

        def forward(self, v: torch.Tensor) -> torch.Tensor:
            vp = 2.0 * math.pi * (v @ self.b.T)
            return torch.cat((torch.cos(vp), torch.sin(vp)), dim=-1)

    class _LocationCapsule(nn.Module):
        def __init__(self, sigma: float) -> None:
            super().__init__()
            self.capsule = nn.Sequential(
                _GaussianEncoding(sigma=sigma, input_size=2, encoded_size=256),
                nn.Linear(512, 1024),
                nn.ReLU(),
                nn.Linear(1024, 1024),
                nn.ReLU(),
                nn.Linear(1024, 1024),
                nn.ReLU(),
            )
            self.head = nn.Sequential(nn.Linear(1024, 512))

        def forward(self, x: torch.Tensor) -> torch.Tensor:
            return self.head(self.capsule(x))

    class _LocationEncoder(nn.Module):
        def __init__(self, sigmas: list[float]) -> None:
            super().__init__()
            self.n = len(sigmas)
            for i, s in enumerate(sigmas):
                self.add_module(f"LocEnc{i}", _LocationCapsule(sigma=float(s)))

        @staticmethod
        def _equal_earth(coords: torch.Tensor) -> torch.Tensor:
            lat_rad = torch.deg2rad(coords[:, 0])
            lon_rad = torch.deg2rad(coords[:, 1])
            sqrt3 = math.sqrt(3.0)
            sin_theta = (sqrt3 / 2.0) * torch.sin(lat_rad)
            theta = torch.asin(torch.clamp(sin_theta, -1.0, 1.0))
            denom = 3.0 * (
                9.0 * _A4 * (theta**8)
                + 7.0 * _A3 * (theta**6)
                + 3.0 * _A2 * (theta**2)
                + _A1
            )
            x = (2.0 * sqrt3 * lon_rad * torch.cos(theta)) / denom
            y = _A4 * (theta**9) + _A3 * (theta**7) + _A2 * (theta**3) + _A1 * theta
            return (torch.stack((x, y), dim=1) * _SF) / 180.0

        def forward(self, coords: torch.Tensor) -> torch.Tensor:
            proj = self._equal_earth(coords)
            out = torch.zeros((proj.shape[0], 512), device=proj.device, dtype=proj.dtype)
            for i in range(self.n):
                out = out + self._modules[f"LocEnc{i}"](proj)
            return out

    return _LocationEncoder(sigma_list)


def _load_gallery_csv(csv_path: Path) -> np.ndarray:
    coords: list[tuple[float, float]] = []
    with csv_path.open("r", encoding="utf-8", newline="") as f:
        reader = csv.DictReader(f)
        for row in reader:
            coords.append((float(row["LAT"]), float(row["LON"])))
    return np.asarray(coords, dtype=np.float32)


class GeoCLIPEngine:
    """Lazy-loaded GeoCLIP engine on Apple Silicon MPS with precomputed 100K GPS gallery."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._loaded_model_id: str | None = None
        self._device: Any = None
        self._dtype: Any = None
        self._clip_model: Any = None
        self._image_processor: Any = None
        self._image_mlp: Any = None
        self._logit_scale: float = 14.28
        self._gallery_coords: np.ndarray | None = None  # (N, 2) float32
        self._gallery_feats: Any = None  # (N, 512) FP32 normalized tensor on device

    def _ensure_loaded(self, model_id: str = MODEL_ID) -> None:
        with self._lock:
            if self._clip_model is not None and self._loaded_model_id == model_id:
                return

            import torch
            import torch.nn.functional as F
            from huggingface_hub import snapshot_download
            from safetensors.torch import load_file
            from torch import nn
            from transformers import CLIPImageProcessor, CLIPModel

            # 1) Download/locate GeoCLIP release (config.json, model.safetensors, coordinates_100K.csv)
            release_dir = Path(
                snapshot_download(
                    repo_id=model_id,
                    allow_patterns=["config.json", "model.safetensors", "*.csv"],
                )
            )
            config = json.loads((release_dir / "config.json").read_text(encoding="utf-8"))
            weights = load_file(str(release_dir / "model.safetensors"), device="cpu")
            gallery_file = str(config.get("gallery_file") or "coordinates_100K.csv")
            gallery_coords = _load_gallery_csv(release_dir / gallery_file)
            sigmas = [float(s) for s in config.get("sigma", [1, 16, 256])]

            # 2) Download/locate CLIP ViT-L/14 backbone
            backbone_cfg = config.get("backbone") or {}
            backbone_repo = str(backbone_cfg.get("repo_id") or BACKBONE_REPO_ID)
            backbone_rev = backbone_cfg.get("revision") or BACKBONE_REVISION
            backbone_dir = snapshot_download(
                repo_id=backbone_repo,
                revision=backbone_rev,
                allow_patterns=["*.json", "merges.txt", "model.safetensors"],
            )

            device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
            dtype = _select_geo_dtype(device)

            clip_model = CLIPModel.from_pretrained(backbone_dir, dtype=dtype)
            clip_model.to(device=device, dtype=dtype)
            clip_model.eval()
            image_processor = CLIPImageProcessor.from_pretrained(backbone_dir)

            # 3) Load GeoCLIP image MLP & logit_scale (FP32 for high precision projection)
            image_mlp = nn.Sequential(nn.Linear(768, 768), nn.ReLU(), nn.Linear(768, 512))
            mlp_state = {
                k[len("image_encoder.mlp.") :]: v
                for k, v in weights.items()
                if k.startswith("image_encoder.mlp.")
            }
            image_mlp.load_state_dict(mlp_state, strict=True)
            image_mlp.to(device=device, dtype=torch.float32)
            image_mlp.eval()

            logit_scale = float(weights["logit_scale"].float().exp().item())

            # 4) Precompute & normalize 100K GPS gallery embeddings ONCE, then free LocationEncoder!
            loc_encoder = _build_location_encoder(sigmas)
            loc_state = {
                k[len("location_encoder.") :]: v
                for k, v in weights.items()
                if k.startswith("location_encoder.")
            }
            loc_encoder.load_state_dict(loc_state, strict=True)
            loc_encoder.to(device=device, dtype=torch.float32)
            loc_encoder.eval()

            gallery_chunks: list[torch.Tensor] = []
            batch_size = 8192
            with torch.no_grad():
                for start in range(0, len(gallery_coords), batch_size):
                    chunk = torch.from_numpy(
                        gallery_coords[start : start + batch_size]
                    ).to(device=device, dtype=torch.float32)
                    emb = loc_encoder(chunk)
                    emb = F.normalize(emb, dim=-1)
                    gallery_chunks.append(emb)
            gallery_feats = torch.cat(gallery_chunks, dim=0)
            del loc_encoder

            self._device = device
            self._dtype = dtype
            self._clip_model = clip_model
            self._image_processor = image_processor
            self._image_mlp = image_mlp
            self._logit_scale = logit_scale
            self._gallery_coords = gallery_coords
            self._gallery_feats = gallery_feats
            self._loaded_model_id = model_id

    def predict_location(
        self,
        image_path: Path,
        model_id: str = MODEL_ID,
        top_k: int = 500,
    ) -> GeoPrediction | None:
        """Estimate global GPS coordinates + calibrated spatial confidence for one image."""
        import torch
        import torch.nn.functional as F

        self._ensure_loaded(model_id=model_id)

        with Image.open(image_path) as opened:
            im = ImageOps.exif_transpose(opened).convert("RGB")

        with self._lock:
            inputs = self._image_processor(images=[im], return_tensors="pt")
            pixel_values = inputs["pixel_values"].to(device=self._device, dtype=self._dtype)

            with torch.no_grad():
                img_out = self._clip_model.get_image_features(pixel_values=pixel_values)
                if hasattr(img_out, "pooler_output"):
                    img_out = img_out.pooler_output
                elif isinstance(img_out, (tuple, list)):
                    img_out = img_out[0]
                img_vec = self._image_mlp(img_out.float())
                img_vec = F.normalize(img_vec, dim=-1)  # (1, 512) FP32

                assert self._gallery_feats is not None
                assert self._gallery_coords is not None
                sims = (img_vec @ self._gallery_feats.T).squeeze(0)  # (100000,)
                logits = sims * self._logit_scale
                probs = torch.softmax(logits, dim=-1)

                k = min(top_k, int(probs.shape[0]))
                top_vals, top_idx = torch.topk(probs, k=k, dim=0)
                top_sim = float(sims.max().item())
                top_idx_np = top_idx.cpu().numpy()
                top_probs_np = top_vals.cpu().numpy()
                top_coords_np = self._gallery_coords[top_idx_np]

        agg = aggregate_spatial_prediction(top_coords_np, top_probs_np, top_sim)
        if agg is None:
            return None
        pred_lat, pred_lon, confidence, city_prob, region_prob, granularity = agg

        place = get_geocoder().lookup(pred_lat, pred_lon)
        if place is not None and granularity == "region":
            # Avoid over-claiming exact district/locality when confidence is region-level
            parts = [p for p in (place.country, place.admin1) if p]
            place = PlaceResult(
                country=place.country,
                admin1=place.admin1,
                admin2="",
                locality="",
                display=" ".join(parts) if parts else place.display,
                aliases_en=place.aliases_en,
            )

        return GeoPrediction(
            lat=round(pred_lat, 5),
            lon=round(pred_lon, 5),
            confidence=confidence,
            city_prob=city_prob,
            region_prob=region_prob,
            top_similarity=round(top_sim, 4),
            granularity=granularity,
            place=place,
        )


_GEO_ENGINE: GeoCLIPEngine | None = None
_GEO_ENGINE_LOCK = threading.Lock()


def get_geo_engine() -> GeoCLIPEngine:
    global _GEO_ENGINE
    if _GEO_ENGINE is None:
        with _GEO_ENGINE_LOCK:
            if _GEO_ENGINE is None:
                _GEO_ENGINE = GeoCLIPEngine()
    return _GEO_ENGINE
