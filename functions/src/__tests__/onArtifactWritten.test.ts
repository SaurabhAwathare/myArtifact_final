import functionsTest from "firebase-functions-test";
import * as myFunctions from "../index";
import { describe, it, expect, beforeEach, jest } from "@jest/globals";

const testEnv = functionsTest();

const mockDocRef = (id: string, setFn?: any) => ({
  id,
  exists: true,
  data: () => ({}),
  ref: { id },
  set: setFn || jest.fn(),
  collection: jest.fn(() => ({
    doc: jest.fn((subId: string) => mockDocRef(subId, setFn))
  }))
});

const mockFirestore: any = {
  collection: jest.fn(() => mockFirestore),
  where: jest.fn(() => mockFirestore),
  count: jest.fn(() => mockFirestore),
  get: jest.fn(),
  doc: jest.fn((id: string) => mockDocRef(id)),
  runTransaction: jest.fn(async (cb: any) => cb({
    get: jest.fn(() => Promise.resolve({ exists: false, data: () => ({}) })),
    set: jest.fn((docRef: any, data: any, options: any) => {
      if (docRef && typeof docRef.set === "function") {
        docRef.set(data, options);
      }
    }),
  })),
};

jest.mock("firebase-admin", () => {
  return {
    initializeApp: jest.fn(),
    apps: [] as any[],
    firestore: Object.assign(() => mockFirestore, {
      FieldValue: {
        serverTimestamp: () => ({ timestamp: "now" }),
      },
      Timestamp: {
        now: () => ({ toMillis: () => 1000 }),
        fromDate: (d: Date) => ({ toMillis: () => d.getTime() })
      }
    }),
  };
});

describe("onUserProfileUpdated & onArtifactWritten", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("onUserProfileUpdated must NOT write artifactsCount or account totals to public profile", async () => {
    const uid = "user_123";
    const change = {
      before: { data: () => ({ anonymousId: "p1", artifactsCount: 10 }) },
      after: {
        data: () => ({
          anonymousId: "p1",
          anonymousName: "Quiet Voice",
          anonymousSigil: "sigil1",
          artifactsCount: 10 // Account count must NOT leak
        }),
        exists: true
      }
    } as any;

    const profileDocSetMock = jest.fn();
    mockFirestore.doc.mockImplementation((path: string) => mockDocRef(path, profileDocSetMock));

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(change, { params: { uid } });

    expect(profileDocSetMock).toHaveBeenCalled();
    const payload = profileDocSetMock.mock.calls[0][0] as any;

    // CRITICAL PRIVACY SAFETY ASSERTION:
    // artifactsCount MUST NOT be in the profile payload written by onUserProfileUpdated!
    expect(payload.artifactsCount).toBeUndefined();
    expect(payload.name).toBe("Quiet Voice");
  });

  it("onArtifactWritten updates profiles/{personaId} with exact count and timestamp", async () => {
    const change = {
      before: { exists: false, data: () => null } as any,
      after: {
        exists: true,
        updateTime: { toMillis: () => 2000 },
        data: () => ({
          status: "ACTIVE",
          isPublic: true,
          author: { anonymousId: "p1" }
        })
      } as any
    };

    mockFirestore.get.mockResolvedValueOnce({
      data: () => ({ count: 3 })
    });

    const transactionSetMock = jest.fn();
    mockFirestore.runTransaction.mockImplementation(async (cb: any) => {
      const mockTx = {
        get: (jest.fn() as any).mockResolvedValue({
          exists: true,
          data: () => ({ artifactsCountLastUpdated: { toMillis: () => 1000 } })
        }),
        set: transactionSetMock
      };
      await cb(mockTx);
    });

    const wrapped = testEnv.wrap(myFunctions.onArtifactWritten);
    await wrapped(change, { params: { artifactId: "art_1" } });

    expect(transactionSetMock).toHaveBeenCalled();
    const writePayload = transactionSetMock.mock.calls[0][1] as any;
    expect(writePayload.artifactsCount).toBe(3);
    expect(writePayload.artifactsCountLastUpdated.toMillis()).toBe(2000);
  });

  it("onArtifactWritten suppresses stale events where eventTimestamp <= existingLastUpdated", async () => {
    const change = {
      before: { exists: false, data: () => null } as any,
      after: {
        exists: true,
        updateTime: { toMillis: () => 1000 }, // Stale event timestamp
        data: () => ({
          status: "ACTIVE",
          isPublic: true,
          author: { anonymousId: "p1" }
        })
      } as any
    };

    mockFirestore.get.mockResolvedValueOnce({
      data: () => ({ count: 5 })
    });

    const transactionSetMock = jest.fn();
    mockFirestore.runTransaction.mockImplementation(async (cb: any) => {
      const mockTx = {
        get: (jest.fn() as any).mockResolvedValue({
          exists: true,
          data: () => ({ artifactsCountLastUpdated: { toMillis: () => 2000 } }) // Existing timestamp is NEWER
        }),
        set: transactionSetMock
      };
      await cb(mockTx);
    });

    const wrapped = testEnv.wrap(myFunctions.onArtifactWritten);
    await wrapped(change, { params: { artifactId: "art_1" } });

    // Transaction set should NOT have been called because 1000 <= 2000
    expect(transactionSetMock).not.toHaveBeenCalled();
  });
});
