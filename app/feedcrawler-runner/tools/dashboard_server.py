#!/usr/bin/env python3

from __future__ import annotations

import argparse
import concurrent.futures
import datetime
import functools
import hmac
import json
import os
import re
import secrets
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

RUNNER_ROOT = Path(__file__).resolve().parents[1]
if str(RUNNER_ROOT) not in sys.path:
    sys.path.insert(0, str(RUNNER_ROOT))

from feedcrawler import sync_cloud, taste_profile  # noqa: E402
from feedcrawler.chrome import (  # noqa: E402
    DEFAULT_CHROME_BIN,
    build_chrome_args,
    clean_stale_chrome_locks,
)
from feedcrawler.chrome import (  # noqa: E402
    chrome_profile_processes as _chrome_profile_processes,
)
from feedcrawler.chrome import (  # noqa: E402
    close_chrome_profile as _close_chrome_profile,
)
from feedcrawler.config import runner_chrome_profile_dir, runner_data_dir  # noqa: E402
from feedcrawler.intelligence.account_scoring import evaluate_warehouse_channels  # noqa: E402
from feedcrawler.runtime import load_env_file  # noqa: E402
from feedcrawler.warehouse import warehouse_db_path, warehouse_root  # noqa: E402

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8787
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
CSRF_TOKEN = secrets.token_urlsafe(24)
USER_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")
_CACHE_LOCK = threading.Lock()
_TTL_CACHE: dict[str, tuple[float, Any]] = {}
_CLOUD_CACHE_TTL_SEC = 15.0
_WAREHOUSE_CACHE_TTL_SEC = 10.0


def safe_error_summary(exc: Exception) -> str:
    if isinstance(exc, urllib.error.HTTPError):
        return f"HTTP {exc.code}: {exc.reason}"
    if isinstance(exc, urllib.error.URLError):
        return f"Network error: {str(exc.reason)[:120]}"
    text = str(exc).strip().splitlines()[0] if str(exc).strip() else ""
    text = re.sub(r"https?://[^\s@]+@", "https://<redacted>@", text)
    if len(text) > 140:
        text = text[:137] + "..."
    return f"{type(exc).__name__}: {text}" if text else type(exc).__name__


def _cache_get(key: str, max_age: float) -> tuple[bool, Any]:
    now = time.monotonic()
    with _CACHE_LOCK:
        entry = _TTL_CACHE.get(key)
        if entry is not None and (now - entry[0]) <= max_age:
            return True, entry[1]
    return False, None


def _cache_set(key: str, value: Any) -> Any:
    with _CACHE_LOCK:
        if key not in _TTL_CACHE and len(_TTL_CACHE) >= 32:
            oldest = min(_TTL_CACHE, key=lambda k: _TTL_CACHE[k][0])
            _TTL_CACHE.pop(oldest)
        _TTL_CACHE[key] = (time.monotonic(), value)
    return value


def clear_dashboard_caches(*prefixes: str) -> None:
    with _CACHE_LOCK:
        if not prefixes:
            _TTL_CACHE.clear()
            return
        for key in list(_TTL_CACHE):
            if any(key.startswith(prefix) for prefix in prefixes):
                _TTL_CACHE.pop(key, None)


def _reap_process_async(proc: subprocess.Popen[Any]) -> None:
    threading.Thread(target=proc.wait, daemon=True, name="dashboard-chrome-reaper").start()


def is_loopback_host(host_header: str) -> bool:
    raw = (host_header or "").strip().lower()
    if not raw:
        return False
    parsed = urllib.parse.urlsplit(f"http://{raw}")
    return (parsed.hostname or "").lower() in LOOPBACK_HOSTS


def is_valid_origin(origin_header: str) -> bool:
    raw = (origin_header or "").strip()
    if not raw:
        return True
    parsed = urllib.parse.urlsplit(raw)
    return parsed.scheme in {"http", "https"} and (parsed.hostname or "").lower() in LOOPBACK_HOSTS


def verify_csrf_form_token(body: bytes, expected_token: str) -> bool:
    try:
        parsed = urllib.parse.parse_qs(body.decode("utf-8"), keep_blank_values=True)
    except UnicodeDecodeError:
        return False
    supplied = (parsed.get("csrf_token") or [""])[0]
    return bool(expected_token) and hmac.compare_digest(supplied, expected_token)


def parse_form_body(body: bytes) -> dict[str, str]:
    try:
        parsed = urllib.parse.parse_qs(body.decode("utf-8"), keep_blank_values=True)
    except UnicodeDecodeError:
        return {}
    return {key: (values[0] if values else "") for key, values in parsed.items()}


if "unittest" not in sys.modules:
    load_env_file(RUNNER_ROOT / ".env")


def rub_web_base_url() -> str:
    return os.environ.get("RUB_WEB_URL", "http://127.0.0.1:3220").rstrip("/")


def rub_reco_db_path(data_dir: Path) -> Path:
    from feedcrawler.warehouse_reconcile import rub_reco_db_path as resolve_reco

    return resolve_reco(warehouse_root(data_dir=data_dir))


def now_text() -> str:
    return datetime.datetime.now().astimezone().isoformat(timespec="seconds")


def read_json(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}


def file_mtime(path: Path) -> str:
    try:
        return (
            datetime.datetime.fromtimestamp(path.stat().st_mtime)
            .astimezone()
            .isoformat(timespec="seconds")
        )
    except OSError:
        return ""


@functools.lru_cache(maxsize=1)
def _load_taxonomy_labels() -> dict[str, dict[str, str]]:
    repo_root = RUNNER_ROOT.parents[1]
    candidates = [
        repo_root / "app" / "feedcontrol-cloud" / "src" / "taxonomy.json",
        repo_root / "experiments" / "account-pools" / "taxonomy.json",
    ]
    labels: dict[str, dict[str, str]] = {}
    for cand in candidates:
        if not cand.is_file():
            continue
        data = read_json(cand)
        topics = data.get("topics")
        if isinstance(topics, list):
            for entry in topics:
                if not isinstance(entry, dict):
                    continue
                tid = str(entry.get("id") or "").strip()
                if tid:
                    labels[tid] = {
                        "label": str(entry.get("label") or tid),
                        "big_topic": str(entry.get("big_topic") or ""),
                        "big_label": str(
                            entry.get("big_topic_label") or entry.get("big_topic") or ""
                        ),
                    }
            if labels:
                break
        elif isinstance(topics, dict):
            for tid, meta in topics.items():
                if isinstance(meta, dict):
                    labels[str(tid)] = {
                        "label": str(meta.get("label") or tid),
                        "big_topic": str(meta.get("big_topic") or ""),
                        "big_label": str(
                            meta.get("big_topic_label") or meta.get("big_topic") or ""
                        ),
                    }
            if labels:
                break
    return labels


def run_dirs(data_dir: Path) -> list[Path]:
    root = data_dir / "_runs"
    if not root.exists():
        return []
    return sorted(
        (path for path in root.iterdir() if path.is_dir()), key=lambda path: path.name, reverse=True
    )


def collect_local_runs(data_dir: Path) -> dict:
    runs = []
    sent_by_id = {}
    failed_by_id = {}
    crawled_count = 0
    timeout_count = 0
    no_new_count = 0

    for run_dir in run_dirs(data_dir):
        delivery = read_json(run_dir / "delivery_results.json")
        crawl = read_json(run_dir / "crawl_results.json")
        cloud = read_json(run_dir / "cloud_sync.json")
        sent = list(delivery.get("sent") or [])
        failed = list(delivery.get("failed") or [])
        records = list(crawl.get("records") or [])
        items = list(crawl.get("items") or [])

        for item in sent:
            video_id = str(item.get("video_id") or "")
            if video_id and video_id not in sent_by_id:
                sent_by_id[video_id] = {**item, "run_id": run_dir.name}
        for item in failed:
            video_id = str(item.get("video_id") or "")
            if video_id and video_id not in failed_by_id:
                failed_by_id[video_id] = {**item, "run_id": run_dir.name}
        crawled_count += len(items)
        timeout_count += sum(1 for record in records if record.get("timed_out"))
        no_new_count += sum(
            1 for record in records if record.get("error") == "No new targets after scan/dedupe"
        )

        runs.append(
            {
                "run_id": run_dir.name,
                "mtime": file_mtime(run_dir),
                "targets": len(cloud.get("targets") or []),
                "history": len(cloud.get("history_ids") or []),
                "crawl_items": len(items),
                "sent": len(sent),
                "failed": len(failed),
                "timeouts": sum(1 for record in records if record.get("timed_out")),
                "path": str(run_dir),
            }
        )

    sent_items = sorted(
        sent_by_id.values(), key=lambda item: str(item.get("run_id", "")), reverse=True
    )
    failed_items = sorted(
        failed_by_id.values(), key=lambda item: str(item.get("run_id", "")), reverse=True
    )
    return {
        "runs": runs,
        "sent_items": sent_items,
        "failed_items": failed_items,
        "totals": {
            "runs": len(runs),
            "sent_unique": len(sent_by_id),
            "failed_unique": len(failed_by_id),
            "crawled_items": crawled_count,
            "timeout_records": timeout_count,
            "no_new_records": no_new_count,
        },
    }


def collect_warehouse_profile(data_dir: Path) -> dict[str, Any]:
    """Read local warehouse.sqlite3 strictly read-only to build Warehouse Supply Profile."""
    root = warehouse_root(data_dir=data_dir)
    db_path = warehouse_db_path(root)
    if not db_path.is_file():
        return {
            "ok": False,
            "total_videos": 0,
            "distinct_creators": 0,
            "classified_count": 0,
            "unclassified_count": 0,
            "pending_audio_count": 0,
            "auto_v3_count": 0,
            "auto_v2_count": 0,
            "coverage": [],
            "by_platform": [],
            "by_grade": [],
            "by_audio_type": [],
            "by_format": [],
            "top_topics": [],
            "top_creators": [],
            "platform_limits": [],
            "channel_scoring": {
                "ok": False,
                "tier_counts": {},
                "flag_counts": {},
                "top_channels": [],
                "flagged_channels": [],
            },
        }

    tax_labels = _load_taxonomy_labels()
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 30000")
    try:
        cols = {row[1] for row in conn.execute("PRAGMA table_info(videos)").fetchall()}
        wanted = [
            "video_key",
            "platform",
            "account_handle",
            "has_transcript",
            "duration_sec",
            "audio_gate_status",
            "classification_status",
            "primary_topic",
            "labels_json",
            "video_language",
            "quality_grade",
            "quality_score",
            "selection_score",
            "audio_type",
            "content_format",
            "active_assessment_version",
            "views",
            "likes",
            "saves",
            "comments",
            "shares",
            "published_at",
        ]
        exprs = [c if c in cols else f"NULL AS {c}" for c in wanted]
        rows = [
            dict(r)
            for r in conn.execute(
                f"SELECT {', '.join(exprs)} FROM videos WHERE has_video = 1"
            ).fetchall()
        ]
    finally:
        conn.close()

    total = len(rows)
    by_platform: Counter[str] = Counter()
    by_grade: Counter[str] = Counter()
    by_audio: Counter[str] = Counter()
    by_format: Counter[str] = Counter()
    by_topic: Counter[str] = Counter()
    by_creator: Counter[str] = Counter()

    classified_count = 0
    pending_audio_count = 0
    auto_v3_count = 0
    auto_v2_count = 0

    cov_counts: dict[str, int] = {
        "has_transcript": 0,
        "primary_topic": 0,
        "selection_score": 0,
        "content_format": 0,
        "video_language": 0,
        "likes": 0,
        "views": 0,
        "published_at": 0,
    }
    douyin_total = 0
    douyin_no_views = 0
    youtube_total = 0
    youtube_no_saves = 0

    for row in rows:
        plat = str(row.get("platform") or "unknown").lower()
        by_platform[plat] += 1
        handle = str(row.get("account_handle") or "").strip()
        if handle:
            by_creator[f"{plat}:@{handle.lstrip('@')}"] += 1

        topic = str(row.get("primary_topic") or "").strip()
        if topic:
            classified_count += 1
            by_topic[topic] += 1
            cov_counts["primary_topic"] += 1

        if str(row.get("audio_gate_status") or "") == "pending_audio_transcript":
            pending_audio_count += 1

        ver = str(row.get("active_assessment_version") or "").strip()
        if ver == "auto_v3":
            auto_v3_count += 1
        elif ver == "auto_v2":
            auto_v2_count += 1

        grade = str(row.get("quality_grade") or "").strip()
        by_grade[grade if grade else "Chưa chấm"] += 1

        audio = str(row.get("audio_type") or "unknown").strip() or "unknown"
        by_audio[audio] += 1

        fmt = str(row.get("content_format") or "").strip()
        if fmt:
            by_format[fmt] += 1
            cov_counts["content_format"] += 1

        if row.get("has_transcript"):
            cov_counts["has_transcript"] += 1
        if row.get("selection_score") is not None:
            cov_counts["selection_score"] += 1
        if str(row.get("video_language") or "").strip():
            cov_counts["video_language"] += 1
        if row.get("likes") is not None:
            cov_counts["likes"] += 1
        if row.get("views") is not None:
            cov_counts["views"] += 1
        if str(row.get("published_at") or "").strip():
            cov_counts["published_at"] += 1

        if plat == "douyin":
            douyin_total += 1
            if row.get("views") is None:
                douyin_no_views += 1
        elif plat == "youtube":
            youtube_total += 1
            if row.get("saves") is None:
                youtube_no_saves += 1

    cov_labels = [
        ("has_transcript", "Transcript / Phụ đề"),
        ("primary_topic", "Chủ đề AI (primary_topic)"),
        ("selection_score", "Điểm tuyển chọn (selection_score)"),
        ("content_format", "Định dạng (content_format · auto_v3)"),
        ("video_language", "Ngôn ngữ nói (video_language)"),
        ("likes", "Lượt thích gốc (likes)"),
        ("views", "Lượt xem gốc (views)"),
        ("published_at", "Ngày đăng gốc (published_at)"),
    ]
    coverage = []
    for key, label in cov_labels:
        count = cov_counts[key]
        pct = round((count / total) * 100, 1) if total > 0 else 0.0
        coverage.append({"key": key, "label": label, "count": count, "total": total, "pct": pct})

    top_topics = []
    for tid, count in by_topic.most_common(14):
        meta = tax_labels.get(tid) or {}
        top_topics.append(
            {
                "id": tid,
                "label": meta.get("label") or tid,
                "big_label": meta.get("big_label") or "",
                "count": count,
                "pct": round((count / total) * 100, 1) if total > 0 else 0.0,
            }
        )

    platform_limits = []
    if douyin_no_views > 0:
        platform_limits.append(
            f"Douyin ({douyin_no_views}/{douyin_total}): API Douyin ẩn lượt xem (views); "
            "engagement.v2 chấm theo chế độ likes_viewless (save/like, comment/like, share/like)."
        )
    if youtube_no_saves > 0:
        platform_limits.append(
            f"YouTube ({youtube_no_saves}/{youtube_total}): YouTube không công khai "
            "số lượt lưu (saves) và chia sẻ (shares)."
        )

    channel_scoring = evaluate_warehouse_channels(data_dir=data_dir)

    return {
        "ok": True,
        "total_videos": total,
        "distinct_creators": len(by_creator),
        "classified_count": classified_count,
        "unclassified_count": max(0, total - classified_count),
        "pending_audio_count": pending_audio_count,
        "auto_v3_count": auto_v3_count,
        "auto_v2_count": auto_v2_count,
        "coverage": coverage,
        "by_platform": [{"name": k, "count": v} for k, v in by_platform.most_common()],
        "by_grade": [{"name": k, "count": v} for k, v in by_grade.most_common()],
        "by_audio_type": [{"name": k, "count": v} for k, v in by_audio.most_common()],
        "by_format": [{"name": k, "count": v} for k, v in by_format.most_common(10)],
        "top_topics": top_topics,
        "top_creators": [{"name": k, "count": v} for k, v in by_creator.most_common(12)],
        "platform_limits": platform_limits,
        "channel_scoring": channel_scoring,
    }


def _rub_internal_request(
    method: str,
    path: str,
    payload: dict[str, Any] | None = None,
    timeout: float = 2.5,
) -> dict[str, Any]:
    url = f"{rub_web_base_url()}{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _read_reco_db_fallback(data_dir: Path, selected_user_id: str | None) -> dict[str, Any]:
    db_path = rub_reco_db_path(data_dir)
    if not db_path.is_file():
        return {
            "online": False,
            "source": "none",
            "activeUserId": "owner",
            "selectedUserId": "owner",
            "profiles": [],
            "profile": None,
            "inspect": None,
            "error": "rub-web chưa chạy và chưa có tệp rub_reco.sqlite3.",
        }

    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 30000")
    try:
        active_row = conn.execute(
            "SELECT value FROM app_settings WHERE key = 'active_default_user_id'"
        ).fetchone()
        active_id = str(active_row["value"]) if active_row else "owner"
        prof_rows = conn.execute(
            """
            SELECT p.user_id, p.display_name, p.description, p.created_at, p.updated_at,
                   COALESCE(i.watched_videos, 0) AS watched_videos,
                   COALESCE(i.liked_count, 0) AS liked_count,
                   COALESCE(i.saved_count, 0) AS saved_count,
                   COALESCE(i.total_watch_sec, 0) AS total_watch_sec,
                   COALESCE(e.event_count, 0) AS event_count,
                   e.last_event_at AS last_event_at
            FROM viewer_profiles p
            LEFT JOIN (
              SELECT user_id,
                     SUM(CASE WHEN watch_count > 0 THEN 1 ELSE 0 END) AS watched_videos,
                     SUM(CASE WHEN liked = 1 THEN 1 ELSE 0 END) AS liked_count,
                     SUM(CASE WHEN saved = 1 THEN 1 ELSE 0 END) AS saved_count,
                     SUM(total_watch_sec) AS total_watch_sec
              FROM viewer_interactions GROUP BY user_id
            ) i ON i.user_id = p.user_id
            LEFT JOIN (
              SELECT user_id, COUNT(*) AS event_count, MAX(created_at) AS last_event_at
              FROM viewer_events GROUP BY user_id
            ) e ON e.user_id = p.user_id
            ORDER BY CASE WHEN p.user_id = 'owner' THEN 0 ELSE 1 END, p.created_at ASC
            """
        ).fetchall()
        profiles = [
            {
                "userId": r["user_id"],
                "displayName": r["display_name"],
                "description": r["description"],
                "createdAt": r["created_at"],
                "updatedAt": r["updated_at"],
                "isActiveDefault": r["user_id"] == active_id,
                "watchedVideos": int(r["watched_videos"] or 0),
                "likedCount": int(r["liked_count"] or 0),
                "savedCount": int(r["saved_count"] or 0),
                "eventCount": int(r["event_count"] or 0),
                "totalWatchSec": round(float(r["total_watch_sec"] or 0), 1),
                "lastEventAt": r["last_event_at"],
            }
            for r in prof_rows
        ]
        target_id = selected_user_id or active_id
        if not any(p["userId"] == target_id for p in profiles):
            target_id = active_id
        aff_rows = conn.execute(
            """
            SELECT axis, value, score, exposure_count, positive_count, negative_count
            FROM viewer_feature_affinities
            WHERE user_id = ?
            ORDER BY ABS(score) DESC
            """,
            (target_id,),
        ).fetchall()
        grouped: dict[str, list[dict[str, Any]]] = {
            "creator": [],
            "primary_topic": [],
            "big_topic": [],
            "label": [],
            "keyword": [],
            "language": [],
            "audio_type": [],
            "duration_bucket": [],
            "platform": [],
        }
        for r in aff_rows:
            ax = str(r["axis"])
            if ax in grouped and len(grouped[ax]) < 12:
                grouped[ax].append(
                    {
                        "value": r["value"],
                        "score": round(float(r["score"]), 3),
                        "exposures": int(r["exposure_count"]),
                        "positives": int(r["positive_count"]),
                        "negatives": int(r["negative_count"]),
                    }
                )
        ev_rows = conn.execute(
            """
            SELECT id, user_id, session_id, video_key, event_type, watch_sec,
                   duration_sec, watch_ratio, replays, reward, created_at
            FROM viewer_events WHERE user_id = ? ORDER BY id DESC LIMIT 20
            """,
            (target_id,),
        ).fetchall()
        events = [
            {
                "id": int(r["id"]),
                "videoKey": r["video_key"],
                "eventType": r["event_type"],
                "watchSec": float(r["watch_sec"] or 0),
                "durationSec": r["duration_sec"],
                "watchRatio": float(r["watch_ratio"] or 0),
                "replays": int(r["replays"] or 0),
                "reward": float(r["reward"] or 0),
                "createdAt": r["created_at"],
                "title": None,
                "creator": None,
                "primaryTopicLabel": None,
            }
            for r in ev_rows
        ]
    finally:
        conn.close()

    selected_profile = next((p for p in profiles if p["userId"] == target_id), None)
    return {
        "online": False,
        "source": "sqlite_fallback",
        "activeUserId": active_id,
        "selectedUserId": target_id,
        "profiles": profiles,
        "profile": selected_profile,
        "inspect": {
            "formulaVersion": "rub-reco-v2",
            "weights": {
                "session": 0.35,
                "longTerm": 0.3,
                "prior": 0.18,
                "freshness": 0.09,
                "explore": 0.08,
            },
            "userId": target_id,
            "sessionMood": {
                "eventCount": 0,
                "topCreators": [],
                "topTopics": [],
                "topKeywords": [],
                "cooledCreators": [],
                "cooledTopics": [],
            },
            "longTermAffinities": grouped,
            "topNext": [],
            "recentEvents": events,
        },
        "error": (
            "rub-web offline — đang đọc trực tiếp rub_reco.sqlite3 "
            "(bật rub-web để xem bảng Soi Công Thức realtime)."
        ),
    }


def fetch_viewer_profile_state(
    data_dir: Path, selected_user_id: str | None = None
) -> dict[str, Any]:
    query = "?topLimit=15&eventLimit=20"
    if selected_user_id and USER_ID_RE.match(selected_user_id):
        query += f"&userId={urllib.parse.quote(selected_user_id)}"
    try:
        payload = _rub_internal_request("GET", f"/api/internal/reco/inspect{query}", timeout=2.5)
        return {
            "online": True,
            "source": "rub_web_live",
            "activeUserId": payload.get("activeUserId", "owner"),
            "selectedUserId": (payload.get("profile") or {}).get(
                "userId", payload.get("activeUserId", "owner")
            ),
            "profiles": payload.get("profiles") or [],
            "profile": payload.get("profile"),
            "inspect": payload.get("inspect"),
            "error": "",
        }
    except Exception:
        return _read_reco_db_fallback(data_dir, selected_user_id)


def fetch_learning_shadow_state(
    selected_user_id: str | None = None,
    *,
    lang: str = "all",
    duration: str = "all",
    review_terms: str = "",
) -> dict[str, Any]:
    """Fetch S1 read-only Shadow Learning Inspector & Supply Matrix from local rub-web."""
    params: dict[str, str] = {"limit": "20"}
    if selected_user_id and USER_ID_RE.match(selected_user_id):
        params["userId"] = selected_user_id
    if lang in {"en", "zh", "all"}:
        params["lang"] = lang
    if duration in {"all", "long", "short"}:
        params["duration"] = duration
    if review_terms.strip():
        params["reviewTerms"] = review_terms.strip()[:600]
    qs = urllib.parse.urlencode(params)
    try:
        payload = _rub_internal_request(
            "GET", f"/api/internal/reco/learning-shadow?{qs}", timeout=2.5
        )
        if isinstance(payload, dict):
            payload.setdefault("error", "")
            return payload
    except Exception as exc:
        return {
            "available": False,
            "totalIndexed": 0,
            "activeLanguage": lang,
            "durationFilter": duration,
            "reviewTermsUsed": [],
            "learningProfiles": [],
            "topMatches": [],
            "supplyMatrix": [],
            "supplyGapsVi": [],
            "error": f"Shadow Learning tạm offline (rub-web chưa bật?): {safe_error_summary(exc)}",
        }
    return {
        "available": False,
        "totalIndexed": 0,
        "activeLanguage": lang,
        "durationFilter": duration,
        "reviewTermsUsed": [],
        "learningProfiles": [],
        "topMatches": [],
        "supplyMatrix": [],
        "supplyGapsVi": [],
        "error": "",
    }


def fetch_discovery_profile(data_dir: Path) -> dict[str, Any]:
    """Fetch existing Cloud Discovery Taste Profile and deterministic warehouse summary."""
    try:
        status = sync_cloud.api_request(
            "GET", "/api/recommendations/taste-profile/status?user_id=default", timeout=6
        )
        if not isinstance(status, dict):
            raise RuntimeError("Invalid taste-profile response")
        raw_sources = status.get("sources") if isinstance(status.get("sources"), list) else []
        raw_dismissed = (
            status.get("dismissed_candidates")
            if isinstance(status.get("dismissed_candidates"), list)
            else []
        )
        deduped = taste_profile.deduplicate_taste_sources(raw_sources)
        videos_by_account = taste_profile.load_warehouse_videos_for_sources(
            deduped, data_dir=data_dir
        )
        stats = taste_profile.build_deterministic_taste_stats(
            deduped, videos_by_account, dismissed_candidates=raw_dismissed
        )
        current_fp = taste_profile.compute_warehouse_fingerprint(videos_by_account)
        needs_rebuild, rebuild_reason = taste_profile.should_rebuild_taste_profile(
            status, current_fp
        )
        json_sources = [
            {
                **src,
                "profile_urls": sorted(str(u) for u in (src.get("profile_urls") or [])),
            }
            for src in deduped[:25]
        ]
        return {
            "ok": True,
            "source_revision": int(status.get("source_revision") or 0),
            "built_revision": int(status.get("built_revision") or 0),
            "updated_at": status.get("updated_at") or "",
            "source_account_count": int(stats.get("source_account_count") or len(deduped)),
            "warehouse_video_count": int(stats.get("warehouse_video_count") or 0),
            "dismissed_count": len(raw_dismissed),
            "needs_rebuild": bool(needs_rebuild),
            "rebuild_reason": str(rebuild_reason or ""),
            "stats": stats,
            "sources": json_sources,
            "error": "",
        }
    except Exception as exc:
        return {
            "ok": False,
            "source_revision": 0,
            "built_revision": 0,
            "updated_at": "",
            "source_account_count": 0,
            "warehouse_video_count": 0,
            "dismissed_count": 0,
            "needs_rebuild": False,
            "rebuild_reason": "",
            "stats": {},
            "sources": [],
            "error": safe_error_summary(exc),
        }


def build_supply_vs_demand(
    warehouse_profile: dict[str, Any],
    viewer_state: dict[str, Any],
) -> list[dict[str, Any]]:
    """Compare Warehouse Supply topic volume vs active rub-web Viewer topic affinity."""
    tax_labels = _load_taxonomy_labels()
    supply_by_id = {
        str(t["id"]): {"label": str(t["label"]), "count": int(t["count"]), "pct": float(t["pct"])}
        for t in (warehouse_profile.get("top_topics") or [])
    }
    inspect = viewer_state.get("inspect") or {}
    long_topics = (inspect.get("longTermAffinities") or {}).get("primary_topic") or []
    demand_by_id = {
        str(item["value"]): {
            "score": float(item["score"]),
            "exposures": int(item["exposures"]),
            "positives": int(item["positives"]),
            "negatives": int(item["negatives"]),
        }
        for item in long_topics
    }

    all_ids = list(dict.fromkeys([*demand_by_id.keys(), *supply_by_id.keys()]))
    rows: list[dict[str, Any]] = []
    for tid in all_ids[:14]:
        sup = supply_by_id.get(tid) or {
            "label": (tax_labels.get(tid) or {}).get("label", tid),
            "count": 0,
            "pct": 0.0,
        }
        dem = demand_by_id.get(tid) or {
            "score": 0.0,
            "exposures": 0,
            "positives": 0,
            "negatives": 0,
        }
        signal = "Cân bằng"
        if dem["score"] >= 0.3 and sup["count"] < 15:
            signal = "Nên săn thêm kênh"
        elif dem["score"] <= -0.25 and sup["count"] >= 15:
            signal = "Kho nhiều nhưng ít xem"
        elif dem["score"] >= 0.3:
            signal = "Gu mạnh & kho tốt"
        rows.append(
            {
                "topic_id": tid,
                "label": sup["label"],
                "supply_count": sup["count"],
                "supply_pct": sup["pct"],
                "demand_score": dem["score"],
                "demand_positives": dem["positives"],
                "demand_negatives": dem["negatives"],
                "signal": signal,
            }
        )
    return rows


def fetch_cloud_summary() -> dict:
    try:
        targets = sync_cloud.api_request("GET", "/api/targets", timeout=8)
        try:
            count = sync_cloud.api_request("GET", "/api/history/summary", timeout=8)["count"]
        except urllib.error.HTTPError as exc:
            if exc.code != 404:
                raise
            count = len(sync_cloud.api_request("GET", "/api/history", timeout=8))
        by_platform: dict[str, int] = {}
        for target in targets:
            platform = str(target.get("platform") or "unknown")
            by_platform[platform] = by_platform.get(platform, 0) + 1
        return {
            "ok": True,
            "targets": len(targets),
            "history": count,
            "by_platform": by_platform,
            "error": "",
        }
    except Exception as error:
        return {
            "ok": False,
            "targets": 0,
            "history": 0,
            "by_platform": {},
            "error": safe_error_summary(error),
        }


def chrome_profile_processes(profile_dir: Path) -> list[dict]:
    return _chrome_profile_processes(profile_dir, include_helpers=False)


def chrome_profile_summary() -> dict:
    profile_dir = runner_chrome_profile_dir()
    default_dir = profile_dir / "Default"
    cookies = default_dir / "Cookies"
    login_data = default_dir / "Login Data"
    preferences = default_dir / "Preferences"
    processes = chrome_profile_processes(profile_dir)
    return {
        "path": str(profile_dir),
        "exists": profile_dir.exists(),
        "preferences": preferences.exists(),
        "cookies": cookies.exists(),
        "login_data": login_data.exists(),
        "mtime": file_mtime(profile_dir),
        "running": bool(processes),
        "processes": processes,
    }


def _dashboard_debug_port() -> int:
    raw = os.environ.get("CHROME_DEBUG_PORT", "9222").strip()
    try:
        port = int(raw)
        return port if port > 0 else 9222
    except ValueError:
        return 9222


def open_chrome_profile() -> dict:
    profile_dir = runner_chrome_profile_dir()
    profile_dir.mkdir(parents=True, exist_ok=True)
    processes = chrome_profile_processes(profile_dir)
    if processes:
        return {"ok": True, "message": "Chrome profile is already open.", "processes": processes}

    clean_stale_chrome_locks(profile_dir)
    chrome_bin = os.environ.get("CHROME_BIN", DEFAULT_CHROME_BIN)
    debug_port = _dashboard_debug_port()
    args = build_chrome_args(
        profile_dir,
        debug_port,
        "https://www.tiktok.com/",
        new_window=True,
    )
    popen_kwargs = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "start_new_session": True,
    }
    if Path(chrome_bin).exists():
        proc = subprocess.Popen([chrome_bin, *args], **popen_kwargs)
    else:
        proc = subprocess.Popen(["open", "-na", "Google Chrome", "--args", *args], **popen_kwargs)
    _reap_process_async(proc)
    return {
        "ok": True,
        "message": "Chrome profile opened.",
        "processes": chrome_profile_processes(profile_dir),
    }


def close_chrome_profile() -> dict:
    profile_dir = runner_chrome_profile_dir()
    return _close_chrome_profile(profile_dir, fallback_ports=(_dashboard_debug_port(),))


def _warehouse_cache_key(data_dir: Path) -> str:
    db_path = warehouse_db_path(warehouse_root(data_dir=data_dir))
    try:
        st = db_path.stat()
        sig = f"{st.st_mtime_ns}:{st.st_size}"
    except OSError:
        sig = "missing"
    return f"warehouse:{db_path}:{sig}"


def _cached_call(key: str, ttl_sec: float, fn, *, force_refresh: bool = False):
    if not force_refresh and "unittest" not in sys.modules:
        hit, value = _cache_get(key, ttl_sec)
        if hit:
            return value
    value = fn()
    if "unittest" not in sys.modules:
        _cache_set(key, value)
    return value


def dashboard_state(
    *,
    active_tab: str = "viewer",
    selected_user_id: str | None = None,
    flash: str = "",
    force_refresh: bool = False,
    shadow_lang: str = "all",
    shadow_dur: str = "all",
    shadow_terms: str = "",
    full_state: bool = True,
) -> dict:
    data_dir = runner_data_dir()
    tab = active_tab if active_tab in {"viewer", "warehouse", "ops"} else "viewer"
    need_warehouse = full_state or tab == "warehouse"
    wh_key = _warehouse_cache_key(data_dir) if need_warehouse else ""
    with concurrent.futures.ThreadPoolExecutor(max_workers=7) as pool:
        local_f = pool.submit(collect_local_runs, data_dir) if full_state or tab == "ops" else None
        cloud_f = pool.submit(
            _cached_call,
            "cloud:summary",
            _CLOUD_CACHE_TTL_SEC,
            fetch_cloud_summary,
            force_refresh=force_refresh,
        )
        profile_f = pool.submit(chrome_profile_summary)
        warehouse_f = (
            pool.submit(
                _cached_call,
                wh_key,
                _WAREHOUSE_CACHE_TTL_SEC,
                lambda: collect_warehouse_profile(data_dir),
                force_refresh=force_refresh,
            )
            if need_warehouse
            else None
        )
        viewer_f = pool.submit(
            fetch_viewer_profile_state, data_dir, selected_user_id=selected_user_id
        )
        shadow_f = (
            pool.submit(
                fetch_learning_shadow_state,
                selected_user_id,
                lang=shadow_lang,
                duration=shadow_dur,
                review_terms=shadow_terms,
            )
            if full_state or tab == "viewer"
            else None
        )
        discovery_f = (
            pool.submit(
                _cached_call,
                f"discovery:{data_dir}",
                _CLOUD_CACHE_TTL_SEC,
                lambda: fetch_discovery_profile(data_dir),
                force_refresh=force_refresh,
            )
            if need_warehouse
            else None
        )
        local = local_f.result() if local_f else {"runs": []}
        cloud = cloud_f.result()
        profile = profile_f.result()
        warehouse_prof = warehouse_f.result() if warehouse_f else {}
        viewer = viewer_f.result()
        learning_shadow = shadow_f.result() if shadow_f else {}
        discovery = discovery_f.result() if discovery_f else {}
    supply_demand = build_supply_vs_demand(warehouse_prof, viewer)
    latest_run = local["runs"][0] if local["runs"] else {}
    return {
        "generated_at": now_text(),
        "data_dir": str(data_dir),
        "active_tab": tab,
        "flash": flash,
        "latest_run": latest_run,
        "local": local,
        "cloud": cloud,
        "profile": profile,
        "warehouse": warehouse_prof,
        "viewer": viewer,
        "learning_shadow": learning_shadow,
        "shadow_query": {
            "lang": shadow_lang,
            "dur": shadow_dur,
            "terms": shadow_terms,
        },
        "discovery": discovery,
        "supply_demand": supply_demand,
    }


from tools.dashboard_views import esc as esc  # noqa: E402
from tools.dashboard_views import render_badge as render_badge  # noqa: E402
from tools.dashboard_views import render_dashboard as _render_dashboard_html  # noqa: E402
from tools.dashboard_views import safe_http_url as safe_http_url  # noqa: E402


def render_dashboard(state: dict, *, csp_nonce: str = "") -> str:
    return _render_dashboard_html(
        state,
        csrf_token=CSRF_TOKEN,
        rub_web_url=rub_web_base_url(),
        csp_nonce=csp_nonce,
    )


class _DashboardHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class DashboardHandler(BaseHTTPRequestHandler):
    timeout = 15

    def log_message(self, format: str, *args) -> None:
        return

    def _send_security_headers(self, *, is_html: bool = False, csp_nonce: str = "") -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cache-Control", "no-store")
        if is_html:
            script_src = f"'nonce-{csp_nonce}'" if csp_nonce else "'none'"
            self.send_header(
                "Content-Security-Policy",
                (
                    f"default-src 'none'; style-src 'unsafe-inline'; script-src {script_src}; "
                    "img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; "
                    "base-uri 'none'"
                ),
            )

    def send_json(self, payload: dict, status: int = 200) -> None:
        raw = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self._send_security_headers()
        self.end_headers()
        self.wfile.write(raw)

    def send_html(self, body: str, status: int = 200, *, csp_nonce: str = "") -> None:
        raw = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self._send_security_headers(is_html=True, csp_nonce=csp_nonce)
        self.end_headers()
        self.wfile.write(raw)

    def redirect_to(self, location: str = "/") -> None:
        self.send_response(303)
        self.send_header("Location", location)
        self._send_security_headers()
        self.end_headers()

    def redirect_home(self) -> None:
        self.redirect_to("/")

    def do_GET(self) -> None:
        if not is_loopback_host(self.headers.get("Host", "")):
            self.send_error(403, "Forbidden host")
            return
        parsed = urllib.parse.urlsplit(self.path)
        params = urllib.parse.parse_qs(parsed.query)
        tab = (params.get("tab") or ["viewer"])[0]
        user_id = (params.get("user") or [""])[0].strip() or None
        flash = (params.get("flash") or [""])[0].strip()
        force_refresh = (params.get("refresh") or [""])[0] in {"1", "true"}
        shadow_lang = (params.get("slang") or ["all"])[0].strip().lower()
        if shadow_lang not in {"all", "en", "zh"}:
            shadow_lang = "all"
        shadow_dur = (params.get("sdur") or ["all"])[0].strip().lower()
        if shadow_dur not in {"all", "long", "short"}:
            shadow_dur = "all"
        shadow_terms = (params.get("sterms") or [""])[0].strip()[:600]

        if parsed.path in {"/", "/index.html"}:
            nonce = secrets.token_urlsafe(16)
            self.send_html(
                render_dashboard(
                    dashboard_state(
                        active_tab=tab,
                        full_state=False,
                        selected_user_id=user_id,
                        flash=flash,
                        force_refresh=force_refresh,
                        shadow_lang=shadow_lang,
                        shadow_dur=shadow_dur,
                        shadow_terms=shadow_terms,
                    ),
                    csp_nonce=nonce,
                ),
                csp_nonce=nonce,
            )
            return
        if parsed.path == "/api/state":
            self.send_json(
                dashboard_state(
                    active_tab=tab,
                    selected_user_id=user_id,
                    force_refresh=force_refresh,
                    shadow_lang=shadow_lang,
                    shadow_dur=shadow_dur,
                    shadow_terms=shadow_terms,
                )
            )
            return
        if parsed.path == "/api/health":
            self.send_json({"ok": True, "generated_at": now_text()})
            return
        self.send_error(404)

    def do_POST(self) -> None:
        allowed_paths = {
            "/api/profile/open",
            "/api/profile/close",
            "/api/viewer/profiles/create",
            "/api/viewer/profiles/activate",
            "/api/viewer/profiles/reset",
            "/api/viewer/profiles/delete",
            "/api/viewer/learning-profiles",
            "/api/discovery/rebuild",
        }
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path not in allowed_paths:
            self.send_error(404)
            return
        if not is_loopback_host(self.headers.get("Host", "")) or not is_valid_origin(
            self.headers.get("Origin", "")
        ):
            self.send_error(403, "Forbidden origin or host")
            return
        try:
            length = min(max(int(self.headers.get("Content-Length", "0")), 0), 16384)
        except ValueError:
            length = 0
        body = self.rfile.read(length) if length > 0 else b""
        if not verify_csrf_form_token(body, CSRF_TOKEN):
            self.send_error(403, "Invalid CSRF token")
            return

        form = parse_form_body(body)

        if parsed.path == "/api/profile/open":
            open_chrome_profile()
            self.redirect_to("/?tab=ops&flash=" + urllib.parse.quote("Đã mở Chrome profile."))
            return
        if parsed.path == "/api/profile/close":
            closed = close_chrome_profile()
            message = (
                "Đã đóng Chrome profile an toàn."
                if closed.get("ok")
                else "Chrome đang bận hoặc chưa đóng được an toàn."
            )
            self.redirect_to("/?tab=ops&flash=" + urllib.parse.quote(message))
            return

        if parsed.path == "/api/viewer/profiles/create":
            uid = form.get("user_id", "").strip().lower()
            name = form.get("display_name", "").strip() or uid
            desc = form.get("description", "").strip()
            activate = form.get("activate", "") == "1"
            if not USER_ID_RE.match(uid):
                self.redirect_to(
                    "/?tab=viewer&flash=" + urllib.parse.quote("user_id không hợp lệ.")
                )
                return
            try:
                _rub_internal_request(
                    "POST",
                    "/api/internal/reco/profiles",
                    {
                        "userId": uid,
                        "displayName": name,
                        "description": desc,
                        "activate": activate,
                    },
                )
                msg = f"Đã tạo hồ sơ test @{uid}."
            except Exception as exc:
                msg = f"Không tạo được hồ sơ (rub-web offline?): {safe_error_summary(exc)}"
            self.redirect_to(
                f"/?tab=viewer&user={urllib.parse.quote(uid)}&flash={urllib.parse.quote(msg)}"
            )
            return

        if parsed.path == "/api/viewer/profiles/activate":
            uid = form.get("user_id", "").strip().lower()
            if not USER_ID_RE.match(uid):
                self.redirect_to(
                    "/?tab=viewer&flash=" + urllib.parse.quote("user_id không hợp lệ.")
                )
                return
            try:
                _rub_internal_request("POST", "/api/internal/reco/active", {"userId": uid})
                msg = f"rub-web hiện đã chuyển sang hồ sơ @{uid}."
            except Exception as exc:
                msg = f"Không đổi được hồ sơ hoạt động: {safe_error_summary(exc)}"
            self.redirect_to(
                f"/?tab=viewer&user={urllib.parse.quote(uid)}&flash={urllib.parse.quote(msg)}"
            )
            return

        if parsed.path == "/api/viewer/profiles/reset":
            uid = form.get("user_id", "").strip().lower()
            if not USER_ID_RE.match(uid):
                self.redirect_to(
                    "/?tab=viewer&flash=" + urllib.parse.quote("user_id không hợp lệ.")
                )
                return
            try:
                _rub_internal_request("POST", "/api/internal/reco/reset", {"userId": uid})
                msg = f"Đã reset toàn bộ lịch sử & gu của @{uid}."
            except Exception as exc:
                msg = f"Không reset được hồ sơ: {safe_error_summary(exc)}"
            self.redirect_to(
                f"/?tab=viewer&user={urllib.parse.quote(uid)}&flash={urllib.parse.quote(msg)}"
            )
            return

        if parsed.path == "/api/viewer/profiles/delete":
            uid = form.get("user_id", "").strip().lower()
            if not USER_ID_RE.match(uid):
                self.redirect_to(
                    "/?tab=viewer&flash=" + urllib.parse.quote("user_id không hợp lệ.")
                )
                return
            try:
                _rub_internal_request("POST", "/api/internal/reco/delete", {"userId": uid})
                msg = f"Đã xóa hồ sơ test @{uid}."
            except Exception as exc:
                msg = f"Không xóa được hồ sơ: {safe_error_summary(exc)}"
            self.redirect_to(f"/?tab=viewer&flash={urllib.parse.quote(msg)}")
            return

        if parsed.path == "/api/viewer/learning-profiles":
            uid = form.get("user_id", "").strip().lower() or "owner"
            if not USER_ID_RE.match(uid):
                self.redirect_to(
                    "/?tab=viewer&flash=" + urllib.parse.quote("user_id không hợp lệ.")
                )
                return
            allowed_states = {"weak", "average", "strong", "skip"}

            def _skill(key: str) -> str:
                val = form.get(key, "average").strip().lower()
                return val if val in allowed_states else "average"

            preferred = form.get("preferred_lang", "en").strip().lower()
            profiles_payload: list[dict[str, Any]] = []
            for code, default_cert in (("en", "IELTS"), ("zh", "HSK")):
                if form.get(f"{code}_enabled", "") != "1":
                    continue
                cert = form.get(f"{code}_cert", default_cert).strip()[:32] or default_cert
                level = form.get(f"{code}_level", "").strip()[:32]
                if not level:
                    continue
                profiles_payload.append(
                    {
                        "code": code,
                        "cert": cert,
                        "level": level,
                        "isPreferred": preferred == code,
                        "skills": {
                            "listening": _skill(f"{code}_listening"),
                            "speaking": _skill(f"{code}_speaking"),
                            "reading": _skill(f"{code}_reading"),
                            "writing": _skill(f"{code}_writing"),
                        },
                        "notes": form.get(f"{code}_notes", "").strip()[:300],
                    }
                )
            try:
                _rub_internal_request(
                    "POST",
                    "/api/internal/reco/learning-profiles",
                    {"userId": uid, "learningProfiles": profiles_payload},
                )
                msg = f"Đã lưu hồ sơ trình độ & 4 kỹ năng cho @{uid}."
            except Exception as exc:
                msg = f"Không lưu được hồ sơ trình độ: {safe_error_summary(exc)}"
            self.redirect_to(
                f"/?tab=viewer&user={urllib.parse.quote(uid)}&flash={urllib.parse.quote(msg)}"
            )
            return

        if parsed.path == "/api/discovery/rebuild":
            try:
                result = taste_profile.sync_taste_profile_if_needed(
                    sync_cloud.api_request, data_dir=runner_data_dir()
                )
                clear_dashboard_caches("discovery:")
                msg = (
                    f"Đã rebuild Discovery Profile ({result.get('source_account_count', 0)} kênh)."
                    if result.get("rebuilt")
                    else f"Discovery Profile đã mới nhất ({result.get('reason', 'up_to_date')})."
                )
            except Exception as exc:
                msg = f"Không rebuild được Discovery Profile: {safe_error_summary(exc)}"
            self.redirect_to(f"/?tab=warehouse&flash={urllib.parse.quote(msg)}")
            return


def port_available(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        try:
            sock.bind((host, int(port)))
        except OSError:
            return False
    return True


def choose_port(host: str, preferred: int) -> int:
    port = int(preferred)
    while not port_available(host, port):
        port += 1
    return port


def main() -> int:
    parser = argparse.ArgumentParser(description="Serve the local FeedControl dashboard.")
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    args = parser.parse_args()
    host = args.host.strip().lower()
    if host not in LOOPBACK_HOSTS:
        print(
            f"Refusing to bind Control Center to non-loopback host '{args.host}'. "
            f"Use one of: {', '.join(sorted(LOOPBACK_HOSTS))}",
            file=sys.stderr,
        )
        return 2
    port = choose_port(args.host, args.port)
    server = _DashboardHTTPServer((args.host, port), DashboardHandler)
    print(f"http://{args.host}:{port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
