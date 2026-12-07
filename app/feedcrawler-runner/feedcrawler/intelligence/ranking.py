"""Selection & Ranking Engine (Decision Engine) for Video Intelligence Engine."""

from __future__ import annotations

from typing import Any

from feedcrawler.intelligence.schemas import grade_from_score

RANKING_VERSION = "ranking.v1"
DEFAULT_CONTENT_WEIGHT = 0.85
DEFAULT_ENGAGEMENT_WEIGHT = 0.15

_CONFIDENCE_SCALE = {
    "high": 1.0,
    "medium": 0.85,
    "low": 0.5,
}


def compute_selection_score(
    content_score: float | int | None,
    engagement_score: float | int | None,
    engagement_confidence: str | None = None,
    *,
    content_weight: float = DEFAULT_CONTENT_WEIGHT,
    engagement_weight: float = DEFAULT_ENGAGEMENT_WEIGHT,
) -> dict[str, Any]:
    """Combine content_score and engagement_score conservatively without penalizing missing metrics.

    Invariants:
    - quality_grade always remains anchored to content_score.
    - Missing or zero-confidence engagement yields score_basis='content_only' (100% content).
    - Low/medium engagement confidence gently attenuates engagement weight.
    """
    if content_score is None:
        return {
            "ranking_version": RANKING_VERSION,
            "selection_score": None,
            "score_basis": "unscored",
            "effective_content_weight": 0.0,
            "effective_engagement_weight": 0.0,
            "content_grade": None,
        }

    c_val = max(0.0, min(100.0, float(content_score)))
    c_grade = grade_from_score(c_val)
    conf = str(engagement_confidence or "").strip().lower()

    if engagement_score is None or conf in {"", "none"}:
        return {
            "ranking_version": RANKING_VERSION,
            "selection_score": round(c_val, 2),
            "score_basis": "content_only",
            "effective_content_weight": 1.0,
            "effective_engagement_weight": 0.0,
            "content_grade": c_grade,
        }

    e_val = max(0.0, min(100.0, float(engagement_score)))
    cw = max(0.0, float(content_weight))
    ew = max(0.0, float(engagement_weight))
    total_w = cw + ew
    if total_w <= 0:
        cw, ew = DEFAULT_CONTENT_WEIGHT, DEFAULT_ENGAGEMENT_WEIGHT
    else:
        cw, ew = cw / total_w, ew / total_w

    scale = _CONFIDENCE_SCALE.get(conf, 0.5)
    eff_ew = round(ew * scale, 4)
    eff_cw = round(1.0 - eff_ew, 4)
    blended = max(0.0, min(100.0, round(eff_cw * c_val + eff_ew * e_val, 2)))

    return {
        "ranking_version": RANKING_VERSION,
        "selection_score": blended,
        "score_basis": "content_plus_engagement",
        "effective_content_weight": eff_cw,
        "effective_engagement_weight": eff_ew,
        "content_grade": c_grade,
    }
