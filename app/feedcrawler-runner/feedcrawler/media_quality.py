"""Video/audio quality selection, ffprobe inspection, and <720p Telegram alerts."""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from feedcrawler.config import runner_data_dir

LOGGER = logging.getLogger(__name__)

DEFAULT_MIN_VIDEO_SHORT_SIDE = 720
DEFAULT_MAX_VIDEO_SHORT_SIDE = 1440
ALERT_DEDUPE_WINDOW_SECONDS = 24 * 3600

# Matches resolution hints inside TikTok/Douyin gear names such as:
# normal_1080_0, adapt_lowest_1080_1, normal_720_0, bytevc1_1080p_123456, h265_540p
_GEAR_RES_RE = re.compile(
    r"(?:^|[^0-9])(4320|2160|1440|1080|720|576|540|480|360|240)(?:p)?(?:$|[^0-9])",
    re.IGNORECASE,
)


def min_video_short_side() -> int:
    raw = os.environ.get("CRAWLER_MIN_VIDEO_HEIGHT", str(DEFAULT_MIN_VIDEO_SHORT_SIDE)).strip()
    try:
        value = int(raw)
    except ValueError:
        return DEFAULT_MIN_VIDEO_SHORT_SIDE
    return max(144, min(value, 4320))


def max_video_short_side() -> int | None:
    """Return max target video short-side resolution (``None`` means uncapped)."""
    raw = os.environ.get("CRAWLER_MAX_VIDEO_HEIGHT", str(DEFAULT_MAX_VIDEO_SHORT_SIDE)).strip()
    if raw.lower() in {"0", "none", "off", "unlimited"}:
        return None
    try:
        value = int(raw)
    except ValueError:
        return max(min_video_short_side(), DEFAULT_MAX_VIDEO_SHORT_SIDE)
    if value <= 0:
        return None
    return max(min_video_short_side(), min(value, 4320))


def _resolve_max_short_side(max_short_side: int | None) -> int | None:
    if max_short_side is None:
        return max_video_short_side()
    value = int(max_short_side)
    if value <= 0:
        return None
    return max(144, min(value, 4320))


def yt_dlp_video_format_options(
    *,
    max_short_side: int | None = None,
) -> tuple[str, list[str]]:
    """Return orientation-safe ``(format, format_sort)`` preferring up to ``max_short_side``.

    Uses ``yt-dlp``'s ``res:<N>`` sort token (which compares ``min(width, height)``) instead of
    ``[height<=N]`` so vertical Shorts/portrait videos (e.g. ``1080x1920`` or ``1440x2560``) are
    never accidentally downgraded while 4K (``2160p+``) streams are skipped whenever a lower
    stream exists. Putting ``lang`` first keeps original audio ahead of dubbed tracks.
    """
    cap = _resolve_max_short_side(max_short_side)
    res_token = f"res:{cap}" if cap is not None else "res"
    return (
        "bestvideo+bestaudio/best",
        ["lang", res_token, "fps", "hdr:12", "vbr", "abr", "ext:mp4:m4a"],
    )


def quality_alerts_enabled() -> bool:
    raw = os.environ.get("QUALITY_ALERT_ENABLED", "true").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def _optional_int(value: object) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(round(value))
    if isinstance(value, str):
        cleaned = value.strip()
        if cleaned.isdigit():
            return int(cleaned)
        try:
            return int(round(float(cleaned)))
        except ValueError:
            return None
    return None


def _optional_positive_int(value: object) -> int | None:
    parsed = _optional_int(value)
    return parsed if parsed is not None and parsed > 0 else None


def parse_resolution_hint(*labels: object) -> int:
    """Extract a standard short-side height (e.g. 1080, 720, 540) from gear/ratio labels."""
    for raw in labels:
        if not isinstance(raw, str) or not raw.strip():
            continue
        match = _GEAR_RES_RE.search(raw)
        if match:
            val = int(match.group(1))
            # TikTok labels 576x1024 streams as both 540p and 576p; keep actual value
            return val
    return 0


def gear_tier_rank(gear_name: str | None) -> int:
    """Rank TikTok/Douyin gear tiers within the same resolution (higher is better)."""
    name = str(gear_name or "").strip().lower()
    if not name:
        return 2
    if "origin" in name or "highest" in name or "hdr" in name:
        return 4
    if "normal" in name or "high" in name:
        return 3
    if "lowest" in name:
        return 0
    if "lower" in name or "low" in name:
        return 1
    return 2


def codec_tiebreak_rank(codec: str | None, *, is_h265: bool = False) -> int:
    """Tiebreak preference at identical resolution, tier, FPS, and bitrate."""
    low = str(codec or "").strip().lower()
    if any(tok in low for tok in ("h264", "avc")):
        return 2
    if is_h265 or any(tok in low for tok in ("h265", "hevc", "hvc1", "hev1", "bytevc1")):
        return 1
    return 0


def _collect_urls(value: object) -> list[str]:
    urls: list[str] = []
    if isinstance(value, str):
        cand = value.strip()
        if cand.startswith(("http://", "https://")):
            urls.append(cand)
    elif isinstance(value, list):
        for entry in value:
            urls.extend(_collect_urls(entry))
    elif isinstance(value, dict):
        for key in ("UrlList", "urlList", "url_list", "url", "uri"):
            if key in value:
                urls.extend(_collect_urls(value[key]))
    return list(dict.fromkeys(urls))


def _stream_sort_key(entry: dict[str, Any]) -> tuple[int, int, int, int, int, int, int, int]:
    return (
        int(entry.get("short_side") or 0),
        int(entry.get("area") or 0),
        int(entry.get("tier_rank") or 0),
        int(entry.get("fps") or 0),
        int(entry.get("bitrate") or 0),
        int(entry.get("size_bytes") or 0),
        int(entry.get("codec_rank") or 0),
        int(entry.get("clean_play_rank") or 0),
    )


def _capped_stream_sort_key(
    entry: dict[str, Any],
    max_short_side: int | None,
) -> tuple[int, int, int, int, int, int, int, int, int]:
    base = _stream_sort_key(entry)
    ss = base[0]
    if max_short_side is None or ss == 0 or ss <= max_short_side:
        return (1, ss, *base[1:])
    # Place over-cap streams (e.g. 4K 2160p) behind within-cap streams, preferring the closest one
    # only as a last-resort fallback when nothing within cap is downloadable.
    return (0, -ss, *base[1:])


def rank_direct_api_video_streams(
    platform: str,
    media: dict[str, Any],
    content: Any = None,
    *,
    min_short_side: int | None = None,
    max_short_side: int | None = None,
) -> dict[str, Any]:
    """Rank clean TikTok/Douyin video streams, preferring highest quality up to ``max_short_side``.

    Reads rich per-gear metadata (``bitrateInfo`` / ``bit_rate``) directly from
    ``content.raw`` when available so that 1080p/2K (1440p) and high-bitrate streams
    are preferred over the default web-player ``playAddr`` (which is frequently
    540p with 32 kbps audio on TikTok), while skipping over-cap 4K streams unless
    no stream within ``max_short_side`` succeeds. Pass ``max_short_side=0`` (or set
    ``CRAWLER_MAX_VIDEO_HEIGHT=0``) to disable the upper cap.

    Returns a dict with:
      - ``ranked_streams``: list of normalized stream dicts (best within-cap first)
      - ``preferred_streams``: streams with ``min_short_side <= short_side <= max_short_side``
        (or unknown resolution when no resolution metadata exists)
      - ``fallback_streams``: streams below ``min_short_side`` or above ``max_short_side``
      - ``available_max_short_side``: highest known short-side resolution across
        all clean streams (0 if unknown)
      - ``target_max_short_side``: highest known short-side resolution within
        ``max_short_side`` (falls back to ``available_max_short_side`` if all exceed cap)
      - ``max_short_side_cap``: resolved upper cap in pixels (or ``None`` when uncapped)
      - ``available_gears``: compact human-readable list of discovered gears
    """
    threshold = min_video_short_side() if min_short_side is None else int(min_short_side)
    cap = _resolve_max_short_side(max_short_side)
    plat = str(platform or "").strip().lower()
    raw = getattr(content, "raw", None)
    raw_video = raw.get("video") if isinstance(raw, dict) else None
    if not isinstance(raw_video, dict):
        raw_video = None

    candidates: list[dict[str, Any]] = []

    def _add_candidate(
        urls: list[str],
        *,
        width: int | None = None,
        height: int | None = None,
        gear_name: str | None = None,
        ratio_hint: str | None = None,
        bitrate: int | None = None,
        size_bytes: int | None = None,
        fps: int | None = None,
        codec: str | None = None,
        is_h265: bool = False,
        clean_play_rank: int = 2,
    ) -> None:
        clean = [u for u in dict.fromkeys(urls) if isinstance(u, str) and u.strip()]
        if not clean:
            return
        w = _optional_positive_int(width)
        h = _optional_positive_int(height)
        short_from_dims = min(w, h) if (w and h) else 0
        short_from_label = parse_resolution_hint(gear_name, ratio_hint)
        # Prefer explicit per-gear dimensions when present; otherwise gear_name hint
        short_side = short_from_dims or short_from_label
        area = (w * h) if (w and h) else (short_side * short_side)
        candidates.append(
            {
                "url": clean[0],
                "urls": clean,
                "width": w,
                "height": h,
                "short_side": short_side,
                "area": area,
                "gear_name": str(gear_name or "").strip() or None,
                "tier_rank": gear_tier_rank(gear_name),
                "fps": _optional_positive_int(fps) or 0,
                "bitrate": _optional_positive_int(bitrate) or 0,
                "size_bytes": _optional_positive_int(size_bytes) or 0,
                "format": codec,
                "codec_rank": codec_tiebreak_rank(codec, is_h265=is_h265),
                "clean_play_rank": clean_play_rank,
                "watermark": False,
            }
        )

    if raw_video is not None and plat == "tiktok":
        top_w = _optional_positive_int(raw_video.get("width"))
        top_h = _optional_positive_int(raw_video.get("height"))
        top_ratio = raw_video.get("ratio") or raw_video.get("definition")
        top_bitrate = _optional_positive_int(raw_video.get("bitrate"))
        top_size = _optional_positive_int(raw_video.get("size"))
        top_codec = raw_video.get("codecType") or raw_video.get("format")

        gears = raw_video.get("bitrateInfo")
        if isinstance(gears, list):
            for gear in gears:
                if not isinstance(gear, dict):
                    continue
                play_addr = gear.get("PlayAddr") or gear.get("playAddr") or gear.get("play_addr")
                if not isinstance(play_addr, dict):
                    continue
                urls = _collect_urls(play_addr)
                gear_name = gear.get("GearName") or gear.get("gearName") or gear.get("gear_name")
                gear_w = _optional_positive_int(
                    play_addr.get("Width") or play_addr.get("width") or gear.get("Width")
                )
                gear_h = _optional_positive_int(
                    play_addr.get("Height") or play_addr.get("height") or gear.get("Height")
                )
                # Only inherit top-level dims if gear_name doesn't contradict them
                hint = parse_resolution_hint(gear_name)
                if not (gear_w and gear_h):
                    if hint and top_w and top_h and abs(min(top_w, top_h) - hint) <= 36:
                        gear_w, gear_h = top_w, top_h
                    elif not hint:
                        gear_w, gear_h = top_w, top_h
                codec_str = str(gear.get("CodecType") or gear.get("codecType") or "")
                _add_candidate(
                    urls,
                    width=gear_w,
                    height=gear_h,
                    gear_name=str(gear_name or ""),
                    ratio_hint=str(top_ratio or "") if not hint else None,
                    bitrate=gear.get("Bitrate") or gear.get("bit_rate"),
                    size_bytes=play_addr.get("DataSize") or play_addr.get("data_size"),
                    fps=gear.get("FPS") or gear.get("fps"),
                    codec=codec_str or (str(top_codec) if top_codec else None),
                    is_h265="265" in codec_str.lower() or "hvc" in codec_str.lower(),
                    clean_play_rank=3,
                )

        # Clean top-level playAddr (never mix downloadAddr ahead of clean streams)
        play_urls = _collect_urls(raw_video.get("playAddr"))
        if play_urls:
            _add_candidate(
                play_urls,
                width=top_w,
                height=top_h,
                ratio_hint=str(top_ratio or ""),
                bitrate=top_bitrate,
                size_bytes=top_size,
                codec=str(top_codec or "") or None,
                clean_play_rank=2,
            )
        # Keep downloadAddr only as last-resort fallback behind clean play URLs
        dl_urls = [u for u in _collect_urls(raw_video.get("downloadAddr")) if u not in play_urls]
        if dl_urls:
            _add_candidate(
                dl_urls,
                width=top_w,
                height=top_h,
                ratio_hint=str(top_ratio or ""),
                bitrate=top_bitrate,
                size_bytes=top_size,
                codec=str(top_codec or "") or None,
                clean_play_rank=0,
            )

    elif raw_video is not None and plat == "douyin":
        top_w = _optional_positive_int(raw_video.get("width"))
        top_h = _optional_positive_int(raw_video.get("height"))
        top_ratio = raw_video.get("ratio")

        gears = raw_video.get("bit_rate")
        if isinstance(gears, list):
            for gear in gears:
                if not isinstance(gear, dict):
                    continue
                play_addr = gear.get("play_addr")
                if not isinstance(play_addr, dict):
                    continue
                urls = _collect_urls(play_addr)
                gear_name = gear.get("gear_name")
                gear_w = _optional_positive_int(play_addr.get("width"))
                gear_h = _optional_positive_int(play_addr.get("height"))
                hint = parse_resolution_hint(gear_name)
                if not (gear_w and gear_h):
                    if hint and top_w and top_h and abs(min(top_w, top_h) - hint) <= 36:
                        gear_w, gear_h = top_w, top_h
                    elif not hint:
                        gear_w, gear_h = top_w, top_h
                is_h265 = bool(_optional_int(gear.get("is_h265")) or gear.get("is_bytevc1"))
                fmt = gear.get("format") or ("h265" if is_h265 else "h264")
                _add_candidate(
                    urls,
                    width=gear_w,
                    height=gear_h,
                    gear_name=str(gear_name or ""),
                    ratio_hint=str(top_ratio or "") if not hint else None,
                    bitrate=gear.get("bit_rate"),
                    size_bytes=play_addr.get("data_size"),
                    fps=gear.get("FPS") or gear.get("fps"),
                    codec=str(fmt),
                    is_h265=is_h265,
                    clean_play_rank=3,
                )

        for addr_key in ("play_addr_h264", "play_addr", "play_addr_265"):
            addr = raw_video.get(addr_key)
            if not isinstance(addr, dict):
                continue
            urls = _collect_urls(addr)
            _add_candidate(
                urls,
                width=addr.get("width") or top_w,
                height=addr.get("height") or top_h,
                ratio_hint=str(top_ratio or ""),
                size_bytes=addr.get("data_size"),
                codec="h265" if addr_key == "play_addr_265" else "h264",
                is_h265=(addr_key == "play_addr_265"),
                clean_play_rank=2,
            )

    # Also merge any clean parsed media streams (covers unit tests & fallback payloads)
    parsed_entries: list[dict[str, Any]] = []
    if isinstance(media.get("video"), dict) and not media["video"].get("watermark"):
        parsed_entries.append(media["video"])
    for stream in media.get("streams") or []:
        if isinstance(stream, dict) and not stream.get("watermark"):
            parsed_entries.append(stream)
    for entry in parsed_entries:
        urls: list[str] = []
        if isinstance(entry.get("url"), str) and entry["url"]:
            urls.append(entry["url"])
        if isinstance(entry.get("urls"), list):
            urls.extend(u for u in entry["urls"] if isinstance(u, str) and u)
        _add_candidate(
            urls,
            width=entry.get("width"),
            height=entry.get("height"),
            gear_name=entry.get("gear_name"),
            bitrate=entry.get("bitrate"),
            size_bytes=entry.get("size_bytes"),
            codec=entry.get("format"),
            clean_play_rank=1,
        )

    candidates.sort(key=lambda entry: _capped_stream_sort_key(entry, cap), reverse=True)

    # Deduplicate mirrors across ranked entries while preserving highest-ranked stream first
    seen_urls: set[str] = set()
    ranked: list[dict[str, Any]] = []
    for cand in candidates:
        fresh_urls = [u for u in cand["urls"] if u not in seen_urls]
        if not fresh_urls:
            continue
        seen_urls.update(fresh_urls)
        ranked.append({**cand, "url": fresh_urls[0], "urls": fresh_urls})

    known_resolutions = [int(c["short_side"]) for c in ranked if int(c["short_side"]) > 0]
    avail_max_short = max(known_resolutions) if known_resolutions else 0
    within_cap_res = (
        [ss for ss in known_resolutions if ss <= cap] if cap is not None else known_resolutions
    )
    target_max_short = max(within_cap_res) if within_cap_res else avail_max_short

    preferred: list[dict[str, Any]] = []
    fallback: list[dict[str, Any]] = []
    for entry in ranked:
        ss = int(entry["short_side"])
        within_cap = cap is None or ss <= cap
        if (ss >= threshold and within_cap) or (ss == 0 and avail_max_short == 0):
            preferred.append(entry)
        else:
            fallback.append(entry)

    gears_summary: list[str] = []
    for entry in ranked[:6]:
        label = entry.get("gear_name") or (
            f"{entry['short_side']}p" if entry.get("short_side") else "unknown"
        )
        br = int(entry.get("bitrate") or 0)
        br_txt = f" {br // 1000}kbps" if br > 0 else ""
        gears_summary.append(f"{label}{br_txt}")

    return {
        "ranked_streams": ranked,
        "preferred_streams": preferred,
        "fallback_streams": fallback,
        "available_max_short_side": avail_max_short,
        "target_max_short_side": target_max_short,
        "max_short_side_cap": cap,
        "available_gears": gears_summary,
    }


def probe_video_quality(path: str | Path) -> dict[str, Any] | None:
    """Inspect a downloaded video file with ffprobe and return quality metrics."""
    file_path = Path(path)
    if not file_path.is_file() or file_path.stat().st_size <= 0:
        return None
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return None
    try:
        proc = subprocess.run(
            [
                ffprobe,
                "-v",
                "error",
                "-show_entries",
                "format=duration,bit_rate,size:"
                "stream=codec_type,codec_name,width,height,bit_rate,r_frame_rate,"
                "sample_rate,channels:"
                "stream_tags=rotate:stream_side_data=rotation",
                "-of",
                "json",
                str(file_path),
            ],
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    try:
        parsed = json.loads(proc.stdout or "{}")
    except json.JSONDecodeError:
        return None

    streams = parsed.get("streams") or []
    video_streams = [s for s in streams if s.get("codec_type") == "video"]
    audio_streams = [s for s in streams if s.get("codec_type") == "audio"]
    if not video_streams:
        return None

    vs = video_streams[0]
    width = _optional_positive_int(vs.get("width"))
    height = _optional_positive_int(vs.get("height"))
    if not width or not height:
        return None

    rotation = 0
    raw_rot = (vs.get("tags") or {}).get("rotate")
    if raw_rot is not None:
        rotation = _optional_int(raw_rot) or 0
    for side_data in vs.get("side_data_list") or []:
        if isinstance(side_data, dict) and "rotation" in side_data:
            rotation = _optional_int(side_data.get("rotation")) or 0
            break
    if abs(rotation) in {90, 270}:
        width, height = height, width

    short_side = min(width, height)
    long_side = max(width, height)
    fmt = parsed.get("format") or {}
    v_bps = _optional_positive_int(vs.get("bit_rate"))
    a_stream = audio_streams[0] if audio_streams else {}
    a_bps = _optional_positive_int(a_stream.get("bit_rate"))
    raw_dur = fmt.get("duration")
    try:
        duration_sec = round(float(raw_dur), 2) if raw_dur not in {None, ""} else None
    except (TypeError, ValueError):
        duration_sec = None

    return {
        "width": width,
        "height": height,
        "short_side": short_side,
        "long_side": long_side,
        "video_codec": str(vs.get("codec_name") or "").lower() or None,
        "video_bitrate_kbps": (v_bps // 1000) if v_bps else None,
        "audio_codec": str(a_stream.get("codec_name") or "").lower() or None,
        "audio_bitrate_kbps": (a_bps // 1000) if a_bps else None,
        "has_audio": bool(audio_streams),
        "duration_sec": duration_sec,
        "size_bytes": _optional_positive_int(fmt.get("size")) or file_path.stat().st_size,
    }


def is_below_min_quality(
    quality: dict[str, Any] | None,
    *,
    min_short_side: int | None = None,
) -> bool:
    if not isinstance(quality, dict):
        return False
    short_side = _optional_positive_int(quality.get("short_side"))
    if not short_side:
        return False
    threshold = min_video_short_side() if min_short_side is None else int(min_short_side)
    return short_side < threshold


def is_missing_audio(quality: dict[str, Any] | None) -> bool:
    """Return True when ffprobe explicitly reports no audio stream on a video."""
    if not isinstance(quality, dict):
        return False
    return "has_audio" in quality and quality.get("has_audio") is False


def needs_quality_warning(
    quality: dict[str, Any] | None,
    *,
    min_short_side: int | None = None,
) -> bool:
    return is_below_min_quality(quality, min_short_side=min_short_side) or is_missing_audio(quality)


def build_low_quality_warning(
    *,
    platform: str,
    quality: dict[str, Any],
    min_short_side: int | None = None,
    available_max_short_side: int | None = None,
    fallback_errors: list[str] | None = None,
    reason_hint: str = "",
) -> str:
    """Build a concise Vietnamese diagnostic explanation for a <720p video."""
    threshold = min_video_short_side() if min_short_side is None else int(min_short_side)
    plat = str(platform or "").strip().lower()
    w = quality.get("width")
    h = quality.get("height")
    short_side = quality.get("short_side")
    v_codec = quality.get("video_codec") or "?"
    v_kbps = quality.get("video_bitrate_kbps")
    a_codec = quality.get("audio_codec") or ("none" if not quality.get("has_audio") else "?")
    a_kbps = quality.get("audio_bitrate_kbps")

    video_desc = f"{w}×{h} ({short_side}p, {v_codec}"
    if v_kbps:
        video_desc += f" {v_kbps}kbps"
    video_desc += ")"

    if not quality.get("has_audio"):
        audio_desc = "không có âm thanh"
    else:
        audio_desc = f"{a_codec}" + (f" {a_kbps}kbps" if a_kbps else "")

    cause = reason_hint.strip()
    if not cause:
        errs = [e for e in (fallback_errors or []) if e]
        avail = int(available_max_short_side or 0)
        missing_audio_only = is_missing_audio(quality) and not is_below_min_quality(
            quality, min_short_side=threshold
        )
        if missing_audio_only:
            cause = (
                f"Video tải về không có track âm thanh "
                f"(đã thử các stream {plat.upper() or 'nguồn'} nhưng không tìm thấy bản có tiếng)."
            )
        elif errs and avail >= threshold:
            cause = (
                f"Nguồn có bản {avail}p nhưng tải lỗi ({', '.join(dict.fromkeys(errs))}), "
                f"phải fallback xuống {short_side}p."
            )
        elif plat == "bilibili":
            cause = (
                f"Bilibili chỉ trả {short_side}p (thường do thiếu cookie đăng nhập "
                "BILIBILI_COOKIES_FILE / SESSDATA để mở 720p/1080p/4K)."
            )
        elif plat in {"tiktok", "douyin"} and avail > 0 and avail < threshold:
            cause = (
                f"API {plat.upper()} chỉ cung cấp tối đa {avail}p cho bài này "
                f"(không có stream >= {threshold}p)."
            )
        elif plat in {"tiktok", "douyin"}:
            cause = f"Nguồn {plat.upper()} chỉ trả được bản {short_side}p (< {threshold}p)."
        else:
            cause = f"Nguồn chỉ tải được {short_side}p (< {threshold}p)."

    return f"Video: {video_desc} · Audio: {audio_desc} · Lý do: {cause}"


def _alert_state_path(data_dir: str | os.PathLike[str] | None = None) -> Path:
    return runner_data_dir(data_dir) / "_state" / "quality_alerts.json"


def _load_alert_state(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _save_alert_state(path: Path, state: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".quality-alert-", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(state, handle, ensure_ascii=False, indent=2, sort_keys=True)
            handle.write("\n")
        os.replace(tmp_name, path)
    finally:
        if os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass


def _resolve_alert_target(
    chat_id: str | None = None,
    thread_id: int | None = None,
) -> tuple[str, int | None]:
    explicit = str(chat_id or "").strip()
    if explicit:
        return explicit, thread_id
    for env_key in ("QUALITY_ALERT_CHAT_ID", "ADMIN_USER_ID"):
        val = os.environ.get(env_key, "").strip()
        if val:
            return val, None
    group_id = os.environ.get("GROUP_CHAT_ID", "").strip()
    if group_id:
        return group_id, thread_id
    return "", None


def notify_low_video_quality(
    *,
    platform: str,
    post_id: str,
    quality: dict[str, Any],
    warning_text: str,
    post_url: str = "",
    profile_url: str = "",
    context: str = "",
    chat_id: str | None = None,
    thread_id: int | None = None,
    data_dir: str | os.PathLike[str] | None = None,
    now: datetime | None = None,
    urlopen_fn=urllib.request.urlopen,
) -> bool:
    """Send a best-effort Telegram alert when a downloaded video is below 720p.

    Deduplicates per ``platform:post_id`` for 24 hours so retries or sample+crawl
    pairs do not spam Telegram. Never raises.
    """
    if not quality_alerts_enabled():
        return False
    token = os.environ.get("BOT_TOKEN", "").strip()
    target_chat, target_thread = _resolve_alert_target(chat_id=chat_id, thread_id=thread_id)
    if not token or not target_chat:
        return False

    plat = str(platform or "").strip().lower()
    pid = str(post_id or "").strip()
    dedupe_key = f"{plat}:{pid}" if plat and pid else ""

    current = now.astimezone(UTC) if now is not None else datetime.now(UTC)
    state_path = _alert_state_path(data_dir)
    state = _load_alert_state(state_path) if dedupe_key else {}
    if dedupe_key:
        prev_raw = state.get(dedupe_key)
        if isinstance(prev_raw, str):
            try:
                prev_dt = datetime.fromisoformat(prev_raw.replace("Z", "+00:00"))
                if prev_dt.tzinfo is None:
                    prev_dt = prev_dt.replace(tzinfo=UTC)
                if current - prev_dt < timedelta(seconds=ALERT_DEDUPE_WINDOW_SECONDS):
                    return False
            except ValueError:
                pass

    threshold = min_video_short_side()
    ctx_part = f" ({context})" if context else ""
    header = (
        f"⚠️ Cảnh báo video thiếu âm thanh [{plat.upper()}]{ctx_part}"
        if is_missing_audio(quality) and not is_below_min_quality(quality, min_short_side=threshold)
        else f"⚠️ Cảnh báo chất lượng video < {threshold}p [{plat.upper()}]{ctx_part}"
    )
    lines = [
        header,
        f"- Bài đăng: {dedupe_key or pid or '(không rõ)'}",
        f"- Chi tiết: {warning_text}",
    ]
    if post_url:
        lines.append(f"- Link bài: {post_url}")
    if profile_url and profile_url != post_url:
        lines.append(f"- Kênh: {profile_url}")

    form: dict[str, Any] = {
        "chat_id": target_chat,
        "text": "\n".join(lines),
        "disable_web_page_preview": "true",
    }
    if target_thread is not None and int(target_thread) > 0:
        form["message_thread_id"] = str(int(target_thread))

    payload = urllib.parse.urlencode(form).encode("utf-8")
    request = urllib.request.Request(
        f"https://api.telegram.org/bot{token}/sendMessage",
        data=payload,
        method="POST",
    )
    try:
        with urlopen_fn(request, timeout=15) as response:
            status = getattr(response, "status", 200)
            if int(status) >= 400:
                return False
    except (OSError, urllib.error.URLError, ValueError):
        return False

    if dedupe_key:
        cutoff = current - timedelta(seconds=ALERT_DEDUPE_WINDOW_SECONDS * 2)
        pruned: dict[str, str] = {}
        for key, raw_ts in state.items():
            if not isinstance(raw_ts, str):
                continue
            try:
                dt = datetime.fromisoformat(raw_ts.replace("Z", "+00:00"))
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=UTC)
                if dt >= cutoff:
                    pruned[key] = raw_ts
            except ValueError:
                continue
        pruned[dedupe_key] = current.isoformat().replace("+00:00", "Z")
        try:
            _save_alert_state(state_path, pruned)
        except OSError:
            pass
    return True
