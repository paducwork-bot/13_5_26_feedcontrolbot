# How to Operate FeedControl

Updated: 2026-12-11. Sections 1-4 describe current runtime; section 5 is design.
Setup/environment names live in [setup](setup.md); data rules in
[safety](safety.md). Commands below start from the repository root unless stated.

## 1. Choose the operation

| Need | Action | Side effects |
| --- | --- | --- |
| Offline code validation | Follow [engineering](engineering.md) | Local test outputs |
| Inspect one URL | Run single-target command below | Network, Chrome, local files |
| Daily delivery | Run batch command below | Telegram sends, D1 sync, warehouse ingest, staging cleanup |
| Diagnose schedule | Inspect launchctl status and wrapper logs | Read-only |
| Review/classify catalog | Follow proposed design in section 5 | Not an implemented command |

Single-target collection without Telegram (replace the example URL):

```bash
cd app/feedcrawler-runner
.venv/bin/python crawl_target.py --url 'https://www.tiktok.com/@example' --no-telegram
```

Add --dry-run for metadata-only behavior where the provider supports it.
Neither option means offline: collection can open Chrome and use platform APIs.

Daily batch, only when live sending and the existing cleanup are intended:

```bash
cd app/feedcrawler-runner
.venv/bin/python run_daily.py
```

This command ingests validated posts into the local Video Warehouse
(`DATA_DIR/warehouse/` + `warehouse.sqlite3`), sends new posts to Telegram,
syncs results to D1, runs post-crawl enrichment/ML stages, and cleans up
delivered staging directories only (retained warehouse bundles are preserved).
Do not use a batch run to test documentation or catalog design.

## 2. Inspect results

1. Identify the run under DATA_DIR/_runs/<run_id>/.
2. Read cloud_sync.json for fetched targets/history and crawl_plan.json for scope.
3. Read crawl_results.json for scan/crawl outcome and validated local assets.
4. Read delivery_results.json for sent/failed uploads and Telegram message IDs.
5. Check cloud delivery status and sent history separately before retrying.

The runner writes `delivery_results.json` before sync. Check the run's
`delivery_pending.jsonl` for each send, local retention and cloud acknowledgement.
Daily recovery can resume those last two steps without sending again. A completed
ledger becomes `delivery_receipts.jsonl`. Replay leaves old staging files alone.
If a receipt is damaged, preserve the ledger and reconcile Telegram and D1 before
retrying. A timeout or interrupted upload may have no confirmed receipt.

For archive cleanup, a failed job can include already removed directories.
Check mismatched or missing bundle manifests manually. Restore from verified
backups if needed. A database rollback cannot restore deleted files.

Use the local dashboard for inspection:

```bash
cd app/feedcrawler-runner
.venv/bin/python tools/dashboard_server.py
```

It reads local manifests and may query the cloud when configured. Its Chrome
controls change the dedicated profile's browser process.

## 3. Recover failures

| Failure | Current action |
| --- | --- |
| Profile access denied/login expired | Open `./bin/open-chrome-profile.sh` (or Dashboard Open Profile) with `--use-mock-keychain`, re-login, then leave Chrome open or quit cleanly (`Cmd+Q` / Close Profile); retry a bounded inspection |
| Incomplete page or missing timestamp | Record coverage as incomplete; leave video classification pending |
| Spoken audio without checked transcript | Set `pending_audio_transcript`; do not finalize video topic or quality grade |
| Media timeout/invalid file | Keep failure evidence; inspect per-post marker before retry |
| Telegram upload failed | Inspect partial message IDs before any resend |
| Telegram sent but cloud sync failed | Reconcile Telegram IDs and history before resending |
| Missing local sent media | Check cleanup history; do not assume local archive exists |

Cloud sent history gates future crawls; it does not prove local files still exist.
The current batch path is not a general replay queue for failed local media.
Manual recovery must use a verified manifest and explicit task scope. Never
delete history or change source IDs to force a retry.

Do not infer inactivity from CAPTCHA, private visibility, or a failed request.
Do not run overlapping jobs against the same browser profile/debug port.

## 4. Scheduler and housekeeping

The repository plist schedules 06:00 in the Mac's local timezone, not necessarily
the operator's timezone. See [setup](setup.md#development-environment) for
installed wrapper, lock, log paths and status commands. Both manual and launchd
invocations of `run_daily.py` and `run_account_pools.py` coordinate via shared
`feedcrawler.runtime` locks (crawl/Chrome lock separate from morning ML lock).

Runtime data, browser profiles, sessions, archived databases, and upstream clones
are excluded from agent orientation. Ignored by Git does not mean disposable.
Inspect paths, size and ownership before requesting deletion; never classify a
database, session or media folder as garbage from its filename alone.

## 5. Account-pool workflow

The account-pool pilot is implemented locally; migration and deployment state
must still be checked separately. Run the maintenance worker without media
delivery:

```bash
cd app/feedcrawler-runner
.venv/bin/python run_account_pools.py --max-jobs 3
```

The worker claims manual shared-link intake jobs, stores bounded assessments as
`pending_review`, sends Telegram review cards to admin private chat, and performs
periodic lifecycle checks. Two separated `not_found` observations remove the legacy
Link, catalog route and pool memberships. Access failures remain retryable.

For the broader content warehouse design, see [design spec](specs/active/content-warehouse-v1.md).

1. Intake a profile/shared-post URL; resolve stable account/post identity.
2. Collect a bounded sample with source timestamps and coverage information.
3. Preserve observations/evidence; propose account and post assessments separately.
4. Present the exact assessment version for human approval or rejection.
5. Derive curated pools from approved account labels; keep unresolved evidence pending.
6. Monitor approved targets; validate and retain local media plus asset metadata.
7. Deliver directly to Telegram; record each destination/attempt and replica reference.
8. Sync metadata and reconcile local files, catalog, Telegram references, and history.
9. Verify restore before enabling retention cleanup. Keep review/history records.

Local source retention is required by the product goal. Capacity, file retention,
metadata backup, and restore objectives remain open design choices. Telegram
delivery success alone never authorizes removal of the retained server copy.
Automatic account archival thresholds from experiments are not adopted policy.
