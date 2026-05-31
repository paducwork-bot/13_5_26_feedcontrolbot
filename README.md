# Project Repository

This repository is organized for AI-agent-friendly development with application source under `app/` and canonical project context under `project-os/`.

## Structure

```txt
root
├── README.md
├── AGENTS.md
├── project-os
│   ├── current-state.md
│   ├── context.md
│   ├── architecture.md
│   ├── engineering.md
│   ├── setup.md
│   ├── safety.md
│   ├── decisions
│   └── specs
└── app
    ├── feedcontrol-cloud
    └── feedcrawler-runner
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
cp .dev.vars.example .dev.vars
npm run typecheck
npm run dev
```

Local Python runner:

```bash
cd app/feedcrawler-runner
python3 -m pip install -r requirements.txt
cp .env.example .env
python3 -m unittest discover -s tests
python3 prefect_flow.py
```

The `.dev.vars` and `.env` files must contain development-only values. Do not commit secret values.

## How To Use Project OS

Future AI agents should start with `AGENTS.md`, then read `project-os/current-state.md` and any relevant canonical Project OS files.

Project OS documents current product context, architecture, engineering rules, setup, safety constraints, decisions, and specs. It should be updated whenever behavior, dependencies, paths, or operational assumptions change.
