"""Download the highest returned DASH rendition and subtitles using saved login.

Cookies stay in memory, are scoped to Bilibili API domains, and are never sent to
CDNs or written to reports. No Telegram/cloud operations or platform activation.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import time
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from saved_browser_session import install_cookies, read_session
from smoke_bilibili import (
    API,
    HEADERS,
    Platform,
    api,
    is_media_url,
    keys_from_nav,
    safe_error,
    save,
    subtitles,
    transfer,
)


def range_transfer(client, url, path, result):
    if url.startswith("http://"):
        url = "https://" + url[7:]
    if not is_media_url(url, Platform.BILIBILI) or urlsplit(url).scheme != "https":
        raise RuntimeError("cdn_url_not_allowed")
    partial = path.with_suffix(path.suffix + ".part")
    offset, total, etag = 0, None, None
    deadline = time.perf_counter() + 600
    result["range_requests"] = 0
    with partial.open("wb") as output:
        while total is None or offset < total:
            end = offset + 4 * 1024 * 1024 - 1
            for attempt in range(3):
                if time.perf_counter() > deadline:
                    raise RuntimeError("range_transfer_timeout")
                try:
                    result["range_requests"] += 1
                    with client.stream(
                        "GET",
                        url,
                        headers={
                            "Cookie": "",
                            "Accept-Encoding": "identity",
                            "Range": f"bytes={offset}-{end}",
                        },
                    ) as response:
                        if response.status_code == 200 and offset == 0:
                            raise RuntimeError("range_not_supported")
                        if response.status_code != 206:
                            raise RuntimeError(f"cdn_http_{response.status_code}")
                        match = re.fullmatch(
                            r"bytes (\d+)-(\d+)/(\d+)", response.headers.get("content-range", "")
                        )
                        if not match:
                            raise RuntimeError("invalid_content_range")
                        start_at, end_at, size = map(int, match.groups())
                        if start_at != offset or end_at != min(end, size - 1):
                            raise RuntimeError("unexpected_content_range")
                        if size > 512 * 1024 * 1024 or (total is not None and size != total):
                            raise RuntimeError("range_size_mismatch")
                        current_etag = response.headers.get("etag")
                        if etag is not None and current_etag != etag:
                            raise RuntimeError("range_etag_changed")
                        body = bytearray()
                        for chunk in response.iter_raw():
                            body.extend(chunk)
                            if len(body) > end_at - start_at + 1:
                                raise RuntimeError("range_overflow")
                            if time.perf_counter() > deadline:
                                raise RuntimeError("range_transfer_timeout")
                        if len(body) != end_at - start_at + 1:
                            raise RuntimeError("incomplete_range")
                        # Append only complete verified ranges; retries cannot duplicate bytes.
                        output.write(body)
                        offset, total, etag = end_at + 1, size, current_etag
                        break
                except httpx.HTTPError:
                    if attempt == 2:
                        raise
            else:
                raise RuntimeError("range_retries_exhausted")
    partial.replace(path)
    return total


def download_stream(client, stream, dest, result):
    mirrors = list(
        dict.fromkeys(
            [
                stream.get("baseUrl") or stream.get("base_url"),
                *(stream.get("backupUrl") or stream.get("backup_url") or []),
            ]
        )
    )
    mirrors = [url for url in mirrors if url]
    mirrors.sort(key=lambda url: "akamaized.net" in (urlsplit(url).hostname or ""))
    attempts = []
    result["attempts"] = attempts
    for url in mirrors:
        attempt = {"host": urlsplit(url).hostname}
        attempts.append(attempt)
        start = time.perf_counter()
        try:
            try:
                size = range_transfer(client, url, dest, attempt)
            except RuntimeError as error:
                if str(error) != "range_not_supported":
                    raise
                size = transfer(client, url, dest, 512 * 1024 * 1024, start + 600)
            attempt.update(
                status="downloaded", bytes=size, seconds=round(time.perf_counter() - start, 3)
            )
            return
        except Exception as error:
            attempt.update(
                status="failed",
                error=safe_error(error),
                seconds=round(time.perf_counter() - start, 3),
            )
    raise RuntimeError("all_dash_mirrors_failed")


def video_summary(stream):
    return {
        key: stream.get(key)
        for key in ("id", "width", "height", "frameRate", "codecs", "bandwidth")
    }


def run_video(client, cdn, keys, bvid, dest, row, checkpoint):
    detail = api(client, keys, "/x/web-interface/wbi/view", {"bvid": bvid})
    if detail.get("bvid") != bvid:
        raise RuntimeError("video_id_mismatch")
    page = detail["pages"][0]
    cid = page["cid"]
    row.update(
        title=detail.get("title"),
        cid=cid,
        part=1,
        total_parts=len(detail["pages"]),
        expected_duration=page.get("duration"),
    )
    save(
        dest / "metadata.json",
        {
            key: detail.get(key)
            for key in ("bvid", "title", "desc", "duration", "pubdate", "owner", "stat", "pages")
        },
    )
    row["subtitles"] = subtitles(client, keys, bvid, cid, dest)
    for track in row["subtitles"].get("files", []):
        if track.get("status") == "downloaded":
            probe = subprocess.run(
                [
                    "ffprobe",
                    "-v",
                    "error",
                    "-show_entries",
                    "stream=codec_name",
                    "-of",
                    "json",
                    str(dest / track["srt"]),
                ],
                capture_output=True,
                text=True,
                check=True,
                timeout=30,
            )
            track["srt_probe"] = json.loads(probe.stdout)
    params = {"bvid": bvid, "cid": cid, "qn": 127, "fnval": 4048, "fnver": 0, "fourk": 1}
    streams = api(client, keys, "/x/player/wbi/playurl", params)
    row["advertised_formats"] = [
        {key: f.get(key) for key in ("quality", "new_description", "need_login", "need_vip")}
        for f in streams.get("support_formats", [])
    ]
    dash = streams.get("dash") or {}
    videos, audios = dash.get("video") or [], dash.get("audio") or []
    if not videos or not audios:
        raise RuntimeError("dash_audio_or_video_missing")
    row["returned_videos"] = [video_summary(v) for v in videos]
    row["requested_quality"] = 127
    row["returned_quality"] = streams.get("quality")
    # Keep the largest resolution/quality offered. Prefer HEVC at equal quality
    # to reduce transfer size; decoding verifies the chosen codec is supported.
    best = max(
        videos,
        key=lambda v: (
            v.get("width", 0) * v.get("height", 0),
            v.get("id", 0),
            str(v.get("codecs", "")).startswith(("hev1", "hvc1")),
            v.get("bandwidth", 0),
        ),
    )
    audio = max(audios, key=lambda a: a.get("bandwidth", 0))
    row["selected_video"] = video_summary(best)
    row["quality_probes"] = []
    for quality in sorted(
        {f["quality"] for f in row["advertised_formats"] if f.get("quality", 0) > best["id"]},
        reverse=True,
    ):
        probe = api(client, keys, "/x/player/wbi/playurl", {**params, "qn": quality})
        row["quality_probes"].append(
            {
                "requested": quality,
                "returned": probe.get("quality"),
                "available_ids": sorted(
                    {v["id"] for v in (probe.get("dash") or {}).get("video", [])}
                ),
            }
        )
    row["status"] = "downloading"
    checkpoint()
    print(
        json.dumps(
            {
                "bvid": bvid,
                "stage": "metadata_and_subtitles_ready",
                "selected": row["selected_video"],
                "subtitles": row["subtitles"],
            },
            ensure_ascii=False,
        ),
        flush=True,
    )
    row["video_transfer"], row["audio_transfer"] = {}, {}
    download_stream(cdn, best, dest / "video_only.m4s", row["video_transfer"])
    checkpoint()
    download_stream(cdn, audio, dest / "audio_only.m4s", row["audio_transfer"])
    checkpoint()
    pending = dest / "video.pending.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-nostdin",
            "-i",
            str(dest / "video_only.m4s"),
            "-i",
            str(dest / "audio_only.m4s"),
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-c",
            "copy",
            "-movflags",
            "+faststart",
            str(pending),
        ],
        check=True,
        capture_output=True,
        timeout=120,
    )
    probe = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type,codec_name,width,height:format=duration,size",
            "-of",
            "json",
            str(pending),
        ],
        check=True,
        capture_output=True,
        text=True,
        timeout=30,
    )
    row["probe"] = json.loads(probe.stdout)
    v = next(s for s in row["probe"]["streams"] if s["codec_type"] == "video")
    if (v["width"], v["height"]) != (best["width"], best["height"]):
        raise RuntimeError("resolution_mismatch")
    if not any(s["codec_type"] == "audio" for s in row["probe"]["streams"]):
        raise RuntimeError("missing_audio")
    if abs(float(row["probe"]["format"]["duration"]) - page["duration"]) > 3:
        raise RuntimeError("duration_mismatch")
    decoded = subprocess.run(
        ["ffmpeg", "-v", "error", "-xerror", "-nostdin", "-i", str(pending), "-f", "null", "-"],
        capture_output=True,
        timeout=300,
        check=False,
    )
    if decoded.returncode or decoded.stderr.strip():
        raise RuntimeError("full_decode_failed")
    pending.replace(dest / "video.mp4")
    row.update(status="downloaded_and_validated", full_decode_passed=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--ids", nargs="+", default=["BV1EXyGzhEGQ", "BV12N4y1M7rh"])
    args = parser.parse_args()
    if any(not re.fullmatch(r"BV[0-9A-Za-z]{10}", value) for value in args.ids):
        parser.error("Expected Bilibili BV IDs")
    args.output.mkdir(parents=True, exist_ok=False)
    cookies, ua = read_session(
        "https://www.bilibili.com/", [API + "/", "https://www.bilibili.com/"]
    )
    report = {
        "started_at": datetime.now(UTC).isoformat(),
        "session": "saved_chrome_profile",
        "results": [],
    }
    headers = {**HEADERS, "User-Agent": ua}
    with (
        httpx.Client(headers=headers, timeout=30, trust_env=False) as client,
        httpx.Client(headers=headers, timeout=30, trust_env=False) as cdn,
    ):
        install_cookies(client, cookies)
        nav = client.get(API + "/x/web-interface/nav").json()
        data = nav.get("data") or {}
        report.update(
            logged_in=bool(data.get("isLogin")),
            vip_active=bool((data.get("vip") or {}).get("status")),
        )
        if not report["logged_in"]:
            save(args.output / "results.json", report)
            raise SystemExit("saved_bilibili_session_not_logged_in")
        keys = keys_from_nav(nav)
        print("Saved Bilibili login confirmed; Chrome closed; starting API/CDN checks.", flush=True)
        for bvid in args.ids:
            row = {"bvid": bvid, "url": f"https://www.bilibili.com/video/{bvid}"}
            report["results"].append(row)
            dest = args.output / bvid
            dest.mkdir()
            start = time.perf_counter()

            def checkpoint():
                save(args.output / "results.json", report)

            try:
                run_video(client, cdn, keys, bvid, dest, row, checkpoint)
            except Exception as error:
                row.update(status="failed", error=safe_error(error))
            row["total_seconds"] = round(time.perf_counter() - start, 3)
            checkpoint()
            print(json.dumps(row, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
