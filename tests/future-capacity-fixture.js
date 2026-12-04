// Synthetic allocator fixtures. These byte splits are NOT measured production calibration.
export const capacityPools = () => [
  {
    name: 'facts.heap',
    family: 'fact',
    kind: 'heap',
    allocatedBytes: 60000000,
    copyBytes: 30000000,
    permanentBytes: 0,
  },
  {
    name: 'facts.toast',
    family: 'fact',
    kind: 'toast',
    allocatedBytes: 30000000,
    copyBytes: 15000000,
    permanentBytes: 0,
  },
  {
    name: 'facts.pkey',
    family: 'fact',
    kind: 'index',
    allocatedBytes: 40000000,
    copyBytes: 20000000,
    permanentBytes: 0,
  },
  {
    name: 'documents.heap',
    family: 'cache',
    kind: 'heap',
    allocatedBytes: 18000000,
    copyBytes: 18000000,
    permanentBytes: 0,
  },
  {
    name: 'documents.toast',
    family: 'cache',
    kind: 'toast',
    allocatedBytes: 12000000,
    copyBytes: 12000000,
    permanentBytes: 0,
  },
  {
    name: 'documents.hnsw',
    family: 'cache',
    kind: 'index',
    allocatedBytes: 23000000,
    copyBytes: 23000000,
    permanentBytes: 0,
  },
];
export function capacityMeasurement(overrides = {}) {
  const row = {
    storage_model_compatible: true,
    bytes: '263000000',
    source_publication_id: 'active',
    clone_row_bytes: '30000000',
    fact_allocated_bytes: '130000000',
    index_allocated_bytes: '53000000',
    index_row_bytes: '24000000',
    replaced_index_row_bytes: '0',
    largest_index_bytes: '23000000',
    capacity_pools: capacityPools(),
    ...overrides,
  };
  const pools = row.capacity_pools;
  row.capacity_pool_count = Object.hasOwn(overrides, 'capacity_pool_count')
    ? overrides.capacity_pool_count
    : Array.isArray(pools)
      ? pools.length
      : 0;
  row.modelled_allocated_bytes = Object.hasOwn(overrides, 'modelled_allocated_bytes')
    ? overrides.modelled_allocated_bytes
    : String(Array.isArray(pools) ? pools.reduce((sum, p) => sum + p.allocatedBytes, 0) : 0);
  return row;
}
export function capacityResponder(getMeasurement = () => capacityMeasurement()) {
  let metadataRead = false;
  return (sql) => {
    // Unless a test explicitly supplies an eligible donor, no reuse credit.
    if (sql.startsWith('SELECT m.publication_id') && sql.includes('m.embedding_model=$2'))
      return { rows: [] };
    if (sql.includes('pg_database_size')) return { rows: [getMeasurement()] };
    if (sql.startsWith('DECLARE capacity_metadata')) {
      metadataRead = false;
      return { rows: [] };
    }
    if (sql.startsWith('FETCH FORWARD 100 FROM capacity_metadata')) {
      if (metadataRead) return { rows: [] };
      metadataRead = true;
      return {
        rows: [
          {
            key: 'dataset:synthetic',
            schema_name: 'ProviderStatus',
            coverage: 'partial',
            verification: 'source-only',
            evidence_id: 'fixture',
            metadata: {},
            record_count: 0,
            too_large: false,
          },
        ],
      };
    }
    if (
      sql.startsWith('DECLARE capacity_semantic') ||
      sql.startsWith('CLOSE capacity_') ||
      sql.startsWith('FETCH FORWARD 100 FROM capacity_semantic')
    )
      return { rows: [] };
    return undefined;
  };
}
export const measuredInitialCleanup = Object.freeze({
  databaseBytes: 263253139,
  beforeCacheRestoreBytes: 166191631,
  cacheRestoreDeltaBytes: 97061508,
  factualRecords: 109614,
  datasets: 9052,
  aliases: 6164,
  cacheDocuments: 5025,
  source:
    'CODY-INITIAL-CLEANUP-COMPLETE.json and independent AFTER-CLEANUP-VERIFICATION-2026-11-30T11-21-50-399Z.json',
  perPoolCalibration: null,
});
