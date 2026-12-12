"""Unit tests for GeoCLIP spatial clustering, GPS-less/dateless inference, EXIF protection, and dismiss API."""

from __future__ import annotations

import time
from pathlib import Path
from unittest.mock import patch

import numpy as np
from fastapi.testclient import TestClient
from PIL import Image

from dasfolio.ai_geo import GeoPrediction, aggregate_spatial_prediction
from dasfolio.ai_worker import ResumableAIWorker
from dasfolio.app import create_app
from dasfolio.folder_geo import match_folder_place, run_folder_location_inference
from dasfolio.geocoder import PlaceResult, get_geocoder


def test_aggregate_spatial_prediction_clusters_city_vs_diffuse() -> None:
    # Tight cluster of 4 Tokyo points (within 15 km) + 2 far noise points
    coords = np.array(
        [
            [35.6762, 139.6503],
            [35.6895, 139.6917],
            [35.6586, 139.7454],
            [35.7100, 139.8107],
            [48.8566, 2.3522],
            [40.7128, -74.0060],
        ],
        dtype=np.float32,
    )
    probs = np.array([0.24, 0.22, 0.20, 0.18, 0.08, 0.08], dtype=np.float32)

    res = aggregate_spatial_prediction(coords, probs, top_sim=0.34)
    assert res is not None
    lat, lon, conf, city_prob, region_prob, granularity = res
    assert 35.6 <= lat <= 35.75
    assert 139.6 <= lon <= 139.85
    assert city_prob >= 0.80
    assert region_prob >= 0.80
    assert conf >= 0.80
    assert granularity == "city"

    # Low cosine similarity (e.g. indoor/blank photo) must be rejected with 0 confidence
    low_sim = aggregate_spatial_prediction(coords, probs, top_sim=0.22)
    assert low_sim is not None
    assert low_sim[2] == 0.0

    # Diffuse predictions spread across continents yield low cluster confidence
    diffuse_coords = np.array(
        [
            [35.6762, 139.6503],
            [48.8566, 2.3522],
            [40.7128, -74.0060],
            [-33.8688, 151.2093],
            [51.5074, -0.1278],
        ],
        dtype=np.float32,
    )
    diffuse_probs = np.array([0.12, 0.11, 0.10, 0.09, 0.08], dtype=np.float32)
    diff_res = aggregate_spatial_prediction(diffuse_coords, diffuse_probs, top_sim=0.31)
    assert diff_res is not None
    assert diff_res[2] < 0.2


def test_folder_place_matching_and_rome_vatican_fix() -> None:
    m1 = match_folder_place("05. 여행 사진/[2016.02.21] 강릉 여행/2016-02-21-강릉여행")
    assert m1 is not None
    assert m1.place.country == "대한민국"
    assert "강릉" in m1.place.display

    m2 = match_folder_place("여행/202510_오키나와/2nd_backup(생일_만좌모_등등)")
    assert m2 is not None
    assert m2.place.country == "일본"
    assert "오키나와" in m2.place.display

    m3 = match_folder_place("수원_방화수류정_장안문_필름")
    assert m3 is not None
    assert "수원" in m3.place.display

    # Unrelated Korean words like 빈티지 must not false-match
    assert match_folder_place("2024_빈티지_필름_스캔") is None

    # Rome central coordinates outside Vatican walls resolve to Italy > Rome (not VA)
    geo = get_geocoder()
    rome = geo.lookup(41.8990, 12.4813)
    assert rome is not None
    assert rome.country == "이탈리아"
    vatican = geo.lookup(41.9029, 12.4534)
    assert vatican is not None
    assert vatican.country == "바티칸"


def _make_photo(path: Path, color: tuple[int, int, int]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (320, 240), color).save(path, format="JPEG", quality=90)


def test_geoclip_worker_estimates_gpsless_and_dateless_preserves_exif_and_supports_dismiss(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "cfg"))
    monkeypatch.setenv("DASFOLIO_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("DASFOLIO_CACHE_DIR", str(tmp_path / "cache"))

    das_dir = tmp_path / "old_archive"
    _make_photo(das_dir / "scanned_misc/old_tokyo_nodate.jpg", (180, 90, 90))
    _make_photo(das_dir / "seoul_trip/seoul_with_exif.jpg", (90, 180, 90))
    _make_photo(das_dir / "scanned_misc/indoor_ambiguous.jpg", (90, 90, 180))

    app = create_app(enable_mount_watcher=False)
    with TestClient(app) as client:
        # Register storage and index all 3 photos
        r = client.post(
            "/api/storages",
            json={
                "name": "Old Archive",
                "root_abs_path": str(das_dir),
                "thumb_location": "local",
                "auto_sync_enabled": False,
                "start_scan_now": True,
            },
        )
        assert r.status_code == 200

        for _ in range(80):
            st = client.get("/api/indexer/status").json()
            if st["state"] == "completed":
                break
            time.sleep(0.05)

        media = client.get("/api/media").json()["items"]
        by_name = {m["filename"]: m for m in media}
        assert len(by_name) == 3

        tokyo_id = by_name["old_tokyo_nodate.jpg"]["id"]
        seoul_id = by_name["seoul_with_exif.jpg"]["id"]
        indoor_id = by_name["indoor_ambiguous.jpg"]["id"]

        # Simulate:
        # - old_tokyo_nodate.jpg has NO GPS AND NO captured_at (truly dateless old photo!)
        # - seoul_with_exif.jpg has real EXIF GPS (must NEVER be overwritten!)
        # - indoor_ambiguous.jpg has NO GPS
        from dasfolio.config import load_bootstrap_config
        from dasfolio.db import Database

        db = Database(load_bootstrap_config().db_path)
        with db.write() as conn:
            conn.execute(
                """
                UPDATE media_items
                SET captured_at = NULL, capture_year = NULL, capture_month = NULL, capture_day = NULL,
                    date_source = NULL, gps_lat = NULL, gps_lon = NULL, gps_source = NULL,
                    place_country = NULL, place_admin1 = NULL, place_admin2 = NULL, place_display = NULL
                WHERE id = ?
                """,
                (tokyo_id,),
            )
            conn.execute(
                """
                UPDATE media_items
                SET gps_lat = 37.5665, gps_lon = 126.9780, gps_source = 'exif', gps_confidence = 1.0,
                    place_country = '대한민국', place_admin1 = '서울특별시', place_admin2 = '중구',
                    place_display = '대한민국 서울특별시 중구'
                WHERE id = ?
                """,
                (seoul_id,),
            )

        # Configure threshold to 0.65
        client.patch(
            "/api/settings/runtime",
            json={"ai_geoclip_enabled": True, "ai_geoclip_confidence_threshold": 0.65},
        )

        # Fake GeoCLIP engine returning high-conf Tokyo for tokyo_id and low-conf for indoor_id
        class _FakeGeoEngine:
            def _ensure_loaded(self, model_id: str = "") -> None:
                return None

            def predict_location(self, image_path: Path, model_id: str = "") -> GeoPrediction:
                if (
                    image_path.stem == str(tokyo_id)
                    or image_path.stem.startswith(f"{tokyo_id}_")
                    or "old_tokyo_nodate" in str(image_path)
                ):
                    return GeoPrediction(
                        lat=35.6762,
                        lon=139.6503,
                        confidence=0.87,
                        city_prob=0.87,
                        region_prob=0.91,
                        top_similarity=0.36,
                        granularity="city",
                        place=PlaceResult(
                            country="일본",
                            admin1="도쿄도",
                            admin2="도쿄",
                            locality="도쿄",
                            display="일본 도쿄도 도쿄",
                            aliases_en="Japan Tokyo",
                        ),
                    )
                return GeoPrediction(
                    lat=48.8566,
                    lon=2.3522,
                    confidence=0.22,
                    city_prob=0.14,
                    region_prob=0.22,
                    top_similarity=0.19,
                    granularity="region",
                    place=PlaceResult(
                        country="프랑스",
                        admin1="파리",
                        admin2="",
                        locality="",
                        display="프랑스 파리",
                        aliases_en="France Paris",
                    ),
                )

        def _fake_inspect(kind: str, model_id: str) -> dict:
            if kind == "geo":
                return {"downloaded": True, "cache_path": "/tmp/geo", "disk_bytes": 123456}
            return {"downloaded": False, "cache_path": "/tmp/other", "disk_bytes": 0}

        with (
            patch("dasfolio.ai_worker.get_geo_engine", return_value=_FakeGeoEngine()),
            patch("dasfolio.ai_models.inspect_local_model", side_effect=_fake_inspect),
            patch("dasfolio.ai_worker.inspect_local_model", side_effect=_fake_inspect),
        ):
            start_res = client.post("/api/ai/start", json={"mode": "geo"})
            assert start_res.status_code == 200

            for _ in range(80):
                ai_st = client.get("/api/ai/status").json()
                if ai_st["state"] == "completed":
                    break
                time.sleep(0.05)

            assert ai_st["state"] == "completed"
            assert ai_st["places_estimated"] == 1
            assert ai_st["geo_estimated_count"] == 1

            # 1) Old dateless + GPS-less photo is now AI-localized with metadata & tags!
            tokyo_detail = client.get(f"/api/media/{tokyo_id}").json()
            assert tokyo_detail["captured_at"] is None
            assert tokyo_detail["gps_source"] == "ai_estimated"
            assert tokyo_detail["gps_confidence"] == 0.87
            assert tokyo_detail["place_country"] == "일본"
            assert tokyo_detail["place_display"] == "일본 도쿄도 도쿄"
            ai_tags = [t for t in tokyo_detail["tags"] if t["source"] == "ai_estimated"]
            assert len(ai_tags) >= 2

            # Filter by gps_source=ai_estimated & smart search
            filtered_ai = client.get("/api/media?gps_source=ai_estimated").json()
            assert [m["id"] for m in filtered_ai["items"]] == [tokyo_id]

            searched = client.get("/api/media?q=일본").json()
            assert [m["id"] for m in searched["items"]] == [tokyo_id]

            # 2) EXIF GPS photo must remain completely untouched
            seoul_detail = client.get(f"/api/media/{seoul_id}").json()
            assert seoul_detail["gps_source"] == "exif"
            assert seoul_detail["place_country"] == "대한민국"

            # 3) Low-confidence indoor photo must NOT receive a wild guess
            indoor_detail = client.get(f"/api/media/{indoor_id}").json()
            assert indoor_detail["gps_lat"] is None
            assert indoor_detail["gps_source"] is None

            # 4) Dashboard reports gps_ai_estimated_count == 1
            dash = client.get("/api/dashboard").json()
            assert dash["overview"]["gps_ai_estimated_count"] == 1

            # 5) Dismiss AI location on EXIF photo fails with 400
            bad_dismiss = client.delete(f"/api/media/{seoul_id}/ai-location")
            assert bad_dismiss.status_code == 400

            # 6) Dismiss AI location on AI-estimated photo clears GPS/tags & marks rejected
            ok_dismiss = client.delete(f"/api/media/{tokyo_id}/ai-location")
            assert ok_dismiss.status_code == 200
            cleared = client.get(f"/api/media/{tokyo_id}").json()
            assert cleared["gps_lat"] is None
            assert cleared["gps_source"] is None
            assert cleared["place_display"] is None
            assert not any(t["source"] == "ai_estimated" for t in cleared["tags"])

            # 7) Re-running GeoCLIP with reprocess_all_geo=True must NOT re-estimate rejected photo
            rerun = client.post(
                "/api/ai/start", json={"mode": "geo", "reprocess_all_geo": True}
            )
            assert rerun.status_code == 200
            for _ in range(80):
                ai_st2 = client.get("/api/ai/status").json()
                if ai_st2["state"] == "completed":
                    break
                time.sleep(0.05)

            still_cleared = client.get(f"/api/media/{tokyo_id}").json()
            assert still_cleared["gps_source"] is None
            assert still_cleared["place_display"] is None


def test_folder_inference_consensus_outlier_pruning_and_clear_api(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "cfg"))
    monkeypatch.setenv("DASFOLIO_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("DASFOLIO_CACHE_DIR", str(tmp_path / "cache"))

    das_dir = tmp_path / "archive"
    _make_photo(das_dir / "202510_오키나와/p1.jpg", (200, 120, 80))
    _make_photo(das_dir / "2017_유럽여행/e1.jpg", (100, 120, 200))
    _make_photo(das_dir / "2017_유럽여행/e2.jpg", (110, 120, 200))
    _make_photo(das_dir / "2017_유럽여행/e3.jpg", (120, 120, 200))
    _make_photo(das_dir / "2017_유럽여행/e4_outlier.jpg", (130, 120, 200))

    app = create_app(enable_mount_watcher=False)
    with TestClient(app) as client:
        r = client.post(
            "/api/storages",
            json={
                "name": "Travel Archive",
                "root_abs_path": str(das_dir),
                "thumb_location": "local",
                "auto_sync_enabled": False,
                "start_scan_now": True,
            },
        )
        assert r.status_code == 200
        for _ in range(80):
            if client.get("/api/indexer/status").json()["state"] == "completed":
                break
            time.sleep(0.05)

        # Tier-3 folder-name auto-inference already tagged 202510_오키나와!
        items = client.get("/api/media").json()["items"]
        by_name = {m["filename"]: m for m in items}
        assert by_name["p1.jpg"]["gps_source"] == "inferred_folder"
        assert by_name["p1.jpg"]["place_country"] == "일본"

        # Simulate GeoCLIP tagging 3 Europe photos as Italy and 1 lone outlier as Taiwan
        from dasfolio.config import load_bootstrap_config
        from dasfolio.db import Database

        db = Database(load_bootstrap_config().db_path)
        with db.write() as conn:
            for fn in ("e1.jpg", "e2.jpg", "e3.jpg"):
                conn.execute(
                    """
                    UPDATE media_items
                    SET gps_lat = 41.90, gps_lon = 12.49, gps_source = 'ai_estimated',
                        gps_confidence = 0.92, place_country = '이탈리아', place_display = '이탈리아 > 로마'
                    WHERE id = ?
                    """,
                    (by_name[fn]["id"],),
                )
            conn.execute(
                """
                UPDATE media_items
                SET gps_lat = 23.9, gps_lon = 121.5, gps_source = 'ai_estimated',
                    gps_confidence = 0.88, place_country = '대만', place_display = '대만'
                WHERE id = ?
                """,
                (by_name["e4_outlier.jpg"]["id"],),
            )

        # Majority consensus pruner drops the 1 Taiwan outlier while keeping the 3 Italy photos
        pruned = ResumableAIWorker._prune_geoclip_outliers(db)
        assert pruned == 1
        assert client.get(f"/api/media/{by_name['e4_outlier.jpg']['id']}").json()["gps_source"] is None
        assert client.get(f"/api/media/{by_name['e1.jpg']['id']}").json()["place_country"] == "이탈리아"

        # Clear all AI-estimated locations preserves inferred_folder!
        clr = client.delete("/api/ai/geo/clear")
        assert clr.status_code == 200
        assert clr.json()["cleared"] == 3
        assert client.get(f"/api/media/{by_name['e1.jpg']['id']}").json()["gps_source"] is None
        assert client.get(f"/api/media/{by_name['p1.jpg']['id']}").json()["gps_source"] == "inferred_folder"
