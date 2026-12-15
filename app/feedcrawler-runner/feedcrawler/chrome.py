from __future__ import annotations

import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

from feedcrawler.cdp import CDPClient
from feedcrawler.config import ensure_chrome_profile_dir, use_runtime_chrome_profile

DEFAULT_CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
DEFAULT_RUNTIME_TEMP_DIR = os.environ.get("CHROME_RUNTIME_TEMP_DIR") or tempfile.gettempdir()
DEFAULT_PROFILE_DIRECTORY = "Default"
DEFAULT_GRACEFUL_CLOSE_TIMEOUT = 15.0
DEFAULT_TERMINATE_TIMEOUT = 10.0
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
_DEBUG_PORT_PATTERN = re.compile(r"--remote-debugging-port=(\d+)")
_USER_DATA_DIR_PREFIX = "--user-data-dir="
_PROFILE_DIR_PREFIX = "--profile-directory="
_SINGLETON_LOCK_FILES = (
    "SingletonLock",
    "SingletonSocket",
    "SingletonCookie",
    "RunningChromeVersion",
    "DevToolsActivePort",
)


def build_chrome_args(
    user_data_dir: str | os.PathLike[str],
    debug_port: int,
    target_url: str | None = None,
    *,
    profile_directory: str = DEFAULT_PROFILE_DIRECTORY,
    new_window: bool = False,
    use_mock_keychain: bool = True,
) -> list[str]:
    args = [
        f"--user-data-dir={os.path.abspath(os.fspath(user_data_dir))}",
        f"--profile-directory={profile_directory}",
        "--remote-debugging-address=127.0.0.1",
        f"--remote-debugging-port={int(debug_port)}",
    ]
    if use_mock_keychain:
        args.append("--use-mock-keychain")
    args.extend(
        [
            "--no-first-run",
            "--no-default-browser-check",
        ]
    )
    if new_window:
        args.append("--new-window")
    if target_url:
        args.append(target_url)
    return args


def _extract_debug_port_from_text(text: str) -> int | None:
    match = _DEBUG_PORT_PATTERN.search(text or "")
    if not match:
        return None
    try:
        port = int(match.group(1))
    except ValueError:
        return None
    return port if port > 0 else None


def _extract_debug_port_from_args(args: object) -> int | None:
    if isinstance(args, (list, tuple)):
        for part in args:
            port = _extract_debug_port_from_text(str(part))
            if port is not None:
                return port
        return None
    if isinstance(args, str):
        return _extract_debug_port_from_text(args)
    return None


def _extract_flag_from_args(args: object, prefix: str) -> str | None:
    if isinstance(args, (list, tuple)):
        for part in args:
            text = str(part)
            if text.startswith(prefix):
                val = text[len(prefix) :].strip()
                if val:
                    return val
        return None
    if isinstance(args, str):
        idx = args.find(prefix)
        if idx != -1:
            tail = args[idx + len(prefix) :]
            val = tail.split(None, 1)[0].strip()
            if val:
                return val
    return None


def _command_matches_profile_dir(command: str, profile_path: str) -> bool:
    needle = f"--user-data-dir={profile_path}"
    start = 0
    while True:
        index = command.find(needle, start)
        if index == -1:
            return False
        end = index + len(needle)
        if end == len(command) or command[end].isspace():
            return True
        start = end


def _is_helper_process_command(command: str) -> bool:
    return "--type=" in (command or "")


def chrome_profile_processes(
    profile_dir: str | os.PathLike[str],
    *,
    include_helpers: bool = False,
) -> list[dict]:
    profile_path = str(Path(profile_dir).expanduser().resolve())
    try:
        completed = subprocess.run(
            ["/bin/ps", "-axo", "pid,command"],
            text=True,
            capture_output=True,
            check=True,
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return []

    processes: list[dict] = []
    for raw_line in completed.stdout.splitlines()[1:]:
        line = raw_line.strip()
        if not line:
            continue
        pid_text, _, command = line.partition(" ")
        command = command.strip()
        if not _command_matches_profile_dir(command, profile_path):
            continue
        if not include_helpers and _is_helper_process_command(command):
            continue
        try:
            pid = int(pid_text)
        except ValueError:
            continue
        processes.append(
            {
                "pid": pid,
                "command": command[:500],
                "debug_port": _extract_debug_port_from_text(command),
            }
        )
    return processes


def devtools_version_info(debug_port: int, timeout: float = 2.0) -> dict | None:
    url = f"http://127.0.0.1:{int(debug_port)}/json/version"
    try:
        with urllib.request.urlopen(url, timeout=timeout) as response:
            payload = json.loads(response.read().decode("utf-8"))
        return payload if isinstance(payload, dict) else None
    except (OSError, ValueError, urllib.error.URLError):
        return None


def _devtools_active_port(profile_dir: str | os.PathLike[str]) -> int | None:
    active_port_file = Path(profile_dir).expanduser() / "DevToolsActivePort"
    try:
        first_line = active_port_file.read_text(encoding="utf-8").splitlines()[0].strip()
        port = int(first_line)
        return port if port > 0 else None
    except (OSError, IndexError, ValueError):
        return None


def find_running_chrome_devtools(
    profile_dir: str | os.PathLike[str],
    fallback_ports: list[int] | tuple[int, ...] = (),
) -> tuple[int, str] | None:
    main_processes = chrome_profile_processes(profile_dir, include_helpers=False)
    if not main_processes:
        return None

    candidates: list[int] = []
    for proc in main_processes:
        port = proc.get("debug_port")
        if isinstance(port, int) and port > 0 and port not in candidates:
            candidates.append(port)
    active_port = _devtools_active_port(profile_dir)
    if active_port and not candidates:
        candidates.append(active_port)

    for port in candidates:
        info = devtools_version_info(port, timeout=1.5)
        ws_url = str((info or {}).get("webSocketDebuggerUrl") or "")
        if ws_url:
            return port, ws_url
    return None


def _chrome_state_root() -> Path | None:
    state_root = os.environ.get("SF_CHROME_STATE_DIR", "").strip()
    if state_root:
        return Path(state_root).expanduser()
    wd_temp = Path("/Volumes/WD_BLACK/System/Temp")
    if wd_temp.is_dir():
        return wd_temp / "sf-chrome-state"
    return None


def _has_other_process_chrome_lease(debug_port: int | None = None) -> bool:
    """Check whether another live process holds a Chrome lease on this port."""
    base = _chrome_state_root()
    if base is None:
        return False
    leases_root = base / "leases"
    if not leases_root.is_dir():
        return False
    my_pid = os.getpid()
    try:
        for lease_file in leases_root.glob("*/lease-*.json"):
            try:
                data = json.loads(lease_file.read_text(encoding="utf-8"))
                if not isinstance(data, dict):
                    continue
                pid = int(data.get("pid") or -1)
                lease_port = data.get("debug_port")
                if lease_port is not None:
                    lease_port = int(lease_port)
            except (OSError, TypeError, ValueError):
                continue
            if debug_port and lease_port is not None and int(lease_port) != int(debug_port):
                continue
            if pid > 0 and pid != my_pid and _pid_is_alive(pid):
                return True
    except OSError:
        return False
    return False


def register_chrome_lease(
    profile_dir: str | os.PathLike[str],
    debug_port: int | None,
    *,
    project: str = "feedcontrolbot",
    task: str = "",
    launched_browser: bool = False,
) -> Path | None:
    """Register a Chrome lease shared across projects."""
    base = _chrome_state_root()
    if base is None:
        return None
    profile_name = Path(profile_dir).expanduser().resolve().name or "shared"
    safe_profile = re.sub(r"[^A-Za-z0-9_-]+", "_", profile_name)
    session_id = f"fc-{uuid.uuid4().hex[:10]}"
    leases_dir = base / "leases" / safe_profile
    lease_path = leases_dir / f"lease-{session_id}.json"
    payload = {
        "session_id": session_id,
        "pid": os.getpid(),
        "profile": profile_name,
        "debug_port": int(debug_port) if debug_port else None,
        "project": project,
        "task": task,
        "window_id": None,
        "target_id": "",
        "launched_browser": bool(launched_browser),
        "keep_open": False,
        "created_at": round(time.time(), 3),
    }
    try:
        leases_dir.mkdir(parents=True, exist_ok=True)
        tmp = leases_dir / f".{lease_path.name}.tmp.{os.getpid()}.{time.time_ns()}"
        tmp.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
        os.replace(tmp, lease_path)
        return lease_path
    except OSError:
        return None


def release_chrome_lease(lease_path: Path | None) -> None:
    """Remove a previously registered SoftwareFactory Chrome lease file."""
    if lease_path is None:
        return
    try:
        lease_path.unlink(missing_ok=True)
    except OSError:
        pass


def open_cdp_tab(
    debug_port: int,
    target_url: str,
    timeout: float = 15.0,
    *,
    new_window: bool | None = None,
) -> tuple[str, str]:
    info = devtools_version_info(debug_port, timeout=min(timeout, 3.0))
    browser_ws = str((info or {}).get("webSocketDebuggerUrl") or "")
    want_new_window = (
        _has_other_process_chrome_lease(debug_port) if new_window is None else bool(new_window)
    )
    target_id = ""
    if browser_ws:
        cdp = CDPClient(browser_ws, timeout=int(max(5, timeout)))
        try:
            params: dict[str, object] = {"url": target_url}
            if want_new_window:
                params["newWindow"] = True
            try:
                created = cdp.call("Target.createTarget", params) or {}
            except Exception:
                created = {}
            target_id = str(created.get("targetId") or "")
            if not target_id and want_new_window:
                created = cdp.call("Target.createTarget", {"url": target_url}) or {}
                target_id = str(created.get("targetId") or "")
        finally:
            cdp.close()

    if not target_id:
        encoded = urllib.parse.quote(target_url, safe="")
        endpoint = f"http://127.0.0.1:{int(debug_port)}/json/new?{encoded}"
        request = urllib.request.Request(endpoint, method="PUT")
        with urllib.request.urlopen(request, timeout=5) as response:
            created = json.loads(response.read().decode("utf-8"))
        target_id = str(created.get("id") or "")
        ws_url = str(created.get("webSocketDebuggerUrl") or "")
        if target_id and ws_url:
            return target_id, ws_url

    if not target_id:
        raise RuntimeError(f"Could not create Chrome CDP tab on port {debug_port}")

    deadline = time.monotonic() + timeout
    list_url = f"http://127.0.0.1:{int(debug_port)}/json/list"
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(list_url, timeout=2) as response:
                tabs = json.load(response)
            for tab in tabs:
                if tab.get("id") == target_id and tab.get("webSocketDebuggerUrl"):
                    return target_id, str(tab["webSocketDebuggerUrl"])
        except (OSError, ValueError, urllib.error.URLError):
            pass
        time.sleep(0.25)
    raise TimeoutError(f"Timed out waiting for CDP tab {target_id} on port {debug_port}")


def close_cdp_tab(debug_port: int, target_id: str, timeout: float = 5.0) -> bool:
    if not target_id:
        return False
    info = devtools_version_info(debug_port, timeout=min(timeout, 2.0))
    browser_ws = str((info or {}).get("webSocketDebuggerUrl") or "")
    if browser_ws:
        try:
            cdp = CDPClient(browser_ws, timeout=int(max(2, timeout)))
            try:
                cdp.call("Target.closeTarget", {"targetId": target_id})
                return True
            finally:
                cdp.close()
        except Exception:
            pass
    try:
        encoded = urllib.parse.quote(target_id, safe="")
        endpoint = f"http://127.0.0.1:{int(debug_port)}/json/close/{encoded}"
        with urllib.request.urlopen(endpoint, timeout=2):
            return True
    except Exception:
        return False


def graceful_close_chrome_via_cdp(debug_port: int, timeout: float = 5.0) -> bool:
    info = devtools_version_info(debug_port, timeout=min(timeout, 3.0))
    browser_ws = str((info or {}).get("webSocketDebuggerUrl") or "")
    if not browser_ws:
        return False
    cdp = None
    try:
        cdp = CDPClient(browser_ws, timeout=int(max(2, timeout)))
        try:
            cdp.call("Browser.close")
        except Exception:
            # Chrome frequently closes the DevTools socket as Browser.close begins shutdown.
            pass
        return True
    except Exception:
        return False
    finally:
        if cdp is not None:
            try:
                cdp.close()
            except Exception:
                pass


def _terminate_macos_app(pid: int, timeout: float = 5.0) -> bool:
    """Ask a macOS Chrome/Chromium instance to quit cleanly via AppKit (equivalent to Cmd+Q)."""
    if sys.platform != "darwin":
        return False
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    jxa = (
        'ObjC.import("AppKit");'
        f"var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier({pid});"
        'var bid = app && app.bundleIdentifier ? ObjC.unwrap(app.bundleIdentifier) : "";'
        'var name = app && app.localizedName ? ObjC.unwrap(app.localizedName) : "";'
        "var isChrome = /chrome|chromium/i.test(bid) || /chrome|chromium/i.test(name);"
        "(app && isChrome) ? app.terminate : false;"
    )
    try:
        res = subprocess.run(
            ["osascript", "-l", "JavaScript", "-e", jxa],
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        return res.returncode == 0 and res.stdout.strip().lower() == "true"
    except (OSError, subprocess.SubprocessError):
        return False


def _wait_for_helper_processes_exit(
    profile_dir: str | os.PathLike[str],
    timeout: float = 3.0,
    poll_interval: float = 0.15,
) -> bool:
    """Passively wait for helper processes (NetworkService/StorageService) to finish flushing."""
    profile_path = Path(profile_dir).expanduser()
    if not profile_path.is_dir():
        return True
    deadline = time.monotonic() + max(0.0, float(timeout))
    while time.monotonic() < deadline:
        if not chrome_profile_processes(profile_path, include_helpers=True):
            return True
        time.sleep(poll_interval)
    return not chrome_profile_processes(profile_path, include_helpers=True)


def _normalize_clean_exit_preferences(
    profile_dir: str | os.PathLike[str],
    profile_directory: str = DEFAULT_PROFILE_DIRECTORY,
) -> bool:
    """Clear Chromium sticky-crash `profile.exit_type` ONLY after a verified graceful exit."""
    profile_path = Path(profile_dir).expanduser()
    prefs_path = profile_path / (profile_directory or DEFAULT_PROFILE_DIRECTORY) / "Preferences"
    if not prefs_path.is_file() or prefs_path.is_symlink():
        return False
    if chrome_profile_processes(profile_path, include_helpers=False):
        return False
    try:
        st = prefs_path.stat()
        orig_mode = (st.st_mode & 0o777) or 0o600
        data = json.loads(prefs_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    if not isinstance(data, dict):
        return False
    prof = data.get("profile")
    if not isinstance(prof, dict):
        return False

    changed = False
    if prof.get("exit_type") in ("Crashed", "SessionEnded"):
        prof["exit_type"] = "Normal"
        changed = True
    if prof.get("exited_cleanly") is False:
        prof["exited_cleanly"] = True
        changed = True
    if not changed:
        return False

    tmp_path = prefs_path.parent / f".Preferences.fc_tmp.{os.getpid()}.{time.time_ns()}"
    try:
        encoded = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, orig_mode)
        try:
            with os.fdopen(fd, "wb") as fh:
                fh.write(encoded)
                fh.flush()
                os.fsync(fh.fileno())
        except Exception:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
            raise
        os.chmod(tmp_path, orig_mode)
        os.replace(tmp_path, prefs_path)
        return True
    except OSError:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        return False


def _pid_is_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _wait_for_pids_exit(pids: list[int], timeout: float) -> bool:
    deadline = time.monotonic() + max(0.0, timeout)
    while time.monotonic() < deadline:
        if not any(_pid_is_alive(pid) for pid in pids):
            return True
        time.sleep(0.2)
    return not any(_pid_is_alive(pid) for pid in pids)


def clean_stale_chrome_locks(profile_dir: str | os.PathLike[str]) -> list[str]:
    profile_path = Path(profile_dir).expanduser().resolve()
    if not profile_path.exists():
        return []
    if chrome_profile_processes(profile_path, include_helpers=False):
        return []

    lock_path = profile_path / "SingletonLock"
    if lock_path.is_symlink():
        try:
            target = os.readlink(lock_path)
            host_part, _, pid_text = target.rpartition("-")
            lock_pid = int(pid_text)
        except (OSError, ValueError):
            host_part = ""
            lock_pid = 0
        if (
            lock_pid > 0
            and (not host_part or host_part == socket.gethostname())
            and _pid_is_alive(lock_pid)
        ):
            return []

    removed: list[str] = []
    for name in _SINGLETON_LOCK_FILES:
        candidate = profile_path / name
        if candidate.is_symlink() or candidate.exists():
            try:
                candidate.unlink()
                removed.append(name)
            except OSError:
                pass
    return removed


def terminate_browser_process(
    browser_process,
    debug_port: int | None = None,
    graceful_timeout: float = DEFAULT_GRACEFUL_CLOSE_TIMEOUT,
) -> None:
    if browser_process is None:
        return
    try:
        if browser_process.poll() is not None:
            return
    except Exception:
        pass

    proc_args = getattr(browser_process, "args", None)
    profile_dir = _extract_flag_from_args(proc_args, _USER_DATA_DIR_PREFIX)
    profile_directory = (
        _extract_flag_from_args(proc_args, _PROFILE_DIR_PREFIX) or DEFAULT_PROFILE_DIRECTORY
    )

    candidate_ports: list[int] = []
    for cand in (
        _extract_debug_port_from_args(proc_args),
        debug_port,
        _devtools_active_port(profile_dir) if profile_dir else None,
    ):
        if isinstance(cand, int) and cand > 0 and cand not in candidate_ports:
            candidate_ports.append(cand)

    if candidate_ports and _has_other_process_chrome_lease(candidate_ports[0]):
        return
    for port in candidate_ports[:1]:
        if graceful_close_chrome_via_cdp(port):
            try:
                browser_process.wait(timeout=graceful_timeout)
                if profile_dir:
                    _wait_for_helper_processes_exit(profile_dir, timeout=3.0)
                    _normalize_clean_exit_preferences(profile_dir, profile_directory)
                    clean_stale_chrome_locks(profile_dir)
                return
            except subprocess.TimeoutExpired:
                pass
            except Exception as error:
                print(f"Failed waiting for Chrome to close via CDP: {error}")

    pid = getattr(browser_process, "pid", None)
    if sys.platform == "darwin" and isinstance(pid, int) and not isinstance(pid, bool) and pid > 0:
        if _terminate_macos_app(pid):
            try:
                browser_process.wait(timeout=DEFAULT_TERMINATE_TIMEOUT)
                if profile_dir:
                    _wait_for_helper_processes_exit(profile_dir, timeout=3.0)
                    _normalize_clean_exit_preferences(profile_dir, profile_directory)
                    clean_stale_chrome_locks(profile_dir)
                return
            except subprocess.TimeoutExpired:
                pass
            except Exception as error:
                print(f"Failed waiting for Chrome to close via macOS AppKit: {error}")

    print("Chrome did not close gracefully. Leaving it running.")


def close_chrome_profile(
    profile_dir: str | os.PathLike[str],
    fallback_ports: list[int] | tuple[int, ...] = (),
    graceful_timeout: float = DEFAULT_GRACEFUL_CLOSE_TIMEOUT,
) -> dict:
    profile_path = Path(profile_dir).expanduser().resolve()
    main_processes = chrome_profile_processes(profile_path, include_helpers=False)
    if not main_processes:
        clean_stale_chrome_locks(profile_path)
        return {
            "ok": True,
            "message": "Chrome profile is already closed.",
            "closed": [],
            "method": "none",
            "normalized_exit_type": False,
        }

    main_pids = [int(proc["pid"]) for proc in main_processes]
    ports: list[int] = []
    for proc in main_processes:
        port = proc.get("debug_port")
        if isinstance(port, int) and port > 0 and port not in ports:
            ports.append(port)
    active_port = _devtools_active_port(profile_path)
    if active_port and not ports:
        ports.append(active_port)
    # A configured fallback port alone does not establish profile ownership.
    if len(ports) > 1 or _has_other_process_chrome_lease(ports[0] if ports else None):
        return {
            "ok": False,
            "message": "Chrome profile in use or ambiguous.",
            "method": "busy",
            "closed": [],
            "normalized_exit_type": False,
        }

    cdp_sent = False
    for port in ports:
        if graceful_close_chrome_via_cdp(port):
            cdp_sent = True

    if cdp_sent and _wait_for_pids_exit(main_pids, graceful_timeout):
        _wait_for_helper_processes_exit(profile_path, timeout=3.0)
        normalized = _normalize_clean_exit_preferences(profile_path)
        clean_stale_chrome_locks(profile_path)
        return {
            "ok": True,
            "message": f"Gracefully closed {len(main_pids)} Chrome process(es) via CDP.",
            "closed": main_pids,
            "method": "cdp",
            "normalized_exit_type": normalized,
        }

    remaining = [pid for pid in main_pids if _pid_is_alive(pid)]
    if remaining and sys.platform == "darwin":
        appkit_sent = False
        for pid in remaining:
            if _terminate_macos_app(pid):
                appkit_sent = True
        if appkit_sent and _wait_for_pids_exit(remaining, DEFAULT_TERMINATE_TIMEOUT):
            _wait_for_helper_processes_exit(profile_path, timeout=3.0)
            normalized = _normalize_clean_exit_preferences(profile_path)
            clean_stale_chrome_locks(profile_path)
            return {
                "ok": True,
                "message": (
                    f"Gracefully closed {len(main_pids)} Chrome process(es) via macOS AppKit."
                ),
                "closed": main_pids,
                "method": "macos_app_terminate",
                "normalized_exit_type": normalized,
            }

    return {
        "ok": False,
        "message": "Chrome did not close gracefully. Leaving it running.",
        "closed": [],
        "method": "timeout",
        "normalized_exit_type": False,
    }


def cleanup_runtime_profile(
    runtime_profile: str | os.PathLike[str] | None,
    runtime_temp_dir: str,
) -> None:
    if not runtime_profile:
        return
    abs_profile = os.path.abspath(runtime_profile)
    temp_root = os.path.abspath(runtime_temp_dir)
    if not abs_profile.startswith(temp_root + os.sep):
        print(f"Skipping cleanup for profile outside temp directory: {abs_profile}")
        return
    try:
        shutil.rmtree(abs_profile)
        print(f"Removed temporary Chrome runtime profile: {abs_profile}")
    except FileNotFoundError:
        pass
    except Exception as error:
        print(f"Failed to remove temporary Chrome runtime profile {abs_profile}: {error}")


def copy_profile_to_temp(
    profile_dir: str | os.PathLike[str],
    runtime_temp_dir: str,
    prefix: str = "chrome_profile_runtime_",
    message: str = "Copying Chrome profile to temporary directory to avoid profile locks...",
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
    *,
    new_window: bool = False,
    detach: bool = False,
) -> tuple[str | None, subprocess.Popen]:
    profile_path = str(ensure_chrome_profile_dir(profile_dir))
    use_runtime_profile = use_runtime_chrome_profile()
    runtime_profile = (
        copy_profile_to_temp(profile_path, runtime_temp_dir, prefix=runtime_profile_prefix)
        if use_runtime_profile
        else None
    )
    user_data_dir = runtime_profile if use_runtime_profile else profile_path
    if not use_runtime_profile:
        clean_stale_chrome_locks(user_data_dir)
    chrome_args = build_chrome_args(
        user_data_dir,
        debug_port,
        target_url,
        new_window=new_window,
    )
    popen_kwargs: dict[str, object] = {}
    if detach:
        popen_kwargs.update(
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )

    if Path(chrome_bin).exists():
        browser_process = subprocess.Popen([chrome_bin, *chrome_args], **popen_kwargs)
    else:
        browser_process = subprocess.Popen(
            ["open", "-na", "Google Chrome", "--args", *chrome_args],
            **popen_kwargs,
        )
    return runtime_profile, browser_process
