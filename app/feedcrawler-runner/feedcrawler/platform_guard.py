"""Shared anti-abuse pacing, WAF/risk circuit breaker, and Chrome session reuse.

Keeps per-platform cooldown state under ``DATA_DIR/_state/platform_cooldown.json``
so daily crawls and periodic account-pool maintenance coordinate cleanly and avoid
hammering a platform that has already triggered risk-control or a WAF challenge.
"""

from __future__ import annotations

import hashlib
import json
import os
import random
import re
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from feedcrawler.chrome import (
    DEFAULT_CHROME_BIN,
    DEFAULT_RUNTIME_TEMP_DIR,
    _has_other_process_chrome_lease,
    cleanup_runtime_profile,
    devtools_version_info,
    find_running_chrome_devtools,
    open_chrome,
    register_chrome_lease,
    release_chrome_lease,
    terminate_browser_process,
)
from feedcrawler.config import (
    runner_chrome_profile_dir,
    runner_data_dir,
    use_runtime_chrome_profile,
)

WAF_ERROR_CODES = frozenset(
    {
        "tiktok_waf_challenge_required",
        "douyin_waf_challenge_required",
    }
)
RISK_ERROR_CODES = (
    frozenset(
        {
            "tiktok_profile_requires_login_or_verification",
            "douyin_profile_requires_login_or_verification",
            "tiktok_session_not_ready_open_profile_in_chrome",
        }
    )
    | WAF_ERROR_CODES
)

DEFAULT_RISK_THRESHOLD = 3
DEFAULT_COOLDOWN_SECONDS = 14400  # 4 hours
DEFAULT_RISK_PAUSE_SECONDS = 15.0
DEFAULT_REQUEST_DELAY_BOUNDS: tuple[float, float] = (1.0, 2.0)
DEFAULT_MAINTENANCE_DELAY_BOUNDS: tuple[float, float] = (1.0, 2.0)
DEFAULT_CHUNK_SIZE = 20
DEFAULT_CHUNK_PAUSE_BOUNDS: tuple[float, float] = (20.0, 30.0)
DEFAULT_ACCOUNT_CADENCE_DAYS = 14
DEFAULT_POST_MIN_AGE_HOURS = 120
DEFAULT_CADENCE_GRACE_HOURS = 6.0
DEFAULT_TARGET_DELAY_BOUNDS: dict[str, tuple[float, float]] = {
    "tiktok": (3.0, 7.0),
    "douyin": (2.0, 5.0),
}
DEFAULT_PLATFORM_ORIGINS: dict[str, str] = {
    "tiktok": "https://www.tiktok.com/",
    "douyin": "https://www.douyin.com/",
}
DEFAULT_PLATFORM_DEBUG_PORTS: dict[str, int] = {
    "tiktok": 9227,
    "douyin": 9228,
}

_URL_RE = re.compile(r"https?://\S+", re.I)
_SENSITIVE_ASSIGN_RE = re.compile(
    r"(?i)\b(cookie|set-cookie|token|secret|password|sessionid|sessionid_ss|sid_tt|"
    r"tt_chain_token|authorization|api[_-]?key)\b(\s*[:=]\s*)([^\s,;'\"]+)"
)
_NOISY_CHROME_LINE_PREFIXES = (
    "DevTools listening on ",
    "Trying to load the allocator multiple times.",
    "Created TensorFlow Lite XNNPACK delegate",
)


def _env_int(name: str, default: int, *, minimum: int = 0) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return max(minimum, int(raw))
    except ValueError:
        return default


def _env_float(name: str, default: float, *, minimum: float = 0.0) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return max(minimum, float(raw))
    except ValueError:
        return default


def is_waf_error(code: str | None) -> bool:
    return str(code or "").strip() in WAF_ERROR_CODES


def is_risk_error(code: str | None) -> bool:
    return str(code or "").strip() in RISK_ERROR_CODES


def detect_waf_challenge_html(html: str | None) -> bool:
    """Return True when HTML looks like a ByteDance/TikTok WAF interstitial page.

    Normal hydrated TikTok pages can still embed Slardar monitoring scripts, so
    presence of ``__UNIVERSAL_DATA_FOR_REHYDRATION__`` rules out an interstitial.
    """
    text = html or ""
    if not text or "__UNIVERSAL_DATA_FOR_REHYDRATION__" in text:
        return False
    return (
        "SlardarWAF" in text
        or "_wafchallengeid" in text
        or "waf-aiso" in text
        or ("slardar-config" in text and "Please wait..." in text)
    )


def sanitize_stderr_excerpt(stderr: str | bytes | None, max_chars: int = 300) -> str:
    """Return a compact, secret-free excerpt from subprocess stderr for logs."""
    if not stderr:
        return ""
    text = stderr.decode("utf-8", errors="replace") if isinstance(stderr, bytes) else str(stderr)
    lines: list[str] = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if any(line.startswith(prefix) for prefix in _NOISY_CHROME_LINE_PREFIXES):
            continue
        line = _URL_RE.sub("[redacted-url]", line)
        line = _SENSITIVE_ASSIGN_RE.sub(r"\1\2[redacted]", line)
        lines.append(line)
    if not lines:
        return ""
    joined = " | ".join(lines[-4:])
    if len(joined) > max_chars:
        return joined[: max_chars - 3].rstrip() + "..."
    return joined


def target_delay_seconds(platform: str, *, rng: random.Random | None = None) -> float:
    """Compute bounded jitter delay between consecutive targets on a platform."""
    key = str(platform or "").strip().lower()
    default_min, default_max = DEFAULT_TARGET_DELAY_BOUNDS.get(key, (0.0, 0.0))
    prefix = key.upper()
    low = _env_float(f"{prefix}_TARGET_DELAY_MIN_SECONDS", default_min, minimum=0.0)
    high = _env_float(f"{prefix}_TARGET_DELAY_MAX_SECONDS", default_max, minimum=low)
    if high <= 0.0:
        return 0.0
    if high <= low:
        return low
    generator = rng or random
    return round(generator.uniform(low, high), 3)


def request_delay_seconds(platform: str = "", *, rng: random.Random | None = None) -> float:
    """Compute human-like 1-2s jitter between consecutive API requests in a session."""
    default_min, default_max = DEFAULT_REQUEST_DELAY_BOUNDS
    key = str(platform or "").strip().upper()
    low_default = _env_float("DIRECT_API_REQUEST_DELAY_MIN_SECONDS", default_min, minimum=0.0)
    high_default = _env_float(
        "DIRECT_API_REQUEST_DELAY_MAX_SECONDS", max(default_max, low_default), minimum=low_default
    )
    low = (
        _env_float(f"{key}_REQUEST_DELAY_MIN_SECONDS", low_default, minimum=0.0)
        if key
        else low_default
    )
    high = (
        _env_float(f"{key}_REQUEST_DELAY_MAX_SECONDS", max(high_default, low), minimum=low)
        if key
        else max(high_default, low)
    )
    if high <= 0.0:
        return 0.0
    if high <= low:
        return low
    generator = rng or random
    return round(generator.uniform(low, high), 3)


def maintenance_delay_seconds(*, rng: random.Random | None = None) -> float:
    """Compute human-like 1-2s jitter between consecutive browser maintenance checks."""
    fixed_raw = os.environ.get("MAINTENANCE_CHECK_DELAY_SECONDS", "").strip()
    if fixed_raw:
        try:
            fixed = max(0.0, float(fixed_raw))
            if fixed <= 0.0:
                return 0.0
            generator = rng or random
            return round(generator.uniform(max(0.5, fixed * 0.75), fixed * 1.25), 3)
        except ValueError:
            pass
    default_min, default_max = DEFAULT_MAINTENANCE_DELAY_BOUNDS
    low = _env_float("MAINTENANCE_CHECK_DELAY_MIN_SECONDS", default_min, minimum=0.0)
    high = _env_float("MAINTENANCE_CHECK_DELAY_MAX_SECONDS", max(default_max, low), minimum=low)
    if high <= 0.0:
        return 0.0
    if high <= low:
        return low
    generator = rng or random
    return round(generator.uniform(low, high), 3)


def risk_failure_threshold() -> int:
    return _env_int("PLATFORM_RISK_FAILURE_THRESHOLD", DEFAULT_RISK_THRESHOLD, minimum=1)


def risk_pause_seconds() -> float:
    return _env_float("PLATFORM_RISK_PAUSE_SECONDS", DEFAULT_RISK_PAUSE_SECONDS, minimum=0.0)


def chunk_pause_size() -> int:
    return _env_int("PLATFORM_CHUNK_SIZE", DEFAULT_CHUNK_SIZE, minimum=0)


def chunk_pause_seconds(*, rng: random.Random | None = None) -> float:
    default_min, default_max = DEFAULT_CHUNK_PAUSE_BOUNDS
    low = _env_float("PLATFORM_CHUNK_PAUSE_MIN_SECONDS", default_min, minimum=0.0)
    high = _env_float("PLATFORM_CHUNK_PAUSE_MAX_SECONDS", max(default_max, low), minimum=low)
    if high <= 0.0:
        return 0.0
    if high <= low:
        return low
    generator = rng or random
    return round(generator.uniform(low, high), 3)


def account_cadence_days() -> int:
    return _env_int("CRAWLER_ACCOUNT_CADENCE_DAYS", DEFAULT_ACCOUNT_CADENCE_DAYS, minimum=1)


def post_min_age_hours() -> int:
    """Minimum post age (hours) before profile crawls ingest a post so metrics stabilize."""
    return _env_int("CRAWLER_MIN_POST_AGE_HOURS", DEFAULT_POST_MIN_AGE_HOURS, minimum=0)


def default_scan_limit() -> int:
    raw = os.environ.get("CRAWLER_SCAN_LIMIT", "").strip()
    if raw:
        try:
            return max(1, int(raw))
        except ValueError:
            pass
    cadence = account_cadence_days()
    if cadence >= 14:
        return 50
    if cadence >= 7:
        return 30
    return 15 if cadence >= 5 else 10


def crawl_cadence_state_path(data_dir: str | os.PathLike[str] | None = None) -> Path:
    return runner_data_dir(data_dir) / "_state" / "crawl_cadence.json"


def account_cadence_bucket(profile_url: str, cadence_days: int) -> int:
    normalized = str(profile_url or "").strip().lower().rstrip("/")
    days = max(1, int(cadence_days))
    digest = hashlib.sha256(normalized.encode("utf-8")).digest()
    return int.from_bytes(digest[:4], "big") % days


def select_due_crawl_targets(
    targets: list[dict[str, Any]],
    *,
    data_dir: str | os.PathLike[str] | None = None,
    cadence_days: int | None = None,
    now: datetime | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Partition targets into (due_today, deferred) for N-day rotation with retry tracking.

    - Unseen channels follow their deterministic ``sha256(url) % N`` bucket so Day 1
      immediately spreads load evenly (1/Nth per day, no burst).
    - Seen channels become due once ``N`` days (minus a 6h clock-drift grace window)
      have elapsed since ``last_success_at``, OR immediately the next morning if their
      previous due attempt failed / was skipped during cooldown.
    """
    effective_days = max(
        1, int(cadence_days if cadence_days is not None else account_cadence_days())
    )
    if effective_days <= 1:
        return list(targets), []

    current = _utc_now(now)
    today_bucket = current.astimezone().date().toordinal() % effective_days
    due_delta = timedelta(days=effective_days) - timedelta(hours=DEFAULT_CADENCE_GRACE_HOURS)
    state = _load_state(crawl_cadence_state_path(data_dir))

    due: list[dict[str, Any]] = []
    deferred: list[dict[str, Any]] = []
    for target in targets:
        url = str(target.get("profile_url") or "").strip()
        if not url:
            due.append(target)
            continue
        bucket = account_cadence_bucket(url, effective_days)
        entry = state.get(url)
        if not entry:
            if bucket == today_bucket:
                due.append(target)
            else:
                deferred.append({**target, "cadence_bucket": bucket})
            continue
        last_ok = _parse_iso(entry.get("last_success_at"))
        if last_ok is not None and (current - last_ok) < due_delta:
            deferred.append(
                {
                    **target,
                    "cadence_bucket": bucket,
                    "last_success_at": entry.get("last_success_at"),
                }
            )
            continue
        due.append(target)
    return due, deferred


def record_crawl_cadence_results(
    records: list[dict[str, Any]],
    *,
    data_dir: str | os.PathLike[str] | None = None,
    cadence_days: int | None = None,
    now: datetime | None = None,
) -> dict[str, int]:
    """Persist per-channel crawl outcomes so due dates and next-day retries stay accurate."""
    effective_days = max(
        1, int(cadence_days if cadence_days is not None else account_cadence_days())
    )
    current = _utc_now(now)
    stamp = _iso_utc(current)
    path = crawl_cadence_state_path(data_dir)
    state = _load_state(path)
    ok_count = 0
    retry_count = 0
    for rec in records or []:
        if not isinstance(rec, dict) or rec.get("unsupported"):
            continue
        url = str(rec.get("profile_url") or "").strip()
        if not url:
            continue
        prev = state.get(url) or {}
        bucket = account_cadence_bucket(url, effective_days)
        if rec.get("returncode") == 0 and not rec.get("skipped_cooldown"):
            state[url] = {
                "bucket": bucket,
                "last_success_at": stamp,
                "last_attempt_at": stamp,
                "last_status": "ok",
            }
            ok_count += 1
        else:
            state[url] = {
                **prev,
                "bucket": bucket,
                "last_attempt_at": stamp,
                "last_status": "skipped_cooldown" if rec.get("skipped_cooldown") else "failed",
            }
            retry_count += 1
    if ok_count or retry_count:
        _save_state(path, state)
    return {"recorded_ok": ok_count, "recorded_retry": retry_count}


def platform_cooldown_seconds(platform: str) -> int:
    key = str(platform or "").strip().upper()
    specific = os.environ.get(f"{key}_COOLDOWN_SECONDS", "").strip()
    if specific:
        try:
            return max(60, int(specific))
        except ValueError:
            pass
    return _env_int("PLATFORM_COOLDOWN_SECONDS", DEFAULT_COOLDOWN_SECONDS, minimum=60)


def _utc_now(now: datetime | None = None) -> datetime:
    if now is None:
        return datetime.now(UTC)
    if now.tzinfo is None:
        return now.replace(tzinfo=UTC)
    return now.astimezone(UTC)


def _iso_utc(dt: datetime) -> str:
    return _utc_now(dt).isoformat(timespec="seconds").replace("+00:00", "Z")


def _parse_iso(value: str | None) -> datetime | None:
    raw = str(value or "").strip()
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        return _utc_now(dt)
    except ValueError:
        return None


def cooldown_state_path(data_dir: str | os.PathLike[str] | None = None) -> Path:
    return runner_data_dir(data_dir) / "_state" / "platform_cooldown.json"


def _load_state(path: Path) -> dict[str, dict[str, Any]]:
    if not path.exists():
        return {}
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(payload, dict):
            return {
                str(k): dict(v)
                for k, v in payload.items()
                if isinstance(k, str) and isinstance(v, dict)
            }
    except (OSError, ValueError):
        pass
    return {}


def _save_state(path: Path, state: dict[str, dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    content = json.dumps(state, ensure_ascii=False, indent=2) + "\n"
    fd, raw_tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    tmp_path = Path(raw_tmp)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)
    finally:
        tmp_path.unlink(missing_ok=True)


def cooldown_status(
    platform: str,
    data_dir: str | os.PathLike[str] | None = None,
    *,
    now: datetime | None = None,
) -> dict[str, Any] | None:
    """Return active cooldown dict for platform, or None if not in cooldown."""
    key = str(platform or "").strip().lower()
    if not key:
        return None
    entry = _load_state(cooldown_state_path(data_dir)).get(key)
    if not entry:
        return None
    until = _parse_iso(entry.get("cooldown_until"))
    current = _utc_now(now)
    if until is None or until <= current:
        return None
    remaining = max(0, int((until - current).total_seconds()))
    return {**entry, "remaining_seconds": remaining}


def is_platform_in_cooldown(
    platform: str,
    data_dir: str | os.PathLike[str] | None = None,
    *,
    now: datetime | None = None,
) -> bool:
    return cooldown_status(platform, data_dir=data_dir, now=now) is not None


def record_platform_success(
    platform: str,
    data_dir: str | os.PathLike[str] | None = None,
    *,
    now: datetime | None = None,
) -> bool:
    """Reset risk streak and clear any active cooldown for platform."""
    key = str(platform or "").strip().lower()
    if not key:
        return False
    path = cooldown_state_path(data_dir)
    state = _load_state(path)
    existing = state.get(key)
    if not existing:
        return False
    current = _utc_now(now)
    until = _parse_iso(existing.get("cooldown_until"))
    was_active = until is not None and until > current
    had_failures = int(existing.get("consecutive_failures") or 0) > 0
    if not was_active and not had_failures and existing.get("state") == "healthy":
        return False
    state[key] = {
        "state": "healthy",
        "consecutive_failures": 0,
        "last_success_at": _iso_utc(current),
    }
    _save_state(path, state)
    return was_active


def record_platform_risk_failure(
    platform: str,
    error_code: str,
    *,
    data_dir: str | os.PathLike[str] | None = None,
    threshold: int | None = None,
    cooldown_seconds: int | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Record a risk-control/WAF failure and trip cooldown when threshold is met."""
    key = str(platform or "").strip().lower()
    current = _utc_now(now)
    limit = max(1, int(threshold if threshold is not None else risk_failure_threshold()))
    duration = max(
        60,
        int(cooldown_seconds if cooldown_seconds is not None else platform_cooldown_seconds(key)),
    )
    path = cooldown_state_path(data_dir)
    state = _load_state(path)
    existing = state.get(key) or {}
    existing_until = _parse_iso(existing.get("cooldown_until"))
    already_in_cooldown = existing_until is not None and existing_until > current

    failures = int(existing.get("consecutive_failures") or 0) + 1
    immediate = is_waf_error(error_code)
    tripped = immediate or failures >= limit

    entry: dict[str, Any] = {
        **existing,
        "state": "cooldown" if (tripped or already_in_cooldown) else "degraded",
        "reason": str(error_code or "risk_control"),
        "consecutive_failures": failures,
        "last_failure_at": _iso_utc(current),
    }
    newly_tripped = False
    if tripped and not already_in_cooldown:
        entry["triggered_at"] = _iso_utc(current)
        entry["cooldown_until"] = _iso_utc(current + timedelta(seconds=duration))
        entry.pop("notified_at", None)
        newly_tripped = True
    elif already_in_cooldown:
        entry["cooldown_until"] = existing.get("cooldown_until")

    state[key] = entry
    _save_state(path, state)
    return {
        "tripped": tripped or already_in_cooldown,
        "newly_tripped": newly_tripped,
        "in_cooldown": tripped or already_in_cooldown,
        "consecutive_failures": failures,
        "cooldown_until": entry.get("cooldown_until"),
        "reason": entry["reason"],
    }


def notify_platform_cooldown(
    platform: str,
    reason: str,
    cooldown_until: str | None,
    *,
    data_dir: str | os.PathLike[str] | None = None,
    context: str = "",
    now: datetime | None = None,
    urlopen_fn=urllib.request.urlopen,
) -> bool:
    """Send at most one admin Telegram alert per cooldown window (best-effort)."""
    key = str(platform or "").strip().lower()
    token = os.environ.get("BOT_TOKEN", "").strip()
    chat_id = os.environ.get("ADMIN_USER_ID", "").strip()
    if not key or not token or not chat_id:
        return False

    path = cooldown_state_path(data_dir)
    state = _load_state(path)
    entry = state.get(key) or {}
    if (
        cooldown_until
        and entry.get("notified_for_until") == cooldown_until
        and entry.get("notified_at")
    ):
        return False

    detail = f" ({context})" if context else ""
    until_text = cooldown_until or "chưa xác định"
    message = (
        f"⚠️ Tạm dừng nền tảng {key.upper()} (circuit breaker){detail}\n"
        f"- Lý do: {reason}\n"
        f"- Cooldown tới: {until_text}\n"
        "- Gợi ý: Mở Chrome profile (Open Profile) để kiểm tra/xác minh nếu cần, "
        "hoặc để hệ thống nghỉ hết cooldown. Link gửi tay vẫn có thể thử "
        "và sẽ tự gỡ cooldown nếu thành công."
    )
    payload = urllib.parse.urlencode({"chat_id": chat_id, "text": message}).encode("utf-8")
    request = urllib.request.Request(
        f"https://api.telegram.org/bot{token}/sendMessage",
        data=payload,
        method="POST",
    )
    try:
        with urlopen_fn(request, timeout=15) as response:
            status = getattr(response, "status", 200)
            if int(status) >= 400:
                return False
    except (OSError, urllib.error.URLError, ValueError):
        return False

    current = _utc_now(now)
    entry["notified_at"] = _iso_utc(current)
    if cooldown_until:
        entry["notified_for_until"] = cooldown_until
    state[key] = entry
    _save_state(path, state)
    return True


@contextmanager
def shared_chrome_session(
    platform: str = "tiktok",
    *,
    profile_dir: str | os.PathLike[str] | None = None,
    debug_port: int | None = None,
    start_url: str | None = None,
    wait_timeout: float = 30.0,
) -> Iterator[dict[str, Any]]:
    """Keep one canonical Chrome instance alive across multiple sequential tasks.

    If the dedicated Chrome profile is already open, yields immediately without
    launching or closing it. Otherwise opens one canonical instance with
    ``--profile-directory=Default`` and ``--use-mock-keychain`` and closes it
    gracefully via CDP ``Browser.close`` on exit.
    """
    if use_runtime_chrome_profile():
        yield {"port": None, "reused": False, "owned": False}
        return

    key = str(platform or "tiktok").strip().lower()
    profile = runner_chrome_profile_dir(profile_dir)
    env_port_raw = os.environ.get("CHROME_DEBUG_PORT", "9222").strip()
    default_port = int(debug_port or DEFAULT_PLATFORM_DEBUG_PORTS.get(key, 9222))
    fallback_ports = [default_port]
    try:
        env_port = int(env_port_raw)
        if env_port > 0 and env_port not in fallback_ports:
            fallback_ports.insert(0, env_port)
    except ValueError:
        pass

    running = find_running_chrome_devtools(profile, fallback_ports=fallback_ports)
    if running is not None:
        existing_port, _ = running
        lease_path = register_chrome_lease(
            profile,
            existing_port,
            task=f"crawl:{key}",
            launched_browser=False,
        )
        try:
            yield {"port": existing_port, "reused": True, "owned": False}
        finally:
            release_chrome_lease(lease_path)
        return

    port = fallback_ports[0]
    url = start_url or DEFAULT_PLATFORM_ORIGINS.get(key, "https://www.tiktok.com/")
    runtime_profile, proc = open_chrome(
        url,
        port,
        profile,
        os.environ.get("CHROME_BIN", DEFAULT_CHROME_BIN),
        DEFAULT_RUNTIME_TEMP_DIR,
        runtime_profile_prefix=f"chrome_{key}_shared_",
    )
    lease_path = register_chrome_lease(
        profile,
        port,
        task=f"crawl:{key}",
        launched_browser=True,
    )
    try:
        deadline = time.monotonic() + max(1.0, wait_timeout)
        while time.monotonic() < deadline:
            info = devtools_version_info(port, timeout=1.5)
            if info and info.get("webSocketDebuggerUrl"):
                break
            if proc is not None and proc.poll() is not None:
                break
            time.sleep(0.35)
        yield {"port": port, "reused": False, "owned": True}
    finally:
        release_chrome_lease(lease_path)
        if not _has_other_process_chrome_lease(port):
            terminate_browser_process(proc, debug_port=port)
        cleanup_runtime_profile(runtime_profile, DEFAULT_RUNTIME_TEMP_DIR)
