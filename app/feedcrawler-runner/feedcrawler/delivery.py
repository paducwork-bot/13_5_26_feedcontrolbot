from __future__ import annotations

import argparse
import asyncio
import html
import json
import logging
import mimetypes
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

from feedcrawler.config import RUNNER_ROOT, runner_data_dir
from feedcrawler.paths import profile_key_from_url
from feedcrawler.runtime import safe_error_summary
from feedcrawler.sync_cloud import local_timestamp, required_env, sync_delivery_status, write_json

try:
    from telegram import Bot, InputMediaPhoto, InputMediaVideo
    from telegram.error import NetworkError, RetryAfter, TimedOut
except ModuleNotFoundError:
    Bot = None
    InputMediaPhoto = None
    InputMediaVideo = None

    class RetryAfter(Exception):
        retry_after = 0

    class TimedOut(Exception):
        pass

    class NetworkError(Exception):
        pass


PROJECT_DIR = RUNNER_ROOT
VIDEO_EXTENSIONS = {".mp4", ".mov", ".m4v", ".webm"}
IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
UNSUPPORTED_TELEGRAM_PHOTO_EXTENSIONS = {".webp", ".heic", ".heif", ".avif"}
AUDIO_EXTENSIONS = {".mp3", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".flac"}
MEDIA_EXTENSIONS = VIDEO_EXTENSIONS | IMAGE_EXTENSIONS
SYNC_RECORD_KEYS = {
    "video_id",
    "profile_url",
    "topic_name",
    "thread_id",
    "platform",
    "post_url",
    "status",
    "telegram_message_ids",
    "error",
}
NO_CONTENT_MARKERS = {
    "(no description)",
    "(no caption)",
    "(khong co mo ta)",
    "(khong co caption)",
    "(không có mô tả)",
    "(không có caption)",
}


def env_int(name: str, default: int) -> int:
    raw_value = os.environ.get(name, "").strip()
    if not raw_value:
        return default
    try:
        return int(raw_value)
    except ValueError:
        return default


def optional_env(name: str) -> str:
    return os.environ.get(name, "").strip()


def profile_name_from_url(profile_url: str) -> str:
    key = profile_key_from_url(profile_url)
    return key.lstrip("@") or "profile"


def html_link(url: str, label: str) -> str:
    href = html.escape((url or "").strip(), quote=True)
    text = html.escape((label or url or "").strip())
    return f'<a href="{href}">{text}</a>' if href and text else text


def normalize_message_content(content: str) -> str:
    text = (content or "").strip()
    if text.lower() in NO_CONTENT_MARKERS:
        return ""
    lines = [re.sub(r"[ \t]+", " ", line.strip()) for line in text.splitlines()]
    return "\n".join(line for line in lines if line).strip()


def build_stats_line(item: dict) -> str:
    labels = [
        ("views", "Views"),
        ("likes", "Likes"),
        ("comments", "Comments"),
        ("shares", "Shares"),
        ("saves", "Saves"),
    ]
    parts = []
    for key, label in labels:
        value = str(item.get(key) or "").strip()
        if value:
            parts.append(f"{label}: {html.escape(value)}")
    return " · ".join(parts)


def build_telegram_message(item: dict) -> str:
    title = normalize_message_content(item.get("title", ""))
    content = normalize_message_content(item.get("content", item.get("text", "")))
    sections = []

    content_lines = []
    if title:
        content_lines.append(html.escape(title))
    if content and content != title:
        if content_lines:
            content_lines.append("")
        content_lines.append(html.escape(content))
    if not content_lines:
        content_lines.append("(no accompanying content)")
    sections.append("<b>Content</b>\n" + "\n".join(content_lines).strip())

    stats_line = build_stats_line(item)
    if stats_line:
        sections.append("<b>Stats</b>\n" + stats_line)

    source_lines = []
    post_url = (item.get("post_url") or "").strip()
    if post_url:
        source_lines.append(f"Post: {html.escape(post_url)}")
    shared_post_url = (item.get("shared_post_url") or "").strip()
    if shared_post_url and shared_post_url != post_url:
        source_lines.append(f"Shared post: {html.escape(shared_post_url)}")
    profile_url = (item.get("profile_url") or "").strip()
    profile_name = (item.get("profile_name") or "").strip() or profile_name_from_url(profile_url)
    if profile_url:
        source_lines.append(f"Profile: {html_link(profile_url, profile_name)}")
    if source_lines:
        sections.append("<b>Source</b>\n" + "\n".join(source_lines))

    low_quality_warning = str(item.get("low_quality_warning") or "").strip()
    if low_quality_warning:
        from feedcrawler.media_quality import min_video_short_side

        threshold = min_video_short_side()
        sections.append(
            f"<b>⚠️ Chất lượng video (&lt; {threshold}p)</b>\n{html.escape(low_quality_warning)}"
        )

    return "\n\n".join(sections).strip()


def split_telegram_text(text: str, limit: int = 3900) -> list[str]:
    text = (text or "").strip()
    if not text:
        return []

    chunks = []
    remaining = text
    while len(remaining) > limit:
        split_at = remaining.rfind("\n", 0, limit)
        if split_at < 1:
            split_at = remaining.rfind(" ", 0, limit)
        if split_at < 1:
            split_at = limit
        chunks.append(remaining[:split_at].strip())
        remaining = remaining[split_at:].strip()
    if remaining:
        chunks.append(remaining)
    return chunks


def split_caption_and_messages(text: str) -> tuple[str, list[str]]:
    chunks = split_telegram_text(text, limit=1024)
    if not chunks:
        return "", []
    return chunks[0], split_telegram_text("\n\n".join(chunks[1:]), limit=3900)


def media_type_for_path(path: Path) -> str:
    if path.suffix.lower() in UNSUPPORTED_TELEGRAM_PHOTO_EXTENSIONS:
        return "image"
    mime_type = mimetypes.guess_type(path.name)[0] or ""
    if mime_type.startswith("image/"):
        return "image"
    if mime_type.startswith("video/"):
        return "video"
    return "document"


def _needs_telegram_photo_transcode(path: Path) -> bool:
    if path.suffix.lower() in UNSUPPORTED_TELEGRAM_PHOTO_EXTENSIONS:
        return True
    try:
        with path.open("rb") as stream:
            header = stream.read(16)
    except OSError:
        return False
    if len(header) >= 12 and header[:4] == b"RIFF" and header[8:12] == b"WEBP":
        return True
    if len(header) >= 12 and header[4:8] == b"ftyp":
        brand = header[8:12].lower()
        if brand in {b"avif", b"avis", b"heic", b"heix", b"mif1", b"msf1"}:
            return True
    return False


def convert_image_for_telegram(path: Path, temp_dir: Path, *, index: int = 0) -> Path:
    """Transcode WebP/HEIC/AVIF images to temporary JPEG for Telegram Photo APIs.

    Telegram MTProto (`send_photo`/`InputMediaPhoto`) rejects `.webp` with
    `400 PHOTO_EXT_INVALID`. Converting into `temp_dir` leaves original staging
    files intact for lossless local Video Warehouse retention.
    """
    if media_type_for_path(path) != "image" or not path.is_file():
        return path
    if not _needs_telegram_photo_transcode(path):
        return path

    temp_dir.mkdir(parents=True, exist_ok=True)
    target = temp_dir / f"{index:02d}_{path.stem}.jpg"

    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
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
                    str(path),
                    "-frames:v",
                    "1",
                    "-q:v",
                    "2",
                    str(target),
                ],
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
            if proc.returncode == 0 and target.is_file() and target.stat().st_size > 0:
                return target
        except (OSError, subprocess.TimeoutExpired):
            pass

    sips = shutil.which("sips")
    if sips:
        try:
            proc = subprocess.run(
                [
                    sips,
                    "-s",
                    "format",
                    "jpeg",
                    "-s",
                    "formatOptions",
                    "90",
                    str(path),
                    "--out",
                    str(target),
                ],
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
            if proc.returncode == 0 and target.is_file() and target.stat().st_size > 0:
                return target
        except (OSError, subprocess.TimeoutExpired):
            pass

    return path


def video_metadata_for_path(path: Path) -> dict[str, int]:
    if media_type_for_path(path) != "video" or not shutil.which("ffprobe"):
        return {}
    command = [
        "ffprobe",
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,duration:stream_tags=rotate:stream_side_data=rotation:format=duration",
        "-of",
        "json",
        str(path),
    ]
    try:
        completed = subprocess.run(
            command,
            text=True,
            capture_output=True,
            timeout=20,
            check=True,
        )
        payload = json.loads(completed.stdout or "{}")
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
        return {}

    streams = payload.get("streams") or []
    stream = streams[0] if streams else {}
    duration = stream.get("duration") or payload.get("format", {}).get("duration") or 0
    metadata = {
        "width": int(stream.get("width") or 0),
        "height": int(stream.get("height") or 0),
        "duration": int(round(float(duration))),
    }
    rotation = int(float(stream.get("tags", {}).get("rotate") or 0))
    for side_data in stream.get("side_data_list") or []:
        if "rotation" in side_data:
            rotation = int(float(side_data.get("rotation") or 0))
            break
    if abs(rotation) in {90, 270}:
        metadata["width"], metadata["height"] = metadata["height"], metadata["width"]
    return {key: value for key, value in metadata.items() if value > 0}


def telegram_message_ids_from_result(result) -> list[int]:
    if result is None:
        return []
    if isinstance(result, (list, tuple)):
        ids = []
        for item in result:
            ids.extend(telegram_message_ids_from_result(item))
        return ids

    for attribute in ("message_id", "id"):
        value = getattr(result, attribute, None)
        if value is None:
            continue
        try:
            return [int(value)]
        except (TypeError, ValueError):
            return []
    return []


def build_sync_record(
    item: dict,
    status: str,
    telegram_message_ids: list[int] | None = None,
    error: str = "",
) -> dict:
    return {
        "video_id": item["video_id"],
        "profile_url": item.get("profile_url", ""),
        "topic_name": item.get("topic_name", ""),
        "thread_id": int(item.get("thread_id") or 0),
        "platform": item.get("platform", ""),
        "post_url": item.get("post_url", ""),
        "status": status,
        "telegram_message_ids": telegram_message_ids or [],
        "error": error[:1000],
        "media_paths": list(item.get("media_paths") or []),
        "output_dir": item.get("output_dir", ""),
    }


def cloud_sync_record(record: dict) -> dict:
    return {key: record.get(key) for key in SYNC_RECORD_KEYS if key in record}


def media_required_for_item(item: dict) -> bool:
    platform = str(item.get("platform") or item.get("video_id", "").split(":", 1)[0]).lower()
    return platform in {"tiktok", "douyin", "youtube", "bilibili"}


def split_sendable_items(items: list[dict]) -> tuple[list[dict], list[dict]]:
    sendable = []
    failed = []
    for item in items:
        media_paths = [
            str(path).strip() for path in item.get("media_paths", []) if str(path).strip()
        ]
        if media_required_for_item(item) and (
            not media_paths
            or item.get("crawl_status") in {"failed_download", "downloading", "dry_run"}
        ):
            platform_key = str(item.get("platform") or item.get("video_id", "")).lower()
            if platform_key.startswith("youtube"):
                missing_media_error = "Missing or incomplete YouTube media; skipped Telegram send."
            elif platform_key.startswith("bilibili"):
                missing_media_error = "Missing or incomplete Bilibili media; skipped Telegram send."
            else:
                missing_media_error = (
                    "Missing or incomplete TikTok/Douyin media; skipped Telegram send."
                )
            failed.append(
                build_sync_record(
                    item,
                    "failed",
                    error=missing_media_error,
                )
            )
            continue
        sendable.append(item)
    return sendable, failed


async def telegram_call_with_retry(operation):
    for attempt in range(4):
        try:
            return await operation()
        except RetryAfter as error:
            if attempt == 3:
                raise
            await asyncio.sleep(int(error.retry_after) + 1)
        except (TimedOut, NetworkError):
            if attempt == 3:
                raise
            await asyncio.sleep(2 + attempt)


async def send_text_chunks(bot: Bot, chat_id: str, thread_id: int, chunks: list[str]):
    message_ids = []
    for chunk in chunks:
        result = await telegram_call_with_retry(
            lambda chunk=chunk: bot.send_message(
                chat_id=chat_id,
                message_thread_id=thread_id,
                text=chunk,
                parse_mode="HTML",
                disable_web_page_preview=False,
                read_timeout=180,
                write_timeout=180,
                connect_timeout=60,
            )
        )
        message_ids.extend(telegram_message_ids_from_result(result))
    return message_ids


async def send_media_group_with_retry(
    bot: Bot,
    chat_id: str,
    thread_id: int,
    paths: list[Path],
    caption: str | None,
):
    video_metadata_by_path: dict[Path, dict] = {
        path: video_metadata_for_path(path)
        for path in paths
        if media_type_for_path(path) != "image"
    }
    for attempt in range(4):
        files = []
        try:
            media = []
            for index, path in enumerate(paths):
                file_obj = path.open("rb")
                files.append(file_obj)
                item_caption = caption if index == 0 else None
                if media_type_for_path(path) == "image":
                    media.append(
                        InputMediaPhoto(
                            media=file_obj,
                            caption=item_caption,
                            parse_mode="HTML" if item_caption else None,
                        )
                    )
                else:
                    metadata = video_metadata_by_path.get(path) or {}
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
            return await bot.send_media_group(
                chat_id=chat_id,
                message_thread_id=thread_id,
                media=media,
                read_timeout=180,
                write_timeout=180,
                connect_timeout=60,
            )
        except RetryAfter as error:
            if attempt == 3:
                raise
            await asyncio.sleep(int(error.retry_after) + 1)
        except (TimedOut, NetworkError):
            if attempt == 3:
                raise
            await asyncio.sleep(2 + attempt)
        finally:
            for file_obj in files:
                file_obj.close()


async def send_post_with_retry(bot: Bot, item: dict):
    chat_id = required_env("GROUP_CHAT_ID")
    message = build_telegram_message(item)
    message_ids = []
    media_paths = [
        Path(path)
        for path in item.get("media_paths", [])[: max(0, env_int("TELEGRAM_MAX_MEDIA_FILES", 10))]
    ]

    if not media_paths:
        return await send_text_chunks(bot, chat_id, item["thread_id"], split_telegram_text(message))

    caption, overflow_messages = split_caption_and_messages(message)
    album_paths = [path for path in media_paths if media_type_for_path(path) in {"image", "video"}]
    document_paths = [path for path in media_paths if media_type_for_path(path) == "document"]

    with tempfile.TemporaryDirectory(prefix="feedcrawler-tg-photo-") as tmp_dir:
        tmp_root = Path(tmp_dir)
        prepared_album_paths = [
            convert_image_for_telegram(path, tmp_root, index=idx)
            for idx, path in enumerate(album_paths)
        ]

        if len(prepared_album_paths) >= 2:
            for batch_index in range(0, len(prepared_album_paths), 10):
                batch_paths = prepared_album_paths[batch_index : batch_index + 10]
                batch_caption = caption if batch_index == 0 else None
                result = await send_media_group_with_retry(
                    bot, chat_id, item["thread_id"], batch_paths, batch_caption
                )
                message_ids.extend(telegram_message_ids_from_result(result))
        else:
            first_path = prepared_album_paths[0] if prepared_album_paths else document_paths[0]
            media_type = media_type_for_path(first_path)
            if media_type == "image":
                result = await telegram_call_with_retry(
                    lambda path=first_path: bot.send_photo(
                        chat_id=chat_id,
                        message_thread_id=item["thread_id"],
                        photo=path,
                        caption=caption,
                        parse_mode="HTML" if caption else None,
                        read_timeout=180,
                        write_timeout=180,
                        connect_timeout=60,
                    )
                )
            elif media_type == "video":
                metadata = video_metadata_for_path(first_path)
                result = await telegram_call_with_retry(
                    lambda path=first_path: bot.send_video(
                        chat_id=chat_id,
                        message_thread_id=item["thread_id"],
                        video=path,
                        caption=caption,
                        parse_mode="HTML" if caption else None,
                        duration=metadata.get("duration"),
                        width=metadata.get("width"),
                        height=metadata.get("height"),
                        read_timeout=180,
                        write_timeout=180,
                        connect_timeout=60,
                    )
                )
            else:
                result = await telegram_call_with_retry(
                    lambda path=first_path: bot.send_document(
                        chat_id=chat_id,
                        message_thread_id=item["thread_id"],
                        document=path,
                        caption=caption,
                        parse_mode="HTML" if caption else None,
                        read_timeout=180,
                        write_timeout=180,
                        connect_timeout=60,
                    )
                )
            message_ids.extend(telegram_message_ids_from_result(result))
            if not prepared_album_paths:
                document_paths = [path for path in document_paths if path != first_path]

        for path in document_paths:
            result = await telegram_call_with_retry(
                lambda path=path: bot.send_document(
                    chat_id=chat_id,
                    message_thread_id=item["thread_id"],
                    document=path,
                    read_timeout=180,
                    write_timeout=180,
                    connect_timeout=60,
                )
            )
            message_ids.extend(telegram_message_ids_from_result(result))

    message_ids.extend(await send_text_chunks(bot, chat_id, item["thread_id"], overflow_messages))
    return message_ids


def telegram_upload_backend() -> str:
    backend = optional_env("TELEGRAM_UPLOAD_BACKEND").lower() or "auto"
    aliases = {
        "bot": "bot_api",
        "bot-api": "bot_api",
        "bot_api": "bot_api",
        "botapi": "bot_api",
        "mtproto": "mtproto",
        "pyrogram": "mtproto",
        "auto": "auto",
    }
    if backend not in aliases:
        raise RuntimeError("TELEGRAM_UPLOAD_BACKEND must be auto, pyrogram/mtproto, or bot_api.")

    normalized = aliases[backend]
    has_api_id = bool(optional_env("TELEGRAM_API_ID"))
    has_api_hash = bool(optional_env("TELEGRAM_API_HASH"))
    if has_api_id != has_api_hash:
        missing = "TELEGRAM_API_HASH" if has_api_id else "TELEGRAM_API_ID"
        raise RuntimeError(f"Missing {missing} for Pyrogram/MTProto backend.")
    if normalized == "auto":
        return "mtproto" if has_api_id and has_api_hash else "bot_api"
    return normalized


def parse_telegram_api_id() -> int:
    raw_value = required_env("TELEGRAM_API_ID")
    try:
        return int(raw_value)
    except ValueError as error:
        raise RuntimeError("TELEGRAM_API_ID must be an integer from my.telegram.org.") from error


def normalize_pyrogram_chat_id(chat_id: str) -> int | str:
    stripped = str(chat_id).strip()
    if stripped.lstrip("-").isdigit():
        return int(stripped)
    return stripped


def pyrogram_session_dir() -> Path:
    raw_dir = optional_env("PYROGRAM_SESSION_DIR") or ".pyrogram"
    path = Path(raw_dir).expanduser()
    if not path.is_absolute():
        path = PROJECT_DIR / path
    path.mkdir(parents=True, exist_ok=True)
    return path.resolve()


def create_pyrogram_client():
    try:
        import pyrogram.utils as pyrogram_utils
        from pyrogram import Client
    except ImportError as error:
        raise RuntimeError(
            "Pyrogram/TgCrypto is not installed. Run: python3 -m pip install -r requirements.txt"
        ) from error

    pyrogram_utils.MIN_CHANNEL_ID = min(pyrogram_utils.MIN_CHANNEL_ID, -100999999999999)

    client_kwargs = {
        "name": optional_env("PYROGRAM_SESSION_NAME") or "feedcontrolbot_mtproto",
        "api_id": parse_telegram_api_id(),
        "api_hash": required_env("TELEGRAM_API_HASH"),
        "workdir": str(pyrogram_session_dir()),
        "no_updates": True,
    }
    session_string = optional_env("PYROGRAM_SESSION_STRING")
    if session_string:
        client_kwargs["session_string"] = session_string
    else:
        client_kwargs["bot_token"] = required_env("BOT_TOKEN")
    return Client(**client_kwargs)


def pyrogram_flood_wait_seconds(error) -> int:
    for attribute in ("value", "x"):
        value = getattr(error, attribute, None)
        if value is not None:
            try:
                return int(value)
            except (TypeError, ValueError):
                pass
    return 5


async def pyrogram_call_with_retry(operation):
    try:
        from pyrogram.errors import FloodWait
    except ImportError as error:
        raise RuntimeError(
            "Pyrogram/TgCrypto is not installed. Run: python3 -m pip install -r requirements.txt"
        ) from error

    for attempt in range(4):
        try:
            return await operation()
        except FloodWait as error:
            if attempt == 3:
                raise
            await asyncio.sleep(pyrogram_flood_wait_seconds(error) + 1)
        except (ConnectionError, OSError, TimeoutError):
            if attempt == 3:
                raise
            await asyncio.sleep(2 + attempt)


async def pyrogram_send_text_chunks(client, chat_id: int | str, thread_id: int, chunks: list[str]):
    from pyrogram.enums import ParseMode

    message_ids = []
    for chunk in chunks:
        result = await pyrogram_call_with_retry(
            lambda chunk=chunk: client.send_message(
                chat_id=chat_id,
                text=chunk,
                disable_web_page_preview=False,
                reply_to_message_id=thread_id,
                parse_mode=ParseMode.HTML,
            )
        )
        message_ids.extend(telegram_message_ids_from_result(result))
    return message_ids


async def pyrogram_send_media_group_with_retry(
    client,
    chat_id: int | str,
    thread_id: int,
    paths: list[Path],
    caption: str | None,
):
    try:
        from pyrogram.enums import ParseMode
        from pyrogram.types import InputMediaPhoto as PyrogramInputMediaPhoto
        from pyrogram.types import InputMediaVideo as PyrogramInputMediaVideo
    except ImportError as error:
        raise RuntimeError(
            "Pyrogram/TgCrypto is not installed. Run: python3 -m pip install -r requirements.txt"
        ) from error

    media = []
    for index, path in enumerate(paths):
        item_caption = caption if index == 0 else None
        if media_type_for_path(path) == "image":
            media.append(
                PyrogramInputMediaPhoto(
                    media=str(path),
                    caption=item_caption,
                    parse_mode=ParseMode.HTML if item_caption else None,
                )
            )
        else:
            metadata = video_metadata_for_path(path)
            media.append(
                PyrogramInputMediaVideo(
                    media=str(path),
                    caption=item_caption,
                    parse_mode=ParseMode.HTML if item_caption else None,
                    width=metadata.get("width", 0),
                    height=metadata.get("height", 0),
                    duration=metadata.get("duration", 0),
                    supports_streaming=True,
                )
            )

    return await pyrogram_call_with_retry(
        lambda: client.send_media_group(chat_id=chat_id, media=media, reply_to_message_id=thread_id)
    )


async def pyrogram_send_single_media(
    client,
    chat_id: int | str,
    thread_id: int,
    path: Path,
    caption: str | None,
):
    from pyrogram.enums import ParseMode

    media_type = media_type_for_path(path)
    if media_type == "image":
        return await pyrogram_call_with_retry(
            lambda: client.send_photo(
                chat_id=chat_id,
                photo=str(path),
                caption=caption,
                reply_to_message_id=thread_id,
                parse_mode=ParseMode.HTML if caption else None,
            )
        )
    if media_type == "video":
        metadata = video_metadata_for_path(path)
        return await pyrogram_call_with_retry(
            lambda: client.send_video(
                chat_id=chat_id,
                video=str(path),
                caption=caption,
                supports_streaming=True,
                duration=metadata.get("duration", 0),
                width=metadata.get("width", 0),
                height=metadata.get("height", 0),
                reply_to_message_id=thread_id,
                parse_mode=ParseMode.HTML if caption else None,
            )
        )
    return await pyrogram_call_with_retry(
        lambda: client.send_document(
            chat_id=chat_id,
            document=str(path),
            caption=caption,
            reply_to_message_id=thread_id,
            parse_mode=ParseMode.HTML if caption else None,
        )
    )


async def send_post_with_pyrogram(client, item: dict):
    chat_id = normalize_pyrogram_chat_id(required_env("GROUP_CHAT_ID"))
    thread_id = int(item["thread_id"])
    message = build_telegram_message(item)
    message_ids = []
    media_paths = [
        Path(path)
        for path in item.get("media_paths", [])[: max(0, env_int("TELEGRAM_MAX_MEDIA_FILES", 10))]
    ]

    if not media_paths:
        return await pyrogram_send_text_chunks(
            client, chat_id, thread_id, split_telegram_text(message)
        )

    caption, overflow_messages = split_caption_and_messages(message)
    album_paths = [path for path in media_paths if media_type_for_path(path) in {"image", "video"}]
    document_paths = [path for path in media_paths if media_type_for_path(path) == "document"]

    with tempfile.TemporaryDirectory(prefix="feedcrawler-tg-photo-") as tmp_dir:
        tmp_root = Path(tmp_dir)
        prepared_album_paths = [
            convert_image_for_telegram(path, tmp_root, index=idx)
            for idx, path in enumerate(album_paths)
        ]

        if len(prepared_album_paths) >= 2:
            for batch_index in range(0, len(prepared_album_paths), 10):
                result = await pyrogram_send_media_group_with_retry(
                    client,
                    chat_id,
                    thread_id,
                    prepared_album_paths[batch_index : batch_index + 10],
                    caption if batch_index == 0 else None,
                )
                message_ids.extend(telegram_message_ids_from_result(result))
        else:
            first_path = prepared_album_paths[0] if prepared_album_paths else document_paths[0]
            result = await pyrogram_send_single_media(
                client, chat_id, thread_id, first_path, caption
            )
            message_ids.extend(telegram_message_ids_from_result(result))
            if not prepared_album_paths:
                document_paths = [path for path in document_paths if path != first_path]

        for path in document_paths:
            result = await pyrogram_send_single_media(client, chat_id, thread_id, path, None)
            message_ids.extend(telegram_message_ids_from_result(result))

    message_ids.extend(
        await pyrogram_send_text_chunks(client, chat_id, thread_id, overflow_messages)
    )
    return message_ids


def _staging_identity(item: dict, data_dir: Path) -> list[list[int]]:
    """Detect staging paths replaced between sending and retention."""
    stamps = []
    for name in item.get("media_paths", []):
        stat = (data_dir / name).stat()
        stamps.append([stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns])
    return stamps


def _checkpoint(run_dir: Path | None, record: dict) -> None:
    if run_dir is None:
        return
    # Keep the receipt even when the process exits before the final run manifest.
    path = run_dir / "delivery_pending.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as out:
        out.write(json.dumps(record, ensure_ascii=False) + "\n")
        out.flush()
        os.fsync(out.fileno())


def deliver_items_to_telegram(
    items: list[dict], logger: logging.Logger | None = None, *, run_dir: Path | None = None
) -> dict:
    if not items:
        return {"sent": [], "failed": []}
    log = logger or logging.getLogger("feedcrawler.delivery")
    backend = telegram_upload_backend()
    log.info("Sending Telegram media with %s backend", backend)

    async def send_all(client, send):
        sent, failed = [], []
        for item in items:
            try:
                stamps = _staging_identity(item, run_dir.parent.parent) if run_dir else None
                ids = await asyncio.wait_for(
                    send(client, item), timeout=env_int("TELEGRAM_ITEM_TIMEOUT_SECONDS", 1200)
                )
            except Exception as error:
                detail = safe_error_summary(error)
                log.error("Telegram send failed for %s: %s", item["video_id"], detail)
                record = build_sync_record(item, "failed", error=detail)
                failed.append(record)
            else:
                record = build_sync_record(item, "sent", ids)
                if stamps is not None:
                    record["staging_identity"] = stamps
                sent.append(record)
            _checkpoint(run_dir, record)
        return {"sent": sent, "failed": failed}

    if backend == "mtproto":

        async def pyrogram_runner():
            async with create_pyrogram_client() as client:
                return await send_all(client, send_post_with_pyrogram)

        return asyncio.run(pyrogram_runner())

    if Bot is None:
        error = "python-telegram-bot missing. Run python3 -m pip install -r requirements.txt"
        log.error(error)
        failures = [build_sync_record(item, "failed", error=error) for item in items]
        for failure in failures:
            _checkpoint(run_dir, failure)
        return {"sent": [], "failed": failures}

    return asyncio.run(send_all(Bot(required_env("BOT_TOKEN")), send_post_with_retry))


def deliver_crawl_results(
    crawl_results: dict,
    sender=None,
    logger: logging.Logger | None = None,
    *,
    run_dir: Path | None = None,
) -> dict:
    items = list(crawl_results.get("items") or [])
    sendable_items, preflight_failed = split_sendable_items(items)
    # One destination per post, matching the global Sent_History primary key.
    unique = {}
    for item in sendable_items:
        unique.setdefault(item["video_id"], item)
    sendable_items = list(unique.values())
    preflight_failed = [item for item in preflight_failed if item["video_id"] not in unique]
    for item in preflight_failed:
        _checkpoint(run_dir, item)
    delivery_result = (
        sender(sendable_items)
        if sender
        else deliver_items_to_telegram(sendable_items, logger=logger, run_dir=run_dir)
    )
    if not isinstance(delivery_result, dict):
        delivery_result = {"sent": [], "failed": []}
    return {
        "schema_version": 1,
        "run_id": str(crawl_results.get("run_id") or ""),
        "finished_at": local_timestamp(),
        "sent": list(delivery_result.get("sent") or []),
        "failed": preflight_failed + list(delivery_result.get("failed") or []),
    }


def write_delivery_results(result: dict, run_dir: Path) -> Path:
    payload = {
        "schema_version": int(result.get("schema_version") or 1),
        "run_id": str(result.get("run_id") or ""),
        "finished_at": str(result.get("finished_at") or local_timestamp()),
        "sent": list(result.get("sent") or []),
        "failed": list(result.get("failed") or []),
    }
    return write_json(run_dir / "delivery_results.json", payload)


def sync_delivery_result(delivery_result: dict, *, acknowledged=None):
    return sync_delivery_status(
        acknowledged=acknowledged,
        sent=[cloud_sync_record(item) for item in delivery_result.get("sent", [])],
        failed=[cloud_sync_record(item) for item in delivery_result.get("failed", [])],
    )


def cleanup_delivered_media(
    result: dict,
    data_dir: str | Path | None = None,
    media_extensions: set[str] | None = None,
) -> dict:
    data_path = runner_data_dir(data_dir)
    extensions = media_extensions or MEDIA_EXTENSIONS
    resolved_data_path = data_path.resolve()
    from feedcrawler.warehouse import warehouse_root

    protected = {warehouse_root(data_dir=data_path), resolved_data_path / "warehouse"}

    def is_warehouse(path: Path) -> bool:
        return any(path.is_relative_to(root) for root in protected)

    media_paths: list[str] = []
    staging_dirs: set[Path] = set()
    for item in result.get("sent", []) if isinstance(result, dict) else []:
        raw_item_paths = [str(path) for path in item.get("media_paths", []) if str(path).strip()]
        media_paths.extend(raw_item_paths)
        for raw_dir in [item.get("output_dir", "")] + [str(Path(p).parent) for p in raw_item_paths]:
            if not str(raw_dir or "").strip():
                continue
            cand_dir = Path(str(raw_dir)).expanduser()
            if not cand_dir.is_absolute():
                cand_dir = data_path / cand_dir
            try:
                resolved_dir = cand_dir.resolve()
            except OSError:
                continue
            if (
                resolved_dir != resolved_data_path
                and resolved_data_path in resolved_dir.parents
                and not is_warehouse(resolved_dir)
            ):
                staging_dirs.add(resolved_dir)

    deleted = 0
    seen_deleted: set[Path] = set()
    for raw_path in media_paths:
        path = Path(raw_path).expanduser()
        if not path.is_absolute():
            path = data_path / path
        try:
            resolved_path = path.resolve()
        except OSError:
            continue
        if resolved_path == resolved_data_path or resolved_data_path not in resolved_path.parents:
            continue
        if is_warehouse(resolved_path):
            continue
        if path.suffix.lower() not in extensions:
            continue
        if not path.exists() or not path.is_file() or resolved_path in seen_deleted:
            continue
        path.unlink(missing_ok=True)
        seen_deleted.add(resolved_path)
        deleted += 1

    # Also remove warehouse-only album audio sidecars (never sent to Telegram).
    for staging_dir in staging_dirs:
        if not staging_dir.is_dir():
            continue
        for entry in staging_dir.iterdir():
            if not entry.is_file() or entry.suffix.lower() not in AUDIO_EXTENSIONS:
                continue
            try:
                resolved_entry = entry.resolve()
            except OSError:
                continue
            if (
                resolved_data_path not in resolved_entry.parents
                or is_warehouse(resolved_entry)
                or resolved_entry in seen_deleted
            ):
                continue
            entry.unlink(missing_ok=True)
            seen_deleted.add(resolved_entry)
            deleted += 1

    candidate_dirs: set[Path] = set()
    for staging_dir in staging_dirs:
        try:
            current = staging_dir.resolve()
        except OSError:
            continue
        while current != resolved_data_path and resolved_data_path in current.parents:
            if is_warehouse(current):
                break
            candidate_dirs.add(current)
            current = current.parent

    for directory in sorted(candidate_dirs, key=lambda p: len(p.parts), reverse=True):
        try:
            directory.rmdir()
        except OSError:
            pass
    return {"deleted_media_files": deleted}


def sync_and_cleanup_delivery(delivery_result: dict, data_dir: str | Path | None = None) -> dict:
    from feedcrawler.warehouse import retain_delivery_to_warehouse

    sent_items = delivery_result.get("sent", [])
    failed_items = delivery_result.get("failed", [])
    log = logging.getLogger("feedcrawler.delivery")
    run_dir = delivery_result.get("_checkpoint_dir")
    pending = Path(run_dir) / "delivery_pending.jsonl" if run_dir else None
    data = runner_data_dir(data_dir)
    retained_ids = set(delivery_result.get("_retained", []))
    ready = []
    for item in sent_items:
        key = item["video_id"]
        try:
            if key not in retained_ids:
                if "staging_identity" in item and item["staging_identity"] != _staging_identity(
                    item, data
                ):
                    raise ValueError("staging_media_replaced")
                if not retain_delivery_to_warehouse({"sent": [item]}, data_dir):
                    raise ValueError("missing_staging_media")
                _checkpoint(run_dir, {"status": "retained", "video_id": key})
                retained_ids.add(key)
            ready.append(item)
        except Exception as exc:
            log.error("Retention pending for %s: %s", key, safe_error_summary(exc))
    if delivery_result.get("_synced"):
        sync_response = {"ok": True}
    else:

        def acknowledged(field, batch):
            _checkpoint(
                run_dir, {"status": "ack", "field": field, "ids": [r["video_id"] for r in batch]}
            )

        ack = delivery_result.get("_ack", {})
        outstanding = {
            field: [item for item in items if item["video_id"] not in ack.get(field, set())]
            for field, items in (("sent", sent_items), ("failed", failed_items))
        }
        sync_response = sync_delivery_result(outstanding, acknowledged=acknowledged)
        _checkpoint(run_dir, {"status": "synced"})
    # Keep shared staging directories intact if another post still needs its
    # media or audio sidecar. Replay never removes paths from a previous run.
    cleanup = {}
    if not delivery_result.get("_replay"):
        blocked = {
            (data / name).parent.resolve()
            for item in [
                *failed_items,
                *(it for it in sent_items if it["video_id"] not in retained_ids),
            ]
            for name in item.get("media_paths", [])
        }
        disposable = []
        for item in ready:
            if any(
                (data / name).parent.resolve() in blocked for name in item.get("media_paths", [])
            ):
                continue
            try:
                if "staging_identity" in item and item["staging_identity"] != _staging_identity(
                    item, data
                ):
                    continue
            except OSError:
                continue
            disposable.append(item)
        cleanup = cleanup_delivered_media({"sent": disposable}, data_dir)
    if pending and pending.is_file() and len(ready) == len(sent_items):
        pending.rename(pending.with_name("delivery_receipts.jsonl"))
    return {
        "sync_response": sync_response,
        "retained_assets": len(ready),
        "retention_pending": len(sent_items) - len(ready),
        "deleted_media_files": cleanup.get("deleted_media_files", 0),
        "sent_count": len(sent_items),
        "failed_count": len(failed_items),
    }


def recover_pending_deliveries(data_dir: Path) -> set[str]:
    """Replay only local retention and status sync. Never call Telegram."""
    recovered = set()
    for path in sorted((data_dir / "_runs").glob("*/delivery_pending.jsonl")):
        result = {
            "sent": [],
            "failed": [],
            "_retained": [],
            "_replay": True,
            "_checkpoint_dir": path.parent,
            "run_id": path.parent.name,
        }
        content = path.read_bytes()
        for number, line in enumerate(content.splitlines(), start=1):
            try:
                row = json.loads(line)
            except ValueError as exc:
                raise ValueError(f"damaged_delivery_receipt:{path.parent.name}:{number}") from exc
            status = row["status"]
            if status == "retained":
                result["_retained"].append(row["video_id"])
            elif status == "ack":
                result.setdefault("_ack", {}).setdefault(row["field"], set()).update(row["ids"])
            elif status == "synced":
                result["_synced"] = True
            elif status in ("sent", "failed"):
                result[status].append(row)
        if content and not content.endswith(b"\n"):
            # A complete JSON object may be missing its final line separator.
            with path.open("ab") as out:
                out.write(b"\n")
                out.flush()
                os.fsync(out.fileno())
        recovered.update(item["video_id"] for item in result["sent"])
        if not (path.parent / "delivery_results.json").exists():
            write_delivery_results(result, path.parent)
        sync_and_cleanup_delivery(result, data_dir)
    return recovered


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Inspect or dry-run FeedCrawler delivery results.")
    parser.add_argument(
        "--crawl-results", type=Path, required=True, help="Path to crawl_results.json."
    )
    parser.add_argument("--run-dir", type=Path, default=None, help="Run manifest directory.")
    parser.add_argument("--dry-run", action="store_true", help="Write empty delivery results.")
    return parser


def main() -> int:
    args = _build_parser().parse_args()
    crawl_results = json.loads(args.crawl_results.read_text(encoding="utf-8"))
    run_dir = args.run_dir or args.crawl_results.parent
    if args.dry_run:
        result = {
            "schema_version": 1,
            "run_id": str(crawl_results.get("run_id") or ""),
            "sent": [],
            "failed": [],
        }
    else:
        result = deliver_crawl_results(crawl_results, run_dir=run_dir)
    print(write_delivery_results(result, run_dir))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
