"""Comprehensive Phase 1 tests for per-device mobile automatic photo backup."""

from __future__ import annotations

import hashlib
import io
import os
import secrets
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from dasfolio.app import FaceAdmission, create_app
from dasfolio.config import BootstrapConfig
from dasfolio.db import Database, utcnow_iso
from dasfolio.media_utils import matches_exclude
from dasfolio.mobile_app import create_mobile_app
from dasfolio.mobile_backup import MobileBackupService, update_storage_inventory_state
from dasfolio.mobile_security import MobileSecurityStore
from dasfolio.storage_coord import StorageOperationCoordinator
from dasfolio.volumes import VolumePublishCapabilities

API = "/api/mobile/v1"


def _make_jpeg_bytes(color: tuple[int, int, int], size: tuple[int, int] = (32, 24)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="JPEG", quality=92)
    return buf.getvalue()


def _make_ftyp_bytes(brand: bytes = b"heic", payload: bytes = b"payload") -> bytes:
    return b"\x00\x00\x00\x18ftyp" + brand + b"\x00\x00\x00\x00" + brand + payload


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


@pytest.fixture
def backup_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "cfg"))
    root1 = tmp_path / "das1"
    root2 = tmp_path / "das2"
    root1.mkdir()
    root2.mkdir()

    existing_bytes = _make_jpeg_bytes((200, 30, 40))
    (root1 / "Existing").mkdir()
    (root1 / "Existing" / "OLD_NAME.jpg").write_bytes(existing_bytes)

    unhashed_bytes = _make_jpeg_bytes((30, 200, 40))
    (root1 / "Existing" / "UNHASHED.jpg").write_bytes(unhashed_bytes)

    db = Database(tmp_path / "catalog.db")
    now = utcnow_iso()
    st_existing = (root1 / "Existing" / "OLD_NAME.jpg").stat()
    st_unhashed = (root1 / "Existing" / "UNHASHED.jpg").stat()

    with db.write() as conn:
        conn.execute(
            """
            INSERT INTO storages (name, last_mount_path, root_abs_path, mobile_backup_base_rel_path, status, created_at, updated_at)
            VALUES ('DAS-1', ?, ?, '999. Users', 'online', ?, ?)
            """,
            (str(root1), str(root1), now, now),
        )
        conn.execute(
            """
            INSERT INTO storages (name, last_mount_path, root_abs_path, mobile_backup_base_rel_path, status, created_at, updated_at)
            VALUES ('DAS-2', ?, ?, '999. Users', 'online', ?, ?)
            """,
            (str(root2), str(root2), now, now),
        )
        update_storage_inventory_state(conn, storage_id=1, complete=True, error_count=0)
        update_storage_inventory_state(conn, storage_id=2, complete=True, error_count=0)

        conn.execute(
            """
            INSERT INTO media_items (
                storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                file_size, mtime_ns, full_sha256, index_stage, is_missing, created_at, updated_at
            ) VALUES (1, 'Existing/OLD_NAME.jpg', 'Existing', 'OLD_NAME.jpg', 'OLD_NAME', '.jpg', 'photo',
                      ?, ?, ?, 'geocoded', 0, ?, ?)
            """,
            (st_existing.st_size, st_existing.st_mtime_ns, _sha256(existing_bytes), now, now),
        )
        conn.execute(
            """
            INSERT INTO media_items (
                storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                file_size, mtime_ns, full_sha256, index_stage, is_missing, created_at, updated_at
            ) VALUES (1, 'Existing/UNHASHED.jpg', 'Existing', 'UNHASHED.jpg', 'UNHASHED', '.jpg', 'photo',
                      ?, ?, NULL, 'geocoded', 0, ?, ?)
            """,
            (st_unhashed.st_size, st_unhashed.st_mtime_ns, now, now),
        )

    security = MobileSecurityStore(tmp_path / "security")
    phrase = secrets.token_urlsafe(12)
    security.set_personal_passphrase(phrase)
    cfg = BootstrapConfig(
        db_path=str(db.db_path),
        local_thumb_dir=str(tmp_path / "thumbs"),
        local_preview_dir=str(tmp_path / "previews"),
    )
    coord = StorageOperationCoordinator()
    indexer = Mock()
    indexer.get_status.return_value = {"state": "idle"}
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
    mobile_app = create_mobile_app(state)
    desktop_app = create_app(enable_mount_watcher=False, shared_state=state)
    desktop_client = TestClient(desktop_app)

    def pair_client(preset: str = "owner", extra: list[str] | None = None, name: str = "Phone"):
        c = TestClient(mobile_app)
        pairing = security.create_pairing(preset=preset, extra_scopes=extra)
        sub = c.post(
            API + "/pair/submit",
            json={
                "pair_id": pairing["pair_id"],
                "secret_or_code": pairing["secret"],
                "passphrase": phrase,
                "device_name": name,
                "platform": "ios",
            },
        )
        assert sub.status_code == 200, sub.text
        pending = sub.json()
        app_res = desktop_client.post(f"/api/mobile-admin/pairings/{pairing['pair_id']}/approve")
        assert app_res.status_code == 200, app_res.text
        claim = c.post(
            API + "/pair/poll",
            json={"pair_id": pending["pair_id"], "poll_secret": pending["poll_secret"]},
        ).json()
        assert claim["status"] == "approved"
        c.headers["Authorization"] = "Bearer " + claim["token"]
        return c, claim

    yield SimpleNamespace(
        state=state,
        db=db,
        security=security,
        coord=coord,
        backup=backup_service,
        root1=root1,
        root2=root2,
        existing_bytes=existing_bytes,
        unhashed_bytes=unhashed_bytes,
        pair_client=pair_client,
        desktop=desktop_client,
    )
    backup_service.stop()


def test_owner_only_rbac_and_one_time_migration(backup_env, tmp_path: Path):
    # Friend presets are strictly denied on ALL backup endpoints and cannot be granted upload:append
    for preset in ("friend_readonly", "friend_curate"):
        client, claim = backup_env.pair_client(preset=preset, extra=["upload:append"], name=preset)
        assert "upload:append" not in claim["scopes"]
        assert client.get(API + "/backup/targets").status_code == 403
        assert (
            client.post(
                API + "/backup/check",
                json={
                    "mode": "badge_only",
                    "items": [{"client_id": "a", "file_size": 10, "sha256": "0" * 64}],
                },
            ).status_code
            == 403
        )
        assert (
            client.post(
                API + "/backup/uploads/init",
                json={
                    "storage_id": 1,
                    "target_subdir": "MobileBackup",
                    "filename": "a.jpg",
                    "file_size": 10,
                    "sha256": "0" * 64,
                },
            ).status_code
            == 403
        )
        assert client.get(API + "/backup/presence/changes").status_code == 403
        # Admin update_device_scopes cannot grant upload:append to non-owner
        res = backup_env.desktop.patch(
            f"/api/mobile-admin/devices/{claim['device_id']}",
            json={"preset": preset, "scopes": ["library:read", "upload:append"]},
        )
        assert res.status_code == 200
        assert "upload:append" not in res.json()["scopes"]

    # Owner has upload:append by default; if explicitly revoked, re-init must NOT resurrect it
    owner, owner_claim = backup_env.pair_client(preset="owner", name="OwnerPhone")
    assert "upload:append" in owner_claim["scopes"]
    assert owner.get(API + "/backup/targets").json()["can_upload"] is True

    revoked_scopes = [s for s in owner_claim["scopes"] if s != "upload:append"]
    upd = backup_env.desktop.patch(
        f"/api/mobile-admin/devices/{owner_claim['device_id']}",
        json={"preset": "owner", "scopes": revoked_scopes},
    )
    assert upd.status_code == 200
    assert "upload:append" not in upd.json()["scopes"]

    # Re-open MobileSecurityStore (simulating server restart): migration must NOT re-grant upload:append
    reopened = MobileSecurityStore(tmp_path / "security")
    dev = next(d for d in reopened.list_devices() if d["id"] == owner_claim["device_id"])
    assert "upload:append" not in dev["scopes"]

    # Owner without upload:append can still read targets/badge_only, but cannot backup/init
    assert owner.get(API + "/backup/targets").json()["can_upload"] is False
    assert (
        owner.post(
            API + "/backup/check",
            json={
                "mode": "badge_only",
                "items": [{"client_id": "a", "file_size": 10, "sha256": "0" * 64}],
            },
        ).status_code
        == 200
    )
    assert (
        owner.post(
            API + "/backup/check",
            json={
                "mode": "backup",
                "items": [{"client_id": "a", "file_size": 10, "sha256": "0" * 64}],
            },
        ).status_code
        == 403
    )


def test_whole_das_dedup_on_demand_sha_and_offline_policy(backup_env):
    owner, _ = backup_env.pair_client(preset="owner")
    fresh_bytes = _make_jpeg_bytes((10, 20, 220))

    # 1. Existing hashed file (even with different filename & target DAS) -> verified_existing (0-byte skip)
    # 2. Existing UNHASHED file on online DAS -> on-demand SHA computes & confirms verified_existing immediately
    # 3. Fresh file with all storages online & complete -> upload_needed
    res = owner.post(
        API + "/backup/check",
        json={
            "mode": "backup",
            "items": [
                {
                    "client_id": "existing",
                    "file_size": len(backup_env.existing_bytes),
                    "sha256": _sha256(backup_env.existing_bytes),
                    "filename": "IMG_RENAMED.jpg",
                },
                {
                    "client_id": "unhashed",
                    "file_size": len(backup_env.unhashed_bytes),
                    "sha256": _sha256(backup_env.unhashed_bytes),
                },
                {
                    "client_id": "fresh",
                    "file_size": len(fresh_bytes),
                    "sha256": _sha256(fresh_bytes),
                },
            ],
        },
    )
    assert res.status_code == 200, res.text
    by_cid = {r["client_id"]: r for r in res.json()["results"]}
    assert by_cid["existing"]["status"] == "verified_existing"
    assert by_cid["existing"]["matched_media_ids"] == [1]
    assert by_cid["unhashed"]["status"] == "verified_existing"
    assert by_cid["unhashed"]["matched_media_ids"] == [2]
    assert by_cid["fresh"]["status"] == "upload_required"

    # Verify on-demand SHA was persisted to media_items
    with backup_env.db.read() as conn:
        sha_row = conn.execute("SELECT full_sha256 FROM media_items WHERE id = 2").fetchone()
        assert sha_row["full_sha256"] == _sha256(backup_env.unhashed_bytes)

    # Attempting init_upload for an existing photo skips with 0 bytes created on DAS-2
    init_skip = owner.post(
        API + "/backup/uploads/init",
        json={
            "storage_id": 2,
            "target_subdir": "PhoneBackup",
            "filename": "IMG_RENAMED.jpg",
            "file_size": len(backup_env.existing_bytes),
            "sha256": _sha256(backup_env.existing_bytes),
        },
    )
    assert init_skip.status_code == 200
    assert init_skip.json()["status"] == "verified_existing"
    assert not (backup_env.root2 / "PhoneBackup").exists()

    # Now take DAS-2 offline:
    # - Online match on DAS-1 MUST STILL immediately return verified_existing!
    # - Unmatched fresh photo MUST return verification_pending (never blindly upload duplicates!)
    with backup_env.db.write() as conn:
        conn.execute("UPDATE storages SET status = 'offline', root_abs_path = '/nonexistent_das2' WHERE id = 2")

    res_off = owner.post(
        API + "/backup/check",
        json={
            "mode": "backup",
            "items": [
                {
                    "client_id": "existing",
                    "file_size": len(backup_env.existing_bytes),
                    "sha256": _sha256(backup_env.existing_bytes),
                },
                {
                    "client_id": "fresh",
                    "file_size": len(fresh_bytes),
                    "sha256": _sha256(fresh_bytes),
                },
            ],
        },
    )
    assert res_off.status_code == 200
    by_cid_off = {r["client_id"]: r for r in res_off.json()["results"]}
    assert by_cid_off["existing"]["status"] == "verified_existing"
    assert by_cid_off["fresh"]["status"] == "verification_pending"
    assert "offline_storage" in by_cid_off["fresh"]["reason"]

    # Bring DAS-2 back online but mark inventory incomplete -> verification_pending
    with backup_env.db.write() as conn:
        conn.execute(
            "UPDATE storages SET status = 'online', root_abs_path = ? WHERE id = 2",
            (str(backup_env.root2),),
        )
        update_storage_inventory_state(conn, storage_id=2, complete=False, error_count=1)

    res_inc = owner.post(
        API + "/backup/check",
        json={
            "mode": "backup",
            "items": [{"client_id": "fresh", "file_size": len(fresh_bytes), "sha256": _sha256(fresh_bytes)}],
        },
    )
    assert res_inc.json()["results"][0]["status"] == "verification_pending"


def test_chunked_resumable_upload_idempotency_and_abort(backup_env):
    owner, _ = backup_env.pair_client(preset="owner")
    payload = _make_jpeg_bytes((90, 120, 210), size=(64, 48))
    sha = _sha256(payload)
    mid = len(payload) // 2
    part1, part2 = payload[:mid], payload[mid:]

    init_res = owner.post(
        API + "/backup/uploads/init",
        json={
            "storage_id": 2,
            "target_subdir": "MyPhone",
            "filename": "IMG_1001.jpg",
            "file_size": len(payload),
            "sha256": sha,
            "captured_local_yymmdd": "260510",
        },
    )
    assert init_res.status_code == 200, init_res.text
    info = init_res.json()
    assert info["status"] == "reserved"
    uid = info["upload_id"]
    lease = str(info["lease_generation"])

    # Out-of-order chunk (offset > 0 first) -> 409
    bad_order = owner.put(
        f"{API}/backup/uploads/{uid}/chunk?offset={mid}",
        content=part2,
        headers={"X-Lease-Generation": lease},
    )
    assert bad_order.status_code == 409

    # Wrong lease generation -> 409
    bad_lease = owner.put(
        f"{API}/backup/uploads/{uid}/chunk?offset=0",
        content=part1,
        headers={"X-Lease-Generation": "999"},
    )
    assert bad_lease.status_code == 409

    # Chunk 1 succeeds
    c1 = owner.put(
        f"{API}/backup/uploads/{uid}/chunk?offset=0",
        content=part1,
        headers={"X-Lease-Generation": lease},
    )
    assert c1.status_code == 200 and c1.json()["accepted_offset"] == len(part1)

    # Duplicate Chunk 1 (retry) is idempotent ACK
    c1_dup = owner.put(
        f"{API}/backup/uploads/{uid}/chunk?offset=0",
        content=part1,
        headers={"X-Lease-Generation": lease},
    )
    assert c1_dup.status_code == 200 and c1_dup.json()["accepted_offset"] == len(part1)

    # Resume status query reports exact accepted_offset
    st = owner.get(f"{API}/backup/uploads/{uid}")
    assert st.status_code == 200 and st.json()["accepted_offset"] == len(part1)

    # Chunk 2 succeeds
    c2 = owner.put(
        f"{API}/backup/uploads/{uid}/chunk?offset={len(part1)}",
        content=part2,
        headers={"X-Lease-Generation": lease},
    )
    assert c2.status_code == 200 and c2.json()["accepted_offset"] == len(payload)

    # Complete publishes file, indexes DB row, removes staging file, and is idempotent on retry
    comp = owner.post(
        f"{API}/backup/uploads/{uid}/complete",
        json={"lease_generation": int(lease)},
    )
    assert comp.status_code == 200, comp.text
    comp_data = comp.json()
    assert comp_data["status"] == "uploaded"
    assert comp_data["rel_path"] == "999. Users/MyPhone/IMG_1001.jpg"
    published = backup_env.root2 / "999. Users" / "MyPhone" / "IMG_1001.jpg"
    assert published.exists() and published.read_bytes() == payload

    comp_retry = owner.post(
        f"{API}/backup/uploads/{uid}/complete",
        json={"lease_generation": int(lease)},
    )
    assert comp_retry.status_code == 200
    assert comp_retry.json()["media_id"] == comp_data["media_id"]

    # Abort cleans up staging tmp file
    other = _make_jpeg_bytes((15, 25, 35))
    ab_init = owner.post(
        API + "/backup/uploads/init",
        json={
            "storage_id": 2,
            "target_subdir": "MyPhone",
            "filename": "IMG_ABORT.jpg",
            "file_size": len(other),
            "sha256": _sha256(other),
        },
    ).json()
    ab_uid = ab_init["upload_id"]
    owner.put(
        f"{API}/backup/uploads/{ab_uid}/chunk?offset=0",
        content=other[:16],
        headers={"X-Lease-Generation": str(ab_init["lease_generation"])},
    )
    tmp_file = backup_env.root2 / ".dasfolio_uploads" / f"{ab_uid}.tmp"
    assert tmp_file.exists()
    ab_res = owner.delete(f"{API}/backup/uploads/{ab_uid}")
    assert ab_res.status_code == 200
    assert not tmp_file.exists()


def test_concurrent_same_content_and_yymmdd_collision_and_live_photo_and_exfat(
    backup_env, monkeypatch: pytest.MonkeyPatch
):
    phone1, _ = backup_env.pair_client(preset="owner", name="Phone1")
    phone2, _ = backup_env.pair_client(preset="owner", name="Phone2")

    # 1. Concurrent identical upload from 2 devices -> Device 2 gets in_progress (no duplicate file)
    same_photo = _make_jpeg_bytes((220, 180, 40))
    init1 = phone1.post(
        API + "/backup/uploads/init",
        json={
            "storage_id": 2,
            "target_subdir": "SharedBackup",
            "filename": "IMG_5000.jpg",
            "file_size": len(same_photo),
            "sha256": _sha256(same_photo),
            "captured_local_yymmdd": "260601",
        },
    ).json()
    assert init1["status"] == "reserved"

    init2 = phone2.post(
        API + "/backup/uploads/init",
        json={
            "storage_id": 2,
            "target_subdir": "SharedBackup",
            "filename": "IMG_5000.jpg",
            "file_size": len(same_photo),
            "sha256": _sha256(same_photo),
            "captured_local_yymmdd": "260601",
        },
    ).json()
    assert init2["status"] == "in_progress"

    # Complete Phone1 upload
    phone1.put(
        f"{API}/backup/uploads/{init1['upload_id']}/chunk?offset=0",
        content=same_photo,
        headers={"X-Lease-Generation": str(init1["lease_generation"])},
    )
    c1 = phone1.post(
        f"{API}/backup/uploads/{init1['upload_id']}/complete",
        json={"lease_generation": init1["lease_generation"]},
    )
    assert c1.status_code == 200 and c1.json()["rel_path"] == "999. Users/SharedBackup/IMG_5000.jpg"

    # 2. Different content with SAME filename (case-insensitive too!) -> _YYMMDD, then _YYMMDD_2; original untouched!
    diff1 = _make_jpeg_bytes((10, 220, 180))
    diff2 = _make_jpeg_bytes((180, 10, 220))

    def _upload_full(client, data: bytes, filename: str, yymmdd: str, **extra):
        init = client.post(
            API + "/backup/uploads/init",
            json={
                "storage_id": 2,
                "target_subdir": "SharedBackup",
                "filename": filename,
                "file_size": len(data),
                "sha256": _sha256(data),
                "captured_local_yymmdd": yymmdd,
                **extra,
            },
        )
        assert init.status_code == 200, init.text
        d = init.json()
        assert d["status"] == "reserved", d
        put = client.put(
            f"{API}/backup/uploads/{d['upload_id']}/chunk?offset=0",
            content=data,
            headers={"X-Lease-Generation": str(d["lease_generation"])},
        )
        assert put.status_code == 200, put.text
        comp = client.post(
            f"{API}/backup/uploads/{d['upload_id']}/complete",
            json={"lease_generation": d["lease_generation"]},
        )
        assert comp.status_code == 200, comp.text
        return comp.json()

    import sys

    diff1_name = "img_5000.JPG" if sys.platform == "darwin" else "IMG_5000.jpg"
    expected_diff1_rel = (
        "999. Users/SharedBackup/img_5000_260601.JPG"
        if sys.platform == "darwin"
        else "999. Users/SharedBackup/IMG_5000_260601.jpg"
    )
    r_diff1 = _upload_full(phone1, diff1, diff1_name, "260601")
    assert r_diff1["rel_path"] == expected_diff1_rel
    # Original file is NEVER overwritten!
    assert (backup_env.root2 / "999. Users" / "SharedBackup" / "IMG_5000.jpg").read_bytes() == same_photo

    # Test exFAT 1A locked-rename path explicitly for second same-day collision
    monkeypatch.setattr(
        "dasfolio.mobile_backup.probe_volume_publish_capabilities",
        lambda _p: VolumePublishCapabilities(
            publish_mode="exfat_locked_rename",
            fs_type="exfat",
            supports_rename_excl=False,
            supports_hardlinks=False,
            case_sensitive=False,
        ),
    )
    r_diff2 = _upload_full(phone1, diff2, "IMG_5000.jpg", "260601")
    assert r_diff2["rel_path"] == "999. Users/SharedBackup/IMG_5000_260601_2.jpg"
    assert (backup_env.root2 / "999. Users" / "SharedBackup" / "IMG_5000.jpg").read_bytes() == same_photo
    assert (backup_env.root2 / "999. Users" / "SharedBackup" / "img_5000_260601.JPG").read_bytes() == diff1
    assert (backup_env.root2 / "999. Users" / "SharedBackup" / "IMG_5000_260601_2.jpg").read_bytes() == diff2

    # 3. Live Photo (.heic + .mov) colliding on filename shares the SAME _YYMMDD stem
    (backup_env.root2 / "999. Users" / "SharedBackup" / "LIVE_01.heic").write_bytes(_make_ftyp_bytes(b"heic", b"existing"))
    live_heic = _make_ftyp_bytes(b"heic", b"new-live-photo-still")
    live_mov = _make_ftyp_bytes(b"qt  ", b"new-live-photo-video")
    r_heic = _upload_full(
        phone1,
        live_heic,
        "LIVE_01.heic",
        "260715",
        resource_type="primary",
        live_group_id="live-grp-1",
    )
    assert r_heic["rel_path"] == "999. Users/SharedBackup/LIVE_01_260715.heic"

    r_mov = _upload_full(
        phone1,
        live_mov,
        "LIVE_01.mov",
        "260715",
        resource_type="live_video",
        live_group_id="live-grp-1",
    )
    assert r_mov["rel_path"] == "999. Users/SharedBackup/LIVE_01_260715.mov"


def test_is_missing_unique_conflict_and_safety_guards_and_crash_recovery(backup_env):
    owner, owner_claim = backup_env.pair_client(preset="owner")
    now = utcnow_iso()

    # 1. Forced exclusion of .dasfolio_uploads even with empty custom patterns
    assert matches_exclude(".dasfolio_uploads", ".dasfolio_uploads", [])
    assert matches_exclude("abc.tmp", ".dasfolio_uploads/abc.tmp", [])

    # 2. Path traversal & symlink escape rejected
    bad_sub = owner.post(
        API + "/backup/uploads/init",
        json={
            "storage_id": 2,
            "target_subdir": "../escape",
            "filename": "a.jpg",
            "file_size": 100,
            "sha256": "a" * 64,
        },
    )
    assert bad_sub.status_code == 422

    # 3. strict_das_readonly blocks upload with zero dirs/files created
    backup_env.db.save_runtime_settings({"strict_das_readonly": True})
    ro_res = owner.post(
        API + "/backup/uploads/init",
        json={
            "storage_id": 2,
            "target_subdir": "ReadOnlyTest",
            "filename": "ro.jpg",
            "file_size": 100,
            "sha256": "b" * 64,
        },
    )
    assert ro_res.status_code == 403
    assert not (backup_env.root2 / "ReadOnlyTest").exists()
    backup_env.db.save_runtime_settings({"strict_das_readonly": False})

    # 4. Safe-eject quiesce blocks upload with 503
    assert backup_env.coord.quiesce_and_wait(storage_id=2, timeout=2.0)
    q_res = owner.post(
        API + "/backup/uploads/init",
        json={
            "storage_id": 2,
            "target_subdir": "QuiesceTest",
            "filename": "q.jpg",
            "file_size": 100,
            "sha256": "c" * 64,
        },
    )
    assert q_res.status_code == 503
    backup_env.coord.resume(storage_id=2)

    # 5. is_missing=1 UNIQUE(storage_id, rel_path) conflict (different content -> old missing row detached!)
    new_photo = _make_jpeg_bytes((55, 66, 77))
    with backup_env.db.write() as conn:
        conn.execute(
            """
            INSERT INTO media_items (
                storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                file_size, full_sha256, index_stage, is_missing, created_at, updated_at
            ) VALUES (2, '999. Users/RestoreDir/IMG_77.jpg', '999. Users/RestoreDir', 'IMG_77.jpg', 'IMG_77', '.jpg', 'photo',
                      1234, ?, 'geocoded', 1, ?, ?)
            """,
            ("f" * 64, now, now),
        )
    init_m = owner.post(
        API + "/backup/uploads/init",
        json={
            "storage_id": 2,
            "target_subdir": "RestoreDir",
            "filename": "IMG_77.jpg",
            "file_size": len(new_photo),
            "sha256": _sha256(new_photo),
        },
    ).json()
    owner.put(
        f"{API}/backup/uploads/{init_m['upload_id']}/chunk?offset=0",
        content=new_photo,
        headers={"X-Lease-Generation": str(init_m["lease_generation"])},
    )
    comp_m = owner.post(
        f"{API}/backup/uploads/{init_m['upload_id']}/complete",
        json={"lease_generation": init_m["lease_generation"]},
    )
    assert comp_m.status_code == 200, comp_m.text
    assert comp_m.json()["rel_path"] == "999. Users/RestoreDir/IMG_77.jpg"

    # 6. Crash recovery:
    # (a) publishing with matching file on disk -> recovers cleanly to committed
    rec_photo = _make_jpeg_bytes((12, 34, 56))
    rec_sha = _sha256(rec_photo)
    (backup_env.root2 / "RecDir").mkdir(exist_ok=True)
    (backup_env.root2 / "RecDir" / "RECOVER_OK.jpg").write_bytes(rec_photo)
    # (b) publishing with DIFFERENT file at candidate -> MUST NOT falsely commit!
    other_photo = _make_jpeg_bytes((99, 88, 77))
    (backup_env.root2 / "RecDir" / "RECOVER_MISMATCH.jpg").write_bytes(other_photo)
    # (c) receiving with extra unacked tail bytes in .tmp -> truncated back to accepted_offset
    (backup_env.root2 / ".dasfolio_uploads").mkdir(exist_ok=True)
    (backup_env.root2 / ".dasfolio_uploads" / "rec-trunc.tmp").write_bytes(b"0123456789EXTRA")

    with backup_env.db.write() as conn:
        conn.execute(
            """
            INSERT INTO backup_uploads (
                upload_id, sha256, file_size, catalog_epoch, principal_id, device_id,
                storage_id, volume_identity, root_identity, target_subdir,
                original_filename, resource_type, tmp_rel_path, publish_candidate_rel_path,
                accepted_offset, chunk_size, lease_generation, phase, lease_until,
                created_at, updated_at
            ) VALUES
                ('rec-ok', ?, ?, 1, ?, ?, 2, '', ?, 'RecDir', 'RECOVER_OK.jpg', 'primary',
                 '.dasfolio_uploads/rec-ok.tmp', 'RecDir/RECOVER_OK.jpg', ?, 8388608, 1, 'publishing', 4102444800, ?, ?),
                ('rec-bad', ?, ?, 1, ?, ?, 2, '', ?, 'RecDir', 'RECOVER_MISMATCH.jpg', 'primary',
                 '.dasfolio_uploads/rec-bad.tmp', 'RecDir/RECOVER_MISMATCH.jpg', ?, 8388608, 1, 'publishing', 4102444800, ?, ?),
                ('rec-trunc', ?, 20, 1, ?, ?, 2, '', ?, 'RecDir', 'TRUNC.jpg', 'primary',
                 '.dasfolio_uploads/rec-trunc.tmp', NULL, 10, 8388608, 1, 'receiving', 4102444800, ?, ?)
            """,
            (
                rec_sha, len(rec_photo), owner_claim["preset"], owner_claim["device_id"], str(backup_env.root2), len(rec_photo), now, now,
                "1" * 64, len(rec_photo), owner_claim["preset"], owner_claim["device_id"], str(backup_env.root2), len(rec_photo), now, now,
                "2" * 64, owner_claim["preset"], owner_claim["device_id"], str(backup_env.root2), now, now,
            ),
        )

    rec_stats = backup_env.backup.recover_on_startup()
    assert rec_stats["recovered"] >= 1
    assert rec_stats["aborted"] >= 1
    with backup_env.db.read() as conn:
        rows = {
            r["upload_id"]: dict(r)
            for r in conn.execute(
                "SELECT upload_id, phase, committed_media_id FROM backup_uploads WHERE upload_id IN ('rec-ok','rec-bad','rec-trunc')"
            ).fetchall()
        }
    assert rows["rec-ok"]["phase"] == "committed" and rows["rec-ok"]["committed_media_id"] is not None
    assert rows["rec-bad"]["phase"] == "aborted" and rows["rec-bad"]["committed_media_id"] is None
    assert (backup_env.root2 / ".dasfolio_uploads" / "rec-trunc.tmp").stat().st_size == 10

    # 7. Device revocation mid-upload immediately rejects chunk
    rev_photo = _make_jpeg_bytes((111, 222, 111))
    init_r = owner.post(
        API + "/backup/uploads/init",
        json={
            "storage_id": 2,
            "target_subdir": "RevokeDir",
            "filename": "REV.jpg",
            "file_size": len(rev_photo),
            "sha256": _sha256(rev_photo),
        },
    ).json()
    backup_env.security.revoke_device(owner_claim["device_id"], reason="test_revoke")
    rev_chunk = owner.put(
        f"{API}/backup/uploads/{init_r['upload_id']}/chunk?offset=0",
        content=rev_photo,
        headers={"X-Lease-Generation": str(init_r["lease_generation"])},
    )
    assert rev_chunk.status_code == 401


def test_backup_members_and_presence_cursor(backup_env):
    owner, _ = backup_env.pair_client(preset="owner", name="OwnerBadge")
    friend, _ = backup_env.pair_client(preset="friend_readonly", name="FriendViewer")
    now = utcnow_iso()

    # Create a RAW+JPG pair sharing pair_group_id on DAS-1
    with backup_env.db.write() as conn:
        conn.execute(
            "UPDATE media_items SET pair_group_id = 'pair:1:Existing/OLD_NAME' WHERE id = 1"
        )
        conn.execute(
            """
            INSERT INTO media_items (
                storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                file_size, pair_group_id, index_stage, is_missing, created_at, updated_at
            ) VALUES (1, 'Existing/OLD_NAME.arw', 'Existing', 'OLD_NAME.arw', 'OLD_NAME', '.arw', 'raw',
                      9999, 'pair:1:Existing/OLD_NAME', 'geocoded', 0, ?, ?)
            """,
            (now, now),
        )
        # Also test similar stack membership using leader_id
        conn.execute("INSERT OR IGNORE INTO photo_stack_members (media_id, leader_id) VALUES (1, 1), (2, 1)")

    # Owner gets backup_members (including paired RAW when stack_pairs=true)
    owner_media = owner.get(API + "/media?stack_pairs=true").json()["items"]
    item1 = next(it for it in owner_media if it["id"] == 1)
    member_ids = {m["id"] for m in item1["backup_members"]}
    assert 1 in member_ids and 3 in member_ids

    # Owner gets similar stack members when stack_similar=true
    owner_sim = owner.get(API + "/media?stack_similar=true").json()["items"]
    sim_rep = next(it for it in owner_sim if it["id"] in (1, 2))
    assert {m["id"] for m in sim_rep["backup_members"]} >= {1, 2}

    # Friend NEVER sees backup_members
    friend_media = friend.get(API + "/media?stack_pairs=true").json()["items"]
    assert all("backup_members" not in it for it in friend_media)

    # Presence cursor advances monotonically when a new photo is committed
    before = owner.get(API + "/backup/presence/changes?since_revision=0").json()
    rev0 = before["latest_revision"]

    p_bytes = _make_jpeg_bytes((44, 155, 88))
    init_p = owner.post(
        API + "/backup/uploads/init",
        json={
            "storage_id": 2,
            "target_subdir": "PresenceDir",
            "filename": "PRESENCE.jpg",
            "file_size": len(p_bytes),
            "sha256": _sha256(p_bytes),
        },
    ).json()
    owner.put(
        f"{API}/backup/uploads/{init_p['upload_id']}/chunk?offset=0",
        content=p_bytes,
        headers={"X-Lease-Generation": str(init_p["lease_generation"])},
    )
    comp = owner.post(
        f"{API}/backup/uploads/{init_p['upload_id']}/complete",
        json={"lease_generation": init_p["lease_generation"]},
    ).json()

    after = owner.get(f"{API}/backup/presence/changes?since_revision={rev0}").json()
    assert after["latest_revision"] > rev0
    assert any(
        ev["media_id"] == comp["media_id"] and ev["event_type"] == "sha_confirmed"
        for ev in after["events"]
    )


def test_audit_hardening_exfat_symlinks_dedup_backfill_queue_and_reconnect(
    backup_env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from dasfolio.mount_watcher import DasMountWatcher
    from dasfolio.volumes import VolumeInfo, probe_volume_publish_capabilities

    owner, owner_claim = backup_env.pair_client(preset="owner", name="HardeningPhone")
    owner2, _ = backup_env.pair_client(preset="owner", name="OtherOwnerPhone")

    # 1. Real unmocked VolumeInfo.filesystem & exFAT capability detection (P0-1)
    real_caps = probe_volume_publish_capabilities(backup_env.root2)
    assert real_caps.publish_mode in ("rename_excl", "exfat_locked_rename")
    assert real_caps.fs_type != ""
    # Simulate Darwin exFAT volume where getattrlist reports supports_rename_excl=False and VolumeInfo.filesystem='exfat'
    exfat_vol = VolumeInfo(
        mount_point="/Volumes/TestExFAT",
        volume_uuid="EXFAT-UUID-1",
        volume_name="TestExFAT",
        filesystem="exfat",
    )
    assert exfat_vol.filesystem == "exfat"

    # 2. ExFAT forbidden characters & disguised media payloads rejected with 422
    assert (
        owner.post(
            API + "/backup/uploads/init",
            json={
                "storage_id": 2,
                "target_subdir": "Bad:Dir",
                "filename": "a.jpg",
                "file_size": 10,
                "sha256": "a" * 64,
            },
        ).status_code
        == 422
    )
    bad_payload = b"<html><script>alert(1)</script></html>"
    init_bad = owner.post(
        API + "/backup/uploads/init",
        json={
            "storage_id": 2,
            "target_subdir": "SigTest",
            "filename": "fake.jpg",
            "file_size": len(bad_payload),
            "sha256": _sha256(bad_payload),
        },
    ).json()
    # Cross-device access to another owner's upload_id returns 404
    assert owner2.get(f"{API}/backup/uploads/{init_bad['upload_id']}").status_code == 404
    owner.put(
        f"{API}/backup/uploads/{init_bad['upload_id']}/chunk?offset=0",
        content=bad_payload,
        headers={"X-Lease-Generation": str(init_bad["lease_generation"])},
    )
    assert (
        owner.post(
            f"{API}/backup/uploads/{init_bad['upload_id']}/complete",
            json={"lease_generation": init_bad["lease_generation"]},
        ).status_code
        == 422
    )

    # 3. Real symlink in target_subdir blocked with 403 & dangling symlink on exFAT NOT overwritten (P0-4 / P1-1)
    escape_dir = tmp_path / "outside"
    escape_dir.mkdir()
    (backup_env.root2 / "999. Users").mkdir(exist_ok=True)
    os.symlink(escape_dir, backup_env.root2 / "999. Users" / "SymEscape")
    sym_photo = _make_jpeg_bytes((11, 22, 33))
    init_sym = owner.post(
        API + "/backup/uploads/init",
        json={
            "storage_id": 2,
            "target_subdir": "SymEscape",
            "filename": "s.jpg",
            "file_size": len(sym_photo),
            "sha256": _sha256(sym_photo),
        },
    ).json()
    owner.put(
        f"{API}/backup/uploads/{init_sym['upload_id']}/chunk?offset=0",
        content=sym_photo,
        headers={"X-Lease-Generation": str(init_sym["lease_generation"])},
    )
    assert (
        owner.post(
            f"{API}/backup/uploads/{init_sym['upload_id']}/complete",
            json={"lease_generation": init_sym["lease_generation"]},
        ).status_code
        == 403
    )
    assert not list(escape_dir.iterdir())
    # Verify phase rolled back from 'publishing' to 'receiving' (not deadlocked!)
    assert owner.get(f"{API}/backup/uploads/{init_sym['upload_id']}").json()["phase"] == "receiving"
    assert owner.delete(f"{API}/backup/uploads/{init_sym['upload_id']}").status_code == 200

    # Dangling symlink on exFAT MUST NOT be overwritten
    (backup_env.root2 / "999. Users" / "DangleDir").mkdir(parents=True, exist_ok=True)
    os.symlink("/nonexistent/target/file", backup_env.root2 / "999. Users" / "DangleDir" / "IMG_D.jpg")
    monkeypatch.setattr(
        "dasfolio.mobile_backup.probe_volume_publish_capabilities",
        lambda _p: VolumePublishCapabilities(
            publish_mode="exfat_locked_rename",
            fs_type="exfat",
            supports_rename_excl=False,
            supports_hardlinks=False,
            case_sensitive=False,
        ),
    )
    init_d = owner.post(
        API + "/backup/uploads/init",
        json={
            "storage_id": 2,
            "target_subdir": "DangleDir",
            "filename": "IMG_D.jpg",
            "file_size": len(sym_photo),
            "sha256": _sha256(sym_photo),
            "captured_local_yymmdd": "260801",
        },
    ).json()
    owner.put(
        f"{API}/backup/uploads/{init_d['upload_id']}/chunk?offset=0",
        content=sym_photo,
        headers={"X-Lease-Generation": str(init_d["lease_generation"])},
    )
    comp_d = owner.post(
        f"{API}/backup/uploads/{init_d['upload_id']}/complete",
        json={"lease_generation": init_d["lease_generation"]},
    )
    assert comp_d.status_code == 200, comp_d.text
    assert comp_d.json()["rel_path"] == "999. Users/DangleDir/IMG_D_260801.jpg"
    assert (backup_env.root2 / "999. Users" / "DangleDir" / "IMG_D.jpg").is_symlink()

    # 4. Externally edited file (stale SHA in DB) MUST NOT return verified_existing (P1-4)
    tampered_path = backup_env.root1 / "Existing" / "OLD_NAME.jpg"
    tampered_path.write_bytes(_make_jpeg_bytes((1, 2, 3), size=(40, 40)))
    chk_stale = owner.post(
        API + "/backup/check",
        json={
            "mode": "backup",
            "items": [
                {
                    "client_id": "stale",
                    "file_size": len(backup_env.existing_bytes),
                    "sha256": _sha256(backup_env.existing_bytes),
                }
            ],
        },
    ).json()
    assert chk_stale["results"][0]["status"] == "upload_required"

    # 5. Same-content collision during complete_upload commits idempotent receipt with non-null media_id (P0-5)
    same_disk = _make_jpeg_bytes((77, 88, 99))
    (backup_env.root2 / "999. Users" / "CollideSame").mkdir(parents=True, exist_ok=True)
    (backup_env.root2 / "999. Users" / "CollideSame" / "SAME.jpg").write_bytes(same_disk)
    init_same = owner.post(
        API + "/backup/uploads/init",
        json={
            "storage_id": 2,
            "target_subdir": "CollideSame",
            "filename": "SAME.jpg",
            "file_size": len(same_disk),
            "sha256": _sha256(same_disk),
        },
    ).json()
    owner.put(
        f"{API}/backup/uploads/{init_same['upload_id']}/chunk?offset=0",
        content=same_disk,
        headers={"X-Lease-Generation": str(init_same["lease_generation"])},
    )
    c_first = owner.post(
        f"{API}/backup/uploads/{init_same['upload_id']}/complete",
        json={"lease_generation": init_same["lease_generation"]},
    )
    assert c_first.status_code == 200 and c_first.json()["media_id"] is not None
    c_retry = owner.post(
        f"{API}/backup/uploads/{init_same['upload_id']}/complete",
        json={"lease_generation": init_same["lease_generation"]},
    )
    assert c_retry.status_code == 200 and c_retry.json()["media_id"] == c_first.json()["media_id"]

    # 6. SHA backfill does NOT stall when >4 newest files are missing/unreadable (P1-1)
    good_bf = _make_jpeg_bytes((123, 45, 67))
    (backup_env.root2 / "BF").mkdir()
    (backup_env.root2 / "BF" / "GOOD.jpg").write_bytes(good_bf)
    st_g = (backup_env.root2 / "BF" / "GOOD.jpg").stat()
    now = utcnow_iso()
    with backup_env.db.write() as conn:
        conn.execute(
            """
            INSERT INTO media_items (
                storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                file_size, mtime_ns, full_sha256, index_stage, is_missing, created_at, updated_at
            ) VALUES (2, 'BF/GOOD.jpg', 'BF', 'GOOD.jpg', 'GOOD', '.jpg', 'photo', ?, ?, NULL, 'geocoded', 0, ?, ?)
            """,
            (st_g.st_size, st_g.st_mtime_ns, now, now),
        )
        good_mid = int(conn.execute("SELECT last_insert_rowid()").fetchone()[0])
        for i in range(5):
            conn.execute(
                """
                INSERT INTO media_items (
                    storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                    file_size, mtime_ns, full_sha256, index_stage, is_missing, created_at, updated_at
                ) VALUES (2, ?, 'BF', ?, ?, '.jpg', 'photo', 100, 100, NULL, 'geocoded', 0, ?, ?)
                """,
                (f"BF/MISSING_{i}.jpg", f"MISSING_{i}.jpg", f"MISSING_{i}", now, now),
            )
    backup_env.backup.indexer.is_running.return_value = False
    # Step 1 records the 4 newest missing rows in cooldown; Step 2 skips them in SQL and hashes GOOD.jpg!
    backup_env.backup._run_sha_backfill_step(batch_limit=4)
    processed = backup_env.backup._run_sha_backfill_step(batch_limit=4)
    assert processed >= 1
    with backup_env.db.read() as conn:
        assert conn.execute("SELECT full_sha256 FROM media_items WHERE id = ?", (good_mid,)).fetchone()[0] == _sha256(good_bf)

    # 7. drain_index_queue_once: marks index_error items failed and doesn't starve online storage 2 behind offline storage 1 (P1-2)
    with backup_env.db.write() as conn:
        conn.execute("UPDATE storages SET status = 'offline', root_abs_path = '/nope1' WHERE id = 1")
        conn.execute(
            "INSERT INTO backup_index_queue (storage_id, media_id, rel_path, state, created_at, updated_at) VALUES (1, 1, 'Existing/OLD_NAME.jpg', 'pending', ?, ?)",
            (now, now),
        )
        conn.execute("UPDATE media_items SET index_stage = 'geocoded', index_error = 'corrupt' WHERE id = ?", (good_mid,))
        conn.execute(
            "INSERT INTO backup_index_queue (storage_id, media_id, rel_path, state, created_at, updated_at) VALUES (2, ?, 'BF/GOOD.jpg', 'pending', ?, ?)",
            (good_mid, now, now),
        )
    backup_env.backup.drain_index_queue_once()
    with backup_env.db.read() as conn:
        st_q = conn.execute(
            "SELECT state FROM backup_index_queue WHERE media_id = ? ORDER BY id DESC LIMIT 1",
            (good_mid,),
        ).fetchone()[0]
    assert st_q == "failed"

    # 8. Safe Eject -> MountWatcher reconnect resumes coord, resets inventory_complete=0, emits storage_state (P0-6 / P1-2)
    assert backup_env.coord.quiesce_and_wait(storage_id=2, timeout=2.0)
    with backup_env.db.write() as conn:
        conn.execute("UPDATE storages SET status = 'offline' WHERE id = 2")
    mw = DasMountWatcher(
        backup_env.db,
        backup_env.backup.indexer,
        Mock(),
        storage_coord=backup_env.coord,
        mobile_backup=backup_env.backup,
    )
    transitions = mw.check_once()
    assert any(t["storage_id"] == 2 and t["status"] == "online" for t in transitions)
    assert not backup_env.coord.is_quiescing(2)
    with backup_env.db.read() as conn:
        inv_c = conn.execute(
            "SELECT inventory_complete FROM storage_inventory_state WHERE storage_id = 2"
        ).fetchone()[0]
        assert inv_c == 0
        has_ss = conn.execute(
            "SELECT 1 FROM backup_presence_events WHERE storage_id = 2 AND event_type = 'storage_state' LIMIT 1"
        ).fetchone()
        assert has_ss is not None


def test_per_storage_backup_base_dir_and_flat_folder_creation(backup_env):
    owner, _ = backup_env.pair_client(preset="owner", name="FlatBackupPhone")
    friend, _ = backup_env.pair_client(preset="friend_readonly", name="FriendNoBrowse")

    # Start with storage 2 unconfigured (NULL) via web API
    clear_res = backup_env.desktop.patch("/api/storages/2", json={"mobile_backup_base_rel_path": ""})
    assert clear_res.status_code == 200

    # Targets reflect unconfigured storage (backup_base_dir=None, writable=False)
    t_unconf = owner.get(API + "/backup/targets").json()
    st2_t = next(s for s in t_unconf["storages"] if s["id"] == 2)
    assert st2_t["backup_base_dir"] is None
    assert st2_t["writable"] is False

    # Unconfigured GET returns configured=False without leaking any root dirs; POST returns 409
    (backup_env.root2 / "001. PrivateArchive").mkdir()
    (backup_env.root2 / "2025_SecretTrips").mkdir()
    g_unconf = owner.get(API + "/backup/folders?storage_id=2")
    assert g_unconf.status_code == 200
    assert g_unconf.json() == {
        "storage_id": 2,
        "configured": False,
        "base_dir": None,
        "exists": False,
        "folders": [],
    }
    assert (
        owner.post(API + "/backup/folders", json={"storage_id": 2, "folder_name": "Alice"}).status_code
        == 409
    )

    # Web PATCH validation: reject outside storage root, storage root itself, traversal, and internal/dangling symlinks
    assert (
        backup_env.desktop.patch(
            "/api/storages/2",
            json={"mobile_backup_base_rel_path": str(backup_env.root1 / "Outside")},
        ).status_code
        == 422
    )
    assert (
        backup_env.desktop.patch(
            "/api/storages/2",
            json={"mobile_backup_base_rel_path": str(backup_env.root2)},
        ).status_code
        == 422
    )
    assert (
        backup_env.desktop.patch(
            "/api/storages/2",
            json={"mobile_backup_base_rel_path": f"{backup_env.root2}/a/../b"},
        ).status_code
        == 422
    )
    real_inside = backup_env.root2 / "RealInside"
    real_inside.mkdir()
    sym_inside = backup_env.root2 / "SymInside"
    sym_inside.symlink_to(real_inside)
    assert (
        backup_env.desktop.patch(
            "/api/storages/2",
            json={"mobile_backup_base_rel_path": str(sym_inside)},
        ).status_code
        == 403
    )
    dangling_inside = backup_env.root2 / "DanglingInside"
    dangling_inside.symlink_to(backup_env.root2 / "DoesNotExist")
    assert (
        backup_env.desktop.patch(
            "/api/storages/2",
            json={"mobile_backup_base_rel_path": str(dangling_inside)},
        ).status_code
        == 403
    )
    # Explicit null clears cleanly too
    assert (
        backup_env.desktop.patch(
            "/api/storages/2",
            json={"mobile_backup_base_rel_path": None},
        ).status_code
        == 200
    )

    # Configure a custom backup base folder via web PATCH (using absolute path like DirPickerModal)
    custom_base = backup_env.root2 / "UsersRoot"
    custom_base.mkdir()
    set_res = backup_env.desktop.patch(
        "/api/storages/2",
        json={"mobile_backup_base_rel_path": str(custom_base)},
    )
    assert set_res.status_code == 200

    # Verify list_storages exposes mobile_backup_base_rel_path
    st_list = backup_env.desktop.get("/api/storages").json()["storages"]
    assert next(s for s in st_list if s["id"] == 2)["mobile_backup_base_rel_path"] == "UsersRoot"

    # Friend is still 403 denied
    assert friend.get(API + "/backup/folders?storage_id=2").status_code == 403
    assert (
        friend.post(
            API + "/backup/folders",
            json={"storage_id": 2, "folder_name": "Hack"},
        ).status_code
        == 403
    )

    # Create direct 1-level folder under UsersRoot via POST /backup/folders
    c1 = owner.post(
        API + "/backup/folders",
        json={"storage_id": 2, "folder_name": "Alice"},
    )
    assert c1.status_code == 200, c1.text
    assert c1.json()["base_dir"] == "UsersRoot"
    assert c1.json()["name"] == "Alice"
    assert c1.json()["rel_path"] == "UsersRoot/Alice"

    # Nested folder creation via slash is rejected (no deep folder tree!)
    assert (
        owner.post(
            API + "/backup/folders",
            json={"storage_id": 2, "folder_name": "Alice/Sub"},
        ).status_code
        == 422
    )

    # Drop hidden dir, file, symlink, and nested child inside UsersRoot
    (custom_base / ".hidden").mkdir()
    (custom_base / "readme.txt").write_text("hi")
    (custom_base / "Alice" / "DeepChild").mkdir()
    (custom_base / "EscapeLink").symlink_to(backup_env.root2 / "001. PrivateArchive")

    # Flat listing shows ONLY Alice (never 001. PrivateArchive, .hidden, files, symlinks, or DeepChild)
    listed = owner.get(API + "/backup/folders?storage_id=2").json()
    assert listed["configured"] is True
    assert listed["base_dir"] == "UsersRoot"
    assert listed["exists"] is True
    assert listed["folders"] == [{"name": "Alice", "rel_path": "UsersRoot/Alice"}]

    # strict_das_readonly blocks folder creation with 403
    backup_env.db.save_runtime_settings({"strict_das_readonly": True})
    ro = owner.post(
        API + "/backup/folders",
        json={"storage_id": 2, "folder_name": "Blocked"},
    )
    assert ro.status_code == 403
    assert not (custom_base / "Blocked").exists()
    backup_env.db.save_runtime_settings({"strict_das_readonly": False})

    # Duplicate / case-colliding folder creation returns 409 Conflict
    dup = owner.post(
        API + "/backup/folders",
        json={"storage_id": 2, "folder_name": "alice"},
    )
    assert dup.status_code == 409

    # Reserved / forbidden names rejected with 422
    for bad_name in ("@eadir", "#RECYCLE", "CON", "nul", "COM1.txt", "bad\x7fname", "dot.", "   ", ".."):
        res_bad = owner.post(
            API + "/backup/folders",
            json={"storage_id": 2, "folder_name": bad_name},
        )
        assert res_bad.status_code == 422, f"Expected 422 for {bad_name!r}, got {res_bad.status_code}"

    # NFD Korean folder on disk is listed cleanly as NFC
    import unicodedata
    kor_nfc = unicodedata.normalize("NFC", "가족사진")
    kor_nfd = unicodedata.normalize("NFD", "가족사진")
    (custom_base / kor_nfd).mkdir()
    kor_res = owner.get(API + "/backup/folders?storage_id=2")
    assert kor_res.status_code == 200
    assert kor_nfc in [f["name"] for f in kor_res.json()["folders"]]


def test_backup_folder_symlink_and_file_at_configured_base_dir(backup_env):
    owner, _ = backup_env.pair_client(preset="owner", name="BaseAnomalyPhone")

    # Configured base dir turned into symlink on storage 1 -> 403 on both GET and POST
    outside = backup_env.root1 / "SecretRoot"
    outside.mkdir()
    (backup_env.root1 / "999. Users").symlink_to(outside)
    assert owner.get(API + "/backup/folders?storage_id=1").status_code == 403
    assert (
        owner.post(
            API + "/backup/folders",
            json={"storage_id": 1, "folder_name": "Sub"},
        ).status_code
        == 403
    )

    # Configured base dir turned into regular file on storage 2 -> 403 on both GET and POST
    (backup_env.root2 / "999. Users").write_text("not a dir")
    assert owner.get(API + "/backup/folders?storage_id=2").status_code == 403
    assert (
        owner.post(
            API + "/backup/folders",
            json={"storage_id": 2, "folder_name": "Sub"},
        ).status_code
        == 403
    )


def test_targeted_indexing_invariants_pairs_inventory_and_lease(backup_env, tmp_path):
    from PIL import Image
    from dasfolio.config import BootstrapConfig
    from dasfolio.indexer import EventBroadcaster, ResumableIndexer

    now = utcnow_iso()
    bootstrap = BootstrapConfig(
        db_path=str(backup_env.db.db_path),
        local_thumb_dir=str(tmp_path / "thumbs"),
        local_preview_dir=str(tmp_path / "previews"),
    )
    real_indexer = ResumableIndexer(
        backup_env.db,
        bootstrap,
        EventBroadcaster(),
    )
    backup_env.backup.indexer = real_indexer

    # Storage 2 starts with inventory_complete = 0 (incomplete) + an existing RAW file & an unvisited DB item
    pair_dir = backup_env.root2 / "999. Users" / "PairUser"
    pair_dir.mkdir(parents=True, exist_ok=True)
    raw_file = pair_dir / "IMG_PAIR.dng"
    raw_file.write_bytes(b"RAW-PLACEHOLDER-BYTES")
    jpg_file = pair_dir / "IMG_PAIR.jpg"
    Image.new("RGB", (64, 64), (120, 80, 200)).save(jpg_file, format="JPEG")

    with backup_env.db.write() as conn:
        conn.execute("UPDATE storage_inventory_state SET inventory_complete = 0 WHERE storage_id = 2")
        cur_raw = conn.execute(
            """
            INSERT INTO media_items (
                storage_id, rel_path, filename, dir_path, stem, ext, media_type,
                file_size, mtime_ns, full_sha256, index_stage, is_missing, created_at, updated_at
            ) VALUES (2, '999. Users/PairUser/IMG_PAIR.dng', 'IMG_PAIR.dng', '999. Users/PairUser',
                      'IMG_PAIR', '.dng', 'raw', ?, ?, ?, 'geocoded', 0, ?, ?)
            """,
            (raw_file.stat().st_size, raw_file.stat().st_mtime_ns, _sha256(raw_file.read_bytes()), now, now),
        )
        raw_mid = int(cur_raw.lastrowid)
        cur_unvisited = conn.execute(
            """
            INSERT INTO media_items (
                storage_id, rel_path, filename, dir_path, stem, ext, media_type,
                file_size, mtime_ns, full_sha256, index_stage, is_missing, created_at, updated_at
            ) VALUES (2, 'Unvisited/NOT_ON_DISK.jpg', 'NOT_ON_DISK.jpg', 'Unvisited',
                      'NOT_ON_DISK', '.jpg', 'photo', 50, 100, 'a' || '0' * 63, 'geocoded', 0, ?, ?)
            """,
            (now, now),
        )
        unvisited_mid = int(cur_unvisited.lastrowid)
        cur_jpg = conn.execute(
            """
            INSERT INTO media_items (
                storage_id, rel_path, filename, dir_path, stem, ext, media_type,
                file_size, mtime_ns, full_sha256, index_stage, is_missing, created_at, updated_at
            ) VALUES (2, '999. Users/PairUser/IMG_PAIR.jpg', 'IMG_PAIR.jpg', '999. Users/PairUser',
                      'IMG_PAIR', '.jpg', 'photo', ?, ?, ?, 'discovered', 0, ?, ?)
            """,
            (jpg_file.stat().st_size, jpg_file.stat().st_mtime_ns, _sha256(jpg_file.read_bytes()), now, now),
        )
        jpg_mid = int(cur_jpg.lastrowid)
        conn.execute(
            """
            INSERT INTO backup_index_queue (storage_id, media_id, rel_path, state, created_at, updated_at)
            VALUES (2, ?, '999. Users/PairUser/IMG_PAIR.jpg', 'pending', ?, ?)
            """,
            (jpg_mid, now, now),
        )

    # 1. Run targeted indexing via drain_index_queue_once
    res_count = backup_env.backup.drain_index_queue_once()
    assert res_count >= 1

    with backup_env.db.read() as conn:
        # Invariant 1: inventory_complete MUST remain 0 (never promoted by partial indexing)
        inv_c = conn.execute(
            "SELECT inventory_complete FROM storage_inventory_state WHERE storage_id = 2"
        ).fetchone()[0]
        assert inv_c == 0

        # Invariant 2: unvisited DB row MUST remain is_missing = 0
        unv_missing = conn.execute(
            "SELECT is_missing FROM media_items WHERE id = ?", (unvisited_mid,)
        ).fetchone()[0]
        assert unv_missing == 0

        # Invariant 3: existing RAW + newly uploaded JPG paired identically to full scan
        jpg_row = conn.execute(
            "SELECT index_stage, index_error, pair_group_id FROM media_items WHERE id = ?", (jpg_mid,)
        ).fetchone()
        raw_row = conn.execute(
            "SELECT pair_group_id FROM media_items WHERE id = ?", (raw_mid,)
        ).fetchone()
        assert jpg_row["index_stage"] == "geocoded"
        assert jpg_row["index_error"] is None
        expected_gid = "2:999. Users/PairUser:img_pair"
        assert jpg_row["pair_group_id"] == expected_gid
        assert raw_row["pair_group_id"] == expected_gid

        # Queue row marked done immediately
        q_state = conn.execute(
            "SELECT state FROM backup_index_queue WHERE media_id = ?", (jpg_mid,)
        ).fetchone()[0]
        assert q_state == "done"

        # group_changed presence event emitted
        gc = conn.execute(
            "SELECT 1 FROM backup_presence_events WHERE media_id = ? AND event_type = 'group_changed'",
            (jpg_mid,),
        ).fetchone()
        assert gc is not None

    # 2. Invariant 5: lease released immediately if targeted indexing cannot run (e.g. quiescing)
    jpg2 = pair_dir / "IMG_LEASE.jpg"
    Image.new("RGB", (64, 64), (10, 200, 30)).save(jpg2, format="JPEG")
    with backup_env.db.write() as conn:
        cur2 = conn.execute(
            """
            INSERT INTO media_items (
                storage_id, rel_path, filename, dir_path, stem, ext, media_type,
                file_size, mtime_ns, full_sha256, index_stage, is_missing, created_at, updated_at
            ) VALUES (2, '999. Users/PairUser/IMG_LEASE.jpg', 'IMG_LEASE.jpg', '999. Users/PairUser',
                      'IMG_LEASE', '.jpg', 'photo', ?, ?, ?, 'discovered', 0, ?, ?)
            """,
            (jpg2.stat().st_size, jpg2.stat().st_mtime_ns, _sha256(jpg2.read_bytes()), now, now),
        )
        mid2 = int(cur2.lastrowid)
        conn.execute(
            """
            INSERT INTO backup_index_queue (storage_id, media_id, rel_path, state, created_at, updated_at)
            VALUES (2, ?, '999. Users/PairUser/IMG_LEASE.jpg', 'pending', ?, ?)
            """,
            (mid2, now, now),
        )

    # Simulate indexer busy during targeted call -> lease must immediately return to 'pending'
    orig_fn = real_indexer.index_media_ids
    real_indexer.index_media_ids = lambda **kwargs: {"ran": False, "reason": "indexer_busy", "processed": 0}
    try:
        backup_env.backup.drain_index_queue_once()
    finally:
        real_indexer.index_media_ids = orig_fn

    with backup_env.db.read() as conn:
        q2 = conn.execute(
            "SELECT state, lease_until FROM backup_index_queue WHERE media_id = ?", (mid2,)
        ).fetchone()
        assert q2["state"] == "pending"
        assert q2["lease_until"] is None


def test_mount_watcher_drains_all_reconnected_incomplete_storages(backup_env):
    from unittest.mock import Mock
    from dasfolio.mount_watcher import DasMountWatcher

    # Mark BOTH storage 1 and storage 2 offline so they reconnect together on one check_once() tick
    with backup_env.db.write() as conn:
        conn.execute("UPDATE storages SET status = 'offline' WHERE id IN (1, 2)")

    scanned_ids: list[int] = []
    busy = {"flag": False}

    mock_indexer = Mock()
    mock_indexer.is_running.side_effect = lambda: busy["flag"]

    def _start_scan(storage_id=None, job_type="incremental", **kwargs):
        scanned_ids.append(int(storage_id))
        busy["flag"] = True

    mock_indexer.start_scan.side_effect = _start_scan

    mw = DasMountWatcher(
        backup_env.db,
        mock_indexer,
        Mock(),
        storage_coord=backup_env.coord,
        mobile_backup=backup_env.backup,
    )

    # Tick 1: both storage 1 & 2 come online -> inventory_complete=0 for both -> storage 1 starts scanning
    transitions = mw.check_once()
    assert {t["storage_id"] for t in transitions if t["status"] == "online"} == {1, 2}
    assert scanned_ids == [1]

    # Storage 1 finishes scan -> inventory_complete=1 for storage 1, indexer idle again
    with backup_env.db.write() as conn:
        conn.execute("UPDATE storage_inventory_state SET inventory_complete = 1 WHERE storage_id = 1")
    busy["flag"] = False

    # Tick 2: DasMountWatcher automatically drains storage 2 (still inventory_complete=0)!
    mw.check_once()
    assert scanned_ids == [1, 2]





