"""Compare the existing Savetik flow with upstream's native API/CDN components.

Run in the isolated benchmark venv. Never imports runner CLI/env or sends Telegram.
The API path uses upstream signing, transport, parser and planning, with a small
Python file-transfer harness instead of the upstream Go service/DB/queue.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import os
import re
import subprocess
import sys
import time
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [
    str(ROOT / "app/feedcrawler-runner"),
    str(ROOT / "referral/Douyin_TikTok_Download_API/src"),
]

import httpx  # noqa: E402
import structlog  # noqa: E402
from dtk.core.types import BrowserFamily, Platform  # noqa: E402
from dtk.media.plan import build as build_plan  # noqa: E402
from dtk.platforms.tiktok import params, parser  # noqa: E402
from dtk.signing.native import tiktok_sign  # noqa: E402
from dtk.transport.base import Fingerprint, RequestSpec  # noqa: E402
from dtk.transport.wreq_transport import WreqTransport  # noqa: E402

from feedcrawler.platforms import tiktok as old  # noqa: E402

structlog.configure(logger_factory=structlog.ReturnLoggerFactory())


def save(path, value):
    path.write_text(json.dumps(value, indent=2, ensure_ascii=True) + "\n")


def inspect_video(path):
    result = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=codec_name,width,height,duration:format=duration,size",
            "-of",
            "json",
            str(path),
        ],
        capture_output=True,
        text=True,
        timeout=30,
    )
    info = json.loads(result.stdout or "{}")
    streams = info.get("streams", [])
    valid = (
        result.returncode == 0
        and bool(streams)
        and float(info.get("format", {}).get("duration", 0)) > 0
    )
    return {
        "valid": valid,
        "path": str(path.relative_to(ROOT)),
        "bytes": path.stat().st_size,
        "probe": info,
    }


def identity_from_browser(cdp):
    nav = old.evaluate(
        cdp,
        """(() => ({ua:navigator.userAgent, platform:navigator.platform,
        language:navigator.language, screen:screen.width+'x'+screen.height,
        timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,
        cpu:navigator.hardwareConcurrency, memory:navigator.deviceMemory,
        html:document.documentElement.outerHTML}))()""",
    )
    cookies = cdp.call("Network.getCookies", {"urls": ["https://www.tiktok.com/"]})
    jar = {c["name"]: c["value"] for c in cookies["cookies"]}
    fingerprint = Fingerprint(
        browser_family=BrowserFamily.CHROME,
        browser_major=int(re.search(r"Chrome/(\d+)", nav["ua"]).group(1)),
        user_agent=nav["ua"],
        platform=nav["platform"],
        language=nav["language"],
        screen=nav["screen"],
        timezone=nav["timezone"],
        hardware_concurrency=nav["cpu"],
        device_memory=nav.get("memory"),
        device_id=parser.read_device_id(nav["html"]),
    )
    return SimpleNamespace(
        id="benchmark-guest", fingerprint=fingerprint, cookies=jar, proxy_url=None
    )


async def direct(identity, transport, candidate, dest, record):
    stage = time.perf_counter()
    query_params = params.content_detail_params(
        item_id=candidate["post_id"], profile=params.profile_for(identity.fingerprint)
    )
    query, _ = tiktok_sign.sign(
        list(query_params.items()),
        identity.fingerprint.user_agent,
        ms_token=tiktok_sign.pick_ms_token(identity.cookies),
    )
    response = await transport.request(
        identity,
        RequestSpec(
            url="https://www.tiktok.com/api/item/detail/?" + query,
            headers={"Referer": "https://www.tiktok.com/"},
            endpoint="tiktok.content_detail",
        ),
        timeout=30,
    )
    identity.cookies.update(response.set_cookies)
    record["api_status"] = response.status
    record["api_body_bytes"] = len(response.body)
    content = parser.parse_content(response.json(), fetched_at=datetime.now(UTC))
    record["metadata_seconds"] = round(time.perf_counter() - stage, 3)
    plan = build_plan(
        content.media.model_dump(mode="json"),
        Platform.TIKTOK,
        max_file_bytes=256 * 1024 * 1024,
        include_cover=False,
    )
    videos = [item for item in plan.items if item.kind == "video"]
    if not videos:
        raise RuntimeError("no_video_plan")
    dest.mkdir(parents=True, exist_ok=True)
    stage = time.perf_counter()
    attempts = []
    async with httpx.AsyncClient(timeout=30, follow_redirects=False, trust_env=False) as client:
        for mirror in videos[0].mirrors:
            url = mirror
            try:
                # Scope the anonymous session cookie on every redirect hop.
                for _ in range(8):
                    host = urlsplit(url).hostname or ""
                    headers = {
                        "User-Agent": identity.fingerprint.user_agent,
                        "Referer": "https://www.tiktok.com/",
                    }
                    if (
                        host == "tiktok.com" or host.endswith(".tiktok.com")
                    ) and identity.cookies.get("tt_chain_token"):
                        headers["Cookie"] = "tt_chain_token=" + identity.cookies["tt_chain_token"]
                    async with client.stream("GET", url, headers=headers) as response:
                        if response.is_redirect:
                            from urllib.parse import urljoin

                            url = urljoin(url, response.headers["location"])
                            if urlsplit(url).scheme != "https":
                                raise RuntimeError("non_https_redirect")
                            continue
                        attempts.append({"host": host, "status": response.status_code})
                        response.raise_for_status()
                        mime = response.headers.get("content-type", "").lower()
                        if not (
                            mime.startswith("video/") or mime.startswith("application/octet-stream")
                        ):
                            raise RuntimeError("invalid_media_type")
                        path = dest / "video.mp4"
                        partial = dest / "video.mp4.part"
                        size = 0
                        with partial.open("wb") as output:
                            async for chunk in response.aiter_bytes():
                                size += len(chunk)
                                if size > videos[0].max_bytes:
                                    raise RuntimeError("byte_limit")
                                output.write(chunk)
                        expected = response.headers.get("content-length")
                        if not size or (expected and size != int(expected)):
                            raise RuntimeError("incomplete_media")
                        partial.replace(path)
                        record["media_seconds"] = round(time.perf_counter() - stage, 3)
                        record["mirror_attempts"] = attempts
                        return [path]
                raise RuntimeError("redirect_limit")
            except (httpx.HTTPError, RuntimeError) as error:
                attempts.append({"host": urlsplit(url).hostname, "error": type(error).__name__})
    record["mirror_attempts"] = attempts
    raise RuntimeError("all_mirrors_failed")


async def run(args):
    out = Path(args.output).resolve()
    if (out / "results.json").exists():
        raise RuntimeError("Choose a new output directory; cached files invalidate timing")
    out.mkdir(parents=True, exist_ok=True)
    result = {
        "upstream_commit": subprocess.check_output(
            ["git", "-C", str(ROOT / "referral/Douyin_TikTok_Download_API"), "rev-parse", "HEAD"],
            text=True,
        ).strip(),
        "scope": (
            "TikTok; existing Savetik vs upstream core API/CDN prototype "
            "(Python transfer, no Go/DB/queue)"
        ),
        "timeout_seconds": 180,
        "started_at": datetime.now(UTC).isoformat(),
        "results": [],
    }
    profile = out / "chrome-profile"
    os.environ["CHROME_PROFILE_MODE"] = "original"
    old.PROFILE_DIR = str(profile)
    old.DEBUG_PORT = args.port
    old.DATA_DIR = str(out)
    profile.mkdir(exist_ok=True)
    chrome_log = (out / "chrome.log").open("w")
    proc = subprocess.Popen(
        [
            old.CHROME_BIN,
            f"--remote-debugging-port={args.port}",
            "--remote-debugging-address=127.0.0.1",
            f"--user-data-dir={profile}",
            "--no-first-run",
            "--no-default-browser-check",
            "--use-mock-keychain",
            args.profile,
        ],
        stdout=chrome_log,
        stderr=chrome_log,
    )
    cdp = None
    transport = WreqTransport()
    try:
        start = time.perf_counter()
        ws = old.wait_for_tiktok_tab(args.profile, args.port)
        cdp = old.CDPClient(ws)
        old.wait_for_dom(cdp)
        if args.urls:
            candidates = [
                {"url": u, "post_id": u.rstrip("/").split("/")[-1], "kind": "video"}
                for u in json.loads(Path(args.urls).read_text())
            ]
            time.sleep(8)
        else:
            candidates = old.scan_tiktok_profile_grid(cdp, args.profile, limit=5)
        result["browser_and_discovery_seconds"] = round(time.perf_counter() - start, 3)
        if len(candidates) != 5:
            raise RuntimeError(f"Need exactly five videos; discovered {len(candidates)}")
        result["candidates"] = [{"url": c["url"], "post_id": c["post_id"]} for c in candidates]
        identity = identity_from_browser(cdp)
        result["page_diagnostic"] = old.evaluate(
            cdp, "({title:document.title, text:document.body.innerText.slice(0,300)})"
        )
        if not identity.fingerprint.device_id:
            from dataclasses import replace

            response = await transport.request(
                identity, RequestSpec(url="https://www.tiktok.com/"), timeout=30
            )
            identity.cookies.update(response.set_cookies)
            identity.fingerprint = replace(
                identity.fingerprint, device_id=parser.read_device_id(response.text)
            )
        result["identity"] = {
            "browser_major": identity.fingerprint.browser_major,
            "has_device_id": bool(identity.fingerprint.device_id),
            "has_chain_token": bool(identity.cookies.get("tt_chain_token")),
            "has_ms_token": bool(identity.cookies.get("msToken")),
        }
        save(out / "results.json", result)
        print(
            json.dumps({"discovered": result["candidates"], "identity": result["identity"]}),
            flush=True,
        )
        settings = SimpleNamespace(timeout_seconds=180, debug=False, dry_run=False, wait_savetik=25)
        for index, candidate in enumerate(candidates):
            methods = (
                ["old_savetik", "new_api_cdn"] if index % 2 == 0 else ["new_api_cdn", "old_savetik"]
            )
            for method in methods:
                record = {"index": index + 1, "post_id": candidate["post_id"], "method": method}
                print(f"START {index + 1}/5 {method} {candidate['post_id']}", flush=True)
                start = time.perf_counter()
                try:
                    if method == "old_savetik":
                        with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink):
                            row = old._crawl_tiktok_video_in_session(
                                cdp,
                                args.profile,
                                candidate,
                                str(out / method),
                                args=settings,
                                skip_history=False,
                            )
                        files = [Path(p) for p in old.list_output_files(row["output_dir"])]
                    else:
                        files = await asyncio.wait_for(
                            direct(
                                identity,
                                transport,
                                candidate,
                                out / method / candidate["post_id"],
                                record,
                            ),
                            timeout=180,
                        )
                    record["elapsed_seconds"] = round(time.perf_counter() - start, 3)
                    record["files"] = [inspect_video(p) for p in files]
                    record["success"] = bool(record["files"]) and all(
                        f["valid"] for f in record["files"]
                    )
                except (Exception, old.VideoTimeoutError) as error:
                    record.update(
                        elapsed_seconds=round(time.perf_counter() - start, 3),
                        success=False,
                        error_type=type(error).__name__,
                    )
                    # Exception URLs may contain tokens; retain only safe codes.
                    if getattr(error, "code", None):
                        record["error_code"] = str(error.code)
                result["results"].append(record)
                save(out / "results.json", result)
                print(json.dumps(record), flush=True)
    finally:
        await transport.close()
        if cdp:
            cdp.close()
        old.terminate_browser_process(proc)
        chrome_log.close()


if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("--output", required=True)
    cli.add_argument("--profile", default="https://www.tiktok.com/@ai.so.easy")
    cli.add_argument("--port", type=int, default=9347)
    cli.add_argument("--urls", help="JSON array of exactly five video URLs")
    asyncio.run(run(cli.parse_args()))
