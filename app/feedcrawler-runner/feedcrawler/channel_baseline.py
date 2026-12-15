"""Channel-level quality baseline & flop filtering (30d / max-50 window, 5d maturity).

Evaluates a channel's recent mature videos (>= 120h / 5 days old) across the last
30 days (up to 50 latest videos), computes the channel Median (P50) baseline on
``views`` (TikTok/YouTube/Bilibili) or ``likes`` (Douyin, where public views are
withheld), and selects only videos meeting ``>= 0.80 * median`` (avoiding deep
flops while keeping above-average and near-average posts).
"""

from __future__ import annotations

import json
import math
import os
import sqlite3
from collections.abc import Iterable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from statistics import mean, median
from typing import Any

from feedcrawler.config import runner_data_dir
from feedcrawler.ingestion import (
    _candidate_published_at_utc,
    history_has_candidate,
    history_ids_from_env,
    normalize_candidate,
)
from feedcrawler.platform_guard import post_min_age_hours

DEFAULT_BASELINE_WINDOW_DAYS = 30
DEFAULT_BASELINE_MAX_VIDEOS = 50
DEFAULT_BASELINE_MIN_RATIO = 0.80
DEFAULT_BASELINE_MIN_SAMPLES = 5
DEFAULT_LOW_FREQ_FALLBACK_MAX = 15
DEFAULT_INITIAL_BACKFILL_MAX_SHORTVIDEO = 25
DEFAULT_INITIAL_BACKFILL_MAX_LONGVIDEO = 10
DEFAULT_VIRAL_BREAKOUT_MULTIPLIER = 3.0
DEFAULT_PLATFORM_MIN_LIKES_FLOOR: dict[str, int] = {
    "douyin": 10_000,
    "tiktok": 10_000,
    "youtube": 500,
    "bilibili": 1_000,
}
DEFAULT_PLATFORM_MIN_VIEWS_FLOOR: dict[str, int] = {
    "douyin": 0,
    "tiktok": 0,
    "youtube": 20_000,
    "bilibili": 20_000,
}
DEFAULT_YOUTUBE_SHORTS_MAX_DURATION_SEC = 90.0
DEFAULT_YOUTUBE_SHORTS_MIN_VIEWS_FLOOR = 50_000
DEFAULT_YOUTUBE_SHORTS_MIN_LIKES_FLOOR = 2_000

VIEWLESS_BASELINE_PLATFORMS = frozenset({"douyin"})
LONGVIDEO_PLATFORMS = frozenset({"youtube", "bilibili"})
SHORT_OK_TOPIC_PREFIXES = frozenset(
    {"music", "entertainment", "dance", "comedy", "creative", "fashion", "beauty", "pets"}
)
DEFAULT_MULTISIGNAL_WEIGHTS: dict[str, float] = {
    "reach": 0.35,
    "save_vol": 0.25,
    "save_depth": 0.25,
    "duration": 0.15,
}
DEFAULT_TIER_CUTOFFS: dict[str, float] = {
    "S": 0.55,
    "A": 0.72,
    "B": 0.90,
    "C": 1.15,
    "D": 1.35,
    "P": 0.80,
}
_PINNED_AGE_GAP_DAYS = 90.0
_PINNED_METRIC_MULTIPLIER = 10.0
# Signal Disharmony / Paid-Boost Gate (aligned with engagement.v2 & account_scoring.v2):
# exclude high-view paid-boost ads (views >= 10K, like/view < 0.5%, comment/like < 0.1%).
_DISHARMONY_MIN_VIEWS = 10_000.0
_DISHARMONY_MAX_LIKE_VIEW_RATE = 0.005
_DISHARMONY_MAX_COMMENT_LIKE_RATE = 0.001
_SHORT_CLIP_MIN_SEC = 15.0
_SAVE_RESCUE_MIN_REL_SL = 1.25
_SAVE_RESCUE_MIN_REL_REACH = 0.25
_SAVE_RESCUE_MIN_DURATION_SEC = 30.0
_CLICKBAIT_MAX_REL_LV = 0.55
_CLICKBAIT_MAX_REL_SL = 0.65

_MODEL_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}


def _env_int(name: str, default: int, *, minimum: int = 0, maximum: int | None = None) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        val = int(raw)
    except ValueError:
        return default
    val = max(minimum, val)
    if maximum is not None:
        val = min(maximum, val)
    return val


def _env_float(
    name: str, default: float, *, minimum: float = 0.0, maximum: float | None = None
) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        val = float(raw)
    except ValueError:
        return default
    if not math.isfinite(val):
        return default
    val = max(minimum, val)
    if maximum is not None:
        val = min(maximum, val)
    return val


def baseline_filter_enabled() -> bool:
    raw = os.environ.get("CHANNEL_BASELINE_FILTER_ENABLED", "true").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def baseline_filter_ads_enabled() -> bool:
    raw = os.environ.get("CHANNEL_BASELINE_FILTER_ADS", "true").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def baseline_multisignal_enabled() -> bool:
    raw = os.environ.get("CHANNEL_BASELINE_MULTISIGNAL_ENABLED", "true").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def baseline_caption_triage_enabled() -> bool:
    raw = os.environ.get("CHANNEL_BASELINE_CAPTION_TRIAGE", "true").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def baseline_learned_weights_enabled() -> bool:
    raw = os.environ.get("CHANNEL_BASELINE_LEARNED_WEIGHTS", "true").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def baseline_min_likes_floor_enabled() -> bool:
    raw = os.environ.get("CHANNEL_BASELINE_MIN_LIKES_ENABLED", "true").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def baseline_min_views_floor_enabled() -> bool:
    raw = os.environ.get("CHANNEL_BASELINE_MIN_VIEWS_ENABLED", "true").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def baseline_min_likes_floor(platform: str) -> int:
    """Resolve absolute per-platform minimum likes floor for mature posts (0 disables)."""
    if not baseline_min_likes_floor_enabled():
        return 0
    plat = str(platform or "").strip().lower()
    default_floor = DEFAULT_PLATFORM_MIN_LIKES_FLOOR.get(plat, 0)
    if not plat:
        return default_floor
    return _env_int(f"CHANNEL_BASELINE_MIN_LIKES_{plat.upper()}", default_floor, minimum=0)


def baseline_min_views_floor(platform: str) -> int:
    """Resolve absolute per-platform minimum views floor for mature posts (0 disables)."""
    if not baseline_min_views_floor_enabled():
        return 0
    plat = str(platform or "").strip().lower()
    default_floor = DEFAULT_PLATFORM_MIN_VIEWS_FLOOR.get(plat, 0)
    if not plat:
        return default_floor
    return _env_int(f"CHANNEL_BASELINE_MIN_VIEWS_{plat.upper()}", default_floor, minimum=0)


def is_youtube_short_item(item: dict[str, Any], duration_sec: float | None = None) -> bool:
    """Return True when a YouTube item is a Short (``/shorts/`` URL or duration <= 90s)."""
    url = str(item.get("url") or item.get("post_url") or "").strip().lower()
    if "/shorts/" in url:
        return True
    dur = duration_sec if duration_sec is not None else extract_duration_sec(item)
    return bool(dur is not None and 0.0 < dur <= DEFAULT_YOUTUBE_SHORTS_MAX_DURATION_SEC)


def resolve_item_absolute_floors(
    platform: str,
    item: dict[str, Any],
    *,
    duration_sec: float | None = None,
    min_likes_floor: int | None = None,
    min_views_floor: int | None = None,
) -> tuple[int, int]:
    """Return ``(likes_floor, views_floor)`` for a post, applying YouTube Shorts floors."""
    plat = str(platform or "").strip().lower()
    likes_floor = (
        max(0, int(min_likes_floor))
        if min_likes_floor is not None
        else baseline_min_likes_floor(plat)
    )
    views_floor = (
        max(0, int(min_views_floor))
        if min_views_floor is not None
        else baseline_min_views_floor(plat)
    )
    if plat == "youtube" and is_youtube_short_item(item, duration_sec=duration_sec):
        if min_likes_floor is None and likes_floor > 0:
            likes_floor = _env_int(
                "CHANNEL_BASELINE_MIN_LIKES_YOUTUBE_SHORTS",
                DEFAULT_YOUTUBE_SHORTS_MIN_LIKES_FLOOR,
                minimum=0,
            )
        if min_views_floor is None and views_floor > 0:
            views_floor = _env_int(
                "CHANNEL_BASELINE_MIN_VIEWS_YOUTUBE_SHORTS",
                DEFAULT_YOUTUBE_SHORTS_MIN_VIEWS_FLOOR,
                minimum=0,
            )
    return likes_floor, views_floor


def baseline_viral_multiplier() -> float:
    return _env_float(
        "CHANNEL_BASELINE_VIRAL_MULTIPLIER",
        DEFAULT_VIRAL_BREAKOUT_MULTIPLIER,
        minimum=1.5,
        maximum=50.0,
    )


def baseline_window_days() -> int:
    return _env_int(
        "CHANNEL_BASELINE_WINDOW_DAYS", DEFAULT_BASELINE_WINDOW_DAYS, minimum=1, maximum=365
    )


def baseline_max_videos() -> int:
    return _env_int(
        "CHANNEL_BASELINE_MAX_VIDEOS", DEFAULT_BASELINE_MAX_VIDEOS, minimum=1, maximum=100
    )


def baseline_min_ratio() -> float:
    return _env_float(
        "CHANNEL_BASELINE_MIN_RATIO", DEFAULT_BASELINE_MIN_RATIO, minimum=0.0, maximum=5.0
    )


def baseline_min_samples() -> int:
    return _env_int(
        "CHANNEL_BASELINE_MIN_SAMPLES", DEFAULT_BASELINE_MIN_SAMPLES, minimum=1, maximum=50
    )


def low_freq_fallback_max() -> int:
    return _env_int(
        "CHANNEL_BASELINE_LOW_FREQ_FALLBACK_MAX",
        DEFAULT_LOW_FREQ_FALLBACK_MAX,
        minimum=1,
        maximum=50,
    )


def initial_backfill_max_videos(platform: str) -> int:
    plat = str(platform or "").strip().lower()
    if plat in LONGVIDEO_PLATFORMS:
        return _env_int(
            "CHANNEL_INITIAL_BACKFILL_MAX_LONGVIDEOS",
            DEFAULT_INITIAL_BACKFILL_MAX_LONGVIDEO,
            minimum=1,
            maximum=50,
        )
    return _env_int(
        "CHANNEL_INITIAL_BACKFILL_MAX_VIDEOS",
        DEFAULT_INITIAL_BACKFILL_MAX_SHORTVIDEO,
        minimum=1,
        maximum=50,
    )


def channel_baselines_state_path(data_dir: str | os.PathLike[str] | None = None) -> Path:
    return runner_data_dir(data_dir) / "_state" / "channel_baselines.json"


def predownload_model_state_path(data_dir: str | os.PathLike[str] | None = None) -> Path:
    return runner_data_dir(data_dir) / "_state" / "predownload_model.json"


def load_predownload_model(
    data_dir: str | os.PathLike[str] | None = None,
) -> dict[str, Any] | None:
    """Load calibrated Tier-3 pre-download weights from ``_state/predownload_model.json``."""
    path = predownload_model_state_path(data_dir)
    if not path.is_file():
        return None
    try:
        mtime = path.stat().st_mtime
        cache_key = str(path.resolve())
        cached = _MODEL_CACHE.get(cache_key)
        if cached and cached[0] == mtime:
            return cached[1]
        payload = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(payload, dict) and isinstance(payload.get("weights_by_platform"), dict):
            _MODEL_CACHE[cache_key] = (mtime, payload)
            return payload
    except (OSError, ValueError):
        return None
    return None


def is_short_format_topic(topics: Iterable[str] | None) -> bool:
    for topic in topics or []:
        prefix = str(topic or "").strip().lower().split("-", 1)[0].split(".", 1)[0]
        if prefix in SHORT_OK_TOPIC_PREFIXES:
            return True
    return False


def resolve_tier_cutoff(
    channel_tier: str | None,
    base_min_ratio: float,
    *,
    tier_cutoffs: dict[str, float] | None = None,
) -> float:
    """Resolve Tier-adaptive pre-download cutoff (defaults cleanly to base_min_ratio if unknown)."""
    tier = str(channel_tier or "").strip().upper()
    if tier not in {"S", "A", "B", "C", "D"}:
        return round(float(base_min_ratio), 3)
    table = dict(DEFAULT_TIER_CUTOFFS)
    if isinstance(tier_cutoffs, dict):
        for k, v in tier_cutoffs.items():
            if isinstance(v, (int, float)) and math.isfinite(v) and v > 0:
                table[str(k).upper()] = float(v)
    tier_base = table.get(tier, DEFAULT_BASELINE_MIN_RATIO)
    scale = (
        float(base_min_ratio) / DEFAULT_BASELINE_MIN_RATIO
        if DEFAULT_BASELINE_MIN_RATIO > 0
        else 1.0
    )
    return round(max(0.30, min(2.50, tier_base * scale)), 3)


def resolve_channel_context(
    profile_url: str | None,
    *,
    data_dir: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """Read saved channel tier and topics from ``_state/channel_baselines.json``."""
    raw_url = str(profile_url or "").strip()
    if not raw_url:
        return {"channel_tier": None, "channel_topics": []}
    baselines = load_channel_baselines(data_dir)
    entry = baselines.get(raw_url)
    if entry is None:
        norm_target = raw_url.rstrip("/").lower()
        for url_key, val in baselines.items():
            if url_key.rstrip("/").lower() == norm_target:
                entry = val
                break
    if not isinstance(entry, dict):
        return {"channel_tier": None, "channel_topics": []}
    tier = str(entry.get("account_tier") or "").strip().upper() or None
    topics = [
        str(t).strip()
        for t in (entry.get("account_topics") or [])
        if isinstance(t, str) and str(t).strip()
    ]
    return {"channel_tier": tier, "channel_topics": topics}


def _utc_now(now: datetime | None = None) -> datetime:
    if now is None:
        return datetime.now(UTC)
    if now.tzinfo is None:
        return now.replace(tzinfo=UTC)
    return now.astimezone(UTC)


def _iso_utc(dt: datetime) -> str:
    return _utc_now(dt).isoformat(timespec="seconds").replace("+00:00", "Z")


def parse_post_published_at(platform: str, post: dict[str, Any]) -> datetime | None:
    """Parse post publish time from ISO, epoch, upload_date, or TikTok snowflake ID."""
    dt = _candidate_published_at_utc(platform, post)
    if dt is not None:
        return dt
    upload_date = str(post.get("upload_date") or "").strip()
    if len(upload_date) == 8 and upload_date.isdigit():
        try:
            return datetime.strptime(upload_date, "%Y%m%d").replace(tzinfo=UTC)
        except ValueError:
            pass
    meta = post.get("metadata")
    if isinstance(meta, dict):
        raw_ts = meta.get("timestamp") or meta.get("release_timestamp")
        if isinstance(raw_ts, (int, float)) and not isinstance(raw_ts, bool) and raw_ts > 1_000_000:
            try:
                return datetime.fromtimestamp(float(raw_ts), tz=UTC)
            except (OverflowError, OSError, ValueError):
                pass
        meta_upload = str(meta.get("upload_date") or "").strip()
        if len(meta_upload) == 8 and meta_upload.isdigit():
            try:
                return datetime.strptime(meta_upload, "%Y%m%d").replace(tzinfo=UTC)
            except ValueError:
                pass
    return None


def _safe_metric_float(value: object) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        if math.isfinite(value) and value >= 0:
            return float(value)
        return None
    if isinstance(value, str):
        cleaned = value.strip().replace(",", "")
        if cleaned.isdigit():
            return float(int(cleaned))
    return None


def extract_metric_value(post: dict[str, Any], metric: str) -> float | None:
    """Extract numeric ``views``, ``likes``, ``comments``, ``saves``, or ``shares`` from a post."""
    meta = post.get("metadata") if isinstance(post.get("metadata"), dict) else {}
    if metric == "views":
        keys = ("views", "view_count", "play_count")
    elif metric == "comments":
        keys = ("comments", "comment_count")
    elif metric == "saves":
        keys = ("saves", "collects", "collect_count", "favorite_count")
    elif metric == "shares":
        keys = ("shares", "share_count")
    else:
        keys = ("likes", "like_count", "digg_count")
    for source in (post, meta):
        for key in keys:
            val = _safe_metric_float(source.get(key))
            if val is not None:
                return val
    return None


def extract_duration_sec(post: dict[str, Any]) -> float | None:
    """Extract positive video duration in seconds from candidate/post metadata."""
    meta = post.get("metadata") if isinstance(post.get("metadata"), dict) else {}
    for source in (post, meta):
        for key in ("duration_sec", "duration"):
            val = _safe_metric_float(source.get(key))
            if val is not None and val > 0:
                return val
        ms_val = _safe_metric_float(source.get("duration_ms"))
        if ms_val is not None and ms_val > 0:
            return round(ms_val / 1000.0, 2)
    return None


def is_disharmony_ads_suspect(post: dict[str, Any]) -> bool:
    """Detect suspected paid-boost / swipe-past ads via views-vs-likes-vs-comments disharmony.

    Requires ``views``, ``likes``, AND ``comments`` to all be present so viewless platforms
    (Douyin) or flat-playlist metadata omitting engagement fields are never falsely flagged.
    """
    views = extract_metric_value(post, "views")
    if views is None or views < _DISHARMONY_MIN_VIEWS:
        return False
    likes = extract_metric_value(post, "likes")
    comments = extract_metric_value(post, "comments")
    if likes is None or comments is None:
        return False
    like_view_rate = likes / views
    comment_like_rate = comments / max(likes, 1.0)
    return (
        like_view_rate < _DISHARMONY_MAX_LIKE_VIEW_RATE
        and comment_like_rate < _DISHARMONY_MAX_COMMENT_LIKE_RATE
    )


def select_baseline_metric(platform: str, posts: list[dict[str, Any]]) -> str:
    """Pick ``likes`` for Douyin (viewless) and ``views`` (fallback ``likes``) elsewhere."""
    plat = str(platform or "").strip().lower()
    if plat in VIEWLESS_BASELINE_PLATFORMS:
        return "likes"
    has_positive_views = any(
        (val is not None and val > 0) for val in (extract_metric_value(p, "views") for p in posts)
    )
    if has_positive_views:
        return "views"
    has_positive_likes = any(
        (val is not None and val > 0) for val in (extract_metric_value(p, "likes") for p in posts)
    )
    if has_positive_likes:
        return "likes"
    return "views"


def _strip_pinned_outliers_from_fallback(
    entries: list[tuple[dict[str, Any], datetime | None, float | None]],
    metric: str,
) -> list[tuple[dict[str, Any], datetime | None, float | None]]:
    """Exclude old pinned viral outliers from low-frequency fallback baseline samples."""
    if len(entries) < 4:
        return entries
    dated_ages = [age for _, dt, age in entries if dt is not None and age is not None]
    vals = [
        val
        for post, _, _ in entries
        if (val := extract_metric_value(post, metric)) is not None and val >= 0
    ]
    if len(dated_ages) < 4 or len(vals) < 4:
        return entries
    med_age_hours = float(median(dated_ages))
    med_val = float(median(vals))
    if med_val <= 0:
        return entries
    kept: list[tuple[dict[str, Any], datetime | None, float | None]] = []
    for item in entries:
        post, dt, age_hours = item
        val = extract_metric_value(post, metric)
        is_pinned_outlier = (
            dt is not None
            and age_hours is not None
            and val is not None
            and (age_hours - med_age_hours) / 24.0 > _PINNED_AGE_GAP_DAYS
            and val > med_val * _PINNED_METRIC_MULTIPLIER
        )
        if not is_pinned_outlier:
            kept.append(item)
    return kept if len(kept) >= 2 else entries


def evaluate_channel_posts(
    platform: str,
    posts: Iterable[dict[str, Any] | str],
    *,
    now: datetime | None = None,
    window_days: int | None = None,
    max_videos: int | None = None,
    min_age_hours: float | None = None,
    min_ratio: float | None = None,
    min_samples: int | None = None,
    low_freq_fallback_max_count: int | None = None,
    include_fallback_in_eligible: bool = False,
    filter_ads_suspect: bool | None = None,
    channel_tier: str | None = None,
    channel_topics: Iterable[str] | None = None,
    use_multisignal: bool | None = None,
    viral_multiplier: float | None = None,
    min_likes_floor: int | None = None,
    min_views_floor: int | None = None,
    learned_model: dict[str, Any] | None = None,
    data_dir: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """Compute a channel's rolling Median baseline and classify posts as qualifying or flop.

    Rules:
    - Consider up to ``max_videos`` (default 50) most recent posts.
    - Exclude posts younger than ``min_age_hours`` (default 120h = 5 days) from BOTH
      baseline estimation and downloading (deferred as ``too_fresh``).
    - Primary window: mature posts within ``window_days`` (default 30 days).
    - Low-frequency fallback: if fewer than ``min_samples`` (default 5) mature posts exist
      within ``window_days``, expand the baseline pool to up to ``low_freq_fallback_max``
      (default 15) most recent mature posts so slow channels still have a stable Median.
    - Primary metric: ``views`` for TikTok/YouTube/Bilibili (fallback ``likes``);
      ``likes`` (tym) for Douyin.
    - Qualifying threshold: ``metric >= min_ratio * median`` (default ``0.80 * median``).
    """
    plat = str(platform or "").strip().lower()
    ref_now = _utc_now(now)
    eff_window_days = max(
        1, int(window_days if window_days is not None else baseline_window_days())
    )
    eff_max_videos = max(1, int(max_videos if max_videos is not None else baseline_max_videos()))
    eff_min_age = max(
        0.0, float(min_age_hours if min_age_hours is not None else post_min_age_hours())
    )
    eff_min_ratio = max(0.0, float(min_ratio if min_ratio is not None else baseline_min_ratio()))
    eff_min_samples = max(
        1, int(min_samples if min_samples is not None else baseline_min_samples())
    )
    eff_fallback_max = max(
        eff_min_samples,
        int(
            low_freq_fallback_max_count
            if low_freq_fallback_max_count is not None
            else low_freq_fallback_max()
        ),
    )
    eff_filter_ads = (
        baseline_filter_ads_enabled() if filter_ads_suspect is None else bool(filter_ads_suspect)
    )
    eff_multisignal = (
        baseline_multisignal_enabled() if use_multisignal is None else bool(use_multisignal)
    )
    eff_viral_mult = max(
        1.5,
        float(viral_multiplier if viral_multiplier is not None else baseline_viral_multiplier()),
    )
    eff_min_likes_floor = (
        max(0, int(min_likes_floor))
        if min_likes_floor is not None
        else baseline_min_likes_floor(plat)
    )
    eff_min_views_floor = (
        max(0, int(min_views_floor))
        if min_views_floor is not None
        else baseline_min_views_floor(plat)
    )
    eff_model = learned_model
    if eff_model is None and eff_multisignal and baseline_learned_weights_enabled():
        eff_model = load_predownload_model(data_dir)
    model_weights = dict(DEFAULT_MULTISIGNAL_WEIGHTS)
    model_cutoffs: dict[str, float] | None = None
    learned_model_version: str | None = None
    if isinstance(eff_model, dict):
        learned_model_version = str(eff_model.get("model_version") or "") or None
        w_by_plat = eff_model.get("weights_by_platform")
        if isinstance(w_by_plat, dict):
            plat_w = w_by_plat.get(plat) or w_by_plat.get("_default")
            if isinstance(plat_w, dict):
                for wk in ("reach", "save_vol", "save_depth", "duration"):
                    wv = plat_w.get(wk)
                    if isinstance(wv, (int, float)) and math.isfinite(wv) and wv >= 0:
                        model_weights[wk] = float(wv)
        if isinstance(eff_model.get("tier_cutoffs"), dict):
            model_cutoffs = eff_model["tier_cutoffs"]

    topics_list = [str(t).strip() for t in (channel_topics or []) if str(t).strip()]
    short_ok = is_short_format_topic(topics_list)
    tier_norm = str(channel_tier or "").strip().upper() or None
    eff_cutoff = (
        resolve_tier_cutoff(tier_norm, eff_min_ratio, tier_cutoffs=model_cutoffs)
        if eff_multisignal
        else round(eff_min_ratio, 3)
    )

    deduped: list[tuple[int, dict[str, Any], datetime | None, float | None]] = []
    seen_keys: set[str] = set()
    for order_idx, raw_post in enumerate(posts or []):
        post = normalize_candidate(plat, raw_post)
        identity = str(post.get("post_id") or post.get("url") or "").strip()
        if not identity:
            continue
        if identity in seen_keys or (post.get("url") and post["url"] in seen_keys):
            continue
        seen_keys.add(identity)
        if post.get("url"):
            seen_keys.add(str(post["url"]))
        pub_dt = parse_post_published_at(plat, post)
        age_hours: float | None = None
        if pub_dt is not None:
            age_hours = max(0.0, (ref_now - pub_dt).total_seconds() / 3600.0)
            post.setdefault("published_at", _iso_utc(pub_dt))
        deduped.append((order_idx, post, pub_dt, age_hours))

    # Sort newest-first so old pinned posts at index 0 do not crowd out the 50 newest posts.
    dated = [item for item in deduped if item[2] is not None]
    undated = [item for item in deduped if item[2] is None]
    dated.sort(key=lambda item: (item[2], -item[0]), reverse=True)
    latest_post_at: str | None = (
        _iso_utc(dated[0][2]) if dated and dated[0][2] is not None else None
    )
    bounded = [*dated, *undated][:eff_max_videos]

    window_hours = eff_window_days * 24.0
    too_fresh: list[dict[str, Any]] = []
    mature_in_window_entries: list[tuple[dict[str, Any], datetime | None, float | None]] = []
    mature_older_entries: list[tuple[dict[str, Any], datetime | None, float | None]] = []

    for _, post, pub_dt, age_hours in bounded:
        if age_hours is not None and eff_min_age > 0.0 and age_hours < eff_min_age:
            deferred = dict(post)
            deferred["skip_reason"] = "too_fresh"
            deferred["age_hours"] = round(age_hours, 2)
            too_fresh.append(deferred)
            continue
        if age_hours is not None and age_hours > window_hours:
            mature_older_entries.append((post, pub_dt, age_hours))
        else:
            mature_in_window_entries.append((post, pub_dt, age_hours))

    used_low_freq_fallback = False
    if len(mature_in_window_entries) >= eff_min_samples or not mature_older_entries:
        baseline_entries = list(mature_in_window_entries)
    else:
        used_low_freq_fallback = True
        baseline_entries = [*mature_in_window_entries, *mature_older_entries][:eff_fallback_max]

    baseline_posts_raw = [entry[0] for entry in baseline_entries]
    metric = select_baseline_metric(plat, baseline_posts_raw)

    if used_low_freq_fallback:
        baseline_metric_entries = _strip_pinned_outliers_from_fallback(baseline_entries, metric)
    else:
        baseline_metric_entries = baseline_entries

    # Exclude suspected paid-boost posts from baseline median estimation so inflated ad views
    # do not distort the channel's organic P50 median (fall back safely if all posts are flagged).
    if eff_filter_ads:
        non_ads_entries = [
            entry for entry in baseline_metric_entries if not is_disharmony_ads_suspect(entry[0])
        ]
        if non_ads_entries:
            baseline_metric_entries = non_ads_entries

    metric_values: list[float] = []
    for post, _, _ in baseline_metric_entries:
        val = extract_metric_value(post, metric)
        if val is None:
            continue
        # On platforms with views, ignore 0-view placeholders when positive views exist elsewhere.
        if metric == "views" and val <= 0 and plat not in VIEWLESS_BASELINE_PLATFORMS:
            continue
        metric_values.append(val)

    # If views yielded nothing (all zero/missing), retry with likes cleanly.
    if not metric_values and metric == "views":
        alt_values = [
            val
            for post, _, _ in baseline_metric_entries
            if (val := extract_metric_value(post, "likes")) is not None
        ]
        if any(v > 0 for v in alt_values):
            metric = "likes"
            metric_values = alt_values

    baseline_available = bool(metric_values)
    baseline_median: float | None = (
        round(float(median(metric_values)), 2) if metric_values else None
    )
    baseline_mean: float | None = round(float(mean(metric_values)), 2) if metric_values else None
    threshold: float | None = (
        round(baseline_median * eff_min_ratio, 2) if baseline_median is not None else None
    )

    # Channel-level auxiliary medians for Tier-1 multi-signal depth scoring
    saves_vals = [
        v
        for post, _, _ in baseline_metric_entries
        if (v := extract_metric_value(post, "saves")) is not None and v >= 0
    ]
    med_saves: float | None = float(median(saves_vals)) if any(v > 0 for v in saves_vals) else None

    dur_vals = [
        d
        for post, _, _ in baseline_metric_entries
        if (d := extract_duration_sec(post)) is not None and d > 0
    ]
    med_dur: float | None = float(median(dur_vals)) if dur_vals else None

    lv_vals = [
        lk / vw
        for post, _, _ in baseline_metric_entries
        if (vw := extract_metric_value(post, "views")) is not None
        and vw > 0
        and (lk := extract_metric_value(post, "likes")) is not None
    ]
    med_lv: float | None = float(median(lv_vals)) if any(v > 0 for v in lv_vals) else None

    sl_vals = [
        sv / lk
        for post, _, _ in baseline_metric_entries
        if (lk := extract_metric_value(post, "likes")) is not None
        and lk >= 10
        and (sv := extract_metric_value(post, "saves")) is not None
    ]
    med_sl: float | None = float(median(sl_vals)) if any(v > 0 for v in sl_vals) else None

    if include_fallback_in_eligible and used_low_freq_fallback:
        eligible_entries = list(baseline_entries)
        eligible_ids = {
            str(entry[0].get("post_id") or entry[0].get("url")) for entry in eligible_entries
        }
        outside_window_entries = [
            entry
            for entry in mature_older_entries
            if str(entry[0].get("post_id") or entry[0].get("url")) not in eligible_ids
        ]
    else:
        eligible_entries = list(mature_in_window_entries)
        outside_window_entries = list(mature_older_entries)

    qualifying: list[dict[str, Any]] = []
    below_baseline: list[dict[str, Any]] = []
    below_likes_floor: list[dict[str, Any]] = []
    below_views_floor: list[dict[str, Any]] = []
    ads_suspect: list[dict[str, Any]] = []
    clickbait_skipped: list[dict[str, Any]] = []
    short_low_depth_skipped: list[dict[str, Any]] = []
    outside_window: list[dict[str, Any]] = []
    viral_breakout_count = 0
    save_rescue_count = 0

    for post, _, age_hours in eligible_entries:
        item = dict(post)
        if age_hours is not None:
            item["age_hours"] = round(age_hours, 2)
        val = extract_metric_value(item, metric)
        ratio = (
            round(val / baseline_median, 3)
            if (val is not None and baseline_median is not None and baseline_median > 0)
            else (1.0 if (val is not None and baseline_median == 0) else None)
        )
        sv_val = extract_metric_value(item, "saves")
        lk_val = extract_metric_value(item, "likes")
        vw_val = extract_metric_value(item, "views")
        dur_val = extract_duration_sec(item)

        rel_saves = (
            round(sv_val / med_saves, 3)
            if (sv_val is not None and med_saves is not None and med_saves > 0)
            else None
        )
        rel_sl = (
            round((sv_val / lk_val) / med_sl, 3)
            if (
                sv_val is not None
                and lk_val is not None
                and lk_val >= 10
                and med_sl is not None
                and med_sl > 0
            )
            else None
        )
        rel_lv = (
            round((lk_val / vw_val) / med_lv, 3)
            if (
                lk_val is not None
                and vw_val is not None
                and vw_val > 0
                and med_lv is not None
                and med_lv > 0
            )
            else None
        )
        rel_dur = (
            round(dur_val / med_dur, 3)
            if (dur_val is not None and med_dur is not None and med_dur > 0)
            else None
        )

        ads_flagged = eff_filter_ads and is_disharmony_ads_suspect(item)
        is_viral = bool(
            baseline_available and not ads_flagged and ratio is not None and ratio >= eff_viral_mult
        )

        # Compute multi-signal Pre-Download Quality Index (gracefully reduces to ratio when sparse)
        active_parts: list[tuple[float, float]] = []
        if ratio is not None and model_weights.get("reach", 0.0) > 0:
            active_parts.append((model_weights["reach"], max(0.10, min(3.0, float(ratio)))))
        if rel_saves is not None and model_weights.get("save_vol", 0.0) > 0:
            active_parts.append((model_weights["save_vol"], max(0.10, min(3.0, float(rel_saves)))))
        if rel_sl is not None and model_weights.get("save_depth", 0.0) > 0:
            active_parts.append((model_weights["save_depth"], max(0.20, min(2.5, float(rel_sl)))))
        if (
            topics_list
            and not short_ok
            and rel_dur is not None
            and model_weights.get("duration", 0.0) > 0
        ):
            active_parts.append((model_weights["duration"], max(0.40, min(1.8, float(rel_dur)))))

        if len(active_parts) >= 2:
            w_sum = sum(w for w, _ in active_parts)
            predownload_score: float | None = round(
                math.exp(sum(w * math.log(v) for w, v in active_parts) / w_sum), 3
            )
        else:
            predownload_score = ratio

        item["baseline_metric"] = metric
        item["baseline_metric_value"] = val
        item["baseline_median"] = baseline_median
        item["baseline_threshold"] = threshold
        item["baseline_ratio"] = ratio
        item["rel_saves"] = rel_saves
        item["rel_save_to_like"] = rel_sl
        item["predownload_score"] = predownload_score
        item["predownload_cutoff"] = eff_cutoff
        item["is_viral_breakout"] = is_viral

        item_likes_floor, item_views_floor = resolve_item_absolute_floors(
            plat,
            item,
            duration_sec=dur_val,
            min_likes_floor=min_likes_floor,
            min_views_floor=min_views_floor,
        )
        below_views_floor_hit = bool(
            item_views_floor > 0 and vw_val is not None and vw_val < float(item_views_floor)
        )
        below_likes_floor_hit = bool(
            item_likes_floor > 0 and lk_val is not None and lk_val < float(item_likes_floor)
        )

        if ads_flagged:
            item["skip_reason"] = "disharmony_ads_suspect"
            ads_suspect.append(item)
        elif below_views_floor_hit:
            item["skip_reason"] = "below_views_floor"
            item["min_views_floor"] = item_views_floor
            below_views_floor.append(item)
        elif below_likes_floor_hit:
            item["skip_reason"] = "below_likes_floor"
            item["min_likes_floor"] = item_likes_floor
            below_likes_floor.append(item)
        elif is_viral:
            item["qualify_reason"] = "viral_breakout"
            viral_breakout_count += 1
            qualifying.append(item)
        elif eff_multisignal and baseline_available:
            # Anti-clickbait empty reach gate (requires both low like/view AND low save/like)
            if (
                rel_lv is not None
                and rel_sl is not None
                and rel_lv < _CLICKBAIT_MAX_REL_LV
                and rel_sl < _CLICKBAIT_MAX_REL_SL
            ):
                item["skip_reason"] = "empty_reach_clickbait"
                clickbait_skipped.append(item)
            # Short-clip guard for confirmed non-entertainment/music knowledge channels
            elif (
                topics_list
                and not short_ok
                and dur_val is not None
                and dur_val < _SHORT_CLIP_MIN_SEC
                and (rel_sl is None or rel_sl < 1.30)
            ):
                item["skip_reason"] = "short_low_depth"
                short_low_depth_skipped.append(item)
            # Save-Depth Rescue for buried gems in Tier S/A/B (or unclassified) channels
            elif (
                tier_norm in {"S", "A", "B", None}
                and rel_sl is not None
                and rel_sl >= _SAVE_RESCUE_MIN_REL_SL
                and ratio is not None
                and ratio >= _SAVE_RESCUE_MIN_REL_REACH
                and (short_ok or dur_val is None or dur_val >= _SAVE_RESCUE_MIN_DURATION_SEC)
            ):
                item["qualify_reason"] = "save_depth_rescue"
                save_rescue_count += 1
                qualifying.append(item)
            elif predownload_score is not None and predownload_score < eff_cutoff:
                item["skip_reason"] = "below_baseline"
                below_baseline.append(item)
            else:
                item["qualify_reason"] = "baseline_pass"
                qualifying.append(item)
        elif baseline_available and threshold is not None and val is not None and val < threshold:
            item["skip_reason"] = "below_baseline"
            below_baseline.append(item)
        else:
            item["qualify_reason"] = "baseline_pass"
            qualifying.append(item)

    for post, _, age_hours in outside_window_entries:
        item = dict(post)
        item["skip_reason"] = "outside_window"
        if age_hours is not None:
            item["age_hours"] = round(age_hours, 2)
        outside_window.append(item)

    return {
        "platform": plat,
        "evaluated_at": _iso_utc(ref_now),
        "latest_post_at": latest_post_at,
        "metric": metric,
        "baseline_available": baseline_available,
        "baseline_median": baseline_median,
        "baseline_mean": baseline_mean,
        "min_ratio": eff_min_ratio,
        "min_likes_floor": eff_min_likes_floor,
        "min_views_floor": eff_min_views_floor,
        "threshold": threshold,
        "window_days": eff_window_days,
        "max_videos": eff_max_videos,
        "min_age_hours": eff_min_age,
        "scanned_count": len(bounded),
        "too_fresh_count": len(too_fresh),
        "mature_window_count": len(mature_in_window_entries),
        "mature_older_count": len(mature_older_entries),
        "baseline_sample_count": len(metric_values),
        "used_low_freq_fallback": used_low_freq_fallback,
        "qualifying_count": len(qualifying),
        "below_baseline_count": len(below_baseline),
        "below_likes_floor_count": len(below_likes_floor),
        "below_views_floor_count": len(below_views_floor),
        "ads_suspect_count": len(ads_suspect),
        "clickbait_skipped_count": len(clickbait_skipped),
        "short_low_depth_count": len(short_low_depth_skipped),
        "viral_breakout_count": viral_breakout_count,
        "save_rescue_count": save_rescue_count,
        "channel_tier": tier_norm,
        "effective_cutoff": eff_cutoff,
        "multisignal_used": eff_multisignal,
        "learned_model_version": learned_model_version,
        "qualifying_posts": qualifying,
        "below_baseline_posts": below_baseline,
        "below_likes_floor_posts": below_likes_floor,
        "below_views_floor_posts": below_views_floor,
        "ads_suspect_posts": ads_suspect,
        "clickbait_posts": clickbait_skipped,
        "short_low_depth_posts": short_low_depth_skipped,
        "too_fresh_posts": too_fresh,
        "outside_window_posts": outside_window,
    }


def select_channel_quality_candidates(
    platform: str,
    candidates: Iterable[dict[str, Any] | str],
    history_ids: Iterable[str] | None = None,
    *,
    download_limit: int | None = None,
    min_post_age_hours: float | None = None,
    window_days: int | None = None,
    max_videos: int | None = None,
    min_ratio: float | None = None,
    min_likes_floor: int | None = None,
    min_views_floor: int | None = None,
    now: datetime | None = None,
    include_fallback_in_eligible: bool = False,
    apply_baseline: bool | None = None,
    profile_url: str | None = None,
    data_dir: str | os.PathLike[str] | None = None,
    channel_tier: str | None = None,
    channel_topics: Iterable[str] | None = None,
    use_multisignal: bool | None = None,
    run_caption_triage: bool | None = None,
    triage_fn: Any = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, Any]]:
    """Filter scanned channel posts by 5d maturity, multi-signal baseline, history, and triage.

    Single-post direct URLs (``is_single_post=True``) bypass maturity and baseline gates.
    Baseline is always computed over ALL mature channel posts BEFORE removing already-seen
    ``history_ids`` so previously downloaded top videos continue anchoring the channel median.
    """
    plat = str(platform or "").strip().lower()
    raw_list = list(candidates or [])
    history = set(history_ids) if history_ids is not None else history_ids_from_env()

    # Single-post direct URL bypasses channel baseline & maturity filtering.
    if len(raw_list) == 1 and isinstance(raw_list[0], dict) and raw_list[0].get("is_single_post"):
        cand = normalize_candidate(plat, raw_list[0])
        if history_has_candidate(plat, cand, history):
            cand["skip_reason"] = "history"
            return [], [cand], {"platform": plat, "baseline_available": False, "bypassed": True}
        return [cand], [], {"platform": plat, "baseline_available": False, "bypassed": True}

    eff_tier = channel_tier
    eff_topics = list(channel_topics or [])
    if profile_url and (eff_tier is None or not eff_topics):
        ctx = resolve_channel_context(profile_url, data_dir=data_dir)
        if eff_tier is None:
            eff_tier = ctx["channel_tier"]
        if not eff_topics:
            eff_topics = ctx["channel_topics"]

    use_baseline = baseline_filter_enabled() if apply_baseline is None else bool(apply_baseline)
    report = evaluate_channel_posts(
        plat,
        raw_list,
        now=now,
        window_days=window_days,
        max_videos=max_videos,
        min_age_hours=min_post_age_hours,
        min_ratio=min_ratio,
        min_likes_floor=min_likes_floor,
        min_views_floor=min_views_floor,
        include_fallback_in_eligible=include_fallback_in_eligible,
        channel_tier=eff_tier,
        channel_topics=eff_topics or None,
        use_multisignal=use_multisignal,
        data_dir=data_dir,
    )

    if use_baseline:
        eligible_after_quality = list(report["qualifying_posts"])
        skipped_quality = [
            *report["below_baseline_posts"],
            *report["below_views_floor_posts"],
            *report["below_likes_floor_posts"],
            *report["ads_suspect_posts"],
            *report["clickbait_posts"],
            *report["short_low_depth_posts"],
        ]
    else:
        eligible_after_quality = [
            *report["qualifying_posts"],
            *report["below_baseline_posts"],
            *report["below_views_floor_posts"],
            *report["below_likes_floor_posts"],
            *report["ads_suspect_posts"],
            *report["clickbait_posts"],
            *report["short_low_depth_posts"],
        ]
        skipped_quality = []

    fresh: list[dict[str, Any]] = []
    skipped_history: list[dict[str, Any]] = []
    max_download = (
        int(download_limit) if download_limit is not None and download_limit > 0 else None
    )
    for candidate in eligible_after_quality:
        if history_has_candidate(plat, candidate, history):
            item = dict(candidate)
            item["skip_reason"] = "history"
            skipped_history.append(item)
            continue
        if max_download is not None and len(fresh) >= max_download:
            continue
        fresh.append(candidate)

    # Tier 2: Pre-Download Caption & Intent Batch Triage (1 lightweight LLM text call per channel)
    skipped_triage: list[dict[str, Any]] = []
    should_triage = (
        run_caption_triage if run_caption_triage is not None else baseline_caption_triage_enabled()
    )
    if use_baseline and should_triage and fresh:
        if triage_fn is None:
            from feedcrawler.intelligence.predownload_triage import triage_predownload_candidates

            triage_fn = triage_predownload_candidates
        kept_after_triage, triage_dropped, triage_meta = triage_fn(
            plat,
            fresh,
            channel_topics=eff_topics,
            channel_tier=eff_tier,
        )
        fresh = kept_after_triage
        skipped_triage = triage_dropped
        report["caption_triage"] = triage_meta
        report["caption_triage_skipped_count"] = len(skipped_triage)
    else:
        report["caption_triage_skipped_count"] = 0

    skipped = [
        *report["too_fresh_posts"],
        *skipped_history,
        *skipped_quality,
        *skipped_triage,
        *report["outside_window_posts"],
    ]
    return fresh, skipped, report


def profile_stats_baseline_fields(report: dict[str, Any]) -> dict[str, float | int | None]:
    """Build numeric-only baseline metrics compatible with D1 ``profile_stats`` validation."""
    if not isinstance(report, dict) or not report.get("baseline_available"):
        return {}
    metric = str(report.get("metric") or "views")
    median_key = "baseline_median_likes" if metric == "likes" else "baseline_median_views"
    out: dict[str, float | int | None] = {
        median_key: report.get("baseline_median"),
        "baseline_threshold": report.get("threshold"),
        "baseline_sample_count": int(report.get("baseline_sample_count") or 0),
        "baseline_qualifying_count": int(report.get("qualifying_count") or 0),
        "baseline_too_fresh_count": int(report.get("too_fresh_count") or 0),
    }
    return {k: v for k, v in out.items() if v is not None}


def load_warehouse_video_ids(data_dir: str | os.PathLike[str] | None = None) -> set[str]:
    """Skip playable local posts and explicit prunes, scoped to their platform."""
    from feedcrawler.warehouse import warehouse_db_path, warehouse_root

    db_path = warehouse_db_path(warehouse_root(data_dir=data_dir))
    if not db_path.is_file():
        return set()
    ids: set[str] = set()
    conn: sqlite3.Connection | None = None
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=30.0)
        conn.execute("PRAGMA busy_timeout = 30000")
        rows = conn.execute(
            """SELECT v.platform, v.post_id, v.source_status, a.relpath, a.size_bytes
               FROM videos v LEFT JOIN assets a ON a.video_key = v.video_key
               AND a.role IN ('video','image','live_video')
               WHERE v.source_status NOT IN ('missing_source_media','media_missing')"""
        )
        incomplete = set()
        for platform, post_id, status, rel, size in rows:
            scoped = f"{platform}:{post_id}"
            if status == "pruned_low_value":
                ids.add(scoped)
                continue
            if not rel:
                continue
            try:
                asset = db_path.parent / rel
                if size <= 0 or asset.stat().st_size != size:
                    incomplete.add(scoped)
                else:
                    ids.add(scoped)
            except OSError:
                incomplete.add(scoped)
        ids.difference_update(incomplete)
    except sqlite3.Error:
        return set()
    finally:
        if conn is not None:
            conn.close()
    return ids


def load_channel_baselines(
    data_dir: str | os.PathLike[str] | None = None,
) -> dict[str, dict[str, Any]]:
    path = channel_baselines_state_path(data_dir)
    if not path.is_file():
        return {}
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(payload, dict):
            return {
                str(k): dict(v)
                for k, v in payload.items()
                if isinstance(k, str) and isinstance(v, dict)
            }
    except (OSError, ValueError):
        pass
    return {}


def save_channel_baseline(
    profile_url: str,
    report: dict[str, Any],
    *,
    data_dir: str | os.PathLike[str] | None = None,
    initial_backfill_at: str | None = None,
    account_quality: dict[str, Any] | None = None,
    account_topics: Iterable[str] | None = None,
) -> dict[str, Any] | None:
    """Persist channel baseline & 5-pillar quality into ``_state/channel_baselines.json``."""
    key = str(profile_url or "").strip()
    if not key or not isinstance(report, dict) or report.get("bypassed"):
        return None
    path = channel_baselines_state_path(data_dir)
    state = load_channel_baselines(data_dir)
    prev = state.get(key) or {}
    aqs = account_quality if isinstance(account_quality, dict) else None
    topics_clean = [str(t).strip() for t in (account_topics or []) if str(t).strip()]
    evaluated_at = report.get("evaluated_at") or _iso_utc(datetime.now(UTC))
    has_baseline = bool(report.get("baseline_available"))
    preserve_prev_baseline = (not has_baseline) and bool(prev.get("baseline_available"))
    latest_post_at = report.get("latest_post_at") or prev.get("latest_post_at")
    latest_post_observed_at = (
        evaluated_at if report.get("latest_post_at") else prev.get("latest_post_observed_at")
    )
    entry: dict[str, Any] = {
        "platform": report.get("platform") or prev.get("platform"),
        "profile_url": key,
        "updated_at": evaluated_at,
        "latest_post_at": latest_post_at,
        "latest_post_observed_at": latest_post_observed_at,
        "window_days": report.get("window_days"),
        "max_videos": report.get("max_videos"),
        "min_age_hours": report.get("min_age_hours"),
        "min_ratio": report.get("min_ratio"),
        "min_likes_floor": report.get("min_likes_floor"),
        "min_views_floor": report.get("min_views_floor"),
        "effective_cutoff": (
            prev.get("effective_cutoff")
            if preserve_prev_baseline
            else report.get("effective_cutoff")
        ),
        "metric": prev.get("metric") if preserve_prev_baseline else report.get("metric"),
        "baseline_available": True if preserve_prev_baseline else has_baseline,
        "baseline_median": (
            prev.get("baseline_median") if preserve_prev_baseline else report.get("baseline_median")
        ),
        "baseline_mean": (
            prev.get("baseline_mean") if preserve_prev_baseline else report.get("baseline_mean")
        ),
        "threshold": (prev.get("threshold") if preserve_prev_baseline else report.get("threshold")),
        "scanned_count": report.get("scanned_count"),
        "too_fresh_count": report.get("too_fresh_count"),
        "mature_window_count": report.get("mature_window_count"),
        "baseline_sample_count": (
            prev.get("baseline_sample_count")
            if preserve_prev_baseline
            else report.get("baseline_sample_count")
        ),
        "used_low_freq_fallback": bool(report.get("used_low_freq_fallback")),
        "qualifying_count": report.get("qualifying_count"),
        "below_baseline_count": report.get("below_baseline_count"),
        "below_likes_floor_count": report.get("below_likes_floor_count", 0),
        "below_views_floor_count": report.get("below_views_floor_count", 0),
        "ads_suspect_count": report.get("ads_suspect_count", 0),
        "clickbait_skipped_count": report.get("clickbait_skipped_count", 0),
        "short_low_depth_count": report.get("short_low_depth_count", 0),
        "viral_breakout_count": report.get("viral_breakout_count", 0),
        "save_rescue_count": report.get("save_rescue_count", 0),
        "caption_triage_skipped_count": report.get("caption_triage_skipped_count", 0),
        "initial_backfill_at": initial_backfill_at or prev.get("initial_backfill_at"),
        "account_quality_score": (
            aqs.get("account_quality_score") if aqs else prev.get("account_quality_score")
        ),
        "account_tier": aqs.get("tier") if aqs else prev.get("account_tier"),
        "account_confidence": aqs.get("confidence") if aqs else prev.get("account_confidence"),
        "account_pillars": aqs.get("pillars") if aqs else prev.get("account_pillars"),
        "account_flags": aqs.get("flags") if aqs else prev.get("account_flags"),
        "account_topics": topics_clean if topics_clean else (prev.get("account_topics") or []),
        "account_scoring_version": (
            aqs.get("scoring_version") if aqs else prev.get("account_scoring_version")
        ),
    }
    state[key] = entry
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)
    return entry


def is_past_window_cutoff(
    published_at: datetime | None,
    *,
    window_days: int,
    now: datetime | None = None,
) -> bool:
    if published_at is None:
        return False
    ref_now = _utc_now(now)
    pub = published_at.astimezone(UTC) if published_at.tzinfo else published_at.replace(tzinfo=UTC)
    return pub < (ref_now - timedelta(days=max(1, int(window_days))))
