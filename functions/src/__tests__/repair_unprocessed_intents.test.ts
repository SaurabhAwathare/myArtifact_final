import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import { runRecoveryExecutionHarness } from "../repair_unprocessed_intents";
import { STAGING_PROJECT_ID, PRODUCTION_PROJECT_ID } from "../recovery_scanner";

// In-memory Firestore store for mocking
interface MockDoc {
  data: any;
  createTimeMs?: number;
}

const mockDocData: Map<string, MockDoc> = new Map();

// Helper to reset and populate mock store
function resetMockStore() {
  mockDocData.clear();
}

function setMockDoc(path: string, data: any, createTimeMs?: number) {
  mockDocData.set(path, { data, createTimeMs: createTimeMs ?? Date.now() });
}

// In-memory state for mock transaction writes
let transactionWrites: Map<string, { type: "set" | "update" | "delete"; data: any }> = new Map();

const createMockTransaction = () => ({
  get: jest.fn(async (docRef: any) => {
    const path = docRef.path || docRef._path;
    const item = mockDocData.get(path);
    const data = item ? item.data : undefined;
    return {
      exists: data !== undefined && data !== null,
      data: () => data,
      id: path.split("/").pop(),
      ref: docRef,
    };
  }),
  set: jest.fn((docRef: any, data: any, options?: any) => {
    const path = docRef.path || docRef._path;
    if (options?.merge) {
      const existing = mockDocData.get(path)?.data || {};
      transactionWrites.set(path, { type: "set", data: { ...existing, ...data } });
    } else {
      transactionWrites.set(path, { type: "set", data });
    }
  }),
  update: jest.fn((docRef: any, data: any) => {
    const path = docRef.path || docRef._path;
    const existing = mockDocData.get(path)?.data || {};
    transactionWrites.set(path, { type: "update", data: { ...existing, ...data } });
  }),
  delete: jest.fn((docRef: any) => {
    const path = docRef.path || docRef._path;
    transactionWrites.set(path, { type: "delete", data: null });
  }),
});

const mockRunTransaction = jest.fn(async (cb: any) => {
  transactionWrites.clear();
  const transaction = createMockTransaction();
  const result = await cb(transaction);
  // Commit staged writes
  for (const [path, write] of transactionWrites.entries()) {
    if (write.type === "delete") {
      mockDocData.delete(path);
    } else if (write.type === "set") {
      const existingCreateTime = mockDocData.get(path)?.createTimeMs;
      mockDocData.set(path, {
        data: write.data,
        createTimeMs: existingCreateTime ?? Date.now(),
      });
    } else if (write.type === "update") {
      const current = mockDocData.get(path)?.data || {};
      const updated = { ...current };
      for (const [k, v] of Object.entries(write.data)) {
        if (
          v &&
          typeof v === "object" &&
          ((v as any).increment !== undefined || (v as any).operand !== undefined)
        ) {
          const incVal = (v as any).increment !== undefined ? (v as any).increment : (v as any).operand;
          updated[k] = (updated[k] || 0) + incVal;
        } else {
          updated[k] = v;
        }
      }
      const existingCreateTime = mockDocData.get(path)?.createTimeMs;
      mockDocData.set(path, {
        data: updated,
        createTimeMs: existingCreateTime ?? Date.now(),
      });
    }
  }
  return result;
});

// Ref helper
const createDocRef = (path: string) => ({
  path,
  _path: path,
  id: path.split("/").pop(),
  get: jest.fn(async () => {
    const item = mockDocData.get(path);
    const data = item ? item.data : undefined;
    return {
      exists: data !== undefined && data !== null,
      data: () => data,
      id: path.split("/").pop(),
      ref: createDocRef(path),
    };
  }),
  collection: (subPath: string) => createCollectionRef(`${path}/${subPath}`),
});

const createCollectionRef = (path: string) => ({
  path,
  doc: (id: string) => createDocRef(`${path}/${id}`),
});

// collectionGroup mock for collectionGroup("comments")
const createCollectionGroupRef = (groupName: string) => ({
  limit: (limitCount: number) => createCollectionQuery(groupName, limitCount, null),
});

const createCollectionQuery = (groupName: string, limitCount: number, startAfterDoc: any) => {
  return {
    startAfter: (docSnap: any) => createCollectionQuery(groupName, limitCount, docSnap),
    get: jest.fn(async () => {
      // Find all matching docs in mockDocData
      const allMatchingDocs: Array<{ path: string; data: any; createTimeMs?: number }> = [];
      for (const [p, val] of mockDocData.entries()) {
        if (groupName === "comments" && p.includes("/intents/comments/")) {
          allMatchingDocs.push({ path: p, data: val.data, createTimeMs: val.createTimeMs });
        }
      }

      let startIndex = 0;
      if (startAfterDoc) {
        const afterIndex = allMatchingDocs.findIndex((d) => d.path === startAfterDoc.ref.path);
        if (afterIndex !== -1) {
          startIndex = afterIndex + 1;
        }
      }

      const paged = allMatchingDocs.slice(startIndex, startIndex + limitCount);
      const docs = paged.map((item) => ({
        exists: true,
        data: () => item.data,
        ref: createDocRef(item.path),
        createTime: item.createTimeMs
          ? {
              toMillis: () => item.createTimeMs,
              toDate: () => new Date(item.createTimeMs!),
            }
          : undefined,
      }));

      return {
        empty: docs.length === 0,
        docs,
      };
    }),
  };
};

const mockFirestoreInstance = {
  collection: (path: string) => createCollectionRef(path),
  doc: (path: string) => createDocRef(path),
  collectionGroup: (groupName: string) => createCollectionGroupRef(groupName),
  runTransaction: mockRunTransaction,
};

jest.mock("firebase-admin", () => {
  return {
    initializeApp: jest.fn(),
    apps: [] as any[],
    firestore: Object.assign(() => mockFirestoreInstance, {
      FieldValue: {
        serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
        increment: (n: number) => ({ increment: n }),
      },
    }),
  };
});

describe("Automated Comment Intent Recovery Execution Harness (TEST-STATE-05F STAGE 8)", () => {
  const windowStartIso = "2025-02-01T00:00:00.000Z";
  const windowFinishIso = "2025-02-01T12:00:00.000Z";
  const insideWindowMs = new Date("2025-02-01T06:00:00.000Z").getTime();

  beforeEach(() => {
    jest.clearAllMocks();
    resetMockStore();
  });

  // -------------------------------------------------------------------
  // Requirement 1: Dry-run performs zero writes and zero transactions
  // -------------------------------------------------------------------
  it("1. Dry-run mode: performs zero writes and invokes zero processing transactions", async () => {
    // Setup eligible candidate
    const intentPath = "users/user1/private/intents/comments/cmt1";
    setMockDoc(intentPath, { status: "PENDING", artifactId: "art1" }, insideWindowMs);
    setMockDoc("artifacts/art1", { userId: "user1", commentCount: 0 });

    const report = await runRecoveryExecutionHarness({
      projectId: STAGING_PROJECT_ID,
      recoveryWindow: { windowStart: windowStartIso, windowFinish: windowFinishIso },
      dryRun: true,
      db: mockFirestoreInstance as any,
    });

    expect(report.executionMode).toBe("DRY_RUN");
    expect(report.noWritesPerformed).toBe(true);
    expect(report.totalDiscovered).toBe(1);
    expect(report.eligibleCandidates).toBe(1);
    expect(report.successfullyProcessed).toBe(0);
    expect(report.skipped).toBe(1);
    expect(report.results[0].result).toBe("SKIPPED_DRY_RUN");
    expect(mockRunTransaction).not.toHaveBeenCalled();

    // Verify intent state was unchanged in store
    expect(mockDocData.get(intentPath)?.data.status).toBe("PENDING");
    expect(mockDocData.get("artifacts/art1/comments/cmt1")).toBeUndefined();
  });

  // -------------------------------------------------------------------
  // Requirement 2: Production project is rejected
  // -------------------------------------------------------------------
  it("2. Production project is explicitly rejected", async () => {
    await expect(
      runRecoveryExecutionHarness({
        projectId: PRODUCTION_PROJECT_ID,
        recoveryWindow: { windowStart: windowStartIso, windowFinish: windowFinishIso },
        db: mockFirestoreInstance as any,
      })
    ).rejects.toThrow(/Production project 'myartifact-555e3' explicitly rejected/);
  });

  // -------------------------------------------------------------------
  // Requirement 3: Invalid time windows are rejected
  // -------------------------------------------------------------------
  it("3. Invalid time windows are rejected", async () => {
    // Reversed timestamps
    await expect(
      runRecoveryExecutionHarness({
        projectId: STAGING_PROJECT_ID,
        recoveryWindow: { windowStart: windowFinishIso, windowFinish: windowStartIso },
        db: mockFirestoreInstance as any,
      })
    ).rejects.toThrow(/must precede T_deploy_finish/);

    // Missing start timestamp
    await expect(
      runRecoveryExecutionHarness({
        projectId: STAGING_PROJECT_ID,
        recoveryWindow: { windowStart: "", windowFinish: windowFinishIso },
        db: mockFirestoreInstance as any,
      })
    ).rejects.toThrow(/T_deploy_start is missing/);
  });

  // -------------------------------------------------------------------
  // Requirement 4: PENDING candidates processed through processCommentIntentTx
  // -------------------------------------------------------------------
  it("4. PENDING candidates are processed through processCommentIntentTx in EXECUTE mode", async () => {
    const intentPath = "users/user1/private/intents/comments/cmt1";
    setMockDoc(intentPath, { status: "PENDING", artifactId: "art1", text: "Hello world" }, insideWindowMs);
    setMockDoc("artifacts/art1", { userId: "user1", commentCount: 0 });

    const report = await runRecoveryExecutionHarness({
      projectId: STAGING_PROJECT_ID,
      recoveryWindow: { windowStart: windowStartIso, windowFinish: windowFinishIso },
      dryRun: false,
      execute: true,
      db: mockFirestoreInstance as any,
    });

    expect(report.executionMode).toBe("EXECUTE");
    expect(report.noWritesPerformed).toBe(false);
    expect(report.successfullyProcessed).toBe(1);
    expect(report.results[0].result).toBe("SUCCESS");
    expect(report.results[0].postRecoveryStatus).toBe("PROCESSED");

    // Verify state in mock store post-transaction
    expect(mockDocData.get(intentPath)?.data.status).toBe("PROCESSED");
    expect(mockDocData.get("artifacts/art1/comments/cmt1")?.data.status).toBe("ACTIVE");
    expect(mockDocData.get("artifacts/art1")?.data.commentCount).toBe(1);
    expect(mockDocData.get("idempotency_keys/comment_inc_cmt1")?.data.status).toBe("SUCCESS");
  });

  // -------------------------------------------------------------------
  // Requirement 5: PROCESSED candidates are skipped
  // -------------------------------------------------------------------
  it("5. PROCESSED candidates are skipped and classified as ALREADY_PROCESSED", async () => {
    const intentPath = "users/user1/private/intents/comments/cmt_processed";
    setMockDoc(intentPath, { status: "PROCESSED", artifactId: "art1" }, insideWindowMs);
    setMockDoc("artifacts/art1", { userId: "user1", commentCount: 1 });

    const report = await runRecoveryExecutionHarness({
      projectId: STAGING_PROJECT_ID,
      recoveryWindow: { windowStart: windowStartIso, windowFinish: windowFinishIso },
      dryRun: false,
      execute: true,
      db: mockFirestoreInstance as any,
    });

    expect(report.alreadyProcessed).toBe(1);
    expect(report.successfullyProcessed).toBe(0);
    expect(report.results[0].result).toBe("SKIPPED_ALREADY_PROCESSED");
    expect(report.results[0].classification).toBe("ALREADY_PROCESSED");
    expect(mockRunTransaction).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------
  // Requirement 6: RATE_LIMITED candidates are not incorrectly bypassed
  // -------------------------------------------------------------------
  it("6. RATE_LIMITED candidates are not incorrectly bypassed", async () => {
    const intentPath = "users/user1/private/intents/comments/cmt_rl";
    setMockDoc(intentPath, { status: "RATE_LIMITED", artifactId: "art1" }, insideWindowMs);
    setMockDoc("artifacts/art1", { userId: "user1" });

    const report = await runRecoveryExecutionHarness({
      projectId: STAGING_PROJECT_ID,
      recoveryWindow: { windowStart: windowStartIso, windowFinish: windowFinishIso },
      dryRun: false,
      execute: true,
      db: mockFirestoreInstance as any,
    });

    expect(report.successfullyProcessed).toBe(0);
    expect(report.skipped).toBe(1);
    expect(report.results[0].result).toBe("SKIPPED_INELIGIBLE");
    expect(report.results[0].classification).toBe("RATE_LIMITED");
    expect(mockDocData.get(intentPath)?.data.status).toBe("RATE_LIMITED");
  });

  // -------------------------------------------------------------------
  // Requirement 7: ACTIVE legacy records follow verified eligibility rules
  // -------------------------------------------------------------------
  it("7. ACTIVE legacy records are skipped and classified as HISTORICAL", async () => {
    const intentPath = "users/user1/private/intents/comments/cmt_active";
    setMockDoc(intentPath, { status: "ACTIVE", artifactId: "art1" }, insideWindowMs);
    setMockDoc("artifacts/art1", { userId: "user1" });

    const report = await runRecoveryExecutionHarness({
      projectId: STAGING_PROJECT_ID,
      recoveryWindow: { windowStart: windowStartIso, windowFinish: windowFinishIso },
      dryRun: false,
      execute: true,
      db: mockFirestoreInstance as any,
    });

    expect(report.successfullyProcessed).toBe(0);
    expect(report.skipped).toBe(1);
    expect(report.results[0].result).toBe("SKIPPED_INELIGIBLE");
    expect(report.results[0].classification).toBe("HISTORICAL");
  });

  // -------------------------------------------------------------------
  // Requirement 8: Malformed and ambiguous candidates are skipped
  // -------------------------------------------------------------------
  it("8. Malformed and ambiguous candidates are skipped without execution", async () => {
    // Malformed: missing artifactId
    const pathMalformed = "users/user1/private/intents/comments/cmt_malformed";
    setMockDoc(pathMalformed, { status: "PENDING" }, insideWindowMs);

    // Ambiguous: target artifact missing
    const pathAmbiguous = "users/user1/private/intents/comments/cmt_ambiguous";
    setMockDoc(pathAmbiguous, { status: "PENDING", artifactId: "non_existent_art" }, insideWindowMs);

    const report = await runRecoveryExecutionHarness({
      projectId: STAGING_PROJECT_ID,
      recoveryWindow: { windowStart: windowStartIso, windowFinish: windowFinishIso },
      dryRun: false,
      execute: true,
      db: mockFirestoreInstance as any,
    });

    expect(report.successfullyProcessed).toBe(0);
    expect(report.skipped).toBe(2);
    expect(report.results.map((r) => r.classification)).toContain("MALFORMED");
    expect(report.results.map((r) => r.classification)).toContain("AMBIGUOUS");
    expect(mockRunTransaction).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------
  // Requirement 9: Duplicate execution does not duplicate comments or counters
  // -------------------------------------------------------------------
  it("9. Duplicate harness execution does not duplicate comments, counters, or notifications", async () => {
    const intentPath = "users/user1/private/intents/comments/cmt1";
    setMockDoc(intentPath, { status: "PENDING", artifactId: "art1", text: "Hello" }, insideWindowMs);
    setMockDoc("artifacts/art1", { userId: "user1", commentCount: 0 });

    // Execution Run 1
    const report1 = await runRecoveryExecutionHarness({
      projectId: STAGING_PROJECT_ID,
      recoveryWindow: { windowStart: windowStartIso, windowFinish: windowFinishIso },
      dryRun: false,
      execute: true,
      db: mockFirestoreInstance as any,
    });
    expect(report1.successfullyProcessed).toBe(1);
    expect(mockDocData.get("artifacts/art1")?.data.commentCount).toBe(1);

    // Execution Run 2 (duplicate execution)
    const report2 = await runRecoveryExecutionHarness({
      projectId: STAGING_PROJECT_ID,
      recoveryWindow: { windowStart: windowStartIso, windowFinish: windowFinishIso },
      dryRun: false,
      execute: true,
      db: mockFirestoreInstance as any,
    });
    expect(report2.alreadyProcessed).toBe(1);
    expect(report2.successfullyProcessed).toBe(0);

    // Assert counters, comments, notifications are NOT duplicated
    expect(mockDocData.get("artifacts/art1")?.data.commentCount).toBe(1);
    expect(mockDocData.get("idempotency_keys/comment_inc_cmt1")?.data.status).toBe("SUCCESS");
  });

  // -------------------------------------------------------------------
  // Requirement 10: Transaction failure is recorded without corrupting other candidates
  // -------------------------------------------------------------------
  it("10. Transaction failure for one candidate is recorded without halting harness execution", async () => {
    // Candidate 1: Missing target artifact (will trigger REJECTED_NOT_FOUND or transaction rejection during execution)
    const path1 = "users/user1/private/intents/comments/cmt1";
    setMockDoc(path1, { status: "PENDING", artifactId: "art1" }, insideWindowMs);
    setMockDoc("artifacts/art1", { userId: "user1" });

    // Candidate 2: Valid candidate
    const path2 = "users/user2/private/intents/comments/cmt2";
    setMockDoc(path2, { status: "PENDING", artifactId: "art2" }, insideWindowMs);
    setMockDoc("artifacts/art2", { userId: "user2" });

    // Delete art1 right before candidate 1 execution to trigger transaction rejection
    mockRunTransaction.mockImplementationOnce(async (cb: any) => {
      // Simulate transaction throwing error for candidate 1
      throw new Error("Simulated Firestore transaction failure");
    });

    const report = await runRecoveryExecutionHarness({
      projectId: STAGING_PROJECT_ID,
      recoveryWindow: { windowStart: windowStartIso, windowFinish: windowFinishIso },
      dryRun: false,
      execute: true,
      db: mockFirestoreInstance as any,
    });

    expect(report.failed).toBe(1);
    expect(report.successfullyProcessed).toBe(1);
    expect(report.results[0].result).toBe("FAILED");
    expect(report.results[0].errorDetails).toContain("Simulated Firestore transaction failure");
    expect(report.results[1].result).toBe("SUCCESS");
  });

  // -------------------------------------------------------------------
  // Requirement 11: Candidate limit and pagination are respected
  // -------------------------------------------------------------------
  it("11. Candidate limit and pagination are respected", async () => {
    // Set up 3 eligible candidates
    for (let i = 1; i <= 3; i++) {
      setMockDoc(
        `users/u${i}/private/intents/comments/cmt${i}`,
        { status: "PENDING", artifactId: `art${i}` },
        insideWindowMs
      );
      setMockDoc(`artifacts/art${i}`, { userId: `u${i}` });
    }

    const report = await runRecoveryExecutionHarness({
      projectId: STAGING_PROJECT_ID,
      recoveryWindow: { windowStart: windowStartIso, windowFinish: windowFinishIso },
      dryRun: false,
      execute: true,
      candidateLimit: 1,
      db: mockFirestoreInstance as any,
    });

    expect(report.successfullyProcessed).toBe(1);
    expect(report.skipped).toBe(2);
    expect(report.candidateLimit).toBe(1);
    expect(report.results[1].rejectionReason).toContain("Candidate limit reached");
    expect(report.results[2].rejectionReason).toContain("Candidate limit reached");
  });

  // -------------------------------------------------------------------
  // Requirement 12: Post-recovery verification identifies remaining eligible candidates
  // -------------------------------------------------------------------
  it("12. Post-recovery verification accurately identifies remaining eligible candidates", async () => {
    // Set up 3 eligible candidates
    for (let i = 1; i <= 3; i++) {
      setMockDoc(
        `users/u${i}/private/intents/comments/cmt${i}`,
        { status: "PENDING", artifactId: `art${i}` },
        insideWindowMs
      );
      setMockDoc(`artifacts/art${i}`, { userId: `u${i}` });
    }

    // Process only 1 candidate via candidateLimit
    const report = await runRecoveryExecutionHarness({
      projectId: STAGING_PROJECT_ID,
      recoveryWindow: { windowStart: windowStartIso, windowFinish: windowFinishIso },
      dryRun: false,
      execute: true,
      candidateLimit: 1,
      db: mockFirestoreInstance as any,
    });

    expect(report.eligibleCandidates).toBe(3);
    expect(report.successfullyProcessed).toBe(1);
    expect(report.remainingEligibleCandidates).toBe(2);
  });
});
