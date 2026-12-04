# F1 quota recovery archive — actualremediation30Nov

Task: F1quota actualremediation30Nov; bounded backup Cody worker. Parent coordinates
Halley (audit/retention core) and independent Reviewy Maxwell. Ownership is ONLY
scripts/export-retention-archive.js, src/services/retention-archive.js,
tests/retention-archive.test.js and this file. No package/shared-core/architecture/
memory edits. Parent must merge the checkpoint below into running memory.

Requested launch: gpt-6.1-sol / medium. This session exposes no independent resolved
runtime/model or billing verification; no substitution or delegation was performed.

## Actual inputs and applicable standards

Read root AGENTS.md, current capacity section of ../memory.md, API AGENTS.md,
package.json, eslint.config.js, src/config/{env,database}.js,
scripts/{audit-retention,migrate}.js, src/storage/bounded-raw-store.js,
src/models/dataset.js, the observation writer in
src/repositories/enrichment.repository.js, all local migration names and relevant
DDL (001 and 005), and Halley's docs/backend/architecture.json. Local migration
inventory at implementation: 001–006; live ledger not queried by this worker yet.
The exporter inventories and copies every local SQL file at run time and records
missing live-ledger filenames, including a possible 007, as recovery blockers.

Host inputs read:
C:/Users/garya/.codex/agents/ROLE_PROFESSIONAL_STANDARDS.md,
BACKEND_ENGINEERING_POLICY.md and SKILL_ASSIGNMENTS.md (Cody section).
Authoritative portable inputs read at
C:/Users/garya/OneDrive/Documents/ChatGPT/AI-Coding/outputs/codex-development-workflow/standards/:
ROLE_PROFESSIONAL_STANDARDS.md v2.4 and BACKEND_ENGINEERING_POLICY.md v2.3.
Cody implementation, verification, evidence and independent acceptance obligations
apply. No matching UI/artifact skill is needed. UI/theme/visual gates do not apply:
this new standalone operator CLI changes no HTTP endpoint or rendered information.

Official references actually read:
[PostgreSQL 17 DECLARE](https://www.postgresql.org/docs/17/sql-declare.html) and
[PostgreSQL 17 JSON conversion](https://www.postgresql.org/docs/17/functions-json.html).
Node22 zlib documentation fetch was unavailable; native runtime synthetic gzip
readback checks provide execution evidence, not a substitute documentation claim.
Actual server version/extensions are captured on export; server compatibility and
permissions remain untested until an approved live read.

B01/B04: CLI owns arguments/config/pool, service owns snapshot/archive/validation.
B02: reject unknown CLI args, out-of-scope paths, unknown tables, malformed envelopes,
path traversal, incompatible FK metadata, count/checksum mismatch and resource limits.
B03: operator credentials only; no HTTP/public operation or new grant; require existing
verified-TLS pool, disable row-security filtering so insufficient access fails closed.
B05: fixed allowlisted identifiers, parameterised type-check values, one REPEATABLE
READ READ ONLY snapshot, transaction-local settings, NO SCROLL WITHOUT HOLD cursor,
no COPY/DDL/write query; atomic completion marker after all checks and rollback.
B06: bounded statements/idle transaction, no retries; preserve errors; rollback and
discard connection on rollback failure; caller ends pool. No resumable partial archive.
B07: no payloads, credentials or database URL in CLI logs. Manifest and archive contain
private application data: only authorised external backup directory and private bucket.
B08/B11: existing locked Node22/pg stack, no dependencies or package changes; targeted
lint, format, syntax and tests. B09: new versioned JSON-text archive/CLI, no API change.
B10: synthetic corruption, orphan, count, limits, transaction, late-type-failure and
schema-boundary regressions. No DB-backed fixture writes or paid calls.
B12: actual references, bounded inventory, honest unknowns and independent acceptance.
Repeated output path is refused; concurrent exports need distinct new directories.
Concurrent DB writes are not blocked; the pinned repeatable-read snapshot is the
archive boundary. Retention cleanup needs the parent's separate writer coordination
and current/rollback before-fingerprint checks.

## Commands and authority

Working directory: C:/xampp/htdocs/WebSitesDesigns/developments/f1-circuit/api

No production connection is opened by dry-run or offline verify:

```powershell
node scripts/export-retention-archive.js --dry-run "C:/Users/garya/OneDrive/Documents/ChatGPT/F1/database-capacity-2026-11-30/archive-upload/archive-01"
```

Only after parent light-review approval or Reviewy review, export using the existing
API .env and verified-TLS pool:

```powershell
node --env-file=.env scripts/export-retention-archive.js --export "C:/Users/garya/OneDrive/Documents/ChatGPT/F1/database-capacity-2026-11-30/archive-upload/archive-01"
node scripts/export-retention-archive.js --verify "C:/Users/garya/OneDrive/Documents/ChatGPT/F1/database-capacity-2026-11-30/archive-upload/archive-01"
```

A nonexisting leaf directory is mandatory. On failure preserve the partial directory
as incomplete evidence; use a new name for a retry after review. Never upload a
partial directory as complete. No local PostgreSQL engine/database, new project,
migration, source import, DB write, Storage API write, paid call or release is used.

## Format and bounded validation

Manifest format f1-logical-json-text-v1; every JSONL line is
{ "table": "<allowlisted table>", "json": "<original PostgreSQL row_to_json text>" }.
Preserving the inner text avoids JavaScript rounding of large numbers and retains
IDs, nulls, provenance, timestamps and vector values. Consumers must parse the
inner json with a lossless number parser or PostgreSQL, never reserialise it through
JavaScript Number when preparing recovery data.

All 15 declared application tables are archived, including empty-table counts.
Unknown public tables or cross-schema FK dependencies block the export. Snapshot
includes pinned transaction clock/current publication/version/snapshot identifier.
Capture column types/defaults/generated/identity/nullability, live constraints and
FK column mappings, index definitions and extension versions; schema SHA-256 binds
that metadata. Copy local authoritative migration SQL with SHA-256 and live-ledger
matching status. Inventory source/config hashes and Node/zlib versions.

Rows use declared server cursors, FETCH FORWARD 100, no table sort/whole-table JSON
aggregate. Individual row JSON is capped at 1 MiB (server CASE returns NULL above
this); this deliberate conservative limit fails explicitly before completion.
A FETCH therefore bounds returned JSON text to 100 MiB, with additional bounded
driver/string/object overhead. Chunk raw JSONL budget is 20 MiB; gzip output is
checked strictly below 40 MiB. A row that cannot fit fails, never splits silently.
Compression/readback buffers one bounded chunk; it does not load entire tables.
Up to 10,000 chunks, 10,000 raw descriptors and a 16 MiB manifest; FK key index up to
1,000,000 distinct target keys / 128 MiB serialized key material, plus JS overhead.
Exceeding any limit aborts completion. Metadata inventories are expected to remain
small for this fixed application schema, not a general arbitrary-schema exporter.

Each table owns flat unique names like publications--part000001.jsonl.gz.
Manifest lists compressed/uncompressed SHA-256, byte lengths, row counts, per-table
original-text stream SHA-256 and same-snapshot SELECT count(_) counts.
Independent verifier opens files anew, checks both hashes/lengths, parses every line,
rechecks table stream counts/hashes, builds only FK target-key sets and rereads all
chunks for complete discovered-FK closure (MATCH SIMPLE/FULL null handling).
Only full, validated readback permits manifest.json to appear via atomic rename.
The exporter also uses parsed archive row JSON in bounded parameterised
SELECT count(_) FROM jsonb_populate_recordset(NULL::public.<allowlisted_table>,$1::jsonb)
batches under the original read-only snapshot. The final batch, transaction rollback
and all checks precede the completion marker. A type conversion error leaves no
manifest. Type conversion does not exercise INSERT constraints, generated-column
write rules, triggers, permissions in a rebuilt DB or a complete SQL restore.

## External raw-cache and recovery limits

The actual existing raw-store contract is source_observations.payload with
storage=external-gzip and content-addressed key/checksum/uncompressedBytes. Resolver:
.cache/openf1-raw/<sha256>.json.gz relative to the API project. Each unique descriptor
gets a manifest rawObjects entry with relative sourcePath, resolved/status and copied
file where successful. Resolve real path within the approved raw root; verify gzip
uncompressed length/content checksum before copying a flat raw-NNNNNN.gz file.
Unavailable or corrupt objects retain descriptors and explicit recovery blockers.
This inventories that actual code contract, not arbitrary external disks/URLs or
provider upstream data. Embedded observation payloads remain in the logical rows.
There is no filesystem scan or network raw-source import.

knownRecoveryInputsPresent means only that no missing migration/raw objects were
detected by this declared inventory. It never means tested full recovery. Unknown or
missing raw objects must be reconciled by the parent and Reviewy; normalized dataset
rows remain authoritative and fully archived independently. This is not a full DR
backup: it excludes unreferenced raw files, secrets/roles/grants/infrastructure,
Supabase platform schemas/services and any complete restore execution.

## UI upload and remote verification contract

Manifest storage contract: PRIVATE bucket f1-retention-archives, prefix 2026-11-30,
flat layout. All listed files are relative flat names, with no absolute Windows
source paths or credentials in the manifest. Use a fresh/empty prefix if any same
names already exist; do not overwrite or mix prior candidates.

Parent owns upload through the official signed-in UI. Select all part files and
listed SQL/raw payload files in one multi-file chooser; upload manifest.json last.
Do not upload .tmp files, incomplete files or unrelated evidence logs. No Storage API,
credential extraction or policy changes are authorised to this worker.

Parent then downloads every manifest-listed object via official UI into a fresh
external directory (for example archive-upload/remote-readback-01), compares the
downloaded manifest SHA-256 to the original frozen manifest hash, and runs offline
--verify on that directory. Compare remote objects against original manifest hashes.
The local-only verifier cannot attest remote bytes before this download evidence.
Remote readback plus original counts/content hashes, complete FK closure and bounded
SQL type/schema checks supports the documented limited-assurance backup decision
reported by Reviewy, not a full restore claim. Parent/Reviewy decide whether that
evidence and any raw/migration blockers permit separately authorised SQL cleanup.

## Test-first, checks, handoff and cleanup

Initial test run failed at module import because the empty service did not export
the required API. Tests were then implemented against concrete independent expected
counts/values/corruption/closure outcomes; initial five passed after implementation,
with two mocked snapshot tests added afterward. No live-database test had run at
that initial handoff; the approved actual-export checkpoint below supersedes it.

Pre-implementation ready gate passed:
ready-for-backend-implementation, candidate
93ffef501b6567012c77e9719da6e7fb0388d090f4865b1a9e57c93b6ed253ca, 217 files.
This is historical pre-edit readiness, not final candidate acceptance.
Parent owns shared backend contract/evidence integration; this worker does not
write concurrent architecture/quality records. Reviewy must review the actual
frozen source and all B01–B12 rules; accept gate remains pending.

Current quality evidence and per-file freeze hashes are supplied in external
archive-upload/exporter-evidence. These logs are implementation evidence, not
archive payloads. Actual export, actual live schema/ledger/type conversion, private
bucket upload, remote readback and independent same-candidate acceptance were not
performed by this worker at initial handoff.

Historical initial handoff: Bounded archive exporter implemented and targeted
checks recorded; no production DB connection or export yet, no local database,
Storage API write, commit/push/deploy/source import or paid call. Review/export/
remote-readback/limited-assurance cleanup decision pending. No browser/FileZilla or
local service was started; synthetic temporary test directories are removed in
finally. No task-owned processes/connections remain; unrelated work was preserved.

## Approved actual export and offline verification — 30 November 2026

Parent light-review explicitly approved the actual production read-only export.
First attempt at 10:00:41Z failed safely before creating archive-01:
Unsupported foreign key metadata. Read-only diagnosis showed pg decoded PostgreSQL
catalog name[] (OID1003) as strings. Both FK catalog ARRAY subqueries now cast
attname::text, yielding pg-supported text[] (OID1009). The regression uses the real
pg type parsers: before repair, 5 tests passed / 2 failed with the observed metadata
error; after repair, all 7 passed, plus targeted lint/format/native syntax checks.
This two-cast repair and regression require independent re-review before cleanup.

Successful export: 10:01:57.635Z–10:17:44.261Z. Existing .env, verified TLS, one
REPEATABLE READ READ ONLY transaction, all 15 tables. Exactly 988,925 rows streamed,
counted and type-converted; 90,973 referenced target keys indexed; discovered FK
closure and full gzip readback passed. Transaction rolled back and pool closed.
PostgreSQL server_version_num=170006. Live ledger contained only local migrations
001–006; no missing SQL or declared raw-cache recovery blockers were detected.

Output leaf (temporary backup files, never a local DB):
C:/Users/garya/OneDrive/Documents/ChatGPT/F1/database-capacity-2026-11-30/archive-upload/archive-01.
423 files: 69 table-prefixed gzip JSONL chunks, 6 SQL copies, 347 verified external
raw gzip copies and manifest.json. All 347 declared raw descriptors resolved and
were copied; this does not cover unreferenced raw files or unknown external sources.
Total 144,875,064 bytes; largest file 6,925,750 bytes, safely below 40 MiB.
Manifest SHA-256:
7d76ce6ec85a4e469bca8822561ee74cb9da0bb41534076a0689178119a56142.
Schema metadata SHA-256:
7ace306ef3852b2b2f790b59a5a2d4e4d6050cb274b77286ed1c5e9ec560cbae.

Separate offline CLI verification passed exit0 without .env/DB connection:
988,925 verified rows, 90,973 indexed keys, full gzip readback and FK closure.
All four owned file hashes were unchanged throughout repaired export/offline
verification. Only this documentation checkpoint was then updated.

Runtime source hashes:

- src/services/retention-archive.js: 8ad11827b458a518b27b4e74de9a483f4fe49b1747eae85e37faf56b0d0023dc
- scripts/export-retention-archive.js: a7ff14307f54097443e42ef2af1bef1724d24cd7c49e3f99b49a22b73bfc29d4
- tests/retention-archive.test.js: 1e95b6d28177722a08830cf04b34a32be81c1ac691c40849f4b4f973840b74ab

Evidence is external in archive-upload/exporter-evidence:
actual-export-01.json (safe failure), fk-metadata-diagnostic.json,
repair1-record.json (fail-before/pass-after), actual-export-02.json (timings/counts/
pool closure), offline-verify-actual.{log,json}, upload-inventory.json,
upload-files.txt (422 payload filenames), freeze-repair1-{before,after}-export.json
and HANDOFF-ACTUAL-EXPORT.json. Original HANDOFF.json is historical initial freeze.

Current memory update for parent: archive-01 is ready for official private UI upload
of 422 payload files then manifest.json. Remote official UI download/SHA comparison
and offline verification, independent Reviewy re-review and parent acceptance remain
required before separately authorised cleanup. This worker performed no DB write,
Storage API write, source import, paid call, local DB, release or delegation.
Full SQL restore remains untested; this is documented limited assurance, not full DR.
Export and read-only health/diagnostic pools closed, offline process exited, no task
browser/FileZilla/service was started, synthetic test temp directories removed.
Shared memory/architecture and concurrent agents' work remain parent-owned.

## Remote UI readback verified offline — 30 November 2026

Parent reported all 423 hosted objects downloaded through the official UI (371 bulk,
52 individual retries), with byte sizes/SHA-256 matching the original archive.
Read evidence/remote-readback-files.json, status all-hosted-file-bytes-verified,
and independently confirmed the downloaded manifest SHA-256 against the original.
Ran the existing CLI --verify on archive-upload/remote-readback-01, without .env,
DB connection, export or SQL type conversion. Exit0: 988,925 rows across 15 tables,
69 full gzip JSONL chunks, 353 ancillary SQL/raw files, all 16 discovered FKs closed
against 90,973 indexed target keys; pinned current publication and table stream
hashes/counts passed. Exactly 423 files in the downloaded directory. All three
runtime source/test hashes still match the archived candidate.

Full per-table counts/content hashes, per-FK column mappings/source-row coverage,
checks, command timestamps, original type-conversion provenance and cleanup:
C:/Users/garya/OneDrive/Documents/ChatGPT/F1/database-capacity-2026-11-30/evidence/remote-readback-offline-verification.json.
Raw CLI output: evidence/remote-readback-offline.log; execution metadata:
evidence/remote-readback-offline-command.json. These are external evidence files,
not additional hosted archive payloads. Manifest SHA-256 remains
7d76ce6ec85a4e469bca8822561ee74cb9da0bb41534076a0689178119a56142.

Current parent memory update: archive worker's bounded export and remote offline
readback work is complete. No DB writes, paid calls or repeat export/type checks.
The verifier process exited; no worker services, DB/browser/FileZilla connections
or temporary verification resources remain. Parent-owned sessions were preserved.
Parent retains independent acceptance, shared memory and SQL-cleanup authority.
Full native SQL restore remains untested; limited-assurance scope is unchanged.
