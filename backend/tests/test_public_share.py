"""Comprehensive tests for Public Link Share (local security guard, SSRF, EXIF/ICC sanitizer, job lifecycle)."""

from __future__ import annotations

import struct
import time
from pathlib import Path
from typing import Any, Literal

import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageCms

from dasfolio.app import AppState, create_app
from dasfolio.public_share import (
    DFTP_MAGIC,
    InMemorySecretStore,
    MetadataSanitizationError,
    PublicShareError,
    PublicShareManager,
    PublicShareStore,
    build_dftp_pack,
    sanitize_photo_for_share,
    validate_worker_url,
    verify_clean_jpeg,
)


class FakePublisher:
    provider_name = "cloudflare_r2"

    def __init__(self, worker_url: str, token: str) -> None:
        self.worker_url = worker_url
        self.token = token
        self.shares: dict[str, dict[str, Any]] = {}
        self.objects: dict[str, dict[str, bytes]] = {}
        self.fail_revoke_with_quota = False
        self.revoked_calls: list[str] = []

    def health(self) -> dict[str, Any]:
        return {
            "status": "ok",
            "version": "1.0.0",
            "usage": {
                "accounted_bytes": 0,
                "active_shares": len([s for s in self.shares.values() if s["status"] == "active"]),
                "limits": {"max_total_bytes": 3_000_000_000, "max_active_shares": 15},
            },
        }

    def create_share(self, payload: dict[str, Any]) -> dict[str, Any]:
        sid = "AbCdEfGhIjKlMnOpQrStUvWxYz012345"[:30] + f"{len(self.shares):02d}"
        rec = {
            "internal_id": f"int-{len(self.shares)}",
            "share_id": sid,
            "generation": 1,
            "status": "uploading",
            "title": payload["title"],
            "expires_at": "2099-01-01T00:00:00Z",
            "allow_download": payload["allow_download"],
            "show_captured_date": payload["show_captured_date"],
            "pin_required": bool(payload.get("pin")),
            "pin_version": 1,
            "pin_locked": False,
            "declared_bytes": payload["declared_bytes"],
            "committed_bytes": 0,
            "item_count": payload["item_count"],
            "share_url": f"{self.worker_url}/s/{sid}",
            "created_at": "2026-12-29T05:00:00Z",
        }
        self.shares[sid] = rec
        self.objects[sid] = {}
        return rec

    def upload_object(
        self, share_id: str, kind: Literal["pack", "media"], object_id: str, data: bytes
    ) -> dict[str, Any]:
        self.objects[share_id][f"{kind}/{object_id}"] = data
        return {"ok": True, "size": len(data)}

    def finalize_share(
        self, share_id: str, packs: list[str], items: list[dict[str, Any]]
    ) -> dict[str, Any]:
        rec = self.shares[share_id]
        rec["status"] = "active"
        rec["committed_bytes"] = sum(len(v) for v in self.objects[share_id].values())
        rec["packs"] = packs
        rec["items"] = items
        return rec

    def get_share(self, share_id: str) -> dict[str, Any] | None:
        return self.shares.get(share_id)

    def list_shares(self) -> dict[str, Any]:
        return {
            "shares": [s for s in self.shares.values() if s["status"] != "deleted"],
            "usage": self.health()["usage"],
        }

    def reset_pin(self, share_id: str, pin: str | None) -> dict[str, Any]:
        rec = self.shares[share_id]
        rec["pin_required"] = bool(pin)
        rec["pin_version"] += 1
        return {"ok": True, "pin_required": rec["pin_required"], "pin_version": rec["pin_version"]}

    def revoke_share(self, share_id: str) -> dict[str, Any]:
        self.revoked_calls.append(share_id)
        if self.fail_revoke_with_quota:
            raise PublicShareError("quota", code="worker_quota_exhausted", status_code=503)
        if share_id in self.shares:
            self.shares[share_id]["status"] = "deleted"
        return {"ok": True, "status": "deleted"}


def _make_jpeg_with_gps_exif(dest: Path) -> Path:
    img = Image.new("RGB", (600, 400), color=(210, 60, 45))
    exif = img.getexif()
    exif[271] = "Apple"
    exif[272] = "iPhone 16 Pro"
    exif[34853] = {1: "N", 2: (37.0, 33.0, 59.0)}  # GPSInfo
    srgb_icc = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    img.save(dest, format="JPEG", quality=92, exif=exif.tobytes(), icc_profile=srgb_icc)
    return dest


def test_validate_worker_url_blocks_ssrf_and_invalid_urls():
    assert (
        validate_worker_url("https://dasfolio-share.emcalab.workers.dev/", resolve_dns=False)
        == "https://dasfolio-share.emcalab.workers.dev"
    )
    for bad in [
        "http://dasfolio-share.emcalab.workers.dev",
        "https://127.0.0.1",
        "https://192.168.0.10",
        "https://localhost",
        "https://user:pass@example.com",
        "https://example.com:8443",
        "https://example.com/path",
        "https://example.com?x=1",
    ]:
        with pytest.raises(PublicShareError):
            validate_worker_url(bad, resolve_dns=False)


def test_sanitize_photo_preserves_original_jpeg_and_exif_by_default(tmp_path: Path):
    src = _make_jpeg_with_gps_exif(tmp_path / "with_gps.jpg")
    # Confirm input truly has EXIF (so verify_clean_jpeg fails on raw input)
    with pytest.raises(MetadataSanitizationError):
        verify_clean_jpeg(src)

    # Default mode: original JPEG is passed through byte-for-byte with EXIF/GPS preserved
    out_orig = tmp_path / "orig.jpg"
    w, h, size, thumb_webp = sanitize_photo_for_share(src, "photo", out_orig)
    assert (w, h) == (600, 400)
    assert size == src.stat().st_size
    assert out_orig.read_bytes() == src.read_bytes()
    assert thumb_webp[:4] == b"RIFF" and thumb_webp[8:12] == b"WEBP"
    with Image.open(out_orig) as preserved:
        ex = preserved.getexif()
        assert ex.get(271) == "Apple"
        assert ex.get(272) == "iPhone 16 Pro"
        assert ex.get_ifd(34853).get(1) == "N"

    # Non-JPEG (PNG with EXIF + Orientation=6): converted at full res with EXIF preserved & Orientation=1
    png_src = tmp_path / "with_exif.png"
    im = Image.new("RGB", (320, 200), color=(40, 120, 200))
    ex_png = im.getexif()
    ex_png[271] = "Canon"
    ex_png[272] = "EOS R8"
    ex_png[274] = 6
    ex_png[34853] = {1: "N", 2: (37.0, 33.0, 59.0)}
    im.save(png_src, format="PNG", exif=ex_png.tobytes())
    out_from_png = tmp_path / "from_png.jpg"
    pw, ph, psize, _ = sanitize_photo_for_share(png_src, "photo", out_from_png)
    assert (pw, ph) == (200, 320)  # exif_transpose rotated 320x200 -> 200x320
    assert psize > 0
    with Image.open(out_from_png) as conv:
        ex_out = conv.getexif()
        assert ex_out.get(271) == "Canon"
        assert ex_out.get(274) == 1
        assert ex_out.get_ifd(34853).get(1) == "N"

    # Explicit strip mode (preserve_original=False) still strips all EXIF/XMP/IPTC/COM
    out_clean = tmp_path / "clean.jpg"
    sanitize_photo_for_share(src, "photo", out_clean, preserve_original=False)
    verify_clean_jpeg(out_clean)
    with Image.open(out_clean) as cleaned:
        assert len(cleaned.getexif()) == 0
        assert cleaned.info.get("icc_profile") is not None

    # DFTP01 binary pack layout verification
    pack = build_dftp_pack([thumb_webp, thumb_webp])
    assert pack[:6] == DFTP_MAGIC
    count = struct.unpack("<H", pack[6:8])[0]
    assert count == 2
    len0 = struct.unpack("<I", pack[8:12])[0]
    assert len0 == len(thumb_webp)
    assert pack[12 : 12 + len0] == thumb_webp


def test_local_security_guard_blocks_dns_rebinding_csrf_and_url_change_token_leak(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "cfg"))
    state = AppState()
    fake_pub_holder: dict[str, FakePublisher] = {}

    def factory(url: str, tok: str) -> FakePublisher:
        pub = FakePublisher(url, tok)
        fake_pub_holder["pub"] = pub
        return pub

    secrets_store = InMemorySecretStore()
    state.public_share = PublicShareManager(
        store=PublicShareStore(tmp_path / "cfg" / "mobile-security.db"),
        secret_store=secrets_store,
        staging_root=tmp_path / "cfg" / "tmp_share_staging",
        publisher_factory=factory,
        resolve_dns=False,
    )
    app = create_app(enable_mount_watcher=False, shared_state=state)

    with TestClient(app) as client:
        # 1. DNS Rebinding Host header rejected with 403
        r_host = client.get("/api/public-share/config", headers={"Host": "rebind.evil.com:8765"})
        assert r_host.status_code == 403

        # 2. Remote proxy header rejected with 403
        r_proxy = client.get(
            "/api/public-share/config", headers={"X-Forwarded-For": "203.0.113.10"}
        )
        assert r_proxy.status_code == 403

        # 3. Fetch valid per-boot CSRF token
        csrf_res = client.get("/api/public-share/csrf")
        assert csrf_res.status_code == 200
        csrf = csrf_res.json()["csrf_token"]

        # 4. Missing CSRF token rejected
        r_no_csrf = client.put(
            "/api/public-share/config",
            headers={"Origin": "http://testserver"},
            json={"worker_url": "https://dasfolio-share.emcalab.workers.dev", "admin_token": "a" * 32},
        )
        assert r_no_csrf.status_code == 403

        # 5. External Origin rejected
        r_bad_origin = client.put(
            "/api/public-share/config",
            headers={"X-Dasfolio-CSRF": csrf, "Origin": "https://evil.example"},
            json={"worker_url": "https://dasfolio-share.emcalab.workers.dev", "admin_token": "a" * 32},
        )
        assert r_bad_origin.status_code == 403

        # 6. Non-JSON Content-Type rejected (Simple POST CSRF defense)
        r_text = client.put(
            "/api/public-share/config",
            headers={
                "X-Dasfolio-CSRF": csrf,
                "Origin": "http://testserver",
                "Content-Type": "text/plain",
            },
            content='{"worker_url":"https://dasfolio-share.emcalab.workers.dev"}',
        )
        assert r_text.status_code == 415

        # 7. Valid config save stores token in SecretStore and never returns plaintext
        good_headers = {"X-Dasfolio-CSRF": csrf, "Origin": "http://testserver"}
        r_save = client.put(
            "/api/public-share/config",
            headers=good_headers,
            json={
                "worker_url": "https://dasfolio-share.emcalab.workers.dev",
                "admin_token": "secret-admin-token-1234567890",
            },
        )
        assert r_save.status_code == 200
        body = r_save.json()
        assert body["configured"] is True
        assert "secret-admin-token" not in str(body)

        # 8. Changing worker_url WITHOUT new admin_token wipes old token and rejects!
        r_hijack = client.put(
            "/api/public-share/config",
            headers=good_headers,
            json={"worker_url": "https://attacker.example.com"},
        )
        assert r_hijack.status_code == 400
        assert secrets_store.get_admin_token("https://dasfolio-share.emcalab.workers.dev") is None


def test_end_to_end_share_job_offline_handling_pin_ephemeral_and_confirm_revoke(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "cfg"))
    state = AppState()

    das_online = tmp_path / "das_online"
    das_online.mkdir()
    photo1 = _make_jpeg_with_gps_exif(das_online / "trip_01.jpg")

    das_offline = tmp_path / "das_offline"
    das_offline.mkdir()

    # Register online + offline storage and seed media items in dasfolio.db
    with state.db.write() as conn:
        now = "2026-12-29T05:00:00Z"
        cur = conn.execute(
            """INSERT INTO storages (name, root_abs_path, last_mount_path, status, created_at, updated_at)
               VALUES (?, ?, ?, 'online', ?, ?)""",
            ("MyDAS", str(das_online), str(das_online), now, now),
        )
        s_online_id = cur.lastrowid
        cur2 = conn.execute(
            """INSERT INTO storages (name, root_abs_path, last_mount_path, status, created_at, updated_at)
               VALUES (?, ?, ?, 'offline', ?, ?)""",
            ("OfflineDAS", str(das_offline), str(das_offline), now, now),
        )
        s_offline_id = cur2.lastrowid

        st1 = photo1.stat()
        m1 = conn.execute(
            """INSERT INTO media_items (storage_id, rel_path, dir_path, filename, stem, ext,
                   media_type, file_size, mtime_ns, captured_at, date_source, created_at, updated_at)
               VALUES (?, 'trip_01.jpg', '', 'trip_01.jpg', 'trip_01', '.jpg',
                   'photo', ?, ?, '2026-12-20T10:00:00', 'exif', ?, ?)""",
            (s_online_id, st1.st_size, st1.st_mtime_ns, now, now),
        ).lastrowid
        m2 = conn.execute(
            """INSERT INTO media_items (storage_id, rel_path, dir_path, filename, stem, ext,
                   media_type, file_size, mtime_ns, created_at, updated_at)
               VALUES (?, 'clip.mp4', '', 'clip.mp4', 'clip', '.mp4',
                   'video', 1000, 1, ?, ?)""",
            (s_online_id, now, now),
        ).lastrowid
        m3 = conn.execute(
            """INSERT INTO media_items (storage_id, rel_path, dir_path, filename, stem, ext,
                   media_type, file_size, mtime_ns, created_at, updated_at)
               VALUES (?, 'off.jpg', '', 'off.jpg', 'off', '.jpg',
                   'photo', 1000, 1, ?, ?)""",
            (s_offline_id, now, now),
        ).lastrowid

    shared_pub = FakePublisher("https://dasfolio-share.emcalab.workers.dev", "tok" * 10)
    secrets_store = InMemorySecretStore("tok" * 10)
    ps_store = PublicShareStore(tmp_path / "cfg" / "mobile-security.db")
    ps_store.set_config("https://dasfolio-share.emcalab.workers.dev")
    state.public_share = PublicShareManager(
        store=ps_store,
        secret_store=secrets_store,
        staging_root=tmp_path / "cfg" / "tmp_share_staging",
        publisher_factory=lambda _u, _t: shared_pub,
        resolve_dns=False,
    )
    app = create_app(enable_mount_watcher=False, shared_state=state)

    with TestClient(app) as client:
        csrf = client.get("/api/public-share/csrf").json()["csrf_token"]
        hdrs = {"X-Dasfolio-CSRF": csrf, "Origin": "http://testserver"}

        # Preflight reports 1 online photo, 1 skipped video, 1 offline photo
        pre = client.post(
            "/api/public-share/preflight",
            headers=hdrs,
            json={"media_ids": [m1, m2, m3]},
        )
        assert pre.status_code == 200
        pre_data = pre.json()
        assert pre_data["shareable_photos"] == 1
        assert pre_data["skipped_videos"] == 1
        assert pre_data["offline_count"] == 1

        # Without skip_offline -> 409 offline_das_present
        r_off = client.post(
            "/api/public-share/shares",
            headers=hdrs,
            json={"media_ids": [m1, m2, m3], "title": "제주", "pin": "123456"},
        )
        assert r_off.status_code == 409

        # With skip_offline=True -> succeeds!
        r_start = client.post(
            "/api/public-share/shares",
            headers=hdrs,
            json={
                "media_ids": [m1, m2, m3],
                "title": "제주 여행",
                "pin": "123456",
                "skip_offline": True,
            },
        )
        assert r_start.status_code == 200
        job_id = r_start.json()["job_id"]

        # Wait for background job completion
        job_data: dict[str, Any] = {}
        for _ in range(50):
            job_data = client.get(f"/api/public-share/jobs/{job_id}").json()
            if job_data["status"] in ("done", "failed", "cancelled"):
                break
            time.sleep(0.05)

        assert job_data["status"] == "done", job_data
        assert job_data["ephemeral_pin"] == "123456"
        share_id = job_data["share_id"]

        # Ack pin clears ephemeral RAM copy; SQLite never stored plaintext PIN
        assert client.post(f"/api/public-share/jobs/{job_id}/ack-pin", headers=hdrs).status_code == 200
        assert "ephemeral_pin" not in client.get(f"/api/public-share/jobs/{job_id}").json()
        db_raw = (tmp_path / "cfg" / "mobile-security.db").read_bytes()
        assert b"123456" not in db_raw

        # Confirm-before-Revoke: if Worker hits Error 1027, status becomes revoke_pending (NOT revoked!)
        shared_pub.fail_revoke_with_quota = True
        r_rev_fail = client.delete(f"/api/public-share/shares/{share_id}", headers=hdrs)
        assert r_rev_fail.status_code == 503
        shares_now = client.get("/api/public-share/shares?sync=false").json()["shares"]
        assert shares_now[0]["status"] == "revoke_pending"

        # When Worker recovers, revoke succeeds cleanly
        shared_pub.fail_revoke_with_quota = False
        r_rev_ok = client.delete(f"/api/public-share/shares/{share_id}", headers=hdrs)
        assert r_rev_ok.status_code == 200
        assert r_rev_ok.json()["status"] == "deleted"
