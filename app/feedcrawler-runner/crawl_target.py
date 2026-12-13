#!/usr/bin/env python3

from __future__ import annotations

import argparse
import importlib
import os
import signal
import sys
import tempfile

from feedcrawler.config import (
    RUNNER_ROOT,
    ensure_chrome_profile_dir,
    runner_chrome_profile_dir,
    runner_data_dir,
)
from feedcrawler.ingestion import history_ids_from_env
from feedcrawler.platforms import bilibili as crawl_bilibili
from feedcrawler.platforms import douyin as crawl_douyin
from feedcrawler.platforms import tiktok as crawl_tiktok
from feedcrawler.platforms import youtube as crawl_youtube
from feedcrawler.urls import validate_supported_social_url


def _load_optional_platform(name: str):
    return importlib.import_module(f"feedcrawler.platforms.{name}")


SCRIPT_DIR = str(RUNNER_ROOT)

PROFILE_DIR = str(runner_chrome_profile_dir())
FACEBOOK_URL = ""
DEBUG_PORT = 9222
CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
DATA_DIR = str(runner_data_dir())
CHROME_RUNTIME_TEMP_DIR = tempfile.gettempdir()
_CRAWLER_HISTORY_IDS = None


def load_env_file(path):
    if not os.path.exists(path):
        return
    with open(path, encoding="utf-8") as file:
        for raw_line in file:
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key = key.strip()
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
                value = value[1:-1]
            if key:
                os.environ.setdefault(key, value)


def env_int(name, default):
    raw_value = os.environ.get(name, "").strip()
    if not raw_value:
        return default
    try:
        return int(raw_value)
    except ValueError:
        return default


def refresh_config_from_env():
    global PROFILE_DIR, FACEBOOK_URL, DEBUG_PORT, CHROME_BIN, DATA_DIR, CHROME_RUNTIME_TEMP_DIR
    PROFILE_DIR = str(runner_chrome_profile_dir(os.environ.get("CHROME_PROFILE_DIR", PROFILE_DIR)))
    FACEBOOK_URL = os.environ.get("FACEBOOK_URL", FACEBOOK_URL)
    DEBUG_PORT = env_int("CHROME_DEBUG_PORT", DEBUG_PORT)
    CHROME_BIN = os.environ.get("CHROME_BIN", CHROME_BIN)
    DATA_DIR = str(runner_data_dir(os.environ.get("DATA_DIR", DATA_DIR)))
    CHROME_RUNTIME_TEMP_DIR = os.environ.get("CHROME_RUNTIME_TEMP_DIR", CHROME_RUNTIME_TEMP_DIR)


if "unittest" not in sys.modules:
    load_env_file(os.path.join(SCRIPT_DIR, ".env"))
refresh_config_from_env()


def _configure_single_platform_module(module, args):
    if hasattr(module, "PROFILE_DIR"):
        module.PROFILE_DIR = args.profile_dir or PROFILE_DIR
    if hasattr(module, "DATA_DIR"):
        module.DATA_DIR = args.output_dir or DATA_DIR
    if hasattr(module, "CHROME_BIN"):
        module.CHROME_BIN = CHROME_BIN
    if hasattr(module, "CHROME_RUNTIME_TEMP_DIR"):
        module.CHROME_RUNTIME_TEMP_DIR = CHROME_RUNTIME_TEMP_DIR

    if hasattr(module, "TELEGRAM_BOT_TOKEN"):
        module.TELEGRAM_BOT_TOKEN = os.environ.get(
            "BOT_TOKEN",
            os.environ.get("TELEGRAM_BOT_TOKEN", ""),
        ).strip()
        module.TELEGRAM_CHAT_ID = os.environ.get(
            "GROUP_CHAT_ID",
            os.environ.get("TELEGRAM_CHAT_ID", module.TELEGRAM_CHAT_ID),
        ).strip()
        module.TELEGRAM_MESSAGE_THREAD_ID = os.environ.get(
            "TELEGRAM_MESSAGE_THREAD_ID",
            os.environ.get("MESSAGE_THREAD_ID", ""),
        ).strip()
        module.TELEGRAM_SEND_ENABLED = os.environ.get(
            "TELEGRAM_SEND_ENABLED",
            "true",
        ).strip().lower() in {"1", "true", "yes", "y", "on"}
        module.TELEGRAM_SEND_MEDIA = os.environ.get(
            "TELEGRAM_SEND_MEDIA",
            "true",
        ).strip().lower() in {"1", "true", "yes", "y", "on"}
        module.TELEGRAM_MAX_MEDIA_FILES = env_int("TELEGRAM_MAX_MEDIA_FILES", 10)


def configure_platform_modules(args):
    modules = (
        crawl_youtube,
        crawl_tiktok,
        crawl_douyin,
    )
    for module in modules:
        _configure_single_platform_module(module, args)


def crawler_history_ids():
    global _CRAWLER_HISTORY_IDS
    if _CRAWLER_HISTORY_IDS is None:
        _CRAWLER_HISTORY_IDS = history_ids_from_env()
    return _CRAWLER_HISTORY_IDS


def history_has_post(platform, post_id):
    if not post_id:
        return False
    history = crawler_history_ids()
    return f"{platform}:{post_id}" in history or str(post_id) in history


def platform_debug_port(platform, default):
    return env_int(f"{platform.upper()}_CHROME_DEBUG_PORT", default)


def build_parser():
    default_url = (
        os.environ.get("SOCIAL_PROFILE_URL", "").strip()
        or os.environ.get("PROFILE_URL", "").strip()
        or os.environ.get("FACEBOOK_URL", "").strip()
        or FACEBOOK_URL
    )
    parser = argparse.ArgumentParser(
        description="Crawl latest social posts with scan/dedupe pipeline"
    )
    parser.add_argument("url_arg", nargs="?", help="Profile/channel/story/post URL to crawl.")
    parser.add_argument(
        "--url", default=default_url, help="Profile/channel/story/post URL to crawl."
    )
    parser.add_argument(
        "--no-telegram",
        action="store_true",
        help="Only save files to DATA_DIR; do not send Telegram from crawler.",
    )
    parser.add_argument(
        "--debug", action="store_true", help="Save crawler debug artifacts when supported."
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Resolve metadata without downloader step where supported.",
    )
    parser.add_argument(
        "--scan-limit",
        default=5,
        type=int,
        help="Number of latest URLs to scan before history filtering.",
    )
    parser.add_argument(
        "--timeout-seconds",
        default=env_int("CRAWLER_TIMEOUT_SECONDS", 180),
        type=int,
        help=(
            "Maximum seconds per TikTok/Douyin post, including metadata and all media. "
            "Use 0 to disable."
        ),
    )
    parser.add_argument(
        "--youtube-tab",
        default=os.environ.get("YOUTUBE_TAB", "videos"),
        choices=("videos", "shorts", "streams"),
        help="YouTube channel tab to inspect.",
    )
    parser.add_argument(
        "--instagram-mode",
        default=os.environ.get("INSTAGRAM_MODE", "auto"),
        choices=("auto", "post", "reel", "story"),
        help="Use post/reel crawler, reel-only crawler, story crawler, or auto priority.",
    )
    parser.add_argument("--debug-port", default=None, type=int, help=argparse.SUPPRESS)
    parser.add_argument("--profile-dir", default=PROFILE_DIR, help=argparse.SUPPRESS)
    parser.add_argument("--output-dir", default=DATA_DIR, help=argparse.SUPPRESS)
    return parser


def timeout_handler(_signum, _frame):
    raise TimeoutError("crawler exceeded configured per-link timeout")


def _exit_code(results):
    if results is None:
        return 0
    if isinstance(results, int):
        return int(results)
    if not results:
        return 0
    codes = [int((item or {}).get("exit_code", 0) or 0) for item in results]
    return 0 if any(code == 0 for code in codes) else max(codes)


def main():
    args = build_parser().parse_args()
    args.output_dir = str(runner_data_dir(args.output_dir or DATA_DIR))
    args.profile_dir = str(ensure_chrome_profile_dir(args.profile_dir or PROFILE_DIR))
    configure_platform_modules(args)
    target_url = args.url_arg or args.url
    try:
        platform, normalized_url = validate_supported_social_url(target_url)
    except ValueError as error:
        print(str(error))
        return 2

    print("===== SOCIAL PLATFORM =====")
    print(platform)
    print(normalized_url)

    history_ids = crawler_history_ids()
    limit = max(1, int(args.scan_limit or 5))
    alarm_seconds = args.timeout_seconds
    if args.timeout_seconds > 0 and platform not in {"tiktok", "douyin"}:
        # YouTube/Bilibili enforce per-video timeouts inside yt-dlp/ffmpeg; scale the
        # outer SIGALRM budget by scan_limit so multi-video channels finish cleanly.
        alarm_seconds = (
            args.timeout_seconds * limit
            if platform in {"youtube", "bilibili"}
            else args.timeout_seconds
        )
        signal.signal(signal.SIGALRM, timeout_handler)
        signal.alarm(alarm_seconds)
    try:
        if platform == "facebook":
            crawl_facebook = _load_optional_platform("facebook")
            _configure_single_platform_module(crawl_facebook, args)
            args.debug_port = args.debug_port or platform_debug_port("facebook", DEBUG_PORT)
            results = crawl_facebook.crawl_fb_targets(
                normalized_url,
                history_ids=history_ids,
                limit=limit,
                args=args,
                no_telegram=args.no_telegram,
            )
            return _exit_code(results)
        if platform == "youtube":
            args.debug_port = args.debug_port or platform_debug_port("youtube", 9226)
            results = crawl_youtube.crawl_yt_targets(
                normalized_url,
                history_ids=history_ids,
                limit=limit,
                args=args,
                no_telegram=args.no_telegram,
            )
            return _exit_code(results)
        if platform == "tiktok":
            args.debug_port = args.debug_port or platform_debug_port("tiktok", 9227)
            results = crawl_tiktok.crawl_tiktok_targets(
                normalized_url,
                history_ids=history_ids,
                limit=limit,
                args=args,
                no_telegram=args.no_telegram,
            )
            return _exit_code(results)
        if platform == "instagram":
            crawl_instagram = _load_optional_platform("instagram")
            _configure_single_platform_module(crawl_instagram, args)
            results = crawl_instagram.crawl_ig_targets(
                normalized_url,
                history_ids=history_ids,
                limit=limit,
                args=args,
                no_telegram=args.no_telegram,
            )
            return _exit_code(results)
        if platform == "threads":
            crawl_threads = _load_optional_platform("threads")
            _configure_single_platform_module(crawl_threads, args)
            args.debug_port = args.debug_port or platform_debug_port("threads", 9225)
            results = crawl_threads.crawl_threads_targets(
                normalized_url,
                history_ids=history_ids,
                limit=limit,
                args=args,
            )
            return _exit_code(results)
        if platform == "bilibili":
            return _exit_code(
                crawl_bilibili.crawl_bilibili_targets(
                    normalized_url, history_ids=history_ids, limit=limit, args=args
                )
            )
        if platform == "douyin":
            args.debug_port = args.debug_port or platform_debug_port("douyin", 9228)
            results = crawl_douyin.crawl_douyin_targets(
                normalized_url, history_ids=history_ids, limit=limit, args=args
            )
            return _exit_code(results)
    except TimeoutError as error:
        print(f"Crawler timed out after {alarm_seconds}s: {error}")
        return 124
    finally:
        if args.timeout_seconds > 0:
            signal.alarm(0)

    print(f"Unsupported platform: {platform or '(unknown)'}")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
