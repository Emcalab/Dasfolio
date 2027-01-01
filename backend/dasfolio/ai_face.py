"""Apple Silicon CoreML-accelerated Face Detection, Quality Gating, Clustering, and High-Precision Face Re-ID."""

from __future__ import annotations

import os
import threading
import time
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import numpy as np
from PIL import Image, ImageOps

from .ai_models import embedding_space_for_model, expected_embedding_dim
from .db import Database, utcnow_iso
from .face_directory import CANDIDATE_LIMIT, MOBILE_VISIBLE

ALL_ENTITY_TYPES: tuple[str, ...] = ("person", "cat", "dog")
PET_ENTITY_TYPES: tuple[str, ...] = ("cat", "dog")


@dataclass(frozen=True)
class EntityMatchPolicy:
    entity_type: str
    auto_confirm_enabled: bool
    auto_threshold: float
    review_threshold: float
    margin_threshold: float
    low_quality_buffer: float
    verified_proto_floor: float
    strong_margin_floor: float
    single_identity_auto_floor: float
    allow_group_mode: bool
    outlier_centroid_max: float
    outlier_nearest_max: float
    outlier_suggest_min: float
    proposal_sim_threshold: float


def get_entity_match_policy(
    entity_type: str,
    *,
    auto_threshold: float | None = None,
    review_threshold: float | None = None,
    margin_threshold: float | None = None,
    auto_confirm_enabled: bool | None = None,
) -> EntityMatchPolicy:
    et = (entity_type or "person").strip().lower()
    if et == "person":
        a = 0.65 if auto_threshold is None else float(auto_threshold)
        r = 0.45 if review_threshold is None else float(review_threshold)
        m = 0.08 if margin_threshold is None else float(margin_threshold)
        return EntityMatchPolicy(
            entity_type="person",
            auto_confirm_enabled=True if auto_confirm_enabled is None else bool(auto_confirm_enabled),
            auto_threshold=a,
            review_threshold=min(r, max(0.35, a - 0.08)),
            margin_threshold=m,
            low_quality_buffer=0.07,
            verified_proto_floor=0.70,
            strong_margin_floor=max(m + 0.07, 0.15),
            single_identity_auto_floor=a,
            allow_group_mode=True,
            outlier_centroid_max=0.30,
            outlier_nearest_max=0.35,
            outlier_suggest_min=0.35,
            proposal_sim_threshold=0.56,
        )
    a = 0.84 if auto_threshold is None else float(auto_threshold)
    r = 0.66 if review_threshold is None else float(review_threshold)
    m = 0.08 if margin_threshold is None else float(margin_threshold)
    return EntityMatchPolicy(
        entity_type=et,
        auto_confirm_enabled=False if auto_confirm_enabled is None else bool(auto_confirm_enabled),
        auto_threshold=a,
        review_threshold=min(r, max(0.50, a - 0.06)),
        margin_threshold=m,
        low_quality_buffer=0.05,
        verified_proto_floor=max(a, 0.84),
        strong_margin_floor=max(m + 0.06, 0.14),
        single_identity_auto_floor=max(a, 0.86),
        allow_group_mode=False,
        outlier_centroid_max=0.48,
        outlier_nearest_max=0.54,
        outlier_suggest_min=0.58,
        proposal_sim_threshold=0.74,
    )


def _decode_valid_embedding(blob: bytes | None, *, expected_dim: int | None = None) -> np.ndarray | None:
    if not blob or len(blob) == 0 or len(blob) % 4 != 0:
        return None
    if expected_dim is not None and len(blob) != expected_dim * 4:
        return None
    try:
        vec = np.frombuffer(blob, dtype=np.float32).copy()
    except Exception:
        return None
    if vec.ndim != 1 or vec.size == 0 or not bool(np.all(np.isfinite(vec))):
        return None
    if expected_dim is not None and vec.size != expected_dim:
        return None
    norm = float(np.linalg.norm(vec))
    if not (np.isfinite(norm) and norm > 1e-8):
        return None
    return np.ascontiguousarray(vec / norm, dtype=np.float32)


def _active_space_for_entity(entity_type: str, settings: Any) -> tuple[str, int]:
    if entity_type == "person":
        mid = settings.face_model_id
        return embedding_space_for_model("face", mid), expected_embedding_dim("face", mid)
    mid = settings.pet_model_id
    return embedding_space_for_model("pet", mid), expected_embedding_dim("pet", mid)


@dataclass
class DetectedFaceData:
    bbox_x: float  # normalized 0..1 relative to image width
    bbox_y: float  # normalized 0..1 relative to image height
    bbox_w: float
    bbox_h: float
    pixel_box: tuple[int, int, int, int]
    det_score: float
    blur_score: float
    pose_yaw: float
    quality_pass: bool
    embedding: np.ndarray  # L2-normalized float32 (512,)


def embedding_to_blob(vec: np.ndarray) -> bytes:
    arr = np.asarray(vec, dtype=np.float32)
    norm = float(np.linalg.norm(arr))
    if norm > 1e-8:
        arr = arr / norm
    return arr.tobytes()


def blob_to_embedding(blob: bytes) -> np.ndarray:
    return np.frombuffer(blob, dtype=np.float32).copy()


def get_face_runtime_info() -> dict[str, Any]:
    try:
        import onnxruntime as ort

        providers = ort.get_available_providers()
        has_coreml = "CoreMLExecutionProvider" in providers
        return {
            "available": True,
            "providers": providers,
            "accelerator": "Apple Neural Engine / CoreML" if has_coreml else "CPU",
            "coreml_enabled": has_coreml,
        }
    except Exception as exc:
        return {
            "available": False,
            "providers": [],
            "accelerator": "Unavailable",
            "coreml_enabled": False,
            "error": str(exc),
        }


class FaceEngine:
    """Lazy-loaded InsightFace (buffalo_l) engine running on ONNX Runtime CoreML EP."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._app: Any = None
        self._loaded_model_id: str | None = None
        self._loaded_providers: list[str] = []

    def _ensure_loaded_locked(self, model_id: str = "buffalo_l") -> Any:
        if self._app is not None and self._loaded_model_id == model_id:
            return self._app
        import onnxruntime as ort
        from insightface.app import FaceAnalysis
        from .ai_models import normalize_insightface_model_dir

        normalize_insightface_model_dir(model_id)
        available = ort.get_available_providers()
        providers = (
            ["CoreMLExecutionProvider", "CPUExecutionProvider"]
            if "CoreMLExecutionProvider" in available
            else ["CPUExecutionProvider"]
        )
        self._loaded_providers = providers
        try:
            app = FaceAnalysis(name=model_id, providers=providers)
        except AssertionError:
            # InsightFace's antelopev2.zip extracts into `<model_id>/<model_id>/*.onnx` on first download;
            # flatten automatically and retry cleanly!
            if normalize_insightface_model_dir(model_id):
                app = FaceAnalysis(name=model_id, providers=providers)
            else:
                raise
        app.prepare(ctx_id=0, det_size=(640, 640))
        self._app = app
        self._loaded_model_id = model_id
        return self._app

    def _ensure_loaded(self, model_id: str = "buffalo_l") -> Any:
        with self._lock:
            return self._ensure_loaded_locked(model_id=model_id)

    def detect_faces(
        self, image_path: Path, model_id: str = "buffalo_l"
    ) -> tuple[list[DetectedFaceData], Image.Image]:
        """Detect faces, evaluate quality (size/blur/yaw), and extract 512-dim ArcFace embeddings."""
        import cv2

        with Image.open(image_path) as opened:
            pil_im = ImageOps.exif_transpose(opened).convert("RGB")
        # Resize very large images to max 1600px for fast, accurate detection
        if max(pil_im.size) > 1600:
            pil_im.thumbnail((1600, 1600), Image.Resampling.LANCZOS)

        img_w, img_h = pil_im.size
        rgb_np = np.asarray(pil_im, dtype=np.uint8)
        bgr_np = cv2.cvtColor(rgb_np, cv2.COLOR_RGB2BGR)

        with self._lock:
            app = self._ensure_loaded_locked(model_id=model_id)
            raw_faces = app.get(bgr_np)
        results: list[DetectedFaceData] = []

        for f in raw_faces:
            emb = getattr(f, "normed_embedding", None)
            if emb is None:
                raw_emb = getattr(f, "embedding", None)
                if raw_emb is None:
                    continue
                emb = np.asarray(raw_emb, dtype=np.float32)
                n = float(np.linalg.norm(emb))
                if n > 1e-8:
                    emb = emb / n
            else:
                emb = np.asarray(emb, dtype=np.float32)

            x1, y1, x2, y2 = [int(round(v)) for v in f.bbox[:4]]
            x1 = max(0, min(img_w - 1, x1))
            y1 = max(0, min(img_h - 1, y1))
            x2 = max(x1 + 1, min(img_w, x2))
            y2 = max(y1 + 1, min(img_h, y2))
            bw = x2 - x1
            bh = y2 - y1

            det_score = float(getattr(f, "det_score", 0.0))

            # Blur metric via Laplacian variance on face region
            crop_gray = cv2.cvtColor(bgr_np[y1:y2, x1:x2], cv2.COLOR_BGR2GRAY)
            blur_score = float(cv2.Laplacian(crop_gray, cv2.CV_64F).var()) if crop_gray.size > 0 else 0.0

            # Yaw approximation from 5-point landmarks (left eye, right eye, nose)
            pose_yaw = 0.0
            kps = getattr(f, "kps", None)
            if kps is not None and len(kps) >= 3:
                le_x, re_x, nose_x = float(kps[0][0]), float(kps[1][0]), float(kps[2][0])
                eye_span = max(1.0, abs(re_x - le_x))
                eye_mid = 0.5 * (le_x + re_x)
                pose_yaw = float((nose_x - eye_mid) / (0.5 * eye_span))

            quality_pass = (
                det_score >= 0.65
                and min(bw, bh) >= 32
                and blur_score >= 16.0
                and abs(pose_yaw) <= 0.68
            )

            results.append(
                DetectedFaceData(
                    bbox_x=round(x1 / max(1, img_w), 5),
                    bbox_y=round(y1 / max(1, img_h), 5),
                    bbox_w=round(bw / max(1, img_w), 5),
                    bbox_h=round(bh / max(1, img_h), 5),
                    pixel_box=(x1, y1, x2, y2),
                    det_score=round(det_score, 4),
                    blur_score=round(blur_score, 2),
                    pose_yaw=round(pose_yaw, 4),
                    quality_pass=quality_pass,
                    embedding=emb,
                )
            )

        return results, pil_im


def save_face_crop(
    pil_im: Image.Image, pixel_box: tuple[int, int, int, int], dest_path: Path, size: int = 160
) -> None:
    """Save a padded square WebP portrait crop for crisp People & Proposal UI."""
    x1, y1, x2, y2 = pixel_box
    img_w, img_h = pil_im.size
    bw = x2 - x1
    bh = y2 - y1
    side = int(max(bw, bh) * 1.45)
    cx = (x1 + x2) // 2
    cy = (y1 + y2) // 2
    nx1 = max(0, cx - side // 2)
    ny1 = max(0, cy - side // 2)
    nx2 = min(img_w, nx1 + side)
    ny2 = min(img_h, ny1 + side)
    crop = pil_im.crop((nx1, ny1, nx2, ny2))
    crop = ImageOps.fit(crop, (size, size), method=Image.Resampling.LANCZOS)
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest_path.with_name(f"{dest_path.stem}.tmp.webp")
    crop.save(tmp, format="WEBP", quality=85)
    os.replace(tmp, dest_path)


def normalize_person_name(name: str | None) -> str:
    """Normalize person names with Unicode NFC and trim whitespace to avoid macOS NFD/NFC duplicates."""
    return unicodedata.normalize("NFC", (name or "")).strip()


def find_existing_person_id(
    conn: Any,
    name: str,
    *,
    entity_type: str | None = None,
) -> int | None:
    """Case- and NFC-insensitive lookup for an existing visible person/pet by name."""
    target = normalize_person_name(name).casefold()
    if not target:
        return None
    if entity_type is not None:
        rows = conn.execute(
            "SELECT id, name FROM people WHERE hidden = 0 AND COALESCE(entity_type, 'person') = ? ORDER BY id ASC",
            (entity_type,),
        ).fetchall()
    else:
        rows = conn.execute("SELECT id, name FROM people WHERE hidden = 0 ORDER BY id ASC").fetchall()
    for row in rows:
        if normalize_person_name(row["name"]).casefold() == target:
            return int(row["id"])
    return None


def entity_type_label_ko(entity_type: str | None) -> str:
    et = (entity_type or "person").strip().lower()
    if et == "cat":
        return "고양이"
    if et == "dog":
        return "강아지"
    return "사람"


def cross_species_name_conflict_detail(existing_name: str, existing_entity_type: str | None) -> str:
    et = (existing_entity_type or "person").strip().lower()
    if et == "cat":
        ex_with_particle = "고양이로"
    elif et == "dog":
        ex_with_particle = "강아지로"
    else:
        ex_with_particle = "사람으로"
    return (
        f"'{existing_name}' 이름은 이미 {ex_with_particle} 등록되어 있습니다. "
        f"다른 이름을 입력하거나, 등록된 인물 탭에서 기존 '{existing_name}' 항목의 이름을 변경·삭제한 뒤 다시 지정해 주세요."
    )


def find_existing_person_any_species(conn: Any, name: str) -> tuple[int, str, str] | None:
    """Return (id, name, entity_type) if any visible person/pet already uses this normalized name."""
    target = normalize_person_name(name).casefold()
    if not target:
        return None
    for row in conn.execute(
        "SELECT id, name, COALESCE(entity_type, 'person') AS entity_type FROM people WHERE hidden = 0 ORDER BY id ASC"
    ).fetchall():
        if normalize_person_name(row["name"]).casefold() == target:
            return int(row["id"]), str(row["name"]), str(row["entity_type"] or "person")
    return None


def deduplicate_same_name_people(db: Database) -> int:
    """Merge duplicate visible people/pets that share the same entity_type and normalized name."""
    with db.read() as conn:
        rows = [
            dict(r)
            for r in conn.execute(
                """
                SELECT p.id, p.name, COALESCE(p.entity_type, 'person') AS entity_type, p.cover_face_id,
                       (SELECT COUNT(*) FROM face_detections f WHERE f.person_id = p.id) AS face_cnt
                FROM people p
                WHERE p.hidden = 0
                ORDER BY face_cnt DESC, p.id ASC
                """
            ).fetchall()
        ]

    groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for r in rows:
        key = normalize_person_name(r["name"]).casefold()
        if not key:
            continue
        etype = str(r.get("entity_type") or "person")
        groups.setdefault((etype, key), []).append(r)

    merged_count = 0
    affected_media_ids: set[int] = set()
    now = utcnow_iso()

    with db.write() as conn:
        for grp in groups.values():
            if len(grp) < 2:
                continue
            # A user may have renamed a candidate since the read snapshot.
            if any(
                not conn.execute(
                    "SELECT 1 FROM people WHERE id=? AND name=? AND COALESCE(entity_type,'person')=? AND hidden=0",
                    (r["id"], r["name"], r["entity_type"]),
                ).fetchone()
                for r in grp
            ):
                continue
            primary = grp[0]
            primary_id = int(primary["id"])
            primary_name = normalize_person_name(primary["name"])
            if primary["name"] != primary_name:
                conn.execute(
                    "UPDATE people SET name = ?, name_norm = ?, updated_at = ? WHERE id = ?",
                    (primary_name, primary_name.casefold(), now, primary_id),
                )

            cover_face_id = primary["cover_face_id"]
            for dup in grp[1:]:
                dup_id = int(dup["id"])
                if not cover_face_id and dup["cover_face_id"]:
                    cover_face_id = dup["cover_face_id"]
                    conn.execute(
                        "UPDATE people SET cover_face_id = ?, updated_at = ? WHERE id = ?",
                        (cover_face_id, now, primary_id),
                    )
                for mr in conn.execute(
                    "SELECT DISTINCT media_id FROM face_detections WHERE person_id = ?",
                    (dup_id,),
                ).fetchall():
                    affected_media_ids.add(int(mr["media_id"]))

                conn.execute(
                    "UPDATE face_detections SET person_id = ? WHERE person_id = ?",
                    (primary_id, dup_id),
                )
                conn.execute(
                    """
                    INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, outlier_dismissed, created_at)
                    SELECT ?, face_id, 0, added_by, COALESCE(outlier_dismissed, 0), created_at FROM face_prototypes WHERE person_id = ?
                    ON CONFLICT(person_id, face_id) DO UPDATE SET
                        outlier_dismissed = MAX(outlier_dismissed, excluded.outlier_dismissed)
                    """,
                    (primary_id, dup_id),
                )
                conn.execute("DELETE FROM people WHERE id = ?", (dup_id,))
                merged_count += 1

        for mid in affected_media_ids:
            conn.execute("DELETE FROM media_tags WHERE media_id = ? AND source = 'person'", (mid,))
            confirmed = conn.execute(
                """
                SELECT DISTINCT p.name, MAX(COALESCE(f.match_score, 1.0)) AS conf
                FROM face_detections f
                JOIN people p ON p.id = f.person_id
                WHERE f.media_id = ? AND f.match_state IN ('auto_confirmed', 'user_confirmed')
                GROUP BY p.id
                """,
                (mid,),
            ).fetchall()
            for cp in confirmed:
                db.attach_tag(conn, mid, cp["name"], "person", "person", float(cp["conf"]))
            db.refresh_fts_for_media(conn, mid)

    return merged_count


def detect_group_mode_candidates(
    conn: Any,
    person_ids: list[int] | None = None,
) -> dict[int, str]:
    """Detect non-group human people whose confirmed faces/prototypes strongly indicate multiple distinct people.

    Returns {person_id: reason} where reason is:
    - "same_photo_multi_face": 2+ user-confirmed faces in the same visible photo assigned to the same person_id
    - "divergent_prototypes": 3+ prototypes whose pairwise cosine similarities show distinct individuals
    """
    chunk_size = 500
    if person_ids is not None:
        clean_ids = sorted({int(pid) for pid in person_ids if pid is not None})
        if not clean_ids:
            return {}
        candidate_pids: list[int] = []
        for i in range(0, len(clean_ids), chunk_size):
            batch = clean_ids[i : i + chunk_size]
            ph = ",".join("?" for _ in batch)
            candidate_pids.extend(
                int(r["id"])
                for r in conn.execute(
                    f"SELECT id FROM people WHERE id IN ({ph}) AND hidden = 0 AND COALESCE(is_group, 0) = 0 AND COALESCE(entity_type, 'person') = 'person'",
                    batch,
                ).fetchall()
            )
    else:
        candidate_pids = [
            int(r["id"])
            for r in conn.execute(
                "SELECT id FROM people WHERE hidden = 0 AND COALESCE(is_group, 0) = 0 AND COALESCE(entity_type, 'person') = 'person'"
            ).fetchall()
        ]

    if not candidate_pids:
        return {}

    reasons: dict[int, str] = {}

    # Signal 1: 2+ genuinely distinct (cosine < 0.25) user_confirmed faces in the same visible photo
    # Filtering cosine < 0.25 avoids false positives on collages or mirror reflections of one person.
    same_photo_pairs: list[tuple[int, int]] = []
    for i in range(0, len(candidate_pids), chunk_size):
        batch = candidate_pids[i : i + chunk_size]
        ph = ",".join("?" for _ in batch)
        for r in conn.execute(
            f"""
            SELECT f.person_id, f.media_id
            FROM face_detections f
            JOIN media_items m ON m.id = f.media_id
            WHERE f.person_id IN ({ph})
              AND f.match_state = 'user_confirmed'
              AND m.is_missing = 0
              AND m.hidden = 0
            GROUP BY f.person_id, f.media_id
            HAVING COUNT(*) >= 2
            """,
            batch,
        ).fetchall():
            same_photo_pairs.append((int(r["person_id"]), int(r["media_id"])))

    for pid, mid in same_photo_pairs:
        if pid in reasons:
            continue
        dim_groups: dict[int, list[np.ndarray]] = {}
        for r in conn.execute(
            """
            SELECT embedding_blob
            FROM face_detections
            WHERE person_id = ? AND media_id = ? AND match_state = 'user_confirmed'
              AND embedding_blob IS NOT NULL
            """,
            (pid, mid),
        ).fetchall():
            blob = r["embedding_blob"]
            if not blob or len(blob) % 4 != 0:
                continue
            try:
                vec = blob_to_embedding(blob)
            except Exception:
                continue
            if vec.ndim != 1 or vec.size == 0 or not bool(np.all(np.isfinite(vec))):
                continue
            norm = float(np.linalg.norm(vec))
            if not (np.isfinite(norm) and norm > 1e-8):
                continue
            dim_groups.setdefault(int(vec.size), []).append(vec / norm)
        if not dim_groups:
            continue
        vecs = max(dim_groups.values(), key=len)
        if len(vecs) < 2:
            continue
        mat = np.stack(vecs, axis=0)
        pair = mat @ mat.T
        off = pair[np.triu_indices(len(vecs), k=1)]
        if len(off) > 0 and float(np.min(off)) < 0.25:
            reasons[pid] = "same_photo_multi_face"

    remaining = [pid for pid in candidate_pids if pid not in reasons]
    if not remaining:
        return reasons

    # Signal 2: 3+ valid prototypes on visible media with strong pairwise embedding divergence
    vecs_by_pid_dim: dict[int, dict[int, list[np.ndarray]]] = {}
    for i in range(0, len(remaining), chunk_size):
        batch = remaining[i : i + chunk_size]
        rem_ph = ",".join("?" for _ in batch)
        for r in conn.execute(
            f"""
            SELECT fp.person_id, f.embedding_blob
            FROM face_prototypes fp
            JOIN face_detections f ON f.id = fp.face_id
            JOIN media_items m ON m.id = f.media_id
            WHERE fp.person_id IN ({rem_ph})
              AND f.embedding_blob IS NOT NULL
              AND m.is_missing = 0
              AND m.hidden = 0
            """,
            batch,
        ).fetchall():
            blob = r["embedding_blob"]
            if not blob or len(blob) % 4 != 0:
                continue
            try:
                vec = blob_to_embedding(blob)
            except Exception:
                continue
            if vec.ndim != 1 or vec.size == 0 or not bool(np.all(np.isfinite(vec))):
                continue
            norm = float(np.linalg.norm(vec))
            if not (np.isfinite(norm) and norm > 1e-8):
                continue
            pid = int(r["person_id"])
            vecs_by_pid_dim.setdefault(pid, {}).setdefault(int(vec.size), []).append(vec / norm)

    for pid, dim_groups in vecs_by_pid_dim.items():
        # Pick the dominant (largest) embedding dimension group so a stray wrong-dim blob cannot suppress valid prototypes.
        vecs = max(dim_groups.values(), key=len)
        if len(vecs) < 3:
            continue
        mat = np.stack(vecs, axis=0)
        pair = mat @ mat.T
        off = pair[np.triu_indices(len(vecs), k=1)]
        if len(off) == 0:
            continue
        pair_med = float(np.median(off))
        pair_p25 = float(np.percentile(off, 25))
        if not (pair_med < 0.10 and pair_p25 < 0.05):
            continue
        centroid = np.mean(mat, axis=0)
        cnorm = float(np.linalg.norm(centroid))
        if not np.isfinite(cnorm):
            continue
        if cnorm <= 1e-8:
            reasons[pid] = "divergent_prototypes"
            continue
        to_centroid = mat @ (centroid / cnorm)
        if float(np.median(to_centroid)) < 0.65:
            reasons[pid] = "divergent_prototypes"

    return reasons


def _load_valid_embeddings_by_dim(
    rows: list[Any],
    *,
    blob_key: str = "embedding_blob",
    space_key: str = "embedding_space",
) -> tuple[dict[tuple[str | None, int], list[tuple[Any, np.ndarray]]], tuple[str | None, int] | None]:
    """Group rows with finite, non-zero 1-D embeddings by (embedding_space, dim) and return dominant group."""
    by_group: dict[tuple[str | None, int], list[tuple[Any, np.ndarray]]] = {}
    for r in rows:
        blob = r[blob_key]
        if not blob or len(blob) % 4 != 0:
            continue
        try:
            vec = blob_to_embedding(blob)
        except Exception:
            continue
        if vec.ndim != 1 or vec.size == 0 or not bool(np.all(np.isfinite(vec))):
            continue
        norm = float(np.linalg.norm(vec))
        if not (np.isfinite(norm) and norm > 1e-8):
            continue
        try:
            space = r[space_key]
        except Exception:
            space = None
        key = (str(space) if space else None, int(vec.size))
        by_group.setdefault(key, []).append((r, vec / norm))
    if not by_group:
        return {}, None
    dominant = max(by_group.keys(), key=lambda k: len(by_group[k]))
    return by_group, dominant


def _score_person_prototypes(
    valid_entries: list[tuple[Any, np.ndarray]],
    *,
    is_group: bool,
    entity_type: str = "person",
) -> dict[int, tuple[float | None, float | None, bool]]:
    """Compute unbiased leave-one-out centroid similarity, nearest-neighbor similarity, and outlier flag.

    Shared by count_prototype_outliers() and inspect_person_prototypes() so badge counts and
    modal inspection always agree 100%.
    """
    n = len(valid_entries)
    if n == 0:
        return {}
    if n == 1:
        fid = int(valid_entries[0][0]["face_id"])
        return {fid: (None, None, False)}

    policy = get_entity_match_policy(entity_type)
    mat = np.stack([v for _, v in valid_entries], axis=0)
    total_sum = np.sum(mat, axis=0)
    pair = mat @ mat.T
    np.fill_diagonal(pair, -1.0)
    nn = pair.max(axis=1)

    scores: dict[int, tuple[float | None, float | None, bool]] = {}
    for idx, (r, v) in enumerate(valid_entries):
        fid = int(r["face_id"])
        n_sim = float(nn[idx])
        loo_sum = total_sum - v
        loo_norm = float(np.linalg.norm(loo_sum))
        if np.isfinite(loo_norm) and loo_norm > 1e-8:
            c_sim = float(v @ (loo_sum / loo_norm))
        else:
            c_sim = 0.0
        dismissed = bool(r["outlier_dismissed"]) if "outlier_dismissed" in r.keys() else False
        is_out = (
            (not is_group)
            and (not dismissed)
            and n >= 3
            and c_sim < policy.outlier_centroid_max
            and n_sim < policy.outlier_nearest_max
        )
        scores[fid] = (round(c_sim, 4), round(n_sim, 4), is_out)
    return scores


def count_prototype_outliers(
    conn: Any,
    person_ids: list[int] | None = None,
) -> dict[int, int]:
    """Count suspected misassigned (outlier) prototypes for non-group people/pets using shared policy."""
    chunk_size = 500
    entity_by_pid: dict[int, str] = {}
    if person_ids is not None:
        clean_ids = sorted({int(pid) for pid in person_ids if pid is not None})
        if not clean_ids:
            return {}
        candidate_pids: list[int] = []
        for i in range(0, len(clean_ids), chunk_size):
            batch = clean_ids[i : i + chunk_size]
            ph = ",".join("?" for _ in batch)
            for r in conn.execute(
                f"SELECT id, COALESCE(entity_type, 'person') AS entity_type FROM people WHERE id IN ({ph}) AND hidden = 0 AND COALESCE(is_group, 0) = 0",
                batch,
            ).fetchall():
                pid = int(r["id"])
                candidate_pids.append(pid)
                entity_by_pid[pid] = str(r["entity_type"] or "person")
    else:
        candidate_pids = []
        for r in conn.execute(
            "SELECT id, COALESCE(entity_type, 'person') AS entity_type FROM people WHERE hidden = 0 AND COALESCE(is_group, 0) = 0"
        ).fetchall():
            pid = int(r["id"])
            candidate_pids.append(pid)
            entity_by_pid[pid] = str(r["entity_type"] or "person")
    if not candidate_pids:
        return {}

    rows_by_pid: dict[int, list[Any]] = {}
    for i in range(0, len(candidate_pids), chunk_size):
        batch = candidate_pids[i : i + chunk_size]
        ph = ",".join("?" for _ in batch)
        for r in conn.execute(
            f"""
            SELECT fp.person_id, fp.face_id, COALESCE(fp.outlier_dismissed, 0) AS outlier_dismissed,
                   f.embedding_blob, f.embedding_space
            FROM face_prototypes fp
            JOIN face_detections f ON f.id = fp.face_id
            JOIN media_items m ON m.id = f.media_id
            WHERE fp.person_id IN ({ph})
              AND f.embedding_blob IS NOT NULL
              AND m.is_missing = 0
              AND m.hidden = 0
            """,
            batch,
        ).fetchall():
            rows_by_pid.setdefault(int(r["person_id"]), []).append(r)

    counts: dict[int, int] = {}
    for pid, prows in rows_by_pid.items():
        by_dim, dom = _load_valid_embeddings_by_dim(prows)
        if dom is None or len(by_dim[dom]) < 3:
            continue
        scores = _score_person_prototypes(
            by_dim[dom],
            is_group=False,
            entity_type=entity_by_pid.get(pid, "person"),
        )
        n_outliers = sum(1 for _c, _n, is_out in scores.values() if is_out)
        if n_outliers > 0:
            counts[pid] = n_outliers
    return counts


def inspect_person_prototypes(conn: Any, person_id: int) -> dict[str, Any] | None:
    """Inspect all visible prototypes of a person/pet with cohesion scores, outlier flags, and closest same-species match."""
    person_row = conn.execute(
        """
        SELECT id, name, COALESCE(entity_type, 'person') AS entity_type,
               COALESCE(is_group, 0) AS is_group, cover_face_id
        FROM people WHERE id = ? AND hidden = 0
        """,
        (int(person_id),),
    ).fetchone()
    if not person_row:
        return None
    entity_type = str(person_row["entity_type"] or "person")
    is_group = bool(person_row["is_group"]) and entity_type == "person"
    cover_face_id = person_row["cover_face_id"]
    policy = get_entity_match_policy(entity_type)

    proto_rows = conn.execute(
        """
        SELECT fp.face_id, fp.is_primary, COALESCE(fp.outlier_dismissed, 0) AS outlier_dismissed, fp.created_at AS added_at,
               f.media_id, f.det_score, f.blur_score, f.pose_yaw, f.embedding_blob, f.embedding_space,
               m.filename, m.capture_year, m.captured_at
        FROM face_prototypes fp
        JOIN face_detections f ON f.id = fp.face_id
        JOIN media_items m ON m.id = f.media_id
        WHERE fp.person_id = ?
          AND m.is_missing = 0
          AND m.hidden = 0
        ORDER BY fp.face_id ASC
        """,
        (int(person_id),),
    ).fetchall()

    by_dim, dom = _load_valid_embeddings_by_dim(proto_rows)
    valid_entries = by_dim.get(dom, []) if dom is not None else []
    score_by_fid = _score_person_prototypes(valid_entries, is_group=is_group, entity_type=entity_type)
    vec_by_fid = {int(r["face_id"]): v for r, v in valid_entries}
    dismissed_fids = {int(r["face_id"]) for r in proto_rows if bool(r["outlier_dismissed"])}

    # For unconfirmed low-cohesion or outlier prototypes, find the closest OTHER same-species registered entity
    low_cutoff = 0.45 if entity_type == "person" else 0.62
    low_fids = [
        fid for fid, (c_sim, _n_sim, is_out) in score_by_fid.items()
        if fid not in dismissed_fids and (is_out or (not is_group and c_sim is not None and c_sim < low_cutoff))
    ]
    suggestion_by_fid: dict[int, tuple[int, str, float]] = {}
    if low_fids and dom is not None:
        dom_space, dom_dim = dom
        space_clause = "AND f.embedding_space = ?" if dom_space is not None else "AND f.embedding_space IS NULL"
        space_params: tuple[Any, ...] = (dom_space,) if dom_space is not None else ()
        other_rows = conn.execute(
            f"""
            SELECT p.id AS person_id, p.name AS person_name, f.embedding_blob
            FROM face_prototypes fp
            JOIN people p ON p.id = fp.person_id
            JOIN face_detections f ON f.id = fp.face_id
            JOIN media_items m ON m.id = f.media_id
            WHERE p.id != ? AND p.hidden = 0
              AND COALESCE(p.entity_type, 'person') = ?
              AND COALESCE(f.entity_type, 'person') = ?
              AND f.embedding_blob IS NOT NULL
              {space_clause}
              AND m.is_missing = 0 AND m.hidden = 0
            """,
            (int(person_id), entity_type, entity_type, *space_params),
        ).fetchall()
        other_vecs: list[np.ndarray] = []
        other_meta: list[tuple[int, str]] = []
        for r in other_rows:
            v = _decode_valid_embedding(r["embedding_blob"], expected_dim=dom_dim)
            if v is None:
                continue
            other_vecs.append(v)
            other_meta.append((int(r["person_id"]), str(r["person_name"])))
        if other_vecs:
            other_mat = np.stack(other_vecs, axis=0)
            query_mat = np.stack([vec_by_fid[fid] for fid in low_fids], axis=0)
            sims = query_mat @ other_mat.T
            best_idx = np.argmax(sims, axis=1)
            for qi, fid in enumerate(low_fids):
                bi = int(best_idx[qi])
                best_sim = float(sims[qi, bi])
                _c_sim, n_sim, _is_out = score_by_fid[fid]
                base_sim = n_sim if n_sim is not None else 0.0
                if best_sim >= policy.outlier_suggest_min and best_sim > base_sim + 0.08:
                    spid, sname = other_meta[bi]
                    suggestion_by_fid[fid] = (spid, sname, round(best_sim, 4))

    items: list[dict[str, Any]] = []
    for r in proto_rows:
        fid = int(r["face_id"])
        c_sim, n_sim, is_out = score_by_fid.get(fid, (None, None, False))
        sug = suggestion_by_fid.get(fid)
        items.append(
            {
                "face_id": fid,
                "media_id": int(r["media_id"]),
                "crop_url": f"/api/ai/faces/{fid}/crop",
                "filename": str(r["filename"] or ""),
                "capture_year": r["capture_year"],
                "captured_at": r["captured_at"],
                "is_cover": cover_face_id == fid,
                "sim_to_centroid": c_sim,
                "nearest_sim": n_sim,
                "is_outlier": is_out,
                "outlier_dismissed": fid in dismissed_fids,
                "suggested_person_id": sug[0] if sug else None,
                "suggested_person_name": sug[1] if sug else None,
                "suggested_person_sim": sug[2] if sug else None,
            }
        )

    items.sort(
        key=lambda x: (
            0 if x["is_outlier"] else 1,
            x["sim_to_centroid"] if x["sim_to_centroid"] is not None else 2.0,
            x["face_id"],
        )
    )
    return {
        "person": {
            "id": int(person_row["id"]),
            "name": str(person_row["name"]),
            "entity_type": entity_type,
            "is_group": is_group,
            "cover_face_id": cover_face_id,
        },
        "total": len(items),
        "outlier_count": sum(1 for x in items if x["is_outlier"]),
        "prototypes": items,
    }


def _quality_rank(row: dict[str, Any]) -> float:
    det = float(row.get("det_score") or 0.0)
    blur = min(1.0, float(row.get("blur_score") or 0.0) / 120.0)
    etype = str(row.get("entity_type") or "person")
    if etype == "person":
        frontality = max(0.0, 1.0 - min(1.0, abs(float(row.get("pose_yaw") or 0.0))))
    else:
        frontality = 1.0 if bool(row.get("has_landmarks", 1)) else 0.45
    size_bonus = min(1.0, (float(row.get("bbox_w") or 0.0) * float(row.get("bbox_h") or 0.0)) * 20.0)
    return det * 0.35 + blur * 0.25 + frontality * 0.25 + size_bonus * 0.15


def _cluster_entity_proposals(
    raw_rows: list[dict[str, Any]],
    *,
    entity_type: str,
    sim_threshold: float,
    expected_dim: int,
    max_proposals: int,
) -> list[dict[str, Any]]:
    if not raw_rows:
        return []

    copy_ids: dict[tuple, list[int]] = {}
    rows: list[dict[str, Any]] = []
    valid_vecs: list[np.ndarray] = []
    for r in raw_rows:
        vec = _decode_valid_embedding(r.get("embedding_blob"), expected_dim=expected_dim)
        if vec is None:
            continue
        dedup_key = (
            str(r.get("filename") or ""),
            int(r.get("file_size") or 0),
            r["bbox_x"], r["bbox_y"], r["bbox_w"], r["bbox_h"], r["embedding_blob"],
        )
        ids = copy_ids.setdefault(dedup_key, [])
        ids.append(r["id"])
        if len(ids) > 1:
            continue
        r["copy_ids"] = ids
        rows.append(r)
        valid_vecs.append(vec)

    if not rows:
        return []

    embs = np.stack(valid_vecs, axis=0)
    n = len(rows)
    order = sorted(range(n), key=lambda i: (rows[i]["quality_pass"], _quality_rank(rows[i])), reverse=True)

    raw_clusters: list[dict[str, Any]] = []
    assigned = np.zeros(n, dtype=bool)

    for seed_idx in order:
        if assigned[seed_idx]:
            continue
        seed_vec = embs[seed_idx]
        sims = embs @ seed_vec
        members = np.flatnonzero((~assigned) & (sims.astype(np.float64) >= sim_threshold)).tolist()
        if not members:
            members = [seed_idx]

        centroid = np.mean(embs[members], axis=0)
        cnorm = float(np.linalg.norm(centroid))
        if cnorm > 1e-8:
            centroid = centroid / cnorm
        refined = [i for i in members if float(embs[i] @ centroid) >= (sim_threshold - 0.03)]
        if seed_idx not in refined:
            refined.append(seed_idx)

        for m_idx in refined:
            assigned[m_idx] = True

        refined_centroid = np.mean(embs[refined], axis=0)
        rcnorm = float(np.linalg.norm(refined_centroid))
        if rcnorm > 1e-8:
            refined_centroid = refined_centroid / rcnorm

        raw_clusters.append({"indices": refined, "centroid": refined_centroid})

    merge_thresh = max(0.48, sim_threshold - 0.05)
    merged_groups: list[dict[str, Any]] = []
    leaders = np.empty_like(embs)
    for rc in raw_clusters:
        size = len(merged_groups)
        best_target = None
        if size:
            scores = leaders[:size] @ rc["centroid"]
            best = int(np.argmax(scores))
            if float(scores[best]) >= merge_thresh - 1e-5:
                near = np.flatnonzero(scores >= scores[best] - 1e-5)
                best = max(near.tolist(), key=lambda j: float(rc["centroid"] @ leaders[j]))
                if float(rc["centroid"] @ leaders[best]) >= merge_thresh:
                    best_target = merged_groups[best]
        if best_target is not None:
            best_target["indices"].extend(rc["indices"])
            c = np.mean(embs[best_target["indices"]], axis=0)
            cn = float(np.linalg.norm(c))
            best_target["centroid"] = c / cn if cn > 1e-8 else c
            leaders[best] = best_target["centroid"]
        else:
            leaders[size] = rc["centroid"]
            merged_groups.append({"indices": list(rc["indices"]), "centroid": rc["centroid"]})

    clusters: list[dict[str, Any]] = []
    for mg in merged_groups:
        refined_sorted = sorted(mg["indices"], key=lambda i: _quality_rank(rows[i]), reverse=True)
        rep = rows[refined_sorted[0]]
        samples = [
            {
                "face_id": rows[i]["id"],
                "media_id": rows[i]["media_id"],
                "crop_url": f"/api/ai/faces/{rows[i]['id']}/crop",
                "det_score": rows[i]["det_score"],
            }
            for i in refined_sorted[:12]
        ]
        unique_media_ids: list[int] = []
        seen_mids: set[int] = set()
        for i in refined_sorted:
            mid = int(rows[i]["media_id"])
            if mid not in seen_mids:
                seen_mids.add(mid)
                unique_media_ids.append(mid)
                if len(unique_media_ids) >= 60:
                    break

        clusters.append(
            {
                "cluster_id": f"c_{rep['id']}",
                "entity_type": entity_type,
                "representative_face_id": rep["id"],
                "representative_media_id": rep["media_id"],
                "crop_url": f"/api/ai/faces/{rep['id']}/crop",
                "count": len(refined_sorted),
                "face_ids": [fid for i in refined_sorted for fid in rows[i]["copy_ids"]],
                "media_ids": unique_media_ids,
                "quality_score": round(_quality_rank(rep), 3),
                "samples": samples,
            }
        )

    clusters.sort(key=lambda c: (c["count"], c["quality_score"]), reverse=True)
    return clusters[:max_proposals]


def build_representative_face_proposals(
    db: Database,
    sim_threshold: float = 0.56,
    max_proposals: int = 40,
    *,
    mobile: bool = False,
    entity_types: tuple[str, ...] | None = None,
    pet_sim_threshold: float | None = None,
    per_species_cap: bool = False,
) -> list[dict[str, Any]]:
    """
    Cluster unassigned detections strictly within each (entity_type, active embedding_space)
    so human 512-d ArcFace and pet DINOv2 vectors never mix and pets are never starved by humans.
    """
    settings = db.get_runtime_settings()
    target_entities = tuple(
        et for et in (entity_types if entity_types is not None else ALL_ENTITY_TYPES)
        if et in ALL_ENTITY_TYPES
    )
    if not target_entities:
        return []

    visible = MOBILE_VISIBLE if mobile else "m.is_missing = 0 AND m.hidden = 0"
    all_clusters: list[dict[str, Any]] = []

    for etype in target_entities:
        active_space, exp_dim = _active_space_for_entity(etype, settings)
        species_limit = CANDIDATE_LIMIT if etype == "person" else min(2000, CANDIDATE_LIMIT)
        space_clause = (
            "(f.embedding_space = ? OR f.embedding_space IS NULL)"
            if etype == "person"
            else "f.embedding_space = ?"
        )
        with db.read() as conn:
            raw_rows = [
                dict(r)
                for r in conn.execute(
                    f"""
                    SELECT f.id, f.media_id, COALESCE(f.entity_type, 'person') AS entity_type,
                           f.bbox_x, f.bbox_y, f.bbox_w, f.bbox_h,
                           f.det_score, f.blur_score, f.pose_yaw, f.has_landmarks,
                           f.quality_pass, f.embedding_blob,
                           m.filename, m.file_size, m.captured_at
                    FROM face_detections f
                    JOIN media_items m ON m.id = f.media_id
                    WHERE f.match_state = 'unassigned'
                      AND f.person_id IS NULL
                      AND f.embedding_blob IS NOT NULL
                      AND COALESCE(f.entity_type, 'person') = ?
                      AND {space_clause}
                      AND {visible}
                    ORDER BY f.quality_pass DESC, f.det_score DESC, f.id
                    LIMIT ?
                    """,
                    (etype, active_space, species_limit),
                ).fetchall()
            ]
        if not raw_rows:
            continue
        thresh = (
            sim_threshold
            if etype == "person"
            else (
                float(pet_sim_threshold)
                if pet_sim_threshold is not None
                else get_entity_match_policy(etype).proposal_sim_threshold
            )
        )
        species_cap = species_limit if per_species_cap else max_proposals
        all_clusters.extend(
            _cluster_entity_proposals(
                raw_rows,
                entity_type=etype,
                sim_threshold=thresh,
                expected_dim=exp_dim,
                max_proposals=species_cap,
            )
        )

    all_clusters.sort(key=lambda c: (c["count"], c["quality_score"]), reverse=True)
    if per_species_cap or (entity_types is None and max_proposals >= CANDIDATE_LIMIT):
        return all_clusters
    return all_clusters[:max_proposals]


def run_high_precision_reid(
    db: Database,
    auto_threshold: float = 0.65,
    review_threshold: float = 0.45,
    margin_threshold: float = 0.08,
    on_progress: Callable[[int, int, str], None] | None = None,
    *,
    entity_types: tuple[str, ...] | None = None,
    pet_auto_confirm_enabled: bool | None = None,
    pet_auto_threshold: float | None = None,
    pet_review_threshold: float | None = None,
    pet_margin_threshold: float | None = None,
) -> dict[str, int]:
    # Serialize background and manual passes without blocking registration writes.
    with db.reid_lock:
        return _match_faces(
            db,
            auto_threshold=auto_threshold,
            review_threshold=review_threshold,
            margin_threshold=margin_threshold,
            on_progress=on_progress,
            entity_types=entity_types,
            pet_auto_confirm_enabled=pet_auto_confirm_enabled,
            pet_auto_threshold=pet_auto_threshold,
            pet_review_threshold=pet_review_threshold,
            pet_margin_threshold=pet_margin_threshold,
        )


def _match_faces(
    db: Database,
    auto_threshold: float = 0.65,
    review_threshold: float = 0.45,
    margin_threshold: float = 0.08,
    on_progress: Callable[[int, int, str], None] | None = None,
    *,
    entity_types: tuple[str, ...] | None = None,
    pet_auto_confirm_enabled: bool | None = None,
    pet_auto_threshold: float | None = None,
    pet_review_threshold: float | None = None,
    pet_margin_threshold: float | None = None,
) -> dict[str, int]:
    """
    Isolated Per-Species High-Precision Multi-Prototype Re-ID:
    - Runs independent matching partitions for each requested entity_type ('person', 'cat', 'dog')
    - Validates active embedding_space, exact dimension, finiteness, and norm on every vector
    - Applies species-specific EntityMatchPolicy (conservative pet defaults with opt-in auto-confirm)
    - Revalidates embedding_space inside every DB write batch to prevent model-switch commit races
    - Rebuilds media_tags(source='person') across ALL confirmed species on affected media_items
    """
    deduplicate_same_name_people(db)
    settings = db.get_runtime_settings()

    if entity_types is None:
        target_entities: tuple[str, ...] = ("person",) + settings.enabled_pet_species()
    else:
        target_entities = tuple(et for et in entity_types if et in ALL_ENTITY_TYPES)
    if not target_entities:
        return {"auto_confirmed": 0, "needs_review": 0, "unassigned": 0}

    eff_pet_auto_enabled = (
        settings.pet_auto_confirm_enabled if pet_auto_confirm_enabled is None else bool(pet_auto_confirm_enabled)
    )
    eff_pet_auto = settings.pet_reid_auto_threshold if pet_auto_threshold is None else float(pet_auto_threshold)
    eff_pet_review = settings.pet_reid_review_threshold if pet_review_threshold is None else float(pet_review_threshold)
    eff_pet_margin = settings.pet_reid_margin_threshold if pet_margin_threshold is None else float(pet_margin_threshold)

    # Pre-count active partition totals for monotonic 0% -> 100% progress reporting
    partition_totals: dict[str, int] = {}
    with db.read() as conn:
        for etype in target_entities:
            active_space, _ = _active_space_for_entity(etype, settings)
            space_clause = (
                "(embedding_space = ? OR embedding_space IS NULL)"
                if etype == "person"
                else "embedding_space = ?"
            )
            has_people = conn.execute(
                "SELECT 1 FROM people WHERE hidden = 0 AND COALESCE(entity_type, 'person') = ? LIMIT 1",
                (etype,),
            ).fetchone()
            if not has_people:
                partition_totals[etype] = 0
                continue
            partition_totals[etype] = int(
                conn.execute(
                    f"""
                    SELECT COUNT(*)
                    FROM face_detections
                    WHERE match_state IN ('unassigned', 'auto_confirmed', 'needs_review')
                      AND embedding_blob IS NOT NULL
                      AND COALESCE(entity_type, 'person') = ?
                      AND {space_clause}
                    """,
                    (etype, active_space),
                ).fetchone()[0]
            )

    grand_total = sum(partition_totals.values())
    if grand_total == 0:
        return {"auto_confirmed": 0, "needs_review": 0, "unassigned": 0}

    if on_progress is not None:
        on_progress(0, grand_total, "인물 · 반려동물 일괄 매칭 유사도 계산 중...")

    completed_offset = 0
    for etype in target_entities:
        part_total = partition_totals.get(etype, 0)
        if part_total == 0:
            continue
        policy = (
            get_entity_match_policy(
                "person",
                auto_threshold=auto_threshold,
                review_threshold=review_threshold,
                margin_threshold=margin_threshold,
                auto_confirm_enabled=True,
            )
            if etype == "person"
            else get_entity_match_policy(
                etype,
                auto_threshold=eff_pet_auto,
                review_threshold=eff_pet_review,
                margin_threshold=eff_pet_margin,
                auto_confirm_enabled=eff_pet_auto_enabled,
            )
        )
        active_space, exp_dim = _active_space_for_entity(etype, settings)
        _match_single_entity_partition(
            db=db,
            entity_type=etype,
            policy=policy,
            active_space=active_space,
            expected_dim=exp_dim,
            progress_offset=completed_offset,
            grand_total=grand_total,
            on_progress=on_progress,
        )
        completed_offset += part_total

    if on_progress is not None:
        on_progress(grand_total, grand_total, "일괄 매칭 완료")

    # Report accurate persisted counts across targeted entity types
    ph = ",".join("?" for _ in target_entities)
    with db.read() as conn:
        persisted = {
            str(r["match_state"]): int(r["cnt"])
            for r in conn.execute(
                f"""
                SELECT match_state, COUNT(*) AS cnt
                FROM face_detections
                WHERE match_state IN ('auto_confirmed', 'needs_review', 'unassigned')
                  AND embedding_blob IS NOT NULL
                  AND COALESCE(entity_type, 'person') IN ({ph})
                GROUP BY match_state
                """,
                target_entities,
            ).fetchall()
        }

    return {
        "auto_confirmed": persisted.get("auto_confirmed", 0),
        "needs_review": persisted.get("needs_review", 0),
        "unassigned": persisted.get("unassigned", 0),
    }


def _match_single_entity_partition(
    *,
    db: Database,
    entity_type: str,
    policy: EntityMatchPolicy,
    active_space: str,
    expected_dim: int,
    progress_offset: int,
    grand_total: int,
    on_progress: Callable[[int, int, str], None] | None,
) -> None:
    space_clause = (
        "(f.embedding_space = ? OR f.embedding_space IS NULL)"
        if entity_type == "person"
        else "f.embedding_space = ?"
    )
    space_clause_plain = (
        "(embedding_space = ? OR embedding_space IS NULL)"
        if entity_type == "person"
        else "embedding_space = ?"
    )

    with db.read() as conn:
        people_rows = [
            dict(r)
            for r in conn.execute(
                """
                SELECT id, name, COALESCE(is_group, 0) AS is_group
                FROM people
                WHERE hidden = 0 AND COALESCE(entity_type, 'person') = ?
                """,
                (entity_type,),
            ).fetchall()
        ]
        if not people_rows:
            return

        proto_rows = conn.execute(
            f"""
            SELECT fp.person_id, COALESCE(fp.outlier_dismissed, 0) AS outlier_dismissed, f.embedding_blob
            FROM face_prototypes fp
            JOIN face_detections f ON f.id = fp.face_id
            WHERE f.embedding_blob IS NOT NULL
              AND COALESCE(f.entity_type, 'person') = ?
              AND {space_clause}
            """,
            (entity_type, active_space),
        ).fetchall()

        confirmed_rows = conn.execute(
            f"""
            SELECT person_id, embedding_blob
            FROM face_detections
            WHERE person_id IS NOT NULL
              AND match_state = 'user_confirmed'
              AND embedding_blob IS NOT NULL
              AND COALESCE(entity_type, 'person') = ?
              AND {space_clause_plain}
            """,
            (entity_type, active_space),
        ).fetchall()

        locked_media_people: dict[int, set[int]] = {}
        strong_counts: dict[tuple[int, int], int] = {}
        for r in conn.execute(
            """
            SELECT media_id, person_id FROM face_detections
            WHERE person_id IS NOT NULL
              AND match_state = 'user_confirmed'
              AND COALESCE(entity_type, 'person') = ?
            """,
            (entity_type,),
        ).fetchall():
            mid_i = int(r["media_id"])
            pid_i = int(r["person_id"])
            locked_media_people.setdefault(mid_i, set()).add(pid_i)
            strong_counts[(mid_i, pid_i)] = strong_counts.get((mid_i, pid_i), 0) + 1

    person_names = {int(p["id"]): str(p["name"]) for p in people_rows}
    group_pids = (
        {int(p["id"]) for p in people_rows if int(p.get("is_group") or 0) == 1}
        if policy.allow_group_mode
        else set()
    )
    person_vecs: dict[int, list[np.ndarray]] = {}
    person_verified_flags: dict[int, list[bool]] = {}
    for r in proto_rows:
        pid = int(r["person_id"])
        if pid not in person_names:
            continue
        vec = _decode_valid_embedding(r["embedding_blob"], expected_dim=expected_dim)
        if vec is None:
            continue
        person_vecs.setdefault(pid, []).append(vec)
        person_verified_flags.setdefault(pid, []).append(bool(r["outlier_dismissed"]))
    for r in confirmed_rows:
        pid = int(r["person_id"])
        if pid not in person_names or pid in person_vecs:
            continue
        vec = _decode_valid_embedding(r["embedding_blob"], expected_dim=expected_dim)
        if vec is None:
            continue
        person_vecs.setdefault(pid, []).append(vec)
        person_verified_flags.setdefault(pid, []).append(False)

    active_pids = [pid for pid, vecs in person_vecs.items() if vecs]
    if not active_pids:
        return

    proto_mats: dict[int, np.ndarray] = {}
    centroids: dict[int, np.ndarray] = {}
    for pid in active_pids:
        mat = np.stack(person_vecs[pid], axis=0)
        mat = mat / np.maximum(np.linalg.norm(mat, axis=1, keepdims=True), 1e-8)
        proto_mats[pid] = mat
        c = np.mean(mat, axis=0)
        cn = float(np.linalg.norm(c))
        centroids[pid] = c / cn if cn > 1e-8 else c

    scored: list[dict[str, Any]] = []
    prototypes = np.concatenate([proto_mats[pid] for pid in active_pids])
    verified_proto_mask = np.array(
        [
            flag and (pid not in group_pids)
            for pid in active_pids
            for flag in person_verified_flags[pid]
        ],
        dtype=bool,
    )
    has_verified_protos = bool(np.any(verified_proto_mask))
    centers = np.stack([centroids[pid] for pid in active_pids])
    is_group_mask = np.array([pid in group_pids for pid in active_pids], dtype=bool)
    starts = np.cumsum([0] + [len(proto_mats[pid]) for pid in active_pids[:-1]])
    batch_size = max(1, min(2048, 2_000_000 // len(prototypes)))
    processed_part = 0

    with db.read() as conn:
        cur = conn.execute(
            f"""
            SELECT id, media_id, quality_pass, person_id, match_state, match_score, margin_score,
                   embedding_blob, embedding_space
            FROM face_detections
            WHERE match_state IN ('unassigned', 'auto_confirmed', 'needs_review')
              AND embedding_blob IS NOT NULL
              AND COALESCE(entity_type, 'person') = ?
              AND {space_clause_plain}
            """,
            (entity_type, active_space),
        )
        while True:
            chunk = cur.fetchmany(batch_size)
            if not chunk:
                break
            valid_rows: list[Any] = []
            valid_vecs: list[np.ndarray] = []
            for r in chunk:
                vec = _decode_valid_embedding(r["embedding_blob"], expected_dim=expected_dim)
                if vec is None:
                    continue
                valid_rows.append(r)
                valid_vecs.append(vec)
            processed_part += len(chunk)
            if not valid_rows:
                if on_progress is not None:
                    on_progress(min(progress_offset + processed_part, grand_total), grand_total, "일괄 매칭 유사도 계산 중...")
                continue

            vectors = np.stack(valid_vecs, axis=0)
            proto_sims = vectors @ prototypes.T
            best = np.maximum.reduceat(proto_sims, starts, axis=1).astype(np.float64)
            centroid_scores = (vectors @ centers.T).astype(np.float64)
            indiv_scores = 0.72 * best + 0.28 * centroid_scores
            if has_verified_protos:
                verified_sims = np.where(
                    verified_proto_mask[None, :],
                    proto_sims,
                    np.float32(-np.inf),
                )
                verified_best = np.maximum.reduceat(verified_sims, starts, axis=1).astype(np.float64)
                chunk_req_auto = np.array(
                    [
                        max(
                            policy.auto_threshold
                            if r["quality_pass"]
                            else min(0.95, policy.auto_threshold + policy.low_quality_buffer),
                            policy.verified_proto_floor,
                        )
                        for r in valid_rows
                    ],
                    dtype=np.float64,
                )[:, None]
                ramp = np.clip((verified_best - chunk_req_auto) / 0.06, 0.0, 1.0)
                w_proto = 0.72 + 0.16 * ramp
                verified_boost = np.where(
                    verified_best >= chunk_req_auto,
                    w_proto * verified_best + (1.0 - w_proto) * centroid_scores,
                    -np.inf,
                )
                indiv_scores = np.maximum(indiv_scores, verified_boost)

            scores = np.where(is_group_mask[None, :], best, indiv_scores)
            winners = np.argmax(scores, axis=1)
            indices = np.arange(len(valid_rows))
            first = scores[indices, winners]
            scores[indices, winners] = -np.inf
            margins = first - scores.max(axis=1) if len(active_pids) > 1 else np.ones(len(valid_rows))
            for idx, r in enumerate(valid_rows):
                top1_pid = active_pids[winners[idx]]
                top1_score = float(first[idx])
                margin = float(margins[idx])
                scored.append(
                    {
                        "face_id": int(r["id"]),
                        "media_id": int(r["media_id"]),
                        "prior": (r["person_id"], r["match_state"], r["match_score"], r["margin_score"]),
                        "row_space": r["embedding_space"],
                        "quality_pass": bool(r["quality_pass"]),
                        "top1_pid": top1_pid,
                        "top1_score": round(top1_score, 4),
                        "margin": round(margin, 4),
                        "final_state": "unassigned",
                        "final_pid": None,
                    }
                )

            if on_progress is not None:
                on_progress(min(progress_offset + processed_part, grand_total), grand_total, "일괄 매칭 유사도 계산 중...")

    if not scored:
        return

    def _required_auto_for(item: dict[str, Any]) -> float:
        base = (
            policy.auto_threshold
            if item["quality_pass"]
            else min(0.95, policy.auto_threshold + policy.low_quality_buffer)
        )
        if len(active_pids) == 1:
            return max(base, policy.single_identity_auto_floor)
        return base

    for item in scored:
        pid = item["top1_pid"]
        if pid in group_pids:
            continue
        req_auto = _required_auto_for(item)
        has_strong_margin = len(active_pids) == 1 or item["margin"] >= policy.strong_margin_floor
        if policy.auto_confirm_enabled and item["top1_score"] >= req_auto and has_strong_margin:
            key = (item["media_id"], pid)
            strong_counts[key] = strong_counts.get(key, 0) + 1

    multi_cut_pairs: set[tuple[int, int]] = {
        key for key, cnt in strong_counts.items() if cnt >= 3
    }
    two_match_mids = sorted(
        {mid for (mid, _pid), cnt in strong_counts.items() if cnt == 2}
    )
    collage_mids: set[int] = set()
    if two_match_mids and entity_type == "person":
        with db.read() as conn:
            for i in range(0, len(two_match_mids), 500):
                batch = two_match_mids[i : i + 500]
                ph = ",".join("?" for _ in batch)
                for r in conn.execute(
                    f"SELECT id, filename FROM media_items WHERE id IN ({ph})",
                    batch,
                ).fetchall():
                    fn = str(r["filename"] or "").lower()
                    if "collage" in fn or "콜라주" in fn:
                        collage_mids.add(int(r["id"]))

    scored.sort(
        key=lambda x: (
            1
            if (
                policy.auto_confirm_enabled
                and x["top1_score"] >= _required_auto_for(x)
                and (len(active_pids) == 1 or x["margin"] >= policy.margin_threshold)
            )
            else 0,
            x["top1_score"],
        ),
        reverse=True,
    )
    claimed_in_media: dict[int, set[int]] = {
        mid: set(pids) for mid, pids in locked_media_people.items()
    }

    for item in scored:
        mid = item["media_id"]
        pid = item["top1_pid"]
        sc = item["top1_score"]
        mg = item["margin"]
        is_group = pid in group_pids
        required_auto = _required_auto_for(item)
        meets_auto = (
            policy.auto_confirm_enabled
            and sc >= required_auto
            and (len(active_pids) == 1 or mg >= policy.margin_threshold)
        )
        has_strong_margin = len(active_pids) == 1 or mg >= policy.strong_margin_floor
        allow_same_photo = is_group or (
            entity_type == "person"
            and meets_auto
            and has_strong_margin
            and ((mid, pid) in multi_cut_pairs or mid in collage_mids)
        )
        already_in_photo = (not allow_same_photo) and (pid in claimed_in_media.get(mid, set()))
        item["allow_same_photo"] = allow_same_photo

        if not already_in_photo and meets_auto:
            item["final_state"] = "auto_confirmed"
            item["final_pid"] = pid
            if not is_group:
                claimed_in_media.setdefault(mid, set()).add(pid)
        elif not already_in_photo and sc >= policy.review_threshold:
            item["final_state"] = "needs_review"
            item["final_pid"] = pid
        else:
            item["final_state"] = "unassigned"
            item["final_pid"] = None

    changed = [
        it for it in scored
        if it["prior"] != (it["final_pid"], it["final_state"], it["top1_score"], it["margin"])
    ]
    if not changed:
        return

    changes_by_media: dict[int, list[dict[str, Any]]] = {}
    for it in changed:
        changes_by_media.setdefault(it["media_id"], []).append(it)

    media_ids_sorted = sorted(changes_by_media.keys())
    media_chunk_size = 100
    for offset in range(0, len(media_ids_sorted), media_chunk_size):
        batch_mids = media_ids_sorted[offset : offset + media_chunk_size]
        batch_params: list[tuple[Any, ...]] = []
        batch_tag_mids: list[int] = []
        for mid in batch_mids:
            items_for_mid = changes_by_media[mid]
            items_for_mid.sort(key=lambda x: 1 if x["final_state"] == "auto_confirmed" else 0)
            needs_tag_sync = False
            for it in items_for_mid:
                allow_same_photo_flag = 1 if (it["final_pid"] is not None and it.get("allow_same_photo")) else 0
                batch_params.append(
                    (
                        it["final_pid"],
                        it["final_state"],
                        it["top1_score"],
                        it["margin"],
                        it["face_id"],
                        entity_type,
                        it["row_space"],
                        *it["prior"],
                        allow_same_photo_flag,
                        it["final_pid"],
                        it["media_id"],
                        it["final_pid"],
                    )
                )
                if "auto_confirmed" in (it["prior"][1], it["final_state"]):
                    needs_tag_sync = True
            if needs_tag_sync:
                batch_tag_mids.append(mid)

        domains = ("faces", "tags", "media") if batch_tag_mids else ("faces",)
        with db.write(domains=domains) as conn:
            # Revalidate active model inside write transaction to eliminate model-switch commit races
            model_key = "face_model_id" if entity_type == "person" else "pet_model_id"
            cur_row = conn.execute(
                "SELECT value_json FROM app_settings WHERE key = ?", (model_key,)
            ).fetchone()
            if cur_row is not None:
                import json as _json

                cur_mid = _json.loads(cur_row["value_json"])
                cur_space = embedding_space_for_model(
                    "face" if entity_type == "person" else "pet", str(cur_mid)
                )
                if cur_space != active_space:
                    return

            conn.executemany(
                """
                UPDATE face_detections
                SET person_id = ?, match_state = ?, match_score = ?, margin_score = ?
                WHERE id = ?
                  AND COALESCE(entity_type, 'person') = ?
                  AND embedding_space IS ?
                  AND person_id IS ? AND match_state = ?
                  AND match_score IS ? AND margin_score IS ?
                  AND (? = 1 OR ? IS NULL OR NOT EXISTS (
                      SELECT 1 FROM face_detections AS locked
                      WHERE locked.media_id = ? AND locked.person_id = ?
                        AND locked.match_state = 'user_confirmed'
                  ))
                """,
                batch_params,
            )
            for mid in batch_tag_mids:
                conn.execute(
                    "DELETE FROM media_tags WHERE media_id = ? AND source = 'person'",
                    (mid,),
                )
                # Rebuild tags across ALL confirmed species on this photo so cross-species tags are preserved
                confirmed_people = conn.execute(
                    """
                    SELECT DISTINCT p.name, MAX(COALESCE(f.match_score, 1.0)) AS conf
                    FROM face_detections f
                    JOIN people p ON p.id = f.person_id
                    WHERE f.media_id = ? AND f.match_state IN ('auto_confirmed', 'user_confirmed')
                    GROUP BY p.id
                    """,
                    (mid,),
                ).fetchall()
                for cp in confirmed_people:
                    db.attach_tag(conn, mid, cp["name"], "person", "person", float(cp["conf"]))
                db.refresh_fts_for_media(conn, mid)
        if offset + media_chunk_size < len(media_ids_sorted):
            time.sleep(0.005)


_FACE_ENGINE: FaceEngine | None = None
_FACE_ENGINE_LOCK = threading.Lock()


def get_face_engine() -> FaceEngine:
    global _FACE_ENGINE
    if _FACE_ENGINE is None:
        with _FACE_ENGINE_LOCK:
            if _FACE_ENGINE is None:
                _FACE_ENGINE = FaceEngine()
    return _FACE_ENGINE
