"""Local bundle cleanup for operator-archived channels."""

from __future__ import annotations

import re
import shutil
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from feedcrawler.taste_profile import normalize_account_url
from feedcrawler.urls import classify_social_url, normalize_social_url
from feedcrawler.warehouse import (
    _load_manifest,
    connect_db,
    resolve_relpath,
    warehouse_db_path,
    warehouse_root,
)

_PROFILE_PATHS = {
    "youtube": r"/(?:channel/[^/]+|@[^/]+|user/[^/]+|c/[^/]+)",
    "tiktok": r"/@[^/]+",
    "douyin": r"/user/[^/]+",
    "bilibili": r"/[0-9]+",
}


def _directory_size_bytes(path: Path) -> int:
    total = 0
    if not path.exists():
        return 0
    for child in path.rglob("*"):
        try:
            if child.is_file() and not child.is_symlink():
                total += child.stat().st_size
        except OSError:
            continue
    return total


def purge_archived_channel(
    *,
    platform: str,
    profile_url: str,
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Delete all local warehouse videos and DB rows belonging to one archived channel.

    Preserves channel metadata/assessments outside warehouse video bundles (such as
    ``_catalog/jobs/*.json`` and cloud D1 ``Accounts`` / ``Account_Assessments``).
    """

    root = warehouse_root(warehouse_dir=warehouse_dir, data_dir=data_dir)
    db_path = warehouse_db_path(root)
    if not db_path.is_file():
        return {
            "ok": False,
            "error": "warehouse_db_missing",
            "skipped": "warehouse_db_missing",
            "deleted_videos": 0,
            "freed_bytes": 0,
            "video_keys": [],
        }

    target_plat = str(platform or "").strip().lower()
    target_norm_url = normalize_account_url(profile_url)
    # Validate the original path before normalization can strip a post suffix.
    if (
        not target_norm_url
        or classify_social_url(target_norm_url) != target_plat
        or target_plat not in _PROFILE_PATHS
        or not re.fullmatch(
            _PROFILE_PATHS[target_plat], urlsplit(normalize_social_url(profile_url)).path
        )
    ):
        return {
            "ok": False,
            "error": "invalid_channel_identity",
            "deleted_videos": 0,
            "freed_bytes": 0,
            "video_keys": [],
        }

    videos_root = (root / "videos").resolve()
    matched_keys: list[str] = []
    bundle_dirs: list[Path] = []
    freed_bytes = 0

    removed_dirs = 0
    with connect_db(root) as conn:
        if not dry_run:
            conn.execute("BEGIN IMMEDIATE")
        rows = conn.execute(
            "SELECT video_key, platform, post_id, profile_url, bundle_relpath "
            "FROM videos WHERE LOWER(platform) = ?",
            (target_plat,),
        ).fetchall()
        for row in rows:
            row_norm_url = normalize_account_url(row["profile_url"])
            if row_norm_url != target_norm_url:
                continue
            rel = str(row["bundle_relpath"] or "").strip()
            expected = Path("videos") / target_plat / str(row["post_id"])
            if not rel or Path(rel) != expected or len(expected.parts) != 3:
                raise ValueError("unsafe_bundle_identity")
            resolved_bundle = resolve_relpath(root, rel).resolve()
            if (
                resolved_bundle != root / expected
                or resolved_bundle == videos_root
                or resolved_bundle.parent == videos_root
                or not resolved_bundle.is_relative_to(videos_root)
            ):
                raise ValueError(f"unsafe_bundle_path:{rel}")
            if str(row["video_key"]) != f"{target_plat}:{row['post_id']}":
                raise ValueError("inconsistent_video_identity")
            if resolved_bundle.exists():
                manifest_path = resolved_bundle / "manifest.json"
                if not manifest_path.is_file() or manifest_path.is_symlink():
                    raise ValueError("missing_bundle_identity")
                manifest = _load_manifest(resolved_bundle)
                if (
                    manifest.get("video_key") != row["video_key"]
                    or normalize_account_url(manifest.get("profile_url")) != target_norm_url
                ):
                    raise ValueError("inconsistent_bundle_owner")
            matched_keys.append(str(row["video_key"]))
            bundle_dirs.append(resolved_bundle)

        for bdir in bundle_dirs:
            freed_bytes += _directory_size_bytes(bdir)

        if matched_keys and not dry_run:
            # The rows are the durable retry list until every directory is gone.
            # A filesystem failure rolls back the DB transaction. Missing directories
            # on retry are already complete.
            for bdir in bundle_dirs:
                try:
                    shutil.rmtree(bdir)
                except FileNotFoundError:
                    if bdir.exists():
                        raise
                else:
                    removed_dirs += 1
            chunk_size = 200
            for idx in range(0, len(matched_keys), chunk_size):
                chunk = matched_keys[idx : idx + chunk_size]
                placeholders = ",".join("?" for _ in chunk)
                for table in (
                    "video_metrics_snapshots",
                    "video_assessments",
                    "transcripts",
                    "telegram_replicas",
                    "assets",
                    "videos",
                ):
                    conn.execute(
                        f"DELETE FROM {table} WHERE video_key IN ({placeholders})",
                        chunk,
                    )

    return {
        "ok": True,
        "dry_run": bool(dry_run),
        "deleted_videos": len(matched_keys),
        "removed_bundle_dirs": removed_dirs,
        "freed_bytes": freed_bytes,
        "video_keys": matched_keys,
    }
