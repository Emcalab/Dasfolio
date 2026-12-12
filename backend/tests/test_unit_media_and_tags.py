"""Unit tests for media classification, excludes, fast hashing, folder-tag rules, and geocoding."""

from __future__ import annotations

import unicodedata
from pathlib import Path

from dasfolio.config import FolderTagRule, match_folder_tag_rules
from dasfolio.geocoder import get_geocoder
from dasfolio.media_utils import classify_media_type, compute_fast_hash, matches_exclude


def test_classify_media_type_all_supported_formats() -> None:
    for ext in (".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".tif"):
        assert classify_media_type(ext) == "photo"
    for ext in (".arw", ".cr2", ".cr3", ".nef", ".raf", ".dng", ".orf", ".rw2"):
        assert classify_media_type(ext) == "raw"
    for ext in (".mp4", ".mov", ".m4v", ".mkv"):
        assert classify_media_type(ext) == "video"
    for ext in (".txt", ".pdf", ".xmp", ".db", ""):
        assert classify_media_type(ext) is None


def test_matches_exclude_patterns() -> None:
    patterns = ["._*", ".DS_Store", ".dasfolio_cache", "*.lrprev"]
    assert matches_exclude("._IMG_001.jpg", "2025/._IMG_001.jpg", patterns) is True
    assert matches_exclude(".DS_Store", ".DS_Store", patterns) is True
    assert matches_exclude("preview.lrprev", "Catalog/preview.lrprev", patterns) is True
    assert matches_exclude("DSC001.ARW", "2025/DSC001.ARW", patterns) is False


def test_compute_fast_hash_deterministic(tmp_path: Path) -> None:
    small = tmp_path / "small.bin"
    small.write_bytes(b"hello-dasfolio-small")
    h1 = compute_fast_hash(small, small.stat().st_size)
    h2 = compute_fast_hash(small, small.stat().st_size)
    assert h1 == h2 and len(h1) > 10

    large = tmp_path / "large.bin"
    large.write_bytes(b"A" * 100_000 + b"B" * 100_000 + b"C" * 100_000)
    hl1 = compute_fast_hash(large, large.stat().st_size)
    # Changing middle bytes changes partial head+mid+tail hash
    large.write_bytes(b"A" * 100_000 + b"Z" * 100_000 + b"C" * 100_000)
    hl2 = compute_fast_hash(large, large.stat().st_size)
    assert hl1 != hl2


def test_match_folder_tag_rules_inheritance_alias_exact_and_nfd() -> None:
    rules = [
        FolderTagRule(keyword="스냅사진", tag_name="", match_mode="contains", enabled=True),
        FolderTagRule(keyword="wedding", tag_name="웨딩스냅", match_mode="contains", enabled=True),
        FolderTagRule(keyword="RAW", tag_name="원본RAW폴더", match_mode="exact", enabled=True),
        FolderTagRule(keyword="disabled_kw", tag_name="무시됨", match_mode="contains", enabled=False),
    ]

    # macOS NFD Korean ancestor folder matches NFC keyword
    nfd_dir = unicodedata.normalize("NFD", "2025_스냅사진/제주/서브폴더")
    tags = match_folder_tag_rules(nfd_dir, "/Volumes/PhotoDAS/Photos", rules)
    assert tags == ["스냅사진"]

    # Case-insensitive alias + exact match
    tags2 = match_folder_tag_rules("2024/Client_Wedding/RAW/Selects", "/Volumes/PhotoDAS", rules)
    assert set(tags2) == {"웨딩스냅", "원본RAW폴더"}

    # Exact mode should NOT match partial segment "MyRAW"
    tags3 = match_folder_tag_rules("2024/MyRAW/disabled_kw", "/Volumes/PhotoDAS", rules)
    assert tags3 == []

    # Storage root folder name itself is also inherited
    tags4 = match_folder_tag_rules("2025/05", "/Volumes/PhotoDAS/스냅사진", rules)
    assert tags4 == ["스냅사진"]


def test_geocoder_korean_and_international_cities() -> None:
    geo = get_geocoder()
    jeju = geo.lookup(33.4996, 126.5312)
    assert jeju is not None and jeju.country == "대한민국" and "제주" in (jeju.admin1 or "")
    tokyo = geo.lookup(35.6762, 139.6503)
    assert tokyo is not None and tokyo.country in ("일본", "Japan")
