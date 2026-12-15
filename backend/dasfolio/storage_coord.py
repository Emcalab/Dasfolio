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
class _ActiveRead:
    op_id: int
    storage_id: int
    device_id: str | None
    cancel_event: threading.Event = field(default_factory=threading.Event)


class StorageOperationCoordinator:
    """Coordinates active DAS reads (mobile streams/previews) with safe-eject and device revocation."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._next_id = 1
        self._active: dict[int, _ActiveRead] = {}
        self._quiesce_all = False
        self._quiesced_storages: set[int] = set()
        self._preview_locks: dict[int, threading.Lock] = {}

    def get_preview_lock(self, media_id: int) -> threading.Lock:
        with self._lock:
            lock = self._preview_locks.get(media_id)
            if lock is None:
                # Cap dictionary growth lazily
                if len(self._preview_locks) > 2048:
                    self._preview_locks = {
                        k: v for k, v in self._preview_locks.items() if v.locked()
                    }
                lock = threading.Lock()
                self._preview_locks[media_id] = lock
            return lock

    def is_quiescing(self, storage_id: int | None = None) -> bool:
        with self._lock:
            if self._quiesce_all:
                return True
            if storage_id is not None and storage_id in self._quiesced_storages:
                return True
            return False

    @contextmanager
    def track_read(
        self, storage_id: int, device_id: str | None = None
    ) -> Iterator[threading.Event]:
        """Register an in-flight storage read; yields a cancel_event set on quiesce or device revoke."""
        with self._lock:
            if self._quiesce_all or storage_id in self._quiesced_storages:
                raise StorageQuiescingError("DAS 안전 분리 또는 종료 중이라 파일 읽기가 일시 중단되었습니다.")
            op_id = self._next_id
            self._next_id += 1
            op = _ActiveRead(op_id=op_id, storage_id=storage_id, device_id=device_id)
            self._active[op_id] = op
        try:
            yield op.cancel_event
        finally:
            with self._cond:
                self._active.pop(op_id, None)
                self._cond.notify_all()

    def active_count(self, storage_id: int | None = None) -> int:
        with self._lock:
            if storage_id is None:
                return len(self._active)
            return sum(1 for op in self._active.values() if op.storage_id == storage_id)

    def revoke_device_streams(self, device_id: str) -> int:
        """Signal all in-flight reads for a revoked mobile device to terminate immediately."""
        count = 0
        with self._lock:
            for op in self._active.values():
                if op.device_id == device_id:
                    op.cancel_event.set()
                    count += 1
        return count

    def quiesce_and_wait(
        self, storage_id: int | None = None, timeout: float = 8.0
    ) -> bool:
        """Block new reads, signal active reads to stop, and wait until drained."""
        deadline = time.monotonic() + max(0.1, timeout)
        with self._cond:
            if storage_id is None:
                self._quiesce_all = True
            else:
                self._quiesced_storages.add(storage_id)

            for op in self._active.values():
                if storage_id is None or op.storage_id == storage_id:
                    op.cancel_event.set()

            while True:
                remaining = [
                    op
                    for op in self._active.values()
                    if storage_id is None or op.storage_id == storage_id
                ]
                if not remaining:
                    return True
                wait_left = deadline - time.monotonic()
                if wait_left <= 0:
                    return False
                self._cond.wait(timeout=min(0.25, wait_left))

    def resume(self, storage_id: int | None = None) -> None:
        """Allow storage reads again after quiesce finishes or storage reconnects."""
        with self._lock:
            if storage_id is None:
                self._quiesce_all = False
                self._quiesced_storages.clear()
            else:
                self._quiesced_storages.discard(storage_id)
