"""Send 3-4 representative account sample posts (real media + AI notes) to private review chat."""

from __future__ import annotations

import asyncio
import html
import logging
import os
import re
import tempfile
from pathlib import Path
from typing import Any

from feedcrawler.account_deep_evidence import (
    IMAGE_EXTENSIONS,
    MAX_SAMPLE_ALBUM_FILES,
    VIDEO_EXTENSIONS,
    is_album_media_set,
    sample_reason_label,
)
from feedcrawler.delivery import (
    Bot,
    InputMediaPhoto,
    InputMediaVideo,
    convert_image_for_telegram,
    create_pyrogram_client,
    media_type_for_path,
    normalize_pyrogram_chat_id,
    optional_env,
    pyrogram_call_with_retry,
    telegram_call_with_retry,
    video_metadata_for_path,
)

try:
    from telegram.request import HTTPXRequest
except ModuleNotFoundError:
    HTTPXRequest = None

LOGGER = logging.getLogger(__name__)

BOT_API_MAX_UPLOAD_BYTES = 49 * 1024 * 1024
TELEGRAM_CAPTION_LIMIT = 1024
TELEGRAM_TEXT_LIMIT = 3900
DEFAULT_SAMPLE_SEND_TIMEOUT = 240
BOT_CONNECT_TIMEOUT = 60.0
BOT_READ_TIMEOUT = 180.0
BOT_WRITE_TIMEOUT = 180.0
BOT_MEDIA_WRITE_TIMEOUT = 180.0
BOT_POOL_TIMEOUT = 60.0


def sample_posts_send_enabled() -> bool:
    """Account-survey sample previews are independent of daily crawl TELEGRAM_SEND_ENABLED."""
    raw = os.environ.get("ACCOUNT_SAMPLE_SEND_ENABLED", "").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def format_compact_count(value: object) -> str | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
        return None
    if value >= 1_000_000:
        return f"{value / 1_000_000:.1f}".rstrip("0").rstrip(".") + "M"
    if value >= 1_000:
        return f"{value / 1_000:.1f}".rstrip("0").rstrip(".") + "K"
    return str(int(round(value)))


def format_duration_short(duration_ms: object) -> str | None:
    if (
        isinstance(duration_ms, bool)
        or not isinstance(duration_ms, (int, float))
        or duration_ms <= 0
    ):
        return None
    total_sec = max(1, int(round(duration_ms / 1000.0)))
    mins, secs = divmod(total_sec, 60)
    if mins >= 60:
        hours, mins = divmod(mins, 60)
        return f"{hours}h{mins:02d}m"
    if mins > 0:
        return f"{mins}m{secs:02d}s"
    return f"{secs}s"


def _account_title(account: dict[str, Any]) -> str:
    display = str(account.get("display_name") or "").strip()
    handle = str(account.get("handle") or "").strip().lstrip("@")
    if display and handle and display.lower() != handle.lower():
        return f"{display} (@{handle})"
    return display or (f"@{handle}" if handle else str(account.get("account_id") or "Account"))


def _format_post_stats(post: dict[str, Any]) -> str:
    bits: list[str] = []
    for key, label in (
        ("views", "Views"),
        ("likes", "Likes"),
        ("collects", "Saves"),
        ("comments", "Comments"),
        ("shares", "Shares"),
    ):
        formatted = format_compact_count(post.get(key))
        if formatted is not None:
            bits.append(f"{label}: {formatted}")
    dur = format_duration_short(post.get("duration_ms"))
    if dur:
        bits.append(dur)
    return " · ".join(bits)


def _clean_single_line(text: object, max_len: int) -> str:
    cleaned = re.sub(r"\s+", " ", str(text or "")).strip()
    if len(cleaned) <= max_len:
        return cleaned
    return cleaned[: max(1, max_len - 1)].rstrip() + "…"


def build_sample_post_caption(
    account: dict[str, Any],
    post: dict[str, Any],
    *,
    index: int,
    total: int,
    reason: str,
    ai_note: str | None = None,
    limit: int = TELEGRAM_CAPTION_LIMIT,
) -> str:
    """Build a compact HTML caption (<= limit chars) for a representative sample post."""
    title = html.escape(_account_title(account))
    reason_text = html.escape(sample_reason_label(reason))
    header = f"<b>🎬 Sample post {index}/{total} · {title}</b>\n<i>Criteria: {reason_text}</i>"

    footer_lines: list[str] = []
    stats = _format_post_stats(post)
    if stats:
        footer_lines.append(f"<b>Stats:</b> {html.escape(stats)}")
    low_q = _clean_single_line(post.get("_low_quality_warning"), 180)
    if low_q:
        footer_lines.append(f"<b>⚠️ Chất lượng (&lt; 720p):</b> {html.escape(low_q)}")
    post_url = str(post.get("post_url") or "").strip()
    if post_url:
        href = html.escape(post_url, quote=True)
        footer_lines.append(f'<b>Link:</b> <a href="{href}">View original post</a>')
    footer = "\n".join(footer_lines)

    note_clean = _clean_single_line(ai_note, 220) if ai_note else ""
    note_block = f"<b>💡 AI Note:</b> {html.escape(note_clean)}" if note_clean else ""

    raw_caption = _clean_single_line(post.get("caption"), 320)

    def _assemble(cap_text: str, note_str: str) -> str:
        sections = [header]
        if note_str:
            sections.append(note_str)
        if cap_text:
            sections.append(f"<b>Caption:</b> {html.escape(cap_text)}")
        if footer:
            sections.append(footer)
        return "\n\n".join(sections)

    assembled = _assemble(raw_caption, note_block)
    if len(assembled) <= limit:
        return assembled

    # Shrink caption first while preserving header, AI note, stats, and link.
    base_len = len(_assemble("", note_block))
    budget = limit - base_len - len("\n\n<b>Caption:</b> ") - 8
    if raw_caption and budget >= 24:
        trimmed = _clean_single_line(raw_caption, budget)
        while trimmed and len(_assemble(trimmed, note_block)) > limit:
            trimmed = (
                trimmed[: max(0, len(trimmed) - 20)].rstrip() + "…" if len(trimmed) > 25 else ""
            )
        assembled = _assemble(trimmed, note_block)
        if len(assembled) <= limit:
            return assembled

    assembled = _assemble("", note_block)
    if len(assembled) <= limit:
        return assembled

    # Final safety trim on AI note if header/link were unusually long.
    if note_clean:
        note_clean = _clean_single_line(note_clean, 100)
        assembled = _assemble("", f"<b>💡 AI Note:</b> {html.escape(note_clean)}")
        if len(assembled) <= limit:
            return assembled

    return _assemble("", "")[:limit]


async def _send_media_group_private(
    bot: Any,
    chat_id: str,
    paths: list[Path],
    caption: str,
) -> None:
    for attempt in range(4):
        files = []
        try:
            media = []
            for idx, path in enumerate(paths):
                file_obj = path.open("rb")
                files.append(file_obj)
                item_caption = caption if idx == 0 else None
                if media_type_for_path(path) == "image":
                    media.append(
                        InputMediaPhoto(
                            media=file_obj,
                            caption=item_caption,
                            parse_mode="HTML" if item_caption else None,
                        )
                    )
                else:
                    metadata = video_metadata_for_path(path)
                    media.append(
                        InputMediaVideo(
                            media=file_obj,
                            caption=item_caption,
                            parse_mode="HTML" if item_caption else None,
                            duration=metadata.get("duration"),
                            width=metadata.get("width"),
                            height=metadata.get("height"),
                        )
                    )
            await bot.send_media_group(
                chat_id=chat_id,
                media=media,
                read_timeout=180,
                write_timeout=180,
                connect_timeout=60,
            )
            return
        except Exception as error:
            retry_after = getattr(error, "retry_after", None)
            if retry_after is not None:
                await asyncio.sleep(int(retry_after) + 1)
                continue
            if attempt == 3:
                raise
            await asyncio.sleep(2 + attempt)
        finally:
            for file_obj in files:
                file_obj.close()


async def _send_video_via_pyrogram_private(chat_id: str, path: Path, caption: str) -> None:
    from pyrogram.enums import ParseMode

    client = create_pyrogram_client()
    target = normalize_pyrogram_chat_id(chat_id)
    metadata = video_metadata_for_path(path)
    async with client:
        await pyrogram_call_with_retry(
            lambda: client.send_video(
                chat_id=target,
                video=str(path),
                caption=caption,
                supports_streaming=True,
                duration=metadata.get("duration", 0),
                width=metadata.get("width", 0),
                height=metadata.get("height", 0),
                parse_mode=ParseMode.HTML,
            )
        )


async def _send_text_fallback_private(bot: Any, chat_id: str, text: str) -> None:
    await telegram_call_with_retry(
        lambda: bot.send_message(
            chat_id=chat_id,
            text=text[:TELEGRAM_TEXT_LIMIT],
            parse_mode="HTML",
            disable_web_page_preview=False,
            read_timeout=120,
            write_timeout=120,
            connect_timeout=60,
        )
    )


async def _send_single_sample_post(
    bot: Any,
    chat_id: str,
    media_paths: list[Path],
    caption: str,
) -> str:
    """Send one sample post (video, photo, photo album, or text fallback). Returns delivery mode."""
    existing = [p for p in media_paths if p.is_file() and p.stat().st_size > 0]
    videos = [p for p in existing if p.suffix.lower() in VIDEO_EXTENSIONS]
    images = [p for p in existing if p.suffix.lower() in IMAGE_EXTENSIONS]

    if videos and not is_album_media_set(images, videos):
        video_path = videos[0]
        file_size = video_path.stat().st_size
        if file_size <= BOT_API_MAX_UPLOAD_BYTES:
            metadata = video_metadata_for_path(video_path)
            await telegram_call_with_retry(
                lambda: bot.send_video(
                    chat_id=chat_id,
                    video=video_path,
                    caption=caption,
                    parse_mode="HTML",
                    supports_streaming=True,
                    duration=metadata.get("duration"),
                    width=metadata.get("width"),
                    height=metadata.get("height"),
                    read_timeout=180,
                    write_timeout=180,
                    connect_timeout=60,
                )
            )
            return "video_bot_api"
        if optional_env("TELEGRAM_API_ID") and optional_env("TELEGRAM_API_HASH"):
            await _send_video_via_pyrogram_private(chat_id, video_path, caption)
            return "video_mtproto"
        await _send_text_fallback_private(bot, chat_id, caption)
        return "text_fallback_large_video"

    if len(images) >= 2:
        with tempfile.TemporaryDirectory(prefix="feedcrawler-sample-photo-") as tmp_dir:
            tmp_root = Path(tmp_dir)
            batch = [
                convert_image_for_telegram(img, tmp_root, index=idx)
                for idx, img in enumerate(images[:MAX_SAMPLE_ALBUM_FILES])
            ]
            await _send_media_group_private(bot, chat_id, batch, caption)
        return "album_bot_api"

    if len(images) == 1:
        with tempfile.TemporaryDirectory(prefix="feedcrawler-sample-photo-") as tmp_dir:
            photo_path = convert_image_for_telegram(images[0], Path(tmp_dir), index=0)
            await telegram_call_with_retry(
                lambda: bot.send_photo(
                    chat_id=chat_id,
                    photo=photo_path,
                    caption=caption,
                    parse_mode="HTML",
                    read_timeout=180,
                    write_timeout=180,
                    connect_timeout=60,
                )
            )
        return "photo_bot_api"

    await _send_text_fallback_private(bot, chat_id, caption)
    return "text_fallback_no_media"


def _build_sample_bot(token: str) -> Any:
    if HTTPXRequest is not None:
        request = HTTPXRequest(
            connect_timeout=BOT_CONNECT_TIMEOUT,
            read_timeout=BOT_READ_TIMEOUT,
            write_timeout=BOT_WRITE_TIMEOUT,
            media_write_timeout=BOT_MEDIA_WRITE_TIMEOUT,
            pool_timeout=BOT_POOL_TIMEOUT,
        )
        try:
            return Bot(token, request=request)
        except TypeError:
            pass
    return Bot(token)


async def _open_sample_bot(token: str) -> Any:
    async def _enter() -> Any:
        candidate = _build_sample_bot(token)
        return await candidate.__aenter__()

    return await telegram_call_with_retry(_enter)


async def _deliver_sample_posts_async(
    chat_id: str,
    entries: list[dict[str, Any]],
    account: dict[str, Any],
    posts_by_id: dict[str, dict[str, Any]],
    sample_notes: dict[str, str],
) -> dict[str, int]:
    token = optional_env("BOT_TOKEN")
    if not token or Bot is None:
        return {"sent": 0, "failed": 0, "fallback_text": 0}

    total = len(entries)
    sent = 0
    failed = 0
    fallback_text = 0
    timeout_sec = DEFAULT_SAMPLE_SEND_TIMEOUT

    bot = await _open_sample_bot(token)
    try:
        for idx, entry in enumerate(entries, start=1):
            pid = str(entry.get("post_id") or "")
            post = posts_by_id.get(pid)
            if not post:
                continue
            reason = str(entry.get("reason") or "representative")
            ai_note = sample_notes.get(pid)
            caption = build_sample_post_caption(
                account,
                post,
                index=idx,
                total=total,
                reason=reason,
                ai_note=ai_note,
            )
            media_paths = [Path(str(raw)) for raw in (entry.get("media_paths") or []) if raw]
            try:
                mode = await asyncio.wait_for(
                    _send_single_sample_post(bot, chat_id, media_paths, caption),
                    timeout=timeout_sec,
                )
                sent += 1
                if mode.startswith("text_fallback"):
                    fallback_text += 1
            except Exception as exc:
                LOGGER.warning(
                    "Sample media send failed for post %s (%s); trying text fallback",
                    pid,
                    type(exc).__name__,
                )
                try:
                    await asyncio.wait_for(
                        _send_text_fallback_private(bot, chat_id, caption),
                        timeout=60,
                    )
                    sent += 1
                    fallback_text += 1
                except Exception as fallback_exc:
                    LOGGER.warning(
                        "Sample text fallback also failed for post %s (%s)",
                        pid,
                        type(fallback_exc).__name__,
                    )
                    failed += 1
    finally:
        try:
            await bot.__aexit__(None, None, None)
        except Exception as exc:
            LOGGER.warning("Sample bot shutdown failed (%s)", type(exc).__name__)

    return {"sent": sent, "failed": failed, "fallback_text": fallback_text}


def send_account_sample_posts(
    snapshot: dict[str, Any],
    assessment: dict[str, Any],
    *,
    chat_id: str,
    sample_notes: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Upload 3-4 representative posts for an evaluated account to the review chat."""
    target_chat = str(chat_id or "").strip()
    entries = list(snapshot.get("sample_media_posts") or [])[:5]
    if not target_chat or not entries or not sample_posts_send_enabled():
        return {"sent": 0, "failed": 0, "fallback_text": 0, "skipped": True}
    if not optional_env("BOT_TOKEN") or Bot is None:
        return {"sent": 0, "failed": 0, "fallback_text": 0, "skipped": True}

    posts_by_id: dict[str, dict[str, Any]] = {}
    for post in assessment.get("posts") or []:
        if isinstance(post, dict) and post.get("post_id"):
            posts_by_id[str(post["post_id"])] = post
    for post in snapshot.get("posts") or []:
        if isinstance(post, dict) and post.get("post_id"):
            posts_by_id.setdefault(str(post["post_id"]), post)

    account_info = {
        "display_name": assessment.get("display_name") or snapshot.get("display_name") or "",
        "handle": assessment.get("handle") or snapshot.get("handle") or "",
        "account_id": assessment.get("account_id") or snapshot.get("account_id") or "",
    }
    notes = {str(k): str(v) for k, v in (sample_notes or {}).items() if v}
    result = asyncio.run(
        _deliver_sample_posts_async(target_chat, entries, account_info, posts_by_id, notes)
    )
    return {**result, "skipped": False}
