"""End-to-end backend tests for Dasfolio Phase 1."""

from __future__ import annotations

import os
import subprocess
import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from dasfolio.app import create_app
from dasfolio.geocoder import get_geocoder
from dasfolio.media_utils import find_binary


def _make_jpeg(path: Path, color: tuple[int, int, int], size=(640, 480)) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    im = Image.new("RGB", size, color=color)
    im.save(path, format="JPEG", quality=92)


def _stamp_exif(path: Path, dt: str, lat: float | None = None, lon: float | None = None, model: str = "ILCE-7M4") -> None:
    exiftool = find_binary("exiftool")
    if not exiftool:
        return
    cmd = [
        exiftool,
        "-overwrite_original",
        f"-DateTimeOriginal={dt}",
        f"-CreateDate={dt}",
        "-Make=SONY",
        f"-Model={model}",
        "-LensModel=FE 35mm F1.4 GM",
        "-FNumber=1.4",
        "-ISO=200",
    ]
    if lat is not None and lon is not None:
        cmd.extend([
            f"-GPSLatitude={abs(lat)}",
            f"-GPSLatitudeRef={'N' if lat >= 0 else 'S'}",
            f"-GPSLongitude={abs(lon)}",
            f"-GPSLongitudeRef={'E' if lon >= 0 else 'W'}",
        ])
    cmd.append(str(path))
    subprocess.run(cmd, capture_output=True, check=False)


def _make_mp4(path: Path) -> bool:
    ffmpeg = find_binary("ffmpeg")
    if not ffmpeg:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(
        [
            ffmpeg,
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:s=320x240:d=1",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            str(path),
        ],
        capture_output=True,
        check=False,
    )
    return proc.returncode == 0 and path.exists()


def _wait_indexer_done(client: TestClient, timeout: float = 20.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        st = client.get("/api/indexer/status").json()
        if st["state"] in ("completed", "error", "idle", "safe_to_eject", "paused"):
            return st
        time.sleep(0.15)
    return client.get("/api/indexer/status").json()


def test_offline_korean_and_global_geocoder() -> None:
    geo = get_geocoder()
    seoul = geo.lookup(37.5172, 127.0473)
    assert seoul is not None
    assert seoul.country == "대한민국"
    assert seoul.admin1 == "서울특별시"
    assert "강남구" in seoul.admin2

    jeju = geo.lookup(33.4622, 126.3114)
    assert jeju is not None
    assert jeju.admin1 == "제주특별자치도"
    assert "애월" in jeju.admin2

    tokyo = geo.lookup(35.6762, 139.6503)
    assert tokyo is not None
    assert tokyo.country == "일본"


def test_full_pipeline_indexing_pairing_gps_interpolation_audit_and_settings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg_dir = tmp_path / "app_support"
    das_root = tmp_path / "MockDAS" / "Photos"
    das_root.mkdir(parents=True)
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))

    # 1) Create sample media:
    # - iPhone photo with GPS in Seoul Gangnam at 2025:05:10 14:00:00
    p_gps = das_root / "2025_Seoul" / "IMG_20250510_140000.jpg"
    _make_jpeg(p_gps, (220, 80, 60))
    _stamp_exif(p_gps, "2025:05:10 14:00:00", lat=37.5172, lon=127.0473, model="iPhone 16 Pro")

    # - Camera photo WITHOUT GPS taken 25 minutes later (should get inferred_time GPS!)
    p_nogps = das_root / "2025_Seoul" / "DSC00001.jpg"
    _make_jpeg(p_nogps, (40, 160, 220))
    _stamp_exif(p_nogps, "2025:05:10 14:25:00", lat=None, lon=None, model="ILCE-7M4")

    # - Exact duplicate of p_nogps in another folder
    p_dup = das_root / "Copies" / "DSC00001_copy.jpg"
    p_dup.parent.mkdir(parents=True, exist_ok=True)
    p_dup.write_bytes(p_nogps.read_bytes())

    # - Filename-date fallback photo without EXIF
    p_fallback = das_root / "Downloads" / "2024-11-03_cafe.png"
    p_fallback.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (400, 300), (100, 200, 120)).save(p_fallback, format="PNG")

    # - Ignored AppleDouble junk file
    junk = das_root / "2025_Seoul" / "._IMG_20250510_140000.jpg"
    junk.write_bytes(b"appledouble")

    # - Video file
    p_vid = das_root / "2025_Seoul" / "CLIP_20250510.mp4"
    has_video = _make_mp4(p_vid)

    app = create_app(enable_mount_watcher=False)
    with TestClient(app) as client:
        # Health & Settings check
        assert client.get("/api/health").status_code == 200
        settings_res = client.get("/api/settings").json()
        assert settings_res["runtime"]["on_das_connect"] == "auto_sync"

        # Register DAS storage and run scan
        create_res = client.post(
            "/api/storages",
            json={
                "name": "테스트 DAS",
                "root_abs_path": str(das_root),
                "thumb_location": "local",
                "start_scan_now": True,
            },
        )
        assert create_res.status_code == 200
        storage_id = create_res.json()["id"]

        final_st = _wait_indexer_done(client)
        assert final_st["state"] == "completed"
        assert final_st["percent"] == 100.0

        # Query indexed media
        media_res = client.get("/api/media").json()
        expected_count = 4 + (1 if has_video else 0)
        assert media_res["total"] == expected_count

        by_name = {it["filename"]: it for it in media_res["items"]}
        assert "._IMG_20250510_140000.jpg" not in by_name
        assert by_name["IMG_20250510_140000.jpg"]["place_admin2"] == "강남구"
        # Time-proximity GPS interpolation worked for DSC00001.jpg!
        assert by_name["DSC00001.jpg"]["gps_source"] == "inferred_time"
        assert by_name["DSC00001.jpg"]["place_admin2"] == "강남구"
        # Filename date fallback worked for 2024-11-03_cafe.png!
        assert by_name["2024-11-03_cafe.png"]["date_source"] == "filename"
        assert by_name["2024-11-03_cafe.png"]["capture_year"] == 2024

        # Thumbnail & preview endpoints work
        mid = by_name["DSC00001.jpg"]["id"]
        assert client.get(f"/api/media/{mid}/thumb").status_code == 200
        assert client.get(f"/api/media/{mid}/preview").status_code == 200

        # Video Range streaming works
        if has_video:
            vid_id = by_name["CLIP_20250510.mp4"]["id"]
            r_vid = client.get(f"/api/media/{vid_id}/original", headers={"Range": "bytes=0-1023"})
            assert r_vid.status_code == 206

        # Batch tagging, rating, pick_flag, album
        alb = client.post("/api/albums", json={"name": "서울 스냅", "media_ids": [mid]}).json()
        batch_res = client.post(
            "/api/media/batch",
            json={
                "media_ids": [mid],
                "favorite": True,
                "rating": 5,
                "pick_flag": "pick",
                "add_tags": ["베스트컷", "스냅"],
            },
        )
        assert batch_res.json()["updated"] == 1

        # Search via FTS5
        search_res = client.get("/api/media", params={"q": "베스트컷"}).json()
        assert search_res["total"] == 1
        assert search_res["items"][0]["id"] == mid

        # Move file on disk -> rescan should preserve tags, rating, album!
        moved_path = das_root / "MovedFolder" / "DSC00001_renamed.jpg"
        moved_path.parent.mkdir(parents=True, exist_ok=True)
        p_nogps.rename(moved_path)

        client.post("/api/indexer/start", json={"storage_id": storage_id, "job_type": "incremental"})
        _wait_indexer_done(client)

        detail = client.get(f"/api/media/{mid}").json()
        assert detail["filename"] == "DSC00001_renamed.jpg"
        assert detail["rating"] == 5
        assert detail["favorite"] == 1
        assert any(t["name"] == "베스트컷" for t in detail["tags"])
        assert any(a["id"] == alb["id"] for a in detail["albums"])

        # Audit detects duplicate pair!
        audit = client.get("/api/audit/summary").json()
        assert audit["summary"]["duplicate_groups"] >= 1

        # Safe eject quiesce (pause only: quiesced but disk not ejected yet)
        eject_res = client.post("/api/indexer/safe-eject", json={"eject_volumes": False}).json()
        assert eject_res["state"] == "safe_to_eject"
        assert eject_res["tasks_quiesced"] is True
        assert eject_res["volumes_ejected"] is False
        assert eject_res["safe_to_unplug"] is False

        eject_vol_res = client.post("/api/indexer/safe-eject", json={"eject_volumes": True}).json()
        assert eject_vol_res["safe_to_unplug"] is True
        assert eject_vol_res["ejected"] == []  # tmp_path is on internal disk, never ejected!
        assert len(eject_vol_res["skipped_internal"]) >= 1

        # Backup & Settings update
        bkp = client.post("/api/settings/backup").json()
        assert bkp["ok"] is True
        upd = client.patch("/api/settings/runtime", json={"indexer_workers": 6}).json()
        assert upd["runtime"]["indexer_workers"] == 6

        # Finder path traversal security check (must block escaping storage root)
        bad_finder = client.post(
            "/api/system/reveal-in-finder",
            json={"storage_id": storage_id, "dir_path": "../../..", "mode": "open_dir"},
        )
        assert bad_finder.status_code == 403

        # DB path migration check
        new_db = tmp_path / "migrated_db" / "dasfolio.db"
        sw = client.post(
            "/api/settings/db-path",
            json={"db_path": str(new_db), "mode": "migrate"},
        )
        assert sw.status_code == 200
        assert new_db.exists()
        assert client.get("/api/media").json()["total"] == expected_count

        # Built React SPA served directly by FastAPI (when frontend/dist is present)
        if (Path(__file__).resolve().parents[2] / "frontend" / "dist" / "index.html").is_file():
            spa_res = client.get("/")
            assert spa_res.status_code == 200
            assert "Dasfolio" in spa_res.text

        # Dashboard analytics endpoint check
        dash = client.get("/api/dashboard").json()
        assert dash["overview"]["total_items"] == expected_count
        assert dash["rates"]["indexed_rate"] == 100.0
        assert dash["rates"]["curated_rate"] > 0.0
        assert len(dash["by_year"]) >= 1
        assert len(dash["featured"]) >= 1


def test_phase2_high_precision_face_reid_and_people_workflow(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import numpy as np
    from dasfolio.ai_face import embedding_to_blob

    cfg_dir = tmp_path / "app_support_ai"
    das_root = tmp_path / "MockDAS_AI"
    das_root.mkdir(parents=True)
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))
    monkeypatch.setenv("HOME", str(tmp_path / "fake_home"))

    # Create 3 sample photos
    for idx in range(3):
        p = das_root / f"portrait_{idx}.jpg"
        _make_jpeg(p, (120 + idx * 30, 100, 140))

    app = create_app(enable_mount_watcher=False)
    with TestClient(app) as client:
        res = client.post(
            "/api/storages",
            json={"name": "AI 테스트 DAS", "root_abs_path": str(das_root), "start_scan_now": True},
        )
        assert res.status_code == 200
        _wait_indexer_done(client)

        media = client.get("/api/media").json()["items"]
        assert len(media) == 3
        m0, m1, m2 = media[0]["id"], media[1]["id"], media[2]["id"]

        # Seed deterministic synthetic 512-dim face embeddings for Alice (2 clear + 1 medium review) & Bob (1 clear)
        # Plus a second face in m1 that also resembles Alice slightly less -> tests same-photo mutual exclusion!
        rng = np.random.default_rng(42)
        v_alice = rng.normal(size=512).astype(np.float32)
        v_alice /= np.linalg.norm(v_alice)
        v_bob = rng.normal(size=512).astype(np.float32)
        v_bob /= np.linalg.norm(v_bob)

        def noisy(base: np.ndarray, mix: float) -> bytes:
            noise = rng.normal(size=512).astype(np.float32)
            noise /= np.linalg.norm(noise)
            v = base * mix + noise * np.sqrt(max(0.0, 1.0 - mix * mix))
            return embedding_to_blob(v)

        state = app.state.dasfolio
        with state.db.write() as conn:
            # Face 1 (m0): Alice representative (high quality)
            f_alice_rep = int(
                conn.execute(
                    """
                    INSERT INTO face_detections (
                        media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, blur_score,
                        pose_yaw, quality_pass, match_state, embedding_blob, created_at
                    ) VALUES (?, 0.2, 0.2, 0.3, 0.3, 0.96, 120.0, 0.05, 1, 'unassigned', ?, '2026-01-01T00:00:00Z')
                    """,
                    (m0, embedding_to_blob(v_alice)),
                ).lastrowid
            )
            # Face 2 (m1): Alice high-similarity match (~0.88)
            f_alice_match = int(
                conn.execute(
                    """
                    INSERT INTO face_detections (
                        media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, blur_score,
                        pose_yaw, quality_pass, match_state, embedding_blob, created_at
                    ) VALUES (?, 0.1, 0.2, 0.25, 0.25, 0.92, 95.0, 0.10, 1, 'unassigned', ?, '2026-01-01T00:00:00Z')
                    """,
                    (m1, noisy(v_alice, 0.88)),
                ).lastrowid
            )
            # Face 3 (m1): Same photo as Face 2, slightly lower Alice match (~0.75) -> MUST be blocked by mutual exclusion!
            f_alice_dup_same_photo = int(
                conn.execute(
                    """
                    INSERT INTO face_detections (
                        media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, blur_score,
                        pose_yaw, quality_pass, match_state, embedding_blob, created_at
                    ) VALUES (?, 0.6, 0.2, 0.25, 0.25, 0.90, 90.0, 0.10, 1, 'unassigned', ?, '2026-01-01T00:00:00Z')
                    """,
                    (m1, noisy(v_alice, 0.75)),
                ).lastrowid
            )
            # Face 4 (m2): Medium-confidence Alice (~0.54) -> MUST land in needs_review queue, NOT auto_confirmed!
            f_alice_review = int(
                conn.execute(
                    """
                    INSERT INTO face_detections (
                        media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, blur_score,
                        pose_yaw, quality_pass, match_state, embedding_blob, created_at
                    ) VALUES (?, 0.2, 0.2, 0.25, 0.25, 0.91, 80.0, 0.15, 1, 'unassigned', ?, '2026-01-01T00:00:00Z')
                    """,
                    (m2, noisy(v_alice, 0.54)),
                ).lastrowid
            )
            # Face 5 (m2): Bob distinct person
            f_bob = int(
                conn.execute(
                    """
                    INSERT INTO face_detections (
                        media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, blur_score,
                        pose_yaw, quality_pass, match_state, embedding_blob, created_at
                    ) VALUES (?, 0.6, 0.2, 0.25, 0.25, 0.94, 100.0, 0.05, 1, 'unassigned', ?, '2026-01-01T00:00:00Z')
                    """,
                    (m2, embedding_to_blob(v_bob)),
                ).lastrowid
            )

        # 1) Representative face proposals should cluster Alice's faces first!
        props = client.get("/api/ai/faces/proposals").json()["proposals"]
        assert len(props) >= 2
        assert props[0]["count"] >= 2

        # 2) Label Alice's representative face -> runs high-precision Re-ID immediately!
        lbl = client.post(
            "/api/ai/faces/label",
            json={"face_id": f_alice_rep, "name": "김민지", "add_as_prototype": True, "run_reid_now": True},
        ).json()
        assert lbl["ok"] is True
        alice_pid = lbl["person_id"]
        assert lbl["reid"]["auto_confirmed"] == 1  # ONLY f_alice_match (mutual exclusion blocked f_alice_dup_same_photo!)
        assert lbl["reid"]["needs_review"] == 1  # f_alice_review queued for review!

        # Repeating the same match must not rewrite unchanged photo search indexes.
        from unittest.mock import patch
        with patch.object(state.db, "refresh_fts_for_media", wraps=state.db.refresh_fts_for_media) as refresh:
            assert client.post("/api/ai/reid/run").json()["reid"] == lbl["reid"]
            refresh.assert_not_called()

        # 3) Search by person name in main gallery & person_id filter
        by_name = client.get("/api/media", params={"q": "김민지"}).json()
        assert by_name["total"] == 2
        by_pid = client.get("/api/media", params={"person_id": alice_pid}).json()
        assert by_pid["total"] == 2

        # 4) Verify DetailModal receives face overlays
        detail = client.get(f"/api/media/{m1}").json()
        assert len(detail["faces"]) == 2
        states = {f["id"]: f["match_state"] for f in detail["faces"]}
        assert states[f_alice_match] == "auto_confirmed"
        assert states[f_alice_dup_same_photo] == "unassigned"

        # 5) Review queue contains f_alice_review; 1-click confirm_as_prototype works!
        rq = client.get("/api/ai/faces/review-queue").json()["items"]
        assert len(rq) == 1
        assert rq[0]["face_id"] == f_alice_review
        rev_res = client.post(
            f"/api/ai/faces/{f_alice_review}/review",
            json={"action": "confirm_as_prototype"},
        )
        assert rev_res.status_code == 200
        assert client.get("/api/media", params={"person_id": alice_pid}).json()["total"] == 3

        # 6) Label Bob and check AI status hardware info
        bob_lbl = client.post(
            "/api/ai/faces/label",
            json={"face_id": f_bob, "name": "박준호", "add_as_prototype": True, "run_reid_now": True},
        ).json()
        assert bob_lbl["ok"] is True
        ai_st = client.get("/api/ai/status").json()
        assert ai_st["named_people_count"] == 2
        if sys.platform == "darwin":
            assert ai_st["hardware"]["face"]["coreml_enabled"] is True

        # 7) AI Model Catalog, Performance Comparison, and Safe Switch
        models_res = client.get("/api/ai/models").json()
        assert models_res["active"]["face_model_id"] == "buffalo_l"
        assert len(models_res["face_models"]) == 3
        assert len(models_res["scene_models"]) == 3

        cmp_res = client.get(
            "/api/ai/models/compare",
            params={"kind": "face", "target_model_id": "antelopev2"},
        ).json()
        assert cmp_res["deltas"]["accuracy"] > 0
        assert cmp_res["deltas"]["speed"] < 0
        assert len(cmp_res["target"]["strengths"]) >= 1

        sw_res = client.post(
            "/api/ai/models/switch",
            json={
                "kind": "face",
                "target_model_id": "antelopev2",
                "reembed_now": False,
                "download_now": False,
            },
        ).json()
        assert sw_res["ok"] is True
        assert sw_res["active_model_id"] == "antelopev2"
        # Since antelopev2 isn't installed locally in test env, readiness marks face disabled & blocks /api/ai/start with 409!
        assert sw_res["readiness"]["face"]["ready"] is False
        blocked = client.post("/api/ai/start", json={"mode": "face"})
        assert blocked.status_code == 409
        # Named people preserved after switching model!
        assert len(client.get("/api/ai/people").json()["people"]) == 2


def test_folder_name_inherited_auto_tag_rules(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import unicodedata

    cfg_dir = tmp_path / "app_support_folder_tags"
    das_root = tmp_path / "MockDAS_Folders"
    # Simulate macOS APFS/HFS+ NFD decomposed Korean ancestor folder name
    nfd_snap = unicodedata.normalize("NFD", "2025_스냅사진")
    nested_snap = das_root / nfd_snap / "제주_바다"
    other_dir = das_root / "풍경" / "강원도"
    nested_snap.mkdir(parents=True)
    other_dir.mkdir(parents=True)
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))

    _make_jpeg(nested_snap / "snap_01.jpg", (210, 140, 110))
    _make_jpeg(other_dir / "land_01.jpg", (90, 140, 190))

    app = create_app(enable_mount_watcher=False)
    with TestClient(app) as client:
        # 1) Index first WITHOUT rules
        res = client.post(
            "/api/storages",
            json={"name": "FolderTag DAS", "root_abs_path": str(das_root), "start_scan_now": True},
        )
        assert res.status_code == 200
        _wait_indexer_done(client)

        # 2) Add NFC Korean rule "스냅사진" and retroactively apply across already-indexed media
        patch_res = client.patch(
            "/api/settings/runtime",
            json={
                "folder_tag_rules": [
                    {
                        "keyword": "스냅사진",
                        "tag_name": "스냅사진",
                        "match_mode": "contains",
                        "enabled": True,
                    }
                ]
            },
        )
        assert patch_res.status_code == 200
        apply_res = client.post("/api/tags/apply-folder-rules").json()
        assert apply_res["ok"] is True
        assert apply_res["scanned_media"] == 2
        assert apply_res["matched_media"] == 1
        assert apply_res["tags_attached"] == 1

        # 3) Search & tag-filter verification
        q_res = client.get("/api/media", params={"q": "스냅사진"}).json()
        assert q_res["total"] == 1
        assert q_res["items"][0]["filename"] == "snap_01.jpg"

        facets = client.get("/api/facets").json()
        folder_tags = [t for t in facets["tags"] if t["category"] == "folder"]
        assert len(folder_tags) == 1
        assert folder_tags[0]["name"] == "스냅사진"
        assert folder_tags[0]["count"] == 1

        tag_filtered = client.get("/api/media", params={"tag_ids": str(folder_tags[0]["id"])}).json()
        assert tag_filtered["total"] == 1
        assert tag_filtered["items"][0]["filename"] == "snap_01.jpg"

        # 4) Remove rule and re-apply -> folder tag cleanly removed without touching other tags
        client.patch("/api/settings/runtime", json={"folder_tag_rules": []})
        clear_res = client.post("/api/tags/apply-folder-rules").json()
        assert clear_res["matched_media"] == 0
        facets_after = client.get("/api/facets").json()
        assert [t for t in facets_after["tags"] if t["category"] == "folder"] == []


def test_codex_audit_safety_regressions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import numpy as np
    from dasfolio.ai_face import embedding_to_blob
    from dasfolio.media_utils import evict_lru_cache
    from dasfolio.volumes import (
        VolumeInfo,
        get_storage_backup_dir,
        get_storage_preview_cache_dir,
        resolve_storage_mount,
    )

    cfg_dir = tmp_path / "app_support_safety"
    das_root = tmp_path / "SafetyDAS"
    das_root.mkdir(parents=True)
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))

    _make_jpeg(das_root / "orig.jpg", (180, 120, 90))
    # Original webp file inside photo root — MUST NEVER be deleted by cache eviction!
    orig_webp = das_root / "original_art.webp"
    Image.new("RGB", (200, 200), (80, 120, 200)).save(orig_webp, format="WEBP")

    # C1: evict_lru_cache refuses to delete .webp in an unmanaged folder without marker
    removed = evict_lru_cache(das_root, max_gb=0.0000001, force=True)
    assert removed == 0
    assert orig_webp.exists()

    # C3: Volume UUID mismatch returns offline even if path exists
    is_on, _, _ = resolve_storage_mount(
        {
            "volume_uuid": "EXPECTED-UUID-1111",
            "root_abs_path": str(das_root),
            "last_mount_path": "/",
            "root_rel_path": "",
        },
        mounted_volumes=[VolumeInfo("DIFFERENT-UUID-9999", "OtherDisk", "/Volumes/OtherDisk")],
    )
    assert is_on is False

    # M1: strict_das_readonly forces previews & backups strictly off DAS
    st_mock = {"status": "online", "last_mount_path": "/Volumes/PhotoDAS", "root_abs_path": str(das_root)}
    p_dir, p_loc = get_storage_preview_cache_dir(
        st_mock, tmp_path / "local_prev", "das", strict_das_readonly=True
    )
    assert p_loc == "local"
    assert p_dir == tmp_path / "local_prev"
    assert get_storage_backup_dir(st_mock, strict_das_readonly=True) is None

    app = create_app(enable_mount_watcher=False)
    with TestClient(app) as client:
        # C1: Reject custom preview_cache_dir overlapping with photo root
        bad_st = client.post(
            "/api/storages",
            json={
                "name": "BadCache",
                "root_abs_path": str(das_root),
                "preview_cache_dir": str(das_root),
                "start_scan_now": False,
            },
        )
        assert bad_st.status_code == 400

        # Valid registration
        ok_st = client.post(
            "/api/storages",
            json={"name": "SafetyDAS", "root_abs_path": str(das_root), "start_scan_now": True},
        )
        assert ok_st.status_code == 200
        _wait_indexer_done(client)

        # H2: Verify media_fts rowid == media_id for O(log N) updates
        state = app.state.dasfolio
        with state.db.read() as conn:
            mismatch = conn.execute(
                "SELECT COUNT(*) FROM media_fts WHERE rowid != media_id"
            ).fetchone()[0]
            assert mismatch == 0

        # C4: Reject corrupt backup file BEFORE touching active DB
        corrupt = tmp_path / "corrupt.db"
        corrupt.write_bytes(b"not a valid sqlite database")
        bad_restore = client.post("/api/settings/restore", json={"backup_path": str(corrupt)})
        assert bad_restore.status_code == 400
        assert client.get("/api/media").json()["total"] == 2

        # H3: Face model switch preserves user_confirmed faces and face_prototypes
        mid = client.get("/api/media").json()["items"][0]["id"]
        vec = np.ones(512, dtype=np.float32)
        vec /= np.linalg.norm(vec)
        with state.db.write() as conn:
            pid = int(
                conn.execute(
                    "INSERT INTO people (name, hidden, created_at, updated_at) VALUES ('Alice', 0, '2026-01-01', '2026-01-01')"
                ).lastrowid
            )
            fid = int(
                conn.execute(
                    """
                    INSERT INTO face_detections (
                        media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score,
                        quality_pass, person_id, match_state, embedding_blob, created_at
                    ) VALUES (?, 0.2, 0.2, 0.3, 0.3, 0.95, 1, ?, 'user_confirmed', ?, '2026-01-01')
                    """,
                    (mid, pid, embedding_to_blob(vec)),
                ).lastrowid
            )
            conn.execute(
                "INSERT INTO face_prototypes (person_id, face_id, is_primary, added_by, created_at) VALUES (?, ?, 1, 'user', '2026-01-01')",
                (pid, fid),
            )
        sw = client.post(
            "/api/ai/models/switch",
            json={"kind": "face", "target_model_id": "antelopev2", "reembed_now": False, "download_now": False},
        )
        assert sw.status_code == 200
        with state.db.read() as conn:
            f_after = conn.execute(
                "SELECT person_id, match_state, embedding_blob FROM face_detections WHERE id = ?",
                (fid,),
            ).fetchone()
            proto_cnt = conn.execute("SELECT COUNT(*) FROM face_prototypes WHERE face_id = ?", (fid,)).fetchone()[0]
        assert f_after["person_id"] == pid
        assert f_after["match_state"] == "user_confirmed"
        assert f_after["embedding_blob"] is None
        assert proto_cnt == 1




def test_ignore_face_proposal(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import numpy as np
    from dasfolio.ai_face import embedding_to_blob

    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    root = tmp_path / "photos"
    for folder in ("a", "b"):
        (root / folder).mkdir(parents=True)
        _make_jpeg(root / folder / "portrait.jpg", (100, 120, 140))
    app = create_app(enable_mount_watcher=False)
    with TestClient(app) as client:
        client.post("/api/storages", json={"name": "test", "root_abs_path": str(root), "start_scan_now": True})
        _wait_indexer_done(client)
        db = app.state.dasfolio.db
        with db.write() as conn:
            a, b = [r[0] for r in conn.execute("SELECT id FROM media_items")]
            ids = []
            for mid, x, index in [(a, .1, 0), (b, .1, 0), (a, .5, 0), (b, .7, 0), (a, .11, 1)]:
                vector = np.zeros(512, dtype=np.float32)
                vector[index] = 1
                ids.append(conn.execute("""
                    INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score,
                        blur_score, pose_yaw, quality_pass, match_state, embedding_blob, created_at)
                    VALUES (?, ?, .2, .2, .2, .95, 100, 0, 1, 'unassigned', ?, '2026-01-01T00:00:00Z')
                """, (mid, x, embedding_to_blob(vector))).lastrowid)
        url = "/api/ai/faces/proposals"
        group = client.get(url).json()["proposals"][0]
        assert group["count"] == 3
        assert set(group["face_ids"]) == set(ids[:4])
        assert client.post("/api/ai/faces/label", json={
            "face_id": ids[3], "name": "Test", "run_reid_now": False,
        }).is_success
        result = client.post(url + "/ignore", json={"face_ids": group["face_ids"] + [ids[0]]})
        assert result.json() == {"ok": True, "processed": 3, "skipped": 1}
        assert [p["face_ids"] for p in client.get(url).json()["proposals"]] == [[ids[4]]]
        with db.read() as conn:
            assert conn.execute("SELECT person_id FROM face_detections WHERE id=?", (ids[3],)).fetchone()[0]


def test_scheduled_folder_album_with_real_incremental_scan(tmp_path, monkeypatch):
    from dasfolio.album_rules import AlbumSync
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.setattr(AlbumSync, "startup_seconds", 0.05)
    monkeypatch.setattr(AlbumSync, "poll_seconds", 0.1)
    root = tmp_path / "library"
    root.mkdir()
    app = create_app(enable_mount_watcher=False)
    with TestClient(app) as client:
        settings = client.patch("/api/settings/runtime", json={"album_scan_hours":0, "auto_backup_to_das":False})
        assert settings.json()["runtime"]["album_scan_hours"] == 0
        sid = client.post("/api/storages", json={"name":"Album test", "root_abs_path":str(root),
                          "start_scan_now":False}).json()["id"]
        result = client.post("/api/albums/save-from-filter",json={"name":"Linked", "auto_add":True,
            "recursive":True, "filter":{"storage_id":sid,"dir_path":"Photos"}})
        assert result.json()["added_count"] == 0
        _make_jpeg(root / "Photos" / "2025" / "sample.jpg", (10,20,30))
        _make_jpeg(root / "Photos2" / "sample2.jpg", (30,40,50))
        time.sleep(0.3)
        assert client.get("/api/indexer/status").json()["state"] == "idle"
        client.patch("/api/settings/runtime",json={"album_scan_hours":24})
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if client.get("/api/albums").json()["albums"][0]["item_count"] == 1:
                break
            time.sleep(0.1)
        with app.state.dasfolio.db.read() as conn:
            assert conn.execute("SELECT count(*) FROM index_jobs").fetchone()[0] == 1
            assert [r[0] for r in conn.execute("""SELECT filename FROM media_items
                JOIN album_items ON media_id=id""")] == ["sample.jpg"]
