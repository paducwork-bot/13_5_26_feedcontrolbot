#!/usr/bin/env python3

import argparse
import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

from feedcrawler.cdp import CDPClient
from feedcrawler.chrome import (
    DEFAULT_RUNTIME_TEMP_DIR,
    build_chrome_args,
    terminate_browser_process,
)

SCRIPT_DIR = Path(__file__).resolve().parent
PROJECT_DIR = SCRIPT_DIR.parent
REPO_ROOT = PROJECT_DIR.parents[1]
CHROME_RUNTIME_TEMP_DIR = Path(
    os.environ.get("CHROME_RUNTIME_TEMP_DIR") or DEFAULT_RUNTIME_TEMP_DIR
)
DEFAULT_BOT_URL = os.environ.get("TELEGRAM_WEB_BOT_URL", "https://web.telegram.org/k/")


def load_env_file(path: Path) -> None:
    if not path.exists():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
            value = value[1:-1]
        if key and key not in os.environ:
            os.environ[key] = value


def env_int(name: str, default: int) -> int:
    raw_value = os.environ.get(name, "").strip()
    if not raw_value:
        return default
    try:
        return int(raw_value)
    except ValueError:
        return default


if "unittest" not in sys.modules:
    load_env_file(PROJECT_DIR / ".env")

CHROME_BIN = os.environ.get(
    "CHROME_BIN", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
)
CHROME_PROFILE_DIR = Path(
    os.environ.get("CHROME_PROFILE_DIR", PROJECT_DIR / ".chrome-feedcontrol-profile")
).expanduser()
if not CHROME_PROFILE_DIR.is_absolute():
    CHROME_PROFILE_DIR = REPO_ROOT / CHROME_PROFILE_DIR
CHROME_DEBUG_PORT = env_int("CHROME_DEBUG_PORT", 9222)


def copy_profile_to_temp() -> Path:
    CHROME_PROFILE_DIR.mkdir(parents=True, exist_ok=True)
    CHROME_RUNTIME_TEMP_DIR.mkdir(parents=True, exist_ok=True)
    runtime_profile = Path(
        tempfile.mkdtemp(prefix="telegram_debug_profile_", dir=CHROME_RUNTIME_TEMP_DIR)
    )

    ignored_names = {
        "BrowserMetrics",
        "Cache",
        "Code Cache",
        "Crashpad",
        "DevToolsActivePort",
        "GPUCache",
        "GrShaderCache",
        "RunningChromeVersion",
        "ShaderCache",
        "SingletonCookie",
        "SingletonLock",
        "SingletonSocket",
        "lockfile",
    }

    def ignore(_directory, names):
        return [name for name in names if name in ignored_names or name.startswith("Singleton")]

    print(f"Copy Chrome profile -> {runtime_profile}")
    shutil.copytree(CHROME_PROFILE_DIR, runtime_profile, dirs_exist_ok=True, ignore=ignore)
    return runtime_profile


def get_json(url: str, timeout=2):
    with urllib.request.urlopen(url, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def launch_chrome(runtime_profile: Path, url: str):
    args = [
        CHROME_BIN,
        *build_chrome_args(runtime_profile, CHROME_DEBUG_PORT, url),
    ]
    return subprocess.Popen(args)


def wait_for_telegram_tab() -> str:
    deadline = time.time() + 45
    list_url = f"http://127.0.0.1:{CHROME_DEBUG_PORT}/json/list"
    last_error = None
    while time.time() < deadline:
        try:
            pages = get_json(list_url)
            for page in pages:
                if "web.telegram.org" in page.get("url", ""):
                    return page["webSocketDebuggerUrl"]
        except (urllib.error.URLError, TimeoutError, ConnectionError) as error:
            last_error = error
        time.sleep(1)
    raise TimeoutError(f"Could not connect to Chrome debug port {CHROME_DEBUG_PORT}: {last_error}")


def wait_for_telegram_ready(cdp: CDPClient) -> None:
    script = """
(() => {
  const text = document.body?.innerText || '';
  const input = document.querySelector(
    '[contenteditable="true"], div.input-message-input, div[role="textbox"]'
  );
  return {
    readyState: document.readyState,
    hasInput: Boolean(input),
    text: text.slice(0, 1000)
  };
})()
"""
    deadline = time.time() + 90
    last_state = {}
    while time.time() < deadline:
        result = cdp.call("Runtime.evaluate", {"expression": script, "returnByValue": True})
        last_state = result.get("result", {}).get("value", {})
        if last_state.get("hasInput"):
            return
        time.sleep(2)
    raise TimeoutError(f"Telegram Web is not ready or not logged in. State={last_state}")


def wait_for_page_loaded(cdp: CDPClient) -> None:
    deadline = time.time() + 60
    last_state = {}
    script = """
(() => ({
  readyState: document.readyState,
  textLength: (document.body?.innerText || '').length,
  text: (document.body?.innerText || '').slice(0, 1000)
}))()
"""
    while time.time() < deadline:
        result = cdp.call("Runtime.evaluate", {"expression": script, "returnByValue": True})
        last_state = result.get("result", {}).get("value", {})
        if (
            last_state.get("readyState") == "complete"
            and int(last_state.get("textLength") or 0) > 20
        ):
            return
        time.sleep(1)
    raise TimeoutError(f"Telegram Web did not finish loading content. State={last_state}")


def send_telegram_web_message(cdp: CDPClient, command: str) -> None:
    script = f"""
(() => {{
  const command = {json.dumps(command)};
  const selectors = [
    '[contenteditable="true"][role="textbox"]',
    'div.input-message-input[contenteditable="true"]',
    'div[contenteditable="true"]'
  ];
  const input = selectors.map(selector => document.querySelector(selector)).find(Boolean);
  if (!input) {{
    return {{
      ok: false,
      error: 'composer not found',
      text: (document.body?.innerText || '').slice(0, 3000)
    }};
  }}
  input.scrollIntoView({{block: 'center'}});
  const rect = input.getBoundingClientRect();
  return {{
    ok: true,
    x: Math.round(rect.left + rect.width / 2),
    y: Math.round(rect.top + rect.height / 2),
    width: Math.round(rect.width),
    height: Math.round(rect.height)
  }};
}})()
"""
    result = cdp.call("Runtime.evaluate", {"expression": script, "returnByValue": True})
    payload = result.get("result", {}).get("value", {})
    if not payload.get("ok"):
        raise RuntimeError(payload)

    x = int(payload["x"])
    y = int(payload["y"])
    cdp.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y})
    cdp.call(
        "Input.dispatchMouseEvent",
        {"type": "mousePressed", "x": x, "y": y, "button": "left", "clickCount": 1},
    )
    cdp.call(
        "Input.dispatchMouseEvent",
        {"type": "mouseReleased", "x": x, "y": y, "button": "left", "clickCount": 1},
    )
    time.sleep(0.5)
    cdp.call("Input.insertText", {"text": command})
    time.sleep(0.5)
    cdp.call(
        "Input.dispatchKeyEvent",
        {"type": "rawKeyDown", "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13},
    )
    cdp.call(
        "Input.dispatchKeyEvent",
        {"type": "keyUp", "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13},
    )


def dump_page_debug(cdp: CDPClient, output_path: Path) -> None:
    script = """
(() => ({
  url: location.href,
  title: document.title,
  text: (document.body?.innerText || '').slice(0, 20000),
  inputs: Array.from(
    document.querySelectorAll('[contenteditable="true"], div[role="textbox"], textarea, input')
  )
    .map((node, index) => ({
      index,
      tag: node.tagName,
      className: node.className,
      role: node.getAttribute('role'),
      text: node.innerText || node.value || ''
    })).slice(0, 20)
}))()
"""
    result = cdp.call("Runtime.evaluate", {"expression": script, "returnByValue": True})
    payload = result.get("result", {}).get("value", {})
    output_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Wrote debug dump: {output_path}")


def capture_screenshot(cdp: CDPClient, output_path: Path) -> None:
    cdp.call("Page.enable")
    result = cdp.call("Page.captureScreenshot", {"format": "png", "captureBeyondViewport": True})
    data = result.get("data", "")
    if not data:
        raise RuntimeError("Chrome did not return screenshot data")
    output_path.write_bytes(base64.b64decode(data))
    print(f"Wrote screenshot: {output_path}")


def cleanup(process, runtime_profile: Path, keep_profile: bool) -> None:
    terminate_browser_process(process, debug_port=CHROME_DEBUG_PORT)
    if keep_profile:
        print(f"Keeping runtime profile: {runtime_profile}")
        return
    try:
        shutil.rmtree(runtime_profile)
    except FileNotFoundError:
        pass


def build_parser():
    parser = argparse.ArgumentParser(description="Debug Telegram Web automation via Chrome CDP")
    parser.add_argument("--url", default=DEFAULT_BOT_URL, help="Telegram Web chat URL")
    parser.add_argument(
        "--command",
        default="/list_links",
        help="Command/message to send from logged-in Telegram Web account",
    )
    parser.add_argument(
        "--wait-after-send", type=int, default=8, help="Seconds to wait before dumping page debug"
    )
    parser.add_argument(
        "--keep-profile",
        action="store_true",
        help="Keep copied runtime Chrome profile for inspection",
    )
    parser.add_argument(
        "--dump-only",
        action="store_true",
        help="Open Telegram Web and dump debug without sending a message",
    )
    parser.add_argument(
        "--debug-output",
        default=str(PROJECT_DIR / "telegram_web_debug.json"),
        help="Path for dumped Telegram Web debug JSON",
    )
    parser.add_argument(
        "--screenshot-output", default="", help="Optional PNG screenshot output path"
    )
    return parser


def main() -> int:
    args = build_parser().parse_args()
    runtime_profile = copy_profile_to_temp()
    process = None
    cdp = None
    try:
        process = launch_chrome(runtime_profile, args.url)
        websocket_url = wait_for_telegram_tab()
        cdp = CDPClient(websocket_url)
        if args.dump_only:
            wait_for_page_loaded(cdp)
            time.sleep(max(0, args.wait_after_send))
        else:
            wait_for_telegram_ready(cdp)
            print(f"Sending Telegram Web command: {args.command}")
            send_telegram_web_message(cdp, args.command)
            time.sleep(max(0, args.wait_after_send))
        if args.screenshot_output:
            capture_screenshot(cdp, Path(args.screenshot_output))
        dump_page_debug(cdp, Path(args.debug_output))
        return 0
    finally:
        if cdp:
            cdp.close()
        cleanup(process, runtime_profile, args.keep_profile)


if __name__ == "__main__":
    raise SystemExit(main())
