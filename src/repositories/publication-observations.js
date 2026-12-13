import { ApiError } from '../errors/api-error.js';

/** Validate and deduplicate before invoking a repository's observation hooks. */
export function uniqueObservations(observations) {
  if (!Array.isArray(observations)) throw new TypeError('Invalid source observations.');
  const unique = new Map();
  for (const observation of observations) {
    if (!observation || typeof observation.id !== 'string' || !observation.id)
      throw new TypeError('Invalid source observation.');
    unique.set(observation.id, observation);
  }
  return [...unique.values()];
}

/** Apply the live publication writer's budgets before acquiring a connection. */
export function publicationObservations(observations) {
  const unique = uniqueObservations(observations);
  if (unique.length > 512)
    throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'Source observation staging budget exhausted.');
  let total = 0;
  for (const observation of unique) {
    const bytes = Buffer.byteLength(JSON.stringify(observation));
    total += bytes;
    if (bytes > 8_000_000 || total > 64_000_000)
      throw new ApiError(
        503,
        'SERVICE_UNAVAILABLE',
        'Source observation staging budget exhausted.',
      );
  }
  return unique;
}
