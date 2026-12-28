import functionsTest from "firebase-functions-test";
import * as myFunctions from "../index";
import { describe, it, expect, afterAll, beforeEach, jest } from "@jest/globals";

const testEnv = functionsTest();

let docStore: Map<string, any>;

const createDocRef = (path: string) => ({
  path,
  get: jest.fn(async () => ({
    exists: docStore.has(path),
    data: () => docStore.get(path),
  })),
  update: jest.fn(async (data: any) => {
    docStore.set(path, { ...docStore.get(path), ...data });
  }),
});

const mockFirestore: any = {
  collection: jest.fn((colName: string) => ({
    doc: jest.fn((docId: string) => createDocRef(`${colName}/${docId}`)),
  })),
  doc: jest.fn((path: string) => createDocRef(path)),
  runTransaction: jest.fn(async (cb: any) => cb({
    get: jest.fn(async (ref: any) => {
      const path = typeof ref === "string" ? ref : ref.path;
      return {
        exists: docStore.has(path),
        data: () => docStore.get(path),
      };
    }),
    update: jest.fn((ref: any, data: any) => {
      const path = typeof ref === "string" ? ref : ref.path;
      const current = docStore.get(path) || {};
      const updated = { ...current };
      for (const [key, val] of Object.entries(data)) {
        if (key.includes(".")) {
          const parts = key.split(".");
          let obj = updated;
          for (let i = 0; i < parts.length - 1; i++) {
            obj[parts[i]] = { ...obj[parts[i]] };
            obj = obj[parts[i]];
          }
          obj[parts[parts.length - 1]] = val;
        } else {
          updated[key] = val;
        }
      }
      docStore.set(path, updated);
    }),
  })),
};

jest.mock("firebase-admin", () => {
  return {
    initializeApp: jest.fn(),
    apps: [] as any[],
    firestore: Object.assign(() => mockFirestore, {
      FieldValue: {
        serverTimestamp: () => ({ toMillis: () => Date.now() }),
        delete: () => "DELETE_FIELD",
      },
    }),
  };
});

describe("onUserIdentityReset", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    docStore = new Map<string, any>();
  });

  afterAll(() => {
    testEnv.cleanup();
  });

  it("should update lastCompletedIdentityVersion when identityResetVersion increases", async () => {
    const uid = "user_123";
    const change = {
      before: { data: () => ({ anonymousId: "usr_123", identityMetadata: { identityResetVersion: 1 } }), exists: true } as any,
      after: { data: () => ({ anonymousId: "usr_123", anonymousName: "New", identityMetadata: { identityResetVersion: 2 } }), exists: true } as any
    };

    docStore.set(`users/${uid}`, { identityMetadata: { identityResetVersion: 2, lastCompletedIdentityVersion: 1 } });

    const wrapped = testEnv.wrap(myFunctions.onUserIdentityReset);
    await wrapped(change, { params: { uid } });

    const updatedUser = docStore.get(`users/${uid}`);
    expect(updatedUser.identityMetadata.lastCompletedIdentityVersion).toBe(2);
  });

  it("should preserve existing version and skip update when new version is not greater than old version", async () => {
    const uid = "user_123";
    const change = {
      before: { data: () => ({ anonymousId: "usr_123", identityMetadata: { identityResetVersion: 2 } }), exists: true } as any,
      after: { data: () => ({ anonymousId: "usr_123", anonymousName: "New", identityMetadata: { identityResetVersion: 2 } }), exists: true } as any
    };

    const wrapped = testEnv.wrap(myFunctions.onUserIdentityReset);
    const result = await wrapped(change, { params: { uid } });

    expect(result).toBeNull();
  });
});
