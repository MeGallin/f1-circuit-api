import test from 'node:test';
import assert from 'node:assert/strict';
import { retirementPlan, planHash, runRetirement } from '../src/services/publication-retirement.js';

const active = 'active',
  rollback = 'rollback',
  held = 'held';
const inventory = () => ({
  plan: { active, rollback, recoveryIndex: 'indexed', blockers: [] },
  publications: [active, rollback, held, 'indexed', 'old'].map((id) => ({ id })),
  refs: [{ publication_id: held, dataset_publication_id: 'old' }],
  groups: [],
  database: { observed_at: '2026-11-30T10:00:00Z', bytes: '1000' },
});
const receipt = {
  manifestSha256: 'a'.repeat(64),
  archiveKey: 'private/manifest.json',
  publications: [held, 'indexed', 'old'],
  localVerified: true,
  remoteVerified: true,
  sourceMatchVerified: true,
  approvedBy: 'independent-review',
  trafficStopped: true,
};

test('retirement protects current/rollback dependency closure while proposing unused held versions', () => {
  const source = inventory();
  source.refs.push({ publication_id: rollback, dataset_publication_id: 'old' });
  const plan = retirementPlan(source, receipt);
  assert.deepEqual(plan.retireIds, [held, 'indexed']);
  assert.deepEqual(plan.keepIds, [active, 'old', rollback]);
  assert.equal(plan.reusableIndexId, 'indexed');
});

test('unknown dependencies and missing rollback fail closed; missing recovery coverage blocks plan', () => {
  const source = inventory();
  source.plan.rollback = null;
  assert.throws(() => retirementPlan(source, receipt), /rollback/);
  source.plan.rollback = rollback;
  source.refs.push({ publication_id: active, dataset_publication_id: 'missing' });
  assert.throws(() => retirementPlan(source, receipt), /dependency/);
  assert.throws(() => retirementPlan(inventory(), { ...receipt, publications: [] }), /recovery/);
});

test('apply is disabled by default and rejects wrong plan hash before connecting', async () => {
  const plan = retirementPlan(inventory(), receipt);
  const pool = { connect: async () => assert.fail('must not connect') };
  await assert.rejects(
    runRetirement(pool, { plan, confirmation: planHash(plan), recovery: receipt }),
    /disabled/,
  );
  await assert.rejects(
    runRetirement(pool, { enabled: true, plan, confirmation: 'wrong', recovery: receipt }),
    /confirmation/,
  );
});

function connection({
  root = active,
  busy = false,
  markedPlan,
  deleteOnce = false,
  falseUnlock = false,
} = {}) {
  const calls = [];
  let deletedOnce = false;
  const client = {
    query: async (sql, values) => {
      calls.push({ sql, values });
      if (sql.includes('SELECT pg_backend_pid()')) return { rows: [{ pid: 123 }] };
      if (sql.includes('pg_advisory_unlock'))
        return { rows: [{ pg_advisory_unlock: !falseUnlock }] };
      if (sql.includes('FROM pg_locks')) return { rows: [{ locks: 3 }] };
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: !busy }] };
      if (sql.includes('FROM current_publication')) return { rows: [{ publication_id: root }] };
      if (sql.includes('SELECT id FROM publications'))
        return { rows: [active, rollback, held, 'indexed', 'old'].map((id) => ({ id })) };
      if (sql.includes('SELECT publication_id,dataset_publication_id')) return { rows: [] };
      if (sql.startsWith('SELECT p.id') && sql.includes('JOIN archive_activation_holds'))
        return {
          rows: markedPlan.retireIds.map((id) => ({
            id,
            marker: {
              planHash: planHash(markedPlan),
              archiveManifestSha256: receipt.manifestSha256,
            },
          })),
        };
      if (deleteOnce && sql.startsWith('DELETE FROM normalized_records') && !deletedOnce) {
        deletedOnce = true;
        return { rows: [{ publication_id: held }], rowCount: 1 };
      }
      if (sql.includes('RETURNING')) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    },
    release: (discard) => calls.push({ sql: discard ? 'discard' : 'release' }),
  };
  return { pool: { connect: async () => client }, calls };
}

test('changed current or busy importer aborts without retirement writes', async () => {
  const plan = retirementPlan(inventory(), receipt);
  for (const scenario of [{ root: 'changed' }, { busy: true }]) {
    const { pool, calls } = connection(scenario);
    await assert.rejects(
      runRetirement(pool, {
        enabled: true,
        plan,
        confirmation: planHash(plan),
        recovery: receipt,
        verifyRecovery: async () => true,
      }),
      /changed|busy/,
    );
    assert.ok(!calls.some((x) => /^(UPDATE|INSERT|DELETE)/.test(x.sql)));
  }
});

test('mark uses existing activation holds, preserves headers/audit links and verifies recovery before writes', async () => {
  const plan = retirementPlan(inventory(), receipt);
  const { pool, calls } = connection();
  let verified = false;
  const result = await runRetirement(pool, {
    enabled: true,
    plan,
    confirmation: planHash(plan),
    recovery: receipt,
    verifyRecovery: async () => {
      verified = true;
      return true;
    },
  });
  assert.equal(result.phase, 'mark');
  assert.equal(verified, true);
  assert.ok(calls.some((x) => x.sql.startsWith('INSERT INTO archive_activation_holds')));
  assert.ok(
    !calls.some((x) =>
      /DELETE FROM (publications|sync_runs|archive_batches|archive_steps)/.test(x.sql),
    ),
  );
  assert.ok(calls.some((x) => x.sql === 'COMMIT'));
});

test('prune refuses unverified traffic drain and unverified recovery', async () => {
  const plan = retirementPlan(inventory(), receipt);
  const { pool, calls } = connection();
  await assert.rejects(
    runRetirement(pool, {
      enabled: true,
      phase: 'prune',
      plan,
      confirmation: planHash(plan),
      recovery: { ...receipt, trafficStopped: false },
      verifyRecovery: async () => true,
    }),
    /traffic/,
  );
  await assert.rejects(
    runRetirement(pool, {
      enabled: true,
      plan,
      confirmation: planHash(plan),
      recovery: receipt,
      verifyRecovery: async () => false,
    }),
    /recovery/,
  );
  assert.ok(!calls.some((x) => /^(UPDATE|INSERT|DELETE)/.test(x.sql)));
});

test('bounded prune skips empty earlier stages, deletes at most one row batch and keeps reusable vectors', async () => {
  const plan = retirementPlan(inventory(), receipt);
  const { pool, calls } = connection({ markedPlan: plan, deleteOnce: true });
  const result = await runRetirement(pool, {
    enabled: true,
    phase: 'prune',
    plan,
    confirmation: planHash(plan),
    recovery: receipt,
    verifyRecovery: async () => true,
    checkHeadroom: async () => true,
    batchSize: 10,
    maxBatches: 1,
  });
  assert.equal(result.batches, 1);
  assert.equal(result.deleted.normalized_records, 1);
  assert.ok(!calls.some((c) => c.sql.startsWith('DELETE FROM datasets')));
  assert.ok(
    calls.find((c) => c.sql.startsWith('DELETE FROM normalized_records')).values.includes(10),
  );
  assert.ok(calls.every((c) => !/VACUUM|TRUNCATE|DROP INDEX/.test(c.sql)));
});

test('headroom refusal performs no deletion and all acquired session locks are released', async () => {
  const plan = retirementPlan(inventory(), receipt);
  const { pool, calls } = connection({ markedPlan: plan });
  await assert.rejects(
    runRetirement(pool, {
      enabled: true,
      phase: 'prune',
      plan,
      confirmation: planHash(plan),
      recovery: receipt,
      verifyRecovery: async () => true,
      checkHeadroom: async () => false,
    }),
    /headroom/,
  );
  assert.ok(!calls.some((c) => c.sql.startsWith('DELETE')));
  assert.equal(calls.filter((c) => c.sql.startsWith('SELECT pg_advisory_unlock')).length, 3);
});

test('lost first mutation COMMIT acknowledgement reports uncertainty and discards the session', async () => {
  const plan = retirementPlan(inventory(), receipt);
  const { pool, calls } = connection();
  const client = await pool.connect(),
    originalQuery = client.query;
  let commits = 0;
  client.query = async (sql, values) => {
    if (sql === 'COMMIT' && ++commits === 2) throw new Error('lost commit ack');
    return originalQuery(sql, values);
  };
  await assert.rejects(
    runRetirement(pool, {
      enabled: true,
      plan,
      confirmation: planHash(plan),
      recovery: receipt,
      verifyRecovery: async () => true,
    }),
    (error) => error.retirementOutcomeUnknown === true,
  );
  assert.equal(calls.at(-1).sql, 'discard');
});

test('false unlock result is a cleanup failure with acknowledged mark preserved', async () => {
  const plan = retirementPlan(inventory(), receipt);
  const { pool, calls } = connection({ falseUnlock: true });
  await assert.rejects(
    runRetirement(pool, {
      enabled: true,
      plan,
      confirmation: planHash(plan),
      recovery: receipt,
      verifyRecovery: async () => true,
    }),
    (error) => error.cleanupFailed === true && error.retirementMayHaveCommitted === true,
  );
  assert.equal(calls.at(-1).sql, 'discard');
});
