"""Video Intelligence Engine package for FeedControl local Video Warehouse."""

from __future__ import annotations

from feedcrawler.intelligence.engagement import (
    ENGAGEMENT_VERSION,
    backfill_tiktok_published_at,
    build_cohort_priors,
    compute_video_age,
    decode_tiktok_snowflake_published_at,
    evaluate_video_engagement,
    score_warehouse_engagement,
)
from feedcrawler.intelligence.evidence import (
    EVIDENCE_VERSION_ADAPTIVE_OCR,
    collect_adaptive_evidence,
    deduplicate_ocr_frames,
    detect_scene_timestamps,
    plan_timeline_timestamps,
    run_apple_vision_ocr,
)
from feedcrawler.intelligence.ranking import (
    DEFAULT_CONTENT_WEIGHT,
    DEFAULT_ENGAGEMENT_WEIGHT,
    RANKING_VERSION,
    compute_selection_score,
)
from feedcrawler.intelligence.schemas import (
    ASSESSMENT_VERSION_V3,
    EVIDENCE_VERSION_BASIC,
    RUBRICS_BY_VERSION,
    VALID_AUDIO_TYPES,
    VALID_CONFIDENCE,
    VALID_CONTENT_FORMATS,
    VALID_SCORE_BASES,
    DimensionSpec,
    RubricSpec,
    derive_legacy_music_subtype,
    grade_from_score,
    score_dimensions_with_na,
    select_rubric,
)

__all__ = [
    "ASSESSMENT_VERSION_V3",
    "DEFAULT_CONTENT_WEIGHT",
    "DEFAULT_ENGAGEMENT_WEIGHT",
    "ENGAGEMENT_VERSION",
    "EVIDENCE_VERSION_ADAPTIVE_OCR",
    "EVIDENCE_VERSION_BASIC",
    "RANKING_VERSION",
    "RUBRICS_BY_VERSION",
    "VALID_AUDIO_TYPES",
    "VALID_CONFIDENCE",
    "VALID_CONTENT_FORMATS",
    "VALID_SCORE_BASES",
    "DimensionSpec",
    "RubricSpec",
    "backfill_tiktok_published_at",
    "build_cohort_priors",
    "collect_adaptive_evidence",
    "compute_selection_score",
    "compute_video_age",
    "decode_tiktok_snowflake_published_at",
    "deduplicate_ocr_frames",
    "derive_legacy_music_subtype",
    "detect_scene_timestamps",
    "evaluate_video_engagement",
    "grade_from_score",
    "plan_timeline_timestamps",
    "run_apple_vision_ocr",
    "score_dimensions_with_na",
    "score_warehouse_engagement",
    "select_rubric",
]
