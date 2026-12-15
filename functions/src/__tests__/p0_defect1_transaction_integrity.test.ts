import functionsTest from "firebase-functions-test";
import { describe, it, expect, beforeEach, afterAll, jest } from "@jest/globals";
import * as crypto from "crypto";
import { encodeCanonicalTlv } from "../util/canonicalTlvEncoder";
import { computeCanonicalJsonDigest } from "../util/canonicalJsonSerializer";

const testEnv = functionsTest({
  projectId: "myartifact-defect1-tx",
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
      setMetadata: jest.fn(async (newMetaOptions: any) => {
        const fileInfo = mockStorageFiles.get(filePath) || { exists: true, metadata: {} };
        const existingMeta = fileInfo.metadata || {};
        const newMeta = newMetaOptions?.metadata || newMetaOptions || {};
        const mergedCustomMeta = { ...(existingMeta.metadata || {}), ...newMeta };
        fileInfo.metadata = { ...existingMeta, metadata: mergedCustomMeta };
        mockStorageFiles.set(filePath, fileInfo);
        return [fileInfo.metadata];
      }),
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
import { computeMetadataDigest } from "../index";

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

describe("P0 Defect 1 Phase 3 Final Remediation: Transaction Integrity Suite", () => {
  const uid = "tx_user_1";
  const activeSessionId = "session_tx_1";
  let keyPair: ReturnType<typeof generateKeyPair>;

  beforeEach(() => {
    mockFirestoreDocs.clear();
    mockStorageFiles.clear();

    keyPair = generateKeyPair();

    mockFirestoreDocs.set(`system/config`, { publishingEnabled: true });
    mockFirestoreDocs.set(`users/${uid}`, {
      username: "tx_user",
      anonymousId: "anon_tx_actor",
      anonymousName: "Tx Actor",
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

  describe("Test Group A — Device-Key Replacement Inside Transactions", () => {
    it("1. Valid signature with unchanged active device key succeeds for preparePublish", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      const draftId = "draft_a1";
      const payload = { draftId, title: "Title A1", emotions: ["Calm"] };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        "nonce_a1",
        payload
      );

      const res = await wrapped(
        { ...payload, ...sigData },
        { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
      );

      expect(res).toBeDefined();
      expect(res.episodeNumber).toBeGreaterThan(0);
    });

    it("2. Device key replaced after preflight but before preparePublish transaction execution is rejected", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      const draftId = "draft_a2";
      const payload = { draftId, title: "Title A2", emotions: ["Calm"] };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        "nonce_a2",
        payload
      );

      // Simulate device key replacement in Firestore settings right after preflight check
      const originalRunTransaction = mockFirestore.runTransaction;
      mockFirestore.runTransaction = jest.fn(async (cb: any) => {
        // Mutate settings in store to simulate key replacement concurrently before transaction runs
        mockFirestoreDocs.set(`users/${uid}/private/settings`, {
          activeSessionId,
          activeDeviceKeyId: "key_new_replacement_device",
          activeDevicePublicKey: keyPair.spkiBase64,
        });
        return cb(mockTransaction);
      }) as any;

      try {
        await expect(
          wrapped(
            { ...payload, ...sigData },
            { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
          )
        ).rejects.toThrow("Device key missing, revoked, or device key mismatch.");
        expect(mockFirestoreDocs.get(`users/${uid}/private/published_artifacts/draft_reservations/${draftId}`)).toBeUndefined();
      } finally {
        mockFirestore.runTransaction = originalRunTransaction;
      }
    });

    it("2b. Missing active device key in settings fails closed without transaction writes", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      const draftId = "draft_a2b";
      const payload = { draftId, title: "Title A2b", emotions: ["Calm"] };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        "nonce_a2b",
        payload
      );

      const originalRunTransaction = mockFirestore.runTransaction;
      mockFirestore.runTransaction = jest.fn(async (cb: any) => {
        mockFirestoreDocs.set(`users/${uid}/private/settings`, {
          activeSessionId,
          activeDevicePublicKey: keyPair.spkiBase64,
        });
        return cb(mockTransaction);
      }) as any;

      try {
        await expect(
          wrapped(
            { ...payload, ...sigData },
            { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
          )
        ).rejects.toThrow("Device key missing, revoked, or device key mismatch.");
        expect(mockFirestoreDocs.get(`users/${uid}/private/published_artifacts/draft_reservations/${draftId}`)).toBeUndefined();
      } finally {
        mockFirestore.runTransaction = originalRunTransaction;
      }
    });

    it("2c. Missing request device-key ID fails closed without transaction writes", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      const draftId = "draft_a2c";
      const payload = { draftId, title: "Title A2c", emotions: ["Calm"] };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        "nonce_a2c",
        payload
      );

      const tamperedSigData = {
        ...sigData,
        signatureMetadata: {
          ...sigData.signatureMetadata,
          deviceKeyId: "",
        },
      };

      await expect(
        wrapped(
          { ...payload, ...tamperedSigData },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow();
      expect(mockFirestoreDocs.get(`users/${uid}/private/published_artifacts/draft_reservations/${draftId}`)).toBeUndefined();
    });

    it("2d. Transaction retry after device-key replacement rechecks active device key", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      const draftId = "draft_a2d";
      const payload = { draftId, title: "Title A2d", emotions: ["Calm"] };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        "nonce_a2d",
        payload
      );

      let attempts = 0;
      const originalRunTransaction = mockFirestore.runTransaction;
      mockFirestore.runTransaction = jest.fn(async (cb: any) => {
        attempts++;
        mockFirestoreDocs.set(`users/${uid}/private/settings`, {
          activeSessionId,
          activeDeviceKeyId: `key_replaced_on_attempt_${attempts}`,
          activeDevicePublicKey: keyPair.spkiBase64,
        });
        return cb(mockTransaction);
      }) as any;

      try {
        await expect(
          wrapped(
            { ...payload, ...sigData },
            { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
          )
        ).rejects.toThrow("Device key missing, revoked, or device key mismatch.");
        expect(attempts).toBeGreaterThanOrEqual(1);
        expect(mockFirestoreDocs.get(`users/${uid}/private/published_artifacts/draft_reservations/${draftId}`)).toBeUndefined();
      } finally {
        mockFirestore.runTransaction = originalRunTransaction;
      }
    });

    it("3. Device key replaced after preflight but before finalizePublish Transaction 1 is rejected", async () => {
      const wrapped = testEnv.wrap(myFunctions.finalizePublish);
      const draftId = "draft_a3";
      mockStorageFiles.set(`staging/${uid}/${draftId}/audio.aac`, { exists: true, metadata: { generation: "100", size: "500" } });
      mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/draft_reservations/${draftId}`, {
        episodeNumber: 1,
        status: "RESERVED",
        approvedTitle: "Title A3",
        approvedEmotions: ["Calm"],
        metadataDigest: computeMetadataDigest("Title A3", ["Calm"]),
      });

      const payload = { draftId, title: "Title A3", emotions: ["Calm"], primaryEmotion: "Calm", durationMs: 5000 };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "FINALIZE_PUBLISH",
        "finalizePublish",
        String(Date.now()),
        "nonce_a3",
        payload
      );

      const originalRunTransaction = mockFirestore.runTransaction;
      mockFirestore.runTransaction = jest.fn(async (cb: any) => {
        // Mutate device key in settings right as Tx 1 starts
        mockFirestoreDocs.set(`users/${uid}/private/settings`, {
          activeSessionId,
          activeDeviceKeyId: "key_replaced_before_tx1",
          activeDevicePublicKey: keyPair.spkiBase64,
        });
        return cb(mockTransaction);
      }) as any;

      try {
        await expect(
          wrapped(
            { ...payload, ...sigData },
            { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
          )
        ).rejects.toThrow("Device key missing, revoked, or device key mismatch.");
      } finally {
        mockFirestore.runTransaction = originalRunTransaction;
      }
    });

    it("4. Device key replaced after Transaction 1 but before finalizePublish Transaction 2 is rejected", async () => {
      const wrapped = testEnv.wrap(myFunctions.finalizePublish);
      const draftId = "draft_a4";
      mockStorageFiles.set(`staging/${uid}/${draftId}/audio.aac`, { exists: true, metadata: { generation: "100", size: "500" } });
      mockStorageFiles.set(`artifacts/${draftId}.m4a`, { exists: true, metadata: { generation: "200", size: "500", metadata: { firebaseStorageDownloadTokens: "tok_123" } } });

      mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/draft_reservations/${draftId}`, {
        episodeNumber: 1,
        status: "RESERVED",
        approvedTitle: "Title A4",
        approvedEmotions: ["Calm"],
        metadataDigest: computeMetadataDigest("Title A4", ["Calm"]),
      });

      const payload = { draftId, title: "Title A4", emotions: ["Calm"], primaryEmotion: "Calm", durationMs: 5000 };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "FINALIZE_PUBLISH",
        "finalizePublish",
        String(Date.now()),
        "nonce_a4",
        payload
      );

      let txCount = 0;
      const originalRunTransaction = mockFirestore.runTransaction;
      mockFirestore.runTransaction = jest.fn(async (cb: any) => {
        txCount++;
        if (txCount === 2) {
          // Replace device key right before Tx 2 executes!
          mockFirestoreDocs.set(`users/${uid}/private/settings`, {
            activeSessionId,
            activeDeviceKeyId: "key_replaced_before_tx2",
            activeDevicePublicKey: keyPair.spkiBase64,
          });
        }
        return cb(mockTransaction);
      }) as any;

      try {
        await expect(
          wrapped(
            { ...payload, ...sigData },
            { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
          )
        ).rejects.toThrow("Device key missing, revoked, or device key mismatch.");
      } finally {
        mockFirestore.runTransaction = originalRunTransaction;
      }
    });

    it("5. Active session replaced after preflight but before Follow mutation is rejected", async () => {
      const wrapped = testEnv.wrap(myFunctions.processFollow);
      const targetAnonId = "target_a5";
      mockFirestoreDocs.set("persona_mapping/target_a5", { userId: "target_uid_a5" });
      mockFirestoreDocs.set("users/target_uid_a5", { anonymousId: "target_a5" });

      const payload = { targetAnonId, operationId: "op_a5", intentCreatedAtMs: Date.now(), expectedBaseGeneration: 0, action: "FOLLOW" };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(Date.now()),
        "nonce_a5",
        payload
      );

      const originalRunTransaction = mockFirestore.runTransaction;
      mockFirestore.runTransaction = jest.fn(async (cb: any) => {
        // Mutate activeSessionId in settings right as processFollowTx starts
        mockFirestoreDocs.set(`users/${uid}/private/settings`, {
          activeSessionId: "session_replaced_follow",
          activeDeviceKeyId: keyPair.deviceKeyId,
          activeDevicePublicKey: keyPair.spkiBase64,
        });
        return cb(mockTransaction);
      }) as any;

      try {
        await expect(
          wrapped(
            { ...payload, ...sigData },
            { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
          )
        ).rejects.toThrow("Session revoked or active session mismatch.");
      } finally {
        mockFirestore.runTransaction = originalRunTransaction;
      }
    });
  });

  describe("Test Group B — Engagement Transaction Authorization Revalidation", () => {
    const artifactId = "art_engagement_1";

    beforeEach(() => {
      mockFirestoreDocs.set(`artifacts/${artifactId}`, { title: "Test Artifact", reactionCount: 0, commentCount: 0 });
    });

    it("6. Valid Resonation with unchanged authorization succeeds", async () => {
      const wrapped = testEnv.wrap(myFunctions.toggleResonation);
      const payload = { artifactId };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_RESONATION",
        "toggleResonation",
        String(Date.now()),
        "nonce_b6",
        payload
      );

      const res = await wrapped(
        { ...payload, ...sigData },
        { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
      );

      expect(res.status).toBe("SUCCESS");
      expect(res.isResonated).toBe(true);
    });

    it("7. Session revocation between preflight and Resonation transaction is rejected", async () => {
      const wrapped = testEnv.wrap(myFunctions.toggleResonation);
      const payload = { artifactId };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_RESONATION",
        "toggleResonation",
        String(Date.now()),
        "nonce_b7",
        payload
      );

      const originalRunTransaction = mockFirestore.runTransaction;
      mockFirestore.runTransaction = jest.fn(async (cb: any) => {
        // Revoke active session inside transaction
        mockFirestoreDocs.set(`users/${uid}/private/settings`, {
          activeSessionId: "new_revoked_session_id",
          activeDeviceKeyId: keyPair.deviceKeyId,
          activeDevicePublicKey: keyPair.spkiBase64,
        });
        return cb(mockTransaction);
      }) as any;

      try {
        await expect(
          wrapped(
            { ...payload, ...sigData },
            { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
          )
        ).rejects.toThrow("Session revoked or active session mismatch.");
      } finally {
        mockFirestore.runTransaction = originalRunTransaction;
      }
    });

    it("8. Device-key replacement between preflight and Resonation transaction is rejected", async () => {
      const wrapped = testEnv.wrap(myFunctions.toggleResonation);
      const payload = { artifactId };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_RESONATION",
        "toggleResonation",
        String(Date.now()),
        "nonce_b8",
        payload
      );

      const originalRunTransaction = mockFirestore.runTransaction;
      mockFirestore.runTransaction = jest.fn(async (cb: any) => {
        mockFirestoreDocs.set(`users/${uid}/private/settings`, {
          activeSessionId,
          activeDeviceKeyId: "replaced_device_key_id",
          activeDevicePublicKey: keyPair.spkiBase64,
        });
        return cb(mockTransaction);
      }) as any;

      try {
        await expect(
          wrapped(
            { ...payload, ...sigData },
            { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
          )
        ).rejects.toThrow("Device key missing, revoked, or device key mismatch.");
      } finally {
        mockFirestore.runTransaction = originalRunTransaction;
      }
    });

    it("9. Recovery freeze activated between preflight and Resonation transaction is enforced", async () => {
      const wrapped = testEnv.wrap(myFunctions.toggleResonation);
      const payload = { artifactId };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_RESONATION",
        "toggleResonation",
        String(Date.now()),
        "nonce_b9",
        payload
      );

      const originalRunTransaction = mockFirestore.runTransaction;
      mockFirestore.runTransaction = jest.fn(async (cb: any) => {
        mockFirestoreDocs.set(`users/${uid}/private/settings`, {
          activeSessionId,
          activeDeviceKeyId: keyPair.deviceKeyId,
          activeDevicePublicKey: keyPair.spkiBase64,
          recoveryFreezeUntil: { toMillis: () => Date.now() + 100000 },
        });
        return cb(mockTransaction);
      }) as any;

      try {
        await expect(
          wrapped(
            { ...payload, ...sigData },
            { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
          )
        ).rejects.toThrow("Publication or engagement frozen due to recent account recovery.");
      } finally {
        mockFirestore.runTransaction = originalRunTransaction;
      }
    });

    it("10. Session revocation between preflight and Comment transaction is rejected", async () => {
      const wrapped = testEnv.wrap(myFunctions.postComment);
      const payload = { artifactId, text: "Great artifact!" };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "POST_COMMENT",
        "postComment",
        String(Date.now()),
        "nonce_b10",
        payload
      );

      const originalRunTransaction = mockFirestore.runTransaction;
      mockFirestore.runTransaction = jest.fn(async (cb: any) => {
        mockFirestoreDocs.set(`users/${uid}/private/settings`, {
          activeSessionId: "session_changed_midflight",
          activeDeviceKeyId: keyPair.deviceKeyId,
          activeDevicePublicKey: keyPair.spkiBase64,
        });
        return cb(mockTransaction);
      }) as any;

      try {
        await expect(
          wrapped(
            { ...payload, ...sigData },
            { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
          )
        ).rejects.toThrow("Session revoked or active session mismatch.");
      } finally {
        mockFirestore.runTransaction = originalRunTransaction;
      }
    });

    it("11. Device-key replacement between preflight and Comment transaction is rejected", async () => {
      const wrapped = testEnv.wrap(myFunctions.postComment);
      const payload = { artifactId, text: "Great artifact!" };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "POST_COMMENT",
        "postComment",
        String(Date.now()),
        "nonce_b11",
        payload
      );

      const originalRunTransaction = mockFirestore.runTransaction;
      mockFirestore.runTransaction = jest.fn(async (cb: any) => {
        mockFirestoreDocs.set(`users/${uid}/private/settings`, {
          activeSessionId,
          activeDeviceKeyId: "key_replaced_midflight",
          activeDevicePublicKey: keyPair.spkiBase64,
        });
        return cb(mockTransaction);
      }) as any;

      try {
        await expect(
          wrapped(
            { ...payload, ...sigData },
            { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
          )
        ).rejects.toThrow("Device key missing, revoked, or device key mismatch.");
      } finally {
        mockFirestore.runTransaction = originalRunTransaction;
      }
    });

    it("12. Recovery freeze activated between preflight and Comment transaction is enforced", async () => {
      const wrapped = testEnv.wrap(myFunctions.postComment);
      const payload = { artifactId, text: "Great artifact!" };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "POST_COMMENT",
        "postComment",
        String(Date.now()),
        "nonce_b12",
        payload
      );

      const originalRunTransaction = mockFirestore.runTransaction;
      mockFirestore.runTransaction = jest.fn(async (cb: any) => {
        mockFirestoreDocs.set(`users/${uid}/private/settings`, {
          activeSessionId,
          activeDeviceKeyId: keyPair.deviceKeyId,
          activeDevicePublicKey: keyPair.spkiBase64,
          recoveryFreezeUntil: { toMillis: () => Date.now() + 100000 },
        });
        return cb(mockTransaction);
      }) as any;

      try {
        await expect(
          wrapped(
            { ...payload, ...sigData },
            { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
          )
        ).rejects.toThrow("Publication or engagement frozen due to recent account recovery.");
      } finally {
        mockFirestore.runTransaction = originalRunTransaction;
      }
    });
  });

  describe("Test Group C — Follow Nonce Integrity & Idempotency", () => {
    const targetAnonId = "target_anon_c";
    const targetUid = "target_uid_c";

    beforeEach(() => {
      mockFirestoreDocs.set("persona_mapping/target_anon_c", { userId: targetUid });
      mockFirestoreDocs.set("users/target_uid_c", { anonymousId: targetAnonId });
    });

    it("13. A new Follow operation with an already-active relationship consumes its nonce", async () => {
      const wrapped = testEnv.wrap(myFunctions.processFollow);
      // Seed active relationship
      mockFirestoreDocs.set(`users/${uid}/relationships/${targetAnonId}`, {
        state: "ACTIVE",
        generation: 1,
      });

      const nonce = "nonce_c13";
      const payload = { targetAnonId, operationId: "op_c13", intentCreatedAtMs: Date.now(), expectedBaseGeneration: 1, action: "FOLLOW" };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(Date.now()),
        nonce,
        payload
      );

      const res = await wrapped(
        { ...payload, ...sigData },
        { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
      );

      expect(res.status).toBe("ACCEPTED_ALREADY_ACTIVE");

      // Verify nonce is consumed in Firestore
      const nonceDoc = mockFirestoreDocs.get(`users/${uid}/nonces/${nonce}`);
      expect(nonceDoc).toBeDefined();
      expect(nonceDoc.operationId).toBe("op_c13");
    });

    it("14. Reusing that nonce with a different operationId is rejected", async () => {
      const wrapped = testEnv.wrap(myFunctions.processFollow);

      // Relationship is ACTIVE and nonce_c13 was already consumed by op_c13
      mockFirestoreDocs.set(`users/${uid}/relationships/${targetAnonId}`, {
        state: "ACTIVE",
        generation: 1,
      });
      mockFirestoreDocs.set(`users/${uid}/nonces/nonce_c13`, {
        uid,
        consumedAt: { _seconds: Date.now() / 1000 },
        operation: "TOGGLE_FOLLOW",
        operationId: "op_c13",
      });

      const payload = { targetAnonId, operationId: "op_c14_different", intentCreatedAtMs: Date.now(), expectedBaseGeneration: 1, action: "FOLLOW" };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(Date.now()),
        "nonce_c13", // Attempting to reuse consumed nonce_c13!
        payload
      );

      await expect(
        wrapped(
          { ...payload, ...sigData },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Nonce has already been consumed (replay attack detected).");
    });

    it("15. Exact idempotent retry of an already-recorded operation behaves according to existing contract", async () => {
      const wrapped = testEnv.wrap(myFunctions.processFollow);

      // Seed relationship and ledger entry for op_c15
      mockFirestoreDocs.set(`users/${uid}/relationships/${targetAnonId}`, {
        state: "ACTIVE",
        generation: 1,
      });
      mockFirestoreDocs.set(`users/${uid}/relationships/${targetAnonId}/operations/op_c15`, {
        operationId: "op_c15",
        action: "FOLLOW",
        expectedBaseGeneration: 0,
        actorUid: uid,
        targetAnonId,
        generation: 1,
      });
      mockFirestoreDocs.set(`users/${uid}/nonces/nonce_c15`, {
        uid,
        consumedAt: { _seconds: Date.now() / 1000 },
        operation: "TOGGLE_FOLLOW",
        operationId: "op_c15",
      });

      const payload = { targetAnonId, operationId: "op_c15", intentCreatedAtMs: Date.now(), expectedBaseGeneration: 0, action: "FOLLOW" };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(Date.now()),
        "nonce_c15",
        payload
      );

      const res = await wrapped(
        { ...payload, ...sigData },
        { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
      );

      expect(res.status).toBe("DUPLICATE_SUCCESS");
      expect(res.generation).toBe(1);
    });

    it("16. A new operation with a fresh nonce and already-active relationship behaves correctly", async () => {
      const wrapped = testEnv.wrap(myFunctions.processFollow);

      mockFirestoreDocs.set(`users/${uid}/relationships/${targetAnonId}`, {
        state: "ACTIVE",
        generation: 1,
      });

      const freshNonce = "nonce_c16_fresh";
      const payload = { targetAnonId, operationId: "op_c16_fresh", intentCreatedAtMs: Date.now(), expectedBaseGeneration: 1, action: "FOLLOW" };
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(Date.now()),
        freshNonce,
        payload
      );

      const res = await wrapped(
        { ...payload, ...sigData },
        { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
      );

      expect(res.status).toBe("ACCEPTED_ALREADY_ACTIVE");
      expect(res.generation).toBe(1);

      const nonceDoc = mockFirestoreDocs.get(`users/${uid}/nonces/${freshNonce}`);
      expect(nonceDoc).toBeDefined();
      expect(nonceDoc.operationId).toBe("op_c16_fresh");
    });
  });
});
