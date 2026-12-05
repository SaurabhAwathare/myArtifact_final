import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import {
  aggregatePlayEventTx,
  recoverQuarantinedPlayEvent,
} from "../play_aggregation";

describe("Milestone 2: Transaction, Idempotency & Counter Aggregation", () => {
  const fixedNowMs = 1700000000000;
  const userId = "listener_1";
  const creatorId = "creator_99";
  const artifactId = "art_100";
  const sessionIdentity = "sess_abc";
  const playId = `play_${userId}_${sessionIdentity}`;

  function createMockTimestamp(ms: number) {
    return {
      toMillis: () => ms,
      seconds: Math.floor(ms / 1000),
      nanoseconds: (ms % 1000) * 1e6,
    };
  }

  function createValidPayload(overrides?: Record<string, unknown>) {
    return {
      playId,
      userId,
      artifactId,
      sessionIdentity,
      playbackDurationMs: 12000,
      clientOccurredAt: createMockTimestamp(fixedNowMs - 5000),
      serverReceivedAt: createMockTimestamp(fixedNowMs),
      ...overrides,
    };
  }

  let mockFirestoreData: Record<string, any>;
  let mockTransactionUpdates: Record<string, any>;
  let mockTransactionSets: Record<string, any>;

  function buildMockDb() {
    mockFirestoreData = {
      [`idempotency_keys/${playId}`]: null,
      [`deleted_users/${userId}`]: null,
      [`artifacts/${artifactId}`]: {
        userId: creatorId,
        status: "ACTIVE",
        qualifiedPlayCount: 5,
        playCount: 100, // historical playCount that must NEVER be touched
      },
    };

    mockTransactionUpdates = {};
    mockTransactionSets = {};

    const mockDb: any = {
      collection: (colName: string) => ({
        doc: (docId: string) => {
          const path = `${colName}/${docId}`;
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
              mockFirestoreData[path] = options?.merge ?
                { ...(mockFirestoreData[path] || {}), ...data } :
                data;
              mockTransactionSets[path] = data;
            }),
            update: jest.fn(async (data: any) => {
              mockFirestoreData[path] = { ...(mockFirestoreData[path] || {}), ...data };
              mockTransactionUpdates[path] = data;
            }),
          };
        },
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
            mockFirestoreData[ref.path] = options?.merge ?
              { ...(mockFirestoreData[ref.path] || {}), ...data } :
              data;
            mockTransactionSets[ref.path] = data;
          }),
          update: jest.fn((ref: any, data: any) => {
            const current = mockFirestoreData[ref.path] || {};
            const applied = { ...data };
            for (const [k, v] of Object.entries(applied)) {
              if (v && typeof v === "object" && "operand" in (v as any)) {
                applied[k] = (typeof current[k] === "number" ? current[k] : 0) + (v as any).operand;
              }
            }
            mockFirestoreData[ref.path] = { ...current, ...applied };
            mockTransactionUpdates[ref.path] = data;
          }),
        };
        return await txCallback(tx);
      }),
    };

    return mockDb;
  }

  let db: any;

  beforeEach(() => {
    db = buildMockDb();
  });

  it("successfully aggregates first valid play event and increments ONLY qualifiedPlayCount", async () => {
    const payload = createValidPayload();
    const outcome = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });

    expect(outcome.status).toBe("SUCCESS");
    expect(outcome.playId).toBe(playId);
    expect(outcome.artifactId).toBe(artifactId);

    // Verify artifact update: ONLY qualifiedPlayCount incremented
    const artUpdate = mockTransactionUpdates[`artifacts/${artifactId}`];
    expect(artUpdate).toBeDefined();
    expect(artUpdate.qualifiedPlayCount).toBeDefined();
    expect(artUpdate.playCount).toBeUndefined(); // Historical playCount untouched!

    // Verify idempotency record written with status SUCCESS and 60-day expiry
    const idemSet = mockTransactionSets[`idempotency_keys/${playId}`];
    expect(idemSet).toBeDefined();
    expect(idemSet.status).toBe("SUCCESS");
    expect(idemSet.userId).toBe(userId);
    expect(idemSet.artifactId).toBe(artifactId);
    expect(idemSet.sessionIdentity).toBe(sessionIdentity);
    expect(idemSet.expiresAt.toMillis()).toBe(fixedNowMs + 60 * 24 * 60 * 60 * 1000);
  });

  it("handles duplicate delivery idempotently without incrementing counter again", async () => {
    const payload = createValidPayload();

    // First execution
    const firstOutcome = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
    expect(firstOutcome.status).toBe("SUCCESS");

    // Second execution (duplicate redelivery)
    const secondOutcome = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
    expect(secondOutcome.status).toBe("ALREADY_PROCESSED");

    // Idempotency record remains SUCCESS
    expect(mockFirestoreData[`idempotency_keys/${playId}`].status).toBe("SUCCESS");
  });

  it("supports multiple distinct sessions on the same Artifact with independent increments", async () => {
    const session1Id = "sess_1";
    const play1Id = `play_${userId}_${session1Id}`;
    const payload1 = createValidPayload({ playId: play1Id, sessionIdentity: session1Id });

    const session2Id = "sess_2";
    const play2Id = `play_${userId}_${session2Id}`;
    const payload2 = createValidPayload({ playId: play2Id, sessionIdentity: session2Id });

    const outcome1 = await aggregatePlayEventTx(db, payload1, play1Id, { nowMs: fixedNowMs });
    expect(outcome1.status).toBe("SUCCESS");

    const outcome2 = await aggregatePlayEventTx(db, payload2, play2Id, { nowMs: fixedNowMs });
    expect(outcome2.status).toBe("SUCCESS");

    expect(mockFirestoreData[`idempotency_keys/${play1Id}`].status).toBe("SUCCESS");
    expect(mockFirestoreData[`idempotency_keys/${play2Id}`].status).toBe("SUCCESS");
  });

  it("rejects when Artifact does not exist and writes durable rejection", async () => {
    mockFirestoreData[`artifacts/${artifactId}`] = null;
    const payload = createValidPayload();

    const outcome = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
    expect(outcome.status).toBe("REJECTED");
    expect(outcome.reason).toBe("ARTIFACT_NOT_FOUND");

    const idemSet = mockTransactionSets[`idempotency_keys/${playId}`];
    expect(idemSet.status).toBe("REJECTED");
    expect(idemSet.reason).toBe("ARTIFACT_NOT_FOUND");
    expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
  });

  it("rejects when Artifact is DELETED", async () => {
    mockFirestoreData[`artifacts/${artifactId}`].status = "DELETED";
    const payload = createValidPayload();

    const outcome = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
    expect(outcome.status).toBe("REJECTED");
    expect(outcome.reason).toBe("ARTIFACT_DELETED");
    expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
  });

  it("excludes creator self-listening and records rejection", async () => {
    // Creator listens to their own artifact
    mockFirestoreData[`artifacts/${artifactId}`].userId = userId;
    const payload = createValidPayload();

    const outcome = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
    expect(outcome.status).toBe("REJECTED");
    expect(outcome.reason).toBe("CREATOR_SELF_PLAY");

    const idemSet = mockTransactionSets[`idempotency_keys/${playId}`];
    expect(idemSet.status).toBe("REJECTED");
    expect(idemSet.reason).toBe("CREATOR_SELF_PLAY");
    expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
  });

  it("rejects when user tombstone is PENDING_DELETION", async () => {
    mockFirestoreData[`deleted_users/${userId}`] = {
      state: "PENDING_DELETION",
      requestedAt: createMockTimestamp(fixedNowMs - 1000),
    };
    const payload = createValidPayload();

    const outcome = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
    expect(outcome.status).toBe("REJECTED");
    expect(outcome.reason).toBe("USER_PENDING_DELETION");
    expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
  });

  it("rejects when user tombstone is DELETED", async () => {
    mockFirestoreData[`deleted_users/${userId}`] = {
      state: "DELETED",
      completedAt: createMockTimestamp(fixedNowMs - 5000),
    };
    const payload = createValidPayload();

    const outcome = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
    expect(outcome.status).toBe("REJECTED");
    expect(outcome.reason).toBe("USER_DELETED");
    expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
  });

  it("fails closed on unknown or malformed tombstone state", async () => {
    mockFirestoreData[`deleted_users/${userId}`] = {
      state: "UNKNOWN_UNEXPECTED_STATE",
    };
    const payload = createValidPayload();

    const outcome = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
    expect(outcome.status).toBe("REJECTED");
    expect(outcome.reason).toBe("UNKNOWN_TOMBSTONE_STATE");
    expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
  });

  it("quarantines event when qualifiedPlayCount is corrupted (negative number)", async () => {
    mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount = -5;
    const payload = createValidPayload();

    const outcome = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
    expect(outcome.status).toBe("QUARANTINED");
    expect(outcome.reason).toBe("INVALID_QUALIFIED_COUNTER");

    const idemSet = mockTransactionSets[`idempotency_keys/${playId}`];
    expect(idemSet.status).toBe("QUARANTINED");
    expect(idemSet.diagnostic.rawValue).toBe(-5);
    expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
  });

  it("quarantines event when qualifiedPlayCount is corrupted (fractional / float)", async () => {
    mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount = 3.14159;
    const payload = createValidPayload();

    const outcome = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
    expect(outcome.status).toBe("QUARANTINED");
    expect(outcome.reason).toBe("INVALID_QUALIFIED_COUNTER");
    expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
  });

  it("quarantines event when qualifiedPlayCount is corrupted (string)", async () => {
    mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount = "invalid_string_count";
    const payload = createValidPayload();

    const outcome = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
    expect(outcome.status).toBe("QUARANTINED");
    expect(outcome.reason).toBe("INVALID_QUALIFIED_COUNTER");
  });

  it("quarantines event when counter is at MAX_SAFE_INTEGER boundary before increment", async () => {
    mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount = Number.MAX_SAFE_INTEGER;
    const payload = createValidPayload();

    const outcome = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
    expect(outcome.status).toBe("QUARANTINED");
    expect(outcome.reason).toBe("COUNTER_MAX_SAFE_INTEGER");

    const idemSet = mockTransactionSets[`idempotency_keys/${playId}`];
    expect(idemSet.status).toBe("QUARANTINED");
    expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
  });

  it("handles legacy artifact with missing qualifiedPlayCount (defaults to 0 on increment)", async () => {
    delete mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount;
    const payload = createValidPayload();

    const outcome = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
    expect(outcome.status).toBe("SUCCESS");
    expect(mockTransactionUpdates[`artifacts/${artifactId}`].qualifiedPlayCount).toBeDefined();
  });

  describe("Quarantine Recovery (Stage G)", () => {
    const operatorUid = "admin_sec_ops";

    beforeEach(() => {
      // Put document in QUARANTINED state
      mockFirestoreData[`idempotency_keys/${playId}`] = {
        status: "QUARANTINED",
        reason: "INVALID_QUALIFIED_COUNTER",
        userId,
        artifactId,
        sessionIdentity,
      };
      mockFirestoreData[`artifact_plays/${playId}`] = createValidPayload();
    });

    it("prevents recovery if counter is still corrupted", async () => {
      mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount = -1;

      await expect(
        recoverQuarantinedPlayEvent(db, playId, {
          operatorUid,
          nowMs: fixedNowMs,
        })
      ).rejects.toThrow("Artifact counter is still invalid or exhausted");
    });

    it("prevents recovery if repaired counter does not match expected value", async () => {
      mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount = 10;

      await expect(
        recoverQuarantinedPlayEvent(db, playId, {
          operatorUid,
          expectedRepairedCounter: 15,
          nowMs: fixedNowMs,
        })
      ).rejects.toThrow("does not match expected repaired value");
    });

    it("dry-run returns eligibility without mutating documents", async () => {
      mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount = 10;

      const outcome = await recoverQuarantinedPlayEvent(db, playId, {
        operatorUid,
        expectedRepairedCounter: 10,
        dryRun: true,
        nowMs: fixedNowMs,
      });

      expect(outcome.status).toBe("QUARANTINED");
      expect(outcome.reason).toBe("DRY_RUN_ELIGIBLE_FOR_RECOVERY");
      expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
    });

    it("successfully recovers quarantined event atomically after valid repair", async () => {
      // Counter was repaired by operator to 10
      mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount = 10;

      const outcome = await recoverQuarantinedPlayEvent(db, playId, {
        operatorUid,
        expectedRepairedCounter: 10,
        nowMs: fixedNowMs,
      });

      expect(outcome.status).toBe("SUCCESS");
      expect(outcome.reason).toBe("RECOVERED_FROM_QUARANTINE");

      // Counter incremented atomically
      expect(mockTransactionUpdates[`artifacts/${artifactId}`].qualifiedPlayCount).toBeDefined();

      // Idempotency status transitioned to SUCCESS with audit metadata
      const updatedIdem = mockTransactionUpdates[`idempotency_keys/${playId}`];
      expect(updatedIdem.status).toBe("SUCCESS");
      expect(updatedIdem.recoveredBy).toBe(operatorUid);
      expect(updatedIdem.previousStatus).toBe("QUARANTINED");
    });

    // --- Correction 3: Authoritative Event Revalidation Tests ---
    it("aborts recovery when quarantined event payload is malformed (extra fields)", async () => {
      mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount = 10;
      mockFirestoreData[`artifact_plays/${playId}`] = {
        ...createValidPayload(),
        unauthorizedExtraField: "injected",
      };

      await expect(
        recoverQuarantinedPlayEvent(db, playId, {
          operatorUid,
          expectedRepairedCounter: 10,
          nowMs: fixedNowMs,
        })
      ).rejects.toThrow("EXACT_FIELD_SET_VIOLATION");
      expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
    });

    it("aborts recovery when quarantined event is missing required fields", async () => {
      mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount = 10;
      const invalidPayload: any = createValidPayload();
      delete invalidPayload.playbackDurationMs;
      invalidPayload.unexpectedField = 12345; // 7 fields total, but playbackDurationMs missing
      mockFirestoreData[`artifact_plays/${playId}`] = invalidPayload;

      await expect(
        recoverQuarantinedPlayEvent(db, playId, {
          operatorUid,
          expectedRepairedCounter: 10,
          nowMs: fixedNowMs,
        })
      ).rejects.toThrow("MISSING_REQUIRED_FIELD");
      expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
    });

    it("aborts recovery when deterministic playId does not match userId and session", async () => {
      mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount = 10;
      mockFirestoreData[`artifact_plays/${playId}`] = createValidPayload({
        sessionIdentity: "tampered_session", // playId is play_listener_1_sess_abc
      });

      await expect(
        recoverQuarantinedPlayEvent(db, playId, {
          operatorUid,
          expectedRepairedCounter: 10,
          nowMs: fixedNowMs,
        })
      ).rejects.toThrow("NON_DETERMINISTIC_PLAY_ID");
      expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
    });

    it("aborts recovery when playback duration is below 10,000ms threshold", async () => {
      mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount = 10;
      mockFirestoreData[`artifact_plays/${playId}`] = createValidPayload({
        playbackDurationMs: 9999,
      });

      await expect(
        recoverQuarantinedPlayEvent(db, playId, {
          operatorUid,
          expectedRepairedCounter: 10,
          nowMs: fixedNowMs,
        })
      ).rejects.toThrow("INVALID_PLAYBACK_DURATION");
      expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
    });

    it("aborts recovery when event is older than 30-day offline window", async () => {
      mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount = 10;
      const thirtyOneDaysAgo = fixedNowMs - (31 * 24 * 60 * 60 * 1000);
      mockFirestoreData[`artifact_plays/${playId}`] = createValidPayload({
        clientOccurredAt: createMockTimestamp(thirtyOneDaysAgo),
        serverReceivedAt: createMockTimestamp(thirtyOneDaysAgo),
      });

      await expect(
        recoverQuarantinedPlayEvent(db, playId, {
          operatorUid,
          expectedRepairedCounter: 10,
          nowMs: fixedNowMs,
        })
      ).rejects.toThrow("SERVER_RECEIVED_STALE");
      expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
    });

    it("aborts recovery when timestamp has future clock skew exceeding 5 minutes", async () => {
      mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount = 10;
      const sixMinutesInFuture = fixedNowMs + (6 * 60 * 1000);
      mockFirestoreData[`artifact_plays/${playId}`] = createValidPayload({
        serverReceivedAt: createMockTimestamp(sixMinutesInFuture),
      });

      await expect(
        recoverQuarantinedPlayEvent(db, playId, {
          operatorUid,
          expectedRepairedCounter: 10,
          nowMs: fixedNowMs,
        })
      ).rejects.toThrow("SERVER_RECEIVED_IN_FUTURE");
      expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
    });

    it("aborts recovery when user is deleted or pending deletion", async () => {
      mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount = 10;
      mockFirestoreData[`deleted_users/${userId}`] = {
        state: "PENDING_DELETION",
      };

      await expect(
        recoverQuarantinedPlayEvent(db, playId, {
          operatorUid,
          expectedRepairedCounter: 10,
          nowMs: fixedNowMs,
        })
      ).rejects.toThrow("pending deletion");
      expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
    });

    it("aborts recovery if repaired counter is exhausted (MAX_SAFE_INTEGER)", async () => {
      mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount = Number.MAX_SAFE_INTEGER;

      await expect(
        recoverQuarantinedPlayEvent(db, playId, {
          operatorUid,
          nowMs: fixedNowMs,
        })
      ).rejects.toThrow("Artifact counter is still invalid or exhausted");
      expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
    });

    it("aborts subsequent concurrent recovery attempt when idempotency is no longer QUARANTINED", async () => {
      mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount = 10;

      // First recovery succeeds
      const outcome = await recoverQuarantinedPlayEvent(db, playId, {
        operatorUid,
        expectedRepairedCounter: 10,
        nowMs: fixedNowMs,
      });
      expect(outcome.status).toBe("SUCCESS");

      // Second recovery attempt fails because status is now SUCCESS
      await expect(
        recoverQuarantinedPlayEvent(db, playId, {
          operatorUid,
          expectedRepairedCounter: 11,
          nowMs: fixedNowMs,
        })
      ).rejects.toThrow("Only QUARANTINED events can be recovered");
    });

    it("aborts recovery if event payload is changed between preflight and transaction", async () => {
      mockFirestoreData[`artifacts/${artifactId}`].qualifiedPlayCount = 10;
      const validPayload = createValidPayload();
      mockFirestoreData[`artifact_plays/${playId}`] = validPayload;

      // Custom db where doc().get() returns valid payload (preflight passes),
      // but inside runTransaction, tx.get(playDocRef) returns a modified/tampered payload
      const tamperedDb: any = {
        ...db,
        runTransaction: jest.fn(async (cb: (tx: any) => Promise<any>) => {
          const tx = {
            get: jest.fn(async (ref: any) => {
              if (ref.path === `artifact_plays/${playId}`) {
                return {
                  exists: true,
                  data: () => ({
                    ...validPayload,
                    playbackDurationMs: 4000, // tampered inside tx: below 10s!
                  }),
                  id: playId,
                  ref,
                };
              }
              const data = mockFirestoreData[ref.path];
              return {
                exists: data !== null && data !== undefined,
                data: () => data,
                id: ref.id,
                ref,
              };
            }),
            update: jest.fn((ref: any, data: any) => {
              mockTransactionUpdates[ref.path] = data;
            }),
          };
          return await cb(tx);
        }),
      };

      await expect(
        recoverQuarantinedPlayEvent(tamperedDb, playId, {
          operatorUid,
          expectedRepairedCounter: 10,
          nowMs: fixedNowMs,
        })
      ).rejects.toThrow("INVALID_PLAYBACK_DURATION");

      expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined();
    });
  });

  describe("Idempotency Status Validation & Fail-Closed Handling (Correction 1)", () => {
    it("fails closed when existing idempotency doc has missing status property", async () => {
      mockFirestoreData[`idempotency_keys/${playId}`] = {
        userId,
        artifactId,
        sessionIdentity,
        // status is undefined / missing
      };
      const payload = createValidPayload();

      const outcome = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
      expect(outcome.status).toBe("REJECTED");
      expect(outcome.reason).toBe("UNKNOWN_IDEMPOTENCY_STATE");
      expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined(); // NO counter increment
      expect(mockFirestoreData[`idempotency_keys/${playId}`].status).toBe("REJECTED");
      expect(mockFirestoreData[`idempotency_keys/${playId}`].reason).toBe("UNKNOWN_IDEMPOTENCY_STATE");
      expect(mockFirestoreData[`idempotency_keys/${playId}`].originalMalformedState.rawStatus).toBe("missing");
    });

    it("fails closed when existing idempotency doc has null status", async () => {
      mockFirestoreData[`idempotency_keys/${playId}`] = {
        status: null,
        userId,
        artifactId,
      };
      const payload = createValidPayload();

      const outcome = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
      expect(outcome.status).toBe("REJECTED");
      expect(outcome.reason).toBe("UNKNOWN_IDEMPOTENCY_STATE");
      expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined(); // NO counter increment
      expect(mockFirestoreData[`idempotency_keys/${playId}`].status).toBe("REJECTED");
      expect(mockFirestoreData[`idempotency_keys/${playId}`].originalMalformedState.rawStatus).toBeNull();
    });

    it("fails closed when existing idempotency doc has unknown string status", async () => {
      mockFirestoreData[`idempotency_keys/${playId}`] = {
        status: "UNRECOGNIZED_LEGACY_STATUS",
        userId,
        artifactId,
      };
      const payload = createValidPayload();

      const outcome = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
      expect(outcome.status).toBe("REJECTED");
      expect(outcome.reason).toBe("UNKNOWN_IDEMPOTENCY_STATE");
      expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined(); // NO counter increment
      expect(mockFirestoreData[`idempotency_keys/${playId}`].status).toBe("REJECTED");
      expect(mockFirestoreData[`idempotency_keys/${playId}`].originalMalformedState.rawStatus).toBe("UNRECOGNIZED_LEGACY_STATUS");
    });

    it("fails closed when existing idempotency doc has malformed status type (number / object)", async () => {
      mockFirestoreData[`idempotency_keys/${playId}`] = {
        status: 42,
        customDiagnostic: "preserved_data",
      };
      const payload = createValidPayload();

      const outcome = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
      expect(outcome.status).toBe("REJECTED");
      expect(outcome.reason).toBe("UNKNOWN_IDEMPOTENCY_STATE");
      expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined(); // NO counter increment
      // Verifies original diagnostic information is preserved and not overwritten blindly
      expect(mockFirestoreData[`idempotency_keys/${playId}`].status).toBe("REJECTED");
      expect(mockFirestoreData[`idempotency_keys/${playId}`].customDiagnostic).toBe("preserved_data");
      expect(mockFirestoreData[`idempotency_keys/${playId}`].originalMalformedState.rawStatusType).toBe("number");
    });

    it("handles concurrent execution involving a malformed idempotency record safely", async () => {
      mockFirestoreData[`idempotency_keys/${playId}`] = {
        status: "CORRUPTED_STATUS",
        initialNote: "corrupt_1",
      };
      const payload = createValidPayload();

      // First execution marks it REJECTED with UNKNOWN_IDEMPOTENCY_STATE
      const outcome1 = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
      expect(outcome1.status).toBe("REJECTED");
      expect(outcome1.reason).toBe("UNKNOWN_IDEMPOTENCY_STATE");

      // Second concurrent/subsequent execution sees REJECTED and remains terminal without incrementing
      const outcome2 = await aggregatePlayEventTx(db, payload, playId, { nowMs: fixedNowMs });
      expect(outcome2.status).toBe("REJECTED");
      expect(outcome2.reason).toBe("UNKNOWN_IDEMPOTENCY_STATE");

      expect(mockTransactionUpdates[`artifacts/${artifactId}`]).toBeUndefined(); // Zero increments
      expect(mockFirestoreData[`idempotency_keys/${playId}`].initialNote).toBe("corrupt_1");
    });
  });
});
