"""Backend P0 and P1 safety regression tests for mobile backup, volume guards, and AI indexing:
- P0-2: Stale SHA on another DAS with preserved size+mtime must never falsely dedup & drop a real upload.
- P0-3: Mid-upload disk swap at same mount path (+ diskutil timeout) blocks chunk & complete writes to new disk.
- P0-4: Partial chunk write followed by ENOSPC returns 507, preserves accepted_offset, and resumes cleanly.
- P0-5: Scope removal (upload:append) & device revocation within 60s auth throttle window abort in-flight uploads.
- P1-7: Targeted indexing exception & ran=False immediately restore pending state & attempts, then succeed on retry.
- P1-8: >32 uploads (35 rows) mixing valid/missing/index_error drain cleanly across batches with zero dropped valid photos.
- P1-9: AIWorker live scene path persists aesthetic_score and isolates aesthetic scoring exceptions.
"""

from __future__ import annotations

import errno
import hashlib
import os
import subprocess
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
from fastapi import HTTPException
from PIL import Image

from dasfolio import ai_scene, volumes
from dasfolio.ai_worker import ResumableAIWorker
from dasfolio.app import create_app
from dasfolio.config import BootstrapConfig
from dasfolio.db import Database, utcnow_iso
from dasfolio.indexer import EventBroadcaster, ResumableIndexer
from dasfolio.mobile_backup import MobileBackupService, update_storage_inventory_state
from dasfolio.mobile_security import AuthError, MobileSecurityStore
from dasfolio.storage_coord import StorageOperationCoordinator


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _make_jpeg_bytes(color: tuple[int, int, int], tmp_path: Path, name: str) -> bytes:
    p = tmp_path / name
    Image.new("RGB", (64, 64), color).save(p, format="JPEG")
    return p.read_bytes()


# ---------------------------------------------------------------------------
# P0-2: Stale SHA with preserved size+mtime must never drop upload
# ---------------------------------------------------------------------------


def test_p0_2_stale_sha_with_preserved_mtime_never_drops_upload(tmp_path, monkeypatch):
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "cfg_p02"))
    monkeypatch.setenv("DASFOLIO_DISABLE_KEYCHAIN", "1")
    das1 = tmp_path / "das1"
    das2 = tmp_path / "das2"
    das1.mkdir()
    (das2 / "MobileBackup" / "UserA").mkdir(parents=True)

    app = create_app(
        BootstrapConfig(
            db_path=str(tmp_path / "p02.db"),
            local_thumb_dir=str(tmp_path / "thumbs"),
            local_preview_dir=str(tmp_path / "previews"),
            auth_mode="none",
        )
    )
    state = app.state.dasfolio
    now = utcnow_iso()

    orig_bytes = _make_jpeg_bytes((20, 80, 220), tmp_path, "orig.jpg")
    orig_sha = _sha256(orig_bytes)
    das1_file = das1 / "OLD.jpg"
    das1_file.write_bytes(orig_bytes)
    st_orig = das1_file.stat()

    with state.db.write() as conn:
        conn.execute(
            "INSERT INTO storages (id, name, root_abs_path, last_mount_path, status, created_at, updated_at) VALUES (1, 'DAS1', ?, ?, 'online', ?, ?)",
            (str(das1), str(tmp_path), now, now),
        )
        conn.execute(
            "INSERT INTO storages (id, name, root_abs_path, last_mount_path, status, mobile_backup_base_rel_path, created_at, updated_at) VALUES (2, 'DAS2', ?, ?, 'online', 'MobileBackup', ?, ?)",
            (str(das2), str(tmp_path), now, now),
        )
        update_storage_inventory_state(conn, storage_id=1, complete=True, error_count=0)
        update_storage_inventory_state(conn, storage_id=2, complete=True, error_count=0)
        conn.execute(
            """
            INSERT INTO media_items (
                id, storage_id, rel_path, filename, dir_path, stem, ext, media_type,
                file_size, mtime_ns, full_sha256, index_stage, is_missing, created_at, updated_at
            ) VALUES (1, 1, 'OLD.jpg', 'OLD.jpg', '', 'OLD', '.jpg', 'photo', ?, ?, ?, 'geocoded', 0, ?, ?)
            """,
            (st_orig.st_size, st_orig.st_mtime_ns, orig_sha, now, now),
        )

    # Start upload on DAS2 with the genuine original bytes before DAS1 is mutated
    init_res = state.mobile_backup.init_upload(
        device_id="dev1",
        principal_id="dev1",
        catalog_epoch=1,
        storage_id=2,
        target_subdir="MobileBackup/UserA",
        filename="GENUINE.jpg",
        file_size=len(orig_bytes),
        sha256=orig_sha,
    )
    # Force a reservation if init_upload saw DAS1 before mutation (simulate upload already started)
    if init_res["status"] == "verified_existing":
        # Now mutate DAS1 in-place with EXACT SAME file_size and restored mtime_ns, then re-init!
        mutated = bytearray(orig_bytes)
        mutated[-10] ^= 0xFF
        das1_file.write_bytes(bytes(mutated))
        os.utime(das1_file, ns=(st_orig.st_atime_ns, st_orig.st_mtime_ns))
        # Simulate upload already reserved before stale-SHA check
        with state.db.write() as conn:
            conn.execute("UPDATE media_items SET full_sha256 = NULL WHERE id = 1")
        init_res = state.mobile_backup.init_upload(
            device_id="dev1",
            principal_id="dev1",
            catalog_epoch=1,
            storage_id=2,
            target_subdir="MobileBackup/UserA",
            filename="GENUINE.jpg",
            file_size=len(orig_bytes),
            sha256=orig_sha,
        )
        # Re-plant stale SHA on DAS1 (same size + same mtime_ns, different content!)
        with state.db.write() as conn:
            conn.execute("UPDATE media_items SET full_sha256 = ? WHERE id = 1", (orig_sha,))

    uid = init_res["upload_id"]
    lease = init_res["lease_generation"]
    state.mobile_backup.put_chunk(
        upload_id=uid,
        device_id="dev1",
        catalog_epoch=1,
        offset=0,
        lease_generation=lease,
        data=orig_bytes,
        recheck_auth=lambda: None,
    )
    comp = state.mobile_backup.complete_upload(
        upload_id=uid,
        device_id="dev1",
        catalog_epoch=1,
        lease_generation=lease,
        recheck_auth=lambda: None,
    )
    # Must NOT falsely dedup against mutated DAS1; must publish to DAS2!
    assert comp["status"] == "uploaded"
    published = das2 / "MobileBackup" / "UserA" / "GENUINE.jpg"
    assert published.is_file()
    assert _sha256(published.read_bytes()) == orig_sha


# ---------------------------------------------------------------------------
# P0-3: Mid-upload disk swap at same mount path + diskutil timeout
# ---------------------------------------------------------------------------


def test_p0_3_mid_upload_disk_swap_blocks_writes_to_wrong_volume(tmp_path, monkeypatch):
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "cfg_p03"))
    monkeypatch.setenv("DASFOLIO_DISABLE_KEYCHAIN", "1")
    mount_dir = tmp_path / "BackupHDD1"
    (mount_dir / "MobileBackup" / "UserA").mkdir(parents=True)

    with volumes._DISKUTIL_CACHE_LOCK:
        volumes._DISKUTIL_CACHE.clear()

    plist_a = (
        b'<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>'
        b"<key>VolumeUUID</key><string>UUID-VOL-A</string>"
        b"<key>VolumeName</key><string>BackupHDD1</string>"
        b"<key>FilesystemType</key><string>apfs</string></dict></plist>"
    )
    dev_state = {"st_dev": 1001, "timeout": False}

    real_stat = os.stat

    def fake_stat(p, *args, **kwargs):
        st = real_stat(p, *args, **kwargs)
        if str(p).startswith(str(mount_dir)):
            return SimpleNamespace(
                st_mode=st.st_mode,
                st_ino=st.st_ino,
                st_dev=dev_state["st_dev"],
                st_nlink=st.st_nlink,
                st_uid=st.st_uid,
                st_gid=st.st_gid,
                st_size=st.st_size,
                st_atime=st.st_atime,
                st_mtime=st.st_mtime,
                st_ctime=st.st_ctime,
                st_mtime_ns=st.st_mtime_ns,
            )
        return st

    def fake_run(cmd, **kwargs):
        if dev_state["timeout"]:
            raise subprocess.TimeoutExpired(cmd=cmd, timeout=5)
        return SimpleNamespace(returncode=0, stdout=plist_a)

    monkeypatch.setattr(volumes.os, "stat", fake_stat)
    real_ismount = os.path.ismount
    monkeypatch.setattr(
        volumes.os.path,
        "ismount",
        lambda p: True if str(p) == str(mount_dir) else real_ismount(p),
    )
    monkeypatch.setattr(volumes.subprocess, "run", fake_run)
    monkeypatch.setattr(
        volumes,
        "list_mounted_volumes",
        lambda: [
            volumes.VolumeInfo(
                mount_point=str(mount_dir),
                volume_uuid=volumes._diskutil_info(str(mount_dir)).get("VolumeUUID"),
                volume_name="BackupHDD1",
                filesystem="apfs",
            )
        ],
    )

    app = create_app(
        BootstrapConfig(
            db_path=str(tmp_path / "p03.db"),
            local_thumb_dir=str(tmp_path / "thumbs"),
            local_preview_dir=str(tmp_path / "previews"),
            auth_mode="none",
        )
    )
    state = app.state.dasfolio
    now = utcnow_iso()
    with state.db.write() as conn:
        conn.execute(
            """
            INSERT INTO storages (
                id, name, volume_uuid, root_rel_path, root_abs_path,
                last_mount_path, status, mobile_backup_base_rel_path, created_at, updated_at
            ) VALUES (1, 'VolA', 'UUID-VOL-A', '', ?, ?, 'online', 'MobileBackup', ?, ?)
            """,
            (str(mount_dir), str(mount_dir), now, now),
        )
        update_storage_inventory_state(conn, storage_id=1, complete=True, error_count=0)

    payload = _make_jpeg_bytes((10, 200, 100), tmp_path, "swap.jpg")
    init_res = state.mobile_backup.init_upload(
        device_id="dev1",
        principal_id="dev1",
        catalog_epoch=1,
        storage_id=1,
        target_subdir="MobileBackup/UserA",
        filename="SWAP.jpg",
        file_size=len(payload),
        sha256=_sha256(payload),
    )

    # 1) Swap disk before put_chunk -> put_chunk rejects with 503/403
    dev_state["st_dev"] = 2002
    dev_state["timeout"] = True

    with pytest.raises(HTTPException) as exc_chunk:
        state.mobile_backup.put_chunk(
            upload_id=init_res["upload_id"],
            device_id="dev1",
            catalog_epoch=1,
            offset=0,
            lease_generation=init_res["lease_generation"],
            data=payload,
            recheck_auth=lambda: None,
        )
    assert exc_chunk.value.status_code in (403, 503)

    # 2) Restore Vol A, write chunk cleanly, then swap disk to Vol B + timeout before complete_upload -> 503/403!
    dev_state["st_dev"] = 1001
    dev_state["timeout"] = False
    state.mobile_backup.put_chunk(
        upload_id=init_res["upload_id"],
        device_id="dev1",
        catalog_epoch=1,
        offset=0,
        lease_generation=init_res["lease_generation"],
        data=payload,
        recheck_auth=lambda: None,
    )
    dev_state["st_dev"] = 2002
    dev_state["timeout"] = True
    with pytest.raises(HTTPException) as exc_comp:
        state.mobile_backup.complete_upload(
            upload_id=init_res["upload_id"],
            device_id="dev1",
            catalog_epoch=1,
            lease_generation=init_res["lease_generation"],
            recheck_auth=lambda: None,
        )
    assert exc_comp.value.status_code in (403, 503)
    assert not (mount_dir / "MobileBackup" / "UserA" / "SWAP.jpg").exists()


# ---------------------------------------------------------------------------
# P0-4: Partial chunk write followed by ENOSPC -> 507 -> clean resume
# ---------------------------------------------------------------------------


def test_p0_4_partial_chunk_write_enospc_507_and_clean_resume(tmp_path, monkeypatch):
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "cfg_p04"))
    monkeypatch.setenv("DASFOLIO_DISABLE_KEYCHAIN", "1")
    das = tmp_path / "das_p04"
    (das / "MobileBackup" / "UserA").mkdir(parents=True)

    app = create_app(
        BootstrapConfig(
            db_path=str(tmp_path / "p04.db"),
            local_thumb_dir=str(tmp_path / "thumbs"),
            local_preview_dir=str(tmp_path / "previews"),
            auth_mode="none",
        )
    )
    state = app.state.dasfolio
    now = utcnow_iso()
    with state.db.write() as conn:
        conn.execute(
            "INSERT INTO storages (id, name, root_abs_path, last_mount_path, status, mobile_backup_base_rel_path, created_at, updated_at) VALUES (1, 'DAS', ?, ?, 'online', 'MobileBackup', ?, ?)",
            (str(das), str(tmp_path), now, now),
        )
        update_storage_inventory_state(conn, storage_id=1, complete=True, error_count=0)

    payload = _make_jpeg_bytes((240, 120, 40), tmp_path, "enospc.jpg")
    sha = _sha256(payload)
    init_res = state.mobile_backup.init_upload(
        device_id="dev1",
        principal_id="dev1",
        catalog_epoch=1,
        storage_id=1,
        target_subdir="MobileBackup/UserA",
        filename="ENOSPC.jpg",
        file_size=len(payload),
        sha256=sha,
    )
    uid = init_res["upload_id"]
    lease = init_res["lease_generation"]

    # First attempt: os.write writes 100 bytes then fails with ENOSPC on the second write!
    real_write = os.write
    calls = {"n": 0, "fail": True}

    def flaky_write(fd, buf):
        if calls["fail"]:
            calls["n"] += 1
            if calls["n"] == 1:
                return real_write(fd, buf[:100])
            raise OSError(errno.ENOSPC, "No space left on device")
        return real_write(fd, buf)

    monkeypatch.setattr(os, "write", flaky_write)
    with pytest.raises(HTTPException) as exc_info:
        state.mobile_backup.put_chunk(
            upload_id=uid,
            device_id="dev1",
            catalog_epoch=1,
            offset=0,
            lease_generation=lease,
            data=payload,
            recheck_auth=lambda: None,
        )
    assert exc_info.value.status_code == 507

    # accepted_offset MUST remain 0
    st = state.mobile_backup.get_upload_status(upload_id=uid, device_id="dev1")
    assert st["accepted_offset"] == 0

    # Space freed -> retry same chunk from offset 0 -> ftruncate trims partial 100B -> clean commit!
    calls["fail"] = False
    res_ok = state.mobile_backup.put_chunk(
        upload_id=uid,
        device_id="dev1",
        catalog_epoch=1,
        offset=0,
        lease_generation=lease,
        data=payload,
        recheck_auth=lambda: None,
    )
    assert res_ok["accepted_offset"] == len(payload)
    comp = state.mobile_backup.complete_upload(
        upload_id=uid,
        device_id="dev1",
        catalog_epoch=1,
        lease_generation=lease,
        recheck_auth=lambda: None,
    )
    assert comp["status"] == "uploaded"
    published = das / "MobileBackup" / "UserA" / "ENOSPC.jpg"
    assert _sha256(published.read_bytes()) == sha


# ---------------------------------------------------------------------------
# P0-5: Mid-upload scope removal & device revocation inside 60s throttle window
# ---------------------------------------------------------------------------


def test_p0_5_mid_upload_scope_and_device_revoke_within_throttle_window(tmp_path, monkeypatch):
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "cfg_p05"))
    monkeypatch.setenv("DASFOLIO_DISABLE_KEYCHAIN", "1")
    das = tmp_path / "das_p05"
    (das / "MobileBackup" / "UserA").mkdir(parents=True)

    app = create_app(
        BootstrapConfig(
            db_path=str(tmp_path / "p05.db"),
            local_thumb_dir=str(tmp_path / "thumbs"),
            local_preview_dir=str(tmp_path / "previews"),
            auth_mode="none",
        )
    )
    state = app.state.dasfolio
    sec: MobileSecurityStore = state.mobile_security
    sec.set_personal_passphrase("secret-phrase-05")
    c = sec.create_pairing(preset="owner")
    s = sec.submit_pairing(
        pair_id=c["pair_id"],
        secret_or_code=c["code"],
        passphrase="secret-phrase-05",
        device_name="Phone05",
        platform="ios",
    )
    sec.approve_pairing(s["pair_id"])
    polled = sec.poll_pairing(s["pair_id"], s["poll_secret"])
    dev_id = polled["device_id"]
    raw_token = polled["token"]

    # Prime auth throttle window (60s)
    assert "upload:append" in sec.authenticate_token(raw_token).scopes

    now = utcnow_iso()
    with state.db.write() as conn:
        conn.execute(
            "INSERT INTO storages (id, name, root_abs_path, last_mount_path, status, mobile_backup_base_rel_path, created_at, updated_at) VALUES (1, 'DAS', ?, ?, 'online', 'MobileBackup', ?, ?)",
            (str(das), str(tmp_path), now, now),
        )
        update_storage_inventory_state(conn, storage_id=1, complete=True, error_count=0)

    payload = _make_jpeg_bytes((80, 40, 200), tmp_path, "revoke.jpg")
    init_res = state.mobile_backup.init_upload(
        device_id=dev_id,
        principal_id=dev_id,
        catalog_epoch=1,
        storage_id=1,
        target_subdir="MobileBackup/UserA",
        filename="REVOKE.jpg",
        file_size=len(payload),
        sha256=_sha256(payload),
    )

    def _recheck_upload_scope():
        auth = sec.authenticate_token(raw_token)
        if "upload:append" not in auth.scopes:
            raise HTTPException(403, "upload:append scope revoked")

    # 1) Remove upload:append scope BEFORE chunk commit -> put_chunk must fail with 403 & leave offset 0
    sec.update_device_scopes(dev_id, preset="friend_readonly")
    with pytest.raises(HTTPException) as exc_scope:
        state.mobile_backup.put_chunk(
            upload_id=init_res["upload_id"],
            device_id=dev_id,
            catalog_epoch=1,
            offset=0,
            lease_generation=init_res["lease_generation"],
            data=payload,
            recheck_auth=_recheck_upload_scope,
        )
    assert exc_scope.value.status_code == 403
    assert state.mobile_backup.get_upload_status(upload_id=init_res["upload_id"], device_id=dev_id)["accepted_offset"] == 0

    # Restore scope, write chunk, then REVOKE device before complete_upload -> must raise AuthError & not publish!
    sec.update_device_scopes(dev_id, preset="owner")
    state.mobile_backup.put_chunk(
        upload_id=init_res["upload_id"],
        device_id=dev_id,
        catalog_epoch=1,
        offset=0,
        lease_generation=init_res["lease_generation"],
        data=payload,
        recheck_auth=_recheck_upload_scope,
    )
    sec.revoke_device(dev_id, reason="lost_phone")
    with pytest.raises(AuthError):
        state.mobile_backup.complete_upload(
            upload_id=init_res["upload_id"],
            device_id=dev_id,
            catalog_epoch=1,
            lease_generation=init_res["lease_generation"],
            recheck_auth=_recheck_upload_scope,
        )
    assert not (das / "MobileBackup" / "UserA" / "REVOKE.jpg").exists()


# ---------------------------------------------------------------------------
# P1-7 & P1-8: Targeted indexing failure recovery & >32 mixed batch drain
# ---------------------------------------------------------------------------


def test_p1_7_and_p1_8_targeted_index_recovery_and_over_32_mixed_batches(tmp_path):
    db_path = tmp_path / "p178.db"
    db = Database(db_path)
    coord = StorageOperationCoordinator()
    broadcaster = EventBroadcaster()
    indexer = ResumableIndexer(
        db,
        BootstrapConfig(
            db_path=str(db_path),
            local_thumb_dir=str(tmp_path / "thumbs"),
            local_preview_dir=str(tmp_path / "previews"),
        ),
        broadcaster,
    )
    backup = MobileBackupService(db, coord, indexer, broadcaster)
    das = tmp_path / "das_35"
    sub = das / "MobileBackup" / "U"
    sub.mkdir(parents=True)
    now = utcnow_iso()

    with db.write() as conn:
        conn.execute(
            "INSERT INTO storages (id, name, root_abs_path, last_mount_path, status, mobile_backup_base_rel_path, created_at, updated_at) VALUES (1, 'DAS35', ?, ?, 'online', 'MobileBackup', ?, ?)",
            (str(das), str(tmp_path), now, now),
        )
        update_storage_inventory_state(conn, storage_id=1, complete=True, error_count=0)

    sample_jpg = _make_jpeg_bytes((30, 160, 210), tmp_path, "sample.jpg")
    valid_mids: list[int] = []
    missing_mid = 0
    error_mid = 0

    with db.write() as conn:
        # 33 valid photos + 1 missing file + 1 pre-marked index_error = 35 rows (>32 batch limit!)
        for i in range(1, 34):
            fp = sub / f"OK_{i:02d}.jpg"
            fp.write_bytes(sample_jpg)
            st = fp.stat()
            mid = int(
                conn.execute(
                    """
                    INSERT INTO media_items (
                        storage_id, rel_path, filename, dir_path, stem, ext, media_type,
                        file_size, mtime_ns, full_sha256, index_stage, is_missing, created_at, updated_at
                    ) VALUES (1, ?, ?, 'MobileBackup/U', ?, '.jpg', 'photo', ?, ?, ?, 'discovered', 0, ?, ?)
                    """,
                    (f"MobileBackup/U/OK_{i:02d}.jpg", f"OK_{i:02d}.jpg", f"OK_{i:02d}", st.st_size, st.st_mtime_ns, _sha256(sample_jpg), now, now),
                ).lastrowid
            )
            valid_mids.append(mid)
            conn.execute(
                "INSERT INTO backup_index_queue (storage_id, media_id, rel_path, state, created_at, updated_at) VALUES (1, ?, ?, 'pending', ?, ?)",
                (mid, f"MobileBackup/U/OK_{i:02d}.jpg", now, now),
            )
        missing_mid = int(
            conn.execute(
                """
                INSERT INTO media_items (
                    storage_id, rel_path, filename, dir_path, stem, ext, media_type,
                    file_size, mtime_ns, full_sha256, index_stage, is_missing, created_at, updated_at
                ) VALUES (1, 'MobileBackup/U/GONE.jpg', 'GONE.jpg', 'MobileBackup/U', 'GONE', '.jpg', 'photo', 10, 1, 'm1', 'discovered', 1, ?, ?)
                """,
                (now, now),
            ).lastrowid
        )
        conn.execute(
            "INSERT INTO backup_index_queue (storage_id, media_id, rel_path, state, created_at, updated_at) VALUES (1, ?, 'MobileBackup/U/GONE.jpg', 'pending', ?, ?)",
            (missing_mid, now, now),
        )
        error_mid = int(
            conn.execute(
                """
                INSERT INTO media_items (
                    storage_id, rel_path, filename, dir_path, stem, ext, media_type,
                    file_size, mtime_ns, full_sha256, index_stage, index_error, is_missing, created_at, updated_at
                ) VALUES (1, 'MobileBackup/U/ERR.jpg', 'ERR.jpg', 'MobileBackup/U', 'ERR', '.jpg', 'photo', 10, 1, 'e1', 'geocoded', 'corrupt_jpeg', 0, ?, ?)
                """,
                (now, now),
            ).lastrowid
        )
        conn.execute(
            "INSERT INTO backup_index_queue (storage_id, media_id, rel_path, state, created_at, updated_at) VALUES (1, ?, 'MobileBackup/U/ERR.jpg', 'pending', ?, ?)",
            (error_mid, now, now),
        )

    # P1-7: Simulate index_media_ids raising exception -> rows restored to pending with attempts=0
    orig_index = indexer.index_media_ids
    indexer.index_media_ids = lambda **kw: (_ for _ in ()).throw(RuntimeError("transient disk hiccup"))
    backup.drain_index_queue_once()
    with db.read() as conn:
        pending_after_exc = conn.execute(
            "SELECT COUNT(*) FROM backup_index_queue WHERE state = 'pending' AND attempts = 0"
        ).fetchone()[0]
        failed_bad = conn.execute(
            "SELECT COUNT(*) FROM backup_index_queue WHERE state = 'failed' AND media_id IN (?, ?)",
            (missing_mid, error_mid),
        ).fetchone()[0]
    assert pending_after_exc == 33
    assert failed_bad == 2

    # Restore real indexer -> Drain 1 processes 32, Drain 2 processes remaining 1!
    indexer.index_media_ids = orig_index
    backup.drain_index_queue_once()
    with db.read() as conn:
        done_1 = conn.execute("SELECT COUNT(*) FROM backup_index_queue WHERE state = 'done'").fetchone()[0]
        pend_1 = conn.execute("SELECT COUNT(*) FROM backup_index_queue WHERE state = 'pending'").fetchone()[0]
    assert done_1 == 32
    assert pend_1 == 1

    backup.drain_index_queue_once()
    with db.read() as conn:
        done_2 = conn.execute("SELECT COUNT(*) FROM backup_index_queue WHERE state = 'done'").fetchone()[0]
        geocoded_valid = conn.execute(
            "SELECT COUNT(*) FROM media_items WHERE is_missing = 0 AND index_stage = 'geocoded' AND index_error IS NULL"
        ).fetchone()[0]
    assert done_2 == 33
    assert geocoded_valid == 33


# ---------------------------------------------------------------------------
# P1-9: AIWorker live aesthetic_score persistence & exception isolation
# ---------------------------------------------------------------------------


def test_p1_9_ai_worker_live_aesthetic_score_and_exception_isolation(tmp_path, monkeypatch):
    db_path = tmp_path / "p19.db"
    db = Database(db_path)
    das = tmp_path / "das_ai"
    das.mkdir()
    now = utcnow_iso()

    p1 = das / "GOOD.jpg"
    p2 = das / "ERR_SCORE.jpg"
    Image.new("RGB", (64, 64), (255, 180, 60)).save(p1, format="JPEG")
    Image.new("RGB", (64, 64), (20, 20, 20)).save(p2, format="JPEG")

    with db.write() as conn:
        conn.execute(
            "INSERT INTO storages (id, name, root_abs_path, last_mount_path, status, created_at, updated_at) VALUES (1, 'DAS', ?, ?, 'online', ?, ?)",
            (str(das), str(tmp_path), now, now),
        )
        for mid, fname in [(1, "GOOD.jpg"), (2, "ERR_SCORE.jpg")]:
            conn.execute(
                """
                INSERT INTO media_items (
                    id, storage_id, rel_path, filename, dir_path, stem, ext, media_type,
                    file_size, mtime_ns, full_sha256, index_stage, is_missing, hidden,
                    thumb_rel_path, thumb_location, created_at, updated_at
                ) VALUES (?, 1, ?, ?, '', ?, '.jpg', 'photo', 1000, 1, ?, 'geocoded', 0, 0,
                          't.webp', 'local', ?, ?)
                """,
                (mid, fname, fname, fname[:-4], f"sha_{mid}", now, now),
            )
            conn.execute(
                "INSERT INTO ai_media_state (media_id, face_stage, scene_stage, geoclip_stage, updated_at) VALUES (?, 'done', 'pending', 'skipped', ?)",
                (mid, now),
            )

    good_vec = np.array([0.9, 0.1, 0.0, 0.0], dtype=np.float32)
    err_vec = np.array([0.1, 0.9, 0.0, 0.0], dtype=np.float32)

    class FakeSceneEngine:
        def _ensure_loaded(self, model_id=""):
            return None

        def embed_and_classify(self, path, confidence_threshold=0.78, model_id=""):
            v = err_vec if "ERR_SCORE" in str(path) else good_vec
            return v, [("풍경", 0.92)]

        def score_aesthetic_vector(self, img_vec, model_id=""):
            if float(img_vec[1]) > 0.5:
                raise RuntimeError("aesthetic scoring boom")
            return 42.5

    monkeypatch.setattr("dasfolio.ai_worker.get_scene_engine", lambda: FakeSceneEngine())
    worker = ResumableAIWorker(
        db,
        BootstrapConfig(
            db_path=str(db_path),
            local_thumb_dir=str(tmp_path / "thumbs"),
            local_preview_dir=str(tmp_path / "previews"),
        ),
        EventBroadcaster(),
    )
    worker._run(mode="scene", storage_id=1, year=None, dir_path=None, reprocess_errors=False)
    assert worker._status.state == "completed", worker._status.to_dict()

    with db.read() as conn:
        r1 = conn.execute(
            "SELECT m.aesthetic_score, a.scene_stage, a.scene_embedding_blob FROM media_items m JOIN ai_media_state a ON a.media_id = m.id WHERE m.id = 1"
        ).fetchone()
        r2 = conn.execute(
            "SELECT m.aesthetic_score, a.scene_stage, a.scene_embedding_blob FROM media_items m JOIN ai_media_state a ON a.media_id = m.id WHERE m.id = 2"
        ).fetchone()

    assert r1["aesthetic_score"] == 42.5
    assert r1["scene_stage"] == "done"
    assert r1["scene_embedding_blob"] is not None
    # Photo 2: aesthetic exception isolated -> scene_stage='done' and embedding preserved!
    assert r2["aesthetic_score"] is None
    assert r2["scene_stage"] == "done"
    assert r2["scene_embedding_blob"] is not None


def test_dng_included_in_both_photo_and_raw_filters_web_and_mobile(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """iPhone ProRAW (.dng) remains media_type='raw' in storage stats,
    matches both 'photo' and 'raw' filters without duplicates, and respects stack_pairs."""
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "cfg_dng"))
    monkeypatch.setenv("DASFOLIO_DISABLE_KEYCHAIN", "1")
    from fastapi.testclient import TestClient

    from dasfolio.album_rules import build_media_types_clause, parse_media_types

    # Pure helper check
    c_photo, p_photo = build_media_types_clause(parse_media_types("photo"), "m")
    assert c_photo is not None and ".dng" in c_photo and p_photo == ["photo"]
    c_raw, p_raw = build_media_types_clause(parse_media_types("raw"), "m")
    assert c_raw == "m.media_type = ?" and p_raw == ["raw"]
    c_both, p_both = build_media_types_clause(parse_media_types("photo,raw"), "m")
    assert c_both == "m.media_type IN (?, ?)" and p_both == ["photo", "raw"]

    db_path = tmp_path / "dng_filter.db"
    root = tmp_path / "das"
    root.mkdir()
    app = create_app(
        BootstrapConfig(
            db_path=str(db_path),
            local_thumb_dir=str(tmp_path / "thumbs"),
            local_preview_dir=str(tmp_path / "previews"),
            auth_mode="none",
        )
    )
    state = app.state.dasfolio
    now = utcnow_iso()
    with state.db.write() as conn:
        conn.execute(
            """
            INSERT INTO storages (
                id, name, root_abs_path, root_rel_path, volume_uuid, volume_name,
                last_mount_path, thumb_location, status, auto_sync_enabled, created_at, updated_at
            ) VALUES (1, 'DAS', ?, '', 'V1', 'Vol1', ?, 'local', 'online', 1, ?, ?)
            """,
            (str(root), str(root), now, now),
        )
        rows = [
            (1, "normal.jpg", ".jpg", "photo", None),
            (2, "iphone_proraw.DNG", ".dng", "raw", None),
            (3, "canon.CR3", ".cr3", "raw", None),
            (4, "paired.jpg", ".jpg", "photo", "pair-1"),
            (5, "paired.dng", ".dng", "raw", "pair-1"),
            (6, "clip.mov", ".mov", "video", None),
        ]
        for mid, fname, ext, mtype, pair_id in rows:
            conn.execute(
                """
                INSERT INTO media_items (
                    id, storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                    pair_group_id, file_size, mtime_ns, index_stage, is_missing, hidden,
                    created_at, updated_at
                ) VALUES (?, 1, ?, '', ?, ?, ?, ?, ?, 1000, 1, 'geocoded', 0, 0, ?, ?)
                """,
                (mid, fname, fname, Path(fname).stem, ext, mtype, pair_id, now, now),
            )

    client = TestClient(app)

    # Web /api/media?media_type=photo (stack_pairs=true default):
    # includes normal.jpg, standalone iphone_proraw.DNG, paired.jpg; excludes canon.CR3, paired.dng, clip.mov
    r_photo = client.get("/api/media", params={"media_type": "photo", "stack_pairs": "true"})
    assert r_photo.status_code == 200
    assert {it["filename"] for it in r_photo.json()["items"]} == {
        "normal.jpg",
        "iphone_proraw.DNG",
        "paired.jpg",
    }

    # Web /api/media?media_type=raw: includes both DNGs and CR3
    r_raw = client.get("/api/media", params={"media_type": "raw"})
    assert r_raw.status_code == 200
    assert {it["filename"] for it in r_raw.json()["items"]} == {
        "iphone_proraw.DNG",
        "canon.CR3",
        "paired.dng",
    }

    # Web /api/media?media_type=photo,raw: no duplicates!
    r_both = client.get("/api/media", params={"media_type": "photo,raw"})
    assert r_both.status_code == 200
    fnames = [it["filename"] for it in r_both.json()["items"]]
    assert len(fnames) == len(set(fnames)) == 5
    assert "clip.mov" not in fnames

    # Web /api/media?media_type=video: only clip.mov (no DNG)
    r_vid = client.get("/api/media", params={"media_type": "video"})
    assert r_vid.status_code == 200
    assert {it["filename"] for it in r_vid.json()["items"]} == {"clip.mov"}


def test_indexer_preserves_full_sha256_on_indexed_presence_event(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Post-backup indexing must preserve already-confirmed full_sha256 & file_size
    on the 'indexed' presence event so mobile clients never wipe backup badges."""
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "cfg_sha_keep"))
    monkeypatch.setenv("DASFOLIO_DISABLE_KEYCHAIN", "1")
    root = tmp_path / "das"
    root.mkdir()
    img_bytes = _make_jpeg_bytes((120, 180, 90), tmp_path, "backed_up.jpg")
    (root / "backed_up.jpg").write_bytes(img_bytes)
    expected_sha = _sha256(img_bytes)

    app = create_app(
        BootstrapConfig(
            db_path=str(tmp_path / "sha_keep.db"),
            local_thumb_dir=str(tmp_path / "thumbs"),
            local_preview_dir=str(tmp_path / "previews"),
            auth_mode="none",
        )
    )
    state = app.state.dasfolio
    now = utcnow_iso()
    st_stat = (root / "backed_up.jpg").stat()
    with state.db.write() as conn:
        conn.execute(
            """
            INSERT INTO storages (
                id, name, root_abs_path, root_rel_path, volume_uuid, volume_name,
                last_mount_path, thumb_location, status, auto_sync_enabled, created_at, updated_at
            ) VALUES (1, 'MobileBackup', ?, '', NULL, 'Vol1', ?, 'local', 'online', 1, ?, ?)
            """,
            (str(root), str(root), now, now),
        )
        conn.execute(
            """
            INSERT INTO media_items (
                id, storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                file_size, mtime_ns, full_sha256, index_stage, is_missing, hidden,
                created_at, updated_at
            ) VALUES (1, 1, 'backed_up.jpg', '', 'backed_up.jpg', 'backed_up', '.jpg', 'photo',
                      ?, ?, ?, 'discovered', 0, 0, ?, ?)
            """,
            (st_stat.st_size, st_stat.st_mtime_ns, expected_sha, now, now),
        )

    ran = state.indexer.index_media_ids(1, [1])
    assert ran["ran"] is True and ran["ok"] == 1

    with state.db.read() as conn:
        ev = conn.execute(
            """
            SELECT event_type, file_size, full_sha256
            FROM backup_presence_events
            WHERE media_id = 1
            ORDER BY revision DESC LIMIT 1
            """
        ).fetchone()
    assert ev is not None
    assert ev["event_type"] == "indexed"
    assert ev["file_size"] == st_stat.st_size
    assert ev["full_sha256"] == expected_sha
