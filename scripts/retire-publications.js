import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { loadConfig } from '../src/config/env.js';
import { createPool } from '../src/config/database.js';
import { assertSessionEndpoint } from '../src/services/maintenance-session.js';
import {
  maintenanceOperation,
  runMaintenanceStep,
  inspectMaintenanceOperation,
} from '../src/services/retention-maintenance.js';
import { readRetentionAudit } from '../src/services/retention-audit.js';
import { retirementPlan, planHash, runRetirement } from '../src/services/publication-retirement.js';
import {
  prepareRecovery,
  validateApproval,
  checkOperatorHeadroom,
} from '../src/services/retirement-operator.js';

let pool;
try {
  const options = {};
  const allowed = new Set([
    '--archive',
    '--remote',
    '--manifest-sha',
    '--plan',
    '--approval',
    '--apply',
    '--phase',
    '--batches',
    '--step',
  ]);
  const args = process.argv.slice(2);
  while (args.length) {
    const key = args.shift(),
      value = args.shift();
    if (!allowed.has(key) || !value || Object.hasOwn(options, key))
      throw new Error('Invalid options');
    options[key] = value;
  }
  for (const key of ['--archive', '--remote'])
    if (!isAbsolute(options[key] || '')) throw new Error('Absolute recovery directories required');
  const prepared = await prepareRecovery({
    archiveDirectory: options['--archive'],
    remoteDirectory: options['--remote'],
    manifestSha256: options['--manifest-sha'],
  });
  const recovery = {
    manifestSha256: options['--manifest-sha'],
    archiveKey: 'f1-retention-archives/2026-11-30/manifest.json',
    publications: prepared.publicationIds,
    localVerified: true,
    remoteVerified: true,
    sourceMatchVerified: true,
  };
  const config = loadConfig();
  assertSessionEndpoint(config);
  if (!config.databaseSsl) throw new Error('TLS required');
  pool = createPool({ ...config, poolSize: 1 });
  pool.on('error', () => {
    process.exitCode = 1;
  });
  if (!options['--apply']) {
    if (options['--approval'] || options['--phase'] || options['--batches'])
      throw new Error('Apply-only options');
    if (options['--step']) {
      if (!isAbsolute(options['--plan'] || ''))
        throw new Error('Reviewed retirement plan required');
      const planFile = JSON.parse(await readFile(options['--plan'], 'utf8'));
      const plan = planFile.plan || planFile;
      const operation = maintenanceOperation(options['--step'], plan, prepared.manifest);
      console.log(
        JSON.stringify(await inspectMaintenanceOperation(pool, operation, plan), null, 2),
      );
    } else {
      const plan = retirementPlan(await readRetentionAudit(pool), recovery);
      console.log(
        JSON.stringify(
          {
            mode: 'DRY_RUN',
            plan,
            confirmation: planHash(plan),
            recoveryBlockers: prepared.manifest.recoveryBlockers,
            fullSqlRestore: false,
          },
          null,
          2,
        ),
      );
    }
  } else {
    if (!isAbsolute(options['--plan'] || '') || !isAbsolute(options['--approval'] || ''))
      throw new Error('Reviewed plan and approval files required');
    const planFile = JSON.parse(await readFile(options['--plan'], 'utf8'));
    const plan = planFile.plan || planFile;
    const approval = JSON.parse(await readFile(options['--approval'], 'utf8'));
    validateApproval(
      approval,
      options['--apply'],
      recovery.manifestSha256,
      prepared.manifest.recoveryBlockers || [],
    );
    let result;
    if (options['--step']) {
      if (options['--phase'] || options['--batches'])
        throw new Error('Maintenance step cannot mix pruning options');
      if (options['--apply'] !== planHash(plan))
        throw new Error('Retirement plan confirmation mismatch');
      result = await runMaintenanceStep(pool, {
        operation: maintenanceOperation(options['--step'], plan, prepared.manifest),
        plan,
        prepared,
        remoteDirectory: options['--remote'],
        approval,
      });
    } else
      result = await runRetirement(pool, {
        enabled: true,
        phase: options['--phase'] || 'mark',
        plan,
        confirmation: options['--apply'],
        recovery: {
          ...recovery,
          approvedBy: approval.reviewerTaskId,
          trafficStopped: approval.trafficStopped,
        },
        verifyRecovery: async (context) =>
          (await checkOperatorHeadroom(context.client, approval, {
            reserveBytes: (options['--phase'] || 'mark') === 'mark' ? 16000000 : 64000000,
          })) && (await prepared.verifySource(context)),
        checkHeadroom: ({ client }) => checkOperatorHeadroom(client, approval),
        maxBatches: Number(options['--batches'] || 1000),
        batchSize: 1000,
        onProgress: (progress) =>
          console.error(JSON.stringify({ status: 'retirement-progress', ...progress })),
      });
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error(
    JSON.stringify({
      status: 'failed',
      code: 'RETIREMENT_OPERATOR_FAILED',
      ...(error.committedRetirementBatches
        ? { committedBatches: error.committedRetirementBatches }
        : {}),
      ...(error.maintenanceMayHaveCommitted ? { maintenanceMayHaveCommitted: true } : {}),
      ...(error.maintenanceOutcomeUnknown ? { maintenanceOutcomeUnknown: true } : {}),
      ...(error.retirementOutcomeUnknown ? { retirementOutcomeUnknown: true } : {}),
      ...(error.retirementMayHaveCommitted ? { retirementMayHaveCommitted: true } : {}),
      ...(error.cleanupFailed ? { cleanupFailed: true, connectionDiscarded: true } : {}),
      ...(/^(Retirement operator:|Retention maintenance:|Publication retirement:|Verified TLS|PostgreSQL backend|Maintenance session|Maintenance advisory)/.test(
        error.message || '',
      )
        ? { reason: error.message }
        : {}),
    }),
  );
  process.exitCode = 1;
} finally {
  if (pool)
    try {
      await pool.end();
    } catch {
      console.error(JSON.stringify({ status: 'failed', code: 'RETIREMENT_OPERATOR_CLOSE_FAILED' }));
      process.exitCode = 1;
    }
}
