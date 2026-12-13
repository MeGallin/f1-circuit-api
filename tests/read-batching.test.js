import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import request from 'supertest';
import { ReadService } from '../src/services/read.service.js';
import { AnalyticsService } from '../src/services/analytics.service.js';
import { requestDatasets } from '../src/repositories/request-datasets.js';
import { operations } from '../src/schemas/contract.js';
import { MemoryRepository, appFixture, eventId } from './helpers.js';

const operation = (id) => operations.find((item) => item.operationId === id);
const set = (items) => ({
  items,
  coverage: 'partial',
  verification: 'source-only',
  warnings: [],
  provenance: { sources: [] },
});

function repository(sets) {
  const calls = { batches: [], keys: [], singles: [], active: 0, maximum: 0, snapshots: 0 };
  return {
    calls,
    async snapshot() {
      calls.snapshots++;
      return { id: 'pinned' };
    },
    async keys(prefix, snapshot) {
      assert.equal(snapshot, 'pinned');
      calls.keys.push(prefix);
      return [...sets.keys()].filter((key) => key.startsWith(prefix));
    },
    async get(key, snapshot) {
      assert.equal(snapshot, 'pinned');
      calls.singles.push(key);
      return sets.get(key) || null;
    },
    async getMany(keys, snapshot) {
      assert.equal(snapshot, 'pinned');
      calls.batches.push([...keys]);
      calls.maximum = Math.max(calls.maximum, ++calls.active);
      await setImmediate();
      calls.active--;
      return new Map([...keys].reverse().map((key) => [key, sets.get(key) || null]));
    },
  };
}

test('request dataset batches are sequential, bounded to256 and retain requested Map order/nulls', async () => {
  const keys = Array.from({ length: 513 }, (_, index) => `key:${index}`);
  const repo = repository(new Map(keys.slice(0, -1).map((key) => [key, set([{ id: key }])])));
  const read = requestDatasets(repo, 'pinned');
  const result = await read(keys);
  assert.deepEqual(
    repo.calls.batches.map((batch) => batch.length),
    [256, 256, 1],
  );
  assert.equal(repo.calls.maximum, 1);
  assert.deepEqual([...result.keys()], keys);
  assert.equal(result.get(keys.at(-1)), null);
  await read(keys);
  assert.equal(repo.calls.batches.length, 3, 'cache belongs only to this request');
});

test('aggregate uses pinned ordered batches instead of per-key reads and retains ETag semantics', async () => {
  const keys = Array.from({ length: 513 }, (_, index) => `source:${index}`);
  const repo = repository(new Map(keys.map((key) => [key, set([{ id: key }])])));
  const service = new ReadService(repo);
  const args = { params: {}, query: { limit: 100 } };
  const first = await service.read(operation('getSources'), args);
  assert.deepEqual(
    repo.calls.batches.map((batch) => batch.length),
    [256, 256, 1],
  );
  assert.deepEqual(repo.calls.singles, []);
  assert.equal(repo.calls.snapshots, 1);
  assert.equal(repo.calls.maximum, 1);
  assert.deepEqual(
    first.body.data.items.map((item) => item.id),
    keys.slice(0, 100),
  );
  assert.equal(first.body.data.page.total, 513);
  const second = await service.read(operation('getSources'), args);
  assert.equal(first.etag, second.etag);
  assert.deepEqual(first.body.data, second.body.data);
  assert.equal(repo.calls.batches.length, 6, 'no global cache between requests');
});

test('aggregate propagates required batch snapshot errors without returning partial data', async () => {
  const repo = repository(new Map([['source:one', set([{ id: 'one' }])]]));
  const expired = Object.assign(new Error('Synthetic expired snapshot'), {
    code: 'SNAPSHOT_EXPIRED',
  });
  repo.getMany = async () => {
    throw expired;
  };
  await assert.rejects(
    new ReadService(repo).read(operation('getSources'), { params: {}, query: {} }),
    (error) => error === expired,
  );
});

test('history batches session/results/event context in order and leaves missing optional details null', async () => {
  const sets = new Map([
    ['profile:driver:fixture', set([{ id: 'driver:fixture', kind: 'driver' }])],
  ]);
  for (let index = 0; index < 300; index++) {
    const event = { id: `event:2024:${index}`, year: 2024 };
    const session = { id: `session:${event.id}:race`, eventId: event.id };
    sets.set(`sessions:${event.id}`, set([session]));
    sets.set(
      `results:${session.id}`,
      set([
        {
          id: `row:${index}`,
          sessionId: session.id,
          entry: { drivers: [{ id: 'driver:fixture' }] },
        },
      ]),
    );
    if (index !== 299) sets.set(`event:${event.id}`, set([{ event }]));
  }
  const repo = repository(sets);
  const result = await new ReadService(repo).read(operation('getdriverHistory'), {
    params: { id: 'driver:fixture' },
    query: { limit: 100 },
  });
  assert.deepEqual(
    repo.calls.batches.map((batch) => batch.length),
    [256, 44, 256, 44, 256, 44],
  );
  assert.deepEqual(repo.calls.singles, ['profile:driver:fixture']);
  assert.equal(repo.calls.maximum, 1);
  assert.equal(result.body.data.items[0].eventContext.event.id, 'event:2024:0');
  const cursor = result.body.data.page.nextCursor;
  const last = await new ReadService(repo).read(operation('getdriverHistory'), {
    params: { id: 'driver:fixture' },
    query: {
      limit: 100,
      cursor: Buffer.from(
        JSON.stringify({ ...JSON.parse(Buffer.from(cursor, 'base64url').toString()), offset: 200 }),
      ).toString('base64url'),
    },
  });
  assert.equal(last.body.data.items.at(-1).id, 'row:299');
  assert.equal(last.body.data.items.at(-1).eventContext, null);
});

test('circuit history never enumerates or reads sessions', async () => {
  const repo = repository(
    new Map([
      ['profile:circuit:fixture', set([{ id: 'circuit:fixture', kind: 'circuit' }])],
      [
        'events:2024',
        set([{ id: 'event:fixture', year: 2024, circuit: { id: 'circuit:fixture' } }]),
      ],
    ]),
  );
  await new ReadService(repo).read(operation('getcircuitHistory'), {
    params: { id: 'circuit:fixture' },
    query: {},
  });
  assert.ok(!repo.calls.keys.includes('sessions:'));
});

function analyticsFixture() {
  const repo = new MemoryRepository();
  const calls = { profiles: [], batches: [], qualifying: [] };
  const get = repo.get.bind(repo);
  repo.get = async (key, snapshot) => {
    assert.equal(snapshot, 'synthetic-publication');
    if (key.startsWith('profile:')) calls.profiles.push(key);
    if (key.startsWith('qualifying:')) calls.qualifying.push(key);
    return get(key, snapshot);
  };
  const keys = repo.keys.bind(repo);
  repo.keys = async (prefix, snapshot) => {
    assert.notEqual(prefix, 'profile:', 'profile catalogue scans are forbidden');
    return keys(prefix, snapshot);
  };
  repo.getMany = async (keys, snapshot) => {
    assert.equal(snapshot, 'synthetic-publication');
    calls.batches.push([...keys]);
    return new Map([...keys].reverse().map((key) => [key, repo.sets.get(key) || null]));
  };
  return { repo, calls, service: new AnalyticsService(repo) };
}

test('dashboard fetches only selected unique progression profiles and checks kind/id/number', async () => {
  const { repo, calls, service } = analyticsFixture();
  repo.sets.set(
    'profile:driver:example-one',
    set([
      { kind: 'driver', id: 'driver:wrong', metrics: [{ key: 'number', value: '99' }] },
      { kind: 'driver', id: 'driver:example-one', metrics: [{ key: 'number', value: '11' }] },
    ]),
  );
  const result = await service.dashboard({
    season: 2024,
    driverIds: 'driver:example-one,driver:example-one',
  });
  assert.deepEqual(calls.batches, [['profile:driver:example-one']]);
  assert.deepEqual(calls.profiles, []);
  assert.equal(result.body.data.analyticsDashboard.pointsProgression.series[0].number, '11');
});

test('missing or mismatched driver profile keeps progression number null', async () => {
  for (const value of [
    null,
    { kind: 'constructor', id: 'driver:example-one' },
    { kind: 'driver', id: 'driver:wrong' },
  ]) {
    const { repo, service } = analyticsFixture();
    repo.sets.set(
      'profile:driver:example-one',
      value ? set([{ ...value, metrics: [{ key: 'number', value: '99' }] }]) : null,
    );
    const result = await service.dashboard({ season: 2024, driverIds: 'driver:example-one' });
    assert.equal(result.body.data.analyticsDashboard.pointsProgression.series[0].number, null);
  }
});

test('comparison reads no profiles and selected qualifying is fetched only once per event', async () => {
  const { repo, calls, service } = analyticsFixture();
  await service.driverComparison({
    season: 2024,
    drivers: 'driver:example-one,driver:example-two',
    sessionType: 'qualifying',
  });
  assert.deepEqual(calls.profiles, []);
  assert.deepEqual(calls.batches, []);
  const qualifying = repo.sets
    .get(`sessions:${eventId}`)
    .items.find((session) => session.kind === 'qualifying');
  assert.deepEqual(calls.qualifying, [`qualifying:${qualifying.id}`]);
});

test('existing route results and conditional ETag response remain contract-compatible', async () => {
  const { app } = appFixture();
  const first = await request(app).get('/api/v1/sources/status').expect(200);
  await request(app)
    .get('/api/v1/sources/status')
    .set('If-None-Match', first.headers.etag)
    .expect(304);
});
