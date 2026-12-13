"""Read one platform's cookies from the authorized runner profile into memory."""

from __future__ import annotations

import json
import socket
import subprocess
import sys
import time
from pathlib import Path
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "app/feedcrawler-runner"))

from feedcrawler.cdp import CDPClient  # noqa: E402
from feedcrawler.chrome import DEFAULT_CHROME_BIN  # noqa: E402
from feedcrawler.config import runner_chrome_profile_dir  # noqa: E402

PROFILE = runner_chrome_profile_dir()


def read_session(url, cookie_urls, port=9359):
    with socket.socket() as check:
        check.bind(("127.0.0.1", port))
    process = subprocess.Popen(
        [
            DEFAULT_CHROME_BIN,
            f"--user-data-dir={PROFILE}",
            "--profile-directory=Default",
            f"--remote-debugging-port={port}",
            "--remote-debugging-address=127.0.0.1",
            "--use-mock-keychain",
            "--no-first-run",
            "--no-default-browser-check",
            url,
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    browser = page = None
    try:
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                with urlopen(f"http://127.0.0.1:{port}/json/version", timeout=1) as response:
                    version = json.load(response)
                browser = CDPClient(version["webSocketDebuggerUrl"], timeout=10)
                break
            except (OSError, ValueError):
                time.sleep(0.5)
        if browser is None:
            raise RuntimeError("saved_profile_browser_unavailable")
        created = browser.call("Target.createTarget", {"url": url})
        time.sleep(8)
        with urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2) as response:
            tabs = json.load(response)
        tab = next(t for t in tabs if t["id"] == created["targetId"])
        page = CDPClient(tab["webSocketDebuggerUrl"], timeout=10)
        cookies = page.call("Network.getCookies", {"urls": cookie_urls})["cookies"]
        ua = page.call(
            "Runtime.evaluate",
            {
                "expression": "navigator.userAgent",
                "returnByValue": True,
            },
        )["result"]["value"]
        return cookies, ua
    finally:
        if page:
            page.close()
        if browser:
            try:
                browser.call("Browser.close")
            except (RuntimeError, OSError):
                pass
            browser.close()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.terminate()
            process.wait(timeout=10)


def install_cookies(client, cookies):
    for cookie in cookies:
        client.cookies.set(
            cookie["name"], cookie["value"], domain=cookie["domain"], path=cookie.get("path", "/")
        )
