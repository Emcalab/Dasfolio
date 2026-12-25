"""Unit tests for DAS volume UUID checks, managed cache guards, strict read-only mode, and LRU eviction."""

from __future__ import annotations

import os
from pathlib import Path

import pytest
from PIL import Image

from dasfolio.media_utils import evict_lru_cache
from dasfolio.volumes import (
    MANAGED_CACHE_MARKER,
    VolumeInfo,
    compute_root_rel_path,
    get_storage_backup_dir,
    get_storage_preview_cache_dir,
    get_storage_thumb_dir,
    is_external_volume_mount,
    is_managed_cache_dir,
    is_path_within_root,
    mark_managed_cache_dir,
    resolve_storage_mount,
    validate_custom_cache_dir,
)


def test_resolve_storage_mount_uuid_mismatch_and_reconnect(tmp_path: Path) -> None:
    root_a = tmp_path / "DiskA" / "Photos"
    root_b = tmp_path / "DiskB" / "Photos"
    root_a.mkdir(parents=True)
    root_b.mkdir(parents=True)

    # 1) UUID mismatch on existing path MUST return offline
    online, _, _ = resolve_storage_mount(
        {
            "volume_uuid": "UUID-ORIG-1111",
            "root_abs_path": str(root_a),
            "last_mount_path": str(tmp_path / "DiskA"),
            "root_rel_path": "Photos",
        },
        mounted_volumes=[VolumeInfo(mount_point=str(tmp_path / "DiskA"), volume_uuid="UUID-OTHER-9999", volume_name="DiskA")],
    )
    assert online is False

    # 2) Shifted mount point reconnects cleanly when UUID matches mounted volume
    online2, resolved_root, resolved_mount = resolve_storage_mount(
        {
            "volume_uuid": "UUID-ORIG-1111",
            "root_abs_path": str(tmp_path / "OldMount" / "Photos"),
            "last_mount_path": str(tmp_path / "OldMount"),
            "root_rel_path": "Photos",
        },
        mounted_volumes=[VolumeInfo(mount_point=str(tmp_path / "DiskB"), volume_uuid="UUID-ORIG-1111", volume_name="DiskB")],
    )
    assert online2 is True
    assert resolved_root == str(root_b)
    assert resolved_mount == str(tmp_path / "DiskB")

    # 3) No UUID recorded -> falls back to directory presence
    online3, resolved3, _ = resolve_storage_mount(
        {"volume_uuid": "", "root_abs_path": str(root_a), "last_mount_path": "/"},
        mounted_volumes=[],
    )
    assert online3 is True
    assert resolved3 == str(root_a)


def test_validate_custom_cache_dir_and_marker_safety(tmp_path: Path) -> None:
    photo_root = tmp_path / "MyDAS" / "Photos"
    photo_root.mkdir(parents=True)

    # Reject system roots, home, equal photo root, parent of photo root, and non-.dasfolio_cache subdir
    with pytest.raises(ValueError):
        validate_custom_cache_dir("/", [photo_root])
    with pytest.raises(ValueError):
        validate_custom_cache_dir(Path.home(), [photo_root])
    with pytest.raises(ValueError):
        validate_custom_cache_dir(photo_root, [photo_root])
    with pytest.raises(ValueError):
        validate_custom_cache_dir(photo_root.parent, [photo_root])
    with pytest.raises(ValueError):
        validate_custom_cache_dir(photo_root / "2025_Jeju", [photo_root])

    # Allow dedicated .dasfolio_cache inside photo root
    ok_inside = validate_custom_cache_dir(photo_root / ".dasfolio_cache" / "previews", [photo_root])
    assert ok_inside.name == "previews"

    # Arbitrary unrelated folder gets isolated into a dedicated `dasfolio_cache` subdir
    arbitrary = tmp_path / "UserFolder"
    arbitrary.mkdir()
    isolated = validate_custom_cache_dir(arbitrary, [photo_root])
    assert isolated.name == "dasfolio_cache"
    assert isolated.parent == arbitrary.resolve()

    # mark_managed_cache_dir refuses to claim a pre-existing non-empty user folder
    non_empty = tmp_path / "HasUserFiles"
    non_empty.mkdir()
    (non_empty / "important.webp").write_bytes(b"user-data")
    mark_managed_cache_dir(non_empty)
    assert is_managed_cache_dir(non_empty) is False
    assert not (non_empty / MANAGED_CACHE_MARKER).exists()

    # Empty folder IS safely claimed
    empty_dir = tmp_path / "FreshCache"
    mark_managed_cache_dir(empty_dir)
    assert is_managed_cache_dir(empty_dir) is True


def test_evict_lru_cache_only_touches_managed_dirs(tmp_path: Path) -> None:
    # Unmanaged folder -> never deletes any webp
    unmanaged = tmp_path / "Unmanaged"
    unmanaged.mkdir()
    u_file = unmanaged / "photo.webp"
    Image.new("RGB", (300, 300), (10, 20, 30)).save(u_file, format="WEBP")
    assert evict_lru_cache(unmanaged, max_gb=0.0000001, force=True) == 0
    assert u_file.exists()

    # Managed folder -> deletes oldest accessed webp files when exceeding cap
    managed = tmp_path / "Managed"
    mark_managed_cache_dir(managed)
    f_old = managed / "0000" / "1.webp"
    f_new = managed / "0000" / "2.webp"
    f_old.parent.mkdir(parents=True)
    Image.new("RGB", (400, 400), (200, 100, 50)).save(f_old, format="WEBP")
    Image.new("RGB", (400, 400), (50, 100, 200)).save(f_new, format="WEBP")
    os.utime(f_old, (1_000_000, 1_000_000))
    os.utime(f_new, (2_000_000, 2_000_000))

    removed = evict_lru_cache(managed, max_gb=0.0000001, force=True)
    assert removed >= 1
    assert not f_old.exists()


def test_strict_das_readonly_and_external_mount_guards(tmp_path: Path) -> None:
    local_t = tmp_path / "local_thumbs"
    local_p = tmp_path / "local_previews"
    st = {
        "status": "online",
        "thumb_location": "das",
        "last_mount_path": "/Volumes/PhotoDAS",
        "root_abs_path": str(tmp_path / "DAS"),
    }

    t_dir, t_loc = get_storage_thumb_dir(st, local_t, "das", strict_das_readonly=True)
    p_dir, p_loc = get_storage_preview_cache_dir(st, local_p, "das", strict_das_readonly=True)
    assert t_loc == "local" and t_dir == local_t
    assert p_loc == "local" and p_dir == local_p
    assert get_storage_backup_dir(st, strict_das_readonly=True) is None

    import sys

    assert is_external_volume_mount("/") is False
    if sys.platform == "darwin":
        assert is_external_volume_mount("/Volumes/Macintosh HD") is False
    assert is_external_volume_mount("/Volumes/PhotoDAS") is True
    assert is_path_within_root(tmp_path / "a" / "b", tmp_path / "a") is True
    assert is_path_within_root(tmp_path / "other", tmp_path / "a") is False
    assert compute_root_rel_path(tmp_path / "vol" / "Photos", tmp_path / "vol") == "Photos"
