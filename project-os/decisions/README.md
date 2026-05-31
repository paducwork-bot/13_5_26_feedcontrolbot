# Decisions

Architecture-affecting decisions are recorded here in ADR form. Read this file before changing project structure, cloud/runner responsibilities, database ownership, Telegram delivery flow, or Project OS layout.

## ADR-0001 - Reorganized Repository Into `/project-os` And `/app`

### Status

Accepted

### Date

2026-05-31

### Context

The repository had two application areas and needed clearer separation between project knowledge and application source code.

### Decision

Application code lives under `/app`.
Project knowledge lives under `/project-os`.
The existing split between `feedcontrol-cloud` and `feedcrawler-runner` is preserved under `/app`.

### Consequences

Future agents should treat `/app` as the implementation area and `/project-os` as the canonical knowledge area.

## ADR-0002 - Keep Telegram Media Upload In The Runner

### Status

Accepted

### Date

2026-05-31

### Context

Crawler output can include large media files. Sending those files through the Cloudflare Worker would add duplicate upload bandwidth and increase timeout, request-size, and runtime risk.

### Decision

The runner sends crawled media directly to Telegram. The cloud Worker does not relay media files.

### Consequences

Cloud remains the control plane for topics, links, history, and delivery status.
Runner owns crawling, local file output, direct Telegram upload, and sent/failed delivery metadata sync back to cloud.

## ADR-0003 - Consolidate Project OS For AI Agents

### Status

Accepted

### Date

2026-05-31

### Context

The previous Project OS used many small files grouped by human organizational categories. That created duplicate context and made future coding agents read too many files before acting.

### Decision

Project OS now uses a small set of canonical AI-first files:

- `current-state.md`
- `context.md`
- `architecture.md`
- `engineering.md`
- `setup.md`
- `safety.md`
- `decisions/`
- `specs/`

Root `AGENTS.md` is the primary agent entry point.

### Consequences

Future agents should update canonical files instead of recreating old numbered folders or one-off reports.
