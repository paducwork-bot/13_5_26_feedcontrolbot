#!/usr/bin/env python3

import base64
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

from feedcrawler.paths import (
    failed_output_dir,
    post_hash_id,
    post_output_dir,
    write_crawl_marker,
)


PROFILE_DIR = "/Volumes/WD_BLACK/System/Chrome_Profiles/Profile_01"
FACEBOOK_URL = "https://www.facebook.com/phuong.luuthanh.9"
DEBUG_PORT = 9222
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


def load_env_file(path):
    if not os.path.exists(path):
        return

    with open(path, "r", encoding="utf-8") as file:
        for raw_line in file:
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue

            key, value = line.split("=", 1)
            key = key.strip()
            value = value.strip()
            if not key:
                continue
            if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
                value = value[1:-1]
            os.environ.setdefault(key, value)


def env_int(name, default):
    raw_value = os.environ.get(name, "").strip()
    if not raw_value:
        return default
    try:
        return int(raw_value)
    except ValueError:
        return default


def project_path(path):
    if os.path.isabs(path):
        return path
    return os.path.abspath(os.path.join(SCRIPT_DIR, path))


load_env_file(os.path.join(SCRIPT_DIR, ".env"))

PROFILE_DIR = os.environ.get("CHROME_PROFILE_DIR", PROFILE_DIR)
FACEBOOK_URL = os.environ.get("FACEBOOK_URL", FACEBOOK_URL)
DEBUG_PORT = env_int("CHROME_DEBUG_PORT", DEBUG_PORT)
CHROME_BIN = os.environ.get("CHROME_BIN", CHROME_BIN)
DATA_DIR = project_path(os.environ.get("DATA_DIR", "data"))
MEDIA_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".mp4", ".mov", ".m4v", ".webm"}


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
        FACEBOOK_URL,
    ]

    if os.path.exists(CHROME_BIN):
        browser_process = subprocess.Popen([CHROME_BIN, *chrome_args])
    else:
        browser_process = subprocess.Popen(["open", "-na", "Google Chrome", "--args", *chrome_args])
    return runtime_profile, browser_process


def copy_profile_to_temp():
    runtime_profile = tempfile.mkdtemp(prefix="chrome_profile_01_runtime_", dir=CHROME_RUNTIME_TEMP_DIR)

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
    try:
        with urllib.request.urlopen(url, timeout=timeout) as response:
            return json.loads(response.read().decode("utf-8"))
    except socket.timeout as error:
        raise urllib.error.URLError(error) from error


def wait_for_facebook_tab():
    deadline = time.time() + 45
    list_url = f"http://127.0.0.1:{DEBUG_PORT}/json/list"
    target_path = urllib.parse.urlparse(FACEBOOK_URL).path.strip("/")

    while time.time() < deadline:
        try:
            pages = get_json(list_url)
            for page in pages:
                page_url = page.get("url", "")
                if "facebook.com" in page_url and target_path in page_url:
                    return page["webSocketDebuggerUrl"]
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            pass
        time.sleep(1)

    raise TimeoutError("Khong ket noi duoc tab Facebook qua Chrome DevTools.")


def extract_first_post(cdp):
    wait_for_dom(cdp)

    script = r"""
async () => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const profilePath = new URL(location.href).pathname.split('/').filter(Boolean)[0] || '';
  const isMetaLine = line => {
    if (!line) return true;
    if (['Tác giả', 'Hải Đăng', 'Đã chỉnh sửa'].includes(line)) return true;
    if (/^\d+$/.test(line)) return true;
    if (/^\d+\s*(giây|phút|giờ|ngày|tuần|tháng|năm)$/.test(line)) return true;
    return false;
  };
  const cleanPostText = lines => {
    const content = [];
    let started = false;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      if (!started && isMetaLine(line)) continue;
      if (started && isMetaLine(line)) break;

      started = true;
      content.push(line.replace('… Xem thêm', '').replace('... Xem thêm', '').trim());
    }

    return content.filter(Boolean).join('\n').trim();
  };
  const cleanVisibleText = text => (
    (text || '')
      .replace(/\n?Ẩn bớt\s*$/g, '')
      .replace(/\n?See less\s*$/g, '')
      .trim()
  );
  const isCommentLikeArticle = article => {
    const text = article.innerText || '';
    if (/\n(Thích|Like)\n(Trả lời|Reply)\n/.test(text)) return true;
    if (/\n(Trả lời|Reply)\n/.test(text) && !/\n(Bình luận|Comment)\n/.test(text)) return true;
    return false;
  };
  const articleBelongsToOwner = article => {
    if (!ownerName) return true;
    const lines = (article.innerText || '').split('\n').map(line => line.trim()).filter(Boolean);
    return lines.slice(0, 12).includes(ownerName);
  };
  const getProfileOwnerName = () => {
    const cleanOwner = value => (value || '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s*\|\s*Facebook\s*$/i, '')
      .replace(/\s*-\s*Facebook\s*$/i, '')
      .trim();
    const isValidOwner = value => {
      const line = cleanOwner(value);
      if (!line || line === 'Facebook' || line === profilePath) return false;
      if (/^\(.+\)$/.test(line)) return false;
      if (/^\d+$/.test(line)) return false;
      if (/người theo dõi|followers|following|bạn bè|friends/i.test(line)) return false;
      return true;
    };
    const h1Owner = Array.from(document.querySelectorAll('h1'))
      .map(node => cleanOwner(node.innerText || node.textContent || ''))
      .find(isValidOwner);
    if (h1Owner) return h1Owner;

    const metaOwner = cleanOwner(
      document.querySelector('meta[property="og:title"]')?.content ||
      document.title ||
      ''
    );
    if (isValidOwner(metaOwner)) return metaOwner;

    const lines = (document.body?.innerText || '').split('\n').map(line => line.trim()).filter(Boolean);
    const followerIndex = lines.findIndex(line => line.includes('người theo dõi') || line.includes('followers'));
    for (let index = followerIndex - 1; index >= 0; index--) {
      const line = cleanOwner(lines[index]);
      if (line && line !== 'Số thông báo chưa đọc' && isValidOwner(line)) {
        return line;
      }
    }
    return '';
  };
  const ownerName = getProfileOwnerName();
  const expandSeeMore = async root => {
    for (let pass = 0; pass < 4; pass++) {
      let clicked = false;
      const nodes = Array.from(root.querySelectorAll('[role="button"], span, div'));
      for (const node of nodes) {
        if ((node.innerText || '').trim() === 'Xem thêm') {
          try {
            const target = node.closest('[role="button"]') || node;
            target.scrollIntoView({block: 'center', inline: 'center'});
            await delay(200);
            for (const eventType of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
              target.dispatchEvent(new MouseEvent(eventType, {
                bubbles: true,
                cancelable: true,
                view: window
              }));
            }
            clicked = true;
          } catch (_) {}
        }
      }
      if (!clicked) break;
      await delay(900);
    }
  };
  const normalizeFbUrl = href => {
    if (!href) return '';
    try {
      const url = new URL(href, location.href);
      for (const key of Array.from(url.searchParams.keys())) {
        if (
          key === '__tn__' ||
          key === 'comment_id' ||
          key === 'reply_comment_id' ||
          key.startsWith('__cft__')
        ) {
          url.searchParams.delete(key);
        }
      }
      return url.href;
    } catch (_) {
      return href;
    }
  };
  const isLikelySharedPostUrl = href => {
    if (!href) return false;
    try {
      const url = new URL(href, location.href);
      if (!url.hostname.includes('facebook.com')) return false;
      if (profilePath && url.pathname.includes(`/${profilePath}`)) return false;
      return (
        url.pathname.includes('/posts/') ||
        url.pathname.includes('/permalink/') ||
        url.pathname.includes('/story.php') ||
        url.pathname.includes('/share/') ||
        url.searchParams.has('story_fbid')
      );
    } catch (_) {
      return false;
    }
  };
  const isLikelyPostUrl = href => {
    if (!href) return false;
    try {
      const url = new URL(href, location.href);
      if (!url.hostname.includes('facebook.com')) return false;
      return (
        url.pathname.includes('/posts/') ||
        url.pathname.includes('/permalink/') ||
        url.pathname.includes('/story.php') ||
        url.pathname.includes('/share/') ||
        url.pathname.includes('/videos/') ||
        url.searchParams.has('story_fbid') ||
        url.searchParams.has('fbid')
      );
    } catch (_) {
      return false;
    }
  };
  const getMediaFromRoot = root => {
    const seen = new Set();
    const media = [];
    const pushMedia = (type, url, extHint) => {
      if (!url || seen.has(url)) return;
      if (url.startsWith('data:')) return;
      if (url.includes('emoji.php')) return;
      if (url.includes('/rsrc.php/')) return;
      seen.add(url);
      media.push({type, url, extHint: extHint || ''});
    };

    for (const img of Array.from(root.querySelectorAll('img'))) {
      const rect = img.getBoundingClientRect();
      const url = img.currentSrc || img.src;
      if (rect.width < 120 || rect.height < 120) continue;
      if ((img.alt || '').includes('avatar')) continue;
      pushMedia('image', url, 'jpg');
    }

    for (const video of Array.from(root.querySelectorAll('video'))) {
      const sources = [
        video.currentSrc,
        video.src,
        ...Array.from(video.querySelectorAll('source')).map(source => source.src)
      ];
      for (const url of sources) pushMedia('video', url, 'mp4');
      if (video.poster) pushMedia('image', video.poster, 'jpg');
    }

    return media;
  };
  const buildResult = (text, root) => {
    const anchors = root ? Array.from(root.querySelectorAll('a[href]')) : [];
    const postUrl = normalizeFbUrl(
      anchors
        .map(anchor => anchor.href)
        .find(href => {
          try {
            const url = new URL(href, location.href);
            return (!profilePath || url.pathname.includes(`/${profilePath}`)) && isLikelyPostUrl(href);
          } catch (_) {
            return false;
          }
        }) ||
      anchors
        .map(anchor => anchor.href)
        .find(href => {
          try {
            const url = new URL(href, location.href);
            return url.hostname.includes('facebook.com') && url.pathname.includes('/photo/') && url.searchParams.has('fbid');
          } catch (_) {
            return false;
          }
        }) || ''
    );
    const cardAnchors = root
      ? Array.from(root.querySelectorAll('[aria-label][role="article"] a[href], [role="group"] a[href]'))
      : [];
    const sharedPostUrl = normalizeFbUrl(
      cardAnchors.map(anchor => anchor.href).find(isLikelySharedPostUrl) || ''
    );

    return {
      text: text || '',
      profileName: ownerName,
      postUrl,
      sharedPostUrl,
      media: root ? getMediaFromRoot(root).slice(0, 12) : [],
      debugText: root ? (root.innerText || '') : '',
      debugHtml: root ? (root.outerHTML || '').slice(0, 2000000) : ''
    };
  };
  const hasPostActionText = text => (
    text.includes('Thích') ||
    text.includes('Bình luận') ||
    text.includes('Chia sẻ') ||
    text.includes('Like') ||
    text.includes('Comment') ||
    text.includes('Share')
  );
  const isPinnedPostRoot = root => {
    const lines = (root?.innerText || '').split('\n').map(line => line.trim()).filter(Boolean);
    return lines.slice(0, 120).some(line => (
      line === 'Bài viết đã ghim' ||
      line === 'Pinned post' ||
      line === 'Pinned Post' ||
      line === 'Pinned'
    ));
  };
  const pageHasPinnedPost = () => {
    const text = document.body?.innerText || '';
    return (
      text.includes('Bài viết đã ghim') ||
      text.includes('Pinned post') ||
      text.includes('Pinned Post')
    );
  };
  const shouldSkipAsPinnedCandidate = (root, index) => (
    isPinnedPostRoot(root) || (index === 0 && pageHasPinnedPost())
  );
  const getPostRootFromNode = startNode => {
    const article = startNode.closest?.('[role="article"]');
    if (article) return article;

    let best = null;
    let node = startNode;
    for (let depth = 0; depth < 14 && node; depth++) {
      const rect = node.getBoundingClientRect();
      const text = node.innerText || '';
      if (text.includes('Thông tin cá nhân')) break;
      if (
        rect.width >= 300 &&
        rect.height >= 60 &&
        rect.height <= 7000 &&
        text.includes(startNode.innerText || '')
      ) {
        best = node;
      }
      node = node.parentElement;
    }
    return best;
  };
  const getPostRootFromAnchor = anchor => getPostRootFromNode(anchor);
  const getVisiblePostArticles = () => (
    Array.from(document.querySelectorAll('[role="article"]'))
      .filter(article => {
        const rect = article.getBoundingClientRect();
        if (rect.width < 300 || rect.height < 140 || rect.height > 7000) return false;
        if (isCommentLikeArticle(article)) return false;
        if (!articleBelongsToOwner(article)) return false;
        const text = article.innerText || '';
        return (
          text.includes(ownerName || '') ||
          text.includes('Thích') ||
          text.includes('Bình luận') ||
          text.includes('Chia sẻ') ||
          text.includes('Like') ||
          text.includes('Comment') ||
          text.includes('Share')
        );
      })
      .sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top)
  );
  const buildFirstNonPinnedArticleResult = async () => {
    const articles = getVisiblePostArticles();
    for (const [index, article] of articles.entries()) {
      if (shouldSkipAsPinnedCandidate(article, index)) continue;
      await expandSeeMore(article);
      if (shouldSkipAsPinnedCandidate(article, index)) continue;
      const text = extractTextFromPostRoot(article);
      if (text.length > 3) return buildResult(text, article);
    }
    return null;
  };
  const findFirstPostByMessage = () => {
    const messages = Array.from(document.querySelectorAll(
      '[data-ad-preview="message"], [data-ad-comet-preview="message"], [data-testid="post_message"]'
    ))
      .filter(message => {
        const rect = message.getBoundingClientRect();
        const text = message.innerText || '';
        return rect.width >= 250 && rect.height >= 10 && text.trim().length > 3;
      })
      .sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top);

    for (const [index, message] of messages.entries()) {
      const root = getPostRootFromNode(message);
      if (root && shouldSkipAsPinnedCandidate(root, index)) continue;
      if (root) return {message, root};
    }
    return null;
  };
  const findFirstPostRoot = () => {
    const anchors = Array.from(document.querySelectorAll('a[href]'))
      .filter(anchor => {
        try {
          const url = new URL(anchor.href, location.href);
          return (!profilePath || url.pathname.includes(`/${profilePath}`)) && isLikelyPostUrl(anchor.href);
        } catch (_) {
          return false;
        }
      })
      .sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top);

    for (const [index, anchor] of anchors.entries()) {
      const root = getPostRootFromAnchor(anchor);
      if (root && shouldSkipAsPinnedCandidate(root, index)) continue;
      if (root) return root;
    }
    return null;
  };
  const extractTextFromPostRoot = root => {
    const messageSelectors = [
      '[data-ad-preview="message"]',
      '[data-ad-comet-preview="message"]',
      '[data-testid="post_message"]'
    ];

    for (const selector of messageSelectors) {
      const message = root.querySelector(selector);
      const text = cleanVisibleText(message?.innerText || '');
      if (text && text.length > 3) return text;
    }

    const ignored = new Set([
      'Facebook', 'Bài viết đã ghim', 'Tác giả', 'Đã chỉnh sửa',
      'Thich', 'Thích', 'Binh luan', 'Bình luận', 'Chia se', 'Chia sẻ',
      'Like', 'Comment', 'Share', 'Gui', 'Gửi', 'Send', 'Follow', 'Theo doi',
      'Theo dõi', 'Add friend', 'Them ban be', 'Thêm bạn bè', 'Tra loi',
      'Trả lời', 'Xem thêm'
    ]);
    const lines = (root.innerText || '')
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
    const ownerIndex = ownerName ? lines.findIndex(line => line === ownerName) : -1;
    const startIndex = ownerIndex >= 0 ? ownerIndex + 1 : 0;
    const content = [];
    let started = false;

    for (const line of lines.slice(startIndex)) {
      const normalized = line.replace('… Xem thêm', '').replace('... Xem thêm', '').trim();
      if (!normalized || ignored.has(normalized)) continue;
      if (/^[A-Za-zÀ-ỹ]$/.test(normalized)) continue;
      if (/^[\d\s.,:;·]+$/.test(normalized)) continue;
      if (!started && isMetaLine(normalized)) continue;
      if (started && isMetaLine(normalized)) break;
      if (started && ['Thích', 'Bình luận', 'Chia sẻ', 'Like', 'Comment', 'Share'].includes(normalized)) break;

      started = true;
      content.push(normalized);
    }

    return content.join('\n').trim();
  };

  window.scrollTo(0, 0);
  await delay(2500);

  const firstArticlePost = await buildFirstNonPinnedArticleResult();
  if (firstArticlePost) return firstArticlePost;

  const firstPostByMessage = findFirstPostByMessage();
  if (firstPostByMessage) {
    const {message, root} = firstPostByMessage;
    root.scrollIntoView({block: 'center', inline: 'center'});
    await delay(700);
    await expandSeeMore(message);
    await expandSeeMore(root);
    const directText = cleanVisibleText(message.innerText);
    const text = directText.length > 3 ? directText : extractTextFromPostRoot(root);
    if (text.length > 3) {
      return buildResult(text, root);
    }
  }

  const firstPostRoot = findFirstPostRoot();
  if (firstPostRoot) {
    firstPostRoot.scrollIntoView({block: 'center', inline: 'center'});
    await delay(700);
    await expandSeeMore(firstPostRoot);
    const text = extractTextFromPostRoot(firstPostRoot);
    if (text.length > 3) {
      return buildResult(text, firstPostRoot);
    }
  }

  for (let i = 0; i < 8; i++) {
    const articles = Array.from(document.querySelectorAll('[role="article"]'));
    if (articles.length) {
      const messageSelectors = [
        '[data-ad-preview="message"]',
        '[data-ad-comet-preview="message"]',
        '[data-testid="post_message"]'
      ];

      for (const [index, article] of articles.entries()) {
        const rect = article.getBoundingClientRect();
        if (rect.height < 140) continue;
        if (shouldSkipAsPinnedCandidate(article, index)) continue;
        if (isCommentLikeArticle(article)) continue;
        if (!articleBelongsToOwner(article)) continue;
        await expandSeeMore(article);
        if (shouldSkipAsPinnedCandidate(article, index)) continue;
        if (isCommentLikeArticle(article)) continue;

        for (const selector of messageSelectors) {
          const message = article.querySelector(selector);
          const text = message?.innerText?.trim();
          if (text && text.length > 3) {
            return buildResult(text, article);
          }
        }
      }

      const ignored = new Set([
        'Thich', 'Thích', 'Binh luan', 'Bình luận', 'Chia se', 'Chia sẻ',
        'Like', 'Comment', 'Share', 'Gui', 'Gửi', 'Send', 'Follow', 'Theo doi',
        'Theo dõi', 'Add friend', 'Them ban be', 'Thêm bạn bè', 'Tra loi',
        'Trả lời'
      ]);
      const stopWords = new Set([
        'Thích', 'Bình luận', 'Chia sẻ', 'Like', 'Comment', 'Share'
      ]);

      for (const [index, article] of articles.entries()) {
        const rect = article.getBoundingClientRect();
        if (rect.height < 140) continue;
        if (shouldSkipAsPinnedCandidate(article, index)) continue;
        if (isCommentLikeArticle(article)) continue;
        if (!articleBelongsToOwner(article)) continue;
        await expandSeeMore(article);
        if (shouldSkipAsPinnedCandidate(article, index)) continue;
        if (isCommentLikeArticle(article)) continue;

        const lines = [];
        for (const rawLine of article.innerText.split('\n')) {
          const line = rawLine.trim();
          if (!line || ignored.has(line)) continue;
          if (stopWords.has(line)) break;
          lines.push(line);
        }

        const text = article.innerText ? cleanPostText(lines) : '';

        if (text.length > 30 && !text.includes('\nTrả lời\n')) {
          return buildResult(text, article);
        }
      }
    }

    window.scrollBy(0, 650);
    await delay(1500);
  }

  const uiLines = new Set([
    'Facebook', 'Bài viết', 'Bộ lọc', 'Ảnh', 'Xem tất cả ảnh', 'Thông tin cá nhân',
    'Nhắn tin', 'Theo dõi', 'Thêm bạn bè', 'Số thông báo chưa đọc', 'Quyền riêng tư',
    'Điều khoản', 'Quảng cáo', 'Lựa chọn quảng cáo', 'Cookie', 'Xem thêm'
  ]);
  const lines = (document.body?.innerText || '')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);

  const markerIndex = Math.max(lines.lastIndexOf('Bộ lọc'), lines.lastIndexOf('Bài viết'));
  const candidateLines = lines.slice(Math.max(markerIndex + 1, 0));

  for (let index = 0; index < candidateLines.length; index++) {
    const line = candidateLines[index];
    let normalized = line.replace('… Xem thêm', '').replace('... Xem thêm', '').trim();
    if (uiLines.has(normalized)) continue;
    if (normalized.length < 30) continue;
    if (/^[\d\s.,:;·]+$/.test(normalized)) continue;
    if (/^[A-Za-zÀ-ỹ]$/.test(normalized)) continue;
    if (normalized.includes('người theo dõi')) continue;
    if (normalized.includes('Back-End Web Developer')) continue;
    if (normalized.includes('Người sáng tạo nội dung số')) continue;
    const block = [normalized];
    for (let nextIndex = index + 1; nextIndex < candidateLines.length; nextIndex++) {
      const nextLine = candidateLines[nextIndex].trim();
      if (!nextLine || uiLines.has(nextLine)) continue;
      if (isMetaLine(nextLine)) break;
      if (['Thích', 'Bình luận', 'Chia sẻ', 'Like', 'Comment', 'Share'].includes(nextLine)) break;
      if (/^[A-Za-zÀ-ỹ]$/.test(nextLine)) continue;
      if (nextLine === ownerName) break;
      if (nextLine.length > 1) block.push(nextLine.replace('… Xem thêm', '').replace('... Xem thêm', '').trim());
    }
    normalized = block.filter(Boolean).join('\n').trim();

    const postArea = document.body;
    const postUrl = normalizeFbUrl(
      Array.from(document.querySelectorAll('a[href]'))
        .map(anchor => anchor.href)
        .find(href => {
          try {
            const url = new URL(href, location.href);
            return (!profilePath || url.pathname.includes(`/${profilePath}`)) && isLikelyPostUrl(href);
          } catch (_) {
            return false;
          }
        }) || ''
    );
    return {
      text: normalized,
      profileName: ownerName,
      postUrl,
      sharedPostUrl: '',
      media: [],
      debugText: document.body?.innerText || '',
      debugHtml: (document.body?.outerHTML || '').slice(0, 2000000)
    };
  }

  return {text: '', profileName: ownerName, postUrl: '', sharedPostUrl: '', media: [], debugText: '', debugHtml: ''};
}
"""
    result = None
    for attempt in range(5):
        try:
            result = cdp.call(
                "Runtime.evaluate",
                {
                    "expression": f"({script})()",
                    "awaitPromise": True,
                    "returnByValue": True,
                },
            )
            break
        except RuntimeError as error:
            if "Cannot find default execution context" not in str(error) or attempt == 4:
                raise
            time.sleep(2)
            wait_for_dom(cdp)
    value = result.get("result", {}).get("value", {})
    if not isinstance(value, dict):
        return {"text": str(value).strip(), "profileName": "", "postUrl": "", "sharedPostUrl": "", "media": [], "debugText": "", "debugHtml": ""}
    value["text"] = value.get("text", "").strip()
    value["profileName"] = value.get("profileName", "").strip()
    value["postUrl"] = value.get("postUrl", "").strip()
    value["sharedPostUrl"] = value.get("sharedPostUrl", "").strip()
    value["media"] = value.get("media", [])
    value["debugText"] = value.get("debugText", "")
    value["debugHtml"] = value.get("debugHtml", "")
    return value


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

    raise TimeoutError("Trang Facebook chua san sang de doc DOM.")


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
    result = cdp.call(
        "Runtime.evaluate",
        {
            "expression": f"({script})()",
            "awaitPromise": True,
            "returnByValue": True,
        },
    )
    return result.get("result", {}).get("value", {})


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


def extract_post_id_from_url(url):
    if not url:
        return ""

    parsed = urllib.parse.urlparse(url)
    query = urllib.parse.parse_qs(parsed.query)
    for key in ("story_fbid", "fbid", "id"):
        values = query.get(key)
        if values and values[0]:
            return sanitize_folder_name(values[0])

    patterns = (
        r"/posts/([^/?#]+)",
        r"/permalink/([^/?#]+)",
        r"/videos/([^/?#]+)",
        r"/share/[prv]/([^/?#]+)",
        r"/share/([^/?#]+)",
    )
    for pattern in patterns:
        match = re.search(pattern, parsed.path)
        if match:
            return sanitize_folder_name(match.group(1))

    return ""


def sanitize_folder_name(value):
    cleaned = re.sub(r"[^A-Za-z0-9_.-]+", "_", value).strip("._")
    return cleaned[:120]


def get_post_output_dir(post):
    post_id = extract_post_id_from_url(post.get("postUrl", ""))
    if not post_id:
        post_id = post_hash_id(post.get("text", ""))

    output_dir = post_output_dir(DATA_DIR, "facebook", FACEBOOK_URL, post_id)
    write_crawl_marker(output_dir, "facebook", FACEBOOK_URL, post_id)
    return str(output_dir), post_id


def write_content_file(output_dir, post):
    lines = [post.get("text", "").strip()]
    if post.get("sharedPostUrl"):
        lines.extend(["", f"Shared post: {post['sharedPostUrl']}"])
    if post.get("postUrl"):
        lines.extend(["", f"Post URL: {post['postUrl']}"])

    content_path = os.path.join(output_dir, "content.txt")
    with open(content_path, "w", encoding="utf-8") as file:
        file.write("\n".join(line for line in lines if line is not None).strip() + "\n")
    return content_path


def write_metadata_file(output_dir, post):
    lines = [
        f"Profile Name: {post.get('profileName', '')}",
        f"Profile URL: {FACEBOOK_URL}",
        f"Post URL: {post.get('postUrl', '')}",
    ]
    metadata_path = os.path.join(output_dir, "metadata.txt")
    with open(metadata_path, "w", encoding="utf-8") as file:
        file.write("\n".join(lines).rstrip() + "\n")
    return metadata_path


def write_debug_files(output_dir, post):
    debug_paths = []
    debug_text = post.get("debugText", "")
    debug_html = post.get("debugHtml", "")

    if debug_text:
        text_path = os.path.join(output_dir, "debug_post.txt")
        with open(text_path, "w", encoding="utf-8") as file:
            file.write(debug_text)
        debug_paths.append(text_path)

    if debug_html:
        html_path = os.path.join(output_dir, "debug_post.html")
        with open(html_path, "w", encoding="utf-8") as file:
            file.write(debug_html)
        debug_paths.append(html_path)

    return debug_paths


def write_failure_debug_file(output_dir, reason, payload):
    debug_path = os.path.join(output_dir, "debug.json")
    with open(debug_path, "w", encoding="utf-8") as file:
        json.dump(
            {
                "reason": reason,
                "createdAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
                **payload,
            },
            file,
            ensure_ascii=False,
            indent=2,
        )
        file.write("\n")
    return debug_path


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
            "Referer": "https://www.facebook.com/",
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
        print(f"Dang tai {media_type} #{index}...")
        payload = fetch_media_as_data_url(cdp, url)
        if not payload.get("ok"):
            extension = extension_for_media(media_type, "", media.get("extHint", ""))
            filename = f"{index:02d}_{media_type}{extension}"
            output_path = os.path.join(output_dir, filename)
            if os.path.exists(output_path):
                print(f"Da ton tai media #{index}, bo qua: {output_path}")
                saved_files.append(output_path)
                continue
            try:
                download_url_direct(url, output_path)
                saved_files.append(output_path)
                continue
            except Exception as error:
                print(f"Bo qua media #{index}: {payload.get('error', 'khong tai duoc')}; direct={error}")
                continue

        data_url = payload.get("dataUrl", "")
        if not data_url.startswith("data:") or "," not in data_url:
            print(f"Bo qua media #{index}: du lieu tra ve khong hop le")
            continue

        mime_type = payload.get("mime", "")
        if not mime_type:
            mime_type = data_url[len("data:") : data_url.index(";base64")]

        extension = extension_for_media(media_type, mime_type, media.get("extHint", ""))
        filename = f"{index:02d}_{media_type}{extension}"
        output_path = os.path.join(output_dir, filename)
        if os.path.exists(output_path):
            print(f"Da ton tai media #{index}, bo qua: {output_path}")
            saved_files.append(output_path)
            continue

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


def get_page_debug_text(cdp):
    script = r"""
(() => ({
  url: location.href,
  title: document.title,
  text: (document.body?.innerText || '').split('\n').slice(0, 260).join('\n'),
  articles: Array.from(document.querySelectorAll('[role="article"]')).map((article, index) => ({
    index,
    height: Math.round(article.getBoundingClientRect().height),
    messageCount: article.querySelectorAll('[data-ad-preview="message"], [data-ad-comet-preview="message"], [data-testid="post_message"]').length,
    text: (article.innerText || '').split('\n').slice(0, 40).join('\n')
  })).slice(0, 10),
  seeMore: Array.from(document.querySelectorAll('[role="button"], span, div'))
    .filter(node => (node.innerText || '').trim() === 'Xem thêm')
    .map((node, index) => ({
      index,
      tag: node.tagName,
      rect: (() => {
        const r = node.getBoundingClientRect();
        return {x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height)};
      })(),
      parentText: (node.closest('[role="article"], [data-pagelet], div')?.innerText || '').split('\n').slice(0, 80).join('\n')
    })).slice(0, 10)
}))()
"""
    result = cdp.call(
        "Runtime.evaluate",
        {
            "expression": script,
            "returnByValue": True,
        },
    )
    return result.get("result", {}).get("value", {})


from feedcrawler.ingestion import (
    extract_social_post_id as _extract_social_post_id,
    filter_new_candidates as _filter_new_candidates,
    history_ids_from_env as _history_ids_from_env,
    normalize_candidate as _normalize_candidate,
    print_ingestion_plan as _print_ingestion_plan,
)

FACEBOOK_TARGET_PROFILE_URL = FACEBOOK_URL


def crawler_history_ids():
    return _history_ids_from_env()


def history_has_post(platform, post_id):
    if not post_id:
        return False
    history = crawler_history_ids()
    return f"{platform}:{post_id}" in history or str(post_id) in history


def _set_facebook_target(target_url, debug_port=None, profile_dir=""):
    global FACEBOOK_URL, DEBUG_PORT, PROFILE_DIR
    FACEBOOK_URL = target_url
    if debug_port is not None:
        DEBUG_PORT = int(debug_port)
    if profile_dir:
        PROFILE_DIR = profile_dir


def _is_facebook_content_url(url):
    return bool(_extract_social_post_id("facebook", url))


def _facebook_candidate_kind(url, profile_url=""):
    parsed = urllib.parse.urlparse(url)
    path = parsed.path.lower()
    if "/stories/" in path:
        return "story"
    if "/groups/" in path:
        return "group_post"
    return "post"


def _is_facebook_group_url(url):
    try:
        return "/groups/" in urllib.parse.urlparse(url).path.lower()
    except ValueError:
        return False


def fetch_fb_metadata(profile_url=None, limit=5, debug=False, debug_port=None, profile_dir=""):
    profile_url = profile_url or FACEBOOK_URL
    if _is_facebook_content_url(profile_url):
        return [
            _normalize_candidate(
                "facebook",
                {
                    "url": profile_url,
                    "kind": _facebook_candidate_kind(profile_url, profile_url),
                    "profile_url": profile_url,
                },
            )
        ]

    _set_facebook_target(profile_url, debug_port=debug_port, profile_dir=profile_dir)
    runtime_profile = None
    browser_process = None
    cdp = None
    try:
        runtime_profile, browser_process = open_chrome()
        websocket_url = wait_for_facebook_tab()
        cdp = CDPClient(websocket_url)
        wait_for_dom(cdp)
        is_group = _is_facebook_group_url(profile_url)
        script = r"""
async payload => {
  const limit = payload.limit || 5;
  const isGroup = Boolean(payload.isGroup);
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const cleanUrl = href => {
    try {
      const url = new URL(href, location.href);
      for (const key of Array.from(url.searchParams.keys())) {
        if (key.startsWith('utm_') || key.startsWith('__cft__') || key === '__tn__' || key === 'fbclid') {
          url.searchParams.delete(key);
        }
      }
      return url.href;
    } catch (_) {
      return '';
    }
  };
  const contentKind = href => {
    try {
      const url = new URL(href, location.href);
      const path = url.pathname.toLowerCase();
      if (path.includes('/stories/')) return 'story';
      if (path.includes('/groups/')) return 'group_post';
      return 'post';
    } catch (_) {
      return 'post';
    }
  };
  const isPostHref = href => {
    try {
      const url = new URL(href, location.href);
      const path = url.pathname.toLowerCase();
      if (!url.hostname.includes('facebook.com') && !url.hostname.includes('fb.com')) return false;
      if (isGroup) return /\/groups\/[^/]+\/(posts|permalink)\//.test(path);
      return (
        path.includes('/posts/') ||
        path.includes('/permalink/') ||
        path.includes('/videos/') ||
        path.includes('/reel/') ||
        path.includes('/share/') ||
        path.includes('/stories/') ||
        url.searchParams.has('story_fbid') ||
        url.searchParams.has('fbid')
      );
    } catch (_) {
      return false;
    }
  };
  const collect = () => {
    const seen = new Set();
    const rows = [];
    for (const anchor of Array.from(document.querySelectorAll('a[href]'))) {
      if (!isPostHref(anchor.href)) continue;
      const url = cleanUrl(anchor.href);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      rows.push({url, kind: contentKind(url)});
      if (rows.length >= limit) break;
    }
    return rows;
  };
  window.scrollTo(0, 0);
  await delay(2500);
  let rows = collect();
  for (let pass = 0; pass < 8 && rows.length < limit; pass++) {
    window.scrollBy(0, 750);
    await delay(1200);
    rows = collect();
  }
  return rows.slice(0, limit);
}
"""
        value = cdp.call(
            "Runtime.evaluate",
            {
                "expression": f"({script})({json.dumps({'limit': int(limit), 'isGroup': is_group})})",
                "awaitPromise": True,
                "returnByValue": True,
            },
        ).get("result", {}).get("value", [])
        candidates = []
        for item in value if isinstance(value, list) else []:
            url = item.get("url", "") if isinstance(item, dict) else ""
            if not url:
                continue
            kind = item.get("kind") or _facebook_candidate_kind(url, profile_url)
            if is_group and kind != "group_post":
                continue
            candidates.append(
                _normalize_candidate(
                    "facebook",
                    {"url": url, "kind": kind, "profile_url": profile_url},
                )
            )
        return candidates[:limit]
    finally:
        if cdp is not None:
            cdp.close()
        terminate_browser_process(browser_process)
        cleanup_runtime_profile(runtime_profile)


def get_post_output_dir(post):
    post_id = extract_post_id_from_url(post.get("postUrl", ""))
    if not post_id:
        post_id = extract_post_id_from_url(FACEBOOK_URL)
    if not post_id:
        post_id = post_hash_id(post.get("text", ""))

    output_dir = post_output_dir(DATA_DIR, "facebook", FACEBOOK_TARGET_PROFILE_URL, post_id)
    status = "skipped_history" if history_has_post("facebook", post_id) else "crawled"
    write_crawl_marker(output_dir, "facebook", FACEBOOK_TARGET_PROFILE_URL, post_id, status=status)
    return str(output_dir), post_id


def run_facebook_crawler(no_telegram=False):
    print("Dang mo Chrome profile va trang Facebook...")
    runtime_profile = None
    browser_process = None
    cdp = None
    try:
        runtime_profile, browser_process = open_chrome()
        websocket_url = wait_for_facebook_tab()
        cdp = CDPClient(websocket_url)
        post = extract_first_post(cdp)
        text = post.get("text", "")
        post_url = post.get("postUrl", "") or FACEBOOK_URL
        shared_post_url = post.get("sharedPostUrl", "")
        media_items = post.get("media", [])
        if post_url and not post.get("postUrl"):
            post["postUrl"] = post_url

        if not text:
            print("Khong lay duoc noi dung bai post Facebook.")
            print("Hay kiem tra Chrome profile da dang nhap Facebook va trang da tai xong.")
            debug = get_page_debug_text(cdp)
            print("\n===== DEBUG TRANG HIEN TAI =====\n")
            print("URL:", debug.get("url", ""))
            print("TITLE:", debug.get("title", ""))
            print(debug.get("text", ""))
            print("\n===== DEBUG ARTICLES =====\n")
            for article in debug.get("articles", []):
                print(f"ARTICLE #{article.get('index')} height={article.get('height')} messageCount={article.get('messageCount')}")
                print(article.get("text", ""))
                print("---")
            debug_dir = failed_output_dir(DATA_DIR, "facebook", FACEBOOK_TARGET_PROFILE_URL, "facebook_post_extract")
            debug_path = write_failure_debug_file(
                debug_dir,
                "facebook_post_not_found",
                {"page": debug, "target_url": FACEBOOK_URL},
            )
            print("\n===== OUTPUT FOLDER =====\n")
            print(debug_dir)
            print("\nDebug da luu:", debug_path)
            return 1

        print("\n===== NOI DUNG BAI POST FACEBOOK =====\n")
        print(text)
        output_dir, post_id = get_post_output_dir(post)
        content_path = write_content_file(output_dir, post)
        metadata_path = write_metadata_file(output_dir, post)
        debug_paths = write_debug_files(output_dir, post)
        print("\n===== OUTPUT FOLDER =====\n")
        print(output_dir)
        print("\n===== CONTENT DA LUU =====\n")
        print(content_path)
        print("\n===== METADATA DA LUU =====\n")
        print(metadata_path)
        if debug_paths:
            print("\n===== DEBUG POST DA LUU =====\n")
            for path in debug_paths:
                print(path)
        if history_has_post("facebook", post_id):
            print("\n===== SKIP HISTORY =====\n")
            print(f"facebook:{post_id} da co trong Sent_History/Crawled_Links; bo qua download/gui lai.")
            return 0
        if post_url:
            print("\n===== LINK BAI POST =====\n")
            print(post_url)
        else:
            print(f"\nKhong tim thay post URL ro rang, dung id tam theo hash noi dung: {post_id}")

        if shared_post_url:
            print("\n===== LINK BAI POST DUOC SHARE =====\n")
            print(shared_post_url)
            print("\nBai post la bai share lai, bo qua buoc luu media theo yeu cau.")
            saved_files = []
        else:
            existing_files = list_existing_media_files(output_dir)
            if existing_files:
                print("\n===== MEDIA DA CO SAN, BO QUA TAI LAI =====\n")
                saved_files = existing_files
            else:
                saved_files = download_media_files(cdp, media_items, output_dir)
            if saved_files:
                print("\n===== MEDIA DA LUU =====\n")
                for path in saved_files:
                    print(path)
            else:
                print("\nKhong phat hien anh/video can luu trong bai post Facebook.")

        print("Crawler chi luu du lieu vao DATA_DIR; Prefect flow phu trach gui Telegram.")
        return 0
    finally:
        if cdp is not None:
            cdp.close()
        terminate_browser_process(browser_process)
        cleanup_runtime_profile(runtime_profile)


def extract_facebook_story(cdp, include_debug=False):
    wait_for_dom(cdp)
    script = r"""
async includeDebug => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  await delay(2500);
  const clean = value => (value || '').replace(/\u00a0/g, ' ').trim();
  const seen = new Set();
  const media = [];
  const pushMedia = (type, url, extHint) => {
    if (!url || seen.has(url) || url.startsWith('data:')) return;
    if (url.includes('emoji.php') || url.includes('/rsrc.php/')) return;
    seen.add(url);
    media.push({type, url, extHint: extHint || ''});
  };
  for (const img of Array.from(document.querySelectorAll('img'))) {
    const rect = img.getBoundingClientRect();
    if (rect.width < 120 || rect.height < 120) continue;
    pushMedia('image', img.currentSrc || img.src, 'jpg');
  }
  for (const video of Array.from(document.querySelectorAll('video'))) {
    const sources = [
      video.currentSrc,
      video.src,
      ...Array.from(video.querySelectorAll('source')).map(source => source.src)
    ];
    for (const url of sources) pushMedia('video', url, 'mp4');
    if (video.poster) pushMedia('image', video.poster, 'jpg');
  }
  const ignored = new Set([
    'Facebook', 'Stories', 'Story', 'Tin', 'Tạo tin', 'Create story',
    'Send message', 'Gửi tin nhắn', 'Reply', 'Trả lời', 'Like', 'Thích'
  ]);
  const text = (document.body?.innerText || '')
    .split('\n')
    .map(line => clean(line))
    .filter(line => line && !ignored.has(line))
    .slice(0, 40)
    .join('\n')
    .trim();
  return {
    text,
    profileName: clean(document.title || ''),
    postUrl: location.href,
    sharedPostUrl: '',
    media,
    debugText: includeDebug ? (document.body?.innerText || '').split('\n').slice(0, 260).join('\n') : '',
    debugHtml: includeDebug ? (document.documentElement?.outerHTML || '').slice(0, 2000000) : ''
  };
}
"""
    result = cdp.call(
        "Runtime.evaluate",
        {
            "expression": f"({script})({json.dumps(bool(include_debug))})",
            "awaitPromise": True,
            "returnByValue": True,
        },
    )
    value = result.get("result", {}).get("value", {})
    return value if isinstance(value, dict) else {}


def run_facebook_story_crawler(profile_url, story_url, no_telegram=False, include_debug=False):
    global FACEBOOK_URL, FACEBOOK_TARGET_PROFILE_URL
    FACEBOOK_URL = story_url
    FACEBOOK_TARGET_PROFILE_URL = profile_url
    print("Dang mo Chrome profile va trang Facebook Story...")
    runtime_profile = None
    browser_process = None
    cdp = None
    try:
        runtime_profile, browser_process = open_chrome()
        websocket_url = wait_for_facebook_tab()
        cdp = CDPClient(websocket_url)
        post = extract_facebook_story(cdp, include_debug=include_debug)
        if not post.get("postUrl"):
            post["postUrl"] = story_url
        FACEBOOK_URL = profile_url
        post_id = extract_post_id_from_url(post.get("postUrl", "")) or post_hash_id(story_url)
        output_dir = post_output_dir(DATA_DIR, "facebook", profile_url, post_id)
        status = "skipped_history" if history_has_post("facebook", post_id) else "crawled"
        write_crawl_marker(output_dir, "facebook", profile_url, post_id, status=status)
        content_path = write_content_file(str(output_dir), post)
        metadata_path = write_metadata_file(str(output_dir), post)
        debug_paths = write_debug_files(str(output_dir), post)

        print("\n===== FACEBOOK STORY =====\n")
        print(post.get("text") or "(khong co text story)")
        print("\n===== OUTPUT FOLDER =====\n")
        print(output_dir)
        print("\n===== CONTENT DA LUU =====\n")
        print(content_path)
        print("\n===== METADATA DA LUU =====\n")
        print(metadata_path)
        if debug_paths:
            print("\n===== DEBUG STORY DA LUU =====\n")
            for path in debug_paths:
                print(path)
        if history_has_post("facebook", post_id):
            print("\n===== SKIP HISTORY =====\n")
            print(f"facebook:{post_id} da co trong Sent_History/Crawled_Links; bo qua download/gui lai.")
            return 0

        saved_files = download_media_files(cdp, post.get("media", []), str(output_dir))
        if saved_files:
            print("\n===== MEDIA DA LUU =====\n")
            for path in saved_files:
                print(path)
        else:
            print("\nKhong phat hien anh/video can luu trong Facebook Story.")
        print("Crawler chi luu du lieu vao DATA_DIR; Prefect flow phu trach gui Telegram.")
        return 0
    finally:
        if cdp is not None:
            cdp.close()
        terminate_browser_process(browser_process)
        cleanup_runtime_profile(runtime_profile)


def crawl_fb_targets(profile_url=None, history_ids=None, limit=5, args=None, no_telegram=True):
    global FACEBOOK_TARGET_PROFILE_URL
    profile_url = profile_url or FACEBOOK_URL
    debug_port = getattr(args, "debug_port", None) if args is not None else None
    profile_dir = getattr(args, "profile_dir", "") if args is not None else ""
    debug = bool(getattr(args, "debug", False)) if args is not None else False
    candidates = fetch_fb_metadata(
        profile_url,
        limit=limit,
        debug=debug,
        debug_port=debug_port,
        profile_dir=profile_dir,
    )
    fresh, skipped = _filter_new_candidates("facebook", candidates, history_ids, limit=limit)
    _print_ingestion_plan("facebook", candidates, fresh, skipped)
    results = []
    for candidate in fresh:
        FACEBOOK_TARGET_PROFILE_URL = profile_url
        _set_facebook_target(candidate["url"], debug_port=debug_port, profile_dir=profile_dir)
        if candidate.get("kind") == "story":
            code = run_facebook_story_crawler(
                profile_url,
                candidate["url"],
                no_telegram=no_telegram,
                include_debug=debug,
            )
        else:
            code = run_facebook_crawler(no_telegram=no_telegram)
        results.append({"candidate": candidate, "exit_code": int(code or 0)})
    return results
