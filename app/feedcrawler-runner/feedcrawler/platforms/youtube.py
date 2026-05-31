#!/usr/bin/env python3

import base64
import datetime
import importlib.util
import json
import os
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request


PROFILE_DIR = "/Volumes/WD_BLACK/System/Chrome_Profiles/Profile_01"
CHANNEL_URL = "https://www.youtube.com/@HiHi_Review"
DEBUG_PORT = 9226
CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

CHROME_RUNTIME_TEMP_DIR = "/Volumes/WD_BLACK/System/Temp"


def terminate_browser_process(browser_process):
    if browser_process is None:
        return
    try:
        browser_process.terminate()
        browser_process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        browser_process.kill()
        browser_process.wait(timeout=5)
    except Exception as error:
        print(f"Khong dong duoc Chrome runtime process: {error}")


def cleanup_runtime_profile(runtime_profile):
    if not runtime_profile:
        return
    abs_profile = os.path.abspath(runtime_profile)
    temp_root = os.path.abspath(CHROME_RUNTIME_TEMP_DIR)
    if not abs_profile.startswith(temp_root + os.sep):
        print(f"Bo qua cleanup profile ngoai temp: {abs_profile}")
        return
    try:
        shutil.rmtree(abs_profile)
        print(f"Da xoa Chrome runtime profile tam: {abs_profile}")
    except FileNotFoundError:
        pass
    except Exception as error:
        print(f"Khong xoa duoc Chrome runtime profile tam {abs_profile}: {error}")
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(SCRIPT_DIR, "data_youtube")
DEFAULT_TAB = "videos"
FORMAT_WITH_FFMPEG = "bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best[ext=mp4]/best"
FORMAT_WITHOUT_FFMPEG = "best[ext=mp4][vcodec!=none][acodec!=none]/best[vcodec!=none][acodec!=none]/best"


class CommandError(RuntimeError):
    def __init__(self, command, returncode, stdout="", stderr=""):
        self.command = command
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr
        super().__init__(f"Command failed with exit code {returncode}: {' '.join(command)}")


class CDPClient:
    def __init__(self, websocket_url):
        self.host, self.port, self.path = self._parse_ws_url(websocket_url)
        self.sock = socket.create_connection((self.host, self.port), timeout=10)
        self.next_id = 1
        self._handshake()
        self.sock.settimeout(90)

    @staticmethod
    def _parse_ws_url(url):
        if not url.startswith("ws://"):
            raise ValueError(f"Unsupported websocket URL: {url}")
        rest = url[len("ws://") :]
        host_port, path = rest.split("/", 1)
        if ":" in host_port:
            host, port = host_port.rsplit(":", 1)
            return host, int(port), "/" + path
        return host_port, 80, "/" + path

    def _handshake(self):
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        request = (
            f"GET {self.path} HTTP/1.1\r\n"
            f"Host: {self.host}:{self.port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(request.encode("ascii"))
        response = self.sock.recv(4096)
        if b" 101 " not in response:
            raise RuntimeError(f"WebSocket handshake failed: {response!r}")

    def close(self):
        self.sock.close()

    def call(self, method, params=None):
        message_id = self.next_id
        self.next_id += 1
        payload = {"id": message_id, "method": method}
        if params is not None:
            payload["params"] = params
        self._send_text(json.dumps(payload))

        while True:
            message = json.loads(self._recv_text())
            if message.get("id") == message_id:
                if "error" in message:
                    raise RuntimeError(message["error"])
                return message.get("result")

    def _send_text(self, text):
        payload = text.encode("utf-8")
        header = bytearray([0x81])
        length = len(payload)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        mask = os.urandom(4)
        header.extend(mask)
        masked = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))
        self.sock.sendall(header + masked)

    def _recv_text(self):
        while True:
            first_two = self._recv_exact(2)
            opcode = first_two[0] & 0x0F
            masked = first_two[1] & 0x80
            length = first_two[1] & 0x7F
            if length == 126:
                length = struct.unpack("!H", self._recv_exact(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._recv_exact(8))[0]

            mask = self._recv_exact(4) if masked else b""
            payload = self._recv_exact(length)
            if masked:
                payload = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))

            if opcode == 0x1:
                return payload.decode("utf-8")
            if opcode == 0x8:
                raise RuntimeError("WebSocket closed")

    def _recv_exact(self, size):
        chunks = []
        received = 0
        while received < size:
            chunk = self.sock.recv(size - received)
            if not chunk:
                raise RuntimeError("Socket closed")
            chunks.append(chunk)
            received += len(chunk)
        return b"".join(chunks)


def copy_profile_to_temp():
    runtime_profile = tempfile.mkdtemp(prefix="chrome_profile_01_youtube_runtime_", dir=CHROME_RUNTIME_TEMP_DIR)

    def ignore(_directory, names):
        ignored_names = {
            "Cache",
            "Code Cache",
            "GPUCache",
            "GrShaderCache",
            "ShaderCache",
            "Crashpad",
            "BrowserMetrics",
            "SingletonCookie",
            "SingletonLock",
            "SingletonSocket",
            "RunningChromeVersion",
            "DevToolsActivePort",
            "lockfile",
        }
        return [name for name in names if name in ignored_names or name.startswith("Singleton")]

    os.makedirs(CHROME_RUNTIME_TEMP_DIR, exist_ok=True)
    print("Dang copy Chrome Profile_01 sang folder tam de tranh bi khoa profile...")
    shutil.copytree(PROFILE_DIR, runtime_profile, dirs_exist_ok=True, ignore=ignore)
    return runtime_profile


def open_chrome(target_url, debug_port):
    if not os.path.isdir(PROFILE_DIR):
        raise FileNotFoundError(f"Khong tim thay folder profile: {PROFILE_DIR}")

    runtime_profile = copy_profile_to_temp()
    chrome_args = [
        f"--remote-debugging-port={debug_port}",
        "--remote-debugging-address=127.0.0.1",
        "--no-first-run",
        "--no-default-browser-check",
        f"--user-data-dir={runtime_profile}",
        target_url,
    ]

    if os.path.exists(CHROME_BIN):
        browser_process = subprocess.Popen([CHROME_BIN, *chrome_args])
    else:
        browser_process = subprocess.Popen(["open", "-na", "Google Chrome", "--args", *chrome_args])
    return runtime_profile, browser_process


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
            if "Cannot find default execution context" not in str(error):
                raise
        time.sleep(1)

    raise TimeoutError("Trang YouTube chua san sang de doc DOM.")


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
            if "Cannot find default execution context" not in str(error):
                raise
            time.sleep(1)

    raise TimeoutError("Chrome DevTools execution context chua san sang de evaluate JavaScript.")


def find_yt_dlp_command():
    if importlib.util.find_spec("yt_dlp"):
        return [sys.executable, "-m", "yt_dlp"]

    executable = shutil.which("yt-dlp")
    if executable:
        return [executable]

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


def get_format_selector(user_format):
    if user_format:
        return user_format, bool(shutil.which("ffmpeg"))
    has_ffmpeg = bool(shutil.which("ffmpeg"))
    if has_ffmpeg:
        return FORMAT_WITH_FFMPEG, True
    return FORMAT_WITHOUT_FFMPEG, False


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
        f"Created at: {metadata.get('created_at', '')}",
    ]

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
        if os.path.isfile(path) and extension in allowed_extensions:
            result.append(path)
    return result


def download_video(
    yt_dlp,
    video_url,
    output_dir,
    format_selector,
    can_merge,
    cookies_from_browser="",
    cookies_file="",
):
    output_template = os.path.join(output_dir, "%(title).200B [%(id)s].%(ext)s")
    command = [
        *yt_dlp,
        "--ignore-config",
        "--no-playlist",
        "--continue",
        "--no-overwrites",
        "-f",
        format_selector,
        "-o",
        output_template,
    ]
    if can_merge:
        command.extend(["--merge-output-format", "mp4"])
    if cookies_file:
        command.extend(["--cookies", cookies_file])
    elif cookies_from_browser:
        command.extend(["--cookies-from-browser", cookies_from_browser])
    command.append(video_url)

    run_command(command, capture=False)
    return command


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
        "created_at": datetime.datetime.now().isoformat(timespec="seconds"),
        "files": [],
    }


from feedcrawler.ingestion import (
    extract_social_post_id as _extract_social_post_id,
    filter_new_candidates as _filter_new_candidates,
    history_ids_from_env as _history_ids_from_env,
    normalize_candidate as _normalize_candidate,
    print_ingestion_plan as _print_ingestion_plan,
)
from feedcrawler.paths import failed_output_dir as _failed_output_dir
from feedcrawler.paths import post_output_dir as _post_output_dir
from feedcrawler.paths import write_crawl_marker as _write_crawl_marker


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


def crawl_yt_video_url(profile_url, candidate, output_dir=None, args=None):
    output_base = output_dir or _arg(args, "output_dir", DATA_DIR) or DATA_DIR
    candidate = _normalize_candidate("youtube", candidate)
    video_url = candidate["url"]
    post_id = candidate["post_id"]
    if history_has_post("youtube", post_id):
        skipped_dir = _youtube_output_dir(output_base, profile_url, post_id)
        print("\n===== OUTPUT FOLDER =====\n")
        print(skipped_dir)
        print("\n===== SKIP HISTORY =====\n")
        print(f"youtube:{post_id} da co trong Sent_History/Crawled_Links; bo qua crawl chi tiet.")
        return {"candidate": candidate, "output_dir": skipped_dir, "exit_code": 0, "skipped": True}

    video_info = _load_video_info(video_url, candidate)
    if not video_info.get("id"):
        video_info["id"] = post_id
    if not video_info.get("webpage_url"):
        video_info["webpage_url"] = video_url
    output_path = _youtube_output_dir(output_base, profile_url, post_id)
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
        print("\nDry-run: da luu content/metadata, chua download video.")
        print(content_path)
        print(metadata_path)
        return {"candidate": candidate, "output_dir": output_path, "exit_code": 0}

    yt_dlp = find_yt_dlp_command()
    if not yt_dlp:
        debug_dir = _failed_output_dir(output_base, "youtube", profile_url, "yt_dlp_missing", post_id)
        write_debug_file(debug_dir, "yt_dlp_missing", {"videoUrl": video_url, "candidate": candidate})
        print("Khong tim thay yt-dlp de download YouTube target.")
        return {"candidate": candidate, "output_dir": output_path, "exit_code": 1}

    try:
        format_selector, can_merge = get_format_selector(os.environ.get("YOUTUBE_FORMAT", ""))
        download_video(
            yt_dlp,
            video_url,
            output_path,
            format_selector,
            can_merge,
            cookies_from_browser=os.environ.get("YOUTUBE_COOKIES_FROM_BROWSER", ""),
        )
    except Exception as error:
        debug_path = write_debug_file(
            output_path,
            "youtube_download_issue",
            {"videoUrl": video_url, "candidate": candidate, "error": str(error)},
        )
        print(f"Download YouTube target that bai: {error}")
        print("Debug da luu:", debug_path)
        return {"candidate": candidate, "output_dir": output_path, "exit_code": 1}

    metadata["files"] = list_output_files(output_path)
    write_content_file(output_path, metadata.get("description", ""))
    write_metadata_file(output_path, metadata)
    print("\n===== FILES DA LUU =====\n")
    if metadata["files"]:
        for path in metadata["files"]:
            print(path)
    else:
        print("(chua thay file download trong output folder)")
    return {"candidate": candidate, "output_dir": output_path, "exit_code": 0}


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
    for candidate in fresh:
        results.append(crawl_yt_video_url(channel_url, candidate, output_dir=_arg(args, "output_dir", DATA_DIR), args=args))
    return results
