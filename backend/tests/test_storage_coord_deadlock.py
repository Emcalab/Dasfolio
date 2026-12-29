"""Regression test for Python cyclic GC reentrancy deadlock in StorageOperationCoordinator."""

from __future__ import annotations

import gc
import threading

from dasfolio.storage_coord import StorageOperationCoordinator


def test_storage_coord_no_self_deadlock_when_gc_finalizes_abandoned_generator_under_lock():
    coord = StorageOperationCoordinator()

    def abandoned_stream():
        # Create a reference cycle so only cyclic GC (not refcount=0) finalizes this generator
        holder: list[object] = []
        holder.append(holder)
        with coord.track_read(storage_id=1, volume_uuid="vol-1"):
            yield b"chunk-1"
            yield b"chunk-2"

    gen = abandoned_stream()
    assert next(gen) == b"chunk-1"
    # Attach a cycle referencing the suspended generator so it waits for cyclic GC
    cycle: list[object] = [gen]
    cycle.append(cycle)
    del gen
    del cycle

    assert coord.active_count(storage_id=1) == 1

    # Simulate GC running on the SAME thread while holding coord._lock (previously deadlocked forever!)
    done = threading.Event()

    def worker():
        with coord._lock:
            gc.collect()
        done.set()

    t = threading.Thread(target=worker, daemon=True)
    t.start()
    assert done.wait(timeout=3.0), "Deadlock detected when GC finalized track_read under _lock!"
    assert coord.active_count(storage_id=1) == 0
