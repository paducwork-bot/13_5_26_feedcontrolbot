"""AI-powered multilingual discovery planner, query history, and resilient LLM+agy caller."""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import tempfile
import time
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx

LOGGER = logging.getLogger(__name__)

DEFAULT_DISCOVERY_SPOKEN_LANGUAGES: tuple[str, ...] = (
    "zh",
    "en",
    "de",
    "ko",
    "ja",
    "es",
    "vi",
)
DEFAULT_DISCOVERY_LOW_WEIGHT_LANGUAGES: tuple[str, ...] = ("vi",)
MAX_DISCOVERY_QUERIES_PER_PLATFORM = 6
MAX_WAVE2_QUERIES_PER_PLATFORM = 3
DISCOVERY_HISTORY_TTL_DAYS = 21
DISCOVERY_HISTORY_MAX_ENTRIES = 160

LANGUAGE_ENGLISH_NAMES: dict[str, str] = {
    "zh": "Chinese (Simplified/Mandarin)",
    "en": "English",
    "de": "German",
    "ko": "Korean",
    "ja": "Japanese",
    "es": "Spanish",
    "vi": "Vietnamese",
    "fr": "French",
    "th": "Thai",
    "id": "Indonesian",
    "ru": "Russian",
    "it": "Italian",
    "pt": "Portuguese",
    "ar": "Arabic",
}

DISCOVERY_SEARCH_ANGLES: tuple[str, ...] = (
    "seed_channel",
    "mechanism_question",
    "experiment_visual",
    "deep_explainer",
    "seed_channel",
    "series_documentary",
)


def _llm_http_config() -> tuple[str, str, str] | None:
    base_url = os.environ.get("LLM_BASE_URL", "").strip().rstrip("/")
    api_key = os.environ.get("LLM_API_KEY", "").strip()
    model = (
        os.environ.get("LLM_ACCOUNT_MODEL", "").strip()
        or os.environ.get("LLM_VIDEO_MODEL", "").strip()
        or os.environ.get("LLM_MODEL", "").strip()
    )
    if not (base_url and api_key and model):
        return None
    return base_url, api_key, model


def extract_json_object(raw: str) -> dict[str, Any]:
    cleaned = str(raw or "").strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.I)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start == -1 or end == -1 or end < start:
        raise ValueError("No JSON object in LLM response")
    parsed = json.loads(cleaned[start : end + 1])
    if not isinstance(parsed, dict):
        raise ValueError("Expected JSON object")
    return parsed


def _call_agy_cli_json(
    *,
    system_prompt: str,
    user_payload: str,
    timeout: float = 90.0,
) -> dict[str, Any] | None:
    """Failover to local Antigravity CLI (`agy`) when HTTP LLM is unavailable or failing."""
    from feedcrawler.intelligence.content_assessor import (
        DEFAULT_AGY_MODEL,
        _extract_agy_response_text,
        _run_agy_cli_subprocess,
        _sanitized_agy_env,
        agy_fallback_enabled,
        resolve_agy_cli_bin,
    )

    if not agy_fallback_enabled():
        return None
    agy_bin = resolve_agy_cli_bin()
    if not agy_bin:
        return None

    agy_model = os.environ.get("LLM_AGY_MODEL", "").strip() or DEFAULT_AGY_MODEL
    raw_timeout = os.environ.get("LLM_AGY_TIMEOUT_SECONDS", "").strip()
    try:
        agy_timeout = (
            max(30.0, min(240.0, float(raw_timeout)))
            if raw_timeout
            else max(45.0, min(150.0, timeout))
        )
    except ValueError:
        agy_timeout = max(45.0, min(150.0, timeout))

    combined_prompt = (
        f"{system_prompt}\n\n"
        "EXECUTION INSTRUCTIONS:\n"
        "Do NOT call any tools or read any files. Reply with ONLY the single valid JSON object "
        "requested above (no markdown fences, no commentary).\n\n"
        f"{user_payload}"
    )

    try:
        with tempfile.TemporaryDirectory(prefix="feedcrawler-agy-rec-") as tmp_dir:
            cmd = [
                agy_bin,
                "--disable-slash-commands",
                "--sandbox",
                "--model",
                agy_model,
                "--output-format",
                "json",
                "--print-timeout",
                f"{int(agy_timeout)}s",
                f"--print={combined_prompt}",
            ]
            proc = _run_agy_cli_subprocess(
                cmd,
                cwd=tmp_dir,
                env=_sanitized_agy_env(),
                timeout=agy_timeout + 30.0,
            )
            if proc.returncode != 0:
                detail = re.sub(r"\s+", " ", (proc.stderr or proc.stdout or "").strip())[:140]
                LOGGER.warning(
                    "Recommendation agy CLI fallback failed (rc=%s): %s", proc.returncode, detail
                )
                return None
            resp_text = _extract_agy_response_text(proc.stdout)
            return extract_json_object(resp_text)
    except Exception as exc:
        LOGGER.warning("Recommendation agy CLI fallback error (%s)", type(exc).__name__)
        return None


def is_recommendation_llm_available(*, llm_post: Callable[..., Any] | None = None) -> bool:
    if _llm_http_config() is not None:
        return True
    if llm_post is not None:
        return False
    from feedcrawler.intelligence.content_assessor import agy_fallback_enabled

    return agy_fallback_enabled()


def call_recommendation_llm(
    *,
    system_prompt: str,
    user_payload: str,
    temperature: float = 0.2,
    timeout: float = 45.0,
    llm_post: Callable[..., Any] | None = None,
    allow_agy_fallback: bool = True,
    context_label: str = "recommendation",
) -> dict[str, Any] | None:
    """Call OpenAI-compatible HTTP LLM with bounded retry + automatic `agy` CLI failover."""
    cfg = _llm_http_config()
    if cfg is not None:
        base_url, api_key, model = cfg
        post_fn = llm_post or httpx.post
        max_attempts = 1 if llm_post is not None else 2
        for attempt in range(max_attempts):
            try:
                resp = post_fn(
                    f"{base_url}/chat/completions",
                    headers={
                        "Authorization": f"Bearer {api_key}",
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": model,
                        "temperature": temperature,
                        "messages": [
                            {"role": "system", "content": system_prompt},
                            {"role": "user", "content": user_payload},
                        ],
                    },
                    timeout=timeout,
                )
                resp.raise_for_status()
                content = resp.json()["choices"][0]["message"]["content"]
                return extract_json_object(content)
            except Exception as exc:
                if attempt + 1 < max_attempts:
                    LOGGER.warning(
                        "%s HTTP LLM attempt %d failed (%s); retrying once",
                        context_label,
                        attempt + 1,
                        type(exc).__name__,
                    )
                    time.sleep(1.5)
                    continue
                LOGGER.warning("%s HTTP LLM fallback (%s)", context_label, type(exc).__name__)

    if allow_agy_fallback and llm_post is None:
        parsed = _call_agy_cli_json(
            system_prompt=system_prompt,
            user_payload=user_payload,
            timeout=max(timeout, 90.0),
        )
        if parsed is not None:
            return parsed
    return None


def resolve_allowed_spoken_languages(constraints: dict[str, Any]) -> list[str]:
    """Return normalized ordered list of allowed spoken language codes, or [] if unconstrained."""
    single = (
        str(constraints.get("spoken_language") or constraints.get("instruction_language") or "")
        .strip()
        .lower()
    )
    raw_multi = constraints.get("spoken_languages")
    codes: list[str] = []
    if isinstance(raw_multi, (list, tuple)):
        for item in raw_multi:
            code = str(item or "").strip().lower()
            if code and code not in codes:
                codes.append(code)
    if single and single not in codes:
        codes.insert(0, single)
    return codes


def resolve_low_weight_languages(constraints: dict[str, Any]) -> set[str]:
    raw = constraints.get("low_weight_languages")
    if isinstance(raw, (list, tuple)):
        return {str(item or "").strip().lower() for item in raw if str(item or "").strip()}
    return set()


def allocate_platform_language_slots(
    platform: str,
    constraints: dict[str, Any],
    *,
    num_slots: int,
    seed_key: str = "",
) -> list[str]:
    """Assign per-query target spoken languages, balancing 6 primary langs + low-weight vi."""
    slots = max(1, int(num_slots))
    plat = str(platform or "").strip().lower()
    allowed = resolve_allowed_spoken_languages(constraints)
    if not allowed:
        if bool(constraints.get("knowledge_only")):
            allowed = list(DEFAULT_DISCOVERY_SPOKEN_LANGUAGES)
        else:
            return ["zh"] * slots if plat in {"douyin", "bilibili"} else ["en"] * slots

    if len(allowed) == 1:
        return [allowed[0]] * slots

    low_weight = resolve_low_weight_languages(constraints)
    if not low_weight and bool(constraints.get("knowledge_only")) and "vi" in allowed:
        low_weight = set(DEFAULT_DISCOVERY_LOW_WEIGHT_LANGUAGES)

    if plat in {"douyin", "bilibili"}:
        if "zh" in allowed:
            return ["zh"] * slots
        return [allowed[0]] * slots

    # YouTube / TikTok: prioritize non-zh primary languages (en, de, ko, ja, es),
    # then blend occasional international zh and rare low-weight languages (e.g. vi).
    primary = [lang for lang in allowed if lang not in low_weight]
    non_cn_primary = [lang for lang in primary if lang != "zh"]
    low_langs = [lang for lang in allowed if lang in low_weight]

    day_seed = seed_key or datetime.now(UTC).strftime("%Y-%m-%d")
    digest = hashlib.sha256(f"{day_seed}:{plat}:langslots".encode()).digest()

    core_pool = non_cn_primary or primary or allowed
    offset = int.from_bytes(digest[:4], "big") % len(core_pool)
    rotated = core_pool[offset:] + core_pool[:offset]

    assigned: list[str] = []
    # Cover every core primary language first (up to slots - 1 if we have extra tail pool).
    reserve_tail = 1 if (slots >= 4 and ("zh" in primary or low_langs)) else 0
    for lang in rotated[: max(1, slots - reserve_tail)]:
        assigned.append(lang)

    # Decide the final bonus slot: mostly international zh (if allowed) or another core lang;
    # low-weight language (vi) gets at most 1 slot on ~1 of 3 runs on tiktok/youtube combined.
    if len(assigned) < slots:
        selector = digest[4] % 6
        if low_langs and selector == 0:
            assigned.append(low_langs[digest[5] % len(low_langs)])
        elif "zh" in primary and selector in {1, 2}:
            assigned.append("zh")
        else:
            for lang in rotated:
                if len(assigned) >= slots:
                    break
                if lang not in assigned:
                    assigned.append(lang)

    idx = 0
    while len(assigned) < slots:
        assigned.append(rotated[idx % len(rotated)])
        idx += 1

    return assigned[:slots]


def _default_history_path() -> Path | None:
    if "unittest" in os.sys.modules:
        return None
    try:
        from feedcrawler.config import runner_data_dir

        return runner_data_dir() / "_state" / "discovery_query_history.json"
    except Exception:
        return None


def load_recent_discovery_queries(
    *,
    history_path: Path | None = None,
    platforms: list[str] | None = None,
    limit: int = 30,
) -> dict[str, list[str]]:
    """Return recently executed discovery queries grouped by platform for anti-repeat planning."""
    path = history_path if history_path is not None else _default_history_path()
    if path is None or not path.exists():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    entries = raw.get("entries") if isinstance(raw, dict) else None
    if not isinstance(entries, list):
        return {}

    cutoff = datetime.now(UTC) - timedelta(days=DISCOVERY_HISTORY_TTL_DAYS)
    plat_filter = {p.lower() for p in platforms} if platforms else None
    grouped: dict[str, list[str]] = {}
    for row in reversed(entries):
        if not isinstance(row, dict):
            continue
        plat = str(row.get("platform") or "").strip().lower()
        q = str(row.get("query") or "").strip()
        if not plat or not q:
            continue
        if plat_filter is not None and plat not in plat_filter:
            continue
        ts_raw = str(row.get("ts") or "").strip()
        if ts_raw:
            try:
                ts = datetime.fromisoformat(ts_raw.replace("Z", "+00:00"))
                if ts.tzinfo is None:
                    ts = ts.replace(tzinfo=UTC)
                if ts < cutoff:
                    continue
            except ValueError:
                pass
        bucket = grouped.setdefault(plat, [])
        if q not in bucket and len(bucket) < limit:
            bucket.append(q)
    return grouped


def record_discovery_queries(
    queries_by_platform: dict[str, list[str]],
    *,
    query_meta_by_platform: dict[str, list[dict[str, str]]] | None = None,
    history_path: Path | None = None,
) -> None:
    """Persist executed discovery queries so future AI search runs avoid repeating them."""
    path = history_path if history_path is not None else _default_history_path()
    if path is None:
        return
    now_dt = datetime.now(UTC)
    now_iso = now_dt.isoformat(timespec="seconds").replace("+00:00", "Z")
    cutoff = now_dt - timedelta(days=DISCOVERY_HISTORY_TTL_DAYS)

    existing_entries: list[dict[str, Any]] = []
    if path.exists():
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(raw, dict) and isinstance(raw.get("entries"), list):
                for row in raw["entries"]:
                    if not isinstance(row, dict):
                        continue
                    ts_raw = str(row.get("ts") or "")
                    keep = True
                    if ts_raw:
                        try:
                            ts = datetime.fromisoformat(ts_raw.replace("Z", "+00:00"))
                            if ts.tzinfo is None:
                                ts = ts.replace(tzinfo=UTC)
                            keep = ts >= cutoff
                        except ValueError:
                            keep = True
                    if keep:
                        existing_entries.append(row)
        except Exception:
            existing_entries = []

    meta_map = query_meta_by_platform or {}
    for plat, queries in (queries_by_platform or {}).items():
        plat_norm = str(plat or "").strip().lower()
        plat_meta = meta_map.get(plat_norm) or meta_map.get(plat) or []
        for idx, q in enumerate(queries or []):
            cleaned = str(q or "").strip()[:120]
            if not cleaned:
                continue
            meta = (
                plat_meta[idx] if idx < len(plat_meta) and isinstance(plat_meta[idx], dict) else {}
            )
            existing_entries.append(
                {
                    "platform": plat_norm,
                    "query": cleaned,
                    "lang": str(meta.get("lang") or ""),
                    "strategy": str(meta.get("strategy") or ""),
                    "ts": now_iso,
                }
            )

    trimmed = existing_entries[-DISCOVERY_HISTORY_MAX_ENTRIES:]
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(
            json.dumps({"updated_at": now_iso, "entries": trimmed}, ensure_ascii=False, indent=2)
            + "\n",
            encoding="utf-8",
        )
        tmp.replace(path)
    except OSError as exc:
        LOGGER.warning("Failed writing discovery query history (%s)", type(exc).__name__)


def _parse_platform_query_list(
    raw_list: Any, *, max_queries: int
) -> tuple[list[str], list[dict[str, str]]]:
    """Accept either list[str] or list[{query, lang, strategy}] from LLM output."""
    if not isinstance(raw_list, list):
        return [], []
    queries: list[str] = []
    meta: list[dict[str, str]] = []
    seen: set[str] = set()
    for entry in raw_list:
        if isinstance(entry, str):
            q = entry.strip()[:120]
            lang = ""
            strategy = ""
        elif isinstance(entry, dict):
            q = str(entry.get("query") or entry.get("keyword") or "").strip()[:120]
            lang = str(entry.get("lang") or entry.get("language") or "").strip().lower()
            strategy = str(entry.get("strategy") or entry.get("angle") or "").strip().lower()
        else:
            continue
        if not q:
            continue
        key = q.casefold()
        if key in seen:
            continue
        seen.add(key)
        queries.append(q)
        meta.append({"query": q, "lang": lang, "strategy": strategy})
        if len(queries) >= max_queries:
            break
    return queries, meta


def _extract_excluded_handle_sample(
    exclusions: dict[str, Any] | None,
    selected_platforms: list[str],
    *,
    per_platform_limit: int = 20,
) -> dict[str, list[str]]:
    if not isinstance(exclusions, dict):
        return {}
    by_plat: dict[str, list[str]] = {}
    selected_set = {p.lower() for p in selected_platforms}
    for item in exclusions.get("handles") or []:
        if not isinstance(item, dict):
            continue
        plat = str(item.get("platform") or "").strip().lower()
        handle = str(item.get("handle") or "").strip().lstrip("@")
        if not plat or not handle or plat not in selected_set:
            continue
        bucket = by_plat.setdefault(plat, [])
        if handle not in bucket and len(bucket) < per_platform_limit:
            bucket.append(handle)
    return by_plat


def plan_ai_discovery_queries(
    *,
    raw_query: str,
    constraints: dict[str, Any],
    mode: str,
    selected_platforms: list[str],
    taste_profile: dict[str, Any],
    fallback_queries: dict[str, list[str]],
    exclusions: dict[str, Any] | None = None,
    recent_queries_by_platform: dict[str, list[str]] | None = None,
    llm_post: Callable[..., Any] | None = None,
    seed_key: str = "",
    max_queries_per_platform: int = MAX_DISCOVERY_QUERIES_PER_PLATFORM,
) -> tuple[dict[str, list[str]], dict[str, list[dict[str, str]]]]:
    """Use AI to plan multilingual, multi-angle educational queries + flagship seed channels."""
    if not selected_platforms:
        return {}, {}

    knowledge_guard = bool(constraints.get("knowledge_only")) or (
        "no_entertainment" in set(constraints.get("exclude_traits") or [])
    )
    allowed_langs = resolve_allowed_spoken_languages(constraints)
    low_weight_langs = resolve_low_weight_languages(constraints)
    slot_plan: dict[str, list[dict[str, str]]] = {}
    for plat in selected_platforms:
        plat_slots = (
            min(4, max_queries_per_platform)
            if plat in {"douyin", "bilibili"}
            else max_queries_per_platform
        )
        lang_slots = allocate_platform_language_slots(
            plat,
            constraints,
            num_slots=plat_slots,
            seed_key=seed_key,
        )
        slot_plan[plat] = [
            {
                "slot": str(idx + 1),
                "lang": lang,
                "lang_name": LANGUAGE_ENGLISH_NAMES.get(lang, lang),
                "strategy": DISCOVERY_SEARCH_ANGLES[idx % len(DISCOVERY_SEARCH_ANGLES)],
            }
            for idx, lang in enumerate(lang_slots)
        ]

    system_prompt = (
        "You are an expert multilingual educational content discovery planner.\n"
        "Your mission is to generate high-yield native search queries that find ESTABLISHED, "
        "HIGH-ENGAGEMENT educational & knowledge-sharing channels (passing strict gates: "
        ">=100K peak video likes, >=100K followers on TikTok/Douyin or >=50K on YouTube/Bilibili, "
        "and steady consistent engagement P2 >85/100 — NOT tiny channels, NOT one-hit wonders, "
        "NOT dancing/singing/comedy/pranks/gaming/gossip).\n"
        "CRITICAL RULES:\n"
        "1. FOLLOW `platform_slot_plan` EXACTLY: For each platform, produce one concise native "
        "query per slot in THAT slot's exact `lang`! Never default everything to Vietnamese just "
        "because raw_query is written in Vietnamese!\n"
        "2. MIX TWO COMPLEMENTARY SEARCH TRACKS according to each slot's `strategy`:\n"
        "   - `seed_channel`: Propose a REAL, well-known, flagship educational/science/psychology/"
        "philosophy/ethics/geography/chemistry/history/technology creator or documentary series "
        "speaking that exact language (e.g. searchable channel name + 1-2 topic words) that is "
        "NOT in `already_monitored_handles` and known for steady viral educational videos.\n"
        "   - `mechanism_question` / `experiment_visual` / `deep_explainer` / "
        "`series_documentary`: "
        "Propose natural, idiomatic native-language search queries (2-5 words) that surface top "
        "established educational creators in that language (use real native terms like German "
        "Wissenschaft/Erklärt/Doku, Korean 과학/원리/지식/실험, Japanese 科学/解説/実験/仕組み, "
        "Spanish ciencia/explicado/experimentos/historia, Chinese 硬核科普/原理解析/实验/人文地理, "
        "English science/engineering/psychology/geography explained).\n"
        "3. DIVERSITY & ANTI-REPEAT: Do NOT repeat queries from `avoid_recent_queries`. Spread "
        "across diverse educational themes (physics/experiments/mechanisms, chemistry, geography/"
        "geopolitics, psychology/cognitive science, ethics/philosophy/Buddhism/mindfulness, "
        "AI/engineering/tech, history/general knowledge).\n"
        "4. NEVER relax hard constraints. Keep Vietnamese low-weight unless explicitly assigned "
        "in `platform_slot_plan`.\n"
        "5. Return valid JSON ONLY mapping each platform name to a list of objects:\n"
        '{"youtube": [{"query": "...", "lang": "de", "strategy": "seed_channel"}, ...], ...}'
    )

    user_payload = json.dumps(
        {
            "mode": mode,
            "raw_query": raw_query[:700],
            "hard_constraints": constraints,
            "knowledge_only": knowledge_guard,
            "allowed_spoken_languages": allowed_langs,
            "low_weight_languages": sorted(low_weight_langs),
            "platform_slot_plan": slot_plan,
            "taste_profile_text": str(taste_profile.get("profile_text") or "")[:900],
            "taste_topics": list(
                (taste_profile.get("deterministic_stats") or {}).get("topics", {}).keys()
            )[:6],
            "already_monitored_handles": _extract_excluded_handle_sample(
                exclusions, selected_platforms
            ),
            "avoid_recent_queries": recent_queries_by_platform or {},
            "fallback_hints": {
                plat: (fallback_queries.get(plat) or [])[:2] for plat in selected_platforms
            },
        },
        ensure_ascii=False,
    )

    parsed = call_recommendation_llm(
        system_prompt=system_prompt,
        user_payload=user_payload,
        temperature=0.65 if knowledge_guard else 0.2,
        timeout=55.0,
        llm_post=llm_post,
        context_label="Discovery AI planner",
    )
    if not parsed:
        return dict(fallback_queries), {}

    result_queries: dict[str, list[str]] = {}
    result_meta: dict[str, list[dict[str, str]]] = {}
    for plat in selected_platforms:
        plat_cap = (
            min(4, max_queries_per_platform)
            if plat in {"douyin", "bilibili"}
            else max_queries_per_platform
        )
        cleaned, meta = _parse_platform_query_list(parsed.get(plat), max_queries=plat_cap)
        result_queries[plat] = cleaned or list(fallback_queries.get(plat) or [])[:plat_cap]
        result_meta[plat] = meta
    return result_queries, result_meta


def plan_wave2_pivot_queries(
    *,
    raw_query: str,
    constraints: dict[str, Any],
    selected_platforms: list[str],
    tried_queries_by_platform: dict[str, list[str]],
    evaluated_handles: list[str],
    failure_stats: dict[str, int],
    exclusions: dict[str, Any] | None = None,
    llm_post: Callable[..., Any] | None = None,
    seed_key: str = "",
) -> tuple[dict[str, list[str]], dict[str, list[dict[str, str]]]]:
    """Generate a high-precision Wave-2 AI seed pivot when Wave 1 finds too few passing channels."""
    if not selected_platforms or not is_recommendation_llm_available(llm_post=llm_post):
        return {}, {}

    slot_plan: dict[str, list[dict[str, str]]] = {}
    for plat in selected_platforms:
        lang_slots = allocate_platform_language_slots(
            plat,
            constraints,
            num_slots=MAX_WAVE2_QUERIES_PER_PLATFORM,
            seed_key=f"{seed_key}:wave2",
        )
        slot_plan[plat] = [
            {
                "slot": str(idx + 1),
                "lang": lang,
                "lang_name": LANGUAGE_ENGLISH_NAMES.get(lang, lang),
                "strategy": "flagship_seed_channel",
            }
            for idx, lang in enumerate(lang_slots)
        ]

    system_prompt = (
        "Wave 1 of educational channel discovery returned TOO FEW channels passing our strict "
        "quality gates (>=100K peak video likes, >=100K followers TikTok/Douyin or >=50K YouTube/"
        "Bilibili, AND very steady engagement P2 >85/100 across regular videos).\n"
        "Your job now is a PRECISION WAVE-2 PIVOT:\n"
        "1. For EVERY slot in `platform_slot_plan`, propose a DIFFERENT, REAL, MEGA/FLAGSHIP "
        "educational, science, engineering, geography, psychology, philosophy, or documentary "
        "channel/creator (typically 300K to 15M+ followers) speaking THAT EXACT `lang` whose "
        "regular uploads consistently pull huge, steady likes.\n"
        "2. Output concise searchable channel/series names + 1-2 native topic words (NOT long "
        "generic essays). Avoid ALL handles in `evaluated_handles` and `already_monitored_handles` "
        "and ALL queries in `tried_queries_by_platform`.\n"
        "3. Strictly NO entertainment, dancing, singing, comedy skits, pranks, gaming, or gossip.\n"
        "4. Return valid JSON ONLY mapping each platform name to a list of objects:\n"
        '{"youtube": [{"query": "...", "lang": "es", "strategy": "flagship_seed_channel"}], ...}'
    )
    user_payload = json.dumps(
        {
            "raw_query": raw_query[:500],
            "hard_constraints": constraints,
            "wave1_failure_stats": failure_stats,
            "platform_slot_plan": slot_plan,
            "tried_queries_by_platform": tried_queries_by_platform,
            "evaluated_handles": evaluated_handles[:40],
            "already_monitored_handles": _extract_excluded_handle_sample(
                exclusions, selected_platforms, per_platform_limit=25
            ),
        },
        ensure_ascii=False,
    )

    parsed = call_recommendation_llm(
        system_prompt=system_prompt,
        user_payload=user_payload,
        temperature=0.7,
        timeout=55.0,
        llm_post=llm_post,
        context_label="Discovery AI Wave-2 pivot",
    )
    if not parsed:
        return {}, {}

    tried_norm = {
        plat: {q.casefold() for q in (qs or [])}
        for plat, qs in (tried_queries_by_platform or {}).items()
    }
    out_queries: dict[str, list[str]] = {}
    out_meta: dict[str, list[dict[str, str]]] = {}
    for plat in selected_platforms:
        cleaned, meta = _parse_platform_query_list(
            parsed.get(plat), max_queries=MAX_WAVE2_QUERIES_PER_PLATFORM
        )
        fresh_q: list[str] = []
        fresh_m: list[dict[str, str]] = []
        seen_prev = tried_norm.get(plat, set())
        for q, m in zip(cleaned, meta, strict=False):
            if q.casefold() in seen_prev:
                continue
            fresh_q.append(q)
            fresh_m.append(m)
        if fresh_q:
            out_queries[plat] = fresh_q
            out_meta[plat] = fresh_m
    return out_queries, out_meta
