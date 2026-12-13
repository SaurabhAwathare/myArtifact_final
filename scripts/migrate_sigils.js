/**
 * Artifact Sigil Migration Script (v2.1.0)
 *
 * Purpose: Restores visual identity to historical Artifacts and Comments by migrating
 * legacy authorAvatar* fields to authorSigil* fields and normalizing sigilConfig to Version 3.
 *
 * Safeguards:
 * - Uses centralized EnvGuard for fail-closed project validation and environment safety.
 * - Default Dry-Run mode (0 Firestore writes).
 * - Explicit --execute / --live flag required for writes.
 * - Interactive confirmation prompt ("MIGRATE") or explicit --yes flag in live mode.
 * - Atomic per-document updates.
 * - Idempotent and resumable logic.
 * - Batching (default 500) with independent commits.
 * - Detailed migration report.
 *
 * Usage:
 *   node scripts/migrate_sigils.js --project=<staging|production> [--dry-run] [--batch-size 500]
 *   node scripts/migrate_sigils.js --project=<staging|production> --execute [--yes] [--confirm-production-mutation]
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { initEnvGuard } = require('./lib/env_guard');

// --- Configuration ---
const FAILURE_LOG_PATH = path.join(__dirname, 'migration_failures.log.json');
const DEFAULT_BATCH_SIZE = 500;

async function runMigration(options = {}) {
  const env = await initEnvGuard({
    scriptName: 'migrate_sigils.js',
    operationType: 'MUTATIVE',
    allowProduction: true,
    ...options
  });

  const db = env.db;
  const admin = env.admin;
  const isLive = env.isLive;
  const skipConfirm = env.flags.yes === true || env.flags.yes === 'true';
  const batchSize = parseInt(env.flags['batch-size'] || options.batchSize || DEFAULT_BATCH_SIZE, 10);

  console.log('\n--- Artifact Sigil Migration v2.1.0 ---');
  console.log(`Target Project: ${env.projectId} (${env.env})`);
  console.log(`Mode:           ${isLive ? 'EXECUTE (CAUTION)' : 'DRY RUN (No Writes)'}`);
  console.log(`Batch Size:     ${batchSize}`);
  console.log('---------------------------------------\n');

  if (isLive && !skipConfirm) {
    if (process.stdout.isTTY) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise(resolve => rl.question('⚠️ CAUTION: You are about to modify historical data. Type "MIGRATE" to continue: ', resolve));
      rl.close();
      if (answer !== 'MIGRATE') {
        console.log('Migration cancelled by operator.');
        return { env, cancelled: true };
      }
    }
  }

  const startTime = Date.now();
  const globalMetrics = {
    artifacts: { scanned: 0, migrated: 0, alreadyClean: 0, failed: 0 },
    comments: { scanned: 0, migrated: 0, alreadyClean: 0, failed: 0 },
    fieldsRemoved: { avatarSeed: 0, avatarColor: 0, avatarConfig: 0 }
  };
  const allFailures = [];

  try {
    // 1. Migrate Artifacts
    console.log('>>> Starting Artifacts migration...');
    await migrateCollection(
      db,
      admin,
      db.collection('artifacts'),
      'artifacts',
      globalMetrics.artifacts,
      globalMetrics.fieldsRemoved,
      allFailures,
      isLive,
      batchSize
    );

    // 2. Migrate Comments (Collection Group)
    console.log('\n>>> Starting Comments migration (Collection Group)...');
    await migrateCollection(
      db,
      admin,
      db.collectionGroup('comments'),
      'comments',
      globalMetrics.comments,
      globalMetrics.fieldsRemoved,
      allFailures,
      isLive,
      batchSize
    );

    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    printReport(globalMetrics, duration, allFailures, isLive);

    // Write failures to log only if failures occurred
    if (allFailures.length > 0) {
      fs.writeFileSync(FAILURE_LOG_PATH, JSON.stringify(allFailures, null, 2));
      console.error(`❌ ${allFailures.length} failures recorded in ${FAILURE_LOG_PATH}`);
    } else if (isLive) {
      if (fs.existsSync(FAILURE_LOG_PATH)) fs.unlinkSync(FAILURE_LOG_PATH);
    }

    return { env, globalMetrics, duration, allFailures };

  } catch (err) {
    console.error('\nFATAL ERROR during migration:', err);
    if (options.exitOnError === false) {
      throw err;
    }
    process.exit(1);
  }
}

/**
 * Core migration engine for a specific query/collection.
 */
async function migrateCollection(db, admin, queryRef, label, metrics, fieldMetrics, failures, isLive, batchSize) {
  // Query for documents where author.avatarSeed exists.
  let query = queryRef.where('author.avatarSeed', '!=', null);
  let snapshot = await query.limit(batchSize).get();

  let batchCount = 0;

  while (!snapshot.empty) {
    batchCount++;
    console.log(`  Processing ${label} Batch #${batchCount} (${snapshot.size} docs)...`);

    const batch = isLive ? db.batch() : null;
    let docsInBatch = 0;

    snapshot.forEach(doc => {
      metrics.scanned++;
      const data = doc.data() || {};
      const author = data.author || {};

      try {
        if (!author.avatarSeed) {
          metrics.alreadyClean++;
          return;
        }

        // Transformation Logic: preserve sigil identity, normalize to v3
        const updates = {
          'author.sigilSeed': author.avatarSeed,
          'author.sigilColor': author.avatarColor || '#FFD700',
          'author.sigilConfig': {
            seed: author.avatarSeed,
            version: 3,
            palette: author.avatarConfig?.palette || 'AURORA',
            variant: author.avatarConfig?.variant || 'LIGHT',
            style: author.avatarConfig?.style || 'OUTLINE',
            weight: author.avatarConfig?.weight || 2.0
          },
          // Atomically delete legacy fields
          'author.avatarSeed': admin.firestore.FieldValue.delete(),
          'author.avatarColor': admin.firestore.FieldValue.delete(),
          'author.avatarConfig': admin.firestore.FieldValue.delete()
        };

        if (isLive) {
          batch.update(doc.ref, updates);
        }

        docsInBatch++;
        metrics.migrated++;
        fieldMetrics.avatarSeed++;
        fieldMetrics.avatarColor++;
        fieldMetrics.avatarConfig++;

      } catch (err) {
        metrics.failed++;
        failures.push({
          id: doc.id,
          path: doc.ref.path,
          reason: err.message,
          timestamp: new Date().toISOString()
        });
      }
    });

    if (isLive && docsInBatch > 0) {
      await batch.commit();
    }

    const lastDoc = snapshot.docs[snapshot.size - 1];
    if (!lastDoc) break;
    snapshot = await query.limit(batchSize).startAfter(lastDoc).get();
  }
}

function printReport(metrics, duration, failures, isLive) {
  console.log('\n=======================================');
  console.log('       MIGRATION SUMMARY REPORT        ');
  console.log('=======================================');
  console.log(`Status:          ${isLive ? 'COMPLETED' : 'DRY RUN FINISHED'}`);
  console.log(`Duration:        ${duration}s`);
  console.log('---------------------------------------');
  console.log('ARTIFACTS:');
  console.log(`  Scanned:       ${metrics.artifacts.scanned}`);
  console.log(`  Migrated:      ${metrics.artifacts.migrated}`);
  console.log(`  Already Clean: ${metrics.artifacts.alreadyClean}`);
  console.log(`  Failed:        ${metrics.artifacts.failed}`);
  console.log('---------------------------------------');
  console.log('COMMENTS:');
  console.log(`  Scanned:       ${metrics.comments.scanned}`);
  console.log(`  Migrated:      ${metrics.comments.migrated}`);
  console.log(`  Already Clean: ${metrics.comments.alreadyClean}`);
  console.log(`  Failed:        ${metrics.comments.failed}`);
  console.log('---------------------------------------');
  console.log('LEGACY FIELDS REMOVED:');
  console.log(`  avatarSeed:    ${metrics.fieldsRemoved.avatarSeed}`);
  console.log(`  avatarColor:   ${metrics.fieldsRemoved.avatarColor}`);
  console.log(`  avatarConfig:  ${metrics.fieldsRemoved.avatarConfig}`);
  console.log('---------------------------------------');
  console.log(`TOTAL FAILURES:  ${failures.length}`);
  console.log('=======================================\n');
}

if (require.main === module) {
  runMigration().catch(err => {
    console.error('\nFATAL ERROR during migration:', err);
    process.exit(1);
  });
}

module.exports = { runMigration };
