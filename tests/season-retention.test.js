import { normalizeWeekend } from '../src/models/normalization.js';
import { syntheticWeekend } from '../fixtures/synthetic-weekend.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { enrichmentFixture } from './enrichment-fixture.js';
import { PublicationRepository } from '../src/repositories/publication.repository.js';
import { buildQuestionDocuments } from '../src/questions/document-builder.js';
import { MemoryRepository } from './helpers.js';
import { QuestionService } from '../src/services/question.service.js';
import { ArchiveRepository } from '../src/repositories/archive.repository.js';
import { QuestionIndexer } from '../src/questions/question-indexer.js';
import { applyStagedSeasonRetention } from '../src/services/season-retention.js';
import {
  nextSeasonWindow,
  auditSeasonWindow,
  retainedSeasonSet,
  includesSeason,
  planSeasonPublication,
} from '../src/services/season-retention.js';

const set = (key, schema, items) => ({
  key,
  schema,
  items,
  coverage: 'complete',
  verification: 'source-only',
  evidenceId: `evidence:${key}`,
  provenance: {},
});

function completedRaceSets() {
  const bundle = syntheticWeekend();
  bundle.race.season = '2027';
  bundle.observations = [
    {
      url: 'https://api.jolpi.ca/ergast/f1/2027/1/results.json?limit=100&offset=0',
      payload: {
        MRData: { total: '2', offset: '0', RaceTable: { Races: [structuredClone(bundle.race)] } },
      },
    },
  ];
  return normalizeWeekend(bundle, { retrievedAt: '2027-03-07T20:00:00Z', sources: [] }).sets.filter(
    (set) => set.schema === 'Classification' || set.schema === 'Session',
  );
}

async function seedSet(pool, publicationId, dataset) {
  const { items, ...metadata } = dataset;
  await pool.query('INSERT INTO datasets VALUES($1,$2,$3,$4,$5,$6,$7)', [
    publicationId,
    dataset.key,
    dataset.schema,
    dataset.coverage,
    dataset.verification,
    dataset.evidenceId,
    JSON.stringify(metadata),
  ]);
  for (const [ordinal, row] of items.entries())
    await pool.query('INSERT INTO normalized_records VALUES($1,$2,$3,$4,$5)', [
      publicationId,
      dataset.key,
      row.id,
      ordinal,
      JSON.stringify(row),
    ]);
}

test('Hooke: staged advancement validates actual payload year and rejects contradictory standing snapshots', async (t) => {
  const { pool } = await enrichmentFixture();
  t.after(() => pool.end());
  await seedSet(
    pool,
    'base',
    set('standings:2027:drivers', 'Standing', [
      {
        id: 'standing:2027:driver:new',
        standingSnapshotId: 'standing:2026:1',
        entity: { id: 'driver:new' },
      },
    ]),
  );
  const client = await pool.connect();
  t.after(() => client.release());
  await assert.rejects(
    planSeasonPublication(client, 'base', [], {}, { staged: true }),
    /disagrees with its dataset ownership/,
  );
});

test('Hooke: metrics validation uses effective profiles after replacement and retained identity filtering', async (t) => {
  const { pool } = await enrichmentFixture();
  t.after(() => pool.end());
  await seedSet(
    pool,
    'base',
    set('profile:driver:kept', 'Profile', [
      { id: 'driver:kept', kind: 'driver', metrics: [{ key: 'career_wins', value: '99' }] },
    ]),
  );
  await seedSet(
    pool,
    'base',
    set('results:session:event:2007:kept:race', 'Classification', [
      {
        id: 'result:kept',
        sessionId: 'session:event:2007:kept:race',
        entry: { drivers: [{ id: 'driver:kept' }], constructor: { id: 'constructor:kept' } },
      },
    ]),
  );
  const repo = new PublicationRepository(pool);
  const id = await repo.publish(
    [set('profile:driver:kept', 'Profile', [{ id: 'driver:kept', kind: 'driver', metrics: [] }])],
    {},
    {},
  );
  assert.deepEqual((await repo.get('profile:driver:kept', id)).items[0].metrics, []);
  assert.equal((await repo.get('profile:driver:kept', 'base')).items[0].metrics[0].value, '99');
});

test('Hooke: driver/team profiles and aliases follow effective retained facts, including replacements', async (t) => {
  const { pool } = await enrichmentFixture();
  t.after(() => pool.end());
  for (const [year, name] of [
    [2006, 'expired'],
    [2007, 'kept'],
  ]) {
    await seedSet(
      pool,
      'base',
      set(`results:session:event:${year}:race:race`, 'Classification', [
        {
          id: `result:${name}`,
          sessionId: `session:event:${year}:race:race`,
          entry: {
            drivers: [{ id: `driver:${name}` }],
            constructor: { id: `constructor:${name}` },
          },
        },
      ]),
    );
    for (const kind of ['driver', 'constructor']) {
      await seedSet(
        pool,
        'base',
        set(`profile:${kind}:${name}`, 'Profile', [{ id: `${kind}:${name}`, kind, metrics: [] }]),
      );
      await pool.query('INSERT INTO entity_aliases VALUES($1,$2,$3)', [
        'base',
        `${kind}-${name}-alias`,
        `${kind}:${name}`,
      ]);
    }
  }
  const repo = new PublicationRepository(pool);
  const first = await repo.publish([], {}, {});
  assert.equal(await repo.get('profile:driver:expired', first), null);
  assert.equal(await repo.get('profile:constructor:expired', first), null);
  assert.equal(await repo.resolve('driver-expired-alias', first), null);
  assert.ok(await repo.get('profile:driver:kept', first));
  assert.ok(await repo.get('profile:constructor:kept', first));
  const second = await repo.publish(
    [set('results:session:event:2007:race:race', 'Classification', [])],
    {},
    {},
  );
  assert.equal(await repo.get('profile:driver:kept', second), null);
  assert.equal(await repo.get('profile:constructor:kept', second), null);
  assert.equal(await repo.resolve('constructor-kept-alias', second), null);
  assert.ok(await repo.get('profile:driver:kept', first));
});

test('Hooke: Ask enforces publication header bounds when the season catalogue is missing', async () => {
  const repo = new MemoryRepository();
  repo.sets.delete('seasons');
  const source = {
    snapshot: { id: repo.id, provenance: { season_retention: { fromYear: 2007, toYear: 2026 } } },
    get: (key) => repo.get(key),
    keys: (prefix) => repo.keys(prefix),
  };
  const response = await new QuestionService(repo).answer(
    { text: 'Who won the 2006 championship?' },
    source,
  );
  assert.equal(response.result.reasonCode, 'SEASON_OUTSIDE_RETENTION');
});

test('Hooke: catalogue-free index preparation obeys pinned publication header bounds', async () => {
  const repo = new MemoryRepository();
  repo.sets.delete('seasons');
  repo.snapshot = async () => ({
    id: repo.id,
    provenance: { season_retention: { fromYear: 2007, toYear: 2026 } },
  });
  repo.sets.set(
    'standings:2006:drivers',
    set('standings:2006:drivers', 'Standing', [{ id: 'expired' }]),
  );
  const prepared = await new QuestionIndexer({ publications: repo, repository: {} }).prepare(
    repo.id,
  );
  assert.ok(
    !prepared.documents.some((document) => document.dataset_key === 'standings:2006:drivers'),
  );
});

test('Hooke: staged mixed profiles are rewritten after a completed Grand Prix advances', async (t) => {
  const { pool } = await enrichmentFixture();
  t.after(() => pool.end());
  await seedSet(
    pool,
    'base',
    set('standings:2027:drivers', 'Standing', [
      {
        id: 'standing:2027:driver:new',
        standingSnapshotId: 'standing:2027:1',
        entity: { id: 'driver:new' },
      },
    ]),
  );
  await seedSet(
    pool,
    'base',
    set('profiles', 'Profile', [
      { id: 'driver:new', kind: 'driver', metrics: [] },
      { id: 'driver:old', kind: 'driver', metrics: [{ key: 'career', value: '99' }] },
    ]),
  );
  for (const dataset of completedRaceSets()) await seedSet(pool, 'base', dataset);
  const client = await pool.connect();
  t.after(() => client.release());
  const plan = await applyStagedSeasonRetention(client, 'base');
  assert.deepEqual(plan.window, { fromYear: 2008, toYear: 2027 });
  assert.deepEqual(
    (await new PublicationRepository(pool).get('profiles', 'base')).items.map((row) => row.id),
    ['driver:new'],
  );
});

test('undated canonical identities are not mistaken for season ownership', () => {
  const window = { fromYear: 2007, toYear: 2026 };
  assert.equal(includesSeason('driver:2006', window), true);
  assert.equal(includesSeason('constructor:2006', window), true);
  assert.equal(includesSeason('circuit:2006', window), true);
  assert.equal(includesSeason('race:2006:1', window), false);
});

test('a factual publication without a catalogue still persists its high-water season across retries', async (t) => {
  const { pool } = await enrichmentFixture();
  t.after(() => pool.end());
  const repo = new PublicationRepository(pool);
  await repo.publish(
    [
      ...completedRaceSets(),
      set('standings:2027:drivers', 'Standing', [{ id: 'new', year: 2027 }]),
    ],
    {},
    {},
  );
  const repeated = await repo.publish([], {}, {});
  assert.ok(await repo.get('standings:2027:drivers', repeated));
  const header = (await pool.query('SELECT provenance FROM publications WHERE id=$1', [repeated]))
    .rows[0];
  assert.deepEqual(header.provenance.season_retention, { fromYear: 2008, toYear: 2027 });
  const source = {
    snapshot: await repo.snapshot(),
    get: (key) => repo.get(key, repeated),
    keys: (prefix) => repo.keys(prefix, repeated),
  };
  assert.equal(
    (await new QuestionService(repo).answer({ text: 'Who won the 2007 championship?' }, source))
      .result.reasonCode,
    'SEASON_OUTSIDE_RETENTION',
  );
});

test('unscoped profile aggregates stop publication before the public pointer or legacy rows change', async (t) => {
  const { pool } = await enrichmentFixture();
  t.after(() => pool.end());
  const repo = new PublicationRepository(pool);
  await seedSet(
    pool,
    'base',
    set('standings:2007:drivers', 'Standing', [
      { id: 'standing:2007:driver:legacy', entity: { id: 'driver:legacy' } },
    ]),
  );
  await pool.query('INSERT INTO datasets VALUES($1,$2,$3,$4,$5,$6,$7)', [
    'base',
    'profile:driver:legacy',
    'Profile',
    'complete',
    'source-only',
    'legacy-evidence',
    '{}',
  ]);
  await pool.query('INSERT INTO normalized_records VALUES($1,$2,$3,$4,$5)', [
    'base',
    'profile:driver:legacy',
    'driver:legacy',
    0,
    JSON.stringify({ id: 'driver:legacy', metrics: [{ key: 'career_wins', value: '100' }] }),
  ]);
  await assert.rejects(repo.publish([], {}, {}), /unscoped profile metrics/);
  assert.equal((await repo.snapshot()).id, 'base');
  assert.equal((await repo.get('profile:driver:legacy', 'base')).items[0].metrics[0].value, '100');
});

test('publication drops 2000–2006 inclusively without changing rollback and advances only on new facts', async (t) => {
  const { pool } = await enrichmentFixture();
  t.after(() => pool.end());
  const repo = new PublicationRepository(pool);
  const rows = Array.from({ length: 27 }, (_, i) => ({ id: `season:${2000 + i}`, year: 2000 + i }));
  // Seed the legacy publication directly in the isolated synthetic database.
  for (const s of [
    set('seasons', 'Season', rows),
    ...rows.map(({ year }) =>
      set(`standings:${year}:drivers`, 'Standing', [{ id: `standing:${year}`, year }]),
    ),
  ]) {
    await pool.query('INSERT INTO datasets VALUES($1,$2,$3,$4,$5,$6,$7)', [
      'base',
      s.key,
      s.schema,
      s.coverage,
      s.verification,
      s.evidenceId,
      JSON.stringify(s),
    ]);
    for (const row of s.items)
      await pool.query('INSERT INTO normalized_records VALUES($1,$2,$3,$4,$5)', [
        'base',
        s.key,
        row.id,
        0,
        JSON.stringify(row),
      ]);
  }
  await pool.query("INSERT INTO entity_aliases VALUES('base','race:2006:1','event:2006:old')");
  await pool.query("INSERT INTO entity_aliases VALUES('base','race:2007:1','event:2007:kept')");
  const first = await repo.publish([], {}, {});
  assert.equal(await repo.get('standings:2006:drivers', first), null);
  assert.ok(await repo.get('standings:2007:drivers', first));
  assert.ok(await repo.get('standings:2006:drivers', 'base'), 'rollback stays immutable');
  assert.deepEqual(
    (await repo.get('seasons', first)).items.map((r) => r.year),
    rows.slice(7).map((r) => r.year),
  );
  assert.equal(await repo.resolve('race:2006:1', first), null);
  assert.equal(await repo.resolve('race:2007:1', first), 'event:2007:kept');
  const calendarOnly = await repo.publish(
    [
      set('seasons', 'Season', [...rows, { id: 'season:2027', year: 2027 }]),
      set('events:2027', 'EventSummary', [
        { id: 'event:2027:new', year: 2027, status: 'scheduled' },
      ]),
    ],
    {},
    {},
  );
  assert.ok(await repo.get('standings:2007:drivers', calendarOnly));
  assert.ok(await repo.get('events:2027', calendarOnly));
  const advanced = await repo.publish(
    [
      ...completedRaceSets(),
      set('standings:2027:drivers', 'Standing', [{ id: 'standing:2027', year: 2027 }]),
      set('seasons', 'Season', [...rows, { id: 'season:2027', year: 2027 }]),
    ],
    {},
    {},
  );
  assert.equal(await repo.get('standings:2007:drivers', advanced), null);
  assert.ok(await repo.get('standings:2008:drivers', advanced));
  assert.ok(await repo.get('standings:2027:drivers', advanced));
  assert.ok(await repo.get('standings:2007:drivers', calendarOnly));
  assert.deepEqual((await repo.get('seasons', advanced)).retentionWindow, {
    fromYear: 2008,
    toYear: 2027,
  });
});

test('Ask index excludes expired keyed facts and preserves undated shared identities', () => {
  const documents = buildQuestionDocuments({
    publicationId: 'p',
    sets: [
      { ...set('seasons', 'Season', []), retentionWindow: { fromYear: 2007, toYear: 2026 } },
      set('results:session:event:2006:old:race', 'Classification', [{ id: 'expired' }]),
      set('results:session:event:2007:kept:race', 'Classification', [{ id: 'kept' }]),
      set('profile:driver:shared', 'Profile', [{ id: 'driver:shared', kind: 'driver' }]),
    ],
  });
  assert.ok(!documents.some((d) => d.dataset_key.includes(':2006:')));
  assert.ok(documents.some((d) => d.dataset_key.includes(':2007:')));
  assert.ok(documents.some((d) => d.entity_id === 'driver:shared'));
});

test('Ask rejects expired explicit and model-proposed periods and labels unrestricted totals as retained archive', async () => {
  const repo = new MemoryRepository();
  repo.sets.get('seasons').retentionWindow = { fromYear: 2007, toYear: 2026 };
  const service = new QuestionService(repo);
  const source = {
    snapshot: { id: repo.id },
    get: (key) => repo.get(key),
    keys: (prefix) => repo.keys(prefix),
  };
  const rejected = await service.answer({ text: 'Who won the 2006 championship?' }, source);
  assert.equal(rejected.result.reasonCode, 'SEASON_OUTSIDE_RETENTION');
  const modelService = new QuestionService(repo, {
    interpreter: {
      interpret: async () => ({
        intent: 'driver_race_wins_season',
        driverName: 'Example One',
        fromYear: 2006,
        toYear: 2007,
      }),
    },
  });
  assert.equal(
    (await modelService.answer({ text: 'Compute a driver win total.' }, source)).result.reasonCode,
    'SEASON_OUTSIDE_RETENTION',
  );
  const total = await service.answer({ text: 'How many races has Example One won?' }, source);
  assert.equal(total.result.status, 'answered');
  assert.match(total.result.values.answer, /2007.*2026/);
  assert.doesNotMatch(total.result.values.answer, /in their career/);
});

test('empty or calendar-only future data and dates never move the window; expired imports cannot resurrect', () => {
  const window = { fromYear: 2007, toYear: 2026 };
  assert.deepEqual(
    nextSeasonWindow(window, [set('standings:2027:drivers', 'Standing', [])]),
    window,
  );
  assert.deepEqual(
    nextSeasonWindow(window, [
      set('events:2027', 'EventSummary', [{ year: 2027, status: 'completed' }]),
    ]),
    window,
  );
  assert.deepEqual(
    nextSeasonWindow(window, [
      set('results:session:event:2006:old:race', 'Classification', [{ id: 'old' }]),
    ]),
    window,
  );
  assert.equal(retainedSeasonSet(set('events:2006', 'EventSummary', []), window), null);
  assert.deepEqual(nextSeasonWindow({ fromYear: 2008, toYear: 2027 }, []), {
    fromYear: 2008,
    toYear: 2027,
  });
  assert.throws(
    () => nextSeasonWindow({ fromYear: 2000, toYear: 2026 }, []),
    /Invalid publication season/,
  );
  assert.throws(
    () => nextSeasonWindow(window, [set('standings:2027:drivers', 'Standing', [{ year: 2026 }])]),
    /disagrees with its dataset ownership/,
  );
  assert.throws(
    () =>
      retainedSeasonSet(
        set('profile:driver:shared', 'Profile', [{ metrics: [{ key: 'wins', value: '100' }] }]),
        window,
      ),
    /unscoped profile metrics/,
  );
  const audit = auditSeasonWindow(
    ['events:2006', 'events:2007'],
    [{ year: 2006 }, { year: 2007 }],
    window,
  );
  assert.deepEqual(audit.expiredDatasetKeys, ['events:2006']);
  assert.deepEqual(audit.expiredCatalogueYears, [2006]);
  assert.equal(audit.physicalShrinkAssumed, false);
});

test('staged archive activation enforces the same cutoff before changing the public pointer', async (t) => {
  const { pool } = await enrichmentFixture();
  t.after(() => pool.end());
  const repo = new ArchiveRepository(pool);
  await repo.open('synthetic-season-window', 'backbone');
  for (const s of [
    set('seasons', 'Season', [
      { id: 'season:2006', year: 2006 },
      { id: 'season:2026', year: 2026 },
    ]),
    set('standings:2006:drivers', 'Standing', [{ id: 'old' }]),
  ]) {
    await pool.query('INSERT INTO datasets VALUES($1,$2,$3,$4,$5,$6,$7)', [
      repo.batch.publication_id,
      s.key,
      s.schema,
      s.coverage,
      s.verification,
      s.evidenceId,
      JSON.stringify(s),
    ]);
    for (const [ordinal, row] of s.items.entries())
      await pool.query('INSERT INTO normalized_records VALUES($1,$2,$3,$4,$5)', [
        repo.batch.publication_id,
        s.key,
        row.id,
        ordinal,
        JSON.stringify(row),
      ]);
  }
  await pool.query('INSERT INTO entity_aliases VALUES($1,$2,$3)', [
    repo.batch.publication_id,
    'race:2006:1',
    'event:2006:old',
  ]);
  const published = await repo.activate();
  assert.equal(
    await new PublicationRepository(pool).get('standings:2006:drivers', published),
    null,
  );
  assert.equal(await new PublicationRepository(pool).resolve('race:2006:1', published), null);
});
