"""5-Pillar Account Quality Score Engine (zero LLM tokens) for FeedControl.

Evaluates channels independently of per-video quality grades across five pillars:
  P1 (18%) Scale & Power-Law Audience Vitality (followers vs expected median likes)
  P2 (24%) Engagement Consistency & Organic Floor (separates <120h fresh & pinned outliers)
  P3 (20%) Cross-Metric Correlation & Depth (comment/like, save/like, within-channel Spearman)
  P4 (16%) Multi-Layer Content Coherence (macro-cluster topic, format/voice, quality stability)
  P5 (22%) Content Value & Integrity (calibrated content, core value dim, A/B rate, ad-cleanliness)
"""

from __future__ import annotations

import json
import math
import sqlite3
from collections import Counter, defaultdict
from datetime import UTC, datetime
from pathlib import Path
from statistics import mean, median, pstdev
from typing import Any

from feedcrawler.config import runner_data_dir
from feedcrawler.intelligence.engagement import (
    _load_assessment_value_and_rubric,
    compute_video_age,
    parse_iso_timestamp,
)
from feedcrawler.intelligence.ranking import (
    build_rubric_calibration,
    calibrate_content_score,
)
from feedcrawler.platform_guard import DEFAULT_POST_MIN_AGE_HOURS, post_min_age_hours
from feedcrawler.taste_profile import extract_handle_key, normalize_account_url
from feedcrawler.warehouse import warehouse_db_path, warehouse_root

ACCOUNT_SCORING_VERSION = "account_quality.v2"

PILLAR_WEIGHTS: dict[str, float] = {
    "scale_vitality": 0.18,
    "consistency_stability": 0.24,
    "correlation_depth": 0.20,
    "content_coherence": 0.16,
    "content_value_integrity": 0.22,
}

# Macro-domain clusters prevent unfairly penalizing coherent cross-subtopic experts
# (e.g., macroeconomics + finance + AI industry analysts).
MACRO_TOPIC_CLUSTERS: dict[str, frozenset[str]] = {
    "economy_business_tech": frozenset(
        {"business", "finance", "industry", "technology", "news", "career"}
    ),
    "education_knowledge_science": frozenset(
        {"education", "knowledge", "science", "culture", "history", "philosophy"}
    ),
    "entertainment_performance": frozenset(
        {"entertainment", "music", "dance", "comedy", "movies", "anime", "gaming"}
    ),
    "lifestyle_mindset_relations": frozenset(
        {"lifestyle", "personal", "relationship", "psychology", "growth", "family"}
    ),
    "fashion_beauty_shopping": frozenset({"fashion", "beauty", "shopping"}),
    "food_travel_nature": frozenset({"food", "travel", "nature", "outdoors"}),
    "sports_health_fitness": frozenset({"sports", "health", "fitness"}),
    "creative_media_art": frozenset({"creative", "art", "photography", "design"}),
    "auto_home_pets": frozenset({"auto", "home", "pets"}),
}

_PREFIX_TO_MACRO: dict[str, str] = {
    prefix: cluster for cluster, prefixes in MACRO_TOPIC_CLUSTERS.items() for prefix in prefixes
}

# Default log10(med_likes) = intercept + slope * log10(followers) priors per platform
DEFAULT_VITALITY_MODELS: dict[str, tuple[float, float]] = {
    "tiktok": (-0.45, 0.78),
    "douyin": (-0.10, 0.82),
    "youtube": (-1.10, 0.72),
    "bilibili": (-0.50, 0.75),
    "_default": (-0.40, 0.78),
}

DEFAULT_PLATFORM_BENCHMARKS: dict[str, dict[str, float]] = {
    "tiktok": {"med_cl": 0.0061, "med_sl": 0.123, "med_shl": 0.061, "med_likes": 6_400.0},
    "douyin": {"med_cl": 0.0120, "med_sl": 0.065, "med_shl": 0.098, "med_likes": 73_000.0},
    "youtube": {"med_cl": 0.0750, "med_sl": 0.100, "med_shl": 0.050, "med_likes": 4_100.0},
    "bilibili": {"med_cl": 0.0150, "med_sl": 0.100, "med_shl": 0.050, "med_likes": 5_000.0},
    "_default": {"med_cl": 0.0100, "med_sl": 0.100, "med_shl": 0.060, "med_likes": 5_000.0},
}

DEFAULT_FRESH_POST_HOURS = float(DEFAULT_POST_MIN_AGE_HOURS)
PINNED_OUTLIER_AGE_GAP_DAYS = 90.0
PINNED_OUTLIER_LIKE_MULTIPLIER = 10.0
PROVISIONAL_PRIOR_SCORE = 60.0
PROVISIONAL_SHRINKAGE_K = 4.0


def default_fresh_post_hours() -> float:
    """Resolve maturity window from platform_guard (default 120h / 5 days)."""
    return float(post_min_age_hours())


def _clamp(value: float, lo: float = 0.0, hi: float = 100.0) -> float:
    return max(lo, min(hi, float(value)))


def _safe_int(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)) and math.isfinite(value) and value >= 0:
        return int(value)
    if isinstance(value, str):
        cleaned = value.strip().replace(",", "")
        if cleaned.isdigit():
            return int(cleaned)
    return None


def _percentile(values: list[float], q: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    if len(ordered) == 1:
        return float(ordered[0])
    pos = (len(ordered) - 1) * max(0.0, min(1.0, q))
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return float(ordered[lo])
    frac = pos - lo
    return float(ordered[lo] * (1.0 - frac) + ordered[hi] * frac)


def _ranks(xs: list[float]) -> list[float]:
    n = len(xs)
    order = sorted(range(n), key=lambda idx: xs[idx])
    ranks = [0.0] * n
    i = 0
    while i < n:
        j = i
        while j + 1 < n and xs[order[j + 1]] == xs[order[i]]:
            j += 1
        avg_rank = (i + j) / 2.0 + 1.0
        for k in range(i, j + 1):
            ranks[order[k]] = avg_rank
        i = j + 1
    return ranks


def spearman_rank_corr(xs: list[float], ys: list[float]) -> float | None:
    """Compute Spearman rank correlation coefficient for >= 5 paired samples."""
    n = len(xs)
    if n < 5 or n != len(ys):
        return None
    rx = _ranks(xs)
    ry = _ranks(ys)
    mx = sum(rx) / n
    my = sum(ry) / n
    num = sum((a - mx) * (b - my) for a, b in zip(rx, ry, strict=True))
    dx = math.sqrt(sum((a - mx) ** 2 for a in rx))
    dy = math.sqrt(sum((b - my) ** 2 for b in ry))
    if dx <= 1e-12 or dy <= 1e-12:
        return None
    return round(num / (dx * dy), 4)


def _sigmoid_ratio(val: float, ref: float, *, k: float = 0.85) -> float:
    z = math.log2(max(1e-6, val) / max(1e-6, ref))
    return 100.0 / (1.0 + math.exp(-k * z))


def macro_cluster_for_topic(topic_id: str | None) -> str | None:
    raw = str(topic_id or "").strip().lower()
    if not raw:
        return None
    prefix = raw.split("-", 1)[0].split(".", 1)[0]
    return _PREFIX_TO_MACRO.get(prefix, prefix)


def fit_power_law_vitality_models(
    records: list[dict[str, Any]],
    *,
    min_samples: int = 12,
) -> dict[str, tuple[float, float]]:
    """Fit per-platform OLS log10(med_likes) = intercept + slope * log10(followers)."""
    by_plat: dict[str, list[tuple[float, float]]] = defaultdict(list)
    for rec in records:
        plat = str(rec.get("platform") or "").strip().lower()
        fol = _safe_int(rec.get("followers"))
        med_lk = rec.get("med_likes")
        if not plat or not fol or fol < 100 or not isinstance(med_lk, (int, float)) or med_lk <= 0:
            continue
        by_plat[plat].append((math.log10(float(fol)), math.log10(float(med_lk))))

    models = dict(DEFAULT_VITALITY_MODELS)
    for plat, pairs in by_plat.items():
        if len(pairs) < min_samples:
            continue
        xs = [p[0] for p in pairs]
        ys = [p[1] for p in pairs]
        mx = mean(xs)
        my = mean(ys)
        denom = sum((x - mx) ** 2 for x in xs)
        if denom <= 1e-9:
            continue
        slope = sum((x - mx) * (y - my) for x, y in pairs) / denom
        # Clamp slope into sensible social power-law range [0.45, 1.05]
        slope = max(0.45, min(1.05, slope))
        intercept = my - slope * mx
        models[plat] = (round(intercept, 4), round(slope, 4))
    return models


def split_organic_baseline(
    posts: list[dict[str, Any]],
    *,
    fresh_hours: float | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Exclude immature (<120h) posts and split old pinned viral outliers from organic baseline."""
    ref_now = now or datetime.now(UTC)
    eff_fresh_hours = (
        default_fresh_post_hours() if fresh_hours is None else max(0.0, float(fresh_hours))
    )
    with_likes: list[tuple[dict[str, Any], float, float | None]] = []
    fresh_excluded = 0

    for post in posts:
        lk = _safe_int(post.get("likes"))
        if lk is None:
            continue
        pub_raw = post.get("published_at")
        obs_raw = post.get("metrics_updated_at") or post.get("observed_at")
        age_hours, _ = compute_video_age(pub_raw, obs_raw)
        if age_hours is None and pub_raw:
            pub_dt = parse_iso_timestamp(str(pub_raw))
            if pub_dt is not None:
                age_hours = max(0.0, (ref_now - pub_dt).total_seconds() / 3600.0)
        with_likes.append((post, float(lk), age_hours))

    mature = [item for item in with_likes if item[2] is None or item[2] >= eff_fresh_hours]
    if len(mature) >= 4:
        fresh_excluded = len(with_likes) - len(mature)
        working = mature
    else:
        working = with_likes

    if len(working) < 5:
        return {
            "organic_posts": [item[0] for item in working],
            "pinned_outliers": [],
            "fresh_excluded_count": fresh_excluded,
        }

    med_likes = float(median([item[1] for item in working]))
    ages_days = [item[2] / 24.0 for item in working if item[2] is not None]
    med_age_days = float(median(ages_days)) if len(ages_days) >= 3 else None

    organic: list[dict[str, Any]] = []
    pinned: list[dict[str, Any]] = []
    for post, lk, age_h in working:
        is_old_pinned = (
            med_likes > 0
            and lk >= med_likes * PINNED_OUTLIER_LIKE_MULTIPLIER
            and med_age_days is not None
            and age_h is not None
            and (age_h / 24.0) - med_age_days >= PINNED_OUTLIER_AGE_GAP_DAYS
            and len(pinned) < 3
        )
        if is_old_pinned:
            pinned.append(post)
        else:
            organic.append(post)

    # Guarantee at least 4 posts remain in the organic baseline
    if len(organic) < 4:
        return {
            "organic_posts": [item[0] for item in working],
            "pinned_outliers": [],
            "fresh_excluded_count": fresh_excluded,
        }

    return {
        "organic_posts": organic,
        "pinned_outliers": pinned,
        "fresh_excluded_count": fresh_excluded,
    }


def _tier_from_score(score: float, confidence: str) -> str:
    if confidence == "provisional":
        return "P"
    if score >= 78.0:
        return "S"
    if score >= 68.0:
        return "A"
    if score >= 56.0:
        return "B"
    if score >= 45.0:
        return "C"
    return "D"


def _post_saves(post: dict[str, Any]) -> int | None:
    val = post.get("saves")
    if val is None:
        val = post.get("collects")
    return _safe_int(val)


def evaluate_channel_5_pillars(
    *,
    platform: str,
    posts: list[dict[str, Any]],
    followers: int | None = None,
    classified_videos: list[dict[str, Any]] | None = None,
    assessment: dict[str, Any] | None = None,
    platform_benchmarks: dict[str, dict[str, float]] | None = None,
    vitality_models: dict[str, tuple[float, float]] | None = None,
    rubric_calibration: dict[str, dict[str, float]] | None = None,
    fresh_hours: float | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Compute the 5-pillar Account Quality Score (0..100), tier, metrics, and flags."""
    plat = str(platform or "").strip().lower() or "tiktok"
    benchmarks = platform_benchmarks or DEFAULT_PLATFORM_BENCHMARKS
    bench = benchmarks.get(plat) or DEFAULT_PLATFORM_BENCHMARKS.get(
        plat, DEFAULT_PLATFORM_BENCHMARKS["_default"]
    )
    v_models = vitality_models or DEFAULT_VITALITY_MODELS
    intercept, slope = v_models.get(plat) or DEFAULT_VITALITY_MODELS.get(
        plat, DEFAULT_VITALITY_MODELS["_default"]
    )

    split = split_organic_baseline(posts, fresh_hours=fresh_hours, now=now)
    organic = split["organic_posts"]
    pinned = split["pinned_outliers"]
    fresh_excluded = split["fresh_excluded_count"]

    likes_list = [float(v) for p in organic if (v := _safe_int(p.get("likes"))) is not None]
    comments_list = [float(v) for p in organic if (v := _safe_int(p.get("comments"))) is not None]
    saves_list = [float(v) for p in organic if (v := _post_saves(p)) is not None]
    views_list = [
        float(v) for p in organic if (v := _safe_int(p.get("views"))) is not None and v > 0
    ]

    med_likes = float(median(likes_list)) if likes_list else None
    p25_likes = _percentile(likes_list, 0.25) if len(likes_list) >= 3 else None
    like_p25_p50 = (
        round(min(1.0, p25_likes / med_likes), 3)
        if p25_likes is not None and med_likes and med_likes > 0
        else None
    )
    like_spike = (
        round(mean(likes_list) / med_likes, 2)
        if len(likes_list) >= 3 and med_likes and med_likes > 0
        else None
    )
    log_std_likes = (
        round(pstdev([math.log10(x + 1.0) for x in likes_list]), 3)
        if len(likes_list) >= 3
        else None
    )

    med_comments = float(median(comments_list)) if comments_list else None
    p25_comments = _percentile(comments_list, 0.25) if len(comments_list) >= 3 else None
    comm_p25_p50 = (
        round(min(1.0, p25_comments / med_comments), 3)
        if p25_comments is not None and med_comments and med_comments > 0
        else None
    )

    med_saves = float(median(saves_list)) if saves_list else None
    med_views = float(median(views_list)) if views_list else None
    p25_views = _percentile(views_list, 0.25) if len(views_list) >= 3 else None
    view_p25_p50 = (
        round(min(1.0, p25_views / med_views), 3)
        if p25_views is not None and med_views and med_views > 0
        else None
    )

    # Cross-metric ratios & within-channel co-movement + paid-boost anomaly check
    cl_ratios: list[float] = []
    sl_ratios: list[float] = []
    shl_ratios: list[float] = []
    lk_c_x, lk_c_y = [], []
    lk_s_x, lk_s_y = [], []
    ads_suspect_posts = 0

    for p in organic:
        lk = _safe_int(p.get("likes"))
        cm = _safe_int(p.get("comments"))
        sv = _post_saves(p)
        sh = _safe_int(p.get("shares"))
        vw = _safe_int(p.get("views"))
        if vw and vw >= 10_000 and lk is not None:
            lv = lk / float(vw)
            cl = (cm / float(lk)) if (cm is not None and lk > 0) else 0.0
            if lv < 0.005 and cl < 0.001:
                ads_suspect_posts += 1
        if lk is not None and lk >= 10:
            if cm is not None:
                cl_ratios.append(cm / float(lk))
                lk_c_x.append(float(lk))
                lk_c_y.append(float(cm))
            if sv is not None:
                sl_ratios.append(sv / float(lk))
                lk_s_x.append(float(lk))
                lk_s_y.append(float(sv))
            if sh is not None:
                shl_ratios.append(sh / float(lk))

    med_cl = round(float(median(cl_ratios)), 5) if cl_ratios else None
    med_sl = round(float(median(sl_ratios)), 5) if sl_ratios else None
    med_shl = round(float(median(shl_ratios)), 5) if shl_ratios else None
    sp_lk_cm = spearman_rank_corr(lk_c_x, lk_c_y)
    sp_lk_sv = spearman_rank_corr(lk_s_x, lk_s_y)

    # --- PILLAR 1: Scale & Power-Law Audience Vitality (0..100) ---
    vitality_residual: float | None = None
    like_per_follower: float | None = None
    fol_int = _safe_int(followers)
    if med_likes is not None and med_likes > 0:
        lk_scale = _clamp((math.log10(med_likes) - 1.5) / 3.5 * 100.0)
    else:
        lk_scale = 20.0

    if fol_int and fol_int > 0 and med_likes is not None and med_likes > 0:
        like_per_follower = round(med_likes / float(fol_int), 5)
        fol_scale = _clamp((math.log10(float(fol_int)) - 3.0) / 3.5 * 100.0)
        expected_log_likes = intercept + slope * math.log10(float(fol_int))
        vitality_residual = round(math.log10(med_likes) - expected_log_likes, 3)
        vitality_score = 100.0 / (1.0 + math.exp(-1.8 * vitality_residual))
        p1_scale = 0.25 * fol_scale + 0.35 * lk_scale + 0.40 * vitality_score
    else:
        p1_scale = lk_scale

    # --- PILLAR 2: Engagement Consistency & Organic Floor (0..100) ---
    lp25 = like_p25_p50 if like_p25_p50 is not None else 0.40
    cp25 = comm_p25_p50 if comm_p25_p50 is not None else lp25
    lsd = log_std_likes if log_std_likes is not None else 0.60
    s_p25 = _clamp(lp25 / 0.75 * 100.0)
    s_cp25 = _clamp(cp25 / 0.70 * 100.0)
    s_sd = _clamp((1.15 - lsd) / 0.90 * 100.0)
    spike_pen = 0.0
    if like_spike is not None and like_spike > 4.0:
        spike_pen = min(32.0, (math.log2(like_spike) - 2.0) * 10.0)
    raw_p2 = _clamp(0.40 * s_p25 + 0.20 * s_cp25 + 0.40 * s_sd - spike_pen)
    # Consistently dead channels (e.g. 80-90 likes every post) should not score P2 ~ 98.
    floor_factor = (
        min(1.0, max(0.45, math.log10(max(10.0, med_likes)) / 3.0))
        if med_likes is not None
        else 0.75
    )
    p2_cons = _clamp(raw_p2 * floor_factor)

    # --- PILLAR 3: Cross-Metric Correlation & Depth (0..100) ---
    cl_score = (
        _sigmoid_ratio(max(med_cl, 1e-5), bench["med_cl"], k=0.80) if med_cl is not None else 50.0
    )
    if med_sl is not None and plat in {"tiktok", "douyin", "bilibili"}:
        sl_score = _sigmoid_ratio(max(med_sl, 1e-4), bench["med_sl"], k=0.85)
    else:
        sl_score = cl_score

    corrs = [c for c in (sp_lk_cm, sp_lk_sv) if c is not None]
    if corrs:
        avg_corr = mean(corrs)
        corr_score = _clamp((avg_corr + 0.20) / 1.10 * 100.0)
    else:
        corr_score = 55.0

    p3_pen = 0.0
    if med_comments is not None and med_comments <= 1 and (med_likes or 0) >= 50:
        p3_pen += 20.0
    if ads_suspect_posts >= 2:
        p3_pen += 15.0
    low_depth_scroll = bool(
        (med_likes or 0) >= 10_000
        and med_cl is not None
        and med_cl < bench["med_cl"] * 0.25
        and (med_sl is None or med_sl < bench["med_sl"] * 0.45)
    )
    if low_depth_scroll:
        p3_pen += 8.0
    p3_corr = _clamp(0.35 * cl_score + 0.35 * sl_score + 0.30 * corr_score - p3_pen)

    # --- PILLAR 4: Multi-Layer Content Coherence (0..100) ---
    cvids = classified_videos or []
    macro_counts: Counter[str] = Counter()
    small_counts: Counter[str] = Counter()
    fmt_counts: Counter[str] = Counter()
    voice_counts: Counter[str] = Counter()
    raw_cs_valid: list[float] = []
    cal_cs_valid: list[float] = []
    val_scores: list[float] = []
    ab_count = 0
    graded_count = 0
    low_floor_count = 0

    for v in cvids:
        pt = str(v.get("primary_topic") or "").strip()
        labels: list[str] = []
        raw_labels = v.get("labels_json")
        if isinstance(raw_labels, str) and raw_labels.strip():
            try:
                parsed = json.loads(raw_labels)
                if isinstance(parsed, list):
                    labels = [str(x).strip() for x in parsed if isinstance(x, str) and x.strip()]
            except json.JSONDecodeError:
                pass
        elif isinstance(raw_labels, list):
            labels = [str(x).strip() for x in raw_labels if isinstance(x, str) and x.strip()]

        if pt:
            small_counts[pt] += 1
            if pt not in labels:
                labels = [pt, *labels]

        # Vote macro-cluster across all labels of the video (normalized weight 1.0 per video)
        vid_macros = {m for lb in labels if (m := macro_cluster_for_topic(lb))}
        if vid_macros:
            w_m = 1.0 / len(vid_macros)
            for m in vid_macros:
                macro_counts[m] += w_m  # type: ignore[assignment]

        fmt = str(v.get("content_format") or "").strip()
        if fmt:
            fmt_counts[fmt] += 1
        aud = str(v.get("audio_type") or "").strip()
        if aud and aud != "unknown":
            voice_counts[f"{fmt or 'any'}:{aud}"] += 1

        cs = v.get("content_score")
        if isinstance(cs, (int, float)) and not isinstance(cs, bool) and cs > 0:
            cs_f = float(cs)
            raw_cs_valid.append(cs_f)
            if cs_f < 55.0:
                low_floor_count += 1
            rub = v.get("rubric_version")
            cal_v = (
                calibrate_content_score(cs_f, rub, rubric_calibration)
                if rubric_calibration and rub
                else cs_f
            )
            cal_cs_valid.append(cal_v if cal_v is not None else cs_f)

        vs = v.get("value_score")
        if isinstance(vs, (int, float)) and not isinstance(vs, bool):
            val_scores.append(float(vs))

        grade = str(v.get("quality_grade") or "").strip().upper()
        if grade in {"A", "B", "C", "D"}:
            graded_count += 1
            if grade in {"A", "B"}:
                ab_count += 1

    n_classified = sum(small_counts.values())
    top_small = small_counts.most_common(1)[0][0] if small_counts else None
    top_macro = (
        max(macro_counts.items(), key=lambda kv: (kv[1], kv[0]))[0] if macro_counts else None
    )
    dom_small_share = (
        round(small_counts.most_common(1)[0][1] / float(n_classified), 3)
        if n_classified >= 2
        else None
    )
    macro_total = float(sum(macro_counts.values()))
    dom_macro_share = (
        round(float(macro_counts[top_macro]) / macro_total, 3)
        if top_macro and macro_total >= 2.0
        else None
    )
    n_fmt = sum(fmt_counts.values())
    dom_fmt_share = round(fmt_counts.most_common(1)[0][1] / float(n_fmt), 3) if n_fmt >= 2 else None
    cs_std = round(pstdev(raw_cs_valid), 2) if len(raw_cs_valid) >= 3 else None

    # Fallback to LLM account assessment consistency when per-video classification is unavailable
    llm_cons = (
        float(assessment["consistency_score"])
        if isinstance(assessment, dict)
        and isinstance(assessment.get("consistency_score"), (int, float))
        else None
    )
    if dom_macro_share is not None:
        small_part = (dom_small_share or dom_macro_share) * 100.0
        topic_coh = 0.70 * (dom_macro_share * 100.0) + 0.30 * small_part
    elif llm_cons is not None:
        topic_coh = _clamp(llm_cons)
    else:
        topic_coh = 55.0

    fmt_coh = (dom_fmt_share * 100.0) if dom_fmt_share is not None else topic_coh
    if cs_std is not None and raw_cs_valid:
        floor_clean = 1.0 - (low_floor_count / float(len(raw_cs_valid)))
        qual_stab = _clamp(0.65 * ((15.0 - cs_std) / 11.0 * 100.0) + 0.35 * (floor_clean * 100.0))
    else:
        qual_stab = 60.0
    p4_coh = _clamp(0.50 * topic_coh + 0.25 * fmt_coh + 0.25 * qual_stab)

    # --- PILLAR 5: Content Value & Integrity (0..100) ---
    mean_raw_cs = round(mean(raw_cs_valid), 1) if raw_cs_valid else None
    mean_cal_cs = round(mean(cal_cs_valid), 1) if cal_cs_valid else None
    mean_val = round(mean(val_scores), 1) if val_scores else None
    ab_rate = round(ab_count / float(graded_count), 3) if graded_count > 0 else None

    if mean_cal_cs is not None:
        val_component = mean_val if mean_val is not None else mean_cal_cs
        ab_component = (ab_rate * 100.0) if ab_rate is not None else mean_cal_cs
        p5_base = 0.40 * mean_cal_cs + 0.40 * val_component + 0.20 * ab_component
    else:
        # Candidate-level proxy before warehouse video grading: depth ratios
        p5_base = 0.50 * sl_score + 0.50 * cl_score

    commercial_intent = (
        str((assessment or {}).get("commercial_intent") or "unknown").strip().lower()
    )
    if commercial_intent == "pure_content":
        p5_mod = 3.0
    elif commercial_intent == "hard_sell":
        p5_mod = -8.0
    else:
        p5_mod = 0.0
    p5_val = _clamp(p5_base + p5_mod)

    # Diagnostic flags
    flags: list[str] = []
    if fol_int and fol_int >= 50_000 and vitality_residual is not None and vitality_residual < -1.0:
        flags.append("zombie_follower")
    if like_spike is not None and like_spike >= 8.0:
        flags.append("1hit_spike")
    if med_comments is not None and med_comments <= 1 and (med_likes or 0) >= 50:
        flags.append("dead_comments")
    if ads_suspect_posts >= 2:
        flags.append("suspected_paid_boost")
    if low_depth_scroll:
        flags.append("low_depth_scroll")
    if dom_macro_share is not None and dom_macro_share < 0.45 and n_classified >= 4:
        flags.append("scattered_topics")
    if log_std_likes is not None and log_std_likes >= 0.90:
        flags.append("high_variance")
    if commercial_intent == "hard_sell":
        flags.append("hard_sell")

    # Weighted 5-pillar score + Integrity Guard + Sample Confidence Shrinkage
    severe_flags = [
        fl for fl in flags if fl in {"zombie_follower", "suspected_paid_boost", "dead_comments"}
    ]
    integrity_pen = 0.0
    if "zombie_follower" in flags:
        integrity_pen += 5.0
    if "suspected_paid_boost" in flags:
        integrity_pen += 7.0
    if "dead_comments" in flags:
        integrity_pen += 4.0

    raw_total = _clamp(
        PILLAR_WEIGHTS["scale_vitality"] * p1_scale
        + PILLAR_WEIGHTS["consistency_stability"] * p2_cons
        + PILLAR_WEIGHTS["correlation_depth"] * p3_corr
        + PILLAR_WEIGHTS["content_coherence"] * p4_coh
        + PILLAR_WEIGHTS["content_value_integrity"] * p5_val
        - integrity_pen
    )
    n_metric_posts = len(likes_list)
    if n_metric_posts >= 8 and (n_classified >= 5 or assessment is not None):
        confidence = "high"
        final_score = round(raw_total, 1)
    elif n_metric_posts >= 4 and (n_classified >= 3 or assessment is not None):
        confidence = "medium"
        final_score = round(raw_total, 1)
    else:
        confidence = "provisional"
        shrunk = (
            n_metric_posts * raw_total + PROVISIONAL_SHRINKAGE_K * PROVISIONAL_PRIOR_SCORE
        ) / (n_metric_posts + PROVISIONAL_SHRINKAGE_K)
        final_score = round(_clamp(shrunk), 1)

    tier = _tier_from_score(final_score, confidence)
    if tier == "S" and (severe_flags or "hard_sell" in flags):
        tier = "A"
    elif tier in {"S", "A", "B"} and len(severe_flags) >= 2:
        tier = "C"

    return {
        "scoring_version": ACCOUNT_SCORING_VERSION,
        "account_quality_score": final_score,
        "raw_account_quality_score": round(_clamp(raw_total), 1),
        "tier": tier,
        "confidence": confidence,
        "pillars": {
            "scale_vitality": round(p1_scale, 1),
            "consistency_stability": round(p2_cons, 1),
            "correlation_depth": round(p3_corr, 1),
            "content_coherence": round(p4_coh, 1),
            "content_value_integrity": round(p5_val, 1),
        },
        "metrics": {
            "followers": fol_int,
            "organic_posts_count": len(organic),
            "pinned_outliers_count": len(pinned),
            "fresh_excluded_count": fresh_excluded,
            "classified_videos_count": n_classified,
            "med_views": int(round(med_views)) if med_views is not None else None,
            "med_likes": int(round(med_likes)) if med_likes is not None else None,
            "med_comments": int(round(med_comments)) if med_comments is not None else None,
            "med_saves": int(round(med_saves)) if med_saves is not None else None,
            "like_per_follower": like_per_follower,
            "vitality_residual": vitality_residual,
            "view_p25_p50": view_p25_p50,
            "like_p25_p50": like_p25_p50,
            "comment_p25_p50": comm_p25_p50,
            "log_std_likes": log_std_likes,
            "like_spike_ratio": like_spike,
            "med_comment_to_like": med_cl,
            "med_save_to_like": med_sl,
            "med_share_to_like": med_shl,
            "spearman_like_comment": sp_lk_cm,
            "spearman_like_save": sp_lk_sv,
            "top_topic": top_small,
            "top_macro_cluster": top_macro,
            "dom_topic_share": dom_small_share,
            "dom_macro_share": dom_macro_share,
            "dom_format_share": dom_fmt_share,
            "mean_content_score": mean_raw_cs,
            "mean_calibrated_content_score": mean_cal_cs,
            "mean_value_score": mean_val,
            "content_score_std": cs_std,
            "ab_rate": ab_rate,
            "ads_suspect_posts": ads_suspect_posts,
            "commercial_intent": commercial_intent,
        },
        "flags": flags,
    }


def score_account_snapshot(
    snapshot: dict[str, Any],
    assessment: dict[str, Any] | None = None,
    *,
    platform_benchmarks: dict[str, dict[str, float]] | None = None,
    vitality_models: dict[str, tuple[float, float]] | None = None,
    fresh_hours: float | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Score a Level-2 discovery/intake channel snapshot with the 5-pillar model."""
    platform = str(snapshot.get("platform") or "").strip().lower() or "tiktok"
    posts = [p for p in (snapshot.get("posts") or []) if isinstance(p, dict)]
    followers = _safe_int(snapshot.get("followers"))
    return evaluate_channel_5_pillars(
        platform=platform,
        posts=posts,
        followers=followers,
        classified_videos=None,
        assessment=assessment,
        platform_benchmarks=platform_benchmarks,
        vitality_models=vitality_models,
        fresh_hours=fresh_hours,
        now=now,
    )


def profile_stats_account_quality_fields(
    account_quality: dict[str, Any] | None,
) -> dict[str, float | int]:
    """Build compact non-negative numeric 5-pillar fields valid for D1 ``profile_stats``."""
    if not isinstance(account_quality, dict):
        return {}
    pillars = account_quality.get("pillars")
    if not isinstance(pillars, dict):
        pillars = {}
    flags = account_quality.get("flags")
    flag_count = len(flags) if isinstance(flags, list) else 0
    raw_fields: dict[str, Any] = {
        "aqs_score": account_quality.get("account_quality_score"),
        "aqs_p1_scale": pillars.get("scale_vitality"),
        "aqs_p2_consistency": pillars.get("consistency_stability"),
        "aqs_p3_correlation": pillars.get("correlation_depth"),
        "aqs_p4_coherence": pillars.get("content_coherence"),
        "aqs_p5_value": pillars.get("content_value_integrity"),
        "aqs_flag_count": flag_count,
    }
    out: dict[str, float | int] = {}
    for key, val in raw_fields.items():
        if isinstance(val, bool) or val is None:
            continue
        if isinstance(val, int) and val >= 0:
            out[key] = val
        elif isinstance(val, float) and math.isfinite(val) and val >= 0.0:
            out[key] = round(val, 2)
    return out


def format_account_quality_tag(account_quality: dict[str, Any] | None) -> str:
    """Render a compact 1-line 5-pillar summary suitable for evidence_summary & review cards."""
    if not isinstance(account_quality, dict):
        return ""
    score = account_quality.get("account_quality_score")
    if not isinstance(score, (int, float)) or isinstance(score, bool):
        return ""
    tier = str(account_quality.get("tier") or "P")
    conf = str(account_quality.get("confidence") or "provisional")
    pillars = (
        account_quality.get("pillars") if isinstance(account_quality.get("pillars"), dict) else {}
    )
    p1 = round(float(pillars.get("scale_vitality") or 0))
    p2 = round(float(pillars.get("consistency_stability") or 0))
    p3 = round(float(pillars.get("correlation_depth") or 0))
    p4 = round(float(pillars.get("content_coherence") or 0))
    p5 = round(float(pillars.get("content_value_integrity") or 0))
    flags = [str(f) for f in (account_quality.get("flags") or []) if str(f).strip()]
    flag_txt = ", ".join(flags) if flags else "none"
    return (
        f"[5-Pillar AQS: {float(score):.1f}/100 (Tier {tier}, {conf}) | "
        f"P1={p1} P2={p2} P3={p3} P4={p4} P5={p5} | flags: {flag_txt}]"
    )


def _load_catalog_job_profiles(
    data_dir: Path,
) -> tuple[dict[str, dict[str, Any]], dict[tuple[str, str], dict[str, Any]]]:
    by_url: dict[str, dict[str, Any]] = {}
    by_hk: dict[tuple[str, str], dict[str, Any]] = {}
    jobs_dir = data_dir / "_catalog" / "jobs"
    if not jobs_dir.is_dir():
        return by_url, by_hk

    for jf in sorted(jobs_dir.glob("*.json")):
        try:
            data = json.loads(jf.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict):
            continue
        obs = str(data.get("observed_at") or "")
        plat = str(data.get("platform") or "").strip().lower()
        purl = normalize_account_url(data.get("profile_url"))
        handle = str(data.get("handle") or "").strip().lstrip("@").lower()
        data["_norm_url"] = purl

        def _put(
            store: dict,
            key: Any,
            *,
            _obs: str = obs,
            _data: dict[str, Any] = data,
        ) -> None:
            if not key:
                return
            prev = store.get(key)
            if prev is None or str(prev.get("observed_at") or "") < _obs:
                store[key] = _data

        if purl:
            _put(by_url, purl)
        hk = extract_handle_key(data.get("profile_url"), plat, handle)
        if hk:
            _put(by_hk, hk)
        if plat and handle:
            _put(by_hk, (plat, handle))
    return by_url, by_hk


def evaluate_warehouse_channels(
    *,
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Read-only 5-pillar evaluation across every channel in the local Video Warehouse."""
    data_path = runner_data_dir(data_dir)
    root = warehouse_root(warehouse_dir=warehouse_dir, data_dir=data_path)
    db_path = warehouse_db_path(root)
    if not db_path.is_file():
        return {
            "ok": False,
            "scoring_version": ACCOUNT_SCORING_VERSION,
            "total_channels": 0,
            "evaluated_channels": 0,
            "tier_counts": {},
            "flag_counts": {},
            "channels": [],
            "top_channels": [],
            "flagged_channels": [],
        }

    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 30000")
    try:
        cols = {row[1] for row in conn.execute("PRAGMA table_info(videos)").fetchall()}
        wanted = [
            "video_key",
            "platform",
            "account_handle",
            "profile_url",
            "primary_topic",
            "labels_json",
            "content_format",
            "audio_type",
            "video_language",
            "quality_grade",
            "content_score",
            "engagement_score",
            "selection_score",
            "views",
            "likes",
            "saves",
            "comments",
            "shares",
            "published_at",
            "metrics_updated_at",
        ]
        exprs = [c if c in cols else f"NULL AS {c}" for c in wanted]
        videos = [
            dict(r) for r in conn.execute(f"SELECT {', '.join(exprs)} FROM videos").fetchall()
        ]

        v3_by_key: dict[str, dict[str, Any]] = {}
        table_names = {
            r[0]
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        if "video_assessments" in table_names:
            for arow in conn.execute(
                "SELECT video_key, rubric_version, content_score, relpath "
                "FROM video_assessments WHERE version = 'auto_v3'"
            ).fetchall():
                v3_by_key[str(arow["video_key"])] = dict(arow)
    finally:
        conn.close()

    rubric_calibration = build_rubric_calibration(list(v3_by_key.values()))

    # Enrich video rows with rubric_version & value_score from auto_v3 JSON (read-only)
    for v in videos:
        arow = v3_by_key.get(str(v.get("video_key") or ""))
        if arow:
            rub, val_score = _load_assessment_value_and_rubric(root, arow)
            v["rubric_version"] = rub
            v["value_score"] = val_score

    by_url, by_hk = _load_catalog_job_profiles(data_path)

    grouped: dict[str, dict[str, Any]] = {}
    for v in videos:
        plat = str(v.get("platform") or "").strip().lower()
        purl = normalize_account_url(v.get("profile_url"))
        handle = str(v.get("account_handle") or "").strip().lstrip("@")
        hk = extract_handle_key(v.get("profile_url"), plat, handle)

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

        ch = grouped.get(cid)
        if ch is None:
            ch = {
                "cid": cid,
                "platform": plat,
                "profile_url": (job.get("profile_url") if job else None)
                or v.get("profile_url")
                or "",
                "handle": (job.get("handle") if job else None) or handle or "",
                "display_name": (job.get("display_name") if job else None) or handle or "",
                "job": job,
                "videos": [],
            }
            grouped[cid] = ch
        ch["videos"].append(v)

    # First pass: derive empirical platform benchmarks & power-law vitality models
    prelim_records: list[dict[str, Any]] = []
    plat_cl: dict[str, list[float]] = defaultdict(list)
    plat_sl: dict[str, list[float]] = defaultdict(list)
    plat_shl: dict[str, list[float]] = defaultdict(list)
    plat_lk: dict[str, list[float]] = defaultdict(list)

    for ch in grouped.values():
        vids = ch["videos"]
        job = ch["job"]
        snap_posts = [p for p in (job.get("posts") or []) if isinstance(p, dict)] if job else []
        posts_for_metrics = snap_posts if (len(vids) < 5 and len(snap_posts) > len(vids)) else vids
        lks = [float(x) for p in posts_for_metrics if (x := _safe_int(p.get("likes"))) is not None]
        if len(lks) < 3:
            continue
        med_lk = float(median(lks))
        plat = ch["platform"]
        plat_lk[plat].append(med_lk)
        cls = [
            cm / float(lk)
            for p in posts_for_metrics
            if (lk := _safe_int(p.get("likes")))
            and lk >= 10
            and (cm := _safe_int(p.get("comments"))) is not None
        ]
        sls = [
            sv / float(lk)
            for p in posts_for_metrics
            if (lk := _safe_int(p.get("likes"))) and lk >= 10 and (sv := _post_saves(p)) is not None
        ]
        shls = [
            sh / float(lk)
            for p in posts_for_metrics
            if (lk := _safe_int(p.get("likes")))
            and lk >= 10
            and (sh := _safe_int(p.get("shares"))) is not None
        ]
        if cls:
            plat_cl[plat].append(float(median(cls)))
        if sls:
            plat_sl[plat].append(float(median(sls)))
        if shls:
            plat_shl[plat].append(float(median(shls)))
        prelim_records.append(
            {
                "platform": plat,
                "followers": job.get("followers") if job else None,
                "med_likes": med_lk,
            }
        )

    platform_benchmarks = {k: dict(v) for k, v in DEFAULT_PLATFORM_BENCHMARKS.items()}
    for plat in {"tiktok", "douyin", "youtube", "bilibili"}:
        base = dict(platform_benchmarks[plat])
        if len(plat_cl[plat]) >= 5 and median(plat_cl[plat]) > 0:
            base["med_cl"] = round(float(median(plat_cl[plat])), 5)
        if len(plat_sl[plat]) >= 5 and median(plat_sl[plat]) > 0:
            base["med_sl"] = round(float(median(plat_sl[plat])), 5)
        if len(plat_shl[plat]) >= 5 and median(plat_shl[plat]) > 0:
            base["med_shl"] = round(float(median(plat_shl[plat])), 5)
        if len(plat_lk[plat]) >= 5 and median(plat_lk[plat]) > 0:
            base["med_likes"] = round(float(median(plat_lk[plat])), 1)
        platform_benchmarks[plat] = base

    vitality_models = fit_power_law_vitality_models(prelim_records)

    from feedcrawler.channel_baseline import load_channel_baselines

    raw_baselines = load_channel_baselines(data_path)
    baselines_by_url: dict[str, dict[str, Any]] = {}
    for raw_url, bl_entry in raw_baselines.items():
        norm_bl_url = normalize_account_url(raw_url)
        if norm_bl_url:
            baselines_by_url[norm_bl_url] = bl_entry

    # Second pass: full 5-pillar scoring for every channel
    results: list[dict[str, Any]] = []
    tier_counts: Counter[str] = Counter()
    flag_counts: Counter[str] = Counter()

    for ch in grouped.values():
        vids = ch["videos"]
        job = ch["job"]
        snap_posts = [p for p in (job.get("posts") or []) if isinstance(p, dict)] if job else []
        posts_for_metrics = snap_posts if (len(vids) < 5 and len(snap_posts) > len(vids)) else vids
        eval_res = evaluate_channel_5_pillars(
            platform=ch["platform"],
            posts=posts_for_metrics,
            followers=job.get("followers") if job else None,
            classified_videos=vids,
            assessment=job,
            platform_benchmarks=platform_benchmarks,
            vitality_models=vitality_models,
            rubric_calibration=rubric_calibration,
            now=now,
        )
        norm_ch_url = normalize_account_url(ch["profile_url"])
        bl = baselines_by_url.get(norm_ch_url) if norm_ch_url else None
        record = {
            "cid": ch["cid"],
            "platform": ch["platform"],
            "handle": ch["handle"],
            "display_name": ch["display_name"] or ch["handle"] or "unknown",
            "profile_url": ch["profile_url"],
            "warehouse_videos": len(vids),
            "creator_type": (job.get("creator_type") if job else None) or "unknown",
            **eval_res,
        }
        if isinstance(bl, dict):
            record["download_baseline"] = {
                "metric": bl.get("metric"),
                "baseline_median": bl.get("baseline_median"),
                "threshold": bl.get("threshold"),
                "min_ratio": bl.get("min_ratio"),
                "min_age_hours": bl.get("min_age_hours"),
                "ads_suspect_count": bl.get("ads_suspect_count"),
                "initial_backfill_at": bl.get("initial_backfill_at"),
                "updated_at": bl.get("updated_at"),
            }
        results.append(record)
        tier_counts[record["tier"]] += 1
        for fl in record["flags"]:
            flag_counts[fl] += 1

    results.sort(
        key=lambda item: (
            item["confidence"] == "provisional",
            -float(item["account_quality_score"]),
            -int(item["warehouse_videos"]),
        )
    )
    established = [r for r in results if r["confidence"] != "provisional"]
    top_channels = established[:25]
    flagged_channels = sorted(
        [
            r
            for r in established
            if any(
                fl in r["flags"]
                for fl in (
                    "zombie_follower",
                    "dead_comments",
                    "suspected_paid_boost",
                    "1hit_spike",
                    "hard_sell",
                )
            )
        ],
        key=lambda item: (float(item["account_quality_score"]), -len(item["flags"])),
    )[:25]

    return {
        "ok": True,
        "scoring_version": ACCOUNT_SCORING_VERSION,
        "total_channels": len(results),
        "evaluated_channels": len(established),
        "provisional_channels": len(results) - len(established),
        "tier_counts": dict(tier_counts),
        "flag_counts": dict(flag_counts),
        "platform_benchmarks": platform_benchmarks,
        "vitality_models": {
            k: {"intercept": v[0], "slope": v[1]} for k, v in vitality_models.items()
        },
        "channels": results,
        "top_channels": top_channels,
        "flagged_channels": flagged_channels,
    }
