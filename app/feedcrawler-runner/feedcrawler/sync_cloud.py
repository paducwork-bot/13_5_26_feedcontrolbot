from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import quote

from feedcrawler.config import runner_data_dir

SCHEMA_VERSION = 1


def local_timestamp() -> str:
    return datetime.datetime.now().astimezone().isoformat(timespec="seconds")


def create_run_id(now: datetime.datetime | None = None) -> str:
    value = now or datetime.datetime.now().astimezone()
    return value.strftime("%Y%m%d_%H%M%S")


def run_dir_for(run_id: str, data_dir: str | os.PathLike[str] | None = None) -> Path:
    return runner_data_dir(data_dir) / "_runs" / run_id


def required_env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"Missing required env: {name}")
    return value


_RETRYABLE_HTTP_STATUSES = frozenset({429, 500, 502, 503, 504})


def api_request(
    method: str,
    path: str,
    payload: dict | None = None,
    timeout: int = 60,
    max_attempts: int = 3,
):
    base_url = required_env("CLOUDFLARE_API_URL").rstrip("/")
    secret = required_env("INTERNAL_API_SECRET")
    data = None
    headers = {
        "x-api-secret": secret,
        "user-agent": "feedcontrolbot-mac-runner/1.0",
        "accept": "application/json",
    }
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["content-type"] = "application/json"

    attempts = max(1, int(max_attempts))
    for attempt in range(attempts):
        request = urllib.request.Request(
            f"{base_url}{path}", data=data, headers=headers, method=method
        )
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            if error.code not in _RETRYABLE_HTTP_STATUSES or attempt + 1 >= attempts:
                raise
            retry_after_raw = error.headers.get("Retry-After") if error.headers else None
            try:
                delay = min(15.0, max(0.5, float(retry_after_raw))) if retry_after_raw else 0.0
            except ValueError:
                delay = 0.0
            time.sleep(delay or (1.5 * (attempt + 1)))
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            if attempt + 1 >= attempts:
                raise
            time.sleep(1.5 * (attempt + 1))


def normalize_snapshot(snapshot: dict, run_id: str | None = None) -> dict:
    history = snapshot.get("history_ids", snapshot.get("history", []))
    return {
        "schema_version": int(snapshot.get("schema_version") or SCHEMA_VERSION),
        "run_id": str(snapshot.get("run_id") or run_id or create_run_id()),
        "fetched_at": str(snapshot.get("fetched_at") or local_timestamp()),
        "targets": list(snapshot.get("targets") or []),
        "history_ids": sorted({str(item) for item in history if str(item).strip()}),
    }


def fetch_history(cache_path: Path | None, timeout: int) -> list[str]:
    # The summary is optional during a rolling Worker upgrade. The inclusive
    # timestamp watermark re-reads ties. A count mismatch forces a full refresh.
    if cache_path is None:
        return api_request("GET", "/api/history", timeout=timeout)
    try:
        meta = api_request("GET", "/api/history/summary", timeout=timeout)
    except urllib.error.HTTPError as exc:
        if exc.code != 404:
            raise
        return api_request("GET", "/api/history", timeout=timeout)
    scope = hashlib.sha256(required_env("CLOUDFLARE_API_URL").encode()).hexdigest()
    try:
        cached = json.loads(cache_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        cached = None
    history = None
    if (
        isinstance(cached, dict)
        and cached.get("scope") == scope
        and isinstance(cached.get("latest"), str)
        and isinstance(cached.get("ids"), list)
        and all(isinstance(key, str) for key in cached["ids"])
        and isinstance(cached.get("refresh"), int)
        and cached["refresh"] < 6
    ):
        delta = api_request("GET", "/api/history?since=" + quote(cached["latest"]), timeout=timeout)
        merged = set(cached["ids"]).union(delta)
        if len(merged) == meta["count"]:
            history = sorted(merged)
    refresh = cached.get("refresh", 0) + 1 if history is not None else 0
    if history is None:
        history = api_request("GET", "/api/history", timeout=timeout)
    write_json(
        cache_path, {"scope": scope, "ids": history, "latest": meta["latest"], "refresh": refresh}
    )
    return history


def fetch_cloud_snapshot(
    run_id: str | None = None, timeout: int = 60, *, history_cache: Path | None = None
) -> dict:
    targets = api_request("GET", "/api/targets", timeout=timeout)
    history = fetch_history(history_cache, timeout)
    return normalize_snapshot(
        {
            "run_id": run_id or create_run_id(),
            "fetched_at": local_timestamp(),
            "targets": targets,
            "history_ids": history,
        }
    )


def write_json(path: Path, payload: dict) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    content = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    fd, raw_tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    tmp_path = Path(raw_tmp)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)
    finally:
        tmp_path.unlink(missing_ok=True)
    return path


def write_cloud_snapshot(snapshot: dict, run_dir: Path) -> Path:
    return write_json(run_dir / "cloud_sync.json", normalize_snapshot(snapshot))


def load_cloud_snapshot(path: Path) -> dict:
    return normalize_snapshot(json.loads(path.read_text(encoding="utf-8")))


def sync_delivery_status(
    sent: list[dict] | None = None, failed: list[dict] | None = None, *, acknowledged=None
):
    sent_items = list(sent or [])
    failed_items = list(failed or [])
    successful = {item["video_id"] for item in sent_items}
    failed_items = [item for item in failed_items if item["video_id"] not in successful]
    total = {"ok": True, "sent_synced": 0, "failed_synced": 0}
    for field, records in (("sent", sent_items), ("failed", failed_items)):
        for i in range(0, len(records), 500):
            batch = records[i : i + 500]
            result = api_request("POST", "/api/sync", {field: batch})
            if not result.get("ok") or result.get(field + "_synced") != len(batch):
                raise RuntimeError("incomplete_delivery_sync")
            if acknowledged:
                acknowledged(field, batch)
            total[field + "_synced"] += len(batch)
    return total


def report_crawl_accessibility_checks(
    crawl_results: dict,
    *,
    run_id: str = "",
    api_request_fn=None,
    data_dir: str | Path | None = None,
) -> dict[str, int]:
    """Record accessible Account_Checks rows for targets proven healthy during daily crawl.

    Prevents hourly ``/api/catalog/checks/due`` maintenance from re-opening Chrome
    on accounts that were already successfully scanned during the same day, while
    forwarding freshly observed ``latest_post_at`` timestamps when available.
    """
    post = api_request_fn or api_request
    effective_run_id = str(run_id or crawl_results.get("run_id") or create_run_id()).strip()
    now_utc = datetime.datetime.now(datetime.UTC)
    observed_at = now_utc.isoformat(timespec="seconds").replace("+00:00", "Z")
    latest_by_norm_url: dict[str, str] = {}
    if data_dir is not None:
        try:
            from feedcrawler.channel_baseline import load_channel_baselines
            from feedcrawler.intelligence.engagement import parse_iso_timestamp
            from feedcrawler.taste_profile import normalize_account_url

            for raw_url, entry in load_channel_baselines(data_dir).items():
                if not isinstance(entry, dict):
                    continue
                lp = str(entry.get("latest_post_at") or "").strip()
                obs_raw = str(
                    entry.get("latest_post_observed_at") or entry.get("updated_at") or ""
                ).strip()
                if not lp or not obs_raw:
                    continue
                obs_dt = parse_iso_timestamp(obs_raw)
                if obs_dt is None or (now_utc - obs_dt).total_seconds() > 86400:
                    continue
                norm = normalize_account_url(raw_url)
                if norm:
                    latest_by_norm_url[norm] = lp
        except Exception:
            latest_by_norm_url = {}
    seen: set[str] = set()
    reported = 0
    failed = 0
    skipped = 0
    for record in crawl_results.get("records") or []:
        if not isinstance(record, dict):
            continue
        url = str(record.get("profile_url") or "").strip()
        if (
            not url
            or url in seen
            or record.get("unsupported")
            or record.get("skipped_cooldown")
            or record.get("returncode") != 0
        ):
            skipped += 1
            continue
        seen.add(url)
        digest = hashlib.sha256(url.encode("utf-8")).hexdigest()[:16]
        latest_post_at: str | None = None
        if latest_by_norm_url:
            from feedcrawler.taste_profile import normalize_account_url

            latest_post_at = latest_by_norm_url.get(normalize_account_url(url))
        payload = {
            "check_id": f"daily:{effective_run_id}:{digest}"[:100],
            "profile_url": url,
            "observed_at": observed_at,
            "access_status": "accessible",
            "latest_post_at": latest_post_at,
            "complete": False,
            "evidence": "Daily crawl verified profile accessibility",
        }
        try:
            post("POST", "/api/catalog/checks", payload, timeout=30)
            reported += 1
        except Exception:
            failed += 1
    return {"reported": reported, "failed": failed, "skipped": skipped}


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Fetch FeedControl runner targets/history.")
    parser.add_argument("--output", type=Path, default=None, help="Path to cloud_sync.json.")
    parser.add_argument("--run-id", default="", help="Optional run id for the snapshot.")
    return parser


def main() -> int:
    args = _build_parser().parse_args()
    run_id = args.run_id or create_run_id()
    snapshot = fetch_cloud_snapshot(run_id=run_id)
    output_path = args.output or (run_dir_for(run_id) / "cloud_sync.json")
    write_json(output_path, snapshot)
    print(output_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
