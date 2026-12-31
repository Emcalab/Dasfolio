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

from .db import Database, utcnow_iso
from .face_directory import CANDIDATE_LIMIT, MOBILE_VISIBLE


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


def find_existing_person_id(conn: Any, name: str) -> int | None:
    """Case- and NFC-insensitive lookup for an existing visible person by name."""
    target = normalize_person_name(name).casefold()
    if not target:
        return None
    for row in conn.execute("SELECT id, name FROM people WHERE hidden = 0 ORDER BY id ASC").fetchall():
        if normalize_person_name(row["name"]).casefold() == target:
            return int(row["id"])
    return None


def deduplicate_same_name_people(db: Database) -> int:
    """Merge any duplicate people rows that share the same normalized name (prevents 0% Re-ID margin)."""
    with db.read() as conn:
        rows = [
            dict(r)
            for r in conn.execute(
                """
                SELECT p.id, p.name, p.cover_face_id,
                       (SELECT COUNT(*) FROM face_detections f WHERE f.person_id = p.id) AS face_cnt
                FROM people p
                WHERE p.hidden = 0
                ORDER BY face_cnt DESC, p.id ASC
                """
            ).fetchall()
        ]

    groups: dict[str, list[dict[str, Any]]] = {}
    for r in rows:
        key = normalize_person_name(r["name"]).casefold()
        if not key:
            continue
        groups.setdefault(key, []).append(r)

    merged_count = 0
    affected_media_ids: set[int] = set()
    now = utcnow_iso()

    with db.write() as conn:
        for grp in groups.values():
            if len(grp) < 2:
                continue
            # A user may have renamed a candidate since the read snapshot.
            if any(not conn.execute("SELECT 1 FROM people WHERE id=? AND name=? AND hidden=0",
                                    (r["id"], r["name"])).fetchone() for r in grp):
                continue
            primary = grp[0]
            primary_id = int(primary["id"])
            primary_name = normalize_person_name(primary["name"])
            if primary["name"] != primary_name:
                conn.execute(
                    "UPDATE people SET name = ?, updated_at = ? WHERE id = ?",
                    (primary_name, now, primary_id),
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
    """Detect non-group people whose confirmed faces/prototypes strongly indicate multiple distinct people.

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
                    f"SELECT id FROM people WHERE id IN ({ph}) AND hidden = 0 AND COALESCE(is_group, 0) = 0",
                    batch,
                ).fetchall()
            )
    else:
        candidate_pids = [
            int(r["id"])
            for r in conn.execute(
                "SELECT id FROM people WHERE hidden = 0 AND COALESCE(is_group, 0) = 0"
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
) -> tuple[dict[int, list[tuple[Any, np.ndarray]]], int | None]:
    """Group rows with finite, non-zero 1-D embeddings by dimension and return dominant dim."""
    by_dim: dict[int, list[tuple[Any, np.ndarray]]] = {}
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
        by_dim.setdefault(int(vec.size), []).append((r, vec / norm))
    if not by_dim:
        return {}, None
    dominant_dim = max(by_dim.keys(), key=lambda d: len(by_dim[d]))
    return by_dim, dominant_dim


def _score_person_prototypes(
    valid_entries: list[tuple[Any, np.ndarray]],
    *,
    is_group: bool,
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
        is_out = (not is_group) and (not dismissed) and n >= 3 and c_sim < 0.30 and n_sim < 0.35
        scores[fid] = (round(c_sim, 4), round(n_sim, 4), is_out)
    return scores


def count_prototype_outliers(
    conn: Any,
    person_ids: list[int] | None = None,
) -> dict[int, int]:
    """Count suspected misassigned (outlier) prototypes for non-group people.

    A prototype on a non-group person with >= 3 visible valid prototypes is flagged as an outlier
    when both its leave-one-out centroid similarity (< 0.30) and its nearest-neighbor similarity
    to any other prototype of that person (< 0.35) are very low.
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
                    f"SELECT id FROM people WHERE id IN ({ph}) AND hidden = 0 AND COALESCE(is_group, 0) = 0",
                    batch,
                ).fetchall()
            )
    else:
        candidate_pids = [
            int(r["id"])
            for r in conn.execute(
                "SELECT id FROM people WHERE hidden = 0 AND COALESCE(is_group, 0) = 0"
            ).fetchall()
        ]
    if not candidate_pids:
        return {}

    rows_by_pid: dict[int, list[Any]] = {}
    for i in range(0, len(candidate_pids), chunk_size):
        batch = candidate_pids[i : i + chunk_size]
        ph = ",".join("?" for _ in batch)
        for r in conn.execute(
            f"""
            SELECT fp.person_id, fp.face_id, COALESCE(fp.outlier_dismissed, 0) AS outlier_dismissed, f.embedding_blob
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
        scores = _score_person_prototypes(by_dim[dom], is_group=False)
        n_outliers = sum(1 for _c, _n, is_out in scores.values() if is_out)
        if n_outliers > 0:
            counts[pid] = n_outliers
    return counts


def inspect_person_prototypes(conn: Any, person_id: int) -> dict[str, Any] | None:
    """Inspect all visible prototypes of a person with cohesion scores, outlier flags, and closest other person."""
    person_row = conn.execute(
        "SELECT id, name, COALESCE(is_group, 0) AS is_group, cover_face_id FROM people WHERE id = ? AND hidden = 0",
        (int(person_id),),
    ).fetchone()
    if not person_row:
        return None
    is_group = bool(person_row["is_group"])
    cover_face_id = person_row["cover_face_id"]

    proto_rows = conn.execute(
        """
        SELECT fp.face_id, fp.is_primary, COALESCE(fp.outlier_dismissed, 0) AS outlier_dismissed, fp.created_at AS added_at,
               f.media_id, f.det_score, f.blur_score, f.pose_yaw, f.embedding_blob,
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
    score_by_fid = _score_person_prototypes(valid_entries, is_group=is_group)
    vec_by_fid = {int(r["face_id"]): v for r, v in valid_entries}
    dismissed_fids = {int(r["face_id"]) for r in proto_rows if bool(r["outlier_dismissed"])}

    # For unconfirmed low-cohesion or outlier prototypes, find the closest OTHER registered person
    low_fids = [
        fid for fid, (c_sim, _n_sim, is_out) in score_by_fid.items()
        if fid not in dismissed_fids and (is_out or (not is_group and c_sim is not None and c_sim < 0.45))
    ]
    suggestion_by_fid: dict[int, tuple[int, str, float]] = {}
    if low_fids and dom is not None:
        other_rows = conn.execute(
            """
            SELECT p.id AS person_id, p.name AS person_name, f.embedding_blob
            FROM face_prototypes fp
            JOIN people p ON p.id = fp.person_id
            JOIN face_detections f ON f.id = fp.face_id
            JOIN media_items m ON m.id = f.media_id
            WHERE p.id != ? AND p.hidden = 0
              AND f.embedding_blob IS NOT NULL
              AND m.is_missing = 0 AND m.hidden = 0
            """,
            (int(person_id),),
        ).fetchall()
        other_vecs: list[np.ndarray] = []
        other_meta: list[tuple[int, str]] = []
        for r in other_rows:
            blob = r["embedding_blob"]
            if not blob or len(blob) != dom * 4:
                continue
            try:
                v = blob_to_embedding(blob)
            except Exception:
                continue
            if v.ndim != 1 or v.size != dom or not bool(np.all(np.isfinite(v))):
                continue
            nrm = float(np.linalg.norm(v))
            if not (np.isfinite(nrm) and nrm > 1e-8):
                continue
            other_vecs.append(v / nrm)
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
                if best_sim >= 0.35 and best_sim > base_sim + 0.08:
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
    frontality = max(0.0, 1.0 - min(1.0, abs(float(row.get("pose_yaw") or 0.0))))
    size_bonus = min(1.0, (float(row.get("bbox_w") or 0.0) * float(row.get("bbox_h") or 0.0)) * 20.0)
    return det * 0.35 + blur * 0.25 + frontality * 0.25 + size_bonus * 0.15


def build_representative_face_proposals(
    db: Database,
    sim_threshold: float = 0.56,
    max_proposals: int = 40,
    *, mobile: bool = False,
) -> list[dict[str, Any]]:
    """
    Cluster unassigned high-quality faces using vectorized cosine similarity graph
    and propose the best representative face for each cluster, sorted by cluster size.
    """
    with db.read() as conn:
        visible = MOBILE_VISIBLE if mobile else "m.is_missing = 0 AND m.hidden = 0"
        raw_rows = [
            dict(r)
            for r in conn.execute(
                f"""
                SELECT f.id, f.media_id, f.bbox_x, f.bbox_y, f.bbox_w, f.bbox_h,
                       f.det_score, f.blur_score, f.pose_yaw, f.quality_pass, f.embedding_blob,
                       m.filename, m.file_size, m.captured_at
                FROM face_detections f
                JOIN media_items m ON m.id = f.media_id
                WHERE f.match_state = 'unassigned'
                  AND f.person_id IS NULL
                  AND f.embedding_blob IS NOT NULL
                  AND {visible}
                ORDER BY f.quality_pass DESC, f.det_score DESC, f.id
                LIMIT {CANDIDATE_LIMIT}
                """
            ).fetchall()
        ]

    if not raw_rows:
        return []

    # Keep exact copies for group actions without counting them as separate samples.
    copy_ids: dict[tuple, list[int]] = {}
    rows: list[dict[str, Any]] = []
    for r in raw_rows:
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

    if not rows:
        return []

    # Build L2-normalized embedding matrix
    embs = np.stack([blob_to_embedding(r["embedding_blob"]) for r in rows], axis=0)
    norms = np.linalg.norm(embs, axis=1, keepdims=True)
    embs = embs / np.maximum(norms, 1e-8)

    n = len(rows)
    # Greedy high-purity leader-follower clustering (prevents chain-drift across distinct people!)
    # Seed order: highest quality faces first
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

        # Refine centroid once and verify each member against the centroid for extra purity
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

    # Merge closely-related sub-clusters of the same person (prevents repetitive duplicate proposals)
    merge_thresh = max(0.48, sim_threshold - 0.05)
    merged_groups: list[dict[str, Any]] = []
    # Compare all current leaders in one operation; keep greedy order and first-tie wins.
    leaders = np.empty_like(embs)
    for rc in raw_clusters:
        size = len(merged_groups)
        best_target = None
        if size:
            scores = leaders[:size] @ rc["centroid"]
            best = int(np.argmax(scores))
            # Recheck close scores with the original dot product at the decision boundary.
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


def run_high_precision_reid(
    db: Database,
    auto_threshold: float = 0.65,
    review_threshold: float = 0.45,
    margin_threshold: float = 0.08,
    on_progress: Callable[[int, int, str], None] | None = None,
) -> dict[str, int]:
    # Serialize background and manual passes without blocking registration writes.
    with db.reid_lock:
        return _match_faces(db, auto_threshold, review_threshold, margin_threshold, on_progress)


def _match_faces(
    db: Database,
    auto_threshold: float = 0.65,
    review_threshold: float = 0.45,
    margin_threshold: float = 0.08,
    on_progress: Callable[[int, int, str], None] | None = None,
) -> dict[str, int]:
    """
    High-precision Multi-Prototype Face Re-ID:
    1) Uses all registered representative prototypes per person (0.72 * max_proto + 0.28 * centroid)
    2) Checks Top-1 vs Top-2 similarity margin to prevent confusing look-alikes
    3) Enforces same-photo mutual exclusion (one person cannot match two faces in the same photo)
    4) Splits matches into 3 bands: auto_confirmed / needs_review / unassigned
    """
    # Always merge duplicate same-name people first so identical people never cancel out Top-1/Top-2 margin!
    deduplicate_same_name_people(db)
    effective_review_threshold = min(review_threshold, max(0.35, auto_threshold - 0.08))

    with db.read() as conn:
        people_rows = [
            dict(r)
            for r in conn.execute(
                "SELECT id, name, COALESCE(is_group, 0) AS is_group FROM people WHERE hidden = 0"
            ).fetchall()
        ]
        if not people_rows:
            return {"auto_confirmed": 0, "needs_review": 0, "unassigned": 0}

        proto_rows = conn.execute(
            """
            SELECT fp.person_id, COALESCE(fp.outlier_dismissed, 0) AS outlier_dismissed, f.embedding_blob
            FROM face_prototypes fp
            JOIN face_detections f ON f.id = fp.face_id
            WHERE f.embedding_blob IS NOT NULL
            """
        ).fetchall()

        # Fallback: also include user_confirmed faces for people who have no explicit prototypes
        confirmed_rows = conn.execute(
            """
            SELECT person_id, embedding_blob
            FROM face_detections
            WHERE person_id IS NOT NULL AND match_state = 'user_confirmed' AND embedding_blob IS NOT NULL
            """
        ).fetchall()

        total_faces = int(
            conn.execute(
                """
                SELECT COUNT(*)
                FROM face_detections
                WHERE match_state IN ('unassigned', 'auto_confirmed', 'needs_review')
                  AND embedding_blob IS NOT NULL
                """
            ).fetchone()[0]
        )

        # Also track people already user_confirmed in each media_id for mutual exclusion
        locked_media_people: dict[int, set[int]] = {}
        strong_counts: dict[tuple[int, int], int] = {}
        for r in conn.execute(
            """
            SELECT media_id, person_id FROM face_detections
            WHERE person_id IS NOT NULL AND match_state = 'user_confirmed'
            """
        ).fetchall():
            mid_i = int(r["media_id"])
            pid_i = int(r["person_id"])
            locked_media_people.setdefault(mid_i, set()).add(pid_i)
            strong_counts[(mid_i, pid_i)] = strong_counts.get((mid_i, pid_i), 0) + 1

    if total_faces == 0:
        return {"auto_confirmed": 0, "needs_review": 0, "unassigned": 0}

    person_names = {int(p["id"]): str(p["name"]) for p in people_rows}
    group_pids = {int(p["id"]) for p in people_rows if int(p.get("is_group") or 0) == 1}
    person_vecs: dict[int, list[np.ndarray]] = {}
    person_verified_flags: dict[int, list[bool]] = {}
    for r in proto_rows:
        pid = int(r["person_id"])
        if pid in person_names:
            person_vecs.setdefault(pid, []).append(blob_to_embedding(r["embedding_blob"]))
            person_verified_flags.setdefault(pid, []).append(bool(r["outlier_dismissed"]))
    for r in confirmed_rows:
        pid = int(r["person_id"])
        if pid in person_names and pid not in person_vecs:
            person_vecs.setdefault(pid, []).append(blob_to_embedding(r["embedding_blob"]))
            person_verified_flags.setdefault(pid, []).append(False)

    active_pids = [pid for pid, vecs in person_vecs.items() if vecs]
    if not active_pids:
        return {"auto_confirmed": 0, "needs_review": 0, "unassigned": 0}

    # Precompute prototype matrices and centroids per person
    proto_mats: dict[int, np.ndarray] = {}
    centroids: dict[int, np.ndarray] = {}
    for pid in active_pids:
        mat = np.stack(person_vecs[pid], axis=0)
        mat = mat / np.maximum(np.linalg.norm(mat, axis=1, keepdims=True), 1e-8)
        proto_mats[pid] = mat
        c = np.mean(mat, axis=0)
        cn = float(np.linalg.norm(c))
        centroids[pid] = c / cn if cn > 1e-8 else c

    # Stream target faces in bounded batches so 200k+ face libraries never load 400MB+ of blobs at once.
    if on_progress is not None:
        on_progress(0, total_faces, "인물 일괄 매칭 유사도 계산 중...")

    scored: list[dict[str, Any]] = []
    # Group prototype columns by person, then reduce each group in one pass.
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
    processed_faces = 0

    with db.read() as conn:
        cur = conn.execute(
            """
            SELECT id, media_id, quality_pass, person_id, match_state, match_score, margin_score, embedding_blob
            FROM face_detections
            WHERE match_state IN ('unassigned', 'auto_confirmed', 'needs_review')
              AND embedding_blob IS NOT NULL
            """
        )
        while True:
            chunk = cur.fetchmany(batch_size)
            if not chunk:
                break
            vectors = np.stack([np.frombuffer(r["embedding_blob"], dtype=np.float32) for r in chunk])
            vectors /= np.maximum(np.linalg.norm(vectors, axis=1, keepdims=True), 1e-8)
            proto_sims = vectors @ prototypes.T
            best = np.maximum.reduceat(proto_sims, starts, axis=1).astype(np.float64)
            centroid_scores = (vectors @ centers.T).astype(np.float64)
            indiv_scores = 0.72 * best + 0.28 * centroid_scores
            if has_verified_protos:
                # For user-verified distinct appearances (e.g. different age, sunglasses, side angle),
                # smoothly reduce global centroid dilution ONLY for high-confidence, quality-gated matches
                # (>= max(required_auto, 0.70)) so marginal matches never erode another person's Top-1 margin.
                verified_sims = np.where(
                    verified_proto_mask[None, :],
                    proto_sims,
                    np.float32(-np.inf),
                )
                verified_best = np.maximum.reduceat(verified_sims, starts, axis=1).astype(np.float64)
                chunk_req_auto = np.array(
                    [
                        max(auto_threshold if r["quality_pass"] else min(0.95, auto_threshold + 0.07), 0.70)
                        for r in chunk
                    ],
                    dtype=np.float64,
                )[:, None]
                # Smooth ramp from 0.72/0.28 at chunk_req_auto up to 0.88/0.12 at chunk_req_auto + 0.06
                ramp = np.clip((verified_best - chunk_req_auto) / 0.06, 0.0, 1.0)
                w_proto = 0.72 + 0.16 * ramp
                verified_boost = np.where(
                    verified_best >= chunk_req_auto,
                    w_proto * verified_best + (1.0 - w_proto) * centroid_scores,
                    -np.inf,
                )
                indiv_scores = np.maximum(indiv_scores, verified_boost)
            # Group labels (e.g. company/school cohorts) match purely on closest prototype
            # so adding many distinct people never dilutes the centroid score.
            scores = np.where(is_group_mask[None, :], best, indiv_scores)
            winners = np.argmax(scores, axis=1)
            indices = np.arange(len(chunk))
            first = scores[indices, winners]
            scores[indices, winners] = -np.inf
            margins = first - scores.max(axis=1) if len(active_pids) > 1 else np.ones(len(chunk))
            for idx, r in enumerate(chunk):
                top1_pid = active_pids[winners[idx]]
                top1_score = float(first[idx])
                margin = float(margins[idx])
                scored.append(
                    {
                        "face_id": int(r["id"]),
                        "media_id": int(r["media_id"]),
                        "prior": (r["person_id"], r["match_state"], r["match_score"], r["margin_score"]),
                        "quality_pass": bool(r["quality_pass"]),
                        "top1_pid": top1_pid,
                        "top1_score": round(top1_score, 4),
                        "margin": round(margin, 4),
                        "final_state": "unassigned",
                        "final_pid": None,
                    }
                )

            processed_faces += len(chunk)
            if on_progress is not None:
                on_progress(min(processed_faces, total_faces), total_faces, "인물 일괄 매칭 유사도 계산 중...")

    if not scored:
        return {"auto_confirmed": 0, "needs_review": 0, "unassigned": 0}

    # Apply 3-tier threshold + same-photo mutual exclusion
    # Detect multi-frame collages / photo-booth strips where the SAME person legitimately
    # appears multiple times in one image, while keeping mutual exclusion strict for normal
    # 2-person photos (including look-alike siblings/twins) and weak review candidates.
    strong_margin_floor = max(margin_threshold + 0.07, 0.15)
    for item in scored:
        pid = item["top1_pid"]
        if pid in group_pids:
            continue
        required_auto = auto_threshold if item["quality_pass"] else min(0.95, auto_threshold + 0.07)
        has_strong_margin = len(active_pids) == 1 or item["margin"] >= strong_margin_floor
        if item["top1_score"] >= required_auto and has_strong_margin:
            key = (item["media_id"], pid)
            strong_counts[key] = strong_counts.get(key, 0) + 1

    multi_cut_pairs: set[tuple[int, int]] = {
        key for key, cnt in strong_counts.items() if cnt >= 3
    }
    two_match_mids = sorted(
        {mid for (mid, _pid), cnt in strong_counts.items() if cnt == 2}
    )
    collage_mids: set[int] = set()
    if two_match_mids:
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

    # Sort auto-eligible faces ahead of review-only faces, then highest score first so
    # an auto-confirmed winner always claims the person before a lower-quality review candidate.
    scored.sort(
        key=lambda x: (
            1
            if (
                x["top1_score"] >= (auto_threshold if x["quality_pass"] else min(0.95, auto_threshold + 0.07))
                and (len(active_pids) == 1 or x["margin"] >= margin_threshold)
            )
            else 0,
            x["top1_score"],
        ),
        reverse=True,
    )
    claimed_in_media: dict[int, set[int]] = {
        mid: set(pids) for mid, pids in locked_media_people.items()
    }

    auto_cnt = 0
    review_cnt = 0
    unassigned_cnt = 0

    for item in scored:
        mid = item["media_id"]
        pid = item["top1_pid"]
        sc = item["top1_score"]
        mg = item["margin"]
        is_group = pid in group_pids
        # Low-quality faces (blur/angle/small) require a modest +0.07 buffer instead of
        # being permanently trapped in needs_review even at 80-98% similarity.
        required_auto = auto_threshold if item["quality_pass"] else min(0.95, auto_threshold + 0.07)
        meets_auto = sc >= required_auto and (len(active_pids) == 1 or mg >= margin_threshold)
        has_strong_margin = len(active_pids) == 1 or mg >= strong_margin_floor
        # Non-group same-photo exemption applies ONLY to individually auto-eligible strong-margin
        # faces inside verified collage or >=3-cut multi-frame images — never to weak review faces.
        allow_same_photo = is_group or (
            meets_auto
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
            auto_cnt += 1
        elif not already_in_photo and sc >= effective_review_threshold:
            item["final_state"] = "needs_review"
            item["final_pid"] = pid
            review_cnt += 1
        else:
            item["final_state"] = "unassigned"
            item["final_pid"] = None
            unassigned_cnt += 1

    # Commit updates and sync person tags on affected media_items
    # Only confirmed assignments contribute person tags. A review score change
    # still updates the face but should not rebuild the photo's search index.
    changed = [
        it for it in scored
        if it["prior"] != (it["final_pid"], it["final_state"], it["top1_score"], it["margin"])
    ]
    affected_media_ids = {
        it["media_id"] for it in changed
        if "auto_confirmed" in (it["prior"][1], it["final_state"])
    }
    if on_progress is not None:
        on_progress(total_faces, total_faces, "인물 일괄 매칭 결과 DB 반영 중...")
    # Group all changed faces by media_id so every photo's face revocations, new winners,
    # person tags, and FTS search index commit atomically together in small media batches.
    changes_by_media: dict[int, list[dict[str, Any]]] = {}
    for it in changed:
        changes_by_media.setdefault(it["media_id"], []).append(it)

    media_ids_sorted = sorted(changes_by_media.keys())
    media_chunk_size = 100
    for offset in range(0, len(media_ids_sorted), media_chunk_size):
        batch_mids = media_ids_sorted[offset:offset + media_chunk_size]
        batch_params: list[tuple[Any, ...]] = []
        batch_tag_mids: list[int] = []
        for mid in batch_mids:
            items_for_mid = changes_by_media[mid]
            # Apply revocations / non-auto changes before new auto_confirmed winners within the photo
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
            conn.executemany(
                """
                UPDATE face_detections
                SET person_id = ?, match_state = ?, match_score = ?, margin_score = ?
                WHERE id = ? AND person_id IS ? AND match_state = ?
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

    # Report accurate persisted counts rather than pre-SQL optimistic predictions
    with db.read() as conn:
        persisted = {
            str(r["match_state"]): int(r["cnt"])
            for r in conn.execute(
                """
                SELECT match_state, COUNT(*) AS cnt
                FROM face_detections
                WHERE match_state IN ('auto_confirmed', 'needs_review', 'unassigned')
                  AND embedding_blob IS NOT NULL
                GROUP BY match_state
                """
            ).fetchall()
        }

    return {
        "auto_confirmed": persisted.get("auto_confirmed", 0),
        "needs_review": persisted.get("needs_review", 0),
        "unassigned": persisted.get("unassigned", 0),
    }


_FACE_ENGINE: FaceEngine | None = None
_FACE_ENGINE_LOCK = threading.Lock()


def get_face_engine() -> FaceEngine:
    global _FACE_ENGINE
    if _FACE_ENGINE is None:
        with _FACE_ENGINE_LOCK:
            if _FACE_ENGINE is None:
                _FACE_ENGINE = FaceEngine()
    return _FACE_ENGINE
