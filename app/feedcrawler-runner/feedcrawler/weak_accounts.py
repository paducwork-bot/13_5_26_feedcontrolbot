"""Weak-channel & inactivity audit, Telegram review sync, and archived-channel video purge.

Evaluates monitored channels across two distinct cleanup paths without penalizing
healthy viral-vs-flop variance (``1hit_spike``, ``high_variance``, or P2 consistency):
  Path A — Weak quality (strict ``audit_score < 50/100`` + strong-content/audience guards):
    1. Poor content quality (low calibrated ``content_score`` & near-zero A/B grade rate)
    2. Off-tone / scattered topics (only on genuinely low-scoring channels)
    3. Erratic or weak editing / format style (from ``auto_v3`` editing/production dims)
    4. Excessive flops (high share of mature posts below platform floor, protecting
       strong-content niche channels)
    Plus hard integrity red flags (suspected paid boost, low-quality hard-sell, or
    combined zombie followers + dead comments).
  Path B — Verified inactivity (``>= 60 days`` without a new post):
    Backed by a fresh live scan (``channel_baselines.json`` or ``_catalog/jobs/*.json``).
    Inactive-only channels with healthy old content set ``preserve_warehouse_videos=True``
    so archiving stops crawling/checking while preserving their local warehouse videos.
"""

from __future__ import annotations

import json
import logging
import math
import os
import sqlite3
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from statistics import mean, median
from typing import Any

from feedcrawler.channel_baseline import load_channel_baselines
from feedcrawler.config import runner_data_dir
from feedcrawler.intelligence.account_scoring import (
    _load_catalog_job_profiles,
    _safe_int,
    evaluate_warehouse_channels,
    split_organic_baseline,
)
from feedcrawler.intelligence.engagement import parse_iso_timestamp
from feedcrawler.intelligence.schemas import ALL_RUBRICS
from feedcrawler.taste_profile import extract_handle_key, normalize_account_url
from feedcrawler.warehouse import (
    purge_channel_videos_from_warehouse,
    warehouse_db_path,
    warehouse_root,
)

LOGGER = logging.getLogger(__name__)

SUPPORTED_WEAK_PLATFORMS: frozenset[str] = frozenset({"tiktok", "youtube", "douyin", "bilibili"})
DEFAULT_WEAK_ACCOUNT_BATCH_SIZE = 5
DEFAULT_WEAK_AUDIT_MAX_SCORE = 50.0
DEFAULT_WEAK_INACTIVE_DAYS = 60
INACTIVE_OBSERVATION_MAX_AGE_DAYS = 45
HARD_INTEGRITY_FLAGS: frozenset[str] = frozenset(
    {"suspected_paid_boost", "zombie_and_dead_comments"}
)

EDIT_PRODUCTION_DIM_KEYS: frozenset[str] = frozenset(
    {
        "editing_production",
        "production",
        "visual_presentation",
        "visual_appeal",
        "visual_quality",
        "composition",
    }
)
_RUBRIC_MAXIMA_BY_VERSION: dict[str, dict[str, int]] = {
    rubric.version: rubric.maxima_map for rubric in ALL_RUBRICS
}

# Platform absolute flop floors for mature posts (likes floor + optional views floor)
PLATFORM_FLOP_FLOORS: dict[str, tuple[int, int]] = {
    "tiktok": (1_000, 15_000),
    "douyin": (1_000, 15_000),
    "youtube": (200, 5_000),
    "bilibili": (200, 5_000),
}

FLAG_LABELS_VI: dict[str, str] = {
    "poor_content_quality": "Chất lượng nội dung kém hẳn",
    "off_tone_topics": "Topic video lệch tông",
    "erratic_edit_style": "Cách edit/format lệch tông",
    "weak_edit_production": "Chất lượng edit/hình ảnh yếu",
    "excessive_flops": "Lượng video flop quá nhiều",
    "zombie_and_dead_comments": "Follow ảo & comment chết",
    "suspected_paid_boost": "Nghi chạy ads/buff",
    "hard_sell": "Bán hàng dày",
    "inactive_channel": "Lâu không đăng bài mới",
}


def weak_account_review_enabled() -> bool:
    raw = os.environ.get("WEAK_ACCOUNT_REVIEW_ENABLED", "1").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def weak_account_batch_size(override: int | None = None) -> int:
    if override is not None:
        return max(1, min(10, int(override)))
    raw = os.environ.get("WEAK_ACCOUNT_BATCH_SIZE", "").strip()
    if raw.isdigit():
        return max(1, min(10, int(raw)))
    return DEFAULT_WEAK_ACCOUNT_BATCH_SIZE


def weak_account_max_audit_score(override: float | None = None) -> float:
    if override is not None and math.isfinite(float(override)):
        return max(10.0, min(90.0, float(override)))
    raw = os.environ.get("WEAK_ACCOUNT_MAX_AUDIT_SCORE", "").strip()
    if raw:
        try:
            val = float(raw)
            if math.isfinite(val):
                return max(10.0, min(90.0, val))
        except ValueError:
            pass
    return DEFAULT_WEAK_AUDIT_MAX_SCORE


def weak_account_inactive_days(override: int | None = None) -> int:
    if override is not None:
        return max(14, min(365, int(override)))
    raw = os.environ.get("WEAK_ACCOUNT_INACTIVE_DAYS", "").strip()
    if raw.isdigit():
        return max(14, min(365, int(raw)))
    return DEFAULT_WEAK_INACTIVE_DAYS


def _load_channel_edit_scores(
    root: Path,
    by_url: dict[str, dict[str, Any]],
    by_hk: dict[tuple[str, str], dict[str, Any]],
) -> dict[str, list[float]]:
    """Load per-channel normalized editing/production/visual scores (0..100) from auto_v3."""
    db_path = warehouse_db_path(root)
    if not db_path.is_file():
        return {}

    chan_edits: dict[str, list[float]] = {}
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        tables = {
            r[0]
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        if "videos" not in tables or "video_assessments" not in tables:
            return {}
        rows = conn.execute(
            """
            SELECT v.platform, v.profile_url, v.account_handle,
                   a.rubric_version, a.relpath, a.content_score
            FROM videos v
            JOIN video_assessments a
              ON a.video_key = v.video_key AND a.version = 'auto_v3'
            WHERE a.content_score > 0 AND a.relpath IS NOT NULL
            """
        ).fetchall()
    finally:
        conn.close()

    for row in rows:
        relpath = str(row["relpath"] or "").strip()
        if not relpath:
            continue
        assessment_path = root / relpath
        if not assessment_path.is_file():
            continue
        try:
            payload = json.loads(assessment_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        quality = payload.get("quality") if isinstance(payload, dict) else None
        if not isinstance(quality, dict):
            continue
        rubric_ver = str(quality.get("rubric_version") or row["rubric_version"] or "").strip()
        maxima = _RUBRIC_MAXIMA_BY_VERSION.get(rubric_ver)
        dims = quality.get("dimensions")
        if not maxima or not isinstance(dims, dict):
            continue
        num = 0.0
        den = 0.0
        for dim_key, raw_score in dims.items():
            if (
                dim_key in EDIT_PRODUCTION_DIM_KEYS
                and dim_key in maxima
                and isinstance(raw_score, (int, float))
                and not isinstance(raw_score, bool)
            ):
                num += float(raw_score)
                den += float(maxima[dim_key])
        if den <= 0.0:
            continue
        edit_pct = round(max(0.0, min(100.0, 100.0 * num / den)), 1)

        plat = str(row["platform"] or "").strip().lower()
        purl = normalize_account_url(row["profile_url"])
        handle = str(row["account_handle"] or "").strip().lstrip("@")
        hk = extract_handle_key(row["profile_url"], plat, handle)
        job = by_url.get(purl) if purl else None
        if job is None and hk:
            job = by_hk.get(hk)
        if job is None and plat and handle:
            job = by_hk.get((plat, handle.lower()))

        if job and job.get("_norm_url"):
            cid = f"{plat}|{job['_norm_url']}"
        elif purl:
            cid = f"{plat}|{purl}"
        elif handle:
            cid = f"{plat}|@{handle.lower()}"
        else:
            cid = f"{plat}|unknown"
        chan_edits.setdefault(cid, []).append(edit_pct)

    return chan_edits


def _load_channel_latest_warehouse_posts(
    root: Path,
    by_url: dict[str, dict[str, Any]],
    by_hk: dict[tuple[str, str], dict[str, Any]],
) -> dict[str, datetime]:
    """Load the newest warehouse video ``published_at`` per canonical channel ID."""
    db_path = warehouse_db_path(root)
    if not db_path.is_file():
        return {}

    latest_by_cid: dict[str, datetime] = {}
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        tables = {
            r[0]
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        if "videos" not in tables:
            return {}
        rows = conn.execute(
            """
            SELECT platform, profile_url, account_handle, published_at
            FROM videos
            WHERE published_at IS NOT NULL AND published_at != ''
            """
        ).fetchall()
    finally:
        conn.close()

    for row in rows:
        pub_dt = parse_iso_timestamp(str(row["published_at"] or ""))
        if pub_dt is None:
            continue
        plat = str(row["platform"] or "").strip().lower()
        purl = normalize_account_url(row["profile_url"])
        handle = str(row["account_handle"] or "").strip().lstrip("@")
        hk = extract_handle_key(row["profile_url"], plat, handle)
        job = by_url.get(purl) if purl else None
        if job is None and hk:
            job = by_hk.get(hk)
        if job is None and plat and handle:
            job = by_hk.get((plat, handle.lower()))

        if job and job.get("_norm_url"):
            cid = f"{plat}|{job['_norm_url']}"
        elif purl:
            cid = f"{plat}|{purl}"
        elif handle:
            cid = f"{plat}|@{handle.lower()}"
        else:
            cid = f"{plat}|unknown"

        prev = latest_by_cid.get(cid)
        if prev is None or pub_dt > prev:
            latest_by_cid[cid] = pub_dt

    return latest_by_cid


def compute_channel_inactivity(
    *,
    baseline: dict[str, Any] | None = None,
    job: dict[str, Any] | None = None,
    latest_warehouse_post_at: datetime | None = None,
    now: datetime | None = None,
    max_observation_age_days: int = INACTIVE_OBSERVATION_MAX_AGE_DAYS,
) -> dict[str, Any] | None:
    """Compute verified channel inactivity from recent live channel scans.

    Requires a recent live observation (within ``max_observation_age_days``) from
    either ``channel_baselines.json`` or ``_catalog/jobs/*.json`` so channels that
    merely haven't been crawled recently are never misclassified as inactive.
    """
    ref_now = (now or datetime.now(UTC)).astimezone(UTC)
    max_obs_sec = max(1, int(max_observation_age_days)) * 86400.0
    candidates: list[tuple[datetime, datetime, str]] = []

    if isinstance(baseline, dict):
        bl_lp = parse_iso_timestamp(str(baseline.get("latest_post_at") or ""))
        bl_obs = parse_iso_timestamp(
            str(baseline.get("latest_post_observed_at") or baseline.get("updated_at") or "")
        )
        if bl_lp is not None and bl_obs is not None:
            obs_age = (ref_now - bl_obs).total_seconds()
            if -86400.0 <= obs_age <= max_obs_sec:
                candidates.append((bl_obs, bl_lp, "baseline_scan"))

    if isinstance(job, dict):
        job_obs = parse_iso_timestamp(str(job.get("observed_at") or ""))
        if job_obs is not None:
            obs_age = (ref_now - job_obs).total_seconds()
            if -86400.0 <= obs_age <= max_obs_sec:
                post_dts = [
                    dt
                    for po in (job.get("posts") or [])
                    if isinstance(po, dict)
                    and (dt := parse_iso_timestamp(str(po.get("published_at") or ""))) is not None
                ]
                if post_dts:
                    candidates.append((job_obs, max(post_dts), "catalog_snapshot"))

    if not candidates and isinstance(baseline, dict) and latest_warehouse_post_at is not None:
        bl_upd = parse_iso_timestamp(str(baseline.get("updated_at") or ""))
        scanned = _safe_int(baseline.get("scanned_count"))
        too_fresh = _safe_int(baseline.get("too_fresh_count"))
        mature_window = _safe_int(baseline.get("mature_window_count"))
        window_days = max(1, _safe_int(baseline.get("window_days")) or 30)
        if (
            bl_upd is not None
            and scanned is not None
            and scanned > 0
            and too_fresh == 0
            and mature_window == 0
            and -86400.0 <= (ref_now - bl_upd).total_seconds() <= max_obs_sec
        ):
            wh_dt = latest_warehouse_post_at.astimezone(UTC)
            if wh_dt <= bl_upd - timedelta(days=window_days):
                candidates.append((bl_upd, wh_dt, "baseline_zero_window_warehouse"))

    if not candidates:
        return None

    # Use the freshest live observation, and guard against any newer downloaded warehouse video.
    candidates.sort(key=lambda item: item[0], reverse=True)
    obs_dt, latest_dt, source = candidates[0]
    if latest_warehouse_post_at is not None:
        wh_dt = latest_warehouse_post_at.astimezone(UTC)
        if wh_dt > latest_dt:
            latest_dt = wh_dt

    days_since = max(0.0, (ref_now - latest_dt).total_seconds() / 86400.0)
    return {
        "latest_post_at": latest_dt.astimezone(UTC)
        .isoformat(timespec="seconds")
        .replace("+00:00", "Z"),
        "observed_at": obs_dt.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "days_since_last_post": round(days_since, 1),
        "source": source,
    }


def compute_channel_flop_stats(
    platform: str,
    posts: list[dict[str, Any]],
) -> dict[str, Any]:
    """Measure mature-post flop ratio without punishing healthy viral-vs-normal variance."""
    plat = str(platform or "").strip().lower()
    likes_floor, views_floor = PLATFORM_FLOP_FLOORS.get(plat, (1_000, 15_000))
    if len(posts) < 5:
        return {
            "sample_posts_count": len(posts),
            "flop_count": None,
            "flop_ratio": None,
            "snap_med_likes": None,
        }
    organic_posts = split_organic_baseline(posts).get("organic_posts") or []
    if len(organic_posts) < 5:
        return {
            "sample_posts_count": len(organic_posts),
            "flop_count": None,
            "flop_ratio": None,
            "snap_med_likes": None,
        }

    likes_vals: list[int] = []
    flop_count = 0
    for post in organic_posts:
        lk = _safe_int(post.get("likes"))
        vw = _safe_int(post.get("views"))
        if lk is not None:
            likes_vals.append(lk)
        is_flop = (lk is not None and lk < likes_floor) and (vw is None or vw < views_floor)
        if is_flop:
            flop_count += 1

    sample_n = len(organic_posts)
    return {
        "sample_posts_count": sample_n,
        "flop_count": flop_count,
        "flop_ratio": round(flop_count / float(sample_n), 3),
        "snap_med_likes": int(round(median(likes_vals))) if likes_vals else None,
    }


def audit_weak_channel(
    channel: dict[str, Any],
    *,
    mean_edit_score: float | None = None,
    flop_stats: dict[str, Any] | None = None,
    inactivity_stats: dict[str, Any] | None = None,
    max_audit_score: float | None = None,
    inactive_days: int | None = None,
) -> dict[str, Any] | None:
    """Audit one channel on strict weak-quality (<50) and verified inactivity (>=60d) paths."""
    if not isinstance(channel, dict):
        return None
    confidence = str(channel.get("confidence") or "").strip().lower()
    platform = str(channel.get("platform") or "").strip().lower()
    if platform not in SUPPORTED_WEAK_PLATFORMS:
        return None
    profile_url = str(channel.get("profile_url") or "").strip()
    handle = str(channel.get("handle") or "").strip().lstrip("@")
    if not profile_url and not handle:
        return None

    metrics = channel.get("metrics") if isinstance(channel.get("metrics"), dict) else {}
    pillars = channel.get("pillars") if isinstance(channel.get("pillars"), dict) else {}
    raw_flags = {str(fl).strip() for fl in (channel.get("flags") or []) if str(fl).strip()}

    n_classified = int(metrics.get("classified_videos_count") or 0)
    mean_cs = metrics.get("mean_calibrated_content_score")
    if not isinstance(mean_cs, (int, float)) or isinstance(mean_cs, bool):
        mean_cs = None
    else:
        mean_cs = round(float(mean_cs), 1)

    ab_rate = metrics.get("ab_rate")
    if not isinstance(ab_rate, (int, float)) or isinstance(ab_rate, bool):
        ab_rate = None
    else:
        ab_rate = round(float(ab_rate), 3)

    dom_macro = metrics.get("dom_macro_share")
    if not isinstance(dom_macro, (int, float)) or isinstance(dom_macro, bool):
        dom_macro = None
    else:
        dom_macro = round(float(dom_macro), 3)

    dom_format = metrics.get("dom_format_share")
    if not isinstance(dom_format, (int, float)) or isinstance(dom_format, bool):
        dom_format = None
    else:
        dom_format = round(float(dom_format), 3)

    cs_std = metrics.get("content_score_std")
    if not isinstance(cs_std, (int, float)) or isinstance(cs_std, bool):
        cs_std = None
    else:
        cs_std = round(float(cs_std), 2)

    p4_coh = float(pillars.get("content_coherence") or 60.0)
    p5_val = float(pillars.get("content_value_integrity") or 60.0)

    eff_edit = (
        round(float(mean_edit_score), 1)
        if isinstance(mean_edit_score, (int, float)) and not isinstance(mean_edit_score, bool)
        else (
            round(float(metrics["mean_edit_score"]), 1)
            if isinstance(metrics.get("mean_edit_score"), (int, float))
            and not isinstance(metrics.get("mean_edit_score"), bool)
            else None
        )
    )

    eff_flop = flop_stats if isinstance(flop_stats, dict) else {}
    flop_ratio = eff_flop.get("flop_ratio")
    if not isinstance(flop_ratio, (int, float)) or isinstance(flop_ratio, bool):
        raw_fr = metrics.get("flop_ratio")
        flop_ratio = (
            round(float(raw_fr), 3)
            if isinstance(raw_fr, (int, float)) and not isinstance(raw_fr, bool)
            else None
        )
    else:
        flop_ratio = round(float(flop_ratio), 3)
    flop_count = eff_flop.get("flop_count", metrics.get("flop_count"))
    sample_posts_count = eff_flop.get("sample_posts_count", metrics.get("sample_posts_count"))
    snap_med_likes = eff_flop.get("snap_med_likes", metrics.get("med_likes"))

    eff_inact = inactivity_stats if isinstance(inactivity_stats, dict) else {}
    raw_days_inactive = eff_inact.get("days_since_last_post", metrics.get("days_since_last_post"))
    days_since_last_post = (
        round(float(raw_days_inactive), 1)
        if isinstance(raw_days_inactive, (int, float))
        and not isinstance(raw_days_inactive, bool)
        and math.isfinite(float(raw_days_inactive))
        and float(raw_days_inactive) >= 0.0
        else None
    )
    latest_post_at = eff_inact.get("latest_post_at") or metrics.get("latest_post_at")
    inactivity_observed_at = eff_inact.get("observed_at")
    inactivity_source = eff_inact.get("source")

    eff_inactive_days = weak_account_inactive_days(inactive_days)
    eff_max_score = weak_account_max_audit_score(max_audit_score)
    is_inactive = bool(
        days_since_last_post is not None and days_since_last_post >= float(eff_inactive_days)
    )

    # Path A: Quality/integrity weak audit (requires non-provisional evaluation).
    quality_reasons: list[str] = []
    quality_audit_score: float | None = None
    if confidence and confidence != "provisional":
        # Protections: never flag strong-content channels (incl. niche high-value accounts
        # like @swr3online) or high-engagement low-flop channels for soft quality/drift axes.
        good_content = bool(
            mean_cs is not None
            and ((mean_cs >= 68.0 and (ab_rate or 0.0) >= 0.40) or mean_cs >= 72.0)
        )
        strong_audience = bool(
            isinstance(snap_med_likes, (int, float))
            and not isinstance(snap_med_likes, bool)
            and snap_med_likes >= 10_000
            and (flop_ratio is None or flop_ratio <= 0.20)
        )

        # Axis 1: Genuinely poor content quality (>=4 scored videos).
        poor_content_quality = bool(
            n_classified >= 4
            and mean_cs is not None
            and not good_content
            and (
                (mean_cs < 48.0 and (ab_rate is None or ab_rate <= 0.15))
                or (
                    mean_cs < 54.0
                    and (ab_rate is None or ab_rate <= 0.10)
                    and not strong_audience
                    and (
                        (eff_edit is not None and eff_edit < 50.0)
                        or (flop_ratio is not None and flop_ratio >= 0.55)
                    )
                )
                or (
                    p5_val < 40.0
                    and mean_cs < 52.0
                    and (ab_rate is None or ab_rate <= 0.10)
                    and not strong_audience
                )
            )
        )

        # Axis 2 & 3 raw signals: off-tone topics, erratic edit format, weak edit/production.
        off_topic_raw = bool(n_classified >= 4 and dom_macro is not None and dom_macro < 0.42)
        erratic_edit_raw = bool(
            n_classified >= 4
            and (
                (dom_format is not None and dom_format < 0.45)
                or (cs_std is not None and cs_std >= 12.0)
            )
        )
        weak_edit_raw = bool(eff_edit is not None and eff_edit < 50.0)

        # Axis 4: Excessive flops (never punishes strong-content niche channels or 1hit_spike).
        excessive_flops = False
        if flop_ratio is not None and not good_content:
            if flop_ratio >= 0.75 and (snap_med_likes is None or snap_med_likes < 500):
                excessive_flops = True
            elif (
                flop_ratio >= 0.65
                and (snap_med_likes is None or snap_med_likes < 600)
                and (
                    poor_content_quality
                    or weak_edit_raw
                    or erratic_edit_raw
                    or "zombie_follower" in raw_flags
                    or "dead_comments" in raw_flags
                    or (mean_cs is not None and mean_cs < 58.0)
                )
            ):
                excessive_flops = True

        if poor_content_quality:
            quality_reasons.append("poor_content_quality")
        if (
            off_topic_raw
            and not good_content
            and not strong_audience
            and (
                poor_content_quality
                or excessive_flops
                or (erratic_edit_raw and mean_cs is not None and mean_cs < 56.0)
                or (weak_edit_raw and mean_cs is not None and mean_cs < 56.0)
            )
        ):
            quality_reasons.append("off_tone_topics")
        if (
            erratic_edit_raw
            and not good_content
            and not strong_audience
            and (
                poor_content_quality
                or excessive_flops
                or (off_topic_raw and mean_cs is not None and mean_cs < 56.0)
                or (weak_edit_raw and mean_cs is not None and mean_cs < 56.0)
            )
        ):
            quality_reasons.append("erratic_edit_style")
        if (
            weak_edit_raw
            and not good_content
            and not strong_audience
            and (
                poor_content_quality or excessive_flops or (mean_cs is not None and mean_cs < 52.0)
            )
        ):
            quality_reasons.append("weak_edit_production")
        if excessive_flops:
            quality_reasons.append("excessive_flops")

        # Hard integrity red flags (never 1hit_spike / high_variance / P2).
        if "suspected_paid_boost" in raw_flags:
            quality_reasons.append("suspected_paid_boost")
        if "hard_sell" in raw_flags and not good_content and (mean_cs is None or mean_cs < 58.0):
            quality_reasons.append("hard_sell")
        if "zombie_follower" in raw_flags and "dead_comments" in raw_flags and not good_content:
            quality_reasons.append("zombie_and_dead_comments")

        if quality_reasons:
            quality_part = mean_cs if mean_cs is not None else 60.0
            edit_part = eff_edit if eff_edit is not None else quality_part
            flop_part = (1.0 - flop_ratio) * 100.0 if flop_ratio is not None else 65.0
            quality_audit_score = round(
                max(
                    0.0,
                    min(
                        100.0,
                        0.35 * quality_part
                        + 0.20 * edit_part
                        + 0.20 * p4_coh
                        + 0.25 * flop_part
                        - len(quality_reasons) * 4.0,
                    ),
                ),
                1,
            )
            has_hard_integrity = any(r in HARD_INTEGRITY_FLAGS for r in quality_reasons)
            if not has_hard_integrity and quality_audit_score >= eff_max_score:
                quality_reasons = []
                quality_audit_score = None

    reasons = list(quality_reasons)
    if is_inactive:
        reasons.append("inactive_channel")

    if not reasons:
        return None

    is_inactive_only = bool(is_inactive and not quality_reasons)
    if quality_audit_score is not None:
        audit_score = quality_audit_score
    else:
        raw_aqs = channel.get("account_quality_score")
        if isinstance(raw_aqs, (int, float)) and not isinstance(raw_aqs, bool):
            audit_score = round(max(0.0, min(100.0, float(raw_aqs))), 1)
        elif mean_cs is not None:
            audit_score = round(max(0.0, min(100.0, mean_cs)), 1)
        else:
            audit_score = 60.0

    return {
        "audit_score": audit_score,
        "reasons": reasons,
        "preserve_warehouse_videos": is_inactive_only,
        "mean_content_score": mean_cs,
        "ab_rate": ab_rate,
        "mean_edit_score": eff_edit,
        "dom_macro_share": dom_macro,
        "dom_format_share": dom_format,
        "content_score_std": cs_std,
        "flop_ratio": flop_ratio,
        "flop_count": flop_count,
        "sample_posts_count": sample_posts_count,
        "snap_med_likes": snap_med_likes,
        "latest_post_at": latest_post_at,
        "days_since_last_post": days_since_last_post,
        "inactivity_observed_at": inactivity_observed_at,
        "inactivity_source": inactivity_source,
    }


def is_weak_account_candidate(channel: dict[str, Any]) -> bool:
    """Return True when a channel fails the strict weak-quality or inactivity audit."""
    return audit_weak_channel(channel) is not None


def format_weak_reason_summary(
    audit_score: float,
    reasons: list[str],
    *,
    days_since_last_post: float | None = None,
    preserve_warehouse_videos: bool = False,
) -> str:
    if preserve_warehouse_videos and reasons == ["inactive_channel"]:
        if days_since_last_post is not None:
            return (
                f"Lâu không đăng bài mới ({int(round(days_since_last_post))} ngày, "
                "giữ video trong kho)"
            )
        return "Lâu không đăng bài mới (giữ video trong kho)"
    labels = [FLAG_LABELS_VI.get(fl, fl) for fl in reasons if fl]
    if labels:
        return f"Điểm rà soát {audit_score:.1f}/100: " + ", ".join(labels[:4])
    return f"Điểm rà soát {audit_score:.1f}/100: Kênh chất lượng yếu"


def select_weak_account_candidates(
    evaluation: dict[str, Any],
    *,
    data_dir: str | Path | None = None,
    warehouse_dir: str | Path | None = None,
    edit_scores_by_cid: dict[str, list[float]] | None = None,
    job_profiles: tuple[dict[str, dict[str, Any]], dict[tuple[str, str], dict[str, Any]]]
    | None = None,
    channel_baselines: dict[str, dict[str, Any]] | None = None,
    latest_warehouse_posts_by_cid: dict[str, datetime] | None = None,
    now: datetime | None = None,
    max_audit_score: float | None = None,
    inactive_days: int | None = None,
) -> list[dict[str, Any]]:
    """Filter and serialize weak-quality (<50) and inactive (>=60d) channels."""
    channels = evaluation.get("channels")
    if not isinstance(channels, list):
        return []

    by_url: dict[str, dict[str, Any]] = {}
    by_hk: dict[tuple[str, str], dict[str, Any]] = {}
    if job_profiles is not None:
        by_url, by_hk = job_profiles
    elif data_dir is not None:
        by_url, by_hk = _load_catalog_job_profiles(runner_data_dir(data_dir))

    baselines_by_url: dict[str, dict[str, Any]] = {}
    raw_baselines = (
        channel_baselines
        if channel_baselines is not None
        else (load_channel_baselines(runner_data_dir(data_dir)) if data_dir is not None else {})
    )
    for raw_url, bl_entry in (raw_baselines or {}).items():
        if not isinstance(bl_entry, dict):
            continue
        norm_bl = normalize_account_url(raw_url or bl_entry.get("profile_url"))
        if norm_bl:
            baselines_by_url[norm_bl] = bl_entry

    chan_edits = edit_scores_by_cid
    wh_latest = latest_warehouse_posts_by_cid
    if warehouse_dir is not None or data_dir is not None:
        root = warehouse_root(warehouse_dir=warehouse_dir, data_dir=data_dir)
        if chan_edits is None:
            chan_edits = _load_channel_edit_scores(root, by_url, by_hk)
        if wh_latest is None:
            wh_latest = _load_channel_latest_warehouse_posts(root, by_url, by_hk)
    chan_edits = chan_edits or {}
    wh_latest = wh_latest or {}

    selected: list[tuple[int, float, float, int, str, dict[str, Any]]] = []
    seen_norm_urls: set[str] = set()
    scoring_version = str(evaluation.get("scoring_version") or "account_quality.v2")

    def _append_candidate(
        ch: dict[str, Any],
        audit: dict[str, Any],
        *,
        platform: str,
        profile_url: str,
        handle: str,
        display_name: str,
    ) -> None:
        pillars = ch.get("pillars") if isinstance(ch.get("pillars"), dict) else {}
        metrics = ch.get("metrics") if isinstance(ch.get("metrics"), dict) else {}
        reasons = list(audit["reasons"])
        audit_score = float(audit["audit_score"])
        preserve_videos = bool(audit.get("preserve_warehouse_videos"))
        days_inactive = audit.get("days_since_last_post")
        tier = str(ch.get("tier") or "C").strip().upper()
        confidence = str(ch.get("confidence") or "medium").strip().lower()

        payload = {
            "profile_url": profile_url,
            "platform": platform,
            "handle": handle or None,
            "display_name": display_name or None,
            "aqs_score": audit_score,
            "tier": tier,
            "confidence": confidence,
            "warehouse_videos": int(ch.get("warehouse_videos") or 0),
            "followers": metrics.get("followers"),
            "med_likes": audit.get("snap_med_likes")
            if audit.get("snap_med_likes") is not None
            else metrics.get("med_likes"),
            "p2_consistency": pillars.get("consistency_stability"),
            "pillars": {k: v for k, v in pillars.items() if isinstance(v, (int, float))},
            "flags": reasons,
            "reason_summary": format_weak_reason_summary(
                audit_score,
                reasons,
                days_since_last_post=days_inactive,
                preserve_warehouse_videos=preserve_videos,
            ),
            "evidence": {
                "audit_version": "weak_audit.v3",
                "scoring_version": scoring_version,
                "raw_aqs_score": ch.get("account_quality_score"),
                "preserve_warehouse_videos": preserve_videos,
                "mean_content_score": audit["mean_content_score"],
                "ab_rate": audit["ab_rate"],
                "mean_edit_score": audit["mean_edit_score"],
                "dom_macro_share": audit["dom_macro_share"],
                "dom_format_share": audit["dom_format_share"],
                "content_score_std": audit["content_score_std"],
                "flop_ratio": audit["flop_ratio"],
                "flop_count": audit["flop_count"],
                "sample_posts_count": audit["sample_posts_count"],
                "snap_med_likes": audit["snap_med_likes"],
                "latest_post_at": audit.get("latest_post_at"),
                "days_since_last_post": days_inactive,
                "inactivity_observed_at": audit.get("inactivity_observed_at"),
                "inactivity_source": audit.get("inactivity_source"),
            },
        }
        # Weak-quality channels first (lowest score first), then inactive-only (most stale first).
        sort_group = 1 if preserve_videos else 0
        primary_rank = (
            -(float(days_inactive) if days_inactive is not None else 0.0)
            if preserve_videos
            else audit_score
        )
        selected.append(
            (sort_group, primary_rank, audit_score, -len(reasons), profile_url or handle, payload)
        )

    for ch in channels:
        if not isinstance(ch, dict):
            continue
        platform = str(ch.get("platform") or "").strip().lower()
        profile_url = str(ch.get("profile_url") or "").strip()
        handle = str(ch.get("handle") or "").strip().lstrip("@")
        display_name = str(ch.get("display_name") or handle or "").strip()
        cid = str(ch.get("cid") or "")
        purl = normalize_account_url(profile_url)
        if purl:
            seen_norm_urls.add(purl)

        edits = chan_edits.get(cid) or []
        mean_edit = round(mean(edits), 1) if len(edits) >= 3 else None

        job: dict[str, Any] | None = None
        flop_stats: dict[str, Any] | None = None
        if by_url or by_hk:
            hk = extract_handle_key(profile_url, platform, handle)
            job = by_url.get(purl) if purl else None
            if job is None and hk:
                job = by_hk.get(hk)
            if job is None and platform and handle:
                job = by_hk.get((platform, handle.lower()))
            snap_posts = (
                [po for po in (job.get("posts") or []) if isinstance(po, dict)] if job else []
            )
            if len(snap_posts) >= 5:
                flop_stats = compute_channel_flop_stats(platform, snap_posts)

        bl = baselines_by_url.get(purl) if purl else None
        if bl is None and job and job.get("_norm_url"):
            bl = baselines_by_url.get(str(job["_norm_url"]))
        inactivity_stats = compute_channel_inactivity(
            baseline=bl,
            job=job,
            latest_warehouse_post_at=wh_latest.get(cid),
            now=now,
        )

        audit = audit_weak_channel(
            ch,
            mean_edit_score=mean_edit,
            flop_stats=flop_stats,
            inactivity_stats=inactivity_stats,
            max_audit_score=max_audit_score,
            inactive_days=inactive_days,
        )
        if audit is None:
            continue
        _append_candidate(
            ch,
            audit,
            platform=platform,
            profile_url=profile_url,
            handle=handle,
            display_name=display_name,
        )

    # Also catch monitored channels with 0 warehouse videos that have verified inactivity
    # in channel_baselines.json or _catalog/jobs/*.json (Worker filters to active Links).
    extra_urls = set(baselines_by_url.keys()) | set(by_url.keys())
    for norm_url in sorted(extra_urls - seen_norm_urls):
        bl = baselines_by_url.get(norm_url)
        job = by_url.get(norm_url)
        inactivity_stats = compute_channel_inactivity(
            baseline=bl,
            job=job,
            latest_warehouse_post_at=None,
            now=now,
        )
        if inactivity_stats is None:
            continue
        raw_url = str(
            (bl.get("profile_url") if isinstance(bl, dict) else None)
            or (job.get("profile_url") if isinstance(job, dict) else None)
            or ""
        ).strip()
        platform = (
            str(
                (bl.get("platform") if isinstance(bl, dict) else None)
                or (job.get("platform") if isinstance(job, dict) else None)
                or ""
            )
            .strip()
            .lower()
        )
        handle = (
            str((job.get("handle") if isinstance(job, dict) else None) or "").strip().lstrip("@")
        )
        display_name = str(
            (job.get("display_name") if isinstance(job, dict) else None) or handle or ""
        ).strip()
        bl_aqs = bl.get("account_quality_score") if isinstance(bl, dict) else None
        synthetic_ch = {
            "platform": platform,
            "profile_url": raw_url,
            "handle": handle,
            "display_name": display_name,
            "warehouse_videos": 0,
            "account_quality_score": bl_aqs if isinstance(bl_aqs, (int, float)) else 60.0,
            "tier": (bl.get("account_tier") if isinstance(bl, dict) else None) or "P",
            "confidence": "provisional",
            "pillars": (
                bl.get("account_pillars")
                if isinstance(bl, dict) and isinstance(bl.get("account_pillars"), dict)
                else {}
            ),
            "metrics": {
                "followers": job.get("followers") if isinstance(job, dict) else None,
            },
            "flags": [],
        }
        audit = audit_weak_channel(
            synthetic_ch,
            inactivity_stats=inactivity_stats,
            max_audit_score=max_audit_score,
            inactive_days=inactive_days,
        )
        if audit is None:
            continue
        _append_candidate(
            synthetic_ch,
            audit,
            platform=platform,
            profile_url=raw_url,
            handle=handle,
            display_name=display_name,
        )

    selected.sort(key=lambda item: (item[0], item[1], item[2], item[3], item[4]))
    return [item[5] for item in selected]


def reconcile_archived_weak_account_videos(
    api_request_fn: Callable[..., Any],
    *,
    data_dir: str | Path | None = None,
    warehouse_dir: str | Path | None = None,
    limit: int = 25,
) -> dict[str, Any]:
    """Delete local warehouse videos for weak accounts that the admin archived on Telegram."""
    root = warehouse_root(warehouse_dir=warehouse_dir, data_dir=data_dir)
    if not warehouse_db_path(root).is_file():
        return {
            "ok": True,
            "skipped": "warehouse_db_missing",
            "processed": 0,
            "deleted_videos": 0,
            "freed_bytes": 0,
        }

    resp = api_request_fn("GET", f"/api/catalog/weak-accounts/cleanup/pending?limit={int(limit)}")
    items = (
        resp.get("items") if isinstance(resp, dict) and isinstance(resp.get("items"), list) else []
    )
    if not items:
        return {
            "ok": True,
            "processed": 0,
            "deleted_videos": 0,
            "freed_bytes": 0,
            "channels": [],
        }

    total_deleted = 0
    total_freed = 0
    channel_results: list[dict[str, Any]] = []

    for item in items:
        if not isinstance(item, dict) or not item.get("review_id"):
            continue
        review_id = str(item["review_id"])
        platform = str(item.get("platform") or "")
        profile_url = str(item.get("profile_url") or "")
        handle = str(item.get("handle") or "") or None
        try:
            purge_res = purge_channel_videos_from_warehouse(
                platform=platform,
                profile_url=profile_url,
                handle=handle,
                warehouse_dir=warehouse_dir,
                data_dir=data_dir,
            )
            deleted = int(purge_res.get("deleted_videos") or 0)
            freed = int(purge_res.get("freed_bytes") or 0)
            status = "done" if purge_res.get("ok") else "failed"
            api_request_fn(
                "POST",
                "/api/catalog/weak-accounts/cleanup/complete",
                {
                    "review_id": review_id,
                    "status": status,
                    "deleted_videos": deleted,
                    "freed_bytes": freed,
                    "error": purge_res.get("error"),
                },
            )
            total_deleted += deleted
            total_freed += freed
            channel_results.append(
                {
                    "review_id": review_id,
                    "profile_url": profile_url,
                    "status": status,
                    "deleted_videos": deleted,
                    "freed_bytes": freed,
                }
            )
        except Exception as exc:
            LOGGER.warning(
                "Archived weak-account video purge failed for %s (%s)",
                profile_url,
                type(exc).__name__,
            )
            try:
                api_request_fn(
                    "POST",
                    "/api/catalog/weak-accounts/cleanup/complete",
                    {
                        "review_id": review_id,
                        "status": "failed",
                        "deleted_videos": 0,
                        "freed_bytes": 0,
                        "error": type(exc).__name__,
                    },
                )
            except Exception:
                pass
            channel_results.append(
                {
                    "review_id": review_id,
                    "profile_url": profile_url,
                    "status": "failed",
                    "error": type(exc).__name__,
                }
            )

    return {
        "ok": True,
        "processed": len(channel_results),
        "deleted_videos": total_deleted,
        "freed_bytes": total_freed,
        "channels": channel_results,
    }


def sync_weak_accounts_for_review(
    api_request_fn: Callable[..., Any],
    *,
    data_dir: str | Path | None = None,
    warehouse_dir: str | Path | None = None,
    notify: bool = True,
    force_notify: bool = False,
    batch_size: int | None = None,
    evaluate_fn: Callable[..., dict[str, Any]] | None = None,
    reconcile_cleanup: bool = True,
) -> dict[str, Any]:
    """Purge videos of archived channels, then evaluate & sync weak channels for Telegram review."""
    if not weak_account_review_enabled():
        return {"ok": True, "skipped": "disabled", "candidates_count": 0}

    cleanup_summary: dict[str, Any] | None = None
    if reconcile_cleanup:
        try:
            cleanup_summary = reconcile_archived_weak_account_videos(
                api_request_fn,
                data_dir=data_dir,
                warehouse_dir=warehouse_dir,
            )
        except Exception as exc:
            LOGGER.warning("Archived weak-account cleanup failed (%s)", type(exc).__name__)
            cleanup_summary = {"ok": False, "error": type(exc).__name__}

    eval_fn = evaluate_fn or evaluate_warehouse_channels
    evaluation = eval_fn(warehouse_dir=warehouse_dir, data_dir=data_dir)
    if not isinstance(evaluation, dict) or not evaluation.get("ok"):
        out = {"ok": False, "skipped": "warehouse_unavailable", "candidates_count": 0}
        if cleanup_summary is not None:
            out["archived_cleanup"] = cleanup_summary
        return out

    candidates = select_weak_account_candidates(
        evaluation,
        data_dir=data_dir,
        warehouse_dir=warehouse_dir,
    )
    eff_batch = weak_account_batch_size(batch_size)
    response = api_request_fn(
        "POST",
        "/api/catalog/weak-accounts/sync",
        {
            "candidates": candidates,
            "notify": bool(notify),
            "force_notify": bool(force_notify),
            "batch_size": eff_batch,
        },
    )
    result: dict[str, Any] = {
        "ok": bool(response.get("ok", True)) if isinstance(response, dict) else True,
        "candidates_count": len(candidates),
    }
    if isinstance(response, dict):
        result.update(response)
    if cleanup_summary is not None:
        result["archived_cleanup"] = cleanup_summary
    return result
