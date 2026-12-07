#!/bin/zsh
set -eu

RUNNER_DIR="/Volumes/WD_BLACK/Documents/SoftwareFactory/projects/automation/feedcontrolbot/app/feedcrawler-runner"
PYTHON_BIN="$RUNNER_DIR/.venv/bin/python"
SUPPORT_DIR="$HOME/Library/Application Support/FeedControlBot"
LOCK_DIR="$SUPPORT_DIR/logs/feedcrawler-runner.lock"
LOG_DIR="$SUPPORT_DIR/logs"
LOG_FILE="$LOG_DIR/feedcrawler-launchd.log"
STALE_WITHOUT_PID_SECONDS=60

mkdir -p "$LOG_DIR"

if [[ ! -d "$RUNNER_DIR" || ! -x "$PYTHON_BIN" ]]; then
  echo "$(date '+%Y-%m-%dT%H:%M:%S%z') runner volume or venv unavailable ($RUNNER_DIR); skipping" >> "$LOG_FILE"
  exit 0
fi

acquire_lock() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    echo "$$" > "$LOCK_DIR/pid"
    return 0
  fi

  local stale=0
  local reason="unknown"
  if [[ -f "$LOCK_DIR/pid" ]]; then
    local holder_pid
    holder_pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
    if [[ "$holder_pid" =~ ^[0-9]+$ ]] && kill -0 "$holder_pid" 2>/dev/null; then
      return 1
    fi
    stale=1
    reason="pid=${holder_pid:-unknown}"
  else
    local mtime now age
    mtime="$(stat -f '%m' "$LOCK_DIR" 2>/dev/null || echo 0)"
    now="$(date '+%s')"
    age=$((now - mtime))
    if (( age >= STALE_WITHOUT_PID_SECONDS )); then
      stale=1
      reason="missing_pid_age=${age}s"
    fi
  fi

  if (( stale == 1 )); then
    echo "$(date '+%Y-%m-%dT%H:%M:%S%z') removing stale lock ($reason)" >> "$LOG_FILE"
    rm -f "$LOCK_DIR/pid" 2>/dev/null || true
    rmdir "$LOCK_DIR" 2>/dev/null || true
    if mkdir "$LOCK_DIR" 2>/dev/null; then
      echo "$$" > "$LOCK_DIR/pid"
      return 0
    fi
  fi
  return 1
}

if ! acquire_lock; then
  echo "$(date '+%Y-%m-%dT%H:%M:%S%z') another runner process is active; skipping" >> "$LOG_FILE"
  exit 0
fi

cleanup() {
  rm -f "$LOCK_DIR/pid" 2>/dev/null || true
  rmdir "$LOCK_DIR" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

cd "$RUNNER_DIR"
echo "$(date '+%Y-%m-%dT%H:%M:%S%z') starting feedcrawler daily run" >> "$LOG_FILE"

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export FEEDCONTROL_LOCK_HELD=1
"$PYTHON_BIN" run_daily.py >> "$LOG_FILE" 2>&1

echo "$(date '+%Y-%m-%dT%H:%M:%S%z') finished feedcrawler daily run" >> "$LOG_FILE"
