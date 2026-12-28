import { describe, it, expect, beforeAll, beforeEach, jest } from "@jest/globals";
import * as admin from "firebase-admin";
import { Timestamp, FieldValue } from "firebase-admin/firestore";
import {
  reconcileLegacyPoisonedPlayEventTx,
  runLegacyPoisonedPlayRemediationScanner,
  PRODUCTION_PROJECT_ID,
} from "../play_legacy_remediation";
import { aggregatePlayEventTx } from "../play_aggregation";

describe("Phase 2.18.2C.3.4: Real Firestore Emulator Runtime Verification of Legacy Event Remediation", () => {
  // Allow sufficient time for real network/database operations against the local emulator
  jest.setTimeout(30000);

  const projectId = PRODUCTION_PROJECT_ID;
  const fixedNowMs = 1764036000000; // Reference timestamp
  const creatorId = "creator_production_1";

  let db: admin.firestore.Firestore;

  // Ensure Firebase Admin is initialized targeting the emulator
  beforeAll(() => {
    if (!process.env.FIRESTORE_EMULATOR_HOST) {
      throw new Error("FIRESTORE_EMULATOR_HOST must be set! These tests require the real Firestore Emulator.");
    }
    if (!admin.apps.length) {
      admin.initializeApp({ projectId });
    }
    db = admin.firestore();
  });

  // Helper to clear the Firestore Emulator database between test cases with retry resilience
  async function clearEmulatorDatabase() {
    const host = process.env.FIRESTORE_EMULATOR_HOST;
    const url = `http://${host}/emulator/v1/projects/${projectId}/databases/(default)/documents`;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const res = await fetch(url, { method: "DELETE" });
      if (res.ok) return;
      if (attempt === 3) {
        throw new Error(`Failed to clear Firestore Emulator database: ${res.statusText}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  beforeEach(async () => {
    await clearEmulatorDatabase();
  });

  // Authoritative production fixtures from Phase 2.18.2C.3.2 investigation
  const PROD_POISONED_FIXTURES = [
    {
      playId: "play_IiheV2m4X5MJNtHEEwJqcfxhiRX2_57c6c8d7-6c02-432c-ab1c-5503f4351efe",
      userId: "IiheV2m4X5MJNtHEEwJqcfxhiRX2",
      artifactId: "4659f845-3e09-410c-92bd-91537523d59a",
      sessionIdentity: "57c6c8d7-6c02-432c-ab1c-5503f4351efe",
      duration: 10000,
    },
    {
      playId: "play_IiheV2m4X5MJNtHEEwJqcfxhiRX2_e89b5787-7bc1-4727-bd45-e44579b9f7df",
      userId: "IiheV2m4X5MJNtHEEwJqcfxhiRX2",
      artifactId: "4659f845-3e09-410c-92bd-91537523d59a",
      sessionIdentity: "e89b5787-7bc1-4727-bd45-e44579b9f7df",
      duration: 10000,
    },
    {
      playId: "play_IiheV2m4X5MJNtHEEwJqcfxhiRX2_bd75e555-a930-4d5c-9b50-d4304b691f64",
      userId: "IiheV2m4X5MJNtHEEwJqcfxhiRX2",
      artifactId: "4659f845-3e09-410c-92bd-91537523d59a",
      sessionIdentity: "bd75e555-a930-4d5c-9b50-d4304b691f64",
      duration: 10000,
    },
    {
      playId: "play_IiheV2m4X5MJNtHEEwJqcfxhiRX2_bfa2555d-4d53-4e0a-b66d-d21ce5381f7e",
      userId: "IiheV2m4X5MJNtHEEwJqcfxhiRX2",
      artifactId: "4659f845-3e09-410c-92bd-91537523d59a",
      sessionIdentity: "bfa2555d-4d53-4e0a-b66d-d21ce5381f7e",
      duration: 10000,
    },
    {
      playId: "play_IiheV2m4X5MJNtHEEwJqcfxhiRX2_d1eef63d-0206-4733-ae08-18b7b5e53a3b",
      userId: "IiheV2m4X5MJNtHEEwJqcfxhiRX2",
      artifactId: "4659f845-3e09-410c-92bd-91537523d59a",
      sessionIdentity: "d1eef63d-0206-4733-ae08-18b7b5e53a3b",
      duration: 10000,
    },
    {
      playId: "play_IiheV2m4X5MJNtHEEwJqcfxhiRX2_ce0f82c6-c2da-4d0a-a3b5-03e55a1be5a0",
      userId: "IiheV2m4X5MJNtHEEwJqcfxhiRX2",
      artifactId: "4659f845-3e09-410c-92bd-91537523d59a",
      sessionIdentity: "ce0f82c6-c2da-4d0a-a3b5-03e55a1be5a0",
      duration: 10000,
    },
    {
      playId: "play_IiheV2m4X5MJNtHEEwJqcfxhiRX2_755ed81a-58c7-4329-8d82-ad6f7b8a4687",
      userId: "IiheV2m4X5MJNtHEEwJqcfxhiRX2",
      artifactId: "7c9bfa97-ffe1-4802-8c84-7e6b91f40c5b",
      sessionIdentity: "755ed81a-58c7-4329-8d82-ad6f7b8a4687",
      duration: 10000,
    },
    {
      playId: "play_IiheV2m4X5MJNtHEEwJqcfxhiRX2_61f5650a-298a-4fb9-9c94-794a83e32be2",
      userId: "IiheV2m4X5MJNtHEEwJqcfxhiRX2",
      artifactId: "8da74876-75d8-4f64-94fc-090c2c407260",
      sessionIdentity: "61f5650a-298a-4fb9-9c94-794a83e32be2",
      duration: 10000,
    },
  ];

  const PROD_HISTORICAL_FIXTURE = {
    playId: "play_i7dvpOZE6aWbkzPDatqjNfgcJdt1_2268e9a2-94f2-4d5c-a7d5-4a1eba4bcbbe_2026-11-23",
    userId: "i7dvpOZE6aWbkzPDatqjNfgcJdt1",
    artifactId: "2268e9a2-94f2-4d5c-a7d5-4a1eba4bcbbe",
    timestamp: Timestamp.fromMillis(fixedNowMs - 48 * 3600 * 1000),
  };

  function createModernPlayPayload(fixture: (typeof PROD_POISONED_FIXTURES)[0], overrides?: Record<string, unknown>) {
    return {
      playId: fixture.playId,
      userId: fixture.userId,
      artifactId: fixture.artifactId,
      sessionIdentity: fixture.sessionIdentity,
      playbackDurationMs: fixture.duration,
      clientOccurredAt: Timestamp.fromMillis(fixedNowMs - 20000),
      serverReceivedAt: Timestamp.fromMillis(fixedNowMs - 10000),
      ...overrides,
    };
  }

  function createLegacyIdempotencyRecord(overrides?: Record<string, unknown>) {
    return {
      status: "SUCCESS",
      startedAt: Timestamp.fromMillis(fixedNowMs - 9000),
      completedAt: Timestamp.fromMillis(fixedNowMs - 8000),
      result: null,
      ...overrides,
    };
  }

  // =========================================================================
  // Section 2: Real Firestore Transaction Verification
  // =========================================================================
  describe("2. Real Firestore Transaction Verification", () => {
    it("Scenario 2.1: One poisoned event recovered successfully with atomic counter & idempotency upgrade", async () => {
      const fix = PROD_POISONED_FIXTURES[0];

      // Seed Artifact
      await db.collection("artifacts").doc(fix.artifactId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 1, // Historical counter already incremented by legacy function
      });

      // Seed artifact_plays
      await db.collection("artifact_plays").doc(fix.playId).set(createModernPlayPayload(fix));

      // Seed legacy idempotency key
      await db.collection("idempotency_keys").doc(fix.playId).set(createLegacyIdempotencyRecord());

      // Execute live recovery transaction
      const outcome = await reconcileLegacyPoisonedPlayEventTx(db, fix.playId, {
        dryRun: false,
        nowMs: fixedNowMs,
      });

      expect(outcome.classification).toBe("CONFIRMED_LEGACY_POISONED");
      expect(outcome.eligible).toBe(true);
      expect(outcome.recovered).toBe(true);

      // Verify Artifact state in real Firestore
      const artifactSnap = await db.collection("artifacts").doc(fix.artifactId).get();
      expect(artifactSnap.exists).toBe(true);
      const artData = artifactSnap.data() as Record<string, any>;
      expect(artData.qualifiedPlayCount).toBe(1);
      expect(artData.playCount).toBe(1); // Historical playCount MUST REMAIN UNCHANGED

      // Verify idempotency record updated in place
      const idemSnap = await db.collection("idempotency_keys").doc(fix.playId).get();
      expect(idemSnap.exists).toBe(true);
      const idemData = idemSnap.data() as Record<string, any>;
      expect(idemData.status).toBe("SUCCESS");
      expect(idemData.userId).toBe(fix.userId);
      expect(idemData.artifactId).toBe(fix.artifactId);
      expect(idemData.sessionIdentity).toBe(fix.sessionIdentity);
      expect(idemData.recoveredFromLegacy).toBe(true);
      expect(idemData.remediatedAt).toBeDefined();
      expect(idemData.expiresAt).toBeDefined();

      // Ensure no second idempotency record created
      const allIdem = await db.collection("idempotency_keys").get();
      expect(allIdem.size).toBe(1);
    });

    it("Scenario 2.2: Two simultaneous recovery attempts for the same event", async () => {
      const fix = PROD_POISONED_FIXTURES[0];

      await db.collection("artifacts").doc(fix.artifactId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 6,
      });
      await db.collection("artifact_plays").doc(fix.playId).set(createModernPlayPayload(fix));
      await db.collection("idempotency_keys").doc(fix.playId).set(createLegacyIdempotencyRecord());

      // Run two simultaneous recovery transactions against real emulator
      const [res1, res2] = await Promise.all([
        reconcileLegacyPoisonedPlayEventTx(db, fix.playId, { dryRun: false, nowMs: fixedNowMs }),
        reconcileLegacyPoisonedPlayEventTx(db, fix.playId, { dryRun: false, nowMs: fixedNowMs }),
      ]);

      const outcomes = [res1, res2];
      const recoveredCount = outcomes.filter((o) => o.recovered === true).length;
      const alreadyReconciledCount = outcomes.filter((o) => o.classification === "ALREADY_RECONCILED").length;

      expect(recoveredCount).toBe(1);
      expect(alreadyReconciledCount).toBe(1);

      // Verify counter state in Firestore: qualifiedPlayCount exactly 1, playCount unchanged at 6
      const artSnap = await db.collection("artifacts").doc(fix.artifactId).get();
      expect(artSnap.data()?.qualifiedPlayCount).toBe(1);
      expect(artSnap.data()?.playCount).toBe(6);
    });

    it("Scenario 2.3: Normal aggregation racing with remediation for the same event", async () => {
      const fix = PROD_POISONED_FIXTURES[0];
      const rawPlayData = createModernPlayPayload(fix);

      await db.collection("artifacts").doc(fix.artifactId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 1,
      });
      await db.collection("artifact_plays").doc(fix.playId).set(rawPlayData);
      await db.collection("idempotency_keys").doc(fix.playId).set(createLegacyIdempotencyRecord());

      // Race normal aggregator with legacy remediation
      const [aggOutcome, remOutcome] = await Promise.all([
        aggregatePlayEventTx(db, rawPlayData, fix.playId, { source: "EVENT_TRIGGER", nowMs: fixedNowMs }),
        reconcileLegacyPoisonedPlayEventTx(db, fix.playId, { dryRun: false, nowMs: fixedNowMs }),
      ]);

      expect(aggOutcome).toBeDefined();
      expect(remOutcome).toBeDefined();

      // Exactly one must perform the increment or recognize success
      const artSnap = await db.collection("artifacts").doc(fix.artifactId).get();
      expect(artSnap.data()?.qualifiedPlayCount).toBe(1);
      expect(artSnap.data()?.playCount).toBe(1); // Historical playCount never altered

      // Idempotency document must have status SUCCESS and not be corrupted
      const idemSnap = await db.collection("idempotency_keys").doc(fix.playId).get();
      expect(idemSnap.data()?.status).toBe("SUCCESS");
    });

    it("Scenario 2.4: Two different poisoned events targeting the same Artifact concurrently", async () => {
      const fix1 = PROD_POISONED_FIXTURES[0];
      const fix2 = PROD_POISONED_FIXTURES[1];
      const artifactId = fix1.artifactId; // Both target Artifact A

      await db.collection("artifacts").doc(artifactId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 6,
      });

      await db.collection("artifact_plays").doc(fix1.playId).set(createModernPlayPayload(fix1));
      await db.collection("idempotency_keys").doc(fix1.playId).set(createLegacyIdempotencyRecord());

      await db.collection("artifact_plays").doc(fix2.playId).set(createModernPlayPayload(fix2));
      await db.collection("idempotency_keys").doc(fix2.playId).set(createLegacyIdempotencyRecord());

      // Concurrently remediate two different events for the same Artifact
      const [res1, res2] = await Promise.all([
        reconcileLegacyPoisonedPlayEventTx(db, fix1.playId, { dryRun: false, nowMs: fixedNowMs }),
        reconcileLegacyPoisonedPlayEventTx(db, fix2.playId, { dryRun: false, nowMs: fixedNowMs }),
      ]);

      expect(res1.recovered).toBe(true);
      expect(res2.recovered).toBe(true);

      // Verify artifact counter has accumulated both increments: qualifiedPlayCount = 2, playCount = 6
      const artSnap = await db.collection("artifacts").doc(artifactId).get();
      expect(artSnap.data()?.qualifiedPlayCount).toBe(2);
      expect(artSnap.data()?.playCount).toBe(6);
    });

    it("Scenario 2.5: Transaction retry after a conflicting write", async () => {
      const fix = PROD_POISONED_FIXTURES[0];
      const artifactRef = db.collection("artifacts").doc(fix.artifactId);

      await artifactRef.set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 1,
        testCounter: 0,
      });

      // Synchronize two competing transactions so both read testCounter=0 before either commits.
      // Firestore transactions enforce optimistic concurrency control:
      // Whichever transaction commits first updates testCounter to 1.
      // The other transaction experiences a concurrency conflict on commit and is automatically
      // retried by the Firestore client SDK, re-reading testCounter=1 and incrementing to 2.
      let tx1Read = false;
      let tx2Read = false;
      let tx1Attempts = 0;
      let tx2Attempts = 0;

      const tx1 = db.runTransaction(async (transaction) => {
        tx1Attempts++;
        const snap = await transaction.get(artifactRef);
        tx1Read = true;
        while (!tx2Read) {
          await new Promise((r) => setTimeout(r, 20));
        }
        transaction.update(artifactRef, {
          testCounter: (snap.data()?.testCounter || 0) + 1,
        });
      });

      const tx2 = db.runTransaction(async (transaction) => {
        tx2Attempts++;
        const snap = await transaction.get(artifactRef);
        tx2Read = true;
        while (!tx1Read) {
          await new Promise((r) => setTimeout(r, 20));
        }
        transaction.update(artifactRef, {
          testCounter: (snap.data()?.testCounter || 0) + 1,
        });
      });

      await Promise.all([tx1, tx2]);

      const finalSnap = await artifactRef.get();
      expect(finalSnap.data()?.testCounter).toBe(2);
      // At least one of the transactions experienced a concurrency conflict and was retried
      expect(tx1Attempts + tx2Attempts).toBeGreaterThanOrEqual(3);
    });

    it("Scenario 2.6: Crash before commit leaves zero state changes", async () => {
      const fix = PROD_POISONED_FIXTURES[0];

      await db.collection("artifacts").doc(fix.artifactId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 1,
      });
      await db.collection("artifact_plays").doc(fix.playId).set(createModernPlayPayload(fix));
      await db.collection("idempotency_keys").doc(fix.playId).set(createLegacyIdempotencyRecord());

      // Simulate an unhandled error inside transaction before commit
      await expect(
        db.runTransaction(async (transaction) => {
          const snap = await transaction.get(db.collection("artifacts").doc(fix.artifactId));
          expect(snap.exists).toBe(true);
          transaction.update(db.collection("artifacts").doc(fix.artifactId), {
            qualifiedPlayCount: FieldValue.increment(1),
          });
          throw new Error("SIMULATED_PRE_COMMIT_CRASH");
        })
      ).rejects.toThrow("SIMULATED_PRE_COMMIT_CRASH");

      // Verify database is completely untouched
      const artSnap = await db.collection("artifacts").doc(fix.artifactId).get();
      expect(artSnap.data()?.qualifiedPlayCount).toBeUndefined();
      expect(artSnap.data()?.playCount).toBe(1);

      const idemSnap = await db.collection("idempotency_keys").doc(fix.playId).get();
      expect(idemSnap.data()?.recoveredFromLegacy).toBeUndefined();
    });

    it("Scenario 2.7: Successful commit followed by loss of caller confirmation and subsequent retry", async () => {
      const fix = PROD_POISONED_FIXTURES[0];

      await db.collection("artifacts").doc(fix.artifactId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 1,
      });
      await db.collection("artifact_plays").doc(fix.playId).set(createModernPlayPayload(fix));
      await db.collection("idempotency_keys").doc(fix.playId).set(createLegacyIdempotencyRecord());

      // First run: commit succeeds
      const firstOutcome = await reconcileLegacyPoisonedPlayEventTx(db, fix.playId, {
        dryRun: false,
        nowMs: fixedNowMs,
      });
      expect(firstOutcome.recovered).toBe(true);

      // Caller loses confirmation or restarts job, retries recovery on same event
      const retryOutcome = await reconcileLegacyPoisonedPlayEventTx(db, fix.playId, {
        dryRun: false,
        nowMs: fixedNowMs + 5000,
      });

      expect(retryOutcome.classification).toBe("ALREADY_RECONCILED");
      expect(retryOutcome.eligible).toBe(false);
      expect(retryOutcome.recovered).toBe(false);

      // Counters remain exact
      const artSnap = await db.collection("artifacts").doc(fix.artifactId).get();
      expect(artSnap.data()?.qualifiedPlayCount).toBe(1);
      expect(artSnap.data()?.playCount).toBe(1);
    });
  });

  // =========================================================================
  // Section 3: Five-Minute Settlement Verification
  // =========================================================================
  describe("3. Five-Minute Settlement Verification", () => {
    it("rejects live remediation when elapsed time is under 300 seconds (299s)", async () => {
      const cutoverMs = fixedNowMs - 299 * 1000; // 299s elapsed (< 300s)

      await expect(
        runLegacyPoisonedPlayRemediationScanner({
          projectId,
          db,
          dryRun: false,
          cutoverTimestampMs: cutoverMs,
          nowMs: fixedNowMs,
        })
      ).rejects.toThrow(/SETTLEMENT_VIOLATION/);
    });

    it("authorizes live remediation when elapsed time is 300 seconds or greater (300s)", async () => {
      const cutoverMs = fixedNowMs - 300 * 1000; // Exactly 300s elapsed

      const report = await runLegacyPoisonedPlayRemediationScanner({
        projectId,
        db,
        dryRun: false,
        cutoverTimestampMs: cutoverMs,
        nowMs: fixedNowMs,
      });

      expect(report.quiescenceVerified).toBe(true);
      expect(report.isComplete).toBe(true);
    });

    it("fails closed on future cutover timestamps (negative elapsed time)", async () => {
      const futureCutoverMs = fixedNowMs + 60 * 1000; // In the future

      await expect(
        runLegacyPoisonedPlayRemediationScanner({
          projectId,
          db,
          dryRun: false,
          cutoverTimestampMs: futureCutoverMs,
          nowMs: fixedNowMs,
        })
      ).rejects.toThrow(/SETTLEMENT_VIOLATION/);
    });

    it("preserves events with ambiguous legacy idempotency states without modification", async () => {
      const fix = PROD_POISONED_FIXTURES[0];

      await db.collection("artifacts").doc(fix.artifactId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 1,
      });
      await db.collection("artifact_plays").doc(fix.playId).set(createModernPlayPayload(fix));

      // Seed ambiguous idempotency doc: status is STARTED, missing completedAt (legacy function crashed midway)
      await db.collection("idempotency_keys").doc(fix.playId).set({
        status: "STARTED",
        startedAt: Timestamp.fromMillis(fixedNowMs - 9000),
      });

      const outcome = await reconcileLegacyPoisonedPlayEventTx(db, fix.playId, {
        dryRun: false,
        nowMs: fixedNowMs,
      });

      expect(outcome.classification).toBe("AMBIGUOUS_IDEMPOTENCY");
      expect(outcome.eligible).toBe(false);
      expect(outcome.recovered).toBe(false);

      // Verify Firestore state unchanged
      const artSnap = await db.collection("artifacts").doc(fix.artifactId).get();
      expect(artSnap.data()?.qualifiedPlayCount).toBeUndefined();
      expect(artSnap.data()?.playCount).toBe(1);

      const idemSnap = await db.collection("idempotency_keys").doc(fix.playId).get();
      expect(idemSnap.data()?.status).toBe("STARTED");
    });
  });

  // =========================================================================
  // Section 4: Scanner Completeness and Pagination
  // =========================================================================
  describe("4. Scanner Completeness and Pagination", () => {
    const settledCutoverMs = fixedNowMs - 350 * 1000;

    it("scans an inventory smaller than one page (pageSize=10, docs=3)", async () => {
      const fix = PROD_POISONED_FIXTURES[0];
      await db.collection("artifacts").doc(fix.artifactId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 3,
      });

      for (let i = 0; i < 3; i++) {
        const sessionIdentity = `57c6c8d7-6c02-432c-ab1c-${String(i).padStart(12, "0")}`;
        const id = `play_${fix.userId}_${sessionIdentity}`;
        await db.collection("artifact_plays").doc(id).set(
          createModernPlayPayload(fix, {
            playId: id,
            sessionIdentity,
          })
        );
        await db.collection("idempotency_keys").doc(id).set(createLegacyIdempotencyRecord());
      }

      const report = await runLegacyPoisonedPlayRemediationScanner({
        projectId,
        db,
        dryRun: false,
        pageSize: 10,
        maxPages: 5,
        cutoverTimestampMs: settledCutoverMs,
        nowMs: fixedNowMs,
      });

      expect(report.scannedCount).toBe(3);
      expect(report.recoveredCount).toBe(3);
      expect(report.pagesProcessed).toBe(1);
      expect(report.isComplete).toBe(true);
    });

    it("scans an inventory spanning multiple pages (pageSize=3, docs=7, maxPages=5)", async () => {
      const fix = PROD_POISONED_FIXTURES[0];
      await db.collection("artifacts").doc(fix.artifactId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 7,
      });

      for (let i = 0; i < 7; i++) {
        const sessionIdentity = `57c6c8d7-6c02-432c-ab1c-${String(i + 10).padStart(12, "0")}`;
        const id = `play_${fix.userId}_${sessionIdentity}`;
        await db.collection("artifact_plays").doc(id).set(
          createModernPlayPayload(fix, {
            playId: id,
            sessionIdentity,
          })
        );
        await db.collection("idempotency_keys").doc(id).set(createLegacyIdempotencyRecord());
      }

      const report = await runLegacyPoisonedPlayRemediationScanner({
        projectId,
        db,
        dryRun: false,
        pageSize: 3,
        maxPages: 5,
        cutoverTimestampMs: settledCutoverMs,
        nowMs: fixedNowMs,
      });

      expect(report.scannedCount).toBe(7);
      expect(report.recoveredCount).toBe(7);
      expect(report.pagesProcessed).toBe(3);
      expect(report.isComplete).toBe(true);

      const artSnap = await db.collection("artifacts").doc(fix.artifactId).get();
      expect(artSnap.data()?.qualifiedPlayCount).toBe(7);
      expect(artSnap.data()?.playCount).toBe(7);
    });

    it("never reports complete if stopped by maxPages with remaining candidates (pageSize=3, maxPages=2, docs=10)", async () => {
      const fix = PROD_POISONED_FIXTURES[0];
      await db.collection("artifacts").doc(fix.artifactId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 10,
      });

      for (let i = 0; i < 10; i++) {
        const sessionIdentity = `57c6c8d7-6c02-432c-ab1c-${String(i + 20).padStart(12, "0")}`;
        const id = `play_${fix.userId}_${sessionIdentity}`;
        await db.collection("artifact_plays").doc(id).set(
          createModernPlayPayload(fix, {
            playId: id,
            sessionIdentity,
          })
        );
        await db.collection("idempotency_keys").doc(id).set(createLegacyIdempotencyRecord());
      }

      const report = await runLegacyPoisonedPlayRemediationScanner({
        projectId,
        db,
        dryRun: false,
        pageSize: 3,
        maxPages: 2, // Will scan 3 * 2 = 6 documents only
        cutoverTimestampMs: settledCutoverMs,
        nowMs: fixedNowMs,
      });

      expect(report.scannedCount).toBe(6);
      expect(report.recoveredCount).toBe(6);
      expect(report.pagesProcessed).toBe(2);
      // MUST NOT report complete!
      expect(report.isComplete).toBe(false);
    });

    it("repeated scans over an unchanged collection return ALREADY_RECONCILED and zero double-increments", async () => {
      const fix = PROD_POISONED_FIXTURES[0];
      await db.collection("artifacts").doc(fix.artifactId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 4,
      });

      for (let i = 0; i < 4; i++) {
        const sessionIdentity = `57c6c8d7-6c02-432c-ab1c-${String(i + 40).padStart(12, "0")}`;
        const id = `play_${fix.userId}_${sessionIdentity}`;
        await db.collection("artifact_plays").doc(id).set(
          createModernPlayPayload(fix, {
            playId: id,
            sessionIdentity,
          })
        );
        await db.collection("idempotency_keys").doc(id).set(createLegacyIdempotencyRecord());
      }

      // First scan: recovers all 4
      const report1 = await runLegacyPoisonedPlayRemediationScanner({
        projectId,
        db,
        dryRun: false,
        pageSize: 10,
        cutoverTimestampMs: settledCutoverMs,
        nowMs: fixedNowMs,
      });
      expect(report1.recoveredCount).toBe(4);
      expect(report1.alreadyReconciledCount).toBe(0);

      // Second scan on same unchanged collection
      const report2 = await runLegacyPoisonedPlayRemediationScanner({
        projectId,
        db,
        dryRun: false,
        pageSize: 10,
        cutoverTimestampMs: settledCutoverMs,
        nowMs: fixedNowMs + 1000,
      });
      expect(report2.recoveredCount).toBe(0);
      expect(report2.alreadyReconciledCount).toBe(4);
      expect(report2.scannedCount).toBe(4);

      // Final counter check
      const artSnap = await db.collection("artifacts").doc(fix.artifactId).get();
      expect(artSnap.data()?.qualifiedPlayCount).toBe(4);
      expect(artSnap.data()?.playCount).toBe(4);
    });
  });

  // =========================================================================
  // Section 5: Retry Configuration and Event Delivery
  // =========================================================================
  describe("5. Retry Configuration and Event Delivery", () => {
    it("ensures duplicate modern event delivery on an already-remediated event cannot increment counters or overwrite metadata", async () => {
      const fix = PROD_POISONED_FIXTURES[0];
      const rawPlayData = createModernPlayPayload(fix);

      await db.collection("artifacts").doc(fix.artifactId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 1,
      });
      await db.collection("artifact_plays").doc(fix.playId).set(rawPlayData);
      await db.collection("idempotency_keys").doc(fix.playId).set(createLegacyIdempotencyRecord());

      // 1. Remediate the event
      const remOutcome = await reconcileLegacyPoisonedPlayEventTx(db, fix.playId, {
        dryRun: false,
        nowMs: fixedNowMs,
      });
      expect(remOutcome.recovered).toBe(true);

      // 2. Simulate modern onPlayCreated trigger retried / duplicate delivery
      const dupOutcome = await aggregatePlayEventTx(db, rawPlayData, fix.playId, {
        source: "EVENT_TRIGGER",
        nowMs: fixedNowMs + 10000,
      });

      expect(dupOutcome.status).toBe("ALREADY_PROCESSED");
      expect(dupOutcome.reason).toBe("ALREADY_PROCESSED_SUCCESS");

      // Verify counters in Firestore: exactly 1 qualified, historical playCount 1
      const artSnap = await db.collection("artifacts").doc(fix.artifactId).get();
      expect(artSnap.data()?.qualifiedPlayCount).toBe(1);
      expect(artSnap.data()?.playCount).toBe(1);

      // Verify recoveredFromLegacy remains true and was not overwritten
      const idemSnap = await db.collection("idempotency_keys").doc(fix.playId).get();
      expect(idemSnap.data()?.recoveredFromLegacy).toBe(true);
      expect(idemSnap.data()?.status).toBe("SUCCESS");
    });
  });

  // =========================================================================
  // Section 6: Regression Fixtures (All 9 Production Events)
  // =========================================================================
  describe("6. Authoritative Production Regression Fixtures", () => {
    it("recovers all 8 poisoned modern events and preserves the 1 historical event", async () => {
      // Seed Artifacts with exact historical playCount values
      await db.collection("artifacts").doc("4659f845-3e09-410c-92bd-91537523d59a").set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 6,
      });
      await db.collection("artifacts").doc("7c9bfa97-ffe1-4802-8c84-7e6b91f40c5b").set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 1,
      });
      await db.collection("artifacts").doc("8da74876-75d8-4f64-94fc-090c2c407260").set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 1,
      });
      await db.collection("artifacts").doc("2268e9a2-94f2-4d5c-a7d5-4a1eba4bcbbe").set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 1,
      });

      // Seed 8 poisoned modern events + legacy idempotency keys
      for (const fix of PROD_POISONED_FIXTURES) {
        await db.collection("artifact_plays").doc(fix.playId).set(createModernPlayPayload(fix));
        await db.collection("idempotency_keys").doc(fix.playId).set(createLegacyIdempotencyRecord());
      }

      // Seed 1 historical legitimate 3-field event + legacy idempotency key
      await db.collection("artifact_plays").doc(PROD_HISTORICAL_FIXTURE.playId).set(PROD_HISTORICAL_FIXTURE);
      await db.collection("idempotency_keys").doc(PROD_HISTORICAL_FIXTURE.playId).set(createLegacyIdempotencyRecord());

      // Execute dynamic remediation scanner with cutover settlement verified
      const cutoverMs = fixedNowMs - 350 * 1000; // 350s ago (> 300s)
      const report = await runLegacyPoisonedPlayRemediationScanner({
        projectId,
        db,
        dryRun: false,
        pageSize: 50,
        cutoverTimestampMs: cutoverMs,
        nowMs: fixedNowMs,
      });

      expect(report.scannedCount).toBe(9);
      expect(report.eligibleCount).toBe(8);
      expect(report.recoveredCount).toBe(8);
      expect(report.classificationTotals.CONFIRMED_LEGACY_POISONED).toBe(8);
      expect(report.classificationTotals.LEGACY_HISTORICAL).toBe(1);
      expect(report.isComplete).toBe(true);

      // Verify exact Target Counter Values in Firestore
      // Artifact A: Expected qualifiedPlayCount = 6, playCount = 6
      const artASnap = await db.collection("artifacts").doc("4659f845-3e09-410c-92bd-91537523d59a").get();
      expect(artASnap.data()?.qualifiedPlayCount).toBe(6);
      expect(artASnap.data()?.playCount).toBe(6);

      // Artifact B: Expected qualifiedPlayCount = 1, playCount = 1
      const artBSnap = await db.collection("artifacts").doc("7c9bfa97-ffe1-4802-8c84-7e6b91f40c5b").get();
      expect(artBSnap.data()?.qualifiedPlayCount).toBe(1);
      expect(artBSnap.data()?.playCount).toBe(1);

      // Artifact C: Expected qualifiedPlayCount = 1, playCount = 1
      const artCSnap = await db.collection("artifacts").doc("8da74876-75d8-4f64-94fc-090c2c407260").get();
      expect(artCSnap.data()?.qualifiedPlayCount).toBe(1);
      expect(artCSnap.data()?.playCount).toBe(1);

      // Historical Artifact: Expected qualifiedPlayCount = undefined, playCount = 1 (UNTOUCHED)
      const histSnap = await db.collection("artifacts").doc("2268e9a2-94f2-4d5c-a7d5-4a1eba4bcbbe").get();
      expect(histSnap.data()?.qualifiedPlayCount).toBeUndefined();
      expect(histSnap.data()?.playCount).toBe(1);

      // Verify Historical Event idempotency doc was completely untouched
      const histIdemSnap = await db.collection("idempotency_keys").doc(PROD_HISTORICAL_FIXTURE.playId).get();
      expect(histIdemSnap.data()?.recoveredFromLegacy).toBeUndefined();
      expect(histIdemSnap.data()?.sessionIdentity).toBeUndefined();
    });
  });
});
