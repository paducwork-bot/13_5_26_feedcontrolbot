from __future__ import annotations

import argparse
import datetime
import json
import os
import urllib.request
from pathlib import Path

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


def api_request(method: str, path: str, payload: dict | None = None, timeout: int = 60):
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
    request = urllib.request.Request(f"{base_url}{path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def normalize_snapshot(snapshot: dict, run_id: str | None = None) -> dict:
    history = snapshot.get("history_ids", snapshot.get("history", []))
    return {
        "schema_version": int(snapshot.get("schema_version") or SCHEMA_VERSION),
        "run_id": str(snapshot.get("run_id") or run_id or create_run_id()),
        "fetched_at": str(snapshot.get("fetched_at") or local_timestamp()),
        "targets": list(snapshot.get("targets") or []),
        "history_ids": sorted({str(item) for item in history if str(item).strip()}),
    }


def fetch_cloud_snapshot(run_id: str | None = None, timeout: int = 60) -> dict:
    targets = api_request("GET", "/api/targets", timeout=timeout)
    history = api_request("GET", "/api/history", timeout=timeout)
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
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return path


def write_cloud_snapshot(snapshot: dict, run_dir: Path) -> Path:
    return write_json(run_dir / "cloud_sync.json", normalize_snapshot(snapshot))


def load_cloud_snapshot(path: Path) -> dict:
    return normalize_snapshot(json.loads(path.read_text(encoding="utf-8")))


def sync_delivery_status(sent: list[dict] | None = None, failed: list[dict] | None = None):
    sent_items = list(sent or [])
    failed_items = list(failed or [])
    if sent_items:
        return api_request("POST", "/api/sync", {"sent": sent_items, "failed": failed_items})
    if failed_items:
        return api_request("POST", "/api/sync", {"failed": failed_items})
    return {"ok": True, "sent": 0, "failed": 0}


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
