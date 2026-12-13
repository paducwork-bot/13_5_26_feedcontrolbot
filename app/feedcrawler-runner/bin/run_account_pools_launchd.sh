#!/bin/zsh
set -euo pipefail
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
SUPPORT_DIR="$HOME/Library/Application Support/FeedControlBot"
LOCK_DIR="$SUPPORT_DIR/logs/feedcrawler-runner.lock"
mkdir -p "$SUPPORT_DIR/logs"
# Fast pre-check avoids spawning Python every 30s while daily Chrome crawl holds the lock.
if [[ -f "$LOCK_DIR/pid" ]]; then
  holder_pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
  if [[ "$holder_pid" =~ ^[0-9]+$ ]] && kill -0 "$holder_pid" 2>/dev/null; then
    exit 0
  fi
fi
RUNNER_DIR="/Volumes/WD_BLACK/Documents/SoftwareFactory/projects/automation/feedcontrolbot/app/feedcrawler-runner"
if [[ ! -d "$RUNNER_DIR" || ! -x "$RUNNER_DIR/.venv/bin/python" ]]; then
  exit 0
fi
cd "$RUNNER_DIR"
exec "$RUNNER_DIR/.venv/bin/python" run_account_pools.py --max-jobs 3
