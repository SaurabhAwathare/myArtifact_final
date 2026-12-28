import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import {
  reconcileLegacyPoisonedPlayEventTx,
  runLegacyPoisonedPlayRemediationScanner,
  inspectLegacyIdempotencySignature,
  isHistoricalLegacyPlayEvent,
  MIN_SETTLEMENT_QUIESCENCE_MS,
  PRODUCTION_PROJECT_ID,
} from "../play_legacy_remediation";
import { IDEMPOTENCY_EXPIRY_MS } from "../play_aggregation";

describe("Phase 2.18.2C.3.3: Dedicated Legacy Poisoned Play Event Remediation", () => {
  const fixedNowMs = 1764036000000; // Reference server time
  const creatorId = "creator_production_1";

  function createMockTimestamp(ms: number) {
    return {
      toMillis: () => ms,
      seconds: Math.floor(ms / 1000),
      nanoseconds: (ms % 1000) * 1e6,
    };
  }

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
    timestamp: createMockTimestamp(fixedNowMs - 48 * 3600 * 1000),
  };

  function createModernPlayPayload(fixture: (typeof PROD_POISONED_FIXTURES)[0], overrides?: Record<string, unknown>) {
    return {
      playId: fixture.playId,
      userId: fixture.userId,
      artifactId: fixture.artifactId,
      sessionIdentity: fixture.sessionIdentity,
      playbackDurationMs: fixture.duration,
      clientOccurredAt: createMockTimestamp(fixedNowMs - 20000),
      serverReceivedAt: createMockTimestamp(fixedNowMs - 10000),
      ...overrides,
    };
  }

  function createLegacyIdempotencyRecord(overrides?: Record<string, unknown>) {
    return {
      status: "SUCCESS",
      startedAt: createMockTimestamp(fixedNowMs - 9000),
      completedAt: createMockTimestamp(fixedNowMs - 8000),
      result: null,
      ...overrides,
    };
  }

  let mockFirestoreData: Record<string, any>;
  let mockTransactionUpdates: Record<string, any>;
  let mockTransactionSets: Record<string, any>;

  function buildMockDb() {
    mockFirestoreData = {};
    mockTransactionUpdates = {};
    mockTransactionSets = {};

    const mockDb: any = {
      collection: (colName: string) => {
        let limitCount: number | null = null;
        let afterDoc: any = null;

        const colObj: any = {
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
                  ref: { path, id: docId },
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
          where: jest.fn().mockReturnThis(),
          orderBy: jest.fn().mockReturnThis(),
          limit: jest.fn((n: number) => {
            limitCount = n;
            return colObj;
          }),
          startAfter: jest.fn((doc: any) => {
            afterDoc = doc;
            return colObj;
          }),
          get: jest.fn(async () => {
            // Find all docs under this collection
            const prefix = `${colName}/`;
            const docPaths = Object.keys(mockFirestoreData)
              .filter((k) => k.startsWith(prefix) && mockFirestoreData[k] !== null && mockFirestoreData[k] !== undefined)
              .sort();

            let docs = docPaths.map((p) => {
              const id = p.substring(prefix.length);
              return {
                id,
                data: () => mockFirestoreData[p],
              };
            });

            if (afterDoc) {
              const idx = docs.findIndex((d) => d.id === afterDoc.id);
              if (idx >= 0) {
                docs = docs.slice(idx + 1);
              }
            }

            if (limitCount !== null) {
              docs = docs.slice(0, limitCount);
            }

            return {
              empty: docs.length === 0,
              docs,
            };
          }),
        };

        return colObj;
      },

      runTransaction: jest.fn(async (txCallback: (tx: any) => Promise<any>) => {
        let hasWritten = false;
        const tx = {
          get: jest.fn(async (ref: any) => {
            if (hasWritten) {
              throw new Error("Firestore transactions require all reads to precede all writes.");
            }
            const data = mockFirestoreData[ref.path];
            return {
              exists: data !== null && data !== undefined,
              data: () => data,
              id: ref.id,
              ref,
            };
          }),
          set: jest.fn((ref: any, data: any, options?: any) => {
            hasWritten = true;
            mockFirestoreData[ref.path] = options?.merge ?
              { ...(mockFirestoreData[ref.path] || {}), ...data } :
              data;
            mockTransactionSets[ref.path] = data;
          }),
          update: jest.fn((ref: any, data: any) => {
            hasWritten = true;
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

  describe("Unit: Idempotency Signature & Historical Play Validator", () => {
    it("recognizes confirmed legacy idempotency signature", () => {
      const legacyRecord = createLegacyIdempotencyRecord();
      const result = inspectLegacyIdempotencySignature(legacyRecord);

      expect(result.isAlreadyReconciled).toBe(false);
      expect(result.isNormalSuccess).toBe(false);
      expect(result.isAmbiguous).toBe(false);
    });

    it("recognizes already reconciled idempotency record", () => {
      const reconciledRecord = {
        ...createLegacyIdempotencyRecord(),
        recoveredFromLegacy: true,
      };
      const result = inspectLegacyIdempotencySignature(reconciledRecord);

      expect(result.isAlreadyReconciled).toBe(true);
      expect(result.isNormalSuccess).toBe(false);
      expect(result.isAmbiguous).toBe(false);
    });

    it("recognizes modern normal aggregation success record", () => {
      const modernRecord = {
        status: "SUCCESS",
        userId: "user_123",
        artifactId: "art_456",
        sessionIdentity: "sess_789",
        expiresAt: createMockTimestamp(fixedNowMs + IDEMPOTENCY_EXPIRY_MS),
      };
      const result = inspectLegacyIdempotencySignature(modernRecord);

      expect(result.isNormalSuccess).toBe(true);
      expect(result.isAlreadyReconciled).toBe(false);
      expect(result.isAmbiguous).toBe(false);
    });

    it("identifies ambiguous idempotency record when metadata is conflicting or incomplete", () => {
      // Missing startedAt
      const missingStartedAt = {
        status: "SUCCESS",
        completedAt: createMockTimestamp(fixedNowMs),
        result: null,
      };
      expect(inspectLegacyIdempotencySignature(missingStartedAt).isAmbiguous).toBe(true);

      // Has userId but lacks expiresAt
      const partialModern = {
        status: "SUCCESS",
        userId: "user_1",
        startedAt: createMockTimestamp(fixedNowMs),
        completedAt: createMockTimestamp(fixedNowMs),
      };
      expect(inspectLegacyIdempotencySignature(partialModern).isAmbiguous).toBe(true);
    });

    it("correctly classifies historical 3-field event", () => {
      expect(isHistoricalLegacyPlayEvent(PROD_HISTORICAL_FIXTURE)).toBe(true);
      expect(isHistoricalLegacyPlayEvent(createModernPlayPayload(PROD_POISONED_FIXTURES[0]))).toBe(false);
    });
  });

  describe("Authoritative Regression Fixtures (All 8 Known Poisoned Events)", () => {
    beforeEach(() => {
      // Populate mock DB with production state:
      // Artifact 1: playCount=6, qualifiedPlayCount=undefined
      mockFirestoreData["artifacts/4659f845-3e09-410c-92bd-91537523d59a"] = {
        userId: creatorId,
        status: "ACTIVE",
        playCount: 6,
        qualifiedPlayCount: undefined,
      };
      // Artifact 2: playCount=1, qualifiedPlayCount=undefined
      mockFirestoreData["artifacts/7c9bfa97-ffe1-4802-8c84-7e6b91f40c5b"] = {
        userId: creatorId,
        status: "ACTIVE",
        playCount: 1,
        qualifiedPlayCount: undefined,
      };
      // Artifact 3: playCount=1, qualifiedPlayCount=undefined
      mockFirestoreData["artifacts/8da74876-75d8-4f64-94fc-090c2c407260"] = {
        userId: creatorId,
        status: "ACTIVE",
        playCount: 1,
        qualifiedPlayCount: undefined,
      };

      // Populate all 8 events and legacy idempotency records
      for (const fix of PROD_POISONED_FIXTURES) {
        mockFirestoreData[`artifact_plays/${fix.playId}`] = createModernPlayPayload(fix);
        mockFirestoreData[`idempotency_keys/${fix.playId}`] = createLegacyIdempotencyRecord();
      }
    });

    it("dry-run reports all 8 events as CONFIRMED_LEGACY_POISONED without modifying any documents", async () => {
      for (const fix of PROD_POISONED_FIXTURES) {
        const outcome = await reconcileLegacyPoisonedPlayEventTx(db, fix.playId, {
          dryRun: true,
          nowMs: fixedNowMs,
        });

        expect(outcome.classification).toBe("CONFIRMED_LEGACY_POISONED");
        expect(outcome.eligible).toBe(true);
        expect(outcome.wouldRecover).toBe(true);
        expect(outcome.recovered).toBe(false);
      }

      // Assert ZERO mutations were performed in dryRun mode
      expect(Object.keys(mockTransactionUpdates).length).toBe(0);
      expect(Object.keys(mockTransactionSets).length).toBe(0);

      // Counters remain completely untouched
      expect(mockFirestoreData["artifacts/4659f845-3e09-410c-92bd-91537523d59a"].playCount).toBe(6);
      expect(mockFirestoreData["artifacts/4659f845-3e09-410c-92bd-91537523d59a"].qualifiedPlayCount).toBeUndefined();
    });

    it("live recovery atomically remediates all 8 events, setting qualifiedPlayCount to 6, 1, 1 and preserving playCount", async () => {
      for (const fix of PROD_POISONED_FIXTURES) {
        const outcome = await reconcileLegacyPoisonedPlayEventTx(db, fix.playId, {
          dryRun: false,
          nowMs: fixedNowMs,
        });

        expect(outcome.classification).toBe("CONFIRMED_LEGACY_POISONED");
        expect(outcome.eligible).toBe(true);
        expect(outcome.recovered).toBe(true);
        expect(outcome.reason).toBe("REMEDIATED_SUCCESS");
      }

      // Assert exact final counters for all 3 artifacts:
      // Artifact 1 (targeted by 6 events): qualifiedPlayCount = 6, playCount = 6 (UNTOUCHED)
      const art1 = mockFirestoreData["artifacts/4659f845-3e09-410c-92bd-91537523d59a"];
      expect(art1.qualifiedPlayCount).toBe(6);
      expect(art1.playCount).toBe(6);

      // Artifact 2 (targeted by 1 event): qualifiedPlayCount = 1, playCount = 1 (UNTOUCHED)
      const art2 = mockFirestoreData["artifacts/7c9bfa97-ffe1-4802-8c84-7e6b91f40c5b"];
      expect(art2.qualifiedPlayCount).toBe(1);
      expect(art2.playCount).toBe(1);

      // Artifact 3 (targeted by 1 event): qualifiedPlayCount = 1, playCount = 1 (UNTOUCHED)
      const art3 = mockFirestoreData["artifacts/8da74876-75d8-4f64-94fc-090c2c407260"];
      expect(art3.qualifiedPlayCount).toBe(1);
      expect(art3.playCount).toBe(1);

      // Assert all 8 idempotency keys are properly upgraded
      for (const fix of PROD_POISONED_FIXTURES) {
        const idem = mockFirestoreData[`idempotency_keys/${fix.playId}`];
        expect(idem.status).toBe("SUCCESS");
        expect(idem.recoveredFromLegacy).toBe(true);
        expect(idem.userId).toBe(fix.userId);
        expect(idem.artifactId).toBe(fix.artifactId);
        expect(idem.sessionIdentity).toBe(fix.sessionIdentity);
        expect(idem.expiresAt).toBeDefined();
        expect(idem.remediatedAt).toBeDefined();
      }
    });

    it("repeated recovery of remediated events returns ALREADY_RECONCILED without changing either counter", async () => {
      // 1. Run live recovery first time
      await reconcileLegacyPoisonedPlayEventTx(db, PROD_POISONED_FIXTURES[0].playId, {
        dryRun: false,
        nowMs: fixedNowMs,
      });

      const art1Before = { ...mockFirestoreData["artifacts/4659f845-3e09-410c-92bd-91537523d59a"] };
      expect(art1Before.qualifiedPlayCount).toBe(1);
      expect(art1Before.playCount).toBe(6);

      // 2. Re-run recovery for the same event
      const outcome2 = await reconcileLegacyPoisonedPlayEventTx(db, PROD_POISONED_FIXTURES[0].playId, {
        dryRun: false,
        nowMs: fixedNowMs,
      });

      expect(outcome2.classification).toBe("ALREADY_RECONCILED");
      expect(outcome2.eligible).toBe(false);
      expect(outcome2.recovered).toBe(false);

      // Counters MUST be strictly identical
      const art1After = mockFirestoreData["artifacts/4659f845-3e09-410c-92bd-91537523d59a"];
      expect(art1After.qualifiedPlayCount).toBe(1);
      expect(art1After.playCount).toBe(6);
    });
  });

  describe("Preservation of Legitimate Historical Event", () => {
    beforeEach(() => {
      mockFirestoreData[`artifact_plays/${PROD_HISTORICAL_FIXTURE.playId}`] = PROD_HISTORICAL_FIXTURE;
      mockFirestoreData[`idempotency_keys/${PROD_HISTORICAL_FIXTURE.playId}`] = createLegacyIdempotencyRecord();
      mockFirestoreData[`artifacts/${PROD_HISTORICAL_FIXTURE.artifactId}`] = {
        userId: creatorId,
        status: "ACTIVE",
        playCount: 1,
        qualifiedPlayCount: undefined,
      };
    });

    it("classifies legitimate historical event as LEGACY_HISTORICAL and leaves all counters completely untouched", async () => {
      const outcome = await reconcileLegacyPoisonedPlayEventTx(db, PROD_HISTORICAL_FIXTURE.playId, {
        dryRun: false,
        nowMs: fixedNowMs,
      });

      expect(outcome.classification).toBe("LEGACY_HISTORICAL");
      expect(outcome.eligible).toBe(false);
      expect(outcome.recovered).toBe(false);

      // Ensure historical artifact is NOT mutated
      const art = mockFirestoreData[`artifacts/${PROD_HISTORICAL_FIXTURE.artifactId}`];
      expect(art.playCount).toBe(1);
      expect(art.qualifiedPlayCount).toBeUndefined();

      // Ensure historical idempotency record is NOT mutated
      const idem = mockFirestoreData[`idempotency_keys/${PROD_HISTORICAL_FIXTURE.playId}`];
      expect(idem.recoveredFromLegacy).toBeUndefined();
      expect(idem.expiresAt).toBeUndefined();
    });
  });

  describe("Interaction with Modern Aggregator & Idempotency States", () => {
    const fixture = PROD_POISONED_FIXTURES[0];

    it("skips event already aggregated by modern aggregator (NORMAL_AGGREGATION_SUCCESS)", async () => {
      mockFirestoreData[`artifact_plays/${fixture.playId}`] = createModernPlayPayload(fixture);
      mockFirestoreData[`idempotency_keys/${fixture.playId}`] = {
        status: "SUCCESS",
        userId: fixture.userId,
        artifactId: fixture.artifactId,
        sessionIdentity: fixture.sessionIdentity,
        expiresAt: createMockTimestamp(fixedNowMs + IDEMPOTENCY_EXPIRY_MS),
      };
      mockFirestoreData[`artifacts/${fixture.artifactId}`] = {
        userId: creatorId,
        status: "ACTIVE",
        playCount: 6,
        qualifiedPlayCount: 1,
      };

      const outcome = await reconcileLegacyPoisonedPlayEventTx(db, fixture.playId, {
        dryRun: false,
        nowMs: fixedNowMs,
      });

      expect(outcome.classification).toBe("NORMAL_AGGREGATION_SUCCESS");
      expect(outcome.eligible).toBe(false);
      expect(outcome.recovered).toBe(false);

      const art = mockFirestoreData[`artifacts/${fixture.artifactId}`];
      expect(art.qualifiedPlayCount).toBe(1);
      expect(art.playCount).toBe(6);
    });

    it("preserves ambiguous or conflicting idempotency records without modification", async () => {
      mockFirestoreData[`artifact_plays/${fixture.playId}`] = createModernPlayPayload(fixture);
      // Ambiguous record: status SUCCESS but missing startedAt/completedAt
      mockFirestoreData[`idempotency_keys/${fixture.playId}`] = {
        status: "SUCCESS",
        customNote: "ambiguous",
      };
      mockFirestoreData[`artifacts/${fixture.artifactId}`] = {
        userId: creatorId,
        status: "ACTIVE",
        playCount: 6,
        qualifiedPlayCount: undefined,
      };

      const outcome = await reconcileLegacyPoisonedPlayEventTx(db, fixture.playId, {
        dryRun: false,
        nowMs: fixedNowMs,
      });

      expect(outcome.classification).toBe("AMBIGUOUS_IDEMPOTENCY");
      expect(outcome.eligible).toBe(false);
      expect(outcome.recovered).toBe(false);

      // Verify idempotency record was NOT touched
      const idem = mockFirestoreData[`idempotency_keys/${fixture.playId}`];
      expect(idem.recoveredFromLegacy).toBeUndefined();
      expect(idem.customNote).toBe("ambiguous");
    });
  });

  describe("Eligibility & Validation Failures", () => {
    const fixture = PROD_POISONED_FIXTURES[0];

    beforeEach(() => {
      mockFirestoreData[`artifact_plays/${fixture.playId}`] = createModernPlayPayload(fixture);
      mockFirestoreData[`idempotency_keys/${fixture.playId}`] = createLegacyIdempotencyRecord();
      mockFirestoreData[`artifacts/${fixture.artifactId}`] = {
        userId: creatorId,
        status: "ACTIVE",
        playCount: 6,
        qualifiedPlayCount: 0,
      };
    });

    it("rejects when user is in deleted_users (PENDING_DELETION or DELETED)", async () => {
      mockFirestoreData[`deleted_users/${fixture.userId}`] = {
        state: "DELETED",
        deletedAt: createMockTimestamp(fixedNowMs - 5000),
      };

      const outcome = await reconcileLegacyPoisonedPlayEventTx(db, fixture.playId, {
        dryRun: false,
        nowMs: fixedNowMs,
      });

      expect(outcome.classification).toBe("INELIGIBLE_USER");
      expect(outcome.reason).toBe("USER_DELETED");
      expect(outcome.recovered).toBe(false);

      expect(mockFirestoreData[`artifacts/${fixture.artifactId}`].qualifiedPlayCount).toBe(0);
    });

    it("rejects creator self-listening", async () => {
      // Set creatorId to match listener userId
      mockFirestoreData[`artifacts/${fixture.artifactId}`].userId = fixture.userId;

      const outcome = await reconcileLegacyPoisonedPlayEventTx(db, fixture.playId, {
        dryRun: false,
        nowMs: fixedNowMs,
      });

      expect(outcome.classification).toBe("INELIGIBLE_USER");
      expect(outcome.reason).toBe("CREATOR_SELF_PLAY");
      expect(outcome.recovered).toBe(false);

      expect(mockFirestoreData[`artifacts/${fixture.artifactId}`].qualifiedPlayCount).toBe(0);
    });

    it("rejects when target Artifact does not exist", async () => {
      delete mockFirestoreData[`artifacts/${fixture.artifactId}`];

      const outcome = await reconcileLegacyPoisonedPlayEventTx(db, fixture.playId, {
        dryRun: false,
        nowMs: fixedNowMs,
      });

      expect(outcome.classification).toBe("MISSING_ARTIFACT");
      expect(outcome.reason).toBe("ARTIFACT_NOT_FOUND");
      expect(outcome.recovered).toBe(false);
    });

    it("rejects when target Artifact status is DELETED", async () => {
      mockFirestoreData[`artifacts/${fixture.artifactId}`].status = "DELETED";

      const outcome = await reconcileLegacyPoisonedPlayEventTx(db, fixture.playId, {
        dryRun: false,
        nowMs: fixedNowMs,
      });

      expect(outcome.classification).toBe("MISSING_ARTIFACT");
      expect(outcome.reason).toBe("ARTIFACT_DELETED");
      expect(outcome.recovered).toBe(false);
    });

    it("rejects and quarantines when counter is corrupted (negative or non-integer)", async () => {
      mockFirestoreData[`artifacts/${fixture.artifactId}`].qualifiedPlayCount = -5;

      const outcome = await reconcileLegacyPoisonedPlayEventTx(db, fixture.playId, {
        dryRun: false,
        nowMs: fixedNowMs,
      });

      expect(outcome.classification).toBe("COUNTER_INTEGRITY_FAILURE");
      expect(outcome.reason).toBe("INVALID_QUALIFIED_COUNTER");
      expect(outcome.recovered).toBe(false);

      expect(mockFirestoreData[`artifacts/${fixture.artifactId}`].qualifiedPlayCount).toBe(-5);
    });

    it("rejects when counter is at MAX_SAFE_INTEGER boundary", async () => {
      mockFirestoreData[`artifacts/${fixture.artifactId}`].qualifiedPlayCount = Number.MAX_SAFE_INTEGER;

      const outcome = await reconcileLegacyPoisonedPlayEventTx(db, fixture.playId, {
        dryRun: false,
        nowMs: fixedNowMs,
      });

      expect(outcome.classification).toBe("COUNTER_INTEGRITY_FAILURE");
      expect(outcome.reason).toBe("COUNTER_MAX_SAFE_INTEGER");
      expect(outcome.recovered).toBe(false);

      expect(mockFirestoreData[`artifacts/${fixture.artifactId}`].qualifiedPlayCount).toBe(Number.MAX_SAFE_INTEGER);
    });

    it("rejects when event payload has playbackDurationMs below 10,000ms threshold", async () => {
      mockFirestoreData[`artifact_plays/${fixture.playId}`] = createModernPlayPayload(fixture, {
        playbackDurationMs: 9999,
      });

      const outcome = await reconcileLegacyPoisonedPlayEventTx(db, fixture.playId, {
        dryRun: false,
        nowMs: fixedNowMs,
      });

      expect(outcome.classification).toBe("INVALID_EVENT");
      expect(outcome.reason).toBe("INVALID_PLAYBACK_DURATION");
      expect(outcome.recovered).toBe(false);

      expect(mockFirestoreData[`artifacts/${fixture.artifactId}`].qualifiedPlayCount).toBe(0);
    });
  });

  describe("Failure, Concurrency & Transactional Rollback Safety", () => {
    const fixture = PROD_POISONED_FIXTURES[0];

    it("rolls back completely if a crash or error occurs before commit", async () => {
      mockFirestoreData[`artifact_plays/${fixture.playId}`] = createModernPlayPayload(fixture);
      mockFirestoreData[`idempotency_keys/${fixture.playId}`] = createLegacyIdempotencyRecord();
      mockFirestoreData[`artifacts/${fixture.artifactId}`] = {
        userId: creatorId,
        status: "ACTIVE",
        playCount: 6,
        qualifiedPlayCount: 0,
      };

      // Force runTransaction to simulate failure
      const crashingDb: any = {
        ...db,
        runTransaction: jest.fn(async () => {
          throw new Error("Simulated network crash before commit");
        }),
      };

      await expect(
        reconcileLegacyPoisonedPlayEventTx(crashingDb, fixture.playId, {
          dryRun: false,
          nowMs: fixedNowMs,
        })
      ).rejects.toThrow("Simulated network crash before commit");

      // Verify no state changes occurred
      expect(mockFirestoreData[`artifacts/${fixture.artifactId}`].qualifiedPlayCount).toBe(0);
      expect(mockFirestoreData[`artifacts/${fixture.artifactId}`].playCount).toBe(6);
      expect(mockFirestoreData[`idempotency_keys/${fixture.playId}`].recoveredFromLegacy).toBeUndefined();
    });

    it("handles concurrent recovery attempts safely without duplicate increments", async () => {
      mockFirestoreData[`artifact_plays/${fixture.playId}`] = createModernPlayPayload(fixture);
      mockFirestoreData[`idempotency_keys/${fixture.playId}`] = createLegacyIdempotencyRecord();
      mockFirestoreData[`artifacts/${fixture.artifactId}`] = {
        userId: creatorId,
        status: "ACTIVE",
        playCount: 6,
        qualifiedPlayCount: 0,
      };

      // Run two consecutive recoveries (simulating serialized transaction resolution)
      const res1 = await reconcileLegacyPoisonedPlayEventTx(db, fixture.playId, { dryRun: false, nowMs: fixedNowMs });
      const res2 = await reconcileLegacyPoisonedPlayEventTx(db, fixture.playId, { dryRun: false, nowMs: fixedNowMs });

      expect(res1.recovered).toBe(true);
      expect(res2.recovered).toBe(false);
      expect(res2.classification).toBe("ALREADY_RECONCILED");

      // qualifiedPlayCount incremented exactly once: 0 -> 1
      expect(mockFirestoreData[`artifacts/${fixture.artifactId}`].qualifiedPlayCount).toBe(1);
      expect(mockFirestoreData[`artifacts/${fixture.artifactId}`].playCount).toBe(6);
    });
  });

  describe("Dynamic Candidate Discovery Scanner", () => {
    beforeEach(() => {
      // Setup mixed production-like collection in artifact_plays
      mockFirestoreData["artifacts/4659f845-3e09-410c-92bd-91537523d59a"] = {
        userId: creatorId,
        status: "ACTIVE",
        playCount: 6,
        qualifiedPlayCount: undefined,
      };
      mockFirestoreData["artifacts/7c9bfa97-ffe1-4802-8c84-7e6b91f40c5b"] = {
        userId: creatorId,
        status: "ACTIVE",
        playCount: 1,
        qualifiedPlayCount: undefined,
      };
      mockFirestoreData["artifacts/8da74876-75d8-4f64-94fc-090c2c407260"] = {
        userId: creatorId,
        status: "ACTIVE",
        playCount: 1,
        qualifiedPlayCount: undefined,
      };
      mockFirestoreData[`artifacts/${PROD_HISTORICAL_FIXTURE.artifactId}`] = {
        userId: creatorId,
        status: "ACTIVE",
        playCount: 1,
        qualifiedPlayCount: undefined,
      };

      // Add 8 poisoned events
      for (const fix of PROD_POISONED_FIXTURES) {
        mockFirestoreData[`artifact_plays/${fix.playId}`] = createModernPlayPayload(fix);
        mockFirestoreData[`idempotency_keys/${fix.playId}`] = createLegacyIdempotencyRecord();
      }

      // Add 1 historical event
      mockFirestoreData[`artifact_plays/${PROD_HISTORICAL_FIXTURE.playId}`] = PROD_HISTORICAL_FIXTURE;
      mockFirestoreData[`idempotency_keys/${PROD_HISTORICAL_FIXTURE.playId}`] = createLegacyIdempotencyRecord();
    });

    it("scans and classifies mixed collection dynamically with accurate totals", async () => {
      const report = await runLegacyPoisonedPlayRemediationScanner({
        projectId: PRODUCTION_PROJECT_ID,
        db,
        dryRun: true,
        pageSize: 50,
        nowMs: fixedNowMs,
      });

      expect(report.scannedCount).toBe(9);
      expect(report.eligibleCount).toBe(8);
      expect(report.recoveredCount).toBe(0); // Dry-run
      expect(report.classificationTotals.CONFIRMED_LEGACY_POISONED).toBe(8);
      expect(report.classificationTotals.LEGACY_HISTORICAL).toBe(1);
    });

    it("enforces pagination with pageSize and maxPages", async () => {
      const report = await runLegacyPoisonedPlayRemediationScanner({
        projectId: PRODUCTION_PROJECT_ID,
        db,
        dryRun: true,
        pageSize: 4,
        maxPages: 2,
        nowMs: fixedNowMs,
      });

      // 4 per page * 2 pages = 8 scanned
      expect(report.scannedCount).toBe(8);
      expect(report.pagesProcessed).toBe(2);
      expect(report.isComplete).toBe(false);
    });

    it("blocks live remediation if quiescence settlement window has not elapsed", async () => {
      // Cutover occurred 1 minute ago (settlement requirement is MIN_SETTLEMENT_QUIESCENCE_MS = 5 minutes)
      const recentCutoverMs = fixedNowMs - (MIN_SETTLEMENT_QUIESCENCE_MS / 5);

      await expect(
        runLegacyPoisonedPlayRemediationScanner({
          projectId: PRODUCTION_PROJECT_ID,
          db,
          dryRun: false,
          nowMs: fixedNowMs,
          cutoverTimestampMs: recentCutoverMs,
        })
      ).rejects.toThrow("SETTLEMENT_VIOLATION");
    });

    it("authorizes live remediation after quiescence settlement window (5+ minutes)", async () => {
      // Cutover occurred 6 minutes ago (exceeds MIN_SETTLEMENT_QUIESCENCE_MS)
      const safeCutoverMs = fixedNowMs - (MIN_SETTLEMENT_QUIESCENCE_MS + 60000);

      const report = await runLegacyPoisonedPlayRemediationScanner({
        projectId: PRODUCTION_PROJECT_ID,
        db,
        dryRun: false,
        nowMs: fixedNowMs,
        cutoverTimestampMs: safeCutoverMs,
      });

      expect(report.quiescenceVerified).toBe(true);
      expect(report.recoveredCount).toBe(8);
      expect(report.classificationTotals.CONFIRMED_LEGACY_POISONED).toBe(8);
      expect(report.classificationTotals.LEGACY_HISTORICAL).toBe(1);

      // Verify counters incremented
      expect(mockFirestoreData["artifacts/4659f845-3e09-410c-92bd-91537523d59a"].qualifiedPlayCount).toBe(6);
      expect(mockFirestoreData["artifacts/7c9bfa97-ffe1-4802-8c84-7e6b91f40c5b"].qualifiedPlayCount).toBe(1);
      expect(mockFirestoreData["artifacts/8da74876-75d8-4f64-94fc-090c2c407260"].qualifiedPlayCount).toBe(1);
      // Historical artifact untouched
      expect(mockFirestoreData[`artifacts/${PROD_HISTORICAL_FIXTURE.artifactId}`].qualifiedPlayCount).toBeUndefined();
    });
  });
});
