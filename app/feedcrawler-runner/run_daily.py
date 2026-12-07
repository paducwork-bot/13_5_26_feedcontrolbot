#!/usr/bin/env python3

from __future__ import annotations

import json
import logging
import os
import sys
from contextlib import nullcontext
from datetime import UTC, datetime
from pathlib import Path

from feedcrawler import account_pools, delivery, manage_crawl, metrics_refresh, sync_cloud
from feedcrawler.config import RUNNER_ROOT, runner_data_dir
from feedcrawler.platform_guard import shared_chrome_session
from feedcrawler.runtime import load_env_file, runner_lock, safe_error_summary

PROJECT_DIR = RUNNER_ROOT

if "unittest" not in sys.modules:
    load_env_file(PROJECT_DIR / ".env")

DATA_DIR = runner_data_dir(os.environ.get("DATA_DIR"))
LOG_PATH = Path(
    os.environ.get(
        "FEEDCONTROLBOT_LOG_PATH",
        str(PROJECT_DIR / "logs" / "feedcrawler-runner.log"),
    )
)


def configure_file_logging() -> logging.Logger:
    log_path = LOG_PATH
    root_logger = logging.getLogger()
    existing = [
        handler
        for handler in root_logger.handlers
        if isinstance(handler, logging.FileHandler) and handler.baseFilename == str(log_path)
    ]
    if not existing:
        try:
            log_path.parent.mkdir(parents=True, exist_ok=True)
            handler = logging.FileHandler(log_path, encoding="utf-8")
        except OSError:
            log_path = PROJECT_DIR / "logs" / "feedcrawler-runner.log"
            log_path.parent.mkdir(parents=True, exist_ok=True)
            handler = logging.FileHandler(log_path, encoding="utf-8")
        handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
        root_logger.addHandler(handler)
    root_logger.setLevel(logging.INFO)
    return logging.getLogger("feedcrawler.daily")


def fetch_and_write_cloud_snapshot(run_id: str, run_dir: Path, logger: logging.Logger) -> dict:
    snapshot = sync_cloud.fetch_cloud_snapshot(run_id=run_id)
    path = sync_cloud.write_cloud_snapshot(snapshot, run_dir)
    logger.info("Wrote cloud sync manifest: %s", path)
    return snapshot


def build_and_write_crawl_plan(snapshot: dict, run_dir: Path, logger: logging.Logger) -> dict:
    plan = manage_crawl.build_crawl_plan(snapshot, data_dir=DATA_DIR, apply_cadence=True)
    path = manage_crawl.write_crawl_plan(plan, run_dir)
    cadence = plan.get("cadence") or {}
    logger.info(
        "Wrote crawl plan manifest: %s (due=%s deferred=%s cadence=%sd)",
        path,
        cadence.get("due_count"),
        cadence.get("deferred_count"),
        cadence.get("cadence_days"),
    )
    return plan


def execute_and_write_crawl_results(
    plan: dict,
    history_ids: list[str],
    run_dir: Path,
    logger: logging.Logger,
) -> dict:
    results = manage_crawl.execute_crawl_plan(
        plan,
        set(history_ids),
        run_dir,
        data_dir=DATA_DIR,
    )
    path = manage_crawl.write_crawl_results(results, run_dir)
    logger.info("Wrote crawl results manifest: %s", path)
    return results


def deliver_and_write_results(
    crawl_results: dict,
    run_dir: Path,
    logger: logging.Logger,
) -> dict:
    result = delivery.deliver_crawl_results(crawl_results, logger=logger)
    path = delivery.write_delivery_results(result, run_dir)
    logger.info("Wrote delivery results manifest: %s", path)
    return result


def sync_and_cleanup(delivery_result: dict, logger: logging.Logger) -> dict:
    result = delivery.sync_and_cleanup_delivery(delivery_result, DATA_DIR)
    logger.info(
        "Synced %s sent item(s), %s failed item(s), and deleted %s media files",
        result["sent_count"],
        result["failed_count"],
        result["deleted_media_files"],
    )
    return result


def _env_bool(name: str, default: bool = True) -> bool:
    raw = os.environ.get(name, "").strip().lower()
    if not raw:
        return default
    return raw not in {"0", "false", "no", "off"}


def _env_int(name: str, default: int, *, minimum: int = 0, maximum: int = 100) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return max(minimum, min(maximum, int(raw)))
    except ValueError:
        return default


def report_healthy_crawl_checks(
    crawl_results: dict,
    run_id: str,
    logger: logging.Logger,
) -> dict:
    try:
        summary = sync_cloud.report_crawl_accessibility_checks(crawl_results, run_id=run_id)
        logger.info(
            "Reported %s accessible daily crawl check(s) (%s failed, %s skipped)",
            summary["reported"],
            summary["failed"],
            summary["skipped"],
        )
        return summary
    except Exception as error:
        logger.warning(
            "Failed reporting daily crawl accessibility checks (%s)", safe_error_summary(error)
        )
        return {"reported": 0, "failed": 0, "skipped": 0}


def drain_urgent_find_new(logger: logging.Logger) -> dict | None:
    """Process any waiting manual /find_new or rec_auto_approve before heavy morning intake."""
    if not _env_bool("DAILY_RUN_ACCOUNT_POOLS", True):
        return None
    try:
        result = account_pools.run_cycle(
            max_jobs=3,
            maintenance=False,
            job_policy_id="rec_auto_approve",
            include_scheduled_discovery=False,
            max_recommendation_requests=2,
        )
        if result.get("jobs") or result.get("recommendations"):
            logger.info(
                "Drained urgent /find_new queue: %s rec_auto_approve job(s), %s request(s)",
                len(result.get("jobs") or []),
                len(result.get("recommendations") or []),
            )
        return result
    except Exception as error:
        logger.warning("Urgent /find_new drain failed (%s)", safe_error_summary(error))
        return {"error": safe_error_summary(error)}


def run_morning_account_pools(logger: logging.Logger) -> dict | None:
    if not _env_bool("DAILY_RUN_ACCOUNT_POOLS", True):
        return None
    max_jobs = _env_int("MORNING_INTAKE_MAX_JOBS", 20, minimum=0, maximum=50)
    try:
        result = account_pools.run_cycle(
            max_jobs=max_jobs,
            maintenance=True,
            job_policy_id=None,
            include_scheduled_discovery=True,
            respect_cooldown_for_intake=True,
        )
        folder = DATA_DIR / "_catalog"
        folder.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
        (folder / "maintenance-last-run.txt").write_text(stamp, encoding="utf-8")
        if (
            result.get("jobs")
            or result.get("checks")
            or result.get("discovery")
            or result.get("warehouse_promotion")
            or result.get("taste_profile")
            or result.get("recommendations")
        ):
            (folder / f"cycle-{stamp}.json").write_text(
                json.dumps(result, indent=2) + "\n", encoding="utf-8"
            )
        logger.info(
            "Morning account pools completed: %s intake job(s), %s check(s), %s recommendation(s)",
            len(result.get("jobs") or []),
            len(result.get("checks") or []),
            len(result.get("recommendations") or []),
        )
        return result
    except Exception as error:
        logger.warning("Morning account pools stage failed (%s)", safe_error_summary(error))
        return {"error": safe_error_summary(error)}


def run_morning_metrics_refresh(logger: logging.Logger) -> dict | None:
    if not _env_bool("DAILY_RUN_METRICS_REFRESH", True):
        return None
    try:
        summary = metrics_refresh.refresh_warehouse_metrics(
            data_dir=DATA_DIR,
            rescore=True,
        )
        logger.info(
            "Morning metrics refresh completed: selected=%s updated=%s "
            "skipped_cooldown=%s failed=%s",
            summary.get("selected", 0),
            summary.get("updated", 0),
            summary.get("skipped_cooldown", 0),
            len(summary.get("failed") or []),
        )
        return summary
    except Exception as error:
        logger.warning("Morning metrics refresh stage failed (%s)", safe_error_summary(error))
        return {"error": safe_error_summary(error)}


def run_morning_warehouse_enrich(logger: logging.Logger) -> dict | None:
    if not _env_bool("DAILY_RUN_WAREHOUSE_ENRICH", True):
        return None
    version = os.environ.get("WAREHOUSE_AUTO_ENRICH_VERSION", "auto_v3").strip() or "auto_v3"
    concurrency = _env_int("WAREHOUSE_AUTO_ENRICH_CONCURRENCY", 4, minimum=1, maximum=8)
    try:
        from feedcrawler.warehouse import enrich_warehouse_videos

        summary = enrich_warehouse_videos(
            data_dir=DATA_DIR,
            version=version,
            scope="all",
            concurrency=concurrency,
        )
        tr = summary.get("transcribe") or {}
        cl = summary.get("classify") or {}
        logger.info(
            "Morning warehouse enrich (%s) completed: transcribed=%s classified=%s failed=%s",
            version,
            tr.get("transcribed", 0),
            cl.get("classified", 0),
            len(cl.get("failed") or []),
        )
        return summary
    except Exception as error:
        logger.warning("Morning warehouse enrich stage failed (%s)", safe_error_summary(error))
        return {"error": safe_error_summary(error)}


def run_morning_lyrics_sync(logger: logging.Logger) -> dict | None:
    if not _env_bool("DAILY_RUN_LYRICS_SYNC", True):
        return None
    limit = _env_int("DAILY_LYRICS_SYNC_LIMIT", 40, minimum=1, maximum=100)
    try:
        from feedcrawler.music_lyrics import sync_warehouse_lyrics

        summary = sync_warehouse_lyrics(
            data_dir=DATA_DIR,
            scope="music",
            limit=limit,
            delay_sec=1.0,
            verbose=False,
        )
        counts = summary.get("counts") or {}
        logger.info(
            "Morning lyrics sync completed: selected=%s verified=%s instrumental=%s "
            "pending_shazam=%s unmatched=%s failed=%s",
            summary.get("selected", 0),
            counts.get("verified", 0),
            counts.get("instrumental", 0),
            counts.get("pending_shazam", 0),
            counts.get("unmatched", 0),
            counts.get("failed", 0),
        )
        return summary
    except Exception as error:
        logger.warning("Morning lyrics sync stage failed (%s)", safe_error_summary(error))
        return {"error": safe_error_summary(error)}


def run_morning_sqlite_backup(logger: logging.Logger) -> dict | None:
    if not _env_bool("DAILY_RUN_SQLITE_BACKUP", True):
        return None
    keep_last = _env_int("DAILY_SQLITE_BACKUP_KEEP", 7, minimum=1, maximum=30)
    try:
        from feedcrawler.warehouse_reconcile import backup_sqlite_databases

        summary = backup_sqlite_databases(data_dir=DATA_DIR, keep_last=keep_last)
        logger.info(
            "Morning SQLite backup completed: %s db(s), retained=%s",
            len(summary.get("databases") or []),
            summary.get("retained_snapshots", 0),
        )
        return summary
    except Exception as error:
        logger.warning("Morning SQLite backup stage failed (%s)", safe_error_summary(error))
        return {"error": safe_error_summary(error)}


def daily_crawl() -> dict:
    logger = configure_file_logging()
    with runner_lock() as acquired:
        if not acquired:
            logger.info("Another runner process holds the lock; skipping daily crawl.")
            return {"skipped": "lock_busy"}

        run_id = sync_cloud.create_run_id()
        run_dir = sync_cloud.run_dir_for(run_id, DATA_DIR)

        # Keep one canonical Chrome window open across all morning stages
        # (Daily Crawl -> Manual/Intake & Discovery & Maintenance -> 24h/7d Metrics Refresh).
        chrome_ctx = (
            shared_chrome_session("tiktok")
            if _env_bool("DAILY_SHARED_CHROME", True)
            else nullcontext()
        )
        with chrome_ctx:
            cloud_snapshot = fetch_and_write_cloud_snapshot(run_id, run_dir, logger)
            crawl_plan = build_and_write_crawl_plan(cloud_snapshot, run_dir, logger)
            crawl_results = execute_and_write_crawl_results(
                crawl_plan,
                cloud_snapshot["history_ids"],
                run_dir,
                logger,
            )
            delivery_result = deliver_and_write_results(crawl_results, run_dir, logger)
            sync_result = sync_and_cleanup(delivery_result, logger)
            health_checks = report_healthy_crawl_checks(crawl_results, run_id, logger)
            urgent_find_new = drain_urgent_find_new(logger)
            morning_pools = run_morning_account_pools(logger)
            morning_metrics = run_morning_metrics_refresh(logger)

        # Enrich newly retained/promoted videos with local ASR + auto_v3 LLM after closing Chrome
        morning_enrich = run_morning_warehouse_enrich(logger)
        # Incrementally filter vocal/instrumental music videos & sync verified lyrics (daily cap)
        morning_lyrics = run_morning_lyrics_sync(logger)
        # Take WAL-safe online backups of warehouse.sqlite3 and rub_reco.sqlite3
        morning_backup = run_morning_sqlite_backup(logger)

        try:
            sync_cloud.write_json(
                run_dir / "morning_extras.json",
                {
                    "run_id": run_id,
                    "health_checks": health_checks,
                    "urgent_find_new": urgent_find_new,
                    "account_pools": morning_pools,
                    "metrics_refresh": morning_metrics,
                    "warehouse_enrich": morning_enrich,
                    "lyrics_sync": morning_lyrics,
                    "sqlite_backup": morning_backup,
                },
            )
        except Exception as error:
            logger.warning("Failed writing morning_extras.json (%s)", safe_error_summary(error))
        return sync_result


if __name__ == "__main__":
    daily_crawl()
