"""Scheduled post engagement metrics refresh (24h & 7d milestones) for Video Warehouse.

Refreshes views/likes/saves/comments/shares into local ``manifest.json`` and
``warehouse.sqlite3`` (append-only ``metrics_snapshots``) and recomputes
``engagement_score`` / ``selection_score`` with zero LLM tokens and without
editing Telegram captions.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from feedcrawler.config import runner_chrome_profile_dir, runner_data_dir
from feedcrawler.intelligence.engagement import score_warehouse_engagement
from feedcrawler.platform_guard import (
    DEFAULT_PLATFORM_DEBUG_PORTS,
    is_platform_in_cooldown,
    is_risk_error,
    is_waf_error,
    notify_platform_cooldown,
    record_platform_risk_failure,
    record_platform_success,
    request_delay_seconds,
    risk_failure_threshold,
)
from feedcrawler.platforms.direct_api import ORIGINS, DirectClient, safe_error
from feedcrawler.warehouse import (
    _apply_metadata_metrics,
    _load_manifest,
    _sync_manifest_to_db,
    _write_json_atomic,
    connect_db,
    init_warehouse,
    resolve_relpath,
    utc_now_iso,
)
from feedcrawler.warehouse_publisher import _fetch_youtube_metrics_ytdlp

MILESTONE_24H = "metrics_refresh_24h"
MILESTONE_7D = "metrics_refresh_7d"

DEFAULT_24H_MIN_AGE_HOURS = 20.0
DEFAULT_7D_MIN_AGE_HOURS = 168.0
DEFAULT_MAX_AGE_HOURS = 720.0  # 30 days
DEFAULT_MAX_PER_PLATFORM = 25


def _env_int(name: str, default: int, *, minimum: int = 1) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return max(minimum, int(raw))
    except ValueError:
        return default


def _parse_ts(value: str | None) -> datetime | None:
    raw = str(value or "").strip()
    if not raw:
        return None
    try:
        if len(raw) == 10 and raw[4] == "-" and raw[7] == "-":
            return datetime.fromisoformat(raw + "T00:00:00+00:00").astimezone(UTC)
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            return dt.replace(tzinfo=UTC)
        return dt.astimezone(UTC)
    except ValueError:
        return None


def _due_milestone_for_video(
    row: dict[str, Any],
    manifest: dict[str, Any],
    now: datetime,
    *,
    min_24h_hours: float = DEFAULT_24H_MIN_AGE_HOURS,
    min_7d_hours: float = DEFAULT_7D_MIN_AGE_HOURS,
    max_age_hours: float = DEFAULT_MAX_AGE_HOURS,
) -> str | None:
    anchor = _parse_ts(row.get("published_at") or manifest.get("published_at")) or _parse_ts(
        row.get("ingested_at") or manifest.get("ingested_at")
    )
    if anchor is None:
        return None
    age_hours = (now - anchor).total_seconds() / 3600.0
    if age_hours < min_24h_hours or age_hours > max_age_hours:
        return None

    snapshots = manifest.get("metrics_snapshots") or []
    sources = {str(s.get("source") or "") for s in snapshots if isinstance(s, dict)}
    last_metrics_dt = _parse_ts(row.get("metrics_updated_at") or manifest.get("metrics_updated_at"))
    last_metrics_age_hours = (
        (last_metrics_dt - anchor).total_seconds() / 3600.0 if last_metrics_dt is not None else -1.0
    )

    if age_hours >= min_7d_hours:
        if MILESTONE_7D not in sources and last_metrics_age_hours < min_7d_hours:
            return MILESTONE_7D
        return None

    if MILESTONE_24H not in sources and last_metrics_age_hours < min_24h_hours:
        return MILESTONE_24H
    return None


def select_due_metrics_refresh_targets(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    *,
    now: datetime | None = None,
    max_per_platform: int | None = None,
    platforms: set[str] | None = None,
) -> list[dict[str, Any]]:
    """Select bounded warehouse videos due for a 24h or 7d engagement metrics refresh."""
    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_dir)
    current = (now or datetime.now(UTC)).astimezone(UTC)
    cap = (
        max(1, int(max_per_platform))
        if max_per_platform is not None
        else _env_int("METRICS_REFRESH_MAX_PER_PLATFORM", DEFAULT_MAX_PER_PLATFORM, minimum=1)
    )
    allowed = (
        {p.lower() for p in platforms} if platforms else {"tiktok", "douyin", "youtube", "bilibili"}
    )

    cutoff_dt = current - timedelta(hours=DEFAULT_MAX_AGE_HOURS + 24.0)
    cutoff_iso = cutoff_dt.replace(microsecond=0).isoformat().replace("+00:00", "Z")

    with connect_db(root) as conn:
        rows = conn.execute(
            """
            SELECT video_key, platform, post_id, post_url, profile_url,
                   bundle_relpath, published_at, metrics_updated_at, ingested_at
            FROM videos
            WHERE source_status != 'corrupt_media'
              AND (
                COALESCE(published_at, ingested_at) IS NULL
                OR COALESCE(published_at, ingested_at) >= ?
              )
            ORDER BY COALESCE(published_at, ingested_at) DESC
            """,
            (cutoff_iso,),
        ).fetchall()
        snapshot_sources_by_key: dict[str, set[str]] = {}
        candidate_keys = [str(r["video_key"]) for r in rows]
        if candidate_keys:
            for idx in range(0, len(candidate_keys), 400):
                chunk = candidate_keys[idx : idx + 400]
                placeholders = ",".join("?" for _ in chunk)
                for srow in conn.execute(
                    f"SELECT video_key, source FROM video_metrics_snapshots "
                    f"WHERE video_key IN ({placeholders})",
                    chunk,
                ).fetchall():
                    snapshot_sources_by_key.setdefault(str(srow["video_key"]), set()).add(
                        str(srow["source"] or "")
                    )

    grouped: dict[str, list[dict[str, Any]]] = {}
    for raw in rows:
        row = dict(raw)
        plat = str(row.get("platform") or "").strip().lower()
        if plat not in allowed or not row.get("post_id") or not row.get("bundle_relpath"):
            continue
        vkey = str(row.get("video_key") or "")
        # Fast-path: check age & DB snapshots before reading manifest.json from disk.
        anchor = _parse_ts(row.get("published_at")) or _parse_ts(row.get("ingested_at"))
        if anchor is not None:
            age_hours = (current - anchor).total_seconds() / 3600.0
            if age_hours < DEFAULT_24H_MIN_AGE_HOURS or age_hours > DEFAULT_MAX_AGE_HOURS:
                continue
            db_sources = snapshot_sources_by_key.get(vkey, set())
            if age_hours >= DEFAULT_7D_MIN_AGE_HOURS and MILESTONE_7D in db_sources:
                continue
            if age_hours < DEFAULT_7D_MIN_AGE_HOURS and MILESTONE_24H in db_sources:
                continue
        bundle_dir = resolve_relpath(root, row["bundle_relpath"])
        manifest = _load_manifest(bundle_dir)
        if not manifest:
            continue
        milestone = _due_milestone_for_video(row, manifest, current)
        if not milestone:
            continue
        grouped.setdefault(plat, []).append(
            {
                **row,
                "platform": plat,
                "milestone": milestone,
            }
        )

    selected: list[dict[str, Any]] = []
    explicit_7d_cap = os.environ.get("METRICS_REFRESH_MAX_7D_PER_PLATFORM", "").strip()
    for items in grouped.values():
        due_24h = [item for item in items if item["milestone"] == MILESTONE_24H]
        due_7d = [item for item in items if item["milestone"] == MILESTONE_7D]
        if cap <= 1:
            selected.extend((due_24h + due_7d)[:cap])
            continue
        if explicit_7d_cap:
            try:
                target_7d = max(0, min(cap, int(explicit_7d_cap)))
            except ValueError:
                target_7d = max(1, round(cap * 0.4))
        else:
            target_7d = max(1, round(cap * 0.4))
        target_24h = max(0, cap - target_7d)
        take_24h = due_24h[:target_24h]
        take_7d = due_7d[:target_7d]
        remaining = cap - len(take_24h) - len(take_7d)
        if remaining > 0:
            extra_24h = due_24h[len(take_24h) : len(take_24h) + remaining]
            take_24h.extend(extra_24h)
            remaining -= len(extra_24h)
        if remaining > 0:
            extra_7d = due_7d[len(take_7d) : len(take_7d) + remaining]
            take_7d.extend(extra_7d)
        selected.extend(take_24h)
        selected.extend(take_7d)
    return selected


def _save_refreshed_metrics(
    root: Path,
    item: dict[str, Any],
    meta_info: dict[str, Any],
    milestone: str,
    *,
    now_iso: str | None = None,
) -> bool:
    bundle_dir = resolve_relpath(root, item["bundle_relpath"])
    manifest = _load_manifest(bundle_dir)
    if not manifest:
        return False
    stamp = now_iso or utc_now_iso()
    changed = _apply_metadata_metrics(manifest, meta_info, stamp, source=milestone)
    if not changed:
        return False
    manifest["updated_at"] = stamp
    with connect_db(root) as conn:
        _sync_manifest_to_db(conn, root, manifest)
    _write_json_atomic(bundle_dir / "manifest.json", manifest)
    return True


def _content_to_meta(content: Any, *, observed_at_iso: str | None = None) -> dict[str, Any]:
    stats = content.stats
    created_at = getattr(content, "created_at", None)
    published_at = None
    if created_at is not None:
        if hasattr(created_at, "isoformat"):
            published_at = created_at.isoformat().replace("+00:00", "Z")
        else:
            published_at = str(created_at)
    return {
        "views": getattr(stats, "play_count", None),
        "likes": getattr(stats, "digg_count", None),
        "saves": getattr(stats, "collect_count", None),
        "comments": getattr(stats, "comment_count", None),
        "shares": getattr(stats, "share_count", None),
        "published_at": published_at,
        "metrics_updated_at": observed_at_iso or utc_now_iso(),
    }


async def _refresh_direct_api_platform(
    root: Path,
    data_path: Path,
    platform: str,
    items: list[dict[str, Any]],
    *,
    observed_at_iso: str | None = None,
    client_factory=DirectClient,
) -> dict[str, Any]:
    updated = 0
    skipped_cooldown = 0
    failed: list[dict[str, str]] = []
    by_milestone = {MILESTONE_24H: 0, MILESTONE_7D: 0}

    if not items:
        return {
            "updated": 0,
            "skipped_cooldown": 0,
            "failed": [],
            "by_milestone": by_milestone,
        }

    if is_platform_in_cooldown(platform, data_dir=data_path):
        return {
            "updated": 0,
            "skipped_cooldown": len(items),
            "failed": [],
            "by_milestone": by_milestone,
        }

    args = SimpleNamespace(
        output_dir=str(data_path),
        profile_dir=str(runner_chrome_profile_dir()),
        debug_port=DEFAULT_PLATFORM_DEBUG_PORTS.get(platform, 9227),
        timeout_seconds=60,
        dry_run=True,
    )
    client = client_factory(platform, ORIGINS[platform], args)
    threshold = risk_failure_threshold()
    consecutive_risk = 0
    tripped = False
    tripped_reason = ""

    try:
        try:
            await client.open()
        except Exception as exc:
            reason = safe_error(exc)
            failed.append({"video_key": items[0]["video_key"], "error": reason})
            if is_waf_error(reason) or is_risk_error(reason):
                guard = record_platform_risk_failure(
                    platform, reason, data_dir=data_path, threshold=1
                )
                if guard.get("newly_tripped"):
                    notify_platform_cooldown(
                        platform,
                        reason,
                        guard.get("cooldown_until"),
                        data_dir=data_path,
                        context="morning metrics refresh",
                    )
                skipped_cooldown = max(0, len(items) - 1)
            return {
                "updated": 0,
                "skipped_cooldown": skipped_cooldown,
                "failed": failed,
                "by_milestone": by_milestone,
            }

        for item in items:
            if tripped:
                skipped_cooldown += 1
                continue
            try:
                content = await client.content(str(item["post_id"]))
                meta = _content_to_meta(content, observed_at_iso=observed_at_iso)
                if _save_refreshed_metrics(
                    root, item, meta, item["milestone"], now_iso=observed_at_iso
                ):
                    updated += 1
                    by_milestone[item["milestone"]] = by_milestone.get(item["milestone"], 0) + 1
                consecutive_risk = 0
            except Exception as exc:
                reason = safe_error(exc)
                failed.append({"video_key": item["video_key"], "error": reason})
                if is_waf_error(reason):
                    tripped = True
                    tripped_reason = reason
                elif is_risk_error(reason):
                    consecutive_risk += 1
                    if consecutive_risk >= threshold:
                        tripped = True
                        tripped_reason = reason
    finally:
        await client.close()

    if tripped:
        guard = record_platform_risk_failure(
            platform, tripped_reason or "risk_control", data_dir=data_path, threshold=1
        )
        if guard.get("newly_tripped"):
            notify_platform_cooldown(
                platform,
                guard["reason"],
                guard.get("cooldown_until"),
                data_dir=data_path,
                context="morning metrics refresh",
            )
    elif updated > 0:
        record_platform_success(platform, data_dir=data_path)

    return {
        "updated": updated,
        "skipped_cooldown": skipped_cooldown,
        "failed": failed,
        "by_milestone": by_milestone,
    }


def refresh_warehouse_metrics(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    *,
    now: datetime | None = None,
    max_per_platform: int | None = None,
    dry_run: bool = False,
    rescore: bool = True,
    direct_client_factory=DirectClient,
    longvideo_fetch_fn=_fetch_youtube_metrics_ytdlp,
    sleep_fn=time.sleep,
) -> dict[str, Any]:
    """Refresh 24h & 7d engagement metrics in local Warehouse without editing Telegram captions."""
    data_path = runner_data_dir(data_dir)
    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_path)
    targets = select_due_metrics_refresh_targets(
        warehouse_dir=root,
        data_dir=data_path,
        now=now,
        max_per_platform=max_per_platform,
    )
    if dry_run or not targets:
        return {
            "dry_run": dry_run,
            "selected": len(targets),
            "updated": 0,
            "skipped_cooldown": 0,
            "failed": [],
            "by_milestone": {
                MILESTONE_24H: sum(1 for t in targets if t["milestone"] == MILESTONE_24H),
                MILESTONE_7D: sum(1 for t in targets if t["milestone"] == MILESTONE_7D),
            },
            "rescore": None,
        }

    total_updated = 0
    total_skipped_cooldown = 0
    all_failed: list[dict[str, str]] = []
    milestone_counts = {MILESTONE_24H: 0, MILESTONE_7D: 0}

    observed_at_iso = (
        now.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
        if now is not None
        else None
    )

    for platform in ("tiktok", "douyin"):
        plat_items = [t for t in targets if t["platform"] == platform]
        if not plat_items:
            continue
        res = asyncio.run(
            _refresh_direct_api_platform(
                root,
                data_path,
                platform,
                plat_items,
                observed_at_iso=observed_at_iso,
                client_factory=direct_client_factory,
            )
        )
        total_updated += res["updated"]
        total_skipped_cooldown += res["skipped_cooldown"]
        all_failed.extend(res["failed"])
        for key, count in res["by_milestone"].items():
            milestone_counts[key] = milestone_counts.get(key, 0) + count

    longvideo_items = [t for t in targets if t["platform"] in {"youtube", "bilibili"}]
    for idx, item in enumerate(longvideo_items):
        if idx > 0:
            delay = request_delay_seconds(item["platform"])
            if delay > 0:
                sleep_fn(delay)
        plat = item["platform"]
        fallback_url = (
            f"https://www.youtube.com/watch?v={item['post_id']}"
            if plat == "youtube"
            else f"https://www.bilibili.com/video/{item['post_id']}"
        )
        url = str(item.get("post_url") or fallback_url)
        try:
            meta = longvideo_fetch_fn(url)
            if _save_refreshed_metrics(
                root, item, meta, item["milestone"], now_iso=observed_at_iso
            ):
                total_updated += 1
                milestone_counts[item["milestone"]] = milestone_counts.get(item["milestone"], 0) + 1
        except Exception as exc:
            all_failed.append({"video_key": item["video_key"], "error": safe_error(exc)})

    rescore_summary = None
    if rescore and total_updated > 0:
        rescore_summary = score_warehouse_engagement(warehouse_dir=root, data_dir=data_path)

    return {
        "dry_run": False,
        "selected": len(targets),
        "updated": total_updated,
        "skipped_cooldown": total_skipped_cooldown,
        "failed": all_failed,
        "by_milestone": milestone_counts,
        "rescore": rescore_summary,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Refresh 24h & 7d post engagement metrics in the local Video Warehouse."
    )
    parser.add_argument("--warehouse-dir", default=None)
    parser.add_argument("--data-dir", default=None)
    parser.add_argument("--max-per-platform", type=int, default=None)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--no-rescore", action="store_true")
    args = parser.parse_args()
    out = refresh_warehouse_metrics(
        warehouse_dir=args.warehouse_dir,
        data_dir=args.data_dir,
        max_per_platform=args.max_per_platform,
        dry_run=args.dry_run,
        rescore=not args.no_rescore,
    )
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
