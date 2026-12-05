import functionsTest from "firebase-functions-test";
import { describe, it, expect, beforeEach, jest, afterAll } from "@jest/globals";
import * as crypto from "crypto";
import { encodeCanonicalTlv } from "../util/canonicalTlvEncoder";
import { computeCanonicalJsonDigest } from "../util/canonicalJsonSerializer";

const testEnv = functionsTest({
  projectId: "myartifact-555e3",
});

const mockFirestoreDocs: Map<string, any> = new Map();
const mockStorageFiles: Map<string, { exists: boolean; metadata?: any; content?: string }> = new Map();

const applyPayloadUpdates = (existing: any, payload: any, merge: boolean = true) => {
  const updated = merge ? { ...existing } : {};
  for (const [k, v] of Object.entries(payload)) {
    if (v && typeof v === "object" && ("increment" in (v as any) || "operand" in (v as any))) {
      const incVal = (v as any).increment ?? (v as any).operand ?? 0;
      updated[k] = ((existing && typeof existing[k] === "number") ? existing[k] : 0) + incVal;
    } else {
      updated[k] = v;
    }
  }
  return updated;
};

const mockTransaction = {
  get: jest.fn(async (ref: any) => {
    if (ref && typeof ref.get === "function") {
      return ref.get();
    }
    const path = ref.path || ref;
    const docData = mockFirestoreDocs.get(path);
    if (docData !== undefined) {
      return {
        exists: true,
        data: () => docData,
        ref,
      };
    }
    return { exists: false, data: () => undefined, ref };
  }),
  set: jest.fn((ref: any, payload: any, options?: any) => {
    const path = ref.path || ref;
    const existing = mockFirestoreDocs.get(path) || {};
    const newDoc = applyPayloadUpdates(existing, payload, options?.merge ?? false);
    mockFirestoreDocs.set(path, newDoc);
  }),
  update: jest.fn((ref: any, payload: any) => {
    const path = ref.path || ref;
    const existing = mockFirestoreDocs.get(path) || {};
    const newDoc = applyPayloadUpdates(existing, payload, true);
    mockFirestoreDocs.set(path, newDoc);
  }),
  delete: jest.fn((ref: any) => {
    const path = ref.path || ref;
    mockFirestoreDocs.delete(path);
  }),
};

const createDocRef = (path: string) => ({
  path,
  collection: (subColName: string) => mockFirestore.collection(`${path}/${subColName}`),
  get: jest.fn(async () => {
    const docData = mockFirestoreDocs.get(path);
    if (docData !== undefined) {
      return { exists: true, data: () => docData, ref: createDocRef(path) };
    }
    return { exists: false, data: () => undefined, ref: createDocRef(path) };
  }),
  set: jest.fn(async (data: any, options?: any) => {
    const existing = mockFirestoreDocs.get(path) || {};
    mockFirestoreDocs.set(path, applyPayloadUpdates(existing, data, options?.merge ?? false));
  }),
  update: jest.fn(async (data: any) => {
    const existing = mockFirestoreDocs.get(path) || {};
    mockFirestoreDocs.set(path, applyPayloadUpdates(existing, data, true));
  }),
  delete: jest.fn(async () => {
    mockFirestoreDocs.delete(path);
  }),
});

const mockFirestore = {
  collection: jest.fn((collName: string) => {
    const filters: Array<{ field: string; op: string; val: any }> = [];
    let limitVal: number | null = null;
    const colObj: any = {
      doc: jest.fn((docId: string) => createDocRef(`${collName}/${docId}`)),
      where: jest.fn((field: string, op: string, val: any) => {
        filters.push({ field, op, val });
        return colObj;
      }),
      limit: jest.fn((n: number) => {
        limitVal = n;
        return colObj;
      }),
      get: jest.fn(async () => {
        const docs: any[] = [];
        for (const [p, d] of mockFirestoreDocs.entries()) {
          const subPath = p.substring(collName.length + 1);
          if (p.startsWith(collName + "/") && !subPath.includes("/")) {
            let match = true;
            for (const f of filters) {
              if (f.op === "==" && d[f.field] !== f.val) {
                match = false;
                break;
              }
            }
            if (match) {
              docs.push({ id: p.split("/").pop(), ref: createDocRef(p), data: () => d });
            }
          }
        }
        const sliced = limitVal !== null ? docs.slice(0, limitVal) : docs;
        return { docs: sliced, empty: sliced.length === 0 };
      }),
    };
    return colObj;
  }),
  doc: jest.fn((path: string) => createDocRef(path)),
  runTransaction: jest.fn(async (cb: any) => {
    return cb(mockTransaction);
  }),
};

const mockBucket = {
  file: jest.fn((filePath: string) => {
    const fileInfo = mockStorageFiles.get(filePath) || { exists: false };
    return {
      filePath,
      exists: jest.fn(async () => [fileInfo.exists]),
      getMetadata: jest.fn(async () => [fileInfo.metadata || { generation: "1001", size: "1024" }]),
      download: jest.fn(async () => [
        fileInfo.content !== undefined ? Buffer.from(fileInfo.content) : Buffer.from("[]"),
      ]),
      copy: jest.fn(async (destFile: any) => {
        mockStorageFiles.set(destFile.filePath || destFile, { exists: true, metadata: { generation: "1002", size: "1024" } });
      }),
      delete: jest.fn(async () => {
        mockStorageFiles.delete(filePath);
      }),
    };
  }),
};

jest.mock("firebase-admin", () => {
  return {
    initializeApp: jest.fn(),
    apps: [] as any[],
    firestore: Object.assign(() => mockFirestore, {
      FieldValue: {
        increment: (n: number) => ({ increment: n }),
        serverTimestamp: () => ({ _seconds: Date.now() / 1000 }),
        delete: () => ({ type: "delete" }),
      },
      Timestamp: {
        fromMillis: (ms: number) => ({
          toMillis: () => ms,
          _seconds: Math.floor(ms / 1000),
        }),
      },
    }),
    storage: () => ({
      bucket: () => mockBucket,
    }),
  };
});

import * as myFunctions from "../index";

function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const spkiBase64 = spkiDer.toString("base64");
  const deviceKeyId = "key_" + crypto.createHash("sha256").update(spkiDer).digest("hex").substring(0, 16);
  return { publicKey, privateKey, spkiBase64, deviceKeyId };
}

function generateSignature(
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

describe("P0 Defect 1: Mandatory Tier 3 Signature Enforcement & Recovery Freeze Integrity", () => {
  const uid = "defect1_test_user";
  const activeSessionId = "session_defect1_123";
  let keyPair: ReturnType<typeof generateKeyPair>;

  beforeEach(() => {
    mockFirestoreDocs.clear();
    mockStorageFiles.clear();

    keyPair = generateKeyPair();

    // Reset User Profile, Settings Documents & Config
    mockFirestoreDocs.set(`system/config`, { publishingEnabled: true });
    mockFirestoreDocs.set(`users/${uid}`, {
      username: "defect1_user",
      identityMetadata: { identityResetVersion: 0 },
    });

    mockFirestoreDocs.set(`users/${uid}/private/settings`, {
      activeSessionId,
      activeDeviceKeyId: keyPair.deviceKeyId,
      activeDevicePublicKey: keyPair.spkiBase64,
    });
  });

  afterAll(() => {
    testEnv.cleanup();
  });

  describe("Tier 3 Mandatory Signature Verification", () => {
    it("1. Valid Tier 3 signature succeeds for preparePublish", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      const draftId = "draft_defect1_valid";
      const nonce = "nonce_valid_1";
      const timestamp = String(Date.now());
      const payload = { draftId, title: "Valid Title", emotions: ["Calm"] };

      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        timestamp,
        nonce,
        payload
      );

      const res = await wrapped(
        { ...payload, ...sigData },
        { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
      );

      expect(res).toBeDefined();
      expect(res.episodeNumber).toBeGreaterThan(0);
    });

    it("2. Missing signature is rejected with invalid-argument", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      await expect(
        wrapped(
          { draftId: "draft_missing_sig" },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Signature and signatureMetadata (deviceKeyId, timestamp, nonce) are required for physical device enforcement.");
    });

    it("3. Missing signatureMetadata is rejected with invalid-argument", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      await expect(
        wrapped(
          { draftId: "draft_missing_meta", signature: "abc123base64" },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Signature and signatureMetadata (deviceKeyId, timestamp, nonce) are required for physical device enforcement.");
    });

    it("4. Malformed signature is rejected", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      const payload = { draftId: "draft_malformed_sig" };
      await expect(
        wrapped(
          {
            ...payload,
            signature: "not_a_valid_der_signature_string",
            signatureMetadata: {
              deviceKeyId: keyPair.deviceKeyId,
              timestamp: String(Date.now()),
              nonce: "nonce_malformed",
            },
          },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow();
    });

    it("5. Invalid P-256 signature (wrong key) is rejected with unauthenticated", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      const wrongKeyPair = generateKeyPair();
      const payload = { draftId: "draft_wrong_key" };
      const sigData = generateSignature(
        wrongKeyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        "nonce_wrong_key",
        payload
      );

      await expect(
        wrapped(
          { ...payload, ...sigData },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Invalid device signature.");
    });

    it("6. Wrong endpoint signature is rejected with unauthenticated", async () => {
      const wrapped = testEnv.wrap(myFunctions.finalizePublish);
      const payload = { draftId: "draft_wrong_endpoint", title: "Test", emotions: ["Calm"], durationMs: 5000 };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        "nonce_wrong_ep",
        payload
      );

      await expect(
        wrapped(
          { ...payload, ...sigData },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Invalid device signature.");
    });

    it("7. Tampered payload digest is rejected with unauthenticated", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      const payloadOriginal = { draftId: "draft_tampered", title: "Original Title", emotions: ["Calm"] };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        "nonce_tampered",
        payloadOriginal
      );

      const tamperedPayload = { ...payloadOriginal, title: "Altered Title", ...sigData };

      await expect(
        wrapped(
          tamperedPayload,
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Payload digest mismatch.");
    });

    it("8. Replayed nonce is rejected with already-exists", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      const draftId = "draft_replay_nonce";
      const nonce = "nonce_replay_test_1";
      const payload = { draftId, title: "Title 1", emotions: ["Calm"] };

      const sigData1 = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        nonce,
        payload
      );

      // First call consumes nonce
      await wrapped(
        { ...payload, ...sigData1 },
        { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
      );

      // Second call reuses same nonce
      const payload2 = { draftId: "draft_replay_nonce_2", title: "Title 2", emotions: ["Calm"] };
      const sigData2 = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        nonce,
        payload2
      );

      await expect(
        wrapped(
          { ...payload2, ...sigData2 },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Nonce has already been consumed (replay attack detected).");
    });

    it("9. Missing active device public key is rejected with permission-denied", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      mockFirestoreDocs.set(`users/${uid}/private/settings`, {
        activeSessionId,
        activeDeviceKeyId: keyPair.deviceKeyId,
      });

      const payload = { draftId: "draft_no_pubkey" };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        "nonce_no_pubkey",
        payload
      );

      await expect(
        wrapped(
          { ...payload, ...sigData },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("No active device public key found for user.");
    });

    it("10. Replaced device key ID mismatch is rejected with permission-denied", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      const payload = { draftId: "draft_key_mismatch" };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        "key_different_revoked_id",
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        "nonce_key_mismatch",
        payload
      );

      await expect(
        wrapped(
          { ...payload, ...sigData },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Device key ID mismatch.");
    });

    it("11. Stale active session is rejected with permission-denied", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      const payload = { draftId: "draft_stale_session" };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        "stale_session_id_999",
        keyPair.deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        "nonce_stale_session",
        payload
      );

      await expect(
        wrapped(
          { ...payload, ...sigData },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "stale_session_id_999" } } } as any
        )
      ).rejects.toThrow("Session revoked or active session mismatch.");
    });
  });

  describe("Account Recovery Freeze Enforcement", () => {
    it("12. Active recovery freeze blocks preparePublish with permission-denied", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      mockFirestoreDocs.set(`users/${uid}/private/settings`, {
        activeSessionId,
        activeDeviceKeyId: keyPair.deviceKeyId,
        activeDevicePublicKey: keyPair.spkiBase64,
        recoveryFreezeUntil: { toMillis: () => Date.now() + 24 * 60 * 60 * 1000 },
      });

      const payload = { draftId: "draft_frozen_prepare" };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        "nonce_freeze_prep",
        payload
      );

      await expect(
        wrapped(
          { ...payload, ...sigData },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Publication or engagement frozen due to recent account recovery.");
    });

    it("13. Active recovery freeze blocks finalizePublish preflight with permission-denied", async () => {
      const wrapped = testEnv.wrap(myFunctions.finalizePublish);
      mockFirestoreDocs.set(`users/${uid}/private/settings`, {
        activeSessionId,
        activeDeviceKeyId: keyPair.deviceKeyId,
        activeDevicePublicKey: keyPair.spkiBase64,
        recoveryFreezeUntil: { toMillis: () => Date.now() + 24 * 60 * 60 * 1000 },
      });

      const payload = { draftId: "draft_frozen_finalize", title: "Test", emotions: ["Calm"], durationMs: 1000 };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "FINALIZE_PUBLISH",
        "finalizePublish",
        String(Date.now()),
        "nonce_freeze_fin",
        payload
      );

      await expect(
        wrapped(
          { ...payload, ...sigData },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Publication or engagement frozen due to recent account recovery.");
    });

    it("14. Active recovery freeze blocks processFollow / toggleFollow with permission-denied", async () => {
      const wrapped = testEnv.wrap(myFunctions.processFollow);
      mockFirestoreDocs.set(`users/${uid}/private/settings`, {
        activeSessionId,
        activeDeviceKeyId: keyPair.deviceKeyId,
        activeDevicePublicKey: keyPair.spkiBase64,
        recoveryFreezeUntil: { toMillis: () => Date.now() + 24 * 60 * 60 * 1000 },
      });

      const payload = { targetAnonId: "target_anon_freeze", operationId: "op_freeze_follow", intentCreatedAtMs: Date.now(), action: "FOLLOW" };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(Date.now()),
        "nonce_freeze_follow",
        payload
      );

      await expect(
        wrapped(
          { ...payload, ...sigData },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Publication or engagement frozen due to recent account recovery.");
    });
  });

  describe("Follow Nonce Replay & Atomic Consumption", () => {
    it("15. Replayed follow nonce cannot mutate follow state and is rejected with already-exists", async () => {
      const wrapped = testEnv.wrap(myFunctions.processFollow);
      const targetAnonId = "usr_target_nonce_test";
      const nonce = "nonce_follow_replay_1";
      const currentTs = Date.now();

      // Seed target persona
      mockFirestoreDocs.set("persona_mapping/usr_target_nonce_test", { userId: "target_user_id_123" });
      mockFirestoreDocs.set("users/target_user_id_123", { anonymousId: "usr_target_nonce_test" });
      mockFirestoreDocs.set("users/defect1_test_user", { anonymousId: "usr_defect1_actor" });

      const payload1 = { targetAnonId, operationId: "op_follow_1", intentCreatedAtMs: currentTs, expectedBaseGeneration: 0, action: "FOLLOW" };
      const sigData1 = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(currentTs),
        nonce,
        payload1
      );

      // First follow succeeds
      const res1 = await wrapped(
        { ...payload1, ...sigData1 },
        { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
      );
      expect(res1.status).toBe("SUCCESS");

      // Second follow attempting to reuse same nonce is rejected
      const payload2 = { targetAnonId, operationId: "op_follow_2", intentCreatedAtMs: currentTs, expectedBaseGeneration: 1, action: "FOLLOW" };
      const sigData2 = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(currentTs),
        nonce, // Reused nonce!
        payload2
      );

      await expect(
        wrapped(
          { ...payload2, ...sigData2 },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Nonce has already been consumed (replay attack detected).");
    });
  });
});
