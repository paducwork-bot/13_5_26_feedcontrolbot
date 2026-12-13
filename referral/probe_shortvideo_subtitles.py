"""Inspect subtitle field shapes without persisting session or signed URLs."""

import asyncio
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "app/feedcrawler-runner"))
from feedcrawler.config import runner_chrome_profile_dir  # noqa: E402
from feedcrawler.platforms.direct_api import DirectClient, safe_error  # noqa: E402


def shape(value):
    if isinstance(value, dict):
        return {k: shape(v) for k, v in value.items()}
    if isinstance(value, list):
        return [shape(v) for v in value[:4]]
    if isinstance(value, str):
        if value.startswith(("http", "//")):
            return {"url_host": urlsplit(value).hostname}
        return value[:120] if len(value) < 150 else {"text_length": len(value)}
    return value


def find(value, path=""):
    found = {}
    if isinstance(value, dict):
        for k, v in value.items():
            loc = path + "." + k
            if any(word in k.lower() for word in ("subtitle", "caption", "cla_info")):
                found[loc] = shape(v)
            elif isinstance(v, (dict, list)):
                found.update(find(v, loc))
    elif isinstance(value, list):
        for i, v in enumerate(value[:5]):
            found.update(find(v, path + f"[{i}]"))
    return found


async def main():
    os.environ["CHROME_PROFILE_MODE"] = "original"
    output = ROOT / "app/feedcrawler-runner/data/_validation/20261122_shortvideo_subtitles"
    output.mkdir(parents=True, exist_ok=True)
    results = []
    samples = {
        "tiktok": (
            "https://www.tiktok.com/@bancongg",
            ["7694141478842535176", "7677242213482499350", "7677203884263230741"],
        ),
        "douyin": (
            "https://www.douyin.com/video/7422477095466454283",
            [
                "7422477095466454283",
                "7630439591951144675",
                "7631163097777310159",
                "7709496458688449846",
            ],
        ),
    }
    for platform, (url, ids) in samples.items():
        client = DirectClient(
            platform,
            url,
            SimpleNamespace(
                profile_dir=str(runner_chrome_profile_dir()),
                debug_port=9357,
            ),
        )
        try:
            await client.open()
            for post_id in ids:
                row = {"platform": platform, "id": post_id}
                try:
                    arg = "item_id" if platform == "tiktok" else "aweme_id"
                    payload = await client.request(
                        client.endpoints.CONTENT_DETAIL, **{arg: post_id}
                    )
                    row["subtitle_fields"] = find(payload)
                except Exception as error:
                    row["error"] = safe_error(error)
                results.append(row)
                print(json.dumps(row, ensure_ascii=False), flush=True)
                (output / "probe.json").write_text(
                    json.dumps(results, indent=2, ensure_ascii=False) + "\n"
                )
        finally:
            await client.close()


if __name__ == "__main__":
    asyncio.run(main())
