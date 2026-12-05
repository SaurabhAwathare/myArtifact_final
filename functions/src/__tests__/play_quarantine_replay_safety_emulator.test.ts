import { describe, it, expect, beforeAll, beforeEach, jest } from "@jest/globals";
import * as admin from "firebase-admin";
import { Timestamp } from "firebase-admin/firestore";
import {
  aggregatePlayEventTx,
  recoverQuarantinedPlayEvent,
} from "../play_aggregation";
import {
  runPlayReconciliationScanner,
  PRODUCTION_PROJECT_ID,
} from "../play_reconciliation_scanner";

describe("Phase 2.18.2C.3.11: Firestore Emulator Quarantine Recovery and Event Replay Safety Audit", () => {
  jest.setTimeout(30000);

  const projectId = PRODUCTION_PROJECT_ID;
  const baseTimeMs = 1764036000000; // Reference timestamp
  const scanNowMs = baseTimeMs + 10 * 60 * 1000; // 10 minutes later (beyond 5-min safety lag)
  const creatorId = "creator_user_101";
  const listenerId = "listener_user_202";
  const artifactId = "art_audit_test_001";
  const historicalPlayCountBaseline = 42;

  let db: admin.firestore.Firestore;

  beforeAll(() => {
    if (!process.env.FIRESTORE_EMULATOR_HOST) {
      throw new Error("FIRESTORE_EMULATOR_HOST must be set! These tests require the real Firestore Emulator.");
    }
    if (!admin.apps.length) {
      admin.initializeApp({ projectId });
    }
    db = admin.firestore();
  });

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

  function createValidPlayPayload(overrides?: Partial<Record<string, unknown>>) {
    const sessionIdentity = overrides?.sessionIdentity ? String(overrides.sessionIdentity) : "sess_valid_001";
    const playId = `play_${listenerId}_${sessionIdentity}`;
    return {
      playId,
      userId: listenerId,
      artifactId,
      sessionIdentity,
      playbackDurationMs: 15000,
      clientOccurredAt: Timestamp.fromMillis(baseTimeMs - 1000),
      serverReceivedAt: Timestamp.fromMillis(baseTimeMs),
      ...overrides,
    };
  }

  async function setupArtifact(qualifiedCount: unknown = 0, playCount = historicalPlayCountBaseline) {
    await db.collection("artifacts").doc(artifactId).set({
      userId: creatorId,
      title: "Audit Test Track",
      status: "PUBLISHED",
      qualifiedPlayCount: qualifiedCount,
      playCount,
    });
  }

  // --------------------------------------------------------------------------
  // Scenario 1: Valid event successfully aggregated
  // --------------------------------------------------------------------------
  it("Scenario 1: Valid event is successfully aggregated and increments ONLY qualifiedPlayCount", async () => {
    await setupArtifact(0, historicalPlayCountBaseline);
    const payload = createValidPlayPayload();
    const playId = payload.playId;

    await db.collection("artifact_plays").doc(playId).set(payload);

    const outcome = await aggregatePlayEventTx(db, payload, playId, {
      source: "EVENT_TRIGGER",
      nowMs: baseTimeMs,
    });

    expect(outcome.status).toBe("SUCCESS");

    const [artifactSnap, idemSnap] = await Promise.all([
      db.collection("artifacts").doc(artifactId).get(),
      db.collection("idempotency_keys").doc(playId).get(),
    ]);

    expect(artifactSnap.data()?.qualifiedPlayCount).toBe(1);
    expect(artifactSnap.data()?.playCount).toBe(historicalPlayCountBaseline); // Invariant!
    expect(idemSnap.exists).toBe(true);
    expect(idemSnap.data()?.status).toBe("SUCCESS");
  });

  // --------------------------------------------------------------------------
  // Scenario 2: Valid event quarantined due to counter integrity failure
  // --------------------------------------------------------------------------
  it("Scenario 2: Valid event is quarantined when qualifiedPlayCount is corrupted, preserving historical playCount", async () => {
    await setupArtifact(-5, historicalPlayCountBaseline); // Corrupted counter
    const payload = createValidPlayPayload();
    const playId = payload.playId;

    await db.collection("artifact_plays").doc(playId).set(payload);

    const outcome = await aggregatePlayEventTx(db, payload, playId, {
      source: "EVENT_TRIGGER",
      nowMs: baseTimeMs,
    });

    expect(outcome.status).toBe("QUARANTINED");
    expect(outcome.reason).toBe("INVALID_QUALIFIED_COUNTER");

    const [artifactSnap, idemSnap, playSnap] = await Promise.all([
      db.collection("artifacts").doc(artifactId).get(),
      db.collection("idempotency_keys").doc(playId).get(),
      db.collection("artifact_plays").doc(playId).get(),
    ]);

    expect(artifactSnap.data()?.qualifiedPlayCount).toBe(-5); // NOT modified
    expect(artifactSnap.data()?.playCount).toBe(historicalPlayCountBaseline); // NOT modified
    expect(idemSnap.exists).toBe(true);
    expect(idemSnap.data()?.status).toBe("QUARANTINED");
    expect(playSnap.exists).toBe(true); // Source event unchanged
  });

  // --------------------------------------------------------------------------
  // Scenario 3: Quarantined event remains discoverable after the original invocation succeeds
  // --------------------------------------------------------------------------
  it("Scenario 3: Quarantined event remains discoverable by reconciliation scanner without mutating state", async () => {
    await setupArtifact(-5, historicalPlayCountBaseline);
    const payload = createValidPlayPayload();
    const playId = payload.playId;

    await db.collection("artifact_plays").doc(playId).set(payload);

    // Initial event execution acknowledges as QUARANTINED
    await aggregatePlayEventTx(db, payload, playId, {
      source: "EVENT_TRIGGER",
      nowMs: baseTimeMs,
    });

    // Independent scanner runs over the window
    const report = await runPlayReconciliationScanner({
      projectId,
      windowStart: baseTimeMs - 5000,
      windowFinish: baseTimeMs + 5000,
      dryRun: true,
      db,
      nowMs: scanNowMs,
    });

    expect(report.classificationTotals.QUARANTINED).toBe(1);
    expect(report.items[0].category).toBe("QUARANTINED");
    expect(report.items[0].playId).toBe(playId);

    // Verify idempotency record remains untouched in QUARANTINED state
    const idemSnap = await db.collection("idempotency_keys").doc(playId).get();
    expect(idemSnap.data()?.status).toBe("QUARANTINED");

    const artifactSnap = await db.collection("artifacts").doc(artifactId).get();
    expect(artifactSnap.data()?.qualifiedPlayCount).toBe(-5);
    expect(artifactSnap.data()?.playCount).toBe(historicalPlayCountBaseline);
  });

  // --------------------------------------------------------------------------
  // Scenario 4: Forward-fixed aggregation can safely recover the quarantined event
  // --------------------------------------------------------------------------
  it("Scenario 4: recoverQuarantinedPlayEvent recovers quarantined event atomically after manual repair", async () => {
    await setupArtifact(-5, historicalPlayCountBaseline);
    const payload = createValidPlayPayload();
    const playId = payload.playId;

    await db.collection("artifact_plays").doc(playId).set(payload);

    // Event quarantined
    await aggregatePlayEventTx(db, payload, playId, {
      source: "EVENT_TRIGGER",
      nowMs: baseTimeMs,
    });

    // Operator repairs counter to 0
    await db.collection("artifacts").doc(artifactId).update({
      qualifiedPlayCount: 0,
    });

    // Execute operator recovery
    const recoveryOutcome = await recoverQuarantinedPlayEvent(db, playId, {
      operatorUid: "admin_sec_ops",
      expectedRepairedCounter: 0,
      nowMs: baseTimeMs + 1000,
      recoveryNotes: "Operator repaired corrupted negative counter to 0",
    });

    expect(recoveryOutcome.status).toBe("SUCCESS");
    expect(recoveryOutcome.reason).toBe("RECOVERED_FROM_QUARANTINE");

    const [artifactSnap, idemSnap] = await Promise.all([
      db.collection("artifacts").doc(artifactId).get(),
      db.collection("idempotency_keys").doc(playId).get(),
    ]);

    expect(artifactSnap.data()?.qualifiedPlayCount).toBe(1);
    expect(artifactSnap.data()?.playCount).toBe(historicalPlayCountBaseline); // Invariant!
    expect(idemSnap.data()?.status).toBe("SUCCESS");
    expect(idemSnap.data()?.previousStatus).toBe("QUARANTINED");
    expect(idemSnap.data()?.recoveredBy).toBe("admin_sec_ops");
  });

  // --------------------------------------------------------------------------
  // Scenario 5: Repeated recovery does not increment twice
  // --------------------------------------------------------------------------
  it("Scenario 5: Repeated recovery invocation aborts cleanly and does NOT increment counter twice", async () => {
    await setupArtifact(0, historicalPlayCountBaseline);
    const payload = createValidPlayPayload();
    const playId = payload.playId;

    await db.collection("artifact_plays").doc(playId).set(payload);

    // Simulate pre-existing QUARANTINED state
    await db.collection("idempotency_keys").doc(playId).set({
      status: "QUARANTINED",
      reason: "INVALID_QUALIFIED_COUNTER",
      userId: listenerId,
      artifactId,
      sessionIdentity: payload.sessionIdentity,
    });

    // First recovery succeeds
    const firstRecovery = await recoverQuarantinedPlayEvent(db, playId, {
      operatorUid: "admin_sec_ops",
      expectedRepairedCounter: 0,
      nowMs: baseTimeMs + 1000,
    });
    expect(firstRecovery.status).toBe("SUCCESS");

    // Second recovery attempt fails
    await expect(
      recoverQuarantinedPlayEvent(db, playId, {
        operatorUid: "admin_sec_ops",
        expectedRepairedCounter: 1,
        nowMs: baseTimeMs + 2000,
      })
    ).rejects.toThrow("Only QUARANTINED events can be recovered");

    const artifactSnap = await db.collection("artifacts").doc(artifactId).get();
    expect(artifactSnap.data()?.qualifiedPlayCount).toBe(1); // Exactly 1 increment!
    expect(artifactSnap.data()?.playCount).toBe(historicalPlayCountBaseline);
  });

  // --------------------------------------------------------------------------
  // Scenario 6: Two concurrent recovery attempts produce one increment
  // --------------------------------------------------------------------------
  it("Scenario 6: Two concurrent recovery attempts produce exactly one increment without double-counting", async () => {
    await setupArtifact(10, historicalPlayCountBaseline);
    const payload = createValidPlayPayload();
    const playId = payload.playId;

    await db.collection("artifact_plays").doc(playId).set(payload);

    await db.collection("idempotency_keys").doc(playId).set({
      status: "QUARANTINED",
      reason: "INVALID_QUALIFIED_COUNTER",
      userId: listenerId,
      artifactId,
      sessionIdentity: payload.sessionIdentity,
    });

    // Execute two concurrent recovery attempts
    const results = await Promise.allSettled([
      recoverQuarantinedPlayEvent(db, playId, {
        operatorUid: "operator_A",
        expectedRepairedCounter: 10,
        nowMs: baseTimeMs + 1000,
      }),
      recoverQuarantinedPlayEvent(db, playId, {
        operatorUid: "operator_B",
        expectedRepairedCounter: 10,
        nowMs: baseTimeMs + 1000,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);

    const artifactSnap = await db.collection("artifacts").doc(artifactId).get();
    expect(artifactSnap.data()?.qualifiedPlayCount).toBe(11); // Exactly 1 increment
    expect(artifactSnap.data()?.playCount).toBe(historicalPlayCountBaseline);
  });

  // --------------------------------------------------------------------------
  // Scenario 7: Permanent REJECTED events cannot be converted into valid plays without passing validation
  // --------------------------------------------------------------------------
  it("Scenario 7: Permanent REJECTED events cannot be recovered without passing authoritative validation", async () => {
    await setupArtifact(0, historicalPlayCountBaseline);

    // Subcase 7A: Payload has insufficient duration (< 10,000ms)
    const shortPayload = createValidPlayPayload({ playbackDurationMs: 4000 });
    const playIdShort = shortPayload.playId;
    await db.collection("artifact_plays").doc(playIdShort).set(shortPayload);

    const outcome = await aggregatePlayEventTx(db, shortPayload, playIdShort, {
      source: "EVENT_TRIGGER",
      nowMs: baseTimeMs,
    });
    expect(outcome.status).toBe("REJECTED");

    // Attempting recoverQuarantinedPlayEvent on REJECTED event fails
    await expect(
      recoverQuarantinedPlayEvent(db, playIdShort, {
        operatorUid: "admin_sec_ops",
        nowMs: baseTimeMs + 1000,
      })
    ).rejects.toThrow("Only QUARANTINED events can be recovered");

    // Subcase 7B: Even if idempotency is tampered to QUARANTINED, revalidation in recovery blocks it
    await db.collection("idempotency_keys").doc(playIdShort).update({
      status: "QUARANTINED",
    });

    await expect(
      recoverQuarantinedPlayEvent(db, playIdShort, {
        operatorUid: "admin_sec_ops",
        nowMs: baseTimeMs + 1000,
      })
    ).rejects.toThrow("Quarantined event failed authoritative validation");

    const artifactSnap = await db.collection("artifacts").doc(artifactId).get();
    expect(artifactSnap.data()?.qualifiedPlayCount).toBe(0); // Zero increment!
    expect(artifactSnap.data()?.playCount).toBe(historicalPlayCountBaseline);
  });

  // --------------------------------------------------------------------------
  // Scenario 8: Expired-retry scenarios remain recoverable through an independent scanner
  // --------------------------------------------------------------------------
  it("Scenario 8: Event with expired retries (stranded in artifact_plays without idempotency) is recovered by scanner", async () => {
    await setupArtifact(0, historicalPlayCountBaseline);
    const payload = createValidPlayPayload({ sessionIdentity: "sess_expired_retry_001" });
    const playId = payload.playId;

    // Simulate event document written to artifact_plays, but function crashed repeatedly
    // before committing any idempotency record. Retries expired in Eventarc.
    await db.collection("artifact_plays").doc(playId).set(payload);

    // Verify idempotency record does NOT exist
    const initialIdem = await db.collection("idempotency_keys").doc(playId).get();
    expect(initialIdem.exists).toBe(false);

    // Run independent reconciliation scanner in live mode
    const report = await runPlayReconciliationScanner({
      projectId,
      windowStart: baseTimeMs - 5000,
      windowFinish: baseTimeMs + 5000,
      dryRun: false,
      db,
      nowMs: scanNowMs,
    });

    expect(report.classificationTotals.RECONCILED).toBe(1);
    expect(report.items[0].category).toBe("RECONCILED");
    expect(report.items[0].playId).toBe(playId);

    const [artifactSnap, idemSnap] = await Promise.all([
      db.collection("artifacts").doc(artifactId).get(),
      db.collection("idempotency_keys").doc(playId).get(),
    ]);

    expect(artifactSnap.data()?.qualifiedPlayCount).toBe(1);
    expect(artifactSnap.data()?.playCount).toBe(historicalPlayCountBaseline); // Invariant!
    expect(idemSnap.exists).toBe(true);
    expect(idemSnap.data()?.status).toBe("SUCCESS");

    // Second scan over the same window reports ALREADY_PROCESSED and produces zero double-increments
    const secondReport = await runPlayReconciliationScanner({
      projectId,
      windowStart: baseTimeMs - 5000,
      windowFinish: baseTimeMs + 5000,
      dryRun: false,
      db,
      nowMs: scanNowMs,
    });

    expect(secondReport.classificationTotals.ALREADY_PROCESSED).toBe(1);
    expect(secondReport.classificationTotals.RECONCILED).toBe(0);

    const finalArtifactSnap = await db.collection("artifacts").doc(artifactId).get();
    expect(finalArtifactSnap.data()?.qualifiedPlayCount).toBe(1); // Still 1!
    expect(finalArtifactSnap.data()?.playCount).toBe(historicalPlayCountBaseline);
  });

  // --------------------------------------------------------------------------
  // Scenario 9: Historical playCount remains unchanged throughout
  // --------------------------------------------------------------------------
  it("Scenario 9: Historical playCount remains strictly immutable across all operations", async () => {
    await setupArtifact(5, historicalPlayCountBaseline);
    const payload = createValidPlayPayload({ sessionIdentity: "sess_invariance_001" });
    const playId = payload.playId;
    await db.collection("artifact_plays").doc(playId).set(payload);

    // Aggregation
    await aggregatePlayEventTx(db, payload, playId, { source: "EVENT_TRIGGER", nowMs: baseTimeMs });

    // Duplicate aggregation
    await aggregatePlayEventTx(db, payload, playId, { source: "EVENT_TRIGGER", nowMs: baseTimeMs });

    // Scanner check
    await runPlayReconciliationScanner({
      projectId,
      windowStart: baseTimeMs - 5000,
      windowFinish: baseTimeMs + 5000,
      dryRun: false,
      db,
      nowMs: scanNowMs,
    });

    const finalSnap = await db.collection("artifacts").doc(artifactId).get();
    expect(finalSnap.data()?.playCount).toBe(historicalPlayCountBaseline);
    expect(finalSnap.data()?.qualifiedPlayCount).toBe(6);
  });
});
