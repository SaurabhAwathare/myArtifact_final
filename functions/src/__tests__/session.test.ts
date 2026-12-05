import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import * as crypto from "crypto";
import {
  setActiveSessionClaim,
  assertActiveSession,
  claimFirstDeviceHandler,
  transferActiveSessionHandler,
} from "../session";
import { encodeCanonicalTlv, CanonicalTlvFields } from "../util/canonicalTlvEncoder";

// Generate deterministic test P-256 key pair
const testKeyPair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const TEST_P256_PUBLIC_KEY_BASE64 = testKeyPair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const TEST_DEVICE_KEY_ID = "key_test_123";

function createSignedTransferPayload(
  uid: string,
  activeSessionId: string,
  clientCorrelationId: string = "corr_123",
  overrides: Partial<CanonicalTlvFields> = {}
) {
  const timestamp = String(Date.now());
  const nonce = crypto.randomUUID();

  const fields: CanonicalTlvFields = {
    uid,
    activeSessionId,
    deviceKeyId: TEST_DEVICE_KEY_ID,
    operationName: "TRANSFER_ACTIVE_SESSION",
    operationVersion: "v1",
    endpoint: "transferActiveSession",
    timestamp,
    nonce,
    payloadHash: null,
    ...overrides,
  };

  const tlvBuf = encodeCanonicalTlv(fields);
  const signer = crypto.createSign("sha256");
  signer.update(tlvBuf);
  const sigBuf = signer.sign({ key: testKeyPair.privateKey, dsaEncoding: "der" });

  return {
    deviceName: "Pixel 9",
    clientCorrelationId,
    deviceKeyId: TEST_DEVICE_KEY_ID,
    devicePublicKey: TEST_P256_PUBLIC_KEY_BASE64,
    signature: sigBuf.toString("base64"),
    signatureMetadata: {
      deviceKeyId: fields.deviceKeyId,
      timestamp: fields.timestamp,
      nonce: fields.nonce,
      payloadHash: fields.payloadHash,
    },
  };
}

const mockUserRecord = {
  uid: "user_123",
  customClaims: { existingClaim: "true" },
};

const mockSetCustomUserClaims = jest.fn(() => Promise.resolve());
const mockGetUser = jest.fn(() => Promise.resolve(mockUserRecord));

const mockSettingsDocData = {
  activeSessionId: "session_authoritative_123",
  activeDeviceKeyId: TEST_DEVICE_KEY_ID,
  activeDevicePublicKey: TEST_P256_PUBLIC_KEY_BASE64,
  activeDeviceName: "Pixel 9",
  lastTransferCorrelationId: "corr_123",
};

let mockDocs: Map<string, any> = new Map();

function getMockDoc(path: string) {
  return {
    path,
    get: jest.fn(() => {
      const data = mockDocs.get(path);
      return Promise.resolve({
        exists: data !== undefined && data !== null,
        data: () => data,
      });
    }),
    set: jest.fn((data: any) => {
      mockDocs.set(path, data);
      return Promise.resolve();
    }),
    update: jest.fn((data: any) => {
      const existing = mockDocs.get(path) || {};
      mockDocs.set(path, { ...existing, ...data });
      return Promise.resolve();
    }),
  };
}

function getMockCollection(path: string) {
  const filters: Array<{ field: string; op: string; val: any }> = [];
  let limitVal: number | null = null;

  const colObj: any = {
    doc: (docId: string) => getMockDoc(`${path}/${docId}`),
    where: jest.fn((field: string, op: string, val: any) => {
      filters.push({ field, op, val });
      return colObj;
    }),
    limit: jest.fn((n: number) => {
      limitVal = n;
      return colObj;
    }),
    get: jest.fn(async () => {
      const matchingDocs: any[] = [];
      for (const [p, d] of mockDocs.entries()) {
        const subPath = p.substring(path.length + 1);
        if (p.startsWith(path + "/") && !subPath.includes("/")) {
          let match = true;
          for (const f of filters) {
            if (f.op === "==" && d[f.field] !== f.val) {
              match = false;
              break;
            }
          }
          if (match) {
            matchingDocs.push({
              id: p.split("/").pop(),
              ref: getMockDoc(p),
              data: () => d,
            });
          }
        }
      }
      const sliced = limitVal !== null ? matchingDocs.slice(0, limitVal) : matchingDocs;
      return { docs: sliced, empty: sliced.length === 0 };
    }),
  };
  return colObj;
}

const mockFirestore = {
  collection: jest.fn((collName: string) => getMockCollection(collName)),
  doc: jest.fn((path: string) => getMockDoc(path)),
  runTransaction: jest.fn(async (cb: any) => {
    return cb({
      get: jest.fn(async (ref: any) => {
        return ref.get();
      }),
      set: jest.fn((ref: any, data: any) => {
        const path = typeof ref === "string" ? ref : ref.path || "users/user_123/private/settings";
        const existing = mockDocs.get(path) || {};
        mockDocs.set(path, { ...existing, ...data });
        return Promise.resolve();
      }),
      update: jest.fn((ref: any, data: any) => {
        const path = typeof ref === "string" ? ref : ref.path || "users/user_123/private/settings";
        const existing = mockDocs.get(path) || {};
        mockDocs.set(path, { ...existing, ...data });
        return Promise.resolve();
      }),
    });
  }),
};

jest.mock("firebase-admin", () => {
  return {
    initializeApp: jest.fn(),
    apps: [] as any[],
    auth: () => ({
      getUser: mockGetUser,
      setCustomUserClaims: mockSetCustomUserClaims,
    }),
    firestore: Object.assign(() => mockFirestore, {
      FieldValue: {
        serverTimestamp: () => "SERVER_TIMESTAMP",
      },
    }),
  };
});

describe("Session Management Cloud Functions", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDocs.clear();
    mockDocs.set("users/user_123/private/settings", { ...mockSettingsDocData });
  });

  describe("setActiveSessionClaim", () => {
    it("preserves existing custom claims while adding activeSessionId", async () => {
      await setActiveSessionClaim("user_123", "session_authoritative_123");

      expect(mockGetUser).toHaveBeenCalledWith("user_123");
      expect(mockSetCustomUserClaims).toHaveBeenCalledWith("user_123", {
        existingClaim: "true",
        activeSessionId: "session_authoritative_123",
      });
    });

    it("prevents stale custom claim update if Firestore activeSessionId has changed", async () => {
      mockDocs.set("users/user_123/private/settings", {
        activeSessionId: "session_newer_999",
      });

      await setActiveSessionClaim("user_123", "session_stale_111");

      expect(mockSetCustomUserClaims).not.toHaveBeenCalled();
    });
  });

  describe("assertActiveSession", () => {
    it("rejects unauthenticated requests", async () => {
      const context = { auth: null } as any;
      await expect(assertActiveSession(context)).rejects.toThrow(
        "Authentication required."
      );
    });

    it("rejects requests missing activeSessionId claim", async () => {
      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      await expect(assertActiveSession(context)).rejects.toThrow(
        "Active session claim missing or unverified."
      );
    });

    it("rejects request if settings doc does not exist", async () => {
      mockDocs.delete("users/user_123/private/settings");
      const context = {
        auth: { uid: "user_123", token: { activeSessionId: "session_authoritative_123" } },
      } as any;
      await expect(assertActiveSession(context)).rejects.toThrow(
        "Active session settings document not found."
      );
    });

    it("rejects request if settings activeSessionId is null or missing", async () => {
      mockDocs.set("users/user_123/private/settings", { activeSessionId: null });
      const context = {
        auth: { uid: "user_123", token: { activeSessionId: "session_authoritative_123" } },
      } as any;
      await expect(assertActiveSession(context)).rejects.toThrow(
        "Session revoked or active session mismatch."
      );
    });

    it("rejects request if token activeSessionId does not match Firestore", async () => {
      const context = {
        auth: { uid: "user_123", token: { activeSessionId: "session_stale" } },
      } as any;
      await expect(assertActiveSession(context)).rejects.toThrow(
        "Session revoked or active session mismatch."
      );
    });

    it("rejects request if user account is tombstoned / deleting", async () => {
      mockDocs.set("deleted_users/user_123", { state: "DELETED" });
      const context = {
        auth: {
          uid: "user_123",
          token: { activeSessionId: "session_authoritative_123" },
        },
      } as any;
      await expect(assertActiveSession(context)).rejects.toThrow(
        "User account deleted or deletion in progress."
      );
    });

    it("succeeds if token activeSessionId matches live Firestore activeSessionId", async () => {
      const context = {
        auth: {
          uid: "user_123",
          token: { activeSessionId: "session_authoritative_123" },
        },
      } as any;
      const uid = await assertActiveSession(context);
      expect(uid).toBe("user_123");
    });
  });

  describe("claimFirstDeviceHandler", () => {
    it("returns SESSION_EXISTS if an active session already exists in Firestore", async () => {
      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      const result = await claimFirstDeviceHandler(
        { deviceName: "Device B" },
        context
      );

      expect(result.status).toBe("SESSION_EXISTS");
      expect(result.activeSessionId).toBe("session_authoritative_123");
      expect(result.activeDeviceName).toBe("Pixel 9");
      expect(mockSetCustomUserClaims).not.toHaveBeenCalled();
    });

    it("rejects claimFirstDevice if user account is tombstoned", async () => {
      mockDocs.set("deleted_users/user_123", { state: "PENDING" });
      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      await expect(
        claimFirstDeviceHandler({ deviceName: "Device A" }, context)
      ).rejects.toThrow("User account deleted or deletion in progress.");
    });

    it("claims device successfully if no active session exists", async () => {
      mockDocs.set("users/user_123/private/settings", { activeSessionId: null });

      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      const result = await claimFirstDeviceHandler(
        { deviceName: "Device A" },
        context
      );

      expect(result.status).toBe("CLAIM_SUCCESS");
      expect(result.activeSessionId).toBeDefined();
      expect(result.deviceName).toBe("Device A");
      expect(mockSetCustomUserClaims).toHaveBeenCalledWith(
        "user_123",
        expect.objectContaining({
          activeSessionId: result.activeSessionId,
        })
      );
    });
  });

  describe("transferActiveSessionHandler", () => {
    it("rejects transferActiveSession if user account is tombstoned", async () => {
      mockDocs.set("deleted_users/user_123", { state: "DELETED" });
      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      const payload = createSignedTransferPayload("user_123", "session_authoritative_123", "corr_123");
      await expect(
        transferActiveSessionHandler(payload, context)
      ).rejects.toThrow("User account deleted or deletion in progress.");
    });

    it("performs transfer idempotently when same clientCorrelationId is supplied", async () => {
      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      const payload = createSignedTransferPayload("user_123", "session_authoritative_123", "corr_123");
      const result = await transferActiveSessionHandler(payload, context);

      expect(result.status).toBe("TRANSFER_SUCCESS");
      expect(result.activeSessionId).toBe("session_authoritative_123");
      expect(result.isRetry).toBe(true);
      expect(mockSetCustomUserClaims).toHaveBeenCalledWith(
        "user_123",
        expect.objectContaining({
          activeSessionId: "session_authoritative_123",
        })
      );
    });

    it("creates a new session and updates custom claim for a new transfer request", async () => {
      mockDocs.set("users/user_123/private/settings", {
        activeSessionId: "old_session",
        activeDeviceKeyId: TEST_DEVICE_KEY_ID,
        activeDevicePublicKey: TEST_P256_PUBLIC_KEY_BASE64,
        lastTransferCorrelationId: "old_corr",
      });

      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      const payload = createSignedTransferPayload("user_123", "old_session", "new_corr_999");
      const result = await transferActiveSessionHandler(payload, context);

      expect(result.status).toBe("TRANSFER_SUCCESS");
      expect(result.activeSessionId).toBeDefined();
      expect(result.activeSessionId).not.toBe("old_session");
      expect(result.isRetry).toBe(false);
      expect(mockSetCustomUserClaims).toHaveBeenCalledWith(
        "user_123",
        expect.objectContaining({
          activeSessionId: result.activeSessionId,
        })
      );
    });

    it("re-binds active RESERVED draft reservations while ignoring PUBLISHED reservations and top-level artifacts", async () => {
      mockDocs.set("users/user_123/private/settings", {
        activeSessionId: "old_session",
        activeDeviceKeyId: TEST_DEVICE_KEY_ID,
        activeDevicePublicKey: TEST_P256_PUBLIC_KEY_BASE64,
        lastTransferCorrelationId: "old_corr",
      });
      mockDocs.set("users/user_123/private/published_artifacts/artifacts/draft_1", {
        status: "RESERVED",
        activeSessionId: "old_session",
      });
      mockDocs.set("users/user_123/private/published_artifacts/artifacts/draft_2", {
        status: "PUBLISHED",
        activeSessionId: "old_session",
      });
      mockDocs.set("artifacts/art_published_1", {
        userId: "user_123",
        activeSessionId: "old_session",
      });

      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      const payload = createSignedTransferPayload("user_123", "old_session", "new_corr_multi");
      const result = await transferActiveSessionHandler(payload, context);

      expect(result.status).toBe("TRANSFER_SUCCESS");
      const newSession = result.activeSessionId;

      const draft1Data = mockDocs.get("users/user_123/private/published_artifacts/artifacts/draft_1");
      const draft2Data = mockDocs.get("users/user_123/private/published_artifacts/artifacts/draft_2");
      const artData = mockDocs.get("artifacts/art_published_1");

      expect(draft1Data.activeSessionId).toBe(newSession);
      expect(draft2Data.activeSessionId).toBe("old_session");
      expect(artData.activeSessionId).toBe("old_session");
    });

    it("bounds transaction operations within 52 reads and 51 writes even with max supported active reservations (50)", async () => {
      mockDocs.set("users/user_123/private/settings", {
        activeSessionId: "old_session",
        activeDeviceKeyId: TEST_DEVICE_KEY_ID,
        activeDevicePublicKey: TEST_P256_PUBLIC_KEY_BASE64,
        lastTransferCorrelationId: "old_corr",
      });

      for (let i = 0; i < 50; i++) {
        mockDocs.set(`users/user_123/private/published_artifacts/artifacts/reserved_${i}`, {
          status: "RESERVED",
          activeSessionId: "old_session",
        });
      }
      for (let i = 0; i < 100; i++) {
        mockDocs.set(`users/user_123/private/published_artifacts/artifacts/published_${i}`, {
          status: "PUBLISHED",
          activeSessionId: "old_session",
        });
      }

      let readOpsCount = 0;
      let writeOpsCount = 0;

      mockFirestore.runTransaction.mockImplementationOnce(async (cb: any) => {
        return cb({
          get: jest.fn(async (ref: any) => {
            readOpsCount++;
            return ref.get();
          }),
          set: jest.fn((ref: any, data: any) => {
            writeOpsCount++;
            const path = typeof ref === "string" ? ref : ref.path || "users/user_123/private/settings";
            const existing = mockDocs.get(path) || {};
            mockDocs.set(path, { ...existing, ...data });
            return Promise.resolve();
          }),
          update: jest.fn((ref: any, data: any) => {
            writeOpsCount++;
            const path = typeof ref === "string" ? ref : ref.path || "users/user_123/private/settings";
            const existing = mockDocs.get(path) || {};
            mockDocs.set(path, { ...existing, ...data });
            return Promise.resolve();
          }),
        });
      });

      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      const payload = createSignedTransferPayload("user_123", "old_session", "new_corr_bounded");
      const result = await transferActiveSessionHandler(payload, context);

      expect(result.status).toBe("TRANSFER_SUCCESS");
      expect(readOpsCount).toBeLessThanOrEqual(5);
      expect(writeOpsCount).toBe(52); // 1 nonce + 1 settings + 50 RESERVED
      expect(writeOpsCount).toBeLessThan(500);
    });

    it("fails transaction safely if transaction throws error", async () => {
      mockFirestore.runTransaction.mockImplementationOnce(async () => {
        throw new Error("Firestore transaction failed due to contention");
      });

      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      const payload = createSignedTransferPayload("user_123", "session_authoritative_123", "corr_fail_tx");
      await expect(
        transferActiveSessionHandler(payload, context)
      ).rejects.toThrow();
    });
  });
});
