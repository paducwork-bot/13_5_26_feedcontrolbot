"""Adaptive Video Sampling (ffmpeg scene detection) & Local Apple Vision OCR pipeline."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

from feedcrawler.warehouse import relpath_posix, resolve_relpath

EVIDENCE_VERSION_ADAPTIVE_OCR = "adaptive-ocr.v1"
SWIFT_OCR_SCRIPT = Path(__file__).resolve().parent / "ocr_vision.swift"
_PTS_RE = re.compile(r"pts_time:([0-9]+(?:\.[0-9]+)?)")
_CJK_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]")


def parse_scene_timestamps_from_ffmpeg_stderr(
    stderr_text: str,
    *,
    duration_sec: float | None = None,
    min_gap_sec: float = 1.0,
    max_scenes: int = 12,
) -> list[float]:
    """Parse ffmpeg showinfo pts_time values and enforce minimum spacing."""
    raw_times: list[float] = []
    for match in _PTS_RE.finditer(stderr_text or ""):
        try:
            ts = float(match.group(1))
        except ValueError:
            continue
        if ts < 0:
            continue
        if duration_sec and duration_sec > 0 and ts > duration_sec:
            continue
        raw_times.append(round(ts, 2))

    raw_times.sort()
    selected: list[float] = []
    for ts in raw_times:
        if not selected or (ts - selected[-1]) >= min_gap_sec:
            selected.append(ts)
        if len(selected) >= max_scenes:
            break
    return selected


def detect_scene_timestamps(
    video_path: Path,
    duration_sec: float | None = None,
    *,
    threshold: float = 0.28,
    max_scenes: int = 12,
    timeout: float = 30.0,
) -> list[float]:
    """Detect visual scene-change timestamps via ffmpeg select filter."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg or not video_path.is_file():
        return []
    dur = float(duration_sec) if duration_sec and duration_sec > 0 else 0.0
    min_gap = max(0.8, round(dur / float(max_scenes + 2), 2)) if dur > 0 else 1.0
    try:
        proc = subprocess.run(
            [
                ffmpeg,
                "-nostdin",
                "-hide_banner",
                "-i",
                str(video_path),
                "-vf",
                f"fps=2,scale=320:-2,select='gt(scene,{threshold})',showinfo",
                "-an",
                "-f",
                "null",
                "-",
            ],
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return []
    return parse_scene_timestamps_from_ffmpeg_stderr(
        proc.stderr,
        duration_sec=duration_sec,
        min_gap_sec=min_gap,
        max_scenes=max_scenes,
    )


def plan_timeline_timestamps(
    duration_sec: float | None,
    *,
    target_count: int,
    scene_timestamps: list[float] | None = None,
) -> list[tuple[str, float]]:
    """Merge hook + scene-change timestamps with evenly spaced timeline fallbacks."""
    dur = float(duration_sec) if duration_sec and duration_sec > 0 else 10.0
    count = max(1, target_count)
    min_gap = max(0.5, min(1.5, dur / float(count * 2)))

    candidates: list[tuple[str, float]] = []
    # Always capture an early hook point
    hook_ts = round(min(max(0.5, min(1.2, dur * 0.08)), max(0.5, dur - 0.5)), 2)
    candidates.append(("hook", hook_ts))

    # Add scene-change peaks first
    for idx, ts in enumerate(scene_timestamps or [], start=1):
        clamped = round(max(0.4, min(ts, max(0.4, dur - 0.3))), 2)
        if all(abs(clamped - existing_ts) >= min_gap for _, existing_ts in candidates):
            candidates.append((f"scene_{idx:02d}", clamped))
        if len(candidates) >= count:
            break

    # Fill remaining slots evenly across the video timeline
    if len(candidates) < count:
        fractions = [0.10 + (0.78 * i / float(max(1, count - 1))) for i in range(count)]
        for idx, frac in enumerate(fractions, start=1):
            ts = round(max(0.4, min(dur * frac, max(0.4, dur - 0.3))), 2)
            if all(abs(ts - existing_ts) >= min_gap * 0.75 for _, existing_ts in candidates):
                candidates.append((f"t_{idx:02d}", ts))
            if len(candidates) >= count:
                break

    candidates.sort(key=lambda item: item[1])
    # Assign deterministic timestamp-qualified filenames sorted chronologically so
    # different sampling passes (e.g. 3-frame probe vs 5..10-frame final) never collide.
    return [
        (f"f{idx:02d}_{label}_t{max(0, int(round(ts * 100))):06d}", ts)
        for idx, (label, ts) in enumerate(candidates[:count], start=1)
    ]


def extract_frames_at_points(
    video_path: Path,
    frames_dir: Path,
    points: list[tuple[str, float]],
) -> list[dict[str, Any]]:
    """Extract JPEG keyframes atomically via ffmpeg for a list of (label, timestamp)."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg or not video_path.is_file():
        return []
    frames_dir.mkdir(parents=True, exist_ok=True)
    extracted: list[dict[str, Any]] = []
    for label, ts in points:
        target = frames_dir / f"{label}.jpg"
        if target.is_file() and target.stat().st_size > 0:
            extracted.append({"label": label, "time_seconds": ts, "path": target})
            continue
        fd, tmp = tempfile.mkstemp(prefix=f".frame-{label}-", suffix=".jpg", dir=frames_dir)
        os.close(fd)
        tmp_path = Path(tmp)
        try:
            proc = subprocess.run(
                [
                    ffmpeg,
                    "-nostdin",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-y",
                    "-ss",
                    str(ts),
                    "-i",
                    str(video_path),
                    "-frames:v",
                    "1",
                    "-vf",
                    "scale='min(640,iw)':-2",
                    "-q:v",
                    "4",
                    str(tmp_path),
                ],
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
            if proc.returncode == 0 and tmp_path.is_file() and tmp_path.stat().st_size > 0:
                tmp_path.replace(target)
                extracted.append({"label": label, "time_seconds": ts, "path": target})
        except (OSError, subprocess.TimeoutExpired):
            pass
        finally:
            tmp_path.unlink(missing_ok=True)
    return extracted


_OCR_COMPILE_LOCK = threading.Lock()
_OCR_BINARY_CACHE: dict[Path, Path] = {}


def _ensure_compiled_vision_ocr_binary(cache_dir: Path | None = None) -> Path | None:
    if sys.platform != "darwin" or not SWIFT_OCR_SCRIPT.is_file():
        return None
    swiftc = shutil.which("swiftc")
    if not swiftc:
        return None

    base_cache = (cache_dir or (Path(tempfile.gettempdir()) / "feedcontrol-ocr-cache")).resolve()
    cached = _OCR_BINARY_CACHE.get(base_cache)
    if cached is not None and cached.is_file() and os.access(cached, os.X_OK):
        return cached

    with _OCR_COMPILE_LOCK:
        cached = _OCR_BINARY_CACHE.get(base_cache)
        if cached is not None and cached.is_file() and os.access(cached, os.X_OK):
            return cached

        base_cache.mkdir(parents=True, exist_ok=True)
        script_hash = hashlib.sha256(SWIFT_OCR_SCRIPT.read_bytes()).hexdigest()[:12]
        binary = base_cache / f"ocr_vision_{script_hash}"
        if binary.is_file() and os.access(binary, os.X_OK):
            _OCR_BINARY_CACHE[base_cache] = binary
            return binary

        module_cache = base_cache / "swift-module-cache"
        module_cache.mkdir(parents=True, exist_ok=True)
        fd, raw_tmp = tempfile.mkstemp(prefix=f".ocr_vision_{script_hash}.", dir=base_cache)
        os.close(fd)
        tmp_bin = Path(raw_tmp)
        env = dict(os.environ)
        env["TMPDIR"] = str(base_cache)
        try:
            proc = subprocess.run(
                [
                    swiftc,
                    "-O",
                    "-module-cache-path",
                    str(module_cache),
                    str(SWIFT_OCR_SCRIPT),
                    "-o",
                    str(tmp_bin),
                ],
                capture_output=True,
                text=True,
                timeout=60,
                env=env,
                check=False,
            )
            if proc.returncode == 0 and tmp_bin.is_file():
                tmp_bin.replace(binary)
                _OCR_BINARY_CACHE[base_cache] = binary
                return binary
        except (OSError, subprocess.TimeoutExpired):
            pass
        finally:
            tmp_bin.unlink(missing_ok=True)
        return None


def run_apple_vision_ocr(
    image_paths: list[Path],
    *,
    cache_dir: Path | None = None,
    timeout: float = 45.0,
) -> dict[str, list[str]]:
    """Run offline macOS Apple Vision OCR across a batch of images in one call."""
    if not image_paths or os.environ.get("LLM_VIDEO_DISABLE_OCR", "") == "1":
        return {}
    valid_paths = [p for p in image_paths if p.is_file() and p.stat().st_size > 0]
    if not valid_paths:
        return {}
    if sys.platform != "darwin":
        return {}

    binary = _ensure_compiled_vision_ocr_binary(cache_dir=cache_dir)
    if binary is not None:
        cmd = [str(binary), *[str(p) for p in valid_paths]]
        env = dict(os.environ)
    else:
        swift = shutil.which("swift")
        if not swift or not SWIFT_OCR_SCRIPT.is_file():
            return {}
        base_cache = cache_dir or (Path(tempfile.gettempdir()) / "feedcontrol-ocr-cache")
        module_cache = base_cache / "swift-module-cache"
        module_cache.mkdir(parents=True, exist_ok=True)
        cmd = [
            swift,
            "-module-cache-path",
            str(module_cache),
            str(SWIFT_OCR_SCRIPT),
            *[str(p) for p in valid_paths],
        ]
        env = dict(os.environ)
        env["TMPDIR"] = str(base_cache)

    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=env,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return {}
        payload = json.loads(proc.stdout.strip())
    except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError):
        return {}

    out: dict[str, list[str]] = {}
    for entry in payload.get("results") or []:
        path_key = str(entry.get("path") or "")
        lines = [str(line).strip() for line in (entry.get("lines") or []) if str(line).strip()]
        if path_key:
            out[path_key] = lines
    return out


def _normalize_ocr_line(line: str) -> str:
    cleaned = re.sub(r"\s+", " ", line.strip()).lower()
    return re.sub(r"[^\w\u3040-\u9fff\uac00-\ud7af]+", " ", cleaned).strip()


def _is_meaningful_ocr_line(line: str) -> bool:
    norm = _normalize_ocr_line(line)
    if not norm:
        return False
    if _CJK_RE.search(norm):
        return len(norm.replace(" ", "")) >= 2
    return len(norm.replace(" ", "")) >= 3


def _token_jaccard(a: str, b: str) -> float:
    ta = set(a.split())
    tb = set(b.split())
    if not ta or not tb:
        return 0.0
    return len(ta & tb) / float(len(ta | tb))


def deduplicate_ocr_frames(
    frame_ocr_pairs: list[tuple[str, list[str]]],
) -> dict[str, Any]:
    """Merge and deduplicate repeated on-screen text lines across ordered frames."""
    deduped: list[str] = []
    deduped_norms: list[str] = []
    per_frame: list[dict[str, Any]] = []

    for label, lines in frame_ocr_pairs:
        frame_kept = 0
        frame_chars = 0
        for raw_line in lines:
            cleaned = re.sub(r"\s+", " ", raw_line.strip())
            if not _is_meaningful_ocr_line(cleaned):
                continue
            norm = _normalize_ocr_line(cleaned)
            duplicate_idx: int | None = None
            for idx in range(max(0, len(deduped_norms) - 12), len(deduped_norms)):
                prev_norm = deduped_norms[idx]
                if norm == prev_norm:
                    duplicate_idx = idx
                    break
                if norm in prev_norm:
                    duplicate_idx = idx
                    break
                if prev_norm in norm and len(prev_norm) >= 6:
                    # Upgrade shorter truncated OCR line to the fuller version
                    deduped[idx] = cleaned
                    deduped_norms[idx] = norm
                    duplicate_idx = idx
                    break
                if _token_jaccard(norm, prev_norm) >= 0.85:
                    if len(cleaned) > len(deduped[idx]):
                        deduped[idx] = cleaned
                        deduped_norms[idx] = norm
                    duplicate_idx = idx
                    break
            if duplicate_idx is None:
                deduped.append(cleaned)
                deduped_norms.append(norm)
                frame_kept += 1
                frame_chars += len(cleaned)
        per_frame.append(
            {
                "label": label,
                "raw_lines": len(lines),
                "new_lines": frame_kept,
                "new_chars": frame_chars,
            }
        )

    ocr_text = "\n".join(deduped).strip()
    return {
        "deduped_lines": deduped,
        "ocr_text": ocr_text,
        "total_chars": len(ocr_text),
        "per_frame": per_frame,
    }


def _select_vision_subset(
    frame_records: list[dict[str, Any]],
    frame_paths: list[Path],
    max_vision: int,
) -> tuple[list[dict[str, Any]], list[Path]]:
    if len(frame_paths) <= max_vision:
        return frame_records, frame_paths
    n = len(frame_paths)
    indices = sorted(
        {int(round(i * (n - 1) / float(max(1, max_vision - 1)))) for i in range(max_vision)}
    )
    return [frame_records[i] for i in indices], [frame_paths[i] for i in indices]


def collect_adaptive_evidence(
    root: Path,
    bundle_dir: Path,
    manifest: dict[str, Any],
    script_text: str,
    *,
    extract_frames: bool = True,
    enable_ocr: bool = True,
    ocr_fn: Callable[[list[Path]], dict[str, list[str]]] | None = None,
    scene_fn: Callable[[Path, float | None], list[float]] | None = None,
) -> dict[str, Any]:
    """Collect adaptive keyframes + deduplicated local OCR evidence for a video bundle."""
    ocr_runner = ocr_fn or run_apple_vision_ocr
    scene_runner = scene_fn or detect_scene_timestamps

    video_assets = [a for a in manifest.get("assets", []) if a.get("role") == "video"]
    image_assets = [a for a in manifest.get("assets", []) if a.get("role") == "image"]
    has_video_media = bool(video_assets)
    has_image_media = bool(image_assets)

    all_frame_records: list[dict[str, Any]] = []
    all_frame_paths: list[Path] = []
    scene_count = 0
    evidence_profile = "metadata_only"

    if not has_video_media and has_image_media:
        evidence_profile = "slideshow"
        for idx, img in enumerate(image_assets[:10], start=1):
            ipath = resolve_relpath(root, img["relpath"])
            if ipath.is_file():
                all_frame_paths.append(ipath)
                all_frame_records.append(
                    {
                        "label": f"image_{idx:02d}",
                        "time_seconds": None,
                        "relpath": img["relpath"],
                    }
                )
        ocr_map = ocr_runner(all_frame_paths) if (enable_ocr and all_frame_paths) else {}
        ocr_merged = deduplicate_ocr_frames(
            [
                (rec["label"], ocr_map.get(str(fp), []))
                for rec, fp in zip(all_frame_records, all_frame_paths, strict=True)
            ]
        )
        vision_records, vision_paths = _select_vision_subset(
            all_frame_records, all_frame_paths, max_vision=6
        )

    elif extract_frames and has_video_media:
        video_file = resolve_relpath(root, video_assets[0]["relpath"])
        dur = (manifest.get("media_probe") or {}).get("duration_sec")
        frames_dir = bundle_dir / "assessments" / "frames_adaptive"
        frames_dir.mkdir(parents=True, exist_ok=True)

        # Step 1: Fast 3-point probe in an isolated temp dir so probe filenames never
        # collide with or pollute final adaptive keyframes.
        probe_points = plan_timeline_timestamps(dur, target_count=3)
        probe_ocr_by_ts: dict[float, list[str]] = {}
        with tempfile.TemporaryDirectory(prefix=".probe-", dir=frames_dir) as probe_tmp:
            probe_dir = Path(probe_tmp)
            probe_frames = extract_frames_at_points(video_file, probe_dir, probe_points)
            probe_paths = [fr["path"] for fr in probe_frames]
            probe_ocr_map = ocr_runner(probe_paths) if (enable_ocr and probe_paths) else {}
            probe_path_by_ts: dict[float, Path] = {}
            for fr in probe_frames:
                ts_key = round(float(fr["time_seconds"]), 2)
                fpath_probe: Path = fr["path"]
                if fpath_probe.is_file() and fpath_probe.stat().st_size > 0:
                    probe_path_by_ts[ts_key] = fpath_probe
                if str(fpath_probe) in probe_ocr_map:
                    probe_ocr_by_ts[ts_key] = probe_ocr_map[str(fpath_probe)]
            probe_ocr = deduplicate_ocr_frames(
                [(fr["label"], probe_ocr_map.get(str(fr["path"]), [])) for fr in probe_frames]
            )

            has_rich_transcript = len(script_text.strip()) >= 40
            probe_ocr_chars = probe_ocr["total_chars"]

            # Step 2: Scene detection & adaptive sampling count
            if not has_rich_transcript and probe_ocr_chars >= 18:
                evidence_profile = "text_heavy"
                scenes = scene_runner(video_file, dur)
                scene_count = len(scenes)
                target_count = 10
                max_vision = 6
            elif not has_rich_transcript:
                evidence_profile = "motion_visual"
                scenes = scene_runner(video_file, dur)
                scene_count = len(scenes)
                target_count = 8
                max_vision = 8
            elif probe_ocr_chars >= 25:
                evidence_profile = "speech_tutorial_ocr"
                scenes = scene_runner(video_file, dur)
                scene_count = len(scenes)
                target_count = 6
                max_vision = 6
            else:
                evidence_profile = "speech_talking_head"
                scenes = []
                target_count = 5
                max_vision = 5

            points = plan_timeline_timestamps(
                dur, target_count=target_count, scene_timestamps=scenes
            )
            # Reuse exact-timestamp probe JPEGs (e.g. hook) without re-running ffmpeg
            for label, ts in points:
                ts_key = round(float(ts), 2)
                target_jpg = frames_dir / f"{label}.jpg"
                src_probe = probe_path_by_ts.get(ts_key)
                if (
                    src_probe is not None
                    and src_probe.is_file()
                    and not (target_jpg.is_file() and target_jpg.stat().st_size > 0)
                ):
                    shutil.copy2(src_probe, target_jpg)

        frames = extract_frames_at_points(video_file, frames_dir, points)
        for fr in frames:
            fpath: Path = fr["path"]
            all_frame_paths.append(fpath)
            all_frame_records.append(
                {
                    "label": fr["label"],
                    "time_seconds": fr["time_seconds"],
                    "relpath": relpath_posix(root, fpath),
                }
            )

        # Step 3: Run OCR across all sampled frames (reusing probed results by exact timestamp)
        if enable_ocr and all_frame_paths:
            reused_ocr: dict[str, list[str]] = {}
            missing_ocr: list[Path] = []
            for rec, fp in zip(all_frame_records, all_frame_paths, strict=True):
                ts_key = round(float(rec["time_seconds"]), 2)
                if ts_key in probe_ocr_by_ts:
                    reused_ocr[str(fp)] = probe_ocr_by_ts[ts_key]
                else:
                    missing_ocr.append(fp)
            extra_ocr = ocr_runner(missing_ocr) if missing_ocr else {}
            combined_ocr = {**reused_ocr, **extra_ocr}
            ocr_merged = deduplicate_ocr_frames(
                [
                    (rec["label"], combined_ocr.get(str(fp), []))
                    for rec, fp in zip(all_frame_records, all_frame_paths, strict=True)
                ]
            )
        else:
            ocr_merged = {"ocr_text": "", "total_chars": 0, "deduped_lines": [], "per_frame": []}

        vision_records, vision_paths = _select_vision_subset(
            all_frame_records, all_frame_paths, max_vision=max_vision
        )
    else:
        ocr_merged = {"ocr_text": "", "total_chars": 0, "deduped_lines": [], "per_frame": []}
        vision_records, vision_paths = [], []

    ocr_text = ocr_merged["ocr_text"]
    ocr_chars = ocr_merged["total_chars"]
    ocr_relpath: str | None = None
    if ocr_text:
        ocr_file = bundle_dir / "transcripts" / "ocr.txt"
        ocr_file.parent.mkdir(parents=True, exist_ok=True)
        ocr_file.write_text(ocr_text + "\n", encoding="utf-8")
        ocr_relpath = relpath_posix(root, ocr_file)

    return {
        "evidence_version": EVIDENCE_VERSION_ADAPTIVE_OCR,
        "evidence_profile": evidence_profile,
        "has_video_media": has_video_media,
        "has_image_media": has_image_media,
        "scene_count": scene_count,
        "sampled_frame_count": len(all_frame_records),
        "all_frame_records": all_frame_records,
        "vision_frame_records": vision_records,
        "vision_frame_paths": vision_paths,
        "ocr_text": ocr_text,
        "ocr_chars": ocr_chars,
        "ocr_relpath": ocr_relpath,
    }
