# Specs

Specs define bounded work, current/target behavior, acceptance and evidence.
Read only the spec relevant to the task.

## Current index

| Status | Spec | Scope |
| --- | --- | --- |
| Active implementation | [Account pools](active/account-pools-v1.md) | Intake, review, discovery, pool projection and lifecycle checks |
| Active design only | [Content warehouse](active/content-warehouse-v1.md) | Catalog, review, local retention and Telegram replicas; no implementation |
| Backlog | [Runner cleanup](backlog/runner-cleanup.md) | Shared helpers, path consistency and manifest retention |
| Partially implemented / backlog | [TikTok metrics](backlog/tiktok-message-metrics.md) | Formatting exists; broader verification deferred |
| Done | [Pipeline replan](done/feedcrawler-pipeline-replan.md) | Stage manifests and orchestration |
| Done | [Direct TikTok/Douyin](done/direct-tiktok-douyin.md) | Direct provider replacement |
| Done | [Short-video subtitles](done/shortvideo-subtitles.md) | Optional local subtitle sidecars |
| Done | [YouTube comparison](done/youtube-download-comparison.md) | Direct downloader (YouTube later activated in allowlist) |

## Lifecycle

- Backlog: deferred work; no commitment to implement now.
- Active design: design is underway; implementation has not begun.
- Active implementation: bounded implementation authorized by the task.
- Done: scoped work validated; deployment state is recorded separately.
- Cancelled/superseded: retain a dated note and link to replacement; not active.

Folders describe the work stage; the header states design versus implementation.
Existing specs retain their historical headings; new work follows the template.

## Required sections

```markdown
# Feature name

Status: Backlog | Active design | Active implementation | Done | Cancelled.
Updated: YYYY-MM-DD.

## Objective
## Current behavior
## Target behavior
## Scope and non-goals
## Invariants
## Implementation slices
## Acceptance checks
## Validation
## Related documents
```

## Rules

- Use the [domain model](../domain-model.md) vocabulary.
- A spec is not proof of implementation or deployment.
- Resolve ownership/storage/identity/API decisions in an ADR before implementation.
- Do not silently promote experimental labels or thresholds into product policy.
- Keep reports, raw outputs and secrets out of specs; link to relevant evidence.
- When complete, update [current state](../current-state.md), record validation,
  and move to done/ while repairing inbound links.
