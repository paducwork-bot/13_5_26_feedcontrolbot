from __future__ import annotations

import re
import urllib.parse


SUPPORTED_SOCIAL_LABEL = "TikTok, Douyin, YouTube, Bilibili"
ACTIVE_SOCIAL_PLATFORMS = {"tiktok", "douyin", "youtube", "bilibili"}
SUPPORTED_SOCIAL_PLATFORMS = {
    "facebook",
    "youtube",
    "tiktok",
    "instagram",
    "threads",
    "douyin",
    "bilibili",
}


def host_matches(host: str, domains: set[str]) -> bool:
    host = (host or "").lower().lstrip(".")
    return any(host == domain or host.endswith("." + domain) for domain in domains)


def normalize_social_url(value: str) -> str:
    raw = (value or "").strip()
    if not raw:
        return ""
    parsed = urllib.parse.urlparse(
        raw if re.match(r"^https?://", raw, re.I) else "https://" + raw
    )
    host = (parsed.hostname or "").lower()
    path = re.sub(r"/+", "/", parsed.path or "/")
    if path != "/":
        path = path.rstrip("/")
    return urllib.parse.urlunparse(
        (parsed.scheme or "https", host, path, "", parsed.query, "")
    )


def classify_social_url(value: str) -> str:
    normalized = normalize_social_url(value)
    if not normalized:
        return ""
    try:
        host = urllib.parse.urlparse(normalized).hostname or ""
    except ValueError:
        return ""

    if host_matches(host, {"facebook.com", "fb.com", "fb.watch"}):
        return "facebook"
    if host_matches(host, {"youtube.com", "youtu.be", "youtube-nocookie.com"}):
        return "youtube"
    if host_matches(host, {"tiktok.com"}):
        return "tiktok"
    if host_matches(host, {"instagram.com"}):
        return "instagram"
    if host_matches(host, {"threads.net", "threads.com"}):
        return "threads"
    if host_matches(host, {"bilibili.com", "b23.tv"}):
        return "bilibili"
    if host_matches(host, {"douyin.com", "iesdouyin.com"}):
        return "douyin"
    return ""


def is_active_social_platform(platform: str) -> bool:
    return platform in ACTIVE_SOCIAL_PLATFORMS


def validate_supported_social_url(value: str) -> tuple[str, str]:
    normalized = normalize_social_url(value)
    platform = classify_social_url(normalized)
    if not platform:
        raise ValueError(
            f"Link chua duoc thiet lap. Hien chi ho tro cac loai social: {SUPPORTED_SOCIAL_LABEL}."
        )
    if not is_active_social_platform(platform):
        raise ValueError(f"Nguon nay dang tam dong. Hien chi chay nguon: {SUPPORTED_SOCIAL_LABEL}.")
    return platform, normalized


def is_instagram_story_url(value: str) -> bool:
    try:
        path_parts = [part for part in urllib.parse.urlparse(value).path.split("/") if part]
    except ValueError:
        return False
    return bool(path_parts and path_parts[0].lower() == "stories")
