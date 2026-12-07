"""One isolated YouTube trial; no .env, login cookies, Telegram or cloud calls."""

from __future__ import annotations

import json
import os
import re
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / "app/feedcrawler-runner/data/_benchmarks/20261122_youtube_compare"


def safe(message):
    return re.sub(r"https?://\S+", "<url>", str(message))[:600]


class Logger:
    def __init__(self):
        self.messages = []
        self.events = []

    def debug(self, message):
        if "Sleeping" in message or "Detected" in message and " ad" in message:
            self.events.append(safe(message))

    def warning(self, message):
        self.messages.append(safe(message))

    error = warning


def extractor_trial(method, url, output, row):
    if method == "youtube_dl":
        sys.path.insert(0, str(ROOT / "referral/youtube-dl"))
        import youtube_dl as module
    else:
        import yt_dlp as module
    row["version"] = module.version.__version__
    logger = Logger()
    hooks = []
    start = time.monotonic()

    def progress(event):
        hooks.append((event.get("status"), time.monotonic() - start))

    axis = "width" if "/shorts/" in url else "height"
    opts = {
        "format": (
            f"bestvideo[ext=mp4][{axis}<=1080]+bestaudio[ext=m4a]/"
            f"best[ext=mp4][{axis}<=1080]/best[{axis}<=1080]"
        ),
        "outtmpl": str(output / "video.%(ext)s"),
        "merge_output_format": "mp4",
        "noplaylist": True,
        "cachedir": False,
        "socket_timeout": 20,
        "retries": 1,
        "fragment_retries": 1,
        "extractor_retries": 1,
        "concurrent_fragment_downloads": 1,
        "logger": logger,
        "progress_hooks": [progress],
        "quiet": True,
        "no_warnings": False,
        "js_runtimes": {"node": {}},
    }
    if os.environ.get("BENCHMARK_H264") == "1":
        # Fixed itags keep the controlled round at 1080p H.264/AAC.
        opts["format"] = "137+bestaudio[format_id^=140]"
        row["selection_policy"] = "fixed_137_h264_1080p_plus_140_family_aac"
    row["failed_stage"] = "metadata_resolve"
    try:
        with module.YoutubeDL(opts) as client:
            info = client.extract_info(url, download=False)
            row["metadata_resolve_seconds"] = time.monotonic() - start
            for key in (
                "id",
                "title",
                "duration",
                "width",
                "height",
                "format_id",
                "vcodec",
                "acodec",
                "fps",
                "view_count",
                "like_count",
                "upload_date",
            ):
                row[key] = info.get(key)
            row["subtitle_languages"] = sorted((info.get("subtitles") or {}).keys())
            row["automatic_caption_languages"] = sorted(
                (info.get("automatic_captions") or {}).keys()
            )
            row["description_characters"] = len(info.get("description") or "")
            row["failed_stage"] = "transfer_mux"
            transfer_start = time.monotonic()
            client.process_info(info)
            row["transfer_mux_seconds"] = time.monotonic() - transfer_start
            row["success"] = True
            row.pop("failed_stage", None)
    finally:
        row["warnings"] = logger.messages[-12:]
        row["diagnostic_events"] = logger.events[-8:]
        row["total_seconds"] = time.monotonic() - start
        downloading = [at for status, at in hooks if status == "downloading"]
        finished = [at for status, at in hooks if status == "finished"]
        if downloading:
            row["first_progress_seconds"] = downloading[0]
        if finished:
            row["last_transfer_finished_seconds"] = finished[-1]
            row["post_transfer_seconds"] = row["total_seconds"] - finished[-1]


def main():
    method, url, destination = sys.argv[1:4]
    output = Path(destination).resolve()
    output.mkdir(parents=True, exist_ok=True)
    row = {"method": method, "url": url, "success": False}
    try:
        extractor_trial(method, url, output, row)
    except Exception as error:  # noqa: BLE001 - record provider failures, redact URLs
        row.update(success=False, error_type=type(error).__name__, error=safe(error))
    (output / "method.json").write_text(json.dumps(row, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(row, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
