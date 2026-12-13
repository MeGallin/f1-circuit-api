import test from 'node:test';
import assert from 'node:assert/strict';
import { ArchiveRepository } from '../src/repositories/archive.repository.js';
import { EnrichmentRepository } from '../src/repositories/enrichment.repository.js';

for (const kind of ['archive', 'enrichment']) {
  test(`${kind} invalid publication input does not stage observations or borrow a connection`, async () => {
    let connected = 0;
    let staged = 0;
    const pool = {
      connect: async () => {
        connected++;
        throw new Error('Must validate before connection');
      },
    };
    const repo =
      kind === 'archive' ? new ArchiveRepository(pool) : new EnrichmentRepository(pool, {});
    repo.observation = async () => {
      staged++;
    };
    repo.batch = { status: 'staging', publication_id: 'held' };
    await assert.rejects(
      repo.publish(kind === 'archive' ? [{ key: 'invalid' }] : [], {}, {}, [{ id: 'raw' }]),
    );
    assert.equal(connected, 0);
    assert.equal(staged, 0);
  });
}

for (const kind of [
  'archive.open',
  'archive.publish',
  'archive.activate',
  'enrichment.open',
  'enrichment.publish',
]) {
  for (const rollbackFails of [false, true]) {
    test(`${kind} preserves its primary failure when rollback ${rollbackFails ? 'fails' : 'succeeds'}`, async () => {
      const primary = new Error('Original transaction failure');
      const queries = [];
      const releases = [];
      const client = {
        async query(sql) {
          queries.push(sql);
          if (sql === 'BEGIN') throw primary;
          if (sql === 'ROLLBACK' && rollbackFails) throw new Error('Cleanup failed');
          return { rows: [] };
        },
        release(discard) {
          releases.push(Boolean(discard));
        },
      };
      const pool = { connect: async () => client };
      const repo = kind.startsWith('archive')
        ? new ArchiveRepository(pool)
        : new EnrichmentRepository(pool, {});
      repo.batch = { status: 'staging', publication_id: 'held' };
      repo.workspace = { publication_id: 'held' };
      repo.pendingObservations = new Map();
      const method = kind.split('.')[1];
      await assert.rejects(
        method === 'publish' ? repo.publish([], {}) : repo[method]('fixture', 'phase'),
        (error) => error === primary,
      );
      assert.deepEqual(queries, ['BEGIN', 'ROLLBACK']);
      assert.deepEqual(releases, [rollbackFails]);
    });
  }
}
