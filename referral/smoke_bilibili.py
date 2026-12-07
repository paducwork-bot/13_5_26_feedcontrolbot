"""Isolated Bilibili API/CDN and subtitle experiment; never sends to Telegram.

Uses the pinned upstream WBI signer and its progressive MP4 request parameters.
Subtitle discovery is an extra player API probe, not an upstream capability.
Only part 1 of multi-part uploads is downloaded. No account cookies are loaded.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urljoin, urlsplit

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "app/feedcrawler-runner"))

import httpx  # noqa: E402

from feedcrawler._vendor.dtk.core.types import Platform  # noqa: E402
from feedcrawler._vendor.dtk.media.domains import is_media_url  # noqa: E402
from feedcrawler._vendor.dtk.signing.native.wbi import keys_from_nav, sign  # noqa: E402

API = "https://api.bilibili.com"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
    "Referer": "https://www.bilibili.com/",
}
STREAM_PARAMS = {
    "qn": "80",
    "fnval": "1",
    "fnver": "0",
    "fourk": "0",
    "platform": "html5",
    "high_quality": "1",
}
DEFAULT_IDS = ["BV17x411w7KC", "BV1EXyGzhEGQ", "BV12N4y1M7rh"]


def save(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def api(client, keys, path, params):
    query, _ = sign(params, keys, wts=int(time.time()))
    response = client.get(API + path + "?" + query)
    if response.status_code != 200:
        raise RuntimeError(f"api_http_{response.status_code}")
    payload = response.json()
    if payload.get("code") != 0:
        raise RuntimeError(f"api_code_{payload.get('code')}")
    return payload.get("data") or {}


def transfer(client, url, path, limit, deadline):
    if url.startswith("//"):
        url = "https:" + url
    if url.startswith("http://"):
        url = "https://" + url[7:]
    for _ in range(6):
        if not is_media_url(url, Platform.BILIBILI) or urlsplit(url).scheme != "https":
            raise RuntimeError("cdn_url_not_allowed")
        with client.stream("GET", url, headers={"Cookie": ""}) as response:
            if response.is_redirect:
                url = urljoin(url, response.headers["location"])
                continue
            if response.status_code != 200:
                raise RuntimeError(f"cdn_http_{response.status_code}")
            if "text/html" in response.headers.get("content-type", ""):
                raise RuntimeError("cdn_returned_html")
            expected = response.headers.get("content-length")
            if expected and int(expected) > limit:
                raise RuntimeError("media_byte_limit")
            partial = path.with_suffix(path.suffix + ".part")
            size = 0
            with partial.open("wb") as output:
                for chunk in response.iter_bytes():
                    size += len(chunk)
                    if size > limit or time.perf_counter() > deadline:
                        raise RuntimeError("transfer_limit")
                    output.write(chunk)
            if not size or (expected and int(expected) != size):
                raise RuntimeError("incomplete_download")
            partial.replace(path)
            return size
    raise RuntimeError("cdn_redirect_limit")


def timestamp(seconds):
    milliseconds = round(float(seconds) * 1000)
    hours, milliseconds = divmod(milliseconds, 3600000)
    minutes, milliseconds = divmod(milliseconds, 60000)
    seconds, milliseconds = divmod(milliseconds, 1000)
    return f"{hours:02}:{minutes:02}:{seconds:02},{milliseconds:03}"


def subtitles(client, keys, bvid, cid, dest):
    player = api(client, keys, "/x/player/wbi/v2", {"bvid": bvid, "cid": cid})
    tracks = (player.get("subtitle") or {}).get("subtitles") or []
    result = {
        "need_login_subtitle": player.get("need_login_subtitle"),
        "session_logged_in": bool(player.get("login_mid")),
        "track_count": len(tracks),
        "files": [],
    }
    for index, track in enumerate(tracks):
        item = {key: track.get(key) for key in ("lan", "lan_doc", "type", "ai_type")}
        result["files"].append(item)
        if not track.get("subtitle_url"):
            item["status"] = "no_download_url"
            continue
        language = re.sub(r"[^a-zA-Z0-9_-]", "_", str(track.get("lan", "unknown")))
        path = dest / f"subtitle_{index + 1}_{language}.json"
        try:
            transfer(
                client,
                track["subtitle_url"],
                path,
                5 * 1024 * 1024,
                time.perf_counter() + 60,
            )
            body = json.loads(path.read_text(encoding="utf-8"))["body"]
            if not body:
                raise RuntimeError("empty_subtitle")
            cues = []
            for number, cue in enumerate(body, 1):
                if not 0 <= float(cue["from"]) < float(cue["to"]) or not cue["content"]:
                    raise RuntimeError("invalid_subtitle_cue")
                cues.append(
                    f"{number}\n{timestamp(cue['from'])} --> "
                    f"{timestamp(cue['to'])}\n{cue['content']}\n"
                )
            path.with_suffix(".srt").write_text("\n".join(cues) + "\n", encoding="utf-8")
            item.update(
                status="downloaded",
                cues=len(cues),
                json=path.name,
                srt=path.with_suffix(".srt").name,
            )
        except Exception as error:
            item.update(status="failed", error=safe_error(error))
    result["status"] = (
        "login_required"
        if result["need_login_subtitle"] and not tracks
        else "tracks_returned"
        if tracks
        else "no_tracks_returned"
    )
    return result


def safe_error(error):
    # HTTP exception strings can contain expiring signed media URLs.
    return str(error) if type(error) is RuntimeError else type(error).__name__


def video(client, keys, bvid, dest, result, quality):
    started = time.perf_counter()
    detail = api(client, keys, "/x/web-interface/wbi/view", {"bvid": bvid})
    if detail.get("bvid") != bvid:
        raise RuntimeError("video_id_mismatch")
    page = detail["pages"][0]
    cid = page["cid"]
    result.update(
        title=detail.get("title"),
        cid=cid,
        part=1,
        total_parts=len(detail["pages"]),
        expected_duration=page.get("duration"),
    )
    metadata = {
        key: detail.get(key)
        for key in (
            "bvid",
            "aid",
            "title",
            "desc",
            "pubdate",
            "duration",
            "owner",
            "stat",
            "pages",
        )
    }
    save(dest / "metadata.json", metadata)
    (dest / "content.txt").write_text(detail.get("desc") or "", encoding="utf-8")
    result["metadata_seconds"] = round(time.perf_counter() - started, 3)
    try:
        result["subtitles"] = subtitles(client, keys, bvid, cid, dest)
    except Exception as error:
        result["subtitles"] = {"status": "failed", "error": safe_error(error)}
    started = time.perf_counter()
    streams = api(
        client,
        keys,
        "/x/player/wbi/playurl",
        {
            "bvid": bvid,
            "cid": cid,
            **STREAM_PARAMS,
            "qn": str(quality),
            "high_quality": "1" if quality == 80 else "0",
        },
    )
    result["api_quality"] = streams.get("quality")
    segments = streams.get("durl") or []
    if len(segments) != 1:
        raise RuntimeError("expected_one_progressive_file")
    segment = segments[0]
    result["api_media_bytes"] = segment.get("size")
    mirrors = [segment["url"], *(segment.get("backup_url") or [])]
    result["mirror_attempts"] = []
    path = dest / "video.mp4"
    for url in mirrors:
        attempt = {"host": urlsplit(url).hostname}
        result["mirror_attempts"].append(attempt)
        try:
            result["bytes"] = transfer(client, url, path, 256 * 1024 * 1024, started + 180)
            attempt["status"] = "downloaded"
            break
        except Exception as error:
            attempt.update(status="failed", error=safe_error(error))
    else:
        raise RuntimeError("all_cdn_mirrors_failed")
    result["resolve_and_download_seconds"] = round(time.perf_counter() - started, 3)
    probe = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type,codec_name,width,height:format=duration,size",
            "-of",
            "json",
            str(path),
        ],
        capture_output=True,
        text=True,
        timeout=30,
        check=True,
    )
    result["probe"] = json.loads(probe.stdout)
    types = {stream["codec_type"] for stream in result["probe"].get("streams", [])}
    if not {"audio", "video"} <= types:
        raise RuntimeError("missing_audio_or_video")
    if abs(float(result["probe"]["format"]["duration"]) - page["duration"]) > 3:
        raise RuntimeError("duration_mismatch")
    decoded = subprocess.run(
        ["ffmpeg", "-v", "error", "-xerror", "-i", str(path), "-f", "null", "-"],
        capture_output=True,
        timeout=180,
        check=False,
    )
    result["full_decode_passed"] = decoded.returncode == 0 and not decoded.stderr.strip()
    if not result["full_decode_passed"]:
        raise RuntimeError("full_decode_failed")
    result["status"] = "downloaded_and_validated"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--ids", nargs="+", default=DEFAULT_IDS)
    parser.add_argument("--quality", type=int, choices=[16, 32, 64, 80], default=80)
    args = parser.parse_args()
    if any(not re.fullmatch(r"BV[0-9A-Za-z]{10}", value) for value in args.ids):
        parser.error("Each ID must be a Bilibili BV ID")
    args.output.mkdir(parents=True, exist_ok=False)
    report = {
        "started_at": datetime.now(UTC).isoformat(),
        "session": "anonymous_no_account",
        "requested_quality": args.quality,
        "scope": "isolated experiment; first part only; no Telegram or cloud calls",
        "results": [],
    }
    with httpx.Client(headers=HEADERS, timeout=30, trust_env=False) as client:
        nav = client.get(API + "/x/web-interface/nav").json()
        keys = keys_from_nav(nav)
        report["nav_logged_in"] = bool(nav.get("data", {}).get("isLogin"))
        for bvid in args.ids:
            dest = args.output / bvid
            dest.mkdir()
            result = {"bvid": bvid, "url": f"https://www.bilibili.com/video/{bvid}"}
            report["results"].append(result)
            try:
                video(client, keys, bvid, dest, result, args.quality)
            except Exception as error:
                result.update(status="failed", error=safe_error(error))
            save(args.output / "results.json", report)
            print(json.dumps(result, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
