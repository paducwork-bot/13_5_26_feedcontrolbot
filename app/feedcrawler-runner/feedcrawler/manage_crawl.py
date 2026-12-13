from __future__ import annotations

import argparse
import concurrent.futures
import datetime
import hashlib
import json
import mimetypes
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace

from feedcrawler.channel_baseline import load_warehouse_video_ids
from feedcrawler.config import RUNNER_ROOT, runner_chrome_profile_dir, runner_data_dir
from feedcrawler.paths import profile_key_from_url, sanitize_path_part
from feedcrawler.platform_guard import (
    DEFAULT_PLATFORM_DEBUG_PORTS,
    account_cadence_days,
    cooldown_status,
    default_scan_limit,
    notify_platform_cooldown,
    post_min_age_hours,
    record_crawl_cadence_results,
    record_platform_risk_failure,
    record_platform_success,
    select_due_crawl_targets,
)
from feedcrawler.platforms import direct_api
from feedcrawler.sync_cloud import local_timestamp, write_json
from feedcrawler.urls import (
    SUPPORTED_SOCIAL_LABEL,
    classify_social_url,
    is_active_social_platform,
)

PROJECT_DIR = RUNNER_ROOT
VIDEO_EXTENSIONS = {".mp4", ".mov", ".m4v", ".webm"}
IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
MEDIA_EXTENSIONS = VIDEO_EXTENSIONS | IMAGE_EXTENSIONS
NO_CONTENT_MARKERS = {
    "(no description)",
    "(no caption)",
    "(khong co mo ta)",
    "(khong co caption)",
    "(không có mô tả)",
    "(không có caption)",
}


def env_int(name: str, default: int) -> int:
    raw_value = os.environ.get(name, "").strip()
    if not raw_value:
        return default
    try:
        return int(raw_value)
    except ValueError:
        return default


def env_flag(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in {"1", "true", "yes", "y", "on"}


def build_crawl_plan(
    snapshot: dict,
    *,
    data_dir: str | os.PathLike[str] | None = None,
    apply_cadence: bool = False,
    cadence_days: int | None = None,
    now: datetime.datetime | None = None,
) -> dict:
    run_id = str(snapshot.get("run_id") or datetime.datetime.now().strftime("%Y%m%d_%H%M%S"))
    platforms: dict[str, list[dict]] = {}
    unsupported_targets = []
    active_targets: list[dict] = []
    for target in snapshot.get("targets") or []:
        profile_url = str(target.get("profile_url") or "").strip()
        platform = str(target.get("platform") or classify_social_url(profile_url)).strip().lower()
        normalized = {
            "profile_url": profile_url,
            "topic_name": target.get("topic_name", ""),
            "thread_id": int(target.get("thread_id") or 0),
            "platform": platform,
        }
        if not profile_url or not platform:
            unsupported_targets.append({**normalized, "error": "Unsupported or empty profile_url"})
            continue
        if not is_active_social_platform(platform):
            unsupported_targets.append(
                {
                    **normalized,
                    "error": (
                        f"Source temporarily disabled. Active source: {SUPPORTED_SOCIAL_LABEL}"
                    ),
                }
            )
            continue
        active_targets.append(normalized)

    deferred_targets: list[dict] = []
    effective_cadence = (
        max(1, int(cadence_days if cadence_days is not None else account_cadence_days()))
        if apply_cadence
        else 1
    )
    if apply_cadence and effective_cadence > 1:
        due_targets, deferred_targets = select_due_crawl_targets(
            active_targets,
            data_dir=data_dir,
            cadence_days=effective_cadence,
            now=now,
        )
    else:
        due_targets = active_targets

    for normalized in due_targets:
        platforms.setdefault(normalized["platform"], []).append(normalized)

    return {
        "schema_version": 1,
        "run_id": run_id,
        "created_at": local_timestamp(),
        "history_count": len(snapshot.get("history_ids") or snapshot.get("history") or []),
        "cadence": {
            "enabled": apply_cadence and effective_cadence > 1,
            "cadence_days": effective_cadence,
            "scan_limit": default_scan_limit(),
            "min_post_age_hours": post_min_age_hours(),
            "total_active": len(active_targets),
            "due_count": len(due_targets),
            "deferred_count": len(deferred_targets),
            "deferred_urls": [t["profile_url"] for t in deferred_targets],
        },
        "platforms": platforms,
        "unsupported_targets": unsupported_targets,
    }


def write_crawl_plan(plan: dict, run_dir: Path) -> Path:
    return write_json(run_dir / "crawl_plan.json", plan)


def load_crawl_plan(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def plan_targets(plan: dict, platform_filter: str = "") -> list[dict]:
    targets = []
    for platform, platform_targets in (plan.get("platforms") or {}).items():
        if platform_filter and platform != platform_filter:
            continue
        targets.extend(platform_targets or [])
    return targets


def parse_output_dirs(stdout: str) -> list[Path]:
    lines = [line.strip() for line in (stdout or "").splitlines()]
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
        match = re.match(
            r"^(Post URL|Video URL|Shared post|Profile URL|Channel URL):\s*(.+)$", line, re.I
        )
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
        "views": metadata.get("views", ""),
        "likes": metadata.get("likes", ""),
        "comments": metadata.get("comments", ""),
        "shares": metadata.get("shares", ""),
        "saves": metadata.get("saves", ""),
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


def media_type_for_path(path: Path) -> str:
    mime_type = mimetypes.guess_type(path.name)[0] or ""
    if mime_type.startswith("image/"):
        return "image"
    if mime_type.startswith("video/"):
        return "video"
    return "document"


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


def iter_post_media(output_dir: Path) -> list[Path]:
    if not output_dir.exists():
        return []
    paths = sorted(
        path
        for path in output_dir.rglob("*")
        if path.is_file()
        and path.suffix.lower() in MEDIA_EXTENSIONS
        and not any(part.startswith(".") for part in path.relative_to(output_dir).parts)
    )
    seen = set()
    unique_paths = []
    for path in paths:
        try:
            if path.stat().st_size <= 0:
                continue
        except OSError:
            continue
        fingerprint = media_file_fingerprint(path)
        if fingerprint in seen:
            continue
        seen.add(fingerprint)
        unique_paths.append(path)
    return unique_paths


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
        match = re.match(
            r"^[A-Za-z0-9_-]+:\s+(?:scanned\s+(\d+)\s+latest\s+link\(s\)|"
            r"quet duoc\s+(\d+)\s+link moi nhat)\.",
            line,
        )
        if match:
            summary["scanned"] = int(match.group(1) or match.group(2))
            continue
        match = re.match(r"^(?:Skipped from history|Bo qua do history):\s+(\d+)$", line)
        if match:
            summary["skipped_history"] = int(match.group(1))
            continue
        match = re.match(r"^(?:To crawl in detail|Can crawl chi tiet):\s+(\d+)$", line)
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


def crawler_command(
    profile_url: str,
    timeout_seconds: int,
    debug_port: int | None = None,
    debug: bool = False,
    scan_limit: int | None = None,
) -> list[str]:
    command = [
        "nice",
        "-n",
        "15",
        sys.executable,
        "-u",
        str(PROJECT_DIR / "crawl_target.py"),
        "--url",
        profile_url,
        "--no-telegram",
        "--timeout-seconds",
        str(timeout_seconds),
    ]
    if scan_limit is not None and int(scan_limit) > 0:
        command.extend(["--scan-limit", str(int(scan_limit))])
    if debug_port is not None:
        command.extend(["--debug-port", str(debug_port)])
    if debug:
        command.append("--debug")
    return command


DIRECT_API_BATCH_PLATFORMS = frozenset({"tiktok", "douyin"})


def _populate_record_from_output(
    record: dict,
    target: dict,
    platform: str,
    index: int,
    stdout: str,
    stderr: str,
    history: set[str],
    report_dir: Path,
) -> dict:
    profile_url = target["profile_url"]
    stem = report_stem_for_target(index, platform, profile_url)
    record["stdout_path"] = write_report_text(report_dir, stem, "stdout", stdout)
    record["stderr_path"] = write_report_text(report_dir, stem, "stderr", stderr)
    record["stdout_tail"] = stdout[-4000:]
    record["stderr_tail"] = stderr[-4000:]
    record["scan"] = parse_scan_dedupe_summary(stdout)

    if record["returncode"] != 0:
        if not record["error"]:
            record["error"] = f"Crawler exit code {record['returncode']}"
    output_dirs = expand_output_dirs(parse_output_dirs(stdout))
    if not output_dirs:
        if not record["error"]:
            record["error"] = (
                "No new targets after scan/dedupe"
                if "===== NO NEW TARGETS =====" in stdout
                else "Crawler did not report an output folder"
            )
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
        if crawl_status.get("provider") in {"direct_api_cdn", "youtube_direct", "bilibili_direct"}:
            expected = {str(output_dir / name) for name in crawl_status.get("media_files", [])}
            media_paths = [path for path in media_paths if path in expected]
        if item_platform in {"tiktok", "douyin", "youtube", "bilibili"} and crawl_status.get(
            "status"
        ) in {"failed_download", "downloading", "dry_run"}:
            media_paths = []
        item_payload = {
            "video_id": history_key,
            "profile_url": item_profile_url,
            "topic_name": target["topic_name"],
            "thread_id": int(target["thread_id"]),
            "file_path": media_paths[0] if media_paths else "",
            "media_paths": media_paths,
            "output_dir": str(output_dir),
            "crawl_status": crawl_status.get("status", ""),
            **post_record,
        }
        if isinstance(crawl_status.get("quality"), dict):
            item_payload["video_quality"] = crawl_status["quality"]
        if crawl_status.get("low_quality_warning"):
            item_payload["low_quality_warning"] = str(crawl_status["low_quality_warning"])
        record["items"].append(item_payload)
    return record


def _build_base_record(target: dict, platform: str, index: int, debug_port: int | None) -> dict:
    return {
        "index": index,
        "profile_url": target["profile_url"],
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
        "skipped_cooldown": False,
        "scan": {},
        "output_dirs": [],
        "items": [],
        "stdout_path": "",
        "stderr_path": "",
        "stdout_tail": "",
        "stderr_tail": "",
        "error": "",
    }


def run_direct_api_batch(
    platform: str,
    indexed_targets: list[tuple[int, dict]],
    history: set[str],
    report_dir: Path,
    data_dir: Path,
    timeout_seconds: int,
    debug: bool,
) -> list[dict]:
    """Run all targets of a Direct API platform over one shared Chrome/client session."""
    if not indexed_targets:
        return []

    active_cooldown = cooldown_status(platform, data_dir=data_dir)
    if active_cooldown is not None:
        reason = str(active_cooldown.get("reason") or "risk_control")
        until = str(active_cooldown.get("cooldown_until") or "later")
        records: list[dict] = []
        for index, target in indexed_targets:
            rec = _build_base_record(target, platform, index, None)
            rec["returncode"] = 1
            rec["skipped_cooldown"] = True
            rec["error"] = f"skipped_cooldown:{reason} (until {until})"
            rec["finished_at"] = local_timestamp()
            records.append(rec)
        return records

    default_port = env_int(
        f"{platform.upper()}_CHROME_DEBUG_PORT",
        DEFAULT_PLATFORM_DEBUG_PORTS.get(platform, 9227),
    )
    batch_args = SimpleNamespace(
        output_dir=str(data_dir),
        profile_dir=str(runner_chrome_profile_dir()),
        debug_port=default_port,
        timeout_seconds=timeout_seconds,
        dry_run=False,
        debug=debug,
    )
    scan_limit = default_scan_limit()
    profile_urls = [target["profile_url"] for _, target in indexed_targets]
    batch_started = local_timestamp()
    batch_result = direct_api.crawl_targets_batch(
        platform,
        profile_urls,
        history_ids=history,
        limit=scan_limit,
        args=batch_args,
    )
    batch_finished = local_timestamp()

    records = []
    succeeded_count = 0
    for (index, target), outcome in zip(
        indexed_targets, batch_result.get("targets") or [], strict=False
    ):
        rec = _build_base_record(target, platform, index, default_port)
        rec["started_at"] = batch_started
        rec["returncode"] = int(outcome.get("returncode", 1))
        rec["duration_seconds"] = float(outcome.get("duration_seconds") or 0.0)
        rec["skipped_cooldown"] = bool(outcome.get("skipped_cooldown"))
        if outcome.get("error"):
            rec["error"] = str(outcome["error"])
        _populate_record_from_output(
            rec,
            target,
            platform,
            index,
            str(outcome.get("stdout") or ""),
            "",
            history,
            report_dir,
        )
        rec["finished_at"] = batch_finished
        if rec["returncode"] == 0 and not rec["skipped_cooldown"]:
            succeeded_count += 1
        records.append(rec)

    if batch_result.get("tripped"):
        reason = str(batch_result.get("tripped_reason") or "risk_control")
        guard = record_platform_risk_failure(
            platform,
            reason,
            data_dir=data_dir,
            threshold=1,
        )
        if guard.get("newly_tripped"):
            notify_platform_cooldown(
                platform,
                reason,
                guard.get("cooldown_until"),
                data_dir=data_dir,
                context=f"daily crawl {succeeded_count}/{len(indexed_targets)} OK",
            )
    elif succeeded_count > 0:
        record_platform_success(platform, data_dir=data_dir)

    return records


def run_crawler_target(
    target: dict,
    history: set[str],
    index: int,
    debug_port: int | None,
    report_dir: Path,
    data_dir: Path,
    timeout_seconds: int,
    debug: bool,
) -> dict:
    profile_url = target["profile_url"]
    platform = target.get("platform") or classify_social_url(profile_url)
    record = _build_base_record(target, platform, index, debug_port)
    start = time.monotonic()

    if not platform:
        record["unsupported"] = True
        record["error"] = f"Unsupported link. Supported: {SUPPORTED_SOCIAL_LABEL}"
        record["finished_at"] = local_timestamp()
        return record

    scan_limit = default_scan_limit()
    command = crawler_command(
        profile_url,
        timeout_seconds,
        debug_port=debug_port,
        debug=debug,
        scan_limit=scan_limit,
    )
    record["command"] = command
    env = os.environ.copy()
    env["SOCIAL_PROFILE_URL"] = profile_url
    env["DATA_DIR"] = str(data_dir)
    env["TELEGRAM_SEND_MEDIA"] = "false"
    env.pop("CRAWLER_HISTORY_IDS", None)
    history_temp_path: Path | None = None
    try:
        fd, raw_tmp = tempfile.mkstemp(prefix="crawler_history_", suffix=".txt")
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write("\n".join(sorted(history)))
        history_temp_path = Path(raw_tmp)
        env["CRAWLER_HISTORY_FILE"] = str(history_temp_path)
    except OSError:
        env["CRAWLER_HISTORY_IDS"] = "\n".join(sorted(history))

    if platform in {"tiktok", "douyin"} or timeout_seconds <= 0:
        hard_timeout = None
    elif platform in {"youtube", "bilibili"}:
        hard_timeout = timeout_seconds * max(1, scan_limit) + 60
    else:
        hard_timeout = timeout_seconds + 30

    stdout = ""
    stderr = ""
    try:
        completed = subprocess.run(
            command,
            cwd=PROJECT_DIR,
            env=env,
            text=True,
            capture_output=True,
            timeout=hard_timeout,
        )
        stdout = completed.stdout or ""
        stderr = completed.stderr or ""
        record["returncode"] = completed.returncode
    except subprocess.TimeoutExpired as error:
        stdout = subprocess_output_text(error.stdout)
        stderr = subprocess_output_text(error.stderr)
        record["timed_out"] = True
        record["returncode"] = 124
        record["error"] = f"Crawler hard-timeout after {hard_timeout} seconds"
    finally:
        if history_temp_path is not None:
            history_temp_path.unlink(missing_ok=True)

    _populate_record_from_output(
        record, target, platform, index, stdout, stderr, history, report_dir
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
        "max_parallel": env_int("CRAWLER_MAX_PARALLEL", 1),
        "timeout_seconds": env_int("CRAWLER_TIMEOUT_SECONDS", 180),
        "debug_enabled": env_flag("CRAWLER_DEBUG"),
        "debug_port_base": env_int("CRAWLER_DEBUG_PORT_BASE", 9300),
        "target_count": len(records),
        "item_count": len(items),
        "records": records,
    }
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return path


def execute_crawl_plan(
    plan: dict,
    history_ids: set[str],
    run_dir: Path,
    data_dir: str | os.PathLike[str] | None = None,
    platform_filter: str = "",
) -> dict:
    data_path = runner_data_dir(data_dir)
    data_path.mkdir(parents=True, exist_ok=True)
    run_dir.mkdir(parents=True, exist_ok=True)
    report_dir = data_path / "_crawl_reports"
    report_dir.mkdir(parents=True, exist_ok=True)

    # Merge local Video Warehouse IDs into dedupe history so initial backfill videos
    # (which bypass Telegram Sent_History) are never re-downloaded during 14-day tracking.
    effective_history = set(history_ids or set()) | load_warehouse_video_ids(data_path)

    targets = plan_targets(plan, platform_filter=platform_filter)
    max_parallel = max(1, env_int("CRAWLER_MAX_PARALLEL", 1))
    timeout_seconds = env_int("CRAWLER_TIMEOUT_SECONDS", 180)
    debug = env_flag("CRAWLER_DEBUG")
    debug_port_base = env_int("CRAWLER_DEBUG_PORT_BASE", 9300)
    worker_count = min(max_parallel, len(targets)) if targets else 0
    debug_ports: list[int | None] = [None] * len(targets)
    if worker_count > 1:
        allocated_ports = allocate_debug_ports(len(targets), debug_port_base)
        debug_ports = [int(port) for port in allocated_ports]

    records: list[dict] = []
    for offset, target in enumerate(plan.get("unsupported_targets") or []):
        records.append(
            {
                "index": len(targets) + offset,
                "profile_url": target.get("profile_url", ""),
                "topic_name": target.get("topic_name", ""),
                "thread_id": target.get("thread_id", ""),
                "platform": target.get("platform", ""),
                "debug_port": None,
                "started_at": local_timestamp(),
                "finished_at": local_timestamp(),
                "duration_seconds": 0.0,
                "returncode": None,
                "timed_out": False,
                "unsupported": True,
                "scan": {},
                "output_dirs": [],
                "items": [],
                "stdout_path": "",
                "stderr_path": "",
                "stdout_tail": "",
                "stderr_tail": "",
                "error": target.get("error", "Unsupported target"),
            }
        )

    use_shared_session = os.environ.get("CRAWLER_SHARED_SESSION", "true").strip().lower() not in {
        "0",
        "false",
        "no",
        "off",
    }
    direct_batches: dict[str, list[tuple[int, dict]]] = {}
    subprocess_targets: list[tuple[int, dict]] = []
    for index, target in enumerate(targets):
        plat = str(target.get("platform") or classify_social_url(target.get("profile_url", "")))
        if use_shared_session and plat in DIRECT_API_BATCH_PLATFORMS:
            direct_batches.setdefault(plat, []).append((index, target))
        else:
            subprocess_targets.append((index, target))

    for plat, indexed_batch in direct_batches.items():
        records.extend(
            run_direct_api_batch(
                plat,
                indexed_batch,
                effective_history,
                report_dir,
                data_path,
                timeout_seconds,
                debug,
            )
        )

    if worker_count <= 1:
        for index, target in subprocess_targets:
            records.append(
                run_crawler_target(
                    target,
                    effective_history,
                    index,
                    debug_ports[index],
                    report_dir,
                    data_path,
                    timeout_seconds,
                    debug,
                )
            )
    elif subprocess_targets:
        with concurrent.futures.ThreadPoolExecutor(max_workers=worker_count) as executor:
            futures = [
                executor.submit(
                    run_crawler_target,
                    target,
                    effective_history,
                    index,
                    debug_ports[index],
                    report_dir,
                    data_path,
                    timeout_seconds,
                    debug,
                )
                for index, target in subprocess_targets
            ]
            for future in concurrent.futures.as_completed(futures):
                records.append(future.result())

    sorted_records = sorted(records, key=lambda item: item["index"])
    record_crawl_cadence_results(sorted_records, data_dir=data_path)
    items = [item for record in sorted_records for item in record.get("items", [])]
    report_path = write_crawl_report(report_dir, sorted_records, items)
    return {
        "schema_version": 1,
        "run_id": plan.get("run_id", ""),
        "finished_at": local_timestamp(),
        "report_path": str(report_path),
        "items": items,
        "records": sorted_records,
    }


def write_crawl_results(crawl_results: dict, run_dir: Path) -> Path:
    return write_json(run_dir / "crawl_results.json", crawl_results)


def load_crawled_items(crawl_results_path: Path) -> list[dict]:
    payload = json.loads(crawl_results_path.read_text(encoding="utf-8"))
    return list(payload.get("items") or [])


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Build or execute a FeedCrawler crawl plan.")
    parser.add_argument("--sync-file", type=Path, required=True, help="Path to cloud_sync.json.")
    parser.add_argument("--run-dir", type=Path, default=None, help="Run manifest directory.")
    parser.add_argument("--platform", default="", help="Optional platform to execute.")
    parser.add_argument("--plan-only", action="store_true", help="Only write crawl_plan.json.")
    return parser


def main() -> int:
    args = _build_parser().parse_args()
    snapshot = json.loads(args.sync_file.read_text(encoding="utf-8"))
    run_id = str(snapshot.get("run_id") or datetime.datetime.now().strftime("%Y%m%d_%H%M%S"))
    run_dir = args.run_dir or (runner_data_dir() / "_runs" / run_id)
    history = {str(item) for item in snapshot.get("history_ids", snapshot.get("history", []))}
    plan = build_crawl_plan(snapshot)
    plan_path = write_crawl_plan(plan, run_dir)
    print(plan_path)
    if args.plan_only:
        return 0
    crawl_results = execute_crawl_plan(plan, history, run_dir, platform_filter=args.platform)
    print(write_crawl_results(crawl_results, run_dir))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
