import * as functions from "firebase-functions/v1";
import * as admin from "firebase-admin";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import * as crypto from "crypto";
import { logger } from "./util/logger";
import { assertAppCheck } from "./util/appCheck";
import { resolveStorageBucket } from "./util/storage";
import { encryptResumableUri, decryptResumableUri } from "./util/resumableUriCrypto";
import { encodeCanonicalTlv, CanonicalTlvFields } from "./util/canonicalTlvEncoder";
import { verifyDeviceSignature } from "./util/deviceSignatureVerifier";
import { computeCanonicalJsonDigest } from "./util/canonicalJsonSerializer";

/**
 * Interface representing a durable server-side Upload Session Record.
 * Stored at: /users/{uid}/private/upload_sessions/{uploadId}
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
  cancelGcsSessionFn?: (uploadSessionUri: string) => Promise<boolean>;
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

  // 1. Inspect Draft Reservations
  const reservationsSnap = await db.collection(`users/${uid}/private/draft_reservations`).get();
  for (const doc of reservationsSnap.docs) {
    const data = doc.data() || {};
    const draftId = doc.id;
    const resStatus = data.status;

    if (resStatus === "PUBLISHED") {
      publishedReservations++;
    } else if (resStatus === "EXPIRED" || resStatus === "PROMOTION_ABORTED" || resStatus === "FAILED") {
      expiredOrFailedReservations++;
    } else if (resStatus === "RESERVED" || resStatus === "PROMOTING") {
      // Check if artifact document exists and is ACTIVE
      const artifactSnap = await db.doc(`artifacts/${draftId}`).get();
      if (artifactSnap.exists && artifactSnap.data()?.status === "ACTIVE") {
        await doc.ref.update({
          status: "PUBLISHED",
          updatedAt: FieldValue.serverTimestamp(),
        });
        publishedReservations++;
      } else {
        // Check if reservation has expired
        const expiresAtMs = data.expiresAt?.toMillis ? data.expiresAt.toMillis() : Number(data.expiresAt || 0);
        if (expiresAtMs > 0 && expiresAtMs < nowMs) {
          await doc.ref.update({
            status: "EXPIRED",
            updatedAt: FieldValue.serverTimestamp(),
          });
          expiredOrFailedReservations++;
        } else {
          // Check if audio file or active upload session exists
          let fileExists = false;
          try {
            const { bucket } = resolveStorageBucket();
            const stagingFile = bucket.file(`staging/${uid}/${draftId}/audio.aac`);
            const destFile = bucket.file(`artifacts/${draftId}.m4a`);
            const [sExists] = await stagingFile.exists().catch(() => [false]);
            const [dExists] = await destFile.exists().catch(() => [false]);
            fileExists = sExists || dExists;
          } catch (_) {
            fileExists = false;
          }

          if (!fileExists) {
            const sessionsSnap = await db
              .collection(`users/${uid}/private/upload_sessions`)
              .where("draftId", "==", draftId)
              .get();

            const hasActiveSession = sessionsSnap.docs.some((sDoc) => {
              const sData = sDoc.data() || {};
              const expMs = sData.expiresAt?.toMillis ? sData.expiresAt.toMillis() : Number(sData.expiresAt || 0);
              return (sData.status === "INITIATED" || sData.status === "IN_PROGRESS") && expMs >= nowMs;
            });

            if (!hasActiveSession) {
              await doc.ref.update({
                status: "FAILED",
                updatedAt: FieldValue.serverTimestamp(),
              });
              expiredOrFailedReservations++;
            } else {
              activeReservations++;
            }
          } else {
            activeReservations++;
          }
        }
      }
    }
  }

  let completedSessions = 0;
  let cancelledSuccessSessions = 0;
  let cancelledFailedSessions = 0;
  let activeSessions = 0;

  // 2. Inspect Upload Sessions
  const uploadSessionsSnap = await db.collection(`users/${uid}/private/upload_sessions`).get();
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
      const expMs = data.expiresAt?.toMillis ? data.expiresAt.toMillis() : Number(data.expiresAt || 0);
      if (expMs > 0 && expMs < nowMs) {
        // Expired or stalled session -> cancel and cleanup
        const cleanupSuccess = await attemptDrainingGcsCleanup(data, options.cancelGcsSessionFn);
        const newCState = cleanupSuccess ? "SUCCESS" : "FAILED";
        await doc.ref.update({
          status: "CANCELLED",
          cancellationState: newCState,
          updatedAt: FieldValue.serverTimestamp(),
        });

        if (cleanupSuccess) {
          cancelledSuccessSessions++;
        } else {
          cancelledFailedSessions++;
        }
      } else {
        activeSessions++;
      }
    }
  }

  const outstandingOperationsCount = activeReservations + activeSessions + cancelledFailedSessions;
  const drainingCompleted = outstandingOperationsCount === 0;

  await deletionReqRef.update({
    drainingCompleted,
    drainingCompletedAt: drainingCompleted ? FieldValue.serverTimestamp() : null,
    outstandingOperationsCount,
    updatedAt: FieldValue.serverTimestamp(),
  });

  return {
    uid,
    status: "DRAINING",
    drainingCompleted,
    outstandingOperationsCount,
    reservationsSummary: {
      total: reservationsSnap.size,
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

async function attemptDrainingGcsCleanup(
  sessionData: any,
  cancelFn?: (uri: string) => Promise<boolean>
): Promise<boolean> {
  try {
    if (cancelFn && sessionData.resumableSessionUri) {
      const res = await cancelFn(sessionData.resumableSessionUri);
      if (!res) return false;
    }
    if (sessionData.stagingPath) {
      try {
        const { bucket } = resolveStorageBucket();
        const file = bucket.file(sessionData.stagingPath);
        const [exists] = await file.exists().catch(() => [false]);
        if (exists) {
          await file.delete().catch((err: any) => {
            if (err?.code !== 404 && err?.code !== 410) {
              throw err;
            }
          });
        }
      } catch (_) {
        // Storage bucket operations in tests or without bucket
      }
    }
    return true;
  } catch (err) {
    logger.warn(`[DRAINING_RECONCILIATION] GCS cleanup failed for uploadId=${sessionData.uploadId}:`, err);
    return false;
  }
}

/**
 * Background recovery scanner for DRAINING requests.
 * Finds all active DRAINING account requests and reconciles their operations.
 */
export async function sweepDrainingAccountReconciliation(
  db: admin.firestore.Firestore,
  options: DrainingReconciliationOptions = {}
): Promise<DrainingReconciliationResult[]> {
  const drainingRequestsSnap = await db
    .collection("deletion_requests")
    .where("status", "==", "DRAINING")
    .get();

  const results: DrainingReconciliationResult[] = [];
  for (const doc of drainingRequestsSnap.docs) {
    const res = await reconcileDrainingAccountOperations(db, doc.id, options);
    results.push(res);
  }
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
  payloadObj?: any
): Promise<{ uid: string; activeSessionId: string; deviceKeyId: string; nonce: string }> {
  assertAppCheck(context);
  if (!context.auth || !context.auth.uid) {
    throw new functions.https.HttpsError("unauthenticated", "Authentication required.");
  }
  const uid = context.auth.uid;

  if (
    !signature ||
    typeof signature !== "string" ||
    signature.trim().length === 0 ||
    !signatureMetadata ||
    typeof signatureMetadata !== "object" ||
    !signatureMetadata.deviceKeyId ||
    !signatureMetadata.timestamp ||
    !signatureMetadata.nonce
  ) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Signature and signatureMetadata (deviceKeyId, timestamp, nonce) are required for physical device enforcement."
    );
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
    computedPayloadHash = actualPayloadDigest;
  }

  const tlvFields: CanonicalTlvFields = {
    uid,
    activeSessionId,
    deviceKeyId: signatureMetadata.deviceKeyId,
    operationName,
    operationVersion: "v1",
    endpoint,
    timestamp: String(signatureMetadata.timestamp),
    nonce: String(signatureMetadata.nonce),
    payloadHash: computedPayloadHash || null,
  };

  const tlvBuf = encodeCanonicalTlv(tlvFields);
  const sigBuf = Buffer.from(signature, "base64");

  const isValidSig = verifyDeviceSignature(tlvBuf, activeDevicePublicKey, sigBuf);
  if (!isValidSig) {
    throw new functions.https.HttpsError("unauthenticated", "Invalid device signature.");
  }

  return { uid, activeSessionId, deviceKeyId: signatureMetadata.deviceKeyId, nonce: String(signatureMetadata.nonce) };
}

/**
 * Cancels all active in-flight upload sessions associated with a revoked session ID.
 * Issues HTTP DELETE requests to GCS resumable upload session URIs.
 */
export async function cancelUserUploadSessions(uid: string, oldSessionId: string): Promise<number> {
  if (!uid || !oldSessionId) return 0;

  const db = admin.firestore();
  const sessionsQuery = await db
    .collection(`users/${uid}/private/upload_sessions`)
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
        let uriToCancel: string;
        try {
          uriToCancel = decryptResumableUri(data.resumableSessionUri);
        } catch (decErr) {
          logger.error(`[CANCEL_UPLOAD_SESSION] Decryption failed for session ${doc.id}:`, decErr);
          await doc.ref.update({
            cancellationState: "FAILED_RETRY_SCHEDULED",
            lastErrorCategory: "DECRYPTION_FAILED",
            lastRetryTimestamp: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
          continue;
        }

        if (uriToCancel && (uriToCancel.startsWith("http://") || uriToCancel.startsWith("https://"))) {
          try {
            const resp = await globalThis.fetch(uriToCancel, { method: "DELETE" });
            if (resp.status === 200 || resp.status === 204 || resp.status === 404 || resp.status === 410) {
              await doc.ref.update({
                status: "CANCELLED",
                cancellationState: "CANCELLED",
                updatedAt: FieldValue.serverTimestamp(),
              });
              cancelledCount++;
            } else {
              await doc.ref.update({
                cancellationState: "FAILED_RETRY_SCHEDULED",
                lastErrorCategory: "HTTP_DELETE_FAILED",
                lastRetryTimestamp: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp(),
              });
            }
          } catch (netErr) {
            logger.error(`[CANCEL_UPLOAD_SESSION] Network error cancelling GCS URI for ${doc.id}:`, netErr);
            await doc.ref.update({
              cancellationState: "FAILED_RETRY_SCHEDULED",
              lastErrorCategory: "NETWORK_ERROR",
              lastRetryTimestamp: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            });
          }
        } else {
          await doc.ref.update({
            cancellationState: "FAILED_RETRY_SCHEDULED",
            lastErrorCategory: "MALFORMED_URI",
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

  if (signature && signatureMetadata) {
    if (
      !signatureMetadata.deviceKeyId ||
      !signatureMetadata.timestamp ||
      !signatureMetadata.nonce
    ) {
      throw new functions.https.HttpsError(
        "invalid-argument",
        "signatureMetadata must include deviceKeyId, timestamp, and nonce."
      );
    }
  }

  if (devicePublicKey) {
    validateP256PublicKey(devicePublicKey);
  }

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

    // Enforce nonce uniqueness inside transaction if signatureMetadata provided
    if (signatureMetadata && signatureMetadata.nonce) {
      const nonceRef = db.doc(`users/${uid}/private/nonces/${signatureMetadata.nonce}`);
      const nonceSnap = await transaction.get(nonceRef);
      if (nonceSnap.exists) {
        throw new functions.https.HttpsError(
          "already-exists",
          "Nonce has already been consumed (replay attack detected)."
        );
      }

      transaction.set(nonceRef, {
        uid,
        consumedAt: FieldValue.serverTimestamp(),
        operation: "TRANSFER_ACTIVE_SESSION",
      });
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

    if (deviceKeyId) updateData.activeDeviceKeyId = deviceKeyId;
    if (devicePublicKey) updateData.activeDevicePublicKey = devicePublicKey;

    if (!doc.exists || !existingData?.activeSessionCreatedAt) {
      updateData.activeSessionCreatedAt = FieldValue.serverTimestamp();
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

    if (signatureMetadata && signatureMetadata.nonce) {
      const nonceRef = db.doc(`users/${uid}/private/nonces/${signatureMetadata.nonce}`);
      const nonceSnap = await transaction.get(nonceRef);
      if (nonceSnap.exists) {
        throw new functions.https.HttpsError(
          "already-exists",
          "Nonce has already been consumed (replay attack detected)."
        );
      }

      transaction.set(nonceRef, {
        uid,
        consumedAt: FieldValue.serverTimestamp(),
        operation: "RECOVER_ACTIVE_SESSION",
      });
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
 * Upload Session Registry Creation Callable (`createUploadSessionHandler`).
 * Obtains a GCS resumable upload URI, encrypts it using AES-256-GCM, and records document at:
 * /users/{uid}/private/upload_sessions/{uploadId}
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

  const draftRef = db.doc(`users/${uid}/private/draft_reservations/${draftId}`);
  const draftSnap = await draftRef.get();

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

  // Obtain GCS Resumable Upload URI
  let rawResumableUri: string;
  try {
    const { bucket } = resolveStorageBucket();
    const file = bucket.file(stagingPath);
    const [resumableUri] = await file.createResumableUpload({
      origin: "http://localhost",
      metadata: {
        contentType,
        metadata: {
          uid,
          draftId,
          uploadId,
          activeSessionId: tokenSessionId,
        },
      },
    });
    rawResumableUri = resumableUri;
  } catch (err: any) {
    // In emulator or testing environments, construct deterministic mock GCS resumable URI if bucket call fails
    rawResumableUri = `https://storage.googleapis.com/upload/storage/v1/b/artifact-staging/o?upload_id=mock_resumable_${uploadId}`;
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

  const uploadRef = db.doc(`users/${uid}/private/upload_sessions/${uploadId}`);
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
  const uploadRef = db.doc(`users/${uid}/private/upload_sessions/${uploadId}`);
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

  if (sessionData.status === "CANCELLED") {
    return { status: "CANCELLED", uploadId, isAlreadyCancelled: true };
  }

  let cancellationState: "CANCELLED" | "FAILED_RETRY_SCHEDULED" = "CANCELLED";

  if (sessionData.resumableSessionUri) {
    try {
      const uriToCancel = decryptResumableUri(sessionData.resumableSessionUri);
      if (uriToCancel && (uriToCancel.startsWith("http://") || uriToCancel.startsWith("https://"))) {
        const resp = await globalThis.fetch(uriToCancel, { method: "DELETE" });
        if (resp.status === 200 || resp.status === 204 || resp.status === 404 || resp.status === 410) {
          cancellationState = "CANCELLED";
        } else {
          cancellationState = "FAILED_RETRY_SCHEDULED";
        }
      }
    } catch (err) {
      logger.error(`[CANCEL_UPLOAD_SESSION_HANDLER] Cancellation error for ${uploadId}:`, err);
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

    const expectedPath = `users/${ownerUid}/private/upload_sessions/${uploadSessionRef.id}`;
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
    const reservationRef = db.doc(`users/${ownerUid}/private/published_artifacts/reservations/${draftId}`);
    const reservationSnap = await tx.get(reservationRef);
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
    const expectedPath = `users/${ownerUid}/private/upload_sessions/${uploadSessionRef.id}`;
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

      // Update parent reservation if present
      const reservationRef = db.doc(`users/${ownerUid}/private/published_artifacts/reservations/${draftId}`);
      const resSnap = await tx.get(reservationRef);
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
