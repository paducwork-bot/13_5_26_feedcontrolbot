#!/usr/bin/env python3
"""Process queued account evaluations and send sampled preview posts for manual reviews."""

from __future__ import annotations

import argparse
import json
import os
import time
from datetime import UTC, datetime
from pathlib import Path

from feedcrawler.config import RUNNER_ROOT, runner_data_dir

DEFAULT_LOCK_PATH = (
    Path.home() / "Library/Application Support/FeedControlBot/logs/feedcrawler-runner.lock"
)


def load_env_file(path: Path) -> None:
    if not path.exists():
        return
    for raw in path.read_text(encoding="utf-8").splitlines():
        if "=" in raw and not raw.lstrip().startswith("#"):
            key, value = raw.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip().strip("\"'"))


def pid_is_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def acquire_lock(lock_dir: Path, stale_without_pid_seconds: int = 60) -> bool:
    lock_dir.parent.mkdir(parents=True, exist_ok=True)
    pid_file = lock_dir / "pid"
    try:
        lock_dir.mkdir()
        pid_file.write_text(f"{os.getpid()}\n", encoding="utf-8")
        return True
    except FileExistsError:
        pass

    stale = False
    if pid_file.exists():
        try:
            holder_pid = int(pid_file.read_text(encoding="utf-8").strip())
        except (OSError, ValueError):
            holder_pid = 0
        if not pid_is_alive(holder_pid):
            stale = True
    else:
        try:
            age = time.time() - lock_dir.stat().st_mtime
            if age >= stale_without_pid_seconds:
                stale = True
        except OSError:
            stale = False

    if not stale:
        return False

    try:
        pid_file.unlink(missing_ok=True)
        lock_dir.rmdir()
    except OSError:
        return False

    try:
        lock_dir.mkdir()
        pid_file.write_text(f"{os.getpid()}\n", encoding="utf-8")
        return True
    except FileExistsError:
        return False


def release_lock(lock_dir: Path) -> None:
    try:
        (lock_dir / "pid").unlink(missing_ok=True)
    except OSError:
        pass
    try:
        lock_dir.rmdir()
    except OSError:
        pass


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
    args = parser.parse_args()
    lock = DEFAULT_LOCK_PATH
    if not acquire_lock(lock):
        return 0
    try:
        from feedcrawler.account_pools import run_cycle

        folder = runner_data_dir() / "_catalog"
        folder.mkdir(parents=True, exist_ok=True)
        marker = folder / "maintenance-last-run.txt"
        if args.mode == "instant":
            maintenance = bool(args.maintenance)
            job_policy_id = "rec_auto_approve"
            include_scheduled_discovery = False
            effective_max_jobs = max(0, min(args.max_jobs, 10))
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
        result = run_cycle(
            max_jobs=effective_max_jobs,
            maintenance=maintenance,
            job_policy_id=job_policy_id,
            include_scheduled_discovery=include_scheduled_discovery,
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
        ):
            (folder / f"cycle-{stamp}.json").write_text(json.dumps(result, indent=2) + "\n")
            print(json.dumps(result))
        return 0
    finally:
        release_lock(lock)


if __name__ == "__main__":
    raise SystemExit(main())
