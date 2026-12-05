import functionsTest from "firebase-functions-test";
import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import * as crypto from "crypto";
import * as myFunctions from "../index";
import { encodeCanonicalTlv } from "../util/canonicalTlvEncoder";
import { computeCanonicalJsonDigest } from "../util/canonicalJsonSerializer";

const testEnv = functionsTest({
  projectId: "myartifact-phase3-defect1-test",
});

const mockFirestoreDocs: Map<string, any> = new Map();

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
          if (p.startsWith(collName + "/")) {
            let match = true;
            for (const f of filters) {
              if (f.op === "==" && d[f.field] !== f.val) match = false;
            }
            if (match) {
              docs.push({ id: p.split("/").pop(), data: () => d, ref: createDocRef(p) });
            }
          }
        }
        const finalDocs = limitVal ? docs.slice(0, limitVal) : docs;
        return {
          empty: finalDocs.length === 0,
          docs: finalDocs,
        };
      }),
    };
    return colObj;
  }),
  doc: jest.fn((path: string) => createDocRef(path)),
  runTransaction: jest.fn(async (cb: any) => cb(mockTransaction)),
};

jest.mock("firebase-admin", () => ({
  initializeApp: jest.fn(),
  apps: [] as any[],
  firestore: Object.assign(() => mockFirestore, {
    FieldValue: {
      increment: (n: number) => ({ increment: n }),
      serverTimestamp: () => ({ timestamp: "now" }),
      delete: () => ({ type: "delete" }),
    },
  }),
}));

jest.mock("../util/moderation/rateLimit", () => ({
  checkRateLimitTx: jest.fn(() => Promise.resolve({ allowed: true, remainingTokens: 19, waitTimeMs: 0, rateLimitResetAt: Date.now() + 60000 })),
  checkRateLimit: jest.fn(() => Promise.resolve({ allowed: true, waitMs: 0, currentCapacity: 20 })),
}));

function generateP256KeyPair(): { privateKey: string; publicKeyPem: string; spkiBase64: string; deviceKeyId: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const spkiDer = crypto.createPublicKey(publicKey).export({ type: "spki", format: "der" });
  const spkiBase64 = spkiDer.toString("base64");
  const deviceKeyId = "key_" + crypto.createHash("sha256").update(spkiDer).digest("hex").substring(0, 16);

  return { privateKey, publicKeyPem: publicKey, spkiBase64, deviceKeyId };
}

function generateSignature(
  privateKeyPem: string,
  uid: string,
  sessionId: string,
  deviceKeyId: string,
  operationName: string,
  endpoint: string,
  timestamp: string,
  nonce: string,
  payloadData: any
) {
  const payloadHash = computeCanonicalJsonDigest(payloadData);
  const tlvBytes = encodeCanonicalTlv({
    uid,
    activeSessionId: sessionId,
    deviceKeyId,
    operationName,
    operationVersion: "v1",
    endpoint,
    timestamp,
    nonce,
    payloadHash,
  });

  const signer = crypto.createSign("SHA256");
  signer.update(tlvBytes);
  const signatureBase64 = signer.sign(privateKeyPem, "base64");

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

describe("Phase 3 Defect 1: Elimination of Legacy Follow Intent Authorization Bypass", () => {
  const uid = "phase3_defect1_actor";
  const activeSessionId = "session_phase3_001";
  const targetAnonId = "usr_target_phase3_001";
  const targetUid = "target_uid_phase3_001";
  let keyPair: ReturnType<typeof generateP256KeyPair>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockFirestoreDocs.clear();

    keyPair = generateP256KeyPair();

    mockFirestoreDocs.set(`users/${uid}`, { anonymousId: "usr_actor_phase3_001" });
    mockFirestoreDocs.set(`persona_mapping/${targetAnonId}`, { userId: targetUid });
    mockFirestoreDocs.set(`users/${targetUid}`, { anonymousId: targetAnonId, followersCount: 0, resonanceInCount: 0, relationshipMutationSeq: 0 });
    mockFirestoreDocs.set(`users/${uid}/private/settings`, {
      activeSessionId,
      activeDeviceKeyId: keyPair.deviceKeyId,
      activeDevicePublicKey: keyPair.spkiBase64,
    });
  });

  describe("1. Legacy Trigger Retirement Verification", () => {
    it("onFollowIntentWritten and onFollowIntentDeleted are retired and no longer exported", () => {
      expect((myFunctions as any).onFollowIntentWritten).toBeUndefined();
      expect((myFunctions as any).onFollowIntentDeleted).toBeUndefined();
      expect((myFunctions as any).handleFollowIntentWrite).toBeUndefined();
      expect((myFunctions as any).processFollowIntentTx).toBeUndefined();
    });
  });

  describe("2. Callable Function processFollow (Follow & Unfollow) Tier 3 Authorization", () => {
    it("A. Valid Tier 3 signed processFollow request creates ACTIVE relationship", async () => {
      const wrapped = testEnv.wrap(myFunctions.processFollow);
      const currentTs = Date.now();
      const nonce = "nonce_follow_valid_001";

      const payload = {
        targetAnonId,
        operationId: "op_follow_001",
        intentCreatedAtMs: currentTs,
        expectedBaseGeneration: 0,
        action: "FOLLOW",
      };

      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(currentTs),
        nonce,
        payload
      );

      const res = await wrapped(
        { ...payload, ...sigData },
        { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
      );

      expect(res).toEqual({ status: "SUCCESS", generation: 1 });
      const relDoc = mockFirestoreDocs.get(`users/${uid}/relationships/${targetAnonId}`);
      expect(relDoc).toBeDefined();
      expect(relDoc.state).toBe("ACTIVE");
      expect(relDoc.generation).toBe(1);
    });

    it("B. Valid Tier 3 signed processFollow request with action UNFOLLOW transitions relationship to INACTIVE", async () => {
      // Seed relationship as ACTIVE gen 1
      mockFirestoreDocs.set(`users/${uid}/relationships/${targetAnonId}`, {
        state: "ACTIVE",
        generation: 1,
      });
      mockFirestoreDocs.set(`users/${uid}/resonance_out/${targetAnonId}`, { status: "ACTIVE" });
      mockFirestoreDocs.set(`users/${targetUid}/resonance_in/usr_actor_phase3_001`, { status: "ACTIVE" });

      const wrapped = testEnv.wrap(myFunctions.processFollow);
      const currentTs = Date.now();
      const nonce = "nonce_unfollow_valid_001";

      const payload = {
        targetAnonId,
        operationId: "op_unfollow_001",
        intentCreatedAtMs: currentTs,
        expectedBaseGeneration: 1,
        action: "UNFOLLOW",
      };

      // Android UserRepository signs endpoint "processFollow" for both Follow and Unfollow requests
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(currentTs),
        nonce,
        payload
      );

      const res = await wrapped(
        { ...payload, ...sigData },
        { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
      );

      expect(res).toEqual({ status: "SUCCESS", generation: 2 });
      const relDoc = mockFirestoreDocs.get(`users/${uid}/relationships/${targetAnonId}`);
      expect(relDoc).toBeDefined();
      expect(relDoc.state).toBe("INACTIVE");
      expect(relDoc.generation).toBe(2);
    });

    it("C. Missing signature or signatureMetadata is rejected with invalid-argument", async () => {
      const wrapped = testEnv.wrap(myFunctions.processFollow);
      const currentTs = Date.now();

      const payload = {
        targetAnonId,
        operationId: "op_unsigned_001",
        intentCreatedAtMs: currentTs,
        expectedBaseGeneration: 0,
      };

      await expect(
        wrapped(payload, { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any)
      ).rejects.toThrow("Signature and signatureMetadata (deviceKeyId, timestamp, nonce) are required for physical device enforcement.");
    });

    it("D. Invalid signature (wrong key) is rejected with unauthenticated", async () => {
      const wrapped = testEnv.wrap(myFunctions.processFollow);
      const currentTs = Date.now();

      const wrongKeyPair = generateP256KeyPair();
      const payload = {
        targetAnonId,
        operationId: "op_bad_sig_001",
        intentCreatedAtMs: currentTs,
        expectedBaseGeneration: 0,
        action: "FOLLOW",
      };

      const sigData = generateSignature(
        wrongKeyPair.privateKey, // Signed with wrong key!
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(currentTs),
        "nonce_bad_sig_001",
        payload
      );

      await expect(
        wrapped(
          { ...payload, ...sigData },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Invalid device signature.");
    });

    it("E. Replayed nonce is rejected with already-exists", async () => {
      const wrapped = testEnv.wrap(myFunctions.processFollow);
      const currentTs = Date.now();
      const nonce = "nonce_replay_001";

      const payload1 = {
        targetAnonId,
        operationId: "op_replay_001",
        intentCreatedAtMs: currentTs,
        expectedBaseGeneration: 0,
        action: "FOLLOW",
      };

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

      // First call succeeds
      const res1 = await wrapped(
        { ...payload1, ...sigData1 },
        { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
      );
      expect(res1.status).toBe("SUCCESS");

      // Second call reusing same nonce fails with already-exists
      const payload2 = {
        targetAnonId,
        operationId: "op_replay_002",
        intentCreatedAtMs: currentTs,
        expectedBaseGeneration: 1,
        action: "FOLLOW",
      };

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

    it("F. Stale active session ID is rejected with permission-denied", async () => {
      const wrapped = testEnv.wrap(myFunctions.processFollow);
      const currentTs = Date.now();

      const payload = {
        targetAnonId,
        operationId: "op_stale_session_001",
        intentCreatedAtMs: currentTs,
        expectedBaseGeneration: 0,
        action: "FOLLOW",
      };

      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        "old_stale_session_123", // Mismatched active session!
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(currentTs),
        "nonce_session_001",
        payload
      );

      await expect(
        wrapped(
          { ...payload, ...sigData },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "old_stale_session_123" } } } as any
        )
      ).rejects.toThrow("Session revoked or active session mismatch.");
    });

    it("G. Mismatched active device key ID is rejected with permission-denied", async () => {
      const wrapped = testEnv.wrap(myFunctions.processFollow);
      const currentTs = Date.now();

      const payload = {
        targetAnonId,
        operationId: "op_bad_key_id_001",
        intentCreatedAtMs: currentTs,
        expectedBaseGeneration: 0,
        action: "FOLLOW",
      };

      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        "key_wrong_device_id", // Mismatched device key ID!
        "TOGGLE_FOLLOW",
        "processFollow",
        String(currentTs),
        "nonce_key_001",
        payload
      );

      await expect(
        wrapped(
          { ...payload, ...sigData },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Device key ID mismatch.");
    });

    it("H. Active account recovery freeze blocks processFollow with permission-denied", async () => {
      mockFirestoreDocs.set(`users/${uid}/private/settings`, {
        activeSessionId,
        activeDeviceKeyId: keyPair.deviceKeyId,
        activeDevicePublicKey: keyPair.spkiBase64,
        recoveryFreezeUntil: { toMillis: () => Date.now() + 24 * 60 * 60 * 1000 },
      });

      const wrapped = testEnv.wrap(myFunctions.processFollow);
      const currentTs = Date.now();

      const payload = {
        targetAnonId,
        operationId: "op_freeze_001",
        intentCreatedAtMs: currentTs,
        expectedBaseGeneration: 0,
        action: "FOLLOW",
      };

      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(currentTs),
        "nonce_freeze_001",
        payload
      );

      await expect(
        wrapped(
          { ...payload, ...sigData },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Publication or engagement frozen due to recent account recovery.");
    });

    it("I. Endpoint mismatch (signing processUnfollow but calling processFollow) is rejected", async () => {
      const wrapped = testEnv.wrap(myFunctions.processFollow);
      const currentTs = Date.now();

      const payload = {
        targetAnonId,
        operationId: "op_ep_mismatch_001",
        intentCreatedAtMs: currentTs,
        expectedBaseGeneration: 0,
        action: "UNFOLLOW",
      };

      // Mismatch: sign endpoint "processUnfollow" but send to processFollow callable
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processUnfollow",
        String(currentTs),
        "nonce_ep_mismatch_001",
        payload
      );

      await expect(
        wrapped(
          { ...payload, ...sigData },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Invalid device signature.");
    });

    it("J. Operation mismatch (wrong operationName in canonical request) is rejected", async () => {
      const wrapped = testEnv.wrap(myFunctions.processFollow);
      const currentTs = Date.now();

      const payload = {
        targetAnonId,
        operationId: "op_op_mismatch_001",
        intentCreatedAtMs: currentTs,
        expectedBaseGeneration: 0,
        action: "UNFOLLOW",
      };

      // Mismatch: sign operationName "WRONG_OPERATION" instead of "TOGGLE_FOLLOW"
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "WRONG_OPERATION",
        "processFollow",
        String(currentTs),
        "nonce_op_mismatch_001",
        payload
      );

      await expect(
        wrapped(
          { ...payload, ...sigData },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Invalid device signature.");
    });

    it("K. Action payload mismatch (signing FOLLOW payload digest but sending UNFOLLOW action) is rejected", async () => {
      const wrapped = testEnv.wrap(myFunctions.processFollow);
      const currentTs = Date.now();

      const followPayload = {
        targetAnonId,
        operationId: "op_action_mismatch_001",
        intentCreatedAtMs: currentTs,
        expectedBaseGeneration: 0,
        action: "FOLLOW",
      };

      // Sign payload for FOLLOW
      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(currentTs),
        "nonce_action_mismatch_001",
        followPayload
      );

      // Submit payload with UNFOLLOW
      const unfollowPayload = {
        ...followPayload,
        action: "UNFOLLOW",
      };

      await expect(
        wrapped(
          { ...unfollowPayload, ...sigData },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Payload digest mismatch.");
    });

    it("L. Idempotency and exact retry of Unfollow preserves state and returns established generation", async () => {
      // Seed ACTIVE gen 1
      mockFirestoreDocs.set(`users/${uid}/relationships/${targetAnonId}`, {
        state: "ACTIVE",
        generation: 1,
      });

      const wrapped = testEnv.wrap(myFunctions.processFollow);
      const currentTs = Date.now();

      const payload = {
        targetAnonId,
        operationId: "op_unfollow_idempotent_001",
        intentCreatedAtMs: currentTs,
        expectedBaseGeneration: 1,
        action: "UNFOLLOW",
      };

      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(currentTs),
        "nonce_unfollow_idempotent_001",
        payload
      );

      // First call transitions ACTIVE -> INACTIVE gen 2
      const res1 = await wrapped(
        { ...payload, ...sigData },
        { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
      );
      expect(res1).toEqual({ status: "SUCCESS", generation: 2 });

      // Submitting new operation on already INACTIVE relationship returns ALREADY_INACTIVE
      const nonce2 = "nonce_unfollow_idempotent_002";
      const payloadSubsequent = {
        targetAnonId,
        operationId: "op_unfollow_idempotent_002",
        intentCreatedAtMs: currentTs + 100,
        expectedBaseGeneration: 2,
        action: "UNFOLLOW",
      };

      const sigData2 = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(currentTs + 100),
        nonce2,
        payloadSubsequent
      );

      const res2 = await wrapped(
        { ...payloadSubsequent, ...sigData2 },
        { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
      );

      expect(res2).toEqual({ status: "ACCEPTED_ALREADY_INACTIVE", generation: 2 });
      const relDoc = mockFirestoreDocs.get(`users/${uid}/relationships/${targetAnonId}`);
      expect(relDoc.state).toBe("INACTIVE");
      expect(relDoc.generation).toBe(2);
    });
  });

  describe("3. Strict Action Validation Enforcement", () => {
    async function assertInvalidActionRejected(actionValue: any, nonceSuffix: string) {
      const wrapped = testEnv.wrap(myFunctions.processFollow);
      const currentTs = Date.now();
      const nonce = `nonce_invalid_act_${nonceSuffix}`;
      const payload: any = {
        targetAnonId,
        operationId: `op_invalid_act_${nonceSuffix}`,
        intentCreatedAtMs: currentTs,
        expectedBaseGeneration: 0,
      };
      if (actionValue !== undefined) {
        payload.action = actionValue;
      }

      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(currentTs),
        nonce,
        payload
      );

      const initialTargetDoc = { ...mockFirestoreDocs.get(`users/${targetUid}`) };

      await expect(
        wrapped(
          { ...payload, ...sigData },
          { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
        )
      ).rejects.toThrow("Invalid or missing action. Action must be explicitly 'FOLLOW' or 'UNFOLLOW'.");

      // Verify relationship state remains unchanged (no doc created)
      const relDoc = mockFirestoreDocs.get(`users/${uid}/relationships/${targetAnonId}`);
      expect(relDoc).toBeUndefined();

      // Verify follower/following counters remain unchanged
      const targetDoc = mockFirestoreDocs.get(`users/${targetUid}`);
      expect(targetDoc.followersCount).toBe(initialTargetDoc.followersCount);
      expect(targetDoc.resonanceInCount).toBe(initialTargetDoc.resonanceInCount);

      // Verify no notification outbox entry created
      const notifKeys = Array.from(mockFirestoreDocs.keys()).filter((k: string) => k.includes("/notifications/"));
      expect(notifKeys).toHaveLength(0);

      // Verify no successful operation ledger entry created
      const ledgerKeys = Array.from(mockFirestoreDocs.keys()).filter((k: string) => k.includes("/operations/"));
      expect(ledgerKeys).toHaveLength(0);
    }

    it("1. Valid FOLLOW action continues to invoke processFollowTx", async () => {
      const wrapped = testEnv.wrap(myFunctions.processFollow);
      const currentTs = Date.now();
      const nonce = "nonce_strict_follow_valid";

      const payload = {
        targetAnonId,
        operationId: "op_strict_follow_valid",
        intentCreatedAtMs: currentTs,
        expectedBaseGeneration: 0,
        action: "FOLLOW",
      };

      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(currentTs),
        nonce,
        payload
      );

      const res = await wrapped(
        { ...payload, ...sigData },
        { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
      );

      expect(res).toEqual({ status: "SUCCESS", generation: 1 });
      const relDoc = mockFirestoreDocs.get(`users/${uid}/relationships/${targetAnonId}`);
      expect(relDoc.state).toBe("ACTIVE");
    });

    it("2. Valid UNFOLLOW action continues to invoke processUnfollowTx", async () => {
      // Seed relationship as ACTIVE gen 1
      mockFirestoreDocs.set(`users/${uid}/relationships/${targetAnonId}`, {
        state: "ACTIVE",
        generation: 1,
      });

      const wrapped = testEnv.wrap(myFunctions.processFollow);
      const currentTs = Date.now();
      const nonce = "nonce_strict_unfollow_valid";

      const payload = {
        targetAnonId,
        operationId: "op_strict_unfollow_valid",
        intentCreatedAtMs: currentTs,
        expectedBaseGeneration: 1,
        action: "UNFOLLOW",
      };

      const sigData = generateSignature(
        keyPair.privateKey,
        uid,
        activeSessionId,
        keyPair.deviceKeyId,
        "TOGGLE_FOLLOW",
        "processFollow",
        String(currentTs),
        nonce,
        payload
      );

      const res = await wrapped(
        { ...payload, ...sigData },
        { app: { appId: "test" }, auth: { uid, token: { activeSessionId } } } as any
      );

      expect(res).toEqual({ status: "SUCCESS", generation: 2 });
      const relDoc = mockFirestoreDocs.get(`users/${uid}/relationships/${targetAnonId}`);
      expect(relDoc.state).toBe("INACTIVE");
    });

    it("3. Missing action is rejected and does not invoke transaction", async () => {
      await assertInvalidActionRejected(undefined, "missing");
    });

    it("4. Null action is rejected and does not invoke transaction", async () => {
      await assertInvalidActionRejected(null, "null");
    });

    it("5. Empty action is rejected and does not invoke transaction", async () => {
      await assertInvalidActionRejected("", "empty");
    });

    it("6. Unknown action is rejected and does not invoke transaction", async () => {
      await assertInvalidActionRejected("UNKNOWN", "unknown");
    });

    it("7. Incorrect casing 'follow' is rejected and does not invoke transaction", async () => {
      await assertInvalidActionRejected("follow", "casing_follow");
    });

    it("7b. Incorrect casing 'unfollow' is rejected and does not invoke transaction", async () => {
      await assertInvalidActionRejected("unfollow", "casing_unfollow");
    });

    it("8. Non-string action (number) is rejected and does not invoke transaction", async () => {
      await assertInvalidActionRejected(123, "number");
    });

    it("8b. Non-string action (object) is rejected and does not invoke transaction", async () => {
      await assertInvalidActionRejected({ type: "FOLLOW" }, "object");
    });
  });
});
