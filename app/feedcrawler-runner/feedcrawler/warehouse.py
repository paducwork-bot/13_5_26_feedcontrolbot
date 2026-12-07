"""Unified single-folder local Video Warehouse with SQLite index, checksums, audio & transcripts."""

from __future__ import annotations

import argparse
import hashlib
import html
import json
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
import threading
from collections.abc import Callable
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from feedcrawler.config import runner_data_dir

MEDIA_VIDEO_EXTENSIONS = {".mp4", ".mov", ".mkv", ".webm", ".m4v"}
MEDIA_IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
MEDIA_AUDIO_EXTENSIONS = {".mp3", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".flac"}
MEDIA_EXTENSIONS = MEDIA_VIDEO_EXTENSIONS | MEDIA_IMAGE_EXTENSIONS
SUBTITLE_EXTENSIONS = {".srt", ".vtt"}
METADATA_FILENAMES = {"content.txt", "metadata.txt", "crawl_status.json", "subtitles.json"}
_SLIDE_INDEX_RE = re.compile(r"^(?:image|img|photo|slide|live)[_-]?(\d+)$", re.IGNORECASE)
DEFAULT_WHISPER_MODEL = "mlx-community/whisper-large-v3-turbo"
SUPPORTED_PLATFORMS = ("tiktok", "youtube", "douyin", "bilibili")

SCHEMA_SQL = """
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS videos (
  video_key TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  post_id TEXT NOT NULL,
  bundle_relpath TEXT NOT NULL,
  account_handle TEXT,
  profile_url TEXT,
  post_url TEXT,
  title TEXT,
  source_status TEXT NOT NULL DEFAULT 'complete',
  has_video INTEGER NOT NULL DEFAULT 0,
  has_audio_stream INTEGER NOT NULL DEFAULT 0,
  has_extracted_audio INTEGER NOT NULL DEFAULT 0,
  has_transcript INTEGER NOT NULL DEFAULT 0,
  duration_sec REAL,
  width INTEGER,
  height INTEGER,
  audio_codec TEXT,
  video_codec TEXT,
  audio_gate_status TEXT NOT NULL DEFAULT 'unknown',
  audio_type TEXT NOT NULL DEFAULT 'unknown',
  content_format TEXT,
  music_subtype TEXT,
  has_vocals INTEGER,
  lyrics_status TEXT,
  song_title TEXT,
  song_artist TEXT,
  active_assessment_version TEXT,
  classification_status TEXT NOT NULL DEFAULT 'unclassified',
  primary_topic TEXT,
  labels_json TEXT,
  video_language TEXT,
  languages_json TEXT,
  instruction_language TEXT,
  target_language TEXT,
  on_screen_languages_json TEXT,
  quality_grade TEXT,
  quality_score REAL,
  content_score REAL,
  engagement_score REAL,
  engagement_confidence TEXT,
  metrics_coverage REAL,
  selection_score REAL,
  score_basis TEXT,
  views INTEGER,
  likes INTEGER,
  saves INTEGER,
  comments INTEGER,
  shares INTEGER,
  published_at TEXT,
  metrics_updated_at TEXT,
  ingested_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(platform, post_id)
);

CREATE TABLE IF NOT EXISTS assets (
  asset_id TEXT PRIMARY KEY,
  video_key TEXT NOT NULL REFERENCES videos(video_key) ON DELETE CASCADE,
  role TEXT NOT NULL,
  relpath TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  media_type TEXT,
  verified_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transcripts (
  transcript_id TEXT PRIMARY KEY,
  video_key TEXT NOT NULL REFERENCES videos(video_key) ON DELETE CASCADE,
  source TEXT NOT NULL,
  language TEXT,
  coverage TEXT,
  relpath TEXT NOT NULL,
  script_relpath TEXT,
  char_count INTEGER NOT NULL DEFAULT 0,
  model_version TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS video_assessments (
  assessment_id TEXT PRIMARY KEY,
  video_key TEXT NOT NULL REFERENCES videos(video_key) ON DELETE CASCADE,
  version TEXT NOT NULL,
  status TEXT NOT NULL,
  content_format TEXT,
  rubric_version TEXT,
  evidence_version TEXT,
  labels_json TEXT,
  provisional_labels_json TEXT,
  video_language TEXT,
  quality_grade TEXT,
  quality_score REAL,
  content_score REAL,
  confidence TEXT,
  method_version TEXT,
  relpath TEXT NOT NULL,
  reviewed_at TEXT
);

CREATE TABLE IF NOT EXISTS telegram_replicas (
  replica_id TEXT PRIMARY KEY,
  video_key TEXT NOT NULL REFERENCES videos(video_key) ON DELETE CASCADE,
  profile_url TEXT,
  message_ids_json TEXT NOT NULL,
  fidelity TEXT NOT NULL DEFAULT 'unverified',
  recorded_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS video_metrics_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  video_key TEXT NOT NULL REFERENCES videos(video_key) ON DELETE CASCADE,
  observed_at TEXT NOT NULL,
  views INTEGER,
  likes INTEGER,
  saves INTEGER,
  comments INTEGER,
  shares INTEGER,
  source TEXT NOT NULL DEFAULT 'crawl_metadata',
  UNIQUE(video_key, observed_at, source)
);

CREATE INDEX IF NOT EXISTS idx_videos_platform ON videos(platform);
CREATE INDEX IF NOT EXISTS idx_videos_audio_gate ON videos(audio_gate_status);
CREATE INDEX IF NOT EXISTS idx_videos_classification ON videos(classification_status);
CREATE INDEX IF NOT EXISTS idx_assets_video_key ON assets(video_key);
CREATE INDEX IF NOT EXISTS idx_transcripts_video_key ON transcripts(video_key);
CREATE INDEX IF NOT EXISTS idx_assessments_video_key ON video_assessments(video_key);
CREATE INDEX IF NOT EXISTS idx_metrics_snapshots_video
  ON video_metrics_snapshots(video_key, observed_at DESC);
"""

MIGRATION_COLUMNS = (
    ("audio_type", "TEXT NOT NULL DEFAULT 'unknown'"),
    ("content_format", "TEXT"),
    ("music_subtype", "TEXT"),
    ("has_vocals", "INTEGER"),
    ("lyrics_status", "TEXT"),
    ("song_title", "TEXT"),
    ("song_artist", "TEXT"),
    ("active_assessment_version", "TEXT"),
    ("languages_json", "TEXT"),
    ("instruction_language", "TEXT"),
    ("target_language", "TEXT"),
    ("on_screen_languages_json", "TEXT"),
    ("content_score", "REAL"),
    ("engagement_score", "REAL"),
    ("engagement_confidence", "TEXT"),
    ("metrics_coverage", "REAL"),
    ("selection_score", "REAL"),
    ("score_basis", "TEXT"),
    ("views", "INTEGER"),
    ("likes", "INTEGER"),
    ("saves", "INTEGER"),
    ("comments", "INTEGER"),
    ("shares", "INTEGER"),
    ("published_at", "TEXT"),
    ("metrics_updated_at", "TEXT"),
)

ASSESSMENT_MIGRATION_COLUMNS = (
    ("content_format", "TEXT"),
    ("rubric_version", "TEXT"),
    ("evidence_version", "TEXT"),
    ("content_score", "REAL"),
    ("confidence", "TEXT"),
)

VIEWS_SQL = """
CREATE INDEX IF NOT EXISTS idx_videos_audio_type ON videos(audio_type);
CREATE INDEX IF NOT EXISTS idx_videos_content_format ON videos(content_format);
CREATE INDEX IF NOT EXISTS idx_videos_likes ON videos(likes DESC);
CREATE INDEX IF NOT EXISTS idx_videos_saves ON videos(saves DESC);
DROP VIEW IF EXISTS v_speech_videos;
CREATE VIEW v_speech_videos AS
  SELECT * FROM videos WHERE audio_type IN ('speech', 'speech_with_music');
DROP VIEW IF EXISTS v_music_only_videos;
CREATE VIEW v_music_only_videos AS
  SELECT * FROM videos WHERE audio_type = 'music_only';
DROP VIEW IF EXISTS v_music_vocal_videos;
CREATE VIEW v_music_vocal_videos AS
  SELECT * FROM videos WHERE audio_type = 'music_only' AND has_vocals = 1;
DROP VIEW IF EXISTS v_instrumental_videos;
CREATE VIEW v_instrumental_videos AS
  SELECT * FROM videos WHERE lyrics_status = 'instrumental' OR has_vocals = 0;
DROP VIEW IF EXISTS v_video_catalog;
CREATE VIEW v_video_catalog AS
  SELECT
    video_key,
    platform,
    post_id,
    account_handle,
    title,
    audio_type,
    content_format,
    music_subtype,
    has_vocals,
    lyrics_status,
    song_title,
    song_artist,
    active_assessment_version,
    classification_status,
    primary_topic,
    labels_json,
    languages_json,
    instruction_language,
    target_language,
    on_screen_languages_json,
    quality_grade,
    quality_score,
    content_score,
    engagement_score,
    engagement_confidence,
    metrics_coverage,
    selection_score,
    score_basis,
    views,
    likes,
    saves,
    comments,
    shares,
    CASE
      WHEN views > 0 AND saves IS NOT NULL THEN ROUND(saves * 100.0 / views, 2)
      ELSE NULL
    END AS save_rate_pct,
    CASE
      WHEN views > 0 AND likes IS NOT NULL THEN ROUND(likes * 100.0 / views, 2)
      ELSE NULL
    END AS like_rate_pct,
    duration_sec,
    published_at,
    metrics_updated_at,
    ingested_at,
    updated_at,
    source_status,
    audio_gate_status,
    has_video,
    has_extracted_audio,
    has_transcript,
    post_url,
    bundle_relpath
  FROM videos;
"""


def utc_now_iso() -> str:
    return datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def checksum(path: str | Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def warehouse_root(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
) -> Path:
    raw = warehouse_dir if warehouse_dir not in {None, ""} else os.environ.get("WAREHOUSE_DIR", "")
    if raw:
        path = Path(raw).expanduser()
        if not path.is_absolute():
            path = runner_data_dir(data_dir) / path
        return path.resolve()
    return (runner_data_dir(data_dir) / "warehouse").resolve()


def warehouse_db_path(root: Path) -> Path:
    return root / "warehouse.sqlite3"


def _ensure_schema_migrations(conn: sqlite3.Connection) -> None:
    existing = {row[1] for row in conn.execute("PRAGMA table_info(videos)").fetchall()}
    for col_name, col_def in MIGRATION_COLUMNS:
        if col_name not in existing:
            conn.execute(f"ALTER TABLE videos ADD COLUMN {col_name} {col_def}")
    existing_asmt = {
        row[1] for row in conn.execute("PRAGMA table_info(video_assessments)").fetchall()
    }
    for col_name, col_def in ASSESSMENT_MIGRATION_COLUMNS:
        if col_name not in existing_asmt:
            conn.execute(f"ALTER TABLE video_assessments ADD COLUMN {col_name} {col_def}")
    conn.executescript(VIEWS_SQL)


_SCHEMA_INIT_LOCK = threading.Lock()
_INITIALIZED_DB_KEYS: set[tuple[str, int, int]] = set()
DEFAULT_SQLITE_TIMEOUT_SECONDS = 30.0


def _db_file_identity(db_path: Path) -> tuple[str, int, int] | None:
    try:
        st = db_path.stat()
    except OSError:
        return None
    return (str(db_path.resolve()), st.st_dev, st.st_ino)


@contextmanager
def connect_db(root: Path, *, timeout: float = DEFAULT_SQLITE_TIMEOUT_SECONDS):
    root.mkdir(parents=True, exist_ok=True)
    (root / "videos").mkdir(parents=True, exist_ok=True)
    db_path = warehouse_db_path(root)
    conn = sqlite3.connect(str(db_path), timeout=timeout)
    conn.row_factory = sqlite3.Row
    conn.execute(f"PRAGMA busy_timeout = {int(timeout * 1000)}")
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        ident = _db_file_identity(db_path)
        if ident is None or ident not in _INITIALIZED_DB_KEYS:
            with _SCHEMA_INIT_LOCK:
                ident = _db_file_identity(db_path)
                if ident is None or ident not in _INITIALIZED_DB_KEYS:
                    conn.executescript(SCHEMA_SQL)
                    _ensure_schema_migrations(conn)
                    conn.commit()
                    new_ident = _db_file_identity(db_path)
                    if new_ident is not None:
                        _INITIALIZED_DB_KEYS.add(new_ident)
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@contextmanager
def connect_db_readonly(root: Path, *, timeout: float = DEFAULT_SQLITE_TIMEOUT_SECONDS):
    """Open warehouse.sqlite3 strictly read-only without running DDL or touching the WAL."""
    db_path = warehouse_db_path(root)
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=timeout)
    conn.row_factory = sqlite3.Row
    conn.execute(f"PRAGMA busy_timeout = {int(timeout * 1000)}")
    try:
        yield conn
    finally:
        conn.close()


def init_warehouse(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
) -> Path:
    root = warehouse_root(warehouse_dir=warehouse_dir, data_dir=data_dir)
    with connect_db(root):
        pass
    return root


def _safe_component(value: str, fallback: str = "unknown") -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", str(value or "").strip()).strip("._")
    return cleaned or fallback


def parse_video_key(
    history_id: str | None = None,
    platform: str | None = None,
    post_id: str | None = None,
) -> tuple[str, str, str]:
    plat = (platform or "").strip().lower()
    pid = (post_id or "").strip()
    raw = (history_id or "").strip()
    if raw and ":" in raw:
        left, right = raw.split(":", 1)
        if not plat:
            plat = left.strip().lower()
        if not pid:
            pid = right.strip()
    elif raw and not pid:
        pid = raw
    plat = _safe_component(plat or "unknown", "unknown")
    pid = _safe_component(pid or "unknown", "unknown")
    return plat, pid, f"{plat}:{pid}"


def relpath_posix(root: Path, target: Path) -> str:
    return target.resolve().relative_to(root.resolve()).as_posix()


def resolve_relpath(root: Path, relpath: str) -> Path:
    candidate = (root / relpath).resolve()
    resolved_root = root.resolve()
    if candidate != resolved_root and resolved_root not in candidate.parents:
        raise ValueError(f"warehouse_path_escape: {relpath}")
    return candidate


def _write_json_atomic(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".json-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, indent=2, ensure_ascii=False)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        Path(tmp).replace(path)
    finally:
        Path(tmp).unlink(missing_ok=True)


def _write_text_atomic(path: Path, content: str) -> tuple[str, int]:
    path.parent.mkdir(parents=True, exist_ok=True)
    data = content.encode("utf-8")
    digest = hashlib.sha256(data).hexdigest()
    fd, tmp = tempfile.mkstemp(prefix=".txt-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        if checksum(tmp) != digest:
            raise OSError("warehouse_text_checksum_mismatch")
        Path(tmp).replace(path)
    finally:
        Path(tmp).unlink(missing_ok=True)
    return digest, len(data)


def copy_verified(
    source: Path,
    destination: Path,
    *,
    move: bool = False,
    expected_sha256: str | None = None,
    min_free_bytes: int = 1024**3,
) -> tuple[str, int]:
    src = source.resolve()
    if not src.is_file():
        raise FileNotFoundError(f"warehouse_source_missing: {src}")
    digest = checksum(src)
    if expected_sha256 and digest != expected_sha256:
        raise OSError(f"warehouse_source_checksum_mismatch: {src}")
    size_bytes = src.stat().st_size

    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.exists() and destination.is_file():
        if checksum(destination) == digest and destination.stat().st_size == size_bytes:
            if move and destination.resolve() != src:
                src.unlink(missing_ok=True)
            return digest, size_bytes

    if shutil.disk_usage(destination.parent).free < size_bytes + min_free_bytes:
        raise OSError("warehouse_disk_reserve_below_1GiB")

    fd, tmp = tempfile.mkstemp(prefix=".copy-", dir=destination.parent)
    try:
        with os.fdopen(fd, "wb") as out_stream, src.open("rb") as in_stream:
            shutil.copyfileobj(in_stream, out_stream)
            out_stream.flush()
            os.fsync(out_stream.fileno())
        if checksum(tmp) != digest:
            raise OSError("warehouse_copy_checksum_mismatch")
        Path(tmp).replace(destination)
    finally:
        Path(tmp).unlink(missing_ok=True)

    if checksum(destination) != digest:
        raise OSError("warehouse_target_checksum_mismatch")
    if move and destination.resolve() != src:
        src.unlink(missing_ok=True)
    return digest, size_bytes


def probe_media(path: Path) -> dict[str, Any]:
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return {"ok": False, "error": "ffprobe_missing"}
    if not path.is_file():
        return {"ok": False, "error": "file_missing"}
    try:
        proc = subprocess.run(
            [
                ffprobe,
                "-v",
                "error",
                "-show_entries",
                "stream=codec_type,codec_name,width,height,channels,sample_rate:format=duration",
                "-of",
                "json",
                str(path),
            ],
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    if proc.returncode != 0:
        return {"ok": False, "error": (proc.stderr or "ffprobe_failed").strip()[:200]}
    try:
        parsed = json.loads(proc.stdout or "{}")
    except json.JSONDecodeError:
        return {"ok": False, "error": "ffprobe_invalid_json"}

    streams = parsed.get("streams") or []
    video_streams = [s for s in streams if s.get("codec_type") == "video"]
    audio_streams = [s for s in streams if s.get("codec_type") == "audio"]
    sub_streams = [s for s in streams if s.get("codec_type") == "subtitle"]
    raw_dur = (parsed.get("format") or {}).get("duration")
    try:
        duration_sec = round(float(raw_dur), 2) if raw_dur not in {None, ""} else None
    except ValueError:
        duration_sec = None
    first_v = video_streams[0] if video_streams else {}
    first_a = audio_streams[0] if audio_streams else {}
    return {
        "ok": True,
        "has_video": bool(video_streams),
        "has_audio": bool(audio_streams),
        "video_codec": first_v.get("codec_name"),
        "audio_codec": first_a.get("codec_name"),
        "width": first_v.get("width"),
        "height": first_v.get("height"),
        "duration_sec": duration_sec,
        "subtitle_streams": [s.get("codec_name") for s in sub_streams],
    }


def extract_audio_from_video(
    video_path: Path, audio_dir: Path, *, force: bool = False
) -> Path | None:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg or not video_path.is_file():
        return None
    audio_dir.mkdir(parents=True, exist_ok=True)
    target = audio_dir / "audio.m4a"
    if not force and target.is_file() and target.stat().st_size > 0:
        return target

    for codec_args in (["-c:a", "copy"], ["-c:a", "aac", "-b:a", "256k"]):
        fd, tmp = tempfile.mkstemp(prefix=".audio-", suffix=".m4a", dir=audio_dir)
        os.close(fd)
        tmp_path = Path(tmp)
        try:
            try:
                proc = subprocess.run(
                    [
                        ffmpeg,
                        "-nostdin",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-y",
                        "-i",
                        str(video_path),
                        "-vn",
                        *codec_args,
                        "-movflags",
                        "+faststart",
                        str(tmp_path),
                    ],
                    capture_output=True,
                    text=True,
                    timeout=600,
                    check=False,
                )
            except (OSError, subprocess.TimeoutExpired):
                continue
            if proc.returncode == 0 and tmp_path.is_file() and tmp_path.stat().st_size > 0:
                audio_probe = probe_media(tmp_path)
                if audio_probe.get("error") == "ffprobe_missing" or (
                    audio_probe.get("ok") and audio_probe.get("has_audio")
                ):
                    tmp_path.replace(target)
                    return target
        finally:
            tmp_path.unlink(missing_ok=True)
    return None


_TIMESTAMP_LINE_RE = re.compile(
    r"^\s*(?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}\s*-->\s*(?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}"
)
_INLINE_TAG_RE = re.compile(r"<[^>]+>")


def subtitle_to_script_text(raw_text: str) -> str:
    lines: list[str] = []
    for raw_line in raw_text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = raw_line.strip()
        if not line:
            continue
        upper = line.upper()
        if upper.startswith("WEBVTT") or upper.startswith("KIND:") or upper.startswith("LANGUAGE:"):
            continue
        if upper.startswith("NOTE") or line.isdigit():
            continue
        if _TIMESTAMP_LINE_RE.match(line):
            continue
        cleaned = html.unescape(_INLINE_TAG_RE.sub("", line))
        cleaned = re.sub(r"\s+", " ", cleaned).strip()
        if not cleaned:
            continue
        if lines and lines[-1] == cleaned:
            continue
        lines.append(cleaned)
    return "\n".join(lines).strip()


def infer_subtitle_language(filename: str) -> str | None:
    stem = Path(filename).stem
    # Matches patterns like subtitle_01_vi, video.en, subtitle_1_zh-Hans, asr_mlx_whisper
    for pattern in (
        r"(?:^|[._-])(zh-Hans|zh-Hant|zh-CN|zh-TW|zh|vi|en|ja|ko|es|fr|de)(?:$|[._-])",
        r"\.([a-z]{2}(?:-[A-Za-z]{2,4})?)$",
    ):
        match = re.search(pattern, stem, flags=re.IGNORECASE)
        if match:
            return match.group(1)
    return None


def _parse_optional_int(raw: object) -> int | None:
    if raw is None or isinstance(raw, bool):
        return None
    text = str(raw).strip().replace(",", "")
    if not text:
        return None
    try:
        val = int(float(text))
        return val if val >= 0 else None
    except ValueError:
        return None


def _normalize_publish_timestamp(raw: object) -> str | None:
    text = str(raw or "").strip()
    if not text:
        return None
    if re.fullmatch(r"\d{8}", text):
        return f"{text[:4]}-{text[4:6]}-{text[6:8]}"
    return text


def parse_staging_metadata(post_dir: Path) -> dict[str, Any]:
    info: dict[str, Any] = {
        "platform": None,
        "post_id": None,
        "account_handle": None,
        "profile_url": None,
        "post_url": None,
        "title": None,
        "caption_excerpt": None,
        "views": None,
        "likes": None,
        "saves": None,
        "comments": None,
        "shares": None,
        "published_at": None,
        "metrics_updated_at": None,
    }
    status_file = post_dir / "crawl_status.json"
    if status_file.is_file():
        try:
            cs = json.loads(status_file.read_text(encoding="utf-8"))
            info["platform"] = cs.get("platform") or info["platform"]
            info["post_id"] = cs.get("post_id") or info["post_id"]
            info["profile_url"] = cs.get("profile_url") or info["profile_url"]
            if cs.get("updated_at"):
                info["metrics_updated_at"] = str(cs["updated_at"]).strip()
        except Exception:
            pass

    meta_file = post_dir / "metadata.txt"
    if meta_file.is_file():
        try:
            for line in meta_file.read_text(encoding="utf-8", errors="replace").splitlines():
                if ":" not in line:
                    continue
                key, val = line.split(":", 1)
                key = key.strip().lower()
                val = val.strip()
                if not val:
                    continue
                if key == "title" and not info["title"]:
                    info["title"] = val
                elif key in {"video url", "post url"} and not info["post_url"]:
                    info["post_url"] = val
                elif key in {"profile url", "channel url"} and not info["profile_url"]:
                    info["profile_url"] = val
                elif key in {"author", "channel", "profile name"} and not info["account_handle"]:
                    info["account_handle"] = val
                elif key == "video id" and not info["post_id"]:
                    info["post_id"] = val
                elif key in {"views", "view count", "plays"} and info["views"] is None:
                    info["views"] = _parse_optional_int(val)
                elif key in {"likes", "like count"} and info["likes"] is None:
                    info["likes"] = _parse_optional_int(val)
                elif (
                    key in {"saves", "bookmarks", "collects", "save count"}
                    and info["saves"] is None
                ):
                    info["saves"] = _parse_optional_int(val)
                elif key in {"comments", "comment count"} and info["comments"] is None:
                    info["comments"] = _parse_optional_int(val)
                elif key in {"shares", "share count"} and info["shares"] is None:
                    info["shares"] = _parse_optional_int(val)
                elif (
                    key in {"published at", "publish time", "upload date"}
                    and not info["published_at"]
                ):
                    info["published_at"] = _normalize_publish_timestamp(val)
                elif key == "created at" and not info["metrics_updated_at"]:
                    info["metrics_updated_at"] = val
        except Exception:
            pass

    if not any(info[k] is not None for k in ("views", "likes", "saves", "comments", "shares")):
        info["metrics_updated_at"] = None

    content_file = post_dir / "content.txt"
    if content_file.is_file():
        try:
            text = re.sub(
                r"\s+", " ", content_file.read_text(encoding="utf-8", errors="replace")
            ).strip()
            if text:
                info["caption_excerpt"] = text[:400]
                if not info["title"]:
                    info["title"] = text[:140]
        except Exception:
            pass

    if (
        not info["account_handle"]
        and post_dir.parent.name not in SUPPORTED_PLATFORMS
        and post_dir.name != "metadata"
    ):
        info["account_handle"] = post_dir.parent.name
    return info


def _role_for_media(path: Path) -> tuple[str, str]:
    ext = path.suffix.lower()
    if ext in MEDIA_VIDEO_EXTENSIONS:
        return "video", f"video/{ext.lstrip('.')}"
    if ext in MEDIA_IMAGE_EXTENSIONS:
        mime = "jpeg" if ext in {".jpg", ".jpeg"} else ext.lstrip(".")
        return "image", f"image/{mime}"
    if ext in MEDIA_AUDIO_EXTENSIONS:
        audio_mimes = {
            ".mp3": "audio/mpeg",
            ".m4a": "audio/mp4",
            ".aac": "audio/aac",
            ".ogg": "audio/ogg",
            ".opus": "audio/opus",
            ".wav": "audio/wav",
            ".flac": "audio/flac",
        }
        return "audio", audio_mimes.get(ext, "audio/mpeg")
    return "media", "application/octet-stream"


def _slide_stem_key(path: Path) -> str:
    stem = path.stem.strip().lower()
    match = _SLIDE_INDEX_RE.match(stem)
    if match:
        return f"idx:{int(match.group(1))}"
    return f"stem:{stem}"


def _load_manifest(bundle_dir: Path) -> dict[str, Any]:
    mf = bundle_dir / "manifest.json"
    if mf.is_file():
        try:
            return json.loads(mf.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {}


def _choose_primary_transcript(transcripts: list[dict[str, Any]]) -> dict[str, Any] | None:
    if not transcripts:
        return None
    rank = {
        "lyrics_verified": 0,
        "platform_manual": 1,
        "platform_automatic": 2,
        "local_asr": 3,
    }
    return sorted(
        transcripts,
        key=lambda t: (
            rank.get(str(t.get("source") or ""), 9),
            -int(t.get("char_count") or 0),
        ),
    )[0]


def _sync_manifest_to_db(conn: sqlite3.Connection, root: Path, manifest: dict[str, Any]) -> None:
    video_key = manifest["video_key"]
    assets = manifest.get("assets") or []
    transcripts = manifest.get("transcripts") or []
    assessments = manifest.get("assessments") or []
    replicas = manifest.get("telegram_replicas") or []
    probe = manifest.get("media_probe") or {}

    has_video = int(any(a.get("role") == "video" for a in assets))
    has_audio_stream = int(bool(probe.get("has_audio")))
    has_extracted_audio = int(any(a.get("role") == "audio" for a in assets))
    has_transcript = int(any(int(t.get("char_count") or 0) > 0 for t in transcripts))

    if manifest.get("source_status") == "missing_source_media":
        audio_gate = "media_missing"
    elif not has_video:
        audio_gate = "no_audio"
    elif probe.get("ok") and not has_audio_stream:
        audio_gate = "no_audio"
    elif has_transcript:
        audio_gate = "transcript_ready"
    elif has_audio_stream:
        audio_gate = "pending_audio_transcript"
    else:
        audio_gate = "unknown"

    manifest["audio_gate_status"] = audio_gate

    active_ver = manifest.get("active_assessment_version")
    latest_assessment = None
    if active_ver:
        for asmt in assessments:
            if asmt.get("version") == active_ver:
                latest_assessment = asmt
                break
    if latest_assessment is None and assessments:
        latest_assessment = assessments[-1]
        active_ver = latest_assessment.get("version")

    cls_status = manifest.get("classification_status") or "unclassified"
    labels = manifest.get("labels")
    video_lang = manifest.get("video_language")
    audio_type = manifest.get("audio_type") or "unknown"
    content_format = manifest.get("content_format")
    music_subtype = manifest.get("music_subtype")
    raw_has_vocals = manifest.get("has_vocals")
    has_vocals = None if raw_has_vocals is None else int(bool(raw_has_vocals))
    lyrics_status = manifest.get("lyrics_status")
    song_title = manifest.get("song_title")
    song_artist = manifest.get("song_artist")
    languages = manifest.get("languages")
    instruction_lang = manifest.get("instruction_language")
    target_lang = manifest.get("target_language")
    on_screen_langs = manifest.get("on_screen_languages")
    quality_grade = manifest.get("quality_grade")
    quality_score = manifest.get("quality_score")
    content_score = manifest.get("content_score")
    engagement_score = manifest.get("engagement_score")
    engagement_confidence = manifest.get("engagement_confidence")
    metrics_coverage = manifest.get("metrics_coverage")
    selection_score = manifest.get("selection_score")
    score_basis = manifest.get("score_basis")

    if latest_assessment:
        cls_status = latest_assessment.get("status") or cls_status
        labels = latest_assessment.get("labels") or latest_assessment.get("provisional_labels")
        audio_type = latest_assessment.get("audio_type") or audio_type
        content_format = latest_assessment.get("content_format")
        music_subtype = latest_assessment.get("music_subtype")
        if "languages" in latest_assessment:
            languages = latest_assessment.get("languages")
        if "instruction_language" in latest_assessment:
            instruction_lang = latest_assessment.get("instruction_language")
        if "target_language" in latest_assessment:
            target_lang = latest_assessment.get("target_language")
        if "on_screen_languages" in latest_assessment:
            on_screen_langs = latest_assessment.get("on_screen_languages")
        if audio_type == "music_only":
            # Never inherit background song lyric language as primary spoken language
            video_lang = (
                on_screen_langs[0]
                if isinstance(on_screen_langs, list) and on_screen_langs
                else None
            )
        else:
            video_lang = latest_assessment.get("video_language") or (
                languages[0] if isinstance(languages, list) and languages else video_lang
            )
        quality_grade = latest_assessment.get("quality_grade")
        quality_score = latest_assessment.get("quality_score")
        content_score = (
            latest_assessment.get("content_score")
            if latest_assessment.get("content_score") is not None
            else quality_score
        )
        if engagement_score is not None and score_basis == "content_plus_engagement":
            pass
        elif latest_assessment.get("score_basis") and not score_basis:
            score_basis = latest_assessment.get("score_basis")
        elif content_score is not None and not score_basis:
            score_basis = "content_only"

    if content_score is None and quality_score is not None:
        content_score = quality_score

    if audio_type == "unknown" and audio_gate == "no_audio" and has_video:
        audio_type = "silent"

    if not video_lang and audio_type != "music_only" and transcripts:
        primary_t = _choose_primary_transcript(transcripts)
        if primary_t:
            video_lang = primary_t.get("language")

    if cls_status == "unclassified" and audio_gate == "pending_audio_transcript":
        cls_status = "pending_audio_transcript"
    elif cls_status == "pending_audio_transcript" and audio_gate == "transcript_ready":
        cls_status = "ready_for_classification"

    primary_topic = labels[0] if isinstance(labels, list) and labels else None
    metrics = manifest.get("metrics") if isinstance(manifest.get("metrics"), dict) else {}
    metrics_snapshots = manifest.get("metrics_snapshots") or []
    latest_snap = metrics_snapshots[-1] if metrics_snapshots else {}
    views = metrics.get("views") if metrics.get("views") is not None else latest_snap.get("views")
    likes = metrics.get("likes") if metrics.get("likes") is not None else latest_snap.get("likes")
    saves = metrics.get("saves") if metrics.get("saves") is not None else latest_snap.get("saves")
    comments = (
        metrics.get("comments")
        if metrics.get("comments") is not None
        else latest_snap.get("comments")
    )
    shares = (
        metrics.get("shares") if metrics.get("shares") is not None else latest_snap.get("shares")
    )
    published_at = manifest.get("published_at")
    metrics_updated_at = (
        manifest.get("metrics_updated_at")
        or metrics.get("observed_at")
        or latest_snap.get("observed_at")
    )

    manifest["audio_type"] = audio_type
    manifest["content_format"] = content_format
    manifest["music_subtype"] = music_subtype
    manifest["has_vocals"] = None if has_vocals is None else bool(has_vocals)
    manifest["lyrics_status"] = lyrics_status
    manifest["song_title"] = song_title
    manifest["song_artist"] = song_artist
    manifest["active_assessment_version"] = active_ver
    manifest["classification_status"] = cls_status
    manifest["video_language"] = video_lang
    manifest["languages"] = languages
    manifest["instruction_language"] = instruction_lang
    manifest["target_language"] = target_lang
    manifest["on_screen_languages"] = on_screen_langs
    manifest["quality_grade"] = quality_grade
    manifest["quality_score"] = quality_score
    manifest["content_score"] = content_score
    manifest["engagement_score"] = engagement_score
    manifest["engagement_confidence"] = engagement_confidence
    manifest["metrics_coverage"] = metrics_coverage
    manifest["selection_score"] = selection_score
    manifest["score_basis"] = score_basis
    manifest["published_at"] = published_at
    manifest["metrics_updated_at"] = metrics_updated_at

    conn.execute(
        """
        INSERT INTO videos (
          video_key, platform, post_id, bundle_relpath, account_handle, profile_url, post_url,
          title, source_status, has_video, has_audio_stream, has_extracted_audio, has_transcript,
          duration_sec, width, height, audio_codec, video_codec, audio_gate_status,
          audio_type, content_format, music_subtype, has_vocals, lyrics_status,
          song_title, song_artist, active_assessment_version,
          classification_status, primary_topic, labels_json,
          video_language, languages_json, instruction_language, target_language,
          on_screen_languages_json, quality_grade, quality_score,
          content_score, engagement_score, engagement_confidence, metrics_coverage,
          selection_score, score_basis,
          views, likes, saves, comments, shares, published_at, metrics_updated_at,
          ingested_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
        ON CONFLICT(video_key) DO UPDATE SET
          bundle_relpath=excluded.bundle_relpath,
          account_handle=COALESCE(excluded.account_handle, videos.account_handle),
          profile_url=COALESCE(excluded.profile_url, videos.profile_url),
          post_url=COALESCE(excluded.post_url, videos.post_url),
          title=COALESCE(excluded.title, videos.title),
          source_status=excluded.source_status,
          has_video=excluded.has_video,
          has_audio_stream=excluded.has_audio_stream,
          has_extracted_audio=excluded.has_extracted_audio,
          has_transcript=excluded.has_transcript,
          duration_sec=excluded.duration_sec,
          width=excluded.width,
          height=excluded.height,
          audio_codec=excluded.audio_codec,
          video_codec=excluded.video_codec,
          audio_gate_status=excluded.audio_gate_status,
          audio_type=excluded.audio_type,
          content_format=excluded.content_format,
          music_subtype=excluded.music_subtype,
          has_vocals=excluded.has_vocals,
          lyrics_status=excluded.lyrics_status,
          song_title=excluded.song_title,
          song_artist=excluded.song_artist,
          active_assessment_version=excluded.active_assessment_version,
          classification_status=excluded.classification_status,
          primary_topic=excluded.primary_topic,
          labels_json=excluded.labels_json,
          video_language=excluded.video_language,
          languages_json=excluded.languages_json,
          instruction_language=excluded.instruction_language,
          target_language=excluded.target_language,
          on_screen_languages_json=excluded.on_screen_languages_json,
          quality_grade=excluded.quality_grade,
          quality_score=excluded.quality_score,
          content_score=excluded.content_score,
          engagement_score=COALESCE(excluded.engagement_score, videos.engagement_score),
          engagement_confidence=COALESCE(
            excluded.engagement_confidence, videos.engagement_confidence
          ),
          metrics_coverage=COALESCE(excluded.metrics_coverage, videos.metrics_coverage),
          selection_score=COALESCE(excluded.selection_score, videos.selection_score),
          score_basis=COALESCE(excluded.score_basis, videos.score_basis),
          views=COALESCE(excluded.views, videos.views),
          likes=COALESCE(excluded.likes, videos.likes),
          saves=COALESCE(excluded.saves, videos.saves),
          comments=COALESCE(excluded.comments, videos.comments),
          shares=COALESCE(excluded.shares, videos.shares),
          published_at=COALESCE(excluded.published_at, videos.published_at),
          metrics_updated_at=COALESCE(excluded.metrics_updated_at, videos.metrics_updated_at),
          updated_at=excluded.updated_at
        """,
        (
            video_key,
            manifest["platform"],
            manifest["post_id"],
            manifest["bundle_relpath"],
            manifest.get("account_handle"),
            manifest.get("profile_url"),
            manifest.get("post_url"),
            manifest.get("title"),
            manifest.get("source_status", "complete"),
            has_video,
            has_audio_stream,
            has_extracted_audio,
            has_transcript,
            probe.get("duration_sec"),
            probe.get("width"),
            probe.get("height"),
            probe.get("audio_codec"),
            probe.get("video_codec"),
            audio_gate,
            audio_type,
            content_format,
            music_subtype,
            has_vocals,
            lyrics_status,
            song_title,
            song_artist,
            active_ver,
            cls_status,
            primary_topic,
            json.dumps(labels, ensure_ascii=False) if labels else None,
            video_lang,
            json.dumps(languages, ensure_ascii=False) if languages is not None else None,
            instruction_lang,
            target_lang,
            (
                json.dumps(on_screen_langs, ensure_ascii=False)
                if on_screen_langs is not None
                else None
            ),
            quality_grade,
            quality_score,
            content_score,
            engagement_score,
            engagement_confidence,
            metrics_coverage,
            selection_score,
            score_basis,
            views,
            likes,
            saves,
            comments,
            shares,
            published_at,
            metrics_updated_at,
            manifest["ingested_at"],
            manifest["updated_at"],
        ),
    )

    for snap in metrics_snapshots:
        obs_at = str(snap.get("observed_at") or manifest["updated_at"])
        src_name = str(snap.get("source") or "crawl_metadata")
        snap_id = hashlib.sha256(f"{video_key}|{obs_at}|{src_name}".encode()).hexdigest()[:24]
        conn.execute(
            """
            INSERT OR REPLACE INTO video_metrics_snapshots (
              snapshot_id, video_key, observed_at, views, likes, saves, comments, shares, source
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                snap_id,
                video_key,
                obs_at,
                snap.get("views"),
                snap.get("likes"),
                snap.get("saves"),
                snap.get("comments"),
                snap.get("shares"),
                src_name,
            ),
        )

    conn.execute("DELETE FROM assets WHERE video_key = ?", (video_key,))
    for a in assets:
        conn.execute(
            """
            INSERT OR REPLACE INTO assets (
              asset_id, video_key, role, relpath, sha256, size_bytes, media_type, verified_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                f"{video_key}:{a['relpath']}",
                video_key,
                a["role"],
                a["relpath"],
                a["sha256"],
                int(a["size_bytes"]),
                a.get("media_type"),
                a.get("verified_at") or manifest["updated_at"],
            ),
        )

    conn.execute("DELETE FROM transcripts WHERE video_key = ?", (video_key,))
    for t in transcripts:
        conn.execute(
            """
            INSERT OR REPLACE INTO transcripts (
              transcript_id, video_key, source, language, coverage, relpath, script_relpath,
              char_count, model_version, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                f"{video_key}:{t['relpath']}",
                video_key,
                t["source"],
                t.get("language"),
                t.get("coverage"),
                t["relpath"],
                t.get("script_relpath"),
                int(t.get("char_count") or 0),
                t.get("model_version"),
                t.get("created_at") or manifest["updated_at"],
            ),
        )

    conn.execute("DELETE FROM video_assessments WHERE video_key = ?", (video_key,))
    for idx, asmt in enumerate(assessments, start=1):
        version = str(asmt.get("version") or f"v{idx}")
        asmt_content_score = (
            asmt.get("content_score")
            if asmt.get("content_score") is not None
            else asmt.get("quality_score")
        )
        conn.execute(
            """
            INSERT OR REPLACE INTO video_assessments (
              assessment_id, video_key, version, status, content_format, rubric_version,
              evidence_version, labels_json, provisional_labels_json,
              video_language, quality_grade, quality_score, content_score, confidence,
              method_version, relpath, reviewed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                f"{video_key}:{version}",
                video_key,
                version,
                asmt.get("status") or "provisional",
                asmt.get("content_format"),
                asmt.get("rubric_version"),
                asmt.get("evidence_version"),
                (
                    json.dumps(asmt.get("labels"), ensure_ascii=False)
                    if asmt.get("labels") is not None
                    else None
                ),
                (
                    json.dumps(asmt.get("provisional_labels"), ensure_ascii=False)
                    if asmt.get("provisional_labels") is not None
                    else None
                ),
                asmt.get("video_language"),
                asmt.get("quality_grade"),
                asmt.get("quality_score"),
                asmt_content_score,
                asmt.get("confidence"),
                asmt.get("method_version"),
                asmt["relpath"],
                asmt.get("reviewed_at"),
            ),
        )

    conn.execute("DELETE FROM telegram_replicas WHERE video_key = ?", (video_key,))
    for rep in replicas:
        msg_ids = rep.get("telegram_message_ids") or []
        rep_id = hashlib.sha256(
            json.dumps(
                {
                    "video_key": video_key,
                    "profile_url": rep.get("profile_url"),
                    "ids": msg_ids,
                },
                sort_keys=True,
            ).encode()
        ).hexdigest()[:24]
        conn.execute(
            """
            INSERT OR REPLACE INTO telegram_replicas (
              replica_id, video_key, profile_url, message_ids_json, fidelity, recorded_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                rep_id,
                video_key,
                rep.get("profile_url"),
                json.dumps(msg_ids),
                rep.get("fidelity") or "unverified",
                rep.get("recorded_at") or manifest["updated_at"],
            ),
        )


def _upsert_asset_entry(
    assets: list[dict[str, Any]],
    *,
    role: str,
    relpath: str,
    sha256: str,
    size_bytes: int,
    media_type: str,
    verified_at: str,
) -> None:
    for item in assets:
        if item["relpath"] == relpath:
            item.update(
                {
                    "role": role,
                    "sha256": sha256,
                    "size_bytes": size_bytes,
                    "media_type": media_type,
                    "verified_at": verified_at,
                }
            )
            return
    assets.append(
        {
            "role": role,
            "relpath": relpath,
            "sha256": sha256,
            "size_bytes": size_bytes,
            "media_type": media_type,
            "verified_at": verified_at,
        }
    )


def _rebuild_script_file(root: Path, bundle_dir: Path, manifest: dict[str, Any], now: str) -> None:
    transcripts = manifest.get("transcripts") or []
    primary = _choose_primary_transcript(transcripts)
    if not primary:
        return
    src_file = resolve_relpath(root, primary["relpath"])
    if not src_file.is_file():
        return
    raw_text = src_file.read_text(encoding="utf-8", errors="replace")
    script_text = subtitle_to_script_text(raw_text)
    if not script_text:
        return
    script_path = bundle_dir / "transcripts" / "script.txt"
    sha, size = _write_text_atomic(script_path, script_text + "\n")
    script_rel = relpath_posix(root, script_path)
    primary["script_relpath"] = script_rel
    primary["char_count"] = len(script_text)
    _upsert_asset_entry(
        manifest.setdefault("assets", []),
        role="script",
        relpath=script_rel,
        sha256=sha,
        size_bytes=size,
        media_type="text/plain",
        verified_at=now,
    )


def _apply_metadata_metrics(
    manifest: dict[str, Any],
    meta_info: dict[str, Any],
    now: str,
    *,
    source: str = "crawl_metadata",
) -> bool:
    changed = False
    if meta_info.get("published_at") and not manifest.get("published_at"):
        manifest["published_at"] = meta_info["published_at"]
        changed = True
    has_any = any(
        meta_info.get(k) is not None for k in ("views", "likes", "saves", "comments", "shares")
    )
    if not has_any:
        return changed
    observed_at = meta_info.get("metrics_updated_at") or now
    snapshot = {
        "observed_at": observed_at,
        "views": meta_info.get("views"),
        "likes": meta_info.get("likes"),
        "saves": meta_info.get("saves"),
        "comments": meta_info.get("comments"),
        "shares": meta_info.get("shares"),
        "source": source,
    }
    snaps = manifest.setdefault("metrics_snapshots", [])
    existing_idx = next(
        (
            i
            for i, s in enumerate(snaps)
            if s.get("observed_at") == observed_at and s.get("source") == source
        ),
        None,
    )
    if existing_idx is None:
        snaps.append(snapshot)
        changed = True
    elif snaps[existing_idx] != snapshot:
        snaps[existing_idx] = snapshot
        changed = True
    snaps.sort(key=lambda s: str(s.get("observed_at") or ""))
    latest = snaps[-1]
    if manifest.get("metrics") != latest:
        manifest["metrics"] = dict(latest)
        manifest["metrics_updated_at"] = latest.get("observed_at")
        changed = True
    return changed


def ingest_post(
    *,
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    history_id: str | None = None,
    platform: str | None = None,
    post_id: str | None = None,
    media_files: list[Path] | None = None,
    staging_dir: Path | None = None,
    profile_url: str | None = None,
    post_url: str | None = None,
    account_handle: str | None = None,
    title: str | None = None,
    telegram_message_ids: list[int] | None = None,
    telegram_fidelity: str = "unverified",
    expected_sha256_by_path: dict[Path, str] | None = None,
    extract_audio: bool = True,
    move: bool = False,
    source_status_override: str | None = None,
) -> dict[str, Any]:
    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_dir)
    plat, pid, video_key = parse_video_key(
        history_id=history_id, platform=platform, post_id=post_id
    )
    bundle_dir = root / "videos" / plat / pid
    bundle_dir.mkdir(parents=True, exist_ok=True)
    now = utc_now_iso()

    manifest = _load_manifest(bundle_dir)
    if not manifest:
        manifest = {
            "schema_version": 2,
            "video_key": video_key,
            "platform": plat,
            "post_id": pid,
            "bundle_relpath": relpath_posix(root, bundle_dir),
            "ingested_at": now,
            "updated_at": now,
            "source_status": "complete",
            "assets": [],
            "transcripts": [],
            "assessments": [],
            "telegram_replicas": [],
        }
    manifest["updated_at"] = now
    manifest["bundle_relpath"] = relpath_posix(root, bundle_dir)

    meta_info = parse_staging_metadata(staging_dir) if staging_dir and staging_dir.is_dir() else {}
    for field, value in (
        ("account_handle", account_handle or meta_info.get("account_handle")),
        ("profile_url", profile_url or meta_info.get("profile_url")),
        ("post_url", post_url or meta_info.get("post_url")),
        ("title", title or meta_info.get("title")),
        ("caption_excerpt", meta_info.get("caption_excerpt")),
    ):
        if value and not manifest.get(field):
            manifest[field] = value
    _apply_metadata_metrics(manifest, meta_info, now)

    assets = manifest.setdefault("assets", [])
    existing_media_shas = {
        a["sha256"]: a["relpath"]
        for a in assets
        if a.get("role") in {"video", "image", "live_video"}
    }

    # 1. Media files (video / image / paired live_video)
    media_dir = bundle_dir / "media"
    expected_map = expected_sha256_by_path or {}
    video_targets: list[Path] = []
    image_targets: list[Path] = []
    live_video_targets: list[Path] = []

    raw_media_paths = [
        Path(raw_media) for raw_media in (media_files or []) if Path(raw_media).is_file()
    ]
    image_inputs = [p for p in raw_media_paths if _role_for_media(p)[0] == "image"]
    other_inputs = [p for p in raw_media_paths if _role_for_media(p)[0] != "image"]
    ordered_media_paths = [*image_inputs, *other_inputs]

    # Track source stem -> warehouse 1-based slide index so live photo clips
    # (e.g. image-01.mp4 paired with image-01.webp) retain exact slide pairing.
    slide_index_by_key: dict[str, int] = {}
    for a in assets:
        if a.get("role") == "image":
            existing_path = Path(a["relpath"])
            m = _SLIDE_INDEX_RE.match(existing_path.stem)
            if m:
                slide_index_by_key[_slide_stem_key(existing_path)] = int(m.group(1))

    has_album_images = bool(image_inputs) or any(a.get("role") == "image" for a in assets)

    for src in ordered_media_paths:
        src_sha = checksum(src)
        role, media_type = _role_for_media(src)
        stem_key = _slide_stem_key(src)

        paired_slide_idx: int | None = None
        if role == "video" and has_album_images:
            if stem_key in slide_index_by_key:
                paired_slide_idx = slide_index_by_key[stem_key]
            elif _SLIDE_INDEX_RE.match(src.stem.strip().lower()):
                paired_slide_idx = int(_SLIDE_INDEX_RE.match(src.stem.strip().lower()).group(1))
            if paired_slide_idx is not None:
                role = "live_video"

        if src_sha in existing_media_shas:
            target = resolve_relpath(root, existing_media_shas[src_sha])
            if move and target.resolve() != src.resolve():
                src.unlink(missing_ok=True)
            if role == "image":
                m = _SLIDE_INDEX_RE.match(target.stem)
                if m:
                    slide_index_by_key[stem_key] = int(m.group(1))
        else:
            ext = src.suffix.lower() or ".bin"
            existing_same_role = [a for a in assets if a.get("role") == role]
            if role == "video" and not existing_same_role:
                dest_name = f"video{ext}"
            elif role == "video":
                dest_name = f"video_{len(existing_same_role) + 1:02d}{ext}"
            elif role == "live_video" and paired_slide_idx is not None:
                dest_name = f"image_{paired_slide_idx:02d}{ext}"
            elif role == "live_video":
                dest_name = f"live_{len(existing_same_role) + 1:02d}{ext}"
            else:
                next_idx = len(existing_same_role) + 1
                slide_index_by_key[stem_key] = next_idx
                dest_name = f"image_{next_idx:02d}{ext}"
            target = media_dir / dest_name
            sha, size = copy_verified(
                src,
                target,
                move=move,
                expected_sha256=expected_map.get(src),
            )
            rel = relpath_posix(root, target)
            _upsert_asset_entry(
                assets,
                role=role,
                relpath=rel,
                sha256=sha,
                size_bytes=size,
                media_type=media_type,
                verified_at=now,
            )
            existing_media_shas[sha] = rel
        if role == "video":
            video_targets.append(target)
        elif role == "image":
            image_targets.append(target)
        elif role == "live_video":
            live_video_targets.append(target)

    # Also locate existing media in bundle if already present
    audio_targets: list[Path] = []
    for a in assets:
        cand = resolve_relpath(root, a["relpath"])
        if not cand.is_file():
            continue
        if a.get("role") == "video" and cand not in video_targets:
            video_targets.append(cand)
        elif a.get("role") == "image" and cand not in image_targets:
            image_targets.append(cand)
        elif a.get("role") == "live_video" and cand not in live_video_targets:
            live_video_targets.append(cand)
        elif a.get("role") == "audio" and cand not in audio_targets:
            audio_targets.append(cand)

    # 2. Metadata, Subtitle & optional Album Audio sidecars from staging_dir
    if staging_dir and staging_dir.is_dir():
        meta_dir = bundle_dir / "metadata"
        tr_dir = bundle_dir / "transcripts"
        audio_dir = bundle_dir / "audio"
        transcripts = manifest.setdefault("transcripts", [])
        existing_tr_rels = {t["relpath"] for t in transcripts}
        existing_audio_shas = {
            a["sha256"]: a["relpath"] for a in assets if a.get("role") == "audio"
        }

        for entry in sorted(staging_dir.iterdir()):
            if not entry.is_file():
                continue
            if entry.name in METADATA_FILENAMES:
                target = meta_dir / entry.name
                sha, size = copy_verified(entry, target, move=move)
                _upsert_asset_entry(
                    assets,
                    role="metadata",
                    relpath=relpath_posix(root, target),
                    sha256=sha,
                    size_bytes=size,
                    media_type="application/json" if entry.suffix == ".json" else "text/plain",
                    verified_at=now,
                )
            elif entry.suffix.lower() in SUBTITLE_EXTENSIONS:
                target = tr_dir / entry.name
                sha, size = copy_verified(entry, target, move=move)
                rel = relpath_posix(root, target)
                _upsert_asset_entry(
                    assets,
                    role="subtitle",
                    relpath=rel,
                    sha256=sha,
                    size_bytes=size,
                    media_type=(
                        "text/vtt" if entry.suffix.lower() == ".vtt" else "application/x-subrip"
                    ),
                    verified_at=now,
                )
                if rel not in existing_tr_rels:
                    cleaned = subtitle_to_script_text(
                        target.read_text(encoding="utf-8", errors="replace")
                    )
                    transcripts.append(
                        {
                            "source": "platform_automatic",
                            "language": infer_subtitle_language(entry.name),
                            "coverage": "unknown",
                            "relpath": rel,
                            "script_relpath": None,
                            "char_count": len(cleaned),
                            "model_version": None,
                            "created_at": now,
                        }
                    )
                    existing_tr_rels.add(rel)
            elif (
                entry.suffix.lower() in MEDIA_AUDIO_EXTENSIONS
                and not video_targets
                and entry.stat().st_size > 0
            ):
                src_sha = checksum(entry)
                if src_sha in existing_audio_shas:
                    target = resolve_relpath(root, existing_audio_shas[src_sha])
                    if move and target.resolve() != entry.resolve():
                        entry.unlink(missing_ok=True)
                else:
                    _, audio_mime = _role_for_media(entry)
                    target = audio_dir / f"audio{entry.suffix.lower()}"
                    sha, size = copy_verified(entry, target, move=move)
                    rel = relpath_posix(root, target)
                    _upsert_asset_entry(
                        assets,
                        role="audio",
                        relpath=rel,
                        sha256=sha,
                        size_bytes=size,
                        media_type=audio_mime,
                        verified_at=now,
                    )
                    existing_audio_shas[sha] = rel
                if target not in audio_targets:
                    audio_targets.append(target)

    # 3. Probe primary media & extract audio if present
    if video_targets:
        primary_video = max(
            video_targets,
            key=lambda p: (
                p.stat().st_size if p.is_file() else -1,
                1 if p.name.lower() == "video.mp4" else 0,
            ),
        )
        probe = probe_media(primary_video)
        manifest["media_probe"] = probe
        if not probe.get("ok") and probe.get("error") != "ffprobe_missing":
            manifest["source_status"] = "corrupt_media"
        elif probe.get("ok") and probe.get("has_video") and not probe.get("has_audio"):
            manifest["source_status"] = "video_only_no_audio"
        else:
            manifest["source_status"] = source_status_override or "complete"

        if extract_audio and probe.get("ok") and probe.get("has_audio"):
            audio_file = extract_audio_from_video(primary_video, bundle_dir / "audio")
            if audio_file and audio_file.is_file():
                _upsert_asset_entry(
                    assets,
                    role="audio",
                    relpath=relpath_posix(root, audio_file),
                    sha256=checksum(audio_file),
                    size_bytes=audio_file.stat().st_size,
                    media_type="audio/mp4",
                    verified_at=now,
                )
    elif image_targets or live_video_targets:
        sample_target = image_targets[0] if image_targets else live_video_targets[0]
        probe = probe_media(sample_target)
        audio_probe = probe_media(audio_targets[0]) if audio_targets else {}
        has_album_audio = bool(audio_targets) or any(a.get("role") == "audio" for a in assets)
        if probe.get("ok") or has_album_audio:
            duration_sec = (
                audio_probe.get("duration_sec")
                if audio_probe.get("ok") and audio_probe.get("duration_sec") is not None
                else (probe.get("duration_sec") if probe.get("ok") and not image_targets else None)
            )
            manifest["media_probe"] = {
                "ok": bool(probe.get("ok") or audio_probe.get("ok") or has_album_audio),
                "has_video": False,
                "has_audio": has_album_audio,
                "audio_codec": audio_probe.get("audio_codec") if audio_probe.get("ok") else None,
                "width": probe.get("width") if probe.get("ok") else None,
                "height": probe.get("height") if probe.get("ok") else None,
                "duration_sec": duration_sec,
            }
        manifest["source_status"] = source_status_override or "complete"
    elif source_status_override:
        manifest["source_status"] = source_status_override
    elif not any(a.get("role") in {"video", "image", "live_video"} for a in assets):
        manifest["source_status"] = "media_missing"

    # 4. Generate clean script.txt if any transcript exists
    _rebuild_script_file(root, bundle_dir, manifest, now)

    # 5. Telegram replica record
    if telegram_message_ids:
        replicas = manifest.setdefault("telegram_replicas", [])
        norm_ids = [int(mid) for mid in telegram_message_ids]
        exists = any(
            (
                r.get("telegram_message_ids") == norm_ids
                and r.get("profile_url") == manifest.get("profile_url")
            )
            for r in replicas
        )
        if not exists:
            replicas.append(
                {
                    "profile_url": manifest.get("profile_url"),
                    "telegram_message_ids": norm_ids,
                    "fidelity": telegram_fidelity,
                    "recorded_at": now,
                }
            )

    with connect_db(root) as conn:
        _sync_manifest_to_db(conn, root, manifest)
        conn.commit()
    _write_json_atomic(bundle_dir / "manifest.json", manifest)
    return manifest


def _is_canonical_video_filename(path: Path) -> bool:
    stem = path.stem.lower()
    return path.suffix.lower() in MEDIA_VIDEO_EXTENSIONS and (
        stem == "video" or stem.startswith("video_")
    )


def replace_bundle_video(
    root: Path,
    bundle_dir: Path,
    new_video_path: Path,
    *,
    delete_old_videos: bool = True,
    extract_audio: bool = True,
    allow_duration_change: bool = False,
    video_quality: dict[str, Any] | None = None,
    upgrade_note: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Atomically replace a video bundle's media/video.* + audio/audio.m4a and sync manifest/SQLite.

    Preserves all metadata, transcripts, assessments, scores, metrics, and Telegram replicas.
    Refuses to swap in an invalid video, a silent video when the previous video had audio,
    or a wildly mismatched duration clip.
    """
    manifest = _load_manifest(bundle_dir)
    if not manifest:
        raise FileNotFoundError(f"warehouse_manifest_missing: {bundle_dir}")

    src = Path(new_video_path)
    if not src.is_file() or src.stat().st_size <= 0:
        raise FileNotFoundError(f"upgrade_video_missing_or_empty: {src}")

    new_probe = probe_media(src)
    if new_probe.get("error") != "ffprobe_missing":
        if not new_probe.get("ok") or not new_probe.get("has_video"):
            raise ValueError(f"upgrade_video_invalid: {new_probe.get('error') or 'no_video'}")

    old_probe = manifest.get("media_probe") if isinstance(manifest.get("media_probe"), dict) else {}
    if (
        new_probe.get("error") != "ffprobe_missing"
        and old_probe.get("ok")
        and old_probe.get("has_audio")
        and not new_probe.get("has_audio")
    ):
        raise ValueError("upgrade_lost_audio")

    if not allow_duration_change and new_probe.get("error") != "ffprobe_missing":
        old_dur = old_probe.get("duration_sec")
        new_dur = new_probe.get("duration_sec")
        if (
            isinstance(old_dur, (int, float))
            and isinstance(new_dur, (int, float))
            and old_dur > 2.0
            and new_dur > 0
            and abs(float(new_dur) - float(old_dur)) > max(5.0, float(old_dur) * 0.25)
        ):
            raise ValueError(f"upgrade_duration_mismatch:{old_dur}->{new_dur}")

    now = utc_now_iso()
    media_dir = bundle_dir / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    ext = src.suffix.lower() if src.suffix.lower() in MEDIA_VIDEO_EXTENSIONS else ".mp4"
    canonical_target = media_dir / f"video{ext}"
    _, media_type = _role_for_media(canonical_target)

    # Atomic copy + checksum verify before replacing canonical video path
    if src.resolve() == canonical_target.resolve():
        new_sha = checksum(canonical_target)
        new_size = canonical_target.stat().st_size
    else:
        expected_sha = checksum(src)
        fd, tmp_name = tempfile.mkstemp(prefix=".upgrade-", suffix=ext, dir=media_dir)
        os.close(fd)
        tmp_path = Path(tmp_name)
        try:
            new_sha, new_size = copy_verified(
                src,
                tmp_path,
                move=False,
                expected_sha256=expected_sha,
            )
            os.replace(tmp_path, canonical_target)
        finally:
            tmp_path.unlink(missing_ok=True)

    # Only after the new canonical file is verified in place, remove old/redundant video files.
    assets = manifest.setdefault("assets", [])
    old_video_paths: set[Path] = set()
    for asset in assets:
        if asset.get("role") == "video" and asset.get("relpath"):
            try:
                old_video_paths.add(resolve_relpath(root, asset["relpath"]))
            except ValueError:
                continue
    for cand in media_dir.iterdir():
        if cand.is_file() and _is_canonical_video_filename(cand):
            old_video_paths.add(cand)

    if delete_old_videos:
        canonical_resolved = canonical_target.resolve()
        for old_path in old_video_paths:
            try:
                if old_path.is_file() and old_path.resolve() != canonical_resolved:
                    old_path.unlink(missing_ok=True)
            except OSError:
                continue

    canonical_rel = relpath_posix(root, canonical_target)
    assets[:] = [a for a in assets if a.get("role") != "video"]
    assets.insert(
        0,
        {
            "role": "video",
            "relpath": canonical_rel,
            "sha256": new_sha,
            "size_bytes": new_size,
            "media_type": media_type,
            "verified_at": now,
        },
    )

    if new_probe.get("error") != "ffprobe_missing":
        manifest["media_probe"] = new_probe
        manifest["source_status"] = (
            "complete" if new_probe.get("has_audio") else "video_only_no_audio"
        )
    if video_quality is not None:
        manifest["video_quality"] = video_quality
    if upgrade_note is not None:
        manifest["media_upgrade"] = upgrade_note

    # Commit the verified video swap to manifest + SQLite first so checksums never drift
    # even if a subsequent long audio extraction fails or is interrupted.
    manifest["updated_at"] = now
    _write_json_atomic(bundle_dir / "manifest.json", manifest)
    with connect_db(root) as conn:
        _sync_manifest_to_db(conn, root, manifest)
        conn.commit()

    if extract_audio and new_probe.get("ok") and new_probe.get("has_audio"):
        audio_dir = bundle_dir / "audio"
        audio_file = extract_audio_from_video(canonical_target, audio_dir, force=True)
        if audio_file and audio_file.is_file():
            audio_resolved = audio_file.resolve()
            for old_a in assets:
                if old_a.get("role") == "audio" and old_a.get("relpath"):
                    try:
                        old_ap = resolve_relpath(root, old_a["relpath"])
                        if old_ap.is_file() and old_ap.resolve() != audio_resolved:
                            old_ap.unlink(missing_ok=True)
                    except (ValueError, OSError):
                        continue
            assets[:] = [a for a in assets if a.get("role") != "audio"]
            _upsert_asset_entry(
                assets,
                role="audio",
                relpath=relpath_posix(root, audio_file),
                sha256=checksum(audio_file),
                size_bytes=audio_file.stat().st_size,
                media_type="audio/mp4",
                verified_at=now,
            )
            manifest["updated_at"] = utc_now_iso()
            _write_json_atomic(bundle_dir / "manifest.json", manifest)
            with connect_db(root) as conn:
                _sync_manifest_to_db(conn, root, manifest)
                conn.commit()
    return manifest


def refresh_bundle_audio(
    root: Path,
    bundle_dir: Path,
    *,
    force: bool = True,
) -> dict[str, Any]:
    """Re-extract audio/audio.m4a from the bundle's primary video and sync manifest + SQLite."""
    manifest = _load_manifest(bundle_dir)
    if not manifest:
        raise FileNotFoundError(f"warehouse_manifest_missing: {bundle_dir}")

    assets = manifest.setdefault("assets", [])
    video_candidates = [
        resolve_relpath(root, a["relpath"])
        for a in assets
        if a.get("role") == "video" and a.get("relpath")
    ]
    video_candidates = [p for p in video_candidates if p.is_file() and p.stat().st_size > 0]
    if not video_candidates:
        return manifest

    primary = max(
        video_candidates,
        key=lambda p: (p.stat().st_size, 1 if p.name.lower() == "video.mp4" else 0),
    )
    probe = probe_media(primary)
    if not probe.get("ok") or not probe.get("has_audio"):
        return manifest

    audio_file = extract_audio_from_video(primary, bundle_dir / "audio", force=force)
    if not audio_file or not audio_file.is_file():
        return manifest

    now = utc_now_iso()
    assets[:] = [a for a in assets if a.get("role") != "audio"]
    _upsert_asset_entry(
        assets,
        role="audio",
        relpath=relpath_posix(root, audio_file),
        sha256=checksum(audio_file),
        size_bytes=audio_file.stat().st_size,
        media_type="audio/mp4",
        verified_at=now,
    )
    manifest["media_probe"] = probe
    manifest["updated_at"] = now
    _write_json_atomic(bundle_dir / "manifest.json", manifest)
    with connect_db(root) as conn:
        _sync_manifest_to_db(conn, root, manifest)
        conn.commit()
    return manifest


def retain_delivery_to_warehouse(
    delivery_result: dict[str, Any],
    data_dir: str | Path | None = None,
    warehouse_dir: str | Path | None = None,
    *,
    extract_audio: bool = True,
) -> list[dict[str, Any]]:
    data = runner_data_dir(data_dir)
    root = warehouse_root(warehouse_dir=warehouse_dir, data_dir=data)
    retained: list[dict[str, Any]] = []
    for post in delivery_result.get("sent", []):
        raw_paths = [str(p) for p in post.get("media_paths", []) if str(p).strip()]
        if not raw_paths:
            continue
        resolved_files: list[Path] = []
        staging_dir: Path | None = None
        for raw in raw_paths:
            source = Path(raw)
            if not source.is_absolute():
                source = data / source
            source = source.resolve()
            if not source.is_relative_to(data.resolve()) or source.is_relative_to(root):
                raise ValueError("warehouse_source_outside_staging")
            if not source.is_file():
                raise FileNotFoundError(f"warehouse_source_missing: {source}")
            resolved_files.append(source)
            if staging_dir is None:
                staging_dir = source.parent

        manifest = ingest_post(
            warehouse_dir=root,
            data_dir=data,
            history_id=post.get("video_id"),
            platform=post.get("platform"),
            media_files=resolved_files,
            staging_dir=staging_dir,
            profile_url=post.get("profile_url"),
            post_url=post.get("post_url"),
            telegram_message_ids=post.get("telegram_message_ids", []),
            telegram_fidelity="unverified",
            extract_audio=extract_audio,
            move=False,
        )
        retained.append(manifest)
    return retained


def _ingest_assessment_file(
    root: Path,
    assessment_file: Path,
    version_tag: str,
    *,
    move: bool = False,
) -> str | None:
    try:
        data = json.loads(assessment_file.read_text(encoding="utf-8"))
    except Exception:
        return None
    plat, pid, video_key = parse_video_key(
        platform=data.get("platform"),
        post_id=data.get("post_id"),
    )
    bundle_dir = root / "videos" / plat / pid
    bundle_dir.mkdir(parents=True, exist_ok=True)
    now = utc_now_iso()

    manifest = _load_manifest(bundle_dir)
    if not manifest:
        manifest = {
            "schema_version": 2,
            "video_key": video_key,
            "platform": plat,
            "post_id": pid,
            "bundle_relpath": relpath_posix(root, bundle_dir),
            "account_handle": (data.get("account_ref") or "").split(":", 1)[-1] or None,
            "post_url": data.get("url"),
            "title": data.get("title"),
            "ingested_at": now,
            "updated_at": now,
            "source_status": "missing_source_media",
            "assets": [],
            "transcripts": [],
            "assessments": [],
            "telegram_replicas": [],
        }
    manifest["updated_at"] = now
    if data.get("url") and not manifest.get("post_url"):
        manifest["post_url"] = data["url"]
    if data.get("title") and not manifest.get("title"):
        manifest["title"] = data["title"]

    # Preserve media_probe from assessment if we don't have a live probe yet
    if not manifest.get("media_probe") and isinstance(data.get("media_probe"), dict):
        streams = data["media_probe"].get("streams") or []
        v_s = [s for s in streams if s.get("codec_type") == "video"]
        a_s = [s for s in streams if s.get("codec_type") == "audio"]
        raw_dur = (data["media_probe"].get("format") or {}).get("duration")
        manifest["media_probe"] = {
            "ok": bool(streams),
            "has_video": bool(v_s),
            "has_audio": bool(a_s),
            "video_codec": v_s[0].get("codec_name") if v_s else None,
            "audio_codec": a_s[0].get("codec_name") if a_s else None,
            "width": v_s[0].get("width") if v_s else None,
            "height": v_s[0].get("height") if a_s else None,
            "duration_sec": round(float(raw_dur), 2) if raw_dur else None,
        }

    assets = manifest.setdefault("assets", [])
    asmt_dir = bundle_dir / "assessments"
    dest_json = asmt_dir / f"{version_tag}.json"
    sha, size = copy_verified(assessment_file, dest_json, move=move)
    asmt_rel = relpath_posix(root, dest_json)
    _upsert_asset_entry(
        assets,
        role="assessment",
        relpath=asmt_rel,
        sha256=sha,
        size_bytes=size,
        media_type="application/json",
        verified_at=now,
    )

    # Copy any frame derivatives referenced by frame_review
    for frame in data.get("frame_review") or []:
        rel_frame = frame.get("path")
        if not rel_frame:
            continue
        frame_src = assessment_file.parent / rel_frame
        if frame_src.is_file():
            frame_dest = asmt_dir / "frames" / frame_src.name
            f_sha, f_size = copy_verified(frame_src, frame_dest, move=move)
            _upsert_asset_entry(
                assets,
                role="frame",
                relpath=relpath_posix(root, frame_dest),
                sha256=f_sha,
                size_bytes=f_size,
                media_type="image/jpeg",
                verified_at=now,
            )

    cls = data.get("classification") or {}
    quality = data.get("quality_v2") or data.get("quality") or {}
    method = data.get("assessment_method") or {}
    entry = {
        "version": version_tag,
        "status": cls.get("status") or "provisional",
        "labels": cls.get("labels"),
        "provisional_labels": cls.get("provisional_labels"),
        "video_language": data.get("video_language") or data.get("transcript_language"),
        "quality_grade": quality.get("grade"),
        "quality_score": quality.get("score"),
        "method_version": method.get("method_version") or data.get("assessment_version"),
        "relpath": asmt_rel,
        "reviewed_at": method.get("reviewed_at") or now,
    }
    assessments = manifest.setdefault("assessments", [])
    replaced = False
    for idx, existing in enumerate(assessments):
        if existing.get("version") == version_tag:
            assessments[idx] = entry
            replaced = True
            break
    if not replaced:
        assessments.append(entry)

    # If the bundle still has no local video asset, mark source_status explicitly
    if not any(a.get("role") in {"video", "image"} for a in assets):
        manifest["source_status"] = "missing_source_media"

    with connect_db(root) as conn:
        _sync_manifest_to_db(conn, root, manifest)
        conn.commit()
    _write_json_atomic(bundle_dir / "manifest.json", manifest)
    return video_key


def _cleanup_empty_dirs(root: Path, stop_at: Path) -> None:
    if not root.exists():
        return
    for directory in sorted((p for p in root.rglob("*") if p.is_dir()), reverse=True):
        try:
            directory.rmdir()
        except OSError:
            pass
    if root != stop_at:
        try:
            root.rmdir()
        except OSError:
            pass


def migrate_legacy_data(
    data_dir: str | Path | None = None,
    warehouse_dir: str | Path | None = None,
    *,
    move: bool = False,
    extract_audio: bool = True,
) -> dict[str, Any]:
    data = runner_data_dir(data_dir)
    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data)
    stats = {
        "archive_records_migrated": 0,
        "archive_stale_paths_repaired": 0,
        "staging_posts_migrated": 0,
        "assessments_migrated": 0,
        "errors": [],
    }

    # 1. Migrate legacy _archive/records/*.json
    arch_dir = data / "_archive"
    rec_dir = arch_dir / "records"
    if rec_dir.is_dir():
        for rec_file in sorted(rec_dir.glob("*.json")):
            try:
                rec = json.loads(rec_file.read_text(encoding="utf-8"))
                hid = rec.get("history_id") or ""
                plat, pid, _ = parse_video_key(history_id=hid)
                sha = str(rec.get("sha256") or "")
                recorded_path = Path(rec.get("path") or "")
                blob_path: Path | None = None
                if recorded_path.is_file():
                    blob_path = recorded_path
                elif sha:
                    matches = list(arch_dir.glob(f"{sha[:2]}/{sha}.*"))
                    if matches:
                        blob_path = matches[0]
                        stats["archive_stale_paths_repaired"] += 1
                if not blob_path or not blob_path.is_file():
                    stats["errors"].append(f"archive_blob_missing:{rec_file.name}")
                    continue

                staging_dir: Path | None = None
                plat_dir = data / plat
                if plat_dir.is_dir():
                    matches = [p for p in plat_dir.glob(f"*/{pid}") if p.is_dir()]
                    if matches:
                        staging_dir = matches[0]

                ingest_post(
                    warehouse_dir=root,
                    data_dir=data,
                    history_id=hid,
                    media_files=[blob_path],
                    staging_dir=staging_dir,
                    profile_url=rec.get("profile_url"),
                    telegram_message_ids=rec.get("telegram_message_ids") or [],
                    telegram_fidelity=rec.get("telegram_fidelity") or "unverified",
                    expected_sha256_by_path={blob_path: sha} if sha else None,
                    extract_audio=extract_audio,
                    move=move,
                )
                if move:
                    rec_file.unlink(missing_ok=True)
                    if staging_dir and staging_dir.is_dir():
                        _cleanup_empty_dirs(staging_dir, data)
                stats["archive_records_migrated"] += 1
            except Exception as exc:
                stats["errors"].append(f"archive_error:{rec_file.name}:{exc}")
        if move:
            _cleanup_empty_dirs(arch_dir, data)

    # 2. Migrate staging posts with media or subtitles
    for plat in SUPPORTED_PLATFORMS:
        plat_dir = data / plat
        if not plat_dir.is_dir():
            continue
        for account_dir in sorted(plat_dir.iterdir()):
            if not account_dir.is_dir():
                continue
            for post_dir in sorted(account_dir.iterdir()):
                if not post_dir.is_dir():
                    continue
                files = [p for p in post_dir.iterdir() if p.is_file()]
                media = [p for p in files if p.suffix.lower() in MEDIA_EXTENSIONS]
                subs = [p for p in files if p.suffix.lower() in SUBTITLE_EXTENSIONS]
                if not media and not subs:
                    continue
                try:
                    ingest_post(
                        warehouse_dir=root,
                        data_dir=data,
                        platform=plat,
                        post_id=post_dir.name,
                        media_files=media,
                        staging_dir=post_dir,
                        account_handle=account_dir.name,
                        extract_audio=extract_audio,
                        move=move,
                    )
                    if move:
                        _cleanup_empty_dirs(post_dir, data)
                    stats["staging_posts_migrated"] += 1
                except Exception as exc:
                    stats["errors"].append(f"staging_error:{plat}/{post_dir.name}:{exc}")
        if move:
            _cleanup_empty_dirs(plat_dir, data)

    # 3. Migrate _catalog/video-assessments/
    va_dir = data / "_catalog" / "video-assessments"
    if va_dir.is_dir():
        for batch_dir in sorted(va_dir.iterdir()):
            if not batch_dir.is_dir():
                continue
            for jf in sorted(batch_dir.glob("video-assessment-*.json")):
                try:
                    vk = _ingest_assessment_file(root, jf, batch_dir.name, move=move)
                    if vk:
                        stats["assessments_migrated"] += 1
                except Exception as exc:
                    stats["errors"].append(f"assessment_error:{jf.name}:{exc}")
        if move:
            # Keep README/SUMMARY/manifest if present or clean empty subdirs
            for batch_dir in sorted(va_dir.iterdir()):
                if batch_dir.is_dir():
                    _cleanup_empty_dirs(batch_dir / "frames", batch_dir)

    return stats


def _format_srt_timestamp(seconds: float) -> str:
    ms_total = max(0, int(round(seconds * 1000)))
    hours, rem = divmod(ms_total, 3_600_000)
    minutes, rem = divmod(rem, 60_000)
    secs, ms = divmod(rem, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{ms:03d}"


def segments_to_srt(segments: list[dict[str, Any]]) -> str:
    blocks: list[str] = []
    for idx, seg in enumerate(segments, start=1):
        text = str(seg.get("text") or "").strip()
        if not text:
            continue
        start = _format_srt_timestamp(float(seg.get("start") or 0.0))
        end = _format_srt_timestamp(float(seg.get("end") or 0.0))
        blocks.append(f"{idx}\n{start} --> {end}\n{text}")
    return "\n\n".join(blocks) + ("\n" if blocks else "")


def _default_mlx_transcribe(audio_path: Path, model: str) -> dict[str, Any]:
    import mlx_whisper  # type: ignore[import-not-found]

    return mlx_whisper.transcribe(
        str(audio_path),
        path_or_hf_repo=model,
        condition_on_previous_text=False,
    )


def extract_missing_audio(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    *,
    limit: int | None = None,
) -> dict[str, Any]:
    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_dir)
    with connect_db(root) as conn:
        rows = conn.execute("""
            SELECT video_key, bundle_relpath FROM videos
            WHERE has_video = 1 AND has_audio_stream = 1 AND has_extracted_audio = 0
            ORDER BY video_key
            """).fetchall()
    if limit is not None:
        rows = rows[:limit]
    extracted = 0
    failed: list[str] = []
    for row in rows:
        bundle_dir = resolve_relpath(root, row["bundle_relpath"])
        manifest = _load_manifest(bundle_dir)
        videos = [a for a in manifest.get("assets", []) if a.get("role") == "video"]
        if not videos:
            continue
        video_file = resolve_relpath(root, videos[0]["relpath"])
        audio_file = extract_audio_from_video(video_file, bundle_dir / "audio")
        if not audio_file:
            failed.append(row["video_key"])
            continue
        now = utc_now_iso()
        _upsert_asset_entry(
            manifest.setdefault("assets", []),
            role="audio",
            relpath=relpath_posix(root, audio_file),
            sha256=checksum(audio_file),
            size_bytes=audio_file.stat().st_size,
            media_type="audio/mp4",
            verified_at=now,
        )
        manifest["updated_at"] = now
        with connect_db(root) as conn:
            _sync_manifest_to_db(conn, root, manifest)
            conn.commit()
        _write_json_atomic(bundle_dir / "manifest.json", manifest)
        extracted += 1
    return {"extracted": extracted, "failed": failed}


def transcribe_pending(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    *,
    model: str | None = None,
    limit: int | None = None,
    video_keys: list[str] | None = None,
    transcribe_fn: Callable[[Path, str], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_dir)
    chosen_model = model or os.environ.get("WHISPER_MODEL") or DEFAULT_WHISPER_MODEL
    runner_fn = transcribe_fn or _default_mlx_transcribe

    with connect_db(root) as conn:
        if video_keys:
            placeholders = ",".join("?" for _ in video_keys)
            rows = conn.execute(
                f"""
                SELECT video_key, bundle_relpath FROM videos
                WHERE video_key IN ({placeholders})
                ORDER BY video_key
                """,
                tuple(video_keys),
            ).fetchall()
        else:
            rows = conn.execute("""
                SELECT video_key, bundle_relpath FROM videos
                WHERE audio_gate_status = 'pending_audio_transcript'
                ORDER BY duration_sec ASC NULLS LAST, video_key ASC
                """).fetchall()

    if limit is not None:
        rows = rows[:limit]

    results = {"model": chosen_model, "transcribed": 0, "skipped": 0, "failed": []}
    for row in rows:
        vk = row["video_key"]
        bundle_dir = resolve_relpath(root, row["bundle_relpath"])
        manifest = _load_manifest(bundle_dir)
        assets = manifest.setdefault("assets", [])

        audio_assets = [a for a in assets if a.get("role") == "audio"]
        audio_path: Path | None = None
        if audio_assets:
            cand = resolve_relpath(root, audio_assets[0]["relpath"])
            if cand.is_file():
                audio_path = cand
        if audio_path is None:
            video_assets = [a for a in assets if a.get("role") == "video"]
            if video_assets:
                vpath = resolve_relpath(root, video_assets[0]["relpath"])
                audio_path = extract_audio_from_video(vpath, bundle_dir / "audio") or vpath

        if not audio_path or not audio_path.is_file():
            results["skipped"] += 1
            continue

        try:
            output = runner_fn(audio_path, chosen_model)
            now = utc_now_iso()
            tr_dir = bundle_dir / "transcripts"
            tr_dir.mkdir(parents=True, exist_ok=True)
            segments = output.get("segments") or []
            full_text = str(output.get("text") or "").strip()
            detected_lang = output.get("language") or None

            srt_text = (
                segments_to_srt(segments) if segments else (full_text + "\n" if full_text else "")
            )
            srt_path = tr_dir / "asr_mlx_whisper.srt"
            srt_sha, srt_size = _write_text_atomic(srt_path, srt_text)
            srt_rel = relpath_posix(root, srt_path)

            json_path = tr_dir / "asr_mlx_whisper.json"
            _write_json_atomic(
                json_path,
                {
                    "model": chosen_model,
                    "language": detected_lang,
                    "text": full_text,
                    "segments": [
                        {
                            "start": s.get("start"),
                            "end": s.get("end"),
                            "text": s.get("text"),
                            **(
                                {"no_speech_prob": s["no_speech_prob"]}
                                if "no_speech_prob" in s
                                else {}
                            ),
                            **({"avg_logprob": s["avg_logprob"]} if "avg_logprob" in s else {}),
                            **(
                                {"compression_ratio": s["compression_ratio"]}
                                if "compression_ratio" in s
                                else {}
                            ),
                        }
                        for s in segments
                    ],
                    "created_at": now,
                },
            )
            json_sha = checksum(json_path)
            json_rel = relpath_posix(root, json_path)

            _upsert_asset_entry(
                assets,
                role="subtitle",
                relpath=srt_rel,
                sha256=srt_sha,
                size_bytes=srt_size,
                media_type="application/x-subrip",
                verified_at=now,
            )
            _upsert_asset_entry(
                assets,
                role="transcript",
                relpath=json_rel,
                sha256=json_sha,
                size_bytes=json_path.stat().st_size,
                media_type="application/json",
                verified_at=now,
            )

            transcripts = manifest.setdefault("transcripts", [])
            transcripts = [t for t in transcripts if t.get("relpath") != srt_rel]
            clean_script = subtitle_to_script_text(srt_text) or full_text
            transcripts.append(
                {
                    "source": "local_asr",
                    "language": detected_lang,
                    "coverage": "full" if clean_script else "empty",
                    "relpath": srt_rel,
                    "script_relpath": None,
                    "char_count": len(clean_script),
                    "model_version": chosen_model,
                    "created_at": now,
                }
            )
            manifest["transcripts"] = transcripts
            _rebuild_script_file(root, bundle_dir, manifest, now)
            manifest["updated_at"] = now

            with connect_db(root) as conn:
                _sync_manifest_to_db(conn, root, manifest)
                conn.commit()
            _write_json_atomic(bundle_dir / "manifest.json", manifest)
            results["transcribed"] += 1
        except Exception as exc:
            results["failed"].append({"video_key": vk, "error": str(exc)[:200]})

    return results


def verify_warehouse(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
) -> dict[str, Any]:
    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_dir)
    errors: list[dict[str, Any]] = []
    checked_assets = 0
    checked_manifests = 0

    with connect_db(root) as conn:
        videos = conn.execute(
            "SELECT video_key, bundle_relpath FROM videos ORDER BY video_key"
        ).fetchall()
        for row in videos:
            bundle_dir = resolve_relpath(root, row["bundle_relpath"])
            mf = bundle_dir / "manifest.json"
            if not mf.is_file():
                errors.append(
                    {
                        "video_key": row["video_key"],
                        "status": "manifest_missing",
                        "relpath": row["bundle_relpath"],
                    }
                )
            else:
                try:
                    json.loads(mf.read_text(encoding="utf-8"))
                    checked_manifests += 1
                except Exception:
                    errors.append(
                        {
                            "video_key": row["video_key"],
                            "status": "manifest_corrupt",
                            "relpath": row["bundle_relpath"],
                        }
                    )

        assets = conn.execute(
            "SELECT video_key, role, relpath, sha256, size_bytes "
            "FROM assets ORDER BY video_key, relpath"
        ).fetchall()
        for row in assets:
            checked_assets += 1
            try:
                path = resolve_relpath(root, row["relpath"])
            except ValueError:
                errors.append(
                    {
                        "video_key": row["video_key"],
                        "relpath": row["relpath"],
                        "status": "invalid_path",
                    }
                )
                continue
            if not path.is_file():
                errors.append(
                    {"video_key": row["video_key"], "relpath": row["relpath"], "status": "missing"}
                )
            elif path.stat().st_size != int(row["size_bytes"]) or checksum(path) != row["sha256"]:
                errors.append(
                    {"video_key": row["video_key"], "relpath": row["relpath"], "status": "corrupt"}
                )

    return {
        "ok": len(errors) == 0,
        "warehouse_root": str(root),
        "checked_manifests": checked_manifests,
        "checked_assets": checked_assets,
        "errors": errors,
    }


def restore_video(
    video_key: str,
    destination: str | Path,
    *,
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
) -> list[Path]:
    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_dir)
    dest_dir = Path(destination).resolve()
    dest_dir.mkdir(parents=True, exist_ok=True)
    with connect_db(root) as conn:
        rows = conn.execute(
            "SELECT role, relpath, sha256 FROM assets "
            "WHERE video_key = ? AND role IN ('video','image','live_video','audio') "
            "ORDER BY relpath",
            (video_key,),
        ).fetchall()
    has_video_asset = any(row["role"] == "video" for row in rows)
    rows = [row for row in rows if row["role"] != "audio" or not has_video_asset]
    if not rows:
        raise FileNotFoundError(f"warehouse_video_media_not_found: {video_key}")
    restored: list[Path] = []
    for row in rows:
        src = resolve_relpath(root, row["relpath"])
        if checksum(src) != row["sha256"]:
            raise OSError(f"warehouse_checksum_mismatch: {row['relpath']}")
        out_path = dest_dir / src.name
        with out_path.open("xb") as out_f, src.open("rb") as in_f:
            shutil.copyfileobj(in_f, out_f)
        if checksum(out_path) != row["sha256"]:
            raise OSError(f"warehouse_restore_checksum_mismatch: {out_path}")
        restored.append(out_path)
    return restored


def warehouse_status(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
) -> dict[str, Any]:
    root = warehouse_root(warehouse_dir=warehouse_dir, data_dir=data_dir)
    db_path = warehouse_db_path(root)
    if not db_path.is_file():
        root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_dir)
    with connect_db_readonly(root) as conn:
        total = conn.execute("SELECT COUNT(*) FROM videos").fetchone()[0]
        by_platform = dict(
            conn.execute(
                "SELECT platform, COUNT(*) FROM videos GROUP BY platform ORDER BY platform"
            ).fetchall()
        )
        by_audio_gate = dict(
            conn.execute(
                "SELECT audio_gate_status, COUNT(*) FROM videos "
                "GROUP BY audio_gate_status ORDER BY audio_gate_status"
            ).fetchall()
        )
        by_audio_type = dict(
            conn.execute(
                "SELECT audio_type, COUNT(*) FROM videos GROUP BY audio_type ORDER BY audio_type"
            ).fetchall()
        )
        by_music_subtype = dict(
            conn.execute(
                "SELECT music_subtype, COUNT(*) FROM videos "
                "WHERE audio_type = 'music_only' AND music_subtype IS NOT NULL "
                "GROUP BY music_subtype ORDER BY COUNT(*) DESC"
            ).fetchall()
        )
        by_lyrics_status = dict(
            conn.execute(
                "SELECT COALESCE(lyrics_status, 'unprocessed'), COUNT(*) FROM videos "
                "GROUP BY lyrics_status ORDER BY COUNT(*) DESC"
            ).fetchall()
        )
        by_language_pair = dict(
            conn.execute("""
                SELECT
                  CASE
                    WHEN audio_type = 'music_only' THEN 'music_only'
                    WHEN instruction_language IS NOT NULL
                      AND target_language IS NOT NULL
                      AND instruction_language != target_language
                      THEN instruction_language || '->' || target_language
                    WHEN languages_json IS NOT NULL AND languages_json != '[]' THEN languages_json
                    WHEN video_language IS NOT NULL THEN video_language
                    ELSE 'unknown'
                  END AS lang_key,
                  COUNT(*) AS cnt
                FROM videos
                GROUP BY lang_key
                ORDER BY cnt DESC, lang_key ASC
                """).fetchall()
        )
        speech_view_count = conn.execute("SELECT COUNT(*) FROM v_speech_videos").fetchone()[0]
        music_only_view_count = conn.execute("SELECT COUNT(*) FROM v_music_only_videos").fetchone()[
            0
        ]
        by_classification = dict(
            conn.execute(
                "SELECT classification_status, COUNT(*) FROM videos "
                "GROUP BY classification_status ORDER BY classification_status"
            ).fetchall()
        )
        by_content_format = dict(
            conn.execute(
                "SELECT COALESCE(content_format, 'unassigned'), COUNT(*) FROM videos "
                "GROUP BY content_format ORDER BY COUNT(*) DESC, content_format ASC"
            ).fetchall()
        )
        by_assessment_version = dict(
            conn.execute(
                "SELECT version, COUNT(*) FROM video_assessments GROUP BY version ORDER BY version"
            ).fetchall()
        )
        by_grade = dict(
            conn.execute(
                "SELECT quality_grade, COUNT(*) FROM videos "
                "WHERE quality_grade IS NOT NULL "
                "GROUP BY quality_grade ORDER BY quality_grade"
            ).fetchall()
        )
        top_topics = dict(
            conn.execute(
                "SELECT primary_topic, COUNT(*) AS cnt FROM videos "
                "WHERE primary_topic IS NOT NULL "
                "GROUP BY primary_topic ORDER BY cnt DESC, primary_topic ASC LIMIT 15"
            ).fetchall()
        )
        by_source_status = dict(
            conn.execute(
                "SELECT source_status, COUNT(*) FROM videos "
                "GROUP BY source_status ORDER BY source_status"
            ).fetchall()
        )
        counts = conn.execute("""
            SELECT
              COALESCE(SUM(has_video), 0) AS with_video,
              COALESCE(SUM(has_audio_stream), 0) AS with_audio_stream,
              COALESCE(SUM(has_extracted_audio), 0) AS with_extracted_audio,
              COALESCE(SUM(has_transcript), 0) AS with_transcript
            FROM videos
            """).fetchone()
        asset_stats = conn.execute(
            "SELECT COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS bytes FROM assets"
        ).fetchone()
        tg_count = conn.execute(
            "SELECT COUNT(DISTINCT video_key) FROM telegram_replicas"
        ).fetchone()[0]
        with_metrics = conn.execute(
            "SELECT COUNT(*) FROM videos "
            "WHERE views IS NOT NULL OR likes IS NOT NULL "
            "OR saves IS NOT NULL OR comments IS NOT NULL"
        ).fetchone()[0]
        metrics_snapshots_count = conn.execute(
            "SELECT COUNT(*) FROM video_metrics_snapshots"
        ).fetchone()[0]
        flagged = [
            dict(r)
            for r in conn.execute("""
                SELECT video_key, source_status, audio_gate_status, classification_status
                FROM videos
                WHERE source_status != 'complete' OR audio_gate_status = 'pending_audio_transcript'
                ORDER BY video_key
                LIMIT 50
                """).fetchall()
        ]
    return {
        "warehouse_root": str(root),
        "db_path": str(warehouse_db_path(root)),
        "total_posts": total,
        "by_platform": by_platform,
        "by_source_status": by_source_status,
        "by_audio_gate": by_audio_gate,
        "by_audio_type": by_audio_type,
        "by_content_format": by_content_format,
        "by_music_subtype": by_music_subtype,
        "by_lyrics_status": by_lyrics_status,
        "by_assessment_version": by_assessment_version,
        "by_language_pair": by_language_pair,
        "speech_videos_count": speech_view_count,
        "music_only_videos_count": music_only_view_count,
        "by_classification": by_classification,
        "by_grade": by_grade,
        "top_topics": top_topics,
        "with_video": counts["with_video"],
        "with_audio_stream": counts["with_audio_stream"],
        "with_extracted_audio": counts["with_extracted_audio"],
        "with_transcript": counts["with_transcript"],
        "with_metrics": with_metrics,
        "metrics_snapshots_count": metrics_snapshots_count,
        "with_telegram_replica": tg_count,
        "total_assets": asset_stats["count"],
        "total_bytes": asset_stats["bytes"],
        "flagged_sample": flagged,
    }


def backfill_metrics(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
) -> dict[str, Any]:
    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_dir)
    scanned = 0
    updated = 0
    with_metrics = 0
    now = utc_now_iso()
    with connect_db(root) as conn:
        for mf in sorted((root / "videos").glob("*/*/manifest.json")):
            scanned += 1
            bundle_dir = mf.parent
            manifest = _load_manifest(bundle_dir)
            if not manifest:
                continue
            meta_dir = bundle_dir / "metadata"
            changed = False
            if meta_dir.is_dir():
                meta_info = parse_staging_metadata(meta_dir)
                changed = _apply_metadata_metrics(manifest, meta_info, now)
            _sync_manifest_to_db(conn, root, manifest)
            if changed:
                manifest["updated_at"] = now
                _write_json_atomic(mf, manifest)
                updated += 1
            if manifest.get("metrics"):
                with_metrics += 1
    return {
        "scanned_bundles": scanned,
        "updated_manifests": updated,
        "bundles_with_metrics": with_metrics,
    }


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="FeedControl unified local Video Warehouse CLI.")
    parser.add_argument("--warehouse-dir", default=None, help="Override WAREHOUSE_DIR.")
    parser.add_argument("--data-dir", default=None, help="Override runner DATA_DIR.")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("status", help="Show warehouse summary statistics.")

    mig = sub.add_parser("migrate", help="Consolidate legacy _archive, staging, and assessments.")
    mig.add_argument("--move", action="store_true", help="Move files after sha256 verification.")
    mig.add_argument("--no-audio", action="store_true", help="Skip ffmpeg audio extraction.")

    ext = sub.add_parser("extract-audio", help="Extract lossless audio.m4a for videos with audio.")
    ext.add_argument("--limit", type=int, default=None)

    tr = sub.add_parser("transcribe", help="Run local mlx-whisper ASR on pending videos.")
    tr.add_argument(
        "--model", default=None, help=f"HF/MLX model repo (default: {DEFAULT_WHISPER_MODEL})."
    )
    tr.add_argument("--limit", type=int, default=None)
    tr.add_argument("--video-key", action="append", default=None)

    lyr = sub.add_parser(
        "lyrics-sync",
        help=(
            "Filter vocal vs instrumental music videos locally, find songs "
            "(metadata-first + free Shazam), and insert verified synced lyrics."
        ),
    )
    lyr.add_argument(
        "--scope",
        choices=("music", "music_and_suspect", "pending_shazam", "all"),
        default="music",
        help="Candidate selection scope (default: music).",
    )
    lyr.add_argument("--limit", type=int, default=None)
    lyr.add_argument("--video-key", action="append", default=None)
    lyr.add_argument("--force", action="store_true", help="Re-process already synced videos.")
    lyr.add_argument("--dry-run", action="store_true", help="Analyze without modifying bundles/DB.")
    lyr.add_argument(
        "--no-demucs",
        action="store_true",
        help="Skip local Demucs vocal separation (use lightweight transcript heuristics).",
    )
    lyr.add_argument(
        "--no-vocal-asr",
        action="store_true",
        help="Skip clean-vocal mlx-whisper re-transcription and reuse existing ASR segments.",
    )
    lyr.add_argument(
        "--no-shazam",
        action="store_true",
        help=(
            "Run local vocal/instrumental filter + metadata-only lyrics lookup, "
            "deferring Original Sound vocal clips to pending_shazam."
        ),
    )
    lyr.add_argument("--model", default=None, help="Override mlx-whisper model for clean vocals.")
    lyr.add_argument("--delay", type=float, default=0.25, help="Delay between videos (seconds).")
    lyr.add_argument("--quiet", action="store_true", help="Suppress per-video stderr progress.")

    cl = sub.add_parser("classify", help="Extract keyframes and classify/grade videos via LLM.")
    cl.add_argument("--scope", choices=("ready", "media", "all"), default="ready")
    cl.add_argument(
        "--version",
        choices=("auto_v2", "auto_v3"),
        default="auto_v2",
        help=(
            "Assessment engine version (default: auto_v2; auto_v3 runs Video Intelligence Engine)."
        ),
    )
    cl.add_argument(
        "--shadow",
        action="store_true",
        help="For auto_v3: save auto_v3.json without switching active_assessment_version.",
    )
    cl.add_argument(
        "--force", action="store_true", help="Re-classify videos that already have this version."
    )
    cl.add_argument("--limit", type=int, default=None)
    cl.add_argument("--concurrency", type=int, default=4)
    cl.add_argument("--no-frames", action="store_true", help="Skip ffmpeg keyframe extraction.")
    cl.add_argument(
        "--no-ocr", action="store_true", help="For auto_v3: skip local Apple Vision OCR."
    )
    cl.add_argument("--video-key", action="append", default=None)

    eng_p = sub.add_parser(
        "score-engagement",
        help="Compute platform-normalized engagement_score and selection_score (0 LLM tokens).",
    )
    eng_p.add_argument("--content-weight", type=float, default=0.85)
    eng_p.add_argument("--engagement-weight", type=float, default=0.15)
    eng_p.add_argument("--prior-strength", type=float, default=500.0)
    eng_p.add_argument("--video-key", action="append", default=None)

    pub_at_p = sub.add_parser(
        "backfill-published-at",
        help="Fill missing TikTok published_at timestamps from 64-bit snowflake post_id.",
    )
    pub_at_p.add_argument("--dry-run", action="store_true")

    cmp_p = sub.add_parser(
        "compare-versions",
        help="Compare scores, grades, and rubrics between two preserved assessment versions.",
    )
    cmp_p.add_argument("--from-version", default="auto_v2")
    cmp_p.add_argument("--to-version", default="auto_v3")
    cmp_p.add_argument("--top", type=int, default=10)

    act_p = sub.add_parser(
        "set-active-version",
        help="Switch or rollback active assessment version (e.g. auto_v3 -> auto_v2) losslessly.",
    )
    act_p.add_argument("--version", required=True)
    act_p.add_argument("--video-key", action="append", default=None)

    sub.add_parser(
        "backfill-metrics",
        help="Parse existing metadata.txt files into SQLite metrics & snapshots.",
    )

    pub = sub.add_parser(
        "publish-telegram", help="Publish warehouse videos to Telegram Big Topic threads."
    )
    pub.add_argument(
        "--dry-run", action="store_true", help="Preview routing & captions without sending."
    )
    pub.add_argument(
        "--force", action="store_true", help="Re-publish even if warehouse_v2 replica exists."
    )
    pub.add_argument(
        "--only-unsent",
        action="store_true",
        help="Skip videos that already have any Telegram replica.",
    )
    pub.add_argument("--limit", type=int, default=None)
    pub.add_argument("--delay", type=float, default=1.2)
    pub.add_argument("--video-key", action="append", default=None)

    ref = sub.add_parser(
        "fill-missing-metrics",
        help=(
            "Fetch live metadata metrics for published videos missing stats "
            "and edit Telegram captions in-place."
        ),
    )
    ref.add_argument("--all-warehouse", action="store_true", help="Include unpublished videos too.")
    ref.add_argument("--no-edit", action="store_true", help="Skip editing Telegram captions.")
    ref.add_argument("--limit", type=int, default=None)
    ref.add_argument("--delay", type=float, default=0.6)

    ec = sub.add_parser(
        "edit-captions",
        help=(
            "Edit already-published Telegram warehouse captions in-place with latest scores/dates."
        ),
    )
    ec.add_argument(
        "--dry-run", action="store_true", help="Preview updated captions without editing Telegram."
    )
    ec.add_argument("--limit", type=int, default=None)
    ec.add_argument("--delay", type=float, default=0.8)
    ec.add_argument("--video-key", action="append", default=None)

    enr = sub.add_parser(
        "enrich",
        help="Run end-to-end enrichment (audio, ASR, auto_v3 LLM classify, engagement score).",
    )
    enr.add_argument("--version", choices=("auto_v2", "auto_v3"), default="auto_v3")
    enr.add_argument("--scope", choices=("ready", "media", "all"), default="all")
    enr.add_argument("--concurrency", type=int, default=4)
    enr.add_argument("--transcribe-limit", type=int, default=None)
    enr.add_argument("--classify-limit", type=int, default=None)
    enr.add_argument("--no-transcribe", action="store_true")
    enr.add_argument("--no-classify", action="store_true")
    enr.add_argument("--no-frames", action="store_true")
    enr.add_argument("--no-ocr", action="store_true")
    enr.add_argument("--video-key", action="append", default=None)

    sub.add_parser("verify", help="Verify sha256 checksums for all warehouse assets.")

    rec = sub.add_parser(
        "reconcile-replicas",
        help="Reconcile warehouse telegram_replicas against local delivery manifests.",
    )
    rec.add_argument("--dry-run", action="store_true", help="Report changes without modifying DB.")

    bkp = sub.add_parser(
        "backup",
        help="Create WAL-safe online SQLite backups of warehouse.sqlite3 and rub_reco.sqlite3.",
    )
    bkp.add_argument("--backup-dir", default=None)
    bkp.add_argument("--keep-last", type=int, default=7)

    res = sub.add_parser("restore", help="Restore verified media for a video_key.")
    res.add_argument("video_key")
    res.add_argument("destination")
    return parser


def enrich_warehouse_videos(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    *,
    video_keys: list[str] | None = None,
    version: str = "auto_v3",
    scope: str = "all",
    concurrency: int = 4,
    transcribe_limit: int | None = None,
    classify_limit: int | None = None,
    extract_frames: bool = True,
    enable_ocr: bool = True,
    run_extract_audio: bool = True,
    run_backfill_metrics: bool = True,
    run_published_at: bool = True,
    run_transcribe: bool = True,
    run_classify: bool = True,
    run_engagement: bool = True,
    transcribe_fn: Callable[[Path, str], dict[str, Any]] | None = None,
    classify_fn: Callable[..., dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Run full local + LLM enrichment for newly ingested or unenriched warehouse videos.

    Pipeline stages:
    1. Extract missing lossless audio.m4a
    2. Backfill local metadata.txt metrics & TikTok snowflake published_at
    3. Local mlx-whisper ASR for videos with audio_gate_status = 'pending_audio_transcript'
    4. Multimodal LLM classification & grading (auto_v3 by default, skipping already-done items)
    5. Platform-normalized Bayesian engagement & 85/15 selection_score computation
    """
    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_dir)
    summary: dict[str, Any] = {
        "version": version,
        "scope": scope,
        "video_keys": list(video_keys) if video_keys else None,
        "extract_audio": None,
        "backfill_metrics": None,
        "backfill_published_at": None,
        "transcribe": None,
        "classify": None,
        "score_engagement": None,
    }

    if run_extract_audio and not video_keys:
        summary["extract_audio"] = extract_missing_audio(warehouse_dir=root)

    if run_backfill_metrics and not video_keys:
        summary["backfill_metrics"] = backfill_metrics(warehouse_dir=root)

    if run_published_at:
        from feedcrawler.intelligence.engagement import backfill_tiktok_published_at

        summary["backfill_published_at"] = backfill_tiktok_published_at(warehouse_dir=root)

    if run_transcribe:
        pending_keys: list[str] | None = None
        if video_keys:
            with connect_db(root) as conn:
                placeholders = ",".join("?" for _ in video_keys)
                rows = conn.execute(
                    f"""
                    SELECT video_key FROM videos
                    WHERE video_key IN ({placeholders})
                      AND audio_gate_status = 'pending_audio_transcript'
                    ORDER BY video_key
                    """,
                    tuple(video_keys),
                ).fetchall()
            pending_keys = [str(r["video_key"]) for r in rows]
        if video_keys is None or pending_keys:
            summary["transcribe"] = transcribe_pending(
                warehouse_dir=root,
                limit=transcribe_limit,
                video_keys=pending_keys,
                transcribe_fn=transcribe_fn,
            )
        else:
            summary["transcribe"] = {"transcribed": 0, "skipped": 0, "failed": []}

    if run_classify:
        has_llm_key = bool(os.environ.get("LLM_API_KEY", "").strip())
        if classify_fn is None and not has_llm_key:
            summary["classify"] = {
                "version": version,
                "selected": 0,
                "classified": 0,
                "skipped_reason": "missing_llm_api_key",
            }
        else:
            from feedcrawler.video_classifier import classify_warehouse_videos

            summary["classify"] = classify_warehouse_videos(
                warehouse_dir=root,
                scope=scope,
                version=version,
                activate=True,
                force=False,
                limit=classify_limit,
                video_keys=video_keys,
                concurrency=concurrency,
                extract_frames=extract_frames,
                enable_ocr=enable_ocr,
                classify_fn=classify_fn,
            )

    if run_engagement:
        from feedcrawler.intelligence.engagement import score_warehouse_engagement

        summary["score_engagement"] = score_warehouse_engagement(
            warehouse_dir=root,
            video_keys=video_keys,
        )

    return summary


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    if args.command == "status":
        out = warehouse_status(warehouse_dir=args.warehouse_dir, data_dir=args.data_dir)
    elif args.command == "migrate":
        out = migrate_legacy_data(
            data_dir=args.data_dir,
            warehouse_dir=args.warehouse_dir,
            move=args.move,
            extract_audio=not args.no_audio,
        )
    elif args.command == "extract-audio":
        out = extract_missing_audio(
            warehouse_dir=args.warehouse_dir,
            data_dir=args.data_dir,
            limit=args.limit,
        )
    elif args.command == "transcribe":
        out = transcribe_pending(
            warehouse_dir=args.warehouse_dir,
            data_dir=args.data_dir,
            model=args.model,
            limit=args.limit,
            video_keys=args.video_key,
        )
    elif args.command == "lyrics-sync":
        from feedcrawler.music_lyrics import sync_warehouse_lyrics

        out = sync_warehouse_lyrics(
            warehouse_dir=args.warehouse_dir,
            data_dir=args.data_dir,
            scope=args.scope,
            video_keys=args.video_key,
            limit=args.limit,
            force=args.force,
            dry_run=args.dry_run,
            use_demucs=not args.no_demucs,
            use_vocal_asr=not args.no_vocal_asr,
            allow_shazam=not args.no_shazam,
            whisper_model=args.model,
            delay_sec=args.delay,
            verbose=not args.quiet,
        )
    elif args.command == "classify":
        from feedcrawler.video_classifier import classify_warehouse_videos

        out = classify_warehouse_videos(
            warehouse_dir=args.warehouse_dir,
            data_dir=args.data_dir,
            scope=args.scope,
            version=args.version,
            activate=not args.shadow,
            force=args.force,
            limit=args.limit,
            video_keys=args.video_key,
            concurrency=args.concurrency,
            extract_frames=not args.no_frames,
            enable_ocr=not args.no_ocr,
        )
    elif args.command == "score-engagement":
        from feedcrawler.intelligence.engagement import score_warehouse_engagement

        out = score_warehouse_engagement(
            warehouse_dir=args.warehouse_dir,
            data_dir=args.data_dir,
            video_keys=args.video_key,
            content_weight=args.content_weight,
            engagement_weight=args.engagement_weight,
            prior_strength_m=args.prior_strength,
        )
    elif args.command == "backfill-published-at":
        from feedcrawler.intelligence.engagement import backfill_tiktok_published_at

        out = backfill_tiktok_published_at(
            warehouse_dir=args.warehouse_dir,
            data_dir=args.data_dir,
            dry_run=args.dry_run,
        )
    elif args.command == "compare-versions":
        from feedcrawler.intelligence.content_assessor import compare_assessment_versions

        out = compare_assessment_versions(
            warehouse_dir=args.warehouse_dir,
            data_dir=args.data_dir,
            from_version=args.from_version,
            to_version=args.to_version,
            top_n=args.top,
        )
    elif args.command == "set-active-version":
        from feedcrawler.intelligence.content_assessor import set_active_assessment_version

        out = set_active_assessment_version(
            warehouse_dir=args.warehouse_dir,
            data_dir=args.data_dir,
            version=args.version,
            video_keys=args.video_key,
        )
    elif args.command == "backfill-metrics":
        out = backfill_metrics(warehouse_dir=args.warehouse_dir, data_dir=args.data_dir)
    elif args.command == "publish-telegram":
        from feedcrawler.warehouse_publisher import publish_warehouse_to_telegram

        out = publish_warehouse_to_telegram(
            warehouse_dir=args.warehouse_dir,
            data_dir=args.data_dir,
            dry_run=args.dry_run,
            force=args.force,
            only_unsent=args.only_unsent,
            limit=args.limit,
            video_keys=args.video_key,
            delay_seconds=args.delay,
        )
    elif args.command == "fill-missing-metrics":
        from feedcrawler.warehouse_publisher import fetch_missing_metrics_and_edit_captions

        out = fetch_missing_metrics_and_edit_captions(
            warehouse_dir=args.warehouse_dir,
            data_dir=args.data_dir,
            only_published=not args.all_warehouse,
            edit_captions=not args.no_edit,
            limit=args.limit,
            delay_seconds=args.delay,
        )
    elif args.command == "edit-captions":
        from feedcrawler.warehouse_publisher import edit_published_telegram_captions

        out = edit_published_telegram_captions(
            warehouse_dir=args.warehouse_dir,
            data_dir=args.data_dir,
            video_keys=args.video_key,
            limit=args.limit,
            dry_run=args.dry_run,
            delay_seconds=args.delay,
        )
    elif args.command == "enrich":
        out = enrich_warehouse_videos(
            warehouse_dir=args.warehouse_dir,
            data_dir=args.data_dir,
            video_keys=args.video_key,
            version=args.version,
            scope=args.scope,
            concurrency=args.concurrency,
            transcribe_limit=args.transcribe_limit,
            classify_limit=args.classify_limit,
            extract_frames=not args.no_frames,
            enable_ocr=not args.no_ocr,
            run_transcribe=not args.no_transcribe,
            run_classify=not args.no_classify,
        )
    elif args.command == "verify":
        out = verify_warehouse(warehouse_dir=args.warehouse_dir, data_dir=args.data_dir)
    elif args.command == "reconcile-replicas":
        from feedcrawler.warehouse_reconcile import reconcile_telegram_replicas

        out = reconcile_telegram_replicas(
            warehouse_dir=args.warehouse_dir,
            data_dir=args.data_dir,
            dry_run=args.dry_run,
        )
    elif args.command == "backup":
        from feedcrawler.warehouse_reconcile import backup_sqlite_databases

        out = backup_sqlite_databases(
            data_dir=args.data_dir,
            warehouse_dir=args.warehouse_dir,
            backup_dir=args.backup_dir,
            keep_last=args.keep_last,
        )
    elif args.command == "restore":
        paths = restore_video(
            args.video_key,
            args.destination,
            warehouse_dir=args.warehouse_dir,
            data_dir=args.data_dir,
        )
        out = {"restored": [str(p) for p in paths]}
    else:
        raise ValueError(f"unknown_command: {args.command}")
    print(json.dumps(out, indent=2, ensure_ascii=False))
    return 0 if (args.command != "verify" or out.get("ok")) else 1


if __name__ == "__main__":
    raise SystemExit(main())
