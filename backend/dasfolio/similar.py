"""Durable photo stacks. Only the background worker reads scene vectors."""
from collections import defaultdict
import json
import logging
import threading

import numpy as np

_VISIBLE = """m.media_type IN ('photo','raw') AND m.is_missing=0 AND m.hidden=0
              AND m.index_stage='geocoded' AND m.index_error IS NULL"""
_MIN_SIMILARITY = 0.965
_BATCH = 256
_LOG = logging.getLogger(__name__)

# A pending row and the input change commit together. A fresh ticket prevents
# an older batch from clearing work submitted while it was doing the math.
SCHEMA = """
CREATE TABLE IF NOT EXISTS photo_stack_members (
    media_id INTEGER PRIMARY KEY REFERENCES media_items(id) ON DELETE CASCADE,
    leader_id INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stack_leader ON photo_stack_members(leader_id,media_id);
CREATE INDEX IF NOT EXISTS idx_stack_copies ON photo_stack_members(leader_id,media_id)
    WHERE media_id != leader_id;
CREATE TABLE IF NOT EXISTS photo_stack_pending (
    media_id INTEGER PRIMARY KEY REFERENCES media_items(id) ON DELETE CASCADE,
    ticket BLOB NOT NULL DEFAULT (randomblob(12))
);
CREATE TABLE IF NOT EXISTS photo_stack_state (
    id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS stack_detach BEFORE DELETE ON photo_stack_members
BEGIN
    UPDATE photo_stack_state SET revision=revision+1 WHERE id=1;
    INSERT INTO photo_stack_pending(media_id)
        SELECT media_id FROM photo_stack_members
        WHERE leader_id=OLD.media_id AND media_id!=OLD.media_id
        ON CONFLICT(media_id) DO UPDATE SET ticket=randomblob(12);
    DELETE FROM photo_stack_members WHERE leader_id=OLD.media_id AND media_id!=OLD.media_id;
END;
"""


def _watch(name, event, key, condition):
    return f"""
    CREATE TRIGGER IF NOT EXISTS stack_{name} AFTER {event} WHEN {condition}
    BEGIN
        DELETE FROM photo_stack_members WHERE media_id={key};
        INSERT INTO photo_stack_pending(media_id)
            SELECT id FROM media_items m WHERE m.id={key} AND {_VISIBLE}
            ON CONFLICT(media_id) DO UPDATE SET ticket=randomblob(12);
        DELETE FROM photo_stack_pending WHERE media_id={key}
            AND NOT EXISTS (SELECT 1 FROM media_items m WHERE m.id={key} AND {_VISIBLE});
    END;
    """


_FIELDS = ("media_type", "is_missing", "hidden", "index_stage", "index_error",
           "file_size", "mtime_ns", "full_sha256", "fast_hash")
SCHEMA += _watch("added", "INSERT ON media_items", "NEW.id", "1")
SCHEMA += _watch("changed", f"UPDATE OF {','.join(_FIELDS)} ON media_items", "NEW.id",
                 " OR ".join(f"OLD.{field} IS NOT NEW.{field}" for field in _FIELDS))
SCHEMA += _watch("scene_added", "INSERT ON ai_media_state", "NEW.media_id",
                 "NEW.scene_stage='done' AND NEW.scene_embedding_blob IS NOT NULL")
SCHEMA += _watch("scene_changed", "UPDATE OF scene_stage,scene_embedding_blob ON ai_media_state",
                 "NEW.media_id", """(OLD.scene_stage='done' OR NEW.scene_stage='done')
                 AND (OLD.scene_stage IS NOT NEW.scene_stage
                      OR OLD.scene_embedding_blob IS NOT NEW.scene_embedding_blob)""")
SCHEMA += _watch("scene_deleted", "DELETE ON ai_media_state", "OLD.media_id",
                 "OLD.scene_stage='done' AND OLD.scene_embedding_blob IS NOT NULL")

_INPUTS = """m.id,m.file_size,m.full_sha256,m.fast_hash,
             CASE WHEN a.scene_stage='done' THEN a.scene_embedding_blob END AS vector"""


class _Leaders:
    """Bound the temporary similarity matrix. Reuse only during a work cycle."""
    def __init__(self):
        self.blocks = defaultdict(list)
        self.digests = {}
        self.samples = {}
        self.has_vector = set()

    def _remember(self, row, leader):
        size, sha, fast = row["file_size"], row["full_sha256"], row["fast_hash"]
        if sha:
            self.digests[size, sha] = leader
        if fast:
            prior = self.samples.get((size, fast))
            if prior is None or (sha and not prior[0]):
                self.samples[size, fast] = (sha, leader)
            elif sha and sha != prior[0]:
                self.samples[size, fast] = ("ambiguous", None)

    def _match(self, row):
        size, sha, fast = row["file_size"], row["full_sha256"], row["fast_hash"]
        if sha and (size, sha) in self.digests:
            return self.digests[size, sha]
        if fast:
            other, leader = self.samples.get((size, fast), (None, None))
            if not sha or not other or sha == other:
                return leader
        return None

    def _append(self, leader, vector):
        if leader in self.has_vector:
            return
        blocks = self.blocks[len(vector)]
        if not blocks or len(blocks[-1][0]) == 2048:
            blocks.append(([], np.empty((2048, len(vector)), np.float32)))
        ids, matrix = blocks[-1]
        matrix[len(ids)] = vector
        ids.append(leader)
        self.has_vector.add(leader)

    @staticmethod
    def _vector(row):
        blob = row["vector"]
        if not blob or len(blob) % 4:
            return None
        vec = np.frombuffer(blob, np.float32)
        length = np.linalg.norm(vec)
        return vec / length if np.isfinite(length) and length > 1e-8 else None

    def restore(self, conn, stop):
        # No comparisons during resume. If a leader lacks an embedding, use the
        # first embedded copy, as during the initial pass.
        for row in conn.execute("""SELECT m.id,m.file_size,m.full_sha256,m.fast_hash,s.leader_id
                FROM photo_stack_members s INDEXED BY idx_stack_leader CROSS JOIN media_items m ON m.id=s.media_id"""):
            if stop.is_set():
                return
            self._remember(row, row["leader_id"])
        # Prefer the actual leader even if a lower-ID copy joined later.
        for comparison in ("=", "!="):
            for row in conn.execute(f"""SELECT s.leader_id,a.scene_embedding_blob AS vector
                    FROM photo_stack_members s CROSS JOIN ai_media_state a ON a.media_id=s.media_id
                    WHERE s.media_id {comparison} s.leader_id AND a.scene_stage='done'
                      AND a.scene_embedding_blob IS NOT NULL ORDER BY s.media_id"""):
                if stop.is_set():
                    return
                if row["leader_id"] in self.has_vector:
                    continue
                vec = self._vector(row)
                if vec is not None:
                    self._append(row["leader_id"], vec)

    def assign(self, rows, stop):
        grouped = defaultdict(list)
        for row in rows:
            v = self._vector(row)
            grouped[0 if v is None else len(v)].append((row, v))
        assignments = []
        for dim, entries in grouped.items():
            scores = np.full(len(entries), -1.0)
            winners = [None] * len(entries)
            local = []
            local_ids = []
            if dim:
                vectors = np.stack([v for _, v in entries])
                for ids, matrix in self.blocks[dim]:
                    if stop.is_set():
                        return []
                    sims = vectors @ matrix[:len(ids)].T
                    best = sims.argmax(axis=1)
                    values = sims[np.arange(len(entries)), best]
                    for i in np.flatnonzero(values > scores):
                        scores[i], winners[i] = values[i], ids[best[i]]
                within = vectors @ vectors.T
            for i, (row, vec) in enumerate(entries):
                mid = row["id"]
                leader = self._match(row)
                if leader is None and local:
                    values = within[i, local]
                    j = int(values.argmax())
                    if values[j] > scores[i]:
                        scores[i], winners[i] = values[j], local_ids[j]
                if leader is None:
                    leader = winners[i] if scores[i] >= _MIN_SIMILARITY else mid
                if dim and leader not in self.has_vector:
                    local.append(i)
                    local_ids.append(leader)
                    self._append(leader, vec)
                self._remember(row, leader)
                assignments.append((mid, leader))
        return assignments

def timeline_key(order: str) -> str:
    """ISO dates sort between the two sentinels. Keep undated rows last in either order."""
    missing = "~" if order == "ASC" else ""
    return (f"CASE WHEN m.date_source = 'mtime' "
            f"OR m.captured_at IS NULL OR m.captured_at='' THEN '{missing}' ELSE m.captured_at END")


class PhotoStacks:
    def __init__(self, db):
        self.db = db
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._thread = None

    def start(self, state):
        with self._lock:
            if self._thread and self._thread.is_alive():
                return
            self._stop.clear()
            self._thread = threading.Thread(target=self._run, args=(state,),
                                            name="photo-stacks", daemon=True)
            self._thread.start()

    def stop(self):
        with self._lock:
            self._stop.set()
            if self._thread:
                self._thread.join(timeout=8)
                return not self._thread.is_alive()
            return True

    def _run(self, state):
        while not self._stop.is_set():
            try:
                # Coalesce scanner and scene-worker writes instead of reloading
                # representatives for each freshly analyzed photo.
                if state.indexer.is_running() or state.ai_worker.is_running():
                    self._stop.wait(2)
                    continue
                count = self.process()
                if count and not self._stop.is_set():
                    with self.db.read() as conn:
                        if not self.pending(conn):
                            state.broadcaster.publish("photo_stacks_ready", {"processed": count})
            except Exception:
                _LOG.exception("Photo stack update deferred; pending work retained")
                self._stop.wait(5)
            self._stop.wait(2)

    @staticmethod
    def pending(conn):
        return bool(conn.execute("""SELECT NOT EXISTS(SELECT 1 FROM photo_stack_state)
                              OR EXISTS(SELECT 1 FROM photo_stack_pending)""").fetchone()[0])

    def process(self):
        # Seeding and the marker are one transaction, only on legacy databases.
        with self.db.read() as conn:
            initialized = conn.execute("SELECT 1 FROM photo_stack_state").fetchone()
            if initialized and not self.pending(conn):
                return 0
        if not initialized:
            with self.db.write(domains=("stacks",)) as conn:
                if conn.execute("INSERT OR IGNORE INTO photo_stack_state(id) VALUES (1)").rowcount:
                    conn.execute(f"""INSERT OR IGNORE INTO photo_stack_pending(media_id)
                                     SELECT m.id FROM media_items m WHERE {_VISIBLE}""")
        leaders = _Leaders()
        with self.db.read() as conn:
            conn.execute("BEGIN")
            revision = conn.execute("SELECT revision FROM photo_stack_state").fetchone()[0]
            leaders.restore(conn, self._stop)
        count = 0
        while not self._stop.is_set():
            with self.db.read() as conn:
                rows = conn.execute(f"""SELECT {_INPUTS},p.ticket
                    FROM photo_stack_pending p JOIN media_items m ON m.id=p.media_id
                    LEFT JOIN ai_media_state a ON a.media_id=m.id
                    ORDER BY p.media_id LIMIT ?""", (_BATCH,)).fetchall()
            if not rows:
                break
            assignments = leaders.assign(rows, self._stop)
            if self._stop.is_set():
                break
            # Compare tickets under the write lock. If a photo changed or another
            # worker committed, discard this batch and reload on the next pass.
            with self.db.write(domains=("stacks",)) as conn:
                conn.execute("BEGIN IMMEDIATE")
                if revision != conn.execute("SELECT revision FROM photo_stack_state").fetchone()[0]:
                    break
                current = dict(conn.execute("""SELECT media_id,ticket FROM photo_stack_pending
                        WHERE media_id IN (SELECT value FROM json_each(?))""",
                        (json.dumps([r["id"] for r in rows]),)))
                if any(current.get(r["id"]) != r["ticket"] for r in rows):
                    break
                conn.executemany("INSERT INTO photo_stack_members(media_id,leader_id) VALUES (?,?)",
                                 assignments)
                conn.executemany("DELETE FROM photo_stack_pending WHERE media_id=?",
                                 [(mid,) for mid, _ in assignments])
                conn.execute("UPDATE photo_stack_state SET revision=revision+1")
                revision += 1
            count += len(assignments)
            self._stop.wait(0.01)
        return count

    @staticmethod
    def index(conn):
        # Semantic ranking needs only non-singleton IDs, never vectors.
        members = {}
        for leader, mid in conn.execute("""SELECT leader_id,media_id FROM photo_stack_members
                                          WHERE media_id!=leader_id"""):
            members.setdefault(leader, [leader]).append(mid)
        return {mid: ids for ids in members.values() for mid in ids}

    @staticmethod
    def details(conn, mid):
        # Keep the small indexed membership lookup first even before SQLite ANALYZE.
        rows = conn.execute(f"""SELECT m.id,m.filename,m.full_sha256
            FROM photo_stack_members s INDEXED BY idx_stack_leader CROSS JOIN media_items m ON m.id=s.media_id
            WHERE s.leader_id=(SELECT leader_id FROM photo_stack_members WHERE media_id=?)
              AND {_VISIBLE} ORDER BY m.id!=?,m.id""", (mid, mid)).fetchall()
        if len(rows) < 2 or rows[0]["id"] != mid:
            return []
        digest = rows[0]["full_sha256"]
        return [dict(id=r["id"], filename=r["filename"],
                     kind="original" if r["id"] == mid else
                     "exact" if digest and r["full_sha256"] == digest else "similar") for r in rows]

    @staticmethod
    def _page_domains(where: str) -> tuple[str, ...]:
        domains = ["media", "stacks"]
        if "album_items" in where:
            domains.append("albums")
        if "media_tags" in where or "tags" in where:
            domains.append("tags")
        if "face_detections" in where:
            domains.append("faces")
        return tuple(domains)

    @staticmethod
    def _page_impl(conn, where, args, order, limit, offset=0, cursor=None, cache=None):
        started_tx = False
        if not conn.in_transaction:
            conn.execute("BEGIN")
            started_tx = True
        try:
            key = timeline_key(order)
            # Select one matching tile per stack before pagination. Only duplicate
            # members take part in ranking; pending photos remain individually visible.
            # Unary + keeps SQLite from probing (leader_id, media_id) for every
            # combination of a stack leader and a filtered photo ID (e.g. person).
            # Both IDs are integer primary keys. Probe by leader, then filter.
            duplicate_sql = f"""SELECT id FROM (
                SELECT m.id, row_number() OVER (
                    PARTITION BY s.leader_id ORDER BY {key} {order},m.id {order}
                ) AS pos
                FROM photo_stack_members s INDEXED BY idx_stack_leader CROSS JOIN media_items m ON m.id=+s.media_id
                WHERE s.leader_id IN (SELECT leader_id FROM photo_stack_members
                                       WHERE media_id!=leader_id) AND {where}
            ) WHERE pos>1"""

            def _compute_skip_and_total() -> tuple[str | None, int]:
                skip = [r[0] for r in conn.execute(duplicate_sql, args)]
                raw_total = conn.execute(
                    f"SELECT count(*) FROM media_items m WHERE {where}", args
                ).fetchone()[0]
                skip_json = json.dumps(skip) if skip else None
                return skip_json, int(raw_total) - len(skip)

            if cache is not None:
                domains = PhotoStacks._page_domains(where)
                rev_before = cache.revisions.snapshot(domains)
                stack_row = conn.execute("SELECT revision FROM photo_stack_state LIMIT 1").fetchone()
                stack_db_rev = int(stack_row[0]) if stack_row is not None else 0
                cache_key = ("photo_stacks_page", stack_db_rev, where, tuple(args), order)
                skip_json, total = cache.get_or_compute(
                    cache_key,
                    domains,
                    _compute_skip_and_total,
                )
                # If a concurrent write occurred while we acquired the snapshot or checked cache,
                # recompute directly on our consistent read snapshot so skip_json & rows match 100%.
                if cache.revisions.snapshot(domains) != rev_before:
                    skip_json, total = _compute_skip_and_total()
            else:
                skip_json, total = _compute_skip_and_total()

            params = list(args)
            page_where = where
            if skip_json:
                page_where += " AND m.id NOT IN (SELECT value FROM json_each(?))"
                params.append(skip_json)
            if cursor:
                cmp = ">" if order == "ASC" else "<"
                page_where += f" AND ({key},m.id) {cmp} (?,?)"
                params.extend(cursor)
            # Deferred join: sort/paginate only lightweight (timeline_key, id) pairs,
            # then fetch full media_items rows + pair/stack counts for the final page only.
            rows = conn.execute(f"""
                WITH page_ids AS (
                    SELECT m.id, {key} AS timeline_key
                    FROM media_items m
                    WHERE {page_where}
                    ORDER BY {key} {order}, m.id {order}
                    LIMIT ? OFFSET ?
                )
                SELECT m.*, p.timeline_key,
                    (SELECT COUNT(*) FROM media_items pm WHERE pm.pair_group_id=m.pair_group_id
                     AND pm.is_missing=0) AS pair_count,
                    MAX(1,(SELECT COUNT(*) FROM photo_stack_members s WHERE s.leader_id=
                           (SELECT leader_id FROM photo_stack_members WHERE media_id=m.id))) AS stack_count
                FROM page_ids p
                JOIN media_items m ON m.id = p.id
                ORDER BY p.timeline_key {order}, p.id {order}""",
                (*params, limit, offset))
            return [dict(row) for row in rows], total
        finally:
            if started_tx and conn.in_transaction:
                conn.rollback()

    class _PageDescriptor:
        def __get__(self, obj, objtype=None):
            cache = (
                obj.db.query_cache
                if obj is not None and getattr(obj, "db", None) is not None
                else None
            )

            def _call(conn, where, args, order, limit, offset=0, cursor=None):
                return PhotoStacks._page_impl(
                    conn, where, args, order, limit, offset=offset, cursor=cursor, cache=cache
                )

            return _call

    page = _PageDescriptor()
