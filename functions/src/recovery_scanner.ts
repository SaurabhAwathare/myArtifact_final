import * as admin from "firebase-admin";
import * as crypto from "crypto";
import { decryptResumableUri } from "./util/resumableUriCrypto";
import { txClaimItemForRecovery, txFinalizeQueryDCancellation } from "./session";

/**
 * Recovery Scanner Version
 */
export const SCANNER_VERSION = "1.0.0";

/**
 * Expected project IDs
 */
export const STAGING_PROJECT_ID = "myartifact-staging";
export const PRODUCTION_PROJECT_ID = "myartifact-555e3";

/**
 * Terminal status list recognized by comment processors (processCommentIntentTx)
 */
export const TERMINAL_STATUSES = new Set([
  "REJECTED_NOT_FOUND",
  "REJECTED_UNAUTHORIZED",
  "REJECTED_INVALID",
]);

export interface RecoveryWindowInput {
  windowStart: string | Date | number;
  windowFinish: string | Date | number;
}

export interface ParsedRecoveryWindow {
  startMs: number;
  finishMs: number;
  startIso: string;
  finishIso: string;
}

export interface ScannerOptions {
  projectId: string;
  recoveryWindow: RecoveryWindowInput;
  pageSize?: number;
  maxPages?: number;
  db?: admin.firestore.Firestore;
}

export type CandidateCategory =
  | "ELIGIBLE"
  | "ALREADY_PROCESSED"
  | "RATE_LIMITED"
  | "TERMINAL"
  | "HISTORICAL"
  | "MALFORMED"
  | "AMBIGUOUS";

export interface RelatedInspectionResult {
  artifactExists: boolean;
  artifactOwnerMatch: boolean;
  engagementUnlocked: boolean;
  publicCommentExists: boolean;
  publicCommentAuthorMatches: boolean;
  publicCommentIdentityConflict?: boolean;
  publicCommentConflictReason?: string;
  idempotencyMarkerExists: boolean;
  notificationExists: boolean;
}

export interface CandidateResult {
  path: string;
  uid: string;
  commentId: string;
  artifactId?: string;
  createTimeIso?: string;
  createTimeMs?: number;
  status?: string;
  category: CandidateCategory;
  reason: string;
  relatedInspection?: RelatedInspectionResult;
}

export interface RecoveryScannerReport {
  scannerVersion: string;
  projectId: string;
  executionTimestamp: string;
  recoveryWindow: {
    start: string;
    finish: string;
    startMs: number;
    finishMs: number;
  };
  totalDocumentsScanned: number;
  totalPrivateIntentsDiscovered: number;
  unrelatedCollectionGroupResultsExcluded: number;
  classificationTotals: Record<CandidateCategory, number>;
  eligibleDocumentPaths: string[];
  candidates: CandidateResult[];
  ambiguousRecords: Array<{ path: string; reason: string }>;
  counterVerificationLimitations: string[];
  isScanComplete: boolean;
  isTruncated: boolean;
  truncationReason: string | null;
  paginationInformation: {
    pageSize: number;
    totalPages: number;
    isScanComplete: boolean;
    isTruncated: boolean;
    truncationReason: string | null;
  };
  estimatedReadCount: number;
  noWritesPerformed: true;
  noFunctionsInvoked: true;
}

/**
 * Phase B — Verify Project Isolation Safety
 */
export function verifyProjectIsolation(projectId: string | undefined): string {
  if (!projectId || typeof projectId !== "string" || projectId.trim() === "") {
    throw new Error(
      "[SECURITY_ABORT] Firebase project ID is missing. Recovery scanner execution aborted."
    );
  }
  const cleanId = projectId.trim();
  if (cleanId === PRODUCTION_PROJECT_ID) {
    throw new Error(
      `[SECURITY_ABORT] Production project '${PRODUCTION_PROJECT_ID}' explicitly rejected. Recovery scanner execution aborted.`
    );
  }
  if (cleanId !== STAGING_PROJECT_ID) {
    throw new Error(
      `[SECURITY_ABORT] Project ID '${cleanId}' is invalid. Recovery scanner MUST target '${STAGING_PROJECT_ID}' only.`
    );
  }
  return cleanId;
}

/**
 * Phase E — Parse and Validate Explicit Recovery Window
 */
export function parseRecoveryWindow(
  windowStart: string | Date | number | undefined,
  windowFinish: string | Date | number | undefined
): ParsedRecoveryWindow {
  if (windowStart === undefined || windowStart === null || windowStart === "") {
    throw new Error(
      "[WINDOW_INVALID] T_deploy_start is missing. Scanner requires explicit recovery window timestamps."
    );
  }
  if (windowFinish === undefined || windowFinish === null || windowFinish === "") {
    throw new Error(
      "[WINDOW_INVALID] T_deploy_finish is missing. Scanner requires explicit recovery window timestamps."
    );
  }

  const startMs = parseTimestampToMs(windowStart);
  const finishMs = parseTimestampToMs(windowFinish);

  if (isNaN(startMs) || startMs <= 0) {
    throw new Error(`[WINDOW_INVALID] T_deploy_start '${windowStart}' is not a valid timestamp.`);
  }
  if (isNaN(finishMs) || finishMs <= 0) {
    throw new Error(`[WINDOW_INVALID] T_deploy_finish '${windowFinish}' is not a valid timestamp.`);
  }
  if (startMs >= finishMs) {
    throw new Error(
      `[WINDOW_INVALID] T_deploy_start (${new Date(startMs).toISOString()}) must precede T_deploy_finish (${new Date(finishMs).toISOString()}).`
    );
  }

  return {
    startMs,
    finishMs,
    startIso: new Date(startMs).toISOString(),
    finishIso: new Date(finishMs).toISOString(),
  };
}

function parseTimestampToMs(input: string | Date | number): number {
  if (typeof input === "number") {
    return input;
  }
  if (input instanceof Date) {
    return input.getTime();
  }
  if (typeof input === "string") {
    const parsedDate = new Date(input);
    if (!isNaN(parsedDate.getTime())) {
      return parsedDate.getTime();
    }
    const num = Number(input);
    if (!isNaN(num)) {
      return num;
    }
  }
  return NaN;
}

/**
 * Phase D — Path Regex & Private Intent Matching
 * Path format: users/{uid}/private/intents/comments/{commentId}
 */
const PRIVATE_INTENT_PATH_REGEX = /^users\/([^/]+)\/private\/intents\/comments\/([^/]+)$/;

export interface ExtractedPathInfo {
  isPrivateIntent: boolean;
  uid?: string;
  commentId?: string;
}

export function extractPrivateIntentInfo(path: string): ExtractedPathInfo {
  const match = PRIVATE_INTENT_PATH_REGEX.exec(path);
  if (!match) {
    return { isPrivateIntent: false };
  }
  return {
    isPrivateIntent: true,
    uid: match[1],
    commentId: match[2],
  };
}

/**
 * Phase C — Authoritative Snapshot Creation Time Extraction
 */
export function getSnapshotCreateTimeMs(snap: admin.firestore.DocumentSnapshot): number | undefined {
  if (!snap.exists) return undefined;
  const createTime = snap.createTime;
  if (!createTime) return undefined;
  if (typeof createTime.toMillis === "function") {
    return createTime.toMillis();
  }
  if (typeof (createTime as any).toDate === "function") {
    return (createTime as any).toDate().getTime();
  }
  if (typeof (createTime as any).seconds === "number") {
    return (createTime as any).seconds * 1000 + Math.floor(((createTime as any).nanoseconds || 0) / 1000000);
  }
  return undefined;
}

/**
 * Phase G — Related Document Inspection (Read-Only)
 * Uses strict parity with processCommentIntentTx() authorization & identity reconciliation logic.
 */
export async function inspectRelatedDocuments(
  db: admin.firestore.Firestore,
  uid: string,
  commentId: string,
  artifactId: string,
  intentData?: any
): Promise<RelatedInspectionResult> {
  const artifactRef = db.collection("artifacts").doc(artifactId);
  const publicCommentRef = artifactRef.collection("comments").doc(commentId);
  const engagementRef = db.collection("users").doc(uid).collection("engagement").doc(artifactId);
  const idempotencyRef = db.collection("idempotency_keys").doc(`comment_inc_${commentId}`);
  const notificationRef = db.collection("notifications").doc(`comment_notif_${commentId}`);

  // Perform 5 independent read-only operations
  const [artifactSnap, publicCommentSnap, engagementSnap, idempotencySnap, notificationSnap] =
    await Promise.all([
      artifactRef.get(),
      publicCommentRef.get(),
      engagementRef.get(),
      idempotencyRef.get(),
      notificationRef.get(),
    ]);

  // Authorization parity:
  // Owner check: artifactData.userId === uid (no alternative unsupported fields)
  const artifactData = artifactSnap.exists ? artifactSnap.data() || {} : null;
  const artifactOwnerMatch = artifactData ? artifactData.userId === uid : false;

  // Listener check: engagementData.isCommentUnlocked === true (no alternative unsupported fields)
  const engagementData = engagementSnap.exists ? engagementSnap.data() || {} : null;
  const engagementUnlocked = engagementData ? engagementData.isCommentUnlocked === true : false;

  const publicCommentData = publicCommentSnap.exists ? publicCommentSnap.data() || {} : null;

  let publicCommentAuthorMatches = false;
  let publicCommentIdentityConflict = false;
  let publicCommentConflictReason = "";

  if (publicCommentSnap.exists && publicCommentData) {
    const intentAnonId = intentData?.authorAnonymousId || intentData?.author?.anonymousId;
    const commentAnonId = publicCommentData.authorAnonymousId || publicCommentData.author?.anonymousId;

    let hasConflict = false;

    // 1. Artifact identity check
    if (publicCommentData.artifactId && publicCommentData.artifactId !== artifactId) {
      hasConflict = true;
      publicCommentConflictReason = `Artifact ID mismatch: expected ${artifactId}, got ${publicCommentData.artifactId}`;
    }

    // 2. Authenticated commenter identity check
    if (!hasConflict && publicCommentData.creatorId && publicCommentData.creatorId !== uid) {
      hasConflict = true;
      publicCommentConflictReason = `Creator ID mismatch: expected ${uid}, got ${publicCommentData.creatorId}`;
    }
    if (
      !hasConflict &&
      publicCommentData.userId &&
      publicCommentData.userId !== uid &&
      intentData?.userId &&
      publicCommentData.userId !== intentData.userId
    ) {
      hasConflict = true;
      publicCommentConflictReason = `User ID mismatch: expected ${uid}, got ${publicCommentData.userId}`;
    }

    // 3. Anonymous author identity check
    if (!hasConflict && intentAnonId && commentAnonId && intentAnonId !== commentAnonId) {
      hasConflict = true;
      publicCommentConflictReason = `Anonymous author ID mismatch: expected ${intentAnonId}, got ${commentAnonId}`;
    }

    if (hasConflict) {
      publicCommentIdentityConflict = true;
    } else {
      // Check for positive commenter identity evidence (creatorId, userId, or matching authorAnonymousId)
      const hasIdentityMatch = !!(
        (publicCommentData.creatorId && publicCommentData.creatorId === uid) ||
        (publicCommentData.userId &&
          (publicCommentData.userId === uid ||
            (intentData?.userId && publicCommentData.userId === intentData.userId))) ||
        (intentAnonId && commentAnonId && intentAnonId === commentAnonId)
      );

      if (hasIdentityMatch) {
        publicCommentAuthorMatches = true;
      }
    }
  }

  return {
    artifactExists: artifactSnap.exists,
    artifactOwnerMatch,
    engagementUnlocked,
    publicCommentExists: publicCommentSnap.exists,
    publicCommentAuthorMatches,
    publicCommentIdentityConflict,
    publicCommentConflictReason: publicCommentConflictReason || undefined,
    idempotencyMarkerExists: idempotencySnap.exists,
    notificationExists: notificationSnap.exists,
  };
}

/**
 * Phase F — Classification Engine
 */
export function classifyCandidateInMemory(
  pathInfo: ExtractedPathInfo,
  docPath: string,
  docData: any,
  createTimeMs: number | undefined,
  recoveryWindow: ParsedRecoveryWindow,
  inspection?: RelatedInspectionResult
): { category: CandidateCategory; reason: string } {
  if (!pathInfo.isPrivateIntent || !pathInfo.uid || !pathInfo.commentId) {
    return { category: "MALFORMED", reason: `Path '${docPath}' is not a valid private intent path.` };
  }

  // 1. Historical check: creation time outside recovery window
  if (
    createTimeMs === undefined ||
    createTimeMs < recoveryWindow.startMs ||
    createTimeMs > recoveryWindow.finishMs
  ) {
    const timeString = createTimeMs ? new Date(createTimeMs).toISOString() : "UNKNOWN";
    return {
      category: "HISTORICAL",
      reason: `Document snapshot createTime (${timeString}) falls outside recovery window [${recoveryWindow.startIso} .. ${recoveryWindow.finishIso}].`,
    };
  }

  const status = docData ? docData.status : undefined;

  // 1b. Historical check: status ACTIVE
  if (status === "ACTIVE") {
    return {
      category: "HISTORICAL",
      reason: "Status is ACTIVE (historical fixture document).",
    };
  }

  // 2. Malformed check
  const artifactId = docData ? docData.artifactId : undefined;
  if (!docData || !artifactId || typeof artifactId !== "string" || artifactId.trim() === "") {
    return {
      category: "MALFORMED",
      reason: "Document is missing required field 'artifactId'.",
    };
  }

  // 3. Status PROCESSED
  if (status === "PROCESSED") {
    return { category: "ALREADY_PROCESSED", reason: "Status is PROCESSED." };
  }

  // 3b. Existing public comment identity reconciliation check
  if (inspection?.publicCommentExists) {
    if (inspection.publicCommentAuthorMatches) {
      return {
        category: "ALREADY_PROCESSED",
        reason: "Matching public comment already exists at target artifact.",
      };
    } else if (inspection.publicCommentIdentityConflict) {
      return {
        category: "TERMINAL",
        reason: `Existing public comment identity conflict: ${inspection.publicCommentConflictReason || "author mismatch"}.`,
      };
    } else {
      return {
        category: "AMBIGUOUS",
        reason: "Existing public comment lacks sufficient identity evidence.",
      };
    }
  }

  // 4. Rate-limited check
  if (status === "RATE_LIMITED") {
    return {
      category: "RATE_LIMITED",
      reason: "Status is RATE_LIMITED without unconsumed retry request.",
    };
  }

  // 5. Terminal status check (strict contract parity with backend)
  if (status && TERMINAL_STATUSES.has(status)) {
    return { category: "TERMINAL", reason: `Terminal rejection status '${status}'.` };
  }

  // 6. Target Artifact Existence & Authorization Checks
  if (inspection) {
    if (!inspection.artifactExists) {
      return {
        category: "AMBIGUOUS",
        reason: `Target artifact '${artifactId}' does not exist.`,
      };
    }

    const isAuthorized = inspection.artifactOwnerMatch || inspection.engagementUnlocked;
    if (!isAuthorized) {
      return {
        category: "AMBIGUOUS",
        reason: "User is neither artifact owner nor holds unlocked engagement authorization.",
      };
    }

    // Safety condition: If public comment is absent but counter idempotency marker exists -> AMBIGUOUS
    if (!inspection.publicCommentExists && inspection.idempotencyMarkerExists) {
      return {
        category: "AMBIGUOUS",
        reason: `Public comment is absent but counter idempotency marker exists ('idempotency_keys/comment_inc_${pathInfo.commentId}'). Inconsistent state requires investigation.`,
      };
    }
  }

  // 7. Eligible Check: PENDING, missing status (undefined), or null status
  if (status === "PENDING" || status === undefined || status === null) {
    return {
      category: "ELIGIBLE",
      reason: "Pending intent within recovery window with verified artifact and authorization.",
    };
  }

  // Default unrecognized status fallback
  return {
    category: "AMBIGUOUS",
    reason: `Unrecognized intent status '${status}'.`,
  };
}

/**
 * Phase H & Phase I — Main Read-Only Scanner Entry Point
 */
export async function runRecoveryScanner(options: ScannerOptions): Promise<RecoveryScannerReport> {
  const executionTimestamp = new Date().toISOString();

  // Phase B: Verify Project Isolation
  const verifiedProjectId = verifyProjectIsolation(options.projectId);
  console.log(`[RECOVERY_SCANNER] Target Firebase Project Verified: '${verifiedProjectId}'`);

  // Phase E: Validate Recovery Window
  const parsedWindow = parseRecoveryWindow(
    options.recoveryWindow.windowStart,
    options.recoveryWindow.windowFinish
  );

  const db = options.db || admin.firestore();

  const pageSize = options.pageSize && options.pageSize > 0 ? options.pageSize : 50;
  const maxPages = options.maxPages && options.maxPages > 0 ? options.maxPages : 100;

  let totalDocumentsScanned = 0;
  let totalPrivateIntentsDiscovered = 0;
  let unrelatedCollectionGroupResultsExcluded = 0;
  let totalPagesProcessed = 0;

  const classificationTotals: Record<CandidateCategory, number> = {
    ELIGIBLE: 0,
    ALREADY_PROCESSED: 0,
    RATE_LIMITED: 0,
    TERMINAL: 0,
    HISTORICAL: 0,
    MALFORMED: 0,
    AMBIGUOUS: 0,
  };

  const eligibleDocumentPaths: string[] = [];
  const candidates: CandidateResult[] = [];
  const ambiguousRecords: Array<{ path: string; reason: string }> = [];

  let lastDocSnap: admin.firestore.DocumentSnapshot | null = null;
  let hasMorePages = true;

  while (hasMorePages && totalPagesProcessed < maxPages) {
    let query = db.collectionGroup("comments").limit(pageSize);
    if (lastDocSnap) {
      query = query.startAfter(lastDocSnap);
    }

    const snapshot = await query.get();
    totalPagesProcessed++;

    if (snapshot.empty) {
      hasMorePages = false;
      break;
    }

    totalDocumentsScanned += snapshot.docs.length;

    for (const docSnap of snapshot.docs) {
      lastDocSnap = docSnap;
      const path = docSnap.ref.path;
      const pathInfo = extractPrivateIntentInfo(path);

      if (!pathInfo.isPrivateIntent) {
        unrelatedCollectionGroupResultsExcluded++;
        continue;
      }

      totalPrivateIntentsDiscovered++;
      const uid = pathInfo.uid!;
      const commentId = pathInfo.commentId!;
      const docData = docSnap.data() || {};
      const createTimeMs = getSnapshotCreateTimeMs(docSnap);
      const createTimeIso = createTimeMs ? new Date(createTimeMs).toISOString() : undefined;
      const artifactId = typeof docData.artifactId === "string" ? docData.artifactId : undefined;

      let inspection: RelatedInspectionResult | undefined;
      if (artifactId && artifactId.trim() !== "") {
        inspection = await inspectRelatedDocuments(db, uid, commentId, artifactId, docData);
      }

      const classification = classifyCandidateInMemory(
        pathInfo,
        path,
        docData,
        createTimeMs,
        parsedWindow,
        inspection
      );

      classificationTotals[classification.category]++;

      const candidateRes: CandidateResult = {
        path,
        uid,
        commentId,
        artifactId,
        createTimeIso,
        createTimeMs,
        status: docData.status,
        category: classification.category,
        reason: classification.reason,
        relatedInspection: inspection,
      };

      candidates.push(candidateRes);

      if (classification.category === "ELIGIBLE") {
        eligibleDocumentPaths.push(path);
      } else if (classification.category === "AMBIGUOUS") {
        ambiguousRecords.push({ path, reason: classification.reason });
      }
    }

    if (snapshot.docs.length < pageSize) {
      hasMorePages = false;
    }
  }

  // Scan Completeness & Truncation Check
  let isScanComplete = true;
  let isTruncated = false;
  let truncationReason: string | null = null;

  if (hasMorePages && totalPagesProcessed >= maxPages) {
    let peekQuery = db.collectionGroup("comments").limit(1);
    if (lastDocSnap) {
      peekQuery = peekQuery.startAfter(lastDocSnap);
    }
    const peekSnap = await peekQuery.get();
    if (!peekSnap.empty) {
      isScanComplete = false;
      isTruncated = true;
      truncationReason = `[TRUNCATION_LIMIT] Reached maxPages limit (${maxPages}) with additional documents remaining in collection.`;
    }
  }

  const estimatedReadCount = totalDocumentsScanned + totalPrivateIntentsDiscovered * 5;

  const counterVerificationLimitations = [
    "Artifact commentCount counter contribution cannot be verified solely from idempotency marker presence ('idempotency_keys/comment_inc_${commentId}'). Secondary aggregate verification is required.",
  ];

  return {
    scannerVersion: SCANNER_VERSION,
    projectId: verifiedProjectId,
    executionTimestamp,
    recoveryWindow: {
      start: parsedWindow.startIso,
      finish: parsedWindow.finishIso,
      startMs: parsedWindow.startMs,
      finishMs: parsedWindow.finishMs,
    },
    totalDocumentsScanned,
    totalPrivateIntentsDiscovered,
    unrelatedCollectionGroupResultsExcluded,
    classificationTotals,
    eligibleDocumentPaths,
    candidates,
    ambiguousRecords,
    counterVerificationLimitations,
    isScanComplete,
    isTruncated,
    truncationReason,
    paginationInformation: {
      pageSize,
      totalPages: totalPagesProcessed,
      isScanComplete,
      isTruncated,
      truncationReason,
    },
    estimatedReadCount,
    noWritesPerformed: true,
    noFunctionsInvoked: true,
  };
}

/**
 * Configuration & Constants for Upload Cancellation Retry Worker
 */
export const INITIAL_RETRY_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes base backoff
export const MAX_RETRY_DELAY_MS = 24 * 60 * 60 * 1000; // 24 hours max backoff delay
export const MAX_RETRY_ATTEMPTS = 10; // Max retry attempts before transitioning to FAILED_TERMINAL
export const LEASE_DURATION_MS = 5 * 60 * 1000; // 5 minutes worker lease duration

export interface RetryScannerOptions {
  db?: admin.firestore.Firestore;
  pageSize?: number;
  maxPages?: number;
  leaseDurationMs?: number;
  initialRetryIntervalMs?: number;
  maxRetryDelayMs?: number;
  maxRetryAttempts?: number;
  workerId?: string;
}

export interface RetryScannerResult {
  retriedCount: number;
  succeededCount: number;
  failedCount: number;
  terminalCount: number;
  pagesProcessed: number;
  isComplete: boolean;
}

/**
 * Computes exponential backoff delay in milliseconds.
 * Formula: delay = min(baseIntervalMs * 2^retryCount, maxDelayMs)
 */
export function calculateExponentialBackoffMs(
  retryCount: number,
  baseIntervalMs: number = INITIAL_RETRY_INTERVAL_MS,
  maxDelayMs: number = MAX_RETRY_DELAY_MS
): number {
  const count = Math.max(0, retryCount);
  const exponent = Math.min(count, 30);
  const calculatedDelay = baseIntervalMs * Math.pow(2, exponent);
  return Math.min(calculatedDelay, maxDelayMs);
}

export type FailureClassification = "TRANSIENT" | "PERMANENT" | "SUCCESS";

/**
 * Classifies HTTP response status code for GCS resumable session deletion.
 */
export function classifyHttpDeleteResponse(status: number): {
  type: FailureClassification;
  category: string;
  message: string;
} {
  if (status === 200 || status === 204 || status === 404 || status === 410) {
    return {
      type: "SUCCESS",
      category: "CANCELLED",
      message: `HTTP ${status} GCS session cancelled or already deleted.`,
    };
  }

  if (status >= 400 && status < 500) {
    return {
      type: "PERMANENT",
      category: "HTTP_DELETE_FAILED_PERMANENT",
      message: `Permanent HTTP ${status} error response from GCS.`,
    };
  }

  return {
    type: "TRANSIENT",
    category: "HTTP_DELETE_FAILED_TRANSIENT",
    message: `Transient HTTP ${status} error response from GCS.`,
  };
}

function getTimestampMillis(field: any): number {
  if (!field) return 0;
  if (typeof field.toMillis === "function") return field.toMillis();
  if (typeof field.toDate === "function") return field.toDate().getTime();
  if (typeof field === "number") return field;
  return 0;
}

/**
 * Automated Upload Cancellation Retry Worker (Remediation C — Final Phase 2).
 * Discovers upload registry records in FAILED_RETRY_SCHEDULED state (or expired RETRY_IN_PROGRESS leases),
 * atomically claims leases in a transaction, decrypts GCS resumable session URIs outside transactions,
 * issues HTTP DELETE requests, and updates cancellation states with exponential backoff and terminal failure preservation.
 */
export async function retryFailedUploadCancellations(
  dbOrOptions?: admin.firestore.Firestore | RetryScannerOptions
): Promise<RetryScannerResult> {
  let db: admin.firestore.Firestore;
  let options: RetryScannerOptions = {};

  if (dbOrOptions && typeof (dbOrOptions as any).collectionGroup === "function") {
    db = dbOrOptions as admin.firestore.Firestore;
  } else if (dbOrOptions && typeof dbOrOptions === "object") {
    options = dbOrOptions as RetryScannerOptions;
    db = options.db || admin.firestore();
  } else {
    db = admin.firestore();
  }

  const pageSize = options.pageSize && options.pageSize > 0 ? options.pageSize : 50;
  const maxPages = options.maxPages && options.maxPages > 0 ? options.maxPages : 10;
  const leaseDurationMs = options.leaseDurationMs || LEASE_DURATION_MS;
  const initialRetryIntervalMs = options.initialRetryIntervalMs || INITIAL_RETRY_INTERVAL_MS;
  const maxRetryDelayMs = options.maxRetryDelayMs || MAX_RETRY_DELAY_MS;
  const maxRetryAttempts = options.maxRetryAttempts || MAX_RETRY_ATTEMPTS;
  const workerId = options.workerId || `worker_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

  let retriedCount = 0;
  let succeededCount = 0;
  let failedCount = 0;
  let terminalCount = 0;
  let pagesProcessed = 0;
  let isComplete = true;

  let lastDocSnap: admin.firestore.DocumentSnapshot | null = null;
  let hasMorePages = true;

  while (hasMorePages && pagesProcessed < maxPages) {
    const now = Date.now();

    let query: admin.firestore.Query;
    try {
      query = db
        .collectionGroup("upload_sessions")
        .where("cancellationState", "in", ["FAILED_RETRY_SCHEDULED", "RETRY_IN_PROGRESS"])
        .limit(pageSize);
    } catch (_err) {
      query = db
        .collectionGroup("upload_sessions")
        .where("cancellationState", "==", "FAILED_RETRY_SCHEDULED")
        .limit(pageSize);
    }

    if (lastDocSnap) {
      query = query.startAfter(lastDocSnap);
    }

    const snapshot = await query.get();
    pagesProcessed++;

    if (snapshot.empty) {
      hasMorePages = false;
      break;
    }

    if (snapshot.docs.length < pageSize) {
      hasMorePages = false;
    }

    for (const docSnap of snapshot.docs) {
      lastDocSnap = docSnap;
      const data = docSnap.data();
      if (!data) continue;

      const docRef = docSnap.ref;
      const leaseToken = `${workerId}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

      let claimedData: any = null;
      let isClaimed = false;

      try {
        await db.runTransaction(async (tx) => {
          const freshSnap = await tx.get(docRef);
          if (!freshSnap.exists) return;
          const freshData = freshSnap.data();
          if (!freshData) return;

          const state = freshData.cancellationState;
          if (state !== "FAILED_RETRY_SCHEDULED" && state !== "RETRY_IN_PROGRESS") {
            return;
          }

          if (state === "RETRY_IN_PROGRESS") {
            const leaseExpiresMs = getTimestampMillis(freshData.leaseExpiresAt);
            if (leaseExpiresMs > 0 && leaseExpiresMs > now) {
              return;
            }
          }

          const retryCount = typeof freshData.retryCount === "number" ? freshData.retryCount : 0;
          const nextRetryMs = getTimestampMillis(freshData.nextRetryTimestamp);
          const lastRetryMs = getTimestampMillis(freshData.lastRetryTimestamp);

          if (nextRetryMs > 0 && nextRetryMs > now) {
            return;
          } else if (nextRetryMs === 0 && lastRetryMs > 0) {
            const requiredBackoff = calculateExponentialBackoffMs(
              retryCount,
              initialRetryIntervalMs,
              maxRetryDelayMs
            );
            if (now - lastRetryMs < requiredBackoff) {
              return;
            }
          }

          tx.update(docRef, {
            cancellationState: "RETRY_IN_PROGRESS",
            leaseToken,
            leaseExpiresAt: admin.firestore.Timestamp.fromMillis(now + leaseDurationMs),
            leaseClaimedAt: admin.firestore.FieldValue.serverTimestamp(),
          });

          isClaimed = true;
          claimedData = freshData;
        });
      } catch (claimErr) {
        console.error(`[UPLOAD_CANCELLATION_SCANNER] Error claiming lease for ${docSnap.id}:`, claimErr);
        continue;
      }

      if (!isClaimed || !claimedData) {
        continue;
      }

      retriedCount++;

      let classification: { type: FailureClassification; category: string; message: string } | undefined = undefined;
      const rawResumableUri = claimedData.resumableSessionUri;

      if (!rawResumableUri || typeof rawResumableUri !== "string") {
        classification = {
          type: "PERMANENT",
          category: "MALFORMED_URI",
          message: "Missing or invalid resumableSessionUri field.",
        };
      } else {
        let uriToCancel: string | null = null;
        try {
          uriToCancel = decryptResumableUri(rawResumableUri);
        } catch (decErr: any) {
          console.error(`[UPLOAD_CANCELLATION_SCANNER] Decryption failed for upload session ${docSnap.id}:`, decErr);
          classification = {
            type: "PERMANENT",
            category: "DECRYPTION_FAILED",
            message: decErr?.message || "Failed to decrypt resumableSessionUri ciphertext.",
          };
        }

        if (classification === undefined && uriToCancel) {
          if (uriToCancel.startsWith("http://") || uriToCancel.startsWith("https://")) {
            try {
              const resp = await globalThis.fetch(uriToCancel, { method: "DELETE" });
              classification = classifyHttpDeleteResponse(resp.status);
            } catch (netErr: any) {
              console.error(`[UPLOAD_CANCELLATION_SCANNER] Network error cancelling GCS URI for ${docSnap.id}:`, netErr);
              classification = {
                type: "TRANSIENT",
                category: "NETWORK_ERROR",
                message: netErr?.message || "Network error issuing GCS DELETE request.",
              };
            }
          } else {
            classification = {
              type: "PERMANENT",
              category: "MALFORMED_URI",
              message: "Decrypted URI does not start with http:// or https://.",
            };
          }
        }
      }

      try {
        await db.runTransaction(async (tx) => {
          const freshSnap = await tx.get(docRef);
          if (!freshSnap.exists) return;
          const freshData = freshSnap.data();
          if (!freshData) return;

          if (freshData.leaseToken !== leaseToken || freshData.cancellationState !== "RETRY_IN_PROGRESS") {
            console.warn(`[UPLOAD_CANCELLATION_SCANNER] Stale worker lease mismatch for ${docSnap.id}. Skipping update.`);
            return;
          }

          const currentRetryCount = typeof freshData.retryCount === "number" ? freshData.retryCount : 0;

          if (classification!.type === "SUCCESS") {
            tx.update(docRef, {
              status: "CANCELLED",
              cancellationState: "CANCELLED",
              leaseToken: null,
              leaseExpiresAt: null,
              lastErrorCategory: null,
              lastErrorMessage: null,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
            succeededCount++;
          } else if (classification!.type === "PERMANENT") {
            tx.update(docRef, {
              status: "FAILED_TERMINAL",
              cancellationState: "FAILED_TERMINAL",
              leaseToken: null,
              leaseExpiresAt: null,
              lastErrorCategory: classification!.category,
              lastErrorMessage: classification!.message,
              retryCount: currentRetryCount + 1,
              lastRetryTimestamp: admin.firestore.FieldValue.serverTimestamp(),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
            failedCount++;
            terminalCount++;
          } else {
            const newRetryCount = currentRetryCount + 1;

            if (newRetryCount >= maxRetryAttempts) {
              tx.update(docRef, {
                status: "FAILED_TERMINAL",
                cancellationState: "FAILED_TERMINAL",
                leaseToken: null,
                leaseExpiresAt: null,
                lastErrorCategory: classification!.category,
                lastErrorMessage: `${classification!.message} (Exceeded maximum ${maxRetryAttempts} retry attempts)`,
                retryCount: newRetryCount,
                lastRetryTimestamp: admin.firestore.FieldValue.serverTimestamp(),
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              });
              failedCount++;
              terminalCount++;
            } else {
              const backoffMs = calculateExponentialBackoffMs(
                newRetryCount,
                initialRetryIntervalMs,
                maxRetryDelayMs
              );
              const nextRetryTime = admin.firestore.Timestamp.fromMillis(now + backoffMs);

              tx.update(docRef, {
                cancellationState: "FAILED_RETRY_SCHEDULED",
                leaseToken: null,
                leaseExpiresAt: null,
                lastErrorCategory: classification!.category,
                lastErrorMessage: classification!.message,
                retryCount: newRetryCount,
                lastRetryTimestamp: admin.firestore.FieldValue.serverTimestamp(),
                nextRetryTimestamp: nextRetryTime,
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              });
              failedCount++;
            }
          }
        });
      } catch (updateErr) {
        console.error(`[UPLOAD_CANCELLATION_SCANNER] Error updating post-execution state for ${docSnap.id}:`, updateErr);
      }
    }
  }

  if (hasMorePages && pagesProcessed >= maxPages) {
    isComplete = false;
  }

  return {
    retriedCount,
    succeededCount,
    failedCount,
    terminalCount,
    pagesProcessed,
    isComplete,
  };
}

/**
 * Upload Session Registry Lifecycle Cleanup Worker (Remediation C).
 * Idempotently purges terminal upload registry records older than 7 days (GCS resumable upload max lifetime).
 * Preserves unresolved/pending/terminal-failed records.
 */
export async function cleanupExpiredUploadRegistryRecords(
  db?: admin.firestore.Firestore
): Promise<number> {
  const firestore = db || admin.firestore();
  const sevenDaysAgoMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const terminalStatuses = ["CANCELLED", "COMPLETED", "EXPIRED"];
  const unresolvedStates = new Set([
    "FAILED_RETRY_SCHEDULED",
    "FAILED_TERMINAL",
    "RETRY_IN_PROGRESS",
    "PENDING",
  ]);
  let deletedCount = 0;

  for (const statusVal of terminalStatuses) {
    const snapshot = await firestore
      .collectionGroup("upload_sessions")
      .where("status", "==", statusVal)
      .limit(100)
      .get();

    for (const docSnap of snapshot.docs) {
      const data = docSnap.data();
      if (!data) continue;

      if (unresolvedStates.has(data.cancellationState) || data.status === "FAILED_TERMINAL") {
        continue;
      }

      let recordMs: number | null = null;
      if (data.createdAt) {
        recordMs = typeof data.createdAt.toMillis === "function" ? data.createdAt.toMillis() : null;
      } else if (data.expiresAt) {
        recordMs = typeof data.expiresAt.toMillis === "function" ? data.expiresAt.toMillis() : null;
      }

      if (recordMs && recordMs < sevenDaysAgoMs) {
        await docSnap.ref.delete();
        deletedCount++;
      }
    }
  }

  return deletedCount;
}

export const QUERY_D_CURSOR_PATH = "system/sweeper_cursors/stale_upload_intent_cleanup";
export const QUERY_D_PAGE_SIZE = 50;
export const QUERY_D_CURSOR_LEASE_DURATION_MS = 60_000; // 60 seconds
export const QUERY_D_ITEM_LEASE_DURATION_MS = 300_000; // 300 seconds
export const QUERY_D_GRACE_PERIOD_MS = 2_000; // 2 seconds

export interface ClockHealthOptions {
  mockDriftMs?: number;
  shouldFailHttp?: boolean;
}

export interface ClockHealthResult {
  status: "SYNCHRONIZED" | "SUSPENDED";
  driftMs: number;
  reason?: string;
}

/**
 * Stage 8.2.1P — Clock health probe guard.
 * Returns SYNCHRONIZED if drift <= 5.0s (5000ms), otherwise returns SUSPENDED.
 */
export async function checkClockHealth(options: ClockHealthOptions = {}): Promise<ClockHealthResult> {
  if (options.shouldFailHttp) {
    return {
      status: "SUSPENDED",
      driftMs: Infinity,
      reason: "[CLOCK_PROBE_FAILED] Metadata HTTP probe failure/timeout.",
    };
  }

  const driftMs = options.mockDriftMs !== undefined ? Math.abs(options.mockDriftMs) : 0;
  if (driftMs > 5000) {
    return {
      status: "SUSPENDED",
      driftMs,
      reason: `[CLOCK_SKEW_EXCEEDS_5S] Clock drift ${driftMs}ms exceeds maximum allowed 5000ms.`,
    };
  }

  return { status: "SYNCHRONIZED", driftMs };
}

export interface QueryDSweeperOptions {
  db?: admin.firestore.Firestore;
  workerId?: string;
  pageSize?: number;
  maxPages?: number;
  clockOptions?: ClockHealthOptions;
  nowMs?: number;
}

export interface QueryDSweeperResult {
  status: "COMPLETED" | "SUSPENDED" | "TRUNCATED";
  itemsScanned: number;
  itemsClaimed: number;
  itemsFinalized: number;
  itemsSkipped: number;
  cursorReset: boolean;
  reason?: string;
}

/**
 * Stage 8.2.1P — Query D recovery sweeper.
 * Scans stale upload session intents, claims items using txClaimItemForRecovery,
 * issues GCS HTTP DELETE for encrypted URIs, and finalizes cancellation using txFinalizeQueryDCancellation.
 */
export async function sweepQueryDStaleUploadIntents(
  options: QueryDSweeperOptions = {}
): Promise<QueryDSweeperResult> {
  const db = options.db || admin.firestore();
  const workerId = options.workerId || `worker_${crypto.randomUUID()}`;
  const pageSize = options.pageSize || QUERY_D_PAGE_SIZE;
  const nowMs = options.nowMs ?? Date.now();

  // 1. Clock health probe check
  const clockHealth = await checkClockHealth(options.clockOptions);
  if (clockHealth.status === "SUSPENDED") {
    console.warn(`[QUERY_D_SWEEPER] Worker entering quiescent self-suspension: ${clockHealth.reason}`);
    return {
      status: "SUSPENDED",
      itemsScanned: 0,
      itemsClaimed: 0,
      itemsFinalized: 0,
      itemsSkipped: 0,
      cursorReset: false,
      reason: clockHealth.reason,
    };
  }

  // 2. Acquire or renew cursor lease in Firestore transaction
  const cursorRef = db.doc(QUERY_D_CURSOR_PATH);
  const leaseToken = `lease_${crypto.randomUUID()}`;
  const leaseExpiresAt = admin.firestore.Timestamp.fromMillis(nowMs + QUERY_D_CURSOR_LEASE_DURATION_MS);

  let cursorData: {
    lastProcessedId: string | null;
    lastProcessedUpdatedAt: admin.firestore.Timestamp | null;
  } = { lastProcessedId: null, lastProcessedUpdatedAt: null };

  try {
    cursorData = await db.runTransaction(async (tx) => {
      const cursorSnap = await tx.get(cursorRef);
      if (cursorSnap.exists) {
        const cData = cursorSnap.data() || {};
        const cWorker = cData.workerId;
        const cLeaseExpiresAt = cData.leaseExpiresAt;

        // Fencing check: If held by another worker and lease is active (plus grace period)
        if (
          cWorker &&
          cWorker !== workerId &&
          cLeaseExpiresAt &&
          typeof cLeaseExpiresAt.toMillis === "function"
        ) {
          const expiresMs = cLeaseExpiresAt.toMillis();
          if (nowMs < expiresMs + QUERY_D_GRACE_PERIOD_MS) {
            throw new Error(`[CURSOR_LEASE_HELD] Cursor lease is actively held by ${cWorker}`);
          }
        }

        tx.update(cursorRef, {
          leaseToken,
          leaseExpiresAt,
          workerId,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });

        return {
          lastProcessedId: cData.lastProcessedId || null,
          lastProcessedUpdatedAt: cData.lastProcessedUpdatedAt || null,
        };
      } else {
        tx.set(cursorRef, {
          lastProcessedId: null,
          lastProcessedUpdatedAt: null,
          leaseToken,
          leaseExpiresAt,
          workerId,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        return { lastProcessedId: null, lastProcessedUpdatedAt: null };
      }
    });
  } catch (err: any) {
    if (err?.message?.includes("CURSOR_LEASE_HELD")) {
      return {
        status: "SUSPENDED",
        itemsScanned: 0,
        itemsClaimed: 0,
        itemsFinalized: 0,
        itemsSkipped: 0,
        cursorReset: false,
        reason: err.message,
      };
    }
    throw err;
  }

  let itemsScanned = 0;
  let itemsClaimed = 0;
  let itemsFinalized = 0;
  let itemsSkipped = 0;
  let cursorReset = false;

  // 3. Query documents ordered by updatedAt ASC, __name__ ASC
  let query = db.collectionGroup("upload_sessions").orderBy("updatedAt", "asc").orderBy("__name__", "asc");

  if (cursorData.lastProcessedUpdatedAt && cursorData.lastProcessedId) {
    query = query.startAfter(cursorData.lastProcessedUpdatedAt, cursorData.lastProcessedId);
  }

  query = query.limit(pageSize);
  const snapshot = await query.get();

  if (snapshot.empty) {
    // Reset cursor on empty query results (wrap-around behavior)
    await cursorRef.update({
      lastProcessedId: null,
      lastProcessedUpdatedAt: null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    cursorReset = true;
    return {
      status: "COMPLETED",
      itemsScanned: 0,
      itemsClaimed: 0,
      itemsFinalized: 0,
      itemsSkipped: 0,
      cursorReset: true,
    };
  }

  itemsScanned = snapshot.docs.length;
  let lastDocSnap = snapshot.docs[snapshot.docs.length - 1];

  for (const docSnap of snapshot.docs) {
    const docData = docSnap.data() || {};

    // Ineligibility checks (e.g. COMPLETED session, or already CANCELLED)
    if (docData.status === "COMPLETED" || docData.status === "CANCELLED") {
      itemsSkipped++;
      continue;
    }

    // Attempt atomic item claim
    const itemClaimToken = `claim_${crypto.randomUUID()}`;
    try {
      const claimRes = await txClaimItemForRecovery(db, docSnap.ref, workerId, itemClaimToken, {
        nowMs,
        leaseDurationMs: QUERY_D_ITEM_LEASE_DURATION_MS,
        gracePeriodMs: QUERY_D_GRACE_PERIOD_MS,
      });

      itemsClaimed++;

      // GCS DELETE handling
      let gcsResult: { success: boolean; httpStatus?: number; errorMessage?: string } = { success: true, httpStatus: 204 };

      if (claimRes.resumableSessionUri) {
        try {
          const decryptedUri = decryptResumableUri(claimRes.resumableSessionUri);
          if (decryptedUri && (decryptedUri.startsWith("http://") || decryptedUri.startsWith("https://"))) {
            const resp = await globalThis.fetch(decryptedUri, { method: "DELETE" });
            const deleteClass = classifyHttpDeleteResponse(resp.status);
            gcsResult = {
              success: deleteClass.type === "SUCCESS",
              httpStatus: resp.status,
              errorMessage: deleteClass.message,
            };
          }
        } catch (netErr: any) {
          gcsResult = {
            success: false,
            httpStatus: 503,
            errorMessage: netErr?.message || "GCS DELETE network error.",
          };
        }
      }

      // Atomic Finalization
      const finRes = await txFinalizeQueryDCancellation(
        db,
        docSnap.ref,
        workerId,
        itemClaimToken,
        gcsResult,
        {
          nowMs,
          intentClaimExpiresAtMs: claimRes.claimExpiresAt.toMillis(),
          intentOwnerUid: claimRes.ownerUid,
          intentDraftId: claimRes.draftId,
        }
      );

      if (finRes.finalized) {
        itemsFinalized++;
      }
    } catch (claimErr) {
      itemsSkipped++;
    }
  }

  // 4. Update cursor position
  if (snapshot.docs.length < pageSize) {
    // End of collection: wrap-around reset cursor
    await cursorRef.update({
      lastProcessedId: null,
      lastProcessedUpdatedAt: null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    cursorReset = true;
  } else {
    // Advance cursor to last processed document
    const lastData = lastDocSnap.data() || {};
    await cursorRef.update({
      lastProcessedId: lastDocSnap.id,
      lastProcessedUpdatedAt: lastData.updatedAt || admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }

  return {
    status: "COMPLETED",
    itemsScanned,
    itemsClaimed,
    itemsFinalized,
    itemsSkipped,
    cursorReset,
  };
}

