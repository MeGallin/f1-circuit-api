# API review · 12 December 2026

Local branch `codex/api-quality-review`, based on `ab3ed5c`. No release or live
data operation was part of this review. Existing public routes, response shapes,
20-season retention, capacity limits and Ask model settings remain in place.

## Race checks

- A provider can ask the service to wait even on the last attempt. The HTTP
  queue honours a valid bounded `Retry-After` for the next request. The failed
  caller receives the original error without an extra retry.
- The scheduler checks shutdown and the clock again after database reads.
  A new automatic import may start from six hours after the scheduled start
  until just before the 24-hour watch expires. The default retry interval is
  15 minutes. Work already under way may finish.
- An unchanged manual check records its outcome without staging raw data.
  Each new publication carries its own observations through budget checks
  and the publication transaction. Failed attempts cannot add observations
  to an unrelated later publication.

## Database recovery

Only an explicit successful lock acknowledgement admits work. A confirmed
busy lock is safe to return to the pool. An uncertain acquisition or failed
rollback requires discarding the connection. Preserve the original failure
when cleanup also fails.

If PostgreSQL loses the publication commit acknowledgement, the repository
checks the candidate ID on a separate connection. Confirmed visibility counts
as success. When visibility cannot be established, the job reports uncertainty
and leaves the audit unresolved. Where the audit update succeeds, look for
`PUBLICATION_OUTCOME_UNKNOWN` in `sync_runs.error_code`. The existing status
constraint has no separate unknown state.

Before a manual retry, check the active publication, the round's race results
and both standings. An unresolved audit alone cannot establish whether the
transaction committed. A later scheduled check still checks coverage first.

## Reads and validation

- Search, progression and history read ordered batches of up to 256 dataset
  keys against one snapshot. Circuit history skips session lookups. Analytics
  reads only the driver profiles needed for the displayed progression.
- Malformed request paths and unsupported JSON encodings use the existing
  invalid-request envelope. Internal failures stay sanitised. Once headers
  have been sent, Express handles the unfinished response.
- UTC session ranges include both endpoints. Whole seconds and equivalent
  fractional timestamps compare equally. Telemetry and location windows
  remain limited to 120 seconds. Calendar filters still use calendar dates.

## Verification

Use `npm test`, `npm run lint`, `npm run format:check` and
`npm run check:contract`. The Newman collection runs against a synthetic
Express repository. The standard `npm run test:postman` command also regenerates
the tracked collection and report. This review ran the collection separately
to keep those files intact.

The review used fixture data, controlled clocks and simulated database errors.
It did not exercise hosted PostgreSQL, external providers, actual storage peaks
or an end-to-end production race publish.
