import functionsTest from "firebase-functions-test";
import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import * as crypto from "crypto";
import { encodeCanonicalTlv } from "../util/canonicalTlvEncoder";
import { computeCanonicalJsonDigest } from "../util/canonicalJsonSerializer";

const testEnv = functionsTest({
  projectId: "myartifact-555e3",
});

const mockFirestoreDocs: Map<string, any> = new Map();
const mockStorageFiles: Map<string, { exists: boolean; metadata?: any; content?: string }> = new Map();
let transactionSetCalls: Array<{ refPath: string; payload: any; options?: any }> = [];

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
    transactionSetCalls.push({ refPath: path, payload, options });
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
        serverTimestamp: () => ({ _isServerTimestamp: true }),
        increment: (n: number) => ({ increment: n, operand: n }),
      },
      Timestamp: {
        now: () => ({ toMillis: () => Date.now(), seconds: Math.floor(Date.now() / 1000) }),
        fromMillis: (ms: number) => ({ toMillis: () => ms, seconds: Math.floor(ms / 1000) }),
      },
    }),
    storage: () => ({
      bucket: (name?: string) => mockBucket,
    }),
  };
});

import * as myFunctions from "../index";

function createTestKeyPair() {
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

describe("P0 Phase 3: Decoupled Publication Saga & Signed Engagement Verification", () => {
  const testUid = "user_p3_suite";
  const activeSessionId = "sess_p3_123";
  let keyMaterial: ReturnType<typeof createTestKeyPair>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockFirestoreDocs.clear();
    mockStorageFiles.clear();
    transactionSetCalls = [];

    keyMaterial = createTestKeyPair();

    mockFirestoreDocs.set("system/config", { publishingEnabled: true });
    mockFirestoreDocs.set(`users/${testUid}`, {
      anonymousId: "anon_p3_suite",
      anonymousName: "Presence Poet",
    });
    mockFirestoreDocs.set(`users/${testUid}/private/settings`, {
      activeSessionId,
      activeDeviceKeyId: keyMaterial.deviceKeyId,
      activeDevicePublicKey: keyMaterial.spkiBase64,
    });
  });

  describe("Deliverable A — preparePublish with P-256 Device Signature", () => {
    it("A1. Accepts valid P-256 signed preparePublish request and creates draft reservation", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      const timestamp = String(Date.now());
      const nonce = crypto.randomUUID();
      const draftId = "draft_p3_signed_1";

      const payloadData = { draftId, title: "Signed Draft", emotions: ["Calm"] };
      const sigData = generateSignature(
        keyMaterial.privateKey,
        testUid,
        activeSessionId,
        keyMaterial.deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        timestamp,
        nonce,
        payloadData
      );

      const requestObj = { ...payloadData, ...sigData };
      const context = { app: { appId: "test" }, auth: { uid: testUid, token: { activeSessionId } } } as any;

      const res = await wrapped(requestObj, context);
      expect(res.status).toBe("RESERVED");
      expect(res.draftId).toBe(draftId);
      expect(res.episodeNumber).toBe(1);

      const resDoc = mockFirestoreDocs.get(`users/${testUid}/private/published_artifacts/draft_reservations/${draftId}`);
      expect(resDoc).toBeDefined();
      expect(resDoc.status).toBe("RESERVED");
      expect(resDoc.approvedTitle).toBe("Signed Draft");

      const nonceDoc = mockFirestoreDocs.get(`users/${testUid}/nonces/${nonce}`);
      expect(nonceDoc).toBeDefined();
    });

    it("A2. Rejects preparePublish with replayed nonce", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      const timestamp = String(Date.now());
      const nonce = crypto.randomUUID();
      const draftId = "draft_p3_replay_1";

      mockFirestoreDocs.set(`users/${testUid}/nonces/${nonce}`, { consumedAt: Date.now() });

      const payloadData = { draftId, title: "Replay Draft", emotions: ["Calm"] };
      const sigData = generateSignature(
        keyMaterial.privateKey,
        testUid,
        activeSessionId,
        keyMaterial.deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        timestamp,
        nonce,
        payloadData
      );

      const requestObj = { ...payloadData, ...sigData };
      const context = { app: { appId: "test" }, auth: { uid: testUid, token: { activeSessionId } } } as any;

      await expect(wrapped(requestObj, context)).rejects.toThrow("Nonce has already been consumed");
    });
  });

  describe("Deliverable B — finalizePublish Recoverable 2-Phase Saga", () => {
    it("B1. Executes full 2-phase publication saga successfully (Tx 1 -> GCS Promotion -> Tx 2 Commit)", async () => {
      const draftId = "draft_p3_saga_success";
      const timestamp = String(Date.now());
      const nonce = crypto.randomUUID();

      mockFirestoreDocs.set(`users/${testUid}/private/published_artifacts/draft_reservations/${draftId}`, {
        draftId,
        ownerUid: testUid,
        episodeNumber: 5,
        status: "RESERVED",
        activeSessionId,
      });

      mockStorageFiles.set(`staging/${testUid}/${draftId}/audio.aac`, {
        exists: true,
        metadata: { size: "2048", generation: "9988" },
      });

      const payloadData = {
        draftId,
        title: "Saga Artifact",
        description: "Tested via Phase 3 Saga",
        emotion: "Calm",
        emotions: ["Calm"],
        durationMs: 5000,
      };

      const sigData = generateSignature(
        keyMaterial.privateKey,
        testUid,
        activeSessionId,
        keyMaterial.deviceKeyId,
        "FINALIZE_PUBLISH",
        "finalizePublish",
        timestamp,
        nonce,
        payloadData
      );

      const wrapped = testEnv.wrap(myFunctions.finalizePublish);
      const context = { app: { appId: "test" }, auth: { uid: testUid, token: { activeSessionId } } } as any;

      const res = await wrapped({ ...payloadData, ...sigData }, context);
      expect(res).toEqual({ status: "SUCCESS", artifactId: draftId });

      const artifactDoc = mockFirestoreDocs.get(`artifacts/${draftId}`);
      expect(artifactDoc).toBeDefined();
      expect(artifactDoc.status).toBe("ACTIVE");
      expect(artifactDoc.title).toBe("Saga Artifact");
      expect(artifactDoc.episodeNumber).toBe(5);

      const resDoc = mockFirestoreDocs.get(`users/${testUid}/private/published_artifacts/draft_reservations/${draftId}`);
      expect(resDoc.status).toBe("PUBLISHED");
    });

    it("B2. Rejects finalizePublish when recoveryFreezeUntil is active", async () => {
      const draftId = "draft_p3_frozen";
      const timestamp = String(Date.now());
      const nonce = crypto.randomUUID();

      mockFirestoreDocs.set(`users/${testUid}/private/settings`, {
        activeSessionId,
        activeDeviceKeyId: keyMaterial.deviceKeyId,
        activeDevicePublicKey: keyMaterial.spkiBase64,
        recoveryFreezeUntil: { toMillis: () => Date.now() + 24 * 60 * 60 * 1000 },
      });

      mockFirestoreDocs.set(`users/${testUid}/private/published_artifacts/draft_reservations/${draftId}`, {
        draftId,
        episodeNumber: 1,
        status: "RESERVED",
      });

      mockStorageFiles.set(`staging/${testUid}/${draftId}/audio.aac`, {
        exists: true,
        metadata: { size: "1024" },
      });

      const payloadData = { draftId, title: "Frozen Draft", durationMs: 1000, emotions: ["Calm"] };
      const sigData = generateSignature(
        keyMaterial.privateKey,
        testUid,
        activeSessionId,
        keyMaterial.deviceKeyId,
        "FINALIZE_PUBLISH",
        "finalizePublish",
        timestamp,
        nonce,
        payloadData
      );

      const wrapped = testEnv.wrap(myFunctions.finalizePublish);
      const context = { app: { appId: "test" }, auth: { uid: testUid, token: { activeSessionId } } } as any;

      await expect(wrapped({ ...payloadData, ...sigData }, context)).rejects.toThrow("Publication or engagement frozen due to recent account recovery.");
    });
  });

  describe("Deliverable C — Signed Engagement Operations", () => {
    it("C1. toggleFollow accepts valid Tier 3 signature and processes follow", async () => {
      const targetAnonId = "anon_target_follow";
      const timestamp = String(Date.now());
      const nonce = crypto.randomUUID();

      mockFirestoreDocs.set("persona_mapping/anon_target_follow", { userId: "target_uid_999" });
      mockFirestoreDocs.set("users/target_uid_999", { anonymousId: "anon_target_follow" });

      const payloadData = {
        targetAnonId,
        operationId: "op_follow_1",
        intentCreatedAtMs: Date.now(),
        expectedBaseGeneration: 0,
        action: "FOLLOW",
      };

      const sigData = generateSignature(
        keyMaterial.privateKey,
        testUid,
        activeSessionId,
        keyMaterial.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        timestamp,
        nonce,
        payloadData
      );

      const wrapped = testEnv.wrap(myFunctions.processFollow);
      const context = { app: { appId: "test" }, auth: { uid: testUid, token: { activeSessionId } } } as any;

      const res = await wrapped({ ...payloadData, ...sigData }, context);
      expect(res.status).toBe("SUCCESS");
      expect(res.generation).toBe(1);
    });

    it("C2. toggleResonation creates resonance and increments reactionCount when correctly signed", async () => {
      const artifactId = "art_resonate_p3";
      const timestamp = String(Date.now());
      const nonce = crypto.randomUUID();

      mockFirestoreDocs.set(`artifacts/${artifactId}`, { id: artifactId, reactionCount: 0 });

      const payloadData = { artifactId, type: "I_HEAR_YOU" };
      const sigData = generateSignature(
        keyMaterial.privateKey,
        testUid,
        activeSessionId,
        keyMaterial.deviceKeyId,
        "TOGGLE_RESONATION",
        "toggleResonation",
        timestamp,
        nonce,
        payloadData
      );

      const wrapped = testEnv.wrap(myFunctions.toggleResonation);
      const context = { app: { appId: "test" }, auth: { uid: testUid, token: { activeSessionId } } } as any;

      const res = await wrapped({ ...payloadData, ...sigData }, context);
      expect(res).toEqual({ status: "SUCCESS", artifactId, isResonated: true });

      expect(mockFirestoreDocs.get(`artifacts/${artifactId}/reactions/${testUid}`)).toBeDefined();
      expect(mockFirestoreDocs.get(`artifacts/${artifactId}`).reactionCount).toBe(1);
    });

    it("C3. postComment posts comment and increments commentCount when correctly signed", async () => {
      const artifactId = "art_comment_p3";
      const timestamp = String(Date.now());
      const nonce = crypto.randomUUID();

      mockFirestoreDocs.set(`artifacts/${artifactId}`, { id: artifactId, commentCount: 0 });

      const payloadData = { artifactId, text: "Reflective thought." };
      const sigData = generateSignature(
        keyMaterial.privateKey,
        testUid,
        activeSessionId,
        keyMaterial.deviceKeyId,
        "POST_COMMENT",
        "postComment",
        timestamp,
        nonce,
        payloadData
      );

      const wrapped = testEnv.wrap(myFunctions.postComment);
      const context = { app: { appId: "test" }, auth: { uid: testUid, token: { activeSessionId } } } as any;

      const res = await wrapped({ ...payloadData, ...sigData }, context);
      expect(res.status).toBe("SUCCESS");
      expect(res.artifactId).toBe(artifactId);
      expect(res.commentId).toBeDefined();

      expect(mockFirestoreDocs.get(`artifacts/${artifactId}`).commentCount).toBe(1);
    });

    it("C4. Rejects engagement operation with tampered device key ID", async () => {
      const artifactId = "art_comment_p3_tampered";
      const timestamp = String(Date.now());
      const nonce = crypto.randomUUID();

      mockFirestoreDocs.set(`artifacts/${artifactId}`, { id: artifactId, commentCount: 0 });

      const payloadData = { artifactId, text: "Tampered comment." };
      const sigData = generateSignature(
        keyMaterial.privateKey,
        testUid,
        activeSessionId,
        "key_wrong_attacker",
        "POST_COMMENT",
        "postComment",
        timestamp,
        nonce,
        payloadData
      );

      const wrapped = testEnv.wrap(myFunctions.postComment);
      const context = { app: { appId: "test" }, auth: { uid: testUid, token: { activeSessionId } } } as any;

      await expect(wrapped({ ...payloadData, ...sigData }, context)).rejects.toThrow("Device key ID mismatch.");
    });
  });
});
