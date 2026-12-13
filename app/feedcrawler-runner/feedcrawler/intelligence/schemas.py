"""Schemas, controlled enums, and anchored rubrics for Video Intelligence Engine (auto_v3)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

ASSESSMENT_VERSION_V3 = "auto_v3"
EVIDENCE_VERSION_BASIC = "keyframes-basic.v1"

VALID_AUDIO_TYPES: tuple[str, ...] = (
    "speech",
    "speech_with_music",
    "music_only",
    "ambient_only",
    "silent",
)

VALID_CONTENT_FORMATS: tuple[str, ...] = (
    "talking_head",
    "tutorial",
    "text_overlay",
    "performance",
    "visual_montage",
    "slideshow",
    "cinematic",
    "infographic",
    "other",
)

VALID_CONFIDENCE: tuple[str, ...] = ("high", "medium", "low")
VALID_SCORE_BASES: tuple[str, ...] = ("content_only", "content_plus_engagement")


@dataclass(frozen=True)
class AnchorBand:
    min_score: int
    max_score: int
    label: str

    def format_short(self) -> str:
        return f"{self.min_score}-{self.max_score}: {self.label}"


@dataclass(frozen=True)
class DimensionSpec:
    key: str
    title: str
    max_score: int
    anchors: tuple[AnchorBand, ...]

    def format_prompt_line(self) -> str:
        anchor_text = "; ".join(band.format_short() for band in self.anchors)
        return f"  - {self.key} (0..{self.max_score}): {anchor_text}"


@dataclass(frozen=True)
class RubricSpec:
    version: str
    name: str
    applies_to: str
    dimensions: tuple[DimensionSpec, ...]

    @property
    def max_total(self) -> int:
        return sum(d.max_score for d in self.dimensions)

    @property
    def maxima_map(self) -> dict[str, int]:
        return {d.key: d.max_score for d in self.dimensions}

    def format_prompt_block(self) -> str:
        lines = [f"[{self.version}] {self.name} (applies to: {self.applies_to})"]
        lines.extend(d.format_prompt_line() for d in self.dimensions)
        return "\n".join(lines)


def _anchors_25(b1: str, b2: str, b3: str, b4: str, b5: str) -> tuple[AnchorBand, ...]:
    return (
        AnchorBand(0, 6, b1),
        AnchorBand(7, 12, b2),
        AnchorBand(13, 18, b3),
        AnchorBand(19, 22, b4),
        AnchorBand(23, 25, b5),
    )


def _anchors_20(b1: str, b2: str, b3: str, b4: str, b5: str) -> tuple[AnchorBand, ...]:
    return (
        AnchorBand(0, 5, b1),
        AnchorBand(6, 10, b2),
        AnchorBand(11, 15, b3),
        AnchorBand(16, 18, b4),
        AnchorBand(19, 20, b5),
    )


def _anchors_15(b1: str, b2: str, b3: str, b4: str, b5: str) -> tuple[AnchorBand, ...]:
    return (
        AnchorBand(0, 3, b1),
        AnchorBand(4, 7, b2),
        AnchorBand(8, 11, b3),
        AnchorBand(12, 13, b4),
        AnchorBand(14, 15, b5),
    )


RUBRIC_SPEECH_EDU = RubricSpec(
    version="speech-edu.v3",
    name="Speech / Educational",
    applies_to="talking_head, tutorial, or speech/speech_with_music videos",
    dimensions=(
        DimensionSpec(
            key="content_clarity",
            title="Content clarity",
            max_score=20,
            anchors=_anchors_20(
                "Confusing, incoherent, or off-topic",
                "Understandable main idea but rambling or vague",
                "Clear main point with decent explanation",
                "Very clear, concise, easy to follow throughout",
                "Crystal clear, sharp phrasing, zero fluff",
            ),
        ),
        DimensionSpec(
            key="information_value",
            title="Information value",
            max_score=20,
            anchors=_anchors_20(
                "No meaningful information or pure filler",
                "Generic or widely known info with little depth",
                "Useful knowledge, tip, or insight",
                "High value, specific, directly actionable",
                "Exceptional, deep, highly practical and worth saving",
            ),
        ),
        DimensionSpec(
            key="structure_storytelling",
            title="Structure & storytelling",
            max_score=15,
            anchors=_anchors_15(
                "No clear hook, flow, or ending",
                "Loose flow with weak opening or abrupt stop",
                "Logical progression from intro to takeaway",
                "Strong hook, well-paced development, clean close",
                "Compelling narrative arc that retains attention end-to-end",
            ),
        ),
        DimensionSpec(
            key="audio_quality",
            title="Audio & speech delivery quality",
            max_score=15,
            anchors=_anchors_15(
                "Broken/garbled transcript, unintelligible speech, or severe audio issues",
                "Rough transcript or rushed, rambling, or muffled spoken delivery",
                "Clear readable transcript and steady understandable delivery",
                "Clean well-paced spoken delivery, crisp phrasing, high transcript fidelity",
                "Effortlessly clear, expressive, well-paced delivery with spotless transcript",
            ),
        ),
        DimensionSpec(
            key="visual_presentation",
            title="Visual presentation",
            max_score=15,
            anchors=_anchors_15(
                "Blurry, cluttered, or distracting visuals",
                "Basic framing with minimal visual support",
                "Clean framing and adequate visual context",
                "Polished visuals, helpful overlays or framing",
                "Standout visual clarity that elevates understanding",
            ),
        ),
        DimensionSpec(
            key="production",
            title="Production",
            max_score=15,
            anchors=_anchors_15(
                "Very rough capture, poor lighting/resolution",
                "Minimal editing, passable quality",
                "Solid lighting, clean cuts, consistent quality",
                "Tight editing, sharp video, cohesive polish",
                "Professional production value and seamless pacing",
            ),
        ),
    ),
)

RUBRIC_TEXT_INFO = RubricSpec(
    version="text-info.v3",
    name="Text Overlay / Infographic",
    applies_to="text_overlay, infographic",
    dimensions=(
        DimensionSpec(
            key="text_readability",
            title="Text readability",
            max_score=25,
            anchors=_anchors_25(
                "Unreadable, tiny, obscured, or broken text",
                "Readable with effort; cramped or low contrast",
                "Generally legible with acceptable layout",
                "Crisp typography, strong contrast, easy scan",
                "Effortlessly scannable, clean hierarchy, zero clutter",
            ),
        ),
        DimensionSpec(
            key="information_value",
            title="Information value",
            max_score=25,
            anchors=_anchors_25(
                "Empty text, clickbait, or no real takeaway",
                "Generic quote/fact with low originality",
                "Useful tip, vocab, or relatable point",
                "Specific, well-curated, high save-worthiness",
                "Dense, original, immediately actionable reference value",
            ),
        ),
        DimensionSpec(
            key="hook_pacing",
            title="Hook & pacing",
            max_score=20,
            anchors=_anchors_20(
                "No hook, stagnant or confusing pacing",
                "Weak opener or uneven text progression",
                "Clear opener and steady idea progression",
                "Strong opening hook and crisp slide/card rhythm",
                "Immediately gripping hook with tight payoff",
            ),
        ),
        DimensionSpec(
            key="visual_presentation",
            title="Visual presentation",
            max_score=15,
            anchors=_anchors_15(
                "Cluttered, blurry, or clashing background",
                "Plain visuals with weak visual-text harmony",
                "Clean background supporting on-screen text",
                "Cohesive colors, strong layout and visual polish",
                "Distinctive visual design enhancing message retention",
            ),
        ),
        DimensionSpec(
            key="production",
            title="Production",
            max_score=15,
            anchors=_anchors_15(
                "Low-res, sloppy crops, or watermark mess",
                "Basic template with rough transitions",
                "Clean resolution and tidy editing",
                "Sharp rendering, smooth timing and polish",
                "High-craft motion/graphic polish throughout",
            ),
        ),
    ),
)

RUBRIC_PERF_ENT = RubricSpec(
    version="perf-ent.v3",
    name="Performance / Entertainment",
    applies_to="performance, visual_montage, cinematic",
    dimensions=(
        DimensionSpec(
            key="visual_appeal",
            title="Visual appeal",
            max_score=25,
            anchors=_anchors_25(
                "Unappealing, poorly lit, or messy framing",
                "Ordinary visuals with little aesthetic care",
                "Pleasant framing, decent lighting and colors",
                "Eye-catching aesthetics, strong framing/mood",
                "Striking visual beauty or standout aesthetic craft",
            ),
        ),
        DimensionSpec(
            key="hook_engagement_potential",
            title="Hook & engagement potential",
            max_score=20,
            anchors=_anchors_20(
                "Forgettable opening, easy immediate scroll-past",
                "Mild interest, slow or predictable opener",
                "Engaging visual premise that holds attention",
                "Strong scroll-stopping hook and high share appeal",
                "Magnetically captivating opening and momentum",
            ),
        ),
        DimensionSpec(
            key="energy_expression",
            title="Energy & expression",
            max_score=20,
            anchors=_anchors_20(
                "Flat, stiff, or lifeless presence/atmosphere",
                "Low energy or repetitive uninspired delivery",
                "Clear mood, rhythm, or solid performance presence",
                "Expressive, charismatic, or evocative atmosphere",
                "Electric presence, skill, or emotional resonance",
            ),
        ),
        DimensionSpec(
            key="editing_production",
            title="Editing & production",
            max_score=20,
            anchors=_anchors_20(
                "Shaky, blurry, or unedited raw clip",
                "Basic capture with rough cuts/lighting",
                "Clean footage, steady camera, decent cuts",
                "Crisp quality, intentional transitions and color",
                "Cinema/pro-grade camera work, pacing, and polish",
            ),
        ),
        DimensionSpec(
            key="replay_value",
            title="Replay value",
            max_score=15,
            anchors=_anchors_15(
                "No reason to rewatch or save",
                "One-time casual watch only",
                "Enjoyable enough to revisit or inspire mood",
                "High rewatch/save value as style or entertainment",
                "Timeless/iconic clip worth saving and sharing",
            ),
        ),
    ),
)

RUBRIC_SLIDE_SILENT = RubricSpec(
    version="silent-slide.v3",
    name="Slideshow / Silent / Ambient",
    applies_to="slideshow, silent, ambient_only",
    dimensions=(
        DimensionSpec(
            key="visual_quality",
            title="Visual quality",
            max_score=25,
            anchors=_anchors_25(
                "Low-res, blurry, heavily artifacted imagery",
                "Acceptable resolution but dull or inconsistent",
                "Clear, sharp images/frames with decent light",
                "High-clarity visuals with pleasing color/detail",
                "Crisp, gallery-grade visual fidelity throughout",
            ),
        ),
        DimensionSpec(
            key="info_or_emotional_value",
            title="Information or emotional value",
            max_score=25,
            anchors=_anchors_25(
                "No meaningful takeaway, mood, or story",
                "Slight interest or generic mood/caption",
                "Clear informational point or pleasant mood",
                "Meaningful insight, story, or strong emotion",
                "Memorable, deeply useful or evocative content",
            ),
        ),
        DimensionSpec(
            key="composition",
            title="Composition",
            max_score=20,
            anchors=_anchors_20(
                "Cluttered, awkward crops, or chaotic layout",
                "Basic framing with distracting elements",
                "Balanced subject placement and clean layout",
                "Intentional, cohesive framing across slides/shots",
                "Exceptional visual storytelling and composition",
            ),
        ),
        DimensionSpec(
            key="presentation",
            title="Presentation",
            max_score=15,
            anchors=_anchors_15(
                "Inconsistent style or hard-to-follow sequence",
                "Passable sequence with rough text/ordering",
                "Coherent ordering and clean visual formatting",
                "Polished sequence, consistent typography/tone",
                "Seamless, refined presentation end-to-end",
            ),
        ),
        DimensionSpec(
            key="overall_experience",
            title="Overall experience",
            max_score=15,
            anchors=_anchors_15(
                "Disjointed or unsatisfying viewing experience",
                "Average casual post, quickly forgotten",
                "Cohesive, pleasant post worth finishing",
                "Engaging, well-crafted post worth saving",
                "Outstanding cohesive craft that leaves lasting impact",
            ),
        ),
    ),
)

ALL_RUBRICS: tuple[RubricSpec, ...] = (
    RUBRIC_SPEECH_EDU,
    RUBRIC_TEXT_INFO,
    RUBRIC_PERF_ENT,
    RUBRIC_SLIDE_SILENT,
)

RUBRICS_BY_VERSION: dict[str, RubricSpec] = {r.version: r for r in ALL_RUBRICS}


def grade_from_score(score: int | float) -> str:
    val = int(round(float(score)))
    if val >= 85:
        return "A"
    if val >= 70:
        return "B"
    if val >= 55:
        return "C"
    return "D"


ENTERTAINMENT_TOPIC_PREFIXES = frozenset(
    {
        "entertainment",
        "personal-daily-life",
        "personal-vlog",
        "relationship-love",
        "pets",
        "music",
        "dance",
        "comedy",
    }
)


def is_entertainment_topic(topics: list[str] | tuple[str, ...] | None) -> bool:
    for raw in topics or []:
        tid = str(raw or "").strip().lower()
        if not tid:
            continue
        if tid in ENTERTAINMENT_TOPIC_PREFIXES or tid.split("-", 1)[0] in {
            "entertainment",
            "music",
            "dance",
            "comedy",
            "pets",
        }:
            return True
    return False


def select_rubric(
    audio_type: str,
    content_format: str,
    topics: list[str] | tuple[str, ...] | None = None,
) -> RubricSpec:
    """Select content assessment rubric from content_format, audio_type, and optional topics."""
    fmt = (content_format or "").strip().lower()
    aud = (audio_type or "").strip().lower()

    if fmt in {"text_overlay", "infographic"}:
        return RUBRIC_TEXT_INFO
    if fmt == "slideshow" or aud in {"silent", "ambient_only"}:
        return RUBRIC_SLIDE_SILENT
    if fmt in {"performance", "visual_montage", "cinematic"}:
        return RUBRIC_PERF_ENT
    if fmt == "tutorial":
        return RUBRIC_SPEECH_EDU
    if aud == "music_only":
        return RUBRIC_PERF_ENT
    # Comedy/entertainment/vlog talking-head clips should be graded on hook/energy/replay
    # (perf-ent.v3) rather than penalized for lacking textbook information_value (speech-edu.v3).
    if is_entertainment_topic(topics):
        return RUBRIC_PERF_ENT
    return RUBRIC_SPEECH_EDU


def resolve_rubric_for_dimensions(
    default_rubric: RubricSpec,
    raw_dimensions: dict[str, Any] | None,
) -> RubricSpec:
    """Fall back to the rubric matching LLM-returned dimension keys when default has 0 overlap.

    Prevents silent 0-score assessments when the LLM graded valid dimensions under a
    sibling rubric (e.g., silent visual_montage graded with silent-slide.v3).
    """
    if not isinstance(raw_dimensions, dict) or not raw_dimensions:
        return default_rubric
    provided_keys = {
        str(k).strip()
        for k, v in raw_dimensions.items()
        if v is not None and not (isinstance(v, str) and not v.strip())
    }
    if not provided_keys:
        return default_rubric
    if provided_keys & set(default_rubric.maxima_map):
        return default_rubric

    best_rubric = default_rubric
    best_overlap = 0
    for candidate in ALL_RUBRICS:
        overlap = len(provided_keys & set(candidate.maxima_map))
        if overlap > best_overlap:
            best_overlap = overlap
            best_rubric = candidate
    return best_rubric if best_overlap >= 2 else default_rubric


def extract_value_dimension_score(
    rubric_version: str | None,
    dimensions: dict[str, Any] | None,
) -> float | None:
    """Extract normalized 0..100 core content-value score across all v3 rubrics."""
    if not isinstance(dimensions, dict) or not dimensions:
        return None
    rub = str(rubric_version or "").strip()

    def _pct(key: str, max_val: float) -> float | None:
        raw = dimensions.get(key)
        if raw is None or isinstance(raw, bool):
            return None
        try:
            val = float(raw)
        except (TypeError, ValueError):
            return None
        return max(0.0, min(100.0, 100.0 * val / max_val))

    if rub == RUBRIC_SPEECH_EDU.version or ("information_value" in dimensions and rub == ""):
        score = _pct("information_value", 20.0)
        return round(score, 2) if score is not None else None
    if rub == RUBRIC_TEXT_INFO.version:
        score = _pct("information_value", 25.0)
        return round(score, 2) if score is not None else None
    if rub == RUBRIC_SLIDE_SILENT.version:
        score = _pct("info_or_emotional_value", 25.0)
        return round(score, 2) if score is not None else None
    if rub == RUBRIC_PERF_ENT.version:
        replay = _pct("replay_value", 15.0)
        energy = _pct("energy_expression", 20.0)
        if replay is not None and energy is not None:
            return round(0.65 * replay + 0.35 * energy, 2)
        if replay is not None:
            return round(replay, 2)
        if energy is not None:
            return round(energy, 2)
    return None


def derive_legacy_music_subtype(audio_type: str, content_format: str) -> str | None:
    """Derive backward-compatible music_subtype for music_only rows and existing views."""
    if (audio_type or "").strip().lower() != "music_only":
        return None
    fmt = (content_format or "").strip().lower()
    if fmt in {"text_overlay", "infographic"}:
        return "text_overlay_music"
    if fmt == "performance":
        return "music_performance"
    if fmt in {"visual_montage", "cinematic", "slideshow"}:
        return "visual_montage"
    return "visual_montage"


def score_dimensions_with_na(
    rubric: RubricSpec,
    raw_dimensions: dict[str, Any] | None,
    raw_unassessable: list[Any] | None = None,
) -> dict[str, Any]:
    """Clamp applicable dimensions and normalize total to 0..100 excluding N/A dimensions."""
    raw_map = raw_dimensions if isinstance(raw_dimensions, dict) else {}
    unassessable_set: set[str] = set()
    if isinstance(raw_unassessable, list):
        for item in raw_unassessable:
            key = str(item or "").strip()
            if key in rubric.maxima_map:
                unassessable_set.add(key)

    dimensions: dict[str, int] = {}
    excluded: list[str] = []
    applicable_max = 0

    for spec in rubric.dimensions:
        key = spec.key
        raw_val = raw_map.get(key)
        is_na_val = raw_val is None or (
            isinstance(raw_val, str)
            and raw_val.strip().lower() in {"", "n/a", "na", "null", "none"}
        )
        if key in unassessable_set or (
            is_na_val and key not in raw_map and key in unassessable_set
        ):
            excluded.append(key)
            continue
        if is_na_val and key in raw_map:
            excluded.append(key)
            continue

        try:
            numeric = int(round(float(raw_val)))
        except (TypeError, ValueError):
            excluded.append(key)
            continue

        clamped = max(0, min(spec.max_score, numeric))
        dimensions[key] = clamped
        applicable_max += spec.max_score

    raw_sum = sum(dimensions.values())
    if applicable_max <= 0:
        normalized_score = 0
        coverage_ratio = 0.0
    else:
        normalized_score = max(0, min(100, int(round(100.0 * raw_sum / applicable_max))))
        coverage_ratio = round(applicable_max / float(rubric.max_total), 4)

    return {
        "dimensions": dimensions,
        "unassessable_dimensions": excluded,
        "raw_sum": raw_sum,
        "applicable_max": applicable_max,
        "rubric_coverage": coverage_ratio,
        "content_score": normalized_score,
        "grade": grade_from_score(normalized_score),
    }


def format_all_rubrics_for_prompt() -> str:
    return "\n\n".join(rubric.format_prompt_block() for rubric in ALL_RUBRICS)
