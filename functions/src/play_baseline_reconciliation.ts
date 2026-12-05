/**
 * Dedicated Read-Only Post-Recovery Baseline Reconciliation Verifier.
 * Phase 2.18.2C.3.8 (Gate 6)
 *
 * Mathematically verifies that:
 * 1. For each affected Artifact:
 *    Final playCount === Baseline playCount
 *    Final qualifiedPlayCount === Baseline qualifiedPlayCount + RecoveredEvents + LegitimateModernEvents
 * 2. Modern events processed after cutover are accounted for without double-counting recovered events
 * 3. Every recovered event is represented by expected idempotency metadata
 * 4. Already-reconciled events are not counted again
 * 5. Strictly read-only: Zero writes to Firestore
 * 6. Rejects missing or malformed baseline reports, incomplete scanner reports, inconsistent receipts
 * 7. Does NOT rely on hardcoded counter expectations (e.g. 6, 1, 1, 1)
 */

import * as admin from "firebase-admin";
import {
  RemediationScannerReport,
  ReconcileLegacyPlayOutcome,
} from "./play_legacy_remediation";

export interface ArtifactReconciliationAudit {
  artifactId: string;
  baselinePlayCount: number;
  currentPlayCount: number;
  playCountPreserved: boolean;
  baselineQualifiedPlayCount: number;
  recoveredEventsCount: number;
  modernEventsCount: number;
  expectedQualifiedPlayCount: number;
  currentQualifiedPlayCount: number;
  qualifiedMatches: boolean;
  discrepancies: string[];
}

export interface Gate6ReconciliationReport {
  verified: boolean;
  timestamp: number;
  gate4ReportInfo: {
    scannedCount: number;
    eligibleCount: number;
    isComplete: boolean;
    dryRun: boolean;
  };
  gate5ReceiptInfo: {
    scannedCount: number;
    recoveredCount: number;
    alreadyReconciledCount: number;
    isComplete: boolean;
    dryRun: boolean;
  };
  artifacts: Record<string, ArtifactReconciliationAudit>;
  idempotencyAudit: {
    totalRecoveredAudited: number;
    allMetadataVerified: boolean;
    discrepancies: string[];
  };
  blockingIssues: string[];
  humanReadableSummary: string;
}

export interface VerifyGate6Options {
  gate4Report: RemediationScannerReport;
  gate5Receipt: RemediationScannerReport;
  db?: admin.firestore.Firestore;
  // Pluggable fetchers to facilitate isolated testing and dependency injection
  fetchArtifact?: (artifactId: string) => Promise<{ exists: boolean; data: () => any } | null>;
  fetchIdempotency?: (playId: string) => Promise<{ exists: boolean; data: () => any } | null>;
  fetchModernPlaysForArtifact?: (
    artifactId: string
  ) => Promise<Array<{ playId: string; data: Record<string, unknown> }>>;
}

/**
 * Validates the structural integrity of a RemediationScannerReport.
 */
export function validateScannerReport(
  report: unknown,
  expectedDryRun: boolean,
  reportName: string
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!report || typeof report !== "object") {
    errors.push(`${reportName}: Report is missing or not an object.`);
    return { valid: false, errors };
  }

  const r = report as Partial<RemediationScannerReport>;

  if (typeof r.scannerVersion !== "string") {
    errors.push(`${reportName}: Missing or invalid scannerVersion.`);
  }
  if (r.dryRun !== expectedDryRun) {
    errors.push(`${reportName}: Expected dryRun=${expectedDryRun}, found dryRun=${r.dryRun}.`);
  }
  if (r.isComplete !== true) {
    errors.push(`${reportName}: Incomplete scanner report (isComplete is not true).`);
  }
  if (!Array.isArray(r.items)) {
    errors.push(`${reportName}: Items is not an array.`);
  }
  if (!r.classificationTotals || typeof r.classificationTotals !== "object") {
    errors.push(`${reportName}: Missing classificationTotals.`);
  }
  if (typeof r.scannedCount !== "number" || r.scannedCount < 0) {
    errors.push(`${reportName}: Invalid scannedCount.`);
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Executes post-recovery baseline reconciliation verification for Gate 6.
 *
 * Strictly read-only: performs zero writes to Firestore.
 */
export async function verifyGate6BaselineReconciliation(
  options: VerifyGate6Options
): Promise<Gate6ReconciliationReport> {
  const { gate4Report, gate5Receipt } = options;
  const timestamp = Date.now();
  const blockingIssues: string[] = [];

  // 1. Validate Gate 4 pre-recovery report
  const gate4Validation = validateScannerReport(gate4Report, true, "Gate 4 Dry-Run Report");
  if (!gate4Validation.valid) {
    blockingIssues.push(...gate4Validation.errors);
  }

  // 2. Validate Gate 5 live recovery execution receipt
  const gate5Validation = validateScannerReport(gate5Receipt, false, "Gate 5 Live Receipt");
  if (!gate5Validation.valid) {
    blockingIssues.push(...gate5Validation.errors);
  }

  // If reports are structurally invalid, return early with report
  if (blockingIssues.length > 0) {
    return {
      verified: false,
      timestamp,
      gate4ReportInfo: {
        scannedCount: gate4Report?.scannedCount ?? 0,
        eligibleCount: gate4Report?.eligibleCount ?? 0,
        isComplete: gate4Report?.isComplete ?? false,
        dryRun: gate4Report?.dryRun ?? true,
      },
      gate5ReceiptInfo: {
        scannedCount: gate5Receipt?.scannedCount ?? 0,
        recoveredCount: gate5Receipt?.recoveredCount ?? 0,
        alreadyReconciledCount: gate5Receipt?.alreadyReconciledCount ?? 0,
        isComplete: gate5Receipt?.isComplete ?? false,
        dryRun: gate5Receipt?.dryRun ?? false,
      },
      artifacts: {},
      idempotencyAudit: {
        totalRecoveredAudited: 0,
        allMetadataVerified: false,
        discrepancies: blockingIssues,
      },
      blockingIssues,
      humanReadableSummary: `RECONCILIATION REJECTED: Structural validation failed on input reports: ${blockingIssues.join("; ")}`,
    };
  }

  // 3. Receipt Consistency Check: Verify Gate 5 did not recover unexpected or ineligible events
  const gate4EligibleSet = new Set<string>();
  const gate4ItemMap = new Map<string, ReconcileLegacyPlayOutcome>();
  for (const item of gate4Report.items) {
    gate4ItemMap.set(item.playId, item);
    if (item.eligible && item.classification === "CONFIRMED_LEGACY_POISONED") {
      gate4EligibleSet.add(item.playId);
    }
  }

  const gate5RecoveredItems = gate5Receipt.items.filter((i) => i.recovered);
  const gate5RecoveredIds = new Set(gate5RecoveredItems.map((i) => i.playId));

  for (const recItem of gate5RecoveredItems) {
    const gate4Item = gate4ItemMap.get(recItem.playId);
    if (!gate4Item) {
      blockingIssues.push(`RECEIPT_INCONSISTENCY: Event ${recItem.playId} was recovered in Gate 5 but was not present in Gate 4 dry-run baseline.`);
    } else if (gate4Item.classification !== "CONFIRMED_LEGACY_POISONED") {
      blockingIssues.push(
        `RECEIPT_INCONSISTENCY: Event ${recItem.playId} recovered in Gate 5 was classified as ${gate4Item.classification} in Gate 4.`
      );
    }
  }

  if (gate5Receipt.recoveredCount !== gate5RecoveredItems.length) {
    blockingIssues.push(
      `RECEIPT_INCONSISTENCY: Gate 5 recoveredCount (${gate5Receipt.recoveredCount}) does not match recovered items length (${gate5RecoveredItems.length}).`
    );
  }

  // 4. Group recovered events and baseline counters by Artifact ID
  const affectedArtifactIds = new Set<string>();
  const recoveredEventsByArtifact = new Map<string, ReconcileLegacyPlayOutcome[]>();
  const baselineCountersByArtifact = new Map<
    string,
    { playCount: number; qualifiedPlayCount: number }
  >();

  // Extract baseline counters from Gate 4
  for (const item of gate4Report.items) {
    if (item.artifactId && item.counterState) {
      affectedArtifactIds.add(item.artifactId);
      if (!baselineCountersByArtifact.has(item.artifactId)) {
        baselineCountersByArtifact.set(item.artifactId, {
          playCount: item.counterState.historicalPlayCount ?? 0,
          qualifiedPlayCount: item.counterState.qualifiedPlayCountBefore ?? 0,
        });
      }
    }
  }

  // Group recovered items
  for (const recItem of gate5RecoveredItems) {
    if (recItem.artifactId) {
      affectedArtifactIds.add(recItem.artifactId);
      const list = recoveredEventsByArtifact.get(recItem.artifactId) || [];
      list.push(recItem);
      recoveredEventsByArtifact.set(recItem.artifactId, list);
    }
  }

  // Database fetch helpers
  const db = options.db;
  const fetchArtifact =
    options.fetchArtifact ||
    (async (artId: string) => {
      if (!db) throw new Error("Firestore instance or fetchArtifact must be supplied.");
      return await db.collection("artifacts").doc(artId).get();
    });

  const fetchIdempotency =
    options.fetchIdempotency ||
    (async (playId: string) => {
      if (!db) throw new Error("Firestore instance or fetchIdempotency must be supplied.");
      return await db.collection("idempotency_keys").doc(playId).get();
    });

  const fetchModernPlays =
    options.fetchModernPlaysForArtifact ||
    (async (artId: string) => {
      if (!db) throw new Error("Firestore instance or fetchModernPlaysForArtifact must be supplied.");
      // Query artifact_plays for this artifact
      const snap = await db.collection("artifact_plays").where("artifactId", "==", artId).get();
      const results: Array<{ playId: string; data: Record<string, unknown> }> = [];
      for (const doc of snap.docs) {
        results.push({ playId: doc.id, data: doc.data() as Record<string, unknown> });
      }
      return results;
    });

  // 5. Audit Idempotency Metadata for all recovered events
  const idempotencyDiscrepancies: string[] = [];
  for (const recItem of gate5RecoveredItems) {
    try {
      const snap = await fetchIdempotency(recItem.playId);
      if (!snap || !snap.exists) {
        idempotencyDiscrepancies.push(`MISSING_IDEMPOTENCY_DOC: No idempotency doc found for recovered PlayID=${recItem.playId}`);
        continue;
      }
      const data = snap.data();
      if (!data) {
        idempotencyDiscrepancies.push(`EMPTY_IDEMPOTENCY_DOC: Idempotency doc empty for PlayID=${recItem.playId}`);
        continue;
      }

      if (data.status !== "SUCCESS") {
        idempotencyDiscrepancies.push(`INVALID_STATUS: PlayID=${recItem.playId} status is ${data.status}, expected SUCCESS`);
      }
      if (data.recoveredFromLegacy !== true) {
        idempotencyDiscrepancies.push(
          `MISSING_RECOVERED_FLAG: PlayID=${recItem.playId} recoveredFromLegacy is not true`
        );
      }
      if (data.userId !== recItem.userId) {
        idempotencyDiscrepancies.push(
          `USER_ID_MISMATCH: PlayID=${recItem.playId} userId=${data.userId}, expected ${recItem.userId}`
        );
      }
      if (data.artifactId !== recItem.artifactId) {
        idempotencyDiscrepancies.push(
          `ARTIFACT_ID_MISMATCH: PlayID=${recItem.playId} artifactId=${data.artifactId}, expected ${recItem.artifactId}`
        );
      }
      if (data.sessionIdentity !== recItem.sessionIdentity) {
        idempotencyDiscrepancies.push(
          `SESSION_MISMATCH: PlayID=${recItem.playId} sessionIdentity=${data.sessionIdentity}, expected ${recItem.sessionIdentity}`
        );
      }
      if (!data.expiresAt) {
        idempotencyDiscrepancies.push(`MISSING_EXPIRES_AT: PlayID=${recItem.playId} expiresAt missing`);
      }
      if (!data.remediatedAt) {
        idempotencyDiscrepancies.push(`MISSING_REMEDIATED_AT: PlayID=${recItem.playId} remediatedAt missing`);
      }
    } catch (err: any) {
      idempotencyDiscrepancies.push(`ERROR_FETCHING_IDEMPOTENCY: PlayID=${recItem.playId}: ${err.message}`);
    }
  }

  // 6. Verify each affected Artifact's counters
  const artifactAudits: Record<string, ArtifactReconciliationAudit> = {};

  for (const artifactId of affectedArtifactIds) {
    const discrepancies: string[] = [];
    const baseline = baselineCountersByArtifact.get(artifactId) || { playCount: 0, qualifiedPlayCount: 0 };
    const recoveredList = recoveredEventsByArtifact.get(artifactId) || [];
    const recoveredCount = recoveredList.length;

    // Fetch current artifact state
    let currentPlayCount = 0;
    let currentQualifiedPlayCount = 0;
    try {
      const artSnap = await fetchArtifact(artifactId);
      if (!artSnap || !artSnap.exists) {
        discrepancies.push(`ARTIFACT_NOT_FOUND: artifacts/${artifactId} does not exist in Firestore.`);
      } else {
        const artData = artSnap.data() || {};
        currentPlayCount = typeof artData.playCount === "number" ? artData.playCount : 0;
        currentQualifiedPlayCount = typeof artData.qualifiedPlayCount === "number" ? artData.qualifiedPlayCount : 0;
      }
    } catch (err: any) {
      discrepancies.push(`ERROR_FETCHING_ARTIFACT: ${err.message}`);
    }

    // Determine legitimate modern events processed after cutover (WITHOUT double-counting recovered events)
    let modernEventsCount = 0;
    try {
      const allPlaysForArt = await fetchModernPlays(artifactId);
      for (const play of allPlaysForArt) {
        // Exclude if it is one of the recovered events
        if (gate5RecoveredIds.has(play.playId)) {
          continue;
        }

        // Check if this is a legitimate modern processed event
        const idemSnap = await fetchIdempotency(play.playId);
        if (idemSnap && idemSnap.exists) {
          const idemData = idemSnap.data();
          if (
            idemData &&
            idemData.status === "SUCCESS" &&
            idemData.recoveredFromLegacy !== true &&
            typeof idemData.userId === "string" &&
            typeof idemData.artifactId === "string" &&
            typeof idemData.sessionIdentity === "string"
          ) {
            modernEventsCount++;
          }
        }
      }
    } catch (err: any) {
      discrepancies.push(`ERROR_SCANNING_MODERN_PLAYS: ${err.message}`);
    }

    // Mathematical verification:
    // 1. Final playCount === Baseline playCount
    const playCountPreserved = currentPlayCount === baseline.playCount;
    if (!playCountPreserved) {
      discrepancies.push(
        `PLAY_COUNT_MUTATED: Baseline playCount was ${baseline.playCount}, but current playCount is ${currentPlayCount}. Historical playCount must NEVER be modified.`
      );
    }

    // 2. Final qualifiedPlayCount = Baseline qualifiedPlayCount + RecoveredEvents + LegitimateModernEvents
    const expectedQualifiedPlayCount = baseline.qualifiedPlayCount + recoveredCount + modernEventsCount;
    const qualifiedMatches = currentQualifiedPlayCount === expectedQualifiedPlayCount;
    if (!qualifiedMatches) {
      discrepancies.push(
        `QUALIFIED_COUNT_MISMATCH: Current qualifiedPlayCount is ${currentQualifiedPlayCount}, but expected ${expectedQualifiedPlayCount} (Baseline ${baseline.qualifiedPlayCount} + Recovered ${recoveredCount} + Modern ${modernEventsCount}).`
      );
    }

    artifactAudits[artifactId] = {
      artifactId,
      baselinePlayCount: baseline.playCount,
      currentPlayCount,
      playCountPreserved,
      baselineQualifiedPlayCount: baseline.qualifiedPlayCount,
      recoveredEventsCount: recoveredCount,
      modernEventsCount,
      expectedQualifiedPlayCount,
      currentQualifiedPlayCount,
      qualifiedMatches,
      discrepancies,
    };
  }

  // 7. Aggregate overall verification status
  const allArtifactsVerified = Object.values(artifactAudits).every(
    (a) => a.playCountPreserved && a.qualifiedMatches && a.discrepancies.length === 0
  );
  const allIdempotencyVerified = idempotencyDiscrepancies.length === 0;
  const verified = blockingIssues.length === 0 && allArtifactsVerified && allIdempotencyVerified;

  const totalDiscrepancies =
    blockingIssues.length +
    idempotencyDiscrepancies.length +
    Object.values(artifactAudits).reduce((sum, a) => sum + a.discrepancies.length, 0);

  // 8. Human-readable summary
  let summary = "";
  if (verified) {
    summary =
      "GATE 6 BASELINE RECONCILIATION VERIFIED (PASS):\n" +
      `- All ${Object.keys(artifactAudits).length} affected Artifacts mathematically reconciled.\n` +
      "- For every Artifact: Final playCount === Baseline playCount (historical invariance preserved).\n" +
      `- For every Artifact: Final qualifiedPlayCount === Baseline qualifiedPlayCount + RecoveredEvents (${gate5RecoveredItems.length}) + ModernEvents.\n` +
      `- All ${gate5RecoveredItems.length} recovered event idempotency records verified with recoveredFromLegacy: true.\n` +
      "- Zero counter discrepancies detected across all target Artifacts.";
  } else {
    const blockingSummary = blockingIssues.length > 0 ?
      `Blocking Issues:\n${blockingIssues.map((i) => `  * ${i}`).join("\n")}\n` :
      "";
    const idempotencySummary = idempotencyDiscrepancies.length > 0 ?
      `Idempotency Discrepancies:\n${idempotencyDiscrepancies.map((i) => `  * ${i}`).join("\n")}\n` :
      "";
    const artifactSummary = Object.values(artifactAudits)
      .filter((a) => a.discrepancies.length > 0)
      .map((a) => `Artifact ${a.artifactId}:\n${a.discrepancies.map((d) => `  * ${d}`).join("\n")}`)
      .join("\n");

    summary =
      `GATE 6 BASELINE RECONCILIATION FAILED (${totalDiscrepancies} issue(s) detected):\n` +
      blockingSummary +
      idempotencySummary +
      artifactSummary;
  }

  return {
    verified,
    timestamp,
    gate4ReportInfo: {
      scannedCount: gate4Report.scannedCount,
      eligibleCount: gate4Report.eligibleCount,
      isComplete: gate4Report.isComplete,
      dryRun: gate4Report.dryRun,
    },
    gate5ReceiptInfo: {
      scannedCount: gate5Receipt.scannedCount,
      recoveredCount: gate5Receipt.recoveredCount,
      alreadyReconciledCount: gate5Receipt.alreadyReconciledCount,
      isComplete: gate5Receipt.isComplete,
      dryRun: gate5Receipt.dryRun,
    },
    artifacts: artifactAudits,
    idempotencyAudit: {
      totalRecoveredAudited: gate5RecoveredItems.length,
      allMetadataVerified: allIdempotencyVerified,
      discrepancies: idempotencyDiscrepancies,
    },
    blockingIssues,
    humanReadableSummary: summary,
  };
}
