"""Transactional person name edits shared by desktop and mobile."""
import json

from fastapi import HTTPException

from .ai_face import (
    cross_species_name_conflict_detail,
    find_existing_person_any_species,
    normalize_person_name,
)
from .db import utcnow_iso


def rename_person(db, conn, person_id, name, expected_name=None):
    row = conn.execute(
        "SELECT name, COALESCE(entity_type, 'person') AS entity_type FROM people WHERE id=? AND hidden=0",
        (person_id,),
    ).fetchone()
    if not row:
        raise HTTPException(404, "등록된 인물을 찾을 수 없습니다.")
    old = row["name"]
    cur_entity_type = str(row["entity_type"] or "person")
    if expected_name is not None and expected_name != old:
        raise HTTPException(409, "이름이 이미 변경되었습니다. 목록을 새로고침해 주세요.")
    name = normalize_person_name(name)
    if not name or len(name) > 100:
        raise HTTPException(422, "이름은 1~100자로 입력해 주세요.")
    existing = find_existing_person_any_species(conn, name)
    if existing is not None and existing[0] != person_id:
        _ex_pid, ex_name, ex_et = existing
        if ex_et != cur_entity_type:
            raise HTTPException(409, cross_species_name_conflict_detail(ex_name, ex_et))
        raise HTTPException(409, "이미 등록된 이름입니다. 다른 이름을 입력해 주세요.")
    if old == name:
        return
    if old.lower() != name.lower() and conn.execute(
        "SELECT count(*) FROM tags WHERE category='person' AND normalized_name IN (?,?)",
        (old.lower(), name.lower()),
    ).fetchone()[0] > 1:
        raise HTTPException(409, "기존 인물 태그와 중복됩니다. 다른 이름을 입력해 주세요.")
    now = utcnow_iso()
    conn.execute(
        "UPDATE people SET name=?, name_norm=?, updated_at=? WHERE id=?",
        (name, name.casefold(), now, person_id),
    )
    # Keep the tag ID used by saved filters when the new name is available.
    conn.execute("""UPDATE tags SET name=?,normalized_name=?
                    WHERE category='person' AND normalized_name=?""", (name, name.lower(), old.lower()))
    mids = conn.execute("SELECT DISTINCT media_id FROM face_detections WHERE person_id=?", (person_id,)).fetchall()
    for item in mids:
        mid = item["media_id"]
        conn.execute("DELETE FROM media_tags WHERE media_id=? AND source='person'", (mid,))
        for tag in conn.execute("""SELECT p.name, MAX(COALESCE(f.match_score,1.0)) AS confidence
                FROM face_detections f JOIN people p ON p.id=f.person_id
                WHERE f.media_id=? AND f.match_state IN ('auto_confirmed','user_confirmed')
                GROUP BY p.id""", (mid,)):
            db.attach_tag(conn, mid, tag["name"], "person", "person", tag["confidence"])
        db.refresh_fts_for_media(conn, mid)
        conn.execute("UPDATE media_items SET updated_at=? WHERE id=?", (now, mid))


def check_pending_batch(conn, ids, expected=None):
    conn.execute("BEGIN IMMEDIATE")
    pending = dict(conn.execute("""SELECT id,person_id FROM face_detections
        WHERE match_state='needs_review' AND person_id IS NOT NULL
          AND id IN (SELECT value FROM json_each(?))""", (json.dumps(ids),)).fetchall())
    if set(pending) != set(ids) or (expected is not None and pending != expected):
        raise HTTPException(409, "검토 상태가 바뀌었습니다. 목록을 새로고침한 뒤 다시 선택해 주세요.")
