"""Unit & E2E tests for full DB export and fresh-install file restore."""
from __future__ import annotations

import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from dasfolio.app import create_app
from dasfolio.db import Database


def test_export_backup_browse_db_files_and_fresh_install_restore_e2e(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Export DB to arbitrary external folder, discover it via browse-dirs, and restore on a fresh Mac install."""
    cfg_a = tmp_path / "cfg_source_mac"
    das_dir = tmp_path / "das_photos"
    (das_dir / "2025").mkdir(parents=True)
    export_dir = tmp_path / "external_backup_drive"
    export_dir.mkdir(parents=True)
    # Also simulate a hidden .dasfolio_cache/backups dir
    hidden_cache = export_dir / ".dasfolio_cache"
    hidden_cache.mkdir()

    Image.new("RGB", (320, 240), (30, 120, 210)).save(das_dir / "2025" / "IMG_001.jpg", format="JPEG")
    Image.new("RGB", (320, 240), (200, 90, 60)).save(das_dir / "2025" / "IMG_002.jpg", format="JPEG")

    # --- Step 1: Original Mac creates photos, album + rule, and exports DB ---
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_a))
    app_a = create_app(enable_mount_watcher=False)
    with TestClient(app_a) as client_a:
        st_res = client_a.post(
            "/api/storages",
            json={"name": "ArchiveDAS", "root_abs_path": str(das_dir), "start_scan_now": False},
        )
        assert st_res.status_code == 200
        sid = st_res.json()["id"]

        client_a.post("/api/indexer/start", json={"job_type": "incremental"})
        for _ in range(80):
            if client_a.get("/api/indexer/status").json()["state"] in ("completed", "idle"):
                break
            time.sleep(0.05)

        sf = client_a.post(
            "/api/albums/save-from-filter",
            json={
                "mode": "create",
                "name": "2025 베스트",
                "auto_add": True,
                "recursive": True,
                "folders": [{"storage_id": sid, "dir_path": "2025"}],
                "filter": {"stack_pairs:false": None} if False else {},
            },
        )
        assert sf.status_code == 200
        assert sf.json()["total_in_album"] == 2

        # Security / validation checks on export endpoint
        assert client_a.post(
            "/api/settings/backup/export",
            json={"dest_dir": str(tmp_path / "does_not_exist")},
        ).status_code == 400
        assert client_a.post(
            "/api/settings/backup/export",
            json={"dest_dir": str(export_dir), "filename": "../escape.db"},
        ).status_code == 400

        # Valid export
        exp = client_a.post(
            "/api/settings/backup/export",
            json={"dest_dir": str(export_dir)},
        )
        assert exp.status_code == 200
        exp_data = exp.json()
        assert exp_data["ok"] is True
        assert exp_data["filename"].startswith("dasfolio_")
        assert exp_data["filename"].endswith(".db")
        assert exp_data["size_bytes"] > 0

        exported_path = Path(exp_data["path"])
        assert exported_path.is_file()
        Database.validate_backup_file(exported_path)

        # browse-dirs with file_ext=.db & include_hidden=true lists both .db file and .dasfolio_cache
        b_res = client_a.get(
            "/api/system/browse-dirs",
            params={"path": str(export_dir), "file_ext": ".db", "include_hidden": "true"},
        )
        assert b_res.status_code == 200
        b_data = b_res.json()
        assert any(f["path"] == str(exported_path) for f in b_data["files"])
        assert any(e["name"] == ".dasfolio_cache" for e in b_data["entries"])

        # Default browse-dirs still hides .dasfolio_cache and returns empty files
        b_default = client_a.get("/api/system/browse-dirs", params={"path": str(export_dir)})
        assert b_default.status_code == 200
        assert not any(e["name"] == ".dasfolio_cache" for e in b_default.json()["entries"])
        assert b_default.json()["files"] == []

    # --- Step 2: Fresh formatted Mac (empty config dir, 0 storages, 0 albums) restores directly ---
    cfg_b = tmp_path / "cfg_fresh_mac"
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_b))
    app_b = create_app(enable_mount_watcher=False)
    with TestClient(app_b) as client_b:
        assert client_b.get("/api/storages").json()["storages"] == []
        assert client_b.get("/api/albums").json()["albums"] == []

        rest = client_b.post("/api/settings/restore", json={"backup_path": str(exported_path)})
        assert rest.status_code == 200
        assert rest.json()["ok"] is True

        # Everything (storages, media, albums, rules) is immediately restored!
        storages = client_b.get("/api/storages").json()["storages"]
        assert len(storages) == 1
        assert storages[0]["name"] == "ArchiveDAS"

        albums = client_b.get("/api/albums").json()["albums"]
        assert len(albums) == 1
        assert albums[0]["name"] == "2025 베스트"
        assert albums[0]["item_count"] == 2
        assert len(albums[0]["rules"]) == 1

        media = client_b.get("/api/media").json()["items"]
        assert len(media) == 2


def test_export_backup_rejects_active_db_and_existing_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Export must refuse overwriting the live DB or an existing file."""
    cfg_dir = tmp_path / "cfg_guard"
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))
    app = create_app(enable_mount_watcher=False)
    state = app.state.dasfolio

    with TestClient(app) as client:
        active_db = Path(state.bootstrap.db_path).resolve()
        # 1) Reject targeting the live database file directly
        r_live = client.post(
            "/api/settings/backup/export",
            json={"dest_dir": str(active_db.parent), "filename": active_db.name},
        )
        assert r_live.status_code == 400

        # 2) Reject overwriting an already-existing export file
        out_dir = tmp_path / "exports"
        out_dir.mkdir()
        r_first = client.post(
            "/api/settings/backup/export",
            json={"dest_dir": str(out_dir), "filename": "snapshot.db"},
        )
        assert r_first.status_code == 200
        r_dup = client.post(
            "/api/settings/backup/export",
            json={"dest_dir": str(out_dir), "filename": "snapshot.db"},
        )
        assert r_dup.status_code == 409
