"""Apple Vision (Cat/Dog) detection + DINOv2-with-Registers (Apache 2.0) individual Pet Re-ID engine."""

from __future__ import annotations

import atexit
import hashlib
import json
import logging
import os
import platform
import select
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Sequence

import numpy as np
from PIL import Image, ImageOps

from .ai_models import DEFAULT_PET_MODEL_ID, embedding_space_for_model, expected_embedding_dim
from .config import get_app_support_dir

logger = logging.getLogger(__name__)

VALID_PET_SPECIES: tuple[str, str] = ("cat", "dog")
IMAGENET_MEAN_RGB: tuple[int, int, int] = (124, 116, 104)
VISION_REQUEST_TIMEOUT_SEC = 15.0
VISION_IDLE_CLOSE_SEC = 60.0


@dataclass
class DetectedPetData:
    species: str  # "cat" | "dog"
    bbox_x: float  # display/avatar normalized top-left [0..1] (head if available, else body)
    bbox_y: float
    bbox_w: float
    bbox_h: float
    body_bbox_x: float  # stable animal body normalized top-left [0..1]
    body_bbox_y: float
    body_bbox_w: float
    body_bbox_h: float
    pixel_box: tuple[int, int, int, int]  # crop box in pil_im pixel space
    det_score: float
    blur_score: float
    has_landmarks: bool
    crop_source: str  # "pet_head" | "pet_body"
    quality_pass: bool
    embedding: np.ndarray  # L2-normalized contiguous float32
    embedding_space: str
    embedding_dim: int


def _letterbox_square(crop: Image.Image, fill_rgb: tuple[int, int, int] = IMAGENET_MEAN_RGB) -> Image.Image:
    """Aspect-preserving square letterbox pad so elongated pet crops never lose ears/tails to center-crop."""
    w, h = crop.size
    if w <= 0 or h <= 0:
        return Image.new("RGB", (224, 224), fill_rgb)
    if w == h:
        return crop
    side = max(w, h)
    canvas = Image.new("RGB", (side, side), fill_rgb)
    canvas.paste(crop, ((side - w) // 2, (side - h) // 2))
    return canvas


def _norm_box_to_pixels(
    box: Sequence[float],
    img_w: int,
    img_h: int,
    *,
    pad_ratio: float = 0.0,
) -> tuple[int, int, int, int]:
    bx, by, bw, bh = [float(v) for v in box[:4]]
    px_pad_x = bw * pad_ratio * img_w
    px_pad_y = bh * pad_ratio * img_h
    x1 = max(0, min(img_w - 1, int(round(bx * img_w - px_pad_x))))
    y1 = max(0, min(img_h - 1, int(round(by * img_h - px_pad_y))))
    x2 = max(x1 + 1, min(img_w, int(round((bx + bw) * img_w + px_pad_x))))
    y2 = max(y1 + 1, min(img_h, int(round((by + bh) * img_h + px_pad_y))))
    return (x1, y1, x2, y2)


def _compute_blur_score(crop_rgb: Image.Image) -> float:
    """Compute Laplacian variance blur score on a crop without requiring cv2 to be strictly needed."""
    try:
        import cv2

        gray = cv2.cvtColor(np.asarray(crop_rgb, dtype=np.uint8), cv2.COLOR_RGB2GRAY)
        if gray.size == 0:
            return 0.0
        return float(cv2.Laplacian(gray, cv2.CV_64F).var())
    except Exception:
        gray_np = np.asarray(crop_rgb.convert("L"), dtype=np.float32)
        if gray_np.shape[0] < 3 or gray_np.shape[1] < 3:
            return 0.0
        lap = (
            -4.0 * gray_np[1:-1, 1:-1]
            + gray_np[:-2, 1:-1]
            + gray_np[2:, 1:-1]
            + gray_np[1:-1, :-2]
            + gray_np[1:-1, 2:]
        )
        return float(np.var(lap))


def _has_xcode_clt() -> bool:
    """Verify Xcode Command Line Tools are installed without triggering macOS GUI install prompt."""
    if sys.platform != "darwin":
        return False
    try:
        res = subprocess.run(
            ["/usr/bin/xcode-select", "-p"],
            capture_output=True,
            text=True,
            timeout=3.0,
            check=False,
        )
        return res.returncode == 0 and bool(res.stdout.strip())
    except Exception:
        return False


def _dev_swift_source_path() -> Path | None:
    # backend/dasfolio/ai_pet.py -> repo_root/app/Sources/PetVisionHelper.swift
    try:
        candidate = Path(__file__).resolve().parents[2] / "app" / "Sources" / "PetVisionHelper.swift"
        if candidate.is_file():
            return candidate
    except IndexError:
        pass
    return None


def resolve_pet_vision_binary(*, allow_dev_compile: bool = True) -> Path | None:
    """Resolve the native Apple Vision helper binary (bundled first, CLT-safe dev compile fallback)."""
    if sys.platform != "darwin":
        return None

    env_bin = (os.environ.get("DASFOLIO_PET_VISION_BIN") or "").strip()
    if env_bin:
        p = Path(env_bin).expanduser()
        if p.is_file() and os.access(p, os.X_OK):
            return p

    # Bundled layout: Dasfolio.app/Contents/Resources/backend/dasfolio/ai_pet.py -> Contents/MacOS/DasfolioPetVision
    try:
        bundled = Path(__file__).resolve().parents[3] / "MacOS" / "DasfolioPetVision"
        if bundled.is_file() and os.access(bundled, os.X_OK):
            return bundled
    except IndexError:
        pass

    if not allow_dev_compile:
        return None

    src = _dev_swift_source_path()
    if src is None:
        return None

    try:
        src_hash = hashlib.sha256(src.read_bytes()).hexdigest()[:12]
        out_dir = get_app_support_dir() / "bin"
        out_bin = out_dir / f"DasfolioPetVision-{src_hash}"
        if out_bin.is_file() and os.access(out_bin, os.X_OK):
            return out_bin
        if not _has_xcode_clt():
            return None
        out_dir.mkdir(parents=True, exist_ok=True)
        tmp_bin = out_dir / f".DasfolioPetVision-{src_hash}.{os.getpid()}.tmp"
        arch = platform.machine().lower()
        swift_target = "x86_64-apple-macos13.0" if arch in ("x86_64", "amd64") else "arm64-apple-macos13.0"
        res = subprocess.run(
            [
                "/usr/bin/swiftc",
                "-O",
                "-target",
                swift_target,
                "-framework",
                "Foundation",
                "-framework",
                "CoreGraphics",
                "-framework",
                "CoreML",
                "-framework",
                "ImageIO",
                "-framework",
                "Vision",
                str(src),
                "-o",
                str(tmp_bin),
            ],
            capture_output=True,
            text=True,
            timeout=60.0,
            check=False,
        )
        if res.returncode != 0 or not tmp_bin.is_file():
            logger.warning("Failed to compile PetVisionHelper.swift: %s", res.stderr.strip())
            try:
                tmp_bin.unlink(missing_ok=True)
            except OSError:
                pass
            return None
        os.chmod(tmp_bin, 0o755)
        os.replace(tmp_bin, out_bin)
        return out_bin
    except Exception:
        logger.exception("Error resolving PetVisionHelper binary")
        return None


class PetVisionWorker:
    """Thread-safe persistent NDJSON client wrapping the native Apple Vision Swift helper."""

    def __init__(
        self,
        binary_path: Path | None = None,
        *,
        request_timeout: float = VISION_REQUEST_TIMEOUT_SEC,
        idle_close_sec: float = VISION_IDLE_CLOSE_SEC,
    ) -> None:
        self._explicit_binary = binary_path
        self._request_timeout = max(1.0, float(request_timeout))
        self._idle_close_sec = max(5.0, float(idle_close_sec))
        self._lock = threading.Lock()
        self._proc: subprocess.Popen[bytes] | None = None
        self._stdout_buf = bytearray()
        self._stderr_thread: threading.Thread | None = None
        self._idle_timer: threading.Timer | None = None
        self._idle_gen = 0
        self._req_seq = 0
        self._closed = False

    def _binary(self) -> Path | None:
        if self._explicit_binary is not None:
            return self._explicit_binary if self._explicit_binary.is_file() else None
        return resolve_pet_vision_binary(allow_dev_compile=True)

    def is_available(self) -> bool:
        return self._binary() is not None

    def _drain_stderr(self, pipe: Any) -> None:
        try:
            for raw in pipe:
                text = raw.decode("utf-8", errors="replace").strip() if isinstance(raw, (bytes, bytearray)) else str(raw).strip()
                if text:
                    logger.debug("[DasfolioPetVision] %s", text)
        except Exception:
            pass

    def _cancel_idle_timer_locked(self) -> None:
        self._idle_gen += 1
        if self._idle_timer is not None:
            self._idle_timer.cancel()
            self._idle_timer = None

    def _schedule_idle_close_locked(self) -> None:
        self._cancel_idle_timer_locked()
        if self._proc is None or self._closed:
            return
        gen = self._idle_gen
        timer = threading.Timer(self._idle_close_sec, self._on_idle_timeout, args=(gen,))
        timer.daemon = True
        timer.start()
        self._idle_timer = timer

    def _on_idle_timeout(self, expected_gen: int) -> None:
        with self._lock:
            if expected_gen != self._idle_gen:
                return
            self._kill_proc_locked()

    def _kill_proc_locked(self) -> None:
        self._cancel_idle_timer_locked()
        self._stdout_buf.clear()
        proc = self._proc
        self._proc = None
        if proc is None:
            return
        try:
            if proc.stdin:
                proc.stdin.close()
        except Exception:
            pass
        try:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=1.5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=2.0)
            else:
                proc.wait(timeout=1.0)
        except Exception:
            try:
                proc.kill()
                proc.wait(timeout=1.0)
            except Exception:
                pass
        finally:
            try:
                if proc.stdout:
                    proc.stdout.close()
            except Exception:
                pass
            try:
                if proc.stderr:
                    proc.stderr.close()
            except Exception:
                pass

    def _ensure_started_locked(self) -> subprocess.Popen[bytes]:
        if self._closed:
            raise RuntimeError("Apple Vision 반려동물 감지 워커가 이미 종료되었습니다.")
        if self._proc is not None and self._proc.poll() is None:
            return self._proc
        self._kill_proc_locked()
        bin_path = self._binary()
        if bin_path is None:
            raise RuntimeError("Apple Vision 반려동물 감지 헬퍼를 사용할 수 없는 환경입니다.")
        proc = subprocess.Popen(
            [str(bin_path)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=False,
            bufsize=0,
        )
        self._proc = proc
        self._stdout_buf.clear()
        if proc.stderr is not None:
            t = threading.Thread(
                target=self._drain_stderr,
                args=(proc.stderr,),
                name="dasfolio-pet-vision-stderr",
                daemon=True,
            )
            t.start()
            self._stderr_thread = t
        return proc

    def _readline_with_timeout(self, stdout_pipe: Any, timeout: float, max_bytes: int = 2 * 1024 * 1024) -> str | None:
        """Read one newline-terminated UTF-8 NDJSON line under a strict monotonic deadline."""
        fd = stdout_pipe.fileno()
        deadline = time.monotonic() + timeout
        while True:
            nl_idx = self._stdout_buf.find(b"\n")
            if nl_idx != -1:
                raw_line = bytes(self._stdout_buf[:nl_idx])
                del self._stdout_buf[: nl_idx + 1]
                return raw_line.decode("utf-8", errors="strict")
            if len(self._stdout_buf) > max_bytes:
                self._stdout_buf.clear()
                return None
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return None
            ready, _, _ = select.select([fd], [], [], remaining)
            if not ready:
                return None
            chunk = os.read(fd, 4096)
            if not chunk:
                # EOF before newline -> protocol failure
                return None
            self._stdout_buf.extend(chunk)

    def detect_raw(
        self,
        image_path: Path,
        *,
        species: Sequence[str],
        min_confidence: float = 0.72,
    ) -> dict[str, Any]:
        """Run Vision detection via persistent Swift worker with timeout, kill/reap, and 1 retry."""
        clean_species = [s for s in species if s in VALID_PET_SPECIES]
        if not clean_species:
            return {"ok": True, "oriented_width": None, "oriented_height": None, "detections": []}

        last_err = "unknown_vision_error"
        for attempt in range(2):
            with self._lock:
                self._cancel_idle_timer_locked()
                proc = self._ensure_started_locked()
                assert proc.stdin is not None and proc.stdout is not None
                self._req_seq += 1
                req_id = self._req_seq
                payload = json.dumps(
                    {
                        "id": req_id,
                        "path": str(image_path),
                        "species": clean_species,
                        "min_confidence": float(min_confidence),
                    },
                    ensure_ascii=False,
                )
                try:
                    proc.stdin.write((payload + "\n").encode("utf-8"))
                    proc.stdin.flush()
                    line = self._readline_with_timeout(proc.stdout, self._request_timeout)
                except Exception as exc:
                    last_err = str(exc)
                    self._kill_proc_locked()
                    continue

                if not line:
                    last_err = f"vision_timeout_or_eof (attempt {attempt + 1})"
                    self._kill_proc_locked()
                    continue

                try:
                    resp = json.loads(line)
                except Exception as exc:
                    last_err = f"invalid_vision_json: {exc}"
                    self._kill_proc_locked()
                    continue

                if int(resp.get("id", -1)) != req_id:
                    last_err = "vision_response_id_mismatch"
                    self._kill_proc_locked()
                    continue

                self._schedule_idle_close_locked()
                return resp

        raise RuntimeError(f"Apple Vision helper failed: {last_err}")

    def close(self) -> None:
        with self._lock:
            self._closed = True
            self._kill_proc_locked()


def _select_pet_dtype(device: Any) -> Any:
    import torch

    if getattr(device, "type", "") == "mps":
        try:
            a = torch.ones((4, 4), device=device, dtype=torch.float16)
            c = (a @ a).float().cpu()
            if bool(torch.isfinite(c).all()):
                return torch.float16
        except Exception:
            pass
    return torch.float32


class PetEmbeddingEngine:
    """Lazy-loaded DINOv2-with-Registers (Apache 2.0) pet individual Re-ID embedding engine."""

    def __init__(self, vision_worker: PetVisionWorker | None = None) -> None:
        self._lock = threading.Lock()
        self._vision = vision_worker
        self._model: Any = None
        self._processor: Any = None
        self._device: Any = None
        self._dtype: Any = None
        self._loaded_model_id: str | None = None
        self._num_register_tokens: int = 0
        self._expected_dim: int = 768

    def _get_vision(self) -> PetVisionWorker:
        return self._vision if self._vision is not None else get_pet_vision_worker()

    def unload(self) -> None:
        with self._lock:
            self._model = None
            self._processor = None
            self._loaded_model_id = None
            try:
                import torch

                if torch.backends.mps.is_available():
                    torch.mps.empty_cache()
            except Exception:
                pass

    def _ensure_loaded_locked(self, model_id: str = DEFAULT_PET_MODEL_ID, *, force_cpu: bool = False) -> None:
        if (
            self._model is not None
            and self._loaded_model_id == model_id
            and (not force_cpu or getattr(self._device, "type", "") == "cpu")
        ):
            return
        import torch
        from transformers import AutoImageProcessor, AutoModel

        expected_dim = expected_embedding_dim("pet", model_id)
        if self._model is not None:
            self._model = None
            if torch.backends.mps.is_available():
                try:
                    torch.mps.empty_cache()
                except Exception:
                    pass

        processor = AutoImageProcessor.from_pretrained(model_id)
        use_mps = (not force_cpu) and bool(torch.backends.mps.is_available())
        device = torch.device("mps" if use_mps else "cpu")
        dtype = _select_pet_dtype(device) if use_mps else torch.float32
        try:
            model = AutoModel.from_pretrained(model_id, dtype=dtype)
            model.to(device=device, dtype=dtype)
            model.eval()
        except Exception:
            if not use_mps:
                raise
            logger.warning("MPS pet model placement failed; falling back to CPU FP32", exc_info=True)
            if torch.backends.mps.is_available():
                try:
                    torch.mps.empty_cache()
                except Exception:
                    pass
            device = torch.device("cpu")
            dtype = torch.float32
            model = AutoModel.from_pretrained(model_id, dtype=torch.float32)
            model.to(device=device, dtype=torch.float32)
            model.eval()

        hidden_size = int(getattr(model.config, "hidden_size", 0) or 0)
        if hidden_size != expected_dim:
            raise RuntimeError(
                f"Pet model {model_id} hidden_size mismatch: got {hidden_size}, expected {expected_dim}"
            )
        num_reg = int(getattr(model.config, "num_register_tokens", 0) or 0)
        if num_reg < 0:
            raise RuntimeError(f"Invalid num_register_tokens={num_reg} for {model_id}")

        self._processor = processor
        self._model = model
        self._device = device
        self._dtype = dtype
        self._loaded_model_id = model_id
        self._num_register_tokens = num_reg
        self._expected_dim = expected_dim

    def _ensure_loaded(self, model_id: str = DEFAULT_PET_MODEL_ID) -> None:
        with self._lock:
            self._ensure_loaded_locked(model_id=model_id)

    def _embed_crops_locked(self, crops: list[Image.Image], model_id: str) -> np.ndarray:
        """Compute L2-normalized FP32 CLS+mean-patch embeddings for a batch of PIL crops."""
        import torch

        self._ensure_loaded_locked(model_id=model_id)
        assert self._processor is not None and self._model is not None

        squared = [_letterbox_square(c.convert("RGB")) for c in crops]
        inputs = self._processor(
            images=squared,
            do_resize=True,
            size={"height": 224, "width": 224},
            do_center_crop=False,
            return_tensors="pt",
        )

        def _forward_and_validate(dev: Any, dt: Any) -> np.ndarray:
            moved = {
                k: (v.to(device=dev, dtype=dt) if hasattr(v, "is_floating_point") and v.is_floating_point() else v.to(device=dev))
                for k, v in inputs.items()
            }
            with torch.inference_mode():
                out = self._model(**moved)
            hidden = out.last_hidden_state.float()
            n_reg = self._num_register_tokens
            if hidden.ndim != 3 or hidden.shape[1] <= 1 + n_reg or hidden.shape[2] != self._expected_dim:
                raise RuntimeError(f"Unexpected DINOv2 output shape: {tuple(hidden.shape)}")
            cls_tok = hidden[:, 0, :]
            patch_mean = hidden[:, 1 + n_reg :, :].mean(dim=1)
            cls_norm = cls_tok / cls_tok.norm(dim=-1, keepdim=True).clamp(min=1e-8)
            patch_norm = patch_mean / patch_mean.norm(dim=-1, keepdim=True).clamp(min=1e-8)
            fused = 0.5 * cls_norm + 0.5 * patch_norm
            vecs = np.ascontiguousarray(fused.detach().cpu().numpy(), dtype=np.float32)
            if not bool(np.all(np.isfinite(vecs))):
                raise RuntimeError("Non-finite DINOv2 pet embedding generated")
            norms = np.linalg.norm(vecs, axis=1, keepdims=True)
            if bool(np.any(norms <= 1e-6)):
                raise RuntimeError("Zero-norm DINOv2 pet embedding generated")
            return np.ascontiguousarray(vecs / norms, dtype=np.float32)

        try:
            return _forward_and_validate(self._device, self._dtype)
        except Exception:
            if getattr(self._device, "type", "") != "mps":
                raise
            logger.warning("MPS pet embedding/validation failed; reloading cleanly on CPU FP32", exc_info=True)
            self._ensure_loaded_locked(model_id=model_id, force_cpu=True)
            return _forward_and_validate(self._device, self._dtype)

    def embed_crops(self, crops: list[Image.Image], model_id: str = DEFAULT_PET_MODEL_ID) -> np.ndarray:
        if not crops:
            dim = expected_embedding_dim("pet", model_id)
            return np.zeros((0, dim), dtype=np.float32)
        with self._lock:
            return self._embed_crops_locked(crops, model_id=model_id)

    def detect_and_embed(
        self,
        image_path: Path,
        *,
        species: Sequence[str],
        min_det_confidence: float = 0.72,
        min_box_ratio: float = 0.08,
        model_id: str = DEFAULT_PET_MODEL_ID,
        is_thumbnail: bool = False,
    ) -> tuple[list[DetectedPetData], Image.Image | None]:
        """Run Vision cat/dog detection, filter background strays, and extract DINOv2 Re-ID embeddings."""
        resp = self._get_vision().detect_raw(
            image_path,
            species=species,
            min_confidence=min_det_confidence,
        )
        if not resp.get("ok"):
            raise RuntimeError(f"Vision detection failed: {resp.get('error') or 'unknown'}")

        raw_dets = resp.get("detections") or []
        if not raw_dets:
            return [], None

        min_area = float(min_box_ratio) * float(min_box_ratio) * 0.6
        filtered: list[dict[str, Any]] = []
        for d in raw_dets:
            sp = str(d.get("species") or "").lower()
            if sp not in VALID_PET_SPECIES or sp not in species:
                continue
            conf = float(d.get("confidence") or 0.0)
            if conf < min_det_confidence:
                continue
            body = d.get("body_bbox")
            if not isinstance(body, (list, tuple)) or len(body) < 4:
                continue
            bw, bh = float(body[2]), float(body[3])
            if max(bw, bh) < min_box_ratio or (bw * bh) < min_area:
                continue
            filtered.append(d)

        if not filtered:
            return [], None

        with Image.open(image_path) as opened:
            pil_im = ImageOps.exif_transpose(opened).convert("RGB")
        if max(pil_im.size) > 1600:
            pil_im.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
        img_w, img_h = pil_im.size

        # Prepare all crops for a single batched DINOv2 forward pass
        crop_images: list[Image.Image] = []
        meta_entries: list[dict[str, Any]] = []
        min_px_gate = 24 if is_thumbnail else 40

        for d in filtered:
            body = [float(v) for v in d["body_bbox"][:4]]
            head = d.get("head_bbox")
            has_head = (
                bool(d.get("has_face_landmarks"))
                and isinstance(head, (list, tuple))
                and len(head) >= 4
                and float(head[2]) > 0.005
                and float(head[3]) > 0.005
            )
            body_px = _norm_box_to_pixels(body, img_w, img_h, pad_ratio=0.05)
            body_crop = pil_im.crop(body_px)

            if has_head:
                head_vals = [float(v) for v in head[:4]]
                head_px = _norm_box_to_pixels(head_vals, img_w, img_h, pad_ratio=0.08)
                head_crop = pil_im.crop(head_px)
                head_idx = len(crop_images)
                crop_images.append(head_crop)
                body_idx = len(crop_images)
                crop_images.append(body_crop)
                display_box = head_vals
                display_px = head_px
                blur = _compute_blur_score(head_crop)
                crop_source = "pet_head"
            else:
                head_idx = None
                body_idx = len(crop_images)
                crop_images.append(body_crop)
                display_box = body
                display_px = body_px
                blur = _compute_blur_score(body_crop)
                crop_source = "pet_body"

            cw = display_px[2] - display_px[0]
            ch = display_px[3] - display_px[1]
            conf = float(d["confidence"])
            quality_pass = (
                conf >= min_det_confidence
                and min(cw, ch) >= min_px_gate
                and blur >= 12.0
                and has_head
            )
            meta_entries.append(
                {
                    "species": str(d["species"]).lower(),
                    "display_box": display_box,
                    "body_box": body,
                    "display_px": display_px,
                    "det_score": round(conf, 4),
                    "blur_score": round(blur, 2),
                    "has_landmarks": has_head,
                    "crop_source": crop_source,
                    "quality_pass": quality_pass,
                    "head_idx": head_idx,
                    "body_idx": body_idx,
                }
            )

        all_vecs = self.embed_crops(crop_images, model_id=model_id)
        emb_space = embedding_space_for_model("pet", model_id)
        emb_dim = int(all_vecs.shape[1])

        results: list[DetectedPetData] = []
        for entry in meta_entries:
            if entry["head_idx"] is not None:
                v_head = all_vecs[entry["head_idx"]]
                v_body = all_vecs[entry["body_idx"]]
                fused = 0.72 * v_head + 0.28 * v_body
                nrm = float(np.linalg.norm(fused))
                vec = np.ascontiguousarray(fused / max(nrm, 1e-8), dtype=np.float32)
            else:
                vec = np.ascontiguousarray(all_vecs[entry["body_idx"]], dtype=np.float32)

            dx, dy, dw, dh = entry["display_box"]
            bx, by, bw, bh = entry["body_box"]
            results.append(
                DetectedPetData(
                    species=entry["species"],
                    bbox_x=round(dx, 5),
                    bbox_y=round(dy, 5),
                    bbox_w=round(dw, 5),
                    bbox_h=round(dh, 5),
                    body_bbox_x=round(bx, 5),
                    body_bbox_y=round(by, 5),
                    body_bbox_w=round(bw, 5),
                    body_bbox_h=round(bh, 5),
                    pixel_box=entry["display_px"],
                    det_score=entry["det_score"],
                    blur_score=entry["blur_score"],
                    has_landmarks=entry["has_landmarks"],
                    crop_source=entry["crop_source"],
                    quality_pass=entry["quality_pass"],
                    embedding=vec,
                    embedding_space=emb_space,
                    embedding_dim=emb_dim,
                )
            )

        return results, pil_im


def get_pet_runtime_info() -> dict[str, Any]:
    env_bin = (os.environ.get("DASFOLIO_PET_VISION_BIN") or "").strip()
    vision_bin = resolve_pet_vision_binary(allow_dev_compile=False)
    can_dev_compile = (
        vision_bin is None
        and sys.platform == "darwin"
        and _dev_swift_source_path() is not None
        and _has_xcode_clt()
    )
    vision_available = vision_bin is not None or can_dev_compile
    if vision_bin is not None:
        vision_source = "override" if (env_bin and str(vision_bin) == str(Path(env_bin).expanduser())) else "bundled"
    elif can_dev_compile:
        vision_source = "development"
    else:
        vision_source = "unavailable"
    try:
        import torch

        has_mps = bool(torch.backends.mps.is_available())
        device = "mps" if has_mps else "cpu"
        accel = (
            "Apple Vision (ANE) + MPS"
            if vision_available and has_mps
            else ("Apple Vision (ANE) + CPU" if vision_available else "Vision Unavailable (macOS only)")
        )
        return {
            "available": vision_available,
            "vision_available": vision_available,
            "vision_binary_source": vision_source,
            "device": device,
            "accelerator": accel,
        }
    except Exception as exc:
        return {
            "available": False,
            "vision_available": vision_available,
            "vision_binary_source": vision_source,
            "device": "unavailable",
            "accelerator": "Unavailable",
            "error": str(exc),
        }


_PET_VISION_WORKER: PetVisionWorker | None = None
_PET_VISION_LOCK = threading.Lock()
_PET_EMBEDDING_ENGINE: PetEmbeddingEngine | None = None
_PET_EMBEDDING_LOCK = threading.Lock()


def get_pet_vision_worker() -> PetVisionWorker:
    global _PET_VISION_WORKER
    if _PET_VISION_WORKER is None:
        with _PET_VISION_LOCK:
            if _PET_VISION_WORKER is None:
                _PET_VISION_WORKER = PetVisionWorker()
    return _PET_VISION_WORKER


def close_pet_vision_worker() -> None:
    global _PET_VISION_WORKER
    with _PET_VISION_LOCK:
        worker = _PET_VISION_WORKER
    if worker is not None:
        worker.close()


def get_pet_embedding_engine() -> PetEmbeddingEngine:
    global _PET_EMBEDDING_ENGINE
    if _PET_EMBEDDING_ENGINE is None:
        with _PET_EMBEDDING_LOCK:
            if _PET_EMBEDDING_ENGINE is None:
                _PET_EMBEDDING_ENGINE = PetEmbeddingEngine()
    return _PET_EMBEDDING_ENGINE


atexit.register(close_pet_vision_worker)
