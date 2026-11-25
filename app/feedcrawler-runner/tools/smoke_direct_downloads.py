"""Explicit live download-only smoke test. Does not load .env or send Telegram."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from feedcrawler.platforms.direct_api import crawl_targets_async, safe_error
from feedcrawler.urls import validate_supported_social_url


async def run(args):
    output = Path(args.output).resolve()
    if (output / "results.json").exists():
        raise SystemExit("Choose a fresh output directory")
    output.mkdir(parents=True, exist_ok=True)
    os.environ["CHROME_PROFILE_MODE"] = "original"
    rows = []
    for url in json.loads(Path(args.urls).read_text()):
        platform, url = validate_supported_social_url(url)
        options = SimpleNamespace(
            output_dir=str(output / "media"),
            profile_dir=(
                str(Path(args.profile_dir).resolve())
                if args.profile_dir
                else str(output / (platform + "-chrome"))
            ),
            debug_port=9357,
            timeout_seconds=180,
            dry_run=args.dry_run,
        )
        start = time.monotonic()
        row = {"url": url, "platform": platform}
        try:
            results = await crawl_targets_async(
                platform, url, history_ids=set(), limit=3, args=options
            )
            row["posts"] = results
            row["success"] = bool(results) and all(r["exit_code"] == 0 for r in results)
            row["decode_checks"] = []
            for result in results:
                for name in result.get("files", []):
                    path = Path(result["output_dir"]) / name
                    decoded = subprocess.run(
                        ["ffmpeg", "-v", "error", "-xerror", "-i", str(path), "-f", "null", "-"],
                        capture_output=True,
                        timeout=60,
                    )
                    row["decode_checks"].append(
                        {
                            "file": str(path),
                            "bytes": path.stat().st_size,
                            "ok": decoded.returncode == 0,
                        }
                    )
            row["success"] = row["success"] and all(c["ok"] for c in row["decode_checks"])
        except Exception as error:
            row.update(success=False, error=safe_error(error))
        row["total_seconds_including_browser_and_validation"] = round(time.monotonic() - start, 3)
        rows.append(row)
        (output / "results.json").write_text(json.dumps(rows, indent=2) + "\n")
        print(json.dumps(row), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--urls", required=True, help="JSON array of TikTok/Douyin URLs")
    parser.add_argument("--output", required=True)
    parser.add_argument(
        "--profile-dir", help="Use an explicitly authorized saved Chrome profile instead of a guest"
    )
    parser.add_argument(
        "--dry-run", action="store_true", help="Verify profile discovery/metadata only"
    )
    asyncio.run(run(parser.parse_args()))
