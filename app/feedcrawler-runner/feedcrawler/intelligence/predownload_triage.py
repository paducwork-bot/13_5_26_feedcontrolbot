"""Tier 2 Pre-Download Caption Triage & Tier 3 Self-Learning Calibration + Safe Prune.

Completes the 3-tier evidence-based video curation funnel:
  - Tier 1 (channel_baseline.py): Zero-token multi-signal Pre-Download Quality Index
    (Reach + Save Volume + Save/Like Depth + Format-Aware Duration) + Tier-Adaptive
    cutoffs + Organic Viral Breakout protection (>= 3x channel median, non-ads).
  - Tier 2 (this module): Single lightweight LLM text batch triage on Title/Caption/Stats
    BEFORE downloading heavy media files (fail-open; protects organic viral breakouts).
  - Tier 3 (this module): Pure-Python empirical weight calibration from warehouse.sqlite3
    (+ optional rub_reco.sqlite3 user feedback) into ``_state/predownload_model.json``,
    plus non-destructive low-value Grade-D prune planning (explicit ``--apply`` required).
"""

from __future__ import annotations

import argparse
import json
import logging
import math
import os
import re
import shutil
import sqlite3
from collections import defaultdict
from collections.abc import Callable, Iterable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from statistics import mean, median
from typing import Any

import httpx

from feedcrawler.channel_baseline import (
    DEFAULT_MULTISIGNAL_WEIGHTS,
    DEFAULT_PLATFORM_MIN_LIKES_FLOOR,
    DEFAULT_PLATFORM_MIN_VIEWS_FLOOR,
    DEFAULT_TIER_CUTOFFS,
    DEFAULT_VIRAL_BREAKOUT_MULTIPLIER,
    DEFAULT_YOUTUBE_SHORTS_MIN_LIKES_FLOOR,
    DEFAULT_YOUTUBE_SHORTS_MIN_VIEWS_FLOOR,
    is_disharmony_ads_suspect,
    is_short_format_topic,
    is_youtube_short_item,
    load_channel_baselines,
    predownload_model_state_path,
)
from feedcrawler.config import REPO_ROOT, runner_data_dir
from feedcrawler.intelligence.engagement import parse_iso_timestamp
from feedcrawler.taste_profile import extract_handle_key, normalize_account_url
from feedcrawler.warehouse import (
    _write_json_atomic,
    connect_db,
    resolve_relpath,
    warehouse_db_path,
    warehouse_root,
)

LOGGER = logging.getLogger(__name__)

PREDOWNLOAD_MODEL_VERSION = "predownload_model.v1"
PRUNE_MEDIA_SUBDIRS: tuple[str, ...] = (
    "media",
    "audio",
    "frames",
    "assessments/frames",
    "assessments/frames_adaptive",
)
VALID_SKIP_CATEGORIES = frozenset({"hard_sell_spam", "empty_trend_noise", "redundant_duplicate"})
DEFAULT_TRIAGE_TIMEOUT_SECONDS = 30.0
DEFAULT_TRIAGE_MAX_BATCH = 25
DEFAULT_PRUNE_MAX_CONTENT_SCORE = 55.0
DEFAULT_PRUNE_MAX_ENGAGEMENT_SCORE = 70.0
DEFAULT_FLOP_PRUNE_MIN_LIKES: dict[str, int] = dict(DEFAULT_PLATFORM_MIN_LIKES_FLOOR)
DEFAULT_FLOP_PRUNE_MIN_VIEWS: dict[str, int] = {
    k: v for k, v in DEFAULT_PLATFORM_MIN_VIEWS_FLOOR.items() if v > 0
}
DEFAULT_FLOP_PRUNE_YT_SHORTS_MIN_VIEWS = DEFAULT_YOUTUBE_SHORTS_MIN_VIEWS_FLOOR
DEFAULT_FLOP_PRUNE_YT_SHORTS_MIN_LIKES = DEFAULT_YOUTUBE_SHORTS_MIN_LIKES_FLOOR
DEFAULT_FLOP_PRUNE_PROTECT_CONTENT_SCORE = 78.0
DEFAULT_FLOP_PRUNE_PROTECT_GRADES: frozenset[str] = frozenset({"A"})
DEFAULT_FLOP_PRUNE_MIN_AGE_HOURS = 120.0
DEFAULT_FOLLOWER_VIRAL_VIEW_RATIO = 2.0
DEFAULT_FOLLOWER_VIRAL_LIKE_RATIO = 0.50


def resolve_unfiltered_channel_baselines(
    data_dir: str | os.PathLike[str] | None,
    warehouse_rows: list[dict[str, Any]],
) -> dict[str, dict[str, Any]]:
    """Build per-channel true organic baseline median & followers without sample bias.

    Priority per channel:
    1. ``_state/channel_baselines.json`` (computed over up to 50 unfiltered mature posts).
    2. ``_catalog/jobs/*.json`` (20+ unfiltered recent profile posts + profile followers).
    3. ``warehouse.sqlite3`` rows ONLY when >= 5 videos exist and neither (1) nor (2) exists
       (prevents 4 cherry-picked deep-sample videos from distorting channel median 10x-300x).
    """
    from feedcrawler.intelligence.account_scoring import _load_catalog_job_profiles

    data_path = runner_data_dir(data_dir)
    saved_baselines = load_channel_baselines(data_path)
    jobs_by_url, jobs_by_hk = _load_catalog_job_profiles(data_path)

    bl_by_norm_url: dict[str, dict[str, Any]] = {}
    for raw_url, entry in saved_baselines.items():
        nurl = normalize_account_url(raw_url)
        if nurl and isinstance(entry, dict):
            bl_by_norm_url[nurl] = entry

    wh_vals: dict[tuple[str, str], list[float]] = defaultdict(list)
    for r in warehouse_rows:
        plat = str(r.get("platform") or "").strip().lower()
        ch_id = str(r.get("profile_url") or r.get("account_handle") or "").strip()
        val = r.get("likes") if plat == "douyin" else (r.get("views") or r.get("likes"))
        if isinstance(val, (int, float)) and val > 0:
            wh_vals[(plat, ch_id)].append(float(val))

    resolved: dict[str, dict[str, Any]] = {}
    for r in warehouse_rows:
        vkey = str(r.get("video_key") or "")
        plat = str(r.get("platform") or "").strip().lower()
        purl = str(r.get("profile_url") or "").strip()
        handle = str(r.get("account_handle") or "").strip()
        nurl = normalize_account_url(purl)
        hk = extract_handle_key(purl, plat, handle)

        job = (
            (jobs_by_url.get(nurl) if nurl else None)
            or (jobs_by_hk.get(hk) if hk else None)
            or (jobs_by_hk.get((plat, handle.lstrip("@").lower())) if handle else None)
        )
        followers_raw = job.get("followers") if isinstance(job, dict) else None
        followers = (
            int(followers_raw)
            if isinstance(followers_raw, (int, float))
            and not isinstance(followers_raw, bool)
            and followers_raw > 0
            else None
        )

        bl = bl_by_norm_url.get(nurl) if nurl else None
        med_reach: float | None = None
        metric = "likes" if plat == "douyin" else "views"
        source = "none"
        if (
            isinstance(bl, dict)
            and bl.get("baseline_available")
            and isinstance(bl.get("baseline_median"), (int, float))
            and float(bl["baseline_median"]) > 0
        ):
            med_reach = float(bl["baseline_median"])
            metric = str(bl.get("metric") or metric)
            source = "baseline_state"

        if med_reach is None and isinstance(job, dict):
            snap_posts = [p for p in (job.get("posts") or []) if isinstance(p, dict)]
            if plat == "douyin":
                vals = [
                    float(p["likes"])
                    for p in snap_posts
                    if isinstance(p.get("likes"), (int, float)) and p["likes"] > 0
                ]
            else:
                vals = [
                    float(p["views"])
                    for p in snap_posts
                    if isinstance(p.get("views"), (int, float)) and p["views"] > 0
                ]
                if not vals:
                    vals = [
                        float(p["likes"])
                        for p in snap_posts
                        if isinstance(p.get("likes"), (int, float)) and p["likes"] > 0
                    ]
                    if vals:
                        metric = "likes"
            if len(vals) >= 3:
                med_reach = float(median(vals))
                source = "catalog_snapshot"

        if med_reach is None:
            ch_id = purl or handle
            w_list = wh_vals.get((plat, ch_id)) or []
            if len(w_list) >= 5:
                med_reach = float(median(w_list))
                source = "warehouse"

        resolved[vkey] = {
            "median_reach": med_reach,
            "metric": metric,
            "followers": followers,
            "source": source,
        }
    return resolved


def evaluate_channel_viral_breakout(
    row: dict[str, Any],
    channel_baseline: dict[str, Any] | None,
    *,
    viral_multiplier: float = DEFAULT_VIRAL_BREAKOUT_MULTIPLIER,
    follower_view_ratio: float = DEFAULT_FOLLOWER_VIRAL_VIEW_RATIO,
    follower_like_ratio: float = DEFAULT_FOLLOWER_VIRAL_LIKE_RATIO,
) -> dict[str, Any]:
    """Determine pure per-channel organic virality (relative to channel median & followers).

    Never uses a hardcoded absolute view threshold:
    - A 20K-view video on a 5K-median / 10K-follower channel IS viral (4x median, 2x followers).
    - A 300K-view video on a 2M-median / 10M-follower channel is NOT viral (0.15x median).
    - Suspected paid-boost ads (disharmony gate) are NEVER classified as organic viral.
    """
    if is_disharmony_ads_suspect(row):
        return {
            "is_viral": False,
            "rel_median": None,
            "follower_ratio": None,
            "viral_strength": 0.0,
            "reason": "ads_suspect",
        }

    plat = str(row.get("platform") or "").strip().lower()
    bl = channel_baseline if isinstance(channel_baseline, dict) else {}
    med = bl.get("median_reach")
    metric = str(bl.get("metric") or ("likes" if plat == "douyin" else "views"))
    followers = bl.get("followers")

    views = row.get("views")
    likes = row.get("likes")
    val = (
        float(likes)
        if metric == "likes" and isinstance(likes, (int, float)) and likes > 0
        else (
            float(views)
            if isinstance(views, (int, float)) and views > 0
            else (float(likes) if isinstance(likes, (int, float)) and likes > 0 else None)
        )
    )

    rel_median = (
        round(val / float(med), 3)
        if (val is not None and isinstance(med, (int, float)) and med > 0)
        else None
    )

    fol_ratio: float | None = None
    fol_viral = False
    fol_norm_strength = 0.0
    if isinstance(followers, (int, float)) and followers >= 1_000:
        if plat == "douyin" or not (isinstance(views, (int, float)) and views > 0):
            if isinstance(likes, (int, float)) and likes > 0:
                fol_ratio = round(float(likes) / float(followers), 3)
                if fol_ratio >= follower_like_ratio:
                    fol_viral = True
                    fol_norm_strength = (fol_ratio / follower_like_ratio) * viral_multiplier
        else:
            fol_ratio = round(float(views) / float(followers), 3)
            if fol_ratio >= follower_view_ratio:
                fol_viral = True
                fol_norm_strength = (fol_ratio / follower_view_ratio) * viral_multiplier

    med_viral = bool(rel_median is not None and rel_median >= viral_multiplier)
    # Only allow follower_breakout when the post is also clearly above its own channel median
    # (>= 1.5x) or when no median is available — prevents sub-median flops on high-FYP small
    # channels from being misclassified as viral breakouts.
    fol_viral = bool(fol_viral and (rel_median is None or rel_median >= 1.5))
    is_viral = med_viral or fol_viral
    viral_strength = round(max(rel_median or 0.0, fol_norm_strength), 3) if is_viral else 0.0
    reason = (
        "median_and_follower_breakout"
        if (med_viral and fol_viral)
        else ("median_breakout" if med_viral else ("follower_breakout" if fol_viral else "normal"))
    )
    return {
        "is_viral": is_viral,
        "rel_median": rel_median,
        "follower_ratio": fol_ratio,
        "viral_strength": viral_strength,
        "reason": reason,
    }


def _iso_utc(dt: datetime | None = None) -> str:
    val = dt or datetime.now(UTC)
    if val.tzinfo is None:
        val = val.replace(tzinfo=UTC)
    return val.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def _extract_json_object(raw_text: str) -> dict[str, Any]:
    text = str(raw_text or "").strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.I)
        text = re.sub(r"\s*```$", "", text)
    start = text.find("{")
    end = text.rfind("}")
    if start == -1 or end == -1 or end < start:
        raise ValueError("No JSON object found in triage response")
    parsed = json.loads(text[start : end + 1])
    if not isinstance(parsed, dict):
        raise ValueError("Triage response root must be a JSON object")
    return parsed


def _resolve_triage_llm_config() -> tuple[str, str, str]:
    base_url = os.environ.get("LLM_BASE_URL", "").strip().rstrip("/")
    api_key = os.environ.get("LLM_API_KEY", "").strip()
    model = (
        os.environ.get("LLM_TRIAGE_MODEL", "").strip()
        or os.environ.get("LLM_VIDEO_MODEL", "").strip()
        or os.environ.get("LLM_MODEL", "").strip()
    )
    return base_url, api_key, model


def _candidate_text_snippet(candidate: dict[str, Any]) -> str:
    title = re.sub(r"\s+", " ", str(candidate.get("title") or "")).strip()
    caption = re.sub(r"\s+", " ", str(candidate.get("caption") or "")).strip()
    if title and caption and title.lower() not in caption.lower():
        combined = f"{title} | {caption}"
    else:
        combined = caption or title
    return combined[:240]


def triage_predownload_candidates(
    platform: str,
    candidates: list[dict[str, Any]],
    *,
    channel_topics: Iterable[str] | None = None,
    channel_tier: str | None = None,
    max_batch: int = DEFAULT_TRIAGE_MAX_BATCH,
    llm_post_fn: Callable[..., Any] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, Any]]:
    """Run one lightweight LLM text triage batch BEFORE downloading media files.

    Design invariants:
    - Fail-open: unconfigured LLM, network errors, timeouts, or malformed JSON keep ALL
      Tier-1 candidates untouched so crawling never breaks.
    - Organic Viral Protection: candidates flagged ``is_viral_breakout=True`` are kept
      unless explicitly classified as ``hard_sell_spam``.
    """
    items = list(candidates or [])
    if not items:
        return [], [], {"status": "empty", "evaluated": 0, "skipped": 0}

    base_url, api_key, model = _resolve_triage_llm_config()
    if llm_post_fn is None and not (base_url and api_key and model):
        return (
            items,
            [],
            {"status": "skipped_llm_unconfigured", "evaluated": 0, "skipped": 0},
        )

    batch = items[: max(1, int(max_batch))]
    overflow = items[len(batch) :]

    # Skip triage cleanly if none of the candidates have any caption/title text to inspect.
    if not any(_candidate_text_snippet(c) for c in batch):
        return (
            items,
            [],
            {"status": "skipped_no_text", "evaluated": 0, "skipped": 0},
        )

    rows_text: list[str] = []
    for cand in batch:
        pid = str(cand.get("post_id") or "")
        snippet = _candidate_text_snippet(cand) or "(empty caption)"
        dur = cand.get("duration_sec")
        if dur is None and isinstance(cand.get("duration_ms"), (int, float)):
            dur = round(float(cand["duration_ms"]) / 1000.0, 1)
        meta_bits = [
            f"id={pid}",
            f"dur={int(round(float(dur)))}s"
            if isinstance(dur, (int, float)) and dur > 0
            else "dur=?",
            f"rel_reach={cand.get('baseline_ratio')}",
            f"rel_save_like={cand.get('rel_save_to_like')}",
            f"viral_breakout={bool(cand.get('is_viral_breakout'))}",
        ]
        rows_text.append(f"- [{', '.join(meta_bits)}] {snippet}")

    topics_str = ", ".join(str(t) for t in (channel_topics or []) if str(t).strip()) or "general"
    tier_str = str(channel_tier or "unknown")

    system_prompt = (
        "You are a fast pre-download video curation filter for a personal knowledge & inspiration "
        "warehouse. Decide whether each candidate should be KEPT for downloading or SKIPPED based "
        "strictly on its metadata and caption/title. Return ONLY valid JSON."
    )
    user_prompt = (
        f"Platform: {platform} | Channel Tier: {tier_str} | Topics: {topics_str}\n\n"
        "Rules:\n"
        "1. Default to 'keep' whenever uncertain or when the caption is brief but plausible.\n"
        "2. IMPORTANT — Organic viral breakouts (viral_breakout=True) almost always succeeded for "
        "a strong hook, pacing, emotion, or craft reason: ALWAYS 'keep' (category='viral_hook') "
        "UNLESS the text is blatantly pure hard_sell_spam (coupon/shop link/course sales ad).\n"
        "3. Mark 'skip' ONLY for clear low-value items in one of these categories:\n"
        "   - 'hard_sell_spam': pure sales pitch, discount/course enrollment ad, affiliate promo\n"
        "   - 'empty_trend_noise': meaningless trend/fluff with zero teaching, story, or craft\n"
        "   - 'redundant_duplicate': near-identical repeat of a stronger post in this same list\n\n"
        "Candidates:\n" + "\n".join(rows_text) + "\n\nRespond ONLY with JSON:\n"
        '{"decisions": [{"post_id": "<id>", "action": "keep"|"skip", '
        '"category": "quality"|"viral_hook"|"hard_sell_spam"|'
        '"empty_trend_noise"|"redundant_duplicate", '
        '"reason": "<max 12 words>"}]}'
    )

    try:
        timeout = float(
            os.environ.get("LLM_TRIAGE_TIMEOUT_SECONDS", str(DEFAULT_TRIAGE_TIMEOUT_SECONDS))
            or DEFAULT_TRIAGE_TIMEOUT_SECONDS
        )
        timeout = max(5.0, min(60.0, timeout))
    except ValueError:
        timeout = DEFAULT_TRIAGE_TIMEOUT_SECONDS

    payload = {
        "model": model or "triage-model",
        "temperature": 0.1,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
    }

    try:
        if llm_post_fn is not None:
            resp = llm_post_fn(
                f"{base_url}/chat/completions"
                if base_url
                else "https://llm.local/chat/completions",
                payload,
                timeout,
            )
            data = resp.json() if hasattr(resp, "json") else resp
        else:
            response = httpx.post(
                f"{base_url}/chat/completions",
                headers={
                    "Authorization": f"Bearer {api_key}",
                    "Content-Type": "application/json",
                },
                json=payload,
                timeout=timeout,
            )
            response.raise_for_status()
            data = response.json()

        raw_content = (
            data.get("choices", [{}])[0].get("message", {}).get("content", "")
            if isinstance(data, dict)
            else ""
        )
        parsed = _extract_json_object(raw_content)
        decisions_raw = parsed.get("decisions")
        if not isinstance(decisions_raw, list):
            raise ValueError("Missing decisions list")
    except Exception as exc:
        LOGGER.warning("Pre-download caption triage fallback (%s)", type(exc).__name__)
        return (
            items,
            [],
            {
                "status": "fallback_error",
                "error": type(exc).__name__,
                "evaluated": len(batch),
                "skipped": 0,
            },
        )

    decisions_by_id: dict[str, dict[str, str]] = {}
    for entry in decisions_raw:
        if not isinstance(entry, dict):
            continue
        pid = str(entry.get("post_id") or "").strip()
        if not pid:
            continue
        decisions_by_id[pid] = {
            "action": str(entry.get("action") or "keep").strip().lower(),
            "category": str(entry.get("category") or "quality").strip().lower(),
            "reason": str(entry.get("reason") or "").strip()[:160],
        }

    kept: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []
    viral_protected = 0

    for cand in batch:
        pid = str(cand.get("post_id") or "")
        dec = decisions_by_id.get(pid)
        if dec and dec["action"] == "skip" and dec["category"] in VALID_SKIP_CATEGORIES:
            # Hard guardrail: organic viral breakouts are only skipped on explicit hard_sell_spam.
            if cand.get("is_viral_breakout") and dec["category"] != "hard_sell_spam":
                kept_item = dict(cand)
                kept_item["triage_category"] = "viral_hook_protected"
                kept.append(kept_item)
                viral_protected += 1
                continue
            dropped = dict(cand)
            dropped["skip_reason"] = "caption_triage_skip"
            dropped["triage_category"] = dec["category"]
            dropped["triage_reason"] = dec["reason"]
            skipped.append(dropped)
        else:
            kept_item = dict(cand)
            if dec:
                kept_item["triage_category"] = dec["category"]
            kept.append(kept_item)

    kept.extend(overflow)
    return (
        kept,
        skipped,
        {
            "status": "ok",
            "model": model or "custom",
            "evaluated": len(batch),
            "kept": len(kept),
            "skipped": len(skipped),
            "viral_protected": viral_protected,
        },
    )


# ---------------------------------------------------------------------------
# Tier 3A: Empirical Weight Calibration (Pure-Python Logistic / CV Learner)
# ---------------------------------------------------------------------------


def _default_reco_db_path(data_dir: str | os.PathLike[str] | None = None) -> Path:
    env_path = os.environ.get("RUB_RECO_DB_PATH", "").strip()
    if env_path:
        return Path(env_path)
    from feedcrawler.warehouse_reconcile import rub_reco_db_path

    candidate = rub_reco_db_path(warehouse_root(data_dir=data_dir))
    if os.environ.get("RUB_RECO_DB", "").strip() or candidate.is_file():
        return candidate
    return REPO_ROOT / "app" / "rub-web" / "data" / "rub_reco.sqlite3"


def _load_rub_user_feedback(
    reco_db_path: str | Path | None = None,
    *,
    data_dir: str | os.PathLike[str] | None = None,
) -> tuple[set[str], set[str]]:
    """Read positive (liked/saved/replayed/completed) & negative feedback from rub_reco.sqlite3."""
    db_path = Path(reco_db_path) if reco_db_path else _default_reco_db_path(data_dir)
    if not db_path.is_file():
        return set(), set()
    liked: set[str] = set()
    disliked: set[str] = set()
    conn: sqlite3.Connection | None = None
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=30.0)
        conn.execute("PRAGMA busy_timeout = 30000")
        tables = {
            r[0]
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        if "viewer_interactions" in tables:
            for vkey, is_liked, is_saved, replays, max_ratio, watch_cnt, reward in conn.execute(
                """
                SELECT video_key, liked, saved, replay_count, max_watch_ratio,
                       watch_count, last_reward
                FROM viewer_interactions
                WHERE video_key IS NOT NULL
                """
            ).fetchall():
                if (
                    int(is_liked or 0) > 0
                    or int(is_saved or 0) > 0
                    or int(replays or 0) > 0
                    or float(max_ratio or 0.0) >= 0.85
                ):
                    liked.add(str(vkey))
                elif (
                    int(watch_cnt or 0) >= 1
                    and float(max_ratio or 0.0) < 0.15
                    and float(reward or 0.0) < 0.0
                ):
                    disliked.add(str(vkey))
        if "viewer_events" in tables:
            for vkey, ev_type in conn.execute(
                "SELECT video_key, event_type FROM viewer_events WHERE video_key IS NOT NULL"
            ).fetchall():
                ev = str(ev_type or "").lower()
                if ev in {"like", "save", "bookmark", "complete", "rewatch"}:
                    liked.add(str(vkey))
                elif ev in {"dislike", "hide", "not_interested"}:
                    disliked.add(str(vkey))
    except sqlite3.Error:
        return set(), set()
    finally:
        if conn is not None:
            conn.close()
    disliked -= liked
    return liked, disliked


def _fit_positive_logistic_weights(
    samples: list[tuple[list[float], float]],
    *,
    l2: float = 0.25,
    lr: float = 0.08,
    steps: int = 250,
    floors: tuple[float, ...] = (0.15, 0.10, 0.15, 0.05),
    caps: tuple[float, ...] = (0.55, 0.45, 0.50, 0.25),
) -> list[float]:
    """Fit non-negative normalized 4-feature weights via L2-regularized logistic GD."""
    if len(samples) < 25:
        return [
            DEFAULT_MULTISIGNAL_WEIGHTS["reach"],
            DEFAULT_MULTISIGNAL_WEIGHTS["save_vol"],
            DEFAULT_MULTISIGNAL_WEIGHTS["save_depth"],
            DEFAULT_MULTISIGNAL_WEIGHTS["duration"],
        ]
    d = 4
    w = [0.25] * d
    bias = 0.0
    n = float(len(samples))

    for _ in range(steps):
        grad_w = [0.0] * d
        grad_b = 0.0
        for x, y in samples:
            z = max(-20.0, min(20.0, bias + sum(wi * xi for wi, xi in zip(w, x, strict=True))))
            pred = 1.0 / (1.0 + math.exp(-z))
            err = pred - y
            grad_b += err
            for j in range(d):
                grad_w[j] += err * x[j]
        bias -= lr * (grad_b / n)
        for j in range(d):
            w[j] -= lr * ((grad_w[j] / n) + l2 * w[j])
            w[j] = max(0.0, w[j])

    raw_sum = sum(w)
    if raw_sum <= 1e-6:
        norm = [
            DEFAULT_MULTISIGNAL_WEIGHTS["reach"],
            DEFAULT_MULTISIGNAL_WEIGHTS["save_vol"],
            DEFAULT_MULTISIGNAL_WEIGHTS["save_depth"],
            DEFAULT_MULTISIGNAL_WEIGHTS["duration"],
        ]
    else:
        norm = [val / raw_sum for val in w]

    # Blend 60% learned + 40% empirical prior and enforce domain floors/caps so noisy splits
    # never collapse reach or save_depth to 0.
    prior = [
        DEFAULT_MULTISIGNAL_WEIGHTS["reach"],
        DEFAULT_MULTISIGNAL_WEIGHTS["save_vol"],
        DEFAULT_MULTISIGNAL_WEIGHTS["save_depth"],
        DEFAULT_MULTISIGNAL_WEIGHTS["duration"],
    ]
    blended = [max(floors[j], min(caps[j], 0.60 * norm[j] + 0.40 * prior[j])) for j in range(d)]
    total = sum(blended)
    return [round(val / total, 4) for val in blended]


def _score_record_with_weights(rec: dict[str, Any], weights: dict[str, float]) -> float:
    parts: list[tuple[float, float]] = []
    if rec.get("rel_reach") is not None and weights["reach"] > 0:
        parts.append((weights["reach"], max(0.10, min(3.0, float(rec["rel_reach"])))))
    if rec.get("rel_saves") is not None and weights["save_vol"] > 0:
        parts.append((weights["save_vol"], max(0.10, min(3.0, float(rec["rel_saves"])))))
    if rec.get("rel_sl") is not None and weights["save_depth"] > 0:
        parts.append((weights["save_depth"], max(0.20, min(2.5, float(rec["rel_sl"])))))
    if (not rec.get("short_ok")) and rec.get("rel_dur") is not None and weights["duration"] > 0:
        parts.append((weights["duration"], max(0.40, min(1.8, float(rec["rel_dur"])))))
    if not parts:
        return float(rec.get("rel_reach") or 0.0)
    w_sum = sum(w for w, _ in parts)
    return math.exp(sum(w * math.log(v) for w, v in parts) / w_sum)


def _decide_record_keep(
    rec: dict[str, Any],
    weights: dict[str, float],
    tier_cutoffs: dict[str, float],
    *,
    viral_mult: float = DEFAULT_VIRAL_BREAKOUT_MULTIPLIER,
) -> bool:
    if rec.get("is_viral_breakout"):
        return True
    if (
        rec.get("rel_lv") is not None
        and rec.get("rel_sl") is not None
        and rec["rel_lv"] < 0.55
        and rec["rel_sl"] < 0.65
    ):
        return False
    if (
        (not rec.get("short_ok"))
        and rec.get("duration_sec") is not None
        and rec["duration_sec"] < 15.0
        and (rec.get("rel_sl") is None or rec["rel_sl"] < 1.30)
    ):
        return False
    tier = str(rec.get("ch_tier") or "B")
    if (
        tier in {"S", "A", "B"}
        and rec.get("rel_sl") is not None
        and rec["rel_sl"] >= 1.25
        and (rec.get("rel_reach") or 0.0) >= 0.25
        and (rec.get("short_ok") or rec.get("duration_sec") is None or rec["duration_sec"] >= 30.0)
    ):
        return True
    score = _score_record_with_weights(rec, weights)
    cutoff = tier_cutoffs.get(tier, 0.85)
    return score >= cutoff


def _summarize_backtest(records: list[dict[str, Any]], kept_flags: list[bool]) -> dict[str, Any]:
    kept = [r for r, flag in zip(records, kept_flags, strict=True) if flag]
    dropped = [r for r, flag in zip(records, kept_flags, strict=True) if not flag]
    total = len(records)
    if not total or not kept:
        return {"total": total, "kept": 0}
    a_all = sum(1 for r in records if r.get("quality_grade") == "A")
    a_kept = sum(1 for r in kept if r.get("quality_grade") == "A")
    ab_kept = sum(1 for r in kept if r.get("quality_grade") in {"A", "B"})
    viral_all = sum(1 for r in records if r.get("is_viral_breakout"))
    viral_kept = sum(1 for r in kept if r.get("is_viral_breakout"))
    low_all = sum(1 for r in records if (r.get("content_score") or 0) < 62.0)
    low_kept = sum(1 for r in kept if (r.get("content_score") or 0) < 62.0)
    sel_kept = [r["selection_score"] for r in kept if r.get("selection_score") is not None]
    return {
        "total": total,
        "kept": len(kept),
        "keep_rate": round(len(kept) / total, 4),
        "ab_precision": round(ab_kept / len(kept), 4),
        "a_recall": round(a_kept / max(1, a_all), 4),
        "viral_recall": round(viral_kept / max(1, viral_all), 4) if viral_all else 1.0,
        "low_content_kept_rate": round(low_kept / max(1, low_all), 4) if low_all else 0.0,
        "mean_content_kept": round(mean(float(r["content_score"]) for r in kept), 2),
        "mean_content_dropped": (
            round(mean(float(r["content_score"]) for r in dropped), 2) if dropped else None
        ),
        "mean_selection_kept": round(mean(float(x) for x in sel_kept), 2) if sel_kept else None,
    }


def fit_predownload_model(
    *,
    data_dir: str | os.PathLike[str] | None = None,
    warehouse_dir: str | os.PathLike[str] | None = None,
    reco_db_path: str | Path | None = None,
    write_state: bool = True,
    min_channel_videos: int = 5,
) -> dict[str, Any]:
    """Fit per-platform pre-download weights & tier cutoffs on local Warehouse (+ rub-web)."""
    data_path = runner_data_dir(data_dir)
    root = warehouse_root(warehouse_dir=warehouse_dir, data_dir=data_path)
    db_path = warehouse_db_path(root)
    if not db_path.is_file():
        return {"ok": False, "error": "warehouse_db_missing"}

    from feedcrawler.intelligence.account_scoring import evaluate_warehouse_channels

    ch_audit = evaluate_warehouse_channels(warehouse_dir=root, data_dir=data_path)
    ch_by_url: dict[str, dict[str, Any]] = {}
    ch_by_handle: dict[tuple[str, str], dict[str, Any]] = {}
    for ch in ch_audit.get("channels") or []:
        if ch.get("profile_url"):
            ch_by_url[str(ch["profile_url"]).rstrip("/").lower()] = ch
        if ch.get("platform") and ch.get("handle"):
            ch_by_handle[(str(ch["platform"]).lower(), str(ch["handle"]).lower())] = ch

    user_liked, user_disliked = _load_rub_user_feedback(reco_db_path, data_dir=data_path)

    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 30000")
    try:
        rows = [
            dict(r)
            for r in conn.execute(
                """
                SELECT video_key, platform, account_handle, profile_url,
                       views, likes, comments, saves, shares, duration_sec,
                       content_score, quality_grade, engagement_score,
                       selection_score, primary_topic
                FROM videos
                WHERE active_assessment_version = 'auto_v3'
                  AND content_score IS NOT NULL AND content_score > 0
                """
            ).fetchall()
        ]
    finally:
        conn.close()

    ch_baselines = resolve_unfiltered_channel_baselines(data_path, rows)

    by_ch: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for row in rows:
        plat = str(row.get("platform") or "").strip().lower()
        purl = str(row.get("profile_url") or "").strip()
        handle = str(row.get("account_handle") or "").strip()
        ch_info = ch_by_url.get(purl.rstrip("/").lower()) or ch_by_handle.get(
            (plat, handle.lower())
        )
        row["ch_tier"] = str(ch_info.get("tier") or "B") if ch_info else "B"
        top_topic = ((ch_info or {}).get("metrics") or {}).get("top_topic") or row.get(
            "primary_topic"
        )
        row["short_ok"] = is_short_format_topic([top_topic] if top_topic else [])
        by_ch[(plat, purl or handle or row["video_key"])].append(row)

    records: list[dict[str, Any]] = []
    for (plat, ch_key), vids in by_ch.items():
        if len(vids) < min_channel_videos:
            continue
        v_list = [float(r["views"]) for r in vids if r.get("views") and r["views"] > 0]
        l_list = [float(r["likes"]) for r in vids if r.get("likes") is not None]
        sv_list = [float(r["saves"]) for r in vids if r.get("saves") is not None]
        dur_list = [
            float(r["duration_sec"])
            for r in vids
            if r.get("duration_sec") and r["duration_sec"] > 0
        ]
        sl_list = [
            float(r["saves"]) / float(r["likes"])
            for r in vids
            if r.get("likes") and r["likes"] >= 10 and r.get("saves") is not None
        ]
        lv_list = [
            float(r["likes"]) / float(r["views"])
            for r in vids
            if r.get("views") and r["views"] > 0 and r.get("likes") is not None
        ]

        med_v = float(median(v_list)) if v_list else None
        med_l = float(median(l_list)) if l_list else None
        med_sv = float(median(sv_list)) if any(x > 0 for x in sv_list) else None
        med_dur = float(median(dur_list)) if dur_list else None
        med_sl = float(median(sl_list)) if any(x > 0 for x in sl_list) else None
        med_lv = float(median(lv_list)) if any(x > 0 for x in lv_list) else None

        for r in vids:
            vw = float(r["views"]) if r.get("views") and r["views"] > 0 else None
            lk = float(r["likes"]) if r.get("likes") is not None else None
            sv = float(r["saves"]) if r.get("saves") is not None else None
            cm = float(r["comments"]) if r.get("comments") is not None else None
            dur = (
                float(r["duration_sec"])
                if r.get("duration_sec") and r["duration_sec"] > 0
                else None
            )

            ads_suspect = bool(
                vw is not None
                and vw >= 10_000
                and lk is not None
                and cm is not None
                and (lk / vw) < 0.005
                and (cm / max(lk, 1.0)) < 0.001
            )
            rel_reach = (
                (lk / med_l)
                if (plat == "douyin" and lk is not None and med_l and med_l > 0)
                else (
                    (vw / med_v)
                    if (vw is not None and med_v and med_v > 0)
                    else ((lk / med_l) if (lk is not None and med_l and med_l > 0) else None)
                )
            )
            if rel_reach is None or ads_suspect:
                continue
            rel_saves = (sv / med_sv) if (sv is not None and med_sv and med_sv > 0) else None
            rel_sl = (
                ((sv / lk) / med_sl)
                if (sv is not None and lk is not None and lk >= 10 and med_sl and med_sl > 0)
                else None
            )
            rel_lv = (
                ((lk / vw) / med_lv)
                if (lk is not None and vw is not None and vw > 0 and med_lv and med_lv > 0)
                else None
            )
            rel_dur = (dur / med_dur) if (dur is not None and med_dur and med_dur > 0) else None
            v_info = evaluate_channel_viral_breakout(r, ch_baselines.get(str(r["video_key"])))
            is_viral = bool(v_info["is_viral"] or rel_reach >= DEFAULT_VIRAL_BREAKOUT_MULTIPLIER)
            vkey = str(r["video_key"])

            # Target label: high content value OR genuine organic viral OR rub-web liked
            liked_flag = vkey in user_liked
            disliked_flag = vkey in user_disliked
            cs = float(r["content_score"])
            if liked_flag or is_viral or r.get("quality_grade") in {"A", "B"} or cs >= 73.0:
                y = 1.0
            elif disliked_flag or cs < 66.0:
                y = 0.0
            else:
                y = None

            x_vec = [
                math.log(max(0.10, min(3.0, rel_reach))),
                math.log(max(0.10, min(3.0, rel_saves))) if rel_saves is not None else 0.0,
                math.log(max(0.20, min(2.5, rel_sl))) if rel_sl is not None else 0.0,
                (
                    math.log(max(0.40, min(1.8, rel_dur)))
                    if (not r["short_ok"] and rel_dur is not None)
                    else 0.0
                ),
            ]
            records.append(
                {
                    **r,
                    "ch_group": f"{plat}:{ch_key}",
                    "rel_reach": rel_reach,
                    "rel_saves": rel_saves,
                    "rel_sl": rel_sl,
                    "rel_lv": rel_lv,
                    "rel_dur": rel_dur,
                    "is_viral_breakout": is_viral,
                    "x_vec": x_vec,
                    "y_label": y,
                }
            )

    if len(records) < 30:
        return {"ok": False, "error": "insufficient_samples", "sample_count": len(records)}

    def _weights_dict(vec: list[float]) -> dict[str, float]:
        return {
            "reach": vec[0],
            "save_vol": vec[1],
            "save_depth": vec[2],
            "duration": vec[3],
        }

    # Fit per-platform weights + pooled default
    weights_by_platform: dict[str, dict[str, float]] = {}
    all_labeled = [(r["x_vec"], r["y_label"]) for r in records if r["y_label"] is not None]
    weights_by_platform["_default"] = _weights_dict(_fit_positive_logistic_weights(all_labeled))
    for plat in ("tiktok", "douyin", "youtube", "bilibili"):
        plat_labeled = [
            (r["x_vec"], r["y_label"])
            for r in records
            if r["platform"] == plat and r["y_label"] is not None
        ]
        if len(plat_labeled) >= 40:
            weights_by_platform[plat] = _weights_dict(_fit_positive_logistic_weights(plat_labeled))
        else:
            weights_by_platform[plat] = dict(weights_by_platform["_default"])

    # Channel-grouped 5-fold out-of-fold validation (no same-channel leakage)
    ch_groups = sorted({r["ch_group"] for r in records})
    fold_of = {cg: idx % 5 for idx, cg in enumerate(ch_groups)}
    tier_cutoffs = dict(DEFAULT_TIER_CUTOFFS)

    oof_flags: list[bool] = []
    baseline_flags: list[bool] = []
    for fold in range(5):
        train_labeled = [
            (r["x_vec"], r["y_label"])
            for r in records
            if fold_of[r["ch_group"]] != fold and r["y_label"] is not None
        ]
        fold_w_default = _weights_dict(_fit_positive_logistic_weights(train_labeled))
        fold_w_by_plat: dict[str, dict[str, float]] = {"_default": fold_w_default}
        for plat in ("tiktok", "douyin"):
            p_train = [
                (r["x_vec"], r["y_label"])
                for r in records
                if fold_of[r["ch_group"]] != fold
                and r["platform"] == plat
                and r["y_label"] is not None
            ]
            fold_w_by_plat[plat] = (
                _weights_dict(_fit_positive_logistic_weights(p_train))
                if len(p_train) >= 40
                else fold_w_default
            )
        for r in records:
            if fold_of[r["ch_group"]] != fold:
                continue
            w = fold_w_by_plat.get(r["platform"], fold_w_default)
            oof_flags.append(_decide_record_keep(r, w, tier_cutoffs))
            baseline_flags.append(float(r["rel_reach"]) >= 0.80)

    # Reorder records matching fold iteration for exact OOF summary
    oof_records = [r for fold in range(5) for r in records if fold_of[r["ch_group"]] == fold]
    cv_learned = _summarize_backtest(oof_records, oof_flags)
    cv_baseline = _summarize_backtest(oof_records, baseline_flags)

    model_payload: dict[str, Any] = {
        "ok": True,
        "model_version": PREDOWNLOAD_MODEL_VERSION,
        "trained_at": _iso_utc(),
        "sample_count": len(records),
        "labeled_count": len(all_labeled),
        "channel_count": len(ch_groups),
        "rub_feedback_positive_count": len(user_liked),
        "rub_feedback_negative_count": len(user_disliked),
        "viral_breakout_multiplier": DEFAULT_VIRAL_BREAKOUT_MULTIPLIER,
        "weights_by_platform": weights_by_platform,
        "tier_cutoffs": tier_cutoffs,
        "cv_comparison": {
            "baseline_080_median": cv_baseline,
            "learned_3tier_cv": cv_learned,
        },
    }

    if write_state:
        out_path = predownload_model_state_path(data_path)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = out_path.with_name(f"{out_path.name}.{os.getpid()}.tmp")
        tmp.write_text(
            json.dumps(model_payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        tmp.replace(out_path)
        model_payload["model_path"] = str(out_path)

    return model_payload


def refresh_predownload_model_if_stale(
    *,
    data_dir: str | os.PathLike[str] | None = None,
    warehouse_dir: str | os.PathLike[str] | None = None,
    max_age_days: int = 7,
) -> dict[str, Any]:
    """Recalibrate ``_state/predownload_model.json`` if missing or older than ``max_age_days``."""
    data_path = runner_data_dir(data_dir)
    model_path = predownload_model_state_path(data_path)
    if model_path.is_file():
        try:
            payload = json.loads(model_path.read_text(encoding="utf-8"))
            trained_raw = str(payload.get("trained_at") or "").strip()
            if trained_raw:
                dt = datetime.fromisoformat(trained_raw.replace("Z", "+00:00"))
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=UTC)
                if datetime.now(UTC) - dt < timedelta(days=max(1, int(max_age_days))):
                    return {"refreshed": False, "reason": "fresh", "trained_at": trained_raw}
        except (OSError, ValueError):
            pass
    res = fit_predownload_model(data_dir=data_path, warehouse_dir=warehouse_dir, write_state=True)
    return {"refreshed": bool(res.get("ok")), **res}


# ---------------------------------------------------------------------------
# Tier 3B: Non-Destructive Post-Enrich Low-Value Prune (Explicit --apply Only)
# ---------------------------------------------------------------------------


def plan_low_value_prune(
    *,
    data_dir: str | os.PathLike[str] | None = None,
    warehouse_dir: str | os.PathLike[str] | None = None,
    reco_db_path: str | Path | None = None,
    max_content_score: float = DEFAULT_PRUNE_MAX_CONTENT_SCORE,
    max_engagement_score: float = DEFAULT_PRUNE_MAX_ENGAGEMENT_SCORE,
    viral_multiplier: float = DEFAULT_VIRAL_BREAKOUT_MULTIPLIER,
) -> dict[str, Any]:
    """Read-only plan of Grade-D low-value media bundles eligible for safe media cleanup.

    NEVER selects:
    - Any video liked/bookmarked/watched to completion in rub-web.
    - Any video with high audience engagement (engagement_score >= 70).
    - Any organic viral breakout (>= 3.0x channel median reach).
    - Any video with content_score >= 55 or not graded 'D'.
    """
    data_path = runner_data_dir(data_dir)
    root = warehouse_root(warehouse_dir=warehouse_dir, data_dir=data_path)
    db_path = warehouse_db_path(root)
    if not db_path.is_file():
        return {"ok": False, "error": "warehouse_db_missing", "candidates": []}

    user_liked, _ = _load_rub_user_feedback(reco_db_path, data_dir=data_path)

    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 30000")
    try:
        all_rows = [
            dict(r)
            for r in conn.execute(
                """
                SELECT video_key, platform, post_id, bundle_relpath, account_handle,
                       profile_url, title, has_video, source_status, views, likes, comments,
                       content_score, quality_grade, engagement_score,
                       active_assessment_version
                FROM videos
                """
            ).fetchall()
        ]
    finally:
        conn.close()

    # Resolve per-channel unfiltered organic baselines (saved baseline -> catalog snapshot -> WH)
    # so 4-video cherry-picked deep samples NEVER distort channel median and hide viral hits.
    ch_baselines = resolve_unfiltered_channel_baselines(data_path, all_rows)

    candidates: list[dict[str, Any]] = []
    protected_counts = {"user_engaged": 0, "viral_breakout": 0, "high_engagement": 0}
    total_reclaimable_bytes = 0

    for r in all_rows:
        if r.get("active_assessment_version") != "auto_v3":
            continue
        if int(r.get("has_video") or 0) != 1:
            continue
        if str(r.get("quality_grade") or "").upper() != "D":
            continue
        cs = r.get("content_score")
        if not isinstance(cs, (int, float)) or cs <= 0 or cs >= float(max_content_score):
            continue

        vkey = str(r["video_key"])
        if vkey in user_liked:
            protected_counts["user_engaged"] += 1
            continue

        eng = r.get("engagement_score")
        if isinstance(eng, (int, float)) and eng >= float(max_engagement_score):
            protected_counts["high_engagement"] += 1
            continue

        viral_info = evaluate_channel_viral_breakout(
            r, ch_baselines.get(vkey), viral_multiplier=viral_multiplier
        )
        if viral_info["is_viral"]:
            protected_counts["viral_breakout"] += 1
            continue

        plat = str(r.get("platform") or "").lower()

        bundle_dir = root / str(r.get("bundle_relpath") or "")
        reclaim_bytes = 0
        for sub in PRUNE_MEDIA_SUBDIRS:
            sub_dir = bundle_dir / sub
            if sub_dir.is_dir():
                for fp in sub_dir.rglob("*"):
                    if fp.is_file():
                        try:
                            reclaim_bytes += fp.stat().st_size
                        except OSError:
                            pass
        total_reclaimable_bytes += reclaim_bytes
        candidates.append(
            {
                "video_key": vkey,
                "platform": plat,
                "account_handle": r.get("account_handle"),
                "title": (r.get("title") or "")[:100],
                "content_score": round(float(cs), 1),
                "engagement_score": round(float(eng), 1) if isinstance(eng, (int, float)) else None,
                "bundle_relpath": r.get("bundle_relpath"),
                "reclaimable_mb": round(reclaim_bytes / (1024 * 1024), 2),
            }
        )

    candidates.sort(key=lambda item: (item["content_score"], -item["reclaimable_mb"]))
    return {
        "ok": True,
        "dry_run": True,
        "candidate_count": len(candidates),
        "reclaimable_mb": round(total_reclaimable_bytes / (1024 * 1024), 2),
        "protected_counts": protected_counts,
        "candidates": candidates,
    }


def _prune_video_bundle_media(
    conn: sqlite3.Connection,
    root: Path,
    *,
    video_key: str,
    bundle_rel: str,
    now_iso: str,
    retention_tier: str = "pruned_low_value",
    prune_reason: str | None = None,
) -> tuple[bool, int]:
    """Delete heavy media subdirectories for one bundle while preserving manifest & SQLite row."""
    rel = str(bundle_rel or "").strip()
    if not rel:
        return False, 0
    videos_root = (root / "videos").resolve()
    try:
        bundle_dir = resolve_relpath(root, rel).resolve()
    except ValueError:
        return False, 0
    if (
        not bundle_dir.is_dir()
        or bundle_dir == videos_root
        or bundle_dir.parent == videos_root
        or not bundle_dir.is_relative_to(videos_root)
    ):
        return False, 0

    freed_bytes = 0
    pruned_prefixes = tuple(f"{rel.rstrip('/')}/{sub}/" for sub in PRUNE_MEDIA_SUBDIRS)
    for sub in PRUNE_MEDIA_SUBDIRS:
        sub_dir = bundle_dir / sub
        if sub_dir.is_dir():
            for fp in sub_dir.rglob("*"):
                if fp.is_file():
                    try:
                        freed_bytes += fp.stat().st_size
                    except OSError:
                        pass
            shutil.rmtree(sub_dir, ignore_errors=True)

    manifest_path = bundle_dir / "manifest.json"
    if manifest_path.is_file():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest["source_status"] = "pruned_low_value"
            manifest["audio_gate_status"] = "media_missing"
            manifest["retention_tier"] = retention_tier
            if prune_reason:
                manifest["prune_reason"] = prune_reason
            manifest["pruned_at"] = now_iso
            manifest["updated_at"] = now_iso
            if isinstance(manifest.get("assets"), list):
                kept_assets = []
                for asset in manifest["assets"]:
                    if not isinstance(asset, dict):
                        continue
                    arel = str(asset.get("relpath") or "")
                    if any(arel.startswith(pref) for pref in pruned_prefixes):
                        continue
                    try:
                        if arel and not resolve_relpath(root, arel).is_file():
                            continue
                    except ValueError:
                        continue
                    kept_assets.append(asset)
                manifest["assets"] = kept_assets
            _write_json_atomic(manifest_path, manifest)
        except (OSError, ValueError):
            pass

    asset_rows = conn.execute(
        "SELECT asset_id, relpath FROM assets WHERE video_key = ?",
        (video_key,),
    ).fetchall()
    for arow in asset_rows:
        arel = str(arow["relpath"] or "")
        missing_on_disk = False
        try:
            missing_on_disk = bool(arel) and not resolve_relpath(root, arel).is_file()
        except ValueError:
            missing_on_disk = True
        if missing_on_disk or any(arel.startswith(pref) for pref in pruned_prefixes):
            conn.execute("DELETE FROM assets WHERE asset_id = ?", (arow["asset_id"],))

    conn.execute(
        """
        UPDATE videos
        SET has_video = 0,
            has_extracted_audio = 0,
            source_status = 'pruned_low_value',
            audio_gate_status = 'media_missing',
            updated_at = ?
        WHERE video_key = ?
        """,
        (now_iso, video_key),
    )
    return True, freed_bytes


def apply_low_value_prune(
    *,
    data_dir: str | os.PathLike[str] | None = None,
    warehouse_dir: str | os.PathLike[str] | None = None,
    reco_db_path: str | Path | None = None,
    apply: bool = False,
    max_content_score: float = DEFAULT_PRUNE_MAX_CONTENT_SCORE,
    max_engagement_score: float = DEFAULT_PRUNE_MAX_ENGAGEMENT_SCORE,
) -> dict[str, Any]:
    """Prune heavy media for strict Grade-D non-viral videos ONLY when ``apply=True``.

    Preserves SQLite row + manifest + analysis metadata so deduplication still blocks
    re-downloading pruned videos in future crawls.
    """
    plan = plan_low_value_prune(
        data_dir=data_dir,
        warehouse_dir=warehouse_dir,
        reco_db_path=reco_db_path,
        max_content_score=max_content_score,
        max_engagement_score=max_engagement_score,
    )
    if not plan.get("ok") or not apply:
        return {**plan, "applied": False, "pruned_count": 0, "freed_mb": 0.0}

    data_path = runner_data_dir(data_dir)
    root = warehouse_root(warehouse_dir=warehouse_dir, data_dir=data_path)
    now_iso = _iso_utc()
    pruned_count = 0
    freed_bytes = 0

    with connect_db(root) as conn:
        for item in plan["candidates"]:
            pruned, bytes_here = _prune_video_bundle_media(
                conn,
                root,
                video_key=str(item["video_key"]),
                bundle_rel=str(item["bundle_relpath"] or ""),
                now_iso=now_iso,
                retention_tier="pruned_low_value",
                prune_reason="grade_d_low_value",
            )
            if pruned:
                pruned_count += 1
                freed_bytes += bytes_here
        conn.commit()

    return {
        **plan,
        "dry_run": False,
        "applied": True,
        "pruned_count": pruned_count,
        "freed_mb": round(freed_bytes / (1024 * 1024), 2),
    }


def plan_flop_video_prune(
    *,
    data_dir: str | os.PathLike[str] | None = None,
    warehouse_dir: str | os.PathLike[str] | None = None,
    reco_db_path: str | Path | None = None,
    platform_min_likes: dict[str, int] | None = None,
    platform_min_views: dict[str, int] | None = None,
    youtube_shorts_min_views: int | None = None,
    youtube_shorts_min_likes: int | None = None,
    protect_content_score: float = DEFAULT_FLOP_PRUNE_PROTECT_CONTENT_SCORE,
    protect_grades: Iterable[str] = DEFAULT_FLOP_PRUNE_PROTECT_GRADES,
    min_age_hours: float = DEFAULT_FLOP_PRUNE_MIN_AGE_HOURS,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Read-only plan of low-engagement flop media bundles eligible for safe media pruning.

    Default floors (balanced):
      - Douyin & TikTok: ``likes < 10,000``
      - YouTube long-form (>90s): ``views < 20,000`` or ``likes < 500``
      - YouTube Shorts (<=90s or ``/shorts/``): ``views < 50,000`` or ``likes < 2,000``
      - Bilibili: ``views < 20,000`` or ``likes < 1,000``

    ALWAYS protects:
      - Videos liked/saved/completed by the user in Rub-Web (``user_liked``).
      - High-quality videos (``quality_grade`` in ``protect_grades`` or
        ``content_score >= protect_content_score``).
      - Fresh posts younger than ``min_age_hours`` (default 120h / 5 days).
      - Missing metric values (never assumes ``NULL`` is zero).
    """
    data_path = runner_data_dir(data_dir)
    root = warehouse_root(warehouse_dir=warehouse_dir, data_dir=data_path)
    db_path = warehouse_db_path(root)
    if not db_path.is_file():
        return {"ok": False, "error": "warehouse_db_missing", "candidates": []}

    likes_thresholds = {
        str(k).strip().lower(): int(v)
        for k, v in (
            platform_min_likes if platform_min_likes is not None else DEFAULT_FLOP_PRUNE_MIN_LIKES
        ).items()
        if int(v) > 0
    }
    views_thresholds = {
        str(k).strip().lower(): int(v)
        for k, v in (
            platform_min_views if platform_min_views is not None else DEFAULT_FLOP_PRUNE_MIN_VIEWS
        ).items()
        if int(v) > 0
    }
    yt_short_views = (
        max(0, int(youtube_shorts_min_views))
        if youtube_shorts_min_views is not None
        else (DEFAULT_FLOP_PRUNE_YT_SHORTS_MIN_VIEWS if "youtube" in views_thresholds else 0)
    )
    yt_short_likes = (
        max(0, int(youtube_shorts_min_likes))
        if youtube_shorts_min_likes is not None
        else (DEFAULT_FLOP_PRUNE_YT_SHORTS_MIN_LIKES if "youtube" in likes_thresholds else 0)
    )
    protected_grade_set = {str(g).strip().upper() for g in (protect_grades or ()) if str(g).strip()}
    ref_now = (now or datetime.now(UTC)).astimezone(UTC)
    eff_min_age_sec = max(0.0, float(min_age_hours)) * 3600.0
    user_liked, _ = _load_rub_user_feedback(reco_db_path, data_dir=data_path)

    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 30000")
    try:
        rows = [
            dict(r)
            for r in conn.execute(
                """
                SELECT v.video_key, v.platform, v.post_id, v.bundle_relpath, v.account_handle,
                       v.profile_url, v.post_url, v.title, v.duration_sec, v.has_video,
                       v.source_status, v.views, v.likes, v.content_score, v.quality_grade,
                       v.published_at,
                       EXISTS(
                           SELECT 1 FROM assets a
                           WHERE a.video_key = v.video_key
                             AND a.role IN ('video', 'live_video', 'image', 'audio')
                       ) AS has_media_asset
                FROM videos v
                WHERE v.source_status NOT IN (
                    'pruned_low_value', 'missing_source_media', 'media_missing', 'corrupt_media'
                )
                """
            ).fetchall()
        ]
    finally:
        conn.close()

    videos_root = (root / "videos").resolve()
    candidates: list[dict[str, Any]] = []
    by_platform: dict[str, int] = defaultdict(int)
    protected_counts = {
        "user_engaged": 0,
        "high_quality_grade": 0,
        "high_content_score": 0,
        "too_fresh": 0,
    }
    total_reclaimable_bytes = 0

    for r in rows:
        plat = str(r.get("platform") or "").strip().lower()
        min_likes = likes_thresholds.get(plat, 0)
        min_views = views_thresholds.get(plat, 0)
        is_yt_short = plat == "youtube" and is_youtube_short_item(r)
        if is_yt_short:
            if yt_short_views > 0:
                min_views = yt_short_views
            if yt_short_likes > 0:
                min_likes = yt_short_likes
        if min_likes <= 0 and min_views <= 0:
            continue
        if int(r.get("has_video") or 0) != 1 and int(r.get("has_media_asset") or 0) != 1:
            continue

        raw_likes = r.get("likes")
        likes_val = (
            int(raw_likes)
            if isinstance(raw_likes, (int, float))
            and not isinstance(raw_likes, bool)
            and raw_likes >= 0
            else None
        )
        raw_views = r.get("views")
        views_val = (
            int(raw_views)
            if isinstance(raw_views, (int, float))
            and not isinstance(raw_views, bool)
            and raw_views >= 0
            else None
        )

        hit_views = bool(min_views > 0 and views_val is not None and views_val < min_views)
        hit_likes = bool(min_likes > 0 and likes_val is not None and likes_val < min_likes)
        if not (hit_views or hit_likes):
            continue

        vkey = str(r["video_key"])
        if vkey in user_liked:
            protected_counts["user_engaged"] += 1
            continue

        grade = str(r.get("quality_grade") or "").strip().upper()
        if grade and grade in protected_grade_set:
            protected_counts["high_quality_grade"] += 1
            continue

        cs = r.get("content_score")
        if (
            protect_content_score is not None
            and isinstance(cs, (int, float))
            and not isinstance(cs, bool)
            and float(cs) >= float(protect_content_score)
        ):
            protected_counts["high_content_score"] += 1
            continue

        if eff_min_age_sec > 0.0 and r.get("published_at"):
            pub_dt = parse_iso_timestamp(str(r["published_at"]))
            if pub_dt is not None and (ref_now - pub_dt).total_seconds() < eff_min_age_sec:
                protected_counts["too_fresh"] += 1
                continue

        bundle_rel = str(r.get("bundle_relpath") or "").strip()
        if not bundle_rel:
            continue
        try:
            bundle_dir = resolve_relpath(root, bundle_rel).resolve()
        except ValueError:
            continue
        if (
            not bundle_dir.is_dir()
            or bundle_dir == videos_root
            or bundle_dir.parent == videos_root
            or not bundle_dir.is_relative_to(videos_root)
        ):
            continue

        reclaim_bytes = 0
        for sub in PRUNE_MEDIA_SUBDIRS:
            sub_dir = bundle_dir / sub
            if sub_dir.is_dir():
                for fp in sub_dir.rglob("*"):
                    if fp.is_file():
                        try:
                            reclaim_bytes += fp.stat().st_size
                        except OSError:
                            pass
        total_reclaimable_bytes += reclaim_bytes
        by_platform[plat] += 1
        if is_yt_short:
            prune_reason = f"below_youtube_shorts_floor:{min_views}v/{min_likes}l"
        elif hit_views and hit_likes:
            prune_reason = f"below_floor:{min_views}v/{min_likes}l"
        elif hit_views:
            prune_reason = f"below_views_floor:{min_views}"
        else:
            prune_reason = f"below_likes_floor:{min_likes}"

        candidates.append(
            {
                "video_key": vkey,
                "platform": plat,
                "account_handle": r.get("account_handle"),
                "title": (r.get("title") or "")[:100],
                "views": views_val,
                "likes": likes_val,
                "min_views_floor": min_views,
                "min_likes_floor": min_likes,
                "prune_reason": prune_reason,
                "quality_grade": grade or None,
                "content_score": round(float(cs), 1)
                if isinstance(cs, (int, float)) and not isinstance(cs, bool)
                else None,
                "bundle_relpath": bundle_rel,
                "reclaimable_mb": round(reclaim_bytes / (1024 * 1024), 2),
            }
        )

    candidates.sort(
        key=lambda item: (
            item["likes"] if item["likes"] is not None else 10**9,
            item["views"] if item["views"] is not None else 10**9,
            -item["reclaimable_mb"],
            item["video_key"],
        )
    )
    return {
        "ok": True,
        "dry_run": True,
        "thresholds": {
            "min_likes": likes_thresholds,
            "min_views": views_thresholds,
            "youtube_shorts_min_views": yt_short_views,
            "youtube_shorts_min_likes": yt_short_likes,
        },
        "protect_content_score": float(protect_content_score),
        "protect_grades": sorted(protected_grade_set),
        "candidate_count": len(candidates),
        "by_platform": dict(by_platform),
        "reclaimable_mb": round(total_reclaimable_bytes / (1024 * 1024), 2),
        "protected_counts": protected_counts,
        "candidates": candidates,
    }


def apply_flop_video_prune(
    *,
    data_dir: str | os.PathLike[str] | None = None,
    warehouse_dir: str | os.PathLike[str] | None = None,
    reco_db_path: str | Path | None = None,
    apply: bool = False,
    platform_min_likes: dict[str, int] | None = None,
    platform_min_views: dict[str, int] | None = None,
    youtube_shorts_min_views: int | None = None,
    youtube_shorts_min_likes: int | None = None,
    protect_content_score: float = DEFAULT_FLOP_PRUNE_PROTECT_CONTENT_SCORE,
    protect_grades: Iterable[str] = DEFAULT_FLOP_PRUNE_PROTECT_GRADES,
    min_age_hours: float = DEFAULT_FLOP_PRUNE_MIN_AGE_HOURS,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Prune heavy media for low-engagement flop videos ONLY when ``apply=True``.

    Preserves manifest + SQLite row (``source_status='pruned_low_value'``) so future
    crawls never re-download pruned flops and Rub-Web immediately hides them.
    """
    plan = plan_flop_video_prune(
        data_dir=data_dir,
        warehouse_dir=warehouse_dir,
        reco_db_path=reco_db_path,
        platform_min_likes=platform_min_likes,
        platform_min_views=platform_min_views,
        youtube_shorts_min_views=youtube_shorts_min_views,
        youtube_shorts_min_likes=youtube_shorts_min_likes,
        protect_content_score=protect_content_score,
        protect_grades=protect_grades,
        min_age_hours=min_age_hours,
        now=now,
    )
    if not plan.get("ok") or not apply:
        return {**plan, "applied": False, "pruned_count": 0, "freed_mb": 0.0}

    data_path = runner_data_dir(data_dir)
    root = warehouse_root(warehouse_dir=warehouse_dir, data_dir=data_path)
    now_iso = _iso_utc()
    pruned_count = 0
    freed_bytes = 0

    with connect_db(root) as conn:
        for item in plan["candidates"]:
            pruned, bytes_here = _prune_video_bundle_media(
                conn,
                root,
                video_key=str(item["video_key"]),
                bundle_rel=str(item["bundle_relpath"] or ""),
                now_iso=now_iso,
                retention_tier="pruned_flop",
                prune_reason=str(
                    item.get("prune_reason") or f"below_likes_floor:{item['min_likes_floor']}"
                ),
            )
            if pruned:
                pruned_count += 1
                freed_bytes += bytes_here
        conn.commit()

    return {
        **plan,
        "dry_run": False,
        "applied": True,
        "pruned_count": pruned_count,
        "freed_mb": round(freed_bytes / (1024 * 1024), 2),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Tier-3 Pre-Download Model Calibration & Safe Low-Value/Flop Prune"
    )
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("calibrate", help="Fit _state/predownload_model.json on warehouse.sqlite3")
    p_prune = sub.add_parser("prune", help="Plan (or explicitly apply) Grade-D media cleanup")
    p_prune.add_argument(
        "--apply",
        action="store_true",
        help="Explicitly delete media/frames of strict Grade-D non-viral videos (default: dry-run)",
    )
    p_flops = sub.add_parser(
        "prune-flops",
        help="Plan (or explicitly apply) Douyin/TikTok/YouTube/Bilibili flop media cleanup",
    )
    p_flops.add_argument(
        "--apply",
        action="store_true",
        help="Explicitly delete media/frames of flop videos (default: dry-run)",
    )
    p_flops.add_argument(
        "--douyin-min-likes",
        type=int,
        default=DEFAULT_FLOP_PRUNE_MIN_LIKES["douyin"],
    )
    p_flops.add_argument(
        "--tiktok-min-likes",
        type=int,
        default=DEFAULT_FLOP_PRUNE_MIN_LIKES["tiktok"],
    )
    p_flops.add_argument(
        "--youtube-min-views",
        type=int,
        default=DEFAULT_FLOP_PRUNE_MIN_VIEWS["youtube"],
    )
    p_flops.add_argument(
        "--youtube-min-likes",
        type=int,
        default=DEFAULT_FLOP_PRUNE_MIN_LIKES["youtube"],
    )
    p_flops.add_argument(
        "--youtube-shorts-min-views",
        type=int,
        default=DEFAULT_FLOP_PRUNE_YT_SHORTS_MIN_VIEWS,
    )
    p_flops.add_argument(
        "--youtube-shorts-min-likes",
        type=int,
        default=DEFAULT_FLOP_PRUNE_YT_SHORTS_MIN_LIKES,
    )
    p_flops.add_argument(
        "--bilibili-min-views",
        type=int,
        default=DEFAULT_FLOP_PRUNE_MIN_VIEWS["bilibili"],
    )
    p_flops.add_argument(
        "--bilibili-min-likes",
        type=int,
        default=DEFAULT_FLOP_PRUNE_MIN_LIKES["bilibili"],
    )
    p_flops.add_argument(
        "--protect-content-score",
        type=float,
        default=DEFAULT_FLOP_PRUNE_PROTECT_CONTENT_SCORE,
    )
    args = parser.parse_args(argv)
    if args.cmd == "calibrate":
        res = fit_predownload_model(write_state=True)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res.get("ok") else 1
    if args.cmd == "prune-flops":
        res = apply_flop_video_prune(
            apply=bool(args.apply),
            platform_min_likes={
                "douyin": max(0, int(args.douyin_min_likes)),
                "tiktok": max(0, int(args.tiktok_min_likes)),
                "youtube": max(0, int(args.youtube_min_likes)),
                "bilibili": max(0, int(args.bilibili_min_likes)),
            },
            platform_min_views={
                "youtube": max(0, int(args.youtube_min_views)),
                "bilibili": max(0, int(args.bilibili_min_views)),
            },
            youtube_shorts_min_views=max(0, int(args.youtube_shorts_min_views)),
            youtube_shorts_min_likes=max(0, int(args.youtube_shorts_min_likes)),
            protect_content_score=float(args.protect_content_score),
        )
        summary = {k: v for k, v in res.items() if k != "candidates"}
        print(json.dumps(summary, ensure_ascii=False, indent=2))
        return 0 if res.get("ok") else 1
    res = apply_low_value_prune(apply=bool(args.apply))
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
