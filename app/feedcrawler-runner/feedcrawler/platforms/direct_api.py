"""Runner-local TikTok/Douyin web API and CDN provider.

Chrome owns session initialization; signed requests and media transfers stay in
the runner. Cookies and expiring media URLs never enter output metadata.
"""

from __future__ import annotations

import asyncio
import contextlib
import io
import json
import os
import re
import shutil
import sys
import time
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import parse_qs, urljoin, urlsplit
from urllib.request import urlopen

import httpx

from feedcrawler._vendor.dtk.core.types import BrowserFamily, Platform
from feedcrawler._vendor.dtk.media.domains import allowed_mirrors, is_media_url
from feedcrawler._vendor.dtk.media.plan import IMAGE_MAX_BYTES, Plan, PlannedItem
from feedcrawler._vendor.dtk.media.plan import build as build_plan
from feedcrawler._vendor.dtk.platforms.douyin import endpoints as dy_endpoints
from feedcrawler._vendor.dtk.platforms.douyin import params as dy_params
from feedcrawler._vendor.dtk.platforms.douyin import parser as dy_parser
from feedcrawler._vendor.dtk.platforms.tiktok import endpoints as tt_endpoints
from feedcrawler._vendor.dtk.platforms.tiktok import params as tt_params
from feedcrawler._vendor.dtk.platforms.tiktok import parser as tt_parser
from feedcrawler._vendor.dtk.signing.base import RequestSpec as SigningRequest
from feedcrawler._vendor.dtk.signing.base import SigningSession, StaticFingerprint
from feedcrawler._vendor.dtk.signing.native.signer import NativeSigner
from feedcrawler._vendor.dtk.transport.base import Fingerprint, RequestSpec
from feedcrawler._vendor.dtk.transport.wreq_transport import WreqTransport
from feedcrawler.cdp import CDPClient
from feedcrawler.channel_baseline import (
    baseline_filter_enabled,
    baseline_max_videos,
    baseline_window_days,
    is_past_window_cutoff,
    low_freq_fallback_max,
    save_channel_baseline,
    select_channel_quality_candidates,
)
from feedcrawler.chrome import (
    DEFAULT_CHROME_BIN,
    DEFAULT_RUNTIME_TEMP_DIR,
    cleanup_runtime_profile,
    close_cdp_tab,
    find_running_chrome_devtools,
    open_cdp_tab,
    open_chrome,
    terminate_browser_process,
)
from feedcrawler.config import (
    runner_chrome_profile_dir,
    runner_data_dir,
    use_runtime_chrome_profile,
)
from feedcrawler.ingestion import history_ids_from_env, print_ingestion_plan
from feedcrawler.media_quality import (
    build_low_quality_warning,
    needs_quality_warning,
    notify_low_video_quality,
    probe_video_quality,
    rank_direct_api_video_streams,
)
from feedcrawler.paths import post_output_dir, write_crawl_marker
from feedcrawler.platform_guard import (
    chunk_pause_seconds,
    chunk_pause_size,
    detect_waf_challenge_html,
    is_risk_error,
    is_waf_error,
    post_min_age_hours,
    request_delay_seconds,
    risk_failure_threshold,
    risk_pause_seconds,
    target_delay_seconds,
)
from feedcrawler.platforms import subtitles
from feedcrawler.urls import classify_social_url

ORIGINS = {"tiktok": "https://www.tiktok.com/", "douyin": "https://www.douyin.com/"}
SHORT_HOSTS = frozenset({"vt.tiktok.com", "vm.tiktok.com", "v.douyin.com"})
_SHORT_URL_KEEP_QUERY_KEYS = frozenset({"modal_id", "aweme_id", "v", "p"})
_SHORT_URL_USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36"
)
MAX_MEDIA_BYTES = 512 * 1024 * 1024
SLOW_MIRROR_GRACE_SECONDS = 6.0
SLOW_MIRROR_MIN_BYTES_PER_SEC = 512 * 1024
SLOW_MIRROR_MIN_REMAINING_SECONDS = 15.0
SLOW_MIRROR_MAX_EST_REMAINING_SECONDS = 60.0


class CrawlError(RuntimeError):
    """Safe error code, suitable for local diagnostics without token leakage."""


class _SlowMirrorError(CrawlError):
    def __init__(self, host: str):
        self.host = host
        super().__init__("slow_mirror")


def safe_error(error: BaseException) -> str:
    if isinstance(error, CrawlError):
        return str(error)
    if isinstance(error, TimeoutError):
        return "video_timeout"
    return str(getattr(error, "code", None) or type(error).__name__)


def evaluate(cdp, expression):
    result = cdp.call("Runtime.evaluate", {"expression": expression, "returnByValue": True})
    if result.get("exceptionDetails"):
        raise CrawlError("browser_evaluation_failed")
    return result.get("result", {}).get("value")


def post_id_from_url(url: str) -> str:
    parsed = urlsplit(url)
    match = re.search(r"/(?:video|photo|note)/(\d+)", parsed.path)
    if match:
        return match.group(1)
    query = parse_qs(parsed.query)
    for key in ("modal_id", "aweme_id"):
        value = query.get(key, [""])[0]
        if value.isdigit():
            return value
    return ""


@dataclass
class Identity:
    id: str
    fingerprint: Fingerprint
    cookies: dict[str, str] = field(default_factory=dict, repr=False)
    proxy_url: str | None = None


def _tab_already_on_target(
    tab_url: str,
    target_url: str,
    platform: str,
    *,
    single_platform_tab: bool = False,
) -> bool:
    """Return True when a freshly opened Chrome tab already targets ``target_url``."""
    tab_parsed = urlsplit(tab_url or "")
    target_parsed = urlsplit(target_url or "")
    tab_host = (tab_parsed.hostname or "").lower()
    target_host = (target_parsed.hostname or "").lower()
    if not tab_host or not target_host:
        return False
    tab_path = (tab_parsed.path or "").rstrip("/")
    target_path = (target_parsed.path or "").rstrip("/")
    if tab_host == target_host and tab_path == target_path:
        return True
    if (
        target_host in SHORT_HOSTS
        and single_platform_tab
        and classify_social_url(tab_url) == platform
        and tab_path not in {"", "/"}
    ):
        return True
    return False


def _strip_shortlink_tracking_query(url: str) -> str:
    parsed = urlsplit(url)
    if not parsed.query:
        return url
    kept_pairs = []
    for key, values in parse_qs(parsed.query, keep_blank_values=False).items():
        if key in _SHORT_URL_KEEP_QUERY_KEYS:
            for val in values:
                kept_pairs.append(f"{key}={val}")
    query = "&".join(kept_pairs)
    return parsed._replace(query=query, fragment="").geturl()


def _resolve_short_url(url: str, platform: str, *, timeout: float = 8.0) -> str:
    """Resolve TikTok/Douyin shortlinks via cookie-less HTTP redirects before opening Chrome.

    Avoids browser-side shortlink stalls (`about:blank` / `chrome-error://`) after high-volume
    session activity while preserving fallback to the original short URL on any network error.
    """
    raw = str(url or "").strip()
    host = (urlsplit(raw).hostname or "").lower()
    if not raw or host not in SHORT_HOSTS:
        return raw

    current = raw
    headers = {
        "User-Agent": _SHORT_URL_USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
    }
    try:
        with httpx.Client(timeout=timeout, follow_redirects=False, trust_env=False) as client:
            for _ in range(5):
                resp = client.get(current, headers=headers)
                if resp.status_code not in {301, 302, 303, 307, 308}:
                    break
                location = (resp.headers.get("location") or "").strip()
                if not location:
                    break
                next_url = urljoin(current, location)
                parsed_next = urlsplit(next_url)
                if parsed_next.scheme not in {"http", "https"}:
                    break
                current = next_url
                next_host = (parsed_next.hostname or "").lower()
                if classify_social_url(current) == platform and next_host not in SHORT_HOSTS:
                    return _strip_shortlink_tracking_query(current)
    except Exception:
        return raw

    final_host = (urlsplit(current).hostname or "").lower()
    if classify_social_url(current) == platform and final_host not in SHORT_HOSTS:
        return _strip_shortlink_tracking_query(current)
    return raw


def _fallback_navigation_urls(url: str, platform: str) -> list[str]:
    """Return ordered fallback URLs when Chrome lands on chrome-error:// (e.g. HTTP 403)."""
    candidates: list[str] = []
    raw = str(url or "").strip()
    if platform == "tiktok" and raw:
        parsed = urlsplit(raw)
        match = re.match(r"^/(@[^/]+)/(?:video|photo)/\d+", parsed.path or "")
        if match:
            candidates.append(f"https://www.tiktok.com/{match.group(1)}")
    origin = ORIGINS.get(platform)
    if origin and origin not in candidates:
        candidates.append(origin)
    if raw and raw not in candidates:
        candidates.append(raw)
    return candidates


class BrowserSession:
    def __init__(self, platform, url, args):
        self.platform, self.url, self.args = platform, url, args
        self.pre_resolved_url: str = ""
        self.cdp = self.process = self.runtime_profile = None
        self.debug_port: int | None = None
        self.attached_existing = False
        self.target_id = ""
        self.last_html_waf_detected = False

    def open(self):
        if (urlsplit(self.url or "").hostname or "").lower() in SHORT_HOSTS:
            resolved = _resolve_short_url(self.url, self.platform)
            if resolved != self.url:
                self.pre_resolved_url = resolved
                self.url = resolved
        port = int(
            getattr(self.args, "debug_port", None) or (9227 if self.platform == "tiktok" else 9228)
        )
        profile = runner_chrome_profile_dir(getattr(self.args, "profile_dir", None))
        env_port_raw = os.environ.get("CHROME_DEBUG_PORT", "9222").strip()
        fallback_ports = [port]
        try:
            env_port = int(env_port_raw)
            if env_port > 0 and env_port not in fallback_ports:
                fallback_ports.insert(0, env_port)
        except ValueError:
            pass

        running = (
            None
            if use_runtime_chrome_profile()
            else find_running_chrome_devtools(profile, fallback_ports=fallback_ports)
        )
        if running is not None:
            existing_port, _ = running
            self.attached_existing = True
            self.debug_port = existing_port
            try:
                self.target_id, ws_url = open_cdp_tab(existing_port, self.url, timeout=30.0)
                self.cdp = CDPClient(ws_url, timeout=15)
            except Exception as error:
                raise CrawlError("browser_start_timeout") from error
            return self._wait_for_identity()

        self.debug_port = port
        self.attached_existing = False
        self.runtime_profile, self.process = open_chrome(
            self.url,
            port,
            profile,
            os.environ.get("CHROME_BIN", DEFAULT_CHROME_BIN),
            DEFAULT_RUNTIME_TEMP_DIR,
            runtime_profile_prefix=f"chrome_{self.platform}_api_",
        )
        deadline = time.monotonic() + 60
        matched_tab_url = ""
        single_platform_tab = False
        while time.monotonic() < deadline:
            try:
                with urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2) as response:
                    tabs = json.load(response)
                platform_tabs = [
                    t
                    for t in tabs
                    if t.get("type") == "page"
                    and classify_social_url(t.get("url", "")) == self.platform
                ]
                if platform_tabs:
                    single_platform_tab = len(platform_tabs) == 1
                    tab = next(
                        (
                            t
                            for t in reversed(platform_tabs)
                            if _tab_already_on_target(
                                t.get("url", ""),
                                self.url,
                                self.platform,
                                single_platform_tab=single_platform_tab,
                            )
                        ),
                        platform_tabs[-1],
                    )
                    matched_tab_url = str(tab.get("url") or "")
                    self.cdp = CDPClient(tab["webSocketDebuggerUrl"], timeout=15)
                    break
            except (OSError, ValueError):
                pass
            time.sleep(0.5)
        if self.cdp is None:
            raise CrawlError("browser_start_timeout")
        # A persistent profile can restore older tabs; navigate only when the
        # matched tab is not already loading or redirected from the requested URL.
        if not _tab_already_on_target(
            matched_tab_url,
            self.url,
            self.platform,
            single_platform_tab=single_platform_tab,
        ):
            self.cdp.call("Page.navigate", {"url": self.url})
        # The page must finish redirecting and issuing its visitor cookies, not just create DOM.
        return self._wait_for_identity()

    def _wait_for_identity(self, min_wait: float | None = None, max_wait: float | None = None):
        initial_host = (urlsplit(self.url or "").hostname or "").lower()
        initial_wait = (4.0 if self.platform == "tiktok" else 8.0) if min_wait is None else min_wait
        effective_max_wait = (
            (30.0 if initial_host in SHORT_HOSTS else 18.0) if max_wait is None else max_wait
        )
        start = time.monotonic()
        self.wait_until = start + initial_wait
        while time.monotonic() < self.wait_until:
            time.sleep(0.25)

        deadline = start + max(initial_wait, effective_max_wait)
        last_identity = None
        fallback_urls = _fallback_navigation_urls(self.url, self.platform)
        nav_retries = 0
        last_nav_retry = 0.0
        while True:
            try:
                identity = self.read_identity()
                last_identity = identity
            except CrawlError as exc:
                if exc.args == ("browser_evaluation_failed",) and time.monotonic() < deadline:
                    time.sleep(0.5)
                    continue
                if exc.args == ("platform_page_redirected_away",):
                    bad_url = str(getattr(self, "resolved_url", None) or "")
                    if time.monotonic() < deadline:
                        now_mono = time.monotonic()
                        is_chrome_error = bad_url.startswith(("chrome-error://", "chrome://"))
                        is_blank = not bad_url or bad_url == "about:blank"
                        min_gap = 2.0 if is_chrome_error else 5.0
                        if (
                            (is_chrome_error or is_blank)
                            and self.cdp is not None
                            and nav_retries < len(fallback_urls)
                            and (last_nav_retry == 0.0 or (now_mono - last_nav_retry) >= min_gap)
                        ):
                            next_target = (
                                fallback_urls[nav_retries]
                                if is_chrome_error
                                else (self.url or fallback_urls[nav_retries])
                            )
                            try:
                                self.cdp.call("Page.navigate", {"url": next_target})
                            except Exception:
                                pass
                            nav_retries += 1
                            last_nav_retry = now_mono
                        time.sleep(0.5)
                        continue
                    parsed_bad = urlsplit(bad_url)
                    sys.stderr.write(
                        f"Browser redirected away from {self.platform} "
                        f"(scheme={parsed_bad.scheme or 'none'}, "
                        f"host={parsed_bad.hostname or 'none'})\n"
                    )
                raise

            host = (urlsplit(getattr(self, "resolved_url", None) or "").hostname or "").lower()
            still_shortlink = host in SHORT_HOSTS
            fingerprint = getattr(identity, "fingerprint", None)
            cookies = getattr(identity, "cookies", None)
            if self.platform == "tiktok" and fingerprint is not None and isinstance(cookies, dict):
                ready = (
                    not still_shortlink
                    and bool(getattr(fingerprint, "device_id", None))
                    and bool(cookies.get("tt_chain_token"))
                )
            else:
                ready = not still_shortlink
            if ready or time.monotonic() >= deadline:
                return last_identity
            time.sleep(0.5)

    def read_identity(self):
        nav = evaluate(
            self.cdp,
            """(() => ({ua:navigator.userAgent,
            platform:navigator.platform, language:navigator.language,
            screen:screen.width+'x'+screen.height,
            timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,
            cpu:navigator.hardwareConcurrency, memory:navigator.deviceMemory,
            html:(document.documentElement && document.documentElement.outerHTML) || '',
            url:location.href}))()""",
        )
        major = re.search(r"Chrome/(\d+)", nav["ua"])
        if not major:
            raise CrawlError("unsupported_browser")
        self.resolved_url = nav["url"]
        if classify_social_url(self.resolved_url) != self.platform:
            raise CrawlError("platform_page_redirected_away")
        self.last_html_waf_detected = detect_waf_challenge_html(nav.get("html"))
        jar = self.cdp.call("Network.getCookies", {"urls": [ORIGINS[self.platform]]})
        fingerprint = Fingerprint(
            browser_family=BrowserFamily.CHROME,
            browser_major=int(major.group(1)),
            user_agent=nav["ua"],
            platform=nav["platform"],
            language=nav["language"],
            screen=nav["screen"],
            timezone=nav["timezone"],
            hardware_concurrency=nav["cpu"],
            device_memory=nav.get("memory"),
            device_id=tt_parser.read_device_id(nav["html"]) if self.platform == "tiktok" else None,
        )
        return Identity(self.platform, fingerprint, {c["name"]: c["value"] for c in jar["cookies"]})

    def close(self):
        try:
            if self.cdp:
                self.cdp.close()
        finally:
            if self.attached_existing:
                if self.debug_port is not None and self.target_id:
                    close_cdp_tab(self.debug_port, self.target_id)
            else:
                terminate_browser_process(self.process, debug_port=self.debug_port)
                cleanup_runtime_profile(self.runtime_profile, DEFAULT_RUNTIME_TEMP_DIR)

    def fetch_profile_api(self, spec):
        """Let the loaded platform SDK sign a refused profile-list request."""
        payload = json.dumps({"url": spec["url"], "params": spec.get("params", {})})
        script = """async input => {
            const url = new URL(input.url);
            if (url.origin !== location.origin) return null;
            for (const [key, value] of Object.entries(input.params)) {
                url.searchParams.set(key, value);
            }
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 25000);
            try {
                const response = await fetch(url.href, {
                    credentials:'include', signal:controller.signal
                });
                if (!response.ok) return null;
                return await response.json();
            } catch (_) { return null; }
            finally { clearTimeout(timer); }
        }"""
        previous = self.cdp.sock.gettimeout()
        try:
            self.cdp.sock.settimeout(35)
            response = self.cdp.call(
                "Runtime.evaluate",
                {
                    "expression": f"({script})({payload})",
                    "awaitPromise": True,
                    "returnByValue": True,
                },
            )
            return response.get("result", {}).get("value")
        finally:
            self.cdp.sock.settimeout(previous)


async def validate_media(path: Path, kind: str):
    if not shutil.which("ffprobe"):
        raise CrawlError("ffprobe_required")
    select_stream = "a:0" if kind == "audio" else "v:0"
    entries = (
        "stream=codec_type,codec_name,duration:format=duration"
        if kind == "audio"
        else "stream=width,height:format=duration"
    )
    proc = await asyncio.create_subprocess_exec(
        "ffprobe",
        "-v",
        "error",
        "-select_streams",
        select_stream,
        "-show_entries",
        entries,
        "-of",
        "json",
        str(path),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, _ = await asyncio.wait_for(proc.communicate(), 20)
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()
    try:
        info = json.loads(stdout)
        stream = info.get("streams", [{}])[0]
        if kind == "audio":
            raw_duration = stream.get("duration") or info.get("format", {}).get("duration") or 0
            valid = (
                proc.returncode == 0
                and stream.get("codec_type") == "audio"
                and float(raw_duration) > 0
            )
        else:
            valid = (
                proc.returncode == 0 and stream.get("width", 0) > 0 and stream.get("height", 0) > 0
            )
            if kind in {"video", "live_video"}:
                valid = valid and float(info.get("format", {}).get("duration", 0)) > 0
    except (ValueError, IndexError, TypeError):
        valid = False
    if not valid:
        raise CrawlError("invalid_media_file")


def media_headers(platform: str, url: str, identity: Identity) -> dict:
    headers = {
        "User-Agent": identity.fingerprint.user_agent,
        "Referer": ORIGINS[platform],
        "Accept-Encoding": "identity",
        "Cookie": "",
    }
    host = (urlsplit(url).hostname or "").lower()
    # Only this anonymous CDN-binding cookie may leave the API client.
    if platform == "tiktok" and (host == "tiktok.com" or host.endswith(".tiktok.com")):
        token = identity.cookies.get("tt_chain_token")
        if token:
            headers["Cookie"] = "tt_chain_token=" + token
    return headers


def _mirror_is_slow(size: int, expected_bytes: int | None, elapsed: float) -> bool:
    if elapsed < SLOW_MIRROR_GRACE_SECONDS:
        return False
    rate = size / max(elapsed, 0.001)
    remaining_sec: float | None = None
    if expected_bytes is not None and expected_bytes > size:
        remaining_sec = (expected_bytes - size) / max(rate, 1.0)
    if rate < SLOW_MIRROR_MIN_BYTES_PER_SEC and (
        remaining_sec is None or remaining_sec > SLOW_MIRROR_MIN_REMAINING_SECONDS
    ):
        return True
    if remaining_sec is not None and remaining_sec > SLOW_MIRROR_MAX_EST_REMAINING_SECONDS:
        return True
    return False


async def _transfer_from_mirror(
    http,
    platform: str,
    identity: Identity,
    item,
    mirror: str,
    partial: Path,
    dest: Path,
    *,
    slow_hosts: set[str] | None = None,
    allow_slow_abort: bool = False,
) -> Path:
    url = mirror
    for _ in range(8):
        if not is_media_url(url, Platform(platform)):
            raise CrawlError("untrusted_media_redirect")
        host = (urlsplit(url).hostname or "").lower()
        if slow_hosts and host in slow_hosts:
            raise _SlowMirrorError(host)
        # Never forward a session cookie over plaintext HTTP.
        if urlsplit(url).scheme == "http":
            url = "https:" + url[5:]
        async with http.stream(
            "GET", url, headers=media_headers(platform, url, identity)
        ) as response:
            if response.is_redirect:
                url = urljoin(url, response.headers["location"])
                continue
            if response.status_code != 200:
                raise CrawlError(f"cdn_http_{response.status_code}")
            mime = response.headers.get("content-type", "").lower()
            if not any(mime.startswith(accepted) for accepted in item.accept):
                raise CrawlError("unexpected_media_type")
            expected = response.headers.get("content-length")
            expected_bytes = int(expected) if expected else None
            if expected_bytes is not None and expected_bytes > item.max_bytes:
                raise CrawlError("media_too_large")
            size = 0
            started = time.monotonic()
            with partial.open("wb") as file:
                async for chunk in response.aiter_raw():
                    size += len(chunk)
                    if size > item.max_bytes:
                        raise CrawlError("media_too_large")
                    file.write(chunk)
                    if allow_slow_abort and _mirror_is_slow(
                        size, expected_bytes, time.monotonic() - started
                    ):
                        raise _SlowMirrorError(host)
            if not size or (expected_bytes is not None and size != expected_bytes):
                raise CrawlError("incomplete_media")
            await validate_media(partial, item.kind)
            partial.replace(dest)
            return dest
    raise CrawlError("media_redirect_limit")


async def transfer_file(http, platform: str, identity: Identity, item, dest: Path):
    partial = dest.with_name(dest.name + ".part")
    errors = []
    mirrors = list(item.mirrors)
    slow_hosts: set[str] = set()
    deferred_slow: list[str] = []

    for idx, mirror in enumerate(mirrors):
        initial_host = (urlsplit(mirror).hostname or "").lower()
        if initial_host and initial_host in slow_hosts:
            continue
        has_other_untried_host = any(
            (urlsplit(other).hostname or "").lower() not in (slow_hosts | {initial_host})
            for other in mirrors[idx + 1 :]
        )
        try:
            return await _transfer_from_mirror(
                http,
                platform,
                identity,
                item,
                mirror,
                partial,
                dest,
                slow_hosts=slow_hosts,
                allow_slow_abort=has_other_untried_host,
            )
        except _SlowMirrorError as slow:
            partial.unlink(missing_ok=True)
            if slow.host:
                slow_hosts.add(slow.host)
            if mirror not in deferred_slow and len(deferred_slow) < 2:
                deferred_slow.append(mirror)
            errors.append("slow_mirror")
        except (httpx.HTTPError, CrawlError, ValueError) as error:
            partial.unlink(missing_ok=True)
            errors.append(safe_error(error))
        # CancelledError deliberately propagates; no retry beyond a post's budget.

    for mirror in deferred_slow:
        try:
            return await _transfer_from_mirror(
                http,
                platform,
                identity,
                item,
                mirror,
                partial,
                dest,
                slow_hosts=None,
                allow_slow_abort=False,
            )
        except (httpx.HTTPError, CrawlError, ValueError) as error:
            partial.unlink(missing_ok=True)
            errors.append(safe_error(error))

    raise CrawlError("all_media_mirrors_failed:" + ",".join(dict.fromkeys(errors)))


class DirectClient:
    def __init__(self, platform, url, args):
        self.platform = platform
        self.browser = BrowserSession(platform, url, args)
        self.identity = None
        self.subtitle_tracks = []
        self.subtitle_extraction_error = None
        self.last_album_audio_result: dict | None = None
        self.last_video_quality: dict | None = None
        self.last_low_quality_warning: str | None = None
        self.transport = WreqTransport()
        self.signer = NativeSigner(Platform(platform))
        self.http = httpx.AsyncClient(timeout=30, follow_redirects=False, trust_env=False)
        self.params = tt_params if platform == "tiktok" else dy_params
        self.parser = tt_parser if platform == "tiktok" else dy_parser
        self.endpoints = tt_endpoints if platform == "tiktok" else dy_endpoints
        self._last_request_at: float | None = None

    async def open(self):
        self.identity = self.browser.open()
        fallback_waf_detected = False
        if self.platform == "tiktok" and not self.identity.fingerprint.device_id:
            response = await self.transport.request(
                self.identity, RequestSpec(url=ORIGINS[self.platform]), timeout=30
            )
            self.identity.cookies.update(response.set_cookies)
            fallback_waf_detected = detect_waf_challenge_html(response.text)
            self.identity.fingerprint = replace(
                self.identity.fingerprint, device_id=tt_parser.read_device_id(response.text)
            )
        if self.platform == "tiktok" and (
            not self.identity.fingerprint.device_id
            or not self.identity.cookies.get("tt_chain_token")
        ):
            host = (urlsplit(self.browser.resolved_url or "").hostname or "").lower()
            has_device_id = bool(self.identity.fingerprint.device_id)
            has_tt_chain_token = bool(self.identity.cookies.get("tt_chain_token"))
            waf_detected = bool(
                getattr(self.browser, "last_html_waf_detected", False) or fallback_waf_detected
            )
            if has_tt_chain_token and not has_device_id and waf_detected:
                sys.stderr.write(
                    f"TikTok WAF challenge detected (host={host}, "
                    f"has_device_id={has_device_id}, "
                    f"has_tt_chain_token={has_tt_chain_token})\n"
                )
                raise CrawlError("tiktok_waf_challenge_required")
            sys.stderr.write(
                f"TikTok session not ready (host={host}, "
                f"has_device_id={has_device_id}, "
                f"has_tt_chain_token={has_tt_chain_token})\n"
            )
            raise CrawlError("tiktok_session_not_ready_open_profile_in_chrome")

    async def close(self):
        try:
            await self.transport.close()
            await self.http.aclose()
        finally:
            self.browser.close()

    async def request(self, endpoint, *, browser_fallback=False, **params):
        def usable(payload):
            if not isinstance(payload, dict) or self.parser.detect_risk_control(payload):
                return False
            if endpoint == self.endpoints.AUTHOR_POSTS:
                key = "itemList" if self.platform == "tiktok" else "aweme_list"
                return isinstance(payload.get(key), list)
            return True

        if self._last_request_at is not None:
            gap = request_delay_seconds(self.platform)
            if gap > 0:
                elapsed = time.monotonic() - self._last_request_at
                if elapsed < gap:
                    await asyncio.sleep(gap - elapsed)

        params["profile"] = self.params.profile_for(self.identity.fingerprint)
        spec = self.endpoints.ENDPOINTS[endpoint].to_request(
            default_headers=self.endpoints.DEFAULT_HEADERS, **params
        )
        for attempt in range(2):
            signed = await self.signer.sign(
                SigningRequest.of(spec),
                StaticFingerprint.of(self.identity.fingerprint),
                SigningSession(cookies=self.identity.cookies),
            )
            self._last_request_at = time.monotonic()
            response = await self.transport.request(
                self.identity,
                RequestSpec(
                    url=signed.signed_url(spec["url"]),
                    method=spec.get("method", "GET"),
                    headers={**spec.get("headers", {}), **signed.headers},
                    body=spec.get("body"),
                    endpoint=endpoint,
                ),
                timeout=30,
            )
            self._last_request_at = time.monotonic()
            # Keep rotated visitor tokens for the next native request.
            self.identity.cookies.update(response.set_cookies)
            if response.ok and response.body:
                payload = response.json_or_none()
                if usable(payload):
                    return payload
            if attempt == 0:
                retry_delay = request_delay_seconds(self.platform) or 1.0
                await asyncio.sleep(retry_delay)
        if browser_fallback:
            payload = self.browser.fetch_profile_api(spec)
            self.identity = self.browser.read_identity()
            if usable(payload):
                return payload
            raise CrawlError(f"{self.platform}_profile_requires_login_or_verification")
        raise CrawlError(f"api_refused_or_invalid_http_{response.status}")

    async def fetch_author_posts_window(
        self,
        author_id: str,
        *,
        max_videos: int = 50,
        window_days: int | None = 30,
        max_pages: int = 4,
        author_uid: str | None = None,
    ) -> tuple[list, bool, bool]:
        """Fetch up to ``max_videos`` author posts via cursor pagination covering ``window_days``.

        Returns ``(own_posts, complete_visible_profile, rejected_foreign)``.
        Pinned old posts at the top of page 1 never trigger an early stop; early stop only
        triggers when the trailing posts of a page are all past ``window_days`` AND enough
        posts (>= ``low_freq_fallback_max``) have been collected for fallback baselines.
        """
        target_count = max(1, min(int(max_videos), 100))
        page_size = min(target_count, 35 if self.platform == "tiktok" else 20)
        id_key = "sec_uid" if self.platform == "tiktok" else "sec_user_id"
        eff_window_days = int(window_days) if window_days is not None and window_days > 0 else None
        min_before_early_stop = max(15, low_freq_fallback_max())

        collected: list = []
        seen_ids: set[str] = set()
        cursor: str | None = None
        total_raw_items = 0
        rejected_foreign = False
        complete_visible = False
        now_utc = datetime.now(UTC)

        for _page_idx in range(max(1, int(max_pages))):
            req_params: dict[str, object] = {id_key: author_id, "count": page_size}
            if cursor is not None:
                req_params["cursor"] = cursor
            payload = await self.request(
                self.endpoints.AUTHOR_POSTS,
                browser_fallback=True,
                **req_params,
            )
            page = self.parser.parse_author_posts(payload, fetched_at=datetime.now(UTC))
            total_raw_items += len(page.items)
            page_own: list = []
            for item in page.items:
                if item.author.sec_uid != author_id or (
                    author_uid and item.author.uid and item.author.uid != author_uid
                ):
                    rejected_foreign = True
                    continue
                cid = str(item.content_id)
                if cid in seen_ids:
                    continue
                seen_ids.add(cid)
                collected.append(item)
                page_own.append(item)
                if len(collected) >= target_count:
                    break

            has_more = bool(getattr(page, "has_more", False))
            next_cursor = getattr(page, "cursor", None)
            if not has_more:
                complete_visible = not rejected_foreign
                break
            if len(collected) >= target_count:
                break
            if not next_cursor or next_cursor == cursor or not page.items:
                break

            # Pinned-safe early stop: check trailing posts on this page only after we already
            # have enough posts to support the low-frequency channel fallback baseline.
            if eff_window_days is not None and len(collected) >= min_before_early_stop:
                tail = page_own[-3:] if len(page_own) >= 3 else page_own
                if tail and all(
                    is_past_window_cutoff(
                        getattr(c, "created_at", None), window_days=eff_window_days, now=now_utc
                    )
                    for c in tail
                ):
                    break

            cursor = str(next_cursor)

        if total_raw_items > 0 and not collected and rejected_foreign:
            raise CrawlError("author_posts_identity_mismatch")
        return collected[:target_count], complete_visible, rejected_foreign

    async def discover(self, url, limit, *, window_days: int | None = None):
        raw_pre = getattr(self.browser, "pre_resolved_url", "")
        pre_resolved = raw_pre if isinstance(raw_pre, str) else ""
        resolved = getattr(self.browser, "resolved_url", url) or url
        url_is_short = (urlsplit(url or "").hostname or "").lower() in SHORT_HOSTS
        effective_url = (pre_resolved or resolved) if url_is_short else (url or resolved)
        post_id = (
            post_id_from_url(url)
            or post_id_from_url(pre_resolved)
            or (post_id_from_url(resolved) if url_is_short else "")
        )
        if post_id:
            return [
                {
                    "url": effective_url if post_id_from_url(effective_url) else url,
                    "post_id": post_id,
                    "kind": "video",
                    "is_single_post": True,
                }
            ]
        if self.platform == "tiktok":
            match = re.search(r"/@([^/]+)", urlsplit(effective_url).path) or re.search(
                r"/@([^/]+)", urlsplit(resolved).path
            )
            if not match:
                raise CrawlError("unsupported_tiktok_target")
            author_payload = await self.request(
                self.endpoints.AUTHOR_PROFILE, browser_fallback=True, unique_id=match.group(1)
            )
            author = self.parser.parse_author(author_payload)
            if not author.sec_uid:
                raise CrawlError("missing_author_sec_uid")
            author_id = author.sec_uid
        else:
            match = re.search(r"/user/([^/]+)", urlsplit(effective_url).path) or re.search(
                r"/user/([^/]+)", urlsplit(resolved).path
            )
            if not match:
                raise CrawlError("unsupported_douyin_target")
            author_id = match.group(1)

        eff_window = window_days if window_days is not None else baseline_window_days()
        own_posts, _, _ = await self.fetch_author_posts_window(
            author_id,
            max_videos=limit,
            window_days=eff_window,
        )
        candidates: list[dict] = []
        for c in own_posts[:limit]:
            stats = getattr(c, "stats", None)
            raw_dur_ms = getattr(c, "duration_ms", None)
            dur_ms = (
                int(raw_dur_ms)
                if isinstance(raw_dur_ms, (int, float))
                and not isinstance(raw_dur_ms, bool)
                and raw_dur_ms > 0
                else None
            )
            desc = str(getattr(c, "description", None) or getattr(c, "title", None) or "").strip()
            candidates.append(
                {
                    "url": c.web_url,
                    "post_id": c.content_id,
                    "kind": c.kind.value,
                    "title": str(getattr(c, "title", None) or "")[:300],
                    "caption": desc[:2000],
                    "duration_ms": dur_ms,
                    "duration_sec": round(dur_ms / 1000.0, 2) if dur_ms is not None else None,
                    "published_at": (
                        c.created_at.astimezone(UTC).isoformat().replace("+00:00", "Z")
                        if getattr(c, "created_at", None) is not None
                        and hasattr(c.created_at, "isoformat")
                        else None
                    ),
                    "views": getattr(stats, "play_count", None) if stats is not None else None,
                    "likes": getattr(stats, "digg_count", None) if stats is not None else None,
                    "saves": getattr(stats, "collect_count", None) if stats is not None else None,
                    "comments": (
                        getattr(stats, "comment_count", None) if stats is not None else None
                    ),
                    "shares": getattr(stats, "share_count", None) if stats is not None else None,
                }
            )
        return candidates

    async def content(self, post_id):
        argument = "item_id" if self.platform == "tiktok" else "aweme_id"
        payload = await self.request(self.endpoints.CONTENT_DETAIL, **{argument: post_id})
        content = self.parser.parse_content(payload, fetched_at=datetime.now(UTC))
        if content.content_id != post_id:
            raise CrawlError("content_id_mismatch")
        if content.is_private or content.is_deleted:
            raise CrawlError("content_private_or_deleted")
        self.subtitle_tracks = []
        self.subtitle_extraction_error = None
        try:
            self.subtitle_tracks = subtitles.tracks_from_payload(self.platform, payload)
        except Exception as error:
            self.subtitle_extraction_error = subtitles.error_code(error)
        return content

    async def download_subtitles(self, output):
        if self.subtitle_extraction_error:
            report = {"status": "failed", "error": self.subtitle_extraction_error, "tracks": []}
            (output / "subtitles.json").write_text(json.dumps(report, indent=2) + "\n")
            return report
        return await subtitles.download(
            self.http,
            self.platform,
            lambda url: media_headers(self.platform, url, self.identity),
            self.subtitle_tracks,
            output,
        )

    async def download(self, content, output: Path):
        media = content.media.model_dump(mode="json")
        # Require clean streams. Douyin's watermarked download_addr is not a
        # valid fallback for this runner's direct-download contract.
        media["streams"] = [s for s in media.get("streams", []) if not s.get("watermark")]
        if media.get("video") and media["video"].get("watermark"):
            media["video"] = None
        if self.platform == "tiktok":
            _enrich_tiktok_live_photo_media(media, content)
        elif self.platform == "douyin":
            _enrich_douyin_live_photo_media(media, content)
        maximum = int(os.environ.get("CRAWLER_MAX_MEDIA_BYTES", MAX_MEDIA_BYTES))
        if maximum <= 0:
            raise CrawlError("invalid_media_byte_limit")

        images = media.get("images", [])
        ranking = None
        video_tier_plans: list[tuple[int, Plan]] = []
        if not images:
            ranking = rank_direct_api_video_streams(self.platform, media, content)
            ranked_streams = ranking["ranked_streams"]
            if ranked_streams:
                media["video"] = ranked_streams[0]
                media["streams"] = ranked_streams[1:]
                # Group streams by resolution tier (2160p -> 1440p -> 1080p -> 720p -> <720p)
                # so every mirror of a higher resolution tier (including slow-mirror retries) is
                # exhausted before ever falling back to a lower resolution.
                grouped_buckets: list[tuple[int, list[dict]]] = []
                for stream in [*ranking["preferred_streams"], *ranking["fallback_streams"]]:
                    ss = int(stream.get("short_side") or 0)
                    if grouped_buckets and grouped_buckets[-1][0] == ss:
                        grouped_buckets[-1][1].append(stream)
                    else:
                        grouped_buckets.append((ss, [stream]))
                for ss, bucket in grouped_buckets:
                    tier_plan = build_plan(
                        {"video": bucket[0], "streams": bucket[1:], "images": []},
                        Platform(self.platform),
                        max_file_bytes=maximum,
                        include_cover=False,
                    )
                    if tier_plan.items:
                        video_tier_plans.append((ss, tier_plan))

        plan = build_plan(
            media, Platform(self.platform), max_file_bytes=maximum, include_cover=False
        )
        if not plan.items:
            raise CrawlError("no_downloadable_media")
        if images and sum(item.kind == "image" for item in plan.items) != len(images):
            raise CrawlError("incomplete_album_plan")
        if not images and not any(item.kind == "video" for item in plan.items):
            raise CrawlError("missing_video_plan")
        if any(
            Path(item.name).suffix.lower()
            not in {".mp4", ".mov", ".m4v", ".webm", ".jpg", ".jpeg", ".png", ".webp"}
            for item in plan.items
        ):
            raise CrawlError("media_format_not_supported_by_delivery")
        # All required media must succeed before any file becomes sendable.
        self.last_album_audio_result = None
        self.last_video_quality = None
        self.last_low_quality_warning = None
        staging = output / ".pending"
        staging.mkdir(exist_ok=True)
        files = []
        high_quality_errors: list[str] = []
        ranked_streams_all: list[dict] = list((ranking or {}).get("ranked_streams") or [])
        for item in plan.items:
            if item.kind == "video" and not images:
                downloaded_video: Path | None = None
                if video_tier_plans:
                    last_tier_error: Exception | None = None
                    for tier_idx, (_tier_ss, tier_plan) in enumerate(video_tier_plans):
                        tier_item = tier_plan.items[0]
                        try:
                            downloaded_video = await transfer_file(
                                self.http,
                                self.platform,
                                self.identity,
                                tier_item,
                                staging / tier_item.name,
                            )
                            break
                        except (httpx.HTTPError, CrawlError, ValueError) as error:
                            last_tier_error = error
                            if tier_idx < len(video_tier_plans) - 1:
                                high_quality_errors.append(safe_error(error))
                    if downloaded_video is None:
                        assert last_tier_error is not None
                        raise last_tier_error
                else:
                    downloaded_video = await transfer_file(
                        self.http, self.platform, self.identity, item, staging / item.name
                    )

                # Guard against video-only DASH streams (e.g. Douyin long 1080p stream
                # without audio): probe and try subsequent ranked streams for muxed audio.
                cand_q = probe_video_quality(downloaded_video)
                if (
                    cand_q is not None
                    and not cand_q.get("has_audio")
                    and len(ranked_streams_all) > 1
                ):
                    high_quality_errors.append("video_only_no_audio")
                    for alt_idx, alt_stream in enumerate(ranked_streams_all[1:], start=1):
                        alt_plan = build_plan(
                            {"video": alt_stream, "streams": [], "images": []},
                            Platform(self.platform),
                            max_file_bytes=maximum,
                            include_cover=False,
                        )
                        if not alt_plan.items:
                            continue
                        alt_item = alt_plan.items[0]
                        alt_path = staging / f"audio_retry_{alt_idx}_{alt_item.name}"
                        try:
                            fetched = await transfer_file(
                                self.http, self.platform, self.identity, alt_item, alt_path
                            )
                        except (httpx.HTTPError, CrawlError, ValueError):
                            alt_path.unlink(missing_ok=True)
                            continue
                        alt_q = probe_video_quality(fetched)
                        if alt_q is not None and alt_q.get("has_audio"):
                            target_path = staging / downloaded_video.name
                            downloaded_video.unlink(missing_ok=True)
                            fetched.replace(target_path)
                            downloaded_video = target_path
                            break
                        fetched.unlink(missing_ok=True)

                files.append(downloaded_video)
            else:
                files.append(
                    await transfer_file(
                        self.http, self.platform, self.identity, item, staging / item.name
                    )
                )
        names = []
        video_dest: Path | None = None
        for file in files:
            dest = output / file.name
            file.replace(dest)
            names.append(file.name)
            if not images and dest.suffix.lower() in {".mp4", ".mov", ".m4v", ".webm"}:
                video_dest = dest

        if video_dest is not None:
            quality = probe_video_quality(video_dest)
            if quality is not None:
                avail_max = int((ranking or {}).get("available_max_short_side") or 0)
                avail_gears = list((ranking or {}).get("available_gears") or [])
                quality_record = {
                    **quality,
                    "available_max_short_side": avail_max or None,
                    "available_gears": avail_gears,
                }
                if high_quality_errors:
                    quality_record["high_quality_errors"] = list(dict.fromkeys(high_quality_errors))
                self.last_video_quality = quality_record
                if needs_quality_warning(quality):
                    self.last_low_quality_warning = build_low_quality_warning(
                        platform=self.platform,
                        quality=quality,
                        available_max_short_side=avail_max,
                        fallback_errors=high_quality_errors,
                    )

        if images:
            music_item = _extract_album_music_item(content, self.platform, maximum)
            if music_item is not None:
                music_staged = staging / music_item.name
                try:
                    await transfer_file(
                        self.http, self.platform, self.identity, music_item, music_staged
                    )
                    music_staged.replace(output / music_staged.name)
                    self.last_album_audio_result = {
                        "status": "downloaded",
                        "file": music_staged.name,
                    }
                except (httpx.HTTPError, CrawlError, ValueError, OSError) as error:
                    music_staged.unlink(missing_ok=True)
                    self.last_album_audio_result = {
                        "status": "failed",
                        "error": safe_error(error),
                    }
            else:
                self.last_album_audio_result = {"status": "unavailable"}
        return names

    async def download_album_audio(self, content, output: Path) -> Path | None:
        """Download only the optional background music track for a photo/live-photo album."""
        maximum = int(os.environ.get("CRAWLER_MAX_MEDIA_BYTES", MAX_MEDIA_BYTES))
        if maximum <= 0:
            raise CrawlError("invalid_media_byte_limit")
        self.last_album_audio_result = None
        music_item = _extract_album_music_item(content, self.platform, maximum)
        if music_item is None:
            self.last_album_audio_result = {"status": "unavailable"}
            return None
        staging = output / ".pending"
        staging.mkdir(parents=True, exist_ok=True)
        music_staged = staging / music_item.name
        try:
            await transfer_file(self.http, self.platform, self.identity, music_item, music_staged)
            dest = output / music_staged.name
            music_staged.replace(dest)
            self.last_album_audio_result = {
                "status": "downloaded",
                "file": dest.name,
            }
            return dest
        except (httpx.HTTPError, CrawlError, ValueError, OSError) as error:
            music_staged.unlink(missing_ok=True)
            self.last_album_audio_result = {
                "status": "failed",
                "error": safe_error(error),
            }
            raise


AUDIO_ACCEPT = ("audio/", "video/", "application/octet-stream")
AUDIO_EXTENSIONS = frozenset({"mp3", "m4a", "aac", "ogg", "opus", "wav", "flac"})


def _collect_url_strings(value) -> list[str]:
    urls: list[str] = []
    if isinstance(value, str):
        candidate = value.strip()
        if candidate.startswith(("http://", "https://")):
            urls.append(candidate)
    elif isinstance(value, list):
        for entry in value:
            urls.extend(_collect_url_strings(entry))
    elif isinstance(value, dict):
        for key in ("urlList", "url_list", "UrlList", "url", "uri"):
            if key in value:
                urls.extend(_collect_url_strings(value[key]))
    return list(dict.fromkeys(urls))


def _rank_live_video_urls(platform: str, video_node: dict) -> list[str]:
    """Rank live-photo clip mirrors highest quality first (bitrateInfo/bit_rate before playAddr)."""
    synthetic_content = type("_RawBox", (), {"raw": {"video": video_node}})()
    ranked = rank_direct_api_video_streams(platform, {}, synthetic_content)["ranked_streams"]
    urls: list[str] = []
    for entry in ranked:
        urls.extend(entry.get("urls") or [])
    for key in ("playAddr", "play_addr", "PlayAddr", "downloadAddr", "download_addr"):
        if key in video_node:
            urls.extend(_collect_url_strings(video_node[key]))
    if not urls:
        urls.extend(_collect_url_strings(video_node))
    return list(dict.fromkeys(urls))


def _extract_tiktok_live_slide_video(raw_slide: dict) -> dict | None:
    """Extract a TikTok live-photo motion clip stream from a raw ``imagePost.images[]`` entry."""
    if not isinstance(raw_slide, dict):
        return None
    video_node = None
    for key in ("livePhoto", "live_photo", "video", "dynamicImage", "dynamic_image"):
        candidate = raw_slide.get(key)
        if isinstance(candidate, dict) and candidate:
            video_node = candidate
            break
    if not isinstance(video_node, dict):
        return None

    deduped = _rank_live_video_urls("tiktok", video_node)
    if not deduped:
        return None
    return {"url": deduped[0], "urls": deduped, "watermark": False}


def _enrich_douyin_live_photo_media(media: dict, content) -> None:
    """Prefer highest-bitrate Douyin live-photo clip mirrors from ``content.raw``."""
    images = media.get("images")
    if not isinstance(images, list) or not images:
        return
    raw = getattr(content, "raw", None)
    if not isinstance(raw, dict):
        return
    raw_images = raw.get("images")
    if not isinstance(raw_images, list):
        return
    for image_entry, raw_slide in zip(images, raw_images, strict=False):
        if not isinstance(image_entry, dict) or not isinstance(raw_slide, dict):
            continue
        raw_vid = raw_slide.get("video")
        if not isinstance(raw_vid, dict) or not raw_vid.get("bit_rate"):
            continue
        ranked_urls = _rank_live_video_urls("douyin", raw_vid)
        if not ranked_urls:
            continue
        existing = image_entry.get("video")
        existing_urls = _collect_url_strings(existing) if isinstance(existing, dict) else []
        merged = list(dict.fromkeys([*ranked_urls, *existing_urls]))
        image_entry["video"] = {"url": merged[0], "urls": merged, "watermark": False}


def _enrich_tiktok_live_photo_media(media: dict, content) -> None:
    """Attach TikTok live-photo clip URLs from ``content.raw`` before media planning."""
    images = media.get("images")
    if not isinstance(images, list) or not images:
        return
    raw = getattr(content, "raw", None)
    if not isinstance(raw, dict):
        return
    image_post = raw.get("imagePost")
    if not isinstance(image_post, dict):
        return
    raw_images = image_post.get("images")
    if not isinstance(raw_images, list):
        return
    for image_entry, raw_slide in zip(images, raw_images, strict=False):
        if not isinstance(image_entry, dict) or image_entry.get("video"):
            continue
        live_stream = _extract_tiktok_live_slide_video(raw_slide)
        if live_stream:
            image_entry["video"] = live_stream


def _extract_album_music_item(content, platform: str, max_bytes: int) -> PlannedItem | None:
    """Build an optional background-music download item for photo/live-photo albums."""
    candidates: list[str] = []
    music = getattr(content, "music", None)
    if music is not None:
        candidates.extend(_collect_url_strings(getattr(music, "play_url", None)))
    raw = getattr(content, "raw", None)
    if isinstance(raw, dict):
        raw_music = raw.get("music")
        if isinstance(raw_music, dict):
            for key in ("playUrl", "play_url"):
                if key in raw_music:
                    candidates.extend(_collect_url_strings(raw_music[key]))
        if not candidates and platform == "douyin":
            raw_video = raw.get("video")
            if isinstance(raw_video, dict) and "play_addr" in raw_video:
                candidates.extend(_collect_url_strings(raw_video["play_addr"]))
    mirrors, _ = allowed_mirrors(list(dict.fromkeys(candidates)), Platform(platform))
    if not mirrors:
        return None
    ext = "mp3"
    try:
        path_part = urlsplit(mirrors[0]).path
        _, _, suffix = path_part.rpartition(".")
        if suffix.lower() in AUDIO_EXTENSIONS:
            ext = suffix.lower()
    except ValueError:
        pass
    return PlannedItem(
        name=f"music.{ext}",
        kind="audio",
        mirrors=tuple(mirrors),
        accept=AUDIO_ACCEPT,
        max_bytes=min(max_bytes, IMAGE_MAX_BYTES),
    )


def _infer_content_media_kind(content) -> str:
    media = getattr(content, "media", None)
    images = getattr(media, "images", None) or []
    if images:
        has_live = any(getattr(img, "video", None) is not None for img in images)
        if not has_live and getattr(content, "platform", None) == Platform.TIKTOK:
            raw = getattr(content, "raw", None)
            raw_images = (
                (raw or {}).get("imagePost", {}).get("images", []) if isinstance(raw, dict) else []
            )
            has_live = any(
                _extract_tiktok_live_slide_video(slide) is not None for slide in raw_images
            )
        if has_live:
            return "live_photo_carousel" if len(images) > 1 else "live_photo"
        return "photo_carousel" if len(images) > 1 else "photo"
    return "video"


def write_metadata(output, profile_url, content):
    stats = content.stats
    created_at = getattr(content, "created_at", None)
    published_at = ""
    if created_at is not None:
        if hasattr(created_at, "isoformat"):
            published_at = created_at.isoformat().replace("+00:00", "Z")
        else:
            published_at = str(created_at)
    music = getattr(content, "music", None)
    fields = {
        "Title": content.title or "",
        "Video ID": content.content_id,
        "Video URL": content.web_url,
        "Author": content.author.nickname,
        "Profile Name": content.author.nickname,
        "Profile URL": profile_url,
        "Media Kind": _infer_content_media_kind(content),
        "Published at": published_at,
        "Views": stats.play_count,
        "Likes": stats.digg_count,
        "Comments": stats.comment_count,
        "Shares": stats.share_count,
        "Saves": stats.collect_count,
        "Download Provider": "direct_api_cdn",
    }
    if music is not None:
        music_title = getattr(music, "title", None)
        music_author = getattr(music, "author", None)
        if music_title:
            fields["Music"] = music_title
        if music_author:
            fields["Music Author"] = music_author
    (output / "metadata.txt").write_text(
        "\n".join(f"{k}: {'' if v is None else v}" for k, v in fields.items()) + "\n",
        encoding="utf-8",
    )
    (output / "content.txt").write_text(
        content.description or content.title or "", encoding="utf-8"
    )


async def crawl_post(client, platform, profile_url, candidate, output, dry_run=False):
    content = await client.content(candidate["post_id"])
    write_metadata(output, profile_url, content)
    if dry_run:
        return []
    return await client.download(content, output)


async def _crawl_single_target_with_client(client, platform, profile_url, history, limit, args):
    output_base = runner_data_dir(getattr(args, "output_dir", None))
    timeout = int(getattr(args, "timeout_seconds", 180))
    dry_run = bool(getattr(args, "dry_run", False))
    results = []

    if (urlsplit(profile_url or "").hostname or "").lower() in SHORT_HOSTS:
        browser = getattr(client, "browser", None)
        if (
            browser is not None
            and getattr(browser, "cdp", None) is not None
            and getattr(browser, "url", None) != profile_url
        ):
            browser.url = profile_url
            browser.cdp.call("Page.navigate", {"url": profile_url})
            client.identity = browser._wait_for_identity()

    is_single_post_target = bool(post_id_from_url(profile_url))
    arg_min_age = getattr(args, "min_post_age_hours", None)
    effective_min_age = (
        0
        if is_single_post_target
        else (int(arg_min_age) if arg_min_age is not None else post_min_age_hours())
    )
    use_baseline = baseline_filter_enabled() and not is_single_post_target
    scan_target = max(limit, baseline_max_videos()) if use_baseline else limit
    discover_limit = min(60, scan_target) if not is_single_post_target else 1
    discover_op = client.discover(profile_url, discover_limit)
    discover_timeout = max(90, min(timeout, 240)) if timeout > 0 else 180
    candidates = await asyncio.wait_for(discover_op, discover_timeout)
    fresh, skipped, baseline_report = select_channel_quality_candidates(
        platform,
        candidates,
        history,
        download_limit=limit,
        min_post_age_hours=effective_min_age,
        apply_baseline=use_baseline,
        profile_url=profile_url,
        data_dir=output_base,
    )
    if use_baseline and (
        baseline_report.get("baseline_available") or baseline_report.get("latest_post_at")
    ):
        save_channel_baseline(profile_url, baseline_report, data_dir=output_base)
    print_ingestion_plan(
        platform,
        candidates,
        fresh,
        skipped,
        baseline_report=baseline_report if use_baseline else None,
    )
    for candidate in fresh:
        output = post_output_dir(output_base, platform, profile_url, candidate["post_id"])
        write_crawl_marker(
            output, platform, profile_url, candidate["post_id"], status="downloading"
        )
        print(f"===== OUTPUT FOLDER =====\n{output}", flush=True)
        start = time.monotonic()
        try:
            operation = crawl_post(client, platform, profile_url, candidate, output, dry_run)
            files = await asyncio.wait_for(operation, timeout) if timeout > 0 else await operation
            subtitle_result = None
            if not dry_run and hasattr(client, "download_subtitles"):
                # Optional sidecars have a separate bounded budget after media succeeds.
                # Their failure must not make a valid video retry its whole transfer.
                try:
                    subtitle_result = await client.download_subtitles(output)
                except Exception as error:
                    subtitle_result = {"status": "failed", "error": subtitles.error_code(error)}
            status = "dry_run" if dry_run else "crawled"
            marker = write_crawl_marker(
                output, platform, profile_url, candidate["post_id"], status=status
            )
            payload = json.loads(marker.read_text())
            payload.update(provider="direct_api_cdn", media_files=files)
            album_audio_result = getattr(client, "last_album_audio_result", None)
            if isinstance(album_audio_result, dict):
                payload["album_audio"] = album_audio_result
            video_quality = getattr(client, "last_video_quality", None)
            if isinstance(video_quality, dict):
                payload["quality"] = video_quality
            low_quality_warning = getattr(client, "last_low_quality_warning", None)
            if isinstance(low_quality_warning, str) and low_quality_warning:
                payload["low_quality_warning"] = low_quality_warning
                if not dry_run and isinstance(video_quality, dict):
                    notify_low_video_quality(
                        platform=platform,
                        post_id=str(candidate["post_id"]),
                        quality=video_quality,
                        warning_text=low_quality_warning,
                        post_url=str(candidate.get("url") or ""),
                        profile_url=str(profile_url or ""),
                        data_dir=output_base,
                    )
            if subtitle_result is not None:
                payload["subtitles"] = subtitle_result
            marker.write_text(json.dumps(payload, indent=2) + "\n")
            row = {
                "candidate": candidate,
                "output_dir": str(output),
                "exit_code": 0,
                "files": files,
            }
            if isinstance(album_audio_result, dict):
                row["album_audio"] = album_audio_result
            if isinstance(video_quality, dict):
                row["quality"] = video_quality
            if isinstance(low_quality_warning, str) and low_quality_warning:
                row["low_quality_warning"] = low_quality_warning
            if subtitle_result is not None:
                row["subtitles"] = subtitle_result
        except Exception as error:
            reason = safe_error(error)
            write_crawl_marker(
                output, platform, profile_url, candidate["post_id"], status="failed_download"
            )
            (output / "debug.json").write_text(
                json.dumps({"provider": "direct_api_cdn", "error": reason}, indent=2) + "\n"
            )
            print(f"Download failed: {candidate['post_id']} {reason}", flush=True)
            row = {
                "candidate": candidate,
                "output_dir": str(output),
                "exit_code": 1,
                "error": reason,
            }
        row["elapsed_seconds"] = round(time.monotonic() - start, 3)
        results.append(row)
    return results


async def crawl_targets_async(
    platform, profile_url, history_ids=None, limit=5, args=None, client_factory=DirectClient
):
    max_allowed = max(50, baseline_max_videos())
    limit = max(1, min(int(limit), min(60, max_allowed)))
    history = history_ids_from_env() if history_ids is None else set(history_ids)
    client = client_factory(platform, profile_url, args)
    try:
        await client.open()
        return await _crawl_single_target_with_client(
            client, platform, profile_url, history, limit, args
        )
    finally:
        await client.close()


def _result_exit_code(results: list[dict]) -> int:
    if not results:
        return 0
    codes = [int((item or {}).get("exit_code", 0) or 0) for item in results]
    return 0 if any(code == 0 for code in codes) else max(codes)


async def crawl_targets_batch_async(
    platform: str,
    profile_urls: list[str],
    history_ids=None,
    limit: int = 5,
    args=None,
    *,
    client_factory=DirectClient,
    delay_fn=None,
    sleep_fn=asyncio.sleep,
    risk_threshold: int | None = None,
    pause_on_risk_seconds: float | None = None,
    chunk_size: int | None = None,
    chunk_pause_fn=None,
) -> dict:
    """Crawl multiple TikTok/Douyin profiles over one shared DirectClient/Chrome session.

    Applies bounded pacing between targets and stops early (circuit breaker) on
    a WAF challenge or repeated consecutive risk-control failures.
    """
    urls = list(profile_urls or [])
    if not urls:
        return {
            "platform": platform,
            "targets": [],
            "tripped": False,
            "tripped_reason": "",
            "consecutive_risk_failures": 0,
        }

    max_allowed = max(50, baseline_max_videos())
    capped_limit = max(1, min(int(limit), min(60, max_allowed)))
    history = history_ids_from_env() if history_ids is None else set(history_ids)
    threshold = max(
        1, int(risk_threshold if risk_threshold is not None else risk_failure_threshold())
    )
    risk_pause = (
        float(pause_on_risk_seconds)
        if pause_on_risk_seconds is not None
        else float(risk_pause_seconds())
    )
    compute_delay = delay_fn or (lambda p: target_delay_seconds(p))
    effective_chunk = int(chunk_size if chunk_size is not None else chunk_pause_size())
    compute_chunk_pause = chunk_pause_fn or chunk_pause_seconds

    origin = ORIGINS[platform]
    client = client_factory(platform, origin, args)
    outcomes: list[dict] = []
    tripped = False
    tripped_reason = ""
    consecutive_risk = 0

    try:
        open_buf = io.StringIO()
        open_started = time.monotonic()
        try:
            with contextlib.redirect_stdout(open_buf):
                await client.open()
        except Exception as error:
            reason = safe_error(error)
            elapsed = round(time.monotonic() - open_started, 3)
            open_stdout = open_buf.getvalue()
            tripped = is_waf_error(reason) or is_risk_error(reason)
            tripped_reason = reason if tripped else ""
            if tripped:
                consecutive_risk = threshold if is_waf_error(reason) else 1
            for idx, target_url in enumerate(urls):
                if idx == 0:
                    outcomes.append(
                        {
                            "profile_url": target_url,
                            "returncode": 1,
                            "error": reason,
                            "stdout": (
                                f"===== SOCIAL PLATFORM =====\n{platform}\n{target_url}\n"
                                f"{open_stdout}Direct API crawl failed: {reason}\n"
                            ),
                            "results": [],
                            "duration_seconds": elapsed,
                            "skipped_cooldown": False,
                        }
                    )
                else:
                    outcomes.append(
                        {
                            "profile_url": target_url,
                            "returncode": 1,
                            "error": (
                                f"skipped_cooldown:{reason}"
                                if tripped
                                else f"shared_session_open_failed:{reason}"
                            ),
                            "stdout": "",
                            "results": [],
                            "duration_seconds": 0.0,
                            "skipped_cooldown": tripped,
                        }
                    )
            return {
                "platform": platform,
                "targets": outcomes,
                "tripped": tripped,
                "tripped_reason": tripped_reason,
                "consecutive_risk_failures": consecutive_risk,
            }

        for idx, target_url in enumerate(urls):
            if tripped:
                outcomes.append(
                    {
                        "profile_url": target_url,
                        "returncode": 1,
                        "error": f"skipped_cooldown:{tripped_reason}",
                        "stdout": "",
                        "results": [],
                        "duration_seconds": 0.0,
                        "skipped_cooldown": True,
                    }
                )
                continue

            if idx > 0:
                if effective_chunk > 0 and idx % effective_chunk == 0:
                    rest = float(compute_chunk_pause() or 0.0)
                    if rest > 0:
                        await sleep_fn(rest)
                else:
                    delay = float(compute_delay(platform) or 0.0)
                    if delay > 0:
                        await sleep_fn(delay)

            buf = io.StringIO()
            started = time.monotonic()
            try:
                with contextlib.redirect_stdout(buf):
                    print("===== SOCIAL PLATFORM =====")
                    print(platform)
                    print(target_url)
                    target_results = await _crawl_single_target_with_client(
                        client, platform, target_url, history, capped_limit, args
                    )
                rc = _result_exit_code(target_results)
                if rc == 0:
                    consecutive_risk = 0
                outcomes.append(
                    {
                        "profile_url": target_url,
                        "returncode": rc,
                        "error": "" if rc == 0 else "Crawler exit code 1",
                        "stdout": buf.getvalue(),
                        "results": target_results,
                        "duration_seconds": round(time.monotonic() - started, 3),
                        "skipped_cooldown": False,
                    }
                )
            except Exception as error:
                reason = safe_error(error)
                captured = buf.getvalue()
                captured += f"Direct API crawl failed: {reason}\n"
                outcomes.append(
                    {
                        "profile_url": target_url,
                        "returncode": 1,
                        "error": reason,
                        "stdout": captured,
                        "results": [],
                        "duration_seconds": round(time.monotonic() - started, 3),
                        "skipped_cooldown": False,
                    }
                )
                if is_waf_error(reason):
                    consecutive_risk += 1
                    tripped = True
                    tripped_reason = reason
                elif is_risk_error(reason):
                    consecutive_risk += 1
                    if consecutive_risk >= threshold:
                        tripped = True
                        tripped_reason = reason
                    else:
                        browser = getattr(client, "browser", None)
                        read_ident = getattr(browser, "read_identity", None)
                        if callable(read_ident) and getattr(browser, "cdp", None) is not None:
                            try:
                                refreshed = read_ident()
                                if refreshed is not None:
                                    client.identity = refreshed
                            except Exception:
                                pass
                        if risk_pause > 0 and idx + 1 < len(urls):
                            await sleep_fn(risk_pause)
    finally:
        await client.close()

    return {
        "platform": platform,
        "targets": outcomes,
        "tripped": tripped,
        "tripped_reason": tripped_reason,
        "consecutive_risk_failures": consecutive_risk,
    }


def crawl_targets_batch(
    platform: str,
    profile_urls: list[str],
    history_ids=None,
    limit: int = 5,
    args=None,
    **kwargs,
) -> dict:
    return asyncio.run(
        crawl_targets_batch_async(
            platform,
            profile_urls,
            history_ids=history_ids,
            limit=limit,
            args=args,
            **kwargs,
        )
    )


def crawl_targets(platform, profile_url, history_ids=None, limit=5, args=None):
    try:
        return asyncio.run(crawl_targets_async(platform, profile_url, history_ids, limit, args))
    except Exception as error:
        # Platform exceptions can carry signed URLs; emit only a stable code.
        print(f"Direct API crawl failed: {safe_error(error)}", flush=True)
        return 1
