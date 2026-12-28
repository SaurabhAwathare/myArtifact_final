import { describe, it, expect, beforeAll, beforeEach } from "@jest/globals";
import * as admin from "firebase-admin";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { aggregatePlayEventTx } from "../play_aggregation";
import { reconcileLegacyPoisonedPlayEventTx } from "../play_legacy_remediation";
import { PRODUCTION_PROJECT_ID } from "../play_reconciliation_scanner";

describe("Phase 2.18.2C.3.15: Concurrent Version 7 / Version 8 Idempotency Race Verification", () => {
  const projectId = PRODUCTION_PROJECT_ID;
  const fixedNowMs = Date.now() - 3600000;
  const creatorId = "creator_production_1";
  const listenerId = "IiheV2m4X5MJNtHEEwJqcfxhiRX2";
  const artifactId = "4659f845-3e09-410c-92bd-91537523d59a";
  const sessionIdentity = "57c6c8d7-6c02-432c-ab1c-5503f4351efe";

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
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        const res = await fetch(url, { method: "DELETE" });
        if (res.ok) return;
      } catch {
        // Retry on network glitch
      }
      if (attempt === 5) {
        throw new Error("Failed to clear Firestore Emulator database after 5 attempts");
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  beforeEach(async () => {
    await clearEmulatorDatabase();
  });

  function createValidSevenFieldPlayPayload(overrides?: Partial<Record<string, unknown>>) {
    const sessionIdent = overrides?.sessionIdentity ? String(overrides.sessionIdentity) : sessionIdentity;
    const itemPlayId = `play_${listenerId}_${sessionIdent}`;
    const targetArtId = overrides?.artifactId ? String(overrides.artifactId) : artifactId;
    return {
      playId: itemPlayId,
      userId: listenerId,
      artifactId: targetArtId,
      sessionIdentity: sessionIdent,
      playbackDurationMs: 12500,
      clientOccurredAt: Timestamp.fromMillis(fixedNowMs - 5000),
      serverReceivedAt: Timestamp.fromMillis(fixedNowMs - 4000),
      ...overrides,
    };
  }

  /**
   * Version 7 Transactional Handler (Repository commit 4853a1615fb).
   * Counter update and idempotency marker committed atomically in the same Firestore transaction.
   * Accurately writes both startedAt and completedAt matching legacy signature contract.
   */
  async function runVersion7Transactional(
    targetPlayId: string,
    targetArtifactId: string,
    options?: {
      barrierAfterRead?: (tx: admin.firestore.Transaction, attempt: number) => Promise<void>;
      failBeforeCommit?: boolean;
    }
  ) {
    const keyRef = db.collection("idempotency_keys").doc(targetPlayId);
    const artifactRef = db.collection("artifacts").doc(targetArtifactId);
    let attempt = 0;

    return await db.runTransaction(async (transaction) => {
      attempt++;
      const doc = await transaction.get(keyRef);

      if (options?.barrierAfterRead) {
        await options.barrierAfterRead(transaction, attempt);
      }

      if (doc.exists) {
        const data = doc.data();
        if (data?.status === "SUCCESS") {
          return { status: "ALREADY_PROCESSED", source: "V7_CACHED_SUCCESS", attempt };
        }
        if (data?.status === "PROCESSING") {
          throw new Error(`Idempotency: Key ${targetPlayId} is currently being processed.`);
        }
      }

      if (options?.failBeforeCommit) {
        throw new Error("Simulated V7 transaction crash before commit");
      }

      transaction.update(artifactRef, {
        playCount: FieldValue.increment(1),
      });

      transaction.set(keyRef, {
        status: "SUCCESS",
        result: null,
        startedAt: FieldValue.serverTimestamp(),
        completedAt: FieldValue.serverTimestamp(),
        createdAt: FieldValue.serverTimestamp(),
      });

      return { status: "SUCCESS", source: "V7_COMMITTED", attempt };
    });
  }

  /**
   * Version 7 Non-Transactional Handler (Simulates early pre-transaction legacy deployments).
   * Counter updated out-of-band before idempotency record write.
   */
  async function runVersion7NonTransactional(
    targetPlayId: string,
    targetArtifactId: string,
    options?: { failAfterCounterUpdate?: boolean }
  ) {
    const keyRef = db.collection("idempotency_keys").doc(targetPlayId);
    const artifactRef = db.collection("artifacts").doc(targetArtifactId);

    return await db.runTransaction(async (transaction) => {
      const doc = await transaction.get(keyRef);
      if (doc.exists && doc.data()?.status === "SUCCESS") {
        return { status: "ALREADY_PROCESSED", source: "V7_NON_TX_CACHED" };
      }

      // Out-of-band counter update
      await artifactRef.update({
        playCount: FieldValue.increment(1),
      });

      if (options?.failAfterCounterUpdate) {
        throw new Error("Simulated V7 crash after out-of-band counter write");
      }

      transaction.update(keyRef, {
        status: "SUCCESS",
        result: null,
        completedAt: FieldValue.serverTimestamp(),
      });

      return { status: "SUCCESS", source: "V7_NON_TX_COMMITTED" };
    });
  }

  describe("Scenario A: Version 7 and Version 8 start simultaneously", () => {
    it("Scenario A.1: V8 and V7 race freely with absent idempotency; exactly one qualified-play outcome occurs", async () => {
      const targetArtId = "art_race_a1";
      const targetSessId = "sess_race_a1";
      const payload = createValidSevenFieldPlayPayload({ sessionIdentity: targetSessId, artifactId: targetArtId });
      const itemPlayId = payload.playId;

      await db.collection("artifacts").doc(targetArtId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 0,
        qualifiedPlayCount: 0,
      });
      await db.collection("artifact_plays").doc(itemPlayId).set(payload);

      // Launch both handlers simultaneously against empty idempotency document
      const [v8Res, v7Res] = await Promise.allSettled([
        aggregatePlayEventTx(db, payload, itemPlayId, { source: "EVENT_TRIGGER", nowMs: fixedNowMs }),
        runVersion7Transactional(itemPlayId, targetArtId),
      ]);

      expect(v8Res.status).toBe("fulfilled");
      expect(v7Res.status).toBe("fulfilled");

      const artSnap = await db.collection("artifacts").doc(targetArtId).get();
      const artData = artSnap.data()!;
      const idemSnap = await db.collection("idempotency_keys").doc(itemPlayId).get();
      const idemData = idemSnap.data()!;

      expect(idemData.status).toBe("SUCCESS");

      // Invariant: Exactly one handler performs an increment
      const totalIncrements = (artData.playCount || 0) + (artData.qualifiedPlayCount || 0);
      expect(totalIncrements).toBe(1);

      if (artData.qualifiedPlayCount === 1) {
        // Modern aggregation won the race
        expect(artData.playCount).toBe(0);
        expect(idemData.userId).toBe(listenerId);
      } else {
        // Legacy aggregation won the race; eligible for Gate 6 reconciliation
        expect(artData.playCount).toBe(1);
        expect(artData.qualifiedPlayCount).toBe(0);
        const g6Res = await reconcileLegacyPoisonedPlayEventTx(db, itemPlayId, { dryRun: false, nowMs: fixedNowMs });
        expect(g6Res.recovered).toBe(true);

        const reconciledArtSnap = await db.collection("artifacts").doc(targetArtId).get();
        expect(reconciledArtSnap.data()?.qualifiedPlayCount).toBe(1);
        expect(reconciledArtSnap.data()?.playCount).toBe(1); // Historical playCount preserved!
      }
    });
  });

  describe("Scenario B: Version 7 commits while Version 8 is processing", () => {
    it("Scenario B.1: V8 reaches read phase, V7 commits legacy result; V8 retries and safely exits without double-counting", async () => {
      const targetArtId = "art_race_b1";
      const targetSessId = "sess_race_b1";
      const payload = createValidSevenFieldPlayPayload({ sessionIdentity: targetSessId, artifactId: targetArtId });
      const itemPlayId = payload.playId;

      await db.collection("artifacts").doc(targetArtId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 0,
        qualifiedPlayCount: 0,
      });
      await db.collection("artifact_plays").doc(itemPlayId).set(payload);

      let v7Read = false;
      let v8Started = false;
      let v8Attempts = 0;

      // V7 holds barrier and commits legacy transaction first
      const v7Promise = runVersion7Transactional(itemPlayId, targetArtId, {
        barrierAfterRead: async (_tx, _attempt) => {
          v7Read = true;
          while (!v8Started) {
            await new Promise((r) => setTimeout(r, 20));
          }
          await new Promise((r) => setTimeout(r, 80));
        },
      });

      while (!v7Read) {
        await new Promise((r) => setTimeout(r, 10));
      }

      // V8 starts while V7 is in flight
      const v8Promise = aggregatePlayEventTx(db, payload, itemPlayId, {
        source: "EVENT_TRIGGER",
        nowMs: fixedNowMs,
        barrierAfterRead: async () => {
          v8Attempts++;
          v8Started = true;
        },
      });

      const [v7Res, v8Res] = await Promise.all([v7Promise, v8Promise]);

      expect(v7Res.status).toBe("SUCCESS");
      expect(v7Res.source).toBe("V7_COMMITTED");

      // V8 experienced conflict when V7 committed, retried, and saw V7's SUCCESS
      expect(v8Attempts).toBeGreaterThanOrEqual(2);
      expect(v8Res.status).toBe("ALREADY_PROCESSED");
      expect(v8Res.reason).toBe("ALREADY_PROCESSED_SUCCESS");

      // Intermediate state: playCount=1, qualifiedPlayCount=0
      const artSnap = await db.collection("artifacts").doc(targetArtId).get();
      expect(artSnap.data()?.playCount).toBe(1);
      expect(artSnap.data()?.qualifiedPlayCount).toBe(0);

      // Gate 6 reconciles this legacy outcome accurately
      const g6Res = await reconcileLegacyPoisonedPlayEventTx(db, itemPlayId, { dryRun: false, nowMs: fixedNowMs });
      expect(g6Res.recovered).toBe(true);
      expect(g6Res.classification).toBe("CONFIRMED_LEGACY_POISONED");

      const finalArtSnap = await db.collection("artifacts").doc(targetArtId).get();
      expect(finalArtSnap.data()?.qualifiedPlayCount).toBe(1);
      expect(finalArtSnap.data()?.playCount).toBe(1);
    });
  });

  describe("Scenario C: Version 8 commits while Version 7 is processing", () => {
    it("Scenario C.1: V7 reaches read phase, V8 commits modern result; V7 retries and cannot increment historical playCount", async () => {
      const targetArtId = "art_race_c1";
      const targetSessId = "sess_race_c1";
      const payload = createValidSevenFieldPlayPayload({ sessionIdentity: targetSessId, artifactId: targetArtId });
      const itemPlayId = payload.playId;

      await db.collection("artifacts").doc(targetArtId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 0,
        qualifiedPlayCount: 0,
      });
      await db.collection("artifact_plays").doc(itemPlayId).set(payload);

      let v8Read = false;
      let v7Started = false;
      let v7Attempts = 0;

      // V8 holds barrier and commits modern transaction first
      const v8Promise = aggregatePlayEventTx(db, payload, itemPlayId, {
        source: "EVENT_TRIGGER",
        nowMs: fixedNowMs,
        barrierAfterRead: async () => {
          v8Read = true;
          while (!v7Started) {
            await new Promise((r) => setTimeout(r, 20));
          }
          await new Promise((r) => setTimeout(r, 80));
        },
      });

      while (!v8Read) {
        await new Promise((r) => setTimeout(r, 10));
      }

      // V7 starts while V8 is in flight
      const v7Promise = runVersion7Transactional(itemPlayId, targetArtId, {
        barrierAfterRead: async (_tx, attempt) => {
          v7Attempts = attempt;
          v7Started = true;
        },
      });

      const [v8Res, v7Res] = await Promise.all([v8Promise, v7Promise]);

      expect(v8Res.status).toBe("SUCCESS");

      // V7 experienced conflict when V8 committed, retried, and saw modern SUCCESS
      expect(v7Attempts).toBeGreaterThanOrEqual(2);
      expect(v7Res.status).toBe("ALREADY_PROCESSED");
      expect(v7Res.source).toBe("V7_CACHED_SUCCESS");

      // Historical playCount was NEVER incremented!
      const artSnap = await db.collection("artifacts").doc(targetArtId).get();
      expect(artSnap.data()?.qualifiedPlayCount).toBe(1);
      expect(artSnap.data()?.playCount).toBe(0);

      // Verify idempotency document has modern metadata
      const idemSnap = await db.collection("idempotency_keys").doc(itemPlayId).get();
      const idemData = idemSnap.data()!;
      expect(idemData.status).toBe("SUCCESS");
      expect(idemData.userId).toBe(listenerId);

      // Gate 6 recognizes NORMAL_AGGREGATION_SUCCESS (0 writes)
      const g6Res = await reconcileLegacyPoisonedPlayEventTx(db, itemPlayId, { dryRun: false, nowMs: fixedNowMs });
      expect(g6Res.recovered).toBe(false);
      expect(g6Res.classification).toBe("NORMAL_AGGREGATION_SUCCESS");

      const artSnapAfterG6 = await db.collection("artifacts").doc(targetArtId).get();
      expect(artSnapAfterG6.data()?.qualifiedPlayCount).toBe(1);
      expect(artSnapAfterG6.data()?.playCount).toBe(0);
    });
  });

  describe("Scenario D: Version 7 transaction fails or loses commit confirmation", () => {
    it("Scenario D.1: No committed legacy processing (V7 crashes before commit); V8 processes cleanly", async () => {
      const targetArtId = "art_race_d1";
      const targetSessId = "sess_race_d1";
      const payload = createValidSevenFieldPlayPayload({ sessionIdentity: targetSessId, artifactId: targetArtId });
      const itemPlayId = payload.playId;

      await db.collection("artifacts").doc(targetArtId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 0,
        qualifiedPlayCount: 0,
      });
      await db.collection("artifact_plays").doc(itemPlayId).set(payload);

      // V7 attempts to run but crashes before commit
      await expect(
        runVersion7Transactional(itemPlayId, targetArtId, { failBeforeCommit: true })
      ).rejects.toThrow("Simulated V7 transaction crash before commit");

      // Verify zero state changes left behind
      const artSnapMid = await db.collection("artifacts").doc(targetArtId).get();
      expect(artSnapMid.data()?.playCount).toBe(0);
      const idemSnapMid = await db.collection("idempotency_keys").doc(itemPlayId).get();
      expect(idemSnapMid.exists).toBe(false);

      // V8 runs subsequently
      const v8Res = await aggregatePlayEventTx(db, payload, itemPlayId, {
        source: "EVENT_TRIGGER",
        nowMs: fixedNowMs,
      });
      expect(v8Res.status).toBe("SUCCESS");

      const finalArtSnap = await db.collection("artifacts").doc(targetArtId).get();
      expect(finalArtSnap.data()?.qualifiedPlayCount).toBe(1);
      expect(finalArtSnap.data()?.playCount).toBe(0);
    });

    it("Scenario D.2: Committed legacy SUCCESS marker distinguishes from modern aggregation in Gate 6", async () => {
      const targetArtId = "art_race_d2";
      const targetSessId = "sess_race_d2";
      const payload = createValidSevenFieldPlayPayload({ sessionIdentity: targetSessId, artifactId: targetArtId });
      const itemPlayId = payload.playId;

      await db.collection("artifacts").doc(targetArtId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 0,
        qualifiedPlayCount: 0,
      });
      await db.collection("artifact_plays").doc(itemPlayId).set(payload);

      // V7 successfully commits legacy SUCCESS
      await runVersion7Transactional(itemPlayId, targetArtId);

      // V8 receives event, sees legacy SUCCESS and exits with ALREADY_PROCESSED_SUCCESS
      const v8Res = await aggregatePlayEventTx(db, payload, itemPlayId, {
        source: "EVENT_TRIGGER",
        nowMs: fixedNowMs,
      });
      expect(v8Res.status).toBe("ALREADY_PROCESSED");

      // Gate 6 distinguishes legacy SUCCESS marker and upgrades it
      const g6Res = await reconcileLegacyPoisonedPlayEventTx(db, itemPlayId, { dryRun: false, nowMs: fixedNowMs });
      expect(g6Res.recovered).toBe(true);
      expect(g6Res.classification).toBe("CONFIRMED_LEGACY_POISONED");

      const finalArtSnap = await db.collection("artifacts").doc(targetArtId).get();
      expect(finalArtSnap.data()?.qualifiedPlayCount).toBe(1);
      expect(finalArtSnap.data()?.playCount).toBe(1);
    });

    it("Scenario D.3: V7 non-transactional variant updated counter but crashed before idempotency commit; V8 recovers safely", async () => {
      const targetArtId = "art_race_d3";
      const targetSessId = "sess_race_d3";
      const payload = createValidSevenFieldPlayPayload({ sessionIdentity: targetSessId, artifactId: targetArtId });
      const itemPlayId = payload.playId;

      await db.collection("artifacts").doc(targetArtId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 0,
        qualifiedPlayCount: 0,
      });
      await db.collection("artifact_plays").doc(itemPlayId).set(payload);

      // Deployed V7 non-transactional crash after out-of-band counter increment
      await expect(
        runVersion7NonTransactional(itemPlayId, targetArtId, { failAfterCounterUpdate: true })
      ).rejects.toThrow("Simulated V7 crash after out-of-band counter write");

      // State: playCount incremented to 1, but idempotency_keys is missing/rolled back
      const artSnapMid = await db.collection("artifacts").doc(targetArtId).get();
      expect(artSnapMid.data()?.playCount).toBe(1);
      expect(artSnapMid.data()?.qualifiedPlayCount).toBe(0);

      // When V8 processes this modern event:
      const v8Res = await aggregatePlayEventTx(db, payload, itemPlayId, {
        source: "EVENT_TRIGGER",
        nowMs: fixedNowMs,
      });
      expect(v8Res.status).toBe("SUCCESS");

      // Verify V8 incremented qualifiedPlayCount to 1, leaving historical playCount at 1
      const finalArtSnap = await db.collection("artifacts").doc(targetArtId).get();
      expect(finalArtSnap.data()?.qualifiedPlayCount).toBe(1);
      expect(finalArtSnap.data()?.playCount).toBe(1);

      // Gate 6 subsequently runs: sees modern SUCCESS marker, refuses to re-increment
      const g6Res = await reconcileLegacyPoisonedPlayEventTx(db, itemPlayId, { dryRun: false, nowMs: fixedNowMs });
      expect(g6Res.recovered).toBe(false);
      expect(g6Res.classification).toBe("NORMAL_AGGREGATION_SUCCESS");
    });

    it("Scenario D.4: Inconsistent/ambiguous idempotency marker fails closed in both V8 and Gate 6", async () => {
      const targetArtId = "art_race_d4";
      const targetSessId = "sess_race_d4";
      const payload = createValidSevenFieldPlayPayload({ sessionIdentity: targetSessId, artifactId: targetArtId });
      const itemPlayId = payload.playId;

      await db.collection("artifacts").doc(targetArtId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 1,
        qualifiedPlayCount: 0,
      });
      await db.collection("artifact_plays").doc(itemPlayId).set(payload);

      // Stranded PROCESSING marker from a crashed legacy invocation
      await db.collection("idempotency_keys").doc(itemPlayId).set({
        status: "PROCESSING",
        startedAt: FieldValue.serverTimestamp(),
      });

      // V8 encounters unknown/unresolved status: fails closed with durable rejection
      const v8Res = await aggregatePlayEventTx(db, payload, itemPlayId, {
        source: "EVENT_TRIGGER",
        nowMs: fixedNowMs,
      });
      expect(v8Res.status).toBe("REJECTED");
      expect(v8Res.reason).toBe("UNKNOWN_IDEMPOTENCY_STATE");

      // Gate 6 encounters ambiguous record: refuses mutation and reports AMBIGUOUS_IDEMPOTENCY
      const g6Res = await reconcileLegacyPoisonedPlayEventTx(db, itemPlayId, { dryRun: false, nowMs: fixedNowMs });
      expect(g6Res.recovered).toBe(false);
      expect(g6Res.classification).toBe("AMBIGUOUS_IDEMPOTENCY");

      // Ensure counters remain unaltered
      const finalArtSnap = await db.collection("artifacts").doc(targetArtId).get();
      expect(finalArtSnap.data()?.qualifiedPlayCount).toBe(0);
      expect(finalArtSnap.data()?.playCount).toBe(1);
    });
  });

  describe("Scenario E: Duplicate deliveries to both versions", () => {
    it("Scenario E.1: Repeated mixed deliveries to V7 and V8 produce zero additional increments after first success", async () => {
      const targetArtId = "art_race_e1";
      const targetSessId = "sess_race_e1";
      const payload = createValidSevenFieldPlayPayload({ sessionIdentity: targetSessId, artifactId: targetArtId });
      const itemPlayId = payload.playId;

      await db.collection("artifacts").doc(targetArtId).set({
        status: "ACTIVE",
        userId: creatorId,
        playCount: 0,
        qualifiedPlayCount: 0,
      });
      await db.collection("artifact_plays").doc(itemPlayId).set(payload);

      // 1. Initial success with V8
      const initialOutcome = await aggregatePlayEventTx(db, payload, itemPlayId, {
        source: "EVENT_TRIGGER",
        nowMs: fixedNowMs,
      });
      expect(initialOutcome.status).toBe("SUCCESS");

      // 2. Fire 5 concurrent duplicate deliveries across both V7 and V8
      const duplicateWaves = await Promise.all([
        aggregatePlayEventTx(db, payload, itemPlayId, { source: "EVENT_TRIGGER", nowMs: fixedNowMs }),
        runVersion7Transactional(itemPlayId, targetArtId),
        aggregatePlayEventTx(db, payload, itemPlayId, { source: "EVENT_TRIGGER", nowMs: fixedNowMs }),
        runVersion7Transactional(itemPlayId, targetArtId),
        aggregatePlayEventTx(db, payload, itemPlayId, { source: "EVENT_TRIGGER", nowMs: fixedNowMs }),
      ]);

      for (const res of duplicateWaves) {
        expect(res.status).toBe("ALREADY_PROCESSED");
      }

      // Verify absolute counter invariance: exactly 1 qualifiedPlayCount, exactly 0 playCount
      const artSnap = await db.collection("artifacts").doc(targetArtId).get();
      expect(artSnap.data()?.qualifiedPlayCount).toBe(1);
      expect(artSnap.data()?.playCount).toBe(0);

      // 3. Follow with Gate 6 execution
      const g6Res = await reconcileLegacyPoisonedPlayEventTx(db, itemPlayId, { dryRun: false, nowMs: fixedNowMs });
      expect(g6Res.recovered).toBe(false);
      expect(g6Res.classification).toBe("NORMAL_AGGREGATION_SUCCESS");

      const finalArtSnap = await db.collection("artifacts").doc(targetArtId).get();
      expect(finalArtSnap.data()?.qualifiedPlayCount).toBe(1);
      expect(finalArtSnap.data()?.playCount).toBe(0);
    });
  });
});
