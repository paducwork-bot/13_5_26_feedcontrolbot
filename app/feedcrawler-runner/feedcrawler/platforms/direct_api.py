"""Runner-local TikTok/Douyin web API and CDN provider.

Chrome owns session initialization; signed requests and media transfers stay in
the runner. Cookies and expiring media URLs never enter output metadata.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import time
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import parse_qs, urljoin, urlsplit
from urllib.request import urlopen

import httpx
from feedcrawler._vendor.dtk.core.types import BrowserFamily, Platform
from feedcrawler._vendor.dtk.media.domains import is_media_url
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
from feedcrawler.chrome import (
    DEFAULT_CHROME_BIN,
    DEFAULT_RUNTIME_TEMP_DIR,
    cleanup_runtime_profile,
    open_chrome,
    terminate_browser_process,
)
from feedcrawler.config import runner_chrome_profile_dir, runner_data_dir
from feedcrawler.ingestion import filter_new_candidates, history_ids_from_env, print_ingestion_plan
from feedcrawler.paths import post_output_dir, write_crawl_marker
from feedcrawler.platforms import subtitles
from feedcrawler.urls import classify_social_url

ORIGINS = {"tiktok": "https://www.tiktok.com/", "douyin": "https://www.douyin.com/"}
MAX_MEDIA_BYTES = 256 * 1024 * 1024


class CrawlError(RuntimeError):
    """Safe error code, suitable for local diagnostics without token leakage."""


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


class BrowserSession:
    def __init__(self, platform, url, args):
        self.platform, self.url, self.args = platform, url, args
        self.cdp = self.process = self.runtime_profile = None

    def open(self):
        port = int(
            getattr(self.args, "debug_port", None) or (9227 if self.platform == "tiktok" else 9228)
        )
        profile = runner_chrome_profile_dir(getattr(self.args, "profile_dir", None))
        self.runtime_profile, self.process = open_chrome(
            self.url,
            port,
            profile,
            os.environ.get("CHROME_BIN", DEFAULT_CHROME_BIN),
            DEFAULT_RUNTIME_TEMP_DIR,
            runtime_profile_prefix=f"chrome_{self.platform}_api_",
        )
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            try:
                with urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2) as response:
                    tabs = json.load(response)
                tab = next(
                    (
                        t
                        for t in tabs
                        if t.get("type") == "page"
                        and classify_social_url(t.get("url", "")) == self.platform
                    ),
                    None,
                )
                if tab:
                    self.cdp = CDPClient(tab["webSocketDebuggerUrl"], timeout=15)
                    break
            except (OSError, ValueError):
                pass
            time.sleep(0.5)
        if self.cdp is None:
            raise CrawlError("browser_start_timeout")
        # A persistent profile can restore older tabs; always bind this session
        # to the requested target before resolving a short link or author.
        self.cdp.call("Page.navigate", {"url": self.url})
        # The page must finish issuing its visitor cookies, not just create DOM.
        self.wait_until = time.monotonic() + 8
        while time.monotonic() < self.wait_until:
            time.sleep(0.25)
        return self.read_identity()

    def read_identity(self):
        nav = evaluate(
            self.cdp,
            """(() => ({ua:navigator.userAgent,
            platform:navigator.platform, language:navigator.language,
            screen:screen.width+'x'+screen.height,
            timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,
            cpu:navigator.hardwareConcurrency, memory:navigator.deviceMemory,
            html:document.documentElement.outerHTML, url:location.href}))()""",
        )
        major = re.search(r"Chrome/(\d+)", nav["ua"])
        if not major:
            raise CrawlError("unsupported_browser")
        self.resolved_url = nav["url"]
        if classify_social_url(self.resolved_url) != self.platform:
            raise CrawlError("platform_page_redirected_away")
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
            terminate_browser_process(self.process)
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
    proc = await asyncio.create_subprocess_exec(
        "ffprobe",
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height:format=duration",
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
        valid = proc.returncode == 0 and stream.get("width", 0) > 0 and stream.get("height", 0) > 0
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


async def transfer_file(http, platform: str, identity: Identity, item, dest: Path):
    partial = dest.with_name(dest.name + ".part")
    errors = []
    for mirror in item.mirrors:
        url = mirror
        try:
            for _ in range(8):
                if not is_media_url(url, Platform(platform)):
                    raise CrawlError("untrusted_media_redirect")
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
                    if expected and int(expected) > item.max_bytes:
                        raise CrawlError("media_too_large")
                    size = 0
                    with partial.open("wb") as file:
                        async for chunk in response.aiter_raw():
                            size += len(chunk)
                            if size > item.max_bytes:
                                raise CrawlError("media_too_large")
                            file.write(chunk)
                    if not size or (expected and size != int(expected)):
                        raise CrawlError("incomplete_media")
                    await validate_media(partial, item.kind)
                    partial.replace(dest)
                    return dest
            raise CrawlError("media_redirect_limit")
        except (httpx.HTTPError, CrawlError, ValueError) as error:
            errors.append(safe_error(error))
        # CancelledError deliberately propagates; no retry beyond a post's budget.
    raise CrawlError("all_media_mirrors_failed:" + ",".join(dict.fromkeys(errors)))


class DirectClient:
    def __init__(self, platform, url, args):
        self.platform = platform
        self.browser = BrowserSession(platform, url, args)
        self.identity = None
        self.subtitle_tracks = []
        self.subtitle_extraction_error = None
        self.transport = WreqTransport()
        self.signer = NativeSigner(Platform(platform))
        self.http = httpx.AsyncClient(timeout=30, follow_redirects=False, trust_env=False)
        self.params = tt_params if platform == "tiktok" else dy_params
        self.parser = tt_parser if platform == "tiktok" else dy_parser
        self.endpoints = tt_endpoints if platform == "tiktok" else dy_endpoints

    async def open(self):
        self.identity = self.browser.open()
        if self.platform == "tiktok" and not self.identity.fingerprint.device_id:
            response = await self.transport.request(
                self.identity, RequestSpec(url=ORIGINS[self.platform]), timeout=30
            )
            self.identity.cookies.update(response.set_cookies)
            self.identity.fingerprint = replace(
                self.identity.fingerprint, device_id=tt_parser.read_device_id(response.text)
            )
        if self.platform == "tiktok" and (
            not self.identity.fingerprint.device_id
            or not self.identity.cookies.get("tt_chain_token")
        ):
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
            # Keep rotated visitor tokens for the next native request.
            self.identity.cookies.update(response.set_cookies)
            if response.ok and response.body:
                payload = response.json_or_none()
                if usable(payload):
                    return payload
            if attempt == 0:
                await asyncio.sleep(1)
        if browser_fallback:
            payload = self.browser.fetch_profile_api(spec)
            self.identity = self.browser.read_identity()
            if usable(payload):
                return payload
            raise CrawlError(f"{self.platform}_profile_requires_login_or_verification")
        raise CrawlError(f"api_refused_or_invalid_http_{response.status}")

    async def discover(self, url, limit):
        resolved = getattr(self.browser, "resolved_url", url)
        post_id = post_id_from_url(url) or post_id_from_url(resolved)
        if post_id:
            return [
                {
                    "url": resolved if post_id_from_url(resolved) else url,
                    "post_id": post_id,
                    "kind": "video",
                }
            ]
        if self.platform == "tiktok":
            match = re.search(r"/@([^/]+)", urlsplit(resolved).path)
            if not match:
                raise CrawlError("unsupported_tiktok_target")
            author_payload = await self.request(
                self.endpoints.AUTHOR_PROFILE, browser_fallback=True, unique_id=match.group(1)
            )
            author = self.parser.parse_author(author_payload)
            if not author.sec_uid:
                raise CrawlError("missing_author_sec_uid")
            author_id = author.sec_uid
            payload = await self.request(
                self.endpoints.AUTHOR_POSTS,
                browser_fallback=True,
                sec_uid=author.sec_uid,
                count=limit,
            )
        else:
            match = re.search(r"/user/([^/]+)", urlsplit(resolved).path)
            if not match:
                raise CrawlError("unsupported_douyin_target")
            author_id = match.group(1)
            payload = await self.request(
                self.endpoints.AUTHOR_POSTS,
                browser_fallback=True,
                sec_user_id=match.group(1),
                count=limit,
            )
        page = self.parser.parse_author_posts(payload, fetched_at=datetime.now(UTC))
        own_posts = [c for c in page.items if c.author.sec_uid == author_id]
        if page.items and not own_posts:
            raise CrawlError("author_posts_identity_mismatch")
        return [
            {"url": c.web_url, "post_id": c.content_id, "kind": c.kind.value}
            for c in own_posts[:limit]
        ]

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
        maximum = int(os.environ.get("CRAWLER_MAX_MEDIA_BYTES", MAX_MEDIA_BYTES))
        if maximum <= 0:
            raise CrawlError("invalid_media_byte_limit")
        plan = build_plan(
            media, Platform(self.platform), max_file_bytes=maximum, include_cover=False
        )
        if not plan.items:
            raise CrawlError("no_downloadable_media")
        images = media.get("images", [])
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
        staging = output / ".pending"
        staging.mkdir(exist_ok=True)
        files = []
        for item in plan.items:
            files.append(
                await transfer_file(
                    self.http, self.platform, self.identity, item, staging / item.name
                )
            )
        names = []
        for file in files:
            file.replace(output / file.name)
            names.append(file.name)
        return names


def write_metadata(output, profile_url, content):
    stats = content.stats
    fields = {
        "Title": content.title or "",
        "Video ID": content.content_id,
        "Video URL": content.web_url,
        "Author": content.author.nickname,
        "Profile Name": content.author.nickname,
        "Profile URL": profile_url,
        "Views": stats.play_count,
        "Likes": stats.digg_count,
        "Comments": stats.comment_count,
        "Shares": stats.share_count,
        "Saves": stats.collect_count,
        "Download Provider": "direct_api_cdn",
    }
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


async def crawl_targets_async(
    platform, profile_url, history_ids=None, limit=5, args=None, client_factory=DirectClient
):
    limit = max(1, min(int(limit), 35 if platform == "tiktok" else 20))
    output_base = runner_data_dir(getattr(args, "output_dir", None))
    history = history_ids_from_env() if history_ids is None else set(history_ids)
    timeout = int(getattr(args, "timeout_seconds", 180))
    dry_run = bool(getattr(args, "dry_run", False))
    client = client_factory(platform, profile_url, args)
    results = []
    try:
        await client.open()
        candidates = await client.discover(profile_url, limit)
        fresh, skipped = filter_new_candidates(platform, candidates, history, limit)
        print_ingestion_plan(platform, candidates, fresh, skipped)
        for candidate in fresh:
            output = post_output_dir(output_base, platform, profile_url, candidate["post_id"])
            write_crawl_marker(
                output, platform, profile_url, candidate["post_id"], status="downloading"
            )
            print(f"===== OUTPUT FOLDER =====\n{output}", flush=True)
            start = time.monotonic()
            try:
                operation = crawl_post(client, platform, profile_url, candidate, output, dry_run)
                files = (
                    await asyncio.wait_for(operation, timeout) if timeout > 0 else await operation
                )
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
                if subtitle_result is not None:
                    payload["subtitles"] = subtitle_result
                marker.write_text(json.dumps(payload, indent=2) + "\n")
                row = {
                    "candidate": candidate,
                    "output_dir": str(output),
                    "exit_code": 0,
                    "files": files,
                }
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
    finally:
        await client.close()


def crawl_targets(platform, profile_url, history_ids=None, limit=5, args=None):
    try:
        return asyncio.run(crawl_targets_async(platform, profile_url, history_ids, limit, args))
    except Exception as error:
        # Platform exceptions can carry signed URLs; emit only a stable code.
        print(f"Direct API crawl failed: {safe_error(error)}", flush=True)
        return 1
