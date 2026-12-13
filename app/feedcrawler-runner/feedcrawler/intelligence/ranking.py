"""Selection & Ranking Engine (Decision Engine) for Video Intelligence Engine."""

from __future__ import annotations

from statistics import median, pstdev
from typing import Any

from feedcrawler.intelligence.schemas import grade_from_score

RANKING_VERSION = "ranking.v2"
DEFAULT_CONTENT_WEIGHT = 0.85
DEFAULT_ENGAGEMENT_WEIGHT = 0.15
DEFAULT_VALUE_WEIGHT = 0.0
WAREHOUSE_CONTENT_WEIGHT = 0.65
WAREHOUSE_VALUE_WEIGHT = 0.15
WAREHOUSE_ENGAGEMENT_WEIGHT = 0.20
TARGET_CALIBRATED_MEDIAN = 72.0
TARGET_CALIBRATED_STD = 10.0

_CONFIDENCE_SCALE = {
    "high": 1.0,
    "medium": 0.85,
    "low": 0.5,
}


def build_rubric_calibration(
    entries: list[dict[str, Any]],
    *,
    min_cohort_size: int = 10,
    target_median: float = TARGET_CALIBRATED_MEDIAN,
    target_std: float = TARGET_CALIBRATED_STD,
) -> dict[str, dict[str, float]]:
    """Compute per-rubric median and spread to neutralize cross-rubric scoring bias.

    Excludes broken 0-score / zero-coverage rows so rubric calibration reflects real
    score distributions (e.g. aligning perf-ent.v3 and speech-edu.v3 onto a shared scale).
    """
    grouped: dict[str, list[float]] = {}
    for row in entries:
        rub = str(row.get("rubric_version") or "").strip()
        raw_score = row.get("content_score")
        if not rub or raw_score is None or isinstance(raw_score, bool):
            continue
        try:
            val = float(raw_score)
        except (TypeError, ValueError):
            continue
        if val <= 0.0:
            continue
        grouped.setdefault(rub, []).append(val)

    calibration: dict[str, dict[str, float]] = {}
    for rub, vals in grouped.items():
        if len(vals) < min_cohort_size:
            continue
        med = float(median(vals))
        sd = float(pstdev(vals))
        # Guard against degenerate zero/tiny variance cohorts.
        eff_sd = max(4.0, sd)
        calibration[rub] = {
            "median": round(med, 3),
            "std": round(eff_sd, 3),
            "count": float(len(vals)),
            "target_median": float(target_median),
            "target_std": float(target_std),
        }
    return calibration


def calibrate_content_score(
    content_score: float | int | None,
    rubric_version: str | None,
    calibration: dict[str, dict[str, float]] | None,
) -> float | None:
    """Map a raw rubric content_score onto the shared calibrated 0..100 scale."""
    if content_score is None or isinstance(content_score, bool):
        return None
    raw = max(0.0, min(100.0, float(content_score)))
    if raw <= 0.0 or not calibration or not rubric_version:
        return round(raw, 2)
    stats = calibration.get(str(rubric_version).strip())
    if not stats:
        return round(raw, 2)
    med = float(stats["median"])
    sd = max(4.0, float(stats["std"]))
    t_med = float(stats.get("target_median", TARGET_CALIBRATED_MEDIAN))
    t_std = float(stats.get("target_std", TARGET_CALIBRATED_STD))
    z = (raw - med) / sd
    calibrated = t_med + z * t_std
    return round(max(0.0, min(100.0, calibrated)), 2)


def compute_selection_score(
    content_score: float | int | None,
    engagement_score: float | int | None,
    engagement_confidence: str | None = None,
    *,
    content_weight: float = DEFAULT_CONTENT_WEIGHT,
    engagement_weight: float = DEFAULT_ENGAGEMENT_WEIGHT,
    calibrated_content_score: float | int | None = None,
    value_score: float | int | None = None,
    value_weight: float = DEFAULT_VALUE_WEIGHT,
    is_channel_viral: bool = False,
) -> dict[str, Any]:
    """Combine content_score (optionally rubric-calibrated + value_score) and engagement_score.

    Invariants:
    - quality_grade always remains anchored to raw content_score.
    - Missing or zero-confidence engagement yields score_basis='content_only' (no engagement term).
    - Low/medium engagement confidence gently attenuates engagement weight.
    - Legacy calls (without calibrated_content_score / value_score) preserve exact v1 math.
    """
    if content_score is None:
        return {
            "ranking_version": RANKING_VERSION,
            "selection_score": None,
            "score_basis": "unscored",
            "effective_content_weight": 0.0,
            "effective_value_weight": 0.0,
            "effective_engagement_weight": 0.0,
            "content_grade": None,
            "calibrated_content_score": None,
            "value_score": None,
        }

    c_raw = max(0.0, min(100.0, float(content_score)))
    c_grade = grade_from_score(c_raw)
    c_eff = (
        max(0.0, min(100.0, float(calibrated_content_score)))
        if calibrated_content_score is not None and not isinstance(calibrated_content_score, bool)
        else c_raw
    )
    v_eff = (
        max(0.0, min(100.0, float(value_score)))
        if value_score is not None and not isinstance(value_score, bool)
        else None
    )
    vw_req = max(0.0, float(value_weight)) if v_eff is not None else 0.0
    conf = str(engagement_confidence or "").strip().lower()

    if engagement_score is None or conf in {"", "none"}:
        if vw_req > 0.0 and v_eff is not None:
            eff_vw = min(0.5, round(vw_req, 4))
            eff_cw = round(1.0 - eff_vw, 4)
            blended_only = max(0.0, min(100.0, round(eff_cw * c_eff + eff_vw * v_eff, 2)))
        else:
            eff_vw = 0.0
            eff_cw = 1.0
            blended_only = round(c_eff, 2)
        return {
            "ranking_version": RANKING_VERSION,
            "selection_score": blended_only,
            "score_basis": "content_only",
            "effective_content_weight": eff_cw,
            "effective_value_weight": eff_vw,
            "effective_engagement_weight": 0.0,
            "content_grade": c_grade,
            "calibrated_content_score": round(c_eff, 2),
            "value_score": round(v_eff, 2) if v_eff is not None else None,
        }

    e_val = max(0.0, min(100.0, float(engagement_score)))
    cw = max(0.0, float(content_weight))
    ew = max(0.0, float(engagement_weight))
    viral_boost_applied = False
    if is_channel_viral and e_val >= 70.0:
        ew = max(ew, 0.40)
        cw = max(0.0, 1.0 - ew - vw_req)
        viral_boost_applied = True
    total_w = cw + ew + vw_req
    if total_w <= 0:
        cw, ew, vw_norm = DEFAULT_CONTENT_WEIGHT, DEFAULT_ENGAGEMENT_WEIGHT, 0.0
    else:
        cw, ew, vw_norm = cw / total_w, ew / total_w, vw_req / total_w

    scale = _CONFIDENCE_SCALE.get(conf, 0.5)
    eff_ew = round(ew * scale, 4)
    remaining = max(0.0, 1.0 - eff_ew)
    if vw_norm > 0.0 and v_eff is not None:
        base_non_eng = cw + vw_norm
        eff_vw = round(remaining * (vw_norm / base_non_eng), 4) if base_non_eng > 0 else 0.0
        eff_cw = round(max(0.0, remaining - eff_vw), 4)
        blended = eff_cw * c_eff + eff_vw * v_eff + eff_ew * e_val
    else:
        eff_vw = 0.0
        eff_cw = round(remaining, 4)
        blended = eff_cw * c_eff + eff_ew * e_val

    return {
        "ranking_version": RANKING_VERSION,
        "selection_score": max(0.0, min(100.0, round(blended, 2))),
        "score_basis": "content_plus_engagement",
        "effective_content_weight": eff_cw,
        "effective_value_weight": eff_vw,
        "effective_engagement_weight": eff_ew,
        "content_grade": c_grade,
        "calibrated_content_score": round(c_eff, 2),
        "value_score": round(v_eff, 2) if v_eff is not None else None,
        "viral_boost_applied": viral_boost_applied,
    }
