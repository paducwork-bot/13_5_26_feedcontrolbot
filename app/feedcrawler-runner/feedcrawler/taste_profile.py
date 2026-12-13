"""Background User Taste Profile builder backed by D1 sources and local warehouse.sqlite3."""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import sqlite3
from collections import defaultdict
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import httpx

from feedcrawler.config import runner_data_dir
from feedcrawler.urls import classify_social_url, normalize_social_url
from feedcrawler.warehouse import warehouse_db_path, warehouse_root

LOGGER = logging.getLogger(__name__)

DEFAULT_TASTE_PROFILE_MAX_AGE_DAYS = 7
NON_SPEECH_AUDIO_TYPES = {"music_only", "silent"}

HOST_CANONICAL_MAP = {
    "tiktok.com": "www.tiktok.com",
    "m.tiktok.com": "www.tiktok.com",
    "youtube.com": "www.youtube.com",
    "m.youtube.com": "www.youtube.com",
    "douyin.com": "www.douyin.com",
    "www.iesdouyin.com": "www.douyin.com",
    "iesdouyin.com": "www.douyin.com",
}


def normalize_account_url(value: str | None) -> str:
    """Normalize a social profile URL for stable cross-table matching."""
    raw = (value or "").strip()
    if not raw:
        return ""
    normalized = normalize_social_url(raw)
    if not normalized:
        return ""
    parsed = urlsplit(normalized)
    host = HOST_CANONICAL_MAP.get(parsed.hostname or "", parsed.hostname or "")
    path = re.sub(r"/+", "/", parsed.path or "/").rstrip("/")
    if host in {"www.tiktok.com", "www.youtube.com"} and path.startswith("/@"):
        # Handle casing is case-insensitive on TikTok/YouTube; keep only the profile segment.
        first_seg = path.split("/", 2)[1]
        path = "/" + first_seg.lower()
    elif host == "www.youtube.com" and path.startswith("/channel/"):
        parts = path.split("/")
        if len(parts) >= 3:
            path = f"/channel/{parts[2]}"
    elif host == "www.douyin.com" and path.startswith("/user/"):
        parts = path.split("/")
        if len(parts) >= 3:
            path = f"/user/{parts[2]}"
    elif host == "space.bilibili.com":
        parts = [p for p in path.split("/") if p]
        if parts:
            path = f"/{parts[0]}"
    return urlunsplit(("https", host, path, "", ""))


def extract_handle_key(
    profile_url: str | None,
    platform: str | None = None,
    handle: str | None = None,
) -> tuple[str, str] | None:
    """Extract normalized (platform, handle_lower) tuple when available."""
    plat = (platform or classify_social_url(profile_url or "") or "").strip().lower()
    if not plat:
        return None
    cleaned_handle = (handle or "").strip().lstrip("@").lower()
    if cleaned_handle:
        return (plat, cleaned_handle)
    if profile_url:
        parsed = urlsplit(normalize_account_url(profile_url))
        if parsed.path.startswith("/@"):
            extracted = parsed.path[2:].split("/", 1)[0].strip().lower()
            if extracted:
                return (plat, extracted)
    return None


def _duration_bucket(duration_sec: object) -> str | None:
    if isinstance(duration_sec, bool) or not isinstance(duration_sec, (int, float)):
        return None
    if duration_sec <= 0:
        return None
    if duration_sec < 30:
        return "<30s"
    if duration_sec < 90:
        return "30-90s"
    if duration_sec < 300:
        return "90-300s"
    return ">300s"


def _effective_video_language(row: dict[str, Any]) -> str | None:
    """Use video_language only when audio has speech (ignore music_only/silent)."""
    audio_type = str(row.get("audio_type") or "").strip().lower()
    if audio_type in NON_SPEECH_AUDIO_TYPES:
        return None
    lang = str(row.get("video_language") or "").strip().lower()
    return lang if re.fullmatch(r"[a-z]{2}", lang) else None


def _clean_lang_code(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    code = value.strip().lower()
    if code in {"zh-cn", "zh-tw", "zh-hans", "zh-hant"}:
        return "zh"
    return code if re.fullmatch(r"[a-z]{2}", code) else None


def deduplicate_taste_sources(sources: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Deduplicate User_Taste_Sources by account_key or canonical profile_url."""
    by_canonical: dict[str, dict[str, Any]] = {}
    url_to_canonical: dict[str, str] = {}

    for src in sources:
        if not isinstance(src, dict):
            continue
        raw_url = str(src.get("profile_url") or "").strip()
        norm_url = normalize_account_url(raw_url)
        account_key = str(src.get("account_key") or "").strip() or None
        if not norm_url and not account_key:
            continue

        canonical_id = account_key or url_to_canonical.get(norm_url) or norm_url
        if (
            account_key
            and norm_url in url_to_canonical
            and url_to_canonical[norm_url] != account_key
        ):
            # Merge earlier manual_link entry without account_key into canonical account_key entry.
            prev_id = url_to_canonical[norm_url]
            prev = by_canonical.pop(prev_id, None)
            if prev and canonical_id not in by_canonical:
                by_canonical[canonical_id] = prev

        existing = by_canonical.get(canonical_id)
        if existing is None:
            entry = {
                "canonical_id": canonical_id,
                "account_key": account_key,
                "profile_urls": {norm_url} if norm_url else set(),
                "platform": str(src.get("platform") or classify_social_url(raw_url) or "").lower()
                or None,
                "handle": (str(src.get("handle") or "").strip().lstrip("@").lower() or None),
                "display_name": src.get("display_name"),
                "source_type": src.get("source_type") or "manual_link",
                "latest_assessment": src.get("latest_assessment"),
            }
            by_canonical[canonical_id] = entry
        else:
            if norm_url:
                existing["profile_urls"].add(norm_url)
            if account_key and not existing["account_key"]:
                existing["account_key"] = account_key
            if src.get("source_type") == "approved":
                existing["source_type"] = "approved"
            if src.get("latest_assessment") and not existing["latest_assessment"]:
                existing["latest_assessment"] = src.get("latest_assessment")
            if src.get("handle") and not existing["handle"]:
                existing["handle"] = str(src["handle"]).strip().lstrip("@").lower()
            if src.get("platform") and not existing["platform"]:
                existing["platform"] = str(src["platform"]).strip().lower()

        if norm_url:
            url_to_canonical[norm_url] = canonical_id

    return list(by_canonical.values())


def load_warehouse_videos_for_sources(
    deduped_sources: list[dict[str, Any]],
    *,
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
) -> dict[str, list[dict[str, Any]]]:
    """Read local warehouse.sqlite3 read-only and group matching videos by canonical account ID."""
    grouped: dict[str, list[dict[str, Any]]] = {s["canonical_id"]: [] for s in deduped_sources}
    if not deduped_sources:
        return grouped

    root = warehouse_root(warehouse_dir=warehouse_dir, data_dir=data_dir)
    db_path = warehouse_db_path(root)
    if not db_path.is_file():
        return grouped

    url_lookup: dict[str, str] = {}
    handle_lookup: dict[tuple[str, str], str] = {}
    for src in deduped_sources:
        cid = src["canonical_id"]
        for norm_url in src["profile_urls"]:
            url_lookup[norm_url] = cid
            hk = extract_handle_key(norm_url, src.get("platform"), src.get("handle"))
            if hk:
                handle_lookup[hk] = cid
        if src.get("platform") and src.get("handle"):
            handle_lookup[(str(src["platform"]).lower(), str(src["handle"]).lower())] = cid

    desired_columns = [
        "video_key",
        "platform",
        "profile_url",
        "account_handle",
        "primary_topic",
        "content_format",
        "audio_type",
        "video_language",
        "instruction_language",
        "target_language",
        "quality_grade",
        "duration_sec",
        "classification_status",
    ]

    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 30000")
    try:
        existing_cols = {row[1] for row in conn.execute("PRAGMA table_info(videos)").fetchall()}
        if not existing_cols or "video_key" not in existing_cols:
            return grouped
        select_exprs = [
            col if col in existing_cols else f"NULL AS {col}" for col in desired_columns
        ]
        rows = conn.execute(f"SELECT {', '.join(select_exprs)} FROM videos").fetchall()
    finally:
        conn.close()

    for raw_row in rows:
        row = dict(raw_row)
        norm_url = normalize_account_url(row.get("profile_url"))
        matched_cid = url_lookup.get(norm_url) if norm_url else None
        if not matched_cid:
            hk = extract_handle_key(
                row.get("profile_url"),
                row.get("platform"),
                row.get("account_handle"),
            )
            if hk:
                matched_cid = handle_lookup.get(hk)
        if matched_cid and matched_cid in grouped:
            grouped[matched_cid].append(row)

    return grouped


def compute_warehouse_fingerprint(videos_by_account: dict[str, list[dict[str, Any]]]) -> str:
    """Compute a stable SHA-256 fingerprint over profile-relevant video classification columns.

    Explicitly excludes bundle `updated_at` and ignores `video_language` for music_only/silent rows.
    """
    records: list[tuple[str, str, str, str, str, str, str, str]] = []
    seen_keys: set[str] = set()
    for videos in videos_by_account.values():
        for row in videos:
            vkey = str(row.get("video_key") or "").strip()
            if not vkey or vkey in seen_keys:
                continue
            seen_keys.add(vkey)
            records.append(
                (
                    vkey,
                    str(row.get("primary_topic") or "").strip(),
                    str(row.get("content_format") or "").strip(),
                    str(row.get("audio_type") or "").strip(),
                    _effective_video_language(row) or "",
                    _clean_lang_code(row.get("instruction_language")) or "",
                    _clean_lang_code(row.get("target_language")) or "",
                    str(row.get("quality_grade") or "").strip(),
                )
            )
    records.sort(key=lambda item: item[0])
    encoded = json.dumps(records, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def should_rebuild_taste_profile(
    status: dict[str, Any],
    current_fingerprint: str,
    *,
    now: datetime | None = None,
    max_age_days: int | None = None,
) -> tuple[bool, str]:
    """Decide whether User_Taste_Profiles needs rebuilding."""
    source_rev = int(status.get("source_revision") or 0)
    built_rev = int(status.get("built_revision") or 0)
    stored_fp = str(status.get("warehouse_fingerprint") or "")

    if built_rev < source_rev:
        return True, "source_revision_advanced"
    if stored_fp != current_fingerprint:
        return True, "warehouse_fingerprint_changed"

    ttl_days = (
        max_age_days
        if max_age_days is not None
        else int(
            os.environ.get("TASTE_PROFILE_MAX_AGE_DAYS", str(DEFAULT_TASTE_PROFILE_MAX_AGE_DAYS))
        )
    )
    updated_raw = str(status.get("updated_at") or "").strip()
    if not updated_raw:
        return True, "missing_updated_at"
    try:
        parsed_updated = datetime.fromisoformat(updated_raw.replace("Z", "+00:00"))
        if parsed_updated.tzinfo is None:
            parsed_updated = parsed_updated.replace(tzinfo=UTC)
        ref_now = now or datetime.now(UTC)
        if ref_now - parsed_updated >= timedelta(days=max(1, ttl_days)):
            return True, "ttl_expired"
    except ValueError:
        return True, "invalid_updated_at"

    return False, "up_to_date"


def _sorted_weights(weights: dict[str, float], limit: int = 20) -> dict[str, float]:
    items = sorted(weights.items(), key=lambda kv: (-kv[1], kv[0]))[:limit]
    return {k: round(v, 4) for k, v in items if v > 0}


def deduplicate_dismissed_candidates(
    dismissed: list[dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    """Deduplicate dismissed recommendation candidates by account_key or canonical profile_url."""
    if not dismissed:
        return []
    by_canonical: dict[str, dict[str, Any]] = {}
    url_to_canonical: dict[str, str] = {}

    for item in dismissed:
        if not isinstance(item, dict):
            continue
        raw_url = str(item.get("profile_url") or "").strip()
        norm_url = normalize_account_url(raw_url)
        account_key = str(item.get("account_key") or "").strip() or None
        if not norm_url and not account_key:
            continue

        canonical_id = account_key or url_to_canonical.get(norm_url) or norm_url
        if (
            account_key
            and norm_url in url_to_canonical
            and url_to_canonical[norm_url] != account_key
        ):
            prev_id = url_to_canonical[norm_url]
            prev = by_canonical.pop(prev_id, None)
            if prev and canonical_id not in by_canonical:
                by_canonical[canonical_id] = prev

        raw_topics = item.get("topics")
        topics = (
            [str(t).strip() for t in raw_topics if isinstance(t, str) and str(t).strip()]
            if isinstance(raw_topics, list)
            else []
        )
        creator_type = str(item.get("creator_type") or "").strip() or None
        if creator_type == "unknown":
            creator_type = None
        style_summary = str(item.get("style_summary") or "").strip()[:200] or None

        existing = by_canonical.get(canonical_id)
        if existing is None:
            by_canonical[canonical_id] = {
                "canonical_id": canonical_id,
                "account_key": account_key,
                "platform": str(item.get("platform") or classify_social_url(raw_url) or "").lower()
                or None,
                "topics": list(dict.fromkeys(topics)),
                "creator_type": creator_type,
                "style_summary": style_summary,
            }
        else:
            if account_key and not existing["account_key"]:
                existing["account_key"] = account_key
            if topics:
                existing["topics"] = list(dict.fromkeys([*existing["topics"], *topics]))
            if creator_type and not existing["creator_type"]:
                existing["creator_type"] = creator_type
            if style_summary and not existing["style_summary"]:
                existing["style_summary"] = style_summary

        if norm_url:
            url_to_canonical[norm_url] = canonical_id

    return list(by_canonical.values())


def build_deterministic_taste_stats(
    deduped_sources: list[dict[str, Any]],
    videos_by_account: dict[str, list[dict[str, Any]]],
    dismissed_candidates: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Aggregate account-balanced (weight 1.0 per unique account) taste statistics."""
    topics: dict[str, float] = defaultdict(float)
    spoken_languages: dict[str, float] = defaultdict(float)
    instruction_languages: dict[str, float] = defaultdict(float)
    target_languages: dict[str, float] = defaultdict(float)
    content_formats: dict[str, float] = defaultdict(float)
    audio_types: dict[str, float] = defaultdict(float)
    duration_buckets: dict[str, float] = defaultdict(float)
    quality_grades: dict[str, float] = defaultdict(float)
    platforms: dict[str, float] = defaultdict(float)
    creator_types: dict[str, float] = defaultdict(float)
    style_summaries: list[str] = []

    total_warehouse_videos = 0

    for src in deduped_sources:
        cid = src["canonical_id"]
        plat = src.get("platform")
        if plat:
            platforms[plat] += 1.0

        assessment = src.get("latest_assessment")
        if isinstance(assessment, dict):
            ctype = str(assessment.get("creator_type") or "").strip()
            if ctype and ctype != "unknown":
                creator_types[ctype] += 1.0
            style_sum = str(assessment.get("style_summary") or "").strip()
            if style_sum and len(style_summaries) < 15:
                style_summaries.append(style_sum[:240])

        videos = videos_by_account.get(cid) or []
        total_warehouse_videos += len(videos)

        # Collect per-dimension values from this account's warehouse videos (each sums to <= 1.0).
        acc_topics = [str(v["primary_topic"]).strip() for v in videos if v.get("primary_topic")]
        acc_spoken = [lang for lang in (_effective_video_language(v) for v in videos) if lang]
        acc_instr = [
            lang
            for lang in (_clean_lang_code(v.get("instruction_language")) for v in videos)
            if lang
        ]
        acc_target = [
            lang for lang in (_clean_lang_code(v.get("target_language")) for v in videos) if lang
        ]
        acc_formats = [str(v["content_format"]).strip() for v in videos if v.get("content_format")]
        acc_audio = [
            str(v["audio_type"]).strip()
            for v in videos
            if v.get("audio_type") and str(v["audio_type"]).strip() != "unknown"
        ]
        acc_durations = [
            bucket for bucket in (_duration_bucket(v.get("duration_sec")) for v in videos) if bucket
        ]
        acc_grades = [str(v["quality_grade"]).strip() for v in videos if v.get("quality_grade")]

        def _add_balanced(target_map: dict[str, float], values: list[str]) -> None:
            if not values:
                return
            w = 1.0 / len(values)
            for item in values:
                target_map[item] += w

        if acc_topics:
            _add_balanced(topics, acc_topics)
        elif isinstance(assessment, dict) and assessment.get("topic_ids"):
            fallback_topics = [str(t).strip() for t in assessment["topic_ids"] if t]
            _add_balanced(topics, fallback_topics)

        if acc_spoken:
            _add_balanced(spoken_languages, acc_spoken)
        elif isinstance(assessment, dict) and assessment.get("language_codes"):
            fallback_langs = [
                code for code in (_clean_lang_code(x) for x in assessment["language_codes"]) if code
            ]
            _add_balanced(spoken_languages, fallback_langs)

        _add_balanced(instruction_languages, acc_instr)
        _add_balanced(target_languages, acc_target)
        _add_balanced(content_formats, acc_formats)
        _add_balanced(audio_types, acc_audio)
        _add_balanced(duration_buckets, acc_durations)
        _add_balanced(quality_grades, acc_grades)

    deduped_dismissed = deduplicate_dismissed_candidates(dismissed_candidates)
    neg_topics: dict[str, float] = defaultdict(float)
    neg_creator_types: dict[str, float] = defaultdict(float)
    neg_style_summaries: list[str] = []
    for item in deduped_dismissed:
        d_topics = item.get("topics") or []
        if d_topics:
            w = 1.0 / len(d_topics)
            for t in d_topics:
                neg_topics[t] += w
        d_ctype = item.get("creator_type")
        if d_ctype:
            neg_creator_types[d_ctype] += 1.0
        d_style = item.get("style_summary")
        if d_style and len(neg_style_summaries) < 10:
            neg_style_summaries.append(d_style)

    return {
        "source_account_count": len(deduped_sources),
        "warehouse_video_count": total_warehouse_videos,
        "topics": _sorted_weights(topics),
        "spoken_languages": _sorted_weights(spoken_languages),
        "instruction_languages": _sorted_weights(instruction_languages),
        "target_languages": _sorted_weights(target_languages),
        "content_formats": _sorted_weights(content_formats),
        "audio_types": _sorted_weights(audio_types),
        "duration_buckets": _sorted_weights(duration_buckets),
        "quality_grades": _sorted_weights(quality_grades),
        "platforms": _sorted_weights(platforms),
        "creator_types": _sorted_weights(creator_types),
        "style_summaries": style_summaries,
        "negative_signals": {
            "dismissed_account_count": len(deduped_dismissed),
            "topics": _sorted_weights(neg_topics),
            "creator_types": _sorted_weights(neg_creator_types),
            "style_summaries": neg_style_summaries,
        },
    }


def build_deterministic_profile_summary(stats: dict[str, Any]) -> tuple[dict[str, Any], str]:
    """Create a deterministic structured summary and readable profile_text without requiring LLM."""
    top_topics = list((stats.get("topics") or {}).keys())[:6]
    top_spoken = list((stats.get("spoken_languages") or {}).keys())[:4]
    top_target = list((stats.get("target_languages") or {}).keys())[:4]
    top_formats = list((stats.get("content_formats") or {}).keys())[:4]
    top_platforms = list((stats.get("platforms") or {}).keys())[:4]
    top_creators = list((stats.get("creator_types") or {}).keys())[:3]
    styles = list(stats.get("style_summaries") or [])[:5]

    pos_topics = stats.get("topics") or {}
    pos_creators = stats.get("creator_types") or {}
    neg_signals = stats.get("negative_signals") or {}
    neg_topics = neg_signals.get("topics") or {}
    neg_creators = neg_signals.get("creator_types") or {}

    # Gentle net-negative hints: only flag traits not already favored in positive history.
    soft_avoid_topics = [
        t for t, nw in neg_topics.items() if float(nw) > float(pos_topics.get(t, 0.0))
    ][:6]
    soft_avoid_creator_types = [
        ct
        for ct, nw in neg_creators.items()
        if float(nw) >= 2.0 and float(nw) > float(pos_creators.get(ct, 0.0))
    ][:3]

    parts: list[str] = [
        f"Profile built from {stats.get('source_account_count', 0)} saved/approved accounts "
        f"({stats.get('warehouse_video_count', 0)} warehouse videos)."
    ]
    if top_topics:
        parts.append(f"Top topics: {', '.join(top_topics)}.")
    if top_spoken:
        parts.append(f"Preferred spoken languages: {', '.join(top_spoken)}.")
    if top_target:
        parts.append(f"Preferred target languages: {', '.join(top_target)}.")
    if top_formats:
        parts.append(f"Preferred formats: {', '.join(top_formats)}.")
    if top_creators:
        parts.append(f"Preferred creator types: {', '.join(top_creators)}.")
    if styles:
        parts.append("Observed styles: " + " | ".join(styles[:3]))
    if soft_avoid_topics or soft_avoid_creator_types:
        soft_bits = [*soft_avoid_topics[:4], *soft_avoid_creator_types[:2]]
        parts.append(
            "Gentle low-priority signals (soft de-ranking only, never hard exclusion): "
            + ", ".join(soft_bits)
            + "."
        )

    profile_text = " ".join(parts)[:3000]
    summary = {
        "method": "deterministic",
        "preferred_topics": top_topics,
        "preferred_spoken_languages": top_spoken,
        "preferred_target_languages": top_target,
        "preferred_formats": top_formats,
        "preferred_platforms": top_platforms,
        "preferred_creator_types": top_creators,
        "style_highlights": styles[:5],
        "soft_avoid_topics": soft_avoid_topics,
        "soft_avoid_creator_types": soft_avoid_creator_types,
        "soft_avoid_keywords": [],
        "summary_text": profile_text,
    }
    return summary, profile_text


def _extract_json_obj(raw: str) -> dict[str, Any]:
    cleaned = raw.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.I)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start == -1 or end == -1 or end < start:
        raise ValueError("No JSON object in taste summary response")
    parsed = json.loads(cleaned[start : end + 1])
    if not isinstance(parsed, dict):
        raise ValueError("Taste summary must be JSON object")
    return parsed


def summarize_taste_profile(
    stats: dict[str, Any],
    *,
    llm_post: Callable[..., Any] | None = None,
) -> tuple[dict[str, Any], str]:
    """Summarize taste statistics with 1 lightweight LLM call, falling back deterministically."""
    det_summary, det_text = build_deterministic_profile_summary(stats)
    neg_count = int((stats.get("negative_signals") or {}).get("dismissed_account_count") or 0)
    if stats.get("source_account_count", 0) == 0 and neg_count == 0:
        return det_summary, det_text

    base_url = os.environ.get("LLM_BASE_URL", "").strip().rstrip("/")
    api_key = os.environ.get("LLM_API_KEY", "").strip()
    model = (
        os.environ.get("LLM_ACCOUNT_MODEL", "").strip()
        or os.environ.get("LLM_VIDEO_MODEL", "").strip()
        or os.environ.get("LLM_MODEL", "").strip()
    )
    if not (base_url and api_key and model):
        return det_summary, det_text

    system_prompt = (
        "You summarize a user's content taste profile from account-balanced statistics "
        "of accounts they saved or approved, plus optional gentle negative_signals from "
        "dismissed recommendations. Treat negative_signals ONLY as weak/soft de-ranking hints "
        "— never turn them into hard exclusions and never contradict strong positive preferences. "
        "Return valid JSON ONLY with keys: "
        '"summary_text" (concise 2-4 sentences in English describing recurring topics, formats, '
        'languages, creator style, and pacing), "style_keywords" (array of 3-8 short keywords), '
        '"soft_avoid_keywords" (array of 0-4 short style/topic keywords to mildly de-rank, '
        "or empty array if negative_signals is empty or unclear)."
    )
    user_payload = json.dumps(stats, ensure_ascii=False)[:6000]
    post_fn = llm_post or httpx.post
    try:
        response = post_fn(
            f"{base_url}/chat/completions",
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            json={
                "model": model,
                "temperature": 0,
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_payload},
                ],
            },
            timeout=45.0,
        )
        response.raise_for_status()
        content = response.json()["choices"][0]["message"]["content"]
        parsed = _extract_json_obj(content)
        summary_text = re.sub(r"\s+", " ", str(parsed.get("summary_text") or "")).strip()[:3000]
        if not summary_text:
            return det_summary, det_text
        raw_keywords = parsed.get("style_keywords")
        style_keywords = (
            [str(k).strip()[:60] for k in raw_keywords if isinstance(k, str) and k.strip()][:10]
            if isinstance(raw_keywords, list)
            else []
        )
        raw_avoid = parsed.get("soft_avoid_keywords")
        soft_avoid_keywords = (
            [str(k).strip()[:50] for k in raw_avoid if isinstance(k, str) and k.strip()][:5]
            if isinstance(raw_avoid, list) and neg_count > 0
            else []
        )
        summary = {
            **det_summary,
            "method": "llm_summary",
            "style_keywords": style_keywords,
            "soft_avoid_keywords": soft_avoid_keywords,
            "summary_text": summary_text,
        }
        return summary, summary_text
    except Exception as exc:
        LOGGER.warning("Taste profile LLM summary fallback (%s)", type(exc).__name__)
        return det_summary, det_text


def _warehouse_db_stat(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
) -> tuple[int, int]:
    root = warehouse_root(warehouse_dir=warehouse_dir, data_dir=data_dir)
    db_path = warehouse_db_path(root)
    try:
        st = db_path.stat()
    except OSError:
        return (0, 0)
    wal_mtime = 0
    try:
        wal_st = db_path.with_name(db_path.name + "-wal").stat()
        wal_mtime = wal_st.st_mtime_ns
    except OSError:
        pass
    return (max(st.st_mtime_ns, wal_mtime), st.st_size)


def _taste_sync_state_path(data_dir: str | Path | None = None) -> Path:
    return runner_data_dir(data_dir) / "_catalog" / "taste-sync-state.json"


def _load_taste_sync_state(data_dir: str | Path | None = None) -> dict[str, Any]:
    path = _taste_sync_state_path(data_dir)
    if not path.is_file():
        return {}
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
        return loaded if isinstance(loaded, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _save_taste_sync_state(payload: dict[str, Any], data_dir: str | Path | None = None) -> None:
    path = _taste_sync_state_path(data_dir)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    except OSError:
        pass


def sync_taste_profile_if_needed(
    api_request_fn: Callable[..., Any],
    *,
    user_id: str = "default",
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    llm_post: Callable[..., Any] | None = None,
    min_check_interval_seconds: int = 0,
) -> dict[str, Any]:
    """Check taste profile status (lightweight first) and rebuild/commit only when needed."""
    now_ts = datetime.now(UTC).timestamp()
    db_mtime_ns, db_size = _warehouse_db_stat(warehouse_dir=warehouse_dir, data_dir=data_dir)
    cached = _load_taste_sync_state(data_dir=data_dir) if data_dir is not None else {}

    if min_check_interval_seconds > 0 and cached.get("user_id") == user_id:
        last_checked = float(cached.get("last_checked_ts") or 0)
        cached_mtime = int(cached.get("warehouse_mtime_ns") or 0)
        cached_size = int(cached.get("warehouse_size") or 0)
        if (
            last_checked > 0
            and (now_ts - last_checked) < min_check_interval_seconds
            and cached_mtime == db_mtime_ns
            and cached_size == db_size
        ):
            return {
                "rebuilt": False,
                "reason": "throttled_local",
                "source_revision": cached.get("source_revision"),
                "built_revision": cached.get("built_revision"),
                "warehouse_fingerprint": cached.get("warehouse_fingerprint"),
            }

    status = api_request_fn(
        "GET",
        f"/api/recommendations/taste-profile/status?user_id={user_id}&light=1",
    )
    if not isinstance(status, dict) or "source_revision" not in status:
        return {"rebuilt": False, "reason": "invalid_status"}

    # Light mode returns only the 1-row User_Taste_Profiles header (no sources join).
    if "sources" not in status:
        remote_fp = str(status.get("warehouse_fingerprint") or "").strip()
        cached_fp = str(cached.get("warehouse_fingerprint") or "").strip()
        cached_mtime = int(cached.get("warehouse_mtime_ns") or 0)
        cached_size = int(cached.get("warehouse_size") or 0)
        if (
            remote_fp
            and cached_fp == remote_fp
            and cached_mtime == db_mtime_ns
            and cached_size == db_size
        ):
            needs_light, light_reason = should_rebuild_taste_profile(status, cached_fp)
            if not needs_light:
                if data_dir is not None:
                    _save_taste_sync_state(
                        {
                            "user_id": user_id,
                            "last_checked_ts": now_ts,
                            "source_revision": status.get("source_revision"),
                            "built_revision": status.get("built_revision"),
                            "warehouse_fingerprint": remote_fp,
                            "warehouse_mtime_ns": db_mtime_ns,
                            "warehouse_size": db_size,
                        },
                        data_dir=data_dir,
                    )
                return {
                    "rebuilt": False,
                    "reason": f"{light_reason}_light",
                    "source_revision": status.get("source_revision"),
                    "built_revision": status.get("built_revision"),
                    "warehouse_fingerprint": remote_fp,
                }

        # Need full sources to compute exact fingerprint or rebuild.
        status = api_request_fn(
            "GET",
            f"/api/recommendations/taste-profile/status?user_id={user_id}",
        )
        if not isinstance(status, dict) or "source_revision" not in status:
            return {"rebuilt": False, "reason": "invalid_status"}

    raw_sources = status.get("sources") if isinstance(status.get("sources"), list) else []
    raw_dismissed = (
        status.get("dismissed_candidates")
        if isinstance(status.get("dismissed_candidates"), list)
        else []
    )
    deduped = deduplicate_taste_sources(raw_sources)
    videos_by_account = load_warehouse_videos_for_sources(
        deduped,
        warehouse_dir=warehouse_dir,
        data_dir=data_dir,
    )
    current_fp = compute_warehouse_fingerprint(videos_by_account)
    needs_rebuild, reason = should_rebuild_taste_profile(status, current_fp)
    if not needs_rebuild:
        if data_dir is not None:
            _save_taste_sync_state(
                {
                    "user_id": user_id,
                    "last_checked_ts": now_ts,
                    "source_revision": status.get("source_revision"),
                    "built_revision": status.get("built_revision"),
                    "warehouse_fingerprint": current_fp,
                    "warehouse_mtime_ns": db_mtime_ns,
                    "warehouse_size": db_size,
                },
                data_dir=data_dir,
            )
        return {
            "rebuilt": False,
            "reason": reason,
            "source_revision": status.get("source_revision"),
            "built_revision": status.get("built_revision"),
            "warehouse_fingerprint": current_fp,
        }

    stats = build_deterministic_taste_stats(
        deduped, videos_by_account, dismissed_candidates=raw_dismissed
    )
    summary, profile_text = summarize_taste_profile(stats, llm_post=llm_post)
    commit_payload = {
        "user_id": user_id,
        "captured_source_revision": int(status.get("source_revision") or 0),
        "warehouse_fingerprint": current_fp,
        "source_account_count": int(stats["source_account_count"]),
        "deterministic_stats_json": stats,
        "profile_summary_json": summary,
        "profile_text": profile_text,
    }
    commit_result = api_request_fn(
        "POST", "/api/recommendations/taste-profile/commit", commit_payload
    )
    if data_dir is not None:
        _save_taste_sync_state(
            {
                "user_id": user_id,
                "last_checked_ts": now_ts,
                "source_revision": (
                    commit_result.get("source_revision")
                    if isinstance(commit_result, dict)
                    else status.get("source_revision")
                ),
                "built_revision": (
                    commit_result.get("built_revision")
                    if isinstance(commit_result, dict)
                    else status.get("source_revision")
                ),
                "warehouse_fingerprint": current_fp,
                "warehouse_mtime_ns": db_mtime_ns,
                "warehouse_size": db_size,
            },
            data_dir=data_dir,
        )
    return {
        "rebuilt": True,
        "reason": reason,
        "source_account_count": stats["source_account_count"],
        "warehouse_video_count": stats["warehouse_video_count"],
        "warehouse_fingerprint": current_fp,
        "commit": commit_result,
    }
