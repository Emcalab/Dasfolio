from __future__ import annotations

import unicodedata
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from dasfolio.app import create_app
from dasfolio.db import utcnow_iso


def _seed_albums_and_media(state, das_root: Path) -> tuple[int, list[int], list[int]]:
    now = utcnow_iso()
    das_root.mkdir(parents=True, exist_ok=True)
    with state.db.write() as conn:
        sid = int(
            conn.execute(
                "INSERT INTO storages (name, root_abs_path, last_mount_path, status, created_at, updated_at) VALUES ('DAS', ?, '/', 'online', ?, ?)",
                (str(das_root), now, now),
            ).lastrowid
        )
        mids: list[int] = []
        for idx in range(3):
            mid = int(
                conn.execute(
                    """INSERT INTO media_items (storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                       file_size, mtime_ns, is_missing, index_stage, hidden, thumb_rel_path, created_at, updated_at)
                       VALUES (?, ?, '', ?, ?, '.jpg', 'photo', 1000, ?, 0, 'geocoded', 0, ?, ?, ?)""",
                    (sid, f"p{idx}.jpg", f"p{idx}.jpg", f"p{idx}", idx + 1, f"t{idx}.webp", now, now),
                ).lastrowid
            )
            mids.append(mid)
        aids: list[int] = []
        for name in ("제주도 가족여행", "도쿄 출장", "일상 스냅"):
            aid = int(
                conn.execute(
                    "INSERT INTO albums (name, description, created_at, updated_at) VALUES (?, '', ?, ?)",
                    (name, now, now),
                ).lastrowid
            )
            conn.execute(
                "INSERT INTO album_items (album_id, media_id, added_at) VALUES (?, ?, ?)",
                (aid, mids[len(aids)], now),
            )
            aids.append(aid)
    return sid, mids, aids


def test_album_categories_crud_nm_batch_and_cache_invalidation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg_dir = tmp_path / "app_support_album_cat"
    das_root = tmp_path / "DAS_album_cat"
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))
    monkeypatch.setenv("DASFOLIO_DISABLE_KEYCHAIN", "1")

    app = create_app()
    state = app.state.dasfolio
    _sid, _mids, aids = _seed_albums_and_media(state, das_root)

    with TestClient(app) as client:
        # 1) Create categories + validation (duplicate NFC/NFD -> 409, invalid color -> 422)
        c1 = client.post("/api/album-categories", json={"name": "여행", "color": "#0A84FF"})
        assert c1.status_code == 200
        cat_travel = c1.json()["id"]

        c2 = client.post("/api/album-categories", json={"name": "가족", "color": "#30d158"})
        assert c2.status_code == 200
        assert c2.json()["color"] == "#30D158"
        cat_family = c2.json()["id"]

        c3 = client.post("/api/album-categories", json={"name": "직장", "color": "#FF9F0A"})
        assert c3.status_code == 200
        cat_work = c3.json()["id"]

        # macOS NFD duplicate must return 409
        nfd_travel = unicodedata.normalize("NFD", "여행")
        r_dup = client.post("/api/album-categories", json={"name": nfd_travel})
        assert r_dup.status_code == 409

        r_bad_color = client.post("/api/album-categories", json={"name": "기타", "color": "blue"})
        assert r_bad_color.status_code == 422

        # 2) Assign multiple categories (N:M) to a single album via PATCH /api/albums/{id}
        r_patch = client.patch(
            f"/api/albums/{aids[0]}",
            json={"category_ids": [cat_travel, cat_family]},
        )
        assert r_patch.status_code == 200

        # Invalid category ID must fail 400
        r_bad_cat = client.patch(f"/api/albums/{aids[0]}", json={"category_ids": [999999]})
        assert r_bad_cat.status_code == 400

        # 3) Verify GET /api/albums returns N:M categories + top-level categories with counts
        alb_res = client.get("/api/albums").json()
        by_id = {a["id"]: a for a in alb_res["albums"]}
        assert by_id[aids[0]]["category_ids"] == [cat_travel, cat_family]
        assert [c["name"] for c in by_id[aids[0]]["categories"]] == ["여행", "가족"]
        assert by_id[aids[1]]["category_ids"] == []
        cat_counts = {c["id"]: c["album_count"] for c in alb_res["categories"]}
        assert cat_counts == {cat_travel: 1, cat_family: 1, cat_work: 0}

        # 4) Batch categorization: add, remove, replace
        r_batch_add = client.post(
            "/api/albums/batch-categories",
            json={"album_ids": [aids[0], aids[1]], "category_ids": [cat_work], "mode": "add"},
        )
        assert r_batch_add.status_code == 200
        assert r_batch_add.json()["updated_albums"] == 2

        by_id = {a["id"]: a for a in client.get("/api/albums").json()["albums"]}
        # aids[0] preserves travel + family AND gains work!
        assert set(by_id[aids[0]]["category_ids"]) == {cat_travel, cat_family, cat_work}
        assert by_id[aids[1]]["category_ids"] == [cat_work]

        # Remove work from aids[0]
        r_batch_rem = client.post(
            "/api/albums/batch-categories",
            json={"album_ids": [aids[0]], "category_ids": [cat_work], "mode": "remove"},
        )
        assert r_batch_rem.status_code == 200
        by_id = {a["id"]: a for a in client.get("/api/albums").json()["albums"]}
        assert by_id[aids[0]]["category_ids"] == [cat_travel, cat_family]

        # Replace aids[1] with [cat_travel, cat_work], and clear aids[2] with []
        r_batch_rep = client.post(
            "/api/albums/batch-categories",
            json={"album_ids": [aids[1]], "category_ids": [cat_travel, cat_work], "mode": "replace"},
        )
        assert r_batch_rep.status_code == 200
        by_id = {a["id"]: a for a in client.get("/api/albums").json()["albums"]}
        assert set(by_id[aids[1]]["category_ids"]) == {cat_travel, cat_work}

        # Batch add with empty category_ids -> 400; missing album -> 404
        assert client.post(
            "/api/albums/batch-categories",
            json={"album_ids": [aids[0]], "category_ids": [], "mode": "add"},
        ).status_code == 400
        assert client.post(
            "/api/albums/batch-categories",
            json={"album_ids": [999999], "category_ids": [cat_travel], "mode": "add"},
        ).status_code == 404

        # 5) Create new album directly with category_ids
        r_new_alb = client.post(
            "/api/albums",
            json={"name": "오키나와", "category_ids": [cat_travel, cat_family]},
        )
        assert r_new_alb.status_code == 200
        new_aid = r_new_alb.json()["id"]
        by_id = {a["id"]: a for a in client.get("/api/albums").json()["albums"]}
        assert by_id[new_aid]["category_ids"] == [cat_travel, cat_family]

        # 6) Rename & reorder categories -> exact permutation required, cache invalidates and order updates
        r_ren = client.patch(f"/api/album-categories/{cat_travel}", json={"name": "국내·해외여행", "color": "#FF375F"})
        assert r_ren.status_code == 200
        # Incomplete or duplicate reorder list must be rejected (400)
        assert client.post("/api/album-categories/reorder", json={"category_ids": [cat_work, cat_family]}).status_code == 400
        assert client.post("/api/album-categories/reorder", json={"category_ids": [cat_work, cat_work, cat_family]}).status_code == 400
        r_reord = client.post("/api/album-categories/reorder", json={"category_ids": [cat_work, cat_family, cat_travel]})
        assert r_reord.status_code == 200

        alb_res2 = client.get("/api/albums").json()
        assert [c["id"] for c in alb_res2["categories"]] == [cat_work, cat_family, cat_travel]
        by_id2 = {a["id"]: a for a in alb_res2["albums"]}
        # Album's categories follow the new category sort_order!
        assert [c["name"] for c in by_id2[aids[0]]["categories"]] == ["가족", "국내·해외여행"]
        assert by_id2[aids[0]]["categories"][1]["color"] == "#FF375F"

        # 7) Delete a category -> links cascade, albums & photos remain completely intact!
        r_del = client.delete(f"/api/album-categories/{cat_family}")
        assert r_del.status_code == 200
        alb_res3 = client.get("/api/albums").json()
        by_id3 = {a["id"]: a for a in alb_res3["albums"]}
        assert aids[0] in by_id3
        assert by_id3[aids[0]]["item_count"] == 1
        assert by_id3[aids[0]]["category_ids"] == [cat_travel]


def test_mobile_albums_endpoint_exposes_additive_categories(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dasfolio.mobile_app import create_mobile_app

    cfg_dir = tmp_path / "app_support_mob_cat"
    das_root = tmp_path / "DAS_mob_cat"
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))
    monkeypatch.setenv("DASFOLIO_DISABLE_KEYCHAIN", "1")

    app = create_app()
    state = app.state.dasfolio
    _sid, _mids, aids = _seed_albums_and_media(state, das_root)

    with TestClient(app) as client:
        cat_id = client.post("/api/album-categories", json={"name": "여행", "color": "#0A84FF"}).json()["id"]
        # Create an unused/private category with 0 visible albums -> must NOT be exposed to mobile!
        client.post("/api/album-categories", json={"name": "비밀카테고리", "color": "#FF375F"})
        assert client.patch(f"/api/albums/{aids[0]}", json={"category_ids": [cat_id]}).status_code == 200

        mapp = create_mobile_app(state)
        state.mobile_security.set_personal_passphrase("test-passphrase-1234")
        pair = state.mobile_security.create_pairing(preset="owner")
        with TestClient(mapp) as mclient:
            sub = mclient.post(
                "/api/mobile/v1/pair/submit",
                json={
                    "pair_id": pair["pair_id"],
                    "secret_or_code": pair["secret"],
                    "passphrase": "test-passphrase-1234",
                    "device_name": "Test iPhone",
                    "platform": "ios",
                },
            )
            assert sub.status_code == 200, sub.text
            pending = sub.json()
            assert client.post(f"/api/mobile-admin/pairings/{pair['pair_id']}/approve").status_code == 200
            polled = mclient.post(
                "/api/mobile/v1/pair/poll",
                json={"pair_id": pending["pair_id"], "poll_secret": pending["poll_secret"]},
            )
            assert polled.status_code == 200, polled.text
            token = polled.json()["token"]
            res = mclient.get("/api/mobile/v1/albums", headers={"Authorization": f"Bearer {token}"})
            assert res.status_code == 200
            data = res.json()
            assert "categories" not in data
            assert len(data["album_categories"]) == 1
            assert data["album_categories"][0]["name"] == "여행"
            assert data["album_categories"][0]["album_count"] == 1
            by_id = {a["id"]: a for a in data["albums"]}
            assert by_id[aids[0]]["category_ids"] == [cat_id]
            assert by_id[aids[0]]["categories"] == [{"id": cat_id, "name": "여행", "color": "#0A84FF"}]
            assert by_id[aids[1]]["categories"] == []
