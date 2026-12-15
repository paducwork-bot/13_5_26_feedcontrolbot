# Specs

Specs define bounded work, current/target behavior, acceptance and evidence.
Read only the spec relevant to the task.

## Current index

| Status | Spec | Scope |
| --- | --- | --- |
| Active implementation | [Account pools](active/account-pools-v1.md) | Manual intake, review, pool projection and lifecycle checks |
| Active implementation (partial) | [Content warehouse](active/content-warehouse-v1.md) | Local Video Warehouse + assessment implemented; remote replica/cloud projection remain Proposed |
| Active implementation | [Rub-Web recommendation & dashboard](active/rub-web-recommendation-v1.md) | TikTok-style behavioral feed engine for `rub-web`, two-profile local dashboard, and warehouse auto-enrichment |
| Active implementation | [Subtitle learning & OnlyDict parity](active/subtitle-learning-v1.md) | Multi-language `sub_pack.json` (Vietnamese + non-Latin readings), OnlyDict desktop/mobile subtitle UI & settings, and cross-project merge blueprint |
| Active implementation (`S0`–`S4`, partial `S2b`) | [Adaptive language feed (`rub-reco-v3`)](active/adaptive-language-feed-v3.md) | Local profiles, Shadow Inspector, OnlyDict SSO, Cloze and adaptive ranking implemented. Receiver-side deduplication remains Proposed |
| Active implementation (Phase 1–3; Phase 4–5 Proposed) | [Focus deep learning (`rub-reco-v4.0`)](active/focus-deep-learning-v4.md) | Persistent 0–100 Focus state, ±3 hysteresis, duration curve, strict single-language immersion, Mid-Video Quick Check, and 2-Slide Rapid Recall |
| Proposed | [Rub recommendation AI safeguards](backlog/rub-reco-ai-safety.md) | Read-only analysis, limited experiments and independent validation. No AI optimizer enabled |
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
- Include an inline `mermaid` diagram only for complex multi-stage pipelines, scoring models, or state machines; skip diagrams for simple flows and never place diagrams in bootstrap files (`AGENTS.md`, `current-state.md`).
- When complete, update [current state](../current-state.md), record validation,
  and move to done/ while repairing inbound links.
