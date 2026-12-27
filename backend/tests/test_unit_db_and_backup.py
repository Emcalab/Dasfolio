"""Unit tests for SQLite WAL checkpoint, backup validation, FTS5 rowid sync, and Safe Eject / Shutdown APIs."""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from dasfolio.app import create_app
from dasfolio.db import Database


def test_database_wal_checkpoint_and_backup_validation(tmp_path: Path) -> None:
    db_path = tmp_path / "core.db"
    db = Database(db_path)

    wal = db.wal_checkpoint()
    assert wal["ok"] is True
    assert wal["busy"] == 0

    # Valid online backup passes validation
    bak_path = tmp_path / "valid_backup.db"
    db.backup_to(bak_path)
    Database.validate_backup_file(bak_path)

    # Empty file rejected
    empty_file = tmp_path / "empty.db"
    empty_file.write_bytes(b"")
    with pytest.raises(ValueError):
        Database.validate_backup_file(empty_file)

    # Non-SQLite file rejected
    corrupt = tmp_path / "corrupt.db"
    corrupt.write_bytes(b"totally corrupted bytes")
    with pytest.raises(ValueError):
        Database.validate_backup_file(corrupt)

    # Valid SQLite DB missing Dasfolio schema tables rejected
    wrong_schema = tmp_path / "wrong_schema.db"
    conn = sqlite3.connect(str(wrong_schema))
    conn.execute("CREATE TABLE other (id INTEGER PRIMARY KEY)")
    conn.commit()
    conn.close()
    with pytest.raises(ValueError):
        Database.validate_backup_file(wrong_schema)


def test_fts5_rowid_alignment_and_migration(tmp_path: Path) -> None:
    db_path = tmp_path / "fts.db"
    db = Database(db_path)
    with db.write() as conn:
        sid = int(
            conn.execute(
                """
                INSERT INTO storages (name, root_abs_path, last_mount_path, status, created_at, updated_at)
                VALUES ('S1', '/tmp/s1', '/', 'online', '2026-01-01', '2026-01-01')
                """
            ).lastrowid
        )
        mid = int(
            conn.execute(
                """
                INSERT INTO media_items (
                    storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                    file_size, mtime_ns, created_at, updated_at
                ) VALUES (?, 'a/sunset.jpg', 'a', 'sunset.jpg', 'sunset', '.jpg', 'photo', 100, 1, '2026-01-01', '2026-01-01')
                """,
                (sid,),
            ).lastrowid
        )
        db.attach_tag(conn, mid, "노을", "user", "user")
        db.refresh_fts_for_media(conn, mid)

        row = conn.execute(
            "SELECT rowid, media_id, tag_names FROM media_fts WHERE rowid = ?", (mid,)
        ).fetchone()
        assert row is not None
        assert row["rowid"] == mid
        assert row["media_id"] == mid
        assert "노을" in row["tag_names"]

        # Re-refresh updates cleanly without duplicate rows
        db.attach_tag(conn, mid, "제주", "user", "user")
        db.refresh_fts_for_media(conn, mid)
        cnt = conn.execute("SELECT COUNT(*) FROM media_fts WHERE rowid = ?", (mid,)).fetchone()[0]
        assert cnt == 1


def test_safe_eject_and_prepare_shutdown_and_atomic_restore(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg_dir = tmp_path / "cfg"
    das_root = tmp_path / "DAS"
    das_root.mkdir(parents=True)
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))

    img = das_root / "photo1.jpg"
    Image.new("RGB", (320, 240), (120, 150, 200)).save(img, format="JPEG")

    app = create_app(enable_mount_watcher=False)
    with TestClient(app) as client:
        st = client.post(
            "/api/storages",
            json={"name": "UnitDAS", "root_abs_path": str(das_root), "start_scan_now": False},
        )
        assert st.status_code == 200

        # Safe eject (pause only: quiesced but disk not ejected yet)
        ej = client.post("/api/indexer/safe-eject", json={"eject_volumes": False}).json()
        assert ej["quiesced"] is True
        assert ej["tasks_quiesced"] is True
        assert ej["volumes_ejected"] is False
        assert ej["safe_to_unplug"] is False

        # Safe eject (eject_volumes=True on internal tmp_path skips internal disk safely)
        ej2 = client.post("/api/indexer/safe-eject", json={"eject_volumes": True}).json()
        assert ej2["safe_to_unplug"] is True
        assert len(ej2["skipped_internal"]) == 1

        # Valid backup + atomic restore creates rollback backup
        bak = tmp_path / "snap.db"
        app.state.dasfolio.db.backup_to(bak)
        rest = client.post("/api/settings/restore", json={"backup_path": str(bak)}).json()
        assert rest["ok"] is True
        assert Path(rest["rollback_backup"]).exists()

        # Prepare shutdown closes SSE streams & checkpoints WAL cleanly
        prep = client.post("/api/system/prepare-shutdown").json()
        assert prep["ok"] is True
        assert prep["indexer_quiesced"] is True
        assert prep["ai_stopped"] is True
