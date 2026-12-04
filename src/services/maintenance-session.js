export function assertSessionEndpoint(config) {
  const url = new URL(config.databaseUrl);
  if (!config.databaseSsl || (url.port && url.port !== '5432'))
    throw new Error('Verified TLS session/direct PostgreSQL endpoint required');
}

export async function verifySessionBackend(client) {
  const pid = async () =>
    Number((await client.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid);
  const before = await pid();
  if (!Number.isInteger(before) || before < 1)
    throw new Error('Missing PostgreSQL session identity');
  let transaction = false;
  try {
    await client.query('BEGIN READ ONLY');
    transaction = true;
    const inside = await pid();
    await client.query('COMMIT');
    transaction = false;
    const after = await pid();
    if (before !== inside || before !== after)
      throw Object.assign(new Error('PostgreSQL backend changed across commits'), {
        discardConnection: true,
      });
    return before;
  } catch (error) {
    error.discardConnection = true;
    if (transaction)
      try {
        await client.query('ROLLBACK');
      } catch {
        /* Preserve original session-probe error. */
      }
    throw error;
  }
}

export async function assertBackendIdentity(client, expected) {
  const actual = Number((await client.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid);
  if (actual !== expected)
    throw Object.assign(new Error('Maintenance session identity changed'), {
      discardConnection: true,
    });
}

export async function assertHeldLocks(client, keys) {
  const count = Number(
    (
      await client.query(
        "SELECT count(DISTINCT objid)::int AS locks FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory' AND granted AND classid=0 AND objsubid=1 AND objid=ANY($1::oid[])",
        [keys],
      )
    ).rows[0]?.locks,
  );
  if (count !== keys.length)
    throw Object.assign(new Error('Maintenance advisory lock ownership changed'), {
      discardConnection: true,
    });
}

export async function releaseSessionLocks(client, keys) {
  let verified = true;
  for (const key of [...keys].reverse()) {
    try {
      if (
        (await client.query('SELECT pg_advisory_unlock($1)', [key])).rows[0]?.pg_advisory_unlock !==
        true
      )
        verified = false;
    } catch {
      verified = false;
    }
  }
  return verified;
}
