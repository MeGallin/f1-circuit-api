# Final season-retention review repairs â€” 7 December 2026

Task: Cody:season-retention-P1:2026-12-07, this implementation session.
Root: C:/xampp/htdocs/WebSitesDesigns/developments/f1-circuit/api.
Owned: src/services/season-retention.js, sync.service.js; src/jobs/current-season-scheduler.js;
src/models/normalization.js, classification-coverage.js; src/providers/jolpica/client.js;
src/questions/document-builder.js; tests/season-retention.test.js and
season-retention-p1.test.js; this record/backend contract and shared memory update.
Prior dirty files are preserved. No commit, push, deploy, source import or live write.
Requested role configuration is gpt-6.1-sol/medium. This session exposes no independent
accepted launch, runtime or billing identity; no model setting was substituted.

## Inputs and standards

Read root/API AGENTS.md, shared memory.md, RETENTION-ARCHIVE.md, backend architecture,
package/ESLint/Prettier configuration, existing publication/archive repositories,
normalizer, scheduler factory/one-shot/workflow/server paths, SyncService, Ask
request-data/document/profile-loading consumers and their relevant tests.
Read host ROLE_PROFESSIONAL_STANDARDS.md, BACKEND_ENGINEERING_POLICY.md and Cody's
SKILL_ASSIGNMENTS.md. Read the routed portable policies at
C:/Users/garya/OneDrive/Documents/ChatGPT/AI-Coding/outputs/codex-development-workflow/standards/:
ROLE_PROFESSIONAL_STANDARDS.md v2.4 and BACKEND_ENGINEERING_POLICY.md v2.3.
Applied read-docs skill; official Jolpica references read:
[Pagination](https://github.com/jolpica/jolpica-f1/tree/main/docs) and
[results envelope](https://github.com/jolpica/jolpica-f1/blob/main/docs/endpoints/results.md).

B01/B04: calendar publication, scheduler coordination and source completeness are
cohesive server operations. B02: validate ownership, exact source path, source
pagination/counts and result positions. B03: existing public-read policy; no new
public write operation or grant. B05: existing parameterized transactions/import
and publication locks; immutable rollback, calendar idempotence and no resurrection.
B06/B07: bounded provider timeout, normal rescan, safe existing error/lock cleanup
and capacity admission; no live credentials. B08/B11: locked JavaScript stack,
no new dependencies; lint/format/native syntax and full API checks. B09: existing
OpenAPI/calendar/summary/missing-result semantics. B10: independent synthetic source
expectations and actual scheduler factory/SyncService/repository integration.
B12: current inputs and honest limits recorded; self-review is not independent acceptance.

## Final behavior

- The scheduler provisions a missing current-year calendar under runSync's importer
  lock before looking for known events. Rechecks the pinned publication under that
  lock. Publication rejects expired seasons and retains only the single prospective
  catalogue/calendar outside the 20 historical years. No calendar cutoff movement.
- Date-only unresolved events refresh on the normal bounded rescan. A later exact
  event cannot delay that rescan, including when its published coverage read fails:
  both paths use armForCalendar. Timer callbacks reread/provision the schedule.
  Unchanged date-only input never republishes, and completed calendar rows survive.
- First advancement requires an owned completed race session and classification,
  unique contiguous positions including its winner, plus independent source
  completeness. Jolpica raw page offsets, stable reported totals, exact collection
  counts, distinct driver identities and exact race payload matching must reconcile.
  Normalization records expected row count and page checksums; staged activation
  verifies the projected classification against them. Both complete season-wide
  archive pages and direct round pages work. Coverage labeled partial is not itself
  completion proof. Missing proof/other providers/uncertain positions fail closed;
  no arbitrary grid-size threshold. A winner-only prefix with completed status fails.
- Future sessions/results/details/standings are not retained. Future-only circuit
  profiles/aliases are removed before deterministic Ask's undated profile loading;
  document construction also excludes future catalogue/calendar/circuit context.

Source deployment-path verification: current-season-sync.yml calls
scripts/run-current-season-scheduler-once.js, which constructs
createJolpicaSeasonScheduler â†’ runSync â†’ SyncService â†’ PublicationRepository.
server.js uses the same factory. This is source-path verification; no deployed
runtime was queried, imported into or modified.

## Evidence and limits

Ready gate passed before implementation. Contract records this actual task and
updated module/command scope; old quality-evidence is not final acceptance.
Synthetic fixtures exercise discovery from 2026-only storage with no manual future
prepublish, concurrent polls, unchanged reuse, date-only time arrival, mixed-calendar
success/coverage-failure timer rescans, staged activation, prefix/no-proof/pagination
negatives, deterministic Ask profiles and calendar/summary/missing-result routes.

External evidence root: C:/Users/garya/OneDrive/Documents/ChatGPT/F1/.
Red-before logs: season-retention-prefix-red.log, season-retention-provider-red.log,
season-retention-discovery-red.log, season-retention-date-red.log,
season-retention-rescan-red.log and season-retention-catch-red.log.
First repair's initial 13/14 failures are in the session tool output.
Final focused run: 62/62 pass, exit 0 (season-retention-focused.log).
Earlier full runs passed 693 and 694 tests before final source freeze; final full
check evidence and candidate snapshot are recorded after execution below.

No frontend source/style/layout was edited. Parent owns affected rendered season
and Ask state acceptance; fixtures do not supply visual approval. Parent's final
independent Reviewy re-review/acceptance remains required. Real PostgreSQL
multi-process locking, live provider accuracy and live deployed operation were not
tested. No broad correctness/security or production-activation claim is made.

Cleanup: no FileZilla, external browser, live DB connection, local DB or preview
service started. Test fixture pools/timers close in teardown; Newman closes its
loopback-only fixture server. Unrelated work is preserved.

## Final frozen candidate checks

Final npm run check exited 0: lint and repository format check passed, 695/695
Node tests passed (0 failures), OpenAPI structure/pinned checksum verified, Newman
117 requests/197 assertions passed with no failures. Output:
C:/Users/garya/OneDrive/Documents/ChatGPT/F1/season-retention-npm-check-final.log.
Native node --check passed all 9 owned implementation/test inputs. Final focused
run passed 62/62. Final source was frozen before the full run; this completion
entry and shared memory are documentation-only follow-ups. Parent reports its
39 focused checks green and Hooke's final scoped PASS; these are parent-reported
independent evidence, distinct from Cody's execution. Parent retains final acceptance.
No task services/connections/timers remain. No release or live mutation occurred.
