#!/usr/bin/env python3
"""Process queued account evaluations and send sampled preview posts for manual reviews."""

from __future__ import annotations

import argparse
import json
import os
from datetime import UTC, datetime

from feedcrawler.config import RUNNER_ROOT, runner_data_dir
from feedcrawler.runtime import (
    DEFAULT_LOCK_PATH,
    acquire_lock,
    load_env_file,
    pid_is_alive,
    release_lock,
)

__all__ = [
    "DEFAULT_LOCK_PATH",
    "acquire_lock",
    "load_env_file",
    "main",
    "pid_is_alive",
    "release_lock",
]


def main():
    load_env_file(RUNNER_ROOT / ".env")
    default_mode = os.environ.get("ACCOUNT_POOLS_POLL_MODE", "instant").strip().lower()
    if default_mode not in {"instant", "morning"}:
        default_mode = "instant"
    parser = argparse.ArgumentParser()
    parser.add_argument("--max-jobs", type=int, default=3)
    parser.add_argument(
        "--mode",
        choices=("instant", "morning"),
        default=default_mode,
        help=(
            "instant: 30s poller for manual /find_new and rec_auto_approve only; "
            "morning: full intake, scheduled /discovery, and lifecycle checks."
        ),
    )
    parser.add_argument("--maintenance", action="store_true")
    parser.add_argument("--no-maintenance", action="store_true")
    parser.add_argument(
        "--sync-weak-accounts",
        action="store_true",
        help="Purge archived channel videos and sync weak monitored accounts for Telegram review.",
    )
    parser.add_argument(
        "--cleanup-archived-videos",
        action="store_true",
        help="Only purge local warehouse videos for archived weak accounts without re-syncing.",
    )
    parser.add_argument(
        "--force-notify",
        action="store_true",
        help="Bypass the 20h auto-notify cooldown when running --sync-weak-accounts.",
    )
    args = parser.parse_args()
    lock = DEFAULT_LOCK_PATH
    if not acquire_lock(lock):
        return 0
    try:
        from feedcrawler.account_pools import api_request, run_cycle, run_pool_maintenance

        if args.cleanup_archived_videos:
            from feedcrawler.weak_accounts import reconcile_archived_weak_account_videos

            cleanup_res = run_pool_maintenance(
                reconcile_archived_weak_account_videos,
                api_request,
                data_dir=runner_data_dir(),
            )
            print(json.dumps(cleanup_res, ensure_ascii=False, indent=2))
            return 0

        if args.sync_weak_accounts:
            from feedcrawler.weak_accounts import sync_weak_accounts_for_review

            weak_result = run_pool_maintenance(
                sync_weak_accounts_for_review,
                api_request,
                data_dir=runner_data_dir(),
                notify=True,
                force_notify=bool(args.force_notify),
            )
            print(json.dumps(weak_result, ensure_ascii=False, indent=2))
            return 0

        folder = runner_data_dir() / "_catalog"
        folder.mkdir(parents=True, exist_ok=True)
        marker = folder / "maintenance-last-run.txt"
        if args.mode == "instant":
            maintenance = bool(args.maintenance)
            job_policy_id = "rec_auto_approve"
            include_scheduled_discovery = False
            effective_max_jobs = max(0, min(args.max_jobs, 10))
            taste_check_interval_seconds = int(
                os.environ.get("TASTE_PROFILE_CHECK_INTERVAL_SECONDS", "900") or "900"
            )
        else:
            maintenance = args.maintenance or (
                not args.no_maintenance
                and (
                    not marker.exists()
                    or datetime.now().timestamp() - marker.stat().st_mtime >= 3600
                )
            )
            job_policy_id = None
            include_scheduled_discovery = True
            effective_max_jobs = max(0, min(args.max_jobs, 50))
            taste_check_interval_seconds = 0
        result = run_cycle(
            max_jobs=effective_max_jobs,
            maintenance=maintenance,
            job_policy_id=job_policy_id,
            include_scheduled_discovery=include_scheduled_discovery,
            taste_check_interval_seconds=taste_check_interval_seconds,
        )
        stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
        if maintenance:
            marker.write_text(stamp)
        if (
            result["jobs"]
            or result["checks"]
            or result.get("discovery")
            or result.get("warehouse_promotion")
            or result.get("taste_profile")
            or result.get("recommendations")
            or result.get("weak_accounts")
            or result.get("archived_video_cleanup")
        ):
            (folder / f"cycle-{stamp}.json").write_text(json.dumps(result, indent=2) + "\n")
            print(json.dumps(result))
        return 0
    finally:
        release_lock(lock)


if __name__ == "__main__":
    raise SystemExit(main())
