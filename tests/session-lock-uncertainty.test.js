import test from 'node:test';
import assert from 'node:assert/strict';
import { runSync } from '../src/jobs/run-sync.js';
import { QuestionRepository } from '../src/repositories/question.repository.js';
import { maintainRollingPublications } from '../src/services/rolling-retention.js';

for (const owner of ['sync', 'index']) {
  for (const answer of [true, false, undefined, null, 'true', 1, 'throw']) {
    test(`${owner} permits only explicit acquisition and discards uncertainty: ${answer}`, async () => {
      const primary = new Error('Synthetic lost lock acknowledgement');
      const releases = [];
      const statements = [];
      let work = 0;
      const client = {
        async query(sql) {
          statements.push(sql);
          if (sql.includes('pg_try_advisory_lock')) {
            if (answer === 'throw') throw primary;
            return { rows: answer === undefined ? [] : [{ locked: answer }] };
          }
          if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
          return { rows: [] };
        },
        release(discard) {
          releases.push(discard);
        },
      };
      const pool = { connect: async () => client };
      const handler = async () => {
        work++;
        return 'fixture-publication';
      };
      const operation =
        owner === 'sync'
          ? runSync(pool, 'fixture', 'fixture-scope', handler)
          : new QuestionRepository(pool).withIndexLock(handler);
      if (answer === true) assert.equal(await operation, 'fixture-publication');
      else if (answer === false) {
        if (owner === 'sync') await assert.rejects(operation, { code: 'SYNC_BUSY' });
        else assert.deepEqual(await operation, { status: 'busy' });
      } else
        await assert.rejects(
          operation,
          answer === 'throw' ? (error) => error === primary : /lock.*(unknown|uncertain)/i,
        );
      assert.equal(work, answer === true ? 1 : 0);
      assert.equal(releases.length, 1);
      assert.equal(Boolean(releases[0]), answer !== true && answer !== false);
      assert.equal(
        statements.filter((sql) => sql.includes('pg_advisory_unlock')).length,
        answer === true ? 1 : 0,
      );
    });
  }
}

for (const position of [0, 1]) {
  for (const answer of [false, undefined, 'true', 'throw']) {
    test(`rolling acquisition ${position} handles ${answer} and releases earlier known locks`, async () => {
      const primary = new Error('Synthetic rolling lock acknowledgement lost');
      const acquired = [];
      const unlocked = [];
      let business = 0;
      const client = {
        async query(sql, args) {
          if (sql.includes('pg_backend_pid')) return { rows: [{ pid: 123 }] };
          if (sql.includes('pg_try_advisory_lock')) {
            const index = acquired.length;
            acquired.push(args[0]);
            if (index !== position) return { rows: [{ locked: true }] };
            if (answer === 'throw') throw primary;
            return { rows: answer === undefined ? [] : [{ locked: answer }] };
          }
          if (sql.includes('pg_advisory_unlock')) {
            unlocked.push(args[0]);
            return { rows: [{ pg_advisory_unlock: true }] };
          }
          if (sql.includes('pg_constraint')) {
            business++;
            throw new Error('Business must not start');
          }
          return { rows: [] };
        },
      };
      const operation = maintainRollingPublications(client, { enabled: true });
      if (answer === false) assert.deepEqual(await operation, { status: 'busy' });
      else
        await assert.rejects(
          operation,
          answer === 'throw' ? (error) => error === primary : /lock.*(unknown|uncertain)/i,
        );
      assert.equal(business, 0);
      assert.deepEqual(acquired, [7198405, 7198401].slice(0, position + 1));
      assert.deepEqual(unlocked, position ? [7198405] : []);
      assert.equal(client.retentionDiscard === true, answer !== false);
    });
  }
}

for (const secondaryFailure of ['commit', 'rollback']) {
  test(`failure-audit ${secondaryFailure} uncertainty discards once but preserves import failure`, async () => {
    const primary = Object.assign(new Error('Synthetic provider failure'), {
      code: 'PROVIDER_HTTP_ERROR',
    });
    const secondary = new Error('Synthetic audit failure');
    const releases = [];
    const statements = [];
    const client = {
      async query(sql) {
        statements.push(sql);
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
        if (sql.includes('pg_database_size')) return { rows: [{ bytes: '1000' }] };
        if (secondaryFailure === 'rollback' && sql.includes("status='failed'")) throw secondary;
        if (sql === (secondaryFailure === 'commit' ? 'COMMIT' : 'ROLLBACK')) throw secondary;
        if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
        return { rows: [] };
      },
      release(discard) {
        releases.push(discard);
      },
    };
    const pool = { connect: async () => client };
    await assert.rejects(
      runSync(pool, 'fixture', 'fixture-scope', async () => {
        // Isolate the actual budgeted failure-audit transaction from initial admission fixtures.
        pool.retentionPolicy = { enabled: true };
        throw primary;
      }),
      (error) => error === primary,
    );
    assert.ok(statements.includes('BEGIN'));
    assert.ok(statements.includes('ROLLBACK'));
    assert.equal(releases.length, 1);
    assert.ok(releases[0], 'uncertain audit connection is discarded');
    assert.equal(statements.filter((sql) => sql.includes('pg_advisory_unlock')).length, 1);
  });
}
