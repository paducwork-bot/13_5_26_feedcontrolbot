#!/usr/bin/env python3
# ruff: noqa: E501

from __future__ import annotations

import base64
import datetime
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
from pathlib import Path

from feedcrawler.ingestion import (
    candidate_history_keys,
    extract_social_post_id,
    filter_new_candidates,
    history_ids_from_env,
    normalize_candidate,
)
from feedcrawler.paths import sanitize_path_part, write_crawl_marker


PROFILE_DIR = "/Volumes/WD_BLACK/System/Chrome_Profiles/Profile_01"
THREADS_URL = "https://www.threads.com/@huyentrangtrf"
DEBUG_PORT = 9225
CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
CHROME_RUNTIME_TEMP_DIR = "/Volumes/WD_BLACK/System/Temp"

SCRIPT_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = SCRIPT_DIR.parents[1]
DATA_DIR = os.path.abspath(os.environ.get("DATA_DIR", str(PROJECT_ROOT / "data")))
MEDIA_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".mp4", ".mov", ".m4v", ".webm"}


def env_int(name, default):
    raw_value = os.environ.get(name, "").strip()
    if not raw_value:
        return default
    try:
        return int(raw_value)
    except ValueError:
        return default


PROFILE_DIR = os.environ.get("CHROME_PROFILE_DIR", PROFILE_DIR)
THREADS_URL = os.environ.get("THREADS_URL", THREADS_URL)
DEBUG_PORT = env_int("THREADS_CHROME_DEBUG_PORT", DEBUG_PORT)
CHROME_BIN = os.environ.get("CHROME_BIN", CHROME_BIN)
CHROME_RUNTIME_TEMP_DIR = os.environ.get("CHROME_RUNTIME_TEMP_DIR", CHROME_RUNTIME_TEMP_DIR)


def _arg(args, name, default=None):
    return getattr(args, name, default) if args is not None else default


def normalize_threads_url(value):
    raw = (value or "").strip()
    if not raw:
        return ""
    parsed = urllib.parse.urlparse(raw if re.match(r"^https?://", raw, re.I) else f"https://{raw}")
    host = (parsed.hostname or "").lower()
    path = re.sub(r"/+", "/", parsed.path or "/")
    if path != "/":
        path = path.rstrip("/")
    return urllib.parse.urlunparse((parsed.scheme or "https", host, path, "", parsed.query, ""))


def is_threads_host(host):
    host = (host or "").lower().lstrip(".")
    return host in {"threads.com", "threads.net"} or host.endswith(".threads.com") or host.endswith(".threads.net")


def threads_username_from_url(value):
    try:
        parsed = urllib.parse.urlparse(
            value if re.match(r"^https?://", value or "", re.I) else f"https://{value}"
        )
    except ValueError:
        return ""
    for part in (parsed.path or "").split("/"):
        if part.startswith("@") and len(part) > 1:
            return urllib.parse.unquote(part[1:])
    return ""


def threads_profile_key(profile_url):
    username = threads_username_from_url(profile_url)
    if username:
        return sanitize_path_part(username, "threads_profile")
    try:
        parsed = urllib.parse.urlparse(profile_url)
    except ValueError:
        return "threads_profile"
    return sanitize_path_part((parsed.hostname or "threads_profile").removeprefix("www."))


def threads_profile_url_from_post(post_url, fallback=""):
    username = threads_username_from_url(post_url) or threads_username_from_url(fallback)
    if not username:
        return fallback or THREADS_URL
    return f"https://www.threads.com/@{username}"


def clean_threads_post_url(value):
    normalized = normalize_threads_url(value)
    if not normalized:
        return ""
    try:
        parsed = urllib.parse.urlparse(normalized)
    except ValueError:
        return normalized
    return urllib.parse.urlunparse((parsed.scheme or "https", parsed.netloc, parsed.path, "", "", ""))


def is_threads_post_url(value):
    return bool(extract_social_post_id("threads", value))


def crawler_history_ids():
    return history_ids_from_env()


def history_has_post(platform, post_id):
    if not post_id:
        return False
    history = crawler_history_ids()
    return f"{platform}:{post_id}" in history or str(post_id) in history


def _configure_runtime(output_dir=None, debug_port=None, profile_dir=""):
    global DATA_DIR, DEBUG_PORT, PROFILE_DIR
    if output_dir:
        DATA_DIR = os.path.abspath(output_dir)
    if debug_port is not None:
        DEBUG_PORT = int(debug_port)
    if profile_dir:
        PROFILE_DIR = profile_dir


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


def copy_profile_to_temp():
    if not os.path.isdir(PROFILE_DIR):
        raise FileNotFoundError(f"Khong tim thay folder profile: {PROFILE_DIR}")

    os.makedirs(CHROME_RUNTIME_TEMP_DIR, exist_ok=True)
    runtime_profile = tempfile.mkdtemp(
        prefix="chrome_profile_01_threads_runtime_",
        dir=CHROME_RUNTIME_TEMP_DIR,
    )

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

    print("Dang copy profile sang folder tam de tranh bi khoa profile...")
    shutil.copytree(PROFILE_DIR, runtime_profile, dirs_exist_ok=True, ignore=ignore)
    return runtime_profile


def open_chrome(target_url, debug_port=None):
    runtime_profile = copy_profile_to_temp()
    chrome_args = [
        f"--remote-debugging-port={int(debug_port or DEBUG_PORT)}",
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


def _page_matches_target(page_url, target_url):
    try:
        page = urllib.parse.urlparse(page_url)
        target = urllib.parse.urlparse(target_url)
    except ValueError:
        return False
    if not is_threads_host(page.hostname or ""):
        return False

    page_path = (page.path or "").strip("/").lower()
    target_path = (target.path or "").strip("/").lower()
    if target_path and target_path in page_path:
        return True

    target_post_id = extract_social_post_id("threads", target_url)
    if target_post_id and target_post_id.lower() in page_path:
        return True

    target_username = threads_username_from_url(target_url).lower()
    return bool(target_username and page_path.startswith(f"@{target_username}"))


def wait_for_threads_tab(target_url, debug_port=None):
    deadline = time.time() + 45
    list_url = f"http://127.0.0.1:{int(debug_port or DEBUG_PORT)}/json/list"

    while time.time() < deadline:
        try:
            pages = get_json(list_url)
            for page in pages:
                page_url = page.get("url", "")
                if _page_matches_target(page_url, target_url):
                    return page["webSocketDebuggerUrl"]
        except (urllib.error.URLError, TimeoutError, ConnectionError, socket.timeout):
            pass
        time.sleep(1)

    raise TimeoutError("Khong ket noi duoc tab Threads qua Chrome DevTools.")


def is_transient_context_error(error):
    message = str(error)
    return (
        "Cannot find default execution context" in message
        or "Execution context was destroyed" in message
        or "Cannot access a disposed object" in message
        or "Inspected target navigated or closed" in message
    )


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
            if not is_transient_context_error(error):
                raise
        time.sleep(1)

    raise TimeoutError("Trang Threads chua san sang de doc DOM.")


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


def fetch_threads_metadata(profile_url=None, limit=5, debug=False, debug_port=None, profile_dir=""):
    target_url = normalize_threads_url(profile_url or THREADS_URL)
    if not target_url:
        return []
    if is_threads_post_url(target_url):
        return [
            normalize_candidate(
                "threads",
                {
                    "url": clean_threads_post_url(target_url),
                    "kind": "post",
                    "profile_url": threads_profile_url_from_post(target_url, target_url),
                },
            )
        ]

    _configure_runtime(debug_port=debug_port, profile_dir=profile_dir)
    runtime_profile = None
    browser_process = None
    cdp = None
    try:
        runtime_profile, browser_process = open_chrome(target_url, debug_port=debug_port)
        websocket_url = wait_for_threads_tab(target_url, debug_port=debug_port)
        cdp = CDPClient(websocket_url)
        wait_for_dom(cdp)
        username = threads_username_from_url(target_url)
        script = r"""
async payload => {
  const limit = payload.limit || 5;
  const username = (payload.username || '').toLowerCase();
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const clean = value => (value || '').replace(/\u00a0/g, ' ').trim();
  const postIdFromHref = href => {
    try {
      const url = new URL(href, location.href);
      const match = url.pathname.match(/\/(?:@[^/]+\/post|post|t)\/([^/?#]+)/i);
      return match?.[1] || '';
    } catch (_) {
      return '';
    }
  };
  const isThreadsHost = host => (
    host === 'threads.com' ||
    host === 'www.threads.com' ||
    host === 'threads.net' ||
    host === 'www.threads.net' ||
    host.endsWith('.threads.com') ||
    host.endsWith('.threads.net')
  );
  const cleanUrl = href => {
    try {
      const url = new URL(href, location.href);
      if (!isThreadsHost(url.hostname.toLowerCase())) return '';
      if (!postIdFromHref(url.href)) return '';
      if (username && url.pathname.startsWith('/@')) {
        const owner = decodeURIComponent(url.pathname.split('/').filter(Boolean)[0] || '')
          .replace(/^@/, '')
          .toLowerCase();
        if (owner && owner !== username) return '';
      }
      url.search = '';
      url.hash = '';
      return url.href;
    } catch (_) {
      return '';
    }
  };
  const rootForAnchor = anchor => {
    const pressable = anchor.closest('[data-pressable-container="true"]');
    if (pressable) return pressable;
    const article = anchor.closest('article, [role="article"]');
    if (article) return article;
    let node = anchor;
    let best = anchor;
    for (let depth = 0; depth < 12 && node; depth++) {
      const rect = node.getBoundingClientRect();
      const text = node.innerText || '';
      if (
        rect.width >= 260 &&
        rect.height >= 40 &&
        rect.height <= 4000 &&
        text.includes(clean(anchor.innerText || anchor.textContent || ''))
      ) {
        best = node;
      }
      if (node.tagName?.toLowerCase() === 'main') break;
      node = node.parentElement;
    }
    return best;
  };
  const hasPinnedSignal = root => {
    const text = clean(root?.innerText || root?.textContent || '').toLowerCase();
    if (text.includes('pinned') || text.includes('da ghim') || text.includes('ghim')) return true;
    const labels = Array.from(root?.querySelectorAll?.('[aria-label], [title], svg title') || [])
      .map(node => clean(node.getAttribute?.('aria-label') || node.getAttribute?.('title') || node.textContent || '').toLowerCase())
      .join(' ');
    return labels.includes('pinned') || labels.includes('da ghim') || labels.includes('ghim');
  };
  const collect = () => {
    const seen = new Set();
    const rows = [];
    const anchors = Array.from(document.querySelectorAll('main a[href*="/post/"], main a[href*="/t/"], a[href*="/post/"], a[href*="/t/"]'));
    for (const anchor of anchors) {
      const url = cleanUrl(anchor.href || anchor.getAttribute('href') || '');
      if (!url) continue;
      const postId = postIdFromHref(url);
      if (!postId || seen.has(postId)) continue;
      seen.add(postId);
      const root = rootForAnchor(anchor);
      const rect = root.getBoundingClientRect();
      rows.push({
        url,
        post_id: postId,
        kind: 'post',
        pinned: hasPinnedSignal(root),
        top: Math.round(rect.top),
        left: Math.round(rect.left)
      });
    }
    rows.sort((left, right) => {
      if (Math.abs(left.top - right.top) > 8) return left.top - right.top;
      return left.left - right.left;
    });
    let leadingPinnedCount = 0;
    while (leadingPinnedCount < rows.length && rows[leadingPinnedCount].pinned) {
      leadingPinnedCount += 1;
    }
    return rows.slice(leadingPinnedCount).filter(row => !row.pinned).slice(0, limit);
  };

  window.scrollTo(0, 0);
  await delay(2500);
  let rows = collect();
  for (let pass = 0; pass < 8 && rows.length < limit; pass++) {
    window.scrollBy(0, 800);
    await delay(1200);
    rows = collect();
  }
  return rows.slice(0, limit);
}
"""
        value = evaluate(
            cdp,
            f"({script})({json.dumps({'limit': int(limit), 'username': username})})",
            await_promise=True,
            timeout=70,
        )
        candidates = []
        for item in value if isinstance(value, list) else []:
            if not isinstance(item, dict) or not item.get("url"):
                continue
            item["profile_url"] = target_url
            candidates.append(normalize_candidate("threads", item))
        return candidates[:limit]
    finally:
        if cdp is not None:
            cdp.close()
        terminate_browser_process(browser_process)
        cleanup_runtime_profile(runtime_profile)


def extract_threads_post(cdp, include_debug=False):
    wait_for_dom(cdp)
    script = r"""
async includeDebug => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const clean = value => (value || '')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const uniquePush = (items, item, key) => {
    if (!key || items.some(existing => existing.url === key)) return;
    items.push(item);
  };
  const canonicalUrl = () => {
    try {
      const canonical = document.querySelector('link[rel="canonical"]')?.href || location.href;
      const url = new URL(canonical, location.href);
      url.search = '';
      url.hash = '';
      return url.href;
    } catch (_) {
      return location.href.split('?')[0].split('#')[0];
    }
  };
  const postIdFromHref = href => {
    try {
      const url = new URL(href, location.href);
      const match = url.pathname.match(/\/(?:@[^/]+\/post|post|t)\/([^/?#]+)/i);
      return match?.[1] || '';
    } catch (_) {
      return '';
    }
  };
  const usernameFromHref = href => {
    try {
      const url = new URL(href, location.href);
      const part = url.pathname.split('/').filter(Boolean).find(value => value.startsWith('@')) || '';
      return decodeURIComponent(part.replace(/^@/, ''));
    } catch (_) {
      return '';
    }
  };
  const postUrl = canonicalUrl();
  const currentPostId = postIdFromHref(postUrl);
  const username = usernameFromHref(postUrl);
  const rootForAnchor = anchor => {
    const pressable = anchor.closest('[data-pressable-container="true"]');
    if (pressable) return pressable;
    const article = anchor.closest('article, [role="article"]');
    if (article) return article;
    let node = anchor;
    let best = anchor;
    for (let depth = 0; depth < 14 && node; depth++) {
      const rect = node.getBoundingClientRect();
      if (rect.width >= 280 && rect.height >= 80 && rect.height <= 5000) {
        best = node;
      }
      if (node.tagName?.toLowerCase() === 'main') break;
      node = node.parentElement;
    }
    return best;
  };
  const findPostRoot = () => {
    const mainPostRoot = document.querySelector(
      '[data-pagelet^="threads_post_page"] [data-pressable-container="true"]'
    );
    if (mainPostRoot) {
      const text = clean(mainPostRoot.innerText || mainPostRoot.textContent || '').toLowerCase();
      if (!username || text.includes(username.toLowerCase())) return mainPostRoot;
    }
    if (currentPostId) {
      const anchors = Array.from(document.querySelectorAll('a[href]'))
        .filter(anchor => postIdFromHref(anchor.href || anchor.getAttribute('href') || '') === currentPostId)
        .sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top);
      const roots = [];
      for (const anchor of anchors) {
        const root = rootForAnchor(anchor);
        const rect = root.getBoundingClientRect();
        const text = clean(root.innerText || root.textContent || '').toLowerCase();
        if (
          rect.width >= 280 &&
          rect.height >= 80 &&
          (!username || text.includes(username.toLowerCase()))
        ) {
          roots.push({
            root,
            pressable: root.matches?.('[data-pressable-container="true"]'),
            area: rect.width * rect.height,
            top: rect.top
          });
        }
      }
      roots.sort((left, right) => {
        if (left.pressable !== right.pressable) return left.pressable ? -1 : 1;
        if (Math.abs(left.area - right.area) > 1) return left.area - right.area;
        return left.top - right.top;
      });
      if (roots.length) return roots[0].root;
    }
    const articles = Array.from(document.querySelectorAll('article, [role="article"]'))
      .filter(article => {
        const rect = article.getBoundingClientRect();
        return rect.width >= 280 && rect.height >= 120 && rect.bottom > 0 && rect.top < window.innerHeight * 2;
      })
      .sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top);
    return articles[0] || document.querySelector('main') || document.body;
  };
  const profileNameFromMeta = () => {
    const title = clean(
      document.querySelector('meta[property="og:title"]')?.content ||
      document.querySelector('meta[name="twitter:title"]')?.content ||
      document.title ||
      ''
    );
    return clean(
      title
        .replace(/\s*\|\s*Threads\s*$/i, '')
        .replace(/\s*on Threads\s*$/i, '')
        .replace(/\s*-\s*Threads\s*$/i, '')
    );
  };
  const stripMetaDescription = value => {
    let text = clean(value);
    const patterns = [
      /^.+?\s+on Threads:\s*["“](.*)["”]\s*$/is,
      /^.+?\s+tr[eê]n Threads:\s*["“](.*)["”]\s*$/is,
      /^Threads:\s*["“](.*)["”]\s*$/is
    ];
    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match?.[1]) return clean(match[1]);
    }
    return text;
  };
  const textFromMeta = () => {
    const raw = (
      document.querySelector('meta[property="og:description"]')?.content ||
      document.querySelector('meta[name="twitter:description"]')?.content ||
      document.querySelector('meta[name="description"]')?.content ||
      ''
    );
    const text = stripMetaDescription(raw);
    if (!text || /^Log in|^Sign up|^Join Threads/i.test(text)) return '';
    return text;
  };
  const root = findPostRoot();
  root.scrollIntoView?.({block: 'center', inline: 'center'});
  await delay(900);

  const profileName = profileNameFromMeta();
  const ignoredLines = new Set([
    'Threads', 'Log in', 'Sign up', 'Continue with Instagram', 'Get Threads',
    'Follow', 'Following', 'Message', 'More', 'Options', 'Share',
    'Like', 'Reply', 'Repost', 'Quote', 'Send', 'Save', 'Post',
    'Theo doi', 'Theo dõi', 'Dang theo doi', 'Đang theo dõi',
    'Tra loi', 'Trả lời', 'Dang lai', 'Đăng lại', 'Chia se', 'Chia sẻ',
    'Thich', 'Thích', 'Luu', 'Lưu', 'Bai viet', 'Bài viết',
    'View replies', 'View activity', 'Suggested for you'
  ]);
  const isCountLine = line => (
    /^\d+([.,]\d+)?[KMB]?\s*(likes?|replies?|views?|reposts?|quotes?)$/i.test(line) ||
    /^\d+([.,]\d+)?[KMB]?\s*(luot thich|lượt thích|phan hoi|phản hồi|luot xem|lượt xem)$/i.test(line) ||
    /^\d+\s*(s|m|h|d|w|mo|y)$/i.test(line) ||
    /^\d+\s*(giay|giây|phut|phút|gio|giờ|ngay|ngày|tuan|tuần|thang|tháng|nam|năm)$/i.test(line)
  );
  const visibleText = () => {
    const lines = clean(root.innerText || '')
      .split('\n')
      .map(line => clean(line.replace('… more', '').replace('... more', '').replace('… Xem thêm', '').replace('... Xem thêm', '')))
      .filter(Boolean);
    const content = [];
    let started = false;
    for (const line of lines) {
      if (ignoredLines.has(line) || isCountLine(line)) {
        if (started && content.length) break;
        continue;
      }
      if (username && line.toLowerCase() === username.toLowerCase()) continue;
      if (username && line.toLowerCase() === `@${username}`.toLowerCase()) continue;
      if (profileName && line === profileName) continue;
      if (/^@[\w.]+$/.test(line)) continue;
      if (/^(View|Hide)\b/i.test(line)) {
        if (started) break;
        continue;
      }
      if (/^(Xem|An|Ẩn)\b/i.test(line) && started) break;
      if (line.length <= 1 && !/[0-9]/.test(line)) continue;
      started = true;
      content.push(line);
      if (content.join('\n').length > 5000) break;
    }
    return clean(content.join('\n'));
  };
  const normalizeMediaUrl = value => {
    try {
      const url = new URL(value, location.href);
      url.searchParams.delete('bytestart');
      url.searchParams.delete('byteend');
      return url.href;
    } catch (_) {
      return value || '';
    }
  };
  const isDirectVideoUrl = value => {
    const lower = (value || '').toLowerCase();
    if (!lower || lower.startsWith('blob:') || lower.startsWith('data:')) return false;
    if (lower.includes('/ajax/') || lower.includes('bootloader') || lower.includes('/rsrc.php/')) return false;
    return (
      lower.includes('.mp4') ||
      lower.includes('.m4v') ||
      lower.includes('.webm') ||
      lower.includes('/o1/v/') ||
      /\/v\/t\d+\//.test(lower)
    );
  };
  const resourceVideoUrls = () => {
    try {
      return performance.getEntriesByType('resource')
        .map(entry => normalizeMediaUrl(entry.name || ''))
        .filter(url => {
          const lower = url.toLowerCase();
          if (!(lower.includes('fbcdn') || lower.includes('cdninstagram'))) return false;
          return isDirectVideoUrl(lower);
        });
    } catch (_) {
      return [];
    }
  };
  const mediaCandidateScore = candidate => {
    const width = Number(candidate?.width || 0);
    const height = Number(candidate?.height || 0);
    const bitrate = Number(candidate?.bandwidth || candidate?.bitrate || 0);
    return (width * height) || bitrate || String(candidate?.url || '').length;
  };
  const bestMediaCandidate = candidates => (
    candidates
      .filter(candidate => candidate?.url)
      .sort((left, right) => mediaCandidateScore(right) - mediaCandidateScore(left))[0] || null
  );
  const imageCandidatesFor = item => [
    ...(Array.isArray(item?.image_versions2?.candidates) ? item.image_versions2.candidates : []),
    ...(Array.isArray(item?.image_versions?.candidates) ? item.image_versions.candidates : [])
  ];
  const mediaFromStructuredPost = post => {
    const sourceItems = Array.isArray(post?.carousel_media) && post.carousel_media.length
      ? post.carousel_media
      : [post];
    const media = [];
    for (const item of sourceItems) {
      const videos = Array.isArray(item?.video_versions)
        ? item.video_versions.filter(version => version?.url)
        : [];
      if (videos.length) {
        const video = bestMediaCandidate(videos);
        const url = normalizeMediaUrl(video?.url || '');
        uniquePush(media, {type: 'video', url, extHint: 'mp4', alt: ''}, url);
        continue;
      }

      const image = bestMediaCandidate(imageCandidatesFor(item));
      const url = normalizeMediaUrl(image?.url || '');
      uniquePush(
        media,
        {type: 'image', url, extHint: 'jpg', alt: item?.accessibility_caption || ''},
        url
      );
    }
    return media.filter(item => item.url);
  };
  const structuredMediaCount = post => (
    Array.isArray(post?.carousel_media) && post.carousel_media.length
      ? post.carousel_media.length
      : ((post?.video_versions || post?.image_versions2 || post?.image_versions) ? 1 : 0)
  );
  const structuredMedia = () => {
    if (!currentPostId) return [];
    const matches = [];
    const walk = (value, depth = 0) => {
      if (!value || depth > 32) return;
      if (Array.isArray(value)) {
        for (const item of value) walk(item, depth + 1);
        return;
      }
      if (typeof value !== 'object') return;
      if (
        value.code === currentPostId &&
        (value.carousel_media || value.video_versions || value.image_versions2 || value.image_versions)
      ) {
        matches.push(value);
      }
      for (const key of Object.keys(value)) {
        walk(value[key], depth + 1);
      }
    };

    for (const script of Array.from(document.querySelectorAll('script[type="application/json"]'))) {
      const raw = script.textContent || '';
      if (!raw.includes(currentPostId)) continue;
      try {
        walk(JSON.parse(raw));
      } catch (_) {}
    }

    matches.sort((left, right) => structuredMediaCount(right) - structuredMediaCount(left));
    for (const match of matches) {
      const media = mediaFromStructuredPost(match);
      if (media.length) return media;
    }
    return [];
  };
  const getMedia = () => {
    const media = [];
    for (const img of Array.from(root.querySelectorAll('img'))) {
      const rect = img.getBoundingClientRect();
      const url = normalizeMediaUrl(img.currentSrc || img.src || '');
      const alt = img.alt || '';
      if (!url || url.startsWith('data:')) continue;
      if (rect.width < 120 || rect.height < 120) continue;
      if (/profile picture|avatar|emoji/i.test(alt)) continue;
      if (url.includes('/rsrc.php/') || url.includes('emoji.php')) continue;
      uniquePush(media, {type: 'image', url, extHint: 'jpg', alt}, url);
    }
    for (const video of Array.from(root.querySelectorAll('video'))) {
      const urls = [
        video.currentSrc,
        video.src,
        ...Array.from(video.querySelectorAll('source')).map(source => source.src)
      ];
      for (const rawUrl of urls) {
        const url = normalizeMediaUrl(rawUrl || '');
        if (isDirectVideoUrl(url)) {
          uniquePush(media, {type: 'video', url, extHint: 'mp4', alt: ''}, url);
        }
      }
      if (video.poster) {
        const poster = normalizeMediaUrl(video.poster);
        uniquePush(media, {type: 'image', url: poster, extHint: 'jpg', alt: ''}, poster);
      }
    }
    for (const url of resourceVideoUrls()) {
      uniquePush(media, {type: 'video', url, extHint: 'mp4', alt: ''}, url);
    }
    return media.slice(0, 12);
  };

  const text = textFromMeta() || visibleText();
  const media = structuredMedia();
  return {
    text,
    profileName,
    username,
    postId: currentPostId,
    postUrl,
    media: media.length ? media : getMedia(),
    debugText: includeDebug ? (root.innerText || document.body?.innerText || '') : '',
    debugHtml: includeDebug ? (root.outerHTML || document.documentElement?.outerHTML || '').slice(0, 2000000) : ''
  };
}
"""
    value = evaluate(cdp, f"({script})({json.dumps(bool(include_debug))})", await_promise=True, timeout=70)
    if not isinstance(value, dict):
        return {
            "text": str(value or "").strip(),
            "profileName": "",
            "username": "",
            "postId": "",
            "postUrl": "",
            "media": [],
            "debugText": "",
            "debugHtml": "",
        }
    value["text"] = value.get("text", "").strip()
    value["profileName"] = value.get("profileName", "").strip()
    value["username"] = value.get("username", "").strip()
    value["postId"] = value.get("postId", "").strip()
    value["postUrl"] = clean_threads_post_url(value.get("postUrl", ""))
    value["media"] = value.get("media", [])
    value["debugText"] = value.get("debugText", "")
    value["debugHtml"] = value.get("debugHtml", "")
    return value


def get_page_debug_text(cdp):
    script = r"""
(() => ({
  url: location.href,
  title: document.title,
  text: (document.body?.innerText || '').split('\n').slice(0, 260).join('\n'),
  postLinks: Array.from(document.querySelectorAll('a[href*="/post/"], a[href*="/t/"]'))
    .map((anchor, index) => ({
      index,
      href: anchor.href,
      text: (anchor.innerText || anchor.getAttribute('aria-label') || '').slice(0, 300),
      rect: (() => {
        const r = anchor.getBoundingClientRect();
        return {x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height)};
      })()
    }))
    .slice(0, 30)
}))()
"""
    value = evaluate(cdp, script)
    return value if isinstance(value, dict) else {}


def _threads_output_dir(output_base, profile_url, post_id):
    output_dir = (
        Path(output_base)
        / "threads"
        / threads_profile_key(profile_url)
        / sanitize_path_part(post_id, "unknown_post")
    )
    output_dir.mkdir(parents=True, exist_ok=True)
    status = "skipped_history" if history_has_post("threads", post_id) else "crawled"
    write_crawl_marker(output_dir, "threads", profile_url, post_id, status=status)
    return str(output_dir)


def threads_existing_data_history_ids(output_base, profile_url):
    profile_dir = Path(output_base) / "threads" / threads_profile_key(profile_url)
    if not profile_dir.is_dir():
        return set()

    history_ids = set()
    for post_dir in profile_dir.iterdir():
        if not post_dir.is_dir() or "__failed_" in post_dir.name:
            continue

        post_id = post_dir.name
        marker_path = post_dir / "crawl_status.json"
        if marker_path.is_file():
            try:
                marker = json.loads(marker_path.read_text(encoding="utf-8"))
                post_id = str(marker.get("post_id") or post_id).strip()
            except (OSError, json.JSONDecodeError):
                post_id = post_dir.name

        if not post_id or not _threads_data_dir_has_payload(post_dir):
            continue

        history_ids.add(post_id)
        history_ids.add(f"threads:{post_id}")

        metadata_path = post_dir / "metadata.json"
        if metadata_path.is_file():
            try:
                metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                metadata = {}
            post_url = clean_threads_post_url(str(metadata.get("post_url") or ""))
            if post_url:
                history_ids.add(post_url)
                history_ids.add(f"threads:{post_url}")

    return history_ids


def _threads_data_dir_has_payload(post_dir):
    for name in ("content.txt", "metadata.txt", "metadata.json"):
        if (post_dir / name).is_file():
            return True
    try:
        return any(
            path.is_file() and path.suffix.lower() in MEDIA_EXTENSIONS
            for path in post_dir.iterdir()
        )
    except OSError:
        return False


def _mark_threads_skip_reasons(skipped, history_ids, data_history_ids):
    history_ids = set(history_ids or [])
    data_history_ids = set(data_history_ids or [])
    for candidate in skipped:
        keys = candidate_history_keys("threads", candidate)
        in_history = bool(keys & history_ids)
        in_data = bool(keys & data_history_ids)
        if in_history and in_data:
            candidate["skip_reason"] = "history+data"
        elif in_data:
            candidate["skip_reason"] = "data"
        elif in_history:
            candidate["skip_reason"] = "history"


def print_threads_ingestion_plan(candidates, fresh, skipped):
    skipped_data = sum(1 for item in skipped if "data" in str(item.get("skip_reason", "")))
    skipped_history = sum(1 for item in skipped if "history" in str(item.get("skip_reason", "")))

    print("\n===== SCAN & DEDUPE =====\n")
    print(f"threads: quet duoc {len(candidates)} link moi nhat.")
    print(f"Bo qua do data da co: {skipped_data}")
    print(f"Bo qua do history: {skipped_history}")
    print(f"Can crawl chi tiet: {len(fresh)}")

    if skipped:
        print("\n===== SKIPPED URLS =====\n")
        for candidate in skipped:
            reason = candidate.get("skip_reason") or "history"
            print(f"- [{reason}] {candidate.get('history_id')}: {candidate.get('url')}")

    if not fresh:
        print("\n===== NO NEW TARGETS =====\n")
        print("Tat ca link quet duoc da co trong data hoac Sent_History/Crawled_Links.")
    else:
        print("\n===== TARGET URLS =====\n")
        for candidate in fresh:
            kind = candidate.get("kind") or "post"
            print(f"- [{kind}] {candidate.get('history_id')}: {candidate.get('url')}")


def _threads_failed_output_dir(output_base, profile_url, reason, post_id=""):
    stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
    folder_name = (
        f"{sanitize_path_part(post_id)}__failed_{sanitize_path_part(reason, 'debug')}_{stamp}"
        if post_id
        else f"unknown_post__failed_{sanitize_path_part(reason, 'debug')}_{stamp}"
    )
    output_dir = Path(output_base) / "threads" / threads_profile_key(profile_url) / folder_name
    output_dir.mkdir(parents=True, exist_ok=True)
    return str(output_dir)


def write_json_file(path, payload):
    with open(path, "w", encoding="utf-8") as file:
        json.dump(payload, file, ensure_ascii=False, indent=2)
        file.write("\n")


def write_content_file(output_dir, post):
    lines = [post.get("text", "").strip()]
    if post.get("postUrl"):
        lines.extend(["", f"Post URL: {post['postUrl']}"])
    content_path = os.path.join(output_dir, "content.txt")
    with open(content_path, "w", encoding="utf-8") as file:
        file.write("\n".join(line for line in lines if line is not None).strip() + "\n")
    return content_path


def write_metadata_file(output_dir, profile_url, post, media_files=None):
    media_files = media_files or []
    metadata = {
        "platform": "threads",
        "profile_name": post.get("profileName", ""),
        "username": post.get("username", ""),
        "profile_url": profile_url,
        "post_url": post.get("postUrl", ""),
        "post_id": post.get("postId", ""),
        "created_at": datetime.datetime.now().isoformat(timespec="seconds"),
        "media_count": len(media_files),
        "media_files": [os.path.basename(path) for path in media_files],
    }
    metadata_path = os.path.join(output_dir, "metadata.txt")
    lines = [
        f"Profile Name: {metadata['profile_name']}",
        f"Username: {metadata['username']}",
        f"Profile URL: {metadata['profile_url']}",
        f"Post URL: {metadata['post_url']}",
        f"Post ID: {metadata['post_id']}",
        f"Created at: {metadata['created_at']}",
        f"Media count: {metadata['media_count']}",
    ]
    if media_files:
        lines.extend(["", "Media files:"])
        lines.extend(f"- {os.path.basename(path)}" for path in media_files)
    with open(metadata_path, "w", encoding="utf-8") as file:
        file.write("\n".join(lines).rstrip() + "\n")
    write_json_file(os.path.join(output_dir, "metadata.json"), metadata)
    return metadata_path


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


def write_debug_artifacts(output_dir, post):
    debug_paths = []
    if post.get("debugText"):
        path = os.path.join(output_dir, "debug_post.txt")
        with open(path, "w", encoding="utf-8") as file:
            file.write(post.get("debugText", ""))
        debug_paths.append(path)
    if post.get("debugHtml"):
        path = os.path.join(output_dir, "debug_post.html")
        with open(path, "w", encoding="utf-8") as file:
            file.write(post.get("debugHtml", ""))
        debug_paths.append(path)
    return debug_paths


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
    value = evaluate(cdp, f"({script})()", await_promise=True, timeout=90)
    return value if isinstance(value, dict) else {}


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


def is_non_media_mime(mime_type):
    mime = (mime_type or "").split(";", 1)[0].strip().lower()
    return mime.startswith("text/") or mime in {
        "application/javascript",
        "application/json",
        "application/x-javascript",
    }


def download_url_direct(url, output_path):
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": (
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/125.0.0.0 Safari/537.36"
            ),
            "Referer": "https://www.threads.com/",
        },
    )
    with urllib.request.urlopen(request, timeout=45) as response:
        with open(output_path, "wb") as file:
            shutil.copyfileobj(response, file)
        return response.headers.get("content-type", "")


def download_media_files(cdp, media_items, output_dir):
    saved_files = []
    seen_urls = set()
    for index, media in enumerate(media_items, start=1):
        url = media.get("url", "")
        if not url or url in seen_urls:
            continue
        seen_urls.add(url)

        media_type = media.get("type", "image")
        print(f"Dang tai Threads {media_type} #{index}...")
        payload = fetch_media_as_data_url(cdp, url)
        extension = extension_for_media(media_type, payload.get("mime", ""), media.get("extHint", ""))
        filename = f"{index:02d}_{media_type}{extension}"
        output_path = os.path.join(output_dir, filename)
        if os.path.exists(output_path):
            print(f"Da ton tai media #{index}, bo qua: {output_path}")
            saved_files.append(output_path)
            continue

        if not payload.get("ok"):
            try:
                download_url_direct(url, output_path)
                saved_files.append(output_path)
                continue
            except Exception as error:
                print(f"Bo qua media #{index}: {payload.get('error', 'khong tai duoc')}; direct={error}")
                continue

        if is_non_media_mime(payload.get("mime", "")):
            print(f"Bo qua media #{index}: mime khong phai media ({payload.get('mime', '')})")
            continue

        data_url = payload.get("dataUrl", "")
        if not data_url.startswith("data:") or "," not in data_url:
            print(f"Bo qua media #{index}: du lieu tra ve khong hop le")
            continue

        if not payload.get("mime"):
            extension = extension_for_media(
                media_type,
                data_url[len("data:") : data_url.index(";base64")],
                media.get("extHint", ""),
            )
            output_path = os.path.join(output_dir, f"{index:02d}_{media_type}{extension}")

        save_data_url(data_url, output_path)
        saved_files.append(output_path)

    return saved_files


def list_existing_media_files(output_dir):
    try:
        names = sorted(os.listdir(output_dir))
    except FileNotFoundError:
        return []
    result = []
    for name in names:
        path = os.path.join(output_dir, name)
        if os.path.isfile(path) and os.path.splitext(name)[1].lower() in MEDIA_EXTENSIONS:
            result.append(path)
    return result


def crawl_threads_post_url(profile_url, candidate, output_dir=None, args=None):
    output_base = output_dir or _arg(args, "output_dir", DATA_DIR) or DATA_DIR
    debug_port = _arg(args, "debug_port", None) or DEBUG_PORT
    _configure_runtime(
        output_dir=output_base,
        debug_port=debug_port,
        profile_dir=_arg(args, "profile_dir", ""),
    )
    candidate = normalize_candidate("threads", candidate)
    post_url = clean_threads_post_url(candidate.get("url", ""))
    post_id = candidate.get("post_id") or extract_social_post_id("threads", post_url)
    target_profile_url = candidate.get("profile_url") or profile_url or threads_profile_url_from_post(post_url)
    if is_threads_post_url(target_profile_url):
        target_profile_url = threads_profile_url_from_post(post_url, target_profile_url)
    output_path = _threads_output_dir(output_base, target_profile_url, post_id)

    if history_has_post("threads", post_id):
        print("\n===== OUTPUT FOLDER =====\n")
        print(output_path)
        print("\n===== SKIP HISTORY =====\n")
        print(f"threads:{post_id} da co trong Sent_History/Crawled_Links; bo qua crawl chi tiet.")
        return {"candidate": candidate, "output_dir": output_path, "exit_code": 0, "skipped": True}

    runtime_profile = None
    browser_process = None
    cdp = None
    try:
        runtime_profile, browser_process = open_chrome(post_url, debug_port=debug_port)
        websocket_url = wait_for_threads_tab(post_url, debug_port=debug_port)
        cdp = CDPClient(websocket_url)
        wait_for_dom(cdp)
        post = extract_threads_post(cdp, include_debug=bool(_arg(args, "debug", False)))
        if not post.get("postUrl"):
            post["postUrl"] = post_url
        if not post.get("postId"):
            post["postId"] = post_id
        if not post.get("username"):
            post["username"] = threads_username_from_url(post.get("postUrl", "")) or threads_username_from_url(target_profile_url)

        if not post.get("text") and not post.get("media") and not _arg(args, "debug", False):
            post = extract_threads_post(cdp, include_debug=True)
            if not post.get("postUrl"):
                post["postUrl"] = post_url
            if not post.get("postId"):
                post["postId"] = post_id

        print("\n===== THREADS TARGET =====\n")
        print(post.get("text") or "(khong co text)")
        print(post.get("postUrl") or post_url)
        print("\n===== OUTPUT FOLDER =====\n")
        print(output_path)

        content_path = write_content_file(output_path, post)
        print("\n===== CONTENT DA LUU =====\n")
        print(content_path)

        debug_paths = []
        if _arg(args, "debug", False) or (not post.get("text") and not post.get("media")):
            reason = "threads_debug_requested" if _arg(args, "debug", False) else "threads_post_content_not_found"
            debug_paths.append(write_debug_file(output_path, reason, {"candidate": candidate, "post": post}))
            debug_paths.extend(write_debug_artifacts(output_path, post))

        existing_files = list_existing_media_files(output_path)
        if existing_files:
            print("\n===== MEDIA DA CO SAN, BO QUA TAI LAI =====\n")
            saved_files = existing_files
        else:
            saved_files = download_media_files(cdp, post.get("media", []), output_path)

        metadata_path = write_metadata_file(output_path, target_profile_url, post, saved_files)
        print("\n===== METADATA DA LUU =====\n")
        print(metadata_path)

        if debug_paths:
            print("\n===== DEBUG THREADS DA LUU =====\n")
            for path in debug_paths:
                print(path)

        if saved_files:
            print("\n===== MEDIA DA LUU =====\n")
            for path in saved_files:
                print(path)
        else:
            print("\nKhong phat hien anh/video can luu trong post Threads.")

        if not post.get("text") and not saved_files:
            failed_dir = _threads_failed_output_dir(output_base, target_profile_url, "threads_post_extract", post_id)
            debug = get_page_debug_text(cdp)
            debug_path = write_debug_file(
                failed_dir,
                "threads_post_not_found",
                {"page": debug, "target_url": post_url, "candidate": candidate},
            )
            print("\n===== DEBUG FAILURE DA LUU =====\n")
            print(debug_path)
            return {"candidate": candidate, "output_dir": output_path, "exit_code": 1}

        return {"candidate": candidate, "output_dir": output_path, "exit_code": 0}
    finally:
        if cdp is not None:
            cdp.close()
        terminate_browser_process(browser_process)
        cleanup_runtime_profile(runtime_profile)


def crawl_threads_targets(profile_url=None, history_ids=None, limit=5, args=None, no_telegram=True):
    del no_telegram
    profile_url = normalize_threads_url(profile_url or THREADS_URL)
    output_base = _arg(args, "output_dir", DATA_DIR) or DATA_DIR
    debug_port = _arg(args, "debug_port", None) or DEBUG_PORT
    _configure_runtime(
        output_dir=output_base,
        debug_port=debug_port,
        profile_dir=_arg(args, "profile_dir", ""),
    )
    candidates = fetch_threads_metadata(
        profile_url,
        limit=limit,
        debug=bool(_arg(args, "debug", False)),
        debug_port=debug_port,
        profile_dir=_arg(args, "profile_dir", ""),
    )
    source_history_ids = set(history_ids) if history_ids is not None else crawler_history_ids()
    data_history_ids = threads_existing_data_history_ids(output_base, profile_url)
    fresh, skipped = filter_new_candidates(
        "threads",
        candidates,
        source_history_ids | data_history_ids,
        limit=limit,
    )
    _mark_threads_skip_reasons(skipped, source_history_ids, data_history_ids)
    print_threads_ingestion_plan(candidates, fresh, skipped)
    results = []
    for candidate in fresh:
        results.append(
            crawl_threads_post_url(
                profile_url,
                candidate,
                output_dir=output_base,
                args=args,
            )
        )
    return results

