#!/bin/zsh
set -euo pipefail
setopt NO_BG_NICE

RUNNER_DIR="/Volumes/WD_BLACK/Documents/SoftwareFactory/projects/automation/feedcontrolbot/app/feedcrawler-runner"
PYTHON_BIN="$RUNNER_DIR/.venv/bin/python"
SUPPORT_DIR="$HOME/Library/Application Support/FeedControlBot"
LOG_DIR="$SUPPORT_DIR/logs"
LOG_FILE="$LOG_DIR/feedcrawler-launchd.log"
export DAILY_LOCK_WAIT_SECONDS="${DAILY_LOCK_WAIT_SECONDS:-1800}"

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

cd "$RUNNER_DIR"
echo "$(date '+%Y-%m-%dT%H:%M:%S%z') starting feedcrawler daily run" >> "$LOG_FILE"

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
# Python owns the crawl lock and releases it before the offline ML stages.
exec "$PYTHON_BIN" run_daily.py >> "$LOG_FILE" 2>&1
