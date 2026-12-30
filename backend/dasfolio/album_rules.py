"""Persist declarative filters, never executable SQL, for append-only albums."""
from __future__ import annotations

import json
import logging
import threading
from datetime import datetime, timezone
from typing import Any

from fastapi import HTTPException

from .search_expand import build_smart_search_sql, expand_search_token, normalize_query_text

SCHEMA = """
CREATE TABLE IF NOT EXISTS album_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    filter_json TEXT NOT NULL,
    recursive INTEGER NOT NULL DEFAULT 0,
    UNIQUE(album_id, filter_json, recursive)
);
CREATE TABLE IF NOT EXISTS album_exclusions (
    album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    media_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
    PRIMARY KEY(album_id,media_id)
);
CREATE TRIGGER IF NOT EXISTS remember_album_removal AFTER DELETE ON album_items
WHEN EXISTS (SELECT 1 FROM album_rules WHERE album_id=OLD.album_id)
 AND EXISTS (SELECT 1 FROM media_items WHERE id=OLD.media_id)
 AND EXISTS (SELECT 1 FROM albums WHERE id=OLD.album_id)
BEGIN
    INSERT OR IGNORE INTO album_exclusions VALUES (OLD.album_id,OLD.media_id);
END;
CREATE TRIGGER IF NOT EXISTS clear_album_removal AFTER INSERT ON album_items
BEGIN
    DELETE FROM album_exclusions WHERE album_id=NEW.album_id AND media_id=NEW.media_id;
END;
CREATE TRIGGER IF NOT EXISTS clear_last_rule AFTER DELETE ON album_rules
WHEN NOT EXISTS (SELECT 1 FROM album_rules WHERE album_id=OLD.album_id)
BEGIN
    DELETE FROM album_exclusions WHERE album_id=OLD.album_id;
END;
"""

VALID_MEDIA_TYPES = ("photo", "raw", "video")

# Best-shot ranking expression for automatic album & folder cover selection.
# Prefers user-curated (favorite / pick / high rating) high-res camera photos
# with sharp faces, place context, and standard aspect ratios over screenshots,
# rejects, tiny images, or videos.
BEST_SHOT_SCORE_SQL = """(
    (CASE WHEN COALESCE(m.exclude_from_cover, 0) = 1 THEN -10000 ELSE 0 END)
    + (CASE WHEN m.favorite = 1 THEN 100 ELSE 0 END)
    + (CASE WHEN m.pick_flag = 'pick' THEN 60 WHEN m.pick_flag = 'reject' THEN -150 ELSE 0 END)
    + (COALESCE(m.rating, 0) * 15)
    + (COALESCE(m.aesthetic_score, 0.0) * 1.5)
    + (CASE WHEN m.media_type = 'photo' THEN 25 WHEN m.media_type = 'raw' THEN 10 ELSE 0 END)
    + (CASE WHEN m.thumb_rel_path IS NOT NULL THEN 20 ELSE 0 END)
    + (CASE WHEN COALESCE(m.width, 0) * COALESCE(m.height, 0) >= 2000000 THEN 15 ELSE 0 END)
    + (CASE WHEN COALESCE(m.file_size, 0) >= 1000000 THEN 10 ELSE 0 END)
    + (CASE
        WHEN COALESCE(m.width, 0) > 0 AND COALESCE(m.height, 0) > 0
             AND (m.width * 1.0 / m.height) BETWEEN 0.65 AND 1.85
        THEN 10 ELSE 0 END)
    + (CASE WHEN m.camera_model IS NOT NULL AND m.camera_model != '' THEN 12 ELSE 0 END)
    + (CASE WHEN m.place_display IS NOT NULL AND m.place_display != '' THEN 8 ELSE 0 END)
    + (CASE
        WHEN LOWER(COALESCE(m.filename, '')) LIKE '%screenshot%'
          OR LOWER(COALESCE(m.filename, '')) LIKE '%screen shot%'
          OR LOWER(COALESCE(m.filename, '')) LIKE '%스크린샷%'
          OR LOWER(COALESCE(m.filename, '')) LIKE '%캡처%'
        THEN -80 ELSE 0 END)
    + (CASE WHEN EXISTS (
        SELECT 1 FROM face_detections fd
        WHERE fd.media_id = m.id AND fd.quality_pass = 1
          AND fd.match_state IN ('user_confirmed', 'auto_confirmed')
      ) THEN 35
      WHEN EXISTS (
        SELECT 1 FROM face_detections fd
        WHERE fd.media_id = m.id AND fd.quality_pass = 1
      ) THEN 15
      ELSE 0 END)
)"""


def select_dashboard_featured_rows(
    conn,
    *,
    limit: int,
    visible_where: str,
    order_fallback_sql: str,
) -> list[Any]:
    """Select featured dashboard photos: album best-shot covers first, then overall best shots.

    Iterates albums lazily with CROSS JOIN (driving from album_items PK index) and stops
    as soon as `limit` unique covers are found instead of evaluating every album in the DB.
    """
    picked_ids: list[int] = []
    seen: set[int] = set()

    if limit > 0:
        albums = conn.execute(
            "SELECT id, cover_media_id FROM albums ORDER BY sort_order ASC, updated_at DESC, id DESC"
        ).fetchall()
        explicit_sql = (
            f"SELECT m.id FROM media_items m WHERE m.id = ? AND {visible_where} "
            "AND COALESCE(m.exclude_from_cover, 0) = 0 LIMIT 1"
        )
        auto_sql = (
            f"SELECT m.id FROM album_items ai CROSS JOIN media_items m ON m.id = ai.media_id "
            f"WHERE ai.album_id = ? AND {visible_where} AND COALESCE(m.exclude_from_cover, 0) = 0 "
            f"ORDER BY {BEST_SHOT_SCORE_SQL} DESC, {order_fallback_sql}, m.id DESC LIMIT 1"
        )
        for alb in albums:
            cover_id: int | None = None
            if alb["cover_media_id"] is not None:
                r = conn.execute(explicit_sql, (alb["cover_media_id"],)).fetchone()
                if r is not None:
                    cover_id = int(r[0])
            if cover_id is None:
                r = conn.execute(auto_sql, (alb["id"],)).fetchone()
                if r is not None:
                    cover_id = int(r[0])
            if cover_id is not None and cover_id not in seen:
                seen.add(cover_id)
                picked_ids.append(cover_id)
                if len(picked_ids) >= limit:
                    break

    rows: list[Any] = []
    if picked_ids:
        placeholders = ",".join("?" for _ in picked_ids)
        by_id = {
            int(r["id"]): r
            for r in conn.execute(
                f"SELECT m.* FROM media_items m WHERE m.id IN ({placeholders}) "
                f"AND {visible_where} AND COALESCE(m.exclude_from_cover, 0) = 0",
                picked_ids,
            ).fetchall()
        }
        rows = [by_id[mid] for mid in picked_ids if mid in by_id]

    remaining = limit - len(rows)
    if remaining > 0:
        exclude_sql = ""
        params: list[Any] = []
        if seen:
            placeholders = ",".join("?" for _ in seen)
            exclude_sql = f"AND m.id NOT IN ({placeholders})"
            params.extend(sorted(seen))
        params.append(remaining)
        fallback_rows = conn.execute(
            f"""
            SELECT m.*
            FROM media_items m
            WHERE {visible_where}
              AND COALESCE(m.exclude_from_cover, 0) = 0
              AND NOT (m.media_type = 'raw' AND m.pair_group_id IS NOT NULL)
              {exclude_sql}
            ORDER BY {BEST_SHOT_SCORE_SQL} DESC,
                     {order_fallback_sql},
                     m.id DESC
            LIMIT ?
            """,
            params,
        ).fetchall()
        rows.extend(fallback_rows)
    return rows


def parse_media_types(
    value: str | list[str] | tuple[str, ...] | None,
    *,
    strict: bool = False,
) -> list[str]:
    if value is None:
        return []
    raw_items = value if isinstance(value, (list, tuple)) else str(value).split(",")
    result: list[str] = []
    for item in raw_items:
        token = str(item).strip().lower()
        if not token:
            continue
        if token not in VALID_MEDIA_TYPES:
            if strict:
                raise HTTPException(422, "올바른 검색 조건을 지정해 주세요.")
            continue
        if token not in result:
            result.append(token)
    return result


def build_media_types_clause(
    media_types: list[str],
    alias: str = "m",
) -> tuple[str | None, list[Any]]:
    """Build SQL predicate for media_type filters.

    iPhone ProRAW (.dng) files stay stored as media_type='raw' so dashboard/storage
    stats never double-count them, while still matching the 'photo' filter alongside
    regular photos (and matching 'raw' as before).
    """
    if not media_types:
        return None, []
    include_dng_with_photo = "photo" in media_types and "raw" not in media_types
    if len(media_types) == 1:
        base = f"{alias}.media_type = ?"
        params: list[Any] = [media_types[0]]
    else:
        placeholders = ", ".join("?" for _ in media_types)
        base = f"{alias}.media_type IN ({placeholders})"
        params = list(media_types)
    if include_dng_with_photo:
        return f"({base} OR ({alias}.media_type = 'raw' AND lower({alias}.ext) = '.dng'))", params
    return base, params


def _build_media_filter_sql(
    *,
    q: str | None = None,
    storage_id: int | None = None,
    dir_path: str | None = None,
    media_type: str | None = None,
    raw_ext: str | None = None,
    raw_pair_filter: str | None = None,
    stack_pairs: bool = True,
    tag_ids: str | list[int] | None = None,
    tag_match: str | None = None,
    album_id: int | None = None,
    person_id: int | None = None,
    place_country: str | None = None,
    place_admin1: str | None = None,
    place_admin2: str | None = None,
    gps_source: str | None = None,
    min_lat: float | None = None,
    max_lat: float | None = None,
    min_lon: float | None = None,
    max_lon: float | None = None,
    year: int | None = None,
    month: int | None = None,
    camera_model: str | None = None,
    lens_model: str | None = None,
    favorite: bool | None = None,
    min_rating: int | None = None,
    pick_flag: str | None = None,
    include_hidden: bool = False,
) -> tuple[list[str], list[Any]]:
    where = ["m.is_missing = 0", "m.index_stage = 'geocoded'", "m.index_error IS NULL"]
    params: list[Any] = []

    if not include_hidden:
        where.append("m.hidden = 0")
    if storage_id is not None:
        where.append("m.storage_id = ?")
        params.append(int(storage_id))
    if dir_path is not None:
        where.append("m.dir_path = ?")
        params.append(dir_path)
    media_types = parse_media_types(media_type)
    mt_clause, mt_params = build_media_types_clause(media_types, "m")
    if mt_clause:
        where.append(mt_clause)
        params.extend(mt_params)
    if raw_ext:
        ext_norm = raw_ext if raw_ext.startswith(".") else f".{raw_ext}"
        where.append("m.ext = ?")
        params.append(ext_norm.lower())
    if raw_pair_filter == "paired":
        where.append("m.pair_group_id IS NOT NULL")
    elif raw_pair_filter == "raw_only":
        where.append("m.media_type = 'raw' AND m.pair_group_id IS NULL")
    if stack_pairs and "raw" not in media_types:
        where.append("NOT (m.media_type = 'raw' AND m.pair_group_id IS NOT NULL)")
    if place_country:
        where.append("m.place_country = ?")
        params.append(place_country)
    if place_admin1:
        where.append("m.place_admin1 = ?")
        params.append(place_admin1)
    if place_admin2:
        where.append("m.place_admin2 = ?")
        params.append(place_admin2)
    if gps_source == "none":
        where.append("m.gps_lat IS NULL")
    elif gps_source in ("exif", "inferred_time", "inferred_folder", "ai_estimated"):
        where.append("m.gps_source = ?")
        params.append(gps_source)
    if min_lat is not None and max_lat is not None:
        where.append("m.gps_lat IS NOT NULL AND m.gps_lat BETWEEN ? AND ?")
        params.extend([float(min(min_lat, max_lat)), float(max(min_lat, max_lat))])
    if min_lon is not None and max_lon is not None:
        lo, hi = float(min_lon), float(max_lon)
        if lo <= hi:
            where.append("m.gps_lon IS NOT NULL AND m.gps_lon BETWEEN ? AND ?")
            params.extend([lo, hi])
        else:
            # Antimeridian wrap (e.g., Pacific view crossing 180°/-180°)
            where.append("m.gps_lon IS NOT NULL AND (m.gps_lon >= ? OR m.gps_lon <= ?)")
            params.extend([lo, hi])
    if year is not None or month is not None:
        where.append("m.date_source IS NOT 'mtime'")
    if year is not None:
        where.append("m.capture_year = ?")
        params.append(int(year))
    if month is not None:
        where.append("m.capture_month = ?")
        params.append(int(month))
    if camera_model:
        where.append("m.camera_model = ?")
        params.append(camera_model)
    if lens_model:
        where.append("m.lens_model = ?")
        params.append(lens_model)
    if favorite is True:
        where.append("m.favorite = 1")
    elif favorite is False:
        where.append("m.favorite = 0")
    if min_rating is not None and int(min_rating) > 0:
        where.append("m.rating >= ?")
        params.append(int(min_rating))
    if pick_flag in ("pick", "reject", "none"):
        where.append("m.pick_flag = ?")
        params.append(pick_flag)
    if album_id is not None:
        where.append("m.id IN (SELECT ai.media_id FROM album_items ai WHERE ai.album_id = ?)")
        params.append(int(album_id))
    if person_id is not None:
        where.append(
            """
            m.id IN (
                SELECT DISTINCT fd.media_id FROM face_detections fd
                WHERE fd.person_id = ?
                  AND fd.match_state IN ('auto_confirmed', 'user_confirmed')
            )
            """
        )
        params.append(int(person_id))
    if tag_ids:
        tid_list = (
            [int(t) for t in tag_ids]
            if isinstance(tag_ids, list)
            else [int(t.strip()) for t in str(tag_ids).split(",") if t.strip().isdigit()]
        )
        if tid_list:
            if (tag_match or "and").lower() == "or" and len(tid_list) > 1:
                placeholders = ", ".join("?" for _ in tid_list)
                where.append(f"m.id IN (SELECT mt.media_id FROM media_tags mt WHERE mt.tag_id IN ({placeholders}))")
                params.extend(tid_list)
            else:
                for tid in tid_list:
                    where.append("m.id IN (SELECT mt.media_id FROM media_tags mt WHERE mt.tag_id = ?)")
                    params.append(tid)
    if q and str(q).strip():
        search_sql, search_params = build_smart_search_sql(str(q))
        if search_sql:
            where.append(search_sql)
            params.extend(search_params)

    return where, params


def append_mobile_query(clauses, args, q, tags, folders):
    # Desktop FTS also indexes filesystem paths. Expand terms only over permitted columns.
    fields = ["filename", "place_display", "place_aliases_en", "camera_model", "lens_model"]
    if folders:
        fields.append("dir_path")
    expression = " || ' ' || ".join(f"coalesce(m.{name},'')" for name in fields)
    for token in normalize_query_text(q).split():
        is_hashtag = token.startswith("#")
        clean_tok = token.lstrip("#").strip() if is_hashtag else token
        if not clean_tok:
            continue
        terms = "\x1f".join(t.lower() for t in expand_search_token(clean_tok))
        if not terms:
            continue
        if is_hashtag:
            clauses.append(f"EXISTS (SELECT 1 {tags} AND dasfolio_contains_any(t.name, ?))")
            args.append(terms)
        else:
            clauses.append(f"""(dasfolio_contains_any({expression}, ?) OR EXISTS (
                SELECT 1 {tags} AND dasfolio_contains_any(t.name, ?)))""")
            args.extend([terms, terms])


def match_sql(filters, recursive=False, *, linked=False):
    f = {k: v for k, v in filters.items() if v is not None and k not in ("sort", "stack_similar")}
    unfavorited = linked and f.get("favorite") is False
    if "tag_id" in f:
        tid = f.pop("tag_id")
        existing = list(f.get("tag_ids") or [])
        if tid not in existing:
            existing.append(tid)
        f["tag_ids"] = existing
    mobile_q = f.pop("q", "") if f.pop("_mobile_query", False) else ""
    rating = f.pop("rating", None)
    folder = f.pop("dir_path", None) if recursive else None
    if linked and "media_type" in f:
        parsed_mt = parse_media_types(f.get("media_type"), strict=True)
        if not parsed_mt:
            raise HTTPException(422, "올바른 검색 조건을 지정해 주세요.")
        f["media_type"] = ",".join(parsed_mt)
    if linked and (
        ("favorite" in f and not isinstance(f["favorite"], bool))
        or f.get("tag_match") not in (None, "and", "or")
        or f.get("raw_pair_filter") not in (None, "paired", "raw_only")
        or f.get("pick_flag") not in (None, "pick", "reject", "none")
        or f.get("gps_source") not in (None, "none", "exif", "inferred_time", "inferred_folder", "ai_estimated")
        or any((lo in f) != (hi in f) for lo, hi in (("min_lat","max_lat"), ("min_lon","max_lon")))
    ):
        raise HTTPException(422, "올바른 검색 조건을 지정해 주세요.")
    if "include_hidden" in f or (linked and "album_id" in f):
        raise HTTPException(422, "앨범 자체를 연동 조건으로 사용할 수 없습니다.")
    if (folder is not None or "dir_path" in f) and "storage_id" not in f and linked:
        raise HTTPException(422, "폴더의 저장소를 선택해 주세요.")
    try:
        where, params = _build_media_filter_sql(**f)
    except (TypeError, ValueError, AttributeError) as exc:
        raise HTTPException(422, "지원하지 않는 앨범 조건입니다.") from exc
    if unfavorited:
        where.append("m.favorite=0")
    if mobile_q:
        tags = "FROM media_tags mt JOIN tags t ON mt.tag_id=t.id WHERE mt.media_id=m.id"
        append_mobile_query(where, params, mobile_q, tags, True)
    if rating is not None:
        where.append("m.rating=?")
        params.append(int(rating))
    if folder:
        # Match a complete path segment, including literal % and _ characters.
        where.append("(m.dir_path=? OR (m.dir_path>=? AND m.dir_path<?))")
        params.extend([folder, folder + "/", folder + "0"])
    if linked and not params and "favorite" not in f and f.get("gps_source") != "none" and f.get("raw_pair_filter") not in ("paired", "raw_only"):
        raise HTTPException(422, "자동 추가할 폴더 또는 검색 조건을 선택해 주세요.")
    return " AND ".join(where), params


def add_rules(conn, aid, filters, recursive, now):
    added = 0
    for data in filters:
        f = {k: v for k, v in data.items() if v is not None and k not in ("sort", "stack_similar")}
        if "storage_id" in f and not conn.execute("SELECT 1 FROM storages WHERE id=?", (f["storage_id"],)).fetchone():
            raise HTTPException(422, "등록된 저장소를 선택해 주세요.")
        tree = bool(recursive and "dir_path" in f)
        where, args = match_sql(f, tree, linked=True)
        conn.execute("INSERT OR IGNORE INTO album_rules(album_id,filter_json,recursive) VALUES (?,?,?)",
                     (aid, json.dumps(f, sort_keys=True, ensure_ascii=False), tree))
        added += conn.execute(f"""INSERT OR IGNORE INTO album_items(album_id,media_id,added_at)
            SELECT ?,m.id,? FROM media_items m WHERE {where}
            AND NOT EXISTS (SELECT 1 FROM album_exclusions WHERE album_id=? AND media_id=m.id)""",
            (aid, now, *args, aid)).rowcount
    return added


def update_rule(conn, aid, rule_id, filter_data, recursive, now):
    existing = conn.execute(
        "SELECT id, filter_json, recursive FROM album_rules WHERE id=? AND album_id=?",
        (rule_id, aid),
    ).fetchone()
    if not existing:
        raise HTTPException(404, "연동 조건을 찾을 수 없습니다.")
    raw_filter = filter_data if filter_data is not None else json.loads(existing["filter_json"])
    f = {k: v for k, v in raw_filter.items() if v is not None and v != "" and k not in ("sort", "stack_similar")}
    # Preserve empty string dir_path only if explicitly provided (represents storage root)
    if "dir_path" in raw_filter and raw_filter["dir_path"] == "":
        f["dir_path"] = ""
    if "storage_id" in f and not conn.execute("SELECT 1 FROM storages WHERE id=?", (f["storage_id"],)).fetchone():
        raise HTTPException(422, "등록된 저장소를 선택해 주세요.")
    next_rec = bool(existing["recursive"]) if recursive is None else bool(recursive)
    tree = bool(next_rec and "dir_path" in f)
    where, args = match_sql(f, tree, linked=True)
    f_json = json.dumps(f, sort_keys=True, ensure_ascii=False)

    dup = conn.execute(
        "SELECT id FROM album_rules WHERE album_id=? AND filter_json=? AND recursive=? AND id!=?",
        (aid, f_json, int(tree), rule_id),
    ).fetchone()
    merged = False
    kept_id = int(rule_id)
    if dup:
        conn.execute("DELETE FROM album_rules WHERE id=? AND album_id=?", (rule_id, aid))
        kept_id = int(dup["id"])
        merged = True
    else:
        conn.execute(
            "UPDATE album_rules SET filter_json=?, recursive=? WHERE id=? AND album_id=?",
            (f_json, int(tree), rule_id, aid),
        )

    added = conn.execute(
        f"""INSERT OR IGNORE INTO album_items(album_id,media_id,added_at)
            SELECT ?,m.id,? FROM media_items m WHERE {where}
            AND NOT EXISTS (SELECT 1 FROM album_exclusions WHERE album_id=? AND media_id=m.id)""",
        (aid, now, *args, aid),
    ).rowcount
    conn.execute("UPDATE albums SET updated_at=? WHERE id=?", (now, aid))
    return {
        "rule_id": kept_id,
        "filter": f,
        "recursive": tree,
        "added_count": added,
        "merged_duplicate": merged,
    }


def refresh(db, stop=None):
    """Match on a read connection so large text searches do not hold the writer lock."""
    with db.read() as conn:
        rules = conn.execute("SELECT * FROM album_rules").fetchall()
    added = 0
    for rule in rules:
        if stop and stop.is_set():
            break
        aid = rule["album_id"]
        where, args = match_sql(json.loads(rule["filter_json"]), rule["recursive"], linked=True)
        with db.read() as conn:
            if stop:
                conn.set_progress_handler(lambda: int(stop.is_set()), 5000)
            ids = [r[0] for r in conn.execute(f"""SELECT m.id FROM media_items m WHERE {where}
                AND NOT EXISTS (SELECT 1 FROM album_items WHERE album_id=? AND media_id=m.id)
                AND NOT EXISTS (SELECT 1 FROM album_exclusions WHERE album_id=? AND media_id=m.id)""",
                (*args, aid, aid))]
        if not ids:
            continue
        now = datetime.now(timezone.utc).isoformat()
        with db.write() as conn:
            conn.execute("BEGIN IMMEDIATE")
            if not conn.execute("SELECT 1 FROM album_rules WHERE id=?", (rule["id"],)).fetchone():
                continue
            count = conn.execute(f"""INSERT OR IGNORE INTO album_items(album_id,media_id,added_at)
                SELECT ?,m.id,? FROM media_items m WHERE m.id IN (SELECT value FROM json_each(?))
                AND {where} AND NOT EXISTS
                    (SELECT 1 FROM album_exclusions WHERE album_id=? AND media_id=m.id)""",
                (aid, now, json.dumps(ids), *args, aid)).rowcount
            if count:
                conn.execute("UPDATE albums SET updated_at=? WHERE id=?", (now, aid))
                added += count
    return added


def due_storage(db, hours):
    if not hours:
        return None
    with db.read() as conn:
        sources = [json.loads(r[0]).get("storage_id") for r in conn.execute(
            "SELECT filter_json FROM album_rules UNION ALL SELECT filter_json FROM smart_categories")]
        if not sources:
            return None
        for sid, in conn.execute("""SELECT id FROM storages
            WHERE auto_sync_enabled=1 AND status='online'
              AND COALESCE(julianday(last_synced_at),0)<=julianday('now')-?/24.0
            ORDER BY julianday(last_synced_at), id""", (hours,)):
            if None in sources or sid in sources:
                return sid
    return None


class AlbumSync:
    startup_seconds = 5
    poll_seconds = 60

    def __init__(self, db):
        self.db = db
        self.event = threading.Event()
        self.lock = threading.Lock()
        self.thread = None

    def start(self, state):
        with self.lock:
            if self.thread and self.thread.is_alive():
                return
            self.event.clear()
            self.thread = threading.Thread(target=self.run, args=(state,), daemon=True, name="album-sync")
            self.thread.start()

    def stop(self):
        with self.lock:
            self.event.set()
            if self.thread:
                self.thread.join(timeout=8)
            return not self.thread or not self.thread.is_alive()

    def run(self, state):
        if self.event.wait(self.startup_seconds):
            return
        with self.db.read() as monitor:
            self.watch(state, monitor)

    def watch(self, state, monitor):
        previous = None
        while not self.event.is_set():
            try:
                if not state.indexer.is_running():
                    version = monitor.execute("PRAGMA data_version").fetchone()[0]
                    if version != previous:
                        if refresh(self.db, self.event):
                            state.broadcaster.publish("albums_updated", {})
                        previous = version
                    hours = self.db.get_runtime_settings().album_scan_hours
                    sid = due_storage(self.db, hours)
                    if sid is not None and not self.event.is_set() and not state.ai_worker.is_running():
                        state.indexer.schedule_album_scan(self.db, sid, self.event)
            except Exception:
                if not self.event.is_set():
                    logging.exception("Album synchronization failed")
            self.event.wait(self.poll_seconds)
