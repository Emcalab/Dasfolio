"""Integrity audit engine: missing/orphan detection, failed items, missing thumbs, and 2-stage duplicate verification."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from .config import BootstrapConfig
from .db import Database, utcnow_iso
from .media_utils import (
    classify_media_type,
    compute_full_sha256_fd,
    dir_has_personal_vault_marker,
    is_path_under_excluded_prefixes,
    matches_exclude,
    path_or_ancestor_has_personal_vault_marker,
)
from .mobile_backup import record_presence_event
from .volumes import get_storage_thumb_dir, resolve_storage_mount


def run_integrity_audit(
    db: Database,
    bootstrap: BootstrapConfig,
    storage_id: int | None = None,
    verify_duplicates_sha256: bool = True,
    max_samples: int = 200,
    excluded_paths_provider: Any = None,
) -> dict[str, Any]:
    """Run a comprehensive non-destructive integrity audit across registered storages."""
    settings = db.get_runtime_settings()

    with db.read() as conn:
        if storage_id is not None:
            storages = [
                dict(r)
                for r in conn.execute("SELECT * FROM storages WHERE id = ?", (storage_id,)).fetchall()
            ]
        else:
            storages = [
                dict(r) for r in conn.execute("SELECT * FROM storages ORDER BY id ASC").fetchall()
            ]

    storage_map = {st["id"]: st for st in storages}
    if not storage_map:
        return {
            "summary": {
                "total_indexed": 0,
                "missing_orphans": 0,
                "failed_items": 0,
                "incomplete_items": 0,
                "missing_thumbs": 0,
                "unindexed_on_disk": 0,
                "duplicate_groups": 0,
                "duplicate_extra_bytes": 0,
            },
            "orphans": [],
            "failed": [],
            "incomplete": [],
            "missing_thumbs": [],
            "unindexed_samples": [],
            "duplicates": [],
        }

    # Resolve current mount state
    for st in storages:
        is_online, resolved_root, mount_path = resolve_storage_mount(st)
        st["status"] = "online" if is_online else "offline"
        st["root_abs_path"] = resolved_root
        st["last_mount_path"] = mount_path

    sids = list(storage_map.keys())
    ph = ",".join("?" for _ in sids)

    with db.read() as conn:
        items = [
            dict(r)
            for r in conn.execute(
                f"""
                SELECT id, storage_id, rel_path, filename, media_type, file_size, mtime_ns,
                       fast_hash, full_sha256, index_stage, index_error, retry_count,
                       is_missing, thumb_rel_path, thumb_location
                FROM media_items
                WHERE storage_id IN ({ph})
                """,
                sids,
            ).fetchall()
        ]

    orphans: list[dict[str, Any]] = []
    failed: list[dict[str, Any]] = []
    incomplete: list[dict[str, Any]] = []
    missing_thumbs: list[dict[str, Any]] = []
    fast_hash_groups: dict[tuple[str, int], list[dict[str, Any]]] = {}
    known_rels_by_storage: dict[int, set[str]] = {sid: set() for sid in sids}

    for it in items:
        sid = it["storage_id"]
        st = storage_map[sid]
        known_rels_by_storage[sid].add(it["rel_path"])

        is_missing = bool(it["is_missing"])
        if not is_missing and st["status"] == "online":
            abs_p = Path(st["root_abs_path"]) / it["rel_path"]
            if not abs_p.exists():
                is_missing = True

        if is_missing:
            orphans.append(
                {
                    "id": it["id"],
                    "storage_id": sid,
                    "storage_name": st["name"],
                    "rel_path": it["rel_path"],
                    "filename": it["filename"],
                    "file_size": it["file_size"],
                }
            )
            continue

        if it["index_error"]:
            failed.append(
                {
                    "id": it["id"],
                    "storage_id": sid,
                    "storage_name": st["name"],
                    "rel_path": it["rel_path"],
                    "filename": it["filename"],
                    "error": it["index_error"],
                    "retry_count": it["retry_count"],
                }
            )

        if it["index_stage"] != "geocoded":
            incomplete.append(
                {
                    "id": it["id"],
                    "storage_id": sid,
                    "storage_name": st["name"],
                    "rel_path": it["rel_path"],
                    "filename": it["filename"],
                    "index_stage": it["index_stage"],
                }
            )

        # Check thumbnail existence
        if it["thumb_rel_path"]:
            if it["thumb_location"] == "das":
                if st["status"] == "online":
                    tbase, _ = get_storage_thumb_dir(st, bootstrap.local_thumb_dir, "das")
                    if not (tbase / it["thumb_rel_path"]).exists():
                        missing_thumbs.append(
                            {
                                "id": it["id"],
                                "storage_id": sid,
                                "filename": it["filename"],
                                "rel_path": it["rel_path"],
                            }
                        )
            else:
                tbase = Path(bootstrap.local_thumb_dir).expanduser()
                if not (tbase / it["thumb_rel_path"]).exists():
                    missing_thumbs.append(
                        {
                            "id": it["id"],
                            "storage_id": sid,
                            "filename": it["filename"],
                            "rel_path": it["rel_path"],
                        }
                    )
        elif it["index_stage"] == "geocoded" and not it["index_error"]:
            missing_thumbs.append(
                {
                    "id": it["id"],
                    "storage_id": sid,
                    "filename": it["filename"],
                    "rel_path": it["rel_path"],
                }
            )

        if it["fast_hash"] and it["file_size"] > 0:
            fast_hash_groups.setdefault((it["fast_hash"], it["file_size"]), []).append(it)

    # Check unindexed files on online storages
    unindexed_count = 0
    unindexed_samples: list[dict[str, Any]] = []
    for st in storages:
        if st["status"] != "online":
            continue
        root = Path(st["root_abs_path"])
        if not root.is_dir():
            continue
        if path_or_ancestor_has_personal_vault_marker(root):
            continue
        excludes = list(settings.global_exclude_patterns)
        excluded_prefixes: set[str] = set()
        if excluded_paths_provider is not None:
            try:
                excluded_prefixes = set(excluded_paths_provider(st) or ())
            except Exception:
                # Fail-closed: never expose unindexed personal vault paths if exclusion lookup fails
                continue
        known = known_rels_by_storage[st["id"]]
        for dirpath, dirnames, filenames in os.walk(root):
            rel_dir = os.path.relpath(dirpath, root)
            if rel_dir == ".":
                rel_dir = ""
            kept_dirs: list[str] = []
            for d in dirnames:
                sub_rel = f"{rel_dir}/{d}".lstrip("/")
                if matches_exclude(d, sub_rel, excludes):
                    continue
                if is_path_under_excluded_prefixes(sub_rel, excluded_prefixes):
                    continue
                if dir_has_personal_vault_marker(Path(dirpath) / d):
                    continue
                kept_dirs.append(d)
            dirnames[:] = kept_dirs
            for fn in filenames:
                rel_path = f"{rel_dir}/{fn}".lstrip("/")
                if matches_exclude(fn, rel_path, excludes):
                    continue
                ext = Path(fn).suffix.lower()
                if not classify_media_type(ext):
                    continue
                if rel_path not in known:
                    unindexed_count += 1
                    if len(unindexed_samples) < max_samples:
                        unindexed_samples.append(
                            {
                                "storage_id": st["id"],
                                "storage_name": st["name"],
                                "rel_path": rel_path,
                                "filename": fn,
                            }
                        )

    # 2nd-pass exact SHA-256 verification on duplicate candidates
    duplicate_groups: list[dict[str, Any]] = []
    duplicate_extra_bytes = 0
    sha_updates: list[tuple[str, str, int, int, int, int]] = []
    now = utcnow_iso()

    for (fh, fsize), group in fast_hash_groups.items():
        if len(group) < 2:
            continue
        if verify_duplicates_sha256:
            by_sha: dict[str, list[dict[str, Any]]] = {}
            for it in group:
                sha = it.get("full_sha256")
                if not sha:
                    st = storage_map[it["storage_id"]]
                    if st["status"] == "online":
                        p = Path(st["root_abs_path"]) / it["rel_path"]
                        if p.exists():
                            try:
                                open_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
                                fd = os.open(str(p), open_flags)
                                try:
                                    st_before = os.fstat(fd)
                                    if (
                                        st_before.st_size == it["file_size"]
                                        and st_before.st_mtime_ns == it["mtime_ns"]
                                    ):
                                        computed, st_after = compute_full_sha256_fd(fd)
                                        if (
                                            computed is not None
                                            and st_after.st_size == it["file_size"]
                                            and st_after.st_mtime_ns == it["mtime_ns"]
                                        ):
                                            sha = computed
                                            sha_updates.append(
                                                (
                                                    sha,
                                                    now,
                                                    it["id"],
                                                    it["storage_id"],
                                                    it["file_size"],
                                                    it["mtime_ns"],
                                                )
                                            )
                                        else:
                                            sha = f"fast:{fh}"
                                    else:
                                        sha = f"fast:{fh}"
                                finally:
                                    os.close(fd)
                            except OSError:
                                sha = f"fast:{fh}"
                        else:
                            sha = f"fast:{fh}"
                    else:
                        sha = f"fast:{fh}"
                by_sha.setdefault(sha, []).append(it)
            confirmed = [g for g in by_sha.values() if len(g) >= 2]
        else:
            confirmed = [group]

        for cg in confirmed:
            duplicate_extra_bytes += fsize * (len(cg) - 1)
            if len(duplicate_groups) < max_samples:
                duplicate_groups.append(
                    {
                        "fast_hash": fh,
                        "file_size": fsize,
                        "count": len(cg),
                        "items": [
                            {
                                "id": x["id"],
                                "storage_id": x["storage_id"],
                                "storage_name": storage_map[x["storage_id"]]["name"],
                                "rel_path": x["rel_path"],
                                "filename": x["filename"],
                            }
                            for x in cg
                        ],
                    }
                )

    if sha_updates:
        with db.write() as conn:
            for sha, ts, mid, sid, expected_size, expected_mtime in sha_updates:
                cur = conn.execute(
                    """
                    UPDATE media_items
                    SET full_sha256 = ?, updated_at = ?
                    WHERE id = ? AND file_size = ? AND mtime_ns = ? AND is_missing = 0
                    """,
                    (sha, ts, mid, expected_size, expected_mtime),
                )
                if cur.rowcount > 0:
                    record_presence_event(
                        conn,
                        media_id=mid,
                        storage_id=sid,
                        event_type="sha_confirmed",
                        file_size=expected_size,
                        full_sha256=sha,
                    )

    return {
        "summary": {
            "total_indexed": len(items) - len(orphans),
            "missing_orphans": len(orphans),
            "failed_items": len(failed),
            "incomplete_items": len(incomplete),
            "missing_thumbs": len(missing_thumbs),
            "unindexed_on_disk": unindexed_count,
            "duplicate_groups": len(duplicate_groups),
            "duplicate_extra_bytes": duplicate_extra_bytes,
        },
        "orphans": orphans[:max_samples],
        "failed": failed[:max_samples],
        "incomplete": incomplete[:max_samples],
        "missing_thumbs": missing_thumbs[:max_samples],
        "unindexed_samples": unindexed_samples,
        "duplicates": duplicate_groups,
    }
