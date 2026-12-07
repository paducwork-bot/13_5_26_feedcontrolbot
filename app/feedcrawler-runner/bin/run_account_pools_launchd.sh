#!/bin/zsh
set -eu
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
SUPPORT_DIR="$HOME/Library/Application Support/FeedControlBot"
mkdir -p "$SUPPORT_DIR/logs"
RUNNER_DIR="/Volumes/WD_BLACK/Documents/SoftwareFactory/projects/automation/feedcontrolbot/app/feedcrawler-runner"
if [[ ! -d "$RUNNER_DIR" || ! -x "$RUNNER_DIR/.venv/bin/python" ]]; then
  exit 0
fi
cd "$RUNNER_DIR"
exec "$RUNNER_DIR/.venv/bin/python" run_account_pools.py --max-jobs 3
