import { capacityResponder } from './future-capacity-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertPublicationBudget } from '../src/services/publication-storage-budget.js';
import { PublicationRepository } from '../src/repositories/publication.repository.js';
import { loadConfig } from '../src/config/env.js';
import { ArchiveRepository } from '../src/repositories/archive.repository.js';

test('real configuration enables retention by default with explicit operator opt-out', () => {
  const env = { DATABASE_URL: 'postgresql://fixture:fixture@example.invalid/f1' };
  assert.deepEqual(loadConfig(env).retentionPolicy, { enabled: true });
  assert.deepEqual(loadConfig({ ...env, PUBLICATION_RETENTION_ENABLED: 'false' }).retentionPolicy, {
    enabled: false,
  });
  assert.deepEqual(loadConfig({ ...env, PUBLICATION_RETENTION_ENABLED: 'true' }).retentionPolicy, {
    enabled: true,
  });
  assert.throws(
    () => loadConfig({ ...env, PUBLICATION_RETENTION_ENABLED: 'yes' }),
    /PUBLICATION_RETENTION_ENABLED/,
  );
});

test('aliases, provenance and raw observations cannot bypass aggregate admission', async () => {
  const respond = capacityResponder();
  const client = { query: async (sql) => respond(sql) ?? { rows: [] } };
  assert.equal(
    (await assertPublicationBudget(client, { enabled: true }, 'active', [])).admissible,
    true,
  );
  for (const key of ['aliases', 'provenance', 'observations'])
    await assert.rejects(
      assertPublicationBudget(client, { enabled: true }, null, [], { [key]: 'x'.repeat(30000000) }),
      { code: 'SERVICE_UNAVAILABLE' },
    );
});

test('rejected changed-observation refreshes leave no independently persisted raw writes', async () => {
  const calls = [];
  const client = {
    query: async (sql) => {
      calls.push(sql);
      if (sql.includes('pg_database_size'))
        return { rows: [{ bytes: '500000000', clone_row_bytes: '0' }] };
      return { rows: [] };
    },
    release() {},
  };
  const repository = new PublicationRepository({
    retentionPolicy: { enabled: true },
    connect: async () => client,
    query: () => assert.fail('no observation pool INSERT'),
  });
  repository.maintainRetention = async () => ({ status: 'complete' });
  for (let i = 0; i < 3; i++) {
    const observation = {
      id: `changed-${i}`,
      provider: 'synthetic',
      payload: { value: i },
    };
    await assert.rejects(repository.publish([], {}, {}, [observation]), {
      code: 'SERVICE_UNAVAILABLE',
    });
    assert.ok(calls.includes('BEGIN'));
    assert.ok(calls.includes('ROLLBACK'));
  }
  assert.ok(!calls.some((sql) => sql.startsWith('INSERT')));
});

test('resumed archive batches lock and refuse over-capacity observations/aliases before writes', async () => {
  const calls = [];
  const client = {
    query: async (sql) => {
      calls.push(sql);
      return {
        rows: sql.includes('pg_database_size')
          ? [{ bytes: '500000000', clone_row_bytes: '0' }]
          : [],
      };
    },
    release() {},
  };
  const repository = new ArchiveRepository({
    retentionPolicy: { enabled: true },
    connect: async () => client,
  });
  repository.batch = { publication_id: 'held', status: 'staging' };
  repository.pendingObservations = new Map([['new', { id: 'new', payload: {} }]]);
  await assert.rejects(repository.publish([], { alias: 'synthetic' }), {
    code: 'SERVICE_UNAVAILABLE',
  });
  assert.ok(calls.includes('SELECT pg_advisory_xact_lock(7198401)'));
  assert.ok(!calls.some((sql) => /^(INSERT|DELETE|UPDATE)/.test(sql)));
});

test('inactive policy does no extra queries and enabled guard rejects actual over-capacity storage', async () => {
  await assertPublicationBudget({ query: () => assert.fail('disabled') }, undefined, null, []);
  await assert.rejects(
    assertPublicationBudget(
      { query: async () => ({ rows: [{ bytes: '501000000', clone_row_bytes: '1' }] }) },
      { enabled: true },
      'current',
      [],
    ),
    { code: 'SERVICE_UNAVAILABLE' },
  );
});

test('guard reserves reusable factual/index pools, incoming growth and the next cycle together', async () => {
  const respond = capacityResponder();
  const client = { query: async (sql) => respond(sql) ?? { rows: [] } };
  const result = await assertPublicationBudget(client, { enabled: true }, 'current', []);
  assert.ok(result.peakBytes < 500000000);
  assert.ok(result.cloneReserveBytes >= 40000000);
  assert.ok(result.indexReserveBytes >= 25000000);
  assert.equal(result.admissible, true);
  await assert.rejects(
    assertPublicationBudget(client, { enabled: true }, 'current', [
      { items: ['x'.repeat(30000000)] },
    ]),
    { code: 'SERVICE_UNAVAILABLE' },
  );
});

test('real publication writer refuses before creating a new header when guard fails', async () => {
  const sql = [];
  const client = {
    query: async (query) => {
      sql.push(query);
      if (query.includes('pg_database_size'))
        return { rows: [{ bytes: '600000000', clone_row_bytes: '1' }] };
      if (query.includes('FROM current_publication'))
        return { rows: [{ publication_id: 'current' }] };
      return { rows: [] };
    },
    release() {},
  };
  const repo = new PublicationRepository({
    retentionPolicy: { enabled: true },
    connect: async () => client,
  });
  repo.maintainRetention = async () => ({ status: 'complete' });
  await assert.rejects(repo.publish([], {}, {}), { code: 'SERVICE_UNAVAILABLE' });
  assert.ok(!sql.some((query) => query.startsWith('INSERT')));
  assert.ok(sql.includes('ROLLBACK'));
});
