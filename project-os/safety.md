# Safety

## Production Safety Rules

This repository is organized for development use only.

All resources, credentials, keys, OAuth apps, mail accounts, databases, storage buckets, cloud resources, automation accounts, and servers referenced in this project must be development resources.

The expected deployment target for this system is the development server only.

Do not place real user data, real customer data, live infrastructure credentials, or non-development resources in this repository.

Production deployment, rollback, and migration procedures are intentionally not documented here.

## Database Safety Rules

- Use only development D1 databases with this repository.
- Review D1 migrations before applying them to any remote development database.
- Keep `Sent_History` limited to successful sends.
- Do not write failed Telegram sends to `Sent_History`; use `Delivery_Status`.
- Do not store media, screenshots, debug HTML, local crawler output, or large artifacts in D1.
- Do not point Cloudflare or D1 at runner `DATA_DIR`.
- Do not run destructive database operations unless the user explicitly requests them.

## Secret Management Rules

- Never commit `.dev.vars`, `.env`, Pyrogram session files, Telegram tokens, internal API secrets, Chrome profile secrets, or real cloud credentials.
- Document secret names only, not values.
- Use placeholder values in example files.
- Treat Telegram bot tokens, `INTERNAL_API_SECRET`, Pyrogram credentials, and runner credentials as sensitive.
- If a secret appears in logs or docs, stop and ask the user before attempting cleanup that could destroy data.

## Deployment Approval Rules

- Local typecheck, format check, and unit tests can be run normally.
- Starting long-running dev servers is allowed only when useful for the task and should be reported clearly.
- Applying remote D1 migrations or deploying the Worker requires explicit user intent for the development server.
- Do not create production deployment docs or perform production deploy steps.
- Do not set Telegram webhooks to non-development URLs from this repo unless explicitly requested.

## Destructive Operation Restrictions

- Never run `git reset --hard`, destructive checkout, broad delete, or database wipe commands unless explicitly requested.
- Do not delete user-created files unless the task specifically requires removing obsolete Project OS files or the user approves.
- Prefer narrow file edits over broad rewrites.
- Preserve existing behavior when reorganizing documentation.
- Runtime artifacts, reports, logs, test outputs, temporary files, and deployment artifacts should not be added to Project OS.

## Chrome Profile Safety Rules

The dedicated runner Chrome profile is managed centrally by SoftwareFactory at
`/Volumes/WD_BLACK/Documents/SoftwareFactory/shared/chrome-profiles/feedcontrolbot/`
(never stored inside this project repo).

- Keep it in `.gitignore` and never commit or print its cookies, tokens, `Login Data`, or session secrets.
- Always launch it with canonical flags (`--profile-directory=Default` and `--use-mock-keychain`) via `app/feedcrawler-runner/bin/open-chrome-profile.sh`, Dashboard **Open Profile**, or `feedcrawler.chrome`. Never mix real macOS Keychain and mock keychain on the same profile.
- Always shut it down gracefully via CDP `Browser.close`, Dashboard **Close Profile**, or `Cmd+Q` so SQLite flushes `Cookies` cleanly. Never send `SIGTERM`/`SIGKILL` to Chrome `--type=*` helper processes.
- Do not delete or reset the profile without explicit user approval (back up before any reset).
