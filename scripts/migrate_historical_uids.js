/**
 * Artifact Legacy UID Migration Script (v1.2.0)
 *
 * Purpose: Sanitizes historical social data by removing stable Firebase UIDs from
 * public and social Firestore documents, ensuring historical persona boundaries.
 *
 * COLLECTIONS:
 * - artifacts (userId)
 * - comments (creatorId)
 * - artifact_reactions (userId)
 * - notifications (userId, actorId)
 * - usernames (uid)
 *
 * SAFETY INVARIANTS:
 * 1. ZERO mutations during --dry-run.
 * 2. Deterministic Attribution: Prove AuthorSnapshot + persona_mapping consistency.
 * 3. Identity Reset Awareness: Never substitute current persona for historical records.
 * 4. Audit-First: Record snapshot before mutation.
 */

const { initEnvGuard } = require('./lib/env_guard');

const STATES = {
  DISCOVERED: 'DISCOVERED',
  VERIFIED: 'VERIFIED',
  SANITIZED: 'SANITIZED',
  COMPLETED: 'COMPLETED',
  STALLED_AMBIGUOUS: 'STALLED_AMBIGUOUS',
  STALLED_ORPHANED: 'STALLED_ORPHANED',
  STALLED_MAPPING_MISSING: 'STALLED_MAPPING_MISSING'
};

const COLLECTIONS = [
  { name: 'artifacts', uidField: 'userId', hasSnapshot: true },
  { name: 'comments', uidField: 'creatorId', isGroup: true, hasSnapshot: true },
  { name: 'artifact_reactions', uidField: 'userId', hasSnapshot: false, anonField: 'authorAnonymousId' },
  { name: 'notifications', uidField: 'userId', hasSnapshot: false, actorField: 'actorId' },
  { name: 'usernames', uidField: 'uid', hasSnapshot: false }
];

async function run(options = {}) {
  const env = await initEnvGuard({
    scriptName: 'migrate_historical_uids.js',
    operationType: 'MUTATIVE',
    allowProduction: true,
    ...options
  });

  if (env.flags.help) {
    console.log(`
Usage: node migrate_historical_uids.js --project=<staging|production> [options]

Options:
  --project       Target environment ('staging' or 'production'). Required.
  --execute       Perform mutations (Firestore).
  --dry-run       Inventory only, no writes (Default).
  --rollback      Restore legacy metadata from audit record.
  --collection    Specific collection to scan (optional).
  --confirm-production-mutation  Required for live execution on Production.
  --help          Show this message.
    `);
    if (options.exitOnError !== false) {
      process.exit(0);
    }
    return;
  }

  const db = env.db;
  const admin = env.admin;
  const isLive = env.isLive;
  const isRollback = env.flags.rollback === true || env.flags.rollback === 'true';

  console.log('\n================================================================');
  console.log(' Artifact Legacy UID Migration ');
  console.log('================================================================');
  console.log(`Target Project : ${env.projectId} (${env.env})`);
  console.log(`Execution Mode : ${isLive ? (isRollback ? 'ROLLBACK' : 'EXECUTE (CAUTION)') : 'DRY RUN'}`);
  console.log('----------------------------------------------------------------\n');

  if (isRollback) {
    const stats = await performRollback(db, isLive);
    return { env, stats };
  } else {
    const stats = await performMigration(db, admin, env.flags, isLive);
    return { env, stats };
  }
}

async function performMigration(db, admin, flags, isLive) {
  const stats = {
    total: 0,
    deterministicallyMapped: 0,
    mutated: 0,
    ambiguous: 0,
    mappingMissing: 0,
    orphaned: 0,
    alreadySanitized: 0,
    reads: 0,
    writes: 0
  };

  const targetCollections = flags.collection
    ? COLLECTIONS.filter(c => c.name === flags.collection)
    : COLLECTIONS;

  for (const coll of targetCollections) {
    console.log(`Scanning collection: ${coll.name}...`);

    let query;
    if (coll.isGroup) {
      query = db.collectionGroup(coll.name);
    } else {
      query = db.collection(coll.name);
    }

    const snapshot = await query.get();
    stats.reads += snapshot.size;

    for (const doc of snapshot.docs) {
      const data = doc.data();
      const uid = data[coll.uidField];

      if (!uid) {
        stats.alreadySanitized++;
        continue;
      }

      stats.total++;

      const resolution = await resolveHistoricalPersona(db, doc, coll, stats);

      if (resolution.state === STATES.VERIFIED && isLive) {
        await executeSanitization(db, admin, doc, coll, resolution.anonId, stats);
      }
    }
  }

  printReport(stats, isLive);
  return stats;
}

async function resolveHistoricalPersona(db, doc, coll, stats) {
  const data = doc.data();
  const uid = data[coll.uidField];

  // 1. Verify UID exists
  const userRef = db.collection('users').doc(uid);
  const userSnap = await userRef.get();
  stats.reads++;

  if (!userSnap.exists) {
    stats.orphaned++;
    return { state: STATES.STALLED_ORPHANED };
  }

  // 2. Extract Persona
  let anonId = null;
  if (coll.hasSnapshot) {
    anonId = data.author?.anonymousId;
  } else if (coll.anonField) {
    anonId = data[coll.anonField];
  } else if (coll.actorField) {
    anonId = data[coll.actorField];
  }

  if (!anonId) {
    stats.ambiguous++;
    return { state: STATES.STALLED_AMBIGUOUS };
  }

  // 3. Verify Mapping
  const mappingRef = db.collection('persona_mapping').doc(anonId);
  const mappingSnap = await mappingRef.get();
  stats.reads++;

  if (!mappingSnap.exists) {
    stats.mappingMissing++;
    return { state: STATES.STALLED_MAPPING_MISSING };
  }

  if (mappingSnap.data().userId !== uid) {
    stats.ambiguous++;
    return { state: STATES.STALLED_AMBIGUOUS };
  }

  stats.deterministicallyMapped++;
  return { state: STATES.VERIFIED, anonId };
}

async function executeSanitization(db, admin, doc, coll, anonId, stats) {
  const uid = doc.data()[coll.uidField];
  const auditId = `${coll.name}_${doc.id}`;
  const auditRef = db.collection('migration_audit').doc(auditId);

  try {
    await db.runTransaction(async (transaction) => {
      // 1. Create Audit Record (Snapshot)
      transaction.set(auditRef, {
        documentId: doc.id,
        collection: coll.name,
        originalUid: uid,
        resolvedPersona: anonId,
        state: STATES.SANITIZED,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      // 2. Sanitize Document (Remove UID)
      transaction.update(doc.ref, {
        [coll.uidField]: admin.firestore.FieldValue.delete(),
        sanitizedAt: admin.firestore.FieldValue.serverTimestamp(),
        migrationState: 'COMPLETED'
      });
    });

    console.log(`[DONE] Sanitized ${coll.name}/${doc.id}`);
    stats.mutated++;
    stats.writes += 2;
  } catch (err) {
    console.error(`[ERROR] Failed to sanitize ${doc.id}: ${err.message}`);
  }
}

function printReport(stats, isLive) {
  console.log('\n--- Migration Report ---');
  console.log(`Processed: ${stats.total}`);
  console.log(`Deterministic: ${stats.deterministicallyMapped}`);
  console.log(`Mutated: ${stats.mutated}`);
  console.log(`Stalled (Ambiguous): ${stats.ambiguous}`);
  console.log(`Stalled (Orphaned): ${stats.orphaned}`);
  console.log(`Stalled (Mapping Missing): ${stats.mappingMissing}`);
  console.log(`Already Sanitized: ${stats.alreadySanitized}`);
  console.log('------------------------');
  console.log(`Reads: ${stats.reads}`);
  console.log(`Writes: ${stats.writes}`);
  console.log(`Mode: ${isLive ? 'EXECUTE' : 'DRY RUN'}`);
  console.log('------------------------\n');
}

async function performRollback(db, isLive) {
  const auditSnap = await db.collection('migration_audit').get();
  console.log(`Found ${auditSnap.size} audit records for rollback.`);

  let restoredCount = 0;
  for (const auditDoc of auditSnap.docs) {
    const audit = auditDoc.data();
    const coll = COLLECTIONS.find(c => c.name === audit.collection);

    if (!coll) continue;

    const docRef = db.collection(coll.name).doc(audit.documentId);
    const docSnap = await docRef.get();

    if (docSnap.exists) {
      if (isLive) {
        await docRef.update({
          [coll.uidField]: audit.originalUid
        });
        restoredCount++;
        console.log(`[ROLLBACK] Restored ${coll.name}/${audit.documentId}`);
      } else {
        console.log(`[WOULD ROLLBACK] ${coll.name}/${audit.documentId}`);
      }
    }
  }

  return { totalAuditRecords: auditSnap.size, restoredCount };
}

if (require.main === module) {
  run().catch((err) => {
    console.error('[FATAL ERROR]', err);
    process.exit(1);
  });
}

module.exports = { run };
