/**
 * Persona Mapping Backfill Script (v1.1.0)
 *
 * Purpose: Ensures every active user's current anonymousId is registered in the
 * private persona_mapping registry. This is a prerequisite for the Historical UID Migration.
 *
 * Safety Invariants:
 * 1. ZERO mutations during --dry-run.
 * 2. Idempotent: Never overwrites existing mappings.
 * 3. Identity Reset Friendly: Does not touch historical mappings; only adds missing current ones.
 * 4. Verification-first: Mismatches are flagged for review, not corrected automatically.
 * 5. Uses centralized EnvGuard for fail-closed project validation and environment safety.
 *
 * Usage:
 *   node scripts/backfill_persona_mappings.js --project=<staging|production> [--dry-run]
 *   node scripts/backfill_persona_mappings.js --project=<staging|production> --execute [--confirm-production-mutation]
 */

const { initEnvGuard } = require('./lib/env_guard');

async function run(options = {}) {
  const env = await initEnvGuard({
    scriptName: 'backfill_persona_mappings.js',
    operationType: 'MUTATIVE',
    allowProduction: true,
    ...options
  });

  const db = env.db;
  const isLive = env.isLive;

  console.log('\n--- Persona Mapping Backfill ---');
  console.log(`Target Project : ${env.projectId} (${env.env})`);
  console.log(`Execution Mode : ${isLive ? 'EXECUTE (MUTATIVE)' : 'DRY RUN (No Writes)'}`);
  console.log('--------------------------------\n');

  const stats = {
    totalUsers: 0,
    alreadyMapped: 0,
    created: 0,
    mismatched: 0,
    missingId: 0,
    reads: 0,
    writes: 0
  };

  try {
    const usersSnap = await db.collection('users').get();
    stats.reads += usersSnap.size;
    stats.totalUsers = usersSnap.size;

    console.log(`Discovered ${usersSnap.size} user profiles.`);

    for (const userDoc of usersSnap.docs) {
      const uid = userDoc.id;
      const data = userDoc.data() || {};
      const anonId = data.anonymousId;

      if (!anonId || anonId.trim() === '') {
        console.warn(`[STALLED] User ${uid} has no anonymousId.`);
        stats.missingId++;
        continue;
      }

      const mappingRef = db.collection('persona_mapping').doc(anonId);
      const mappingSnap = await mappingRef.get();
      stats.reads++;

      if (mappingSnap.exists) {
        const mappingData = mappingSnap.data() || {};
        if (mappingData.userId === uid) {
          stats.alreadyMapped++;
        } else {
          console.error(`[CONFLICT] Mapping mismatch: ${anonId} points to ${mappingData.userId}, but user is ${uid}`);
          stats.mismatched++;
        }
      } else {
        if (isLive) {
          await mappingRef.set({
            userId: uid,
            updatedAt: env.admin.firestore.FieldValue.serverTimestamp(),
            backfilled: true
          });
          console.log(`[CREATED] Mapped ${anonId} -> ${uid}`);
          stats.created++;
          stats.writes++;
        } else {
          console.log(`[PENDING] Will map ${anonId} -> ${uid}`);
          stats.created++;
        }
      }
    }

    printReport(stats, isLive);
    return { env, stats };

  } catch (err) {
    console.error(`FATAL ERROR: ${err.message}`);
    if (options.exitOnError === false) {
      throw err;
    }
    process.exit(1);
  }
}

function printReport(stats, isLive) {
  console.log('\n--- Backfill Report ---');
  console.log(`Total Users Processed:  ${stats.totalUsers}`);
  console.log(`Already Correctly Mapped: ${stats.alreadyMapped}`);
  console.log(`Newly Created/Pending:   ${stats.created}`);
  console.log(`Mismatched (Stalled):    ${stats.mismatched}`);
  console.log(`Missing ID (Stalled):    ${stats.missingId}`);
  console.log('-----------------------');
  console.log(`Firestore Reads:        ${stats.reads}`);
  console.log(`Firestore Writes:       ${stats.writes}`);

  if (stats.mismatched > 0 || stats.missingId > 0) {
    console.log('VERDICT: READY WITH EXCEPTIONS');
    console.log(`Reason: ${stats.mismatched + stats.missingId} records require manual review.`);
  } else if (stats.created > 0 && !isLive) {
    console.log('VERDICT: DRY RUN SUCCESSFUL');
    console.log('Action: Run with --execute to commit changes.');
  } else {
    console.log('VERDICT: COMPLETED');
  }
  console.log('-----------------------\n');
}

if (require.main === module) {
  run().catch(err => {
    console.error('[FATAL ERROR]', err);
    process.exit(1);
  });
}

module.exports = { run };
