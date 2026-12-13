import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import * as crypto from "crypto";
import {
  setActiveSessionClaim,
  assertActiveSession,
  claimFirstDeviceHandler,
  transferActiveSessionHandler,
} from "../session";
import { encodeCanonicalTlv, CanonicalTlvFields } from "../util/canonicalTlvEncoder";

// Distinct P-256 Key Pairs for Device A (enrolled), Device B (transferring), and Unrelated Key
const deviceAKeyPair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const PK_A_BASE64 = deviceAKeyPair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const KEY_ID_A = "key_device_A";

const deviceBKeyPair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const PK_B_BASE64 = deviceBKeyPair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const KEY_ID_B = "key_device_B";

const unrelatedKeyPair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });

// Legacy single-key alias for claimFirstDevice tests
const TEST_P256_PUBLIC_KEY_BASE64 = PK_A_BASE64;
const TEST_DEVICE_KEY_ID = KEY_ID_A;

function createSignedTransferPayload(
  uid: string,
  activeSessionId: string,
  clientCorrelationId: string = "corr_123",
  signingPrivateKey: crypto.KeyObject = deviceBKeyPair.privateKey,
  publicKeyValue: string = PK_B_BASE64,
  deviceKeyIdValue: string = KEY_ID_B,
  overrides: Partial<CanonicalTlvFields> = {}
) {
  const timestamp = String(Date.now());
  const nonce = crypto.randomUUID();

  const fields: CanonicalTlvFields = {
    uid,
    activeSessionId,
    deviceKeyId: deviceKeyIdValue,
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
  const sigBuf = signer.sign({ key: signingPrivateKey, dsaEncoding: "der" });

  return {
    deviceName: "Pixel 9 (Device B)",
    clientCorrelationId,
    deviceKeyId: deviceKeyIdValue,
    devicePublicKey: publicKeyValue,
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

    it("rejects claimFirstDevice if user account is tombstoned (initial and retry)", async () => {
      mockDocs.set("users/user_123/private/settings", {
        activeSessionId: "session_claim_1",
        activeDeviceName: "Device A",
        lastClaimCorrelationId: "corr_claim_1",
        lastClaimSessionId: "session_claim_1",
        lastClaimUid: "user_123",
      });
      mockDocs.set("deleted_users/user_123", { state: "PENDING" });
      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      await expect(
        claimFirstDeviceHandler({ deviceName: "Device A", clientCorrelationId: "corr_claim_1" }, context)
      ).rejects.toThrow("User account deleted or deletion in progress.");
      expect(mockSetCustomUserClaims).not.toHaveBeenCalled();
    });

    it("claims device successfully if no active session exists and persists dedicated claim correlation fields", async () => {
      mockDocs.set("users/user_123/private/settings", { activeSessionId: null });
      mockDocs.set("users/user_123/private/published_artifacts/artifacts/res_1", {
        status: "RESERVED",
        activeSessionId: "stale_session",
      });

      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      const result = await claimFirstDeviceHandler(
        { deviceName: "Device A", clientCorrelationId: "corr_claim_first_1" },
        context
      );

      expect(result.status).toBe("CLAIM_SUCCESS");
      expect(result.activeSessionId).toBeDefined();
      expect(result.deviceName).toBe("Device A");
      expect(result.isRetry).toBe(false);
      expect(mockSetCustomUserClaims).toHaveBeenCalledWith(
        "user_123",
        expect.objectContaining({
          existingClaim: "true",
          activeSessionId: result.activeSessionId,
        })
      );

      const settings = mockDocs.get("users/user_123/private/settings");
      expect(settings.activeSessionId).toBe(result.activeSessionId);
      expect(settings.lastClaimCorrelationId).toBe("corr_claim_first_1");
      expect(settings.lastClaimSessionId).toBe(result.activeSessionId);
      expect(settings.lastClaimUid).toBe("user_123");
      expect(settings.lastTransferCorrelationId).toBeUndefined();

      const resDoc = mockDocs.get("users/user_123/private/published_artifacts/artifacts/res_1");
      expect(resDoc.activeSessionId).toBe(result.activeSessionId);
    });

    it("fails without false success when setActiveSessionClaim fails, and recovers original session on retry with same correlation ID", async () => {
      mockDocs.delete("users/user_123/private/settings");
      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;

      // Simulate Auth custom-claim failure after Firestore transaction commits
      mockSetCustomUserClaims.mockRejectedValueOnce(new Error("Transient Auth outage"));

      await expect(
        claimFirstDeviceHandler(
          { deviceName: "Device A", clientCorrelationId: "corr_claim_retry_1" },
          context
        )
      ).rejects.toThrow("Failed to assert active session claim on auth token.");

      // Firestore transaction already committed the session
      const committedSettings = mockDocs.get("users/user_123/private/settings");
      const originalSessionId = committedSettings?.activeSessionId;
      expect(originalSessionId).toBeDefined();
      expect(committedSettings?.lastClaimCorrelationId).toBe("corr_claim_retry_1");
      expect(committedSettings?.lastClaimSessionId).toBe(originalSessionId);

      // Retry with the same correlation ID recovers original session and reasserts Auth claim
      const retryResult = await claimFirstDeviceHandler(
        { deviceName: "Device A", clientCorrelationId: "corr_claim_retry_1" },
        context
      );

      expect(retryResult.status).toBe("CLAIM_SUCCESS");
      expect(retryResult.activeSessionId).toBe(originalSessionId);
      expect(retryResult.deviceName).toBe("Device A");
      expect(retryResult.isRetry).toBe(true);

      // Verify no second session ID was generated and Auth claim was reasserted
      const settingsAfterRetry = mockDocs.get("users/user_123/private/settings");
      expect(settingsAfterRetry.activeSessionId).toBe(originalSessionId);
      expect(mockSetCustomUserClaims).toHaveBeenLastCalledWith(
        "user_123",
        expect.objectContaining({
          existingClaim: "true",
          activeSessionId: originalSessionId,
        })
      );
    });

    it("does not produce false success if retry claim update also fails", async () => {
      mockDocs.set("users/user_123/private/settings", {
        activeSessionId: "session_claim_existing",
        activeDeviceName: "Device A",
        lastClaimCorrelationId: "corr_claim_fail_twice",
        lastClaimSessionId: "session_claim_existing",
        lastClaimUid: "user_123",
      });

      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      mockSetCustomUserClaims.mockRejectedValueOnce(new Error("Auth still unavailable"));

      await expect(
        claimFirstDeviceHandler(
          { deviceName: "Device A", clientCorrelationId: "corr_claim_fail_twice" },
          context
        )
      ).rejects.toThrow("Failed to assert active session claim on auth token.");
    });

    it("recovers safely on retry after a successful claim and lost HTTP response", async () => {
      mockDocs.delete("users/user_123/private/settings");
      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;

      const firstResult = await claimFirstDeviceHandler(
        { deviceName: "Pixel 9", clientCorrelationId: "corr_lost_http" },
        context
      );
      expect(firstResult.status).toBe("CLAIM_SUCCESS");
      expect(firstResult.isRetry).toBe(false);

      // Client never received HTTP response and retries with the same correlation ID
      const retryResult = await claimFirstDeviceHandler(
        { deviceName: "Pixel 9", clientCorrelationId: "corr_lost_http" },
        context
      );
      expect(retryResult.status).toBe("CLAIM_SUCCESS");
      expect(retryResult.activeSessionId).toBe(firstResult.activeSessionId);
      expect(retryResult.isRetry).toBe(true);
      expect(mockSetCustomUserClaims).toHaveBeenCalledTimes(2);
      expect(mockSetCustomUserClaims).toHaveBeenNthCalledWith(
        2,
        "user_123",
        expect.objectContaining({ activeSessionId: firstResult.activeSessionId })
      );
    });

    it("returns SESSION_EXISTS for a different correlation ID and does not overwrite active session", async () => {
      mockDocs.delete("users/user_123/private/settings");
      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;

      const firstResult = await claimFirstDeviceHandler(
        { deviceName: "Device A", clientCorrelationId: "corr_device_a" },
        context
      );
      mockSetCustomUserClaims.mockClear();

      const otherResult = await claimFirstDeviceHandler(
        { deviceName: "Device A", clientCorrelationId: "corr_different_op" },
        context
      );

      expect(otherResult.status).toBe("SESSION_EXISTS");
      expect(otherResult.activeSessionId).toBe(firstResult.activeSessionId);
      expect(mockSetCustomUserClaims).not.toHaveBeenCalled();
    });

    it("prevents a different device from taking over an existing session through the retry path", async () => {
      mockDocs.delete("users/user_123/private/settings");
      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;

      const firstResult = await claimFirstDeviceHandler(
        { deviceName: "Pixel 9", clientCorrelationId: "corr_pixel_9" },
        context
      );
      mockSetCustomUserClaims.mockClear();

      // Different device with different correlation ID
      const otherDeviceResult = await claimFirstDeviceHandler(
        { deviceName: "Galaxy S24", clientCorrelationId: "corr_galaxy_s24" },
        context
      );
      expect(otherDeviceResult.status).toBe("SESSION_EXISTS");
      expect(otherDeviceResult.activeSessionId).toBe(firstResult.activeSessionId);
      expect(otherDeviceResult.activeDeviceName).toBe("Pixel 9");
      expect(mockSetCustomUserClaims).not.toHaveBeenCalled();

      // Different device attempting to replay the original correlation ID
      const replayFromOtherDevice = await claimFirstDeviceHandler(
        { deviceName: "Galaxy S24", clientCorrelationId: "corr_pixel_9" },
        context
      );
      expect(replayFromOtherDevice.status).toBe("SESSION_EXISTS");
      expect(replayFromOtherDevice.activeSessionId).toBe(firstResult.activeSessionId);
      expect(replayFromOtherDevice.activeDeviceName).toBe("Pixel 9");
      expect(mockSetCustomUserClaims).not.toHaveBeenCalled();
    });

    it("rejects old claim correlation ID as SESSION_EXISTS after session has been transferred", async () => {
      mockDocs.set("users/user_123/private/settings", {
        activeSessionId: null,
        activeDeviceKeyId: TEST_DEVICE_KEY_ID,
        activeDevicePublicKey: TEST_P256_PUBLIC_KEY_BASE64,
      });
      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;

      const claimRes = await claimFirstDeviceHandler(
        { deviceName: "Device A", clientCorrelationId: "corr_initial_claim" },
        context
      );
      const transferPayload = createSignedTransferPayload(
        "user_123",
        claimRes.activeSessionId,
        "corr_transfer_after_claim"
      );
      const transferRes = await transferActiveSessionHandler(transferPayload, context);
      expect(transferRes.status).toBe("TRANSFER_SUCCESS");
      expect(transferRes.activeSessionId).not.toBe(claimRes.activeSessionId);

      mockSetCustomUserClaims.mockClear();

      // Retrying original claim correlation ID must NOT recover or hijack the transferred session
      const staleClaimRetry = await claimFirstDeviceHandler(
        { deviceName: "Device A", clientCorrelationId: "corr_initial_claim" },
        context
      );
      expect(staleClaimRetry.status).toBe("SESSION_EXISTS");
      expect(staleClaimRetry.activeSessionId).toBe(transferRes.activeSessionId);
      expect(mockSetCustomUserClaims).not.toHaveBeenCalled();
    });

    it("does not allow existing transfer correlation IDs to qualify as first-device claim retries", async () => {
      // mockSettingsDocData already has activeSessionId: "session_authoritative_123" and lastTransferCorrelationId: "corr_123"
      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;

      const result = await claimFirstDeviceHandler(
        { deviceName: "Pixel 9", clientCorrelationId: "corr_123" },
        context
      );

      expect(result.status).toBe("SESSION_EXISTS");
      expect(result.activeSessionId).toBe("session_authoritative_123");
      expect(mockSetCustomUserClaims).not.toHaveBeenCalled();
    });

    it("handles concurrent duplicate claim requests without generating competing sessions", async () => {
      mockDocs.delete("users/user_123/private/settings");
      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;

      // Simulate Firestore optimistic concurrency: both transactions read empty state initially,
      // tx1 commits first, tx2 aborts on contention and retries seeing tx1's committed state.
      let txCounter = 0;
      let releaseTx1Commit: (() => void) | null = null;
      const tx1ReadDone = new Promise<void>((resolve) => {
        releaseTx1Commit = resolve;
      });
      let tx2StartedRead = false;

      mockFirestore.runTransaction.mockImplementation(async (cb: any) => {
        const myIndex = ++txCounter;
        if (myIndex === 1) {
          // Run tx1 read, wait until tx2 also reads empty state, then commit tx1
          const stagedWrites: Array<() => void> = [];
          const result = await cb({
            get: jest.fn(async (ref: any) => ref.get()),
            set: jest.fn((ref: any, data: any) => {
              const path = typeof ref === "string" ? ref : ref.path;
              stagedWrites.push(() => {
                const existing = mockDocs.get(path) || {};
                mockDocs.set(path, { ...existing, ...data });
              });
              return Promise.resolve();
            }),
            update: jest.fn((ref: any, data: any) => {
              const path = typeof ref === "string" ? ref : ref.path;
              stagedWrites.push(() => {
                const existing = mockDocs.get(path) || {};
                mockDocs.set(path, { ...existing, ...data });
              });
              return Promise.resolve();
            }),
          });
          // Wait briefly for tx2 to perform its initial stale read before tx1 commits
          while (!tx2StartedRead) {
            await new Promise((r) => setTimeout(r, 1));
          }
          for (const write of stagedWrites) write();
          releaseTx1Commit?.();
          return result;
        } else {
          // Attempt 1: reads empty state before tx1 commits, hits contention, retries
          await cb({
            get: jest.fn(async (ref: any) => {
              const snap = await ref.get();
              tx2StartedRead = true;
              return snap;
            }),
            set: jest.fn(),
            update: jest.fn(),
          });
          await tx1ReadDone;
          // Attempt 2 (Firestore automatic retry after contention): sees tx1's committed state
          return cb({
            get: jest.fn(async (ref: any) => ref.get()),
            set: jest.fn((ref: any, data: any) => {
              const path = typeof ref === "string" ? ref : ref.path;
              const existing = mockDocs.get(path) || {};
              mockDocs.set(path, { ...existing, ...data });
              return Promise.resolve();
            }),
            update: jest.fn((ref: any, data: any) => {
              const path = typeof ref === "string" ? ref : ref.path;
              const existing = mockDocs.get(path) || {};
              mockDocs.set(path, { ...existing, ...data });
              return Promise.resolve();
            }),
          });
        }
      });

      try {
        const [res1, res2] = await Promise.all([
          claimFirstDeviceHandler(
            { deviceName: "Device A", clientCorrelationId: "corr_concurrent_dup" },
            context
          ),
          claimFirstDeviceHandler(
            { deviceName: "Device A", clientCorrelationId: "corr_concurrent_dup" },
            context
          ),
        ]);

        expect(res1.status).toBe("CLAIM_SUCCESS");
        expect(res2.status).toBe("CLAIM_SUCCESS");
        expect(res1.activeSessionId).toBe(res2.activeSessionId);
        expect(res1.isRetry).toBe(false);
        expect(res2.isRetry).toBe(true);
        expect(mockDocs.get("users/user_123/private/settings").activeSessionId).toBe(res1.activeSessionId);
      } finally {
        mockFirestore.runTransaction.mockImplementation(async (cb: any) => {
          return cb({
            get: jest.fn(async (ref: any) => ref.get()),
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
        });
      }
    });

    it("handles concurrent requests from different correlation IDs by admitting winner and returning SESSION_EXISTS to loser", async () => {
      mockDocs.delete("users/user_123/private/settings");
      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;

      let txCounter = 0;
      let releaseTx1Commit: (() => void) | null = null;
      const tx1Committed = new Promise<void>((resolve) => {
        releaseTx1Commit = resolve;
      });
      let tx2StartedRead = false;

      mockFirestore.runTransaction.mockImplementation(async (cb: any) => {
        const myIndex = ++txCounter;
        if (myIndex === 1) {
          const stagedWrites: Array<() => void> = [];
          const result = await cb({
            get: jest.fn(async (ref: any) => ref.get()),
            set: jest.fn((ref: any, data: any) => {
              const path = typeof ref === "string" ? ref : ref.path;
              stagedWrites.push(() => {
                const existing = mockDocs.get(path) || {};
                mockDocs.set(path, { ...existing, ...data });
              });
              return Promise.resolve();
            }),
            update: jest.fn((ref: any, data: any) => {
              const path = typeof ref === "string" ? ref : ref.path;
              stagedWrites.push(() => {
                const existing = mockDocs.get(path) || {};
                mockDocs.set(path, { ...existing, ...data });
              });
              return Promise.resolve();
            }),
          });
          while (!tx2StartedRead) {
            await new Promise((r) => setTimeout(r, 1));
          }
          for (const write of stagedWrites) write();
          releaseTx1Commit?.();
          return result;
        } else {
          await cb({
            get: jest.fn(async (ref: any) => {
              const snap = await ref.get();
              tx2StartedRead = true;
              return snap;
            }),
            set: jest.fn(),
            update: jest.fn(),
          });
          await tx1Committed;
          return cb({
            get: jest.fn(async (ref: any) => ref.get()),
            set: jest.fn((ref: any, data: any) => {
              const path = typeof ref === "string" ? ref : ref.path;
              const existing = mockDocs.get(path) || {};
              mockDocs.set(path, { ...existing, ...data });
              return Promise.resolve();
            }),
            update: jest.fn((ref: any, data: any) => {
              const path = typeof ref === "string" ? ref : ref.path;
              const existing = mockDocs.get(path) || {};
              mockDocs.set(path, { ...existing, ...data });
              return Promise.resolve();
            }),
          });
        }
      });

      try {
        const [res1, res2] = await Promise.all([
          claimFirstDeviceHandler(
            { deviceName: "Device A", clientCorrelationId: "corr_winner" },
            context
          ),
          claimFirstDeviceHandler(
            { deviceName: "Device B", clientCorrelationId: "corr_loser" },
            context
          ),
        ]);

        expect(res1.status).toBe("CLAIM_SUCCESS");
        expect(res2.status).toBe("SESSION_EXISTS");
        expect(res2.activeSessionId).toBe(res1.activeSessionId);
        expect(res2.activeDeviceName).toBe("Device A");
        expect(mockDocs.get("users/user_123/private/settings").activeSessionId).toBe(res1.activeSessionId);
      } finally {
        mockFirestore.runTransaction.mockImplementation(async (cb: any) => {
          return cb({
            get: jest.fn(async (ref: any) => ref.get()),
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
        });
      }
    });
  });

  describe("transferActiveSessionHandler", () => {
    it("1. Valid signature from SK_B against PK_B succeeds", async () => {
      mockDocs.set("users/user_123/private/settings", {
        activeSessionId: "session_A_123",
        activeDeviceKeyId: KEY_ID_A,
        activeDevicePublicKey: PK_A_BASE64,
        lastTransferCorrelationId: "old_corr",
      });

      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      const payload = createSignedTransferPayload("user_123", "session_A_123", "corr_b_valid", deviceBKeyPair.privateKey, PK_B_BASE64, KEY_ID_B);
      const result = await transferActiveSessionHandler(payload, context);

      expect(result.status).toBe("TRANSFER_SUCCESS");
      expect(result.activeSessionId).toBeDefined();
      expect(result.activeSessionId).not.toBe("session_A_123");
    });

    it("2. Signature from SK_A against PK_B fails", async () => {
      mockDocs.set("users/user_123/private/settings", {
        activeSessionId: "session_A_123",
        activeDeviceKeyId: KEY_ID_A,
        activeDevicePublicKey: PK_A_BASE64,
        lastTransferCorrelationId: "old_corr",
      });

      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      // Signed with SK_A (Device A private key), but payload contains PK_B
      const payload = createSignedTransferPayload("user_123", "session_A_123", "corr_ska_pkb", deviceAKeyPair.privateKey, PK_B_BASE64, KEY_ID_B);
      await expect(
        transferActiveSessionHandler(payload, context)
      ).rejects.toThrow("Invalid device signature.");
    });

    it("3. Signature from an unrelated key fails", async () => {
      mockDocs.set("users/user_123/private/settings", {
        activeSessionId: "session_A_123",
        activeDeviceKeyId: KEY_ID_A,
        activeDevicePublicKey: PK_A_BASE64,
        lastTransferCorrelationId: "old_corr",
      });

      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      // Signed with unrelated key, but payload contains PK_B
      const payload = createSignedTransferPayload("user_123", "session_A_123", "corr_unrelated", unrelatedKeyPair.privateKey, PK_B_BASE64, KEY_ID_B);
      await expect(
        transferActiveSessionHandler(payload, context)
      ).rejects.toThrow("Invalid device signature.");
    });

    it("4. Tampered signature fails", async () => {
      mockDocs.set("users/user_123/private/settings", {
        activeSessionId: "session_A_123",
        activeDeviceKeyId: KEY_ID_A,
        activeDevicePublicKey: PK_A_BASE64,
        lastTransferCorrelationId: "old_corr",
      });

      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      const payload = createSignedTransferPayload("user_123", "session_A_123", "corr_tampered", deviceBKeyPair.privateKey, PK_B_BASE64, KEY_ID_B);
      payload.signature = Buffer.from("corrupted_signature_data").toString("base64");
      await expect(
        transferActiveSessionHandler(payload, context)
      ).rejects.toThrow("Invalid device signature.");
    });

    it("5. Missing or malformed public key fails", async () => {
      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;

      // Missing devicePublicKey
      const payloadMissingKey = createSignedTransferPayload("user_123", "session_A_123", "corr_nokey", deviceBKeyPair.privateKey, "", KEY_ID_B);
      delete (payloadMissingKey as any).devicePublicKey;
      await expect(
        transferActiveSessionHandler(payloadMissingKey, context)
      ).rejects.toThrow("Valid devicePublicKey is required for session transfer.");

      // Malformed devicePublicKey
      const payloadMalformedKey = createSignedTransferPayload("user_123", "session_A_123", "corr_badkey", deviceBKeyPair.privateKey, "NOT_A_VALID_P256_PUBLIC_KEY", KEY_ID_B);
      await expect(
        transferActiveSessionHandler(payloadMalformedKey, context)
      ).rejects.toThrow();
    });

    it("6. Reused nonce is rejected", async () => {
      mockDocs.set("users/user_123/private/settings", {
        activeSessionId: "session_A_123",
        activeDeviceKeyId: KEY_ID_A,
        activeDevicePublicKey: PK_A_BASE64,
        lastTransferCorrelationId: "old_corr",
      });

      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      const payload = createSignedTransferPayload("user_123", "session_A_123", "corr_nonce_original", deviceBKeyPair.privateKey, PK_B_BASE64, KEY_ID_B);
      const res1 = await transferActiveSessionHandler(payload, context);
      expect(res1.status).toBe("TRANSFER_SUCCESS");

      // Attempt second transfer with same nonce
      const payloadReplayed = createSignedTransferPayload(
        "user_123",
        res1.activeSessionId,
        "corr_nonce_replayed",
        deviceBKeyPair.privateKey,
        PK_B_BASE64,
        KEY_ID_B,
        { nonce: payload.signatureMetadata.nonce }
      );

      await expect(
        transferActiveSessionHandler(payloadReplayed, context)
      ).rejects.toThrow("Nonce has already been consumed");
    });

    it("7. Successful transfer updates activeDevicePublicKey to PK_B", async () => {
      mockDocs.set("users/user_123/private/settings", {
        activeSessionId: "session_A_123",
        activeDeviceKeyId: KEY_ID_A,
        activeDevicePublicKey: PK_A_BASE64,
        lastTransferCorrelationId: "old_corr",
      });

      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      const payload = createSignedTransferPayload("user_123", "session_A_123", "corr_update_pk", deviceBKeyPair.privateKey, PK_B_BASE64, KEY_ID_B);
      const result = await transferActiveSessionHandler(payload, context);

      expect(result.status).toBe("TRANSFER_SUCCESS");
      const settingsDoc = mockDocs.get("users/user_123/private/settings");
      expect(settingsDoc.activeDevicePublicKey).toBe(PK_B_BASE64);
      expect(settingsDoc.activeDeviceKeyId).toBe(KEY_ID_B);
    });

    it("8. Successful transfer invalidates Device A's previous session", async () => {
      mockDocs.set("users/user_123/private/settings", {
        activeSessionId: "session_A_123",
        activeDeviceKeyId: KEY_ID_A,
        activeDevicePublicKey: PK_A_BASE64,
        lastTransferCorrelationId: "old_corr",
      });

      const context = { app: { appId: "test" }, auth: { uid: "user_123", token: {} } } as any;
      const payload = createSignedTransferPayload("user_123", "session_A_123", "corr_invalidate_A", deviceBKeyPair.privateKey, PK_B_BASE64, KEY_ID_B);
      const result = await transferActiveSessionHandler(payload, context);

      expect(result.status).toBe("TRANSFER_SUCCESS");
      expect(result.activeSessionId).not.toBe("session_A_123");

      const settingsDoc = mockDocs.get("users/user_123/private/settings");
      expect(settingsDoc.activeSessionId).toBe(result.activeSessionId);
      expect(mockSetCustomUserClaims).toHaveBeenCalledWith(
        "user_123",
        expect.objectContaining({ activeSessionId: result.activeSessionId })
      );
    });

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

    it("re-binds active RESERVED draft reservations while ignoring PUBLISHED reservations and top-level artifacts", async () => {
      mockDocs.set("users/user_123/private/settings", {
        activeSessionId: "old_session",
        activeDeviceKeyId: KEY_ID_A,
        activeDevicePublicKey: PK_A_BASE64,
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
        activeDeviceKeyId: KEY_ID_A,
        activeDevicePublicKey: PK_A_BASE64,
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
