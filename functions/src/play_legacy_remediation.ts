/**
 * Dedicated Legacy Poisoned Play Event Remediation and Dynamic Recovery Scanner.
 * Phase 2.18.2C.3.3
 *
 * Implements a narrowly scoped, transactionally isolated recovery mechanism:
 * reconcileLegacyPoisonedPlayEventTx
 *
 * Recovers confirmed legacy-processed modern events into `qualifiedPlayCount`
 * without modifying historical `playCount`, duplicating qualified increments,
 * or interfering with normal runtime event aggregation.
 */

import * as admin from "firebase-admin";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { logger } from "./util/logger";
import { IDEMPOTENCY_EXPIRY_MS } from "./play_aggregation";
import {
  isValidQualifiedCounter,
  isCounterExhausted,
  validateArtifactPlayEvent,
} from "./util/validation/play_event";

export const REMEDIATION_SCANNER_VERSION = "1.0.0";

export const STAGING_PROJECT_ID = "myartifact-staging";
export const PRODUCTION_PROJECT_ID = "myartifact-555e3";

/**
 * Authoritative 8 baseline legacy-poisoned play event IDs identified in Phase 2.18.2C.3.5 audit.
 */
export const BASELINE_POISONED_PLAY_IDS = [
  "play_IiheV2m4X5MJNtHEEwJqcfxhiRX2_57c6c8d7-6c02-432c-ab1c-5503f4351efe",
  "play_IiheV2m4X5MJNtHEEwJqcfxhiRX2_e89b5787-7bc1-4727-bd45-e44579b9f7df",
  "play_IiheV2m4X5MJNtHEEwJqcfxhiRX2_bd75e555-a930-4d5c-9b50-d4304b691f64",
  "play_IiheV2m4X5MJNtHEEwJqcfxhiRX2_bfa2555d-4d53-4e0a-b66d-d21ce5381f7e",
  "play_IiheV2m4X5MJNtHEEwJqcfxhiRX2_d1eef63d-0206-4733-ae08-18b7b5e53a3b",
  "play_IiheV2m4X5MJNtHEEwJqcfxhiRX2_ce0f82c6-c2da-4d0a-a3b5-03e55a1be5a0",
  "play_IiheV2m4X5MJNtHEEwJqcfxhiRX2_755ed81a-58c7-4329-8d82-ad6f7b8a4687",
  "play_IiheV2m4X5MJNtHEEwJqcfxhiRX2_61f5650a-298a-4fb9-9c94-794a83e32be2",
] as const;

/**
 * Authoritative legitimate historical play event ID identified in Phase 2.18.2C.3.5 audit.
 */
export const BASELINE_HISTORICAL_PLAY_IDS = [
  "play_i7dvpOZE6aWbkzPDatqjNfgcJdt1_2268e9a2-94f2-4d5c-a7d5-4a1eba4bcbbe_2026-11-23",
] as const;

/**
 * Minimum settlement / quiescence period required after function deployment cutover
 * before live legacy remediation can be authorized.
 * Hard Cloud Functions v1/v2 execution timeout is 60s; 5 minutes (300s) provides 5x safety margin.
 */
export const MIN_SETTLEMENT_QUIESCENCE_MS = 5 * 60 * 1000;

export type RemediationClassification =
  | "CONFIRMED_LEGACY_POISONED"
  | "ALREADY_RECONCILED"
  | "NORMAL_AGGREGATION_SUCCESS"
  | "LEGACY_HISTORICAL"
  | "INVALID_EVENT"
  | "AMBIGUOUS_IDEMPOTENCY"
  | "INELIGIBLE_USER"
  | "MISSING_ARTIFACT"
  | "COUNTER_INTEGRITY_FAILURE";

export interface LegacyIdempotencySignature {
  status?: unknown;
  startedAt?: unknown;
  completedAt?: unknown;
  result?: unknown;
  sessionIdentity?: unknown;
  userId?: unknown;
  artifactId?: unknown;
  expiresAt?: unknown;
  recoveredFromLegacy?: unknown;
  remediatedAt?: unknown;
  [key: string]: unknown;
}

export interface ReconcileLegacyPlayOutcome {
  playId: string;
  artifactId?: string;
  userId?: string;
  sessionIdentity?: string;
  classification: RemediationClassification;
  eligible: boolean;
  recovered: boolean;
  wouldRecover?: boolean;
  reason?: string;
  diagnostic?: Record<string, unknown>;
  idempotencySignature?: LegacyIdempotencySignature;
  counterState?: {
    historicalPlayCount?: number;
    qualifiedPlayCountBefore?: number;
    qualifiedPlayCountAfter?: number;
  };
}

export interface ReconcileLegacyPlayOptions {
  dryRun?: boolean;
  nowMs?: number;
  barrierAfterRead?: (tx: admin.firestore.Transaction) => Promise<void>;
}

export interface RemediationScannerOptions {
  projectId: string;
  dryRun?: boolean;
  pageSize?: number;
  maxPages?: number;
  windowStart?: string | Date | number;
  windowFinish?: string | Date | number;
  targetPlayIds?: string[];
  db?: admin.firestore.Firestore;
  nowMs?: number;
  cutoverTimestampMs?: number;
}

export interface RemediationScannerReport {
  scannerVersion: string;
  projectId: string;
  dryRun: boolean;
  scannedCount: number;
  eligibleCount: number;
  recoveredCount: number;
  alreadyReconciledCount: number;
  classificationTotals: Record<RemediationClassification, number>;
  items: ReconcileLegacyPlayOutcome[];
  isComplete: boolean;
  pagesProcessed: number;
  quiescenceVerified: boolean;
}

/**
 * Evaluates whether an idempotency document represents:
 * 1. An already remediated event (`recoveredFromLegacy === true`)
 * 2. A modern aggregation success (`NORMAL_AGGREGATION_SUCCESS`)
 * 3. A confirmed legacy-processed marker (`CONFIRMED_LEGACY_POISONED`)
 * 4. An ambiguous / conflicting record (`AMBIGUOUS_IDEMPOTENCY`)
 */
export function inspectLegacyIdempotencySignature(
  idemData: Record<string, unknown> | null | undefined
): {
  isLegacyPoisoned: boolean;
  isAlreadyReconciled: boolean;
  isNormalSuccess: boolean;
  isAmbiguous: boolean;
  reason?: string;
} {
  if (!idemData) {
    return {
      isLegacyPoisoned: false,
      isAlreadyReconciled: false,
      isNormalSuccess: false,
      isAmbiguous: true,
      reason: "MISSING_IDEMPOTENCY_DOCUMENT",
    };
  }

  // Check 1: Already reconciled
  if (idemData.recoveredFromLegacy === true) {
    return {
      isLegacyPoisoned: false,
      isAlreadyReconciled: true,
      isNormalSuccess: false,
      isAmbiguous: false,
      reason: "ALREADY_RECONCILED",
    };
  }

  // Check 2: Normal modern aggregation success
  // A modern aggregation writes: status: "SUCCESS", userId, artifactId, sessionIdentity, expiresAt
  const hasModernIdentifiers =
    typeof idemData.userId === "string" &&
    typeof idemData.artifactId === "string" &&
    typeof idemData.sessionIdentity === "string";
  const hasExpiresAt = idemData.expiresAt !== undefined && idemData.expiresAt !== null;

  if (idemData.status === "SUCCESS" && hasModernIdentifiers && hasExpiresAt) {
    return {
      isLegacyPoisoned: false,
      isAlreadyReconciled: false,
      isNormalSuccess: true,
      isAmbiguous: false,
      reason: "NORMAL_AGGREGATION_SUCCESS",
    };
  }

  // Check 3: Confirmed Legacy Idempotency Marker
  // Legacy version 7 withIdempotency contract strictly wrote:
  // - status === "SUCCESS"
  // - startedAt exists (or completedAt exists)
  // - result === null (or undefined)
  // - sessionIdentity, userId, artifactId, expiresAt ABSENT
  // - recoveredFromLegacy !== true
  const isStatusSuccess = idemData.status === "SUCCESS";
  const hasStartedAt = "startedAt" in idemData && idemData.startedAt !== undefined;
  const hasCompletedAt = "completedAt" in idemData && idemData.completedAt !== undefined;
  const hasExpectedLegacyResult = idemData.result === null || idemData.result === undefined;
  const lacksSessionIdentity = idemData.sessionIdentity === undefined;
  const lacksUserId = idemData.userId === undefined;
  const lacksArtifactId = idemData.artifactId === undefined;
  const lacksExpiresAt = idemData.expiresAt === undefined;

  if (
    isStatusSuccess &&
    hasStartedAt &&
    hasCompletedAt &&
    hasExpectedLegacyResult &&
    lacksSessionIdentity &&
    lacksUserId &&
    lacksArtifactId &&
    lacksExpiresAt
  ) {
    return {
      isLegacyPoisoned: false,
      isAlreadyReconciled: false,
      isNormalSuccess: false,
      isAmbiguous: false,
      // Will be confirmed legacy poisoned once payload and eligibility are verified
    };
  }

  // Check 4: Any other state is ambiguous or conflicting
  return {
    isLegacyPoisoned: false,
    isAlreadyReconciled: false,
    isNormalSuccess: false,
    isAmbiguous: true,
    reason: `AMBIGUOUS_IDEMPOTENCY_SIGNATURE: status=${String(idemData.status)}, startedAt=${hasStartedAt}, completedAt=${hasCompletedAt}, expiresAt=${!lacksExpiresAt}`,
  };
}

/**
 * Checks whether an artifact_plays document represents a legitimate historical 3-field event
 * rather than a modern 7-field Qualified Play event.
 */
export function isHistoricalLegacyPlayEvent(data: Record<string, unknown> | null | undefined): boolean {
  if (!data || typeof data !== "object") return false;

  const keys = Object.keys(data);
  // Historical events created before v2.0.2 generally contain only: playId, userId, artifactId, timestamp/clientTimestamp
  // and lack sessionIdentity, playbackDurationMs, serverReceivedAt, etc.
  const hasSessionIdentity = "sessionIdentity" in data;
  const hasPlaybackDuration = "playbackDurationMs" in data;

  if (!hasSessionIdentity && !hasPlaybackDuration && keys.length <= 4) {
    return true;
  }

  return false;
}

/**
 * Stage 2 & 3 — Authoritative Dedicated Recovery Transaction: reconcileLegacyPoisonedPlayEventTx
 *
 * Implements the atomic recovery of confirmed legacy-processed modern events:
 * 1. Reads all 4 documents: artifact_plays, idempotency_keys, deleted_users, artifacts.
 * 2. Re-validates complete modern 7-field schema, deterministic ID, duration >= 10s, timestamps.
 * 3. Validates legacy idempotency signature.
 * 4. Validates user tombstone, creator self-listening, and artifact counter integrity.
 * 5. Atomically increments artifacts/{artifactId}.qualifiedPlayCount by 1 (NEVER touches playCount).
 * 6. Atomically updates idempotency_keys/{playId} with modern metadata, expiresAt (+60d), and recoveredFromLegacy: true.
 *
 * Fully respects dryRun: performing zero writes when dryRun is true.
 */
export async function reconcileLegacyPoisonedPlayEventTx(
  db: admin.firestore.Firestore,
  playId: string,
  options?: ReconcileLegacyPlayOptions
): Promise<ReconcileLegacyPlayOutcome> {
  const nowMs = options?.nowMs ?? Date.now();
  const dryRun = options?.dryRun ?? false;
  const expiresAt = Timestamp.fromMillis(nowMs + IDEMPOTENCY_EXPIRY_MS);

  const playDocRef = db.collection("artifact_plays").doc(playId);
  const idempotencyRef = db.collection("idempotency_keys").doc(playId);

  // We perform the entire evaluation and write phase within runTransaction
  return await db.runTransaction(async (transaction) => {
    // -------------------------------------------------------------
    // READ PHASE: Read playDoc and idempotencyDoc first
    // -------------------------------------------------------------
    const [playDocSnap, idempotencyDocSnap] = await Promise.all([
      transaction.get(playDocRef),
      transaction.get(idempotencyRef),
    ]);

    if (options?.barrierAfterRead) {
      await options.barrierAfterRead(transaction);
    }

    // Validation 1: Event existence in artifact_plays
    if (!playDocSnap.exists) {
      return {
        playId,
        classification: "INVALID_EVENT",
        eligible: false,
        recovered: false,
        reason: "ARTIFACT_PLAY_DOCUMENT_NOT_FOUND",
      };
    }

    const rawPlayData = playDocSnap.data() as Record<string, unknown>;

    // Validation 2: Check for historical legacy event
    if (isHistoricalLegacyPlayEvent(rawPlayData)) {
      logger.info(`[REMEDIATION] Preserving legitimate historical legacy event | PlayID=${playId}`);
      return {
        playId,
        artifactId: typeof rawPlayData.artifactId === "string" ? rawPlayData.artifactId : undefined,
        userId: typeof rawPlayData.userId === "string" ? rawPlayData.userId : undefined,
        classification: "LEGACY_HISTORICAL",
        eligible: false,
        recovered: false,
        reason: "LEGITIMATE_HISTORICAL_EVENT_PRESERVED",
      };
    }

    // Validation 3: Authoritative 7-field Modern Play Event Schema Validation
    const eventValidation = validateArtifactPlayEvent(playId, rawPlayData, { nowMs });
    if (!eventValidation.valid) {
      logger.warn(`[REMEDIATION] Event payload invalid for modern qualification | PlayID=${playId} | Reason=${eventValidation.reason}`);
      return {
        playId,
        classification: "INVALID_EVENT",
        eligible: false,
        recovered: false,
        reason: eventValidation.reason,
        diagnostic: {
          field: eventValidation.field,
          details: eventValidation.details,
        },
      };
    }

    const { userId, artifactId, sessionIdentity } = eventValidation.data;

    // Validation 4: Idempotency Signature Verification
    if (!idempotencyDocSnap.exists) {
      return {
        playId,
        artifactId,
        userId,
        sessionIdentity,
        classification: "AMBIGUOUS_IDEMPOTENCY",
        eligible: false,
        recovered: false,
        reason: "NO_IDEMPOTENCY_RECORD_EXISTS",
      };
    }

    const idemData = idempotencyDocSnap.data() as Record<string, unknown>;
    const idemInspection = inspectLegacyIdempotencySignature(idemData);

    if (idemInspection.isAlreadyReconciled) {
      return {
        playId,
        artifactId,
        userId,
        sessionIdentity,
        classification: "ALREADY_RECONCILED",
        eligible: false,
        recovered: false,
        reason: "ALREADY_RECONCILED",
        idempotencySignature: idemData,
      };
    }

    if (idemInspection.isNormalSuccess) {
      return {
        playId,
        artifactId,
        userId,
        sessionIdentity,
        classification: "NORMAL_AGGREGATION_SUCCESS",
        eligible: false,
        recovered: false,
        reason: "NORMAL_AGGREGATION_SUCCESS",
        idempotencySignature: idemData,
      };
    }

    if (idemInspection.isAmbiguous) {
      logger.error(`[REMEDIATION] Ambiguous idempotency record | PlayID=${playId}`, idemData);
      return {
        playId,
        artifactId,
        userId,
        sessionIdentity,
        classification: "AMBIGUOUS_IDEMPOTENCY",
        eligible: false,
        recovered: false,
        reason: idemInspection.reason,
        idempotencySignature: idemData,
      };
    }

    // -------------------------------------------------------------
    // READ PHASE PART 2: Read tombstone and artifact documents
    // (Still in the read phase before any transactional writes!)
    // -------------------------------------------------------------
    const tombstoneRef = db.collection("deleted_users").doc(userId);
    const artifactRef = db.collection("artifacts").doc(artifactId);

    const [tombstoneDocSnap, artifactDocSnap] = await Promise.all([
      transaction.get(tombstoneRef),
      transaction.get(artifactRef),
    ]);

    // Validation 5: User Tombstone / Deletion Protection
    if (tombstoneDocSnap.exists) {
      const tombstoneState = tombstoneDocSnap.data()?.state;
      logger.warn(`[REMEDIATION] Rejected: User deleted or pending deletion | UID=${userId} | State=${tombstoneState}`);
      return {
        playId,
        artifactId,
        userId,
        sessionIdentity,
        classification: "INELIGIBLE_USER",
        eligible: false,
        recovered: false,
        reason: `USER_${tombstoneState}`,
      };
    }

    // Validation 6: Target Artifact Existence & Active Status
    if (!artifactDocSnap.exists) {
      logger.warn(`[REMEDIATION] Rejected: Artifact not found | ArtifactID=${artifactId} | PlayID=${playId}`);
      return {
        playId,
        artifactId,
        userId,
        sessionIdentity,
        classification: "MISSING_ARTIFACT",
        eligible: false,
        recovered: false,
        reason: "ARTIFACT_NOT_FOUND",
      };
    }

    const artifactData = artifactDocSnap.data() || {};
    if (artifactData.status === "DELETED") {
      logger.warn(`[REMEDIATION] Rejected: Artifact is DELETED | ArtifactID=${artifactId} | PlayID=${playId}`);
      return {
        playId,
        artifactId,
        userId,
        sessionIdentity,
        classification: "MISSING_ARTIFACT",
        eligible: false,
        recovered: false,
        reason: "ARTIFACT_DELETED",
      };
    }

    // Validation 7: Creator Self-Listening Exclusion
    if (artifactData.userId === userId) {
      logger.info(`[REMEDIATION] Excluded: Creator self-listening | ArtifactID=${artifactId} | UID=${userId}`);
      return {
        playId,
        artifactId,
        userId,
        sessionIdentity,
        classification: "INELIGIBLE_USER",
        eligible: false,
        recovered: false,
        reason: "CREATOR_SELF_PLAY",
      };
    }

    // Validation 8: Qualified Counter Integrity Check
    const currentQualifiedCount = artifactData.qualifiedPlayCount;
    const currentPlayCount = artifactData.playCount;

    if (!isValidQualifiedCounter(currentQualifiedCount)) {
      const diagnostic = {
        rawValue: currentQualifiedCount === undefined ? "undefined" : currentQualifiedCount,
        valueType: typeof currentQualifiedCount,
        artifactId,
        playId,
      };
      logger.error(`[REMEDIATION] Counter corrupted | ArtifactID=${artifactId}`, diagnostic);
      return {
        playId,
        artifactId,
        userId,
        sessionIdentity,
        classification: "COUNTER_INTEGRITY_FAILURE",
        eligible: false,
        recovered: false,
        reason: "INVALID_QUALIFIED_COUNTER",
        diagnostic,
      };
    }

    if (isCounterExhausted(currentQualifiedCount)) {
      const diagnostic = {
        rawValue: currentQualifiedCount,
        maxSafeInteger: Number.MAX_SAFE_INTEGER,
        artifactId,
        playId,
      };
      logger.error(`[REMEDIATION] Counter at MAX_SAFE_INTEGER | ArtifactID=${artifactId}`, diagnostic);
      return {
        playId,
        artifactId,
        userId,
        sessionIdentity,
        classification: "COUNTER_INTEGRITY_FAILURE",
        eligible: false,
        recovered: false,
        reason: "COUNTER_MAX_SAFE_INTEGER",
        diagnostic,
      };
    }

    // All checks passed: Event is CONFIRMED_LEGACY_POISONED and ELIGIBLE
    const beforeCount = currentQualifiedCount === undefined ? 0 : currentQualifiedCount;
    const afterCount = beforeCount + 1;

    // Dry Run Mode: Return evaluation without modifying any document
    if (dryRun) {
      return {
        playId,
        artifactId,
        userId,
        sessionIdentity,
        classification: "CONFIRMED_LEGACY_POISONED",
        eligible: true,
        recovered: false,
        wouldRecover: true,
        reason: "CONFIRMED_LEGACY_POISONED_ELIGIBLE",
        idempotencySignature: idemData,
        counterState: {
          historicalPlayCount: currentPlayCount,
          qualifiedPlayCountBefore: currentQualifiedCount,
          qualifiedPlayCountAfter: afterCount,
        },
      };
    }

    // -------------------------------------------------------------
    // WRITE PHASE: Atomic Counter Increment and Idempotency Upgrade
    // -------------------------------------------------------------
    // 1. Increment ONLY qualifiedPlayCount. Historical playCount is NEVER touched!
    transaction.update(artifactRef, {
      qualifiedPlayCount: FieldValue.increment(1),
    });

    // 2. Upgrade the existing idempotency record in-place with modern metadata
    transaction.update(idempotencyRef, {
      status: "SUCCESS",
      userId,
      artifactId,
      sessionIdentity,
      expiresAt,
      recoveredFromLegacy: true,
      remediatedAt: FieldValue.serverTimestamp(),
    });

    logger.info(`[REMEDIATION] Remediated PlayID=${playId} | ArtifactID=${artifactId} | qualifiedPlayCount: ${beforeCount} -> ${afterCount}`);

    return {
      playId,
      artifactId,
      userId,
      sessionIdentity,
      classification: "CONFIRMED_LEGACY_POISONED",
      eligible: true,
      recovered: true,
      reason: "REMEDIATED_SUCCESS",
      idempotencySignature: idemData,
      counterState: {
        historicalPlayCount: currentPlayCount,
        qualifiedPlayCountBefore: currentQualifiedCount,
        qualifiedPlayCountAfter: afterCount,
      },
    };
  });
}

/**
 * Result of settlement quiescence validation.
 */
export interface SettlementQuiescenceResult {
  quiescenceVerified: boolean;
  elapsedMs?: number;
}

/**
 * Validates the cutover settlement quiescence condition.
 *
 * Rules:
 * - Initialize `quiescenceVerified` to `false`.
 * - Require a valid positive safe-integer epoch-millisecond cutover timestamp.
 * - Reject future timestamps (throws `[SETTLEMENT_VIOLATION] [SETTLEMENT_FUTURE_TIMESTAMP]`).
 * - Set `quiescenceVerified` to `true` only when at least 300,000 milliseconds have elapsed.
 * - Reject live remediation when the timestamp is absent, invalid, future-dated or less than five minutes old.
 * - A dry-run without a timestamp may still inspect inventory, but must report `quiescenceVerified: false`.
 * - A dry-run with a timestamp must accurately report whether the settlement condition has been satisfied.
 * - Do not let malformed values silently bypass settlement validation.
 */
export function validateSettlementQuiescence(
  cutoverTimestampMs: unknown,
  nowMs: number,
  dryRun: boolean
): SettlementQuiescenceResult {
  // Initialize quiescenceVerified to false
  let quiescenceVerified = false;

  // 1. Missing timestamp check
  if (cutoverTimestampMs === undefined || cutoverTimestampMs === null) {
    if (!dryRun) {
      throw new Error(
        "[SETTLEMENT_VIOLATION] Cutover timestamp is required for live remediation to enforce the 5-minute settlement gate."
      );
    }
    // A dry-run without a timestamp may still inspect inventory, but must report quiescenceVerified: false
    return { quiescenceVerified };
  }

  // 2. Validate timestamp type and range: must be positive safe-integer epoch-millisecond timestamp
  if (
    typeof cutoverTimestampMs !== "number" ||
    !Number.isSafeInteger(cutoverTimestampMs) ||
    cutoverTimestampMs <= 0
  ) {
    throw new Error(
      `[SETTLEMENT_INVALID_TIMESTAMP] Invalid cutover timestamp: must be a positive safe integer epoch-millisecond timestamp (received: ${String(cutoverTimestampMs)}).`
    );
  }

  // 3. Reject future timestamps
  if (cutoverTimestampMs > nowMs) {
    throw new Error(
      `[SETTLEMENT_VIOLATION] [SETTLEMENT_FUTURE_TIMESTAMP] Cutover timestamp cannot be in the future (cutover=${cutoverTimestampMs}, now=${nowMs}).`
    );
  }

  // 4. Calculate elapsed milliseconds
  const elapsedMs = nowMs - cutoverTimestampMs;

  if (elapsedMs < MIN_SETTLEMENT_QUIESCENCE_MS) {
    quiescenceVerified = false;
    if (!dryRun) {
      throw new Error(
        `[SETTLEMENT_VIOLATION] Only ${Math.floor(elapsedMs / 1000)}s (${elapsedMs}ms) have elapsed since cutover. Minimum settlement period is ${MIN_SETTLEMENT_QUIESCENCE_MS / 1000}s (300,000ms). Live remediation is blocked to prevent in-flight legacy invocation races.`
      );
    }
    return { quiescenceVerified, elapsedMs };
  }

  // At least 300,000 ms have elapsed
  quiescenceVerified = true;
  return { quiescenceVerified, elapsedMs };
}

export interface DynamicInventoryAcceptanceOptions {
  baselinePoisonedIds?: readonly string[];
  baselineHistoricalIds?: readonly string[];
}

export interface DynamicInventoryAcceptanceResult {
  accepted: boolean;
  isComplete: boolean;
  scannedCount: number;
  eligibleCount: number;
  alreadyReconciledCount: number;
  classificationTotals: Record<RemediationClassification, number>;
  baselineAudit: {
    baselineTotal: number;
    confirmedPoisoned: string[];
    alreadyReconciled: string[];
    validExclusions: Array<{ playId: string; classification: RemediationClassification; reason: string }>;
    missingEvents: string[];
    unexplainedReclassifications: Array<{ playId: string; classification: RemediationClassification; reason?: string }>;
  };
  additionalPoisonedEvents: string[];
  historicalAudit: {
    historicalTotal: number;
    preservedEvents: string[];
    missingEvents: string[];
    reclassifiedEvents: Array<{ playId: string; classification: RemediationClassification }>;
  };
  blockingIssues: string[];
  summary: string;
}

/**
 * Evaluates dynamic inventory candidate acceptance for Gate 4 without rigid candidate count assumptions.
 *
 * Rules:
 * - Require `isComplete === true`.
 * - Verify exhaustive classification accounting.
 * - Report all scanned event classifications.
 * - Reject ambiguous idempotency, invalid events and counter integrity failures.
 * - Preserve the legitimate historical event classification.
 * - Compare the original eight baseline Play IDs individually against the current inventory.
 * - Explain every event that has transitioned to ALREADY_RECONCILED, INELIGIBLE_USER, MISSING_ARTIFACT.
 * - Treat unexplained disappearance or reclassification as a blocking condition.
 * - Support additional legitimate poisoned events discovered before cutover.
 * - Support interrupted remediation where previously recovered events are now ALREADY_RECONCILED.
 * - Do not make an event eligible solely because the total candidate count matches an expected number.
 */
export function evaluateDynamicInventoryAcceptance(
  report: RemediationScannerReport,
  options?: DynamicInventoryAcceptanceOptions
): DynamicInventoryAcceptanceResult {
  const blockingIssues: string[] = [];

  // 1. Require isComplete === true
  if (!report.isComplete) {
    blockingIssues.push("PAGINATION_INCOMPLETE: Scanner stopped before completing collection traversal (increase maxPages).");
  }

  // 2. Exhaustive classification accounting
  const classificationSum = Object.values(report.classificationTotals).reduce((a, b) => a + b, 0);
  if (classificationSum !== report.scannedCount) {
    blockingIssues.push(
      `ACCOUNTING_INTEGRITY_MISMATCH: Classification sum (${classificationSum}) does not match scanned count (${report.scannedCount}).`
    );
  }
  if (report.items.length !== report.scannedCount) {
    blockingIssues.push(
      `ACCOUNTING_INTEGRITY_MISMATCH: Detailed items count (${report.items.length}) does not match scanned count (${report.scannedCount}).`
    );
  }
  if (report.eligibleCount !== (report.classificationTotals.CONFIRMED_LEGACY_POISONED || 0)) {
    blockingIssues.push(
      `ACCOUNTING_INTEGRITY_MISMATCH: Eligible count (${report.eligibleCount}) does not match CONFIRMED_LEGACY_POISONED total (${report.classificationTotals.CONFIRMED_LEGACY_POISONED || 0}).`
    );
  }
  if (report.alreadyReconciledCount !== (report.classificationTotals.ALREADY_RECONCILED || 0)) {
    blockingIssues.push(
      `ACCOUNTING_INTEGRITY_MISMATCH: Already reconciled count (${report.alreadyReconciledCount}) does not match ALREADY_RECONCILED total (${report.classificationTotals.ALREADY_RECONCILED || 0}).`
    );
  }

  // 3. Reject ambiguous idempotency, invalid events and counter integrity failures
  if (report.classificationTotals.AMBIGUOUS_IDEMPOTENCY > 0) {
    blockingIssues.push(
      `AMBIGUOUS_IDEMPOTENCY_DETECTED: Scanner found ${report.classificationTotals.AMBIGUOUS_IDEMPOTENCY} ambiguous idempotency record(s).`
    );
  }
  if (report.classificationTotals.INVALID_EVENT > 0) {
    blockingIssues.push(
      `INVALID_EVENTS_DETECTED: Scanner found ${report.classificationTotals.INVALID_EVENT} invalid event document(s).`
    );
  }
  if (report.classificationTotals.COUNTER_INTEGRITY_FAILURE > 0) {
    blockingIssues.push(
      `COUNTER_INTEGRITY_FAILURE_DETECTED: Scanner found ${report.classificationTotals.COUNTER_INTEGRITY_FAILURE} corrupted counter document(s).`
    );
  }

  // Create item lookup map by playId
  const itemsMap = new Map<string, ReconcileLegacyPlayOutcome>();
  for (const item of report.items) {
    itemsMap.set(item.playId, item);
  }

  // 4. Preserve legitimate historical event classification
  const baselineHistorical = options?.baselineHistoricalIds ?? BASELINE_HISTORICAL_PLAY_IDS;
  const historicalAudit = {
    historicalTotal: baselineHistorical.length,
    preservedEvents: [] as string[],
    missingEvents: [] as string[],
    reclassifiedEvents: [] as Array<{ playId: string; classification: RemediationClassification }>,
  };

  for (const histId of baselineHistorical) {
    const item = itemsMap.get(histId);
    if (!item) {
      historicalAudit.missingEvents.push(histId);
      blockingIssues.push(`HISTORICAL_EVENT_MISSING: Expected historical event ${histId} was not found in scanner inventory.`);
    } else if (item.classification !== "LEGACY_HISTORICAL") {
      historicalAudit.reclassifiedEvents.push({ playId: histId, classification: item.classification });
      blockingIssues.push(`HISTORICAL_EVENT_RECLASSIFIED: Historical event ${histId} was reclassified as ${item.classification}.`);
    } else {
      historicalAudit.preservedEvents.push(histId);
    }
  }

  // 5. Compare the original eight baseline Play IDs individually against current inventory
  const baselinePoisoned = options?.baselinePoisonedIds ?? BASELINE_POISONED_PLAY_IDS;
  const baselineAudit = {
    baselineTotal: baselinePoisoned.length,
    confirmedPoisoned: [] as string[],
    alreadyReconciled: [] as string[],
    validExclusions: [] as Array<{ playId: string; classification: RemediationClassification; reason: string }>,
    missingEvents: [] as string[],
    unexplainedReclassifications: [] as Array<{ playId: string; classification: RemediationClassification; reason?: string }>,
  };

  for (const baseId of baselinePoisoned) {
    const item = itemsMap.get(baseId);
    if (!item) {
      baselineAudit.missingEvents.push(baseId);
      blockingIssues.push(`BASELINE_EVENT_MISSING: Original baseline event ${baseId} is missing from inventory.`);
    } else if (item.classification === "CONFIRMED_LEGACY_POISONED") {
      baselineAudit.confirmedPoisoned.push(baseId);
    } else if (item.classification === "ALREADY_RECONCILED") {
      // Support interrupted remediation where previously recovered events are now ALREADY_RECONCILED
      baselineAudit.alreadyReconciled.push(baseId);
    } else if (item.classification === "INELIGIBLE_USER" || item.classification === "MISSING_ARTIFACT") {
      // Valid explained transitions (e.g. user tombstone, artifact deleted)
      baselineAudit.validExclusions.push({
        playId: baseId,
        classification: item.classification,
        reason: item.reason || "EXPLAINED_EXCLUSION",
      });
    } else {
      // Unexplained reclassification (e.g. NORMAL_AGGREGATION_SUCCESS, INVALID_EVENT, AMBIGUOUS_IDEMPOTENCY, LEGACY_HISTORICAL)
      baselineAudit.unexplainedReclassifications.push({
        playId: baseId,
        classification: item.classification,
        reason: item.reason,
      });
      blockingIssues.push(
        `BASELINE_EVENT_UNEXPLAINED_RECLASSIFICATION: Baseline event ${baseId} transitioned to ${item.classification} (reason: ${item.reason || "N/A"}).`
      );
    }
  }

  // 6. Support additional legitimate poisoned events discovered before cutover
  const additionalPoisonedEvents: string[] = [];
  const baselineSet = new Set(baselinePoisoned as readonly string[]);
  for (const item of report.items) {
    if (item.classification === "CONFIRMED_LEGACY_POISONED" && !baselineSet.has(item.playId)) {
      additionalPoisonedEvents.push(item.playId);
    }
  }

  const accepted = blockingIssues.length === 0;

  const summary = accepted ?
    `INVENTORY ACCEPTED: All ${report.scannedCount} scanned events verified. ` +
    `Baseline status: ${baselineAudit.confirmedPoisoned.length} confirmed poisoned, ${baselineAudit.alreadyReconciled.length} already reconciled, ${baselineAudit.validExclusions.length} valid exclusions. ` +
    `Additional legitimate poisoned: ${additionalPoisonedEvents.length}. Total eligible for recovery: ${report.eligibleCount}.` :
    `INVENTORY REJECTED: ${blockingIssues.length} blocking issue(s) detected. ${blockingIssues.join("; ")}`;

  return {
    accepted,
    isComplete: report.isComplete,
    scannedCount: report.scannedCount,
    eligibleCount: report.eligibleCount,
    alreadyReconciledCount: report.alreadyReconciledCount,
    classificationTotals: report.classificationTotals,
    baselineAudit,
    additionalPoisonedEvents,
    historicalAudit,
    blockingIssues,
    summary,
  };
}

/**
 * Stage 5 & 6 — Dynamic Candidate Discovery & Remediation Scanner
 *
 * Discovers qualifying events dynamically from artifact_plays:
 * - Does not hardcode candidate IDs.
 * - Supports pagination with pageSize and maxPages.
 * - Enforces the cutover quiescence settlement lag.
 * - Supports dryRun: true (zero writes) and dryRun: false.
 */
export async function runLegacyPoisonedPlayRemediationScanner(
  options: RemediationScannerOptions
): Promise<RemediationScannerReport> {
  const {
    projectId,
    dryRun = true,
    pageSize = 50,
    maxPages = 10,
    targetPlayIds,
    cutoverTimestampMs,
  } = options;

  if (!projectId || (projectId !== STAGING_PROJECT_ID && projectId !== PRODUCTION_PROJECT_ID)) {
    throw new Error(`[PROJECT_INVALID] Invalid or missing projectId: ${projectId}`);
  }

  const nowMs = options.nowMs ?? Date.now();
  const db = options.db ?? admin.firestore();

  // Validate settlement quiescence condition
  const settlementResult = validateSettlementQuiescence(cutoverTimestampMs, nowMs, dryRun);
  const quiescenceVerified = settlementResult.quiescenceVerified;

  const totals: Record<RemediationClassification, number> = {
    CONFIRMED_LEGACY_POISONED: 0,
    ALREADY_RECONCILED: 0,
    NORMAL_AGGREGATION_SUCCESS: 0,
    LEGACY_HISTORICAL: 0,
    INVALID_EVENT: 0,
    AMBIGUOUS_IDEMPOTENCY: 0,
    INELIGIBLE_USER: 0,
    MISSING_ARTIFACT: 0,
    COUNTER_INTEGRITY_FAILURE: 0,
  };

  const items: ReconcileLegacyPlayOutcome[] = [];
  let scannedCount = 0;
  let eligibleCount = 0;
  let recoveredCount = 0;
  let alreadyReconciledCount = 0;
  let pagesProcessed = 0;
  let isComplete = false;

  // Targeted Play IDs Mode (e.g., explicit fixtures or targeted verification)
  if (targetPlayIds && targetPlayIds.length > 0) {
    for (const playId of targetPlayIds) {
      scannedCount++;
      try {
        const outcome = await reconcileLegacyPoisonedPlayEventTx(db, playId, { dryRun, nowMs });
        totals[outcome.classification]++;
        if (outcome.eligible) eligibleCount++;
        if (outcome.recovered) recoveredCount++;
        if (outcome.classification === "ALREADY_RECONCILED") alreadyReconciledCount++;
        items.push(outcome);
      } catch (err: any) {
        logger.error(`[REMEDIATION_SCANNER] Error processing PlayID ${playId}:`, err);
        totals.INVALID_EVENT++;
        items.push({
          playId,
          classification: "INVALID_EVENT",
          eligible: false,
          recovered: false,
          reason: err.message || "Unknown error",
        });
      }
    }

    return {
      scannerVersion: REMEDIATION_SCANNER_VERSION,
      projectId,
      dryRun,
      scannedCount,
      eligibleCount,
      recoveredCount,
      alreadyReconciledCount,
      classificationTotals: totals,
      items,
      isComplete: true,
      pagesProcessed: 1,
      quiescenceVerified,
    };
  }

  // Dynamic Query Mode across artifact_plays collection
  let lastVisibleDoc: admin.firestore.QueryDocumentSnapshot | null = null;

  while (pagesProcessed < maxPages) {
    let query: admin.firestore.Query = db
      .collection("artifact_plays")
      .limit(pageSize);

    // Optional time-window filtering
    if (options.windowStart !== undefined && options.windowFinish !== undefined) {
      const startMs = typeof options.windowStart === "number" ? options.windowStart : new Date(options.windowStart).getTime();
      const finishMs = typeof options.windowFinish === "number" ? options.windowFinish : new Date(options.windowFinish).getTime();
      query = query
        .where("serverReceivedAt", ">=", Timestamp.fromMillis(startMs))
        .where("serverReceivedAt", "<=", Timestamp.fromMillis(finishMs))
        .orderBy("serverReceivedAt", "asc");
    }

    if (lastVisibleDoc) {
      query = query.startAfter(lastVisibleDoc);
    }

    const snapshot = await query.get();
    if (snapshot.empty) {
      isComplete = true;
      break;
    }

    pagesProcessed++;
    lastVisibleDoc = snapshot.docs[snapshot.docs.length - 1];

    for (const doc of snapshot.docs) {
      scannedCount++;
      const playId = doc.id;
      try {
        const outcome = await reconcileLegacyPoisonedPlayEventTx(db, playId, { dryRun, nowMs });
        totals[outcome.classification]++;
        if (outcome.eligible) eligibleCount++;
        if (outcome.recovered) recoveredCount++;
        if (outcome.classification === "ALREADY_RECONCILED") alreadyReconciledCount++;
        items.push(outcome);
      } catch (err: any) {
        logger.error(`[REMEDIATION_SCANNER] Error processing PlayID ${playId}:`, err);
        totals.INVALID_EVENT++;
        items.push({
          playId,
          classification: "INVALID_EVENT",
          eligible: false,
          recovered: false,
          reason: err.message || "Unknown error",
        });
      }
    }

    if (snapshot.docs.length < pageSize) {
      isComplete = true;
      break;
    }
  }

  logger.info(
    `[REMEDIATION_SCANNER] Completed | Scanned=${scannedCount} | Eligible=${eligibleCount} | Recovered=${recoveredCount} | DryRun=${dryRun}`,
    totals
  );

  return {
    scannerVersion: REMEDIATION_SCANNER_VERSION,
    projectId,
    dryRun,
    scannedCount,
    eligibleCount,
    recoveredCount,
    alreadyReconciledCount,
    classificationTotals: totals,
    items,
    isComplete,
    pagesProcessed,
    quiescenceVerified,
  };
}
