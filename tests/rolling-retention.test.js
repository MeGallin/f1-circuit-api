import { capacityMeasurement, capacityResponder } from './future-capacity-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { rollingRoots, maintainRollingPublications } from '../src/services/rolling-retention.js';
import { assertIndexBudget } from '../src/services/publication-storage-budget.js';
import { PublicationRepository } from '../src/repositories/publication.repository.js';
import { QuestionRepository } from '../src/repositories/question.repository.js';

const foreignKeys = [
  ...[
    'current_publication',
    'sync_runs',
    'archive_activation_holds',
    'publication_dataset_refs',
  ].map((table) => [table, 'FOREIGN KEY (publication_id) REFERENCES publications(id)']),
  ...['datasets', 'entity_aliases', 'question_documents', 'question_index_manifests'].map(
    (table) => [
      table,
      'FOREIGN KEY (publication_id) REFERENCES publications(id) ON DELETE CASCADE',
    ],
  ),
  ['archive_batches', 'FOREIGN KEY (base_publication) REFERENCES publications(id)'],
  ['archive_batches', 'FOREIGN KEY (publication_id) REFERENCES publications(id)'],
  ...['base_publication', 'publication_id', 'public_at_creation'].map((column) => [
    'enrichment_workspace',
    `FOREIGN KEY (${column}) REFERENCES publications(id)`,
  ]),
  ['archive_steps', 'FOREIGN KEY (batch_id) REFERENCES archive_batches(id)'],
  [
    'normalized_records',
    'FOREIGN KEY (publication_id, dataset_key) REFERENCES datasets(publication_id, key) ON DELETE CASCADE',
  ],
  [
    'publication_dataset_refs',
    'FOREIGN KEY (dataset_publication_id, key) REFERENCES datasets(publication_id, key)',
  ],
].map(([source_table, definition]) => ({ schema_name: 'public', source_table, definition }));

test('fresh runners complete admissible retention despite hosted SET/FETCH latency', async (t) => {
  let clock = 0;
  t.mock.method(Date, 'now', () => clock);
  for (const unsafe of [false, false, true]) {
    let measured = 0,
      timeout = 0;
    const calls = [];
    const respond = capacityResponder(() =>
      capacityMeasurement({ bytes: unsafe ? '499000000' : '314166419' }),
    );
    const client = {
      query: async (sql, args) => {
        calls.push(sql);
        clock += 140; // Include SET as well as FETCH and session/lock round trips.
        if (sql.includes('set_config')) timeout = Number.parseInt(args[0]);
        if (sql.includes('AS capacity_pools')) {
          measured++;
          // Native measurement was 13s; allow realistic tail latency beyond 15s.
          assert.ok(timeout >= 16000, 'capacity read needs adequate statement time');
          clock += 16000;
        }
        if (sql.startsWith('FETCH FORWARD 100 FROM capacity_metadata')) clock += 2200;
        const capacity = respond(sql);
        if (capacity) return capacity;
        if (sql.includes('SELECT pg_backend_pid()')) return { rows: [{ pid: 123 }] };
        if (sql.includes('FROM pg_locks')) return { rows: [{ locks: 2 }] };
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
        if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
        if (sql.includes('FROM pg_constraint')) return { rows: foreignKeys };
        if (sql.includes('AS parent FROM publications'))
          return { rows: [{ id: 'active', parent: 'rollback' }] };
        if (sql.startsWith('SELECT m.publication_id'))
          return { rows: [{ publication_id: 'active' }] };
        return { rows: [] };
      },
    };
    // Deliberately fresh policy each time: Actions cannot retain in-memory progress.
    const result = await maintainRollingPublications(client, { enabled: true });
    assert.equal(result.status, unsafe ? 'pending' : 'complete');
    if (unsafe) assert.equal(result.reason, 'CYCLE_CAPACITY_REQUIRES_REVIEW');
    else {
      assert.equal(measured, 1, 'do not repeat an unchanged locked projection');
      assert.ok(!calls.some((sql) => /^(VACUUM|REINDEX|INSERT|UPDATE|DELETE)/.test(sql)));
    }
    assert.ok(calls.includes('RESET statement_timeout'));
    assert.equal(calls.filter((sql) => sql.includes('pg_advisory_unlock')).length, 2);
  }
});

test('capacity phase has a finite aggregate deadline and cleans up without admitting writes', async (t) => {
  let clock = 0;
  t.mock.method(Date, 'now', () => clock);
  const calls = [];
  const respond = capacityResponder();
  const client = {
    query: async (sql) => {
      calls.push(sql);
      if (sql.includes('AS capacity_pools')) clock += 61000;
      const capacity = respond(sql);
      if (capacity) return capacity;
      if (sql.includes('SELECT pg_backend_pid()')) return { rows: [{ pid: 123 }] };
      if (sql.includes('FROM pg_locks')) return { rows: [{ locks: 2 }] };
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
      if (sql.includes('FROM pg_constraint')) return { rows: foreignKeys };
      if (sql.includes('AS parent FROM publications'))
        return { rows: [{ id: 'active', parent: 'rollback' }] };
      return { rows: [] };
    },
  };
  const result = await maintainRollingPublications(client, { enabled: true });
  assert.equal(result.status, 'pending');
  assert.equal(result.reason, 'DEADLINE');
  assert.ok(calls.includes('ROLLBACK'));
  assert.ok(calls.includes('RESET statement_timeout'));
  assert.ok(!calls.some((sql) => /^(INSERT|UPDATE|DELETE)/.test(sql)));
});

test('post-maintenance measurement shares the capacity budget instead of restarting it', async (t) => {
  let clock = 0,
    measurements = 0;
  t.mock.method(Date, 'now', () => clock);
  const respond = capacityResponder(() => capacityMeasurement({ bytes: '335000000' }));
  const calls = [];
  const client = {
    query: async (sql) => {
      calls.push(sql);
      if (sql.includes('AS capacity_pools')) {
        measurements++;
        clock += 25000;
      }
      if (sql.startsWith('FETCH FORWARD 100 FROM capacity_metadata')) clock += 3500;
      const capacity = respond(sql);
      if (capacity) return capacity;
      if (sql.includes('SELECT pg_backend_pid()')) return { rows: [{ pid: 123 }] };
      if (sql.includes('FROM pg_locks')) return { rows: [{ locks: 2 }] };
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
      if (sql.includes('FROM pg_constraint')) return { rows: foreignKeys };
      if (sql.includes('AS parent FROM publications'))
        return { rows: [{ id: 'active', parent: 'rollback' }] };
      return { rows: [] };
    },
  };
  const result = await maintainRollingPublications(client, { enabled: true });
  assert.equal(measurements, 2);
  assert.ok(calls.some((sql) => sql.startsWith('VACUUM')));
  assert.equal(result.status, 'pending');
  assert.equal(result.reason, 'DEADLINE');
});

test('final rolling admission uses eligible vector reuse and refuses an ineligible donor', async () => {
  for (const eligible of [true, false]) {
    const respond = capacityResponder(() => capacityMeasurement({ bytes: '335000000' }));
    const client = {
      query: async (sql) => {
        if (sql.includes('m.embedding_model=$2'))
          return { rows: eligible ? [{ publication_id: 'cache' }] : [] };
        if (sql.includes('AS reusable_vector_bytes'))
          return { rows: [{ reusable_vector_bytes: '12000000' }] };
        const capacity = respond(sql);
        if (capacity) return capacity;
        if (sql.includes('SELECT pg_backend_pid()')) return { rows: [{ pid: 123 }] };
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
        if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
        if (sql.includes('FROM pg_locks')) return { rows: [{ locks: 2 }] };
        if (sql.includes('FROM pg_constraint')) return { rows: foreignKeys };
        if (sql.includes('AS parent FROM publications'))
          return { rows: [{ id: 'active', parent: 'rollback' }] };
        if (sql.startsWith('SELECT m.publication_id'))
          return { rows: [{ publication_id: 'cache' }] };
        return { rows: [] };
      },
    };
    const result = await maintainRollingPublications(client, { enabled: true });
    assert.equal(result.status, eligible ? 'complete' : 'pending');
    if (eligible) assert.equal(result.cycle.peakBytes, 497000000);
    else assert.equal(result.reason, 'CYCLE_CAPACITY_REQUIRES_REVIEW');
  }
});

test('retirement between metadata and rows returns expiry, never empty complete data', async () => {
  let retired = false;
  const repository = new PublicationRepository({
    retentionPolicy: { enabled: true },
    query: async (sql) => {
      if (sql.includes("provenance ? 'retention_retirement'"))
        return { rows: retired ? [{ id: 'old' }] : [] };
      if (sql.includes('SELECT * FROM datasets'))
        return { rows: [{ key: 'events:2000', metadata: {}, coverage: 'complete' }] };
      if (sql.includes('SELECT payload FROM normalized_records')) {
        retired = true;
        return { rows: [] };
      }
      assert.fail('unexpected query');
    },
  });
  await assert.rejects(repository.get('events:2000', 'old'), {
    code: 'SNAPSHOT_EXPIRED',
    status: 409,
  });
});

test('automatic cleanup marks before deletion, preserves headers/roots/cache and uses plain vacuum', async () => {
  const calls = [],
    removed = new Set();
  const respond = capacityResponder(() => capacityMeasurement({ bytes: '300000000' }));
  const client = {
    query: async (sql, args) => {
      calls.push({ sql, args });
      const capacity = respond(sql);
      if (capacity) return capacity;
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
      if (sql.includes('SELECT pg_backend_pid()')) return { rows: [{ pid: 123 }] };
      if (sql.includes('FROM pg_locks')) return { rows: [{ locks: 2 }] };
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('FROM pg_constraint')) return { rows: foreignKeys };
      if (sql.includes('AS parent FROM publications'))
        return { rows: [{ id: 'active', parent: 'rollback' }] };
      if (sql.includes('SELECT publication_id,dataset_publication_id')) return { rows: [] };
      if (
        sql.startsWith('SELECT p.id FROM publications p WHERE') &&
        sql.includes('enrichment_workspace')
      ) {
        assert.match(sql, /enrichment_workspace/);
        assert.match(sql, /archive_batches/);
        assert.match(sql, /publication_dataset_refs/);
        assert.deepEqual(args[0], ['active', 'rollback']);
        return { rows: [{ id: 'old' }] };
      }
      if (sql.startsWith('SELECT m.publication_id')) return { rows: [{ publication_id: 'cache' }] };
      if (sql.startsWith('SELECT p.id FROM publications p WHERE (p.provenance')) {
        assert.ok(args[0].includes('cache'));
        return { rows: [{ id: 'obsolete-index' }] };
      }
      if (sql.includes('pg_database_size'))
        return {
          rows: [
            {
              bytes: '300000000',
              clone_row_bytes: '20000000',
              fact_allocated_bytes: '160000000',
              index_allocated_bytes: '50000000',
              index_row_bytes: '20000000',
              replaced_index_row_bytes: '0',
              largest_index_bytes: '16000000',
            },
          ],
        };
      if (sql.startsWith('DELETE')) {
        const table = sql.split(' ')[2];
        assert.ok(
          !['publications', 'sync_runs', 'archive_steps', 'archive_batches'].includes(table),
        );
        assert.ok(!args[0].some((id) => ['active', 'rollback', 'cache'].includes(id)));
        const count = removed.has(table) ? 0 : 1;
        removed.add(table);
        return { rows: [], rowCount: count };
      }
      return { rows: [] };
    },
  };
  const result = await maintainRollingPublications(client, { enabled: true });
  assert.equal(result.status, 'complete');
  assert.equal(result.rowsDeleted, 5);
  assert.ok(
    calls.findIndex((c) => c.sql.startsWith('INSERT INTO archive_activation_holds')) <
      calls.findIndex((c) => c.sql.startsWith('DELETE')),
  );
  assert.ok(calls.some((c) => c.sql === 'VACUUM (ANALYZE) normalized_records'));
  assert.ok(!calls.some((c) => /VACUUM FULL|TRUNCATE|DROP INDEX/.test(c.sql)));
});

test('real index writer rejects over-allocation before manifest or document writes', async () => {
  const calls = [];
  const client = {
    query: async (sql) => {
      calls.push(sql);
      if (sql.startsWith('SELECT id FROM publications')) return { rows: [{ id: 'current' }] };
      if (sql.includes('pg_database_size')) return { rows: [{ bytes: '490000000' }] };
      return { rows: [] };
    },
    release() {},
  };
  const repository = new QuestionRepository({
    retentionPolicy: { enabled: true },
    connect: async () => client,
  });
  const document = {
    publicationId: 'current',
    document_id: 'doc',
    content: 'synthetic',
    metadata: { publicationId: 'current' },
    embedding: Array.from({ length: 1536 }, (_, i) => (i ? 0 : 1)),
    embedding_model: 'text-embedding-3-small',
  };
  await assert.rejects(
    repository.replacePublicationIndex({
      publicationId: 'current',
      documents: [document],
      embeddingModel: document.embedding_model,
      sourceHash: 'synthetic',
    }),
    { code: 'SERVICE_UNAVAILABLE' },
  );
  assert.ok(!calls.some((sql) => /^(INSERT|DELETE|UPDATE)/.test(sql)));
  assert.ok(calls.includes('ROLLBACK'));
});

test('cleanup failure after commit never reports the publication as uncommitted', async () => {
  const calls = [];
  const client = {
    query: async (sql) => {
      calls.push(sql);
      if (sql.includes('FROM current_publication')) return { rows: [] };
      return { rows: [] };
    },
    release() {},
  };
  const repository = new PublicationRepository({ connect: async () => client });
  let invocation = 0;
  repository.maintainRetention = async () =>
    ++invocation === 1 ? { status: 'complete' } : { status: 'failed' };
  assert.equal(typeof (await repository.publish([], {}, {})), 'string');
  assert.ok(calls.includes('COMMIT'));
  assert.ok(!calls.includes('ROLLBACK'));
});

test('rolling roots preserve parent rollback and every transitive shared dependency', () => {
  assert.deepEqual(
    rollingRoots('active', 'rollback', [
      { publication_id: 'rollback', dataset_publication_id: 'shared' },
      { publication_id: 'shared', dataset_publication_id: 'base' },
    ]),
    ['active', 'base', 'rollback', 'shared'],
  );
  assert.throws(() => rollingRoots('active', null, []), /rollback/);
});

test('disabled synthetic pools do no maintenance; lock contention is deferred without mutation', async () => {
  assert.equal(
    (await maintainRollingPublications({ query: () => assert.fail('disabled') }, {})).status,
    'disabled',
  );
  const calls = [];
  const result = await maintainRollingPublications(
    {
      query: async (sql) => {
        calls.push(sql);
        return {
          rows: sql.includes('SELECT pg_backend_pid()') ? [{ pid: 123 }] : [{ locked: false }],
        };
      },
    },
    { enabled: true },
  );
  assert.equal(result.status, 'busy');
  assert.ok(!calls.some((sql) => /^(INSERT|UPDATE|DELETE)/.test(sql)));
});

test('index admission bounds pending allocation and refuses over-capacity writes', async () => {
  await assert.rejects(
    assertIndexBudget(
      { query: async () => ({ rows: [capacityMeasurement({ bytes: '490000000' })] }) },
      { enabled: true },
      [{ content: 'x', metadata: {}, embedding: new Array(1536).fill(1) }],
    ),
    { code: 'SERVICE_UNAVAILABLE' },
  );
  assert.ok(
    (
      await assertIndexBudget(
        { query: async () => ({ rows: [capacityMeasurement({ bytes: '270000000' })] }) },
        { enabled: true },
        [{ content: 'x', metadata: {}, embedding: new Array(1536).fill(1) }],
      )
    ).peakBytes < 500000000,
  );
});

test('interrupted cache eviction resumes manifest cleanup after the last document commit', async (t) => {
  const now = Date.now;
  t.after(() => {
    Date.now = now;
  });
  let clock = 0;
  Date.now = () => clock;
  let documents = 1,
    manifest = 1,
    stopAfterCommit = false,
    interrupted = false;
  const policy = { enabled: true };
  const respond = capacityResponder();
  const client = {
    query: async (sql) => {
      const capacity = respond(sql);
      if (capacity) return capacity;
      if (sql.includes('SELECT pg_backend_pid()')) return { rows: [{ pid: 123 }] };
      if (sql.includes('FROM pg_locks')) return { rows: [{ locks: 2 }] };
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
      if (sql.includes('FROM pg_constraint')) return { rows: foreignKeys };
      if (sql.includes('AS parent FROM publications'))
        return { rows: [{ id: 'active', parent: 'rollback' }] };
      if (sql.startsWith('SELECT m.publication_id'))
        return { rows: [{ publication_id: 'active' }] };
      if (sql.startsWith('SELECT p.id FROM publications p WHERE (p.provenance'))
        return {
          rows:
            documents ||
            (manifest && sql.includes('OR EXISTS(SELECT 1 FROM question_index_manifests'))
              ? [{ id: 'old-cache' }]
              : [],
        };
      if (sql.startsWith('DELETE FROM question_documents')) {
        const rowCount = documents;
        documents = 0;
        if (!interrupted) stopAfterCommit = true;
        return { rows: [], rowCount };
      }
      if (sql === 'COMMIT' && stopAfterCommit) {
        stopAfterCommit = false;
        interrupted = true;
        clock = 20000;
      }
      if (sql.startsWith('DELETE FROM question_index_manifests')) {
        const rowCount = manifest;
        manifest = 0;
        return { rows: [], rowCount };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  assert.equal((await maintainRollingPublications(client, policy)).status, 'pending');
  assert.equal(documents, 0);
  assert.equal(manifest, 1);
  clock = 0;
  const retry = await maintainRollingPublications(client, policy);
  assert.equal(retry.status, 'complete');
  assert.equal(manifest, 0);
  assert.equal(retry.cycle.admissible, true);
});

test('first enrolled root can advance without treating legacy roots as enrolled', async () => {
  for (const retentionClass of ['rolling', null]) {
    const client = {
      query: async (sql) => {
        if (sql.includes('SELECT pg_backend_pid()')) return { rows: [{ pid: 123 }] };
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
        if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
        if (sql.includes('FROM pg_constraint')) return { rows: foreignKeys };
        if (sql.includes('AS parent'))
          return { rows: [{ id: 'first', parent: null, retention_class: retentionClass }] };
        assert.ok(!/^(DELETE|UPDATE|INSERT)/.test(sql));
        return { rows: [] };
      },
    };
    const result = await maintainRollingPublications(client, { enabled: true });
    assert.equal(
      result.status,
      retentionClass === 'rolling' ? 'complete' : 'legacy-enrollment-required',
    );
  }
});

test('idle or fully acknowledged maintenance evaluates the locked full cycle once within its deadline', async (t) => {
  let clock = 0,
    measurements = 0;
  t.mock.method(Date, 'now', () => clock);
  const respond = capacityResponder();
  const calls = [];
  const client = {
    query: async (sql) => {
      calls.push(sql);
      if (sql.includes('AS capacity_pools')) {
        measurements++;
        clock += 14000;
      }
      const capacity = respond(sql);
      if (capacity) return capacity;
      if (sql.includes('SELECT pg_backend_pid()')) return { rows: [{ pid: 123 }] };
      if (sql.includes('FROM pg_locks')) return { rows: [{ locks: 2 }] };
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
      if (sql.includes('FROM pg_constraint')) return { rows: foreignKeys };
      if (sql.includes('AS parent FROM publications'))
        return { rows: [{ id: 'active', parent: 'rollback' }] };
      if (sql.startsWith('SELECT m.publication_id'))
        return { rows: [{ publication_id: 'active' }] };
      return { rows: [] };
    },
  };
  for (const resumed of [false, true]) {
    clock = 0;
    measurements = 0;
    const policy = {
      enabled: true,
      ...(resumed ? { maintenanceProgress: { vacuum: 4, indexes: [] } } : {}),
    };
    const result = await maintainRollingPublications(client, policy);
    assert.equal(
      result.status,
      'complete',
      resumed ? 'completed physical stages must not restart measurement' : 'idle',
    );
    assert.equal(measurements, 1);
    assert.ok(!calls.some((sql) => /^(VACUUM|REINDEX|INSERT|UPDATE|DELETE)/.test(sql)));
  }
});

test('forced physical maintenance precedes its single full admission and rejects an unsafe final cycle', async () => {
  let measurements = 0,
    vacuumed = false;
  const respond = capacityResponder(() =>
    capacityMeasurement({ bytes: vacuumed ? '499000000' : '263000000' }),
  );
  const client = {
    query: async (sql) => {
      if (sql.includes('AS capacity_pools')) {
        assert.equal(vacuumed, true, 'forced work must run before full evaluation');
        measurements++;
      }
      const capacity = respond(sql);
      if (capacity) return capacity;
      if (sql.startsWith('VACUUM')) vacuumed = true;
      if (sql.includes('SELECT pg_backend_pid()')) return { rows: [{ pid: 123 }] };
      if (sql.includes('FROM pg_locks')) return { rows: [{ locks: 2 }] };
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
      if (sql.includes('FROM pg_constraint')) return { rows: foreignKeys };
      if (sql.includes('AS parent FROM publications'))
        return { rows: [{ id: 'active', parent: 'rollback' }] };
      if (sql.startsWith('SELECT m.publication_id'))
        return { rows: [{ publication_id: 'active' }] };
      return { rows: [] };
    },
  };
  const result = await maintainRollingPublications(client, {
    enabled: true,
    maintenanceProgress: { vacuum: 0, indexes: [] },
  });
  assert.equal(vacuumed, true);
  assert.equal(measurements, 1);
  assert.equal(result.status, 'pending');
  assert.equal(result.reason, 'CYCLE_CAPACITY_REQUIRES_REVIEW');
});
