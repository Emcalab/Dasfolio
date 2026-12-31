"""Phase 1–3 tests for Independent Personal Catalog per Custom Backup Role & 4-Layer Isolation."""

from __future__ import annotations

import json
import unicodedata
from pathlib import Path

import pytest

from dasfolio.audit import run_integrity_audit
from dasfolio.config import BootstrapConfig
from dasfolio.db import Database
from dasfolio.indexer import EventBroadcaster, ResumableIndexer
from dasfolio.media_utils import (
    FORCED_EXCLUDE_NAMES,
    PERSONAL_VAULT_MARKER,
    dir_has_personal_vault_marker,
    is_path_under_excluded_prefixes,
    normalize_rel_path_folded,
)
from dasfolio.mobile_security import (
    AuthError,
    MobileSecurityStore,
    write_personal_vault_marker,
)
from dasfolio.storage_coord import (
    StorageOperationCoordinator,
    StorageQuiescingError,
    canonical_volume_key,
)


def _create_tiny_jpeg(path: Path) -> None:
    from PIL import Image

    path.parent.mkdir(parents=True, exist_ok=True)
    img = Image.new("RGB", (32, 32), color=(40, 120, 200))
    img.save(path, format="JPEG")


# ---------------------------------------------------------------------------
# Phase 1: Custom Roles, Exclusion Registry, Marker, Indexer/Audit & Coord
# ---------------------------------------------------------------------------


def test_custom_role_crud_and_folder_conflict_rules(tmp_path: Path) -> None:
    store = MobileSecurityStore(tmp_path / "sec")
    store.set_personal_passphrase("secret-pass")

    vault_mom = tmp_path / "das" / "MobileBackup" / "엄마"
    role = store.create_custom_role(
        name="엄마",
        base_preset="friend_readonly",
        allow_backup=True,
        backup_storage_id=1,
        backup_volume_uuid="VOL-UUID-1",
        backup_target_subdir="MobileBackup/엄마",
        target_abs_path=vault_mom,
    )
    assert role["id"]
    assert role["name"] == "엄마"
    assert role["allow_backup"] is True
    assert role["backup_target_subdir"] == "MobileBackup/엄마"
    assert (vault_mom / PERSONAL_VAULT_MARKER).is_file()
    assert PERSONAL_VAULT_MARKER in FORCED_EXCLUDE_NAMES
    assert dir_has_personal_vault_marker(vault_mom) is True

    # Duplicate name (case-insensitive) rejected
    with pytest.raises(ValueError, match="이미 같은 이름"):
        store.create_custom_role(
            name="엄마",
            base_preset="friend_readonly",
            allow_backup=False,
        )

    # Owner base_preset rejected
    with pytest.raises(ValueError, match="기본 프리셋"):
        store.create_custom_role(
            name="관리자복제",
            base_preset="owner",
            allow_backup=False,
        )

    # Traversal rejected
    with pytest.raises(ValueError, match="상위 경로"):
        store.create_custom_role(
            name="위험경로",
            base_preset="friend_readonly",
            allow_backup=True,
            backup_storage_id=1,
            backup_target_subdir="MobileBackup/../secret",
        )

    # Overlap with NFD Hangul decomposition rejected
    nfd_mom = unicodedata.normalize("NFD", "MobileBackup/엄마/2026")
    with pytest.raises(ValueError, match="겹칩니다"):
        store.create_custom_role(
            name="엄마하위",
            base_preset="friend_readonly",
            allow_backup=True,
            backup_storage_id=1,
            backup_volume_uuid="VOL-UUID-1",
            backup_target_subdir=nfd_mom,
        )

    # Parent folder overlap rejected
    with pytest.raises(ValueError, match="겹칩니다"):
        store.create_custom_role(
            name="상위폴더",
            base_preset="friend_readonly",
            allow_backup=True,
            backup_storage_id=1,
            backup_volume_uuid="VOL-UUID-1",
            backup_target_subdir="MobileBackup",
        )

    # Existing owner media folder rejected
    with pytest.raises(ValueError, match="이미 소유자 사진"):
        store.create_custom_role(
            name="아빠",
            base_preset="friend_readonly",
            allow_backup=True,
            backup_storage_id=1,
            backup_volume_uuid="VOL-UUID-1",
            backup_target_subdir="FamilyPhotos",
            existing_owner_paths_check=lambda: True,
        )

    # Hijacking existing personal vault marker belonging to another role rejected
    with pytest.raises(ValueError, match="이미 다른 개인 권한"):
        write_personal_vault_marker(vault_mom, "different-role-uuid", "도용")

    # Update role name & preset
    updated = store.update_custom_role(role["id"], name="어머니", base_preset="friend_curate")
    assert updated["name"] == "어머니"
    assert updated["base_preset"] == "friend_curate"
    assert updated["id"] == role["id"]  # UUID is immutable

    # Excluded owner paths exist before and AFTER role deletion
    excl_before = store.get_excluded_owner_paths(storage_id=1, volume_uuid="VOL-UUID-1")
    assert normalize_rel_path_folded("MobileBackup/엄마") in excl_before

    deleted = store.delete_custom_role(role["id"])
    assert deleted["ok"] is True
    assert store.get_custom_role(role["id"]) is None

    excl_after = store.get_excluded_owner_paths(storage_id=1, volume_uuid="VOL-UUID-1")
    assert normalize_rel_path_folded("MobileBackup/엄마") in excl_after


def test_pairing_auth_role_binding_and_downgrade_on_delete(tmp_path: Path) -> None:
    store = MobileSecurityStore(tmp_path / "sec")
    store.set_personal_passphrase("family-pass")

    role = store.create_custom_role(
        name="동생",
        base_preset="friend_readonly",
        allow_backup=True,
        backup_storage_id=2,
        backup_volume_uuid="VOL-2",
        backup_target_subdir="MobileBackup/동생",
    )

    pair = store.create_pairing(role_id=role["id"], label="동생 아이폰")
    assert pair["role_id"] == role["id"]
    assert "upload:append" in pair["scopes"]

    sub = store.submit_pairing(
        pair_id=pair["pair_id"],
        secret_or_code=pair["secret"],
        passphrase="family-pass",
        device_name="iPhone 16",
        platform="ios",
    )
    store.approve_pairing(pair["pair_id"])
    claimed = store.poll_pairing(pair["pair_id"], sub["poll_secret"])
    token = claimed["token"]

    auth = store.authenticate_token(token)
    assert auth.role_id == role["id"]
    assert auth.role_name == "동생"
    assert auth.workspace_id == role["id"]
    assert auth.pinned_backup_storage_id == 2
    assert auth.pinned_backup_subdir == "MobileBackup/동생"
    assert auth.real_preset == "friend_readonly"
    assert auth.debug_impersonating is False
    assert "upload:append" in auth.scopes

    # Updating role to disable backup strips upload:append from bound device immediately
    upd = store.update_custom_role(role["id"], allow_backup=False)
    assert auth.device_id in upd["affected_device_ids"]
    auth2 = store.authenticate_token(token)
    assert "upload:append" not in auth2.scopes
    assert auth2.pinned_backup_storage_id is None

    # Deleting role downgrades bound device to friend_readonly + owner workspace (no backup)
    res = store.delete_custom_role(role["id"])
    assert auth.device_id in res["affected_device_ids"]
    auth3 = store.authenticate_token(token)
    assert auth3.role_id is None
    assert auth3.workspace_id == "owner"
    assert auth3.preset == "friend_readonly"
    assert "upload:append" not in auth3.scopes


def test_debug_role_override_owner_only(tmp_path: Path) -> None:
    store = MobileSecurityStore(tmp_path / "sec")
    store.set_personal_passphrase("owner-pass")

    role = store.create_custom_role(
        name="엄마",
        base_preset="friend_readonly",
        allow_backup=True,
        backup_storage_id=1,
        backup_volume_uuid="VOL-1",
        backup_target_subdir="MobileBackup/엄마",
    )

    def _mint(preset: str = "owner", role_id: str | None = None):
        p = store.create_pairing(preset=preset, role_id=role_id)
        s = store.submit_pairing(
            pair_id=p["pair_id"],
            secret_or_code=p["secret"],
            passphrase="owner-pass",
            device_name="Dev",
            platform="ios",
        )
        store.approve_pairing(p["pair_id"])
        c = store.poll_pairing(p["pair_id"], s["poll_secret"])
        return store.authenticate_token(c["token"])

    owner_dev = _mint(preset="owner")
    friend_dev = _mint(preset="friend_readonly")
    custom_dev = _mint(role_id=role["id"])

    # Owner can impersonate custom role (read-only flag set)
    dbg = store.apply_debug_role_override(owner_dev, f"role:{role['id']}")
    assert dbg.debug_impersonating is True
    assert dbg.real_preset == "owner"
    assert dbg.role_id == role["id"]
    assert dbg.role_name == "엄마"
    assert dbg.workspace_id == role["id"]
    assert dbg.pinned_backup_subdir == "MobileBackup/엄마"

    # Owner can impersonate built-in preset
    dbg_ro = store.apply_debug_role_override(owner_dev, "preset:friend_readonly")
    assert dbg_ro.debug_impersonating is True
    assert dbg_ro.preset == "friend_readonly"
    assert dbg_ro.workspace_id == "owner"
    assert "upload:append" not in dbg_ro.scopes

    # Nonexistent role raises 404 AuthError
    with pytest.raises(AuthError) as exc_info:
        store.apply_debug_role_override(owner_dev, "role:does-not-exist")
    assert exc_info.value.status_code == 404

    # Non-owner tokens ALWAYS ignore X-Dasfolio-Debug-Role
    assert store.apply_debug_role_override(friend_dev, f"role:{role['id']}") == friend_dev
    assert store.apply_debug_role_override(custom_dev, "preset:friend_curate") == custom_dev


def test_indexer_and_audit_fail_closed_personal_vault_isolation(tmp_path: Path) -> None:
    das_root = tmp_path / "DAS"
    owner_photo = das_root / "OwnerTrip" / "owner.jpg"
    vault_by_prefix = das_root / "MobileBackup" / "Mom" / "mom_prefix.jpg"
    vault_by_marker = das_root / "HiddenVault" / "Sub" / "mom_marker.jpg"
    _create_tiny_jpeg(owner_photo)
    _create_tiny_jpeg(vault_by_prefix)
    _create_tiny_jpeg(vault_by_marker)
    write_personal_vault_marker(das_root / "HiddenVault", "role-hidden", "Hidden")

    app_dir = tmp_path / "app"
    db = Database(app_dir / "dasfolio.db")
    with db.write() as conn:
        cur = conn.execute(
            """
            INSERT INTO storages (name, root_abs_path, last_mount_path, volume_uuid, status, created_at, updated_at)
            VALUES (?, ?, ?, NULL, 'online', '2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00')
            """,
            ("MyDAS", str(das_root), str(das_root)),
        )
        st_id = int(cur.lastrowid)
    bootstrap = BootstrapConfig(
        db_path=str(app_dir / "dasfolio.db"),
        local_thumb_dir=str(app_dir / "cache" / "thumbs"),
        local_preview_dir=str(app_dir / "cache" / "previews"),
    )
    broadcaster = EventBroadcaster()

    excluded_set = {normalize_rel_path_folded("MobileBackup/Mom")}

    # 1. Normal owner scan skips BOTH prefix-excluded AND marker-guarded folders
    indexer = ResumableIndexer(
        db,
        bootstrap,
        broadcaster,
        workspace_id="owner",
        excluded_paths_provider=lambda _st: excluded_set,
    )
    with db.read() as conn:
        st_row = dict(conn.execute("SELECT * FROM storages WHERE id = ?", (st_id,)).fetchone())
    st_row["root_abs_path"] = str(das_root)

    ok = indexer._discover_storage(st_row, db.get_runtime_settings())
    assert ok is True
    with db.read() as conn:
        rels = [r["rel_path"] for r in conn.execute("SELECT rel_path FROM media_items").fetchall()]
    assert rels == ["OwnerTrip/owner.jpg"]

    # 2. Integrity audit skips BOTH prefix-excluded AND marker-guarded folders (0 untracked)
    audit_res = run_integrity_audit(
        db,
        bootstrap,
        storage_id=st_id,
        excluded_paths_provider=lambda _st: excluded_set,
    )
    assert audit_res["summary"]["unindexed_on_disk"] == 0
    assert audit_res["summary"]["missing_orphans"] == 0

    # 3. Fail-Closed: if excluded_paths_provider fails, indexer aborts (returns False) & audit raises
    def _broken_provider(_st):
        raise RuntimeError("mobile-security.db locked")

    indexer_broken = ResumableIndexer(
        db,
        bootstrap,
        broadcaster,
        workspace_id="owner",
        excluded_paths_provider=_broken_provider,
    )
    assert indexer_broken._discover_storage(st_row, db.get_runtime_settings()) is False
    with db.read() as conn:
        rels_after = [r["rel_path"] for r in conn.execute("SELECT rel_path FROM media_items").fetchall()]
    assert rels_after == ["OwnerTrip/owner.jpg"]

    audit_broken = run_integrity_audit(db, bootstrap, storage_id=st_id, excluded_paths_provider=_broken_provider)
    assert audit_broken["summary"]["unindexed_on_disk"] == 0

    # 4. Personal workspace indexer NEVER runs shared DAS backup
    personal_indexer = ResumableIndexer(db, bootstrap, broadcaster, workspace_id="role-mom")
    assert personal_indexer.run_das_backup_for_storage(st_row) is None


def test_storage_coord_cross_workspace_and_volume_quiesce(tmp_path: Path) -> None:
    coord = StorageOperationCoordinator()

    # Different workspaces with storage_id=1 on DIFFERENT volumes do not collide
    with coord.track_operation(1, kind="upload", volume_uuid="VOL-A", workspace_id="owner"):
        with coord.track_operation(1, kind="upload", volume_uuid="VOL-B", workspace_id="role-mom"):
            assert coord.active_count(storage_id=1, workspace_id="owner") == 1
            assert coord.active_count(storage_id=1, workspace_id="role-mom") == 1

            # Quiescing storage_id=1 on workspace "owner" (without volume_uuid) must NOT quiesce role-mom
            drained = coord.quiesce_and_wait(storage_id=1, timeout=0.1, workspace_id="owner")
            assert drained is False  # active op on owner is still inside context
            assert coord.is_quiescing(storage_id=1, workspace_id="owner") is True
            assert coord.is_quiescing(storage_id=1, workspace_id="role-mom") is False
            coord.resume(storage_id=1, workspace_id="owner")

    # Shared physical volume_uuid quiesces ALL workspaces on that disk
    with coord.track_operation(1, kind="upload", volume_uuid="VOL-SHARED", workspace_id="owner") as ev_owner:
        with coord.track_operation(1, kind="upload", volume_uuid="VOL-SHARED", workspace_id="role-mom") as ev_mom:
            coord.quiesce_and_wait(volume_uuid="VOL-SHARED", timeout=0.1)
            assert ev_owner.is_set() is True
            assert ev_mom.is_set() is True
            assert coord.is_quiescing(storage_id=1, volume_uuid="VOL-SHARED", workspace_id="owner") is True
            assert coord.is_quiescing(storage_id=1, volume_uuid="VOL-SHARED", workspace_id="role-mom") is True
            with pytest.raises(StorageQuiescingError):
                with coord.track_operation(1, kind="preview", volume_uuid="VOL-SHARED", workspace_id="role-mom"):
                    pass
    coord.resume(volume_uuid="VOL-SHARED")

    # Preview locks hash independently by (workspace_id, media_id)
    assert coord.get_preview_lock(42, workspace_id="owner") is coord.get_preview_lock(42, workspace_id="owner")
    # Different workspaces should not deterministically collide on the same stripe across many IDs
    diffs = sum(
        1
        for mid in range(1, 20)
        if coord.get_preview_lock(mid, workspace_id="owner")
        is not coord.get_preview_lock(mid, workspace_id="role-mom")
    )
    assert diffs > 10

    # canonical_volume_key falls back to dev:<st_dev> when volume_uuid is missing
    key = canonical_volume_key(None, tmp_path)
    assert key is not None and key.startswith("dev:")
    assert canonical_volume_key("VOL-123", tmp_path) == "VOL-123"


# ---------------------------------------------------------------------------
# Phase 2: WorkspaceManager, root_target_mode Backup, folder_geo & Lifecycle
# ---------------------------------------------------------------------------


def test_workspace_manager_lifecycle_and_root_target_mode_upload(tmp_path: Path) -> None:
    import hashlib
    from fastapi import HTTPException
    from dasfolio.workspace_runtime import WorkspaceManager

    das_root = tmp_path / "DAS"
    das_root.mkdir(parents=True, exist_ok=True)
    app_dir = tmp_path / "app"
    owner_db = Database(app_dir / "dasfolio.db")
    with owner_db.write() as conn:
        cur = conn.execute(
            """
            INSERT INTO storages (name, root_abs_path, last_mount_path, volume_uuid, status, created_at, updated_at)
            VALUES ('OwnerDAS', ?, ?, NULL, 'online', '2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00')
            """,
            (str(das_root), str(das_root)),
        )
        owner_sid = int(cur.lastrowid)

    sec = MobileSecurityStore(app_dir / "sec")
    role = sec.create_custom_role(
        name="엄마",
        base_preset="friend_readonly",
        allow_backup=True,
        backup_storage_id=owner_sid,
        backup_target_subdir="MobileBackup/엄마",
    )
    coord = StorageOperationCoordinator()
    wm = WorkspaceManager(
        owner_db_getter=lambda: owner_db,
        mobile_security=sec,
        storage_coord=coord,
        shared_ai_worker=None,
        support_dir=app_dir,
    )

    try:
        with wm.lease(role["id"]) as rt:
            assert rt.workspace_id == role["id"]
            assert rt.active_leases == 1
            # Local-only cache inside workspaces/<role_id>/cache
            assert str(app_dir / "workspaces" / role["id"] / "cache" / "thumbs") == str(rt.bootstrap.local_thumb_dir)
            assert str(app_dir / "workspaces" / role["id"] / "cache" / "previews") == str(rt.bootstrap.local_preview_dir)
            rt_settings = rt.db.get_runtime_settings()
            assert rt_settings.default_thumb_location == "local"
            assert rt_settings.default_preview_location == "local"
            assert rt_settings.auto_backup_to_das is False

            # Personal vault marker written on disk
            vault_dir = das_root / "MobileBackup" / "엄마"
            assert (vault_dir / PERSONAL_VAULT_MARKER).is_file()

            # Personal DB storage row id=1 has neutral name & root_abs_path == vault_dir
            with rt.db.read() as conn:
                st1 = dict(conn.execute("SELECT * FROM storages WHERE id = 1").fetchone())
            assert st1["name"] == "Personal Backup"
            assert Path(st1["root_abs_path"]).resolve() == vault_dir.resolve()

            # root_target_mode blocks list_backup_folders & create_backup_folder with 403
            with pytest.raises(HTTPException) as exc1:
                rt.mobile_backup.list_backup_folders(storage_id=1)
            assert exc1.value.status_code == 403
            with pytest.raises(HTTPException) as exc2:
                rt.mobile_backup.create_backup_folder(storage_id=1, folder_name="Sub", device_id="dev1")
            assert exc2.value.status_code == 403

            # Full upload in root_target_mode publishes directly into vault_dir with rel_path == "mom_pic.jpg"
            src_img = tmp_path / "src_mom.jpg"
            _create_tiny_jpeg(src_img)
            raw_bytes = src_img.read_bytes()
            sha = hashlib.sha256(raw_bytes).hexdigest()

            init_res = rt.mobile_backup.init_upload(
                device_id="dev-mom",
                principal_id=role["id"],
                catalog_epoch=1,
                storage_id=1,
                target_subdir="ignored-by-root-mode",
                filename="mom_pic.jpg",
                file_size=len(raw_bytes),
                sha256=sha,
            )
            assert init_res["status"] == "reserved"
            uid = init_res["upload_id"]
            lgen = init_res["lease_generation"]

            put_res = rt.mobile_backup.put_chunk(
                upload_id=uid,
                device_id="dev-mom",
                catalog_epoch=1,
                offset=0,
                lease_generation=lgen,
                data=raw_bytes,
                recheck_auth=lambda: None,
            )
            assert put_res["accepted_offset"] == len(raw_bytes)

            comp_res = rt.mobile_backup.complete_upload(
                upload_id=uid,
                device_id="dev-mom",
                catalog_epoch=1,
                lease_generation=lgen,
                recheck_auth=lambda: None,
            )
            assert comp_res["status"] == "uploaded"
            assert comp_res["rel_path"] == "mom_pic.jpg"
            assert (vault_dir / "mom_pic.jpg").is_file()

            # Owner DB has ZERO rows from personal upload!
            with owner_db.read() as conn:
                owner_cnt = conn.execute("SELECT COUNT(*) FROM media_items").fetchone()[0]
            assert owner_cnt == 0

            # Duplicate upload in personal workspace is detected as verified_existing
            dup_res = rt.mobile_backup.init_upload(
                device_id="dev-mom",
                principal_id=role["id"],
                catalog_epoch=1,
                storage_id=1,
                target_subdir="",
                filename="mom_pic_copy.jpg",
                file_size=len(raw_bytes),
                sha256=sha,
            )
            assert dup_res["status"] == "verified_existing"

        # stop_all rejects new requests with 503; resume_all re-enables
        wm.stop_all(timeout=4.0)
        with pytest.raises(HTTPException) as exc503:
            wm.get_workspace(role["id"])
        assert exc503.value.status_code == 503

        wm.resume_all()
        rt_after = wm.get_workspace(role["id"])
        assert rt_after.workspace_id == role["id"]
    finally:
        wm.stop_all(timeout=4.0)


def test_folder_geo_respects_match_storage_name_false(tmp_path: Path) -> None:
    from dasfolio.folder_geo import run_folder_location_inference

    db = Database(tmp_path / "geo.db")
    with db.write() as conn:
        cur = conn.execute(
            """
            INSERT INTO storages (name, root_abs_path, last_mount_path, status, created_at, updated_at)
            VALUES ('파리', ?, ?, 'online', '2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00')
            """,
            (str(tmp_path), str(tmp_path)),
        )
        sid = int(cur.lastrowid)
        conn.execute(
            """
            INSERT INTO media_items (
                storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                file_size, mtime_ns, index_stage, created_at, updated_at
            ) VALUES (?, 'photo.jpg', '', 'photo.jpg', 'photo', '.jpg', 'photo', 100, 1, 'geocoded', '2026-01-01', '2026-01-01')
            """,
            (sid,),
        )

    res_disabled = run_folder_location_inference(db, storage_id=sid, match_storage_name=False)
    assert res_disabled["by_folder_name"] == 0

    res_enabled = run_folder_location_inference(db, storage_id=sid, match_storage_name=True)
    assert res_enabled["by_folder_name"] == 1


# ---------------------------------------------------------------------------
# Phase 3: Full Mobile Gateway Workspace Routing & Differential Isolation E2E
# ---------------------------------------------------------------------------


def test_mobile_gateway_differential_isolation_and_debug_preview_e2e(tmp_path: Path) -> None:
    import hashlib
    from types import SimpleNamespace
    from fastapi.testclient import TestClient
    from dasfolio.ai_worker import ResumableAIWorker
    from dasfolio.mobile_app import create_mobile_app
    from dasfolio.mobile_backup import MobileBackupService
    from dasfolio.workspace_runtime import WorkspaceManager

    das_root = tmp_path / "DAS"
    owner_photo = das_root / "OwnerTrips" / "owner_pic.jpg"
    _create_tiny_jpeg(owner_photo)

    app_dir = tmp_path / "app"
    owner_db = Database(app_dir / "dasfolio.db")
    with owner_db.write() as conn:
        cur = conn.execute(
            """
            INSERT INTO storages (name, root_abs_path, last_mount_path, volume_uuid, status, mobile_backup_base_rel_path, created_at, updated_at)
            VALUES ('MainDAS', ?, ?, NULL, 'online', 'MobileBackup', '2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00')
            """,
            (str(das_root), str(das_root)),
        )
        owner_sid = int(cur.lastrowid)
        conn.execute(
            """
            INSERT INTO media_items (
                storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                file_size, mtime_ns, index_stage, created_at, updated_at
            ) VALUES (?, 'OwnerTrips/owner_pic.jpg', 'OwnerTrips', 'owner_pic.jpg', 'owner_pic', '.jpg', 'photo', 512, 100, 'geocoded', '2026-01-01', '2026-01-01')
            """,
            (owner_sid,),
        )
        conn.execute(
            "INSERT INTO albums (name, description, created_at, updated_at) VALUES ('소유자 앨범', '', '2026-01-01', '2026-01-01')"
        )

    bootstrap = BootstrapConfig(
        db_path=str(app_dir / "dasfolio.db"),
        local_thumb_dir=str(app_dir / "thumbs"),
        local_preview_dir=str(app_dir / "previews"),
    )
    Path(bootstrap.local_thumb_dir).mkdir(parents=True, exist_ok=True)
    Path(bootstrap.local_preview_dir).mkdir(parents=True, exist_ok=True)

    sec = MobileSecurityStore(app_dir / "sec")
    sec.set_personal_passphrase("e2e-pass")
    coord = StorageOperationCoordinator()
    broadcaster = EventBroadcaster()
    indexer = ResumableIndexer(
        owner_db,
        bootstrap,
        broadcaster,
        workspace_id="owner",
        excluded_paths_provider=lambda st: set(sec.get_excluded_owner_paths(storage_id=st.get("id"))),
    )
    ai_worker = ResumableAIWorker(owner_db, bootstrap, broadcaster)
    mobile_backup = MobileBackupService(owner_db, coord, indexer, broadcaster)
    wm = WorkspaceManager(
        owner_db_getter=lambda: owner_db,
        mobile_security=sec,
        storage_coord=coord,
        shared_ai_worker=ai_worker,
        support_dir=app_dir,
    )

    from dasfolio.workspace_runtime import WorkspaceFaceAdmission

    state = SimpleNamespace(
        db=owner_db,
        bootstrap=bootstrap,
        broadcaster=broadcaster,
        indexer=indexer,
        ai_worker=ai_worker,
        storage_coord=coord,
        mobile_security=sec,
        mobile_backup=mobile_backup,
        workspace_manager=wm,
        face_admission=WorkspaceFaceAdmission(),
    )

    role_mom = sec.create_custom_role(
        name="엄마",
        base_preset="friend_readonly",
        allow_backup=True,
        backup_storage_id=owner_sid,
        backup_target_subdir="MobileBackup/엄마",
    )
    role_dad = sec.create_custom_role(
        name="아빠",
        base_preset="friend_readonly",
        allow_backup=True,
        backup_storage_id=owner_sid,
        backup_target_subdir="MobileBackup/아빠",
    )

    def _mint_token(preset: str = "owner", role_id: str | None = None) -> str:
        p = sec.create_pairing(preset=preset, role_id=role_id)
        s = sec.submit_pairing(
            pair_id=p["pair_id"],
            secret_or_code=p["secret"],
            passphrase="e2e-pass",
            device_name="Phone",
            platform="ios",
        )
        sec.approve_pairing(p["pair_id"])
        return sec.poll_pairing(p["pair_id"], s["poll_secret"])["token"]

    tok_owner = _mint_token(preset="owner")
    tok_mom = _mint_token(role_id=role_mom["id"])
    tok_dad = _mint_token(role_id=role_dad["id"])

    h_owner = {"Authorization": f"Bearer {tok_owner}"}
    h_mom = {"Authorization": f"Bearer {tok_mom}"}
    h_dad = {"Authorization": f"Bearer {tok_dad}"}

    client = TestClient(create_mobile_app(state))
    API = "/api/mobile/v1"

    try:
        # 1. Pre-snapshots for Owner and Dad
        snap_owner_media = client.get(f"{API}/media", headers=h_owner).json()
        snap_owner_albums = client.get(f"{API}/albums", headers=h_owner).json()
        snap_dad_personal_media = client.get(f"{API}/media?workspace=personal", headers=h_dad).json()
        snap_dad_personal_albums = client.get(f"{API}/albums?workspace=personal", headers=h_dad).json()

        assert snap_owner_media["total"] == 1
        assert snap_dad_personal_media["total"] == 0

        # 2. Mom uploads a photo via HTTP backup endpoints (forced into personal workspace)
        mom_src = tmp_path / "mom_upload.jpg"
        _create_tiny_jpeg(mom_src)
        raw = mom_src.read_bytes()
        sha = hashlib.sha256(raw).hexdigest()

        # Backup Oracle Guard: Mom trying workspace=shared on /backup/check gets 403
        assert client.post(
            f"{API}/backup/check?workspace=shared",
            headers=h_mom,
            json={"mode": "backup", "items": [{"client_id": "1", "file_size": len(raw), "sha256": sha}]},
        ).status_code == 403

        # Backup Folder Guard: Mom cannot browse or create folders
        assert client.get(f"{API}/backup/folders?storage_id={owner_sid}", headers=h_mom).status_code == 403
        assert client.post(
            f"{API}/backup/folders",
            headers=h_mom,
            json={"storage_id": owner_sid, "folder_name": "Escape"},
        ).status_code == 403

        # Wrong storage_id rejected with 403 PINNED_TARGET_MISMATCH
        bad_init = client.post(
            f"{API}/backup/uploads/init",
            headers=h_mom,
            json={
                "storage_id": 999,
                "target_subdir": "MobileBackup/엄마",
                "filename": "mom_trip.jpg",
                "file_size": len(raw),
                "sha256": sha,
            },
        )
        assert bad_init.status_code == 403
        assert bad_init.json()["code"] == "PINNED_TARGET_MISMATCH"

        # Valid Mom backup upload (using owner_sid mapped to personal storage_id=1)
        init_r = client.post(
            f"{API}/backup/uploads/init",
            headers=h_mom,
            json={
                "storage_id": owner_sid,
                "target_subdir": "MobileBackup/엄마",
                "filename": "mom_trip.jpg",
                "file_size": len(raw),
                "sha256": sha,
            },
        )
        assert init_r.status_code == 200
        init_data = init_r.json()
        assert init_data["status"] == "reserved"
        uid = init_data["upload_id"]
        lgen = init_data["lease_generation"]

        chunk_r = client.put(
            f"{API}/backup/uploads/{uid}/chunk?offset=0",
            headers={**h_mom, "X-Lease-Generation": str(lgen)},
            content=raw,
        )
        assert chunk_r.status_code == 200

        comp_r = client.post(
            f"{API}/backup/uploads/{uid}/complete",
            headers=h_mom,
            json={"lease_generation": lgen},
        )
        assert comp_r.status_code == 200
        comp_data = comp_r.json()
        assert comp_data["status"] == "uploaded"
        mom_media_id = comp_data["media_id"]

        # Mark Mom's uploaded photo as geocoded in her personal DB so it's visible in mobile listing
        with wm.lease(role_mom["id"]) as mom_rt:
            with mom_rt.db.write() as conn:
                conn.execute("UPDATE media_items SET index_stage = 'geocoded' WHERE id = ?", (mom_media_id,))

        # 3. Mom creates a personal album in workspace=personal (allowed even though base_preset=friend_readonly!)
        alb_personal = client.post(
            f"{API}/albums?workspace=personal",
            headers=h_mom,
            json={"name": "엄마의 여행 앨범", "description": "개인 앨범"},
        )
        assert alb_personal.status_code == 200
        mom_album_id = alb_personal.json()["album_id"]
        assert client.put(
            f"{API}/albums/{mom_album_id}/items/{mom_media_id}?workspace=personal",
            headers=h_mom,
        ).status_code == 200

        # Mom CANNOT create an album in workspace=shared (friend_readonly enforced!)
        assert client.post(
            f"{API}/albums?workspace=shared",
            headers=h_mom,
            json={"name": "공유 침투 시도", "description": ""},
        ).status_code == 403

        # 4. Verify Mom's personal catalog sees her photo & album
        mom_p_media = client.get(f"{API}/media?workspace=personal", headers=h_mom).json()
        assert mom_p_media["total"] == 1
        assert mom_p_media["items"][0]["filename"] == "mom_trip.jpg"

        mom_p_albums = client.get(f"{API}/albums?workspace=personal", headers=h_mom).json()
        assert any(a["name"] == "엄마의 여행 앨범" for a in mom_p_albums["albums"])

        # 5. DIFFERENTIAL ISOLATION ASSERTION: Owner & Dad catalogs are 100% UNCHANGED!
        assert client.get(f"{API}/media", headers=h_owner).json() == snap_owner_media
        assert client.get(f"{API}/albums", headers=h_owner).json() == snap_owner_albums
        assert client.get(f"{API}/media?workspace=personal", headers=h_dad).json() == snap_dad_personal_media
        assert client.get(f"{API}/albums?workspace=personal", headers=h_dad).json() == snap_dad_personal_albums

        # 6. Owner Debug Role Preview (Read-Only):
        # Owner can list debug roles
        dbg_roles_r = client.get(f"{API}/debug/roles", headers=h_owner)
        assert dbg_roles_r.status_code == 200
        assert any(r["role_id"] == role_mom["id"] for r in dbg_roles_r.json()["roles"])
        # Non-owner cannot list debug roles
        assert client.get(f"{API}/debug/roles", headers=h_mom).status_code == 403

        # Owner previews Mom via X-Dasfolio-Debug-Role
        h_owner_dbg = {**h_owner, "X-Dasfolio-Debug-Role": f"role:{role_mom['id']}"}
        sess_dbg = client.get(f"{API}/session", headers=h_owner_dbg).json()
        assert sess_dbg["debug_impersonating"] is True
        assert sess_dbg["real_preset"] == "owner"
        assert sess_dbg["role_name"] == "엄마"
        assert sess_dbg["workspace_capabilities"]["personal"]["can_curate"] is False
        assert sess_dbg["workspace_capabilities"]["personal"]["can_upload"] is False

        # Owner debug preview CAN read Mom's personal catalog
        dbg_media = client.get(f"{API}/media?workspace=personal", headers=h_owner_dbg).json()
        assert dbg_media["total"] == 1
        assert dbg_media["items"][0]["filename"] == "mom_trip.jpg"

        # Owner debug preview CANNOT mutate OR call /backup/presence/changes (403 DEBUG_PREVIEW_READONLY)
        for method, url, payload in (
            ("POST", f"{API}/albums?workspace=personal", {"name": "Blocked", "description": ""}),
            ("PATCH", f"{API}/media/{mom_media_id}?workspace=personal", {"favorite": True}),
            ("GET", f"{API}/backup/presence/changes", None),
        ):
            r = client.request(method, url, headers=h_owner_dbg, json=payload)
            assert r.status_code == 403, f"Expected 403 for {method} {url}, got {r.status_code}"
            assert r.json()["code"] == "DEBUG_PREVIEW_READONLY"

        # Mom sending X-Dasfolio-Debug-Role for Dad is IGNORED (sees Mom, never Dad!)
        h_mom_spoof = {**h_mom, "X-Dasfolio-Debug-Role": f"role:{role_dad['id']}"}
        spoof_media = client.get(f"{API}/media?workspace=personal", headers=h_mom_spoof).json()
        assert spoof_media["total"] == 1
        assert spoof_media["items"][0]["filename"] == "mom_trip.jpg"
    finally:
        wm.stop_all(timeout=4.0)


def test_codex_p1_ancestor_vault_marker_and_offline_invalidation(tmp_path: Path) -> None:
    from fastapi import HTTPException
    from dasfolio.workspace_runtime import WorkspaceManager

    das_root = tmp_path / "DAS"
    vault = das_root / "MobileBackup" / "Mom"
    nested = vault / "Sub2026"
    _create_tiny_jpeg(nested / "private.jpg")
    write_personal_vault_marker(vault, "role-mom-original", "Mom")

    # 1. Owner storage registered directly at a descendant of a personal vault is blocked Fail-Closed!
    app_dir = tmp_path / "app"
    owner_db = Database(app_dir / "dasfolio.db")
    with owner_db.write() as conn:
        cur = conn.execute(
            """
            INSERT INTO storages (name, root_abs_path, last_mount_path, volume_uuid, status, created_at, updated_at)
            VALUES ('NestedAttempt', ?, ?, NULL, 'online', '2026-01-01', '2026-01-01')
            """,
            (str(nested), str(das_root)),
        )
        nested_sid = int(cur.lastrowid)
        cur2 = conn.execute(
            """
            INSERT INTO storages (name, root_abs_path, last_mount_path, volume_uuid, status, created_at, updated_at)
            VALUES ('MainDAS', ?, ?, NULL, 'online', '2026-01-01', '2026-01-01')
            """,
            (str(das_root), str(das_root)),
        )
        main_sid = int(cur2.lastrowid)

    bootstrap = BootstrapConfig(db_path=str(app_dir / "dasfolio.db"), local_thumb_dir=str(app_dir / "t"), local_preview_dir=str(app_dir / "p"))
    indexer = ResumableIndexer(owner_db, bootstrap, EventBroadcaster(), workspace_id="owner")
    with owner_db.read() as conn:
        nested_st = dict(conn.execute("SELECT * FROM storages WHERE id = ?", (nested_sid,)).fetchone())
    assert indexer._discover_storage(nested_st, owner_db.get_runtime_settings()) is False
    audit_res = run_integrity_audit(owner_db, bootstrap, storage_id=nested_sid)
    assert audit_res["summary"]["unindexed_on_disk"] == 0

    # 2. Marker hijack: another role pointing at Mom's folder fails with 409 & stays offline!
    sec = MobileSecurityStore(app_dir / "sec")
    hijack_role = sec.create_custom_role(
        name="OtherRole",
        base_preset="friend_readonly",
        allow_backup=True,
        backup_storage_id=main_sid,
        backup_target_subdir="MobileBackup/Mom",  # No target_abs_path passed (simulating offline assignment)
    )
    wm = WorkspaceManager(
        owner_db_getter=lambda: owner_db,
        mobile_security=sec,
        storage_coord=StorageOperationCoordinator(),
        shared_ai_worker=None,
        support_dir=app_dir,
    )
    try:
        with pytest.raises(HTTPException) as exc_hijack:
            wm.get_workspace(hijack_role["id"])
        assert exc_hijack.value.status_code == 409

        # 3. Disabling allow_backup marks personal storage id=1 offline!
        good_role = sec.create_custom_role(
            name="ValidRole",
            base_preset="friend_readonly",
            allow_backup=True,
            backup_storage_id=main_sid,
            backup_target_subdir="MobileBackup/ValidRole",
        )
        rt = wm.get_workspace(good_role["id"])
        with rt.db.read() as conn:
            assert conn.execute("SELECT status FROM storages WHERE id = 1").fetchone()["status"] == "online"

        sec.update_custom_role(good_role["id"], allow_backup=False)
        rt.sync_personal_storage(owner_db, sec.get_custom_role(good_role["id"]))
        with rt.db.read() as conn:
            assert conn.execute("SELECT status FROM storages WHERE id = 1").fetchone()["status"] == "offline"
    finally:
        wm.stop_all(timeout=4.0)
