"""Stage account-survey sample posts and promote approved accounts' samples into Video Warehouse."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shutil
import tempfile
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from feedcrawler.account_deep_evidence import (
    AUDIO_EXTENSIONS,
    IMAGE_EXTENSIONS,
    VIDEO_EXTENSIONS,
)
from feedcrawler.channel_baseline import (
    baseline_caption_triage_enabled,
    evaluate_channel_posts,
    initial_backfill_max_videos,
    load_warehouse_video_ids,
    save_channel_baseline,
)
from feedcrawler.config import runner_chrome_profile_dir, runner_data_dir
from feedcrawler.platform_guard import (
    DEFAULT_PLATFORM_DEBUG_PORTS,
    is_platform_in_cooldown,
    is_risk_error,
    record_crawl_cadence_results,
    record_platform_risk_failure,
    record_platform_success,
)

LOGGER = logging.getLogger(__name__)

SUBTITLE_EXTENSIONS = {".vtt", ".srt"}
SIDECAR_EXTENSIONS = SUBTITLE_EXTENSIONS | AUDIO_EXTENSIONS
SAMPLE_MEDIA_EXTENSIONS = VIDEO_EXTENSIONS | IMAGE_EXTENSIONS
DEFAULT_PENDING_TTL_DAYS = 14


def pending_samples_dir(data_dir: str | Path | None = None) -> Path:
    return runner_data_dir(data_dir) / "_catalog" / "pending_samples"


def _safe_id(value: str, fallback: str = "item") -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", str(value or "").strip()).strip("._")
    return cleaned[:100] or fallback


def _write_post_metadata_files(
    post_dir: Path,
    *,
    platform: str,
    profile_url: str,
    account_handle: str,
    observed_at: str,
    post: dict[str, Any],
) -> None:
    caption = str(post.get("caption") or "").strip()
    if caption:
        (post_dir / "content.txt").write_text(caption + "\n", encoding="utf-8")

    first_line = next((line.strip() for line in caption.splitlines() if line.strip()), "")
    meta_lines = [
        f"Title: {first_line[:180]}" if first_line else "",
        f"Post URL: {post.get('post_url') or ''}",
        f"Profile URL: {profile_url}",
        f"Author: {account_handle}",
        f"Video ID: {post.get('post_id') or ''}",
        f"Views: {post['views']}" if isinstance(post.get("views"), int) else "",
        f"Likes: {post['likes']}" if isinstance(post.get("likes"), int) else "",
        f"Saves: {post['collects']}" if isinstance(post.get("collects"), int) else "",
        f"Comments: {post['comments']}" if isinstance(post.get("comments"), int) else "",
        f"Shares: {post['shares']}" if isinstance(post.get("shares"), int) else "",
        f"Published At: {post['published_at']}" if post.get("published_at") else "",
        f"Created At: {observed_at}",
    ]
    (post_dir / "metadata.txt").write_text(
        "\n".join(line for line in meta_lines if line) + "\n",
        encoding="utf-8",
    )
    crawl_status = {
        "platform": platform,
        "post_id": str(post.get("post_id") or ""),
        "profile_url": profile_url,
        "updated_at": observed_at,
        "status": "survey_sample",
    }
    (post_dir / "crawl_status.json").write_text(
        json.dumps(crawl_status, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


def stage_review_samples(
    review_id: str,
    snapshot: dict[str, Any],
    assessment: dict[str, Any],
    *,
    data_dir: str | Path | None = None,
) -> Path | None:
    """Persist sampled media + metadata + subtitles until the review is approved or rejected."""
    rid = _safe_id(review_id, "")
    if not rid:
        return None
    entries = list(snapshot.get("sample_media_posts") or [])[:5]
    if not entries:
        return None

    posts_by_id: dict[str, dict[str, Any]] = {}
    for post in assessment.get("posts") or []:
        if isinstance(post, dict) and post.get("post_id"):
            posts_by_id[str(post["post_id"])] = post
    for post in snapshot.get("posts") or []:
        if isinstance(post, dict) and post.get("post_id"):
            posts_by_id.setdefault(str(post["post_id"]), post)

    platform = str(assessment.get("platform") or snapshot.get("platform") or "").strip().lower()
    profile_url = str(assessment.get("profile_url") or snapshot.get("profile_url") or "").strip()
    handle = str(
        assessment.get("handle")
        or snapshot.get("handle")
        or assessment.get("display_name")
        or snapshot.get("display_name")
        or ""
    ).strip()
    observed_at = str(
        assessment.get("observed_at")
        or snapshot.get("observed_at")
        or datetime.now(UTC).isoformat()
    )

    dest_root = pending_samples_dir(data_dir) / rid
    staged_posts: list[dict[str, Any]] = []

    for entry in entries:
        pid = str(entry.get("post_id") or "").strip()
        if not pid:
            continue
        src_media = [
            Path(str(raw))
            for raw in (entry.get("media_paths") or [])
            if raw
            and Path(str(raw)).is_file()
            and Path(str(raw)).suffix.lower() in SAMPLE_MEDIA_EXTENSIONS
            and Path(str(raw)).stat().st_size > 0
        ]
        if not src_media:
            continue
        post = posts_by_id.get(pid) or {"post_id": pid}
        safe_pid = _safe_id(pid, "post")
        post_dir = dest_root / safe_pid
        post_dir.mkdir(parents=True, exist_ok=True)

        media_relpaths: list[str] = []
        seen_sub_dirs: set[Path] = set()
        for src in src_media:
            target = post_dir / src.name
            try:
                shutil.copy2(src, target)
            except OSError:
                continue
            if target.is_file() and target.stat().st_size > 0:
                media_relpaths.append(target.relative_to(dest_root).as_posix())
                seen_sub_dirs.add(src.parent)

        if not media_relpaths:
            shutil.rmtree(post_dir, ignore_errors=True)
            continue

        for sub_dir in seen_sub_dirs:
            for sub_file in sorted(sub_dir.glob("*")):
                if (
                    sub_file.is_file()
                    and sub_file.suffix.lower() in SIDECAR_EXTENSIONS
                    and sub_file.stat().st_size > 0
                ):
                    try:
                        shutil.copy2(sub_file, post_dir / sub_file.name)
                    except OSError:
                        continue

        _write_post_metadata_files(
            post_dir,
            platform=platform,
            profile_url=profile_url,
            account_handle=handle,
            observed_at=observed_at,
            post=post,
        )
        caption = str(post.get("caption") or "").strip()
        first_line = next((line.strip() for line in caption.splitlines() if line.strip()), "")
        staged_posts.append(
            {
                "post_id": pid,
                "post_url": str(post.get("post_url") or ""),
                "reason": str(entry.get("reason") or "representative"),
                "title": first_line[:180] if first_line else None,
                "post_relpath": post_dir.relative_to(dest_root).as_posix(),
                "media_relpaths": media_relpaths,
            }
        )

    if not staged_posts:
        shutil.rmtree(dest_root, ignore_errors=True)
        return None

    manifest = {
        "schema_version": 1,
        "review_id": rid,
        "platform": platform,
        "account_id": str(assessment.get("account_id") or snapshot.get("account_id") or ""),
        "profile_url": profile_url,
        "handle": handle,
        "observed_at": observed_at,
        "staged_at": datetime.now(UTC).isoformat(),
        "posts": staged_posts,
    }
    if isinstance(assessment.get("account_quality"), dict):
        manifest["account_quality"] = assessment["account_quality"]
    if isinstance(assessment.get("topics"), list):
        manifest["account_topics"] = [
            str(t).strip() for t in assessment["topics"] if str(t).strip()
        ]
    all_snapshot_posts = list(snapshot.get("posts") or [])
    if all_snapshot_posts:
        baseline_eval = evaluate_channel_posts(
            platform,
            all_snapshot_posts,
            include_fallback_in_eligible=True,
        )
        manifest["baseline_report"] = {
            k: v for k, v in baseline_eval.items() if not k.endswith("_posts")
        }
    (dest_root / "review.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return dest_root


def _is_expired(meta: dict[str, Any], folder: Path, max_age_days: int) -> bool:
    cutoff = datetime.now(UTC) - timedelta(days=max(1, max_age_days))
    raw_ts = meta.get("staged_at")
    if isinstance(raw_ts, str) and raw_ts.strip():
        try:
            dt = datetime.fromisoformat(raw_ts.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=UTC)
            return dt < cutoff
        except ValueError:
            pass
    try:
        mtime = datetime.fromtimestamp(folder.stat().st_mtime, tz=UTC)
        return mtime < cutoff
    except OSError:
        return False


def reconcile_pending_review_samples(
    api_request_fn: Callable[..., Any],
    *,
    data_dir: str | Path | None = None,
    warehouse_dir: str | Path | None = None,
    max_age_days: int = DEFAULT_PENDING_TTL_DAYS,
    extract_audio: bool = True,
) -> dict[str, Any]:
    """Promote approved review sample bundles into Video Warehouse and clean up rejected ones."""
    base = pending_samples_dir(data_dir)
    if not base.is_dir():
        return {
            "checked": 0,
            "approved_reviews": 0,
            "ingested_videos": 0,
            "ingested_video_keys": [],
            "cleaned_reviews": 0,
            "pending_reviews": 0,
        }

    candidates: list[tuple[Path, dict[str, Any]]] = []
    for folder in sorted(base.iterdir()):
        if not folder.is_dir():
            continue
        meta_path = folder / "review.json"
        if not meta_path.is_file():
            continue
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            shutil.rmtree(folder, ignore_errors=True)
            continue
        if isinstance(meta, dict) and meta.get("review_id"):
            candidates.append((folder, meta))

    if not candidates:
        return {
            "checked": 0,
            "approved_reviews": 0,
            "ingested_videos": 0,
            "ingested_video_keys": [],
            "cleaned_reviews": 0,
            "pending_reviews": 0,
        }

    review_ids = [str(meta["review_id"]) for _, meta in candidates]
    try:
        response = api_request_fn(
            "POST", "/api/catalog/reviews/statuses", {"review_ids": review_ids}
        )
    except Exception as exc:
        LOGGER.warning("Pending sample status check skipped (%s)", type(exc).__name__)
        return {
            "checked": 0,
            "approved_reviews": 0,
            "ingested_videos": 0,
            "ingested_video_keys": [],
            "cleaned_reviews": 0,
            "pending_reviews": len(candidates),
        }

    statuses = response.get("statuses") if isinstance(response, dict) else {}
    if not isinstance(statuses, dict):
        statuses = {}

    from feedcrawler.warehouse import ingest_post

    approved_reviews = 0
    ingested_videos = 0
    ingested_video_keys: list[str] = []
    cleaned_reviews = 0
    pending_reviews = 0

    for folder, meta in candidates:
        rid = str(meta["review_id"])
        info = statuses.get(rid) if isinstance(statuses.get(rid), dict) else {}
        effective = str(info.get("effective_status") or info.get("status") or "pending_review")

        if effective == "approved":
            all_ok = True
            ingested_here = 0
            for post_entry in meta.get("posts") or []:
                media_files = [
                    folder / rel
                    for rel in (post_entry.get("media_relpaths") or [])
                    if (folder / rel).is_file()
                ]
                if not media_files:
                    continue
                post_dir = folder / str(post_entry.get("post_relpath") or "")
                try:
                    manifest = ingest_post(
                        warehouse_dir=warehouse_dir,
                        data_dir=data_dir,
                        platform=meta.get("platform"),
                        post_id=post_entry.get("post_id"),
                        media_files=media_files,
                        staging_dir=post_dir if post_dir.is_dir() else None,
                        profile_url=meta.get("profile_url"),
                        post_url=post_entry.get("post_url"),
                        account_handle=meta.get("handle"),
                        title=post_entry.get("title"),
                        extract_audio=extract_audio,
                        move=False,
                    )
                    ingested_here += 1
                    vkey = (
                        str(manifest.get("video_key") or "").strip()
                        if isinstance(manifest, dict)
                        else ""
                    )
                    if not vkey and meta.get("platform") and post_entry.get("post_id"):
                        vkey = (
                            f"{str(meta['platform']).strip().lower()}:"
                            f"{str(post_entry['post_id']).strip()}"
                        )
                    if vkey and vkey not in ingested_video_keys:
                        ingested_video_keys.append(vkey)
                except Exception as exc:
                    all_ok = False
                    LOGGER.warning(
                        "Failed to promote sample %s/%s to warehouse (%s)",
                        rid,
                        post_entry.get("post_id"),
                        type(exc).__name__,
                    )
            if all_ok:
                if meta.get("profile_url") and isinstance(meta.get("baseline_report"), dict):
                    try:
                        save_channel_baseline(
                            str(meta["profile_url"]),
                            meta["baseline_report"],
                            data_dir=data_dir,
                            account_quality=(
                                meta.get("account_quality")
                                if isinstance(meta.get("account_quality"), dict)
                                else None
                            ),
                            account_topics=(
                                meta.get("account_topics")
                                if isinstance(meta.get("account_topics"), list)
                                else None
                            ),
                        )
                    except Exception:
                        pass
                shutil.rmtree(folder, ignore_errors=True)
                approved_reviews += 1
                ingested_videos += ingested_here
            else:
                ingested_videos += ingested_here
                pending_reviews += 1
        elif effective in {"rejected", "missing"}:
            shutil.rmtree(folder, ignore_errors=True)
            cleaned_reviews += 1
        elif _is_expired(meta, folder, max_age_days):
            shutil.rmtree(folder, ignore_errors=True)
            cleaned_reviews += 1
        else:
            pending_reviews += 1

    return {
        "checked": len(candidates),
        "approved_reviews": approved_reviews,
        "ingested_videos": ingested_videos,
        "ingested_video_keys": ingested_video_keys,
        "cleaned_reviews": cleaned_reviews,
        "pending_reviews": pending_reviews,
    }


def _collect_staging_media_files(
    post_dir: Path, expected_names: list[str] | None = None
) -> list[Path]:
    if expected_names:
        out = [
            post_dir / name
            for name in expected_names
            if (post_dir / name).is_file()
            and (post_dir / name).suffix.lower() in SAMPLE_MEDIA_EXTENSIONS
            and (post_dir / name).stat().st_size > 0
        ]
        if out:
            return out
    return sorted(
        path
        for path in post_dir.iterdir()
        if path.is_file()
        and path.suffix.lower() in SAMPLE_MEDIA_EXTENSIONS
        and path.stat().st_size > 0
    )


def _ingest_reused_sample_post(
    post: dict[str, Any],
    sample_entry: dict[str, Any],
    *,
    platform: str,
    profile_url: str,
    handle: str,
    observed_at: str,
    data_dir: str | Path | None,
    warehouse_dir: str | Path | None,
    extract_audio: bool,
) -> bool:
    src_media = [
        Path(str(raw))
        for raw in (sample_entry.get("media_paths") or [])
        if raw
        and Path(str(raw)).is_file()
        and Path(str(raw)).suffix.lower() in SAMPLE_MEDIA_EXTENSIONS
        and Path(str(raw)).stat().st_size > 0
    ]
    if not src_media:
        return False

    from feedcrawler.warehouse import ingest_post

    with tempfile.TemporaryDirectory(prefix="backfill_sample_") as tmp_dir:
        post_dir = Path(tmp_dir)
        copied_media: list[Path] = []
        seen_sub_dirs: set[Path] = set()
        for src in src_media:
            dest = post_dir / src.name
            shutil.copy2(src, dest)
            if dest.is_file() and dest.stat().st_size > 0:
                copied_media.append(dest)
                seen_sub_dirs.add(src.parent)
        if not copied_media:
            return False
        for sub_dir in seen_sub_dirs:
            for sub_file in sorted(sub_dir.glob("*")):
                if (
                    sub_file.is_file()
                    and sub_file.suffix.lower() in SIDECAR_EXTENSIONS
                    and sub_file.stat().st_size > 0
                ):
                    try:
                        shutil.copy2(sub_file, post_dir / sub_file.name)
                    except OSError:
                        continue
        _write_post_metadata_files(
            post_dir,
            platform=platform,
            profile_url=profile_url,
            account_handle=handle,
            observed_at=observed_at,
            post=post,
        )
        caption = str(post.get("caption") or "").strip()
        first_line = next((line.strip() for line in caption.splitlines() if line.strip()), "")
        ingest_post(
            warehouse_dir=warehouse_dir,
            data_dir=data_dir,
            platform=platform,
            post_id=str(post.get("post_id") or ""),
            media_files=copied_media,
            staging_dir=post_dir,
            profile_url=profile_url,
            post_url=str(post.get("post_url") or post.get("url") or ""),
            account_handle=handle,
            title=first_line[:180] if first_line else None,
            extract_audio=extract_audio,
            move=False,
        )
    return True


async def _download_and_ingest_shortvideo_backfill(
    platform: str,
    profile_url: str,
    handle: str,
    posts: list[dict[str, Any]],
    *,
    data_dir: Path,
    warehouse_dir: str | Path | None,
    extract_audio: bool,
    timeout_seconds: int,
) -> tuple[int, int]:
    from feedcrawler.platforms.direct_api import DirectClient, crawl_post, safe_error
    from feedcrawler.warehouse import ingest_post

    if is_platform_in_cooldown(platform, data_dir=data_dir):
        LOGGER.warning("Skipping %s initial backfill downloads: platform in cooldown", platform)
        return 0, len(posts)

    args = SimpleNamespace(
        output_dir=str(data_dir),
        profile_dir=str(runner_chrome_profile_dir()),
        debug_port=DEFAULT_PLATFORM_DEBUG_PORTS.get(platform, 9227),
        timeout_seconds=timeout_seconds,
        dry_run=False,
        debug=False,
    )
    client = DirectClient(platform, profile_url, args)
    ingested = 0
    failed = 0
    try:
        await client.open()
        for post in posts:
            pid = str(post.get("post_id") or "").strip()
            post_url = str(post.get("post_url") or post.get("url") or "").strip()
            if not pid:
                continue
            with tempfile.TemporaryDirectory(prefix=f"backfill_{platform}_{_safe_id(pid)}_") as tmp:
                post_dir = Path(tmp)
                try:
                    op = crawl_post(
                        client,
                        platform,
                        profile_url,
                        {"post_id": pid, "url": post_url},
                        post_dir,
                        dry_run=False,
                    )
                    files = (
                        await asyncio.wait_for(op, timeout_seconds)
                        if timeout_seconds > 0
                        else await op
                    )
                    if hasattr(client, "download_subtitles"):
                        try:
                            await client.download_subtitles(post_dir)
                        except Exception:
                            pass
                    media_files = _collect_staging_media_files(post_dir, files)
                    if not media_files:
                        failed += 1
                        continue
                    caption = str(post.get("caption") or "").strip()
                    first_line = next(
                        (line.strip() for line in caption.splitlines() if line.strip()), ""
                    )
                    ingest_post(
                        warehouse_dir=warehouse_dir,
                        data_dir=data_dir,
                        platform=platform,
                        post_id=pid,
                        media_files=media_files,
                        staging_dir=post_dir,
                        profile_url=profile_url,
                        post_url=post_url,
                        account_handle=handle,
                        title=first_line[:180] if first_line else None,
                        extract_audio=extract_audio,
                        move=True,
                    )
                    ingested += 1
                    record_platform_success(platform, data_dir=data_dir)
                except Exception as exc:
                    reason = safe_error(exc)
                    failed += 1
                    LOGGER.warning("Backfill download failed for %s:%s (%s)", platform, pid, reason)
                    if is_risk_error(reason):
                        guard = record_platform_risk_failure(platform, reason, data_dir=data_dir)
                        if guard.get("tripped"):
                            remaining = len(posts) - (ingested + failed)
                            failed += max(0, remaining)
                            break
    except Exception as exc:
        reason = safe_error(exc)
        LOGGER.warning("Backfill session open failed for %s (%s)", platform, reason)
        if is_risk_error(reason):
            record_platform_risk_failure(platform, reason, data_dir=data_dir)
        return ingested, max(failed, len(posts) - ingested)
    finally:
        await client.close()
    return ingested, failed


def _download_and_ingest_longvideo_backfill(
    platform: str,
    profile_url: str,
    handle: str,
    posts: list[dict[str, Any]],
    *,
    observed_at: str,
    data_dir: Path,
    warehouse_dir: str | Path | None,
    extract_audio: bool,
) -> tuple[int, int]:
    from feedcrawler.account_pools import extract
    from feedcrawler.platforms.youtube import download_youtube_media
    from feedcrawler.warehouse import ingest_post

    ingested = 0
    failed = 0
    for post in posts:
        pid = str(post.get("post_id") or "").strip()
        post_url = str(post.get("post_url") or post.get("url") or "").strip()
        if not pid or not post_url:
            continue
        with tempfile.TemporaryDirectory(prefix=f"backfill_{platform}_{_safe_id(pid)}_") as tmp:
            post_dir = Path(tmp)
            try:
                detail = extract(post_url, flat=False)
                enriched = dict(post)
                if isinstance(detail, dict):
                    if isinstance(detail.get("view_count"), int):
                        enriched["views"] = detail["view_count"]
                    if isinstance(detail.get("like_count"), int):
                        enriched["likes"] = detail["like_count"]
                    if isinstance(detail.get("comment_count"), int):
                        enriched["comments"] = detail["comment_count"]
                    if isinstance(detail.get("favorite_count"), int):
                        enriched["collects"] = detail["favorite_count"]
                    if detail.get("title") or detail.get("description"):
                        enriched["caption"] = (
                            f"{detail.get('title') or ''}\n{detail.get('description') or ''}"
                        ).strip()[:6000]
                dl_result = download_youtube_media(
                    post_url,
                    str(post_dir),
                    str((detail or {}).get("title") or post.get("title") or pid),
                    pid,
                    video_info=detail if isinstance(detail, dict) else {},
                    platform=platform,
                    profile_url=profile_url,
                )
                _write_post_metadata_files(
                    post_dir,
                    platform=platform,
                    profile_url=profile_url,
                    account_handle=handle,
                    observed_at=observed_at,
                    post=enriched,
                )
                media_files = _collect_staging_media_files(
                    post_dir, [Path(p).name for p in dl_result.get("files") or []]
                )
                if not media_files:
                    failed += 1
                    continue
                caption = str(enriched.get("caption") or "").strip()
                first_line = next(
                    (line.strip() for line in caption.splitlines() if line.strip()), ""
                )
                ingest_post(
                    warehouse_dir=warehouse_dir,
                    data_dir=data_dir,
                    platform=platform,
                    post_id=pid,
                    media_files=media_files,
                    staging_dir=post_dir,
                    profile_url=profile_url,
                    post_url=post_url,
                    account_handle=handle,
                    title=first_line[:180] if first_line else None,
                    extract_audio=extract_audio,
                    move=True,
                )
                ingested += 1
            except Exception as exc:
                failed += 1
                LOGGER.warning(
                    "Backfill download failed for %s:%s (%s)",
                    platform,
                    pid,
                    type(exc).__name__,
                )
    return ingested, failed


def backfill_channel_to_warehouse(
    snapshot: dict[str, Any],
    assessment: dict[str, Any],
    *,
    data_dir: str | Path | None = None,
    warehouse_dir: str | Path | None = None,
    extract_audio: bool = True,
    now: datetime | None = None,
    download_batch_fn: Callable[..., tuple[int, int]] | None = None,
    account_quality: dict[str, Any] | None = None,
    run_caption_triage: bool | None = None,
    triage_fn: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    """Download & ingest qualifying mature videos (>=80% median, 30d/50, >=5d) to Warehouse.

    Runs immediately after a newly evaluated channel is auto-approved:
    1. Computes the channel baseline over up to 50 recent posts (excluding <5d fresh posts).
    2. Skips videos already stored in ``warehouse.sqlite3`` (idempotent on ``--recheck``).
    3. Reuses already-downloaded deep-sample media when a sampled post meets the baseline.
    4. Downloads remaining qualifying mature videos straight into the local Video Warehouse
       (no Telegram group spam).
    5. Persists ``_state/channel_baselines.json`` and marks ``_state/crawl_cadence.json``
       so the next periodic tracking check happens 14 days later.
    """
    data_path = runner_data_dir(data_dir)
    platform = str(assessment.get("platform") or snapshot.get("platform") or "").strip().lower()
    profile_url = str(assessment.get("profile_url") or snapshot.get("profile_url") or "").strip()
    handle = str(
        assessment.get("handle")
        or snapshot.get("handle")
        or assessment.get("display_name")
        or snapshot.get("display_name")
        or ""
    ).strip()
    observed_at = str(
        assessment.get("observed_at")
        or snapshot.get("observed_at")
        or datetime.now(UTC).isoformat()
    )

    eff_aqs = (
        account_quality
        if isinstance(account_quality, dict)
        else (
            assessment.get("account_quality")
            if isinstance(assessment.get("account_quality"), dict)
            else None
        )
    )
    channel_tier = str(eff_aqs.get("tier") or "").strip().upper() or None if eff_aqs else None
    channel_topics = [
        str(t).strip()
        for t in (assessment.get("topics") or [])
        if isinstance(t, str) and str(t).strip()
    ]

    all_posts = list(snapshot.get("posts") or [])
    report = evaluate_channel_posts(
        platform,
        all_posts,
        now=now,
        include_fallback_in_eligible=True,
        channel_tier=channel_tier,
        channel_topics=channel_topics or None,
        data_dir=data_path,
    )
    existing_ids = load_warehouse_video_ids(data_path)

    qualifying = list(report["qualifying_posts"])
    unseen_qualifying: list[dict[str, Any]] = []
    already_in_warehouse = 0
    for post in qualifying:
        pid = str(post.get("post_id") or "").strip()
        if not pid:
            continue
        if pid in existing_ids or f"{platform}:{pid}" in existing_ids:
            already_in_warehouse += 1
            continue
        unseen_qualifying.append(post)

    cap = initial_backfill_max_videos(platform)
    to_ingest = unseen_qualifying[:cap]

    # Tier 2: Pre-Download Caption & Intent Batch Triage before downloading media files
    triage_skipped_count = 0
    should_triage = (
        run_caption_triage if run_caption_triage is not None else baseline_caption_triage_enabled()
    )
    if should_triage and to_ingest:
        if triage_fn is None:
            from feedcrawler.intelligence.predownload_triage import triage_predownload_candidates

            triage_fn = triage_predownload_candidates
        to_ingest, triage_dropped, _triage_meta = triage_fn(
            platform,
            to_ingest,
            channel_topics=channel_topics,
            channel_tier=channel_tier,
        )
        triage_skipped_count = len(triage_dropped)
    report["caption_triage_skipped_count"] = triage_skipped_count

    sample_by_id: dict[str, dict[str, Any]] = {}
    for entry in snapshot.get("sample_media_posts") or []:
        if isinstance(entry, dict) and entry.get("post_id") and entry.get("media_paths"):
            sample_by_id[str(entry["post_id"])] = entry

    ingested_from_samples = 0
    need_download: list[dict[str, Any]] = []
    for post in to_ingest:
        pid = str(post.get("post_id") or "")
        sample_entry = sample_by_id.get(pid)
        if sample_entry is not None:
            try:
                if _ingest_reused_sample_post(
                    post,
                    sample_entry,
                    platform=platform,
                    profile_url=profile_url,
                    handle=handle,
                    observed_at=observed_at,
                    data_dir=data_path,
                    warehouse_dir=warehouse_dir,
                    extract_audio=extract_audio,
                ):
                    ingested_from_samples += 1
                    continue
            except Exception as exc:
                LOGGER.warning(
                    "Sample reuse ingest failed for %s:%s (%s); will re-download",
                    platform,
                    pid,
                    type(exc).__name__,
                )
        need_download.append(post)

    downloaded_and_ingested = 0
    failed = 0
    if need_download:
        if download_batch_fn is not None:
            downloaded_and_ingested, failed = download_batch_fn(
                platform,
                profile_url,
                handle,
                need_download,
                data_dir=data_path,
                warehouse_dir=warehouse_dir,
                extract_audio=extract_audio,
                observed_at=observed_at,
            )
        elif platform in {"tiktok", "douyin"}:
            timeout_sec = int(os.environ.get("CRAWLER_TIMEOUT_SECONDS", "180") or "180")
            downloaded_and_ingested, failed = asyncio.run(
                _download_and_ingest_shortvideo_backfill(
                    platform,
                    profile_url,
                    handle,
                    need_download,
                    data_dir=data_path,
                    warehouse_dir=warehouse_dir,
                    extract_audio=extract_audio,
                    timeout_seconds=timeout_sec,
                )
            )
        elif platform in {"youtube", "bilibili"}:
            downloaded_and_ingested, failed = _download_and_ingest_longvideo_backfill(
                platform,
                profile_url,
                handle,
                need_download,
                observed_at=observed_at,
                data_dir=data_path,
                warehouse_dir=warehouse_dir,
                extract_audio=extract_audio,
            )

    now_iso = (
        (now or datetime.now(UTC))
        .astimezone(UTC)
        .isoformat(timespec="seconds")
        .replace("+00:00", "Z")
    )
    save_channel_baseline(
        profile_url,
        report,
        data_dir=data_path,
        initial_backfill_at=now_iso,
        account_quality=eff_aqs,
        account_topics=channel_topics or None,
    )
    if profile_url and failed == 0:
        record_crawl_cadence_results(
            [{"profile_url": profile_url, "returncode": 0, "skipped_cooldown": False}],
            data_dir=data_path,
            now=now,
        )

    post_ids_after = load_warehouse_video_ids(data_path)
    ingested_video_keys: list[str] = []
    for post in to_ingest:
        pid = str(post.get("post_id") or "").strip()
        if not pid:
            continue
        vkey = f"{platform}:{pid}"
        if (vkey in post_ids_after or pid in post_ids_after) and vkey not in existing_ids:
            ingested_video_keys.append(vkey)

    return {
        "profile_url": profile_url,
        "platform": platform,
        "metric": report.get("metric"),
        "baseline_median": report.get("baseline_median"),
        "threshold": report.get("threshold"),
        "effective_cutoff": report.get("effective_cutoff"),
        "scanned_count": report.get("scanned_count", 0),
        "baseline_sample_count": report.get("baseline_sample_count", 0),
        "qualifying_total": len(qualifying),
        "already_in_warehouse": already_in_warehouse,
        "ingested_from_samples": ingested_from_samples,
        "downloaded_and_ingested": downloaded_and_ingested,
        "ingested_total": ingested_from_samples + downloaded_and_ingested,
        "ingested_video_keys": ingested_video_keys,
        "failed": failed,
        "viral_breakout_count": report.get("viral_breakout_count", 0),
        "save_rescue_count": report.get("save_rescue_count", 0),
        "skipped_below_baseline": report.get("below_baseline_count", 0),
        "skipped_below_likes_floor": report.get("below_likes_floor_count", 0),
        "skipped_below_views_floor": report.get("below_views_floor_count", 0),
        "skipped_ads_suspect": report.get("ads_suspect_count", 0),
        "skipped_clickbait": report.get("clickbait_skipped_count", 0),
        "skipped_short_low_depth": report.get("short_low_depth_count", 0),
        "skipped_caption_triage": triage_skipped_count,
        "deferred_too_fresh": report.get("too_fresh_count", 0),
    }
