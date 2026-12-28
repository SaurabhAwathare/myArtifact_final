import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import { Timestamp } from "firebase-admin/firestore";
import {
  aggregateSavedArtifactTx,
  hashRelationshipKey,
  hashEventId,
  hashNotificationGroupKey,
  formatSavedMessage,
  parseRfc3339Timestamp,
  compareCommitTimes,
  IDEMPOTENCY_EXPIRY_MS,
} from "../saved_aggregation";

describe("UIUX-CHANGE-08 Phase 1: Saved Count Backend Foundation Tests", () => {
  const fixedNowMs = 1795798200000;
  const userId = "listener_user_1";
  const artifactId = "artifact_100";
  const relationshipKey = hashRelationshipKey(userId, artifactId);

  let mockFirestoreData: Record<string, any>;
  let mockTransactionUpdates: Record<string, any>;
  let mockTransactionSets: Record<string, any>;

  function createMockTimestamp(seconds: number, nanoseconds = 0): Timestamp {
    return new Timestamp(seconds, nanoseconds);
  }

  function buildMockDb() {
    mockFirestoreData = {
      [`artifacts/${artifactId}`]: {
        title: "Test Artifact",
        userId: "creator_user_99",
        status: "ACTIVE",
        savedCount: 0,
      },
      [`saved_relationship_states/${relationshipKey}`]: null,
    };

    mockTransactionUpdates = {};
    mockTransactionSets = {};

    function createDocRef(path: string): any {
      const docId = path.split("/").pop()!;
      return {
        path,
        id: docId,
        get: jest.fn(async () => {
          const data = mockFirestoreData[path];
          return {
            exists: data !== null && data !== undefined,
            data: () => data,
            id: docId,
            ref: { path },
          };
        }),
        set: jest.fn(async (data: any, options?: any) => {
          mockFirestoreData[path] = options?.merge
            ? { ...(mockFirestoreData[path] || {}), ...data }
            : data;
          mockTransactionSets[path] = data;
        }),
        update: jest.fn(async (data: any) => {
          mockFirestoreData[path] = { ...(mockFirestoreData[path] || {}), ...data };
          mockTransactionUpdates[path] = data;
        }),
        collection: (subCol: string) => ({
          doc: (subDocId: string) => createDocRef(`${path}/${subCol}/${subDocId}`),
          add: jest.fn(async (data: any) => {
            const newId = `doc_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
            const subPath = `${path}/${subCol}/${newId}`;
            mockFirestoreData[subPath] = data;
            return createDocRef(subPath);
          }),
        }),
      };
    }

    const mockDb: any = {
      doc: (path: string) => createDocRef(path),
      collection: (colName: string) => ({
        doc: (docId: string) => createDocRef(`${colName}/${docId}`),
        add: jest.fn(async (data: any) => {
          const newId = `doc_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
          const subPath = `${colName}/${newId}`;
          mockFirestoreData[subPath] = data;
          return createDocRef(subPath);
        }),
      }),
      runTransaction: jest.fn(async (txCallback: (tx: any) => Promise<any>) => {
        const tx = {
          get: jest.fn(async (ref: any) => {
            const data = mockFirestoreData[ref.path];
            return {
              exists: data !== null && data !== undefined,
              data: () => data,
              id: ref.id,
              ref,
            };
          }),
          set: jest.fn((ref: any, data: any, options?: any) => {
            mockFirestoreData[ref.path] = options?.merge
              ? { ...(mockFirestoreData[ref.path] || {}), ...data }
              : data;
            mockTransactionSets[ref.path] = data;
          }),
          update: jest.fn((ref: any, data: any) => {
            mockFirestoreData[ref.path] = { ...(mockFirestoreData[ref.path] || {}), ...data };
            mockTransactionUpdates[ref.path] = data;
          }),
        };
        return await txCallback(tx);
      }),
    };

    return mockDb;
  }

  function createMockEvent(params: {
    isDelete: boolean;
    updateTime?: Timestamp;
    timestamp?: string;
    eventId?: string;
    uid?: string;
    artId?: string;
    shelf?: string;
  }) {
    const uid = params.uid ?? userId;
    const artId = params.artId ?? artifactId;
    const eventId = params.eventId ?? "evt_001";

    const change: any = {
      before: {
        exists: true,
        id: artId,
        ref: {
          parent: { parent: { id: uid } },
        },
        data: () => ({ shelf: "all", savedAt: 1000 }),
      },
      after: params.isDelete
        ? {
            exists: false,
            id: artId,
            ref: {
              parent: { parent: { id: uid } },
            },
            data: () => null,
          }
        : {
            exists: true,
            id: artId,
            updateTime: params.updateTime ?? createMockTimestamp(1000, 0),
            ref: {
              parent: { parent: { id: uid } },
            },
            data: () => ({ shelf: params.shelf ?? "favorites", savedAt: 1000 }),
          },
    };

    const context: any = {
      eventId,
      timestamp: params.timestamp ?? "2026-11-26T11:20:00.000000000Z",
      params: {
        uid,
        artifactId: artId,
      },
    };

    return { change, context };
  }

  let db: any;

  beforeEach(() => {
    db = buildMockDb();
  });

  // 1. Initial save
  it("Scenario 1: Initial save creates ACTIVE ledger and increments savedCount to 1", async () => {
    const { change, context } = createMockEvent({
      isDelete: false,
      updateTime: createMockTimestamp(1000, 500000),
      eventId: "evt_init_save",
    });

    const result = await aggregateSavedArtifactTx(db, change, context, { nowMs: fixedNowMs });

    expect(result.status).toBe("SUCCESS");
    expect(result.outcome).toBe("SUCCESS");
    expect(result.delta).toBe(1);
    expect(result.nextSavedCount).toBe(1);

    // Ledger checks
    const ledger = mockFirestoreData[`saved_relationship_states/${relationshipKey}`];
    expect(ledger).toBeDefined();
    expect(ledger.state).toBe("ACTIVE");
    expect(ledger.lastCommitSeconds).toBe(1000);
    expect(ledger.lastCommitNanoseconds).toBe(500000);
    expect(ledger.userId).toBe(userId);
    expect(ledger.artifactId).toBe(artifactId);

    // Artifact aggregate
    const artifact = mockFirestoreData[`artifacts/${artifactId}`];
    expect(artifact.savedCount).toBe(1);

    // Idempotency marker
    const idKey = mockFirestoreData[`idempotency_keys/saved_write_${hashEventId("evt_init_save")}`];
    expect(idKey).toBeDefined();
    expect(idKey.status).toBe("SUCCESS");
    expect(idKey.delta).toBe(1);
    expect(idKey.expiresAt.toMillis()).toBe(fixedNowMs + IDEMPOTENCY_EXPIRY_MS);
  });

  // 2. Repeated save/set
  it("Scenario 2: Repeated save/set is idempotent with delta 0 and skips artifact write", async () => {
    // Seed ACTIVE state
    mockFirestoreData[`saved_relationship_states/${relationshipKey}`] = {
      userId,
      artifactId,
      state: "ACTIVE",
      lastCommitSeconds: 1000,
      lastCommitNanoseconds: 0,
      lastCommitTime: createMockTimestamp(1000, 0),
    };
    mockFirestoreData[`artifacts/${artifactId}`].savedCount = 1;

    const { change, context } = createMockEvent({
      isDelete: false,
      updateTime: createMockTimestamp(1005, 0),
      eventId: "evt_repeat_save",
    });

    const result = await aggregateSavedArtifactTx(db, change, context, { nowMs: fixedNowMs });

    expect(result.status).toBe("SUCCESS");
    expect(result.delta).toBe(0);
    expect(result.nextSavedCount).toBe(1);

    // Artifact update should NOT be called since delta is 0 and field exists
    expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
    expect(mockFirestoreData[`artifacts/${artifactId}`].savedCount).toBe(1);

    // Ledger updated to newer timestamp
    const ledger = mockFirestoreData[`saved_relationship_states/${relationshipKey}`];
    expect(ledger.lastCommitSeconds).toBe(1005);
  });

  // 3. Shelf update
  it("Scenario 3: Shelf update (ACTIVE -> ACTIVE) produces delta 0 and updates ledger commit time", async () => {
    mockFirestoreData[`saved_relationship_states/${relationshipKey}`] = {
      userId,
      artifactId,
      state: "ACTIVE",
      lastCommitSeconds: 1000,
      lastCommitNanoseconds: 0,
    };
    mockFirestoreData[`artifacts/${artifactId}`].savedCount = 5;

    const { change, context } = createMockEvent({
      isDelete: false,
      updateTime: createMockTimestamp(1020, 0),
      shelf: "archive",
      eventId: "evt_shelf_update",
    });

    const result = await aggregateSavedArtifactTx(db, change, context, { nowMs: fixedNowMs });

    expect(result.status).toBe("SUCCESS");
    expect(result.delta).toBe(0);
    expect(mockFirestoreData[`artifacts/${artifactId}`].savedCount).toBe(5);
    expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
    expect(mockFirestoreData[`saved_relationship_states/${relationshipKey}`].lastCommitSeconds).toBe(1020);
  });

  // 4. Normal unsave
  it("Scenario 4: Normal unsave transitions ACTIVE -> DELETED, decrements savedCount, and uses context.timestamp", async () => {
    mockFirestoreData[`saved_relationship_states/${relationshipKey}`] = {
      userId,
      artifactId,
      state: "ACTIVE",
      lastCommitSeconds: 1000,
      lastCommitNanoseconds: 0,
    };
    mockFirestoreData[`artifacts/${artifactId}`].savedCount = 3;

    const deleteRfc3339 = "2026-11-26T11:20:08.123456789Z";
    const { change, context } = createMockEvent({
      isDelete: true,
      timestamp: deleteRfc3339,
      eventId: "evt_unsave",
    });

    const result = await aggregateSavedArtifactTx(db, change, context, { nowMs: fixedNowMs });

    expect(result.status).toBe("SUCCESS");
    expect(result.delta).toBe(-1);
    expect(result.nextSavedCount).toBe(2);

    const ledger = mockFirestoreData[`saved_relationship_states/${relationshipKey}`];
    expect(ledger.state).toBe("DELETED");
    expect(ledger.lastCommitNanoseconds).toBe(123456789);

    const artifact = mockFirestoreData[`artifacts/${artifactId}`];
    expect(artifact.savedCount).toBe(2);
  });

  // 5. Re-save
  it("Scenario 5: Re-save transitions DELETED -> ACTIVE, increments savedCount", async () => {
    mockFirestoreData[`saved_relationship_states/${relationshipKey}`] = {
      userId,
      artifactId,
      state: "DELETED",
      lastCommitSeconds: 1000,
      lastCommitNanoseconds: 0,
    };
    mockFirestoreData[`artifacts/${artifactId}`].savedCount = 0;

    const { change, context } = createMockEvent({
      isDelete: false,
      updateTime: createMockTimestamp(1050, 0),
      eventId: "evt_resave",
    });

    const result = await aggregateSavedArtifactTx(db, change, context, { nowMs: fixedNowMs });

    expect(result.status).toBe("SUCCESS");
    expect(result.delta).toBe(1);
    expect(result.nextSavedCount).toBe(1);
    expect(mockFirestoreData[`artifacts/${artifactId}`].savedCount).toBe(1);
    expect(mockFirestoreData[`saved_relationship_states/${relationshipKey}`].state).toBe("ACTIVE");
  });

  // 6. Duplicate delivery
  it("Scenario 6: Duplicate event delivery with existing SUCCESS idempotency key returns ALREADY_PROCESSED with 0 writes", async () => {
    mockFirestoreData[`idempotency_keys/saved_write_${hashEventId("evt_dup")}`] = {
      status: "SUCCESS",
      outcome: "SUCCESS",
      delta: 1,
      nextSavedCount: 1,
    };
    mockFirestoreData[`artifacts/${artifactId}`].savedCount = 1;

    const { change, context } = createMockEvent({
      isDelete: false,
      updateTime: createMockTimestamp(1000, 0),
      eventId: "evt_dup",
    });

    const result = await aggregateSavedArtifactTx(db, change, context, { nowMs: fixedNowMs });

    expect(result.status).toBe("ALREADY_PROCESSED");
    expect(mockTransactionSets["saved_relationship_states/" + relationshipKey]).toBeUndefined();
    expect(mockTransactionUpdates["artifacts/" + artifactId]).toBeUndefined();
    expect(mockFirestoreData[`artifacts/${artifactId}`].savedCount).toBe(1);
  });

  // 7. Out-of-order delivery
  it("Scenario 7A: Out-of-order stale delete arriving after newer save is suppressed without mutating ledger or aggregate", async () => {
    mockFirestoreData[`saved_relationship_states/${relationshipKey}`] = {
      userId,
      artifactId,
      state: "ACTIVE",
      lastCommitSeconds: 2000,
      lastCommitNanoseconds: 0,
    };
    mockFirestoreData[`artifacts/${artifactId}`].savedCount = 1;

    // Stale delete with timestamp seconds 1900 < 2000
    const { change, context } = createMockEvent({
      isDelete: true,
      timestamp: "1970-01-01T00:31:40.000000000Z", // 1900 seconds
      eventId: "evt_stale_delete",
    });

    const result = await aggregateSavedArtifactTx(db, change, context, { nowMs: fixedNowMs });

    expect(result.status).toBe("SUCCESS");
    expect(result.outcome).toBe("STALE_SUPPRESSED");
    expect(result.delta).toBe(0);

    // Ledger remains ACTIVE at 2000
    const ledger = mockFirestoreData[`saved_relationship_states/${relationshipKey}`];
    expect(ledger.state).toBe("ACTIVE");
    expect(ledger.lastCommitSeconds).toBe(2000);

    // Artifact aggregate not modified
    expect(mockFirestoreData[`artifacts/${artifactId}`].savedCount).toBe(1);
  });

  it("Scenario 7B: Out-of-order stale save arriving after newer delete is suppressed", async () => {
    mockFirestoreData[`saved_relationship_states/${relationshipKey}`] = {
      userId,
      artifactId,
      state: "DELETED",
      lastCommitSeconds: 2000,
      lastCommitNanoseconds: 0,
    };
    mockFirestoreData[`artifacts/${artifactId}`].savedCount = 0;

    // Stale save with updateTime seconds 1900 < 2000
    const { change, context } = createMockEvent({
      isDelete: false,
      updateTime: createMockTimestamp(1900, 0),
      eventId: "evt_stale_save",
    });

    const result = await aggregateSavedArtifactTx(db, change, context, { nowMs: fixedNowMs });

    expect(result.status).toBe("SUCCESS");
    expect(result.outcome).toBe("STALE_SUPPRESSED");
    expect(result.delta).toBe(0);

    const ledger = mockFirestoreData[`saved_relationship_states/${relationshipKey}`];
    expect(ledger.state).toBe("DELETED");
    expect(mockFirestoreData[`artifacts/${artifactId}`].savedCount).toBe(0);
  });

  // 8. Sub-millisecond delete ordering
  it("Scenario 8: Sub-millisecond delete ordering (.123456Z save vs .123656Z delete) orders Delete > Save", async () => {
    // Save at 1000s + 123,456,000 ns
    const { change: saveChange, context: saveContext } = createMockEvent({
      isDelete: false,
      updateTime: createMockTimestamp(1000, 123456000),
      eventId: "evt_save_subms",
    });
    await aggregateSavedArtifactTx(db, saveChange, saveContext, { nowMs: fixedNowMs });
    expect(mockFirestoreData[`artifacts/${artifactId}`].savedCount).toBe(1);

    // Delete at 1000s + 123,656,000 ns (200 microseconds later in same second)
    const { change: delChange, context: delContext } = createMockEvent({
      isDelete: true,
      timestamp: "1970-01-01T00:16:40.123656000Z", // 1000s + 123656000 ns
      eventId: "evt_del_subms",
    });
    const delResult = await aggregateSavedArtifactTx(db, delChange, delContext, { nowMs: fixedNowMs });

    expect(delResult.status).toBe("SUCCESS");
    expect(delResult.delta).toBe(-1);
    expect(delResult.nextSavedCount).toBe(0);

    const ledger = mockFirestoreData[`saved_relationship_states/${relationshipKey}`];
    expect(ledger.state).toBe("DELETED");
    expect(ledger.lastCommitNanoseconds).toBe(123656000);
    expect(mockFirestoreData[`artifacts/${artifactId}`].savedCount).toBe(0);
  });

  // 9. Nanosecond precision after Firestore round-trip
  it("Scenario 9: Nanosecond precision is preserved exactly without millisecond truncation after round-trip", () => {
    const rawIso = "2026-11-26T16:50:08.987654321Z";
    const parsed = parseRfc3339Timestamp(rawIso);

    expect(parsed).not.toBeNull();
    expect(parsed!.nanoseconds).toBe(987654321);

    // Simulated Firestore document read-back
    const simulatedDocData = {
      lastCommitSeconds: parsed!.seconds,
      lastCommitNanoseconds: parsed!.nanoseconds,
      lastCommitTime: parsed!.timestamp,
    };

    expect(simulatedDocData.lastCommitNanoseconds).toBe(987654321);
    expect(simulatedDocData.lastCommitTime.nanoseconds).toBe(987654321);

    // Lexicographical comparison with sub-millisecond neighbor
    const cmp = compareCommitTimes(
      simulatedDocData.lastCommitSeconds,
      simulatedDocData.lastCommitNanoseconds,
      simulatedDocData.lastCommitSeconds,
      987654320
    );
    expect(cmp).toBe(1);
  });

  // 10. Equal timestamp conflicting states
  it("Scenario 10: Equal timestamp with conflicting states records SAME_TIMESTAMP_CONFLICT anomaly without mutating counter", async () => {
    mockFirestoreData[`saved_relationship_states/${relationshipKey}`] = {
      userId,
      artifactId,
      state: "ACTIVE",
      lastCommitSeconds: 1000,
      lastCommitNanoseconds: 500,
    };
    mockFirestoreData[`artifacts/${artifactId}`].savedCount = 1;

    // Incoming delete at EXACT same seconds and nanoseconds
    const { change, context } = createMockEvent({
      isDelete: true,
      timestamp: "1970-01-01T00:16:40.000000500Z", // 1000s + 500ns
      eventId: "evt_conflict",
    });

    const result = await aggregateSavedArtifactTx(db, change, context, { nowMs: fixedNowMs });

    expect(result.status).toBe("REJECTED");
    expect(result.outcome).toBe("SAME_TIMESTAMP_CONFLICT");
    expect(result.anomaly).toBe("SAME_TIMESTAMP_CONFLICT");

    // Counter is NOT blindly mutated
    expect(mockFirestoreData[`artifacts/${artifactId}`].savedCount).toBe(1);
    // Ledger state is NOT overwritten
    expect(mockFirestoreData[`saved_relationship_states/${relationshipKey}`].state).toBe("ACTIVE");
  });

  // 11. Missing and malformed timestamps
  it("Scenario 11A: Delete with missing or non-string timestamp is rejected without changing ledger or aggregate", async () => {
    const { change, context } = createMockEvent({
      isDelete: true,
      eventId: "evt_malformed_1",
    });
    context.timestamp = null;

    const result = await aggregateSavedArtifactTx(db, change, context, { nowMs: fixedNowMs });

    expect(result.status).toBe("REJECTED");
    expect(result.outcome).toBe("MALFORMED_TIMESTAMP");
    expect(mockFirestoreData[`artifacts/${artifactId}`].savedCount).toBe(0);
    expect(mockFirestoreData[`saved_relationship_states/${relationshipKey}`]).toBeNull();
  });

  it("Scenario 11B: Delete with malformed RFC 3339 string is rejected without changing ledger or aggregate", async () => {
    const { change, context } = createMockEvent({
      isDelete: true,
      timestamp: "not-a-valid-timestamp",
      eventId: "evt_malformed_2",
    });

    const result = await aggregateSavedArtifactTx(db, change, context, { nowMs: fixedNowMs });

    expect(result.status).toBe("REJECTED");
    expect(result.outcome).toBe("MALFORMED_TIMESTAMP");
    expect(mockFirestoreData[`artifacts/${artifactId}`].savedCount).toBe(0);
    expect(mockFirestoreData[`saved_relationship_states/${relationshipKey}`]).toBeNull();
  });

  it("Scenario 11C: Save with malformed updateTime is rejected without changing ledger or aggregate", async () => {
    const { change, context } = createMockEvent({
      isDelete: false,
      eventId: "evt_malformed_3",
    });
    change.after.updateTime = { seconds: "invalid" };

    const result = await aggregateSavedArtifactTx(db, change, context, { nowMs: fixedNowMs });

    expect(result.status).toBe("REJECTED");
    expect(result.outcome).toBe("MALFORMED_TIMESTAMP");
    expect(mockFirestoreData[`artifacts/${artifactId}`].savedCount).toBe(0);
    expect(mockFirestoreData[`saved_relationship_states/${relationshipKey}`]).toBeNull();
  });

  // 12. Missing Artifact on save
  it("Scenario 12: Missing Artifact on save does NOT recreate artifact and does NOT create phantom ACTIVE ledger", async () => {
    mockFirestoreData[`artifacts/${artifactId}`] = null; // Artifact does not exist

    const { change, context } = createMockEvent({
      isDelete: false,
      updateTime: createMockTimestamp(1000, 0),
      eventId: "evt_missing_art_save",
    });

    const result = await aggregateSavedArtifactTx(db, change, context, { nowMs: fixedNowMs });

    expect(result.status).toBe("SUCCESS");
    expect(result.outcome).toBe("ARTIFACT_MISSING");
    expect(result.anomaly).toBe("ARTIFACT_MISSING");
    expect(result.delta).toBe(0);

    // Never recreated
    expect(mockFirestoreData[`artifacts/${artifactId}`]).toBeNull();
    // No phantom ACTIVE ledger created
    expect(mockFirestoreData[`saved_relationship_states/${relationshipKey}`]).toBeNull();
  });

  // 13. Missing Artifact on delete
  it("Scenario 13: Missing Artifact on delete preserves DELETED tombstone to prevent resurrection", async () => {
    mockFirestoreData[`artifacts/${artifactId}`] = null; // Artifact does not exist

    const { change, context } = createMockEvent({
      isDelete: true,
      timestamp: "2026-11-26T11:20:00.000000000Z",
      eventId: "evt_missing_art_del",
    });

    const result = await aggregateSavedArtifactTx(db, change, context, { nowMs: fixedNowMs });

    expect(result.status).toBe("SUCCESS");
    expect(result.outcome).toBe("ARTIFACT_MISSING");
    expect(result.anomaly).toBe("ARTIFACT_MISSING");

    // Tombstone is preserved in ledger
    const ledger = mockFirestoreData[`saved_relationship_states/${relationshipKey}`];
    expect(ledger).toBeDefined();
    expect(ledger.state).toBe("DELETED");

    // Artifact remains non-existent
    expect(mockFirestoreData[`artifacts/${artifactId}`]).toBeNull();
  });

  // 14. Negative counter anomaly
  it("Scenario 14: Negative counter anomaly clamps savedCount to 0 and logs NEGATIVE_CLAMP anomaly", async () => {
    mockFirestoreData[`saved_relationship_states/${relationshipKey}`] = {
      userId,
      artifactId,
      state: "ACTIVE",
      lastCommitSeconds: 1000,
      lastCommitNanoseconds: 0,
    };
    // Corrupt state where counter is already 0
    mockFirestoreData[`artifacts/${artifactId}`].savedCount = 0;

    const { change, context } = createMockEvent({
      isDelete: true,
      timestamp: "2026-11-26T11:20:00.000000000Z",
      eventId: "evt_neg_clamp",
    });

    const result = await aggregateSavedArtifactTx(db, change, context, { nowMs: fixedNowMs });

    expect(result.status).toBe("SUCCESS");
    expect(result.anomaly).toBe("NEGATIVE_CLAMP");
    expect(result.nextSavedCount).toBe(0);

    // Clamped to 0, never -1
    expect(mockFirestoreData[`artifacts/${artifactId}`].savedCount).toBe(0);

    const idKey = mockFirestoreData[`idempotency_keys/saved_write_${hashEventId("evt_neg_clamp")}`];
    expect(idKey.anomaly).toBe("NEGATIVE_CLAMP");
  });

  // 15. Firestore transaction retry
  it("Scenario 15: Firestore transaction retry converges safely upon contention", async () => {
    let attemptCount = 0;

    const customDb: any = {
      collection: db.collection,
      doc: db.doc,
      runTransaction: jest.fn(async (txCallback: (tx: any) => Promise<any>) => {
        attemptCount++;
        const tx = {
          get: jest.fn(async (ref: any) => {
            const data = mockFirestoreData[ref.path];
            return {
              exists: data !== null && data !== undefined,
              data: () => data,
              id: ref.id,
              ref,
            };
          }),
          set: jest.fn((ref: any, data: any, options?: any) => {
            mockFirestoreData[ref.path] = options?.merge
              ? { ...(mockFirestoreData[ref.path] || {}), ...data }
              : data;
            mockTransactionSets[ref.path] = data;
          }),
          update: jest.fn((ref: any, data: any) => {
            mockFirestoreData[ref.path] = { ...(mockFirestoreData[ref.path] || {}), ...data };
            mockTransactionUpdates[ref.path] = data;
          }),
        };

        if (attemptCount === 1) {
          // Simulate contention by modifying data mid-flight and throwing retryable error
          mockFirestoreData[`artifacts/${artifactId}`].savedCount = 10;
          throw new Error("10 ABORTED: Transaction contention simulated");
        }

        return await txCallback(tx);
      }),
    };

    const { change, context } = createMockEvent({
      isDelete: false,
      updateTime: createMockTimestamp(1000, 0),
      eventId: "evt_retry_test",
    });

    // In a real retry loop or retry wrapper:
    let outcome;
    for (let i = 0; i < 3; i++) {
      try {
        outcome = await aggregateSavedArtifactTx(customDb, change, context, { nowMs: fixedNowMs });
        break;
      } catch (e: any) {
        if (!e.message.includes("ABORTED")) throw e;
      }
    }

    expect(attemptCount).toBe(2);
    expect(outcome).toBeDefined();
    expect(outcome!.status).toBe("SUCCESS");
    expect(outcome!.nextSavedCount).toBe(11);
    expect(mockFirestoreData[`artifacts/${artifactId}`].savedCount).toBe(11);
  });

  // 16. Idempotency TTL expiration and post-TTL duplicate protection
  it("Scenario 16: Idempotency TTL expiration is protected against post-TTL duplicates by the monotonic ledger", async () => {
    // Phase 1: Process initial save
    const { change: origChange, context: origContext } = createMockEvent({
      isDelete: false,
      updateTime: createMockTimestamp(1000, 0),
      eventId: "evt_orig_ttl",
    });
    const res1 = await aggregateSavedArtifactTx(db, origChange, origContext, { nowMs: fixedNowMs });
    expect(res1.status).toBe("SUCCESS");
    expect(mockFirestoreData[`artifacts/${artifactId}`].savedCount).toBe(1);

    // Phase 2: Simulate 14-day TTL expiration: delete idempotency key
    mockFirestoreData[`idempotency_keys/saved_write_${hashEventId("evt_orig_ttl")}`] = null;

    // Phase 3: Post-TTL re-delivery of the exact same event
    const res2 = await aggregateSavedArtifactTx(db, origChange, origContext, {
      nowMs: fixedNowMs + IDEMPOTENCY_EXPIRY_MS + 1000, // Post TTL!
    });

    // Recognized by relationship ledger as DUPLICATE_NOOP because commitTime and state match!
    expect(res2.status).toBe("SUCCESS");
    expect(res2.outcome).toBe("DUPLICATE_NOOP");
    expect(res2.delta).toBe(0);

    // Artifact savedCount is NOT incremented twice!
    expect(mockFirestoreData[`artifacts/${artifactId}`].savedCount).toBe(1);
  });
});

describe("UIUX-CHANGE-21: Atomic Grouped Saved Notification Tests", () => {
  const fixedNowMs = 1795798200000;
  const creatorId = "creator_user_99";
  const listenerId1 = "listener_user_1";
  const listenerId2 = "listener_user_2";
  const listenerId3 = "listener_user_3";
  const artifactId = "artifact_100";
  const groupId = hashNotificationGroupKey(creatorId, artifactId);

  let db: any;
  let mockFirestoreData: Record<string, any>;
  let mockTransactionUpdates: Record<string, any>;
  let mockTransactionSets: Record<string, any>;

  function createMockTimestamp(seconds: number, nanoseconds = 0): Timestamp {
    return new Timestamp(seconds, nanoseconds);
  }

  function buildMockDb() {
    mockFirestoreData = {
      [`artifacts/${artifactId}`]: {
        title: "Sunset Serenade",
        userId: creatorId,
        status: "ACTIVE",
        isPublic: true,
        savedCount: 0,
      },
      [`users/${creatorId}/private/settings`]: {
        notificationsEnabled: true,
      },
    };

    mockTransactionUpdates = {};
    mockTransactionSets = {};

    function createDocRef(path: string): any {
      const docId = path.split("/").pop()!;
      return {
        path,
        id: docId,
        get: jest.fn(async () => {
          const data = mockFirestoreData[path];
          return {
            exists: data !== null && data !== undefined,
            data: () => data,
            id: docId,
            ref: { path },
          };
        }),
        set: jest.fn(async (data: any, options?: any) => {
          mockFirestoreData[path] = options?.merge
            ? { ...(mockFirestoreData[path] || {}), ...data }
            : data;
          mockTransactionSets[path] = data;
        }),
        update: jest.fn(async (data: any) => {
          mockFirestoreData[path] = { ...(mockFirestoreData[path] || {}), ...data };
          mockTransactionUpdates[path] = data;
        }),
        collection: (subCol: string) => ({
          doc: (subDocId: string) => createDocRef(`${path}/${subCol}/${subDocId}`),
          add: jest.fn(async (data: any) => {
            const newId = `doc_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
            const subPath = `${path}/${subCol}/${newId}`;
            mockFirestoreData[subPath] = data;
            return createDocRef(subPath);
          }),
        }),
      };
    }

    const mockDb: any = {
      doc: (path: string) => createDocRef(path),
      collection: (colName: string) => ({
        doc: (docId: string) => createDocRef(`${colName}/${docId}`),
        add: jest.fn(async (data: any) => {
          const newId = `doc_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
          const subPath = `${colName}/${newId}`;
          mockFirestoreData[subPath] = data;
          return createDocRef(subPath);
        }),
      }),
      runTransaction: jest.fn(async (txCallback: (tx: any) => Promise<any>) => {
        const tx = {
          get: jest.fn(async (ref: any) => {
            const data = mockFirestoreData[ref.path];
            return {
              exists: data !== null && data !== undefined,
              data: () => data,
              id: ref.id,
              ref,
            };
          }),
          set: jest.fn((ref: any, data: any, options?: any) => {
            mockFirestoreData[ref.path] = options?.merge
              ? { ...(mockFirestoreData[ref.path] || {}), ...data }
              : data;
            mockTransactionSets[ref.path] = data;
          }),
          update: jest.fn((ref: any, data: any) => {
            mockFirestoreData[ref.path] = { ...(mockFirestoreData[ref.path] || {}), ...data };
            mockTransactionUpdates[ref.path] = data;
          }),
        };
        return await txCallback(tx);
      }),
    };

    return mockDb;
  }

  function createMockEvent(params: {
    uid: string;
    isDelete: boolean;
    updateTime?: Timestamp;
    timestamp?: string;
    eventId?: string;
    artId?: string;
  }) {
    const uid = params.uid;
    const artId = params.artId ?? artifactId;
    const eventId = params.eventId ?? "evt_001";

    const change: any = {
      before: {
        exists: true,
        id: artId,
        ref: {
          parent: { parent: { id: uid } },
        },
        data: () => ({ shelf: "all", savedAt: 1000 }),
      },
      after: params.isDelete
        ? {
            exists: false,
            id: artId,
            ref: {
              parent: { parent: { id: uid } },
            },
            data: () => null,
          }
        : {
            exists: true,
            id: artId,
            updateTime: params.updateTime ?? createMockTimestamp(1000, 0),
            ref: {
              parent: { parent: { id: uid } },
            },
            data: () => ({ shelf: "favorites", savedAt: 1000 }),
          },
    };

    const context: any = {
      eventId,
      timestamp: params.timestamp ?? "2026-11-26T11:20:00.000000000Z",
      params: {
        uid,
        artifactId: artId,
      },
    };

    return { change, context };
  }

  beforeEach(() => {
    db = buildMockDb();
  });

  // 17. First eligible save creates notification generation 1 with count 1
  it("Scenario 17: First save creates notification generation 1 with count 1, isRead = false, and group pointer", async () => {
    const { change, context } = createMockEvent({
      uid: listenerId1,
      isDelete: false,
      updateTime: createMockTimestamp(1000, 0),
      eventId: "evt_save_1",
    });

    const result = await aggregateSavedArtifactTx(db, change, context, { nowMs: fixedNowMs });

    expect(result.status).toBe("SUCCESS");
    expect(result.delta).toBe(1);
    expect(result.nextSavedCount).toBe(1);
    expect(result.notificationAction).toBe("CREATE_FIRST_GENERATION");

    // Group document checks
    const groupDoc = mockFirestoreData[`saved_notification_groups/${groupId}`];
    expect(groupDoc).toBeDefined();
    expect(groupDoc.generation).toBe(1);
    expect(groupDoc.creatorId).toBe(creatorId);
    expect(groupDoc.artifactId).toBe(artifactId);
    expect(groupDoc.activeNotificationId).toBe(`saved_notif_${groupId}_gen1`);

    // Notification document checks
    const notifDoc = mockFirestoreData[`notifications/saved_notif_${groupId}_gen1`];
    expect(notifDoc).toBeDefined();
    expect(notifDoc.userId).toBe(creatorId);
    expect(notifDoc.artifactId).toBe(artifactId);
    expect(notifDoc.type).toBe("SAVED");
    expect(notifDoc.count).toBe(1);
    expect(notifDoc.isRead).toBe(false);
    expect(notifDoc.message).toBe(formatSavedMessage(1, "Sunset Serenade"));
    expect(notifDoc.deliveryStatus).toBe("PENDING");

    // Privacy boundary: No listener identities in notification or group
    expect(notifDoc.listenerId).toBeUndefined();
    expect(notifDoc.actorId).toBeUndefined();
    expect(notifDoc.followerId).toBeUndefined();
    expect(groupDoc.listenerId).toBeUndefined();
    expect(groupDoc.savers).toBeUndefined();
  });

  // 18. Additional unread saves increment the existing notification
  it("Scenario 18: Additional unread saves increment the existing notification without creating a new notification document", async () => {
    // Save 1
    const ev1 = createMockEvent({
      uid: listenerId1,
      isDelete: false,
      updateTime: createMockTimestamp(1000, 0),
      eventId: "evt_save_1",
    });
    await aggregateSavedArtifactTx(db, ev1.change, ev1.context, { nowMs: fixedNowMs });

    // Save 2 from listener 2
    const ev2 = createMockEvent({
      uid: listenerId2,
      isDelete: false,
      updateTime: createMockTimestamp(1005, 0),
      eventId: "evt_save_2",
    });
    const result2 = await aggregateSavedArtifactTx(db, ev2.change, ev2.context, { nowMs: fixedNowMs });

    expect(result2.status).toBe("SUCCESS");
    expect(result2.delta).toBe(1);
    expect(result2.nextSavedCount).toBe(2);
    expect(result2.notificationAction).toBe("INCREMENT_EXISTING");

    // Notification document updated
    const notifDoc = mockFirestoreData[`notifications/saved_notif_${groupId}_gen1`];
    expect(notifDoc.count).toBe(2);
    expect(notifDoc.isRead).toBe(false);
    expect(notifDoc.message).toBe(formatSavedMessage(2, "Sunset Serenade"));

    // Ensure no second notification was created
    expect(mockFirestoreData[`notifications/saved_notif_${groupId}_gen2`]).toBeUndefined();

    // Save 3 from listener 3
    const ev3 = createMockEvent({
      uid: listenerId3,
      isDelete: false,
      updateTime: createMockTimestamp(1010, 0),
      eventId: "evt_save_3",
    });
    const result3 = await aggregateSavedArtifactTx(db, ev3.change, ev3.context, { nowMs: fixedNowMs });

    expect(result3.status).toBe("SUCCESS");
    expect(result3.nextSavedCount).toBe(3);
    expect(mockFirestoreData[`notifications/saved_notif_${groupId}_gen1`].count).toBe(3);
  });

  // 19. Read notification starts a new generation on next save
  it("Scenario 19: Creator reads notification (isRead = true) -> subsequent save creates new generation 2 with count 1", async () => {
    // Save 1 & 2
    const ev1 = createMockEvent({
      uid: listenerId1,
      isDelete: false,
      updateTime: createMockTimestamp(1000, 0),
      eventId: "evt_save_1",
    });
    await aggregateSavedArtifactTx(db, ev1.change, ev1.context, { nowMs: fixedNowMs });

    const ev2 = createMockEvent({
      uid: listenerId2,
      isDelete: false,
      updateTime: createMockTimestamp(1005, 0),
      eventId: "evt_save_2",
    });
    await aggregateSavedArtifactTx(db, ev2.change, ev2.context, { nowMs: fixedNowMs });

    expect(mockFirestoreData[`notifications/saved_notif_${groupId}_gen1`].count).toBe(2);

    // Creator reads the notification (marks isRead: true)
    mockFirestoreData[`notifications/saved_notif_${groupId}_gen1`].isRead = true;

    // Save 3 from listener 3 occurs after notification was read
    const ev3 = createMockEvent({
      uid: listenerId3,
      isDelete: false,
      updateTime: createMockTimestamp(1010, 0),
      eventId: "evt_save_3",
    });
    const result3 = await aggregateSavedArtifactTx(db, ev3.change, ev3.context, { nowMs: fixedNowMs });

    expect(result3.status).toBe("SUCCESS");
    expect(result3.nextSavedCount).toBe(3);
    expect(result3.notificationAction).toBe("CREATE_NEW_GENERATION");

    // Previous notification preserved with isRead = true and count 2
    const oldNotif = mockFirestoreData[`notifications/saved_notif_${groupId}_gen1`];
    expect(oldNotif.count).toBe(2);
    expect(oldNotif.isRead).toBe(true);

    // New generation notification created with count 1
    const newNotif = mockFirestoreData[`notifications/saved_notif_${groupId}_gen2`];
    expect(newNotif).toBeDefined();
    expect(newNotif.count).toBe(1);
    expect(newNotif.isRead).toBe(false);
    expect(newNotif.type).toBe("SAVED");
    expect(newNotif.message).toBe(formatSavedMessage(1, "Sunset Serenade"));
    expect(newNotif.deliveryStatus).toBe("PENDING");

    // Group pointer updated to generation 2
    const groupDoc = mockFirestoreData[`saved_notification_groups/${groupId}`];
    expect(groupDoc.generation).toBe(2);
    expect(groupDoc.activeNotificationId).toBe(`saved_notif_${groupId}_gen2`);
  });

  // 20. Duplicate delivery does not increment notification group
  it("Scenario 20: Duplicate delivery does not increment notification group", async () => {
    const ev1 = createMockEvent({
      uid: listenerId1,
      isDelete: false,
      updateTime: createMockTimestamp(1000, 0),
      eventId: "evt_save_1",
    });
    await aggregateSavedArtifactTx(db, ev1.change, ev1.context, { nowMs: fixedNowMs });

    // Deliver exact same event again
    const dupResult = await aggregateSavedArtifactTx(db, ev1.change, ev1.context, { nowMs: fixedNowMs });
    expect(dupResult.status).toBe("ALREADY_PROCESSED");

    // Notification count remains 1
    const notifDoc = mockFirestoreData[`notifications/saved_notif_${groupId}_gen1`];
    expect(notifDoc.count).toBe(1);
    expect(mockFirestoreData[`artifacts/${artifactId}`].savedCount).toBe(1);
  });

  // 21. Replayed event after 14-day TTL does not increment notification group
  it("Scenario 21: Replayed event after 14-day TTL is protected by monotonic ledger and delta 0", async () => {
    const ev1 = createMockEvent({
      uid: listenerId1,
      isDelete: false,
      updateTime: createMockTimestamp(1000, 0),
      eventId: "evt_save_1",
    });
    await aggregateSavedArtifactTx(db, ev1.change, ev1.context, { nowMs: fixedNowMs });

    // Simulate 14-day TTL expiration: delete idempotency key
    const eventHash = hashEventId("evt_save_1");
    mockFirestoreData[`idempotency_keys/saved_write_${eventHash}`] = null;

    // Deliver exact same event 15 days later
    const postTtlResult = await aggregateSavedArtifactTx(db, ev1.change, ev1.context, {
      nowMs: fixedNowMs + IDEMPOTENCY_EXPIRY_MS + 1000,
    });

    expect(postTtlResult.status).toBe("SUCCESS");
    expect(postTtlResult.outcome).toBe("DUPLICATE_NOOP");
    expect(postTtlResult.delta).toBe(0);

    // Notification count remains 1
    expect(mockFirestoreData[`notifications/saved_notif_${groupId}_gen1`].count).toBe(1);
    expect(mockFirestoreData[`artifacts/${artifactId}`].savedCount).toBe(1);
  });

  // 22. Unsave (delta === -1) does not modify notification count or group
  it("Scenario 22: Unsave (delta === -1) does not modify notification count or group", async () => {
    // Save
    const ev1 = createMockEvent({
      uid: listenerId1,
      isDelete: false,
      updateTime: createMockTimestamp(1000, 0),
      eventId: "evt_save_1",
    });
    await aggregateSavedArtifactTx(db, ev1.change, ev1.context, { nowMs: fixedNowMs });
    expect(mockFirestoreData[`notifications/saved_notif_${groupId}_gen1`].count).toBe(1);

    // Unsave
    const evUnsave = createMockEvent({
      uid: listenerId1,
      isDelete: true,
      timestamp: "2026-11-26T11:25:00.000000000Z",
      eventId: "evt_unsave_1",
    });
    const unsaveResult = await aggregateSavedArtifactTx(db, evUnsave.change, evUnsave.context, { nowMs: fixedNowMs });

    expect(unsaveResult.status).toBe("SUCCESS");
    expect(unsaveResult.delta).toBe(-1);
    expect(unsaveResult.nextSavedCount).toBe(0);

    // Notification count remains unchanged (saves are not decremented from creator notifications)
    expect(mockFirestoreData[`notifications/saved_notif_${groupId}_gen1`].count).toBe(1);
  });

  // 23. Re-save by same listener after unsave contributes a new save event
  it("Scenario 23: Re-save by same listener after unsave contributes a new save transition", async () => {
    // Save
    const ev1 = createMockEvent({
      uid: listenerId1,
      isDelete: false,
      updateTime: createMockTimestamp(1000, 0),
      eventId: "evt_save_1",
    });
    await aggregateSavedArtifactTx(db, ev1.change, ev1.context, { nowMs: fixedNowMs });

    // Unsave
    const evUnsave = createMockEvent({
      uid: listenerId1,
      isDelete: true,
      timestamp: "2026-11-26T11:25:00.000000000Z",
      eventId: "evt_unsave_1",
    });
    await aggregateSavedArtifactTx(db, evUnsave.change, evUnsave.context, { nowMs: fixedNowMs });

    // Re-save (delta === 1) - updateTime must be newer than the unsave timestamp
    const evResave = createMockEvent({
      uid: listenerId1,
      isDelete: false,
      updateTime: createMockTimestamp(1795778700 + 10, 0),
      eventId: "evt_resave_1",
    });
    const resaveResult = await aggregateSavedArtifactTx(db, evResave.change, evResave.context, { nowMs: fixedNowMs });

    expect(resaveResult.status).toBe("SUCCESS");
    expect(resaveResult.delta).toBe(1);
    expect(resaveResult.nextSavedCount).toBe(1);
    expect(resaveResult.notificationAction).toBe("INCREMENT_EXISTING");

    // Notification count increments to 2
    expect(mockFirestoreData[`notifications/saved_notif_${groupId}_gen1`].count).toBe(2);
  });

  // 24. Missing or empty event ID is terminal, logs operational alert, does not fabricate key
  it("Scenario 24: Missing or empty event ID is terminal, writes admin alert, does not fabricate key", async () => {
    const evMissing = createMockEvent({
      uid: listenerId1,
      isDelete: false,
      updateTime: createMockTimestamp(1000, 0),
      eventId: "", // Empty string!
    });

    const result = await aggregateSavedArtifactTx(db, evMissing.change, evMissing.context, { nowMs: fixedNowMs });

    expect(result.status).toBe("REJECTED");
    expect(result.outcome).toBe("MISSING_EVENT_ID");
    expect(result.anomaly).toBe("MISSING_EVENT_ID");

    // Ensure no notification or group was created
    expect(mockFirestoreData[`saved_notification_groups/${groupId}`]).toBeUndefined();

    // Ensure operational alert was recorded
    const alertEntry = Object.values(mockFirestoreData).find(
      (doc: any) => doc?.anomaly === "MISSING_EVENT_ID"
    );
    expect(alertEntry).toBeDefined();
    expect(alertEntry.severity).toBe("HIGH");
  });

  // 25. Deterministic SHA-256 event ID hashing across retries
  it("Scenario 25: Deterministic SHA-256 event ID hashing across retries", () => {
    const id1 = "evt_fixed_test_12345";
    const hash1 = hashEventId(id1);
    const hash2 = hashEventId(id1);
    const hashWhitespace = hashEventId("  evt_fixed_test_12345  ");

    expect(hash1).toBe(hash2);
    expect(hash1).toBe(hashWhitespace);
    expect(hash1).toHaveLength(64); // SHA-256 hex string
  });

  // 26. Self-save suppression
  it("Scenario 26: Listener saving own artifact updates savedCount but suppresses notification", async () => {
    const selfSaveEvent = createMockEvent({
      uid: creatorId, // Listener IS the Creator!
      isDelete: false,
      updateTime: createMockTimestamp(1000, 0),
      eventId: "evt_self_save",
    });

    const result = await aggregateSavedArtifactTx(db, selfSaveEvent.change, selfSaveEvent.context, { nowMs: fixedNowMs });

    expect(result.status).toBe("SUCCESS");
    expect(result.delta).toBe(1);
    expect(result.nextSavedCount).toBe(1);
    expect(result.notificationAction).toBeUndefined();

    // No notification document or group created
    expect(mockFirestoreData[`saved_notification_groups/${groupId}`]).toBeUndefined();
    expect(mockFirestoreData[`notifications/saved_notif_${groupId}_gen1`]).toBeUndefined();
  });

  // 27. Ignored listener suppression
  it("Scenario 27: Ignored listener updates savedCount but suppresses notification", async () => {
    // Creator ignores listenerId1
    mockFirestoreData[`users/${creatorId}/private/ignored_users/users/${listenerId1}`] = {
      ignoredAt: createMockTimestamp(500, 0),
    };

    const ev = createMockEvent({
      uid: listenerId1,
      isDelete: false,
      updateTime: createMockTimestamp(1000, 0),
      eventId: "evt_ignored_save",
    });

    const result = await aggregateSavedArtifactTx(db, ev.change, ev.context, { nowMs: fixedNowMs });

    expect(result.status).toBe("SUCCESS");
    expect(result.delta).toBe(1);
    expect(result.nextSavedCount).toBe(1);
    expect(result.notificationAction).toBeUndefined();

    // No notification document or group created
    expect(mockFirestoreData[`saved_notification_groups/${groupId}`]).toBeUndefined();
  });

  // 28. Creator opt-out (notificationsEnabled: false) suppression
  it("Scenario 28: Creator with notificationsEnabled: false suppresses notification", async () => {
    mockFirestoreData[`users/${creatorId}/private/settings`].notificationsEnabled = false;

    const ev = createMockEvent({
      uid: listenerId1,
      isDelete: false,
      updateTime: createMockTimestamp(1000, 0),
      eventId: "evt_optout_save",
    });

    const result = await aggregateSavedArtifactTx(db, ev.change, ev.context, { nowMs: fixedNowMs });

    expect(result.status).toBe("SUCCESS");
    expect(result.delta).toBe(1);
    expect(result.nextSavedCount).toBe(1);
    expect(result.notificationAction).toBeUndefined();

    expect(mockFirestoreData[`saved_notification_groups/${groupId}`]).toBeUndefined();
  });

  // 29. Deleted creator suppression
  it("Scenario 29: Deleted creator suppresses notification", async () => {
    mockFirestoreData[`deleted_users/${creatorId}`] = {
      state: "DELETED",
      deletedAt: createMockTimestamp(500, 0),
    };

    const ev = createMockEvent({
      uid: listenerId1,
      isDelete: false,
      updateTime: createMockTimestamp(1000, 0),
      eventId: "evt_deleted_creator_save",
    });

    const result = await aggregateSavedArtifactTx(db, ev.change, ev.context, { nowMs: fixedNowMs });

    expect(result.status).toBe("SUCCESS");
    expect(result.delta).toBe(1);
    expect(result.nextSavedCount).toBe(1);
    expect(result.notificationAction).toBeUndefined();

    expect(mockFirestoreData[`saved_notification_groups/${groupId}`]).toBeUndefined();
  });

  // 30. Ineligible artifact (private) suppresses notification
  it("Scenario 30: Ineligible private artifact suppresses notification", async () => {
    mockFirestoreData[`artifacts/${artifactId}`].isPublic = false;

    const ev = createMockEvent({
      uid: listenerId1,
      isDelete: false,
      updateTime: createMockTimestamp(1000, 0),
      eventId: "evt_private_save",
    });

    const result = await aggregateSavedArtifactTx(db, ev.change, ev.context, { nowMs: fixedNowMs });

    expect(result.status).toBe("SUCCESS");
    expect(result.delta).toBe(1);
    expect(result.nextSavedCount).toBe(1);
    expect(result.notificationAction).toBeUndefined();

    expect(mockFirestoreData[`saved_notification_groups/${groupId}`]).toBeUndefined();
  });

  // 31. Creator ownership changes do not transfer old notifications
  it("Scenario 31: Creator ownership changes do not transfer old notifications", async () => {
    // Save 1 under creator_user_99
    const ev1 = createMockEvent({
      uid: listenerId1,
      isDelete: false,
      updateTime: createMockTimestamp(1000, 0),
      eventId: "evt_save_c1",
    });
    await aggregateSavedArtifactTx(db, ev1.change, ev1.context, { nowMs: fixedNowMs });

    const c1Notif = mockFirestoreData[`notifications/saved_notif_${groupId}_gen1`];
    expect(c1Notif.userId).toBe(creatorId);

    // Ownership transfers to new creator
    const newCreatorId = "creator_user_88";
    mockFirestoreData[`artifacts/${artifactId}`].userId = newCreatorId;
    mockFirestoreData[`users/${newCreatorId}/private/settings`] = { notificationsEnabled: true };

    const newGroupId = hashNotificationGroupKey(newCreatorId, artifactId);

    // Save 2 from listener 2 under new creator
    const ev2 = createMockEvent({
      uid: listenerId2,
      isDelete: false,
      updateTime: createMockTimestamp(2000, 0),
      eventId: "evt_save_c2",
    });
    const result2 = await aggregateSavedArtifactTx(db, ev2.change, ev2.context, { nowMs: fixedNowMs });

    expect(result2.status).toBe("SUCCESS");
    expect(result2.nextSavedCount).toBe(2);

    // New creator receives brand new group and notification
    const newGroupDoc = mockFirestoreData[`saved_notification_groups/${newGroupId}`];
    expect(newGroupDoc).toBeDefined();
    expect(newGroupDoc.creatorId).toBe(newCreatorId);
    expect(newGroupDoc.generation).toBe(1);

    const newNotifDoc = mockFirestoreData[`notifications/saved_notif_${newGroupId}_gen1`];
    expect(newNotifDoc).toBeDefined();
    expect(newNotifDoc.userId).toBe(newCreatorId);
    expect(newNotifDoc.count).toBe(1);

    // Old creator's notification document was NEVER modified or reassigned!
    expect(c1Notif.userId).toBe(creatorId);
    expect(c1Notif.count).toBe(1);
  });
});

