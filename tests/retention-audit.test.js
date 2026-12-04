import test from 'node:test';
import assert from 'node:assert/strict';
import {
  planRetention,
  estimateCapacity,
  estimateMaintenance,
  readRetentionAudit,
} from '../src/services/retention-audit.js';

function fixture() {
  return {
    publications: ['old', 'audit', 'base', 'workspace', 'rollback', 'active'].map((id, i) => ({
      id,
      created_at: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
    })),
    active: 'active',
    holds: ['workspace'],
    workspaces: [
      { publication_id: 'workspace', base_publication: 'base', public_at_creation: 'audit' },
    ],
    batches: [],
    syncRuns: [],
    refs: [],
    indexes: [],
    unknownForeignKeys: [],
  };
}

test('preserves active, newest eligible rollback, held workspace and transitive dataset dependencies', () => {
  const input = fixture();
  input.refs = [{ publication_id: 'base', dataset_publication_id: 'old' }];
  const result = planRetention(input);
  assert.equal(result.rollback, 'rollback');
  assert.deepEqual(result.candidates, []);
  assert.ok(
    result.protected.find((x) => x.id === 'old').reasons.includes('dataset-reference:base'),
  );
});

test('completed audit links block candidates; staging and running references remain hard dependencies', () => {
  const input = fixture();
  input.workspaces = [];
  input.syncRuns = [{ id: 'done', status: 'completed', publication_id: 'old' }];
  input.batches = [
    {
      id: 'batch',
      status: 'staging',
      publication_id: 'base',
      base_publication: 'audit',
      step_count: 8,
    },
  ];
  let result = planRetention(input);
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(
    result.auditBlocked.map((x) => x.id),
    ['old'],
  );
  input.syncRuns[0].status = 'running';
  result = planRetention(input);
  assert.deepEqual(result.auditBlocked, []);
  assert.ok(result.protected.some((x) => x.id === 'old'));
});

test('keeps latest ready legacy index when active index absent, and never selects a newer staging snapshot as rollback', () => {
  const input = fixture();
  input.workspaces = [];
  input.indexes = [{ publication_id: 'old', status: 'ready', document_count: 2 }];
  input.publications.push({ id: 'new-stage', created_at: '2027-01-01T00:00:00Z' });
  input.batches.push({
    id: 'b',
    status: 'staging',
    publication_id: 'new-stage',
    base_publication: 'base',
  });
  const result = planRetention(input);
  assert.equal(result.rollback, 'rollback');
  assert.equal(result.recoveryIndex, 'old');
  assert.deepEqual(result.candidates, ['audit']);
});

test('unknown schema links or dangling dependencies fail closed; cycles terminate safely', () => {
  const input = fixture();
  input.unknownForeignKeys = ['unreviewed.fk'];
  assert.deepEqual(planRetention(input).candidates, []);
  input.unknownForeignKeys = [];
  input.refs = [{ publication_id: 'base', dataset_publication_id: 'missing' }];
  assert.throws(() => planRetention(input), /dependency/);
  input.refs = [{ publication_id: 'base', dataset_publication_id: 'workspace' }];
  assert.doesNotThrow(() => planRetention(input));
  input.active = 'missing';
  assert.throws(() => planRetention(input), /active/);
});

test('capacity distinguishes proportional allocation from physical shrink, retained floor and next-clone peak', () => {
  const result = estimateCapacity({
    databaseBytes: 1000,
    quotaBytes: 500,
    active: 'a',
    retainedIds: ['a'],
    relations: [{ name: 'normalized_records', total_bytes: 900 }],
    groups: [
      { table_name: 'normalized_records', publication_id: 'a', rows: 10, row_bytes: 100 },
      { table_name: 'normalized_records', publication_id: 'b', rows: 30, row_bytes: 300 },
    ],
  });
  assert.equal(result.estimatedRetainedBytes, 325);
  assert.equal(result.estimatedNextClonePeakBytes, 550);
  assert.equal(result.immediatePhysicalSavingsGuaranteedBytes, 0);
  assert.equal(result.sustainableWithClone, false);
  assert.throws(() => estimateCapacity({ databaseBytes: -1 }), /capacity/);
});

test('reader starts repeatable read READ ONLY, rolls back on failure and releases connection', async () => {
  const calls = [];
  const client = {
    query: async (sql) => {
      calls.push(sql);
      if (sql.startsWith('SELECT')) throw new Error('synthetic failure');
      return { rows: [] };
    },
    release: (error) => calls.push(error ? 'discard' : 'release'),
  };
  await assert.rejects(readRetentionAudit({ connect: async () => client }), /synthetic failure/);
  assert.equal(calls[0], 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  assert.ok(calls.includes('ROLLBACK'));
  assert.equal(calls.at(-1), 'release');
  assert.ok(!calls.some((sql) => /^(DELETE|UPDATE|INSERT|VACUUM|CREATE|DROP)\b/.test(sql)));
});

test('completed batch target and base remain protected, including all retained steps', () => {
  const input = fixture();
  input.workspaces = [];
  input.batches = [
    {
      id: 'completed',
      status: 'completed',
      publication_id: 'old',
      base_publication: 'audit',
      step_count: 528,
    },
  ];
  assert.deepEqual(planRetention(input).candidates, ['base']);
  assert.deepEqual(
    planRetention(input).auditBlocked.map((x) => x.id),
    ['audit', 'old'],
  );
});

test('disk model rejects full rewrite with small Free headroom and never authorizes a passing scenario', () => {
  const scenario = {
    diskBytes: 2000000000,
    usedBytes: 1740000000,
    rewriteBytes: 495000000,
    walReserveBytes: 64000000,
    safetyReserveBytes: 32000000,
  };
  const result = estimateMaintenance(scenario);
  assert.equal(result.headroomToReadOnlyBytes, 160000000);
  assert.equal(result.fitsBelowReadOnlyThreshold, false);
  assert.equal(estimateMaintenance({ ...scenario, rewriteBytes: 0 }).maintenanceAuthorized, false);
  assert.throws(() => estimateMaintenance({ ...scenario, walReserveBytes: -1 }), /disk scenario/);
});

test('failed rollback discards connection without masking the query error', async () => {
  const client = {
    query: async (sql) => {
      if (sql === 'ROLLBACK') throw new Error('rollback');
      if (sql.startsWith('SELECT')) throw new Error('original');
      return { rows: [] };
    },
    release: (discard) => assert.equal(discard, true),
  };
  await assert.rejects(readRetentionAudit({ connect: async () => client }), /original/);
});
