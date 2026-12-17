"""Exercise legacy migration, restart, incremental updates and indexed reads."""
import sqlite3
import struct
from unittest.mock import patch

from dasfolio.db import Database, SCHEMA_SQL
from dasfolio.similar import _Leaders


def add(conn, mid, digest=None, vector=None):
    conn.execute("""INSERT INTO media_items(id,storage_id,rel_path,filename,dir_path,stem,ext,
        media_type,index_stage,full_sha256,created_at,updated_at)
        VALUES (?,1,?,?,'','a','jpg','photo','geocoded',?,'now','now')""",
        (mid, str(mid), str(mid), digest))
    if vector:
        conn.execute("""INSERT INTO ai_media_state(media_id,scene_stage,scene_embedding_blob,updated_at)
                        VALUES (?,'done',?,'now')""", (mid, struct.pack('ff', *vector)))


def legacy(path):
    conn = sqlite3.connect(path)
    conn.executescript(SCHEMA_SQL)
    conn.execute("""INSERT INTO storages(name,root_abs_path,last_mount_path,status,created_at,updated_at)
                    VALUES ('test','/tmp','/tmp','online','now','now')""")
    add(conn, 1, "copy")
    add(conn, 2, "copy", (1, 0))
    add(conn, 3, "other", (0.99, 0.01))
    add(conn, 4, "four", (0, 1))
    conn.commit()
    conn.close()
    return Database(path)


def test_upgrade_restart_and_indexed_reads(tmp_path):
    path = tmp_path / "archive.db"
    db = legacy(path)
    with db.read() as c:
        assert db.photo_stacks.details(c, 1) == []
        assert db.photo_stacks.page(c, "1", [], "DESC", 5)[1] == 4
    assert db.photo_stacks.process() == 4
    db = Database(path)
    with patch.object(_Leaders, "assign", side_effect=AssertionError("recomputed")):
        assert db.photo_stacks.process() == 0
        with db.read() as c:
            queries = []
            c.set_trace_callback(queries.append)
            assert [r["id"] for r in db.photo_stacks.details(c, 1)] == [1, 2, 3]
            assert db.photo_stacks.page(c, "1", [], "DESC", 5)[1] == 2
            assert not any("ai_media_state" in q or "embedding" in q for q in queries)
            plan = list(c.execute("EXPLAIN QUERY PLAN " + queries[0]))
            assert "idx_stack_leader" in plan[0][3]
            assert not any("SCAN m" in r[3] for r in plan)
    with db.write() as c:
        c.execute("UPDATE media_items SET favorite=1,rating=5")
        c.execute("UPDATE ai_media_state SET face_stage='done',updated_at='later'")
    assert db.photo_stacks.process() == 0
    with db.write() as c:
        add(c, 5, "new", (1, 0))
    assert db.photo_stacks.process() == 1
    with db.read() as c:
        assert len(db.photo_stacks.details(c, 5)) == 4
    with db.write() as c:
        c.execute("UPDATE ai_media_state SET scene_embedding_blob=? WHERE media_id=5",
                  (struct.pack('ff', 0, 1),))
    assert db.photo_stacks.process() == 1
    with db.read() as c:
        assert [r["id"] for r in db.photo_stacks.details(c, 5)] == [5, 4]


def test_interrupt_resume_and_leader_removal(tmp_path, monkeypatch):
    path = tmp_path / "archive.db"
    db = legacy(path)
    monkeypatch.setattr("dasfolio.similar._BATCH", 2)
    original = _Leaders.assign
    calls = []

    def interrupt(self, rows, stop):
        calls.append(len(rows))
        if len(calls) == 2:
            stop.set()
        return original(self, rows, stop)

    with patch.object(_Leaders, "assign", interrupt):
        assert db.photo_stacks.process() == 2
    db = Database(path)
    assert db.photo_stacks.process() == 2
    with db.write() as c:
        assert len(db.photo_stacks.details(c, 3)) == 3
        c.execute("DELETE FROM media_items WHERE id=1")
        assert db.photo_stacks.details(c, 1) == []
    assert db.photo_stacks.process() == 2
    with db.write() as c:
        assert [r["id"] for r in db.photo_stacks.details(c, 2)] == [2, 3]
        c.execute("UPDATE media_items SET hidden=1 WHERE id=2")
        assert db.photo_stacks.details(c, 3) == []
    assert db.photo_stacks.process() == 1
    with db.write() as c:
        c.execute("DELETE FROM storages")
    assert db.photo_stacks.process() == 0


def test_concurrent_edit_keeps_pending_ticket(tmp_path):
    db = legacy(tmp_path / "archive.db")
    original = _Leaders.assign

    def change(self, rows, stop):
        result = original(self, rows, stop)
        with db.write() as c:
            c.execute("UPDATE media_items SET hidden=1 WHERE id=3")
        return result

    with patch.object(_Leaders, "assign", change):
        assert db.photo_stacks.process() == 0
    assert db.photo_stacks.process() == 3
    with db.read() as c:
        assert len(db.photo_stacks.details(c, 1)) == 2
        assert db.photo_stacks.details(c, 3) == []


def test_background_startup_and_shutdown(tmp_path, monkeypatch):
    import time
    from fastapi.testclient import TestClient
    from dasfolio.app import create_app

    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path))
    app = create_app(enable_mount_watcher=False)
    db = app.state.dasfolio.db
    with db.write() as c:
        c.execute("""INSERT INTO storages(name,root_abs_path,last_mount_path,status,created_at,updated_at)
                     VALUES ('test','/tmp','/tmp','online','now','now')""")
        add(c, 1, "same")
        add(c, 2, "same")
    with TestClient(app) as client:
        deadline = time.monotonic() + 5
        while True:
            payload = client.get("/api/media?stack_similar=true").json()
            if not payload["stacks_pending"]:
                break
            assert time.monotonic() < deadline
            time.sleep(0.05)
        assert payload["total"] == 1
        assert payload["items"][0]["stack_count"] == 2
        assert len(client.get("/api/media/1/similar").json()) == 2
    assert not db.photo_stacks._thread.is_alive()


def test_direct_folder_extraction_and_catalog_upgrade(tmp_path):
    from dasfolio.media_utils import build_extracted_metadata

    def extract(path, **exif):
        return build_extracted_metadata(tmp_path / path, path, "photo", 0, {"Make": "Test", **exif})

    nested = "20300102/photos/a.jpg"
    dated = "20300102/2019-03-04/b.jpg"
    assert extract(nested).captured_at is None
    assert extract(dated).captured_at.startswith("2019-03-04")
    assert extract(dated, DateTimeOriginal="2020:01:01 13:00:00").date_source == "exif"

    path = tmp_path / "archive.db"
    db = legacy(path)
    with db.write() as c:
        c.execute("DROP TABLE catalog_migrations")
        for mid, rel, source in [(1, nested, "folder"), (2, dated, "folder"),
                                 (3, "photos/c.jpg", "manual"), (4, "photos/d.jpg", "exif")]:
            c.execute("""UPDATE media_items SET rel_path=?, date_source=?, captured_at='2030-01-02',
                         capture_year=2030,capture_month=1,capture_day=2 WHERE id=?""", (rel, source, mid))
            db.attach_date_tags(c, mid, 2030, 1)
            db.refresh_fts_for_media(c, mid)
    db = Database(path)
    with db.read() as c:
        rows = c.execute("""SELECT captured_at,date_source,capture_year,capture_month,capture_day
                            FROM media_items ORDER BY id""").fetchall()
        assert tuple(rows[0]) == (None,) * 5
        assert tuple(rows[1])[1:] == ("folder", 2019, 3, 4)
        assert [tuple(r)[:2] for r in rows[2:]] == [("2030-01-02", "manual"), ("2030-01-02", "exif")]
        tags = [r[0] for r in c.execute("SELECT tag_names FROM media_fts ORDER BY rowid")]
        assert "2030" not in tags[0] + tags[1] and "2019-03" in tags[1]
        assert db.photo_stacks.page(c, "1", [], "DESC", 5)[0][-1]["id"] == 1
        assert c.execute("SELECT count(*) FROM ai_media_state WHERE scene_stage='done'").fetchone()[0] == 3
    with db.write() as c:
        for rel, expected in [(nested, None), (dated, "folder"), ("photos/20170502.jpg", "filename")]:
            c.execute("UPDATE media_items SET rel_path=? WHERE id=2", (rel + ".jpg",))
            row = c.execute("SELECT * FROM media_items WHERE id=2").fetchone()
            db.correct_folder_date(c, row, "now", moved=True)
            assert c.execute("SELECT date_source FROM media_items WHERE id=2").fetchone()[0] == expected
    with patch.object(Database, "correct_folder_date", side_effect=AssertionError("ran twice")):
        Database(path)
