/**
 * Administrative script to backfill private suppression markers for existing reports (v1.1.0)
 *
 * Performs a safe "touch" on report documents to trigger the onReportWrite Cloud Function.
 * Uses centralized EnvGuard for project validation, credential checking, and dry-run safety.
 *
 * Usage:
 *   node scripts/backfill_report_markers.js --project=<staging|production> [--dry-run]
 *   node scripts/backfill_report_markers.js --project=<staging|production> --execute [--confirm-production-mutation]
 */

const { initEnvGuard } = require('./lib/env_guard');

async function backfillReportMarkers(options = {}) {
    const env = await initEnvGuard({
        scriptName: 'backfill_report_markers.js',
        operationType: 'MUTATIVE',
        allowProduction: true,
        ...options
    });

    const db = env.db;
    const isLive = env.isLive;
    const FieldValue = env.admin.firestore.FieldValue;

    console.log('================================================================');
    console.log(' Starting Safety Sync Reconciliation (Backfill) ');
    console.log('================================================================');
    console.log(`Target Project : ${env.projectId} (${env.env})`);
    console.log(`Execution Mode : ${isLive ? 'EXECUTE (MUTATIVE)' : 'DRY RUN (No Writes)'}\n`);

    const reportsRef = db.collection('reports');
    let lastDoc = null;
    let totalProcessed = 0;
    let totalSkipped = 0;

    while (true) {
        // Use document ID ordering for stable pagination
        let query = reportsRef.orderBy('__name__').limit(500);
        if (lastDoc) {
            query = query.startAfter(lastDoc);
        }

        const snapshot = await query.get();
        if (snapshot.empty) {
            break;
        }

        const batch = isLive ? db.batch() : null;
        let batchUpdateCount = 0;

        snapshot.docs.forEach(doc => {
            const data = doc.data() || {};

            // Skip documents that have already been reconciled in a previous run
            if (!data._reconciledAt) {
                if (isLive) {
                    batch.update(doc.ref, {
                        '_reconciledAt': FieldValue.serverTimestamp()
                    });
                }
                batchUpdateCount++;
            } else {
                totalSkipped++;
            }
            lastDoc = doc;
        });

        if (batchUpdateCount > 0) {
            if (isLive) {
                await batch.commit();
            }
            totalProcessed += batchUpdateCount;
            console.log(`Processed batch: ${batchUpdateCount} ${isLive ? 'updated' : 'would update'}, ${snapshot.size - batchUpdateCount} skipped. Total ${isLive ? 'updated' : 'pending'}: ${totalProcessed}`);
        } else {
            console.log(`Batch of ${snapshot.size} already reconciled. Skipping.`);
        }

        // Small delay to ensure we don't overwhelm the write throughput limits
        await new Promise(resolve => setTimeout(resolve, 200));

        if (snapshot.size < 500) {
            break;
        }
    }

    console.log('\n--- Backfill Summary ---');
    console.log(`Mode: ${isLive ? 'EXECUTE' : 'DRY RUN'}`);
    console.log(`Total Reports ${isLive ? 'Updated' : 'Pending'}: ${totalProcessed}`);
    console.log(`Total Reports Skipped: ${totalSkipped}`);
    console.log('Reconciliation Complete.\n');

    return { env, totalProcessed, totalSkipped };
}

if (require.main === module) {
    backfillReportMarkers().catch(err => {
        console.error('Reconciliation FATAL ERROR:', err);
        process.exit(1);
    });
}

module.exports = { backfillReportMarkers };
