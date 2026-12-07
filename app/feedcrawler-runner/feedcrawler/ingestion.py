from __future__ import annotations

import json
import os
import re
import urllib.parse
from collections.abc import Iterable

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
    history = set(history_ids) if history_ids is not None else history_ids_from_env()
    return bool(candidate_history_keys(platform, candidate) & history)


def filter_new_candidates(
    platform: str,
    candidates: Iterable[dict | str],
    history_ids: Iterable[str] | None = None,
    limit: int = 5,
) -> tuple[list[dict], list[dict]]:
    history = set(history_ids) if history_ids is not None else history_ids_from_env()
    seen_keys: set[str] = set()
    fresh: list[dict] = []
    skipped: list[dict] = []

    for raw_candidate in candidates:
        candidate = normalize_candidate(platform, raw_candidate)
        if not candidate.get("url"):
            continue

        identity = candidate.get("post_id") or candidate.get("url")
        if identity in seen_keys or candidate.get("url") in seen_keys:
            continue
        seen_keys.add(str(identity))
        seen_keys.add(str(candidate.get("url")))

        if len(fresh) + len(skipped) >= limit:
            break

        if history_has_candidate(platform, candidate, history):
            candidate["skip_reason"] = "history"
            skipped.append(candidate)
        else:
            fresh.append(candidate)

    return fresh, skipped


def print_ingestion_plan(
    platform: str, candidates: list[dict], fresh: list[dict], skipped: list[dict]
) -> None:
    print("\n===== SCAN & DEDUPE =====\n")
    print(f"{platform}: scanned {len(candidates)} latest link(s).")
    print(f"Skipped from history: {len(skipped)}")
    print(f"To crawl in detail: {len(fresh)}")
    if not fresh:
        print("\n===== NO NEW TARGETS =====\n")
        print(
            "All scanned links are already in Sent_History/Crawled_Links "
            "or no valid links were found."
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
