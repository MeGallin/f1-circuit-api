import { loadConfig } from '../src/config/env.js';
import { createPool } from '../src/config/database.js';
import { readRetentionAudit } from '../src/services/retention-audit.js';

let pool;
try {
  if (process.argv.length !== 2) throw new Error('No options accepted');
  const config = loadConfig();
  if (!config.databaseSsl) throw new Error('TLS required');
  pool = createPool({ ...config, poolSize: 1 });
  console.log(JSON.stringify(await readRetentionAudit(pool), null, 2));
} catch {
  console.error(JSON.stringify({ status: 'failed', code: 'RETENTION_AUDIT_FAILED' }));
  process.exitCode = 1;
} finally {
  if (pool) {
    try {
      await pool.end();
    } catch {
      console.error(JSON.stringify({ status: 'failed', code: 'RETENTION_AUDIT_CLOSE_FAILED' }));
      process.exitCode = 1;
    }
  }
}
