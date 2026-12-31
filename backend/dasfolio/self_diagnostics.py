"""Runtime Self-Diagnostics and safe, transparent Self-Healing for Dasfolio."""

from __future__ import annotations

import os
import shutil
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def _utcnow_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@dataclass
class DiagnosticIncident:
    code: str
    feature: str
    target: str
    detail: str
    severity: str = "warning"  # "warning" | "critical"
    heal_action: str = "resume_storage"
    requires_restart: bool = False
    count: int = 1
    first_seen_at: str = field(default_factory=_utcnow_iso)
    last_seen_at: str = field(default_factory=_utcnow_iso)
    last_seen_mono: float = field(default_factory=time.monotonic)


class SelfDiagnosticMonitor:
    """Tracks concrete runtime anomalies (feature + file/component) and runs deep health probes."""

    INCIDENT_TTL_SEC = 300.0

    ACTIVE_MAINTENANCE_REASONS = frozenset({"restore", "db_switch", "shutdown", "delete_storage"})
    INTENTIONAL_QUIESCE_REASONS = frozenset({"safe_eject"})
    WAL_HEAL_COOLDOWN_SEC = 300.0

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._incidents: dict[str, DiagnosticIncident] = {}
        self._last_heal_at: str | None = None
        self._last_heal_summary: str | None = None
        self._wal_heal_cooldown_until: float = 0.0
        self._wal_auto_attempt_cooldown_until: float = 0.0

    def record_incident(
        self,
        code: str,
        *,
        feature: str,
        target: str,
        detail: str,
        severity: str = "warning",
        heal_action: str = "resume_storage",
        requires_restart: bool = False,
    ) -> None:
        now_iso = _utcnow_iso()
        now_mono = time.monotonic()
        with self._lock:
            existing = self._incidents.get(code)
            if existing is not None:
                existing.target = target or existing.target
                existing.detail = detail
                existing.severity = severity
                existing.heal_action = heal_action
                existing.requires_restart = requires_restart
                existing.count += 1
                existing.last_seen_at = now_iso
                existing.last_seen_mono = now_mono
            else:
                self._incidents[code] = DiagnosticIncident(
                    code=code,
                    feature=feature,
                    target=target,
                    detail=detail,
                    severity=severity,
                    heal_action=heal_action,
                    requires_restart=requires_restart,
                    count=1,
                    first_seen_at=now_iso,
                    last_seen_at=now_iso,
                    last_seen_mono=now_mono,
                )

    def clear_incidents(self, codes: set[str] | None = None) -> None:
        with self._lock:
            if codes is None:
                self._incidents.clear()
            else:
                for c in codes:
                    self._incidents.pop(c, None)

    def _active_incidents(self) -> list[DiagnosticIncident]:
        cutoff = time.monotonic() - self.INCIDENT_TTL_SEC
        with self._lock:
            expired = [k for k, v in self._incidents.items() if v.last_seen_mono < cutoff]
            for k in expired:
                self._incidents.pop(k, None)
            return list(self._incidents.values())

    def collect_issues(self, state: Any) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        """Run fast non-blocking probes and merge with recent runtime incidents."""
        issues: list[dict[str, Any]] = []
        seen_codes: set[str] = set()

        # 1. StorageOperationCoordinator stuck quiesce check
        coord_snap = state.storage_coord.snapshot()
        quiesce_all = bool(coord_snap.get("quiesce_all"))
        quiesce_reason = str(coord_snap.get("quiesce_reason") or "unspecified")
        quiesce_age_sec = coord_snap.get("quiesce_age_sec")
        quiesced_storages = list(coord_snap.get("quiesced_storages") or [])
        quiesced_volumes = list(coord_snap.get("quiesced_volumes") or [])
        reasons_by_storage = dict(coord_snap.get("quiesce_reasons_by_storage") or {})
        reasons_by_volume = dict(coord_snap.get("quiesce_reasons_by_volume") or {})

        in_active_maintenance = quiesce_all and quiesce_reason in self.ACTIVE_MAINTENANCE_REASONS
        in_intentional_eject = quiesce_all and quiesce_reason in self.INTENTIONAL_QUIESCE_REASONS

        if quiesce_all and not in_active_maintenance and not in_intentional_eject:
            # Do not report an in-progress prepare_shutdown as a fault during its initial 3s grace window
            if quiesce_reason != "prepare_shutdown" or quiesce_age_sec is None or float(quiesce_age_sec) >= 3.0:
                seen_codes.add("storage_quiesce_all")
                issues.append(
                    {
                        "code": "storage_quiesce_all",
                        "severity": "critical",
                        "feature": "저장소 읽기 · 프리뷰 · 동영상",
                        "target": "StorageOperationCoordinator (전체 저장소)",
                        "detail": "저장소 전체가 종료 대기(quiesce) 상태로 잠겨 고해상도 프리뷰와 원본 읽기가 차단되고 있습니다.",
                        "heal_action": "resume_storage",
                        "requires_restart": False,
                        "count": 1,
                        "detected_at": _utcnow_iso(),
                    }
                )
        elif not in_active_maintenance and (quiesced_storages or quiesced_volumes):
            # Ignore intentional safe_eject or active delete_storage locks; flag only stale/unspecified locks
            stale_storage_ids = {
                sid
                for sid in quiesced_storages
                if reasons_by_storage.get(sid, "unspecified")
                not in (self.ACTIVE_MAINTENANCE_REASONS | self.INTENTIONAL_QUIESCE_REASONS)
            }
            stale_volumes = {
                vu
                for vu in quiesced_volumes
                if reasons_by_volume.get(vu, "unspecified")
                not in (self.ACTIVE_MAINTENANCE_REASONS | self.INTENTIONAL_QUIESCE_REASONS)
            }
            try:
                with state.db.read() as conn:
                    online_locked = [
                        str(r["name"])
                        for r in conn.execute(
                            "SELECT id, name, volume_uuid, status FROM storages WHERE status = 'online'"
                        ).fetchall()
                        if int(r["id"]) in stale_storage_ids
                        or (r["volume_uuid"] and str(r["volume_uuid"]) in stale_volumes)
                    ]
            except Exception:
                online_locked = []
            if online_locked:
                seen_codes.add("storage_quiesce_stale")
                issues.append(
                    {
                        "code": "storage_quiesce_stale",
                        "severity": "warning",
                        "feature": "저장소 읽기 · 프리뷰",
                        "target": ", ".join(online_locked),
                        "detail": "연결된 DAS가 안전 분리 잠금 상태로 남아 프리뷰가 썸네일로 대체되고 있습니다.",
                        "heal_action": "resume_storage",
                        "requires_restart": False,
                        "count": len(online_locked),
                        "detected_at": _utcnow_iso(),
                    }
                )

        # 2. Recent concrete incidents (exact feature + filename)
        for inc in self._active_incidents():
            if inc.code in seen_codes:
                continue
            seen_codes.add(inc.code)
            issues.append(
                {
                    "code": inc.code,
                    "severity": inc.severity,
                    "feature": inc.feature,
                    "target": inc.target,
                    "detail": inc.detail,
                    "heal_action": inc.heal_action,
                    "requires_restart": inc.requires_restart,
                    "count": inc.count,
                    "detected_at": inc.last_seen_at,
                }
            )

        # 3. SQLite responsiveness & WAL size check
        db_latency_ms = 0.0
        wal_bytes = 0
        db_ok = True
        try:
            t0 = time.monotonic()
            with state.db.read() as conn:
                conn.execute("SELECT 1").fetchone()
            db_latency_ms = round((time.monotonic() - t0) * 1000.0, 2)
            wal_path = Path(str(state.db.db_path) + "-wal")
            if wal_path.exists():
                wal_bytes = wal_path.stat().st_size
            now_mono = time.monotonic()
            if wal_bytes > 256 * 1024 * 1024 and now_mono >= self._wal_heal_cooldown_until:
                # Try a silent short-timeout TRUNCATE checkpoint at most once per 60s so
                # /api/health never stalls behind a long reader or pops up false recovery modals.
                should_try_auto = False
                with self._lock:
                    if now_mono >= self._wal_auto_attempt_cooldown_until:
                        self._wal_auto_attempt_cooldown_until = now_mono + 60.0
                        should_try_auto = True
                if should_try_auto:
                    if hasattr(state.db, "checkpoint_wal_truncate"):
                        state.db.checkpoint_wal_truncate(timeout_ms=250, skip_if_busy=True)
                    elif hasattr(state.db, "checkpoint_wal_passive"):
                        state.db.checkpoint_wal_passive()
                wal_bytes = wal_path.stat().st_size if wal_path.exists() else 0
                # Only alert the user if the WAL remains genuinely huge (>1 GB) after auto-truncate
                if wal_bytes > 1024 * 1024 * 1024:
                    issues.append(
                        {
                            "code": "sqlite_wal_bloated",
                            "severity": "warning",
                            "feature": "데이터베이스 캐시 (SQLite WAL)",
                            "target": wal_path.name,
                            "detail": f"SQLite WAL 파일이 {wal_bytes / (1024 * 1024):.0f} MB로 비대해졌습니다. 체크포인트로 정리할 수 있습니다.",
                            "heal_action": "checkpoint_wal",
                            "requires_restart": False,
                            "count": 1,
                            "detected_at": _utcnow_iso(),
                        }
                    )
        except Exception as exc:
            db_ok = False
            issues.append(
                {
                    "code": "sqlite_unreachable",
                    "severity": "critical",
                    "feature": "로컬 데이터베이스",
                    "target": Path(state.db.db_path).name,
                    "detail": f"DB 응답 확인 중 오류가 발생했습니다: {exc}",
                    "heal_action": "checkpoint_wal",
                    "requires_restart": True,
                    "count": 1,
                    "detected_at": _utcnow_iso(),
                }
            )

        # 4. Background worker thread liveness (only if previously started, not during unit test init)
        face_dir_alive = bool(
            getattr(state.db.face_directory, "_thread", None)
            and state.db.face_directory._thread.is_alive()
        )
        stacks_alive = bool(
            getattr(state.db.photo_stacks, "_thread", None)
            and state.db.photo_stacks._thread.is_alive()
        )
        bg_started = bool(getattr(state, "_background_started", False))
        if bg_started and (not face_dir_alive or not stacks_alive):
            dead_names = []
            if not face_dir_alive:
                dead_names.append("FaceDirectory")
            if not stacks_alive:
                dead_names.append("PhotoStacks")
            issues.append(
                {
                    "code": "background_worker_stopped",
                    "severity": "warning",
                    "feature": "백그라운드 인물·묶음 갱신",
                    "target": ", ".join(dead_names),
                    "detail": "백그라운드 갱신 스레드가 중지되어 목록 반영이 지연될 수 있습니다.",
                    "heal_action": "restart_background_workers",
                    "requires_restart": False,
                    "count": 1,
                    "detected_at": _utcnow_iso(),
                }
            )

        # 5. Local cache disk headroom check
        disk_free_bytes = 0
        try:
            disk_free_bytes = shutil.disk_usage(Path(state.db.db_path).parent).free
            if disk_free_bytes < 1024 * 1024 * 1024:
                issues.append(
                    {
                        "code": "local_disk_low",
                        "severity": "warning",
                        "feature": "로컬 디스크 여유 공간",
                        "target": str(Path(state.db.db_path).parent.name),
                        "detail": f"로컬 디스크 여유 공간이 {disk_free_bytes / (1024 * 1024):.0f} MB로 부족합니다.",
                        "heal_action": "none",
                        "requires_restart": False,
                        "count": 1,
                        "detected_at": _utcnow_iso(),
                    }
                )
        except OSError:
            pass

        status = "ok"
        if any(i["severity"] == "critical" for i in issues):
            status = "critical"
        elif issues:
            status = "degraded"

        metrics = {
            "pid": os.getpid(),
            "instance_id": state.instance_id,
            "db_ok": db_ok,
            "db_latency_ms": db_latency_ms,
            "wal_bytes": wal_bytes,
            "storage_quiesce_all": quiesce_all,
            "storage_quiesced_count": len(quiesced_storages) + len(quiesced_volumes),
            "active_storage_ops": int(coord_snap.get("active_ops", 0)),
            "face_directory_alive": face_dir_alive,
            "photo_stacks_alive": stacks_alive,
            "disk_free_bytes": disk_free_bytes,
            "last_heal_at": self._last_heal_at,
            "last_heal_summary": self._last_heal_summary,
        }
        return issues, {"status": status, "issues": issues, "metrics": metrics, "checked_at": _utcnow_iso()}

    def run_self_heal(self, state: Any, action: str = "all") -> dict[str, Any]:
        """Execute safe, non-destructive recovery actions and return refreshed diagnostics."""
        coord_snap = state.storage_coord.snapshot()
        quiesce_all = bool(coord_snap.get("quiesce_all"))
        quiesce_reason = str(coord_snap.get("quiesce_reason") or "unspecified")
        if quiesce_all and quiesce_reason in self.ACTIVE_MAINTENANCE_REASONS:
            _, report = self.collect_issues(state)
            return {
                "ok": True,
                "healed_actions": [],
                "summary": "DB 복원·전환 또는 종료 작업이 진행 중이라 자동 복구를 보류했습니다.",
                "diagnostics": report,
            }

        healed: list[str] = []
        issues_before, _ = self.collect_issues(state)
        needed_actions = (
            {i["heal_action"] for i in issues_before if i.get("heal_action") not in (None, "", "none")}
            if action == "all"
            else {action}
        )

        if "resume_storage" in needed_actions or action == "resume_storage":
            if quiesce_all and quiesce_reason in self.INTENTIONAL_QUIESCE_REASONS and action == "all":
                healed.append("DAS 안전 분리 상태 유지 (자동 해제 생략)")
            else:
                if hasattr(state, "recover_from_aborted_shutdown"):
                    state.recover_from_aborted_shutdown()
                else:
                    state.cancel_shutdown_watchdog()
                    if hasattr(state, "broadcaster") and hasattr(state.broadcaster, "reopen"):
                        state.broadcaster.reopen()
                    state.storage_coord.resume()
                    state.db.start_background(state)
                    if hasattr(state, "mobile_backup"):
                        state.mobile_backup.start()
                self.clear_incidents({"preview_quiesce_fallback", "video_quiesce_blocked"})
                healed.append("저장소 읽기 잠금 해제 및 백그라운드 서비스 정상화")

        if "restart_background_workers" in needed_actions or action == "restart_background_workers":
            state.db.start_background(state)
            if hasattr(state, "broadcaster") and hasattr(state.broadcaster, "reopen"):
                state.broadcaster.reopen()
            if hasattr(state, "mobile_backup"):
                state.mobile_backup.start()
            self.clear_incidents({"background_worker_stopped"})
            healed.append("백그라운드 인물·사진 묶음 스레드 재시작")

        if "checkpoint_wal" in needed_actions or action == "checkpoint_wal":
            try:
                with state.db.write() as conn:
                    row = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
                busy = int(row[0]) if row is not None else 0
                wal_path = Path(str(state.db.db_path) + "-wal")
                post_wal = wal_path.stat().st_size if wal_path.exists() else 0
                if busy == 0 and post_wal <= 256 * 1024 * 1024:
                    self.clear_incidents({"sqlite_wal_bloated"})
                    healed.append("SQLite WAL 체크포인트 정리 완료")
                else:
                    with self._lock:
                        self._wal_heal_cooldown_until = time.monotonic() + self.WAL_HEAL_COOLDOWN_SEC
                    healed.append(
                        f"SQLite WAL 체크포인트 일부 보류 (활성 읽기 작업 존재 · 잔여 {post_wal / (1024 * 1024):.0f} MB)"
                    )
            except Exception as exc:
                with self._lock:
                    self._wal_heal_cooldown_until = time.monotonic() + self.WAL_HEAL_COOLDOWN_SEC
                healed.append(f"SQLite WAL 체크포인트 실패: {exc}")

        # Always clear resolved transient incidents if action == 'all' and no hard lock remains
        if action == "all" and not state.storage_coord.snapshot().get("quiesce_all"):
            self.clear_incidents({"preview_quiesce_fallback", "video_quiesce_blocked"})

        summary = " · ".join(healed) if healed else "추가 복구가 필요한 항목이 없습니다."
        with self._lock:
            self._last_heal_at = _utcnow_iso()
            self._last_heal_summary = summary

        _, after_report = self.collect_issues(state)
        return {
            "ok": after_report["status"] == "ok",
            "healed_actions": healed,
            "summary": summary,
            "diagnostics": after_report,
        }
