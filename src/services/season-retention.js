import { ApiError } from '../errors/api-error.js';

export const SEASON_COUNT = 20;
export const INITIAL_LAST_SEASON = 2026;
const failure = (message) => new ApiError(503, 'SERVICE_UNAVAILABLE', message);

// Birth dates, circuit layout validity and undated entity identities are not
// season ownership. Canonical event/session and season keys carry the year.
export function seasonOfKey(key) {
  if (/^(profile|layouts|source|driver|constructor|circuit):/.test(key)) return null;
  return Number(String(key).match(/(?:^|:)((?:19|20)\d{2}|2100)(?=:|$)/)?.[1]) || null;
}

export function validateSeasonWindow(window) {
  if (
    !window ||
    !Number.isInteger(window.toYear) ||
    window.toYear < INITIAL_LAST_SEASON ||
    window.toYear > 2100 ||
    window.fromYear !== window.toYear - SEASON_COUNT + 1
  )
    throw failure('Invalid publication season retention window.');
  return window;
}

export function includesSeason(key, window) {
  const year = seasonOfKey(key);
  return year === null || (year >= window.fromYear && year <= window.toYear);
}

function assertSeasonOwnership(set, requireProof = false) {
  const year = seasonOfKey(set.key);
  if (year === null) return;
  for (const item of set.items || []) {
    const years = [
      item.year,
      item.event?.year,
      seasonOfKey(item.sessionId || ''),
      seasonOfKey(item.eventId || ''),
      seasonOfKey(item.standingSnapshotId || ''),
      seasonOfKey(item.id || ''),
      seasonOfKey(item.entry?.id || ''),
    ].filter((value) => value != null);
    if (years.some((value) => Number(value) !== year))
      throw failure('Season data disagrees with its dataset ownership.');
    if (requireProof && !years.length)
      throw failure('Season advancement requires payload season ownership.');
  }
}

// Normalized provider coverage is "partial" even for a published race. Require
// completed race-session evidence and an owned, contiguous classification with
// exactly one winner plus independently verified provider pagination totals.
function completedGrandPrix(set, sets) {
  if (set.schema !== 'Classification' || !/^results:session:event:\d{4}:.+:race$/.test(set.key))
    return false;
  if (!['complete', 'partial'].includes(set.coverage) || !set.items?.length) return false;
  const proof = set.classificationCompleteness;
  if (
    proof?.provider !== 'jolpica' ||
    !Number.isSafeInteger(proof.expectedCount) ||
    proof.expectedCount !== set.items.length ||
    proof.sourceTotal < proof.expectedCount ||
    !proof.pageChecksums?.length
  )
    return false;
  const sessionId = set.key.slice('results:'.length);
  const eventId = sessionId.slice('session:'.length, -':race'.length);
  const sessions = sets.find((candidate) => candidate.key === `sessions:${eventId}`);
  if (
    !sessions?.items.some(
      (row) =>
        row.id === sessionId &&
        row.eventId === eventId &&
        row.kind === 'race' &&
        row.status === 'completed',
    )
  )
    return false;
  const positions = set.items.map((row) => row.position).sort((a, b) => a - b);
  return (
    set.items.every((row) => row.sessionId === sessionId) &&
    positions.every((position, index) => Number.isInteger(position) && position === index + 1)
  );
}

export function nextSeasonWindow(previous, incoming) {
  let toYear = previous ? validateSeasonWindow(previous).toYear : INITIAL_LAST_SEASON;
  for (const set of incoming) {
    const year = seasonOfKey(set.key);
    if (year !== null) assertSeasonOwnership(set);
    if (year > toYear && completedGrandPrix(set, incoming)) {
      assertSeasonOwnership(set, true);
      toYear = year;
    }
  }
  return validateSeasonWindow({ fromYear: toYear - SEASON_COUNT + 1, toYear });
}

// Only one prospective calendar is public; no future sessions, results or
// event-detail facts accompany it. Ask continues to use includesSeason.
function retainedDataset(key, window) {
  return includesSeason(key, window) || key === `events:${window.toYear + 1}`;
}

export function retainedSeasonSet(set, window) {
  if (!retainedDataset(set.key, window)) return null;
  if (set.schema === 'Profile' && set.items?.some((item) => item.metrics?.length))
    throw failure(
      'Season retention cannot carry unscoped profile metrics; review their provenance.',
    );
  if (set.key === `events:${window.toYear + 1}`)
    return {
      ...set,
      items: set.items.map((row) => ({
        ...row,
        status: row.status === 'completed' ? 'unknown' : row.status,
        features: (row.features || []).map((feature) => ({ ...feature, coverage: 'unavailable' })),
      })),
    };
  if (set.key !== 'seasons') return set;
  return {
    ...set,
    retentionWindow: window,
    items: set.items
      .filter(
        (row) =>
          Number.isInteger(row.year) &&
          row.year >= window.fromYear &&
          row.year <= window.toYear + 1,
      )
      .map((row) => (row.year > window.toYear ? { ...row, completedCount: 0 } : row)),
  };
}

/** Caller holds the publication lock. Only the new publication is changed;
 * rollback, shared observations and held workspace dependencies are immutable. */
export async function planSeasonPublication(
  client,
  publicationId,
  incoming,
  aliases,
  { staged = false } = {},
) {
  const existing = publicationId
    ? (
        await client.query(
          'SELECT key,schema_name,coverage,verification,evidence_id,metadata FROM datasets WHERE publication_id=$1',
          [publicationId],
        )
      ).rows
    : [];
  const catalogue = existing.find((row) => row.key === 'seasons');
  const header = publicationId
    ? (await client.query('SELECT provenance FROM publications WHERE id=$1', [publicationId]))
        .rows[0]
    : null;
  const previous =
    header?.provenance?.season_retention || catalogue?.metadata?.retentionWindow || null;
  const catalogueRows = catalogue
    ? (
        await client.query(
          "SELECT payload FROM normalized_records WHERE publication_id=$1 AND dataset_key='seasons' ORDER BY ordinal,id",
          [publicationId],
        )
      ).rows.map((row) => row.payload)
    : [];
  const replacementKeys = new Set(incoming.map((set) => set.key));
  const inherited = existing.filter((row) => !replacementKeys.has(row.key));
  const provisionalWindow = nextSeasonWindow(previous, incoming);
  const ownershipKeys = inherited
    .filter(
      (row) =>
        seasonOfKey(row.key) !== null &&
        (staged
          ? seasonOfKey(row.key) >= provisionalWindow.fromYear
          : retainedDataset(row.key, provisionalWindow)),
    )
    .map((row) => row.key);
  const effective = new Map(
    inherited.map((row) => [
      row.key,
      {
        ...row.metadata,
        key: row.key,
        schema: row.schema_name,
        coverage: row.coverage,
        verification: row.verification,
        evidenceId: row.evidence_id,
        items: [],
      },
    ]),
  );
  // Project actual ownership and entity references, not wide lap/weather payloads
  // or placeholder rows. Both reads are paged and share an input-byte budget.
  let inputBytes = 0;
  const readRows = async (keys, columns, consume) => {
    if (!publicationId || !keys.length) return;
    for (let offset = 0; ; offset += 1000) {
      const rows = (
        await client.query(
          `SELECT dataset_key,${columns} FROM normalized_records WHERE publication_id=$1 AND dataset_key=ANY($2::text[]) ORDER BY dataset_key,ordinal,id LIMIT 1000 OFFSET $3`,
          [publicationId, keys, offset],
        )
      ).rows;
      for (const row of rows) {
        inputBytes += Buffer.byteLength(JSON.stringify(row));
        if (inputBytes > 32000000)
          throw failure('Effective season data exceeds its bounded input budget.');
        consume(row);
      }
      if (rows.length < 1000) break;
    }
  };
  await readRows(
    ownershipKeys,
    `payload->>'id' AS record_id,payload->>'year' AS year,
    payload->'event' AS event,payload->>'sessionId' AS session_id,
    payload->>'eventId' AS event_id,payload->>'standingSnapshotId' AS standing_snapshot_id,
    payload->'entry' AS entry,payload->'entity' AS entity,payload->'constructors' AS constructors,
    payload->'drivers' AS drivers,payload->'driver' AS driver,payload->'constructor' AS constructor,
    payload->'entries' AS entries,payload->'podium' AS podium,payload->'winner' AS winner,
    payload->'position' AS position,payload->>'kind' AS kind,payload->>'status' AS status,payload->'circuit' AS circuit`,
    (row) => {
      effective.get(row.dataset_key).items.push({
        id: row.record_id,
        year: row.year,
        event: row.event,
        sessionId: row.session_id,
        eventId: row.event_id,
        standingSnapshotId: row.standing_snapshot_id,
        entry: row.entry,
        entity: row.entity,
        constructors: row.constructors,
        drivers: row.drivers,
        driver: row.driver,
        constructor: row.constructor,
        entries: row.entries,
        podium: row.podium,
        winner: row.winner,
        circuit: row.circuit,
        position: row.position,
        kind: row.kind,
        status: row.status,
      });
    },
  );
  await readRows(
    inherited.filter((row) => row.schema_name === 'Profile').map((row) => row.key),
    'payload',
    (row) => {
      effective.get(row.dataset_key).items.push(row.payload);
    },
  );
  for (const set of incoming) effective.set(set.key, set);
  const window = nextSeasonWindow(previous, staged ? [...effective.values()] : incoming);
  const participants = new Set();
  const futureParticipants = new Set();
  const visit = (value, target) => {
    if (typeof value === 'string' && /^(driver|constructor|circuit):/.test(value))
      target.add(value);
    else if (Array.isArray(value)) value.forEach((item) => visit(item, target));
    else if (value && typeof value === 'object')
      Object.values(value).forEach((item) => visit(item, target));
  };
  for (const set of effective.values()) {
    if (seasonOfKey(set.key) !== null && includesSeason(set.key, window)) {
      assertSeasonOwnership(set);
      set.items.forEach((item) => visit(item, participants));
    } else if (set.key === `events:${window.toYear + 1}`) {
      set.items.forEach((item) => visit(item, futureParticipants));
    }
  }
  const profileSets = [],
    removedProfiles = new Set();
  for (const set of effective.values()) {
    if (set.schema !== 'Profile') continue;
    const items = set.items.filter((item) => {
      const identity = item.entity?.id || item.id || set.key.replace(/^profile:/, '');
      const participantProfile =
        ['driver', 'constructor'].includes(item.kind) || /^(driver|constructor):/.test(identity);
      if (
        /^circuit:/.test(identity) &&
        futureParticipants.has(identity) &&
        !participants.has(identity)
      )
        return false;
      return !participantProfile || participants.has(identity);
    });
    if (!items.length) removedProfiles.add(set.key);
    else {
      const retained = retainedSeasonSet({ ...set, items }, window);
      if (replacementKeys.has(set.key) || items.length !== set.items.length)
        profileSets.push(retained);
    }
  }
  const incomingCatalogue = incoming.find((set) => set.key === 'seasons');
  const merged = new Map(catalogueRows.map((row) => [row.year, row]));
  for (const row of incomingCatalogue?.items || []) merged.set(row.year, row);
  const sets = [
    ...incoming.filter((set) => set.key !== 'seasons' && set.schema !== 'Profile'),
    ...profileSets,
  ];
  if (catalogue || incomingCatalogue)
    sets.push({
      ...(incomingCatalogue || {
        ...catalogue.metadata,
        key: 'seasons',
        schema: catalogue.schema_name,
        coverage: catalogue.coverage,
        verification: catalogue.verification,
        evidenceId: catalogue.evidence_id,
      }),
      items: [...merged.values()],
    });
  const expiredKeys = existing
    .filter((row) => !retainedDataset(row.key, window) || removedProfiles.has(row.key))
    .map((row) => row.key);
  const oldAliases = publicationId
    ? (
        await client.query(
          'SELECT alias,canonical_id FROM entity_aliases WHERE publication_id=$1',
          [publicationId],
        )
      ).rows
    : [];
  const validAlias = (alias, canonical) =>
    includesSeason(alias, window) &&
    includesSeason(canonical, window) &&
    (!/^circuit:/.test(canonical) ||
      !futureParticipants.has(canonical) ||
      participants.has(canonical)) &&
    (!/^(driver|constructor):/.test(canonical) || participants.has(canonical));
  return {
    window,
    expiredKeys,
    provenance: header?.provenance || {},
    excludedAliases: oldAliases
      .filter((row) => !validAlias(row.alias, row.canonical_id))
      .map((row) => row.alias),
    sets: sets.map((set) => retainedSeasonSet(set, window)).filter(Boolean),
    aliases: Object.fromEntries(
      Object.entries(aliases).filter(([alias, canonical]) => validAlias(alias, canonical)),
    ),
  };
}

/** Finalize a private staged snapshot under its caller's publication lock. */
export async function applyStagedSeasonRetention(client, publicationId) {
  const plan = await planSeasonPublication(client, publicationId, [], {}, { staged: true });
  await client.query(
    'DELETE FROM normalized_records WHERE publication_id=$1 AND dataset_key=ANY($2::text[])',
    [publicationId, plan.expiredKeys],
  );
  await client.query('DELETE FROM datasets WHERE publication_id=$1 AND key=ANY($2::text[])', [
    publicationId,
    plan.expiredKeys,
  ]);
  await client.query(
    'DELETE FROM entity_aliases WHERE publication_id=$1 AND alias=ANY($2::text[])',
    [publicationId, plan.excludedAliases],
  );
  for (const set of plan.sets.filter((set) => set.key === 'seasons' || set.schema === 'Profile')) {
    await client.query(
      'DELETE FROM normalized_records WHERE publication_id=$1 AND dataset_key=$2',
      [publicationId, set.key],
    );
    for (const [ordinal, row] of set.items.entries())
      await client.query(
        'INSERT INTO normalized_records(publication_id,dataset_key,id,ordinal,payload) VALUES($1,$2,$3,$4,$5)',
        [publicationId, set.key, row.id, ordinal, JSON.stringify(row)],
      );
    const metadata = { ...set };
    delete metadata.items;
    await client.query('UPDATE datasets SET metadata=$2 WHERE publication_id=$1 AND key=$3', [
      publicationId,
      JSON.stringify(metadata),
      set.key,
    ]);
  }
  await client.query('UPDATE publications SET provenance=$2 WHERE id=$1', [
    publicationId,
    JSON.stringify({ ...plan.provenance, season_retention: plan.window }),
  ]);
  return plan;
}

export function auditSeasonWindow(keys, seasons, window) {
  validateSeasonWindow(window);
  return {
    window,
    expiredDatasetKeys: keys.filter((key) => !retainedDataset(key, window)),
    expiredCatalogueYears: seasons
      .filter((row) => row.year < window.fromYear || row.year > window.toYear + 1)
      .map((row) => row.year),
    physicalShrinkAssumed: false,
  };
}
