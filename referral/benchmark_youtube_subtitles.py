"""Subtitle-only checks, separate from media latency measurements."""

import json
import re
import sys
import time
from pathlib import Path

from benchmark_youtube_worker import ROOT, Logger, safe


def main():
    method, url, destination = sys.argv[1:4]
    if method == "youtube_dl":
        sys.path.insert(0, str(ROOT / "referral/youtube-dl"))
        import youtube_dl as module
    else:
        import yt_dlp as module
    output = Path(destination)
    output.mkdir(parents=True, exist_ok=True)
    logger = Logger()
    row = {"method": method, "url": url, "tracks": []}
    begin = time.monotonic()
    try:
        with module.YoutubeDL(
            {
                "logger": logger,
                "quiet": True,
                "cachedir": False,
                "skip_download": True,
                "noplaylist": True,
                "writesubtitles": True,
                "writeautomaticsub": True,
                "subtitleslangs": ["en", "vi"],
                "subtitlesformat": "vtt",
                "outtmpl": str(output / "subtitle.%(ext)s"),
                "socket_timeout": 15,
                "retries": 1,
                "extractor_retries": 1,
                "js_runtimes": {"node": {}},
            }
        ) as client:
            info = client.extract_info(url, download=True)
            row["manual_languages"] = sorted((info.get("subtitles") or {}).keys())
            row["automatic_language_count"] = len(info.get("automatic_captions") or {})
    except Exception as error:  # noqa: BLE001 - record provider failures, redact URLs
        row.update(error_type=type(error).__name__, error=safe(error))
    for file in output.glob("*.vtt"):
        content = file.read_text()
        cues = len(re.findall(r"\d{2}:\d{2}[^\n]* --> \d{2}:\d{2}", content))
        row["tracks"].append(
            {
                "file": file.name,
                "bytes": file.stat().st_size,
                "cues": cues,
                "valid_vtt": content.lstrip().startswith("WEBVTT") and cues > 0,
            }
        )
    row.update(seconds=time.monotonic() - begin, warnings=logger.messages[-8:])
    (output / "subtitles.json").write_text(json.dumps(row, indent=2) + "\n")
    print(json.dumps(row), flush=True)


if __name__ == "__main__":
    main()
