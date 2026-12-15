"""Resumable warehouse-wide video & audio quality upgrader (min 720p, push to max).

Upgrades existing local Video Warehouse bundles without breaking warehouse invariants:
- Phase 0 (local): consolidates multi-video bundles (e.g. video.mp4 + video_02.mp4) by
  promoting the highest-quality file to canonical ``media/video.*``, deleting inferior
  duplicates, and upgrading missing/degraded ``audio/audio.m4a``.
- Phase 1 (YouTube): inspects available formats via yt-dlp and downloads uncapped max
  video + audio (4K/1440p/1080p + Opus/best AAC) whenever strictly better or audio missing.
- Phase 2 (Douyin & TikTok): opens one shared Chrome/DirectClient session per platform
  (obeying Chrome Profile Rules & platform_guard pacing/circuit breaker), ranks clean
  streams via ``rank_direct_api_video_streams``, skips downloads when local is already max,
  otherwise downloads highest stream, replaces old video atomically, re-extracts lossless/256k
  audio, updates manifest.json + SQLite, and records every video that cannot reach 720p.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import random
import re
import subprocess
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from feedcrawler.config import (
    RUNNER_ROOT,
    runner_chrome_profile_dir,
    runner_data_dir,
)
from feedcrawler.media_quality import (
    _resolve_alert_target,
    max_video_short_side,
    min_video_short_side,
    probe_video_quality,
    rank_direct_api_video_streams,
)
from feedcrawler.platform_guard import (
    DEFAULT_PLATFORM_DEBUG_PORTS,
    DEFAULT_PLATFORM_ORIGINS,
    is_platform_in_cooldown,
    is_risk_error,
    is_waf_error,
    record_platform_risk_failure,
    record_platform_success,
    shared_chrome_session,
)
from feedcrawler.platforms import direct_api
from feedcrawler.platforms import youtube as yt
from feedcrawler.warehouse import (
    MEDIA_AUDIO_EXTENSIONS,
    MEDIA_IMAGE_EXTENSIONS,
    MEDIA_VIDEO_EXTENSIONS,
    _load_manifest,
    _sync_manifest_to_db,
    _write_json_atomic,
    connect_db,
    ingest_post,
    init_warehouse,
    probe_media,
    refresh_bundle_audio,
    replace_bundle_video,
    resolve_relpath,
    utc_now_iso,
)

LOGGER = logging.getLogger(__name__)

DEFAULT_STATE_FILENAME = "warehouse_upgrade_state.json"
DEFAULT_REPORT_FILENAME = "warehouse_upgrade_report.json"
TERMINAL_DONE_STATUSES = frozenset(
    {
        "upgraded",
        "already_max",
        "below_720_source_limit",
        "below_720_after_upgrade",
        "deleted_or_unavailable",
    }
)


def audio_quality_score(quality: dict[str, Any] | None) -> float:
    """Compute perceptual audio quality score (higher is better; 0 means silent)."""
    if not isinstance(quality, dict) or not quality.get("has_audio"):
        return 0.0
    codec = str(quality.get("audio_codec") or "").strip().lower()
    kbps = float(quality.get("audio_bitrate_kbps") or 0)
    if kbps <= 0:
        kbps = 96.0 if codec in {"opus", "flac", "alac"} else 64.0
    if codec in {"flac", "alac", "pcm_s16le", "pcm_s24le"}:
        return kbps * 1.5
    if codec == "opus":
        return kbps * 1.35
    if codec in {"vorbis", "aac", "mp4a"}:
        return kbps
    return kbps * 0.9


def video_rank_tuple(quality: dict[str, Any] | None) -> tuple[int, int, int, int, int, int]:
    """Ranking key for comparing two local video files of the same post."""
    if not isinstance(quality, dict):
        return (0, 0, 0, 0, 0, 0)
    return (
        1 if quality.get("has_audio") else 0,
        int(quality.get("short_side") or 0),
        int(quality.get("long_side") or 0),
        int(round(audio_quality_score(quality))),
        int(quality.get("video_bitrate_kbps") or 0),
        int(quality.get("size_bytes") or 0),
    )


def _resolve_upgrade_cap(max_short_side: int | None) -> int | None:
    if max_short_side is None:
        return max_video_short_side()
    value = int(max_short_side)
    return value if value > 0 else None


def should_replace_video(
    current_q: dict[str, Any] | None,
    candidate_q: dict[str, Any] | None,
    *,
    min_short_side: int | None = None,
    max_short_side: int | None = None,
) -> tuple[bool, str]:
    """Decide whether candidate_q is strictly better than current_q without downgrading."""
    if not isinstance(candidate_q, dict) or int(candidate_q.get("short_side") or 0) <= 0:
        return False, "candidate_invalid"

    if not isinstance(current_q, dict) or int(current_q.get("short_side") or 0) <= 0:
        return True, "repair_invalid_current"

    cur_audio = bool(current_q.get("has_audio"))
    new_audio = bool(candidate_q.get("has_audio"))
    cur_short = int(current_q.get("short_side") or 0)
    new_short = int(candidate_q.get("short_side") or 0)
    cur_long = int(current_q.get("long_side") or 0)
    new_long = int(candidate_q.get("long_side") or 0)
    threshold = min_video_short_side() if min_short_side is None else int(min_short_side)
    cap = _resolve_upgrade_cap(max_short_side)

    if cur_audio and not new_audio:
        return False, "candidate_missing_audio"

    if not cur_audio and new_audio and new_short >= cur_short:
        return True, "restore_missing_audio"

    if cap is not None and new_short > cap and threshold <= cur_short <= cap:
        return False, f"candidate_above_cap:{new_short}p>{cap}p"

    if new_short > cur_short:
        return True, f"resolution_up:{cur_short}p->{new_short}p"
    if new_short < cur_short:
        return False, f"resolution_lower:{new_short}p<{cur_short}p"

    if new_long > cur_long:
        return True, f"long_side_up:{cur_long}->{new_long}"
    if new_long < cur_long:
        return False, "long_side_lower"

    cur_a_score = audio_quality_score(current_q)
    new_a_score = audio_quality_score(candidate_q)
    cur_vbr = int(current_q.get("video_bitrate_kbps") or 0)
    new_vbr = int(candidate_q.get("video_bitrate_kbps") or 0)
    cur_size = int(current_q.get("size_bytes") or 0)
    new_size = int(candidate_q.get("size_bytes") or 0)
    cur_codec = str(current_q.get("video_codec") or "").lower()
    new_codec = str(candidate_q.get("video_codec") or "").lower()

    # Audio upgrade at equal resolution (e.g. 32k -> 128k AAC, or 128k AAC -> 160k Opus)
    if new_a_score >= cur_a_score + 20.0:
        if cur_vbr <= 0 or new_vbr <= 0 or new_vbr >= cur_vbr * 0.65 or new_codec != cur_codec:
            return True, f"audio_up:{int(cur_a_score)}->{int(new_a_score)}"

    # Avoid downgrading audio significantly at equal resolution
    if new_a_score + 20.0 < cur_a_score:
        return False, "audio_lower"

    # Video bitrate / file size upgrade at equal resolution
    if cur_vbr > 0 and new_vbr >= int(cur_vbr * 1.12):
        return True, f"bitrate_up:{cur_vbr}k->{new_vbr}k"
    if cur_size > 0 and new_codec == cur_codec and new_size >= int(cur_size * 1.15):
        return True, f"size_up:{cur_size}->{new_size}"

    return False, "already_max"


def api_stream_can_improve(
    current_q: dict[str, Any] | None,
    ranked_streams: list[dict[str, Any]],
    *,
    min_short_side: int | None = None,
    max_short_side: int | None = None,
) -> tuple[bool, str]:
    """Decide from Direct API stream metadata whether downloading can beat the local file."""
    if not ranked_streams:
        return False, "no_api_streams"
    best = ranked_streams[0]
    best_short = int(best.get("short_side") or 0)
    best_vbr_kbps = int(best.get("bitrate") or 0) // 1000
    best_size = int(best.get("size_bytes") or 0)

    if not isinstance(current_q, dict) or int(current_q.get("short_side") or 0) <= 0:
        return True, "local_invalid"
    if not current_q.get("has_audio"):
        return True, "local_missing_audio"

    cur_short = int(current_q.get("short_side") or 0)
    cur_vbr = int(current_q.get("video_bitrate_kbps") or 0)
    cur_size = int(current_q.get("size_bytes") or 0)
    cur_audio_kbps = int(current_q.get("audio_bitrate_kbps") or 0)
    threshold = min_video_short_side() if min_short_side is None else int(min_short_side)
    cap = _resolve_upgrade_cap(max_short_side)

    if best_short == 0:
        # Resolution unknown in API metadata: probe via download only if local <720p or low audio
        if cur_short < threshold or cur_audio_kbps < 96:
            return True, "unknown_api_res_try_upgrade"
        return False, "unknown_api_res_local_ok"

    if cap is not None and best_short > cap and cur_short >= threshold:
        return False, f"api_above_cap:{best_short}p>{cap}p"

    if best_short > cur_short:
        return True, f"api_higher_res:{cur_short}p->{best_short}p"

    if best_short < cur_short:
        return False, f"local_higher_than_api:{cur_short}p>{best_short}p"

    # Equal resolution: check bitrate / size / low audio
    if cur_vbr > 0 and best_vbr_kbps >= int(cur_vbr * 1.12):
        return True, f"api_higher_bitrate:{cur_vbr}k->{best_vbr_kbps}k"
    if cur_size > 0 and best_size >= int(cur_size * 1.15):
        return True, f"api_larger_file:{cur_size}->{best_size}"
    if cur_audio_kbps < 96:
        # Higher-tier gear on TikTok often bumps 32/64k audio to 96/128k even at similar bitrate
        if best_vbr_kbps == 0 or cur_vbr == 0 or best_vbr_kbps >= int(cur_vbr * 0.90):
            if (
                best_size == 0
                or cur_size == 0
                or abs(best_size - cur_size) > max(8192, cur_size * 0.02)
            ):
                return True, f"try_audio_upgrade:{cur_audio_kbps}k"

    return False, "already_matches_top_stream"


def _load_json(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}


def _save_json_atomic(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".upgrade-state-", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2, sort_keys=True)
            handle.write("\n")
        os.replace(tmp_name, path)
    finally:
        if os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass


def _compact_quality(q: dict[str, Any] | None) -> dict[str, Any] | None:
    if not isinstance(q, dict):
        return None
    return {
        "width": q.get("width"),
        "height": q.get("height"),
        "short_side": q.get("short_side"),
        "video_codec": q.get("video_codec"),
        "video_bitrate_kbps": q.get("video_bitrate_kbps"),
        "audio_codec": q.get("audio_codec"),
        "audio_bitrate_kbps": q.get("audio_bitrate_kbps"),
        "has_audio": q.get("has_audio"),
        "size_bytes": q.get("size_bytes"),
    }


def _find_primary_local_video(root: Path, bundle_dir: Path) -> list[Path]:
    media_dir = bundle_dir / "media"
    if not media_dir.is_dir():
        return []
    candidates = [
        p
        for p in sorted(media_dir.iterdir())
        if p.is_file()
        and p.suffix.lower() in MEDIA_VIDEO_EXTENSIONS
        and (p.stem.lower() == "video" or p.stem.lower().startswith("video_"))
    ]
    return candidates


def _probe_audio_file(audio_path: Path) -> dict[str, Any] | None:
    if not audio_path.is_file() or audio_path.stat().st_size <= 0:
        return None
    try:
        proc = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-select_streams",
                "a:0",
                "-show_entries",
                "stream=codec_name,bit_rate:format=bit_rate",
                "-of",
                "json",
                str(audio_path),
            ],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if proc.returncode != 0:
        return None
    try:
        parsed = json.loads(proc.stdout or "{}")
    except json.JSONDecodeError:
        return None
    streams = parsed.get("streams") or []
    if not streams:
        return None
    st = streams[0]
    raw_br = st.get("bit_rate") or (parsed.get("format") or {}).get("bit_rate")
    kbps = None
    if raw_br not in {None, ""}:
        try:
            kbps = int(round(float(raw_br) / 1000.0))
        except ValueError:
            kbps = None
    return {"has_audio": True, "audio_codec": st.get("codec_name"), "audio_bitrate_kbps": kbps}


def _audio_needs_local_refresh(
    video_q: dict[str, Any] | None,
    bundle_dir: Path,
) -> tuple[bool, str]:
    if not isinstance(video_q, dict) or not video_q.get("has_audio"):
        return False, "video_has_no_audio"
    audio_path = bundle_dir / "audio" / "audio.m4a"
    if not audio_path.is_file() or audio_path.stat().st_size <= 0:
        return True, "missing_audio_m4a"
    audio_q = _probe_audio_file(audio_path)
    if not isinstance(audio_q, dict) or not audio_q.get("has_audio"):
        return True, "corrupt_audio_m4a"

    v_codec = str(video_q.get("audio_codec") or "").lower()
    v_kbps = int(video_q.get("audio_bitrate_kbps") or 0)
    a_kbps = int(audio_q.get("audio_bitrate_kbps") or 0)
    # Re-extract if audio.m4a lags behind video audio bitrate (or old 128k Opus extract)
    if v_codec == "opus" and a_kbps > 0 and a_kbps < 200:
        return True, f"upgrade_opus_extract:{a_kbps}k->256k"
    if v_kbps > 0 and a_kbps > 0 and a_kbps + 20 < v_kbps:
        return True, f"audio_bitrate_behind:{a_kbps}k<{v_kbps}k"
    return False, "audio_ok"


def load_warehouse_video_targets(
    root: Path,
    *,
    platforms: tuple[str, ...] = ("youtube", "douyin", "tiktok"),
    only_below_720: bool = False,
) -> list[dict[str, Any]]:
    """Query warehouse videos with video assets, sorted by priority (<720p & no_audio first)."""
    threshold = min_video_short_side()
    with connect_db(root) as conn:
        placeholders = ",".join("?" for _ in platforms)
        rows = conn.execute(
            f"""
            SELECT video_key, platform, post_id, bundle_relpath, post_url, profile_url,
                   title, width, height, video_codec, audio_codec, has_audio_stream,
                   has_extracted_audio, source_status
            FROM videos
            WHERE has_video = 1 AND platform IN ({placeholders})
            ORDER BY video_key
            """,
            platforms,
        ).fetchall()

    targets: list[dict[str, Any]] = []
    for r in rows:
        w = int(r["width"] or 0)
        h = int(r["height"] or 0)
        ss = min(w, h) if w > 0 and h > 0 else 0
        has_audio = bool(r["has_audio_stream"])
        if only_below_720 and ss >= threshold and has_audio:
            continue
        if ss == 0 or ss < threshold or not has_audio:
            tier = 0
        elif ss < 1080:
            tier = 1
        elif ss == 1080:
            tier = 2
        else:
            tier = 3
        targets.append(
            {
                "video_key": r["video_key"],
                "platform": r["platform"],
                "post_id": r["post_id"],
                "bundle_relpath": r["bundle_relpath"],
                "post_url": r["post_url"] or "",
                "profile_url": r["profile_url"] or "",
                "title": r["title"] or "",
                "db_short_side": ss,
                "db_has_audio": has_audio,
                "priority_tier": tier,
            }
        )

    platform_order = {p: idx for idx, p in enumerate(platforms)}
    targets.sort(
        key=lambda t: (
            platform_order.get(t["platform"], 99),
            t["priority_tier"],
            t["db_short_side"],
            t["video_key"],
        )
    )
    return targets


def consolidate_local_warehouse(
    root: Path,
    *,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Phase 0: clean up multi-video bundles, corrupt primary files, and stale audio.m4a locally."""
    summary = {
        "bundles_scanned": 0,
        "multi_video_consolidated": 0,
        "deleted_old_video_files": 0,
        "audio_refreshed": 0,
        "errors": [],
    }
    with connect_db(root) as conn:
        rows = conn.execute(
            "SELECT video_key, platform, post_id, bundle_relpath "
            "FROM videos WHERE has_video = 1 ORDER BY video_key"
        ).fetchall()

    for row in rows:
        summary["bundles_scanned"] += 1
        bundle_dir = resolve_relpath(root, row["bundle_relpath"])
        if not (bundle_dir / "manifest.json").is_file():
            continue
        video_files = _find_primary_local_video(root, bundle_dir)
        if not video_files:
            continue

        need_consolidate = len(video_files) > 1 or video_files[0].name.lower() != "video.mp4"
        if need_consolidate:
            scored: list[tuple[tuple[int, int, int, int, int, int], Path, dict[str, Any]]] = []
            for vf in video_files:
                q = probe_video_quality(vf)
                if q is not None and int(q.get("short_side") or 0) > 0:
                    scored.append((video_rank_tuple(q), vf, q))
            if not scored:
                continue
            scored.sort(key=lambda item: item[0], reverse=True)
            _, best_path, best_q = scored[0]
            old_count = len(video_files) - 1
            if not dry_run:
                try:
                    replace_bundle_video(
                        root,
                        bundle_dir,
                        best_path,
                        delete_old_videos=True,
                        extract_audio=True,
                        allow_duration_change=True,
                        video_quality=best_q,
                        upgrade_note={
                            "source": "local_consolidate",
                            "promoted_from": best_path.name,
                            "upgraded_at": utc_now_iso(),
                        },
                    )
                    summary["multi_video_consolidated"] += 1
                    summary["deleted_old_video_files"] += old_count
                except Exception as exc:
                    summary["errors"].append(
                        {"video_key": row["video_key"], "error": f"{type(exc).__name__}: {exc}"}
                    )
            else:
                summary["multi_video_consolidated"] += 1
                summary["deleted_old_video_files"] += old_count
            continue

        # Single canonical video.mp4: verify audio/audio.m4a matches quality
        primary_q = probe_video_quality(video_files[0])
        needs_audio, _ = _audio_needs_local_refresh(primary_q, bundle_dir)
        if needs_audio:
            if not dry_run:
                try:
                    refresh_bundle_audio(root, bundle_dir, force=True)
                    summary["audio_refreshed"] += 1
                except Exception as exc:
                    summary["errors"].append(
                        {"video_key": row["video_key"], "error": f"{type(exc).__name__}: {exc}"}
                    )
            else:
                summary["audio_refreshed"] += 1

    return summary


def _probe_youtube_remote_best(url: str, *, platform: str = "youtube") -> dict[str, Any] | None:
    """Ask yt-dlp for available video/audio formats without downloading media."""
    downloaders = yt.find_youtube_downloaders()
    yt_dlp_cmd = next((cmd for name, cmd in downloaders if name == "yt-dlp"), None)
    if not yt_dlp_cmd:
        return None
    cookies_file = yt._resolve_cookies_file(platform=platform)
    cmd = [
        *yt_dlp_cmd,
        "--ignore-config",
        "--no-playlist",
        "--no-warnings",
        "--no-cache-dir",
        "--dump-single-json",
        "--socket-timeout",
        "15",
        "--retries",
        "1",
    ]
    if cookies_file:
        cmd.extend(["--cookies", cookies_file])
    cmd.append(url)
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=45, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if proc.returncode != 0 or not proc.stdout.strip():
        return {"error": (proc.stderr or "yt_dlp_probe_failed").strip()[:200]}
    try:
        info = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return None

    formats = info.get("formats") or []
    cap = max_video_short_side()
    max_short = 0
    capped_max_short = 0
    best_audio_score = 0.0
    best_audio_desc = ""
    for fmt in formats:
        if not isinstance(fmt, dict):
            continue
        vcodec = str(fmt.get("vcodec") or "none")
        acodec = str(fmt.get("acodec") or "none")
        if vcodec != "none":
            w = int(fmt.get("width") or 0)
            h = int(fmt.get("height") or 0)
            ss = min(w, h) if w > 0 and h > 0 else h
            if ss > max_short:
                max_short = ss
            if (cap is None or ss <= cap) and ss > capped_max_short:
                capped_max_short = ss
        if acodec != "none":
            abr = float(fmt.get("abr") or fmt.get("tbr") or 0)
            cand_q = {
                "has_audio": True,
                "audio_codec": acodec.split(".")[0],
                "audio_bitrate_kbps": abr,
            }
            score = audio_quality_score(cand_q)
            if score > best_audio_score:
                best_audio_score = score
                best_audio_desc = f"{acodec} {int(abr)}k"
    return {
        "max_short_side": max_short,
        "target_max_short_side": capped_max_short or max_short,
        "best_audio_score": best_audio_score,
        "best_audio_desc": best_audio_desc,
    }


def _record_item_state(
    state: dict[str, Any],
    state_path: Path | None,
    video_key: str,
    entry: dict[str, Any],
) -> None:
    items = state.setdefault("items", {})
    items[video_key] = {**entry, "updated_at": utc_now_iso()}
    state["updated_at"] = utc_now_iso()
    if state_path is not None:
        _save_json_atomic(state_path, state)


def upgrade_youtube_videos(
    root: Path,
    targets: list[dict[str, Any]],
    state: dict[str, Any],
    *,
    state_path: Path | None = None,
    dry_run: bool = False,
    retry_all: bool = False,
    retry_failed: bool = False,
    max_items: int | None = None,
) -> dict[str, int]:
    """Phase 1: upgrade all YouTube bundles to max available video + audio."""
    counts: Counter[str] = Counter()
    threshold = min_video_short_side()
    processed = 0

    for target in targets:
        if max_items is not None and processed >= max_items:
            break
        vkey = target["video_key"]
        prev = (state.get("items") or {}).get(vkey)
        if not retry_all and isinstance(prev, dict):
            prev_status = prev.get("status", "")
            if prev_status in TERMINAL_DONE_STATUSES or (
                not retry_failed and prev_status == "failed"
            ):
                counts[f"skipped_{prev_status}"] += 1
                continue

        processed += 1
        bundle_dir = resolve_relpath(root, target["bundle_relpath"])
        videos = _find_primary_local_video(root, bundle_dir)
        cur_q = probe_video_quality(videos[0]) if videos else None
        post_url = target["post_url"] or f"https://www.youtube.com/watch?v={target['post_id']}"
        cur_short = int((cur_q or {}).get("short_side") or 0)
        cur_a_score = audio_quality_score(cur_q)

        remote = _probe_youtube_remote_best(post_url, platform="youtube")
        if isinstance(remote, dict) and remote.get("error"):
            err_msg = str(remote["error"])
            low_err = err_msg.lower()
            is_unavail = any(
                tok in low_err
                for tok in ("unavailable", "private video", "removed", "copyright", "terminated")
            )
            status = "deleted_or_unavailable" if is_unavail else "failed"
            counts[status] += 1
            _record_item_state(
                state,
                state_path,
                vkey,
                {
                    "platform": "youtube",
                    "post_id": target["post_id"],
                    "post_url": post_url,
                    "status": status,
                    "still_below_720": cur_short < threshold,
                    "before": _compact_quality(cur_q),
                    "after": _compact_quality(cur_q),
                    "reason": err_msg[:180],
                },
            )
            print(f"[youtube] {vkey}: {status} ({err_msg[:90]})", flush=True)
            continue

        need_download = True
        if isinstance(remote, dict) and cur_q and cur_q.get("has_audio") and cur_short > 0:
            rmax = int(remote.get("target_max_short_side") or remote.get("max_short_side") or 0)
            raudio = float(remote.get("best_audio_score") or 0.0)
            if rmax > 0 and cur_short >= rmax and cur_a_score + 20.0 >= raudio:
                need_download = False

        if not need_download:
            if not dry_run:
                needs_audio, _ = _audio_needs_local_refresh(cur_q, bundle_dir)
                if needs_audio:
                    refresh_bundle_audio(root, bundle_dir, force=True)
            status = "below_720_source_limit" if cur_short < threshold else "already_max"
            counts[status] += 1
            _record_item_state(
                state,
                state_path,
                vkey,
                {
                    "platform": "youtube",
                    "post_id": target["post_id"],
                    "post_url": post_url,
                    "status": status,
                    "still_below_720": cur_short < threshold,
                    "before": _compact_quality(cur_q),
                    "after": _compact_quality(cur_q),
                    "reason": (
                        f"remote_max={remote.get('max_short_side')}p "
                        f"audio={remote.get('best_audio_desc')}"
                    ),
                },
            )
            print(
                f"[youtube] {vkey}: {status} "
                f"({cur_short}p, audio={cur_q.get('audio_codec')} "
                f"{cur_q.get('audio_bitrate_kbps')}k)",
                flush=True,
            )
            continue

        if dry_run:
            counts["would_download"] += 1
            rmax_lbl = remote.get("max_short_side") if remote else "?"
            print(
                f"[youtube] {vkey}: dry_run would upgrade {cur_short}p -> {rmax_lbl}p",
                flush=True,
            )
            continue

        # Download max video + audio (silence per-video alert; summary reports all)
        old_alert_env = os.environ.get("QUALITY_ALERT_ENABLED")
        os.environ["QUALITY_ALERT_ENABLED"] = "false"
        try:
            with tempfile.TemporaryDirectory(prefix=f"fc_up_yt_{target['post_id']}_") as tmp_str:
                result = yt.download_youtube_media(
                    post_url,
                    tmp_str,
                    target.get("title") or "",
                    target["post_id"],
                    platform="youtube",
                    profile_url=target.get("profile_url") or "",
                )
                dl_files = [Path(p) for p in (result.get("files") or []) if Path(p).is_file()]
                if not dl_files:
                    raise RuntimeError("youtube_download_no_file")
                new_q = probe_video_quality(dl_files[0])
                do_replace, reason = should_replace_video(cur_q, new_q)
                if do_replace and new_q is not None:
                    replace_bundle_video(
                        root,
                        bundle_dir,
                        dl_files[0],
                        delete_old_videos=True,
                        extract_audio=True,
                        video_quality=new_q,
                        upgrade_note={
                            "source": "warehouse_upgrade_youtube",
                            "reason": reason,
                            "before": _compact_quality(cur_q),
                            "after": _compact_quality(new_q),
                            "upgraded_at": utc_now_iso(),
                        },
                    )
                    after_q = new_q
                    after_short = int(new_q.get("short_side") or 0)
                    status = "below_720_after_upgrade" if after_short < threshold else "upgraded"
                else:
                    needs_audio, _ = _audio_needs_local_refresh(cur_q, bundle_dir)
                    if needs_audio:
                        refresh_bundle_audio(root, bundle_dir, force=True)
                    after_q = cur_q
                    after_short = cur_short
                    status = "below_720_source_limit" if after_short < threshold else "already_max"
                counts[status] += 1
                _record_item_state(
                    state,
                    state_path,
                    vkey,
                    {
                        "platform": "youtube",
                        "post_id": target["post_id"],
                        "post_url": post_url,
                        "status": status,
                        "still_below_720": after_short < threshold,
                        "before": _compact_quality(cur_q),
                        "after": _compact_quality(after_q),
                        "reason": reason,
                    },
                )
                print(
                    f"[youtube] {vkey}: {status} ({cur_short}p -> {after_short}p | {reason})",
                    flush=True,
                )
        except Exception as exc:
            err_msg = f"{type(exc).__name__}: {exc}"[:180]
            counts["failed"] += 1
            _record_item_state(
                state,
                state_path,
                vkey,
                {
                    "platform": "youtube",
                    "post_id": target["post_id"],
                    "post_url": post_url,
                    "status": "failed",
                    "still_below_720": cur_short < threshold,
                    "before": _compact_quality(cur_q),
                    "after": _compact_quality(cur_q),
                    "reason": err_msg,
                },
            )
            print(f"[youtube] {vkey}: failed ({err_msg[:90]})", flush=True)
        finally:
            if old_alert_env is None:
                os.environ.pop("QUALITY_ALERT_ENABLED", None)
            else:
                os.environ["QUALITY_ALERT_ENABLED"] = old_alert_env

    return dict(counts)


async def upgrade_direct_api_videos_async(
    platform: str,
    root: Path,
    targets: list[dict[str, Any]],
    state: dict[str, Any],
    *,
    data_dir: Path,
    state_path: Path | None = None,
    dry_run: bool = False,
    retry_all: bool = False,
    retry_failed: bool = False,
    max_items: int | None = None,
    delay_min: float = 1.2,
    delay_max: float = 2.5,
    chunk_size: int = 25,
    chunk_pause: float = 12.0,
) -> dict[str, Any]:
    """Phase 2: upgrade Douyin or TikTok warehouse videos using one shared Chrome session."""
    counts: Counter[str] = Counter()
    threshold = min_video_short_side()

    if is_platform_in_cooldown(platform, data_dir=data_dir):
        print(f"[{platform}] Platform is currently in cooldown; skipping.", flush=True)
        return {"counts": {"skipped_cooldown": len(targets)}, "tripped": True, "reason": "cooldown"}

    pending: list[dict[str, Any]] = []
    for target in targets:
        vkey = target["video_key"]
        prev = (state.get("items") or {}).get(vkey)
        if not retry_all and isinstance(prev, dict):
            prev_status = prev.get("status", "")
            if prev_status in TERMINAL_DONE_STATUSES or (
                not retry_failed and prev_status == "failed"
            ):
                counts[f"skipped_{prev_status}"] += 1
                continue
        pending.append(target)

    if max_items is not None:
        pending = pending[:max_items]

    if not pending:
        print(f"[{platform}] Nothing pending to upgrade.", flush=True)
        return {"counts": dict(counts), "tripped": False, "reason": ""}

    origin = DEFAULT_PLATFORM_ORIGINS[platform]
    debug_port = DEFAULT_PLATFORM_DEBUG_PORTS[platform]
    chrome_bin = os.environ.get(
        "CHROME_BIN", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    )
    profile_dir = runner_chrome_profile_dir()

    tripped = False
    tripped_reason = ""
    consecutive_risk = 0
    risk_threshold = int(os.environ.get("PLATFORM_RISK_FAILURE_THRESHOLD", "3"))

    print(
        f"[{platform}] Starting upgrade of {len(pending)} videos "
        f"(skipped {sum(counts.values())} already done)...",
        flush=True,
    )

    with shared_chrome_session(
        platform,
        profile_dir=profile_dir,
        debug_port=debug_port,
        start_url=origin,
    ) as session_info:
        active_port = session_info.get("port") or debug_port
        args = SimpleNamespace(
            profile=str(profile_dir),
            debug_port=active_port,
            chrome_bin=chrome_bin,
            debug=False,
        )
        client = direct_api.DirectClient(platform, origin, args)
        try:
            await client.open()
        except Exception as exc:
            reason = direct_api.safe_error(exc)
            print(f"[{platform}] Failed to open DirectClient: {reason}", flush=True)
            if is_risk_error(reason):
                record_platform_risk_failure(platform, reason, data_dir=data_dir)
            await client.close()
            return {"counts": dict(counts), "tripped": True, "reason": reason}

        try:
            for idx, target in enumerate(pending, start=1):
                if idx > 1:
                    if chunk_size > 0 and (idx - 1) % chunk_size == 0 and chunk_pause > 0:
                        print(
                            f"[{platform}] Chunk pause {chunk_pause:.0f}s "
                            f"after {idx - 1}/{len(pending)} items...",
                            flush=True,
                        )
                        await asyncio.sleep(chunk_pause)
                    elif delay_max > 0:
                        await asyncio.sleep(random.uniform(min(delay_min, delay_max), delay_max))

                vkey = target["video_key"]
                pid = target["post_id"]
                post_url = target["post_url"]
                bundle_dir = resolve_relpath(root, target["bundle_relpath"])
                videos = _find_primary_local_video(root, bundle_dir)
                cur_q = probe_video_quality(videos[0]) if videos else None
                cur_short = int((cur_q or {}).get("short_side") or 0)

                try:
                    content = await asyncio.wait_for(client.content(pid), timeout=40)
                    consecutive_risk = 0
                except Exception as exc:
                    reason = direct_api.safe_error(exc)
                    if is_waf_error(reason):
                        tripped = True
                        tripped_reason = reason
                        record_platform_risk_failure(platform, reason, data_dir=data_dir)
                        print(
                            f"[{platform}] WAF challenge tripped ({reason}); stopping cleanly!",
                            flush=True,
                        )
                        break
                    if is_risk_error(reason):
                        consecutive_risk += 1
                        if consecutive_risk >= risk_threshold:
                            tripped = True
                            tripped_reason = reason
                            record_platform_risk_failure(platform, reason, data_dir=data_dir)
                            print(
                                f"[{platform}] Risk threshold reached ({reason}); stopping!",
                                flush=True,
                            )
                            break
                        counts["failed"] += 1
                        _record_item_state(
                            state,
                            state_path,
                            vkey,
                            {
                                "platform": platform,
                                "post_id": pid,
                                "post_url": post_url,
                                "status": "failed",
                                "still_below_720": cur_short < threshold,
                                "before": _compact_quality(cur_q),
                                "after": _compact_quality(cur_q),
                                "reason": reason,
                            },
                        )
                        print(
                            f"[{platform}] ({idx}/{len(pending)}) {vkey}: "
                            f"risk_err {reason}; pausing 15s",
                            flush=True,
                        )
                        await asyncio.sleep(15.0)
                        continue

                    low_r = reason.lower()
                    is_deleted = any(
                        tok in low_r
                        for tok in (
                            "not_found",
                            "deleted",
                            "private",
                            "content_unavailable",
                            "empty",
                        )
                    )
                    status = "deleted_or_unavailable" if is_deleted else "failed"
                    counts[status] += 1
                    _record_item_state(
                        state,
                        state_path,
                        vkey,
                        {
                            "platform": platform,
                            "post_id": pid,
                            "post_url": post_url,
                            "status": status,
                            "still_below_720": cur_short < threshold,
                            "before": _compact_quality(cur_q),
                            "after": _compact_quality(cur_q),
                            "reason": reason,
                        },
                    )
                    print(
                        f"[{platform}] ({idx}/{len(pending)}) {vkey}: {status} ({reason})",
                        flush=True,
                    )
                    continue

                if getattr(content, "is_deleted", False) or getattr(content, "is_private", False):
                    status = "deleted_or_unavailable"
                    counts[status] += 1
                    _record_item_state(
                        state,
                        state_path,
                        vkey,
                        {
                            "platform": platform,
                            "post_id": pid,
                            "post_url": post_url,
                            "status": status,
                            "still_below_720": cur_short < threshold,
                            "before": _compact_quality(cur_q),
                            "after": _compact_quality(cur_q),
                            "reason": "post_deleted_or_private",
                        },
                    )
                    print(
                        f"[{platform}] ({idx}/{len(pending)}) {vkey}: deleted_or_private",
                        flush=True,
                    )
                    continue

                media = content.media.model_dump(mode="json")
                media["streams"] = [s for s in media.get("streams", []) if not s.get("watermark")]
                if media.get("video") and media["video"].get("watermark"):
                    media["video"] = None
                ranking = rank_direct_api_video_streams(platform, media, content)
                ranked_streams = ranking["ranked_streams"]
                avail_max = int(ranking["available_max_short_side"] or 0)
                gears_str = ", ".join(ranking["available_gears"][:4])

                can_improve, improve_reason = api_stream_can_improve(cur_q, ranked_streams)
                if not can_improve:
                    if not dry_run:
                        needs_audio, _ = _audio_needs_local_refresh(cur_q, bundle_dir)
                        if needs_audio:
                            refresh_bundle_audio(root, bundle_dir, force=True)
                    status = "below_720_source_limit" if cur_short < threshold else "already_max"
                    counts[status] += 1
                    _record_item_state(
                        state,
                        state_path,
                        vkey,
                        {
                            "platform": platform,
                            "post_id": pid,
                            "post_url": post_url,
                            "status": status,
                            "still_below_720": cur_short < threshold,
                            "before": _compact_quality(cur_q),
                            "after": _compact_quality(cur_q),
                            "available_max_short_side": avail_max,
                            "available_gears": gears_str,
                            "reason": improve_reason,
                        },
                    )
                    if idx % 20 == 0 or status == "below_720_source_limit":
                        print(
                            f"[{platform}] ({idx}/{len(pending)}) {vkey}: {status} "
                            f"({cur_short}p | avail={avail_max}p | {improve_reason})",
                            flush=True,
                        )
                    continue

                if dry_run:
                    counts["would_download"] += 1
                    print(
                        f"[{platform}] ({idx}/{len(pending)}) {vkey}: dry_run "
                        f"({cur_short}p -> avail={avail_max}p | {improve_reason})",
                        flush=True,
                    )
                    continue

                try:
                    with tempfile.TemporaryDirectory(prefix=f"fc_up_{platform}_{pid}_") as tmp_str:
                        tmp_dir = Path(tmp_str)
                        dl_names = await asyncio.wait_for(
                            client.download(content, tmp_dir),
                            timeout=180,
                        )
                        dl_videos = [
                            tmp_dir / name
                            for name in dl_names
                            if (tmp_dir / name).is_file()
                            and (tmp_dir / name).suffix.lower() in MEDIA_VIDEO_EXTENSIONS
                        ]
                        if not dl_videos:
                            raise direct_api.CrawlError("downloaded_no_video_file")
                        new_q = probe_video_quality(dl_videos[0])
                        do_replace, rep_reason = should_replace_video(cur_q, new_q)
                        if do_replace and new_q is not None:
                            replace_bundle_video(
                                root,
                                bundle_dir,
                                dl_videos[0],
                                delete_old_videos=True,
                                extract_audio=True,
                                video_quality=new_q,
                                upgrade_note={
                                    "source": f"warehouse_upgrade_{platform}",
                                    "reason": rep_reason,
                                    "before": _compact_quality(cur_q),
                                    "after": _compact_quality(new_q),
                                    "upgraded_at": utc_now_iso(),
                                },
                            )
                            after_q = new_q
                            after_short = int(new_q.get("short_side") or 0)
                            status = (
                                "below_720_after_upgrade" if after_short < threshold else "upgraded"
                            )
                            final_reason = rep_reason
                        else:
                            needs_audio, _ = _audio_needs_local_refresh(cur_q, bundle_dir)
                            if needs_audio:
                                refresh_bundle_audio(root, bundle_dir, force=True)
                            after_q = cur_q
                            after_short = cur_short
                            status = (
                                "below_720_source_limit"
                                if after_short < threshold
                                else "already_max"
                            )
                            final_reason = f"downloaded_not_better:{rep_reason}"

                        counts[status] += 1
                        _record_item_state(
                            state,
                            state_path,
                            vkey,
                            {
                                "platform": platform,
                                "post_id": pid,
                                "post_url": post_url,
                                "status": status,
                                "still_below_720": after_short < threshold,
                                "before": _compact_quality(cur_q),
                                "after": _compact_quality(after_q),
                                "available_max_short_side": avail_max,
                                "available_gears": gears_str,
                                "reason": final_reason,
                            },
                        )
                        cur_ak = (cur_q or {}).get("audio_bitrate_kbps")
                        after_ak = (after_q or {}).get("audio_bitrate_kbps")
                        print(
                            f"[{platform}] ({idx}/{len(pending)}) {vkey}: {status} "
                            f"({cur_short}p/{cur_ak}k -> {after_short}p/{after_ak}k | "
                            f"{final_reason})",
                            flush=True,
                        )
                except Exception as exc:
                    err_reason = direct_api.safe_error(exc)
                    counts["failed"] += 1
                    _record_item_state(
                        state,
                        state_path,
                        vkey,
                        {
                            "platform": platform,
                            "post_id": pid,
                            "post_url": post_url,
                            "status": "failed",
                            "still_below_720": cur_short < threshold,
                            "before": _compact_quality(cur_q),
                            "after": _compact_quality(cur_q),
                            "available_max_short_side": avail_max,
                            "reason": err_reason,
                        },
                    )
                    print(
                        f"[{platform}] ({idx}/{len(pending)}) {vkey}: "
                        f"download_failed ({err_reason})",
                        flush=True,
                    )

            if not tripped:
                record_platform_success(platform, data_dir=data_dir)
        finally:
            await client.close()

    return {"counts": dict(counts), "tripped": tripped, "reason": tripped_reason}


def build_upgrade_report(root: Path, state: dict[str, Any]) -> dict[str, Any]:
    """Generate a full structured report of warehouse resolution distribution & <720p failures."""
    threshold = min_video_short_side()
    items_state = state.get("items") or {}

    with connect_db(root) as conn:
        rows = conn.execute("""
            SELECT video_key, platform, post_id, post_url, width, height,
                   video_codec, audio_codec, has_audio_stream, has_extracted_audio
            FROM videos
            WHERE has_video = 1
            ORDER BY platform, video_key
            """).fetchall()

    by_platform_res: dict[str, dict[str, int]] = {}
    below_720_videos: list[dict[str, Any]] = []
    status_counts: Counter[str] = Counter()
    for entry in items_state.values():
        if isinstance(entry, dict) and entry.get("status"):
            status_counts[str(entry["status"])] += 1

    for row in rows:
        plat = row["platform"]
        w = int(row["width"] or 0)
        h = int(row["height"] or 0)
        ss = min(w, h) if w > 0 and h > 0 else 0
        bucket = (
            "unknown"
            if ss == 0
            else (
                f"<{threshold}p"
                if ss < threshold
                else ("720-1079p" if ss < 1080 else ("1080p" if ss == 1080 else ">1080p"))
            )
        )
        by_platform_res.setdefault(plat, {})
        by_platform_res[plat][bucket] = by_platform_res[plat].get(bucket, 0) + 1

        if ss < threshold:
            st = items_state.get(row["video_key"]) or {}
            below_720_videos.append(
                {
                    "video_key": row["video_key"],
                    "platform": plat,
                    "post_id": row["post_id"],
                    "post_url": row["post_url"] or "",
                    "resolution": f"{w}x{h}" if w and h else "unknown",
                    "short_side": ss,
                    "video_codec": row["video_codec"],
                    "audio_codec": row["audio_codec"],
                    "upgrade_status": st.get("status") or "pending",
                    "reason": st.get("reason") or "",
                    "available_max_short_side": st.get("available_max_short_side"),
                }
            )

    return {
        "generated_at": utc_now_iso(),
        "min_short_side": threshold,
        "total_videos": len(rows),
        "by_platform_resolution": by_platform_res,
        "upgrade_status_counts": dict(status_counts),
        "below_720_count": len(below_720_videos),
        "below_720_videos": below_720_videos,
    }


def send_upgrade_telegram_summary(
    report: dict[str, Any],
    *,
    chat_id: str | None = None,
    urlopen_fn=urllib.request.urlopen,
) -> int:
    """Send a clean, chunked Telegram summary listing upgrade stats & videos stuck below 720p."""
    token = os.environ.get("BOT_TOKEN", "").strip()
    target_chat, _ = _resolve_alert_target(chat_id=chat_id)
    if not token or not target_chat:
        return 0

    threshold = int(report.get("min_short_side") or 720)
    status_counts = report.get("upgrade_status_counts") or {}
    below = report.get("below_720_videos") or []

    lines = [
        f"📊 Báo cáo nâng cấp chất lượng kho video (min {threshold}p → max)",
        f"- Tổng video trong kho: {report.get('total_videos', 0)}",
        f"- Đã nâng cấp thành công: {status_counts.get('upgraded', 0)}",
        f"- Đã ở chất lượng tối đa: {status_counts.get('already_max', 0)}",
        f"- Còn dưới {threshold}p: {len(below)}",
    ]

    by_plat_res = report.get("by_platform_resolution") or {}
    if by_plat_res:
        lines.append("\nPhân bố hiện tại:")
        for plat, buckets in sorted(by_plat_res.items()):
            parts = ", ".join(f"{k}: {v}" for k, v in sorted(buckets.items()))
            lines.append(f"- {plat.upper()}: {parts}")

    if below:
        by_reason: dict[str, list[dict[str, Any]]] = {}
        for item in below:
            st = item.get("upgrade_status") or "pending"
            by_reason.setdefault(st, []).append(item)

        lines.append(f"\n⚠️ Danh sách video không lên được {threshold}p ({len(below)} video):")
        for st_key, group in sorted(by_reason.items()):
            lines.append(f"\n[{st_key}] ({len(group)} video):")
            for item in group[:100]:
                url = item.get("post_url") or ""
                reason = str(item.get("reason") or "").strip()
                lines.append(
                    f"• {item['video_key']} ({item['resolution']}) — {reason or st_key}"
                    + (f" | {url}" if url else "")
                )
            if len(group) > 100:
                lines.append(
                    f"... và còn {len(group) - 100} video khác (xem warehouse_upgrade_report.json)"
                )

    # Split safely into <= 3800-char Telegram messages
    chunks: list[str] = []
    cur_lines: list[str] = []
    cur_len = 0
    for line in lines:
        add_len = len(line) + 1
        if cur_lines and cur_len + add_len > 3800:
            chunks.append("\n".join(cur_lines))
            cur_lines = [line]
            cur_len = len(line)
        else:
            cur_lines.append(line)
            cur_len += add_len
    if cur_lines:
        chunks.append("\n".join(cur_lines))

    sent = 0
    for chunk in chunks:
        form = {
            "chat_id": target_chat,
            "text": chunk,
            "disable_web_page_preview": "true",
        }
        req = urllib.request.Request(
            f"https://api.telegram.org/bot{token}/sendMessage",
            data=urllib.parse.urlencode(form).encode("utf-8"),
            method="POST",
        )
        try:
            with urlopen_fn(req, timeout=15) as resp:
                if int(getattr(resp, "status", 200)) < 400:
                    sent += 1
        except (OSError, urllib.error.URLError, ValueError):
            break
    return sent


def _load_env_file(path: Path) -> None:
    if not path.is_file():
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


def main(argv: list[str] | None = None) -> int:
    _load_env_file(RUNNER_ROOT / ".env")
    parser = argparse.ArgumentParser(
        description="Upgrade existing local Video Warehouse videos + audio to min 720p / max."
    )
    parser.add_argument(
        "--platforms",
        default="youtube,douyin,tiktok",
        help="Comma-separated platforms to process (default: youtube,douyin,tiktok)",
    )
    parser.add_argument(
        "--skip-local", action="store_true", help="Skip Phase 0 local consolidation"
    )
    parser.add_argument(
        "--only-local", action="store_true", help="Only run Phase 0 local consolidation"
    )
    parser.add_argument(
        "--only-below-720", action="store_true", help="Only target videos <720p or missing audio"
    )
    parser.add_argument(
        "--max-items", type=int, default=None, help="Max items per platform in this run"
    )
    parser.add_argument("--retry-failed", action="store_true", help="Retry previously failed items")
    parser.add_argument(
        "--retry-all", action="store_true", help="Re-check all items ignoring saved state"
    )
    parser.add_argument(
        "--dry-run", action="store_true", help="Preview upgrades without modifying files"
    )
    parser.add_argument(
        "--notify-telegram", action="store_true", help="Send summary report to Telegram"
    )
    parser.add_argument("--delay-min", type=float, default=1.2)
    parser.add_argument("--delay-max", type=float, default=2.5)
    parser.add_argument("--chunk-size", type=int, default=25)
    parser.add_argument("--chunk-pause", type=float, default=12.0)
    args = parser.parse_args(argv)

    data_dir = runner_data_dir()
    root = init_warehouse(data_dir=data_dir)
    state_path = data_dir / "_state" / DEFAULT_STATE_FILENAME
    report_path = data_dir / "reports" / DEFAULT_REPORT_FILENAME
    state = _load_json(state_path)

    if not args.skip_local:
        print("=== Phase 0: Local multi-video consolidation & audio check ===", flush=True)
        local_res = consolidate_local_warehouse(root, dry_run=args.dry_run)
        print(json.dumps(local_res, ensure_ascii=False, indent=2), flush=True)

    if not args.only_local:
        platforms = tuple(
            p.strip().lower()
            for p in args.platforms.split(",")
            if p.strip().lower() in {"youtube", "douyin", "tiktok"}
        )
        all_targets = load_warehouse_video_targets(
            root, platforms=platforms, only_below_720=args.only_below_720
        )
        for plat in platforms:
            plat_targets = [t for t in all_targets if t["platform"] == plat]
            if not plat_targets:
                continue
            print(f"\n=== Upgrading {plat.upper()} ({len(plat_targets)} videos) ===", flush=True)
            if plat == "youtube":
                res = upgrade_youtube_videos(
                    root,
                    plat_targets,
                    state,
                    state_path=state_path,
                    dry_run=args.dry_run,
                    retry_all=args.retry_all,
                    retry_failed=args.retry_failed,
                    max_items=args.max_items,
                )
                print(f"[youtube] Summary: {json.dumps(res, ensure_ascii=False)}", flush=True)
            else:
                res = asyncio.run(
                    upgrade_direct_api_videos_async(
                        plat,
                        root,
                        plat_targets,
                        state,
                        data_dir=data_dir,
                        state_path=state_path,
                        dry_run=args.dry_run,
                        retry_all=args.retry_all,
                        retry_failed=args.retry_failed,
                        max_items=args.max_items,
                        delay_min=args.delay_min,
                        delay_max=args.delay_max,
                        chunk_size=args.chunk_size,
                        chunk_pause=args.chunk_pause,
                    )
                )
                print(f"[{plat}] Summary: {json.dumps(res, ensure_ascii=False)}", flush=True)

    report = build_upgrade_report(root, state)
    _save_json_atomic(report_path, report)
    print(f"\n=== Report saved to {report_path} ===", flush=True)
    print(
        json.dumps(
            {k: v for k, v in report.items() if k != "below_720_videos"},
            ensure_ascii=False,
            indent=2,
        ),
        flush=True,
    )
    if args.notify_telegram and not args.dry_run:
        sent_chunks = send_upgrade_telegram_summary(report)
        print(f"Telegram summary sent ({sent_chunks} message(s)).", flush=True)
    return 0


_VOL_MAX_RE = re.compile(r"max_volume:\s*([-\d.]+)\s*dB")


def probe_max_volume_db(path: Path, *, max_seconds: int = 20) -> float | None:
    """Measure peak audio level in dB via ffmpeg volumedetect (<= -90 means digital silence)."""
    if not path.is_file():
        return None
    proc = subprocess.run(
        [
            "ffmpeg",
            "-hide_banner",
            "-t",
            str(max_seconds),
            "-i",
            str(path),
            "-af",
            "volumedetect",
            "-f",
            "null",
            "-",
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=25,
    )
    match = _VOL_MAX_RE.search(proc.stderr or "")
    return float(match.group(1)) if match else None


def find_audio_repair_targets(
    root: Path,
    *,
    platforms: tuple[str, ...] = ("douyin", "tiktok"),
    video_keys: list[str] | None = None,
    check_silent: bool = False,
    include_album_audio: bool = True,
) -> list[dict[str, Any]]:
    """Find warehouse bundles broken by truncated /note/ albums or missing/silent audio."""
    with connect_db(root) as conn:
        if video_keys:
            placeholders = ",".join("?" for _ in video_keys)
            rows = conn.execute(
                f"""
                SELECT v.video_key, v.platform, v.post_id, v.bundle_relpath,
                       v.profile_url, v.post_url, v.account_handle, v.has_video,
                       v.has_audio_stream, v.source_status,
                       (SELECT COUNT(*) FROM assets a
                        WHERE a.video_key = v.video_key AND a.role = 'image') AS img_count,
                       (SELECT COUNT(*) FROM assets a
                        WHERE a.video_key = v.video_key AND a.role = 'live_video') AS live_count,
                       (SELECT relpath FROM assets a
                        WHERE a.video_key = v.video_key AND a.role = 'audio' LIMIT 1) AS aud_rel
                FROM videos v
                WHERE v.video_key IN ({placeholders})
                ORDER BY v.platform, v.video_key
                """,
                tuple(video_keys),
            ).fetchall()
            explicit_targets: list[dict[str, Any]] = []
            for r in rows:
                row = dict(r)
                post_url = str(row.get("post_url") or "")
                is_note = "/note/" in post_url or "/photo/" in post_url
                has_video = int(row.get("has_video") or 0)
                has_album_media = (
                    int(row.get("img_count") or 0) > 0 or int(row.get("live_count") or 0) > 0
                )
                if is_note and has_video == 1 and int(row.get("img_count") or 0) == 0:
                    issue = "truncated_note_album"
                elif has_video == 0 and has_album_media and not row.get("aud_rel"):
                    issue = "missing_album_audio"
                elif has_video == 1 and not int(row.get("has_audio_stream") or 0):
                    issue = "no_audio_stream"
                else:
                    issue = "explicit"
                row["issue"] = issue
                explicit_targets.append(row)
            return explicit_targets

        placeholders = ",".join("?" for _ in platforms)
        rows = conn.execute(
            f"""
            SELECT v.video_key, v.platform, v.post_id, v.bundle_relpath,
                   v.profile_url, v.post_url, v.account_handle, v.has_video,
                   v.has_audio_stream, v.source_status,
                   (SELECT COUNT(*) FROM assets a
                    WHERE a.video_key = v.video_key AND a.role = 'image') AS img_count,
                   (SELECT COUNT(*) FROM assets a
                    WHERE a.video_key = v.video_key AND a.role = 'live_video') AS live_count,
                   (SELECT relpath FROM assets a
                    WHERE a.video_key = v.video_key AND a.role = 'audio' LIMIT 1) AS aud_rel
            FROM videos v
            WHERE v.platform IN ({placeholders})
              AND (
                  v.has_video = 1
                  OR (
                      v.has_video = 0
                      AND v.source_status NOT IN (
                          'media_missing', 'missing_source_media', 'pruned_low_value'
                      )
                  )
              )
            ORDER BY v.platform, v.video_key
            """,
            tuple(platforms),
        ).fetchall()

    targets: list[dict[str, Any]] = []
    for raw in rows:
        row = dict(raw)
        has_video = int(row.get("has_video") or 0)
        if has_video == 1:
            post_url = str(row.get("post_url") or "")
            is_note = "/note/" in post_url or "/photo/" in post_url
            if is_note and int(row.get("img_count") or 0) == 0:
                row["issue"] = "truncated_note_album"
                targets.append(row)
            elif not int(row.get("has_audio_stream") or 0):
                row["issue"] = "no_audio_stream"
                targets.append(row)
            elif check_silent and row.get("aud_rel"):
                vol = probe_max_volume_db(resolve_relpath(root, row["aud_rel"]))
                if vol is not None and vol <= -70.0:
                    row["issue"] = "dead_silent_audio"
                    row["max_volume_db"] = vol
                    targets.append(row)
        elif include_album_audio:
            has_album_media = (
                int(row.get("img_count") or 0) > 0 or int(row.get("live_count") or 0) > 0
            )
            if has_album_media and not row.get("aud_rel"):
                manifest = _load_manifest(resolve_relpath(root, row["bundle_relpath"]))
                if manifest.get("album_audio_repair_status") != "unavailable":
                    row["issue"] = "missing_album_audio"
                    targets.append(row)
    return targets


def _attach_album_audio_to_bundle(
    root: Path,
    bundle_dir: Path,
    manifest: dict[str, Any],
    *,
    platform: str,
    post_id: str,
    profile_url: str | None,
    post_url: str | None,
    account_handle: str | None,
    audio_staging_dir: Path,
    audio_max_db: float | None = None,
) -> dict[str, Any]:
    """Attach downloaded album background music to an existing photo/live-photo bundle."""
    manifest.pop("album_audio_repair_status", None)
    manifest["album_audio_repair"] = {
        "status": "repaired",
        "repaired_at": utc_now_iso(),
        "audio_max_db": audio_max_db,
    }
    if manifest.get("audio_type") in {None, "", "unknown", "silent"}:
        manifest["audio_type"] = "music_only"
    manifest["updated_at"] = utc_now_iso()
    _write_json_atomic(bundle_dir / "manifest.json", manifest)

    return ingest_post(
        warehouse_dir=root,
        platform=platform,
        post_id=post_id,
        media_files=[],
        staging_dir=audio_staging_dir,
        profile_url=profile_url,
        post_url=post_url,
        account_handle=account_handle,
        extract_audio=False,
        move=False,
    )


def _replace_truncated_album_bundle(
    root: Path,
    bundle_dir: Path,
    manifest: dict[str, Any],
    *,
    platform: str,
    post_id: str,
    profile_url: str | None,
    post_url: str | None,
    account_handle: str | None,
    dl_dir: Path,
    dl_media: list[Path],
    has_album_audio: bool,
) -> dict[str, Any]:
    """Replace a truncated single-video /note/ bundle with full album images, live clips & music."""
    stale_roles = {"video", "audio", "subtitle", "transcript", "script", "lyrics_meta"}
    kept_assets = []
    for asset in manifest.get("assets", []):
        if asset.get("role") in stale_roles:
            resolve_relpath(root, asset["relpath"]).unlink(missing_ok=True)
        else:
            kept_assets.append(asset)
    manifest["assets"] = kept_assets
    manifest["transcripts"] = []
    manifest["lyrics_status"] = None
    manifest["has_vocals"] = None
    manifest["song_title"] = None
    manifest["song_artist"] = None
    manifest["audio_type"] = "music_only" if has_album_audio else "silent"
    manifest["updated_at"] = utc_now_iso()
    _write_json_atomic(bundle_dir / "manifest.json", manifest)

    return ingest_post(
        warehouse_dir=root,
        platform=platform,
        post_id=post_id,
        media_files=dl_media,
        staging_dir=dl_dir,
        profile_url=profile_url,
        post_url=post_url,
        account_handle=account_handle,
        extract_audio=False,
        move=False,
    )


async def _repair_platform_audio_async(
    platform: str,
    root: Path,
    targets: list[dict[str, Any]],
    *,
    data_dir: Path,
    dry_run: bool = False,
    delay_min: float = 1.6,
    delay_max: float = 3.0,
) -> dict[str, Any]:
    counts: Counter[str] = Counter()
    items: list[dict[str, Any]] = []
    if is_platform_in_cooldown(platform, data_dir=data_dir):
        return {"counts": {"skipped_cooldown": len(targets)}, "items": items, "tripped": True}

    origin = DEFAULT_PLATFORM_ORIGINS[platform]
    debug_port = DEFAULT_PLATFORM_DEBUG_PORTS[platform]
    chrome_bin = os.environ.get(
        "CHROME_BIN", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    )
    profile_dir = runner_chrome_profile_dir()

    tripped = False
    with shared_chrome_session(
        platform,
        profile_dir=profile_dir,
        debug_port=debug_port,
        start_url=origin,
    ) as session_info:
        active_port = session_info.get("port") or debug_port
        args = SimpleNamespace(
            profile=str(profile_dir),
            debug_port=active_port,
            chrome_bin=chrome_bin,
            debug=False,
        )
        client = direct_api.DirectClient(platform, origin, args)
        await client.open()
        try:
            for idx, target in enumerate(targets, start=1):
                vk = str(target["video_key"])
                post_id = str(target["post_id"])
                bundle_dir = resolve_relpath(root, target["bundle_relpath"])
                manifest = _load_manifest(bundle_dir)
                profile_url = target.get("profile_url") or manifest.get("profile_url") or ""

                if dry_run:
                    counts["dry_run"] += 1
                    items.append(
                        {"video_key": vk, "issue": target.get("issue"), "status": "dry_run"}
                    )
                    continue

                try:
                    content = await client.content(post_id)
                    if target.get("issue") == "missing_album_audio":
                        with tempfile.TemporaryDirectory(
                            prefix=f"repair-album-audio-{post_id}-"
                        ) as tmp:
                            dl_dir = Path(tmp)
                            audio_path = await client.download_album_audio(content, dl_dir)
                            if (
                                audio_path is not None
                                and audio_path.is_file()
                                and audio_path.stat().st_size > 0
                            ):
                                audio_probe = probe_media(audio_path)
                                if (audio_probe.get("ok") and not audio_probe.get("has_audio")) or (
                                    not audio_probe.get("ok")
                                    and audio_probe.get("error") != "ffprobe_missing"
                                ):
                                    counts["failed"] += 1
                                    reason = str(audio_probe.get("error") or "corrupt_album_audio")
                                    items.append(
                                        {
                                            "video_key": vk,
                                            "status": "failed",
                                            "error": reason,
                                        }
                                    )
                                    print(
                                        f"[{idx}/{len(targets)}] {vk} -> FAILED: {reason}",
                                        flush=True,
                                    )
                                else:
                                    vol = probe_max_volume_db(audio_path)
                                    _attach_album_audio_to_bundle(
                                        root,
                                        bundle_dir,
                                        manifest,
                                        platform=platform,
                                        post_id=post_id,
                                        profile_url=profile_url,
                                        post_url=target.get("post_url"),
                                        account_handle=target.get("account_handle"),
                                        audio_staging_dir=dl_dir,
                                        audio_max_db=vol,
                                    )
                                    counts["repaired_album_audio"] += 1
                                    items.append(
                                        {
                                            "video_key": vk,
                                            "status": "repaired_album_audio",
                                            "audio_file": audio_path.name,
                                            "audio_max_db": vol,
                                        }
                                    )
                                    print(
                                        f"[{idx}/{len(targets)}] {vk} -> repaired_album_audio "
                                        f"(audio={audio_path.name}, max={vol}dB)",
                                        flush=True,
                                    )
                            else:
                                manifest["album_audio_repair_status"] = "unavailable"
                                manifest["updated_at"] = utc_now_iso()
                                _write_json_atomic(bundle_dir / "manifest.json", manifest)
                                counts["album_audio_unavailable"] += 1
                                items.append(
                                    {
                                        "video_key": vk,
                                        "status": "album_audio_unavailable",
                                    }
                                )
                                print(
                                    f"[{idx}/{len(targets)}] {vk} -> album_audio_unavailable",
                                    flush=True,
                                )
                        record_platform_success(platform, data_dir=data_dir)
                    else:
                        with tempfile.TemporaryDirectory(prefix=f"repair-{post_id}-") as tmp:
                            dl_dir = Path(tmp)
                            direct_api.write_metadata(dl_dir, profile_url, content)
                            names = await client.download(content, dl_dir)
                            dl_media = [dl_dir / n for n in names if (dl_dir / n).is_file()]
                            dl_images = [
                                p for p in dl_media if p.suffix.lower() in MEDIA_IMAGE_EXTENSIONS
                            ]
                            dl_videos = [
                                p for p in dl_media if p.suffix.lower() in MEDIA_VIDEO_EXTENSIONS
                            ]
                            dl_audios = [
                                p
                                for p in sorted(dl_dir.iterdir())
                                if p.is_file() and p.suffix.lower() in MEDIA_AUDIO_EXTENSIONS
                            ]

                            if dl_images:
                                _replace_truncated_album_bundle(
                                    root,
                                    bundle_dir,
                                    manifest,
                                    platform=platform,
                                    post_id=post_id,
                                    profile_url=profile_url,
                                    post_url=target.get("post_url"),
                                    account_handle=target.get("account_handle"),
                                    dl_dir=dl_dir,
                                    dl_media=dl_media,
                                    has_album_audio=bool(dl_audios),
                                )
                                vol = probe_max_volume_db(dl_audios[0]) if dl_audios else None
                                counts["repaired_album"] += 1
                                items.append(
                                    {
                                        "video_key": vk,
                                        "status": "repaired_album",
                                        "images": len(dl_images),
                                        "live_videos": len(dl_videos),
                                        "audio_files": [p.name for p in dl_audios],
                                        "audio_max_db": vol,
                                    }
                                )
                                print(
                                    f"[{idx}/{len(targets)}] {vk} -> repaired_album "
                                    f"(imgs={len(dl_images)}, live={len(dl_videos)}, "
                                    f"audio={[p.name for p in dl_audios]}, max={vol}dB)",
                                    flush=True,
                                )
                            elif dl_videos:
                                vid_path = dl_videos[0]
                                q = probe_video_quality(vid_path)
                                vol = (
                                    probe_max_volume_db(vid_path)
                                    if q and q.get("has_audio")
                                    else None
                                )
                                if q and q.get("has_audio") and (vol is None or vol > -70.0):
                                    updated_manifest = replace_bundle_video(
                                        root,
                                        bundle_dir,
                                        vid_path,
                                        delete_old_videos=True,
                                        extract_audio=True,
                                        allow_duration_change=True,
                                        video_quality=q,
                                        upgrade_note={
                                            "source": "repair_audio",
                                            "upgraded_at": utc_now_iso(),
                                        },
                                    )
                                    updated_manifest["source_status"] = "complete"
                                    updated_manifest["audio_type"] = "unknown"
                                    updated_manifest["updated_at"] = utc_now_iso()
                                    with connect_db(root) as conn:
                                        _sync_manifest_to_db(conn, root, updated_manifest)
                                        conn.commit()
                                    _write_json_atomic(
                                        bundle_dir / "manifest.json", updated_manifest
                                    )
                                    counts["repaired_video_audio"] += 1
                                    items.append(
                                        {
                                            "video_key": vk,
                                            "status": "repaired_video_audio",
                                            "short_side": q.get("short_side"),
                                            "audio_codec": q.get("audio_codec"),
                                            "audio_max_db": vol,
                                        }
                                    )
                                    print(
                                        f"[{idx}/{len(targets)}] {vk} -> repaired_video_audio "
                                        f"({q.get('short_side')}p, audio={q.get('audio_codec')}, "
                                        f"max={vol}dB)",
                                        flush=True,
                                    )
                                else:
                                    counts["source_still_no_audio"] += 1
                                    items.append(
                                        {
                                            "video_key": vk,
                                            "status": "source_still_no_audio",
                                            "quality": q,
                                            "audio_max_db": vol,
                                        }
                                    )
                                    print(
                                        f"[{idx}/{len(targets)}] {vk} -> source_still_no_audio",
                                        flush=True,
                                    )
                        record_platform_success(platform, data_dir=data_dir)
                except Exception as exc:
                    reason = direct_api.safe_error(exc)
                    counts["failed"] += 1
                    items.append({"video_key": vk, "status": "failed", "error": reason})
                    print(f"[{idx}/{len(targets)}] {vk} -> FAILED: {reason}", flush=True)
                    if is_waf_error(reason) or is_risk_error(reason):
                        record_platform_risk_failure(platform, reason, data_dir=data_dir)
                        tripped = True
                        break

                if idx < len(targets):
                    await asyncio.sleep(random.uniform(delay_min, delay_max))
        finally:
            await client.close()

    return {"counts": dict(counts), "items": items, "tripped": tripped}


def repair_audio_bundles(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    *,
    platforms: tuple[str, ...] = ("douyin", "tiktok"),
    video_keys: list[str] | None = None,
    check_silent: bool = False,
    dry_run: bool = False,
    limit: int | None = None,
) -> dict[str, Any]:
    """Re-crawl and repair truncated /note/ Live Photo albums and no-audio video bundles."""
    resolved_data = runner_data_dir(data_dir)
    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=resolved_data)
    targets = find_audio_repair_targets(
        root,
        platforms=platforms,
        video_keys=video_keys,
        check_silent=check_silent,
    )
    if limit is not None:
        targets = targets[:limit]

    if dry_run or not targets:
        return {
            "dry_run": dry_run,
            "selected": len(targets),
            "targets": [
                {
                    "video_key": t["video_key"],
                    "platform": t["platform"],
                    "issue": t.get("issue"),
                    "post_url": t.get("post_url"),
                }
                for t in targets
            ],
        }

    by_platform: dict[str, list[dict[str, Any]]] = {}
    for t in targets:
        by_platform.setdefault(str(t["platform"]), []).append(t)

    per_platform: dict[str, Any] = {}
    for plat, plat_targets in by_platform.items():
        per_platform[plat] = asyncio.run(
            _repair_platform_audio_async(
                plat,
                root,
                plat_targets,
                data_dir=resolved_data,
                dry_run=dry_run,
            )
        )
    return {
        "dry_run": dry_run,
        "selected": len(targets),
        "platforms": per_platform,
    }


if __name__ == "__main__":
    raise SystemExit(main())
