#!/usr/bin/env python3

import datetime
import importlib.util
import json
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

from feedcrawler.cdp import CDPClient
from feedcrawler.chrome import (
    cleanup_runtime_profile as _cleanup_runtime_profile,
    copy_profile_to_temp as _copy_profile_to_temp,
    open_chrome as _open_chrome,
    terminate_browser_process as _terminate_browser_process,
)
from feedcrawler.config import (
    RUNNER_ROOT,
    runner_chrome_profile_dir,
    runner_data_dir,
)
from feedcrawler.ingestion import (
    extract_social_post_id as _extract_social_post_id,
    filter_new_candidates as _filter_new_candidates,
    history_ids_from_env as _history_ids_from_env,
    normalize_candidate as _normalize_candidate,
    print_ingestion_plan as _print_ingestion_plan,
)
from feedcrawler.paths import post_output_dir as _post_output_dir
from feedcrawler.paths import sanitize_path_part
from feedcrawler.paths import write_crawl_marker as _write_crawl_marker


PROFILE_DIR = str(runner_chrome_profile_dir())
CHANNEL_URL = "https://www.youtube.com/@HiHi_Review"
YTDOWN_URL = "https://app.ytdown.to/en32/"
DEBUG_PORT = 9226
CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

CHROME_RUNTIME_TEMP_DIR = "/Volumes/WD_BLACK/System/Temp"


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
        super().__init__(f"Command failed with exit code {returncode}: {' '.join(command)}")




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


def set_download_behavior(cdp, output_dir):
    os.makedirs(output_dir, exist_ok=True)
    for method in ("Browser.setDownloadBehavior", "Page.setDownloadBehavior"):
        try:
            cdp.call(method, {"behavior": "allow", "downloadPath": output_dir})
            return True
        except RuntimeError:
            continue
    return False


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


def _python_has_yt_dlp(python_executable):
    process = subprocess.run(
        [
            python_executable,
            "-c",
            "import importlib.util, sys; sys.exit(0 if importlib.util.find_spec('yt_dlp') else 1)",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return process.returncode == 0


def find_yt_dlp_command():
    if importlib.util.find_spec("yt_dlp"):
        return [sys.executable, "-m", "yt_dlp"]

    executable = shutil.which("yt-dlp")
    if executable:
        return [executable]

    for python_executable in _candidate_python_executables():
        if _python_has_yt_dlp(python_executable):
            return [python_executable, "-m", "yt_dlp"]

    return []


def run_command(command, capture=True):
    if capture:
        process = subprocess.run(
            command,
            cwd=SCRIPT_DIR,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
    else:
        process = subprocess.run(command, cwd=SCRIPT_DIR)

    if process.returncode != 0:
        stdout = process.stdout if capture else ""
        stderr = process.stderr if capture else ""
        raise CommandError(command, process.returncode, stdout, stderr)

    return process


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

    new_path = "/" + "/".join(parts)
    return urllib.parse.urlunparse(
        (parsed.scheme or "https", parsed.netloc or "www.youtube.com", new_path, "", "", "")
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
        query = urllib.parse.parse_qs(parsed.query)
        values = query.get("v")
        if values and values[0]:
            return values[0]

    match = re.search(r"/shorts/([^/?#]+)", parsed.path)
    if match:
        return match.group(1)

    return ""


def build_video_url(info):
    candidates = [
        info.get("webpage_url"),
        info.get("original_url"),
        info.get("url"),
        info.get("id"),
    ]
    for candidate in candidates:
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
      /^\d+\s+(?:second|seconds|minute|minutes|hour|hours|day|days|week|weeks|month|months|year|years)\s+ago$/i.test(line) ||
      /^streamed\s+\d+\s+(?:second|seconds|minute|minutes|hour|hours|day|days|week|weeks|month|months|year|years)\s+ago$/i.test(line)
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
      document.querySelector('yt-page-header-renderer h1, ytd-channel-name yt-formatted-string, #channel-name yt-formatted-string')?.innerText || ''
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
      'ytd-rich-item-renderer, ytd-video-renderer, ytd-grid-video-renderer, ytd-rich-grid-media, ytd-reel-item-renderer'
    ) || anchor;
    const titleNode = card.querySelector('#video-title, yt-formatted-string#video-title, a#video-title-link');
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
      debugAnchorText: clean(anchor.innerText || anchor.getAttribute('aria-label') || '').slice(0, 500)
    };
  };
  const collectCandidates = () => {
    const anchors = Array.from(document.querySelectorAll('a[href*="/watch?v="], a[href^="/shorts/"], a[href*="youtube.com/shorts/"]'))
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
    debugText: includeDebug ? (document.body?.innerText || '').split('\n').slice(0, 320).join('\n') : '',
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
        file.write(text.rstrip() + "\n")


def write_content_file(output_dir, description):
    text = (description or "").strip() or "(khong co mo ta)"
    content_path = os.path.join(output_dir, "content.txt")
    write_text(content_path, text)
    return content_path


def write_metadata_file(output_dir, metadata):
    lines = [
        f"Title: {metadata.get('title', '')}",
        f"Video ID: {metadata.get('id', '')}",
        f"Video URL: {metadata.get('video_url', '')}",
        f"Content Type: {metadata.get('content_type', '')}",
        f"Channel: {metadata.get('channel', '')}",
        f"Channel URL: {metadata.get('channel_url', '')}",
        f"Channel tab URL: {metadata.get('channel_tab_url', '')}",
        f"Downloader URL: {metadata.get('downloader_url', '')}",
        f"Downloader input found: {metadata.get('downloader_input_found', '')}",
        f"Downloader submit clicked: {metadata.get('downloader_submit_clicked', '')}",
        f"Downloader download clicked: {metadata.get('downloader_download_clicked', '')}",
        f"Downloader selected media: {metadata.get('downloader_selected_media', '')}",
        f"Created at: {metadata.get('created_at', '')}",
    ]

    lines.extend(["", "Download candidates:"])
    candidates = metadata.get("download_candidates", [])
    if candidates:
        for candidate in candidates:
            label = str(candidate.get("label", "")).replace("\n", " ")
            href = candidate.get("href", "")
            lines.append(f"- {label} {href}".strip())
    else:
        lines.append("- (chua thay link/nut download ro rang)")

    lines.extend([
        "",
        "Files:",
    ])
    files = metadata.get("files", [])
    if files:
        lines.extend(f"- {path}" for path in files)
    else:
        lines.append("- (chua thay file download trong output folder)")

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


def remove_file(path):
    if not path:
        return
    try:
        os.remove(path)
    except FileNotFoundError:
        pass


def cleanup_partial_downloads(output_dir):
    try:
        names = os.listdir(output_dir)
    except FileNotFoundError:
        return

    for name in names:
        lower_name = name.lower()
        suffix = ""
        if lower_name.endswith(".crdownload"):
            suffix = ".crdownload"
        elif lower_name.endswith(".part"):
            suffix = ".part"
        if not suffix:
            continue

        completed_name = name[: -len(suffix)]
        if completed_name and os.path.exists(os.path.join(output_dir, completed_name)):
            remove_file(os.path.join(output_dir, name))


def run_ytdown_flow(
    cdp,
    downloader_url,
    video_url,
    click_download=True,
    wait_seconds=35,
    include_debug=False,
):
    navigate_to_url(cdp, downloader_url)
    submit_script = f"""
async () => {{
  const videoUrl = {json.dumps(video_url)};
  const includeDebug = {json.dumps(bool(include_debug))};
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const clean = value => (value || '').replace(/\\u00a0/g, ' ').replace(/[ \\t]+\\n/g, '\\n').trim();
  const visible = element => {{
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    return (
      rect.width > 20 &&
      rect.height > 15 &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < window.innerHeight * 2 &&
      rect.left < window.innerWidth &&
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      Number(style.opacity || 1) > 0
    );
  }};
  const labelOf = element => clean([
    element.innerText,
    element.value,
    element.getAttribute('aria-label'),
    element.getAttribute('placeholder'),
    element.getAttribute('title'),
    element.getAttribute('name'),
    element.id,
    element.className
  ].filter(Boolean).join(' '));
  const waitForInput = async () => {{
    for (let pass = 0; pass < 24; pass++) {{
      const inputs = Array.from(document.querySelectorAll('input, textarea, [contenteditable="true"]'))
        .filter(visible);
      if (inputs.length) return inputs;
      await delay(500);
    }}
    return [];
  }};
  const inputScore = element => {{
    const label = labelOf(element).toLowerCase();
    let score = visible(element) ? 10 : -100;
    if (['url', 'search', 'text'].includes((element.getAttribute('type') || '').toLowerCase())) score += 10;
    if (/url|link|youtube|video|paste|download|search|nhap|nhập/.test(label)) score += 24;
    if ((element.id || '').toLowerCase().includes('url')) score += 15;
    if (element.tagName === 'TEXTAREA') score += 4;
    const rect = element.getBoundingClientRect();
    score += Math.min(10, Math.round(rect.width / 80));
    return score;
  }};
  const inputs = (await waitForInput()).sort((left, right) => inputScore(right) - inputScore(left));
  const input = inputs[0] || null;
  let inputFound = false;
  if (input) {{
    inputFound = true;
    input.scrollIntoView?.({{block: 'center', inline: 'center'}});
    input.focus?.();
    if (input.isContentEditable) {{
      input.textContent = videoUrl;
    }} else {{
      const prototype = Object.getPrototypeOf(input);
      const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value');
      if (descriptor && descriptor.set) descriptor.set.call(input, videoUrl);
      else input.value = videoUrl;
    }}
    for (const eventType of ['input', 'change', 'keyup']) {{
      input.dispatchEvent(new Event(eventType, {{bubbles: true, cancelable: true}}));
    }}
    await delay(500);
  }}

  const actionKeywords = [
    'download', 'convert', 'start', 'get link', 'get video', 'submit',
    'search', 'go', 'paste', 'save', 'tai', 'tai xuong', 'tải', 'tải xuống'
  ];
  const actionElements = Array.from(document.querySelectorAll('button, input[type="submit"], input[type="button"], a, [role="button"]'))
    .filter(visible)
    .map((element, index) => ({{element, index, label: labelOf(element)}}))
    .filter(item => actionKeywords.some(keyword => item.label.toLowerCase().includes(keyword)))
    .sort((left, right) => {{
      const leftRect = left.element.getBoundingClientRect();
      const rightRect = right.element.getBoundingClientRect();
      return leftRect.top - rightRect.top || leftRect.left - rightRect.left;
    }});

  let clickedSubmit = false;
  let submitLabel = '';
  if (inputFound && actionElements.length) {{
    const submit = actionElements[0];
    submit.element.scrollIntoView?.({{block: 'center', inline: 'center'}});
    await delay(300);
    submit.element.click();
    clickedSubmit = true;
    submitLabel = submit.label;
  }}

  return {{
    downloaderUrl: location.href,
    title: document.title,
    inputFound,
    inputLabel: input ? labelOf(input) : '',
    clickedSubmit,
    submitLabel,
    clickedDownload: false,
    downloadLabel: '',
    downloadCandidates: [],
    mediaOptions: [],
    capturedDownloads: [],
    debugText: includeDebug ? (document.body?.innerText || '').split('\\n').slice(0, 420).join('\\n') : '',
    debugHtml: includeDebug ? (document.documentElement?.outerHTML || '').slice(0, 2000000) : ''
  }};
}}
"""
    result = evaluate(cdp, f"({submit_script})()", await_promise=True, timeout=45)
    if not isinstance(result, dict):
        result = {}

    time.sleep(max(3, int(wait_seconds or 0)))
    try:
        wait_for_dom(cdp)
    except Exception as error:
        if not isinstance(error, TimeoutError) and not is_transient_context_error(error):
            raise

    collect_script = f"""
async () => {{
  const clickDownload = {json.dumps(bool(click_download))};
  const includeDebug = {json.dumps(bool(include_debug))};
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const clean = value => (value || '').replace(/\\u00a0/g, ' ').replace(/[ \\t]+\\n/g, '\\n').trim();
  const absoluteUrl = href => {{
    if (!href) return '';
    try {{ return new URL(href, location.href).href; }} catch (_) {{ return ''; }}
  }};
  const visible = element => {{
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    return (
      rect.width > 20 &&
      rect.height > 15 &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < window.innerHeight * 2 &&
      rect.left < window.innerWidth &&
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      Number(style.opacity || 1) > 0
    );
  }};
  const rectInfo = element => {{
    const rect = element.getBoundingClientRect();
    return {{
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    }};
  }};
  const labelOf = element => clean([
    element.innerText,
    element.value,
    element.getAttribute('aria-label'),
    element.getAttribute('placeholder'),
    element.getAttribute('title'),
    element.getAttribute('name'),
    element.id,
    element.className
  ].filter(Boolean).join(' '));
  const actionKeywords = [
    'download', 'convert', 'start', 'get link', 'get video', 'submit',
    'search', 'go', 'paste', 'save', 'tai', 'tai xuong', 'tải', 'tải xuống'
  ];
  const downloadKeywords = [
    'download', 'mp4', 'video', 'hd', 'quality', '720', '1080',
    'save', 'tải xuống', 'tai xuong'
  ];
  const elements = Array.from(document.querySelectorAll('a[href], button, [role="button"]')).filter(visible);
  const hrefCandidates = elements
    .map((element, index) => {{
      const href = absoluteUrl(element.href || element.getAttribute('href') || '');
      const label = labelOf(element);
      const parentText = clean(element.closest('.def-btn-box, .result-box, .info-box, .link-box, tr, li, div')?.innerText || '').slice(0, 500);
      return {{
        index,
        buttonIndex: index,
        tag: element.tagName,
        label: clean(`${{parentText}} ${{label}}`),
        href,
        rect: rectInfo(element)
      }};
    }})
    .filter(item => {{
      const haystack = `${{item.label}} ${{item.href}}`.toLowerCase();
      if (item.href.includes('#collapse')) return false;
      return /^https?:\\/\\//i.test(item.href) && downloadKeywords.some(keyword => haystack.includes(keyword));
    }});
  const buttonCandidates = elements
    .map((element, index) => ({{
      index,
      buttonIndex: index,
      tag: element.tagName,
      label: labelOf(element),
      href: '',
      kind: 'result-button',
      rect: rectInfo(element)
    }}))
    .filter(item => {{
      const haystack = item.label.toLowerCase();
      return item.tag === 'BUTTON' && actionKeywords.some(keyword => haystack.includes(keyword));
    }});
  const candidateScore = item => {{
    const value = `${{item.label}} ${{item.href}} ${{item.kind || ''}}`.toLowerCase();
    let score = 0;
    if (item.kind === 'captured-download') score += 350;
    if (item.kind === 'result-button') score += 80;
    if (value.includes('mp4')) score += 90;
    if (value.includes('1080')) score += 80;
    else if (value.includes('720')) score += 65;
    else if (value.includes('480')) score += 45;
    else if (value.includes('360')) score += 25;
    if (value.includes('download')) score += 35;
    if (value.includes('video')) score += 25;
    if (value.includes('audio') || value.includes('mp3') || value.includes('m4a')) score -= 100;
    if (value.includes('image') || value.includes('jpg') || value.includes('webp')) score -= 120;
    if (item.href && item.href.startsWith(location.origin) && !value.includes('download')) score -= 100;
    return score;
  }};
  const downloadCandidates = [...hrefCandidates, ...buttonCandidates]
    .sort((left, right) => candidateScore(right) - candidateScore(left))
    .slice(0, 40);
  const mediaOptions = [
    ...downloadCandidates,
    ...Array.from(document.querySelectorAll('video source[src], video[src], audio source[src], audio[src]'))
      .map((element, index) => ({{
        index,
        tag: element.tagName,
        label: 'media source',
        href: absoluteUrl(element.src || element.getAttribute('src') || ''),
        rect: {{x: 0, y: 0, width: 0, height: 0}}
      }}))
      .filter(item => /^https?:\\/\\//i.test(item.href))
  ].slice(0, 40);

  const capturedDownloads = [];
  const recordDownload = (type, href, extra = {{}}) => {{
    const absolute = absoluteUrl(href || '');
    if (!absolute) return;
    capturedDownloads.push({{type, href: absolute, ...extra}});
  }};
  const originalOpen = window.open;
  window.open = function(url, ...args) {{
    recordDownload('window.open', url);
    return originalOpen.apply(this, [url, ...args]);
  }};
  const originalAnchorClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function(...args) {{
    recordDownload('anchor.click', this.href || this.getAttribute('href') || '', {{
      download: this.download || ''
    }});
    return originalAnchorClick.apply(this, args);
  }};

  let clickedDownload = false;
  let downloadLabel = '';
  if (clickDownload && downloadCandidates.length) {{
    const item = downloadCandidates[0];
    const target = elements[item.buttonIndex ?? item.index];
    if (target && !item.href) {{
      target.scrollIntoView?.({{block: 'center', inline: 'center'}});
      await delay(500);
      target.click();
      clickedDownload = true;
      downloadLabel = item.label;
      await delay(3000);
    }}
  }}

  return {{
    downloaderUrl: location.href,
    title: document.title,
    clickedDownload,
    downloadLabel,
    downloadCandidates,
    mediaOptions,
    capturedDownloads,
    debugText: includeDebug ? (document.body?.innerText || '').split('\\n').slice(0, 420).join('\\n') : '',
    debugHtml: includeDebug ? (document.documentElement?.outerHTML || '').slice(0, 2000000) : ''
  }};
}}
"""
    try:
        collected = evaluate(cdp, f"({collect_script})()", await_promise=True, timeout=45)
        if isinstance(collected, dict):
            result.update(collected)
    except Exception as error:
        result["collectError"] = str(error)

    return result


def choose_downloader_media_option(options):
    usable = [
        option
        for option in options
        if str(option.get("href") or "").startswith(("http://", "https://"))
        or option.get("buttonIndex") is not None
    ]
    if not usable:
        return {}

    def score(option):
        label = (option.get("label") or "").lower()
        href = (option.get("href") or "").lower()
        value = label + " " + href
        result = 0
        if option.get("kind") == "captured-download":
            result += 350
        if option.get("kind") == "result-button" or option.get("buttonIndex") is not None:
            result += 80
        if "mp4" in value or "video" in value:
            result += 90
        if "1080" in value:
            result += 80
        elif "720" in value:
            result += 65
        elif "480" in value:
            result += 45
        elif "360" in value:
            result += 25
        if "download" in value:
            result += 35
        if href.endswith((".mp4", ".mov", ".webm")):
            result += 75
        if "googlevideo.com" in href or "videoplayback" in href:
            result += 60
        if "/api/" in href or "download" in href:
            result += 15
        if any(word in value for word in ("audio", "mp3", "m4a")):
            result -= 120
        if any(word in value for word in ("image", "jpg", "jpeg", "webp", "thumbnail")):
            result -= 120
        if any(word in value for word in ("facebook", "twitter", "x.com", "terms", "privacy")):
            result -= 140
        if "#collapse" in href:
            result -= 400
        if "ytdown.to" in href and not any(word in href for word in ("download", "api", "video", "file")):
            result -= 200
        if href.rstrip("/").endswith("ytdown.to") and option.get("buttonIndex") is None:
            result -= 140
        return result

    best = sorted(usable, key=score, reverse=True)[0]
    return best if score(best) > -50 else {}


def captured_download_options(downloader_result):
    options = []
    for item in downloader_result.get("capturedDownloads", []) or []:
        href = str(item.get("href") or "")
        if not href.startswith(("http://", "https://")):
            continue
        label = str(item.get("download") or item.get("type") or "captured download")
        options.append(
            {
                "href": href,
                "label": label,
                "kind": "captured-download",
            }
        )
    return options


def extension_from_response(url, content_type, fallback=".mp4"):
    if content_type:
        mime_type = content_type.split(";", 1)[0].strip()
        extension = mimetypes.guess_extension(mime_type)
        if extension:
            return extension
    path_extension = os.path.splitext(urllib.parse.urlparse(url).path)[1]
    if path_extension:
        return path_extension
    return fallback


def filename_from_content_disposition(value):
    if not value:
        return ""
    match = re.search(r"filename\*?=(?:UTF-8'')?\"?([^\";]+)\"?", value, flags=re.I)
    if not match:
        return ""
    filename = urllib.parse.unquote(match.group(1)).strip()
    return re.sub(r'[\\/:*?"<>|\r\n\t]+', "_", filename).strip("._")


def _extract_url_from_json(payload):
    candidates = []

    def walk(value, depth=0):
        if depth > 8 or len(candidates) > 80:
            return
        if isinstance(value, str):
            if value.startswith(("http://", "https://")):
                candidates.append(value)
            return
        if isinstance(value, list):
            for item in value[:100]:
                walk(item, depth + 1)
            return
        if isinstance(value, dict):
            for key in (
                "downloadUrl",
                "download_url",
                "fileUrl",
                "file_url",
                "videoUrl",
                "video_url",
                "url",
                "src",
                "href",
            ):
                if isinstance(value.get(key), str):
                    walk(value[key], depth + 1)
            for child in value.values():
                if isinstance(child, (dict, list)):
                    walk(child, depth + 1)

    walk(payload)

    def score(url):
        lower = url.lower()
        result = 0
        if ".mp4" in lower or "video" in lower or "videoplayback" in lower:
            result += 80
        if "download" in lower:
            result += 25
        if any(word in lower for word in ("audio", "mp3", "m4a", "jpg", "webp")):
            result -= 100
        return result

    scored = [url for url in candidates if score(url) > 0]
    return sorted(scored, key=score, reverse=True)[0] if scored else ""


def _extract_url_from_html(html):
    urls = re.findall(r"https?://[^\"' <>)]+", html or "")
    urls = [url.replace("\\/", "/").replace("&amp;", "&") for url in urls]
    scored = []
    for url in urls:
        lower = url.lower()
        score_value = 0
        if ".mp4" in lower or "video" in lower or "videoplayback" in lower:
            score_value += 80
        if "download" in lower:
            score_value += 25
        if any(word in lower for word in ("audio", "mp3", "m4a", "jpg", "webp")):
            score_value -= 100
        if any(word in lower for word in ("facebook", "twitter", "privacy", "terms")):
            score_value -= 120
        scored.append((score_value, url))
    scored = [item for item in scored if item[0] > 0]
    return sorted(scored, reverse=True)[0][1] if scored else ""


def download_downloader_media(option, output_dir, title, video_id, referer, debug_events=None):
    url = option.get("href", "")
    if not url:
        return ""

    def build_request(target_url, request_referer):
        media_host = (urllib.parse.urlparse(target_url).hostname or "").lower()
        youtube_media_domains = ("googlevideo.com", "youtube.com", "ytimg.com")
        referer_header = (
            "https://www.youtube.com/"
            if any(media_host == domain or media_host.endswith("." + domain) for domain in youtube_media_domains)
            else request_referer
        )
        headers = {
            "User-Agent": (
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/125.0.0.0 Safari/537.36"
            ),
            "Accept": "*/*",
            "Accept-Language": "en-US,en;q=0.9",
        }
        if referer_header:
            headers["Referer"] = referer_header
        return urllib.request.Request(target_url, headers=headers)

    request = build_request(url, referer)
    with urllib.request.urlopen(request, timeout=300) as response:
        final_url = response.geturl()
        content_type = response.headers.get("content-type", "")
        content_disposition = response.headers.get("content-disposition", "")
        lower_content_type = content_type.lower()

        if "json" in lower_content_type:
            payload = json.loads(response.read().decode("utf-8"))
            if debug_events is not None:
                debug_events.append({"url": url, "payload": payload})
            candidate_url = _extract_url_from_json(payload)
            if not candidate_url:
                raise RuntimeError("YouTube downloader tra ve JSON nhung khong co media URL hop le.")
            next_option = {"href": candidate_url, "label": option.get("label", "")}
            return download_downloader_media(
                next_option,
                output_dir,
                title,
                video_id,
                final_url,
                debug_events=debug_events,
            )

        if "text/html" in lower_content_type:
            preview = response.read(200000).decode("utf-8", errors="replace")
            if debug_events is not None:
                debug_events.append(
                    {
                        "url": url,
                        "contentType": content_type,
                        "htmlPreview": preview[:12000],
                    }
                )
            candidate_url = _extract_url_from_html(preview)
            if not candidate_url:
                raise RuntimeError("YouTube downloader URL tra ve HTML, chua phai file video.")
            next_option = {"href": candidate_url, "label": option.get("label", "")}
            return download_downloader_media(
                next_option,
                output_dir,
                title,
                video_id,
                final_url,
                debug_events=debug_events,
            )

        filename = filename_from_content_disposition(content_disposition)
        if filename:
            output_path = os.path.join(output_dir, filename)
        else:
            extension = extension_from_response(final_url, content_type, ".mp4")
            label = sanitize_path_part(option.get("label", ""), "").replace(" ", "_")
            stem = sanitize_path_part(f"{title} [{video_id}]", "youtube_video")
            if label and label != "youtube_video":
                stem = f"{stem}_{label}"
            output_path = os.path.join(output_dir, stem + extension)

        if os.path.exists(output_path) and os.path.getsize(output_path) > 0:
            return output_path
        with open(output_path, "wb") as file:
            shutil.copyfileobj(response, file)
    return output_path


def build_metadata(channel_url, channel_tab_url, video_info, video_url):
    return {
        "title": video_info.get("title", ""),
        "id": video_info.get("id", ""),
        "video_url": video_url,
        "channel": video_info.get("channel") or video_info.get("uploader") or "",
        "channel_url": channel_url,
        "channel_tab_url": channel_tab_url,
        "upload_date": video_info.get("upload_date", ""),
        "duration": video_info.get("duration", ""),
        "description": video_info.get("description", ""),
        "downloader_url": "",
        "downloader_input_found": False,
        "downloader_submit_clicked": False,
        "downloader_download_clicked": False,
        "downloader_selected_media": "",
        "download_candidates": [],
        "created_at": datetime.datetime.now().isoformat(timespec="seconds"),
        "files": [],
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
    return _normalize_candidate(
        "youtube",
        {
            "url": video_url,
            "post_id": post_id,
            "kind": kind,
            "title": info.get("title", ""),
            "metadata": dict(info),
        },
    )


def fetch_yt_metadata(channel_url=None, limit=5, tab="videos", debug=False, debug_port=None, profile_dir=""):
    channel_url = channel_url or CHANNEL_URL
    if _is_youtube_video_url(channel_url):
        kind = "short" if "/shorts/" in channel_url else "video"
        return [_candidate_from_video_info({"webpage_url": channel_url}, fallback_url=channel_url, kind=kind)]

    if profile_dir:
        global PROFILE_DIR
        PROFILE_DIR = profile_dir
    debug_port = int(debug_port or DEBUG_PORT)
    channel_tab_url = normalize_channel_tab_url(channel_url, tab)
    yt_dlp = find_yt_dlp_command()
    if yt_dlp:
        command = [
            *yt_dlp,
            "--ignore-config",
            "--flat-playlist",
            "--playlist-end",
            str(int(limit)),
            "--dump-json",
            "--no-warnings",
            channel_tab_url,
        ]
        try:
            process = run_command(command, capture=True)
            items = parse_json_lines(process.stdout)
            item_kind = "short" if tab == "shorts" else ""
            return [
                _candidate_from_video_info(item, kind=item_kind)
                for item in items[:limit]
                if isinstance(item, dict)
            ]
        except Exception as error:
            print(f"yt-dlp khong quet duoc danh sach YouTube, fallback Chrome: {error}")

    runtime_profile = None
    browser_process = None
    cdp = None
    try:
        runtime_profile, browser_process = open_chrome(channel_tab_url, debug_port)
        websocket_url = wait_for_youtube_tab(channel_tab_url, debug_port)
        cdp = CDPClient(websocket_url)
        info = extract_first_video_with_chrome(cdp, include_debug=debug)
        return [_candidate_from_video_info(info)] if info else []
    finally:
        if cdp is not None:
            cdp.close()
        terminate_browser_process(browser_process)
        cleanup_runtime_profile(runtime_profile)


def open_youtube_session(start_url, debug_port):
    runtime_profile = None
    browser_process = None
    cdp = None
    try:
        runtime_profile, browser_process = open_chrome(start_url, int(debug_port or DEBUG_PORT))
        websocket_url = wait_for_youtube_tab(start_url, int(debug_port or DEBUG_PORT))
        cdp = CDPClient(websocket_url)
        wait_for_dom(cdp)
        return runtime_profile, browser_process, cdp
    except Exception:
        if cdp is not None:
            cdp.close()
        terminate_browser_process(browser_process)
        cleanup_runtime_profile(runtime_profile)
        raise


def close_youtube_session(runtime_profile, browser_process, cdp):
    if cdp is not None:
        cdp.close()
    terminate_browser_process(browser_process)
    cleanup_runtime_profile(runtime_profile)


def _youtube_output_dir(output_base, profile_url, post_id):
    output_dir = _post_output_dir(output_base, "youtube", profile_url, post_id)
    status = "skipped_history" if history_has_post("youtube", post_id) else "crawled"
    _write_crawl_marker(output_dir, "youtube", profile_url, post_id, status=status)
    return str(output_dir)


def history_has_post(platform, post_id):
    if not post_id:
        return False
    history = _history_ids_from_env()
    return f"{platform}:{post_id}" in history or str(post_id) in history


def _load_video_info(video_url, candidate):
    yt_dlp = find_yt_dlp_command()
    if not yt_dlp:
        return dict(candidate.get("metadata") or {})
    command = [*yt_dlp, "--ignore-config", "--dump-single-json", "--no-warnings", "--no-playlist", video_url]
    try:
        process = run_command(command, capture=True)
        payload = json.loads(process.stdout or "{}")
        if isinstance(payload, dict):
            return payload
    except Exception as error:
        print(f"Khong lay duoc metadata chi tiet YouTube bang yt-dlp: {error}")
    return dict(candidate.get("metadata") or {})


def _crawl_yt_video_in_session(cdp, profile_url, candidate, output_base, args=None, skip_history=True):
    candidate = _normalize_candidate("youtube", candidate)
    video_url = candidate["url"]
    post_id = candidate["post_id"]
    already_seen = skip_history and history_has_post("youtube", post_id)
    output_path = _youtube_output_dir(output_base, profile_url, post_id)
    if already_seen:
        print("\n===== OUTPUT FOLDER =====\n")
        print(output_path)
        print("\n===== SKIP HISTORY =====\n")
        print(f"youtube:{post_id} da co trong Sent_History/Crawled_Links; bo qua crawl chi tiet.")
        return {"candidate": candidate, "output_dir": output_path, "exit_code": 0, "skipped": True}

    video_info = _load_video_info(video_url, candidate)
    if not video_info.get("id"):
        video_info["id"] = post_id
    if not video_info.get("webpage_url"):
        video_info["webpage_url"] = video_url
    metadata = build_metadata(profile_url, profile_url, video_info, video_url)
    metadata["content_type"] = candidate.get("kind") or ("short" if "/shorts/" in video_url else "video")
    metadata["files"] = list_output_files(output_path)
    content_path = write_content_file(output_path, metadata.get("description", ""))
    metadata_path = write_metadata_file(output_path, metadata)

    print("\n===== YOUTUBE TARGET =====\n")
    print(metadata.get("title") or "(khong co title)")
    print(video_url)
    print("\n===== OUTPUT FOLDER =====\n")
    print(output_path)

    if _arg(args, "dry_run", False):
        print("\nDry-run: da luu content/metadata, chua mo YouTube downloader.")
        print(content_path)
        print(metadata_path)
        return {"candidate": candidate, "output_dir": output_path, "exit_code": 0}

    if metadata["files"]:
        print("\n===== FILES DA CO SAN, BO QUA TAI LAI =====\n")
        for path in metadata["files"]:
            print(path)
        return {"candidate": candidate, "output_dir": output_path, "exit_code": 0}

    set_download_behavior(cdp, output_path)
    downloader_url = _arg(args, "youtube_downloader_url", os.environ.get("YOUTUBE_DOWNLOADER_URL", YTDOWN_URL)) or YTDOWN_URL
    wait_downloader = int(
        _arg(args, "wait_youtube_downloader", os.environ.get("YOUTUBE_WAIT_DOWNLOADER", 35)) or 35
    )
    downloader_result = run_ytdown_flow(
        cdp,
        downloader_url,
        video_url,
        click_download=True,
        wait_seconds=wait_downloader,
        include_debug=bool(_arg(args, "debug", False)),
    )
    cleanup_partial_downloads(output_path)
    metadata["files"] = list_output_files(output_path)
    selected_media = {}
    errors = []
    events = []

    if not metadata["files"]:
        selected_media = choose_downloader_media_option(
            captured_download_options(downloader_result)
            + (downloader_result.get("mediaOptions", []) or [])
        )
        if selected_media and selected_media.get("href"):
            for attempt in range(2):
                try:
                    download_downloader_media(
                        selected_media,
                        output_path,
                        metadata.get("title", "") or "youtube_video",
                        post_id,
                        downloader_result.get("downloaderUrl") or downloader_url,
                        debug_events=events,
                    )
                    errors = []
                    break
                except Exception as error:
                    errors = [f"attempt {attempt + 1}: {error}"]
                    if attempt == 0:
                        time.sleep(3)
        else:
            errors.append("Khong tim thay media option do YouTube downloader tao ra.")

    cleanup_partial_downloads(output_path)
    metadata["downloader_url"] = downloader_result.get("downloaderUrl", "")
    metadata["downloader_input_found"] = bool(downloader_result.get("inputFound"))
    metadata["downloader_submit_clicked"] = bool(downloader_result.get("clickedSubmit"))
    metadata["downloader_download_clicked"] = bool(downloader_result.get("clickedDownload"))
    metadata["downloader_selected_media"] = selected_media.get("label", "") if selected_media else downloader_result.get("downloadLabel", "")
    metadata["download_candidates"] = downloader_result.get("downloadCandidates", [])
    metadata["files"] = list_output_files(output_path)
    write_content_file(output_path, metadata.get("description", ""))
    write_metadata_file(output_path, metadata)
    if errors or _arg(args, "debug", False) or not metadata["files"]:
        debug_path = write_debug_file(
            output_path,
            "youtube_downloader_download_issue" if errors or not metadata["files"] else "youtube_downloader_debug_requested",
            {
                "videoUrl": video_url,
                "candidate": candidate,
                "downloaderResult": downloader_result,
                "selectedMedia": selected_media,
                "downloaderMediaResponses": events,
                "errors": errors,
            },
        )
        if errors or not metadata["files"]:
            print("Debug da luu:", debug_path)

    print("\n===== FILES DA LUU =====\n")
    if metadata["files"]:
        for path in metadata["files"]:
            print(path)
    else:
        print("(chua thay file download trong output folder)")
    return {"candidate": candidate, "output_dir": output_path, "exit_code": 0 if metadata["files"] or not errors else 1}


def crawl_yt_video_url(profile_url, candidate, output_dir=None, args=None):
    output_base = str(runner_data_dir(output_dir or _arg(args, "output_dir", DATA_DIR) or DATA_DIR))
    candidate = _normalize_candidate("youtube", candidate)
    runtime_profile = None
    browser_process = None
    cdp = None
    try:
        runtime_profile, browser_process, cdp = open_youtube_session(
            candidate["url"],
            int(_arg(args, "debug_port", DEBUG_PORT) or DEBUG_PORT),
        )
        return _crawl_yt_video_in_session(
            cdp,
            profile_url,
            candidate,
            output_base,
            args=args,
            skip_history=True,
        )
    finally:
        close_youtube_session(runtime_profile, browser_process, cdp)


def crawl_yt_targets(channel_url=None, history_ids=None, limit=5, args=None, no_telegram=True):
    channel_url = channel_url or CHANNEL_URL
    tab = _arg(args, "youtube_tab", os.environ.get("YOUTUBE_TAB", "videos"))
    candidates = fetch_yt_metadata(
        channel_url,
        limit=limit,
        tab=tab,
        debug=bool(_arg(args, "debug", False)),
        debug_port=_arg(args, "debug_port", None),
        profile_dir=_arg(args, "profile_dir", ""),
    )
    fresh, skipped = _filter_new_candidates("youtube", candidates, history_ids, limit=limit)
    _print_ingestion_plan("youtube", candidates, fresh, skipped)
    results = []
    if not fresh:
        return results

    output_base = str(runner_data_dir(_arg(args, "output_dir", DATA_DIR) or DATA_DIR))
    runtime_profile = None
    browser_process = None
    cdp = None
    try:
        runtime_profile, browser_process, cdp = open_youtube_session(
            fresh[0]["url"],
            int(_arg(args, "debug_port", DEBUG_PORT) or DEBUG_PORT),
        )
        for candidate in fresh:
            try:
                results.append(
                    _crawl_yt_video_in_session(
                        cdp,
                        channel_url,
                        candidate,
                        output_base,
                        args=args,
                        skip_history=False,
                    )
                )
            except Exception as error:
                print(f"Khong crawl duoc YouTube target {candidate.get('url')}: {error}")
                results.append({"candidate": candidate, "output_dir": "", "exit_code": 1})
        return results
    finally:
        close_youtube_session(runtime_profile, browser_process, cdp)
