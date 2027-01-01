"""Persist the default face suggestions and people lists for each visibility scope."""
import json
import logging
import threading

MOBILE_VISIBLE = """m.is_missing = 0 AND m.hidden = 0 AND m.index_stage = 'geocoded'
             AND m.index_error IS NULL"""

CANDIDATE_LIMIT = 8000

SCHEMA = """
CREATE TABLE IF NOT EXISTS face_directory_state (
    id INTEGER PRIMARY KEY CHECK (id=1), dirty INTEGER NOT NULL
);
INSERT OR IGNORE INTO face_directory_state(id,dirty) VALUES (1,1);
CREATE TABLE IF NOT EXISTS face_directory (
    mobile INTEGER PRIMARY KEY, people TEXT NOT NULL, proposals TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_face_review_rank ON face_detections(match_score DESC,id)
    WHERE match_state='needs_review';
CREATE INDEX IF NOT EXISTS idx_face_proposal_rank ON face_detections(quality_pass DESC,det_score DESC,id)
    WHERE match_state='unassigned' AND person_id IS NULL AND embedding_blob IS NOT NULL;
"""
# 0 = ready, 1 = changed, 2 = building. Changes made during a build invalidate
# the entire snapshot in the same transaction as the underlying edit.
for table, columns in (
    ("face_detections", "media_id,match_state,person_id,embedding_blob,quality_pass,det_score,"
                        "blur_score,pose_yaw,bbox_x,bbox_y,bbox_w,bbox_h"),
    ("people", "name,cover_face_id,hidden,is_group,updated_at"),
    ("face_prototypes", "person_id,face_id,outlier_dismissed"),
    ("media_items", "is_missing,hidden,index_stage,index_error,filename,file_size"),
):
    for event in ("INSERT", "DELETE", "UPDATE"):
        if table == "media_items" and event != "UPDATE":
            continue  # face inserts and cascading deletes have their own triggers
        clause = event
        condition = ""
        if event == "UPDATE":
            clause += " OF " + columns
            condition = "WHEN (" + " OR ".join(
                f"OLD.{c} IS NOT NEW.{c}" for c in columns.split(",")
            ) + ")"
            if table == "media_items":
                condition += " AND EXISTS (SELECT 1 FROM face_detections WHERE media_id=NEW.id)"
        SCHEMA += f"""
CREATE TRIGGER IF NOT EXISTS directory_{table}_{event} AFTER {clause} ON {table}
{condition} BEGIN
    UPDATE face_directory_state SET dirty=1 WHERE id=1 AND dirty<>1;
END;
"""


def _matches_entity_filter(entity_type: str | None, filter_val: str | None) -> bool:
    ft = (filter_val or "all").strip().lower()
    et = (entity_type or "person").strip().lower()
    if ft in ("", "all"):
        return True
    if ft == "pet":
        return et in ("cat", "dog")
    return et == ft


def people_rows(conn, mobile):
    if mobile:
        rows = conn.execute(f"""SELECT p.id,p.name,COALESCE(p.entity_type,'person') AS entity_type,
            count(DISTINCT f.media_id) photo_count,
            coalesce(max(f.id) FILTER (WHERE f.id=p.cover_face_id),min(f.id)) cover_face_id
            FROM people p JOIN face_detections f ON f.person_id=p.id
            JOIN media_items m ON m.id=f.media_id WHERE {MOBILE_VISIBLE} AND p.hidden=0
            AND f.match_state IN ('auto_confirmed','user_confirmed')
            GROUP BY p.id ORDER BY photo_count DESC,p.name""")
    else:
        rows = conn.execute("""
                SELECT p.*,
                    COALESCE(p.entity_type, 'person') AS entity_type,
                    (SELECT COUNT(DISTINCT f.media_id) FROM face_detections f
                     JOIN media_items m ON m.id = f.media_id
                     WHERE f.person_id = p.id AND f.match_state IN ('auto_confirmed', 'user_confirmed')
                       AND m.is_missing = 0 AND m.hidden = 0) AS photo_count,
                    (SELECT COUNT(*) FROM face_detections f
                     WHERE f.person_id = p.id AND f.match_state = 'needs_review') AS review_count,
                    (SELECT COUNT(*) FROM face_prototypes fp WHERE fp.person_id = p.id) AS prototype_count
                FROM people p
                WHERE p.hidden = 0
                ORDER BY photo_count DESC, p.name ASC
                """)
    result = [dict(row) for row in rows]
    if not mobile and result:
        from .ai_face import count_prototype_outliers, detect_group_mode_candidates

        non_group_person_ids = [
            int(r["id"]) for r in result
            if not r.get("is_group") and (r.get("entity_type") or "person") == "person"
        ]
        non_group_all_ids = [int(r["id"]) for r in result if not r.get("is_group")]
        suggestions = detect_group_mode_candidates(conn, non_group_person_ids) if non_group_person_ids else {}
        outlier_counts = count_prototype_outliers(conn, non_group_all_ids) if non_group_all_ids else {}
        for r in result:
            pid = int(r["id"])
            reason = suggestions.get(pid)
            r["suggest_group_mode"] = reason is not None
            r["suggest_group_reason"] = reason
            r["outlier_prototype_count"] = int(outlier_counts.get(pid, 0))
    return result


class FaceDirectory:
    def __init__(self, db):
        self.db = db
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._thread = None
        self._state = None

    def start(self, state=None):
        with self._lock:
            self._state = state
            if self._thread and self._thread.is_alive():
                return
            self._stop.clear()
            self._thread = threading.Thread(target=self._run, name="face-directory", daemon=True)
            self._thread.start()

    def stop(self):
        with self._lock:
            self._stop.set()
            if self._thread:
                self._thread.join(8)
                return not self._thread.is_alive()
            return True

    def _should_defer_background(self) -> bool:
        st = self._state
        ai_worker = getattr(st, "ai_worker", None) if st is not None else None
        reid = getattr(ai_worker, "reid", None) if ai_worker is not None else None
        if reid is not None and hasattr(reid, "is_busy") and reid.is_busy():
            return True
        return False

    def _run(self):
        while not self._stop.is_set():
            try:
                if not self._should_defer_background():
                    self.refresh(settle=0.6, respect_deferral=True)
            except Exception:
                logging.getLogger(__name__).exception("Face directory update deferred")
                self._stop.wait(4)
            self._stop.wait(1)

    @staticmethod
    def _dirty(conn):
        return conn.execute("SELECT dirty FROM face_directory_state").fetchone()[0]

    def refresh(self, settle=0, respect_deferral=False):
        from .ai_face import build_representative_face_proposals

        if respect_deferral and self._should_defer_background():
            return
        with self.db.read() as conn:
            if not self._dirty(conn):
                return
        with self.db.write(domains=("faces",)) as conn:
            conn.execute("UPDATE face_directory_state SET dirty=2")
        # Let a burst of face writes settle before reading embeddings.
        if self._stop.wait(settle):
            return
        if respect_deferral and self._should_defer_background():
            with self.db.write(domains=("faces",)) as conn:
                conn.execute("UPDATE face_directory_state SET dirty=1 WHERE dirty=2")
            return
        snapshots = []
        for mobile in (False, True):
            if respect_deferral and self._should_defer_background():
                with self.db.write(domains=("faces",)) as conn:
                    conn.execute("UPDATE face_directory_state SET dirty=1 WHERE dirty=2")
                return
            with self.db.read() as conn:
                if self._stop.is_set() or self._dirty(conn) != 2:
                    return
                people = people_rows(conn, mobile)
                if self._stop.is_set() or self._dirty(conn) != 2:
                    return
            proposals = build_representative_face_proposals(
                self.db, max_proposals=CANDIDATE_LIMIT, mobile=mobile
            )
            snapshots.append((mobile, json.dumps(people), json.dumps(proposals)))
        with self.db.write(domains=("faces",)) as conn:
            if self._stop.is_set() or not conn.execute(
                "UPDATE face_directory_state SET dirty=0 WHERE dirty=2"
            ).rowcount:
                return
            conn.executemany("INSERT OR REPLACE INTO face_directory VALUES (?,?,?)", snapshots)

    def people(self, mobile=False, entity_type: str = "all"):
        with self.db.read() as conn:
            row = conn.execute("""SELECT people FROM face_directory, face_directory_state
                                  WHERE mobile=? AND dirty=0""", (mobile,)).fetchone()
            if not row:
                items = people_rows(conn, mobile)
            else:
                items = json.loads(row[0])
                if items and "entity_type" not in items[0]:
                    pid_map = {
                        int(r["id"]): str(r["entity_type"] or "person")
                        for r in conn.execute("SELECT id, COALESCE(entity_type, 'person') AS entity_type FROM people").fetchall()
                    }
                    for r in items:
                        r["entity_type"] = pid_map.get(int(r["id"]), "person")
                if not mobile and items and (
                    "suggest_group_mode" not in items[0]
                    or "outlier_prototype_count" not in items[0]
                ):
                    from .ai_face import count_prototype_outliers, detect_group_mode_candidates

                    non_group_person_ids = [
                        int(r["id"]) for r in items
                        if not r.get("is_group") and (r.get("entity_type") or "person") == "person"
                    ]
                    non_group_all_ids = [int(r["id"]) for r in items if not r.get("is_group")]
                    suggestions = detect_group_mode_candidates(conn, non_group_person_ids) if non_group_person_ids else {}
                    outlier_counts = count_prototype_outliers(conn, non_group_all_ids) if non_group_all_ids else {}
                    for r in items:
                        pid = int(r["id"])
                        reason = suggestions.get(pid)
                        r["suggest_group_mode"] = reason is not None
                        r["suggest_group_reason"] = reason
                        r["outlier_prototype_count"] = int(outlier_counts.get(pid, 0))
        return [r for r in items if _matches_entity_filter(r.get("entity_type"), entity_type)]

    def proposals(self, limit, mobile=False, entity_type: str = "all"):
        with self.db.read() as conn:
            conn.execute("BEGIN")
            try:
                pending = bool(self._dirty(conn))
                row = conn.execute("SELECT proposals FROM face_directory WHERE mobile=?", (mobile,)).fetchone()
                groups = json.loads(row[0]) if row else []
                if groups and entity_type not in ("", "all"):
                    groups = [g for g in groups if _matches_entity_filter(g.get("entity_type"), entity_type)]
                if pending and groups:
                    # While rebuilding, never return a stale assignment or a hidden photo.
                    visible = MOBILE_VISIBLE if mobile else "m.hidden=0 AND m.is_missing=0"
                    ids = [fid for group in groups for fid in group["face_ids"]]
                    valid = {r[0] for r in conn.execute(f"""
                        SELECT f.id FROM face_detections f JOIN media_items m ON m.id=f.media_id
                        WHERE f.id IN (SELECT value FROM json_each(?)) AND {visible}
                          AND f.match_state='unassigned' AND f.person_id IS NULL
                          AND f.embedding_blob IS NOT NULL""", (json.dumps(ids),))}
                    groups = [g for g in groups if valid.issuperset(g["face_ids"])]
                return groups[:limit] if limit is not None else groups, pending
            finally:
                if conn.in_transaction:
                    conn.rollback()

    def cached_response(self, limit, mobile=False, offset=0, entity_type: str = "all"):
        groups, pending = self.proposals(None, mobile, entity_type=entity_type)
        stopped = self._stop.is_set()
        return {
            "proposals": groups[offset:offset + limit], "total": len(groups),
            "refreshing": pending and not stopped, "paused": pending and stopped,
        }
