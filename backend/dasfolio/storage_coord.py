"""Storage operation coordinator & RFC 9110 HTTP Range helper for safe DAS quiescing."""

from __future__ import annotations

import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Iterator


class StorageQuiescingError(RuntimeError):
    """Raised when a storage read is attempted while the storage is quiescing for safe eject/shutdown."""


def parse_http_range(
    range_header: str,
    file_size: int,
    default_chunk_bytes: int = 2 * 1024 * 1024,
) -> tuple[int, int]:
    """Parse a single RFC 9110 HTTP byte range header.

    Supports:
    - `bytes=start-end`
    - `bytes=start-` (bounded by default_chunk_bytes for responsive video scrubbing)
    - `bytes=-suffix_length` (suffix byte range, used by iOS AVPlayer / Safari for MP4 moov atoms)

    Raises ValueError for malformed, multi-range, or unsatisfiable ranges (HTTP 416).
    """
    if file_size <= 0:
        raise ValueError("Empty file cannot satisfy byte range")
    raw = (range_header or "").strip()
    if "=" not in raw:
        raise ValueError("Missing '=' in Range header")
    unit, spec = raw.split("=", 1)
    if unit.strip().lower() != "bytes":
        raise ValueError("Only 'bytes' range unit is supported")
    spec = spec.strip()
    if "," in spec or "-" not in spec:
        raise ValueError("Multi-range or invalid byte range")

    start_s, end_s = spec.split("-", 1)
    start_s = start_s.strip()
    end_s = end_s.strip()

    if not start_s and not end_s:
        raise ValueError("Empty byte range")

    if not start_s:
        # Suffix range: bytes=-N (last N bytes)
        suffix_len = int(end_s)
        if suffix_len <= 0:
            raise ValueError("Suffix length must be positive")
        if suffix_len >= file_size:
            return 0, file_size - 1
        return file_size - suffix_len, file_size - 1

    start = int(start_s)
    if start < 0 or start >= file_size:
        raise ValueError("Range start out of bounds")

    if end_s:
        end = int(end_s)
        if end < start:
            raise ValueError("Range end precedes start")
        end = min(end, file_size - 1)
    else:
        end = min(file_size - 1, start + max(65536, default_chunk_bytes) - 1)

    return start, end


@dataclass
class _ActiveOp:
    op_id: int
    storage_id: int
    kind: str = "read"
    device_id: str | None = None
    volume_uuid: str | None = None
    cancel_event: threading.Event = field(default_factory=threading.Event)


class StorageOperationCoordinator:
    """Coordinates active DAS operations (reads, uploads, SHA, publish) with safe-eject and device revocation."""

    def __init__(self) -> None:
        # Use RLock so a Python cyclic GC finalizing an abandoned StreamingResponse generator
        # on the same thread inside `with self._lock:` can never self-deadlock on `__exit__`.
        self._lock = threading.RLock()
        self._cond = threading.Condition(self._lock)
        self._next_id = 1
        self._active: dict[int, _ActiveOp] = {}
        self._quiesce_all = False
        self._quiesce_reason: str | None = None
        self._quiesce_since_mono: float | None = None
        self._quiesced_storages: set[int] = set()
        self._quiesced_volumes: set[str] = set()
        self._quiesce_reasons_by_storage: dict[int, str] = {}
        self._quiesce_reasons_by_volume: dict[str, str] = {}
        self._preview_stripes: list[threading.Lock] = [threading.Lock() for _ in range(128)]

    def get_preview_lock(self, media_id: int) -> threading.Lock:
        return self._preview_stripes[int(media_id) % len(self._preview_stripes)]

    def is_quiescing(
        self, storage_id: int | None = None, volume_uuid: str | None = None
    ) -> bool:
        with self._lock:
            if self._quiesce_all:
                return True
            if storage_id is not None and storage_id in self._quiesced_storages:
                return True
            if volume_uuid and volume_uuid in self._quiesced_volumes:
                return True
            return False

    def snapshot(self) -> dict[str, object]:
        """Return a thread-safe diagnostic snapshot of quiesce locks and active operations."""
        with self._lock:
            age_sec = (
                round(max(0.0, time.monotonic() - self._quiesce_since_mono), 2)
                if self._quiesce_all and self._quiesce_since_mono is not None
                else None
            )
            return {
                "quiesce_all": self._quiesce_all,
                "quiesce_reason": self._quiesce_reason,
                "quiesce_age_sec": age_sec,
                "quiesced_storages": sorted(self._quiesced_storages),
                "quiesced_volumes": sorted(self._quiesced_volumes),
                "quiesce_reasons_by_storage": dict(self._quiesce_reasons_by_storage),
                "quiesce_reasons_by_volume": dict(self._quiesce_reasons_by_volume),
                "active_ops": len(self._active),
            }

    @contextmanager
    def track_operation(
        self,
        storage_id: int,
        *,
        kind: str = "read",
        device_id: str | None = None,
        volume_uuid: str | None = None,
    ) -> Iterator[threading.Event]:
        """Register an in-flight storage operation; yields cancel_event set on quiesce or device revoke."""
        norm_vol = (volume_uuid or "").strip() or None
        # Allocate Event and _ActiveOp BEFORE acquiring self._lock so allocation-triggered GC
        # cannot run generator finalizers while holding the coordinator lock.
        cancel_ev = threading.Event()
        op = _ActiveOp(
            op_id=0,
            storage_id=storage_id,
            kind=kind,
            device_id=device_id,
            volume_uuid=norm_vol,
            cancel_event=cancel_ev,
        )
        with self._lock:
            if (
                self._quiesce_all
                or storage_id in self._quiesced_storages
                or (norm_vol is not None and norm_vol in self._quiesced_volumes)
            ):
                raise StorageQuiescingError("DAS 안전 분리 또는 종료 중이라 저장소 작업이 일시 중단되었습니다.")
            op_id = self._next_id
            self._next_id += 1
            op.op_id = op_id
            self._active[op_id] = op
        try:
            yield op.cancel_event
        finally:
            with self._cond:
                self._active.pop(op_id, None)
                self._cond.notify_all()

    @contextmanager
    def track_read(
        self,
        storage_id: int,
        device_id: str | None = None,
        *,
        volume_uuid: str | None = None,
    ) -> Iterator[threading.Event]:
        """Backward-compatible wrapper for read operations."""
        with self.track_operation(
            storage_id, kind="read", device_id=device_id, volume_uuid=volume_uuid
        ) as cancel_event:
            yield cancel_event

    def active_count(self, storage_id: int | None = None, volume_uuid: str | None = None) -> int:
        norm_vol = (volume_uuid or "").strip() or None
        with self._lock:
            if storage_id is None and norm_vol is None:
                return len(self._active)
            return sum(
                1
                for op in self._active.values()
                if (storage_id is not None and op.storage_id == storage_id)
                or (norm_vol is not None and op.volume_uuid == norm_vol)
            )

    def revoke_device_streams(self, device_id: str) -> int:
        """Signal all in-flight operations (reads, uploads, SHA) for a revoked device to stop immediately."""
        count = 0
        with self._lock:
            for op in self._active.values():
                if op.device_id == device_id:
                    op.cancel_event.set()
                    count += 1
        return count

    def cancel_device_operations(self, device_id: str) -> int:
        return self.revoke_device_streams(device_id)

    def quiesce_and_wait(
        self,
        storage_id: int | None = None,
        timeout: float = 8.0,
        *,
        volume_uuid: str | None = None,
        reason: str = "unspecified",
    ) -> bool:
        """Block new operations on storage/volume, signal active ones to stop, and wait until drained."""
        deadline = time.monotonic() + max(0.1, timeout)
        norm_vol = (volume_uuid or "").strip() or None
        clean_reason = (reason or "unspecified").strip() or "unspecified"
        with self._cond:
            if storage_id is None and norm_vol is None:
                self._quiesce_all = True
                self._quiesce_reason = clean_reason
                self._quiesce_since_mono = time.monotonic()
            else:
                if storage_id is not None:
                    self._quiesced_storages.add(storage_id)
                    self._quiesce_reasons_by_storage[storage_id] = clean_reason
                if norm_vol is not None:
                    self._quiesced_volumes.add(norm_vol)
                    self._quiesce_reasons_by_volume[norm_vol] = clean_reason

            def _matches(op: _ActiveOp) -> bool:
                if storage_id is None and norm_vol is None:
                    return True
                if storage_id is not None and op.storage_id == storage_id:
                    return True
                if norm_vol is not None and op.volume_uuid == norm_vol:
                    return True
                return False

            for op in self._active.values():
                if _matches(op):
                    op.cancel_event.set()

            while True:
                remaining = [op for op in self._active.values() if _matches(op)]
                if not remaining:
                    return True
                wait_left = deadline - time.monotonic()
                if wait_left <= 0:
                    return False
                self._cond.wait(timeout=min(0.25, wait_left))

    def resume(self, storage_id: int | None = None, *, volume_uuid: str | None = None) -> None:
        """Allow storage operations again after quiesce finishes or storage reconnects."""
        norm_vol = (volume_uuid or "").strip() or None
        with self._lock:
            if storage_id is None and norm_vol is None:
                self._quiesce_all = False
                self._quiesce_reason = None
                self._quiesce_since_mono = None
                self._quiesced_storages.clear()
                self._quiesced_volumes.clear()
                self._quiesce_reasons_by_storage.clear()
                self._quiesce_reasons_by_volume.clear()
            else:
                if storage_id is not None:
                    self._quiesced_storages.discard(storage_id)
                    self._quiesce_reasons_by_storage.pop(storage_id, None)
                if norm_vol is not None:
                    self._quiesced_volumes.discard(norm_vol)
                    self._quiesce_reasons_by_volume.pop(norm_vol, None)
