/**
 * Phase 2.18.2C.3.8: Production Cutover Runbook Corrections Focused Verification Suite
 *
 * Independently verifies the 3 confirmed operational defects:
 * 1. Settlement Validation
 * 2. Dynamic Inventory Acceptance
 * 3. Gate 6 Baseline Reconciliation
 */

import { describe, it, expect } from "@jest/globals";
import {
  validateSettlementQuiescence,
  evaluateDynamicInventoryAcceptance,
  BASELINE_POISONED_PLAY_IDS,
  BASELINE_HISTORICAL_PLAY_IDS,
  RemediationScannerReport,
  ReconcileLegacyPlayOutcome,
} from "../play_legacy_remediation";
import {
  verifyGate6BaselineReconciliation,
  validateScannerReport,
} from "../play_baseline_reconciliation";

describe("Phase 2.18.2C.3.8 — Runbook Corrections and Verification", () => {
  const fixedNowMs = 1764036000000; // Reference server timestamp

  // =========================================================================
  // Scope 1: Settlement Validation
  // =========================================================================
  describe("1. Settlement Quiescence Validation", () => {
    it("reports quiescenceVerified: false in dry-run mode when cutover timestamp is missing (undefined)", () => {
      const res = validateSettlementQuiescence(undefined, fixedNowMs, true);
      expect(res.quiescenceVerified).toBe(false);
      expect(res.elapsedMs).toBeUndefined();
    });

    it("reports quiescenceVerified: false in dry-run mode when cutover timestamp is missing (null)", () => {
      const res = validateSettlementQuiescence(null, fixedNowMs, true);
      expect(res.quiescenceVerified).toBe(false);
    });

    it("rejects live remediation when cutover timestamp is missing (undefined)", () => {
      expect(() => {
        validateSettlementQuiescence(undefined, fixedNowMs, false);
      }).toThrow(/\[SETTLEMENT_VIOLATION\] Cutover timestamp is required for live remediation/);
    });

    it("rejects live remediation when cutover timestamp is missing (null)", () => {
      expect(() => {
        validateSettlementQuiescence(null, fixedNowMs, false);
      }).toThrow(/\[SETTLEMENT_VIOLATION\] Cutover timestamp is required for live remediation/);
    });

    it("rejects zero timestamp in both dry-run and live modes", () => {
      expect(() => {
        validateSettlementQuiescence(0, fixedNowMs, true);
      }).toThrow(/\[SETTLEMENT_INVALID_TIMESTAMP\]/);

      expect(() => {
        validateSettlementQuiescence(0, fixedNowMs, false);
      }).toThrow(/\[SETTLEMENT_INVALID_TIMESTAMP\]/);
    });

    it("rejects negative timestamps in both dry-run and live modes", () => {
      expect(() => {
        validateSettlementQuiescence(-1000, fixedNowMs, true);
      }).toThrow(/\[SETTLEMENT_INVALID_TIMESTAMP\]/);

      expect(() => {
        validateSettlementQuiescence(-1000, fixedNowMs, false);
      }).toThrow(/\[SETTLEMENT_INVALID_TIMESTAMP\]/);
    });

    it("rejects non-integer timestamps (floating point, strings, NaN, Infinity) in both modes", () => {
      expect(() => {
        validateSettlementQuiescence(1764035000000.5, fixedNowMs, true);
      }).toThrow(/\[SETTLEMENT_INVALID_TIMESTAMP\]/);

      expect(() => {
        validateSettlementQuiescence("1764035000000", fixedNowMs, false);
      }).toThrow(/\[SETTLEMENT_INVALID_TIMESTAMP\]/);

      expect(() => {
        validateSettlementQuiescence(NaN, fixedNowMs, true);
      }).toThrow(/\[SETTLEMENT_INVALID_TIMESTAMP\]/);

      expect(() => {
        validateSettlementQuiescence(Infinity, fixedNowMs, false);
      }).toThrow(/\[SETTLEMENT_INVALID_TIMESTAMP\]/);
    });

    it("rejects unsafe integer timestamps exceeding MAX_SAFE_INTEGER in both modes", () => {
      const unsafe = Number.MAX_SAFE_INTEGER + 1000;
      expect(() => {
        validateSettlementQuiescence(unsafe, fixedNowMs, true);
      }).toThrow(/\[SETTLEMENT_INVALID_TIMESTAMP\]/);

      expect(() => {
        validateSettlementQuiescence(unsafe, fixedNowMs, false);
      }).toThrow(/\[SETTLEMENT_INVALID_TIMESTAMP\]/);
    });

    it("rejects future timestamps in both dry-run and live modes", () => {
      const futureCutover = fixedNowMs + 10000;
      expect(() => {
        validateSettlementQuiescence(futureCutover, fixedNowMs, true);
      }).toThrow(/\[SETTLEMENT_FUTURE_TIMESTAMP\]/);

      expect(() => {
        validateSettlementQuiescence(futureCutover, fixedNowMs, false);
      }).toThrow(/\[SETTLEMENT_FUTURE_TIMESTAMP\]/);
    });

    it("evaluates 299,999 milliseconds elapsed: reports false in dry-run, throws in live", () => {
      const cutoverMs = fixedNowMs - 299999;

      // Dry-run mode: accurately reports quiescenceVerified: false
      const dryRes = validateSettlementQuiescence(cutoverMs, fixedNowMs, true);
      expect(dryRes.quiescenceVerified).toBe(false);
      expect(dryRes.elapsedMs).toBe(299999);

      // Live mode: throws SETTLEMENT_VIOLATION
      expect(() => {
        validateSettlementQuiescence(cutoverMs, fixedNowMs, false);
      }).toThrow(/\[SETTLEMENT_VIOLATION\] Only 299s \(299999ms\) have elapsed/);
    });

    it("evaluates exactly 300,000 milliseconds elapsed: reports true in both dry-run and live", () => {
      const cutoverMs = fixedNowMs - 300000;

      const dryRes = validateSettlementQuiescence(cutoverMs, fixedNowMs, true);
      expect(dryRes.quiescenceVerified).toBe(true);
      expect(dryRes.elapsedMs).toBe(300000);

      const liveRes = validateSettlementQuiescence(cutoverMs, fixedNowMs, false);
      expect(liveRes.quiescenceVerified).toBe(true);
      expect(liveRes.elapsedMs).toBe(300000);
    });

    it("evaluates more than 300,000 milliseconds elapsed: reports true in both dry-run and live", () => {
      const cutoverMs = fixedNowMs - 360000; // 6 minutes

      const dryRes = validateSettlementQuiescence(cutoverMs, fixedNowMs, true);
      expect(dryRes.quiescenceVerified).toBe(true);
      expect(dryRes.elapsedMs).toBe(360000);

      const liveRes = validateSettlementQuiescence(cutoverMs, fixedNowMs, false);
      expect(liveRes.quiescenceVerified).toBe(true);
      expect(liveRes.elapsedMs).toBe(360000);
    });

    it("distinguishes between Informational Dry-Run, Settlement-Qualified Gate 4 Dry-Run, and Live Remediation", () => {
      // 1. Informational dry-run without timestamp: permits missing timestamp, returns quiescenceVerified: false
      const informationalDryRun = validateSettlementQuiescence(undefined, fixedNowMs, true);
      expect(informationalDryRun.quiescenceVerified).toBe(false);
      expect(informationalDryRun.elapsedMs).toBeUndefined();

      // 2. Settlement-qualified Gate 4 dry-run: supplies cutover timestamp, returns quiescenceVerified: true once >= 300s
      const cutoverMs = fixedNowMs - 300000;
      const qualifiedGate4DryRun = validateSettlementQuiescence(cutoverMs, fixedNowMs, true);
      expect(qualifiedGate4DryRun.quiescenceVerified).toBe(true);
      expect(qualifiedGate4DryRun.elapsedMs).toBe(300000);

      // 3. Premature live remediation: throws SETTLEMENT_VIOLATION
      const prematureCutoverMs = fixedNowMs - 299999;
      expect(() => {
        validateSettlementQuiescence(prematureCutoverMs, fixedNowMs, false);
      }).toThrow(/\[SETTLEMENT_VIOLATION\] Only 299s/);

      // 4. Settlement-qualified Live Gate 5 remediation: succeeds and confirms quiescenceVerified: true
      const liveRemediation = validateSettlementQuiescence(cutoverMs, fixedNowMs, false);
      expect(liveRemediation.quiescenceVerified).toBe(true);
      expect(liveRemediation.elapsedMs).toBe(300000);
    });
  });

  // =========================================================================
  // Scope 2: Dynamic Inventory Acceptance
  // =========================================================================
  describe("2. Dynamic Inventory Acceptance (Gate 4)", () => {
    function buildMockReport(overrides?: Partial<RemediationScannerReport>): RemediationScannerReport {
      const items: ReconcileLegacyPlayOutcome[] = BASELINE_POISONED_PLAY_IDS.map((playId, idx) => ({
        playId,
        artifactId: "art_test",
        userId: "user_test",
        sessionIdentity: `sess_${idx}`,
        classification: "CONFIRMED_LEGACY_POISONED",
        eligible: true,
        recovered: false,
        wouldRecover: true,
      }));

      items.push({
        playId: BASELINE_HISTORICAL_PLAY_IDS[0],
        artifactId: "art_hist",
        userId: "user_hist",
        classification: "LEGACY_HISTORICAL",
        eligible: false,
        recovered: false,
      });

      const report: RemediationScannerReport = {
        scannerVersion: "1.0.0",
        projectId: "myartifact-555e3",
        dryRun: true,
        scannedCount: 9,
        eligibleCount: 8,
        recoveredCount: 0,
        alreadyReconciledCount: 0,
        classificationTotals: {
          CONFIRMED_LEGACY_POISONED: 8,
          ALREADY_RECONCILED: 0,
          NORMAL_AGGREGATION_SUCCESS: 0,
          LEGACY_HISTORICAL: 1,
          INVALID_EVENT: 0,
          AMBIGUOUS_IDEMPOTENCY: 0,
          INELIGIBLE_USER: 0,
          MISSING_ARTIFACT: 0,
          COUNTER_INTEGRITY_FAILURE: 0,
        },
        items,
        isComplete: true,
        pagesProcessed: 1,
        quiescenceVerified: true,
        ...overrides,
      };

      return report;
    }

    it("accepts a complete, valid inventory matching baseline 8 poisoned + 1 historical event", () => {
      const report = buildMockReport();
      const acceptance = evaluateDynamicInventoryAcceptance(report);

      expect(acceptance.accepted).toBe(true);
      expect(acceptance.blockingIssues).toHaveLength(0);
      expect(acceptance.baselineAudit.confirmedPoisoned).toHaveLength(8);
      expect(acceptance.baselineAudit.missingEvents).toHaveLength(0);
      expect(acceptance.historicalAudit.preservedEvents).toHaveLength(1);
      expect(acceptance.additionalPoisonedEvents).toHaveLength(0);
    });

    it("rejects when pagination is incomplete (isComplete === false)", () => {
      const report = buildMockReport({ isComplete: false });
      const acceptance = evaluateDynamicInventoryAcceptance(report);

      expect(acceptance.accepted).toBe(false);
      expect(acceptance.blockingIssues).toEqual(
        expect.arrayContaining([expect.stringContaining("PAGINATION_INCOMPLETE")])
      );
    });

    it("rejects when classification accounting totals do not match scanned count", () => {
      const report = buildMockReport({ scannedCount: 10 }); // Mismatch with items.length=9 and sum=9
      const acceptance = evaluateDynamicInventoryAcceptance(report);

      expect(acceptance.accepted).toBe(false);
      expect(acceptance.blockingIssues).toEqual(
        expect.arrayContaining([expect.stringContaining("ACCOUNTING_INTEGRITY_MISMATCH")])
      );
    });

    it("rejects when ambiguous idempotency documents are discovered", () => {
      const report = buildMockReport();
      report.classificationTotals.AMBIGUOUS_IDEMPOTENCY = 1;
      const acceptance = evaluateDynamicInventoryAcceptance(report);

      expect(acceptance.accepted).toBe(false);
      expect(acceptance.blockingIssues).toEqual(
        expect.arrayContaining([expect.stringContaining("AMBIGUOUS_IDEMPOTENCY_DETECTED")])
      );
    });

    it("rejects when invalid events are discovered", () => {
      const report = buildMockReport();
      report.classificationTotals.INVALID_EVENT = 1;
      const acceptance = evaluateDynamicInventoryAcceptance(report);

      expect(acceptance.accepted).toBe(false);
      expect(acceptance.blockingIssues).toEqual(
        expect.arrayContaining([expect.stringContaining("INVALID_EVENTS_DETECTED")])
      );
    });

    it("rejects when counter integrity failure is discovered", () => {
      const report = buildMockReport();
      report.classificationTotals.COUNTER_INTEGRITY_FAILURE = 1;
      const acceptance = evaluateDynamicInventoryAcceptance(report);

      expect(acceptance.accepted).toBe(false);
      expect(acceptance.blockingIssues).toEqual(
        expect.arrayContaining([expect.stringContaining("COUNTER_INTEGRITY_FAILURE_DETECTED")])
      );
    });

    it("rejects when legitimate historical event is missing or reclassified", () => {
      const report = buildMockReport();
      // Remove historical event
      report.items = report.items.filter((i) => i.playId !== BASELINE_HISTORICAL_PLAY_IDS[0]);
      report.scannedCount = 8;
      report.classificationTotals.LEGACY_HISTORICAL = 0;

      const acceptance = evaluateDynamicInventoryAcceptance(report);
      expect(acceptance.accepted).toBe(false);
      expect(acceptance.blockingIssues).toEqual(
        expect.arrayContaining([expect.stringContaining("HISTORICAL_EVENT_MISSING")])
      );
    });

    it("rejects when an original baseline event has disappeared from inventory", () => {
      const report = buildMockReport();
      const removedId = BASELINE_POISONED_PLAY_IDS[0];
      report.items = report.items.filter((i) => i.playId !== removedId);
      report.scannedCount = 8;
      report.eligibleCount = 7;
      report.classificationTotals.CONFIRMED_LEGACY_POISONED = 7;

      const acceptance = evaluateDynamicInventoryAcceptance(report);
      expect(acceptance.accepted).toBe(false);
      expect(acceptance.baselineAudit.missingEvents).toContain(removedId);
      expect(acceptance.blockingIssues).toEqual(
        expect.arrayContaining([expect.stringContaining(`BASELINE_EVENT_MISSING: Original baseline event ${removedId}`)])
      );
    });

    it("supports interrupted remediation: previously recovered events classified as ALREADY_RECONCILED are accepted with explanation", () => {
      const report = buildMockReport();
      // Suppose 3 of 8 were already recovered in an earlier interrupted run
      const recoveredIds = BASELINE_POISONED_PLAY_IDS.slice(0, 3);
      for (const item of report.items) {
        if (recoveredIds.includes(item.playId as any)) {
          item.classification = "ALREADY_RECONCILED";
          item.eligible = false;
          item.reason = "ALREADY_RECONCILED";
        }
      }
      report.eligibleCount = 5;
      report.alreadyReconciledCount = 3;
      report.classificationTotals.CONFIRMED_LEGACY_POISONED = 5;
      report.classificationTotals.ALREADY_RECONCILED = 3;

      const acceptance = evaluateDynamicInventoryAcceptance(report);
      expect(acceptance.accepted).toBe(true);
      expect(acceptance.baselineAudit.confirmedPoisoned).toHaveLength(5);
      expect(acceptance.baselineAudit.alreadyReconciled).toHaveLength(3);
      expect(acceptance.blockingIssues).toHaveLength(0);
    });

    it("supports valid explained transitions to INELIGIBLE_USER (tombstoned) or MISSING_ARTIFACT", () => {
      const report = buildMockReport();
      // Suppose 1 user was deleted, and 1 artifact was deleted
      const tombstonedId = BASELINE_POISONED_PLAY_IDS[0];
      const deletedArtId = BASELINE_POISONED_PLAY_IDS[1];

      for (const item of report.items) {
        if (item.playId === tombstonedId) {
          item.classification = "INELIGIBLE_USER";
          item.eligible = false;
          item.reason = "USER_DELETED";
        }
        if (item.playId === deletedArtId) {
          item.classification = "MISSING_ARTIFACT";
          item.eligible = false;
          item.reason = "ARTIFACT_DELETED";
        }
      }

      report.eligibleCount = 6;
      report.classificationTotals.CONFIRMED_LEGACY_POISONED = 6;
      report.classificationTotals.INELIGIBLE_USER = 1;
      report.classificationTotals.MISSING_ARTIFACT = 1;

      const acceptance = evaluateDynamicInventoryAcceptance(report);
      expect(acceptance.accepted).toBe(true);
      expect(acceptance.baselineAudit.validExclusions).toHaveLength(2);
      expect(acceptance.blockingIssues).toHaveLength(0);
    });

    it("rejects unexplained baseline reclassification (e.g. to NORMAL_AGGREGATION_SUCCESS without modern metadata)", () => {
      const report = buildMockReport();
      const anomalyId = BASELINE_POISONED_PLAY_IDS[0];
      for (const item of report.items) {
        if (item.playId === anomalyId) {
          item.classification = "NORMAL_AGGREGATION_SUCCESS";
          item.eligible = false;
        }
      }
      report.eligibleCount = 7;
      report.classificationTotals.CONFIRMED_LEGACY_POISONED = 7;
      report.classificationTotals.NORMAL_AGGREGATION_SUCCESS = 1;

      const acceptance = evaluateDynamicInventoryAcceptance(report);
      expect(acceptance.accepted).toBe(false);
      expect(acceptance.baselineAudit.unexplainedReclassifications).toHaveLength(1);
      expect(acceptance.blockingIssues).toEqual(
        expect.arrayContaining([expect.stringContaining("BASELINE_EVENT_UNEXPLAINED_RECLASSIFICATION")])
      );
    });

    it("dynamically supports additional legitimate poisoned events discovered before cutover (N > 8)", () => {
      const report = buildMockReport();
      // Add 2 newly discovered poisoned events
      const newPlay1 = "play_new_user_1_sess_1";
      const newPlay2 = "play_new_user_2_sess_2";

      report.items.push(
        {
          playId: newPlay1,
          artifactId: "art_new",
          userId: "new_user_1",
          sessionIdentity: "sess_1",
          classification: "CONFIRMED_LEGACY_POISONED",
          eligible: true,
          recovered: false,
        },
        {
          playId: newPlay2,
          artifactId: "art_new",
          userId: "new_user_2",
          sessionIdentity: "sess_2",
          classification: "CONFIRMED_LEGACY_POISONED",
          eligible: true,
          recovered: false,
        }
      );

      report.scannedCount = 11;
      report.eligibleCount = 10;
      report.classificationTotals.CONFIRMED_LEGACY_POISONED = 10;

      const acceptance = evaluateDynamicInventoryAcceptance(report);
      expect(acceptance.accepted).toBe(true);
      expect(acceptance.additionalPoisonedEvents).toEqual([newPlay1, newPlay2]);
      expect(acceptance.eligibleCount).toBe(10);
      expect(acceptance.blockingIssues).toHaveLength(0);
    });
  });

  // =========================================================================
  // Scope 3: Gate 6 Baseline Reconciliation
  // =========================================================================
  describe("3. Gate 6 Baseline Reconciliation", () => {
    function createMockReports() {
      const art1 = "4659f845-3e09-410c-92bd-91537523d59a";
      const art2 = "8da74876-75d8-4f64-94fc-090c2c407260";

      const gate4Items: ReconcileLegacyPlayOutcome[] = [
        {
          playId: "play_1",
          artifactId: art1,
          userId: "u1",
          sessionIdentity: "s1",
          classification: "CONFIRMED_LEGACY_POISONED",
          eligible: true,
          recovered: false,
          counterState: { historicalPlayCount: 6, qualifiedPlayCountBefore: 0, qualifiedPlayCountAfter: 1 },
        },
        {
          playId: "play_2",
          artifactId: art1,
          userId: "u1",
          sessionIdentity: "s2",
          classification: "CONFIRMED_LEGACY_POISONED",
          eligible: true,
          recovered: false,
          counterState: { historicalPlayCount: 6, qualifiedPlayCountBefore: 0, qualifiedPlayCountAfter: 1 },
        },
        {
          playId: "play_3",
          artifactId: art2,
          userId: "u2",
          sessionIdentity: "s3",
          classification: "CONFIRMED_LEGACY_POISONED",
          eligible: true,
          recovered: false,
          counterState: { historicalPlayCount: 2, qualifiedPlayCountBefore: 1, qualifiedPlayCountAfter: 2 },
        },
      ];

      const gate4Report: RemediationScannerReport = {
        scannerVersion: "1.0.0",
        projectId: "myartifact-555e3",
        dryRun: true,
        scannedCount: 3,
        eligibleCount: 3,
        recoveredCount: 0,
        alreadyReconciledCount: 0,
        classificationTotals: {
          CONFIRMED_LEGACY_POISONED: 3,
          ALREADY_RECONCILED: 0,
          NORMAL_AGGREGATION_SUCCESS: 0,
          LEGACY_HISTORICAL: 0,
          INVALID_EVENT: 0,
          AMBIGUOUS_IDEMPOTENCY: 0,
          INELIGIBLE_USER: 0,
          MISSING_ARTIFACT: 0,
          COUNTER_INTEGRITY_FAILURE: 0,
        },
        items: gate4Items,
        isComplete: true,
        pagesProcessed: 1,
        quiescenceVerified: true,
      };

      const gate5Items: ReconcileLegacyPlayOutcome[] = [
        {
          playId: "play_1",
          artifactId: art1,
          userId: "u1",
          sessionIdentity: "s1",
          classification: "CONFIRMED_LEGACY_POISONED",
          eligible: true,
          recovered: true,
        },
        {
          playId: "play_2",
          artifactId: art1,
          userId: "u1",
          sessionIdentity: "s2",
          classification: "CONFIRMED_LEGACY_POISONED",
          eligible: true,
          recovered: true,
        },
        {
          playId: "play_3",
          artifactId: art2,
          userId: "u2",
          sessionIdentity: "s3",
          classification: "CONFIRMED_LEGACY_POISONED",
          eligible: true,
          recovered: true,
        },
      ];

      const gate5Receipt: RemediationScannerReport = {
        scannerVersion: "1.0.0",
        projectId: "myartifact-555e3",
        dryRun: false,
        scannedCount: 3,
        eligibleCount: 3,
        recoveredCount: 3,
        alreadyReconciledCount: 0,
        classificationTotals: {
          CONFIRMED_LEGACY_POISONED: 3,
          ALREADY_RECONCILED: 0,
          NORMAL_AGGREGATION_SUCCESS: 0,
          LEGACY_HISTORICAL: 0,
          INVALID_EVENT: 0,
          AMBIGUOUS_IDEMPOTENCY: 0,
          INELIGIBLE_USER: 0,
          MISSING_ARTIFACT: 0,
          COUNTER_INTEGRITY_FAILURE: 0,
        },
        items: gate5Items,
        isComplete: true,
        pagesProcessed: 1,
        quiescenceVerified: true,
      };

      return { gate4Report, gate5Receipt, art1, art2 };
    }

    it("validates report structure using validateScannerReport", () => {
      const { gate4Report } = createMockReports();
      const validRes = validateScannerReport(gate4Report, true, "Gate 4 Test");
      expect(validRes.valid).toBe(true);
      expect(validRes.errors).toHaveLength(0);

      const invalidRes = validateScannerReport({}, true, "Empty Test");
      expect(invalidRes.valid).toBe(false);
      expect(invalidRes.errors.length).toBeGreaterThan(0);
    });

    it("rejects missing or malformed Gate 4 report", async () => {
      const { gate5Receipt } = createMockReports();
      const res = await verifyGate6BaselineReconciliation({
        gate4Report: null as any,
        gate5Receipt,
      });

      expect(res.verified).toBe(false);
      expect(res.blockingIssues).toEqual(
        expect.arrayContaining([expect.stringContaining("Gate 4 Dry-Run Report: Report is missing")])
      );
    });

    it("rejects incomplete Gate 4 scanner report (isComplete === false)", async () => {
      const { gate4Report, gate5Receipt } = createMockReports();
      gate4Report.isComplete = false;

      const res = await verifyGate6BaselineReconciliation({
        gate4Report,
        gate5Receipt,
      });

      expect(res.verified).toBe(false);
      expect(res.blockingIssues).toEqual(
        expect.arrayContaining([expect.stringContaining("Incomplete scanner report")])
      );
    });

    it("rejects inconsistent Gate 5 receipt containing un-inventoried recovered event", async () => {
      const { gate4Report, gate5Receipt } = createMockReports();
      gate5Receipt.items.push({
        playId: "play_unknown_phantom",
        artifactId: "art_unknown",
        userId: "u_unknown",
        classification: "CONFIRMED_LEGACY_POISONED",
        eligible: true,
        recovered: true,
      });
      gate5Receipt.scannedCount = 4;
      gate5Receipt.recoveredCount = 4;

      const res = await verifyGate6BaselineReconciliation({
        gate4Report,
        gate5Receipt,
        fetchArtifact: async () => ({ exists: true, data: () => ({ playCount: 6, qualifiedPlayCount: 2 }) }),
        fetchIdempotency: async () => ({ exists: true, data: () => ({ status: "SUCCESS", recoveredFromLegacy: true, expiresAt: {}, remediatedAt: {} }) }),
        fetchModernPlaysForArtifact: async () => [],
      });

      expect(res.verified).toBe(false);
      expect(res.blockingIssues).toEqual(
        expect.arrayContaining([expect.stringContaining("RECEIPT_INCONSISTENCY")])
      );
    });

    it("mathematically verifies counters across multiple artifacts without hardcoded expectations", async () => {
      const { gate4Report, gate5Receipt, art1, art2 } = createMockReports();

      // Mock Firestore database state:
      // art1: baseline playCount=6, baseline qualified=0, recovered=2 => expected qualified=2
      // art2: baseline playCount=2, baseline qualified=1, recovered=1 => expected qualified=2
      const artifactsDb: Record<string, any> = {
        [art1]: { playCount: 6, qualifiedPlayCount: 2 },
        [art2]: { playCount: 2, qualifiedPlayCount: 2 },
      };

      const idempotencyDb: Record<string, any> = {
        play_1: { status: "SUCCESS", recoveredFromLegacy: true, userId: "u1", artifactId: art1, sessionIdentity: "s1", expiresAt: {}, remediatedAt: {} },
        play_2: { status: "SUCCESS", recoveredFromLegacy: true, userId: "u1", artifactId: art1, sessionIdentity: "s2", expiresAt: {}, remediatedAt: {} },
        play_3: { status: "SUCCESS", recoveredFromLegacy: true, userId: "u2", artifactId: art2, sessionIdentity: "s3", expiresAt: {}, remediatedAt: {} },
      };

      const res = await verifyGate6BaselineReconciliation({
        gate4Report,
        gate5Receipt,
        fetchArtifact: async (artId) => ({
          exists: !!artifactsDb[artId],
          data: () => artifactsDb[artId],
        }),
        fetchIdempotency: async (playId) => ({
          exists: !!idempotencyDb[playId],
          data: () => idempotencyDb[playId],
        }),
        fetchModernPlaysForArtifact: async () => [],
      });

      expect(res.verified).toBe(true);
      expect(res.blockingIssues).toHaveLength(0);
      expect(res.idempotencyAudit.allMetadataVerified).toBe(true);

      expect(res.artifacts[art1].playCountPreserved).toBe(true);
      expect(res.artifacts[art1].currentQualifiedPlayCount).toBe(2);
      expect(res.artifacts[art1].qualifiedMatches).toBe(true);

      expect(res.artifacts[art2].playCountPreserved).toBe(true);
      expect(res.artifacts[art2].currentQualifiedPlayCount).toBe(2);
      expect(res.artifacts[art2].qualifiedMatches).toBe(true);
    });

    it("correctly accounts for legitimate modern events arrived post-cutover without double-counting recovered events", async () => {
      const { gate4Report, gate5Receipt, art1, art2 } = createMockReports();

      // Suppose art1 received 1 modern event post-cutover:
      // Baseline qualified=0, Recovered=2, Modern=1 => Expected qualified=3
      const artifactsDb: Record<string, any> = {
        [art1]: { playCount: 6, qualifiedPlayCount: 3 },
        [art2]: { playCount: 2, qualifiedPlayCount: 2 },
      };

      const idempotencyDb: Record<string, any> = {
        play_1: { status: "SUCCESS", recoveredFromLegacy: true, userId: "u1", artifactId: art1, sessionIdentity: "s1", expiresAt: {}, remediatedAt: {} },
        play_2: { status: "SUCCESS", recoveredFromLegacy: true, userId: "u1", artifactId: art1, sessionIdentity: "s2", expiresAt: {}, remediatedAt: {} },
        play_3: { status: "SUCCESS", recoveredFromLegacy: true, userId: "u2", artifactId: art2, sessionIdentity: "s3", expiresAt: {}, remediatedAt: {} },
        // Modern event (recoveredFromLegacy !== true)
        play_modern_4: { status: "SUCCESS", recoveredFromLegacy: false, userId: "u_modern", artifactId: art1, sessionIdentity: "s_mod", expiresAt: {} },
      };

      const res = await verifyGate6BaselineReconciliation({
        gate4Report,
        gate5Receipt,
        fetchArtifact: async (artId) => ({
          exists: !!artifactsDb[artId],
          data: () => artifactsDb[artId],
        }),
        fetchIdempotency: async (playId) => ({
          exists: !!idempotencyDb[playId],
          data: () => idempotencyDb[playId],
        }),
        fetchModernPlaysForArtifact: async (artId) => {
          if (artId === art1) {
            return [{ playId: "play_modern_4", data: { artifactId: art1, userId: "u_modern" } }];
          }
          return [];
        },
      });

      expect(res.verified).toBe(true);
      expect(res.artifacts[art1].modernEventsCount).toBe(1);
      expect(res.artifacts[art1].recoveredEventsCount).toBe(2);
      expect(res.artifacts[art1].expectedQualifiedPlayCount).toBe(3);
      expect(res.artifacts[art1].currentQualifiedPlayCount).toBe(3);
      expect(res.artifacts[art1].qualifiedMatches).toBe(true);
    });

    it("detects and rejects violation if historical playCount was mutated", async () => {
      const { gate4Report, gate5Receipt, art1, art2 } = createMockReports();

      // Mutation: art1 playCount changed from 6 to 7
      const artifactsDb: Record<string, any> = {
        [art1]: { playCount: 7, qualifiedPlayCount: 2 },
        [art2]: { playCount: 2, qualifiedPlayCount: 2 },
      };

      const idempotencyDb: Record<string, any> = {
        play_1: { status: "SUCCESS", recoveredFromLegacy: true, userId: "u1", artifactId: art1, sessionIdentity: "s1", expiresAt: {}, remediatedAt: {} },
        play_2: { status: "SUCCESS", recoveredFromLegacy: true, userId: "u1", artifactId: art1, sessionIdentity: "s2", expiresAt: {}, remediatedAt: {} },
        play_3: { status: "SUCCESS", recoveredFromLegacy: true, userId: "u2", artifactId: art2, sessionIdentity: "s3", expiresAt: {}, remediatedAt: {} },
      };

      const res = await verifyGate6BaselineReconciliation({
        gate4Report,
        gate5Receipt,
        fetchArtifact: async (artId) => ({
          exists: !!artifactsDb[artId],
          data: () => artifactsDb[artId],
        }),
        fetchIdempotency: async (playId) => ({
          exists: !!idempotencyDb[playId],
          data: () => idempotencyDb[playId],
        }),
        fetchModernPlaysForArtifact: async () => [],
      });

      expect(res.verified).toBe(false);
      expect(res.artifacts[art1].playCountPreserved).toBe(false);
      expect(res.artifacts[art1].discrepancies).toEqual(
        expect.arrayContaining([expect.stringContaining("PLAY_COUNT_MUTATED")])
      );
    });

    it("detects and rejects discrepancy if qualifiedPlayCount does not match expected formula", async () => {
      const { gate4Report, gate5Receipt, art1, art2 } = createMockReports();

      // Discrepancy: art1 qualifiedPlayCount is 1 instead of 2
      const artifactsDb: Record<string, any> = {
        [art1]: { playCount: 6, qualifiedPlayCount: 1 },
        [art2]: { playCount: 2, qualifiedPlayCount: 2 },
      };

      const idempotencyDb: Record<string, any> = {
        play_1: { status: "SUCCESS", recoveredFromLegacy: true, userId: "u1", artifactId: art1, sessionIdentity: "s1", expiresAt: {}, remediatedAt: {} },
        play_2: { status: "SUCCESS", recoveredFromLegacy: true, userId: "u1", artifactId: art1, sessionIdentity: "s2", expiresAt: {}, remediatedAt: {} },
        play_3: { status: "SUCCESS", recoveredFromLegacy: true, userId: "u2", artifactId: art2, sessionIdentity: "s3", expiresAt: {}, remediatedAt: {} },
      };

      const res = await verifyGate6BaselineReconciliation({
        gate4Report,
        gate5Receipt,
        fetchArtifact: async (artId) => ({
          exists: !!artifactsDb[artId],
          data: () => artifactsDb[artId],
        }),
        fetchIdempotency: async (playId) => ({
          exists: !!idempotencyDb[playId],
          data: () => idempotencyDb[playId],
        }),
        fetchModernPlaysForArtifact: async () => [],
      });

      expect(res.verified).toBe(false);
      expect(res.artifacts[art1].qualifiedMatches).toBe(false);
      expect(res.artifacts[art1].discrepancies).toEqual(
        expect.arrayContaining([expect.stringContaining("QUALIFIED_COUNT_MISMATCH")])
      );
    });

    it("detects and rejects missing or corrupted idempotency metadata on recovered events", async () => {
      const { gate4Report, gate5Receipt, art1, art2 } = createMockReports();

      const artifactsDb: Record<string, any> = {
        [art1]: { playCount: 6, qualifiedPlayCount: 2 },
        [art2]: { playCount: 2, qualifiedPlayCount: 2 },
      };

      // play_2 missing recoveredFromLegacy flag
      const idempotencyDb: Record<string, any> = {
        play_1: { status: "SUCCESS", recoveredFromLegacy: true, userId: "u1", artifactId: art1, sessionIdentity: "s1", expiresAt: {}, remediatedAt: {} },
        play_2: { status: "SUCCESS", recoveredFromLegacy: false, userId: "u1", artifactId: art1, sessionIdentity: "s2", expiresAt: {}, remediatedAt: {} },
        play_3: { status: "SUCCESS", recoveredFromLegacy: true, userId: "u2", artifactId: art2, sessionIdentity: "s3", expiresAt: {}, remediatedAt: {} },
      };

      const res = await verifyGate6BaselineReconciliation({
        gate4Report,
        gate5Receipt,
        fetchArtifact: async (artId) => ({
          exists: !!artifactsDb[artId],
          data: () => artifactsDb[artId],
        }),
        fetchIdempotency: async (playId) => ({
          exists: !!idempotencyDb[playId],
          data: () => idempotencyDb[playId],
        }),
        fetchModernPlaysForArtifact: async () => [],
      });

      expect(res.verified).toBe(false);
      expect(res.idempotencyAudit.allMetadataVerified).toBe(false);
      expect(res.idempotencyAudit.discrepancies).toEqual(
        expect.arrayContaining([expect.stringContaining("MISSING_RECOVERED_FLAG: PlayID=play_2")])
      );
    });
  });
});
