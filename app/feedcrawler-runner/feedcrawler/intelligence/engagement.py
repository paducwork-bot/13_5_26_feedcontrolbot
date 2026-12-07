"""Engagement Analyzer (Python/SQL, zero LLM tokens) for Video Intelligence Engine."""

from __future__ import annotations

import math
from datetime import UTC, datetime
from pathlib import Path
from statistics import median
from typing import Any

from feedcrawler.intelligence.ranking import (
    DEFAULT_CONTENT_WEIGHT,
    DEFAULT_ENGAGEMENT_WEIGHT,
    compute_selection_score,
)
from feedcrawler.warehouse import (
    _load_manifest,
    _sync_manifest_to_db,
    _write_json_atomic,
    connect_db,
    init_warehouse,
    resolve_relpath,
    utc_now_iso,
)

ENGAGEMENT_VERSION = "engagement.v1"
DEFAULT_PRIOR_STRENGTH_M = 500.0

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

_METRIC_COLUMN_MAP = {
    "like": "likes",
    "save": "saves",
    "share": "shares",
    "comment": "comments",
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


def _default_prior(platform: str, metric: str) -> float:
    plat = (platform or "").strip().lower()
    table = DEFAULT_PRIORS.get(plat, DEFAULT_PRIORS["_default"])
    return float(table.get(metric, DEFAULT_PRIORS["_default"].get(metric, 0.01)))


def build_cohort_priors(
    rows: list[dict[str, Any]],
    *,
    min_cohort_size: int = 5,
) -> dict[tuple[str, str, str], float]:
    """Compute empirical median rate priors per (platform, age_bucket, metric) with fallback."""
    bucket_samples: dict[tuple[str, str, str], list[float]] = {}
    platform_samples: dict[tuple[str, str], list[float]] = {}

    for row in rows:
        views = row.get("views")
        if views is None or float(views) < 100:
            continue
        v_float = float(views)
        plat = str(row.get("platform") or "").strip().lower()
        _, age_bucket = compute_video_age(row.get("published_at"), row.get("metrics_updated_at"))
        weights = _platform_weights(plat)
        for metric in weights:
            col = _METRIC_COLUMN_MAP[metric]
            cnt = row.get(col)
            if cnt is None or float(cnt) < 0:
                continue
            rate = min(1.0, float(cnt) / v_float)
            bucket_samples.setdefault((plat, age_bucket, metric), []).append(rate)
            platform_samples.setdefault((plat, metric), []).append(rate)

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


def rate_to_score(smoothed_rate: float, prior_rate: float) -> float:
    """Convert a Bayesian-smoothed rate relative to cohort prior into a bounded 0..100 score."""
    safe_rate = max(1e-6, float(smoothed_rate))
    safe_prior = max(1e-6, float(prior_rate))
    z = math.log2(safe_rate / safe_prior)
    # Center at 50 when rate == prior; smoothly approaches 0/100 without extreme outlier spikes
    score = 100.0 / (1.0 + math.exp(-0.95 * z))
    return round(max(0.0, min(100.0, score)), 2)


def evaluate_video_engagement(
    row: dict[str, Any],
    priors: dict[tuple[str, str, str], float],
    *,
    prior_strength_m: float = DEFAULT_PRIOR_STRENGTH_M,
) -> dict[str, Any]:
    """Compute platform-normalized, Bayesian-smoothed engagement score (0..100 or None)."""
    plat = str(row.get("platform") or "").strip().lower()
    weights = _platform_weights(plat)
    views = row.get("views")
    published_at = row.get("published_at")
    collected_at = row.get("metrics_updated_at")
    age_hours, age_bucket = compute_video_age(published_at, collected_at)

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

    if v_float >= 1000 and metrics_coverage >= 0.75 and age_bucket != "unknown":
        confidence = "high"
    elif v_float >= 200 and metrics_coverage >= 0.50:
        confidence = "medium"
    else:
        confidence = "low"

    return {
        "engagement_version": ENGAGEMENT_VERSION,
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


def score_warehouse_engagement(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    *,
    video_keys: list[str] | None = None,
    content_weight: float = DEFAULT_CONTENT_WEIGHT,
    engagement_weight: float = DEFAULT_ENGAGEMENT_WEIGHT,
    prior_strength_m: float = DEFAULT_PRIOR_STRENGTH_M,
) -> dict[str, Any]:
    """Recompute engagement_score and selection_score across warehouse (0 LLM tokens)."""
    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_dir)
    now = utc_now_iso()

    with connect_db(root) as conn:
        all_rows = [
            dict(r) for r in conn.execute("SELECT * FROM videos ORDER BY video_key").fetchall()
        ]
        priors = build_cohort_priors(all_rows)

        target_set = set(video_keys) if video_keys else None
        scored_with_engagement = 0
        content_only_count = 0
        unscored_count = 0
        by_confidence: dict[str, int] = {}
        by_age_bucket: dict[str, int] = {}

        for row in all_rows:
            if target_set is not None and row["video_key"] not in target_set:
                continue
            bundle_dir = resolve_relpath(root, row["bundle_relpath"])
            manifest = _load_manifest(bundle_dir)
            if not manifest:
                continue

            eng = evaluate_video_engagement(row, priors, prior_strength_m=prior_strength_m)
            c_score = (
                row.get("content_score")
                if row.get("content_score") is not None
                else row.get("quality_score")
            )
            rank = compute_selection_score(
                c_score,
                eng["engagement_score"],
                eng["engagement_confidence"],
                content_weight=content_weight,
                engagement_weight=engagement_weight,
            )

            manifest["engagement"] = eng
            manifest["engagement_score"] = eng["engagement_score"]
            manifest["engagement_confidence"] = eng["engagement_confidence"]
            manifest["metrics_coverage"] = eng["metrics_coverage"]
            manifest["selection_score"] = rank["selection_score"]
            manifest["score_basis"] = rank["score_basis"]
            manifest["ranking"] = rank
            manifest["updated_at"] = now

            _sync_manifest_to_db(conn, root, manifest)
            _write_json_atomic(bundle_dir / "manifest.json", manifest)

            conf = eng["engagement_confidence"]
            by_confidence[conf] = by_confidence.get(conf, 0) + 1
            bucket = eng["age_bucket"]
            by_age_bucket[bucket] = by_age_bucket.get(bucket, 0) + 1

            if rank["score_basis"] == "content_plus_engagement":
                scored_with_engagement += 1
            elif rank["score_basis"] == "content_only":
                content_only_count += 1
            else:
                unscored_count += 1

    return {
        "engagement_version": ENGAGEMENT_VERSION,
        "content_weight": content_weight,
        "engagement_weight": engagement_weight,
        "prior_strength_m": prior_strength_m,
        "scored_with_engagement": scored_with_engagement,
        "content_only": content_only_count,
        "unscored": unscored_count,
        "by_confidence": by_confidence,
        "by_age_bucket": by_age_bucket,
        "cohort_priors_count": len(priors),
    }
