# FeedControl

This repository is organized for AI-agent-friendly development with application source under `app/` and canonical project context under `project-os/`.

Product goal: monitor accounts, collect/evaluate videos, and retain a reusable
catalog with media on this server and Telegram. The current runtime retains
checksum-verified local Video Warehouse bundles (`DATA_DIR/warehouse/` +
`warehouse.sqlite3`), delivers posts directly to Telegram, and cleans up
delivered staging media; remote Telegram replica reconciliation remains open.

Active sources are TikTok, YouTube, Douyin and Bilibili, using runner-local
direct download paths. Facebook, Instagram and Threads remain inactive. The
runner requires Python 3.12+, Chrome and ffprobe; media never passes through
the Worker.

## Structure

```txt
root
├── README.md
├── AGENTS.md
├── project-os
│   ├── README.md              # reading map and source-of-truth rules
│   ├── current-state.md
│   ├── context.md
│   ├── domain-model.md        # account/video/evidence vocabulary
│   ├── architecture.md
│   ├── operations.md          # collection, review, delivery, retention
│   ├── engineering.md
│   ├── setup.md
│   ├── safety.md
│   ├── decisions
│   └── specs
└── app
    ├── feedcontrol-cloud
    ├── feedcrawler-runner
    └── rub-web
```

## Environment Scope Notice

This repository is organized for development use only.

All resources, credentials, keys, OAuth apps, mail accounts, databases, storage buckets, cloud resources, automation accounts, and servers referenced in this project must be development resources.

The expected deployment target for this system is the development server only.

Do not place real user data, real customer data, live infrastructure credentials, or non-development resources in this repository.

## How To Run

Cloudflare Worker control plane:

```bash
cd app/feedcontrol-cloud
npm install
test -f .dev.vars || cp .dev.vars.example .dev.vars
npm run typecheck
npm run dev
```

Local Python runner & Control Center:

```bash
cd app/feedcrawler-runner
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
test -f .env || cp .env.example .env
.venv/bin/python -m unittest discover -s tests
.venv/bin/python tools/dashboard_server.py   # Local Control Center (127.0.0.1:8787)
```

Self-hosted Warehouse Viewer (`app/rub-web`):

```bash
cd app/rub-web
npm install
npm run typecheck && npm test && npm run build
npm run start                                # Serves on 127.0.0.1:3220
```

The `.dev.vars` and `.env` files must contain development-only values. Do not commit secret values.
For live runs and their send/cleanup effects, follow the
[operating guide](project-os/operations.md).

## How To Use Project OS

Start with [AGENTS.md](AGENTS.md), [current state](project-os/current-state.md)
and the [document map](project-os/README.md); load only the relevant task route.

- [Cloud quick start](app/feedcontrol-cloud/README.md)
- [Runner quick start](app/feedcrawler-runner/README.md)
- [Specs and status](project-os/specs/README.md)
- [Warehouse design](project-os/specs/active/content-warehouse-v1.md)
- [Account-pool experiment](experiments/account-pools/README.md)
- [Historical research](referral/README.md)

Documentation checks: `python3 tools/check_docs.py` and `git diff --check`.
Local audit reports go under ignored reports/, outside Project OS.

Project OS documents current product context, architecture, engineering rules, setup, safety constraints, decisions, and specs. It should be updated whenever behavior, dependencies, paths, or operational assumptions change.
