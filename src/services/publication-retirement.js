import { createHash } from 'node:crypto';
import {
  verifySessionBackend,
  assertBackendIdentity,
  assertHeldLocks,
  releaseSessionLocks,
} from './maintenance-session.js';

const failure = (message) => new Error(`Publication retirement: ${message}`);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const sorted = (values) => [...new Set(values)].sort();

export function planHash(plan) {
  return sha256(JSON.stringify(plan));
}

/** Explicit operator retirement, distinct from the conservative retention audit. */
export function retirementPlan(inventory, recovery) {
  const { active, rollback, recoveryIndex, blockers } = inventory.plan;
  if (!active || !rollback || active === rollback) throw failure('active/rollback required');
  if (blockers.length) throw failure('unresolved audit blockers');
  const ids = sorted(inventory.publications.map((p) => p.id));
  const keep = new Set([active, rollback]);
  if ([...keep].some((id) => !ids.includes(id))) throw failure('missing root');
  for (const ref of inventory.refs)
    if (!ids.includes(ref.publication_id) || !ids.includes(ref.dataset_publication_id))
      throw failure('unknown dataset dependency');
  let size;
  do {
    size = keep.size;
    for (const ref of inventory.refs)
      if (keep.has(ref.publication_id)) keep.add(ref.dataset_publication_id);
  } while (size !== keep.size);
  const retireIds = ids.filter((id) => !keep.has(id));
  if (
    !/^[a-f0-9]{64}$/.test(recovery?.manifestSha256 || '') ||
    !recovery.archiveKey ||
    !Array.isArray(recovery.publications) ||
    retireIds.some((id) => !recovery.publications.includes(id))
  )
    throw failure('incomplete recovery coverage');
  return {
    schemaVersion: 1,
    active,
    rollback,
    keepIds: sorted(keep),
    retireIds,
    reusableIndexId: recoveryIndex || null,
    recoveryManifestSha256: recovery.manifestSha256,
    recoveryArchiveKey: recovery.archiveKey,
    foreignKeys: sorted(
      (inventory.foreignKeys || []).map(
        (f) => `${f.schema_name}.${f.source_table}:${f.definition}`,
      ),
    ),
    observedAt: inventory.database.observed_at,
    notice:
      'Headers/audit IDs retained; expired links restart at current. No physical shrink or native restore proof implied.',
  };
}

const LOCKS = [7198403, 7198405, 7198401];
const FK_SQL =
  "SELECT n.nspname AS schema_name,t.relname AS source_table,pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace JOIN pg_class tt ON tt.oid=c.confrelid JOIN pg_namespace nt ON nt.oid=tt.relnamespace WHERE c.contype='f' AND nt.nspname='public'";

export async function assertRetirementState(client, plan) {
  const current = (
    await client.query('SELECT publication_id FROM current_publication WHERE singleton=1')
  ).rows[0]?.publication_id;
  const ids = (await client.query('SELECT id FROM publications ORDER BY id')).rows.map((p) => p.id);
  if (
    current !== plan.active ||
    JSON.stringify(sorted(ids)) !== JSON.stringify(sorted([...plan.keepIds, ...plan.retireIds]))
  )
    throw failure('publication roots changed');
  const refs = (
    await client.query(
      'SELECT publication_id,dataset_publication_id FROM publication_dataset_refs GROUP BY publication_id,dataset_publication_id',
    )
  ).rows;
  if (
    refs.some(
      (r) =>
        plan.keepIds.includes(r.publication_id) &&
        plan.retireIds.includes(r.dataset_publication_id),
    )
  )
    throw failure('retained dataset dependency changed');
  const fks = sorted(
    (await client.query(FK_SQL)).rows.map(
      (f) => `${f.schema_name}.${f.source_table}:${f.definition}`,
    ),
  );
  if (JSON.stringify(fks) !== JSON.stringify(plan.foreignKeys)) throw failure('schema changed');
}

/**
 * Inactive by default. Recovery and live headroom checks are injected operational
 * capabilities, not trusted booleans read from an arbitrary JSON file. No CLI
 * adapter may enable this until those capabilities are independently reviewed.
 */
export async function runRetirement(
  pool,
  {
    enabled = false,
    phase = 'mark',
    plan,
    confirmation,
    recovery,
    verifyRecovery,
    checkHeadroom,
    batchSize = 250,
    maxBatches = 1,
    onProgress,
  } = {},
) {
  if (!enabled) throw failure('disabled');
  if (!plan || confirmation !== planHash(plan)) throw failure('confirmation mismatch');
  if (
    !['mark', 'prune'].includes(phase) ||
    !Number.isInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > 1000 ||
    !Number.isInteger(maxBatches) ||
    maxBatches < 1 ||
    maxBatches > 2000
  )
    throw failure('invalid phase/batch limit');
  if (
    !recovery?.localVerified ||
    !recovery.remoteVerified ||
    !recovery.sourceMatchVerified ||
    !recovery.approvedBy ||
    recovery.manifestSha256 !== plan.recoveryManifestSha256 ||
    recovery.archiveKey !== plan.recoveryArchiveKey ||
    typeof verifyRecovery !== 'function'
  )
    throw failure('verified recovery required');
  if (phase === 'prune' && (!recovery.trafficStopped || typeof checkHeadroom !== 'function'))
    throw failure('traffic drain and live headroom verification required');
  if (
    plan.retireIds.some((id) => plan.keepIds.includes(id)) ||
    !plan.keepIds.includes(plan.active) ||
    !plan.keepIds.includes(plan.rollback)
  )
    throw failure('protected root in retirement set');
  const client = await pool.connect();
  const locks = [];
  let transaction = false,
    discard = false;
  const deleted = {};
  let primaryError = null,
    acknowledgedCommit = false;
  let cleanupError = null;
  const execute = async () => {
    try {
      const backendPid = await verifySessionBackend(client);
      // Same session owns all locks and mutation transactions. Never call a writer
      // on another session while holding its advisory lock.
      for (const key of LOCKS) {
        if (
          !(await client.query('SELECT pg_try_advisory_lock($1) AS locked', [key])).rows[0]?.locked
        )
          throw failure('import/publication/index busy');
        locks.push(key);
      }
      await assertRetirementState(client, plan);
      if ((await verifyRecovery({ client, plan, recovery, phase })) !== true)
        throw failure('recovery verification failed');
      const begin = async () => {
        await assertBackendIdentity(client, backendPid);
        await assertHeldLocks(client, LOCKS);
        await client.query('BEGIN');
        transaction = true;
        await client.query("SET LOCAL statement_timeout='15s'");
        await client.query("SET LOCAL lock_timeout='2s'");
        await assertRetirementState(client, plan);
      };
      const commit = async () => {
        try {
          await client.query('COMMIT');
        } catch (error) {
          error.retirementOutcomeUnknown = true;
          error.discardConnection = true;
          throw error;
        }
        transaction = false;
        acknowledgedCommit = true;
      };
      if (phase === 'mark') {
        await begin();
        const existing = (
          await client.query(
            "SELECT p.id,p.provenance->'retention_retirement' AS marker FROM publications p WHERE p.id=ANY($1::text[]) AND p.provenance ? 'retention_retirement'",
            [plan.retireIds],
          )
        ).rows;
        if (
          existing.some(
            (p) =>
              p.marker?.planHash !== confirmation ||
              p.marker?.archiveManifestSha256 !== recovery.manifestSha256,
          )
        )
          throw failure('target already marked by another plan');
        for (const id of plan.retireIds) {
          const marker = {
            state: 'retiring',
            planHash: confirmation,
            archiveManifestSha256: recovery.manifestSha256,
            archiveKey: recovery.archiveKey,
            markedAt: new Date().toISOString(),
          };
          // No header deletion, audit reassociation, hold release or pointer switch.
          await client.query(
            'INSERT INTO archive_activation_holds(publication_id) VALUES($1) ON CONFLICT(publication_id) DO NOTHING',
            [id],
          );
          await client.query(
            "UPDATE publications SET provenance=jsonb_set(provenance,'{retention_retirement}',$2::jsonb) WHERE id=$1 AND NOT (provenance ? 'retention_retirement')",
            [id, JSON.stringify(marker)],
          );
        }
        // Enroll the two verified legacy roots in the explicitly approved bounded
        // policy. Unique held work is never automatically enrolled or discarded.
        await client.query(
          "UPDATE publications SET provenance=provenance || jsonb_build_object('retention_class','rolling','retention_parent',$2::text) WHERE id=$1",
          [plan.active, plan.rollback],
        );
        await client.query(
          "UPDATE publications SET provenance=provenance || jsonb_build_object('retention_class','rolling') WHERE id=$1",
          [plan.rollback],
        );
        await commit();
        return {
          phase,
          markedIds: plan.retireIds,
          planHash: confirmation,
          physicalShrinkPerformed: false,
        };
      }
      const marked = (
        await client.query(
          "SELECT p.id,p.provenance->'retention_retirement' AS marker FROM publications p JOIN archive_activation_holds h ON h.publication_id=p.id WHERE p.id=ANY($1::text[])",
          [plan.retireIds],
        )
      ).rows;
      if (
        marked.length !== plan.retireIds.length ||
        marked.some(
          (p) =>
            p.marker?.planHash !== confirmation ||
            p.marker?.archiveManifestSha256 !== recovery.manifestSha256,
        )
      )
        throw failure('all targets must be marked by this plan');
      const steps = [
        ['enrichment_workspace', ''],
        ['publication_dataset_refs', ''],
        ['normalized_records', ''],
        [
          'datasets',
          'AND NOT EXISTS (SELECT 1 FROM normalized_records n WHERE n.publication_id=t.publication_id AND n.dataset_key=t.key)',
        ],
        ['entity_aliases', ''],
        ['question_documents', 'AND publication_id IS DISTINCT FROM $3'],
        ['question_index_manifests', 'AND publication_id IS DISTINCT FROM $3'],
      ];
      let batches = 0;
      for (const [table, filter] of steps) {
        while (batches < maxBatches) {
          if ((await checkHeadroom({ client, plan, batchSize })) !== true)
            throw failure('insufficient verified disk/WAL headroom');
          await begin();
          const values = [plan.retireIds, batchSize];
          if (filter.includes('$3')) values.push(plan.reusableIndexId);
          const result = await client.query(
            `DELETE FROM ${table} WHERE ctid IN (SELECT t.ctid FROM ${table} t WHERE t.publication_id=ANY($1::text[]) ${filter} LIMIT $2) RETURNING publication_id`,
            values,
          );
          await commit();
          if (result.rowCount > 0) batches += 1;
          deleted[table] = (deleted[table] || 0) + result.rowCount;
          if (result.rowCount > 0 && onProgress && batches % 20 === 0)
            await onProgress({ batches, deleted: { ...deleted } });
          if (result.rowCount === 0) break;
        }
        if (batches >= maxBatches) break;
      }
      let complete = true;
      for (const [table, filter] of steps) {
        const where = filter.replace('$3', '$2');
        const values = filter.includes('$3')
          ? [plan.retireIds, plan.reusableIndexId]
          : [plan.retireIds];
        const count = Number(
          (
            await client.query(
              `SELECT count(*)::text AS count FROM ${table} t WHERE t.publication_id=ANY($1::text[]) ${where}`,
              values,
            )
          ).rows[0]?.count,
        );
        if (!Number.isSafeInteger(count) || count !== 0) complete = false;
      }
      if (complete) {
        await begin();
        await client.query(
          "UPDATE publications SET provenance=jsonb_set(provenance,'{retention_retirement,state}','\"retired\"'::jsonb) WHERE id=ANY($1::text[])",
          [plan.retireIds],
        );
        await commit();
      }
      return {
        phase,
        deleted,
        batches,
        planHash: confirmation,
        complete,
        note: 'Bounded pass only; rerun verified plan. Original headers/audit links and reusable vectors remain. No physical compaction.',
      };
    } catch (error) {
      primaryError = error;
      discard ||= error.discardConnection === true;
      if (transaction)
        try {
          await client.query('ROLLBACK');
        } catch {
          discard = true;
        }
      if (Object.values(deleted).some((count) => count > 0))
        error.committedRetirementBatches = { ...deleted };
      throw error;
    } finally {
      const unlocked = await releaseSessionLocks(client, locks);
      if (!unlocked) discard = true;
      client.release(discard);
      if (!unlocked) {
        if (primaryError) primaryError.cleanupFailed = true;
        else
          cleanupError = Object.assign(failure('advisory lock cleanup failed'), {
            cleanupFailed: true,
            retirementMayHaveCommitted: acknowledgedCommit,
            committedRetirementBatches: deleted,
            discardConnection: true,
          });
      }
    }
  };
  const result = await execute();
  if (cleanupError) throw cleanupError;
  return result;
}
