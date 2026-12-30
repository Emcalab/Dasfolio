"""Tests for self-diagnostics, preview quiesce detection, instance-ID shutdown guard, and self-heal."""

from __future__ import annotations

import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from dasfolio.app import AppState, create_app


def test_prepare_shutdown_instance_guard_watchdog_and_self_heal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "cfg"))
    monkeypatch.setenv("DASFOLIO_INSTANCE_ID", "inst-owner-123")
    state = AppState()
    app = create_app(enable_mount_watcher=False, shared_state=state)

    with TestClient(app) as client:
        # 1. Healthy baseline
        h0 = client.get("/api/health").json()
        assert h0["instance_id"] == "inst-owner-123"
        assert h0["degraded"] is False
        assert h0["issues_count"] == 0

        # 2. Foreign app instance cannot wedge this backend via prepare-shutdown
        r_wrong = client.post(
            "/api/system/prepare-shutdown",
            headers={"X-Dasfolio-Instance-Id": "foreign-app-999"},
        )
        assert r_wrong.status_code == 409
        assert state.storage_coord.is_quiescing() is False

        # 3. Matching instance triggers quiesce -> diagnostics immediately flags it
        r_ok = client.post(
            "/api/system/prepare-shutdown",
            headers={"X-Dasfolio-Instance-Id": "inst-owner-123"},
        )
        assert r_ok.status_code == 200
        assert state.storage_coord.is_quiescing() is True

        # Simulate an online preview fallback incident for a specific file
        state.diagnostics.record_incident(
            "preview_quiesce_fallback",
            feature="사진 프리뷰",
            target="sample_photo.jpg",
            detail="저장소 잠김으로 썸네일 폴백 발생",
            severity="critical",
            heal_action="resume_storage",
        )

        h1 = client.get("/api/health").json()
        assert h1["degraded"] is True
        assert h1["issues_count"] >= 2

        diag = client.get("/api/system/diagnostics").json()
        assert diag["status"] == "critical"
        assert diag["auto_self_heal"] is False
        assert any(
            i["feature"] == "사진 프리뷰" and i["target"] == "sample_photo.jpg"
            for i in diag["issues"]
        )

        # 4. Self-heal unlocks storage, clears incident, and persists auto_self_heal when requested
        heal = client.post("/api/system/self-heal?action=all&enable_auto_heal=true").json()
        assert heal["ok"] is True
        assert heal["auto_self_heal"] is True
        assert state.storage_coord.is_quiescing() is False
        assert client.get("/api/health").json()["degraded"] is False

        # 5. Watchdog auto-resumes if SIGTERM never arrives
        state.storage_coord.quiesce_and_wait(timeout=1.0)
        assert state.storage_coord.is_quiescing() is True
        state.schedule_shutdown_watchdog(delay_sec=0.15)
        time.sleep(0.35)
        assert state.storage_coord.is_quiescing() is False


def test_online_preview_quiesce_fallback_is_no_store_recorded_and_healed_end_to_end(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import io
    from PIL import Image

    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(tmp_path / "cfg_prev"))
    das_dir = tmp_path / "das_prev"
    das_dir.mkdir(parents=True)
    Image.new("RGB", (1280, 960), (60, 110, 190)).save(
        das_dir / "sample_full.jpg", format="JPEG", quality=92
    )

    state = AppState()
    app = create_app(enable_mount_watcher=False, shared_state=state)
    with TestClient(app) as client:
        assert (
            client.post(
                "/api/storages",
                json={"name": "PreviewDAS", "root_abs_path": str(das_dir), "start_scan_now": False},
            ).status_code
            == 200
        )
        client.post("/api/indexer/start", json={"job_type": "incremental"})
        for _ in range(80):
            if client.get("/api/indexer/status").json()["state"] in ("completed", "idle"):
                break
            time.sleep(0.05)

        mid = client.get("/api/media").json()["items"][0]["id"]

        # 1) Quiesce storage before preview cache exists -> /preview falls back to thumb with Cache-Control: no-store
        state.storage_coord.quiesce_and_wait(timeout=1.0)
        r_fb = client.get(f"/api/media/{mid}/preview")
        assert r_fb.status_code == 200
        assert r_fb.headers.get("cache-control") == "no-store"
        assert r_fb.headers.get("x-dasfolio-preview-fallback") == "thumb"
        fb_im = Image.open(io.BytesIO(r_fb.content))
        assert fb_im.size[0] <= 480

        # 2) Diagnostics automatically captured exact feature & filename
        diag = client.get("/api/system/diagnostics").json()
        assert diag["status"] == "critical"
        assert any(
            i["code"] == "preview_quiesce_fallback"
            and i["feature"] == "사진 프리뷰"
            and i["target"] == "sample_full.jpg"
            for i in diag["issues"]
        )

        # 3) Run self-heal -> storage unlocked & /preview immediately serves full 1280x960 preview!
        heal = client.post("/api/system/self-heal?action=all").json()
        assert heal["ok"] is True
        r_ok = client.get(f"/api/media/{mid}/preview")
        assert r_ok.status_code == 200
        assert r_ok.headers.get("x-dasfolio-preview-fallback") is None
        assert "max-age=86400" in (r_ok.headers.get("cache-control") or "")
        ok_im = Image.open(io.BytesIO(r_ok.content))
        assert ok_im.size == (1280, 960)


def test_sse_per_host_cap_returns_204_without_ping_pong(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Opening >3 SSE streams from the same host must return HTTP 204 so EventSource stops reconnecting."""
    import asyncio

    cfg_dir = tmp_path / "cfg_sse_cap"
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))
    app = create_app(enable_mount_watcher=False)
    state = app.state.dasfolio

    async def _run() -> None:
        loop = asyncio.get_running_loop()
        queues = []
        with state._sse_host_lock:
            host_list = state._sse_queues_by_host.setdefault("testclient", [])
            for _ in range(3):
                q = state.broadcaster.subscribe(loop)
                queues.append(q)
                host_list.append((loop, q))
        # A 4th SSE client from the same host receives HTTP 204 (no eviction storm, existing 3 untouched)
        with TestClient(app) as client:
            resp = client.get("/api/events")
            assert resp.status_code == 204
            assert all(q.empty() for q in queues)
        for q in queues:
            state.broadcaster.unsubscribe(q)

    asyncio.run(_run())


def test_diagnostics_respects_maintenance_and_restores_full_lifecycle(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Maintenance/safe-eject locks must not be cleared by auto-heal; aborted shutdown recovery must reopen SSE & mobile backup."""
    cfg_dir = tmp_path / "cfg_maint"
    monkeypatch.setenv("DASFOLIO_CONFIG_DIR", str(cfg_dir))
    app = create_app(enable_mount_watcher=False)
    state = app.state.dasfolio

    with TestClient(app) as client:
        # 1) Active restore maintenance must NOT be flagged or cleared by self-heal
        state.storage_coord.quiesce_and_wait(timeout=1.0, reason="restore")
        diag = client.get("/api/system/diagnostics").json()
        assert not any(i["code"] == "storage_quiesce_all" for i in diag["issues"])
        heal = client.post("/api/system/self-heal?action=all").json()
        assert state.storage_coord.is_quiescing() is True
        assert "보류" in heal["summary"]
        state.storage_coord.resume()

        # 2) Intentional safe_eject must NOT be flagged as a critical fault
        state.storage_coord.quiesce_and_wait(timeout=1.0, reason="safe_eject")
        diag_eject = client.get("/api/system/diagnostics").json()
        assert not any(i["code"] == "storage_quiesce_all" for i in diag_eject["issues"])
        state.storage_coord.resume()

        # 3) Aborted prepare-shutdown -> recovery restores broadcaster + mobile_backup + storage_coord
        r_shut = client.post(
            "/api/system/prepare-shutdown",
            headers={"X-Dasfolio-Instance-Id": state.instance_id},
        )
        assert r_shut.status_code == 200
        assert state.broadcaster.is_closed is True
        assert state.storage_coord.is_quiescing() is True

        state.recover_from_aborted_shutdown()
        assert state.broadcaster.is_closed is False
        assert state.storage_coord.is_quiescing() is False
        assert state.mobile_backup._worker_thread is not None
        assert state.mobile_backup._worker_thread.is_alive() is True
