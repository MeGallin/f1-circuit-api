import { mkdir } from 'node:fs/promises';
import { resolve, relative, isAbsolute, dirname } from 'node:path';
import { loadConfig } from '../src/config/env.js';
import { createPool } from '../src/config/database.js';
import { exportDatabaseArchive, verifyArchive, TABLES } from '../src/services/retention-archive.js';

const ROOT =
  'C:/Users/garya/OneDrive/Documents/ChatGPT/F1/database-capacity-2026-11-30/archive-upload';
let pool;
try {
  const [mode, input, ...extra] = process.argv.slice(2);
  if (
    !['--dry-run', '--export', '--verify'].includes(mode) ||
    !input ||
    extra.length ||
    !isAbsolute(input)
  )
    throw new Error('Invalid arguments');
  const directory = resolve(input);
  const scope = relative(resolve(ROOT), directory);
  if (!scope || scope.startsWith('..') || isAbsolute(scope))
    throw new Error('Output outside scope');
  if (mode === '--dry-run') {
    console.log(
      JSON.stringify({
        status: 'dry-run',
        connects: false,
        writes: false,
        tables: TABLES,
        directory,
        snapshot: 'REPEATABLE READ READ ONLY',
        fetchRows: 100,
        rowLimitBytes: 1048576,
        rawChunkBytes: 20971520,
        compressedLimitBytes: 41943040,
        exportRequiresParentOrReviewyApproval: true,
      }),
    );
  } else if (mode === '--verify') {
    const result = await verifyArchive(directory);
    console.log(
      JSON.stringify({ status: 'verified-logical-archive', ...result, fullSqlRestore: false }),
    );
  } else {
    const config = loadConfig();
    if (!config.databaseSsl) throw new Error('TLS required');
    await mkdir(dirname(directory), { recursive: true });
    pool = createPool({ ...config, poolSize: 1 });
    pool.on('error', () => {
      console.error(JSON.stringify({ status: 'failed', code: 'ARCHIVE_POOL_ERROR' }));
      process.exitCode = 1;
    });
    const result = await exportDatabaseArchive(pool, directory);
    console.log(
      JSON.stringify({
        status: 'exported-logical-archive',
        rows: result.validation.verifiedRows,
        parts: result.parts.length,
        knownRecoveryInputsPresent: result.knownRecoveryInputsPresent,
        recoveryBlockers: result.recoveryBlockers.length,
        fullSqlRestore: false,
      }),
    );
  }
} catch {
  console.error(JSON.stringify({ status: 'failed', code: 'RETENTION_ARCHIVE_FAILED' }));
  process.exitCode = 1;
} finally {
  if (pool) {
    try {
      await pool.end();
    } catch {
      console.error(JSON.stringify({ status: 'failed', code: 'RETENTION_ARCHIVE_CLOSE_FAILED' }));
      process.exitCode = 1;
    }
  }
}
