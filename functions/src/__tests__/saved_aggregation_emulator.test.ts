import { describe, it, expect, beforeAll, beforeEach } from "@jest/globals";
import * as admin from "firebase-admin";
import { Timestamp } from "firebase-admin/firestore";
import {
  aggregateSavedArtifactTx,
  hashRelationshipKey,
} from "../saved_aggregation";

describe("UIUX-CHANGE-08 Phase 1: Real Firestore Emulator Integration Tests", () => {
  const projectId = "demo-saved-count-test";
  const userId = "emulator_listener_1";
  const artifactId = "emulator_artifact_100";
  const relationshipKey = hashRelationshipKey(userId, artifactId);

  let db: admin.firestore.Firestore;

  beforeAll(() => {
    if (!process.env.FIRESTORE_EMULATOR_HOST) {
      // Set default if not set
      process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
    }
    if (!admin.apps.length) {
      admin.initializeApp({ projectId });
    }
    db = admin.firestore();
  });

  async function clearEmulatorDatabase() {
    const host = process.env.FIRESTORE_EMULATOR_HOST;
    const url = `http://${host}/emulator/v1/projects/${projectId}/databases/(default)/documents`;
    try {
      await fetch(url, { method: "DELETE" });
    } catch {
      // Ignored if emulator endpoint unreachable
    }
  }

  beforeEach(async () => {
    await clearEmulatorDatabase();
  });

  function createMockEvent(params: {
    isDelete: boolean;
    updateTime?: Timestamp;
    timestamp?: string;
    eventId?: string;
  }) {
    const eventId = params.eventId ?? `evt_${Date.now()}`;
    const change: any = {
      before: {
        exists: true,
        id: artifactId,
        ref: {
          parent: { parent: { id: userId } },
        },
      },
      after: params.isDelete
        ? {
            exists: false,
            id: artifactId,
            ref: {
              parent: { parent: { id: userId } },
            },
          }
        : {
            exists: true,
            id: artifactId,
            updateTime: params.updateTime ?? Timestamp.now(),
            ref: {
              parent: { parent: { id: userId } },
            },
          },
    };

    const context: any = {
      eventId,
      timestamp: params.timestamp ?? new Date().toISOString(),
      params: {
        uid: userId,
        artifactId,
      },
    };

    return { change, context };
  }

  it("Real Emulator: end-to-end Save -> Repeated Save -> Unsave -> Re-save lifecycle", async () => {
    // 1. Seed Artifact
    const artifactRef = db.collection("artifacts").doc(artifactId);
    await artifactRef.set({
      title: "Real Emulator Artifact",
      userId: "creator_99",
      status: "ACTIVE",
      savedCount: 0,
    });

    // 2. Initial Save (16:50:00)
    const t1 = new Timestamp(1795711800, 123456789);
    const { change: c1, context: ctx1 } = createMockEvent({
      isDelete: false,
      updateTime: t1,
      eventId: "em_evt_1",
    });
    const res1 = await aggregateSavedArtifactTx(db, c1, ctx1);
    expect(res1.status).toBe("SUCCESS");
    expect(res1.nextSavedCount).toBe(1);

    // Verify in real Firestore
    const artSnap1 = await artifactRef.get();
    expect(artSnap1.data()?.savedCount).toBe(1);

    const ledgerRef = db.collection("saved_relationship_states").doc(relationshipKey);
    const ledgerSnap1 = await ledgerRef.get();
    expect(ledgerSnap1.data()?.state).toBe("ACTIVE");
    expect(ledgerSnap1.data()?.lastCommitSeconds).toBe(1795711800);
    expect(ledgerSnap1.data()?.lastCommitNanoseconds).toBe(123456789);

    // 3. Repeated Save (idempotent delta 0 at 16:50:05)
    const t2 = new Timestamp(1795711805, 0);
    const { change: c2, context: ctx2 } = createMockEvent({
      isDelete: false,
      updateTime: t2,
      eventId: "em_evt_2",
    });
    const res2 = await aggregateSavedArtifactTx(db, c2, ctx2);
    expect(res2.status).toBe("SUCCESS");
    expect(res2.delta).toBe(0);

    const artSnap2 = await artifactRef.get();
    expect(artSnap2.data()?.savedCount).toBe(1);

    // 4. Duplicate event delivery
    const res2Dup = await aggregateSavedArtifactTx(db, c2, ctx2);
    expect(res2Dup.status).toBe("ALREADY_PROCESSED");

    // 5. Unsave with nanosecond RFC 3339 timestamp at 16:50:10
    const { change: c3, context: ctx3 } = createMockEvent({
      isDelete: true,
      timestamp: "2026-11-26T16:50:10.987654321Z",
      eventId: "em_evt_3",
    });
    const res3 = await aggregateSavedArtifactTx(db, c3, ctx3);
    expect(res3.status).toBe("SUCCESS");
    expect(res3.nextSavedCount).toBe(0);

    const artSnap3 = await artifactRef.get();
    expect(artSnap3.data()?.savedCount).toBe(0);

    const ledgerSnap3 = await ledgerRef.get();
    expect(ledgerSnap3.data()?.state).toBe("DELETED");
    expect(ledgerSnap3.data()?.lastCommitSeconds).toBe(1795711810);
    expect(ledgerSnap3.data()?.lastCommitNanoseconds).toBe(987654321);

    // 6. Out-of-order stale save (commit time older than unsave: 16:50:00 < 16:50:10)
    const tStale = new Timestamp(1795711800, 0);
    const { change: cStale, context: ctxStale } = createMockEvent({
      isDelete: false,
      updateTime: tStale,
      eventId: "em_evt_stale",
    });
    const resStale = await aggregateSavedArtifactTx(db, cStale, ctxStale);
    expect(resStale.status).toBe("SUCCESS");
    expect(resStale.outcome).toBe("STALE_SUPPRESSED");
    expect(resStale.delta).toBe(0);

    // Artifact remains 0
    const artSnapStale = await artifactRef.get();
    expect(artSnapStale.data()?.savedCount).toBe(0);

    // 7. Re-save with newer commit time (16:50:20 > 16:50:10)
    const t4 = new Timestamp(1795711820, 0);
    const { change: c4, context: ctx4 } = createMockEvent({
      isDelete: false,
      updateTime: t4,
      eventId: "em_evt_4",
    });
    const res4 = await aggregateSavedArtifactTx(db, c4, ctx4);
    expect(res4.status).toBe("SUCCESS");
    expect(res4.nextSavedCount).toBe(1);

    const artSnap4 = await artifactRef.get();
    expect(artSnap4.data()?.savedCount).toBe(1);
    const ledgerSnap4 = await ledgerRef.get();
    expect(ledgerSnap4.data()?.state).toBe("ACTIVE");
    expect(ledgerSnap4.data()?.lastCommitSeconds).toBe(1795711820);
  });
});
