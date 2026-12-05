import * as admin from "firebase-admin";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import * as functions from "firebase-functions/v1";
import * as crypto from "crypto";
import { logger } from "./util/logger";

/**
 * 14-day retention window for saved artifact idempotency records.
 */
export const IDEMPOTENCY_EXPIRY_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Maximum retry attempts for bounded CAS operations.
 */
export const MAX_CAS_RETRIES = 8;

export type SavedAggregationStatus =
  | "SUCCESS"
  | "REJECTED"
  | "ALREADY_PROCESSED";

export type SavedRelationshipState = "ACTIVE" | "DELETED";

export interface SavedAggregationOutcome {
  status: SavedAggregationStatus;
  outcome: string;
  userId: string;
  artifactId: string;
  delta?: number;
  anomaly?: string;
  nextSavedCount?: number;
  notificationAction?: string;
  notificationId?: string;
  notificationCount?: number;
  diagnostic?: Record<string, unknown>;
}

export interface SavedAggregationOptions {
  nowMs?: number;
  barrierAfterRead?: (tx: admin.firestore.Transaction) => Promise<void>;
}

/**
 * Computes deterministic SHA-256 hash of `${userId}\0${artifactId}`.
 * Serves as document ID in `saved_relationship_states`.
 */
export function hashRelationshipKey(userId: string, artifactId: string): string {
  return crypto.createHash("sha256").update(`${userId}\0${artifactId}`, "utf8").digest("hex");
}

/**
 * Computes deterministic SHA-256 hash of the trimmed eventId.
 * Serves as document ID suffix in `idempotency_keys/saved_write_{hash}`.
 */
export function hashEventId(eventId: string): string {
  return crypto.createHash("sha256").update(eventId.trim(), "utf8").digest("hex");
}

/**
 * Computes deterministic SHA-256 hash of `${creatorId}\0${artifactId}`.
 * Serves as document ID in `saved_notification_groups`.
 */
export function hashNotificationGroupKey(creatorId: string, artifactId: string): string {
  return crypto.createHash("sha256").update(`${creatorId}\0${artifactId}`, "utf8").digest("hex");
}

/**
 * Formats grouped saved notification message.
 * Schema: `SAVED|{count}|{artifactTitle}`
 */
export function formatSavedMessage(count: number, artifactTitle?: string): string {
  return `SAVED|${count}|${artifactTitle || ""}`;
}

/**
 * RFC 3339 strict regex: YYYY-MM-DDTHH:mm:ss[.fraction](Z|[+-]HH:mm)
 */
const RFC3339_REGEX = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([zZ])|([+-])(\d{2}):?(\d{2}))$/;

/**
 * Pure integer computation of days since Unix epoch (1970-01-01) for civil calendar.
 * Never constructs or converts through JavaScript Date.
 */
function daysFromCivil(y: number, m: number, d: number): number {
  let year = y;
  if (m <= 2) {
    year -= 1;
  }
  const era = Math.floor((year >= 0 ? year : year - 399) / 400);
  const yoe = year - era * 400; // [0, 399]
  const doy = Math.floor((153 * (m > 2 ? m - 3 : m + 9) + 2) / 5) + d - 1; // [0, 365]
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy; // [0, 146096]
  return era * 146097 + doe - 719468;
}

/**
 * Parses an RFC 3339 timestamp string directly with up to 9 decimal places of nanosecond precision.
 * Strict rules:
 * - Preserves up to 9 fractional-second digits.
 * - Never converts through JavaScript Date.
 * - Rejects malformed strings by returning null.
 */
export function parseRfc3339Timestamp(
  dateStr: string
): { timestamp: Timestamp; seconds: number; nanoseconds: number } | null {
  if (typeof dateStr !== "string") return null;
  const m = RFC3339_REGEX.exec(dateStr.trim());
  if (!m) return null;

  const year = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  const hour = parseInt(m[4], 10);
  const minute = parseInt(m[5], 10);
  const second = parseInt(m[6], 10);

  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  if (hour < 0 || hour > 23) return null;
  if (minute < 0 || minute > 59) return null;
  if (second < 0 || second > 60) return null;

  // Fraction up to 9 digits (nanoseconds)
  let nanoseconds = 0;
  if (m[7]) {
    const fracPadded = m[7].slice(0, 9).padEnd(9, "0");
    nanoseconds = parseInt(fracPadded, 10);
    if (isNaN(nanoseconds) || nanoseconds < 0 || nanoseconds >= 1_000_000_000) {
      return null;
    }
  }

  // Timezone offset
  let offsetSeconds = 0;
  if (m[9]) {
    const tzSign = m[9] === "+" ? 1 : -1;
    const tzHours = parseInt(m[10], 10);
    const tzMinutes = parseInt(m[11], 10);
    if (tzHours < 0 || tzHours > 23 || tzMinutes < 0 || tzMinutes > 59) {
      return null;
    }
    offsetSeconds = tzSign * (tzHours * 3600 + tzMinutes * 60);
  }

  const days = daysFromCivil(year, month, day);
  const seconds = days * 86400 + hour * 3600 + minute * 60 + second - offsetSeconds;

  const timestamp = new Timestamp(seconds, nanoseconds);
  return { timestamp, seconds, nanoseconds };
}

/**
 * Authoritative lexicographical comparison of commit timestamps using integer seconds and nanoseconds.
 * Returns:
 *  -1 if (sec1, nano1) < (sec2, nano2)
 *   0 if (sec1, nano1) === (sec2, nano2)
 *  +1 if (sec1, nano1) > (sec2, nano2)
 */
export function compareCommitTimes(
  sec1: number,
  nano1: number,
  sec2: number,
  nano2: number
): number {
  if (sec1 !== sec2) {
    return sec1 < sec2 ? -1 : 1;
  }
  if (nano1 !== nano2) {
    return nano1 < nano2 ? -1 : 1;
  }
  return 0;
}

/**
 * Extracts authoritative commit timestamp:
 * - Create/Update: uses change.after.updateTime.
 * - Delete: parses context.timestamp directly as RFC 3339.
 *   NEVER uses change.before.updateTime.
 * Returns null if timestamp is missing or malformed.
 */
export function extractCommitTime(
  change: functions.Change<admin.firestore.DocumentSnapshot>,
  context: functions.EventContext
): { timestamp: Timestamp; seconds: number; nanoseconds: number } | null {
  if (change.after.exists) {
    const updateTime = change.after.updateTime;
    if (
      !updateTime ||
      typeof updateTime.seconds !== "number" ||
      typeof updateTime.nanoseconds !== "number"
    ) {
      return null;
    }
    return {
      timestamp: updateTime,
      seconds: updateTime.seconds,
      nanoseconds: updateTime.nanoseconds,
    };
  } else {
    const rawTimestamp = context.timestamp;
    if (!rawTimestamp || typeof rawTimestamp !== "string") {
      return null;
    }
    return parseRfc3339Timestamp(rawTimestamp);
  }
}

/**
 * Authoritative Saved Artifact Count Aggregation Transaction.
 *
 * Implements strict reads-before-writes transactional structure:
 * 1. Concurrently read:
 *    - idempotency_keys/saved_write_{eventId}
 *    - saved_relationship_states/{sha256(uid + NUL + artifactId)}
 *    - artifacts/{artifactId}
 * 2. Complete all eligibility, ordering, and transition decisions.
 * 3. Commit atomic updates:
 *    - Monotonic relationship ledger
 *    - Artifact aggregate savedCount (if artifact exists and mutation/init required)
 *    - Event idempotency marker with 14-day TTL
 */
export async function aggregateSavedArtifactTx(
  db: admin.firestore.Firestore,
  change: functions.Change<admin.firestore.DocumentSnapshot>,
  context: functions.EventContext,
  options?: SavedAggregationOptions
): Promise<SavedAggregationOutcome> {
  const userId =
    context.params?.uid ||
    (change.after.exists ?
      change.after.ref.parent.parent?.id :
      change.before.ref.parent.parent?.id) ||
    "";
  const artifactId =
    context.params?.artifactId ||
    (change.after.exists ? change.after.id : change.before.id) ||
    "";

  if (!userId || !artifactId) {
    logger.error(`[SAVED_AGGREGATE] Missing route params: uid=${userId}, artifactId=${artifactId}`);
    return {
      status: "REJECTED",
      outcome: "INVALID_PARAMETERS",
      anomaly: "INVALID_PARAMETERS",
      userId,
      artifactId,
    };
  }

  // Strict Event Identity Validation: Non-empty string required, no Date.now() fallback
  if (typeof context.eventId !== "string" || context.eventId.trim().length === 0) {
    logger.error(
      `[SAVED_AGGREGATE] MISSING_EVENT_ID anomaly | rawEventId=${String(context.eventId)} | userId=${userId} | artifactId=${artifactId}`
    );
    try {
      await db.collection("admin_alerts").add({
        type: "OPERATIONAL_ANOMALY",
        anomaly: "MISSING_EVENT_ID",
        userId,
        artifactId,
        rawEventId: context.eventId ?? null,
        rawTimestamp: context.timestamp ?? null,
        severity: "HIGH",
        createdAt: FieldValue.serverTimestamp(),
        acknowledged: false,
      });
    } catch (alertErr) {
      logger.error("[SAVED_AGGREGATE] Failed to record MISSING_EVENT_ID alert:", alertErr);
    }
    return {
      status: "REJECTED",
      outcome: "MISSING_EVENT_ID",
      anomaly: "MISSING_EVENT_ID",
      userId,
      artifactId,
    };
  }

  const rawEventId = context.eventId.trim();
  const eventIdHash = hashEventId(rawEventId);
  const idempotencyKey = `saved_write_${eventIdHash}`;
  const idempotencyRef = db.collection("idempotency_keys").doc(idempotencyKey);

  const nowMs = options?.nowMs ?? Date.now();
  const expiresAt = Timestamp.fromMillis(nowMs + IDEMPOTENCY_EXPIRY_MS);

  // Mandatory Timestamp Validation
  const commitTime = extractCommitTime(change, context);
  if (!commitTime) {
    logger.error(
      `[SAVED_AGGREGATE] Malformed or missing timestamp | eventId=${context.eventId} | raw=${context.timestamp}`
    );
    try {
      await idempotencyRef.set({
        status: "REJECTED",
        type: "SAVED_ARTIFACT",
        outcome: "MALFORMED_TIMESTAMP",
        anomaly: "MALFORMED_TIMESTAMP",
        userId,
        artifactId,
        rawTimestamp: context.timestamp ?? null,
        completedAt: FieldValue.serverTimestamp(),
        expiresAt,
      });
    } catch (e) {
      logger.error("[SAVED_AGGREGATE] Failed to record malformed timestamp rejection:", e);
    }
    return {
      status: "REJECTED",
      outcome: "MALFORMED_TIMESTAMP",
      anomaly: "MALFORMED_TIMESTAMP",
      userId,
      artifactId,
    };
  }

  const relationshipKey = hashRelationshipKey(userId, artifactId);
  const ledgerRef = db.collection("saved_relationship_states").doc(relationshipKey);
  const artifactRef = db.collection("artifacts").doc(artifactId);

  return await db.runTransaction(async (transaction) => {
    // -------------------------------------------------------------
    // READ PHASE: All reads executed concurrently via Promise.all
    // -------------------------------------------------------------
    const [idempotencyDoc, ledgerDoc, artifactDoc] = await Promise.all([
      transaction.get(idempotencyRef),
      transaction.get(ledgerRef),
      transaction.get(artifactRef),
    ]);

    if (options?.barrierAfterRead) {
      await options.barrierAfterRead(transaction);
    }

    // -------------------------------------------------------------
    // DECISION PHASE: No writes performed until all decisions complete
    // -------------------------------------------------------------

    // 1. Event Idempotency Check
    if (idempotencyDoc.exists) {
      const existingData = idempotencyDoc.data() || {};
      if (existingData.status === "SUCCESS") {
        logger.info(`[SAVED_AGGREGATE] Already aggregated (SUCCESS) | eventId=${context.eventId}`);
        return {
          status: "ALREADY_PROCESSED",
          outcome: existingData.outcome || "ALREADY_PROCESSED",
          userId,
          artifactId,
          delta: existingData.delta ?? 0,
          nextSavedCount: existingData.nextSavedCount,
        };
      }
      if (existingData.status === "REJECTED") {
        logger.info(`[SAVED_AGGREGATE] Already permanently REJECTED | eventId=${context.eventId}`);
        return {
          status: "REJECTED",
          outcome: existingData.outcome || "ALREADY_REJECTED",
          anomaly: existingData.anomaly,
          userId,
          artifactId,
        };
      }
    }

    // 2. Desired State
    const isDelete = !change.after.exists;
    const desiredState: SavedRelationshipState = isDelete ? "DELETED" : "ACTIVE";

    // 3. Monotonic Ordering vs Relationship Ledger
    let prevActive = false;
    let isStale = false;
    let isSameTime = false;
    let isSameState = false;

    if (ledgerDoc.exists) {
      const ledgerData = ledgerDoc.data() || {};
      const storedState = ledgerData.state as SavedRelationshipState;
      prevActive = storedState === "ACTIVE";

      const storedSec =
        typeof ledgerData.lastCommitSeconds === "number" ?
          ledgerData.lastCommitSeconds :
          ledgerData.lastCommitTime?.seconds;
      const storedNano =
        typeof ledgerData.lastCommitNanoseconds === "number" ?
          ledgerData.lastCommitNanoseconds :
          ledgerData.lastCommitTime?.nanoseconds;

      if (storedSec !== undefined && storedNano !== undefined) {
        const cmp = compareCommitTimes(
          commitTime.seconds,
          commitTime.nanoseconds,
          storedSec,
          storedNano
        );
        if (cmp < 0) {
          isStale = true;
        } else if (cmp === 0) {
          isSameTime = true;
          isSameState = desiredState === storedState;
        }
      }
    }

    // Stale Event Suppression: incoming event is older than latest recorded commit
    if (isStale) {
      logger.warn(
        `[SAVED_AGGREGATE] Stale event suppressed | eventId=${context.eventId} | incoming=(${commitTime.seconds}, ${commitTime.nanoseconds})`
      );
      transaction.set(idempotencyRef, {
        status: "SUCCESS",
        type: "SAVED_ARTIFACT",
        outcome: "STALE_SUPPRESSED",
        userId,
        artifactId,
        delta: 0,
        eventCommitTime: commitTime.timestamp,
        completedAt: FieldValue.serverTimestamp(),
        expiresAt,
      });
      return {
        status: "SUCCESS",
        outcome: "STALE_SUPPRESSED",
        userId,
        artifactId,
        delta: 0,
      };
    }

    // Equal Timestamps
    if (isSameTime) {
      if (isSameState) {
        logger.info(`[SAVED_AGGREGATE] Duplicate no-op at equal timestamp | eventId=${context.eventId}`);
        transaction.set(idempotencyRef, {
          status: "SUCCESS",
          type: "SAVED_ARTIFACT",
          outcome: "DUPLICATE_NOOP",
          userId,
          artifactId,
          delta: 0,
          eventCommitTime: commitTime.timestamp,
          completedAt: FieldValue.serverTimestamp(),
          expiresAt,
        });
        return {
          status: "SUCCESS",
          outcome: "DUPLICATE_NOOP",
          userId,
          artifactId,
          delta: 0,
        };
      } else {
        logger.error(
          `[SAVED_AGGREGATE] SAME_TIMESTAMP_CONFLICT anomaly | eventId=${context.eventId} | desired=${desiredState}`
        );
        transaction.set(idempotencyRef, {
          status: "REJECTED",
          type: "SAVED_ARTIFACT",
          outcome: "SAME_TIMESTAMP_CONFLICT",
          anomaly: "SAME_TIMESTAMP_CONFLICT",
          userId,
          artifactId,
          eventCommitTime: commitTime.timestamp,
          completedAt: FieldValue.serverTimestamp(),
          expiresAt,
        });
        return {
          status: "REJECTED",
          outcome: "SAME_TIMESTAMP_CONFLICT",
          anomaly: "SAME_TIMESTAMP_CONFLICT",
          userId,
          artifactId,
        };
      }
    }

    // 4. Missing Artifact Handling
    if (!artifactDoc.exists) {
      logger.warn(`[SAVED_AGGREGATE] Target Artifact missing | artifactId=${artifactId}`);
      if (desiredState === "DELETED") {
        // Preserve DELETED tombstone to prevent delayed events from resurrecting relationship
        transaction.set(ledgerRef, {
          userId,
          artifactId,
          state: "DELETED",
          lastCommitTime: commitTime.timestamp,
          lastCommitSeconds: commitTime.seconds,
          lastCommitNanoseconds: commitTime.nanoseconds,
          lastEventId: context.eventId,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      // Never recreate artifact or create phantom ACTIVE ledger
      transaction.set(idempotencyRef, {
        status: "SUCCESS",
        type: "SAVED_ARTIFACT",
        outcome: "ARTIFACT_MISSING",
        anomaly: "ARTIFACT_MISSING",
        userId,
        artifactId,
        delta: 0,
        eventCommitTime: commitTime.timestamp,
        completedAt: FieldValue.serverTimestamp(),
        expiresAt,
      });
      return {
        status: "SUCCESS",
        outcome: "ARTIFACT_MISSING",
        anomaly: "ARTIFACT_MISSING",
        userId,
        artifactId,
        delta: 0,
      };
    }

    // 5. Transition Delta & Counter Calculation
    // ACTIVE -> ACTIVE: 0
    // DELETED -> DELETED: 0
    // DELETED -> ACTIVE: +1
    // ACTIVE -> DELETED: -1
    const nextActive = desiredState === "ACTIVE";
    const delta = (nextActive ? 1 : 0) - (prevActive ? 1 : 0);

    const artifactData = artifactDoc.data() || {};
    const currentSavedCount =
      typeof artifactData.savedCount === "number" ? artifactData.savedCount : 0;
    const needsInitialization = artifactData.savedCount === undefined;

    let nextCount = currentSavedCount + delta;
    let anomaly: string | undefined;

    if (nextCount < 0) {
      anomaly = "NEGATIVE_CLAMP";
      logger.error(
        `[SAVED_AGGREGATE] NEGATIVE_CLAMP anomaly: current=${currentSavedCount}, delta=${delta} | artifactId=${artifactId}`
      );
      nextCount = 0;
    }

    // -------------------------------------------------------------
    // DECISION PHASE: Grouped Notification Eligibility & Resolution
    // (All additional reads performed before ANY writes)
    // -------------------------------------------------------------
    let notificationAction: "CREATE_FIRST_GENERATION" | "CREATE_NEW_GENERATION" | "INCREMENT_EXISTING" | undefined;
    let targetNotificationId: string | undefined;
    let targetNotificationRef: admin.firestore.DocumentReference | undefined;
    let targetNotificationCount: number | undefined;
    let targetGeneration: number | undefined;
    let resolvedCreatorId: string | undefined;
    let notificationGroupRef: admin.firestore.DocumentReference | undefined;
    let notificationGroupId: string | undefined;

    if (delta === 1) {
      // 1. Resolve Creator
      let creatorId = (typeof artifactData.userId === "string" && artifactData.userId.trim().length > 0)
        ? artifactData.userId.trim()
        : null;

      if (!creatorId && artifactData.author?.anonymousId) {
        const ownerMappingRef = db.collection("persona_mapping").doc(artifactData.author.anonymousId);
        const ownerMappingDoc = await transaction.get(ownerMappingRef);
        if (ownerMappingDoc.exists) {
          const mappedUid = ownerMappingDoc.data()?.userId;
          if (typeof mappedUid === "string" && mappedUid.trim().length > 0) {
            creatorId = mappedUid.trim();
          }
        }
      }

      if (!creatorId) {
        logger.warn(`[SAVED_AGGREGATE] Creator unresolved | artifactId=${artifactId}`);
        anomaly = anomaly ? `${anomaly},CREATOR_UNRESOLVED` : "CREATOR_UNRESOLVED";
      } else if (creatorId === userId) {
        // Self-save: suppressed, no notification created
        logger.info(`[SAVED_AGGREGATE] Notification suppressed: self-save | UID=${userId} | artifactId=${artifactId}`);
      } else {
        // 2. Validate Artifact Public & Active lifecycle
        const isPublic = artifactData.isPublic !== false;
        const isActive = artifactData.status === "ACTIVE" || artifactData.status === undefined;
        const isModerated = artifactData.moderationStatus === "BLOCKED" || artifactData.moderationStatus === "REMOVED";

        if (!isPublic || !isActive || isModerated) {
          logger.info(`[SAVED_AGGREGATE] Notification suppressed: artifact ineligible | isPublic=${isPublic} | status=${artifactData.status}`);
        } else {
          resolvedCreatorId = creatorId;
          notificationGroupId = hashNotificationGroupKey(creatorId, artifactId);
          notificationGroupRef = db.collection("saved_notification_groups").doc(notificationGroupId);

          const tombstoneRef = db.collection("deleted_users").doc(creatorId);
          const settingsRef = db.collection("users").doc(creatorId).collection("private").doc("settings");
          const ignoreRef = db.collection("users").doc(creatorId).collection("private").doc("ignored_users").collection("users").doc(userId);

          const [tombstoneDoc, settingsDoc, ignoreDoc, groupDoc] = await Promise.all([
            transaction.get(tombstoneRef),
            transaction.get(settingsRef),
            transaction.get(ignoreRef),
            transaction.get(notificationGroupRef),
          ]);

          const isDeletedCreator = tombstoneDoc.exists &&
            (tombstoneDoc.data()?.state === "PENDING_DELETION" || tombstoneDoc.data()?.state === "PENDING" || tombstoneDoc.data()?.state === "DELETED" || !tombstoneDoc.data()?.state);
          const isNotificationsDisabled = settingsDoc.exists && settingsDoc.data()?.notificationsEnabled === false;
          const isIgnored = ignoreDoc.exists;

          if (isDeletedCreator) {
            logger.info(`[SAVED_AGGREGATE] Notification suppressed: creator deleted | creatorId=${creatorId}`);
          } else if (isNotificationsDisabled) {
            logger.info(`[SAVED_AGGREGATE] Notification suppressed: creator disabled notifications | creatorId=${creatorId}`);
          } else if (isIgnored) {
            logger.info(`[SAVED_AGGREGATE] Notification suppressed: listener ignored by creator | listener=${userId} | creator=${creatorId}`);
          } else {
            // Eligible for grouped notification!
            if (groupDoc.exists && groupDoc.data()?.activeNotificationId) {
              const activeNotifId = groupDoc.data()!.activeNotificationId;
              const activeNotifRef = db.collection("notifications").doc(activeNotifId);
              const activeNotifDoc = await transaction.get(activeNotifRef);
              const notifData = activeNotifDoc.data() || {};

              if (activeNotifDoc.exists && notifData.isRead === false && notifData.userId === creatorId) {
                // Increment existing unread notification
                notificationAction = "INCREMENT_EXISTING";
                targetNotificationRef = activeNotifRef;
                targetNotificationId = activeNotifId;
                targetNotificationCount = (typeof notifData.count === "number" ? notifData.count : 1) + 1;
              } else {
                // Previous was read, deleted, or recipient changed: start new generation
                notificationAction = "CREATE_NEW_GENERATION";
                const currentGen = typeof groupDoc.data()?.generation === "number" ? groupDoc.data()!.generation : 0;
                targetGeneration = currentGen + 1;
                targetNotificationId = `saved_notif_${notificationGroupId}_gen${targetGeneration}`;
                targetNotificationCount = 1;
              }
            } else {
              // Brand new notification group
              notificationAction = "CREATE_FIRST_GENERATION";
              targetGeneration = 1;
              targetNotificationId = `saved_notif_${notificationGroupId}_gen${targetGeneration}`;
              targetNotificationCount = 1;
            }
          }
        }
      }
    }

    // -------------------------------------------------------------
    // WRITE PHASE: Atomic transaction writes
    // -------------------------------------------------------------

    // 1. Write relationship ledger
    transaction.set(ledgerRef, {
      userId,
      artifactId,
      state: desiredState,
      lastCommitTime: commitTime.timestamp,
      lastCommitSeconds: commitTime.seconds,
      lastCommitNanoseconds: commitTime.nanoseconds,
      lastEventId: rawEventId,
      updatedAt: FieldValue.serverTimestamp(),
    });

    // 2. Write Artifact aggregate (only when exists and counter mutation or init required)
    if (delta !== 0 || needsInitialization) {
      transaction.update(artifactRef, {
        savedCount: nextCount,
      });
    }

    // 3. Write Grouped Notification (if eligible)
    const artifactTitle = artifactData.title || "";
    if (notificationAction === "INCREMENT_EXISTING" && targetNotificationRef && targetNotificationCount && notificationGroupRef) {
      transaction.update(targetNotificationRef, {
        count: targetNotificationCount,
        message: formatSavedMessage(targetNotificationCount, artifactTitle),
        updatedAt: FieldValue.serverTimestamp(),
      });
      transaction.update(notificationGroupRef, {
        updatedAt: FieldValue.serverTimestamp(),
      });
    } else if (notificationAction === "CREATE_NEW_GENERATION" && targetNotificationId && targetGeneration && notificationGroupRef && resolvedCreatorId) {
      const newNotifRef = db.collection("notifications").doc(targetNotificationId);
      transaction.set(newNotifRef, {
        userId: resolvedCreatorId,
        artifactId,
        type: "SAVED",
        count: 1,
        isRead: false,
        message: formatSavedMessage(1, artifactTitle),
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        deliveryStatus: "PENDING",
      });
      transaction.update(notificationGroupRef, {
        activeNotificationId: targetNotificationId,
        generation: targetGeneration,
        updatedAt: FieldValue.serverTimestamp(),
      });
    } else if (notificationAction === "CREATE_FIRST_GENERATION" && targetNotificationId && targetGeneration && notificationGroupRef && notificationGroupId && resolvedCreatorId) {
      const newNotifRef = db.collection("notifications").doc(targetNotificationId);
      transaction.set(newNotifRef, {
        userId: resolvedCreatorId,
        artifactId,
        type: "SAVED",
        count: 1,
        isRead: false,
        message: formatSavedMessage(1, artifactTitle),
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        deliveryStatus: "PENDING",
      });
      transaction.set(notificationGroupRef, {
        groupId: notificationGroupId,
        artifactId,
        creatorId: resolvedCreatorId,
        activeNotificationId: targetNotificationId,
        generation: targetGeneration,
        updatedAt: FieldValue.serverTimestamp(),
      });
    }

    // 4. Write idempotency key
    transaction.set(idempotencyRef, {
      status: "SUCCESS",
      type: "SAVED_ARTIFACT",
      outcome: "SUCCESS",
      userId,
      artifactId,
      delta,
      nextSavedCount: nextCount,
      eventId: rawEventId,
      eventCommitTime: commitTime.timestamp,
      completedAt: FieldValue.serverTimestamp(),
      expiresAt,
      ...(anomaly ? { anomaly } : {}),
      ...(notificationAction ? { notificationAction } : {}),
      ...(targetNotificationId ? { notificationId: targetNotificationId } : {}),
      ...(targetNotificationCount ? { notificationCount: targetNotificationCount } : {}),
    });

    return {
      status: "SUCCESS",
      outcome: "SUCCESS",
      userId,
      artifactId,
      delta,
      nextSavedCount: nextCount,
      ...(anomaly ? { anomaly } : {}),
      ...(notificationAction ? { notificationAction } : {}),
      ...(targetNotificationId ? { notificationId: targetNotificationId } : {}),
      ...(targetNotificationCount ? { notificationCount: targetNotificationCount } : {}),
    };
  });
}
