"""End-to-end tests for lossless original rotation (JPEG, PNG, WebP, MP4) on desktop & mobile."""
from __future__ import annotations

import io
import json
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageOps

from dasfolio.app import create_app
from dasfolio.config import BootstrapConfig
from dasfolio.media_utils import compute_fast_hash, compute_full_sha256, find_binary
from dasfolio.mobile_app import create_mobile_app
from dasfolio.mobile_security import MobileSecurityStore, PRESET_SCOPES
from dasfolio.original_rotation import (
    EXIF_CW_90_MAP,
    reconcile_pending_rotations,
    rotate_bbox_normalized,
    rotate_exif_orientation,
)


def _make_quadrant_image(w: int = 120, h: int = 60) -> Image.Image:
    im = Image.new("RGB", (w, h))
    for x in range(w):
        for y in range(h):
            if x < w // 2 and y < h // 2:
                im.putpixel((x, y), (255, 0, 0))  # TL red
            elif x >= w // 2 and y < h // 2:
                im.putpixel((x, y), (0, 255, 0))  # TR green
            elif x < w // 2 and y >= h // 2:
                im.putpixel((x, y), (0, 0, 255))  # BL blue
            else:
                im.putpixel((x, y), (255, 255, 255))  # BR white
    return im


def _img_pixels(im: Image.Image) -> list:
    fn = getattr(im, "get_flattened_data", None)
    return list(fn()) if fn is not None else list(im.getdata())


def test_exif_d4_composition_matches_pillow_for_all_8_orientations():
    base = _make_quadrant_image(6, 4)

    def _render(o: int) -> tuple[tuple[int, int], list]:
        ex = base.getexif()
        ex[274] = o
        buf = io.BytesIO()
        base.save(buf, format="TIFF", exif=ex)
        buf.seek(0)
        tr = ImageOps.exif_transpose(Image.open(buf))
        return tr.size, _img_pixels(tr)

    rendered = {o: _render(o) for o in range(1, 9)}
    for o in range(1, 9):
        cur_img = Image.new("RGB", rendered[o][0])
        cur_img.putdata(rendered[o][1])
        expected_cw = cur_img.transpose(Image.Transpose.ROTATE_270)
        target_o = EXIF_CW_90_MAP[o]
        assert rendered[target_o] == (expected_cw.size, _img_pixels(expected_cw))
        # 4 consecutive 90° CW rotations return to original orientation
        assert rotate_exif_orientation(rotate_exif_orientation(o, 180), 180) == o
        assert rotate_exif_orientation(rotate_exif_orientation(o, 90), -90) == o


def test_rotate_bbox_normalized_roundtrip():
    box = (0.1, 0.2, 0.3, 0.25)
    b90 = rotate_bbox_normalized(*box, 90)
    # 90° CW: nx = 1 - (0.2 + 0.25) = 0.55, ny = 0.1, nw = 0.25, nh = 0.3
    assert b90 == pytest.approx((0.55, 0.1, 0.25, 0.3), abs=1e-6)
    b_back = rotate_bbox_normalized(*b90, -90)
    assert b_back == pytest.approx(box, abs=1e-6)
    b180 = rotate_bbox_normalized(*box, 180)
    assert rotate_bbox_normalized(*b180, 180) == pytest.approx(box, abs=1e-6)


def _setup_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    cfg_dir = tmp_path / "app_support"
    cfg_dir.mkdir(parents=True, exist_ok=True)
    das = tmp_path / "das"
    das.mkdir()
    thumbs = tmp_path / "thumbs"
    previews = tmp_path / "previews"
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))
    cfg = BootstrapConfig(
        db_path=str(tmp_path / "dasfolio.db"),
        local_thumb_dir=str(thumbs),
        local_preview_dir=str(previews),
        auth_mode="none",
    )
    from dasfolio.config import save_bootstrap_config

    save_bootstrap_config(cfg)
    app = create_app(enable_mount_watcher=False)
    state = app.state.dasfolio
    state.db.save_runtime_settings({"strict_das_readonly": False})

    with state.db.write() as conn:
        cur = conn.execute(
            """
            INSERT INTO storages (name, root_rel_path, last_mount_path, root_abs_path,
                                  thumb_location, status, auto_sync_enabled, created_at, updated_at)
            VALUES ('TestDAS', '', ?, ?, 'local', 'online', 1, '2026-01-01T00:00:00', '2026-01-01T00:00:00')
            """,
            (str(das), str(das)),
        )
        sid = int(cur.lastrowid)

    def _insert_media(filename: str, media_type: str, w: int, h: int) -> int:
        p = das / filename
        st = p.stat()
        fast = compute_fast_hash(p)
        full = compute_full_sha256(p)
        thumb_rel = f"0000/{filename}.webp"
        thumb_path = thumbs / thumb_rel
        thumb_path.parent.mkdir(parents=True, exist_ok=True)
        _make_quadrant_image(w, h).save(thumb_path, format="WEBP")
        with state.db.write() as conn:
            cur = conn.execute(
                """
                INSERT INTO media_items (
                    storage_id, rel_path, dir_path, filename, stem, ext, media_type,
                    file_size, mtime_ns, fast_hash, full_sha256, width, height, orientation,
                    index_stage, thumb_rel_path, thumb_location, is_missing, hidden,
                    created_at, updated_at
                )
                VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'geocoded', ?, 'local', 0, 0,
                        '2026-01-01T00:00:00', '2026-01-01T00:00:00')
                """,
                (
                    sid,
                    filename,
                    filename,
                    Path(filename).stem,
                    Path(filename).suffix.lower(),
                    media_type,
                    st.st_size,
                    st.st_mtime_ns,
                    fast,
                    full,
                    w,
                    h,
                    thumb_rel,
                ),
            )
            return int(cur.lastrowid)

    return app, state, das, thumbs, previews, _insert_media


@pytest.mark.skipif(not find_binary("exiftool"), reason="exiftool required")
def test_rotate_jpeg_png_webp_mp4_desktop_and_mobile(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    app, state, das, thumbs, previews, insert_media = _setup_env(tmp_path, monkeypatch)

    # 1. JPEG with face bbox & crop + cached preview
    jpg_path = das / "photo.jpg"
    _make_quadrant_image(120, 60).save(jpg_path, format="JPEG", quality=95)
    jpg_id = insert_media("photo.jpg", "photo", 120, 60)

    # Seed face detection & crop + cached preview
    with state.db.write() as conn:
        fcur = conn.execute(
            """
            INSERT INTO face_detections (media_id, bbox_x, bbox_y, bbox_w, bbox_h, det_score, match_state, created_at)
            VALUES (?, 0.1, 0.2, 0.3, 0.25, 0.99, 'unassigned', '2026-01-01T00:00:00')
            """,
            (jpg_id,),
        )
        face_id = int(fcur.lastrowid)
    faces_dir = thumbs / "faces"
    faces_dir.mkdir(parents=True, exist_ok=True)
    _make_quadrant_image(80, 40).save(faces_dir / f"{face_id}.webp", format="WEBP")
    preview_file = previews / f"{jpg_id // 1000:04d}/{jpg_id}_1920.webp"
    preview_file.parent.mkdir(parents=True, exist_ok=True)
    _make_quadrant_image(120, 60).save(preview_file, format="WEBP")

    # 2. PNG
    png_path = das / "scan.png"
    _make_quadrant_image(120, 60).save(png_path, format="PNG")
    png_id = insert_media("scan.png", "photo", 120, 60)

    # 3. WebP
    webp_path = das / "pic.webp"
    _make_quadrant_image(120, 60).save(webp_path, format="WEBP")
    webp_id = insert_media("pic.webp", "photo", 120, 60)

    # 4. Unsupported RAW (.cr3)
    raw_path = das / "shot.cr3"
    raw_path.write_bytes(b"fake-raw-bytes")
    raw_id = insert_media("shot.cr3", "raw", 120, 60)

    client = TestClient(app)
    csrf_token = client.get("/api/public-share/csrf").json()["csrf_token"]
    local_headers = {
        "X-Dasfolio-CSRF": csrf_token,
        "Origin": "http://testserver",
    }

    # H2 security checks: missing CSRF, bad Origin, and proxied remote headers are rejected with 403
    assert client.post(f"/api/media/{jpg_id}/rotate", json={"degrees": 90}).status_code == 403
    assert (
        client.post(
            f"/api/media/{jpg_id}/rotate",
            json={"degrees": 90},
            headers={**local_headers, "X-Forwarded-For": "203.0.113.5"},
        ).status_code
        == 403
    )

    # Rotate JPEG 90° CW via desktop API
    r = client.post(f"/api/media/{jpg_id}/rotate", json={"degrees": 90}, headers=local_headers)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ok"] is True
    assert body["cache_refreshed"] is True
    assert body["item"]["width"] == 60
    assert body["item"]["height"] == 120
    assert "?v=" in body["item"]["thumb_url"]
    assert "?v=" in body["item"]["preview_url"]
    # Cached preview was invalidated, thumb was regenerated to portrait, face crop rebuilt from rotated original, zero .bak left
    assert not preview_file.exists()
    with Image.open(thumbs / "0000/photo.jpg.webp") as tim:
        assert tim.size == (60, 120)
    assert (faces_dir / f"{face_id}.webp").exists()
    assert list(das.glob("*.bak")) == []
    with state.db.read() as conn:
        f = conn.execute("SELECT bbox_x, bbox_y, bbox_w, bbox_h FROM face_detections WHERE id=?", (face_id,)).fetchone()
        assert (f["bbox_x"], f["bbox_y"], f["bbox_w"], f["bbox_h"]) == pytest.approx((0.55, 0.1, 0.25, 0.3), abs=1e-5)
        assert conn.execute("SELECT COUNT(*) FROM original_mutation_journal").fetchone()[0] == 0

    # Rotate JPEG back 90° CCW (-90) -> restores (120, 60)
    r2 = client.post(f"/api/media/{jpg_id}/rotate", json={"degrees": -90}, headers=local_headers)
    assert r2.status_code == 200, r2.text
    assert r2.json()["item"]["width"] == 120
    assert r2.json()["item"]["height"] == 60

    # H1 safety guard: PNG (requires pixel re-encode) is rejected with 422
    rp = client.post(f"/api/media/{png_id}/rotate", json={"degrees": 90}, headers=local_headers)
    assert rp.status_code == 422

    # Rotate WebP 90° CW
    rw = client.post(f"/api/media/{webp_id}/rotate", json={"degrees": 90}, headers=local_headers)
    assert rw.status_code == 200, rw.text
    assert rw.json()["item"]["width"] == 60
    assert rw.json()["item"]["height"] == 120

    # RAW blocked with 422
    r_raw = client.post(f"/api/media/{raw_id}/rotate", json={"degrees": 90}, headers=local_headers)
    assert r_raw.status_code == 422

    # MP4 lossless QuickTime rotation (if ffmpeg available)
    if find_binary("ffmpeg"):
        mp4_path = das / "clip.mp4"
        subprocess.run(
            [
                find_binary("ffmpeg"),
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=red:s=120x60:d=0.5",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                str(mp4_path),
            ],
            check=True,
        )
        mp4_id = insert_media("clip.mp4", "video", 120, 60)
        rm = client.post(f"/api/media/{mp4_id}/rotate", json={"degrees": 90}, headers=local_headers)
        assert rm.status_code == 200, rm.text
        assert rm.json()["item"]["width"] == 60
        assert rm.json()["item"]["height"] == 120
        rot_info = json.loads(
            subprocess.run(
                [find_binary("exiftool"), "-config", "", "-j", "-n", "-Rotation", str(mp4_path)],
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )[0]
        assert int(rot_info["Rotation"]) == 90

    # Read-only mode blocks rotation with 403
    state.db.save_runtime_settings({"strict_das_readonly": True})
    r_ro = client.post(f"/api/media/{jpg_id}/rotate", json={"degrees": 90}, headers=local_headers)
    assert r_ro.status_code == 403
    state.db.save_runtime_settings({"strict_das_readonly": False})

    # H4 crash-recovery journal test: simulate crash after os.replace before DB commit
    orig_bytes = jpg_path.read_bytes()
    orig_sha = compute_full_sha256(jpg_path)
    sim_bak = jpg_path.with_name(".dasfolio-rot-crash.bak")
    sim_bak.write_bytes(orig_bytes)
    new_bytes = orig_bytes + b"rotated-sim"
    jpg_path.write_bytes(new_bytes)
    new_sha = compute_full_sha256(jpg_path)
    with state.db.write() as conn:
        sid = int(conn.execute("SELECT storage_id FROM media_items WHERE id=?", (jpg_id,)).fetchone()[0])
        conn.execute(
            """
            INSERT INTO original_mutation_journal
                (media_id, storage_id, rel_path, backup_name, old_sha256, new_sha256, state, created_at)
            VALUES (?, ?, 'photo.jpg', '.dasfolio-rot-crash.bak', ?, ?, 'pending', '2026-01-01T00:00:00')
            """,
            (jpg_id, sid, orig_sha, new_sha),
        )
    assert reconcile_pending_rotations(state.db, storage_coord=state.storage_coord) == 1
    assert jpg_path.read_bytes() == orig_bytes
    assert not sim_bak.exists()
    # Unrecognized/corrupted backup must NOT delete journal row
    with state.db.write() as conn:
        conn.execute(
            """
            INSERT INTO original_mutation_journal
                (media_id, storage_id, rel_path, backup_name, old_sha256, new_sha256, state, created_at)
            VALUES (?, ?, 'photo.jpg', '.dasfolio-rot-missing.bak', 'deadbeef', 'cafebabe', 'pending', '2026-01-01T00:00:00')
            """,
            (jpg_id, sid),
        )
    assert reconcile_pending_rotations(state.db, storage_coord=state.storage_coord) == 0
    with state.db.read() as conn:
        assert conn.execute("SELECT COUNT(*) FROM original_mutation_journal").fetchone()[0] == 1
    with state.db.write() as conn:
        conn.execute("DELETE FROM original_mutation_journal")
    # Re-sync stat in DB after simulated write for subsequent mobile test
    st_after = jpg_path.stat()
    with state.db.write() as conn:
        conn.execute(
            "UPDATE media_items SET file_size=?, mtime_ns=? WHERE id=?",
            (st_after.st_size, st_after.st_mtime_ns, jpg_id),
        )

    # Mobile API: owner allowed, family/viewer blocked with 403
    mapp = create_mobile_app(state)
    mclient = TestClient(mapp)
    sec: MobileSecurityStore = state.mobile_security
    phrase = "TestPassphrase123!"
    sec.set_personal_passphrase(phrase)

    def _pair(preset: str, extra: list[str] | None = None) -> str:
        p = sec.create_pairing(preset=preset, extra_scopes=extra)
        sub = mclient.post(
            "/api/mobile/v1/pair/submit",
            json={
                "pair_id": p["pair_id"],
                "secret_or_code": p["secret"],
                "passphrase": phrase,
                "device_name": f"{preset}-phone",
                "platform": "ios",
            },
        )
        assert sub.status_code == 200, sub.text
        pend = sub.json()
        app_res = client.post(f"/api/mobile-admin/pairings/{p['pair_id']}/approve")
        assert app_res.status_code == 200, app_res.text
        claim = mclient.post(
            "/api/mobile/v1/pair/poll",
            json={"pair_id": pend["pair_id"], "poll_secret": pend["poll_secret"]},
        )
        assert claim.status_code == 200, claim.text
        return claim.json()["token"]

    owner_readonly_tok = _pair("owner")
    owner_write_tok = _pair("owner", extra=["metadata:write"])
    non_owner_preset = next(k for k in PRESET_SCOPES if k != "owner")
    guest_tok = _pair(non_owner_preset)

    rg = mclient.post(
        f"/api/mobile/v1/media/{jpg_id}/rotate",
        json={"degrees": 90},
        headers={"Authorization": f"Bearer {guest_tok}"},
    )
    assert rg.status_code == 403

    ro_no_scope = mclient.post(
        f"/api/mobile/v1/media/{jpg_id}/rotate",
        json={"degrees": 90},
        headers={"Authorization": f"Bearer {owner_readonly_tok}"},
    )
    assert ro_no_scope.status_code == 403

    ro = mclient.post(
        f"/api/mobile/v1/media/{jpg_id}/rotate",
        json={"degrees": 90},
        headers={"Authorization": f"Bearer {owner_write_tok}"},
    )
    assert ro.status_code == 200, ro.text
    assert ro.json()["width"] == 60
    assert ro.json()["height"] == 120
