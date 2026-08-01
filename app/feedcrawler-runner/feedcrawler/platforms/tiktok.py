#!/usr/bin/env python3

import datetime
import json
import mimetypes
import os
import re
import shutil
import socket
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


PROFILE_DIR = str(runner_chrome_profile_dir())
TIKTOK_URL = "https://www.tiktok.com/@av_abcxyz"
SAVETIK_URL = "https://savetik.app/"
DEBUG_PORT = 9227
CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

CHROME_RUNTIME_TEMP_DIR = "/Volumes/WD_BLACK/System/Temp"


def terminate_browser_process(browser_process):
    _terminate_browser_process(browser_process)


def cleanup_runtime_profile(runtime_profile):
    _cleanup_runtime_profile(runtime_profile, CHROME_RUNTIME_TEMP_DIR)
SCRIPT_DIR = str(RUNNER_ROOT)
DATA_DIR = str(runner_data_dir())




def sanitize_folder_name(value):
    cleaned = re.sub(r"[^A-Za-z0-9_.-]+", "_", value).strip("._")
    return cleaned[:120] or "tiktok"


def sanitize_file_stem(value):
    cleaned = re.sub(r'[\\/:*?"<>|\r\n\t]+', " ", value).strip()
    cleaned = re.sub(r"\s+", " ", cleaned)
    return cleaned[:180] or "tiktok_video"


def normalize_url(url):
    raw_url = url.strip()
    if not raw_url:
        raise ValueError("URL is empty")
    if not raw_url.startswith(("http://", "https://")):
        raw_url = "https://" + raw_url
    return raw_url.rstrip("/")


def profile_handle_from_url(url):
    try:
        parsed = urllib.parse.urlparse(normalize_url(url))
    except ValueError:
        return ""
    parts = [part for part in parsed.path.split("/") if part]
    if parts and parts[0].startswith("@"):
        return parts[0].lower()
    return ""


def candidate_belongs_to_profile(candidate_url, profile_handle):
    if not profile_handle:
        return True
    try:
        parsed = urllib.parse.urlparse(normalize_url(candidate_url))
    except ValueError:
        return False
    parts = [part.lower() for part in parsed.path.split("/") if part]
    return len(parts) >= 3 and parts[0] == profile_handle and parts[1] == "video"


def copy_profile_to_temp():
    return _copy_profile_to_temp(
        PROFILE_DIR,
        CHROME_RUNTIME_TEMP_DIR,
        prefix="chrome_profile_01_tiktok_runtime_",
    )


def open_chrome(target_url, debug_port):
    return _open_chrome(
        target_url,
        debug_port,
        PROFILE_DIR,
        CHROME_BIN,
        CHROME_RUNTIME_TEMP_DIR,
        runtime_profile_prefix="chrome_profile_01_tiktok_runtime_",
    )


def get_json(url, timeout=2):
    with urllib.request.urlopen(url, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def wait_for_tiktok_tab(target_url, debug_port):
    deadline = time.time() + 60
    list_url = f"http://127.0.0.1:{debug_port}/json/list"
    target_path = urllib.parse.urlparse(target_url).path.rstrip("/")

    while time.time() < deadline:
        try:
            pages = [
                page
                for page in get_json(list_url)
                if page.get("type") == "page" and page.get("webSocketDebuggerUrl")
            ]
            for page in pages:
                page_url = page.get("url", "")
                parsed = urllib.parse.urlparse(page_url)
                if "tiktok.com" in parsed.netloc and parsed.path.rstrip("/") == target_path:
                    return page["webSocketDebuggerUrl"]
            for page in pages:
                page_url = page.get("url", "")
                if "tiktok.com" in page_url:
                    return page["webSocketDebuggerUrl"]
        except (urllib.error.URLError, TimeoutError, ConnectionError, socket.timeout):
            pass
        time.sleep(1)

    raise TimeoutError("Khong ket noi duoc tab TikTok qua Chrome DevTools.")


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

    raise TimeoutError("Trang chua san sang de doc DOM.")


def is_transient_context_error(error):
    message = str(error)
    return (
        "Cannot find default execution context" in message or
        "Execution context was destroyed" in message or
        "Cannot access a disposed object" in message or
        "Inspected target navigated or closed" in message
    )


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


def extract_video_details_with_chrome(cdp, video_url, include_debug=False):
    navigate_to_url(cdp, video_url)

    script = r"""
async includeDebug => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const clean = value => (value || '').replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
  const targetUniqueId = decodeURIComponent((location.pathname.match(/^\/@([^/]+)/) || [])[1] || '').toLowerCase();
  const currentVideoId = (location.pathname.match(/\/video\/([^/?#]+)/) || [])[1] || '';
  await delay(3000);

  const metaTitle = clean(document.querySelector('meta[property="og:title"]')?.content || '');
  const metaDescription = clean(document.querySelector('meta[property="og:description"]')?.content || '');
  const stripTikTokMeta = value => {
    let text = clean(value);
    if (!text) return '';
    const quoted = text.match(/[“"]([^"”]+)[”"]/);
    if (quoted?.[1]) return clean(quoted[1]);
    const colon = text.match(/(?:TikTok video from|video from|TikTok).*?:\s*(.+)$/i);
    if (colon?.[1]) text = colon[1];
    text = text
      .replace(/\s*original sound\s*-\s*.+$/i, '')
      .replace(/\s*nhạc nền\s*-\s*.+$/i, '')
      .replace(/\s*\| TikTok\s*$/i, '')
      .replace(/\s*#TikTok.*$/i, '')
      .trim();
    return clean(text);
  };
  const usefulCaption = value => {
    const text = clean(value);
    if (!text || text.length < 2) return '';
    if (/^(TikTok|Log in|Sign up|Follow|Following|For You|Explore)$/i.test(text)) return '';
    if (/^\d+(?:\.\d+)?[KkMm]?$/.test(text)) return '';
    return text;
  };
  const visibleCaption = [
    '[data-e2e="browse-video-desc"]',
    '[data-e2e="video-desc"]',
    'h1[data-e2e="browse-video-desc"]',
    'h1[data-e2e="video-desc"]',
    'div[data-e2e="browse-video-desc"]',
    'div[data-e2e="video-desc"]'
  ]
    .map(selector => usefulCaption(document.querySelector(selector)?.innerText || ''))
    .find(Boolean) || '';
  const jsonCaptions = [];
  const jsonAuthors = [];
  const collectAuthor = author => {
    if (!author || typeof author !== 'object') return;
    const uniqueId = clean(author.uniqueId || author.unique_id || author.secUid || '').toLowerCase();
    const nickname = clean(author.nickname || author.nickName || author.name || '');
    if (targetUniqueId && uniqueId === targetUniqueId && nickname) jsonAuthors.push(nickname);
  };
  const walkJson = (value, depth = 0) => {
    if (!value || depth > 8 || jsonCaptions.length > 20) return;
    if (Array.isArray(value)) {
      value.slice(0, 80).forEach(item => walkJson(item, depth + 1));
      return;
    }
    if (typeof value !== 'object') return;
    collectAuthor(value.author);
    collectAuthor(value.authorInfo);
    collectAuthor(value.user);
    const directUniqueId = clean(value.uniqueId || value.unique_id || '').toLowerCase();
    const directNickname = clean(value.nickname || value.nickName || value.name || '');
    if (targetUniqueId && directUniqueId === targetUniqueId && directNickname) jsonAuthors.push(directNickname);

    const objectIds = [
      value.id,
      value.itemId,
      value.awemeId,
      value.aweme_id,
      value.video?.id,
      value.itemStruct?.id
    ].map(item => String(item || ''));
    const isCurrentVideoObject = currentVideoId && objectIds.includes(currentVideoId);
    for (const [key, child] of Object.entries(value)) {
      if (isCurrentVideoObject && typeof child === 'string' && /^(desc|description)$/i.test(key)) {
        const caption = usefulCaption(stripTikTokMeta(child));
        if (caption) jsonCaptions.push(caption);
      } else if (child && typeof child === 'object') {
        walkJson(child, depth + 1);
      }
    }
  };
  for (const script of Array.from(document.querySelectorAll('script[type="application/json"], script#__UNIVERSAL_DATA_FOR_REHYDRATION__, script#SIGI_STATE'))) {
    const raw = script.textContent || '';
    if (!raw || raw.length > 5000000 || !/"(?:desc|description|title|uniqueId|nickname|nickName)"/i.test(raw)) continue;
    try {
      walkJson(JSON.parse(raw));
    } catch (_) {}
  }
  const author = jsonAuthors.find(Boolean) || '';
  const canonical = document.querySelector('link[rel="canonical"]')?.href || location.href.split('?')[0];
  const description =
    visibleCaption ||
    jsonCaptions.find(Boolean) ||
    '';

  return {
    title: metaTitle || visibleCaption,
    author,
    description,
    videoUrl: canonical,
    pageTitle: document.title,
    debugText: includeDebug ? (document.body?.innerText || '').split('\n').slice(0, 420).join('\n') : '',
    debugHtml: includeDebug ? (document.documentElement?.outerHTML || '').slice(0, 2000000) : ''
  };
}
"""
    value = evaluate(cdp, f"({script})({json.dumps(bool(include_debug))})", await_promise=True, timeout=70)
    if not isinstance(value, dict):
        return {"description": "", "debugText": "", "debugHtml": ""}
    value["title"] = value.get("title", "").strip()
    value["author"] = value.get("author", "").strip()
    value["description"] = value.get("description", "").strip()
    value["videoUrl"] = value.get("videoUrl", "").strip()
    value["debugText"] = value.get("debugText", "")
    value["debugHtml"] = value.get("debugHtml", "")
    return value


def run_savetik_flow(cdp, savetik_url, video_url, click_download=False, wait_seconds=25, include_debug=False):
    navigate_to_url(cdp, savetik_url)

    script = f"""
async () => {{
  const videoUrl = {json.dumps(video_url)};
  const clickDownload = {json.dumps(bool(click_download))};
  const waitSeconds = {int(wait_seconds)};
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
      rect.top < window.innerHeight &&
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
  const inputScore = element => {{
    const label = labelOf(element).toLowerCase();
    let score = visible(element) ? 10 : -100;
    if (['url', 'search', 'text'].includes((element.getAttribute('type') || '').toLowerCase())) score += 8;
    if (/url|link|tiktok|video|paste|search|nhap|nhập/.test(label)) score += 22;
    if (element.tagName === 'TEXTAREA') score += 3;
    const rect = element.getBoundingClientRect();
    score += Math.min(10, Math.round(rect.width / 80));
    return score;
  }};

  const inputs = Array.from(document.querySelectorAll('input, textarea, [contenteditable="true"]'))
    .filter(visible)
    .sort((left, right) => inputScore(right) - inputScore(left));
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
    'download', 'convert', 'start', 'get link', 'get video', 'submit', 'search',
    'go', 'paste', 'save', 'tai', 'tai xuong', 'tải', 'tải xuống'
  ];
  const actionElements = Array.from(document.querySelectorAll('button, input[type="submit"], input[type="button"], a, [role="button"]'))
    .filter(visible)
    .map(element => ({{element, label: labelOf(element)}}))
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
    'download', 'mp4', 'video', 'hd', 'watermark', 'without watermark',
    'no watermark', 'tải xuống', 'tai xuong'
  ];
  const downloadCandidates = Array.from(document.querySelectorAll('a[href], button, [role="button"]'))
    .filter(visible)
    .map((element, index) => {{
      const href = element.href || element.getAttribute('href') || '';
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
    }})
    .slice(0, 30);
  const mediaOptions = [
    ...downloadCandidates,
    ...Array.from(document.querySelectorAll('video source[src], video[src]'))
      .map((element, index) => ({{
        index,
        tag: element.tagName,
        label: 'video source',
        href: element.src || element.getAttribute('src') || '',
        rect: {{x: 0, y: 0, width: 0, height: 0}}
      }}))
      .filter(item => /^https?:\\/\\//i.test(item.href))
  ].slice(0, 30);

  let clickedDownload = false;
  let downloadLabel = '';
  if (clickDownload && downloadCandidates.length) {{
    const item = downloadCandidates[0];
    const elements = Array.from(document.querySelectorAll('a[href], button, [role="button"]')).filter(visible);
    const target = elements[item.index];
    if (target) {{
      target.scrollIntoView?.({{block: 'center', inline: 'center'}});
      await delay(500);
      target.click();
      clickedDownload = true;
      downloadLabel = item.label;
      await delay(5000);
    }}
  }}

  return {{
    savetikUrl: location.href,
    title: document.title,
    inputFound,
    inputLabel: input ? labelOf(input) : '',
    clickedSubmit,
    submitLabel,
    clickedDownload,
    downloadLabel,
    downloadCandidates,
    mediaOptions,
    debugText: includeDebug ? (document.body?.innerText || '').split('\\n').slice(0, 360).join('\\n') : '',
    debugHtml: includeDebug ? (document.documentElement?.outerHTML || '').slice(0, 2000000) : ''
  }};
}}
"""
    value = evaluate(cdp, f"({script})()", await_promise=True, timeout=max(45, wait_seconds + 35))
    return value if isinstance(value, dict) else {}


def get_current_page_debug(cdp):
    script = r"""
(() => ({
  url: location.href,
  title: document.title,
  text: (document.body?.innerText || '').split('\n').slice(0, 420).join('\n'),
  links: Array.from(document.querySelectorAll('a[href]'))
    .map((anchor, index) => ({
      index,
      href: anchor.href,
      text: (anchor.innerText || anchor.getAttribute('aria-label') || '').slice(0, 300)
    }))
    .slice(0, 60)
}))()
"""
    value = evaluate(cdp, script, timeout=30)
    return value if isinstance(value, dict) else {}


def choose_savetik_media_option(options):
    blocked_terms = (
        "apk",
        "android",
        "ios",
        "app store",
        "play.google",
        "google play",
        "facebook",
        "twitter",
    )
    usable = [
        option
        for option in options
        if (option.get("href") or "").startswith(("http://", "https://"))
        and not any(
            term in f"{option.get('label', '')} {option.get('href', '')}".lower()
            for term in blocked_terms
        )
    ]
    if not usable:
        return {}

    def score(option):
        label = (option.get("label") or "").lower()
        href = (option.get("href") or "").lower()
        value = label + " " + href
        result = 0
        if "mp4" in value or "video" in value:
            result += 80
        if "without watermark" in value or "no watermark" in value:
            result += 70
        elif "watermark" in value:
            result += 10
        if "hd" in value:
            result += 20
        if href.endswith((".mp4", ".mov", ".webm")):
            result += 60
        if "download" in value:
            result += 25
        if "other" in label or href.rstrip("/").endswith("savetik.app"):
            result -= 120
        if any(word in value for word in ("audio", "mp3", "m4a")):
            result -= 80
        return result

    return sorted(usable, key=score, reverse=True)[0]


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


def download_savetik_media(option, output_dir, title, video_id, referer, debug_events=None):
    url = option.get("href", "")
    if not url:
        return ""

    def build_request(target_url, request_referer):
        return urllib.request.Request(
            target_url,
            headers={
                "User-Agent": (
                    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                    "AppleWebKit/537.36 (KHTML, like Gecko) "
                    "Chrome/125.0.0.0 Safari/537.36"
                ),
                "Referer": request_referer,
            },
        )

    request = build_request(url, referer)
    with urllib.request.urlopen(request, timeout=300) as response:
        final_url = response.geturl()
        content_type = response.headers.get("content-type", "")
        content_disposition = response.headers.get("content-disposition", "")

        if "json" in content_type.lower():
            payload = json.loads(response.read().decode("utf-8"))
            if debug_events is not None:
                debug_events.append({"url": url, "payload": payload})
            candidate_url = payload.get("fileUrl") or payload.get("url") or payload.get("downloadUrl") or ""
            if not candidate_url.startswith(("http://", "https://")):
                raise RuntimeError("Savetik tra ve JSON nhung khong co fileUrl/url hop le.")
            next_option = {"href": candidate_url, "label": option.get("label", "")}
            return download_savetik_media(next_option, output_dir, title, video_id, final_url, debug_events=debug_events)

        if "text/html" in content_type.lower():
            preview = response.read(12000).decode("utf-8", errors="replace")
            if debug_events is not None:
                debug_events.append({"url": url, "contentType": content_type, "htmlPreview": preview})
            raise RuntimeError("Savetik download URL tra ve HTML, chua phai file video.")

        filename = filename_from_content_disposition(content_disposition)
        if filename:
            output_path = os.path.join(output_dir, filename)
        else:
            extension = extension_from_response(final_url, content_type, ".mp4")
            label = sanitize_folder_name(option.get("label", "").replace(" ", "_"))
            stem = sanitize_file_stem(f"{title} [{video_id}]")
            if label:
                stem = f"{stem} {label}"
            output_path = os.path.join(output_dir, stem + extension)

        if os.path.exists(output_path) and os.path.getsize(output_path) > 0:
            return output_path
        with open(output_path, "wb") as file:
            shutil.copyfileobj(response, file)
    return output_path


def write_json(path, payload):
    with open(path, "w", encoding="utf-8") as file:
        json.dump(payload, file, ensure_ascii=False, indent=2)
        file.write("\n")


def write_text(path, text):
    with open(path, "w", encoding="utf-8") as file:
        file.write(text.rstrip() + "\n")


def write_content_file(output_dir, description):
    text = (description or "").strip()
    content_path = os.path.join(output_dir, "content.txt")
    write_text(content_path, text)
    return content_path


def write_metadata_file(output_dir, metadata):
    lines = [
        f"Title: {metadata.get('title', '')}",
        f"Video ID: {metadata.get('id', '')}",
        f"Video URL: {metadata.get('video_url', '')}",
        f"Author: {metadata.get('author', '')}",
        f"Profile Name: {metadata.get('author', '')}",
        f"Profile URL: {metadata.get('profile_url', '')}",
        f"Savetik URL: {metadata.get('savetik_url', '')}",
        f"Savetik input found: {metadata.get('savetik_input_found', '')}",
        f"Savetik submit clicked: {metadata.get('savetik_submit_clicked', '')}",
        f"Savetik download clicked: {metadata.get('savetik_download_clicked', '')}",
        f"Savetik selected media: {metadata.get('savetik_selected_media', '')}",
        f"Created at: {metadata.get('created_at', '')}",
        "",
        "Download candidates:",
    ]
    candidates = metadata.get("download_candidates", [])
    if candidates:
        for candidate in candidates:
            label = candidate.get("label", "").replace("\n", " ")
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


def build_metadata(profile_url, video_info, video_url):
    return {
        "title": video_info.get("title", ""),
        "id": video_info.get("id", ""),
        "video_url": video_url,
        "author": video_info.get("author", ""),
        "profile_url": profile_url,
        "description": video_info.get("description", ""),
        "savetik_url": "",
        "savetik_input_found": False,
        "savetik_submit_clicked": False,
        "savetik_download_clicked": False,
        "savetik_selected_media": "",
        "download_candidates": [],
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
from feedcrawler.paths import post_output_dir as _post_output_dir
from feedcrawler.paths import write_crawl_marker as _write_crawl_marker


def _arg(args, name, default=None):
    return getattr(args, name, default) if args is not None else default


def history_has_post(platform, post_id):
    if not post_id:
        return False
    history = _history_ids_from_env()
    return f"{platform}:{post_id}" in history or str(post_id) in history


def _is_tiktok_video_url(url):
    return bool(_extract_social_post_id("tiktok", url))


def _set_tiktok_runtime(output_dir=None, debug_port=None, profile_dir=""):
    global DATA_DIR, DEBUG_PORT, PROFILE_DIR
    if output_dir:
        DATA_DIR = str(runner_data_dir(output_dir))
    if debug_port is not None:
        DEBUG_PORT = int(debug_port)
    if profile_dir:
        PROFILE_DIR = profile_dir


def normalize_tiktok_profile_candidates(raw_items, profile_url, limit=5):
    profile_handle = profile_handle_from_url(profile_url)
    candidates = []
    seen = set()
    for raw_item in raw_items or []:
        item = raw_item if isinstance(raw_item, dict) else {"url": raw_item}
        url = str(item.get("url") or "").strip()
        if not candidate_belongs_to_profile(url, profile_handle):
            continue

        candidate = _normalize_candidate("tiktok", {**item, "url": url, "kind": "video"})
        identity = candidate.get("post_id") or candidate.get("url")
        if not identity or identity in seen or candidate.get("url") in seen:
            continue
        seen.add(identity)
        seen.add(candidate.get("url"))
        candidates.append(candidate)
        if len(candidates) >= int(limit or 5):
            break
    return candidates


def open_tiktok_session(start_url, debug_port):
    runtime_profile = None
    browser_process = None
    cdp = None
    try:
        runtime_profile, browser_process = open_chrome(start_url, int(debug_port or DEBUG_PORT))
        websocket_url = wait_for_tiktok_tab(start_url, int(debug_port or DEBUG_PORT))
        cdp = CDPClient(websocket_url)
        wait_for_dom(cdp)
        return runtime_profile, browser_process, cdp
    except Exception:
        if cdp is not None:
            cdp.close()
        terminate_browser_process(browser_process)
        cleanup_runtime_profile(runtime_profile)
        raise


def close_tiktok_session(runtime_profile, browser_process, cdp):
    if cdp is not None:
        cdp.close()
    terminate_browser_process(browser_process)
    cleanup_runtime_profile(runtime_profile)


def scan_tiktok_profile_grid(cdp, profile_url, limit=5):
    profile_handle = profile_handle_from_url(profile_url)
    script = r"""
async payload => {
  const limit = payload.limit || 5;
  const profileHandle = (payload.profileHandle || '').toLowerCase();
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const clean = value => (value || '').replace(/\u00a0/g, ' ').trim();
  const listSelectors = [
    '[data-e2e="user-post-item-list"]',
    'div[data-e2e="user-post-item-list"]',
    'main [class*="DivVideoFeed"]',
    '[role="main"] [class*="DivVideoFeed"]'
  ];
  const itemSelectors = [
    '[data-e2e="user-post-item"]',
    'div[data-e2e="user-post-item"]',
    '[data-e2e="user-post-item-list"] > div',
    'div[class*="DivItemContainer"]'
  ];
  const profilePathPrefix = profileHandle ? `/${profileHandle}/video/` : '';

  const parseAnchor = anchor => {
    try {
      const url = new URL(anchor.href, location.href);
      if (url.hostname && !url.hostname.endsWith('tiktok.com')) return null;
      const match = url.pathname.match(/^\/@[^/]+\/video\/([^/?#]+)/i);
      if (!match) return null;
      if (profilePathPrefix && url.pathname.toLowerCase().indexOf(profilePathPrefix) !== 0) {
        return null;
      }
      url.search = '';
      url.hash = '';
      return {
        url: url.href,
        post_id: match[1],
        kind: 'video',
        title: clean(anchor.innerText || anchor.getAttribute('title') || anchor.getAttribute('aria-label') || '')
      };
    } catch (_) {
      return null;
    }
  };

  const collect = () => {
    const seen = new Set();
    const rows = [];
    const pushAnchor = anchor => {
      const row = parseAnchor(anchor);
      if (!row || seen.has(row.url) || seen.has(row.post_id)) return;
      seen.add(row.url);
      seen.add(row.post_id);
      rows.push(row);
    };

    const lists = listSelectors
      .map(selector => document.querySelector(selector))
      .filter(Boolean);
    const list = lists[0] || document.querySelector('main') || document.querySelector('[role="main"]') || document.body;

    const items = itemSelectors.flatMap(selector => Array.from(list.querySelectorAll(selector)));
    for (const item of items) {
      const anchor = item.matches?.('a[href*="/video/"]')
        ? item
        : item.querySelector?.('a[href*="/video/"]');
      if (anchor) pushAnchor(anchor);
      if (rows.length >= limit) return rows.slice(0, limit);
    }

    for (const anchor of Array.from(list.querySelectorAll('a[href*="/video/"]'))) {
      pushAnchor(anchor);
      if (rows.length >= limit) break;
    }
    if (rows.length < limit && list !== document.body) {
      for (const anchor of Array.from(document.querySelectorAll('a[href*="/video/"]'))) {
        pushAnchor(anchor);
        if (rows.length >= limit) break;
      }
    }
    return rows.slice(0, limit);
  };

  window.scrollTo(0, 0);
  await delay(3000);
  let rows = collect();
  for (let pass = 0; pass < 6 && rows.length < limit; pass++) {
    window.scrollBy(0, 700);
    await delay(1000);
    rows = collect();
  }
  return rows.slice(0, limit);
}
"""
    payload = {"limit": int(limit or 5), "profileHandle": profile_handle}
    value = evaluate(cdp, f"({script})({json.dumps(payload)})", await_promise=True, timeout=70)
    if not isinstance(value, list):
        return []
    return normalize_tiktok_profile_candidates(value, profile_url, limit=limit)


def fetch_tiktok_metadata(profile_url=None, limit=5, debug=False, debug_port=None, profile_dir=""):
    profile_url = normalize_url(profile_url or TIKTOK_URL)
    if _is_tiktok_video_url(profile_url):
        return [
            _normalize_candidate(
                "tiktok",
                {"url": profile_url, "kind": "video", "profile_url": profile_url},
            )
        ]

    _set_tiktok_runtime(debug_port=debug_port, profile_dir=profile_dir)
    runtime_profile = None
    browser_process = None
    cdp = None
    try:
        runtime_profile, browser_process, cdp = open_tiktok_session(profile_url, debug_port or DEBUG_PORT)
        return scan_tiktok_profile_grid(cdp, profile_url, limit=limit)
    finally:
        close_tiktok_session(runtime_profile, browser_process, cdp)


def _tiktok_output_dir(output_base, profile_url, post_id, status="crawled"):
    output_dir = _post_output_dir(output_base, "tiktok", profile_url, post_id)
    _write_crawl_marker(output_dir, "tiktok", profile_url, post_id, status=status)
    return str(output_dir)


def _crawl_tiktok_video_in_session(cdp, profile_url, candidate, output_base, args=None, skip_history=True):
    candidate = _normalize_candidate("tiktok", candidate)
    video_url = candidate["url"]
    post_id = candidate["post_id"]
    already_seen = skip_history and history_has_post("tiktok", post_id)
    output_path = _tiktok_output_dir(
        output_base,
        profile_url,
        post_id,
        status="skipped_history" if already_seen else "crawled",
    )
    if already_seen:
        print("\n===== OUTPUT FOLDER =====\n")
        print(output_path)
        print("\n===== SKIP HISTORY =====\n")
        print(f"tiktok:{post_id} da co trong Sent_History/Crawled_Links; bo qua crawl chi tiet.")
        return {"candidate": candidate, "output_dir": output_path, "exit_code": 0, "skipped": True}

    video_page = extract_video_details_with_chrome(
        cdp,
        video_url,
        include_debug=bool(_arg(args, "debug", False)),
    )
    video_info = {
        "id": post_id,
        "url": video_url,
        "webpage_url": video_url,
        "title": video_page.get("title") or candidate.get("title", ""),
        "author": video_page.get("author", ""),
        "description": video_page.get("description", ""),
    }
    metadata = build_metadata(profile_url, video_info, video_url)
    metadata["files"] = list_output_files(output_path)
    content_path = write_content_file(output_path, metadata.get("description", ""))
    metadata_path = write_metadata_file(output_path, metadata)

    print("\n===== TIKTOK TARGET =====\n")
    print(metadata.get("title") or "(khong co title)")
    print(video_url)
    print("\n===== OUTPUT FOLDER =====\n")
    print(output_path)

    if _arg(args, "dry_run", False):
        print("\nDry-run: da luu content/metadata, chua mo savetik.")
        print(content_path)
        print(metadata_path)
        return {"candidate": candidate, "output_dir": output_path, "exit_code": 0}

    if metadata["files"]:
        print("\n===== FILES DA CO SAN, BO QUA TAI LAI =====\n")
        for path in metadata["files"]:
            print(path)
        return {"candidate": candidate, "output_dir": output_path, "exit_code": 0}

    set_download_behavior(cdp, output_path)
    savetik_result = run_savetik_flow(
        cdp,
        _arg(args, "savetik_url", SAVETIK_URL) or SAVETIK_URL,
        video_url,
        click_download=bool(_arg(args, "click_download", False)),
        wait_seconds=int(_arg(args, "wait_savetik", 25) or 25),
        include_debug=bool(_arg(args, "debug", False)),
    )
    selected_media = choose_savetik_media_option(savetik_result.get("mediaOptions", []))
    errors = []
    events = []
    if selected_media:
        for attempt in range(2):
            try:
                download_savetik_media(
                    selected_media,
                    output_path,
                    metadata.get("title", "") or "tiktok_video",
                    post_id,
                    savetik_result.get("savetikUrl")
                    or _arg(args, "savetik_url", SAVETIK_URL)
                    or SAVETIK_URL,
                    debug_events=events,
                )
                errors = []
                break
            except Exception as error:
                errors = [f"attempt {attempt + 1}: {error}"]
                if attempt == 0:
                    time.sleep(3)
    else:
        errors.append("Khong tim thay media option do savetik tao ra.")

    cleanup_partial_downloads(output_path)
    metadata["savetik_url"] = savetik_result.get("savetikUrl", "")
    metadata["savetik_input_found"] = bool(savetik_result.get("inputFound"))
    metadata["savetik_submit_clicked"] = bool(savetik_result.get("clickedSubmit"))
    metadata["savetik_download_clicked"] = bool(savetik_result.get("clickedDownload"))
    metadata["savetik_selected_media"] = selected_media.get("label", "") if selected_media else ""
    metadata["download_candidates"] = savetik_result.get("downloadCandidates", [])
    metadata["files"] = list_output_files(output_path)
    write_content_file(output_path, metadata.get("description", ""))
    write_metadata_file(output_path, metadata)
    if errors or _arg(args, "debug", False) or not metadata["files"]:
        write_debug_file(
            output_path,
            "tiktok_download_issue" if errors or not metadata["files"] else "tiktok_debug_requested",
            {
                "candidate": candidate,
                "videoPage": video_page,
                "savetikResult": savetik_result,
                "selectedMedia": selected_media,
                "savetikMediaResponses": events,
                "errors": errors,
            },
        )
    print("\n===== FILES DA LUU =====\n")
    if metadata["files"]:
        for path in metadata["files"]:
            print(path)
    else:
        print("(chua thay file download trong output folder)")
    return {"candidate": candidate, "output_dir": output_path, "exit_code": 0 if metadata["files"] or not errors else 1}


def crawl_tiktok_video_url(profile_url, candidate, output_dir=None, args=None):
    output_base = str(runner_data_dir(output_dir or _arg(args, "output_dir", DATA_DIR) or DATA_DIR))
    _set_tiktok_runtime(
        output_dir=output_base,
        debug_port=_arg(args, "debug_port", None),
        profile_dir=_arg(args, "profile_dir", ""),
    )
    candidate = _normalize_candidate("tiktok", candidate)
    runtime_profile = None
    browser_process = None
    cdp = None
    try:
        runtime_profile, browser_process, cdp = open_tiktok_session(
            candidate["url"],
            int(_arg(args, "debug_port", DEBUG_PORT) or DEBUG_PORT),
        )
        return _crawl_tiktok_video_in_session(
            cdp,
            profile_url,
            candidate,
            output_base,
            args=args,
            skip_history=True,
        )
    finally:
        close_tiktok_session(runtime_profile, browser_process, cdp)


def crawl_tiktok_targets(profile_url=None, history_ids=None, limit=5, args=None, no_telegram=True):
    profile_url = normalize_url(profile_url or TIKTOK_URL)
    output_base = str(runner_data_dir(_arg(args, "output_dir", DATA_DIR) or DATA_DIR))
    debug_port = int(_arg(args, "debug_port", DEBUG_PORT) or DEBUG_PORT)
    _set_tiktok_runtime(
        output_dir=output_base,
        debug_port=debug_port,
        profile_dir=_arg(args, "profile_dir", ""),
    )

    runtime_profile = None
    browser_process = None
    cdp = None
    results = []
    try:
        candidates = []
        if _is_tiktok_video_url(profile_url):
            candidates = [
                _normalize_candidate(
                    "tiktok",
                    {"url": profile_url, "kind": "video", "profile_url": profile_url},
                )
            ]
        else:
            runtime_profile, browser_process, cdp = open_tiktok_session(profile_url, debug_port)
            candidates = scan_tiktok_profile_grid(cdp, profile_url, limit=limit)

        fresh, skipped = _filter_new_candidates("tiktok", candidates, history_ids, limit=limit)
        _print_ingestion_plan("tiktok", candidates, fresh, skipped)
        if not fresh:
            return results

        if cdp is None:
            runtime_profile, browser_process, cdp = open_tiktok_session(fresh[0]["url"], debug_port)

        for candidate in fresh:
            try:
                results.append(
                    _crawl_tiktok_video_in_session(
                        cdp,
                        profile_url,
                        candidate,
                        output_base,
                        args=args,
                        skip_history=False,
                    )
                )
            except Exception as error:
                print(f"Khong crawl duoc TikTok target {candidate.get('url')}: {error}")
                results.append({"candidate": candidate, "output_dir": "", "exit_code": 1})
        return results
    finally:
        close_tiktok_session(runtime_profile, browser_process, cdp)
