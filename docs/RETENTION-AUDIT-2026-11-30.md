# Database capacity: investigation, completed initial cleanup and future prevention

## Current checkpoint — 30 November 2026

Initial cleanup and protected-data QA passed at263253139 SQL DB bytes; parent resumed
Render on existing68cba93, with HTTP/browser/CORS checks passing and no new code
deployed. Keep current1ff2e277-53ad-4923-be03-95c2d2f09761, rollback
75f97513-0eff-4311-a2d6-cf59d987f00b and one compatible5025-vector cache
f549eba1-8bdc-4728-8e92-1356adefc571. Private423-file recovery archive and remote
readback passed; full native SQL restore remains untested. Current future source,
whole-cycle450MBsteady/500MBpeak admission, default-enabled policy, automatic
bounded rolling maintenance,409 expiry, repair checks and honest deployment/QA
limits are recorded in [FUTURE-RETENTION-2026-11-30.md](FUTURE-RETENTION-2026-11-30.md).
Parent evidence PARENT-HOSTED-VERIFICATION.json/POST-RESUME-HTTP.json remains external.

The sections below preserve dated historical investigation/preparation evidence;
their old readonly/default-off/unwired and pending-live statements are superseded
by this current checkpoint and the linked future contract.

## Historical investigation inputs

Task: F1 database quota, 30 November 2026; Cody implementation, parent coordination,
independent Reviewy acceptance pending. Configured/accepted gpt-6.1-sol / medium;
runtime and billing are not independently verified. No UI or HTTP behavior changes
in the initial audit: visual/theme gates do not apply.

Read inputs: API/root AGENTS.md, current root memory (5 November checkpoint), host
ROLE_PROFESSIONAL_STANDARDS.md, BACKEND_ENGINEERING_POLICY.md, SKILL_ASSIGNMENTS.md
Cody section; authoritative framework role standards v2.4 and backend v2.3 at
`C:/Users/garya/OneDrive/Documents/ChatGPT/AI-Coding/outputs/codex-development-workflow/standards`.
Also read migrations 001–005, publication/archive/enrichment/question repositories,
database/environment configuration, read service, sync and index lifecycle,
ENRICHMENT-RETENTION.md, ARCHIVE-HOLD.md and parent/Reviewy investigation records.
No matching UI skill applies. Backend B01–B12 mappings are in
`backend/architecture.json`; ready passed before implementation. Independent
acceptance is outstanding, not supplied by ready or self-tests.

## Initial frozen audit

Run `node --env-file=.env scripts/audit-retention.js` from the API directory.
It accepts no arguments, requires TLS through the existing verified pool, uses
repeatable-read READ ONLY with bounded statements, prints only aggregate/identity
inventory and closes its transaction/connection/pool. No mutation operation exists.

Nine synthetic tests passed; scoped ESLint, Prettier check, native syntax checks
for service/CLI/tests and git diff check passed. Tests were written before the
implementation; initial red was missing exports, not an observed production defect.
No local database or live test fixtures were created. No full API suite was run.

External evidence root:
`C:/Users/garya/OneDrive/Documents/ChatGPT/F1/database-capacity-2026-11-30/evidence`.
See retention-red.txt, retention-green.txt, retention-lint.txt,
retention-format.txt, retention-syntax-*.txt, retention-ready.txt and
retention-audit-frozen-candidate.json. The gate's conservative inventory includes
legacy source/configuration; that inventory is not a claim to have reviewed the
whole API. Mandatory independent acceptance remains pending. Raw evidence remains
outside Git; the stock accept gate requires project-relative evidence artifacts,
so parent must resolve that placement constraint without misrepresenting acceptance.

Hosted read-only run at 09:45:33 UTC: PostgreSQL 17.6,
1,495,583,891 database bytes, transaction_read_only=on. Strict candidate list is
empty: all 16 publications are protected. Forty-eight linked sync runs retain
versions; ten publications have only audit dependencies beyond the hard roots.
Original run preceded the final stricter FK-definition matching; no second hosted
run is claimed. The final policy also blocks candidates for any unknown public
inbound FK or absent rollback.

Hard roots include active `1ff2e277-53ad-4923-be03-95c2d2f09761`, newest rollback
`75f97513-0eff-4311-a2d6-cf59d987f00b`, held workspace
`0cb67f6f-26e8-4f25-b53b-a6ac12fff411`, base
`5d98676d-ede1-41f5-9a85-ce96de4cdb29`, workspace public-at-creation
`ebcb8bc2-8a77-4e6f-ac49-ea997921278c` and latest old ready index
`f549eba1-8bdc-4728-8e92-1356adefc571`. Active has neither a manifest nor documents.
The source embedding contract is text-embedding-3-small, 1536 dimensions; no paid
regeneration is authorized. Retained recovery index is not a verified active index.

Even hypothetical approved audit detachment estimates 654,070,020 retained bytes
and 737,512,692 during the next full clone, before WAL/new index growth. These
numbers allocate current relation sizes by measured row width; they include
proportional bloat/index allocation and are neither compacted sizes nor lower
bounds. Logical deletion guarantees zero immediate physical savings.

## Historical preparation: expanded plan and local implementation

The parent subsequently authorized recovery export files and a bounded retirement
implementation, while retaining the prohibition on live database writes. A second
Cody worker owns the exporter service/CLI/tests and RETENTION-ARCHIVE.md; this
worker left its initial exporter tests/placeholders for that owner. Do not combine
the workers' check results or imply that this worker ran the actual archive export.

Local `publication-retirement.js` now provides a pure reviewed-plan generator and
inactive-by-default mark/prune service. It preserves current/rollback dataset
closure, all publication headers and audit links, and the last ready index's
vectors. Existing activation holds provide old-server compatibility for new pinned
requests: no deployment is needed for that existing exclusion to return the
existing SNAPSHOT_EXPIRED response. Marking uses provenance.retention_retirement
without overwriting an existing different retirement plan. No migration is added.

Apply requires exact plan hash, matching recovery receipt and an injected recovery
verification capability. Prune additionally requires stopped/drained traffic and
an injected live headroom capability. There is deliberately no unauthenticated
JSON boolean-to-delete CLI adapter: exporter/download/source-match verification
and operational drain/headroom integration remain pending. Import/index/publication
session locks are acquired in order 7198403,7198405,7198401 on the same connection.
Each bounded deletion transaction rechecks roots, publication inventory, protected
refs and FK definitions. Empty preceding stages do not consume the mutation batch
budget; a retry can progress to later tables. No TRUNCATE, DROP or VACUUM runs here.
Pruning never claims completion or physical shrink; partial committed deletion
counts accompany a later failure. Tests are synthetic JavaScript objects, not DBs.

`publication-storage-budget.js` adds an admission check to ordinary
PublicationRepository.publish after its publication lock and before any new header
or clone insertion. The initial candidate defaulted to false. The deployed configuration defaults to true and accepts only explicit true/false. See the [Render checkpoint](FUTURE-RETENTION-2026-11-30.md#4-december-render-deployment). Existing pool consumers inherit
the nonsecret policy. Fixed ceilings are 400,000,000 steady bytes and 500,000,000
estimated peak bytes, with conservative copy/incoming/index/safety reservations.
Over-budget publishes fail with existing 503 SERVICE_UNAVAILABLE semantics before
insertion. This is an admission estimate, not a hard allocation/WAL bound, physical
shrink guarantee or complete cap across other writers. Archive/enrichment/index
writers and background platform growth still need corresponding assessment before
claiming sustainable service. No environment was enabled or deployed. Automatic
postcommit pruning is intentionally not wired: it cannot bypass verified recovery
or reacquire the import lock from another session. That integration remains pending.

External retirement-capacity-scenarios.json applies the original hosted inventory
to current + rollback facts and vector-only recovery cache: approximately
273,726,449 allocated bytes, 357,169,121 with the next comparable clone, about
434 MB with another comparable 77 MB index. This is promising for the requested
400 MB target; compacted sizes and actual steady-state behavior remain unproven.
Keeping the cache publication's full factual snapshot instead estimates 354.6 MB
before another clone/index, which is unnecessary. Retired cache headers can retain
question vectors for existing reusableEmbeddings without exposing old facts.

The parent proposed, for independent review only, exporting all vectors then
truncating archived question documents and dropping only the nonconstraint ordering
index to release rewrite headroom, followed by bounded retirement and targeted
compaction/rebuild/restore. No such DDL or data mutation has run. The scenario uses
the measured 231,743,488-byte question relation and a parent-estimated 231 MB ordering
index; exact individual index size/DDL, WAL, live disk and restored-cache headroom
must be measured before approval. The same initial rewrite does not fit the current
rounded 160 MB headroom, while the hypothetical release-first scenario fits its
explicit reserve assumptions. WAL reserves are not upper bounds.

1. Export a consistent, bounded, application-only recovery archive and original
   vectors, preserving IDs/metadata and dependency links. Use gzip JSONL parts
   below 40 MB and a final manifest with schema, counts and checksums. Parent
   uploads to private hosted `f1-retention-archives`; verify downloaded bytes.
   Parser/hash/key-closure checks do not prove a PostgreSQL restore. External raw
   descriptors require their original files; missing file contents stay explicit.
2. Keep active plus newest rollback and their complete data dependency closure
   online. Unused held workspace retirement is now requested, but deleting its
   unique data remains blocked by recovery proof and reviewed implementation.
   Preserve all historical seasons required by the current application; retiring
   publication versions is not deleting years from current data.
3. Add explicit retirement metadata while retaining original publication headers,
   hashes, provenance and audit foreign keys. Preserve workspace/manifest/hold
   originals in recovery before removing live-only dependency edges. Never null
   audit links to bypass constraints. Existing pinned links to retired versions
   return 409 SNAPSHOT_EXPIRED and restart against current data; a retained header
   must never advertise an empty complete snapshot.
4. A guarded CLI defaults to dry-run. Apply requires the exact reviewed plan hash,
   verified remote recovery manifest, current/rollback identity recheck, known
   schema and importer/index coordination. Existing lock keys are importer
   7198403, publication transaction 7198401 and index builder 7198405. Lock order,
   scope and in-flight readers need explicit tests; holding a lock the writer
   acquires on a different session would deadlock and is not acceptable.
5. Mark retirement before bounded, resumable row deletion, retaining audit
   headers. Reader checks must reject retired data even for requests that already
   resolved a snapshot; test retirement between metadata and record reads. Do not
   rely only on a snapshot lookup or unproven grace period. Use small committed
   batches and abort on changed roots, unknown dependencies or insufficient
   observed disk/WAL reserve. No automatic VACUUM FULL or global rewrite.
6. Default retention maintenance inactive until reviewed. Add a writer admission
   guard for a 400 MB steady-state target and <500 MB including next clone/index
   reserve. Check actual physical database size and transient reserves under the
   correct publication lock before copying. Postcommit cleanup failure must
   report a committed publication, not imply rollback or trigger a second publish.
   Gate index growth too; clone guard alone cannot establish a database cap.
7. Initial physical shrink needs a separate, measured maintenance sequence.
   Browser disk 1.74/2 GB leaves only about 160 MB before the 95% safeguard in
   decimal units; rounding/unit uncertainty matters. Bulk deletion WAL, table
   copies and rebuilt indexes can exceed this. Stop and remeasure between phases;
   never promise that small batches eliminate accumulated WAL. Ordinary vacuum
   usually makes space reusable rather than shrinking the file. No method is
   approved until its transient headroom and recovery requirements are reviewed.

Targeted verification for the new phase: wrong/stale plan, wrong/missing archive,
active/rollback protection, held uniqueness, audit IDs, transitive references,
retired snapshot/evidence/cursor behavior, in-flight reads, competing importer and
index locks, partial batch retry, interrupted cleanup, exhausted storage budget,
postcommit failure semantics, no provider calls, unchanged historical year/key/row
inventories, vectors and archive tamper/truncation. Every source repair requires
same-candidate Reviewy re-review. Source changes, schema migration, deployment and
live retirement are distinct steps; no live write has been authorized yet.

Current official references checked 30 November:
[Supabase database/disk guidance](https://supabase.com/docs/guides/platform/database-size)
(updated 18 November; 500 MB organizational daily-average fair use is distinct from
the fixed 2 GB disk/95% safeguard), and
[PostgreSQL 17 vacuum guidance](https://www.postgresql.org/docs/17/routine-vacuuming.html).
Billing cycle 6 November–6 December/restriction 7 December comes from the parent
browser record. Shrinking today does not necessarily clear the cycle average.

Cleanup: audit connection and pool closed; no services, browser tabs or FileZilla
connections created. No local DB, dump, import, paid calls, commit/push/deploy or
live write by this worker. The separately assigned exporter may now create
authorized recovery files; its owner records that execution. Parent owns shared
running memory and browser/upload coordination.
