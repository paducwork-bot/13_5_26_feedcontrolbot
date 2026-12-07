#!/usr/bin/env python3

from __future__ import annotations

import argparse
import datetime
import hmac
import html
import json
import os
import re
import secrets
import socket
import sqlite3
import subprocess
import sys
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
from feedcrawler.warehouse import warehouse_db_path, warehouse_root  # noqa: E402

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8787
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
CSRF_TOKEN = secrets.token_urlsafe(24)
USER_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")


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


def load_env_file(path: Path) -> None:
    if not path.exists():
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


load_env_file(RUNNER_ROOT / ".env")


def rub_web_base_url() -> str:
    return os.environ.get("RUB_WEB_URL", "http://127.0.0.1:3220").rstrip("/")


def rub_reco_db_path(data_dir: Path) -> Path:
    override = os.environ.get("RUB_RECO_DB", "").strip()
    if override:
        return Path(override).expanduser()
    return data_dir / "rub-web" / "rub_reco.sqlite3"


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
            if video_id:
                sent_by_id[video_id] = {**item, "run_id": run_dir.name}
        for item in failed:
            video_id = str(item.get("video_id") or "")
            if video_id:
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
        }

    tax_labels = _load_taxonomy_labels()
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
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
            f"Douyin ({douyin_no_views}/{douyin_total}): API Douyin không trả về lượt xem (views); "
            "chỉ có likes/saves/comments/shares."
        )
    if youtube_no_saves > 0:
        platform_limits.append(
            f"YouTube ({youtube_no_saves}/{youtube_total}): YouTube không công khai "
            "số lượt lưu (saves) và chia sẻ (shares)."
        )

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
            "formulaVersion": "rub-reco-v1",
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
            "error": str(exc),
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
        snapshot = sync_cloud.fetch_cloud_snapshot(run_id="dashboard", timeout=8)
        targets = list(snapshot.get("targets") or [])
        by_platform: dict[str, int] = {}
        for target in targets:
            platform = str(target.get("platform") or "unknown")
            by_platform[platform] = by_platform.get(platform, 0) + 1
        return {
            "ok": True,
            "targets": len(targets),
            "history": len(snapshot.get("history_ids") or []),
            "by_platform": by_platform,
            "error": "",
        }
    except Exception as error:
        return {"ok": False, "targets": 0, "history": 0, "by_platform": {}, "error": str(error)}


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
        subprocess.Popen([chrome_bin, *args], **popen_kwargs)
    else:
        subprocess.Popen(["open", "-na", "Google Chrome", "--args", *args], **popen_kwargs)
    return {
        "ok": True,
        "message": "Chrome profile opened.",
        "processes": chrome_profile_processes(profile_dir),
    }


def close_chrome_profile() -> dict:
    profile_dir = runner_chrome_profile_dir()
    return _close_chrome_profile(profile_dir, fallback_ports=(_dashboard_debug_port(),))


def dashboard_state(
    *,
    active_tab: str = "viewer",
    selected_user_id: str | None = None,
    flash: str = "",
) -> dict:
    data_dir = runner_data_dir()
    local = collect_local_runs(data_dir)
    cloud = fetch_cloud_summary()
    profile = chrome_profile_summary()
    warehouse_prof = collect_warehouse_profile(data_dir)
    viewer = fetch_viewer_profile_state(data_dir, selected_user_id=selected_user_id)
    discovery = fetch_discovery_profile(data_dir)
    supply_demand = build_supply_vs_demand(warehouse_prof, viewer)
    latest_run = local["runs"][0] if local["runs"] else {}
    tab = active_tab if active_tab in {"viewer", "warehouse", "ops"} else "viewer"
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
        "discovery": discovery,
        "supply_demand": supply_demand,
    }


def esc(value: object) -> str:
    return html.escape(str(value if value is not None else ""))


def render_badge(text: str, tone: str = "neutral") -> str:
    return f'<span class="badge {tone}">{esc(text)}</span>'


def _fmt_score(value: object, signed: bool = True) -> str:
    try:
        num = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return "0.00"
    if signed and num > 0:
        return f"+{num:.2f}"
    return f"{num:.2f}"


def _render_affinity_bars(items: list[dict[str, Any]], empty_text: str = "Chưa có tín hiệu") -> str:
    if not items:
        return f'<p class="muted small">{esc(empty_text)}</p>'
    rows = []
    for item in items[:8]:
        val = str(item.get("value") or "")
        score = float(item.get("score") or 0)
        pct = min(100, int(abs(score) / 1.2 * 100))
        tone = "pos" if score >= 0 else "neg"
        meta = ""
        if "exposures" in item:
            pos_n = item.get("positives", 0)
            neg_n = item.get("negatives", 0)
            meta = f' <span class="muted">({pos_n}+ / {neg_n}-)</span>'
        rows.append(
            f"""
            <div class="bar-row">
              <div class="bar-head">
                <span class="bar-label" title="{esc(val)}">{esc(val)}{meta}</span>
                <span class="mono {tone}">{esc(_fmt_score(score))}</span>
              </div>
              <div class="bar-track"><div class="bar-fill {tone}" style="width:{pct}%"></div></div>
            </div>
            """
        )
    return "\n".join(rows)


def _render_viewer_tab(state: dict[str, Any]) -> str:
    viewer = state.get("viewer") or {}
    profiles = viewer.get("profiles") or []
    active_uid = str(viewer.get("activeUserId") or "owner")
    selected_uid = str(viewer.get("selectedUserId") or active_uid)
    inspect = viewer.get("inspect") or {}
    session_mood = inspect.get("sessionMood") or {}
    long_aff = inspect.get("longTermAffinities") or {}
    top_next = inspect.get("topNext") or []
    recent_events = inspect.get("recentEvents") or []
    weights = inspect.get("weights") or {
        "session": 0.35,
        "longTerm": 0.3,
        "prior": 0.18,
        "freshness": 0.09,
        "explore": 0.08,
    }

    status_notice = ""
    if viewer.get("error"):
        status_notice = f'<div class="callout warn">{esc(viewer["error"])}</div>'

    profile_cards = []
    for p in profiles:
        uid = str(p.get("userId") or "")
        is_active = bool(p.get("isActiveDefault"))
        is_selected = uid == selected_uid
        watch_mins = round(float(p.get("totalWatchSec") or 0) / 60.0, 1)
        sel_cls = "primary" if is_selected else ""
        uid_q = urllib.parse.quote(uid)
        actions = [
            f'<a class="button small {sel_cls}" href="/?tab=viewer&user={uid_q}">Soi hồ sơ</a>'
        ]
        if not is_active:
            actions.append(
                f"""<form method="post" action="/api/viewer/profiles/activate" class="inline-form">
                  <input type="hidden" name="csrf_token" value="{esc(CSRF_TOKEN)}">
                  <input type="hidden" name="user_id" value="{esc(uid)}">
                  <button type="submit" class="small">Gắn cho rub-web</button>
                </form>"""
            )
        reset_msg = f"Xóa toàn bộ lịch sử xem và điểm gu của hồ sơ {esc(uid)}?"
        actions.append(
            f"""<form method="post" action="/api/viewer/profiles/reset" class="inline-form"
                  onsubmit="return confirm('{reset_msg}');">
              <input type="hidden" name="csrf_token" value="{esc(CSRF_TOKEN)}">
              <input type="hidden" name="user_id" value="{esc(uid)}">
              <button type="submit" class="small">Reset gu</button>
            </form>"""
        )
        if uid != "owner":
            actions.append(
                f"""<form method="post" action="/api/viewer/profiles/delete" class="inline-form"
                      onsubmit="return confirm('Xóa hẳn hồ sơ test {esc(uid)}?');">
                  <input type="hidden" name="csrf_token" value="{esc(CSRF_TOKEN)}">
                  <input type="hidden" name="user_id" value="{esc(uid)}">
                  <button type="submit" class="small danger">Xóa</button>
                </form>"""
            )

        prof_badge = (
            render_badge("Đang chạy rub-web", "good") if is_active else render_badge("Profile test")
        )
        prof_desc = p.get("description") or "Hồ sơ gợi ý video riêng biệt theo user_id"
        profile_cards.append(
            f"""
            <div class="profile-card {"selected" if is_selected else ""}">
              <div class="row">
                <div>
                  <strong>{esc(p.get("displayName") or uid)}</strong>
                  <span class="mono muted">@{esc(uid)}</span>
                </div>
                <div>{prof_badge}</div>
              </div>
              <p class="muted small">{esc(prof_desc)}</p>
              <div class="mini-stats">
                <span><strong>{esc(p.get("watchedVideos", 0))}</strong> đã xem</span>
                <span><strong>{esc(p.get("likedCount", 0))}</strong> ❤️ thích</span>
                <span><strong>{esc(p.get("savedCount", 0))}</strong> 🔖 lưu</span>
                <span><strong>{watch_mins}p</strong> thời lượng</span>
                <span><strong>{esc(p.get("eventCount", 0))}</strong> sự kiện</span>
              </div>
              <div class="btn-row">{"".join(actions)}</div>
            </div>
            """
        )

    cooled_bits = []
    for c in session_mood.get("cooledCreators") or []:
        cooled_bits.append(render_badge(f"Hạ nhiệt kênh: {c}", "bad"))
    for t in session_mood.get("cooledTopics") or []:
        cooled_bits.append(render_badge(f"Hạ nhiệt chủ đề: {t}", "bad"))

    slot_badge_map = {
        "exploit": ("Bám gu", "accent"),
        "explore": ("Khám phá", "good"),
        "fresh": ("Mới nạp", "warn"),
    }
    top_rows = []
    for item in top_next:
        bd = item.get("breakdown") or {}
        slot_label, slot_tone = slot_badge_map.get(
            str(bd.get("slot") or "exploit"), ("Bám gu", "accent")
        )
        meta_line = (
            f"@{esc(item.get('creator'))} · {esc(item.get('platform'))} · "
            f"{esc(item.get('primaryTopicLabel') or 'Chưa phân loại')} · "
            f"{esc(item.get('qualityGrade') or '-')}"
        )
        top_rows.append(
            f"""
            <tr>
              <td class="mono">{esc(item.get("rank"))}</td>
              <td>
                <div class="cell-title">{esc(item.get("title"))}</div>
                <div class="muted small">{meta_line}</div>
              </td>
              <td>{render_badge(slot_label, slot_tone)}</td>
              <td class="mono strong">{esc(_fmt_score(bd.get("total")))}</td>
              <td class="mono">{esc(_fmt_score(bd.get("session")))}</td>
              <td class="mono">{esc(_fmt_score(bd.get("longTerm")))}</td>
              <td class="mono">{esc(_fmt_score(bd.get("prior"), signed=False))}</td>
              <td class="mono">{esc(_fmt_score(bd.get("freshness"), signed=False))}</td>
              <td class="mono">{esc(_fmt_score(bd.get("explore"), signed=False))}</td>
              <td class="mono neg">{esc(_fmt_score(-(float(bd.get("seenPenalty") or 0))))}</td>
              <td class="small">{esc(bd.get("reason"))}</td>
            </tr>
            """
        )

    event_labels = {
        "watch": ("Xem", "neutral"),
        "like": ("❤️ Thích", "good"),
        "unlike": ("Bỏ thích", "warn"),
        "save": ("🔖 Lưu", "accent"),
        "unsave": ("Bỏ lưu", "warn"),
        "details": ("Chi tiết", "neutral"),
    }
    event_rows = []
    for ev in recent_events:
        elabel, etone = event_labels.get(
            str(ev.get("eventType") or ""), (str(ev.get("eventType")), "neutral")
        )
        reward = float(ev.get("reward") or 0)
        rtone = "pos" if reward > 0 else ("neg" if reward < 0 else "")
        watch_text = "-"
        if ev.get("eventType") == "watch":
            pct = int(round(float(ev.get("watchRatio") or 0) * 100))
            dur = ev.get("durationSec")
            dur_str = f"/{float(dur):.0f}s" if dur else ""
            watch_text = f"{float(ev.get('watchSec') or 0):.1f}s{dur_str} ({pct}%)"
            if int(ev.get("replays") or 0) > 0:
                watch_text += f" · ↻{ev['replays']}"
        ev_sub = (
            f"@{esc(ev.get('creator') or '-')} · "
            f"{esc(ev.get('primaryTopicLabel') or ev.get('videoKey'))}"
        )
        event_rows.append(
            f"""
            <tr>
              <td class="mono small muted">{esc(str(ev.get("createdAt") or "")[11:19])}</td>
              <td>{render_badge(elabel, etone)}</td>
              <td>
                <div class="cell-title">{esc(ev.get("title") or ev.get("videoKey"))}</div>
                <div class="muted small">{ev_sub}</div>
              </td>
              <td class="mono small">{esc(watch_text)}</td>
              <td class="mono strong {rtone}">{esc(_fmt_score(reward))}</td>
            </tr>
            """
        )

    formula_line = (
        f"Công thức {esc(inspect.get('formulaVersion') or 'rub-reco-v1')}: "
        f"{weights.get('session')}·Session + {weights.get('longTerm')}·Long + "
        f"{weights.get('prior')}·Prior + {weights.get('freshness')}·Fresh + "
        f"{weights.get('explore')}·Explore − Seen"
    )
    sess_creators = _render_affinity_bars(
        session_mood.get("topCreators") or [], "Chưa có tương tác trong 2 giờ qua"
    )
    sess_topics = _render_affinity_bars(
        session_mood.get("topTopics") or [], "Chưa có chủ đề trong phiên"
    )
    cooled_html = (
        f'<div class="tag-wrap" style="margin-top:10px;">{"".join(cooled_bits)}</div>'
        if cooled_bits
        else ""
    )
    dur_lang_items = (long_aff.get("duration_bucket") or [])[:4] + (long_aff.get("language") or [])[
        :4
    ]
    dur_lang_bars = _render_affinity_bars(dur_lang_items, "Chưa đủ dữ liệu")
    top_empty = (
        '<tr><td colspan="11" class="muted">'
        "Bật rub-web (127.0.0.1:3220) để soi bảng xếp hạng realtime.</td></tr>"
    )
    ev_empty = (
        '<tr><td colspan="5" class="muted">'
        "Chưa có sự kiện nào — hãy lướt vài video trên rub-web rồi tải lại trang!</td></tr>"
    )

    return f"""
    <div class="callout info">
      <strong>Loại Profile 1 — Viewer Profile (Gợi ý feed rub-web):</strong>
      Lưu độc lập trong <code>rub_reco.sqlite3</code> theo <code>user_id</code>
      (sẵn sàng cắm vào hệ thống auth đa người dùng). Hành vi xem/tim/lưu trên
      <code>rub-web</code> chỉ cập nhật hồ sơ này, <strong>không làm nhiễu Discovery</strong>.
    </div>
    {status_notice}

    <section class="grid-2">
      <div class="panel">
        <div class="row">
          <h2>Danh sách Viewer Profiles ({len(profiles)})</h2>
          <span class="muted small">Đang soi: <strong>@{esc(selected_uid)}</strong></span>
        </div>
        <div class="stack">
          {"".join(profile_cards) or '<p class="muted">Chưa có hồ sơ nào.</p>'}
        </div>
      </div>

      <div class="panel">
        <h2>Tạo Profile Test mới</h2>
        <p class="muted small">
          Tạo nhiều <code>user_id</code> khác nhau (VD: <code>test-ai</code>,
          <code>test-music</code>) để test gu riêng mà không ảnh hưởng lịch sử chính.
        </p>
        <form method="post" action="/api/viewer/profiles/create" class="stack">
          <input type="hidden" name="csrf_token" value="{esc(CSRF_TOKEN)}">
          <label class="field">
            <span>Mã user_id (chữ thường, số, gạch ngang)</span>
            <input name="user_id" required
                   pattern="[a-z0-9][a-z0-9_-]{{0,47}}"
                   placeholder="vd: test-ai-coding">
          </label>
          <label class="field">
            <span>Tên hiển thị</span>
            <input name="display_name" required maxlength="80" placeholder="vd: Test gu AI & Tech">
          </label>
          <label class="field">
            <span>Ghi chú</span>
            <input name="description" maxlength="200" placeholder="Thử nghiệm phản ứng thuật toán">
          </label>
          <label class="check-row">
            <input type="checkbox" name="activate" value="1" checked>
            <span>Chuyển <code>rub-web</code> sang dùng luôn hồ sơ này</span>
          </label>
          <div><button type="submit" class="primary">Tạo hồ sơ test</button></div>
        </form>
      </div>
    </section>

    <section class="panel" style="margin-top:14px;">
      <div class="row">
        <h2>Bộ nhớ gu 2 tốc độ — @{esc(selected_uid)}</h2>
        <span class="mono small muted">{formula_line}</span>
      </div>
      <div class="grid-3" style="margin-top:12px;">
        <div class="subpanel">
          <h3>⚡ Session Mood ({esc(session_mood.get("eventCount", 0))} sự kiện gần nhất)</h3>
          <div class="subhead">Tác giả trong phiên</div>
          {sess_creators}
          <div class="subhead" style="margin-top:10px;">Chủ đề trong phiên</div>
          {sess_topics}
          {cooled_html}
        </div>
        <div class="subpanel">
          <h3>🧠 Long-term: Chủ đề & Tác giả</h3>
          <div class="subhead">Chủ đề (primary_topic)</div>
          {_render_affinity_bars(long_aff.get("primary_topic") or [], "Chưa có tín hiệu chủ đề")}
          <div class="subhead" style="margin-top:10px;">Tác giả (creator)</div>
          {_render_affinity_bars(long_aff.get("creator") or [], "Chưa có tín hiệu tác giả")}
        </div>
        <div class="subpanel">
          <h3>🏷 Long-term: Từ khóa, Thời lượng & Audio</h3>
          <div class="subhead">Từ khóa / Hashtag</div>
          {_render_affinity_bars(long_aff.get("keyword") or [], "Chưa có tín hiệu từ khóa")}
          <div class="subhead" style="margin-top:10px;">Nhóm thời lượng & Ngôn ngữ</div>
          {dur_lang_bars}
        </div>
      </div>
    </section>

    <section class="panel" style="margin-top:14px;">
      <div class="row">
        <h2>🔍 Soi Công Thức — Top {len(top_next)} video sắp gợi ý cho @{esc(selected_uid)}</h2>
        <span class="muted small">
          Trộn 70% Bám gu · 20% Khám phá · 10% Mới nạp · Giãn cách tác giả ≥ 4
        </span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Video</th>
              <th>Nhịp</th>
              <th>Tổng</th>
              <th>Session</th>
              <th>Long</th>
              <th>Prior</th>
              <th>Fresh</th>
              <th>Explore</th>
              <th>Seen</th>
              <th>Lý do chọn</th>
            </tr>
          </thead>
          <tbody>
            {"".join(top_rows) or top_empty}
          </tbody>
        </table>
      </div>
    </section>

    <section class="panel" style="margin-top:14px;">
      <h2>📜 Nhật ký tương tác gần đây ({len(recent_events)})</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Giờ</th>
              <th>Loại</th>
              <th>Video</th>
              <th>Xem / Lặp</th>
              <th>Thưởng R</th>
            </tr>
          </thead>
          <tbody>
            {"".join(event_rows) or ev_empty}
          </tbody>
        </table>
      </div>
    </section>
    """


def _render_warehouse_tab(state: dict[str, Any]) -> str:
    wh = state.get("warehouse") or {}
    disc = state.get("discovery") or {}
    supply_demand = state.get("supply_demand") or []

    cov_rows = []
    for c in wh.get("coverage") or []:
        pct = float(c.get("pct") or 0)
        tone = "pos" if pct >= 85 else ("warn" if pct >= 40 else "neg")
        bar_w = min(100, int(pct))
        cov_rows.append(
            f"""
            <div class="bar-row">
              <div class="bar-head">
                <span class="bar-label">{esc(c.get("label"))}</span>
                <span class="mono">{esc(c.get("count"))}/{esc(c.get("total"))} ({pct:.1f}%)</span>
              </div>
              <div class="bar-track">
                <div class="bar-fill {tone}" style="width:{bar_w}%"></div>
              </div>
            </div>
            """
        )

    topic_rows = "".join(
        f"""
        <tr>
          <td>
            <strong>{esc(t["label"])}</strong>
            <span class="muted small">{esc(t["big_label"])}</span>
          </td>
          <td class="mono">{esc(t["count"])}</td>
          <td class="mono">{esc(t["pct"])}%</td>
        </tr>
        """
        for t in (wh.get("top_topics") or [])
    )

    creator_rows = "".join(
        f'<tr><td class="mono">{esc(c["name"])}</td><td class="mono">{esc(c["count"])}</td></tr>'
        for c in (wh.get("top_creators") or [])
    )

    def _kv_badges(items: list[dict[str, Any]]) -> str:
        if not items:
            return '<span class="muted small">Chưa có dữ liệu</span>'
        return " ".join(
            render_badge(f"{item['name']}: {item['count']}", "neutral") for item in items
        )

    limits_html = ""
    if wh.get("platform_limits"):
        li = "".join(f"<li>{esc(item)}</li>" for item in wh["platform_limits"])
        limits_html = (
            '<div class="callout warn" style="margin-top:12px;">'
            "<strong>Các trường không thể phủ 100% do giới hạn nền tảng gốc:</strong>"
            f'<ul style="margin:6px 0 0 18px;padding:0;">{li}</ul></div>'
        )

    disc_stats = disc.get("stats") or {}
    disc_topics = (disc_stats.get("top_topics") or [])[:8] if isinstance(disc_stats, dict) else []
    disc_langs = (disc_stats.get("languages") or [])[:6] if isinstance(disc_stats, dict) else []
    disc_sources_list = []
    for src in (disc.get("sources") or [])[:15]:
        src_name = src.get("handle") or src.get("display_name") or src.get("canonical_id")
        src_tone = "good" if src.get("source_type") == "approved" else "neutral"
        src_badge = render_badge(str(src.get("source_type") or ""), src_tone)
        src_style = ((src.get("latest_assessment") or {}).get("style_summary") or "")[:90]
        disc_sources_list.append(
            f"""
        <tr>
          <td class="mono">{esc(src.get("platform") or "-")}</td>
          <td><strong>@{esc(src_name)}</strong></td>
          <td>{src_badge}</td>
          <td class="small muted">{esc(src_style)}</td>
        </tr>
        """
        )
    disc_sources_rows = "".join(disc_sources_list)

    disc_topic_badges = " ".join(
        render_badge(
            f"{t.get('topic') or t.get('label')}: {t.get('weight', t.get('count', ''))}",
            "accent",
        )
        for t in disc_topics
    )
    disc_lang_badges = " ".join(
        render_badge(f"lang:{lang.get('language') or lang.get('code')}", "neutral")
        for lang in disc_langs
    )
    if not disc.get("ok"):
        disc_body_html = (
            '<div class="callout warn" style="margin-top:10px;">'
            f"Không kết nối được Cloud Discovery API: {esc(disc.get('error'))}</div>"
        )
    else:
        disc_rev_text = (
            f"Revision: built {esc(disc.get('built_revision'))} / "
            f"source {esc(disc.get('source_revision'))} · "
            f"Cập nhật: {esc(disc.get('updated_at') or '-')}"
        )
        disc_empty = (
            '<tr><td colspan="4" class="muted">'
            "Chưa có nguồn kênh trong User_Taste_Sources.</td></tr>"
        )
        disc_body_html = f"""
      <p class="muted small">{disc_rev_text}</p>
      <div class="tag-wrap" style="margin-bottom:10px;">
        {disc_topic_badges} {disc_lang_badges}
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>Nền tảng</th><th>Kênh nguồn</th><th>Trạng thái</th><th>Phong cách</th></tr>
          </thead>
          <tbody>{disc_sources_rows or disc_empty}</tbody>
        </table>
      </div>
      """

    sd_row_list = []
    for row in supply_demand:
        d_cls = "pos" if row["demand_score"] > 0 else ("neg" if row["demand_score"] < 0 else "")
        sig_str = str(row["signal"])
        sig_tone = (
            "warn" if "săn thêm" in sig_str else ("good" if "Gu mạnh" in sig_str else "neutral")
        )
        pos_neg = f"{esc(row['demand_positives'])}+ / {esc(row['demand_negatives'])}-"
        sd_row_list.append(
            f"""
        <tr>
          <td><strong>{esc(row["label"])}</strong></td>
          <td class="mono">{esc(row["supply_count"])} ({esc(row["supply_pct"])}%)</td>
          <td class="mono {d_cls}">{esc(_fmt_score(row["demand_score"]))}</td>
          <td class="mono small">{pos_neg}</td>
          <td>{render_badge(sig_str, sig_tone)}</td>
        </tr>
        """
        )
    sd_rows = "".join(sd_row_list)

    return f"""
    <div class="callout info">
      <strong>Loại Profile 2 — Warehouse &amp; Discovery Profile (Quản trị nguồn cung kho):</strong>
      Đại diện cho kho video đang sở hữu (<code>warehouse.sqlite3</code>) và hồ sơ săn kênh mới
      (<code>User_Taste_Sources</code> trên D1). Hoàn toàn tách biệt với hành vi lướt của từng
      Viewer trên <code>rub-web</code>.
    </div>

    <section class="grid">
      <div class="panel">
        <div class="muted">Tổng video trong kho</div>
        <div class="metric">{esc(wh.get("total_videos", 0))}</div>
        <div class="muted small">{esc(wh.get("distinct_creators", 0))} kênh nguồn khác nhau</div>
      </div>
      <div class="panel">
        <div class="muted">Đã phân loại AI</div>
        <div class="metric">{esc(wh.get("classified_count", 0))}</div>
        <div class="muted small">auto_v3: {esc(wh.get("auto_v3_count", 0))} · auto_v2: {
        esc(wh.get("auto_v2_count", 0))
    }</div>
      </div>
      <div class="panel">
        <div class="muted">Chưa phân loại / Chờ ASR</div>
        <div class="metric">{esc(wh.get("unclassified_count", 0))}</div>
        <div class="muted small">Đang chờ transcript: {esc(wh.get("pending_audio_count", 0))}</div>
      </div>
      <div class="panel">
        <div class="muted">Discovery Taste Profile</div>
        <div class="metric">{esc(disc.get("source_account_count", 0))} kênh</div>
        <div class="muted small">
          {
        render_badge("Cần rebuild", "warn")
        if disc.get("needs_rebuild")
        else (
            render_badge("Đã đồng bộ", "good")
            if disc.get("ok")
            else render_badge("Cloud offline", "bad")
        )
    }
          · 👎 Bỏ: {esc(disc.get("dismissed_count", 0))}
        </div>
      </div>
    </section>

    <section class="grid-2" style="margin-top:14px;">
      <div class="panel">
        <h2>Độ phủ siêu dữ liệu kho (Warehouse Coverage)</h2>
        <div class="stack">{"".join(cov_rows)}</div>
        {limits_html}
      </div>

      <div class="panel">
        <h2>Phân bổ kho theo Nền tảng, Hạng &amp; Định dạng</h2>
        <div class="subhead">Nền tảng</div>
        <div class="tag-wrap">{_kv_badges(wh.get("by_platform") or [])}</div>
        <div class="subhead" style="margin-top:12px;">Hạng chất lượng (Quality Grade)</div>
        <div class="tag-wrap">{_kv_badges(wh.get("by_grade") or [])}</div>
        <div class="subhead" style="margin-top:12px;">Loại âm thanh (Audio Type)</div>
        <div class="tag-wrap">{_kv_badges(wh.get("by_audio_type") or [])}</div>
        <div class="subhead" style="margin-top:12px;">
          Định dạng nội dung (Content Format · auto_v3)
        </div>
        <div class="tag-wrap">{_kv_badges(wh.get("by_format") or [])}</div>
      </div>
    </section>

    <section class="grid-2" style="margin-top:14px;">
      <div class="panel">
        <h2>Top Chủ đề trong kho</h2>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Chủ đề</th><th>Số video</th><th>Tỷ trọng</th></tr></thead>
            <tbody>{
        topic_rows or '<tr><td colspan="3" class="muted">Chưa có video phân loại.</td></tr>'
    }</tbody>
          </table>
        </div>
      </div>

      <div class="panel">
        <h2>Top Kênh trong kho</h2>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Kênh</th><th>Số video</th></tr></thead>
            <tbody>{
        creator_rows or '<tr><td colspan="2" class="muted">Chưa có dữ liệu.</td></tr>'
    }</tbody>
          </table>
        </div>
      </div>
    </section>

    <section class="panel" style="margin-top:14px;">
      <div class="row">
        <h2>⚖️ Đối chiếu Supply (Kho) vs Demand (Viewer rub-web)</h2>
        <span class="muted small">Góc nhìn quản trị — không tự động trộn 2 hồ sơ</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Chủ đề</th>
              <th>Nguồn cung trong kho</th>
              <th>Điểm gu Viewer</th>
              <th>Tín hiệu (+/-)</th>
              <th>Gợi ý quản trị</th>
            </tr>
          </thead>
          <tbody>
            {sd_rows or '<tr><td colspan="5" class="muted">Chưa có dữ liệu đối chiếu.</td></tr>'}
          </tbody>
        </table>
      </div>
    </section>

    <section class="panel" style="margin-top:14px;">
      <div class="row">
        <h2>🧭 Discovery Taste Profile (Quản trị săn kênh mới)</h2>
        <form method="post" action="/api/discovery/rebuild" class="inline-form">
          <input type="hidden" name="csrf_token" value="{esc(CSRF_TOKEN)}">
          <button type="submit" class="small">Sync / Rebuild Discovery Profile</button>
        </form>
      </div>
      {disc_body_html}
    </section>
    """


def _render_ops_tab(state: dict[str, Any]) -> str:
    totals = state["local"]["totals"]
    cloud = state["cloud"]
    profile = state["profile"]
    viewer = state.get("viewer") or {}
    runs = state["local"]["runs"][:12]
    sent_items = state["local"]["sent_items"][:30]
    failed_items = state["local"]["failed_items"][:20]
    profile_badge = (
        render_badge("Profile open", "good")
        if profile["running"]
        else render_badge("Profile closed")
    )
    platform_text = (
        ", ".join(f"{key}: {value}" for key, value in sorted(cloud["by_platform"].items()))
        or "none"
    )
    html_runs = "\n".join(
        f"""
        <tr>
          <td>{esc(run["run_id"])}</td>
          <td>{esc(run["crawl_items"])}</td>
          <td>{esc(run["sent"])}</td>
          <td>{esc(run["failed"])}</td>
          <td>{esc(run["timeouts"])}</td>
          <td>{esc(run["history"])}</td>
        </tr>
        """
        for run in runs
    )
    html_sent = "\n".join(
        f"""
        <tr>
          <td>{esc(item.get("video_id"))}</td>
          <td>{esc(item.get("topic_name"))}</td>
          <td>{esc(item.get("thread_id"))}</td>
          <td>{esc(", ".join(str(mid) for mid in item.get("telegram_message_ids", [])))}</td>
          <td><a href="{esc(item.get("post_url"))}" target="_blank" rel="noreferrer">post</a></td>
        </tr>
        """
        for item in sent_items
    )
    html_failed = "\n".join(
        f"""
        <tr>
          <td>{esc(item.get("video_id"))}</td>
          <td>{esc(item.get("topic_name"))}</td>
          <td>{esc(item.get("error"))}</td>
        </tr>
        """
        for item in failed_items
    )

    return f"""
    <section class="grid">
      <div class="panel">
        <div class="muted">Sent videos (local runs)</div>
        <div class="metric">{esc(totals["sent_unique"])}</div>
        <div class="muted small">Unique IDs across {esc(len(state["local"]["runs"]))} runs</div>
      </div>
      <div class="panel">
        <div class="muted">Cloud targets</div>
        <div class="metric">{esc(cloud["targets"])}</div>
        <div class="muted small">{esc(platform_text)}</div>
      </div>
      <div class="panel">
        <div class="muted">Cloud sent history</div>
        <div class="metric">{esc(cloud["history"])}</div>
        <div class="muted small">{esc(cloud["error"] or "D1 Sent_History")}</div>
      </div>
      <div class="panel">
        <div class="muted">rub-web local server</div>
        <div class="metric">
          {
        render_badge("Online", "good") if viewer.get("online") else render_badge("Offline", "bad")
    }
        </div>
        <div class="muted small">
          {esc(rub_web_base_url())} · profile: {esc(viewer.get("activeUserId", "owner"))}
        </div>
      </div>

      <div class="panel span-2 stack">
        <div class="row">
          <h2>FeedControl Chrome Profile</h2>
          {profile_badge}
        </div>
        <div class="muted small">Path: <code>{esc(profile["path"])}</code></div>
        <div class="muted small">
          Cookies: {esc("yes" if profile["cookies"] else "no")} ·
          Login Data: {esc("yes" if profile["login_data"] else "no")}
        </div>
        <div class="btn-row">
          <form method="post" action="/api/profile/open" class="inline-form">
            <input type="hidden" name="csrf_token" value="{esc(CSRF_TOKEN)}">
            <button type="submit" class="primary">Open Profile</button>
          </form>
          <form method="post" action="/api/profile/close" class="inline-form">
            <input type="hidden" name="csrf_token" value="{esc(CSRF_TOKEN)}">
            <button type="submit">Close Profile</button>
          </form>
        </div>
      </div>

      <div class="panel span-2 stack">
        <h2>Recent Runs</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Run</th><th>Crawled</th><th>Sent</th><th>Failed</th><th>Timeout</th><th>History</th></tr>
            </thead>
            <tbody>{html_runs or '<tr><td colspan="6" class="muted">No runs yet</td></tr>'}</tbody>
          </table>
        </div>
      </div>

      <div class="panel span-4">
        <h2>Sent Videos (Latest 30)</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Video ID</th><th>Topic</th><th>Thread</th>
                <th>Telegram Msg IDs</th><th>Link</th>
              </tr>
            </thead>
            <tbody>{
        html_sent or '<tr><td colspan="5" class="muted">No sent records in local runs</td></tr>'
    }</tbody>
          </table>
        </div>
      </div>

      <div class="panel span-4">
        <h2>Failed Delivery Records ({esc(totals["failed_unique"])})</h2>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Video ID</th><th>Topic</th><th>Error</th></tr></thead>
            <tbody>{
        html_failed or '<tr><td colspan="3" class="muted">No failed delivery records</td></tr>'
    }</tbody>
          </table>
        </div>
      </div>
    </section>
    """


def render_dashboard(state: dict) -> str:
    cloud = state["cloud"]
    profile = state["profile"]
    viewer = state.get("viewer") or {}
    active_tab = state.get("active_tab") or "viewer"
    selected_uid = str(viewer.get("selectedUserId") or viewer.get("activeUserId") or "owner")
    flash = str(state.get("flash") or "").strip()

    cloud_badge = (
        render_badge("Cloud OK", "good") if cloud["ok"] else render_badge("Cloud offline", "bad")
    )
    rub_badge = (
        render_badge("rub-web OK", "good")
        if viewer.get("online")
        else render_badge("rub-web offline", "warn")
    )
    chrome_badge = (
        render_badge("Chrome open", "good") if profile["running"] else render_badge("Chrome closed")
    )

    if active_tab == "warehouse":
        body_html = _render_warehouse_tab(state)
    elif active_tab == "ops":
        body_html = _render_ops_tab(state)
    else:
        body_html = _render_viewer_tab(state)

    user_q = f"&user={urllib.parse.quote(selected_uid)}" if selected_uid else ""

    return f"""<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>FeedControl Control Center</title>
  <style>
    :root {{
      color-scheme: light;
      --bg: #f4f6f9;
      --panel: #ffffff;
      --subpanel: #f8fafc;
      --text: #111827;
      --muted: #64748b;
      --line: #e2e8f0;
      --good: #0f7a4f;
      --bad: #c62828;
      --warn: #b45309;
      --accent: #1d4ed8;
    }}
    * {{ box-sizing: border-box; }}
    body {{
      margin: 0;
      font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: var(--bg);
      color: var(--text);
    }}
    header {{
      background: var(--panel);
      border-bottom: 1px solid var(--line);
      position: sticky;
      top: 0;
      z-index: 10;
    }}
    .header-inner {{
      max-width: 1280px;
      margin: 0 auto;
      padding: 14px 20px 0;
    }}
    .header-top {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
      padding-bottom: 12px;
    }}
    .tabs {{
      display: flex;
      gap: 6px;
      overflow-x: auto;
    }}
    .tab {{
      text-decoration: none;
      color: var(--muted);
      font-weight: 600;
      padding: 9px 14px;
      border-bottom: 2px solid transparent;
      white-space: nowrap;
    }}
    .tab:hover {{ color: var(--text); }}
    .tab.active {{
      color: var(--accent);
      border-bottom-color: var(--accent);
    }}
    h1 {{ margin: 0; font-size: 19px; letter-spacing: -0.01em; }}
    h2 {{ margin: 0 0 10px; font-size: 15px; }}
    h3 {{ margin: 0 0 8px; font-size: 13.5px; }}
    main {{ max-width: 1280px; margin: 0 auto; padding: 18px 20px 36px; }}
    .grid {{ display: grid; gap: 14px; grid-template-columns: repeat(4, minmax(0, 1fr)); }}
    .grid-2 {{ display: grid; gap: 14px; grid-template-columns: repeat(2, minmax(0, 1fr)); }}
    .grid-3 {{ display: grid; gap: 14px; grid-template-columns: repeat(3, minmax(0, 1fr)); }}
    .panel {{
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 10px;
      padding: 15px;
    }}
    .subpanel {{
      background: var(--subpanel);
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 12px;
    }}
    .profile-card {{
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 11px 12px;
      background: var(--subpanel);
      display: grid;
      gap: 6px;
    }}
    .profile-card.selected {{
      border-color: var(--accent);
      background: #eff6ff;
    }}
    .metric {{ font-size: 26px; font-weight: 700; margin: 4px 0; }}
    .muted {{ color: var(--muted); }}
    .small {{ font-size: 12.5px; }}
    .mono {{ font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }}
    .strong {{ font-weight: 700; }}
    .pos {{ color: var(--good); }}
    .neg {{ color: var(--bad); }}
    .row {{
      display: flex; align-items: center; justify-content: space-between;
      gap: 10px; flex-wrap: wrap;
    }}
    .stack {{ display: grid; gap: 10px; }}
    .span-2 {{ grid-column: span 2; }}
    .span-4 {{ grid-column: span 4; }}
    .mini-stats {{ display: flex; gap: 12px; flex-wrap: wrap; font-size: 12.5px; }}
    .btn-row {{ display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }}
    .inline-form {{ display: inline; margin: 0; }}
    .tag-wrap {{ display: flex; gap: 6px; flex-wrap: wrap; }}
    .subhead {{
      font-size: 11.5px; font-weight: 700; text-transform: uppercase;
      letter-spacing: 0.04em; color: var(--muted); margin-bottom: 6px;
    }}
    .callout {{
      padding: 10px 13px;
      border-radius: 8px;
      font-size: 13px;
      margin-bottom: 14px;
      border: 1px solid var(--line);
    }}
    .callout.info {{ background: #eff6ff; border-color: #bfdbfe; color: #1e3a8a; }}
    .callout.warn {{ background: #fffbeb; border-color: #fde68a; color: #92400e; }}
    .callout.flash {{ background: #ecfdf5; border-color: #a7f3d0; color: #065f46; }}
    .badge {{
      display: inline-flex;
      align-items: center;
      min-height: 22px;
      padding: 2px 8px;
      border-radius: 999px;
      background: #e2e8f0;
      color: #334155;
      font-size: 11.5px;
      font-weight: 600;
      white-space: nowrap;
    }}
    .badge.good {{ background: #dcfce7; color: var(--good); }}
    .badge.bad {{ background: #fee2e2; color: var(--bad); }}
    .badge.warn {{ background: #fef3c7; color: var(--warn); }}
    .badge.accent {{ background: #dbeafe; color: var(--accent); }}
    button, .button {{
      appearance: none;
      border: 1px solid var(--line);
      background: #fff;
      color: var(--text);
      border-radius: 7px;
      padding: 7px 12px;
      font: 600 13px/1 inherit;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }}
    button.small, .button.small {{ padding: 5px 9px; font-size: 12px; }}
    button.primary, .button.primary {{
      background: var(--accent); border-color: var(--accent); color: #fff;
    }}
    button.danger {{ color: var(--bad); border-color: #fecaca; }}
    .field {{ display: grid; gap: 4px; font-size: 12.5px; font-weight: 600; }}
    .field input {{
      border: 1px solid var(--line);
      border-radius: 7px;
      padding: 7px 10px;
      font: 13.5px/1.3 inherit;
    }}
    .check-row {{ display: flex; align-items: center; gap: 8px; font-size: 13px; }}
    .bar-row {{ display: grid; gap: 3px; }}
    .bar-head {{ display: flex; justify-content: space-between; gap: 8px; font-size: 12.5px; }}
    .bar-label {{ overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 75%; }}
    .bar-track {{ height: 6px; background: #e2e8f0; border-radius: 999px; overflow: hidden; }}
    .bar-fill {{ height: 100%; border-radius: 999px; background: var(--accent); }}
    .bar-fill.pos {{ background: var(--good); }}
    .bar-fill.neg {{ background: var(--bad); }}
    .bar-fill.warn {{ background: #d97706; }}
    .table-wrap {{ overflow-x: auto; }}
    table {{ width: 100%; border-collapse: collapse; font-size: 13px; }}
    th, td {{
      text-align: left; padding: 8px 6px;
      border-bottom: 1px solid var(--line); vertical-align: top;
    }}
    th {{
      color: var(--muted); font-size: 11.5px; text-transform: uppercase;
      letter-spacing: 0.03em; white-space: nowrap;
    }}
    .cell-title {{ font-weight: 600; max-width: 340px; }}
    code {{ background: #eef2f7; padding: 1px 5px; border-radius: 4px; font-size: 12px; }}
    a {{ color: var(--accent); }}
    @media (max-width: 960px) {{
      .grid, .grid-2, .grid-3 {{ grid-template-columns: 1fr; }}
      .span-2, .span-4 {{ grid-column: span 1; }}
    }}
  </style>
</head>
<body>
  <header>
    <div class="header-inner">
      <div class="header-top">
        <div>
          <h1>FeedControl Control Center</h1>
          <div class="muted small">Local-only · Cập nhật {esc(state["generated_at"])}</div>
        </div>
        <div class="btn-row">
          {rub_badge}
          {cloud_badge}
          {chrome_badge}
          <a class="button small" href="https://rub.mexxai.com"
             target="_blank" rel="noreferrer">Mở rub-web ↗</a>
          <a class="button small" href="/?tab={esc(active_tab)}{user_q}">Làm mới</a>
        </div>
      </div>
      <nav class="tabs" aria-label="Phân khu quản trị">
        <a class="tab {"active" if active_tab == "viewer" else ""}"
           href="/?tab=viewer{user_q}">👤 Viewer Profiles (rub-web)</a>
        <a class="tab {"active" if active_tab == "warehouse" else ""}"
           href="/?tab=warehouse{user_q}">🗂 Warehouse &amp; Discovery</a>
        <a class="tab {"active" if active_tab == "ops" else ""}"
           href="/?tab=ops{user_q}">⚙️ Vận hành Runner</a>
      </nav>
    </div>
  </header>

  <main>
    {f'<div class="callout flash">{esc(flash)}</div>' if flash else ""}
    {body_html}
  </main>
</body>
</html>
"""


class DashboardHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args) -> None:
        return

    def send_json(self, payload: dict, status: int = 200) -> None:
        raw = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def send_html(self, body: str, status: int = 200) -> None:
        raw = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def redirect_to(self, location: str = "/") -> None:
        self.send_response(303)
        self.send_header("Location", location)
        self.end_headers()

    def redirect_home(self) -> None:
        self.redirect_to("/")

    def do_GET(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        params = urllib.parse.parse_qs(parsed.query)
        tab = (params.get("tab") or ["viewer"])[0]
        user_id = (params.get("user") or [""])[0].strip() or None
        flash = (params.get("flash") or [""])[0].strip()

        if parsed.path in {"/", "/index.html"}:
            self.send_html(
                render_dashboard(
                    dashboard_state(active_tab=tab, selected_user_id=user_id, flash=flash)
                )
            )
            return
        if parsed.path == "/api/state":
            self.send_json(dashboard_state(active_tab=tab, selected_user_id=user_id))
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
            close_chrome_profile()
            self.redirect_to(
                "/?tab=ops&flash=" + urllib.parse.quote("Đã đóng Chrome profile an toàn.")
            )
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
                msg = f"Không tạo được hồ sơ (rub-web offline?): {exc}"
            self.redirect_to(
                f"/?tab=viewer&user={urllib.parse.quote(uid)}&flash={urllib.parse.quote(msg)}"
            )
            return

        if parsed.path == "/api/viewer/profiles/activate":
            uid = form.get("user_id", "").strip().lower()
            try:
                _rub_internal_request("POST", "/api/internal/reco/active", {"userId": uid})
                msg = f"rub-web hiện đã chuyển sang hồ sơ @{uid}."
            except Exception as exc:
                msg = f"Không đổi được hồ sơ hoạt động: {exc}"
            self.redirect_to(
                f"/?tab=viewer&user={urllib.parse.quote(uid)}&flash={urllib.parse.quote(msg)}"
            )
            return

        if parsed.path == "/api/viewer/profiles/reset":
            uid = form.get("user_id", "").strip().lower()
            try:
                _rub_internal_request("POST", "/api/internal/reco/reset", {"userId": uid})
                msg = f"Đã reset toàn bộ lịch sử & gu của @{uid}."
            except Exception as exc:
                msg = f"Không reset được hồ sơ: {exc}"
            self.redirect_to(
                f"/?tab=viewer&user={urllib.parse.quote(uid)}&flash={urllib.parse.quote(msg)}"
            )
            return

        if parsed.path == "/api/viewer/profiles/delete":
            uid = form.get("user_id", "").strip().lower()
            try:
                _rub_internal_request("POST", "/api/internal/reco/delete", {"userId": uid})
                msg = f"Đã xóa hồ sơ test @{uid}."
            except Exception as exc:
                msg = f"Không xóa được hồ sơ: {exc}"
            self.redirect_to(f"/?tab=viewer&flash={urllib.parse.quote(msg)}")
            return

        if parsed.path == "/api/discovery/rebuild":
            try:
                result = taste_profile.sync_taste_profile_if_needed(
                    sync_cloud.api_request, data_dir=runner_data_dir()
                )
                msg = (
                    f"Đã rebuild Discovery Profile ({result.get('source_account_count', 0)} kênh)."
                    if result.get("rebuilt")
                    else f"Discovery Profile đã mới nhất ({result.get('reason', 'up_to_date')})."
                )
            except Exception as exc:
                msg = f"Không rebuild được Discovery Profile: {exc}"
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
    port = choose_port(args.host, args.port)
    server = ThreadingHTTPServer((args.host, port), DashboardHandler)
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
