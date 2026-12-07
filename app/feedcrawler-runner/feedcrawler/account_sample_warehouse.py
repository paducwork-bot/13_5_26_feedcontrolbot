"""Stage account-survey sample posts and promote approved accounts' samples into Video Warehouse."""

from __future__ import annotations

import json
import logging
import re
import shutil
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from feedcrawler.account_deep_evidence import (
    AUDIO_EXTENSIONS,
    IMAGE_EXTENSIONS,
    VIDEO_EXTENSIONS,
)
from feedcrawler.config import runner_data_dir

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
) -> dict[str, int]:
    """Promote approved review sample bundles into Video Warehouse and clean up rejected ones."""
    base = pending_samples_dir(data_dir)
    if not base.is_dir():
        return {
            "checked": 0,
            "approved_reviews": 0,
            "ingested_videos": 0,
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
            "cleaned_reviews": 0,
            "pending_reviews": len(candidates),
        }

    statuses = response.get("statuses") if isinstance(response, dict) else {}
    if not isinstance(statuses, dict):
        statuses = {}

    from feedcrawler.warehouse import ingest_post

    approved_reviews = 0
    ingested_videos = 0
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
                    ingest_post(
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
                except Exception as exc:
                    all_ok = False
                    LOGGER.warning(
                        "Failed to promote sample %s/%s to warehouse (%s)",
                        rid,
                        post_entry.get("post_id"),
                        type(exc).__name__,
                    )
            if all_ok:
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
        "cleaned_reviews": cleaned_reviews,
        "pending_reviews": pending_reviews,
    }
