"""Unit tests for albums, smart categories, batch curation, directory browsing, audit, and dashboard APIs."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from dasfolio.app import create_app


def test_albums_smart_categories_batch_curate_and_browse(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg_dir = tmp_path / "cfg_curate"
    das_root = tmp_path / "CurateDAS"
    (das_root / "2025_Spring").mkdir(parents=True)
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))

    for idx in range(3):
        Image.new("RGB", (300, 200), (80 + idx * 40, 120, 160)).save(
            das_root / "2025_Spring" / f"PIC_{idx}.jpg", format="JPEG"
        )

    app = create_app(enable_mount_watcher=False)
    with TestClient(app) as client:
        # Directory browser API
        br = client.get("/api/system/browse-dirs", params={"path": str(das_root)}).json()
        assert br["current"] == str(das_root.resolve())
        assert any(e["name"] == "2025_Spring" for e in br["entries"])

        st = client.post(
            "/api/storages",
            json={"name": "CurateDAS", "root_abs_path": str(das_root), "start_scan_now": True},
        )
        assert st.status_code == 200
        # Wait briefly for 3 tiny files to finish indexing
        import time

        for _ in range(80):
            if client.get("/api/indexer/status").json()["state"] in ("completed", "idle"):
                break
            time.sleep(0.05)

        items = client.get("/api/media").json()["items"]
        assert len(items) == 3
        ids = [it["id"] for it in items]

        # Albums CRUD
        alb = client.post("/api/albums", json={"name": "봄 여행", "description": "테스트 앨범"}).json()
        alb_id = alb["id"]
        assert any(a["id"] == alb_id for a in client.get("/api/albums").json()["albums"])

        # Batch curation: favorite, rating, pick_flag, tag, and add to album
        batch_res = client.post(
            "/api/media/batch",
            json={
                "media_ids": ids[:2],
                "favorite": True,
                "rating": 5,
                "pick_flag": "pick",
                "add_tags": ["베스트컷"],
                "add_album_id": alb_id,
            },
        )
        assert batch_res.status_code == 200

        # Filter by album, favorite, pick_flag, min_rating, and tag search
        assert client.get("/api/media", params={"album_id": alb_id}).json()["total"] == 2
        assert client.get("/api/media", params={"favorite": "true"}).json()["total"] == 2
        assert client.get("/api/media", params={"pick_flag": "pick"}).json()["total"] == 2
        assert client.get("/api/media", params={"min_rating": 5}).json()["total"] == 2
        assert client.get("/api/media", params={"q": "베스트컷"}).json()["total"] == 2

        # Smart Categories CRUD
        sc = client.post(
            "/api/smart-categories",
            json={"name": "5점 베스트", "icon": "star", "filter": {"min_rating": 5}},
        ).json()
        sc_id = sc["id"]
        assert any(c["id"] == sc_id for c in client.get("/api/smart-categories").json()["smart_categories"])
        assert client.delete(f"/api/smart-categories/{sc_id}").status_code == 200

        # Directories summary & Dashboard KPIs
        dirs = client.get("/api/directories").json()["directories"]
        assert len(dirs) == 1 and dirs[0]["dir_path"] == "2025_Spring"
        # Populate camera/lens/city metadata and verify dashboard, facets, and media filters
        db = app.state.dasfolio.db
        with db.write() as conn:
            conn.execute(
                """
                UPDATE media_items
                SET camera_model = 'SONY ILCE-7M4',
                    lens_model = 'FE 35mm F1.4 GM',
                    place_country = '대한민국',
                    place_admin1 = '경기도',
                    place_admin2 = '수원시'
                WHERE id IN (?, ?)
                """,
                (ids[0], ids[1]),
            )
            conn.execute(
                """
                UPDATE media_items
                SET camera_model = 'SONY ILCE-7M4',
                    lens_model = 'FE 85mm F1.4 GM II',
                    place_country = '대한민국',
                    place_admin1 = '경기도',
                    place_admin2 = '성남시 분당구'
                WHERE id = ?
                """,
                (ids[2],),
            )

        dash = client.get("/api/dashboard").json()
        assert dash["overview"]["favorite_count"] == 2
        assert dash["overview"]["album_count"] == 1
        assert dash["top_lenses"][0] == {"lens_model": "FE 35mm F1.4 GM", "count": 2}
        assert dash["top_lenses"][1] == {"lens_model": "FE 85mm F1.4 GM II", "count": 1}
        assert dash["top_places"][0] == {
            "country": "대한민국",
            "admin1": "경기도",
            "admin2": "수원시",
            "count": 2,
        }
        assert dash["top_places"][1] == {
            "country": "대한민국",
            "admin1": "경기도",
            "admin2": "성남시 분당구",
            "count": 1,
        }

        facets = client.get("/api/facets").json()
        assert any(l["lens_model"] == "FE 35mm F1.4 GM" and l["count"] == 2 for l in facets["lenses"])
        assert any(p["admin2"] == "성남시 분당구" and p["count"] == 1 for p in facets["places"])

        # Filter media by lens_model and place_admin2
        assert client.get("/api/media", params={"lens_model": "FE 35mm F1.4 GM"}).json()["total"] == 2
        assert client.get("/api/media", params={"lens_model": "FE 85mm F1.4 GM II"}).json()["total"] == 1
        assert (
            client.get(
                "/api/media",
                params={"place_country": "대한민국", "place_admin1": "경기도", "place_admin2": "수원시"},
            ).json()["total"]
            == 2
        )
        assert (
            client.get(
                "/api/media",
                params={"place_country": "대한민국", "place_admin1": "경기도", "place_admin2": "성남시 분당구"},
            ).json()["total"]
            == 1
        )

        # Save filtered results directly into a new album, then append another filter into it
        created_from_filter = client.post(
            "/api/albums/save-from-filter",
            json={
                "mode": "create",
                "name": "수원 스냅",
                "description": "35mm 스냅",
                "filter": {"lens_model": "FE 35mm F1.4 GM"},
            },
        )
        assert created_from_filter.status_code == 200
        cf_data = created_from_filter.json()
        assert cf_data["added_count"] == 2
        assert cf_data["total_in_album"] == 2

        appended = client.post(
            "/api/albums/save-from-filter",
            json={
                "mode": "append",
                "album_id": cf_data["album_id"],
                "filter": {"lens_model": "FE 85mm F1.4 GM II"},
            },
        )
        assert appended.status_code == 200
        assert appended.json()["added_count"] == 1
        assert appended.json()["total_in_album"] == 3

        # Delete album leaves media untouched
        assert client.delete(f"/api/albums/{alb_id}").status_code == 200
        assert client.delete(f"/api/albums/{cf_data['album_id']}").status_code == 200
        assert client.get("/api/media").json()["total"] == 3


def test_smart_hierarchical_korean_and_storage_search(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import time
    import unicodedata

    cfg_dir = tmp_path / "cfg_search"
    das_okinawa = tmp_path / "2024_오키나와가족여행"
    das_paris = tmp_path / "Paris_Trip"
    (das_okinawa / unicodedata.normalize("NFD", "나하_필름스캔")).mkdir(parents=True)
    das_paris.mkdir(parents=True)
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))

    Image.new("RGB", (200, 150), (30, 140, 210)).save(
        das_okinawa / unicodedata.normalize("NFD", "나하_필름스캔") / "FILM_001.jpg",
        format="JPEG",
    )
    Image.new("RGB", (200, 150), (200, 120, 90)).save(
        das_paris / "EIFFEL_001.jpg",
        format="JPEG",
    )

    app = create_app(enable_mount_watcher=False)
    with TestClient(app) as client:
        assert (
            client.post(
                "/api/storages",
                json={"name": "오키나와 필름", "root_abs_path": str(das_okinawa), "start_scan_now": False},
            ).status_code
            == 200
        )
        assert (
            client.post(
                "/api/storages",
                json={"name": "파리 여행", "root_abs_path": str(das_paris), "start_scan_now": False},
            ).status_code
            == 200
        )
        client.post("/api/indexer/start", json={"job_type": "incremental"})
        for _ in range(80):
            if client.get("/api/indexer/status").json()["state"] in ("completed", "idle"):
                break
            time.sleep(0.05)

        # Populate SONY camera on Okinawa photo to test multi-token expansion ("일본 소니")
        with app.state.dasfolio.db.write() as conn:
            conn.execute(
                "UPDATE media_items SET camera_model = 'SONY ILCE-7M4' WHERE filename = 'FILM_001.jpg'"
            )

        # 1) "일본" finds GPS-free Okinawa photo via geographic hierarchy + NFD/storage matching
        res_jp = client.get("/api/media", params={"q": "일본"}).json()
        assert res_jp["total"] == 1
        assert res_jp["items"][0]["filename"] == "FILM_001.jpg"

        # 2) Korean partial substring inside compound/NFD folder name ("오키나와", "키나와", "가족", "스캔")
        assert client.get("/api/media", params={"q": "오키나와"}).json()["total"] == 1
        assert client.get("/api/media", params={"q": "키나와"}).json()["total"] == 1
        assert client.get("/api/media", params={"q": "가족"}).json()["total"] == 1
        assert client.get("/api/media", params={"q": "스캔"}).json()["total"] == 1
        assert client.get("/api/media", params={"q": "일본 소니"}).json()["total"] == 1
        assert client.get("/api/media", params={"q": "일본 캐논"}).json()["total"] == 0

        # 3) "유럽" finds Paris photo via geographic hierarchy
        res_eu = client.get("/api/media", params={"q": "유럽"}).json()
        assert res_eu["total"] == 1
        assert res_eu["items"][0]["filename"] == "EIFFEL_001.jpg"


def test_album_save_selection_priority_and_latest_captured_at(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import time

    cfg_dir = tmp_path / "cfg_album_prio"
    das_dir = tmp_path / "das_prio"
    (das_dir / "Trip").mkdir(parents=True)
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))

    for idx in range(3):
        Image.new("RGB", (320, 240), (40 + idx * 50, 90, 180)).save(
            das_dir / "Trip" / f"IMG_{idx + 1:03d}.jpg",
            format="JPEG",
        )

    app = create_app(enable_mount_watcher=False)
    with TestClient(app) as client:
        st_res = client.post(
            "/api/storages",
            json={"name": "TripDAS", "root_abs_path": str(das_dir), "start_scan_now": False},
        )
        assert st_res.status_code == 200
        sid = st_res.json()["id"]

        client.post("/api/indexer/start", json={"job_type": "incremental"})
        for _ in range(80):
            if client.get("/api/indexer/status").json()["state"] in ("completed", "idle"):
                break
            time.sleep(0.05)

        items = sorted(client.get("/api/media").json()["items"], key=lambda x: x["filename"])
        assert len(items) == 3
        id1, id2, id3 = items[0]["id"], items[1]["id"], items[2]["id"]

        # Assign distinct capture dates: id1=2017 EXIF, id2=2025 EXIF, id3=2026 mtime (should be ignored)
        with app.state.dasfolio.db.write() as conn:
            conn.execute(
                "UPDATE media_items SET captured_at = '2017-08-06T03:09:58+00:00', date_source = 'exif' WHERE id = ?",
                (id1,),
            )
            conn.execute(
                "UPDATE media_items SET captured_at = '2025-03-10T12:00:00+00:00', date_source = 'exif' WHERE id = ?",
                (id2,),
            )
            conn.execute(
                "UPDATE media_items SET captured_at = '2026-12-30T00:00:00+00:00', date_source = 'mtime' WHERE id = ?",
                (id3,),
            )

        # 1) Explicit media_ids MUST strictly override folders & filter (only 1 selected photo added, never whole folder!)
        r_sel = client.post(
            "/api/albums/save-from-filter",
            json={
                "mode": "create",
                "name": "단일 선택 앨범",
                "media_ids": [id1],
                "folders": [{"storage_id": sid, "dir_path": "Trip"}],
                "filter": {"storage_id": sid, "dir_path": "Trip"},
                "auto_add": False,
            },
        )
        assert r_sel.status_code == 200
        sel_data = r_sel.json()
        assert sel_data["added_count"] == 1
        assert sel_data["total_in_album"] == 1

        # 2) Explicit media_ids + auto_add=True must be rejected with 422
        r_bad = client.post(
            "/api/albums/save-from-filter",
            json={
                "mode": "append",
                "album_id": sel_data["album_id"],
                "media_ids": [id2],
                "auto_add": True,
            },
        )
        assert r_bad.status_code == 422

        # 3) Create second album with id2 (2025 EXIF) and id3 (2026 mtime) -> latest_captured_at must ignore mtime
        r_alb2 = client.post(
            "/api/albums",
            json={"name": "2025 스냅", "description": "", "media_ids": [id2, id3]},
        )
        assert r_alb2.status_code == 200
        alb2_id = r_alb2.json()["id"]

        albums = {a["id"]: a for a in client.get("/api/albums").json()["albums"]}
        assert albums[sel_data["album_id"]]["latest_captured_at"] == "2017-08-06T03:09:58+00:00"
        assert albums[alb2_id]["latest_captured_at"] == "2025-03-10T12:00:00+00:00"


def test_album_create_deduplicates_rapid_duplicate_burst(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Rapid double-submit / IME double-Enter bursts must not create twin 0-item albums."""
    import time

    cfg_dir = tmp_path / "cfg_album_dedup"
    das_dir = tmp_path / "das_dedup"
    das_dir.mkdir(parents=True)
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))
    Image.new("RGB", (320, 240), (120, 140, 160)).save(das_dir / "IMG_001.jpg", format="JPEG")

    app = create_app(enable_mount_watcher=False)
    with TestClient(app) as client:
        st_res = client.post(
            "/api/storages",
            json={"name": "DedupDAS", "root_abs_path": str(das_dir), "start_scan_now": False},
        )
        assert st_res.status_code == 200
        client.post("/api/indexer/start", json={"job_type": "incremental"})
        for _ in range(80):
            if client.get("/api/indexer/status").json()["state"] in ("completed", "idle"):
                break
            time.sleep(0.05)
        mids = [m["id"] for m in client.get("/api/media").json()["items"]]
        assert len(mids) == 1

        # 1) Rapid duplicate POST /api/albums with same Korean name -> single album row
        r1 = client.post("/api/albums", json={"name": "가족 스냅", "description": ""})
        r2 = client.post("/api/albums", json={"name": "가족 스냅 ", "description": ""})
        assert r1.status_code == 200 and r2.status_code == 200
        assert r1.json()["id"] == r2.json()["id"]

        # 2) Rapid duplicate POST /api/albums/save-from-filter mode="create" -> single album row
        sf1 = client.post(
            "/api/albums/save-from-filter",
            json={"mode": "create", "name": "겨울 여행", "media_ids": [mids[0]]},
        )
        sf2 = client.post(
            "/api/albums/save-from-filter",
            json={"mode": "create", "name": "겨울 여행", "media_ids": [mids[0]]},
        )
        assert sf1.status_code == 200 and sf2.status_code == 200
        assert sf1.json()["album_id"] == sf2.json()["album_id"]

        albums = client.get("/api/albums").json()["albums"]
        assert len([a for a in albums if a["name"] == "가족 스냅"]) == 1
        assert len([a for a in albums if a["name"] == "겨울 여행"]) == 1
        winter = next(a for a in albums if a["name"] == "겨울 여행")
        assert winter["item_count"] == 1


def test_album_manual_cover_pin_dashboard_best_shot_and_clear(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Pinning an album cover updates both effective_cover_id and dashboard featured best shot."""
    import time

    cfg_dir = tmp_path / "cfg_album_cover"
    das_dir = tmp_path / "das_cover"
    das_dir.mkdir(parents=True)
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))
    Image.new("RGB", (640, 480), (40, 90, 200)).save(das_dir / "IMG_001.jpg", format="JPEG")
    Image.new("RGB", (640, 480), (200, 120, 40)).save(das_dir / "IMG_002.jpg", format="JPEG")

    app = create_app(enable_mount_watcher=False)
    with TestClient(app) as client:
        st_res = client.post(
            "/api/storages",
            json={"name": "CoverDAS", "root_abs_path": str(das_dir), "start_scan_now": False},
        )
        assert st_res.status_code == 200
        client.post("/api/indexer/start", json={"job_type": "incremental"})
        for _ in range(80):
            if client.get("/api/indexer/status").json()["state"] in ("completed", "idle"):
                break
            time.sleep(0.05)

        items = sorted(client.get("/api/media").json()["items"], key=lambda x: x["filename"])
        id1, id2 = items[0]["id"], items[1]["id"]

        # Create album containing only id1 and id2
        aid = client.post("/api/albums", json={"name": "베스트 테스트", "media_ids": [id1, id2]}).json()["id"]

        # Reject pinning a media_id not in the album
        bad = client.patch(f"/api/albums/{aid}", json={"cover_media_id": 999999})
        assert bad.status_code == 400

        # Pin id2 as album cover
        ok = client.patch(f"/api/albums/{aid}", json={"cover_media_id": id2})
        assert ok.status_code == 200

        alb = client.get("/api/albums").json()["albums"][0]
        assert alb["cover_media_id"] == id2
        assert alb["effective_cover_id"] == id2

        # Detail API reports is_cover=True for id2 and False for id1
        d2 = client.get(f"/api/media/{id2}").json()
        d1 = client.get(f"/api/media/{id1}").json()
        assert d2["albums"][0]["is_cover"] is True
        assert d1["albums"][0]["is_cover"] is False

        # Dashboard featured photos lead with pinned album cover id2
        dash = client.get("/api/dashboard").json()
        assert dash["featured"][0]["id"] == id2

        # Clear cover reverts cover_media_id to None
        clr = client.patch(f"/api/albums/{aid}", json={"clear_cover": True})
        assert clr.status_code == 200
        alb_after = client.get("/api/albums").json()["albums"][0]
        assert alb_after["cover_media_id"] is None

        # Pin id1 then remove id1 from album -> cover_media_id automatically cleared
        assert client.patch(f"/api/albums/{aid}", json={"cover_media_id": id1}).status_code == 200
        assert client.post("/api/media/batch", json={"media_ids": [id1], "remove_album_id": aid}).status_code == 200
        alb_removed = client.get("/api/albums").json()["albums"][0]
        assert alb_removed["cover_media_id"] is None
        assert alb_removed["effective_cover_id"] == id2

        # Re-add id1, pin id2, then mark id2 as exclude_from_cover -> auto-clears cover & excludes from dashboard!
        assert client.post("/api/media/batch", json={"media_ids": [id1], "add_album_id": aid}).status_code == 200
        assert client.patch(f"/api/media/{id2}", json={"favorite": True, "rating": 5}).status_code == 200
        assert client.patch(f"/api/albums/{aid}", json={"cover_media_id": id2}).status_code == 200
        assert client.patch(f"/api/media/{id2}", json={"exclude_from_cover": True}).status_code == 200

        alb_excl = client.get("/api/albums").json()["albums"][0]
        assert alb_excl["cover_media_id"] is None
        assert alb_excl["effective_cover_id"] == id1

        dash_excl = client.get("/api/dashboard").json()
        featured_ids = [f["id"] for f in dash_excl["featured"]]
        assert id2 not in featured_ids
        assert id1 in featured_ids

        # Explicitly pinning an excluded photo un-excludes it so manual override works
        assert client.patch(f"/api/albums/{aid}", json={"cover_media_id": id2}).status_code == 200
        assert client.get(f"/api/media/{id2}").json()["exclude_from_cover"] == 0
