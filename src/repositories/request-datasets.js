// Request-scoped publication cache shared by bounded read projections.
const REQUEST_DATASET_BATCH_SIZE = 256;
export function requestDatasets(repository, snapshotId) {
  const cache = new Map();
  return async (keys) => {
    const unique = [...new Set(keys)];
    const missing = unique.filter((key) => !cache.has(key));
    for (let offset = 0; offset < missing.length; offset += REQUEST_DATASET_BATCH_SIZE) {
      const batch = missing.slice(offset, offset + REQUEST_DATASET_BATCH_SIZE);
      const supplied = await repository.getMany(batch, snapshotId);
      for (const key of batch) cache.set(key, supplied.get(key) || null);
    }
    return new Map(unique.map((key) => [key, cache.get(key)]));
  };
}
