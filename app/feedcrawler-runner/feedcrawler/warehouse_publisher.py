"""Minimalist Telegram publisher for unified Video Warehouse bundles routed by Big Topic."""

from __future__ import annotations

import asyncio
import html
import json
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from feedcrawler.delivery import (
    create_pyrogram_client,
    media_type_for_path,
    normalize_pyrogram_chat_id,
    pyrogram_call_with_retry,
    pyrogram_send_media_group_with_retry,
    pyrogram_send_single_media,
    required_env,
    telegram_message_ids_from_result,
)
from feedcrawler.video_classifier import load_runner_env, load_taxonomy
from feedcrawler.warehouse import (
    _apply_metadata_metrics,
    _load_manifest,
    _sync_manifest_to_db,
    _write_json_atomic,
    connect_db,
    init_warehouse,
    resolve_relpath,
    utc_now_iso,
)

# Canonical 26 Big Topics -> default Telegram Forum thread_id mapping for development group.
DEFAULT_BIG_TOPIC_THREADS: dict[str, int] = {
    "Education and languages": 711,
    "Technology and AI": 712,
    "Business and marketing": 713,
    "Finance and investment": 714,
    "Career and productivity": 715,
    "Relationships and psychology": 716,
    "Family and parenting": 717,
    "Health and fitness": 718,
    "Beauty and fashion": 719,
    "Food and cooking": 720,
    "Travel and culture": 721,
    "Home and lifestyle": 722,
    "Personal content": 723,
    "Automotive and mobility": 724,
    "Science and knowledge": 725,
    "News and society": 726,
    "Entertainment and pop culture": 727,
    "Gaming and esports": 728,
    "Sports": 729,
    "Arts and creative work": 730,
    "Pets and nature": 731,
    "Hobbies and collections": 732,
    "Shopping and product reviews": 733,
    "Professional and industry topics": 734,
    "Faith, values and personal growth": 735,
    "Mature and sensitive content": 736,
}

WAREHOUSE_PUBLISH_FIDELITY = "warehouse_v2"

PLATFORM_LABELS = {
    "tiktok": "TikTok",
    "youtube": "YouTube",
    "douyin": "Douyin",
    "bilibili": "Bilibili",
}

MUSIC_SUBTYPE_LABELS = {
    "music_performance": "dance/music",
    "text_overlay_music": "text+music",
    "visual_montage": "montage",
    "pure_music": "pure music",
}


def format_compact_number(value: int | float | None) -> str:
    if value is None:
        return ""
    num = float(value)
    if num >= 1_000_000:
        return f"{num / 1_000_000:.1f}M".replace(".0M", "M")
    if num >= 1_000:
        return f"{num / 1_000:.1f}K".replace(".0K", "K")
    return str(int(round(num)))


def format_duration(seconds: float | None) -> str:
    if not seconds or seconds <= 0:
        return ""
    total = int(round(float(seconds)))
    mins, secs = divmod(total, 60)
    hours, mins = divmod(mins, 60)
    if hours > 0:
        return f"{hours}:{mins:02d}:{secs:02d}"
    return f"{mins}:{secs:02d}"


def resolve_big_topic_and_thread(
    primary_topic: str | None,
    taxonomy_topics: dict[str, dict[str, Any]],
    thread_map: dict[str, int] | None = None,
) -> tuple[str | None, int | None]:
    threads = thread_map or DEFAULT_BIG_TOPIC_THREADS
    topic = (primary_topic or "").strip()
    meta = taxonomy_topics.get(topic)
    big = meta.get("big_topic") if isinstance(meta, dict) else None
    if not big and topic.startswith("education."):
        big = "Education and languages"
    if not big and topic.startswith("technology."):
        big = "Technology and AI"
    if not big:
        return None, None
    return big, threads.get(big)


def _format_lang_badge(row: dict[str, Any]) -> str:
    audio_type = str(row.get("audio_type") or "")
    if audio_type == "music_only":
        sub = MUSIC_SUBTYPE_LABELS.get(str(row.get("music_subtype") or ""), "music only")
        on_screen = _load_json_list(row.get("on_screen_languages_json"))
        suffix = f" · text:{'/'.join(on_screen)}" if on_screen else ""
        return f"🎵 {sub}{suffix}"

    inst = row.get("instruction_language")
    tgt = row.get("target_language")
    langs = _load_json_list(row.get("languages_json"))
    if inst and tgt and inst != tgt:
        lang_str = f"{inst}→{tgt}"
    elif langs:
        lang_str = "/".join(langs)
    elif row.get("video_language"):
        lang_str = str(row["video_language"])
    else:
        lang_str = ""

    icon = "🔇" if audio_type == "silent" else "🎤"
    return f"<code>{html.escape(lang_str)}</code> · {icon}" if lang_str else icon


def _load_json_list(raw: Any) -> list[str]:
    if isinstance(raw, list):
        return [str(x) for x in raw if str(x).strip()]
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, list):
                return [str(x) for x in parsed if str(x).strip()]
        except Exception:
            pass
    return []


def _load_summary(root: Path, manifest: dict[str, Any]) -> str:
    assessments = manifest.get("assessments") or []
    for asmt in reversed(assessments):
        rel = asmt.get("relpath")
        if not rel:
            continue
        try:
            data = json.loads(resolve_relpath(root, rel).read_text(encoding="utf-8"))
        except Exception:
            continue
        summary = str(data.get("summary") or data.get("summary_vi") or "").strip()
        if summary:
            return summary
    return ""


def format_warehouse_caption(
    row: dict[str, Any],
    manifest: dict[str, Any],
    taxonomy_topics: dict[str, dict[str, Any]],
    root: Path,
) -> str:
    grade = str(row.get("quality_grade") or "?").strip()
    content_raw = row.get("content_score")
    if content_raw is None:
        content_raw = row.get("quality_score")
    selection_raw = row.get("selection_score")
    engagement_raw = row.get("engagement_score")

    headline_raw = selection_raw if selection_raw is not None else content_raw
    headline_str = f"{int(round(float(headline_raw)))}" if headline_raw is not None else "-"
    score_badge = f"<b>[{html.escape(grade)} · {headline_str}]</b>"
    if content_raw is not None and engagement_raw is not None:
        content_str = f"{int(round(float(content_raw)))}"
        eng_str = f"{int(round(float(engagement_raw)))}"
        score_badge = f"{score_badge} (Content {content_str} · Eng {eng_str})"
    elif content_raw is not None:
        content_str = f"{int(round(float(content_raw)))}"
        score_badge = f"{score_badge} (Content {content_str})"

    primary_topic = str(row.get("primary_topic") or "").strip()
    topic_meta = taxonomy_topics.get(primary_topic) or {}
    topic_label = str(topic_meta.get("label") or primary_topic or "Uncategorized")

    header_parts = [score_badge, html.escape(topic_label)]
    badge = _format_lang_badge(row)
    if badge:
        header_parts.append(badge)
    lines = [" · ".join(header_parts)]

    summary = _load_summary(root, manifest) or str(row.get("title") or "").strip()
    if summary:
        if len(summary) > 220:
            trimmed = summary[:220].rsplit(" ", 1)[0].rstrip(" ,.;:–-")
            summary = (trimmed or summary[:217].rstrip()) + "..."
        lines.append(html.escape(summary))

    labels = _load_json_list(row.get("labels_json"))
    if labels:
        tags = " ".join(f"#{lbl.replace('-', '_').replace('.', '_')}" for lbl in labels[:3])
        lines.append(tags)

    stat_items: list[str] = []
    for key, icon in (
        ("views", "👁"),
        ("likes", "❤️"),
        ("saves", "🔖"),
        ("comments", "💬"),
        ("shares", "↗"),
    ):
        val = row.get(key)
        if val is not None:
            stat_items.append(f"{icon} {format_compact_number(val)}")
    if stat_items:
        lines.append(" · ".join(stat_items))

    footer: list[str] = []
    plat_name = PLATFORM_LABELS.get(
        str(row.get("platform") or ""), str(row.get("platform") or "Link")
    )
    post_url = str(row.get("post_url") or manifest.get("post_url") or "").strip()
    if post_url:
        footer.append(
            f'🔗 <a href="{html.escape(post_url, quote=True)}">{html.escape(plat_name)}</a>'
        )
    else:
        footer.append(f"🔗 {html.escape(plat_name)}")

    handle = str(row.get("account_handle") or manifest.get("account_handle") or "").strip()
    profile_url = str(row.get("profile_url") or manifest.get("profile_url") or "").strip()
    if handle:
        disp = handle if handle.startswith("@") else f"@{handle}"
        if profile_url:
            footer.append(
                f'<a href="{html.escape(profile_url, quote=True)}">{html.escape(disp)}</a>'
            )
        else:
            footer.append(html.escape(disp))

    dur = format_duration(row.get("duration_sec"))
    if dur:
        footer.append(f"⏱ {dur}")

    pub = str(row.get("published_at") or "").strip()
    if pub:
        footer.append(f"📅 {html.escape(pub[:10])}")

    lines.append(" · ".join(footer))

    caption = "\n".join(lines)
    if len(caption) > 1000:
        caption = caption[:997] + "..."
    return caption


def select_publish_candidates(
    root: Path,
    *,
    force: bool = False,
    only_unsent: bool = False,
    video_keys: list[str] | None = None,
    limit: int | None = None,
    thread_map: dict[str, int] | None = None,
) -> list[dict[str, Any]]:
    taxonomy_topics, _ = load_taxonomy()
    candidates: list[dict[str, Any]] = []
    with connect_db(root) as conn:
        if video_keys:
            placeholders = ",".join("?" for _ in video_keys)
            rows = conn.execute(
                f"SELECT * FROM videos WHERE video_key IN ({placeholders}) ORDER BY video_key",
                tuple(video_keys),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT * FROM videos
                WHERE source_status != 'corrupt_media'
                ORDER BY
                  CASE WHEN audio_type = 'music_only' THEN 1 ELSE 0 END ASC,
                  primary_topic ASC NULLS LAST,
                  COALESCE(selection_score, quality_score) DESC NULLS LAST,
                  video_key ASC
                """
            ).fetchall()

        for raw_row in rows:
            row = dict(raw_row)
            vk = row["video_key"]
            media_rows = conn.execute(
                "SELECT role, relpath, size_bytes FROM assets "
                "WHERE video_key = ? AND role IN ('video','image') ORDER BY relpath",
                (vk,),
            ).fetchall()
            if not media_rows:
                continue
            media_paths = [resolve_relpath(root, mr["relpath"]) for mr in media_rows]
            media_paths = [p for p in media_paths if p.is_file()]
            if not media_paths:
                continue

            if not force:
                if only_unsent:
                    has_any = conn.execute(
                        "SELECT 1 FROM telegram_replicas WHERE video_key = ? LIMIT 1",
                        (vk,),
                    ).fetchone()
                    if has_any:
                        continue
                else:
                    has_v2 = conn.execute(
                        "SELECT 1 FROM telegram_replicas "
                        "WHERE video_key = ? AND fidelity = ? LIMIT 1",
                        (vk, WAREHOUSE_PUBLISH_FIDELITY),
                    ).fetchone()
                    if has_v2:
                        continue

            big_topic, thread_id = resolve_big_topic_and_thread(
                row.get("primary_topic"), taxonomy_topics, thread_map=thread_map
            )
            if not thread_id:
                continue

            bundle_dir = resolve_relpath(root, row["bundle_relpath"])
            manifest = _load_manifest(bundle_dir)
            caption = format_warehouse_caption(row, manifest, taxonomy_topics, root)
            candidates.append(
                {
                    "video_key": vk,
                    "big_topic": big_topic,
                    "thread_id": thread_id,
                    "media_paths": media_paths,
                    "caption": caption,
                    "bundle_dir": bundle_dir,
                    "size_bytes": sum(int(mr["size_bytes"]) for mr in media_rows),
                }
            )
            if limit is not None and len(candidates) >= limit:
                break
    return candidates


def _record_published_replica(
    root: Path,
    bundle_dir: Path,
    *,
    thread_id: int,
    message_ids: list[int],
) -> None:
    manifest = _load_manifest(bundle_dir)
    if not manifest:
        return
    now = utc_now_iso()
    replicas = manifest.setdefault("telegram_replicas", [])
    replicas.append(
        {
            "profile_url": manifest.get("profile_url"),
            "thread_id": int(thread_id),
            "telegram_message_ids": [int(m) for m in message_ids],
            "fidelity": WAREHOUSE_PUBLISH_FIDELITY,
            "recorded_at": now,
        }
    )
    manifest["updated_at"] = now
    with connect_db(root) as conn:
        _sync_manifest_to_db(conn, root, manifest)
    _write_json_atomic(bundle_dir / "manifest.json", manifest)


async def _send_candidate_with_pyrogram(
    client, chat_id: int | str, item: dict[str, Any]
) -> list[int]:
    media_paths: list[Path] = item["media_paths"][:10]
    thread_id = int(item["thread_id"])
    caption = item["caption"]
    album_paths = [p for p in media_paths if media_type_for_path(p) in {"image", "video"}]
    if len(album_paths) >= 2:
        result = await pyrogram_send_media_group_with_retry(
            client, chat_id, thread_id, album_paths, caption
        )
        return telegram_message_ids_from_result(result)
    result = await pyrogram_send_single_media(client, chat_id, thread_id, media_paths[0], caption)
    return telegram_message_ids_from_result(result)


def publish_warehouse_to_telegram(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    *,
    dry_run: bool = False,
    force: bool = False,
    only_unsent: bool = False,
    limit: int | None = None,
    video_keys: list[str] | None = None,
    delay_seconds: float = 1.2,
    item_timeout_seconds: int = 1200,
) -> dict[str, Any]:
    load_runner_env()
    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_dir)
    candidates = select_publish_candidates(
        root,
        force=force,
        only_unsent=only_unsent,
        video_keys=video_keys,
        limit=limit,
    )
    if dry_run:
        return {
            "dry_run": True,
            "selected": len(candidates),
            "total_bytes": sum(c["size_bytes"] for c in candidates),
            "sample": [
                {
                    "video_key": c["video_key"],
                    "big_topic": c["big_topic"],
                    "thread_id": c["thread_id"],
                    "media_count": len(c["media_paths"]),
                    "caption": c["caption"],
                }
                for c in candidates[:3]
            ],
        }

    if not candidates:
        return {"dry_run": False, "selected": 0, "sent": 0, "failed": []}

    chat_id = normalize_pyrogram_chat_id(required_env("GROUP_CHAT_ID"))
    sent_count = 0
    failed: list[dict[str, Any]] = []

    async def _runner():
        nonlocal sent_count
        client = create_pyrogram_client()
        async with client:
            for idx, item in enumerate(candidates, start=1):
                vk = item["video_key"]
                tid = item["thread_id"]
                mb = item["size_bytes"] / (1024 * 1024)
                try:
                    msg_ids = await asyncio.wait_for(
                        _send_candidate_with_pyrogram(client, chat_id, item),
                        timeout=item_timeout_seconds,
                    )
                    _record_published_replica(
                        root,
                        item["bundle_dir"],
                        thread_id=tid,
                        message_ids=msg_ids,
                    )
                    sent_count += 1
                    print(
                        f"[{idx}/{len(candidates)}] OK {vk} ({mb:.1f} MB) -> "
                        f"thread {tid} ({item['big_topic']}) msgs={msg_ids}",
                        file=sys.stderr,
                        flush=True,
                    )
                except Exception as exc:
                    failed.append({"video_key": vk, "thread_id": tid, "error": str(exc)[:240]})
                    print(
                        f"[{idx}/{len(candidates)}] FAIL {vk} -> thread {tid}: {exc}",
                        file=sys.stderr,
                        flush=True,
                    )
                if delay_seconds > 0 and idx < len(candidates):
                    await asyncio.sleep(delay_seconds)

    asyncio.run(_runner())
    return {
        "dry_run": False,
        "selected": len(candidates),
        "sent": sent_count,
        "failed": failed,
    }


def _fetch_youtube_metrics_ytdlp(post_url: str) -> dict[str, Any]:
    yt_dlp_bin = Path(sys.executable).parent / "yt-dlp"
    cmd = [
        str(yt_dlp_bin) if yt_dlp_bin.is_file() else "yt-dlp",
        "--ignore-config",
        "--no-warnings",
        "--skip-download",
        "--dump-single-json",
        post_url,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=45, check=False)
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or f"yt-dlp exited {proc.returncode}").strip()[:200])
    info = json.loads(proc.stdout)
    published_at = None
    if info.get("timestamp") is not None:
        try:
            published_at = (
                datetime.fromtimestamp(int(info["timestamp"]), tz=UTC)
                .isoformat(timespec="seconds")
                .replace("+00:00", "Z")
            )
        except Exception:
            published_at = None
    if not published_at:
        ud = str(info.get("upload_date") or "").strip()
        if len(ud) == 8 and ud.isdigit():
            published_at = f"{ud[:4]}-{ud[4:6]}-{ud[6:8]}"
    return {
        "views": info.get("view_count"),
        "likes": info.get("like_count"),
        "saves": None,
        "comments": info.get("comment_count"),
        "shares": None,
        "published_at": published_at,
        "metrics_updated_at": utc_now_iso(),
    }


def fetch_missing_metrics_and_edit_captions(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    *,
    only_published: bool = True,
    edit_captions: bool = True,
    limit: int | None = None,
    delay_seconds: float = 0.6,
) -> dict[str, Any]:
    load_runner_env()
    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_dir)

    with connect_db(root) as conn:
        if only_published:
            rows = conn.execute(
                """
                SELECT DISTINCT
                  v.video_key, v.platform, v.post_id,
                  v.post_url, v.profile_url, v.bundle_relpath
                FROM videos v
                JOIN telegram_replicas r ON r.video_key = v.video_key AND r.fidelity = ?
                WHERE v.views IS NULL AND v.likes IS NULL
                ORDER BY v.platform, v.video_key
                """,
                (WAREHOUSE_PUBLISH_FIDELITY,),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT video_key, platform, post_id, post_url, profile_url, bundle_relpath
                FROM videos
                WHERE views IS NULL AND likes IS NULL AND source_status != 'corrupt_media'
                ORDER BY platform, video_key
                """
            ).fetchall()

    targets = [dict(r) for r in rows]
    if limit is not None:
        targets = targets[:limit]

    updated_keys: list[str] = []
    fetch_failed: list[dict[str, Any]] = []

    def _save_metrics(item: dict[str, Any], meta_info: dict[str, Any], source_tag: str) -> None:
        bundle_dir = resolve_relpath(root, item["bundle_relpath"])
        manifest = _load_manifest(bundle_dir)
        if not manifest:
            return
        now = utc_now_iso()
        _apply_metadata_metrics(manifest, meta_info, now, source=source_tag)
        manifest["updated_at"] = now
        with connect_db(root) as conn:
            _sync_manifest_to_db(conn, root, manifest)
        _write_json_atomic(bundle_dir / "manifest.json", manifest)

    # 1. Fetch YouTube metrics via yt-dlp
    yt_targets = [t for t in targets if t["platform"] == "youtube"]
    for idx, item in enumerate(yt_targets, start=1):
        vk = item["video_key"]
        url = item.get("post_url") or f"https://www.youtube.com/watch?v={item['post_id']}"
        try:
            meta = _fetch_youtube_metrics_ytdlp(url)
            _save_metrics(item, meta, "ytdlp_metrics_backfill")
            updated_keys.append(vk)
            print(
                f"[YT {idx}/{len(yt_targets)}] OK {vk} "
                f"views={meta.get('views')} likes={meta.get('likes')} "
                f"comments={meta.get('comments')}",
                file=sys.stderr,
                flush=True,
            )
        except Exception as exc:
            fetch_failed.append({"video_key": vk, "error": str(exc)[:220]})
            print(f"[YT {idx}/{len(yt_targets)}] FAIL {vk}: {exc}", file=sys.stderr, flush=True)

    # 2. Fetch TikTok metrics via a single DirectClient session (honoring Chrome Profile Rules)
    tk_targets = [t for t in targets if t["platform"] == "tiktok"]
    if tk_targets:
        from types import SimpleNamespace

        from feedcrawler.platforms.direct_api import DirectClient

        async def _fetch_tiktok_batch():
            client = DirectClient("tiktok", "https://www.tiktok.com/", SimpleNamespace())
            try:
                await client.open()
                for idx, item in enumerate(tk_targets, start=1):
                    vk = item["video_key"]
                    try:
                        content = await client.content(item["post_id"])
                        stats = content.stats
                        created_at = getattr(content, "created_at", None)
                        published_at = (
                            created_at.isoformat().replace("+00:00", "Z")
                            if created_at is not None and hasattr(created_at, "isoformat")
                            else None
                        )
                        meta = {
                            "views": stats.play_count,
                            "likes": stats.digg_count,
                            "saves": stats.collect_count,
                            "comments": stats.comment_count,
                            "shares": stats.share_count,
                            "published_at": published_at,
                            "metrics_updated_at": utc_now_iso(),
                        }
                        _save_metrics(item, meta, "direct_api_metrics_backfill")
                        updated_keys.append(vk)
                        print(
                            f"[TK {idx}/{len(tk_targets)}] OK {vk} "
                            f"views={meta['views']} likes={meta['likes']} "
                            f"saves={meta['saves']}",
                            file=sys.stderr,
                            flush=True,
                        )
                    except Exception as exc:
                        fetch_failed.append({"video_key": vk, "error": str(exc)[:220]})
                        print(
                            f"[TK {idx}/{len(tk_targets)}] FAIL {vk}: {exc}",
                            file=sys.stderr,
                            flush=True,
                        )
                    if delay_seconds > 0 and idx < len(tk_targets):
                        await asyncio.sleep(delay_seconds)
            finally:
                await client.close()

        asyncio.run(_fetch_tiktok_batch())

    caption_result = {"edited": 0, "unchanged": 0, "failed": []}
    if edit_captions and updated_keys:
        caption_result = edit_published_telegram_captions(
            warehouse_dir=root,
            video_keys=updated_keys,
            delay_seconds=0.8,
        )

    return {
        "selected": len(targets),
        "metrics_updated": len(updated_keys),
        "metrics_failed": fetch_failed,
        "caption_edit": caption_result,
    }


def edit_published_telegram_captions(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    *,
    video_keys: list[str] | None = None,
    limit: int | None = None,
    dry_run: bool = False,
    delay_seconds: float = 0.8,
) -> dict[str, Any]:
    load_runner_env()
    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_dir)
    taxonomy_topics, _ = load_taxonomy()

    with connect_db(root) as conn:
        if video_keys:
            placeholders = ",".join("?" for _ in video_keys)
            rows = conn.execute(
                f"""
                SELECT v.*, r.message_ids_json
                FROM videos v
                JOIN telegram_replicas r ON r.video_key = v.video_key AND r.fidelity = ?
                WHERE v.video_key IN ({placeholders})
                ORDER BY v.video_key
                """,
                (WAREHOUSE_PUBLISH_FIDELITY, *video_keys),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT v.*, r.message_ids_json
                FROM videos v
                JOIN telegram_replicas r ON r.video_key = v.video_key AND r.fidelity = ?
                ORDER BY v.video_key
                """,
                (WAREHOUSE_PUBLISH_FIDELITY,),
            ).fetchall()

    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in rows:
        row = dict(raw)
        vk = row["video_key"]
        if vk in seen:
            continue
        seen.add(vk)
        msg_ids = _load_json_list(row.get("message_ids_json"))
        if not msg_ids:
            continue
        bundle_dir = resolve_relpath(root, row["bundle_relpath"])
        manifest = _load_manifest(bundle_dir)
        caption = format_warehouse_caption(row, manifest, taxonomy_topics, root)
        items.append({"video_key": vk, "message_id": int(msg_ids[0]), "caption": caption})

    if limit is not None:
        items = items[:limit]

    if not items:
        return {"selected": 0, "edited": 0, "unchanged": 0, "failed": []}

    if dry_run:
        return {
            "dry_run": True,
            "selected": len(items),
            "preview": items[: min(5, len(items))],
        }

    chat_id = normalize_pyrogram_chat_id(required_env("GROUP_CHAT_ID"))
    edited = 0
    unchanged = 0
    failed: list[dict[str, Any]] = []

    async def _editor():
        nonlocal edited, unchanged
        from pyrogram.enums import ParseMode
        from pyrogram.errors import MessageNotModified

        client = create_pyrogram_client()
        async with client:
            for idx, item in enumerate(items, start=1):
                vk = item["video_key"]
                mid = item["message_id"]
                try:
                    await pyrogram_call_with_retry(
                        lambda m=mid, c=item["caption"]: client.edit_message_caption(
                            chat_id=chat_id,
                            message_id=m,
                            caption=c,
                            parse_mode=ParseMode.HTML,
                        )
                    )
                    edited += 1
                    print(
                        f"[EDIT {idx}/{len(items)}] OK {vk} msg={mid}", file=sys.stderr, flush=True
                    )
                except MessageNotModified:
                    unchanged += 1
                except Exception as exc:
                    failed.append({"video_key": vk, "message_id": mid, "error": str(exc)[:200]})
                    print(
                        f"[EDIT {idx}/{len(items)}] FAIL {vk} msg={mid}: {exc}",
                        file=sys.stderr,
                        flush=True,
                    )
                if delay_seconds > 0 and idx < len(items):
                    await asyncio.sleep(delay_seconds)

    asyncio.run(_editor())
    return {"selected": len(items), "edited": edited, "unchanged": unchanged, "failed": failed}
