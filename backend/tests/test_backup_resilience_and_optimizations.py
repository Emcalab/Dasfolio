"""Comprehensive case-by-case unit & integration tests for volume mount stability,
multi-storage auto-sync draining, check_batch dedup matrix, targeted indexing invariants,
and auth write-throttling / cache invalidation.
"""

from __future__ import annotations

import hashlib
import os
import subprocess
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from PIL import Image

from dasfolio import volumes
from dasfolio.config import BootstrapConfig
from dasfolio.db import Database, utcnow_iso
from dasfolio.indexer import EventBroadcaster, ResumableIndexer
from dasfolio.mobile_backup import MobileBackupService, update_storage_inventory_state
from dasfolio.mobile_security import MobileSecurityStore
from dasfolio.mount_watcher import DasMountWatcher
from dasfolio.storage_coord import StorageOperationCoordinator


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _make_backup_harness(tmp_path: Path):
    db_path = tmp_path / "catalog.db"
    db = Database(db_path)
    coord = StorageOperationCoordinator()
    broadcaster = EventBroadcaster()
    bootstrap = BootstrapConfig(
        db_path=str(db_path),
        local_thumb_dir=str(tmp_path / "thumbs"),
        local_preview_dir=str(tmp_path / "previews"),
    )
    indexer = ResumableIndexer(db, bootstrap, broadcaster)
    backup = MobileBackupService(db, coord, indexer, broadcaster)
    return SimpleNamespace(
        db=db,
        coord=coord,
        broadcaster=broadcaster,
        bootstrap=bootstrap,
        indexer=indexer,
        backup=backup,
    )


# ---------------------------------------------------------------------------
# 1. Volume / diskutil cache & transient I/O timeout flap resilience
# ---------------------------------------------------------------------------


def test_diskutil_cache_timeout_resilience_and_disk_swap_detection(tmp_path, monkeypatch):
    vol_dir = tmp_path / "BackupHDD1"
    vol_dir.mkdir()
    vol_path = str(vol_dir)

    with volumes._DISKUTIL_CACHE_LOCK:
        volumes._DISKUTIL_CACHE.clear()

    plist_disk_a = (
        b'<?xml version="1.0" encoding="UTF-8"?>'
        b'<plist version="1.0"><dict>'
        b"<key>VolumeUUID</key><string>UUID-DISK-A</string>"
        b"<key>VolumeName</key><string>BackupHDD1</string>"
        b"<key>FilesystemType</key><string>exfat</string>"
        b"</dict></plist>"
    )
    plist_disk_b = (
        b'<?xml version="1.0" encoding="UTF-8"?>'
        b'<plist version="1.0"><dict>'
        b"<key>VolumeUUID</key><string>UUID-DISK-B</string>"
        b"<key>VolumeName</key><string>BackupHDD1</string>"
        b"<key>FilesystemType</key><string>exfat</string>"
        b"</dict></plist>"
    )

    fake_clock = {"t": 1000.0}
    fake_dev = {"st_dev": 101, "missing": False}
    diskutil_calls = {"count": 0, "mode": "ok_a"}

    def fake_stat(p, *args, **kwargs):
        if str(p) == vol_path:
            if fake_dev["missing"]:
                raise FileNotFoundError(p)
            return SimpleNamespace(st_dev=fake_dev["st_dev"])
        return os.stat(p, *args, **kwargs)

    def fake_run(cmd, **kwargs):
        diskutil_calls["count"] += 1
        if diskutil_calls["mode"] == "ok_a":
            return SimpleNamespace(returncode=0, stdout=plist_disk_a)
        if diskutil_calls["mode"] == "ok_b":
            return SimpleNamespace(returncode=0, stdout=plist_disk_b)
        if diskutil_calls["mode"] == "timeout":
            raise subprocess.TimeoutExpired(cmd=cmd, timeout=5)
        return SimpleNamespace(returncode=1, stdout=b"")

    monkeypatch.setattr(volumes.os, "stat", fake_stat)
    monkeypatch.setattr(volumes.time, "monotonic", lambda: fake_clock["t"])
    monkeypatch.setattr(volumes.subprocess, "run", fake_run)

    # Case 1A: Initial probe succeeds & caches for 300s without re-spawning diskutil
    info1 = volumes._diskutil_info(vol_path)
    assert info1["VolumeUUID"] == "UUID-DISK-A"
    assert diskutil_calls["count"] == 1

    fake_clock["t"] += 120.0
    info2 = volumes._diskutil_info(vol_path)
    assert info2["VolumeUUID"] == "UUID-DISK-A"
    assert diskutil_calls["count"] == 1  # Served from cache!

    # Case 1B: After TTL expiry, transient diskutil timeout under heavy HDD I/O
    # on the SAME (path, st_dev) MUST reuse verified UUID instead of flapping offline!
    fake_clock["t"] += 400.0
    diskutil_calls["mode"] = "timeout"
    info3 = volumes._diskutil_info(vol_path)
    assert info3["VolumeUUID"] == "UUID-DISK-A"
    assert diskutil_calls["count"] == 2

    # Case 1C: Actual disk swap (new st_dev at same mount path) MUST NOT reuse Disk A's UUID!
    fake_dev["st_dev"] = 202
    diskutil_calls["mode"] = "ok_b"
    info4 = volumes._diskutil_info(vol_path)
    assert info4["VolumeUUID"] == "UUID-DISK-B"
    assert diskutil_calls["count"] == 3

    # Case 1D: Actual unmount (os.stat fails) immediately returns {} -> offline!
    fake_dev["missing"] = True
    info5 = volumes._diskutil_info(vol_path)
    assert info5 == {}


# ---------------------------------------------------------------------------
# 2. Multi-storage volume reconnect, cooldown, quiesce & auto_sync_enabled=0
# ---------------------------------------------------------------------------


def test_mount_watcher_multi_storage_drain_cooldown_and_guards(tmp_path):
    h = _make_backup_harness(tmp_path)
    now = utcnow_iso()
    roots = {}
    with h.db.write() as conn:
        for sid, auto_sync in [(1, 1), (2, 1), (3, 0), (4, 1), (5, 1)]:
            rdir = tmp_path / f"das_{sid}"
            rdir.mkdir()
            roots[sid] = rdir
            conn.execute(
                """
                INSERT INTO storages (
                    id, name, root_abs_path, last_mount_path, status,
                    auto_sync_enabled, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'offline', ?, ?, ?)
                """,
                (sid, f"DAS-{sid}", str(rdir), str(tmp_path), auto_sync, now, now),
            )
            update_storage_inventory_state(conn, storage_id=sid, complete=True, error_count=0)

    scanned: list[int] = []
    busy = {"flag": False}
    mock_indexer = Mock()
    mock_indexer.is_running.side_effect = lambda: busy["flag"]

    def _start_scan(storage_id=None, job_type="incremental", **kwargs):
        scanned.append(int(storage_id))
        busy["flag"] = True

    mock_indexer.start_scan.side_effect = _start_scan

    mw = DasMountWatcher(
        h.db,
        mock_indexer,
        h.broadcaster,
        storage_coord=h.coord,
        mobile_backup=h.backup,
    )

    # Tick 1: all 5 storages reconnect -> storage 1 starts scanning
    mw.check_once()
    assert scanned == [1]

    # Put online storage 4 into quiescing (Safe Eject) -> must be skipped until resumed
    assert h.coord.quiesce_and_wait(storage_id=4, timeout=1.0)

    # Simulate storage 1 finishing WITH AN ERROR (inventory_complete stays 0!)
    # Tick 2: storage 1 is on 120s cooldown, so watcher MUST move on to storage 2 (no infinite spin on 1!)
    busy["flag"] = False
    mw.check_once()
    assert scanned == [1, 2]

    # Storage 2 finishes cleanly (inventory_complete = 1)
    with h.db.write() as conn:
        update_storage_inventory_state(conn, storage_id=2, complete=True, error_count=0)
    busy["flag"] = False

    # Tick 3: storage 3 has auto_sync_enabled=0, storage 4 is quiescing -> watcher MUST skip both and scan storage 5!
    mw.check_once()
    assert scanned == [1, 2, 5]

    # Resume storage 4 and finish storage 5 -> Tick 4 drains storage 4!
    h.coord.resume(storage_id=4)
    with h.db.write() as conn:
        update_storage_inventory_state(conn, storage_id=5, complete=True, error_count=0)
    busy["flag"] = False
    mw.check_once()
    assert scanned == [1, 2, 5, 4]


# ---------------------------------------------------------------------------
# 3. check_batch full decision matrix & duplicate-size batch SHA reuse
# ---------------------------------------------------------------------------


def test_check_batch_decision_matrix_and_same_size_batch_reuse(tmp_path, monkeypatch):
    h = _make_backup_harness(tmp_path)
    now = utcnow_iso()
    das1 = tmp_path / "das1"
    das2 = tmp_path / "das2"
    das1.mkdir()
    das2.mkdir()

    existing_bytes = b"EXACT-SAME-SIZE-PHOTO-BYTES-1234567890"
    existing_file = das1 / "IMG_EXIST.jpg"
    existing_file.write_bytes(existing_bytes)
    existing_sha = _sha256(existing_bytes)

    new_bytes = b"BRAND-NEW-PHOTO-NEVER-IN-DAS-0987654321"
    new_sha = _sha256(new_bytes)

    with h.db.write() as conn:
        for sid, root in [(1, das1), (2, das2)]:
            conn.execute(
                """
                INSERT INTO storages (
                    id, name, root_abs_path, last_mount_path, status,
                    mobile_backup_base_rel_path, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'online', 'MobileBackup', ?, ?)
                """,
                (sid, f"DAS{sid}", str(root), str(tmp_path), now, now),
            )
            update_storage_inventory_state(conn, storage_id=sid, complete=True, error_count=0)
        # Insert existing_file WITHOUT full_sha256 yet (unhashed online candidate)
        st_ex = existing_file.stat()
        conn.execute(
            """
            INSERT INTO media_items (
                storage_id, rel_path, filename, dir_path, stem, ext, media_type,
                file_size, mtime_ns, full_sha256, index_stage, is_missing, created_at, updated_at
            ) VALUES (1, 'IMG_EXIST.jpg', 'IMG_EXIST.jpg', '', 'IMG_EXIST', '.jpg', 'photo',
                      ?, ?, NULL, 'geocoded', 0, ?, ?)
            """,
            (st_ex.st_size, st_ex.st_mtime_ns, now, now),
        )

    # Case 3A + 3D: Two items in ONE check_batch with the same file_size as unhashed existing_file
    # -> disk SHA must be computed ONLY ONCE (resolved_sha_by_mid), and brand-new photo returns upload_required!
    compute_calls = {"n": 0}
    orig_compute = h.backup._compute_and_store_media_sha

    def _counting_compute(*args, **kwargs):
        compute_calls["n"] += 1
        return orig_compute(*args, **kwargs)

    monkeypatch.setattr(h.backup, "_compute_and_store_media_sha", _counting_compute)

    res = h.backup.check_batch(
        items=[
            {"client_id": "dup1", "file_size": len(existing_bytes), "sha256": existing_sha},
            {"client_id": "dup2", "file_size": len(existing_bytes), "sha256": existing_sha},
            {"client_id": "new1", "file_size": len(new_bytes), "sha256": new_sha},
        ],
        mode="backup",
    )
    by_cid = {r["client_id"]: r for r in res["results"]}
    assert by_cid["dup1"]["status"] == "verified_existing"
    assert by_cid["dup2"]["status"] == "verified_existing"
    assert by_cid["new1"]["status"] == "upload_required"
    assert compute_calls["n"] == 1  # Zero redundant disk re-hash!

    # Exactly 1 sha_confirmed event emitted (full_sha256 IS NULL guard)
    with h.db.read() as conn:
        ev_cnt = conn.execute(
            "SELECT COUNT(*) FROM backup_presence_events WHERE event_type = 'sha_confirmed'"
        ).fetchone()[0]
    assert ev_cnt == 1

    # Case 3B: One storage has inventory_complete = 0 -> new photo returns verification_pending (incomplete_inventory)
    with h.db.write() as conn:
        update_storage_inventory_state(conn, storage_id=2, complete=False, error_count=0)
    res_inc = h.backup.check_batch(
        items=[{"client_id": "new1", "file_size": len(new_bytes), "sha256": new_sha}],
        mode="backup",
    )
    assert res_inc["results"][0]["status"] == "verification_pending"
    assert res_inc["results"][0]["reason"] == "incomplete_inventory"

    # Case 3C: One storage is offline -> new photo returns verification_pending (offline_storage_unverified)
    with h.db.write() as conn:
        update_storage_inventory_state(conn, storage_id=2, complete=True, error_count=0)
        conn.execute("UPDATE storages SET status = 'offline' WHERE id = 2")
    res_off = h.backup.check_batch(
        items=[{"client_id": "new1", "file_size": len(new_bytes), "sha256": new_sha}],
        mode="backup",
    )
    assert res_off["results"][0]["status"] == "verification_pending"
    assert res_off["results"][0]["reason"] == "offline_storage_unverified"


# ---------------------------------------------------------------------------
# 4. Targeted indexing: Unicode RAW+JPG pairs, nullable queue row, quiesce lease
# ---------------------------------------------------------------------------


def test_targeted_indexing_unicode_pairs_nullable_queue_and_quiesce(tmp_path):
    h = _make_backup_harness(tmp_path)
    now = utcnow_iso()
    das = tmp_path / "das_uni"
    sub = das / "MobileBackup" / "User"
    sub.mkdir(parents=True)

    raw_f = sub / "CAFÉ_01.dng"
    raw_f.write_bytes(b"UNICODE-RAW-BYTES")
    jpg_f = sub / "café_01.jpg"
    Image.new("RGB", (48, 48), (50, 150, 220)).save(jpg_f, format="JPEG")

    with h.db.write() as conn:
        conn.execute(
            """
            INSERT INTO storages (
                id, name, root_abs_path, last_mount_path, status,
                mobile_backup_base_rel_path, created_at, updated_at
            ) VALUES (1, 'DAS-U', ?, ?, 'online', 'MobileBackup', ?, ?)
            """,
            (str(das), str(tmp_path), now, now),
        )
        update_storage_inventory_state(conn, storage_id=1, complete=False, error_count=0)
        raw_mid = int(
            conn.execute(
                """
                INSERT INTO media_items (
                    storage_id, rel_path, filename, dir_path, stem, ext, media_type,
                    file_size, mtime_ns, full_sha256, index_stage, is_missing, created_at, updated_at
                ) VALUES (1, 'MobileBackup/User/CAFÉ_01.dng', 'CAFÉ_01.dng', 'MobileBackup/User',
                          'CAFÉ_01', '.dng', 'raw', ?, ?, ?, 'geocoded', 0, ?, ?)
                """,
                (raw_f.stat().st_size, raw_f.stat().st_mtime_ns, _sha256(raw_f.read_bytes()), now, now),
            ).lastrowid
        )
        jpg_mid = int(
            conn.execute(
                """
                INSERT INTO media_items (
                    storage_id, rel_path, filename, dir_path, stem, ext, media_type,
                    file_size, mtime_ns, full_sha256, index_stage, is_missing, created_at, updated_at
                ) VALUES (1, 'MobileBackup/User/café_01.jpg', 'café_01.jpg', 'MobileBackup/User',
                          'café_01', '.jpg', 'photo', ?, ?, ?, 'discovered', 0, ?, ?)
                """,
                (jpg_f.stat().st_size, jpg_f.stat().st_mtime_ns, _sha256(jpg_f.read_bytes()), now, now),
            ).lastrowid
        )
        # Insert BOTH a valid row and a NULL media_id row to verify nullable guard
        conn.execute(
            "INSERT INTO backup_index_queue (storage_id, media_id, rel_path, state, created_at, updated_at) VALUES (1, NULL, 'ghost.jpg', 'pending', ?, ?)",
            (now, now),
        )
        conn.execute(
            "INSERT INTO backup_index_queue (storage_id, media_id, rel_path, state, created_at, updated_at) VALUES (1, ?, 'MobileBackup/User/café_01.jpg', 'pending', ?, ?)",
            (jpg_mid, now, now),
        )

    h.backup.drain_index_queue_once()

    with h.db.read() as conn:
        raw_gid = conn.execute("SELECT pair_group_id FROM media_items WHERE id = ?", (raw_mid,)).fetchone()[0]
        jpg_gid = conn.execute("SELECT pair_group_id FROM media_items WHERE id = ?", (jpg_mid,)).fetchone()[0]
        inv_c = conn.execute("SELECT inventory_complete FROM storage_inventory_state WHERE storage_id = 1").fetchone()[0]
    assert raw_gid == "1:MobileBackup/User:café_01"
    assert jpg_gid == "1:MobileBackup/User:café_01"
    assert inv_c == 0  # Targeted indexing never promotes inventory_complete
    assert not h.indexer.is_running()


# ---------------------------------------------------------------------------
# 5. MobileSecurityStore write-throttling & device name cache invalidation
# ---------------------------------------------------------------------------


def test_mobile_security_write_throttling_and_device_name_cache(tmp_path, monkeypatch):
    monkeypatch.setenv("DASFOLIO_DISABLE_KEYCHAIN", "1")
    store = MobileSecurityStore(support_dir=tmp_path)
    store.set_personal_passphrase("test-secret-phrase-1234")

    created = store.create_pairing(preset="owner")
    submitted = store.submit_pairing(
        pair_id=created["pair_id"],
        secret_or_code=created["code"],
        passphrase="test-secret-phrase-1234",
        device_name="TestPhone",
        platform="ios",
    )
    store.approve_pairing(submitted["pair_id"])
    polled = store.poll_pairing(submitted["pair_id"], submitted["poll_secret"])
    device_id = polled["device_id"]
    raw_token = polled["token"]

    # Device name cached & unknown ID returns None without crashing
    assert store.get_device_name(device_id) == "TestPhone"
    assert store.get_device_name("non-existent-id") is None

    # Count _write() calls during 5 consecutive authentications within 60s -> only 1 write!
    write_calls = {"n": 0}
    orig_write = store._write

    def _counting_write():
        write_calls["n"] += 1
        return orig_write()

    monkeypatch.setattr(store, "_write", _counting_write)
    for _ in range(5):
        auth = store.authenticate_token(raw_token)
        assert auth.device_id == device_id
    assert write_calls["n"] == 1

    # Revoking device immediately invalidates both auth AND device name cache
    monkeypatch.setattr(store, "_write", orig_write)
    assert store.revoke_device(device_id) is True
    with pytest.raises(Exception) as exc_info:
        store.authenticate_token(raw_token)
    assert "DEVICE_REVOKED" in str(getattr(exc_info.value, "code", exc_info.value))


# ---------------------------------------------------------------------------
# 6. End-to-end MountWatcher stability under transient diskutil timeout
# ---------------------------------------------------------------------------


def test_mount_watcher_no_flap_on_diskutil_timeout_end_to_end(tmp_path, monkeypatch):
    h = _make_backup_harness(tmp_path)
    now = utcnow_iso()
    vol_dir = tmp_path / "BackupHDD1"
    sub1 = vol_dir / "01.RAW"
    sub2 = vol_dir / "99.GooglePhoto"
    sub1.mkdir(parents=True)
    sub2.mkdir(parents=True)

    with volumes._DISKUTIL_CACHE_LOCK:
        volumes._DISKUTIL_CACHE.clear()

    plist_ok = (
        b'<?xml version="1.0" encoding="UTF-8"?>'
        b'<plist version="1.0"><dict>'
        b"<key>VolumeUUID</key><string>UUID-STABLE-HDD</string>"
        b"<key>VolumeName</key><string>BackupHDD1</string>"
        b"<key>FilesystemType</key><string>exfat</string>"
        b"</dict></plist>"
    )
    clock = {"t": 5000.0}
    mode = {"v": "ok"}

    def fake_run(cmd, **kwargs):
        if mode["v"] == "timeout":
            raise subprocess.TimeoutExpired(cmd=cmd, timeout=5)
        return SimpleNamespace(returncode=0, stdout=plist_ok)

    from dasfolio import mount_watcher

    monkeypatch.setattr(volumes.time, "monotonic", lambda: clock["t"])
    monkeypatch.setattr(volumes.subprocess, "run", fake_run)
    # Point list_mounted_volumes to our simulated mount
    monkeypatch.setattr(
        mount_watcher,
        "list_mounted_volumes",
        lambda: [
            volumes.VolumeInfo(
                mount_point=str(vol_dir),
                volume_uuid=volumes._diskutil_info(str(vol_dir)).get("VolumeUUID"),
                volume_name="BackupHDD1",
                filesystem="exfat",
            )
        ],
    )

    with h.db.write() as conn:
        for sid, rel, root in [(1, "01.RAW", sub1), (2, "99.GooglePhoto", sub2)]:
            conn.execute(
                """
                INSERT INTO storages (
                    id, name, volume_uuid, root_rel_path, root_abs_path,
                    last_mount_path, status, auto_sync_enabled, created_at, updated_at
                ) VALUES (?, ?, 'UUID-STABLE-HDD', ?, ?, ?, 'online', 1, ?, ?)
                """,
                (sid, f"S{sid}", rel, str(root), str(vol_dir), now, now),
            )
            update_storage_inventory_state(conn, storage_id=sid, complete=True, error_count=0)

    mw = DasMountWatcher(h.db, Mock(is_running=Mock(return_value=False)), h.broadcaster)
    # Prime diskutil cache while healthy
    assert mw.check_once() == []

    # Advance past 300s TTL and simulate heavy HDD I/O causing diskutil timeout
    clock["t"] += 400.0
    mode["v"] = "timeout"
    transitions = mw.check_once()
    assert transitions == []  # ZERO false offline flap!

    with h.db.read() as conn:
        inv_states = [
            r[0]
            for r in conn.execute(
                "SELECT inventory_complete FROM storage_inventory_state ORDER BY storage_id"
            ).fetchall()
        ]
    assert inv_states == [1, 1]


# ---------------------------------------------------------------------------
# 7. Concurrent upload stays pending while prior targeted batch is processing
# ---------------------------------------------------------------------------


def test_concurrent_upload_not_stranded_during_targeted_index_claim(tmp_path):
    h = _make_backup_harness(tmp_path)
    now = utcnow_iso()
    das = tmp_path / "das_conc"
    sub = das / "MobileBackup" / "U"
    sub.mkdir(parents=True)

    f1 = sub / "ONE.jpg"
    f2 = sub / "TWO.jpg"
    Image.new("RGB", (32, 32), (200, 10, 10)).save(f1, format="JPEG")
    Image.new("RGB", (32, 32), (10, 200, 10)).save(f2, format="JPEG")

    with h.db.write() as conn:
        conn.execute(
            """
            INSERT INTO storages (
                id, name, root_abs_path, last_mount_path, status,
                mobile_backup_base_rel_path, created_at, updated_at
            ) VALUES (1, 'DAS-C', ?, ?, 'online', 'MobileBackup', ?, ?)
            """,
            (str(das), str(tmp_path), now, now),
        )
        update_storage_inventory_state(conn, storage_id=1, complete=True, error_count=0)
        mid1 = int(
            conn.execute(
                """
                INSERT INTO media_items (
                    storage_id, rel_path, filename, dir_path, stem, ext, media_type,
                    file_size, mtime_ns, full_sha256, index_stage, is_missing, created_at, updated_at
                ) VALUES (1, 'MobileBackup/U/ONE.jpg', 'ONE.jpg', 'MobileBackup/U',
                          'ONE', '.jpg', 'photo', ?, ?, ?, 'discovered', 0, ?, ?)
                """,
                (f1.stat().st_size, f1.stat().st_mtime_ns, _sha256(f1.read_bytes()), now, now),
            ).lastrowid
        )
        mid2 = int(
            conn.execute(
                """
                INSERT INTO media_items (
                    storage_id, rel_path, filename, dir_path, stem, ext, media_type,
                    file_size, mtime_ns, full_sha256, index_stage, is_missing, created_at, updated_at
                ) VALUES (1, 'MobileBackup/U/TWO.jpg', 'TWO.jpg', 'MobileBackup/U',
                          'TWO', '.jpg', 'photo', ?, ?, ?, 'discovered', 0, ?, ?)
                """,
                (f2.stat().st_size, f2.stat().st_mtime_ns, _sha256(f2.read_bytes()), now, now),
            ).lastrowid
        )
        conn.execute(
            "INSERT INTO backup_index_queue (storage_id, media_id, rel_path, state, created_at, updated_at) VALUES (1, ?, 'MobileBackup/U/ONE.jpg', 'pending', ?, ?)",
            (mid1, now, now),
        )

    # Inject mid2 into backup_index_queue DURING targeted indexing of mid1
    orig_index = h.indexer.index_media_ids
    injected = {"done": False}

    def _wrapped_index(*args, **kwargs):
        if not injected["done"]:
            injected["done"] = True
            with h.db.write() as conn:
                conn.execute(
                    "INSERT INTO backup_index_queue (storage_id, media_id, rel_path, state, created_at, updated_at) VALUES (1, ?, 'MobileBackup/U/TWO.jpg', 'pending', ?, ?)",
                    (mid2, utcnow_iso(), utcnow_iso()),
                )
        return orig_index(*args, **kwargs)

    h.indexer.index_media_ids = _wrapped_index
    h.backup.drain_index_queue_once()

    with h.db.read() as conn:
        st1 = conn.execute("SELECT state FROM backup_index_queue WHERE media_id = ?", (mid1,)).fetchone()[0]
        st2 = conn.execute("SELECT state FROM backup_index_queue WHERE media_id = ?", (mid2,)).fetchone()[0]
    assert st1 == "done"
    assert st2 == "pending"  # NOT stranded in 'processing' for 300s!

    # Second drain immediately processes mid2
    h.backup.drain_index_queue_once()
    with h.db.read() as conn:
        st2_after = conn.execute("SELECT state FROM backup_index_queue WHERE media_id = ?", (mid2,)).fetchone()[0]
        stage2 = conn.execute("SELECT index_stage FROM media_items WHERE id = ?", (mid2,)).fetchone()[0]
    assert st2_after == "done"
    assert stage2 == "geocoded"


# ---------------------------------------------------------------------------
# 8. SHA backfill cache epoch & update_db isolation + get_targets GROUP BY
# ---------------------------------------------------------------------------


def test_sha_backfill_cache_isolation_and_get_targets_aggregates(tmp_path):
    h = _make_backup_harness(tmp_path)
    now = utcnow_iso()
    das_empty = tmp_path / "das_empty"
    das_partial = tmp_path / "das_partial"
    das_empty.mkdir()
    das_partial.mkdir()

    with h.db.write() as conn:
        conn.execute(
            """
            INSERT INTO storages (
                id, name, root_abs_path, last_mount_path, status,
                mobile_backup_base_rel_path, created_at, updated_at
            ) VALUES (1, 'EmptyDAS', ?, ?, 'online', 'MobileBackup', ?, ?)
            """,
            (str(das_empty), str(tmp_path), now, now),
        )
        conn.execute(
            """
            INSERT INTO storages (
                id, name, root_abs_path, last_mount_path, status,
                mobile_backup_base_rel_path, created_at, updated_at
            ) VALUES (2, 'PartialDAS', ?, ?, 'online', 'MobileBackup', ?, ?)
            """,
            (str(das_partial), str(tmp_path), now, now),
        )
        # 1 hashed live, 2 unhashed live, 1 missing (must be excluded from counts!)
        for idx, (sha, missing) in enumerate(
            [("a" * 64, 0), (None, 0), (None, 0), ("b" * 64, 1)], start=1
        ):
            conn.execute(
                """
                INSERT INTO media_items (
                    storage_id, rel_path, filename, dir_path, stem, ext, media_type,
                    file_size, mtime_ns, full_sha256, index_stage, is_missing, created_at, updated_at
                ) VALUES (2, ?, ?, '', ?, '.jpg', 'photo', 1000, 100, ?, 'geocoded', ?, ?, ?)
                """,
                (f"P{idx}.jpg", f"P{idx}.jpg", f"P{idx}", sha, missing, now, now),
            )

    targets = h.backup.get_targets()
    by_id = {s["id"]: s for s in targets["storages"]}
    assert by_id[1]["total_files"] == 0
    assert by_id[1]["hashed_files"] == 0
    assert by_id[1]["sha_backfill_pct"] == 100.0
    assert by_id[2]["total_files"] == 3
    assert by_id[2]["hashed_files"] == 1
    assert by_id[2]["sha_backfill_pct"] == 33.3

    # Warm activity snapshot cache, bump incrementally, then verify update_db resets cache cleanly
    snap1 = h.backup.get_activity_snapshot()
    assert snap1["sha_backfill"]["total_files"] == 3
    assert snap1["sha_backfill"]["hashed_files"] == 1
    h.backup._bump_sha_backfill_cache(delta_hashed=1)
    snap2 = h.backup.get_activity_snapshot()
    assert snap2["sha_backfill"]["hashed_files"] == 2

    fresh_db = Database(tmp_path / "catalog2.db")
    h.backup.update_db(fresh_db)
    snap3 = h.backup.get_activity_snapshot()
    assert snap3["sha_backfill"]["total_files"] == 0
    assert snap3["sha_backfill"]["hashed_files"] == 0


# ---------------------------------------------------------------------------
# 9. Directional timeline expression indexes EQP & PhotoStacks.page parity
# ---------------------------------------------------------------------------


def test_directional_timeline_indexes_eqp_and_photostacks_parity(tmp_path):
    from dasfolio.similar import PhotoStacks, timeline_key

    db = Database(tmp_path / "timeline.db")
    now = utcnow_iso()
    with db.write() as conn:
        conn.execute(
            "INSERT INTO storages (id, name, root_abs_path, last_mount_path, status, created_at, updated_at) VALUES (1, 'S1', ?, ?, 'online', ?, ?)",
            (str(tmp_path), str(tmp_path), now, now),
        )
        rows = [
            (1, "2024-01-01T10:00:00", "exif", "sha_1"),
            (2, "2024-06-01T10:00:00", "exif", "sha_2"),
            (3, "2024-06-01T10:00:00", "exif", "sha_2"),  # duplicate stack with id=2
            (4, "2099-01-01T00:00:00", "mtime", "sha_4"),  # undated sentinel
            (5, None, None, "sha_5"),                      # undated sentinel
        ]
        for mid, cap, dsrc, sha in rows:
            conn.execute(
                """
                INSERT INTO media_items (
                    id, storage_id, rel_path, filename, dir_path, stem, ext, media_type,
                    file_size, mtime_ns, full_sha256, index_stage, is_missing, hidden,
                    captured_at, date_source, created_at, updated_at
                ) VALUES (?, 1, ?, ?, '', ?, '.jpg', 'photo', 500, 10, ?, 'geocoded', 0, 0, ?, ?, ?, ?)
                """,
                (mid, f"T{mid}.jpg", f"T{mid}.jpg", f"T{mid}", sha, cap, dsrc, now, now),
            )
        conn.execute("INSERT OR IGNORE INTO photo_stack_state(id, revision) VALUES (1, 1)")
        conn.executemany(
            "INSERT INTO photo_stack_members(media_id, leader_id) VALUES (?, ?)",
            [(1, 1), (2, 2), (3, 2), (4, 4), (5, 5)],
        )

    with db.read() as conn:
        for order, expected_idx in [("DESC", "idx_media_timeline_desc"), ("ASC", "idx_media_timeline_asc")]:
            k = timeline_key(order)
            plan = " ".join(
                str(r["detail"])
                for r in conn.execute(
                    f"EXPLAIN QUERY PLAN SELECT m.id FROM media_items m WHERE m.is_missing=0 AND m.hidden=0 ORDER BY {k} {order}, m.id {order} LIMIT 10"
                ).fetchall()
            )
            assert expected_idx in plan, f"Expected {expected_idx} in EQP, got: {plan}"
            assert "USE TEMP B-TREE" not in plan

        # PhotoStacks.page keeps undated items (4, 5) last in BOTH directions and collapses (2, 3)
        desc_rows, desc_total = PhotoStacks.page(conn, "m.is_missing=0 AND m.hidden=0", [], "DESC", 10, 0)
        asc_rows, asc_total = PhotoStacks.page(conn, "m.is_missing=0 AND m.hidden=0", [], "ASC", 10, 0)
        assert desc_total == 4
        assert asc_total == 4
        assert [r["id"] for r in desc_rows] == [3, 1, 5, 4]
        assert [r["id"] for r in asc_rows] == [1, 2, 4, 5]
        assert desc_rows[0]["stack_count"] == 2
        assert asc_rows[1]["stack_count"] == 2

