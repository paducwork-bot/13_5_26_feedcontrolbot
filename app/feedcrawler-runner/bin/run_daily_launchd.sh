#!/bin/zsh
set -eu

RUNNER_DIR="/Volumes/WD_BLACK/Documents/SoftwareFactory/projects/automation/feedcontrolbot/app/feedcrawler-runner"
PYTHON_BIN="$RUNNER_DIR/.venv/bin/python"
SUPPORT_DIR="$HOME/Library/Application Support/FeedControlBot"
LOCK_DIR="$SUPPORT_DIR/logs/feedcrawler-runner.lock"
LOG_DIR="$SUPPORT_DIR/logs"
LOG_FILE="$LOG_DIR/feedcrawler-launchd.log"

mkdir -p "$LOG_DIR"

acquire_lock() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    echo "$$" > "$LOCK_DIR/pid"
    return 0
  fi
  if [[ -f "$LOCK_DIR/pid" ]]; then
    local holder_pid
    holder_pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
    if [[ "$holder_pid" =~ ^[0-9]+$ ]] && kill -0 "$holder_pid" 2>/dev/null; then
      return 1
    fi
    echo "$(date '+%Y-%m-%dT%H:%M:%S%z') removing stale lock (pid=${holder_pid:-unknown})" >> "$LOG_FILE"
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
"$PYTHON_BIN" run_daily.py >> "$LOG_FILE" 2>&1

echo "$(date '+%Y-%m-%dT%H:%M:%S%z') finished feedcrawler daily run" >> "$LOG_FILE"
