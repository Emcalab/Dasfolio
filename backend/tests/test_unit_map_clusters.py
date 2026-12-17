"""Unit tests for viewport grid-clustered Map Places API and GPS bounding-box media filtering."""

from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path

from fastapi.testclient import TestClient

from dasfolio.app import create_app


def _seed_geotagged_db(app, tmp_path: Path) -> None:
    st = app.state.dasfolio
    now = datetime.now(timezone.utc).isoformat()
    das_dir = tmp_path / "PhotoDAS"
    das_dir.mkdir(parents=True, exist_ok=True)
    with st.db.write() as conn:
        cur = conn.execute(
            """
            INSERT INTO storages (
                name, root_rel_path, last_mount_path, root_abs_path,
                status, created_at, updated_at
            ) VALUES ('PhotoDAS', '', ?, ?, 'online', ?, ?)
            """,
            (str(das_dir), str(das_dir), now, now),
        )
        sid = int(cur.lastrowid)

        rows = [
            # 2 photos in Tokyo (EXIF)
            ("tokyo1.jpg", "2025/tokyo", 2025, 11, 35.6586, 139.7454, "exif", "일본", "도쿄도", "미나토구", 1),
            ("tokyo2.jpg", "2025/tokyo", 2025, 11, 35.6590, 139.7460, "exif", "일본", "도쿄도", "미나토구", 0),
            # 1 photo in Kyoto (Folder-inferred)
            ("kyoto1.jpg", "2024/kyoto", 2024, 10, 35.0116, 135.7681, "inferred_folder", "일본", "교토부", "교토시", 0),
            # 1 photo in Paris (AI estimated)
            ("paris1.jpg", "2025/paris", 2025, 9, 48.8584, 2.2945, "ai_estimated", "프랑스", "파리(일드프랑스)", "파리", 1),
            # 1 photo without GPS (must be excluded from map clusters)
            ("nogps.jpg", "2025/misc", 2025, 8, None, None, None, None, None, None, 0),
        ]
        for idx, (fn, dpath, yr, mo, lat, lon, gsrc, country, a1, a2, fav) in enumerate(rows, start=1):
            conn.execute(
                """
                INSERT INTO media_items (
                    storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                    file_size, mtime_ns, is_missing, index_stage,
                    captured_at, capture_year, capture_month, capture_day,
                    gps_lat, gps_lon, gps_source,
                    place_country, place_admin1, place_admin2, place_display,
                    thumb_rel_path, thumb_location, favorite, hidden, created_at, updated_at
                ) VALUES (
                    ?, ?, ?, ?, ?, '.jpg', 'photo',
                    1024, ?, 0, 'geocoded',
                    ?, ?, ?, 1,
                    ?, ?, ?,
                    ?, ?, ?, ?,
                    ?, 'local', ?, 0, ?, ?
                )
                """,
                (
                    sid,
                    f"{dpath}/{fn}",
                    dpath,
                    fn,
                    Path(fn).stem,
                    idx,
                    f"{yr}-{mo:02d}-01T12:00:00+00:00",
                    yr,
                    mo,
                    lat,
                    lon,
                    gsrc,
                    country,
                    a1,
                    a2,
                    f"{country} {a1}" if country else None,
                    f"{idx}.webp",
                    fav,
                    now,
                    now,
                ),
            )


def test_map_clusters_summary_filters_and_bbox_media(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "cfg"))
    app = create_app()
    _seed_geotagged_db(app, tmp_path)

    with TestClient(app) as client:
        # 1. Global query at zoom 2 clusters Tokyo & Kyoto/Paris cleanly
        r = client.get("/api/map/clusters?zoom=2")
        assert r.status_code == 200
        data = r.json()
        assert data["summary"]["total_geotagged"] == 4
        assert data["summary"]["country_count"] == 2
        assert data["summary"]["exif_count"] == 2
        assert data["summary"]["folder_count"] == 1
        assert data["summary"]["ai_count"] == 1
        assert len(data["heatmap_points"]) >= 2
        assert data["summary"]["top_countries"][0]["country"] == "일본"
        assert data["summary"]["top_countries"][0]["count"] == 3

        # 2. Filter by gps_source=ai_estimated returns only Paris
        r_ai = client.get("/api/map/clusters?zoom=3&gps_source=ai_estimated")
        assert r_ai.status_code == 200
        d_ai = r_ai.json()
        assert d_ai["summary"]["total_geotagged"] == 1
        assert len(d_ai["clusters"]) == 1
        assert d_ai["clusters"][0]["primary_gps_source"] == "ai_estimated"
        assert d_ai["clusters"][0]["place_country"] == "프랑스"

        # 3. Viewport bounding box restricted to Tokyo returns only the 2 Tokyo photos
        r_vp = client.get(
            "/api/map/clusters?zoom=10&south=35.5&north=35.8&west=139.5&east=139.9"
        )
        assert r_vp.status_code == 200
        d_vp = r_vp.json()
        assert len(d_vp["clusters"]) == 1
        assert d_vp["clusters"][0]["count"] == 2
        assert d_vp["clusters"][0]["primary_gps_source"] == "exif"

        # 4. /api/media with min_lat/max_lat/min_lon/max_lon returns matching cluster photos
        c = d_vp["clusters"][0]
        r_med = client.get(
            f"/api/media?min_lat={c['min_lat'] - 0.001}&max_lat={c['max_lat'] + 0.001}"
            f"&min_lon={c['min_lon'] - 0.001}&max_lon={c['max_lon'] + 0.001}"
        )
        assert r_med.status_code == 200
        med = r_med.json()
        assert med["total"] == 2
        assert {it["filename"] for it in med["items"]} == {"tokyo1.jpg", "tokyo2.jpg"}
