import * as admin from "firebase-admin";
import { logger } from "./util/logger";

export type DeliveryStatus =
  | "PENDING"
  | "PROCESSING"
  | "SENT"
  | "RETRYABLE_FAILURE"
  | "FAILED_PERMANENT";

export interface NotificationDeliveryData {
  userId?: string;
  actorId?: string;
  followerId?: string;
  message?: string;
  artifactId?: string;
  type?: string;
  createdAt?: any;
  isRead?: boolean;
  deliveryStatus?: DeliveryStatus;
  attemptCount?: number;
  claimedAt?: any;
  leaseExpiresAt?: any;
  lastAttemptAt?: any;
  nextAttemptAt?: any;
  sentAt?: any;
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
  claimId?: string;
  fcmMessageId?: string | null;
  [key: string]: any;
}

export const LEASE_DURATION_MS = 5 * 60 * 1000; // 5 minutes
export const MAX_RETRIES = 5;
export const STALE_PENDING_THRESHOLD_MS = 60 * 1000; // 1 minute

/**
 * Safely parses various Timestamp representation types (Firestore Timestamp, Date, epoch number)
 * into milliseconds. Returns null if invalid or missing.
 */
export function toMillis(val: any): number | null {
  if (val === null || val === undefined) return null;
  if (typeof val.toMillis === "function") return val.toMillis();
  if (val instanceof Date) return val.getTime();
  if (typeof val === "number" && !isNaN(val)) return val;
  return null;
}

/**
 * Determines whether an error returned by FCM (or system) represents a permanent failure
 * where retrying is futile.
 */
export function isPermanentFcmError(error: any): boolean {
  if (!error) return false;
  const code = typeof error === "string" ? error : (error.code || error.message || "");
  const permanentCodes = [
    "messaging/registration-token-not-registered",
    "messaging/invalid-registration-token",
    "messaging/invalid-argument",
    "messaging/invalid-recipient",
    "messaging/payload-size-limit-exceeded",
    "messaging/sender-id-mismatch",
    "messaging/third-party-auth-error",
    "NO_FCM_TOKEN",
    "MISSING_USER_ID",
  ];
  return permanentCodes.some((p) => code.includes(p));
}

/**
 * Calculates exponential backoff in milliseconds based on attempt count.
 */
export function getRetryBackoffMs(attemptCount: number): number {
  const exponent = Math.max(0, Math.min(attemptCount - 1, 4));
  return 60 * 1000 * Math.pow(2, exponent);
}

/**
 * Transactionally updates status fields on a notification document ONLY if the currently persisted claimId
 * matches the worker's original claimId. Rejection protects against delayed workers overwriting newer claims.
 */
export async function updateNotificationStatusWithClaim(
  db: admin.firestore.Firestore,
  notificationId: string,
  claimId: string,
  updateFields: Partial<NotificationDeliveryData>
): Promise<boolean> {
  const docRef = db.collection("notifications").doc(notificationId);
  return db.runTransaction(async (transaction) => {
    const snap = await transaction.get(docRef);
    if (!snap.exists) return false;
    const data = (snap.data() || {}) as NotificationDeliveryData;
    if (data.claimId !== claimId) {
      logger.warn(
        `[NOTIFICATION_DELIVERY] Stale worker update rejected | NotifID=${notificationId} | WorkerClaim=${claimId} | CurrentClaim=${data.claimId}`
      );
      return false;
    }
    transaction.update(docRef, updateFields);
    return true;
  });
}

/**
 * Transactionally acquires an exclusive delivery lease on a notification document.
 * Prevents concurrent workers from claiming active leases and enforces maximum retry exhaustion.
 */
export async function acquireNotificationDeliveryLease(
  db: admin.firestore.Firestore,
  notificationId: string,
  nowMs: number = Date.now(),
  leaseDurationMs: number = LEASE_DURATION_MS,
  maxRetries: number = MAX_RETRIES
): Promise<{
  status: "CLAIMED" | "NOT_FOUND" | "TERMINAL" | "LEASE_ACTIVE" | "BACKOFF_ACTIVE" | "MAX_RETRIES_EXHAUSTED";
  claimId?: string;
  attemptCount?: number;
  data?: NotificationDeliveryData;
  leaseExpiresAtMs?: number;
  retryEligibleAtMs?: number;
}> {
  const docRef = db.collection("notifications").doc(notificationId);

  return db.runTransaction(async (transaction) => {
    const snap = await transaction.get(docRef);
    if (!snap.exists) {
      return { status: "NOT_FOUND" };
    }

    const data = (snap.data() || {}) as NotificationDeliveryData;
    const currentStatus: DeliveryStatus = data.deliveryStatus || "PENDING";
    const currentAttempts = typeof data.attemptCount === "number" ? data.attemptCount : 0;

    if (currentStatus === "SENT" || currentStatus === "FAILED_PERMANENT") {
      return { status: "TERMINAL", data };
    }

    if (currentStatus === "PROCESSING") {
      const leaseExpiresAtMs = toMillis(data.leaseExpiresAt);
      if (leaseExpiresAtMs !== null && leaseExpiresAtMs > nowMs) {
        return { status: "LEASE_ACTIVE", data, leaseExpiresAtMs };
      }
    }

    if (currentStatus === "RETRYABLE_FAILURE") {
      const lastAttemptAtMs = toMillis(data.lastAttemptAt);
      if (lastAttemptAtMs !== null) {
        const backoffMs = getRetryBackoffMs(currentAttempts);
        const retryEligibleAtMs = lastAttemptAtMs + backoffMs;
        if (nowMs < retryEligibleAtMs) {
          return { status: "BACKOFF_ACTIVE", data, retryEligibleAtMs };
        }
      }
    }

    if (currentAttempts >= maxRetries) {
      transaction.update(docRef, {
        deliveryStatus: "FAILED_PERMANENT",
        lastErrorCode: "MAX_RETRIES_EXHAUSTED",
        lastErrorMessage: `Maximum retries (${maxRetries}) exhausted`,
        lastAttemptAt: admin.firestore.Timestamp.fromMillis(nowMs),
      });
      return { status: "MAX_RETRIES_EXHAUSTED", attemptCount: currentAttempts, data };
    }

    const newAttemptCount = currentAttempts + 1;
    const newLeaseExpiresAtMs = nowMs + leaseDurationMs;
    const claimId = `claim_${nowMs}_${Math.random().toString(36).substring(2, 9)}`;

    transaction.update(docRef, {
      deliveryStatus: "PROCESSING",
      attemptCount: newAttemptCount,
      claimedAt: admin.firestore.Timestamp.fromMillis(nowMs),
      leaseExpiresAt: admin.firestore.Timestamp.fromMillis(newLeaseExpiresAtMs),
      lastAttemptAt: admin.firestore.Timestamp.fromMillis(nowMs),
      claimId: claimId,
    });

    return {
      status: "CLAIMED",
      claimId,
      attemptCount: newAttemptCount,
      data,
    };
  });
}

/**
 * Handles the complete delivery workflow for a claimed notification.
 * Resolves FCM push payload, dispatches message, and transactionally/durably updates status.
 */
export async function processNotificationDelivery(
  db: admin.firestore.Firestore,
  notificationId: string,
  options?: {
    messagingOverride?: any;
    nowMsOverride?: number;
    simulateFirestoreUpdateFailurePostFcm?: boolean;
    simulateWorkerCrashBeforeFcm?: boolean;
  }
): Promise<{
  status: string;
  claimId?: string;
  errorCode?: string | null;
  errorMessage?: string | null;
}> {
  const nowMs = options?.nowMsOverride || Date.now();
  const claimResult = await acquireNotificationDeliveryLease(db, notificationId, nowMs);

  if (claimResult.status !== "CLAIMED") {
    return { status: claimResult.status };
  }

  const claimId = claimResult.claimId!;
  const data = claimResult.data!;

  if (options?.simulateWorkerCrashBeforeFcm) {
    logger.info(`[NOTIFICATION_DELIVERY] Simulated worker crash before FCM send | NotifID=${notificationId}`);
    return { status: "WORKER_CRASHED_BEFORE_FCM", claimId };
  }

  const userId = data.userId;
  if (!userId) {
    const updated = await updateNotificationStatusWithClaim(db, notificationId, claimId, {
      deliveryStatus: "FAILED_PERMANENT",
      lastErrorCode: "MISSING_USER_ID",
      lastErrorMessage: "Notification missing recipient userId",
      lastAttemptAt: admin.firestore.Timestamp.fromMillis(nowMs),
    });
    if (!updated) {
      return { status: "STALE_CLAIM_REJECTED", claimId, errorCode: "MISSING_USER_ID" };
    }
    return { status: "FAILED_PERMANENT", errorCode: "MISSING_USER_ID" };
  }

  // 1. Retrieve recipient FCM token
  const userSettingsDoc = await db
    .collection("users")
    .doc(userId)
    .collection("private")
    .doc("settings")
    .get();

  const fcmToken = userSettingsDoc.data()?.fcmToken;

  if (!fcmToken || typeof fcmToken !== "string" || fcmToken.trim().length === 0) {
    logger.info(`[FCM] No token found for user ${userId} | NotifID=${notificationId}`);
    const updated = await updateNotificationStatusWithClaim(db, notificationId, claimId, {
      deliveryStatus: "FAILED_PERMANENT",
      lastErrorCode: "NO_FCM_TOKEN",
      lastErrorMessage: `No FCM token found for user ${userId}`,
      lastAttemptAt: admin.firestore.Timestamp.fromMillis(nowMs),
    });
    if (!updated) {
      return { status: "STALE_CLAIM_REJECTED", claimId, errorCode: "NO_FCM_TOKEN" };
    }
    return { status: "FAILED_PERMANENT", errorCode: "NO_FCM_TOKEN" };
  }

  // 2. Map notification data to FCM payload
  const parts = (data.message || "").split("|");
  const key = parts[0];

  let title = "myArtifact";
  let body = "New activity on your profile ✨";

  if (key === "RESONANCE") {
    title = "New Resonance";
    body = "Someone resonated with your Artifact.";
  } else if (key === "COMMENT") {
    const artifactTitle = parts[1] || "your artifact";
    title = "New Comment";
    body = `Someone shared a thought on "${artifactTitle}" 💬`;
  } else if (key === "PRESENCE_RESONATED") {
    title = "New Presence";
    body = "Someone started following your journey ✨";
  } else if (key === "NEW_ARTIFACT") {
    title = "Artifact Published";
    const artifactTitle = parts[1] || "Your artifact";
    body = `"${artifactTitle}" is now live and resonating.`;
  } else if (key === "SAVED" || data.type === "SAVED") {
    title = "Artifact Saved";
    const count = typeof data.count === "number" ? data.count : (parseInt(parts[1], 10) || 1);
    const artifactTitle = (parts.length > 2 ? parts[2] : "") || "";
    if (count <= 1) {
      body = artifactTitle ? `Someone saved "${artifactTitle}".` : "Someone saved your Artifact.";
    } else {
      body = artifactTitle ? `"${artifactTitle}" was saved ${count} times.` : `Your Artifact was saved ${count} times.`;
    }
  }

  const message: admin.messaging.Message = {
    token: fcmToken.trim(),
    data: {
      title: title,
      body: body,
      message: body,
      artifactId: data.artifactId || "",
      userId: data.actorId || data.followerId || "",
      actorId: data.actorId || data.followerId || "",
      recipientId: userId,
      notificationType: data.type || "",
      notificationId: notificationId,
      channelId: key === "PRESENCE_RESONATED" ? "resonances_channel" : "interactions_channel",
    },
    android: {
      ttl: 6 * 24 * 60 * 60 * 1000, // 6 days in milliseconds (518,400,000 ms)
      priority: key === "PRESENCE_RESONATED" ? "normal" : "high",
    },
  };

  try {
    let fcmResponse: string;

    if (options?.messagingOverride) {
      fcmResponse = await options.messagingOverride.send(message);
    } else if (process.env.FUNCTIONS_EMULATOR === "true") {
      logger.info(`[FCM] Emulator mode active - simulated send for ${notificationId}`);
      fcmResponse = `projects/demo-test/messages/simulated_${notificationId}`;
    } else {
      fcmResponse = await admin.messaging().send(message);
    }

    if (options?.simulateFirestoreUpdateFailurePostFcm) {
      throw new Error("Simulated Firestore update failure after FCM send");
    }

    const updated = await updateNotificationStatusWithClaim(db, notificationId, claimId, {
      deliveryStatus: "SENT",
      sentAt: admin.firestore.Timestamp.fromMillis(nowMs),
      lastErrorCode: null,
      lastErrorMessage: null,
      fcmMessageId: fcmResponse,
    });

    if (!updated) {
      return { status: "STALE_CLAIM_REJECTED", claimId };
    }

    return { status: "SENT" };
  } catch (error: any) {
    if (options?.simulateFirestoreUpdateFailurePostFcm) {
      logger.warn(`[FCM] Post-send Firestore update failed (Simulated) | NotifID=${notificationId}`);
      return { status: "FIRESTORE_UPDATE_FAILED_POST_FCM", errorCode: "FIRESTORE_UPDATE_FAILED" };
    }

    const isPermanent = isPermanentFcmError(error);
    const errorCode = error?.code || (isPermanent ? "PERMANENT_ERROR" : "RETRYABLE_ERROR");
    const errorMessage = error?.message || String(error);

    const newStatus: DeliveryStatus = isPermanent ? "FAILED_PERMANENT" : "RETRYABLE_FAILURE";
    const currentAttempt = claimResult.attemptCount || 1;
    const backoffMs = getRetryBackoffMs(currentAttempt);

    try {
      const updateFields: Partial<NotificationDeliveryData> = {
        deliveryStatus: newStatus,
        lastErrorCode: errorCode,
        lastErrorMessage: errorMessage,
        lastAttemptAt: admin.firestore.Timestamp.fromMillis(nowMs),
      };
      if (newStatus === "RETRYABLE_FAILURE") {
        updateFields.nextAttemptAt = admin.firestore.Timestamp.fromMillis(nowMs + backoffMs);
      }
      const updated = await updateNotificationStatusWithClaim(db, notificationId, claimId, updateFields);
      if (!updated) {
        return { status: "STALE_CLAIM_REJECTED", claimId, errorCode, errorMessage };
      }
    } catch (updateErr: any) {
      logger.error(`[FCM] Status update error after FCM failure | NotifID=${notificationId}`, updateErr);
    }

    return {
      status: newStatus,
      errorCode,
      errorMessage,
    };
  }
}

/**
 * Scans for stranded, expired, or retryable notification delivery records and re-executes delivery.
 */
export async function recoverExpiredNotificationLeases(
  db: admin.firestore.Firestore,
  options?: {
    nowMsOverride?: number;
    messagingOverride?: any;
    batchSize?: number;
  }
): Promise<{
  scannedCount: number;
  claimedCount: number;
  sentCount: number;
  failedCount: number;
}> {
  const nowMs = options?.nowMsOverride || Date.now();
  const batchSize = options?.batchSize || 100;

  let scannedCount = 0;
  let claimedCount = 0;
  let sentCount = 0;
  let failedCount = 0;

  const candidateDocIds = new Set<string>();

  // 1. Expired PROCESSING leases
  const processingSnap = await db
    .collection("notifications")
    .where("deliveryStatus", "==", "PROCESSING")
    .limit(batchSize)
    .get();

  processingSnap.docs.forEach((doc) => {
    const data = doc.data();
    const leaseExpiresAtMs = toMillis(data.leaseExpiresAt);
    if (leaseExpiresAtMs === null || leaseExpiresAtMs <= nowMs) {
      candidateDocIds.add(doc.id);
    }
  });

  // 2. RETRYABLE_FAILURE (filtered in Firestore by nextAttemptAt <= nowTs)
  const nowTs = admin.firestore.Timestamp.fromMillis(nowMs);

  const retryableSnap = await db
    .collection("notifications")
    .where("deliveryStatus", "==", "RETRYABLE_FAILURE")
    .where("nextAttemptAt", "<=", nowTs)
    .orderBy("nextAttemptAt", "asc")
    .limit(batchSize)
    .get();

  retryableSnap.docs.forEach((doc) => {
    candidateDocIds.add(doc.id);
  });

  // 3. Stale PENDING created before cutoff
  const stalePendingCutoffMs = nowMs - STALE_PENDING_THRESHOLD_MS;
  const stalePendingCutoffTs = admin.firestore.Timestamp.fromMillis(stalePendingCutoffMs);

  const pendingSnap = await db
    .collection("notifications")
    .where("deliveryStatus", "==", "PENDING")
    .where("createdAt", "<=", stalePendingCutoffTs)
    .limit(batchSize)
    .get();

  pendingSnap.docs.forEach((doc) => {
    const data = doc.data();
    const status = data.deliveryStatus || "PENDING";
    if (status === "PENDING") {
      candidateDocIds.add(doc.id);
    }
  });

  scannedCount = candidateDocIds.size;

  for (const docId of candidateDocIds) {
    if (claimedCount >= batchSize) break;

    const result = await processNotificationDelivery(db, docId, {
      messagingOverride: options?.messagingOverride,
      nowMsOverride: nowMs,
    });

    if (result.status === "SENT") {
      claimedCount++;
      sentCount++;
    } else if (result.status === "FAILED_PERMANENT" || result.status === "RETRYABLE_FAILURE") {
      claimedCount++;
      failedCount++;
    }
  }

  return { scannedCount, claimedCount, sentCount, failedCount };
}

export interface BackfillMigrationReport {
  scannedCount: number;
  migratedCount: number;
  exhaustedCount: number;
  malformedCount: number;
  unmodifiedCount: number;
  malformedDetails: Array<{ id: string; reason: string }>;
}

/**
 * Controlled backfill strategy for legacy RETRYABLE_FAILURE notification documents missing `nextAttemptAt`.
 * Derives due timestamp from trustworthy `lastAttemptAt` and `attemptCount`.
 * Transitions exhausted documents (attemptCount >= MAX_RETRIES) to FAILED_PERMANENT.
 * Reports and skips malformed records without inventing timestamps.
 */
export async function backfillLegacyRetryNotifications(
  db: admin.firestore.Firestore,
  options?: {
    batchSize?: number;
    dryRun?: boolean;
    nowMsOverride?: number;
  }
): Promise<BackfillMigrationReport> {
  const batchSize = options?.batchSize || 500;
  const dryRun = options?.dryRun ?? false;

  const snap = await db
    .collection("notifications")
    .where("deliveryStatus", "==", "RETRYABLE_FAILURE")
    .limit(batchSize)
    .get();

  let scannedCount = 0;
  let migratedCount = 0;
  let exhaustedCount = 0;
  let malformedCount = 0;
  let unmodifiedCount = 0;
  const malformedDetails: Array<{ id: string; reason: string }> = [];

  const batch = db.batch();
  let batchOps = 0;

  for (const doc of snap.docs) {
    scannedCount++;
    const data = (doc.data() || {}) as NotificationDeliveryData;

    if (data.nextAttemptAt !== undefined && data.nextAttemptAt !== null) {
      unmodifiedCount++;
      continue;
    }

    const attemptCount = typeof data.attemptCount === "number" ? data.attemptCount : null;
    const lastAttemptAtMs = toMillis(data.lastAttemptAt);

    if (attemptCount !== null && attemptCount >= MAX_RETRIES) {
      exhaustedCount++;
      if (!dryRun) {
        batch.update(doc.ref, {
          deliveryStatus: "FAILED_PERMANENT",
          lastErrorCode: "MAX_RETRIES_EXHAUSTED",
          lastErrorMessage: `Maximum retries (${MAX_RETRIES}) exhausted during legacy migration`,
        });
        batchOps++;
      }
      logger.info(
        `[LEGACY_BACKFILL] Transitioned exhausted legacy retry notification | NotifID=${doc.id} | AttemptCount=${attemptCount}`
      );
      continue;
    }

    if (attemptCount === null || attemptCount < 1 || lastAttemptAtMs === null) {
      malformedCount++;
      const reason = `Malformed legacy record: attemptCount=${data.attemptCount}, lastAttemptAt=${data.lastAttemptAt}`;
      malformedDetails.push({ id: doc.id, reason });
      logger.warn(`[LEGACY_BACKFILL] Malformed legacy notification skipped | NotifID=${doc.id} | ${reason}`);
      continue;
    }

    const backoffMs = getRetryBackoffMs(attemptCount);
    const nextAttemptAtMs = lastAttemptAtMs + backoffMs;
    const nextAttemptAtTs = admin.firestore.Timestamp.fromMillis(nextAttemptAtMs);

    migratedCount++;
    if (!dryRun) {
      batch.update(doc.ref, {
        nextAttemptAt: nextAttemptAtTs,
      });
      batchOps++;
    }
  }

  if (batchOps > 0 && !dryRun) {
    await batch.commit();
  }

  return {
    scannedCount,
    migratedCount,
    exhaustedCount,
    malformedCount,
    unmodifiedCount,
    malformedDetails,
  };
}
