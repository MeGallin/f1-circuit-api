import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, readdir, lstat, realpath } from 'node:fs/promises';
import { join, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';

export const TABLES = Object.freeze([
  'publications',
  'current_publication',
  'datasets',
  'normalized_records',
  'entity_aliases',
  'source_observations',
  'sync_runs',
  'archive_batches',
  'archive_steps',
  'archive_activation_holds',
  'publication_dataset_refs',
  'enrichment_workspace',
  'question_documents',
  'question_index_manifests',
  'schema_migrations',
]);
const RAW_BUDGET = 20 * 1024 * 1024;
const COMPRESSED_LIMIT = 40 * 1024 * 1024;
const ROW_LIMIT = 1024 * 1024;
const PROJECT = fileURLToPath(new URL('../../', import.meta.url));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fail = (message) => {
  throw new Error(message);
};
const tableName = (name) => (TABLES.includes(name) ? '"' + name + '"' : fail('Unknown table'));
const safeName = (name) =>
  typeof name === 'string' &&
  /^(\w+--part[0-9]{6}\.jsonl\.gz|sql-[0-9]{4}\.sql|raw-[0-9]{6}\.gz)$/.test(name);
const countEqual = (a, b) =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

async function boundedRead(path, limit) {
  const info = await lstat(path);
  if (!info.isFile() || info.size > limit) fail('File size limit');
  const bytes = await readFile(path);
  if (bytes.length > limit) fail('File size limit');
  return bytes;
}
async function atomicJson(directory, name, value) {
  const temporary = join(directory, name + '.tmp');
  const json = JSON.stringify(value, null, 2) + '\n';
  if (Buffer.byteLength(json) > 16 * 1024 * 1024) fail('Manifest size limit');
  await writeFile(temporary, json, { flag: 'wx' });
  await rename(temporary, join(directory, name));
}
function normalizeRecord(record) {
  tableName(record.table);
  const json = record.json ?? JSON.stringify(record.row);
  if (typeof json !== 'string' || Buffer.byteLength(json) > ROW_LIMIT)
    fail('single row exceeds limit');
  const row = JSON.parse(json);
  if (!row || Array.isArray(row) || typeof row !== 'object') fail('Invalid row');
  return { table: record.table, json, row };
}
function validateForeignKeys(schema) {
  for (const fk of schema.foreignKeys ?? []) {
    tableName(fk.table);
    tableName(fk.targetTable);
    if (
      !Array.isArray(fk.columns) ||
      !fk.columns.length ||
      fk.columns.length !== fk.targetColumns?.length ||
      ![...fk.columns, ...fk.targetColumns].every(
        (c) => typeof c === 'string' && /^[a-z_][a-z0-9_]*$/.test(c),
      ) ||
      !['s', 'f'].includes(fk.matchType)
    )
      fail('Unsupported foreign key metadata');
  }
}
function keyValue(row, columns) {
  const values = columns.map((column) => {
    if (!Object.hasOwn(row, column)) fail('Missing foreign key column');
    const value = row[column];
    if (value !== null && typeof value !== 'string' && typeof value !== 'number')
      fail('Unsupported foreign key type');
    if (typeof value === 'number' && !Number.isSafeInteger(value))
      fail('Unsafe numeric foreign key');
    return value;
  });
  const key = JSON.stringify(values);
  if (Buffer.byteLength(key) > 4096) fail('key budget exceeded');
  return { key, nulls: values.filter((value) => value === null).length };
}
function closureIndex(schema, maxKeys) {
  validateForeignKeys(schema);
  const indexes = new Map();
  let entries = 0,
    bytes = 0;
  for (const fk of schema.foreignKeys ?? []) {
    const id = JSON.stringify([fk.targetTable, fk.targetColumns]);
    if (!indexes.has(id))
      indexes.set(id, { table: fk.targetTable, columns: fk.targetColumns, keys: new Set() });
  }
  return {
    add(record) {
      for (const index of indexes.values()) {
        if (index.table !== record.table) continue;
        const { key, nulls } = keyValue(record.row, index.columns);
        if (nulls || index.keys.has(key)) continue;
        entries++;
        bytes += Buffer.byteLength(key);
        if (entries > maxKeys || bytes > 128 * 1024 * 1024) fail('key budget exceeded');
        index.keys.add(key);
      }
    },
    check(record) {
      for (const fk of schema.foreignKeys ?? []) {
        if (fk.table !== record.table) continue;
        const { key, nulls } = keyValue(record.row, fk.columns);
        if (nulls) {
          if (fk.matchType === 'f' && nulls !== fk.columns.length)
            fail('foreign key MATCH FULL null violation');
          continue;
        }
        if (!indexes.get(JSON.stringify([fk.targetTable, fk.targetColumns])).keys.has(key))
          fail('foreign key closure failed');
      }
    },
    size: () => entries,
  };
}

/** Logical JSON-text archive. Directory must not exist. No connection or remote writes. */
export async function writeArchive({
  directory,
  records,
  schema,
  rawBudget = RAW_BUDGET,
  snapshot = {},
  expectedCounts,
  prepare,
  onRecord,
  finalize,
}) {
  if (!Number.isSafeInteger(rawBudget) || rawBudget < 1 || rawBudget > RAW_BUDGET)
    fail('Invalid raw budget');
  validateForeignKeys(schema);
  await mkdir(directory);
  const manifest = {
    format: 'f1-logical-json-text-v1',
    complete: false,
    snapshot,
    schema,
    schemaSha256: sha(JSON.stringify(schema)),
    runtime: { node: process.version, zlib: process.versions.zlib },
    storage: {
      bucket: 'f1-retention-archives',
      prefix: '2026-11-30',
      private: true,
      layout: 'flat',
      uploadOrder: 'all-listed-payload-files-then-manifest.json',
    },
    limits: { rawBudget, rowBytes: ROW_LIMIT, compressedBytes: COMPRESSED_LIMIT, maxKeys: 1000000 },
    counts: {},
    tableHashes: {},
    parts: [],
    files: [],
    recoveryBlockers: [],
    validation: { fullSqlRestore: false, typeConversion: false },
  };
  const hashes = new Map();
  let pending = [],
    pendingBytes = 0,
    pendingRows = 0,
    pendingTable;
  async function flush() {
    if (!pendingRows) return;
    if (manifest.parts.length >= 10000) fail('Part inventory limit');
    const raw = Buffer.concat(pending, pendingBytes);
    const compressed = gzipSync(raw);
    if (compressed.length >= COMPRESSED_LIMIT) fail('Compressed part limit');
    const name =
      pendingTable + '--part' + String(manifest.parts.length + 1).padStart(6, '0') + '.jsonl.gz';
    await writeFile(join(directory, name), compressed, { flag: 'wx' });
    manifest.parts.push({
      name,
      table: pendingTable,
      rows: pendingRows,
      compressedBytes: compressed.length,
      uncompressedBytes: raw.length,
      compressedSha256: sha(compressed),
      uncompressedSha256: sha(raw),
    });
    pending = [];
    pendingBytes = 0;
    pendingRows = 0;
  }
  for await (const input of records) {
    const record = normalizeRecord(input);
    const line = Buffer.from(JSON.stringify({ table: record.table, json: record.json }) + '\n');
    if (line.length > rawBudget) fail('single row exceeds chunk budget');
    if (pendingTable !== record.table || pendingBytes + line.length > rawBudget) await flush();
    pendingTable = record.table;
    pending.push(line);
    pendingBytes += line.length;
    pendingRows++;
    manifest.counts[record.table] = (manifest.counts[record.table] ?? 0) + 1;
    if (!hashes.has(record.table)) hashes.set(record.table, createHash('sha256'));
    hashes.get(record.table).update(record.json).update('\n');
    if (onRecord) await onRecord(record, manifest);
  }
  await flush();
  if (!manifest.parts.length) fail('empty archive');
  for (const [table, hash] of hashes) manifest.tableHashes[table] = hash.digest('hex');
  if (expectedCounts) {
    for (const table of TABLES) manifest.counts[table] ??= 0;
    if (!countEqual(manifest.counts, expectedCounts)) fail('Snapshot row count mismatch');
  }
  if (prepare) await prepare(manifest);
  // Readback uses the same independent validator as the offline CLI, before publishing the marker.
  const result = await verifyArchive(directory, { manifest, onRecord: manifest._typeCheck });
  delete manifest._typeCheck;
  manifest.validation = { ...manifest.validation, ...result, fullSqlRestore: false };
  if (finalize) await finalize(manifest);
  manifest.complete = true;
  await atomicJson(directory, 'manifest.json', manifest);
  return manifest;
}

async function* readParts(directory, manifest) {
  const seen = new Set();
  for (const part of manifest.parts) {
    tableName(part.table);
    if (!safeName(part.name) || !part.name.startsWith(part.table + '--part') || seen.has(part.name))
      fail('Invalid part name');
    seen.add(part.name);
    const compressed = await boundedRead(join(directory, part.name), COMPRESSED_LIMIT - 1);
    if (compressed.length !== part.compressedBytes || sha(compressed) !== part.compressedSha256)
      fail('Compressed checksum mismatch');
    const raw = gunzipSync(compressed, { maxOutputLength: RAW_BUDGET });
    if (
      raw.length !== part.uncompressedBytes ||
      raw.length > manifest.limits.rawBudget ||
      sha(raw) !== part.uncompressedSha256
    )
      fail('Uncompressed checksum mismatch');
    if (raw.at(-1) !== 10) fail('Partial JSONL');
    let start = 0,
      rows = 0;
    for (let end = 0; end < raw.length; end++) {
      if (raw[end] !== 10) continue;
      const envelope = JSON.parse(raw.subarray(start, end).toString('utf8'));
      if (envelope.table !== part.table) fail('Part table mismatch');
      if (end - start > 2 * ROW_LIMIT + 100) fail('single row envelope limit');
      yield normalizeRecord(envelope);
      rows++;
      start = end + 1;
    }
    if (rows !== part.rows) fail('Part row count mismatch');
  }
}

/** Offline, bounded gzip readback, table hashes/counts and discovered FK closure. */
export async function verifyArchive(directory, options = {}) {
  const internal = options.manifest;
  const manifest =
    internal ??
    JSON.parse(
      (await boundedRead(join(directory, 'manifest.json'), 16 * 1024 * 1024)).toString('utf8'),
    );
  if (
    (!internal && manifest.complete !== true) ||
    manifest.format !== 'f1-logical-json-text-v1' ||
    !manifest.parts?.length ||
    manifest.parts.length > 10000
  )
    fail('Archive not complete');
  if (
    !Number.isSafeInteger(manifest.limits?.rawBudget) ||
    manifest.limits.rawBudget < 1 ||
    manifest.limits.rawBudget > RAW_BUDGET
  )
    fail('Invalid archive limits');
  if (sha(JSON.stringify(manifest.schema)) !== manifest.schemaSha256)
    fail('Schema checksum mismatch');
  const counts = {},
    hashes = new Map();
  const closure = closureIndex(manifest.schema, options.maxKeys ?? 1000000);
  let verifiedRows = 0;
  for await (const record of readParts(directory, manifest)) {
    closure.add(record);
    if (
      record.table === 'current_publication' &&
      manifest.snapshot.current_publication &&
      (record.row.singleton !== 1 ||
        record.row.publication_id !== manifest.snapshot.current_publication)
    )
      fail('Pinned current publication mismatch');
    counts[record.table] = (counts[record.table] ?? 0) + 1;
    if (!hashes.has(record.table)) hashes.set(record.table, createHash('sha256'));
    hashes.get(record.table).update(record.json).update('\n');
    verifiedRows++;
    if (options.onRecord) await options.onRecord(record);
  }
  for (const table of Object.keys(manifest.counts)) counts[table] ??= 0;
  if (!verifiedRows || !countEqual(counts, manifest.counts)) fail('Table row count mismatch');
  const tableHashes = Object.fromEntries(
    [...hashes].map(([table, hash]) => [table, hash.digest('hex')]),
  );
  if (!countEqual(tableHashes, manifest.tableHashes)) fail('Table stream checksum mismatch');
  for await (const record of readParts(directory, manifest)) closure.check(record);
  for (const file of manifest.files) {
    if (!safeName(file.name) || file.name.includes('--part')) fail('Invalid ancillary file name');
    const bytes = await boundedRead(join(directory, file.name), COMPRESSED_LIMIT - 1);
    if (bytes.length !== file.bytes || sha(bytes) !== file.sha256)
      fail('Ancillary checksum mismatch');
  }
  return { verifiedRows, foreignKeyClosure: true, indexedKeys: closure.size(), gzipReadback: true };
}

const COLUMNS_SQL = `SELECT c.relname AS table, a.attname AS name, a.attnum AS ordinal,
  format_type(a.atttypid,a.atttypmod) AS type, a.attnotnull AS not_null,
  a.attgenerated AS generated, a.attidentity AS identity,
  pg_get_expr(d.adbin,d.adrelid) AS default_expression
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
  LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
  WHERE n.nspname='public' AND c.relkind IN ('r','p')`;
const CONSTRAINTS_SQL = `SELECT c.conname AS name, t.relname AS table, c.contype AS kind,
  c.convalidated AS validated, c.confmatchtype AS "matchType", rn.nspname AS "targetSchema",
  rt.relname AS "targetTable", pg_get_constraintdef(c.oid,true) AS definition,
  ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(num,ord)
    JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.num ORDER BY k.ord) AS columns,
  ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(num,ord)
    JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.num ORDER BY k.ord) AS "targetColumns"
  FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid
  JOIN pg_namespace n ON n.oid=t.relnamespace
  LEFT JOIN pg_class rt ON rt.oid=c.confrelid LEFT JOIN pg_namespace rn ON rn.oid=rt.relnamespace
  WHERE n.nspname='public'`;

async function appendFile(directory, manifest, name, bytes, details) {
  if (bytes.length >= COMPRESSED_LIMIT) fail('Ancillary file limit');
  await writeFile(join(directory, name), bytes, { flag: 'wx' });
  manifest.files.push({ name, bytes: bytes.length, sha256: sha(bytes), ...details });
}
async function prepareMigrations(directory, manifest, ledger) {
  const migrationRoot = join(PROJECT, 'supabase/migrations');
  const names = (await readdir(migrationRoot)).filter((name) => name.endsWith('.sql')).sort();
  manifest.migrations = {
    ledger,
    localFiles: names,
    missing: ledger.filter((name) => !names.includes(name)),
  };
  for (const name of manifest.migrations.missing)
    manifest.recoveryBlockers.push({ kind: 'missing-migration-sql', migration: name });
  for (const [index, name] of names.entries()) {
    await appendFile(
      directory,
      manifest,
      'sql-' + String(index + 1).padStart(4, '0') + '.sql',
      await boundedRead(join(migrationRoot, name), 2 * 1024 * 1024),
      {
        kind: 'migration-sql',
        source: 'supabase/migrations/' + name,
        applied: ledger.includes(name),
      },
    );
  }
}
async function inventoryRaw(record, manifest, directory, rawRoot, seen) {
  if (record.table !== 'source_observations' || record.row.payload?.storage !== 'external-gzip')
    return;
  const descriptor = record.row.payload;
  const identity = JSON.stringify([descriptor.checksum, descriptor.uncompressedBytes]);
  if (seen.has(descriptor.key)) {
    if (seen.get(descriptor.key) !== identity) fail('Conflicting raw descriptor');
    return;
  }
  if (seen.size >= 10000) fail('Raw inventory limit');
  seen.set(descriptor.key, identity);
  const item = {
    key: descriptor.key,
    checksum: descriptor.checksum,
    status: 'unresolved',
    sourcePath: '.cache/openf1-raw/' + descriptor.key,
    resolved: false,
  };
  manifest.rawObjects ??= [];
  manifest.rawObjects.push(item);
  if (
    !/^[a-f0-9]{64}\.json\.gz$/.test(descriptor.key) ||
    descriptor.key !== descriptor.checksum + '.json.gz'
  ) {
    manifest.recoveryBlockers.push({
      kind: 'invalid-raw-descriptor',
      index: manifest.rawObjects.length - 1,
    });
    return;
  }
  try {
    const root = await realpath(rawRoot);
    const path = await realpath(join(root, descriptor.key));
    const rel = relative(root, path);
    if (rel.startsWith('..') || isAbsolute(rel)) fail('Raw path escape');
    item.resolved = true;
    const compressed = await boundedRead(path, RAW_BUDGET);
    const raw = gunzipSync(compressed, { maxOutputLength: RAW_BUDGET });
    if (sha(raw) !== descriptor.checksum || raw.length !== descriptor.uncompressedBytes)
      fail('Raw checksum mismatch');
    const name = 'raw-' + String(manifest.rawObjects.length).padStart(6, '0') + '.gz';
    await appendFile(directory, manifest, name, compressed, {
      kind: 'external-raw',
      key: descriptor.key,
    });
    item.status = 'copied';
    item.file = name;
  } catch {
    manifest.recoveryBlockers.push({
      kind: 'raw-cache-unresolved',
      index: manifest.rawObjects.length - 1,
    });
  }
}

function typeChecker(client) {
  let table,
    batch = [],
    bytes = 0,
    count = 0;
  async function flush() {
    if (!batch.length) return;
    const result = await client.query(
      'SELECT count(*)::text AS count FROM jsonb_populate_recordset(NULL::public.' +
        tableName(table) +
        ',$1::jsonb)',
      ['[' + batch.join(',') + ']'],
    );
    if (Number(result.rows[0].count) !== batch.length) fail('Type validation count mismatch');
    count += batch.length;
    batch = [];
    bytes = 0;
  }
  return {
    async record(record) {
      const size = Buffer.byteLength(record.json);
      if (table !== record.table || batch.length >= 100 || bytes + size > ROW_LIMIT) await flush();
      table = record.table;
      batch.push(record.json);
      bytes += size;
    },
    async finish() {
      await flush();
      return count;
    },
  };
}

/** One pinned READ ONLY snapshot; owned client released, pool belongs to caller. */
export async function exportDatabaseArchive(pool, directory) {
  const client = await pool.connect();
  let begun = false,
    discard;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    begun = true;
    await client.query("SET LOCAL statement_timeout = '120s'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '300s'");
    await client.query('SET LOCAL row_security = off');
    const snapshot = (
      await client.query(`SELECT transaction_timestamp()::text AS clock,
      txid_current_snapshot()::text AS snapshot, version() AS version,
      current_setting('server_version_num') AS server_version_num,
      (SELECT publication_id FROM public.current_publication WHERE singleton=1) AS current_publication`)
    ).rows[0];
    if (!snapshot?.current_publication) fail('Missing pinned current publication');
    const tables = (
      await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public'")
    ).rows.map((row) => row.tablename);
    if (tables.length !== TABLES.length || tables.some((table) => !TABLES.includes(table)))
      fail('Unexpected public table inventory');
    const columns = (await client.query(COLUMNS_SQL)).rows;
    const constraints = (await client.query(CONSTRAINTS_SQL)).rows;
    const foreignKeys = constraints.filter((row) => row.kind === 'f');
    if (foreignKeys.some((fk) => fk.targetSchema !== 'public'))
      fail('Foreign key outside public archive');
    const indexes = (
      await client.query(
        "SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='public'",
      )
    ).rows;
    const extensions = (await client.query('SELECT extname,extversion FROM pg_extension')).rows;
    const schema = { columns, constraints, foreignKeys, indexes, extensions };
    validateForeignKeys(schema);
    const ledger = (await client.query('SELECT name FROM public.schema_migrations')).rows.map(
      (row) => row.name,
    );
    const expectedCounts = {};
    for (const table of TABLES) {
      const value = (
        await client.query('SELECT count(*)::text AS count FROM public.' + tableName(table))
      ).rows[0].count;
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
        fail('Invalid snapshot count');
      expectedCounts[table] = Number(value);
    }
    const typeCheck = typeChecker(client);
    const rawSeen = new Map();
    async function* records() {
      for (const table of TABLES) {
        // No sort, aggregation, COPY, extension install, or updatable cursor.
        await client.query(
          'DECLARE retention_export NO SCROLL CURSOR WITHOUT HOLD FOR SELECT CASE WHEN octet_length(row_to_json(t)::text) <= ' +
            ROW_LIMIT +
            ' THEN row_to_json(t)::text ELSE NULL END AS json FROM public.' +
            tableName(table) +
            ' t',
        );
        while (true) {
          const batch = (await client.query('FETCH FORWARD 100 FROM retention_export')).rows;
          if (!batch.length) break;
          for (const row of batch) {
            if (row.json === null) fail('single row exceeds export limit');
            yield { table, json: row.json };
          }
        }
        await client.query('CLOSE retention_export');
      }
    }
    const manifest = await writeArchive({
      directory,
      records: records(),
      schema,
      snapshot,
      expectedCounts,
      onRecord: (record, manifest) =>
        inventoryRaw(record, manifest, directory, join(PROJECT, '.cache/openf1-raw'), rawSeen),
      prepare: async (manifest) => {
        manifest.rawInventory = {
          field: 'source_observations.payload',
          storage: 'external-gzip',
          resolver: '.cache/openf1-raw/<content-sha256>.json.gz',
          fullFilesystemBackup: false,
        };
        await prepareMigrations(directory, manifest, ledger);
        manifest.sourceFiles = [];
        for (const source of [
          'src/services/retention-archive.js',
          'scripts/export-retention-archive.js',
          'tests/retention-archive.test.js',
          'docs/backend/architecture.json',
        ]) {
          manifest.sourceFiles.push({
            source,
            sha256: sha(await boundedRead(join(PROJECT, source), 3 * 1024 * 1024)),
          });
        }
        manifest._typeCheck = typeCheck.record;
      },
      finalize: async (manifest) => {
        manifest.validation.typeConvertedRows = await typeCheck.finish();
        manifest.validation.typeConversion = true;
        manifest.knownRecoveryInputsPresent = manifest.recoveryBlockers.length === 0;
        await client.query('ROLLBACK');
        begun = false;
      },
    });
    return manifest;
  } catch (error) {
    if (begun) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        discard = rollbackError;
      }
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
