import { randomUUID } from 'node:crypto';
import { safeSyncError } from '../observability/sync-error.js';
import { budgetedMetadataWrite } from '../services/publication-storage-budget.js';
import { maintainRollingPublications } from '../services/rolling-retention.js';
import { tryAdvisoryLock } from '../services/advisory-lock.js';
export async function runSync(pool, provider, scope, work, { beforeWork } = {}) {
  const client = await pool.connect();
  const id = randomUUID();
  let locked = false;
  let failure;
  let publication;
  let unlockFailure;
  let auditStarted = false;
  try {
    locked = await tryAdvisoryLock(client, () =>
      client.query('SELECT pg_try_advisory_lock(7198403) AS locked'),
    );
    if (!locked) {
      const error = new Error('Another import is running.');
      error.code = 'SYNC_BUSY';
      throw error;
    }
    await beforeWork?.(client);
    if (pool.retentionPolicy?.enabled === true)
      pool.retentionStatus = await maintainRollingPublications(client, pool.retentionPolicy);
    await budgetedMetadataWrite(
      client,
      pool.retentionPolicy,
      (writer) =>
        writer.query("INSERT INTO sync_runs(id,provider,scope,status) VALUES($1,$2,$3,'running')", [
          id,
          provider,
          scope,
        ]),
      { id, provider, scope },
      { steady: true },
    );
    auditStarted = true;
    publication = await work();
    const completion = await budgetedMetadataWrite(
      client,
      pool.retentionPolicy,
      (writer) =>
        writer.query(
          "UPDATE sync_runs SET status='completed',completed_at=now(),publication_id=$2 WHERE id=$1",
          [id, publication],
        ),
      { id, publication },
      { skipWhenFull: true },
    );
    if (completion?.skipped)
      pool.retentionStatus = { status: 'audit-completion-deferred', publicationCommitted: true };
  } catch (error) {
    if (error.discardConnection) unlockFailure = error;
    if (publication)
      pool.retentionStatus = { status: 'audit-completion-uncertain', publicationCommitted: true };
    else failure = error;
    if (error.publicationOutcomeUnknown)
      pool.retentionStatus = {
        status: 'publication-outcome-unknown',
        candidatePublicationId: error.candidatePublicationId,
      };
    if (auditStarted && !publication) {
      try {
        await budgetedMetadataWrite(
          client,
          pool.retentionPolicy,
          (writer) =>
            error.publicationOutcomeUnknown
              ? writer.query(
                  "UPDATE sync_runs SET error_code='PUBLICATION_OUTCOME_UNKNOWN' WHERE id=$1",
                  [id],
                )
              : writer.query(
                  "UPDATE sync_runs SET status='failed',completed_at=now(),error_code=$2 WHERE id=$1",
                  [id, safeSyncError(error).code],
                ),
          { id, errorCode: safeSyncError(error).code },
          { skipWhenFull: true },
        );
      } catch (auditError) {
        if (auditError.discardConnection) unlockFailure ||= auditError;
        // Preserve the import error when recording its failure is unavailable.
      }
    }
  } finally {
    try {
      if (
        locked &&
        (await client.query('SELECT pg_advisory_unlock(7198403)')).rows[0]?.pg_advisory_unlock !==
          true
      )
        unlockFailure ||= new Error('Importer lock cleanup unverified');
    } catch (error) {
      unlockFailure = error;
    } finally {
      // A session lock may remain: destroy this connection rather than reuse it.
      client.release(unlockFailure || client.retentionDiscard);
    }
  }
  if (failure) throw failure;
  if (unlockFailure && !publication) throw unlockFailure;
  if (unlockFailure)
    pool.retentionStatus = {
      status: 'import-committed-cleanup-discarded',
      publicationCommitted: true,
    };
  return publication;
}
