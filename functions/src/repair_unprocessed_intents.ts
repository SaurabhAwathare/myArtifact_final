import * as admin from "firebase-admin";
import {
  runRecoveryScanner,
  verifyProjectIsolation,
  parseRecoveryWindow,
  RecoveryWindowInput,
  RecoveryScannerReport,
} from "./recovery_scanner";
import { processCommentIntentTx } from "./index";

/**
 * Recovery Harness Version
 */
export const HARNESS_VERSION = "1.0.0";

export interface RecoveryHarnessOptions {
  projectId: string;
  recoveryWindow: RecoveryWindowInput;
  dryRun?: boolean;
  execute?: boolean;
  candidateLimit?: number;
  pageSize?: number;
  maxPages?: number;
  db?: admin.firestore.Firestore;
  nowMs?: number;
}

export type CandidateExecutionResultStatus =
  | "SUCCESS"
  | "SKIPPED_DRY_RUN"
  | "SKIPPED_INELIGIBLE"
  | "SKIPPED_ALREADY_PROCESSED"
  | "REJECTED"
  | "FAILED";

export interface CandidateExecutionResult {
  path: string;
  uid: string;
  commentId: string;
  artifactId?: string;
  previousStatus?: string;
  classification: string;
  executionMode: "DRY_RUN" | "EXECUTE";
  result: CandidateExecutionResultStatus;
  rejectionReason?: string;
  errorDetails?: string;
  postRecoveryStatus?: string;
}

export interface RecoveryHarnessReport {
  harnessVersion: string;
  projectId: string;
  executionTimestamp: string;
  executionMode: "DRY_RUN" | "EXECUTE";
  recoveryWindow: {
    start: string;
    finish: string;
    startMs: number;
    finishMs: number;
  };
  totalDiscovered: number;
  eligibleCandidates: number;
  successfullyProcessed: number;
  alreadyProcessed: number;
  skipped: number;
  rejected: number;
  failed: number;
  remainingEligibleCandidates: number;
  candidateLimit?: number;
  isTruncated: boolean;
  results: CandidateExecutionResult[];
  noWritesPerformed: boolean;
}

/**
 * Validates harness configuration and options.
 * Enforces strict staging project isolation and valid time window parameters.
 */
export function validateHarnessOptions(options: RecoveryHarnessOptions): {
  verifiedProjectId: string;
  parsedWindow: ReturnType<typeof parseRecoveryWindow>;
  isDryRun: boolean;
} {
  // Phase 1: Verify Project Isolation Safety
  const verifiedProjectId = verifyProjectIsolation(options.projectId);

  // Phase 2: Parse and Validate Time Window
  const parsedWindow = parseRecoveryWindow(
    options.recoveryWindow.windowStart,
    options.recoveryWindow.windowFinish
  );

  // Safety Requirement: Default execution mode MUST be dry-run.
  // Execution requires dryRun === false AND execute === true.
  const isDryRun = !(options.dryRun === false && options.execute === true);

  return {
    verifiedProjectId,
    parsedWindow,
    isDryRun,
  };
}

/**
 * Primary recovery execution harness entry point.
 * Bounded, safe recovery harness for Artifact comment pipeline intents stranded during trigger cutover.
 */
export async function runRecoveryExecutionHarness(
  options: RecoveryHarnessOptions
): Promise<RecoveryHarnessReport> {
  const executionTimestamp = new Date().toISOString();

  // 1. Project Validation & Safety Pre-flight Checks
  const { verifiedProjectId, parsedWindow, isDryRun } = validateHarnessOptions(options);

  const executionMode: "DRY_RUN" | "EXECUTE" = isDryRun ? "DRY_RUN" : "EXECUTE";

  console.log(
    `[RECOVERY_HARNESS] Initializing harness v${HARNESS_VERSION} | Mode=${executionMode} | Project='${verifiedProjectId}'`
  );

  const db = options.db || admin.firestore();

  // 2. Discovery & Candidate Classification using authoritative recovery scanner
  const scannerReport: RecoveryScannerReport = await runRecoveryScanner({
    projectId: verifiedProjectId,
    recoveryWindow: options.recoveryWindow,
    pageSize: options.pageSize,
    maxPages: options.maxPages,
    db,
  });

  const candidateLimit =
    typeof options.candidateLimit === "number" && options.candidateLimit > 0
      ? options.candidateLimit
      : Infinity;

  let successfullyProcessed = 0;
  let alreadyProcessed = 0;
  let skipped = 0;
  let rejected = 0;
  let failed = 0;
  let eligibleCount = 0;

  const results: CandidateExecutionResult[] = [];

  // Filter candidates according to eligibility policy
  let processedEligibleCount = 0;

  for (const candidate of scannerReport.candidates) {
    const isCandidateEligible = candidate.category === "ELIGIBLE";

    if (isCandidateEligible) {
      eligibleCount++;
    }

    // Ineligible or non-eligible candidate handling
    if (!isCandidateEligible) {
      skipped++;
      let status: CandidateExecutionResultStatus = "SKIPPED_INELIGIBLE";
      if (candidate.category === "ALREADY_PROCESSED") {
        status = "SKIPPED_ALREADY_PROCESSED";
        alreadyProcessed++;
      }

      results.push({
        path: candidate.path,
        uid: candidate.uid,
        commentId: candidate.commentId,
        artifactId: candidate.artifactId,
        previousStatus: candidate.status,
        classification: candidate.category,
        executionMode,
        result: status,
        rejectionReason: candidate.reason,
      });
      continue;
    }

    // Candidate limit boundary check
    if (processedEligibleCount >= candidateLimit) {
      skipped++;
      results.push({
        path: candidate.path,
        uid: candidate.uid,
        commentId: candidate.commentId,
        artifactId: candidate.artifactId,
        previousStatus: candidate.status,
        classification: candidate.category,
        executionMode,
        result: "SKIPPED_INELIGIBLE",
        rejectionReason: `Candidate limit reached (${candidateLimit}).`,
      });
      continue;
    }

    processedEligibleCount++;

    // DRY-RUN MODE: Perform zero writes, invoke zero comment processing transactions
    if (isDryRun) {
      skipped++;
      results.push({
        path: candidate.path,
        uid: candidate.uid,
        commentId: candidate.commentId,
        artifactId: candidate.artifactId,
        previousStatus: candidate.status,
        classification: candidate.category,
        executionMode: "DRY_RUN",
        result: "SKIPPED_DRY_RUN",
        rejectionReason: "Dry-run mode active; execution skipped.",
        postRecoveryStatus: candidate.status,
      });
      continue;
    }

    // EXECUTE MODE: Re-verify project isolation before invoking processing transaction
    verifyProjectIsolation(options.projectId);

    // Revalidate candidate status immediately before processing
    const intentRef = db
      .collection("users")
      .doc(candidate.uid)
      .collection("private")
      .doc("intents")
      .collection("comments")
      .doc(candidate.commentId);

    try {
      const freshSnap = await intentRef.get();
      if (!freshSnap.exists) {
        skipped++;
        results.push({
          path: candidate.path,
          uid: candidate.uid,
          commentId: candidate.commentId,
          artifactId: candidate.artifactId,
          previousStatus: candidate.status,
          classification: candidate.category,
          executionMode: "EXECUTE",
          result: "SKIPPED_INELIGIBLE",
          rejectionReason: "Intent document disappeared before transaction execution.",
        });
        continue;
      }

      const freshData = freshSnap.data() || {};
      const freshStatus = freshData.status || "PENDING";

      if (freshStatus === "PROCESSED") {
        alreadyProcessed++;
        skipped++;
        results.push({
          path: candidate.path,
          uid: candidate.uid,
          commentId: candidate.commentId,
          artifactId: candidate.artifactId,
          previousStatus: freshStatus,
          classification: "ALREADY_PROCESSED",
          executionMode: "EXECUTE",
          result: "SKIPPED_ALREADY_PROCESSED",
          rejectionReason: "Intent status transitioned to PROCESSED prior to execution.",
          postRecoveryStatus: freshStatus,
        });
        continue;
      }

      // Authoritative processing via existing single-transaction implementation
      await processCommentIntentTx(candidate.uid, candidate.commentId, options.nowMs);

      // Post-recovery status verification
      const postSnap = await intentRef.get();
      const postData = postSnap.exists ? postSnap.data() || {} : {};
      const postStatus = postData.status;

      if (postStatus === "PROCESSED") {
        successfullyProcessed++;
        results.push({
          path: candidate.path,
          uid: candidate.uid,
          commentId: candidate.commentId,
          artifactId: candidate.artifactId,
          previousStatus: candidate.status,
          classification: candidate.category,
          executionMode: "EXECUTE",
          result: "SUCCESS",
          postRecoveryStatus: "PROCESSED",
        });
      } else if (postStatus && postStatus.startsWith("REJECTED_")) {
        rejected++;
        results.push({
          path: candidate.path,
          uid: candidate.uid,
          commentId: candidate.commentId,
          artifactId: candidate.artifactId,
          previousStatus: candidate.status,
          classification: candidate.category,
          executionMode: "EXECUTE",
          result: "REJECTED",
          rejectionReason: postData.rejectionReason || postStatus,
          postRecoveryStatus: postStatus,
        });
      } else if (postStatus === "RATE_LIMITED") {
        rejected++;
        results.push({
          path: candidate.path,
          uid: candidate.uid,
          commentId: candidate.commentId,
          artifactId: candidate.artifactId,
          previousStatus: candidate.status,
          classification: candidate.category,
          executionMode: "EXECUTE",
          result: "REJECTED",
          rejectionReason: "Rate limited during recovery transaction execution.",
          postRecoveryStatus: "RATE_LIMITED",
        });
      } else {
        // Unexpected status post transaction
        rejected++;
        results.push({
          path: candidate.path,
          uid: candidate.uid,
          commentId: candidate.commentId,
          artifactId: candidate.artifactId,
          previousStatus: candidate.status,
          classification: candidate.category,
          executionMode: "EXECUTE",
          result: "REJECTED",
          rejectionReason: `Transaction completed with status '${postStatus}'.`,
          postRecoveryStatus: postStatus,
        });
      }
    } catch (err: any) {
      failed++;
      results.push({
        path: candidate.path,
        uid: candidate.uid,
        commentId: candidate.commentId,
        artifactId: candidate.artifactId,
        previousStatus: candidate.status,
        classification: candidate.category,
        executionMode: "EXECUTE",
        result: "FAILED",
        errorDetails: err?.message || String(err),
        postRecoveryStatus: "FAILED_TRANSACTION",
      });
    }
  }

  // Calculate remaining eligible candidates
  const remainingEligibleCandidates = isDryRun
    ? eligibleCount
    : Math.max(0, eligibleCount - successfullyProcessed - rejected);

  return {
    harnessVersion: HARNESS_VERSION,
    projectId: verifiedProjectId,
    executionTimestamp,
    executionMode,
    recoveryWindow: {
      start: parsedWindow.startIso,
      finish: parsedWindow.finishIso,
      startMs: parsedWindow.startMs,
      finishMs: parsedWindow.finishMs,
    },
    totalDiscovered: scannerReport.totalPrivateIntentsDiscovered,
    eligibleCandidates: eligibleCount,
    successfullyProcessed,
    alreadyProcessed,
    skipped,
    rejected,
    failed,
    remainingEligibleCandidates,
    candidateLimit: candidateLimit !== Infinity ? candidateLimit : undefined,
    isTruncated: scannerReport.isTruncated,
    results,
    noWritesPerformed: isDryRun,
  };
}
