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
            target="photo_2015-05-02_19-46-23.jpg",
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
            i["feature"] == "사진 프리뷰" and i["target"] == "photo_2015-05-02_19-46-23.jpg"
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
