import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicationRepository } from '../src/repositories/publication.repository.js';
import { ArchiveRepository } from '../src/repositories/archive.repository.js';
import { EnrichmentRepository } from '../src/repositories/enrichment.repository.js';
import { SyncService } from '../src/services/sync.service.js';
import { cacheSnapshot } from '../src/repositories/snapshot-cache.js';
import { hash } from '../src/models/dataset.js';

const observation = (id, payload = { fixture: id }) => ({
  id,
  provider: 'fixture',
  version: null,
  retrievedAt: '2026-12-12T12:00:00Z',
  checksum: hash(payload),
  url: 'https://example.invalid/source',
  payload,
});

function publicationFixture() {
  const statements = [];
  const client = {
    async query(sql, args) {
      statements.push({ sql, args });
      return { rows: [] };
    },
    release() {},
  };
  const pool = { connect: async () => client };
  const repo = new PublicationRepository(pool);
  repo.snapshot = async () => null;
  return { repo, pool, statements };
}

for (const failure of ['prepare', 'source-status', 'connect']) {
  test(`failed ${failure} job cannot contaminate the next publication`, async () => {
    const { repo, pool, statements } = publicationFixture();
    const primary = new Error('Synthetic job failure');
    if (failure === 'source-status') {
      repo.snapshot = async () => ({ id: 'base' });
      repo.get = async () => {
        throw primary;
      };
    }
    if (failure === 'connect') {
      const connect = pool.connect;
      let first = true;
      pool.connect = async () => {
        if (first) {
          first = false;
          throw primary;
        }
        return connect();
      };
    }
    const raw = [
      {
        url: 'https://example.invalid/first',
        payload: { fixture: 1 },
        retrievedAt: '2026-12-12T12:00:00Z',
      },
    ];
    if (failure === 'prepare') raw.push({ ...raw[0], payload: 1n });
    await assert.rejects(
      new SyncService(repo).publishSets({ sets: [], aliases: {} }, raw, 'fixture'),
      failure === 'prepare' ? TypeError : (error) => error === primary,
    );
    await repo.publish([], {}, { provider: 'unrelated' });
    assert.equal(
      statements.filter(({ sql }) => sql.startsWith('INSERT INTO source_observations')).length,
      0,
    );
  });
}

test('accepted observations are deduplicated and inserted within the publication transaction', async () => {
  const { repo, statements } = publicationFixture();
  const raw = observation('one');
  await repo.publish([], {}, { provider: 'fixture' }, [raw, raw]);
  const inserts = statements.filter(({ sql }) => sql.startsWith('INSERT INTO source_observations'));
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].args[0], 'one');
  assert.equal(inserts[0].args[6], JSON.stringify(raw.payload));
  const begin = statements.findIndex(({ sql }) => sql === 'BEGIN');
  const insert = statements.indexOf(inserts[0]);
  const commit = statements.findIndex(({ sql }) => sql === 'COMMIT');
  assert.ok(begin < insert && insert < commit);
  const publication = statements.find(({ sql }) => sql.startsWith('INSERT INTO publications'));
  assert.ok(!publication.args[2].includes('fixture:one'));
  assert.ok(!publication.args[2].includes('observations'));
});

test('SyncService and cacheSnapshot pass job-local normalized fourth arguments, without staging hooks', async () => {
  let forwarded;
  const base = {
    snapshot: async () => ({ id: 'base' }),
    get: async () => null,
    getMany: async (keys) => new Map(keys.map((key) => [key, null])),
    observation: async () => assert.fail('no shared staging hook'),
    async publish(...args) {
      forwarded = args;
      return 'published';
    },
  };
  const cached = await cacheSnapshot(base, 'base', ['source:fixture']);
  const raw = {
    url: 'https://example.invalid/raw',
    payload: { fixture: true },
    retrievedAt: '2026-12-12T12:00:00Z',
  };
  assert.equal(
    await new SyncService(base).publishSets(
      { sets: [], aliases: {} },
      [raw],
      'fixture',
      'v1',
      cached,
    ),
    'published',
  );
  assert.deepEqual(forwarded[3], [
    {
      ...raw,
      id: hash(['fixture', raw.url, raw.payload]),
      provider: 'fixture',
      version: 'v1',
      checksum: hash(raw.payload),
    },
  ]);
  assert.ok(!('observations' in forwarded[2]));
});

for (const kind of ['single', 'unique', 'aggregate', 'invalid']) {
  test(`observation ${kind} rejection happens before connection or SQL`, async () => {
    let connections = 0;
    const repo = new PublicationRepository({
      connect: async () => {
        connections++;
        throw new Error('must validate first');
      },
    });
    const values =
      kind === 'single'
        ? [observation('large', 'x'.repeat(8_000_000))]
        : kind === 'unique'
          ? Array.from({ length: 513 }, (_, index) => observation(String(index)))
          : kind === 'aggregate'
            ? Array.from({ length: 9 }, (_, index) =>
                observation(String(index), 'x'.repeat(7_200_000)),
              )
            : [{ payload: {} }];
    await assert.rejects(repo.publish([], {}, {}, values));
    assert.equal(connections, 0);
  });
}

test('512 unique observations plus duplicate ids are admitted without counting duplicates twice', async () => {
  const marker = new Error('Validated input reached connection');
  let connections = 0;
  const repo = new PublicationRepository({
    connect: async () => {
      connections++;
      throw marker;
    },
  });
  const values = Array.from({ length: 512 }, (_, index) => observation(String(index)));
  await assert.rejects(
    repo.publish([], {}, {}, [...values, values[0]]),
    (error) => error === marker,
  );
  assert.equal(connections, 1);
});

for (const kind of ['archive', 'enrichment']) {
  test(`${kind} retains bulk hook limits rather than imposing the live512 cap`, async () => {
    const marker = new Error('Bulk hooks completed before connection');
    let serialized = 0;
    let connected = 0;
    const pool = {
      connect: async () => {
        connected++;
        throw marker;
      },
    };
    const repo =
      kind === 'archive'
        ? new ArchiveRepository(pool)
        : new EnrichmentRepository(pool, { write: async (value) => value.payload });
    if (kind === 'archive') {
      repo.batch = { publication_id: 'held', status: 'staging' };
      repo.pendingObservations = new Map();
      repo.observed = new Set();
    } else repo.workspace = { publication_id: 'held', public_at_creation: 'base' };
    const values = Array.from({ length: 513 }, (_, index) => observation(String(index)));
    values[0].payload = {
      toJSON() {
        serialized++;
        return { fixture: true };
      },
    };
    await assert.rejects(
      repo.publish([], {}, { provider: 'openf1' }, values),
      (error) => error === marker,
    );
    assert.equal(connected, 1);
    assert.equal((kind === 'archive' ? repo.pendingObservations : repo.observations).size, 513);
    assert.equal(serialized, 0, 'bulk evidence is not sized through the live envelope budget');
  });

  test(`${kind} fourth argument uses its existing observation hook before connection`, async () => {
    const marker = new Error('Synthetic connect failure');
    const events = [];
    const pool = {
      connect: async () => {
        events.push('connect');
        throw marker;
      },
    };
    const repo =
      kind === 'archive'
        ? new ArchiveRepository(pool)
        : new EnrichmentRepository(pool, {
            write: async (value) => {
              events.push(value.id);
              return value.payload;
            },
          });
    if (kind === 'archive') {
      repo.batch = { publication_id: 'held', status: 'staging' };
      repo.pendingObservations = new Map();
      repo.observed = new Set();
      const hook = repo.observation.bind(repo);
      repo.observation = async (value) => {
        events.push(value.id);
        return hook(value);
      };
    } else repo.workspace = { publication_id: 'held', public_at_creation: 'base' };
    const raw = observation('held-one');
    await assert.rejects(
      repo.publish([], {}, { provider: 'openf1' }, [raw, raw]),
      (error) => error === marker,
    );
    assert.deepEqual(events, ['held-one', 'connect']);
    assert.equal((kind === 'archive' ? repo.pendingObservations : repo.observations).size, 1);
  });
}
