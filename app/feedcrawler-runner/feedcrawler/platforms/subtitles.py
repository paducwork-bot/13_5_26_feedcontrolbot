"""Optional subtitle sidecars from platform detail responses, never descriptions."""

from __future__ import annotations

import asyncio
import json
import math
import re
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urljoin, urlsplit

from feedcrawler._vendor.dtk.core.types import Platform
from feedcrawler._vendor.dtk.media.domains import is_media_url

MAX_BYTES = 2 * 1024 * 1024
MAX_TRACKS = 12
TIMEOUT_SECONDS = 20


class SubtitleError(RuntimeError):
    pass


@dataclass
class Track:
    language: str
    format: str
    urls: tuple[str, ...] = field(repr=False)
    source: str = "unspecified"


def tracks_from_payload(platform, payload):
    item = (
        (payload.get("itemInfo") or {}).get("itemStruct")
        if platform == "tiktok"
        else payload.get("aweme_detail")
    )
    if not isinstance(item, dict):
        return []
    video = item.get("video") or {}
    groups = []
    for key, child in (("claInfo", "captionInfos"), ("cla_info", "caption_infos")):
        groups.extend((video.get(key) or {}).get(child) or [])
    primary_count = len(groups)
    groups.extend(video.get("subtitleInfos") or [])
    for sticker in item.get("interaction_stickers") or []:
        info = sticker.get("auto_video_caption_info") or {}
        for caption in info.get("auto_captions") or []:
            groups.append({**caption, "captionFormat": "creator_caption"})
    tracks, seen = [], {}
    for index, entry in enumerate(groups):
        if not isinstance(entry, dict):
            continue
        language = (
            entry.get("languageCode")
            or entry.get("LanguageCodeName")
            or entry.get("lang")
            or entry.get("language")
            or "und"
        )
        language = re.sub(r"[^a-zA-Z0-9_-]", "_", str(language))[:40] or "und"
        fmt = {"webvtt": "vtt", "vtt": "vtt", "srt": "srt", "creator_caption": "json"}.get(
            str(entry.get("captionFormat") or entry.get("Format") or "").lower()
        )
        if not fmt:
            continue
        url = entry.get("url") or entry.get("Url")
        urls = (url.get("url_list") or []) if isinstance(url, dict) else [url]
        urls = list(
            dict.fromkeys(
                u
                for u in [*urls, *(entry.get("urlList") or [])]
                if isinstance(u, str) and u.startswith(("https://", "http://"))
            )
        )
        if not urls:
            continue
        source = (
            "translated"
            if entry.get("isOriginalCaption") is False or entry.get("Source") == "MT"
            else (
                "automatic"
                if entry.get("isAutoGen") or entry.get("Source") == "ASR" or fmt == "json"
                else "unspecified"
            )
        )
        # subtitleInfos repeats the richer claInfo tracks under different language aliases.
        language_id = str(entry.get("languageID") or entry.get("LanguageID") or language)
        key = (language_id, fmt)
        if key in seen:
            existing = seen[key]
            existing.urls = tuple(dict.fromkeys([*existing.urls, *urls]))
            continue
        if index >= primary_count and any(set(urls) & set(t.urls) for t in tracks):
            continue
        track = Track(language, fmt, tuple(urls), source)
        seen[key] = track
        tracks.append(track)
    source_rank = {"unspecified": 0, "automatic": 1, "translated": 2}
    tracks.sort(key=lambda track: source_rank.get(track.source, 1))
    return tracks


async def fetch(http, platform, headers_for, url):
    for _ in range(6):
        if not is_media_url(url, Platform(platform)):
            raise SubtitleError("subtitle_untrusted_url")
        if urlsplit(url).scheme == "http":
            url = "https:" + url[5:]
        headers = {**headers_for(url), "Accept-Encoding": "identity"}
        async with http.stream("GET", url, headers=headers) as response:
            if response.is_redirect:
                url = urljoin(url, response.headers["location"])
                continue
            if response.status_code != 200:
                raise SubtitleError(f"subtitle_http_{response.status_code}")
            if "text/html" in response.headers.get("content-type", "").lower():
                raise SubtitleError("subtitle_html_response")
            expected = response.headers.get("content-length")
            if expected and int(expected) > MAX_BYTES:
                raise SubtitleError("subtitle_too_large")
            body = bytearray()
            async for chunk in response.aiter_bytes():
                body.extend(chunk)
                if len(body) > MAX_BYTES:
                    raise SubtitleError("subtitle_too_large")
            if not body or (
                expected
                and not response.headers.get("content-encoding")
                and len(body) != int(expected)
            ):
                raise SubtitleError("subtitle_incomplete")
            return bytes(body)
    raise SubtitleError("subtitle_redirect_limit")


def stamp(ms):
    ms = round(ms)
    hours, ms = divmod(ms, 3600000)
    minutes, ms = divmod(ms, 60000)
    seconds, ms = divmod(ms, 1000)
    return f"{hours:02}:{minutes:02}:{seconds:02},{ms:03}"


def validate_srt(text):
    blocks = re.split(r"\n\s*\n", text.strip())
    for block in blocks:
        lines = block.splitlines()
        if len(lines) < 3 or not lines[0].isdigit() or not any(s.strip() for s in lines[2:]):
            raise SubtitleError("subtitle_invalid_cues")
        match = re.fullmatch(
            r"(\d{2,}):(\d{2}):(\d{2}),(\d{3}) --> (\d{2,}):(\d{2}):(\d{2}),(\d{3})", lines[1]
        )
        if not match:
            raise SubtitleError("subtitle_invalid_timing")
        numbers = list(map(int, match.groups()))
        start, end = [
            ((h * 60 + m) * 60 + s) * 1000 + ms for h, m, s, ms in (numbers[:4], numbers[4:])
        ]
        if end <= start or any(numbers[i] > 59 for i in (1, 2, 5, 6)):
            raise SubtitleError("subtitle_invalid_timing")
    return len(blocks)


async def convert(body, fmt):
    text = body.decode("utf-8-sig").replace("\r\n", "\n").replace("\r", "\n")
    if fmt == "json":
        utterances = json.loads(text).get("utterances")
        if not isinstance(utterances, list) or not utterances:
            raise SubtitleError("subtitle_no_utterances")
        cues, clean = [], []
        for cue in utterances:
            start, end = float(cue["start_time"]), float(cue["end_time"])
            content = cue["text"]
            if not isinstance(content, str) or not content.strip():
                continue
            if (
                not math.isfinite(start)
                or not math.isfinite(end)
                or not 0 <= start < end <= 86400000
            ):
                raise SubtitleError("subtitle_invalid_timing")
            content = re.sub(r"\n\s*\n", "\n", content.strip())
            clean.append({"start_time": start, "end_time": end, "text": content})
            cues.append(f"{len(cues) + 1}\n{stamp(start)} --> {stamp(end)}\n{content}")
        srt = "\n\n".join(cues) + "\n"
        original = json.dumps({"utterances": clean}, ensure_ascii=False).encode("utf-8")
    else:
        if fmt == "vtt" and not text.startswith("WEBVTT"):
            raise SubtitleError("subtitle_invalid_vtt")
        if fmt == "srt":
            validate_srt(text)
        process = await asyncio.create_subprocess_exec(
            "ffmpeg",
            "-v",
            "error",
            "-nostdin",
            "-protocol_whitelist",
            "pipe",
            "-f",
            "webvtt" if fmt == "vtt" else "srt",
            "-i",
            "pipe:0",
            "-f",
            "srt",
            "pipe:1",
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            out, _ = await asyncio.wait_for(process.communicate(text.encode("utf-8")), 5)
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        if process.returncode or len(out) > MAX_BYTES:
            raise SubtitleError("subtitle_conversion_failed")
        srt, original = out.decode("utf-8"), text.encode("utf-8")
    return original, srt, validate_srt(srt)


def error_code(error):
    return str(error) if isinstance(error, SubtitleError) else type(error).__name__


async def download(http, platform, headers_for, tracks, output: Path):
    report = {"status": "no_tracks_returned", "track_count": len(tracks), "tracks": []}

    async def work():
        staging = output / ".pending"
        staging.mkdir(exist_ok=True)
        for i, track in enumerate(tracks[:MAX_TRACKS], 1):
            row = {
                "language": track.language,
                "source": track.source,
                "status": "pending",
                "files": [],
            }
            report["tracks"].append(row)
            for url in track.urls:
                try:
                    body = await fetch(http, platform, headers_for, url)
                    original, srt, count = await convert(body, track.format)
                    stem = f"subtitle_{i:02}_{track.language}"
                    contents = {
                        f"{stem}.{track.format}": original,
                        f"{stem}.srt": srt.encode("utf-8"),
                    }
                    for name, data in contents.items():
                        (staging / name).write_bytes(data)
                    for name in contents:
                        (staging / name).replace(output / name)
                    row.update(status="downloaded", files=list(contents), cues=count)
                    row.pop("error", None)
                    break
                except Exception as error:
                    row.update(status="failed", error=error_code(error))

    if tracks:
        try:
            await asyncio.wait_for(work(), TIMEOUT_SECONDS)
        except TimeoutError:
            report["error"] = "subtitle_timeout"
            for row in report["tracks"]:
                if row["status"] == "pending":
                    row.update(status="failed", error="subtitle_timeout")
        except Exception as error:
            report["error"] = error_code(error)
        successes = sum(row["status"] == "downloaded" for row in report["tracks"])
        report["status"] = (
            "downloaded" if successes == len(tracks) else "partial" if successes else "failed"
        )
        if len(tracks) > MAX_TRACKS:
            report["skipped_track_limit"] = len(tracks) - MAX_TRACKS
    pending = output / ".pending" / "subtitles.json"
    pending.parent.mkdir(exist_ok=True)
    pending.write_text(json.dumps(report, indent=2) + "\n")
    pending.replace(output / "subtitles.json")
    return report
