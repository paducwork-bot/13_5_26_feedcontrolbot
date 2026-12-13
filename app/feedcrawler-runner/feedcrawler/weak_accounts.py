"""4-axis weak-channel audit, Telegram review sync, and archived-channel video purge.

Evaluates monitored channels across four concrete quality/drift axes without penalizing
normal viral-vs-flop variance (``1hit_spike``, ``high_variance``, or P2 consistency):
  1. Poor content quality (low calibrated ``content_score`` & near-zero A/B grade rate)
  2. Off-tone / scattered topics (low dominant macro-topic share, guarded on strong content)
  3. Erratic or weak editing / format style (low dominant format share, high quality swing,
     or low ``auto_v3`` editing/production/visual scores)
  4. Excessive flops (high share of recent mature posts below platform flop floor)
Plus hard integrity red flags (suspected paid boost, hard-sell on non-strong channels, or
combined zombie followers + dead comments).
"""

from __future__ import annotations

import json
import logging
import os
import sqlite3
from collections.abc import Callable
from pathlib import Path
from statistics import mean, median
from typing import Any

from feedcrawler.config import runner_data_dir
from feedcrawler.intelligence.account_scoring import (
    _load_catalog_job_profiles,
    _safe_int,
    evaluate_warehouse_channels,
    split_organic_baseline,
)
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
) -> dict[str, Any] | None:
    """Audit one channel on the 4 quality/coherence/edit/flop axes (ignoring P2 variance)."""
    if not isinstance(channel, dict):
        return None
    confidence = str(channel.get("confidence") or "").strip().lower()
    if confidence == "provisional" or not confidence:
        return None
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

    # Strong-content guards prevent flagging diverse high-value channels (e.g. TED, top explainers).
    good_content = bool(mean_cs is not None and mean_cs >= 70.0 and (ab_rate or 0.0) >= 0.50)
    very_strong_content = bool(mean_cs is not None and mean_cs >= 76.0 and (ab_rate or 0.0) >= 0.75)

    # Axis 1: Poor content quality (requires >=3 scored videos; never uses proxy P5 alone).
    poor_content_quality = bool(
        n_classified >= 3
        and mean_cs is not None
        and (
            (mean_cs < 58.0 and (ab_rate is None or ab_rate <= 0.25))
            or (p5_val < 44.0 and mean_cs < 60.0 and (ab_rate is None or ab_rate <= 0.20))
            or (ab_rate == 0.0 and n_classified >= 4 and mean_cs < 60.0)
        )
    )

    # Axis 2 & 3 raw signals: off-tone topics, erratic edit format, weak edit/production quality.
    off_topic_raw = bool(n_classified >= 4 and dom_macro is not None and dom_macro < 0.45)
    erratic_edit_raw = bool(
        n_classified >= 4
        and (
            (dom_format is not None and dom_format < 0.48)
            or (cs_std is not None and cs_std >= 11.0)
        )
    )
    weak_edit_raw = bool(eff_edit is not None and eff_edit < 54.0)

    # Axis 4: Excessive flops (explicitly ignores 1hit_spike / high_variance!).
    excessive_flops = False
    if flop_ratio is not None:
        if flop_ratio >= 0.70:
            if not very_strong_content or (
                flop_ratio >= 0.85 and snap_med_likes is not None and snap_med_likes < 300
            ):
                excessive_flops = True
        elif (
            flop_ratio >= 0.55
            and not very_strong_content
            and (
                poor_content_quality
                or weak_edit_raw
                or erratic_edit_raw
                or (
                    "zombie_follower" in raw_flags
                    and (snap_med_likes is None or snap_med_likes < 1_000)
                )
                or "dead_comments" in raw_flags
            )
        ):
            excessive_flops = True

    reasons: list[str] = []
    if poor_content_quality:
        reasons.append("poor_content_quality")
    if (
        off_topic_raw
        and not good_content
        and (
            erratic_edit_raw
            or weak_edit_raw
            or poor_content_quality
            or excessive_flops
            or (mean_cs is not None and mean_cs < 64.0 and (ab_rate is None or ab_rate <= 0.25))
        )
    ):
        reasons.append("off_tone_topics")
    if (
        erratic_edit_raw
        and not good_content
        and (
            off_topic_raw
            or weak_edit_raw
            or poor_content_quality
            or excessive_flops
            or (mean_cs is not None and mean_cs < 64.0)
        )
    ):
        reasons.append("erratic_edit_style")
    if weak_edit_raw and (
        poor_content_quality
        or erratic_edit_raw
        or excessive_flops
        or (mean_cs is not None and mean_cs < 62.0)
    ):
        reasons.append("weak_edit_production")
    if excessive_flops:
        reasons.append("excessive_flops")

    # Hard integrity red flags (never 1hit_spike / high_variance / P2).
    if "suspected_paid_boost" in raw_flags:
        reasons.append("suspected_paid_boost")
    if "hard_sell" in raw_flags and (mean_cs is None or mean_cs < 68.0):
        reasons.append("hard_sell")
    if "zombie_follower" in raw_flags and "dead_comments" in raw_flags:
        reasons.append("zombie_and_dead_comments")

    if not reasons:
        return None

    quality_part = mean_cs if mean_cs is not None else 60.0
    edit_part = eff_edit if eff_edit is not None else quality_part
    flop_part = (1.0 - flop_ratio) * 100.0 if flop_ratio is not None else 65.0
    audit_score = round(
        max(
            0.0,
            min(
                100.0,
                0.35 * quality_part
                + 0.20 * edit_part
                + 0.20 * p4_coh
                + 0.25 * flop_part
                - len(reasons) * 4.0,
            ),
        ),
        1,
    )

    return {
        "audit_score": audit_score,
        "reasons": reasons,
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
    }


def is_weak_account_candidate(channel: dict[str, Any]) -> bool:
    """Return True when a channel fails the 4-axis content/topic/edit/flop audit."""
    return audit_weak_channel(channel) is not None


def format_weak_reason_summary(audit_score: float, reasons: list[str]) -> str:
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
) -> list[dict[str, Any]]:
    """Filter and serialize weak channels using the 4-axis content/topic/edit/flop audit."""
    channels = evaluation.get("channels")
    if not isinstance(channels, list):
        return []

    by_url: dict[str, dict[str, Any]] = {}
    by_hk: dict[tuple[str, str], dict[str, Any]] = {}
    if job_profiles is not None:
        by_url, by_hk = job_profiles
    elif data_dir is not None:
        by_url, by_hk = _load_catalog_job_profiles(runner_data_dir(data_dir))

    chan_edits = edit_scores_by_cid
    if chan_edits is None and (warehouse_dir is not None or data_dir is not None):
        root = warehouse_root(warehouse_dir=warehouse_dir, data_dir=data_dir)
        chan_edits = _load_channel_edit_scores(root, by_url, by_hk)
    chan_edits = chan_edits or {}

    selected: list[tuple[float, int, str, dict[str, Any]]] = []
    scoring_version = str(evaluation.get("scoring_version") or "account_quality.v2")

    for ch in channels:
        if not isinstance(ch, dict):
            continue
        platform = str(ch.get("platform") or "").strip().lower()
        profile_url = str(ch.get("profile_url") or "").strip()
        handle = str(ch.get("handle") or "").strip().lstrip("@")
        display_name = str(ch.get("display_name") or handle or "").strip()
        cid = str(ch.get("cid") or "")

        edits = chan_edits.get(cid) or []
        mean_edit = round(mean(edits), 1) if len(edits) >= 3 else None

        flop_stats: dict[str, Any] | None = None
        if by_url or by_hk:
            purl = normalize_account_url(profile_url)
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

        audit = audit_weak_channel(ch, mean_edit_score=mean_edit, flop_stats=flop_stats)
        if audit is None:
            continue

        pillars = ch.get("pillars") if isinstance(ch.get("pillars"), dict) else {}
        metrics = ch.get("metrics") if isinstance(ch.get("metrics"), dict) else {}
        reasons = list(audit["reasons"])
        audit_score = float(audit["audit_score"])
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
            "reason_summary": format_weak_reason_summary(audit_score, reasons),
            "evidence": {
                "audit_version": "weak_audit.v2",
                "scoring_version": scoring_version,
                "raw_aqs_score": ch.get("account_quality_score"),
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
            },
        }
        selected.append((audit_score, -len(reasons), profile_url or handle, payload))

    selected.sort(key=lambda item: (item[0], item[1], item[2]))
    return [item[3] for item in selected]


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
