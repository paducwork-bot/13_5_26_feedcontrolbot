from __future__ import annotations

import json
import os
import re
import urllib.parse
from collections.abc import Iterable
from datetime import UTC, datetime

from feedcrawler.paths import post_hash_id

HISTORY_ENV_NAMES = (
    "CRAWLER_HISTORY_IDS",
    "CRAWLER_CRAWLED_LINKS",
    "CRAWLED_LINKS",
    "SENT_HISTORY_IDS",
)


def parse_history_ids(raw_value: str) -> set[str]:
    stripped = (raw_value or "").strip()
    if not stripped:
        return set()

    if stripped.startswith("["):
        try:
            payload = json.loads(stripped)
        except json.JSONDecodeError:
            payload = None
        if isinstance(payload, list):
            return {str(item).strip() for item in payload if str(item).strip()}

    return {part.strip() for part in re.split(r"[\n,]+", raw_value) if part.strip()}


def history_ids_from_env(env: dict[str, str] | None = None) -> set[str]:
    source = env if env is not None else os.environ
    history: set[str] = set()
    history_file = (source.get("CRAWLER_HISTORY_FILE") or "").strip()
    if history_file:
        try:
            with open(history_file, encoding="utf-8") as fh:
                history.update(parse_history_ids(fh.read()))
        except OSError:
            pass
    for name in HISTORY_ENV_NAMES:
        history.update(parse_history_ids(source.get(name, "")))
    return history


def normalize_candidate_url(url: str) -> str:
    raw = (url or "").strip()
    if not raw:
        return ""
    parsed = urllib.parse.urlparse(raw if re.match(r"^https?://", raw, re.I) else "https://" + raw)
    host = (parsed.hostname or "").lower()
    path = re.sub(r"/+", "/", parsed.path or "/")
    if path != "/":
        path = path.rstrip("/")

    query = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
    noisy_prefixes = ("utm_", "__cft__", "__tn__", "fbclid", "igsh", "si")
    filtered_query = [
        (key, value)
        for key, value in query
        if not any(key == prefix or key.startswith(prefix) for prefix in noisy_prefixes)
    ]
    return urllib.parse.urlunparse(
        (
            parsed.scheme or "https",
            host,
            path,
            "",
            urllib.parse.urlencode(filtered_query),
            "",
        )
    )


def extract_social_post_id(platform: str, url: str) -> str:
    normalized = normalize_candidate_url(url)
    if not normalized:
        return ""

    try:
        parsed = urllib.parse.urlparse(normalized)
    except ValueError:
        return ""

    query = urllib.parse.parse_qs(parsed.query)
    path = parsed.path or ""
    platform = (platform or "").lower()

    if platform == "facebook":
        for key in ("story_fbid", "fbid", "id"):
            values = query.get(key)
            if values and values[0]:
                return _safe_id(values[0])
        patterns = (
            r"/groups/[^/]+/(?:posts|permalink)/([^/?#]+)",
            r"/posts/([^/?#]+)",
            r"/permalink/([^/?#]+)",
            r"/videos/([^/?#]+)",
            r"/reel/([^/?#]+)",
            r"/share/[prv]/([^/?#]+)",
            r"/share/([^/?#]+)",
            r"/stories/[^/]+/([^/?#]+)",
        )
        return _first_match(path, patterns)

    if platform == "instagram":
        patterns = (
            r"/(?:p|reel|tv)/([^/?#]+)",
            r"/stories/[^/]+/([^/?#]+)",
        )
        return _first_match(path, patterns)

    if platform == "youtube":
        if parsed.hostname == "youtu.be":
            parts = [part for part in path.split("/") if part]
            return _safe_id(parts[0]) if parts else ""
        values = query.get("v")
        if values and values[0]:
            return _safe_id(values[0])
        return _first_match(path, (r"/shorts/([^/?#]+)", r"/embed/([^/?#]+)"))

    if platform == "tiktok":
        return _first_match(path, (r"/video/([^/?#]+)",))

    if platform == "threads":
        return _first_match(path, (r"/post/([^/?#]+)", r"/t/([^/?#]+)"))

    if platform == "douyin":
        return _first_match(path, (r"/video/([^/?#]+)", r"/note/([^/?#]+)"))

    return ""


def normalize_candidate(platform: str, candidate: dict | str) -> dict:
    if isinstance(candidate, str):
        value = {"url": candidate}
    else:
        value = dict(candidate)

    url = normalize_candidate_url(str(value.get("url") or value.get("post_url") or ""))
    value["url"] = url
    post_id = str(value.get("post_id") or "").strip()
    if not post_id:
        post_id = extract_social_post_id(platform, url)
    if not post_id and url:
        post_id = post_hash_id(url, prefix="url_hash")
    value["post_id"] = post_id
    value["history_id"] = f"{platform}:{post_id}" if post_id else ""
    return value


def candidate_history_keys(platform: str, candidate: dict) -> set[str]:
    normalized = normalize_candidate(platform, candidate)
    keys = set()
    post_id = normalized.get("post_id")
    url = normalized.get("url")
    if post_id:
        keys.add(str(post_id))
        keys.add(f"{platform}:{post_id}")
    if url:
        keys.add(str(url))
        keys.add(f"{platform}:{url}")
    return keys


def history_has_candidate(
    platform: str, candidate: dict, history_ids: Iterable[str] | None = None
) -> bool:
    if isinstance(history_ids, (set, frozenset)):
        return not history_ids.isdisjoint(candidate_history_keys(platform, candidate))
    history = set(history_ids) if history_ids is not None else history_ids_from_env()
    return bool(candidate_history_keys(platform, candidate) & history)


def _candidate_published_at_utc(platform: str, candidate: dict) -> datetime | None:
    """Parse candidate publication timestamp (or decode TikTok 64-bit snowflake post_id)."""
    raw = candidate.get("published_at")
    if isinstance(raw, datetime):
        return raw.astimezone(UTC) if raw.tzinfo else raw.replace(tzinfo=UTC)
    if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw > 1_000_000_000:
        try:
            return datetime.fromtimestamp(float(raw), tz=UTC)
        except (OverflowError, OSError, ValueError):
            return None
    if isinstance(raw, str) and raw.strip():
        text = raw.strip()
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        try:
            if len(text) == 10 and text[4] == "-" and text[7] == "-":
                return datetime.strptime(text, "%Y-%m-%d").replace(tzinfo=UTC)
            parsed = datetime.fromisoformat(text)
            return parsed.astimezone(UTC) if parsed.tzinfo else parsed.replace(tzinfo=UTC)
        except ValueError:
            pass
    if (platform or "").strip().lower() == "tiktok":
        pid = str(candidate.get("post_id") or "").strip()
        if pid.isdigit():
            try:
                epoch_sec = int(pid) >> 32
                if 1451606400 <= epoch_sec <= 2051222400:
                    return datetime.fromtimestamp(epoch_sec, tz=UTC)
            except (OverflowError, OSError, ValueError):
                pass
    return None


def filter_new_candidates(
    platform: str,
    candidates: Iterable[dict | str],
    history_ids: Iterable[str] | None = None,
    limit: int = 5,
    *,
    min_post_age_hours: float = 0.0,
    now: datetime | None = None,
) -> tuple[list[dict], list[dict]]:
    history = set(history_ids) if history_ids is not None else history_ids_from_env()
    seen_keys: set[str] = set()
    fresh: list[dict] = []
    skipped: list[dict] = []
    history_skipped_count = 0
    min_age = max(0.0, float(min_post_age_hours or 0.0))
    ref_now = (
        (now.astimezone(UTC) if now.tzinfo else now.replace(tzinfo=UTC))
        if now
        else datetime.now(UTC)
    )

    for raw_candidate in candidates:
        candidate = normalize_candidate(platform, raw_candidate)
        if not candidate.get("url"):
            continue

        identity = candidate.get("post_id") or candidate.get("url")
        if identity in seen_keys or candidate.get("url") in seen_keys:
            continue
        seen_keys.add(str(identity))
        seen_keys.add(str(candidate.get("url")))

        # Immature posts (< min_post_age_hours) on profile crawls are deferred without
        # consuming the mature post limit and without being recorded in Sent_History.
        if min_age > 0.0 and not candidate.get("is_single_post"):
            pub_dt = _candidate_published_at_utc(platform, candidate)
            if pub_dt is not None:
                age_hours = (ref_now - pub_dt).total_seconds() / 3600.0
                if 0.0 <= age_hours < min_age:
                    candidate["skip_reason"] = "too_fresh"
                    candidate["age_hours"] = round(age_hours, 2)
                    skipped.append(candidate)
                    continue

        if len(fresh) + history_skipped_count >= limit:
            break

        if history_has_candidate(platform, candidate, history):
            candidate["skip_reason"] = "history"
            history_skipped_count += 1
            skipped.append(candidate)
        else:
            fresh.append(candidate)

    return fresh, skipped


def print_ingestion_plan(
    platform: str,
    candidates: list[dict],
    fresh: list[dict],
    skipped: list[dict],
    *,
    baseline_report: dict | None = None,
) -> None:
    history_skipped = sum(1 for item in skipped if item.get("skip_reason", "history") == "history")
    too_fresh_skipped = sum(1 for item in skipped if item.get("skip_reason") == "too_fresh")
    below_baseline_skipped = sum(
        1 for item in skipped if item.get("skip_reason") == "below_baseline"
    )
    below_likes_floor_skipped = sum(
        1 for item in skipped if item.get("skip_reason") == "below_likes_floor"
    )
    below_views_floor_skipped = sum(
        1 for item in skipped if item.get("skip_reason") == "below_views_floor"
    )
    ads_suspect_skipped = sum(
        1 for item in skipped if item.get("skip_reason") == "disharmony_ads_suspect"
    )
    clickbait_skipped = sum(
        1 for item in skipped if item.get("skip_reason") == "empty_reach_clickbait"
    )
    short_low_depth_skipped = sum(
        1 for item in skipped if item.get("skip_reason") == "short_low_depth"
    )
    caption_triage_skipped = sum(
        1 for item in skipped if item.get("skip_reason") == "caption_triage_skip"
    )
    outside_window_skipped = sum(
        1 for item in skipped if item.get("skip_reason") == "outside_window"
    )
    print("\n===== SCAN & DEDUPE =====\n")
    print(f"{platform}: scanned {len(candidates)} latest link(s).")
    if isinstance(baseline_report, dict) and baseline_report.get("baseline_available"):
        metric = baseline_report.get("metric", "views")
        med = baseline_report.get("baseline_median")
        thresh = baseline_report.get("threshold")
        ratio_pct = round(float(baseline_report.get("min_ratio") or 0.8) * 100)
        sample_n = int(baseline_report.get("baseline_sample_count") or 0)
        fallback_note = (
            " (low-freq fallback)" if baseline_report.get("used_low_freq_fallback") else ""
        )
        print(
            f"Channel baseline ({metric}, {sample_n} mature{fallback_note}): "
            f"median={med}, threshold={thresh} ({ratio_pct}%)"
        )
    print(f"Skipped from history: {history_skipped}")
    if too_fresh_skipped > 0:
        print(f"Deferred too fresh (awaiting metric stability): {too_fresh_skipped}")
    if below_baseline_skipped > 0:
        print(f"Skipped below channel baseline (flop): {below_baseline_skipped}")
    if below_likes_floor_skipped > 0:
        print(f"Skipped below platform likes floor (flop): {below_likes_floor_skipped}")
    if below_views_floor_skipped > 0:
        print(f"Skipped below platform views floor (flop): {below_views_floor_skipped}")
    if ads_suspect_skipped > 0:
        print(f"Skipped suspected paid-boost / ads disharmony: {ads_suspect_skipped}")
    if clickbait_skipped > 0:
        print(f"Skipped empty-reach clickbait: {clickbait_skipped}")
    if short_low_depth_skipped > 0:
        print(f"Skipped short low-depth clip: {short_low_depth_skipped}")
    if caption_triage_skipped > 0:
        print(f"Skipped by pre-download caption triage: {caption_triage_skipped}")
    if outside_window_skipped > 0:
        print(f"Skipped outside window: {outside_window_skipped}")
    print(f"To crawl in detail: {len(fresh)}")
    if not fresh:
        print("\n===== NO NEW TARGETS =====\n")
        print(
            "All scanned links are already in Sent_History/Warehouse, below channel baseline, "
            "still too fresh for metric stability, or no valid links were found."
        )
    if fresh:
        print("\n===== TARGET URLS =====\n")
        for candidate in fresh:
            kind = candidate.get("kind") or "post"
            print(f"- [{kind}] {candidate.get('history_id')}: {candidate.get('url')}")


def _safe_id(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", str(value or "")).strip("._")[:120]


def _first_match(path: str, patterns: Iterable[str]) -> str:
    for pattern in patterns:
        match = re.search(pattern, path)
        if match:
            return _safe_id(match.group(1))
    return ""
