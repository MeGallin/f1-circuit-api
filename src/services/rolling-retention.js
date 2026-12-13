import {
  RETENTION_FOREIGN_KEYS_SQL,
  RETENTION_FOREIGN_KEY_COUNT,
  isReviewedRetentionForeignKey,
} from './retention-audit.js';
import {
  verifySessionBackend,
  assertBackendIdentity,
  assertHeldLocks,
  releaseSessionLocks,
} from './maintenance-session.js';
import {
  measureCycleCapacity,
  projectCycleCapacity,
  projectedIndexDocuments,
  indexAllocationBytes,
} from './publication-storage-budget.js';
import { reusableIndexVectorBytes } from '../questions/index-delta.js';
import { tryAdvisoryLock } from './advisory-lock.js';

export function rollingRoots(active, rollback, refs) {
  if (!active || !rollback || active === rollback)
    throw new Error('Rolling retention requires active and rollback');
  const keep = new Set([active, rollback]);
  let size;
  do {
    size = keep.size;
    for (const ref of refs) if (keep.has(ref.publication_id)) keep.add(ref.dataset_publication_id);
  } while (keep.size !== size);
  return [...keep].sort();
}

/** Caller-owned client; no importer-lock reacquisition and no archival of rolling copies. */
export async function maintainRollingPublications(
  client,
  policy,
  { indexLockOwned = false, deadlineMs = 20000 } = {},
) {
  if (policy?.enabled !== true) return { status: 'disabled' };
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0)
    throw new Error('Invalid rolling retention deadline');
  const acquired = [];
  let transaction = false;
  const started = Date.now();
  // Read-only full-cycle projection includes many SET/FETCH round trips. Keep
  // its aggregate budget separate from bounded mutation/physical maintenance.
  const capacityDeadlineMs = 60000;
  let capacityStarted = null,
    capacityElapsed = 0;
  let rowsDeleted = 0;
  let backendPid;
  let sessionTimeoutChanged = false;
  let primaryError = null,
    cleanupError = null;
  const remaining = () =>
    Math.floor(
      capacityStarted === null
        ? deadlineMs - (Date.now() - started - capacityElapsed)
        : capacityDeadlineMs - capacityElapsed - (Date.now() - capacityStarted),
    );
  const deadlineError = () =>
    Object.assign(new Error('Rolling retention deadline exhausted'), {
      retentionDeadline: true,
    });
  const timeout = async (local) => {
    const milliseconds = remaining();
    if (milliseconds <= 0) throw deadlineError();
    await client.query("SELECT set_config('statement_timeout',$1,$2)", [
      `${Math.min(capacityStarted === null ? 15000 : 30000, milliseconds)}ms`,
      local,
    ]);
    if (!local) sessionTimeoutChanged = true;
    if (remaining() <= 0) throw deadlineError();
  };
  const statement = async (sql, values) => {
    await timeout(true);
    return client.query(sql, values);
  };
  const metadata = async (sql, values) => {
    await timeout(false);
    return client.query(sql, values);
  };
  const identityClient = {
    query: (sql, values) =>
      sql === 'ROLLBACK' ? client.query(sql, values) : metadata(sql, values),
  };
  const begin = async () => {
    await timeout(false);
    await assertBackendIdentity(identityClient, backendPid);
    await assertHeldLocks(identityClient, [7198405, 7198401]);
    await timeout(false);
    await client.query('BEGIN');
    transaction = true;
    await timeout(true);
    await client.query("SET LOCAL lock_timeout='2s'");
  };
  const commit = async () => {
    await timeout(true);
    try {
      await client.query('COMMIT');
    } catch (error) {
      transaction = false;
      error.retirementOutcomeUnknown = true;
      error.discardConnection = true;
      throw error;
    }
    transaction = false;
  };
  const measureCycle = async () => {
    capacityStarted = Date.now();
    try {
      await begin();
      const measured = await measureCycleCapacity(identityClient);
      const documents = await projectedIndexDocuments(identityClient, measured.sourcePublicationId);
      const cycle = projectCycleCapacity(measured, {
        replacementIndexBytes: indexAllocationBytes(documents),
        reusableVectorBytes: await reusableIndexVectorBytes(identityClient, documents),
      });
      if (remaining() <= 0) throw deadlineError();
      await client.query('ROLLBACK');
      transaction = false;
      if (remaining() <= 0) throw deadlineError();
      return cycle;
    } catch (error) {
      // Preserve exhaustion when returning to the separate maintenance clock.
      if (error.code === '57014' && remaining() <= 0) error.retentionDeadline = true;
      throw error;
    } finally {
      capacityElapsed += Date.now() - capacityStarted;
      capacityStarted = null;
    }
  };
  const execute = async () => {
    try {
      backendPid = await verifySessionBackend(identityClient);
      for (const key of indexLockOwned ? [7198401] : [7198405, 7198401]) {
        if (
          !(await tryAdvisoryLock(client, () =>
            metadata('SELECT pg_try_advisory_lock($1) AS locked', [key]),
          ))
        )
          return { status: 'busy' };
        acquired.push(key);
      }
      const foreignKeys = (await metadata(RETENTION_FOREIGN_KEYS_SQL)).rows;
      if (
        foreignKeys.length !== RETENTION_FOREIGN_KEY_COUNT ||
        foreignKeys.some((row) => !isReviewedRetentionForeignKey(row))
      )
        throw new Error('Rolling retention schema changed');
      const root = (
        await metadata(
          "SELECT p.id,p.provenance->>'retention_class' AS retention_class,p.provenance->>'retention_parent' AS parent FROM publications p JOIN current_publication c ON c.publication_id=p.id WHERE c.singleton=1",
        )
      ).rows[0];
      // Initial legacy roots are enrolled only by the recovery-verified operator plan.
      if (!root) return { status: 'empty', rowsDeleted: 0 };
      if (!root.parent) {
        // The first enrolled publication has no predecessor to retain yet.
        // Its next writer still passes the complete-cycle admission guard.
        if (root.retention_class === 'rolling')
          return { status: 'complete', rowsDeleted: 0, keepIds: [root.id] };
        return { status: 'legacy-enrollment-required' };
      }
      const refs = (
        await metadata(
          'SELECT publication_id,dataset_publication_id FROM publication_dataset_refs GROUP BY publication_id,dataset_publication_id',
        )
      ).rows;
      const keep = rollingRoots(root.id, root.parent, refs);
      const candidates = (
        await metadata(
          `SELECT p.id FROM publications p WHERE p.provenance->>'retention_class'='rolling'
       AND COALESCE(p.provenance->'retention_retirement'->>'state','')<>'retired'
       AND NOT(p.id=ANY($1::text[]))
       AND NOT EXISTS(SELECT 1 FROM publication_dataset_refs r WHERE r.publication_id=p.id OR r.dataset_publication_id=p.id)
       AND NOT EXISTS(SELECT 1 FROM enrichment_workspace w WHERE p.id IN(w.publication_id,w.base_publication,w.public_at_creation))
       AND NOT EXISTS(SELECT 1 FROM archive_batches b WHERE b.status='staging' AND p.id IN(b.publication_id,b.base_publication))
       AND NOT EXISTS(SELECT 1 FROM archive_activation_holds h WHERE h.publication_id=p.id AND COALESCE(p.provenance->'retention_retirement'->>'mode','')<>'rolling')`,
          [keep],
        )
      ).rows.map((p) => p.id);
      if (candidates.length) {
        await begin();
        for (const id of candidates) {
          await statement(
            'INSERT INTO archive_activation_holds(publication_id) VALUES($1) ON CONFLICT(publication_id) DO NOTHING',
            [id],
          );
          await statement(
            "UPDATE publications SET provenance=jsonb_set(provenance,'{retention_retirement}',jsonb_build_object('mode','rolling','state','retiring','markedAt',now())) WHERE id=$1",
            [id],
          );
        }
        await commit();
      }
      // Retain one compatible cache. Other readable roots use factual lexical
      // retrieval after cache eviction; publication headers always remain.
      const indexes = (
        await metadata(
          "SELECT m.publication_id FROM question_index_manifests m JOIN publications p ON p.id=m.publication_id WHERE m.status='ready' AND m.document_count>0 AND m.embedding_model='text-embedding-3-small' AND (SELECT count(*) FROM question_documents q WHERE q.publication_id=m.publication_id)=m.document_count ORDER BY p.created_at DESC,p.id",
        )
      ).rows.map((r) => r.publication_id);
      const cache = indexes[0] || null;
      const indexKeep = cache ? [cache] : [];
      const vectorTargets = (
        await metadata(
          "SELECT p.id FROM publications p WHERE (p.provenance ? 'retention_retirement' OR p.provenance->>'retention_class'='rolling') AND NOT(p.id=ANY($1::text[])) AND (EXISTS(SELECT 1 FROM question_documents q WHERE q.publication_id=p.id) OR EXISTS(SELECT 1 FROM question_index_manifests m WHERE m.publication_id=p.id))",
          [indexKeep],
        )
      ).rows.map((r) => r.id);
      const steps = [
        ['normalized_records', candidates],
        ['datasets', candidates],
        ['entity_aliases', candidates],
        ['question_documents', vectorTargets],
        ['question_index_manifests', vectorTargets],
      ];
      for (const [table, ids] of steps) {
        if (!ids.length) continue;
        while (true) {
          if (remaining() <= 0) return { status: 'pending', rowsDeleted };
          await begin();
          const dependencyFilter =
            table === 'datasets'
              ? 'AND NOT EXISTS(SELECT 1 FROM normalized_records n WHERE n.publication_id=t.publication_id AND n.dataset_key=t.key)'
              : '';
          const result = await statement(
            `DELETE FROM ${table} WHERE ctid IN(SELECT t.ctid FROM ${table} t WHERE t.publication_id=ANY($1::text[]) ${dependencyFilter} LIMIT 1000) RETURNING publication_id`,
            [ids],
          );
          try {
            await commit();
          } catch (error) {
            if (error.retirementOutcomeUnknown) error.pendingRetirementRows = result.rowCount;
            throw error;
          }
          rowsDeleted += result.rowCount;
          if (result.rowCount === 0) break;
        }
      }
      await timeout(false);
      // Known cleanup/progress already requires physical work. Spend this slice
      // on that work, then perform full admission against its resulting storage.
      let requiresPhysical = Boolean(
        rowsDeleted || candidates.length || policy.maintenanceProgress,
      );
      let preliminaryCycle = null;
      if (!requiresPhysical) {
        const bytes = Number(
          (await metadata('SELECT pg_database_size(current_database())::text AS bytes')).rows[0]
            ?.bytes,
        );
        if (!Number.isSafeInteger(bytes) || bytes < 0)
          throw new Error('Invalid maintenance database size');
        requiresPhysical = bytes >= 360000000;
      }
      if (!requiresPhysical) {
        preliminaryCycle = await measureCycle();
        requiresPhysical = !preliminaryCycle.admissible;
      }
      let storageChangedAfterMeasurement = false;
      if (requiresPhysical) {
        if (rowsDeleted) policy.maintenanceProgress = { vacuum: 0, indexes: [] };
        const progress = (policy.maintenanceProgress ||= { vacuum: 0, indexes: [] });
        const remainingTimeout = async () => {
          const milliseconds = remaining();
          if (milliseconds <= 0) return false;
          await client.query("SELECT set_config('statement_timeout',$1,false)", [
            `${Math.min(15000, milliseconds)}ms`,
          ]);
          return remaining() > 0;
        };
        // Plain vacuum reuses space; it never rewrites a table. Bound every command
        // and preserve committed publication success if maintenance later fails.
        try {
          await assertBackendIdentity(identityClient, backendPid);
          await assertHeldLocks(identityClient, [7198405, 7198401]);
          const vacuumTables = [
            'normalized_records',
            'datasets',
            'entity_aliases',
            'question_documents',
          ];
          for (let index = progress.vacuum; index < vacuumTables.length; index++) {
            if (!(await remainingTimeout())) return { status: 'pending', rowsDeleted };
            storageChangedAfterMeasurement = true;
            await client.query(`VACUUM (ANALYZE) ${vacuumTables[index]}`);
            progress.vacuum = index + 1;
          }
          // Heap pages are reusable after vacuum, but version-keyed B-tree/HNSW
          // indexes can retain a third allocation. Rebuild only known indexes,
          // one at a time, with actual allocation admission and bounded locks.
          const names = new Set([
            'normalized_records_pkey',
            'normalized_records_order',
            'datasets_pkey',
            'entity_aliases_pkey',
            'question_documents_pkey',
            'question_documents_entity',
            'question_documents_dataset',
            'question_documents_search_text',
            'question_documents_content_trgm',
            'question_documents_embedding_hnsw',
          ]);
          const indexes = (
            await metadata(
              "SELECT c.relname AS name,pg_relation_size(c.oid)::text AS bytes FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='public' AND t.relname IN('normalized_records','datasets','entity_aliases','question_documents') ORDER BY pg_relation_size(c.oid) DESC",
            )
          ).rows;
          for (const index of indexes) {
            if (progress.indexes.includes(index.name)) continue;
            if (!names.has(index.name)) throw new Error('Unknown retention index');
            if (remaining() <= 0) return { status: 'pending', rowsDeleted };
            const size = Number(index.bytes);
            const currentSize = Number(
              (await metadata('SELECT pg_database_size(current_database())::text AS bytes')).rows[0]
                ?.bytes,
            );
            if (
              !Number.isSafeInteger(size) ||
              size < 0 ||
              !Number.isSafeInteger(currentSize) ||
              currentSize + size + 16000000 >= 500000000
            )
              throw new Error('Insufficient bounded reindex capacity');
            await client.query("SET lock_timeout='2s'");
            await assertBackendIdentity(identityClient, backendPid);
            await assertHeldLocks(identityClient, [7198405, 7198401]);
            if (!(await remainingTimeout())) return { status: 'pending', rowsDeleted };
            storageChangedAfterMeasurement = true;
            await client.query(`REINDEX INDEX public.${index.name}`);
            progress.indexes.push(index.name);
          }
        } finally {
          await client.query('RESET statement_timeout');
          sessionTimeoutChanged = false;
          await client.query('RESET lock_timeout');
        }
      }
      if (candidates.length) {
        storageChangedAfterMeasurement = true;
        await begin();
        await statement(
          "UPDATE publications SET provenance=jsonb_set(provenance,'{retention_retirement,state}','\"retired\"'::jsonb) WHERE id=ANY($1::text[])",
          [candidates],
        );
        await commit();
      }
      await timeout(false);
      // Session writer locks span both measurements. With no intervening
      // mutation/physical work, the preliminary full-cycle result is still
      // current; repeating it can exhaust the deadline without making progress.
      let cycle = preliminaryCycle;
      if (storageChangedAfterMeasurement || preliminaryCycle === null) {
        cycle = await measureCycle();
      } else {
        await assertBackendIdentity(identityClient, backendPid);
        await assertHeldLocks(identityClient, [7198405, 7198401]);
      }
      if (!cycle.admissible)
        return { status: 'pending', reason: 'CYCLE_CAPACITY_REQUIRES_REVIEW', rowsDeleted, cycle };
      delete policy.maintenanceProgress;
      return { status: 'complete', rowsDeleted, keepIds: keep, reusableIndexId: cache, cycle };
    } catch (error) {
      if (transaction)
        try {
          await client.query('ROLLBACK');
        } catch {
          error.discardConnection = true;
        }
      if (
        (error.retentionDeadline || (error.code === '57014' && remaining() <= 0)) &&
        !error.discardConnection &&
        !client.retentionDiscard
      )
        return { status: 'pending', rowsDeleted, reason: 'DEADLINE' };
      primaryError = error;
      error.committedRetirementRows = rowsDeleted;
      throw error;
    } finally {
      if (sessionTimeoutChanged)
        try {
          await client.query('RESET statement_timeout');
        } catch {
          client.retentionDiscard = true;
          if (primaryError) primaryError.cleanupFailed = true;
          else
            cleanupError = Object.assign(new Error('Rolling retention timeout reset failed'), {
              cleanupFailed: true,
              discardConnection: true,
              committedRetirementRows: rowsDeleted,
            });
        }
      if (!(await releaseSessionLocks(client, acquired))) {
        client.retentionDiscard = true;
        if (primaryError) primaryError.cleanupFailed = true;
        else
          cleanupError = Object.assign(new Error('Rolling retention lock cleanup failed'), {
            cleanupFailed: true,
            committedRetirementRows: rowsDeleted,
            discardConnection: true,
          });
      }
    }
  };
  const result = await execute();
  if (cleanupError) throw cleanupError;
  return result;
}
