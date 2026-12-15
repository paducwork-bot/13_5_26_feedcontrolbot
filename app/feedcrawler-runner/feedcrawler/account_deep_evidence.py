"""Level 2 channel profile extraction and bounded deep video inspection."""

from __future__ import annotations

import asyncio
import logging
import os
import re
import shutil
import subprocess
import tempfile
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from feedcrawler.media_quality import (
    build_low_quality_warning,
    needs_quality_warning,
    notify_low_video_quality,
    probe_video_quality,
    yt_dlp_video_format_options,
)

LOGGER = logging.getLogger(__name__)

VALID_CREATOR_TYPES = ("individual", "brand_or_org", "aggregator_or_faceless", "unknown")
VALID_CREATOR_GENDERS = ("male", "female", "mixed", "n_a", "unknown")
VALID_CREATOR_AGE_GROUPS = ("teen", "young_adult", "adult", "mature", "n_a", "unknown")
VALID_COMMERCIAL_INTENTS = ("pure_content", "mixed_monetized", "hard_sell", "unknown")
VALID_AUDIENCE_GENDERS = ("all", "female", "male", "unknown")
VALID_AUDIENCE_AGE_GROUPS = (
    "kids",
    "teen",
    "young_adult",
    "adult",
    "mature",
    "general",
    "unknown",
)
VALID_CONFIDENCE_LEVELS = ("high", "medium", "low")

DEFAULT_DEEP_SAMPLE_VIDEOS = 4
MAX_FRAMES_PER_VIDEO = 2
MAX_TOTAL_FRAMES = 8
MAX_ASR_CLIP_SECONDS = 180
MAX_LONGVIDEO_DOWNLOAD_SECONDS = 600
SAMPLE_DOWNLOAD_TIMEOUT_SECONDS = 120
DEFAULT_SAMPLE_MAX_MEDIA_BYTES = 512 * 1024 * 1024
VIDEO_EXTENSIONS = {".mp4", ".mov", ".m4v", ".webm", ".mkv"}
IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
AUDIO_EXTENSIONS = {".mp3", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".flac"}
SAMPLE_MEDIA_EXTENSIONS = VIDEO_EXTENSIONS | IMAGE_EXTENSIONS
MAX_SAMPLE_ALBUM_FILES = 10

SAMPLE_REASON_LABELS = {
    "shared": "Shared post",
    "newest": "Latest post",
    "top_views": "Most viewed",
    "top_saves": "Most saved",
    "top_engagement": "Top engagement",
    "representative": "Representative post",
}


def deep_sample_limit() -> int:
    raw = os.environ.get("ACCOUNT_DEEP_SAMPLE_VIDEOS", str(DEFAULT_DEEP_SAMPLE_VIDEOS)).strip()
    try:
        value = int(raw)
    except ValueError:
        return DEFAULT_DEEP_SAMPLE_VIDEOS
    return max(0, min(value, 5))


def sample_max_media_bytes() -> int:
    raw = os.environ.get("ACCOUNT_SAMPLE_MAX_BYTES", str(DEFAULT_SAMPLE_MAX_MEDIA_BYTES)).strip()
    try:
        value = int(raw)
    except ValueError:
        return DEFAULT_SAMPLE_MAX_MEDIA_BYTES
    return max(16 * 1024 * 1024, value)


def _sample_cookiefile(platform: str) -> str | None:
    candidates: list[str | None] = []
    if str(platform or "").strip().lower() == "bilibili":
        candidates.append(os.environ.get("BILIBILI_COOKIES_FILE"))
    candidates.append(os.environ.get("YT_DLP_COOKIES_FILE"))
    for raw in candidates:
        text = str(raw or "").strip()
        if text and os.path.isfile(text):
            return text
    return None


def _safe_http_url(value: object, max_len: int = 500) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    if not cleaned or len(cleaned) > max_len:
        return None
    try:
        parsed = urlsplit(cleaned)
    except ValueError:
        return None
    if (
        parsed.scheme not in {"https", "http"}
        or not parsed.netloc
        or parsed.username
        or parsed.password
    ):
        return None
    return cleaned


def _clean_text(value: object, max_len: int = 2000) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = re.sub(r"[ \t]+", " ", value).strip()
    if not cleaned:
        return None
    return cleaned[:max_len]


def _safe_nonneg_int(value: object) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int) and value >= 0:
        return value
    if isinstance(value, float) and value >= 0:
        return int(value)
    return None


def extract_shortvideo_profile_facts(author: Any, platform: str) -> dict[str, Any]:
    """Extract safe, public profile metadata from a parsed TikTok/Douyin Author."""
    stats = getattr(author, "stats", None)
    raw = getattr(author, "raw", None)
    raw_dict = raw if isinstance(raw, dict) else {}

    bio = _clean_text(getattr(author, "signature", None) or raw_dict.get("signature"), 2000)
    verified_attr = getattr(author, "verified", None)
    verified = bool(verified_attr) if isinstance(verified_attr, bool) else None
    content_count = _safe_nonneg_int(getattr(stats, "content_count", None)) if stats else None
    following_count = _safe_nonneg_int(getattr(stats, "following_count", None)) if stats else None

    avatar = getattr(author, "avatar", None)
    avatar_url = None
    if avatar is not None:
        avatar_url = _safe_http_url(getattr(avatar, "url", None), 1000)
        if not avatar_url:
            candidates = getattr(avatar, "urls", None) or getattr(avatar, "url_list", None) or []
            for item in candidates:
                avatar_url = _safe_http_url(item, 1000)
                if avatar_url:
                    break

    bio_link = None
    verify_reason = None
    region = None
    is_commercial = None
    public_gender = None
    public_age = None

    if platform == "tiktok":
        bio_link_node = raw_dict.get("bioLink")
        if isinstance(bio_link_node, dict):
            bio_link = _safe_http_url(bio_link_node.get("link"), 500)
        elif isinstance(bio_link_node, str):
            bio_link = _safe_http_url(bio_link_node, 500)
        region = _clean_text(raw_dict.get("region") or raw_dict.get("language"), 120)
        commerce = raw_dict.get("commerceUserInfo")
        if raw_dict.get("ttSeller") is True or (
            isinstance(commerce, dict) and commerce.get("commerceUser") is True
        ):
            is_commercial = True
        elif raw_dict.get("ttSeller") is False or (
            isinstance(commerce, dict) and commerce.get("commerceUser") is False
        ):
            is_commercial = False
    elif platform == "douyin":
        enterprise = _clean_text(raw_dict.get("enterprise_verify_reason"), 300)
        custom = _clean_text(raw_dict.get("custom_verify"), 300)
        verify_reason = enterprise or custom
        if enterprise or raw_dict.get("with_commerce_entry") is True:
            is_commercial = True
        raw_region = raw_dict.get("ip_location") or raw_dict.get("province") or raw_dict.get("city")
        if isinstance(raw_region, str):
            raw_region = re.sub(r"^IP属地[：:]\s*", "", raw_region.strip())
        region = _clean_text(raw_region, 120)
        raw_gender = raw_dict.get("gender")
        if raw_gender == 1:
            public_gender = "male"
        elif raw_gender == 2:
            public_gender = "female"
        raw_age = _safe_nonneg_int(raw_dict.get("user_age"))
        if raw_age is not None and 5 <= raw_age <= 120:
            public_age = raw_age

    return {
        "bio": bio,
        "bio_link": bio_link,
        "verified": verified,
        "verify_reason": verify_reason,
        "content_count": content_count,
        "following_count": following_count,
        "region": region,
        "is_commercial": is_commercial,
        "public_gender": public_gender,
        "public_age": public_age,
        "avatar_url": avatar_url,
    }


def extract_shortvideo_post_record(content: Any, profile_url: str) -> dict[str, Any]:
    """Extract full caption, hashtags, duration, saves, music, and format from a Content object."""
    stats = getattr(content, "stats", None)
    full_caption = (getattr(content, "description", None) or getattr(content, "title", None) or "")[
        :6000
    ]
    raw_tags = getattr(content, "tags", None) or []
    tags = list(
        dict.fromkeys(
            str(tag).strip().lstrip("#")[:100]
            for tag in raw_tags
            if isinstance(tag, str) and tag.strip()
        )
    )[:30]
    raw_kind = getattr(content, "kind", None)
    kind_val = getattr(raw_kind, "value", raw_kind)
    kind = kind_val if kind_val in {"video", "image_album"} else "unknown"

    duration_ms = _safe_nonneg_int(getattr(content, "duration_ms", None))
    music = getattr(content, "music", None)
    music_title = _clean_text(getattr(music, "title", None), 300) if music else None
    is_original_sound = None
    if music is not None:
        orig_flag = getattr(music, "is_original", None)
        if isinstance(orig_flag, bool):
            is_original_sound = orig_flag
        elif music_title:
            lowered = music_title.lower()
            if any(
                marker in lowered
                for marker in ("original sound", "nhạc nền", "âm thanh gốc", "原声", "创作的原声")
            ):
                is_original_sound = True

    location = _clean_text(getattr(content, "location", None), 200)
    created_at = getattr(content, "created_at", None)
    return {
        "post_id": str(content.content_id),
        "post_url": getattr(content, "web_url", None)
        or f"{profile_url}/video/{content.content_id}",
        "published_at": created_at.isoformat() if created_at else None,
        "caption": full_caption,
        "views": _safe_nonneg_int(getattr(stats, "play_count", None)) if stats else None,
        "likes": _safe_nonneg_int(getattr(stats, "digg_count", None)) if stats else None,
        "shares": _safe_nonneg_int(getattr(stats, "share_count", None)) if stats else None,
        "comments": _safe_nonneg_int(getattr(stats, "comment_count", None)) if stats else None,
        "collects": _safe_nonneg_int(getattr(stats, "collect_count", None)) if stats else None,
        "kind": kind,
        "duration_ms": duration_ms,
        "tags": tags,
        "music_title": music_title,
        "is_original_sound": is_original_sound,
        "location": location,
    }


def extract_longvideo_profile_facts(info: dict[str, Any], platform: str) -> dict[str, Any]:
    """Extract safe channel metadata from yt-dlp info dicts for YouTube/Bilibili."""
    bio = _clean_text(info.get("description"), 2000)
    verified_raw = info.get("channel_is_verified")
    verified = bool(verified_raw) if isinstance(verified_raw, bool) else None
    content_count = _safe_nonneg_int(info.get("playlist_count"))
    avatar_url = None
    for thumb in reversed(info.get("thumbnails") or []):
        if isinstance(thumb, dict):
            avatar_url = _safe_http_url(thumb.get("url"), 1000)
            if avatar_url:
                break
    return {
        "bio": bio,
        "bio_link": None,
        "verified": verified,
        "verify_reason": None,
        "content_count": content_count,
        "following_count": None,
        "region": None,
        "is_commercial": None,
        "public_gender": None,
        "public_age": None,
        "avatar_url": avatar_url,
    }


def _median(values: list[float | int]) -> float | None:
    if not values:
        return None
    ordered = sorted(float(v) for v in values)
    mid = len(ordered) // 2
    if len(ordered) % 2 == 1:
        return ordered[mid]
    return (ordered[mid - 1] + ordered[mid]) / 2.0


def compute_post_stats_summary(posts: list[dict[str, Any]]) -> dict[str, float | int | None]:
    """Compute compact channel-level statistics from observed posts."""
    views = [p["views"] for p in posts if isinstance(p.get("views"), int)]
    likes = [p["likes"] for p in posts if isinstance(p.get("likes"), int)]
    collects = [p["collects"] for p in posts if isinstance(p.get("collects"), int)]
    shares = [p["shares"] for p in posts if isinstance(p.get("shares"), int)]
    comments = [p["comments"] for p in posts if isinstance(p.get("comments"), int)]
    durations = [
        p["duration_ms"] / 1000.0
        for p in posts
        if isinstance(p.get("duration_ms"), int) and p["duration_ms"] > 0
    ]
    orig_flags = [
        p["is_original_sound"] for p in posts if isinstance(p.get("is_original_sound"), bool)
    ]
    save_rates = [
        (p["collects"] / p["views"]) * 100.0
        for p in posts
        if isinstance(p.get("collects"), int) and isinstance(p.get("views"), int) and p["views"] > 0
    ]

    dates: list[datetime] = []
    for p in posts:
        raw_dt = p.get("published_at")
        if isinstance(raw_dt, str):
            try:
                dates.append(datetime.fromisoformat(raw_dt.replace("Z", "+00:00")))
            except ValueError:
                pass
    posts_per_week = None
    if len(dates) >= 2:
        span_days = (max(dates) - min(dates)).total_seconds() / 86400.0
        if span_days >= 1.0:
            posts_per_week = round(len(dates) / (span_days / 7.0), 2)

    med_save_rate = _median(save_rates)
    med_dur = _median(durations)
    return {
        "post_count": len(posts),
        "video_count": sum(1 for p in posts if p.get("kind") == "video"),
        "album_count": sum(1 for p in posts if p.get("kind") == "image_album"),
        "median_duration_sec": round(med_dur, 1) if med_dur is not None else None,
        "median_views": round(_median(views), 1) if views else None,
        "median_likes": round(_median(likes), 1) if likes else None,
        "median_collects": round(_median(collects), 1) if collects else None,
        "median_shares": round(_median(shares), 1) if shares else None,
        "median_comments": round(_median(comments), 1) if comments else None,
        "collect_per_view_pct": round(med_save_rate, 2) if med_save_rate is not None else None,
        "original_sound_ratio": (
            round(sum(1 for flag in orig_flags if flag) / len(orig_flags), 2)
            if orig_flags
            else None
        ),
        "posts_per_week": posts_per_week,
    }


def sample_reason_label(reason: str | None) -> str:
    return SAMPLE_REASON_LABELS.get(str(reason or ""), SAMPLE_REASON_LABELS["representative"])


def select_sample_posts_with_reasons(
    posts: list[dict[str, Any]],
    *,
    shared_post_id: str | None = None,
    max_samples: int = DEFAULT_DEEP_SAMPLE_VIDEOS,
) -> list[tuple[dict[str, Any], str]]:
    """Select up to max_samples representative posts with reason tags.

    Order: shared post (if provided), newest, top-viewed, top-saved/top-engagement,
    then remaining top-engagement/newest posts up to max_samples.
    """
    if max_samples <= 0 or not posts:
        return []
    selected: list[tuple[dict[str, Any], str]] = []
    seen_ids: set[str] = set()

    def _add(post: dict[str, Any] | None, reason: str) -> bool:
        if not post or len(selected) >= max_samples:
            return False
        pid = str(post.get("post_id") or "")
        if not pid or pid in seen_ids:
            return False
        seen_ids.add(pid)
        selected.append((post, reason))
        return True

    if shared_post_id:
        for post in posts:
            if str(post.get("post_id")) == str(shared_post_id):
                _add(post, "shared")
                break

    by_date = sorted(posts, key=lambda p: p.get("published_at") or "", reverse=True)
    if by_date:
        _add(by_date[0], "newest")

    by_views = sorted(
        posts,
        key=lambda p: (p.get("views") or -1, p.get("likes") or -1, p.get("published_at") or ""),
        reverse=True,
    )
    for post in by_views:
        if _add(post, "top_views"):
            break

    remaining = [p for p in posts if str(p.get("post_id") or "") not in seen_ids]
    if remaining and len(selected) < max_samples:
        has_saves = any(isinstance(p.get("collects"), int) and p["collects"] > 0 for p in remaining)
        if has_saves:
            by_saves = sorted(
                remaining,
                key=lambda p: (
                    p.get("collects") or -1,
                    p.get("likes") or -1,
                    p.get("views") or -1,
                    p.get("published_at") or "",
                ),
                reverse=True,
            )
            _add(by_saves[0], "top_saves")
        else:
            has_engagement = any(
                (isinstance(p.get("likes"), int) and p["likes"] > 0)
                or (isinstance(p.get("comments"), int) and p["comments"] > 0)
                or (isinstance(p.get("shares"), int) and p["shares"] > 0)
                for p in remaining
            )
            if has_engagement:
                by_interaction = sorted(
                    remaining,
                    key=lambda p: (
                        p.get("likes") or -1,
                        p.get("comments") or -1,
                        p.get("shares") or -1,
                        p.get("views") or -1,
                        p.get("published_at") or "",
                    ),
                    reverse=True,
                )
                _add(by_interaction[0], "top_engagement")

    for post in by_views:
        if len(selected) >= max_samples:
            break
        _add(post, "representative")

    for post in by_date:
        if len(selected) >= max_samples:
            break
        _add(post, "representative")

    return selected


def select_sample_posts(
    posts: list[dict[str, Any]],
    *,
    shared_post_id: str | None = None,
    max_samples: int = DEFAULT_DEEP_SAMPLE_VIDEOS,
) -> list[dict[str, Any]]:
    """Select up to max_samples posts: shared, newest, top-viewed, top-saved/engaged."""
    return [
        post
        for post, _ in select_sample_posts_with_reasons(
            posts, shared_post_id=shared_post_id, max_samples=max_samples
        )
    ]


_LIVE_SLIDE_STEM_RE = re.compile(r"^(?:image|img|photo|slide|live)[_-]?\d+$", re.IGNORECASE)


def is_album_media_set(images: list[Path], videos: list[Path]) -> bool:
    """Return True for photo albums or live-photo albums (images paired with live clips)."""
    if not images:
        return False
    if not videos:
        return True
    img_stems = {p.stem.strip().lower() for p in images}
    return all(
        v.stem.strip().lower() in img_stems or bool(_LIVE_SLIDE_STEM_RE.match(v.stem.strip()))
        for v in videos
    )


def _stage_sample_media(
    media_paths: list[Path],
    media_dir: Path | None,
    post_id: str,
    subtitle_dir: Path | None = None,
) -> list[Path]:
    """Copy downloaded sample media and optional subtitle sidecars for preview/promotion."""
    if media_dir is None or not media_paths:
        return []
    safe_pid = re.sub(r"[^A-Za-z0-9_-]+", "_", str(post_id or "post"))[:80] or "post"
    post_dir = media_dir / safe_pid
    videos = [
        p
        for p in media_paths
        if p.is_file() and p.suffix.lower() in VIDEO_EXTENSIONS and p.stat().st_size > 0
    ]
    images = [
        p
        for p in media_paths
        if p.is_file() and p.suffix.lower() in IMAGE_EXTENSIONS and p.stat().st_size > 0
    ]
    is_album = is_album_media_set(images, videos)
    if is_album:
        selected_images = images[:MAX_SAMPLE_ALBUM_FILES]
        selected_stems = {p.stem.strip().lower() for p in selected_images}
        paired_live_videos = [v for v in videos if v.stem.strip().lower() in selected_stems]
        candidates = [*selected_images, *paired_live_videos]
    else:
        candidates = videos[:1]
    if not candidates:
        return []
    post_dir.mkdir(parents=True, exist_ok=True)
    staged: list[Path] = []
    used_names: set[str] = set()
    for idx, src in enumerate(candidates, start=1):
        # Preserve paired slide filenames (e.g. image-01.webp + image-01.mp4) on albums
        # so warehouse ingestion pairs each live_video clip with its exact still slide.
        if is_album and src.name not in used_names:
            dest_name = src.name
        else:
            dest_name = f"{idx:02d}_{src.name}"
        used_names.add(dest_name)
        dest = post_dir / dest_name
        try:
            shutil.copy2(src, dest)
            if dest.is_file() and dest.stat().st_size > 0:
                staged.append(dest)
        except OSError:
            continue
    if staged and subtitle_dir is not None and subtitle_dir.is_dir():
        sidecar_exts = {".vtt", ".srt"} | (AUDIO_EXTENSIONS if is_album else set())
        for sub in sorted(subtitle_dir.glob("*")):
            if (
                sub.is_file()
                and (sub.suffix.lower() in sidecar_exts or sub.name == "subtitles.json")
                and sub.stat().st_size > 0
            ):
                try:
                    shutil.copy2(sub, post_dir / sub.name)
                except OSError:
                    continue
    return staged


def _extract_bounded_audio_clip(
    video_path: Path, audio_path: Path, max_seconds: int = MAX_ASR_CLIP_SECONDS
) -> Path | None:
    """Extract an AAC audio clip capped to max_seconds for fast local Whisper ASR."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg or not video_path.is_file():
        return None
    audio_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        proc = subprocess.run(
            [
                ffmpeg,
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-t",
                str(max_seconds),
                "-i",
                str(video_path),
                "-vn",
                "-ac",
                "1",
                "-ar",
                "16000",
                "-c:a",
                "aac",
                "-b:a",
                "64k",
                str(audio_path),
            ],
            capture_output=True,
            text=True,
            timeout=90,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if proc.returncode == 0 and audio_path.is_file() and audio_path.stat().st_size > 0:
        return audio_path
    return None


def _transcribe_audio_local(audio_path: Path) -> str:
    """Transcribe local audio via mlx-whisper when available; returns empty string on failure."""
    try:
        from feedcrawler.asr_filter import sanitize_asr_segments
        from feedcrawler.warehouse import DEFAULT_WHISPER_MODEL, _default_mlx_transcribe

        model = os.environ.get("WHISPER_MODEL", "").strip() or DEFAULT_WHISPER_MODEL
        result = _default_mlx_transcribe(audio_path, model) or {}
        raw_segs = [s for s in (result.get("segments") or []) if isinstance(s, dict)]
        vad_meta = result.get("vad") if isinstance(result.get("vad"), dict) else {}
        dur = vad_meta.get("audio_duration_sec")
        if not raw_segs:
            raw_text = re.sub(r"\s+", " ", str(result.get("text") or "")).strip()
            if not raw_text:
                return ""
            raw_segs = [{"start": 0.0, "end": float(dur) if dur else 5.0, "text": raw_text}]
        clean = sanitize_asr_segments(raw_segs, duration_sec=float(dur) if dur else None)
        text = " ".join(str(s.get("text") or "").strip() for s in clean.segments)
        return re.sub(r"\s+", " ", text).strip()
    except Exception as exc:
        LOGGER.debug(
            "Local ASR unavailable or failed for %s: %s", audio_path.name, type(exc).__name__
        )
        return ""


def _read_best_subtitle_text(subtitle_dir: Path) -> str:
    """Parse the richest non-translated .vtt/.srt subtitle file in subtitle_dir into plain text."""
    from feedcrawler.warehouse import load_bundle_subtitle_sources, subtitle_to_script_text

    sub_sources = load_bundle_subtitle_sources(subtitle_dir)
    all_candidates = sorted(
        p for p in subtitle_dir.glob("*") if p.is_file() and p.suffix.lower() in {".vtt", ".srt"}
    )
    original_candidates = [
        p for p in all_candidates if sub_sources.get(p.name) != "platform_translated"
    ]
    candidates = original_candidates or all_candidates
    best = ""
    for path in candidates:
        try:
            text = subtitle_to_script_text(path.read_text(encoding="utf-8", errors="replace"))
        except OSError:
            continue
        if len(text) > len(best):
            best = text
    return best.strip()


def _dedupe_ocr_lines(ocr_results: list[dict[str, Any]]) -> str:
    seen: set[str] = set()
    lines: list[str] = []
    for entry in ocr_results:
        for raw_line in entry.get("lines") or []:
            cleaned = re.sub(r"\s+", " ", str(raw_line or "")).strip()
            if len(cleaned) < 2:
                continue
            key = cleaned.lower()
            if key in seen:
                continue
            seen.add(key)
            lines.append(cleaned)
    return " | ".join(lines)[:1500]


def extract_video_sample_evidence(
    media_paths: list[Path],
    *,
    post_id: str,
    duration_sec: float | None,
    frames_dir: Path,
    existing_transcript: str = "",
    existing_source: str | None = None,
) -> dict[str, Any]:
    """Extract keyframes, Apple Vision OCR, and spoken transcript from downloaded sample media."""
    from feedcrawler.intelligence.evidence import extract_frames_at_points, run_apple_vision_ocr

    frames_dir.mkdir(parents=True, exist_ok=True)
    videos = [p for p in media_paths if p.is_file() and p.suffix.lower() in VIDEO_EXTENSIONS]
    images = [p for p in media_paths if p.is_file() and p.suffix.lower() in IMAGE_EXTENSIONS]

    frame_paths: list[Path] = []
    ocr_excerpt = ""
    transcript = existing_transcript.strip()
    transcript_source = existing_source if transcript else None

    if videos and not is_album_media_set(images, videos):
        video_path = videos[0]
        dur = float(duration_sec) if duration_sec and duration_sec > 0 else 12.0
        t1 = round(max(0.5, min(dur * 0.15, max(0.5, dur - 0.5))), 2)
        t2 = round(max(t1 + 0.5, min(dur * 0.55, max(0.8, dur - 0.3))), 2)
        points = [(f"{post_id}_f1", t1)]
        if dur >= 2.5 and abs(t2 - t1) >= 0.6:
            points.append((f"{post_id}_f2", t2))
        extracted = extract_frames_at_points(video_path, frames_dir, points[:MAX_FRAMES_PER_VIDEO])
        frame_paths = [Path(item["path"]) for item in extracted if Path(item["path"]).is_file()]

        if len(transcript) < 30:
            with tempfile.TemporaryDirectory(prefix="fc_asr_") as tmp_audio_dir:
                clip = _extract_bounded_audio_clip(
                    video_path, Path(tmp_audio_dir) / f"{post_id}.m4a", MAX_ASR_CLIP_SECONDS
                )
                if clip is not None:
                    spoken = _transcribe_audio_local(clip)
                    if spoken:
                        transcript = spoken
                        transcript_source = "mlx_whisper"
                    elif not transcript_source:
                        transcript_source = "none"
    elif images:
        for idx, img in enumerate(images[:MAX_FRAMES_PER_VIDEO], start=1):
            dest = frames_dir / f"{post_id}_img{idx}{img.suffix.lower()}"
            try:
                shutil.copy2(img, dest)
                if dest.is_file() and dest.stat().st_size <= 2 * 1024 * 1024:
                    frame_paths.append(dest)
            except OSError:
                continue

    if frame_paths:
        try:
            ocr_results = run_apple_vision_ocr(frame_paths)
            ocr_excerpt = _dedupe_ocr_lines(ocr_results)
        except Exception as exc:
            LOGGER.debug("Apple Vision OCR skipped/failed for %s: %s", post_id, type(exc).__name__)

    return {
        "frame_paths": frame_paths,
        "ocr_excerpt": ocr_excerpt or None,
        "transcript_excerpt": transcript[:2500] if transcript else None,
        "transcript_source": transcript_source,
    }


def _safe_sample_error(exc: BaseException) -> str:
    if isinstance(exc, (TimeoutError, asyncio.TimeoutError)):
        return "TimeoutError"
    if type(exc).__name__ == "CrawlError":
        code = str(exc).strip()
        if code and "://" not in code:
            return code[:100]
    return type(exc).__name__


async def inspect_shortvideo_samples(
    client: Any,
    posts: list[dict[str, Any]],
    *,
    shared_post_id: str | None = None,
    shared_detail: Any = None,
    shared_subtitle_tracks: list[Any] | None = None,
    fallback_details: dict[str, Any] | None = None,
    max_samples: int | None = None,
    frames_dir: Path,
    media_dir: Path | None = None,
    profile_url: str = "",
    alert_chat_id: str | None = None,
) -> dict[str, Any]:
    """Download & inspect up to max_samples TikTok/Douyin posts while DirectClient is open."""
    limit = deep_sample_limit() if max_samples is None else max(0, min(max_samples, 5))
    targets = select_sample_posts_with_reasons(
        posts, shared_post_id=shared_post_id, max_samples=limit
    )
    if not targets:
        return {
            "evidence_depth": "metadata_only",
            "inspected_video_count": 0,
            "sample_frame_paths": [],
            "sample_media_posts": [],
        }

    all_frames: list[Path] = []
    sample_media_posts: list[dict[str, Any]] = []
    inspected_deep = 0
    inspected_subtitles = 0

    for post, reason in targets:
        pid = str(post["post_id"])
        post["_sample_reason"] = reason
        staged_media: list[Path] = []
        sample_error: str | None = None
        with tempfile.TemporaryDirectory(prefix=f"fc_sample_{pid}_") as tmp_dir_str:
            tmp_dir = Path(tmp_dir_str)
            used_fallback_detail = False
            try:
                if (
                    shared_detail is not None
                    and str(getattr(shared_detail, "content_id", "")) == pid
                ):
                    detail = shared_detail
                    if shared_subtitle_tracks is not None:
                        client.subtitle_tracks = shared_subtitle_tracks
                        client.subtitle_extraction_error = None
                else:
                    detail = await asyncio.wait_for(client.content(pid), timeout=35)
            except Exception as exc:
                err_code = _safe_sample_error(exc)
                fallback = (fallback_details or {}).get(pid)
                if (
                    fallback is not None
                    and not getattr(fallback, "is_private", False)
                    and not getattr(fallback, "is_deleted", False)
                ):
                    detail = fallback
                    used_fallback_detail = True
                    LOGGER.warning(
                        "Sample detail failed for %s (%s); using profile post media fallback",
                        pid,
                        err_code,
                    )
                else:
                    LOGGER.warning("Sample detail skipped for %s (%s)", pid, err_code)
                    sample_media_posts.append(
                        {"post_id": pid, "reason": reason, "media_paths": [], "error": err_code}
                    )
                    continue

            subtitle_text = ""
            if not used_fallback_detail:
                try:
                    await asyncio.wait_for(client.download_subtitles(tmp_dir), timeout=25)
                    subtitle_text = _read_best_subtitle_text(tmp_dir)
                except Exception as exc:
                    LOGGER.debug("Sample subtitles skipped for %s: %s", pid, type(exc).__name__)

            media_paths: list[Path] = []
            sample_quality: dict[str, Any] | None = None
            sample_low_quality_warning: str | None = None
            try:
                downloaded_names = await asyncio.wait_for(
                    client.download(detail, tmp_dir),
                    timeout=SAMPLE_DOWNLOAD_TIMEOUT_SECONDS,
                )
                media_paths = [
                    tmp_dir / name for name in downloaded_names if (tmp_dir / name).is_file()
                ]
                raw_q = getattr(client, "last_video_quality", None)
                raw_w = getattr(client, "last_low_quality_warning", None)
                if isinstance(raw_q, dict):
                    sample_quality = raw_q
                if isinstance(raw_w, str) and raw_w:
                    sample_low_quality_warning = raw_w
            except Exception as exc:
                sample_error = _safe_sample_error(exc)
                LOGGER.warning("Sample media download skipped for %s (%s)", pid, sample_error)

            if media_paths and sample_quality is None:
                vids = [p for p in media_paths if p.suffix.lower() in VIDEO_EXTENSIONS]
                if vids:
                    probed = probe_video_quality(vids[0])
                    if probed is not None:
                        sample_quality = probed
                        if needs_quality_warning(probed):
                            sample_low_quality_warning = build_low_quality_warning(
                                platform=str(getattr(client, "platform", "") or ""),
                                quality=probed,
                            )

            if sample_quality is not None:
                post["_video_quality"] = sample_quality
            if sample_low_quality_warning:
                post["_low_quality_warning"] = sample_low_quality_warning
                if (
                    alert_chat_id
                    or os.environ.get("QUALITY_ALERT_CHAT_ID")
                    or os.environ.get("ADMIN_USER_ID")
                ):
                    notify_low_video_quality(
                        platform=str(getattr(client, "platform", "") or ""),
                        post_id=pid,
                        quality=sample_quality or {},
                        warning_text=sample_low_quality_warning,
                        post_url=str(post.get("post_url") or ""),
                        profile_url=profile_url,
                        context="account sample",
                        chat_id=alert_chat_id,
                    )

            duration_sec = (
                (post.get("duration_ms") or 0) / 1000.0
                if isinstance(post.get("duration_ms"), int) and post.get("duration_ms")
                else None
            )
            if media_paths:
                staged_media = _stage_sample_media(
                    media_paths, media_dir, pid, subtitle_dir=tmp_dir
                )
                evidence = extract_video_sample_evidence(
                    media_paths,
                    post_id=pid,
                    duration_sec=duration_sec,
                    frames_dir=frames_dir,
                    existing_transcript=subtitle_text,
                    existing_source="platform_subtitle" if subtitle_text else None,
                )
                if evidence["transcript_excerpt"]:
                    post["transcript_excerpt"] = evidence["transcript_excerpt"]
                    post["transcript_source"] = evidence["transcript_source"]
                elif evidence["transcript_source"]:
                    post["transcript_source"] = evidence["transcript_source"]
                if evidence["ocr_excerpt"]:
                    post["ocr_excerpt"] = evidence["ocr_excerpt"]
                if evidence["frame_paths"]:
                    post["_sample_frames"] = [p.name for p in evidence["frame_paths"]]
                    all_frames.extend(evidence["frame_paths"])
                if (
                    evidence["frame_paths"]
                    or evidence["transcript_excerpt"]
                    or evidence["ocr_excerpt"]
                ):
                    inspected_deep += 1
            elif subtitle_text:
                post["transcript_excerpt"] = subtitle_text[:2500]
                post["transcript_source"] = "platform_subtitle"
                inspected_subtitles += 1
        entry: dict[str, Any] = {
            "post_id": pid,
            "reason": reason,
            "media_paths": [str(p) for p in staged_media],
        }
        if sample_quality is not None:
            entry["quality"] = sample_quality
        if sample_low_quality_warning:
            entry["low_quality_warning"] = sample_low_quality_warning
        if not staged_media and sample_error:
            entry["error"] = sample_error
        sample_media_posts.append(entry)

    if inspected_deep > 0:
        depth = "deep_video_sample"
    elif inspected_subtitles > 0:
        depth = "subtitles_sample"
    else:
        depth = "metadata_only"

    return {
        "evidence_depth": depth,
        "inspected_video_count": inspected_deep + inspected_subtitles,
        "sample_frame_paths": [str(p) for p in all_frames[:MAX_TOTAL_FRAMES]],
        "sample_media_posts": sample_media_posts,
    }


def inspect_longvideo_samples(
    posts: list[dict[str, Any]],
    platform: str,
    *,
    shared_post_id: str | None = None,
    max_samples: int | None = None,
    frames_dir: Path,
    media_dir: Path | None = None,
    profile_url: str = "",
    alert_chat_id: str | None = None,
) -> dict[str, Any]:
    """Inspect up to max_samples YouTube/Bilibili posts via yt-dlp subtitles + bounded media."""
    import yt_dlp

    limit = deep_sample_limit() if max_samples is None else max(0, min(max_samples, 5))
    targets = select_sample_posts_with_reasons(
        posts, shared_post_id=shared_post_id, max_samples=limit
    )
    if not targets:
        return {
            "evidence_depth": "metadata_only",
            "inspected_video_count": 0,
            "sample_frame_paths": [],
            "sample_media_posts": [],
        }

    class _QuietLogger:
        def debug(self, msg):
            pass

        def warning(self, msg):
            pass

        def error(self, msg):
            pass

    all_frames: list[Path] = []
    sample_media_posts: list[dict[str, Any]] = []
    inspected_deep = 0
    inspected_subtitles = 0

    for post, reason in targets:
        pid = str(post["post_id"])
        post["_sample_reason"] = reason
        url = str(post["post_url"])
        staged_media: list[Path] = []
        duration_sec = (
            (post.get("duration_ms") or 0) / 1000.0
            if isinstance(post.get("duration_ms"), int) and post.get("duration_ms")
            else None
        )
        with tempfile.TemporaryDirectory(prefix=f"fc_long_{pid}_") as tmp_dir_str:
            tmp_dir = Path(tmp_dir_str)
            subtitle_text = ""
            sub_opts = {
                "skip_download": True,
                "writesubtitles": True,
                "writeautomaticsub": True,
                "subtitleslangs": ["vi", "en", "zh-Hans", "zh", "zh-CN"],
                "subtitlesformat": "vtt/srt/best",
                "outtmpl": str(tmp_dir / "%(id)s.%(ext)s"),
                "quiet": True,
                "logger": _QuietLogger(),
                "socket_timeout": 15,
                "retries": 1,
                "cachedir": False,
                "js_runtimes": {"node": {}},
            }
            try:
                with yt_dlp.YoutubeDL(sub_opts) as ydl:
                    ydl.download([url])
                subtitle_text = _read_best_subtitle_text(tmp_dir)
            except Exception as exc:
                LOGGER.debug("Longvideo subtitles skipped for %s: %s", pid, type(exc).__name__)

            media_paths: list[Path] = []
            sample_error: str | None = None
            sample_quality: dict[str, Any] | None = None
            sample_low_quality_warning: str | None = None
            cookiefile = _sample_cookiefile(platform)
            if duration_sec is None or duration_sec <= MAX_LONGVIDEO_DOWNLOAD_SECONDS:
                formats, format_sort = yt_dlp_video_format_options()
                dl_opts: dict[str, Any] = {
                    "format": formats,
                    "format_sort": format_sort,
                    "merge_output_format": "mp4",
                    "max_filesize": sample_max_media_bytes(),
                    "outtmpl": str(tmp_dir / "media_%(id)s.%(ext)s"),
                    "quiet": True,
                    "logger": _QuietLogger(),
                    "socket_timeout": 20,
                    "retries": 1,
                    "cachedir": False,
                    "js_runtimes": {"node": {}},
                }
                if cookiefile:
                    dl_opts["cookiefile"] = cookiefile
                try:
                    with yt_dlp.YoutubeDL(dl_opts) as ydl:
                        ydl.download([url])
                    media_paths = [
                        p
                        for p in sorted(tmp_dir.glob("media_*"))
                        if p.is_file() and p.suffix.lower() in VIDEO_EXTENSIONS
                    ]
                except Exception as exc:
                    sample_error = _safe_sample_error(exc)
                    LOGGER.warning("Longvideo download skipped for %s (%s)", pid, sample_error)
            else:
                sample_error = "longvideo_duration_limit"

            if media_paths:
                sample_quality = probe_video_quality(media_paths[0])
                if sample_quality is not None:
                    post["_video_quality"] = sample_quality
                    if needs_quality_warning(sample_quality):
                        sample_low_quality_warning = build_low_quality_warning(
                            platform=platform,
                            quality=sample_quality,
                        )
                        post["_low_quality_warning"] = sample_low_quality_warning
                        if (
                            alert_chat_id
                            or os.environ.get("QUALITY_ALERT_CHAT_ID")
                            or os.environ.get("ADMIN_USER_ID")
                        ):
                            notify_low_video_quality(
                                platform=platform,
                                post_id=pid,
                                quality=sample_quality,
                                warning_text=sample_low_quality_warning,
                                post_url=url,
                                profile_url=profile_url,
                                context="account sample",
                                chat_id=alert_chat_id,
                            )
                staged_media = _stage_sample_media(
                    media_paths, media_dir, pid, subtitle_dir=tmp_dir
                )
                evidence = extract_video_sample_evidence(
                    media_paths,
                    post_id=pid,
                    duration_sec=duration_sec,
                    frames_dir=frames_dir,
                    existing_transcript=subtitle_text,
                    existing_source="platform_subtitle" if subtitle_text else None,
                )
                if evidence["transcript_excerpt"]:
                    post["transcript_excerpt"] = evidence["transcript_excerpt"]
                    post["transcript_source"] = evidence["transcript_source"]
                elif evidence["transcript_source"]:
                    post["transcript_source"] = evidence["transcript_source"]
                if evidence["ocr_excerpt"]:
                    post["ocr_excerpt"] = evidence["ocr_excerpt"]
                if evidence["frame_paths"]:
                    post["_sample_frames"] = [p.name for p in evidence["frame_paths"]]
                    all_frames.extend(evidence["frame_paths"])
                if (
                    evidence["frame_paths"]
                    or evidence["transcript_excerpt"]
                    or evidence["ocr_excerpt"]
                ):
                    inspected_deep += 1
            elif subtitle_text:
                post["transcript_excerpt"] = subtitle_text[:2500]
                post["transcript_source"] = "platform_subtitle"
                inspected_subtitles += 1
        entry: dict[str, Any] = {
            "post_id": pid,
            "reason": reason,
            "media_paths": [str(p) for p in staged_media],
        }
        if sample_quality is not None:
            entry["quality"] = sample_quality
        if sample_low_quality_warning:
            entry["low_quality_warning"] = sample_low_quality_warning
        if not staged_media and sample_error:
            entry["error"] = sample_error
        sample_media_posts.append(entry)

    if inspected_deep > 0:
        depth = "deep_video_sample"
    elif inspected_subtitles > 0:
        depth = "subtitles_sample"
    else:
        depth = "metadata_only"

    return {
        "evidence_depth": depth,
        "inspected_video_count": inspected_deep + inspected_subtitles,
        "sample_frame_paths": [str(p) for p in all_frames[:MAX_TOTAL_FRAMES]],
        "sample_media_posts": sample_media_posts,
    }


def _coerce_enum(value: object, allowed: tuple[str, ...], default: str = "unknown") -> str:
    if isinstance(value, str):
        cleaned = value.strip().lower()
        if cleaned in allowed:
            return cleaned
    return default


def sanitize_deep_profile_fields(parsed: dict[str, Any]) -> dict[str, Any]:
    """Coerce LLM creator/audience/style JSON into controlled enum values safely."""
    raw_ages = parsed.get("audience_age_groups")
    age_groups: list[str] = []
    if isinstance(raw_ages, list):
        for item in raw_ages:
            if isinstance(item, str):
                cleaned = item.strip().lower()
                if cleaned in VALID_AUDIENCE_AGE_GROUPS and cleaned not in age_groups:
                    age_groups.append(cleaned)
    age_groups = age_groups[:2]
    if not age_groups:
        age_groups = ["unknown"]
    elif len(age_groups) > 1 and "unknown" in age_groups:
        age_groups = [a for a in age_groups if a != "unknown"]

    style_summary = _clean_text(parsed.get("style_summary"), 600)
    audience_summary = _clean_text(parsed.get("audience_summary"), 600)

    return {
        "creator_type": _coerce_enum(parsed.get("creator_type"), VALID_CREATOR_TYPES),
        "creator_gender": _coerce_enum(parsed.get("creator_gender"), VALID_CREATOR_GENDERS),
        "creator_age_group": _coerce_enum(
            parsed.get("creator_age_group"), VALID_CREATOR_AGE_GROUPS
        ),
        "commercial_intent": _coerce_enum(
            parsed.get("commercial_intent"), VALID_COMMERCIAL_INTENTS
        ),
        "audience_gender": _coerce_enum(parsed.get("audience_gender"), VALID_AUDIENCE_GENDERS),
        "audience_age_groups": age_groups,
        "audience_confidence": _coerce_enum(
            parsed.get("audience_confidence"), VALID_CONFIDENCE_LEVELS, default="low"
        ),
        "style_summary": style_summary,
        "audience_summary": audience_summary,
    }
