import { QuestionService } from '../src/services/question.service.js';
import { requestData } from '../src/questions/request-data.js';
import { Jolpica } from '../src/providers/jolpica/client.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { normalizeWeekend } from '../src/models/normalization.js';
import { syntheticWeekend } from '../fixtures/synthetic-weekend.js';
import { nextSeasonWindow, applyStagedSeasonRetention } from '../src/services/season-retention.js';
import { PublicationRepository } from '../src/repositories/publication.repository.js';
import { SyncService } from '../src/services/sync.service.js';
import {
  CurrentSeasonScheduler,
  DEFAULT_AUTO_SYNC_RESCAN_MS,
  createJolpicaSeasonScheduler,
} from '../src/jobs/current-season-scheduler.js';
import { buildQuestionDocuments } from '../src/questions/document-builder.js';
import { enrichmentFixture } from './enrichment-fixture.js';
import { appFixture } from './helpers.js';

const window = { fromYear: 2007, toYear: 2026 };
function weekend() {
  const bundle = syntheticWeekend();
  for (const race of new Set([...bundle.calendar, bundle.race])) {
    race.season = '2027';
    race.date = '2027-03-07';
  }
  bundle.observations = [
    {
      url: 'https://api.jolpi.ca/ergast/f1/2027/1/results.json?limit=100&offset=0',
      retrievedAt: '2027-03-07T20:00:00Z',
      payload: {
        MRData: { total: '2', offset: '0', RaceTable: { Races: [structuredClone(bundle.race)] } },
      },
    },
  ];
  return bundle;
}
function normalized(bundle = weekend()) {
  return normalizeWeekend(bundle, { retrievedAt: '2027-03-07T20:00:00Z', sources: [] });
}
const raceKey = 'results:session:event:2027:synthetic-grand-prix:race';
const sessionKey = 'sessions:event:2027:synthetic-grand-prix';

for (const kind of [
  'sprint',
  'qualifying',
  'practice',
  'weather',
  'laps',
  'standing',
  'partial-prefix',
  'no-proof',
  'no-winner',
  'gap',
  'unknown-position',
  'unavailable',
  'not-completed',
]) {
  test(`P1: ${kind} alone cannot advance the historical window`, () => {
    const { sets } = normalized();
    const race = structuredClone(sets.find((set) => set.key === raceKey));
    const sessions = structuredClone(sets.find((set) => set.key === sessionKey));
    let incoming;
    if (['sprint', 'qualifying', 'practice'].includes(kind)) {
      race.key = race.key.replace(/:race$/, `:${kind}`);
      race.items.forEach((row) => {
        row.sessionId = row.sessionId.replace(/:race$/, `:${kind}`);
      });
      incoming = [race, sessions];
    } else if (['weather', 'laps', 'standing'].includes(kind)) {
      const prefix = { weather: 'weather:', laps: 'laps:', standing: 'standings:' }[kind];
      incoming = sets.filter((set) => set.key.startsWith(prefix));
      if (kind === 'weather')
        incoming = [
          {
            ...race,
            key: 'weather:session:event:2027:synthetic-grand-prix:race',
            schema: 'Weather',
          },
        ];
    } else {
      if (kind === 'partial-prefix') race.items = race.items.slice(0, 1);
      if (kind === 'no-proof') delete race.classificationCompleteness;
      if (kind === 'no-winner') race.items = race.items.slice(1);
      if (kind === 'gap') race.items[1].position = 3;
      if (kind === 'unknown-position') race.items[1].position = null;
      if (kind === 'unavailable') race.coverage = 'unavailable';
      if (kind === 'not-completed') sessions.items[0].status = 'unknown';
      incoming = [race, sessions];
    }
    assert.deepEqual(nextSeasonWindow(window, incoming), window);
  });
}

test('P1: normalized completed Grand Prix classification advances without standings', () => {
  const sets = normalized().sets.filter((set) => [raceKey, sessionKey].includes(set.key));
  assert.equal(sets.find((set) => set.key === raceKey).coverage, 'partial');
  assert.deepEqual(nextSeasonWindow(window, sets), { fromYear: 2008, toYear: 2027 });
});

test('P1: persisted next-year calendar drives actual scheduler/SyncService and public routes, not Ask', async (t) => {
  const { pool } = await enrichmentFixture();
  t.after(() => pool.end());
  pool.query = ((original) => async (sql, values) => {
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
    if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
    return original(sql, values);
  })(pool.query.bind(pool));
  const repo = new PublicationRepository(pool);
  const bundle = weekend();
  const calendarOnly = structuredClone(bundle);
  delete calendarOnly.race.Results;
  calendarOnly.standings = {};
  const service = new SyncService(repo);
  await service.publish(calendarOnly, 'jolpica');
  const before = await repo.snapshot();
  assert.deepEqual(before.provenance.season_retention, window);
  assert.equal((await repo.get('seasons', before.id)).items[0].year, 2027);
  assert.equal((await repo.get('events:2027', before.id)).items.length, 1);
  assert.equal(await repo.get(sessionKey, before.id), null);
  assert.equal(await repo.get('event:event:2027:synthetic-grand-prix', before.id), null);
  assert.equal(
    await repo.get('qualifying:session:event:2027:synthetic-grand-prix:qualifying', before.id),
    null,
  );
  const { app } = appFixture(repo);
  const calendarResponse = await request(app).get('/api/v1/seasons/2027/calendar').expect(200);
  assert.equal(calendarResponse.body.data.items.length, 1);
  const summary = await request(app).get('/api/v1/seasons/2027/summary').expect(200);
  assert.equal(Object.values(summary.body.data)[0].latestCompletedEvent, null);
  await request(app)
    .get(`/api/v1/sessions/${encodeURIComponent(raceKey.slice('results:'.length))}/results`)
    .expect(404);
  await request(app).get('/api/v1/seasons/2028/calendar').expect(404);
  const ask = await repo.get('seasons', before.id);
  const sets = await Promise.all(
    (await pool.query('SELECT key FROM datasets WHERE publication_id=$1', [before.id])).rows.map(
      ({ key }) => repo.get(key, before.id),
    ),
  );
  sets.push({
    key: 'profile:circuit:future-only',
    schema: 'Profile',
    items: [{ id: 'circuit:future-only', kind: 'circuit', displayName: 'Future Only' }],
  });
  sets.find((set) => set.key === 'events:2027').items[0].circuit.id = 'circuit:future-only';
  const docs = buildQuestionDocuments({ publicationId: before.id, sets });
  assert.ok(
    !docs.some(
      (doc) => doc.dataset_key.includes('2027') || doc.entity_id === 'circuit:future-only',
    ),
  );
  assert.ok(!docs.some((doc) => doc.dataset_key === 'seasons'));
  assert.deepEqual(ask.retentionWindow, window);
  const scheduler = createJolpicaSeasonScheduler({
    pool,
    repository: repo,
    service,
    provider: {
      weekend: async (year, round) => {
        assert.equal(year, 2027);
        assert.equal(round, 1);
        return bundle;
      },
    },
    config: { autoSyncEnabled: true },
    now: () => new Date('2027-03-07T19:00:00Z'),
    scheduleTimer: () => ({ unref() {} }),
    cancelTimer() {},
  });
  t.after(() => scheduler.stop());
  await scheduler.scheduleNext();
  const after = await repo.snapshot();
  assert.notEqual(after.id, before.id);
  assert.deepEqual(after.provenance.season_retention, { fromYear: 2008, toYear: 2027 });
  assert.equal((await repo.get(raceKey, after.id)).items[0].position, 1);
  assert.deepEqual((await repo.snapshot(before.id)).provenance.season_retention, window);
});

test('P1: staged archive uses projected positions and completed sessions; calendar survives without facts', async (t) => {
  const { pool } = await enrichmentFixture();
  t.after(() => pool.end());
  const repo = new PublicationRepository(pool);
  const calendar = normalized().sets.filter((set) => ['seasons', 'events:2027'].includes(set.key));
  const id = await repo.publish(calendar, {}, {});
  const client = await pool.connect();
  t.after(() => client.release());
  await applyStagedSeasonRetention(client, id);
  assert.ok(await repo.get('events:2027', id));
  // Stage actual normalized source rows, not synthetic Standing advancement.
  for (const set of normalized().sets.filter((set) => [raceKey, sessionKey].includes(set.key))) {
    const { items, ...metadata } = set;
    await pool.query('INSERT INTO datasets VALUES($1,$2,$3,$4,$5,$6,$7)', [
      id,
      set.key,
      set.schema,
      set.coverage,
      set.verification,
      set.evidenceId,
      JSON.stringify(metadata),
    ]);
    for (const [ordinal, row] of items.entries())
      await pool.query('INSERT INTO normalized_records VALUES($1,$2,$3,$4,$5)', [
        id,
        set.key,
        row.id,
        ordinal,
        JSON.stringify(row),
      ]);
  }
  const plan = await applyStagedSeasonRetention(client, id);
  assert.deepEqual(plan.window, { fromYear: 2008, toYear: 2027 });
});

test('P1: completed status on a partial normalized provider prefix is insufficient', () => {
  const bundle = weekend();
  bundle.race.Results = bundle.race.Results.slice(0, 1);
  const { sets } = normalized(bundle);
  assert.equal(sets.find((set) => set.key === sessionKey).items[0].status, 'completed');
  assert.deepEqual(nextSeasonWindow(window, sets), window);
});

test('P1: provider totals, offsets, duplicate rows and missing pages must reconcile', () => {
  for (const defect of ['total', 'offset', 'duplicate', 'missing', 'no-source']) {
    const bundle = weekend();
    const data = bundle.observations[0].payload.MRData;
    if (defect === 'total') data.total = '3';
    if (defect === 'offset') data.offset = '1';
    if (defect === 'duplicate')
      data.RaceTable.Races[0].Results[1] = data.RaceTable.Races[0].Results[0];
    if (defect === 'missing') data.RaceTable.Races[0].Results.pop();
    if (defect === 'no-source') bundle.observations = [];
    assert.deepEqual(nextSeasonWindow(window, normalized(bundle).sets), window, defect);
  }
});

test('P1: multi-page season-wide archive results supply independent completeness', () => {
  const bundle = weekend();
  const race = structuredClone(bundle.race);
  bundle.observations = [0, 1].map((offset) => ({
    url: `https://api.jolpi.ca/ergast/f1/2027/results.json?limit=1&offset=${offset}`,
    payload: {
      MRData: {
        total: '2',
        offset: String(offset),
        RaceTable: { Races: [{ ...race, Results: [race.Results[offset]] }] },
      },
    },
  }));
  assert.deepEqual(nextSeasonWindow(window, normalized(bundle).sets), {
    fromYear: 2008,
    toYear: 2027,
  });
});

test('P1: provider allows next-year calendar discovery but not arbitrary future years', async () => {
  const nextYear = new Date().getUTCFullYear() + 1;
  const provider = new Jolpica({
    get: async () => ({ payload: { MRData: { total: '0', RaceTable: { Races: [] } } } }),
  });
  assert.deepEqual((await provider.season(nextYear)).records, []);
  await assert.rejects(provider.season(nextYear + 1), /Invalid season/);
  await assert.rejects(provider.refreshWeekend(nextYear, 1), /Invalid season/);
});

for (const dateOnly of [false, true])
  test(`P1: actual scheduler provisions from 2026-only storage (${dateOnly ? 'date-only to exact' : 'exact'})`, async (t) => {
    const { pool } = await enrichmentFixture();
    t.after(() => pool.end());
    pool.query = ((original) => async (sql, values) => {
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
      return original(sql, values);
    })(pool.query.bind(pool));
    const repo = new PublicationRepository(pool);
    const service = new SyncService(repo);
    const bundle = weekend();
    await repo.publish(
      [
        {
          key: 'seasons',
          schema: 'Season',
          coverage: 'partial',
          verification: 'source-only',
          evidenceId: 'evidence:synthetic-seed',
          items: [
            {
              ...normalized().sets.find((set) => set.key === 'seasons').items[0],
              id: 'season:2026',
              year: 2026,
              completedCount: 0,
            },
          ],
        },
        {
          key: 'events:2026',
          schema: 'EventSummary',
          coverage: 'partial',
          verification: 'source-only',
          evidenceId: 'evidence:synthetic-seed',
          items: [],
        },
        {
          key: 'standings:2007:drivers',
          schema: 'Standing',
          coverage: 'partial',
          verification: 'source-only',
          evidenceId: 'evidence:synthetic-seed',
          items: [{ id: 'standing:2007:old', year: 2007 }],
        },
      ],
      {},
      {},
    );
    let calendarCalls = 0,
      raceCalls = 0;
    let now = new Date('2027-01-01T00:00:00Z');
    const scheduler = createJolpicaSeasonScheduler({
      pool,
      repository: repo,
      service,
      config: { autoSyncEnabled: true },
      now: () => now,
      scheduleTimer: () => ({ unref() {} }),
      cancelTimer() {},
      provider: {
        season: async (year) => {
          calendarCalls++;
          assert.equal(year, 2027);
          const records = structuredClone(bundle.calendar);
          if (dateOnly && calendarCalls < 3) delete records[0].time;
          return { records, observations: [] };
        },
        weekend: async () => {
          raceCalls++;
          return bundle;
        },
      },
    });
    t.after(() => scheduler.stop());
    const [first, concurrent] = await Promise.all([scheduler.poll(), scheduler.poll()]);
    assert.equal(first.status, dateOnly ? 'idle' : 'scheduled', JSON.stringify(first));
    assert.deepEqual(concurrent, first);
    assert.equal(calendarCalls, 1);
    assert.equal(raceCalls, 0);
    const discovered = await repo.snapshot();
    assert.deepEqual(discovered.provenance.season_retention, window);
    assert.ok(await repo.get('standings:2007:drivers', discovered.id));
    assert.ok(await repo.get('events:2027', discovered.id));
    assert.equal(await repo.get(raceKey, discovered.id), null);
    assert.equal(await repo.get(sessionKey, discovered.id), null);
    await scheduler.poll();
    assert.equal(calendarCalls, dateOnly ? 2 : 1);
    assert.equal(
      (await repo.snapshot()).id,
      discovered.id,
      'unchanged calendar must not republish',
    );
    now = new Date('2027-03-07T19:00:00Z');
    await scheduler.poll();
    assert.equal(raceCalls, 1);
    const published = await repo.snapshot();
    assert.deepEqual(published.provenance.season_retention, { fromYear: 2008, toYear: 2027 });
    assert.equal(await repo.get('standings:2007:drivers', published.id), null);
    assert.ok(await repo.get('standings:2007:drivers', discovered.id));
  });

test('P1: future-only circuit profiles cannot reach deterministic Ask profile loading', async (t) => {
  const { pool } = await enrichmentFixture();
  t.after(() => pool.end());
  const repo = new PublicationRepository(pool);
  const sets = normalized().sets.filter((set) => ['seasons', 'events:2027'].includes(set.key));
  sets.push({
    key: 'profile:circuit:example-circuit',
    schema: 'Profile',
    coverage: 'partial',
    items: [{ id: 'circuit:example-circuit', kind: 'circuit', metrics: [] }],
  });
  const id = await repo.publish(sets, {}, {});
  const source = {
    get: (key) => repo.get(key, id),
    keys: async (prefix) =>
      (await pool.query('SELECT key FROM datasets WHERE publication_id=$1', [id])).rows
        .map((row) => row.key)
        .filter((key) => key.startsWith(prefix)),
  };
  const helpers = requestData(
    {},
    { id },
    source,
    { fromYear: null, toYear: null },
    Date.now() + 10000,
  );
  helpers.setRetentionWindow(window);
  const profiles = await new QuestionService(repo).profiles(helpers);
  assert.ok(!profiles.items.some((row) => row.id === 'circuit:example-circuit'));
  assert.equal(await repo.get('profile:circuit:example-circuit', id), null);
});

for (const coverageFailure of [false, true])
  test(`P1/P2: later event date-only calendar rescans (${coverageFailure ? 'coverage failure' : 'success'})`, async (t) => {
    const calendar = normalized().sets.find((set) => set.key === 'events:2027');
    calendar.items[0].schedule.startsAt = null;
    calendar.items[0].schedule.timePrecision = 'date';
    calendar.items[0].status = 'unknown';
    const exact = structuredClone(calendar.items[0]);
    exact.id = 'event:2027:later';
    exact.round = 2;
    exact.schedule = {
      date: '2027-04-01',
      startsAt: '2027-04-01T12:00:00Z',
      timePrecision: 'second',
    };
    calendar.items.push(exact);
    const delays = [];
    const callbacks = [];
    let provisions = 0;
    let now = new Date('2027-01-01T00:00:00Z');
    const scheduler = new CurrentSeasonScheduler({
      enabled: true,
      repository: {
        snapshot: async () => ({ id: 'p' }),
        get: async (key) => {
          if (coverageFailure && provisions === 1 && key.startsWith('results:'))
            throw new Error('Synthetic coverage read failure');
          return key === 'seasons'
            ? { items: [{ year: 2027 }] }
            : key === 'events:2027'
              ? calendar
              : null;
        },
      },
      importRound: async () => {},
      provisionSeason: async () => {
        provisions++;
        if (provisions === 2)
          calendar.items[0].schedule = {
            date: '2027-01-02',
            startsAt: '2027-01-02T12:00:00Z',
            timePrecision: 'second',
          };
      },
      now: () => now,
      scheduleTimer: (callback, delay) => {
        callbacks.push(callback);
        delays.push(delay);
        return { unref() {} };
      },
      cancelTimer() {},
    });
    t.after(() => scheduler.stop());
    await scheduler.poll();
    assert.equal(delays.at(-1), DEFAULT_AUTO_SYNC_RESCAN_MS);
    now = new Date(now.getTime() + DEFAULT_AUTO_SYNC_RESCAN_MS);
    callbacks.at(-1)();
    const refreshed = await scheduler.poll();
    assert.equal(provisions, 2);
    assert.equal(refreshed.status, 'scheduled');
    assert.equal(refreshed.round, 1);
    assert.equal(refreshed.activationAt, Date.parse('2027-01-02T18:00:00Z'));
  });
