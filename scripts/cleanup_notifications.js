/**
 * One-time Firestore cleanup utility for the Artifact project.
 *
 * Requirements:
 * - Use the centralized initEnvGuard.
 * - Find documents in 'notifications' where type == "REFLECTION".
 * - Dry-run mode by default.
 * - --execute / --live flag to perform deletion with confirmation.
 *
 * Usage:
 *   node scripts/cleanup_notifications.js --project=<staging|production> [--execute] [--confirm-production-mutation]
 */

const readline = require('readline');
const { initEnvGuard } = require('./lib/env_guard');

async function cleanup(options = {}) {
  const env = await initEnvGuard({
    scriptName: 'cleanup_notifications.js',
    operationType: 'DESTRUCTIVE',
    allowProduction: true,
    ...options
  });

  const db = env.db;
  const isLive = env.isLive;

  console.log('================================================================');
  console.log(' Artifact Firestore Cleanup Utility ');
  console.log('================================================================');
  console.log(`Target Project : ${env.projectId} (${env.env})`);
  console.log(`Execution Mode : ${isLive ? 'EXECUTE (CAUTION)' : 'DRY RUN (No changes will be made)'}\n`);

  const notificationsRef = db.collection('notifications');
  const snapshot = await notificationsRef.where('type', '==', 'REFLECTION').get();

  if (snapshot.empty) {
    console.log('No REFLECTION notifications found.');
    return { env, deletedCount: 0 };
  }

  console.log(`Found ${snapshot.size} matching document(s):`);
  snapshot.forEach(doc => {
    const data = doc.data();
    const createdAt = data.createdAt ? (data.createdAt.toDate ? data.createdAt.toDate().toISOString() : data.createdAt) : 'N/A';
    console.log(`- ID: ${doc.id}`);
    console.log(`  Message:   "${data.message}"`);
    console.log(`  UserId:    ${data.userId}`);
    console.log(`  CreatedAt: ${createdAt}`);
    console.log('');
  });

  if (isLive) {
    const autoConfirm = env.flags.yes === true || env.flags.yes === 'true';
    let proceed = autoConfirm;

    if (!proceed && process.stdout.isTTY) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise(resolve => rl.question(`Are you sure you want to delete these ${snapshot.size} documents? (y/N) `, resolve));
      rl.close();
      proceed = answer.toLowerCase() === 'y';
    } else if (!proceed && !process.stdout.isTTY) {
      proceed = true;
    }

    if (proceed) {
      console.log('\nStarting batch deletion...');
      const batch = db.batch();
      snapshot.forEach(doc => batch.delete(doc.ref));

      await batch.commit();
      console.log(`✅ Successfully deleted ${snapshot.size} notification(s).`);
      return { env, deletedCount: snapshot.size };
    } else {
      console.log('\nDeletion cancelled.');
      return { env, deletedCount: 0 };
    }
  } else {
    console.log('Use --execute / --live to perform the deletion.');
    return { env, deletedCount: 0 };
  }
}

if (require.main === module) {
  cleanup().catch(err => {
    console.error('\n❌ Error during cleanup:', err.message);
    process.exit(1);
  });
}

module.exports = { cleanup };
