#!/usr/bin/env python3

import datetime
import importlib.util
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from feedcrawler.cdp import CDPClient
from feedcrawler.channel_baseline import (
    baseline_filter_enabled,
    baseline_max_videos,
    save_channel_baseline,
    select_channel_quality_candidates,
)
from feedcrawler.chrome import (
    DEFAULT_RUNTIME_TEMP_DIR,
    close_cdp_tab,
    find_running_chrome_devtools,
    open_cdp_tab,
    register_chrome_lease,
    release_chrome_lease,
)
from feedcrawler.chrome import (
    cleanup_runtime_profile as _cleanup_runtime_profile,
)
from feedcrawler.chrome import (
    copy_profile_to_temp as _copy_profile_to_temp,
)
from feedcrawler.chrome import (
    open_chrome as _open_chrome,
)
from feedcrawler.chrome import (
    terminate_browser_process as _terminate_browser_process,
)
from feedcrawler.config import (
    RUNNER_ROOT,
    runner_chrome_profile_dir,
    runner_data_dir,
)
from feedcrawler.ingestion import (
    extract_social_post_id as _extract_social_post_id,
)
from feedcrawler.ingestion import (
    history_ids_from_env as _history_ids_from_env,
)
from feedcrawler.ingestion import (
    normalize_candidate as _normalize_candidate,
)
from feedcrawler.ingestion import (
    print_ingestion_plan as _print_ingestion_plan,
)
from feedcrawler.media_quality import (
    build_low_quality_warning,
    needs_quality_warning,
    notify_low_video_quality,
    probe_video_quality,
    yt_dlp_video_format_options,
)
from feedcrawler.paths import post_output_dir as _post_output_dir
from feedcrawler.paths import write_crawl_marker as _write_crawl_marker
from feedcrawler.platform_guard import post_min_age_hours

PROFILE_DIR = str(runner_chrome_profile_dir())
CHANNEL_URL = "https://www.youtube.com/@HiHi_Review"
DEBUG_PORT = 9226
CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

CHROME_RUNTIME_TEMP_DIR = DEFAULT_RUNTIME_TEMP_DIR


def terminate_browser_process(browser_process):
    _terminate_browser_process(browser_process)


def cleanup_runtime_profile(runtime_profile):
    _cleanup_runtime_profile(runtime_profile, CHROME_RUNTIME_TEMP_DIR)


SCRIPT_DIR = str(RUNNER_ROOT)
DATA_DIR = str(runner_data_dir())
DEFAULT_TAB = "videos"


class CommandError(RuntimeError):
    def __init__(self, command, returncode, stdout="", stderr=""):
        self.command = command
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr
        super().__init__(f"Downloader exited {returncode}: {redact_url(stderr)[-1200:]}")


def copy_profile_to_temp():
    return _copy_profile_to_temp(
        PROFILE_DIR,
        CHROME_RUNTIME_TEMP_DIR,
        prefix="chrome_profile_01_youtube_runtime_",
    )


def open_chrome(target_url, debug_port):
    return _open_chrome(
        target_url,
        debug_port,
        PROFILE_DIR,
        CHROME_BIN,
        CHROME_RUNTIME_TEMP_DIR,
        runtime_profile_prefix="chrome_profile_01_youtube_runtime_",
    )


def get_json(url, timeout=2):
    with urllib.request.urlopen(url, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def wait_for_youtube_tab(target_url, debug_port):
    deadline = time.time() + 60
    list_url = f"http://127.0.0.1:{debug_port}/json/list"
    target_path = urllib.parse.urlparse(target_url).path.rstrip("/")

    while time.time() < deadline:
        try:
            pages = get_json(list_url)
            for page in pages:
                page_url = page.get("url", "")
                parsed = urllib.parse.urlparse(page_url)
                if "youtube.com" in parsed.netloc and parsed.path.rstrip("/") == target_path:
                    return page["webSocketDebuggerUrl"]
            for page in pages:
                page_url = page.get("url", "")
                if "youtube.com" in page_url:
                    return page["webSocketDebuggerUrl"]
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            pass
        time.sleep(1)

    raise TimeoutError("Khong ket noi duoc tab YouTube qua Chrome DevTools.")


def wait_for_dom(cdp):
    deadline = time.time() + 60
    while time.time() < deadline:
        try:
            result = cdp.call(
                "Runtime.evaluate",
                {
                    "expression": "document.readyState",
                    "returnByValue": True,
                },
            )
            state = result.get("result", {}).get("value")
            if state in {"interactive", "complete"}:
                return
        except RuntimeError as error:
            if not is_transient_context_error(error):
                raise
        time.sleep(1)

    raise TimeoutError("Trang YouTube chua san sang de doc DOM.")


def is_transient_context_error(error):
    message = str(error)
    transient_messages = (
        "Cannot find default execution context",
        "Inspected target navigated or closed",
        "Execution context was destroyed",
        "Cannot access a disposed object",
    )
    return any(fragment in message for fragment in transient_messages)


def evaluate(cdp, script, await_promise=False, timeout=45):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            result = cdp.call(
                "Runtime.evaluate",
                {
                    "expression": script,
                    "awaitPromise": await_promise,
                    "returnByValue": True,
                },
            )
            return result.get("result", {}).get("value")
        except RuntimeError as error:
            if not is_transient_context_error(error):
                raise
            time.sleep(1)

    raise TimeoutError("Chrome DevTools execution context chua san sang de evaluate JavaScript.")


def navigate_to_url(cdp, url):
    cdp.call("Page.enable")
    cdp.call("Page.navigate", {"url": url})
    wait_for_dom(cdp)
    time.sleep(3)


def _candidate_python_executables():
    candidates = [
        os.environ.get("YOUTUBE_YT_DLP_PYTHON", ""),
        shutil.which("python3") or "",
        shutil.which("python") or "",
        "/usr/local/bin/python3",
        "/opt/homebrew/bin/python3",
        "/usr/bin/python3",
    ]
    seen = set()
    current = os.path.realpath(sys.executable)
    for candidate in candidates:
        if not candidate:
            continue
        resolved = shutil.which(candidate) if os.path.sep not in candidate else candidate
        if not resolved or not os.path.exists(resolved):
            continue
        key = os.path.realpath(resolved)
        if key == current or key in seen:
            continue
        seen.add(key)
        yield resolved


def extract_first_video_with_chrome(cdp, include_debug=False):
    wait_for_dom(cdp)

    script = r"""
async includeDebug => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const clean = value => (value || '').replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
  const absoluteUrl = href => new URL(href, location.href).href;
  const isDuration = value => /^\d{1,2}:\d{2}(?::\d{2})?$/.test(clean(value));
  const looksLikeMetadata = value => {
    const line = clean(value);
    return (
      !line ||
      isDuration(line) ||
      line === '•' ||
      /^\d+(?:\.\d+)?[kKmM]?\s+views?$/i.test(line) ||
      /^(?:streamed\s+)?\d+\s+(?:second|minute|hour|day|week|month|year)s?\s+ago$/i.test(line)
    );
  };
  const videoIdFromHref = href => {
    try {
      const url = new URL(href, location.href);
      if (url.pathname === '/watch') return url.searchParams.get('v') || '';
      const shortsMatch = url.pathname.match(/^\/shorts\/([^/?#]+)/);
      if (shortsMatch) return shortsMatch[1];
      return '';
    } catch (_) {
      return '';
    }
  };
  const canonicalVideoUrl = href => {
    const id = videoIdFromHref(href);
    try {
      const url = new URL(href, location.href);
      if (url.pathname.startsWith('/shorts/')) return `https://www.youtube.com/shorts/${id}`;
    } catch (_) {}
    return id ? `https://www.youtube.com/watch?v=${id}` : absoluteUrl(href);
  };
  const getChannelName = () => {
    const selectorText = clean(
      document.querySelector(
        'yt-page-header-renderer h1, ytd-channel-name yt-formatted-string, ' +
        '#channel-name yt-formatted-string'
      )?.innerText || ''
    );
    if (selectorText && !selectorText.startsWith('@')) return selectorText;

    const lines = clean(document.body?.innerText || '')
      .split('\n')
      .map(line => clean(line))
      .filter(Boolean);
    const handleIndex = lines.findIndex(line => line.toLowerCase() === '@hihi_review');
    if (handleIndex > 0) return lines[handleIndex - 1];
    return selectorText;
  };
  const isVisible = element => {
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    return (
      rect.width >= 80 &&
      rect.height >= 20 &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < window.innerHeight * 2.5 &&
      rect.left < window.innerWidth &&
      style.display !== 'none' &&
      style.visibility !== 'hidden'
    );
  };
  const rectInfo = element => {
    const rect = element.getBoundingClientRect();
    return {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    };
  };
  const getCandidate = anchor => {
    const href = anchor.href || anchor.getAttribute('href') || '';
    const id = videoIdFromHref(href);
    if (!id) return null;

    const card = anchor.closest(
      'ytd-rich-item-renderer, ytd-video-renderer, ytd-grid-video-renderer, ' +
      'ytd-rich-grid-media, ytd-reel-item-renderer'
    ) || anchor;
    const titleNode = card.querySelector(
      '#video-title, yt-formatted-string#video-title, a#video-title-link'
    );
    const metadataLines = clean(card.innerText || '')
      .split('\n')
      .map(line => clean(line))
      .filter(Boolean);
    const rawTitle = clean(
      anchor.getAttribute('title') ||
      titleNode?.getAttribute('title') ||
      titleNode?.innerText ||
      anchor.getAttribute('aria-label') ||
      metadataLines[0] ||
      ''
    );
    const title = looksLikeMetadata(rawTitle)
      ? (metadataLines.find(line => !looksLikeMetadata(line)) || rawTitle)
      : rawTitle;
    const img = card.querySelector('img');
    const thumbnail = img ? (img.currentSrc || img.src || '') : '';
    const canonicalUrl = canonicalVideoUrl(href);

    return {
      id,
      title,
      url: canonicalUrl,
      webpage_url: canonicalUrl,
      channel: getChannelName(),
      thumbnail,
      metadataLines: metadataLines.slice(0, 12),
      rect: rectInfo(card),
      anchorRect: rectInfo(anchor),
      debugAnchorText: clean(
        anchor.innerText || anchor.getAttribute('aria-label') || ''
      ).slice(0, 500)
    };
  };
  const collectCandidates = () => {
    const anchors = Array.from(document.querySelectorAll(
      'a[href*="/watch?v="], a[href^="/shorts/"], a[href*="youtube.com/shorts/"]'
    ))
      .filter(anchor => isVisible(anchor))
      .map(getCandidate)
      .filter(Boolean);
    const seen = new Set();
    return anchors
      .filter(item => {
        if (seen.has(item.id)) return false;
        seen.add(item.id);
        return true;
      })
      .sort((left, right) => {
        if (Math.abs(left.rect.y - right.rect.y) > 8) return left.rect.y - right.rect.y;
        return left.rect.x - right.rect.x;
      });
  };

  window.scrollTo(0, 0);
  await delay(2500);
  let candidates = collectCandidates();
  for (let pass = 0; pass < 8 && !candidates.length; pass++) {
    window.scrollBy(0, 650);
    await delay(1200);
    candidates = collectCandidates();
  }

  const first = candidates[0] || {};
  return {
    id: first.id || '',
    title: first.title || '',
    url: first.url || '',
    webpage_url: first.webpage_url || '',
    channel: first.channel || '',
    thumbnail: first.thumbnail || '',
    metadataLines: first.metadataLines || [],
    candidates: candidates.slice(0, 20),
    pageUrl: location.href,
    pageTitle: document.title,
    debugText: includeDebug
      ? (document.body?.innerText || '').split('\n').slice(0, 320).join('\n') : '',
    debugHtml: includeDebug ? (document.documentElement?.outerHTML || '').slice(0, 2000000) : ''
  };
}
"""
    value = evaluate(cdp, f"({script})({json.dumps(bool(include_debug))})", await_promise=True)
    if not isinstance(value, dict):
        return {}

    video_url = value.get("webpage_url") or value.get("url") or ""
    value["id"] = value.get("id") or extract_video_id_from_url(video_url)
    value["webpage_url"] = video_url
    value["url"] = video_url
    value["title"] = value.get("title", "").strip()
    value["channel"] = value.get("channel", "").strip()
    value["debugText"] = value.get("debugText", "")
    value["debugHtml"] = value.get("debugHtml", "")
    return value


def write_json(path, payload):
    with open(path, "w", encoding="utf-8") as file:
        json.dump(payload, file, ensure_ascii=False, indent=2)
        file.write("\n")


def write_text(path, text):
    with open(path, "w", encoding="utf-8") as file:
        file.write((text or "").rstrip() + "\n")


def write_content_file(output_dir, description):
    text = (description or "").strip() or "(khong co mo ta)"
    content_path = os.path.join(output_dir, "content.txt")
    write_text(content_path, text)
    return content_path


def redact_url(value, url=""):
    text = str(value or "")
    if url:
        text = text.replace(url, "<youtube-url>")
    return re.sub(r"https?://[^\s\"']+", "<redacted-url>", text)


def write_metadata_file(output_dir, metadata):
    lines = [
        f"Title: {metadata.get('title', '')}",
        f"Video ID: {metadata.get('id', '')}",
        f"Video URL: {metadata.get('video_url', '')}",
        f"Content Type: {metadata.get('content_type', '')}",
        f"Channel: {metadata.get('channel', '')}",
        f"Channel URL: {metadata.get('channel_url', '')}",
        f"Channel tab URL: {metadata.get('channel_tab_url', '')}",
        f"Published at: {metadata.get('published_at', '')}",
        f"Views: {'' if metadata.get('views') is None else metadata.get('views')}",
        f"Likes: {'' if metadata.get('likes') is None else metadata.get('likes')}",
        f"Comments: {'' if metadata.get('comments') is None else metadata.get('comments')}",
        f"Download backend: {metadata.get('download_backend', '')}",
        f"Subtitle backend: {metadata.get('subtitle_backend', '')}",
        f"Subtitle status: {metadata.get('subtitle_status', '')}",
        f"Created at: {metadata.get('created_at', '')}",
    ]
    lines.extend(["", "Files:"])
    files = metadata.get("files", [])
    (
        lines.extend(f"- {path}" for path in files)
        if files
        else lines.append("- (chua thay file download trong output folder)")
    )
    lines.extend(["", "Subtitle files:"])
    subtitle_files = metadata.get("subtitle_files", [])
    (
        lines.extend(f"- {path}" for path in subtitle_files)
        if subtitle_files
        else lines.append("- (khong co subtitle sidecar)")
    )
    metadata_path = os.path.join(output_dir, "metadata.txt")
    write_text(metadata_path, "\n".join(lines))
    return metadata_path


def write_debug_file(output_dir, reason, payload):
    debug_path = os.path.join(output_dir, "debug.json")
    write_json(
        debug_path,
        {
            "reason": reason,
            "createdAt": datetime.datetime.now().isoformat(timespec="seconds"),
            **payload,
        },
    )
    return debug_path


def list_output_files(output_dir):
    result = []
    allowed_extensions = {
        ".aac",
        ".m4a",
        ".mkv",
        ".mov",
        ".mp3",
        ".mp4",
        ".wav",
        ".webm",
    }
    names = sorted(os.listdir(output_dir))
    for name in names:
        if name in {"content.txt", "metadata.txt", "debug.json"}:
            continue
        path = os.path.join(output_dir, name)
        extension = os.path.splitext(name)[1].lower()
        if os.path.isfile(path) and extension in allowed_extensions and os.path.getsize(path) > 0:
            result.append(path)
    return result


def list_subtitle_files(output_dir):
    result = []
    allowed_extensions = {".ass", ".smi", ".srt", ".ttml", ".vtt"}
    for name in sorted(os.listdir(output_dir)):
        path = os.path.join(output_dir, name)
        if (
            os.path.isfile(path)
            and os.path.splitext(name)[1].lower() in allowed_extensions
            and os.path.getsize(path) > 0
        ):
            result.append(path)
    return result


def is_valid_media_file(path, expected_duration=None):
    if not path or not os.path.isfile(path) or os.path.getsize(path) <= 0:
        return False
    if not shutil.which("ffprobe") or not shutil.which("ffmpeg"):
        raise RuntimeError("YouTube downloads require ffmpeg and ffprobe")
    try:
        probe = run_command(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "stream=codec_type:format=duration",
                "-of",
                "json",
                str(path),
            ],
            timeout=20,
        )
        info = json.loads(probe.stdout)
        kinds = {stream.get("codec_type") for stream in info.get("streams", [])}
        duration = float(info.get("format", {}).get("duration", 0))
        if not {"video", "audio"}.issubset(kinds) or not duration > 0:
            return False
        if expected_duration and abs(duration - float(expected_duration)) > max(
            2, float(expected_duration) * 0.02
        ):
            return False
        run_command(
            [
                "ffmpeg",
                "-nostdin",
                "-v",
                "error",
                "-xerror",
                "-t",
                "30",
                "-i",
                str(path),
                "-map",
                "0:v:0",
                "-map",
                "0:a:0",
                "-f",
                "null",
                "-",
            ],
            timeout=90,
        )
        return True
    except (CommandError, TimeoutError, ValueError, TypeError):
        return False


def find_yt_dlp_command():
    if importlib.util.find_spec("yt_dlp"):
        return [sys.executable, "-m", "yt_dlp"]
    executable = shutil.which("yt-dlp")
    if executable:
        return [executable]
    for python_executable in _candidate_python_executables():
        if _python_has_module(python_executable, "yt_dlp"):
            return [python_executable, "-m", "yt_dlp"]
    return []


def _python_has_module(python_executable, module_name):
    process = subprocess.run(
        [
            python_executable,
            "-c",
            "import importlib.util, sys; "
            f"sys.exit(0 if importlib.util.find_spec({module_name!r}) else 1)",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return process.returncode == 0


def find_youtube_dl_command():
    if importlib.util.find_spec("youtube_dl"):
        return [sys.executable, "-m", "youtube_dl"]
    executable = shutil.which("youtube-dl")
    if executable:
        return [executable]
    for python_executable in _candidate_python_executables():
        if _python_has_module(python_executable, "youtube_dl"):
            return [python_executable, "-m", "youtube_dl"]
    return []


def find_youtube_downloaders():
    result = []
    yt_dlp = find_yt_dlp_command()
    youtube_dl = find_youtube_dl_command()
    if yt_dlp:
        result.append(("yt-dlp", yt_dlp))
    if youtube_dl:
        result.append(("youtube-dl", youtube_dl))
    return result


def run_command(command, capture=True, timeout=60):
    # Kill the entire group on timeout so downloader-spawned ffmpeg cannot linger.
    with subprocess.Popen(
        command,
        cwd=SCRIPT_DIR,
        text=True,
        start_new_session=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    ) as process:
        try:
            stdout, stderr = process.communicate(timeout=timeout)
        except BaseException as error:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.communicate()
            if isinstance(error, subprocess.TimeoutExpired):
                raise TimeoutError(f"Downloader exceeded {timeout} seconds") from None
            raise
        if process.returncode:
            raise CommandError(command, process.returncode, stdout, stderr)
        return subprocess.CompletedProcess(command, process.returncode, stdout, stderr)


def normalize_channel_tab_url(channel_url, tab):
    raw_url = channel_url.strip()
    if not raw_url:
        raise ValueError("Channel URL is empty")
    if not raw_url.startswith(("http://", "https://")):
        raw_url = "https://" + raw_url
    parsed = urllib.parse.urlparse(raw_url)
    path = parsed.path.rstrip("/")
    parts = [part for part in path.split("/") if part]
    if parts and parts[-1] in {"videos", "shorts", "streams"}:
        parts[-1] = tab
    else:
        parts.append(tab)
    return urllib.parse.urlunparse(
        (
            parsed.scheme or "https",
            parsed.netloc or "www.youtube.com",
            "/" + "/".join(parts),
            "",
            "",
            "",
        )
    )


def parse_json_lines(output):
    items = []
    for line in output.splitlines():
        line = line.strip()
        if not line or not line.startswith("{"):
            continue
        try:
            items.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return items


def extract_video_id_from_url(url):
    if not url:
        return ""
    parsed = urllib.parse.urlparse(url)
    if parsed.path == "/watch":
        values = urllib.parse.parse_qs(parsed.query).get("v")
        return values[0] if values else ""
    match = re.search(r"/shorts/([^/?#]+)", parsed.path)
    return match.group(1) if match else ""


def build_video_url(info):
    for candidate in (
        info.get("webpage_url"),
        info.get("original_url"),
        info.get("url"),
        info.get("id"),
    ):
        if not candidate:
            continue
        candidate = str(candidate)
        if candidate.startswith(("http://", "https://")):
            return candidate
        if candidate.startswith("/"):
            return urllib.parse.urljoin("https://www.youtube.com", candidate)
        if re.fullmatch(r"[A-Za-z0-9_-]{11}", candidate):
            return f"https://www.youtube.com/watch?v={candidate}"
    return ""


def _youtube_download_timeout() -> int:
    raw = os.environ.get("YOUTUBE_DOWNLOAD_TIMEOUT_SECONDS", "600").strip()
    try:
        value = int(raw)
    except ValueError:
        return 600
    return max(60, min(value, 3600))


def _resolve_cookies_file(platform: str = "youtube", cookies_file: str | None = None) -> str | None:
    candidates = [cookies_file]
    if str(platform or "").strip().lower() == "bilibili":
        candidates.append(os.environ.get("BILIBILI_COOKIES_FILE"))
    candidates.append(os.environ.get("YT_DLP_COOKIES_FILE"))
    for raw in candidates:
        text = str(raw or "").strip()
        if text and os.path.isfile(text):
            return text
    return None


def _downloader_args(
    backend,
    command,
    video_url,
    output_dir,
    stem,
    subtitles=False,
    subtitle_languages="en,vi",
    cookies_file=None,
):
    args = [
        *command,
        "--ignore-config",
        "--no-playlist",
        "--no-warnings",
        "--no-cache-dir",
        "--socket-timeout",
        "15",
        "--retries",
        "1",
        "--fragment-retries",
        "1",
        "--output",
        os.path.join(output_dir, f"{stem}.%(ext)s"),
    ]
    if backend == "yt-dlp" and shutil.which("node"):
        args.extend(["--js-runtimes", "node"])
    if cookies_file:
        args.extend(["--cookies", str(cookies_file)])
    if subtitles:
        args.remove("--no-warnings")
        args.extend(["--skip-download", "--sub-format", "vtt/srt"])
        if backend == "yt-dlp":
            args.extend(["--write-subs", "--write-auto-subs", "--sub-langs", subtitle_languages])
        else:
            args.extend(["--write-sub", "--write-auto-sub", "--sub-lang", subtitle_languages])
    else:
        # Pull highest available video up to CRAWLER_MAX_VIDEO_HEIGHT (default 1440p / 2K,
        # orientation-safe via yt-dlp `res:<N>`) plus original-language audio ahead of dubs.
        formats, format_sort = yt_dlp_video_format_options()
        args.extend(["--format", formats, "--merge-output-format", "mp4"])
        if backend == "yt-dlp":
            args.extend(["--format-sort", ",".join(format_sort)])
    args.extend(["--", video_url])
    return args


def _run_backend_download(
    backend,
    command,
    video_url,
    output_dir,
    stem,
    expected_duration=None,
    cookies_file=None,
):
    run_command(
        _downloader_args(
            backend,
            command,
            video_url,
            output_dir,
            stem,
            cookies_file=cookies_file,
        ),
        timeout=_youtube_download_timeout(),
    )
    path = os.path.join(output_dir, stem + ".mp4")
    if not is_valid_media_file(path, expected_duration):
        raise RuntimeError(f"{backend} completed without a valid audio/video MP4")
    return path


def _run_subtitle_download(
    backend,
    command,
    video_url,
    output_dir,
    stem,
    languages,
    cookies_file=None,
):
    error = ""
    try:
        process = run_command(
            _downloader_args(
                backend,
                command,
                video_url,
                output_dir,
                stem,
                subtitles=True,
                subtitle_languages=languages,
                cookies_file=cookies_file,
            ),
            timeout=30,
        )
        # youtube-dl may report caption HTTP errors as warnings with exit code 0.
        warnings = [
            line
            for line in process.stderr.splitlines()
            if "HTTP Error" in line or "Unable to download" in line
        ]
        error = redact_url("\n".join(warnings), video_url)[-1200:]
    except Exception as exc:
        error = redact_url(exc, video_url)
    # A later language may fail after an earlier track was saved successfully.
    files = []
    for path in list_subtitle_files(output_dir):
        if os.path.getsize(path) > 2 * 1024 * 1024:
            continue
        content = Path(path).read_text(encoding="utf-8-sig", errors="replace")
        if re.search(r"\d{2}:\d{2}[^\n]* --> \d{2}:\d{2}", content):
            files.append(path)
    return files, error


def download_youtube_media(
    video_url,
    output_dir,
    title,
    video_id,
    video_info=None,
    *,
    platform=None,
    cookies_file=None,
    profile_url="",
):
    os.makedirs(output_dir, exist_ok=True)
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        raise RuntimeError("YouTube downloads require ffmpeg and ffprobe")
    stem = "video"
    video_info = video_info or {}
    effective_platform = str(
        platform or ("bilibili" if "bilibili.com" in str(video_url).lower() else "youtube")
    ).lower()
    effective_cookies = _resolve_cookies_file(effective_platform, cookies_file)
    languages = ["en", "vi"]
    original = str(video_info.get("language") or "")
    if re.fullmatch(r"[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]+)*", original) and original not in languages:
        languages.insert(0, original)
    errors = []
    downloaders = find_youtube_downloaders()
    for backend, command in downloaders:
        # Each backend gets a clean staging directory; failed streams cannot leak
        # into the next attempt or be discovered by Telegram delivery.
        with tempfile.TemporaryDirectory(prefix=".youtube-", dir=output_dir) as staging:
            try:
                dl_kwargs = {"cookies_file": effective_cookies} if effective_cookies else {}
                media = _run_backend_download(
                    backend,
                    command,
                    video_url,
                    staging,
                    stem,
                    video_info.get("duration"),
                    **dl_kwargs,
                )
            except Exception as error:
                errors.append(f"{backend}: {redact_url(error, video_url)}")
                continue
            destination = os.path.join(output_dir, "video.mp4")
            os.replace(media, destination)
            quality = probe_video_quality(destination)
            low_quality_warning = ""
            if needs_quality_warning(quality):
                low_quality_warning = build_low_quality_warning(
                    platform=effective_platform,
                    quality=quality,
                )
                notify_low_video_quality(
                    platform=effective_platform,
                    post_id=str(video_id),
                    quality=quality,
                    warning_text=low_quality_warning,
                    post_url=str(video_url),
                    profile_url=str(profile_url or ""),
                )
            subtitle_files = []
            subtitle_error = ""
            try:
                sub_kwargs = {"cookies_file": effective_cookies} if effective_cookies else {}
                sidecars, subtitle_error = _run_subtitle_download(
                    backend,
                    command,
                    video_url,
                    staging,
                    stem,
                    ",".join(languages),
                    **sub_kwargs,
                )
                for sidecar in sidecars:
                    dest = os.path.join(output_dir, os.path.basename(sidecar))
                    os.replace(sidecar, dest)
                    subtitle_files.append(dest)
            except Exception as error:
                subtitle_error = redact_url(error, video_url)
            return {
                "backend": backend,
                "files": [destination],
                "quality": quality,
                "low_quality_warning": low_quality_warning,
                "subtitle_files": subtitle_files,
                "subtitle_backend": backend,
                "subtitle_status": (
                    "partial"
                    if subtitle_files and subtitle_error
                    else ("ok" if subtitle_files else "failed" if subtitle_error else "none")
                ),
                "subtitle_error": subtitle_error,
                "errors": errors,
            }
    if not downloaders:
        errors.append("Khong tim thay yt-dlp hoac youtube-dl trong moi truong runner.")
    raise RuntimeError("; ".join(errors))


def build_metadata(channel_url, channel_tab_url, video_info, video_url):
    upload_date = str(video_info.get("upload_date") or "").strip()
    raw_ts = video_info.get("timestamp")
    published_at = ""
    if raw_ts is not None:
        try:
            published_at = (
                datetime.datetime.fromtimestamp(int(raw_ts), tz=datetime.UTC)
                .isoformat(timespec="seconds")
                .replace("+00:00", "Z")
            )
        except (TypeError, ValueError, OSError):
            published_at = ""
    if not published_at and len(upload_date) == 8 and upload_date.isdigit():
        published_at = f"{upload_date[:4]}-{upload_date[4:6]}-{upload_date[6:8]}"
    return {
        "title": video_info.get("title", ""),
        "id": video_info.get("id", ""),
        "video_url": video_url,
        "channel": video_info.get("channel") or video_info.get("uploader") or "",
        "channel_url": channel_url,
        "channel_tab_url": channel_tab_url,
        "upload_date": upload_date,
        "published_at": published_at,
        "views": video_info.get("view_count"),
        "likes": video_info.get("like_count"),
        "comments": video_info.get("comment_count"),
        "duration": video_info.get("duration", ""),
        "description": video_info.get("description", ""),
        "download_backend": "",
        "subtitle_backend": "",
        "subtitle_status": "not_started",
        "created_at": datetime.datetime.now().isoformat(timespec="seconds"),
        "files": [],
        "subtitle_files": [],
    }


def _arg(args, name, default=None):
    return getattr(args, name, default) if args is not None else default


def _is_youtube_video_url(url):
    return bool(_extract_social_post_id("youtube", url))


def _candidate_from_video_info(info, fallback_url="", kind=""):
    video_url = build_video_url(info) or fallback_url
    post_id = str(info.get("id") or _extract_social_post_id("youtube", video_url) or "").strip()
    if not kind:
        kind = "short" if "/shorts/" in video_url else "video"
    raw_ts = info.get("timestamp") or info.get("release_timestamp")
    upload_date = str(info.get("upload_date") or "").strip()
    published_at = None
    if isinstance(raw_ts, (int, float)) and not isinstance(raw_ts, bool) and raw_ts > 1_000_000:
        try:
            published_at = (
                datetime.datetime.fromtimestamp(float(raw_ts), tz=datetime.UTC)
                .isoformat(timespec="seconds")
                .replace("+00:00", "Z")
            )
        except (OverflowError, OSError, ValueError):
            published_at = None
    if not published_at and len(upload_date) == 8 and upload_date.isdigit():
        published_at = f"{upload_date[:4]}-{upload_date[4:6]}-{upload_date[6:8]}"
    return _normalize_candidate(
        "youtube",
        {
            "url": video_url,
            "post_id": post_id,
            "kind": kind,
            "title": info.get("title", ""),
            "caption": str(info.get("description") or info.get("title") or "")[:2000],
            "duration_sec": info.get("duration"),
            "published_at": published_at,
            "views": info.get("view_count"),
            "likes": info.get("like_count"),
            "comments": info.get("comment_count"),
            "metadata": dict(info),
        },
    )


def _metadata_command(backend, command, url, limit=None):
    args = [
        *command,
        "--ignore-config",
        "--no-warnings",
        "--dump-json",
        "--socket-timeout",
        "15",
        "--retries",
        "1",
        "--no-cache-dir",
    ]
    if backend == "yt-dlp" and shutil.which("node"):
        args.extend(["--js-runtimes", "node"])
    if limit is not None:
        args.extend(["--flat-playlist", "--playlist-end", str(int(limit))])
        if backend == "yt-dlp":
            args.extend(["--extractor-args", "youtubetab:approximate_date"])
    else:
        args.append("--no-playlist")
    args.extend(["--", url])
    return args


def fetch_yt_metadata(
    channel_url=None,
    limit=5,
    tab="videos",
    debug=False,
    debug_port=None,
    profile_dir="",
):
    channel_url = channel_url or CHANNEL_URL
    if _is_youtube_video_url(channel_url):
        kind = "short" if "/shorts/" in channel_url else "video"
        return [
            _candidate_from_video_info(
                {"webpage_url": channel_url}, fallback_url=channel_url, kind=kind
            )
        ]
    if profile_dir:
        global PROFILE_DIR
        PROFILE_DIR = profile_dir
    channel_tab_url = normalize_channel_tab_url(channel_url, tab)
    errors = []
    for backend, command in find_youtube_downloaders():
        try:
            process = run_command(
                _metadata_command(backend, command, channel_tab_url, limit=limit),
                capture=True,
            )
            items = parse_json_lines(process.stdout)
            item_kind = "short" if tab == "shorts" else ""
            candidates = [
                _candidate_from_video_info(item, kind=item_kind)
                for item in items[:limit]
                if isinstance(item, dict)
            ]
            if candidates:
                return candidates
        except Exception as error:
            errors.append(f"{backend}: {redact_url(error, channel_tab_url)}")
    runtime_profile = browser_process = cdp = target_id = lease = None
    running = find_running_chrome_devtools(PROFILE_DIR)
    port = running[0] if running else int(debug_port or DEBUG_PORT)
    try:
        if running:
            lease = register_chrome_lease(PROFILE_DIR, port, task="youtube:metadata")
            target_id, websocket_url = open_cdp_tab(port, channel_tab_url)
        else:
            runtime_profile, browser_process = open_chrome(channel_tab_url, port)
            websocket_url = wait_for_youtube_tab(channel_tab_url, port)
        cdp = CDPClient(websocket_url)
        info = extract_first_video_with_chrome(cdp, include_debug=debug)
        return [_candidate_from_video_info(info)] if info else []
    finally:
        try:
            if cdp is not None:
                cdp.close()
            if target_id:
                close_cdp_tab(port, target_id)
        finally:
            release_chrome_lease(lease)
            if browser_process is not None:
                terminate_browser_process(browser_process)
                cleanup_runtime_profile(runtime_profile)


def _write_youtube_status(output_dir, profile_url, post_id, status, result=None):
    marker = _write_crawl_marker(output_dir, "youtube", profile_url, post_id, status=status)
    payload = json.loads(marker.read_text())
    result = result or {}
    payload.update(
        provider="youtube_direct",
        backend=result.get("backend", ""),
        media_files=[os.path.basename(path) for path in result.get("files", [])],
        subtitle_files=[os.path.basename(path) for path in result.get("subtitle_files", [])],
        subtitle_status=result.get("subtitle_status", "not_started"),
    )
    if isinstance(result.get("quality"), dict):
        payload["quality"] = result["quality"]
    if result.get("low_quality_warning"):
        payload["low_quality_warning"] = str(result["low_quality_warning"])
    write_json(marker, payload)


def history_has_post(platform, post_id):
    if not post_id:
        return False
    history = _history_ids_from_env()
    return f"{platform}:{post_id}" in history or str(post_id) in history


def _load_video_info(video_url, candidate):
    for backend, command in find_youtube_downloaders():
        try:
            process = run_command(_metadata_command(backend, command, video_url), capture=True)
            payload = json.loads(process.stdout or "{}")
            if isinstance(payload, dict):
                return payload
        except Exception as error:
            print(f"Khong lay duoc metadata YouTube bang {backend}: {redact_url(error, video_url)}")
    return dict(candidate.get("metadata") or {})


def _crawl_yt_video_in_session(
    cdp, profile_url, candidate, output_base, args=None, skip_history=True
):
    candidate = _normalize_candidate("youtube", candidate)
    video_url = candidate["url"]
    post_id = candidate["post_id"]
    already_seen = skip_history and history_has_post("youtube", post_id)
    output_path = str(_post_output_dir(output_base, "youtube", profile_url, post_id))
    _write_youtube_status(
        output_path,
        profile_url,
        post_id,
        "skipped_history" if already_seen else "downloading",
    )
    print("\n===== OUTPUT FOLDER =====\n")
    print(output_path)
    if already_seen:
        return {
            "candidate": candidate,
            "output_dir": output_path,
            "exit_code": 0,
            "skipped": True,
        }
    video_info = _load_video_info(video_url, candidate)
    video_info.setdefault("id", post_id)
    video_info.setdefault("webpage_url", video_url)
    metadata = build_metadata(profile_url, profile_url, video_info, video_url)
    metadata["content_type"] = candidate.get("kind") or (
        "short" if "/shorts/" in video_url else "video"
    )
    write_content_file(output_path, metadata.get("description", ""))
    write_metadata_file(output_path, metadata)
    print("\n===== YOUTUBE TARGET =====\n")
    print(metadata.get("title") or "(khong co title)")
    print(video_url)
    if _arg(args, "dry_run", False):
        _write_youtube_status(output_path, profile_url, post_id, "dry_run")
        return {"candidate": candidate, "output_dir": output_path, "exit_code": 0}
    try:
        result = download_youtube_media(
            video_url,
            output_path,
            metadata.get("title", "youtube_video"),
            post_id,
            video_info=video_info,
            platform="youtube",
            profile_url=profile_url,
        )
        metadata.update(
            {
                "download_backend": result["backend"],
                "subtitle_backend": result["subtitle_backend"],
                "subtitle_status": result["subtitle_status"],
                "files": result["files"],
                "subtitle_files": result["subtitle_files"],
            }
        )
        write_metadata_file(output_path, metadata)
        _write_youtube_status(output_path, profile_url, post_id, "crawled", result)
        write_json(
            os.path.join(output_path, "subtitles.json"),
            {
                "status": result["subtitle_status"],
                "backend": result["subtitle_backend"],
                "files": [os.path.basename(path) for path in result["subtitle_files"]],
                "error": result["subtitle_error"],
            },
        )
        if result["errors"] or _arg(args, "debug", False):
            write_debug_file(
                output_path,
                "youtube_debug_requested",
                {
                    "backend": result["backend"],
                    "errors": result["errors"],
                    "subtitleStatus": result["subtitle_status"],
                },
            )
        return {"candidate": candidate, "output_dir": output_path, "exit_code": 0}
    except Exception as error:
        message = redact_url(f"{type(error).__name__}: {error}", video_url)
        _write_youtube_status(output_path, profile_url, post_id, "failed_download")
        metadata["files"] = []
        metadata["subtitle_status"] = "media_failed"
        write_metadata_file(output_path, metadata)
        debug_path = write_debug_file(
            output_path,
            "youtube_download_failed",
            {
                "error": message,
                "videoId": post_id,
                "backendOrder": [name for name, _ in find_youtube_downloaders()],
            },
        )
        print("Debug da luu:", debug_path)
        return {
            "candidate": candidate,
            "output_dir": output_path,
            "exit_code": 1,
            "error": message,
        }


def crawl_yt_video_url(profile_url, candidate, output_dir=None, args=None):
    output_base = str(runner_data_dir(output_dir or _arg(args, "output_dir", DATA_DIR) or DATA_DIR))
    return _crawl_yt_video_in_session(
        None, profile_url, candidate, output_base, args=args, skip_history=True
    )


def crawl_yt_targets(channel_url=None, history_ids=None, limit=5, args=None, no_telegram=True):
    channel_url = channel_url or CHANNEL_URL
    tab = _arg(args, "youtube_tab", os.environ.get("YOUTUBE_TAB", "videos"))
    is_single_video = _is_youtube_video_url(channel_url)
    use_baseline = baseline_filter_enabled() and not is_single_video
    scan_limit = max(limit, baseline_max_videos()) if use_baseline else limit
    candidates = fetch_yt_metadata(
        channel_url,
        limit=scan_limit,
        tab=tab,
        debug=bool(_arg(args, "debug", False)),
        debug_port=_arg(args, "debug_port", None),
        profile_dir=_arg(args, "profile_dir", ""),
    )
    if is_single_video and candidates:
        candidates = [{**c, "is_single_post": True} for c in candidates]
    arg_min_age = _arg(args, "min_post_age_hours", None)
    effective_min_age = (
        0
        if is_single_video
        else (int(arg_min_age) if arg_min_age is not None else post_min_age_hours())
    )
    output_base = str(runner_data_dir(_arg(args, "output_dir", DATA_DIR) or DATA_DIR))
    fresh, skipped, baseline_report = select_channel_quality_candidates(
        "youtube",
        candidates,
        history_ids,
        download_limit=limit,
        min_post_age_hours=effective_min_age,
        apply_baseline=use_baseline,
        profile_url=channel_url,
        data_dir=output_base,
    )
    if use_baseline and (
        baseline_report.get("baseline_available") or baseline_report.get("latest_post_at")
    ):
        save_channel_baseline(channel_url, baseline_report, data_dir=output_base)
    _print_ingestion_plan(
        "youtube",
        candidates,
        fresh,
        skipped,
        baseline_report=baseline_report if use_baseline else None,
    )
    return [
        _crawl_yt_video_in_session(
            None, channel_url, candidate, output_base, args=args, skip_history=False
        )
        for candidate in fresh
    ]
