import { describe, it, expect, beforeAll, beforeEach, jest } from "@jest/globals";
import * as admin from "firebase-admin";
import { Timestamp } from "firebase-admin/firestore";
import * as path from "path";
import { PRODUCTION_PROJECT_ID } from "../play_reconciliation_scanner";

// Import runner from scripts directory
const runnerPath = path.resolve(__dirname, "../../../scripts/recover_quarantined_play");
const {
  runQuarantinedPlayRecovery,
  parseArgs,
  getFirestoreInstance,
} = require(runnerPath);

describe("Phase 2.18.2C.3.12: Firestore Emulator Quarantine Recovery Runner Integration Verification", () => {
  jest.setTimeout(30000);

  const projectId = PRODUCTION_PROJECT_ID;
  const baseTimeMs = 1764036000000;
  const creatorId = "creator_user_101";
  const listenerId = "listener_user_202";
  const artifactId = "art_runner_test_001";
  const historicalPlayCountBaseline = 42;
  const operatorUid = "op_runner_admin_007";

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

  function createValidPlayPayload(sessionIdentity = "sess_runner_001", overrides?: Partial<Record<string, unknown>>) {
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
      title: "Runner Test Track",
      status: "PUBLISHED",
      qualifiedPlayCount: qualifiedCount,
      playCount,
    });
  }

  async function setupQuarantinedPlay(sessionIdentity = "sess_runner_001", counterOnArtifact: unknown = 0) {
    await setupArtifact(counterOnArtifact, historicalPlayCountBaseline);
    const payload = createValidPlayPayload(sessionIdentity);
    const playId = payload.playId;

    await Promise.all([
      db.collection("artifact_plays").doc(playId).set(payload),
      db.collection("idempotency_keys").doc(playId).set({
        playId,
        status: "QUARANTINED",
        reason: "COUNTER_INTEGRITY_VIOLATION",
        createdAt: Timestamp.fromMillis(baseTimeMs),
        rawCounterValue: -5,
        targetArtifactId: artifactId,
      }),
    ]);

    return { playId, payload };
  }

  // --------------------------------------------------------------------------
  // Requirement 1: Dry-run does not modify any Firestore document
  // --------------------------------------------------------------------------
  it("Requirement 1: Dry-run does not modify any Firestore document", async () => {
    const { playId } = await setupQuarantinedPlay("sess_dryrun_001", 5);

    const [artBefore, idemBefore, playBefore] = await Promise.all([
      db.collection("artifacts").doc(artifactId).get(),
      db.collection("idempotency_keys").doc(playId).get(),
      db.collection("artifact_plays").doc(playId).get(),
    ]);

    const result = await runQuarantinedPlayRecovery({
      db,
      playId,
      operatorUid,
      expectedRepairedCounter: 5,
      projectId,
      isLive: false,
      nowMs: baseTimeMs + 5000,
      recoveryNotes: "Dry run safety check",
    });

    expect(result.success).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(result.outcome.status).toBe("QUARANTINED");
    expect(result.outcome.reason).toBe("DRY_RUN_ELIGIBLE_FOR_RECOVERY");

    const [artAfter, idemAfter, playAfter] = await Promise.all([
      db.collection("artifacts").doc(artifactId).get(),
      db.collection("idempotency_keys").doc(playId).get(),
      db.collection("artifact_plays").doc(playId).get(),
    ]);

    expect(artAfter.data()).toEqual(artBefore.data());
    expect(idemAfter.data()).toEqual(idemBefore.data());
    expect(playAfter.data()).toEqual(playBefore.data());
    expect(artAfter.data()?.playCount).toBe(historicalPlayCountBaseline);
  });

  // --------------------------------------------------------------------------
  // Requirement 2: Missing required arguments cause a safe failure
  // --------------------------------------------------------------------------
  it("Requirement 2: Missing required arguments cause a safe failure without mutation", async () => {
    const { playId } = await setupQuarantinedPlay("sess_missing_args", 5);

    // Missing operator UID
    expect(() => parseArgs([
      "--playId", playId,
      "--expectedRepairedCounter", "5",
      "--projectId", projectId,
    ])).toThrow("[RUNNER_ARG_ERROR] --operatorUid <string> is required");

    // Missing expected counter
    expect(() => parseArgs([
      "--playId", playId,
      "--operatorUid", operatorUid,
      "--projectId", projectId,
    ])).toThrow("[RUNNER_ARG_ERROR] --expectedRepairedCounter <integer> is required");

    // Verify Firestore state was completely unmodified
    const artSnap = await db.collection("artifacts").doc(artifactId).get();
    expect(artSnap.data()?.qualifiedPlayCount).toBe(5);
  });

  // --------------------------------------------------------------------------
  // Requirement 3: Incorrect project selection is rejected or clearly reported
  // --------------------------------------------------------------------------
  it("Requirement 3: Incorrect project selection is rejected or clearly reported", async () => {
    // Missing project ID
    expect(() => parseArgs([
      "--playId", "play_test_001",
      "--operatorUid", operatorUid,
      "--expectedRepairedCounter", "5",
    ])).toThrow("[RUNNER_ARG_ERROR] --projectId <string> is required. Unintended or implicit environment selection is strictly prohibited.");

    // Blank project ID
    expect(() => parseArgs([
      "--playId", "play_test_001",
      "--operatorUid", operatorUid,
      "--expectedRepairedCounter", "5",
      "--projectId", "   ",
    ])).toThrow("[RUNNER_ARG_ERROR] --projectId <string> is required.");
  });

  it("Requirement 3b: Valid but unintended project ID cannot silently access mismatched Firestore instance", async () => {
    const unintendedProjectId = "unintended-project-999";

    // 1. CLI argument parser accepts syntactically valid project ID and preserves it exactly
    const parsed = parseArgs([
      "--playId", "play_test_001",
      "--operatorUid", operatorUid,
      "--expectedRepairedCounter", "5",
      "--projectId", unintendedProjectId,
    ]);
    expect(parsed.projectId).toBe(unintendedProjectId);

    // 2. Passing a valid but unintended project ID when db is bound to production/emulator throws PROJECT_IDENTITY_MISMATCH
    await expect(
      runQuarantinedPlayRecovery({
        db, // bound to PRODUCTION_PROJECT_ID (myartifact-555e3)
        playId: "play_test_001",
        operatorUid,
        expectedRepairedCounter: 5,
        projectId: unintendedProjectId,
        isLive: false,
      })
    ).rejects.toThrow("[PROJECT_IDENTITY_MISMATCH]");

    // 3. getFirestoreInstance initializes a dedicated instance for unintendedProjectId rather than reusing mismatched default app
    const customDb = getFirestoreInstance(unintendedProjectId);
    const customResolvedProjectId = customDb.projectId || (customDb.app && customDb.app.options && customDb.app.options.projectId);
    expect(customResolvedProjectId).toBe(unintendedProjectId);
    expect(customResolvedProjectId).not.toBe(PRODUCTION_PROJECT_ID);
  });

  // --------------------------------------------------------------------------
  // Requirement 4: A valid quarantined event can be recovered after counter repair
  // --------------------------------------------------------------------------
  it("Requirement 4: A valid quarantined event can be recovered after counter repair", async () => {
    const { playId } = await setupQuarantinedPlay("sess_valid_recov", 10);

    const result = await runQuarantinedPlayRecovery({
      db,
      playId,
      operatorUid,
      expectedRepairedCounter: 10,
      projectId,
      isLive: true,
      nowMs: baseTimeMs + 5000,
      recoveryNotes: "Live recovery after manual repair",
    });

    expect(result.success).toBe(true);
    expect(result.dryRun).toBe(false);
    expect(result.outcome.status).toBe("SUCCESS");
    expect(result.outcome.reason).toBe("RECOVERED_FROM_QUARANTINE");
    expect(result.newCounter).toBe(11);

    const [artSnap, idemSnap] = await Promise.all([
      db.collection("artifacts").doc(artifactId).get(),
      db.collection("idempotency_keys").doc(playId).get(),
    ]);

    expect(artSnap.data()?.qualifiedPlayCount).toBe(11);
    expect(artSnap.data()?.playCount).toBe(historicalPlayCountBaseline);

    expect(idemSnap.data()?.status).toBe("SUCCESS");
    expect(idemSnap.data()?.previousStatus).toBe("QUARANTINED");
    expect(idemSnap.data()?.recoveredBy).toBe(operatorUid);
  });

  // --------------------------------------------------------------------------
  // Requirement 5: A repeated recovery attempt cannot increment the counter again
  // --------------------------------------------------------------------------
  it("Requirement 5: A repeated recovery attempt cannot increment the counter again", async () => {
    const { playId } = await setupQuarantinedPlay("sess_repeat_recov", 10);

    // First recovery: Succeeds
    await runQuarantinedPlayRecovery({
      db,
      playId,
      operatorUid,
      expectedRepairedCounter: 10,
      projectId,
      isLive: true,
      nowMs: baseTimeMs + 5000,
    });

    // Second recovery attempt: Must abort
    await expect(
      runQuarantinedPlayRecovery({
        db,
        playId,
        operatorUid,
        expectedRepairedCounter: 11,
        projectId,
        isLive: true,
        nowMs: baseTimeMs + 10000,
      })
    ).rejects.toThrow("[RECOVERY_ABORT] PlayID");

    const artSnap = await db.collection("artifacts").doc(artifactId).get();
    expect(artSnap.data()?.qualifiedPlayCount).toBe(11);
  });

  // --------------------------------------------------------------------------
  // Requirement 6: Two concurrent recovery attempts produce exactly one successful increment
  // --------------------------------------------------------------------------
  it("Requirement 6: Two concurrent recovery attempts produce exactly one successful increment", async () => {
    const { playId } = await setupQuarantinedPlay("sess_concurrency_race", 20);

    const recoveryOptions = {
      db,
      playId,
      operatorUid,
      expectedRepairedCounter: 20,
      projectId,
      isLive: true,
      nowMs: baseTimeMs + 5000,
    };

    const results = await Promise.allSettled([
      runQuarantinedPlayRecovery(recoveryOptions),
      runQuarantinedPlayRecovery(recoveryOptions),
    ]);

    const successes = results.filter((r) => r.status === "fulfilled");
    const failures = results.filter((r) => r.status === "rejected");

    expect(successes.length).toBe(1);
    expect(failures.length).toBe(1);

    const artSnap = await db.collection("artifacts").doc(artifactId).get();
    // Exactly ONE increment occurred (20 -> 21)
    expect(artSnap.data()?.qualifiedPlayCount).toBe(21);
    expect(artSnap.data()?.playCount).toBe(historicalPlayCountBaseline);
  });

  // --------------------------------------------------------------------------
  // Requirement 7: A REJECTED event cannot be recovered
  // --------------------------------------------------------------------------
  it("Requirement 7: A REJECTED event cannot be recovered", async () => {
    await setupArtifact(0, historicalPlayCountBaseline);
    const payload = createValidPlayPayload("sess_rejected_001", { playbackDurationMs: 4000 }); // invalid duration
    const playId = payload.playId;

    await Promise.all([
      db.collection("artifact_plays").doc(playId).set(payload),
      db.collection("idempotency_keys").doc(playId).set({
        playId,
        status: "REJECTED",
        reason: "INVALID_PLAYBACK_DURATION",
        createdAt: Timestamp.fromMillis(baseTimeMs),
      }),
    ]);

    await expect(
      runQuarantinedPlayRecovery({
        db,
        playId,
        operatorUid,
        expectedRepairedCounter: 0,
        projectId,
        isLive: true,
        nowMs: baseTimeMs + 5000,
      })
    ).rejects.toThrow("Only QUARANTINED events can be recovered");

    const artSnap = await db.collection("artifacts").doc(artifactId).get();
    expect(artSnap.data()?.qualifiedPlayCount).toBe(0);
  });

  // --------------------------------------------------------------------------
  // Requirement 8: A SUCCESS event cannot be recovered again
  // --------------------------------------------------------------------------
  it("Requirement 8: A SUCCESS event cannot be recovered again", async () => {
    await setupArtifact(5, historicalPlayCountBaseline);
    const payload = createValidPlayPayload("sess_success_001");
    const playId = payload.playId;

    await Promise.all([
      db.collection("artifact_plays").doc(playId).set(payload),
      db.collection("idempotency_keys").doc(playId).set({
        playId,
        status: "SUCCESS",
        reason: "INITIAL_AGGREGATION",
        createdAt: Timestamp.fromMillis(baseTimeMs),
      }),
    ]);

    await expect(
      runQuarantinedPlayRecovery({
        db,
        playId,
        operatorUid,
        expectedRepairedCounter: 5,
        projectId,
        isLive: true,
        nowMs: baseTimeMs + 5000,
      })
    ).rejects.toThrow("Only QUARANTINED events can be recovered");

    const artSnap = await db.collection("artifacts").doc(artifactId).get();
    expect(artSnap.data()?.qualifiedPlayCount).toBe(5);
  });

  // --------------------------------------------------------------------------
  // Requirement 9: A mismatched expected counter causes an abort
  // --------------------------------------------------------------------------
  it("Requirement 9: A mismatched expected counter causes an abort in both dry-run and live", async () => {
    const { playId } = await setupQuarantinedPlay("sess_mismatch_ctr", 15);

    // Dry run with mismatched counter (artifact is 15, expected is 14)
    await expect(
      runQuarantinedPlayRecovery({
        db,
        playId,
        operatorUid,
        expectedRepairedCounter: 14,
        projectId,
        isLive: false,
        nowMs: baseTimeMs + 5000,
      })
    ).rejects.toThrow("[RECOVERY_ABORT] Artifact counter (15) does not match expected repaired value (14).");

    // Live mode with mismatched counter
    await expect(
      runQuarantinedPlayRecovery({
        db,
        playId,
        operatorUid,
        expectedRepairedCounter: 14,
        projectId,
        isLive: true,
        nowMs: baseTimeMs + 5000,
      })
    ).rejects.toThrow("[RECOVERY_ABORT] Artifact counter (15) does not match expected repaired value (14).");

    const artSnap = await db.collection("artifacts").doc(artifactId).get();
    expect(artSnap.data()?.qualifiedPlayCount).toBe(15);
  });

  // --------------------------------------------------------------------------
  // Requirement 10: The historical playCount remains unchanged
  // --------------------------------------------------------------------------
  it("Requirement 10: The historical playCount remains strictly unchanged across recovery", async () => {
    const { playId } = await setupQuarantinedPlay("sess_playcount_invariance", 0);

    const artBefore = await db.collection("artifacts").doc(artifactId).get();
    expect(artBefore.data()?.playCount).toBe(historicalPlayCountBaseline);

    await runQuarantinedPlayRecovery({
      db,
      playId,
      operatorUid,
      expectedRepairedCounter: 0,
      projectId,
      isLive: true,
      nowMs: baseTimeMs + 5000,
    });

    const artAfter = await db.collection("artifacts").doc(artifactId).get();
    expect(artAfter.data()?.qualifiedPlayCount).toBe(1);
    expect(artAfter.data()?.playCount).toBe(historicalPlayCountBaseline);
  });

  // --------------------------------------------------------------------------
  // Requirement 11: Recovery metadata records the operator identity and recovery timestamp
  // --------------------------------------------------------------------------
  it("Requirement 11: Recovery metadata records operator identity, timestamp, and notes", async () => {
    const { playId } = await setupQuarantinedPlay("sess_metadata_audit", 2);

    const recoveryNotes = "Incident INC-8402 operator authorized repair";
    await runQuarantinedPlayRecovery({
      db,
      playId,
      operatorUid: "op_forensic_789",
      expectedRepairedCounter: 2,
      projectId,
      isLive: true,
      nowMs: baseTimeMs + 5000,
      recoveryNotes,
    });

    const idemSnap = await db.collection("idempotency_keys").doc(playId).get();
    const idemData = idemSnap.data();

    expect(idemData?.status).toBe("SUCCESS");
    expect(idemData?.previousStatus).toBe("QUARANTINED");
    expect(idemData?.recoveredBy).toBe("op_forensic_789");
    expect(idemData?.recoveryNotes).toBe(recoveryNotes);
    expect(idemData?.recoveredAt).toBeDefined();
  });

  // --------------------------------------------------------------------------
  // Requirement 12: The runner reports failures without presenting them as successful recoveries
  // --------------------------------------------------------------------------
  it("Requirement 12: The runner reports failures without presenting them as successful recoveries", async () => {
    // Attempt recovery on non-existent play event
    await expect(
      runQuarantinedPlayRecovery({
        db,
        playId: "play_nonexistent_999",
        operatorUid,
        expectedRepairedCounter: 0,
        projectId,
        isLive: true,
        nowMs: baseTimeMs + 5000,
      })
    ).rejects.toThrow("[RECOVERY_ABORT]");

    // Attempt recovery on deleted artifact
    const { playId } = await setupQuarantinedPlay("sess_deleted_art", 0);
    await db.collection("artifacts").doc(artifactId).update({ status: "DELETED" });

    await expect(
      runQuarantinedPlayRecovery({
        db,
        playId,
        operatorUid,
        expectedRepairedCounter: 0,
        projectId,
        isLive: true,
        nowMs: baseTimeMs + 5000,
      })
    ).rejects.toThrow("is DELETED");
  });
});
