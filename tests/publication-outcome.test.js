import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicationRepository } from '../src/repositories/publication.repository.js';
import { runSync } from '../src/jobs/run-sync.js';
import { safeSyncError } from '../src/observability/sync-error.js';
import { LatestRaceDataRefresh } from '../src/jobs/latest-race-refresh.js';
import { CurrentSeasonScheduler } from '../src/jobs/current-season-scheduler.js';

const neutral = 'Publication could not be confirmed. Reload to check the latest results.';

function fixture({ commitFails = false, visible = false } = {}) {
  const primary = new Error('Synthetic commit transport failure');
  const statements = [];
  const releases = [];
  const client = {
    async query(sql, args) {
      statements.push({ sql, args });
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
      if (sql === 'COMMIT' && commitFails) throw primary;
      return { rows: [] };
    },
    release(discard) {
      releases.push(Boolean(discard));
    },
  };
  const pool = {
    connect: async () => ({ ...client }),
    query: async (sql, args) => {
      statements.push({ sql, args });
      return { rows: visible ? [{ id: args[0] }] : [] };
    },
  };
  const repo = new PublicationRepository(pool);
  repo.snapshot = async () => null;
  return { pool, repo, primary, statements, releases };
}

for (const outcome of ['ordinary', 'reconciled', 'unknown']) {
  test(`runSync records ${outcome} publication outcome without replay`, async () => {
    const f = fixture({ commitFails: outcome !== 'ordinary', visible: outcome === 'reconciled' });
    let calls = 0;
    const work = () => {
      calls++;
      return f.repo.publish([], {}, {});
    };
    let publication;
    if (outcome === 'unknown') {
      await assert.rejects(
        runSync(f.pool, 'fixture', 'scope', work),
        (error) => error === f.primary,
      );
      assert.equal(f.primary.publicationOutcomeUnknown, true);
      assert.match(f.primary.candidatePublicationId, /^[a-f0-9-]{36}$/);
      assert.equal(f.pool.retentionStatus.candidatePublicationId, f.primary.candidatePublicationId);
      const updates = f.statements.filter(({ sql }) => sql.startsWith('UPDATE sync_runs'));
      assert.equal(updates.length, 1);
      assert.equal(
        updates[0].sql,
        "UPDATE sync_runs SET error_code='PUBLICATION_OUTCOME_UNKNOWN' WHERE id=$1",
      );
      assert.equal(updates[0].args.length, 1);
    } else {
      publication = await runSync(f.pool, 'fixture', 'scope', work);
      assert.match(publication, /^[a-f0-9-]{36}$/);
      assert.ok(
        f.statements.some(
          ({ sql, args }) => sql.includes("status='completed'") && args[1] === publication,
        ),
      );
    }
    assert.equal(calls, 1);
    assert.deepEqual(f.releases, [outcome !== 'ordinary', false]);
  });
}

test('ordinary work failure retains failed audit behavior', async () => {
  const f = fixture();
  await assert.rejects(
    runSync(f.pool, 'fixture', 'scope', async () => {
      throw f.primary;
    }),
    (error) => error === f.primary,
  );
  assert.ok(f.statements.some(({ sql }) => sql.includes("status='failed',completed_at=now()")));
});

for (const cleanup of ['commit', 'rollback']) {
  test(`unknown outcome audit ${cleanup} failure preserves publication error and discards once`, async () => {
    const primary = Object.assign(new Error('Original publication uncertainty'), {
      publicationOutcomeUnknown: true,
      candidatePublicationId: 'candidate',
    });
    const releases = [];
    const client = {
      async query(sql) {
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
        if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
        if (sql.includes('pg_database_size')) return { rows: [{ bytes: '1000' }] };
        if (cleanup === 'rollback' && sql.startsWith('UPDATE sync_runs'))
          throw new Error('Audit failed');
        if (sql === (cleanup === 'commit' ? 'COMMIT' : 'ROLLBACK'))
          throw new Error('Cleanup failed');
        return { rows: [] };
      },
      release(discard) {
        releases.push(Boolean(discard));
      },
    };
    const pool = { connect: async () => client };
    await assert.rejects(
      runSync(pool, 'fixture', 'scope', async () => {
        pool.retentionPolicy = { enabled: true };
        throw primary;
      }),
      (error) => error === primary,
    );
    assert.deepEqual(releases, [true]);
    assert.equal(pool.retentionStatus.candidatePublicationId, 'candidate');
  });
}

test('unknown publication diagnostics are neutral and do not expose internal candidate or transport details', () => {
  const error = Object.assign(new Error('unsafe transport diagnostics'), {
    publicationOutcomeUnknown: true,
    candidatePublicationId: 'internal',
  });
  assert.deepEqual(safeSyncError(error), { code: 'PUBLICATION_OUTCOME_UNKNOWN', message: neutral });
});

test('manual refresh maps uncertain publication to neutral 503', async () => {
  const error = Object.assign(new Error('unsafe transport diagnostics'), {
    publicationOutcomeUnknown: true,
    candidatePublicationId: 'internal',
  });
  const refresh = new LatestRaceDataRefresh({
    repository: {
      snapshot: async () => ({ id: 'base' }),
      get: async (key) => ({
        items:
          key === 'seasons'
            ? [{ year: 2026 }]
            : [
                {
                  id: 'event',
                  year: 2026,
                  round: 1,
                  schedule: {
                    startsAt: '2026-10-01T12:00:00Z',
                    date: '2026-10-01',
                    timePrecision: 'second',
                  },
                },
              ],
      }),
    },
    importRound: async () => {
      throw error;
    },
    getLastRun: async () => null,
    now: () => new Date('2026-10-02T00:00:00Z'),
  });
  await assert.rejects(
    refresh.refresh(2026),
    (actual) =>
      actual.status === 503 && actual.code === 'SERVICE_UNAVAILABLE' && actual.message === neutral,
  );
});

test('scheduler logs neutral diagnostics for unknown publication', async () => {
  const messages = [];
  const scheduler = new CurrentSeasonScheduler({
    enabled: true,
    repository: { snapshot: async () => ({ id: 'base' }), get: async () => null },
    importRound: async () => {
      throw Object.assign(new Error('unsafe'), { publicationOutcomeUnknown: true });
    },
    now: () => new Date(1000),
    scheduleTimer: () => ({ unref() {} }),
    cancelTimer() {},
    logger: { error: (details, message) => messages.push({ details, message }) },
  });
  await scheduler.triggerWindow({
    year: 2026,
    round: 1,
    eventId: 'event',
    activationAt: 0,
    expiresAt: 10000,
  });
  assert.equal(messages[0].message, neutral);
  assert.deepEqual(messages[0].details, {
    code: 'PUBLICATION_OUTCOME_UNKNOWN',
    message: neutral,
    year: 2026,
    round: 1,
    eventId: 'event',
  });
  await scheduler.stop();
});
