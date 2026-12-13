#!/bin/zsh
set -euo pipefail
setopt NO_BG_NICE

RUNNER_DIR="/Volumes/WD_BLACK/Documents/SoftwareFactory/projects/automation/feedcontrolbot/app/feedcrawler-runner"
PYTHON_BIN="$RUNNER_DIR/.venv/bin/python"
SUPPORT_DIR="$HOME/Library/Application Support/FeedControlBot"
LOCK_DIR="$SUPPORT_DIR/logs/feedcrawler-runner.lock"
LOG_DIR="$SUPPORT_DIR/logs"
LOG_FILE="$LOG_DIR/feedcrawler-launchd.log"
STALE_WITHOUT_PID_SECONDS=60
LOCK_WAIT_MAX_SECONDS="${DAILY_LOCK_WAIT_SECONDS:-1800}"
LOCK_WAIT_INTERVAL_SECONDS=15

mkdir -p "$LOG_DIR"

# Lightweight startup log rotation (> 10 MiB) to prevent unbounded launchd log growth.
if [[ -f "$LOG_FILE" ]]; then
  log_size="$(stat -f '%z' "$LOG_FILE" 2>/dev/null || echo 0)"
  if (( log_size > 10485760 )); then
    mv "$LOG_FILE" "${LOG_FILE}.1" 2>/dev/null || true
  fi
fi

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
    local stale_tmp="${LOCK_DIR}.stale.$$"
    if mv "$LOCK_DIR" "$stale_tmp" 2>/dev/null; then
      rm -rf "$stale_tmp" 2>/dev/null || true
    fi
    if mkdir "$LOCK_DIR" 2>/dev/null; then
      echo "$$" > "$LOCK_DIR/pid"
      return 0
    fi
  fi
  return 1
}

waited=0
if ! acquire_lock; then
  echo "$(date '+%Y-%m-%dT%H:%M:%S%z') another runner process is active; waiting up to ${LOCK_WAIT_MAX_SECONDS}s for lock" >> "$LOG_FILE"
  while ! acquire_lock; do
    if (( waited >= LOCK_WAIT_MAX_SECONDS )); then
      echo "$(date '+%Y-%m-%dT%H:%M:%S%z') another runner process still holds lock after ${waited}s; skipping" >> "$LOG_FILE"
      exit 0
    fi
    sleep "$LOCK_WAIT_INTERVAL_SECONDS"
    waited=$((waited + LOCK_WAIT_INTERVAL_SECONDS))
  done
  echo "$(date '+%Y-%m-%dT%H:%M:%S%z') acquired lock after waiting ${waited}s" >> "$LOG_FILE"
fi

CHILD_PID=""
CLEANED_UP=0
cleanup() {
  (( CLEANED_UP == 1 )) && return
  CLEANED_UP=1
  if [[ -n "$CHILD_PID" ]] && kill -0 "$CHILD_PID" 2>/dev/null; then
    kill -TERM "$CHILD_PID" 2>/dev/null || true
    wait "$CHILD_PID" 2>/dev/null || true
  fi
  if [[ -f "$LOCK_DIR/pid" && "$(cat "$LOCK_DIR/pid" 2>/dev/null || true)" == "$$" ]]; then
    rm -f "$LOCK_DIR/pid" 2>/dev/null || true
    rmdir "$LOCK_DIR" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'cleanup; exit 143' INT TERM

cd "$RUNNER_DIR"
echo "$(date '+%Y-%m-%dT%H:%M:%S%z') starting feedcrawler daily run" >> "$LOG_FILE"

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export FEEDCONTROL_LOCK_HELD=1
"$PYTHON_BIN" run_daily.py >> "$LOG_FILE" 2>&1 &
CHILD_PID=$!
set +e
wait "$CHILD_PID"
run_rc=$?
set -e
CHILD_PID=""

echo "$(date '+%Y-%m-%dT%H:%M:%S%z') finished feedcrawler daily run (exit=$run_rc)" >> "$LOG_FILE"
exit "$run_rc"
