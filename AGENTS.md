# API implementation guidance

Read `../AGENTS.md`, shared `../memory.md` and relevant API contracts before
changes. The parent orchestrates; Cody implements and tests. Preserve unrelated
dirty work, publication/season ownership and the established backend architecture.
No commit, push, deployment, source import or live write without explicit authority.

## Supabase Free-plan capacity

The user requires continued Free-plan hosting, substantial headroom below 500 MB,
and no local database or paid upgrade. Read
[docs/RETENTION-ARCHIVE.md](docs/RETENTION-ARCHIVE.md) and the current retention
contract before changing publication, question-index or enrichment writers.
Apply the shared capacity policy to the complete publish/index/maintenance cycle;
do not infer reusable space from unrelated heap/index allocations or an old cache's
document coverage. Preserve published history, rollback, audit identity and pinned
snapshot expiry. Keep observed live cleanup separate from undeployed prevention
code in reports and memory.

## Mandatory visual-consistency completion gate

API changes that alter rendered information, coverage, loading, error or empty
states must also pass the gate in
[../client/docs/UI-CONSISTENCY.md](../client/docs/UI-CONSISTENCY.md).
API tests alone do not prove client presentation correctness. Identify affected
consumers and obtain the parent's explicit desktop/mobile visual acceptance before
calling the whole feature finished. Record actual states and external screenshots;
missing or failed review means verification pending. For API-only work with no
rendered impact, record the specific N/A reason. Never invent browser evidence or
relabel earlier test executions as fresh runs.
