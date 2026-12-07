"""Bilibili metadata and direct media via installed extractors, with validated output."""

from __future__ import annotations

import json
import re
from pathlib import Path

from feedcrawler.config import runner_data_dir
from feedcrawler.paths import post_output_dir, write_crawl_marker
from feedcrawler.platforms.youtube import download_youtube_media


def crawl_bilibili_targets(url, history_ids=None, limit=5, args=None):
    from feedcrawler.account_pools import extract

    data = extract(url, flat=True, limit=limit)
    candidates = list(data.get("entries") or [data])[:limit]
    results = []
    history = history_ids or set()
    for candidate in candidates:
        if not candidate:
            continue
        video_id = str(candidate.get("id") or "")
        if not re.fullmatch(r"BV[A-Za-z0-9]+", video_id):
            # yt-dlp may expose an aid for playlist entries; resolve it first.
            detail = extract(
                candidate.get("url") or candidate.get("webpage_url") or url, flat=False
            )
            video_id = str(detail.get("id") or "")
        else:
            detail = candidate
        if not re.fullmatch(r"BV[A-Za-z0-9]+", video_id):
            continue
        if f"bilibili:{video_id}" in history or video_id in history:
            continue
        video_url = f"https://www.bilibili.com/video/{video_id}"
        folder = post_output_dir(
            runner_data_dir(getattr(args, "output_dir", None)), "bilibili", url, video_id
        )
        folder.mkdir(parents=True, exist_ok=True)
        print(f"\n===== OUTPUT FOLDER =====\n\n{folder}")
        marker = write_crawl_marker(folder, "bilibili", url, video_id, status="downloading")
        exit_code = 0
        result = {}
        try:
            detail = extract(video_url, flat=False)
            (folder / "content.txt").write_text(
                detail.get("description") or detail.get("title") or ""
            )
            (folder / "metadata.txt").write_text(
                f"post_id: {video_id}\n"
                f"post_url: {video_url}\n"
                f"profile_url: {url}\n"
                f"platform: bilibili\n"
                f"title: {detail.get('title', '')}\n"
            )
            if getattr(args, "dry_run", False):
                status = "dry_run"
            else:
                result = download_youtube_media(
                    video_url,
                    str(folder),
                    detail.get("title", ""),
                    video_id,
                    video_info=detail,
                    platform="bilibili",
                    profile_url=url,
                )
                status = "crawled"
        except Exception as error:
            status, exit_code = "failed_download", 1
            (folder / "debug.json").write_text(json.dumps({"error": type(error).__name__}))
        payload = json.loads(marker.read_text())
        payload.update(
            status=status,
            provider="bilibili_direct",
            media_files=[Path(p).name for p in result.get("files", [])],
            subtitle_files=[Path(p).name for p in result.get("subtitle_files", [])],
        )
        if isinstance(result.get("quality"), dict):
            payload["quality"] = result["quality"]
        if result.get("low_quality_warning"):
            payload["low_quality_warning"] = str(result["low_quality_warning"])
        marker.write_text(json.dumps(payload, indent=2) + "\n")
        results.append({"output_dir": str(folder), "exit_code": exit_code})
    if not results:
        print("\n===== NO NEW TARGETS =====\n")
    return results
