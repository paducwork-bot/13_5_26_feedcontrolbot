#!/usr/bin/env python3

import argparse
import base64
import datetime
import hashlib
import json
import mimetypes
import os
import re
import shutil
import socket
import struct
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request


PROFILE_DIR = "/Volumes/WD_BLACK/System/Chrome_Profiles/Profile_01"
INSTAGRAM_USERNAME = "linhllle"
INSTAGRAM_PROFILE_URL = f"https://www.instagram.com/{INSTAGRAM_USERNAME}/"
INSTAGRAM_STORIES_URL = f"https://www.instagram.com/stories/{INSTAGRAM_USERNAME}/"
DEBUG_PORT = 9224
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
DATA_DIR = os.path.join(SCRIPT_DIR, "data_ins_stories")
MAX_STORIES = 80


def parse_args():
    parser = argparse.ArgumentParser(description="Get active Instagram stories and save compact output.")
    parser.add_argument(
        "--username",
        default=INSTAGRAM_USERNAME,
        help="Instagram username to fetch stories from.",
    )
    parser.add_argument(
        "--url",
        default="",
        help="Instagram profile or stories URL. Example: https://www.instagram.com/llaurendo/",
    )
    parser.add_argument("--debug-port", default=DEBUG_PORT, type=int, help="Chrome DevTools debug port.")
    parser.add_argument("--profile-dir", default=PROFILE_DIR, help="Chrome profile directory to copy.")
    parser.add_argument(
        "--debug",
        action="store_true",
        help="Save one debug.json file for successful runs too. By default debug is only saved on extraction errors.",
    )
    return parser.parse_args()


def write_json_file(path, payload):
    with open(path, "w", encoding="utf-8") as file:
        json.dump(payload, file, ensure_ascii=False, indent=2)
        file.write("\n")


def write_debug_file(output_dir, reason, payload):
    debug_path = os.path.join(output_dir, "debug.json")
    write_json_file(
        debug_path,
        {
            "reason": reason,
            "createdAt": datetime.datetime.now().isoformat(timespec="seconds"),
            **payload,
        },
    )
    return debug_path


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


def open_chrome():
    if not os.path.isdir(PROFILE_DIR):
        raise FileNotFoundError(f"Khong tim thay folder profile: {PROFILE_DIR}")

    runtime_profile = copy_profile_to_temp()
    chrome_args = [
        f"--remote-debugging-port={DEBUG_PORT}",
        "--remote-debugging-address=127.0.0.1",
        "--no-first-run",
        "--no-default-browser-check",
        f"--user-data-dir={runtime_profile}",
        INSTAGRAM_STORIES_URL,
    ]

    if os.path.exists(CHROME_BIN):
        browser_process = subprocess.Popen([CHROME_BIN, *chrome_args])
    else:
        browser_process = subprocess.Popen(["open", "-na", "Google Chrome", "--args", *chrome_args])
    return runtime_profile, browser_process


def copy_profile_to_temp():
    runtime_profile = tempfile.mkdtemp(prefix="chrome_profile_01_instagram_stories_runtime_", dir=CHROME_RUNTIME_TEMP_DIR)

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
    print("Dang copy profile sang folder tam de tranh bi khoa profile...")
    shutil.copytree(PROFILE_DIR, runtime_profile, dirs_exist_ok=True, ignore=ignore)
    return runtime_profile


def get_json(url, timeout=2):
    with urllib.request.urlopen(url, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def create_devtools_tab(url):
    endpoint = f"http://127.0.0.1:{DEBUG_PORT}/json/new?{urllib.parse.quote(url, safe='')}"
    request = urllib.request.Request(endpoint, method="PUT")
    with urllib.request.urlopen(request, timeout=5) as response:
        return json.loads(response.read().decode("utf-8"))


def wait_for_instagram_tab():
    deadline = time.time() + 45
    list_url = f"http://127.0.0.1:{DEBUG_PORT}/json/list"
    fallback_page = None
    created_target = False

    while time.time() < deadline:
        try:
            pages = get_json(list_url)
            instagram_pages = []
            for page in pages:
                page_url = page.get("url", "")
                if "instagram.com" not in page_url:
                    continue
                instagram_pages.append(page)
                if is_story_url(page_url) or page_url.rstrip("/") == INSTAGRAM_PROFILE_URL.rstrip("/"):
                    return page["webSocketDebuggerUrl"]
            for page in instagram_pages:
                page_url = page.get("url", "")
                if page_url and page_url != "https://www.instagram.com/":
                    fallback_page = page
            if instagram_pages and fallback_page is None:
                fallback_page = instagram_pages[0]
            if not created_target and time.time() > deadline - 37:
                created = create_devtools_tab(INSTAGRAM_STORIES_URL)
                created_target = True
                if created.get("webSocketDebuggerUrl"):
                    return created["webSocketDebuggerUrl"]
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            pass
        time.sleep(1)

    if fallback_page:
        return fallback_page["webSocketDebuggerUrl"]

    raise TimeoutError("Khong ket noi duoc tab Instagram qua Chrome DevTools.")


def wait_for_dom(cdp):
    deadline = time.time() + 45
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

    raise TimeoutError("Trang Instagram chua san sang de doc DOM.")


def evaluate(cdp, script, await_promise=False):
    result = cdp.call(
        "Runtime.evaluate",
        {
            "expression": script,
            "awaitPromise": await_promise,
            "returnByValue": True,
        },
    )
    return result.get("result", {}).get("value")


def current_url(cdp):
    value = evaluate(cdp, "location.href")
    return value if isinstance(value, str) else ""


def is_story_url(url):
    try:
        parts = [part for part in urllib.parse.urlparse(url).path.split("/") if part]
        return parts[:2] == ["stories", INSTAGRAM_USERNAME]
    except Exception:
        return False


def navigate_to_stories(cdp):
    cdp.call("Page.enable")
    cdp.call("Page.navigate", {"url": INSTAGRAM_STORIES_URL})
    wait_for_dom(cdp)
    time.sleep(4)
    if not is_story_url(current_url(cdp)):
        cdp.call("Page.navigate", {"url": INSTAGRAM_PROFILE_URL})
        wait_for_dom(cdp)
        time.sleep(4)
    click_view_story_prompt(cdp)
    wait_for_story_ready(cdp)


def click_view_story_prompt(cdp):
    script = r"""
() => {
  const normalizeAscii = value => (value || '').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const labels = new Set([
    'View story',
    'Xem tin'
  ]);
  const isVisible = element => {
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    return (
      rect.width > 20 &&
      rect.height > 20 &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < window.innerHeight &&
      rect.left < window.innerWidth &&
      style.display !== 'none' &&
      style.visibility !== 'hidden'
    );
  };
  const candidates = Array.from(document.querySelectorAll('button, [role="button"], a, div'))
    .filter(isVisible);
  const target = candidates.find(element => labels.has(normalizeAscii(element.innerText || element.textContent || '')));
  if (!target) return {found: false};

  target.scrollIntoView?.({block: 'center', inline: 'center'});
  const rect = target.getBoundingClientRect();
  return {
    found: true,
    x: Math.round(rect.left + rect.width / 2),
    y: Math.round(rect.top + rect.height / 2)
  };
}
"""
    value = evaluate(cdp, f"({script})()")
    if not isinstance(value, dict) or not value.get("found"):
        return False

    x = int(value.get("x", 0))
    y = int(value.get("y", 0))
    cdp.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y})
    cdp.call("Input.dispatchMouseEvent", {"type": "mousePressed", "x": x, "y": y, "button": "left", "clickCount": 1})
    cdp.call("Input.dispatchMouseEvent", {"type": "mouseReleased", "x": x, "y": y, "button": "left", "clickCount": 1})
    time.sleep(3)
    return True


def wait_for_story_ready(cdp):
    script = r"""
() => {
  const pathParts = location.pathname.split('/').filter(Boolean);
  const isStoryPath = pathParts[0] === 'stories' && Boolean(pathParts[1]);
  const main = document.querySelector('main');
  const root = main || document.body;
  const hasStoryMedia = Boolean(root.querySelector('video, img[src*="cdninstagram"], img[src*="fbcdn"]'));
  const text = (document.body?.innerText || '').trim();
  return {
    ready: Boolean(isStoryPath && main && (hasStoryMedia || text.length > 20)),
    url: location.href,
    hasMain: Boolean(main),
    hasStoryMedia,
    textLength: text.length
  };
}
"""
    deadline = time.time() + 35
    last_state = {}
    while time.time() < deadline:
        value = evaluate(cdp, f"({script})()")
        if isinstance(value, dict):
            last_state = value
            if value.get("ready"):
                return value
        time.sleep(1)
    print(f"Canh bao: story UI chua san sang hoan toan: {last_state}")
    return last_state


def ensure_story_audio_requested(cdp):
    script = r"""
async () => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const normalizeAscii = value => (value || '').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const unmuteLabels = new Set(['Unmute', 'Bat am thanh', 'Bo tat tieng']);
  const isVisible = element => {
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    return (
      rect.width > 10 &&
      rect.height > 10 &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < window.innerHeight &&
      rect.left < window.innerWidth &&
      style.display !== 'none' &&
      style.visibility !== 'hidden'
    );
  };
  const clickElement = element => {
    const rect = element.getBoundingClientRect();
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      element.dispatchEvent(new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: x,
        clientY: y
      }));
    }
  };

  const controls = Array.from(document.querySelectorAll('button, [role="button"], [aria-label]'))
    .filter(isVisible);
  const unmute = controls.find(control => {
    const label = normalizeAscii(
      control.getAttribute('aria-label') ||
      control.querySelector('[aria-label]')?.getAttribute('aria-label') ||
      control.innerText ||
      ''
    );
    return unmuteLabels.has(label);
  });
  if (unmute) clickElement(unmute);

  let videos = 0;
  for (const video of Array.from(document.querySelectorAll('video'))) {
    videos += 1;
    try {
      video.muted = false;
      video.volume = 1;
      await video.play();
    } catch (_) {}
  }
  await delay(1200);
  return {videos, unmuted: Boolean(unmute)};
}
"""
    value = evaluate(cdp, f"({script})()", await_promise=True)
    return value if isinstance(value, dict) else {}


def extract_current_story(cdp, include_debug=False):
    script = f"""
async () => {{
  const targetUsername = {json.dumps(INSTAGRAM_USERNAME)};
  const includeDebug = {json.dumps(bool(include_debug))};
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const clean = value => (value || '').replace(/\\u00a0/g, ' ').replace(/[ \\t]+\\n/g, '\\n').trim();
  await delay(900);

  const pathParts = location.pathname.split('/').filter(Boolean);
  const viewerUsername = pathParts[0] === 'stories' ? (pathParts[1] || '') : '';
  const storyId = pathParts[0] === 'stories' ? (pathParts[2] || '') : '';
  const root = document.querySelector('main') || document.body;
  const bodyText = clean(document.body?.innerText || '');
  const unavailable = /story is unavailable|this story is unavailable|story unavailable|tin nay khong kha dung|tin khong kha dung|khong xem duoc tin/i.test(
    bodyText.normalize('NFD').replace(/[\\u0300-\\u036f]/g, '')
  );
  const uiLines = new Set([
    'Instagram', 'Send message', 'Reply', 'Message', 'More', 'Mute', 'Unmute',
    'Like', 'Pause', 'Play', 'Next', 'Previous', 'Close', 'View profile',
    'Gui tin nhan', 'Tra loi', 'Nhan tin', 'Them', 'Tam dung', 'Phat',
    'Tiep', 'Truoc', 'Dong', 'Xem trang ca nhan', 'Xem tin', 'View story'
  ]);
  const normalizeAscii = value => clean(value).normalize('NFD').replace(/[\\u0300-\\u036f]/g, '');
  const isVisible = element => {{
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity || 1) === 0) return false;
    if (rect.width < 80 || rect.height < 80) return false;
    if (rect.bottom <= 0 || rect.right <= 0) return false;
    if (rect.top >= window.innerHeight || rect.left >= window.innerWidth) return false;
    return true;
  }};
  const rectInfo = element => {{
    const rect = element.getBoundingClientRect();
    return {{
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      area: Math.round(rect.width * rect.height)
    }};
  }};
  const mediaCandidates = [];
  const pushMedia = item => {{
    if (!item.url && !item.blob) return;
    mediaCandidates.push(item);
  }};

  for (const video of Array.from(root.querySelectorAll('video'))) {{
    if (!isVisible(video)) continue;
    const rect = rectInfo(video);
    if (rect.area < 40000) continue;
    const urls = [
      video.currentSrc,
      video.src,
      ...Array.from(video.querySelectorAll('source')).map(source => source.src)
    ].filter(Boolean);
    let pushedUrl = false;
    for (const url of urls) {{
      if (url.startsWith('blob:')) continue;
      pushMedia({{type: 'video', url, extHint: 'mp4', rect}});
      pushedUrl = true;
    }}
    if (!pushedUrl && video.poster) {{
      pushMedia({{type: 'image', url: video.poster, extHint: 'jpg', rect}});
    }}
    if (!pushedUrl && !video.poster) {{
      pushMedia({{type: 'video', url: '', extHint: 'mp4', rect, blob: true}});
    }}
  }}

  for (const img of Array.from(root.querySelectorAll('img'))) {{
    if (!isVisible(img)) continue;
    const rect = rectInfo(img);
    if (rect.area < 40000) continue;
    const url = img.currentSrc || img.src;
    const alt = img.alt || '';
    if (!url || url.startsWith('data:')) continue;
    if (/profile picture|avatar/i.test(alt)) continue;
    if (rect.width < 150 || rect.height < 150) continue;
    pushMedia({{type: 'image', url, extHint: 'jpg', alt, rect}});
  }}

  const now = performance.now();
  for (const entry of performance.getEntriesByType('resource')) {{
    const rawUrl = entry.name || '';
    if (!/^https?:/i.test(rawUrl)) continue;
    if (!/(cdninstagram|fbcdn|instagram)/i.test(rawUrl)) continue;
    if (/static\\.cdninstagram\\.com|rsrc\\.php|emoji|profile_pic|s150x150/i.test(rawUrl)) continue;
    if (entry.responseEnd && now - entry.responseEnd > 60000) continue;
    let url = rawUrl;
    try {{
      const parsedUrl = new URL(rawUrl);
      parsedUrl.searchParams.delete('bytestart');
      parsedUrl.searchParams.delete('byteend');
      url = parsedUrl.href;
    }} catch (_) {{}}
    const initiatorType = entry.initiatorType || '';
    const looksVideo = /video|mp4|bytestart|byteend|dash/i.test(url) || initiatorType === 'video';
    const looksImage = /image|jpg|jpeg|webp|heic|t51\\.29350|t51\\.2885|t51\\.12442/i.test(url) || initiatorType === 'img';
    if (!looksVideo && !looksImage) continue;
    pushMedia({{
      type: looksVideo ? 'video' : 'image',
      url,
      extHint: looksVideo ? 'mp4' : 'jpg',
      resource: true,
      initiatorType,
      rect: {{
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        area: Math.max(50000, Math.round(entry.transferSize || entry.encodedBodySize || 0))
      }}
    }});
  }}

  const seenUrls = new Set();
  const media = mediaCandidates
    .sort((left, right) => (right.rect?.area || 0) - (left.rect?.area || 0))
    .filter(item => {{
      const key = item.url || `blob:${{item.type}}:${{item.rect?.area || 0}}`;
      if (seenUrls.has(key)) return false;
      seenUrls.add(key);
      return true;
    }})
    .slice(0, 8);

  const lines = bodyText
    .split('\\n')
    .map(line => clean(line))
    .filter(Boolean);
  const storyText = lines
    .filter(line => {{
      const ascii = normalizeAscii(line);
      if (!ascii || ascii === targetUsername) return false;
      if (ascii === viewerUsername) return false;
      if (uiLines.has(ascii)) return false;
      if (/^\\d+\\s*(s|m|h|d|giay|phut|gio|ngay)$/i.test(ascii)) return false;
      if (/^\\d+\\s*(sec|secs|min|mins|hr|hrs)$/i.test(ascii)) return false;
      if (/^\\d{{1,2}}:\\d{{2}}/.test(ascii)) return false;
      if (/^Xem duoi ten/i.test(ascii)) return false;
      if (/se biet la ban da xem tin cua ho/i.test(ascii)) return false;
      return true;
    }})
    .slice(0, 30)
    .join('\\n');

  return {{
    viewerUsername,
    isTarget: viewerUsername.toLowerCase() === targetUsername.toLowerCase(),
    storyId,
    storyUrl: location.href.split('?')[0],
    unavailable,
    text: storyText,
    media,
    debugText: includeDebug ? bodyText : '',
    debugHtml: includeDebug && root ? (root.outerHTML || '').slice(0, 2000000) : ''
  }};
}}
"""
    value = evaluate(cdp, f"({script})()", await_promise=True)
    if not isinstance(value, dict):
        return {}

    value["viewerUsername"] = value.get("viewerUsername", "").strip()
    value["storyId"] = value.get("storyId", "").strip()
    value["storyUrl"] = value.get("storyUrl", "").strip()
    value["text"] = value.get("text", "").strip()
    value["media"] = value.get("media", [])
    value["debugText"] = value.get("debugText", "")
    value["debugHtml"] = value.get("debugHtml", "")
    return value


def click_next_story(cdp):
    script = r"""
async () => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const before = location.href;
  const normalizeAscii = value => (value || '').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const labels = new Set([
    'Next',
    'Tiep',
    'Story tiep theo',
    'Next story',
    'Go to next story'
  ]);
  const isVisible = element => {
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    return (
      rect.width > 10 &&
      rect.height > 10 &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < window.innerHeight &&
      rect.left < window.innerWidth &&
      style.display !== 'none' &&
      style.visibility !== 'hidden'
    );
  };
  const clickElement = element => {
    element.scrollIntoView?.({block: 'center', inline: 'center'});
    const rect = element.getBoundingClientRect();
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      element.dispatchEvent(new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: x,
        clientY: y
      }));
    }
  };

  const controls = Array.from(document.querySelectorAll('button, [role="button"], [aria-label]'))
    .filter(isVisible);
  const next = controls.find(control => {
    const label = normalizeAscii(
      control.getAttribute('aria-label') ||
      control.querySelector('[aria-label]')?.getAttribute('aria-label') ||
      control.innerText ||
      ''
    );
    return labels.has(label);
  });

  if (next) {
    clickElement(next);
  } else {
    const x = Math.round(window.innerWidth * 0.78);
    const y = Math.round(window.innerHeight * 0.50);
    const target = document.elementFromPoint(x, y) || document.body;
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      target.dispatchEvent(new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: x,
        clientY: y
      }));
    }
  }

  await delay(1500);
  return {
    clicked: true,
    before,
    after: location.href
  };
}
"""
    value = evaluate(cdp, f"({script})()", await_promise=True)
    return value if isinstance(value, dict) else {"clicked": False, "before": "", "after": ""}


def story_key(story):
    media_urls = [item.get("url", "") for item in story.get("media", []) if item.get("url")]
    raw = story.get("storyId") or "\n".join(
        [
            story.get("storyUrl", ""),
            media_urls[0] if media_urls else "",
            story.get("text", ""),
        ]
    )
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]


def parse_instagram_efg(url):
    try:
        parsed = urllib.parse.urlparse(url)
        query = urllib.parse.parse_qs(parsed.query)
        value = (query.get("efg") or [""])[0]
        if not value:
            return {}
        padding = "=" * (-len(value) % 4)
        decoded = base64.urlsafe_b64decode((value + padding).encode("ascii"))
        return json.loads(decoded.decode("utf-8"))
    except Exception:
        return {}


def media_rank(media):
    rect = media.get("rect") or {}
    return int(rect.get("area") or 0)


def prune_media_items(media_items):
    if not media_items:
        return []

    direct_items = [item for item in media_items if item.get("url") and not item.get("resource")]
    resource_items = [item for item in media_items if item.get("url") and item.get("resource")]
    blob_items = [item for item in media_items if item.get("blob") and not item.get("url")]

    selected = list(direct_items)
    resource_videos = [item for item in resource_items if item.get("type") == "video"]
    resource_images = [item for item in resource_items if item.get("type") == "image"]

    if resource_videos:
        video_tracks = []
        audio_tracks = []
        unknown_tracks = []
        for item in resource_videos:
            metadata = parse_instagram_efg(item.get("url", ""))
            item["metadata"] = metadata
            tag = str(metadata.get("vencode_tag", "")).lower()
            bitrate = int(metadata.get("bitrate") or media_rank(item) or 0)
            item["_rank"] = bitrate
            if "audio" in tag:
                item["type"] = "audio"
                item["extHint"] = item.get("extHint") or "m4a"
                audio_tracks.append(item)
            elif tag:
                item["type"] = "video"
                video_tracks.append(item)
            else:
                unknown_tracks.append(item)

        if video_tracks:
            selected.append(max(video_tracks, key=lambda item: item.get("_rank", 0)))
        if audio_tracks:
            selected.append(max(audio_tracks, key=lambda item: item.get("_rank", 0)))
        if not video_tracks and not audio_tracks and unknown_tracks:
            selected.extend(sorted(unknown_tracks, key=media_rank, reverse=True)[:2])

    has_video_or_audio = any(item.get("type") in {"audio", "video"} for item in selected)
    if resource_images and not has_video_or_audio and not any(item.get("type") == "image" for item in selected):
        selected.append(max(resource_images, key=media_rank))

    if not selected and blob_items:
        selected.extend(blob_items[:1])

    seen = set()
    result = []
    for item in selected:
        key = item.get("url") or f"blob:{item.get('type')}:{media_rank(item)}"
        if key in seen:
            continue
        seen.add(key)
        item.pop("_rank", None)
        result.append(item)

    return result


def sanitize_folder_name(value):
    cleaned = re.sub(r"[^A-Za-z0-9_.-]+", "_", value).strip("._")
    return cleaned[:120] or "story"


def username_from_url(url):
    if not url:
        return ""
    try:
        parsed = urllib.parse.urlparse(url)
        parts = [part for part in parsed.path.split("/") if part]
        if not parts:
            return ""
        if parts[0].lower() == "stories" and len(parts) > 1:
            return parts[1]
        return parts[0]
    except Exception:
        return ""


def configure_target(username="", url="", debug_port=None, profile_dir=""):
    global INSTAGRAM_USERNAME, INSTAGRAM_PROFILE_URL, INSTAGRAM_STORIES_URL, DEBUG_PORT, PROFILE_DIR

    resolved_username = username_from_url(url) or username or INSTAGRAM_USERNAME
    INSTAGRAM_USERNAME = resolved_username.strip().strip("@/")
    INSTAGRAM_PROFILE_URL = f"https://www.instagram.com/{INSTAGRAM_USERNAME}/"
    INSTAGRAM_STORIES_URL = f"https://www.instagram.com/stories/{INSTAGRAM_USERNAME}/"
    if debug_port is not None:
        DEBUG_PORT = int(debug_port)
    if profile_dir:
        PROFILE_DIR = profile_dir


def get_account_output_dir():
    account_dir = os.path.join(DATA_DIR, sanitize_folder_name(INSTAGRAM_USERNAME))
    os.makedirs(account_dir, exist_ok=True)
    return account_dir


def create_run_dir():
    stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
    run_dir = os.path.join(get_account_output_dir(), stamp)
    os.makedirs(run_dir, exist_ok=True)
    return run_dir


def get_story_output_dir(run_dir, story):
    index = story.get("index", 0)
    story_id = sanitize_folder_name(story.get("storyId") or f"story_hash_{story_key(story)}")
    output_dir = os.path.join(run_dir, f"{index:02d}_{story_id}")
    os.makedirs(output_dir, exist_ok=True)
    return output_dir


def write_story_files(output_dir, story):
    lines = [story.get("text", "").strip() or "(khong co text overlay)"]
    if story.get("storyUrl"):
        lines.extend(["", f"Story URL: {story['storyUrl']}"])
    if story.get("storyId"):
        lines.append(f"Story ID: {story['storyId']}")

    content_path = os.path.join(output_dir, "content.txt")
    with open(content_path, "w", encoding="utf-8") as file:
        file.write("\n".join(lines).strip() + "\n")

    return content_path


def capture_screenshot(cdp, output_dir):
    cdp.call("Page.enable")
    result = cdp.call(
        "Page.captureScreenshot",
        {
            "format": "jpeg",
            "quality": 92,
            "captureBeyondViewport": False,
        },
    )
    data = result.get("data", "")
    if not data:
        return ""

    output_path = os.path.join(output_dir, "screenshot.jpg")
    with open(output_path, "wb") as file:
        file.write(base64.b64decode(data))
    return output_path


def fetch_media_as_data_url(cdp, url):
    script = f"""
async () => {{
  try {{
    const response = await fetch({json.dumps(url)}, {{credentials: 'include'}});
    if (!response.ok) {{
      return {{ok: false, status: response.status, error: response.statusText || 'fetch failed'}};
    }}

    const blob = await response.blob();
    const dataUrl = await new Promise((resolve, reject) => {{
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    }});

    return {{
      ok: true,
      mime: blob.type || response.headers.get('content-type') || '',
      dataUrl
    }};
  }} catch (error) {{
    return {{ok: false, status: 0, error: String(error)}};
  }}
}}
"""
    return evaluate(cdp, f"({script})()", await_promise=True) or {}


def extension_for_media(media_type, mime_type, ext_hint):
    if mime_type:
        mime_type = mime_type.split(";", 1)[0].strip()
        extension = mimetypes.guess_extension(mime_type)
        if extension:
            return extension

    if ext_hint:
        return f".{ext_hint.lstrip('.')}"

    if media_type == "video":
        return ".mp4"
    return ".jpg"


def save_data_url(data_url, output_path):
    header, encoded = data_url.split(",", 1)
    with open(output_path, "wb") as file:
        file.write(base64.b64decode(encoded))

    mime_type = ""
    if header.startswith("data:") and ";base64" in header:
        mime_type = header[len("data:") : header.index(";base64")]
    return mime_type


def download_url_direct(url, output_path):
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": (
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/125.0.0.0 Safari/537.36"
            ),
            "Referer": "https://www.instagram.com/",
        },
    )
    with urllib.request.urlopen(request, timeout=45) as response:
        with open(output_path, "wb") as file:
            shutil.copyfileobj(response, file)
        return response.headers.get("content-type", "")


def is_audio_media(media):
    metadata = media.get("metadata") or {}
    tag = str(metadata.get("vencode_tag", "")).lower()
    return media.get("type") == "audio" or "audio" in tag


def is_video_media(media):
    metadata = media.get("metadata") or {}
    tag = str(metadata.get("vencode_tag", "")).lower()
    return media.get("type") == "video" and "audio" not in tag


def mux_audio_video(video_path, audio_path, output_path):
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg and os.path.exists("/opt/homebrew/bin/ffmpeg"):
        ffmpeg = "/opt/homebrew/bin/ffmpeg"
    if not ffmpeg:
        raise RuntimeError(
            "Instagram tra ve audio/video tach rieng nhung may chua co ffmpeg de ghep. "
            "Cai ffmpeg roi chay lai script."
        )

    command = [
        ffmpeg,
        "-y",
        "-i",
        video_path,
        "-i",
        audio_path,
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        output_path,
    ]
    process = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if process.returncode != 0:
        raise RuntimeError(f"Khong ghep duoc audio/video bang ffmpeg:\n{process.stderr.strip()}")
    return output_path


def finalize_story_media(saved_entries, output_dir):
    if not saved_entries:
        return []

    video_entries = [entry for entry in saved_entries if is_video_media(entry["media"])]
    audio_entries = [entry for entry in saved_entries if is_audio_media(entry["media"])]
    other_entries = [entry for entry in saved_entries if entry not in video_entries and entry not in audio_entries]

    if video_entries and audio_entries:
        video_entry = video_entries[0]
        audio_entry = audio_entries[0]
        output_path = os.path.join(output_dir, "story.mp4")
        print("Dang ghep video + audio story thanh 1 file output...")
        mux_audio_video(video_entry["path"], audio_entry["path"], output_path)
        for entry in video_entries + audio_entries:
            if entry["path"] != output_path:
                try:
                    os.remove(entry["path"])
                except FileNotFoundError:
                    pass
        return [output_path] + [entry["path"] for entry in other_entries]

    if len(video_entries) == 1 and not audio_entries and not other_entries:
        source_path = video_entries[0]["path"]
        output_path = os.path.join(output_dir, "story.mp4")
        if source_path != output_path:
            os.replace(source_path, output_path)
        return [output_path]

    return [entry["path"] for entry in saved_entries]


def download_media_files(cdp, media_items, output_dir):
    saved_entries = []
    seen_urls = set()
    media_number = 0
    for media in media_items:
        url = media.get("url", "")
        if not url or url in seen_urls:
            continue
        seen_urls.add(url)
        media_number += 1

        media_type = media.get("type", "image")
        print(f"Dang tai {media_type} story media #{media_number}...")
        payload = fetch_media_as_data_url(cdp, url)
        if not payload.get("ok"):
            extension = extension_for_media(media_type, "", media.get("extHint", ""))
            filename = f"{media_number:02d}_{media_type}{extension}"
            output_path = os.path.join(output_dir, filename)
            if os.path.exists(output_path):
                saved_entries.append({"path": output_path, "media": media})
                continue
            try:
                download_url_direct(url, output_path)
                saved_entries.append({"path": output_path, "media": media})
                continue
            except Exception as error:
                print(f"Bo qua media #{media_number}: {payload.get('error', 'khong tai duoc')}; direct={error}")
                continue

        data_url = payload.get("dataUrl", "")
        if not data_url.startswith("data:") or "," not in data_url:
            print(f"Bo qua media #{media_number}: du lieu tra ve khong hop le")
            continue

        mime_type = payload.get("mime", "")
        if not mime_type:
            mime_type = data_url[len("data:") : data_url.index(";base64")]

        extension = extension_for_media(media_type, mime_type, media.get("extHint", ""))
        filename = f"{media_number:02d}_{media_type}{extension}"
        output_path = os.path.join(output_dir, filename)
        if os.path.exists(output_path):
            saved_entries.append({"path": output_path, "media": media})
            continue

        save_data_url(data_url, output_path)
        saved_entries.append({"path": output_path, "media": media})

    return finalize_story_media(saved_entries, output_dir)


def write_metadata_file(run_dir, stories):
    metadata_path = os.path.join(run_dir, "metadata.json")
    compact_stories = []
    for story in stories:
        compact_stories.append(
            {
                "index": story.get("index"),
                "viewerUsername": story.get("viewerUsername"),
                "storyId": story.get("storyId"),
                "storyUrl": story.get("storyUrl"),
                "text": story.get("text"),
                "media": story.get("media", []),
                "outputDir": story.get("outputDir"),
                "contentPath": story.get("contentPath"),
                "screenshotPath": story.get("screenshotPath"),
                "savedFiles": story.get("savedFiles", []),
            }
        )

    write_json_file(
        metadata_path,
        {
            "username": INSTAGRAM_USERNAME,
            "storiesUrl": INSTAGRAM_STORIES_URL,
            "createdAt": datetime.datetime.now().isoformat(timespec="seconds"),
            "count": len(stories),
            "stories": compact_stories,
        },
    )
    return metadata_path


def get_page_debug_text(cdp):
    script = r"""
(() => ({
  url: location.href,
  title: document.title,
  text: (document.body?.innerText || '').split('\n').slice(0, 260).join('\n'),
  links: Array.from(document.querySelectorAll('a[href]'))
    .map((anchor, index) => ({
      index,
      href: anchor.href,
      text: (anchor.innerText || anchor.getAttribute('aria-label') || '').slice(0, 300)
    }))
    .slice(0, 40)
}))()
"""
    value = evaluate(cdp, script)
    return value if isinstance(value, dict) else {}


def collect_stories(cdp, run_dir, include_debug=False):
    stories = []
    seen_keys = set()

    for _attempt in range(MAX_STORIES):
        click_view_story_prompt(cdp)
        wait_for_story_ready(cdp)
        ensure_story_audio_requested(cdp)
        story = extract_current_story(cdp, include_debug=include_debug)
        if not story:
            break

        if story.get("unavailable"):
            if not stories:
                print("Instagram bao story khong kha dung hoac profile hien khong co story 24h.")
            break

        if not story.get("isTarget"):
            if not stories:
                print("Trang story hien tai khong phai cua profile can lay.")
                print("Viewer username:", story.get("viewerUsername", ""))
                print("URL:", story.get("storyUrl", ""))
            break

        story["media"] = prune_media_items(story.get("media", []))
        key = story_key(story)
        if key in seen_keys:
            print("Gap lai story da luu, dung vong lap.")
            break

        seen_keys.add(key)
        story["index"] = len(stories) + 1
        output_dir = get_story_output_dir(run_dir, story)
        story["outputDir"] = output_dir
        content_path = write_story_files(output_dir, story)
        saved_files = download_media_files(cdp, story.get("media", []), output_dir)
        screenshot_path = ""
        if not saved_files:
            screenshot_path = capture_screenshot(cdp, output_dir)
        story["contentPath"] = content_path
        story["screenshotPath"] = screenshot_path
        story["savedFiles"] = saved_files
        stories.append(story)

        print(f"Da luu story #{story['index']}: {output_dir}")
        navigation = click_next_story(cdp)
        if not navigation.get("clicked"):
            break

        next_story = extract_current_story(cdp)
        if not next_story.get("isTarget"):
            break
        if story_key(next_story) == key:
            break

    return stories


def main():
    args = parse_args()
    configure_target(
        username=args.username,
        url=args.url,
        debug_port=args.debug_port,
        profile_dir=args.profile_dir,
    )
    run_dir = create_run_dir()
    print("Dang mo Chrome profile va trang Instagram Stories...")
    print(f"Chi lay story 24h tu URL: {INSTAGRAM_STORIES_URL}")
    runtime_profile, browser_process = open_chrome()

    websocket_url = wait_for_instagram_tab()
    cdp = CDPClient(websocket_url)
    try:
        navigate_to_stories(cdp)
        stories = collect_stories(cdp, run_dir, include_debug=args.debug)
        metadata_path = write_metadata_file(run_dir, stories)
        debug_path = ""
        if args.debug and stories:
            debug_path = write_debug_file(run_dir, "instagram_stories_debug_requested", {"stories": stories})

        if not stories:
            print("Khong lay duoc story 24h nao.")
            print("Hay kiem tra profile co story dang active va Chrome profile da dang nhap Instagram.")
            debug = get_page_debug_text(cdp)
            debug_path = write_debug_file(run_dir, "instagram_stories_not_found", {"page": debug})
            print("\n===== DEBUG TRANG HIEN TAI =====\n")
            print("URL:", debug.get("url", ""))
            print("TITLE:", debug.get("title", ""))
            print(debug.get("text", ""))
            print("\nDebug da luu:", debug_path)
            return 1

        print("\n===== OUTPUT FOLDER =====\n")
        print(run_dir)
        print("\n===== METADATA =====\n")
        print(metadata_path)
        if debug_path:
            print("\n===== DEBUG DA LUU =====\n")
            print(debug_path)
        print("\n===== STORIES DA LUU =====\n")
        for story in stories:
            print(f"#{story.get('index')}: {story.get('outputDir')}")
            if story.get("screenshotPath"):
                print(f"  screenshot: {story['screenshotPath']}")
            for path in story.get("savedFiles", []):
                print(f"  media: {path}")
        return 0
    finally:
        cdp.close()
        terminate_browser_process(browser_process)
        cleanup_runtime_profile(runtime_profile)


if __name__ == "__main__":
    raise SystemExit(main())
