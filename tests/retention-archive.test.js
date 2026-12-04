import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import {
  writeArchive,
  verifyArchive,
  exportDatabaseArchive,
  TABLES,
} from '../src/services/retention-archive.js';

const schema = {
  foreignKeys: [
    {
      table: 'datasets',
      columns: ['publication_id'],
      targetTable: 'publications',
      targetColumns: ['id'],
      matchType: 's',
    },
    {
      table: 'normalized_records',
      columns: ['publication_id', 'dataset_key'],
      targetTable: 'datasets',
      targetColumns: ['publication_id', 'key'],
      matchType: 's',
    },
  ],
};
const rows = [
  { table: 'publications', row: { id: 'p' } },
  { table: 'datasets', row: { publication_id: 'p', key: 'events:2000', nullable: null } },
  {
    table: 'normalized_records',
    json: '{"publication_id":"p","dataset_key":"events:2000","id":"r","payload":{"large":9007199254740993}}',
  },
  {
    table: 'question_documents',
    row: { publication_id: 'p', document_id: 'd', embedding: '[1,0,0]' },
  },
];
async function temporary(run) {
  const root = await mkdtemp(join(tmpdir(), 'f1-archive-test-'));
  try {
    await run(join(root, 'archive'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
test('exact JSON text, nulls, vectors, gzip checksums and counts survive bounded chunks', () =>
  temporary(async (directory) => {
    const manifest = await writeArchive({ directory, records: rows, schema, rawBudget: 230 });
    assert.ok(manifest.parts.length > 1);
    assert.ok(manifest.parts.every((p) => p.uncompressedBytes <= 230));
    const seen = [];
    const result = await verifyArchive(directory, {
      onRecord: async (record) => seen.push(record),
    });
    assert.equal(result.verifiedRows, 4);
    assert.equal(seen[2].json, rows[2].json);
    assert.equal(JSON.parse(seen[1].json).nullable, null);
    assert.equal(JSON.parse(seen[3].json).embedding, '[1,0,0]');
  }));
test('tampered compressed bytes and traversal names are rejected', () =>
  temporary(async (directory) => {
    const manifest = await writeArchive({ directory, records: rows, schema });
    await writeFile(join(directory, manifest.parts[0].name), 'tampered');
    await assert.rejects(verifyArchive(directory), /checksum/);
    manifest.parts[0].name = '../escape.gz';
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest));
    await assert.rejects(verifyArchive(directory), /part name/);
  }));
test('orphan, empty stream, oversized row and existing directory cannot pass completion', async () => {
  for (const [records, options, expected] of [
    [rows.slice(1), {}, /foreign key/],
    [[], {}, /empty/],
    [rows, { rawBudget: 40 }, /single row/],
  ]) {
    await temporary(async (directory) => {
      await assert.rejects(writeArchive({ directory, records, schema, ...options }), expected);
      await assert.rejects(readFile(join(directory, 'manifest.json')), { code: 'ENOENT' });
      await assert.rejects(writeArchive({ directory, records: rows, schema }), { code: 'EEXIST' });
    });
  }
});
test('full gzip readback detects dishonest counts, partial marker and key memory ceiling', () =>
  temporary(async (directory) => {
    const manifest = await writeArchive({ directory, records: rows, schema });
    await assert.rejects(verifyArchive(directory, { maxKeys: 1 }), /key budget/);
    manifest.counts.datasets = 2;
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest));
    await assert.rejects(verifyArchive(directory), /count/);
    manifest.complete = false;
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest));
    await assert.rejects(verifyArchive(directory), /complete/);
  }));
test('export failure rolls back and releases; rollback failure discards connection', async () => {
  for (const rollbackFails of [false, true]) {
    const queries = [];
    let discarded;
    const client = {
      query: async (sql) => {
        queries.push(sql);
        if (sql.startsWith('SELECT')) throw new Error('synthetic');
        if (sql === 'ROLLBACK' && rollbackFails) throw new Error('rollback');
        return { rows: [] };
      },
      release: (error) => {
        discarded = error;
        queries.push('release');
      },
    };
    await assert.rejects(
      exportDatabaseArchive({ connect: async () => client }, 'unused'),
      /synthetic/,
    );
    assert.equal(queries[0], 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    assert.ok(queries.includes('ROLLBACK'));
    assert.equal(queries.at(-1), 'release');
    assert.equal(Boolean(discarded), rollbackFails);
  }
});

function mockDatabase({
  failTypes = false,
  extraTable = false,
  badFk = false,
  missingRaw = false,
} = {}) {
  const queries = [];
  const data = Object.fromEntries(TABLES.map((table) => [table, []]));
  for (const record of rows)
    data[record.table].push(JSON.parse(record.json ?? JSON.stringify(record.row)));
  data.current_publication.push({ singleton: 1, publication_id: 'p' });
  data.schema_migrations.push({
    name: '007_missing_test_only.sql',
    applied_at: '2026-11-30T00:00:00Z',
  });
  if (missingRaw)
    data.source_observations.push({
      id: 'raw',
      payload: {
        storage: 'external-gzip',
        key: 'a'.repeat(64) + '.json.gz',
        checksum: 'a'.repeat(64),
        uncompressedBytes: 2,
      },
    });
  let cursorTable, fetched;
  const client = {
    async query(sql, params) {
      queries.push(sql);
      if (sql.includes('transaction_timestamp()'))
        return { rows: [{ current_publication: 'p', clock: 'fixture', version: 'fixture' }] };
      if (sql.includes('FROM pg_tables'))
        return {
          rows: [...TABLES, ...(extraTable ? ['unknown_table'] : [])].map((tablename) => ({
            tablename,
          })),
        };
      if (sql.includes('FROM pg_constraint'))
        return {
          rows: schema.foreignKeys.map((fk) => ({
            ...fk,
            columns: pg.types.getTypeParser(
              sql.includes('SELECT a.attname::text FROM unnest(c.conkey)') ? 1009 : 1003,
            )('{' + fk.columns.join(',') + '}'),
            targetColumns: pg.types.getTypeParser(
              sql.includes('SELECT a.attname::text FROM unnest(c.confkey)') ? 1009 : 1003,
            )('{' + fk.targetColumns.join(',') + '}'),
            kind: 'f',
            targetSchema: badFk ? 'private' : 'public',
          })),
        };
      if (sql === 'SELECT name FROM public.schema_migrations')
        return { rows: data.schema_migrations };
      if (sql.includes('jsonb_populate_recordset')) {
        if (failTypes) throw new Error('type conversion fixture');
        return { rows: [{ count: String(JSON.parse(params[0]).length) }] };
      }
      if (sql.startsWith('SELECT count(*)'))
        return { rows: [{ count: String(data[sql.match(/public\."([a-z_]+)"/)[1]].length) }] };
      if (sql.startsWith('DECLARE')) {
        cursorTable = sql.match(/public\."([a-z_]+)"/)[1];
        fetched = false;
      }
      if (sql.startsWith('FETCH')) {
        if (fetched) return { rows: [] };
        fetched = true;
        return { rows: data[cursorTable].map((row) => ({ json: JSON.stringify(row) })) };
      }
      return { rows: [] };
    },
    release() {
      queries.push('release');
    },
  };
  return { pool: { connect: async () => client }, queries };
}

test('full mocked snapshot uses bounded read cursors and read-only type conversion; missing SQL/raw remain blockers', () =>
  temporary(async (directory) => {
    const { pool, queries } = mockDatabase({ missingRaw: true });
    const manifest = await exportDatabaseArchive(pool, directory);
    assert.equal(manifest.complete, true);
    assert.equal(manifest.validation.typeConvertedRows, 7);
    assert.equal(manifest.validation.typeConversion, true);
    assert.equal(manifest.knownRecoveryInputsPresent, false);
    assert.ok(manifest.recoveryBlockers.some((item) => item.kind === 'missing-migration-sql'));
    assert.ok(manifest.recoveryBlockers.some((item) => item.kind === 'raw-cache-unresolved'));
    assert.equal(manifest.files.filter((file) => file.kind === 'migration-sql').length, 7);
    assert.equal((await verifyArchive(directory)).verifiedRows, 7);
    assert.ok(
      queries
        .filter((sql) => sql.startsWith('DECLARE'))
        .every((sql) => sql.includes('NO SCROLL CURSOR WITHOUT HOLD') && !sql.includes('ORDER BY')),
    );
    assert.ok(
      queries
        .filter((sql) => sql.startsWith('FETCH'))
        .every((sql) => sql === 'FETCH FORWARD 100 FROM retention_export'),
    );
    assert.ok(queries.includes('SET LOCAL row_security = off'));
    assert.ok(queries.some((sql) => sql.includes('jsonb_populate_recordset')));
    assert.ok(!queries.some((sql) => /^(INSERT|UPDATE|DELETE|CREATE|COPY|COMMIT)/.test(sql)));
    assert.equal(queries.at(-2), 'ROLLBACK');
    assert.equal(queries.at(-1), 'release');
  }));

test('late type failure never publishes manifest; unknown table or cross-schema FK fails closed', async () => {
  for (const [options, expected] of [
    [{ failTypes: true }, /type conversion fixture/],
    [{ extraTable: true }, /inventory/],
    [{ badFk: true }, /outside public/],
  ]) {
    await temporary(async (directory) => {
      const { pool, queries } = mockDatabase(options);
      await assert.rejects(exportDatabaseArchive(pool, directory), expected);
      await assert.rejects(readFile(join(directory, 'manifest.json')), { code: 'ENOENT' });
      assert.ok(queries.includes('ROLLBACK'));
      assert.equal(queries.at(-1), 'release');
    });
  }
});
