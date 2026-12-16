"""Integration checks using a disposable library and separate security database."""
import secrets
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from dasfolio.app import create_app
from dasfolio.config import BootstrapConfig
from dasfolio.db import Database, utcnow_iso
from dasfolio.mobile_app import MOBILE_ALLOWED_ROUTES, create_mobile_app
from dasfolio.mobile_security import MobileSecurityStore
from dasfolio.storage_coord import StorageOperationCoordinator

API = "/api/mobile/v1"
VIDEO = bytes(range(256)) * 5


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path))
    root = tmp_path / "volume"
    root.mkdir()
    (root / "clip.mp4").write_bytes(VIDEO)
    thumbs = tmp_path / "thumbs"
    (thumbs / "faces").mkdir(parents=True)
    image = Image.new("RGB", (20, 10), "blue")
    image.save(root / "photo.jpg")
    image.save(thumbs / "private.webp")
    image.save(thumbs / "faces/1.webp")
    db = Database(tmp_path / "catalog.db")
    now = utcnow_iso()
    with db.write() as conn:
        conn.execute("""INSERT INTO storages(name,last_mount_path,root_abs_path,status,created_at,updated_at)
                     VALUES ('library',?,?,'online',?,?)""", (str(root), str(root), now, now))
        for name, kind in (("clip.mp4", "video"), ("photo.jpg", "photo")):
            conn.execute("""INSERT INTO media_items(storage_id,rel_path,filename,dir_path,stem,ext,
                media_type,thumb_rel_path,preview_rel_path,fast_hash,full_sha256,index_stage,created_at,updated_at)
                VALUES (1,?,?,'restrictedfolder',?,?,?,'private.webp','secret.webp','digestA','digestB',
                'geocoded',?,?)""", (name, name, *name.split("."), kind, now, now))
        conn.execute("""INSERT INTO face_detections(media_id,bbox_x,bbox_y,bbox_w,bbox_h,created_at)
            VALUES (1,0,0,1,1,?)""", (now,))
    security = MobileSecurityStore(tmp_path / "security")
    phrase = secrets.token_urlsafe()
    security.set_personal_passphrase(phrase)
    cfg = BootstrapConfig(db_path=str(db.db_path), local_thumb_dir=str(thumbs),
                          local_preview_dir=str(tmp_path / "previews"))
    state = SimpleNamespace(bootstrap=cfg, db=db, mobile_security=security,
                            storage_coord=StorageOperationCoordinator(), indexer=Mock(), model_lifecycle=Mock())
    state.indexer.get_status.return_value = {"state": "idle", "current_file": str(root)}
    app = create_mobile_app(state)
    desktop = create_app(enable_mount_watcher=False, shared_state=state)
    return SimpleNamespace(state=state, app=app, client=TestClient(app), desktop=TestClient(desktop),
                           security=security, phrase=phrase, root=root, thumbs=thumbs)


def login(env, preset="owner", extra=None):
    pairing = env.security.create_pairing(preset=preset, extra_scopes=extra)
    response = env.client.post(API + "/pair/submit", json={
        "pair_id": pairing["pair_id"], "secret_or_code": pairing["secret"],
        "passphrase": env.phrase, "device_name": "test", "platform": "ios",
    })
    assert response.status_code == 200, response.text
    pending = response.json()
    assert pending["status"] == "pending_approval"
    assert pending["sas_code"] == env.security.list_pairings()[0]["sas_code"]
    assert len(pending["sas_code"].replace("-", "")) == 6
    poll = {key: pending[key] for key in ("pair_id", "poll_secret")}
    assert env.client.post(API + "/pair/poll", json=poll).json()["status"] == "pending_approval"
    approval = env.desktop.post(f'/api/mobile-admin/pairings/{pairing["pair_id"]}/approve')
    assert approval.status_code == 200 and "token" not in approval.json()
    claim = env.client.post(API + "/pair/poll", json=poll).json()
    assert claim["status"] == "approved"
    assert "token" not in env.client.post(API + "/pair/poll", json=poll).json()
    env.client.headers["Authorization"] = "Bearer " + claim["token"]
    return claim


def test_route_whitelist(env):
    actual = [(method, route.path) for route in env.app.routes for method in route.methods]
    assert len(actual) == len(MOBILE_ALLOWED_ROUTES) == 48
    assert set(actual) == MOBILE_ALLOWED_ROUTES
    assert all(path.startswith(API + "/") for _, path in actual)
    for path in ("/docs", "/redoc", "/openapi.json", API + "/openapi.json", "/api/mobile-admin/status"):
        assert env.client.get(path).status_code == 404
    schema = TestClient(create_mobile_app(env.state, include_openapi=True)).get(API + "/openapi.json").json()
    assert {(verb.upper(), path) for path, verbs in schema["paths"].items() for verb in verbs} == MOBILE_ALLOWED_ROUTES


def test_pairing_lock_and_single_claim(env):
    code = env.security.create_pairing()
    body = {"pair_id": code["pair_id"], "code": code["code"], "passphrase": "invalid"}
    for error in ("INVALID_CREDENTIALS", "INVALID_CREDENTIALS", "PAIRING_LOCKED"):
        r = env.client.post(API + "/pair/submit", json=body)
        assert r.status_code == 401 and r.json()["code"] == error
    body["passphrase"] = env.phrase
    assert env.client.post(API + "/pair/submit", json=body).json()["code"] == "PAIRING_CLOSED"
    login(env)


def test_restore_cannot_resurrect_revoked_token(env, tmp_path):
    claim = login(env)
    backup = env.state.db.backup_to(tmp_path / "backup.db")
    assert env.security.revoke_device(claim["device_id"])
    with env.state.db.write() as conn:
        conn.execute("DELETE FROM media_items")
    Database(backup).backup_to(env.state.db.db_path)
    env.state.db = Database(env.state.db.db_path)
    with env.state.db.read() as conn:
        assert conn.execute("SELECT count(*) FROM media_items").fetchone()[0] == 2
    env.state.mobile_security.bump_catalog_epoch()
    response = env.client.get(API + "/session")
    assert response.status_code == 401 and response.json()["code"] == "DEVICE_REVOKED"


@pytest.mark.parametrize("change", ["hidden=1", "is_missing=1", "index_stage='discovered'", "index_error='failed'"])
def test_visibility(env, change):
    login(env, extra=["original:read"])
    client = env.client
    assert client.post(API + "/albums", json={"name": "test", "media_ids": [1]}).is_success
    assert client.post(API + "/faces/label", json={"face_id": 1, "name": "test"}).is_success
    with env.state.db.write() as conn:
        conn.execute(f"UPDATE media_items SET {change} WHERE id=1")
    for path in ("media/1", "media/1/thumb", "media/1/preview", "media/1/stream",
                 "media/1/original", "faces/1/crop"):
        assert client.get(API + "/" + path).status_code == 404
    assert client.post(API + "/search", json={"q": "clip"}).json()["items"] == []
    assert client.get(API + "/albums").json()["albums"] == []
    assert client.put(API + "/albums/1/items/2").status_code == 404
    assert client.delete(API + "/albums/1").status_code == 404
    assert client.get(API + "/people").json()["people"] == []
    assert client.get(API + "/dashboard").json()["total"] == 1
    assert client.get(API + "/audit/summary").json()["summary"]["total_indexed"] == 1
    assert [r["id"] for r in client.get(API + "/changes").json()["items"]] == [2]
    assert client.post(API + "/media/batch", json={"media_ids": [1, 2], "favorite": True}).status_code == 404
    assert not client.get(API + "/media/2").json()["favorite"]
    assert client.get(API + "/faces/proposals").json() == {"proposals": []}


def test_dto_and_search(env):
    login(env, "friend_readonly")
    for path in ("media", "media/1", "changes", "dashboard", "status", "facets", "raw/summary", "timeline/buckets"):
        r = env.client.get(API + "/" + path)
        assert r.status_code == 200, r.text
        for value in ("rel_path", "root_abs_path", "fast_hash", "full_sha256", "index_error", "dir_path",
                      "private.webp", "secret.webp", "digestA", "digestB", "restrictedfolder", str(env.root)):
            assert value not in r.text
    assert env.client.post(API + "/search", json={"q": "restrictedfolder"}).json()["total"] == 0
    assert env.client.post(API + "/search", json={"dir_path": "restrictedfolder"}).status_code == 403
    login(env)
    result = env.client.post(API + "/search", json={"q": "restrictedfolder"}).json()
    assert result["total"] == 2 and result["items"][0]["dir_path"] == "restrictedfolder"


def test_ranges_and_quiesce(env):
    claim = login(env, extra=["original:read"])
    for kind in ("stream", "original"):
        url = API + "/media/1/" + kind
        r = env.client.get(url, headers={"Range": "bytes=-500"})
        assert r.status_code == 206 and r.content == VIDEO[-500:]
        assert r.headers["content-range"] == "bytes 780-1279/1280"
        assert r.headers["cache-control"] == "private, no-store"
        assert str(claim["catalog_epoch"]) in r.headers["etag"]
        assert env.client.get(url, headers={"Range": "bytes=99999-"}).status_code == 416
    assert env.state.storage_coord.active_count() == 0
    assert env.state.storage_coord.quiesce_and_wait(1)
    for action in ("sync", "resume"):
        assert env.client.post(API + "/indexer/" + action).status_code == 503
    env.state.indexer.start_scan.assert_not_called()
    env.state.indexer.resume.assert_not_called()
    for kind in ("stream", "original", "preview"):
        assert env.client.get(API + "/media/1/" + kind).status_code == 503


def test_preview_local_and_offline(env):
    login(env)
    url = API + "/media/2/preview"
    before = set(env.root.rglob("*"))
    preview = env.client.get(url)
    assert preview.content[8:12] == b"WEBP"
    assert set(env.root.rglob("*")) == before
    assert list((env.root.parent / "previews").rglob("*.webp"))
    env.root.rename(env.root.parent / "offline")
    env.security.bump_catalog_epoch()
    fallback = env.client.get(url)
    assert fallback.content == (env.thumbs / "private.webp").read_bytes()
    assert preview.headers["etag"] != fallback.headers["etag"]
    for r in (preview, fallback, env.client.get(API + "/faces/1/crop"), env.client.get(API + "/media/1/thumb")):
        assert r.headers["cache-control"] == "private, no-store" and r.headers["etag"]


@pytest.mark.parametrize("preset", ["owner", "friend_curate", "friend_readonly"])
def test_scopes_and_concurrency(env, preset):
    url = API + "/media/1"
    assert env.client.get(url).status_code == 401
    login(env, preset)
    for path in ("directories", "faces/review-queue", "audit/summary"):
        assert env.client.get(API + "/" + path).status_code == (200 if preset == "owner" else 403)
    assert env.client.get(url + "/original").status_code == 403
    headers = {"If-Match": env.client.get(url).headers["etag"]}
    result = env.client.patch(url, json={"rating": 4}, headers=headers)
    if preset == "friend_readonly":
        assert result.status_code == 403
        assert result.json() == {"detail": "권한이 부족합니다.", "code": "INSUFFICIENT_SCOPE"}
    else:
        assert result.status_code == 200
        assert env.client.patch(url, json={"rating": 1}, headers=headers).status_code == 412
        assert env.client.get(url).json()["rating"] == 4


def test_desktop_proxy_headers(env):
    url = "/api/mobile-admin/pairings/invalid/approve"
    assert env.desktop.post(url).status_code == 400
    for name in ("forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto",
                 "cf-connecting-ip", "tailscale-user-login", "tailscale-user-name"):
        assert env.desktop.post(url, headers={name: "proxy"}).status_code == 403


def test_semantic_visibility_before_ranking(env, monkeypatch):
    import numpy as np

    login(env, "friend_readonly")
    env.state.model_lifecycle.get_readiness.return_value = {"scene": {"ready": True}}
    engine = Mock()
    engine.encode_query.return_value = np.array([1, 0], dtype=np.float32)
    monkeypatch.setattr("dasfolio.ai_scene.get_scene_engine", lambda: engine)
    with env.state.db.write() as conn:
        conn.execute("UPDATE media_items SET index_error='failed' WHERE id=1")
        for mid, vector in ((1, [1, 0]), (2, [0.6, 0.8])):
            conn.execute("INSERT INTO ai_media_state(media_id,scene_embedding_blob,updated_at) VALUES(?,?,?)",
                         (mid, np.array(vector, dtype=np.float32).tobytes(), utcnow_iso()))
    result = env.client.post(API + "/search/semantic", json={"q": "test", "limit": 1})
    assert result.json()["items"][0]["id"] == 2
    assert "dir_path" not in result.text and "rel_path" not in result.text


def test_album_and_category_filters(env):
    login(env)
    client = env.client
    req = {"name": "videos", "filter": {"media_type": "video"}}
    result = client.post(API + "/albums/save-from-filter", json=req).json()
    assert result["added"] == 1
    aid = result["album_id"]
    url = API + f"/albums/{aid}/items/2"
    assert client.put(url).is_success
    assert client.get(API + "/media", params={"album_id": aid}).json()["total"] == 2
    assert client.delete(url).is_success
    assert client.delete(API + f"/albums/{aid}").is_success
    req["filter"] = {"dir_path": "restrictedfolder"}
    cid = client.post(API + "/smart-categories", json=req).json()["id"]
    assert client.get(API + "/smart-categories").json()["categories"][0]["id"] == cid
    login(env, "friend_curate")
    assert client.get(API + "/smart-categories").json()["categories"] == []
    assert client.post(API + "/albums/save-from-filter", json=req).status_code == 403


def test_session_rotation_and_logout(env):
    claim = login(env)
    rotated = env.client.post(API + "/session/rotate").json()
    assert env.client.get(API + "/session").status_code == 401
    env.client.headers["Authorization"] = "Bearer " + rotated["token"]
    assert env.client.get(API + "/session").json()["device_id"] == claim["device_id"]
    assert env.client.delete(API + "/session").is_success
    assert env.client.get(API + "/session").json()["code"] == "DEVICE_REVOKED"


def test_map_clusters_and_bbox_filter(env):
    login(env, "friend_readonly")
    with env.state.db.write() as conn:
        conn.execute(
            "UPDATE media_items SET gps_lat=37.5665, gps_lon=126.9780, place_country='대한민국', place_admin1='서울', place_display='대한민국 서울', gps_source='exif' WHERE id=1"
        )
        conn.execute(
            "UPDATE media_items SET gps_lat=35.6762, gps_lon=139.6503, place_country='일본', place_admin1='도쿄', place_display='일본 도쿄', gps_source='inferred_folder' WHERE id=2"
        )
        # Hidden item must never appear in map clusters or bbox queries
        conn.execute(
            "UPDATE media_items SET gps_lat=37.5665, gps_lon=126.9780, place_country='대한민국', hidden=1 WHERE id=3"
        )

    res = env.client.get(API + "/map/clusters", params={"zoom": 4.0})
    assert res.status_code == 200
    body = res.json()
    assert body["summary"]["total_geotagged"] == 2
    assert body["summary"]["country_count"] == 2
    assert len(body["clusters"]) == 2
    assert "rel_path" not in res.text and "dir_path" not in res.text

    seoul = env.client.post(
        API + "/search",
        json={"min_lat": 37.0, "max_lat": 38.0, "min_lon": 126.0, "max_lon": 127.5, "limit": 20},
    )
    assert seoul.status_code == 200
    assert [it["id"] for it in seoul.json()["items"]] == [1]


def test_sort_tags_and_batch_face_review(env):
    login(env, "owner")
    newest = env.client.post(API + "/search", json={"sort": "newest", "limit": 10}).json()["items"]
    oldest = env.client.post(API + "/search", json={"sort": "oldest", "limit": 10}).json()["items"]
    assert [i["id"] for i in newest] == list(reversed([i["id"] for i in oldest]))

    # Tags endpoint returns tags and hides folder/person tags for friend_readonly
    with env.state.db.write() as conn:
        env.state.db.attach_tag(conn, 1, "sunset", "scene", "ai", 0.9)
        env.state.db.attach_tag(conn, 1, "secretdir", "folder", "folder_rule", 1.0)
    owner_tags = {t["name"] for t in env.client.get(API + "/tags").json()["tags"]}
    assert "sunset" in owner_tags and "secretdir" in owner_tags

    login(env, "friend_readonly")
    friend_tags = {t["name"] for t in env.client.get(API + "/tags").json()["tags"]}
    assert "sunset" in friend_tags and "secretdir" not in friend_tags

    # Duplicate person name prevention + batch review
    login(env, "owner")
    r1 = env.client.post(API + "/faces/label", json={"face_id": 1, "name": "Alice", "run_reid_now": False})
    assert r1.status_code == 200
    pid1 = r1.json()["person_id"]
    with env.state.db.write() as conn:
        conn.execute(
            """INSERT INTO face_detections
               (id, media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, blur_score, pose_yaw, quality_pass, person_id, match_state, match_score, margin_score, created_at)
               VALUES (2, 2, 0.1, 0.1, 0.2, 0.2, 0.9, 50.0, 0.0, 1, ?, 'needs_review', 0.72, 0.15, ?)""",
            (pid1, utcnow_iso()),
        )
    r2 = env.client.post(API + "/faces/label", json={"face_id": 2, "name": "alice", "run_reid_now": False})
    assert r2.status_code == 200
    assert r2.json()["person_id"] == pid1

    # Put face 2 back in needs_review and confirm via batch endpoint
    with env.state.db.write() as conn:
        conn.execute("UPDATE face_detections SET match_state='needs_review' WHERE id=2")
    for client, root in [(env.client, API), (env.desktop, "/api/ai")]:
        assert client.post(root + "/faces/2/review", json={
            "action": "confirm", "expected_person_id": pid1 + 1,
        }).status_code == 409
    rb = env.client.post(API + "/faces/review/batch", json={"face_ids": [2], "action": "confirm"})
    assert rb.status_code == 200
    assert rb.json()["processed"] == 1


def test_similar_photos_shared_and_filtered(env):
    import struct

    path = "/media/2/similar"
    assert env.client.get(API + path).status_code == 401
    login(env, "friend_readonly")
    now = utcnow_iso()
    with env.state.db.write() as conn:
        for mid, name, digest, hidden in [(3, "copy", "digestB", 0), (4, "edited", "alt", 0),
                                           (5, "private", "digestB", 1), (6, "other", "unrelated", 0)]:
            conn.execute("""INSERT INTO media_items(id,storage_id,rel_path,filename,dir_path,stem,ext,
                media_type,fast_hash,full_sha256,hidden,index_stage,created_at,updated_at)
                VALUES (?,1,?,?,'',?,'jpg','photo','digestA',?,?,'geocoded',?,?)""",
                (mid, name, name, name, digest, hidden, now, now))
        for mid, vec in [(2, (1, 0)), (4, (0.98, 0.199)), (5, (1, 0)), (6, (0, 1))]:
            conn.execute("""INSERT INTO ai_media_state(media_id,scene_stage,scene_embedding_blob,updated_at)
                            VALUES (?,'done',?,?)""", (mid, struct.pack('ff', *vec), now))
    assert env.client.get(API + path).json() == []
    assert env.state.db.photo_stacks.process() == 4
    photos = env.client.get(API + path).json()
    assert photos == env.desktop.get("/api" + path).json()
    assert [(p["id"], p["kind"]) for p in photos] == [(2, "original"), (3, "exact"), (4, "similar")]
    assert all(set(p) == {"id", "filename", "kind"} for p in photos)
    assert env.client.get(API + "/media/5/similar").status_code == 404
    assert env.client.get(API + "/media/1/similar").json() == []

    # One representative even if copies would fall on opposite sides of a page.
    for order, ids in [("newest", [6, 4, 1]), ("oldest", [1, 2, 6])]:
        opts = {"stack_similar": True, "limit": 1, "sort": order}
        cursor = {}
        for offset, mid in enumerate(ids):
            web = env.desktop.get("/api/media", params={**opts, **cursor}).json()
            mobile = env.client.post(API + "/search", json={**opts, "offset": offset}).json()
            for page in [web, mobile]:
                assert page["total"] == 3
                assert [i["id"] for i in page["items"]] == [mid]
                assert page["items"][0]["stack_count"] == (3 if offset == 1 else 1)
            if web["has_more"]:
                cursor = {"cursor_id": mid, "cursor_captured_at": web["next_cursor"]["captured_at"]}
        assert not web["has_more"]
    assert env.desktop.get("/api/media").json()["total"] == 5
    with env.state.db.write() as conn:
        conn.execute("UPDATE media_items SET favorite=1 WHERE id=3")
    for page in [env.desktop.get("/api/media", params={"stack_similar": True, "favorite": True}),
                 env.client.post(API + "/search", json={"stack_similar": True, "favorite": True})]:
        assert [i["id"] for i in page.json()["items"]] == [3]
    with env.state.db.write() as conn:
        conn.execute("UPDATE media_items SET hidden=1 WHERE id=4")
    assert [p["id"] for p in env.client.get(API + path).json()] == [2, 3]


def test_mobile_ignore_proposal(env):
    import numpy as np
    from dasfolio.ai_face import embedding_to_blob

    vector = embedding_to_blob(np.ones(512, dtype=np.float32))
    with env.state.db.write() as conn:
        conn.execute("UPDATE face_detections SET embedding_blob=? WHERE id=1", (vector,))
        conn.executemany("""INSERT INTO face_detections
            (media_id,bbox_x,bbox_y,bbox_w,bbox_h,embedding_blob,created_at)
            VALUES (?,?,0,.1,.1,?,?)""",
            [(2 if i == 10 else 1, i / 12, vector, utcnow_iso()) for i in range(1, 11)])
    url = API + "/faces/proposals"
    login(env, "friend_readonly")
    assert env.client.post(url + "/ignore", json={"face_ids": [1]}).status_code == 403
    login(env)
    group = env.client.get(url).json()["proposals"][0]
    assert group["count"] == 11
    payload = {"face_ids": group["face_ids"] + [1]}
    assert env.client.post(API + "/faces/label", json={
        "face_id": 1, "name": "Test", "run_reid_now": False,
    }).is_success
    with env.state.db.write() as conn:
        conn.execute("UPDATE media_items SET hidden=1 WHERE id=2")
    assert env.client.post(url + "/ignore", json=payload).json() == {
        "ok": True, "processed": 9, "skipped": 2,
    }
    assert env.client.get(url).json()["proposals"] == []
    with env.state.db.read() as conn:
        assert conn.execute("SELECT person_id FROM face_detections WHERE id=1").fetchone()[0]
        assert conn.execute("SELECT match_state FROM face_detections WHERE id=11").fetchone()[0] == "unassigned"
