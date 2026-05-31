#!/usr/bin/env python3

from __future__ import annotations

import json
import os
import sys
import urllib.parse
from pathlib import Path

from feedcrawler.ingestion import (
    extract_social_post_id,
    filter_new_candidates,
    history_ids_from_env,
    normalize_candidate,
    print_ingestion_plan,
)
from feedcrawler.paths import failed_output_dir, post_hash_id, post_output_dir, social_profile_dir, write_crawl_marker
from feedcrawler.platforms import instagram_posts as post_core
from feedcrawler.platforms import instagram_stories as story_core
from feedcrawler.urls import is_instagram_story_url

SCRIPT_DIR = Path(__file__).resolve().parent
PROFILE_DIR = os.environ.get("CHROME_PROFILE_DIR", "/Volumes/WD_BLACK/System/Chrome_Profiles/Profile_01")
DATA_DIR = os.path.abspath(os.environ.get("DATA_DIR", str(SCRIPT_DIR / "data")))
CHROME_BIN = os.environ.get("CHROME_BIN", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
CHROME_RUNTIME_TEMP_DIR = os.environ.get("CHROME_RUNTIME_TEMP_DIR", "/Volumes/WD_BLACK/System/Temp")


def env_int(name, default):
    raw_value = os.environ.get(name, "").strip()
    if not raw_value:
        return default
    try:
        return int(raw_value)
    except ValueError:
        return default


def platform_debug_port(platform, default):
    return env_int(f"{platform.upper()}_CHROME_DEBUG_PORT", default)


def _arg(args, name, default=None):
    return getattr(args, name, default) if args is not None else default


def history_has_post(platform, post_id):
    if not post_id:
        return False
    history = history_ids_from_env()
    return f"{platform}:{post_id}" in history or str(post_id) in history


def username_from_url(url):
    try:
        parsed = urllib.parse.urlparse(url)
    except ValueError:
        return ""
    parts = [part for part in parsed.path.split("/") if part]
    if parts and parts[0].lower() == "stories" and len(parts) > 1:
        return parts[1]
    return parts[0] if parts else ""


def is_instagram_post_url(url):
    return bool(extract_social_post_id("instagram", url)) and not is_instagram_story_url(url)


def is_instagram_reels_url(url):
    try:
        parts = [part for part in urllib.parse.urlparse(url).path.split("/") if part]
    except ValueError:
        return False
    return len(parts) >= 2 and parts[1].lower() == "reels"


def instagram_reels_url(profile_url):
    username = username_from_url(profile_url)
    if not username:
        return ""
    parsed = urllib.parse.urlparse(profile_url)
    host = parsed.netloc or "www.instagram.com"
    scheme = parsed.scheme or "https"
    return urllib.parse.urlunparse((scheme, host, f"/{username}/reels/", "", "", ""))


def _dedupe_candidates(candidates):
    seen = set()
    unique = []
    for item in candidates:
        candidate = normalize_candidate("instagram", item)
        key = candidate.get("post_id") or candidate.get("url")
        if not key or key in seen:
            continue
        seen.add(key)
        seen.add(candidate.get("url"))
        unique.append(candidate)
    return unique


def _configure_post_core(target_url, debug_port=None, profile_dir=""):
    post_core.PROFILE_DIR = profile_dir or PROFILE_DIR
    post_core.DATA_DIR = DATA_DIR
    post_core.DEBUG_PORT = int(debug_port or platform_debug_port("instagram", 9223))
    post_core.CHROME_BIN = CHROME_BIN
    post_core.CHROME_RUNTIME_TEMP_DIR = CHROME_RUNTIME_TEMP_DIR
    post_core.INSTAGRAM_URL = target_url


def _configure_story_core(target_url, debug_port=None, profile_dir=""):
    story_core.PROFILE_DIR = profile_dir or PROFILE_DIR
    story_core.DATA_DIR = DATA_DIR
    story_core.CHROME_BIN = CHROME_BIN
    story_core.CHROME_RUNTIME_TEMP_DIR = CHROME_RUNTIME_TEMP_DIR
    story_core.configure_target(
        url=target_url,
        debug_port=int(debug_port or platform_debug_port("instagram_stories", 9224)),
        profile_dir=profile_dir or PROFILE_DIR,
    )


def _scan_ig_page(target_url, limit=5, debug=False, debug_port=None, profile_dir="", mode="profile", allow_profile_redirect=False):
    _configure_post_core(target_url, debug_port=debug_port, profile_dir=profile_dir)
    runtime_profile = None
    browser_process = None
    cdp = None
    try:
        runtime_profile, browser_process = post_core.open_chrome()
        websocket_url = post_core.wait_for_instagram_tab(
            target_url=target_url,
            allow_profile_redirect=allow_profile_redirect,
        )
        cdp = post_core.CDPClient(websocket_url)
        post_core.wait_for_dom(cdp)
        username = username_from_url(target_url)
        script = r"""
async payload => {
  const limit = payload.limit || 5;
  const username = (payload.username || '').toLowerCase();
  const mode = payload.mode || 'profile';
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const cleanUrl = href => {
    try {
      const url = new URL(href, location.href);
      url.search = '';
      url.hash = '';
      return url.href;
    } catch (_) {
      return '';
    }
  };
  const collectPosts = () => {
    const seen = new Set();
    const rows = [];
    const selector = mode === 'reels'
      ? 'main a[href*="/reel/"]'
      : 'main a[href*="/p/"], main a[href*="/reel/"], main a[href*="/tv/"]';
    for (const anchor of Array.from(document.querySelectorAll(selector))) {
      const url = cleanUrl(anchor.href);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const kind = url.includes('/reel/') ? 'reel' : 'post';
      if (mode === 'reels' && kind !== 'reel') continue;
      rows.push({url, kind});
      if (rows.length >= limit) break;
    }
    return rows;
  };
  const currentPath = location.pathname.toLowerCase().replace(/\/+$/, '');
  const expectedReelsPath = username ? `/${username}/reels` : '';
  const onReelsPath = Boolean(
    expectedReelsPath &&
    (currentPath === expectedReelsPath || currentPath.startsWith(`${expectedReelsPath}/`))
  );
  const hasStory = mode !== 'reels' && Boolean(
    username && Array.from(document.querySelectorAll('a[href]')).some(anchor => {
      try {
        const url = new URL(anchor.href, location.href);
        return url.pathname.toLowerCase().startsWith(`/stories/${username}/`);
      } catch (_) {
        return false;
      }
    })
  );
  window.scrollTo(0, 0);
  await delay(2500);
  let posts = collectPosts();
  for (let pass = 0; pass < 8 && posts.length < limit; pass++) {
    window.scrollBy(0, 800);
    await delay(1100);
    posts = collectPosts();
  }
  const rows = [];
  if (hasStory && username) rows.push({url: `https://www.instagram.com/stories/${username}/`, kind: 'story'});
  return {
    url: location.href,
    path: location.pathname,
    onReelsPath,
    rows: (mode === 'reels' ? posts : rows.concat(posts)).slice(0, limit)
  };
}
"""
        value = post_core.evaluate(
            cdp,
            f"({script})({json.dumps({'limit': int(limit), 'username': username, 'mode': mode})})",
            await_promise=True,
        )
        if not isinstance(value, dict):
            return []
        if mode == "reels" and not value.get("onReelsPath"):
            return []
        rows = value.get("rows")
        return [normalize_candidate("instagram", item) for item in rows] if isinstance(rows, list) else []
    finally:
        if cdp is not None:
            cdp.close()
        post_core.terminate_browser_process(browser_process)
        post_core.cleanup_runtime_profile(runtime_profile)


def fetch_ig_metadata(profile_url, limit=5, debug=False, debug_port=None, profile_dir=""):
    if is_instagram_story_url(profile_url):
        return [normalize_candidate("instagram", {"url": profile_url, "kind": "story"})]
    if is_instagram_post_url(profile_url):
        kind = "reel" if "/reel/" in urllib.parse.urlparse(profile_url).path else "post"
        return [normalize_candidate("instagram", {"url": profile_url, "kind": kind})]
    if is_instagram_reels_url(profile_url):
        return _scan_ig_page(
            profile_url,
            limit=limit,
            debug=debug,
            debug_port=debug_port,
            profile_dir=profile_dir,
            mode="reels",
            allow_profile_redirect=True,
        )

    profile_candidates = _scan_ig_page(
        profile_url,
        limit=limit,
        debug=debug,
        debug_port=debug_port,
        profile_dir=profile_dir,
        mode="profile",
    )

    reel_candidates = []
    reels_url = instagram_reels_url(profile_url)
    if reels_url:
        try:
            reel_candidates = _scan_ig_page(
                reels_url,
                limit=limit,
                debug=debug,
                debug_port=debug_port,
                profile_dir=profile_dir,
                mode="reels",
                allow_profile_redirect=True,
            )
        except TimeoutError as error:
            print(f"Khong kiem tra duoc tab Reels Instagram: {error}")

    stories = [item for item in profile_candidates if item.get("kind") == "story"]
    reels = [item for item in profile_candidates if item.get("kind") == "reel"]
    posts = [item for item in profile_candidates if item.get("kind") not in {"story", "reel"}]
    return _dedupe_candidates(stories + reels + reel_candidates + posts)


def _post_output_dir(profile_url, post):
    post_id = extract_social_post_id("instagram", post.get("postUrl", ""))
    if not post_id:
        post_id = post_hash_id(post.get("text", ""))
    output_dir = post_output_dir(DATA_DIR, "instagram", profile_url, post_id)
    status = "skipped_history" if history_has_post("instagram", post_id) else "crawled"
    write_crawl_marker(output_dir, "instagram", profile_url, post_id, status=status)
    return str(output_dir), post_id


def _run_core_main(core, argv):
    old_argv = sys.argv[:]
    try:
        sys.argv = argv
        return int(core.main() or 0)
    finally:
        sys.argv = old_argv


def _crawl_instagram_post(profile_url, candidate, args=None):
    debug_port = _arg(args, "debug_port", None) or platform_debug_port("instagram", 9223)
    _configure_post_core(candidate["url"], debug_port=debug_port, profile_dir=_arg(args, "profile_dir", ""))
    original_find_first = post_core.find_first_post_url
    original_get_post_output_dir = post_core.get_post_output_dir
    original_make_error_output_dir = post_core.make_error_output_dir
    try:
        post_core.find_first_post_url = lambda _cdp: candidate["url"]
        post_core.get_post_output_dir = lambda post: _post_output_dir(profile_url, post)
        post_core.make_error_output_dir = lambda label: str(failed_output_dir(DATA_DIR, "instagram", profile_url, label))
        argv = ["instagram_posts.py"]
        if _arg(args, "debug", False):
            argv.append("--debug")
        code = _run_core_main(post_core, argv)
        return {"candidate": candidate, "exit_code": code}
    finally:
        post_core.find_first_post_url = original_find_first
        post_core.get_post_output_dir = original_get_post_output_dir
        post_core.make_error_output_dir = original_make_error_output_dir


def _story_output_dir(profile_url, story):
    story_id = str(story.get("storyId") or "").strip()
    if not story_id:
        story_id = post_hash_id(json.dumps(story, sort_keys=True), prefix="story_hash")
    output_dir = post_output_dir(DATA_DIR, "instagram", profile_url, story_id)
    status = "skipped_history" if history_has_post("instagram", story_id) else "crawled"
    write_crawl_marker(output_dir, "instagram", profile_url, story_id, status=status)
    return str(output_dir)


def _crawl_instagram_story(profile_url, candidate, args=None):
    debug_port = _arg(args, "debug_port", None) or platform_debug_port("instagram_stories", 9224)
    _configure_story_core(profile_url, debug_port=debug_port, profile_dir=_arg(args, "profile_dir", ""))
    original_create_run_dir = story_core.create_run_dir
    original_get_story_output_dir = story_core.get_story_output_dir
    try:
        story_core.create_run_dir = lambda: str(social_profile_dir(DATA_DIR, "instagram", profile_url))
        story_core.get_story_output_dir = lambda _run_dir, story: _story_output_dir(profile_url, story)
        argv = ["instagram_stories.py", "--url", profile_url]
        if _arg(args, "debug", False):
            argv.append("--debug")
        code = _run_core_main(story_core, argv)
        return {"candidate": candidate, "exit_code": code}
    finally:
        story_core.create_run_dir = original_create_run_dir
        story_core.get_story_output_dir = original_get_story_output_dir


def crawl_ig_targets(profile_url, history_ids=None, limit=5, args=None, no_telegram=True):
    mode = _arg(args, "instagram_mode", os.environ.get("INSTAGRAM_MODE", "auto")) or "auto"
    candidates = fetch_ig_metadata(
        profile_url,
        limit=limit,
        debug=bool(_arg(args, "debug", False)),
        debug_port=_arg(args, "debug_port", None),
        profile_dir=_arg(args, "profile_dir", ""),
    )
    if mode == "story":
        candidates = [item for item in candidates if item.get("kind") == "story"] or [normalize_candidate("instagram", {"url": profile_url, "kind": "story"})]
    elif mode == "reel":
        candidates = [item for item in candidates if item.get("kind") == "reel"]
    elif mode == "post":
        candidates = [item for item in candidates if item.get("kind") != "story"]

    fresh, skipped = filter_new_candidates("instagram", candidates, history_ids, limit=limit)
    _print_candidates = fresh
    if mode == "auto":
        stories = [item for item in fresh if item.get("kind") == "story"]
        posts = [item for item in fresh if item.get("kind") != "story"]
        _print_candidates = stories + posts
    print_ingestion_plan("instagram", candidates, _print_candidates, skipped)

    results = []
    for candidate in _print_candidates:
        if candidate.get("kind") == "story" or is_instagram_story_url(candidate.get("url", "")):
            results.append(_crawl_instagram_story(profile_url, candidate, args=args))
        else:
            results.append(_crawl_instagram_post(profile_url, candidate, args=args))
    return results
