import { createHash } from 'node:crypto';
import { verifyArchive } from './retention-archive.js';
import { planHash, assertRetirementState } from './publication-retirement.js';
import { validateApproval, checkOperatorHeadroom } from './retirement-operator.js';
import {
  verifySessionBackend,
  assertBackendIdentity,
  assertHeldLocks,
  releaseSessionLocks,
} from './maintenance-session.js';

const locks = [7198403, 7198405, 7198401];
const fingerprint = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (message) => {
  throw new Error(`Retention maintenance: ${message}`);
};
const tables = {
  'compact-normalized': 'normalized_records',
  'compact-datasets': 'datasets',
  'compact-aliases': 'entity_aliases',
};

export function maintenanceOperation(step, plan, manifest) {
  const ddl = manifest.schema.indexes.find(
    (index) => index.indexname === 'normalized_records_order',
  )?.indexdef;
  if (
    !ddl ||
    !/^CREATE INDEX normalized_records_order ON public\.normalized_records USING btree \(publication_id, dataset_key, ordinal, id\)$/.test(
      ddl,
    )
  )
    fail('archived ordering index DDL required');
  let statement;
  if (tables[step]) statement = `VACUUM (FULL, ANALYZE) public.${tables[step]}`;
  else if (step === 'truncate-question-documents')
    statement = 'TRUNCATE TABLE public.question_documents';
  else if (step === 'drop-order-index') statement = 'DROP INDEX public.normalized_records_order';
  else if (step === 'rebuild-order-index') statement = ddl;
  else if (step === 'restore-cache') {
    if (!plan.reusableIndexId) fail('compatible cache ID required');
    statement = `RESTORE ARCHIVED CACHE ${plan.reusableIndexId}`;
  } else fail('Unknown maintenance operation');
  return {
    step,
    statement,
    timeoutMs: 300000,
    retirementPlanHash: planHash(plan),
    manifestSha256: plan.recoveryManifestSha256,
    reusableIndexId: plan.reusableIndexId,
    operationHashVersion: 1,
  };
}
export const maintenanceOperationHash = fingerprint;

export async function inspectMaintenanceOperation(pool, operation, plan) {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await assertRetirementState(client, plan);
    const metrics = (
      await client.query(
        "SELECT pg_database_size(current_database())::text AS database_bytes,(SELECT COALESCE(sum(size),0)::text FROM pg_ls_waldir()) AS wal_bytes,current_setting('transaction_read_only') AS read_only,now() AS observed_at",
      )
    ).rows[0];
    const relations = (
      await client.query(
        "SELECT c.relname,pg_total_relation_size(c.oid)::text AS total_bytes,pg_table_size(c.oid)::text AS table_bytes,pg_indexes_size(c.oid)::text AS index_bytes FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname IN('normalized_records','datasets','entity_aliases','question_documents')",
      )
    ).rows;
    const indexes = (
      await client.query(
        "SELECT c.relname,pg_relation_size(c.oid)::text AS bytes,i.indisprimary,i.indisunique,pg_get_indexdef(c.oid) AS ddl FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE i.indrelid='public.normalized_records'::regclass",
      )
    ).rows;
    return {
      mode: 'DRY_RUN_READ_ONLY',
      operation,
      operationHash: fingerprint(operation),
      metrics,
      relations,
      indexes,
      requiresFreshReviewedDiskApproval: true,
    };
  } finally {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    client.release(discard);
  }
}

async function requirePruned(client, plan) {
  for (const table of [
    'normalized_records',
    'datasets',
    'entity_aliases',
    'publication_dataset_refs',
    'enrichment_workspace',
  ]) {
    const count = Number(
      (
        await client.query(
          `SELECT count(*)::text AS count FROM public.${table} WHERE publication_id=ANY($1::text[])`,
          [plan.retireIds],
        )
      ).rows[0]?.count,
    );
    if (count !== 0) fail('retired children must be fully pruned before compaction/rebuild');
  }
}

async function preserveConstraints(client) {
  const rows = (
    await client.query(
      "SELECT t.relname,t.relrowsecurity,EXISTS(SELECT 1 FROM pg_index i WHERE i.indrelid=t.oid AND i.indisprimary) AS primary_key FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='public' AND t.relname IN('normalized_records','datasets','entity_aliases','question_documents')",
    )
  ).rows;
  if (
    rows.length !== 4 ||
    rows.some((row) => row.relrowsecurity !== true || row.primary_key !== true)
  )
    fail('primary key/RLS baseline differs');
}

/** Exactly one hash-approved maintenance step. No implicit next step or deployment. */
export async function runMaintenanceStep(
  pool,
  { operation, plan, prepared, remoteDirectory, approval } = {},
) {
  if (!plan || !prepared || !operation || !approval) fail('reviewed maintenance approval required');
  validateApproval(
    approval,
    planHash(plan),
    plan.recoveryManifestSha256,
    prepared.manifest.recoveryBlockers || [],
  );
  const canonical = maintenanceOperation(operation.step, plan, prepared.manifest);
  if (
    fingerprint(operation) !== fingerprint(canonical) ||
    approval.approvedOperationHash !== fingerprint(canonical)
  )
    fail('exact operation approval required');
  const client = await pool.connect();
  const held = [];
  let discard = false,
    transaction = false,
    committed = false,
    attempted = false,
    acknowledgementPending = false,
    primaryError = null;
  let cleanupError = null;
  const execute = async () => {
    try {
      const backendPid = await verifySessionBackend(client);
      for (const key of locks) {
        if (
          !(await client.query('SELECT pg_try_advisory_lock($1) AS locked', [key])).rows[0]?.locked
        )
          fail('import/index/publication busy');
        held.push(key);
      }
      await assertBackendIdentity(client, backendPid);
      await assertHeldLocks(client, locks);
      await assertRetirementState(client, plan);
      await preserveConstraints(client);
      const marked = Number(
        (
          await client.query(
            "SELECT count(*)::int AS count FROM publications p JOIN archive_activation_holds h ON h.publication_id=p.id WHERE p.id=ANY($1::text[]) AND p.provenance->'retention_retirement'->>'planHash'=$2",
            [plan.retireIds, planHash(plan)],
          )
        ).rows[0]?.count,
      );
      if (marked !== plan.retireIds.length) fail('all retired IDs must be held by this plan');
      // Include all original publications for table-wide question truncation proof,
      // not merely obsolete factual versions. Hash-only SQL remains bounded.
      if (
        !(await prepared.verifySource({
          client,
          plan: { ...plan, retireIds: [...plan.keepIds, ...plan.retireIds] },
        }))
      )
        fail('source/archive comparison failed');
      let reserveBytes = 16000000;
      if (tables[operation.step]) {
        await requirePruned(client, plan);
        const questions = Number(
          (await client.query('SELECT count(*)::int AS count FROM question_documents')).rows[0]
            ?.count,
        );
        const orderIndex = (
          await client.query("SELECT to_regclass('public.normalized_records_order') AS oid")
        ).rows[0]?.oid;
        if (questions !== 0 || orderIndex)
          fail('release archived question data and ordering index before full rewrite');
        const raw = Number(
          (
            await client.query(
              `SELECT COALESCE(sum(pg_column_size(t)),0)::text AS bytes FROM public.${tables[operation.step]} t`,
            )
          ).rows[0]?.bytes,
        );
        if (!Number.isSafeInteger(raw) || raw < 0) fail('missing rewrite size');
        reserveBytes = Math.ceil(raw * 3) + 64000000;
      }
      if (operation.step === 'rebuild-order-index') {
        await requirePruned(client, plan);
        const count = Number(
          (await client.query('SELECT count(*)::text AS count FROM normalized_records')).rows[0]
            ?.count,
        );
        if (!Number.isSafeInteger(count) || count < 0) fail('missing index row count');
        reserveBytes += count * 512;
      }
      if (!(await checkOperatorHeadroom(client, approval, { reserveBytes })))
        fail('fresh verified disk/WAL headroom insufficient');
      await client.query("SET statement_timeout='300s'");
      await client.query("SET lock_timeout='2s'");
      if (operation.step === 'drop-order-index') {
        const index = (
          await client.query(
            "SELECT i.indisprimary,i.indisunique,EXISTS(SELECT 1 FROM pg_constraint c WHERE c.conindid=i.indexrelid) AS constraint_backed,pg_get_indexdef(i.indexrelid) AS ddl FROM pg_index i WHERE i.indexrelid=to_regclass('public.normalized_records_order')",
          )
        ).rows[0];
        if (
          index &&
          (index.indisprimary ||
            index.indisunique ||
            index.constraint_backed ||
            index.ddl !==
              prepared.manifest.schema.indexes.find(
                (row) => row.indexname === 'normalized_records_order',
              ).indexdef)
        )
          fail('ordering index differs or backs a constraint');
        if (index) {
          attempted = true;
          acknowledgementPending = true;
          await client.query(operation.statement);
          acknowledgementPending = false;
          committed = true;
        }
      } else if (operation.step === 'restore-cache') {
        await requirePruned(client, plan);
        let batch = [],
          restored = 0,
          expected = 0;
        const flush = async () => {
          if (!batch.length) return;
          await assertBackendIdentity(client, backendPid);
          await assertHeldLocks(client, locks);
          await assertRetirementState(client, plan);
          if (!(await checkOperatorHeadroom(client, approval, { reserveBytes: 64000000 })))
            fail('cache restore headroom exhausted');
          const payload = '[' + batch.join(',') + ']';
          const bytes = Number(
            (await client.query('SELECT pg_database_size(current_database())::text AS bytes'))
              .rows[0]?.bytes,
          );
          if (
            !Number.isSafeInteger(bytes) ||
            bytes + Buffer.byteLength(payload) * 4 + 16000000 >= 500000000
          )
            fail('cache restore allocation exceeds free budget');
          await client.query('BEGIN');
          transaction = true;
          attempted = true;
          await client.query(
            `INSERT INTO question_documents(publication_id,document_id,entity_type,entity_id,dataset_key,title,content,metadata,embedding,content_hash,embedding_model,created_at)
          SELECT $1,x.document_id,x.entity_type,x.entity_id,x.dataset_key,x.title,x.content,x.metadata,x.embedding::vector,x.content_hash,x.embedding_model,x.created_at
          FROM jsonb_to_recordset($2::jsonb) AS x(document_id text,entity_type text,entity_id text,dataset_key text,title text,content text,metadata jsonb,embedding text,content_hash text,embedding_model text,created_at timestamptz)
          ON CONFLICT(publication_id,document_id) DO NOTHING`,
            [plan.reusableIndexId, payload],
          );
          acknowledgementPending = true;
          await client.query('COMMIT');
          acknowledgementPending = false;
          transaction = false;
          committed = true;
          restored += batch.length;
          batch = [];
        };
        await verifyArchive(remoteDirectory, {
          async onRecord(record) {
            if (
              record.table !== 'question_documents' ||
              record.row.publication_id !== plan.reusableIndexId
            )
              return;
            if (record.row.embedding_model !== 'text-embedding-3-small')
              fail('incompatible cache model');
            const vector =
              typeof record.row.embedding === 'string'
                ? JSON.parse(record.row.embedding)
                : record.row.embedding;
            if (
              !Array.isArray(vector) ||
              vector.length !== 1536 ||
              !vector.every(Number.isFinite) ||
              !vector.some((n) => n !== 0)
            )
              fail('invalid archived vector');
            expected++;
            batch.push(record.json);
            if (batch.length >= 100) await flush();
          },
        });
        await flush();
        const actual = Number(
          (
            await client.query(
              'SELECT count(*)::int AS count FROM question_documents WHERE publication_id=$1',
              [plan.reusableIndexId],
            )
          ).rows[0]?.count,
        );
        if (!expected || actual !== expected || restored !== expected)
          fail('cache restore count mismatch');
        if (!(await prepared.verifySource({ client, plan })))
          fail('restored cache differs from archive');
      } else {
        if (
          operation.step === 'rebuild-order-index' &&
          (await client.query("SELECT to_regclass('public.normalized_records_order') AS oid"))
            .rows[0]?.oid
        )
          fail('ordering index already present; inspect its definition');
        // VACUUM FULL runs here with no BEGIN, on this maintenance session only.
        attempted = true;
        acknowledgementPending = true;
        await client.query(operation.statement);
        acknowledgementPending = false;
        committed = true;
      }
      await assertBackendIdentity(client, backendPid);
      await assertHeldLocks(client, locks);
      await assertRetirementState(client, plan);
      await preserveConstraints(client);
      const measured = (
        await client.query(
          'SELECT pg_database_size(current_database())::text AS database_bytes,(SELECT COALESCE(sum(size),0)::text FROM pg_ls_waldir()) AS wal_bytes',
        )
      ).rows[0];
      return {
        step: operation.step,
        operationHash: fingerprint(operation),
        committed,
        backendPid,
        measured,
        nextStepAutomatic: false,
        refreshDiskApprovalBeforeNextStep: true,
      };
    } catch (error) {
      primaryError = error;
      discard ||= error.discardConnection === true;
      if (acknowledgementPending) {
        discard = true;
        error.maintenanceOutcomeUnknown = true;
      }
      if (transaction)
        try {
          await client.query('ROLLBACK');
        } catch {
          discard = true;
        }
      error.maintenanceMayHaveCommitted = committed || attempted;
      throw error;
    } finally {
      try {
        await client.query('RESET statement_timeout');
        await client.query('RESET lock_timeout');
      } catch {
        discard = true;
      }
      const unlocked = await releaseSessionLocks(client, held);
      if (!unlocked) discard = true;
      client.release(discard);
      if (!unlocked) {
        if (primaryError) primaryError.cleanupFailed = true;
        else
          cleanupError = Object.assign(
            new Error('Retention maintenance: advisory lock cleanup failed'),
            {
              cleanupFailed: true,
              maintenanceMayHaveCommitted: committed || attempted,
              discardConnection: true,
            },
          );
      }
    }
  };
  const result = await execute();
  if (cleanupError) throw cleanupError;
  return result;
}
