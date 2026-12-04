import { ApiError } from '../errors/api-error.js';
import { projectedIndexDocuments } from '../questions/index-source.js';
import { reusableIndexVectorBytes } from '../questions/index-delta.js';
export { projectedIndexDocuments } from '../questions/index-source.js';

export const PUBLICATION_STEADY_LIMIT_BYTES = 450000000;
export const PUBLICATION_HARD_LIMIT_BYTES = 500000000;
const SAFETY_RESERVE_BYTES = 16000000;
const MINIMUM_INDEX_RESERVE_BYTES = 16000000;
const unavailable = (
  message = 'Publication cycle storage budget exhausted; reviewed maintenance is required.',
) => new ApiError(503, 'SERVICE_UNAVAILABLE', message);
const validBytes = (value) => Number.isSafeInteger(value) && value >= 0;
const FACT_TABLES = ['normalized_records', 'datasets', 'entity_aliases'];

const FACT_COLUMNS = {
  normalized_records: ['publication_id', 'dataset_key', 'id', 'payload'],
  datasets: [
    'publication_id',
    'key',
    'schema_name',
    'coverage',
    'verification',
    'evidence_id',
    'metadata',
  ],
  entity_aliases: ['publication_id', 'alias', 'canonical_id'],
};
const CACHE_COLUMNS = [
  'publication_id',
  'document_id',
  'entity_type',
  'entity_id',
  'dataset_key',
  'title',
  'content',
  'search_text',
  'metadata',
  'embedding',
  'content_hash',
  'embedding_model',
];
/** PG17 default 8KiB TOAST estimate. Composite widths include external values:
 * replace selected out-of-line values by18-byte pointers before budgeting heap.
 * Page/chunk/tuple padding is conservative; unsupported storage settings refuse. */
const storageEstimate = (alias, columns) => `CROSS JOIN LATERAL (
  SELECT GREATEST(pg_column_size(${alias})-COALESCE(sum(GREATEST(nbytes-18,0))
      FILTER(WHERE pg_column_size(${alias})-prior_bytes>2032),0),24)+64 AS heap_bytes,
    COALESCE(sum(pages+CASE WHEN mod(nbytes,1996)>0 AND
      (floor(nbytes/1996.0)-(pages-1)*3)*2068+ceil((mod(nbytes,1996)+64)/8.0)*8+28>8192
      THEN 1 ELSE 0 END) FILTER(WHERE pg_column_size(${alias})-prior_bytes>2032),0)*8192 AS toast_bytes,
    COALESCE(sum(ceil(nbytes/1996.0)*64)
      FILTER(WHERE pg_column_size(${alias})-prior_bytes>2032),0) AS toast_index_bytes
  FROM (
    SELECT nbytes,COALESCE(sum(GREATEST(nbytes-18,0)) OVER
      (ORDER BY nbytes DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS prior_bytes
    FROM unnest(ARRAY[${columns.map((column) => `COALESCE(pg_column_size(${alias}.${column}),0)`).join(',')}]) AS sizes(nbytes)
    WHERE nbytes>18
  ) AS ordered_sizes CROSS JOIN LATERAL (
    SELECT GREATEST(1,ceil(floor(nbytes/1996.0)/3)) AS pages
  ) AS toast_pages
) AS storage`;

const factMeasurements = FACT_TABLES.map(
  (table) => `SELECT '${table}' AS table_name,
  COALESCE(sum(pg_column_size(t)) FILTER(WHERE t.publication_id=s.id),0) AS current_bytes,
  COALESCE(sum(pg_column_size(t)) FILTER(WHERE t.publication_id=s.parent),0) AS parent_bytes,
  COALESCE(sum(pg_column_size(t)) FILTER(WHERE t.publication_id IS DISTINCT FROM s.id
    AND t.publication_id IS DISTINCT FROM s.parent),0) AS other_bytes,
  count(*) FILTER(WHERE t.publication_id=s.id) AS current_rows,
  count(*) FILTER(WHERE t.publication_id=s.parent) AS parent_rows,
  count(*) FILTER(WHERE t.publication_id IS DISTINCT FROM s.id
    AND t.publication_id IS DISTINCT FROM s.parent) AS other_rows,
  count(*) AS total_rows,
  COALESCE(sum(storage.heap_bytes) FILTER(WHERE t.publication_id=s.id),0) AS current_heap,
  COALESCE(sum(storage.heap_bytes) FILTER(WHERE t.publication_id=s.parent),0) AS parent_heap,
  COALESCE(sum(storage.heap_bytes) FILTER(WHERE t.publication_id IS DISTINCT FROM s.id AND t.publication_id IS DISTINCT FROM s.parent),0) AS other_heap,
  COALESCE(sum(storage.toast_bytes) FILTER(WHERE t.publication_id=s.id),0) AS current_toast,
  COALESCE(sum(storage.toast_bytes) FILTER(WHERE t.publication_id=s.parent),0) AS parent_toast,
  COALESCE(sum(storage.toast_bytes) FILTER(WHERE t.publication_id IS DISTINCT FROM s.id AND t.publication_id IS DISTINCT FROM s.parent),0) AS other_toast,
  COALESCE(sum(storage.toast_index_bytes) FILTER(WHERE t.publication_id=s.id),0) AS current_toast_index,
  COALESCE(sum(storage.toast_index_bytes) FILTER(WHERE t.publication_id=s.parent),0) AS parent_toast_index,
  COALESCE(sum(storage.toast_index_bytes) FILTER(WHERE t.publication_id IS DISTINCT FROM s.id AND t.publication_id IS DISTINCT FROM s.parent),0) AS other_toast_index
  FROM public.${table} t CROSS JOIN source s ${storageEstimate('t', FACT_COLUMNS[table])}`,
).join(' UNION ALL ');

const CAPACITY_SQL = `WITH selected AS (
    SELECT COALESCE($1::text,(SELECT publication_id FROM current_publication WHERE singleton=1)) AS id
  ), source AS (
    SELECT s.id,p.provenance->>'retention_parent' AS parent FROM selected s LEFT JOIN publications p ON p.id=s.id
  ), cache AS (
    SELECT m.publication_id FROM question_index_manifests m JOIN publications p ON p.id=m.publication_id
    WHERE m.status='ready' AND m.document_count>0 AND m.embedding_model='text-embedding-3-small'
      AND (SELECT count(*) FROM question_documents q WHERE q.publication_id=m.publication_id)=m.document_count
    ORDER BY p.created_at DESC,p.id LIMIT 1
  ), facts AS (${factMeasurements}), cache_rows AS (
    SELECT COALESCE(sum(pg_column_size(q)) FILTER(WHERE q.publication_id=c.publication_id),0) AS current_bytes,
      count(*) FILTER(WHERE q.publication_id=c.publication_id) AS current_rows,count(*) AS total_rows,
      COALESCE(sum(storage.heap_bytes) FILTER(WHERE q.publication_id=c.publication_id),0) AS current_heap,
      COALESCE(sum(storage.toast_bytes) FILTER(WHERE q.publication_id=c.publication_id),0) AS current_toast,
      COALESCE(sum(storage.toast_index_bytes) FILTER(WHERE q.publication_id=c.publication_id),0) AS current_toast_index
    FROM question_documents q LEFT JOIN cache c ON true ${storageEstimate('q', CACHE_COLUMNS)}
  ), pools AS (
    SELECT f.table_name||'.heap' AS name,'fact' AS family,'heap' AS kind,
      pg_relation_size(('public.'||f.table_name)::regclass) AS allocated_bytes,
      GREATEST(f.current_heap,f.parent_heap) AS copy_bytes,f.other_heap AS permanent_bytes
    FROM facts f
    UNION ALL
    SELECT f.table_name||'.toast','fact','toast',pg_relation_size(t.reltoastrelid),
      GREATEST(f.current_toast,f.parent_toast),f.other_toast
    FROM facts f JOIN pg_class t ON t.oid=('public.'||f.table_name)::regclass WHERE t.reltoastrelid<>0
    UNION ALL
    SELECT i.relname,'fact','index',pg_relation_size(i.oid),
      GREATEST(f.current_toast_index,f.parent_toast_index),f.other_toast_index
    FROM facts f JOIN pg_class t ON t.oid=('public.'||f.table_name)::regclass
      JOIN pg_index x ON x.indrelid=t.reltoastrelid JOIN pg_class i ON i.oid=x.indexrelid
    UNION ALL
    SELECT i.relname,'fact','index',pg_relation_size(i.oid),
      ceil(pg_relation_size(i.oid)::numeric*GREATEST(f.current_rows,f.parent_rows)/GREATEST(f.total_rows,1)),
      ceil(pg_relation_size(i.oid)::numeric*f.other_rows/GREATEST(f.total_rows,1))
    FROM facts f JOIN pg_class t ON t.oid=('public.'||f.table_name)::regclass
      JOIN pg_index x ON x.indrelid=t.oid JOIN pg_class i ON i.oid=x.indexrelid
    UNION ALL
    SELECT 'question_documents.heap','cache','heap',pg_relation_size('public.question_documents'),
      c.current_heap,0 FROM cache_rows c
    UNION ALL
    SELECT 'question_documents.toast','cache','toast',pg_relation_size(t.reltoastrelid),
      c.current_toast,0
    FROM cache_rows c CROSS JOIN pg_class t WHERE t.oid='public.question_documents'::regclass AND t.reltoastrelid<>0
    UNION ALL
    SELECT i.relname,'cache','index',pg_relation_size(i.oid),c.current_toast_index,0
    FROM cache_rows c CROSS JOIN pg_class t JOIN pg_index x ON x.indrelid=t.reltoastrelid
      JOIN pg_class i ON i.oid=x.indexrelid WHERE t.oid='public.question_documents'::regclass
    UNION ALL
    SELECT i.relname,'cache','index',pg_relation_size(i.oid),
      ceil(pg_relation_size(i.oid)::numeric*c.current_rows/GREATEST(c.total_rows,1)),0
    FROM cache_rows c CROSS JOIN pg_index x JOIN pg_class i ON i.oid=x.indexrelid
      WHERE x.indrelid='public.question_documents'::regclass
  )
  SELECT (current_setting('block_size')::int=8192 AND current_setting('server_version_num')::int/10000=17
      AND NOT EXISTS(SELECT 1 FROM pg_class t CROSS JOIN LATERAL unnest(t.reloptions) opt WHERE t.oid IN('public.normalized_records'::regclass,'public.datasets'::regclass,'public.entity_aliases'::regclass,'public.question_documents'::regclass) AND opt LIKE 'toast_tuple_target=%')
      AND NOT EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid IN('public.normalized_records'::regclass,'public.datasets'::regclass,'public.entity_aliases'::regclass,'public.question_documents'::regclass) AND a.attnum>0 AND NOT a.attisdropped AND a.atttypid IN('text'::regtype,'jsonb'::regtype,'tsvector'::regtype,'vector'::regtype) AND a.attstorage NOT IN('x','e'))) AS storage_model_compatible,
    (SELECT id FROM source) AS source_publication_id,
    pg_database_size(current_database())::text AS bytes,
    ((SELECT COALESCE(sum(pg_column_size(t)),0) FROM normalized_records t WHERE publication_id=(SELECT id FROM source))
     +(SELECT COALESCE(sum(pg_column_size(t)),0) FROM datasets t WHERE publication_id=(SELECT id FROM source))
     +(SELECT COALESCE(sum(pg_column_size(t)),0) FROM entity_aliases t WHERE publication_id=(SELECT id FROM source)))::text AS clone_row_bytes,
    (pg_total_relation_size('public.normalized_records')+pg_total_relation_size('public.datasets')
     +pg_total_relation_size('public.entity_aliases'))::text AS fact_allocated_bytes,
    (pg_total_relation_size('public.question_documents')+pg_total_relation_size('public.question_index_manifests'))::text AS index_allocated_bytes,
    (SELECT COALESCE(sum(pg_column_size(q)),0) FROM question_documents q
     WHERE publication_id=(SELECT publication_id FROM cache))::text AS index_row_bytes,
    (SELECT COALESCE(sum(pg_column_size(q)),0) FROM question_documents q
     WHERE publication_id=(SELECT publication_id FROM cache) AND dataset_key=ANY($2::text[]))::text AS replaced_index_row_bytes,
    (SELECT COALESCE(max(pg_relation_size(i.indexrelid)),0) FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid
     JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='public'
     AND t.relname IN('normalized_records','datasets','entity_aliases','question_documents'))::text AS largest_index_bytes,
    (SELECT json_agg(json_build_object('name',name,'family',family,'kind',kind,
      'allocatedBytes',allocated_bytes,'copyBytes',copy_bytes,'permanentBytes',permanent_bytes)) FROM pools) AS capacity_pools,
    (SELECT count(*)::int FROM pools) AS capacity_pool_count,
    (SELECT COALESCE(sum(allocated_bytes),0)::text FROM pools) AS modelled_allocated_bytes`;

export async function measureCycleCapacity(client, previousId = null, keys = []) {
  const row = (await client.query(CAPACITY_SQL, [previousId, keys])).rows[0];
  if (!row || row.storage_model_compatible !== true)
    throw unavailable('Unsupported PostgreSQL storage model; recalibration is required.');
  const measurement = {};
  measurement.sourcePublicationId = row.source_publication_id ?? previousId;
  for (const field of [
    'bytes',
    'clone_row_bytes',
    'fact_allocated_bytes',
    'index_allocated_bytes',
    'index_row_bytes',
    'replaced_index_row_bytes',
    'largest_index_bytes',
    'capacity_pool_count',
    'modelled_allocated_bytes',
  ]) {
    measurement[field] = row[field] === undefined || row[field] === null ? NaN : Number(row[field]);
    if (!validBytes(measurement[field])) throw unavailable();
  }
  if (
    measurement.fact_allocated_bytes + measurement.index_allocated_bytes > measurement.bytes ||
    measurement.replaced_index_row_bytes > measurement.index_row_bytes
  )
    throw unavailable();
  {
    if (
      !Array.isArray(row.capacity_pools) ||
      !row.capacity_pools.length ||
      row.capacity_pools.length > 64
    )
      throw unavailable();
    measurement.pools = row.capacity_pools;
    const names = new Set();
    for (const pool of measurement.pools) {
      if (
        typeof pool.name !== 'string' ||
        names.has(pool.name) ||
        !['fact', 'cache'].includes(pool.family) ||
        !['heap', 'toast', 'index'].includes(pool.kind) ||
        ![pool.allocatedBytes, pool.copyBytes, pool.permanentBytes].every(validBytes)
      )
        throw unavailable();
      names.add(pool.name);
    }
    const sum = measurement.pools.reduce((sum, pool) => sum + pool.allocatedBytes, 0);
    if (
      sum > measurement.bytes ||
      sum !== measurement.modelled_allocated_bytes ||
      measurement.pools.length !== measurement.capacity_pool_count
    )
      throw unavailable();
    if (
      measurement.pools
        .filter((pool) => pool.family === 'fact')
        .reduce((sum, pool) => sum + pool.allocatedBytes, 0) > measurement.fact_allocated_bytes ||
      measurement.pools
        .filter((pool) => pool.family === 'cache')
        .reduce((sum, pool) => sum + pool.allocatedBytes, 0) > measurement.index_allocated_bytes
    )
      throw unavailable();
    for (const family of ['fact', 'cache'])
      for (const kind of ['heap', 'toast', 'index'])
        if (!measurement.pools.some((pool) => pool.family === family && pool.kind === kind))
          throw unavailable();
  }
  return measurement;
}

export function indexAllocationBytes(documents) {
  return Math.ceil(
    documents.reduce(
      (sum, document) =>
        sum +
        (Array.isArray(document.embedding) ? document.embedding.length : 1536) * 4 +
        Buffer.byteLength(document.content || '') +
        Buffer.byteLength(JSON.stringify(document.metadata || {})) +
        512,
      0,
    ) * 2.5,
  );
}

/**
 * Estimate a reusable high-water envelope: three factual copies (current/rollback/
 * next) and two index copies (retained/replacement), not a fresh allocation charged
 * again on every refresh. Allocated pool bytes remain inside physical DB size;
 * plain VACUUM never subtracts bytes. Native page reuse/row-width calibration is
 * still required; this is not a storage-engine or WAL upper-bound proof.
 */
export function projectCycleCapacity(
  measurement,
  {
    incomingFactBytes = 0,
    incomingIndexBytes = 0,
    auditReserveBytes = 0,
    replacementIndexBytes,
    reusableVectorBytes = 0,
  } = {},
) {
  if (
    !Array.isArray(measurement.pools) ||
    !measurement.pools.length ||
    !validBytes(reusableVectorBytes)
  )
    throw unavailable();
  const copyBytes =
    Math.max(1048576, Math.ceil(measurement.clone_row_bytes * 2)) + incomingFactBytes;
  const oldIndexBytes = Math.ceil(measurement.index_row_bytes * 2.5);
  const projectedIndexBytes = replacementIndexBytes ?? oldIndexBytes + incomingIndexBytes;
  const indexReserveBytes = Math.max(
    MINIMUM_INDEX_RESERVE_BYTES,
    oldIndexBytes,
    projectedIndexBytes,
  );
  const factPoolBytes = copyBytes * 3;
  const indexPoolBytes = indexReserveBytes * 2;
  const factGrowthBytes = Math.max(0, factPoolBytes - measurement.fact_allocated_bytes);
  const indexGrowthBytes = Math.max(0, indexPoolBytes - measurement.index_allocated_bytes);
  const pools = measurement.pools.map((pool) => {
    const copies = pool.family === 'fact' ? 3 : 2;
    const scale =
      pool.family === 'cache' ? Math.max(1, indexReserveBytes / Math.max(oldIndexBytes, 1)) : 1;
    // A transferred row keeps its external embedding. Credit raw vector bytes
    // only within the owning TOAST pool; heap/index churn still needs two slots.
    const credit =
      pool.family === 'cache' && pool.kind === 'toast'
        ? Math.min(reusableVectorBytes, pool.copyBytes * scale)
        : 0;
    const targetBytes = Math.ceil(pool.copyBytes * scale * copies + pool.permanentBytes - credit);
    return { ...pool, targetBytes, growthBytes: Math.max(0, targetBytes - pool.allocatedBytes) };
  });
  const allocationGrowthBytes = pools.reduce((sum, pool) => sum + pool.growthBytes, 0);
  // Incoming facts have no measured per-relation distribution yet. Reserve fresh
  // space for each retained slot once, without borrowing another pool's free pages.
  // A first index has no compatible calibration either: reserve both full copies
  // as fresh allocation, in addition to the physical bytes already measured.
  const uncalibratedIndexBytes = measurement.index_row_bytes === 0 ? indexPoolBytes : 0;
  const steadyBytes =
    measurement.bytes +
    allocationGrowthBytes +
    incomingFactBytes * 3 +
    uncalibratedIndexBytes +
    auditReserveBytes;
  const temporaryBytes = Math.max(
    measurement.largest_index_bytes,
    measurement.index_row_bytes === 0 ? indexReserveBytes : 0,
    ...pools
      .filter((pool) => pool.kind === 'index')
      .map((pool) => {
        // Maintenance retires obsolete rows before sequential REINDEX. The old
        // allocated file remains while rebuilding two factual roots or one cache;
        // those new files cannot spend the old file's unused high-water pages.
        const liveCopies = pool.family === 'fact' ? 2 : 1;
        const scale =
          pool.family === 'cache' ? Math.max(1, indexReserveBytes / Math.max(oldIndexBytes, 1)) : 1;
        return Math.ceil(
          pool.copyBytes * scale * liveCopies +
            pool.permanentBytes +
            (pool.family === 'fact' ? incomingFactBytes * 2 : 0),
        );
      }),
  );
  const peakBytes = steadyBytes + temporaryBytes + SAFETY_RESERVE_BYTES;
  const result = {
    databaseBytes: measurement.bytes,
    cloneReserveBytes: copyBytes,
    incomingReserveBytes: incomingFactBytes,
    indexReserveBytes,
    factPoolBytes,
    indexPoolBytes,
    factGrowthBytes,
    indexGrowthBytes,
    reusableVectorBytes,
    steadyBytes,
    temporaryBytes,
    safetyReserveBytes: SAFETY_RESERVE_BYTES,
    peakBytes,
  };
  if (!Object.values(result).every(validBytes)) throw unavailable();
  if (pools) result.pools = pools;
  result.admissible =
    steadyBytes < PUBLICATION_STEADY_LIMIT_BYTES && peakBytes < PUBLICATION_HARD_LIMIT_BYTES;
  return result;
}

/** Caller holds publication lock. Reserve the whole cycle before committing facts. */
export async function assertPublicationBudget(client, policy, previousId, sets, additional = {}) {
  if (policy?.enabled !== true) return null;
  const { observations = [], ...factFields } = additional;
  const keys = sets.filter((set) => typeof set?.key === 'string').map((set) => set.key);
  const measurement = await measureCycleCapacity(client, previousId, keys);
  const options = {
    incomingFactBytes: Buffer.byteLength(JSON.stringify({ sets, ...factFields })) * 4,
    auditReserveBytes: Buffer.byteLength(JSON.stringify(observations)) * 4,
  };
  const documents = await projectedIndexDocuments(client, measurement.sourcePublicationId, sets);
  const result = projectCycleCapacity(measurement, {
    ...options,
    replacementIndexBytes: indexAllocationBytes(documents),
    reusableVectorBytes: await reusableIndexVectorBytes(client, documents),
  });
  if (!result.admissible) throw unavailable();
  return result;
}

/** Pre-provider check is advisory; replacePublicationIndex repeats this under lock. */
export async function assertIndexBudget(client, policy, documents) {
  if (policy?.enabled !== true) return null;
  const measurement = await measureCycleCapacity(client);
  const reserveBytes = indexAllocationBytes(documents);
  const result = projectCycleCapacity(measurement, {
    replacementIndexBytes: reserveBytes,
    reusableVectorBytes: await reusableIndexVectorBytes(client, documents),
  });
  if (!result.admissible)
    throw unavailable(
      'Question index cycle storage budget exhausted; retention maintenance is required.',
    );
  return { ...result, reserveBytes };
}

/** Caller owns the publication transaction lock; no allocation for existing workspace. */
export async function assertWorkspaceBudget(client, policy, basePublication) {
  if (policy?.enabled !== true) return null;
  const row = (
    await client.query(
      `SELECT pg_database_size(current_database())::text AS bytes,
      (SELECT COALESCE(sum(pg_column_size(key)+pg_column_size(publication_id)+256),0)
       FROM datasets WHERE publication_id=$1)::text AS reference_row_bytes`,
      [basePublication],
    )
  ).rows[0];
  const bytes = Number(row?.bytes),
    references = Number(row?.reference_row_bytes);
  const reserveBytes = references * 4 + 1048576;
  if (
    ![bytes, references, reserveBytes].every(validBytes) ||
    bytes + reserveBytes + SAFETY_RESERVE_BYTES >= PUBLICATION_STEADY_LIMIT_BYTES
  )
    throw unavailable('Enrichment workspace storage budget exhausted.');
  const measured = await measureCycleCapacity(client, basePublication);
  const documents = await projectedIndexDocuments(client, measured.sourcePublicationId);
  const cycle = projectCycleCapacity(measured, {
    auditReserveBytes: reserveBytes,
    replacementIndexBytes: indexAllocationBytes(documents),
    reusableVectorBytes: await reusableIndexVectorBytes(client, documents),
  });
  if (!cycle.admissible)
    throw unavailable('Enrichment workspace would exhaust the next publication cycle.');
  return { databaseBytes: bytes, referenceReserveBytes: reserveBytes, cycle };
}

/** Small audit/manifest writes also serialize allocation; capacity failure logs
 * may be skipped, while a new import audit refuses before provider work. */
export async function budgetedMetadataWrite(
  client,
  policy,
  work,
  payload,
  { skipWhenFull = false, steady = false } = {},
) {
  if (policy?.enabled !== true) return work(client);
  let transaction = false;
  try {
    await client.query('BEGIN');
    transaction = true;
    await client.query('SELECT pg_advisory_xact_lock(7198401)');
    const bytes = Number(
      (await client.query('SELECT pg_database_size(current_database())::text AS bytes')).rows[0]
        ?.bytes,
    );
    const reserve = Buffer.byteLength(JSON.stringify(payload)) * 4 + 65536;
    if (steady) {
      if (policy.maintenanceProgress) throw unavailable('Retention maintenance is still pending.');
      const measured = await measureCycleCapacity(client);
      // Before the first publication there is no index source to build. Admission
      // still reserves the minimum complete cycle; the actual publication and
      // index writers validate their nonempty source and full allocation later.
      const documents =
        measured.sourcePublicationId === null
          ? null
          : await projectedIndexDocuments(client, measured.sourcePublicationId);
      const cycle = projectCycleCapacity(measured, {
        auditReserveBytes: reserve,
        replacementIndexBytes: documents === null ? undefined : indexAllocationBytes(documents),
        reusableVectorBytes:
          documents === null ? 0 : await reusableIndexVectorBytes(client, documents),
      });
      if (!cycle.admissible) throw unavailable();
    }
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      bytes + reserve >= PUBLICATION_HARD_LIMIT_BYTES ||
      (steady && bytes >= PUBLICATION_STEADY_LIMIT_BYTES)
    ) {
      if (!skipWhenFull)
        throw new ApiError(
          503,
          'SERVICE_UNAVAILABLE',
          'Storage budget exhausted before audit/provider work.',
        );
      await client.query('ROLLBACK');
      transaction = false;
      return { skipped: true, reason: 'STORAGE_BUDGET' };
    }
    const result = await work(client);
    try {
      await client.query('COMMIT');
    } catch (error) {
      error.metadataOutcomeUnknown = true;
      error.discardConnection = true;
      throw error;
    }
    transaction = false;
    return result;
  } catch (error) {
    if (transaction)
      try {
        await client.query('ROLLBACK');
      } catch {
        error.discardConnection = true;
      }
    throw error;
  }
}
