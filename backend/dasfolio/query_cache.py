"""Thread-safe domain-scoped revision tracker & single-flight bounded LRU query cache.

Prevents stale reads across concurrent writes, avoids thundering herds on cache misses,
and isolates unrelated background loops (e.g. photo_stacks, face_directory) from
invalidating expensive library aggregates like Dashboard / Facets / Directories.
"""

from __future__ import annotations

import threading
from collections import OrderedDict
from typing import Any, Callable, Hashable, TypeVar

T = TypeVar("T")

ALL_DOMAINS: tuple[str, ...] = ("media", "albums", "tags", "faces", "stacks", "storages")


class DomainRevisionTracker:
    """Monotonic per-domain revision counters plus a global db_gen counter."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._db_gen: int = 0
        self._revs: dict[str, int] = {d: 0 for d in ALL_DOMAINS}

    def bump(self, *domains: str) -> None:
        targets = domains or ALL_DOMAINS
        with self._lock:
            for d in targets:
                self._revs[d] = self._revs.get(d, 0) + 1

    def reset_all(self) -> None:
        """Increment global DB generation (e.g. on restore/switch_database)."""
        with self._lock:
            self._db_gen += 1
            for d in list(self._revs.keys()):
                self._revs[d] += 1

    def snapshot(self, domains: tuple[str, ...]) -> tuple[int, ...]:
        with self._lock:
            return (self._db_gen, *(self._revs.get(d, 0) for d in domains))


class _InFlight:
    __slots__ = ("event", "value", "error")

    def __init__(self) -> None:
        self.event = threading.Event()
        self.value: Any = None
        self.error: BaseException | None = None


class DomainQueryCache:
    """Bounded LRU cache with domain revision validation and single-flight deduplication."""

    def __init__(self, revisions: DomainRevisionTracker, maxsize: int = 64) -> None:
        self.revisions = revisions
        self._maxsize = max(8, int(maxsize))
        self._lock = threading.Lock()
        self._entries: OrderedDict[Hashable, tuple[tuple[int, ...], Any]] = OrderedDict()
        self._inflight: dict[tuple[Hashable, tuple[int, ...]], _InFlight] = {}
        self.hits: int = 0
        self.misses: int = 0

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()

    def get_or_compute(
        self,
        key: Hashable,
        domains: tuple[str, ...],
        compute_fn: Callable[[], T],
    ) -> T:
        rev_start = self.revisions.snapshot(domains)
        inflight_key = (key, rev_start)
        leader = False
        flight: _InFlight | None = None

        with self._lock:
            cached = self._entries.get(key)
            if cached is not None and cached[0] == rev_start:
                self._entries.move_to_end(key)
                self.hits += 1
                return cached[1]

            existing = self._inflight.get(inflight_key)
            if existing is not None:
                flight = existing
            else:
                flight = _InFlight()
                self._inflight[inflight_key] = flight
                self.misses += 1
                leader = True

        if not leader:
            assert flight is not None
            flight.event.wait()
            if flight.error is not None:
                raise flight.error
            return flight.value

        assert flight is not None
        try:
            value = compute_fn()
        except BaseException as exc:
            flight.error = exc
            with self._lock:
                self._inflight.pop(inflight_key, None)
            flight.event.set()
            raise

        rev_end = self.revisions.snapshot(domains)
        flight.value = value
        with self._lock:
            self._inflight.pop(inflight_key, None)
            # Race guard: only publish into cache if none of the watched domains mutated mid-flight
            if rev_end == rev_start:
                self._entries[key] = (rev_start, value)
                self._entries.move_to_end(key)
                while len(self._entries) > self._maxsize:
                    self._entries.popitem(last=False)
        flight.event.set()
        return value
