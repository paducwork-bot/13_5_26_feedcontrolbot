#!/usr/bin/env python3

from __future__ import annotations

import logging
import os
from pathlib import Path

try:
    from prefect import flow, get_run_logger, task
except ModuleNotFoundError:

    def _identity_decorator(func=None, **_kwargs):
        if func is None:
            return lambda wrapped: wrapped
        return func

    flow = _identity_decorator
    task = _identity_decorator

    def get_run_logger():
        return logging.getLogger("feedcrawler.prefect_fallback")


from feedcrawler import delivery, manage_crawl, sync_cloud
from feedcrawler.config import RUNNER_ROOT, runner_data_dir


PROJECT_DIR = RUNNER_ROOT


def load_env_file(path: Path) -> None:
    if not path.exists():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip("\"'")
        if key and key not in os.environ:
            os.environ[key] = value


load_env_file(PROJECT_DIR / ".env")

DATA_DIR = runner_data_dir(os.environ.get("DATA_DIR"))
LOG_PATH = Path(
    os.environ.get(
        "FEEDCONTROLBOT_LOG_PATH",
        str(PROJECT_DIR / "logs" / "feedcrawler-runner.log"),
    )
)


def configure_file_logging() -> None:
    log_path = LOG_PATH
    log_path.parent.mkdir(parents=True, exist_ok=True)
    root_logger = logging.getLogger()
    existing = [
        handler
        for handler in root_logger.handlers
        if isinstance(handler, logging.FileHandler) and handler.baseFilename == str(log_path)
    ]
    if existing:
        return
    try:
        handler = logging.FileHandler(log_path, encoding="utf-8")
    except OSError:
        log_path = PROJECT_DIR / "logs" / "feedcrawler-runner.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        handler = logging.FileHandler(log_path, encoding="utf-8")
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    root_logger.addHandler(handler)
    root_logger.setLevel(logging.INFO)


@task
def fetch_and_write_cloud_snapshot(run_id: str, run_dir: Path) -> dict:
    logger = get_run_logger()
    snapshot = sync_cloud.fetch_cloud_snapshot(run_id=run_id)
    path = sync_cloud.write_cloud_snapshot(snapshot, run_dir)
    logger.info("Wrote cloud sync manifest: %s", path)
    return snapshot


@task
def build_and_write_crawl_plan(snapshot: dict, run_dir: Path) -> dict:
    logger = get_run_logger()
    plan = manage_crawl.build_crawl_plan(snapshot)
    path = manage_crawl.write_crawl_plan(plan, run_dir)
    logger.info("Wrote crawl plan manifest: %s", path)
    return plan


@task
def execute_and_write_crawl_results(plan: dict, history_ids: list[str], run_dir: Path) -> dict:
    logger = get_run_logger()
    results = manage_crawl.execute_crawl_plan(
        plan,
        set(history_ids),
        run_dir,
        data_dir=DATA_DIR,
    )
    path = manage_crawl.write_crawl_results(results, run_dir)
    logger.info("Wrote crawl results manifest: %s", path)
    return results


@task
def deliver_and_write_results(crawl_results: dict, run_dir: Path) -> dict:
    logger = get_run_logger()
    result = delivery.deliver_crawl_results(crawl_results, logger=logger)
    path = delivery.write_delivery_results(result, run_dir)
    logger.info("Wrote delivery results manifest: %s", path)
    return result


@task
def sync_and_cleanup(delivery_result: dict) -> dict:
    logger = get_run_logger()
    result = delivery.sync_and_cleanup_delivery(delivery_result, DATA_DIR)
    logger.info(
        "Synced %s sent item(s), %s failed item(s), and deleted %s media files",
        result["sent_count"],
        result["failed_count"],
        result["deleted_media_files"],
    )
    return result


@flow(name="feedcontrolbot-daily-crawl", log_prints=True)
def daily_crawl_flow():
    configure_file_logging()
    run_id = sync_cloud.create_run_id()
    run_dir = sync_cloud.run_dir_for(run_id, DATA_DIR)

    cloud_snapshot = fetch_and_write_cloud_snapshot(run_id, run_dir)
    crawl_plan = build_and_write_crawl_plan(cloud_snapshot, run_dir)
    crawl_results = execute_and_write_crawl_results(
        crawl_plan,
        cloud_snapshot["history_ids"],
        run_dir,
    )
    delivery_result = deliver_and_write_results(crawl_results, run_dir)
    sync_and_cleanup(delivery_result)


if __name__ == "__main__":
    daily_crawl_flow()
