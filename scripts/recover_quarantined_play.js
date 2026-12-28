/**
 * Quarantine Recovery Runner CLI & Module
 * Parses CLI arguments and executes quarantine play record recovery.
 */

let admin;
try {
  admin = require("firebase-admin");
} catch (_e) {
  admin = require("../functions/node_modules/firebase-admin");
}

let recoverQuarantinedPlayEvent;
try {
  recoverQuarantinedPlayEvent = require("../functions/lib/play_aggregation").recoverQuarantinedPlayEvent;
} catch (_e) {
  recoverQuarantinedPlayEvent = require("../functions/src/play_aggregation").recoverQuarantinedPlayEvent;
}

function parseArgs(argsArray) {
  const rawArgs = argsArray || [];
  const map = {};

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        const key = arg.substring(2, eqIdx);
        const val = arg.substring(eqIdx + 1);
        map[key] = val;
      } else {
        const key = arg.substring(2);
        const next = rawArgs[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          map[key] = next;
          i++;
        } else {
          map[key] = "true";
        }
      }
    }
  }

  const playId = map["playId"] || map["play-id"];
  if (!playId || typeof playId !== "string" || !playId.trim()) {
    throw new Error("[RUNNER_ARG_ERROR] --playId <string> is required. Missing or empty play ID.");
  }

  const operatorUid = map["operatorUid"] || map["operator"];
  if (!operatorUid || typeof operatorUid !== "string" || !operatorUid.trim()) {
    throw new Error("[RUNNER_ARG_ERROR] --operatorUid <string> is required to establish operator auditability.");
  }

  const rawCounter = map["expectedRepairedCounter"] !== undefined ? map["expectedRepairedCounter"] : map["expected-repaired-counter"];
  if (rawCounter === undefined || rawCounter === null || rawCounter === "true") {
    throw new Error("[RUNNER_ARG_ERROR] --expectedRepairedCounter <integer> is required.");
  }

  const parsedCounter = Number(rawCounter);
  if (isNaN(parsedCounter) || !Number.isInteger(parsedCounter) || parsedCounter < 0) {
    throw new Error(`[RUNNER_ARG_ERROR] --expectedRepairedCounter must be a non-negative safe integer (>= 0). Received: '${rawCounter}'.`);
  }

  const projectId = map["projectId"] || map["project"];
  if (!projectId || typeof projectId !== "string" || !projectId.trim()) {
    throw new Error("[RUNNER_ARG_ERROR] --projectId <string> is required. Unintended or implicit environment selection is strictly prohibited.");
  }

  const hasLive = map["live"] === "true" || map["live"] === true;
  const hasDryRun = map["dry-run"] === "true" || map["dryRun"] === "true" || map["dry-run"] === true || map["dryRun"] === true;

  let isLive = false;
  let isDryRun = true;

  if (hasLive && !hasDryRun) {
    isLive = true;
    isDryRun = false;
  }

  const recoveryNotes = map["notes"] || "Operator authorized quarantine recovery";
  const nowMs = map["nowMs"] ? Number(map["nowMs"]) : undefined;

  return {
    playId: playId.trim(),
    operatorUid: operatorUid.trim(),
    expectedRepairedCounter: parsedCounter,
    projectId: projectId.trim(),
    isLive,
    isDryRun,
    recoveryNotes,
    ...(nowMs !== undefined && !isNaN(nowMs) ? { nowMs } : {}),
  };
}

function getFirestoreInstance(projectId) {
  const appName = `quarantine_recovery_${projectId}`;
  let app = admin.apps.find((a) => a && a.name === appName);
  if (!app) {
    app = admin.initializeApp({ projectId }, appName);
  }
  return app.firestore();
}

async function runQuarantinedPlayRecovery(options) {
  const {
    db,
    playId,
    operatorUid,
    expectedRepairedCounter,
    projectId,
    isLive,
    recoveryNotes,
    nowMs,
  } = options || {};

  if (!db) {
    throw new Error("[RUNNER_ARG_ERROR] db instance is required.");
  }

  const dbProjectId = db.projectId || (db.app && db.app.options && db.app.options.projectId);
  if (projectId && dbProjectId && projectId !== dbProjectId) {
    throw new Error(`[PROJECT_IDENTITY_MISMATCH] Target projectId '${projectId}' does not match Firestore instance projectId '${dbProjectId}'.`);
  }

  if (isLive === false || isLive === "false") {
    // Dry run
    const idempotencySnap = await db.collection("idempotency_keys").doc(playId).get();
    if (!idempotencySnap.exists) {
      throw new Error(`[RECOVERY_ABORT] Idempotency record for PlayID '${playId}' does not exist.`);
    }

    const idemData = idempotencySnap.data();
    if (idemData?.status !== "QUARANTINED") {
      throw new Error(`[RECOVERY_ABORT] PlayID '${playId}' is in status '${idemData?.status}'. Only QUARANTINED events can be recovered.`);
    }

    let artifactId = idemData?.artifactId || idemData?.artifact_id;
    if (!artifactId) {
      const playSnap = await db.collection("artifact_plays").doc(playId).get();
      if (playSnap.exists) {
        artifactId = playSnap.data()?.artifactId;
      }
    }

    if (expectedRepairedCounter !== undefined && artifactId) {
      const artSnap = await db.collection("artifacts").doc(artifactId).get();
      if (artSnap.exists) {
        const currentCounter = artSnap.data()?.qualifiedPlayCount ?? 0;
        if (currentCounter !== expectedRepairedCounter) {
          throw new Error(`[RECOVERY_ABORT] Artifact counter (${currentCounter}) does not match expected repaired value (${expectedRepairedCounter}).`);
        }
      }
    }

    return {
      success: true,
      dryRun: true,
      outcome: {
        status: "QUARANTINED",
        reason: "DRY_RUN_ELIGIBLE_FOR_RECOVERY",
      },
    };
  }

  // Live recovery mode
  const outcome = await recoverQuarantinedPlayEvent(db, playId, {
    operatorUid,
    expectedRepairedCounter,
    dryRun: false,
    nowMs,
    recoveryNotes,
  });

  let newCounter;
  if (outcome?.artifactId) {
    const artSnap = await db.collection("artifacts").doc(outcome.artifactId).get();
    if (artSnap.exists) {
      newCounter = artSnap.data()?.qualifiedPlayCount;
    }
  }

  return {
    success: true,
    dryRun: false,
    outcome,
    newCounter,
  };
}

module.exports = {
  parseArgs,
  getFirestoreInstance,
  runQuarantinedPlayRecovery,
};
