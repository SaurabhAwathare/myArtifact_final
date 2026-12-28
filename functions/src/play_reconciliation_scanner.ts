import * as admin from "firebase-admin";
import { Timestamp } from "firebase-admin/firestore";
import { logger } from "./util/logger";
import { aggregatePlayEventTx, AggregationOutcome } from "./play_aggregation";

export const PLAY_SCANNER_VERSION = "1.0.0";

export const STAGING_PROJECT_ID = "myartifact-staging";
export const PRODUCTION_PROJECT_ID = "myartifact-555e3";

/**
 * 5-minute safety lag to prevent querying or classifying recently created,
 * potentially in-flight play events as stranded.
 */
export const DEFAULT_SAFETY_LAG_MS = 5 * 60 * 1000;

export type PlayCandidateCategory =
  | "ALREADY_PROCESSED"
  | "QUARANTINED"
  | "PERMANENTLY_REJECTED"
  | "STRANDED_ELIGIBLE"
  | "RECONCILED"
  | "RECONCILE_REJECTED"
  | "RECONCILE_QUARANTINED"
  | "AUTH_USER_NOT_FOUND"
  | "ERROR";

export interface PlayReconciliationItem {
  playId: string;
  artifactId?: string;
  userId?: string;
  category: PlayCandidateCategory;
  reason?: string;
  outcome?: AggregationOutcome;
}

export interface PlayReconciliationReport {
  scannerVersion: string;
  projectId: string;
  dryRun: boolean;
  recoveryWindow: {
    startIso: string;
    finishIso: string;
    startMs: number;
    finishMs: number;
    requestedFinishMs?: number;
    wasClamped?: boolean;
    safetyCutoffMs?: number;
  };
  totalScanned: number;
  classificationTotals: Record<PlayCandidateCategory, number>;
  items: PlayReconciliationItem[];
  isComplete: boolean;
  pagesProcessed: number;
}

export interface PlayReconciliationOptions {
  projectId: string;
  windowStart: string | Date | number;
  windowFinish: string | Date | number;
  dryRun?: boolean;
  pageSize?: number;
  maxPages?: number;
  verifyAuthExistence?: boolean;
  auth?: admin.auth.Auth;
  db?: admin.firestore.Firestore;
  nowMs?: number;
}

/**
 * Parses and verifies recovery window timestamps, enforcing the 5-minute safety lag.
 *
 * Selected Behavior: Safe Clamping.
 * If the caller supplies a window ending beyond `nowMs - DEFAULT_SAFETY_LAG_MS`,
 * the effective window end is safely clamped to the safety boundary.
 * If the requested window is entirely inside the 5-minute safety period (startMs >= clamped finishMs),
 * the window is rejected with a descriptive error.
 */
export function parsePlayRecoveryWindow(
  windowStart: string | Date | number,
  windowFinish: string | Date | number,
  options?: { nowMs?: number; safetyLagMs?: number }
): {
  startMs: number;
  finishMs: number;
  startIso: string;
  finishIso: string;
  wasClamped: boolean;
  requestedFinishMs: number;
  safetyCutoffMs: number;
} {
  const startMs = parseToMs(windowStart);
  const rawFinishMs = parseToMs(windowFinish);

  if (isNaN(startMs) || startMs <= 0) {
    throw new Error(`[WINDOW_INVALID] windowStart '${windowStart}' is not a valid timestamp.`);
  }
  if (isNaN(rawFinishMs) || rawFinishMs <= 0) {
    throw new Error(`[WINDOW_INVALID] windowFinish '${windowFinish}' is not a valid timestamp.`);
  }
  if (startMs >= rawFinishMs) {
    throw new Error(
      `[WINDOW_INVALID] windowStart (${new Date(startMs).toISOString()}) must precede windowFinish (${new Date(rawFinishMs).toISOString()}).`
    );
  }

  const nowMs = options?.nowMs ?? Date.now();
  const safetyLagMs = options?.safetyLagMs ?? DEFAULT_SAFETY_LAG_MS;
  const safetyCutoffMs = nowMs - safetyLagMs;

  let finishMs = rawFinishMs;
  let wasClamped = false;

  if (rawFinishMs > safetyCutoffMs) {
    finishMs = safetyCutoffMs;
    wasClamped = true;
  }

  if (startMs >= finishMs) {
    throw new Error(
      `[WINDOW_INSIDE_SAFETY_LAG] The requested window (start: ${new Date(startMs).toISOString()}) is entirely within the 5-minute safety lag period (cutoff: ${new Date(safetyCutoffMs).toISOString()}). In-flight events cannot be scanned.`
    );
  }

  return {
    startMs,
    finishMs,
    startIso: new Date(startMs).toISOString(),
    finishIso: new Date(finishMs).toISOString(),
    wasClamped,
    requestedFinishMs: rawFinishMs,
    safetyCutoffMs,
  };
}

function parseToMs(input: string | Date | number): number {
  if (typeof input === "number") return input;
  if (input instanceof Date) return input.getTime();
  if (typeof input === "string") {
    const d = new Date(input);
    if (!isNaN(d.getTime())) return d.getTime();
    const n = Number(input);
    if (!isNaN(n)) return n;
  }
  return NaN;
}

/**
 * Stage H — Play Reconciliation Scanner
 *
 * Scans for stranded artifact_plays within a bounded time window,
 * rechecking idempotency, tombstones, and counter integrity using
 * the authoritative aggregatePlayEventTx transaction.
 */
export async function runPlayReconciliationScanner(
  options: PlayReconciliationOptions
): Promise<PlayReconciliationReport> {
  const {
    projectId,
    windowStart,
    windowFinish,
    dryRun = true,
    pageSize = 100,
    maxPages = 10,
    verifyAuthExistence = false,
  } = options;

  if (!projectId || (projectId !== STAGING_PROJECT_ID && projectId !== PRODUCTION_PROJECT_ID)) {
    throw new Error(`[PROJECT_INVALID] Invalid or missing projectId: ${projectId}`);
  }

  const nowMs = options.nowMs ?? Date.now();
  const window = parsePlayRecoveryWindow(windowStart, windowFinish, { nowMs });
  const db = options.db ?? admin.firestore();
  const auth = options.auth ?? (verifyAuthExistence ? admin.auth() : null);

  const startTimestamp = Timestamp.fromMillis(window.startMs);
  const finishTimestamp = Timestamp.fromMillis(window.finishMs);

  const totals: Record<PlayCandidateCategory, number> = {
    ALREADY_PROCESSED: 0,
    QUARANTINED: 0,
    PERMANENTLY_REJECTED: 0,
    STRANDED_ELIGIBLE: 0,
    RECONCILED: 0,
    RECONCILE_REJECTED: 0,
    RECONCILE_QUARANTINED: 0,
    AUTH_USER_NOT_FOUND: 0,
    ERROR: 0,
  };

  const items: PlayReconciliationItem[] = [];
  let totalScanned = 0;
  let pagesProcessed = 0;
  let isComplete = false;
  let lastVisibleDoc: admin.firestore.QueryDocumentSnapshot | null = null;

  while (pagesProcessed < maxPages) {
    let query: admin.firestore.Query = db
      .collection("artifact_plays")
      .where("serverReceivedAt", ">=", startTimestamp)
      .where("serverReceivedAt", "<=", finishTimestamp)
      .orderBy("serverReceivedAt", "asc")
      .limit(pageSize);

    if (lastVisibleDoc) {
      query = query.startAfter(lastVisibleDoc);
    }

    const snapshot = await query.get();
    if (snapshot.empty) {
      isComplete = true;
      break;
    }

    pagesProcessed++;
    totalScanned += snapshot.docs.length;
    lastVisibleDoc = snapshot.docs[snapshot.docs.length - 1];

    for (const doc of snapshot.docs) {
      const playId = doc.id;
      const data = doc.data();
      const userId = data.userId;
      const artifactId = data.artifactId;

      try {
        // Step 1: Inspect idempotency_keys
        const idempotencyDoc = await db.collection("idempotency_keys").doc(playId).get();
        if (idempotencyDoc.exists) {
          const status = idempotencyDoc.data()?.status;
          if (status === "SUCCESS") {
            totals.ALREADY_PROCESSED++;
            items.push({
              playId,
              artifactId,
              userId,
              category: "ALREADY_PROCESSED",
              reason: "Already aggregated with SUCCESS",
            });
            continue;
          }
          if (status === "QUARANTINED") {
            totals.QUARANTINED++;
            items.push({
              playId,
              artifactId,
              userId,
              category: "QUARANTINED",
              reason: "Preserved for operator inspection; counter was corrupted or exhausted",
            });
            continue;
          }
          if (status === "REJECTED") {
            totals.PERMANENTLY_REJECTED++;
            items.push({
              playId,
              artifactId,
              userId,
              category: "PERMANENTLY_REJECTED",
              reason: idempotencyDoc.data()?.reason || "Permanently rejected event",
            });
            continue;
          }

          // Existing idempotency doc has unknown or malformed status
          if (dryRun) {
            totals.PERMANENTLY_REJECTED++;
            items.push({
              playId,
              artifactId,
              userId,
              category: "PERMANENTLY_REJECTED",
              reason: "UNKNOWN_IDEMPOTENCY_STATE: Existing idempotency record has malformed or unrecognized status",
            });
            continue;
          }
        }

        // Step 2: Event is stranded (no idempotency record)
        if (dryRun) {
          totals.STRANDED_ELIGIBLE++;
          items.push({
            playId,
            artifactId,
            userId,
            category: "STRANDED_ELIGIBLE",
            reason: "No idempotency marker found. Eligible for reconciliation.",
          });
          continue;
        }

        // Step 3: Operational preflight for manual recovery after tombstone retention
        if (verifyAuthExistence && userId) {
          const authInstance = auth ?? admin.auth();
          try {
            await authInstance.getUser(userId);
          } catch (authErr: any) {
            if (authErr?.code === "auth/user-not-found") {
              totals.AUTH_USER_NOT_FOUND++;
              items.push({
                playId,
                artifactId,
                userId,
                category: "AUTH_USER_NOT_FOUND",
                reason: "Auth account does not exist after tombstone window expiry.",
              });
              continue;
            }
          }
        }

        // Step 4: Execute authoritative transaction
        const outcome = await aggregatePlayEventTx(db, data, playId, {
          source: "RECONCILIATION",
          nowMs,
        });

        if (outcome.status === "SUCCESS") {
          totals.RECONCILED++;
          items.push({
            playId,
            artifactId,
            userId,
            category: "RECONCILED",
            outcome,
          });
        } else if (outcome.status === "QUARANTINED") {
          totals.RECONCILE_QUARANTINED++;
          items.push({
            playId,
            artifactId,
            userId,
            category: "RECONCILE_QUARANTINED",
            reason: outcome.reason,
            outcome,
          });
        } else if (outcome.status === "ALREADY_PROCESSED") {
          totals.ALREADY_PROCESSED++;
          items.push({
            playId,
            artifactId,
            userId,
            category: "ALREADY_PROCESSED",
            reason: "Processed concurrently",
            outcome,
          });
        } else {
          totals.RECONCILE_REJECTED++;
          items.push({
            playId,
            artifactId,
            userId,
            category: "RECONCILE_REJECTED",
            reason: outcome.reason,
            outcome,
          });
        }
      } catch (err: any) {
        logger.error(`[PLAY_RECONCILE] Error processing playId ${playId}:`, err);
        totals.ERROR++;
        items.push({
          playId,
          artifactId,
          userId,
          category: "ERROR",
          reason: err.message || "Unknown transaction error",
        });
      }
    }

    if (snapshot.docs.length < pageSize) {
      isComplete = true;
      break;
    }
  }

  logger.info(`[PLAY_RECONCILE] Scan finished | TotalScanned=${totalScanned} | DryRun=${dryRun}`, totals);

  return {
    scannerVersion: PLAY_SCANNER_VERSION,
    projectId,
    dryRun,
    recoveryWindow: {
      startIso: window.startIso,
      finishIso: window.finishIso,
      startMs: window.startMs,
      finishMs: window.finishMs,
      requestedFinishMs: window.requestedFinishMs,
      wasClamped: window.wasClamped,
      safetyCutoffMs: window.safetyCutoffMs,
    },
    totalScanned,
    classificationTotals: totals,
    items,
    isComplete,
    pagesProcessed,
  };
}
