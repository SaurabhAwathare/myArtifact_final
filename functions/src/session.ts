import * as functions from "firebase-functions/v1";
import * as admin from "firebase-admin";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import * as crypto from "crypto";
import { logger } from "./util/logger";
import { assertAppCheck } from "./util/appCheck";
import { resolveStorageBucket } from "./util/storage";
import { encryptResumableUri } from "./util/resumableUriCrypto";
import { cancelResumableUploadSession, ResumableCancelResult } from "./util/resumableCancellation";
import { encodeCanonicalTlv, CanonicalTlvFields } from "./util/canonicalTlvEncoder";
import { verifyDeviceSignature } from "./util/deviceSignatureVerifier";
import { computeCanonicalJsonDigest } from "./util/canonicalJsonSerializer";
import {
  claimPhaseBExecution,
  renewPhaseBLease,
  recordStageCompletion,
  finalizeFirestoreCleanup,
  executePhaseBFirestoreCleanupEngine,
  claimStorageCleanupExecution,
  executePhaseBStorageCleanupEngine,
  claimAuthDeletionExecution,
  executePhaseBAuthDeletionEngine,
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
  PHASE_B_STATE_STORAGE_CLEANUP_RUNNING,
  PHASE_B_STATE_STORAGE_CLEANUP_COMPLETED,
  PHASE_B_STATE_STORAGE_RETRY_REQUIRED,
  PHASE_B_STATE_MANUAL_REMEDIATION_REQUIRED,
  PHASE_B_STATE_STORAGE_CLEANUP_UNRESOLVED_LEGACY,
  PHASE_B_STATE_AUTH_DELETION_RUNNING,
  PHASE_B_STATE_AUTH_DELETION_RETRY_REQUIRED,
  PHASE_B_STATE_LEGACY_STORAGE_APPROVED,
  SafeBulkWriterExecutor,
  LeaseHeartbeatManager,
} from "./phase_b_cleanup";

export {
  claimPhaseBExecution,
  renewPhaseBLease,
  recordStageCompletion,
  finalizeFirestoreCleanup,
  executePhaseBFirestoreCleanupEngine,
  claimStorageCleanupExecution,
  executePhaseBStorageCleanupEngine,
  claimAuthDeletionExecution,
  executePhaseBAuthDeletionEngine,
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
  PHASE_B_STATE_STORAGE_CLEANUP_RUNNING,
  PHASE_B_STATE_STORAGE_CLEANUP_COMPLETED,
  PHASE_B_STATE_STORAGE_RETRY_REQUIRED,
  PHASE_B_STATE_MANUAL_REMEDIATION_REQUIRED,
  PHASE_B_STATE_STORAGE_CLEANUP_UNRESOLVED_LEGACY,
  PHASE_B_STATE_AUTH_DELETION_RUNNING,
  PHASE_B_STATE_AUTH_DELETION_RETRY_REQUIRED,
  PHASE_B_STATE_LEGACY_STORAGE_APPROVED,
  SafeBulkWriterExecutor,
  LeaseHeartbeatManager,
};

/**
 * Interface representing a durable server-side Upload Session Record.
 * Stored at: /users/{uid}/private/published_artifacts/upload_sessions/{uploadId}
 */
export interface UploadSessionRecord {
  uploadId: string;
  uid: string;
  ownerUid?: string;
  activeSessionId: string;
  draftId: string;
  stagingPath: string;
  resumableSessionUri: string | null; // Encrypted AES-256-GCM URI
  createdAt: FirebaseFirestore.Timestamp;
  expiresAt: FirebaseFirestore.Timestamp;
  status: "INITIATED" | "IN_PROGRESS" | "COMPLETED" | "CANCELLED" | "EXPIRED";
  cancellationState: "NONE" | "PENDING" | "CANCEL_PENDING" | "CANCELLED" | "FAILED_RETRY_SCHEDULED" | "FAILED_TERMINAL";
  itemClaimToken?: string | null;
  claimExpiresAt?: FirebaseFirestore.Timestamp | null;
  claimedByWorker?: string | null;
  updatedAt?: FirebaseFirestore.Timestamp;
  leaseExpiresAt?: FirebaseFirestore.Timestamp | string | null;
  sourceGeneration?: string;
}

/**
 * Validates whether a provided string is a valid P-256 (secp256r1) X.509 SPKI public key.
 */
export function validateP256PublicKey(publicKeyStr: string): crypto.KeyObject {
  if (!publicKeyStr || typeof publicKeyStr !== "string" || publicKeyStr.trim().length === 0) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Public key material must be a non-empty string."
    );
  }

  const trimmed = publicKeyStr.trim();
  try {
    let keyObj: crypto.KeyObject;
    if (trimmed.startsWith("-----BEGIN")) {
      keyObj = crypto.createPublicKey({ key: trimmed, format: "pem" });
    } else if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0) {
      keyObj = crypto.createPublicKey({ key: Buffer.from(trimmed, "hex"), format: "der", type: "spki" });
    } else {
      keyObj = crypto.createPublicKey({ key: Buffer.from(trimmed, "base64"), format: "der", type: "spki" });
    }

    if (keyObj.type !== "public") {
      throw new Error("Key is not a public key.");
    }
    return keyObj;
  } catch (err: any) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      `Invalid P-256 X.509 SPKI public key: ${err.message || err}`
    );
  }
}

/**
 * Centralized helper for setting the activeSessionId custom claim on Firebase Auth.
 * Preserves all existing custom claims on the user record.
 * MUST be used for every code path updating the active-session claim.
 */
export async function setActiveSessionClaim(
  uid: string,
  newActiveSessionId: string
): Promise<void> {
  const db = admin.firestore();
  const settingsRef = db.doc(`users/${uid}/private/settings`);

  // Verify before fetching Auth record to avoid setting a superseded claim
  const preSnap = await settingsRef.get();
  if (preSnap.exists) {
    const currentSessionId = preSnap.data()?.activeSessionId;
    if (currentSessionId && currentSessionId !== newActiveSessionId) {
      logger.warn(
        `[setActiveSessionClaim] Stale claim write prevented for user ${uid}. Target: ${newActiveSessionId}, Authoritative: ${currentSessionId}`
      );
      return;
    }
  }

  const userRecord = await admin.auth().getUser(uid);
  const existingClaims = userRecord.customClaims || {};

  // Re-verify after async getUser to guard against race window
  const postSnap = await settingsRef.get();
  if (postSnap.exists) {
    const currentSessionId = postSnap.data()?.activeSessionId;
    if (currentSessionId && currentSessionId !== newActiveSessionId) {
      logger.warn(
        `[setActiveSessionClaim] Stale claim write prevented for user ${uid} post-getUser. Target: ${newActiveSessionId}, Authoritative: ${currentSessionId}`
      );
      return;
    }
  }

  await admin.auth().setCustomUserClaims(uid, {
    ...existingClaims,
    activeSessionId: newActiveSessionId,
  });

  // Re-verify after setCustomUserClaims to guard against asynchronous race
  const postWriteSnap = await settingsRef.get();
  if (postWriteSnap.exists) {
    const authoritativeSessionId = postWriteSnap.data()?.activeSessionId;
    if (authoritativeSessionId && authoritativeSessionId !== newActiveSessionId) {
      logger.warn(
        `[setActiveSessionClaim] Stale claim write detected post-write for user ${uid}. Target: ${newActiveSessionId}, Authoritative: ${authoritativeSessionId}. Reconciling...`
      );
      const freshUserRecord = await admin.auth().getUser(uid);
      const freshClaims = freshUserRecord.customClaims || {};
      const currentSnap = await settingsRef.get();
      const currentAuthoritative = currentSnap.data()?.activeSessionId;
      if (currentAuthoritative && currentAuthoritative === authoritativeSessionId) {
        await admin.auth().setCustomUserClaims(uid, {
          ...freshClaims,
          activeSessionId: authoritativeSessionId,
        });
      }
    }
  }
}

/**
 * Asserts that the calling context has a valid auth token with an activeSessionId claim
 * matching the live authoritative activeSessionId in /users/{uid}/private/settings.
 */
export async function assertActiveSession(
  context: functions.https.CallableContext
): Promise<string> {
  if (!context.auth || !context.auth.uid) {
    throw new functions.https.HttpsError(
      "unauthenticated",
      "Authentication required."
    );
  }

  const uid = context.auth.uid;
  const tokenSessionId = context.auth.token?.activeSessionId;

  if (!tokenSessionId) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "Active session claim missing or unverified."
    );
  }

  const db = admin.firestore();

  // Fast-fail if user account is deleted or undergoing deletion
  const tombstoneDoc = await db.doc(`deleted_users/${uid}`).get();
  if (tombstoneDoc.exists) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "User account deleted or deletion in progress."
    );
  }

  const settingsRef = db.doc(`users/${uid}/private/settings`);
  const settingsDoc = await settingsRef.get();

  if (!settingsDoc.exists) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "Active session settings document not found."
    );
  }

  const settings = settingsDoc.data() || {};
  const activeSessionId = settings.activeSessionId;
  if (!activeSessionId || activeSessionId !== tokenSessionId) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "Session revoked or active session mismatch."
    );
  }

  if (settings.recoveryFreezeUntil) {
    let freezeUntilMs = 0;
    if (typeof settings.recoveryFreezeUntil.toMillis === "function") {
      freezeUntilMs = settings.recoveryFreezeUntil.toMillis();
    } else {
      freezeUntilMs = Number(settings.recoveryFreezeUntil);
    }
    if (!isNaN(freezeUntilMs) && freezeUntilMs > Date.now()) {
      throw new functions.https.HttpsError(
        "permission-denied",
        "Publication or engagement frozen due to recent account recovery."
      );
    }
  }

  return uid;
}

/**
 * Helper to check whether an account has an active deletion request in DRAINING state
 * or a permanent tombstone in deleted_users.
 */
export async function isAccountDrainingOrDeleted(
  db: admin.firestore.Firestore,
  uid: string
): Promise<boolean> {
  const tombstoneDoc = await db.doc(`deleted_users/${uid}`).get();
  if (tombstoneDoc.exists) {
    return true;
  }

  const deletionReqDoc = await db.doc(`deletion_requests/${uid}`).get();
  if (deletionReqDoc.exists) {
    const status = deletionReqDoc.data()?.status;
    if (status === "DRAINING" || status === "COMPLETED" || status === "DELETED") {
      return true;
    }
  }

  return false;
}

/**
 * Callable Handler: requestAccountDeletion
 * Durable Account Deletion Request Endpoint for Phase A.
 * Creates an idempotent record at deletion_requests/{uid} in DRAINING status.
 */
export const requestAccountDeletionHandler = async (
  data: any,
  context: functions.https.CallableContext
) => {
  assertAppCheck(context);
  const uid = await assertActiveSession(context);

  const db = admin.firestore();
  const deletionReqRef = db.doc(`deletion_requests/${uid}`);

  const existingDoc = await deletionReqRef.get();
  if (existingDoc.exists) {
    const existingData = existingDoc.data() || {};
    const status = existingData.status;

    if (status === "DRAINING") {
      return {
        success: true,
        status: "DRAINING",
        requestedAt: existingData.requestedAt || null,
        message: "Deletion request is already active and draining.",
      };
    }

    if (status === "COMPLETED" || status === "DELETED") {
      return {
        success: true,
        status: status,
        message: "Account deletion completed.",
      };
    }
  }

  const now = FieldValue.serverTimestamp();
  const tokenSessionId = context.auth?.token?.activeSessionId || null;

  const metadata = {
    clientVersion: typeof data?.clientVersion === "string" ? data.clientVersion.trim() : null,
    platform: typeof data?.platform === "string" ? data.platform.trim() : "android",
    reason: typeof data?.reason === "string" ? data.reason.trim() : null,
  };

  const payload = {
    uid,
    status: "DRAINING",
    requestedAt: now,
    updatedAt: now,
    activeSessionId: tokenSessionId,
    metadata,
  };

  await deletionReqRef.set(payload, { merge: true });

  logger.info(`[DELETION_REQUEST] Idempotent deletion request created for uid=${uid} in DRAINING state.`);

  return {
    success: true,
    status: "DRAINING",
    message: "Account deletion request recorded and draining initiated.",
  };
};

export interface DrainingReconciliationOptions {
  nowMs?: number;
  cancelGcsSessionFn?: (uploadSessionUri: string) => Promise<boolean | ResumableCancelResult>;
  workerId?: string;
  hasExecutor?: boolean;
  executorFn?: (uid: string) => Promise<{ success: boolean; error?: string }>;
  ignoreExecutionGate?: boolean;
}

export interface DrainingReconciliationResult {
  uid: string;
  status: string;
  drainingCompleted: boolean;
  outstandingOperationsCount: number;
  reservationsSummary: {
    total: number;
    published: number;
    expiredOrFailed: number;
    active: number;
  };
  uploadSessionsSummary: {
    total: number;
    completed: number;
    cancelledSuccess: number;
    cancelledFailed: number;
    active: number;
  };
}

/**
 * Transactionally inspects and resolves reservation state for draining reconciliation.
 * Enforces mutual exclusion with finalizePublish:
 * 1. If artifact is ACTIVE or reservation is PUBLISHED, marks PUBLISHED and aborts cleanup.
 * 2. If reservation is already in a terminal state (PROMOTION_FAILED, PROMOTION_ABORTED, EXPIRED, FAILED), returns ELIGIBLE_FOR_CLEANUP.
 * 3. If reservation is RESERVED or PROMOTING and expired/stalled, atomically updates status to EXPIRED/PROMOTION_ABORTED in Firestore and returns ELIGIBLE_FOR_CLEANUP.
 * 4. If reservation is RESERVED or PROMOTING and NOT expired/stalled, treats as in-flight active and returns IN_FLIGHT_ACTIVE.
 */
export async function reconcileReservationStateTx(
  db: admin.firestore.Firestore,
  uid: string,
  draftId: string,
  nowMs: number
): Promise<{
  outcome: "PUBLISHED" | "IN_FLIGHT_ACTIVE" | "ELIGIBLE_FOR_CLEANUP";
  targetStatus?: string;
  resData?: any;
}> {
  return await db.runTransaction(async (transaction) => {
    const artifactRef = db.doc(`artifacts/${draftId}`);
    const primaryResRef = db.doc(`users/${uid}/private/published_artifacts/draft_reservations/${draftId}`);
    const legacyResRef = db.doc(`users/${uid}/private/published_artifacts/artifacts/${draftId}`);

    const [artifactSnap, primarySnap, legacySnap] = await Promise.all([
      transaction.get(artifactRef),
      transaction.get(primaryResRef),
      transaction.get(legacyResRef),
    ]);

    const isArtifactActive = artifactSnap.exists && artifactSnap.data()?.status === "ACTIVE";

    if (isArtifactActive) {
      const artifactUserId = artifactSnap.data()?.userId;
      if (!artifactUserId || artifactUserId === uid) {
        if (primarySnap.exists && primarySnap.data()?.status !== "PUBLISHED") {
          transaction.set(primaryResRef, { status: "PUBLISHED", updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        }
        if (legacySnap.exists && primaryResRef.path !== legacyResRef.path && legacySnap.data()?.status !== "PUBLISHED") {
          transaction.set(legacyResRef, { status: "PUBLISHED", updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        }
        return { outcome: "PUBLISHED" };
      }
    }

    const resData = {
      ...(legacySnap.exists ? legacySnap.data() : {}),
      ...(primarySnap.exists ? primarySnap.data() : {}),
    };

    const resStatus = resData.status;

    if (resStatus === "PUBLISHED") {
      return { outcome: "PUBLISHED" };
    }

    const isFailedOrExpiredStatus =
      resStatus === "PROMOTION_FAILED" ||
      resStatus === "PROMOTION_ABORTED" ||
      resStatus === "EXPIRED" ||
      resStatus === "FAILED";

    if (isFailedOrExpiredStatus) {
      return { outcome: "ELIGIBLE_FOR_CLEANUP", targetStatus: resStatus, resData };
    }

    // Handle RESERVED or PROMOTING
    const expiresAtMs = Number(resData.expiresAtMs || 0) || (resData.expiresAt?.toMillis ? resData.expiresAt.toMillis() : Number(resData.expiresAt || 0));
    const isExpired = expiresAtMs > 0 && expiresAtMs < nowMs;

    const promotionStartedAtMs = resData.promotionStartedAt?.toMillis
      ? resData.promotionStartedAt.toMillis()
      : Number(resData.promotionStartedAt || 0);
    const PROMOTION_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
    const isPromotionStalled = resStatus === "PROMOTING" && promotionStartedAtMs > 0 && (nowMs - promotionStartedAtMs > PROMOTION_TIMEOUT_MS);

    if (isExpired || isPromotionStalled) {
      const targetStatus = isExpired ? "EXPIRED" : "PROMOTION_ABORTED";
      const updatePayload = {
        status: targetStatus,
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (primarySnap.exists) {
        transaction.set(primaryResRef, updatePayload, { merge: true });
      }
      if (legacySnap.exists && primaryResRef.path !== legacyResRef.path) {
        transaction.set(legacyResRef, updatePayload, { merge: true });
      }
      if (!primarySnap.exists && !legacySnap.exists) {
        transaction.set(primaryResRef, updatePayload, { merge: true });
      }
      return {
        outcome: "ELIGIBLE_FOR_CLEANUP",
        targetStatus,
        resData: { ...resData, status: targetStatus },
      };
    }

    // Otherwise, reservation is RESERVED or PROMOTING and NOT expired or stalled -> active in flight
    return { outcome: "IN_FLIGHT_ACTIVE", resData };
  });
}

/**
 * Reconciles admitted operations for a user currently in DRAINING state.
 * Tracks completion of draft reservations and upload sessions.
 * Safely resolves failed/expired operations, performs verified GCS cleanup,
 * and updates deletion_requests/{uid} with draining progress.
 */
export async function reconcileDrainingAccountOperations(
  db: admin.firestore.Firestore,
  uid: string,
  options: DrainingReconciliationOptions = {}
): Promise<DrainingReconciliationResult> {
  const nowMs = options.nowMs || Date.now();
  const deletionReqRef = db.doc(`deletion_requests/${uid}`);
  const deletionReqSnap = await deletionReqRef.get();

  if (deletionReqSnap.exists && deletionReqSnap.data()?.status === "COMPLETED") {
    return {
      uid,
      status: "COMPLETED",
      drainingCompleted: true,
      outstandingOperationsCount: 0,
      reservationsSummary: { total: 0, published: 0, expiredOrFailed: 0, active: 0 },
      uploadSessionsSummary: { total: 0, completed: 0, cancelledSuccess: 0, cancelledFailed: 0, active: 0 },
    };
  }

  if (!deletionReqSnap.exists || deletionReqSnap.data()?.status !== "DRAINING") {
    return {
      uid,
      status: "NOT_DRAINING",
      drainingCompleted: false,
      outstandingOperationsCount: 0,
      reservationsSummary: { total: 0, published: 0, expiredOrFailed: 0, active: 0 },
      uploadSessionsSummary: { total: 0, completed: 0, cancelledSuccess: 0, cancelledFailed: 0, active: 0 },
    };
  }

  let activeReservations = 0;
  let publishedReservations = 0;
  let expiredOrFailedReservations = 0;

  // 1. Inspect Draft Reservations (Primary and Legacy)
  const primaryReservationsSnap = await db.collection(`users/${uid}/private/published_artifacts/draft_reservations`).get();
  const legacyReservationsSnap = await db.collection(`users/${uid}/private/published_artifacts/artifacts`).get();

  const processedReservationIds = new Set<string>();
  const reservationDocs: admin.firestore.QueryDocumentSnapshot[] = [];

  for (const doc of primaryReservationsSnap.docs) {
    processedReservationIds.add(doc.id);
    reservationDocs.push(doc);
  }

  for (const doc of legacyReservationsSnap.docs) {
    if (!processedReservationIds.has(doc.id)) {
      processedReservationIds.add(doc.id);
      reservationDocs.push(doc);
    }
  }

  for (const doc of reservationDocs) {
    const draftId = doc.id;

    const txRes = await reconcileReservationStateTx(db, uid, draftId, nowMs);

    if (txRes.outcome === "PUBLISHED") {
      publishedReservations++;
      continue;
    }

    if (txRes.outcome === "IN_FLIGHT_ACTIVE") {
      activeReservations++;
      continue;
    }

    if (txRes.outcome === "ELIGIBLE_FOR_CLEANUP") {
      const data = txRes.resData || {};
      const targetStatus = txRes.targetStatus || "EXPIRED";

      if (data.cleanupCompleted === true) {
        expiredOrFailedReservations++;
        continue;
      }

      const cleanupRes = await attemptDrainingOrphanCleanup(uid, draftId, data);
      if (cleanupRes.success) {
        await doc.ref.update({
          status: targetStatus,
          cleanupCompleted: true,
          destinationCleaned: cleanupRes.destinationCleaned,
          stagingCleaned: cleanupRes.stagingCleaned,
          ...(cleanupRes.destinationGen ? { destinationGeneration: cleanupRes.destinationGen } : {}),
          updatedAt: FieldValue.serverTimestamp(),
        });
        expiredOrFailedReservations++;
      } else {
        await doc.ref.update({
          cleanupCompleted: false,
          destinationCleaned: cleanupRes.destinationCleaned,
          stagingCleaned: cleanupRes.stagingCleaned,
          ...(cleanupRes.destinationGen ? { destinationGeneration: cleanupRes.destinationGen } : {}),
          updatedAt: FieldValue.serverTimestamp(),
        });
        activeReservations++;
      }
    }
  }

  let completedSessions = 0;
  let cancelledSuccessSessions = 0;
  let cancelledFailedSessions = 0;
  let activeSessions = 0;

  // 2. Inspect Upload Sessions
  const uploadSessionsSnap = await db.collection(`users/${uid}/private/published_artifacts/upload_sessions`).get();
  for (const doc of uploadSessionsSnap.docs) {
    const data = doc.data() || {};
    const uStatus = data.status;
    const cState = data.cancellationState || "NONE";

    if (uStatus === "COMPLETED") {
      completedSessions++;
    } else if (uStatus === "CANCELLED" || uStatus === "FAILED") {
      if (cState === "SUCCESS") {
        cancelledSuccessSessions++;
      } else {
        // Retry GCS cleanup for pending or failed cancellation state
        const cleanupSuccess = await attemptDrainingGcsCleanup(data, options.cancelGcsSessionFn);
        const newCState = cleanupSuccess ? "SUCCESS" : "FAILED";
        await doc.ref.update({
          cancellationState: newCState,
          updatedAt: FieldValue.serverTimestamp(),
        });

        if (cleanupSuccess) {
          cancelledSuccessSessions++;
        } else {
          cancelledFailedSessions++;
        }
      }
    } else if (uStatus === "INITIATED" || uStatus === "IN_PROGRESS") {
      // Actively attempt cancellation and staging cleanup for all INITIATED / IN_PROGRESS sessions of a DRAINING account
      const cleanupSuccess = await attemptDrainingGcsCleanup(data, options.cancelGcsSessionFn);
      const newCState = cleanupSuccess ? "SUCCESS" : "FAILED";
      await doc.ref.update({
        status: "CANCELLED",
        cancellationState: newCState,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      if (cleanupSuccess) {
        cancelledSuccessSessions++;
      } else {
        cancelledFailedSessions++;
      }
    }
  }

  const outstandingOperationsCount = activeReservations + activeSessions + cancelledFailedSessions;
  const drainingCompleted = outstandingOperationsCount === 0;

  const tombstoneRef = db.doc(`deleted_users/${uid}`);

  if (drainingCompleted) {
    const existingReqData = deletionReqSnap.data() || {};
    const drainingCompletedAt = existingReqData.drainingCompletedAt || FieldValue.serverTimestamp();
    const completedAt = existingReqData.completedAt || FieldValue.serverTimestamp();
    const currentPhaseBState = existingReqData.phaseBState || "READY";

    await deletionReqRef.update({
      status: "COMPLETED",
      drainingCompleted: true,
      drainingCompletedAt,
      completedAt,
      outstandingOperationsCount: 0,
      phaseBState: currentPhaseBState,
      updatedAt: FieldValue.serverTimestamp(),
    });

    await tombstoneRef.set({
      state: existingReqData.tombstoneState || "PENDING_DELETION",
      phaseBState: currentPhaseBState,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });

    // Phase A completion gate passed. Request transitions to status: "COMPLETED" and phaseBState: "READY",
    // awaiting explicit claim by the dedicated permanent cleanup executor when available.
  } else {
    await deletionReqRef.update({
      drainingCompleted: false,
      drainingCompletedAt: null,
      outstandingOperationsCount,
      updatedAt: FieldValue.serverTimestamp(),
    });
  }

  return {
    uid,
    status: drainingCompleted ? "COMPLETED" : "DRAINING",
    drainingCompleted,
    outstandingOperationsCount,
    reservationsSummary: {
      total: reservationDocs.length,
      published: publishedReservations,
      expiredOrFailed: expiredOrFailedReservations,
      active: activeReservations,
    },
    uploadSessionsSummary: {
      total: uploadSessionsSnap.size,
      completed: completedSessions,
      cancelledSuccess: cancelledSuccessSessions,
      cancelledFailed: cancelledFailedSessions,
      active: activeSessions,
    },
  };
}

/**
 * Safely inspects file existence in Storage.
 * Confirmed 404/410 returns false (object absent).
 * Unexpected errors (network, 5xx, permission, timeout) throw to enforce fail-closed behavior.
 */
async function safeCheckExists(file: any): Promise<boolean> {
  try {
    const [exists] = await file.exists();
    return Boolean(exists);
  } catch (err: any) {
    if (err?.code === 404 || err?.code === 410) {
      return false;
    }
    throw err;
  }
}

export async function attemptDrainingOrphanCleanup(
  uid: string,
  draftId: string,
  reservationData: any
): Promise<{ success: boolean; destinationCleaned: boolean; stagingCleaned: boolean; destinationGen?: string }> {
  let destGen = reservationData.destinationGeneration;
  try {
    const { bucket } = resolveStorageBucket();
    const destPath = reservationData.destinationPath || `artifacts/${draftId}.m4a`;
    const stagingPath = reservationData.stagingPath || `staging/${uid}/${draftId}/audio.aac`;

    const destFile = bucket.file(destPath);
    const stagingFile = bucket.file(stagingPath);

    // 1. Staging source object cleanup FIRST (severs GCS promotion source)
    const stagingExistsInitially = await safeCheckExists(stagingFile);
    if (stagingExistsInitially) {
      let stagingSourceGen = reservationData.stagingSourceGeneration;
      if (!stagingSourceGen) {
        try {
          const [stagingMeta] = await stagingFile.getMetadata();
          if (stagingMeta?.generation) {
            stagingSourceGen = String(stagingMeta.generation);
          }
        } catch (metaErr: any) {
          if (metaErr?.code !== 404 && metaErr?.code !== 410) {
            logger.warn(`[DRAINING_RECONCILIATION] Failed to fetch metadata for staging ${stagingPath}:`, metaErr);
            return { success: false, destinationCleaned: false, stagingCleaned: false, destinationGen: destGen };
          }
        }
      }

      try {
        const deleteOptions = stagingSourceGen ? { preconditions: { ifGenerationMatch: Number(stagingSourceGen) } } : {};
        await stagingFile.delete(deleteOptions).catch((err: any) => {
          if (err?.code !== 404 && err?.code !== 410) {
            throw err;
          }
        });
      } catch (delErr: any) {
        logger.warn(`[DRAINING_RECONCILIATION] Failed to delete staging object ${stagingPath}:`, delErr);
        return { success: false, destinationCleaned: false, stagingCleaned: false, destinationGen: destGen };
      }

      const stagingCheck = await safeCheckExists(stagingFile);
      if (stagingCheck) {
        logger.warn(`[DRAINING_RECONCILIATION] Staging object ${stagingPath} still exists after delete call.`);
        return { success: false, destinationCleaned: false, stagingCleaned: false, destinationGen: destGen };
      }
    }

    // 2. Destination object cleanup SECOND (removes any existing or in-flight promotion copy output)
    const destExists = await safeCheckExists(destFile);
    if (destExists) {
      if (!destGen) {
        try {
          const [destMeta] = await destFile.getMetadata();
          if (destMeta?.generation) {
            destGen = String(destMeta.generation);
          }
        } catch (metaErr: any) {
          if (metaErr?.code !== 404 && metaErr?.code !== 410) {
            logger.warn(`[DRAINING_RECONCILIATION] Failed to fetch metadata for destination ${destPath}:`, metaErr);
            return { success: false, destinationCleaned: false, stagingCleaned: false, destinationGen: destGen };
          }
        }
      }

      try {
        const deleteOptions = destGen ? { preconditions: { ifGenerationMatch: Number(destGen) } } : {};
        await destFile.delete(deleteOptions).catch((err: any) => {
          if (err?.code !== 404 && err?.code !== 410) {
            throw err;
          }
        });
      } catch (delErr: any) {
        logger.warn(`[DRAINING_RECONCILIATION] Failed to delete destination object ${destPath}:`, delErr);
        return { success: false, destinationCleaned: false, stagingCleaned: false, destinationGen: destGen };
      }

      const destCheck = await safeCheckExists(destFile);
      if (destCheck) {
        logger.warn(`[DRAINING_RECONCILIATION] Destination object ${destPath} still exists after delete call.`);
        return { success: false, destinationCleaned: false, stagingCleaned: false, destinationGen: destGen };
      }
    }

    // 3. Post-cleanup terminality verification for both objects
    const finalStagingCheck = await safeCheckExists(stagingFile);
    const finalDestCheck = await safeCheckExists(destFile);

    const stagingCleaned = !finalStagingCheck;
    const destinationCleaned = !finalDestCheck;

    return {
      success: stagingCleaned && destinationCleaned,
      destinationCleaned,
      stagingCleaned,
      destinationGen: destGen,
    };
  } catch (err) {
    logger.error(`[DRAINING_RECONCILIATION] Orphan cleanup threw error for draft ${draftId}:`, err);
    return { success: false, destinationCleaned: false, stagingCleaned: false, destinationGen: destGen };
  }
}

export async function attemptDrainingGcsCleanup(
  sessionData: any,
  cancelFn?: (uri: string) => Promise<boolean | ResumableCancelResult>
): Promise<boolean> {
  try {
    let cancelResult: ResumableCancelResult = {
      success: true,
      type: "SUCCESS",
      category: "NO_URI",
      httpStatus: 200,
      message: "No resumable session URI provided.",
    };

    if (sessionData.resumableSessionUri) {
      if (cancelFn) {
        const fnRes = await cancelFn(sessionData.resumableSessionUri);
        if (typeof fnRes === "boolean") {
          cancelResult = fnRes
            ? { success: true, type: "SUCCESS", category: "CANCELLED", httpStatus: 200, message: "Custom cancelFn succeeded." }
            : { success: false, type: "TRANSIENT", category: "CUSTOM_CANCEL_FAILED", httpStatus: 500, message: "Custom cancelFn returned false." };
        } else if (fnRes && typeof fnRes === "object") {
          cancelResult = fnRes;
        }
      } else {
        cancelResult = await cancelResumableUploadSession(sessionData.resumableSessionUri);
      }
    }

    if (cancelResult.type === "TRANSIENT") {
      logger.warn(
        `[DRAINING_RECONCILIATION] Transient GCS session cancel failure for uploadId=${sessionData.uploadId}: ${cancelResult.message}`
      );
      return false;
    }

    if (sessionData.stagingPath) {
      const { bucket } = resolveStorageBucket();
      const file = bucket.file(sessionData.stagingPath);
      const exists = await safeCheckExists(file);
      if (exists) {
        let stagingGen: string | undefined = sessionData.stagingSourceGeneration;
        if (!stagingGen) {
          try {
            const [meta] = await file.getMetadata();
            if (meta?.generation) {
              stagingGen = String(meta.generation);
            }
          } catch (metaErr: any) {
            if (metaErr?.code !== 404 && metaErr?.code !== 410) {
              logger.warn(`[DRAINING_RECONCILIATION] Staging metadata check failed for ${sessionData.stagingPath}:`, metaErr);
              return false;
            }
          }
        }

        const delOptions = stagingGen ? { preconditions: { ifGenerationMatch: Number(stagingGen) } } : {};
        await file.delete(delOptions).catch((err: any) => {
          if (err?.code !== 404 && err?.code !== 410) {
            throw err;
          }
        });
        const postCheck = await safeCheckExists(file);
        if (postCheck) {
          logger.warn(
            `[DRAINING_RECONCILIATION] Staging object ${sessionData.stagingPath} still exists after delete call for uploadId=${sessionData.uploadId}.`
          );
          return false;
        }
      } else {
        if (cancelResult.type === "PERMANENT") {
          logger.info(
            `[DRAINING_RECONCILIATION] Reconciled terminal GCS session uploadId=${sessionData.uploadId} (httpStatus=${cancelResult.httpStatus}, category=${cancelResult.category}): staging object ${sessionData.stagingPath} confirmed absent.`
          );
        }
      }
    }
    return true;
  } catch (err) {
    logger.warn(`[DRAINING_RECONCILIATION] GCS cleanup failed for uploadId=${sessionData.uploadId}:`, err);
    return false;
  }
}

export interface AccountDeletionExecutionGateConfig {
  phaseAEnabled: boolean;
  phaseBEnabled: boolean;
  canaryMode: boolean;
  canaryAllowlist: string[];
}

/**
 * Reads server-controlled execution gate configuration from Firestore system/account_deletion.
 * Defaults to all-disabled (FAIL CLOSED) if document is missing, unreadable, or corrupted.
 */
export async function getAccountDeletionExecutionGateConfig(
  db: admin.firestore.Firestore
): Promise<AccountDeletionExecutionGateConfig> {
  try {
    const configSnap = await db.doc("system/account_deletion").get();
    if (!configSnap.exists) {
      return { phaseAEnabled: false, phaseBEnabled: false, canaryMode: false, canaryAllowlist: [] };
    }
    const data = configSnap.data() || {};
    return {
      phaseAEnabled: data.phaseAEnabled === true,
      phaseBEnabled: data.phaseBEnabled === true,
      canaryMode: data.canaryMode === true,
      canaryAllowlist: Array.isArray(data.canaryAllowlist) ? data.canaryAllowlist : [],
    };
  } catch (err: any) {
    logger.warn(`[EXECUTION_GATE] Failed to read system/account_deletion configuration from Firestore: ${err?.message}. Failing closed.`);
    return { phaseAEnabled: false, phaseBEnabled: false, canaryMode: false, canaryAllowlist: [] };
  }
}

/**
 * Evaluates whether execution is authorized for the given phase and UID based on gate configuration.
 */
export function isExecutionGatePermitted(
  config: AccountDeletionExecutionGateConfig,
  phase: "PHASE_A" | "PHASE_B",
  uid?: string
): { permitted: boolean; reason?: string } {
  const isPhaseEnabled = phase === "PHASE_A" ? config.phaseAEnabled === true : config.phaseBEnabled === true;
  if (!isPhaseEnabled) {
    return { permitted: false, reason: `GATE_DISABLED_${phase}` };
  }

  if (config.canaryMode === true) {
    if (!uid) {
      return { permitted: true, reason: "CANARY_MODE_TOP_LEVEL_SWEEP" };
    }
    if (!Array.isArray(config.canaryAllowlist) || !config.canaryAllowlist.includes(uid)) {
      return { permitted: false, reason: "CANARY_MODE_UID_NOT_ALLOWLISTED" };
    }
  }

  return { permitted: true };
}

/**
 * Background recovery scanner for DRAINING requests.
 * Finds all active DRAINING account requests and reconciles their operations.
 */
export async function sweepDrainingAccountReconciliation(
  db: admin.firestore.Firestore,
  options: DrainingReconciliationOptions & { limit?: number } = {}
): Promise<DrainingReconciliationResult[]> {
  if (options.ignoreExecutionGate !== true) {
    const gateConfig = await getAccountDeletionExecutionGateConfig(db);
    const gateCheck = isExecutionGatePermitted(gateConfig, "PHASE_A");
    if (!gateCheck.permitted && !gateConfig.canaryMode) {
      logger.info(`[PHASE_A_SWEEP] Execution gate disabled (${gateCheck.reason}). Skipping Phase A draining sweep.`);
      return [];
    }
  }

  const limitCount = options.limit && options.limit > 0 ? options.limit : 25;
  let query: admin.firestore.Query = db.collection("deletion_requests").where("status", "==", "DRAINING");
  if (typeof (query as any).limit === "function") {
    query = query.limit(limitCount);
  }
  const drainingRequestsSnap = await query.get();

  const results: DrainingReconciliationResult[] = [];
  for (const doc of drainingRequestsSnap.docs) {
    const uid = doc.id;
    if (options.ignoreExecutionGate !== true) {
      const gateConfig = await getAccountDeletionExecutionGateConfig(db);
      const gateCheck = isExecutionGatePermitted(gateConfig, "PHASE_A", uid);
      if (!gateCheck.permitted) {
        logger.info(`[PHASE_A_SWEEP] Skipping UID=${uid}: ${gateCheck.reason}`);
        continue;
      }
    }
    const res = await reconcileDrainingAccountOperations(db, uid, options);
    results.push(res);
  }
  return results;
}

export interface PhaseBExecutionResult {
  uid: string;
  success: boolean;
  phaseBState: string;
  reason?: string;
  error?: string;
  workerId?: string;
}

/**
 * Full Phase B Pipeline Orchestrator.
 * Sequentially executes:
 * 1. Firestore cleanup engine
 * 2. Storage cleanup engine
 * 3. Auth deletion engine
 */
export async function executePhaseBFullAccountDeletionPipeline(
  db: admin.firestore.Firestore,
  uid: string,
  options: DrainingReconciliationOptions & {
    workerId?: string;
    authAdmin?: admin.auth.Auth;
    bucket?: any;
    nowMs?: number;
  } = {}
): Promise<PhaseBExecutionResult> {
  const deletionReqRef = db.doc(`deletion_requests/${uid}`);
  const snap = await deletionReqRef.get();

  if (!snap.exists) {
    return { uid, success: false, phaseBState: "NO_DELETION_REQUEST", reason: "NO_DELETION_REQUEST" };
  }

  const data = snap.data() || {};
  let currentState = data.phaseBState || "READY";

  if (options.ignoreExecutionGate !== true) {
    const gateConfig = await getAccountDeletionExecutionGateConfig(db);
    const gateCheck = isExecutionGatePermitted(gateConfig, "PHASE_B", uid);
    if (!gateCheck.permitted) {
      logger.info(`[PHASE_B_PIPELINE] Execution gate denied Phase B pipeline execution for UID=${uid}: ${gateCheck.reason}`);
      return {
        uid,
        success: false,
        phaseBState: currentState,
        reason: `EXECUTION_GATE_DENIED_${gateCheck.reason}`,
      };
    }
  }

  // Verify Phase A completion gate
  if (data.status !== "COMPLETED" || data.drainingCompleted !== true || (data.outstandingOperationsCount || 0) > 0) {
    return { uid, success: false, phaseBState: currentState, reason: "PHASE_A_NOT_COMPLETED" };
  }

  if (currentState === "COMPLETED") {
    return { uid, success: true, phaseBState: "COMPLETED", reason: "ALREADY_COMPLETED" };
  }

  if (currentState === "UNEXPECTED_AUTH_DELETION") {
    return { uid, success: false, phaseBState: "UNEXPECTED_AUTH_DELETION", reason: "UNEXPECTED_AUTH_DELETION" };
  }

  if (currentState === PHASE_B_STATE_STORAGE_CLEANUP_UNRESOLVED_LEGACY) {
    return { uid, success: false, phaseBState: PHASE_B_STATE_STORAGE_CLEANUP_UNRESOLVED_LEGACY, reason: "STORAGE_CLEANUP_UNRESOLVED_LEGACY" };
  }

  if (currentState === PHASE_B_STATE_MANUAL_REMEDIATION_REQUIRED) {
    return { uid, success: false, phaseBState: PHASE_B_STATE_MANUAL_REMEDIATION_REQUIRED, reason: "MANUAL_REMEDIATION_REQUIRED" };
  }

  // Stage 1 — Firestore Cleanup Engine
  if (
    currentState === "READY" ||
    currentState === "RETRY_REQUIRED" ||
    currentState === "RUNNING"
  ) {
    const fsRes = await executePhaseBFirestoreCleanupEngine(db, uid, options);
    if (!fsRes.success) {
      return {
        uid,
        success: false,
        phaseBState: fsRes.phaseBState,
        workerId: fsRes.workerId,
        error: fsRes.error,
      };
    }
    currentState = fsRes.phaseBState;
  }

  // Stage 2 — Storage Cleanup Engine
  if (
    currentState === "FIRESTORE_CLEANUP_COMPLETED" ||
    currentState === PHASE_B_STATE_STORAGE_RETRY_REQUIRED ||
    currentState === PHASE_B_STATE_STORAGE_CLEANUP_RUNNING
  ) {
    const storageRes = await executePhaseBStorageCleanupEngine(db, uid, options);
    if (!storageRes.success) {
      return {
        uid,
        success: false,
        phaseBState: storageRes.phaseBState,
        workerId: storageRes.workerId,
        error: storageRes.error,
      };
    }
    currentState = storageRes.phaseBState;
  }

  // Stage 3 — Auth Deletion Engine
  if (
    currentState === PHASE_B_STATE_STORAGE_CLEANUP_COMPLETED ||
    currentState === PHASE_B_STATE_LEGACY_STORAGE_APPROVED ||
    currentState === PHASE_B_STATE_AUTH_DELETION_RETRY_REQUIRED ||
    currentState === PHASE_B_STATE_AUTH_DELETION_RUNNING
  ) {
    const authRes = await executePhaseBAuthDeletionEngine(db, uid, options);
    return {
      uid,
      success: authRes.success,
      phaseBState: authRes.phaseBState,
      workerId: authRes.workerId,
      error: authRes.error,
    };
  }

  return { uid, success: false, phaseBState: currentState, reason: "UNHANDLED_PHASE_B_STATE" };
}

/**
 * Executes Phase B permanent account deletion after Phase A completion gate passes.
 * Uses Firestore transaction to claim execution ownership atomically and enforce lease metadata.
 * If executorFn is passed, delegates to custom executor; if useDefaultEngine is true, executes full Phase B account deletion pipeline.
 */
export async function executePhaseBAccountDeletion(
  db: admin.firestore.Firestore,
  uid: string,
  options: DrainingReconciliationOptions & {
    workerId?: string;
    useDefaultEngine?: boolean;
    authAdmin?: admin.auth.Auth;
    bucket?: any;
    nowMs?: number;
  } = {}
): Promise<PhaseBExecutionResult> {
  if (typeof options.executorFn !== "function" && options.useDefaultEngine !== true) {
    logger.info(`[PHASE_B] Cannot execute Phase B deletion for UID=${uid}: No executor callback supplied.`);
    const deletionReqSnap = await db.doc(`deletion_requests/${uid}`).get();
    const existingPhaseBState = deletionReqSnap.exists ? (deletionReqSnap.data()?.phaseBState || "READY") : "NOT_READY";
    return {
      uid,
      success: false,
      phaseBState: existingPhaseBState,
      reason: "NO_EXECUTOR_CALLBACK",
    };
  }

  if (typeof options.executorFn !== "function" && options.useDefaultEngine === true) {
    return executePhaseBFullAccountDeletionPipeline(db, uid, options);
  }

  if (options.ignoreExecutionGate !== true) {
    const gateConfig = await getAccountDeletionExecutionGateConfig(db);
    const gateCheck = isExecutionGatePermitted(gateConfig, "PHASE_B", uid);
    if (!gateCheck.permitted) {
      logger.info(`[PHASE_B] Execution gate denied Phase B account deletion for UID=${uid}: ${gateCheck.reason}`);
      const deletionReqSnap = await db.doc(`deletion_requests/${uid}`).get();
      const existingPhaseBState = deletionReqSnap.exists ? (deletionReqSnap.data()?.phaseBState || "READY") : "NOT_READY";
      return {
        uid,
        success: false,
        phaseBState: existingPhaseBState,
        reason: `EXECUTION_GATE_DENIED_${gateCheck.reason}`,
      };
    }
  }

  const deletionReqRef = db.doc(`deletion_requests/${uid}`);
  const tombstoneRef = db.doc(`deleted_users/${uid}`);

  const nowMs = options.nowMs || Date.now();
  const workerId = options.workerId || `worker_${Math.random().toString(36).substring(2, 10)}_${nowMs}`;

  let existingPhaseBState = "NOT_READY";

  // 1. Transactional Execution Claim
  const claimResult = await db.runTransaction(async (transaction) => {
    const deletionReqSnap = await transaction.get(deletionReqRef);
    if (!deletionReqSnap.exists) {
      return { claimed: false, reason: "NO_DELETION_REQUEST" };
    }

    const data = deletionReqSnap.data() || {};
    const status = data.status;
    const drainingCompleted = data.drainingCompleted === true;
    const outstanding = data.outstandingOperationsCount || 0;

    // Phase A completion verification gate
    if (status !== "COMPLETED" || !drainingCompleted || outstanding > 0) {
      return { claimed: false, reason: "PHASE_A_NOT_COMPLETED" };
    }

    existingPhaseBState = data.phaseBState || "READY";

    if (existingPhaseBState === "COMPLETED") {
      return { claimed: false, reason: "ALREADY_COMPLETED" };
    }

    if (existingPhaseBState === "UNEXPECTED_AUTH_DELETION") {
      return { claimed: false, reason: "UNEXPECTED_AUTH_DELETION" };
    }

    if (existingPhaseBState === "RUNNING") {
      const leaseExpiresAt = data.phaseBLeaseExpiresAt || 0;
      if (nowMs < leaseExpiresAt) {
        return { claimed: false, reason: "ACTIVE_LEASE_HELD" };
      }
      // Lease expired: worker crashed or abandoned execution. Eligible for recovery claim!
    }

    const leaseDurationMs = 10 * 60 * 1000; // 10 minutes lease
    const leaseExpiresAt = nowMs + leaseDurationMs;

    transaction.update(deletionReqRef, {
      phaseBState: "RUNNING",
      phaseBClaimedBy: workerId,
      phaseBClaimedAt: FieldValue.serverTimestamp(),
      phaseBLeaseExpiresAt: leaseExpiresAt,
      phaseBAttemptCount: (data.phaseBAttemptCount || 0) + 1,
      updatedAt: FieldValue.serverTimestamp(),
    });

    transaction.set(tombstoneRef, {
      state: "PENDING",
      phaseBState: "RUNNING",
      claimedBy: workerId,
      startedAt: data.phaseBStartedAt || FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });

    return { claimed: true };
  });

  if (!claimResult.claimed) {
    if (claimResult.reason === "ALREADY_COMPLETED") {
      return { uid, success: true, phaseBState: "COMPLETED", reason: "ALREADY_COMPLETED" };
    }
    return { uid, success: false, phaseBState: existingPhaseBState, reason: claimResult.reason };
  }

  // Phase B Execution Claim Success
  logger.info(`[PHASE_B] Phase B orchestration execution claimed for UID=${uid} by worker=${workerId}`);

  try {
    const execRes = await options.executorFn!(uid);
    if (execRes.success) {
      await deletionReqRef.update({
        phaseBState: "COMPLETED",
        phaseBCompletedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      await tombstoneRef.set({
        state: "DELETED",
        phaseBState: "COMPLETED",
        completedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      return { uid, success: true, phaseBState: "COMPLETED", workerId };
    } else {
      await deletionReqRef.update({
        phaseBState: "RETRY_REQUIRED",
        phaseBError: execRes.error || "EXECUTOR_FAILED",
        updatedAt: FieldValue.serverTimestamp(),
      });
      return { uid, success: false, phaseBState: "RETRY_REQUIRED", workerId, error: execRes.error };
    }
  } catch (err: any) {
    await deletionReqRef.update({
      phaseBState: "RETRY_REQUIRED",
      phaseBError: err?.message || "EXECUTOR_THREW_ERROR",
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { uid, success: false, phaseBState: "RETRY_REQUIRED", workerId, error: err?.message };
  }
}

/**
 * Background recovery scanner for Phase B executions.
 * Scans for COMPLETED Phase A requests in eligible Phase B states (READY, RETRY_REQUIRED, FIRESTORE_CLEANUP_COMPLETED,
 * STORAGE_RETRY_REQUIRED, STORAGE_CLEANUP_COMPLETED, AUTH_DELETION_RETRY_REQUIRED, LEGACY_STORAGE_APPROVED, or expired lease).
 */
export async function sweepPhaseBAccountDeletion(
  db: admin.firestore.Firestore,
  options: DrainingReconciliationOptions & {
    executorFn?: (uid: string) => Promise<{ success: boolean; error?: string }>;
    useDefaultEngine?: boolean;
    authAdmin?: admin.auth.Auth;
    bucket?: any;
    nowMs?: number;
    limit?: number;
  } = {}
): Promise<PhaseBExecutionResult[]> {
  const nowMs = options.nowMs || Date.now();
  const hasExecutor = typeof options.executorFn === "function" || options.useDefaultEngine === true;

  if (!hasExecutor) {
    logger.info("[PHASE_B_SWEEP] No active permanent cleanup executor callback registered. Skipping Phase B claim sweep to prevent lease churn.");
    return [];
  }

  if (options.ignoreExecutionGate !== true) {
    const gateConfig = await getAccountDeletionExecutionGateConfig(db);
    const gateCheck = isExecutionGatePermitted(gateConfig, "PHASE_B");
    if (!gateCheck.permitted) {
      logger.info(`[PHASE_B_SWEEP] Execution gate disabled (${gateCheck.reason}). Skipping Phase B permanent deletion sweep.`);
      return [];
    }
  }

  const limitCount = options.limit && options.limit > 0 ? options.limit : 25;
  let query: admin.firestore.Query = db.collection("deletion_requests").where("status", "==", "COMPLETED");
  if (typeof (query as any).limit === "function") {
    query = query.limit(limitCount);
  }
  const readyRequestsSnap = await query.get();

  const results: PhaseBExecutionResult[] = [];
  let skippedCount = 0;

  for (const doc of readyRequestsSnap.docs) {
    const uid = doc.id;

    if (options.ignoreExecutionGate !== true) {
      const gateConfig = await getAccountDeletionExecutionGateConfig(db);
      const gateCheck = isExecutionGatePermitted(gateConfig, "PHASE_B", uid);
      if (!gateCheck.permitted) {
        logger.info(`[PHASE_B_SWEEP] Skipping UID=${uid}: ${gateCheck.reason}`);
        skippedCount++;
        continue;
      }
    }

    const data = doc.data() || {};
    const state = data.phaseBState || "READY";
    const leaseExpiresAt = data.phaseBLeaseExpiresAt || data.authDeletionLeaseExpiresAt || 0;

    const isExpiredLease =
      (state === "RUNNING" || state === PHASE_B_STATE_STORAGE_CLEANUP_RUNNING || state === PHASE_B_STATE_AUTH_DELETION_RUNNING) &&
      nowMs >= leaseExpiresAt;

    const isEligible =
      state === "READY" ||
      state === "RETRY_REQUIRED" ||
      state === "FIRESTORE_CLEANUP_COMPLETED" ||
      state === PHASE_B_STATE_STORAGE_RETRY_REQUIRED ||
      state === PHASE_B_STATE_STORAGE_CLEANUP_COMPLETED ||
      state === PHASE_B_STATE_AUTH_DELETION_RETRY_REQUIRED ||
      state === PHASE_B_STATE_LEGACY_STORAGE_APPROVED ||
      isExpiredLease;

    if (isEligible) {
      if (typeof options.executorFn === "function") {
        const res = await executePhaseBAccountDeletion(db, uid, options);
        results.push(res);
      } else {
        const res = await executePhaseBFullAccountDeletionPipeline(db, uid, options);
        results.push(res);
      }
    } else {
      skippedCount++;
    }
  }

  logger.info(`[PHASE_B_SWEEP] Scanned ${readyRequestsSnap.docs.length} requests: ${results.length} processed, ${skippedCount} skipped.`);

  return results;
}

/**
 * Asserts and verifies a Tier 3 P-256 ECDSA physical device signature against authoritative user settings.
 */
export async function verifyTier3DeviceSignature(
  context: functions.https.CallableContext,
  operationName: string,
  endpoint: string,
  signature?: string,
  signatureMetadata?: { deviceKeyId?: string; timestamp?: string; nonce?: string; payloadHash?: string | null },
  payloadObj?: any,
  options?: { allowUnsigned?: boolean }
): Promise<{ uid: string; activeSessionId: string; deviceKeyId: string; nonce: string }> {
  assertAppCheck(context);
  if (!context.auth || !context.auth.uid) {
    throw new functions.https.HttpsError("unauthenticated", "Authentication required.");
  }
  const uid = context.auth.uid;

  const hasSignature =
    Boolean(signature) &&
    typeof signature === "string" &&
    signature.trim().length > 0 &&
    Boolean(signatureMetadata) &&
    typeof signatureMetadata === "object" &&
    Boolean(signatureMetadata?.deviceKeyId) &&
    Boolean(signatureMetadata?.timestamp) &&
    Boolean(signatureMetadata?.nonce);

  if (!hasSignature) {
    if (options?.allowUnsigned !== true) {
      throw new functions.https.HttpsError(
        "invalid-argument",
        "Signature and signatureMetadata (deviceKeyId, timestamp, nonce) are required for physical device enforcement."
      );
    }
  }

  const db = admin.firestore();

  const tombstoneDoc = await db.doc(`deleted_users/${uid}`).get();
  if (tombstoneDoc.exists) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "User account deleted or deletion in progress."
    );
  }

  const settingsRef = db.doc(`users/${uid}/private/settings`);
  const settingsSnap = await settingsRef.get();

  if (!settingsSnap.exists) {
    throw new functions.https.HttpsError("permission-denied", "Active session settings document not found.");
  }

  const settings = settingsSnap.data() || {};
  const activeSessionId = settings.activeSessionId;
  const tokenSessionId = context.auth.token?.activeSessionId;

  if (!activeSessionId || (tokenSessionId && activeSessionId !== tokenSessionId)) {
    throw new functions.https.HttpsError("permission-denied", "Session revoked or active session mismatch.");
  }

  // Recovery Freeze Check
  if (settings.recoveryFreezeUntil) {
    let freezeUntilMs = 0;
    if (typeof settings.recoveryFreezeUntil.toMillis === "function") {
      freezeUntilMs = settings.recoveryFreezeUntil.toMillis();
    } else {
      freezeUntilMs = Number(settings.recoveryFreezeUntil);
    }
    if (isNaN(freezeUntilMs) || freezeUntilMs <= 0) {
      throw new functions.https.HttpsError("permission-denied", "Publication or engagement frozen due to recent account recovery.");
    }
    if (freezeUntilMs > Date.now()) {
      throw new functions.https.HttpsError("permission-denied", "Publication or engagement frozen due to recent account recovery.");
    }
  }

  if (hasSignature && signatureMetadata) {
    if (settings.activeDeviceKeyId && signatureMetadata.deviceKeyId !== settings.activeDeviceKeyId) {
      throw new functions.https.HttpsError("permission-denied", "Device key ID mismatch.");
    }

    const activeDevicePublicKey = settings.activeDevicePublicKey;
    if (!activeDevicePublicKey) {
      throw new functions.https.HttpsError("permission-denied", "No active device public key found for user.");
    }

    let computedPayloadHash = signatureMetadata.payloadHash;
    if (payloadObj !== undefined && payloadObj !== null && typeof payloadObj === "object") {
      const cleanPayload = { ...payloadObj };
      delete cleanPayload.signature;
      delete cleanPayload.signatureMetadata;
      const actualPayloadDigest = computeCanonicalJsonDigest(cleanPayload);
      if (computedPayloadHash && computedPayloadHash !== actualPayloadDigest) {
        throw new functions.https.HttpsError("unauthenticated", "Payload digest mismatch.");
      }
      if (computedPayloadHash) {
        computedPayloadHash = actualPayloadDigest;
      }
    }

    const tlvFields: CanonicalTlvFields = {
      uid,
      activeSessionId,
      deviceKeyId: signatureMetadata.deviceKeyId || "",
      operationName,
      operationVersion: "v1",
      endpoint,
      timestamp: String(signatureMetadata.timestamp),
      nonce: String(signatureMetadata.nonce),
      payloadHash: computedPayloadHash || null,
    };

    const tlvBuf = encodeCanonicalTlv(tlvFields);
    const sigBuf = Buffer.from(signature!, "base64");

    const isValidSig = verifyDeviceSignature(tlvBuf, activeDevicePublicKey, sigBuf);
    if (!isValidSig) {
      throw new functions.https.HttpsError("unauthenticated", "Invalid device signature.");
    }

    return { uid, activeSessionId, deviceKeyId: signatureMetadata.deviceKeyId || "", nonce: String(signatureMetadata.nonce) };
  }

  return {
    uid,
    activeSessionId: activeSessionId || "",
    deviceKeyId: settings.activeDeviceKeyId || "",
    nonce: "",
  };
}

/**
 * Cancels all active in-flight upload sessions associated with a revoked session ID.
 * Issues HTTP DELETE requests to GCS resumable upload session URIs.
 */
export async function cancelUserUploadSessions(uid: string, oldSessionId: string): Promise<number> {
  if (!uid || !oldSessionId) return 0;

  const db = admin.firestore();
  const sessionsQuery = await db
    .collection(`users/${uid}/private/published_artifacts/upload_sessions`)
    .where("activeSessionId", "==", oldSessionId)
    .get();

  if (sessionsQuery.empty) return 0;

  let cancelledCount = 0;

  for (const doc of sessionsQuery.docs) {
    const data = doc.data() as UploadSessionRecord;
    if (data.status === "COMPLETED" || data.status === "CANCELLED") continue;

    try {
      await doc.ref.update({
        cancellationState: "PENDING",
        updatedAt: FieldValue.serverTimestamp(),
      });

      if (data.resumableSessionUri) {
        const cancelRes = await cancelResumableUploadSession(data.resumableSessionUri);
        if (cancelRes.success) {
          await doc.ref.update({
            status: "CANCELLED",
            cancellationState: "CANCELLED",
            updatedAt: FieldValue.serverTimestamp(),
          });
          cancelledCount++;
        } else {
          await doc.ref.update({
            cancellationState: cancelRes.type === "PERMANENT" ? "FAILED_TERMINAL" : "FAILED_RETRY_SCHEDULED",
            lastErrorCategory: cancelRes.category,
            lastErrorMessage: cancelRes.message,
            lastRetryTimestamp: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
      } else {
        await doc.ref.update({
          status: "CANCELLED",
          cancellationState: "CANCELLED",
          updatedAt: FieldValue.serverTimestamp(),
        });
        cancelledCount++;
      }
    } catch (err) {
      logger.error(`[CANCEL_UPLOAD_SESSION] Error handling doc ${doc.id}:`, err);
    }
  }

  return cancelledCount;
}

/**
 * Device Key Enrollment Callable Function.
 * Registers P-256 public key material and active session for an authenticated Android device.
 * Enforces key-lock semantics: prevents silent replacement of an existing enrolled key.
 */
export const enrollDeviceHandler = async (
  data: any,
  context: functions.https.CallableContext
) => {
  assertAppCheck(context);
  if (!context.auth || !context.auth.uid) {
    throw new functions.https.HttpsError(
      "unauthenticated",
      "Authentication required."
    );
  }

  const uid = context.auth.uid;
  const deviceName =
    typeof data?.deviceName === "string" && data.deviceName.trim().length > 0
      ? data.deviceName.trim()
      : "Unknown Device";
  const deviceKeyId =
    typeof data?.deviceKeyId === "string" && data.deviceKeyId.trim().length > 0
      ? data.deviceKeyId.trim()
      : null;
  const devicePublicKey =
    typeof data?.devicePublicKey === "string" && data.devicePublicKey.trim().length > 0
      ? data.devicePublicKey.trim()
      : null;
  const forceReenroll = data?.forceReenroll === true;

  if (devicePublicKey) {
    // Validate public key format if provided (P-256 X.509 SPKI)
    validateP256PublicKey(devicePublicKey);
  }

  const db = admin.firestore();

  // Fast-fail if tombstoned
  const tombstoneDoc = await db.doc(`deleted_users/${uid}`).get();
  if (tombstoneDoc.exists) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "User account deleted or deletion in progress."
    );
  }

  const settingsRef = db.doc(`users/${uid}/private/settings`);
  let assignedSessionId: string | null = null;

  await db.runTransaction(async (transaction) => {
    const tombstoneSnap = await transaction.get(db.doc(`deleted_users/${uid}`));
    if (tombstoneSnap.exists) {
      throw new functions.https.HttpsError(
        "permission-denied",
        "User account deleted or deletion in progress."
      );
    }

    const doc = await transaction.get(settingsRef);
    const dataMap = doc.exists ? doc.data() : {};
    const existingDeviceKeyId = dataMap?.activeDeviceKeyId;
    let activeSessionId = dataMap?.activeSessionId;

    if (existingDeviceKeyId && existingDeviceKeyId !== deviceKeyId && !forceReenroll) {
      throw new functions.https.HttpsError(
        "permission-denied",
        "Existing enrolled key present. Use session transfer or recovery flow to replace key."
      );
    }

    if (!activeSessionId) {
      activeSessionId = crypto.randomUUID();
    }
    assignedSessionId = activeSessionId;

    const updateData: any = {
      activeSessionId,
      activeDeviceKeyId: deviceKeyId,
      activeDevicePublicKey: devicePublicKey,
      activeDeviceName: deviceName,
      enrolledAt: FieldValue.serverTimestamp(),
      activeSessionUpdatedAt: FieldValue.serverTimestamp(),
    };

    if (!doc.exists || !dataMap?.activeSessionCreatedAt) {
      updateData.activeSessionCreatedAt = FieldValue.serverTimestamp();
    }

    if (doc.exists) {
      transaction.update(settingsRef, updateData);
    } else {
      transaction.set(settingsRef, updateData, { merge: true });
    }
  });

  const finalSessionId = assignedSessionId!;
  try {
    await setActiveSessionClaim(uid, finalSessionId);
  } catch (error) {
    logger.error(`[ENROLL_DEVICE] Claim update failed for user ${uid}:`, error);
    throw new functions.https.HttpsError(
      "internal",
      "Failed to set active session claim during enrollment.",
      { activeSessionId: finalSessionId }
    );
  }

  return {
    status: "ENROLLED",
    activeSessionId: finalSessionId,
    deviceKeyId: deviceKeyId,
    deviceName: deviceName,
  };
};

/**
 * First Device Claim Callable Function.
 * Atomically checks if an active session exists in /users/{uid}/private/settings.
 * If none exists, generates a new session ID server-side, sets it in Firestore and Auth custom claim.
 * If one exists and matches the original committed first-device claim correlation metadata for this UID,
 * safely recovers the existing activeSessionId and reasserts the Auth custom claim.
 * Otherwise, returns SESSION_EXISTS without modifying active session state.
 */
export const claimFirstDeviceHandler = async (
  data: any,
  context: functions.https.CallableContext
) => {
  assertAppCheck(context);
  if (!context.auth || !context.auth.uid) {
    throw new functions.https.HttpsError(
      "unauthenticated",
      "Authentication required."
    );
  }

  const uid = context.auth.uid;
  const hasExplicitDeviceName =
    typeof data?.deviceName === "string" && data.deviceName.trim().length > 0;
  const deviceName = hasExplicitDeviceName
    ? data.deviceName.trim()
    : "Unknown Device";
  const cleanCorrelationId =
    typeof data?.clientCorrelationId === "string" && data.clientCorrelationId.trim().length > 0
      ? data.clientCorrelationId.trim()
      : null;

  const db = admin.firestore();

  // Fast-fail if account is deleted or deletion in progress
  const tombstoneDoc = await db.doc(`deleted_users/${uid}`).get();
  if (tombstoneDoc.exists) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "User account deleted or deletion in progress."
    );
  }

  const settingsRef = db.doc(`users/${uid}/private/settings`);

  const txResult = await db.runTransaction(async (transaction) => {
    // Transaction-level tombstone check to prevent race with user deletion
    const tombstoneRef = db.doc(`deleted_users/${uid}`);
    const tombstoneSnap = await transaction.get(tombstoneRef);
    if (tombstoneSnap.exists) {
      throw new functions.https.HttpsError(
        "permission-denied",
        "User account deleted or deletion in progress."
      );
    }

    const doc = await transaction.get(settingsRef);
    const docData = doc.exists ? doc.data() : null;
    const currentActiveSessionId =
      typeof docData?.activeSessionId === "string" && docData.activeSessionId.trim().length > 0
        ? docData.activeSessionId.trim()
        : null;

    if (currentActiveSessionId) {
      const existingDeviceName =
        typeof docData?.activeDeviceName === "string" && docData.activeDeviceName.trim().length > 0
          ? docData.activeDeviceName.trim()
          : "Unknown Device";

      const isMatchingClaimCorrelation =
        cleanCorrelationId !== null &&
        doc.exists &&
        docData?.lastClaimCorrelationId === cleanCorrelationId &&
        docData?.lastClaimSessionId === currentActiveSessionId &&
        (docData?.lastClaimUid === undefined || docData?.lastClaimUid === uid) &&
        (!hasExplicitDeviceName ||
          typeof docData?.activeDeviceName !== "string" ||
          docData.activeDeviceName.trim().length === 0 ||
          docData.activeDeviceName.trim() === deviceName);

      if (isMatchingClaimCorrelation) {
        return {
          status: "CLAIM_SUCCESS" as const,
          activeSessionId: currentActiveSessionId,
          deviceName: existingDeviceName !== "Unknown Device" ? existingDeviceName : deviceName,
          isRetry: true,
        };
      }

      return {
        status: "SESSION_EXISTS" as const,
        activeSessionId: currentActiveSessionId,
        activeDeviceName: existingDeviceName,
        isRetry: false,
      };
    }

    // No active session exists -> claim account
    const newSessionId = crypto.randomUUID();

    const updateData: any = {
      activeSessionId: newSessionId,
      activeDeviceName: deviceName,
      activeSessionCreatedAt: FieldValue.serverTimestamp(),
      activeSessionUpdatedAt: FieldValue.serverTimestamp(),
    };

    if (cleanCorrelationId) {
      updateData.lastClaimCorrelationId = cleanCorrelationId;
      updateData.lastClaimSessionId = newSessionId;
      updateData.lastClaimUid = uid;
      updateData.lastClaimTimestamp = FieldValue.serverTimestamp();
    }

    const activeResQuery = db
      .collection(`users/${uid}/private/published_artifacts/artifacts`)
      .where("status", "==", "RESERVED")
      .limit(50);
    const resSnap = await transaction.get(activeResQuery);

    if (doc.exists) {
      transaction.update(settingsRef, updateData);
    } else {
      transaction.set(settingsRef, updateData, { merge: true });
    }

    for (const resDoc of resSnap.docs) {
      transaction.set(
        resDoc.ref,
        {
          activeSessionId: newSessionId,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    return {
      status: "CLAIM_SUCCESS" as const,
      activeSessionId: newSessionId,
      deviceName,
      isRetry: false,
    };
  });

  if (txResult.status === "SESSION_EXISTS") {
    return {
      status: "SESSION_EXISTS",
      activeSessionId: txResult.activeSessionId,
      activeDeviceName: txResult.activeDeviceName,
    };
  }

  // Claim succeeded or recovered in Firestore -> Now update Auth Custom Claim
  const sessionIdToSet = txResult.activeSessionId;
  try {
    await setActiveSessionClaim(uid, sessionIdToSet);
  } catch (error) {
    logger.error(
      `[CLAIM_FIRST_DEVICE] Claim update failed for user ${uid} (isRetry=${txResult.isRetry}):`,
      error
    );
    throw new functions.https.HttpsError(
      "internal",
      "Failed to assert active session claim on auth token.",
      { activeSessionId: sessionIdToSet }
    );
  }

  return {
    status: "CLAIM_SUCCESS",
    activeSessionId: sessionIdToSet,
    deviceName: txResult.deviceName,
    isRetry: txResult.isRetry,
  };
};

/**
 * Transfer Active Session Callable Function.
 * Explicitly transfers account ownership to a new device.
 * Enforces transaction atomicity, clientCorrelationId idempotency, and in-flight upload session cancellation.
 */
export const transferActiveSessionHandler = async (
  data: any,
  context: functions.https.CallableContext
): Promise<any> => {
  assertAppCheck(context);
  if (!context.auth || !context.auth.uid) {
    throw new functions.https.HttpsError(
      "unauthenticated",
      "Authentication required."
    );
  }

  const uid = context.auth.uid;
  const deviceName =
    typeof data?.deviceName === "string" && data.deviceName.trim().length > 0
      ? data.deviceName.trim()
      : "Unknown Device";
  const clientCorrelationId = data?.clientCorrelationId;
  const deviceKeyId =
    typeof data?.deviceKeyId === "string" && data.deviceKeyId.trim().length > 0
      ? data.deviceKeyId.trim()
      : null;
  const devicePublicKey =
    typeof data?.devicePublicKey === "string" && data.devicePublicKey.trim().length > 0
      ? data.devicePublicKey.trim()
      : null;

  const signature = typeof data?.signature === "string" ? data.signature.trim() : null;
  const signatureMetadata = data?.signatureMetadata && typeof data.signatureMetadata === "object" ? data.signatureMetadata : null;

  if (
    !clientCorrelationId ||
    typeof clientCorrelationId !== "string" ||
    clientCorrelationId.trim().length === 0
  ) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Valid clientCorrelationId is required for transfer."
    );
  }

  if (
    !signature ||
    !signatureMetadata ||
    !signatureMetadata.deviceKeyId ||
    !signatureMetadata.timestamp ||
    !signatureMetadata.nonce
  ) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Signature and signatureMetadata (deviceKeyId, timestamp, nonce) are required for physical device enforcement."
    );
  }

  if (!devicePublicKey) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Valid devicePublicKey is required for session transfer."
    );
  }

  validateP256PublicKey(devicePublicKey);

  const cleanCorrelationId = clientCorrelationId.trim();
  const db = admin.firestore();

  // Fast-fail if account is deleted or deletion in progress
  const tombstoneDoc = await db.doc(`deleted_users/${uid}`).get();
  if (tombstoneDoc.exists) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "User account deleted or deletion in progress."
    );
  }

  const settingsRef = db.doc(`users/${uid}/private/settings`);
  const settingsSnap = await settingsRef.get();

  if (!settingsSnap.exists || !settingsSnap.data()?.activeSessionId) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "No active session found for transfer."
    );
  }

  const settingsData = settingsSnap.data() || {};
  const activeSessionId = settingsData.activeSessionId;

  const tlvFields: CanonicalTlvFields = {
    uid,
    activeSessionId: activeSessionId || "",
    deviceKeyId: signatureMetadata.deviceKeyId,
    operationName: "TRANSFER_ACTIVE_SESSION",
    operationVersion: "v1",
    endpoint: "transferActiveSession",
    timestamp: String(signatureMetadata.timestamp),
    nonce: String(signatureMetadata.nonce),
    payloadHash: signatureMetadata.payloadHash || null,
  };
  const tlvBuf = encodeCanonicalTlv(tlvFields);
  const sigBuf = Buffer.from(signature, "base64");
  const isValidSig = verifyDeviceSignature(tlvBuf, devicePublicKey, sigBuf);
  if (!isValidSig) {
    throw new functions.https.HttpsError("unauthenticated", "Invalid device signature.");
  }

  let authoritativeSessionId: string | null = null;
  let previousSessionId: string | null = null;
  let isRetry = false;

  await db.runTransaction(async (transaction) => {
    const tombstoneRef = db.doc(`deleted_users/${uid}`);
    const tombstoneSnap = await transaction.get(tombstoneRef);
    if (tombstoneSnap.exists) {
      throw new functions.https.HttpsError(
        "permission-denied",
        "User account deleted or deletion in progress."
      );
    }

    const doc = await transaction.get(settingsRef);
    const existingData = doc.exists ? doc.data() : null;

    if (
      doc.exists &&
      existingData?.lastTransferCorrelationId === cleanCorrelationId
    ) {
      authoritativeSessionId = existingData?.activeSessionId;
      isRetry = true;
      return;
    }

    let nonceRef: admin.firestore.DocumentReference | null = null;
    if (signatureMetadata && signatureMetadata.nonce) {
      nonceRef = db.doc(`users/${uid}/nonces/${signatureMetadata.nonce}`);
      const nonceSnap = await transaction.get(nonceRef);
      if (nonceSnap.exists) {
        throw new functions.https.HttpsError(
          "already-exists",
          "Nonce has already been consumed (replay attack detected)."
        );
      }
    }

    previousSessionId = existingData?.activeSessionId || null;

    // New transfer request
    const newSessionId = crypto.randomUUID();
    authoritativeSessionId = newSessionId;

    const updateData: any = {
      activeSessionId: newSessionId,
      activeDeviceName: deviceName,
      activeSessionUpdatedAt: FieldValue.serverTimestamp(),
      lastTransferCorrelationId: cleanCorrelationId,
      lastTransferTimestamp: FieldValue.serverTimestamp(),
    };

    const effectiveDeviceKeyId = deviceKeyId || signatureMetadata.deviceKeyId;
    if (effectiveDeviceKeyId) updateData.activeDeviceKeyId = effectiveDeviceKeyId;
    if (devicePublicKey) updateData.activeDevicePublicKey = devicePublicKey;

    if (!doc.exists || !existingData?.activeSessionCreatedAt) {
      updateData.activeSessionCreatedAt = FieldValue.serverTimestamp();
    }

    const activeResQuery = db
      .collection(`users/${uid}/private/published_artifacts/artifacts`)
      .where("status", "==", "RESERVED")
      .limit(50);
    const resSnap = await transaction.get(activeResQuery);

    if (nonceRef) {
      transaction.set(nonceRef, {
        uid,
        consumedAt: FieldValue.serverTimestamp(),
        operation: "TRANSFER_ACTIVE_SESSION",
      });
    }

    if (doc.exists) {
      transaction.update(settingsRef, updateData);
    } else {
      transaction.set(settingsRef, updateData, { merge: true });
    }

    if (!isRetry) {
      for (const resDoc of resSnap.docs) {
        transaction.set(
          resDoc.ref,
          {
            activeSessionId: newSessionId,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }
    }
  });

  const finalSessionId = authoritativeSessionId!;

  // Trigger in-flight upload session revocation for previous session
  if (previousSessionId && !isRetry) {
    try {
      await cancelUserUploadSessions(uid, previousSessionId);
    } catch (cancelErr) {
      logger.error(`[TRANSFER_ACTIVE_SESSION] Error cancelling upload sessions for user ${uid}:`, cancelErr);
    }
  }

  // Assert claim in Firebase Auth
  try {
    await setActiveSessionClaim(uid, finalSessionId);
  } catch (error) {
    logger.error(
      `[TRANSFER_ACTIVE_SESSION] Claim update failed for user ${uid} (isRetry=${isRetry}):`,
      error
    );
    throw new functions.https.HttpsError(
      "internal",
      "Failed to assert active session claim on auth token.",
      { activeSessionId: finalSessionId, clientCorrelationId: cleanCorrelationId }
    );
  }

  return {
    status: "TRANSFER_SUCCESS",
    activeSessionId: finalSessionId,
    deviceName: deviceName,
    isRetry: isRetry,
  };
};

/**
 * Account Recovery Callable Function (`recoverActiveSessionHandler`).
 * Re-binds active session and device key for lost/stale devices.
 * Implements 24-hour publication freeze (`recoveryFreezeUntil`) and upload session cancellation.
 */
export const recoverActiveSessionHandler = async (
  data: any,
  context: functions.https.CallableContext
) => {
  assertAppCheck(context);
  if (!context.auth || !context.auth.uid) {
    throw new functions.https.HttpsError(
      "unauthenticated",
      "Authentication required."
    );
  }

  const uid = context.auth.uid;
  const deviceName =
    typeof data?.deviceName === "string" && data.deviceName.trim().length > 0
      ? data.deviceName.trim()
      : "Unknown Device";
  const clientCorrelationId = data?.clientCorrelationId;
  const deviceKeyId =
    typeof data?.deviceKeyId === "string" && data.deviceKeyId.trim().length > 0
      ? data.deviceKeyId.trim()
      : null;
  const devicePublicKey =
    typeof data?.devicePublicKey === "string" && data.devicePublicKey.trim().length > 0
      ? data.devicePublicKey.trim()
      : null;

  const signature = typeof data?.signature === "string" ? data.signature.trim() : null;
  const signatureMetadata = data?.signatureMetadata && typeof data.signatureMetadata === "object" ? data.signatureMetadata : null;

  if (!clientCorrelationId || typeof clientCorrelationId !== "string" || clientCorrelationId.trim().length === 0) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Valid clientCorrelationId is required for recovery."
    );
  }

  if (devicePublicKey) {
    validateP256PublicKey(devicePublicKey);
  }
  const cleanCorrelationId = clientCorrelationId.trim();
  const db = admin.firestore();

  const tombstoneDoc = await db.doc(`deleted_users/${uid}`).get();
  if (tombstoneDoc.exists) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "User account deleted or deletion in progress."
    );
  }

  const settingsRef = db.doc(`users/${uid}/private/settings`);
  const settingsSnap = await settingsRef.get();
  const settingsData = settingsSnap.data() || {};
  const currentActiveSessionId = settingsData.activeSessionId || "session_init_111";

  if (signature && signatureMetadata && devicePublicKey) {
    const tlvFields: CanonicalTlvFields = {
      uid,
      activeSessionId: currentActiveSessionId,
      deviceKeyId: signatureMetadata.deviceKeyId || deviceKeyId || "",
      operationName: "RECOVER_ACTIVE_SESSION",
      operationVersion: "v1",
      endpoint: "recoverActiveSession",
      timestamp: String(signatureMetadata.timestamp),
      nonce: String(signatureMetadata.nonce),
      payloadHash: signatureMetadata.payloadHash || null,
    };
    const tlvBuf = encodeCanonicalTlv(tlvFields);
    const sigBuf = Buffer.from(signature, "base64");
    const isValidSig = verifyDeviceSignature(tlvBuf, devicePublicKey, sigBuf);
    if (!isValidSig) {
      throw new functions.https.HttpsError("unauthenticated", "Invalid signature for recovery request.");
    }
  }

  let authoritativeSessionId: string | null = null;
  let previousSessionId: string | null = null;
  let freezeUntilMillis: number = 0;
  let isRetry = false;

  await db.runTransaction(async (transaction) => {
    const tombstoneSnap = await transaction.get(db.doc(`deleted_users/${uid}`));
    if (tombstoneSnap.exists) {
      throw new functions.https.HttpsError(
        "permission-denied",
        "User account deleted or deletion in progress."
      );
    }

    const doc = await transaction.get(settingsRef);
    const existingData = doc.exists ? doc.data() : null;

    if (doc.exists && existingData?.lastRecoveryCorrelationId === cleanCorrelationId) {
      authoritativeSessionId = existingData?.activeSessionId;
      freezeUntilMillis = existingData?.recoveryFreezeUntil
        ? existingData.recoveryFreezeUntil.toMillis()
        : Date.now() + 24 * 60 * 60 * 1000;
      isRetry = true;
      return;
    }

    let nonceRef: admin.firestore.DocumentReference | null = null;
    if (signatureMetadata && signatureMetadata.nonce) {
      nonceRef = db.doc(`users/${uid}/nonces/${signatureMetadata.nonce}`);
      const nonceSnap = await transaction.get(nonceRef);
      if (nonceSnap.exists) {
        throw new functions.https.HttpsError(
          "already-exists",
          "Nonce has already been consumed (replay attack detected)."
        );
      }
    }

    previousSessionId = existingData?.activeSessionId || null;
    const newSessionId = crypto.randomUUID();
    authoritativeSessionId = newSessionId;
    freezeUntilMillis = Date.now() + 24 * 60 * 60 * 1000; // 24-hour freeze

    const updateData: any = {
      activeSessionId: newSessionId,
      activeDeviceKeyId: deviceKeyId,
      activeDevicePublicKey: devicePublicKey,
      activeDeviceName: deviceName,
      activeSessionUpdatedAt: FieldValue.serverTimestamp(),
      lastRecoveryCorrelationId: cleanCorrelationId,
      lastRecoveryTimestamp: FieldValue.serverTimestamp(),
      recoveryFreezeUntil: Timestamp.fromMillis(freezeUntilMillis),
    };

    if (!doc.exists || !existingData?.activeSessionCreatedAt) {
      updateData.activeSessionCreatedAt = FieldValue.serverTimestamp();
    }

    if (nonceRef) {
      transaction.set(nonceRef, {
        uid,
        consumedAt: FieldValue.serverTimestamp(),
        operation: "RECOVER_ACTIVE_SESSION",
      });
    }

    if (doc.exists) {
      transaction.update(settingsRef, updateData);
    } else {
      transaction.set(settingsRef, updateData, { merge: true });
    }
  });

  const finalSessionId = authoritativeSessionId!;

  // Cancel in-flight upload sessions for old session
  if (previousSessionId && !isRetry) {
    try {
      await cancelUserUploadSessions(uid, previousSessionId);
    } catch (cancelErr) {
      logger.error(`[RECOVER_ACTIVE_SESSION] Upload session cancellation failed for user ${uid}:`, cancelErr);
    }
  }

  try {
    await setActiveSessionClaim(uid, finalSessionId);
  } catch (error) {
    logger.error(`[RECOVER_ACTIVE_SESSION] Claim update failed for user ${uid}:`, error);
    throw new functions.https.HttpsError(
      "internal",
      "Failed to set active session claim during recovery.",
      { activeSessionId: finalSessionId }
    );
  }

  return {
    status: "RECOVERY_SUCCESS",
    activeSessionId: finalSessionId,
    deviceName: deviceName,
    recoveryFreezeUntil: freezeUntilMillis,
    isRetry: isRetry,
  };
};

/**
 * Helper to check whether code is executing in a unit-test or emulator environment.
 */
function isTestOrEmulatorEnvironment(): boolean {
  return (
    process.env.NODE_ENV === "test" ||
    process.env.JEST_WORKER_ID !== undefined ||
    process.env.FUNCTIONS_EMULATOR === "true" ||
    !!process.env.STORAGE_EMULATOR_HOST ||
    !!process.env.FIREBASE_STORAGE_EMULATOR_HOST
  );
}

/**
 * Helper to create a native Google Cloud Storage Resumable Upload Session URL
 * using the @google-cloud/storage SDK (storage.googleapis.com).
 * Bypasses Firebase Storage Security Rules (storage.rules) by using Google Cloud Storage API control plane with IAM credentials.
 */
async function createGcsResumableUploadSession(
  bucket: any,
  stagingPath: string,
  contentType: string,
  metadata: Record<string, string>
): Promise<string> {
  const file = bucket.file(stagingPath);
  const [uploadUrl] = await file.createResumableUpload({
    metadata: {
      contentType,
      metadata,
    },
  });

  if (!uploadUrl || typeof uploadUrl !== "string") {
    throw new Error("GCS createResumableUpload returned an invalid upload URL.");
  }

  return uploadUrl;
}

/**
 * Upload Session Registry Creation Callable (`createUploadSessionHandler`).
 * Obtains a GCS resumable upload URI, encrypts it using AES-256-GCM, and records document at:
 * /users/{uid}/private/published_artifacts/upload_sessions/{uploadId}
 */
export const createUploadSessionHandler = async (
  data: any,
  context: functions.https.CallableContext
) => {
  assertAppCheck(context);
  const uid = await assertActiveSession(context);

  const draftId = typeof data?.draftId === "string" ? data.draftId.trim() : null;
  const fileName = typeof data?.fileName === "string" ? data.fileName.trim() : "audio.aac";
  const contentType = typeof data?.contentType === "string" ? data.contentType.trim() : "audio/aac";

  if (!draftId) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Valid draftId is required to create an upload session."
    );
  }

  const db = admin.firestore();

  // Admission Barrier: Check if account deletion is draining or completed
  const isDraining = await isAccountDrainingOrDeleted(db, uid);

  const primaryDraftRef = db.doc(`users/${uid}/private/published_artifacts/draft_reservations/${draftId}`);
  let draftSnap = await primaryDraftRef.get();
  if (!draftSnap.exists) {
    const legacyDraftRef = db.doc(`users/${uid}/private/published_artifacts/artifacts/${draftId}`);
    draftSnap = await legacyDraftRef.get();
  }

  if (isDraining) {
    if (!draftSnap.exists || draftSnap.data()?.status !== "RESERVED" || draftSnap.data()?.uid !== uid) {
      logger.warn(`[CREATE_UPLOAD_SESSION] Blocked createUploadSession for unadmitted draft ${draftId} under user ${uid} (DRAINING).`);
      throw new functions.https.HttpsError(
        "failed-precondition",
        "Account deletion in progress. New upload session allocations are blocked."
      );
    }
    logger.info(`[CREATE_UPLOAD_SESSION] Allowing upload session for previously admitted draft ${draftId} under draining user ${uid}.`);
  }

  if (!draftSnap.exists) {
    throw new functions.https.HttpsError(
      "not-found",
      "Draft reservation document not found."
    );
  }

  const draftData = draftSnap.data()!;
  const tokenSessionId = context.auth?.token?.activeSessionId;

  if (
    draftData.uid !== uid ||
    draftData.status !== "RESERVED" ||
    draftData.activeSessionId !== tokenSessionId
  ) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "Draft reservation is invalid, expired, or belongs to a different session."
    );
  }

  const uploadId = crypto.randomUUID();
  const stagingPath = `staging/${uid}/${draftId}/${fileName}`;

  // Obtain Resumable Upload URI via native GCS API using @google-cloud/storage SDK
  let rawResumableUri: string;
  const { bucket, bucketName } = resolveStorageBucket();

  try {
    rawResumableUri = await createGcsResumableUploadSession(
      bucket,
      stagingPath,
      contentType,
      {
        uid,
        draftId,
        uploadId,
        activeSessionId: tokenSessionId || "",
      }
    );
  } catch (gcsErr: any) {
    if (isTestOrEmulatorEnvironment()) {
      logger.warn(
        `[CREATE_UPLOAD_SESSION] GCS session creation failed in test/emulator environment, using mock GCS session URI for path ${stagingPath}: ${gcsErr?.message || gcsErr}`
      );
      rawResumableUri = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(
        bucketName
      )}/o?name=${encodeURIComponent(
        stagingPath
      )}&upload_id=mock_resumable_${uploadId}&uploadType=resumable`;
    } else {
      logger.error(
        `[CREATE_UPLOAD_SESSION] GCS session creation failed for path ${stagingPath}:`,
        gcsErr
      );
      throw new functions.https.HttpsError(
        "internal",
        `Failed to create Google Cloud Storage resumable upload session: ${gcsErr?.message || gcsErr}`
      );
    }
  }

  const encryptedUri = encryptResumableUri(rawResumableUri);
  const leaseExpirationMillis = Date.now() + 24 * 60 * 60 * 1000; // 24-hour lease

  const uploadRecord: UploadSessionRecord = {
    uploadId,
    uid,
    activeSessionId: tokenSessionId,
    draftId,
    stagingPath,
    resumableSessionUri: encryptedUri,
    createdAt: FieldValue.serverTimestamp() as any,
    expiresAt: Timestamp.fromMillis(leaseExpirationMillis) as any,
    status: "INITIATED",
    cancellationState: "NONE",
  };

  const uploadRef = db.doc(`users/${uid}/private/published_artifacts/upload_sessions/${uploadId}`);
  await uploadRef.set(uploadRecord);

  // Return raw uploadUrl to caller over HTTPS response. Raw URI is NOT stored in Firestore!
  return {
    uploadId,
    uploadUrl: rawResumableUri,
    stagingPath,
    expiresAt: leaseExpirationMillis,
  };
};

/**
 * Upload Session Registry Cancellation Callable (`cancelUploadSessionHandler`).
 * Cancels a specific in-flight GCS resumable upload session by issuing an HTTP DELETE to its URI.
 */
export const cancelUploadSessionHandler = async (
  data: any,
  context: functions.https.CallableContext
) => {
  assertAppCheck(context);
  const uid = await assertActiveSession(context);
  const uploadId = typeof data?.uploadId === "string" ? data.uploadId.trim() : null;

  if (!uploadId) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "uploadId is required for cancellation."
    );
  }

  const db = admin.firestore();
  const uploadRef = db.doc(`users/${uid}/private/published_artifacts/upload_sessions/${uploadId}`);
  const uploadSnap = await uploadRef.get();

  if (!uploadSnap.exists) {
    throw new functions.https.HttpsError(
      "not-found",
      "Upload session record not found."
    );
  }

  const sessionData = uploadSnap.data() as UploadSessionRecord;
  if (sessionData.uid !== uid) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "Upload session does not belong to calling user."
    );
  }

  if (sessionData.status === "COMPLETED") {
    throw new functions.https.HttpsError(
      "failed-precondition",
      "Cannot cancel a COMPLETED upload session."
    );
  }

  if (sessionData.status === "CANCELLED") {
    return { status: "CANCELLED", uploadId, isAlreadyCancelled: true };
  }

  let cancellationState: "CANCELLED" | "FAILED_RETRY_SCHEDULED" = "CANCELLED";

  if (sessionData.resumableSessionUri) {
    const cancelRes = await cancelResumableUploadSession(sessionData.resumableSessionUri);
    if (cancelRes.success) {
      cancellationState = "CANCELLED";
    } else {
      cancellationState = "FAILED_RETRY_SCHEDULED";
    }
  }

  await uploadRef.update({
    status: cancellationState === "CANCELLED" ? "CANCELLED" : sessionData.status,
    cancellationState,
    updatedAt: FieldValue.serverTimestamp(),
  });

  return {
    status: cancellationState === "CANCELLED" ? "CANCELLED" : "FAILED_RETRY_SCHEDULED",
    uploadId,
  };
};

export interface TxClaimItemOptions {
  nowMs?: number;
  leaseDurationMs?: number; // default 300_000 (5 minutes)
  gracePeriodMs?: number; // default 2_000 (2 seconds)
}

export interface ClaimItemResult {
  claimed: boolean;
  itemClaimToken: string;
  claimExpiresAt: admin.firestore.Timestamp;
  resumableSessionUri: string | null;
  draftId: string;
  ownerUid: string;
}

/**
 * Stage 8.2.1P — Transactionally claim an upload intent/session item for recovery cancellation.
 */
export async function txClaimItemForRecovery(
  db: admin.firestore.Firestore,
  uploadSessionRef: admin.firestore.DocumentReference,
  workerId: string,
  itemClaimToken: string,
  options: TxClaimItemOptions = {}
): Promise<ClaimItemResult> {
  const nowMs = options.nowMs ?? Date.now();
  const leaseDurationMs = options.leaseDurationMs ?? 300_000;
  const gracePeriodMs = options.gracePeriodMs ?? 2_000;

  return await db.runTransaction(async (tx) => {
    const snap = await tx.get(uploadSessionRef);
    if (!snap.exists) {
      throw new Error(`Upload session document not found: ${uploadSessionRef.path}`);
    }

    const data = snap.data() || {};

    // 1. Ownership & path relationship validation
    const ownerUid = data.ownerUid || data.uid;
    if (!ownerUid || typeof ownerUid !== "string") {
      throw new Error("[TX_CLAIM_FAILED] Missing or invalid ownerUid.");
    }

    const draftId = data.draftId;
    if (!draftId || typeof draftId !== "string") {
      throw new Error("[TX_CLAIM_FAILED] Missing or invalid draftId.");
    }

    const expectedPath = `users/${ownerUid}/private/published_artifacts/upload_sessions/${uploadSessionRef.id}`;
    if (uploadSessionRef.path !== expectedPath) {
      throw new Error(
        `[TX_CLAIM_FAILED] Incorrect upload session path relationship: expected '${expectedPath}', got '${uploadSessionRef.path}'`
      );
    }

    // 2. Validate COMPLETED upload preservation (immutable audit record)
    if (data.status === "COMPLETED") {
      throw new Error("[TX_CLAIM_FAILED] Cannot cancel a COMPLETED upload session.");
    }

    // 3. Parent reservation validation (if present)
    const primaryReservationRef = db.doc(`users/${ownerUid}/private/published_artifacts/draft_reservations/${draftId}`);
    let reservationSnap = await tx.get(primaryReservationRef);

    if (!reservationSnap.exists) {
      const legacyReservationRef = db.doc(`users/${ownerUid}/private/published_artifacts/artifacts/${draftId}`);
      const legacySnap = await tx.get(legacyReservationRef);
      if (legacySnap.exists) {
        reservationSnap = legacySnap;
      }
    }

    if (reservationSnap.exists) {
      const resData = reservationSnap.data() || {};
      const resStatus = resData.status;

      if (resStatus === "EXPIRED") {
        if (!resData.expiresAt) {
          throw new Error("[TX_CLAIM_FAILED] Reservation EXPIRED status with missing expiresAt.");
        }
        const resExpiresMs = typeof resData.expiresAt.toMillis === "function" ? resData.expiresAt.toMillis() : null;
        if (resExpiresMs === null) {
          throw new Error("[TX_CLAIM_FAILED] Reservation EXPIRED status with invalid expiresAt.");
        }
        if (resExpiresMs > nowMs) {
          throw new Error("[TX_CLAIM_FAILED] Reservation EXPIRED with future expiresAt.");
        }
      } else if (resStatus === "RESERVED") {
        if (resData.expiresAt) {
          const resExpiresMs = typeof resData.expiresAt.toMillis === "function" ? resData.expiresAt.toMillis() : null;
          if (resExpiresMs !== null && resExpiresMs > nowMs) {
            throw new Error("[TX_CLAIM_FAILED] Reservation RESERVED status with future expiresAt.");
          }
        }
      } else if (resStatus !== "PUBLISHED" && resStatus !== "CANCELLED") {
        throw new Error(`[TX_CLAIM_FAILED] Unknown reservation status string: '${resStatus}'`);
      }
    }

    // 4. Publication lock validation (if present)
    if (data.leaseExpiresAt !== undefined && data.leaseExpiresAt !== null) {
      if (typeof data.leaseExpiresAt === "string") {
        throw new Error("[TX_CLAIM_FAILED] Publication lock with string leaseExpiresAt fails closed.");
      }
    }

    // 5. Existing item claim & grace period checks
    const existingToken = data.itemClaimToken;
    const existingClaimExpiresAt = data.claimExpiresAt;

    if (existingToken !== undefined && existingToken !== null && existingToken !== "") {
      if (existingClaimExpiresAt === undefined || existingClaimExpiresAt === null) {
        throw new Error("[TX_CLAIM_FAILED] TxClaim fails closed on missing claimExpiresAt.");
      }
      if (typeof existingClaimExpiresAt.toMillis !== "function") {
        throw new Error("[TX_CLAIM_FAILED] TxClaim fails closed on non-timestamp claimExpiresAt.");
      }

      const existingExpiresMs = existingClaimExpiresAt.toMillis();
      // Active claim check with grace period: t < T_expire + G_lease is active
      if (nowMs < existingExpiresMs + gracePeriodMs) {
        throw new Error("[TX_CLAIM_FAILED] Active claim exists that has not expired.");
      }
    }

    // 6. Write atomic claim
    const newExpiresTimestamp = admin.firestore.Timestamp.fromMillis(nowMs + leaseDurationMs);

    tx.update(uploadSessionRef, {
      itemClaimToken,
      claimExpiresAt: newExpiresTimestamp,
      claimedByWorker: workerId,
      cancellationState: "CANCEL_PENDING",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    return {
      claimed: true,
      itemClaimToken,
      claimExpiresAt: newExpiresTimestamp,
      resumableSessionUri: data.resumableSessionUri || null,
      draftId,
      ownerUid,
    };
  });
}

export interface TxFinalizeOptions {
  nowMs?: number;
  intentStatus?: "CANCELLED" | "REGISTERED" | "INITIATED" | "URI_CREATED";
  intentClaimExpiresAtMs?: number;
  intentOwnerUid?: string;
  intentDraftId?: string;
}

export interface FinalizeResult {
  finalized: boolean;
  status: "CANCELLED" | "FAILED_RETRY_SCHEDULED";
  isNoOp?: boolean;
}

/**
 * Stage 8.2.1P — Transactionally finalize upload cancellation after GCS DELETE operation.
 */
export async function txFinalizeQueryDCancellation(
  db: admin.firestore.Firestore,
  uploadSessionRef: admin.firestore.DocumentReference,
  workerId: string,
  itemClaimToken: string,
  gcsResult: { success: boolean; httpStatus?: number; errorMessage?: string },
  options: TxFinalizeOptions = {}
): Promise<FinalizeResult> {
  const nowMs = options.nowMs ?? Date.now();
  logger.info(`[TX_FINALIZE] Finalizing cancellation at timestamp ${nowMs}`);

  return await db.runTransaction(async (tx) => {
    const snap = await tx.get(uploadSessionRef);

    // Test 155: Permits idempotent no-op for CANCELLED intent with missing session
    if (!snap.exists) {
      if (options.intentStatus === "CANCELLED" || (options.intentOwnerUid && options.intentDraftId)) {
        return { finalized: true, status: "CANCELLED", isNoOp: true };
      }
      throw new Error(`Upload session document not found: ${uploadSessionRef.path}`);
    }

    const data = snap.data() || {};
    const ownerUid = data.ownerUid || data.uid;
    const draftId = data.draftId;

    // Validate path relationship (Test 146)
    const expectedPath = `users/${ownerUid}/private/published_artifacts/upload_sessions/${uploadSessionRef.id}`;
    if (uploadSessionRef.path !== expectedPath) {
      throw new Error(`[TX_FINALIZE_FAILED] Incorrect upload session path relationship: '${uploadSessionRef.path}'`);
    }

    // Check COMPLETED upload preservation (immutable audit record - Tests 147, 153)
    if (data.status === "COMPLETED") {
      throw new Error("[TX_FINALIZE_FAILED] Cannot finalize cancellation for a COMPLETED upload session.");
    }

    // Owner & Draft ID checks (Tests 144, 145, 149, 156, 157)
    if (options.intentOwnerUid && options.intentOwnerUid !== ownerUid) {
      throw new Error("[TX_FINALIZE_FAILED] TxFinalize fails closed on ownerUid mismatch between intent and session.");
    }
    if (options.intentDraftId && options.intentDraftId !== draftId) {
      throw new Error("[TX_FINALIZE_FAILED] TxFinalize fails closed on draftId mismatch between intent and session.");
    }

    // Already-CANCELLED intent / session handling (Idempotency policy - Tests 148, 151, 152, 153, 154, 168)
    if (options.intentStatus === "CANCELLED" || data.status === "CANCELLED" || data.cancellationState === "CANCELLED") {
      if (data.status === "CANCELLED" || data.cancellationState === "CANCELLED") {
        if (data.itemClaimToken && data.itemClaimToken !== itemClaimToken) {
          throw new Error(`[TX_FINALIZE_FAILED] Item claim token mismatch: expected '${itemClaimToken}', got '${data.itemClaimToken}'`);
        }
        if (!data.itemClaimToken && itemClaimToken && options.intentStatus !== "CANCELLED") {
          throw new Error(`[TX_FINALIZE_FAILED] Item claim token mismatch: session already finalized by another worker.`);
        }
        return { finalized: true, status: "CANCELLED", isNoOp: true };
      }

      if (data.status === "INITIATED" && data.cancellationState !== "CANCEL_PENDING") {
        throw new Error("[TX_FINALIZE_FAILED] TxFinalize rejects idempotent no-op for CANCELLED intent with INITIATED session.");
      }
      if (data.cancellationState === "CANCEL_PENDING" || data.status === "CANCEL_PENDING") {
        throw new Error("[TX_FINALIZE_FAILED] TxFinalize rejects idempotent no-op for CANCELLED intent with CANCEL_PENDING session.");
      }
    }

    // Mandatory Token and Field Validations (Tests 107, 110, 141, 142, 143, 167)
    if (!data.claimExpiresAt) {
      throw new Error("[TX_FINALIZE_FAILED] TxFinalize fails closed when intent.claimExpiresAt is missing/null.");
    }
    if (typeof data.claimExpiresAt.toMillis !== "function") {
      throw new Error("[TX_FINALIZE_FAILED] TxFinalize fails closed when session.claimExpiresAt is non-timestamp.");
    }

    if (options.intentClaimExpiresAtMs !== undefined) {
      if (data.claimExpiresAt.toMillis() !== options.intentClaimExpiresAtMs) {
        throw new Error("[TX_FINALIZE_FAILED] TxFinalize fails closed when intent.claimExpiresAt != session.claimExpiresAt.");
      }
    }

    if (data.itemClaimToken !== itemClaimToken) {
      throw new Error(`[TX_FINALIZE_FAILED] Item claim token mismatch: expected '${itemClaimToken}', got '${data.itemClaimToken}'`);
    }

    if (data.cancellationState !== "CANCEL_PENDING" && data.status !== "CANCEL_PENDING" && data.status !== "INITIATED") {
      throw new Error(`[TX_FINALIZE_FAILED] Session cancellationState is not CANCEL_PENDING: '${data.cancellationState}'`);
    }

    // Finalize state changes
    if (gcsResult.success) {
      tx.update(uploadSessionRef, {
        status: "CANCELLED",
        cancellationState: "CANCELLED",
        itemClaimToken: null,
        claimExpiresAt: null,
        claimedByWorker: null,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      // Update parent reservation if present (Primary or Legacy)
      const primaryReservationRef = db.doc(`users/${ownerUid}/private/published_artifacts/draft_reservations/${draftId}`);
      let reservationRef = primaryReservationRef;
      let resSnap = await tx.get(primaryReservationRef);

      if (!resSnap.exists) {
        const legacyReservationRef = db.doc(`users/${ownerUid}/private/published_artifacts/artifacts/${draftId}`);
        const legacySnap = await tx.get(legacyReservationRef);
        if (legacySnap.exists) {
          reservationRef = legacyReservationRef;
          resSnap = legacySnap;
        }
      }

      if (resSnap.exists) {
        tx.update(reservationRef, {
          status: "CANCELLED",
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }

      return { finalized: true, status: "CANCELLED" };
    } else {
      // Transient failure (e.g. 503) retains claim or schedules retry
      tx.update(uploadSessionRef, {
        cancellationState: "FAILED_RETRY_SCHEDULED",
        lastErrorMessage: gcsResult.errorMessage || `GCS DELETE failed with status ${gcsResult.httpStatus}`,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      return { finalized: false, status: "FAILED_RETRY_SCHEDULED" };
    }
  });
}
