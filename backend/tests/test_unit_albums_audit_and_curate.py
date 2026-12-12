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
