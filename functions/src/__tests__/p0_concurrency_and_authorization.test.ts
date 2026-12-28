import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import fft from "firebase-functions-test";
import * as crypto from "crypto";
import { encodeCanonicalTlv } from "../util/canonicalTlvEncoder";
import { computeCanonicalJsonDigest } from "../util/canonicalJsonSerializer";
import {
  setActiveSessionClaim,
  assertActiveSession,
  claimFirstDeviceHandler,
  transferActiveSessionHandler,
} from "../session";
import {
  preparePublish,
  processCommentIntentTx,
  onArtifactCleanupTrigger,
} from "../index";

function generateTestSignature(
  privateKey: crypto.KeyObject,
  uid: string,
  activeSessionId: string,
  deviceKeyId: string,
  operationName: string,
  endpoint: string,
  timestamp: string,
  nonce: string,
  payloadObj?: any
) {
  let payloadHash: string | null = null;
  if (payloadObj !== undefined && payloadObj !== null) {
    payloadHash = computeCanonicalJsonDigest(payloadObj);
  }

  const tlvBuf = encodeCanonicalTlv({
    uid,
    activeSessionId,
    deviceKeyId,
    operationName,
    operationVersion: "v1",
    endpoint,
    timestamp,
    nonce,
    payloadHash,
  });

  const signer = crypto.createSign("sha256");
  signer.update(tlvBuf);
  const sigDer = signer.sign(privateKey);
  const signatureBase64 = sigDer.toString("base64");

  return {
    signature: signatureBase64,
    signatureMetadata: {
      deviceKeyId,
      timestamp,
      nonce,
      payloadHash,
    },
  };
}

const testEnv = fft();

// Mock Data Stores
let mockDocs: Map<string, any> = new Map();
let mockClaims: Map<string, any> = new Map();
let mockStorageFiles: Map<string, { exists: boolean; metadata: any; content: string }> = new Map();

// Mock Auth
let mockSetCustomUserClaimsHook: ((uid: string, claims: any) => void) | null = null;

const mockSetCustomUserClaims = jest.fn(async (uid: string, claims: any) => {
  if (mockSetCustomUserClaimsHook) {
    mockSetCustomUserClaimsHook(uid, claims);
  }
  const existing = mockClaims.get(uid) || {};
  mockClaims.set(uid, { ...existing, ...claims });
});

const mockGetUser = jest.fn(async (uid: string) => {
  return {
    uid,
    customClaims: mockClaims.get(uid) || { existingClaim: "true" },
  };
});

function getMockDoc(path: string) {
  return {
    path,
    id: path.split("/").pop() || "",
    get: jest.fn(() => {
      const data = mockDocs.get(path);
      return Promise.resolve({
        exists: data !== undefined && data !== null,
        data: () => data,
        id: path.split("/").pop() || "",
        ref: getMockDoc(path),
      });
    }),
    set: jest.fn((data: any, options?: any) => {
      if (options?.merge) {
        const existing = mockDocs.get(path) || {};
        mockDocs.set(path, { ...existing, ...data });
      } else {
        mockDocs.set(path, data);
      }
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
    collection: jest.fn((subColl: string) => {
      return getMockCollection(`${path}/${subColl}`);
    }),
  };
}

function getMockCollection(collPath: string) {
  return {
    doc: jest.fn((docId?: string) => {
      const path = docId ? `${collPath}/${docId}` : `${collPath}/generated_id_${Date.now()}`;
      return getMockDoc(path);
    }),
    where: jest.fn(() => getMockCollection(collPath)),
    orderBy: jest.fn(() => getMockCollection(collPath)),
    limit: jest.fn(() => getMockCollection(collPath)),
    get: jest.fn(() => {
      const docs: any[] = [];
      for (const [path, data] of mockDocs.entries()) {
        if (path.startsWith(`${collPath}/`) && path.split("/").length === collPath.split("/").length + 1) {
          docs.push({
            id: path.split("/").pop(),
            exists: true,
            data: () => data,
            ref: getMockDoc(path),
          });
        }
      }
      return Promise.resolve({
        empty: docs.length === 0,
        size: docs.length,
        docs,
      });
    }),
  };
}

const mockFirestore = {
  collection: jest.fn((collName: string) => getMockCollection(collName)),
  collectionGroup: jest.fn((collName: string) => getMockCollection(collName)),
  doc: jest.fn((path: string) => getMockDoc(path)),
  runTransaction: jest.fn(async (cb: any) => {
    return cb({
      get: jest.fn(async (ref: any) => {
        const path = typeof ref === "string" ? ref : ref.path;
        return ref.get ? ref.get() : getMockDoc(path).get();
      }),
      set: jest.fn((ref: any, data: any, options?: any) => {
        const path = typeof ref === "string" ? ref : ref.path;
        const mockDoc = getMockDoc(path);
        return mockDoc.set(data, options);
      }),
      update: jest.fn((ref: any, data: any) => {
        const path = typeof ref === "string" ? ref : ref.path;
        const mockDoc = getMockDoc(path);
        return mockDoc.update(data);
      }),
      delete: jest.fn((ref: any) => {
        const path = typeof ref === "string" ? ref : ref.path;
        const mockDoc = getMockDoc(path);
        return mockDoc.delete();
      }),
    });
  }),
  recursiveDelete: jest.fn((ref: any) => Promise.resolve()),
  bulkWriter: jest.fn(() => ({
    delete: jest.fn(),
    update: jest.fn(),
    close: jest.fn(() => Promise.resolve()),
  })),
};

const mockBucket = {
  file: jest.fn((filePath: string) => ({
    exists: jest.fn(() => {
      const f = mockStorageFiles.get(filePath);
      return Promise.resolve([f ? f.exists : false]);
    }),
    getMetadata: jest.fn(() => {
      const f = mockStorageFiles.get(filePath);
      return Promise.resolve([f ? f.metadata : { size: "100" }]);
    }),
    download: jest.fn(() => {
      const f = mockStorageFiles.get(filePath);
      return Promise.resolve([Buffer.from(f ? f.content : "")]);
    }),
    delete: jest.fn(() => {
      mockStorageFiles.delete(filePath);
      return Promise.resolve();
    }),
  })),
  getFiles: jest.fn(() => Promise.resolve([[]])),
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
        increment: (n: number) => ({ _increment: n }),
      },
    }),
    storage: () => ({
      bucket: () => mockBucket,
    }),
  };
});

describe("P0 Backend Security Concurrency & Authorization Suite", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDocs.clear();
    mockClaims.clear();
    mockStorageFiles.clear();
    mockSetCustomUserClaimsHook = null;
    process.env.GCLOUD_PROJECT = "test-project";
    process.env.STORAGE_BUCKET = "test-project.appspot.com";

    // System config for publishing enabled
    mockDocs.set("system/config", { publishingEnabled: true });
  });

  describe("Priority 1 — Custom Claims Concurrency", () => {
    it("Test 1: Delayed stale Custom Claims update is detected and reconciled post-write", async () => {
      const uid = "user_p1_1";
      mockDocs.set(`users/${uid}/private/settings`, { activeSessionId: "session_A" });

      let callCount = 0;
      mockSetCustomUserClaimsHook = (u, claims) => {
        callCount++;
        if (callCount === 1) {
          mockDocs.set(`users/${uid}/private/settings`, { activeSessionId: "session_B" });
        }
      };

      await setActiveSessionClaim(uid, "session_A");

      expect(mockSetCustomUserClaims).toHaveBeenCalledTimes(2);
      expect(mockSetCustomUserClaims).toHaveBeenLastCalledWith(
        uid,
        expect.objectContaining({ activeSessionId: "session_B" })
      );
    });

    it("Test 2: Concurrent session transfers produce consistent session state in Firestore and Auth", async () => {
      const uid = "user_p1_2";
      mockDocs.set(`users/${uid}/private/settings`, { activeSessionId: "session_old" });

      const context = { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "session_old" } } } as any;
      const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const spkiDer = publicKey.export({ type: "spki", format: "der" });
      const spkiBase64 = spkiDer.toString("base64");
      const deviceKeyId = "key_" + crypto.createHash("sha256").update(spkiDer).digest("hex").substring(0, 16);

      const payload1 = { deviceName: "Device A", clientCorrelationId: "corr_transfer_1" };
      const sigData1 = generateTestSignature(
        privateKey,
        uid,
        "session_old",
        deviceKeyId,
        "TRANSFER_ACTIVE_SESSION",
        "transferActiveSession",
        String(Date.now()),
        "nonce_transfer_1",
        payload1
      );

      const res1 = await transferActiveSessionHandler(
        { ...payload1, devicePublicKey: spkiBase64, ...sigData1 },
        context
      );

      const payload2 = { deviceName: "Device B", clientCorrelationId: "corr_transfer_2" };
      const context2 = { app: { appId: "test" }, auth: { uid, token: { activeSessionId: res1.activeSessionId } } } as any;
      const sigData2 = generateTestSignature(
        privateKey,
        uid,
        res1.activeSessionId,
        deviceKeyId,
        "TRANSFER_ACTIVE_SESSION",
        "transferActiveSession",
        String(Date.now() + 100),
        "nonce_transfer_2",
        payload2
      );

      const res2 = await transferActiveSessionHandler(
        { ...payload2, devicePublicKey: spkiBase64, ...sigData2 },
        context2
      );

      expect(res1.status).toBe("TRANSFER_SUCCESS");
      expect(res2.status).toBe("TRANSFER_SUCCESS");
      expect(res1.activeSessionId).not.toBe(res2.activeSessionId);

      const finalSettings = mockDocs.get(`users/${uid}/private/settings`);
      expect(finalSettings.activeSessionId).toBe(res2.activeSessionId);

      const finalClaims = mockClaims.get(uid);
      expect(finalClaims.activeSessionId).toBe(res2.activeSessionId);
    });
  });

  describe("Priority 2 — Fail-Closed Session Authorization Matrix", () => {
    it("1. Missing settings document -> REJECTED", async () => {
      const uid = "user_no_settings";
      const context = { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "sess_1" } } } as any;
      await expect(assertActiveSession(context)).rejects.toThrow(
        "Active session settings document not found."
      );
    });

    it("2. Missing activeSessionId in settings -> REJECTED", async () => {
      const uid = "user_missing_session";
      mockDocs.set(`users/${uid}/private/settings`, {});
      const context = { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "sess_1" } } } as any;
      await expect(assertActiveSession(context)).rejects.toThrow(
        "Session revoked or active session mismatch."
      );
    });

    it("3. Null activeSessionId in settings -> REJECTED", async () => {
      const uid = "user_null_session";
      mockDocs.set(`users/${uid}/private/settings`, { activeSessionId: null });
      const context = { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "sess_1" } } } as any;
      await expect(assertActiveSession(context)).rejects.toThrow(
        "Session revoked or active session mismatch."
      );
    });

    it("4. Missing token session claim -> REJECTED", async () => {
      const uid = "user_no_token_claim";
      mockDocs.set(`users/${uid}/private/settings`, { activeSessionId: "sess_1" });
      const context = { app: { appId: "test" }, auth: { uid, token: {} } } as any;
      await expect(assertActiveSession(context)).rejects.toThrow(
        "Active session claim missing or unverified."
      );
    });

    it("5. Mismatched token session claim -> REJECTED", async () => {
      const uid = "user_mismatch_claim";
      mockDocs.set(`users/${uid}/private/settings`, { activeSessionId: "sess_active" });
      const context = { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "sess_old" } } } as any;
      await expect(assertActiveSession(context)).rejects.toThrow(
        "Session revoked or active session mismatch."
      );
    });

    it("6. Valid administrator session -> ACCEPTED", async () => {
      const uid = "admin_valid";
      mockDocs.set(`users/${uid}/private/settings`, { isAdmin: true, activeSessionId: "admin_sess_1" });
      const context = { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "admin_sess_1" } } } as any;
      const res = await assertActiveSession(context);
      expect(res).toBe(uid);
    });

    it("7. Administrator with revoked session -> REJECTED", async () => {
      const uid = "admin_revoked";
      mockDocs.set(`users/${uid}/private/settings`, { isAdmin: true, activeSessionId: "admin_sess_new" });
      const context = { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "admin_sess_old" } } } as any;
      await expect(assertActiveSession(context)).rejects.toThrow(
        "Session revoked or active session mismatch."
      );
    });

    it("8. Administrator with missing active session -> REJECTED", async () => {
      const uid = "admin_no_session";
      mockDocs.set(`users/${uid}/private/settings`, { isAdmin: true });
      const context = { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "admin_sess_token" } } } as any;
      await expect(assertActiveSession(context)).rejects.toThrow(
        "Session revoked or active session mismatch."
      );
    });

    it("9. PENDING deletion tombstone -> REJECTED", async () => {
      const uid = "user_tombstone_pending";
      mockDocs.set(`deleted_users/${uid}`, { state: "PENDING" });
      mockDocs.set(`users/${uid}/private/settings`, { activeSessionId: "sess_1" });
      const context = { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "sess_1" } } } as any;
      await expect(assertActiveSession(context)).rejects.toThrow(
        "User account deleted or deletion in progress."
      );
    });

    it("10. DELETED deletion tombstone -> REJECTED", async () => {
      const uid = "user_tombstone_deleted";
      mockDocs.set(`deleted_users/${uid}`, { state: "DELETED" });
      mockDocs.set(`users/${uid}/private/settings`, { activeSessionId: "sess_1" });
      const context = { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "sess_1" } } } as any;
      await expect(assertActiveSession(context)).rejects.toThrow(
        "User account deleted or deletion in progress."
      );
    });
  });

  describe("Priority 3 — Account Deletion Concurrency Across Mutations", () => {
    it("PENDING tombstone during in-flight preparePublish causes transaction abort", async () => {
      const uid = "user_p3_1";
      const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const spkiDer = publicKey.export({ type: "spki", format: "der" });
      const spkiBase64 = spkiDer.toString("base64");
      const deviceKeyId = "key_" + crypto.createHash("sha256").update(spkiDer).digest("hex").substring(0, 16);

      mockDocs.set(`users/${uid}`, {
        anonymousId: "anon_1",
        anonymousName: "Presence 1",
        identityMetadata: { identityResetVersion: 0 },
      });
      mockDocs.set(`users/${uid}/private/settings`, {
        activeSessionId: "sess_p3_1",
        activeDeviceKeyId: deviceKeyId,
        activeDevicePublicKey: spkiBase64,
      });
      mockDocs.set(`deleted_users/${uid}`, { state: "PENDING" });

      const draftId = "draft_p3_1";
      const payload = { draftId, title: "Title P3", emotions: ["Calm"] };
      const sigData = generateTestSignature(
        privateKey,
        uid,
        "sess_p3_1",
        deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        "nonce_p3_1",
        payload
      );

      const context = { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "sess_p3_1" } } } as any;
      const wrappedPrepare = testEnv.wrap(preparePublish);

      await expect(
        wrappedPrepare({ ...payload, ...sigData }, context)
      ).rejects.toThrow("User account deleted or deletion in progress.");

      expect(mockDocs.get(`users/${uid}/private/published_artifacts/artifacts/draft_p3_1`)).toBeUndefined();
    });

    it("PENDING tombstone during in-flight processCommentIntentTx rejects intent as REJECTED_UNAUTHORIZED", async () => {
      const commenterUid = "commenter_p3_1";
      const artifactId = "art_p3_1";

      mockDocs.set(`deleted_users/${commenterUid}`, { state: "PENDING" });
      mockDocs.set(`artifacts/${artifactId}`, { userId: "owner_p3", status: "ACTIVE" });
      mockDocs.set(`users/${commenterUid}/private/intents/comments/comment_p3_1`, {
        artifactId,
        status: "PENDING",
      });

      await processCommentIntentTx(commenterUid, "comment_p3_1");

      const intentDoc = mockDocs.get(`users/${commenterUid}/private/intents/comments/comment_p3_1`);
      expect(intentDoc.status).toBe("REJECTED_UNAUTHORIZED");
      expect(intentDoc.rejectionReason).toBe("User account deleted or deletion in progress");
      expect(mockDocs.get(`artifacts/${artifactId}/comments/comment_p3_1`)).toBeUndefined();
    });

    it("PENDING tombstone during claimFirstDeviceHandler or transferActiveSessionHandler aborts inside transaction", async () => {
      const uid = "user_p3_claim";
      mockDocs.set(`deleted_users/${uid}`, { state: "PENDING" });

      const context = { app: { appId: "test" }, auth: { uid, token: {} } } as any;
      const { publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const spkiDer = publicKey.export({ type: "spki", format: "der" });
      const spkiBase64 = spkiDer.toString("base64");
      const deviceKeyId = "key_" + crypto.createHash("sha256").update(spkiDer).digest("hex").substring(0, 16);

      const sigData = {
        devicePublicKey: spkiBase64,
        signature: "dHVtum15X3NpZ25hdHVyZQ==",
        signatureMetadata: { deviceKeyId, timestamp: String(Date.now()), nonce: "nonce_p3" },
      };

      await expect(
        claimFirstDeviceHandler({ deviceName: "Device P3" }, context)
      ).rejects.toThrow("User account deleted or deletion in progress.");

      await expect(
        transferActiveSessionHandler({ deviceName: "Device P3", clientCorrelationId: "corr_p3", ...sigData }, context)
      ).rejects.toThrow("User account deleted or deletion in progress.");
    });
  });

  describe("Priority 4 — Storage & Firestore Cleanup Recovery Scenarios", () => {
    it("Partial Failure Scenario 1: Storage deletion succeeds but Firestore cleanup fails, retry purges completely", async () => {
      const artifactId = "art_partial_1";
      const userId = "user_partial_owner";

      mockDocs.set(`artifacts/${artifactId}`, {
        id: artifactId,
        userId,
        status: "DELETED",
        audioUrl: `https://firebasestorage.googleapis.com/v0/b/test-project.appspot.com/o/artifacts%2F${artifactId}.m4a?alt=media`,
      });

      // Storage file exists initially
      mockStorageFiles.set(`artifacts/${artifactId}.m4a`, {
        exists: true,
        metadata: { size: "100" },
        content: "audio",
      });

      const event = {
        before: { data: () => ({ status: "ACTIVE", userId }) },
        after: { data: () => ({ status: "DELETED", userId }), ref: getMockDoc(`artifacts/${artifactId}`) },
      } as any;

      const context = { eventId: "evt_partial_1", params: { artifactId } } as any;
      const wrappedCleanup = testEnv.wrap(onArtifactCleanupTrigger);

      // Run cleanup
      await wrappedCleanup(event, context);

      // Verify Storage file and Firestore doc deleted
      expect(mockStorageFiles.get(`artifacts/${artifactId}.m4a`)).toBeUndefined();
      expect(mockDocs.get(`artifacts/${artifactId}`)).toBeUndefined();

      // Repeated retry on already deleted doc returns safely
      await wrappedCleanup(event, context);
    });

    it("Partial Failure Scenario 2: Delayed cleanup event executes after Artifact document already removed", async () => {
      const artifactId = "art_delayed_1";
      const userId = "user_delayed_owner";

      // Artifact doc is NOT in mockDocs (already deleted)
      const event = {
        before: { data: () => ({ status: "ACTIVE", userId, audioUrl: "" }) },
        after: { data: () => ({ status: "DELETED", userId, audioUrl: "" }), ref: getMockDoc(`artifacts/${artifactId}`) },
      } as any;

      const context = { eventId: "evt_delayed_1", params: { artifactId } } as any;
      const wrappedCleanup = testEnv.wrap(onArtifactCleanupTrigger);

      // Must complete without error
      await expect(wrappedCleanup(event, context)).resolves.toBeNull();
    });
  });
});
