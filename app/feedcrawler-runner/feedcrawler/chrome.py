from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from feedcrawler.config import ensure_chrome_profile_dir, use_runtime_chrome_profile


DEFAULT_CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
DEFAULT_RUNTIME_TEMP_DIR = "/Volumes/WD_BLACK/System/Temp"
PROFILE_COPY_IGNORED_NAMES = {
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


def terminate_browser_process(browser_process) -> None:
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


def cleanup_runtime_profile(runtime_profile: str | os.PathLike[str] | None, runtime_temp_dir: str) -> None:
    if not runtime_profile:
        return
    abs_profile = os.path.abspath(runtime_profile)
    temp_root = os.path.abspath(runtime_temp_dir)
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


def copy_profile_to_temp(
    profile_dir: str | os.PathLike[str],
    runtime_temp_dir: str,
    prefix: str = "chrome_profile_runtime_",
    message: str = "Dang copy Chrome profile sang folder tam de tranh bi khoa profile...",
) -> str:
    source_profile = ensure_chrome_profile_dir(profile_dir)
    os.makedirs(runtime_temp_dir, exist_ok=True)
    runtime_profile = tempfile.mkdtemp(prefix=prefix, dir=runtime_temp_dir)

    def ignore(_directory, names):
        return [
            name
            for name in names
            if name in PROFILE_COPY_IGNORED_NAMES or name.startswith("Singleton")
        ]

    print(message)
    shutil.copytree(source_profile, runtime_profile, dirs_exist_ok=True, ignore=ignore)
    return runtime_profile


def open_chrome(
    target_url: str,
    debug_port: int,
    profile_dir: str | os.PathLike[str],
    chrome_bin: str = DEFAULT_CHROME_BIN,
    runtime_temp_dir: str = DEFAULT_RUNTIME_TEMP_DIR,
    runtime_profile_prefix: str = "chrome_profile_runtime_",
) -> tuple[str | None, subprocess.Popen]:
    profile_path = str(ensure_chrome_profile_dir(profile_dir))
    use_runtime_profile = use_runtime_chrome_profile()
    runtime_profile = (
        copy_profile_to_temp(profile_path, runtime_temp_dir, prefix=runtime_profile_prefix)
        if use_runtime_profile
        else None
    )
    user_data_dir = runtime_profile if use_runtime_profile else profile_path
    chrome_args = [
        f"--remote-debugging-port={int(debug_port)}",
        "--remote-debugging-address=127.0.0.1",
        "--profile-directory=Default",
        "--use-mock-keychain",
        "--no-first-run",
        "--no-default-browser-check",
        f"--user-data-dir={user_data_dir}",
        target_url,
    ]

    if Path(chrome_bin).exists():
        browser_process = subprocess.Popen([chrome_bin, *chrome_args])
    else:
        browser_process = subprocess.Popen(["open", "-na", "Google Chrome", "--args", *chrome_args])
    return runtime_profile, browser_process
