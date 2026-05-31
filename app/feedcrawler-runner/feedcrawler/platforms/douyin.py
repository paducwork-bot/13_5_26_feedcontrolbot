#!/usr/bin/env python3

from __future__ import annotations

import datetime
import json
import mimetypes
import os
import re
import shutil
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from feedcrawler.ingestion import (
    extract_social_post_id,
    filter_new_candidates,
    history_ids_from_env,
    normalize_candidate,
    print_ingestion_plan,
)
from feedcrawler.paths import failed_output_dir, post_hash_id, post_output_dir, write_crawl_marker
from feedcrawler.platforms import tiktok as browser_core
from feedcrawler.platforms.douyin_captcha import (
    handle_douyin_captcha_if_present,
    page_has_captcha as page_has_douyin_captcha,
)


PROFILE_DIR = "/Volumes/WD_BLACK/System/Chrome_Profiles/Profile_01"
DOUYIN_URL = (
    "https://www.douyin.com/user/"
    "MS4wLjABAAAAYkvPhj2j6GDt4y9nOuV5w5mrOCxJcCVnO-kPbj3N0ktYn6TlhN7NSwAH9dbUIwHA"
)
SEEKIN_URL = "https://www.seekin.ai/douyin-downloader/"
DEBUG_PORT = 9228
CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
CHROME_RUNTIME_TEMP_DIR = "/Volumes/WD_BLACK/System/Temp"
VERIFY_TIMEOUT_SECONDS = 120

SCRIPT_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = SCRIPT_DIR.parents[1]
DATA_DIR = os.path.abspath(os.environ.get("DATA_DIR", str(PROJECT_ROOT / "data")))

MEDIA_EXTENSIONS = {
    ".aac",
    ".m4a",
    ".mkv",
    ".mov",
    ".mp3",
    ".mp4",
    ".wav",
    ".webm",
}


def _arg(args, name, default=None):
    return getattr(args, name, default) if args is not None else default


def _configure_browser_core(profile_dir="", debug_port=None, output_dir=None):
    global PROFILE_DIR, DEBUG_PORT, DATA_DIR
    if profile_dir:
        PROFILE_DIR = profile_dir
    if debug_port is not None:
        DEBUG_PORT = int(debug_port)
    if output_dir:
        DATA_DIR = os.path.abspath(output_dir)

    browser_core.PROFILE_DIR = PROFILE_DIR
    browser_core.DEBUG_PORT = DEBUG_PORT
    browser_core.CHROME_BIN = CHROME_BIN
    browser_core.CHROME_RUNTIME_TEMP_DIR = CHROME_RUNTIME_TEMP_DIR


def normalize_url(url):
    raw_url = (url or "").strip()
    if not raw_url:
        raise ValueError("URL is empty")
    if not raw_url.startswith(("http://", "https://")):
        raw_url = "https://" + raw_url
    return raw_url.rstrip("/")


def sanitize_file_stem(value):
    cleaned = re.sub(r'[\\/:*?"<>|\r\n\t]+', " ", str(value or "")).strip()
    cleaned = re.sub(r"\s+", " ", cleaned)
    return cleaned[:180] or "douyin_video"


def write_json(path, payload):
    path = Path(path)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def write_text(path, text):
    path = Path(path)
    path.write_text((text or "").rstrip() + "\n", encoding="utf-8")


def wait_for_douyin_tab(target_url, debug_port):
    deadline = time.time() + 60
    list_url = f"http://127.0.0.1:{debug_port}/json/list"
    target_path = urllib.parse.urlparse(target_url).path.rstrip("/")

    while time.time() < deadline:
        try:
            pages = browser_core.get_json(list_url)
            for page in pages:
                page_url = page.get("url", "")
                parsed = urllib.parse.urlparse(page_url)
                if "douyin.com" in parsed.netloc and parsed.path.rstrip("/") == target_path:
                    return page["webSocketDebuggerUrl"]
            for page in pages:
                page_url = page.get("url", "")
                if "douyin.com" in page_url or "seekin.ai" in page_url:
                    return page["webSocketDebuggerUrl"]
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            pass
        time.sleep(1)

    raise TimeoutError("Khong ket noi duoc tab Douyin qua Chrome DevTools.")


def _is_douyin_video_url(url):
    return bool(extract_social_post_id("douyin", url))


def _make_douyin_candidate(url, kind="video", title="", metadata=None):
    post_id = extract_social_post_id("douyin", url)
    if not post_id:
        post_id = post_hash_id(url, prefix="douyin_url")
    return normalize_candidate(
        "douyin",
        {
            "url": url,
            "post_id": post_id,
            "kind": kind,
            "title": title,
            "metadata": metadata or {},
        },
    )


def page_needs_verification(cdp):
    try:
        if page_has_douyin_captcha(cdp):
            return True
    except RuntimeError:
        pass

    value = browser_core.evaluate(
        cdp,
        r"""
(() => {
  const title = document.title || '';
  const text = (document.body?.innerText || '').slice(0, 2000);
  const haystack = `${title}\n${text}`.toLowerCase();
  return (
    title.includes('验证码中间页') ||
    haystack.includes('captcha') ||
    haystack.includes('verify') ||
    haystack.includes('verification') ||
    haystack.includes('安全验证') ||
    haystack.includes('请完成验证') ||
    haystack.includes('请完成下列验证') ||
    haystack.includes('拖动完成上方拼图')
  );
})()
""",
        timeout=15,
    )
    return bool(value)


def wait_for_douyin_verification(
    cdp,
    timeout_seconds=VERIFY_TIMEOUT_SECONDS,
    debug_dir=None,
):
    if timeout_seconds <= 0:
        return False

    probe_deadline = time.time() + min(15, max(3, int(timeout_seconds)))
    while time.time() < probe_deadline:
        try:
            captcha_result = handle_douyin_captcha_if_present(
                cdp,
                timeout_seconds=timeout_seconds,
                debug_dir=debug_dir,
                debug_port=DEBUG_PORT,
            )
            if captcha_result.present:
                if captcha_result.resolved:
                    browser_core.wait_for_dom(cdp)
                    time.sleep(3)
                return True
        except RuntimeError:
            pass

        if page_needs_verification(cdp):
            break
        time.sleep(1)

    if not page_needs_verification(cdp):
        return False

    print("\n===== DOUYIN VERIFICATION =====\n")
    print(
        "Douyin dang hien trang xac minh/captcha. "
        "Hay giai xac minh trong cua so Chrome dang mo; crawler se tu tiep tuc."
    )
    deadline = time.time() + int(timeout_seconds)
    while time.time() < deadline:
        time.sleep(3)
        if not page_needs_verification(cdp):
            browser_core.wait_for_dom(cdp)
            time.sleep(3)
            print("Da qua trang xac minh Douyin, tiep tuc scan.")
            return True

    print(f"Het {timeout_seconds} giay nhung Douyin van o trang xac minh.")
    return True


def wait_for_douyin_profile_data(cdp, attempts=3):
    last_state = {}
    for attempt in range(max(1, int(attempts))):
        state = browser_core.evaluate(
            cdp,
            r"""
(() => {
  const text = document.body?.innerText || '';
  return {
    title: document.title || '',
    verification: document.title.includes('验证码中间页') ||
      text.includes('请完成下列验证') ||
      text.includes('拖动完成上方拼图'),
    serviceError: text.includes('服务异常') || text.includes('重新刷新拉取数据'),
    loginPrompt: text.includes('登录后免费畅享高清视频'),
    profileWorksText: /作品\s*\d+/.test(text),
    videoLinkCount: document.querySelectorAll('a[href*="/video/"]').length,
    noteLinkCount: document.querySelectorAll('a[href*="/note/"]').length
  };
})()
""",
            timeout=15,
        )
        last_state = state if isinstance(state, dict) else {}
        if last_state.get("verification"):
            return last_state
        if not last_state.get("serviceError"):
            return last_state

        print(
            f"Douyin profile bao '服务异常' lan {attempt + 1}; "
            "reload de tranh lay nham link Hot/Trending."
        )
        try:
            cdp.call("Page.reload", {"ignoreCache": True})
        except RuntimeError:
            pass
        browser_core.wait_for_dom(cdp)
        time.sleep(5)
    return last_state


def fetch_douyin_metadata(
    profile_url=None,
    limit=5,
    debug=False,
    debug_port=None,
    profile_dir="",
    verify_timeout=None,
):
    profile_url = normalize_url(profile_url or DOUYIN_URL)
    if _is_douyin_video_url(profile_url):
        return [_make_douyin_candidate(profile_url, kind="video")]

    _configure_browser_core(profile_dir=profile_dir, debug_port=debug_port)
    runtime_profile = None
    browser_process = None
    cdp = None
    try:
        runtime_profile, browser_process = browser_core.open_chrome(
            profile_url,
            int(debug_port or DEBUG_PORT),
        )
        websocket_url = wait_for_douyin_tab(profile_url, int(debug_port or DEBUG_PORT))
        cdp = browser_core.CDPClient(websocket_url)
        browser_core.wait_for_dom(cdp)
        verify_timeout = (
            VERIFY_TIMEOUT_SECONDS
            if verify_timeout is None
            else int(verify_timeout or 0)
        )
        captcha_debug_dir_factory = (
            lambda: failed_output_dir(DATA_DIR, "douyin", profile_url, "captcha")
            if debug
            else None
        )
        wait_for_douyin_verification(
            cdp,
            timeout_seconds=int(os.environ.get("DOUYIN_VERIFY_TIMEOUT", verify_timeout)),
            debug_dir=captcha_debug_dir_factory,
        )
        profile_state = {}
        for verification_pass in range(2):
            profile_state = wait_for_douyin_profile_data(
                cdp,
                attempts=int(os.environ.get("DOUYIN_PROFILE_RELOAD_ATTEMPTS", "3")),
            )
            if not profile_state.get("verification") and not page_needs_verification(cdp):
                break
            print(
                f"Douyin quay lai trang xac minh sau reload lan {verification_pass + 1}; "
                "thu xu ly captcha roi scan lai."
            )
            wait_for_douyin_verification(
                cdp,
                timeout_seconds=int(os.environ.get("DOUYIN_VERIFY_TIMEOUT", verify_timeout)),
                debug_dir=captcha_debug_dir_factory,
            )
        value = browser_core.evaluate(
            cdp,
            f"({DOUYIN_SCAN_SCRIPT})({json.dumps({'limit': int(limit), 'debug': bool(debug)})})",
            await_promise=True,
            timeout=80,
        )
        rows = value.get("rows") if isinstance(value, dict) else value
        if not isinstance(rows, list):
            return []
        if not rows and debug:
            debug_dir = failed_output_dir(DATA_DIR, "douyin", profile_url, "scan_empty")
            page_debug = browser_core.get_current_page_debug(cdp)
            write_debug_file(
                debug_dir,
                "douyin_scan_empty",
                {
                    "profileState": profile_state,
                    "scanResult": value,
                    "page": page_debug,
                },
            )
            print("\n===== DOUYIN SCAN DEBUG =====\n")
            print(debug_dir)
        return [_make_douyin_candidate_from_row(row) for row in rows]
    finally:
        if cdp is not None:
            cdp.close()
        browser_core.terminate_browser_process(browser_process)
        browser_core.cleanup_runtime_profile(runtime_profile)


def _make_douyin_candidate_from_row(row):
    row = dict(row or {})
    url = row.get("url", "")
    kind = row.get("kind") or ("note" if "/note/" in url else "video")
    return _make_douyin_candidate(
        url,
        kind=kind,
        title=row.get("title", ""),
        metadata=row,
    )


DOUYIN_SCAN_SCRIPT = r"""
async payload => {
  const limit = payload.limit || 5;
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const clean = value => (value || '').replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
  const idFromHref = href => {
    try {
      const url = new URL(href, location.href);
      const match = url.pathname.match(/\/(video|note)\/([^/?#]+)/);
      if (!match) return null;
      return {kind: match[1], id: match[2], url: `https://www.douyin.com/${match[1]}/${match[2]}`};
    } catch (_) {
      return null;
    }
  };
  const visible = element => {
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    return (
      rect.width >= 60 &&
      rect.height >= 60 &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < window.innerHeight * 4 &&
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
  const isPinnedCard = card => {
    const text = clean(card?.innerText || '').toLowerCase();
    if (text.includes('pinned') || text.includes('ghim') || text.includes('置顶')) return true;
    const labels = Array.from(card?.querySelectorAll?.('[aria-label], [title]') || [])
      .map(item => `${item.getAttribute('aria-label') || ''} ${item.getAttribute('title') || ''}`.toLowerCase())
      .join(' ');
    return labels.includes('pinned') || labels.includes('ghim') || labels.includes('置顶');
  };
  const collectAnchors = () => {
    const rows = [];
    const seen = new Set();
    for (const anchor of Array.from(document.querySelectorAll('a[href*="/video/"], a[href*="/note/"]'))) {
      const info = idFromHref(anchor.href || anchor.getAttribute('href') || '');
      if (!info || seen.has(info.id)) continue;
      const card = anchor.closest('[data-e2e], li, article, div') || anchor;
      if (!visible(anchor) && !visible(card)) continue;
      const rect = rectInfo(card);
      if (rect.width > 700 || rect.width < 90 || rect.height < 120 || rect.height > 700) continue;
      seen.add(info.id);
      const img = card.querySelector('img') || anchor.querySelector('img');
      const title = clean(
        anchor.getAttribute('title') ||
        anchor.getAttribute('aria-label') ||
        img?.getAttribute('alt') ||
        card.innerText ||
        ''
      );
      rows.push({
        id: info.id,
        post_id: info.id,
        kind: info.kind,
        url: info.url,
        title,
        thumbnail: img ? (img.currentSrc || img.src || '') : '',
        source: 'anchor',
        pinned: isPinnedCard(card),
        rect
      });
    }
    return rows.sort((left, right) => {
      if (Math.abs(left.rect.y - right.rect.y) > 8) return left.rect.y - right.rect.y;
      return left.rect.x - right.rect.x;
    });
  };
  const collectJsonCandidates = () => {
    const rows = [];
    const seen = new Set();
    const pushItem = item => {
      if (!item || typeof item !== 'object') return;
      const rawId =
        item.aweme_id ||
        item.awemeId ||
        item.itemId ||
        item.item_id ||
        item.group_id ||
        item.groupId ||
        item.id ||
        '';
      const id = String(rawId || '').trim();
      if (!/^\d{8,}$/.test(id) || seen.has(id)) return;
      const desc = clean(item.desc || item.description || item.title || item.caption || '');
      const shareUrl = String(
        item.share_url ||
        item.shareUrl ||
        item.share_info?.share_url ||
        item.shareInfo?.shareUrl ||
        ''
      );
      const hrefInfo = idFromHref(shareUrl);
      seen.add(id);
      rows.push({
        id,
        post_id: id,
        kind: hrefInfo?.kind || 'video',
        url: hrefInfo?.url || `https://www.douyin.com/video/${id}`,
        title: desc,
        source: 'json'
      });
    };
    const walk = (value, depth = 0) => {
      if (!value || depth > 8 || rows.length >= limit * 4) return;
      if (Array.isArray(value)) {
        value.slice(0, 120).forEach(item => walk(item, depth + 1));
        return;
      }
      if (typeof value !== 'object') return;
      pushItem(value);
      for (const child of Object.values(value)) {
        if (child && typeof child === 'object') walk(child, depth + 1);
      }
    };
    for (const script of Array.from(document.querySelectorAll('script[type="application/json"], script#__UNIVERSAL_DATA_FOR_REHYDRATION__, script#RENDER_DATA'))) {
      const raw = script.textContent || '';
      if (!raw || raw.length > 8000000 || !/(aweme|video|note|share_url|desc)/i.test(raw)) continue;
      try {
        walk(JSON.parse(raw));
      } catch (_) {
        try {
          walk(JSON.parse(decodeURIComponent(raw)));
        } catch (_) {}
      }
    }
    return rows;
  };
  window.scrollTo(0, 0);
  await delay(3500);
  let anchorRows = collectAnchors();
  for (let pass = 0; pass < 8 && anchorRows.length < limit; pass++) {
    window.scrollBy(0, 850);
    await delay(1200);
    anchorRows = collectAnchors();
  }
  const seen = new Set();
  const rows = [];
  const sourceRows = anchorRows.length ? anchorRows : collectJsonCandidates();
  for (const item of sourceRows) {
    if (!item?.url || seen.has(item.post_id || item.url)) continue;
    seen.add(item.post_id || item.url);
    rows.push(item);
    if (rows.length >= limit) break;
  }
  return {
    url: location.href,
    title: document.title,
    rows,
    debugText: payload.debug ? (document.body?.innerText || '').split('\n').slice(0, 360).join('\n') : ''
  };
}
"""


DOUYIN_DETAIL_SCRIPT = r"""
async payload => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const clean = value => (value || '').replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
  const targetId = payload.postId || (location.pathname.match(/\/(?:video|note)\/([^/?#]+)/) || [])[1] || '';
  await delay(3500);
  const stripMeta = value => clean(String(value || '')
    .replace(/\s*-\s*抖音\s*$/i, '')
    .replace(/\s*\|\s*Douyin\s*$/i, '')
    .replace(/\s*#抖音.*$/i, '')
  );
  const useful = value => {
    const text = stripMeta(value);
    if (!text || text.length < 2) return '';
    if (/^(douyin|抖音|login|follow|share)$/i.test(text)) return '';
    return text;
  };
  const metaTitle = useful(document.querySelector('meta[property="og:title"]')?.content || document.title || '');
  const metaDescription = useful(document.querySelector('meta[property="og:description"]')?.content || '');
  const visibleCaption = [
    '[data-e2e="video-desc"]',
    '[data-e2e="browse-video-desc"]',
    'h1',
    'article h1',
    'div[class*="desc"]',
    'div[class*="title"]'
  ].map(selector => useful(document.querySelector(selector)?.innerText || '')).find(Boolean) || '';
  const jsonCaptions = [];
  const jsonAuthors = [];
  const maybeCurrent = item => {
    if (!item || typeof item !== 'object') return false;
    const ids = [
      item.aweme_id,
      item.awemeId,
      item.itemId,
      item.item_id,
      item.group_id,
      item.groupId,
      item.id
    ].map(value => String(value || ''));
    return targetId && ids.includes(targetId);
  };
  const collectAuthor = author => {
    if (!author || typeof author !== 'object') return;
    const name = clean(author.nickname || author.nickName || author.name || author.unique_id || author.sec_uid || '');
    if (name) jsonAuthors.push(name);
  };
  const walk = (value, depth = 0, insideCurrent = false) => {
    if (!value || depth > 9 || jsonCaptions.length > 20) return;
    if (Array.isArray(value)) {
      value.slice(0, 120).forEach(item => walk(item, depth + 1, insideCurrent));
      return;
    }
    if (typeof value !== 'object') return;
    const current = insideCurrent || maybeCurrent(value);
    collectAuthor(value.author);
    collectAuthor(value.authorInfo);
    collectAuthor(value.user);
    if (current) {
      for (const key of ['desc', 'description', 'title', 'caption']) {
        const text = useful(value[key]);
        if (text) jsonCaptions.push(text);
      }
    }
    for (const child of Object.values(value)) {
      if (child && typeof child === 'object') walk(child, depth + 1, current);
    }
  };
  for (const script of Array.from(document.querySelectorAll('script[type="application/json"], script#__UNIVERSAL_DATA_FOR_REHYDRATION__, script#RENDER_DATA'))) {
    const raw = script.textContent || '';
    if (!raw || raw.length > 8000000 || !/(aweme|video|note|desc|nickname)/i.test(raw)) continue;
    try {
      walk(JSON.parse(raw));
    } catch (_) {
      try {
        walk(JSON.parse(decodeURIComponent(raw)));
      } catch (_) {}
    }
  }
  const canonical = document.querySelector('link[rel="canonical"]')?.href || location.href.split('?')[0];
  const description = visibleCaption || jsonCaptions.find(Boolean) || metaDescription || metaTitle;
  return {
    title: metaTitle || description,
    description,
    author: jsonAuthors.find(Boolean) || '',
    videoUrl: canonical,
    pageTitle: document.title,
    debugText: payload.debug ? (document.body?.innerText || '').split('\n').slice(0, 420).join('\n') : '',
    debugHtml: payload.debug ? (document.documentElement?.outerHTML || '').slice(0, 2000000) : ''
  };
}
"""


def extract_video_details_with_chrome(cdp, video_url, post_id="", include_debug=False):
    browser_core.navigate_to_url(cdp, video_url)
    payload = {"postId": post_id, "debug": bool(include_debug)}
    value = browser_core.evaluate(
        cdp,
        f"({DOUYIN_DETAIL_SCRIPT})({json.dumps(payload)})",
        await_promise=True,
        timeout=80,
    )
    if not isinstance(value, dict):
        return {"title": "", "description": "", "author": "", "debugText": "", "debugHtml": ""}
    for key in ("title", "description", "author", "videoUrl", "debugText", "debugHtml"):
        value[key] = str(value.get(key) or "").strip()
    return value


def run_seekin_flow(
    cdp,
    seekin_url,
    video_url,
    click_download=False,
    wait_seconds=30,
    include_debug=False,
):
    browser_core.navigate_to_url(cdp, seekin_url)
    script = f"""
async () => {{
  const videoUrl = {json.dumps(video_url)};
  const clickDownload = {json.dumps(bool(click_download))};
  const waitSeconds = {int(wait_seconds)};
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
    element.id
  ].filter(Boolean).join(' '));
  const waitForInput = async () => {{
    for (let pass = 0; pass < 20; pass++) {{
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
    if (['url', 'search', 'text'].includes((element.getAttribute('type') || '').toLowerCase())) score += 8;
    if (/url|link|douyin|video|paste|download|search|nhap|nhập/.test(label)) score += 24;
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
    'download now', 'download', 'convert', 'start', 'get link', 'get video',
    'submit', 'search', 'go', 'paste', 'save', 'tai', 'tai xuong', 'tải', 'tải xuống'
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
  await delay(Math.max(3000, waitSeconds * 1000));
  const downloadKeywords = [
    'download', 'mp4', 'video', 'hd', 'quality', 'original', 'watermark',
    'without watermark', 'no watermark', 'save', 'tải xuống', 'tai xuong'
  ];
  const elements = Array.from(document.querySelectorAll('a[href], button, [role="button"]')).filter(visible);
  const resultButtons = elements
    .map((element, index) => {{
      const card = element.closest('.media-item, .result-container');
      const format = clean(card?.querySelector?.('.media-item__format')?.innerText || '');
      const title = clean(card?.querySelector?.('.media-item__title')?.innerText || '');
      const label = clean(`${{format}} ${{labelOf(element)}}`);
      return {{
        index,
        buttonIndex: index,
        tag: element.tagName,
        label,
        title,
        href: '',
        kind: 'result-button',
        rect: rectInfo(element)
      }};
    }})
    .filter(item => {{
      const haystack = `${{item.label}} ${{item.title}}`.toLowerCase();
      return item.tag === 'BUTTON' && haystack.includes('download') && haystack.includes('mp4');
    }});
  const hrefCandidates = elements
    .map((element, index) => {{
      const href = absoluteUrl(element.href || element.getAttribute('href') || '');
      const label = labelOf(element);
      return {{
        index,
        tag: element.tagName,
        label,
        href,
        rect: rectInfo(element)
      }};
    }})
    .filter(item => {{
      const haystack = `${{item.label}} ${{item.href}}`.toLowerCase();
      return /^https?:\\/\\//i.test(item.href) && downloadKeywords.some(keyword => haystack.includes(keyword));
    }});
  const candidateScore = item => {{
    const value = `${{item.label}} ${{item.href}} ${{item.kind || ''}}`.toLowerCase();
    let score = 0;
    if (item.kind === 'result-button') score += 200;
    if (value.includes('1080p')) score += 80;
    else if (value.includes('720p')) score += 65;
    else if (value.includes('4k')) score += 45;
    else if (value.includes('540p')) score += 25;
    if (value.includes('mp4')) score += 50;
    if (value.includes('download')) score += 20;
    if (value.includes('jpg') || value.includes('image')) score -= 120;
    if (item.href && item.href.startsWith(location.origin) && !value.includes('mp4')) score -= 160;
    return score;
  }};
  const downloadCandidates = [...resultButtons, ...hrefCandidates]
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
    if (target) {{
      target.scrollIntoView?.({{block: 'center', inline: 'center'}});
      await delay(500);
      target.click();
      clickedDownload = true;
      downloadLabel = item.label;
      await delay(7000);
    }}
  }}
  return {{
    seekinUrl: location.href,
    title: document.title,
    inputFound,
    inputLabel: input ? labelOf(input) : '',
    clickedSubmit,
    submitLabel,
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
    value = browser_core.evaluate(
        cdp,
        f"({script})()",
        await_promise=True,
        timeout=max(50, int(wait_seconds) + 40),
    )
    return value if isinstance(value, dict) else {}


def choose_seekin_media_option(options):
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
            result += 200
        if "mp4" in value or "video" in value:
            result += 90
        if "1080p" in value:
            result += 80
        elif "720p" in value:
            result += 65
        elif "4k" in value:
            result += 45
        elif "540p" in value:
            result += 25
        if "download" in value:
            result += 35
        if "original" in value or "hd" in value:
            result += 25
        if "without watermark" in value or "no watermark" in value:
            result += 50
        elif "watermark" in value:
            result += 5
        if href.endswith((".mp4", ".mov", ".webm")):
            result += 75
        if "/api/" in href or "download" in href:
            result += 15
        if any(word in value for word in ("audio", "mp3", "m4a")):
            result -= 80
        if any(
            word in value
            for word in (
                "youtube",
                "instagram",
                "facebook",
                "twitter",
                "x.com",
                "terms",
                "privacy",
                "pinterest",
                "bilibili",
                "xiaohongshu",
            )
        ):
            result -= 140
        if (
            href.rstrip("/").endswith("seekin.ai")
            or href.rstrip("/").endswith("douyin-downloader")
        ) and option.get("buttonIndex") is None:
            result -= 140
        return result

    best = sorted(usable, key=score, reverse=True)[0]
    return best if score(best) > -50 else {}


def seekin_captured_download_options(seekin_result):
    options = []
    for item in seekin_result.get("capturedDownloads", []) or []:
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
        if depth > 8 or len(candidates) > 50:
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
        if ".mp4" in lower or "video" in lower:
            result += 80
        if "download" in lower:
            result += 25
        if any(word in lower for word in ("audio", "mp3", "m4a")):
            result -= 80
        return result

    return sorted(candidates, key=score, reverse=True)[0] if candidates else ""


def _extract_url_from_html(html):
    urls = re.findall(r"https?://[^\"' <>)]+", html or "")
    urls = [url.replace("\\/", "/") for url in urls]
    scored = []
    for url in urls:
        lower = url.lower()
        score = 0
        if ".mp4" in lower or "video" in lower:
            score += 80
        if "download" in lower:
            score += 25
        if any(word in lower for word in ("youtube", "facebook", "privacy", "terms")):
            score -= 120
        scored.append((score, url))
    scored = [item for item in scored if item[0] > 0]
    return sorted(scored, reverse=True)[0][1] if scored else ""


def download_seekin_media(option, output_dir, title, video_id, referer, debug_events=None):
    url = option.get("href", "")
    if not url:
        return ""

    def build_request(target_url, request_referer):
        media_host = (urllib.parse.urlparse(target_url).hostname or "").lower()
        media_domains = (
            "365yg.com",
            "douyin.com",
            "douyinvod.com",
            "douyinpic.com",
            "bytecdn.cn",
            "bytedance.com",
        )
        referer_header = (
            "https://www.douyin.com/"
            if any(media_host == domain or media_host.endswith("." + domain) for domain in media_domains)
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
        return urllib.request.Request(
            target_url,
            headers=headers,
        )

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
                raise RuntimeError("Seekin tra ve JSON nhung khong co media URL hop le.")
            next_option = {"href": candidate_url, "label": option.get("label", "")}
            return download_seekin_media(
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
                raise RuntimeError("Seekin download URL tra ve HTML, chua phai file video.")
            next_option = {"href": candidate_url, "label": option.get("label", "")}
            return download_seekin_media(
                next_option,
                output_dir,
                title,
                video_id,
                final_url,
                debug_events=debug_events,
            )

        filename = filename_from_content_disposition(content_disposition)
        if filename:
            output_path = Path(output_dir) / filename
        else:
            extension = extension_from_response(final_url, content_type, ".mp4")
            label = sanitize_file_stem(option.get("label", "")).replace(" ", "_")
            stem = sanitize_file_stem(f"{title} [{video_id}]")
            if label and label != "douyin_video":
                stem = f"{stem} {label}"
            output_path = Path(output_dir) / f"{stem}{extension}"

        if output_path.exists():
            return str(output_path)
        with output_path.open("wb") as file:
            shutil.copyfileobj(response, file)
    return str(output_path)


def list_output_files(output_dir):
    result = []
    try:
        names = sorted(os.listdir(output_dir))
    except FileNotFoundError:
        return result
    for name in names:
        if name in {"content.txt", "metadata.txt", "debug.json"}:
            continue
        path = Path(output_dir) / name
        if path.is_file() and path.suffix.lower() in MEDIA_EXTENSIONS:
            result.append(str(path))
    return result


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
        partial_path = Path(output_dir) / name
        completed_path = Path(output_dir) / completed_name
        if completed_name and completed_path.exists():
            partial_path.unlink(missing_ok=True)


def wait_for_output_files(output_dir, timeout_seconds=180):
    deadline = time.time() + int(timeout_seconds)
    while time.time() < deadline:
        files = list_output_files(output_dir)
        try:
            partials = [
                name
                for name in os.listdir(output_dir)
                if name.lower().endswith((".crdownload", ".part"))
            ]
        except FileNotFoundError:
            partials = []
        if files and not partials:
            return files
        time.sleep(2)
    return list_output_files(output_dir)


def build_metadata(profile_url, video_info, video_url):
    return {
        "title": video_info.get("title", ""),
        "id": video_info.get("id", ""),
        "video_url": video_url,
        "author": video_info.get("author", ""),
        "profile_url": profile_url,
        "description": video_info.get("description", ""),
        "seekin_url": "",
        "seekin_input_found": False,
        "seekin_submit_clicked": False,
        "seekin_download_clicked": False,
        "seekin_selected_media": "",
        "download_candidates": [],
        "created_at": datetime.datetime.now().isoformat(timespec="seconds"),
        "files": [],
    }


def write_content_file(output_dir, description):
    content_path = Path(output_dir) / "content.txt"
    write_text(content_path, description or "")
    return str(content_path)


def write_metadata_file(output_dir, metadata):
    lines = [
        f"Title: {metadata.get('title', '')}",
        f"Video ID: {metadata.get('id', '')}",
        f"Video URL: {metadata.get('video_url', '')}",
        f"Author: {metadata.get('author', '')}",
        f"Profile URL: {metadata.get('profile_url', '')}",
        f"Seekin URL: {metadata.get('seekin_url', '')}",
        f"Seekin input found: {metadata.get('seekin_input_found', '')}",
        f"Seekin submit clicked: {metadata.get('seekin_submit_clicked', '')}",
        f"Seekin download clicked: {metadata.get('seekin_download_clicked', '')}",
        f"Seekin selected media: {metadata.get('seekin_selected_media', '')}",
        f"Created at: {metadata.get('created_at', '')}",
        "",
        "Download candidates:",
    ]
    candidates = metadata.get("download_candidates", [])
    if candidates:
        for candidate in candidates:
            label = str(candidate.get("label", "")).replace("\n", " ")
            href = candidate.get("href", "")
            lines.append(f"- {label} {href}".strip())
    else:
        lines.append("- (chua thay link/nut download ro rang)")
    lines.extend(["", "Files:"])
    files = metadata.get("files", [])
    if files:
        lines.extend(f"- {path}" for path in files)
    else:
        lines.append("- (chua thay file download trong output folder)")
    metadata_path = Path(output_dir) / "metadata.txt"
    write_text(metadata_path, "\n".join(lines))
    return str(metadata_path)


def write_debug_file(output_dir, reason, payload):
    debug_path = Path(output_dir) / "debug.json"
    write_json(
        debug_path,
        {
            "reason": reason,
            "createdAt": datetime.datetime.now().isoformat(timespec="seconds"),
            **payload,
        },
    )
    return str(debug_path)


def history_has_post(platform, post_id):
    if not post_id:
        return False
    history = history_ids_from_env()
    return f"{platform}:{post_id}" in history or str(post_id) in history


def _douyin_output_dir(output_base, profile_url, post_id, status=None):
    output_dir = post_output_dir(output_base, "douyin", profile_url, post_id)
    marker_status = status or (
        "skipped_history" if history_has_post("douyin", post_id) else "crawled"
    )
    write_crawl_marker(output_dir, "douyin", profile_url, post_id, status=marker_status)
    return str(output_dir)


def crawl_douyin_video_url(profile_url, candidate, output_dir=None, args=None):
    output_base = os.path.abspath(output_dir or _arg(args, "output_dir", DATA_DIR) or DATA_DIR)
    _configure_browser_core(
        profile_dir=_arg(args, "profile_dir", ""),
        debug_port=_arg(args, "debug_port", None),
        output_dir=output_base,
    )
    candidate = normalize_candidate("douyin", candidate)
    video_url = candidate["url"]
    post_id = candidate["post_id"]
    output_path = _douyin_output_dir(output_base, profile_url, post_id)
    if history_has_post("douyin", post_id):
        print("\n===== OUTPUT FOLDER =====\n")
        print(output_path)
        print("\n===== SKIP HISTORY =====\n")
        print(f"douyin:{post_id} da co trong Sent_History/Crawled_Links; bo qua crawl chi tiet.")
        return {"candidate": candidate, "output_dir": output_path, "exit_code": 0, "skipped": True}

    runtime_profile = None
    browser_process = None
    cdp = None
    try:
        runtime_profile, browser_process = browser_core.open_chrome(video_url, int(DEBUG_PORT))
        websocket_url = wait_for_douyin_tab(video_url, int(DEBUG_PORT))
        cdp = browser_core.CDPClient(websocket_url)
        video_page = extract_video_details_with_chrome(
            cdp,
            video_url,
            post_id=post_id,
            include_debug=bool(_arg(args, "debug", False)),
        )
        video_info = {
            "id": post_id,
            "url": video_url,
            "webpage_url": video_url,
            "title": video_page.get("title") or candidate.get("title", ""),
            "author": video_page.get("author", ""),
            "description": video_page.get("description", "") or candidate.get("title", ""),
        }
        metadata = build_metadata(profile_url, video_info, video_url)
        metadata["files"] = list_output_files(output_path)
        content_path = write_content_file(output_path, metadata.get("description", ""))
        metadata_path = write_metadata_file(output_path, metadata)

        print("\n===== DOUYIN TARGET =====\n")
        print(metadata.get("title") or "(khong co title)")
        print(video_url)
        print("\n===== OUTPUT FOLDER =====\n")
        print(output_path)

        if _arg(args, "dry_run", False):
            print("\nDry-run: da luu content/metadata, chua mo Seekin.")
            print(content_path)
            print(metadata_path)
            return {"candidate": candidate, "output_dir": output_path, "exit_code": 0}

        if metadata["files"]:
            print("\n===== FILES DA CO SAN, BO QUA TAI LAI =====\n")
            for path in metadata["files"]:
                print(path)
            return {"candidate": candidate, "output_dir": output_path, "exit_code": 0}

        browser_core.set_download_behavior(cdp, output_path)
        seekin_result = run_seekin_flow(
            cdp,
            _arg(args, "seekin_url", SEEKIN_URL) or SEEKIN_URL,
            video_url,
            click_download=True,
            wait_seconds=int(_arg(args, "wait_seekin", 30) or 30),
            include_debug=bool(_arg(args, "debug", False)),
        )
        selected_media = choose_seekin_media_option(
            seekin_captured_download_options(seekin_result)
            + (seekin_result.get("mediaOptions", []) or [])
        )
        errors = []
        events = []
        wait_for_output_files(output_path, timeout_seconds=180)
        if selected_media and selected_media.get("href"):
            try:
                download_seekin_media(
                    selected_media,
                    output_path,
                    metadata.get("title", "") or "douyin_video",
                    post_id,
                    seekin_result.get("seekinUrl")
                    or _arg(args, "seekin_url", SEEKIN_URL)
                    or SEEKIN_URL,
                    debug_events=events,
                )
            except Exception as error:
                errors.append(str(error))
        elif selected_media and selected_media.get("buttonIndex") is not None:
            if not list_output_files(output_path):
                errors.append("Da click nut download Seekin nhung chua thay file trong output folder.")
        else:
            errors.append("Khong tim thay media option do Seekin tao ra.")

        cleanup_partial_downloads(output_path)
        metadata["seekin_url"] = seekin_result.get("seekinUrl", "")
        metadata["seekin_input_found"] = bool(seekin_result.get("inputFound"))
        metadata["seekin_submit_clicked"] = bool(seekin_result.get("clickedSubmit"))
        metadata["seekin_download_clicked"] = bool(seekin_result.get("clickedDownload"))
        metadata["seekin_selected_media"] = (
            selected_media.get("label", "") if selected_media else ""
        )
        metadata["download_candidates"] = seekin_result.get("downloadCandidates", [])
        metadata["files"] = list_output_files(output_path)
        write_content_file(output_path, metadata.get("description", ""))
        write_metadata_file(output_path, metadata)
        if errors or _arg(args, "debug", False) or not metadata["files"]:
            debug_reason = (
                "douyin_download_issue"
                if errors or not metadata["files"]
                else "douyin_debug_requested"
            )
            write_debug_file(
                output_path,
                debug_reason,
                {
                    "candidate": candidate,
                    "videoPage": video_page,
                    "seekinResult": seekin_result,
                    "selectedMedia": selected_media,
                    "seekinMediaResponses": events,
                    "errors": errors,
                },
            )

        print("\n===== SEEKIN STATUS =====\n")
        print("Input found:", metadata["seekin_input_found"])
        print("Submit clicked:", metadata["seekin_submit_clicked"])
        print("Download clicked:", metadata["seekin_download_clicked"])
        print("\n===== FILES DA LUU =====\n")
        if metadata["files"]:
            for path in metadata["files"]:
                print(path)
        else:
            print("(chua thay file download trong output folder)")
        return {
            "candidate": candidate,
            "output_dir": output_path,
            "exit_code": 0 if metadata["files"] or not errors else 1,
        }
    finally:
        if cdp is not None:
            cdp.close()
        browser_core.terminate_browser_process(browser_process)
        browser_core.cleanup_runtime_profile(runtime_profile)


def crawl_douyin_targets(profile_url=None, history_ids=None, limit=5, args=None, no_telegram=True):
    profile_url = normalize_url(profile_url or DOUYIN_URL)
    candidates = fetch_douyin_metadata(
        profile_url,
        limit=limit,
        debug=bool(_arg(args, "debug", False)),
        debug_port=_arg(args, "debug_port", None) or DEBUG_PORT,
        profile_dir=_arg(args, "profile_dir", ""),
        verify_timeout=_arg(args, "douyin_verify_timeout", VERIFY_TIMEOUT_SECONDS),
    )
    fresh, skipped = filter_new_candidates("douyin", candidates, history_ids, limit=limit)
    print_ingestion_plan("douyin", candidates, fresh, skipped)
    results = []
    for candidate in fresh:
        results.append(
            crawl_douyin_video_url(
                profile_url,
                candidate,
                output_dir=_arg(args, "output_dir", DATA_DIR),
                args=args,
            )
        )
    return results

