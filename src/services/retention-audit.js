import { auditSeasonWindow, nextSeasonWindow } from './season-retention.js';
/** Point-in-time proposals only: there is deliberately no mutation operation. */
export function planRetention(input) {
  const {
    publications,
    active,
    holds,
    workspaces,
    batches,
    syncRuns,
    refs,
    indexes,
    unknownForeignKeys,
  } = input;
  const byId = new Map(publications.map((p) => [p.id, p]));
  if (!byId.has(active) || byId.size !== publications.length)
    throw new Error('Invalid active publication inventory');
  for (const p of publications)
    if (!Number.isFinite(Date.parse(p.created_at))) throw new Error('Invalid publication date');
  const hard = new Map();
  const keep = (map, id, reason) => {
    if (id == null) return;
    if (!byId.has(id)) throw new Error('Missing publication dependency');
    if (!map.has(id)) map.set(id, new Set());
    map.get(id).add(reason);
  };
  keep(hard, active, 'active');
  for (const id of holds) keep(hard, id, 'activation-hold');
  for (const p of publications) if (p.staging) keep(hard, p.id, 'staging-provenance');
  for (const w of workspaces)
    for (const key of ['publication_id', 'base_publication', 'public_at_creation'])
      keep(hard, w[key], `workspace:${key}`);
  for (const b of batches)
    if (b.status !== 'completed') {
      keep(hard, b.publication_id, `batch:${b.id}`);
      keep(hard, b.base_publication, `batch-base:${b.id}`);
    }
  for (const r of syncRuns)
    if (r.status !== 'completed' && r.status !== 'failed')
      keep(hard, r.publication_id, `sync:${r.id}`);
  const ordered = [...publications].sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || a.id.localeCompare(b.id),
  );
  const rollback =
    ordered.find(
      (p) =>
        p.id !== active &&
        !hard.has(p.id) &&
        Date.parse(p.created_at) <= Date.parse(byId.get(active).created_at),
    )?.id || null;
  keep(hard, rollback, 'newest-eligible-rollback');
  const activeIndex = indexes.find(
    (i) => i.publication_id === active && i.status === 'ready' && Number(i.document_count) > 0,
  );
  const recoveryIndex = activeIndex
    ? null
    : ordered.find((p) =>
        indexes.some(
          (i) => i.publication_id === p.id && i.status === 'ready' && Number(i.document_count) > 0,
        ),
      )?.id || null;
  keep(hard, recoveryIndex, 'last-ready-index-recovery');
  // Validate even dependencies whose owners might be candidates. Unknowns fail closed.
  for (const r of refs) {
    keep(new Map(), r.publication_id, 'validate');
    keep(new Map(), r.dataset_publication_id, 'validate');
  }
  const close = (map) => {
    let changed;
    do {
      const size = map.size;
      for (const r of refs)
        if (map.has(r.publication_id))
          keep(map, r.dataset_publication_id, `dataset-reference:${r.publication_id}`);
      changed = map.size !== size;
    } while (changed);
    return map;
  };
  close(hard);
  const strict = new Map([...hard].map(([id, reasons]) => [id, new Set(reasons)]));
  for (const b of batches) {
    keep(strict, b.publication_id, `audit-batch:${b.id}`);
    keep(strict, b.base_publication, `audit-batch-base:${b.id}`);
  }
  for (const r of syncRuns) keep(strict, r.publication_id, `audit-sync:${r.id}`);
  close(strict);
  return {
    active,
    rollback,
    recoveryIndex,
    activeReadyIndex: Boolean(activeIndex),
    candidates:
      unknownForeignKeys.length || !rollback
        ? []
        : publications
            .filter((p) => !strict.has(p.id))
            .map((p) => p.id)
            .sort(),
    protected: [...strict]
      .map(([id, reasons]) => ({ id, reasons: [...reasons].sort() }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    auditBlocked: [...strict.keys()]
      .filter((id) => !hard.has(id))
      .sort()
      .map((id) => ({ id, reasons: [...strict.get(id)].sort() })),
    hardRetainedIds: [...hard.keys()].sort(),
    blockers: [
      ...unknownForeignKeys.map((name) => `Unreviewed foreign key: ${name}`),
      ...(!rollback ? ['No eligible rollback identified'] : []),
    ],
  };
}

/** Allocation by measured row width, not a physical compaction prediction. */
export function estimateCapacity({
  databaseBytes,
  quotaBytes = 500000000,
  active,
  retainedIds,
  relations,
  groups,
}) {
  if (
    ![databaseBytes, quotaBytes].every((n) => Number.isSafeInteger(n) && n > 0) ||
    !Array.isArray(retainedIds) ||
    !Array.isArray(relations) ||
    !Array.isArray(groups)
  )
    throw new Error('Invalid capacity input');
  let retained = databaseBytes,
    clone = 0;
  const allocations = [];
  for (const relation of relations) {
    const rows = groups.filter((g) => g.table_name === relation.name);
    const total = rows.reduce((sum, g) => sum + Number(g.row_bytes), 0);
    const bytes = Number(relation.total_bytes);
    if (
      !Number.isFinite(bytes) ||
      bytes < 0 ||
      rows.some((g) => !Number.isFinite(Number(g.row_bytes)) || Number(g.row_bytes) < 0)
    )
      throw new Error('Invalid capacity relation');
    if (!total) continue;
    const kept = rows
      .filter((g) => retainedIds.includes(g.publication_id))
      .reduce((sum, g) => sum + Number(g.row_bytes), 0);
    const activeBytes = rows
      .filter((g) => g.publication_id === active)
      .reduce((sum, g) => sum + Number(g.row_bytes), 0);
    const estimate = Math.ceil((bytes * kept) / total);
    retained -= bytes - estimate;
    if (['datasets', 'normalized_records', 'entity_aliases'].includes(relation.name))
      clone += Math.ceil((bytes * activeBytes) / total);
    allocations.push({
      table: relation.name,
      physicalBytes: bytes,
      estimatedRetainedAllocationBytes: estimate,
    });
  }
  return {
    quotaBytes,
    databaseBytes,
    estimatedRetainedBytes: retained,
    estimatedNextCloneBytes: clone,
    estimatedNextClonePeakBytes: retained + clone,
    sustainableWithClone: retained + clone < quotaBytes,
    immediatePhysicalSavingsGuaranteedBytes: 0,
    allocations,
    method:
      'Proportional current physical relation allocation by aggregate pg_column_size(row). Includes bloat/index allocation, not compacted bytes; no guaranteed shrink; WAL and transient rewrites excluded.',
  };
}

const groupTables = ['datasets', 'normalized_records', 'entity_aliases', 'question_documents'];
const knownLinks = new Set([
  ...[
    'current_publication',
    'sync_runs',
    'archive_activation_holds',
    'publication_dataset_refs',
  ].map((table) => `${table}:FOREIGN KEY (publication_id) REFERENCES publications(id)`),
  ...['datasets', 'entity_aliases', 'question_documents', 'question_index_manifests'].map(
    (table) =>
      `${table}:FOREIGN KEY (publication_id) REFERENCES publications(id) ON DELETE CASCADE`,
  ),
  ...['base_publication', 'publication_id'].map(
    (column) => `archive_batches:FOREIGN KEY (${column}) REFERENCES publications(id)`,
  ),
  ...['base_publication', 'publication_id', 'public_at_creation'].map(
    (column) => `enrichment_workspace:FOREIGN KEY (${column}) REFERENCES publications(id)`,
  ),
  'archive_steps:FOREIGN KEY (batch_id) REFERENCES archive_batches(id)',
  'normalized_records:FOREIGN KEY (publication_id, dataset_key) REFERENCES datasets(publication_id, key) ON DELETE CASCADE',
  'publication_dataset_refs:FOREIGN KEY (dataset_publication_id, key) REFERENCES datasets(publication_id, key)',
]);

export const RETENTION_FOREIGN_KEYS_SQL =
  "SELECT n.nspname AS schema_name,t.relname AS source_table,nt.nspname AS target_schema,tt.relname AS target_table,c.conname,pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace JOIN pg_class tt ON tt.oid=c.confrelid JOIN pg_namespace nt ON nt.oid=tt.relnamespace WHERE c.contype='f' AND nt.nspname='public' ORDER BY t.relname,c.conname";
export const isReviewedRetentionForeignKey = (row) =>
  row.schema_name === 'public' && knownLinks.has(`${row.source_table}:${row.definition}`);
export const RETENTION_FOREIGN_KEY_COUNT = knownLinks.size;

/** Scenario calculation only. WAL reserve is explicit, never measured by this tool. */
export function estimateMaintenance({
  diskBytes,
  usedBytes,
  rewriteBytes,
  walReserveBytes,
  safetyReserveBytes,
}) {
  if (
    ![diskBytes, usedBytes, rewriteBytes, walReserveBytes, safetyReserveBytes].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) ||
    diskBytes === 0 ||
    usedBytes > diskBytes
  )
    throw new Error('Invalid disk scenario');
  const threshold = Math.floor(diskBytes * 0.95);
  const peak = usedBytes + rewriteBytes + walReserveBytes + safetyReserveBytes;
  return {
    diskBytes,
    usedBytes,
    rewriteBytes,
    walReserveBytes,
    safetyReserveBytes,
    readOnlyThresholdBytes: threshold,
    headroomToReadOnlyBytes: Math.max(0, threshold - usedBytes),
    scenarioPeakBytes: peak,
    fitsBelowReadOnlyThreshold: peak < threshold,
    maintenanceAuthorized: false,
    caveat:
      'Browser disk inputs are rounded; WAL reserve is an assumption, not an upper bound. Passing a scenario never authorizes maintenance.',
  };
}

/** Uses one consistent read-only transaction; client/pool supplied by the CLI. */
export async function readRetentionAudit(pool) {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query("SET LOCAL work_mem = '4MB'");
    const read = async (sql) => (await client.query(sql)).rows;
    const [database] = await read(
      "SELECT pg_database_size(current_database())::text AS bytes,current_setting('server_version') AS server_version,current_setting('transaction_read_only') AS read_only,now() AS observed_at",
    );
    const publications = await read(
      "SELECT id,created_at,provenance,provenance->>'staging'='true' AS staging FROM publications ORDER BY created_at,id",
    );
    const currents = await read('SELECT publication_id FROM current_publication WHERE singleton=1');
    const holds = (await read('SELECT publication_id FROM archive_activation_holds')).map(
      (r) => r.publication_id,
    );
    const workspaces = await read(
      'SELECT publication_id,base_publication,public_at_creation FROM enrichment_workspace',
    );
    const batches = await read(
      'SELECT b.id,b.status,b.publication_id,b.base_publication,count(s.key)::int AS step_count FROM archive_batches b LEFT JOIN archive_steps s ON s.batch_id=b.id GROUP BY b.id',
    );
    const syncRuns = await read(
      'SELECT id,status,publication_id FROM sync_runs WHERE publication_id IS NOT NULL',
    );
    const refs = await read(
      'SELECT publication_id,dataset_publication_id,count(*)::int AS dataset_count FROM publication_dataset_refs GROUP BY publication_id,dataset_publication_id',
    );
    const indexes = await read(
      'SELECT publication_id,status,document_count,embedding_model FROM question_index_manifests',
    );
    const foreignKeys = await read(
      "SELECT n.nspname AS schema_name,t.relname AS source_table,nt.nspname AS target_schema,tt.relname AS target_table,c.conname,pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace JOIN pg_class tt ON tt.oid=c.confrelid JOIN pg_namespace nt ON nt.oid=tt.relnamespace WHERE c.contype='f' AND nt.nspname='public' ORDER BY t.relname,c.conname",
    );
    const unknownForeignKeys = foreignKeys
      .filter(
        (f) => f.schema_name !== 'public' || !knownLinks.has(`${f.source_table}:${f.definition}`),
      )
      .map((f) => `${f.schema_name}.${f.source_table}.${f.conname}`);
    const relations = await read(
      "SELECT s.relname AS name,pg_total_relation_size(s.relid)::text AS total_bytes,pg_table_size(s.relid)::text AS table_bytes,pg_indexes_size(s.relid)::text AS index_bytes,s.n_live_tup,s.n_dead_tup,s.last_autovacuum,s.last_autoanalyze FROM pg_stat_user_tables s WHERE s.schemaname='public' ORDER BY pg_total_relation_size(s.relid) DESC",
    );
    const groups = [];
    // Identifiers are fixed source-owned constants; no caller-controlled SQL.
    for (const table of groupTables)
      groups.push(
        ...(await read(
          `SELECT '${table}' AS table_name,publication_id,count(*)::int AS rows,sum(pg_column_size(t))::text AS row_bytes FROM ${table} t GROUP BY publication_id`,
        )),
      );
    const plan = planRetention({
      publications,
      active: currents[0]?.publication_id,
      holds,
      workspaces,
      batches,
      syncRuns,
      refs,
      indexes,
      unknownForeignKeys,
    });
    const capacity = (retainedIds) =>
      estimateCapacity({
        databaseBytes: Number(database.bytes),
        active: plan.active,
        retainedIds,
        relations,
        groups,
      });
    const activeHeader = publications.find((publication) => publication.id === plan.active);
    const seasonWindow = activeHeader?.provenance?.season_retention || nextSeasonWindow(null, []);
    const seasonKeys = await client.query('SELECT key FROM datasets WHERE publication_id=$1', [
      plan.active,
    ]);
    const seasonRows = await client.query(
      "SELECT payload FROM normalized_records WHERE publication_id=$1 AND dataset_key='seasons'",
      [plan.active],
    );
    const output = {
      schemaVersion: 1,
      mode: 'DRY_RUN_READ_ONLY',
      database,
      publications,
      holds,
      workspaces,
      batches,
      syncRuns,
      refs,
      indexes,
      foreignKeys,
      relations,
      groups,
      plan,
      seasonRetention: {
        ...auditSeasonWindow(
          seasonKeys.rows.map((row) => row.key),
          seasonRows.rows.map((row) => row.payload),
          seasonWindow,
        ),
        needsEnrollment: !activeHeader?.provenance?.season_retention,
        rollbackPreserved: true,
        sharedEvidenceRequiresSeparateReview: true,
      },
      feasibility: {
        strict: capacity(plan.protected.map((p) => p.id)),
        hypotheticalAfterApprovedAuditDetachment: capacity(plan.hardRetainedIds),
      },
    };
    await client.query('ROLLBACK');
    return output;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
