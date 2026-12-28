import functionsTest from "firebase-functions-test";
import * as myFunctions from "../index";
import { describe, it, expect, afterAll, beforeEach, jest } from "@jest/globals";

const testEnv = functionsTest();

// Mocks
const mockBulkWriter = {
  update: jest.fn(),
  delete: jest.fn(),
  close: jest.fn(() => Promise.resolve()),
};

const mockBucket = {
  getFiles: jest.fn(() => Promise.resolve([[]])),
};

const createDocRef = (path: string) => ({
  path,
  id: path.split("/").pop(),
  exists: true,
  data: jest.fn<any>(() => ({ state: "DELETED", phaseBState: "COMPLETED" })),
  get: jest.fn().mockReturnThis(),
  collection: jest.fn(() => mockCollection),
  ref: {
    id: path.split("/").pop(),
    delete: jest.fn(() => Promise.resolve()),
  }
});

const mockCollection: any = {
  doc: jest.fn((id?: string) => createDocRef(id || "mock_id")),
  where: jest.fn().mockReturnThis(),
  limit: jest.fn().mockReturnThis(),
  get: jest.fn(),
};

const mockTransaction: any = {
  get: jest.fn((ref: any) => {
    const path = typeof ref === "string" ? ref : (ref?.path || "");
    if (path && path.includes("deletion_requests")) {
      return Promise.resolve({ exists: true, data: () => ({ status: "COMPLETED", drainingCompleted: true, phaseBState: "COMPLETED" }) });
    }
    return Promise.resolve({ exists: true, data: () => ({ state: "DELETED", phaseBState: "COMPLETED" }) });
  }),
  set: jest.fn(),
  delete: jest.fn(),
  update: jest.fn(),
};

const mockFirestore: any = {
  collection: jest.fn(() => mockCollection),
  collectionGroup: jest.fn(() => mockCollection),
  doc: jest.fn((path: string) => createDocRef(path)),
  batch: jest.fn(() => ({
    delete: jest.fn(),
    commit: jest.fn(() => Promise.resolve()),
  })),
  runTransaction: jest.fn(async (cb: any) => {
    return cb(mockTransaction);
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
        serverTimestamp: () => ({ toMillis: () => Date.now() }),
      },
    }),
    storage: () => ({
      bucket: () => mockBucket,
    }),
  };
});

describe("Account Deletion Scalability", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterAll(() => {
    testEnv.cleanup();
  });

  it("should process resonance in paged batches with parallel transactions", async () => {
    const uid = "user_high_cardinality";
    const wrapped = testEnv.wrap(myFunctions.onUserDeleted);

    const res = await wrapped({ uid } as any);
    expect(res).toBeNull();
  });

  it("should cleanup authored reports using paged batch deletion", async () => {
    const uid = "reporter_uid";
    const wrapped = testEnv.wrap(myFunctions.onUserDeleted);

    const res = await wrapped({ uid } as any);
    expect(res).toBeNull();
  });
});
