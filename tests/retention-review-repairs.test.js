import test from 'node:test';
import assert from 'node:assert/strict';
import { capacityMeasurement, capacityResponder } from './future-capacity-fixture.js';
import {
  assertIndexBudget,
  assertPublicationBudget,
  budgetedMetadataWrite,
  measureCycleCapacity,
} from '../src/services/publication-storage-budget.js';
import { projectedIndexDocuments } from '../src/questions/index-source.js';
import { runSync } from '../src/jobs/run-sync.js';
import { QuestionRepository } from '../src/repositories/question.repository.js';
import { ArchiveRepository } from '../src/repositories/archive.repository.js';
import { PublicationRepository } from '../src/repositories/publication.repository.js';

function emptyCapacity(bytes = '20000000') {
  const row = capacityMeasurement({
    bytes,
    source_publication_id: null,
    clone_row_bytes: '0',
    index_row_bytes: '0',
  });
  for (const pool of row.capacity_pools) pool.copyBytes = 0;
  // These represent empty allocated relations; do not credit them to fresh data.
  for (const pool of row.capacity_pools) pool.allocatedBytes = 8192;
  row.fact_allocated_bytes = '24576';
  row.index_allocated_bytes = '24576';
  row.modelled_allocated_bytes = '49152';
  return row;
}

test('default-enabled scheduled import bootstraps an empty publication before provider work', async () => {
  const statements = [];
  let providerCalls = 0;
  let released = false;
  let current = null;
  const publications = new Map();
  const respond = capacityResponder(() => ({ ...emptyCapacity(), source_publication_id: current }));
  const client = {
    async query(sql, values) {
      statements.push(sql);
      const capacity = respond(sql);
      if (capacity) return capacity;
      if (sql.includes('SELECT pg_backend_pid()')) return { rows: [{ pid: 123 }] };
      if (sql.includes('FROM pg_locks')) return { rows: [{ locks: 2 }] };
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
      if (sql.includes('FROM pg_constraint')) return { rows: [] };
      if (sql.includes('AS parent FROM publications'))
        return {
          rows: current
            ? [
                {
                  id: current,
                  parent: publications.get(current).retention_parent,
                  retention_class: publications.get(current).retention_class,
                },
              ]
            : [],
        };
      if (sql.startsWith('SELECT publication_id FROM current_publication'))
        return { rows: current ? [{ publication_id: current }] : [] };
      if (sql.startsWith('INSERT INTO publications'))
        publications.set(values[0], JSON.parse(values[2]));
      if (sql.startsWith('INSERT INTO current_publication')) current = values[0];
      if (sql.startsWith('SELECT id FROM publications'))
        return { rows: publications.has(values[0]) ? [{ id: values[0] }] : [] };
      return { rows: [] };
    },
    release(error) {
      released = !error;
    },
  };
  // The maintenance schema guard is independently exercised in rolling tests.
  // Supply its real allowlisted FK shape for the scheduled path below.
  const { RETENTION_FOREIGN_KEYS_SQL } = await import('../src/services/retention-audit.js');
  const reviewedForeignKeys = [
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

  const query = client.query.bind(client);
  client.query = (sql, values) =>
    sql === RETENTION_FOREIGN_KEYS_SQL
      ? Promise.resolve({ rows: reviewedForeignKeys })
      : query(sql, values);
  const pool = { retentionPolicy: { enabled: true }, connect: async () => client };
  const repository = new PublicationRepository(pool);
  const sets = [
    {
      key: 'dataset:bootstrap',
      schema: 'ProviderStatus',
      items: [{ id: 'synthetic' }],
      coverage: 'partial',
    },
  ];
  const first = await runSync(pool, 'synthetic', 'bootstrap', async () => {
    assert.ok(statements.some((sql) => sql.startsWith('INSERT INTO sync_runs')));
    providerCalls++;
    return repository.publish(sets, {}, { source: 'synthetic' });
  });
  assert.equal(first, current);
  assert.equal(publications.get(first).retention_parent, null);
  assert.equal(providerCalls, 1);
  assert.equal(released, true);
  assert.ok(!statements.some((sql) => sql.startsWith('DECLARE capacity_')));
  const questions = new QuestionRepository(pool);
  await questions.withIndexLock(() =>
    questions.replacePublicationIndex({
      publicationId: first,
      embeddingModel: 'text-embedding-3-small',
      sourceHash: 'synthetic',
      documents: [
        {
          publicationId: first,
          document_id: 'synthetic',
          content: 'synthetic',
          metadata: { publicationId: first },
          embedding_model: 'text-embedding-3-small',
          embedding: Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)),
        },
      ],
    }),
  );
  const second = await repository.publish(sets, {}, { source: 'synthetic' });
  assert.equal(current, second);
  assert.equal(publications.get(second).retention_parent, first);
});

test('empty-source audit still refuses full steady/hard budgets before work', async () => {
  for (const bytes of ['449999999', '500000000']) {
    const client = {
      query: async (sql) => ({
        rows: sql.includes('pg_database_size') ? [emptyCapacity(bytes)] : [],
      }),
    };
    await assert.rejects(
      budgetedMetadataWrite(
        client,
        { enabled: true },
        () => assert.fail('work'),
        {},
        { steady: true },
      ),
      { code: 'SERVICE_UNAVAILABLE' },
    );
  }
  await assert.rejects(projectedIndexDocuments({}, null), { code: 'SERVICE_UNAVAILABLE' });
});

test('first publication and nonempty first index reserve fresh capacity without cache calibration', async () => {
  const client = { query: async () => ({ rows: [emptyCapacity()] }) };
  const sets = [
    { key: 'dataset:bootstrap', schema: 'ProviderStatus', items: [], coverage: 'partial' },
  ];
  assert.equal(
    (await assertPublicationBudget(client, { enabled: true }, null, sets)).admissible,
    true,
  );
  assert.equal(
    (await assertIndexBudget(client, { enabled: true }, [{ content: 'synthetic', metadata: {} }]))
      .admissible,
    true,
  );
});

test('capacity cache selection requires actual manifest count integrity', async () => {
  await measureCycleCapacity({
    query: async (sql) => {
      assert.match(
        sql,
        /count\(\*\) FROM question_documents q WHERE q.publication_id=m.publication_id\)=m.document_count/,
      );
      return { rows: [capacityMeasurement()] };
    },
  });
});

test('pinned factual retrieval survives cache eviction while embedding is in flight', async () => {
  const repository = new QuestionRepository({});
  repository.manifest = async () => ({
    status: 'ready',
    embedding_model: 'text-embedding-3-small',
  });
  let evicted = false;
  repository.search = async ({ publicationId }) => {
    assert.equal(publicationId, 'rollback');
    assert.equal(evicted, true);
    return [];
  };
  repository.lexicalRecords = async ({ publicationId, filters }) => {
    assert.equal(publicationId, 'rollback');
    assert.deepEqual(filters, { season: 2000 });
    return [{ document_id: 'retained-fact' }];
  };
  const result = await repository.retrieve({
    publicationId: 'rollback',
    text: 'synthetic',
    filters: { season: 2000 },
    embeddingClient: {
      model: 'text-embedding-3-small',
      embed: async () => {
        evicted = true;
        return [Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0))];
      },
    },
  });
  assert.equal(result.status, 'lexical');
  assert.equal(result.candidates[0].document_id, 'retained-fact');
});

test('archive activation enrolls only its completed snapshot and preserves the previous public parent', async () => {
  let enrolled;
  const calls = [];
  const client = {
    query: async (sql, values) => {
      calls.push(sql);
      if (sql.includes('SELECT publication_id FROM current_publication'))
        return { rows: [{ publication_id: 'previous' }] };
      if (sql.includes("jsonb_build_object('retention_class'")) enrolled = values;
      return { rows: [] };
    },
    release() {},
  };
  const repository = new ArchiveRepository({
    retentionPolicy: { enabled: true },
    connect: async () => client,
  });
  repository.batchId = 'batch';
  repository.batch = { status: 'staging', publication_id: 'archive', base_publication: 'previous' };
  assert.equal(await repository.activate(), 'archive');
  assert.deepEqual(enrolled, ['archive', 'previous']);
  assert.ok(
    calls.indexOf('SELECT pg_advisory_xact_lock(7198401)') <
      calls.findIndex((sql) => sql.includes("jsonb_build_object('retention_class'")),
  );
  assert.equal(repository.batch.status, 'completed');
});
