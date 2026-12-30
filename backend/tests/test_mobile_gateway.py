"""Integration checks using a disposable library and separate security database."""
import secrets
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from dasfolio.app import FaceAdmission, create_app
from dasfolio.config import BootstrapConfig
from dasfolio.db import Database, utcnow_iso
from dasfolio.mobile_app import MOBILE_ALLOWED_ROUTES, create_mobile_app
from dasfolio.mobile_backup import MobileBackupService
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
    coord = StorageOperationCoordinator()
    indexer = Mock()
    indexer.get_status.return_value = {"state": "idle", "current_file": str(root)}
    broadcaster = Mock()
    backup_service = MobileBackupService(db, coord, indexer, broadcaster)
    state = SimpleNamespace(
        face_admission=FaceAdmission(),
        bootstrap=cfg,
        db=db,
        mobile_security=security,
        storage_coord=coord,
        indexer=indexer,
        model_lifecycle=Mock(),
        broadcaster=broadcaster,
        mobile_backup=backup_service,
    )
    app = create_mobile_app(state)
    desktop = create_app(enable_mount_watcher=False, shared_state=state)
    yield SimpleNamespace(
        state=state,
        app=app,
        client=TestClient(app),
        desktop=TestClient(desktop),
        security=security,
        phrase=phrase,
        root=root,
        thumbs=thumbs,
    )
    backup_service.stop()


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
    assert len(actual) == len(MOBILE_ALLOWED_ROUTES) == 61
    assert ("PATCH", API + "/people/{person_id}") in MOBILE_ALLOWED_ROUTES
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
    with env.state.db.write() as conn:
        conn.execute("UPDATE media_items SET pair_group_id='1:restrictedfolder:photo' WHERE id=2")
    login(env, "friend_readonly")
    for path in ("media", "media/1", "media/2", "changes", "dashboard", "status", "facets", "raw/summary", "timeline/buckets"):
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


def test_auth_throttling_preserves_immediate_revocation_and_scope_changes(env):
    # 1) Authenticate to prime any last_used_at/last_seen_at write throttling,
    #    then immediately revoke device within <1s and verify instant 401.
    claim = login(env, "owner")
    assert env.client.get(API + "/session").status_code == 200
    assert env.client.get(API + "/session").status_code == 200
    env.state.mobile_security.revoke_device(claim["device_id"])
    revoked_res = env.client.get(API + "/session")
    assert revoked_res.status_code == 401
    assert revoked_res.json()["code"] == "DEVICE_REVOKED"

    # 2) Scope downgrade must take effect immediately even within the throttle window.
    claim2 = login(env, "owner")
    assert env.client.get(API + "/session").status_code == 200
    assert env.client.post(API + "/albums/save-from-filter", json={"name": "ok", "filter": {}}).is_success
    env.state.mobile_security.update_device_scopes(claim2["device_id"], preset="friend_readonly")
    denied = env.client.post(API + "/albums/save-from-filter", json={"name": "nope", "filter": {}})
    assert denied.status_code == 403

    # 3) Token rotation must reject the old token immediately even right after auth.
    old_token = claim2["token"]
    assert env.client.get(API + "/session").status_code == 200
    rotated = env.client.post(API + "/session/rotate").json()
    env.client.headers["Authorization"] = "Bearer " + old_token
    assert env.client.get(API + "/session").status_code == 401
    env.client.headers["Authorization"] = "Bearer " + rotated["token"]
    assert env.client.get(API + "/session").status_code == 200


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


def test_background_registration_shared_progress_and_followup(env, monkeypatch):
    import threading
    from dasfolio.ai_worker import ResumableAIWorker

    events = Mock()
    worker = ResumableAIWorker(env.state.db, env.state.bootstrap, events)
    worker.reid.set_idle_delay(0.05)
    env.state.ai_worker = worker
    running, release = threading.Event(), threading.Event()
    calls = []

    def blocked(db, **kwargs):
        calls.append(db)
        kwargs["on_progress"](1, 2, "matching")
        running.set()
        assert release.wait(5)

    monkeypatch.setattr("dasfolio.ai_worker.run_high_precision_reid", blocked)
    status = API + "/faces/reid/status"
    login(env, "friend_readonly")
    assert env.client.get(status).status_code == 403
    login(env)
    payload = {"face_id": 1, "name": "Test", "background_reid": True}
    try:
        assert env.client.post(API + "/faces/label", json=payload).is_success
        with env.state.db.read() as conn:
            assert conn.execute("SELECT match_state FROM face_detections WHERE id=1").fetchone()[0] == "user_confirmed"
        assert running.wait(3)
        assert env.client.get(status).json()["percent"] == 50
        assert worker.get_status()["reid"]["state"] == "running"
        assert env.desktop.post("/api/ai/faces/label", json=payload).json()["reid"] is None
        assert env.client.post(API + "/faces/label", json=payload).is_success
        assert not worker.reid.wait(0.01, cancel_queued=False)
        assert len(calls) == 1
    finally:
        release.set()
    assert worker.reid.wait(5, cancel_queued=False)
    assert calls == [env.state.db, env.state.db]
    st = env.client.get(status).json()
    assert st["state"] == "completed"
    assert st["percent"] == 100
    assert st["revision"] == 3
    assert st["pending_changes"] == 0
    assert st["auto_run_at"] is None
    events.publish.assert_any_call(
        "reid_status",
        {"state": "running", "percent": 50, "revision": 1, "pending_changes": 0, "auto_run_at": None},
    )

    monkeypatch.setattr("dasfolio.ai_worker.run_high_precision_reid", Mock(side_effect=RuntimeError("failure")))
    assert env.client.post(API + "/faces/label", json=payload).is_success
    assert worker.reid.wait(5, cancel_queued=False)
    assert env.client.get(status).json()["state"] == "error"


def test_face_registration_blocked_during_catalog_change(env):
    from contextlib import contextmanager

    login(env)
    with contextmanager(env.state.face_admission.change)():
        payload = {"face_id": 1, "name": "Test", "background_reid": True}
        for client, prefix in [(env.client, API), (env.desktop, "/api/ai")]:
            assert client.post(prefix + "/faces/label", json=payload).status_code == 409
    with env.state.db.read() as conn:
        assert not conn.execute("SELECT 1 FROM people").fetchone()


def test_background_match_respects_confirmation_on_other_face(env):
    import numpy as np
    from dasfolio.ai_face import run_high_precision_reid, embedding_to_blob

    login(env)
    db = env.state.db
    vector = embedding_to_blob(np.ones(512, dtype=np.float32))
    with db.write() as conn:
        conn.execute("UPDATE face_detections SET embedding_blob=? WHERE id=1", (vector,))
        conn.executemany("""INSERT INTO face_detections
            (media_id,bbox_x,bbox_y,bbox_w,bbox_h,embedding_blob,created_at)
            VALUES (2,?,0,.2,.2,?,?)""", [(x, vector, utcnow_iso()) for x in (.1, .5)])
    payload = {"face_id": 1, "name": "Test", "run_reid_now": False}
    assert env.client.post(API + "/faces/label", json=payload).is_success
    saved = False

    def save_during_scoring(done, total, label):
        nonlocal saved
        if done and not saved:
            saved = True
            assert env.client.post(API + "/faces/label", json={**payload, "face_id": 3}).is_success

    run_high_precision_reid(db, on_progress=save_during_scoring)
    with db.read() as conn:
        assert [r[0] for r in conn.execute(
            "SELECT match_state FROM face_detections WHERE media_id=2 ORDER BY id"
        )] == ["unassigned", "user_confirmed"]


def test_directory_cache_scopes_invalidation_and_persistence(env, monkeypatch):
    import numpy as np
    from dasfolio import ai_face

    login(env)
    db = env.state.db
    directory = db.face_directory
    url = API + "/faces/proposals?cached=true"
    web = "/api/ai/faces/proposals?cached=true"
    with db.write() as conn:
        conn.execute("UPDATE face_detections SET embedding_blob=?",
                     (ai_face.embedding_to_blob(np.ones(512, dtype=np.float32)),))
        conn.execute("UPDATE media_items SET index_stage='pending' WHERE id=1")
    original = ai_face.build_representative_face_proposals
    build = Mock(wraps=original)
    monkeypatch.setattr(ai_face, "build_representative_face_proposals", build)
    assert env.client.get(url).json()["refreshing"]
    assert env.desktop.get(web).json()["proposals"] == []
    build.assert_not_called()
    directory.refresh()
    assert build.call_count == 2
    assert env.client.get(url).json()["proposals"] == []
    assert env.desktop.get(web).json()["proposals"][0]["face_ids"] == [1]
    with db.write() as conn:
        conn.execute("UPDATE media_items SET index_stage='geocoded' WHERE id=1")
    directory.refresh()
    build.reset_mock()
    reopened = Database(db.db_path)
    assert reopened.face_directory.proposals(40, True)[0][0]["face_ids"] == [1]
    assert env.client.get(url).json()["proposals"][0]["crop_url"].startswith(API)
    assert env.desktop.get(web).json()["proposals"][0]["crop_url"].startswith("/api/ai/")
    directory.refresh()
    build.assert_not_called()
    with db.write() as conn:
        conn.execute("UPDATE media_items SET hidden=1 WHERE id=1")
    assert env.client.get(url).json()["proposals"] == []
    directory.stop()
    assert env.client.get(url).json() == {"proposals": [], "total": 0, "paused": True, "refreshing": False}


def test_directory_discards_stale_build_and_updates_people(env, monkeypatch):
    import numpy as np
    from dasfolio import ai_face

    login(env)
    db = env.state.db
    directory = db.face_directory
    with db.write() as conn:
        conn.execute("UPDATE face_detections SET embedding_blob=?",
                     (ai_face.embedding_to_blob(np.ones(512, dtype=np.float32)),))
    original = ai_face.build_representative_face_proposals

    def race(*args, **kwargs):
        groups = original(*args, **kwargs)
        assert env.client.post(API + "/faces/label", json={
            "face_id": 1, "name": "Test", "run_reid_now": False,
        }).is_success
        return groups

    monkeypatch.setattr(ai_face, "build_representative_face_proposals", race)
    directory.refresh()
    assert directory.proposals(40) == ([], True)
    monkeypatch.setattr(ai_face, "build_representative_face_proposals", original)
    directory.refresh()
    assert directory.proposals(40) == ([], False)
    assert env.client.get(API + "/people").json()["people"][0]["photo_count"] == 1
    with db.write() as conn:
        conn.execute("UPDATE people SET hidden=1")
    assert env.client.get(API + "/people").json()["people"] == []
    assert env.desktop.get("/api/ai/people").json()["people"] == []


def test_cached_proposal_page_sizes_and_offsets(env, monkeypatch):
    from dasfolio import ai_face

    login(env)
    def groups(db, *, max_proposals, mobile):
        return [
            {"representative_face_id": i, "face_ids": [i], "crop_url": "/crop", "samples": []}
            for i in range(1, min(1117, max_proposals) + 1)
        ]

    build = Mock(side_effect=groups)
    monkeypatch.setattr(ai_face, "build_representative_face_proposals", build)
    env.state.db.face_directory.refresh()
    for client, prefix in [(env.client, API), (env.desktop, "/api/ai")]:
        url = prefix + "/faces/proposals?cached=true"
        assert len(client.get(url).json()["proposals"]) == 100
        for size in (100, 500, 1000):
            ids = []
            for start in range(0, 1117, size):
                page = client.get(url, params={"cached": True, "max_proposals": size, "offset": start}).json()
                assert page["total"] == 1117
                assert len(page["proposals"]) == min(size, 1117 - start)
                ids.extend(g["representative_face_id"] for g in page["proposals"])
            assert ids == list(range(1, 1118))
        assert client.get(url + "&max_proposals=1001").status_code == 422
        assert client.get(url + "&offset=-1").status_code == 422
    assert build.call_count == 2


@pytest.mark.parametrize("stacked", [False, True])
@pytest.mark.parametrize("order", ["newest", "oldest"])
def test_undated_items_last_across_timeline_pages(env, order, stacked):
    login(env)
    now = utcnow_iso()
    db = env.state.db
    with db.write() as conn:
        conn.execute("UPDATE media_items SET captured_at='2023-01-01',date_source='exif' WHERE id=1")
        conn.execute("UPDATE media_items SET captured_at='2024-02-01',date_source='exif' WHERE id=2")
        for mid, source in [(3, "filename"), (4, "filename"), (5, "mtime"), (6, None), (7, "folder")]:
            # ID 3 shares a stack with ID 2. ID 4 sorts between the two EXIF dates.
            name = f"asset{mid}"
            conn.execute("""INSERT INTO media_items(id,storage_id,rel_path,filename,dir_path,stem,ext,
                media_type,full_sha256,index_stage,created_at,updated_at,date_source,captured_at)
                VALUES (?,1,?,?,'',?,'jpg','photo',?,'geocoded',?,?,?,?)""",
                (mid, name, name, name, "digestB" if mid == 3 else name,
                 now, now, source, {3: "2025-01-01", 4: "2023-06-01", 5: "2099-01-01", 7: "2026-01-01"}.get(mid)))
    db.photo_stacks.process()
    if order == "oldest":
        expected = [1, 4, 2, 7, 5, 6] if stacked else [1, 4, 2, 3, 7, 5, 6]
    else:
        expected = [7, 3, 4, 1, 6, 5] if stacked else [7, 3, 2, 4, 1, 6, 5]
    opts = {"limit": 1, "sort": order, "stack_similar": stacked}
    cursor = {}
    for offset, mid in enumerate(expected):
        web = env.desktop.get("/api/media", params={**opts, **cursor}).json()
        mobile = env.client.post(API + "/search", json={**opts, "offset": offset}).json()
        for page in (web, mobile):
            assert [row["id"] for row in page["items"]] == [mid]
            assert "timeline_key" not in page["items"][0]
            if mid == 5:
                assert page["items"][0].get("captured_at") is None
        if mid == 4:
            assert mobile["items"][0]["date_estimated"] is True
        if web["has_more"]:
            cursor = {"cursor_id": mid, "cursor_captured_at": web["next_cursor"]["captured_at"]}
    assert not web["has_more"]


def test_timeline_tie_boundary_and_db_reopen(env):
    from dasfolio.db import Database

    login(env)
    now = utcnow_iso()
    db = env.state.db
    with db.write() as conn:
        # Three rows with identical captured_at + two undated rows to verify tie-breaking across pages
        conn.execute("UPDATE media_items SET captured_at='2024-05-01T10:00:00', date_source='exif' WHERE id=1")
        conn.execute("UPDATE media_items SET captured_at='2024-05-01T10:00:00', date_source='exif' WHERE id=2")
        for mid, cap, dsrc in [
            (10, "2024-05-01T10:00:00", "exif"),
            (11, None, None),
            (12, "2099-01-01", "mtime"),
        ]:
            conn.execute(
                """INSERT INTO media_items(id,storage_id,rel_path,filename,dir_path,stem,ext,
                   media_type,full_sha256,index_stage,created_at,updated_at,date_source,captured_at)
                   VALUES (?,1,?,?,'',?,'jpg','photo',?,'geocoded',?,?,?,?)""",
                (mid, f"tie{mid}.jpg", f"tie{mid}.jpg", f"tie{mid}", f"tie_sha_{mid}", now, now, dsrc, cap),
            )

    # Re-open Database on the same SQLite file to verify migrations/indexes survive restart cleanly
    reopened = Database(db.db_path)
    with reopened.read() as conn:
        assert conn.execute("SELECT COUNT(*) FROM media_items").fetchone()[0] >= 5

    for order, expected in [("newest", [10, 2, 1, 12, 11]), ("oldest", [1, 2, 10, 11, 12])]:
        cursor = {}
        got = []
        while True:
            page = env.desktop.get(
                "/api/media",
                params={"limit": 2, "sort": order, "stack_similar": False, **cursor},
            ).json()
            got.extend(it["id"] for it in page["items"])
            if not page["has_more"]:
                break
            last = page["items"][-1]
            cursor = {"cursor_id": last["id"], "cursor_captured_at": page["next_cursor"]["captured_at"]}
        assert got == expected


def test_missing_capture_date_does_not_use_mtime(tmp_path):
    from dasfolio.media_utils import build_extracted_metadata

    meta = build_extracted_metadata(tmp_path / "test.jpg", "test.jpg", "photo",
                                    mtime_ns=1700000000000000000, exif_dict={"Make": "Test"})
    assert meta.captured_at is None and meta.date_source is None
    assert meta.capture_year is None and meta.capture_month is None and meta.capture_day is None


def test_legacy_mtime_is_not_a_capture_bucket(env):
    login(env)
    with env.state.db.write() as conn:
        conn.execute("""UPDATE media_items SET capture_year=2099, capture_month=1,
                     captured_at='2099-01-01', date_source='mtime' WHERE id=2""")
    for client, base in [(env.desktop, "/api"), (env.client, API)]:
        assert client.get(base + "/timeline/buckets").json()["buckets"] == []
    assert env.desktop.get("/api/media?year=2099").json()["total"] == 0
    assert env.client.post(API + "/search", json={"year": 2099}).json()["total"] == 0


def test_mobile_metadata_batch_and_reindex(env):
    from dasfolio.indexer import ResumableIndexer

    url = API + "/media/metadata"
    payload = {"media_ids": [1, 2, 2], "capture_date": "2024-02-29", "place_name": "  Riverside  "}
    login(env, "friend_readonly")
    assert env.client.post(url, json=payload).status_code == 403
    login(env)
    original = (env.root / "photo.jpg").read_bytes()
    db = env.state.db
    with db.write() as conn:
        conn.execute("""UPDATE media_items SET captured_at='2020-07-16T14:21:36+09:00',
                     date_source='exif', gps_lat=35, gps_lon=129 WHERE id=2""")
        db.attach_date_tags(conn, 2, 2020, 7)
    response = env.client.post(url, json=payload)
    assert response.json() == {"updated": 2}, response.text
    assert env.client.post(API + "/search", json={"q": "Riverside", "year": 2024}).json()["total"] == 2
    assert env.desktop.get("/api/media", params={"q": "Riverside"}).json()["total"] == 2
    assert env.client.get(API + "/timeline/buckets").json()["buckets"] == [{"year": 2024, "month": 2, "count": 2}]
    assert env.client.post(url, json={"media_ids": [1], "capture_date": "2025-03-01"}).is_success
    assert env.client.get(API + "/media/1").json()["place_display"] == "Riverside"
    assert env.client.post(url, json={"media_ids": [2], "place_name": "Museum"}).is_success
    with db.read() as conn:
        photo = dict(conn.execute("SELECT * FROM media_items WHERE id=2").fetchone())
        storage = dict(conn.execute("SELECT * FROM storages WHERE id=1").fetchone())
        assert photo["captured_at"] == "2024-02-29T14:21:36+09:00"
        assert (photo["gps_lat"], photo["gps_lon"]) == (35, 129)
        assert {r[0] for r in conn.execute("""SELECT name FROM tags JOIN media_tags ON tags.id=tag_id
            WHERE media_id=2 AND category='date'""")} == {"2024년", "2024-02"}
    indexer = ResumableIndexer(db, env.state.bootstrap, Mock())
    assert indexer._process_batch([photo], {1: storage}, db.get_runtime_settings(), 1) == (1, 0)
    detail = env.client.get(API + "/media/2").json()
    assert detail["captured_at"] == photo["captured_at"]
    assert detail["place_display"] == "Museum"
    assert (env.root / "photo.jpg").read_bytes() == original


def test_mobile_metadata_atomic_and_validated(env):
    login(env)
    url = API + "/media/metadata"
    for patch in [{}, {"capture_date": "2025-02-29"}, {"place_name": "   "}, {"gps_lat": 1}]:
        assert env.client.post(url, json={"media_ids": [1], **patch}).status_code == 422
    with env.state.db.write() as conn:
        conn.execute("UPDATE media_items SET hidden=1 WHERE id=2")
    assert env.client.post(url, json={"media_ids": [1, 2], "place_name": "Test"}).status_code == 404
    with env.state.db.read() as conn:
        assert conn.execute("SELECT place_display FROM media_items WHERE id=1").fetchone()[0] is None
        assert not conn.execute("SELECT 1 FROM media_place_overrides").fetchone()


def test_original_permissions(env):
    url = API + "/media/metadata"
    payload = {"media_ids": [2], "place_name": "서울", "write_originals": True}
    for preset, extra in [("owner", ["original:read"]), ("friend_curate", ["metadata:write"])]:
        login(env, preset, extra)
        assert env.client.post(url, json=payload).status_code == 403
    login(env, extra=["metadata:write"])
    env.state.indexer.is_running.return_value = False
    env.state.db.save_runtime_settings({"strict_das_readonly": True})
    assert env.client.post(url, json=payload).status_code == 403
    env.state.db.save_runtime_settings({"strict_das_readonly": False})
    assert env.client.post(url, json=payload).status_code == 409
    assert env.client.post(url, json={**payload, "media_ids": [1]}).status_code == 422


def test_original_metadata(env, monkeypatch):
    from dasfolio.media_utils import find_binary, compute_fast_hash, compute_full_sha256
    import subprocess
    import json
    tool = find_binary("exiftool")
    if not tool:
        pytest.skip("Requires ExifTool")
    login(env, extra=["metadata:write"])
    env.state.indexer.is_running.return_value = False
    path = env.root / "photo.jpg"
    import sys
    if sys.platform == "darwin":
        subprocess.run(["/usr/bin/xattr", "-w", "com.dasfolio.test", "example", str(path)], check=True)
    before = path.read_bytes()
    db = env.state.db
    with db.write() as conn:
        conn.execute("""UPDATE media_items SET file_size=?,mtime_ns=?,fast_hash=?,full_sha256=?,
                     captured_at='2015-12-01T14:21:36+09:00',date_source='exif' WHERE id=2""",
                     (path.stat().st_size, path.stat().st_mtime_ns, compute_fast_hash(path), compute_full_sha256(path)))
    url = API + "/media/metadata"
    payload = {"media_ids": [2], "place_name": "한강공원", "capture_date": "2024-02-29", "write_originals": True}
    with monkeypatch.context() as m:
        m.setattr(db, "refresh_fts_for_media", Mock(side_effect=OSError("failure")))
        assert env.client.post(url, json=payload).status_code == 409
    assert path.read_bytes() == before
    with db.read() as conn:
        assert conn.execute("SELECT captured_at FROM media_items WHERE id=2").fetchone()[0].startswith("2015")
    result = env.client.post(url, json=payload)
    assert result.status_code == 200, result.text
    assert [b.read_bytes() for b in env.root.glob(".dasfolio-*.bak")] == [before]
    tags = json.loads(subprocess.check_output([tool, "-j", "-DateTimeOriginal", "-Location", str(path)]))[0]
    assert tags["DateTimeOriginal"] == "2024:02:29 14:21:36"
    assert tags["Location"] == "한강공원"
    if sys.platform == "darwin":
        assert subprocess.check_output(["/usr/bin/xattr", "-p", "com.dasfolio.test", str(path)]).strip() == b"example"
    with db.read() as conn:
        row = conn.execute("SELECT * FROM media_items WHERE id=2").fetchone()
        assert row["full_sha256"] == compute_full_sha256(path)
        assert row["fast_hash"] == compute_fast_hash(path)


def test_person_rename_preserves_identity_and_updates_search(env):
    db = env.state.db
    with db.write() as conn:
        for name in ("First", "Second"):
            conn.execute("INSERT INTO people(name,created_at,updated_at) VALUES (?, 'now','now')", (name,))
        conn.execute("UPDATE face_detections SET person_id=1,match_state='user_confirmed'")
        db.attach_tag(conn, 1, "First", "person", "person")
        db.refresh_fts_for_media(conn, 1)
    url = API + "/people/1"
    payload = {"name": "Edited", "expected_name": "First"}
    login(env, "friend_readonly")
    assert env.client.patch(url, json=payload).status_code == 403
    login(env)
    assert env.client.patch(url, json={**payload, "name": "  "}).status_code == 422
    assert env.client.patch(url, json=payload).status_code == 200
    assert env.client.patch(url, json=payload).status_code == 409
    assert env.client.patch(url, json={"name":"SECOND", "expected_name":"Edited"}).status_code == 409
    web = "/api/ai/people/1"
    assert env.desktop.patch(web, json={"name": "Second"}).status_code == 409
    with db.write() as conn:
        db.upsert_tag(conn, "Reserved", "person")
    assert env.desktop.patch(web, json={"name": "Reserved"}).status_code == 409
    assert env.desktop.patch(web, json={"name": "Final", "expected_name": "Edited"}).status_code == 200
    with db.read() as conn:
        assert conn.execute("SELECT count(*) FROM people").fetchone()[0] == 2
        assert conn.execute("SELECT person_id FROM face_detections").fetchone()[0] == 1
        assert conn.execute("SELECT tag_names FROM media_fts WHERE rowid=1").fetchone()[0] == "Final"
        assert conn.execute("SELECT name FROM tags WHERE category='person' AND id IN (SELECT tag_id FROM media_tags)").fetchone()[0] == "Final"


@pytest.mark.parametrize("mobile", [True, False])
def test_ignore_selected_review_preserves_confirmed_faces(env, mobile):
    login(env)
    with env.state.db.write() as conn:
        conn.execute("INSERT INTO people(name,created_at,updated_at) VALUES ('Example','now','now')")
        conn.execute("UPDATE face_detections SET person_id=1,match_state='user_confirmed'")
        conn.execute("""INSERT INTO face_detections(media_id,bbox_x,bbox_y,bbox_w,bbox_h,created_at,person_id,match_state)
                      VALUES (2,0,0,1,1,'now',1,'needs_review')""")
    client, root = (env.client, API) if mobile else (env.desktop, "/api/ai")
    url = root + "/faces/review/batch"
    assert client.post(url, json={"face_ids":[1,2], "action":"ignore"}).status_code == 409
    assert client.post(root + "/faces/1/review", json={"action":"ignore", "expected_person_id":1}).status_code == 409
    assert client.post(url, json={"face_ids":[2], "action":"ignore", "expected_people":{"2":9}}).status_code == 409
    assert client.post(url, json={"face_ids":[2], "action":"ignore"}).json()["processed"] == 1
    with env.state.db.read() as conn:
        assert [r[0] for r in conn.execute("SELECT match_state FROM face_detections ORDER BY id")] == [
            "user_confirmed", "ignored"]


def test_linked_folders_append_only_and_unlink(env):
    from dasfolio.album_rules import refresh
    db = env.state.db
    with db.write() as c:
        c.execute("UPDATE media_items SET dir_path='A_%/child' WHERE id=1")
        c.execute("UPDATE media_items SET dir_path='A_%other' WHERE id=2")
    url = "/api/albums/save-from-filter"
    folder = {"storage_id":1, "dir_path":"A_%"}
    payload = {"name":"Linked", "auto_add":True, "recursive":True,
               "folders":[folder, folder, {"storage_id":1, "dir_path":"B"}]}
    result = env.desktop.post(url, json=payload).json()
    assert result["added_count"] == 1
    aid = result["album_id"]
    rules = env.desktop.get("/api/albums").json()["albums"][0]["rules"]
    assert len(rules) == 2
    with db.write() as c:
        c.execute("UPDATE media_items SET dir_path='B' WHERE id=2")
        c.execute("UPDATE media_items SET dir_path='elsewhere' WHERE id=1")
    assert refresh(Database(db.db_path)) == 1
    assert refresh(db) == 0
    with db.write() as c:
        assert c.execute("SELECT count(*) FROM album_items").fetchone()[0] == 2
        c.execute("DELETE FROM album_items WHERE media_id=2")
    assert refresh(db) == 0
    login(env)
    manual = env.client.post(API+"/albums/save-from-filter",json={"mode":"append","album_id":aid,"media_ids":[2]})
    assert manual.json()["added"] == 1
    for rule in rules:
        assert env.desktop.delete(f"/api/albums/{aid}/rules/{rule['id']}").status_code == 200
    assert env.desktop.get("/api/albums").json()["albums"][0]["item_count"] == 2
    assert env.desktop.delete(f"/api/albums/{aid}").status_code == 200


def test_album_rule_search_and_permissions(env):
    from dasfolio.album_rules import refresh
    db = env.state.db
    url = "/api/albums/save-from-filter"
    assert env.desktop.post(url,json={"name":"Empty","auto_add":True}).status_code == 422
    payload = {"name":"Matches","auto_add":True,"filter":{"favorite":True,"q":"photo"}}
    assert env.desktop.post(url,json=payload).json()["total_in_album"] == 0
    with db.write() as c:
        c.execute("UPDATE media_items SET favorite=1")
        for mid in (1,2):
            db.refresh_fts_for_media(c,mid)
    assert refresh(db) == 1
    assert env.desktop.get("/api/albums").json()["albums"][0]["item_count"] == 1
    login(env,"friend_curate")
    assert env.client.post(API+"/albums/save-from-filter",json=payload).status_code == 403
    login(env)
    payload["filter"] = {"q":"library"}
    # Storage name is searchable on desktop but not included in mobile text search.
    result = env.client.post(API+"/albums/save-from-filter", json=payload).json()
    assert result["added"] == 0
    with db.write() as c:
        c.execute("UPDATE media_items SET filename='library.jpg' WHERE id=2")
    assert refresh(db) == 1
    assert refresh(db) == 0


def test_album_scan_schedule(env):
    import threading
    from dasfolio.album_rules import due_storage
    from dasfolio.indexer import ResumableIndexer, EventBroadcaster
    db = env.state.db
    assert db.get_runtime_settings().album_scan_hours == 24
    assert due_storage(db,24) is None
    env.desktop.post("/api/smart-categories",json={"name":"Year","filter":{"year":2024}})
    assert due_storage(db,24) == 1
    assert due_storage(db,0) is None
    with db.write() as c:
        c.execute("UPDATE storages SET last_synced_at=datetime('now','-7 hours')")
    assert due_storage(db,24) is None
    assert due_storage(db,6) == 1
    with db.write() as c:
        c.execute("UPDATE storages SET auto_sync_enabled=0")
    assert due_storage(db,6) is None
    indexer = ResumableIndexer(db, env.state.bootstrap, EventBroadcaster())
    indexer.start_scan = Mock()
    stopped = threading.Event()
    indexer._status.state = "paused"
    indexer.schedule_album_scan(db,1,stopped)
    indexer.start_scan.assert_not_called()
    indexer._status.state = "idle"
    indexer.schedule_album_scan(db,1,stopped)
    indexer.start_scan.assert_called_once_with(storage_id=1,job_type="incremental")


def test_multi_select_media_type_and_directory_cover(env):
    login(env)
    with env.state.db.write() as conn:
        conn.execute(
            """INSERT INTO media_items(
                storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                file_size, mtime_ns, captured_at, capture_year, capture_month,
                pair_group_id, index_stage, created_at, updated_at
            ) VALUES (
                1, 'trip/paired.dng', 'trip', 'paired.dng', 'paired', '.dng', 'raw',
                5000, 1, '2024-05-02T10:00:00Z', 2024, 5,
                'pair-1', 'geocoded', 'now', 'now'
            )"""
        )
        conn.execute(
            """INSERT INTO media_items(
                storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                file_size, mtime_ns, captured_at, capture_year, capture_month,
                index_stage, created_at, updated_at
            ) VALUES (
                1, 'trip/clip.mp4', 'trip', 'clip.mp4', 'clip', '.mp4', 'video',
                8000, 1, '2024-05-03T10:00:00Z', 2024, 5,
                'geocoded', 'now', 'now'
            )"""
        )

    # Desktop multi-select: photo + raw (paired RAW must appear when raw is selected)
    desk_pr = env.desktop.get("/api/media", params={"media_type": "photo,raw", "stack_pairs": "true"}).json()
    assert {item["media_type"] for item in desk_pr["items"]} == {"photo", "raw"}
    assert any(item["filename"] == "paired.dng" for item in desk_pr["items"])

    # Desktop multi-select: raw + video
    desk_rv = env.desktop.get("/api/media", params={"media_type": "raw,video", "stack_pairs": "true"}).json()
    assert {item["media_type"] for item in desk_rv["items"]} == {"raw", "video"}

    # Mobile POST /search multi-select: photo + video
    mob_pv = env.client.post(API + "/search", json={"media_type": "photo,video", "stack_pairs": True}).json()
    assert {item["media_type"] for item in mob_pv["items"]} == {"photo", "video"}

    # Mobile POST /search multi-select: photo + raw includes paired RAW
    mob_pr = env.client.post(API + "/search", json={"media_type": "photo,raw", "stack_pairs": True}).json()
    assert {item["media_type"] for item in mob_pr["items"]} == {"photo", "raw"}
    assert any(item["filename"] == "paired.dng" for item in mob_pr["items"])

    # Invalid media_type rejected cleanly
    assert env.client.post(API + "/search", json={"media_type": "photo,invalid"}).status_code == 422

    # Mobile directories expose cover_media_id for folder-album cards
    dirs = env.client.get(API + "/directories").json()["directories"]
    trip = next(d for d in dirs if d["dir_path"] == "trip")
    assert isinstance(trip["cover_media_id"], int) and trip["cover_media_id"] > 0

    # Directories scoped to an album return only folders contained in that album
    created = env.desktop.post("/api/albums", json={"name": "TripOnly"}).json()
    aid = created["id"]
    with env.state.db.write() as conn:
        conn.execute(
            "INSERT INTO album_items(album_id, media_id, added_at) SELECT ?, id, 'now' FROM media_items WHERE dir_path='trip'",
            (aid,),
        )
    desk_album_dirs = env.desktop.get("/api/directories", params={"album_id": aid}).json()["directories"]
    assert [d["dir_path"] for d in desk_album_dirs] == ["trip"]
    mob_album_dirs = env.client.get(API + "/directories", params={"album_id": aid}).json()["directories"]
    assert [d["dir_path"] for d in mob_album_dirs] == ["trip"]
    assert isinstance(mob_album_dirs[0]["cover_media_id"], int)

    # Mobile multi-tag AND filtering via tag_ids
    with env.state.db.write() as conn:
        t1 = conn.execute(
            "INSERT INTO tags(name, normalized_name, category) VALUES ('sunset', 'sunset', 'scene')"
        ).lastrowid
        t2 = conn.execute(
            "INSERT INTO tags(name, normalized_name, category) VALUES ('beach', 'beach', 'scene')"
        ).lastrowid
        conn.execute(
            "INSERT INTO media_tags(media_id, tag_id, source, confidence, created_at) VALUES (1, ?, 'ai', 0.9, 'now'), (1, ?, 'ai', 0.9, 'now'), (2, ?, 'ai', 0.9, 'now')",
            (t1, t2, t1),
        )
    res_one = env.client.post(API + "/search", json={"tag_ids": [t1]}).json()
    assert {item["id"] for item in res_one["items"]} == {1, 2}
    res_both = env.client.post(API + "/search", json={"tag_ids": [t1, t2], "tag_match": "and"}).json()
    assert [item["id"] for item in res_both["items"]] == [1]

    # OR tag_match returns items matching ANY of the selected tags (desktop & mobile)
    t3 = None
    with env.state.db.write() as conn:
        t3 = conn.execute(
            "INSERT INTO tags(name, normalized_name, category) VALUES ('mountain', 'mountain', 'scene')"
        ).lastrowid
        conn.execute(
            "INSERT INTO media_tags(media_id, tag_id, source, confidence, created_at) VALUES (2, ?, 'ai', 0.9, 'now')",
            (t3,),
        )
    mob_or = env.client.post(API + "/search", json={"tag_ids": [t2, t3], "tag_match": "or"}).json()
    assert {item["id"] for item in mob_or["items"]} == {1, 2}
    desk_or = env.desktop.get(
        "/api/media", params={"tag_ids": f"{t2},{t3}", "tag_match": "or"}
    ).json()
    assert {item["id"] for item in desk_or["items"]} == {1, 2}

    # #hashtag queries match tag names cleanly on both desktop and mobile
    desk_hash = env.desktop.get("/api/media", params={"q": "#sunset #beach"}).json()
    assert [item["id"] for item in desk_hash["items"]] == [1]
    mob_hash = env.client.post(API + "/search", json={"q": "#sunset #beach"}).json()
    assert [item["id"] for item in mob_hash["items"]] == [1]

    # Best-shot automatic album cover picks favorite/pick high-res photo over newer video/reject
    with env.state.db.write() as conn:
        best_id = conn.execute(
            """INSERT INTO media_items(
                storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                file_size, mtime_ns, captured_at, capture_year, capture_month,
                width, height, favorite, rating, pick_flag, camera_model,
                index_stage, created_at, updated_at
            ) VALUES (
                1, 'trip/best.jpg', 'trip', 'best.jpg', 'best', '.jpg', 'photo',
                4000, 1, '2024-05-01T10:00:00Z', 2024, 5,
                4000, 3000, 1, 5, 'pick', 'Sony A7',
                'geocoded', 'now', 'now'
            )"""
        ).lastrowid
        conn.execute(
            "INSERT OR IGNORE INTO album_items(album_id, media_id, added_at) VALUES (?, ?, 'now')",
            (aid, best_id),
        )
    desk_alb = next(a for a in env.desktop.get("/api/albums").json()["albums"] if a["id"] == aid)
    assert desk_alb["effective_cover_id"] == best_id
    mob_alb = next(a for a in env.client.get(API + "/albums").json()["albums"] if a["id"] == aid)
    assert mob_alb["cover_media_id"] == best_id
    mob_dir = next(d for d in env.client.get(API + "/directories", params={"album_id": aid}).json()["directories"] if d["dir_path"] == "trip")
    assert mob_dir["cover_media_id"] == best_id

    # Dashboard featured prioritizes album best-shot cover first (desktop & mobile)
    with env.state.db.write() as conn:
        conn.execute("UPDATE media_items SET thumb_rel_path = 'thumbs/best.webp' WHERE id = ?", (best_id,))
    desk_feat = env.desktop.get("/api/dashboard").json()["featured"]
    assert desk_feat[0]["id"] == best_id
    mob_feat = env.client.get(API + "/dashboard").json()["featured"]
    assert mob_feat[0]["id"] == best_id


def test_filtered_timeline_buckets_and_date_jump(env):
    """Filtered /timeline/buckets (desktop & mobile) and mobile start_year/start_month jump."""
    login(env)
    with env.state.db.write() as conn:
        aid = conn.execute(
            "INSERT INTO albums(name, created_at, updated_at) VALUES ('ScrubTrip', 'now', 'now')"
        ).lastrowid
        rows_to_add = [
            ("2025/a.jpg", "2025", "a.jpg", "photo", "2025-03-10T10:00:00", 2025, 3, 1),
            ("2024/b.jpg", "2024", "b.jpg", "photo", "2024-12-31T23:59:59", 2024, 12, 0),
            ("2024/c.jpg", "2024", "c.jpg", "video", "2024-12-01T00:00:00", 2024, 12, 1),
            ("2023/d.jpg", "2023", "d.jpg", "photo", "2023-08-15T12:00:00", 2023, 8, 0),
            ("undated/u.jpg", "undated", "u.jpg", "photo", None, None, None, 0),
        ]
        inserted_ids = {}
        for rel, dpath, fname, mtype, cap, yr, mo, fav in rows_to_add:
            mid = conn.execute(
                """INSERT INTO media_items(
                    storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                    file_size, mtime_ns, captured_at, capture_year, capture_month,
                    date_source, favorite, index_stage, created_at, updated_at
                ) VALUES (
                    1, ?, ?, ?, ?, '.jpg', ?, 1000, 1, ?, ?, ?,
                    ?, ?, 'geocoded', 'now', 'now'
                )""",
                (rel, dpath, fname, fname[:-4], mtype, cap, yr, mo, "exif" if cap else None, fav),
            ).lastrowid
            inserted_ids[fname] = mid
        # Put only 2024-12 (b.jpg) and 2023-08 (d.jpg) into ScrubTrip album
        for fname in ("b.jpg", "d.jpg"):
            conn.execute(
                "INSERT INTO album_items(album_id, media_id, added_at) VALUES (?, ?, 'now')",
                (aid, inserted_ids[fname]),
            )

    # 1. Filtered buckets by album_id (desktop + mobile)
    expected_desc = [{"year": 2024, "month": 12, "count": 1}, {"year": 2023, "month": 8, "count": 1}]
    expected_asc = list(reversed(expected_desc))
    assert env.desktop.get("/api/timeline/buckets", params={"album_id": aid}).json()["buckets"] == expected_desc
    assert env.desktop.get("/api/timeline/buckets", params={"album_id": aid, "sort": "oldest"}).json()["buckets"] == expected_asc
    assert env.client.get(API + "/timeline/buckets", params={"album_id": aid}).json()["buckets"] == expected_desc
    assert env.client.get(API + "/timeline/buckets", params={"album_id": aid, "sort": "oldest"}).json()["buckets"] == expected_asc

    # 2. Filtered buckets by media_type / favorite ignore year/month so scrubber keeps full range
    assert env.client.get(
        API + "/timeline/buckets", params={"favorite": "true", "year": 2025}
    ).json()["buckets"] == [
        {"year": 2025, "month": 3, "count": 1},
        {"year": 2024, "month": 12, "count": 1},
    ]

    # 3. Mobile start_year / start_month continuous jump (DESC includes Dec rollover + undated last)
    desc_jump = env.client.post(
        API + "/search",
        json={"start_year": 2024, "start_month": 12, "sort": "newest", "limit": 50},
    ).json()
    desc_names = [item["filename"] for item in desc_jump["items"]]
    assert "a.jpg" not in desc_names
    assert desc_names[:3] == ["b.jpg", "c.jpg", "d.jpg"]
    assert "u.jpg" in desc_names and desc_names.index("u.jpg") > desc_names.index("d.jpg")

    # 4. Mobile start_year / start_month continuous jump (ASC starts at exact 2024-12-01 boundary)
    asc_jump = env.client.post(
        API + "/search",
        json={"start_year": 2024, "start_month": 12, "sort": "oldest", "limit": 50},
    ).json()
    asc_names = [item["filename"] for item in asc_jump["items"]]
    assert "d.jpg" not in asc_names
    assert asc_names[:3] == ["c.jpg", "b.jpg", "a.jpg"]

    # 5. Desktop cursor jump to 2024-12 (DESC) uses < ("2025-01-01", 0)
    desk_jump = env.desktop.get(
        "/api/media",
        params={"cursor_captured_at": "2025-01-01", "cursor_id": 0, "sort": "newest", "limit": 50},
    ).json()
    desk_names = [item["filename"] for item in desk_jump["items"]]
    assert "a.jpg" not in desk_names
    assert desk_names[:3] == ["b.jpg", "c.jpg", "d.jpg"]


def test_mobile_albums_include_sort_metadata(env):
    """GET /api/mobile/v1/albums exposes updated_at and non-mtime latest_captured_at."""
    login(env)
    with env.state.db.write() as conn:
        a_exif = conn.execute(
            "INSERT INTO albums(name, created_at, updated_at) VALUES ('ExifAlbum', '2026-01-01T00:00:00Z', '2026-05-01T00:00:00Z')"
        ).lastrowid
        a_mtime = conn.execute(
            "INSERT INTO albums(name, created_at, updated_at) VALUES ('MtimeAlbum', '2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z')"
        ).lastrowid
        m1 = conn.execute(
            """INSERT INTO media_items(
                storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                file_size, mtime_ns, captured_at, capture_year, capture_month,
                date_source, index_stage, created_at, updated_at
            ) VALUES (
                1, 'sort/old.jpg', 'sort', 'old.jpg', 'old', '.jpg', 'photo',
                1000, 1, '2023-07-01T10:00:00Z', 2023, 7, 'exif', 'geocoded', 'now', 'now'
            )"""
        ).lastrowid
        m2 = conn.execute(
            """INSERT INTO media_items(
                storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                file_size, mtime_ns, captured_at, capture_year, capture_month,
                date_source, index_stage, created_at, updated_at
            ) VALUES (
                1, 'sort/new.jpg', 'sort', 'new.jpg', 'new', '.jpg', 'photo',
                1000, 1, '2025-11-20T09:00:00Z', 2025, 11, 'exif', 'geocoded', 'now', 'now'
            )"""
        ).lastrowid
        m_mtime = conn.execute(
            """INSERT INTO media_items(
                storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                file_size, mtime_ns, captured_at, capture_year, capture_month,
                date_source, index_stage, created_at, updated_at
            ) VALUES (
                1, 'sort/mtime.jpg', 'sort', 'mtime.jpg', 'mtime', '.jpg', 'photo',
                1000, 1, '2099-01-01T00:00:00Z', 2099, 1, 'mtime', 'geocoded', 'now', 'now'
            )"""
        ).lastrowid
        for mid in (m1, m2):
            conn.execute("INSERT INTO album_items(album_id, media_id, added_at) VALUES (?, ?, 'now')", (a_exif, mid))
        conn.execute("INSERT INTO album_items(album_id, media_id, added_at) VALUES (?, ?, 'now')", (a_mtime, m_mtime))

    albums = {a["name"]: a for a in env.client.get(API + "/albums").json()["albums"]}
    assert albums["ExifAlbum"]["updated_at"] == "2026-05-01T00:00:00Z"
    assert albums["ExifAlbum"]["latest_captured_at"] == "2025-11-20T09:00:00Z"
    assert albums["MtimeAlbum"]["updated_at"] == "2026-06-01T00:00:00Z"
    assert albums["MtimeAlbum"]["latest_captured_at"] is None
