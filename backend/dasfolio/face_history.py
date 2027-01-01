"""Audit history and safe one-click undo for Face Re-ID & People actions."""

from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from typing import Any


def utcnow_iso() -> str:
    return datetime.now(timezone.utc).isoformat()

FACE_HISTORY_SCHEMA = """
CREATE TABLE IF NOT EXISTS face_action_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action_type TEXT NOT NULL,
    person_id INTEGER,
    person_name TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    primary_face_id INTEGER,
    primary_media_id INTEGER,
    face_count INTEGER NOT NULL DEFAULT 1,
    before_json TEXT NOT NULL,
    undone_at TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_face_action_history_created
    ON face_action_history(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_face_action_history_person
    ON face_action_history(person_id, created_at DESC);
"""


def backfill_existing_prototypes(conn: sqlite3.Connection) -> int:
    """One-time migration: expose pre-existing user prototypes in face_action_history."""
    rows = conn.execute(
        """
        SELECT fp.person_id, COALESCE(p.name, '') AS person_name,
               fp.face_id, f.media_id, fp.created_at
        FROM face_prototypes fp
        LEFT JOIN people p ON p.id = fp.person_id
        LEFT JOIN face_detections f ON f.id = fp.face_id
        ORDER BY fp.created_at ASC, fp.id ASC
        """
    ).fetchall()
    inserted = 0
    for r in rows:
        fid = int(r["face_id"])
        mid = int(r["media_id"]) if r["media_id"] is not None else None
        pid = int(r["person_id"])
        pname = str(r["person_name"] or "")
        before = {
            "faces": [
                {
                    "id": fid,
                    "media_id": mid,
                    "person_id": None,
                    "match_state": "unassigned",
                    "match_score": None,
                    "margin_score": None,
                    "prototype_person_ids": [],
                }
            ],
            "created_person_id": None,
            "backfill": True,
        }
        conn.execute(
            """
            INSERT INTO face_action_history (
                action_type, person_id, person_name, summary,
                primary_face_id, primary_media_id, face_count,
                before_json, undone_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, NULL, ?)
            """,
            (
                "label",
                pid,
                pname,
                f"'{pname}' 대표 얼굴 지정",
                fid,
                mid,
                json.dumps(before, ensure_ascii=False),
                str(r["created_at"] or utcnow_iso()),
            ),
        )
        inserted += 1
    return inserted


def snapshot_faces_before(conn: sqlite3.Connection, face_ids: list[int]) -> list[dict[str, Any]]:
    """Capture exact pre-mutation state of face_detections and face_prototypes."""
    if not face_ids:
        return []
    seen: set[int] = set()
    ordered_ids: list[int] = []
    for raw in face_ids:
        fid = int(raw)
        if fid not in seen:
            seen.add(fid)
            ordered_ids.append(fid)

    ph = ",".join("?" for _ in ordered_ids)
    face_rows = {
        int(r["id"]): dict(r)
        for r in conn.execute(
            f"""
            SELECT id, media_id, COALESCE(entity_type, 'person') AS entity_type,
                   person_id, match_state, match_score, margin_score, embedding_space
            FROM face_detections
            WHERE id IN ({ph})
            """,
            ordered_ids,
        ).fetchall()
    }
    proto_map: dict[int, list[int]] = {}
    proto_rows_map: dict[int, list[dict[str, Any]]] = {}
    for r in conn.execute(
        f"SELECT face_id, person_id, is_primary, added_by, COALESCE(outlier_dismissed, 0) AS outlier_dismissed, created_at FROM face_prototypes WHERE face_id IN ({ph})",
        ordered_ids,
    ).fetchall():
        fid = int(r["face_id"])
        proto_map.setdefault(fid, []).append(int(r["person_id"]))
        proto_rows_map.setdefault(fid, []).append(
            {
                "person_id": int(r["person_id"]),
                "is_primary": int(r["is_primary"] or 0),
                "added_by": str(r["added_by"] or "user"),
                "outlier_dismissed": int(r["outlier_dismissed"] or 0),
                "created_at": str(r["created_at"] or ""),
            }
        )

    cover_map: dict[int, list[int]] = {}
    for r in conn.execute(
        f"SELECT id, cover_face_id FROM people WHERE cover_face_id IN ({ph})",
        ordered_ids,
    ).fetchall():
        cover_map.setdefault(int(r["cover_face_id"]), []).append(int(r["id"]))

    snaps: list[dict[str, Any]] = []
    for fid in ordered_ids:
        fr = face_rows.get(fid)
        if not fr:
            continue
        snaps.append(
            {
                "id": fid,
                "media_id": int(fr["media_id"]),
                "entity_type": str(fr.get("entity_type") or "person"),
                "embedding_space": fr.get("embedding_space"),
                "person_id": int(fr["person_id"]) if fr["person_id"] is not None else None,
                "match_state": str(fr["match_state"]),
                "match_score": float(fr["match_score"]) if fr["match_score"] is not None else None,
                "margin_score": float(fr["margin_score"]) if fr["margin_score"] is not None else None,
                "prototype_person_ids": proto_map.get(fid, []),
                "prototype_rows": proto_rows_map.get(fid, []),
                "cover_person_ids": cover_map.get(fid, []),
            }
        )
    return snaps


def record_face_action(
    conn: sqlite3.Connection,
    *,
    action_type: str,
    person_id: int | None,
    person_name: str,
    summary: str,
    before: dict[str, Any],
    primary_face_id: int | None = None,
    primary_media_id: int | None = None,
    face_count: int = 1,
    created_at: str | None = None,
) -> int:
    cur = conn.execute(
        """
        INSERT INTO face_action_history (
            action_type, person_id, person_name, summary,
            primary_face_id, primary_media_id, face_count,
            before_json, undone_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
        """,
        (
            action_type,
            person_id,
            person_name,
            summary,
            primary_face_id,
            primary_media_id,
            int(face_count),
            json.dumps(before, ensure_ascii=False),
            created_at or utcnow_iso(),
        ),
    )
    return int(cur.lastrowid)


def list_face_history(
    conn: sqlite3.Connection,
    *,
    limit: int = 100,
    offset: int = 0,
    person_id: int | None = None,
    include_undone: bool = True,
) -> dict[str, Any]:
    clauses: list[str] = []
    params: list[Any] = []
    if person_id is not None:
        clauses.append("h.person_id = ?")
        params.append(int(person_id))
    if not include_undone:
        clauses.append("h.undone_at IS NULL")
    where = ("WHERE " + " AND ".join(clauses)) if clauses else ""

    total = int(
        conn.execute(f"SELECT COUNT(*) FROM face_action_history h {where}", params).fetchone()[0]
    )
    rows = conn.execute(
        f"""
        SELECT h.id, h.action_type, h.person_id,
               COALESCE(p.name, h.person_name) AS current_person_name,
               h.person_name, h.summary, h.primary_face_id, h.primary_media_id,
               h.face_count, h.undone_at, h.created_at,
               m.filename
        FROM face_action_history h
        LEFT JOIN people p ON p.id = h.person_id
        LEFT JOIN media_items m ON m.id = h.primary_media_id
        {where}
        ORDER BY h.created_at DESC, h.id DESC
        LIMIT ? OFFSET ?
        """,
        [*params, int(limit), int(offset)],
    ).fetchall()

    items = []
    for r in rows:
        fid = r["primary_face_id"]
        items.append(
            {
                "id": int(r["id"]),
                "action_type": str(r["action_type"]),
                "person_id": int(r["person_id"]) if r["person_id"] is not None else None,
                "person_name": str(r["current_person_name"] or r["person_name"] or ""),
                "summary": str(r["summary"] or ""),
                "primary_face_id": int(fid) if fid is not None else None,
                "primary_media_id": int(r["primary_media_id"]) if r["primary_media_id"] is not None else None,
                "face_crop_url": f"/api/ai/faces/{int(fid)}/crop" if fid is not None else None,
                "filename": str(r["filename"]) if r["filename"] else None,
                "face_count": int(r["face_count"] or 0),
                "undone_at": str(r["undone_at"]) if r["undone_at"] else None,
                "created_at": str(r["created_at"]),
            }
        )
    return {"items": items, "total": total}


def _repair_person_cover(conn: sqlite3.Connection, person_id: int) -> None:
    row = conn.execute("SELECT id, cover_face_id FROM people WHERE id = ?", (person_id,)).fetchone()
    if not row:
        return
    if row["cover_face_id"] is not None:
        cfid = int(row["cover_face_id"])
        still_belongs = conn.execute(
            "SELECT 1 FROM face_detections WHERE id = ? AND person_id = ?",
            (cfid, person_id),
        ).fetchone()
        if still_belongs:
            return
    replacement = conn.execute(
        """
        SELECT face_id FROM face_prototypes WHERE person_id = ? ORDER BY is_primary DESC, id ASC LIMIT 1
        """,
        (person_id,),
    ).fetchone()
    if not replacement:
        replacement = conn.execute(
            """
            SELECT id AS face_id FROM face_detections
            WHERE person_id = ? AND match_state IN ('user_confirmed', 'auto_confirmed')
            ORDER BY det_score DESC, id ASC LIMIT 1
            """,
            (person_id,),
        ).fetchone()
    new_cover = int(replacement["face_id"]) if replacement else None
    if new_cover == row["cover_face_id"]:
        return
    conn.execute(
        "UPDATE people SET cover_face_id = ?, updated_at = ? WHERE id = ?",
        (new_cover, utcnow_iso(), person_id),
    )


def undo_face_action(
    db: Any,
    conn: sqlite3.Connection,
    history_id: int,
    sync_person_tags_cb: Any,
) -> dict[str, Any]:
    """Atomically revert a recorded face/person action inside an active write transaction."""
    row = conn.execute(
        "SELECT * FROM face_action_history WHERE id = ?", (int(history_id),)
    ).fetchone()
    if not row:
        raise KeyError("작업 내역을 찾을 수 없습니다.")
    if row["undone_at"] is not None:
        raise ValueError("이미 되돌린 작업 내역입니다.")

    action_type = str(row["action_type"])
    before = json.loads(str(row["before_json"] or "{}"))
    now = utcnow_iso()
    affected_mids: set[int] = set()
    affected_pids: set[int] = set()
    if row["person_id"] is not None:
        affected_pids.add(int(row["person_id"]))

    restored_faces = 0
    needs_reid = False
    affected_entity_types: set[str] = set()
    primary_fid = int(row["primary_face_id"]) if row["primary_face_id"] is not None else None
    action_pid = int(row["person_id"]) if row["person_id"] is not None else None

    if action_type == "rename":
        pid = int(before["person_id"])
        old_name = str(before["old_name"])
        from .person_edit import rename_person

        rename_person(db, conn, pid, old_name)
    elif action_type == "group_toggle":
        pid = int(before["person_id"])
        old_is_group = 1 if before.get("old_is_group") else 0
        prow = conn.execute(
            "SELECT COALESCE(entity_type, 'person') AS entity_type FROM people WHERE id = ? AND hidden = 0",
            (pid,),
        ).fetchone()
        if not prow:
            raise KeyError("대상 인물이 이미 삭제되어 되돌릴 수 없습니다.")
        conn.execute(
            "UPDATE people SET is_group = ?, updated_at = ? WHERE id = ? AND hidden = 0",
            (old_is_group, now, pid),
        )
        affected_entity_types.add(str(prow["entity_type"] or "person"))
        needs_reid = True
    elif action_type == "confirm_prototype_outlier":
        pid = int(before["person_id"])
        fid = int(before["face_id"])
        prev_val = 1 if before.get("prev_outlier_dismissed") else 0
        prow = conn.execute(
            "SELECT COALESCE(entity_type, 'person') AS entity_type FROM people WHERE id = ? AND hidden = 0",
            (pid,),
        ).fetchone()
        if not prow:
            raise KeyError("대상 인물이 이미 삭제되어 되돌릴 수 없습니다.")
        cur = conn.execute(
            "UPDATE face_prototypes SET outlier_dismissed = ? WHERE person_id = ? AND face_id = ?",
            (prev_val, pid, fid),
        )
        if cur.rowcount == 0:
            raise KeyError("대상 대표 얼굴이 이미 변경되어 되돌릴 수 없습니다.")
        conn.execute("UPDATE face_directory_state SET dirty = 1 WHERE id = 1")
        affected_entity_types.add(str(prow["entity_type"] or "person"))
        needs_reid = True
    else:
        from .ai_models import DEFAULT_PET_MODEL_ID, embedding_space_for_model

        def _active_space_for_entity(et: str) -> str:
            key = "face_model_id" if et == "person" else "pet_model_id"
            default_mid = "buffalo_l" if et == "person" else DEFAULT_PET_MODEL_ID
            srow = conn.execute("SELECT value_json FROM app_settings WHERE key = ?", (key,)).fetchone()
            mid_val = default_mid
            if srow:
                try:
                    mid_val = str(json.loads(srow["value_json"]) or default_mid)
                except Exception:
                    mid_val = default_mid
            return embedding_space_for_model("face" if et == "person" else "pet", mid_val)

        active_spaces: dict[str, str] = {}
        face_snaps: list[dict[str, Any]] = before.get("faces") or []
        for snap in face_snaps:
            fid = int(snap["id"])
            cur_face = conn.execute(
                """
                SELECT id, media_id, COALESCE(entity_type, 'person') AS entity_type,
                       person_id, match_state, embedding_space, (embedding_blob IS NOT NULL) AS has_blob
                FROM face_detections WHERE id = ?
                """,
                (fid,),
            ).fetchone()
            if not cur_face:
                continue
            mid = int(cur_face["media_id"])
            cur_entity = str(cur_face["entity_type"] or "person")
            affected_entity_types.add(cur_entity)
            affected_mids.add(mid)
            if cur_face["person_id"] is not None:
                affected_pids.add(int(cur_face["person_id"]))

            snap_entity = str(snap.get("entity_type") or cur_entity)
            if snap_entity != cur_entity:
                if not (snap_entity in ("cat", "dog") and cur_entity in ("cat", "dog")):
                    continue
                is_cluster_companion = primary_fid is not None and fid != primary_fid
                # Never overwrite a cluster companion face that was later explicitly assigned/confirmed,
                # or a primary face that was later reassigned to a different pet.
                if is_cluster_companion:
                    if (
                        cur_face["person_id"] is not None
                        or str(cur_face["match_state"] or "unassigned") != "unassigned"
                    ):
                        continue
                elif (
                    action_pid is not None
                    and cur_face["person_id"] is not None
                    and int(cur_face["person_id"]) != action_pid
                ):
                    continue
                affected_entity_types.add(snap_entity)

            restore_entity = snap_entity
            prev_pid = snap.get("person_id")
            if prev_pid is not None:
                prev_pid = int(prev_pid)
                exists = conn.execute(
                    "SELECT 1 FROM people WHERE id = ? AND hidden = 0 AND COALESCE(entity_type, 'person') = ?",
                    (prev_pid, restore_entity),
                ).fetchone()
                if not exists:
                    prev_pid = None

            snap_space = snap.get("embedding_space")
            cur_space = cur_face["embedding_space"]
            active_space = active_spaces.get(restore_entity)
            if active_space is None:
                active_space = _active_space_for_entity(restore_entity)
                active_spaces[restore_entity] = active_space
            if snap_space:
                space_compatible = bool(
                    cur_space and snap_space == cur_space and cur_space == active_space
                )
            else:
                space_compatible = (cur_space is None) and bool(cur_face["has_blob"])
            space_changed = not space_compatible

            if prev_pid is None and snap.get("match_state") in (
                "user_confirmed",
                "auto_confirmed",
                "needs_review",
            ):
                restored_state = "unassigned"
                restored_score = None
                restored_margin = None
            elif space_changed and snap.get("match_state") in ("auto_confirmed", "needs_review"):
                # Never restore stale machine decisions/scores across a model switch
                prev_pid = None
                restored_state = "unassigned"
                restored_score = None
                restored_margin = None
            else:
                restored_state = str(snap.get("match_state") or "unassigned")
                restored_score = None if space_changed else snap.get("match_score")
                restored_margin = None if space_changed else snap.get("margin_score")

            for cr in conn.execute("SELECT id FROM people WHERE cover_face_id = ?", (fid,)).fetchall():
                affected_pids.add(int(cr["id"]))
            if snap_entity != cur_entity:
                conn.execute(
                    "UPDATE people SET cover_face_id = NULL, updated_at = ? WHERE cover_face_id = ?",
                    (now, fid),
                )
            conn.execute("DELETE FROM face_prototypes WHERE face_id = ?", (fid,))
            conn.execute(
                """
                UPDATE face_detections
                SET entity_type = ?, person_id = ?, match_state = ?, match_score = ?, margin_score = ?
                WHERE id = ?
                """,
                (restore_entity, prev_pid, restored_state, restored_score, restored_margin, fid),
            )
            proto_rows = snap.get("prototype_rows")
            if isinstance(proto_rows, list) and proto_rows:
                for pr in proto_rows:
                    ppid = int(pr["person_id"])
                    if conn.execute(
                        "SELECT 1 FROM people WHERE id = ? AND hidden = 0 AND COALESCE(entity_type, 'person') = ?",
                        (ppid, restore_entity),
                    ).fetchone():
                        conn.execute(
                            """
                            INSERT OR IGNORE INTO face_prototypes (person_id, face_id, is_primary, added_by, outlier_dismissed, created_at)
                            VALUES (?, ?, ?, ?, ?, ?)
                            """,
                            (
                                ppid,
                                fid,
                                int(pr.get("is_primary", 1)),
                                str(pr.get("added_by") or "user"),
                                int(pr.get("outlier_dismissed") or 0),
                                str(pr.get("created_at") or now),
                            ),
                        )
                        affected_pids.add(ppid)
            else:
                for proto_pid in snap.get("prototype_person_ids") or []:
                    ppid = int(proto_pid)
                    if conn.execute(
                        "SELECT 1 FROM people WHERE id = ? AND hidden = 0 AND COALESCE(entity_type, 'person') = ?",
                        (ppid, restore_entity),
                    ).fetchone():
                        conn.execute(
                            """
                            INSERT OR IGNORE INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at)
                            VALUES (?, ?, 1, 'user', ?)
                            """,
                            (ppid, fid, now),
                        )
                        affected_pids.add(ppid)
            for cover_pid in snap.get("cover_person_ids") or []:
                cpid = int(cover_pid)
                if prev_pid == cpid and conn.execute(
                    "SELECT 1 FROM people WHERE id = ? AND hidden = 0 AND COALESCE(entity_type, 'person') = ?",
                    (cpid, restore_entity),
                ).fetchone():
                    conn.execute(
                        "UPDATE people SET cover_face_id = ?, updated_at = ? WHERE id = ?",
                        (fid, now, cpid),
                    )
                affected_pids.add(cpid)
            if prev_pid is not None:
                affected_pids.add(prev_pid)
            restored_faces += 1

        created_pid = before.get("created_person_id")
        if created_pid is not None:
            cpid = int(created_pid)
            rem_proto = conn.execute(
                "SELECT COUNT(*) FROM face_prototypes WHERE person_id = ?", (cpid,)
            ).fetchone()[0]
            rem_user = conn.execute(
                "SELECT COUNT(*) FROM face_detections WHERE person_id = ? AND match_state = 'user_confirmed'",
                (cpid,),
            ).fetchone()[0]
            if rem_proto == 0 and rem_user == 0:
                extra_mids = [
                    int(r["media_id"])
                    for r in conn.execute(
                        "SELECT DISTINCT media_id FROM face_detections WHERE person_id = ?", (cpid,)
                    ).fetchall()
                ]
                affected_mids.update(extra_mids)
                conn.execute(
                    """
                    UPDATE face_detections
                    SET person_id = NULL, match_state = 'unassigned', match_score = NULL, margin_score = NULL
                    WHERE person_id = ?
                    """,
                    (cpid,),
                )
                conn.execute("DELETE FROM people WHERE id = ?", (cpid,))
                affected_pids.discard(cpid)

        for pid in affected_pids:
            _repair_person_cover(conn, pid)
        for mid in affected_mids:
            sync_person_tags_cb(conn, mid)

        needs_reid = action_type in ("label", "review_prototype", "review_reject", "review_ignore")

    conn.execute(
        "UPDATE face_action_history SET undone_at = ? WHERE id = ?",
        (now, int(history_id)),
    )
    return {
        "ok": True,
        "history_id": int(history_id),
        "action_type": action_type,
        "restored_faces": restored_faces,
        "needs_reid": needs_reid,
        "entity_types": sorted(affected_entity_types),
    }
