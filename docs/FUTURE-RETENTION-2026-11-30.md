# Future bounded retention — source checkpoint, 30 November 2026

## 7 December race scheduler retention fix

The retention gate now gives full-cycle capacity sizing a separate read-only allowance of 60 seconds total and up to 30 seconds per statement. The existing physical maintenance window remains 20 seconds with a 15-second statement cap. Session locks and capacity thresholds remain in force across both phases. Verified against the hosted archive in read-only mode. This source fix is pending release.

## 4 December Render deployment

Render deployed API commit `148bb9f` on 4 December 2026. The only new variable is `PUBLICATION_RETENTION_ENABLED`. It defaults to `true` and is explicitly set to `true` on the Render service. Saving it triggered a rebuild and redeploy. Render reported **Deploy succeeded | Live** and `/health/ready` returned HTTP 200. With retention enabled, the database connection must use a session or direct PostgreSQL endpoint on port 5432. [Render deployment](https://dashboard.render.com/web/srv-damhhhbm8hqs73d62b8g/deploys/dep-dc9ikcuc6qcc73bcaik0). The measured Qatar cycle below ran against Supabase before the Render release.

## 4 December live migration and full cycle

Only migration 007 was applied. A full Qatar replay published once and rebuilt the Ask index with 5,025 existing vectors. The previous active publication became rollback with the same complete record fingerprint. Retention finished and index integrity passed.

Live PostgreSQL allocation was 314,780,819 bytes before migration, 273,362,067 afterward, 354,299,027 at the highest recorded sample and 314,150,035 at completion. Sampling covered operation windows, with maintenance gaps between retry processes. The free-plan headroom was 145,700,973 bytes at the highest recorded sample and 185,849,965 bytes at completion.

Hosted timing exposed duplicate capacity estimation and expensive checks before already-mandatory maintenance. The patches retain session locks, deadline checks and post-maintenance admission. Independent review and 653 automated tests passed. At the time of this measured cycle, Render still ran the previous API release. The user retains commit and push authority.

## 4 December candidate and hosted replay

The publish writer now excludes incoming dataset keys from the old snapshot copy. The Ask writer moves unchanged compatible cache rows atomically and preserves their existing vector storage. The new manifest becomes ready in that transaction. Older retained snapshots can still use factual data and lexical fallback. Migration 007 removes the 41.42 MB HNSW index. Existing retrieval uses exact combined scoring and did not use HNSW in the hosted query plans.

The hosted scratch run used 13 Qatar datasets, 1,353 race records and 5,025 existing vectors. It reached 386.31 MB including scratch allocations and verified the rollback subset, inherited historical data and Qatar retrieval before rollback. The projected full-archive peak after migration is about 430.4 MB, leaving about 69.6 MB below the Free plan cap. The projected steady allocation is about 386.4 MB. Production still needs the migration and an authorised end-to-end measurement of the first full cycle.

## Live remediation is complete; prevention code is undeployed

The user requires Supabase Free, no paid upgrade and no local database. Initial
remediation met its stricter <=300,000,000-byte acceptance target: independently
measured DB263,253,139bytes; current/rollback dataset fields and original MD5 group
fingerprints unchanged; current4526datasets/55437records/3082aliases, rollback
4526datasets/54177records/3082aliases. Pointer,15PKs/RLS/ordering index and retained
5025-document text-embedding-3-small/1536 cache passed independent QA.

Current is 1ff2e277-53ad-4923-be03-95c2d2f09761; rollback is
75f97513-0eff-4311-a2d6-cf59d987f00b. Compatible cache publication is
f549eba1-8bdc-4728-8e92-1356adefc571; its old duplicate factual data is retired,
while all16 publication headers/audit IDs remain.

Private hosted recovery: f1-retention-archives/2026-11-30,423files,
144,875,064bytes,988925rows/15tables/16FK closures;347 external raw objects copied.
All files were separately downloaded through official UI and verified by hash/size,
gzip readback, counts/content hashes and FK closure. Manifest SHA256
7d76ce6ec85a4e469bca8822561ee74cb9da0bb41534076a0689178119a56142.
Original read-only PostgreSQL type conversion passed for all rows. Full native
SQL restore remains untested. This is not a full infrastructure/secrets/DR backup.

Parent resumed Render on SAME deployed68cba9356416727869d7ddf0ac0f4ff6ac5678ff,
not this dirty prevention source. Health/seasons/current2026summary+standings,
2000summary and rollback200 passed; retired pinned409 and CORS passed. Parent
browser Home showed Qatar29Nov/Round22, AbuDhabi6Dec countdown and championships.
DB remained263253139bytes after resume. Dashboard265.6MB DB,352MB WAL,170.1MB
system,total0.77GB/2GB; these units/times are separate from SQL DB bytes and the
144.9MB private Storage objects. Do not count WAL/Storage as application DB quota.
Evidence: external PARENT-HOSTED-VERIFICATION.json, POST-RESUME-HTTP.json and
after-cleanup-qa/AFTER-CLEANUP-VERIFICATION-2026-11-30T11-21-50-399Z.json.
No raw logs are duplicated in Git.

## Ownership, standards and actual inputs

Repair author: second Cody worker01a22bdd-6e73-7ea2-9f0e-a25a207f50ca, accepted
gpt-6.1-sol/medium; runtime/billing not independently verified. Main Cody owned live
initial ops, closed its pool/process, and is not editing these assigned future
files. Parent coordinates, owns shared memory and browser/release acceptance.
Reviewy independently reviews the final source. Original18 operator freeze
9da44ab629548872ee41678cac19ca0b3f9d9b11bd90b94689d3413a62983d3e remains unchanged;
these include config/package/initial services/tests, and were never edited here.

Read current root/API AGENTS (including updated Free-capacity rule), current shared
memory, host professional/backend routing, authoritative professional v2.4 and
backend v2.3 B01-B12, Cody skill assignments, package/tool configuration,
Reviewy's exact REVIEWY-FUTURE-RETENTION-REVIEW.md/25-file candidate, assigned
budget/rolling/archive/enrichment/question/indexer source and relevant callers/
tests, previous backend contract, actual parent completion evidence. External task
record FUTURE-REPAIRS-TASK.json binds references/ownership/expectations.
No UI implementation skill applies; no client source/design changed. Existing API
expiry behavior affects rendered states: parent future-release visual acceptance
remains distinct from the successful OLD-release browser proof above.

## Complete-cycle admission

The old publication-only guard admitted a466MB estimated peak that could leave a
420MB physical heap unable to index or refresh under its unrelated400MB gate.
The shared future service now measures physical DB allocation, source factual
row widths/counts, retained cache row widths, replaced dataset contributions,
per-relation main heap, each TOAST relation and each ordinary/TOAST index. It
projects3 factual slots (current,rollback,next),2 cache slots (retained,replacement),
permanent unrelated held rows, incoming allocation, independent audit/raw growth,
largest sequential index rebuild space and16MB safety reserve.

Each pool retains its own allocated bytes within actual DB size; free main-heap
bytes are not spent on TOAST or another index. Missing/incomplete pool metadata, JSON count/sum mismatches, missing/nonfinite scalar
metrics or absent compatible-cache calibration fail closed; there is no aggregate
allocation credit fallback. The per-pool mapping
is an allocation ESTIMATE using actual rows/physical sizes, not an exact free-page
map. Heap row-width padding, TOAST distributions and index key geometry need native
calibration; synthetic reuse is not proof of a production repeated-cycle bound.

Shared steady envelope is now strictly<450000000bytes, replacing the inconsistent
400MB publication/index/import-audit cutoffs. COMPLETE estimated cycle peak,
including temporary sequential rebuild and safety, must remain strictly<500000000.
This ceiling is not relaxed merely for current size: a cheaper isolated publication
cannot commit if the whole modeled cycle fails. Metadata starting an import uses
the same cycle projection; tiny optional audit/failure updates can be skipped near
the hard cap. No physical DB-size reduction is assumed from logical deletion or
ordinary VACUUM. Source observations/audit growth remain measured nonreusable
overhead and eventually need separate policy if they exhaust real capacity.

PublicationRepository still owns admission under7198401 before header/clone/raw
writes; no change to that caller was needed. Archive open/publish use the shared
guard. New enrichment workspace allocation checks reference/header/workspace bytes
AND the next cycle before its first INSERT; existing workspace inspection reserves
no second copy. Enrichment publish uses the same450MB constant. Index capacity is
checked before provider work, then measured again at replacement under7198401,
so an intervening publisher invalidates an advisory preflight safely.

## Rolling lifecycle and deadline

Existing7198403(importer),7198405(index),7198401(publication) lock order/session
identity contracts remain. Rolling roots retain current+parent rollback and
transitive dataset ownership; held/staging/workspace references remain protected.
Only enrolled rolling duplicates are marked before their factual rows are pruned.
Keep one latest compatible valid ready cache. Preserve headers and audit identities.
Public pinned retired data fails409 SNAPSHOT_EXPIRED through repository/read/
controller/analytics boundaries, including in-flight metadata→rows and ETag paths.

Every mutation transaction, each INSERT/UPDATE/DELETE/COMMIT, metadata stage and
physical command gets remaining-deadline statement timeout, capped15s inside the
default20s work window, rather than a fresh15s at19s. Deadline exhaustion returns
pending with acknowledged deletion counts; rollback/session-timeout reset/lock
cleanup still run. Their network/shutdown overhead is not a hard wall-clock proof.
A lost rolling COMMIT reports retirementOutcomeUnknown/discardConnection and
pendingRetirementRows separately from acknowledged committedRetirementRows.

Ordinary VACUUM and allowlisted sequential REINDEX remain bounded/resumable.
Acknowledged vacuum/index stages persist in policy. No automatic FULL rewrite,
TRUNCATE or DROP is added. A final fresh cycle measurement is mandatory before
complete; insufficient cycle space returns pending/CYCLE_CAPACITY_REQUIRES_REVIEW.
Publication/index work refuses pending maintenance. If safe capacity cannot be
re-established, preserve roots/cache and require separately reviewed maintenance.
Do not advertise this failure path as a proven indefinitely sustainable service.

## Index commit uncertainty

replacePublicationIndex preserves the existing atomic old/new ready-index
transaction. COMMIT acknowledgement loss is explicitly indexOutcomeUnknown/
indexMayHaveCommitted/discardConnection; discard the session, do not claim a
ROLLBACK disproves server commit. Pre-COMMIT SQL failure still rolls back; rollback
failure discards while preserving the original error. Indexer returns stable
QUESTION_INDEX_OUTCOME_UNKNOWN without overwriting a possibly committed ready
manifest as failed or automatically repeating provider work. A later build checks
manifest/source hash/integrity first; a committed ready index returns unchanged.

## Evidence and remaining acceptance

Initial five regression tests failed for the intended defects before implementation:
unsafe cycle admitted, workspace INSERTs unguarded, uncertain COMMIT unmarked,
indexer false failed-state write and late DELETE fresh timeout. External
FUTURE-REPAIRS-RED.log preserves this. The expanded18-case repair suite exercises two synthetic complete
allocation cycles with interior reuse/no fake file shrink, noninterchangeable pools,
missing metrics, intervening publisher, existing workspace inspection, pending/
resumed maintenance, unknown rolling commit and ready-index retry without duplicate
synthetic embed. Synthetic embedding/query fixtures make no provider/SQL connection.
Targeted lint/format/native syntax/OpenAPI and focused fixture API/lifecycle checks
are recorded against the final candidate externally; exact results/hashes go in
FUTURE-REPAIRS-HANDOFF.json. Self-checks are not Reviewy acceptance.

Native PostgreSQL execution of the new capacity query, physical allocator
calibration, real repeated publish/index cycles, production concurrency/WAL
headroom and future-release browser acceptance are NOT performed by this worker.
They remain explicit future acceptance evidence; initial live cleanup PASS does not
supply them. No API/database/model/provider release occurred here, no paid calls,
local DB, source import, commit/push/deploy, or persistent service/browser/FileZilla.
Parent's live cleanup/restart is separate. Parent updates shared memory from this
checkpoint and Reviewy's final scoped verdict.

## Current source projection and revised review candidate

The first95c8 code review correctly returned two P1 gaps: absent-pool aggregate
reuse credit and projecting next index content from an older cache. That freeze
is invalid. Revised code freeze1fba9b8cccfca8d861b66ee2504186734c7d1a02201da99f803f52e390302c2b
is sent independently to Reviewy, with exact10-file hashes and18 passing repairs
in external FUTURE-REPAIRS-CODE-FREEZE-V2.json. No operator18 bytes changed.

New narrow src/questions/index-source.js reads ALL current dataset metadata and
unchanged semantic rows, overlays incoming sets, and calls the existing shared
buildQuestionDocuments. No legacy-cache coverage assumption. Cursors FETCH100,
WITHOUT HOLD;256KiB metadata/1MiB semantic per-row guards,32MB input,10000documents
and4Mcharacters fail explicitly, never truncate8500 to8000. Both success and
failure close cursors; caller transaction rollback is the final safeguard.
Workspace/import-audit and rolling final-cycle checks use the same full projection.

The measured evidence-bound test records263253139 DB bytes,97061508 cache restore
delta,109614 records/9052datasets/6164aliases and5025vectors. Per-pool physical
splits were unknown at that checkpoint and are never invented. Parent now
authorises Reviewy to collect bounded native read-only metrics/full projection
and run two modeled cycles; that report is pending. No live write cycle, provider
call, DDL or future code deployment is authorised or claimed by those checks.
