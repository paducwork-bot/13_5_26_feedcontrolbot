#!/usr/bin/env python3

from __future__ import annotations

import asyncio
import concurrent.futures
import datetime
import hashlib
import html
import json
import logging
import mimetypes
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

try:
    from prefect import flow, get_run_logger, task
except ModuleNotFoundError:
    def _identity_decorator(func=None, **_kwargs):
        if func is None:
            return lambda wrapped: wrapped
        return func

    flow = _identity_decorator
    task = _identity_decorator

    def get_run_logger():
        return logging.getLogger("feedcrawler.prefect_fallback")

try:
    from telegram import Bot, InputMediaPhoto, InputMediaVideo
    from telegram.error import RetryAfter, TimedOut, NetworkError
except ModuleNotFoundError:
    Bot = None
    InputMediaPhoto = None
    InputMediaVideo = None

    class RetryAfter(Exception):
        retry_after = 0

    class TimedOut(Exception):
        pass

    class NetworkError(Exception):
        pass

from feedcrawler.paths import profile_key_from_url, sanitize_path_part


PROJECT_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(
    os.environ.get(
        "DATA_DIR",
        str(PROJECT_DIR / "data"),
    )
).resolve()
LOG_PATH = Path(
    os.environ.get(
        "FEEDCONTROLBOT_LOG_PATH",
        str(PROJECT_DIR / "logs" / "feedcrawler-runner.log"),
    )
)
VIDEO_EXTENSIONS = {".mp4", ".mov", ".m4v", ".webm"}
IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
MEDIA_EXTENSIONS = VIDEO_EXTENSIONS | IMAGE_EXTENSIONS
TELEGRAM_MAX_MEDIA_FILES = int(os.environ.get("TELEGRAM_MAX_MEDIA_FILES", "10") or "10")
TELEGRAM_ITEM_TIMEOUT_SECONDS = int(os.environ.get("TELEGRAM_ITEM_TIMEOUT_SECONDS", "1200") or "1200")
SUPPORTED_SOCIAL_LABEL = "Facebook, YouTube, TikTok, Instagram, Threads, Douyin"
CRAWLER_TIMEOUT_SECONDS = int(os.environ.get("CRAWLER_TIMEOUT_SECONDS", "180") or "180")
CRAWLER_MAX_PARALLEL = max(1, int(os.environ.get("CRAWLER_MAX_PARALLEL", "1") or "1"))
CRAWLER_DEBUG_PORT_BASE = int(os.environ.get("CRAWLER_DEBUG_PORT_BASE", "9300") or "9300")
CRAWLER_DEBUG = os.environ.get("CRAWLER_DEBUG", "").strip().lower() in {
    "1",
    "true",
    "yes",
    "y",
    "on",
}
NO_CONTENT_MARKERS = {
    "(khong co mo ta)",
    "(không có mô tả)",
    "(khong co caption)",
    "(không có caption)",
}


def load_env_file(path: Path) -> None:
    if not path.exists():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip("\"'")
        if key and key not in os.environ:
            os.environ[key] = value


load_env_file(PROJECT_DIR / ".env")


def configure_file_logging() -> None:
    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    root_logger = logging.getLogger()
    existing = [
        handler for handler in root_logger.handlers
        if isinstance(handler, logging.FileHandler) and handler.baseFilename == str(LOG_PATH)
    ]
    if existing:
        return
    handler = logging.FileHandler(LOG_PATH, encoding="utf-8")
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    root_logger.addHandler(handler)
    root_logger.setLevel(logging.INFO)


def required_env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"Missing required env: {name}")
    return value


def api_request(method: str, path: str, payload: dict | None = None):
    base_url = required_env("CLOUDFLARE_API_URL").rstrip("/")
    secret = required_env("INTERNAL_API_SECRET")
    data = None
    headers = {
        "x-api-secret": secret,
        "user-agent": "feedcontrolbot-mac-runner/1.0",
        "accept": "application/json",
    }
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["content-type"] = "application/json"
    request = urllib.request.Request(f"{base_url}{path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.loads(response.read().decode("utf-8"))


def host_matches(host: str, domains: set[str]) -> bool:
    host = (host or "").lower().lstrip(".")
    return any(host == domain or host.endswith("." + domain) for domain in domains)


def classify_social_url(value: str) -> str:
    raw = (value or "").strip()
    if not raw:
        return ""
    try:
        parsed = urllib.parse.urlparse(
            raw if raw.lower().startswith(("http://", "https://")) else f"https://{raw}"
        )
    except ValueError:
        return ""
    host = parsed.hostname or ""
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
    if host_matches(host, {"douyin.com", "iesdouyin.com"}):
        return "douyin"
    return ""


@task
def fetch_cloud_data():
    targets = api_request("GET", "/api/targets")
    history = set(api_request("GET", "/api/history"))
    return {"targets": targets, "history": sorted(history)}


def parse_output_dirs(stdout: str) -> list[Path]:
    lines = [line.strip() for line in stdout.splitlines()]
    output_dirs = []
    for index, line in enumerate(lines):
        if line == "===== OUTPUT FOLDER =====":
            for candidate in lines[index + 1 : index + 5]:
                if candidate:
                    output_dirs.append(Path(candidate))
                    break
    return output_dirs


def expand_output_dirs(output_dirs: list[Path]) -> list[Path]:
    expanded = []
    seen = set()
    for output_dir in output_dirs:
        direct_status = output_dir / "crawl_status.json"
        if direct_status.exists():
            candidates = [output_dir]
        elif output_dir.exists():
            candidates = sorted(
                {path.parent for path in output_dir.rglob("crawl_status.json")},
                key=lambda path: path.stat().st_mtime,
            )
            if not candidates:
                candidates = [output_dir]
        else:
            candidates = [output_dir]

        for candidate in candidates:
            key = str(candidate)
            if key in seen:
                continue
            seen.add(key)
            expanded.append(candidate)
    return expanded


def read_post_text(output_dir: Path) -> str:
    content_path = output_dir / "content.txt"
    if content_path.exists():
        return content_path.read_text(encoding="utf-8").strip()
    nested = [
        path.read_text(encoding="utf-8").strip()
        for path in sorted(output_dir.rglob("content.txt"))
        if path.is_file()
    ]
    return "\n\n".join(text for text in nested if text)


def read_metadata_file(output_dir: Path) -> dict[str, str]:
    metadata_path = output_dir / "metadata.txt"
    metadata = {}
    if not metadata_path.exists():
        return metadata

    for raw_line in metadata_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line in {"Download candidates:", "Files:"}:
            if line in {"Download candidates:", "Files:"}:
                break
            continue
        if ":" not in line:
            continue
        key, value = line.split(":", 1)
        normalized_key = re.sub(r"[^a-z0-9]+", "_", key.strip().lower()).strip("_")
        metadata[normalized_key] = value.strip()
    return metadata


def strip_source_lines(text: str) -> tuple[str, dict[str, str]]:
    source = {}
    content_lines = []
    for raw_line in (text or "").splitlines():
        line = raw_line.strip()
        match = re.match(r"^(Post URL|Video URL|Shared post|Profile URL|Channel URL):\s*(.+)$", line, re.I)
        if match:
            key = re.sub(r"[^a-z0-9]+", "_", match.group(1).strip().lower()).strip("_")
            source[key] = match.group(2).strip()
            continue
        content_lines.append(raw_line.rstrip())

    content = "\n".join(content_lines).strip()
    if content.strip().lower() in NO_CONTENT_MARKERS:
        content = ""
    return content, source


def choose_first_value(*values: str) -> str:
    for value in values:
        text = str(value or "").strip()
        if text:
            return text
    return ""


def profile_name_from_url(profile_url: str) -> str:
    key = profile_key_from_url(profile_url)
    return key.lstrip("@") or "profile"


def build_post_record(output_dir: Path, target: dict, platform: str, text: str) -> dict[str, str]:
    metadata = read_metadata_file(output_dir)
    content, inline_source = strip_source_lines(text)
    profile_url = choose_first_value(
        metadata.get("channel_url"),
        metadata.get("profile_url"),
        target.get("profile_url", ""),
    )
    post_url = choose_first_value(
        metadata.get("video_url"),
        inline_source.get("video_url"),
        inline_source.get("post_url"),
        target.get("post_url", ""),
    )
    profile_name = choose_first_value(
        metadata.get("profile_name"),
        metadata.get("channel"),
        metadata.get("author"),
        target.get("profile_name", ""),
        profile_name_from_url(profile_url),
        target.get("topic_name", ""),
    )
    title = metadata.get("title", "") if platform == "youtube" else ""
    return {
        "platform": platform,
        "content": content,
        "title": title,
        "post_url": post_url,
        "profile_url": profile_url,
        "profile_name": profile_name,
        "shared_post_url": inline_source.get("shared_post", ""),
    }


def read_crawl_status(output_dir: Path) -> dict:
    direct_path = output_dir / "crawl_status.json"
    candidates = [direct_path] if direct_path.exists() else []
    if not candidates and output_dir.exists():
        candidates = sorted(
            output_dir.rglob("crawl_status.json"),
            key=lambda path: path.stat().st_mtime,
            reverse=True,
        )
    if not candidates:
        return {}
    try:
        return json.loads(candidates[0].read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}


def iter_post_media(output_dir: Path) -> list[Path]:
    if not output_dir.exists():
        return []
    paths = sorted(
        path
        for path in output_dir.rglob("*")
        if path.is_file() and path.suffix.lower() in MEDIA_EXTENSIONS
    )
    seen = set()
    unique_paths = []
    for path in paths:
        fingerprint = media_file_fingerprint(path)
        if fingerprint in seen:
            continue
        seen.add(fingerprint)
        unique_paths.append(path)
    return unique_paths


def media_file_fingerprint(path: Path) -> tuple[str, int, str]:
    digest = hashlib.sha1()
    try:
        stat = path.stat()
        with path.open("rb") as file:
            for chunk in iter(lambda: file.read(1024 * 1024), b""):
                digest.update(chunk)
        return (media_type_for_path(path), stat.st_size, digest.hexdigest())
    except OSError:
        return (media_type_for_path(path), -1, str(path))


def telegram_message_ids_from_result(result) -> list[int]:
    if result is None:
        return []
    if isinstance(result, (list, tuple)):
        ids = []
        for item in result:
            ids.extend(telegram_message_ids_from_result(item))
        return ids

    for attribute in ("message_id", "id"):
        value = getattr(result, attribute, None)
        if value is None:
            continue
        try:
            return [int(value)]
        except (TypeError, ValueError):
            return []
    return []


def build_sync_record(
    item: dict,
    status: str,
    telegram_message_ids: list[int] | None = None,
    error: str = "",
) -> dict:
    return {
        "video_id": item["video_id"],
        "profile_url": item.get("profile_url", ""),
        "topic_name": item.get("topic_name", ""),
        "thread_id": int(item.get("thread_id") or 0),
        "platform": item.get("platform", ""),
        "post_url": item.get("post_url", ""),
        "status": status,
        "telegram_message_ids": telegram_message_ids or [],
        "error": error[:1000],
    }


def local_timestamp() -> str:
    return datetime.datetime.now().astimezone().isoformat(timespec="seconds")


def parse_scan_dedupe_summary(stdout: str) -> dict:
    summary = {
        "scanned": None,
        "skipped_history": None,
        "fresh": None,
        "no_new_targets": "===== NO NEW TARGETS =====" in (stdout or ""),
        "target_urls": [],
    }
    in_targets = False
    for raw_line in (stdout or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        match = re.match(r"^[A-Za-z0-9_-]+:\s+quet duoc\s+(\d+)\s+link moi nhat\.", line)
        if match:
            summary["scanned"] = int(match.group(1))
            continue
        match = re.match(r"^Bo qua do history:\s+(\d+)$", line)
        if match:
            summary["skipped_history"] = int(match.group(1))
            continue
        match = re.match(r"^Can crawl chi tiet:\s+(\d+)$", line)
        if match:
            summary["fresh"] = int(match.group(1))
            continue
        if line == "===== TARGET URLS =====":
            in_targets = True
            continue
        if in_targets:
            if line.startswith("====="):
                in_targets = False
                continue
            if line.startswith("- "):
                summary["target_urls"].append(line[2:])
    return summary


def port_available(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind(("127.0.0.1", int(port)))
        except OSError:
            return False
    return True


def allocate_debug_ports(count: int, base_port: int) -> list[int]:
    ports = []
    candidate = int(base_port)
    while len(ports) < count:
        if port_available(candidate):
            ports.append(candidate)
        candidate += 1
    return ports


def crawler_command(profile_url: str, debug_port: int | None = None) -> list[str]:
    command = [
        "nice",
        "-n",
        "15",
        sys.executable,
        str(PROJECT_DIR / "get_first_social_post.py"),
        "--url",
        profile_url,
        "--no-telegram",
        "--timeout-seconds",
        str(CRAWLER_TIMEOUT_SECONDS),
    ]
    if debug_port is not None:
        command.extend(["--debug-port", str(debug_port)])
    if CRAWLER_DEBUG:
        command.append("--debug")
    return command


def summarize_output_dir(output_dir: Path) -> dict:
    crawl_status = read_crawl_status(output_dir)
    metadata = read_metadata_file(output_dir)
    content = read_post_text(output_dir)
    media_paths = iter_post_media(output_dir)
    media_bytes = 0
    media_extensions: dict[str, int] = {}
    for path in media_paths:
        try:
            media_bytes += path.stat().st_size
        except OSError:
            pass
        suffix = path.suffix.lower() or "(none)"
        media_extensions[suffix] = media_extensions.get(suffix, 0) + 1
    return {
        "path": str(output_dir),
        "exists": output_dir.exists(),
        "crawl_status": crawl_status,
        "metadata_keys": sorted(metadata.keys()),
        "post_url": choose_first_value(metadata.get("video_url"), metadata.get("post_url")),
        "content_chars": len(content),
        "content_preview": content[:500],
        "media_count": len(media_paths),
        "media_bytes": media_bytes,
        "media_extensions": media_extensions,
        "media_paths": [str(path) for path in media_paths],
    }


def write_report_text(report_dir: Path, stem: str, suffix: str, text: str) -> str:
    if not text:
        return ""
    path = report_dir / f"{stem}.{suffix}.log"
    path.write_text(text, encoding="utf-8", errors="replace")
    return str(path)


def subprocess_output_text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    return str(value)


def report_stem_for_target(index: int, platform: str, profile_url: str) -> str:
    profile_key = sanitize_path_part(profile_key_from_url(profile_url), "profile")
    return f"{index + 1:03d}_{sanitize_path_part(platform, 'unknown')}_{profile_key}"


def run_crawler_target(
    target: dict,
    history: set[str],
    index: int,
    debug_port: int | None,
    report_dir: Path,
) -> dict:
    profile_url = target["profile_url"]
    platform = target.get("platform") or classify_social_url(profile_url)
    record = {
        "index": index,
        "profile_url": profile_url,
        "topic_name": target.get("topic_name", ""),
        "thread_id": target.get("thread_id", ""),
        "platform": platform,
        "debug_port": debug_port,
        "started_at": local_timestamp(),
        "finished_at": "",
        "duration_seconds": 0.0,
        "returncode": None,
        "timed_out": False,
        "unsupported": False,
        "scan": {},
        "output_dirs": [],
        "items": [],
        "stdout_path": "",
        "stderr_path": "",
        "stdout_tail": "",
        "stderr_tail": "",
        "error": "",
    }
    start = time.monotonic()

    if not platform:
        record["unsupported"] = True
        record["error"] = f"Unsupported link. Supported: {SUPPORTED_SOCIAL_LABEL}"
        record["finished_at"] = local_timestamp()
        return record

    command = crawler_command(profile_url, debug_port=debug_port)
    record["command"] = command
    env = os.environ.copy()
    env["SOCIAL_PROFILE_URL"] = profile_url
    env["DATA_DIR"] = str(DATA_DIR)
    env["TELEGRAM_SEND_MEDIA"] = "false"
    env["CRAWLER_HISTORY_IDS"] = "\n".join(sorted(history))

    stdout = ""
    stderr = ""
    try:
        completed = subprocess.run(
            command,
            cwd=PROJECT_DIR,
            env=env,
            text=True,
            capture_output=True,
            timeout=CRAWLER_TIMEOUT_SECONDS + 30,
        )
        stdout = completed.stdout or ""
        stderr = completed.stderr or ""
        record["returncode"] = completed.returncode
    except subprocess.TimeoutExpired as error:
        stdout = subprocess_output_text(error.stdout)
        stderr = subprocess_output_text(error.stderr)
        record["timed_out"] = True
        record["returncode"] = 124
        record["error"] = (
            f"Crawler hard-timeout after {CRAWLER_TIMEOUT_SECONDS + 30} seconds"
        )

    stem = report_stem_for_target(index, platform, profile_url)
    record["stdout_path"] = write_report_text(report_dir, stem, "stdout", stdout)
    record["stderr_path"] = write_report_text(report_dir, stem, "stderr", stderr)
    record["stdout_tail"] = stdout[-4000:]
    record["stderr_tail"] = stderr[-4000:]
    record["scan"] = parse_scan_dedupe_summary(stdout)

    if record["returncode"] != 0:
        if not record["error"]:
            record["error"] = f"Crawler exit code {record['returncode']}"
        record["finished_at"] = local_timestamp()
        record["duration_seconds"] = round(time.monotonic() - start, 3)
        return record

    output_dirs = expand_output_dirs(parse_output_dirs(stdout))
    if not output_dirs:
        if "===== NO NEW TARGETS =====" in stdout:
            record["error"] = "No new targets after scan/dedupe"
        else:
            record["error"] = "Crawler did not report an output folder"
        record["finished_at"] = local_timestamp()
        record["duration_seconds"] = round(time.monotonic() - start, 3)
        return record

    for output_dir in output_dirs:
        record["output_dirs"].append(summarize_output_dir(output_dir))
        crawl_status = read_crawl_status(output_dir)
        item_platform = str(crawl_status.get("platform") or platform)
        item_profile_url = str(crawl_status.get("profile_url") or profile_url)
        post_id = str(crawl_status.get("post_id") or output_dir.name)
        history_key = str(crawl_status.get("history_id") or f"{item_platform}:{post_id}")
        if crawl_status.get("status") == "skipped_history":
            continue
        if history_key in history or post_id in history:
            continue
        text = read_post_text(output_dir)
        post_record = build_post_record(
            output_dir,
            {**target, "profile_url": item_profile_url},
            item_platform,
            text,
        )
        media_paths = [str(path) for path in iter_post_media(output_dir)]
        record["items"].append(
            {
                "video_id": history_key,
                "profile_url": item_profile_url,
                "topic_name": target["topic_name"],
                "thread_id": int(target["thread_id"]),
                "file_path": media_paths[0] if media_paths else "",
                "media_paths": media_paths,
                **post_record,
            }
        )

    record["finished_at"] = local_timestamp()
    record["duration_seconds"] = round(time.monotonic() - start, 3)
    return record


def write_crawl_report(report_dir: Path, records: list[dict], items: list[dict]) -> Path:
    report_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
    path = report_dir / f"crawl_run_{stamp}.json"
    payload = {
        "started_at": min((record["started_at"] for record in records), default=local_timestamp()),
        "finished_at": local_timestamp(),
        "max_parallel": CRAWLER_MAX_PARALLEL,
        "timeout_seconds": CRAWLER_TIMEOUT_SECONDS,
        "debug_enabled": CRAWLER_DEBUG,
        "debug_port_base": CRAWLER_DEBUG_PORT_BASE,
        "target_count": len(records),
        "item_count": len(items),
        "records": records,
    }
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return path


@task
def execute_crawler(cloud_data: dict):
    logger = get_run_logger()
    history = set(cloud_data["history"])
    results = []
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    report_dir = DATA_DIR / "_crawl_reports"
    report_dir.mkdir(parents=True, exist_ok=True)

    targets = list(cloud_data["targets"])
    worker_count = min(CRAWLER_MAX_PARALLEL, len(targets)) if targets else 0
    debug_ports: list[int | None] = [None] * len(targets)
    if worker_count > 1:
        allocated_ports = allocate_debug_ports(len(targets), CRAWLER_DEBUG_PORT_BASE)
        debug_ports = [int(port) for port in allocated_ports]
    logger.info(
        "Crawling %s target(s) with max_parallel=%s",
        len(targets),
        worker_count or CRAWLER_MAX_PARALLEL,
    )

    records: list[dict] = []
    if worker_count <= 1:
        for index, target in enumerate(targets):
            platform = target.get("platform") or classify_social_url(target["profile_url"])
            logger.info("Crawling %s link %s", platform or "unsupported", target["profile_url"])
            records.append(run_crawler_target(target, history, index, debug_ports[index], report_dir))
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=worker_count) as executor:
            futures = []
            for index, target in enumerate(targets):
                platform = target.get("platform") or classify_social_url(target["profile_url"])
                logger.info(
                    "Queueing %s link %s on debug port %s",
                    platform or "unsupported",
                    target["profile_url"],
                    debug_ports[index],
                )
                futures.append(
                    executor.submit(
                        run_crawler_target,
                        target,
                        history,
                        index,
                        debug_ports[index],
                        report_dir,
                    )
                )
            for future in concurrent.futures.as_completed(futures):
                records.append(future.result())

    for record in sorted(records, key=lambda item: item["index"]):
        if record.get("unsupported"):
            logger.warning("Skipping unsupported link %s", record["profile_url"])
        elif record.get("returncode") != 0:
            logger.warning(
                "Crawler failed for %s with exit code %s: %s",
                record["profile_url"],
                record.get("returncode"),
                record.get("error", ""),
            )
        elif record.get("error"):
            logger.info("%s: %s", record["profile_url"], record["error"])
        if record.get("stdout_tail"):
            logger.info(record["stdout_tail"])
        if record.get("stderr_tail"):
            logger.warning(record["stderr_tail"])
        results.extend(record.get("items", []))

    report_path = write_crawl_report(report_dir, sorted(records, key=lambda item: item["index"]), results)
    logger.info("Wrote crawl report: %s", report_path)
    return results


def split_telegram_text(text: str, limit: int = 3900) -> list[str]:
    text = (text or "").strip()
    if not text:
        return []

    chunks = []
    remaining = text
    while len(remaining) > limit:
        split_at = remaining.rfind("\n", 0, limit)
        if split_at < 1:
            split_at = remaining.rfind(" ", 0, limit)
        if split_at < 1:
            split_at = limit
        chunks.append(remaining[:split_at].strip())
        remaining = remaining[split_at:].strip()
    if remaining:
        chunks.append(remaining)
    return chunks


def split_caption_and_messages(text: str) -> tuple[str, list[str]]:
    chunks = split_telegram_text(text, limit=1024)
    if not chunks:
        return "", []
    return chunks[0], split_telegram_text("\n\n".join(chunks[1:]), limit=3900)


def media_type_for_path(path: Path) -> str:
    mime_type = mimetypes.guess_type(path.name)[0] or ""
    if mime_type.startswith("image/"):
        return "image"
    if mime_type.startswith("video/"):
        return "video"
    return "document"


def video_metadata_for_path(path: Path) -> dict[str, int]:
    if media_type_for_path(path) != "video" or not shutil.which("ffprobe"):
        return {}
    command = [
        "ffprobe",
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,duration:stream_tags=rotate:stream_side_data=rotation:format=duration",
        "-of",
        "json",
        str(path),
    ]
    try:
        completed = subprocess.run(
            command,
            text=True,
            capture_output=True,
            timeout=20,
            check=True,
        )
        payload = json.loads(completed.stdout or "{}")
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
        return {}

    streams = payload.get("streams") or []
    stream = streams[0] if streams else {}
    duration = stream.get("duration") or payload.get("format", {}).get("duration") or 0
    metadata = {
        "width": int(stream.get("width") or 0),
        "height": int(stream.get("height") or 0),
        "duration": int(round(float(duration))),
    }
    rotation = int(float(stream.get("tags", {}).get("rotate") or 0))
    for side_data in stream.get("side_data_list") or []:
        if "rotation" in side_data:
            rotation = int(float(side_data.get("rotation") or 0))
            break
    if abs(rotation) in {90, 270}:
        metadata["width"], metadata["height"] = metadata["height"], metadata["width"]
    return {key: value for key, value in metadata.items() if value > 0}


def optional_env(name: str) -> str:
    return os.environ.get(name, "").strip()


def telegram_upload_backend() -> str:
    backend = optional_env("TELEGRAM_UPLOAD_BACKEND").lower() or "auto"
    aliases = {
        "bot": "bot_api",
        "bot-api": "bot_api",
        "bot_api": "bot_api",
        "botapi": "bot_api",
        "mtproto": "mtproto",
        "pyrogram": "mtproto",
        "auto": "auto",
    }
    if backend not in aliases:
        raise RuntimeError(
            "TELEGRAM_UPLOAD_BACKEND phai la auto, pyrogram/mtproto, hoac bot_api."
        )

    normalized = aliases[backend]
    has_api_id = bool(optional_env("TELEGRAM_API_ID"))
    has_api_hash = bool(optional_env("TELEGRAM_API_HASH"))
    if has_api_id != has_api_hash:
        missing = "TELEGRAM_API_HASH" if has_api_id else "TELEGRAM_API_ID"
        raise RuntimeError(f"Thieu {missing} cho backend Pyrogram/MTProto.")
    if normalized == "auto":
        return "mtproto" if has_api_id and has_api_hash else "bot_api"
    return normalized


def parse_telegram_api_id() -> int:
    raw_value = required_env("TELEGRAM_API_ID")
    try:
        return int(raw_value)
    except ValueError as error:
        raise RuntimeError("TELEGRAM_API_ID phai la so nguyen lay tu my.telegram.org.") from error


def normalize_pyrogram_chat_id(chat_id: str) -> int | str:
    stripped = str(chat_id).strip()
    if stripped.lstrip("-").isdigit():
        return int(stripped)
    return stripped


def pyrogram_session_dir() -> Path:
    raw_dir = optional_env("PYROGRAM_SESSION_DIR") or ".pyrogram"
    path = Path(raw_dir).expanduser()
    if not path.is_absolute():
        path = PROJECT_DIR / path
    path.mkdir(parents=True, exist_ok=True)
    return path.resolve()


def create_pyrogram_client():
    try:
        from pyrogram import Client
        import pyrogram.utils as pyrogram_utils
    except ImportError as error:
        raise RuntimeError(
            "Chua cai Pyrogram/TgCrypto. Chay: python3 -m pip install -r requirements.txt"
        ) from error

    # Pyrogram 2.0 predates newer 64-bit supergroup/channel ids.
    pyrogram_utils.MIN_CHANNEL_ID = min(
        pyrogram_utils.MIN_CHANNEL_ID,
        -100999999999999,
    )

    session_name = optional_env("PYROGRAM_SESSION_NAME") or "feedcontrolbot_mtproto"
    session_string = optional_env("PYROGRAM_SESSION_STRING")
    client_kwargs = {
        "name": session_name,
        "api_id": parse_telegram_api_id(),
        "api_hash": required_env("TELEGRAM_API_HASH"),
        "workdir": str(pyrogram_session_dir()),
        "no_updates": True,
    }
    if session_string:
        client_kwargs["session_string"] = session_string
    else:
        client_kwargs["bot_token"] = required_env("BOT_TOKEN")
    return Client(**client_kwargs)


async def send_text_chunks(bot: Bot, chat_id: str, thread_id: int, chunks: list[str]):
    message_ids = []
    for chunk in chunks:
        result = await telegram_call_with_retry(
            lambda chunk=chunk: bot.send_message(
                chat_id=chat_id,
                message_thread_id=thread_id,
                text=chunk,
                parse_mode="HTML",
                disable_web_page_preview=False,
                read_timeout=180,
                write_timeout=180,
                connect_timeout=60,
            )
        )
        message_ids.extend(telegram_message_ids_from_result(result))
    return message_ids


async def telegram_call_with_retry(operation):
    for attempt in range(4):
        try:
            return await operation()
        except RetryAfter as error:
            await asyncio.sleep(int(error.retry_after) + 1)
        except (TimedOut, NetworkError):
            if attempt == 3:
                raise
            await asyncio.sleep(2 + attempt)


async def send_media_group_with_retry(
    bot: Bot,
    chat_id: str,
    thread_id: int,
    paths: list[Path],
    caption: str | None,
):
    for attempt in range(4):
        files = []
        try:
            media = []
            for index, path in enumerate(paths):
                file_obj = path.open("rb")
                files.append(file_obj)
                item_caption = caption if index == 0 else None
                if media_type_for_path(path) == "image":
                    media.append(
                        InputMediaPhoto(
                            media=file_obj,
                            caption=item_caption,
                            parse_mode="HTML" if item_caption else None,
                        )
                    )
                else:
                    metadata = video_metadata_for_path(path)
                    media.append(
                        InputMediaVideo(
                            media=file_obj,
                            caption=item_caption,
                            parse_mode="HTML" if item_caption else None,
                            duration=metadata.get("duration"),
                            width=metadata.get("width"),
                            height=metadata.get("height"),
                        )
                    )
            return await bot.send_media_group(
                chat_id=chat_id,
                message_thread_id=thread_id,
                media=media,
                read_timeout=180,
                write_timeout=180,
                connect_timeout=60,
            )
        except RetryAfter as error:
            await asyncio.sleep(int(error.retry_after) + 1)
        except (TimedOut, NetworkError):
            if attempt == 3:
                raise
            await asyncio.sleep(2 + attempt)
        finally:
            for file_obj in files:
                file_obj.close()


def pyrogram_flood_wait_seconds(error) -> int:
    for attribute in ("value", "x"):
        value = getattr(error, attribute, None)
        if value is not None:
            try:
                return int(value)
            except (TypeError, ValueError):
                pass
    return 5


async def pyrogram_call_with_retry(operation):
    try:
        from pyrogram.errors import FloodWait
    except ImportError as error:
        raise RuntimeError(
            "Chua cai Pyrogram/TgCrypto. Chay: python3 -m pip install -r requirements.txt"
        ) from error

    for attempt in range(4):
        try:
            return await operation()
        except FloodWait as error:
            await asyncio.sleep(pyrogram_flood_wait_seconds(error) + 1)
        except (ConnectionError, OSError, TimeoutError, asyncio.TimeoutError):
            if attempt == 3:
                raise
            await asyncio.sleep(2 + attempt)


async def pyrogram_send_text_chunks(client, chat_id: int | str, thread_id: int, chunks: list[str]):
    from pyrogram.enums import ParseMode

    message_ids = []
    for chunk in chunks:
        result = await pyrogram_call_with_retry(
            lambda chunk=chunk: client.send_message(
                chat_id=chat_id,
                text=chunk,
                disable_web_page_preview=False,
                reply_to_message_id=thread_id,
                parse_mode=ParseMode.HTML,
            )
        )
        message_ids.extend(telegram_message_ids_from_result(result))
    return message_ids


async def pyrogram_send_media_group_with_retry(
    client,
    chat_id: int | str,
    thread_id: int,
    paths: list[Path],
    caption: str | None,
):
    try:
        from pyrogram.enums import ParseMode
        from pyrogram.types import InputMediaPhoto as PyrogramInputMediaPhoto
        from pyrogram.types import InputMediaVideo as PyrogramInputMediaVideo
    except ImportError as error:
        raise RuntimeError(
            "Chua cai Pyrogram/TgCrypto. Chay: python3 -m pip install -r requirements.txt"
        ) from error

    media = []
    for index, path in enumerate(paths):
        item_caption = caption if index == 0 else None
        if media_type_for_path(path) == "image":
            media.append(
                PyrogramInputMediaPhoto(
                    media=str(path),
                    caption=item_caption,
                    parse_mode=ParseMode.HTML if item_caption else None,
                )
            )
        else:
            metadata = video_metadata_for_path(path)
            media.append(
                PyrogramInputMediaVideo(
                    media=str(path),
                    caption=item_caption,
                    parse_mode=ParseMode.HTML if item_caption else None,
                    width=metadata.get("width", 0),
                    height=metadata.get("height", 0),
                    duration=metadata.get("duration", 0),
                    supports_streaming=True,
                )
            )

    return await pyrogram_call_with_retry(
        lambda: client.send_media_group(
            chat_id=chat_id,
            media=media,
            reply_to_message_id=thread_id,
        )
    )


async def pyrogram_send_single_media(
    client,
    chat_id: int | str,
    thread_id: int,
    path: Path,
    caption: str | None,
):
    from pyrogram.enums import ParseMode

    media_type = media_type_for_path(path)
    if media_type == "image":
        return await pyrogram_call_with_retry(
            lambda: client.send_photo(
                chat_id=chat_id,
                photo=str(path),
                caption=caption,
                reply_to_message_id=thread_id,
                parse_mode=ParseMode.HTML if caption else None,
            )
        )
    if media_type == "video":
        metadata = video_metadata_for_path(path)
        return await pyrogram_call_with_retry(
            lambda: client.send_video(
                chat_id=chat_id,
                video=str(path),
                caption=caption,
                supports_streaming=True,
                duration=metadata.get("duration", 0),
                width=metadata.get("width", 0),
                height=metadata.get("height", 0),
                reply_to_message_id=thread_id,
                parse_mode=ParseMode.HTML if caption else None,
            )
        )
    return await pyrogram_call_with_retry(
        lambda: client.send_document(
            chat_id=chat_id,
            document=str(path),
            caption=caption,
            reply_to_message_id=thread_id,
            parse_mode=ParseMode.HTML if caption else None,
        )
    )


def html_link(url: str, label: str) -> str:
    href = html.escape((url or "").strip(), quote=True)
    text = html.escape((label or url or "").strip())
    return f'<a href="{href}">{text}</a>' if href and text else text


def normalize_message_content(content: str) -> str:
    text = (content or "").strip()
    if text.lower() in NO_CONTENT_MARKERS:
        return ""
    return text


def build_telegram_message(item: dict) -> str:
    title = normalize_message_content(item.get("title", ""))
    content = normalize_message_content(item.get("content", item.get("text", "")))
    sections = []

    content_lines = []
    if title:
        content_lines.append(html.escape(title))
    if content and content != title:
        if content_lines:
            content_lines.append("")
        content_lines.append(html.escape(content))
    if not content_lines:
        content_lines.append("(không có nội dung kèm theo)")
    sections.append("<b>Content</b>\n" + "\n".join(content_lines).strip())

    source_lines = []
    post_url = (item.get("post_url") or "").strip()
    if post_url:
        source_lines.append(f"Bài post: {html.escape(post_url)}")
    shared_post_url = (item.get("shared_post_url") or "").strip()
    if shared_post_url and shared_post_url != post_url:
        source_lines.append(f"Bài share: {html.escape(shared_post_url)}")
    profile_url = (item.get("profile_url") or "").strip()
    profile_name = (item.get("profile_name") or "").strip() or profile_name_from_url(profile_url)
    if profile_url:
        source_lines.append(f"Profile: {html_link(profile_url, profile_name)}")
    if source_lines:
        sections.append("<b>Nguồn</b>\n" + "\n".join(source_lines))

    return "\n\n".join(sections).strip()


async def send_post_with_retry(bot: Bot, item: dict):
    chat_id = required_env("GROUP_CHAT_ID")
    message = build_telegram_message(item)
    message_ids = []
    media_paths = [
        Path(path) for path in item.get("media_paths", [])[: max(0, TELEGRAM_MAX_MEDIA_FILES)]
    ]

    if not media_paths:
        return await send_text_chunks(bot, chat_id, item["thread_id"], split_telegram_text(message))

    caption, overflow_messages = split_caption_and_messages(message)
    album_paths = [path for path in media_paths if media_type_for_path(path) in {"image", "video"}]
    document_paths = [path for path in media_paths if media_type_for_path(path) == "document"]

    if len(album_paths) >= 2:
        for batch_index in range(0, len(album_paths), 10):
            batch_paths = album_paths[batch_index : batch_index + 10]
            batch_caption = caption if batch_index == 0 else None
            result = await send_media_group_with_retry(
                bot,
                chat_id,
                item["thread_id"],
                batch_paths,
                batch_caption,
            )
            message_ids.extend(telegram_message_ids_from_result(result))
    else:
        first_path = album_paths[0] if album_paths else document_paths[0]
        media_type = media_type_for_path(first_path)
        if media_type == "image":
            result = await telegram_call_with_retry(
                lambda path=first_path: bot.send_photo(
                    chat_id=chat_id,
                    message_thread_id=item["thread_id"],
                    photo=path,
                    caption=caption,
                    parse_mode="HTML" if caption else None,
                    read_timeout=180,
                    write_timeout=180,
                    connect_timeout=60,
                )
            )
            message_ids.extend(telegram_message_ids_from_result(result))
        elif media_type == "video":
            metadata = video_metadata_for_path(first_path)
            result = await telegram_call_with_retry(
                lambda path=first_path: bot.send_video(
                    chat_id=chat_id,
                    message_thread_id=item["thread_id"],
                    video=path,
                    caption=caption,
                    parse_mode="HTML" if caption else None,
                    duration=metadata.get("duration"),
                    width=metadata.get("width"),
                    height=metadata.get("height"),
                    read_timeout=180,
                    write_timeout=180,
                    connect_timeout=60,
                )
            )
            message_ids.extend(telegram_message_ids_from_result(result))
        else:
            result = await telegram_call_with_retry(
                lambda path=first_path: bot.send_document(
                    chat_id=chat_id,
                    message_thread_id=item["thread_id"],
                    document=path,
                    caption=caption,
                    parse_mode="HTML" if caption else None,
                    read_timeout=180,
                    write_timeout=180,
                    connect_timeout=60,
                )
            )
            message_ids.extend(telegram_message_ids_from_result(result))
        document_paths = [path for path in document_paths if path != first_path]

    for path in document_paths:
        result = await telegram_call_with_retry(
            lambda path=path: bot.send_document(
                chat_id=chat_id,
                message_thread_id=item["thread_id"],
                document=path,
                read_timeout=180,
                write_timeout=180,
                connect_timeout=60,
            )
        )
        message_ids.extend(telegram_message_ids_from_result(result))

    message_ids.extend(
        await send_text_chunks(bot, chat_id, item["thread_id"], overflow_messages)
    )
    return message_ids


async def send_post_with_pyrogram(client, item: dict):
    chat_id = normalize_pyrogram_chat_id(required_env("GROUP_CHAT_ID"))
    thread_id = int(item["thread_id"])
    message = build_telegram_message(item)
    message_ids = []
    media_paths = [
        Path(path) for path in item.get("media_paths", [])[: max(0, TELEGRAM_MAX_MEDIA_FILES)]
    ]

    if not media_paths:
        return await pyrogram_send_text_chunks(
            client,
            chat_id,
            thread_id,
            split_telegram_text(message),
        )

    caption, overflow_messages = split_caption_and_messages(message)
    album_paths = [path for path in media_paths if media_type_for_path(path) in {"image", "video"}]
    document_paths = [path for path in media_paths if media_type_for_path(path) == "document"]

    if len(album_paths) >= 2:
        for batch_index in range(0, len(album_paths), 10):
            batch_paths = album_paths[batch_index : batch_index + 10]
            batch_caption = caption if batch_index == 0 else None
            result = await pyrogram_send_media_group_with_retry(
                client,
                chat_id,
                thread_id,
                batch_paths,
                batch_caption,
            )
            message_ids.extend(telegram_message_ids_from_result(result))
    else:
        first_path = album_paths[0] if album_paths else document_paths[0]
        result = await pyrogram_send_single_media(
            client,
            chat_id,
            thread_id,
            first_path,
            caption,
        )
        message_ids.extend(telegram_message_ids_from_result(result))
        document_paths = [path for path in document_paths if path != first_path]

    for path in document_paths:
        result = await pyrogram_send_single_media(client, chat_id, thread_id, path, None)
        message_ids.extend(telegram_message_ids_from_result(result))

    message_ids.extend(
        await pyrogram_send_text_chunks(client, chat_id, thread_id, overflow_messages)
    )
    return message_ids


@task
def broadcast_to_telegram(items: list[dict]):
    if not items:
        return {"sent": [], "failed": []}
    logger = get_run_logger()
    backend = telegram_upload_backend()
    logger.info("Sending Telegram media with %s backend", backend)
    if backend == "mtproto":
        async def pyrogram_runner():
            client = create_pyrogram_client()
            sent = []
            failed = []
            async with client:
                for item in items:
                    logger.info(
                        "Sending %s to Telegram thread %s with %s media file(s)",
                        item["video_id"],
                        item["thread_id"],
                        len(item.get("media_paths", [])),
                    )
                    try:
                        message_ids = await asyncio.wait_for(
                            send_post_with_pyrogram(client, item),
                            timeout=TELEGRAM_ITEM_TIMEOUT_SECONDS,
                        )
                    except Exception as error:
                        logger.exception("Telegram send failed for %s", item["video_id"])
                        failed.append(build_sync_record(item, "failed", error=str(error)))
                        continue
                    sent.append(build_sync_record(item, "sent", message_ids))
            return {"sent": sent, "failed": failed}

        return asyncio.run(pyrogram_runner())

    if Bot is None:
        error = "Chua cai python-telegram-bot. Chay: python3 -m pip install -r requirements.txt"
        logger.error(error)
        return {
            "sent": [],
            "failed": [build_sync_record(item, "failed", error=error) for item in items],
        }

    bot = Bot(required_env("BOT_TOKEN"))

    async def bot_api_runner():
        sent = []
        failed = []
        for item in items:
            logger.info(
                "Sending %s to Telegram thread %s with %s media file(s)",
                item["video_id"],
                item["thread_id"],
                len(item.get("media_paths", [])),
            )
            try:
                message_ids = await asyncio.wait_for(
                    send_post_with_retry(bot, item),
                    timeout=TELEGRAM_ITEM_TIMEOUT_SECONDS,
                )
            except Exception as error:
                logger.exception("Telegram send failed for %s", item["video_id"])
                failed.append(build_sync_record(item, "failed", error=str(error)))
                continue
            sent.append(build_sync_record(item, "sent", message_ids))
        return {"sent": sent, "failed": failed}

    return asyncio.run(bot_api_runner())


@task
def sync_and_cleanup(delivery_result: dict):
    logger = get_run_logger()
    sent_items = delivery_result.get("sent", []) if isinstance(delivery_result, dict) else []
    failed_items = delivery_result.get("failed", []) if isinstance(delivery_result, dict) else []
    if sent_items:
        api_request("POST", "/api/sync", {"sent": sent_items, "failed": failed_items})
    elif failed_items:
        api_request("POST", "/api/sync", {"failed": failed_items})

    deleted = 0
    for path in DATA_DIR.rglob("*") if DATA_DIR.exists() else []:
        if path.suffix.lower() not in MEDIA_EXTENSIONS:
            continue
        path.unlink(missing_ok=True)
        deleted += 1
    for directory in sorted(
        (path for path in DATA_DIR.rglob("*") if path.is_dir()),
        reverse=True,
    ):
        try:
            directory.rmdir()
        except OSError:
            pass
    logger.info(
        "Synced %s sent item(s), %s failed item(s), and deleted %s media files",
        len(sent_items),
        len(failed_items),
        deleted,
    )


@flow(name="feedcontrolbot-daily-crawl", log_prints=True)
def daily_crawl_flow():
    configure_file_logging()
    cloud_data = fetch_cloud_data()
    downloaded = execute_crawler(cloud_data)
    sent = broadcast_to_telegram(downloaded)
    sync_and_cleanup(sent)


if __name__ == "__main__":
    daily_crawl_flow()
