# Project OS

Canonical project knowledge. Start with AGENTS.md and current-state.md, then use
one task route below. Do not read every document to begin a task.

## Reading routes

| Task | Read |
| --- | --- |
| Product scope | [Context](context.md) |
| Implementation | [Engineering](engineering.md) and the relevant [spec](specs/README.md) |
| Architecture, API or schema | [Architecture](architecture.md) and [decisions](decisions/README.md) |
| Setup or execution | [Setup](setup.md), [operations](operations.md), [safety](safety.md) |
| Account/video design | [Domain model](domain-model.md) and [warehouse spec](specs/active/content-warehouse-v1.md) |
| Experiments | [Account pools](../experiments/account-pools/README.md) |
| Earlier results | [Research index](../referral/README.md); read only a named result |

## Document ownership

| Fact | Single canonical owner |
| --- | --- |
| Product intent and scope | context.md |
| Current capability, blockers and deployment unknowns | current-state.md |
| Target entity vocabulary and identity rules | domain-model.md |
| Current code/API/database boundaries | architecture.md |
| Installation, configuration and scheduler paths | setup.md |
| Operator execution, recovery and retention caveats | operations.md |
| Coding, tests and change completion | engineering.md |
| Secrets, remote actions and destructive changes | safety.md |
| Why an architectural choice was accepted | decisions/README.md |
| Work status, acceptance and implementation limits | The relevant spec |

App READMEs are app-specific quick starts/references. Link to canonical policy;
do not copy whole domain or process sections into them.

## Context budget

- Always-read files: AGENTS.md (<=80 lines), current-state.md (<=80), this map
  (<=100). Combined ceiling: 260 lines, before the task-specific route.
- Route documents are loaded only for the task; read relevant source next.
- Keep new canonical topic documents below 180 lines where practical. Split by
  reader need only when the content genuinely exceeds that scope.
- Do not append session transcripts or full test histories to current-state.
  Keep the latest relevant result and link to historical evidence outside Project OS.
- Existing long architecture/setup references are on-demand, not bootstrap context.
- Never read node_modules, .venv, browser profiles, data, logs, vendor source or
  ignored upstream checkouts recursively during orientation.

## Authority and status

Current behavior must match code/tests. Remote behavior needs remote evidence;
a local edit is not a deployment. If docs disagree with code, record the drift
and correct the reference; do not silently treat the code as product approval.

Proposed/Planned describes unimplemented work. Historical research does not
override current policy. Runtime data is not documentation or a catalog.

## Change workflow

1. Identify the task route and current versus proposed behavior.
2. Read the relevant spec before implementation; consult decisions before
   changing architecture, identity, storage, or interfaces.
3. Make scoped changes and update the canonical owner of each changed fact.
4. Record current validation and deployment unknowns; preserve unrelated edits.
5. Keep reports under ignored reports/ or runner DATA_DIR, never Project OS.
6. Run offline documentation checks from repository root:

```bash
python3 tools/check_docs.py
git diff --check
```

The checker validates local Markdown file links, bootstrap line limits and
tracked artifact exclusions. It does not prove runtime correctness. Application
checks are required for application changes; docs-only work does not need live runs.

## History and cleanup

Completed specs and provenance/license files are retained references, not trash.
Historical notes should be dated and linked from an index. A superseded file
must point to its replacement. Do not delete historical evidence to reduce
context; exclude it from the default route instead.

Ignored caches may be regenerable, but databases, sessions and media need ownership
and retention checks. Deletion requires explicit scope and approval under safety rules.
