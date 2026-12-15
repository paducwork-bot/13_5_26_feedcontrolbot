"""Shared runner runtime helpers: .env loading, cross-process locking, and safe error logging."""

from __future__ import annotations

import fcntl
import os
import re
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

DEFAULT_LOCK_PATH = (
    Path.home() / "Library/Application Support/FeedControlBot/logs/feedcrawler-runner.lock"
)
DEFAULT_ML_LOCK_PATH = (
    Path.home() / "Library/Application Support/FeedControlBot/logs/feedcrawler-ml.lock"
)

_SECRET_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"bot\d+:[A-Za-z0-9_-]{20,}"), "bot<redacted>"),
    (re.compile(r"(?i)(bearer\s+)[A-Za-z0-9._~+/=-]{8,}"), r"\1<redacted>"),
    (
        re.compile(
            r"(?i)((?:api[_-]?key|token|secret|password|authorization)\s*[=:]\s*)[^\s,;\"']+"
        ),
        r"\1<redacted>",
    ),
    (re.compile(r"(https?://[^\s?#]+)\?[^\s\"']+"), r"\1?<redacted>"),
)


def load_env_file(path: Path) -> None:
    """Load KEY=VALUE lines into os.environ without overriding existing values."""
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


def pid_is_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def acquire_lock(lock_dir: Path, stale_without_pid_seconds: int = 60) -> bool:
    """Acquire an atomic directory lock with stale-PID and missing-PID recovery."""
    lock_dir.parent.mkdir(parents=True, exist_ok=True)
    # A check followed by rename alone lets two stale-lock waiters move the
    # winning process's new directory. Serialize only the short acquisition.
    with lock_dir.with_name(lock_dir.name + ".guard").open("a") as guard:
        fcntl.flock(guard, fcntl.LOCK_EX)
        return _try_acquire(lock_dir, stale_without_pid_seconds)


def _try_acquire(lock_dir: Path, stale_without_pid_seconds: int) -> bool:
    pid_file = lock_dir / "pid"
    try:
        lock_dir.mkdir()
        pid_file.write_text(f"{os.getpid()}\n", encoding="utf-8")
        return True
    except FileExistsError:
        pass

    try:
        holder_pid = int(pid_file.read_text(encoding="utf-8").strip())
    except (FileNotFoundError, ValueError):
        # A legacy wrapper may still be writing the PID.
        try:
            if time.time() - lock_dir.stat().st_mtime < stale_without_pid_seconds:
                return False
        except OSError:
            return False
    except OSError:
        return False
    else:
        if pid_is_alive(holder_pid):
            return False

    stale_dir = lock_dir.with_name(f"{lock_dir.name}.stale.{os.getpid()}.{time.time_ns()}")
    try:
        lock_dir.rename(stale_dir)
    except OSError:
        return False
    try:
        (stale_dir / "pid").unlink(missing_ok=True)
        stale_dir.rmdir()
    except OSError:
        pass

    try:
        lock_dir.mkdir()
        pid_file.write_text(f"{os.getpid()}\n", encoding="utf-8")
        return True
    except FileExistsError:
        return False


def release_lock(lock_dir: Path) -> None:
    pid_file = lock_dir / "pid"
    try:
        if pid_file.exists():
            holder = pid_file.read_text(encoding="utf-8").strip()
            if holder and holder != str(os.getpid()):
                return
    except OSError:
        return
    try:
        pid_file.unlink(missing_ok=True)
    except OSError:
        pass
    try:
        lock_dir.rmdir()
    except OSError:
        pass


@contextmanager
def runner_lock(
    lock_dir: Path | None = None,
    *,
    stale_without_pid_seconds: int = 60,
    env_held_var: str = "FEEDCONTROL_LOCK_HELD",
    wait_seconds: int = 0,
) -> Iterator[bool]:
    """Acquire the shared runner lock unless an outer launchd wrapper already holds it."""
    if os.environ.get(env_held_var, "").strip() == "1":
        yield True
        return
    target = lock_dir or DEFAULT_LOCK_PATH
    deadline = time.monotonic() + wait_seconds
    acquired = acquire_lock(target, stale_without_pid_seconds=stale_without_pid_seconds)
    while not acquired and (remaining := deadline - time.monotonic()) > 0:
        time.sleep(min(15, remaining))
        acquired = acquire_lock(target, stale_without_pid_seconds=stale_without_pid_seconds)
    try:
        yield acquired
    finally:
        if acquired:
            release_lock(target)


def safe_error_summary(error: BaseException, *, max_len: int = 240) -> str:
    """Return a concise single-line exception summary with tokens and query secrets redacted."""
    name = type(error).__name__
    raw = " ".join(str(error or "").split()).strip()
    if not raw:
        return name
    sanitized = raw
    for pattern, replacement in _SECRET_PATTERNS:
        sanitized = pattern.sub(replacement, sanitized)
    if len(sanitized) > max_len:
        sanitized = sanitized[: max_len - 1].rstrip() + "…"
    return f"{name}: {sanitized}"
