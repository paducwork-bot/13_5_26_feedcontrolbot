"""Engagement Analyzer (Python/SQL, zero LLM tokens) for Video Intelligence Engine."""

from __future__ import annotations

import json
import math
from datetime import UTC, datetime
from pathlib import Path
from statistics import median
from typing import Any

from feedcrawler.intelligence.ranking import (
    WAREHOUSE_CONTENT_WEIGHT,
    WAREHOUSE_ENGAGEMENT_WEIGHT,
    WAREHOUSE_VALUE_WEIGHT,
    build_rubric_calibration,
    calibrate_content_score,
    compute_selection_score,
)
from feedcrawler.intelligence.schemas import (
    extract_value_dimension_score,
    is_entertainment_topic,
)
from feedcrawler.warehouse import (
    _load_manifest,
    _sync_manifest_to_db,
    _write_json_atomic,
    connect_db,
    connect_db_readonly,
    init_warehouse,
    resolve_relpath,
    update_video_scores_batch,
    utc_now_iso,
)

ENGAGEMENT_VERSION = "engagement.v2"
DEFAULT_PRIOR_STRENGTH_M = 500.0
DEFAULT_VIEWLESS_PRIOR_STRENGTH_M = 100.0
_VIEWLESS_MAX_RATIO = 5.0
_VIEWLESS_LIKE_SCALE_SLOPE = 0.30
_DISHARMONY_MIN_VIEWS = 10_000.0
_DISHARMONY_MAX_LIKE_VIEW_RATE = 0.005
_DISHARMONY_MAX_COMMENT_LIKE_RATE = 0.001
_DISHARMONY_SCORE_CAP = 35.0
DEFAULT_WAREHOUSE_CONTENT_WEIGHT = WAREHOUSE_CONTENT_WEIGHT
DEFAULT_WAREHOUSE_VALUE_WEIGHT = WAREHOUSE_VALUE_WEIGHT
DEFAULT_WAREHOUSE_ENGAGEMENT_WEIGHT = WAREHOUSE_ENGAGEMENT_WEIGHT

# Platforms whose public APIs withhold per-video play/view counts
# (e.g. Douyin returns a constant 0 placeholder for non-owners).
VIEWLESS_PLATFORMS: frozenset[str] = frozenset({"douyin"})

# Platform-normalized interaction weights
# (views is strictly denominator/confidence, NEVER a score term)
PLATFORM_METRIC_WEIGHTS: dict[str, dict[str, float]] = {
    "tiktok": {"save": 0.35, "share": 0.25, "like": 0.25, "comment": 0.15},
    "douyin": {"save": 0.35, "share": 0.25, "like": 0.25, "comment": 0.15},
    "youtube": {"like": 0.70, "comment": 0.30},
    "bilibili": {"save": 0.35, "share": 0.20, "like": 0.30, "comment": 0.15},
    "_default": {"save": 0.35, "share": 0.25, "like": 0.25, "comment": 0.15},
}

DEFAULT_PRIORS: dict[str, dict[str, float]] = {
    "tiktok": {"like": 0.06, "save": 0.015, "share": 0.006, "comment": 0.002},
    "douyin": {"like": 0.05, "save": 0.012, "share": 0.005, "comment": 0.002},
    "youtube": {"like": 0.04, "comment": 0.002},
    "bilibili": {"like": 0.05, "save": 0.02, "share": 0.005, "comment": 0.003},
    "_default": {"like": 0.05, "save": 0.015, "share": 0.005, "comment": 0.002},
}

# Viewless mode (used when views is withheld by the platform, e.g. Douyin):
# uses likes as the Bayesian denominator for deep action ratios plus a mildly
# log-compressed like_scale term relative to the platform/age cohort median.
VIEWLESS_METRIC_WEIGHTS: dict[str, dict[str, float]] = {
    "douyin": {
        "save_to_like": 0.40,
        "comment_to_like": 0.25,
        "share_to_like": 0.20,
        "like_scale": 0.15,
    },
    "_default": {
        "save_to_like": 0.40,
        "comment_to_like": 0.25,
        "share_to_like": 0.20,
        "like_scale": 0.15,
    },
}

VIEWLESS_DEFAULT_PRIORS: dict[str, dict[str, float]] = {
    "douyin": {
        "save_to_like": 0.08,
        "comment_to_like": 0.012,
        "share_to_like": 0.10,
        "like_scale": 50_000.0,
    },
    "_default": {
        "save_to_like": 0.08,
        "comment_to_like": 0.012,
        "share_to_like": 0.10,
        "like_scale": 10_000.0,
    },
}

ENTERTAINMENT_METRIC_WEIGHTS: dict[str, dict[str, float]] = {
    "tiktok": {"like": 0.30, "share": 0.30, "comment": 0.20, "save": 0.20},
    "bilibili": {"like": 0.35, "share": 0.25, "comment": 0.20, "save": 0.20},
}

ENTERTAINMENT_VIEWLESS_WEIGHTS: dict[str, dict[str, float]] = {
    "douyin": {
        "share_to_like": 0.30,
        "comment_to_like": 0.25,
        "save_to_like": 0.25,
        "like_scale": 0.20,
    },
}


def _is_entertainment_row(row: dict[str, Any]) -> bool:
    primary = str(row.get("primary_topic") or "").strip()
    fmt = str(row.get("content_format") or "").strip().lower()
    if fmt in {"performance", "visual_montage"}:
        return True
    return is_entertainment_topic([primary] if primary else [])


def _apply_channel_viral_bonus(
    engagement_score: float | None,
    flags: list[str],
    channel_viral_info: dict[str, Any] | None,
) -> tuple[float | None, float | None]:
    """Apply smooth bounded per-channel organic viral bonus (never for paid-boost ads)."""
    if (
        engagement_score is None
        or "disharmony_ads_suspect" in flags
        or not isinstance(channel_viral_info, dict)
        or not channel_viral_info.get("is_viral")
    ):
        return engagement_score, None
    strength = float(channel_viral_info.get("viral_strength") or 3.0)
    bonus = min(22.0, 8.0 + 4.0 * math.log2(max(1.0, strength / 3.0)))
    if "channel_viral_breakout" not in flags:
        flags.append("channel_viral_breakout")
    boosted = round(min(100.0, float(engagement_score) + bonus), 2)
    return boosted, round(strength, 3)


_METRIC_COLUMN_MAP = {
    "like": "likes",
    "save": "saves",
    "share": "shares",
    "comment": "comments",
}

_VIEWLESS_RATIO_COLUMN_MAP = {
    "save_to_like": "saves",
    "share_to_like": "shares",
    "comment_to_like": "comments",
}

_TIKTOK_MIN_EPOCH = 1451606400  # 2016-01-01T00:00:00Z
_TIKTOK_MAX_EPOCH = 2051222400  # 2035-01-01T00:00:00Z


def parse_iso_timestamp(value: str | None) -> datetime | None:
    if not value or not isinstance(value, str):
        return None
    raw = value.strip()
    if not raw:
        return None
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        if len(raw) == 10 and raw[4] == "-" and raw[7] == "-":
            return datetime.strptime(raw, "%Y-%m-%d").replace(tzinfo=UTC)
        dt = datetime.fromisoformat(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return dt.astimezone(UTC)
    except ValueError:
        return None


def compute_video_age(
    published_at: str | None,
    collected_at: str | None,
) -> tuple[float | None, str]:
    pub_dt = parse_iso_timestamp(published_at)
    col_dt = parse_iso_timestamp(collected_at)
    if pub_dt is None or col_dt is None:
        return None, "unknown"
    delta_hours = max(0.0, (col_dt - pub_dt).total_seconds() / 3600.0)
    age_hours = round(delta_hours, 2)
    if age_hours <= 24.0:
        return age_hours, "0_24h"
    if age_hours <= 168.0:
        return age_hours, "1_7d"
    return age_hours, "gt_7d"


def decode_tiktok_snowflake_published_at(post_id: str | None) -> str | None:
    """Decode approximate UTC creation timestamp from a 64-bit TikTok snowflake post_id."""
    if not post_id:
        return None
    raw = str(post_id).strip()
    if not raw.isdigit():
        return None
    try:
        numeric = int(raw)
    except ValueError:
        return None
    epoch_sec = numeric >> 32
    if not (_TIKTOK_MIN_EPOCH <= epoch_sec <= _TIKTOK_MAX_EPOCH):
        return None
    return datetime.fromtimestamp(epoch_sec, tz=UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _platform_weights(platform: str) -> dict[str, float]:
    return PLATFORM_METRIC_WEIGHTS.get(
        (platform or "").strip().lower(), PLATFORM_METRIC_WEIGHTS["_default"]
    )


def _viewless_weights(platform: str) -> dict[str, float]:
    return VIEWLESS_METRIC_WEIGHTS.get(
        (platform or "").strip().lower(), VIEWLESS_METRIC_WEIGHTS["_default"]
    )


def _default_prior(platform: str, metric: str) -> float:
    plat = (platform or "").strip().lower()
    table = DEFAULT_PRIORS.get(plat, DEFAULT_PRIORS["_default"])
    return float(table.get(metric, DEFAULT_PRIORS["_default"].get(metric, 0.01)))


def _default_viewless_prior(platform: str, metric: str) -> float:
    plat = (platform or "").strip().lower()
    table = VIEWLESS_DEFAULT_PRIORS.get(plat, VIEWLESS_DEFAULT_PRIORS["_default"])
    return float(table.get(metric, VIEWLESS_DEFAULT_PRIORS["_default"].get(metric, 0.05)))


def build_cohort_priors(
    rows: list[dict[str, Any]],
    *,
    min_cohort_size: int = 5,
) -> dict[tuple[str, str, str], float]:
    """Compute empirical median rate priors per (platform, age_bucket, metric) with fallback.

    For platforms with public views, builds per-view rate priors (requires views >= 100).
    For viewless platforms (e.g. Douyin, where play_count is withheld), builds per-like
    action ratio priors (`save_to_like`, `share_to_like`, `comment_to_like`) plus cohort
    median `like_scale` (requires likes >= 20).
    """
    bucket_samples: dict[tuple[str, str, str], list[float]] = {}
    platform_samples: dict[tuple[str, str], list[float]] = {}

    for row in rows:
        plat = str(row.get("platform") or "").strip().lower()
        _, age_bucket = compute_video_age(row.get("published_at"), row.get("metrics_updated_at"))
        views = row.get("views")

        if views is not None and float(views) >= 100:
            v_float = float(views)
            weights = _platform_weights(plat)
            for metric in weights:
                col = _METRIC_COLUMN_MAP[metric]
                cnt = row.get(col)
                if cnt is None or float(cnt) < 0:
                    continue
                rate = min(1.0, float(cnt) / v_float)
                bucket_samples.setdefault((plat, age_bucket, metric), []).append(rate)
                platform_samples.setdefault((plat, metric), []).append(rate)
            continue

        if plat in VIEWLESS_PLATFORMS and (views is None or float(views) <= 0):
            likes = row.get("likes")
            if likes is None or float(likes) < 20:
                continue
            l_float = float(likes)
            bucket_samples.setdefault((plat, age_bucket, "like_scale"), []).append(l_float)
            platform_samples.setdefault((plat, "like_scale"), []).append(l_float)
            for metric, col in _VIEWLESS_RATIO_COLUMN_MAP.items():
                cnt = row.get(col)
                if cnt is None or float(cnt) < 0:
                    continue
                ratio = min(_VIEWLESS_MAX_RATIO, float(cnt) / l_float)
                bucket_samples.setdefault((plat, age_bucket, metric), []).append(ratio)
                platform_samples.setdefault((plat, metric), []).append(ratio)

    priors: dict[tuple[str, str, str], float] = {}
    for (plat, metric), vals in platform_samples.items():
        if len(vals) >= min_cohort_size:
            med = float(median(vals))
            if med > 0:
                priors[(plat, "*", metric)] = round(med, 6)
    for (plat, bucket, metric), vals in bucket_samples.items():
        if len(vals) >= min_cohort_size:
            med = float(median(vals))
            if med > 0:
                priors[(plat, bucket, metric)] = round(med, 6)
    return priors


def _resolve_prior(
    priors: dict[tuple[str, str, str], float],
    platform: str,
    age_bucket: str,
    metric: str,
) -> float:
    plat = (platform or "").strip().lower()
    if (plat, age_bucket, metric) in priors:
        return priors[(plat, age_bucket, metric)]
    if (plat, "*", metric) in priors:
        return priors[(plat, "*", metric)]
    return _default_prior(plat, metric)


def _resolve_viewless_prior(
    priors: dict[tuple[str, str, str], float],
    platform: str,
    age_bucket: str,
    metric: str,
) -> float:
    plat = (platform or "").strip().lower()
    if (plat, age_bucket, metric) in priors:
        return priors[(plat, age_bucket, metric)]
    if (plat, "*", metric) in priors:
        return priors[(plat, "*", metric)]
    return _default_viewless_prior(plat, metric)


def rate_to_score(
    smoothed_rate: float,
    prior_rate: float,
    *,
    slope: float = 0.95,
) -> float:
    """Convert a Bayesian-smoothed rate relative to cohort prior into a bounded 0..100 score."""
    safe_rate = max(1e-6, float(smoothed_rate))
    safe_prior = max(1e-6, float(prior_rate))
    z = math.log2(safe_rate / safe_prior)
    # Center at 50 when rate == prior; smoothly approaches 0/100 without extreme outlier spikes
    score = 100.0 / (1.0 + math.exp(-float(slope) * z))
    return round(max(0.0, min(100.0, score)), 2)


def _evaluate_viewless_engagement(
    row: dict[str, Any],
    priors: dict[tuple[str, str, str], float],
    *,
    plat: str,
    published_at: str | None,
    collected_at: str | None,
    age_hours: float | None,
    age_bucket: str,
    viewless_prior_strength_m: float,
    channel_viral_info: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute engagement score when a platform withholds views (e.g. Douyin)."""
    weights = (
        ENTERTAINMENT_VIEWLESS_WEIGHTS.get(plat, _viewless_weights(plat))
        if _is_entertainment_row(row)
        else _viewless_weights(plat)
    )
    likes = row.get("likes")

    # 4 publicly available Douyin slots: likes + saves + shares + comments
    total_slots = len(_VIEWLESS_RATIO_COLUMN_MAP) + 1
    has_likes = likes is not None and float(likes) > 0
    present_slots = 1 if has_likes else 0
    available_counts: dict[str, float] = {}
    for metric, col in _VIEWLESS_RATIO_COLUMN_MAP.items():
        if metric not in weights:
            continue
        val = row.get(col)
        if val is not None and float(val) >= 0:
            available_counts[metric] = float(val)
            present_slots += 1

    metrics_coverage = round(present_slots / float(total_slots), 4) if total_slots > 0 else 0.0

    if not has_likes or not available_counts:
        return {
            "engagement_version": ENGAGEMENT_VERSION,
            "engagement_basis": "none",
            "engagement_score": None,
            "engagement_confidence": "none",
            "metrics_coverage": metrics_coverage,
            "published_at": published_at,
            "metrics_collected_at": collected_at,
            "video_age_hours": age_hours,
            "age_bucket": age_bucket,
            "views": None,
            "likes": int(float(likes)) if likes is not None else None,
            "raw_rates": {},
            "smoothed_rates": {},
            "metric_scores": {},
            "flags": [],
            "prior_strength_m": viewless_prior_strength_m,
        }

    l_float = float(likes)
    raw_rates: dict[str, float] = {}
    smoothed_rates: dict[str, float] = {}
    metric_scores: dict[str, float] = {}

    weight_sum = 0.0
    weighted_total = 0.0
    for metric, count in available_counts.items():
        prior = _resolve_viewless_prior(priors, plat, age_bucket, metric)
        raw_rate = min(_VIEWLESS_MAX_RATIO, count / l_float)
        smoothed = min(
            _VIEWLESS_MAX_RATIO,
            (count + viewless_prior_strength_m * prior) / (l_float + viewless_prior_strength_m),
        )
        m_score = rate_to_score(smoothed, prior)

        raw_rates[metric] = round(raw_rate, 6)
        smoothed_rates[metric] = round(smoothed, 6)
        metric_scores[metric] = m_score

        w = weights[metric]
        weighted_total += w * m_score
        weight_sum += w

    if "like_scale" in weights:
        prior_likes = _resolve_viewless_prior(priors, plat, age_bucket, "like_scale")
        scale_score = rate_to_score(l_float, prior_likes, slope=_VIEWLESS_LIKE_SCALE_SLOPE)
        metric_scores["like_scale"] = scale_score
        w_scale = weights["like_scale"]
        weighted_total += w_scale * scale_score
        weight_sum += w_scale

    engagement_score = round(weighted_total / weight_sum, 2) if weight_sum > 0 else None

    # 200+ likes on a viewless short-video platform corresponds roughly to 2,000+ views.
    if l_float >= 200 and metrics_coverage >= 0.75 and age_bucket != "unknown":
        confidence = "high"
    elif l_float >= 40 and metrics_coverage >= 0.50:
        confidence = "medium"
    else:
        confidence = "low"

    flags: list[str] = []
    engagement_score, viral_strength = _apply_channel_viral_bonus(
        engagement_score, flags, channel_viral_info
    )

    return {
        "engagement_version": ENGAGEMENT_VERSION,
        "engagement_basis": "likes_viewless",
        "engagement_score": engagement_score,
        "engagement_confidence": confidence,
        "metrics_coverage": metrics_coverage,
        "published_at": published_at,
        "metrics_collected_at": collected_at,
        "video_age_hours": age_hours,
        "age_bucket": age_bucket,
        "views": None,
        "likes": int(l_float),
        "raw_rates": raw_rates,
        "smoothed_rates": smoothed_rates,
        "metric_scores": metric_scores,
        "flags": flags,
        "channel_viral_ratio": viral_strength,
        "prior_strength_m": viewless_prior_strength_m,
    }


def evaluate_video_engagement(
    row: dict[str, Any],
    priors: dict[tuple[str, str, str], float],
    *,
    prior_strength_m: float = DEFAULT_PRIOR_STRENGTH_M,
    viewless_prior_strength_m: float = DEFAULT_VIEWLESS_PRIOR_STRENGTH_M,
    channel_viral_info: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute platform-normalized, Bayesian-smoothed engagement score (0..100 or None)."""
    plat = str(row.get("platform") or "").strip().lower()
    views = row.get("views")
    published_at = row.get("published_at")
    collected_at = row.get("metrics_updated_at")
    age_hours, age_bucket = compute_video_age(published_at, collected_at)

    if (views is None or float(views) <= 0) and plat in VIEWLESS_PLATFORMS:
        return _evaluate_viewless_engagement(
            row,
            priors,
            plat=plat,
            published_at=published_at,
            collected_at=collected_at,
            age_hours=age_hours,
            age_bucket=age_bucket,
            viewless_prior_strength_m=viewless_prior_strength_m,
            channel_viral_info=channel_viral_info,
        )

    weights = (
        ENTERTAINMENT_METRIC_WEIGHTS.get(plat, _platform_weights(plat))
        if _is_entertainment_row(row)
        else _platform_weights(plat)
    )
    total_slots = len(weights) + 1  # supported interaction metrics + views
    present_slots = 1 if (views is not None and float(views) > 0) else 0
    available_counts: dict[str, float] = {}
    for metric in weights:
        col = _METRIC_COLUMN_MAP[metric]
        val = row.get(col)
        if val is not None and float(val) >= 0:
            available_counts[metric] = float(val)
            present_slots += 1

    metrics_coverage = round(present_slots / float(total_slots), 4) if total_slots > 0 else 0.0

    if views is None or float(views) <= 0 or not available_counts:
        return {
            "engagement_version": ENGAGEMENT_VERSION,
            "engagement_basis": "none",
            "engagement_score": None,
            "engagement_confidence": "none",
            "metrics_coverage": metrics_coverage,
            "published_at": published_at,
            "metrics_collected_at": collected_at,
            "video_age_hours": age_hours,
            "age_bucket": age_bucket,
            "views": int(views) if views is not None else None,
            "raw_rates": {},
            "smoothed_rates": {},
            "metric_scores": {},
            "flags": [],
            "prior_strength_m": prior_strength_m,
        }

    v_float = float(views)
    raw_rates: dict[str, float] = {}
    smoothed_rates: dict[str, float] = {}
    metric_scores: dict[str, float] = {}

    weight_sum = 0.0
    weighted_total = 0.0
    for metric, count in available_counts.items():
        prior = _resolve_prior(priors, plat, age_bucket, metric)
        raw_rate = min(1.0, count / v_float)
        smoothed = min(1.0, (count + prior_strength_m * prior) / (v_float + prior_strength_m))
        m_score = rate_to_score(smoothed, prior)

        raw_rates[metric] = round(raw_rate, 6)
        smoothed_rates[metric] = round(smoothed, 6)
        metric_scores[metric] = m_score

        w = weights[metric]
        weighted_total += w * m_score
        weight_sum += w

    engagement_score = round(weighted_total / weight_sum, 2) if weight_sum > 0 else None

    # Signal Disharmony Gate: cap paid-boost / swipe-past anomalies where views >= 10K
    # while like/view (< 0.5%) and comment/like (< 0.1%) collapse simultaneously.
    # Requires views, likes, AND comments to all be present (aligned with channel_baseline.py)
    # so videos with disabled/omitted comments are never falsely flagged as ads.
    flags: list[str] = []
    if engagement_score is not None and v_float >= _DISHARMONY_MIN_VIEWS:
        likes_cnt = available_counts.get("like")
        comments_cnt = available_counts.get("comment")
        if likes_cnt is not None and comments_cnt is not None:
            like_view_rate = likes_cnt / v_float
            comment_like_rate = comments_cnt / max(likes_cnt, 1.0)
            if (
                like_view_rate < _DISHARMONY_MAX_LIKE_VIEW_RATE
                and comment_like_rate < _DISHARMONY_MAX_COMMENT_LIKE_RATE
            ):
                flags.append("disharmony_ads_suspect")
                engagement_score = round(min(engagement_score, _DISHARMONY_SCORE_CAP), 2)

    engagement_score, viral_strength = _apply_channel_viral_bonus(
        engagement_score, flags, channel_viral_info
    )

    if v_float >= 1000 and metrics_coverage >= 0.75 and age_bucket != "unknown":
        confidence = "high"
    elif v_float >= 200 and metrics_coverage >= 0.50:
        confidence = "medium"
    else:
        confidence = "low"

    return {
        "engagement_version": ENGAGEMENT_VERSION,
        "engagement_basis": "views",
        "engagement_score": engagement_score,
        "engagement_confidence": confidence,
        "metrics_coverage": metrics_coverage,
        "published_at": published_at,
        "metrics_collected_at": collected_at,
        "video_age_hours": age_hours,
        "age_bucket": age_bucket,
        "views": int(v_float),
        "raw_rates": raw_rates,
        "smoothed_rates": smoothed_rates,
        "metric_scores": metric_scores,
        "flags": flags,
        "channel_viral_ratio": viral_strength,
        "prior_strength_m": prior_strength_m,
    }


def backfill_tiktok_published_at(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    *,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Fill missing TikTok published_at from 64-bit snowflake post_id without overwriting dates."""
    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_dir)
    scanned = 0
    updated = 0
    already_present = 0
    unparseable = 0
    now = utc_now_iso()

    with connect_db(root) as conn:
        rows = conn.execute(
            "SELECT video_key, post_id, bundle_relpath, published_at "
            "FROM videos WHERE platform = 'tiktok' ORDER BY video_key"
        ).fetchall()
        for row in rows:
            scanned += 1
            if row["published_at"]:
                already_present += 1
                continue
            decoded = decode_tiktok_snowflake_published_at(row["post_id"])
            if not decoded:
                unparseable += 1
                continue
            if not dry_run:
                bundle_dir = resolve_relpath(root, row["bundle_relpath"])
                manifest = _load_manifest(bundle_dir)
                if not manifest:
                    continue
                manifest["published_at"] = decoded
                manifest["published_at_source"] = "tiktok_snowflake_id"
                manifest["updated_at"] = now
                _sync_manifest_to_db(conn, root, manifest)
                _write_json_atomic(bundle_dir / "manifest.json", manifest)
            updated += 1

    return {
        "dry_run": dry_run,
        "scanned_tiktok": scanned,
        "already_present": already_present,
        "backfilled": updated,
        "unparseable": unparseable,
    }


def _load_assessment_value_and_rubric(
    root: Path,
    assessment_row: dict[str, Any] | None,
) -> tuple[str | None, float | None]:
    if not assessment_row:
        return None, None
    rubric_ver = str(assessment_row.get("rubric_version") or "").strip() or None
    relpath = str(assessment_row.get("relpath") or "").strip()
    if not relpath:
        return rubric_ver, None
    try:
        path = resolve_relpath(root, relpath)
        if not path.is_file():
            return rubric_ver, None
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError):
        return rubric_ver, None
    if not isinstance(data, dict):
        return rubric_ver, None
    quality = data.get("quality") if isinstance(data.get("quality"), dict) else {}
    rub = rubric_ver or str(data.get("rubric_version") or quality.get("rubric_version") or "")
    rub = rub.strip() or None
    explicit_val = quality.get("value_score")
    if isinstance(explicit_val, (int, float)) and not isinstance(explicit_val, bool):
        return rub, round(max(0.0, min(100.0, float(explicit_val))), 2)
    dims = quality.get("dimensions") if isinstance(quality.get("dimensions"), dict) else None
    return rub, extract_value_dimension_score(rub, dims)


def score_warehouse_engagement(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    *,
    video_keys: list[str] | None = None,
    content_weight: float = DEFAULT_WAREHOUSE_CONTENT_WEIGHT,
    engagement_weight: float = DEFAULT_WAREHOUSE_ENGAGEMENT_WEIGHT,
    value_weight: float = DEFAULT_WAREHOUSE_VALUE_WEIGHT,
    prior_strength_m: float = DEFAULT_PRIOR_STRENGTH_M,
    calibrate_rubrics: bool = True,
) -> dict[str, Any]:
    """Recompute engagement_score, rubric calibration, and selection_score (0 LLM tokens)."""
    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_dir)
    now = utc_now_iso()

    with connect_db_readonly(root) as ro_conn:
        all_rows = [
            dict(r) for r in ro_conn.execute("SELECT * FROM videos ORDER BY video_key").fetchall()
        ]
        # Load active auto_v3 assessment metadata for rubric calibration & value_score extraction.
        v3_by_key: dict[str, dict[str, Any]] = {}
        for arow in ro_conn.execute(
            "SELECT video_key, rubric_version, content_score, relpath "
            "FROM video_assessments WHERE version = 'auto_v3'"
        ).fetchall():
            v3_by_key[str(arow["video_key"])] = dict(arow)

    priors = build_cohort_priors(all_rows)
    rubric_calibration = (
        build_rubric_calibration(list(v3_by_key.values())) if calibrate_rubrics else {}
    )

    from feedcrawler.intelligence.predownload_triage import (
        evaluate_channel_viral_breakout,
        resolve_unfiltered_channel_baselines,
    )

    ch_baselines = resolve_unfiltered_channel_baselines(data_dir, all_rows)
    target_set = set(video_keys) if video_keys else None
    scored_with_engagement = 0
    content_only_count = 0
    unscored_count = 0
    disharmony_flagged = 0
    viral_breakout_flagged = 0
    by_confidence: dict[str, int] = {}
    by_age_bucket: dict[str, int] = {}
    by_basis: dict[str, int] = {}
    pending_db_updates: list[tuple[Any, ...]] = []

    for row in all_rows:
        if target_set is not None and row["video_key"] not in target_set:
            continue
        bundle_dir = resolve_relpath(root, row["bundle_relpath"])
        manifest = _load_manifest(bundle_dir)
        if not manifest:
            continue

        vkey = str(row["video_key"])
        viral_info = evaluate_channel_viral_breakout(row, ch_baselines.get(vkey))
        eng = evaluate_video_engagement(
            row,
            priors,
            prior_strength_m=prior_strength_m,
            channel_viral_info=viral_info,
        )
        c_score = (
            row.get("content_score")
            if row.get("content_score") is not None
            else row.get("quality_score")
        )
        rubric_ver, value_score = _load_assessment_value_and_rubric(root, v3_by_key.get(vkey))
        calibrated_cs = (
            calibrate_content_score(c_score, rubric_ver, rubric_calibration)
            if calibrate_rubrics
            else None
        )
        is_ch_viral = "channel_viral_breakout" in (eng.get("flags") or [])
        rank = compute_selection_score(
            c_score,
            eng["engagement_score"],
            eng["engagement_confidence"],
            content_weight=content_weight,
            engagement_weight=engagement_weight,
            calibrated_content_score=calibrated_cs,
            value_score=value_score,
            value_weight=value_weight if value_score is not None else 0.0,
            is_channel_viral=is_ch_viral,
        )
        if rubric_ver:
            rank["rubric_version"] = rubric_ver

        manifest["engagement"] = eng
        manifest["engagement_score"] = eng["engagement_score"]
        manifest["engagement_confidence"] = eng["engagement_confidence"]
        manifest["metrics_coverage"] = eng["metrics_coverage"]
        manifest["selection_score"] = rank["selection_score"]
        manifest["score_basis"] = rank["score_basis"]
        manifest["ranking"] = rank
        manifest["updated_at"] = now

        _write_json_atomic(bundle_dir / "manifest.json", manifest)
        pending_db_updates.append(
            (
                eng["engagement_score"],
                eng["engagement_confidence"],
                eng["metrics_coverage"],
                rank["selection_score"],
                rank["score_basis"],
                now,
                vkey,
            )
        )

        conf = eng["engagement_confidence"]
        by_confidence[conf] = by_confidence.get(conf, 0) + 1
        bucket = eng["age_bucket"]
        by_age_bucket[bucket] = by_age_bucket.get(bucket, 0) + 1
        basis = str(eng.get("engagement_basis") or "none")
        by_basis[basis] = by_basis.get(basis, 0) + 1
        if "disharmony_ads_suspect" in (eng.get("flags") or []):
            disharmony_flagged += 1
        if is_ch_viral:
            viral_breakout_flagged += 1

        if rank["score_basis"] == "content_plus_engagement":
            scored_with_engagement += 1
        elif rank["score_basis"] == "content_only":
            content_only_count += 1
        else:
            unscored_count += 1

    chunk_size = 100
    for idx in range(0, len(pending_db_updates), chunk_size):
        with connect_db(root) as conn:
            update_video_scores_batch(conn, pending_db_updates[idx : idx + chunk_size])

    return {
        "engagement_version": ENGAGEMENT_VERSION,
        "content_weight": content_weight,
        "value_weight": value_weight,
        "engagement_weight": engagement_weight,
        "prior_strength_m": prior_strength_m,
        "scored_with_engagement": scored_with_engagement,
        "content_only": content_only_count,
        "unscored": unscored_count,
        "disharmony_flagged": disharmony_flagged,
        "viral_breakout_flagged": viral_breakout_flagged,
        "by_confidence": by_confidence,
        "by_age_bucket": by_age_bucket,
        "by_basis": by_basis,
        "cohort_priors_count": len(priors),
        "rubric_calibration": rubric_calibration,
    }
