"""Tests for v0.2.1 domain-scoped query cache, PhotoStacks.page() cache & tx cleanup,
and Dashboard/Album CROSS JOIN & single-scan aggregate parity."""

from __future__ import annotations

import threading
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from dasfolio.app import create_app
from dasfolio.query_cache import DomainQueryCache, DomainRevisionTracker


def test_domain_query_cache_isolation_single_flight_and_race_guard() -> None:
    revs = DomainRevisionTracker()
    cache = DomainQueryCache(revs, maxsize=8)

    calls = 0

    def _compute() -> dict[str, int]:
        nonlocal calls
        calls += 1
        return {"v": calls}

    # 1) Cache hit & domain isolation
    assert cache.get_or_compute(("agg",), ("media",), _compute) == {"v": 1}
    assert cache.get_or_compute(("agg",), ("media",), _compute) == {"v": 1}
    assert calls == 1

    # Bumping unrelated domain ("stacks" or "albums") MUST NOT invalidate ("media",)
    revs.bump("stacks")
    revs.bump("albums")
    assert cache.get_or_compute(("agg",), ("media",), _compute) == {"v": 1}
    assert calls == 1

    # Bumping watched domain ("media") invalidates cleanly
    revs.bump("media")
    assert cache.get_or_compute(("agg",), ("media",), _compute) == {"v": 2}
    assert calls == 2

    # 2) Single-flight deduplication across concurrent threads
    sf_calls = 0
    started = threading.Event()
    release = threading.Event()
    results: list[int] = []

    def _slow_compute() -> int:
        nonlocal sf_calls
        sf_calls += 1
        started.set()
        release.wait(timeout=2.0)
        return 999

    def _worker() -> None:
        results.append(cache.get_or_compute(("sf_key",), ("albums",), _slow_compute))

    t1 = threading.Thread(target=_worker)
    t2 = threading.Thread(target=_worker)
    t1.start()
    assert started.wait(timeout=2.0)
    t2.start()
    time.sleep(0.05)
    release.set()
    t1.join(timeout=2.0)
    t2.join(timeout=2.0)
    assert sf_calls == 1
    assert results == [999, 999]

    # 3) Race guard: write during compute must NOT publish stale value into cache
    race_calls = 0

    def _racy_compute() -> int:
        nonlocal race_calls
        race_calls += 1
        if race_calls == 1:
            revs.bump("tags")
        return race_calls

    assert cache.get_or_compute(("race_key",), ("tags",), _racy_compute) == 1
    # Next call recomputes because rev changed mid-flight on call 1
    assert cache.get_or_compute(("race_key",), ("tags",), _racy_compute) == 2
    # Call 3 hits cache now that no concurrent mutation occurred
    assert cache.get_or_compute(("race_key",), ("tags",), _racy_compute) == 2
    assert race_calls == 2

    # 4) reset_all() (DB restore/switch) invalidates all domains
    revs.reset_all()
    assert cache.get_or_compute(("agg",), ("media",), _compute) == {"v": 3}


def test_photostacks_page_caches_skip_set_and_closes_read_tx(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg_dir = tmp_path / "cfg_stacks_cache"
    das_dir = tmp_path / "das_stacks_cache"
    das_dir.mkdir(parents=True)
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))

    for i in range(4):
        Image.new("RGB", (320, 240), (80, 120, 160)).save(
            das_dir / f"S_{i + 1:02d}.jpg", format="JPEG"
        )

    app = create_app(enable_mount_watcher=False)
    state = app.state.dasfolio
    with TestClient(app) as client:
        assert (
            client.post(
                "/api/storages",
                json={"name": "StackDAS", "root_abs_path": str(das_dir), "start_scan_now": False},
            ).status_code
            == 200
        )
        client.post("/api/indexer/start", json={"job_type": "incremental"})
        for _ in range(80):
            if client.get("/api/indexer/status").json()["state"] in ("completed", "idle"):
                break
            time.sleep(0.05)

        items = sorted(client.get("/api/media").json()["items"], key=lambda x: x["id"])
        ids = [x["id"] for x in items]
        assert len(ids) == 4
        # Collapse ids[0] & ids[1] into one stack
        with state.db.write(domains=("stacks",)) as conn:
            conn.execute("INSERT OR REPLACE INTO photo_stack_members(media_id, leader_id) VALUES (?, ?)", (ids[0], ids[0]))
            conn.execute("INSERT OR REPLACE INTO photo_stack_members(media_id, leader_id) VALUES (?, ?)", (ids[1], ids[0]))

        cache = state.db.query_cache
        cache.clear()
        hits_before = cache.hits

        with state.db.read() as conn:
            p1, total1 = state.db.photo_stacks.page(conn, "m.is_missing=0 AND m.hidden=0", [], "DESC", 2, 0)
            # No leaked read transaction after page() returns
            assert conn.in_transaction is False
            assert total1 == 3
            assert len(p1) == 2

            # Page 2 with cursor hits cached skip-set & total!
            cursor = (p1[-1]["timeline_key"], p1[-1]["id"])
            p2, total2 = state.db.photo_stacks.page(conn, "m.is_missing=0 AND m.hidden=0", [], "DESC", 2, 0, cursor)
            assert conn.in_transaction is False
            assert total2 == 3
            assert len(p2) == 1
            assert cache.hits >= hits_before + 1


def test_dashboard_facets_albums_cache_parity_and_invalidation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg_dir = tmp_path / "cfg_dash_cache"
    das_dir = tmp_path / "das_dash_cache"
    (das_dir / "Trip").mkdir(parents=True)
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))

    for i in range(3):
        Image.new("RGB", (640, 480), (50 + i * 40, 100, 150)).save(
            das_dir / "Trip" / f"D_{i + 1:02d}.jpg", format="JPEG"
        )

    app = create_app(enable_mount_watcher=False)
    state = app.state.dasfolio
    with TestClient(app) as client:
        assert (
            client.post(
                "/api/storages",
                json={"name": "DashDAS", "root_abs_path": str(das_dir), "start_scan_now": False},
            ).status_code
            == 200
        )
        client.post("/api/indexer/start", json={"job_type": "incremental"})
        for _ in range(80):
            if client.get("/api/indexer/status").json()["state"] in ("completed", "idle"):
                break
            time.sleep(0.05)

        mids = [x["id"] for x in client.get("/api/media").json()["items"]]
        # Set camera/lens/place/year on media 0
        with state.db.write() as conn:
            conn.execute(
                """
                UPDATE media_items
                SET camera_model = 'Canon EOS R8', lens_model = 'RF35mm',
                    place_country = 'KR', place_admin1 = 'Seoul',
                    capture_year = 2025, date_source = 'exif', favorite = 1
                WHERE id = ?
                """,
                (mids[0],),
            )

        d1 = client.get("/api/dashboard").json()
        assert d1["overview"]["total_items"] == 3
        assert d1["overview"]["favorite_count"] == 1
        assert d1["overview"]["curated_count"] == 1
        assert d1["top_cameras"][0]["camera_model"] == "Canon EOS R8"
        assert d1["top_lenses"][0]["lens_model"] == "RF35mm"
        assert d1["by_year"][0]["year"] == 2025

        # Facets reuses shared library_aggregates cache hit
        hits_before = state.db.query_cache.hits
        f1 = client.get("/api/facets").json()
        assert state.db.query_cache.hits > hits_before
        assert f1["cameras"][0]["camera_model"] == "Canon EOS R8"
        assert f1["years"][0]["year"] == 2025

        # Creating an album invalidates albums/dashboard_dynamic WITHOUT invalidating library_aggregates
        aid = client.post("/api/albums", json={"name": "캐시테스트", "media_ids": [mids[1]]}).json()["id"]
        d2 = client.get("/api/dashboard").json()
        assert d2["overview"]["album_count"] == 1
        assert d2["overview"]["curated_count"] == 2
        albs = client.get("/api/albums").json()["albums"]
        assert any(a["id"] == aid and a["effective_cover_id"] == mids[1] for a in albs)
