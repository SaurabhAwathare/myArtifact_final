/**
 * Final Cleanup Execution (v1.0.0)
 *
 * Purpose: Permanently deletes the 4 verified stalled legacy records
 * identified during the Social Graph Audit.
 */

const { initEnvGuard } = require('./lib/env_guard');

const TARGET_USERNAMES = ['ancient_trace_91', 'eerie moss', 'projackson190155'];
const TARGET_NOTIFICATION = '5fMW1g8R8Gj7Qoxnuim9';

async function cleanup(options = {}) {
  const env = await initEnvGuard({
    scriptName: 'execute_final_cleanup.js',
    operationType: 'DESTRUCTIVE',
    allowProduction: true,
    ...options
  });

  const db = env.db;
  const isLive = env.isLive;

  console.log('================================================================');
  console.log(' Final Legacy Record Cleanup ');
  console.log('================================================================');
  console.log(`Target Project : ${env.projectId} (${env.env})`);
  console.log(`Execution Mode : ${isLive ? 'EXECUTE (CAUTION)' : 'DRY RUN (No Deletions)'}\n`);

  let foundCount = 0;
  let deletedCount = 0;

  // 1. Target Usernames
  for (const name of TARGET_USERNAMES) {
    const ref = db.collection('usernames').doc(name);
    const snap = await ref.get();
    if (snap.exists) {
      foundCount++;
      if (isLive) {
        await ref.delete();
        console.log(`  [DELETED] username: ${name}`);
        deletedCount++;
      } else {
        console.log(`  [FOUND] username: ${name} (pending deletion)`);
      }
    } else {
      console.log(`  [SKIP] username: ${name} (not found)`);
    }
  }

  // 2. Target Notification
  const notifRef = db.collection('notifications').doc(TARGET_NOTIFICATION);
  const notifSnap = await notifRef.get();
  if (notifSnap.exists) {
    foundCount++;
    if (isLive) {
      await notifRef.delete();
      console.log(`  [DELETED] notification: ${TARGET_NOTIFICATION}`);
      deletedCount++;
    } else {
      console.log(`  [FOUND] notification: ${TARGET_NOTIFICATION} (pending deletion)`);
    }
  } else {
    console.log(`  [SKIP] notification: ${TARGET_NOTIFICATION} (not found)`);
  }

  if (isLive) {
    console.log(`\nCleanup Complete. Total records deleted: ${deletedCount}`);
    if (deletedCount === 4) {
      console.log('VERDICT: SUCCESS (Exact match)');
    } else {
      console.log('VERDICT: PARTIAL SUCCESS (Verify existing state)');
    }
  } else {
    console.log(`\nDry Run Complete. Found ${foundCount} record(s) matching criteria.`);
    console.log('Use --execute / --live to perform actual deletion.');
  }

  return { env, foundCount, deletedCount };
}

if (require.main === module) {
  cleanup().catch((err) => {
    console.error('[FATAL ERROR]', err);
    process.exit(1);
  });
}

module.exports = { cleanup };
