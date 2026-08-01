#!/usr/bin/env python3

import argparse
import base64
import hashlib
import json
import mimetypes
import os
import re
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

from feedcrawler.cdp import CDPClient
from feedcrawler.config import (
    RUNNER_ROOT,
    ensure_chrome_profile_dir,
    runner_chrome_profile_dir,
    runner_chrome_profile_mode,
    runner_data_dir,
)


PROFILE_DIR = str(runner_chrome_profile_dir())
INSTAGRAM_URL = "https://www.instagram.com/linhllle/"
DEBUG_PORT = 9223
CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

CHROME_RUNTIME_TEMP_DIR = "/Volumes/WD_BLACK/System/Temp"
CHROME_PROFILE_MODE = runner_chrome_profile_mode(
    os.environ.get("INSTAGRAM_CHROME_PROFILE_MODE", os.environ.get("CHROME_PROFILE_MODE", ""))
)
CHROME_LAUNCHER = os.environ.get("INSTAGRAM_CHROME_LAUNCHER", os.environ.get("CHROME_LAUNCHER", "open")).strip().lower()
CHROME_NEW_WINDOW = os.environ.get("INSTAGRAM_CHROME_NEW_WINDOW", "1").strip().lower() in {
    "1",
    "true",
    "yes",
    "y",
    "on",
}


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
SCRIPT_DIR = str(RUNNER_ROOT)
DATA_DIR = str(runner_data_dir())


def parse_args():
    parser = argparse.ArgumentParser(description="Get the first Instagram post/reel and save compact output.")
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


def make_error_output_dir(label):
    stamp = time.strftime("%Y%m%d_%H%M%S")
    output_dir = os.path.join(get_account_output_dir(), f"debug_{label}_{stamp}")
    os.makedirs(output_dir, exist_ok=True)
    return output_dir


def write_debug_file(output_dir, reason, payload):
    debug_path = os.path.join(output_dir, "debug.json")
    write_json_file(
        debug_path,
        {
            "reason": reason,
            "createdAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
            **payload,
        },
    )
    return debug_path




def open_chrome():
    profile_dir = str(ensure_chrome_profile_dir(PROFILE_DIR))

    use_original_profile = runner_chrome_profile_mode(CHROME_PROFILE_MODE) == "original"
    runtime_profile = None if use_original_profile else copy_profile_to_temp()
    user_data_dir = profile_dir if use_original_profile else runtime_profile
    chrome_args = [
        f"--remote-debugging-port={DEBUG_PORT}",
        "--remote-debugging-address=127.0.0.1",
        "--profile-directory=Default",
        "--use-mock-keychain",
        "--no-first-run",
        "--no-default-browser-check",
        f"--user-data-dir={user_data_dir}",
    ]
    if CHROME_NEW_WINDOW:
        chrome_args.append("--new-window")
    chrome_args.append(INSTAGRAM_URL)

    if CHROME_LAUNCHER == "open":
        browser_process = subprocess.Popen(["open", "-na", "Google Chrome", "--args", *chrome_args])
        if use_original_profile:
            return None, None
    elif os.path.exists(CHROME_BIN):
        browser_process = subprocess.Popen([CHROME_BIN, *chrome_args])
        if use_original_profile:
            return None, None
    else:
        browser_process = subprocess.Popen(["open", "-na", "Google Chrome", "--args", *chrome_args])
        if use_original_profile:
            return None, None
    return runtime_profile, browser_process


def copy_profile_to_temp():
    source_profile = ensure_chrome_profile_dir(PROFILE_DIR)
    runtime_profile = tempfile.mkdtemp(prefix="chrome_profile_01_instagram_runtime_", dir=CHROME_RUNTIME_TEMP_DIR)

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
    shutil.copytree(source_profile, runtime_profile, dirs_exist_ok=True, ignore=ignore)
    return runtime_profile


def get_json(url, timeout=2):
    with urllib.request.urlopen(url, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def wait_for_instagram_tab(target_url=None, allow_profile_redirect=False):
    deadline = time.time() + 45
    list_url = f"http://127.0.0.1:{DEBUG_PORT}/json/list"
    target_path = urllib.parse.urlparse(target_url or INSTAGRAM_URL).path.strip("/")
    target_parts = [part for part in target_path.split("/") if part]
    target_username = target_parts[0].lower() if target_parts else ""

    while time.time() < deadline:
        try:
            pages = get_json(list_url)
            for page in pages:
                page_url = page.get("url", "")
                if "instagram.com" not in page_url:
                    continue
                page_path = urllib.parse.urlparse(page_url).path.strip("/")
                if target_path and target_path in page_path:
                    return page["webSocketDebuggerUrl"]
                if allow_profile_redirect and target_username and page_path.lower().startswith(target_username):
                    return page["webSocketDebuggerUrl"]
        except (urllib.error.URLError, TimeoutError, ConnectionError, socket.timeout):
            pass
        time.sleep(1)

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
    for attempt in range(5):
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
            if "Cannot find default execution context" not in str(error) or attempt == 4:
                raise
            time.sleep(1.5)
            wait_for_dom(cdp)


def wait_for_condition(cdp, expression, timeout=45):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            if evaluate(cdp, expression):
                return True
        except RuntimeError as error:
            if "Cannot find default execution context" not in str(error):
                raise
        time.sleep(1)
    return False


def find_first_post_url(cdp):
    wait_for_dom(cdp)

    script = r"""
async () => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const postLinkSelector = 'main a[href*="/p/"], main a[href*="/reel/"], main a[href*="/tv/"]';
  const clean = value => (value || '').replace(/\u00a0/g, ' ').trim();
  const normalize = value => clean(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const hasPinnedSignal = node => {
    if (!node) return false;
    const text = normalize(node.innerText || node.textContent || '');
    if (/\b(pinned|pin)\b/.test(text) || text.includes('da ghim') || text.includes('ghim')) return true;
    const labels = Array.from(node.querySelectorAll('[aria-label], [title], svg title'))
      .map(item => normalize(
        item.getAttribute?.('aria-label') ||
        item.getAttribute?.('title') ||
        item.textContent ||
        ''
      ))
      .join(' ');
    return /\b(pinned|pin)\b/.test(labels) || labels.includes('da ghim') || labels.includes('ghim');
  };
  const tileForAnchor = anchor => {
    const anchorRect = anchor.getBoundingClientRect();
    let tile = anchor;
    let node = anchor.parentElement;
    for (let depth = 0; depth < 8 && node; depth++) {
      const rect = node.getBoundingClientRect();
      if (!rect.width || !rect.height) {
        node = node.parentElement;
        continue;
      }
      if (rect.width <= anchorRect.width * 1.8 && rect.height <= anchorRect.height * 1.8) {
        tile = node;
        node = node.parentElement;
        continue;
      }
      node = node.parentElement;
    }
    return tile;
  };
  const shortcodeFromHref = href => {
    try {
      const url = new URL(href, location.href);
      const match = url.pathname.match(/\/(?:p|reel|tv)\/([^/?#]+)/);
      return match?.[1] || url.href;
    } catch (_) {
      return href;
    }
  };
  const collectItems = () => {
    const seen = new Set();
    return Array.from(document.querySelectorAll(postLinkSelector))
      .map(anchor => {
        const rect = anchor.getBoundingClientRect();
        if (rect.width < 80 || rect.height < 80) return null;
        if (rect.bottom < 0 || rect.top > window.innerHeight * 2.5) return null;
        const href = new URL(anchor.getAttribute('href'), location.href).href.split('?')[0];
        const shortcode = shortcodeFromHref(href);
        if (seen.has(shortcode)) return null;
        seen.add(shortcode);
        const tile = tileForAnchor(anchor);
        const tileRect = tile.getBoundingClientRect();
        return {
          href,
          pinned: hasPinnedSignal(anchor) || hasPinnedSignal(tile),
          top: Math.round(tileRect.top || rect.top),
          left: Math.round(tileRect.left || rect.left)
        };
      })
      .filter(Boolean)
      .sort((left, right) => {
        if (Math.abs(left.top - right.top) > 8) return left.top - right.top;
        return left.left - right.left;
      });
  };

  window.scrollTo(0, 0);
  for (let pass = 0; pass < 10; pass++) {
    const items = collectItems();
    if (items.length) {
      let leadingPinnedCount = 0;
      while (leadingPinnedCount < items.length && items[leadingPinnedCount].pinned) {
        leadingPinnedCount += 1;
      }
      const latest = items.slice(leadingPinnedCount).find(item => !item.pinned);
      if (latest) return latest.href;
    }

    window.scrollBy(0, 500);
    await delay(1000);
  }

  return '';
}
"""
    value = evaluate(cdp, f"({script})()", await_promise=True)
    return (value or "").strip()


def navigate_to_post(cdp, post_url):
    cdp.call("Page.enable")
    cdp.call("Page.navigate", {"url": post_url})
    wait_for_condition(
        cdp,
        "location.href.includes('/p/') || location.href.includes('/reel/') || location.href.includes('/tv/')",
        timeout=45,
    )
    wait_for_dom(cdp)
    time.sleep(3)


def extract_post(cdp, include_debug=False):
    script = r"""
async includeDebug => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const clean = value => (value || '').replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
  const uniquePush = (items, item, key) => {
    if (!key || items.some(existing => existing.url === key)) return;
    items.push(item);
  };
  const pathParts = location.pathname.split('/').filter(Boolean);
  const postTypeIndex = pathParts.findIndex(part => ['p', 'reel', 'tv'].includes(part));
  const username = postTypeIndex > 0 ? pathParts[postTypeIndex - 1] : '';
  const currentShortcode = postTypeIndex >= 0 ? pathParts[postTypeIndex + 1] || '' : '';
  const shortcodeFromHref = href => {
    try {
      const url = new URL(href, location.href);
      const match = url.pathname.match(/\/(?:p|reel|tv)\/([^/?#]+)/);
      return match?.[1] || '';
    } catch (_) {
      return '';
    }
  };
  const findPostRoot = () => {
    const articles = Array.from(document.querySelectorAll('main article, article'))
      .filter(article => {
        const rect = article.getBoundingClientRect();
        return rect.width > 260 && rect.height > 180 && rect.bottom > 0 && rect.top < window.innerHeight * 1.8;
      })
      .sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top);
    const withMedia = articles.find(article => article.querySelector('img, video'));
    return withMedia || articles[0] || document.querySelector('main') || document.body;
  };
  const root = findPostRoot();
  const postUrl = location.href.split('?')[0];
  const ignoredLines = new Set([
    'Instagram', 'Follow', 'Following', 'Message', 'More', 'Options',
    'Thich', 'Like', 'Comment', 'Share', 'Save', 'Send', 'Theo doi',
    'Dang theo doi', 'Nhan tin', 'Binh luan', 'Chia se', 'Luu',
    'View all comments', 'Add a comment...', 'Post'
  ]);

  const captionFromOgTitle = () => {
    const meta = document.querySelector('meta[property="og:title"]')?.content || '';
    const match = meta.match(/Instagram:\s*["“](.*)["”]\s*$/s) || meta.match(/:\s*["“](.*)["”]\s*$/s);
    return clean(match ? match[1] : '');
  };
  const captionFromOgDescription = () => {
    const meta = document.querySelector('meta[property="og:description"]')?.content || '';
    const match = meta.match(/:\s*["“](.*)["”]\s*$/s);
    return clean(match ? match[1] : '');
  };
  const captionFromH1 = () => {
    const h1Texts = Array.from(root.querySelectorAll('h1'))
      .map(node => clean(node.innerText || node.textContent || ''))
      .filter(text => text && text !== username && !ignoredLines.has(text));
    return clean(h1Texts.find(text => text.length > 1) || '');
  };
  const captionFromVisibleLines = () => {
    const lines = clean(root.innerText || '')
      .split('\n')
      .map(line => clean(line))
      .filter(Boolean);
    const content = [];
    let started = false;

    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      if (!started) {
        if (line === username || line.toLowerCase() === username.toLowerCase()) {
          started = true;
        }
        continue;
      }

      if (ignoredLines.has(line)) continue;
      if (/^\d+[wdhms]$/i.test(line)) continue;
      if (/^\d+\s*(likes?|comments?)$/i.test(line)) break;
      if (/^(View|Hide)\b/i.test(line)) break;
      if (/^\d{1,2}\s+\w+\s+\d{4}$/.test(line)) break;
      if (line === username || line.toLowerCase() === username.toLowerCase()) continue;
      if (line.length <= 1) continue;

      content.push(line);
      if (content.join('\n').length > 20) break;
    }

    return clean(content.join('\n'));
  };
  const getMediaFromRoot = () => {
    const media = [];
    const normalizeMediaUrl = value => {
      try {
        const url = new URL(value);
        url.searchParams.delete('bytestart');
        url.searchParams.delete('byteend');
        return url.href;
      } catch (_) {
        return value || '';
      }
    };
    const resourceVideoItems = () => {
      try {
        return performance.getEntriesByType('resource')
          .map(entry => ({
            url: normalizeMediaUrl(entry.name || ''),
            size: Math.round(entry.transferSize || entry.encodedBodySize || 0),
            initiatorType: entry.initiatorType || ''
          }))
          .filter(item => {
            const url = item.url || '';
            const lower = url.toLowerCase();
            if (!lower || lower.startsWith('blob:') || lower.startsWith('data:')) return false;
            if (!(lower.includes('fbcdn') || lower.includes('cdninstagram'))) return false;
            return (
              lower.includes('.mp4') ||
              lower.includes('/v/t42.') ||
              lower.includes('/v/t66.') ||
              lower.includes('/o1/v/') ||
              lower.includes('video')
            );
          });
      } catch (_) {
        return [];
      }
    };
    const belongsToCurrentPost = node => {
      const article = node.closest('article');
      if (root.tagName?.toLowerCase() === 'article' && article && article !== root) return false;
      const postLink = node.closest('a[href*="/p/"], a[href*="/reel/"], a[href*="/tv/"]');
      const linkedShortcode = postLink ? shortcodeFromHref(postLink.href || postLink.getAttribute('href') || '') : '';
      return !currentShortcode || !linkedShortcode || linkedShortcode === currentShortcode;
    };
    for (const img of Array.from(root.querySelectorAll('img'))) {
      const rect = img.getBoundingClientRect();
      const url = img.currentSrc || img.src;
      const alt = img.alt || '';
      if (!url || url.startsWith('data:')) continue;
      if (rect.width < 140 || rect.height < 140) continue;
      if (!belongsToCurrentPost(img)) continue;
      if (/profile picture|avatar/i.test(alt)) continue;
      uniquePush(media, {type: 'image', url, extHint: 'jpg', alt}, url);
    }

    for (const video of Array.from(root.querySelectorAll('video'))) {
      if (!belongsToCurrentPost(video)) continue;
      const urls = [
        video.currentSrc,
        video.src,
        ...Array.from(video.querySelectorAll('source')).map(source => source.src)
      ];
      for (const url of urls) {
        if (url && !url.startsWith('blob:')) {
          uniquePush(media, {type: 'video', url, extHint: 'mp4', alt: ''}, url);
        }
      }
      if (video.poster) {
        uniquePush(media, {type: 'image', url: video.poster, extHint: 'jpg', alt: ''}, video.poster);
      }
    }

    for (const item of resourceVideoItems()) {
      uniquePush(
        media,
        {type: 'video', url: item.url, extHint: 'mp4', alt: '', resource: true, size: item.size, initiatorType: item.initiatorType},
        item.url
      );
    }

    return media;
  };
  const clickNext = async () => {
    const labels = ['Next', 'Tiep', 'Tiếp'];
    const buttons = Array.from(root.querySelectorAll('button, [role="button"]'));
    const next = buttons.find(button => {
      const label = button.getAttribute('aria-label') || button.querySelector('svg')?.getAttribute('aria-label') || '';
      return labels.includes(label);
    });
    if (!next) return false;
    try {
      next.scrollIntoView({block: 'center', inline: 'center'});
      await delay(250);
      next.click();
      await delay(1000);
      return true;
    } catch (_) {
      return false;
    }
  };

  await delay(1200);
  let media = getMediaFromRoot();
  for (let pass = 0; pass < 12; pass++) {
    const moved = await clickNext();
    if (!moved) break;
    media = media.concat(getMediaFromRoot().filter(item => !media.some(existing => existing.url === item.url)));
  }

  const text = captionFromH1() || captionFromVisibleLines() || captionFromOgTitle() || captionFromOgDescription();

  return {
    text,
    postUrl,
    media: media.slice(0, 12),
    debugText: includeDebug && root ? (root.innerText || '') : '',
    debugHtml: includeDebug && root ? (root.outerHTML || '').slice(0, 2000000) : ''
  };
}
"""
    value = evaluate(cdp, f"({script})({json.dumps(bool(include_debug))})", await_promise=True)
    if not isinstance(value, dict):
        return {"text": str(value or "").strip(), "postUrl": "", "media": [], "debugText": "", "debugHtml": ""}

    value["text"] = value.get("text", "").strip()
    value["postUrl"] = value.get("postUrl", "").strip()
    value["media"] = prune_post_media_items(value.get("media", []), value.get("postUrl", ""))
    value["debugText"] = value.get("debugText", "")
    value["debugHtml"] = value.get("debugHtml", "")
    return value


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
    return int(media.get("size") or 0)


def prune_resource_video_items(media_items):
    resource_items = [
        item for item in media_items
        if item.get("url") and item.get("resource") and item.get("type") == "video"
    ]
    if not resource_items:
        return []

    video_tracks = []
    audio_tracks = []
    unknown_tracks = []
    for item in resource_items:
        metadata = parse_instagram_efg(item.get("url", ""))
        item["metadata"] = metadata
        tag = str(metadata.get("vencode_tag", "")).lower()
        item["_rank"] = int(metadata.get("bitrate") or media_rank(item) or 0)
        if "audio" in tag:
            item["type"] = "audio"
            item["extHint"] = item.get("extHint") or "m4a"
            audio_tracks.append(item)
        elif tag:
            video_tracks.append(item)
        else:
            unknown_tracks.append(item)

    selected = []
    if video_tracks:
        selected.append(max(video_tracks, key=lambda item: item.get("_rank", 0)))
    if audio_tracks:
        selected.append(max(audio_tracks, key=lambda item: item.get("_rank", 0)))
    if not selected and unknown_tracks:
        selected.append(max(unknown_tracks, key=media_rank))

    for item in selected:
        item.pop("_rank", None)
    return selected


def prune_post_media_items(media_items, post_url):
    media = [item for item in media_items if item.get("url")]
    is_reel = "/reel/" in urllib.parse.urlparse(post_url or "").path
    resource_selected = prune_resource_video_items(media)

    if is_reel:
        direct_videos = [
            item for item in media
            if item.get("type") == "video" and not item.get("resource")
        ]
        selected = resource_selected or direct_videos[:1]
    else:
        dom_items = [item for item in media if not item.get("resource")]
        selected = dom_items or resource_selected

    seen = set()
    result = []
    for item in selected:
        key = item.get("url")
        if not key or key in seen:
            continue
        seen.add(key)
        result.append(item)
    return result[:12]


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


def extract_post_id_from_url(url):
    if not url:
        return ""

    parsed = urllib.parse.urlparse(url)
    patterns = (
        r"/p/([^/?#]+)",
        r"/reel/([^/?#]+)",
        r"/tv/([^/?#]+)",
    )
    for pattern in patterns:
        match = re.search(pattern, parsed.path)
        if match:
            return sanitize_folder_name(match.group(1))

    return ""


def sanitize_folder_name(value):
    cleaned = re.sub(r"[^A-Za-z0-9_.-]+", "_", value).strip("._")
    return cleaned[:120]


def account_key_from_url(url):
    parsed = urllib.parse.urlparse(url)
    parts = [part for part in parsed.path.split("/") if part]
    if parts:
        return sanitize_folder_name(parts[0])
    return sanitize_folder_name(parsed.netloc.replace("www.", "")) or "instagram_account"


def get_account_output_dir():
    account_dir = os.path.join(DATA_DIR, account_key_from_url(INSTAGRAM_URL))
    os.makedirs(account_dir, exist_ok=True)
    return account_dir


def get_post_output_dir(post):
    post_id = extract_post_id_from_url(post.get("postUrl", ""))
    if not post_id:
        text_hash = hashlib.sha1(post.get("text", "").encode("utf-8")).hexdigest()[:16]
        post_id = f"post_hash_{text_hash}"

    output_dir = os.path.join(get_account_output_dir(), post_id)
    os.makedirs(output_dir, exist_ok=True)
    return output_dir, post_id


def write_content_file(output_dir, post):
    lines = [post.get("text", "").strip()]
    if post.get("postUrl"):
        lines.extend(["", f"Post URL: {post['postUrl']}"])

    content_path = os.path.join(output_dir, "content.txt")
    with open(content_path, "w", encoding="utf-8") as file:
        file.write("\n".join(line for line in lines if line is not None).strip() + "\n")
    return content_path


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

    return merge_split_video_audio(saved_files, output_dir)


def probe_media_file(path):
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return {"streams": set(), "duration": 0.0}
    try:
        result = subprocess.run(
            [
                ffprobe,
                "-v",
                "error",
                "-show_entries",
                "format=duration:stream=codec_type",
                "-of",
                "json",
                path,
            ],
            check=True,
            capture_output=True,
            text=True,
            timeout=15,
        )
        payload = json.loads(result.stdout or "{}")
    except Exception:
        return {"streams": set(), "duration": 0.0}

    streams = {
        str(stream.get("codec_type") or "")
        for stream in payload.get("streams", [])
        if isinstance(stream, dict)
    }
    try:
        duration = float(payload.get("format", {}).get("duration") or 0.0)
    except (TypeError, ValueError):
        duration = 0.0
    return {"streams": streams, "duration": duration}


def merge_split_video_audio(saved_files, output_dir):
    if len(saved_files) < 2:
        return saved_files

    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return saved_files

    probed = []
    for path in saved_files:
        if os.path.splitext(path)[1].lower() not in {".mp4", ".mov", ".m4v", ".webm"}:
            continue
        info = probe_media_file(path)
        streams = info["streams"]
        if streams:
            probed.append({"path": path, **info})

    video_only = [
        item for item in probed
        if "video" in item["streams"] and "audio" not in item["streams"]
    ]
    audio_only = [
        item for item in probed
        if "audio" in item["streams"] and "video" not in item["streams"]
    ]
    if not video_only or not audio_only:
        return saved_files

    video = max(video_only, key=lambda item: os.path.getsize(item["path"]))
    audio = min(audio_only, key=lambda item: abs(item["duration"] - video["duration"]))
    if video["duration"] and audio["duration"] and abs(video["duration"] - audio["duration"]) > 5:
        return saved_files

    merged_path = os.path.join(output_dir, "01_reel.mp4")
    if not os.path.exists(merged_path):
        try:
            subprocess.run(
                [
                    ffmpeg,
                    "-y",
                    "-i",
                    video["path"],
                    "-i",
                    audio["path"],
                    "-c:v",
                    "copy",
                    "-c:a",
                    "copy",
                    "-shortest",
                    merged_path,
                ],
                check=True,
                capture_output=True,
                text=True,
                timeout=120,
            )
        except Exception as error:
            print(f"Khong merge duoc video/audio reel: {error}")
            return saved_files

    if not os.path.exists(merged_path) or os.path.getsize(merged_path) <= 0:
        return saved_files

    parts_dir = os.path.join(output_dir, "_split_media")
    os.makedirs(parts_dir, exist_ok=True)
    split_paths = {video["path"], audio["path"]}
    for path in split_paths:
        if not os.path.exists(path):
            continue
        try:
            os.replace(path, os.path.join(parts_dir, os.path.basename(path)))
        except Exception as error:
            print(f"Khong chuyen duoc split media {path}: {error}")

    return [merged_path] + [
        path for path in saved_files
        if path not in split_paths and os.path.exists(path)
    ]


def list_existing_media_files(output_dir):
    allowed_extensions = {".jpg", ".jpeg", ".png", ".webp", ".mp4", ".mov", ".m4v", ".webm"}
    try:
        names = sorted(os.listdir(output_dir))
    except FileNotFoundError:
        return []
    return [
        os.path.join(output_dir, name)
        for name in names
        if os.path.isfile(os.path.join(output_dir, name))
        and os.path.splitext(name)[1].lower() in allowed_extensions
    ]


def get_page_debug_text(cdp):
    script = r"""
(() => ({
  url: location.href,
  title: document.title,
  text: (document.body?.innerText || '').split('\n').slice(0, 260).join('\n'),
  postLinks: Array.from(document.querySelectorAll('main a[href*="/p/"], main a[href*="/reel/"], main a[href*="/tv/"]'))
    .map((anchor, index) => ({
      index,
      href: anchor.href,
      text: (anchor.innerText || anchor.getAttribute('aria-label') || '').slice(0, 300),
      rect: (() => {
        const r = anchor.getBoundingClientRect();
        return {x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height)};
      })()
    }))
    .slice(0, 20)
}))()
"""
    value = evaluate(cdp, script)
    return value if isinstance(value, dict) else {}


def crawl_post_url(
    post_url="",
    include_debug=False,
    output_dir_factory=None,
    error_output_dir_factory=None,
):
    os.makedirs(DATA_DIR, exist_ok=True)
    print("Dang mo Chrome profile va trang Instagram...")
    runtime_profile, browser_process = open_chrome()

    target_url = (post_url or "").strip()
    websocket_url = wait_for_instagram_tab(target_url=target_url or INSTAGRAM_URL)
    cdp = CDPClient(websocket_url)
    try:
        first_post_url = target_url or find_first_post_url(cdp)
        if not first_post_url:
            print("Khong tim thay link post/reel dau tien tren profile Instagram.")
            print("Hay kiem tra Chrome profile da dang nhap Instagram va trang da tai xong.")
            debug = get_page_debug_text(cdp)
            print("\n===== DEBUG TRANG HIEN TAI =====\n")
            print("URL:", debug.get("url", ""))
            print("TITLE:", debug.get("title", ""))
            print(debug.get("text", ""))
            print("\n===== DEBUG POST LINKS =====\n")
            for link in debug.get("postLinks", []):
                print(f"LINK #{link.get('index')} rect={link.get('rect')}")
                print(link.get("href", ""))
                print(link.get("text", ""))
                print("---")
            if callable(error_output_dir_factory):
                debug_dir = error_output_dir_factory("instagram_post")
            else:
                debug_dir = make_error_output_dir("instagram_post")
            debug_path = write_debug_file(debug_dir, "instagram_first_post_link_not_found", {"page": debug})
            print("\nDebug da luu:", debug_path)
            return {"exit_code": 1, "output_dir": debug_dir, "post_url": "", "saved_files": []}

        print("\n===== LINK POST/REEL DAU TIEN =====\n")
        print(first_post_url)
        navigate_to_post(cdp, first_post_url)
        post = extract_post(cdp, include_debug=include_debug)
        if not post.get("postUrl"):
            post["postUrl"] = first_post_url

        text = post.get("text", "")
        media_items = post.get("media", [])

        if not text and not include_debug:
            post = extract_post(cdp, include_debug=True)
            if not post.get("postUrl"):
                post["postUrl"] = first_post_url
            text = post.get("text", "")
            media_items = post.get("media", [])

        if not text:
            print("Khong lay duoc caption cua post/reel dau tien.")
            print("Se luu debug.json de kiem tra DOM Instagram.")

        print("\n===== CAPTION POST/REEL DAU TIEN =====\n")
        print(text or "(khong co caption)")
        if callable(output_dir_factory):
            output_dir, post_id = output_dir_factory(post)
        else:
            output_dir, post_id = get_post_output_dir(post)
        content_path = write_content_file(output_dir, post)
        debug_path = ""
        if include_debug or not text:
            reason = "instagram_post_debug_requested" if include_debug else "instagram_post_caption_not_found"
            debug_path = write_debug_file(output_dir, reason, {"post": post})
        print("\n===== OUTPUT FOLDER =====\n")
        print(output_dir)
        print("\n===== CONTENT DA LUU =====\n")
        print(content_path)
        if debug_path:
            print("\n===== DEBUG POST DA LUU =====\n")
            print(debug_path)
        if post.get("postUrl"):
            print("\n===== LINK BAI POST =====\n")
            print(post["postUrl"])
        else:
            print(f"\nKhong tim thay post URL ro rang, dung id tam theo hash noi dung: {post_id}")

        existing_files = list_existing_media_files(output_dir)
        if existing_files:
            print("\n===== MEDIA DA CO SAN, BO QUA TAI LAI =====\n")
            saved_files = merge_split_video_audio(existing_files, output_dir)
        else:
            saved_files = download_media_files(cdp, media_items, output_dir)
        if saved_files:
            print("\n===== MEDIA DA LUU =====\n")
            for path in saved_files:
                print(path)
        else:
            print("\nKhong phat hien anh/video can luu trong post/reel dau tien.")
        return {
            "exit_code": 0,
            "output_dir": output_dir,
            "post_id": post_id,
            "post_url": post.get("postUrl", first_post_url),
            "saved_files": saved_files,
        }
    finally:
        cdp.close()
        terminate_browser_process(browser_process)
        cleanup_runtime_profile(runtime_profile)


def main():
    args = parse_args()
    result = crawl_post_url(include_debug=args.debug)
    return int(result.get("exit_code", 0))


if __name__ == "__main__":
    raise SystemExit(main())
