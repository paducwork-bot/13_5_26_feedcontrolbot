from __future__ import annotations

import datetime
import hashlib
import json
import re
import urllib.parse
from pathlib import Path


def sanitize_path_part(value: str, fallback: str = "unknown") -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_.-]+", "_", str(value or "")).strip("._")
    return cleaned[:120] or fallback


def profile_key_from_url(url: str, fallback: str = "profile") -> str:
    try:
        parsed = urllib.parse.urlparse(
            url if re.match(r"^https?://", url or "", re.I) else f"https://{url}"
        )
    except ValueError:
        return sanitize_path_part(fallback)

    host = (parsed.hostname or "").lower().removeprefix("www.")
    parts = [part for part in (parsed.path or "").split("/") if part]

    if host.endswith("tiktok.com") and parts:
        return sanitize_path_part(parts[0].lstrip("@"), fallback)
    if host.endswith("douyin.com") or host.endswith("iesdouyin.com"):
        if len(parts) >= 2 and parts[0].lower() == "user":
            return sanitize_path_part(parts[1], fallback)
        if len(parts) >= 2 and parts[0].lower() in {"video", "note"}:
            return sanitize_path_part(parts[1], fallback)
        if parts:
            return sanitize_path_part(parts[0], fallback)
    if host.endswith("instagram.com"):
        if parts and parts[0].lower() == "stories" and len(parts) > 1:
            return sanitize_path_part(parts[1], fallback)
        if parts:
            return sanitize_path_part(parts[0], fallback)
    if host.endswith("facebook.com") or host in {"fb.com", "fb.watch"}:
        query = urllib.parse.parse_qs(parsed.query)
        if parsed.path.rstrip("/") == "/profile.php" and query.get("id"):
            return sanitize_path_part(query["id"][0], fallback)
        if parts:
            return sanitize_path_part(parts[0], fallback)
    if host.endswith("youtube.com") or host.endswith("youtube-nocookie.com"):
        if parts and parts[0].startswith("@"):
            return sanitize_path_part(parts[0].lstrip("@"), fallback)
        if len(parts) >= 2 and parts[0].lower() in {"channel", "c", "user"}:
            return sanitize_path_part(parts[1], fallback)
        if parts:
            return sanitize_path_part(parts[-1], fallback)
    if host == "youtu.be" and parts:
        return sanitize_path_part(parts[0], fallback)

    return sanitize_path_part(host or fallback, fallback)


def post_hash_id(text: str, prefix: str = "post_hash") -> str:
    digest = hashlib.sha1((text or "").encode("utf-8")).hexdigest()[:16]
    return f"{prefix}_{digest}"


def social_profile_dir(base_dir: str | Path, platform: str, profile_url: str) -> Path:
    return (
        Path(base_dir)
        / sanitize_path_part(platform, "social")
        / profile_key_from_url(profile_url)
    )


def post_output_dir(base_dir: str | Path, platform: str, profile_url: str, post_id: str) -> Path:
    output_dir = social_profile_dir(base_dir, platform, profile_url) / sanitize_path_part(
        post_id,
        "unknown_post",
    )
    output_dir.mkdir(parents=True, exist_ok=True)
    return output_dir


def failed_output_dir(
    base_dir: str | Path,
    platform: str,
    profile_url: str,
    reason: str,
    post_id: str = "",
) -> Path:
    stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
    folder_name = (
        f"{sanitize_path_part(post_id)}__failed_{sanitize_path_part(reason, 'debug')}_{stamp}"
        if post_id
        else f"unknown_post__failed_{sanitize_path_part(reason, 'debug')}_{stamp}"
    )
    output_dir = social_profile_dir(base_dir, platform, profile_url) / folder_name
    output_dir.mkdir(parents=True, exist_ok=True)
    return output_dir


def write_crawl_marker(
    output_dir: str | Path,
    platform: str,
    profile_url: str,
    post_id: str,
    status: str = "crawled",
) -> Path:
    path = Path(output_dir) / "crawl_status.json"
    payload = {
        "platform": platform,
        "profile_url": profile_url,
        "post_id": post_id,
        "history_id": f"{platform}:{post_id}",
        "status": status,
        "updated_at": datetime.datetime.now().isoformat(timespec="seconds"),
    }
    path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return path
