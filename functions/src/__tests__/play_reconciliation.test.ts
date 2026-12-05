import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import {
  runPlayReconciliationScanner,
  parsePlayRecoveryWindow,
  DEFAULT_SAFETY_LAG_MS,
  STAGING_PROJECT_ID,
} from "../play_reconciliation_scanner";

describe("Milestone 2: Play Reconciliation Scanner (Stage H)", () => {
  const windowStartMs = 1700000000000;
  const windowFinishMs = 1700003600000; // 1 hour window
  const eventTimeMs = 1700001000000;

  function createMockTimestamp(ms: number) {
    return {
      toMillis: () => ms,
      seconds: Math.floor(ms / 1000),
      nanoseconds: (ms % 1000) * 1e6,
    };
  }

  describe("Window Validation & 5-Minute Safety Lag (Correction 2)", () => {
    it("parses valid timestamps in ISO, Date, and numeric formats", () => {
      const parsed = parsePlayRecoveryWindow(windowStartMs, windowFinishMs);
      expect(parsed.startMs).toBe(windowStartMs);
      expect(parsed.finishMs).toBe(windowFinishMs);

      const parsedDate = parsePlayRecoveryWindow(new Date(windowStartMs), new Date(windowFinishMs));
      expect(parsedDate.startMs).toBe(windowStartMs);
      expect(parsedDate.finishMs).toBe(windowFinishMs);
    });

    it("rejects invalid window bounds (start >= finish, NaN)", () => {
      expect(() => parsePlayRecoveryWindow(windowFinishMs, windowStartMs)).toThrow("must precede");
      expect(() => parsePlayRecoveryWindow("not-a-date", windowFinishMs)).toThrow("not a valid timestamp");
    });

    it("parses window ending exactly at the 5-minute safety boundary without clamping", () => {
      const nowMs = 1700001000000;
      const exactBoundaryMs = nowMs - DEFAULT_SAFETY_LAG_MS; // 1700000700000
      const parsed = parsePlayRecoveryWindow(windowStartMs, exactBoundaryMs, { nowMs });

      expect(parsed.startMs).toBe(windowStartMs);
      expect(parsed.finishMs).toBe(exactBoundaryMs);
      expect(parsed.wasClamped).toBe(false);
      expect(parsed.requestedFinishMs).toBe(exactBoundaryMs);
    });

    it("safely clamps window ending inside the 5-minute safety period", () => {
      const nowMs = 1700001000000;
      const insideSafetyLagFinishMs = nowMs - (2 * 60 * 1000); // 2 minutes before now (inside 5m safety period)
      const expectedClampedFinishMs = nowMs - DEFAULT_SAFETY_LAG_MS; // 5 minutes before now

      const parsed = parsePlayRecoveryWindow(windowStartMs, insideSafetyLagFinishMs, { nowMs });

      expect(parsed.startMs).toBe(windowStartMs);
      expect(parsed.finishMs).toBe(expectedClampedFinishMs);
      expect(parsed.wasClamped).toBe(true);
      expect(parsed.requestedFinishMs).toBe(insideSafetyLagFinishMs);
    });

    it("safely clamps window ending in the future to the safety cutoff", () => {
      const nowMs = 1700001000000;
      const futureFinishMs = nowMs + (10 * 60 * 1000); // 10 minutes in the future
      const expectedClampedFinishMs = nowMs - DEFAULT_SAFETY_LAG_MS;

      const parsed = parsePlayRecoveryWindow(windowStartMs, futureFinishMs, { nowMs });

      expect(parsed.startMs).toBe(windowStartMs);
      expect(parsed.finishMs).toBe(expectedClampedFinishMs);
      expect(parsed.wasClamped).toBe(true);
      expect(parsed.requestedFinishMs).toBe(futureFinishMs);
    });

    it("rejects window entirely inside the 5-minute safety period with informative error", () => {
      const nowMs = 1700001000000;
      const startInsideSafetyMs = nowMs - (3 * 60 * 1000); // 3 minutes before now (> now - 5m)
      const finishMs = nowMs;

      expect(() =>
        parsePlayRecoveryWindow(startInsideSafetyMs, finishMs, { nowMs })
      ).toThrow("entirely within the 5-minute safety lag period");
    });
  });

  describe("Reconciliation Execution", () => {
    let mockPlayDocs: any[];
    let mockIdempotencyData: Record<string, any>;
    let mockArtifactData: Record<string, any>;
    let mockTombstoneData: Record<string, any>;
    let mockDb: any;
    let mockAuth: any;

    beforeEach(() => {
      mockPlayDocs = [];
      mockIdempotencyData = {};
      mockArtifactData = {
        art_100: {
          userId: "creator_1",
          status: "ACTIVE",
          qualifiedPlayCount: 5,
        },
      };
      mockTombstoneData = {};

      mockDb = {
        collection: (colName: string) => {
          if (colName === "artifact_plays") {
            let limitCount: number | null = null;
            let afterDoc: any = null;
            const queryObj: any = {
              where: jest.fn().mockReturnThis(),
              orderBy: jest.fn().mockReturnThis(),
              limit: jest.fn((n: number) => {
                limitCount = n;
                return queryObj;
              }),
              startAfter: jest.fn((doc: any) => {
                afterDoc = doc;
                return queryObj;
              }),
              get: jest.fn(async () => {
                let startIndex = 0;
                if (afterDoc) {
                  const idx = mockPlayDocs.findIndex((d) => d.playId === afterDoc.id);
                  if (idx >= 0) {
                    startIndex = idx + 1;
                  }
                }
                const endIndex = limitCount !== null ? startIndex + limitCount : mockPlayDocs.length;
                const pageDocs = mockPlayDocs.slice(startIndex, endIndex);
                return {
                  empty: pageDocs.length === 0,
                  docs: pageDocs.map((doc) => ({
                    id: doc.playId,
                    data: () => doc,
                  })),
                };
              }),
            };
            return queryObj;
          }
          if (colName === "idempotency_keys") {
            return {
              doc: (id: string) => ({
                path: `idempotency_keys/${id}`,
                get: jest.fn(async () => {
                  const data = mockIdempotencyData[id];
                  return {
                    exists: data !== undefined && data !== null,
                    data: () => data,
                  };
                }),
                set: jest.fn(async (data: any) => {
                  mockIdempotencyData[id] = data;
                }),
              }),
            };
          }
          if (colName === "artifacts") {
            return {
              doc: (id: string) => ({
                path: `artifacts/${id}`,
                get: jest.fn(async () => {
                  const data = mockArtifactData[id];
                  return {
                    exists: data !== undefined && data !== null,
                    data: () => data,
                  };
                }),
                update: jest.fn(async (data: any) => {
                  mockArtifactData[id] = { ...(mockArtifactData[id] || {}), ...data };
                }),
              }),
            };
          }
          if (colName === "deleted_users") {
            return {
              doc: (id: string) => ({
                path: `deleted_users/${id}`,
                get: jest.fn(async () => {
                  const data = mockTombstoneData[id];
                  return {
                    exists: data !== undefined && data !== null,
                    data: () => data,
                  };
                }),
              }),
            };
          }
          return {};
        },
        runTransaction: jest.fn(async (cb: (tx: any) => Promise<any>) => {
          const tx = {
            get: jest.fn(async (ref: any) => {
              if (ref.path.startsWith("idempotency_keys/")) {
                const id = ref.path.replace("idempotency_keys/", "");
                const data = mockIdempotencyData[id];
                return { exists: data !== undefined && data !== null, data: () => data };
              }
              if (ref.path.startsWith("artifacts/")) {
                const id = ref.path.replace("artifacts/", "");
                const data = mockArtifactData[id];
                return { exists: data !== undefined && data !== null, data: () => data };
              }
              if (ref.path.startsWith("deleted_users/")) {
                const id = ref.path.replace("deleted_users/", "");
                const data = mockTombstoneData[id];
                return { exists: data !== undefined && data !== null, data: () => data };
              }
              return { exists: false, data: () => null };
            }),
            set: jest.fn((ref: any, data: any) => {
              if (ref.path.startsWith("idempotency_keys/")) {
                const id = ref.path.replace("idempotency_keys/", "");
                mockIdempotencyData[id] = data;
              }
            }),
            update: jest.fn((ref: any, data: any) => {
              if (ref.path.startsWith("artifacts/")) {
                const id = ref.path.replace("artifacts/", "");
                mockArtifactData[id] = { ...(mockArtifactData[id] || {}), ...data };
              }
            }),
          };
          return await cb(tx);
        }),
      };

      mockAuth = {
        getUser: jest.fn(async (uid: string) => {
          if (uid === "user_missing_in_auth") {
            const err: any = new Error("User not found");
            err.code = "auth/user-not-found";
            throw err;
          }
          return { uid };
        }),
      };
    });

    it("identifies stranded event and reports as eligible in dryRun mode", async () => {
      const playId = "play_listener_1_sess_1";
      mockPlayDocs = [
        {
          playId,
          userId: "listener_1",
          artifactId: "art_100",
          sessionIdentity: "sess_1",
          playbackDurationMs: 15000,
          clientOccurredAt: createMockTimestamp(eventTimeMs - 1000),
          serverReceivedAt: createMockTimestamp(eventTimeMs),
        },
      ];

      const report = await runPlayReconciliationScanner({
        projectId: STAGING_PROJECT_ID,
        windowStart: windowStartMs,
        windowFinish: windowFinishMs,
        dryRun: true,
        db: mockDb,
        nowMs: eventTimeMs,
      });

      expect(report.dryRun).toBe(true);
      expect(report.totalScanned).toBe(1);
      expect(report.classificationTotals.STRANDED_ELIGIBLE).toBe(1);
      expect(report.items[0].category).toBe("STRANDED_ELIGIBLE");
      expect(mockIdempotencyData[playId]).toBeUndefined(); // Dry run made no writes
    });

    it("reconciles stranded event in live mode using aggregatePlayEventTx", async () => {
      const playId = "play_listener_1_sess_1";
      mockPlayDocs = [
        {
          playId,
          userId: "listener_1",
          artifactId: "art_100",
          sessionIdentity: "sess_1",
          playbackDurationMs: 15000,
          clientOccurredAt: createMockTimestamp(eventTimeMs - 1000),
          serverReceivedAt: createMockTimestamp(eventTimeMs),
        },
      ];

      const report = await runPlayReconciliationScanner({
        projectId: STAGING_PROJECT_ID,
        windowStart: windowStartMs,
        windowFinish: windowFinishMs,
        dryRun: false,
        db: mockDb,
        nowMs: eventTimeMs,
      });

      expect(report.dryRun).toBe(false);
      expect(report.classificationTotals.RECONCILED).toBe(1);
      expect(report.items[0].category).toBe("RECONCILED");
      expect(mockIdempotencyData[playId]?.status).toBe("SUCCESS");
    });

    it("skips already processed event with SUCCESS idempotency marker", async () => {
      const playId = "play_listener_1_sess_done";
      mockPlayDocs = [
        {
          playId,
          userId: "listener_1",
          artifactId: "art_100",
          sessionIdentity: "sess_done",
          playbackDurationMs: 15000,
          clientOccurredAt: createMockTimestamp(eventTimeMs - 1000),
          serverReceivedAt: createMockTimestamp(eventTimeMs),
        },
      ];
      mockIdempotencyData[playId] = { status: "SUCCESS" };

      const report = await runPlayReconciliationScanner({
        projectId: STAGING_PROJECT_ID,
        windowStart: windowStartMs,
        windowFinish: windowFinishMs,
        dryRun: false,
        db: mockDb,
        nowMs: eventTimeMs,
      });

      expect(report.classificationTotals.ALREADY_PROCESSED).toBe(1);
      expect(report.items[0].category).toBe("ALREADY_PROCESSED");
    });

    it("preserves QUARANTINED event for operator review and does NOT mutate", async () => {
      const playId = "play_listener_1_sess_quarantined";
      mockPlayDocs = [
        {
          playId,
          userId: "listener_1",
          artifactId: "art_100",
          sessionIdentity: "sess_quarantined",
          playbackDurationMs: 15000,
          clientOccurredAt: createMockTimestamp(eventTimeMs - 1000),
          serverReceivedAt: createMockTimestamp(eventTimeMs),
        },
      ];
      mockIdempotencyData[playId] = {
        status: "QUARANTINED",
        reason: "INVALID_QUALIFIED_COUNTER",
      };

      const report = await runPlayReconciliationScanner({
        projectId: STAGING_PROJECT_ID,
        windowStart: windowStartMs,
        windowFinish: windowFinishMs,
        dryRun: false,
        db: mockDb,
        nowMs: eventTimeMs,
      });

      expect(report.classificationTotals.QUARANTINED).toBe(1);
      expect(report.items[0].category).toBe("QUARANTINED");
      expect(mockIdempotencyData[playId].status).toBe("QUARANTINED"); // Untouched!
    });

    it("excludes permanently rejected event (REJECTED)", async () => {
      const playId = "play_listener_1_sess_rejected";
      mockPlayDocs = [
        {
          playId,
          userId: "listener_1",
          artifactId: "art_100",
          sessionIdentity: "sess_rejected",
          playbackDurationMs: 15000,
          clientOccurredAt: createMockTimestamp(eventTimeMs - 1000),
          serverReceivedAt: createMockTimestamp(eventTimeMs),
        },
      ];
      mockIdempotencyData[playId] = {
        status: "REJECTED",
        reason: "CREATOR_SELF_PLAY",
      };

      const report = await runPlayReconciliationScanner({
        projectId: STAGING_PROJECT_ID,
        windowStart: windowStartMs,
        windowFinish: windowFinishMs,
        dryRun: false,
        db: mockDb,
        nowMs: eventTimeMs,
      });

      expect(report.classificationTotals.PERMANENTLY_REJECTED).toBe(1);
      expect(report.items[0].category).toBe("PERMANENTLY_REJECTED");
    });

    it("rechecks account deletion and rejects stranded event if user was deleted", async () => {
      const deletedUid = "user_deleted_123";
      const playId = `play_${deletedUid}_sess_1`;
      mockPlayDocs = [
        {
          playId,
          userId: deletedUid,
          artifactId: "art_100",
          sessionIdentity: "sess_1",
          playbackDurationMs: 15000,
          clientOccurredAt: createMockTimestamp(eventTimeMs - 1000),
          serverReceivedAt: createMockTimestamp(eventTimeMs),
        },
      ];
      mockTombstoneData[deletedUid] = { state: "DELETED" };

      const report = await runPlayReconciliationScanner({
        projectId: STAGING_PROJECT_ID,
        windowStart: windowStartMs,
        windowFinish: windowFinishMs,
        dryRun: false,
        db: mockDb,
        nowMs: eventTimeMs,
      });

      expect(report.classificationTotals.RECONCILE_REJECTED).toBe(1);
      expect(report.items[0].category).toBe("RECONCILE_REJECTED");
      expect(mockIdempotencyData[playId]?.status).toBe("REJECTED");
      expect(mockIdempotencyData[playId]?.reason).toBe("USER_DELETED");
    });

    it("handles missing Artifact during reconciliation and rejects cleanly", async () => {
      const playId = "play_listener_1_sess_missing_art";
      mockPlayDocs = [
        {
          playId,
          userId: "listener_1",
          artifactId: "art_non_existent",
          sessionIdentity: "sess_missing_art",
          playbackDurationMs: 15000,
          clientOccurredAt: createMockTimestamp(eventTimeMs - 1000),
          serverReceivedAt: createMockTimestamp(eventTimeMs),
        },
      ];

      const report = await runPlayReconciliationScanner({
        projectId: STAGING_PROJECT_ID,
        windowStart: windowStartMs,
        windowFinish: windowFinishMs,
        dryRun: false,
        db: mockDb,
        nowMs: eventTimeMs,
      });

      expect(report.classificationTotals.RECONCILE_REJECTED).toBe(1);
      expect(report.items[0].category).toBe("RECONCILE_REJECTED");
      expect(mockIdempotencyData[playId]?.reason).toBe("ARTIFACT_NOT_FOUND");
    });

    it("verifies Auth existence preflight when requested for post-tombstone recovery", async () => {
      const playId = "play_missing_auth_sess_1";
      mockPlayDocs = [
        {
          playId,
          userId: "user_missing_in_auth",
          artifactId: "art_100",
          sessionIdentity: "sess_1",
          playbackDurationMs: 15000,
          clientOccurredAt: createMockTimestamp(eventTimeMs - 1000),
          serverReceivedAt: createMockTimestamp(eventTimeMs),
        },
      ];

      const report = await runPlayReconciliationScanner({
        projectId: STAGING_PROJECT_ID,
        windowStart: windowStartMs,
        windowFinish: windowFinishMs,
        dryRun: false,
        verifyAuthExistence: true,
        auth: mockAuth,
        db: mockDb,
        nowMs: eventTimeMs,
      });

      expect(report.classificationTotals.AUTH_USER_NOT_FOUND).toBe(1);
      expect(report.items[0].category).toBe("AUTH_USER_NOT_FOUND");
      expect(mockIdempotencyData[playId]).toBeUndefined();
    });

    // --- Correction 2: Effective Window, Clamping, and Bounded Pagination Tests ---
    it("enforces effective window with safe clamping in dryRun mode", async () => {
      const nowMs = 1700001000000;
      const expectedCutoffMs = nowMs - DEFAULT_SAFETY_LAG_MS;
      const futureWindowFinishMs = nowMs + 600000; // 10 minutes in the future

      const report = await runPlayReconciliationScanner({
        projectId: STAGING_PROJECT_ID,
        windowStart: windowStartMs,
        windowFinish: futureWindowFinishMs,
        dryRun: true,
        db: mockDb,
        nowMs,
      });

      expect(report.dryRun).toBe(true);
      expect(report.recoveryWindow.requestedFinishMs).toBe(futureWindowFinishMs);
      expect(report.recoveryWindow.wasClamped).toBe(true);
      expect(report.recoveryWindow.finishMs).toBe(expectedCutoffMs);
      expect(report.recoveryWindow.safetyCutoffMs).toBe(expectedCutoffMs);
    });

    it("enforces identical effective window with safe clamping in live mode", async () => {
      const nowMs = 1700001000000;
      const expectedCutoffMs = nowMs - DEFAULT_SAFETY_LAG_MS;
      const futureWindowFinishMs = nowMs + 600000;

      const report = await runPlayReconciliationScanner({
        projectId: STAGING_PROJECT_ID,
        windowStart: windowStartMs,
        windowFinish: futureWindowFinishMs,
        dryRun: false,
        db: mockDb,
        nowMs,
      });

      expect(report.dryRun).toBe(false);
      expect(report.recoveryWindow.requestedFinishMs).toBe(futureWindowFinishMs);
      expect(report.recoveryWindow.wasClamped).toBe(true);
      expect(report.recoveryWindow.finishMs).toBe(expectedCutoffMs);
      expect(report.recoveryWindow.safetyCutoffMs).toBe(expectedCutoffMs);
    });

    it("preserves bounded pagination across multiple pages with pageSize and maxPages", async () => {
      // Create 12 documents to paginate in pages of 5
      mockPlayDocs = Array.from({ length: 12 }, (_, i) => ({
        playId: `play_listener_${i}_sess_${i}`,
        userId: `listener_${i}`,
        artifactId: "art_100",
        sessionIdentity: `sess_${i}`,
        playbackDurationMs: 15000,
        clientOccurredAt: createMockTimestamp(eventTimeMs - 5000),
        serverReceivedAt: createMockTimestamp(eventTimeMs),
      }));

      const report = await runPlayReconciliationScanner({
        projectId: STAGING_PROJECT_ID,
        windowStart: windowStartMs,
        windowFinish: windowFinishMs,
        dryRun: true,
        pageSize: 5,
        maxPages: 3,
        db: mockDb,
        nowMs: eventTimeMs,
      });

      expect(report.pagesProcessed).toBe(3);
      expect(report.totalScanned).toBe(12);
      expect(report.isComplete).toBe(true);
      expect(report.classificationTotals.STRANDED_ELIGIBLE).toBe(12);
    });

    it("stops pagination at maxPages when more documents remain", async () => {
      mockPlayDocs = Array.from({ length: 15 }, (_, i) => ({
        playId: `play_listener_${i}_sess_${i}`,
        userId: `listener_${i}`,
        artifactId: "art_100",
        sessionIdentity: `sess_${i}`,
        playbackDurationMs: 15000,
        clientOccurredAt: createMockTimestamp(eventTimeMs - 5000),
        serverReceivedAt: createMockTimestamp(eventTimeMs),
      }));

      const report = await runPlayReconciliationScanner({
        projectId: STAGING_PROJECT_ID,
        windowStart: windowStartMs,
        windowFinish: windowFinishMs,
        dryRun: true,
        pageSize: 5,
        maxPages: 2, // Only allow 2 pages = 10 items
        db: mockDb,
        nowMs: eventTimeMs,
      });

      expect(report.pagesProcessed).toBe(2);
      expect(report.totalScanned).toBe(10);
      expect(report.isComplete).toBe(false);
    });

    it("classifies existing malformed idempotency record as PERMANENTLY_REJECTED in dryRun mode", async () => {
      const playId = "play_listener_1_sess_corrupt";
      mockPlayDocs = [
        {
          playId,
          userId: "listener_1",
          artifactId: "art_100",
          sessionIdentity: "sess_corrupt",
          playbackDurationMs: 15000,
          clientOccurredAt: createMockTimestamp(eventTimeMs - 1000),
          serverReceivedAt: createMockTimestamp(eventTimeMs),
        },
      ];
      mockIdempotencyData[playId] = {
        status: "MALFORMED_STATUS_STRING",
      };

      const report = await runPlayReconciliationScanner({
        projectId: STAGING_PROJECT_ID,
        windowStart: windowStartMs,
        windowFinish: windowFinishMs,
        dryRun: true,
        db: mockDb,
        nowMs: eventTimeMs,
      });

      expect(report.classificationTotals.PERMANENTLY_REJECTED).toBe(1);
      expect(report.items[0].category).toBe("PERMANENTLY_REJECTED");
      expect(report.items[0].reason).toContain("UNKNOWN_IDEMPOTENCY_STATE");
    });

    it("fails closed on existing malformed idempotency record in live mode without incrementing counter", async () => {
      const playId = "play_listener_1_sess_corrupt_live";
      mockPlayDocs = [
        {
          playId,
          userId: "listener_1",
          artifactId: "art_100",
          sessionIdentity: "sess_corrupt_live",
          playbackDurationMs: 15000,
          clientOccurredAt: createMockTimestamp(eventTimeMs - 1000),
          serverReceivedAt: createMockTimestamp(eventTimeMs),
        },
      ];
      mockIdempotencyData[playId] = {
        status: "CORRUPTED_OR_NULL",
      };

      const report = await runPlayReconciliationScanner({
        projectId: STAGING_PROJECT_ID,
        windowStart: windowStartMs,
        windowFinish: windowFinishMs,
        dryRun: false,
        db: mockDb,
        nowMs: eventTimeMs,
      });

      expect(report.classificationTotals.RECONCILE_REJECTED).toBe(1);
      expect(report.items[0].category).toBe("RECONCILE_REJECTED");
      expect(report.items[0].reason).toBe("UNKNOWN_IDEMPOTENCY_STATE");
      expect(mockIdempotencyData[playId]?.status).toBe("REJECTED");
      expect(mockIdempotencyData[playId]?.reason).toBe("UNKNOWN_IDEMPOTENCY_STATE");
      expect(mockArtifactData.art_100.qualifiedPlayCount).toBe(5); // Untouched counter!
    });
  });
});
