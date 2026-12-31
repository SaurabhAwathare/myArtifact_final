import * as functions from "firebase-functions/v1";
import * as admin from "firebase-admin";
import * as crypto from "crypto";
import {FieldValue, Timestamp} from "firebase-admin/firestore";
import {withIdempotency} from "./util/idempotency";
import {logger} from "./util/logger";
import {validateCoverage, coverageToBase64} from "./util/validation/coverage";
import {getPolicy} from "./util/validation/policy";
import {VALIDATION_VERSION, UnlockReason} from "./util/validation/constants";
import {ModerationConfig} from "./util/moderation/config";
import {checkRateLimitTx} from "./util/moderation/rateLimit";
import {
  claimFirstDeviceHandler,
  transferActiveSessionHandler,
  enrollDeviceHandler,
  recoverActiveSessionHandler,
  createUploadSessionHandler,
  cancelUploadSessionHandler,
  assertActiveSession,
  verifyTier3DeviceSignature,
  requestAccountDeletionHandler,
  isAccountDrainingOrDeleted,
  reconcileDrainingAccountOperations,
  attemptDrainingOrphanCleanup,
  sweepDrainingAccountReconciliation,
  executePhaseBFullAccountDeletionPipeline,
  executePhaseBAccountDeletion,
  sweepPhaseBAccountDeletion,
  getAccountDeletionExecutionGateConfig,
  isExecutionGatePermitted,
  claimPhaseBExecution,
  renewPhaseBLease,
  recordStageCompletion,
  finalizeFirestoreCleanup,
  executePhaseBFirestoreCleanupEngine,
  executeStage1ResonanceCleanup,
  executeStage2UserArtifactsCleanup,
  executeStage3UserEngagementCleanup,
  executeStage4IdentityProfilesCleanup,
  executeStage5UserTreeCleanup,
  STAGE_1_RESONANCE_CLEANUP,
  STAGE_2_USER_ARTIFACTS_CLEANUP,
  STAGE_3_USER_ENGAGEMENT_CLEANUP,
  STAGE_4_IDENTITY_PROFILES_CLEANUP,
  STAGE_5_USER_TREE_CLEANUP,
  PHASE_B_STAGES,
  SafeBulkWriterExecutor,
  LeaseHeartbeatManager,
} from "./session";
import { assertAppCheck } from "./util/appCheck";
import { resolveStorageBucket } from "./util/storage";
import { processNotificationDelivery, recoverExpiredNotificationLeases } from "./notification_delivery";
import { resolveAvatarConfiguration } from "./util/validation/avatar";
import { aggregatePlayEventTx } from "./play_aggregation";
import { aggregateSavedArtifactTx } from "./saved_aggregation";
import { runPlayReconciliationScanner } from "./play_reconciliation_scanner";
import { retryFailedUploadCancellations, cleanupExpiredUploadRegistryRecords, sweepQueryDStaleUploadIntents, checkClockHealth } from "./recovery_scanner";
export {
  resolveStorageBucket,
  runPlayReconciliationScanner,
  retryFailedUploadCancellations,
  cleanupExpiredUploadRegistryRecords,
  sweepQueryDStaleUploadIntents,
  checkClockHealth,
  reconcileDrainingAccountOperations,
  attemptDrainingOrphanCleanup,
  sweepDrainingAccountReconciliation,
  executePhaseBFullAccountDeletionPipeline,
  executePhaseBAccountDeletion,
  sweepPhaseBAccountDeletion,
  claimPhaseBExecution,
  renewPhaseBLease,
  recordStageCompletion,
  finalizeFirestoreCleanup,
  executePhaseBFirestoreCleanupEngine,
  executeStage1ResonanceCleanup,
  executeStage2UserArtifactsCleanup,
  executeStage3UserEngagementCleanup,
  executeStage4IdentityProfilesCleanup,
  executeStage5UserTreeCleanup,
  STAGE_1_RESONANCE_CLEANUP,
  STAGE_2_USER_ARTIFACTS_CLEANUP,
  STAGE_3_USER_ENGAGEMENT_CLEANUP,
  STAGE_4_IDENTITY_PROFILES_CLEANUP,
  STAGE_5_USER_TREE_CLEANUP,
  PHASE_B_STAGES,
  SafeBulkWriterExecutor,
  LeaseHeartbeatManager,
};

if (!admin.apps.length) {
  admin.initializeApp();
}

const VALID_HTTPS_ERROR_CODES = new Set([
  "cancelled",
  "unknown",
  "invalid-argument",
  "deadline-exceeded",
  "not-found",
  "already-exists",
  "permission-denied",
  "resource-exhausted",
  "failed-precondition",
  "aborted",
  "out-of-range",
  "unimplemented",
  "internal",
  "unavailable",
  "data-loss",
  "unauthenticated",
]);

/**
 * Robust check for Firebase HttpsError instances and valid duck-typed HttpsErrors.
 * Prevents prototype/module loader mismatches from swallowing recognized HttpsErrors.
 */
export function isHttpsError(error: any): boolean {
  if (!error || typeof error !== "object") return false;
  if (error instanceof functions.https.HttpsError) return true;
  return (
    typeof error.code === "string" &&
    VALID_HTTPS_ERROR_CODES.has(error.code) &&
    typeof error.message === "string"
  );
}

/**
 * Ensures an HttpsError or duck-typed error is returned as a proper HttpsError instance.
 */
export function toHttpsError(error: any): functions.https.HttpsError {
  if (error instanceof functions.https.HttpsError) {
    return error;
  }
  return new functions.https.HttpsError(error.code, error.message, error.details);
}

/**
 * Authoritatively deletes all documents returned by a query in batches of 500.
 * Ensures Firestore limits are respected while draining large collections.
 *
 * @param db The Firestore instance.
 * @param query The query identifying documents to delete.
 * @param label A diagnostic label for logging.
 * @returns The total number of deleted documents.
 */
async function deleteQueryBatch(
  db: admin.firestore.Firestore,
  query: admin.firestore.Query,
  label: string
): Promise<number> {
  let totalDeleted = 0;
  try {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      // 1. Fetch at most 500 documents (BulkWriter will manage internal batches)
      const querySnapshot = await query.limit(500).get();

      // 2. Return immediately when no documents remain
      if (querySnapshot.size === 0) {
        if (totalDeleted > 0) {
          logger.info(`[BATCH_DELETE] ${label} | FINISHED | Total=${totalDeleted}`);
        } else {
          logger.info(`[BATCH_DELETE] ${label} | NONE`);
        }
        break;
      }

      // 3. Delete the fetched documents using BulkWriter for improved efficiency
      const bulkWriter = db.bulkWriter();
      querySnapshot.docs.forEach((doc) => bulkWriter.delete(doc.ref));

      // 4. Wait for the operations to complete
      await bulkWriter.close();

      totalDeleted += querySnapshot.size;
      logger.info(`[BATCH_DELETE] ${label} | DELETED Batch=${querySnapshot.size} | Cumulative=${totalDeleted}`);

      // 5. Repeat until the collection is empty
      // If we got fewer than 500, we know we are done without an extra round-trip
      if (querySnapshot.size < 500) {
        logger.info(`[BATCH_DELETE] ${label} | FINISHED | Total=${totalDeleted}`);
        break;
      }
    }
    return totalDeleted;
  } catch (e) {
    logger.error(`[BATCH_DELETE] ${label} | ERROR:`, e);
    throw e; // Rethrow to trigger Function retry
  }
}

/**
 * Authoritatively updates all documents returned by a query in batches.
 * Uses BulkWriter for high-throughput updates.
 */
export async function updateQueryBatch(
  db: admin.firestore.Firestore,
  query: admin.firestore.Query,
  updates: any,
  label: string
): Promise<number> {
  let totalUpdated = 0;
  try {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const querySnapshot = await query.limit(500).get();

      if (querySnapshot.size === 0) break;

      const bulkWriter = db.bulkWriter();
      querySnapshot.docs.forEach((doc) => {
        bulkWriter.update(doc.ref, updates);
      });
      await bulkWriter.close();

      totalUpdated += querySnapshot.size;
      logger.info(`[BATCH_UPDATE] ${label} | UPDATED Batch=${querySnapshot.size} | Cumulative=${totalUpdated}`);

      if (querySnapshot.size < 500) break;
    }
    return totalUpdated;
  } catch (e) {
    logger.error(`[BATCH_UPDATE] ${label} | ERROR:`, e);
    throw e;
  }
}

/**
 * Robust cascading cleanup triggered when an artifact's status changes to DELETED.
 * Handles Storage files, reactions, aggregates, metadata, and final document deletion.
 * Designed for idempotency and high reliability.
 */
export const onArtifactCleanupTrigger = functions
  .runWith({
    timeoutSeconds: 540,
    memory: "512MB",
  })
  .firestore.document("artifacts/{artifactId}")
  .onUpdate(async (change, context) => {
    const newData = change.after.data();
    const oldData = change.before.data();

    if (!newData || !oldData) {
      return null;
    }

    const artifactId = context.params.artifactId;
    const db = admin.firestore();
    const { bucket } = resolveStorageBucket();
    const startTime = Date.now();

    // Only trigger if status transitioned to DELETED
    if (newData.status !== "DELETED" || oldData.status === "DELETED") {
      return null;
    }

    // FINAL SAFETY GUARD: Prevent deletion if Legal Hold is active.
    // We fetch the LATEST state to avoid race conditions with Admin hold placement.
    const latestDocSnapshot = await db.collection("artifacts").doc(artifactId).get();
    const latestData = latestDocSnapshot.exists ? latestDocSnapshot.data() : null;

    if (latestData?.moderation?.legalHold === true) {
      logger.info(`[CLEANUP] Preservation Active | ArtifactID=${artifactId} | Skipping deletion (Fresh Read).`);
      return null;
    }

    logger.info(`[CLEANUP] START | ArtifactID=${artifactId} | EventId=${context.eventId}`);

    // REQUIREMENT 1: Captured-State Deletion (Read all metadata from latest doc or trigger snapshot)
    const effectiveData = latestData || newData;
    const audioUrl = effectiveData.audioUrl;
    const transcriptUrl = effectiveData.transcriptUrl;
    const userId = effectiveData.userId;

    try {
      // 1. Storage Cleanup: Audio
      // Primary: Delete via URL in document
      let audioDeleted = false;
      if (audioUrl && audioUrl.includes("firebasestorage") && audioUrl.includes("/o/")) {
        try {
          const parts = audioUrl.split("/o/");
          if (parts.length > 1) {
            const decodedPath = decodeURIComponent(parts[1].split("?")[0]);
            await admin.storage().bucket().file(decodedPath).delete();
            logger.info(`[CLEANUP] Audio | DELETED | Path=${decodedPath}`);
            audioDeleted = true;
          }
        } catch (e: any) {
          if (e.code === 404) {
            logger.warn(`[CLEANUP] Audio | 404 on URL | Path=${audioUrl}`);
            // Do NOT set audioDeleted=true, let safety net try predictable path
          } else {
            logger.error("[CLEANUP] Audio | ERROR:", e);
          }
        }
      }

      if (!audioDeleted && userId) {
        // Safety Net: Predictable path deletion for legacy and modern artifacts
        const predictablePaths = [
          `artifacts/${userId}_${artifactId}.m4a`,
          `artifacts/${artifactId}.m4a`,
        ];
        for (const predictablePath of predictablePaths) {
          try {
            await bucket.file(predictablePath).delete();
            logger.info(`[CLEANUP] Audio | SafetyNet DELETED | Path=${predictablePath}`);
            audioDeleted = true;
            break;
          } catch (e: any) {
            if (e.code !== 404) {
              logger.error(`[CLEANUP] Audio | SafetyNet Error | Path=${predictablePath}:`, e);
            }
          }
        }
      }

      // 2. Storage Cleanup: Transcript
      let transcriptDeleted = false;
      if (transcriptUrl && transcriptUrl.includes("firebasestorage") && transcriptUrl.includes("/o/")) {
        try {
          const parts = transcriptUrl.split("/o/");
          if (parts.length > 1) {
            const decodedPath = decodeURIComponent(parts[1].split("?")[0]);
            await admin.storage().bucket().file(decodedPath).delete();
            logger.info(`[CLEANUP] Transcript | DELETED | Path=${decodedPath}`);
            transcriptDeleted = true;
          }
        } catch (e: any) {
          if (e.code === 404) {
            logger.warn(`[CLEANUP] Transcript | 404 on URL | Path=${transcriptUrl}`);
          } else {
            logger.error("[CLEANUP] Transcript | ERROR:", e);
          }
        }
      }

      if (!transcriptDeleted && userId) {
        // Safety Net for Transcripts: Try both legacy and canonical storage paths
        const predictablePaths = [
          `transcripts/${userId}_${artifactId}.json`,
          `transcripts/${artifactId}.json`,
        ];
        for (const predictablePath of predictablePaths) {
          try {
            await bucket.file(predictablePath).delete();
            logger.info(`[CLEANUP] Transcript | SafetyNet DELETED | Path=${predictablePath}`);
            transcriptDeleted = true;
            break;
          } catch (e: any) {
            // 404 is expected if already deleted or path doesn't exist
          }
        }
      }

      // 3. Comments Cleanup (Subcollection)
      try {
        await db.recursiveDelete(change.after.ref.collection("comments"));
        logger.info("[CLEANUP] Comments | DELETED");
      } catch (e) {
        logger.error("[CLEANUP] Comments | ERROR:", e);
        throw e;
      }

      // 4. Reactions (Subcollection)
      try {
        await db.recursiveDelete(change.after.ref.collection("reactions"));
        logger.info("[CLEANUP] Sub-Reactions | DELETED");
      } catch (e) {
        logger.error("[CLEANUP] Sub-Reactions | ERROR:", e);
        throw e;
      }

      // 5. Top-level Reactions (artifact_reactions)
      await deleteQueryBatch(
        db,
        db.collection("artifact_reactions").where("artifactId", "==", artifactId),
        "Global Reactions"
      );

      // 6. Reaction Counts (Aggregate)
      try {
        await db.collection("artifact_reaction_counts").doc(artifactId).delete();
        logger.info("[CLEANUP] Aggregates | DELETED");
      } catch (e) {
        logger.error("[CLEANUP] Aggregates | ERROR:", e);
        throw e;
      }

      // 7. Notifications
      await deleteQueryBatch(
        db,
        db.collection("notifications").where("artifactId", "==", artifactId),
        "Notifications"
      );

      // 8. Engagement Records (Collection Group)
      await deleteQueryBatch(
        db,
        db.collectionGroup("engagement").where("artifactId", "==", artifactId),
        "Engagement Records"
      );

      // 9. Ownership Record
      if (userId) {
        try {
          await db.collection("users").doc(userId)
            .collection("private").doc("published_artifacts")
            .collection("artifacts").doc(artifactId)
            .delete();
          logger.info("[CLEANUP] Ownership Record | DELETED");
        } catch (e) {
          logger.error("[CLEANUP] Ownership Record | ERROR:", e);
          throw e;
        }
      }

      // 10. Private Feedback
      await deleteQueryBatch(
        db,
        db.collection("feedback_private").where("artifactId", "==", artifactId),
        "Private Feedback"
      );

      // 11. Artifact Plays (Aggregation Source)
      await deleteQueryBatch(
        db,
        db.collection("artifact_plays").where("artifactId", "==", artifactId),
        "Artifact Plays"
      );

      // 12. FINAL: Delete the Artifact document itself
      await change.after.ref.delete();
      logger.info("[CLEANUP] Artifact Document | DELETED");

      const totalDuration = Date.now() - startTime;
      logger.info(`[CLEANUP] FINISH | ArtifactID=${artifactId} | TotalDuration=${totalDuration}ms`);

      return null;
    } catch (error) {
      logger.error(`[CLEANUP] FATAL ERROR | ArtifactID=${artifactId}:`, error);
      throw error; // Trigger function retry
    }
  });

/**
 * Updates global reaction aggregates when a new reaction is created.
 */
export const onReactionCreated = functions.firestore
  .document("artifact_reactions/{reactionId}")
  .onCreate(async (snapshot, context) => {
    const data = snapshot.data();
    if (!data) return null;

    const artifactId = data.artifactId;
    const typeId = data.type;
    const db = admin.firestore();
    const eventId = context.eventId;

    return withIdempotency(`react_inc_${eventId}`, async (transaction) => {
      logger.info(`[REACTION] Incrementing counts | ArtifactID=${artifactId} | Type=${typeId}`);

      const artifactRef = db.collection("artifacts").doc(artifactId);
      const artifactDoc = await transaction.get(artifactRef);

      // 1. Update Aggregate Document
      const isDislike = typeId === "dislike" || typeId === "DISLIKE";
      const aggregateRef = db.collection("artifact_reaction_counts").doc(artifactId);
      transaction.set(
        aggregateRef,
        {
          totalCount: FieldValue.increment(1),
          [`breakdown.${typeId}`]: FieldValue.increment(1),
          ...(isDislike ? { dislikeCount: FieldValue.increment(1) } : {}),
          lastUpdated: FieldValue.serverTimestamp(),
        },
        {merge: true}
      );

      // 2. Update Main Artifact Metadata
      if (artifactDoc.exists) {
        if (isDislike) {
          transaction.update(artifactRef, {
            dislikeCount: FieldValue.increment(1),
          });
        } else {
          transaction.update(artifactRef, {
            reactionCount: FieldValue.increment(1),
          });
        }
      }

      logger.info(`[REACTION] Successfully queued transactional count updates | ArtifactID=${artifactId}`);
    });
  });

/**
 * Updates global reaction aggregates when a reaction is deleted.
 * Idempotent with reaction_deletion_tombstones check.
 * Protects against missing aggregate documents by not recreating them.
 */
export const onReactionDeleted = functions.firestore
  .document("artifact_reactions/{reactionId}")
  .onDelete(async (snapshot, context) => {
    const data = snapshot.data();
    if (!data) return null;

    const artifactId = data.artifactId;
    const typeId = data.type || "like";
    const reactionId = context.params.reactionId;
    const db = admin.firestore();
    const eventId = context.eventId;

    return withIdempotency(`react_dec_${eventId}`, async (transaction) => {
      logger.info(`[REACTION] Decrementing counts | ArtifactID=${artifactId} | Type=${typeId}`);

      const tombstoneRef = db.doc(`reaction_deletion_tombstones/${reactionId}`);
      const aggregateRef = db.doc(`artifact_reaction_counts/${artifactId}`);
      const artifactRef = db.doc(`artifacts/${artifactId}`);

      const [tombstoneSnap, aggregateSnap, artifactDoc] = await Promise.all([
        transaction.get(tombstoneRef),
        transaction.get(aggregateRef),
        transaction.get(artifactRef),
      ]);

      const tombData = tombstoneSnap.exists ? tombstoneSnap.data() : null;
      const isTombstone = tombData && (tombData.deletedAt || tombData.stage === "STAGE_3" || tombData.reactionId);

      if (isTombstone) {
        logger.info(`[REACTION] Tombstone exists for reactionId=${reactionId}, ALREADY_PROCESSED`);
        return "ALREADY_PROCESSED";
      }

      // Create deletion marker
      transaction.set(tombstoneRef, {
        deletedAt: FieldValue.serverTimestamp(),
        reactionId,
        artifactId,
        eventId,
      });

      // If aggregate missing (e.g., deleted during Stage 2), commit tombstone without recreating aggregate
      if (!aggregateSnap.exists) {
        logger.info(`[REACTION] Aggregate missing for artifactId=${artifactId}, committed tombstone without recreating aggregate`);
        return null;
      }

      const aggData = aggregateSnap.data() || {};
      const currentTotal = typeof aggData.totalCount === "number" ? aggData.totalCount : 1;
      const currentType = aggData.breakdown && typeof aggData.breakdown[typeId] === "number" ? aggData.breakdown[typeId] : 1;

      const isDislike = typeId === "dislike" || typeId === "DISLIKE";
      const currentDislike = typeof (aggregateData?.dislikeCount) === "number" ? aggregateData.dislikeCount : 0;

      transaction.update(aggregateRef, {
        totalCount: Math.max(0, currentTotal - 1),
        [`breakdown.${typeId}`]: Math.max(0, currentType - 1),
        ...(isDislike ? { dislikeCount: Math.max(0, currentDislike - 1) } : {}),
        lastUpdated: FieldValue.serverTimestamp(),
      });

      if (artifactDoc.exists) {
        const artData = artifactDoc.data() || {};
        if (isDislike) {
          const currentDislikeArt = typeof artData.dislikeCount === "number" ? artData.dislikeCount : 1;
          transaction.update(artifactRef, {
            dislikeCount: Math.max(0, currentDislikeArt - 1),
          });
        } else {
          const currentCount = typeof artData.reactionCount === "number" ? artData.reactionCount : 1;
          transaction.update(artifactRef, {
            reactionCount: Math.max(0, currentCount - 1),
          });
        }
      }

      logger.info(`[REACTION] Successfully queued transactional count decrements | ArtifactID=${artifactId}`);
      return null;
    });
  });

/**
 * Processes follow intent within a single atomic Firestore transaction.
 * Performs read-before-write transaction checks, transactional rate limiting (checkRateLimitTx),
 * asymmetric relationship marker recovery, aggregate counter updates, and intent status transitions.
 */
export interface ProcessFollowRequest {
  targetAnonId: string;
  operationId: string;
  intentCreatedAtMs: number;
  action: "FOLLOW" | "UNFOLLOW";
  expectedBaseGeneration?: number;
  nonce?: string;
  signatureMetadata?: {
    nonce?: string;
  };
}

export interface ProcessFollowResult {
  status:
    | "SUCCESS"
    | "DUPLICATE_SUCCESS"
    | "ACCEPTED_ALREADY_ACTIVE"
    | "REJECTED_STALE_BASE_GENERATION"
    | "INVALID_BASE_GENERATION"
    | "INVALID_INPUT"
    | "REJECTED_EXPIRED_INTENT"
    | "REJECTED_USER_MISSING"
    | "REJECTED_SELF_ACTION"
    | "REJECTED_IGNORED"
    | "RATE_LIMITED"
    | "TRANSIENT_INFRASTRUCTURE_FAILURE"
    | "OPERATION_ID_PAYLOAD_MISMATCH";
  generation: number;
  rateLimitResetAt?: number;
  waitTimeMs?: number;
}

/**
 * Authoritative SMGA Follow Transaction Implementation.
 * Enforces strict OCC validation, durable operation idempotency, atomic relationship state & projection updates,
 * actor/target counter & sequence advancements, and notification outbox creation.
 */
export async function processFollowTx(
  actorUid: string,
  targetAnonId: string,
  operationId: string,
  intentCreatedAtMs: number,
  expectedBaseGeneration: number = 0,
  nowMs: number = Date.now(),
  nonce?: string | null,
  verifiedDeviceKeyId?: string | null,
  verifiedSessionId?: string | null
): Promise<ProcessFollowResult> {
  // 1. Input Validation
  if (!actorUid || typeof actorUid !== "string" || actorUid.trim() === "") {
    return { status: "INVALID_INPUT", generation: 0 };
  }
  if (!targetAnonId || typeof targetAnonId !== "string" || targetAnonId.trim() === "") {
    return { status: "INVALID_INPUT", generation: 0 };
  }
  if (!operationId || typeof operationId !== "string" || operationId.trim() === "") {
    return { status: "INVALID_INPUT", generation: 0 };
  }
  if (typeof intentCreatedAtMs !== "number" || isNaN(intentCreatedAtMs) || intentCreatedAtMs <= 0) {
    return { status: "INVALID_INPUT", generation: 0 };
  }
  if (typeof expectedBaseGeneration !== "number" || isNaN(expectedBaseGeneration) || expectedBaseGeneration < 0) {
    return { status: "INVALID_INPUT", generation: 0 };
  }

  // Two-Sided Timestamp Sanity Bounds Check
  if (intentCreatedAtMs > nowMs + 5 * 60 * 1000) {
    return { status: "INVALID_INPUT", generation: 0 };
  }

  const db = admin.firestore();

  // 2. Pre-Transaction Resolution Attempt
  let targetUid: string | null = null;
  const mappingDoc = await db.collection("persona_mapping").doc(targetAnonId).get();
  if (mappingDoc.exists) {
    targetUid = mappingDoc.data()?.userId || null;
  }
  if (!targetUid) {
    const userQuery = await db.collection("users").where("anonymousId", "==", targetAnonId).limit(1).get();
    if (!userQuery.empty) {
      targetUid = userQuery.docs[0].id;
    }
  }

  const actorUserDocPre = await db.collection("users").doc(actorUid).get();
  const actorAnonId: string | null = actorUserDocPre.exists ? (actorUserDocPre.data()?.anonymousId || null) : null;

  // Document References (Ledger path is canonical: users/{actorUid}/relationships/{targetAnonId}/operations/{operationId})
  const relMasterRef = db.collection("users").doc(actorUid).collection("relationships").doc(targetAnonId);
  const opLedgerRef = relMasterRef.collection("operations").doc(operationId);

  try {
    return await db.runTransaction(async (transaction) => {
      // -----------------------------------------------------------------
      // PHASE 1: READ-BEFORE-WRITE (LEDGER FIRST)
      // -----------------------------------------------------------------
      // Transaction-level Tombstone Check for Actor
      const actorTombstoneRef = db.collection("deleted_users").doc(actorUid);
      const actorSettingsRef = db.doc(`users/${actorUid}/private/settings`);
      const nonceRef = nonce ? db.doc(`users/${actorUid}/nonces/${nonce}`) : null;

      const actorTombstoneSnap = await transaction.get(actorTombstoneRef);
      if (actorTombstoneSnap.exists) {
        return { status: "INVALID_INPUT", generation: 0 };
      }

      if (!verifiedSessionId) {
        throw new functions.https.HttpsError("permission-denied", "Active session context required.");
      }

      const actorSettingsSnap = await transaction.get(actorSettingsRef);
      if (!actorSettingsSnap.exists) {
        throw new functions.https.HttpsError("permission-denied", "Active session settings document not found.");
      }
      const actorSettings = actorSettingsSnap.data() || {};
      if (!actorSettings.activeSessionId || actorSettings.activeSessionId !== verifiedSessionId) {
        throw new functions.https.HttpsError("permission-denied", "Session revoked or active session mismatch.");
      }
      if (actorSettings.recoveryFreezeUntil) {
        let freezeUntilMs = 0;
        if (typeof actorSettings.recoveryFreezeUntil.toMillis === "function") {
          freezeUntilMs = actorSettings.recoveryFreezeUntil.toMillis();
        } else {
          freezeUntilMs = Number(actorSettings.recoveryFreezeUntil);
        }
        if (isNaN(freezeUntilMs) || freezeUntilMs <= 0 || freezeUntilMs > Date.now()) {
          throw new functions.https.HttpsError("permission-denied", "Publication or engagement frozen due to recent account recovery.");
        }
      }

      const nonceSnap = nonceRef ? await transaction.get(nonceRef) : null;
      if (nonceRef && nonceSnap && nonceSnap.exists) {
        const existingNonce = nonceSnap.data();
        if (existingNonce?.operationId !== operationId) {
          throw new functions.https.HttpsError("already-exists", "Nonce has already been consumed (replay attack detected).");
        }
      }

      const opSnap = await transaction.get(opLedgerRef);
      const relSnap = await transaction.get(relMasterRef);

      const relData = relSnap.exists ? relSnap.data() : null;
      const currentGen: number = typeof relData?.generation === "number" ? relData.generation : 0;
      const currentState: string = relData?.state || "INACTIVE";

      // -----------------------------------------------------------------
      // PHASE 2: DURABLE LEDGER LOOKUP (IDEMPOTENCY & REPLAY PRECEDENCE)
      // -----------------------------------------------------------------
      // An existing valid ledger record takes precedence over timestamp expiration,
      // account existence, and current relationship generation/state.
      if (opSnap.exists) {
        const opData = opSnap.data();
        if (opData?.action !== "FOLLOW") {
          return { status: "OPERATION_ID_PAYLOAD_MISMATCH", generation: currentGen };
        }
        if (opData?.expectedBaseGeneration !== undefined && opData.expectedBaseGeneration !== expectedBaseGeneration) {
          return { status: "OPERATION_ID_PAYLOAD_MISMATCH", generation: currentGen };
        }
        if (opData?.actorUid !== undefined && opData.actorUid !== actorUid) {
          return { status: "OPERATION_ID_PAYLOAD_MISMATCH", generation: currentGen };
        }
        if (opData?.targetAnonId !== undefined && opData.targetAnonId !== targetAnonId) {
          return { status: "OPERATION_ID_PAYLOAD_MISMATCH", generation: currentGen };
        }
        const recordedGen = typeof opData?.generation === "number" ? opData.generation : currentGen;
        return { status: "DUPLICATE_SUCCESS", generation: recordedGen };
      }

      // -----------------------------------------------------------------
      // PHASE 3: NEW OPERATION VALIDATIONS
      // -----------------------------------------------------------------

      // 1. Timestamp Expiration Check for NEW operations
      if (nowMs - intentCreatedAtMs > 90 * 24 * 60 * 60 * 1000) {
        return { status: "REJECTED_EXPIRED_INTENT", generation: currentGen };
      }

      // 2. Account existence & self-follow checks
      if (!targetUid || !actorAnonId) {
        return { status: "REJECTED_USER_MISSING", generation: currentGen };
      }
      if (actorUid === targetUid || actorAnonId === targetAnonId) {
        return { status: "REJECTED_SELF_ACTION", generation: currentGen };
      }

      const actorUserRef = db.collection("users").doc(actorUid);
      const targetUserRef = db.collection("users").doc(targetUid);
      const targetTombstoneRef = db.collection("deleted_users").doc(targetUid);
      const resonanceOutRef = actorUserRef.collection("resonance_out").doc(targetAnonId);
      const resonanceInRef = targetUserRef.collection("resonance_in").doc(actorAnonId);
      const targetSettingsRef = targetUserRef.collection("private").doc("settings");
      const targetIgnoreRef = targetUserRef.collection("private").doc("ignored_users").collection("users").doc(actorUid);

      const nextGen = currentGen + 1;
      const notifRef = db.collection("notifications").doc(`follow_notif_${actorUid}_${targetAnonId}_gen_${nextGen}`);

      const [
        actorUserSnap,
        targetUserSnap,
        targetTombstoneSnap,
        outSnap,
        inSnap,
        settingsSnap,
        ignoreSnap,
        notifSnap,
      ] = await Promise.all([
        transaction.get(actorUserRef),
        transaction.get(targetUserRef),
        transaction.get(targetTombstoneRef),
        transaction.get(resonanceOutRef),
        transaction.get(resonanceInRef),
        transaction.get(targetSettingsRef),
        transaction.get(targetIgnoreRef),
        transaction.get(notifRef),
      ]);

      if (targetTombstoneSnap.exists) {
        return { status: "REJECTED_USER_MISSING", generation: currentGen };
      }

      if (!actorUserSnap.exists || !targetUserSnap.exists) {
        return { status: "REJECTED_USER_MISSING", generation: currentGen };
      }

      // 3. Strict OCC Generation Check (BEFORE Rate Limiting)
      if (expectedBaseGeneration !== currentGen) {
        if (expectedBaseGeneration < currentGen) {
          return { status: "REJECTED_STALE_BASE_GENERATION", generation: currentGen };
        } else {
          return { status: "INVALID_BASE_GENERATION", generation: currentGen };
        }
      }

      // 4. Ignore & Rate Limiting Check
      if (ignoreSnap.exists) {
        return { status: "REJECTED_IGNORED", generation: currentGen };
      }

      const rateLimitAllowed = await checkRateLimitTx(
        transaction,
        actorUid,
        { maxCapacity: 20, refillRatePerMinute: 10, windowName: "follow" },
        nowMs
      );

      if (!rateLimitAllowed.allowed) {
        return {
          status: "RATE_LIMITED",
          generation: currentGen,
          rateLimitResetAt: rateLimitAllowed.rateLimitResetAt,
          waitTimeMs: rateLimitAllowed.waitTimeMs,
        };
      }

      const ts = FieldValue.serverTimestamp();
      const ttlExpireAt = new Date(nowMs + 90 * 24 * 60 * 60 * 1000);

      // -----------------------------------------------------------------
      // PHASE 4: SAME-STATE HANDLING (ACTIVE BRANCH / PROJECTION REPAIR)
      // -----------------------------------------------------------------
      if (currentState === "ACTIVE") {
        const isOutMissing = !outSnap.exists;
        const isInMissing = !inSnap.exists;
        const needsRepair = isOutMissing || isInMissing;

        if (isOutMissing) {
          transaction.set(resonanceOutRef, {
            targetAnonymousId: targetAnonId,
            actorAnonymousId: actorAnonId,
            status: "ACTIVE",
            generation: currentGen,
            operationId: operationId,
            updatedAt: ts,
          });
        }
        if (isInMissing) {
          transaction.set(resonanceInRef, {
            followerAnonymousId: actorAnonId,
            targetAnonymousId: targetAnonId,
            status: "ACTIVE",
            generation: currentGen,
            operationId: operationId,
            updatedAt: ts,
          });
        }
        transaction.set(opLedgerRef, {
          operationId: operationId,
          action: "FOLLOW",
          status: needsRepair ? "REPAIRED" : "ALREADY_ACTIVE",
          generation: currentGen,
          expectedBaseGeneration: expectedBaseGeneration,
          actorUid: actorUid,
          targetAnonId: targetAnonId,
          ttlExpireAt: ttlExpireAt,
          executedAt: ts,
        });

        if (nonceRef) {
          transaction.set(nonceRef, {
            uid: actorUid,
            consumedAt: ts,
            operation: "TOGGLE_FOLLOW",
            operationId: operationId,
          });
        }

        return { status: "ACCEPTED_ALREADY_ACTIVE", generation: currentGen };
      }

      // -----------------------------------------------------------------
      // PHASE 5: ATOMIC STATE TRANSITION (INACTIVE -> ACTIVE)
      // -----------------------------------------------------------------

      // Write 1: Master Relationship Document
      transaction.set(relMasterRef, {
        targetAnonymousId: targetAnonId,
        state: "ACTIVE",
        generation: nextGen,
        lastOperationId: operationId,
        lastAction: "FOLLOW",
        intentCreatedAt: intentCreatedAtMs,
        stateUpdatedAt: ts,
        createdAt: relSnap.exists ? (relData?.createdAt || ts) : ts,
      });

      // Write 2: Durable Operation Ledger Record (90d TTL)
      transaction.set(opLedgerRef, {
        operationId: operationId,
        action: "FOLLOW",
        status: "EXECUTED",
        generation: nextGen,
        expectedBaseGeneration: expectedBaseGeneration,
        actorUid: actorUid,
        targetAnonId: targetAnonId,
        ttlExpireAt: ttlExpireAt,
        executedAt: ts,
      });

      // Write 3 & 4: Outgoing & Incoming Projections
      transaction.set(resonanceOutRef, {
        targetAnonymousId: targetAnonId,
        actorAnonymousId: actorAnonId,
        status: "ACTIVE",
        generation: nextGen,
        operationId: operationId,
        updatedAt: ts,
      });

      transaction.set(resonanceInRef, {
        followerAnonymousId: actorAnonId,
        targetAnonymousId: targetAnonId,
        status: "ACTIVE",
        generation: nextGen,
        operationId: operationId,
        updatedAt: ts,
      });

      // Write 5 & 6: Actor/Target Counters & Monotonic Mutation Sequence Increments (+1)
      transaction.update(actorUserRef, {
        resonanceOutCount: FieldValue.increment(1),
        followingCount: FieldValue.increment(1),
        relationshipMutationSeq: FieldValue.increment(1),
      });

      transaction.update(targetUserRef, {
        resonanceInCount: FieldValue.increment(1),
        followersCount: FieldValue.increment(1),
        relationshipMutationSeq: FieldValue.increment(1),
      });

      // Write 7: Notification Outbox Record (Generation-bound)
      const notificationsEnabled = settingsSnap.data()?.notificationsEnabled !== false;
      const notificationAlreadyExists = notifSnap.exists;

      if (notificationsEnabled && !notificationAlreadyExists) {
        transaction.set(notifRef, {
          userId: targetUid,
          actorId: actorAnonId,
          followerId: actorAnonId,
          generation: nextGen,
          message: "PRESENCE_RESONATED",
          type: "FOLLOW",
          createdAt: ts,
          isRead: false,
          deliveryStatus: "PENDING",
        });
      }

      if (nonceRef) {
        transaction.set(nonceRef, {
          uid: actorUid,
          consumedAt: ts,
          operation: "TOGGLE_FOLLOW",
          operationId: operationId,
        });
      }

      return { status: "SUCCESS", generation: nextGen };
    });
  } catch (err: any) {
    if (err instanceof functions.https.HttpsError) throw err;
    logger.error(`[PROCESS_FOLLOW_TX_ERROR] Actor=${actorUid} | Target=${targetAnonId} | Error=${err?.message || err}`);
    return { status: "TRANSIENT_INFRASTRUCTURE_FAILURE", generation: 0 };
  }
}

export interface ProcessUnfollowResult {
  status:
    | "SUCCESS"
    | "DUPLICATE_SUCCESS"
    | "ACCEPTED_ALREADY_INACTIVE"
    | "REJECTED_STALE_BASE_GENERATION"
    | "INVALID_BASE_GENERATION"
    | "INVALID_INPUT"
    | "REJECTED_EXPIRED_INTENT"
    | "REJECTED_USER_MISSING"
    | "REJECTED_SELF_ACTION"
    | "TRANSIENT_INFRASTRUCTURE_FAILURE"
    | "OPERATION_ID_PAYLOAD_MISMATCH";
  generation: number;
}

/**
 * Authoritative SMGA Unfollow Transaction Implementation.
 */
export async function processUnfollowTx(
  actorUid: string,
  targetAnonId: string,
  operationId: string,
  intentCreatedAtMs: number,
  expectedBaseGeneration: number = 0,
  nowMs: number = Date.now(),
  nonce?: string | null,
  verifiedDeviceKeyId?: string | null,
  verifiedSessionId?: string | null
): Promise<ProcessUnfollowResult> {
  if (!actorUid || typeof actorUid !== "string" || actorUid.trim() === "") {
    return { status: "INVALID_INPUT", generation: 0 };
  }
  if (!targetAnonId || typeof targetAnonId !== "string" || targetAnonId.trim() === "") {
    return { status: "INVALID_INPUT", generation: 0 };
  }
  if (!operationId || typeof operationId !== "string" || operationId.trim() === "") {
    return { status: "INVALID_INPUT", generation: 0 };
  }
  if (typeof intentCreatedAtMs !== "number" || isNaN(intentCreatedAtMs) || intentCreatedAtMs <= 0) {
    return { status: "INVALID_INPUT", generation: 0 };
  }
  if (typeof expectedBaseGeneration !== "number" || isNaN(expectedBaseGeneration) || expectedBaseGeneration < 0) {
    return { status: "INVALID_INPUT", generation: 0 };
  }

  if (intentCreatedAtMs > nowMs + 5 * 60 * 1000) {
    return { status: "INVALID_INPUT", generation: 0 };
  }

  const db = admin.firestore();

  let targetUid: string | null = null;
  const mappingDoc = await db.collection("persona_mapping").doc(targetAnonId).get();
  if (mappingDoc.exists) {
    targetUid = mappingDoc.data()?.userId || null;
  }
  if (!targetUid) {
    const userQuery = await db.collection("users").where("anonymousId", "==", targetAnonId).limit(1).get();
    if (!userQuery.empty) {
      targetUid = userQuery.docs[0].id;
    }
  }

  const actorUserDocPre = await db.collection("users").doc(actorUid).get();
  const actorAnonId: string | null = actorUserDocPre.exists ? (actorUserDocPre.data()?.anonymousId || null) : null;

  const relMasterRef = db.collection("users").doc(actorUid).collection("relationships").doc(targetAnonId);
  const opLedgerRef = relMasterRef.collection("operations").doc(operationId);

  try {
    return await db.runTransaction(async (transaction) => {
      const actorTombstoneRef = db.collection("deleted_users").doc(actorUid);
      const actorSettingsRef = db.doc(`users/${actorUid}/private/settings`);
      const nonceRef = nonce ? db.doc(`users/${actorUid}/nonces/${nonce}`) : null;

      const actorTombstoneSnap = await transaction.get(actorTombstoneRef);
      if (actorTombstoneSnap.exists) {
        return { status: "INVALID_INPUT", generation: 0 };
      }

      if (!verifiedSessionId) {
        throw new functions.https.HttpsError("permission-denied", "Active session context required.");
      }

      const actorSettingsSnap = await transaction.get(actorSettingsRef);
      if (!actorSettingsSnap.exists) {
        throw new functions.https.HttpsError("permission-denied", "Active session settings document not found.");
      }
      const actorSettings = actorSettingsSnap.data() || {};
      if (!actorSettings.activeSessionId || actorSettings.activeSessionId !== verifiedSessionId) {
        throw new functions.https.HttpsError("permission-denied", "Session revoked or active session mismatch.");
      }
      if (actorSettings.recoveryFreezeUntil) {
        let freezeUntilMs = 0;
        if (typeof actorSettings.recoveryFreezeUntil.toMillis === "function") {
          freezeUntilMs = actorSettings.recoveryFreezeUntil.toMillis();
        } else {
          freezeUntilMs = Number(actorSettings.recoveryFreezeUntil);
        }
        if (isNaN(freezeUntilMs) || freezeUntilMs <= 0 || freezeUntilMs > Date.now()) {
          throw new functions.https.HttpsError("permission-denied", "Publication or engagement frozen due to recent account recovery.");
        }
      }

      const nonceSnap = nonceRef ? await transaction.get(nonceRef) : null;
      if (nonceRef && nonceSnap && nonceSnap.exists) {
        const existingNonce = nonceSnap.data();
        if (existingNonce?.operationId !== operationId) {
          throw new functions.https.HttpsError("already-exists", "Nonce has already been consumed (replay attack detected).");
        }
      }

      const opSnap = await transaction.get(opLedgerRef);
      const relSnap = await transaction.get(relMasterRef);

      const relData = relSnap.exists ? relSnap.data() : null;
      const currentGen: number = typeof relData?.generation === "number" ? relData.generation : 0;
      const currentState: string = relData?.state || "INACTIVE";

      if (opSnap.exists) {
        const opData = opSnap.data();
        if (opData?.action !== "UNFOLLOW") {
          return { status: "OPERATION_ID_PAYLOAD_MISMATCH", generation: currentGen };
        }
        if (opData?.expectedBaseGeneration !== undefined && opData.expectedBaseGeneration !== expectedBaseGeneration) {
          return { status: "OPERATION_ID_PAYLOAD_MISMATCH", generation: currentGen };
        }
        if (opData?.actorUid !== undefined && opData.actorUid !== actorUid) {
          return { status: "OPERATION_ID_PAYLOAD_MISMATCH", generation: currentGen };
        }
        if (opData?.targetAnonId !== undefined && opData.targetAnonId !== targetAnonId) {
          return { status: "OPERATION_ID_PAYLOAD_MISMATCH", generation: currentGen };
        }
        const recordedGen = typeof opData?.generation === "number" ? opData.generation : currentGen;
        return { status: "DUPLICATE_SUCCESS", generation: recordedGen };
      }

      if (nowMs - intentCreatedAtMs > 90 * 24 * 60 * 60 * 1000) {
        return { status: "REJECTED_EXPIRED_INTENT", generation: currentGen };
      }

      if (!targetUid || !actorAnonId) {
        return { status: "REJECTED_USER_MISSING", generation: currentGen };
      }
      if (actorUid === targetUid || actorAnonId === targetAnonId) {
        return { status: "REJECTED_SELF_ACTION", generation: currentGen };
      }

      const actorUserRef = db.collection("users").doc(actorUid);
      const targetUserRef = db.collection("users").doc(targetUid);
      const targetTombstoneRef = db.collection("deleted_users").doc(targetUid);
      const resonanceOutRef = actorUserRef.collection("resonance_out").doc(targetAnonId);
      const resonanceInRef = targetUserRef.collection("resonance_in").doc(actorAnonId);

      const nextGen = currentGen + 1;

      const [
        actorUserSnap,
        targetUserSnap,
        targetTombstoneSnap,
        outSnap,
        inSnap,
      ] = await Promise.all([
        transaction.get(actorUserRef),
        transaction.get(targetUserRef),
        transaction.get(targetTombstoneRef),
        transaction.get(resonanceOutRef),
        transaction.get(resonanceInRef),
      ]);

      if (targetTombstoneSnap.exists) {
        return { status: "REJECTED_USER_MISSING", generation: currentGen };
      }

      if (!actorUserSnap.exists || !targetUserSnap.exists) {
        return { status: "REJECTED_USER_MISSING", generation: currentGen };
      }

      if (expectedBaseGeneration !== currentGen) {
        if (expectedBaseGeneration < currentGen) {
          return { status: "REJECTED_STALE_BASE_GENERATION", generation: currentGen };
        } else {
          return { status: "INVALID_BASE_GENERATION", generation: currentGen };
        }
      }

      const ts = FieldValue.serverTimestamp();
      const ttlExpireAt = new Date(nowMs + 90 * 24 * 60 * 60 * 1000);

      if (currentState === "INACTIVE") {
        const isOutPresent = outSnap.exists;
        const isInPresent = inSnap.exists;

        if (isOutPresent) {
          transaction.delete(resonanceOutRef);
          transaction.update(actorUserRef, {
            resonanceOutCount: FieldValue.increment(-1),
            followingCount: FieldValue.increment(-1),
          });
        }
        if (isInPresent) {
          transaction.delete(resonanceInRef);
          transaction.update(targetUserRef, {
            resonanceInCount: FieldValue.increment(-1),
            followersCount: FieldValue.increment(-1),
          });
        }

        transaction.set(opLedgerRef, {
          operationId: operationId,
          action: "UNFOLLOW",
          status: "ALREADY_INACTIVE",
          generation: currentGen,
          expectedBaseGeneration: expectedBaseGeneration,
          actorUid: actorUid,
          targetAnonId: targetAnonId,
          ttlExpireAt: ttlExpireAt,
          executedAt: ts,
        });

        if (nonceRef) {
          transaction.set(nonceRef, {
            uid: actorUid,
            consumedAt: ts,
            operation: "TOGGLE_FOLLOW",
            operationId: operationId,
          });
        }

        return { status: "ACCEPTED_ALREADY_INACTIVE", generation: currentGen };
      }

      transaction.set(relMasterRef, {
        targetAnonymousId: targetAnonId,
        state: "INACTIVE",
        generation: nextGen,
        lastOperationId: operationId,
        lastAction: "UNFOLLOW",
        intentCreatedAt: intentCreatedAtMs,
        stateUpdatedAt: ts,
        createdAt: relSnap.exists ? (relData?.createdAt || ts) : ts,
      });

      transaction.set(opLedgerRef, {
        operationId: operationId,
        action: "UNFOLLOW",
        status: "EXECUTED",
        generation: nextGen,
        expectedBaseGeneration: expectedBaseGeneration,
        actorUid: actorUid,
        targetAnonId: targetAnonId,
        ttlExpireAt: ttlExpireAt,
        executedAt: ts,
      });

      if (outSnap.exists) {
        transaction.delete(resonanceOutRef);
      }
      if (inSnap.exists) {
        transaction.delete(resonanceInRef);
      }

      transaction.update(actorUserRef, {
        resonanceOutCount: FieldValue.increment(-1),
        followingCount: FieldValue.increment(-1),
        relationshipMutationSeq: FieldValue.increment(1),
      });

      transaction.update(targetUserRef, {
        resonanceInCount: FieldValue.increment(-1),
        followersCount: FieldValue.increment(-1),
        relationshipMutationSeq: FieldValue.increment(1),
      });

      if (nonceRef) {
        transaction.set(nonceRef, {
          uid: actorUid,
          consumedAt: ts,
          operation: "TOGGLE_FOLLOW",
          operationId: operationId,
        });
      }

      return { status: "SUCCESS", generation: nextGen };
    });
  } catch (err: any) {
    if (err instanceof functions.https.HttpsError) throw err;
    logger.error(`[PROCESS_UNFOLLOW_TX_ERROR] Actor=${actorUid} | Target=${targetAnonId} | Error=${err?.message || err}`);
    return { status: "TRANSIENT_INFRASTRUCTURE_FAILURE", generation: 0 };
  }
}

/**
 * Callable Cloud Function: processFollow
 * Authoritatively handles SMGA follow and unfollow requests from authenticated clients.
 */
export const processFollow = functions.runWith({ enforceAppCheck: true }).https.onCall(
  async (data: any, context: functions.https.CallableContext): Promise<ProcessFollowResult | ProcessUnfollowResult> => {
    assertAppCheck(context);
    const uid = await assertActiveSession(context);
    const targetAnonId = data?.targetAnonId;
    const operationId = data?.operationId;
    const intentCreatedAtMs = data?.intentCreatedAtMs;
    const expectedBaseGeneration = data?.expectedBaseGeneration ?? 0;
    const action = data?.action;

    if (typeof action !== "string" || (action !== "FOLLOW" && action !== "UNFOLLOW")) {
      throw new functions.https.HttpsError(
        "invalid-argument",
        "Invalid or missing action. Action must be explicitly 'FOLLOW' or 'UNFOLLOW'."
      );
    }

    const tokenActiveSessionId = context.auth?.token?.activeSessionId || null;
    const nonce = typeof data?.signatureMetadata?.nonce === "string" ? data.signatureMetadata.nonce : (typeof data?.nonce === "string" ? data.nonce : null);

    if (action === "UNFOLLOW") {
      return await processUnfollowTx(
        uid,
        targetAnonId,
        operationId,
        intentCreatedAtMs,
        expectedBaseGeneration,
        Date.now(),
        nonce,
        null,
        tokenActiveSessionId
      );
    }

    return await processFollowTx(
      uid,
      targetAnonId,
      operationId,
      intentCreatedAtMs,
      expectedBaseGeneration,
      Date.now(),
      nonce,
      null,
      tokenActiveSessionId
    );
  }
);

export const toggleFollow = processFollow;

/**
 * Callable Cloud Function: processUnfollow
 * Authoritatively handles SMGA unfollow requests from authenticated clients.
 */
export const processUnfollow = functions.runWith({ enforceAppCheck: true }).https.onCall(
  async (data: any, context: functions.https.CallableContext): Promise<ProcessUnfollowResult> => {
    assertAppCheck(context);
    const uid = await assertActiveSession(context);
    const targetAnonId = data?.targetAnonId;
    const operationId = data?.operationId;
    const intentCreatedAtMs = data?.intentCreatedAtMs;
    const expectedBaseGeneration = data?.expectedBaseGeneration ?? 0;
    const tokenActiveSessionId = context.auth?.token?.activeSessionId || null;
    const nonce = typeof data?.signatureMetadata?.nonce === "string" ? data.signatureMetadata.nonce : (typeof data?.nonce === "string" ? data.nonce : null);

    return await processUnfollowTx(
      uid,
      targetAnonId,
      operationId,
      intentCreatedAtMs,
      expectedBaseGeneration,
      Date.now(),
      nonce,
      null,
      tokenActiveSessionId
    );
  }
);

/**
 * Callable Cloud Function: toggleResonation
 * Authoritatively handles signed resonation toggles with active session enforcement.
 */
export const toggleResonation = functions.runWith({ enforceAppCheck: true }).https.onCall(
  async (data: any, context: functions.https.CallableContext) => {
    const verifiedSig = await verifyTier3DeviceSignature(
      context,
      "TOGGLE_RESONATION",
      "toggleResonation",
      data?.signature,
      data?.signatureMetadata,
      data
    );
    const uid = verifiedSig.uid;
    const verifiedDeviceKeyId = verifiedSig.deviceKeyId;
    const nonce = verifiedSig.nonce;
    const tokenActiveSessionId = context.auth?.token?.activeSessionId || null;

    const artifactId = typeof data?.artifactId === "string" ? data.artifactId.trim() : null;
    if (!artifactId) {
      throw new functions.https.HttpsError("invalid-argument", "Valid artifactId is required.");
    }

    const db = admin.firestore();

    return await db.runTransaction(async (transaction) => {
      const nonceRef = nonce ? db.doc(`users/${uid}/nonces/${nonce}`) : null;
      const tombstoneRef = db.doc(`deleted_users/${uid}`);
      const settingsRef = db.doc(`users/${uid}/private/settings`);
      const artifactRef = db.doc(`artifacts/${artifactId}`);
      const reactionRef = db.doc(`artifacts/${artifactId}/reactions/${uid}`);

      // ALL READS FIRST
      const [nonceSnap, tombstoneSnap, settingsSnap, artifactSnap, reactionSnap] = await Promise.all([
        nonceRef ? transaction.get(nonceRef) : Promise.resolve(null),
        transaction.get(tombstoneRef),
        transaction.get(settingsRef),
        transaction.get(artifactRef),
        transaction.get(reactionRef),
      ]);

      // CHECKS SECOND
      if (nonceSnap && nonceSnap.exists) {
        throw new functions.https.HttpsError("already-exists", "Nonce has already been consumed (replay attack detected).");
      }

      if (tombstoneSnap.exists) {
        throw new functions.https.HttpsError("permission-denied", "User account deleted or deletion in progress.");
      }

      if (!settingsSnap.exists) {
        throw new functions.https.HttpsError("permission-denied", "Active session settings document not found.");
      }

      const settingsData = settingsSnap.data() || {};
      const activeSessionId = settingsData.activeSessionId;
      if (!activeSessionId || (tokenActiveSessionId && activeSessionId !== tokenActiveSessionId)) {
        throw new functions.https.HttpsError("permission-denied", "Session revoked or active session mismatch.");
      }

      if (settingsData.recoveryFreezeUntil) {
        let freezeUntilMs = 0;
        if (typeof settingsData.recoveryFreezeUntil.toMillis === "function") {
          freezeUntilMs = settingsData.recoveryFreezeUntil.toMillis();
        } else {
          freezeUntilMs = Number(settingsData.recoveryFreezeUntil);
        }
        if (isNaN(freezeUntilMs) || freezeUntilMs <= 0 || freezeUntilMs > Date.now()) {
          throw new functions.https.HttpsError("permission-denied", "Publication or engagement frozen due to recent account recovery.");
        }
      }

      const activeDeviceKeyId = settingsData.activeDeviceKeyId;
      if (
        !activeDeviceKeyId ||
        typeof activeDeviceKeyId !== "string" ||
        activeDeviceKeyId.trim().length === 0 ||
        !verifiedDeviceKeyId ||
        verifiedDeviceKeyId !== activeDeviceKeyId
      ) {
        throw new functions.https.HttpsError(
          "permission-denied",
          "Device key missing, revoked, or device key mismatch."
        );
      }

      if (!artifactSnap.exists) {
        throw new functions.https.HttpsError("not-found", "Artifact document not found.");
      }

      // WRITES THIRD
      if (nonceRef) {
        transaction.set(nonceRef, {
          uid,
          consumedAt: FieldValue.serverTimestamp(),
          operation: "TOGGLE_RESONATION",
          artifactId,
        });
      }

      let isResonated: boolean;
      if (reactionSnap.exists) {
        transaction.delete(reactionRef);
        transaction.update(artifactRef, {
          reactionCount: FieldValue.increment(-1),
        });
        isResonated = false;
      } else {
        transaction.set(reactionRef, {
          userId: uid,
          type: data?.type || "I_HEAR_YOU",
          createdAt: FieldValue.serverTimestamp(),
        });
        transaction.update(artifactRef, {
          reactionCount: FieldValue.increment(1),
        });
        isResonated = true;
      }

      return { status: "SUCCESS", artifactId, isResonated };
    });
  }
);

/**
 * Callable Cloud Function: postComment
 * Authoritatively handles comment posts with active session enforcement.
 */
export const postComment = functions.runWith({ enforceAppCheck: true }).https.onCall(
  async (data: any, context: functions.https.CallableContext) => {
    const verifiedSig = await verifyTier3DeviceSignature(
      context,
      "POST_COMMENT",
      "postComment",
      data?.signature,
      data?.signatureMetadata,
      data
    );
    const uid = verifiedSig.uid;
    const verifiedDeviceKeyId = verifiedSig.deviceKeyId;
    const nonce = verifiedSig.nonce;
    const tokenActiveSessionId = context.auth?.token?.activeSessionId || null;

    const artifactId = typeof data?.artifactId === "string" ? data.artifactId.trim() : null;
    const text = typeof data?.text === "string" ? data.text.trim() : null;

    if (!artifactId || !text || text.length === 0 || text.length > 1000) {
      throw new functions.https.HttpsError("invalid-argument", "Valid artifactId and non-empty text (<= 1000 chars) are required.");
    }

    const db = admin.firestore();

    return await db.runTransaction(async (transaction) => {
      const nonceRef = nonce ? db.doc(`users/${uid}/nonces/${nonce}`) : null;
      const tombstoneRef = db.doc(`deleted_users/${uid}`);
      const settingsRef = db.doc(`users/${uid}/private/settings`);
      const artifactRef = db.doc(`artifacts/${artifactId}`);

      // ALL READS FIRST
      const [nonceSnap, tombstoneSnap, settingsSnap, artifactSnap] = await Promise.all([
        nonceRef ? transaction.get(nonceRef) : Promise.resolve(null),
        transaction.get(tombstoneRef),
        transaction.get(settingsRef),
        transaction.get(artifactRef),
      ]);

      // CHECKS SECOND
      if (nonceSnap && nonceSnap.exists) {
        throw new functions.https.HttpsError("already-exists", "Nonce has already been consumed (replay attack detected).");
      }

      if (tombstoneSnap.exists) {
        throw new functions.https.HttpsError("permission-denied", "User account deleted or deletion in progress.");
      }

      if (!settingsSnap.exists) {
        throw new functions.https.HttpsError("permission-denied", "Active session settings document not found.");
      }

      const settingsData = settingsSnap.data() || {};
      const activeSessionId = settingsData.activeSessionId;
      if (!activeSessionId || (tokenActiveSessionId && activeSessionId !== tokenActiveSessionId)) {
        throw new functions.https.HttpsError("permission-denied", "Session revoked or active session mismatch.");
      }

      if (settingsData.recoveryFreezeUntil) {
        let freezeUntilMs = 0;
        if (typeof settingsData.recoveryFreezeUntil.toMillis === "function") {
          freezeUntilMs = settingsData.recoveryFreezeUntil.toMillis();
        } else {
          freezeUntilMs = Number(settingsData.recoveryFreezeUntil);
        }
        if (isNaN(freezeUntilMs) || freezeUntilMs <= 0 || freezeUntilMs > Date.now()) {
          throw new functions.https.HttpsError("permission-denied", "Publication or engagement frozen due to recent account recovery.");
        }
      }

      const activeDeviceKeyId = settingsData.activeDeviceKeyId;
      if (
        !activeDeviceKeyId ||
        typeof activeDeviceKeyId !== "string" ||
        activeDeviceKeyId.trim().length === 0 ||
        !verifiedDeviceKeyId ||
        verifiedDeviceKeyId !== activeDeviceKeyId
      ) {
        throw new functions.https.HttpsError(
          "permission-denied",
          "Device key missing, revoked, or device key mismatch."
        );
      }

      if (!artifactSnap.exists) {
        throw new functions.https.HttpsError("not-found", "Artifact document not found.");
      }

      // WRITES THIRD
      if (nonceRef) {
        transaction.set(nonceRef, {
          uid,
          consumedAt: FieldValue.serverTimestamp(),
          operation: "POST_COMMENT",
          artifactId,
        });
      }

      const commentId = crypto.randomUUID();
      const commentRef = db.doc(`artifacts/${artifactId}/comments/${commentId}`);

      transaction.set(commentRef, {
        id: commentId,
        artifactId,
        creatorId: uid,
        text,
        status: "ACTIVE",
        createdAt: FieldValue.serverTimestamp(),
      });

      transaction.update(artifactRef, {
        commentCount: FieldValue.increment(1),
      });

      return { status: "SUCCESS", commentId, artifactId };
    });
  }
);



/**
 * Triggers on reaction intent to authoritatively create notification and markers.
 */
export const onReactionIntentCreated = functions.firestore
  .document("users/{uid}/private/intents/reactions/{artifactId}")
  .onCreate(async (snapshot, context) => {
    const uid = context.params.uid;
    const artifactId = context.params.artifactId;
    const data = snapshot.data();

    if (!data || data.action !== "ADD") return null;

    const idempotencyKey = `react_${uid}_${artifactId}_${data.timestamp?.seconds || "initial"}`;

    return withIdempotency(idempotencyKey, async () => {
      const db = admin.firestore();

      // 1. Get Artifact Owner and verify visibility
      const artifactDoc = await db.collection("artifacts").doc(artifactId).get();
      if (!artifactDoc.exists) return;
      const artifactData = artifactDoc.data()!;

      // Resolve Artifact Creator's Firebase Auth UID via author.anonymousId -> persona_mapping
      const authorAnonId = artifactData.author?.anonymousId;
      let ownerId: string | null = null;
      if (authorAnonId) {
        const mappingDoc = await db.collection("persona_mapping").doc(authorAnonId).get();
        ownerId = mappingDoc.data()?.userId || null;
        if (!ownerId) {
          const userQuery = await db.collection("users").where("anonymousId", "==", authorAnonId).limit(1).get();
          if (!userQuery.empty) {
            ownerId = userQuery.docs[0].id;
          }
        }
      }

      const actorDoc = await db.collection("users").doc(uid).get();
      const actorAnonId = actorDoc.data()?.anonymousId || "unknown";

      // Defense-in-depth: Prohibit creator from reacting to their own artifact
      if ((ownerId && ownerId === uid) || (authorAnonId && actorAnonId !== "unknown" && authorAnonId === actorAnonId)) {
        logger.warn(`[REACTION_REJECTED] Self-Resonate prohibited | UID=${uid} | ArtifactID=${artifactId}`);
        await db.doc(`users/${uid}/private/interactions/reactions/${artifactId}`).delete().catch(() => undefined);
        await snapshot.ref.delete().catch(() => undefined);
        return;
      }

      // 1.5 Server-Side Eligibility Gate: DISAGREE & DISLIKE reactions require 50% listening eligibility (isCommentUnlocked === true)
      const isDisagreeOrDislikeType = data.type === "disagree" || data.type === "respectfully_disagree" || data.type === "DISAGREE" || data.type === "dislike" || data.type === "DISLIKE";
      if (isDisagreeOrDislikeType) {
        const engagementDoc = await db.doc(`users/${uid}/engagement/${artifactId}`).get();
        const isUnlocked = engagementDoc.exists && engagementDoc.data()?.isCommentUnlocked === true;

        if (!isUnlocked) {
          logger.warn(`[REACTION_REJECTED] Dislike/Disagree requires 50% listening eligibility (isCommentUnlocked === true) | UID=${uid} | ArtifactID=${artifactId}`);
          await db.doc(`users/${uid}/private/interactions/reactions/${artifactId}`).delete().catch(() => undefined);
          await snapshot.ref.delete().catch(() => undefined);
          return;
        }
      }

      // Privacy Boundary: Block notifications for private artifacts if not by owner
      if (!artifactData.isPublic && ownerId && ownerId !== uid) {
        logger.info(`[REACTION_NOTIF] Suppressed for private artifact | ArtifactID=${artifactId}`);
        return;
      }

      const reactionId = `${artifactId}_${actorAnonId}`;
      const globalRef = db.collection("artifact_reactions").doc(reactionId);

      await db.runTransaction(async (transaction) => {
        const globalDoc = await transaction.get(globalRef);
        if (globalDoc.exists) return;

        // 2. Create Global Reaction Marker (Sanitized: No raw UIDs)
        transaction.set(globalRef, {
          artifactId: artifactId,
          authorAnonymousId: actorAnonId, // Public identity pivot
          type: data.type,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      });

      // 3. Create Notification for Owner (with Preference Check)
      if (ownerId && ownerId !== uid) {
        const ownerSettingsDoc = await db.collection("users").doc(ownerId)
          .collection("private").doc("settings")
          .get();

        // Silent Ignore Boundary Check (Phase 6.3.1)
        const ignoreDoc = await db.collection("users").doc(ownerId)
          .collection("private").doc("ignored_users")
          .collection("users").doc(uid)
          .get();

        if (ignoreDoc.exists) {
          logger.info(`[REACTION_NOTIF] Suppressed due to ignore | Recipient=${ownerId} | Sender=${uid}`);
          return;
        }

        if (ownerSettingsDoc.data()?.notificationsEnabled !== false) {
          // Create Notification (Sanitized actorId)
          const actorDoc = await db.collection("users").doc(uid).get();
          const actorAnonId = actorDoc.data()?.anonymousId || "unknown";

          await db.collection("notifications").add({
            userId: ownerId,
            actorId: actorAnonId,
            message: `RESONANCE|${data.type}`,
            artifactId: artifactId,
            type: "RESONANCE",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            isRead: false,
            deliveryStatus: "PENDING",
          });
        }
      }

      logger.interaction("REACTION_SUCCESS", {userId: uid, artifactId: artifactId}, "SUCCESS");
    });
  });

/**
 * Triggers on reaction intent deletion.
 */
export const onReactionIntentDeleted = functions.firestore
  .document("users/{uid}/private/intents/reactions/{artifactId}")
  .onDelete(async (snapshot, context) => {
    const uid = context.params.uid;
    const artifactId = context.params.artifactId;

    const db = admin.firestore();

    // Fetch anonymousId to find the global reaction doc
    const userDoc = await db.collection("users").doc(uid).get();
    const anonId = userDoc.data()?.anonymousId;

    if (anonId) {
      const reactionId = `${artifactId}_${anonId}`;
      await db.collection("artifact_reactions").doc(reactionId).delete();
    }

    logger.interaction("REACTION_REMOVED", {userId: uid, artifactId: artifactId}, "SUCCESS");
    return null;
  });

/**
 * Authoritatively handles artifact creation notifications.
 */
export const onArtifactCreated = functions.firestore
  .document("artifacts/{artifactId}")
  .onCreate(async (snapshot, context) => {
    const data = snapshot.data();
    if (!data || data.status !== "ACTIVE") return null;

    const artifactId = context.params.artifactId;
    const userId = data.userId;
    const title = data.title || "Unknown Artifact";

    const idempotencyKey = `art_notif_${artifactId}`;

    return withIdempotency(idempotencyKey, async () => {
      const db = admin.firestore();

      await db.collection("notifications").add({
        userId: userId,
        message: `NEW_ARTIFACT|${title}`,
        artifactId: artifactId,
        type: "SYSTEM",
        createdAt: FieldValue.serverTimestamp(),
        isRead: false,
        deliveryStatus: "PENDING",
      });

      logger.info(`Creation notification sent for artifact ${artifactId}`);
    });
  });

/**
 * Authoritatively updates identity fields in batches, ensuring version safety.
 *
 * @param db The Firestore instance.
 * @param query The query identifying candidate documents.
 * @param updateData The identity fields to update.
 * @param newVersion The target identity version.
 * @param label A diagnostic label for logging.
 */
export async function updateIdentitySafe(
  db: admin.firestore.Firestore,
  query: admin.firestore.Query,
  updateData: any,
  newVersion: number,
  label: string
): Promise<number> {
  let totalProcessed = 0;
  let totalUpdated = 0;
  let lastDoc = null;

  try {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      let pagedQuery = query.orderBy("__name__").limit(500);
      if (lastDoc) {
        pagedQuery = pagedQuery.startAfter(lastDoc);
      }

      const querySnapshot = await pagedQuery.get();
      if (querySnapshot.size === 0) break;

      const batch = db.batch();
      let updatedInBatch = 0;

      querySnapshot.docs.forEach((doc) => {
        const docData = doc.data();
        const storedPropagationVersion = docData.identityPropagationVersion !== undefined ? docData.identityPropagationVersion : 0;
        // Invariant: Only update if the incoming version is newer.
        // This handles concurrent resets and prevents stale overwrites.
        if (newVersion > storedPropagationVersion) {
          batch.update(doc.ref, {
            ...updateData,
            identityPropagationVersion: newVersion,
          });
          updatedInBatch++;
        }
        lastDoc = doc;
      });

      if (updatedInBatch > 0) {
        await batch.commit();
        totalUpdated += updatedInBatch;
      }

      totalProcessed += querySnapshot.size;
      logger.info(`[IDENTITY_BATCH] ${label} | Processed=${querySnapshot.size} | Updated=${updatedInBatch} | Cumulative=${totalUpdated}`);

      if (querySnapshot.size < 500) break;
    }
    return totalUpdated;
  } catch (e) {
    logger.error(`[IDENTITY_BATCH] ${label} | ERROR:`, e);
    throw e;
  }
}

/**
 * Authoritative identity propagation triggered by identityResetVersion update.
 * Updates all historical Artifacts and Comments with the new anonymous identity.
 * Hardened with version safety and increased timeout for large historical sets.
 */
export const onUserIdentityReset = functions
  .runWith({
    timeoutSeconds: 540,
    memory: "512MB",
  })
  .firestore.document("users/{uid}")
  .onUpdate(async (change, context) => {
    const newData = change.after.data();
    const oldData = change.before.data();

    if (!newData || !oldData) return null;

    const newVersion = newData.identityMetadata?.identityResetVersion || 0;
    const oldVersion = oldData.identityMetadata?.identityResetVersion || 0;

    // Trigger only on monotonic version increase
    if (newVersion <= oldVersion) return null;

    const uid = context.params.uid;
    const db = admin.firestore();

    logger.info(`[IDENTITY_PROPAGATION] START | UID=${uid} | Version=${newVersion}`);

    try {
      // HISTORICAL DISPLAY REWRITE REMOVED:
      // Public presentation identity is now dynamically resolved from the current Creator profile.
      // Batch updates of historical artifact.author and comment.author display fields are no longer performed.

      // 3.5 Optional Relationship Severing (Phase 6.4 Clean Break)
      const shouldSever = newData.identityMetadata?.severRelationships === true;
      if (shouldSever) {
        logger.info(`[IDENTITY_PROPAGATION] SEVERING RELATIONSHIPS | UID=${uid}`);
        const oldAnonId = oldData.anonymousId;
        await scaleResonanceCleanup(db, uid, "out", oldAnonId);
        await scaleResonanceCleanup(db, uid, "in", oldAnonId);
      }

      // 4. Finalize: Update lastCompletedIdentityVersion (Atomic Transaction)
      await db.runTransaction(async (transaction) => {
        const userRef = db.collection("users").doc(uid);
        const userDoc = await transaction.get(userRef);
        if (!userDoc.exists) return;

        const currentCompleted = userDoc.data()?.identityMetadata?.lastCompletedIdentityVersion || 0;

        const finalUpdate: any = {
          "identityMetadata.lastCompletedIdentityVersion": Math.max(newVersion, currentCompleted),
          "identityMetadata.resetCompletedAt": FieldValue.serverTimestamp(),
          // Purge the trigger flag
          "identityMetadata.severRelationships": FieldValue.delete(),
        };

        // If relationships were severed, reset counters to 0 to prevent ghost counts
        if (shouldSever) {
          finalUpdate.resonanceInCount = 0;
          finalUpdate.followersCount = 0;
          finalUpdate.resonanceOutCount = 0;
          finalUpdate.followingCount = 0;
        }

        transaction.update(userRef, finalUpdate);
      });

      logger.info(`[IDENTITY_PROPAGATION] SUCCESS | UID=${uid} | Version=${newVersion}`);
      return null;
    } catch (error) {
      logger.error(`[IDENTITY_PROPAGATION] FATAL ERROR | UID=${uid} | Version=${newVersion}:`, error);
      throw error; // Trigger Function retry
    }
  });

/**
 * Authoritatively syncs public profile metadata to the sanitized profiles collection.
 * Triggered on any update to a user document.
 * Hardened with event retry policy, atomic transactions, and stale write guards.
 */
export const onUserProfileUpdated = functions
  .runWith({
    failurePolicy: true,
  })
  .firestore.document("users/{uid}")
  .onWrite(async (change, context) => {
    const newData = change.after.data();
    if (!newData) {
      // Deletion handled by onUserDeleted
      return null;
    }

    const anonymousId = newData.anonymousId;
    if (!anonymousId) return null;

    const uid = context.params.uid;

    // Determine authoritative event timestamp from source user document write
    let eventTimestamp: admin.firestore.Timestamp;
    if (change.after.exists && change.after.updateTime) {
      eventTimestamp = change.after.updateTime;
    } else if (change.before.exists && change.before.updateTime) {
      eventTimestamp = change.before.updateTime;
    } else if (context.timestamp) {
      eventTimestamp = admin.firestore.Timestamp.fromDate(new Date(context.timestamp));
    } else {
      eventTimestamp = admin.firestore.Timestamp.now();
    }

    const incomingIdentityVersion = typeof newData.identityMetadata?.identityResetVersion === "number"
      ? newData.identityMetadata.identityResetVersion
      : 0;

    const resolvedAvatarConfig = resolveAvatarConfiguration(newData.avatarConfig);

    const profileData = {
      id: anonymousId,
      name: newData.anonymousName || "quiet presence",
      sigil: newData.anonymousSigil || "",
      sigilSeed: newData.sigilSeed || "",
      sigilColor: newData.sigilColor || "#FFD700",
      sigilConfig: newData.sigilConfig || {},
      bio: FieldValue.delete(),
      resonanceInCount: newData.resonanceInCount || 0,
      resonanceOutCount: newData.resonanceOutCount || 0,
      followersCount: newData.followersCount || 0,
      followingCount: newData.followingCount || 0,
      identityVersion: incomingIdentityVersion,
      avatarConfig: resolvedAvatarConfig,
      updatedAt: eventTimestamp,
    };

    const db = admin.firestore();

    try {
      await db.runTransaction(async (transaction) => {
        const profileRef = db.collection("profiles").doc(anonymousId);
        const userRef = db.collection("users").doc(uid);

        const [profileSnap, userSnap] = await Promise.all([
          transaction.get(profileRef),
          transaction.get(userRef),
        ]);

        // Guard 1: Stale event from a superseded user identity on users/{uid}
        if (userSnap.exists) {
          const currentUserData = userSnap.data();
          const currentIdentityVersion = typeof currentUserData?.identityMetadata?.identityResetVersion === "number"
            ? currentUserData.identityMetadata.identityResetVersion
            : 0;
          const currentAnonId = currentUserData?.anonymousId;

          if (currentIdentityVersion > incomingIdentityVersion || (currentAnonId && currentAnonId !== anonymousId && currentIdentityVersion >= incomingIdentityVersion)) {
            logger.info(`[PROFILE_SYNC] Suppressed stale event for UID ${uid} | Incoming identity (${anonymousId}, v${incomingIdentityVersion}) superseded by current user identity (${currentAnonId}, v${currentIdentityVersion})`);
            return;
          }
        }

        // Guard 2: Stale write / reordered updates on profiles/{anonymousId}
        if (profileSnap.exists) {
          const existingProfile = profileSnap.data();
          const existingIdentityVersion = typeof existingProfile?.identityVersion === "number"
            ? existingProfile.identityVersion
            : 0;

          if (existingIdentityVersion > incomingIdentityVersion) {
            logger.info(`[PROFILE_SYNC] Suppressed stale event for persona ${anonymousId} | Incoming version v${incomingIdentityVersion} < Existing version v${existingIdentityVersion}`);
            return;
          }

          if (existingIdentityVersion === incomingIdentityVersion) {
            const existingUpdatedAt = existingProfile?.updatedAt;
            if (existingUpdatedAt && typeof existingUpdatedAt.toMillis === "function") {
              if (eventTimestamp.toMillis() <= existingUpdatedAt.toMillis()) {
                logger.info(`[PROFILE_SYNC] Suppressed stale event for persona ${anonymousId} | EventTS=${eventTimestamp.toMillis()} <= StoredTS=${existingUpdatedAt.toMillis()}`);
                return;
              }
            }
          }
        }

        // Atomic writes across profile, persona_mapping, and identity_history
        // 1. Sanitized Public Profile
        transaction.set(profileRef, profileData, { merge: true });

        // 2. Private Persona Mapping
        const personaMappingRef = db.collection("persona_mapping").doc(anonymousId);
        transaction.set(personaMappingRef, {
          userId: uid,
          updatedAt: eventTimestamp,
        }, { merge: true });

        // 3. Private Identity History
        const identityHistoryRef = db.collection("users").doc(uid)
          .collection("private").doc("identity_history")
          .collection("personas").doc(anonymousId);
        transaction.set(identityHistoryRef, {
          anonymousId: anonymousId,
          addedAt: eventTimestamp,
        }, { merge: true });
      });

      logger.info(`[PROFILE_SYNC] Synced ${anonymousId} for UID ${uid}`);
      return null;
    } catch (error) {
      logger.error(`[PROFILE_SYNC] FATAL ERROR | UID=${uid} | AnonymousId=${anonymousId}:`, error);
      throw error; // Re-throw error to trigger Function retry policy
    }
  });

/**
 * Authoritatively maintains profiles/{personaId}.artifactsCount.
 * Triggered on any write to artifacts/{artifactId}.
 * Uses exact count() query and transactional timestamp guard to prevent stale overwrites.
 */
export const onArtifactWritten = functions.firestore
  .document("artifacts/{artifactId}")
  .onWrite(async (change, context) => {
    const beforeData = change.before.exists ? change.before.data() : null;
    const afterData = change.after.exists ? change.after.data() : null;

    // Helper to extract persona ID
    const getPersonaId = (data: any): string | null => {
      if (!data) return null;
      const pid = data.author?.anonymousId || data.anonymousId;
      return (typeof pid === "string" && pid.trim().length > 0) ? pid.trim() : null;
    };

    const beforePersonaId = getPersonaId(beforeData);
    const afterPersonaId = getPersonaId(afterData);

    const isBeforeEligible = beforeData ? (beforeData.status === "ACTIVE" && beforeData.isPublic === true) : false;
    const isAfterEligible = afterData ? (afterData.status === "ACTIVE" && afterData.isPublic === true) : false;

    // If eligibility and persona ID did not change (e.g. title/audio metadata edit), exit early
    if (beforePersonaId === afterPersonaId && isBeforeEligible === isAfterEligible && change.before.exists && change.after.exists) {
      return null;
    }

    // Collect affected personas (can be up to 2 if persona reassignment occurred)
    const affectedPersonas = new Set<string>();
    if (beforePersonaId) affectedPersonas.add(beforePersonaId);
    if (afterPersonaId) affectedPersonas.add(afterPersonaId);

    if (affectedPersonas.size === 0) {
      return null;
    }

    // Determine authoritative event timestamp
    let eventTimestamp: admin.firestore.Timestamp;
    if (change.after.exists && change.after.updateTime) {
      eventTimestamp = change.after.updateTime;
    } else if (change.before.exists && change.before.updateTime) {
      eventTimestamp = change.before.updateTime;
    } else if (context.timestamp) {
      eventTimestamp = admin.firestore.Timestamp.fromDate(new Date(context.timestamp));
    } else {
      eventTimestamp = admin.firestore.Timestamp.now();
    }

    const db = admin.firestore();

    for (const personaId of affectedPersonas) {
      // 1. Calculate exact count outside transaction
      const countSnap = await db.collection("artifacts")
        .where("author.anonymousId", "==", personaId)
        .where("isPublic", "==", true)
        .where("status", "==", "ACTIVE")
        .count()
        .get();

      const exactCount = countSnap.data().count;

      // 2. Execute Firestore transaction with stale-write timestamp guard
      await db.runTransaction(async (transaction) => {
        const profileRef = db.collection("profiles").doc(personaId);
        const profileSnap = await transaction.get(profileRef);

        if (profileSnap.exists) {
          const existingLastUpdated = profileSnap.data()?.artifactsCountLastUpdated;
          if (existingLastUpdated && typeof existingLastUpdated.toMillis === "function") {
            if (eventTimestamp.toMillis() <= existingLastUpdated.toMillis()) {
              logger.info(`[ON_ARTIFACT_WRITTEN] Suppressed stale event for persona ${personaId} | EventTS=${eventTimestamp.toMillis()} <= StoredTS=${existingLastUpdated.toMillis()}`);
              return;
            }
          }
        }

        transaction.set(profileRef, {
          id: personaId,
          artifactsCount: exactCount,
          artifactsCountLastUpdated: eventTimestamp,
        }, { merge: true });
      });

      logger.info(`[ON_ARTIFACT_WRITTEN] Updated profile ${personaId} | Count=${exactCount} | EventTS=${eventTimestamp.toMillis()}`);
    }

    return null;
  });

/**
 * Hardened for idempotency and scalability with increased timeout and memory.
 * Preserves production region us-east1 and enforces transactional initialization.
 */
export const onUserDeleted = functions
  .region("us-east1")
  .runWith({
    timeoutSeconds: 540,
    memory: "1GB",
    failurePolicy: true,
  })
  .auth.user()
  .onDelete(async (user) => {
    const uid = user.uid;
    const db = admin.firestore();

    logger.info(`[DELETE USER] START | UID=${uid}`);

    const tombstoneRef = db.collection("deleted_users").doc(uid);
    const deletionReqRef = db.collection("deletion_requests").doc(uid);

    // Transactional authorization and initialization guard
    const checkResult = await db.runTransaction(async (transaction) => {
      const tombstoneDoc = await transaction.get(tombstoneRef);
      const deletionReqDoc = await transaction.get(deletionReqRef);

      const tombstoneData = tombstoneDoc.exists ? tombstoneDoc.data() : null;
      const deletionReqData = deletionReqDoc.exists ? deletionReqDoc.data() : null;

      // 1. Expected Auth deletion after trusted Phase B cleanup workflow has successfully completed, OR duplicate completed event
      if (tombstoneData?.state === "DELETED" || deletionReqData?.phaseBState === "COMPLETED") {
        return { action: "ACK_COMPLETED" };
      }

      // 2. Expected Auth deletion currently in-progress under an authorized claim (AUTH_DELETION_RUNNING)
      if (
        deletionReqData?.phaseBState === "AUTH_DELETION_RUNNING" ||
        tombstoneData?.phaseBState === "AUTH_DELETION_RUNNING"
      ) {
        return { action: "ACK_AUTH_DELETION_RUNNING" };
      }

      // 3. Duplicate Auth deletion event for unexpected Auth deletion already recorded
      if (tombstoneData?.state === "UNEXPECTED_AUTH_DELETION" || deletionReqData?.phaseBState === "UNEXPECTED_AUTH_DELETION") {
        return { action: "ACK_UNEXPECTED" };
      }

      // 4. Unexpected Auth deletion before Phase A completion
      const isDraining = deletionReqDoc.exists && deletionReqData?.status === "DRAINING";
      const isPhaseAIncomplete = !deletionReqDoc.exists || deletionReqData?.status !== "COMPLETED" || deletionReqData?.drainingCompleted !== true;

      if (isDraining || isPhaseAIncomplete) {
        transaction.set(tombstoneRef, {
          state: "UNEXPECTED_AUTH_DELETION",
          phaseBState: "UNEXPECTED_AUTH_DELETION",
          unexpectedAuthDeletion: true,
          unexpectedAuthDeletedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });

        transaction.set(deletionReqRef, {
          phaseBState: "UNEXPECTED_AUTH_DELETION",
          unexpectedAuthDeletion: true,
          unexpectedAuthDeletedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });

        return { action: "UNEXPECTED_AUTH_DELETION" };
      }

      // 5. Auth deletion while Phase B orchestration is active but Auth deletion has NOT been authorized via claimAuthDeletionExecution (AUTH_DELETION_RUNNING).
      // Record unexpected/unauthorized Auth deletion durably and halt destructive data cleanup.
      transaction.set(tombstoneRef, {
        state: "UNEXPECTED_AUTH_DELETION",
        phaseBState: "UNEXPECTED_AUTH_DELETION",
        unexpectedAuthDeletion: true,
        unexpectedAuthDeletedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });

      transaction.set(deletionReqRef, {
        phaseBState: "UNEXPECTED_AUTH_DELETION",
        unexpectedAuthDeletion: true,
        unexpectedAuthDeletedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });

      return { action: "UNAUTHORIZED_PHASE_B_AUTH_DELETION" };
    });

    if (
      checkResult.action === "ACK_COMPLETED" ||
      checkResult.action === "ACK_UNEXPECTED" ||
      checkResult.action === "ACK_AUTH_DELETION_RUNNING"
    ) {
      logger.info(
        `[DELETE USER] IDEMPOTENT_ACK | UID=${uid} | Expected, in-progress, or duplicate Auth deletion event acknowledged idempotently (action=${checkResult.action}).`
      );
      return null;
    }

    if (checkResult.action === "UNEXPECTED_AUTH_DELETION") {
      logger.error(`[DELETE USER] UNEXPECTED_AUTH_DELETION | UID=${uid} | Auth user was deleted before Phase A completion. Halting destructive cleanup.`);
      return null;
    }

    if (checkResult.action === "UNAUTHORIZED_PHASE_B_AUTH_DELETION") {
      logger.error(`[DELETE USER] UNAUTHORIZED_PHASE_B_AUTH_DELETION | UID=${uid} | Auth user was deleted while Phase B orchestration was active but permanent cleanup was not authorized and completed. Halting destructive cleanup.`);
      return null;
    }

    return null;
  });

function isResonanceMarkerActive(data: FirebaseFirestore.DocumentData | undefined): boolean {
  if (!data) return false;
  if (data.status !== undefined && data.status !== null) {
    return data.status === "ACTIVE";
  }
  // Legacy pre-SMGA markers lacked a status field; existence denoted an active relationship.
  return true;
}

function isReciprocalIdentityVerified(
  type: "in" | "out",
  otherPersonaId: string,
  myCandidatePersonaId: string,
  reciprocalData: FirebaseFirestore.DocumentData | undefined
): boolean {
  if (!reciprocalData) return false;
  if (type === "out") {
    // Reciprocal is otherUser/resonance_in/{myCandidatePersonaId}
    if (
      typeof reciprocalData.followerAnonymousId === "string" &&
      reciprocalData.followerAnonymousId.trim() !== "" &&
      reciprocalData.followerAnonymousId.trim() !== myCandidatePersonaId
    ) {
      return false;
    }
    if (
      typeof reciprocalData.targetAnonymousId === "string" &&
      reciprocalData.targetAnonymousId.trim() !== "" &&
      reciprocalData.targetAnonymousId.trim() !== otherPersonaId
    ) {
      return false;
    }
    return true;
  }

  // Reciprocal is otherUser/resonance_out/{myCandidatePersonaId}
  if (
    typeof reciprocalData.targetAnonymousId === "string" &&
    reciprocalData.targetAnonymousId.trim() !== "" &&
    reciprocalData.targetAnonymousId.trim() !== myCandidatePersonaId
  ) {
    return false;
  }
  if (
    typeof reciprocalData.actorAnonymousId === "string" &&
    reciprocalData.actorAnonymousId.trim() !== "" &&
    reciprocalData.actorAnonymousId.trim() !== otherPersonaId
  ) {
    return false;
  }
  return true;
}

/**
 * Scales resonance cleanup by processing in pages and using parallel transactions.
 * Supports both new-schema symmetric markers (actorAnonymousId / targetAnonymousId)
 * and legacy markers via current-persona and verified historical-persona fallback.
 */
export async function scaleResonanceCleanup(
  db: admin.firestore.Firestore,
  uid: string,
  type: "in" | "out",
  myPersonaId?: string
): Promise<number> {
  const collectionName = type === "in" ? "resonance_in" : "resonance_out";
  const reciprocalCollection = type === "out" ? "resonance_in" : "resonance_out";
  const batchSize = 100;
  let totalDeleted = 0;

  let historicalPersonasPromise: Promise<string[]> | null = null;
  const getHistoricalPersonaIds = (): Promise<string[]> => {
    if (!historicalPersonasPromise) {
      historicalPersonasPromise = (async () => {
        const historySnap = await db
          .collection("users")
          .doc(uid)
          .collection("private")
          .doc("identity_history")
          .collection("personas")
          .get();
        const historyDocs = historySnap && Array.isArray(historySnap.docs) ? historySnap.docs : [];
        const ids: string[] = [];
        const seen = new Set<string>();
        for (const hDoc of historyDocs) {
          const hData = typeof hDoc.data === "function" ? hDoc.data() : {};
          const candId =
            typeof hData?.anonymousId === "string" && hData.anonymousId.trim() !== ""
              ? hData.anonymousId.trim()
              : hDoc.id;
          if (candId && !seen.has(candId)) {
            seen.add(candId);
            ids.push(candId);
          }
        }
        return ids;
      })();
    }
    return historicalPersonasPromise;
  };

  const updateData =
    type === "out"
      ? {
          resonanceInCount: FieldValue.increment(-1),
          followersCount: FieldValue.increment(-1),
        }
      : {
          resonanceOutCount: FieldValue.increment(-1),
          followingCount: FieldValue.increment(-1),
        };

  try {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const snapshot = await db
        .collection("users")
        .doc(uid)
        .collection(collectionName)
        .limit(batchSize)
        .get();

      if (snapshot.empty || snapshot.docs.length === 0) break;

      const promises = snapshot.docs.map(async (doc): Promise<{ deleted: boolean; alreadyGone: boolean }> => {
        const otherPersonaId = doc.id;
        const markerRef = doc.ref;
        const snapshotMarkerData = typeof doc.data === "function" ? (doc.data() || {}) : {};

        const deleteOrphanMarkerTx = async (): Promise<{ deleted: boolean; alreadyGone: boolean }> => {
          const deleted = await db.runTransaction(async (transaction) => {
            const markerDoc = await transaction.get(markerRef);
            if (!markerDoc.exists) return false;
            transaction.delete(markerRef);
            return true;
          });
          return { deleted, alreadyGone: !deleted };
        };

        // Resolve otherPersonaId -> otherUserId via persona_mapping
        const mappingDoc = await db.collection("persona_mapping").doc(otherPersonaId).get();
        const otherUserId =
          mappingDoc.exists && typeof mappingDoc.data()?.userId === "string"
            ? mappingDoc.data()!.userId.trim()
            : "";

        if (!otherUserId || otherUserId === uid) {
          logger.warn(`[RESONANCE_CLEANUP] Mapping missing or invalid for persona: ${otherPersonaId} (UID=${uid})`);
          return await deleteOrphanMarkerTx();
        }

        const otherUserRef = db.collection("users").doc(otherUserId);

        // 1. New-schema fast path using explicit symmetric reciprocal identity field
        const explicitField =
          type === "out" ? snapshotMarkerData.actorAnonymousId : snapshotMarkerData.targetAnonymousId;
        const explicitMyPersonaId =
          typeof explicitField === "string" && explicitField.trim() !== ""
            ? explicitField.trim()
            : null;

        if (explicitMyPersonaId) {
          const deleted = await db.runTransaction(async (transaction) => {
            const reciprocalRef = otherUserRef.collection(reciprocalCollection).doc(explicitMyPersonaId);

            // ALL READS FIRST
            const [markerDoc, reciprocalDoc, otherUserDoc] = await Promise.all([
              transaction.get(markerRef),
              transaction.get(reciprocalRef),
              transaction.get(otherUserRef),
            ]);

            if (!markerDoc.exists) return false;

            const currentMarkerData = markerDoc.data() || {};
            const reciprocalData = reciprocalDoc.exists ? reciprocalDoc.data() : undefined;
            const verified =
              reciprocalDoc.exists &&
              isReciprocalIdentityVerified(type, otherPersonaId, explicitMyPersonaId, reciprocalData);

            transaction.delete(markerRef);

            if (verified) {
              transaction.delete(reciprocalRef);
              if (
                otherUserDoc.exists &&
                isResonanceMarkerActive(currentMarkerData) &&
                isResonanceMarkerActive(reciprocalData)
              ) {
                transaction.update(otherUserRef, updateData);
              }
            }
            return true;
          });
          return { deleted, alreadyGone: !deleted };
        }

        // 2. Legacy fallback: try current-persona resolution first
        const tx1Result = await db.runTransaction(async (transaction) => {
          let candidatePersonaId =
            typeof myPersonaId === "string" && myPersonaId.trim() !== ""
              ? myPersonaId.trim()
              : null;

          if (!candidatePersonaId) {
            const userDoc = await transaction.get(db.collection("users").doc(uid));
            const rawAnonId = userDoc.exists ? userDoc.data()?.anonymousId : null;
            candidatePersonaId =
              typeof rawAnonId === "string" && rawAnonId.trim() !== ""
                ? rawAnonId.trim()
                : null;
          }

          if (!candidatePersonaId) {
            const markerDoc = await transaction.get(markerRef);
            if (!markerDoc.exists) {
              return { status: "ALREADY_GONE" as const, checkedPersonaId: null };
            }
            return { status: "NEEDS_HISTORY_FALLBACK" as const, checkedPersonaId: null };
          }

          const reciprocalRef = otherUserRef.collection(reciprocalCollection).doc(candidatePersonaId);
          // ALL READS FIRST
          const [markerDoc, reciprocalDoc, otherUserDoc] = await Promise.all([
            transaction.get(markerRef),
            transaction.get(reciprocalRef),
            transaction.get(otherUserRef),
          ]);

          if (!markerDoc.exists) {
            return { status: "ALREADY_GONE" as const, checkedPersonaId: candidatePersonaId };
          }

          const currentMarkerData = markerDoc.data() || {};
          const reciprocalData = reciprocalDoc.exists ? reciprocalDoc.data() : undefined;
          const verified =
            reciprocalDoc.exists &&
            isReciprocalIdentityVerified(type, otherPersonaId, candidatePersonaId, reciprocalData);

          if (verified) {
            transaction.delete(markerRef);
            transaction.delete(reciprocalRef);
            if (
              otherUserDoc.exists &&
              isResonanceMarkerActive(currentMarkerData) &&
              isResonanceMarkerActive(reciprocalData)
            ) {
              transaction.update(otherUserRef, updateData);
            }
            return { status: "DELETED" as const, checkedPersonaId: candidatePersonaId };
          }

          return { status: "NEEDS_HISTORY_FALLBACK" as const, checkedPersonaId: candidatePersonaId };
        });

        if (tx1Result.status === "DELETED") {
          return { deleted: true, alreadyGone: false };
        }
        if (tx1Result.status === "ALREADY_GONE") {
          return { deleted: false, alreadyGone: true };
        }

        // 3. Legacy historical fallback: inspect identity_history/personas and verify candidates
        const historicalIds = await getHistoricalPersonaIds();
        const remainingCandidates = historicalIds.filter((id) => id !== tx1Result.checkedPersonaId);

        let verifiedHistoricalPersonaId: string | null = null;
        if (remainingCandidates.length > 0) {
          const candidateChecks = await Promise.all(
            remainingCandidates.map(async (candId) => {
              const candSnap = await otherUserRef.collection(reciprocalCollection).doc(candId).get();
              if (!candSnap.exists) return null;
              const candData = candSnap.data();
              if (!isReciprocalIdentityVerified(type, otherPersonaId, candId, candData)) {
                return null;
              }
              return { personaId: candId, data: candData };
            })
          );

          const matchedCandidates = candidateChecks.filter(
            (c): c is { personaId: string; data: FirebaseFirestore.DocumentData | undefined } => c !== null
          );

          if (matchedCandidates.length === 1) {
            verifiedHistoricalPersonaId = matchedCandidates[0].personaId;
          } else if (matchedCandidates.length > 1) {
            // Attempt deterministic disambiguation via operationId, or single active match; never guess arbitrarily.
            if (typeof snapshotMarkerData.operationId === "string" && snapshotMarkerData.operationId.trim() !== "") {
              const opMatches = matchedCandidates.filter(
                (c) => c.data?.operationId === snapshotMarkerData.operationId
              );
              if (opMatches.length === 1) {
                verifiedHistoricalPersonaId = opMatches[0].personaId;
              }
            }
            if (!verifiedHistoricalPersonaId && isResonanceMarkerActive(snapshotMarkerData)) {
              const activeMatches = matchedCandidates.filter((c) => isResonanceMarkerActive(c.data));
              if (activeMatches.length === 1) {
                verifiedHistoricalPersonaId = activeMatches[0].personaId;
              }
            }
          }
        }

        if (!verifiedHistoricalPersonaId) {
          // No verified reciprocal relationship found: classify local marker as orphan and remove safely.
          logger.warn(`[RESONANCE_CLEANUP] Orphan/unresolvable ${collectionName} marker removed: ${otherPersonaId} (UID=${uid})`);
          return await deleteOrphanMarkerTx();
        }

        // Re-verify inside atomic transaction before deleting reciprocal marker / decrementing counters
        const tx2Deleted = await db.runTransaction(async (transaction) => {
          const reciprocalRef = otherUserRef.collection(reciprocalCollection).doc(verifiedHistoricalPersonaId!);
          // ALL READS FIRST
          const [markerDoc, reciprocalDoc, otherUserDoc] = await Promise.all([
            transaction.get(markerRef),
            transaction.get(reciprocalRef),
            transaction.get(otherUserRef),
          ]);

          if (!markerDoc.exists) return false;

          const currentMarkerData = markerDoc.data() || {};
          const reciprocalData = reciprocalDoc.exists ? reciprocalDoc.data() : undefined;
          const verified =
            reciprocalDoc.exists &&
            isReciprocalIdentityVerified(type, otherPersonaId, verifiedHistoricalPersonaId!, reciprocalData);

          transaction.delete(markerRef);

          if (verified) {
            transaction.delete(reciprocalRef);
            if (
              otherUserDoc.exists &&
              isResonanceMarkerActive(currentMarkerData) &&
              isResonanceMarkerActive(reciprocalData)
            ) {
              transaction.update(otherUserRef, updateData);
            }
          }
          return true;
        });

        return { deleted: tx2Deleted, alreadyGone: !tx2Deleted };
      });

      const results = await Promise.all(promises);
      let batchDeleted = 0;
      let alreadyGone = 0;
      for (const res of results) {
        if (res.deleted) batchDeleted++;
        else if (res.alreadyGone) alreadyGone++;
      }

      totalDeleted += batchDeleted;

      if (batchDeleted === 0) {
        if (alreadyGone < snapshot.docs.length) {
          throw new Error(
            `[RESONANCE_CLEANUP] Zero progress while ${snapshot.docs.length - alreadyGone} documents remain unprocessed in ${collectionName} for UID=${uid}.`
          );
        }
        const remainingSnap = await db
          .collection("users")
          .doc(uid)
          .collection(collectionName)
          .limit(1)
          .get();
        if (!remainingSnap.empty) {
          throw new Error(
            `[RESONANCE_CLEANUP] Zero progress made while documents remain in ${collectionName} for UID=${uid}.`
          );
        }
        break;
      }
    }
    return totalDeleted;
  } catch (e) {
    logger.error(`[RESONANCE_CLEANUP] UID=${uid} | Type=${type} | ERROR:`, e);
    throw e;
  }
}

/**
 * Safely parses and normalizes a potential Timestamp signal into a string key ("seconds.nanoseconds" or "millis").
 * Returns null if absent or invalid.
 */
export function parseTimestampKey(val: any): string | null {
  if (val === null || val === undefined) return null;

  if (typeof val === "object") {
    // 1. Standard Firestore Timestamp object with seconds and nanoseconds
    if (
      typeof val.seconds === "number" &&
      !isNaN(val.seconds) &&
      typeof val.nanoseconds === "number" &&
      !isNaN(val.nanoseconds)
    ) {
      return `${val.seconds}.${val.nanoseconds}`;
    }
    // 2. Internal private properties (_seconds, _nanoseconds) used by some SDK serializations
    if (
      typeof val._seconds === "number" &&
      !isNaN(val._seconds) &&
      typeof val._nanoseconds === "number" &&
      !isNaN(val._nanoseconds)
    ) {
      return `${val._seconds}.${val._nanoseconds}`;
    }
    // 3. Timestamp or Date object with toMillis()
    if (typeof val.toMillis === "function") {
      try {
        const millis = val.toMillis();
        if (typeof millis === "number" && !isNaN(millis)) {
          return `${millis}`;
        }
      } catch (_) {
        // Fall through
      }
    }
    // 4. JS Date object
    if (val instanceof Date) {
      const millis = val.getTime();
      if (!isNaN(millis)) {
        return `${millis}`;
      }
    }
  } else if (typeof val === "number" && !isNaN(val) && val > 0) {
    // 5. Positive numeric timestamp in millis
    return `${val}`;
  }

  return null;
}

/**
 * Authoritative backend validator for the "Listen Before You Respond" feature.
 * Triggers when a user's engagement record is updated.
 */
export const onEngagementUpdated = functions.firestore
  .document("users/{uid}/engagement/{artifactId}")
  .onWrite(async (change, context) => {
    const before = change.before.data();
    const after = change.after.data();

    if (!after) return null; // Deletion handled by onUserDeleted or onArtifactCleanup

    // 1. Loop Prevention & Idempotency
    // We only process if coverage, hasReachedEnd, or an administrative reprocessRequestedAt signal changed.
    const beforeCoverage = coverageToBase64(before?.coverage);
    const afterCoverage = coverageToBase64(after?.coverage);
    const coverageChanged = beforeCoverage !== afterCoverage;
    const endChanged = (before?.hasReachedEnd || false) !== (after?.hasReachedEnd || false);

    const beforeReprocessKey = parseTimestampKey(before?.reprocessRequestedAt);
    const afterReprocessKey = parseTimestampKey(after?.reprocessRequestedAt);
    const isNewReprocessRequest = afterReprocessKey !== null && beforeReprocessKey !== afterReprocessKey;

    if (after?.reprocessRequestedAt !== undefined && after?.reprocessRequestedAt !== null && afterReprocessKey === null) {
      logger.warn(`[UNLOCK] Invalid reprocessRequestedAt signal | UserID=${context.params.uid} | ArtID=${context.params.artifactId}`);
    }

    if (!coverageChanged && !endChanged && !isNewReprocessRequest) {
      return null;
    }

    const uid = context.params.uid;
    const artifactId = context.params.artifactId;
    const db = admin.firestore();

    const now = Date.now();
    const createTime = change.after.createTime ? change.after.createTime.toMillis() : Date.now();
    const elapsedSinceCreation = now - createTime;

    try {
      // 2. Load Authoritative Artifact Metadata
      const artifactDoc = await db.collection("artifacts").doc(artifactId).get();
      if (!artifactDoc.exists) {
        logger.warn(`[UNLOCK] Artifact missing | ArtifactID=${artifactId} | UserID=${uid}`);
        if (isNewReprocessRequest) {
          await change.after.ref.update({ reprocessRequestedAt: FieldValue.delete() });
        }
        return null;
      }

      const artifactData = artifactDoc.data()!;
      const durationMs = artifactData.durationMs;

      if (!durationMs || durationMs <= 0) {
        logger.error(`[UNLOCK] Invalid duration | ArtifactID=${artifactId} | Duration=${durationMs}`);
        if (isNewReprocessRequest) {
          await change.after.ref.update({ reprocessRequestedAt: FieldValue.delete() });
        }
        return null;
      }

      // 3. Extract Evidence
      const coverageBuffer = after.coverage;
      const hasReachedEnd = after.hasReachedEnd === true;
      const reviewTrackingVersion = after.reviewTrackingVersion;

      if (!coverageBuffer) {
        logger.warn(`[UNLOCK] Missing coverage | ArtifactID=${artifactId} | UserID=${uid}`);
        if (isNewReprocessRequest) {
          await change.after.ref.update({ reprocessRequestedAt: FieldValue.delete() });
        }
        return null;
      }

      // 4. Validate Coverage (Policy-Aware)
      const result = validateCoverage(
        durationMs,
        coverageBuffer as Buffer,
        hasReachedEnd,
        reviewTrackingVersion
      );

      // R069: Temporal Progression Barrier (Anti-Forgery)
      // We calculate how much listening time is being claimed.
      const claimedListeningMs = result.coveragePercent * durationMs;

      // Invariant: Claimed listening cannot advance faster than 2.0x real-time (allowing 2x speed)
      // plus a modest initial offline buffer (5 minutes) per artifact.
      const MAX_SPEED = 2.1; // 2x + jitter
      const OFFLINE_BUFFER_MS = 5 * 60 * 1000; // 5 minute "free" budget

      const maxAllowedListeningMs = (elapsedSinceCreation * MAX_SPEED) + OFFLINE_BUFFER_MS;

      if (claimedListeningMs > maxAllowedListeningMs) {
        logger.warn(`[UNLOCK] REJECTED (Forgery) | UID=${uid} | ArtID=${artifactId} | Claimed=${claimedListeningMs.toFixed(0)}ms | Allowed=${maxAllowedListeningMs.toFixed(0)}ms`);

        // Anti-Forgery Action: Revert the document to the previous valid state
        // to prevent the forged coverage from being used in HIF or UI.
        if (before) {
          await change.after.ref.set(before);
        } else {
          // If it was the first write, purge it.
          await change.after.ref.delete();
        }
        return null;
      }

      // Sanity Check: Malformed bitset
      if (result.cardinality > result.totalSegments + 8) { // Small buffer for byte alignment
        logger.error(`[UNLOCK] Malformed BitSet | Cardinality=${result.cardinality} | Max=${result.totalSegments}`);
        if (isNewReprocessRequest) {
          await change.after.ref.update({ reprocessRequestedAt: FieldValue.delete() });
        }
        return null;
      }

      logger.info(`[UNLOCK] Validation | UserID=${uid} | ArtID=${artifactId} | Coverage=${(result.coveragePercent * 100).toFixed(2)}% | Valid=${result.isValid}`);

      // 4.5 Milestone Processing (Phase 7.4)
      // We use integer milestones [25, 50, 75, 100] for precision safety in Firestore.
      const milestones = [25, 50, 75, 100];
      const reachedBefore: number[] = after.milestonesReached || [];
      const currentPercent = Math.floor(result.coveragePercent * 100);
      const newlyReached = milestones.filter((m) => currentPercent >= m && !reachedBefore.includes(m));

      const shouldUnlock = !after.isCommentUnlocked && result.isValid;

      if (newlyReached.length > 0 || shouldUnlock || isNewReprocessRequest) {
        const batch = db.batch();
        const engagementRef = change.after.ref;

        const engagementUpdates: any = {
          updatedAt: FieldValue.serverTimestamp()
        };

        if (isNewReprocessRequest || after.reprocessRequestedAt !== undefined) {
          engagementUpdates.reprocessRequestedAt = FieldValue.delete();
        }

        if (newlyReached.length > 0) {
          engagementUpdates.milestonesReached = FieldValue.arrayUnion(...newlyReached);

          // Phase 7.10: Direct Summary Aggregation
          // We write directly to the root document to reduce read amplification in Discovery.
          // Contention is low as milestones are reached at most 4 times per unique listener.
          const statsRef = db.collection("artifact_stats").doc(artifactId);

          const statsUpdate: any = {
            lastUpdated: FieldValue.serverTimestamp()
          };
          newlyReached.forEach((m) => {
            statsUpdate[`milestones.${m}`] = FieldValue.increment(1);
          });

          if (reachedBefore.length === 0) {
            statsUpdate.uniqueListeners = FieldValue.increment(1);

            // Phase 8.3: Human Integrity Signal (HIS) Attributes
            try {
              const creatorId = artifactData.userId;
              const listenerRef = db.collection("users").doc(uid);
              const listenerDoc = await listenerRef.get();

              if (listenerDoc.exists) {
                const listenerData = listenerDoc.data()!;
                const accountAgeDays = (Date.now() - (listenerData.createdAt?.toDate().getTime() || 0)) / (1000 * 60 * 60 * 24);

                if (accountAgeDays > 30) {
                  statsUpdate.matureListeners = FieldValue.increment(1);
                }

                // Independence: No existing relationship AND not self-listening
                if (creatorId && uid !== creatorId) {
                  const relationshipDoc = await listenerRef.collection("resonance_out").doc(creatorId).get();
                  if (!relationshipDoc.exists) {
                    statsUpdate.independentListeners = FieldValue.increment(1);
                  }
                }
              }
            } catch (e) {
              logger.error(`[HIS] Failed to calculate trust signals for ArtID=${artifactId}:`, e);
              // We proceed with uniqueListeners increment anyway to avoid data loss
            }
          }

          batch.set(statsRef, statsUpdate, {merge: true});
        }

        if (shouldUnlock) {
          const policy = getPolicy(reviewTrackingVersion);
          Object.assign(engagementUpdates, {
            "isCommentUnlocked": true,
            "engagementState.unlocked": true,
            "unlockReason": UnlockReason.LISTENING_THRESHOLD,
            "unlockTimestamp": FieldValue.serverTimestamp(),
            "validationVersion": VALIDATION_VERSION,
            "policyVersion": policy.version,
          });
          logger.info(`[UNLOCK] SUCCESS | UserID=${uid} | ArtifactID=${artifactId}`);
        }

        batch.update(engagementRef, engagementUpdates);
        await batch.commit();

        if (newlyReached.length > 0) {
          logger.info(`[STATS] Milestones updated | ArtifactID=${artifactId} | New=${newlyReached}`);
        }
        if (isNewReprocessRequest) {
          logger.info(`[REPROCESS] Signal acknowledged and removed | UserID=${uid} | ArtifactID=${artifactId}`);
        }
      }

      return null;
    } catch (error) {
      logger.error(`[UNLOCK] FATAL ERROR | ArtifactID=${artifactId} | UserID=${uid}:`, error);
      throw error; // Retry
    }
  });

/**
 * Aggregates unique reports for an artifact to ensure reportCount is derived from truth.
 */
async function aggregateReports(db: admin.firestore.Firestore, artifactId: string) {
  const reportsSnapshot = await db.collection("reports")
    .where("artifactId", "==", artifactId)
    .get();

  const uniqueReporters = new Set<string>();
  let lastReportedAt: admin.firestore.Timestamp | null = null;

  reportsSnapshot.docs.forEach((doc) => {
    const data = doc.data();
    uniqueReporters.add(data.reporterId);
    const createdAt = data.createdAt as admin.firestore.Timestamp;
    if (!lastReportedAt || (createdAt && createdAt.toMillis() > lastReportedAt.toMillis())) {
      lastReportedAt = createdAt;
    }
  });

  return {
    reportCount: uniqueReporters.size,
    lastReportedAt: lastReportedAt || FieldValue.serverTimestamp(),
  };
}

/**
 * Aggregates safety concerns for an artifact.
 */
async function aggregateSafetyConcerns(db: admin.firestore.Firestore, artifactId: string) {
  const feedbackSnapshot = await db.collection("feedback_private")
    .where("artifactId", "==", artifactId)
    .where("type", "==", "SAFETY_CONCERN")
    .get();

  return feedbackSnapshot.size;
}

/**
 * Shared transaction-based report creation handler.
 * Enforces the logical creation guard `report_op_${reportId}_CREATE` atomically across
 * legacy onReportCreated, replacement onReportWrite, and retries.
 */
async function processReportCreation(
  db: admin.firestore.Firestore,
  reportId: string,
  data: any,
  eventId?: string
): Promise<null> {
  const artifactId = data.artifactId;
  const reporterId = data.reporterId;

  if (!artifactId || !reporterId) {
    logger.error("[MODERATION] Report missing required fields", { reportId });
    return null;
  }

  const creationKey = `report_op_${reportId}_CREATE`;
  const creationRef = db.collection("idempotency_keys").doc(creationKey);
  const eventRef = eventId
    ? db.collection("idempotency_keys").doc(`report_v2_${eventId}`)
    : null;

  const artifactRef = db.collection("artifacts").doc(artifactId);
  const markerRef = db
    .collection("users")
    .doc(reporterId)
    .collection("private")
    .doc("reports")
    .collection("artifacts")
    .doc(artifactId);
  const alertRef = data.reason === "CHILD_SAFETY"
    ? db.collection("admin_alerts").doc(`report_${reportId}`)
    : null;

  return await db.runTransaction(async (transaction) => {
    // 1. Transactional Idempotency Check (Logical creation guard & event key)
    const creationDoc = await transaction.get(creationRef);
    if (creationDoc.exists && creationDoc.data()?.status === "SUCCESS") {
      logger.info(
        `[MODERATION] Creation already processed for report | ReportID=${reportId}`
      );
      return null;
    }

    if (eventRef) {
      const eventDoc = await transaction.get(eventRef);
      if (eventDoc.exists && eventDoc.data()?.status === "SUCCESS") {
        logger.info(
          `[MODERATION] Event ${eventId} already processed | ReportID=${reportId}`
        );
        return null;
      }
    }

    // 2. Read Current Artifact State
    const artifactDoc = await transaction.get(artifactRef);
    if (!artifactDoc.exists) {
      logger.warn(`[MODERATION] Artifact missing | ArtifactID=${artifactId}`);
      const timestamp = FieldValue.serverTimestamp();
      transaction.set(creationRef, {
        status: "SUCCESS",
        reason: "ARTIFACT_NOT_FOUND",
        createdAt: timestamp,
      });
      if (eventRef) {
        transaction.set(eventRef, {
          status: "SUCCESS",
          reason: "ARTIFACT_NOT_FOUND",
          createdAt: timestamp,
        });
      }
      return null;
    }

    // 2.5 Read Admin Alert Doc upfront (MUST occur before any transaction writes)
    const alertDoc = alertRef ? await transaction.get(alertRef) : null;

    const artifactData = artifactDoc.data()!;
    const currentReportCount = artifactData.reportCount || 0;
    const newReportCount = currentReportCount + 1;

    // 3. Prepare Metadata Updates
    const updates: any = {
      reportCount: newReportCount,
      lastUpdated: FieldValue.serverTimestamp(),
    };

    const newReportedAt = data.createdAt || FieldValue.serverTimestamp();
    const currentLastReportedAt = artifactData.lastReportedAt;

    const isNewer =
      !currentLastReportedAt ||
      (newReportedAt instanceof admin.firestore.Timestamp &&
        currentLastReportedAt instanceof admin.firestore.Timestamp &&
        newReportedAt.toMillis() > currentLastReportedAt.toMillis());

    if (isNewer) {
      updates.lastReportedAt = newReportedAt;
    }

    if (data.reason === "CHILD_SAFETY") {
      updates.recommendationState =
        ModerationConfig.RecommendationState.SUPPRESSED;
      logger.info(
        `[MODERATION] CHILD_SAFETY priority suppression | ArtifactID=${artifactId}`
      );
    } else if (
      newReportCount >= ModerationConfig.REPORT_SUPPRESSION_THRESHOLD
    ) {
      if (
        artifactData.recommendationState !==
        ModerationConfig.RecommendationState.SUPPRESSED
      ) {
        updates.recommendationState =
          ModerationConfig.RecommendationState.SUPPRESSED;
        logger.info(
          `[MODERATION] Threshold suppression | ArtifactID=${artifactId} | Count=${newReportCount}`
        );
      }
    }

    // Commit Artifact Update
    transaction.update(artifactRef, updates);

    // 4. Marker Lifecycle Management
    transaction.set(markerRef, {
      artifactId: artifactId,
      reportedAt: data.createdAt || FieldValue.serverTimestamp(),
      reason: data.reason,
    });

    // 5. Moderation Queue Synchronization (Atomic)
    const queueRef = db.collection("moderation_queue").doc(artifactId);
    transaction.set(
      queueRef,
      {
        artifactId: artifactId,
        reportCount: newReportCount,
        status: ModerationConfig.ModerationStatus.PENDING_REVIEW,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    // 6. Atomic Critical Admin Alert Creation (CHILD_SAFETY)
    if (alertRef && (!alertDoc || !alertDoc.exists)) {
      transaction.set(alertRef, {
        alertId: `report_${reportId}`,
        reportId: reportId,
        artifactId: artifactId,
        reason: "CHILD_SAFETY",
        severity: "CRITICAL",
        createdAt: FieldValue.serverTimestamp(),
        dispatchState: "PENDING",
        dispatchAttempts: 0,
        lastAttemptAt: null,
        acknowledged: false,
        acknowledgedBy: null,
        acknowledgedAt: null,
      });
      logger.info(
        `[MODERATION] Atomic admin alert created | ReportID=${reportId}`
      );
    }

    // 7. Finalize Idempotency Keys (both logical creation guard & event key)
    const timestamp = FieldValue.serverTimestamp();
    transaction.set(creationRef, {
      status: "SUCCESS",
      reportId: reportId,
      artifactId: artifactId,
      delta: 1,
      createdAt: timestamp,
    });

    if (eventRef) {
      transaction.set(eventRef, {
        status: "SUCCESS",
        reportId: reportId,
        artifactId: artifactId,
        delta: 1,
        createdAt: timestamp,
      });
    }

    logger.info(
      `[MODERATION] Creation Aggregation Success | ArtifactID=${artifactId} | NewCount=${newReportCount}`
    );
    return null;
  });
}

/**
 * Legacy creation trigger for reports/{reportId}.
 * Participates in the shared logical creation guard report_op_${reportId}_CREATE.
 */
export const onReportCreated = functions.firestore
  .document("reports/{reportId}")
  .onCreate(async (snapshot, context) => {
    const reportId = context.params.reportId;
    const eventId = context.eventId;
    const db = admin.firestore();
    const data = snapshot.data();

    if (!data) return null;
    return await processReportCreation(db, reportId, data, eventId);
  });

/**
 * Triggered on any write to a report.
 * Uses processReportCreation for creation events, and handles update/delete events atomically.
 */
export const onReportWrite = functions.firestore
  .document("reports/{reportId}")
  .onWrite(async (change, context) => {
    const reportId = context.params.reportId;
    const eventId = context.eventId;
    const db = admin.firestore();

    const beforeData = change.before && change.before.exists ? change.before.data() : null;
    const afterData = change.after && change.after.exists ? change.after.data() : null;

    if (!beforeData && afterData) {
      // Creation Event: Handled via shared processReportCreation
      return await processReportCreation(db, reportId, afterData, eventId);
    }

    const data = afterData || beforeData;
    if (!data) return null;

    const artifactId = data.artifactId;
    const reporterId = data.reporterId;

    if (!artifactId || !reporterId) {
      logger.error("[MODERATION] Report missing required fields", { reportId });
      return null;
    }

    const idempotencyKey = `report_v2_${eventId}`;
    const idempotencyRef = db.collection("idempotency_keys").doc(idempotencyKey);

    const artifactRef = db.collection("artifacts").doc(artifactId);
    const markerRef = db
      .collection("users")
      .doc(reporterId)
      .collection("private")
      .doc("reports")
      .collection("artifacts")
      .doc(artifactId);
    const alertRef = (afterData && afterData.reason === "CHILD_SAFETY")
      ? db.collection("admin_alerts").doc(`report_${reportId}`)
      : null;

    return await db.runTransaction(async (transaction) => {
      // 1. Transactional Idempotency Check for UPDATE / DELETE
      const idempotencyDoc = await transaction.get(idempotencyRef);
      if (idempotencyDoc.exists && idempotencyDoc.data()?.status === "SUCCESS") {
        logger.info(`[MODERATION] Already processed event ${eventId} | ReportId=${reportId}`);
        return null;
      }

      // 2. State Determination (UPDATE: 0, DELETE: -1)
      const delta = (beforeData && !afterData) ? -1 : 0;

      // 3. Read Current Artifact State
      const artifactDoc = await transaction.get(artifactRef);
      if (!artifactDoc.exists) {
        logger.warn(`[MODERATION] Artifact missing | ArtifactID=${artifactId}`);
        transaction.set(idempotencyRef, {
          status: "SUCCESS",
          reason: "ARTIFACT_NOT_FOUND",
          createdAt: FieldValue.serverTimestamp(),
        });
        return null;
      }

      // 3.5 Read Admin Alert Doc upfront (MUST occur before any transaction writes)
      const alertDoc = alertRef ? await transaction.get(alertRef) : null;

      const artifactData = artifactDoc.data()!;
      const currentReportCount = artifactData.reportCount || 0;
      const newReportCount = Math.max(0, currentReportCount + delta);

      // 4. Prepare Metadata Updates
      const updates: any = {
        reportCount: newReportCount,
        lastUpdated: FieldValue.serverTimestamp(),
      };

      if (afterData) {
        // Monotonic Update for lastReportedAt
        const newReportedAt = afterData.createdAt || FieldValue.serverTimestamp();
        const currentLastReportedAt = artifactData.lastReportedAt;

        const isNewer = !currentLastReportedAt || (
          newReportedAt instanceof admin.firestore.Timestamp &&
          currentLastReportedAt instanceof admin.firestore.Timestamp &&
          newReportedAt.toMillis() > currentLastReportedAt.toMillis()
        );

        if (isNewer) {
          updates.lastReportedAt = newReportedAt;
        }

        // 5. Authoritative Safety Logic (Suppression)
        if (afterData.reason === "CHILD_SAFETY") {
          updates.recommendationState = ModerationConfig.RecommendationState.SUPPRESSED;
          logger.info(`[MODERATION] CHILD_SAFETY priority suppression | ArtifactID=${artifactId}`);
        } else if (newReportCount >= ModerationConfig.REPORT_SUPPRESSION_THRESHOLD) {
          if (artifactData.recommendationState !== ModerationConfig.RecommendationState.SUPPRESSED) {
            updates.recommendationState = ModerationConfig.RecommendationState.SUPPRESSED;
            logger.info(`[MODERATION] Threshold suppression | ArtifactID=${artifactId} | Count=${newReportCount}`);
          }
        }
      }

      // Commit Artifact Update
      transaction.update(artifactRef, updates);

      // 6. Marker Lifecycle Management
      if (!afterData) {
        transaction.delete(markerRef);
      } else {
        transaction.set(markerRef, {
          artifactId: artifactId,
          reportedAt: afterData.createdAt || FieldValue.serverTimestamp(),
          reason: afterData.reason,
        });
      }

      // 7. Moderation Queue Synchronization (Atomic)
      if (afterData) {
        const queueRef = db.collection("moderation_queue").doc(artifactId);
        transaction.set(queueRef, {
          artifactId: artifactId,
          reportCount: newReportCount,
          status: ModerationConfig.ModerationStatus.PENDING_REVIEW,
          updatedAt: FieldValue.serverTimestamp(),
        }, {merge: true});
      }

      // 7.5. Atomic Critical Admin Alert Creation (CHILD_SAFETY)
      if (alertRef && (!alertDoc || !alertDoc.exists)) {
        transaction.set(alertRef, {
          alertId: `report_${reportId}`,
          reportId: reportId,
          artifactId: artifactId,
          reason: "CHILD_SAFETY",
          severity: "CRITICAL",
          createdAt: FieldValue.serverTimestamp(),
          dispatchState: "PENDING",
          dispatchAttempts: 0,
          lastAttemptAt: null,
          acknowledged: false,
          acknowledgedBy: null,
          acknowledgedAt: null,
        });
        logger.info(`[MODERATION] Atomic admin alert created | ReportID=${reportId}`);
      }

      // 8. Finalize Idempotency
      transaction.set(idempotencyRef, {
        status: "SUCCESS",
        artifactId: artifactId,
        delta: delta,
        createdAt: FieldValue.serverTimestamp(),
      });

      logger.info(`[MODERATION] Aggregation Success | ArtifactID=${artifactId} | NewCount=${newReportCount}`);
      return null;
    });
  });

/**
 * Authoritatively handles private feedback aggregation.
 * Triggered on any write to private feedback to handle updates and deletion.
 * Optimized with incremental counters and transactional idempotency.
 */
export const onPrivateFeedbackWrite = functions.firestore
  .document("feedback_private/{feedbackId}")
  .onWrite(async (change, context) => {
    const eventId = context.eventId;
    const db = admin.firestore();

    const beforeData = change.before.data();
    const afterData = change.after.data();
    const data = afterData || beforeData;

    if (!data || data.type !== "SAFETY_CONCERN") {
      return null;
    }

    const artifactId = data.artifactId;
    const artifactRef = db.collection("artifacts").doc(artifactId);

    // Incremental Idempotency Key
    const idempotencyKey = `sf_agg_v3_${eventId}`;
    const idempotencyRef = db.collection("idempotency_keys").doc(idempotencyKey);

    return await db.runTransaction(async (transaction) => {
      // 1. Transactional Idempotency Check
      const idempotencyDoc = await transaction.get(idempotencyRef);
      if (idempotencyDoc.exists && idempotencyDoc.data()?.status === "SUCCESS") {
        return null;
      }

      // 2. State Determination
      const delta = (!beforeData && afterData) ? 1 : (beforeData && !afterData) ? -1 : 0;

      // 3. Read Current Artifact State
      const artifactDoc = await transaction.get(artifactRef);
      if (!artifactDoc.exists) {
        transaction.set(idempotencyRef, {
          status: "SUCCESS",
          reason: "ARTIFACT_NOT_FOUND",
          createdAt: FieldValue.serverTimestamp(),
        });
        return null;
      }

      const artifactData = artifactDoc.data()!;
      const currentCount = artifactData.safetyConcernCount || 0;
      const newCount = Math.max(0, currentCount + delta);

      const updates: any = {
        safetyConcernCount: newCount,
        lastUpdated: FieldValue.serverTimestamp(),
      };

      // 4. Safety Logic (Threshold Suppression)
      if (newCount >= ModerationConfig.SAFETY_CONCERN_SUPPRESSION_THRESHOLD) {
        if (artifactData.recommendationState !== ModerationConfig.RecommendationState.SUPPRESSED) {
          updates.recommendationState = ModerationConfig.RecommendationState.SUPPRESSED;
          logger.info(`[SAFETY] Suppression triggered | ArtifactID=${artifactId} | Count=${newCount}`);
        }
      }

      transaction.update(artifactRef, updates);

      // 5. Finalize Idempotency
      transaction.set(idempotencyRef, {
        status: "SUCCESS",
        artifactId: artifactId,
        delta: delta,
        createdAt: FieldValue.serverTimestamp(),
      });

      logger.info(`[SAFETY] Aggregate success | ArtifactID=${artifactId} | NewCount=${newCount}`);
      return null;
    });
  });

/**
 * Unified single-transaction processor for comment intents.
 * Authoritatively handles authorization, rate-limiting, public comment creation,
 * atomic commentCount aggregation, deterministic notification staging, and intent status transitions.
 */
export async function processCommentIntentTx(
  uid: string,
  commentId: string,
  nowMs: number = Date.now()
): Promise<void> {
  const db = admin.firestore();
  const intentRef = db.collection("users").doc(uid)
    .collection("private").doc("intents")
    .collection("comments").doc(commentId);

  await db.runTransaction(async (transaction) => {
    // -----------------------------------------------------------------
    // 1. TRANSACTION READS (MUST ALL BE COMPLETED BEFORE ANY WRITE!)
    // -----------------------------------------------------------------

    // Read 0: Commenter Tombstone Document
    const commenterTombstoneRef = db.collection("deleted_users").doc(uid);
    const commenterTombstoneSnap = await transaction.get(commenterTombstoneRef);

    // Read 1: Intent Document
    const intentSnap = await transaction.get(intentRef);
    if (!intentSnap.exists) {
      logger.warn(`[COMMENT_INTENT] Intent document missing | UID=${uid} | CommentID=${commentId}`);
      return;
    }
    const intentData = intentSnap.data() || {};
    const currentStatus = intentData.status;

    // Terminal states check
    if (
      currentStatus === "PROCESSED" ||
      currentStatus === "REJECTED_NOT_FOUND" ||
      currentStatus === "REJECTED_UNAUTHORIZED" ||
      currentStatus === "REJECTED_INVALID"
    ) {
      logger.info(`[COMMENT_INTENT] Terminal state (${currentStatus}) - no-op | UID=${uid} | CommentID=${commentId}`);
      return;
    }

    const artifactId = intentData.artifactId;
    if (!artifactId) {
      logger.error(`[COMMENT_INTENT] Missing artifactId | UID=${uid} | CommentID=${commentId}`);
      transaction.update(intentRef, {
        status: "REJECTED_INVALID",
        rejectionReason: "Missing artifactId",
        updatedAt: FieldValue.serverTimestamp(),
      });
      return;
    }

    // Read 2: Artifact Document
    const artifactRef = db.collection("artifacts").doc(artifactId);
    const artifactSnap = await transaction.get(artifactRef);
    const artifactData = artifactSnap.exists ? artifactSnap.data()! : null;

    // Read 3: Engagement Document (if non-owner)
    let isOwner = false;
    let engagementSnap: admin.firestore.DocumentSnapshot | null = null;
    if (artifactData) {
      isOwner = artifactData.userId === uid;
      if (!isOwner) {
        const engagementRef = db.collection("users").doc(uid)
          .collection("engagement").doc(artifactId);
        engagementSnap = await transaction.get(engagementRef);
      }
    }

    // Read 4: Public Comment Document
    const commentRef = artifactRef.collection("comments").doc(commentId);
    const commentSnap = await transaction.get(commentRef);

    // Read 5: Notification Document (Deterministic path: notifications/comment_notif_${commentId})
    const notificationRef = db.collection("notifications").doc(`comment_notif_${commentId}`);
    const notificationSnap = await transaction.get(notificationRef);

    // Read 6: Owner Identity Mapping, Owner Ignore List, Owner Settings
    let ownerId: string | null = null;
    let ownerMappingSnap: admin.firestore.DocumentSnapshot | null = null;
    let ignoreSnap: admin.firestore.DocumentSnapshot | null = null;
    let settingsSnap: admin.firestore.DocumentSnapshot | null = null;

    if (artifactData) {
      if (artifactData.userId) {
        ownerId = artifactData.userId;
      } else if (artifactData.author?.anonymousId) {
        const ownerMappingRef = db.collection("persona_mapping").doc(artifactData.author.anonymousId);
        ownerMappingSnap = await transaction.get(ownerMappingRef);
        ownerId = ownerMappingSnap.exists ? (ownerMappingSnap.data()?.userId || null) : null;
      }

      if (ownerId && ownerId !== uid) {
        const ignoreRef = db.collection("users").doc(ownerId)
          .collection("private").doc("ignored_users")
          .collection("users").doc(uid);
        ignoreSnap = await transaction.get(ignoreRef);

        const settingsRef = db.collection("users").doc(ownerId)
          .collection("private").doc("settings");
        settingsSnap = await transaction.get(settingsRef);
      }
    }

    // -----------------------------------------------------------------
    // 2. AUTHORIZATION & ARTIFACT VALIDATION (Before Rate Limiter)
    // -----------------------------------------------------------------

    // Check 0: Account Status (Tombstone check)
    if (commenterTombstoneSnap.exists) {
      logger.warn(`[COMMENT_INTENT] Commenter account deleted or pending deletion (${uid}) -> REJECTED_UNAUTHORIZED`);
      transaction.update(intentRef, {
        status: "REJECTED_UNAUTHORIZED",
        rejectionReason: "User account deleted or deletion in progress",
        updatedAt: FieldValue.serverTimestamp(),
      });
      return;
    }

    // Check A: Artifact Existence and Active Status
    if (!artifactSnap.exists || !artifactData || artifactData.status === "DELETED") {
      logger.warn(`[COMMENT_INTENT] Artifact missing or deleted (${artifactId}) -> REJECTED_NOT_FOUND | UID=${uid}`);
      transaction.update(intentRef, {
        status: "REJECTED_NOT_FOUND",
        rejectionReason: artifactData?.status === "DELETED" ? "Artifact has been deleted" : "Artifact does not exist",
        updatedAt: FieldValue.serverTimestamp(),
      });
      return;
    }

    // Check B: Ownership / Engagement Unlock
    if (!isOwner) {
      const isUnlocked = engagementSnap?.exists && engagementSnap.data()?.isCommentUnlocked === true;
      if (!isUnlocked) {
        logger.error(`[COMMENT_INTENT] Unauthorized (LOCKED) | UID=${uid} | ArtID=${artifactId}`);
        transaction.update(intentRef, {
          status: "REJECTED_UNAUTHORIZED",
          rejectionReason: "Comment not unlocked for listener",
          updatedAt: FieldValue.serverTimestamp(),
        });
        return;
      }
    }

    // Check C: Existing Public Comment Identity Reconciliation (Idempotency & Conflict Check)
    if (commentSnap.exists) {
      const commentData = commentSnap.data() || {};
      const intentAnonId = intentData.authorAnonymousId || intentData.author?.anonymousId;
      const commentAnonId = commentData.authorAnonymousId || commentData.author?.anonymousId;

      let hasConflict = false;
      let conflictReason = "";

      // 1. Artifact identity check
      if (commentData.artifactId && commentData.artifactId !== artifactId) {
        hasConflict = true;
        conflictReason = `Artifact ID mismatch: expected ${artifactId}, got ${commentData.artifactId}`;
      }

      // 2. Authenticated commenter identity check
      if (!hasConflict && commentData.creatorId && commentData.creatorId !== uid) {
        hasConflict = true;
        conflictReason = `Creator ID mismatch: expected ${uid}, got ${commentData.creatorId}`;
      }
      if (!hasConflict && commentData.userId && commentData.userId !== uid && intentData.userId && commentData.userId !== intentData.userId) {
        hasConflict = true;
        conflictReason = `User ID mismatch: expected ${uid}, got ${commentData.userId}`;
      }

      // 3. Anonymous author identity check
      if (!hasConflict && intentAnonId && commentAnonId && intentAnonId !== commentAnonId) {
        hasConflict = true;
        conflictReason = `Anonymous author ID mismatch: expected ${intentAnonId}, got ${commentAnonId}`;
      }

      if (hasConflict) {
        logger.error(`[COMMENT_IDENTITY_CONFLICT] Existing comment ${commentId} conflicts with intent | UID=${uid} | Reason=${conflictReason}`);
        transaction.update(intentRef, {
          status: "REJECTED_INVALID",
          rejectionReason: conflictReason,
          updatedAt: FieldValue.serverTimestamp(),
        });
        return;
      }

      // Check for positive commenter identity evidence (creatorId, userId, or matching authorAnonymousId).
      // Content fields (text) or container fields (artifactId) do not establish commenter identity.
      const hasIdentityMatch = !!(
        (commentData.creatorId && commentData.creatorId === uid) ||
        (commentData.userId && (commentData.userId === uid || (intentData.userId && commentData.userId === intentData.userId))) ||
        (intentAnonId && commentAnonId && intentAnonId === commentAnonId)
      );

      if (!hasIdentityMatch) {
        logger.error(`[COMMENT_IDENTITY_AMBIGUOUS] Existing comment ${commentId} lacks sufficient identity evidence | UID=${uid}`);
        transaction.update(intentRef, {
          status: "REJECTED_INVALID",
          rejectionReason: "Insufficient identity evidence on existing comment",
          updatedAt: FieldValue.serverTimestamp(),
        });
        return;
      }

      // Matching comment -> Idempotent success
      logger.info(`[COMMENT_INTENT] Existing comment ${commentId} matches intent identity | UID=${uid}`);
      if (currentStatus !== "PROCESSED") {
        transaction.update(intentRef, {
          status: "PROCESSED",
          tokenConsumed: intentData.tokenConsumed ?? false,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      return;
    }

    // Historical Anomaly Check: If intent is marked PROCESSED but public comment is missing
    if (currentStatus === "PROCESSED" && !commentSnap.exists) {
      logger.error(`[COMMENT_ANOMALY] Intent PROCESSED but public comment missing | UID=${uid} | CommentID=${commentId} | ArtID=${artifactId}`);
      return;
    }

    // -----------------------------------------------------------------
    // 3. TRANSACTIONAL RATE LIMITER (Reads moderation_stats & stages write)
    // -----------------------------------------------------------------
    const rateLimit = await checkRateLimitTx(
      transaction,
      uid,
      { maxCapacity: 10, refillRatePerMinute: 5, windowName: "comment" },
      nowMs
    );

    if (!rateLimit.allowed) {
      logger.warn(`[COMMENT_INTENT] Rate limit exceeded for UID=${uid} | Wait=${rateLimit.waitTimeMs}ms`);
      const updateData: any = {
        status: "RATE_LIMITED",
        rateLimitResetAt: rateLimit.rateLimitResetAt,
        waitTimeMs: rateLimit.waitTimeMs,
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (intentData.clientRetryRequestedAt !== undefined) {
        updateData.lastConsumedRetryAt = intentData.clientRetryRequestedAt;
      }
      transaction.update(intentRef, updateData);
      return;
    }

    // -----------------------------------------------------------------
    // 4. ATOMIC STAGED WRITES (Committed together with rate token write)
    // -----------------------------------------------------------------

    // A. Build Public Comment Payload
    const commentPayload: any = {
      ...intentData,
      identityVersion: intentData.identityVersion !== undefined ? intentData.identityVersion : 0,
      identityPropagationVersion: intentData.identityPropagationVersion !== undefined ? intentData.identityPropagationVersion : (intentData.identityVersion || 0),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      status: "ACTIVE",
    };
    // Strip intent control fields from public comment schema
    delete commentPayload.clientRetryRequestedAt;
    delete commentPayload.lastConsumedRetryAt;
    delete commentPayload.rejectionReason;
    delete commentPayload.rateLimitResetAt;
    delete commentPayload.waitTimeMs;

    transaction.set(commentRef, commentPayload);
    logger.info(`[COMMENT_INTENT] Created public comment ${commentId} for ArtID=${artifactId}`);

    // B. Increment commentCount on Artifact
    transaction.update(artifactRef, {
      commentCount: FieldValue.increment(1),
    });
    logger.info(`[AGGREGATE] commentCount incremented | ArtifactID=${artifactId} | CommentID=${commentId}`);

    // C. Mark Idempotency key for onCommentCreated fallback
    const idempotencyKeyRef = db.collection("idempotency_keys").doc(`comment_inc_${commentId}`);
    transaction.set(idempotencyKeyRef, {
      status: "SUCCESS",
      result: null,
      completedAt: FieldValue.serverTimestamp(),
    });

    // D. Update Intent Document to PROCESSED
    const intentUpdate: any = {
      status: "PROCESSED",
      tokenConsumed: true,
      processedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (intentData.clientRetryRequestedAt !== undefined) {
      intentUpdate.lastConsumedRetryAt = intentData.clientRetryRequestedAt;
    }
    transaction.update(intentRef, intentUpdate);

    // E. Create Notification (Deterministic ID: notifications/comment_notif_${commentId})
    if (ownerId && ownerId !== uid) {
      const isPrivate = artifactData.isPublic === false;
      const isIgnored = ignoreSnap?.exists === true;
      const notificationsDisabled = settingsSnap?.data()?.notificationsEnabled === false;
      const notificationAlreadyExists = notificationSnap.exists;

      if (isPrivate) {
        logger.info(`[NOTIFICATION] Suppressed for private artifact | ArtifactID=${artifactId}`);
      } else if (isIgnored) {
        logger.info(`[COMMENT_NOTIF] Suppressed due to ignore | Recipient=${ownerId} | Sender=${uid}`);
      } else if (notificationsDisabled) {
        logger.info(`[NOTIFICATION] Suppressed by user preference | UserID=${ownerId}`);
      } else if (notificationAlreadyExists) {
        logger.info(`[NOTIFICATION] Notification already exists | CommentID=${commentId}`);
      } else {
        const actorAnonId = intentData.authorAnonymousId || intentData.author?.anonymousId || "";
        transaction.set(notificationRef, {
          userId: ownerId,
          actorId: actorAnonId,
          followerId: actorAnonId,
          message: `COMMENT|${artifactData.title || "Unknown Artifact"}`,
          artifactId: artifactId,
          type: "COMMENT",
          createdAt: FieldValue.serverTimestamp(),
          isRead: false,
          deliveryStatus: "PENDING",
        });
        logger.info(`[NOTIFICATION] Created deterministically for owner ${ownerId} | ArtifactID=${artifactId}`);
      }
    }
  });
}

/**
 * Core handler logic for comment intent onWrite trigger.
 */
export async function handleCommentIntentWrite(change: any, context: any) {
  const uid = context.params.uid;
  const commentId = context.params.commentId;

  const beforeData = change.before.exists ? change.before.data() : null;
  const afterData = change.after.exists ? change.after.data() : null;

  // 1. Ignore document deletions
  if (!afterData) return null;

  // 2. Initial Submission
  if (!change.before.exists) {
    const status = afterData.status || "PENDING";
    if (
      status === "PROCESSED" ||
      status === "REJECTED_NOT_FOUND" ||
      status === "REJECTED_UNAUTHORIZED" ||
      status === "REJECTED_INVALID"
    ) {
      logger.info(`[COMMENT_TRIGGER] Initial document in terminal state (${status}) - skipping`);
      return null;
    }
    return processCommentIntentTx(uid, commentId);
  }

  // 3. Authorized Retry Check
  const prevStatus = beforeData?.status;
  const isRateLimited = prevStatus === "RATE_LIMITED";
  const newRetryReq = afterData.clientRetryRequestedAt;
  const oldRetryReq = beforeData?.clientRetryRequestedAt;
  const lastConsumed = afterData.lastConsumedRetryAt || 0;

  const isRetryRequested = (
    isRateLimited &&
    typeof newRetryReq === "number" &&
    (typeof oldRetryReq !== "number" || newRetryReq > oldRetryReq) &&
    newRetryReq > lastConsumed
  );

  if (isRetryRequested) {
    logger.info(`[COMMENT_TRIGGER] Authorized retry requested | UID=${uid} | CommentID=${commentId} | RetryAt=${newRetryReq}`);
    return processCommentIntentTx(uid, commentId);
  }

  // Skip backend-generated status updates or unhandled field modifications
  return null;
}

/**
 * Authoritatively handles comment creation intents using an onWrite trigger.
 * Processes initial PENDING submissions and authorized client retries.
 * Implements single-transaction atomic comment processing & R070 Rate Limiting.
 */
export const onCommentIntentWritten = functions
  .runWith({ failurePolicy: true })
  .firestore
  .document("users/{uid}/private/intents/comments/{commentId}")
  .onWrite(handleCommentIntentWrite);


/**
 * Authoritatively handles comment aggregation when a new comment is created.
 * Fully transactional single-batch execution with read-before-write guarantee and deterministic notifications.
 */
export const onCommentCreated = functions.firestore
  .document("artifacts/{artifactId}/comments/{commentId}")
  .onCreate(async (snapshot, context) => {
    const artifactId = context.params.artifactId;
    const commentId = context.params.commentId;
    const data = snapshot.data();

    if (!data || data.status === "DELETED") return null;

    const db = admin.firestore();
    const idempotencyKeyRef = db.collection("idempotency_keys").doc(`comment_inc_${commentId}`);
    const artifactRef = db.collection("artifacts").doc(artifactId);
    const notificationRef = db.collection("notifications").doc(`comment_notif_${commentId}`);

    return db.runTransaction(async (transaction) => {
      // -----------------------------------------------------------------
      // 1. TRANSACTION READS (MUST ALL BE COMPLETED BEFORE ANY WRITE!)
      // -----------------------------------------------------------------

      // Read 1: Idempotency Key
      const keySnap = await transaction.get(idempotencyKeyRef);
      if (keySnap?.exists && keySnap.data()?.status === "SUCCESS") {
        logger.info(`Idempotency: Key comment_inc_${commentId} already succeeded. Returning cached result.`);
        return null;
      }

      // Read 2: Artifact Document
      const artifactSnap = await transaction.get(artifactRef);
      if (!artifactSnap?.exists) {
        logger.warn(`[ON_COMMENT_CREATED] Artifact missing (${artifactId}) | CommentID=${commentId}`);
        return null;
      }
      const artifactData = artifactSnap.data()!;

      // Read 3: Notification Document (Deterministic path: notifications/comment_notif_${commentId})
      const notificationSnap = await transaction.get(notificationRef);

      // Read 4 & 5: Persona Mappings for Owner and Commenter
      let ownerId: string | null = artifactData.userId || null;
      const artifactAuthorAnonId = artifactData.author?.anonymousId;
      if (!ownerId && artifactAuthorAnonId) {
        const ownerMappingRef = db.collection("persona_mapping").doc(artifactAuthorAnonId);
        const ownerMappingSnap = await transaction.get(ownerMappingRef);
        ownerId = ownerMappingSnap?.exists ? (ownerMappingSnap.data()?.userId || null) : null;
      }

      const actorAnonId = data.authorAnonymousId || data.author?.anonymousId || "";
      let commenterId: string | null = data.creatorId || data.userId || null;
      if (!commenterId && actorAnonId) {
        const commenterMappingRef = db.collection("persona_mapping").doc(actorAnonId);
        const commenterMappingSnap = await transaction.get(commenterMappingRef);
        commenterId = commenterMappingSnap?.exists ? (commenterMappingSnap.data()?.userId || null) : null;
      }

      // Read 6 & 7: Ignore list and Settings if commenter is not owner
      let ignoreSnap: admin.firestore.DocumentSnapshot | null = null;
      let settingsSnap: admin.firestore.DocumentSnapshot | null = null;

      if (ownerId && commenterId && ownerId !== commenterId) {
        const ignoreRef = db.collection("users").doc(ownerId)
          .collection("private").doc("ignored_users")
          .collection("users").doc(commenterId);
        ignoreSnap = await transaction.get(ignoreRef);

        const settingsRef = db.collection("users").doc(ownerId)
          .collection("private").doc("settings");
        settingsSnap = await transaction.get(settingsRef);
      }

      // -----------------------------------------------------------------
      // 2. TRANSACTION WRITES (COMPLETED ATOMICALLY)
      // -----------------------------------------------------------------

      // A. Increment commentCount on Artifact
      transaction.update(artifactRef, {
        commentCount: FieldValue.increment(1),
      });
      logger.info(`[AGGREGATE] commentCount incremented | ArtifactID=${artifactId} | CommentID=${commentId}`);

      // B. Mark Idempotency key as SUCCESS
      transaction.set(idempotencyKeyRef, {
        status: "SUCCESS",
        result: null,
        completedAt: FieldValue.serverTimestamp(),
      });

      // C. Create Notification (Deterministic ID: notifications/comment_notif_${commentId})
      if (ownerId && commenterId && ownerId !== commenterId) {
        const isPrivate = artifactData.isPublic === false;
        const isIgnored = ignoreSnap?.exists === true;
        const notificationsDisabled = settingsSnap?.data()?.notificationsEnabled === false;
        const notificationAlreadyExists = notificationSnap.exists;

        if (isPrivate) {
          logger.info(`[NOTIFICATION] Suppressed for private artifact | ArtifactID=${artifactId}`);
        } else if (isIgnored) {
          logger.info(`[COMMENT_NOTIF] Suppressed due to ignore | Recipient=${ownerId} | Sender=${commenterId}`);
        } else if (notificationsDisabled) {
          logger.info(`[NOTIFICATION] Suppressed by user preference | UserID=${ownerId}`);
        } else if (notificationAlreadyExists) {
          logger.info(`[NOTIFICATION] Notification already exists | CommentID=${commentId}`);
        } else {
          transaction.set(notificationRef, {
            userId: ownerId,
            actorId: actorAnonId,
            followerId: actorAnonId,
            message: `COMMENT|${artifactData.title || "Unknown Artifact"}`,
            artifactId: artifactId,
            type: "COMMENT",
            createdAt: FieldValue.serverTimestamp(),
            isRead: false,
            deliveryStatus: "PENDING",
          });
          logger.info(`[NOTIFICATION] Created for owner ${ownerId} | ArtifactID=${artifactId}`);
        }
      }

      return null;
    });
  });

/**
 * Authoritatively handles comment aggregation when a comment is soft-deleted.
 * Wrapped with withIdempotency to prevent duplicate decrements on retry.
 */
export const onCommentUpdated = functions.firestore
  .document("artifacts/{artifactId}/comments/{commentId}")
  .onUpdate(async (change, context) => {
    const newData = change.after.data();
    const oldData = change.before.data();
    const artifactId = context.params.artifactId;
    const commentId = context.params.commentId;

    if (!newData || !oldData) return null;

    // Detect Soft Delete transition (ACTIVE -> DELETED)
    if (newData.status === "DELETED" && oldData.status !== "DELETED") {
      return withIdempotency(`comment_dec_${commentId}_${context.eventId}`, async (transaction) => {
        const db = admin.firestore();
        const artifactRef = db.collection("artifacts").doc(artifactId);

        if (transaction) {
          transaction.update(artifactRef, {
            commentCount: FieldValue.increment(-1),
          });
        } else {
          await artifactRef.update({
            commentCount: FieldValue.increment(-1),
          });
        }

        logger.info(`[AGGREGATE] commentCount decremented | ArtifactID=${artifactId} | CommentID=${commentId}`);
      });
    }

    return null;
  });

/**
 * Authoritatively handles qualified play aggregation.
 * Triggered by client logging a qualified play event to artifact_plays.
 * Uses deterministic playId (play_{userId}_{sessionIdentity}) for transactional idempotency.
 * Configured with failurePolicy: true, memory: "256MB", timeoutSeconds: 60.
 */
export const onPlayCreated = functions
  .runWith({
    failurePolicy: true,
    memory: "256MB",
    timeoutSeconds: 60,
  })
  .firestore
  .document("artifact_plays/{playId}")
  .onCreate(async (snapshot, context) => {
    const data = snapshot.data();
    const playId = context.params.playId;
    if (!data) return null;

    const db = admin.firestore();
    const outcome = await aggregatePlayEventTx(db, data, playId, {
      source: "EVENT_TRIGGER",
    });

    logger.info(`[ON_PLAY_CREATED] Outcome=${outcome.status} | PlayID=${playId}`, { outcome });
    return null;
  });

/**
 * Authoritatively handles saved artifact count aggregation.
 * Triggered by client saving, updating shelf, or unsaving an artifact in users/{uid}/savedArtifacts/{artifactId}.
 * Maintains artifacts/{artifactId}.savedCount aggregate and saved_relationship_states ledger.
 * Configured with failurePolicy: true, memory: "256MB", timeoutSeconds: 60.
 */
export const onSavedArtifactWritten = functions
  .runWith({
    failurePolicy: true,
    memory: "256MB",
    timeoutSeconds: 60,
  })
  .firestore
  .document("users/{uid}/savedArtifacts/{artifactId}")
  .onWrite(async (change, context) => {
    const db = admin.firestore();
    return await aggregateSavedArtifactTx(db, change, context);
  });

/**
 * Triggers when a new notification document is created in Firestore.
 * Transactionally claims a delivery lease and delivers the push notification via FCM.
 */
export const onNotificationCreated = functions.firestore
  .document("notifications/{notificationId}")
  .onCreate(async (snapshot, context) => {
    const notificationId = context.params.notificationId;
    const db = admin.firestore();
    await processNotificationDelivery(db, notificationId);
    return null;
  });

/**
 * Scheduled recovery worker running every 5 minutes.
 * Scans for stranded expired notification leases, retryable failures, or stale pending notifications,
 * acquiring leases transactionally and driving delivery to completion.
 */
export const sweepExpiredNotificationLeases = functions.pubsub
  .schedule("every 5 minutes")
  .onRun(async () => {
    const db = admin.firestore();
    const stats = await recoverExpiredNotificationLeases(db);
    logger.info(`[RECOVERY_SWEEP] Scanned=${stats.scannedCount} | Claimed=${stats.claimedCount} | Sent=${stats.sentCount} | Failed=${stats.failedCount}`);
    return null;
  });

/**
 * "Break-Glass" Proxied Reveal for Child Safety Evidence.
 * Allows an authorized Admin to retrieve the Creator's email and a temporary audio link
 * for an artifact that is under Legal Hold and confirmed as a Child Safety violation.
 */
export const revealModerationEvidence = functions.runWith({ enforceAppCheck: true }).https.onCall(async (data: any, context: functions.https.CallableContext) => {
  assertAppCheck(context);
  // 1. Authentication & Admin Authorization
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Authentication required.");
  }

  const adminUid = context.auth.uid;
  const artifactId = data.artifactId;

  if (!artifactId || typeof artifactId !== "string") {
    throw new functions.https.HttpsError("invalid-argument", "Artifact ID is required.");
  }

  const db = admin.firestore();

  try {
    // 2. Authoritative Admin Check
    const adminSettings = await db.collection("users").doc(adminUid)
      .collection("private").doc("settings").get();

    if (adminSettings.data()?.isAdmin !== true) {
      logger.warn(`[CEE] Unauthorized access attempt | AdminID=${adminUid} | ArtifactID=${artifactId}`);
      throw new functions.https.HttpsError("permission-denied", "Unauthorized: Admin access required.");
    }

    // 3. Artifact Validation (Exists + Legal Hold)
    const artifactDoc = await db.collection("artifacts").doc(artifactId).get();
    if (!artifactDoc.exists) {
      throw new functions.https.HttpsError("not-found", "Artifact not found.");
    }

    const artifactData = artifactDoc.data()!;
    if (artifactData.moderation?.legalHold !== true) {
      logger.warn(`[CEE] Access denied: No Legal Hold | AdminID=${adminUid} | ArtifactID=${artifactId}`);
      throw new functions.https.HttpsError("failed-precondition", "Artifact is not under Legal Hold.");
    }

    const creatorUid = artifactData.userId;
    if (!creatorUid) {
      throw new functions.https.HttpsError("internal", "Artifact has no owner ID.");
    }

    // 4. Child Safety Case Validation (Authoritative Context)
    // We check if there is at least one report for this artifact with reason CHILD_SAFETY and status RESOLVED.
    const safetyReports = await db.collection("reports")
      .where("artifactId", "==", artifactId)
      .where("reason", "==", "CHILD_SAFETY")
      .where("status", "==", "RESOLVED")
      .limit(1)
      .get();

    if (safetyReports.empty) {
      logger.warn(`[CEE] Access denied: No confirmed CHILD_SAFETY case | AdminID=${adminUid} | ArtifactID=${artifactId}`);
      throw new functions.https.HttpsError("failed-precondition", "No confirmed Child Safety violation found for this artifact.");
    }

    // 5. Data Retrieval: Creator Identity
    const creatorSettings = await db.collection("users").doc(creatorUid)
      .collection("private").doc("settings").get();
    const creatorEmail = creatorSettings.data()?.email;

    // 6. Data Retrieval: Audio Evidence (Signed URL)
    const { bucket } = resolveStorageBucket();
    const audioPath = `artifacts/${creatorUid}_${artifactId}.m4a`;
    const audioFile = bucket.file(audioPath);

    const [exists] = await audioFile.exists();
    let signedAudioUrl = null;
    let expiresAt = null;

    if (exists) {
      // Configuration: 15 minute duration for review
      const durationMs = 15 * 60 * 1000;
      const expirationDate = new Date(Date.now() + durationMs);
      const [url] = await audioFile.getSignedUrl({
        action: "read",
        expires: expirationDate,
      });
      signedAudioUrl = url;
      expiresAt = expirationDate.toISOString();
    } else {
      logger.warn(`[CEE] Audio file missing for held artifact | Path=${audioPath}`);
    }

    // 7. Audit Log Preparation
    const evidenceScope: string[] = [];
    if (creatorEmail) evidenceScope.push("EMAIL");
    if (exists) evidenceScope.push("AUDIO");

    const status = (creatorEmail && exists) ? "SUCCESS" : "PARTIAL_MISSING_EVIDENCE";
    const adminIp = context.rawRequest?.ip || "unknown";

    // 8. Authoritative Audit Log (Write BEFORE returning data)
    await db.collection("moderation_audit_logs").add({
      adminId: adminUid,
      adminIp: adminIp,
      artifactId: artifactId,
      creatorId: creatorUid,
      action: "EVIDENCE_REVEAL",
      evidenceScope: evidenceScope,
      status: status,
      timestamp: FieldValue.serverTimestamp(),
    });

    logger.info(`[CEE] Evidence Revealed | AdminID=${adminUid} | ArtifactID=${artifactId} | CreatorID=${creatorUid} | Scope=${evidenceScope.join(",")}`);

    return {
      creatorUid: creatorUid,
      creatorEmail: creatorEmail || "email_unavailable",
      audioUrl: signedAudioUrl,
      expiresAt: expiresAt,
      audioStatus: exists ? "AVAILABLE" : "MISSING",
    };
  } catch (error: any) {
    if (error instanceof functions.https.HttpsError) {
      throw error;
    }
    logger.error(`[CEE] FATAL ERROR | ArtifactID=${artifactId} | AdminID=${adminUid}:`, error);
    throw new functions.https.HttpsError("internal", "An internal error occurred during evidence retrieval.");
  }
});

/**
 * Scheduled task to aggregate the community's emotional atmosphere.
 * Runs every 4 hours and scans the last 24 hours of public Artifacts.
 */
export const aggregateCommunityAtmosphere = functions.pubsub
  .schedule("every 4 hours")
  .onRun(async (context) => {
    const db = admin.firestore();
    const now = new Date();
    const twentyFourHoursAgo = new Date(now.getTime() - (24 * 60 * 60 * 1000));

    logger.info(`[ATMOSPHERE] Starting aggregation | Window=${twentyFourHoursAgo.toISOString()} to ${now.toISOString()}`);

    try {
      // 1. Query candidate Artifacts (Public, Active, last 24h)
      // Note: We use a limit to protect against OOM in extremely high-growth scenarios.
      const snapshot = await db.collection("artifacts")
        .where("isPublic", "==", true)
        .where("status", "==", "ACTIVE")
        .where("createdAt", ">=", admin.firestore.Timestamp.fromDate(twentyFourHoursAgo))
        .orderBy("createdAt", "desc")
        .limit(5000)
        .get();

      const totalFound = snapshot.size;
      const MIN_SAMPLE_THRESHOLD = 10;

      if (totalFound < MIN_SAMPLE_THRESHOLD) {
        logger.info(`[ATMOSPHERE] Insufficient data (found ${totalFound}). Storing empty state.`);
        await db.collection("community").doc("atmosphere").set({
          generatedAt: admin.firestore.FieldValue.serverTimestamp(),
          windowStart: admin.firestore.Timestamp.fromDate(twentyFourHoursAgo),
          windowEnd: admin.firestore.Timestamp.fromDate(now),
          totalArtifacts: totalFound,
          categoryCounts: {},
          status: "INSUFFICIENT_DATA"
        });
        return null;
      }

      // 2. Perform Aggregation
      const counts: Record<string, number> = {};

      snapshot.docs.forEach((doc) => {
        const data = doc.data();
        const internalEmotion = data.emotion || "Neutral";

        // Manual TS implementation of EmotionCategoryMapper.getCategoryForEmotion
        let category = internalEmotion;
        switch (internalEmotion) {
        case "Hopeful": case "Grateful": case "Motivated": category = "Happy"; break;
        case "Lonely": category = "Sad"; break;
        case "Overwhelmed": case "Angry": category = "Anxious"; break;
        case "Calm": case "Confused": case "Unclear": category = "Neutral"; break;
        }

        counts[category] = (counts[category] || 0) + 1;
      });

      // 3. Persist Aggregate
      await db.collection("community").doc("atmosphere").set({
        generatedAt: admin.firestore.FieldValue.serverTimestamp(),
        windowStart: admin.firestore.Timestamp.fromDate(twentyFourHoursAgo),
        windowEnd: admin.firestore.Timestamp.fromDate(now),
        totalArtifacts: totalFound,
        categoryCounts: counts,
        status: "ACTIVE"
      });

      logger.info(`[ATMOSPHERE] Successfully aggregated ${totalFound} artifacts.`);
      return null;
    } catch (error) {
      logger.error("[ATMOSPHERE] FATAL ERROR during aggregation:", error);
      throw error;
    }
  });

/**
 * Authoritatively heals the moderation counts for an artifact by re-scanning the reports collection.
 * Use this to recover from race conditions or logic errors in the incremental counter.
 */
export const healArtifactModeration = functions.runWith({ enforceAppCheck: true }).https.onCall(async (data: any, context: functions.https.CallableContext) => {
  assertAppCheck(context);
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Authentication required.");
  }

  const adminUid = context.auth.uid;
  const artifactId = data.artifactId;

  if (!artifactId || typeof artifactId !== "string") {
    throw new functions.https.HttpsError("invalid-argument", "Artifact ID is required.");
  }

  const db = admin.firestore();

  try {
    // 1. Authoritative Admin Check
    const adminSettings = await db.collection("users").doc(adminUid)
      .collection("private").doc("settings").get();

    if (adminSettings.data()?.isAdmin !== true) {
      logger.warn(`[HEAL] Unauthorized access attempt | AdminID=${adminUid} | ArtifactID=${artifactId}`);
      throw new functions.https.HttpsError("permission-denied", "Unauthorized: Admin access required.");
    }

    // 2. Perform Authoritative Re-scan
    const {reportCount, lastReportedAt} = await aggregateReports(db, artifactId);
    const safetyConcernCount = await aggregateSafetyConcerns(db, artifactId);

    // 3. Update Artifact document
    const artifactRef = db.collection("artifacts").doc(artifactId);
    const artifactDoc = await artifactRef.get();

    if (!artifactDoc.exists) {
      throw new functions.https.HttpsError("not-found", "Artifact not found.");
    }

    const updates: any = {
      reportCount: reportCount,
      safetyConcernCount: safetyConcernCount,
      lastReportedAt: lastReportedAt,
      lastHealedAt: FieldValue.serverTimestamp(),
    };

    // 4. Re-evaluate Suppression State
    if (reportCount >= ModerationConfig.REPORT_SUPPRESSION_THRESHOLD ||
        safetyConcernCount >= ModerationConfig.SAFETY_CONCERN_SUPPRESSION_THRESHOLD) {
      updates.recommendationState = ModerationConfig.RecommendationState.SUPPRESSED;
    }

    await artifactRef.update(updates);

    logger.info(`[HEAL] Moderation counts restored | ArtifactID=${artifactId} | Reports=${reportCount} | Safety=${safetyConcernCount}`);

    return {
      success: true,
      reportCount: reportCount,
      safetyConcernCount: safetyConcernCount,
    };
  } catch (error: any) {
    if (error instanceof functions.https.HttpsError) {
      throw error;
    }
    logger.error(`[HEAL] FATAL ERROR | ArtifactID=${artifactId}:`, error);
    throw new functions.https.HttpsError("internal", "An error occurred during count reconciliation.");
  }
});

/**
 * Authoritatively checks if publishing is enabled on the backend.
 * Configuration document: /system/config
 * Required field: publishingEnabled (boolean)
 * Fail-Closed: Returns false if the configuration document or required field is missing,
 * malformed, unavailable, or on any read error.
 */
export async function checkPublishingEnabled(db: admin.firestore.Firestore): Promise<boolean> {
  try {
    const configDoc = await db.doc("system/config").get();
    if (!configDoc.exists) {
      logger.warn("[PUBLISHING_GATE] /system/config document missing. Defaulting to fail-closed (publishing disabled).");
      return false;
    }
    const data = configDoc.data();
    if (!data || typeof data.publishingEnabled !== "boolean") {
      logger.warn("[PUBLISHING_GATE] /system/config field 'publishingEnabled' is missing or not a boolean. Defaulting to fail-closed.");
      return false;
    }
    return data.publishingEnabled === true;
  } catch (error) {
    logger.error("[PUBLISHING_GATE] Error reading /system/config. Defaulting to fail-closed.", error);
    return false;
  }
}

/**
 * Authoritatively reserves an Episode Number for a draft prior to microphone recording.
 * Uses the exact same reservation document structure and sequence counter as preparePublish.
 */
export const reserveEpisode = functions.runWith({ enforceAppCheck: true }).https.onCall(async (data, context) => {
  assertAppCheck(context);
  await assertActiveSession(context);
  const uid = context.auth!.uid;

  const draftId = data?.draftId;
  if (!draftId || typeof draftId !== "string" || draftId.trim().length === 0) {
    throw new functions.https.HttpsError("invalid-argument", "Valid draftId is required.");
  }
  const cleanDraftId = draftId.trim();

  const db = admin.firestore();

  const isDraining = await isAccountDrainingOrDeleted(db, uid);
  if (isDraining) {
    logger.warn(`[RESERVE_EPISODE] Blocked reserveEpisode for draft ${cleanDraftId} under user ${uid} because account is in DRAINING state.`);
    throw new functions.https.HttpsError("failed-precondition", "Account deletion in progress. Episode reservation is blocked.");
  }

  const publishingEnabled = await checkPublishingEnabled(db);
  if (!publishingEnabled) {
    logger.warn(`[RESERVE_EPISODE] Blocked reserveEpisode for draft ${cleanDraftId} under user ${uid} because publishing is paused.`);
    throw new functions.https.HttpsError("unavailable", "Publishing is currently paused.");
  }

  try {
    const userDoc = await db.doc(`users/${uid}`).get();
    if (!userDoc.exists) {
      throw new functions.https.HttpsError("not-found", "User profile does not exist.");
    }
    const userData = userDoc.data() || {};
    const identityResetVersion = userData.identityMetadata?.identityResetVersion || 0;

    return await db.runTransaction(async (transaction) => {
      // Transaction-level Tombstone Check: Abort if user account is deleted or pending deletion
      const tombstoneRef = db.doc(`deleted_users/${uid}`);
      const tombstoneSnap = await transaction.get(tombstoneRef);
      if (tombstoneSnap.exists) {
        throw new functions.https.HttpsError(
          "permission-denied",
          "User account deleted or deletion in progress."
        );
      }

      // Transaction-level Active Session Check: Validate against live settings to block concurrent session transfers
      const settingsRef = db.doc(`users/${uid}/private/settings`);
      const settingsSnap = await transaction.get(settingsRef);
      if (!settingsSnap.exists) {
        throw new functions.https.HttpsError(
          "permission-denied",
          "Active session settings document not found."
        );
      }
      const activeSessionId = settingsSnap.data()?.activeSessionId;
      const tokenActiveSessionId = context.auth?.token?.activeSessionId || null;
      if (!activeSessionId || activeSessionId !== tokenActiveSessionId) {
        throw new functions.https.HttpsError(
          "permission-denied",
          "Session revoked or active session mismatch."
        );
      }

      const reservationRef = db.doc(`users/${uid}/private/published_artifacts/artifacts/${cleanDraftId}`);
      const sequenceRef = db.doc(`users/${uid}/private/sequence`);

      const reservationDoc = await transaction.get(reservationRef);
      const reservationDocData = reservationDoc.exists ? reservationDoc.data() : null;

      let episodeNumber: number;

      if (reservationDocData && typeof reservationDocData.episodeNumber === "number") {
        if (reservationDocData.status === "PUBLISHED") {
          throw new functions.https.HttpsError(
            "failed-precondition",
            "Publication reservation is already published."
          );
        }
        episodeNumber = reservationDocData.episodeNumber;
        if (tokenActiveSessionId) {
          transaction.set(reservationRef, {
            activeSessionId: tokenActiveSessionId,
            status: "RESERVED",
            updatedAt: FieldValue.serverTimestamp(),
          }, { merge: true });
        }
        logger.info(`[RESERVE_EPISODE] Reservation re-used for draft ${cleanDraftId} under user ${uid}, episode ${episodeNumber}`);
      } else {
        const activeResQuery = db.collection(`users/${uid}/private/published_artifacts/artifacts`).where("status", "==", "RESERVED");
        const activeResSnap = await transaction.get(activeResQuery);
        if (activeResSnap.docs.length >= 50) {
          throw new functions.https.HttpsError(
            "resource-exhausted",
            "Maximum active reservations limit reached (50). Please publish or cancel existing drafts."
          );
        }

        const sequenceDoc = await transaction.get(sequenceRef);
        const sequenceData = sequenceDoc.exists ? sequenceDoc.data() : null;
        const lastEpisodeNumber = (sequenceData && typeof sequenceData.lastEpisodeNumber === "number") ? sequenceData.lastEpisodeNumber : 0;

        episodeNumber = lastEpisodeNumber + 1;

        transaction.set(sequenceRef, {
          lastEpisodeNumber: episodeNumber,
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });

        const reservationData: any = {
          draftId: cleanDraftId,
          ownerUid: uid,
          episodeNumber: episodeNumber,
          activeSessionId: tokenActiveSessionId,
          status: "RESERVED",
          allocatedAt: FieldValue.serverTimestamp(),
          createdAt: reservationDocData && reservationDocData.createdAt ? reservationDocData.createdAt : FieldValue.serverTimestamp(),
          identityResetVersion: identityResetVersion,
        };

        transaction.set(reservationRef, reservationData, { merge: true });
        logger.info(`[RESERVE_EPISODE] Reservation & Episode ${episodeNumber} allocated for draft ${cleanDraftId} under user ${uid}`);
      }

      return {
        status: "RESERVED",
        draftId: cleanDraftId,
        episodeNumber: episodeNumber,
      };
    });
  } catch (error) {
    if (error instanceof functions.https.HttpsError) {
      throw error;
    }
    logger.error(`[RESERVE_EPISODE] Error for draft ${cleanDraftId}:`, error);
    throw new functions.https.HttpsError("internal", "An error occurred during episode reservation.");
  }
});

export const VALID_EMOTIONS = new Set([
  "Happy", "Sad", "Angry", "Lonely", "Hopeful", "Calm", "Anxious",
  "Confused", "Grateful", "Overwhelmed", "Motivated", "Mixed", "Unclear", "Neutral", "Untitled",
  "HAPPY", "SAD", "ANGRY", "LONELY", "HOPEFUL", "CALM", "ANXIOUS",
  "CONFUSED", "GRATEFUL", "OVERWHELMED", "MOTIVATED", "MIXED", "UNCLEAR", "NEUTRAL"
]);

/**
 * Canonical metadata serialization and digest computation.
 * Formats title (trimmed) and emotions (uppercase, ordered, comma-separated)
 * to produce an identical digest on client and backend while preserving primary emotion.
 */
export function computeMetadataDigest(title: string, emotions: string[]): string {
  const normTitle = (title || "").trim();
  const normEmotions = (emotions || [])
    .map((e) => (typeof e === "string" ? e.trim().toUpperCase() : ""))
    .filter((e) => e.length > 0)
    .join(",");
  const raw = `title=${normTitle};emotions=${normEmotions}`;
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

/**
 * Canonical transcript digest computation from segments.
 * Serializes segments as "${startMs}:${endMs}:${trimmedText}" joined by newlines.
 */
export function computeTranscriptDigest(transcript: string | any[]): string {
  if (!transcript) return "";
  let segments: any[] = [];
  if (typeof transcript === "string") {
    const trimmed = transcript.trim();
    if (trimmed.length === 0) return "";
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        segments = parsed;
      } else {
        return crypto.createHash("sha256").update(trimmed, "utf8").digest("hex");
      }
    } catch {
      return crypto.createHash("sha256").update(trimmed, "utf8").digest("hex");
    }
  } else if (Array.isArray(transcript)) {
    segments = transcript;
  } else {
    return "";
  }

  if (segments.length === 0) return "";

  const canonical = segments.map((seg) => {
    const startMs = typeof seg.startMs === "number" ? Math.floor(seg.startMs) : (parseInt(seg.startMs, 10) || 0);
    const endMs = typeof seg.endMs === "number" ? Math.floor(seg.endMs) : (parseInt(seg.endMs, 10) || 0);
    const text = typeof seg.text === "string" ? seg.text.trim() : "";
    return `${startMs}:${endMs}:${text}`;
  }).join("\n");

  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Authoritatively creates a private publication reservation document under
/**
 * Authoritatively creates a private publication reservation document under
 * /users/{uid}/private/draft_reservations/{draftId} and
 * /users/{uid}/private/published_artifacts/artifacts/{draftId}
 * before audio storage upload. Binds approved title, emotions, and metadata digest.
 */
export const preparePublish = functions.runWith({ enforceAppCheck: true }).https.onCall(async (data, context) => {
  const verifiedSig = await verifyTier3DeviceSignature(
    context,
    "PREPARE_PUBLISH",
    "preparePublish",
    data?.signature,
    data?.signatureMetadata,
    data
  );
  const uid = verifiedSig.uid;
  const verifiedDeviceKeyId = verifiedSig.deviceKeyId;
  const verifiedNonce = verifiedSig.nonce;

  const draftId = data?.draftId;
  if (!draftId || typeof draftId !== "string" || draftId.trim().length === 0) {
    throw new functions.https.HttpsError("invalid-argument", "Valid draftId is required.");
  }
  const cleanDraftId = draftId.trim();

  const db = admin.firestore();

  const isDraining = await isAccountDrainingOrDeleted(db, uid);
  const draftRef = db.doc(`users/${uid}/private/published_artifacts/draft_reservations/${cleanDraftId}`);
  const draftSnap = await draftRef.get();

  if (isDraining) {
    if (!draftSnap.exists || draftSnap.data()?.status !== "RESERVED" || draftSnap.data()?.uid !== uid) {
      logger.warn(`[PREPARE_PUBLISH] Blocked preparePublish for unadmitted draft ${cleanDraftId} under user ${uid} because account is in DRAINING state.`);
      throw new functions.https.HttpsError("failed-precondition", "Account deletion in progress. New publishing requests are blocked.");
    }
    logger.info(`[PREPARE_PUBLISH] Allowing preparePublish for previously admitted draft ${cleanDraftId} under draining user ${uid}.`);
  }

  // Validate title and emotions if provided
  let cleanTitle = typeof data?.title === "string" ? data.title.trim() : "";
  if (cleanTitle.length > 70) {
    throw new functions.https.HttpsError("invalid-argument", "Title must not exceed 70 characters.");
  }

  let cleanEmotions: string[] = [];
  if (Array.isArray(data?.emotions)) {
    cleanEmotions = data.emotions
      .filter((e: any) => typeof e === "string" && e.trim().length > 0)
      .map((e: string) => e.trim());
  } else if (typeof data?.emotion === "string" && data.emotion.trim().length > 0) {
    cleanEmotions = [data.emotion.trim()];
  }

  let cleanTranscriptDigest: string | null = null;
  if (typeof data?.transcriptDigest === "string") {
    const trimmed = data.transcriptDigest.trim();
    if (trimmed.length > 0) {
      cleanTranscriptDigest = trimmed;
    }
  }

  let metadataDigest: string | null = null;
  if (cleanTitle.length > 0 || cleanEmotions.length > 0) {
    if (cleanTitle.length === 0) {
      throw new functions.https.HttpsError("invalid-argument", "Valid title is required.");
    }
    if (cleanEmotions.length === 0) {
      throw new functions.https.HttpsError("invalid-argument", "At least 1 emotion is required.");
    }
    if (cleanEmotions.length > 3) {
      throw new functions.https.HttpsError("invalid-argument", "Maximum 3 emotions allowed.");
    }
    for (const emo of cleanEmotions) {
      if (!VALID_EMOTIONS.has(emo)) {
        throw new functions.https.HttpsError("invalid-argument", `Invalid emotion value: ${emo}`);
      }
    }
    metadataDigest = computeMetadataDigest(cleanTitle, cleanEmotions);
  }

  const publishingEnabled = await checkPublishingEnabled(db);
  if (!publishingEnabled) {
    logger.warn(`[PREPARE_PUBLISH] Blocked preparePublish for draft ${cleanDraftId} under user ${uid} because publishing is paused.`);
    throw new functions.https.HttpsError("unavailable", "Publishing is currently paused.");
  }

  try {
    const userDoc = await db.doc(`users/${uid}`).get();
    if (!userDoc.exists) {
      throw new functions.https.HttpsError("not-found", "User profile does not exist.");
    }
    const userData = userDoc.data() || {};
    const identityResetVersion = userData.identityMetadata?.identityResetVersion || 0;

    return await db.runTransaction(async (transaction) => {
      const nonceRef = verifiedNonce ? db.doc(`users/${uid}/nonces/${verifiedNonce}`) : null;
      const tombstoneRef = db.doc(`deleted_users/${uid}`);
      const settingsRef = db.doc(`users/${uid}/private/settings`);
      const reservationRefPrimary = db.doc(`users/${uid}/private/published_artifacts/draft_reservations/${cleanDraftId}`);
      const reservationRefLegacy = db.doc(`users/${uid}/private/published_artifacts/artifacts/${cleanDraftId}`);
      const sequenceRef = db.doc(`users/${uid}/private/sequence`);
      const activeResQuery = db.collection(`users/${uid}/private/published_artifacts/artifacts`).where("status", "==", "RESERVED");

      // READS FIRST
      const nonceSnap = nonceRef ? await transaction.get(nonceRef) : null;
      const tombstoneSnap = await transaction.get(tombstoneRef);
      const settingsSnap = await transaction.get(settingsRef);
      const reservationDocPrimary = await transaction.get(reservationRefPrimary);
      const reservationDocLegacy = await transaction.get(reservationRefLegacy);
      const activeResSnap = await transaction.get(activeResQuery);
      const sequenceDoc = await transaction.get(sequenceRef);

      // Nonce Replay Check
      if (nonceSnap && nonceSnap.exists) {
        throw new functions.https.HttpsError("already-exists", "Nonce has already been consumed (replay attack detected).");
      }

      // Transaction-level Tombstone Check
      if (tombstoneSnap.exists) {
        throw new functions.https.HttpsError(
          "permission-denied",
          "User account deleted or deletion in progress."
        );
      }

      // Transaction-level Active Session Check
      if (!settingsSnap.exists) {
        throw new functions.https.HttpsError(
          "permission-denied",
          "Active session settings document not found."
        );
      }
      const settingsData = settingsSnap.data() || {};
      const activeSessionId = settingsData.activeSessionId;
      const tokenActiveSessionId = context.auth?.token?.activeSessionId || null;
      if (!activeSessionId || (tokenActiveSessionId && activeSessionId !== tokenActiveSessionId)) {
        throw new functions.https.HttpsError(
          "permission-denied",
          "Session revoked or active session mismatch."
        );
      }

      // Recovery Freeze Check inside transaction
      if (settingsData.recoveryFreezeUntil) {
        let freezeUntilMs = 0;
        if (typeof settingsData.recoveryFreezeUntil.toMillis === "function") {
          freezeUntilMs = settingsData.recoveryFreezeUntil.toMillis();
        } else {
          freezeUntilMs = Number(settingsData.recoveryFreezeUntil);
        }
        if (isNaN(freezeUntilMs) || freezeUntilMs <= 0 || freezeUntilMs > Date.now()) {
          throw new functions.https.HttpsError("permission-denied", "Publication or engagement frozen due to recent account recovery.");
        }
      }

      const activeDeviceKeyId = settingsData.activeDeviceKeyId;
      if (
        !activeDeviceKeyId ||
        typeof activeDeviceKeyId !== "string" ||
        activeDeviceKeyId.trim().length === 0 ||
        !verifiedDeviceKeyId ||
        verifiedDeviceKeyId !== activeDeviceKeyId
      ) {
        throw new functions.https.HttpsError(
          "permission-denied",
          "Device key missing, revoked, or device key mismatch."
        );
      }

      // WRITES AFTER ALL READS
      if (nonceRef) {
        transaction.set(nonceRef, {
          uid,
          consumedAt: FieldValue.serverTimestamp(),
          operation: "PREPARE_PUBLISH",
          draftId: cleanDraftId,
        });
      }

      const reservationDocData = reservationDocPrimary.exists ? reservationDocPrimary.data() : (reservationDocLegacy.exists ? reservationDocLegacy.data() : null);

      let episodeNumber: number;

      if (reservationDocData && typeof reservationDocData.episodeNumber === "number") {
        if (reservationDocData.status === "PUBLISHED") {
          throw new functions.https.HttpsError(
            "failed-precondition",
            "Publication reservation is already published."
          );
        }
        episodeNumber = reservationDocData.episodeNumber;
        logger.info(`[PREPARE_PUBLISH] Reservation re-used for draft ${cleanDraftId} under user ${uid}, episode ${episodeNumber}`);

        const updateData: any = {
          activeSessionId,
          status: "RESERVED",
          updatedAt: FieldValue.serverTimestamp(),
        };

        if (reservationDocData.metadataDigest) {
          if (cleanTitle.length > 0 && cleanTitle !== reservationDocData.approvedTitle) {
            throw new functions.https.HttpsError(
              "failed-precondition",
              "Publication reservation already exists with different approved title."
            );
          }
          if (cleanEmotions.length > 0) {
            const approvedEmos = Array.isArray(reservationDocData.approvedEmotions) ? reservationDocData.approvedEmotions : [];
            const emosMatch = cleanEmotions.length === approvedEmos.length &&
              cleanEmotions.every((e, i) => e === approvedEmos[i]);
            if (!emosMatch) {
              throw new functions.https.HttpsError(
                "failed-precondition",
                "Publication reservation already exists with different approved emotions."
              );
            }
          }
          if (metadataDigest && metadataDigest !== reservationDocData.metadataDigest) {
            throw new functions.https.HttpsError(
              "failed-precondition",
              "Publication reservation already exists with different approved metadata digest."
            );
          }
          if (cleanTranscriptDigest !== null &&
              reservationDocData.transcriptDigest !== undefined &&
              cleanTranscriptDigest !== reservationDocData.transcriptDigest) {
            throw new functions.https.HttpsError(
              "failed-precondition",
              "Publication reservation already exists with different approved transcript digest."
            );
          }
        } else {
          if (cleanTitle.length > 0 && cleanEmotions.length > 0 && metadataDigest) {
            updateData.approvedTitle = cleanTitle;
            updateData.approvedEmotions = cleanEmotions;
            updateData.metadataDigest = metadataDigest;
            if (cleanTranscriptDigest) {
              updateData.transcriptDigest = cleanTranscriptDigest;
            }
          }
        }

        transaction.set(reservationRefPrimary, updateData, { merge: true });
        transaction.set(reservationRefLegacy, updateData, { merge: true });
      } else {
        if (activeResSnap.docs.length >= 50) {
          throw new functions.https.HttpsError(
            "resource-exhausted",
            "Maximum active reservations limit reached (50). Please publish or cancel existing drafts."
          );
        }

        const sequenceData = sequenceDoc.exists ? sequenceDoc.data() : null;
        const lastEpisodeNumber = (sequenceData && typeof sequenceData.lastEpisodeNumber === "number") ? sequenceData.lastEpisodeNumber : 0;

        episodeNumber = lastEpisodeNumber + 1;

        transaction.set(sequenceRef, {
          lastEpisodeNumber: episodeNumber,
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });

        const expiresAtMillis = Date.now() + 24 * 60 * 60 * 1000;
        const reservationData: any = {
          draftId: cleanDraftId,
          ownerUid: uid,
          uid: uid,
          episodeNumber: episodeNumber,
          activeSessionId: activeSessionId,
          status: "RESERVED",
          allocatedAt: FieldValue.serverTimestamp(),
          createdAt: FieldValue.serverTimestamp(),
          expiresAt: Timestamp.fromMillis(expiresAtMillis),
          identityResetVersion: identityResetVersion,
        };

        if (cleanTitle.length > 0 && cleanEmotions.length > 0 && metadataDigest) {
          reservationData.approvedTitle = cleanTitle;
          reservationData.approvedEmotions = cleanEmotions;
          reservationData.metadataDigest = metadataDigest;
          if (cleanTranscriptDigest) {
            reservationData.transcriptDigest = cleanTranscriptDigest;
          }
        }

        transaction.set(reservationRefPrimary, reservationData, { merge: true });
        transaction.set(reservationRefLegacy, reservationData, { merge: true });
        logger.info(`[PREPARE_PUBLISH] Reservation & Episode ${episodeNumber} allocated for draft ${cleanDraftId} under user ${uid}`);
      }

      return {
        status: "RESERVED",
        draftId: cleanDraftId,
        episodeNumber: episodeNumber,
      };
    });
  } catch (error) {
    if (isHttpsError(error)) {
      throw toHttpsError(error);
    }
    logger.error(`[PREPARE_PUBLISH] Error for draft ${cleanDraftId}:`, error);
    throw new functions.https.HttpsError("internal", "An error occurred during publication preparation.");
  }
});

/**
 * Recoverable 2-Phase Publication Saga (finalizePublish).
 * Phase 1: Preflight verification outside transaction
 * Phase 2: Transaction 1 — Lock & Promotion Intent (RESERVED -> PROMOTING)
 * Phase 3: External GCS Promotion with generation match preconditions
 * Phase 4: Transaction 2 — Publication Commit (PROMOTING -> PUBLISHED + public Artifact doc)
 * Phase 5: Compensation / Cleanup on failure
 */
export const finalizePublish = functions.runWith({ enforceAppCheck: true }).https.onCall(async (data, context) => {
  const verifiedSig = await verifyTier3DeviceSignature(
    context,
    "FINALIZE_PUBLISH",
    "finalizePublish",
    data?.signature,
    data?.signatureMetadata,
    data,
    { allowUnsigned: true }
  );
  const uid = verifiedSig.uid;
  const verifiedDeviceKeyId = verifiedSig.deviceKeyId;
  const verifiedNonce = verifiedSig.nonce;

  const draftId = data?.draftId;
  if (!draftId || typeof draftId !== "string" || draftId.trim().length === 0) {
    throw new functions.https.HttpsError("invalid-argument", "Valid draftId is required.");
  }
  const cleanDraftId = draftId.trim();

  const title = data?.title;
  if (!title || typeof title !== "string" || title.trim().length === 0 || title.trim().length > 70) {
    throw new functions.https.HttpsError("invalid-argument", "Title is required and must not exceed 70 characters.");
  }

  const description = typeof data?.description === "string" ? data.description.trim().substring(0, 1000) : "";

  let emotions: string[] = [];
  if (Array.isArray(data?.emotions)) {
    if (data.emotions.length === 0) {
      throw new functions.https.HttpsError("invalid-argument", "At least 1 emotion is required.");
    }
    emotions = data.emotions
      .filter((e: any) => typeof e === "string" && e.trim().length > 0)
      .map((e: string) => e.trim());
    if (emotions.length === 0) {
      throw new functions.https.HttpsError("invalid-argument", "At least 1 emotion is required.");
    }
  } else if (typeof data?.emotion === "string" && data.emotion.trim().length > 0) {
    emotions = [data.emotion.trim()];
  } else {
    emotions = ["Untitled"];
  }

  if (emotions.length > 3) {
    throw new functions.https.HttpsError("invalid-argument", "Maximum 3 emotions allowed.");
  }

  for (const emo of emotions) {
    if (!VALID_EMOTIONS.has(emo)) {
      throw new functions.https.HttpsError("invalid-argument", `Invalid emotion value: ${emo}`);
    }
  }

  const primaryEmotion = emotions[0];
  const suppliedEmotion = typeof data?.emotion === "string" && data.emotion.trim().length > 0 ? data.emotion.trim() : null;
  const suppliedPrimary = typeof data?.primaryEmotion === "string" && data.primaryEmotion.trim().length > 0 ? data.primaryEmotion.trim() : null;
  if (suppliedEmotion && suppliedEmotion !== emotions[0]) {
    throw new functions.https.HttpsError(
      "failed-precondition",
      `Primary emotion mismatch. Expected '${emotions[0]}', got '${suppliedEmotion}'.`
    );
  }
  if (suppliedPrimary && suppliedPrimary !== emotions[0]) {
    throw new functions.https.HttpsError(
      "failed-precondition",
      `Primary emotion mismatch. Expected '${emotions[0]}', got '${suppliedPrimary}'.`
    );
  }
  const durationMs = typeof data?.durationMs === "number" && data.durationMs > 0 ? Math.floor(data.durationMs) : 0;
  if (durationMs <= 0) {
    throw new functions.https.HttpsError("invalid-argument", "Valid positive durationMs is required.");
  }

  const primaryStyle = typeof data?.primaryStyle === "string" ? data.primaryStyle.trim() : "REFLECTIVE";
  const reactionVisibility = typeof data?.reactionVisibility === "string" ? data.reactionVisibility.trim() : "APPROXIMATE";
  const isPublic = typeof data?.isPublic === "boolean" ? data.isPublic : true;

  let amplitudeData: number[] = [];
  if (Array.isArray(data?.amplitudeData)) {
    amplitudeData = data.amplitudeData
      .slice(0, 100)
      .map((v: any) => (typeof v === "number" && !isNaN(v) ? Math.max(0, Math.min(1, v)) : 0));
  }

  let chapters: Array<{ title: string; startTimeMs: number; promptId?: string }> = [];
  if (Array.isArray(data?.chapters)) {
    chapters = data.chapters
      .filter((c: any) => c && typeof c === "object" && typeof c.title === "string" && c.title.trim().length > 0)
      .map((c: any) => {
        const item: { title: string; startTimeMs: number; promptId?: string } = {
          title: c.title.trim().substring(0, 200),
          startTimeMs: typeof c.startTimeMs === "number" && c.startTimeMs >= 0 ? Math.floor(c.startTimeMs) : 0,
        };
        if (typeof c.promptId === "string" && c.promptId.trim().length > 0) {
          item.promptId = c.promptId.trim();
        }
        return item;
      });
  }

  const db = admin.firestore();

  // Idempotency check for ACTIVE artifact
  const artifactRef = db.doc(`artifacts/${cleanDraftId}`);
  const artifactDocPre = await artifactRef.get();
  if (artifactDocPre.exists && artifactDocPre.data()?.status === "ACTIVE") {
    const primaryResRef = db.doc(`users/${uid}/private/published_artifacts/draft_reservations/${cleanDraftId}`);
    const legacyResRef = db.doc(`users/${uid}/private/published_artifacts/artifacts/${cleanDraftId}`);
    const [pSnap, lSnap] = await Promise.all([primaryResRef.get(), legacyResRef.get()]);
    if (!pSnap.exists && !lSnap.exists && artifactDocPre.data()?.userId !== uid) {
      throw new functions.https.HttpsError("permission-denied", "No publication reservation found for this user.");
    }
    return { status: "SUCCESS", artifactId: cleanDraftId };
  }

  // Publishing Enabled Gate
  const publishingEnabled = await checkPublishingEnabled(db);
  if (!publishingEnabled) {
    logger.warn(`[FINALIZE_PUBLISH] Blocked finalizePublish for draft ${cleanDraftId} under user ${uid} because publishing is paused.`);
    throw new functions.https.HttpsError("unavailable", "Publishing is currently paused.");
  }

  const { bucket, bucketName } = resolveStorageBucket();

  // Phase 1: Preflight Storage & Reservation Inspection (Outside Tx)
  const destPath = `artifacts/${cleanDraftId}.m4a`;
  let stagingPath = `staging/${uid}/${cleanDraftId}/audio.aac`;
  let audioFile = bucket.file(stagingPath);
  let [audioExists] = await audioFile.exists();

  if (!audioExists) {
    stagingPath = destPath;
    audioFile = bucket.file(stagingPath);
    [audioExists] = await audioFile.exists();
  }

  if (!audioExists) {
    throw new functions.https.HttpsError("not-found", "Audio object missing from Storage.");
  }

  const [audioMetadata] = await audioFile.getMetadata();
  const fileSize = parseInt(audioMetadata.size as string, 10) || 0;
  if (fileSize <= 0) {
    throw new functions.https.HttpsError("invalid-argument", "Audio object in Storage is empty.");
  }
  if (fileSize > 50 * 1024 * 1024) {
    throw new functions.https.HttpsError("invalid-argument", "Audio object exceeds 50MB size ceiling.");
  }

  const stagingSourceGeneration = String(audioMetadata.generation || "0");

  const primaryResRef = db.doc(`users/${uid}/private/published_artifacts/draft_reservations/${cleanDraftId}`);
  const legacyResRef = db.doc(`users/${uid}/private/published_artifacts/artifacts/${cleanDraftId}`);

  const [primaryResSnap, legacyResSnap] = await Promise.all([
    primaryResRef.get(),
    legacyResRef.get(),
  ]);
  const resSnap = primaryResSnap.exists ? primaryResSnap : legacyResSnap;

  if (!resSnap.exists) {
    throw new functions.https.HttpsError("permission-denied", "No publication reservation found for this user.");
  }

  const preReservationData = resSnap.data() || {};
  if (preReservationData.status === "PUBLISHED") {
    return { status: "SUCCESS", artifactId: cleanDraftId };
  }
  if (preReservationData.status === "EXPIRED" || preReservationData.status === "PROMOTION_ABORTED") {
    throw new functions.https.HttpsError("failed-precondition", "Reservation is expired or aborted.");
  }
  if (preReservationData.expiresAt) {
    const expMs = typeof preReservationData.expiresAt.toMillis === "function"
      ? preReservationData.expiresAt.toMillis()
      : Number(preReservationData.expiresAt);
    if (expMs > 0 && Date.now() > expMs) {
      throw new functions.https.HttpsError("failed-precondition", "Publication reservation has expired.");
    }
  }

  // Verify Approved Snapshot & Transcript in Preflight (Before Tx 1)
  const approvedTitle = preReservationData.approvedTitle;
  const approvedEmotions = preReservationData.approvedEmotions;
  const expectedDigest = preReservationData.metadataDigest;

  const isModernReservation = Boolean(
    expectedDigest || approvedTitle !== undefined || approvedEmotions !== undefined || preReservationData.transcriptDigest !== undefined
  );

  if (isModernReservation) {
    if (!expectedDigest || typeof approvedTitle !== "string" || !Array.isArray(approvedEmotions)) {
      throw new functions.https.HttpsError("failed-precondition", "Publication reservation missing approved metadata snapshot or is stale.");
    }
    const computedFinalizeDigest = computeMetadataDigest(title, emotions);
    if (computedFinalizeDigest !== expectedDigest) {
      if (title.trim() !== approvedTitle.trim()) {
        throw new functions.https.HttpsError("failed-precondition", "Publication title does not match approved reservation snapshot.");
      }
      throw new functions.https.HttpsError("failed-precondition", "Publication emotions do not match approved reservation snapshot.");
    }
    if (primaryEmotion !== approvedEmotions[0]) {
      throw new functions.https.HttpsError("failed-precondition", "Publication primary emotion does not match approved reservation snapshot.");
    }
  }

  // Inspect Transcript in Storage
  let serverTranscriptUrl: string | null = null;
  const transcriptPath = `transcripts/${cleanDraftId}.json`;
  const transcriptFile = bucket.file(transcriptPath);
  const [transcriptExists] = await transcriptFile.exists();

  const expectedTranscriptDigest = typeof preReservationData.transcriptDigest === "string" && preReservationData.transcriptDigest.trim().length > 0
    ? preReservationData.transcriptDigest.trim()
    : null;

  if (expectedTranscriptDigest) {
    if (!transcriptExists) {
      throw new functions.https.HttpsError("failed-precondition", "Approved transcript missing from Storage.");
    }
    const [tMetadata] = await transcriptFile.getMetadata();
    const tSize = parseInt(tMetadata.size as string, 10) || 0;
    if (tSize <= 0 || tSize > 5 * 1024 * 1024) {
      throw new functions.https.HttpsError("invalid-argument", "Transcript object exceeds 5MB size limit.");
    }

    let rawText = "";
    try {
      const [tBuffer] = await transcriptFile.download();
      rawText = tBuffer.toString("utf8");
    } catch (err: any) {
      throw new functions.https.HttpsError("internal", "Failed to retrieve transcript from Storage.");
    }

    let parsedSegments: any;
    try {
      parsedSegments = JSON.parse(rawText);
    } catch (err) {
      throw new functions.https.HttpsError("invalid-argument", "Malformed transcript JSON in Storage.");
    }

    if (!Array.isArray(parsedSegments)) {
      throw new functions.https.HttpsError("invalid-argument", "Transcript content must be an array of segments.");
    }

    for (const seg of parsedSegments) {
      if (!seg || typeof seg !== "object" || typeof seg.text !== "string") {
        throw new functions.https.HttpsError("invalid-argument", "Malformed segment in transcript JSON.");
      }
    }

    const calculatedTranscriptDigest = computeTranscriptDigest(parsedSegments);
    if (calculatedTranscriptDigest !== expectedTranscriptDigest) {
      throw new functions.https.HttpsError("failed-precondition", "Transcript digest does not match approved reservation snapshot.");
    }

    const tDownloadToken = tMetadata.metadata?.firebaseStorageDownloadTokens;
    const encodedTranscriptPath = encodeURIComponent(transcriptPath);
    serverTranscriptUrl = tDownloadToken ?
      `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/${encodedTranscriptPath}?alt=media&token=${tDownloadToken}` :
      `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/${encodedTranscriptPath}?alt=media`;
  } else {
    if (transcriptExists) {
      throw new functions.https.HttpsError("failed-precondition", "Unapproved transcript uploaded to Storage.");
    }
    serverTranscriptUrl = null;
  }

  // Phase 2: Transaction 1 — Lock & Promotion Intent (Inside Firestore Tx)
  try {
    await db.runTransaction(async (transaction) => {
      const tombstoneRef = db.doc(`deleted_users/${uid}`);
      const settingsRef = db.doc(`users/${uid}/private/settings`);
      const nonceRef = verifiedNonce ? db.doc(`users/${uid}/nonces/${verifiedNonce}`) : null;

      // READS FIRST
      const tombstoneSnap = await transaction.get(tombstoneRef);
      const settingsSnap = await transaction.get(settingsRef);
      const nonceSnap = nonceRef ? await transaction.get(nonceRef) : null;
      const resDocPrimary = await transaction.get(primaryResRef);
      const resDocLegacy = await transaction.get(legacyResRef);

      // Tombstone Check
      if (tombstoneSnap.exists) {
        throw new functions.https.HttpsError("permission-denied", "User account deleted or deletion in progress.");
      }

      // Active Session Check
      if (!settingsSnap.exists) {
        throw new functions.https.HttpsError("permission-denied", "Active session settings document not found.");
      }
      const settingsData = settingsSnap.data() || {};
      const activeSessionId = settingsData.activeSessionId;
      const tokenActiveSessionId = context.auth?.token?.activeSessionId || null;
      if (!activeSessionId || (tokenActiveSessionId && activeSessionId !== tokenActiveSessionId)) {
        throw new functions.https.HttpsError("permission-denied", "Session revoked or active session mismatch.");
      }

      // Recovery Freeze Check inside Tx 1
      if (settingsData.recoveryFreezeUntil) {
        let freezeUntilMs = 0;
        if (typeof settingsData.recoveryFreezeUntil.toMillis === "function") {
          freezeUntilMs = settingsData.recoveryFreezeUntil.toMillis();
        } else {
          freezeUntilMs = Number(settingsData.recoveryFreezeUntil);
        }
        if (isNaN(freezeUntilMs) || freezeUntilMs <= 0 || freezeUntilMs > Date.now()) {
          throw new functions.https.HttpsError("permission-denied", "Publication or engagement frozen due to recent account recovery.");
        }
      }

      const activeDeviceKeyId = settingsData.activeDeviceKeyId;
      if (
        !activeDeviceKeyId ||
        typeof activeDeviceKeyId !== "string" ||
        activeDeviceKeyId.trim().length === 0 ||
        !verifiedDeviceKeyId ||
        verifiedDeviceKeyId !== activeDeviceKeyId
      ) {
        throw new functions.https.HttpsError(
          "permission-denied",
          "Device key missing, revoked, or device key mismatch."
        );
      }

      // Nonce Check
      if (nonceSnap && nonceSnap.exists) {
        const existingNonce = nonceSnap.data();
        if (existingNonce?.draftId !== cleanDraftId || existingNonce?.operation !== "FINALIZE_PUBLISH") {
          throw new functions.https.HttpsError("already-exists", "Nonce has already been consumed (replay attack detected).");
        }
      }

      // WRITES AFTER ALL READS
      if (nonceRef && (!nonceSnap || !nonceSnap.exists)) {
        transaction.set(nonceRef, {
          uid,
          consumedAt: FieldValue.serverTimestamp(),
          operation: "FINALIZE_PUBLISH",
          draftId: cleanDraftId,
        });
      }

      const curResData = resDocPrimary.exists ? resDocPrimary.data() : (resDocLegacy.exists ? resDocLegacy.data() : null);

      if (!curResData) {
        throw new functions.https.HttpsError("permission-denied", "No publication reservation found for this user.");
      }

      if (curResData.status === "PUBLISHED") {
        return;
      }

      if (curResData.status === "PROMOTING") {
        if (curResData.stagingSourceGeneration && curResData.stagingSourceGeneration === stagingSourceGeneration) {
          return; // Valid retry
        }
      } else if (curResData.status !== "RESERVED" && curResData.status !== undefined) {
        throw new functions.https.HttpsError("failed-precondition", `Reservation status '${curResData.status}' is not eligible for finalization.`);
      }

      const intentData = {
        status: "PROMOTING",
        promotionStartedAt: FieldValue.serverTimestamp(),
        stagingSourceGeneration,
        artifactId: cleanDraftId,
        activeSessionId,
        updatedAt: FieldValue.serverTimestamp(),
      };

      if (stagingPath !== destPath) {
        transaction.set(primaryResRef, intentData, { merge: true });
        if (resDocLegacy.exists) {
          transaction.set(legacyResRef, intentData, { merge: true });
        }
      }
    });
  } catch (tx1Err) {
    if (isHttpsError(tx1Err)) throw toHttpsError(tx1Err);
    logger.error(`[FINALIZE_PUBLISH_TX1_ERROR] Draft ${cleanDraftId}:`, tx1Err);
    throw new functions.https.HttpsError("internal", "Failed to lock reservation for publication intent.");
  }

  // Phase 3: External GCS Promotion (Outside Firestore Tx)
  if (stagingPath !== destPath) {
    const destFile = bucket.file(destPath);
    const [destExists] = await destFile.exists();

    if (!destExists) {
      try {
        await audioFile.copy(destFile, {
          preconditions: {
            ifSourceGenerationMatch: Number(stagingSourceGeneration),
            ifGenerationMatch: 0,
          },
        });
      } catch (copyErr: any) {
        if (copyErr?.code === 409 || copyErr?.code === 412) {
          const [checkDestExists] = await destFile.exists();
          if (!checkDestExists) {
            await compensatePublicationFailure(db, uid, cleanDraftId, "PROMOTION_FAILED", copyErr?.message);
            throw new functions.https.HttpsError("already-exists", "Destination object conflict during promotion.");
          }
        } else {
          await compensatePublicationFailure(db, uid, cleanDraftId, "PROMOTION_FAILED", copyErr?.message);
          throw new functions.https.HttpsError("internal", "GCS promotion copy failed.");
        }
      }
    }
  }

  // Derive Server Audio URL with guaranteed Firebase Storage download token
  const destAudioFile = bucket.file(destPath);
  let [destAudioMetadata] = await destAudioFile.getMetadata();
  const existingCustomMetadata = destAudioMetadata.metadata || {};
  let audioDownloadToken = existingCustomMetadata.firebaseStorageDownloadTokens;

  if (typeof audioDownloadToken !== "string" || audioDownloadToken.trim().length === 0) {
    audioDownloadToken = crypto.randomUUID();
    const updatedCustomMetadata = {
      ...existingCustomMetadata,
      firebaseStorageDownloadTokens: audioDownloadToken,
    };

    try {
      await destAudioFile.setMetadata({
        metadata: updatedCustomMetadata,
      });
    } catch (metaErr: any) {
      logger.error(`[FINALIZE_PUBLISH] Failed to set firebaseStorageDownloadTokens metadata on destination audio object ${destPath}:`, metaErr);
      await compensatePublicationFailure(db, uid, cleanDraftId, "PROMOTION_FAILED", metaErr?.message);
      throw new functions.https.HttpsError("internal", "Failed to persist audio download token metadata.");
    }

    try {
      [destAudioMetadata] = await destAudioFile.getMetadata();
    } catch (metaReadErr: any) {
      logger.error(`[FINALIZE_PUBLISH] Failed to re-read metadata on destination audio object ${destPath}:`, metaReadErr);
      await compensatePublicationFailure(db, uid, cleanDraftId, "PROMOTION_FAILED", metaReadErr?.message);
      throw new functions.https.HttpsError("internal", "Failed to verify audio download token metadata.");
    }

    const verifiedToken = destAudioMetadata.metadata?.firebaseStorageDownloadTokens;
    if (!verifiedToken || verifiedToken !== audioDownloadToken) {
      logger.error(`[FINALIZE_PUBLISH] Failed to verify firebaseStorageDownloadTokens metadata on destination audio object ${destPath}`);
      await compensatePublicationFailure(db, uid, cleanDraftId, "PROMOTION_FAILED", "Download token verification mismatch");
      throw new functions.https.HttpsError("internal", "Failed to verify audio download token metadata.");
    }
  } else {
    audioDownloadToken = audioDownloadToken.trim();
  }

  const encodedAudioPath = encodeURIComponent(destPath);
  const serverAudioUrl = `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/${encodedAudioPath}?alt=media&token=${audioDownloadToken}`;

  // Phase 4: Transaction 2 — Publication Commit (Inside Firestore Tx)
  try {
    return await db.runTransaction(async (transaction) => {
      const tombstoneRef = db.doc(`deleted_users/${uid}`);
      const settingsRef = db.doc(`users/${uid}/private/settings`);
      const artifactRef = db.doc(`artifacts/${cleanDraftId}`);

      // READS FIRST
      const tombstoneSnap = await transaction.get(tombstoneRef);
      const settingsSnap = await transaction.get(settingsRef);
      const resDocPrimary = await transaction.get(primaryResRef);
      const resDocLegacy = await transaction.get(legacyResRef);
      const artifactDoc = await transaction.get(artifactRef);

      // Tombstone Check
      if (tombstoneSnap.exists) {
        throw new functions.https.HttpsError("permission-denied", "User account deleted or deletion in progress.");
      }

      // Active Session Check
      if (!settingsSnap.exists) {
        throw new functions.https.HttpsError("permission-denied", "Active session settings document not found.");
      }
      const settingsData = settingsSnap.data() || {};
      const activeSessionId = settingsData.activeSessionId;
      const tokenActiveSessionId = context.auth?.token?.activeSessionId || null;
      if (!activeSessionId || (tokenActiveSessionId && activeSessionId !== tokenActiveSessionId)) {
        throw new functions.https.HttpsError("permission-denied", "Session revoked or active session mismatch.");
      }

      // Recovery Freeze Check inside Tx 2
      if (settingsData.recoveryFreezeUntil) {
        let freezeUntilMs = 0;
        if (typeof settingsData.recoveryFreezeUntil.toMillis === "function") {
          freezeUntilMs = settingsData.recoveryFreezeUntil.toMillis();
        } else {
          freezeUntilMs = Number(settingsData.recoveryFreezeUntil);
        }
        if (isNaN(freezeUntilMs) || freezeUntilMs <= 0 || freezeUntilMs > Date.now()) {
          throw new functions.https.HttpsError("permission-denied", "Publication or engagement frozen due to recent account recovery.");
        }
      }

      const activeDeviceKeyId = settingsData.activeDeviceKeyId;
      if (
        !activeDeviceKeyId ||
        typeof activeDeviceKeyId !== "string" ||
        activeDeviceKeyId.trim().length === 0 ||
        !verifiedDeviceKeyId ||
        verifiedDeviceKeyId !== activeDeviceKeyId
      ) {
        throw new functions.https.HttpsError(
          "permission-denied",
          "Device key missing, revoked, or device key mismatch."
        );
      }

      const reservationDocData = {
        ...preReservationData,
        ...(resDocLegacy.exists ? resDocLegacy.data() : {}),
        ...(resDocPrimary.exists ? resDocPrimary.data() : {}),
      };

      if (!reservationDocData) {
        throw new functions.https.HttpsError("permission-denied", "No publication reservation found for this user.");
      }

      const episodeNumber = reservationDocData.episodeNumber;
      if (typeof episodeNumber !== "number" || isNaN(episodeNumber) || episodeNumber <= 0) {
        throw new functions.https.HttpsError("failed-precondition", "Reservation document missing authoritative episodeNumber.");
      }

      if (artifactDoc.exists) {
        const existingData = artifactDoc.data() || {};
        if (existingData.status === "ACTIVE") {
          return { status: "SUCCESS", artifactId: cleanDraftId };
        } else {
          throw new functions.https.HttpsError("failed-precondition", `Artifact ${cleanDraftId} exists in non-active state (${existingData.status}).`);
        }
      }

      if (
        reservationDocData.status !== undefined &&
        reservationDocData.status !== "PROMOTING" &&
        reservationDocData.status !== "RESERVED"
      ) {
        throw new functions.https.HttpsError(
          "failed-precondition",
          `Reservation status '${reservationDocData.status}' is not eligible for publication commit.`
        );
      }

      // Metadata Approval Snapshot Verification
      const approvedTitle = reservationDocData.approvedTitle;
      const approvedEmotions = reservationDocData.approvedEmotions;
      const expectedDigest = reservationDocData.metadataDigest;

      const isModernReservation = Boolean(
        expectedDigest || approvedTitle !== undefined || approvedEmotions !== undefined || reservationDocData.transcriptDigest !== undefined
      );

      if (isModernReservation) {
        if (!expectedDigest || typeof approvedTitle !== "string" || !Array.isArray(approvedEmotions)) {
          throw new functions.https.HttpsError("failed-precondition", "Publication reservation missing approved metadata snapshot or is stale.");
        }
        const computedFinalizeDigest = computeMetadataDigest(title, emotions);
        if (computedFinalizeDigest !== expectedDigest) {
          if (title.trim() !== approvedTitle.trim()) {
            throw new functions.https.HttpsError("failed-precondition", "Publication title does not match approved reservation snapshot.");
          }
          throw new functions.https.HttpsError("failed-precondition", "Publication emotions do not match approved reservation snapshot.");
        }
        if (primaryEmotion !== approvedEmotions[0]) {
          throw new functions.https.HttpsError("failed-precondition", "Publication primary emotion does not match approved reservation snapshot.");
        }
      } else {
        if (serverTranscriptUrl !== null) {
          throw new functions.https.HttpsError("failed-precondition", "Transcript publishing is prohibited for legacy reservations.");
        }
        if (primaryEmotion !== emotions[0]) {
          throw new functions.https.HttpsError("failed-precondition", `Primary emotion mismatch. Expected '${emotions[0]}', got '${primaryEmotion}'.`);
        }
      }

      const userDoc = await transaction.get(db.doc(`users/${uid}`));
      if (!userDoc.exists) {
        throw new functions.https.HttpsError("not-found", "User profile does not exist.");
      }
      const userData = userDoc.data() || {};
      if (
        !userData.anonymousId || typeof userData.anonymousId !== "string" || userData.anonymousId.trim().length === 0 ||
        !userData.anonymousName || typeof userData.anonymousName !== "string" || userData.anonymousName.trim().length === 0
      ) {
        throw new functions.https.HttpsError("failed-precondition", "User profile has incomplete anonymous identity.");
      }

      const identityResetVersion = typeof userData.identityMetadata?.identityResetVersion === "number"
        ? userData.identityMetadata.identityResetVersion
        : 0;

      const publicArtifactPayload = {
        id: cleanDraftId,
        userId: uid,
        author: {
          anonymousId: userData.anonymousId.trim(),
          name: userData.anonymousName.trim(),
          sigil: userData.anonymousSigil || "",
          sigilSeed: userData.sigilSeed || "",
          sigilColor: userData.sigilColor || "#FFD700",
          sigilConfig: userData.sigilConfig || {},
        },
        audioUrl: serverAudioUrl,
        ...(serverTranscriptUrl ? { transcriptUrl: serverTranscriptUrl } : {}),
        episodeNumber,
        title: title.trim(),
        description,
        emotion: primaryEmotion,
        emotions,
        emotionTag: primaryEmotion,
        durationMs,
        amplitudeData,
        chapters,
        conversationMetadata: {
          primaryStyle,
          isAIGenerated: true,
        },
        reactionVisibility,
        status: "ACTIVE",
        activeSessionId,
        isPublic,
        isDraft: false,
        identityVersion: identityResetVersion,
        identityPropagationVersion: identityResetVersion,
        playCount: 0,
        reactionCount: 0,
        commentCount: 0,
        reportCount: 0,
        moderation: {
          status: "SAFE",
          updatedAt: FieldValue.serverTimestamp(),
        },
        createdAt: FieldValue.serverTimestamp(),
      };

      transaction.set(artifactRef, publicArtifactPayload, { merge: false });

      const pubUpdate = {
        status: "PUBLISHED",
        publishedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (resDocPrimary.exists) {
        transaction.set(primaryResRef, pubUpdate, { merge: true });
      }
      if (resDocLegacy.exists && primaryResRef.path !== legacyResRef.path) {
        transaction.set(legacyResRef, pubUpdate, { merge: true });
      }
      if (!resDocPrimary.exists && !resDocLegacy.exists) {
        transaction.set(primaryResRef, pubUpdate, { merge: true });
      }

      // Phase 5: Async Cleanup Staging Object
      if (stagingPath !== destPath) {
        try {
          audioFile.delete({ preconditions: { ifGenerationMatch: Number(stagingSourceGeneration) } }).catch(() => {});
        } catch (_ignore) {}
      }

      logger.info(`[FINALIZE_PUBLISH] Artifact ${cleanDraftId} successfully published!`);
      return { status: "SUCCESS", artifactId: cleanDraftId };
    });
  } catch (tx2Err) {
    let destGen: string | undefined;
    try {
      const destAudioFile = bucket.file(destPath);
      const [destAudioMetadata] = await destAudioFile.getMetadata().catch(() => [null]);
      if (destAudioMetadata?.generation) {
        destGen = String(destAudioMetadata.generation);
      }
    } catch (_) {}

    await compensatePublicationFailure(db, uid, cleanDraftId, "PROMOTION_FAILED", (tx2Err as any)?.message, {
      destinationPath: destPath,
      destinationGeneration: destGen,
    });
    logger.error(`[FINALIZE_PUBLISH_TX2_ERROR] Draft ${cleanDraftId}:`, tx2Err);
    if (isHttpsError(tx2Err)) throw toHttpsError(tx2Err);
    throw new functions.https.HttpsError("internal", "An error occurred during publication commit.");
  }
});

/**
 * Executes a separate committed compensation transaction for a failed publication saga.
 */
export async function compensatePublicationFailure(
  db: admin.firestore.Firestore,
  uid: string,
  draftId: string,
  targetStatus: "PROMOTION_FAILED" | "PROMOTION_ABORTED",
  reason?: string,
  destinationDetails?: { destinationPath?: string; destinationGeneration?: string }
): Promise<void> {
  try {
    await db.runTransaction(async (transaction) => {
      const primaryRef = db.doc(`users/${uid}/private/published_artifacts/draft_reservations/${draftId}`);
      const legacyRef = db.doc(`users/${uid}/private/published_artifacts/artifacts/${draftId}`);

      const updateData: any = {
        status: targetStatus,
        lastError: reason || "Saga step failed",
        updatedAt: FieldValue.serverTimestamp(),
      };

      if (destinationDetails?.destinationPath) {
        updateData.destinationPath = destinationDetails.destinationPath;
      }
      if (destinationDetails?.destinationGeneration) {
        updateData.destinationGeneration = destinationDetails.destinationGeneration;
      }

      transaction.set(primaryRef, updateData, { merge: true });
      transaction.set(legacyRef, updateData, { merge: true });
    });
  } catch (err) {
    logger.error(`[COMPENSATE_PUBLICATION_FAILED] UID=${uid} Draft=${draftId}:`, err);
  }
}

/**
 * Authoritatively retrieves public Resonators (followers) or Following list
 * for a target persona without exposing private UIDs or private social graphs.
 */
export const getPublicResonators = functions
  .runWith({
    timeoutSeconds: 30,
    memory: "256MB",
    enforceAppCheck: true,
  })
  .https.onCall(async (data: any, context: functions.https.CallableContext) => {
    // 1. Authentication Check
    if (!context.auth) {
      throw new functions.https.HttpsError("unauthenticated", "Authentication required.");
    }

    // 2. App Check Enforcement
    assertAppCheck(context);

    // 3. Input Validation
    const targetPersonaId = data?.targetPersonaId;
    let type = data?.type;
    const limit = Math.min(Math.max(parseInt(data?.limit) || 20, 1), 50);
    const pageToken = data?.pageToken;

    if (!targetPersonaId || typeof targetPersonaId !== "string" || targetPersonaId.trim().length === 0) {
      throw new functions.https.HttpsError("invalid-argument", "Valid targetPersonaId is required.");
    }

    const cleanTargetPersonaId = targetPersonaId.trim();

    if (type === "resonance_in") type = "in";
    if (type === "resonance_out") type = "out";

    if (type !== "in" && type !== "out") {
      throw new functions.https.HttpsError("invalid-argument", "Type must be 'in' or 'out'.");
    }

    const db = admin.firestore();

    try {
      // 4. Resolve Target UID via persona_mapping (Private Server Lookup)
      const mappingDoc = await db.collection("persona_mapping").doc(cleanTargetPersonaId).get();
      let targetUid = mappingDoc.data()?.userId;

      if (!targetUid) {
        const userQuery = await db.collection("users").where("anonymousId", "==", cleanTargetPersonaId).limit(1).get();
        if (userQuery.empty) {
          return {
            users: [],
            nextPageToken: null,
            hasMore: false,
          };
        }
        targetUid = userQuery.docs[0].id;
      }

      // 5. Query Primary Social Graph under target user's private collection
      const collectionName = type === "in" ? "resonance_in" : "resonance_out";
      let query: admin.firestore.Query = db.collection("users").doc(targetUid).collection(collectionName)
        .orderBy("createdAt", "desc")
        .limit(limit);

      if (pageToken && typeof pageToken === "string" && pageToken.trim().length > 0) {
        try {
          const decoded = Buffer.from(pageToken, "base64").toString("utf8");
          const cursor = JSON.parse(decoded);
          if (cursor.createdAtMs && cursor.docId) {
            const cursorTimestamp = admin.firestore.Timestamp.fromMillis(cursor.createdAtMs);
            query = query.startAfter(cursorTimestamp, cursor.docId);
          }
        } catch (e) {
          logger.warn(`[GET_PUBLIC_RESONATORS] Invalid pageToken supplied for ${cleanTargetPersonaId}: ${e}`);
        }
      }

      const snapshot = await query.get();
      if (snapshot.empty) {
        return {
          users: [],
          nextPageToken: null,
          hasMore: false,
        };
      }

      // 6. Extract Persona IDs (Document IDs in resonance_in/out are persona IDs)
      const personaIds = snapshot.docs.map((doc) => doc.id);

      // 7. Batch Fetch Public Profiles (Admin SDK db.getAll)
      const profileRefs = personaIds.map((pId) => db.collection("profiles").doc(pId));
      const profileSnaps = await db.getAll(...profileRefs);

      // 8. Build Sanitized User Payloads
      const profileMap = new Map<string, any>();
      profileSnaps.forEach((pSnap) => {
        if (pSnap.exists) {
          const pData = pSnap.data();
          if (pData) {
            profileMap.set(pSnap.id, {
              id: pSnap.id,
              anonymousId: pSnap.id,
              anonymousName: pData.name || "quiet presence",
              anonymousSigil: pData.sigil || "",
              sigilSeed: pData.sigilSeed || "",
              sigilColor: pData.sigilColor || "#FFD700",
              artifactsCount: pData.artifactsCount || 0,
              resonanceInCount: pData.resonanceInCount || 0,
              followersCount: pData.followersCount || 0,
              avatarConfig: resolveAvatarConfiguration(pData.avatarConfig),
            });
          }
        }
      });

      const orderedUsers = personaIds.map((id) => profileMap.get(id)).filter(Boolean);

      // 9. Generate Opaque Cursor for Next Page
      let nextPageToken: string | null = null;
      const hasMore = snapshot.docs.length === limit;

      if (hasMore && snapshot.docs.length > 0) {
        const lastDoc = snapshot.docs[snapshot.docs.length - 1];
        const createdAt = lastDoc.data()?.createdAt;
        const createdAtMs = createdAt && createdAt.toMillis ? createdAt.toMillis() : Date.now();
        const cursorData = {
          createdAtMs: createdAtMs,
          docId: lastDoc.id,
        };
        nextPageToken = Buffer.from(JSON.stringify(cursorData)).toString("base64");
      }

      logger.info(`GET_PUBLIC_RESONATORS_SUCCESS | TargetPersona=${cleanTargetPersonaId} | Type=${type} | Count=${orderedUsers.length}`);

      return {
        users: orderedUsers,
        nextPageToken: nextPageToken,
        hasMore: hasMore,
      };
    } catch (error) {
      if (error instanceof functions.https.HttpsError) {
        throw error;
      }
      logger.error(`[GET_PUBLIC_RESONATORS] Error fetching ${type} for ${cleanTargetPersonaId}:`, error);
      throw new functions.https.HttpsError("internal", "An error occurred while retrieving resonators.");
    }
  });

/**
 * Authoritatively deletes an Artifact.
 * Performs zero-trust server-side ownership resolution across all Artifact generations
 * (modern, legacy, identity-reset) and marks status as DELETED via Admin SDK,
 * triggering onArtifactCleanupTrigger for cascading physical purge.
 */
export const deleteArtifact = functions
  .runWith({
    timeoutSeconds: 30,
    memory: "256MB",
    enforceAppCheck: true,
  })
  .https.onCall(async (data: any, context: functions.https.CallableContext) => {
    assertAppCheck(context);
    await assertActiveSession(context);
    const callerUid = context.auth!.uid;

    // 2. Input Validation (Ignore client-supplied userId or ownership info)
    const artifactId = data?.artifactId;
    if (!artifactId || typeof artifactId !== "string" || artifactId.trim().length === 0) {
      throw new functions.https.HttpsError("invalid-argument", "Valid artifactId is required.");
    }
    const cleanArtifactId = artifactId.trim();

    const db = admin.firestore();

    try {
      // Fetch Admin Status
      const adminSnap = await db.collection("users").doc(callerUid).collection("private").doc("settings").get();
      const isAdmin = adminSnap.exists && adminSnap.data()?.isAdmin === true;

      // 3. Fetch Artifact Document
      const artifactRef = db.collection("artifacts").doc(cleanArtifactId);
      const artifactSnap = await artifactRef.get();

      // Missing Document Handling: Ownership cannot be established from missing document itself.
      if (!artifactSnap.exists) {
        // Check authoritative migration_audit binding
        const auditSnap = await db.collection("migration_audit").doc(`artifacts_${cleanArtifactId}`).get();
        if (auditSnap.exists) {
          const originalUid = auditSnap.data()?.originalUid || auditSnap.data()?.userId;
          if (originalUid && typeof originalUid === "string" && originalUid.trim() === callerUid) {
            return { status: "SUCCESS", message: "Artifact already deleted.", artifactId: cleanArtifactId };
          }
        }
        if (isAdmin) {
          return { status: "SUCCESS", message: "Artifact already deleted.", artifactId: cleanArtifactId };
        }
        logger.warn(`DELETE_ARTIFACT_MISSING_DOC_UNVERIFIED | ArtifactID=${cleanArtifactId} | Caller=${callerUid}`);
        throw new functions.https.HttpsError("permission-denied", "Unauthorized: You do not own this reflection.");
      }

      const artifactData = artifactSnap.data() || {};

      // 4. Server-Side Ownership Resolution
      let resolvedOwnerUid: string | null = null;

      // Step A: Check canonical userId on artifact document
      if (typeof artifactData.userId === "string" && artifactData.userId.trim().length > 0) {
        resolvedOwnerUid = artifactData.userId.trim();
      } else if (artifactData.author?.anonymousId && typeof artifactData.author.anonymousId === "string") {
        // Step B: Resolve via persona_mapping
        const authorAnonId = artifactData.author.anonymousId.trim();
        const mappingSnap = await db.collection("persona_mapping").doc(authorAnonId).get();
        if (mappingSnap.exists && mappingSnap.data()?.userId) {
          resolvedOwnerUid = mappingSnap.data()?.userId;
        } else {
          // Step C: Check identity_history under caller's private user record
          const historySnap = await db
            .collection("users")
            .doc(callerUid)
            .collection("private")
            .doc("identity_history")
            .collection("personas")
            .doc(authorAnonId)
            .get();
          if (historySnap.exists) {
            resolvedOwnerUid = callerUid;
          } else {
            // Check migration_audit
            const auditSnap = await db.collection("migration_audit").doc(`artifacts_${cleanArtifactId}`).get();
            if (auditSnap.exists) {
              const originalUid = auditSnap.data()?.originalUid || auditSnap.data()?.userId;
              if (originalUid && typeof originalUid === "string") {
                resolvedOwnerUid = originalUid;
              }
            }
          }
        }
      }

      // Conflict Check: If canonical userId exists on document, it is strictly authoritative.
      // If canonical userId is present and differs from callerUid, even if caller claims persona mapping, fail safely.
      if (artifactData.userId && typeof artifactData.userId === "string" && artifactData.userId.trim().length > 0) {
        if (artifactData.userId.trim() !== callerUid && !isAdmin) {
          logger.warn(`DELETE_ARTIFACT_UNAUTHORIZED_CONFLICT | ArtifactID=${cleanArtifactId} | DocumentUserId=${artifactData.userId} | Caller=${callerUid}`);
          throw new functions.https.HttpsError("permission-denied", "Unauthorized: You do not own this reflection.");
        }
      }

      // Final Authorization Verification
      if ((!resolvedOwnerUid || resolvedOwnerUid !== callerUid) && !isAdmin) {
        logger.warn(`DELETE_ARTIFACT_UNAUTHORIZED | ArtifactID=${cleanArtifactId} | ResolvedOwner=${resolvedOwnerUid} | Caller=${callerUid}`);
        throw new functions.https.HttpsError("permission-denied", "Unauthorized: You do not own this reflection.");
      }

      // 5. Check Idempotency AFTER Authorization Verification
      if (artifactData.status === "DELETED") {
        logger.info(`DELETE_ARTIFACT_ALREADY_DELETED_OWNER_CONFIRMED | ArtifactID=${cleanArtifactId} | Caller=${callerUid}`);
        return { status: "SUCCESS", message: "Artifact already deleted.", artifactId: cleanArtifactId };
      }

      // 6. Soft Delete Execution via Admin SDK (Triggers onArtifactCleanupTrigger)
      await artifactRef.update({
        status: "DELETED",
        isPublic: false,
        deletedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      logger.info(`DELETE_ARTIFACT_SUCCESS | ArtifactID=${cleanArtifactId} | ResolvedOwner=${resolvedOwnerUid} | Caller=${callerUid} | IsAdmin=${isAdmin}`);

      return { status: "SUCCESS", artifactId: cleanArtifactId };
    } catch (error) {
      if (error instanceof functions.https.HttpsError) {
        throw error;
      }
      logger.error(`DELETE_ARTIFACT_ERROR | ArtifactID=${cleanArtifactId} | Caller=${callerUid}:`, error);
      throw new functions.https.HttpsError("internal", "An error occurred while deleting the artifact.");
    }
  });

/**
 * First Device Claim Callable Function.
 */
export const claimFirstDevice = functions.runWith({ enforceAppCheck: true }).https.onCall(claimFirstDeviceHandler);

/**
 * Device Key Enrollment Callable Function.
 */
export const enrollDevice = functions.runWith({ enforceAppCheck: true }).https.onCall(enrollDeviceHandler);

/**
 * Explicit Session Transfer Callable Function.
 */
export const transferActiveSession = functions.runWith({ enforceAppCheck: true }).https.onCall(transferActiveSessionHandler);

/**
 * Account Recovery Callable Function.
 */
export const recoverActiveSession = functions.runWith({ enforceAppCheck: true }).https.onCall(recoverActiveSessionHandler);

/**
 * Server-Controlled Upload Session Creation Callable Function.
 */
export const createUploadSession = functions.runWith({ enforceAppCheck: true }).https.onCall(createUploadSessionHandler);

/**
 * Upload Session Cancellation Callable Function.
 */
export const cancelUploadSession = functions.runWith({ enforceAppCheck: true }).https.onCall(cancelUploadSessionHandler);

/**
 * Durable Account Deletion Request Callable Function (Phase A).
 */
export const requestAccountDeletion = functions.runWith({ enforceAppCheck: true }).https.onCall(requestAccountDeletionHandler);

/**
 * Authoritatively dispatches critical moderation push notifications to authorized admins.
 * Implements bounded retries, safe FCM token cleanup, and privacy-minimal payloads.
 */
export const CLAIM_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Verifies that a settings document path matches canonical `users/{uid}/private/settings`.
 */
export function isCanonicalAdminSettingsPath(path: string): boolean {
  const parts = path.split("/");
  return (
    parts.length === 4 &&
    parts[0] === "users" &&
    parts[2] === "private" &&
    parts[3] === "settings" &&
    parts[1].trim().length > 0
  );
}

/**
 * Authoritatively dispatches critical moderation push notifications to authorized admins.
 * Implements bounded retries, safe FCM token cleanup, privacy-minimal payloads,
 * atomic claim transactions, canonical path validation, and missing-token recovery.
 */
export async function dispatchAdminAlert(
  db: admin.firestore.Firestore,
  alertId: string,
  alertData?: any
): Promise<void> {
  const alertRef = db.collection("admin_alerts").doc(alertId);
  const claimId = `claim_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

  // 1. Atomic Firestore Transaction to Claim Alert
  const claimResult = await db.runTransaction(async (transaction) => {
    const alertSnap = await transaction.get(alertRef);
    if (!alertSnap.exists) {
      return null;
    }

    const data = alertSnap.data() || {};
    const currentState = data.dispatchState || "PENDING";
    const currentAttempts = typeof data.dispatchAttempts === "number" ? data.dispatchAttempts : 0;

    if (currentAttempts >= 3) {
      if (currentState !== "EXHAUSTED") {
        transaction.update(alertRef, {
          dispatchState: "EXHAUSTED",
          lastAttemptAt: FieldValue.serverTimestamp(),
          failureReason: "MAX_RETRIES_EXCEEDED",
        });
      }
      return null;
    }

    const nowMillis = Date.now();
    let canClaim = false;

    if (["PENDING", "FAILED", "NO_RECIPIENT"].includes(currentState)) {
      canClaim = true;
    } else if (currentState === "CLAIMED") {
      const claimedAt = data.claimedAt;
      let claimedTimeMillis = 0;
      if (claimedAt && typeof claimedAt.toMillis === "function") {
        claimedTimeMillis = claimedAt.toMillis();
      } else if (claimedAt instanceof Date) {
        claimedTimeMillis = claimedAt.getTime();
      } else if (typeof claimedAt === "number") {
        claimedTimeMillis = claimedAt;
      }

      if (claimedTimeMillis > 0 && (nowMillis - claimedTimeMillis) > CLAIM_TIMEOUT_MS) {
        canClaim = true;
        logger.warn(`[ADMIN_ALERT] Recovering abandoned claim | AlertID=${alertId} | StaleClaimId=${data.claimId}`);
      }
    }

    if (!canClaim) {
      return null;
    }

    transaction.update(alertRef, {
      dispatchState: "CLAIMED",
      claimedAt: FieldValue.serverTimestamp(),
      claimId: claimId,
      lastAttemptAt: FieldValue.serverTimestamp(),
    });

    return {
      alertData: data,
      currentAttempts,
      claimId,
    };
  });

  if (!claimResult) {
    return; // Cannot claim: already claimed, exhausted, or not found
  }

  const { currentAttempts } = claimResult;
  const effectiveAlertData = alertData || claimResult.alertData || {};

  // 2. Fetch authorized admin settings (Authoritative & Canonical Path Check)
  const adminSettingsSnap = await db
    .collectionGroup("settings")
    .where("isAdmin", "==", true)
    .get();

  const recipients: { ref: admin.firestore.DocumentReference; token: string }[] = [];
  adminSettingsSnap.forEach((doc) => {
    const data = doc.data();
    if (
      isCanonicalAdminSettingsPath(doc.ref.path) &&
      data &&
      data.isAdmin === true &&
      typeof data.fcmToken === "string" &&
      data.fcmToken.trim().length > 0
    ) {
      recipients.push({ ref: doc.ref, token: data.fcmToken.trim() });
    }
  });

  if (recipients.length === 0) {
    logger.warn(`[ADMIN_ALERT] No valid admin FCM tokens found | AlertID=${alertId}`);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(alertRef);
      if (snap.exists && snap.data()?.claimId === claimId) {
        tx.update(alertRef, {
          dispatchState: "NO_RECIPIENT",
          lastAttemptAt: FieldValue.serverTimestamp(),
          failureReason: "NO_VALID_RECIPIENT_TOKENS",
        });
      }
    });
    return;
  }

  const tokens = recipients.map((r) => r.token);
  // Privacy-Minimal Data-Only Payload (No reporter identity, report text, audio URLs, emails, or auth tokens)
  const payload: admin.messaging.MulticastMessage = {
    tokens: tokens,
    data: {
      alertId: alertId,
      notificationId: alertId,
      reportId: effectiveAlertData.reportId || "",
      artifactId: effectiveAlertData.artifactId || "",
      severity: effectiveAlertData.severity || "CRITICAL",
      type: "CRITICAL_MODERATION_ALERT",
      notificationType: "CRITICAL_MODERATION_ALERT",
      title: "Critical Moderation Alert",
      body: "A critical safety report requires immediate attention.",
      message: "A critical safety report requires immediate attention.",
      channelId: "critical_alerts",
    },
    android: {
      ttl: 6 * 24 * 60 * 60 * 1000, // 6 days in milliseconds (518,400,000 ms)
      priority: "high",
    },
  };

  try {
    const response = await admin.messaging().sendEachForMulticast(payload);
    let successCount = 0;
    const invalidTokenErrorCodes = [
      "messaging/registration-token-not-registered",
      "messaging/invalid-registration-token",
    ];

    const cleanupPromises: Promise<any>[] = [];

    response.responses.forEach((res, index) => {
      if (res.success) {
        successCount++;
      } else if (res.error) {
        const errorCode = res.error.code;
        if (invalidTokenErrorCodes.includes(errorCode) && isCanonicalAdminSettingsPath(recipients[index].ref.path)) {
          logger.warn(
            `[ADMIN_ALERT] Deleting invalid FCM token for admin doc: ${recipients[index].ref.path}`
          );
          cleanupPromises.push(
            recipients[index].ref.update({
              fcmToken: FieldValue.delete(),
            }).catch((err) => {
              logger.error("[ADMIN_ALERT] Failed to delete invalid token", err);
            })
          );
        } else {
          logger.warn(
            `[ADMIN_ALERT] FCM send failed for token (transient) | Code=${errorCode}`
          );
        }
      }
    });

    await Promise.all(cleanupPromises);

    const newAttempts = currentAttempts + 1;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(alertRef);
      if (!snap.exists) return;
      const data = snap.data() || {};
      if (data.claimId === claimId) {
        if (successCount > 0) {
          tx.update(alertRef, {
            dispatchState: "DISPATCHED",
            dispatchAttempts: newAttempts,
            lastAttemptAt: FieldValue.serverTimestamp(),
            dispatchedAt: FieldValue.serverTimestamp(),
          });
          logger.info(`[ADMIN_ALERT] Alert dispatched successfully | AlertID=${alertId} | Successes=${successCount}`);
        } else {
          const nextState = newAttempts >= 3 ? "EXHAUSTED" : "FAILED";
          tx.update(alertRef, {
            dispatchState: nextState,
            dispatchAttempts: newAttempts,
            lastAttemptAt: FieldValue.serverTimestamp(),
            ...(nextState === "EXHAUSTED" ? { failureReason: "FCM_DELIVERY_FAILED_ALL_RECIPIENTS" } : {}),
          });
          logger.warn(`[ADMIN_ALERT] All FCM sends failed | AlertID=${alertId} | Attempts=${newAttempts}`);
        }
      }
    });
  } catch (error: any) {
    logger.error(`[ADMIN_ALERT] Exception during FCM dispatch | AlertID=${alertId}`, error);
    const newAttempts = currentAttempts + 1;
    const nextState = newAttempts >= 3 ? "EXHAUSTED" : "FAILED";
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(alertRef);
      if (!snap.exists) return;
      const data = snap.data() || {};
      if (data.claimId === claimId) {
        tx.update(alertRef, {
          dispatchState: nextState,
          dispatchAttempts: newAttempts,
          lastAttemptAt: FieldValue.serverTimestamp(),
          ...(nextState === "EXHAUSTED" ? { failureReason: "FCM_DISPATCH_EXCEPTION" } : {}),
        });
      }
    });
  }
}

/**
 * Dedicated trigger on creation of a critical admin alert.
 * Uses .onCreate to guarantee single execution per document without re-entrant trigger loops.
 */
export const onAdminAlertCreate = functions.firestore
  .document("admin_alerts/{alertId}")
  .onCreate(async (snapshot, context) => {
    const alertData = snapshot.data();
    if (!alertData || alertData.dispatchState !== "PENDING") {
      return null;
    }
    const alertId = context.params.alertId;
    await dispatchAdminAlert(admin.firestore(), alertId, alertData);
    return null;
  });

/**
 * Scheduled sweep to recover pending, failed, no-recipient, or abandoned admin alerts.
 * Runs every 15 minutes and retries dispatches with bounded attempts (< 3).
 */
export const sweepPendingAdminAlerts = functions.pubsub
  .schedule("every 15 minutes")
  .onRun(async () => {
    const db = admin.firestore();
    const snap = await db
      .collection("admin_alerts")
      .where("dispatchState", "in", ["PENDING", "FAILED", "NO_RECIPIENT", "CLAIMED"])
      .get();

    for (const doc of snap.docs) {
      await dispatchAdminAlert(db, doc.id, doc.data());
    }
    return null;
  });

/**
 * Lists critical admin safety alerts for authorized administrators.
 * Returns minimal privacy-safe metadata, excluding sensitive user or report content.
 */
export const listAdminAlerts = functions.runWith({ enforceAppCheck: true }).https.onCall(
  async (data: any, context: functions.https.CallableContext) => {
    assertAppCheck(context);
    if (!context.auth) {
      throw new functions.https.HttpsError("unauthenticated", "Authentication required.");
    }

    const callerUid = context.auth.uid;
    const db = admin.firestore();

    const adminSettings = await db
      .collection("users")
      .doc(callerUid)
      .collection("private")
      .doc("settings")
      .get();

    if (adminSettings.data()?.isAdmin !== true) {
      logger.warn(`[ADMIN_ALERT_REVIEW] Unauthorized listAdminAlerts attempt | CallerID=${callerUid}`);
      throw new functions.https.HttpsError("permission-denied", "Unauthorized: Admin access required.");
    }

    const includeAcknowledged = data?.all === true || data?.includeAcknowledged === true;
    let query: admin.firestore.Query = db.collection("admin_alerts");
    if (!includeAcknowledged) {
      query = query.where("acknowledged", "==", false);
    }

    const snap = await query.get();

    const alerts = snap.docs.map((doc) => {
      const d = doc.data() || {};
      return {
        alertId: doc.id,
        reportId: d.reportId || null,
        artifactId: d.artifactId || null,
        reason: d.reason || null,
        severity: d.severity || null,
        createdAt: d.createdAt?.toDate ? d.createdAt.toDate().toISOString() : d.createdAt || null,
        dispatchState: d.dispatchState || null,
        acknowledged: d.acknowledged === true,
        acknowledgedBy: d.acknowledgedBy || null,
        acknowledgedAt: d.acknowledgedAt?.toDate ? d.acknowledgedAt.toDate().toISOString() : d.acknowledgedAt || null,
      };
    });

    return { alerts };
  }
);

/**
 * Acknowledges a critical admin safety alert by an authorized administrator.
 * Performs atomic transaction updating admin_alerts and logging to moderation_audit_logs.
 * Idempotent request handling preserves original acknowledgement identity & timestamp.
 */
export const acknowledgeAdminAlert = functions.runWith({ enforceAppCheck: true }).https.onCall(
  async (data: any, context: functions.https.CallableContext) => {
    assertAppCheck(context);
    if (!context.auth) {
      throw new functions.https.HttpsError("unauthenticated", "Authentication required.");
    }

    const callerUid = context.auth.uid;
    const alertId = data?.alertId;

    if (!alertId || typeof alertId !== "string" || !alertId.trim()) {
      throw new functions.https.HttpsError("invalid-argument", "Valid alertId is required.");
    }

    const db = admin.firestore();

    const adminSettings = await db
      .collection("users")
      .doc(callerUid)
      .collection("private")
      .doc("settings")
      .get();

    if (adminSettings.data()?.isAdmin !== true) {
      logger.warn(`[ADMIN_ALERT_REVIEW] Unauthorized acknowledgeAdminAlert attempt | CallerID=${callerUid} | AlertID=${alertId}`);
      throw new functions.https.HttpsError("permission-denied", "Unauthorized: Admin access required.");
    }

    const alertRef = db.collection("admin_alerts").doc(alertId);

    const result = await db.runTransaction(async (transaction) => {
      const alertSnap = await transaction.get(alertRef);
      if (!alertSnap.exists) {
        throw new functions.https.HttpsError("not-found", `Alert with ID ${alertId} not found.`);
      }

      const alertData = alertSnap.data() || {};

      if (alertData.acknowledged === true) {
        return {
          success: true,
          alreadyAcknowledged: true,
          alertId: alertId,
          acknowledgedBy: alertData.acknowledgedBy,
          acknowledgedAt: alertData.acknowledgedAt?.toDate
            ? alertData.acknowledgedAt.toDate().toISOString()
            : alertData.acknowledgedAt || null,
        };
      }

      const now = FieldValue.serverTimestamp();

      transaction.update(alertRef, {
        acknowledged: true,
        acknowledgedBy: callerUid,
        acknowledgedAt: now,
      });

      const auditRef = db.collection("moderation_audit_logs").doc();
      transaction.set(auditRef, {
        action: "ACKNOWLEDGE_ADMIN_ALERT",
        alertId: alertId,
        reportId: alertData.reportId || null,
        artifactId: alertData.artifactId || null,
        acknowledgedBy: callerUid,
        timestamp: now,
      });

      return {
        success: true,
        alreadyAcknowledged: false,
        alertId: alertId,
        acknowledgedBy: callerUid,
        acknowledgedAt: new Date().toISOString(),
      };
    });

    logger.info(`[ADMIN_ALERT_REVIEW] Alert acknowledged | AlertID=${alertId} | AdminID=${callerUid} | AlreadyAck=${result.alreadyAcknowledged}`);

    return result;
  }
);

/**
 * Scheduled upload cancellation retry & registry cleanup worker running every 15 minutes.
 */
export const sweepUploadCancellationRetries = functions.pubsub
  .schedule("every 15 minutes")
  .onRun(async () => {
    const db = admin.firestore();
    await retryFailedUploadCancellations(db);
    await cleanupExpiredUploadRegistryRecords(db);
  });

/**
 * Scheduled Query D stale upload intent cancellation sweeper worker running every 15 minutes.
 */
export const sweepQueryDStaleUploadIntentsScheduled = functions.pubsub
  .schedule("every 15 minutes")
  .onRun(async () => {
    const db = admin.firestore();
    await sweepQueryDStaleUploadIntents({ db });
  });

/**
 * Scheduled Phase A Account Draining Reconciliation Worker.
 * Automatically discovers and reconciles account deletion requests remaining in DRAINING status.
 * Runs every 5 minutes with a 540s timeout and 512MB memory limit.
 */
export const sweepDrainingAccountReconciliationScheduled = functions
  .runWith({
    timeoutSeconds: 540,
    memory: "512MB",
  })
  .pubsub
  .schedule("every 5 minutes")
  .onRun(async () => {
    const db = admin.firestore();
    const gateConfig = await getAccountDeletionExecutionGateConfig(db);
    const gateCheck = isExecutionGatePermitted(gateConfig, "PHASE_A");

    if (!gateCheck.permitted) {
      logger.info(`[PHASE_A_SCHEDULED_SWEEP] Execution gate blocked Phase A sweep (${gateCheck.reason}). Skipping execution.`);
      return null;
    }

    if (gateConfig.canaryMode) {
      logger.info("[PHASE_A_SCHEDULED_SWEEP] Operating in SYNTHETIC CANARY MODE.", {
        canaryAllowlist: gateConfig.canaryAllowlist,
      });
    }

    logger.info("[PHASE_A_SCHEDULED_SWEEP] Starting scheduled Phase A account draining reconciliation sweep.");
    const results = await sweepDrainingAccountReconciliation(db, { limit: 25 });
    logger.info(`[PHASE_A_SCHEDULED_SWEEP] Phase A sweep completed. Processed ${results.length} draining requests.`, {
      processedCount: results.length,
      canaryMode: gateConfig.canaryMode,
      outcomes: results.map((r) => ({
        uid: r.uid,
        status: r.status,
        drainingCompleted: r.drainingCompleted,
        outstanding: r.outstandingOperationsCount,
      })),
    });
    return null;
  });

/**
 * Scheduled Phase B Permanent Account Deletion Worker.
 * Automatically discovers and executes permanent deletion for accounts that passed Phase A completion gate.
 * Runs every 5 minutes with a 540s timeout and 512MB memory limit.
 */
export const sweepPhaseBAccountDeletionScheduled = functions
  .runWith({
    timeoutSeconds: 540,
    memory: "512MB",
  })
  .pubsub
  .schedule("every 5 minutes")
  .onRun(async () => {
    const db = admin.firestore();
    const gateConfig = await getAccountDeletionExecutionGateConfig(db);
    const gateCheck = isExecutionGatePermitted(gateConfig, "PHASE_B");

    if (!gateCheck.permitted) {
      logger.info(`[PHASE_B_SCHEDULED_SWEEP] Execution gate blocked Phase B sweep (${gateCheck.reason}). Skipping execution.`);
      return null;
    }

    if (gateConfig.canaryMode) {
      logger.info("[PHASE_B_SCHEDULED_SWEEP] Operating in SYNTHETIC CANARY MODE.", {
        canaryAllowlist: gateConfig.canaryAllowlist,
      });
    }

    const authAdmin = admin.auth();
    let bucket: any;
    try {
      bucket = resolveStorageBucket().bucket;
    } catch (err: any) {
      logger.warn("[PHASE_B_SCHEDULED_SWEEP] Warning: Storage bucket resolution failed during Phase B scheduled sweep start.", {
        error: err?.message,
      });
    }

    logger.info("[PHASE_B_SCHEDULED_SWEEP] Starting scheduled Phase B permanent account deletion sweep.");
    const results = await sweepPhaseBAccountDeletion(db, {
      useDefaultEngine: true,
      authAdmin,
      limit: 25,
      ...(bucket ? { bucket } : {}),
    });

    logger.info(`[PHASE_B_SCHEDULED_SWEEP] Phase B sweep completed. Processed ${results.length} Phase B requests.`, {
      processedCount: results.length,
      canaryMode: gateConfig.canaryMode,
      outcomes: results.map((r) => ({
        uid: r.uid,
        success: r.success,
        phaseBState: r.phaseBState,
        reason: r.reason,
        workerId: r.workerId,
        error: r.error,
      })),
    });
    return null;
  });
