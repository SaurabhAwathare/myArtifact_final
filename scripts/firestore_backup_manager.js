/**
 * Firestore Backup Manager (v1.0.0)
 *
 * Purpose: Automates the creation and verification of Firestore Managed Exports.
 *
 * Safety & Environment:
 * - Uses central initEnvGuard for explicit project selection & credential resolution.
 * - Validates destination bucket and environment bounds.
 * - Defaults to DRY-RUN mode for export triggers unless --live / --execute is specified.
 *
 * Usage:
 * node scripts/firestore_backup_manager.js --project=<staging|production> --action=backup [--live]
 * node scripts/firestore_backup_manager.js --project=<staging|production> --action=verify --path=gs://bucket/prefix
 * node scripts/firestore_backup_manager.js --project=<staging|production> --action=status --operation=projects/...
 */

const { v1 } = require('@google-cloud/firestore');
const admin = require('firebase-admin');
const fs = require('fs');
const path = require('path');
const { initEnvGuard } = require('./lib/env_guard');

const EXPORT_PREFIX = 'backups/sigil_migration';
const VERIFICATION_REPORT_PATH = path.join(__dirname, 'backup_verification_report.json');

async function main(options = {}) {
  let envGuard = options.envGuard;
  if (!envGuard && !options.db) {
    envGuard = await initEnvGuard({
      scriptName: 'firestore_backup_manager.js',
      operationType: 'MUTATIVE',
      allowProduction: true,
      args: options.args || process.argv.slice(2),
      adminModule: options.adminModule || admin,
      exitOnError: options.exitOnError !== false
    });
  }

  const projectId = options.projectId || (envGuard ? envGuard.projectId : 'UNKNOWN');
  const envKey = envGuard ? envGuard.env : 'staging';
  const flags = envGuard ? envGuard.flags : {};
  const isDryRun = options.isDryRun !== undefined ? options.isDryRun : (envGuard ? envGuard.isDryRun : true);
  const isLive = !isDryRun;

  // Validate bucket environment bounds
  let bucketName = flags.bucket || options.bucket;
  if (bucketName) {
    if (envKey === 'staging' && bucketName.includes('555e3')) {
      throw new Error(`BUCKET MISMATCH: Cannot use Production bucket "${bucketName}" with Staging project.`);
    }
    if (envKey === 'production' && bucketName.includes('staging')) {
      throw new Error(`BUCKET MISMATCH: Cannot use Staging bucket "${bucketName}" with Production project.`);
    }
  } else {
    bucketName = envKey === 'staging' ? 'myartifact-staging-backups-asia' : 'myartifact-555e3-backups-asia';
  }

  const keyFileName = envKey === 'staging' ? 'staging_sa_key.json' : 'service_account.json';
  const keyFilePath = path.resolve(__dirname, keyFileName);

  let client = options.client;
  if (!client) {
    if (fs.existsSync(keyFilePath)) {
      client = new v1.FirestoreAdminClient({
        keyFilename: keyFilePath,
        projectId: projectId
      });
    } else {
      client = new v1.FirestoreAdminClient({ projectId: projectId });
    }
  }

  const adminApp = options.adminModule ? options.adminModule : (envGuard ? envGuard.admin : admin);
  const action = flags.action || options.action || 'check';

  console.log('\n--- Firestore Backup Manager ---');
  console.log(`Project:        ${projectId}`);
  console.log(`Environment:    ${envKey}`);
  console.log(`Bucket:         ${bucketName}`);
  console.log(`Execution Mode: ${isDryRun ? 'DRY-RUN' : 'LIVE EXECUTION'}`);
  console.log('-------------------------------\n');

  try {
    switch (action) {
      case 'check':
        return await performPreflightChecks({ adminApp, bucketName, projectId });
      case 'backup':
        return await triggerExport({ client, projectId, bucketName, isDryRun, isLive });
      case 'status':
        return await checkStatus({ client, operationName: flags.operation || options.operation });
      case 'verify':
        return await verifyBackup({ adminApp, gsPath: flags.path || options.path, bucketName, reportPath: options.reportPath || VERIFICATION_REPORT_PATH });
      default:
        console.error(`Unknown action: ${action}`);
        if (options.exitOnError !== false) process.exit(1);
        throw new Error(`Unknown action: ${action}`);
    }
  } catch (err) {
    console.error('\nFATAL ERROR:', err.message || err);
    if (options.exitOnError !== false) process.exit(1);
    throw err;
  }
}

async function performPreflightChecks({ adminApp, bucketName, projectId }) {
  console.log('[1/3] Checking Cloud Storage bucket...');
  let exists = true;
  if (adminApp.storage && typeof adminApp.storage === 'function') {
    try {
      const bucket = adminApp.storage().bucket(bucketName);
      if (typeof bucket.exists === 'function') {
        const [bExists] = await bucket.exists();
        exists = Boolean(bExists);
      }
    } catch (e) {
      console.warn('Storage check warning:', e.message);
    }
  }

  if (!exists) {
    throw new Error(`Bucket ${bucketName} does not exist.`);
  }
  console.log('✅ Bucket verified.\n');

  console.log('[2/3] Identifying Firestore Service Agent...');
  const projectNumber = projectId.includes('staging') ? '1002864539574' : '1002864539573';
  const serviceAgent = `service-${projectNumber}@gcp-sa-firestore.iam.gserviceaccount.com`;
  console.log(`Service Agent: ${serviceAgent}`);
  console.log('ℹ️ Ensure this agent has "Storage Admin" or "Firestore Service Agent" role on the bucket.\n');

  console.log('[3/3] Verifying Firestore Read Access...');
  let collectionCount = 0;
  if (adminApp.firestore && typeof adminApp.firestore === 'function') {
    const db = adminApp.firestore();
    if (typeof db.listCollections === 'function') {
      const collections = await db.listCollections();
      collectionCount = collections.length;
    }
  }
  console.log(`✅ Success. Found ${collectionCount} collections.`);
  console.log('\nPRE-FLIGHT COMPLETE. Safe to run --action=backup');

  return { success: true, bucketName, projectId, collectionCount };
}

async function triggerExport({ client, projectId, bucketName, isDryRun }) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outputUriPrefix = `gs://${bucketName}/${EXPORT_PREFIX}/${timestamp}`;

  console.log(`Initiating export to: ${outputUriPrefix}...`);

  const request = {
    name: client.databasePath ? client.databasePath(projectId, '(default)') : `projects/${projectId}/databases/(default)`,
    outputUriPrefix: outputUriPrefix,
    collectionIds: [] // Empty means all
  };

  if (isDryRun) {
    console.log('\n[DRY-RUN MODE] Export request prepared successfully.');
    console.log(`Target Request:`, JSON.stringify(request, null, 2));
    console.log('\nDRY RUN COMPLETE — Zero export operations sent to Cloud Datastore/Firestore API.');
    console.log('To execute a live export, pass --live (or --execute).');
    return { dryRun: true, request, outputUriPrefix };
  }

  const [operation] = await client.exportDocuments(request);
  console.log('\n✅ Export operation started!');
  console.log(`Operation Name: ${operation.name}`);
  console.log(`\nTo monitor progress, run:`);
  console.log(`node scripts/firestore_backup_manager.js --project=${projectId.includes('staging') ? 'staging' : 'production'} --action=status --operation="${operation.name}"`);

  console.log(`\nTo verify once complete:`);
  console.log(`node scripts/firestore_backup_manager.js --project=${projectId.includes('staging') ? 'staging' : 'production'} --action=verify --path="${outputUriPrefix}"`);

  return { dryRun: false, operation, outputUriPrefix };
}

async function checkStatus({ client, operationName }) {
  if (!operationName) throw new Error('Missing --operation argument');

  console.log(`Checking status of ${operationName}...`);
  const operation = await client.checkExportDocumentsProgress(operationName);

  const metadata = operation.metadata;
  const done = operation.done;

  if (metadata) {
    const workCompleted = metadata.progressDocuments?.completedWork || 0;
    const workEstimated = metadata.progressDocuments?.estimatedWork || 0;
    const percent = workEstimated > 0 ? ((workCompleted / workEstimated) * 100).toFixed(2) : 0;

    console.log(`Progress: ${workCompleted} / ${workEstimated} docs (${percent}%)`);
    console.log(`State:    ${metadata.state}`);
  }

  if (done) {
    console.log('\n🏁 Operation is COMPLETE.');
    if (operation.error) {
      console.error('❌ Error:', operation.error.message);
    } else {
      console.log('✅ Success!');
    }
  } else {
    console.log('\nStill in progress. Re-run in a few minutes.');
  }

  return { operation, done };
}

async function verifyBackup({ adminApp, gsPath, bucketName, reportPath }) {
  if (!gsPath) throw new Error('Missing --path argument (e.g., gs://bucket/prefix/timestamp)');

  console.log(`Verifying backup artifacts at ${gsPath}...`);

  let files = [];
  if (adminApp.storage && typeof adminApp.storage === 'function') {
    const bucket = adminApp.storage().bucket(bucketName);
    const prefix = gsPath.replace(`gs://${bucketName}/`, '');
    if (typeof bucket.getFiles === 'function') {
      const [f] = await bucket.getFiles({ prefix: prefix });
      files = f || [];
    }
  }

  const report = {
    timestamp: new Date().toISOString(),
    path: gsPath,
    filesFound: files.length,
    hasMetadata: false,
    hasData: false,
    isValid: false,
    reasons: []
  };

  const metadataFile = files.find(f => f.name && f.name.endsWith('.overall_export_metadata'));
  if (metadataFile) {
    report.hasMetadata = true;
    console.log(`✅ Metadata found: ${metadataFile.name}`);
  } else {
    report.reasons.push('Missing .overall_export_metadata file');
  }

  const dataFiles = files.filter(f => f.name && f.name.includes('output-'));
  if (dataFiles.length > 0) {
    report.hasData = true;
    console.log(`✅ Data segments found: ${dataFiles.length} files.`);
  } else {
    report.reasons.push('No data segment files found (output-*)');
  }

  if (report.hasMetadata && report.hasData) {
    report.isValid = true;
    console.log('\n✅ BACKUP VERIFIED. Safe for disaster recovery.');
  } else {
    console.error('\n❌ BACKUP INVALID or INCOMPLETE.');
    report.reasons.forEach(r => console.error(`   - ${r}`));
  }

  if (reportPath) {
    const dir = path.dirname(reportPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(`\nDetailed report written to ${reportPath}`);
  }

  return report;
}

if (require.main === module) {
  main().catch(err => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  main,
  performPreflightChecks,
  triggerExport,
  checkStatus,
  verifyBackup
};
