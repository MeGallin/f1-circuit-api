import test from 'node:test';
import assert from 'node:assert/strict';
import { validateApproval, checkOperatorHeadroom } from '../src/services/retirement-operator.js';

test('operator approval binds exact plan, archive and accepted recovery limitations', () => {
  const approval = {
    approvedPlanHash: 'a',
    manifestSha256: 'b',
    reviewed: true,
    operatorTaskId: 'parent',
    reviewerTaskId: 'reviewer',
  };
  assert.doesNotThrow(() => validateApproval(approval, 'a', 'b', []));
  assert.throws(() => validateApproval(approval, 'changed', 'b', []), /approval/);
  assert.throws(
    () => validateApproval(approval, 'a', 'b', [{ missing: 'raw' }]),
    /recovery blockers/,
  );
});

test('live disk/WAL checkpoint is fresh, conservative and fails closed', async () => {
  const client = {
    query: async () => ({
      rows: [{ database_bytes: '1000000000', wal_bytes: '100000000', client_sessions: [] }],
    }),
  };
  const approval = {
    trafficStopped: true,
    inFlightRequests: 0,
    observedAt: new Date().toISOString(),
    diskBytes: 2000000000,
    diskUsedBytes: 1500000000,
    databaseBytes: 1000000000,
    walBytes: 100000000,
  };
  assert.equal(await checkOperatorHeadroom(client, approval), true);
  assert.equal(
    await checkOperatorHeadroom(client, { ...approval, diskUsedBytes: 1790000000 }),
    false,
  );
  assert.equal(
    await checkOperatorHeadroom(client, { ...approval, observedAt: '2000-01-01' }),
    false,
  );
  assert.equal(await checkOperatorHeadroom(client, { ...approval, trafficStopped: false }), false);
});

test('drain covers other client roles, never extension workers, and binds platform exceptions to session identity', async () => {
  const platform = {
    pid: 77,
    role: 'supabase_admin',
    applicationName: 'PostgREST',
    backendStart: '2026-11-30T08:00:00Z',
    reason: 'Parent and independent reviewer identified the platform service.',
  };
  const approval = {
    trafficStopped: true,
    inFlightRequests: 0,
    observedAt: new Date().toISOString(),
    diskBytes: 2000000000,
    diskUsedBytes: 1000000000,
    databaseBytes: 800000000,
    walBytes: 100000000,
    platformClientBackends: [platform],
  };
  let sessions = [{ ...platform, role: 'different_app_role' }];
  const client = {
    query: async (sql) => {
      assert.match(sql, /backend_type='client backend'/);
      assert.ok(!sql.includes('usename=current_user'));
      assert.ok(!/terminate|cancel_backend/.test(sql));
      return {
        rows: [{ database_bytes: '800000000', wal_bytes: '100000000', client_sessions: sessions }],
      };
    },
  };
  assert.equal(await checkOperatorHeadroom(client, approval), false);
  sessions = [platform];
  assert.equal(await checkOperatorHeadroom(client, approval), true);
  sessions = [{ ...platform, backendStart: '2026-11-30T09:00:00Z' }];
  assert.equal(await checkOperatorHeadroom(client, approval), false);
  sessions = [{ ...platform, pid: 78 }];
  assert.equal(await checkOperatorHeadroom(client, approval), false);
  sessions = []; // pg_net worker is excluded by the SQL backend_type predicate.
  assert.equal(await checkOperatorHeadroom(client, approval), true);
});

test('pooler auth exception requires exact pgbouncer application and approved full session identity', async () => {
  const auth = {
    pid: 3091951,
    role: 'pgbouncer',
    applicationName: 'Supavisor (auth_query)',
    backendStart: '2026-11-30T10:43:56.10663+00:00',
    reason: 'Parent independently identified the persistent pooler authentication client.',
  };
  const approval = {
    trafficStopped: true,
    inFlightRequests: 0,
    observedAt: new Date().toISOString(),
    diskBytes: 2147483648,
    diskUsedBytes: 1000000000,
    databaseBytes: 800000000,
    walBytes: 100000000,
    platformClientBackends: [auth],
  };
  let session = { ...auth };
  const client = {
    query: async () => ({
      rows: [{ database_bytes: '800000000', wal_bytes: '100000000', client_sessions: [session] }],
    }),
  };
  assert.equal(await checkOperatorHeadroom(client, approval), true);
  for (const applicationName of ['Supavisor', 'Supavisor (auth_query) app', 'f1-circuit-api']) {
    session = { ...auth, applicationName };
    assert.equal(
      await checkOperatorHeadroom(client, { ...approval, platformClientBackends: [session] }),
      false,
    );
  }
  session = { ...auth, pid: auth.pid + 1 };
  assert.equal(await checkOperatorHeadroom(client, approval), false);
  session = { ...auth, backendStart: '2026-11-30T10:43:56.10664+00:00' };
  assert.equal(await checkOperatorHeadroom(client, approval), false);
  session = { ...auth, role: 'postgres' };
  assert.equal(
    await checkOperatorHeadroom(client, { ...approval, platformClientBackends: [session] }),
    false,
  );
  session = { ...auth };
  assert.equal(
    await checkOperatorHeadroom(client, { ...approval, platformClientBackends: [] }),
    false,
  );
});
