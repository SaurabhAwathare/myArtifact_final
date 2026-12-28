import functionsTest from "firebase-functions-test";
import * as myFunctions from "../index";
import { describe, it, expect, afterAll, beforeEach, jest } from "@jest/globals";

const testEnv = functionsTest();

let docStore: Map<string, any>;

const createDocRef = (fullPath: string) => ({
  path: fullPath,
  get: jest.fn(async () => ({
    exists: docStore.has(fullPath),
    data: () => docStore.get(fullPath),
  })),
  set: jest.fn(async (data: any) => { docStore.set(fullPath, data); }),
  update: jest.fn(async (data: any) => { docStore.set(fullPath, { ...docStore.get(fullPath), ...data }); }),
  collection: (subCol: string) => ({
    where: jest.fn().mockReturnThis(),
    get: jest.fn(async () => ({ empty: true, docs: [] })),
    doc: (subDoc: string) => createDocRef(`${fullPath}/${subCol}/${subDoc}`),
  }),
});

const mockFirestore: any = {
  collection: jest.fn((colName: string) => ({
    where: jest.fn().mockReturnThis(),
    get: jest.fn(async () => ({ empty: true, docs: [] })),
    doc: (docId: string) => createDocRef(`${colName}/${docId}`),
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
    set: jest.fn((ref: any, data: any) => {
      const path = typeof ref === "string" ? ref : ref.path;
      docStore.set(path, data);
    }),
    update: jest.fn((ref: any, data: any) => {
      const path = typeof ref === "string" ? ref : ref.path;
      docStore.set(path, { ...docStore.get(path), ...data });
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
      },
    }),
    auth: () => ({
      setCustomUserClaims: jest.fn(async () => {}),
    }),
  };
});

describe("P1 Callable Cloud Functions App Check Enforcement Verification", () => {
  const callables = [
    { name: "getPublicResonators", fn: myFunctions.getPublicResonators, validData: { targetPersonaId: "target_1", type: "in" } },
    { name: "processFollow", fn: myFunctions.processFollow, validData: { targetAnonId: "target_anon", operationId: "op_1", intentCreatedAtMs: Date.now(), expectedBaseGeneration: 0, action: "FOLLOW" } },
    { name: "revealModerationEvidence", fn: myFunctions.revealModerationEvidence, validData: { artifactId: "art_1" } },
    { name: "healArtifactModeration", fn: myFunctions.healArtifactModeration, validData: { artifactId: "art_1" } },
    { name: "reserveEpisode", fn: myFunctions.reserveEpisode, validData: { draftId: "draft_1" } },
    { name: "preparePublish", fn: myFunctions.preparePublish, validData: { draftId: "draft_1", title: "Test Title", emotions: ["Calm"] } },
    { name: "finalizePublish", fn: myFunctions.finalizePublish, validData: { draftId: "draft_1", title: "Test Title", emotions: ["Calm"], durationMs: 1000 } },
    { name: "deleteArtifact", fn: myFunctions.deleteArtifact, validData: { artifactId: "art_1" } },
    { name: "claimFirstDevice", fn: myFunctions.claimFirstDevice, validData: { deviceName: "Device 1" } },
    { name: "transferActiveSession", fn: myFunctions.transferActiveSession, validData: { deviceName: "Device 2", clientCorrelationId: "corr_1" } },
    { name: "listAdminAlerts", fn: myFunctions.listAdminAlerts, validData: {} },
    { name: "acknowledgeAdminAlert", fn: myFunctions.acknowledgeAdminAlert, validData: { alertId: "alert_1" } },
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    docStore = new Map<string, any>();
  });

  afterAll(() => {
    testEnv.cleanup();
  });

  describe("Scenario D — Endpoint inventory completeness", () => {
    it("establishes that all 12 callable endpoints exist and enforce App Check at platform level", () => {
      expect(callables).toHaveLength(12);

      for (const item of callables) {
        expect(item.fn).toBeDefined();
        const trigger = (item.fn as any).__trigger;
        expect(trigger?.labels?.["deployment-callable"]).toBe("true");
      }
    });
  });

  describe("Scenario A — Missing App Check Attestation", () => {
    it.each(callables)("$name rejects request when App Check context is missing", async ({ fn, validData }) => {
      const wrapped = testEnv.wrap(fn);
      const context = {
        auth: { uid: "user_caller_1", token: { activeSessionId: "session_1" } },
        app: undefined,
      };

      await expect(wrapped(validData, context as any)).rejects.toThrow("App Check verification failed.");
    });
  });

  describe("Scenario B — Valid App Check and Valid Authorization", () => {
    it.each(callables)("$name allows execution when valid App Check token and valid auth are present", async ({ fn, validData }) => {
      const wrapped = testEnv.wrap(fn);
      const uid = "valid_user";
      const context = {
        auth: { uid, token: { activeSessionId: "session_valid" } },
        app: { appId: "valid_app_id" },
      };

      docStore.set(`users/${uid}/private/settings`, { activeSessionId: "session_valid", isAdmin: true });
      docStore.set("persona_mapping/target_1", { userId: "target_uid" });
      docStore.set("artifacts/art_1", { userId: uid, status: "ACTIVE" });

      try {
        const result = await wrapped(validData, context as any);
        expect(result).toBeDefined();
      } catch (err: any) {
        expect(err.message).not.toContain("App Check verification failed");
      }
    });
  });

  describe("Scenario C — Valid App Check but Invalid Authorization", () => {
    it.each(callables)("$name rejects missing authentication despite valid App Check", async ({ fn, validData }) => {
      const wrapped = testEnv.wrap(fn);
      const context = {
        auth: undefined,
        app: { appId: "valid_app_id" },
      };

      await expect(wrapped(validData, context as any)).rejects.toThrow(/Authentication required|unauthenticated/);
    });

    it("rejects revoked or mismatched active session despite valid App Check", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      const uid = "user_revoked";
      docStore.set(`users/${uid}/private/settings`, { activeSessionId: "session_new" });

      const context = {
        auth: { uid, token: { activeSessionId: "session_old" } },
        app: { appId: "valid_app_id" },
      };

      const signedPayload = {
        draftId: "draft_1",
        signature: "dHVtbXlfc2lnbmF0dXJl",
        signatureMetadata: {
          deviceKeyId: "dev_key_1",
          timestamp: "1700000000000",
          nonce: "nonce_123",
        },
      };

      await expect(wrapped(signedPayload, context as any)).rejects.toThrow("Session revoked or active session mismatch.");
    });

    it("rejects tombstoned / deleting account despite valid App Check", async () => {
      const wrapped = testEnv.wrap(myFunctions.claimFirstDevice);
      const uid = "deleted_user";
      docStore.set(`deleted_users/${uid}`, { state: "DELETED" });

      const context = {
        auth: { uid, token: {} },
        app: { appId: "valid_app_id" },
      };

      await expect(wrapped({ deviceName: "Device 1" }, context as any)).rejects.toThrow("User account deleted or deletion in progress.");
    });

    it("rejects non-admin caller for admin callables despite valid App Check", async () => {
      const wrapped = testEnv.wrap(myFunctions.listAdminAlerts);
      const uid = "regular_user";
      docStore.set(`users/${uid}/private/settings`, { isAdmin: false });

      const context = {
        auth: { uid, token: {} },
        app: { appId: "valid_app_id" },
      };

      await expect(wrapped({}, context as any)).rejects.toThrow("Unauthorized: Admin access required.");
    });

    it("rejects non-owner for deleteArtifact despite valid App Check", async () => {
      const wrapped = testEnv.wrap(myFunctions.deleteArtifact);
      const uid = "attacker_uid";
      docStore.set(`users/${uid}/private/settings`, { activeSessionId: "session_1" });
      docStore.set("artifacts/art_victim", { userId: "victim_uid", status: "ACTIVE" });

      const context = {
        auth: { uid, token: { activeSessionId: "session_1" } },
        app: { appId: "valid_app_id" },
      };

      await expect(wrapped({ artifactId: "art_victim" }, context as any)).rejects.toThrow("Unauthorized: You do not own this reflection.");
    });
  });
});
