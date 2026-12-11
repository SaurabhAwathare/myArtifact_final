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
      get: jest.fn((ref: any) => {
        if (ref?.path?.includes("deleted_users")) {
          return Promise.resolve(mockTombstoneDoc);
        }
        return Promise.resolve(mockDoc);
      }),
      set: jest.fn((ref: any, data: any, options?: any) => {
        if (ref?.path?.includes("deleted_users")) {
          mockTombstoneSet(data, options);
        }
      }),
      update: jest.fn(),
      delete: jest.fn(),
    });
  }),
  recursiveDelete: jest.fn(() => Promise.resolve()),
  bulkWriter: jest.fn(() => mockBulkWriter),
};

jest.mock("firebase-admin", () => {
  return {
    initializeApp: jest.fn(),
    apps: [] as any[],
    firestore: Object.assign(() => mockFirestore, {
      FieldValue: {
        increment: (n: number) => ({ increment: n }),
        serverTimestamp: () => ({ timestamp: "now" }),
        delete: () => ({ delete: true }),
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
    auth: () => ({
      deleteUser: jest.fn(),
    }),
    storage: () => ({
      bucket: () => mockBucket,
    }),
  };
});

let mockTombstoneDoc = {
  exists: false,
  data: () => ({ state: "PENDING_DELETION" }),
};
const mockTombstoneSet = jest.fn();

describe("Milestone 1: Cloud Functions Deletion Safeguards (Milestone 4.1.1 update)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTombstoneDoc = {
      exists: false,
      data: () => ({ state: "PENDING_DELETION" }),
    };
  });

  afterAll(() => {
    testEnv.cleanup();
  });

  it("Scenario 12: Duplicate deletion trigger fast-path exits if already DELETED", async () => {
    const uid = "already_deleted_user";
    mockTombstoneDoc = {
      exists: true,
      data: () => ({ state: "DELETED" }),
    };

    const wrapped = testEnv.wrap(myFunctions.onUserDeleted);
    await wrapped({ uid } as any);

    expect(mockFirestore.recursiveDelete).not.toHaveBeenCalled();
    expect(mockBucket.getFiles).not.toHaveBeenCalled();
  });

  it("Scenario 10: Unexpected Auth deletion does not execute destructive purge", async () => {
    const uid = "legal_hold_user";
    const wrapped = testEnv.wrap(myFunctions.onUserDeleted);

    await wrapped({ uid } as any);

    expect(mockTombstoneSet).toHaveBeenCalledWith(
      expect.objectContaining({
        state: "UNEXPECTED_AUTH_DELETION",
      }),
      { merge: true }
    );
    expect(mockFirestore.recursiveDelete).not.toHaveBeenCalled();
    expect(mockBucket.getFiles).not.toHaveBeenCalled();
  });

  it("Scenario 13: Authorized completed deletion is acknowledged idempotently", async () => {
    const uid = "idempotent_user";
    mockTombstoneDoc = {
      exists: true,
      data: () => ({ state: "DELETED" }),
    };

    const wrapped = testEnv.wrap(myFunctions.onUserDeleted);
    await wrapped({ uid } as any);

    expect(mockFirestore.recursiveDelete).not.toHaveBeenCalled();
  });

  it("Scenario 14: Duplicate recovery attempts do not execute destructive purge", async () => {
    const uid = "counter_user";
    mockTombstoneDoc = {
      exists: true,
      data: () => ({ state: "UNEXPECTED_AUTH_DELETION" }),
    };

    const wrapped = testEnv.wrap(myFunctions.onUserDeleted);
    await wrapped({ uid } as any);

    expect(mockFirestore.recursiveDelete).not.toHaveBeenCalled();
    expect(mockBucket.getFiles).not.toHaveBeenCalled();
  });

  it("Scenario 11: Retried unexpected Auth deletion event exits cleanly", async () => {
    const uid = "retry_user";
    mockTombstoneDoc = {
      exists: true,
      data: () => ({ state: "UNEXPECTED_AUTH_DELETION" }),
    };

    const wrapped = testEnv.wrap(myFunctions.onUserDeleted);
    await wrapped({ uid } as any);

    expect(mockFirestore.recursiveDelete).not.toHaveBeenCalled();
  });
});
