import {
  capacityMeasurement,
  capacityPools,
  capacityResponder,
  measuredInitialCleanup,
} from './future-capacity-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertPublicationBudget } from '../src/services/publication-storage-budget.js';
import { EnrichmentRepository } from '../src/repositories/enrichment.repository.js';
import { QuestionRepository } from '../src/repositories/question.repository.js';
import { QuestionIndexer } from '../src/questions/question-indexer.js';
import { maintainRollingPublications } from '../src/services/rolling-retention.js';

test('publication admission refuses a clone whose following index/refresh cannot fit', async () => {
  await assert.rejects(
    assertPublicationBudget(
      {
        query: async () => ({
          rows: [
            {
              bytes: '350000000',
              clone_row_bytes: '50000000',
              fact_allocated_bytes: '100000000',
              index_allocated_bytes: '50000000',
              index_row_bytes: '20000000',
              replaced_index_row_bytes: '0',
              largest_index_bytes: '16000000',
            },
          ],
        }),
      },
      { enabled: true },
      'active',
      [],
    ),
    { code: 'SERVICE_UNAVAILABLE' },
  );
});
test('new reference-heavy workspace reserves capacity before its first INSERT', async () => {
  const calls = [];
  const c = {
    query: async (sql) => {
      calls.push(sql);
      if (sql.includes('pg_database_size'))
        return {
          rows: [{ bytes: '499000000', reference_row_bytes: '2000000', clone_row_bytes: '0' }],
        };
      if (sql.includes('FROM current_publication')) return { rows: [{ publication_id: 'active' }] };
      if (sql.includes('FROM archive_activation_holds'))
        return { rows: [{ publication_id: 'workspace' }] };
      return { rows: [] };
    },
    release() {},
  };
  const repo = new EnrichmentRepository(
    { retentionPolicy: { enabled: true }, connect: async () => c },
    {},
  );
  await assert.rejects(repo.open(), { code: 'SERVICE_UNAVAILABLE' });
  assert.ok(calls.some((sql) => sql.includes('pg_database_size')));
  assert.ok(!calls.some((sql) => sql.startsWith('INSERT')));
});
test('index COMMIT acknowledgement loss is unknown, discards session and avoids false rollback certainty', async () => {
  const original = new Error('synthetic lost commit acknowledgement'),
    calls = [];
  let discard;
  const repo = new QuestionRepository({
    connect: async () => ({
      query: async (sql) => {
        calls.push(sql);
        if (sql === 'COMMIT') throw original;
        return { rows: [] };
      },
      release: (value) => {
        discard = value;
      },
    }),
  });
  await assert.rejects(
    repo.replacePublicationIndex({
      publicationId: 'p',
      embeddingModel: 'text-embedding-3-small',
      sourceHash: 'source',
      documents: [
        {
          publicationId: 'p',
          document_id: 'd',
          metadata: { publicationId: 'p' },
          embedding_model: 'text-embedding-3-small',
          embedding: Array.from({ length: 1536 }, (_, i) => (i ? 0 : 1)),
        },
      ],
    }),
    (error) =>
      error === original && error.indexOutcomeUnknown === true && error.discardConnection === true,
  );
  assert.equal(discard, true);
  assert.ok(!calls.includes('ROLLBACK'));
});
test('indexer preserves unknown outcome without writing failed manifest or repeating provider work', async () => {
  let failureWrites = 0,
    providerCalls = 0;
  const unknown = Object.assign(new Error('uncertain'), {
    indexOutcomeUnknown: true,
    discardConnection: true,
  });
  const repo = {
    withIndexLock: (fn) => fn(),
    manifest: async () => null,
    reusableEmbeddings: async () => [],
    replacePublicationIndex: async () => {
      throw unknown;
    },
    recordIndexFailure: async () => {
      failureWrites++;
    },
  };
  const indexer = new QuestionIndexer({
    repository: repo,
    publications: { snapshot: async () => ({ id: 'p' }) },
    embeddingClient: {
      model: 'text-embedding-3-small',
      embed: async () => {
        providerCalls++;
        return [Array.from({ length: 1536 }, (_, i) => (i ? 0 : 1))];
      },
    },
  });
  indexer.prepare = async () => ({
    sourceHash: 'source',
    documentCount: 1,
    estimatedTokens: 1,
    documents: [
      { document_id: 'd', content: 'fixture', content_hash: 'h', metadata: { publicationId: 'p' } },
    ],
  });
  await assert.rejects(indexer.build(), (error) => error.indexOutcomeUnknown === true);
  assert.equal(failureWrites, 0);
  assert.equal(providerCalls, 1);
});
const fks = [
  ...[
    'current_publication',
    'sync_runs',
    'archive_activation_holds',
    'publication_dataset_refs',
  ].map((t) => [t, 'FOREIGN KEY (publication_id) REFERENCES publications(id)']),
  ...['datasets', 'entity_aliases', 'question_documents', 'question_index_manifests'].map((t) => [
    t,
    'FOREIGN KEY (publication_id) REFERENCES publications(id) ON DELETE CASCADE',
  ]),
  ['archive_batches', 'FOREIGN KEY (base_publication) REFERENCES publications(id)'],
  ['archive_batches', 'FOREIGN KEY (publication_id) REFERENCES publications(id)'],
  ...['base_publication', 'publication_id', 'public_at_creation'].map((c) => [
    'enrichment_workspace',
    `FOREIGN KEY (${c}) REFERENCES publications(id)`,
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
test('remaining rolling deadline bounds the next DELETE instead of granting a fresh15seconds', async (t) => {
  let clock = 0,
    timeout = 15000,
    committedDeletes = 0,
    pendingDeleteRows = 0;
  const calls = [];
  t.mock.method(Date, 'now', () => clock);
  const c = {
    query: async (sql, args) => {
      calls.push({ sql, args });
      if (sql.includes('SELECT pg_backend_pid()')) return { rows: [{ pid: 123 }] };
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
      if (sql.includes('FROM pg_locks')) return { rows: [{ locks: 2 }] };
      if (sql.includes('FROM pg_constraint')) return { rows: fks };
      if (sql.includes('AS parent FROM publications'))
        return { rows: [{ id: 'active', parent: 'rollback' }] };
      if (sql.includes('enrichment_workspace')) return { rows: [{ id: 'old' }] };
      if (sql.startsWith('SELECT p.id FROM publications p WHERE (p.provenance')) {
        clock = 19000;
        return { rows: [] };
      }
      if (sql.includes('set_config') && sql.includes('statement_timeout'))
        timeout = Number.parseInt(args[0]);
      if (sql.startsWith('DELETE')) {
        assert.ok(timeout <= 1000, 'late DELETE received more than remaining1s');
        clock += Math.min(14000, timeout);
        pendingDeleteRows = 1;
        return { rows: [], rowCount: 1 };
      }
      if (sql === 'COMMIT') {
        committedDeletes += pendingDeleteRows;
        pendingDeleteRows = 0;
      }
      if (sql === 'ROLLBACK') pendingDeleteRows = 0;
      if (sql.includes('pg_database_size')) return { rows: [{ bytes: '200000000' }] };
      return { rows: [] };
    },
  };
  const result = await maintainRollingPublications(c, { enabled: true }, { deadlineMs: 20000 });
  assert.equal(result.status, 'pending');
  assert.ok(clock <= 20000);
  assert.ok(calls.some((c) => c.sql.includes('pg_advisory_unlock')));
  assert.equal(result.rowsDeleted, committedDeletes);
});

const measurement = capacityMeasurement;
const cyclePools = capacityPools;
test('incoming factual reserve is charged once for each retained slot, not once per relation', async () => {
  const { projectCycleCapacity, measureCycleCapacity } =
    await import('../src/services/publication-storage-budget.js');
  const row = await measureCycleCapacity({ query: async () => ({ rows: [measurement()] }) });
  const base = projectCycleCapacity(row);
  const grown = projectCycleCapacity(row, { incomingFactBytes: 1000000 });
  assert.equal(grown.steadyBytes - base.steadyBytes, 3000000);
});
test('sequential reindex reserves the new live index while its old file remains allocated', async () => {
  const { projectCycleCapacity, measureCycleCapacity } =
    await import('../src/services/publication-storage-budget.js');
  const row = await measureCycleCapacity({ query: async () => ({ rows: [measurement()] }) });
  const result = projectCycleCapacity(row);
  // The new file contains two factual copies (2 * 20MB). Its old file remains
  // physically allocated; cache rebuild needs one copy, not the two-slot pool.
  assert.equal(result.temporaryBytes, 40000000);
});
test('two publish/cleanup/index/cleanup cycles reuse interior pools without assuming physical shrink', async () => {
  const { assertIndexBudget } = await import('../src/services/publication-storage-budget.js');
  const pools = cyclePools(),
    fixed = 80000000,
    roots = ['current0', 'rollback0'];
  let cache = 'cache0';
  const currentMeasurement = () =>
    measurement({
      bytes: String(fixed + pools.reduce((n, p) => n + p.allocatedBytes, 0)),
      fact_allocated_bytes: String(
        pools.filter((p) => p.family === 'fact').reduce((n, p) => n + p.allocatedBytes, 0),
      ),
      index_allocated_bytes: String(
        pools.filter((p) => p.family === 'cache').reduce((n, p) => n + p.allocatedBytes, 0),
      ),
      capacity_pools: structuredClone(pools),
    });
  const respond = capacityResponder(currentMeasurement);
  const client = { query: async (sql) => respond(sql) ?? { rows: [] } };
  const allocate = (family) => {
    for (const pool of pools.filter((p) => p.family === family)) {
      pool.allocatedBytes = Math.max(
        pool.allocatedBytes,
        pool.copyBytes * (family === 'fact' ? 3 : 2),
      );
    }
  };
  const document = {
    content: 'synthetic',
    metadata: {},
    embedding: Array.from({ length: 1536 }, (_, i) => (i ? 0 : 1)),
  };
  let physical = Number(currentMeasurement().bytes);
  for (let cycle = 1; cycle <= 2; cycle++) {
    const publish = await assertPublicationBudget(client, { enabled: true }, roots[0], []);
    assert.equal(publish.admissible, true);
    assert.ok(publish.peakBytes < 500000000);
    allocate('fact');
    roots.splice(0, 2, 'current' + cycle, roots[0]);
    // Logical retirement frees an interior slot; physical allocation deliberately stays.
    assert.equal(roots.length, 2);
    const index = await assertIndexBudget(client, { enabled: true }, [document]);
    assert.equal(index.admissible, true);
    assert.ok(index.peakBytes < 500000000);
    allocate('cache');
    cache = roots[0];
    const nextPhysical = Number(currentMeasurement().bytes);
    assert.ok(nextPhysical >= physical, 'plain cleanup must not pretend file shrink');
    assert.ok(nextPhysical < 500000000);
    physical = nextPhysical;
    assert.equal(
      (await assertPublicationBudget(client, { enabled: true }, roots[0], [])).admissible,
      true,
    );
    assert.equal((await assertIndexBudget(client, { enabled: true }, [document])).admissible, true);
  }
  assert.equal(cache, 'current2');
  assert.deepEqual(roots, ['current2', 'current1']);
});
test('heap headroom cannot be borrowed by a different index or permanent held allocation', async () => {
  const client = {
    query: async () => ({
      rows: [
        measurement({
          bytes: '410000000',
          fact_allocated_bytes: '300000000',
          index_allocated_bytes: '53000000',
          capacity_pools: [
            {
              name: 'facts.heap',
              family: 'fact',
              kind: 'heap',
              allocatedBytes: 300000000,
              copyBytes: 10000000,
              permanentBytes: 0,
            },
            {
              name: 'cache.heap',
              family: 'cache',
              kind: 'heap',
              allocatedBytes: 53000000,
              copyBytes: 80000000,
              permanentBytes: 0,
            },
          ],
        }),
      ],
    }),
  };
  await assert.rejects(assertPublicationBudget(client, { enabled: true }, 'current', []), {
    code: 'SERVICE_UNAVAILABLE',
  });
});
test('missing/unsafe capacity metrics fail closed before writes', async () => {
  for (const row of [
    { bytes: '200000000' },
    measurement({ clone_row_bytes: null }),
    measurement({ largest_index_bytes: 'NaN' }),
    measurement({ bytes: '500000000' }),
  ]) {
    await assert.rejects(
      assertPublicationBudget(
        { query: async () => ({ rows: [row] }) },
        { enabled: true },
        'current',
        [],
      ),
      { code: 'SERVICE_UNAVAILABLE' },
    );
  }
});
test('index write repeats capacity under publication lock after an intervening publisher', async () => {
  const document = {
    publicationId: 'current',
    document_id: 'doc',
    content: 'synthetic',
    metadata: { publicationId: 'current' },
    embedding_model: 'text-embedding-3-small',
    embedding: Array.from({ length: 1536 }, (_, i) => (i ? 0 : 1)),
  };
  const { assertIndexBudget } = await import('../src/services/publication-storage-budget.js');
  let state = measurement({ capacity_pools: cyclePools() }),
    calls = [];
  const respond = capacityResponder(() => state);
  const c = {
    query: async (sql) => {
      calls.push(sql);
      const capacity = respond(sql);
      if (capacity) return capacity;
      if (sql.startsWith('SELECT id FROM publications')) return { rows: [{ id: 'current' }] };
      return { rows: [] };
    },
    release() {},
  };
  await assertIndexBudget(c, { enabled: true }, [document]);
  state = measurement({ bytes: '490000000', capacity_pools: cyclePools() });
  const repo = new QuestionRepository({
    retentionPolicy: { enabled: true },
    connect: async () => c,
  });
  await assert.rejects(
    repo.replacePublicationIndex({
      publicationId: 'current',
      documents: [document],
      embeddingModel: 'text-embedding-3-small',
      sourceHash: 's',
    }),
    { code: 'SERVICE_UNAVAILABLE' },
  );
  assert.ok(calls.includes('SELECT pg_advisory_xact_lock(7198401)'));
  assert.ok(!calls.some((sql) => /^(INSERT|DELETE|UPDATE)/.test(sql)));
});
test('existing workspace inspection at full capacity does not reserve a second copy', async () => {
  const calls = [],
    c = {
      query: async (sql) => {
        calls.push(sql);
        if (sql.includes('pg_database_size')) assert.fail('existing workspace does not allocate');
        if (sql.includes('FROM current_publication'))
          return { rows: [{ publication_id: 'active' }] };
        if (sql.includes('SELECT * FROM enrichment_workspace'))
          return {
            rows: [
              { publication_id: 'held', base_publication: 'active', public_at_creation: 'active' },
            ],
          };
        if (sql.includes('FROM archive_activation_holds'))
          return { rows: [{ publication_id: 'held' }] };
        return { rows: [] };
      },
      release() {},
    };
  const repo = new EnrichmentRepository(
    { retentionPolicy: { enabled: true }, connect: async () => c },
    {},
  );
  assert.equal((await repo.open()).publication_id, 'held');
  assert.ok(!calls.some((sql) => sql.startsWith('INSERT')));
});

function rollingStub(override) {
  const calls = [];
  const respond = capacityResponder();
  const client = {
    query: async (sql, args) => {
      calls.push({ sql, args });
      const response = await override?.(sql, args);
      if (response !== undefined) return response;
      const capacity = respond(sql);
      if (capacity) return capacity;
      if (sql.includes('SELECT pg_backend_pid()')) return { rows: [{ pid: 123 }] };
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
      if (sql.includes('FROM pg_locks')) return { rows: [{ locks: 2 }] };
      if (sql.includes('FROM pg_constraint')) return { rows: fks };
      if (sql.includes('AS parent FROM publications'))
        return { rows: [{ id: 'active', parent: 'rollback' }] };
      if (sql.includes('enrichment_workspace')) return { rows: [{ id: 'old' }] };
      if (sql.startsWith('SELECT m.publication_id')) return { rows: [{ publication_id: 'cache' }] };
      if (sql.includes('pg_database_size'))
        return { rows: [measurement({ bytes: '263000000', capacity_pools: cyclePools() })] };
      if (sql.startsWith('DELETE')) return { rows: [], rowCount: 0 };
      return { rows: [] };
    },
  };
  return { client, calls };
}
test('rolling lost DELETE commit acknowledgement reports pending rows separately from committed rows', async () => {
  const original = new Error('lost acknowledgement');
  let afterDelete = false;
  const { client, calls } = rollingStub((sql) => {
    if (sql.startsWith('DELETE')) {
      afterDelete = true;
      return { rows: [], rowCount: 1000 };
    }
    if (sql === 'COMMIT' && afterDelete) throw original;
  });
  await assert.rejects(
    maintainRollingPublications(client, { enabled: true }),
    (error) =>
      error === original &&
      error.retirementOutcomeUnknown === true &&
      error.discardConnection === true &&
      error.committedRetirementRows === 0 &&
      error.pendingRetirementRows === 1000,
  );
  assert.ok(!calls.some((c) => c.sql === 'ROLLBACK'));
  assert.ok(calls.some((c) => c.sql.includes('pg_advisory_unlock')));
});
test('interrupted physical maintenance resumes after its acknowledged vacuum stage', async (t) => {
  let clock = 0,
    interrupted = false;
  const vacuum = [];
  t.mock.method(Date, 'now', () => clock);
  const { client } = rollingStub((sql) => {
    if (sql.startsWith('VACUUM')) {
      vacuum.push(sql);
      if (!interrupted && vacuum.length === 2) {
        clock = 20000;
        interrupted = true;
        throw Object.assign(new Error('synthetic deadline'), { code: '57014' });
      }
    }
  });
  const policy = { enabled: true };
  assert.equal((await maintainRollingPublications(client, policy)).status, 'pending');
  assert.equal(policy.maintenanceProgress.vacuum, 1);
  const result = await maintainRollingPublications(client, policy);
  assert.equal(result.status, 'complete');
  assert.equal(vacuum.filter((sql) => sql === 'VACUUM (ANALYZE) normalized_records').length, 1);
  assert.equal(policy.maintenanceProgress, undefined);
  assert.ok(result.cycle.admissible);
});
test('possibly committed ready index is reconciled on retry without a second embedding call', async () => {
  let stored = null,
    providerCalls = 0,
    failureWrites = 0;
  const repo = {
    withIndexLock: (fn) => fn(),
    manifest: async () => stored,
    integrity: async () => ({ valid: true }),
    reusableEmbeddings: async () => [],
    replacePublicationIndex: async (args) => {
      stored = {
        status: 'ready',
        embedding_model: args.embeddingModel,
        source_hash: args.sourceHash,
        document_count: 1,
      };
      throw Object.assign(new Error('lost ack'), { indexOutcomeUnknown: true });
    },
    recordIndexFailure: async () => {
      failureWrites++;
    },
  };
  const indexer = new QuestionIndexer({
    repository: repo,
    publications: { snapshot: async () => ({ id: 'p' }) },
    embeddingClient: {
      model: 'text-embedding-3-small',
      embed: async () => {
        providerCalls++;
        return [Array.from({ length: 1536 }, (_, i) => (i ? 0 : 1))];
      },
    },
  });
  indexer.prepare = async () => ({
    sourceHash: 'stable',
    documentCount: 1,
    estimatedTokens: 1,
    documents: [
      { document_id: 'd', content: 'fixture', content_hash: 'h', metadata: { publicationId: 'p' } },
    ],
  });
  await assert.rejects(indexer.build(), { code: 'QUESTION_INDEX_OUTCOME_UNKNOWN' });
  assert.equal((await indexer.build()).status, 'unchanged');
  assert.equal(providerCalls, 1);
  assert.equal(failureWrites, 0);
});

test('missing or incomplete pool metadata cannot credit large unrelated physical allocation', async () => {
  const base = measurement({
    bytes: '350000000',
    clone_row_bytes: '20000000',
    fact_allocated_bytes: '220000000',
    index_allocated_bytes: '60000000',
    index_row_bytes: '20000000',
    largest_index_bytes: '30000000',
  });
  for (const row of [
    { ...base, capacity_pools: undefined },
    { ...base, capacity_pools: [] },
    { ...base, capacity_pools: base.capacity_pools.slice(0, -1) },
  ]) {
    await assert.rejects(
      assertPublicationBudget(
        { query: async () => ({ rows: [row] }) },
        { enabled: true },
        'active',
        [],
      ),
      { code: 'SERVICE_UNAVAILABLE' },
    );
  }
});
test('measured initial footprint does not invent unavailable physical pool calibration', async () => {
  assert.equal(measuredInitialCleanup.databaseBytes, 263253139);
  assert.equal(
    measuredInitialCleanup.databaseBytes - measuredInitialCleanup.beforeCacheRestoreBytes,
    97061508,
  );
  assert.deepEqual(
    [
      measuredInitialCleanup.factualRecords,
      measuredInitialCleanup.datasets,
      measuredInitialCleanup.aliases,
      measuredInitialCleanup.cacheDocuments,
    ],
    [109614, 9052, 6164, 5025],
  );
  assert.equal(measuredInitialCleanup.perPoolCalibration, null);
  const row = measurement({
    bytes: String(measuredInitialCleanup.databaseBytes),
    capacity_pools: undefined,
    clone_row_bytes: undefined,
    index_row_bytes: undefined,
  });
  await assert.rejects(
    assertPublicationBudget(
      { query: async () => ({ rows: [row] }) },
      { enabled: true },
      'active',
      [],
    ),
    { code: 'SERVICE_UNAVAILABLE' },
  );
});
test('complete current semantic facts missing from legacy cache are included before publication admission', async () => {
  let metaFetched = false,
    semanticOffset = 0,
    readRows = 0;
  const calls = [];
  const c = {
    query: async (sql) => {
      calls.push(sql);
      if (sql.includes('pg_database_size'))
        return { rows: [measurement({ capacity_pools: cyclePools() })] };
      if (sql.startsWith('DECLARE capacity_metadata')) {
        metaFetched = false;
        return { rows: [] };
      }
      if (sql.startsWith('FETCH FORWARD 100 FROM capacity_metadata')) {
        if (metaFetched) return { rows: [] };
        metaFetched = true;
        return {
          rows: [
            {
              key: 'profile:driver:current-only',
              schema_name: 'Profile',
              coverage: 'complete',
              verification: 'source-only',
              evidence_id: 'fixture',
              metadata: {},
              record_count: 8500,
              too_large: false,
            },
          ],
        };
      }
      if (sql.startsWith('FETCH FORWARD 100 FROM capacity_semantic')) {
        const length = Math.min(100, 8500 - semanticOffset);
        const rows = Array.from({ length }, (_, i) => ({
          dataset_key: 'profile:driver:current-only',
          payload: {
            id: 'driver:' + String(semanticOffset + i),
            kind: 'driver',
            name: 'Synthetic current driver',
          },
        }));
        semanticOffset += length;
        readRows += length;
        return { rows };
      }
      return { rows: [] };
    },
  };
  await assert.rejects(
    assertPublicationBudget(c, { enabled: true }, 'active', [
      { key: 'standings:unrelated', schema: 'Standing', coverage: 'partial', items: [] },
    ]),
    { code: 'SERVICE_UNAVAILABLE' },
  );
  assert.equal(readRows, 8500);
  assert.ok(calls.includes('CLOSE capacity_semantic'));
  assert.ok(calls.includes('CLOSE capacity_metadata'));
});

test('projection closes its cursor when semantic build limit is exceeded; it never truncates to8000', async () => {
  const { projectedIndexDocuments } = await import('../src/questions/index-source.js');
  const calls = [];
  let metadata = false,
    offset = 0;
  const client = {
    query: async (sql) => {
      calls.push(sql);
      if (sql.startsWith('FETCH FORWARD 100 FROM capacity_metadata')) {
        if (metadata) return { rows: [] };
        metadata = true;
        return {
          rows: [
            {
              key: 'profile:driver:all',
              schema_name: 'Profile',
              metadata: {},
              record_count: 10001,
              too_large: false,
            },
          ],
        };
      }
      if (sql.startsWith('FETCH FORWARD 100 FROM capacity_semantic')) {
        const rows = Array.from({ length: Math.min(100, 10001 - offset) }, (_, i) => ({
          dataset_key: 'profile:driver:all',
          payload: { id: 'driver:' + String(offset + i) },
        }));
        offset += rows.length;
        return { rows };
      }
      return { rows: [] };
    },
  };
  await assert.rejects(
    projectedIndexDocuments(client, 'current'),
    (error) => error.code === 'SERVICE_UNAVAILABLE' && /semantic limit/.test(error.message),
  );
  assert.equal(offset, 10001);
  assert.ok(calls.includes('CLOSE capacity_semantic'));
  assert.ok(calls.includes('CLOSE capacity_metadata'));
});
test('oversized source metadata fails explicitly and closes without reading semantic payloads', async () => {
  const { projectedIndexDocuments } = await import('../src/questions/index-source.js');
  const calls = [];
  const client = {
    query: async (sql) => {
      calls.push(sql);
      if (sql.startsWith('FETCH')) return { rows: [{ key: 'profile:x', too_large: true }] };
      return { rows: [] };
    },
  };
  await assert.rejects(projectedIndexDocuments(client, 'current'), { code: 'SERVICE_UNAVAILABLE' });
  assert.ok(calls.includes('CLOSE capacity_metadata'));
  assert.ok(!calls.some((sql) => sql.startsWith('DECLARE capacity_semantic')));
});
