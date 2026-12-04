import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { PublicationRepository } from '../src/repositories/publication.repository.js';
import { QuestionRepository } from '../src/repositories/question.repository.js';
import { capacityResponder, capacityMeasurement } from './future-capacity-fixture.js';
import {
  indexDeltaSource,
  reusableIndexVectorBytes,
  transferIndexBatch,
  pruneIndexTarget,
} from '../src/questions/index-delta.js';
import { projectCycleCapacity } from '../src/services/publication-storage-budget.js';
import { budgetedMetadataWrite } from '../src/services/publication-storage-budget.js';

const model = 'text-embedding-3-small';
const document = {
  publicationId: 'new',
  document_id: 'same',
  entity_type: 'driver',
  entity_id: 'driver',
  dataset_key: 'profile:driver',
  title: 'Driver',
  content: 'Synthetic driver',
  content_hash: 'same-hash',
  embedding_model: model,
  embedding: Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)),
  metadata: { publicationId: 'new' },
};

test('refresh never copies factual rows that it immediately replaces', async () => {
  const calls = [];
  const client = {
    query: async (sql, args) => {
      calls.push({ sql, args });
      return { rows: sql.startsWith('SELECT publication_id') ? [{ publication_id: 'old' }] : [] };
    },
    release() {},
  };
  const repo = new PublicationRepository({ connect: async () => client });
  await repo.publish(
    [
      {
        key: 'changed',
        schema: 'Profile',
        coverage: 'complete',
        verification: 'verified',
        evidenceId: 'e',
        items: [{ id: 'one' }],
      },
    ],
    {},
    {},
  );
  for (const table of ['datasets', 'normalized_records']) {
    const clone = calls.find(({ sql }) => sql.startsWith(`INSERT INTO ${table} SELECT`));
    assert.match(clone.sql, /NOT\s*\(?(?:dataset_key|key)=ANY\(\$3::text\[\]\)/);
    assert.deepEqual(clone.args[2], ['changed']);
  }
});

function indexFixture(failAt) {
  const calls = [],
    respond = capacityResponder();
  let discarded;
  const repo = new QuestionRepository({
    retentionPolicy: { enabled: true },
    connect: async () => ({
      query: async (sql, args) => {
        calls.push({ sql, args });
        if (failAt && sql.includes(failAt)) throw new Error('synthetic write failure');
        if (sql.includes('FOR UPDATE OF m')) return { rows: [{ publication_id: 'old' }] };
        if (sql.startsWith('SELECT id FROM publications')) return { rows: [{ id: 'new' }] };
        if (sql.startsWith('UPDATE question_documents'))
          return { rows: [{ document_id: 'same' }], rowCount: 1 };
        return respond(sql) ?? { rows: [] };
      },
      release(value) {
        discarded = value;
      },
    }),
  });
  return { repo, calls, discarded: () => discarded };
}

test('matching cache row moves atomically without reinserting its vector', async () => {
  const { repo, calls } = indexFixture();
  await repo.replacePublicationIndex({
    publicationId: 'new',
    documents: [document],
    embeddingModel: model,
    sourceHash: 'source',
  });
  const move = calls.find(({ sql }) => sql.startsWith('UPDATE question_documents'));
  assert.ok(move, 'matching cached rows must be transferred');
  assert.doesNotMatch(move.sql.split('FROM')[0], /embedding\s*=/);
  assert.match(move.sql, /content_hash/);
  assert.match(move.sql, /content=x.content/);
  assert.ok(!calls.some(({ sql }) => sql.includes('INSERT INTO question_documents')));
  const invalidate = calls.findIndex(({ sql }) => sql.includes("status='pending'"));
  assert.ok(invalidate > 0 && invalidate < calls.findIndex(({ sql }) => sql === 'COMMIT'));
  assert.equal(calls.at(-1).sql, 'COMMIT');
});

test('failed cache transfer rolls back the donor and target together', async () => {
  const { repo, calls, discarded } = indexFixture('UPDATE question_documents');
  await assert.rejects(
    repo.replacePublicationIndex({
      publicationId: 'new',
      documents: [document],
      embeddingModel: model,
      sourceHash: 'source',
    }),
    /synthetic write failure/,
  );
  assert.equal(calls.at(-1).sql, 'ROLLBACK');
  assert.ok(!calls.some(({ sql }) => sql === 'COMMIT'));
  assert.equal(discarded(), false);
});

test('unused HNSW removal is a separate unapplied schema change', async () => {
  const sql = await fs.readFile(
    new URL('../supabase/migrations/007_drop_unused_question_hnsw.sql', import.meta.url),
    'utf8',
  );
  assert.match(sql, /DROP INDEX IF EXISTS public\.question_documents_embedding_hnsw/);
  assert.doesNotMatch(sql, /DROP TABLE|DELETE FROM|TRUNCATE/i);
});

test('mixed cache transfer inserts only changed/new documents and preserves publication metadata', async () => {
  const { repo, calls } = indexFixture();
  const changed = {
    ...document,
    document_id: 'changed',
    content: 'Changed facts',
    content_hash: 'changed-hash',
  };
  await repo.replacePublicationIndex({
    publicationId: 'new',
    documents: [document, changed],
    embeddingModel: model,
    sourceHash: 'source',
  });
  const inserts = calls.filter(({ sql }) => sql.includes('INSERT INTO question_documents'));
  assert.equal(inserts.length, 1);
  assert.deepEqual(
    JSON.parse(inserts[0].args[1]).map((doc) => doc.document_id),
    ['changed'],
  );
  const move = calls.find(({ sql }) => sql.startsWith('UPDATE question_documents'));
  assert.equal(JSON.parse(move.args[2])[0].metadata.publicationId, 'new');
  assert.ok(!JSON.parse(move.args[2])[0].embedding);
  const cleanup = calls.find(
    ({ sql, args }) => sql.startsWith('DELETE FROM question_documents WHERE') && args[0] === 'old',
  );
  assert.ok(cleanup);
});

test('same-publication retry prunes only mismatches and retains matching external vectors', async () => {
  const calls = [];
  const client = {
    query: async (sql, args) => {
      calls.push({ sql, args });
      return { rows: [{ document_id: 'same' }] };
    },
  };
  await pruneIndexTarget(client, 'new', 'new', [document]);
  const missing = await transferIndexBatch(client, 'new', 'new', [document]);
  assert.match(calls[0].sql, /NOT EXISTS/);
  assert.match(calls[0].sql, /vector_norm/);
  assert.deepEqual(missing, []);
  assert.doesNotMatch(calls[1].sql.split('FROM')[0], /embedding\s*=/);
});

test('no eligible cache inserts all documents without transferring another held source', async () => {
  const { repo, calls } = indexFixture();
  const source = repo.pool.connect;
  repo.pool.connect = async () => {
    const client = await source();
    const query = client.query;
    client.query = (sql, args) =>
      sql.includes('FOR UPDATE OF m') ? Promise.resolve({ rows: [] }) : query(sql, args);
    return client;
  };
  await repo.replacePublicationIndex({
    publicationId: 'new',
    documents: [document],
    embeddingModel: model,
    sourceHash: 'source',
  });
  assert.ok(!calls.some(({ sql }) => sql.startsWith('UPDATE question_documents')));
  assert.deepEqual(
    JSON.parse(calls.find(({ sql }) => sql.includes('INSERT INTO question_documents')).args[1]),
    [document],
  );
});

test('donor selection is locked, validates retired-hold provenance, excludes held dependencies and keeps deterministic order', async () => {
  let observed;
  await indexDeltaSource(
    {
      query: async (sql, args) => {
        observed = { sql, args };
        return { rows: [] };
      },
    },
    'new',
    model,
  );
  for (const text of [
    'archive_activation_holds',
    "='retired'",
    'planHash',
    'archiveManifestSha256',
    'archive_batches',
    'enrichment_workspace',
    'publication_dataset_refs',
    'FOR UPDATE OF m',
  ])
    assert.ok(observed.sql.includes(text), text);
  assert.deepEqual(observed.args, ['new', model]);
  // Missing marker fields must resolve false rather than SQL NULL allowing a hold.
  assert.match(observed.sql, /COALESCE\(p.provenance->'retention_retirement'->>'mode',''\)/);
});

test('cache move with an uncertain COMMIT discards session without claiming rollback', async () => {
  const { repo, calls, discarded } = indexFixture('COMMIT');
  await assert.rejects(
    repo.replacePublicationIndex({
      publicationId: 'new',
      documents: [document],
      embeddingModel: model,
      sourceHash: 'source',
    }),
    (error) => error.indexOutcomeUnknown && error.indexMayHaveCommitted,
  );
  assert.equal(discarded(), true);
  assert.ok(!calls.some(({ sql }) => sql === 'ROLLBACK'));
});

test('reuse measurement credits only matching raw vector bytes; missing values fail closed', async () => {
  let observed;
  const client = {
    query: async (sql, args) => {
      observed = { sql, args };
      if (sql.includes('SELECT m.publication_id')) return { rows: [{ publication_id: 'old' }] };
      return { rows: [{ reusable_vector_bytes: '6148' }] };
    },
  };
  assert.equal(await reusableIndexVectorBytes(client, [document]), 6148);
  assert.match(observed.sql, /sum\(pg_column_size\(d.embedding\)\)/);
  assert.ok(!JSON.parse(observed.args[1])[0].embedding);
  await assert.rejects(
    reusableIndexVectorBytes(
      {
        query: async (sql) => ({
          rows: sql.includes('SELECT m.publication_id') ? [{ publication_id: 'old' }] : [{}],
        }),
      },
      [document],
    ),
    /Invalid reusable/,
  );
});

test('reuse credit stays inside its TOAST pool and never reduces physical bytes or other pool targets', () => {
  const pools = [
    {
      name: 'fact.heap',
      family: 'fact',
      kind: 'heap',
      allocatedBytes: 60e6,
      copyBytes: 30e6,
      permanentBytes: 0,
    },
    {
      name: 'question_documents.toast',
      family: 'cache',
      kind: 'toast',
      allocatedBytes: 30e6,
      copyBytes: 30e6,
      permanentBytes: 0,
    },
    {
      name: 'cache.index',
      family: 'cache',
      kind: 'index',
      allocatedBytes: 10e6,
      copyBytes: 10e6,
      permanentBytes: 0,
    },
  ];
  const measurement = {
    pools,
    bytes: 200e6,
    clone_row_bytes: 30e6,
    index_row_bytes: 24e6,
    fact_allocated_bytes: 60e6,
    index_allocated_bytes: 40e6,
    largest_index_bytes: 10e6,
  };
  const before = projectCycleCapacity(measurement);
  const after = projectCycleCapacity(measurement, { reusableVectorBytes: 20e6 });
  assert.equal(after.steadyBytes, before.steadyBytes - 20e6);
  assert.equal(after.databaseBytes, 200e6);
  assert.equal(after.temporaryBytes, before.temporaryBytes);
  assert.equal(after.pools[0].targetBytes, before.pools[0].targetBytes);
  assert.equal(after.pools[2].targetBytes, before.pools[2].targetBytes);
  assert.throws(() => projectCycleCapacity(measurement, { reusableVectorBytes: NaN }));
});

test('retained non-current target is refused before provider capacity admission and before cache mutation', async () => {
  const calls = [],
    respond = capacityResponder();
  const repo = new QuestionRepository({
    retentionPolicy: { enabled: true },
    connect: async () => ({
      query: async (sql) => {
        calls.push(sql);
        if (sql.startsWith('SELECT id FROM publications')) {
          // The old target exists but is not current. The old writer checked only holds.
          return { rows: sql.includes('current_publication') ? [] : [{ id: 'new' }] };
        }
        return respond(sql) ?? { rows: [] };
      },
      release() {},
    }),
  });
  await assert.rejects(repo.checkIndexCapacity([document]), { code: 'QUESTION_INDEX_NOT_CURRENT' });
  await assert.rejects(
    repo.replacePublicationIndex({
      publicationId: 'new',
      documents: [document],
      embeddingModel: model,
      sourceHash: 'source',
    }),
    { code: 'QUESTION_INDEX_NOT_CURRENT' },
  );
  assert.ok(!calls.some((sql) => /^(INSERT|UPDATE|DELETE)/.test(sql)));
});

test('steady pre-audit uses eligible vector credit but fails closed for an ineligible donor', async () => {
  for (const eligible of [true, false]) {
    const respond = capacityResponder(() => capacityMeasurement({ bytes: '335000000' }));
    let written = 0;
    const client = {
      query: async (sql) => {
        if (sql.includes('m.embedding_model=$2'))
          return { rows: eligible ? [{ publication_id: 'cache' }] : [] };
        if (sql.includes('AS reusable_vector_bytes'))
          return { rows: [{ reusable_vector_bytes: '12000000' }] };
        return respond(sql) ?? { rows: [] };
      },
    };
    const work = () => {
      written++;
      return 'audit-started';
    };
    if (eligible)
      assert.equal(
        await budgetedMetadataWrite(
          client,
          { enabled: true },
          work,
          { provider: 'synthetic', scope: '2026:22' },
          { steady: true },
        ),
        'audit-started',
      );
    else
      await assert.rejects(
        budgetedMetadataWrite(client, { enabled: true }, work, {}, { steady: true }),
        { code: 'SERVICE_UNAVAILABLE' },
      );
    assert.equal(written, eligible ? 1 : 0);
  }
});
