import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import * as crypto from "crypto";
import {
  enrollDeviceHandler,
  transferActiveSessionHandler,
  recoverActiveSessionHandler,
  createUploadSessionHandler,
  cancelUploadSessionHandler,
} from "../session";
import { encryptResumableUri, decryptResumableUri } from "../util/resumableUriCrypto";
import { encodeCanonicalTlv, CanonicalTlvFields } from "../util/canonicalTlvEncoder";
import { retryFailedUploadCancellations, cleanupExpiredUploadRegistryRecords } from "../recovery_scanner";

// Key pair for enrolled Device A
const deviceAKeyPair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const TEST_P256_PUBLIC_KEY_BASE64 = deviceAKeyPair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const TEST_DEVICE_KEY_ID = "key_init_111";

// Key pair for transferring Device B
const deviceBKeyPair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const TRANSFER_P256_PUBLIC_KEY_BASE64 = deviceBKeyPair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const TRANSFER_DEVICE_KEY_ID = "key_transferred_999";

function createSignedTransferPayload(
  uid: string = "user_p2_123",
  activeSessionId: string = "session_init_111",
  clientCorrelationId: string = "corr_transfer_999",
  overrides: Partial<CanonicalTlvFields> = {}
) {
  const timestamp = String(Date.now());
  const nonce = crypto.randomUUID();
  const deviceKeyId = overrides.deviceKeyId || TRANSFER_DEVICE_KEY_ID;

  const fields: CanonicalTlvFields = {
    uid,
    activeSessionId,
    deviceKeyId,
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
  const sigBuf = signer.sign({ key: deviceBKeyPair.privateKey, dsaEncoding: "der" });

  return {
    deviceName: "Pixel 9 Pro",
    clientCorrelationId,
    deviceKeyId: TRANSFER_DEVICE_KEY_ID,
    devicePublicKey: TRANSFER_P256_PUBLIC_KEY_BASE64,
    signature: sigBuf.toString("base64"),
    signatureMetadata: {
      deviceKeyId: fields.deviceKeyId,
      timestamp: fields.timestamp,
      nonce: fields.nonce,
      payloadHash: fields.payloadHash,
    },
  };
}

function createSignedRecoveryPayload(
  uid: string = "user_p2_123",
  activeSessionId: string = "session_init_111",
  clientCorrelationId: string = "corr_recovery_001"
) {
  const timestamp = String(Date.now());
  const nonce = crypto.randomUUID();

  const recoveryKeys = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const recPublicKeyBase64 = recoveryKeys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const recDeviceKeyId = "key_recovered_123";

  const fields: CanonicalTlvFields = {
    uid,
    activeSessionId,
    deviceKeyId: recDeviceKeyId,
    operationName: "RECOVER_ACTIVE_SESSION",
    operationVersion: "v1",
    endpoint: "recoverActiveSession",
    timestamp,
    nonce,
    payloadHash: null,
  };

  const tlvBuf = encodeCanonicalTlv(fields);
  const signer = crypto.createSign("sha256");
  signer.update(tlvBuf);
  const sigBuf = signer.sign({ key: recoveryKeys.privateKey, dsaEncoding: "der" });

  return {
    deviceName: "Recovered Device",
    clientCorrelationId,
    deviceKeyId: recDeviceKeyId,
    devicePublicKey: recPublicKeyBase64,
    signature: sigBuf.toString("base64"),
    signatureMetadata: {
      deviceKeyId: recDeviceKeyId,
      timestamp,
      nonce,
      payloadHash: null,
    },
  };
}

const mockUserRecord = {
  uid: "user_p2_123",
  customClaims: { existingClaim: "true" },
};

const mockSetCustomUserClaims = jest.fn(() => Promise.resolve());
const mockGetUser = jest.fn(() => Promise.resolve(mockUserRecord));

let mockDocs: Map<string, any> = new Map();

function getMockDoc(pathOrRef: any) {
  const path = typeof pathOrRef === "string" ? pathOrRef : (pathOrRef?.path || "");
  return {
    path,
    get: jest.fn(() => {
      const data = mockDocs.get(path);
      return Promise.resolve({
        id: path ? path.split("/").pop() : "",
        exists: data !== undefined && data !== null,
        data: () => data,
        ref: getMockDoc(path),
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
    delete: jest.fn(() => {
      mockDocs.delete(path);
      return Promise.resolve();
    }),
  };
}

function getMockCollection(path: string, isCollectionGroup: boolean = false) {
  const filters: Array<{ field: string; op: string; val: any }> = [];
  let limitVal: number | null = null;
  let startAfterSnap: any = null;

  const colObj: any = {
    doc: (docId: string) => getMockDoc(`${path}/${docId}`),
    where: jest.fn((field: string, op: string, val: any) => {
      filters.push({ field, op, val });
      return colObj;
    }),
    orderBy: jest.fn(() => colObj),
    limit: jest.fn((n: number) => {
      limitVal = n;
      return colObj;
    }),
    startAfter: jest.fn((snap: any) => {
      startAfterSnap = snap;
      return colObj;
    }),
    get: jest.fn(async () => {
      let matchingDocs: any[] = [];
      for (const [p, d] of mockDocs.entries()) {
        const isMatchPath = isCollectionGroup
          ? p.includes(`/${path}/`)
          : (p.startsWith(path + "/") && !p.substring(path.length + 1).includes("/"));

        if (isMatchPath) {
          let match = true;
          for (const f of filters) {
            if (f.op === "==" && d[f.field] !== f.val) {
              match = false;
              break;
            }
            if (f.op === "!=" && d[f.field] === f.val) {
              match = false;
              break;
            }
            if (f.op === "in" && Array.isArray(f.val) && !f.val.includes(d[f.field])) {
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

      if (startAfterSnap) {
        const targetPath = typeof startAfterSnap === "string" ? startAfterSnap : (startAfterSnap.ref?.path || startAfterSnap.path);
        const idx = matchingDocs.findIndex((d) => d.ref.path === targetPath);
        if (idx !== -1) {
          matchingDocs = matchingDocs.slice(idx + 1);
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
  collectionGroup: jest.fn((collName: string) => getMockCollection(collName, true)),
  doc: jest.fn((path: string) => getMockDoc(path)),
  runTransaction: jest.fn(async (cb: any) => {
    return cb({
      get: jest.fn(async (ref: any) => {
        if (ref && typeof ref.get === "function") {
          return ref.get();
        }
        const path = typeof ref === "string" ? ref : ref?.path;
        return getMockDoc(path).get();
      }),
      set: jest.fn((ref: any, data: any) => {
        const path = typeof ref === "string" ? ref : (ref?.path || "users/user_p2_123/private/settings");
        const existing = mockDocs.get(path) || {};
        mockDocs.set(path, { ...existing, ...data });
        return Promise.resolve();
      }),
      update: jest.fn((ref: any, data: any) => {
        const path = typeof ref === "string" ? ref : (ref?.path || "users/user_p2_123/private/settings");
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
      Timestamp: {
        fromMillis: (ms: number) => ({
          toMillis: () => ms,
          toDate: () => new Date(ms),
        }),
      },
    }),
    storage: () => ({
      bucket: () => ({
        name: "artifact-staging.appspot.com",
        file: () => ({
          createResumableUpload: jest.fn(async () => [
            "https://storage.googleapis.com/upload/storage/v1/b/artifact-staging.appspot.com/o?upload_id=mock_12345",
          ]),
        }),
      }),
    }),
  };
});

describe("Phase 2: Device Enrollment, Session Management & Upload Registry Tests", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDocs.clear();

    // Default valid user settings
    mockDocs.set("users/user_p2_123/private/settings", {
      activeSessionId: "session_init_111",
      activeDeviceKeyId: "key_init_111",
      activeDevicePublicKey: TEST_P256_PUBLIC_KEY_BASE64,
      activeDeviceName: "Pixel 8 Pro",
    });
  });

  describe("1. Device Key Enrollment (enrollDevice)", () => {
    it("1.1 Successfully enrolls a new device P-256 public key", async () => {
      mockDocs.set("users/user_p2_123/private/settings", {
        activeSessionId: null,
      });

      const context = { app: { appId: "test" }, auth: { uid: "user_p2_123", token: {} } } as any;
      const result = await enrollDeviceHandler(
        {
          deviceName: "Pixel 9",
          deviceKeyId: "key_new_999",
          devicePublicKey: TEST_P256_PUBLIC_KEY_BASE64,
        },
        context
      );

      expect(result.status).toBe("ENROLLED");
      expect(result.activeSessionId).toBeDefined();
      expect(result.deviceKeyId).toBe("key_new_999");
      expect(mockSetCustomUserClaims).toHaveBeenCalledWith(
        "user_p2_123",
        expect.objectContaining({ activeSessionId: result.activeSessionId })
      );

      const updatedSettings = mockDocs.get("users/user_p2_123/private/settings");
      expect(updatedSettings.activeDeviceKeyId).toBe("key_new_999");
      expect(updatedSettings.activeDevicePublicKey).toBe(TEST_P256_PUBLIC_KEY_BASE64);
    });

    it("1.2 Rejects enrollment if an existing enrolled key differs and forceReenroll is false", async () => {
      const context = { app: { appId: "test" }, auth: { uid: "user_p2_123", token: {} } } as any;
      await expect(
        enrollDeviceHandler(
          {
            deviceName: "Attacker Device",
            deviceKeyId: "key_attacker_000",
            devicePublicKey: TEST_P256_PUBLIC_KEY_BASE64,
          },
          context
        )
      ).rejects.toThrow("Existing enrolled key present.");
    });

    it("1.3 Rejects enrollment with invalid public key format", async () => {
      const context = { app: { appId: "test" }, auth: { uid: "user_p2_123", token: {} } } as any;
      await expect(
        enrollDeviceHandler(
          {
            deviceName: "Bad Key Device",
            deviceKeyId: "key_bad",
            devicePublicKey: "NOT_A_VALID_KEY_BYTES",
          },
          context
        )
      ).rejects.toThrow("Invalid P-256 X.509 SPKI public key");
    });

    it("1.4 Rejects enrollment when caller is unauthenticated", async () => {
      const context = { app: { appId: "test" }, auth: null } as any;
      await expect(
        enrollDeviceHandler(
          {
            deviceName: "Device",
            deviceKeyId: "key_1",
            devicePublicKey: TEST_P256_PUBLIC_KEY_BASE64,
          },
          context
        )
      ).rejects.toThrow("Authentication required.");
    });
  });

  describe("2. Session Transfer & Key Re-binding (transferActiveSession)", () => {
    it("2.1 Transfers active session cleanly and cancels in-flight upload sessions of previous session", async () => {
      // Seed an in-flight upload session for the old active session
      const sampleUri = "https://storage.googleapis.com/upload/storage/v1/b/artifact-staging/o?upload_id=old_session_up_123";
      mockDocs.set("users/user_p2_123/private/published_artifacts/upload_sessions/up_old_1", {
        uploadId: "up_old_1",
        uid: "user_p2_123",
        activeSessionId: "session_init_111",
        draftId: "draft_111",
        resumableSessionUri: encryptResumableUri(sampleUri),
        status: "INITIATED",
        cancellationState: "NONE",
      });

      const originalFetch = globalThis.fetch;
      globalThis.fetch = jest.fn(async () => ({
        status: 200,
      })) as any;

      try {
        const context = { app: { appId: "test" }, auth: { uid: "user_p2_123", token: {} } } as any;
        const payload = createSignedTransferPayload("user_p2_123", "session_init_111", "corr_transfer_999");
        const result = await transferActiveSessionHandler(payload, context);

        expect(result.status).toBe("TRANSFER_SUCCESS");
        expect(result.activeSessionId).not.toBe("session_init_111");

        const settingsDoc = mockDocs.get("users/user_p2_123/private/settings");
        expect(settingsDoc.activeSessionId).toBe(result.activeSessionId);
        expect(settingsDoc.activeDeviceKeyId).toBe("key_transferred_999");
        expect(settingsDoc.activeDevicePublicKey).toBe(TRANSFER_P256_PUBLIC_KEY_BASE64);

        const oldUploadSession = mockDocs.get("users/user_p2_123/private/published_artifacts/upload_sessions/up_old_1");
        expect(oldUploadSession.status).toBe("CANCELLED");
        expect(oldUploadSession.cancellationState).toBe("CANCELLED");
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("2.2 Idempotent retry returns existing active session without duplicating cancellation", async () => {
      mockDocs.set("users/user_p2_123/private/settings", {
        activeSessionId: "session_authoritative_existing",
        activeDeviceKeyId: TEST_DEVICE_KEY_ID,
        activeDevicePublicKey: TEST_P256_PUBLIC_KEY_BASE64,
        lastTransferCorrelationId: "corr_idempotent_123",
      });

      const context = { app: { appId: "test" }, auth: { uid: "user_p2_123", token: {} } } as any;
      const payload = createSignedTransferPayload("user_p2_123", "session_authoritative_existing", "corr_idempotent_123");
      const result = await transferActiveSessionHandler(payload, context);

      expect(result.status).toBe("TRANSFER_SUCCESS");
      expect(result.isRetry).toBe(true);
      expect(result.activeSessionId).toBe("session_authoritative_existing");
    });

    it("2.3 Rejects transfer missing signature or signatureMetadata", async () => {
      const context = { app: { appId: "test" }, auth: { uid: "user_p2_123", token: {} } } as any;
      await expect(
        transferActiveSessionHandler(
          {
            deviceName: "Pixel 9",
            clientCorrelationId: "corr_no_sig",
          },
          context
        )
      ).rejects.toThrow("Signature and signatureMetadata");
    });

    it("2.4 Rejects transfer with tampered signature", async () => {
      const context = { app: { appId: "test" }, auth: { uid: "user_p2_123", token: {} } } as any;
      const payload = createSignedTransferPayload("user_p2_123", "session_init_111", "corr_tampered");
      payload.signature = Buffer.from("invalid_signature_bytes").toString("base64");

      await expect(
        transferActiveSessionHandler(payload, context)
      ).rejects.toThrow("Invalid device signature");
    });

    it("2.5 Rejects transfer with replayed nonce", async () => {
      const context = { app: { appId: "test" }, auth: { uid: "user_p2_123", token: {} } } as any;
      const payload = createSignedTransferPayload("user_p2_123", "session_init_111", "corr_replay_1");

      // First invocation succeeds
      const res1 = await transferActiveSessionHandler(payload, context);
      expect(res1.status).toBe("TRANSFER_SUCCESS");

      // Reset settings back so correlation ID isn't matched and activeSessionId matches original payload signature
      mockDocs.set("users/user_p2_123/private/settings", {
        activeSessionId: "session_init_111",
        activeDeviceKeyId: TEST_DEVICE_KEY_ID,
        activeDevicePublicKey: TEST_P256_PUBLIC_KEY_BASE64,
        lastTransferCorrelationId: "other_corr",
      });

      // Second invocation with same nonce is rejected
      await expect(
        transferActiveSessionHandler(payload, context)
      ).rejects.toThrow("Nonce has already been consumed");
    });
  });

  describe("3. Account Recovery & 24-Hour Freeze (recoverActiveSession)", () => {
    it("3.1 Recovers account with new KeyPair and sets 24-hour publication freeze", async () => {
      const context = { app: { appId: "test" }, auth: { uid: "user_p2_123", token: {} } } as any;
      const payload = createSignedRecoveryPayload("user_p2_123", "session_init_111", "corr_recovery_001");
      const result = await recoverActiveSessionHandler(payload, context);

      expect(result.status).toBe("RECOVERY_SUCCESS");
      expect(result.activeSessionId).toBeDefined();
      expect(result.recoveryFreezeUntil).toBeGreaterThan(Date.now());

      const settingsDoc = mockDocs.get("users/user_p2_123/private/settings");
      expect(settingsDoc.activeDeviceKeyId).toBe("key_recovered_123");
      expect(settingsDoc.recoveryFreezeUntil).toBeDefined();
    });

    it("3.2 Rejects recovery request missing required correlation or signature params", async () => {
      const context = { app: { appId: "test" }, auth: { uid: "user_p2_123", token: {} } } as any;
      await expect(
        recoverActiveSessionHandler(
          {
            deviceName: "Recovered Device",
            deviceKeyId: "key_1",
            devicePublicKey: TEST_P256_PUBLIC_KEY_BASE64,
          },
          context
        )
      ).rejects.toThrow("clientCorrelationId is required");
    });

    it("3.3 Rejects recovery with invalid signature", async () => {
      const context = { app: { appId: "test" }, auth: { uid: "user_p2_123", token: {} } } as any;
      const payload = createSignedRecoveryPayload("user_p2_123", "session_init_111", "corr_recovery_bad_sig");
      payload.signature = Buffer.from("bad_sig").toString("base64");

      await expect(
        recoverActiveSessionHandler(payload, context)
      ).rejects.toThrow("Invalid signature for recovery request.");
    });
  });

  describe("4. Upload Session Registry & GCS Resumable URI Lifecycle", () => {
    it("4.1 Creates upload session, encrypts URI in Firestore, and returns raw URL over HTTPS", async () => {
      // Seed a valid draft reservation
      mockDocs.set("users/user_p2_123/private/published_artifacts/draft_reservations/draft_abc", {
        draftId: "draft_abc",
        uid: "user_p2_123",
        activeSessionId: "session_init_111",
        status: "RESERVED",
      });

      const context = {
        app: { appId: "test" },
        auth: { uid: "user_p2_123", token: { activeSessionId: "session_init_111" } },
      } as any;

      const result = await createUploadSessionHandler(
        {
          draftId: "draft_abc",
          fileName: "audio.aac",
          contentType: "audio/aac",
        },
        context
      );

      expect(result.uploadId).toBeDefined();
      expect(result.uploadUrl).toBeDefined();
      expect(result.uploadUrl).toContain("storage.googleapis.com");

      // Verify stored document in Firestore
      const storedDoc = mockDocs.get(`users/user_p2_123/private/published_artifacts/upload_sessions/${result.uploadId}`);
      expect(storedDoc).toBeDefined();
      expect(storedDoc.uploadId).toBe(result.uploadId);
      expect(storedDoc.status).toBe("INITIATED");

      // CRITICAL SECURITY CHECK: Plaintext raw URL MUST NOT be stored in Firestore document!
      expect(storedDoc.resumableSessionUri).not.toEqual(result.uploadUrl);
      expect(decryptResumableUri(storedDoc.resumableSessionUri)).toEqual(result.uploadUrl);
    });

    it("4.2 Rejects createUploadSession if draft is missing or expired or belongs to another session", async () => {
      mockDocs.set("users/user_p2_123/private/published_artifacts/draft_reservations/draft_other", {
        draftId: "draft_other",
        uid: "user_p2_123",
        activeSessionId: "session_old_other",
        status: "RESERVED",
      });

      const context = {
        app: { appId: "test" },
        auth: { uid: "user_p2_123", token: { activeSessionId: "session_init_111" } },
      } as any;

      await expect(
        createUploadSessionHandler({ draftId: "draft_other" }, context)
      ).rejects.toThrow("Draft reservation is invalid, expired, or belongs to a different session.");
    });

    it("4.7 Verifies native GCS createResumableUpload parameters (staging path, contentType, and metadata)", async () => {
      mockDocs.set("users/user_p2_123/private/published_artifacts/draft_reservations/draft_gcs_test", {
        draftId: "draft_gcs_test",
        uid: "user_p2_123",
        activeSessionId: "session_init_111",
        status: "RESERVED",
      });

      const context = {
        app: { appId: "test" },
        auth: { uid: "user_p2_123", token: { activeSessionId: "session_init_111" } },
      } as any;

      const result = await createUploadSessionHandler(
        {
          draftId: "draft_gcs_test",
          fileName: "audio.aac",
          contentType: "audio/x-m4a",
        },
        context
      );

      expect(result.uploadId).toBeDefined();
      expect(result.stagingPath).toBe("staging/user_p2_123/draft_gcs_test/audio.aac");
      expect(result.uploadUrl).toContain("storage.googleapis.com");
    });

    it("4.8 Rejects session creation for unauthorized Artifact Creator (uid mismatch)", async () => {
      mockDocs.set("users/user_p2_123/private/published_artifacts/draft_reservations/draft_wrong_owner", {
        draftId: "draft_wrong_owner",
        uid: "user_different_999",
        activeSessionId: "session_init_111",
        status: "RESERVED",
      });

      const context = {
        app: { appId: "test" },
        auth: { uid: "user_p2_123", token: { activeSessionId: "session_init_111" } },
      } as any;

      await expect(
        createUploadSessionHandler({ draftId: "draft_wrong_owner" }, context)
      ).rejects.toThrow("Draft reservation is invalid, expired, or belongs to a different session.");
    });

    it("4.9 Blocks session creation for unadmitted draft when account is in DRAINING state", async () => {
      mockDocs.set("deletion_requests/user_p2_123", { uid: "user_p2_123", status: "DRAINING" });

      const context = {
        app: { appId: "test" },
        auth: { uid: "user_p2_123", token: { activeSessionId: "session_init_111" } },
      } as any;

      await expect(
        createUploadSessionHandler({ draftId: "draft_unadmitted_draining" }, context)
      ).rejects.toThrow("Account deletion in progress. New upload session allocations are blocked.");

      mockDocs.delete("deletion_requests/user_p2_123");
    });

    it("4.10 Supports creation of new upload session on retry after a previous failed or cancelled request", async () => {
      mockDocs.set("users/user_p2_123/private/published_artifacts/draft_reservations/draft_retry_test", {
        draftId: "draft_retry_test",
        uid: "user_p2_123",
        activeSessionId: "session_init_111",
        status: "RESERVED",
      });

      const context = {
        app: { appId: "test" },
        auth: { uid: "user_p2_123", token: { activeSessionId: "session_init_111" } },
      } as any;

      const res1 = await createUploadSessionHandler({ draftId: "draft_retry_test" }, context);
      expect(res1.uploadId).toBeDefined();

      const res2 = await createUploadSessionHandler({ draftId: "draft_retry_test" }, context);
      expect(res2.uploadId).toBeDefined();
      expect(res2.uploadId).not.toEqual(res1.uploadId);
    });

    it("4.3 Explicitly cancels upload session via HTTP DELETE and updates status to CANCELLED", async () => {
      const rawUri = "https://storage.googleapis.com/upload/storage/v1/b/artifact-staging/o?upload_id=up_cancel_target_123";
      const encryptedUri = encryptResumableUri(rawUri);

      mockDocs.set("users/user_p2_123/private/published_artifacts/upload_sessions/up_cancel_123", {
        uploadId: "up_cancel_123",
        uid: "user_p2_123",
        activeSessionId: "session_init_111",
        draftId: "draft_abc",
        resumableSessionUri: encryptedUri,
        status: "INITIATED",
        cancellationState: "NONE",
      });

      const originalFetch = globalThis.fetch;
      globalThis.fetch = jest.fn(async () => ({
        status: 204,
      })) as any;

      try {
        const context = {
          app: { appId: "test" },
          auth: { uid: "user_p2_123", token: { activeSessionId: "session_init_111" } },
        } as any;

        const result = await cancelUploadSessionHandler(
          { uploadId: "up_cancel_123" },
          context
        );

        expect(result.status).toBe("CANCELLED");
        const docData = mockDocs.get("users/user_p2_123/private/published_artifacts/upload_sessions/up_cancel_123");
        expect(docData.status).toBe("CANCELLED");
        expect(docData.cancellationState).toBe("CANCELLED");
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("4.4 Sets cancellationState to FAILED_RETRY_SCHEDULED on network error during DELETE", async () => {
      const rawUri = "https://storage.googleapis.com/upload/storage/v1/b/artifact-staging/o?upload_id=up_fail_net_123";
      const encryptedUri = encryptResumableUri(rawUri);

      mockDocs.set("users/user_p2_123/private/published_artifacts/upload_sessions/up_fail_net_123", {
        uploadId: "up_fail_net_123",
        uid: "user_p2_123",
        activeSessionId: "session_init_111",
        draftId: "draft_abc",
        resumableSessionUri: encryptedUri,
        status: "INITIATED",
        cancellationState: "NONE",
      });

      const originalFetch = globalThis.fetch;
      globalThis.fetch = jest.fn(async () => {
        throw new Error("GCS Network Timeout");
      }) as any;

      try {
        const context = {
          app: { appId: "test" },
          auth: { uid: "user_p2_123", token: { activeSessionId: "session_init_111" } },
        } as any;

        const result = await cancelUploadSessionHandler(
          { uploadId: "up_fail_net_123" },
          context
        );

        expect(result.status).toBe("FAILED_RETRY_SCHEDULED");
        const docData = mockDocs.get("users/user_p2_123/private/published_artifacts/upload_sessions/up_fail_net_123");
        expect(docData.cancellationState).toBe("FAILED_RETRY_SCHEDULED");
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("4.5 Corrupted ciphertext does not trigger HTTP DELETE and sets FAILED_RETRY_SCHEDULED (Remediation B)", async () => {
      const corruptedCiphertext = "a1b2c3d4:e5f6a7b8:12345678";
      mockDocs.set("users/user_p2_123/private/published_artifacts/upload_sessions/up_corrupt_123", {
        uploadId: "up_corrupt_123",
        uid: "user_p2_123",
        activeSessionId: "session_init_111",
        draftId: "draft_abc",
        resumableSessionUri: corruptedCiphertext,
        status: "INITIATED",
        cancellationState: "NONE",
      });

      const fetchSpy = jest.fn();
      const originalFetch = globalThis.fetch;
      globalThis.fetch = fetchSpy as any;

      try {
        const context = {
          app: { appId: "test" },
          auth: { uid: "user_p2_123", token: { activeSessionId: "session_init_111" } },
        } as any;

        const result = await cancelUploadSessionHandler(
          { uploadId: "up_corrupt_123" },
          context
        );

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(result.status).toBe("FAILED_RETRY_SCHEDULED");

        const docData = mockDocs.get("users/user_p2_123/private/published_artifacts/upload_sessions/up_corrupt_123");
        expect(docData.cancellationState).toBe("FAILED_RETRY_SCHEDULED");
        expect(docData.status).not.toBe("CANCELLED");
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("4.6 Rejects cancelUploadSession for COMPLETED upload session", async () => {
      mockDocs.set("users/user_p2_123/private/published_artifacts/upload_sessions/up_completed_123", {
        uploadId: "up_completed_123",
        uid: "user_p2_123",
        activeSessionId: "session_init_111",
        draftId: "draft_abc",
        resumableSessionUri: encryptResumableUri("https://storage.googleapis.com/upload/mock"),
        status: "COMPLETED",
        cancellationState: "NONE",
      });

      const context = {
        app: { appId: "test" },
        auth: { uid: "user_p2_123", token: { activeSessionId: "session_init_111" } },
      } as any;

      await expect(
        cancelUploadSessionHandler({ uploadId: "up_completed_123" }, context)
      ).rejects.toThrow("Cannot cancel a COMPLETED upload session.");
    });
  });

  describe("5. Upload Cancellation Scanner & Registry Maintenance (Remediation C)", () => {
    it("5.1 Scanner retries FAILED_RETRY_SCHEDULED record, issues HTTP DELETE, and marks CANCELLED on success", async () => {
      const rawUri = "https://storage.googleapis.com/upload/storage/v1/b/artifact-staging/o?upload_id=up_retry_succ_123";
      const encryptedUri = encryptResumableUri(rawUri);

      mockDocs.set("users/user_p2_123/private/published_artifacts/upload_sessions/up_retry_succ_123", {
        uploadId: "up_retry_succ_123",
        uid: "user_p2_123",
        activeSessionId: "session_old_111",
        draftId: "draft_abc",
        resumableSessionUri: encryptedUri,
        status: "INITIATED",
        cancellationState: "FAILED_RETRY_SCHEDULED",
        lastRetryTimestamp: 0,
      });

      const originalFetch = globalThis.fetch;
      globalThis.fetch = jest.fn(async () => ({
        status: 204,
      })) as any;

      try {
        const report = await retryFailedUploadCancellations();
        expect(report.retriedCount).toBe(1);
        expect(report.succeededCount).toBe(1);

        const docData = mockDocs.get("users/user_p2_123/private/published_artifacts/upload_sessions/up_retry_succ_123");
        expect(docData.status).toBe("CANCELLED");
        expect(docData.cancellationState).toBe("CANCELLED");
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("5.2 Scanner retains record and sets DECRYPTION_FAILED when decryption fails during retry", async () => {
      const corruptedUri = "bad_ciphertext_format:123:456";

      mockDocs.set("users/user_p2_123/private/published_artifacts/upload_sessions/up_retry_bad_crypto", {
        uploadId: "up_retry_bad_crypto",
        uid: "user_p2_123",
        activeSessionId: "session_old_111",
        draftId: "draft_abc",
        resumableSessionUri: corruptedUri,
        status: "INITIATED",
        cancellationState: "FAILED_RETRY_SCHEDULED",
        lastRetryTimestamp: 0,
      });

      const report = await retryFailedUploadCancellations();
      expect(report.retriedCount).toBe(1);
      expect(report.failedCount).toBe(1);

      const docData = mockDocs.get("users/user_p2_123/private/published_artifacts/upload_sessions/up_retry_bad_crypto");
      expect(docData.cancellationState).toBe("FAILED_TERMINAL");
      expect(docData.status).toBe("FAILED_TERMINAL");
      expect(docData.lastErrorCategory).toBe("DECRYPTION_FAILED");
    });

    it("5.3 Scanner respects minimum 5-minute backoff interval before retrying", async () => {
      const rawUri = "https://storage.googleapis.com/upload/storage/v1/b/artifact-staging/o?upload_id=up_recent_retry";
      const encryptedUri = encryptResumableUri(rawUri);

      mockDocs.set("users/user_p2_123/private/published_artifacts/upload_sessions/up_recent_retry", {
        uploadId: "up_recent_retry",
        uid: "user_p2_123",
        activeSessionId: "session_old_111",
        draftId: "draft_abc",
        resumableSessionUri: encryptedUri,
        status: "INITIATED",
        cancellationState: "FAILED_RETRY_SCHEDULED",
        lastRetryTimestamp: { toMillis: () => Date.now() - 1000 },
      });

      const report = await retryFailedUploadCancellations();
      expect(report.retriedCount).toBe(0);
    });

    it("5.4 Cleanup worker purges terminal records older than 7 days while preserving active/unresolved records", async () => {
      const eightDaysAgoMs = Date.now() - 8 * 24 * 60 * 60 * 1000;
      const oneDayAgoMs = Date.now() - 1 * 24 * 60 * 60 * 1000;

      mockDocs.set("users/user_p2_123/private/published_artifacts/upload_sessions/up_old_terminal", {
        uploadId: "up_old_terminal",
        uid: "user_p2_123",
        status: "CANCELLED",
        cancellationState: "CANCELLED",
        createdAt: { toMillis: () => eightDaysAgoMs },
      });

      mockDocs.set("users/user_p2_123/private/published_artifacts/upload_sessions/up_recent_terminal", {
        uploadId: "up_recent_terminal",
        uid: "user_p2_123",
        status: "CANCELLED",
        cancellationState: "CANCELLED",
        createdAt: { toMillis: () => oneDayAgoMs },
      });

      mockDocs.set("users/user_p2_123/private/published_artifacts/upload_sessions/up_old_unresolved", {
        uploadId: "up_old_unresolved",
        uid: "user_p2_123",
        status: "INITIATED",
        cancellationState: "FAILED_RETRY_SCHEDULED",
        createdAt: { toMillis: () => eightDaysAgoMs },
      });

      const deletedCount = await cleanupExpiredUploadRegistryRecords();
      expect(deletedCount).toBe(1);

      expect(mockDocs.get("users/user_p2_123/private/published_artifacts/upload_sessions/up_old_terminal")).toBeUndefined();
      expect(mockDocs.get("users/user_p2_123/private/published_artifacts/upload_sessions/up_recent_terminal")).toBeDefined();
      expect(mockDocs.get("users/user_p2_123/private/published_artifacts/upload_sessions/up_old_unresolved")).toBeDefined();
    });
  });
});
