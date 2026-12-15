"""Bilibili metadata and direct media via installed extractors, with validated output."""

from __future__ import annotations

import json
import re
from datetime import UTC, datetime
from pathlib import Path

from feedcrawler.channel_baseline import (
    baseline_filter_enabled,
    baseline_max_videos,
    save_channel_baseline,
    select_channel_quality_candidates,
)
from feedcrawler.config import runner_data_dir
from feedcrawler.ingestion import history_ids_from_env, print_ingestion_plan
from feedcrawler.paths import post_output_dir, write_crawl_marker
from feedcrawler.platform_guard import post_min_age_hours
from feedcrawler.platforms.youtube import download_youtube_media


def _bilibili_published_at(entry: dict) -> str | None:
    raw_ts = entry.get("timestamp") or entry.get("release_timestamp")
    if isinstance(raw_ts, (int, float)) and not isinstance(raw_ts, bool) and raw_ts > 1_000_000:
        try:
            return (
                datetime.fromtimestamp(float(raw_ts), tz=UTC)
                .isoformat(timespec="seconds")
                .replace("+00:00", "Z")
            )
        except (OverflowError, OSError, ValueError):
            pass
    upload_date = str(entry.get("upload_date") or "").strip()
    if len(upload_date) == 8 and upload_date.isdigit():
        return f"{upload_date[:4]}-{upload_date[4:6]}-{upload_date[6:8]}"
    return None


def _is_single_bilibili_video(url: str) -> bool:
    return bool(re.search(r"/video/(?:BV[A-Za-z0-9]+|av\d+)", str(url or ""), re.I))


def crawl_bilibili_targets(url, history_ids=None, limit=5, args=None):
    from feedcrawler.account_pools import extract

    is_single = _is_single_bilibili_video(url)
    use_baseline = baseline_filter_enabled() and not is_single
    scan_limit = max(limit, baseline_max_videos()) if use_baseline else limit
    data = extract(url, flat=True, limit=scan_limit)
    raw_entries = list(data.get("entries") or [data])[:scan_limit]
    history = history_ids_from_env() if history_ids is None else set(history_ids)
    output_base = runner_data_dir(getattr(args, "output_dir", None))

    candidates: list[dict] = []
    for entry in raw_entries:
        if not isinstance(entry, dict):
            continue
        video_id = str(entry.get("id") or "").strip()
        ref = str(entry.get("url") or entry.get("webpage_url") or "").strip()
        if not re.fullmatch(r"BV[A-Za-z0-9]+", video_id):
            match = re.search(r"(BV[A-Za-z0-9]+)", ref)
            if match:
                video_id = match.group(1)
            else:
                detail = extract(ref or url, flat=False)
                video_id = str(detail.get("id") or "").strip()
                entry = detail if isinstance(detail, dict) else entry
        if not re.fullmatch(r"BV[A-Za-z0-9]+", video_id):
            continue
        candidates.append(
            {
                "post_id": video_id,
                "url": f"https://www.bilibili.com/video/{video_id}",
                "kind": "video",
                "title": entry.get("title") or "",
                "caption": str(entry.get("description") or entry.get("title") or "")[:2000],
                "duration_sec": entry.get("duration"),
                "published_at": _bilibili_published_at(entry),
                "views": entry.get("view_count"),
                "likes": entry.get("like_count"),
                "comments": entry.get("comment_count"),
                "is_single_post": is_single,
            }
        )

    arg_min_age = getattr(args, "min_post_age_hours", None)
    effective_min_age = (
        0 if is_single else (int(arg_min_age) if arg_min_age is not None else post_min_age_hours())
    )
    fresh, skipped, baseline_report = select_channel_quality_candidates(
        "bilibili",
        candidates,
        history,
        download_limit=limit,
        min_post_age_hours=effective_min_age,
        apply_baseline=use_baseline,
        profile_url=url,
        data_dir=output_base,
    )
    if use_baseline and (
        baseline_report.get("baseline_available") or baseline_report.get("latest_post_at")
    ):
        save_channel_baseline(url, baseline_report, data_dir=output_base)
    print_ingestion_plan(
        "bilibili",
        candidates,
        fresh,
        skipped,
        baseline_report=baseline_report if use_baseline else None,
    )

    results = []
    for candidate in fresh:
        video_id = str(candidate["post_id"])
        video_url = str(candidate["url"])
        folder = post_output_dir(output_base, "bilibili", url, video_id)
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
            pub_at = _bilibili_published_at(detail) or candidate.get("published_at") or ""
            meta_lines = [
                f"post_id: {video_id}",
                f"post_url: {video_url}",
                f"profile_url: {url}",
                "platform: bilibili",
                f"title: {detail.get('title', '')}",
                f"Published At: {pub_at}" if pub_at else "",
                f"Views: {detail['view_count']}"
                if isinstance(detail.get("view_count"), int)
                else "",
                f"Likes: {detail['like_count']}"
                if isinstance(detail.get("like_count"), int)
                else "",
                (
                    f"Comments: {detail['comment_count']}"
                    if isinstance(detail.get("comment_count"), int)
                    else ""
                ),
            ]
            (folder / "metadata.txt").write_text(
                "\n".join(line for line in meta_lines if line) + "\n",
                encoding="utf-8",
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
    return results
