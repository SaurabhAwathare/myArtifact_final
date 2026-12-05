import functionsTest from "firebase-functions-test";
import * as myFunctions from "../index";
import { describe, it, expect, afterAll, beforeEach, jest } from "@jest/globals";

const testEnv = functionsTest();

const mockBulkWriter = {
  update: jest.fn(),
  delete: jest.fn(),
  close: jest.fn(() => Promise.resolve()),
};

const mockBucket = {
  file: jest.fn().mockReturnThis(),
  delete: jest.fn(() => Promise.resolve({})),
  deleteFiles: jest.fn(() => Promise.resolve()),
  getFiles: jest.fn(() => Promise.resolve([[]])),
};

const mockDoc: any = {
  id: "mock_id",
  exists: false,
  data: jest.fn(() => ({})),
  get: jest.fn(),
  set: jest.fn(() => Promise.resolve({})),
  update: jest.fn(() => Promise.resolve({})),
  delete: jest.fn(() => Promise.resolve({})),
  collection: jest.fn(),
  ref: {
    id: "mock_id",
    delete: jest.fn(() => Promise.resolve()),
    update: jest.fn(() => Promise.resolve()),
    collection: jest.fn().mockReturnThis(),
  },
};

const mockCollection: any = {
  doc: jest.fn((id?: string) => ({
    ...mockDoc,
    id: id || "mock_id",
    get: jest.fn(async () => mockDoc),
    set: jest.fn(async () => ({})),
  })),
  where: jest.fn().mockReturnThis(),
  limit: jest.fn().mockReturnThis(),
  get: jest.fn(async () => ({ empty: true, size: 0, docs: [] })),
  orderBy: jest.fn().mockReturnThis(),
  startAfter: jest.fn().mockReturnThis(),
};

mockDoc.collection.mockReturnValue(mockCollection);
mockDoc.get.mockResolvedValue(mockDoc);

const mockFirestore: any = {
  collection: jest.fn((colName: string) => ({
    ...mockCollection,
    name: colName,
    doc: jest.fn((docId: string) => ({
      ...mockDoc,
      id: docId,
      path: `${colName}/${docId}`,
      get: jest.fn(async () => {
        if (colName === "deleted_users") {
          return mockTombstoneDoc;
        }
        return mockDoc;
      }),
      set: jest.fn(async (data: any, options?: any) => {
        if (colName === "deleted_users") {
          mockTombstoneSet(data, options);
        }
        return {};
      }),
    })),
  })),
  collectionGroup: jest.fn(() => mockCollection),
  doc: jest.fn(() => mockDoc),
  batch: jest.fn(() => ({
    set: jest.fn(),
    update: jest.fn(),
    commit: jest.fn(() => Promise.resolve({})),
    delete: jest.fn(),
  })),
  runTransaction: jest.fn(async (cb: any) => {
    return cb({
      get: jest.fn(() => Promise.resolve(mockTombstoneDoc)),
      set: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    });
  }),
  recursiveDelete: jest.fn(() => Promise.resolve()),
  bulkWriter: jest.fn(() => mockBulkWriter),
};

let mockTombstoneDoc = {
  exists: false,
  data: () => ({ state: "PENDING_DELETION" }),
};
const mockTombstoneSet = jest.fn();

jest.mock("firebase-admin", () => {
  return {
    initializeApp: jest.fn(),
    apps: [] as any[],
    firestore: Object.assign(() => mockFirestore, {
      FieldValue: {
        increment: (n: number) => ({ increment: n }),
        serverTimestamp: () => ({ timestamp: "now" }),
      },
      Timestamp: Object.assign(
        function (seconds: number, nanoseconds: number) {
          return { seconds, nanoseconds };
        },
        {
          fromMillis: (ms: number) => ({ seconds: Math.floor(ms / 1000), nanoseconds: (ms % 1000) * 1e6 }),
          fromDate: (date: Date) => ({ seconds: Math.floor(date.getTime() / 1000), nanoseconds: 0 }),
        }
      ),
    }),
    storage: () => ({
      bucket: () => mockBucket,
    }),
  };
});

describe("Milestone 1: Cloud Functions Deletion Integrity", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTombstoneDoc = {
      exists: false,
      data: () => ({ state: "PENDING_DELETION" }),
    };
    mockDoc.data.mockReturnValue({});
    mockDoc.exists = false;
    mockCollection.get.mockResolvedValue({ docs: [], size: 0, empty: true });
  });

  afterAll(() => {
    testEnv.cleanup();
  });

  // Scenario 12: Duplicate deletion trigger delivery does not decrement reciprocal counters twice (fast-path exit when already DELETED)
  it("Scenario 12: Duplicate deletion trigger fast-path exits if already DELETED", async () => {
    const uid = "already_deleted_user";
    mockTombstoneDoc = {
      exists: true,
      data: () => ({ state: "DELETED" }),
    };

    const wrapped = testEnv.wrap(myFunctions.onUserDeleted);
    await wrapped({ uid } as any);

    // Fast path: bulkWriter, recursiveDelete, and getFiles should NOT be called
    expect(mockFirestore.recursiveDelete).not.toHaveBeenCalled();
    expect(mockBucket.getFiles).not.toHaveBeenCalled();
    expect(mockTombstoneSet).not.toHaveBeenCalled();
  });

  // Scenario 10: Legal-hold Artifact remains preserved while its registry entry is removed
  it("Scenario 10: Legal-hold artifact remains preserved while registry entry is deleted", async () => {
    const uid = "legal_hold_user";
    const wrapped = testEnv.wrap(myFunctions.onUserDeleted);

    const mockRegistryDoc = {
      id: "art_held_1",
      ref: { id: "art_held_1", path: `users/${uid}/private/published_artifacts/artifacts/art_held_1` },
      data: () => ({ createdAt: 1000 }),
    };

    let registryFetched = false;
    mockCollection.get.mockImplementation(async () => {
      if (!registryFetched) {
        registryFetched = true;
        return { empty: false, size: 1, docs: [mockRegistryDoc] };
      }
      return { empty: true, size: 0, docs: [] };
    });

    // Mock artifact to return legalHold: true
    mockDoc.exists = true;
    mockDoc.data.mockReturnValue({
      moderation: { legalHold: true },
      status: "ACTIVE",
      playCount: 42,
      qualifiedPlayCount: 20,
    });

    await wrapped({ uid } as any);

    // Verify registry doc was deleted via bulkWriter
    expect(mockBulkWriter.delete).toHaveBeenCalledWith(mockRegistryDoc.ref);
    // Verify the artifact itself was NOT deleted or marked DELETED
    expect(mockBulkWriter.update).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: "DELETED" })
    );
  });

  // Scenario 13: User idempotency keys are removed
  it("Scenario 13: User idempotency keys collection is queried by userId", async () => {
    const uid = "idempotent_user";
    const wrapped = testEnv.wrap(myFunctions.onUserDeleted);

    let idempotencyQueried = false;
    mockCollection.where.mockImplementation((field: string, op: string, val: string) => {
      if (field === "userId" && val === uid) {
        idempotencyQueried = true;
      }
      return mockCollection;
    });

    await wrapped({ uid } as any);

    expect(mockFirestore.collection).toHaveBeenCalledWith("idempotency_keys");
    expect(idempotencyQueried).toBe(true);
  });

  // Scenario 14: Aggregate Artifact play counts survive account deletion
  it("Scenario 14: Aggregate playCount and qualifiedPlayCount are never cleared on surviving artifacts", async () => {
    const uid = "counter_user";
    const wrapped = testEnv.wrap(myFunctions.onUserDeleted);

    await wrapped({ uid } as any);

    // Verify terminal tombstone set to DELETED with 30-day TTL expiresAt
    expect(mockTombstoneSet).toHaveBeenCalledWith(
      expect.objectContaining({
        state: "DELETED",
        expiresAt: expect.anything(),
      }),
      { merge: true }
    );

    // Verify no updates modified playCount or qualifiedPlayCount
    const updateCalls = (mockBulkWriter.update as jest.Mock).mock.calls;
    for (const call of updateCalls) {
      const payload = call[1] as any;
      expect(payload).not.toHaveProperty("playCount");
      expect(payload).not.toHaveProperty("qualifiedPlayCount");
    }
  });

  // Scenario 11: Partial backend cleanup can be safely retried
  it("Scenario 11: Partial backend cleanup is idempotent and safe on retry", async () => {
    const uid = "retry_user";
    const wrapped = testEnv.wrap(myFunctions.onUserDeleted);

    // Run first time
    await wrapped({ uid } as any);

    // Simulate retry where tombstone was not yet marked DELETED (e.g. timeout on last step)
    mockTombstoneDoc = {
      exists: true,
      data: () => ({ state: "PENDING_DELETION" }),
    };

    await wrapped({ uid } as any);

    // Should complete cleanly and write DELETED
    expect(mockTombstoneSet).toHaveBeenCalledWith(
      expect.objectContaining({
        state: "DELETED",
      }),
      { merge: true }
    );
  });
});
