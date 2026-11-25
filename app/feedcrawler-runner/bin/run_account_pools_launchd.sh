#!/bin/zsh
set -eu
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
RUNNER_DIR="/Volumes/WD_BLACK/Documents/SoftwareFactory/Projects/13_5_26_feedcontrolbot/app/feedcrawler-runner"
cd "$RUNNER_DIR"
exec "$RUNNER_DIR/.venv/bin/python" run_account_pools.py --max-jobs 3
