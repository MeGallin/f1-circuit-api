import test from 'node:test';
import assert from 'node:assert/strict';
import { CurrentSeasonScheduler } from '../src/jobs/current-season-scheduler.js';

const activationAt = Date.parse('2026-12-12T12:00:00Z');
const details = {
  year: 2026,
  round: 1,
  eventId: 'event:fixture',
  activationAt,
  expiresAt: activationAt + 10_000,
};

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture({ calendar = false, at = activationAt + 1 } = {}) {
  const entered = deferred();
  const release = deferred();
  let held = false;
  let now = at;
  const calls = { imports: 0, provisions: 0, timers: 0 };
  const scheduler = new CurrentSeasonScheduler({
    enabled: true,
    intervalMs: 1000,
    graceMs: 0,
    windowMs: 10_000,
    rescanMs: 1000,
    now: () => new Date(now),
    repository: {
      async snapshot() {
        return { id: 'fixture' };
      },
      async get(key) {
        if (key === 'seasons') return { items: [{ year: calendar ? 2025 : 2026 }] };
        if (!held && (calendar ? key === 'events:2025' : key.startsWith('results:'))) {
          held = true;
          entered.resolve();
          await release.promise;
        }
        if (key.startsWith('events:')) return { items: [] };
        return null;
      },
    },
    importRound: async () => {
      calls.imports++;
      return 'fixture-publication';
    },
    provisionSeason: async () => {
      calls.provisions++;
    },
    scheduleTimer: () => {
      calls.timers++;
      return calls.timers;
    },
    cancelTimer() {},
  });
  return {
    scheduler,
    calls,
    entered: entered.promise,
    release: () => release.resolve(),
    setNow: (value) => {
      now = value;
    },
  };
}

test('stop during calendar reads cannot start season provisioning or arm another timer', async () => {
  const f = fixture({ calendar: true });
  const running = f.scheduler.trigger();
  await f.entered;
  const stopped = f.scheduler.stop();
  f.release();
  await stopped;
  assert.equal((await running).status, 'stopped');
  assert.deepEqual(f.calls, { imports: 0, provisions: 0, timers: 0 });
});

test('stop during coverage reads cannot start an import or arm another timer', async () => {
  const f = fixture();
  const running = f.scheduler.triggerWindow(details);
  await f.entered;
  const stopped = f.scheduler.stop();
  f.release();
  await stopped;
  assert.equal((await running).status, 'stopped');
  assert.deepEqual(f.calls, { imports: 0, provisions: 0, timers: 0 });
});

for (const offset of [0, 1]) {
  test(`expiry during coverage reads prevents a new import at expiry+${offset}`, async () => {
    const f = fixture();
    const running = f.scheduler.triggerWindow(details);
    await f.entered;
    f.setNow(details.expiresAt + offset);
    f.release();
    await running;
    assert.equal(f.calls.imports, 0);
    assert.equal(f.calls.timers, 1, 'existing rescan path advances the expired watch');
    await f.scheduler.stop();
  });
}

test('fresh time before activation rearms rather than importing after a coverage read', async () => {
  const f = fixture();
  const running = f.scheduler.triggerWindow(details);
  await f.entered;
  f.setNow(details.activationAt - 1);
  f.release();
  assert.equal((await running).status, 'scheduled');
  assert.equal(f.calls.imports, 0);
  assert.equal(f.calls.timers, 1);
  await f.scheduler.stop();
});

test('activation boundary permits an import already accepted before stop to drain', async () => {
  const f = fixture({ at: activationAt });
  const importEntered = deferred();
  const finishImport = deferred();
  f.scheduler.importRound = async () => {
    f.calls.imports++;
    importEntered.resolve();
    await finishImport.promise;
    return 'fixture-publication';
  };
  const running = f.scheduler.triggerWindow(details);
  await f.entered;
  f.release();
  await importEntered.promise;
  const stopped = f.scheduler.stop();
  finishImport.resolve();
  await Promise.all([running, stopped]);
  assert.equal(f.calls.imports, 1);
  assert.equal(f.calls.timers, 0);
});
