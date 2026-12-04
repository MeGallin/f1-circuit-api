export function loadConfig(env = process.env) {
  const port = Number(env.PORT || 3001);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('PORT must be a valid port.');
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
  let database;
  try {
    database = new URL(env.DATABASE_URL);
  } catch {
    throw new Error('DATABASE_URL is invalid.');
  }
  if (!['postgres:', 'postgresql:'].includes(database.protocol))
    throw new Error('A PostgreSQL DATABASE_URL is required.');
  const origins = (
    env.CORS_ALLOWED_ORIGINS ||
    'https://f1.livenotice.co.uk,http://localhost:5173,http://127.0.0.1:5173'
  )
    .split(',')
    .map((s) => s.trim());
  for (const origin of origins) {
    const url = new URL(origin);
    if (url.origin !== origin || !['https:', 'http:'].includes(url.protocol))
      throw new Error('CORS origins must be exact HTTP origins.');
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(url.hostname))
      throw new Error('Non-local origins require HTTPS.');
  }
  if (env.NODE_ENV === 'production' && env.DATABASE_SSL === 'false')
    throw new Error('Production database connections require TLS.');
  const autoSyncIntervalMs = Number(env.AUTO_SYNC_INTERVAL_MS ?? 900000);
  const autoSyncGraceMs = Number(env.AUTO_SYNC_GRACE_MS ?? 21600000);
  const autoSyncWindowMs = Number(env.AUTO_SYNC_WINDOW_MS ?? 86400000);
  const autoSyncRescanMs = Number(env.AUTO_SYNC_RESCAN_MS ?? 21600000);
  if (!Number.isSafeInteger(autoSyncIntervalMs) || autoSyncIntervalMs < 1000)
    throw new Error('AUTO_SYNC_INTERVAL_MS must be an integer of at least 1000ms.');
  if (!Number.isSafeInteger(autoSyncGraceMs) || autoSyncGraceMs < 0)
    throw new Error('AUTO_SYNC_GRACE_MS must be a non-negative integer.');
  if (!Number.isSafeInteger(autoSyncWindowMs) || autoSyncWindowMs < 1000)
    throw new Error('AUTO_SYNC_WINDOW_MS must be an integer of at least 1000ms.');
  if (!Number.isSafeInteger(autoSyncRescanMs) || autoSyncRescanMs < 1000)
    throw new Error('AUTO_SYNC_RESCAN_MS must be an integer of at least 1000ms.');
  if (
    env.PUBLICATION_RETENTION_ENABLED !== undefined &&
    !['true', 'false'].includes(env.PUBLICATION_RETENTION_ENABLED)
  )
    throw new Error('PUBLICATION_RETENTION_ENABLED must be true or false.');
  if (env.PUBLICATION_RETENTION_ENABLED !== 'false' && database.port && database.port !== '5432')
    throw new Error('Retention requires a session/direct PostgreSQL endpoint on port 5432.');
  return {
    port,
    databaseUrl: env.DATABASE_URL,
    databaseSsl: env.DATABASE_SSL !== 'false',
    databaseSslCaFile: env.DATABASE_SSL_CA_FILE || null,
    origins,
    logLevel: env.LOG_LEVEL || 'info',
    production: env.NODE_ENV === 'production',
    openf1Enabled: env.OPENF1_ENABLED === 'true',
    openaiEnabled: env.OPENAI_ENABLED === 'true',
    openaiApiKey: env.OPENAI_API_KEY || null,
    openaiModel: env.OPENAI_MODEL || 'gpt-5.6-luna',
    openaiReasoningEffort: env.OPENAI_REASONING_EFFORT || 'max',
    openaiTimeoutMs: Number(env.OPENAI_TIMEOUT_MS || 10000),
    openaiEmbeddingModel: env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small',
    questionRagEnabled: env.QUESTION_RAG_ENABLED !== 'false',
    questionTraceFile: env.NODE_ENV !== 'production' ? env.QUESTION_TRACE_FILE || null : null,
    autoSyncEnabled: env.AUTO_SYNC_ENABLED === 'true',
    autoSyncIntervalMs,
    autoSyncGraceMs,
    autoSyncWindowMs,
    autoSyncRescanMs,
    poolSize: 5,
    retentionPolicy: { enabled: env.PUBLICATION_RETENTION_ENABLED !== 'false' },
  };
}
