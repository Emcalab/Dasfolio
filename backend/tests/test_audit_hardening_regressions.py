"""Regression tests for P0/P1/P2 audit hardening fixes."""

from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

import dasfolio.app as app_module
from dasfolio.app import create_app
from dasfolio.config import BootstrapConfig, load_bootstrap_config, save_bootstrap_config
from dasfolio.db import utcnow_iso
from dasfolio.mobile_app import create_mobile_app
from dasfolio.mobile_security import AuthError


def _make_jpeg(path: Path, color: tuple[int, int, int] = (80, 140, 220)) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (64, 64), color=color).save(path, format="JPEG", quality=90)


def _setup_app(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    cfg_dir = tmp_path / "cfg"
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))
    monkeypatch.setenv("DASFOLIO_DISABLE_KEYCHAIN", "1")
    app = create_app(enable_mount_watcher=False)
    return app, app.state.dasfolio


def test_app_logger_defined_and_lifespan_starts_cleanly(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    assert hasattr(app_module, "logger")
    app, _state = _setup_app(tmp_path, monkeypatch)
    with TestClient(app) as client:
        res = client.get("/api/health")
        assert res.status_code == 200
        assert res.json()["status"] == "ok"


def test_owner_token_validation_order_and_login_logout_flow(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    app, state = _setup_app(tmp_path, monkeypatch)
    with TestClient(app) as client:
        # 1. Cannot enable owner_token without setting a password first
        r_no_pw = client.patch("/api/settings/bootstrap", json={"auth_mode": "owner_token"})
        assert r_no_pw.status_code == 400
        assert state.bootstrap.auth_mode == "none"

        # 2. Invalid mobile_port MUST NOT mutate auth_mode or owner_token_hash
        r_bad_port = client.patch(
            "/api/settings/bootstrap",
            json={
                "auth_mode": "owner_token",
                "owner_password": "secret-password-123",
                "mobile_port": 70000,
            },
        )
        assert r_bad_port.status_code == 400
        assert state.bootstrap.auth_mode == "none"
        assert state.bootstrap.owner_token_hash is None

        # 3. Valid activation with Korean/Unicode password succeeds and sets an OPAQUE ASCII cookie (never raw password)
        r_too_long = client.patch(
            "/api/settings/bootstrap",
            json={"auth_mode": "owner_token", "owner_password": "a" * 300},
        )
        assert r_too_long.status_code == 422

        korean_pw = "비밀번호-한글-2026!"
        r_ok = client.patch(
            "/api/settings/bootstrap",
            json={
                "auth_mode": "owner_token",
                "owner_password": korean_pw,
            },
        )
        assert r_ok.status_code == 200
        assert "dasfolio_token" in r_ok.cookies
        assert r_ok.cookies["dasfolio_token"] != korean_pw
        assert r_ok.cookies["dasfolio_token"].isascii()
        assert client.get("/api/settings").status_code == 200

        # 4. Logout clears cookie -> protected API returns 401 while /api/auth/status remains accessible
        r_logout = client.post("/api/auth/logout")
        assert r_logout.status_code == 200
        assert client.get("/api/settings").status_code == 401
        st_out = client.get("/api/auth/status").json()
        assert st_out["auth_mode"] == "owner_token"
        assert st_out["authenticated"] is False

        # 5. Wrong password rejected with 401
        r_wrong = client.post("/api/auth/login", json={"password": "wrong"})
        assert r_wrong.status_code == 401

        # 6. Correct Korean password sets opaque HttpOnly cookie and restores access
        r_login = client.post("/api/auth/login", json={"password": korean_pw})
        assert r_login.status_code == 200
        assert "dasfolio_token" in r_login.cookies
        assert r_login.cookies["dasfolio_token"] != korean_pw
        assert client.get("/api/settings").status_code == 200
        st_in = client.get("/api/auth/status").json()
        assert st_in["authenticated"] is True


def test_local_admin_guard_blocks_forwarded_mutating_endpoints(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, _state = _setup_app(tmp_path, monkeypatch)
    forwarded = {"x-forwarded-for": "203.0.113.55"}
    with TestClient(app) as client:
        assert client.post("/api/settings/db-path", json={"db_path": str(tmp_path / "x.db"), "mode": "create"}, headers=forwarded).status_code == 403
        assert client.post("/api/settings/restore", json={"backup_path": str(tmp_path / "b.db")}, headers=forwarded).status_code == 403
        assert client.post("/api/settings/clear-cache?target=previews", headers=forwarded).status_code == 403
        assert client.post(
            "/api/storages",
            json={"name": "Remote", "root_abs_path": str(tmp_path), "thumb_location": "local"},
            headers=forwarded,
        ).status_code == 403
        assert client.patch("/api/storages/1", json={"name": "Hack"}, headers=forwarded).status_code == 403
        assert client.delete("/api/storages/1", headers=forwarded).status_code == 403
        assert client.post("/api/storages/refresh", headers=forwarded).status_code == 403
        assert client.post("/api/system/prepare-shutdown", headers=forwarded).status_code == 403


def test_safe_eject_semantics_and_quiesce_cleared_on_refresh_and_delete(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, state = _setup_app(tmp_path, monkeypatch)
    das = tmp_path / "das"
    _make_jpeg(das / "a.jpg")
    _make_jpeg(das / "b.jpg", (200, 50, 50))

    with TestClient(app) as client:
        r_create = client.post(
            "/api/storages",
            json={"name": "TestDAS", "root_abs_path": str(das), "thumb_location": "local", "start_scan_now": False},
        )
        assert r_create.status_code == 200
        sid = r_create.json()["id"]

        # Pause-only safe eject: tasks quiesced, volumes NOT ejected, safe_to_unplug False
        r_pause = client.post("/api/indexer/safe-eject", json={"eject_volumes": False})
        assert r_pause.status_code == 200
        body = r_pause.json()
        assert body["tasks_quiesced"] is True
        assert body["volumes_ejected"] is False
        assert body["safe_to_unplug"] is False
        assert state.indexer._quiesce_requested is True

        # Refresh storages clears stale quiesce flag so incremental/backup indexing can run again
        r_refresh = client.post("/api/storages/refresh")
        assert r_refresh.status_code == 200
        assert state.indexer._quiesce_requested is False

        # Deleting a storage while idle should not leave quiesce stuck either
        r_del = client.delete(f"/api/storages/{sid}")
        assert r_del.status_code == 200
        assert state.indexer._quiesce_requested is False


def test_desktop_file_serving_blocked_when_storage_quiescing_and_favorite_false_filter(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, state = _setup_app(tmp_path, monkeypatch)
    das = tmp_path / "das"
    img_fav = das / "사진.jpg"
    img_plain = das / "plain.jpg"
    _make_jpeg(img_fav, (255, 0, 0))
    _make_jpeg(img_plain, (0, 255, 0))

    with TestClient(app) as client:
        sid = client.post(
            "/api/storages",
            json={"name": "QuiesceDAS", "root_abs_path": str(das), "thumb_location": "local", "start_scan_now": False},
        ).json()["id"]
        now = utcnow_iso()
        with state.db.write() as conn:
            conn.execute(
                """
                INSERT INTO media_items (
                    id, storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                    file_size, mtime_ns, index_stage, is_missing, hidden, favorite, created_at, updated_at
                ) VALUES
                    (1, ?, '사진.jpg', '', '사진.jpg', '사진', '.jpg', 'photo', 100, 1, 'geocoded', 0, 0, 1, ?, ?),
                    (2, ?, 'plain.jpg', '', 'plain.jpg', 'plain', '.jpg', 'photo', 100, 1, 'geocoded', 0, 0, 0, ?, ?)
                """,
                (sid, now, now, sid, now, now),
            )

        # favorite=false returns only non-favorite items
        r_non_fav = client.get("/api/media?favorite=false")
        assert r_non_fav.status_code == 200
        names = [it["filename"] for it in r_non_fav.json()["items"]]
        assert names == ["plain.jpg"]

        # While storage is quiescing, serve_original refuses with 503
        state.storage_coord.quiesce_and_wait(storage_id=sid)
        try:
            r_orig = client.get("/api/media/1/original")
            assert r_orig.status_code == 503
        finally:
            state.storage_coord.resume(storage_id=sid)

        # After quiesce ends, serve_original succeeds even for Korean/Unicode filename (RFC 5987)
        r_ok = client.get("/api/media/1/original")
        assert r_ok.status_code == 200
        assert "filename*=UTF-8''" in r_ok.headers.get("content-disposition", "")


def _pair_mobile_device(state, mclient: TestClient, dclient: TestClient, preset: str, phrase: str) -> str:
    pairing = state.mobile_security.create_pairing(preset=preset)
    sub = mclient.post(
        "/api/mobile/v1/pair/submit",
        json={
            "pair_id": pairing["pair_id"],
            "secret_or_code": pairing["secret"],
            "passphrase": phrase,
            "device_name": f"Device-{preset}",
            "platform": "ios",
        },
    )
    assert sub.status_code == 200, sub.text
    pending = sub.json()
    ap = dclient.post(f"/api/mobile-admin/pairings/{pairing['pair_id']}/approve")
    assert ap.status_code == 200, ap.text
    claim = mclient.post(
        "/api/mobile/v1/pair/poll",
        json={"pair_id": pending["pair_id"], "poll_secret": pending["poll_secret"]},
    ).json()
    assert claim["status"] == "approved"
    return str(claim["token"])


def test_mobile_atomic_token_rotation_changes_is_online_and_delete_rbac(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, state = _setup_app(tmp_path, monkeypatch)
    das = tmp_path / "das"
    _make_jpeg(das / "pic.jpg")
    now = utcnow_iso()

    with state.db.write() as conn:
        conn.execute(
            """
            INSERT INTO storages (
                id, name, root_abs_path, root_rel_path, volume_uuid, volume_name,
                last_mount_path, thumb_location, status, auto_sync_enabled, created_at, updated_at
            ) VALUES (1, 'MobileDAS', ?, '', NULL, 'Vol', ?, 'local', 'online', 1, ?, ?)
            """,
            (str(das), str(das), now, now),
        )
        conn.execute(
            """
            INSERT INTO media_items (
                id, storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                file_size, mtime_ns, index_stage, is_missing, hidden, created_at, updated_at
            ) VALUES (10, 1, 'pic.jpg', '', 'pic.jpg', 'pic', '.jpg', 'photo', 100, 1, 'geocoded', 0, 0, ?, ?)
            """,
            (now, now),
        )
        conn.execute(
            "INSERT INTO albums (id, name, description, created_at, updated_at) VALUES (1, 'Trip', '', ?, ?)",
            (now, now),
        )
        conn.execute(
            "INSERT INTO smart_categories (id, name, icon, filter_json, created_at, updated_at) VALUES (1, 'Favs', 'sparkles', '{}', ?, ?)",
            (now, now),
        )

    phrase = "regression-passphrase-2026"
    state.mobile_security.set_personal_passphrase(phrase)
    mobile_app = create_mobile_app(state)
    with TestClient(app) as dclient, TestClient(mobile_app) as mclient:
        owner_token = _pair_mobile_device(state, mclient, dclient, "owner", phrase)
        friend_token = _pair_mobile_device(state, mclient, dclient, "friend_curate", phrase)

        # 1. /changes returns is_online=True for online storage
        r_chg = mclient.get(
            "/api/mobile/v1/changes?since=1970-01-01T00:00:00Z",
            headers={"Authorization": f"Bearer {owner_token}"},
        )
        assert r_chg.status_code == 200
        assert r_chg.json()["items"][0]["is_online"] is True

        # 2. friend_curate CANNOT delete albums or smart categories (owner only)
        assert (
            mclient.delete(
                "/api/mobile/v1/albums/1",
                headers={"Authorization": f"Bearer {friend_token}"},
            ).status_code
            == 403
        )
        assert (
            mclient.delete(
                "/api/mobile/v1/smart-categories/1",
                headers={"Authorization": f"Bearer {friend_token}"},
            ).status_code
            == 403
        )

        # 3. owner CAN delete albums & smart categories
        assert (
            mclient.delete(
                "/api/mobile/v1/albums/1",
                headers={"Authorization": f"Bearer {owner_token}"},
            ).status_code
            == 200
        )
        assert (
            mclient.delete(
                "/api/mobile/v1/smart-categories/1",
                headers={"Authorization": f"Bearer {owner_token}"},
            ).status_code
            == 200
        )

        # 4. Concurrent /session/rotate on the same token: strictly ONE succeeds, ONE fails 401
        barrier = threading.Barrier(2)

        def _rotate():
            barrier.wait()
            return mclient.post(
                "/api/mobile/v1/session/rotate",
                headers={"Authorization": f"Bearer {owner_token}"},
            )

        with ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(_rotate)
            f2 = pool.submit(_rotate)
            res_codes = sorted([f1.result().status_code, f2.result().status_code])

        assert res_codes == [200, 401]
        # Verify old token is revoked
        with pytest.raises(AuthError):
            state.mobile_security.authenticate_token(owner_token)


def test_sha_backfill_pause_resume_and_offline_not_running(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, state = _setup_app(tmp_path, monkeypatch)
    now = utcnow_iso()
    with state.db.write() as conn:
        conn.execute(
            """
            INSERT INTO storages (
                id, name, root_abs_path, root_rel_path, volume_uuid, volume_name,
                last_mount_path, thumb_location, status, auto_sync_enabled, created_at, updated_at
            ) VALUES (1, 'OfflineDAS', '/Volumes/OfflineDAS', '', NULL, 'OffVol', '/Volumes/OfflineDAS', 'local', 'offline', 1, ?, ?)
            """,
            (now, now),
        )
        conn.execute(
            """
            INSERT INTO media_items (
                id, storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                file_size, mtime_ns, index_stage, is_missing, hidden, created_at, updated_at
            ) VALUES (1, 1, 'off.jpg', '', 'off.jpg', 'off', '.jpg', 'photo', 100, 1, 'geocoded', 0, 0, ?, ?)
            """,
            (now, now),
        )

    with TestClient(app) as client:
        # Offline unhashed media MUST NOT cause sha_backfill.running to report True
        act = client.get("/api/mobile-backup/activity").json()
        assert act["sha_backfill"]["running"] is False

        # Pause & resume endpoints work cleanly
        r_pause = client.post("/api/mobile-backup/sha-backfill/pause")
        assert r_pause.status_code == 200
        assert r_pause.json()["sha_backfill"]["paused"] is True
        assert r_pause.json()["sha_backfill"]["running"] is False

        r_resume = client.post("/api/mobile-backup/sha-backfill/resume")
        assert r_resume.status_code == 200
        assert r_resume.json()["sha_backfill"]["paused"] is False


def test_cumulative_folder_append_and_album_rule_edit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, state = _setup_app(tmp_path, monkeypatch)
    das = tmp_path / "das"
    _make_jpeg(das / "TripA" / "a1.jpg", (255, 0, 0))
    _make_jpeg(das / "TripB" / "b1.jpg", (0, 255, 0))
    _make_jpeg(das / "TripB" / "Sub" / "b2.jpg", (0, 200, 100))
    _make_jpeg(das / "TripC" / "c1.jpg", (0, 0, 255))
    _make_jpeg(das / "TripC" / "Nested" / "c2.jpg", (100, 0, 255))

    with TestClient(app) as client:
        sid = client.post(
            "/api/storages",
            json={"name": "AlbumDAS", "root_abs_path": str(das), "thumb_location": "local", "start_scan_now": False},
        ).json()["id"]
        now = utcnow_iso()
        with state.db.write() as conn:
            for mid, rel, dp, fn in [
                (1, "TripA/a1.jpg", "TripA", "a1.jpg"),
                (2, "TripB/b1.jpg", "TripB", "b1.jpg"),
                (3, "TripB/Sub/b2.jpg", "TripB/Sub", "b2.jpg"),
                (4, "TripC/c1.jpg", "TripC", "c1.jpg"),
                (5, "TripC/Nested/c2.jpg", "TripC/Nested", "c2.jpg"),
            ]:
                conn.execute(
                    """
                    INSERT INTO media_items (
                        id, storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                        file_size, mtime_ns, index_stage, is_missing, hidden, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, '.jpg', 'photo', 100, 1, 'geocoded', 0, 0, ?, ?)
                    """,
                    (mid, sid, rel, dp, fn, fn.removesuffix(".jpg"), now, now),
                )

        # 1. Create album linked to TripA
        r1 = client.post(
            "/api/albums/save-from-filter",
            json={
                "mode": "create",
                "name": "여행 모음",
                "auto_add": True,
                "recursive": True,
                "folders": [{"storage_id": sid, "dir_path": "TripA"}],
            },
        )
        assert r1.status_code == 200, r1.text
        aid = r1.json()["album_id"]
        assert r1.json()["total_in_album"] == 1
        assert r1.json()["total_rules"] == 1

        # 2. Append TripB (non-recursive first) -> strictly accumulates (TripA + TripB/b1)
        r2 = client.post(
            "/api/albums/save-from-filter",
            json={
                "mode": "append",
                "album_id": aid,
                "auto_add": True,
                "recursive": False,
                "folders": [{"storage_id": sid, "dir_path": "TripB"}],
            },
        )
        assert r2.status_code == 200, r2.text
        assert r2.json()["added_count"] == 1
        assert r2.json()["total_in_album"] == 2
        assert r2.json()["total_rules"] == 2

        # 3. Edit TripB rule to recursive=True via PATCH -> immediately pulls TripB/Sub/b2.jpg without losing TripA
        albums = client.get("/api/albums").json()["albums"]
        alb = next(a for a in albums if a["id"] == aid)
        assert len(alb["rules"]) == 2
        trip_b_rule = next(r for r in alb["rules"] if r["filter"].get("dir_path") == "TripB")
        r_edit = client.patch(
            f"/api/albums/{aid}/rules/{trip_b_rule['id']}",
            json={"recursive": True},
        )
        assert r_edit.status_code == 200, r_edit.text
        assert r_edit.json()["recursive"] is True
        assert r_edit.json()["added_count"] == 1
        assert r_edit.json()["total_in_album"] == 3

        # 4. Append TripC with auto_add=False & recursive=True (one-shot multi-folder append) -> accumulates C + Nested!
        r3 = client.post(
            "/api/albums/save-from-filter",
            json={
                "mode": "append",
                "album_id": aid,
                "auto_add": False,
                "recursive": True,
                "folders": [{"storage_id": sid, "dir_path": "TripC"}],
            },
        )
        assert r3.status_code == 200, r3.text
        assert r3.json()["added_count"] == 2
        assert r3.json()["total_in_album"] == 5

        # 5. Editing TripB rule to match TripA rule cleanly merges duplicates (no 500 IntegrityError)
        r_dup = client.patch(
            f"/api/albums/{aid}/rules/{trip_b_rule['id']}",
            json={"filter": {"storage_id": sid, "dir_path": "TripA"}, "recursive": True},
        )
        assert r_dup.status_code == 200, r_dup.text
        assert r_dup.json()["merged_duplicate"] is True
        assert r_dup.json()["total_rules"] == 1
        assert r_dup.json()["total_in_album"] == 5

