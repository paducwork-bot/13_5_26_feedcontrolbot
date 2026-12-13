#!/usr/bin/env python3

from __future__ import annotations

import argparse
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

RUNNER_ROOT = Path(__file__).resolve().parents[1]
if str(RUNNER_ROOT) not in sys.path:
    sys.path.insert(0, str(RUNNER_ROOT))

from feedcrawler.chrome import (  # noqa: E402
    DEFAULT_CHROME_BIN,
    DEFAULT_RUNTIME_TEMP_DIR,
    build_chrome_args,
    clean_stale_chrome_locks,
    terminate_browser_process,
)
from feedcrawler.config import runner_chrome_profile_dir  # noqa: E402

REPO_ROOT = RUNNER_ROOT.parents[1]
DEFAULT_PROFILE_DIR = str(runner_chrome_profile_dir())
DEFAULT_RUNTIME_ROOT = DEFAULT_RUNTIME_TEMP_DIR
DEFAULT_URL = "https://www.instagram.com/"


def load_env_file(path: Path) -> None:
    if not path.exists():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip("\"'")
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


def port_available(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind(("127.0.0.1", int(port)))
        except OSError:
            return False
    return True


def resolve_debug_port(value: str, default: int) -> int:
    raw_value = str(value or "").strip().lower()
    if raw_value in {"", "auto"}:
        port = int(default)
        while not port_available(port):
            port += 1
        return port
    return int(raw_value)


def copy_profile_to_temp(profile_dir: Path, runtime_root: Path) -> Path:
    runtime_root.mkdir(parents=True, exist_ok=True)
    runtime_profile = Path(
        tempfile.mkdtemp(prefix="chrome_profile_instagram_debug_", dir=str(runtime_root))
    )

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

    shutil.copytree(profile_dir, runtime_profile, dirs_exist_ok=True, ignore=ignore)
    return runtime_profile


def create_fresh_profile(runtime_root: Path) -> Path:
    runtime_root.mkdir(parents=True, exist_ok=True)
    return Path(tempfile.mkdtemp(prefix="chrome_profile_instagram_fresh_", dir=str(runtime_root)))


def devtools_ready(port: int) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=0.5):
            return True
    except Exception:
        return False


def wait_for_devtools(port: int, timeout_seconds: float = 10) -> bool:
    deadline = time.time() + timeout_seconds
    while time.time() < deadline:
        if devtools_ready(port):
            return True
        time.sleep(0.25)
    return False


def launch_chrome(args, chrome_args: list[str], log_path: Path):
    if args.launcher == "open":
        return subprocess.Popen(["open", "-na", "Google Chrome", "--args", *chrome_args])

    chrome_bin = Path(args.chrome_bin).expanduser()
    if not chrome_bin.exists():
        return subprocess.Popen(["open", "-na", "Google Chrome", "--args", *chrome_args])

    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("ab") as log_file:
        return subprocess.Popen(
            [str(chrome_bin), *chrome_args],
            stdout=log_file,
            stderr=log_file,
            start_new_session=True,
        )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Open a visible Chrome window for Instagram login/debug."
    )
    parser.add_argument(
        "--url",
        default=os.environ.get("SOCIAL_PROFILE_URL", "").strip() or DEFAULT_URL,
        help="URL to open.",
    )
    parser.add_argument(
        "--profile-dir",
        default=os.environ.get("CHROME_PROFILE_DIR", DEFAULT_PROFILE_DIR),
        help="Chrome profile directory.",
    )
    parser.add_argument(
        "--profile-mode",
        choices=("original", "copy", "fresh"),
        default="original",
        help="Use the original profile, a copied profile, or a fresh temp profile.",
    )
    parser.add_argument(
        "--debug-port",
        default=os.environ.get("INSTAGRAM_DEBUG_OPEN_PORT", "auto"),
        help="Chrome DevTools port for this debug window. Use auto to avoid collisions.",
    )
    parser.add_argument(
        "--launcher",
        choices=("direct", "open"),
        default="direct",
        help="Use Chrome binary directly or macOS open -na.",
    )
    parser.add_argument(
        "--chrome-bin",
        default=os.environ.get("CHROME_BIN", DEFAULT_CHROME_BIN),
        help="Chrome binary path.",
    )
    parser.add_argument(
        "--runtime-root",
        default=os.environ.get("CHROME_RUNTIME_TEMP_DIR", DEFAULT_RUNTIME_ROOT),
        help="Temp root used for copy/fresh profile modes.",
    )
    parser.add_argument(
        "--wait",
        action="store_true",
        help="Keep this script running until Enter is pressed, then close Chrome.",
    )
    parser.add_argument(
        "--new-window",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Ask Chrome to open the URL in a new window.",
    )
    parser.add_argument(
        "--devtools-timeout",
        default=10,
        type=float,
        help="Seconds to wait for the DevTools port after launch.",
    )
    return parser


def main() -> int:
    load_env_file(RUNNER_ROOT / ".env")
    args = build_parser().parse_args()

    profile_dir = Path(args.profile_dir).expanduser()
    runtime_root = Path(args.runtime_root).expanduser()
    cleanup_profile = None

    if args.profile_mode == "original":
        user_data_dir = profile_dir
        user_data_dir.mkdir(parents=True, exist_ok=True)
        clean_stale_chrome_locks(user_data_dir)
    elif args.profile_mode == "copy":
        user_data_dir = copy_profile_to_temp(profile_dir, runtime_root)
        cleanup_profile = user_data_dir
    else:
        user_data_dir = create_fresh_profile(runtime_root)
        cleanup_profile = user_data_dir

    debug_port = resolve_debug_port(args.debug_port, 9333)
    chrome_args = build_chrome_args(
        user_data_dir,
        debug_port,
        args.url,
        new_window=bool(args.new_window),
    )

    log_path = runtime_root / f"debug_open_chrome_{debug_port}.log"
    process = launch_chrome(args, chrome_args, log_path)

    print(f"Opened Chrome pid={process.pid}")
    print(f"profile_mode={args.profile_mode}")
    print(f"user_data_dir={user_data_dir}")
    print(f"debug_port={debug_port}")
    print(f"launcher={args.launcher}")
    print(f"new_window={bool(args.new_window)}")
    print(f"url={args.url}")
    print(f"log_path={log_path}")

    if not args.wait:
        ready = wait_for_devtools(debug_port, timeout_seconds=args.devtools_timeout)
        print(f"devtools_ready={ready}")
        print("Leaving Chrome open for manual inspection.")
        if cleanup_profile:
            print(f"Temp profile kept for this Chrome session: {cleanup_profile}")
        return 0

    try:
        input("Press Enter to close this Chrome debug window...")
    finally:
        terminate_browser_process(process, debug_port=debug_port)
        if cleanup_profile:
            shutil.rmtree(cleanup_profile, ignore_errors=True)
            print(f"Removed temp profile: {cleanup_profile}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
