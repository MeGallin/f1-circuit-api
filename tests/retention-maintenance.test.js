import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertSessionEndpoint,
  verifySessionBackend,
  assertHeldLocks,
} from '../src/services/maintenance-session.js';
import {
  maintenanceOperation,
  maintenanceOperationHash,
  runMaintenanceStep,
} from '../src/services/retention-maintenance.js';
import { planHash } from '../src/services/publication-retirement.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeArchive } from '../src/services/retention-archive.js';

const ddl =
  'CREATE INDEX normalized_records_order ON public.normalized_records USING btree (publication_id, dataset_key, ordinal, id)';
function maintenanceFixture(
  step,
  { loseAck = false, unpruned = false, changePid = false, falseUnlock = false } = {},
) {
  const plan = {
    active: 'current',
    rollback: 'rollback',
    keepIds: ['current', 'rollback'],
    retireIds: ['old'],
    foreignKeys: [],
    reusableIndexId: 'old',
    recoveryManifestSha256: 'a'.repeat(64),
  };
  const prepared = {
    manifest: {
      schema: { indexes: [{ indexname: 'normalized_records_order', indexdef: ddl }] },
      recoveryBlockers: [],
    },
    verifySource: async () => true,
  };
  const operation = maintenanceOperation(step, plan, prepared.manifest);
  const approval = {
    reviewed: true,
    operatorTaskId: 'parent',
    reviewerTaskId: 'independent-review',
    approvedPlanHash: planHash(plan),
    manifestSha256: plan.recoveryManifestSha256,
    approvedOperationHash: maintenanceOperationHash(operation),
    trafficStopped: true,
    inFlightRequests: 0,
    observedAt: new Date().toISOString(),
    diskBytes: 2147483648,
    diskUsedBytes: 1000000000,
    databaseBytes: 800000000,
    walBytes: 100000000,
  };
  const calls = [];
  let afterOperation = false,
    discarded;
  const client = {
    query: async (sql, values) => {
      calls.push({ sql, values });
      if (sql.includes('pg_advisory_unlock'))
        return { rows: [{ pg_advisory_unlock: !falseUnlock }] };
      if (sql.includes('SELECT pg_backend_pid()'))
        return { rows: [{ pid: changePid && afterOperation ? 124 : 123 }] };
      if (sql.includes('FROM pg_locks')) return { rows: [{ locks: 3 }] };
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('FROM current_publication'))
        return { rows: [{ publication_id: 'current' }] };
      if (sql.startsWith('SELECT id FROM publications'))
        return { rows: ['current', 'rollback', 'old'].map((id) => ({ id })) };
      if (
        (sql.includes('FROM pg_constraint') && !sql.includes('AS constraint_backed')) ||
        sql.includes('SELECT publication_id,dataset_publication_id')
      )
        return { rows: [] };
      if (sql.includes('AS primary_key'))
        return {
          rows: ['normalized_records', 'datasets', 'entity_aliases', 'question_documents'].map(
            (relname) => ({ relname, relrowsecurity: true, primary_key: true }),
          ),
        };
      if (sql.includes('AS count FROM publications p JOIN archive_activation_holds'))
        return { rows: [{ count: 1 }] };
      if (sql.includes('AS count FROM public.')) return { rows: [{ count: unpruned ? 1 : 0 }] };
      if (sql === 'SELECT count(*)::int AS count FROM question_documents')
        return { rows: [{ count: 0 }] };
      if (sql.includes('to_regclass') && sql.includes('AS oid')) return { rows: [{ oid: null }] };
      if (sql.includes('COALESCE(sum(pg_column_size')) return { rows: [{ bytes: '10000000' }] };
      if (sql.includes('AS constraint_backed'))
        return {
          rows: [{ indisprimary: false, indisunique: false, constraint_backed: false, ddl }],
        };
      if (sql.includes('pg_database_size'))
        return {
          rows: [{ database_bytes: '800000000', wal_bytes: '100000000', client_sessions: [] }],
        };
      if (sql === operation.statement) {
        afterOperation = true;
        if (loseAck) throw new Error('acknowledgement lost');
      }
      return { rows: [] };
    },
    release: (discard) => {
      discarded = discard;
    },
  };
  return {
    pool: { connect: async () => client },
    operation,
    plan,
    prepared,
    approval,
    calls,
    discarded: () => discarded,
  };
}

test('session endpoint and stable backend are required before maintenance writes', async () => {
  assert.throws(
    () =>
      assertSessionEndpoint({
        databaseUrl: 'postgresql://example.invalid:6543/db',
        databaseSsl: true,
      }),
    /session/,
  );
  let pid = 1;
  await assert.rejects(
    verifySessionBackend({
      query: async (sql) => ({ rows: sql.includes('pg_backend_pid') ? [{ pid: pid++ }] : [] }),
    }),
    /changed across commits/,
  );
  await assert.rejects(
    assertHeldLocks({ query: async () => ({ rows: [{ locks: 2 }] }) }, [1, 2, 3]),
    /ownership/,
  );
});

test('failed session rollback preserves the primary failure and discards uncertain connection', async () => {
  const original = new Error('inner-pid-failed');
  let pidCalls = 0;
  const client = {
    query: async (sql) => {
      if (sql === 'ROLLBACK') throw new Error('rollback-failed');
      if (sql.includes('pg_backend_pid')) {
        if (++pidCalls > 1) throw original;
        return { rows: [{ pid: 123 }] };
      }
      return { rows: [] };
    },
  };
  await assert.rejects(
    verifySessionBackend(client),
    (error) => error === original && error.discardConnection === true,
  );
});

test('maintenance operation allowlist restricts drop/rewrite and binds actual archived index DDL', () => {
  const manifest = {
    schema: {
      indexes: [
        {
          indexname: 'normalized_records_order',
          indexdef:
            'CREATE INDEX normalized_records_order ON public.normalized_records USING btree (publication_id, dataset_key, ordinal, id)',
        },
      ],
    },
  };
  const plan = { reusableIndexId: 'cache' };
  assert.equal(
    maintenanceOperation('compact-normalized', plan, manifest).statement,
    'VACUUM (FULL, ANALYZE) public.normalized_records',
  );
  assert.equal(
    maintenanceOperation('drop-order-index', plan, manifest).statement,
    'DROP INDEX public.normalized_records_order',
  );
  assert.equal(
    maintenanceOperation('rebuild-order-index', plan, manifest).statement,
    manifest.schema.indexes[0].indexdef,
  );
  assert.throws(
    () => maintenanceOperation('drop-primary-key', plan, manifest),
    /Unknown maintenance/,
  );
  assert.throws(
    () => maintenanceOperation('rebuild-order-index', plan, { schema: { indexes: [] } }),
    /ordering index/,
  );
});

test('unapproved maintenance step cannot connect or execute SQL', async () => {
  await assert.rejects(
    runMaintenanceStep(
      { connect: async () => assert.fail('must not connect') },
      { operation: { step: 'drop-order-index' }, approval: {} },
    ),
    /approval/,
  );
});

test('approved ordering-index drop verifies DDL/constraints and releases every session lock', async () => {
  const f = maintenanceFixture('drop-order-index');
  const result = await runMaintenanceStep(f.pool, f);
  assert.equal(result.committed, true);
  assert.ok(f.calls.some((c) => c.sql === 'DROP INDEX public.normalized_records_order'));
  assert.equal(f.calls.filter((c) => c.sql.startsWith('SELECT pg_advisory_unlock')).length, 3);
  assert.equal(f.discarded(), false);
});

test('full compaction requires prune/release, runs outside transaction and uses a bounded maintenance-only timeout', async () => {
  const f = maintenanceFixture('compact-normalized');
  await runMaintenanceStep(f.pool, f);
  const index = f.calls.findIndex(
    (c) => c.sql === 'VACUUM (FULL, ANALYZE) public.normalized_records',
  );
  const sinceCommit = f.calls.slice(f.calls.findIndex((c) => c.sql === 'COMMIT') + 1, index);
  assert.ok(!sinceCommit.some((c) => c.sql.startsWith('BEGIN')));
  assert.ok(sinceCommit.some((c) => c.sql === "SET statement_timeout='300s'"));
  assert.ok(f.calls.some((c) => c.sql === 'RESET statement_timeout'));
  const blocked = maintenanceFixture('compact-normalized', { unpruned: true });
  await assert.rejects(runMaintenanceStep(blocked.pool, blocked), /fully pruned/);
  assert.ok(!blocked.calls.some((c) => c.sql.startsWith('VACUUM')));
});

test('lost first DDL acknowledgement is uncertain and session is discarded, never reported uncommitted', async () => {
  const f = maintenanceFixture('drop-order-index', { loseAck: true });
  await assert.rejects(
    runMaintenanceStep(f.pool, f),
    (error) =>
      error.maintenanceOutcomeUnknown === true && error.maintenanceMayHaveCommitted === true,
  );
  assert.equal(f.discarded(), true);
});

test('backend change after an operation reports known commit and discards the session', async () => {
  const f = maintenanceFixture('drop-order-index', { changePid: true });
  await assert.rejects(
    runMaintenanceStep(f.pool, f),
    (error) => error.maintenanceMayHaveCommitted === true,
  );
  assert.equal(f.discarded(), true);
});

test('false unlock acknowledgement reports cleanup failure while preserving acknowledged DDL commit', async () => {
  const f = maintenanceFixture('drop-order-index', { falseUnlock: true });
  await assert.rejects(
    runMaintenanceStep(f.pool, f),
    (error) => error.cleanupFailed === true && error.maintenanceMayHaveCommitted === true,
  );
  assert.equal(f.discarded(), true);
});

test('cache restore sends original JSON to PostgreSQL without rounding large metadata integers', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'f1-cache-fidelity-'));
  try {
    const remoteDirectory = join(directory, 'archive');
    const vector = '[' + ['1', ...new Array(1535).fill('0')].join(',') + ']';
    const json = `{"publication_id":"old","document_id":"doc","entity_type":"driver","entity_id":"driver:synthetic","dataset_key":"profile:synthetic","title":"Synthetic","content":"Synthetic","metadata":{"integer":9007199254740993},"embedding":${JSON.stringify(vector)},"content_hash":"synthetic","embedding_model":"text-embedding-3-small","created_at":"2026-11-30T00:00:00Z"}`;
    await writeArchive({
      directory: remoteDirectory,
      records: [{ table: 'question_documents', json }],
      schema: {
        foreignKeys: [],
        indexes: [{ indexname: 'normalized_records_order', indexdef: ddl }],
      },
    });
    const f = maintenanceFixture('restore-cache');
    const client = await f.pool.connect(),
      query = client.query;
    let payload;
    client.query = async (sql, values) => {
      if (sql === 'SELECT pg_database_size(current_database())::text AS bytes')
        return { rows: [{ bytes: '200000000' }] };
      if (sql.includes('SELECT count(*)::int AS count FROM question_documents WHERE'))
        return { rows: [{ count: 1 }] };
      if (sql.startsWith('INSERT INTO question_documents')) payload = values[1];
      return query(sql, values);
    };
    await runMaintenanceStep(f.pool, { ...f, remoteDirectory });
    assert.ok(payload.includes('9007199254740993'));
    assert.ok(!payload.includes('9007199254740992'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
