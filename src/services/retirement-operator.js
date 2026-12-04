import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { verifyArchive } from './retention-archive.js';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const fail = (message) => {
  throw new Error(`Retirement operator: ${message}`);
};
const SOURCE_TABLES = [
  'datasets',
  'normalized_records',
  'entity_aliases',
  'enrichment_workspace',
  'publication_dataset_refs',
  'question_documents',
  'question_index_manifests',
];

export function validateApproval(approval, confirmation, manifestSha256, blockers) {
  if (
    approval?.reviewed !== true ||
    !approval.operatorTaskId ||
    !approval.reviewerTaskId ||
    approval.operatorTaskId === approval.reviewerTaskId ||
    approval.approvedPlanHash !== confirmation ||
    approval.manifestSha256 !== manifestSha256
  )
    fail('reviewed approval does not match plan/archive');
  if (blockers.length && approval.acceptedRecoveryBlockersSha256 !== hash(JSON.stringify(blockers)))
    fail('recovery blockers require explicit hash-bound acceptance');
}

export async function checkOperatorHeadroom(client, approval, { reserveBytes = 64000000 } = {}) {
  const age = Date.now() - Date.parse(approval.observedAt);
  if (
    !approval.trafficStopped ||
    approval.inFlightRequests !== 0 ||
    !Number.isFinite(age) ||
    age < 0 ||
    age > 600000 ||
    !['diskBytes', 'diskUsedBytes', 'databaseBytes', 'walBytes'].every(
      (key) => Number.isSafeInteger(approval[key]) && approval[key] >= 0,
    )
  )
    return false;
  const row = (
    await client.query(
      "SELECT pg_database_size(current_database())::text AS database_bytes,(SELECT COALESCE(sum(size),0)::text FROM pg_ls_waldir()) AS wal_bytes,(SELECT COALESCE(json_agg(json_build_object('pid',pid,'role',usename,'applicationName',application_name,'backendStart',backend_start)),'[]'::json) FROM pg_stat_activity WHERE datname=current_database() AND backend_type='client backend' AND pid<>pg_backend_pid()) AS client_sessions",
    )
  ).rows[0];
  const database = Number(row?.database_bytes),
    wal = Number(row?.wal_bytes);
  if (
    ![database, wal].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    !Array.isArray(row.client_sessions)
  )
    return false;
  const platformRoles = new Set([
    'authenticator',
    'supabase_admin',
    'supabase_auth_admin',
    'supabase_storage_admin',
    'supabase_functions_admin',
    'supabase_replication_admin',
  ]);
  if (
    row.client_sessions.some((session) => {
      const poolerAuth =
        session.role === 'pgbouncer' && session.applicationName === 'Supavisor (auth_query)';
      return (
        (!platformRoles.has(session.role) && !poolerAuth) ||
        !approval.platformClientBackends?.some(
          (known) =>
            known.pid === session.pid &&
            known.role === session.role &&
            known.applicationName === session.applicationName &&
            known.reason?.length > 10 &&
            (poolerAuth
              ? known.backendStart === session.backendStart
              : Date.parse(known.backendStart) === Date.parse(session.backendStart)),
        )
      );
    })
  )
    return false;
  const estimatedUsed =
    approval.diskUsedBytes +
    Math.max(0, database - approval.databaseBytes) +
    Math.max(0, wal - approval.walBytes);
  return (
    Number.isSafeInteger(reserveBytes) &&
    reserveBytes >= 0 &&
    estimatedUsed + reserveBytes < approval.diskBytes * 0.9
  );
}

/** Local originals and separately downloaded private objects are independently read. */
export async function prepareRecovery({ archiveDirectory, remoteDirectory, manifestSha256 }) {
  if (!/^[a-f0-9]{64}$/.test(manifestSha256)) fail('invalid manifest checksum');
  if ((await realpath(archiveDirectory)) === (await realpath(remoteDirectory)))
    fail('remote readback must be a separate directory');
  const localBytes = await readFile(join(archiveDirectory, 'manifest.json'));
  const remoteBytes = await readFile(join(remoteDirectory, 'manifest.json'));
  if (hash(localBytes) !== manifestSha256 || hash(remoteBytes) !== manifestSha256)
    fail('manifest checksum mismatch');
  const manifest = JSON.parse(localBytes);
  await verifyArchive(archiveDirectory);
  const publications = new Map(),
    expected = new Map(SOURCE_TABLES.map((t) => [t, new Set()]));
  let keys = 0;
  await verifyArchive(remoteDirectory, {
    onRecord(record) {
      if (record.table === 'publications') publications.set(record.row.id, record.row);
      if (expected.has(record.table)) {
        if (++keys > 2000000) fail('source comparison key budget');
        expected.get(record.table).add(hash(record.json));
      }
    },
  });
  const verifySource = async ({ client, plan }) => {
    let begun = false;
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      begun = true;
      await client.query("SET LOCAL statement_timeout='30s'");
      const headers = (
        await client.query(
          'SELECT id,content_hash,created_at,provenance FROM publications WHERE id=ANY($1::text[])',
          [plan.retireIds],
        )
      ).rows;
      if (headers.length !== plan.retireIds.length) return false;
      for (const header of headers) {
        const original = publications.get(header.id);
        if (
          !original ||
          original.content_hash !== header.content_hash ||
          Date.parse(original.created_at) !== new Date(header.created_at).getTime()
        )
          return false;
        const provenance = { ...header.provenance };
        for (const key of ['retention_retirement', 'retention_class', 'retention_parent'])
          if (!Object.hasOwn(original.provenance, key)) delete provenance[key];
        if (!isDeepStrictEqual(original.provenance, provenance)) return false;
      }
      for (const table of SOURCE_TABLES) {
        await client.query(
          `DECLARE retention_match NO SCROLL CURSOR WITHOUT HOLD FOR SELECT encode(sha256(convert_to(row_to_json(t)::text,'UTF8')),'hex') AS row_hash FROM public.${table} t WHERE publication_id=ANY($1::text[])`,
          [plan.retireIds],
        );
        while (true) {
          const rows = (await client.query('FETCH FORWARD 2000 FROM retention_match')).rows;
          if (!rows.length) break;
          if (rows.some((row) => !expected.get(table).has(row.row_hash))) return false;
        }
        await client.query('CLOSE retention_match');
      }
      return true;
    } finally {
      if (begun) await client.query('ROLLBACK');
    }
  };
  return { manifest, publicationIds: [...publications.keys()], verifySource };
}
