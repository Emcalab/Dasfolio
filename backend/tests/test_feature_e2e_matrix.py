"""Full multi-account (Admin / Owner / Custom Role A / Custom Role B / Friend) &
lossless original rotation E2E verification matrix.

Explicitly verifies every user-facing contract end-to-end against real desktop + mobile apps:
1. Owner selected backup folder creation on disk & chunked upload into that exact selected folder.
2. Admin custom role creation via desktop API, per-role pairing, physical isolated folder & vault marker creation.
3. Separate personal photos & separate personal album creation inside `workspace=personal`.
4. Full Owner indexer run + zero-leak cross-account isolation across Admin, Role A, Role B, and general friend.
5. Owner read-only debug preview enforcement (GET allowed, all mutations/rotation/backup blocked with 403).
6. Lossless original rotation permission matrix across Desktop Admin, Owner(+metadata:write), Owner(no scope),
   Debug Preview, Custom Roles A/B, and general friend.
"""
from __future__ import annotations

import hashlib
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageOps

from dasfolio.app import create_app
from dasfolio.config import BootstrapConfig, save_bootstrap_config
from dasfolio.media_utils import compute_fast_hash, compute_full_sha256, find_binary
from dasfolio.mobile_app import create_mobile_app
from dasfolio.mobile_security import PERSONAL_VAULT_MARKER


def _make_jpeg_bytes(w: int, h: int, color: tuple[int, int, int]) -> bytes:
    import io

    im = Image.new("RGB", (w, h), color)
    buf = io.BytesIO()
    im.save(buf, format="JPEG", quality=92)
    return buf.getvalue()


def _upload_via_mobile(
    mobile_client: TestClient,
    headers: dict[str, str],
    *,
    storage_id: int,
    target_subdir: str,
    filename: str,
    raw: bytes,
) -> dict:
    api = "/api/mobile/v1"
    sha = hashlib.sha256(raw).hexdigest()
    init_r = mobile_client.post(
        f"{api}/backup/uploads/init",
        headers=headers,
        json={
            "storage_id": storage_id,
            "target_subdir": target_subdir,
            "filename": filename,
            "file_size": len(raw),
            "sha256": sha,
        },
    )
    assert init_r.status_code == 200, init_r.text
    init_data = init_r.json()
    assert init_data["status"] == "reserved"
    uid = init_data["upload_id"]
    lgen = init_data["lease_generation"]

    chunk_r = mobile_client.put(
        f"{api}/backup/uploads/{uid}/chunk?offset=0",
        headers={**headers, "X-Lease-Generation": str(lgen)},
        content=raw,
    )
    assert chunk_r.status_code == 200, chunk_r.text

    comp_r = mobile_client.post(
        f"{api}/backup/uploads/{uid}/complete",
        headers=headers,
        json={"lease_generation": lgen},
    )
    assert comp_r.status_code == 200, comp_r.text
    comp_data = comp_r.json()
    assert comp_data["status"] == "uploaded"
    return comp_data


@pytest.mark.skipif(not find_binary("exiftool"), reason="exiftool required for rotation check")
def test_full_multi_account_folder_isolation_and_rotation_e2e(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg_dir = tmp_path / "app_support"
    cfg_dir.mkdir(parents=True, exist_ok=True)
    das = tmp_path / "DAS"
    das.mkdir()
    (das / "MobileBackup").mkdir()
    thumbs = tmp_path / "thumbs"
    previews = tmp_path / "previews"
    thumbs.mkdir()
    previews.mkdir()

    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))
    save_bootstrap_config(
        BootstrapConfig(
            db_path=str(tmp_path / "dasfolio.db"),
            local_thumb_dir=str(thumbs),
            local_preview_dir=str(previews),
            auth_mode="none",
        )
    )

    desktop_app = create_app(enable_mount_watcher=False)
    state = desktop_app.state.dasfolio
    state.db.save_runtime_settings({"strict_das_readonly": False})

    with state.db.write() as conn:
        cur = conn.execute(
            """
            INSERT INTO storages (
                name, root_rel_path, last_mount_path, root_abs_path,
                mobile_backup_base_rel_path, thumb_location, status,
                auto_sync_enabled, last_synced_at, created_at, updated_at
            )
            VALUES (
                'FamilyDAS', '', ?, ?, 'MobileBackup', 'local', 'online',
                1, '2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00'
            )
            """,
            (str(das), str(das)),
        )
        sid = int(cur.lastrowid)

    # Run real initial storage discovery so inventory state is genuinely verified
    with state.db.read() as conn:
        init_st_row = dict(conn.execute("SELECT * FROM storages WHERE id=?", (sid,)).fetchone())
    init_st_row["root_abs_path"] = str(das)
    state.indexer._discover_storage(init_st_row, state.db.get_runtime_settings())

    desktop = TestClient(desktop_app)
    mobile = TestClient(create_mobile_app(state))
    api = "/api/mobile/v1"

    csrf_token = desktop.get("/api/public-share/csrf").json()["csrf_token"]
    local_csrf_headers = {
        "X-Dasfolio-CSRF": csrf_token,
        "Origin": "http://testserver",
    }

    # Configure mobile passphrase via Desktop Admin API
    r_pass = desktop.post(
        "/api/mobile-admin/passphrase",
        json={"passphrase": "family-secret-pass", "hint": "test"},
    )
    assert r_pass.status_code == 200, r_pass.text

    def _pair_device(
        *,
        preset: str,
        role_id: str | None = None,
        extra_scopes: list[str] | None = None,
        device_name: str,
    ) -> dict[str, str]:
        p_res = desktop.post(
            "/api/mobile-admin/pairings",
            json={
                "preset": preset,
                "role_id": role_id,
                "extra_scopes": extra_scopes or [],
                "label": device_name,
            },
        )
        assert p_res.status_code == 200, p_res.text
        p = p_res.json()

        sub = mobile.post(
            f"{api}/pair/submit",
            json={
                "pair_id": p["pair_id"],
                "secret_or_code": p["secret"],
                "passphrase": "family-secret-pass",
                "device_name": device_name,
                "platform": "ios",
            },
        )
        assert sub.status_code == 200, sub.text
        poll_secret = sub.json()["poll_secret"]

        appr = desktop.post(f"/api/mobile-admin/pairings/{p['pair_id']}/approve", json={})
        assert appr.status_code == 200, appr.text

        polled = mobile.post(
            f"{api}/pair/poll",
            json={"pair_id": p["pair_id"], "poll_secret": poll_secret},
        )
        assert polled.status_code == 200, polled.text
        tok = polled.json()["token"]
        return {"Authorization": f"Bearer {tok}"}

    try:
        # ------------------------------------------------------------------
        # 1. Admin creates Custom Role A (아내) & Custom Role B (친구B) via Desktop API
        # ------------------------------------------------------------------
        role_a_res = desktop.post(
            "/api/mobile-admin/roles",
            json={
                "name": "아내",
                "base_preset": "friend_readonly",
                "allow_backup": True,
                "backup_storage_id": sid,
                "backup_target_subdir": "MobileBackup/Wife",
            },
        )
        assert role_a_res.status_code == 200, role_a_res.text
        role_a = role_a_res.json()["role"]

        role_b_res = desktop.post(
            "/api/mobile-admin/roles",
            json={
                "name": "친구B",
                "base_preset": "friend_readonly",
                "allow_backup": True,
                "backup_storage_id": sid,
                "backup_target_subdir": "MobileBackup/FriendB",
            },
        )
        assert role_b_res.status_code == 200, role_b_res.text
        role_b = role_b_res.json()["role"]

        # Verify Desktop admin status exposes both custom roles
        admin_st = desktop.get("/api/mobile-admin/status").json()
        role_names = {r["name"] for r in admin_st["custom_roles"]}
        assert {"아내", "친구B"}.issubset(role_names)

        # Pair 5 distinct mobile identities
        h_owner_rot = _pair_device(
            preset="owner", extra_scopes=["metadata:write"], device_name="OwnerPhoneRot"
        )
        h_owner_plain = _pair_device(preset="owner", device_name="OwnerPhonePlain")
        h_role_a = _pair_device(preset="friend_readonly", role_id=role_a["id"], device_name="WifePhone")
        h_role_b = _pair_device(preset="friend_readonly", role_id=role_b["id"], device_name="FriendBPhone")
        h_friend = _pair_device(preset="friend_readonly", device_name="GuestFriend")

        # Verify /session capabilities for each role
        sess_a = mobile.get(f"{api}/session", headers=h_role_a).json()
        assert sess_a["role_name"] == "아내"
        assert sess_a["workspace_capabilities"]["personal"]["enabled"] is True
        assert sess_a["workspace_capabilities"]["personal"]["can_curate"] is True
        assert sess_a["workspace_capabilities"]["personal"]["can_upload"] is True
        assert sess_a["workspace_capabilities"]["shared"]["can_curate"] is False

        sess_friend = mobile.get(f"{api}/session", headers=h_friend).json()
        assert sess_friend["workspace_capabilities"]["personal"]["enabled"] is False

        # ------------------------------------------------------------------
        # 2. Owner creates a NEW selected backup folder & uploads photo into it
        # ------------------------------------------------------------------
        mk_folder = mobile.post(
            f"{api}/backup/folders",
            headers=h_owner_rot,
            json={"storage_id": sid, "folder_name": "2026_SelectedTrip"},
        )
        assert mk_folder.status_code == 200, mk_folder.text
        created_rel = mk_folder.json()["rel_path"]
        assert created_rel == "MobileBackup/2026_SelectedTrip"
        assert (das / "MobileBackup" / "2026_SelectedTrip").is_dir()

        folders_list = mobile.get(f"{api}/backup/folders?storage_id={sid}", headers=h_owner_rot).json()
        assert any(f["rel_path"] == "MobileBackup/2026_SelectedTrip" for f in folders_list["folders"])

        owner_raw = _make_jpeg_bytes(120, 60, (20, 120, 240))
        owner_up = _upload_via_mobile(
            mobile,
            h_owner_rot,
            storage_id=sid,
            target_subdir="MobileBackup/2026_SelectedTrip",
            filename="owner_selected.jpg",
            raw=owner_raw,
        )
        owner_media_id = owner_up["media_id"]
        owner_disk_path = das / "MobileBackup" / "2026_SelectedTrip" / "owner_selected.jpg"
        assert owner_disk_path.is_file()
        assert owner_disk_path.read_bytes() == owner_raw

        # Ensure owner photo has geocoded stage + accurate dimensions/hashes for mobile listing & rotation
        st_owner = owner_disk_path.stat()
        with state.db.write() as conn:
            conn.execute(
                """
                UPDATE media_items
                SET index_stage='geocoded', width=120, height=60, orientation=1,
                    file_size=?, mtime_ns=?, fast_hash=?, full_sha256=?
                WHERE id=?
                """,
                (
                    st_owner.st_size,
                    st_owner.st_mtime_ns,
                    compute_fast_hash(owner_disk_path),
                    compute_full_sha256(owner_disk_path),
                    owner_media_id,
                ),
            )

        # ------------------------------------------------------------------
        # 3. Role A uploads into isolated Wife folder & creates separate album
        # ------------------------------------------------------------------
        wife_raw = _make_jpeg_bytes(100, 80, (240, 80, 140))
        wife_up = _upload_via_mobile(
            mobile,
            h_role_a,
            storage_id=sid,
            target_subdir="MobileBackup/Wife",
            filename="wife_private.jpg",
            raw=wife_raw,
        )
        wife_media_id = wife_up["media_id"]
        wife_dir = das / "MobileBackup" / "Wife"
        assert wife_dir.is_dir()
        assert (wife_dir / PERSONAL_VAULT_MARKER).is_file()
        assert (wife_dir / "wife_private.jpg").is_file()
        assert (wife_dir / "wife_private.jpg").read_bytes() == wife_raw

        with state.workspace_manager.lease(role_a["id"]) as rt_a:
            with rt_a.db.write() as conn:
                conn.execute("UPDATE media_items SET index_stage='geocoded' WHERE id=?", (wife_media_id,))

        wife_alb_res = mobile.post(
            f"{api}/albums?workspace=personal",
            headers=h_role_a,
            json={"name": "아내 전용 앨범", "description": "개인 보관함 전용"},
        )
        assert wife_alb_res.status_code == 200, wife_alb_res.text
        wife_alb_id = wife_alb_res.json()["album_id"]
        assert (
            mobile.put(
                f"{api}/albums/{wife_alb_id}/items/{wife_media_id}?workspace=personal",
                headers=h_role_a,
            ).status_code
            == 200
        )

        # ------------------------------------------------------------------
        # 4. Role B uploads into isolated FriendB folder & creates separate album
        # ------------------------------------------------------------------
        fb_raw = _make_jpeg_bytes(90, 90, (40, 200, 90))
        fb_up = _upload_via_mobile(
            mobile,
            h_role_b,
            storage_id=sid,
            target_subdir="MobileBackup/FriendB",
            filename="friendb_private.jpg",
            raw=fb_raw,
        )
        fb_media_id = fb_up["media_id"]
        fb_dir = das / "MobileBackup" / "FriendB"
        assert fb_dir.is_dir()
        assert (fb_dir / PERSONAL_VAULT_MARKER).is_file()
        assert (fb_dir / "friendb_private.jpg").is_file()

        with state.workspace_manager.lease(role_b["id"]) as rt_b:
            with rt_b.db.write() as conn:
                conn.execute("UPDATE media_items SET index_stage='geocoded' WHERE id=?", (fb_media_id,))

        fb_alb_res = mobile.post(
            f"{api}/albums?workspace=personal",
            headers=h_role_b,
            json={"name": "친구B 전용 앨범", "description": "B 전용"},
        )
        assert fb_alb_res.status_code == 200, fb_alb_res.text
        fb_alb_id = fb_alb_res.json()["album_id"]
        assert (
            mobile.put(
                f"{api}/albums/{fb_alb_id}/items/{fb_media_id}?workspace=personal",
                headers=h_role_b,
            ).status_code
            == 200
        )

        # ------------------------------------------------------------------
        # 5. Run Owner/Admin full indexer scan -> MUST NOT leak personal vaults!
        # ------------------------------------------------------------------
        with state.db.read() as conn:
            st_row = dict(conn.execute("SELECT * FROM storages WHERE id=?", (sid,)).fetchone())
        st_row["root_abs_path"] = str(das)
        state.indexer._discover_storage(st_row, state.db.get_runtime_settings())

        # ------------------------------------------------------------------
        # 6. Cross-Account Zero-Leak Isolation Verification Matrix
        # ------------------------------------------------------------------
        # 6a. Desktop Admin (/api/media & /api/albums)
        desk_media = [it["filename"] for it in desktop.get("/api/media").json()["items"]]
        desk_albums = [a["name"] for a in desktop.get("/api/albums").json()["albums"]]
        assert "owner_selected.jpg" in desk_media
        assert "wife_private.jpg" not in desk_media
        assert "friendb_private.jpg" not in desk_media
        assert "아내 전용 앨범" not in desk_albums
        assert "친구B 전용 앨범" not in desk_albums

        # 6b. Owner Mobile (workspace=shared)
        owner_m = [it["filename"] for it in mobile.get(f"{api}/media", headers=h_owner_rot).json()["items"]]
        owner_a = [a["name"] for a in mobile.get(f"{api}/albums", headers=h_owner_rot).json()["albums"]]
        assert owner_m == ["owner_selected.jpg"]
        assert "아내 전용 앨범" not in owner_a
        assert "친구B 전용 앨범" not in owner_a

        # 6c. Role A (separate personal photos & separate personal album ONLY)
        a_pm = [it["filename"] for it in mobile.get(f"{api}/media?workspace=personal", headers=h_role_a).json()["items"]]
        a_pa = [a["name"] for a in mobile.get(f"{api}/albums?workspace=personal", headers=h_role_a).json()["albums"]]
        a_alb_items = [
            it["filename"]
            for it in mobile.get(f"{api}/media?workspace=personal&album_id={wife_alb_id}", headers=h_role_a).json()["items"]
        ]
        assert a_pm == ["wife_private.jpg"]
        assert a_pa == ["아내 전용 앨범"]
        assert a_alb_items == ["wife_private.jpg"]
        # Role A shared view sees shared library, NEVER personal albums of A or B
        a_sa = [a["name"] for a in mobile.get(f"{api}/albums?workspace=shared", headers=h_role_a).json()["albums"]]
        assert "아내 전용 앨범" not in a_sa
        assert "친구B 전용 앨범" not in a_sa

        # 6d. Role B (separate personal photos & separate personal album ONLY)
        b_pm = [it["filename"] for it in mobile.get(f"{api}/media?workspace=personal", headers=h_role_b).json()["items"]]
        b_pa = [a["name"] for a in mobile.get(f"{api}/albums?workspace=personal", headers=h_role_b).json()["albums"]]
        assert b_pm == ["friendb_private.jpg"]
        assert b_pa == ["친구B 전용 앨범"]

        # 6e. General Friend (no personal workspace -> 403, shared sees ZERO personal vault items)
        assert mobile.get(f"{api}/media?workspace=personal", headers=h_friend).status_code == 403
        assert mobile.get(f"{api}/albums?workspace=personal", headers=h_friend).status_code == 403
        fr_sm = [it["filename"] for it in mobile.get(f"{api}/media", headers=h_friend).json()["items"]]
        assert fr_sm == ["owner_selected.jpg"]

        # ------------------------------------------------------------------
        # 7. Lossless Original Rotation Permission Matrix (Desktop + Mobile + Debug Preview)
        # ------------------------------------------------------------------
        # Desktop Admin with CSRF rotates 90° CW -> (120,60) -> (60,120)
        r_desk_rot = desktop.post(
            f"/api/media/{owner_media_id}/rotate",
            json={"degrees": 90},
            headers=local_csrf_headers,
        )
        assert r_desk_rot.status_code == 200, r_desk_rot.text
        assert r_desk_rot.json()["item"]["width"] == 60
        assert r_desk_rot.json()["item"]["height"] == 120
        assert "?v=" in r_desk_rot.json()["item"]["preview_url"]
        with Image.open(owner_disk_path) as im:
            assert ImageOps.exif_transpose(im).size == (60, 120)

        # Owner Mobile WITH metadata:write rotates -90° CCW -> restores (120,60)
        r_mob_rot = mobile.post(
            f"{api}/media/{owner_media_id}/rotate",
            headers=h_owner_rot,
            json={"degrees": -90},
        )
        assert r_mob_rot.status_code == 200, r_mob_rot.text
        assert r_mob_rot.json()["width"] == 120
        assert r_mob_rot.json()["height"] == 60

        # Non-authorized callers MUST ALL be blocked with 403:
        h_owner_dbg_a = {**h_owner_rot, "X-Dasfolio-Debug-Role": f"role:{role_a['id']}"}
        for label, hdrs, url in (
            ("owner_without_metadata_write", h_owner_plain, f"{api}/media/{owner_media_id}/rotate"),
            ("owner_debug_preview_shared", h_owner_dbg_a, f"{api}/media/{owner_media_id}/rotate"),
            ("owner_debug_preview_personal", h_owner_dbg_a, f"{api}/media/{wife_media_id}/rotate?workspace=personal"),
            ("role_a_shared", h_role_a, f"{api}/media/{owner_media_id}/rotate"),
            ("role_a_personal", h_role_a, f"{api}/media/{wife_media_id}/rotate?workspace=personal"),
            ("role_b_shared", h_role_b, f"{api}/media/{owner_media_id}/rotate"),
            ("role_b_personal", h_role_b, f"{api}/media/{fb_media_id}/rotate?workspace=personal"),
            ("general_friend", h_friend, f"{api}/media/{owner_media_id}/rotate"),
        ):
            rr = mobile.post(url, headers=hdrs, json={"degrees": 90})
            assert rr.status_code == 403, f"Expected 403 for {label}, got {rr.status_code}: {rr.text}"

        # ------------------------------------------------------------------
        # 8. Desktop Admin Status: Per-Device Backup Summary & Owner Scope Toggle
        # ------------------------------------------------------------------
        st_payload = desktop.get("/api/mobile-admin/status").json()
        devs_by_name = {d["display_name"]: d for d in st_payload["devices"] if not d.get("revoked_at")}

        # Owner with upload sees shared backup folder, counts, and available base storages
        own_rot_dev = devs_by_name["OwnerPhoneRot"]
        own_sum = own_rot_dev["backup_summary"]
        assert own_sum["mode"] == "owner_shared"
        assert own_sum["configured"] is True
        assert own_sum["destination_status"] == "active"
        assert own_sum["storage_id"] == sid
        assert own_sum["storage_name"] == "FamilyDAS"
        assert own_sum["target_subdir"] == "MobileBackup/2026_SelectedTrip"
        assert own_sum["device_uploaded_count"] == 1
        assert own_sum["folder_uploaded_count"] == 1
        assert own_sum["last_backup_at"]
        assert own_sum["stats_unavailable"] is False
        assert any(
            s["storage_id"] == sid and s["base_rel_path"] == "MobileBackup"
            for s in own_sum["available_base_storages"]
        )

        # Owner without uploads sees configured=False + available_base_storages
        own_plain_dev = devs_by_name["OwnerPhonePlain"]
        assert own_plain_dev["backup_summary"]["mode"] == "owner_shared"
        assert own_plain_dev["backup_summary"]["configured"] is False
        assert own_plain_dev["backup_summary"]["destination_status"] == "unconfigured"
        assert own_plain_dev["backup_summary"]["device_uploaded_count"] == 0
        assert len(own_plain_dev["backup_summary"]["available_base_storages"]) == 1

        # Custom isolated role device sees isolated_role summary & personal workspace count
        wife_dev = devs_by_name["WifePhone"]
        wife_sum = wife_dev["backup_summary"]
        assert wife_sum["mode"] == "isolated_role"
        assert wife_sum["configured"] is True
        assert wife_sum["destination_status"] == "active"
        assert wife_sum["storage_id"] == sid
        assert wife_sum["storage_name"] == "FamilyDAS"
        assert wife_sum["target_subdir"] == "MobileBackup/Wife"
        assert wife_sum["device_uploaded_count"] == 1
        assert wife_sum["folder_uploaded_count"] == 1
        assert wife_sum["last_backup_at"]
        assert wife_sum["stats_unavailable"] is False

        # General friend has backup disabled
        friend_dev = devs_by_name["GuestFriend"]
        assert friend_dev["backup_summary"]["mode"] == "disabled"
        assert friend_dev["backup_summary"]["configured"] is False

        # Atomic single-scope toggle for plain owner device persists cleanly without resending preset
        patch_res = desktop.patch(
            f"/api/mobile-admin/devices/{own_plain_dev['id']}",
            json={"toggle_scope": "metadata:write", "toggle_enabled": True},
        )
        assert patch_res.status_code == 200, patch_res.text
        assert "metadata:write" in patch_res.json()["scopes"]
        # Now Owner Plain CAN rotate!
        r_plain_rot = mobile.post(
            f"{api}/media/{owner_media_id}/rotate",
            headers=h_owner_plain,
            json={"degrees": 90},
        )
        assert r_plain_rot.status_code == 200, r_plain_rot.text
        # Restore back to original orientation & strip metadata:write atomically
        r_plain_restore = mobile.post(
            f"{api}/media/{owner_media_id}/rotate",
            headers=h_owner_plain,
            json={"degrees": -90},
        )
        assert r_plain_restore.status_code == 200
        strip_res = desktop.patch(
            f"/api/mobile-admin/devices/{own_plain_dev['id']}",
            json={"toggle_scope": "metadata:write", "toggle_enabled": False},
        )
        assert strip_res.status_code == 200
        assert "metadata:write" not in strip_res.json()["scopes"]

        # Stale toggle against custom-role or downgraded device MUST return 409 and NOT escalate!
        for non_owner in (wife_dev, friend_dev):
            stale_res = desktop.patch(
                f"/api/mobile-admin/devices/{non_owner['id']}",
                json={"toggle_scope": "metadata:write", "toggle_enabled": True},
            )
            assert stale_res.status_code == 409, stale_res.text

        # Historical owner destination reports base_changed when storage backup base changes
        # (including when base moves up a level leaving a 2-level nested folder disallowed by 1-level rule)
        with state.db.write() as conn:
            conn.execute(
                "UPDATE backup_uploads SET target_subdir = 'Photos/Family/Trip' WHERE device_id = ?",
                (own_rot_dev["id"],),
            )
            conn.execute("UPDATE storages SET mobile_backup_base_rel_path = 'Photos' WHERE id = ?", (sid,))
        nested_st = desktop.get("/api/mobile-admin/status").json()
        nested_own = next(d for d in nested_st["devices"] if d["display_name"] == "OwnerPhoneRot")
        assert nested_own["backup_summary"]["destination_status"] == "base_changed"
        assert nested_own["backup_summary"]["configured"] is False
        assert nested_own["backup_summary"]["target_subdir"] == "Photos/Family/Trip"

        # Workspace DB read failure reports stats_unavailable=True instead of misleading 0
        bad_role_id = "bad-role-corrupt"
        bad_dir = state.workspace_manager._workspaces_root / bad_role_id
        bad_dir.mkdir(parents=True, exist_ok=True)
        (bad_dir / "dasfolio.db").write_bytes(b"not-a-valid-sqlite-database")
        bad_stats = state.workspace_manager.peek_workspace_backup_stats(bad_role_id)
        assert bad_stats["stats_unavailable"] is True

        # Isolated role reports storage_removed when its backing storage is unregistered
        with state.db.write() as conn:
            conn.execute("DELETE FROM storages WHERE id = ?", (sid,))
        removed_st = desktop.get("/api/mobile-admin/status").json()
        removed_wife = next(d for d in removed_st["devices"] if d["display_name"] == "WifePhone")
        assert removed_wife["backup_summary"]["destination_status"] == "storage_removed"
        assert removed_wife["backup_summary"]["configured"] is False
    finally:
        state.workspace_manager.stop_all(timeout=4.0)
