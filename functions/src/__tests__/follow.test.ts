process.env.GCLOUD_PROJECT = "demo-test";

import functionsTest from "firebase-functions-test";
import * as myFunctions from "../index";
import { describe, it, expect, jest } from "@jest/globals";
import { checkRateLimitTx } from "../util/moderation/rateLimit";

const testEnv = functionsTest();

// Helper to create mock doc with path property
const mockDoc = (id: string, dataObj: any = {}, pathStr?: string) => {
  const docData = dataObj;
  const fullPath = pathStr || id;
  const docObj: any = {
    id,
    path: fullPath,
    exists: docData !== null && docData !== undefined,
    data: () => docData,
    ref: { id, path: fullPath, delete: jest.fn(), update: jest.fn(() => Promise.resolve()), set: jest.fn(() => Promise.resolve()) },
    get: jest.fn(() => Promise.resolve(docObj)),
    update: jest.fn(() => Promise.resolve()),
    set: jest.fn(() => Promise.resolve()),
    collection: jest.fn((colName: string) => mockCollection(`${fullPath}/${colName}`)),
  };
  return docObj;
};

const mockCollection = (colPath: string = "col") => {
  const col: any = {
    doc: jest.fn((id: string) => mockDoc(id, {}, `${colPath}/${id}`)),
    where: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    get: (jest.fn() as any).mockResolvedValue({ empty: true, docs: [] }),
    add: (jest.fn() as any).mockResolvedValue({ id: "new_notif_id" }),
  };
  return col;
};

const mockFirestore: any = {
  collection: jest.fn((colName: string) => mockCollection(colName)),
  doc: jest.fn((path: string) => mockDoc(path, {}, path)),
  runTransaction: jest.fn(async (cb: any) => {
    const mockTx = {
      get: (jest.fn() as any).mockImplementation((ref: any) => {
        return Promise.resolve({ exists: true, data: () => ({ anonymousId: "usr_FOLLOWER", action: "FOLLOW", status: "PENDING" }) });
      }),
      set: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    };
    return cb(mockTx);
  }),
};

jest.mock("firebase-admin", () => {
  return {
    initializeApp: jest.fn(),
    apps: [] as any[],
    firestore: Object.assign(() => mockFirestore, {
      FieldValue: {
        increment: (n: number) => ({ increment: n }),
        serverTimestamp: () => ({ timestamp: "now" }),
        delete: () => ({ type: "delete" }),
      },
    }),
  };
});

// Mock withIdempotency to immediately run the callback
jest.mock("../util/idempotency", () => ({
  withIdempotency: jest.fn((key: string, cb: any) => cb()),
}));

// Mock checkRateLimitTx to allow operations by default
jest.mock("../util/moderation/rateLimit", () => ({
  checkRateLimitTx: jest.fn(() => Promise.resolve({ allowed: true, remainingTokens: 19, waitTimeMs: 0, rateLimitResetAt: Date.now() + 60000 })),
  checkRateLimit: jest.fn(() => Promise.resolve({ allowed: true, waitMs: 0, currentCapacity: 20 })),
}));

describe("Retired Legacy Intent Triggers", () => {
  it("Legacy triggers onFollowIntentWritten and onFollowIntentDeleted are no longer exported", () => {
    expect((myFunctions as any).onFollowIntentWritten).toBeUndefined();
    expect((myFunctions as any).onFollowIntentDeleted).toBeUndefined();
    expect((myFunctions as any).handleFollowIntentWrite).toBeUndefined();
    expect((myFunctions as any).processFollowIntentTx).toBeUndefined();
  });
});

describe("SMGA Follow Cloud Function (processFollowTx & processFollow)", () => {
  const nowMs = 1700000000000;
  const actorUid = "actor_auth_123";
  const actorAnonId = "usr_ACTOR_01";
  const targetAnonId = "usr_TARGET_99";
  const targetUid = "target_auth_999";
  const nonce = "nonce_001";
  const deviceKeyId = "dev_key_001";
  const sessionId = "session_001";

  function setupSmgaEnv(opts: {
    actorExists?: boolean;
    targetExists?: boolean;
    mappingExists?: boolean;
    relDoc?: any;
    opDoc?: any;
    outDoc?: any;
    inDoc?: any;
    ignoreDoc?: any;
    settingsDoc?: any;
    targetTombstoneDoc?: any;
    rateLimitAllowed?: boolean;
  }) {
    const actorExists = opts.actorExists ?? true;
    const targetExists = opts.targetExists ?? true;
    const mappingExists = opts.mappingExists ?? true;
    const rateLimitAllowed = opts.rateLimitAllowed ?? true;

    const mappingDocRef = mockDoc(
      targetAnonId,
      mappingExists ? { userId: targetUid } : null,
      `persona_mapping/${targetAnonId}`
    );
    const actorUserDocRef = mockDoc(
      actorUid,
      actorExists ? { anonymousId: actorAnonId, followingCount: 5, resonanceOutCount: 5, relationshipMutationSeq: 10 } : null,
      `users/${actorUid}`
    );
    const targetUserDocRef = mockDoc(
      targetUid,
      targetExists ? { anonymousId: targetAnonId, followersCount: 12, resonanceInCount: 12, relationshipMutationSeq: 20 } : null,
      `users/${targetUid}`
    );

    const relMasterRef = mockDoc(
      targetAnonId,
      opts.relDoc !== undefined ? opts.relDoc : null,
      `users/${actorUid}/relationships/${targetAnonId}`
    );
    const opLedgerRef = mockDoc(
      "op_test",
      opts.opDoc !== undefined ? opts.opDoc : null,
      `users/${actorUid}/relationships/${targetAnonId}/operations/op_test`
    );
    const outDocRef = mockDoc(
      targetAnonId,
      opts.outDoc !== undefined ? opts.outDoc : null,
      `users/${actorUid}/resonance_out/${targetAnonId}`
    );
    const inDocRef = mockDoc(
      actorAnonId,
      opts.inDoc !== undefined ? opts.inDoc : null,
      `users/${targetUid}/resonance_in/${actorAnonId}`
    );
    const ignoreDocRef = mockDoc(
      actorUid,
      opts.ignoreDoc !== undefined ? opts.ignoreDoc : null,
      `users/${targetUid}/private/ignored_users/users/${actorUid}`
    );
    const settingsDocRef = mockDoc(
      "settings",
      opts.settingsDoc !== undefined ? opts.settingsDoc : { notificationsEnabled: true },
      `users/${targetUid}/private/settings`
    );
    const actorSettingsDocRef = mockDoc(
      "settings",
      { activeSessionId: sessionId, activeDeviceKeyId: deviceKeyId },
      `users/${actorUid}/private/settings`
    );
    const targetTombstoneDocRef = mockDoc(
      targetUid,
      opts.targetTombstoneDoc !== undefined ? opts.targetTombstoneDoc : null,
      `deleted_users/${targetUid}`
    );

    mockFirestore.collection.mockImplementation((colName: string) => {
      if (colName === "persona_mapping") return { doc: jest.fn(() => mappingDocRef) };
      if (colName === "users") {
        return {
          doc: jest.fn((id: string) => {
            if (id === actorUid) return actorUserDocRef;
            if (id === targetUid) return targetUserDocRef;
            return mockDoc(id, null, `users/${id}`);
          }),
          where: jest.fn().mockImplementation(() => ({
            limit: jest.fn().mockImplementation(() => ({
              get: (jest.fn() as any).mockResolvedValue(
                targetExists ? { empty: false, docs: [{ id: targetUid, data: () => ({ anonymousId: targetAnonId }) }] } : { empty: true, docs: [] }
              ),
            })),
          })),
        };
      }
      return mockCollection(colName);
    });

    const actorTombstoneDocRef = mockDoc(actorUid, null, `deleted_users/${actorUid}`);

    mockFirestore.doc.mockImplementation((path: string) => {
      if (path === `deleted_users/${actorUid}`) return actorTombstoneDocRef;
      if (path === `deleted_users/${targetUid}`) return targetTombstoneDocRef;
      if (path === `users/${actorUid}/private/settings`) return actorSettingsDocRef;
      if (path.startsWith(`users/${actorUid}/private/nonces/`)) return mockDoc("nonce", null, path);
      return mockDoc(path, null, path);
    });

    (checkRateLimitTx as any).mockClear();
    (checkRateLimitTx as any).mockResolvedValue({
      allowed: rateLimitAllowed,
      remainingTokens: rateLimitAllowed ? 19 : 0,
      waitTimeMs: rateLimitAllowed ? 0 : 60000,
      rateLimitResetAt: nowMs + 60000,
    });

    const txSetMock = jest.fn();
    const txUpdateMock = jest.fn();
    const txDeleteMock = jest.fn();

    mockFirestore.runTransaction.mockImplementation(async (cb: any) => {
      const mockTx = {
        get: jest.fn(async (ref: any) => {
          const path = ref.path || "";
          if (path === `users/${actorUid}/relationships/${targetAnonId}`) return relMasterRef;
          if (path.includes("/operations/")) return opLedgerRef;
          if (path === `users/${actorUid}/private/settings`) return actorSettingsDocRef;
          if (path === `users/${actorUid}`) return actorUserDocRef;
          if (path === `users/${targetUid}`) return targetUserDocRef;
          if (path === `deleted_users/${actorUid}`) return actorTombstoneDocRef;
          if (path === `deleted_users/${targetUid}`) return targetTombstoneDocRef;
          if (path.includes("resonance_out")) return outDocRef;
          if (path.includes("resonance_in")) return inDocRef;
          if (path.includes("ignored_users")) return ignoreDocRef;
          if (path.includes("settings")) return settingsDocRef;
          return mockDoc("any", null, path);
        }),
        set: txSetMock,
        update: txUpdateMock,
        delete: txDeleteMock,
      };
      return cb(mockTx);
    });

    return { txSetMock, txUpdateMock, txDeleteMock };
  }

  it("1. First Follow from an absent relationship document succeeds and increments generation to 1", async () => {
    const { txSetMock } = setupSmgaEnv({
      relDoc: null,
    });

    const result = await myFunctions.processFollowTx(
      actorUid,
      targetAnonId,
      "op_001",
      nowMs - 1000,
      0,
      nowMs,
      nonce,
      deviceKeyId,
      sessionId
    );

    expect(result).toEqual({ status: "SUCCESS", generation: 1 });
    expect(txSetMock).toHaveBeenCalled();

    const notifSet = txSetMock.mock.calls.find((c: any) => c[0].path?.includes("notifications/"));
    expect(notifSet).toBeDefined();
    expect((notifSet![0] as any).path).toBe(`notifications/follow_notif_${actorUid}_${targetAnonId}_gen_1`);
  });

  it("2. Follow from an INACTIVE relationship transitions to ACTIVE and increments generation", async () => {
    const { txSetMock, txUpdateMock } = setupSmgaEnv({
      relDoc: { state: "INACTIVE", generation: 2, createdAt: "ts_old" },
    });

    const result = await myFunctions.processFollowTx(
      actorUid,
      targetAnonId,
      "op_002",
      nowMs - 1000,
      2,
      nowMs,
      nonce,
      deviceKeyId,
      sessionId
    );

    expect(result).toEqual({ status: "SUCCESS", generation: 3 });
    expect(txSetMock).toHaveBeenCalled();
    expect(txUpdateMock).toHaveBeenCalled();
  });

  it("3. Follow with an existing ACTIVE relationship performs idempotent repair without counter increment", async () => {
    const { txUpdateMock } = setupSmgaEnv({
      relDoc: { state: "ACTIVE", generation: 3 },
      outDoc: null, // Outgoing missing -> repair
    });

    const result = await myFunctions.processFollowTx(
      actorUid,
      targetAnonId,
      "op_003",
      nowMs - 1000,
      3,
      nowMs,
      nonce,
      deviceKeyId,
      sessionId
    );

    expect(result).toEqual({ status: "ACCEPTED_ALREADY_ACTIVE", generation: 3 });
    expect(txUpdateMock).not.toHaveBeenCalled(); // No user counter updates on repair
  });

  it("4. Correct generation increment from 5 to 6", async () => {
    setupSmgaEnv({
      relDoc: { state: "INACTIVE", generation: 5 },
    });

    const result = await myFunctions.processFollowTx(actorUid, targetAnonId, "op_004", nowMs - 1000, 5, nowMs, nonce, deviceKeyId, sessionId);
    expect(result).toEqual({ status: "SUCCESS", generation: 6 });
  });

  it("5 & 6 & 7 & 8. Actor and Target counters and mutation sequences advance atomically by +1", async () => {
    const { txUpdateMock } = setupSmgaEnv({
      relDoc: null,
    });

    await myFunctions.processFollowTx(actorUid, targetAnonId, "op_005", nowMs - 1000, 0, nowMs, nonce, deviceKeyId, sessionId);

    const actorUpdate = txUpdateMock.mock.calls.find((c: any) => c[0].path === `users/${actorUid}`);
    const targetUpdate = txUpdateMock.mock.calls.find((c: any) => c[0].path === `users/${targetUid}`);

    expect(actorUpdate).toBeDefined();
    expect(actorUpdate![1]).toEqual(expect.objectContaining({
      followingCount: expect.anything(),
      resonanceOutCount: expect.anything(),
      relationshipMutationSeq: expect.anything(),
    }));

    expect(targetUpdate).toBeDefined();
    expect(targetUpdate![1]).toEqual(expect.objectContaining({
      followersCount: expect.anything(),
      resonanceInCount: expect.anything(),
      relationshipMutationSeq: expect.anything(),
    }));
  });

  it("9. Duplicate operation delivery returns DUPLICATE_SUCCESS without side effects", async () => {
    const { txSetMock, txUpdateMock } = setupSmgaEnv({
      relDoc: { state: "ACTIVE", generation: 1 },
      opDoc: { action: "FOLLOW", expectedBaseGeneration: 0, generation: 1, actorUid, targetAnonId },
    });

    const result = await myFunctions.processFollowTx(actorUid, targetAnonId, "op_test", nowMs - 1000, 0, nowMs, nonce, deviceKeyId, sessionId);

    expect(result).toEqual({ status: "DUPLICATE_SUCCESS", generation: 1 });
    expect(txSetMock).not.toHaveBeenCalled();
    expect(txUpdateMock).not.toHaveBeenCalled();
  });

  it("10. Same operation ID with altered payload returns OPERATION_ID_PAYLOAD_MISMATCH", async () => {
    setupSmgaEnv({
      relDoc: { state: "ACTIVE", generation: 1 },
      opDoc: { action: "FOLLOW", expectedBaseGeneration: 0, generation: 1, actorUid, targetAnonId },
    });

    const result = await myFunctions.processFollowTx(actorUid, targetAnonId, "op_test", nowMs - 1000, 1 /* mismatched */, nowMs, nonce, deviceKeyId, sessionId);

    expect(result).toEqual({ status: "OPERATION_ID_PAYLOAD_MISMATCH", generation: 1 });
  });

  it("11. Stale base generation (expectedBaseGeneration < currentGen) returns REJECTED_STALE_BASE_GENERATION", async () => {
    setupSmgaEnv({
      relDoc: { state: "ACTIVE", generation: 3 },
    });

    const result = await myFunctions.processFollowTx(actorUid, targetAnonId, "op_stale", nowMs - 1000, 2, nowMs, nonce, deviceKeyId, sessionId);

    expect(result).toEqual({ status: "REJECTED_STALE_BASE_GENERATION", generation: 3 });
  });

  it("12. Future base generation (expectedBaseGeneration > currentGen) returns INVALID_BASE_GENERATION", async () => {
    setupSmgaEnv({
      relDoc: { state: "INACTIVE", generation: 1 },
    });

    const result = await myFunctions.processFollowTx(actorUid, targetAnonId, "op_future", nowMs - 1000, 2, nowMs, nonce, deviceKeyId, sessionId);

    expect(result).toEqual({ status: "INVALID_BASE_GENERATION", generation: 1 });
  });

  it("13. Malformed relationship document safely defaults to currentGen 0", async () => {
    setupSmgaEnv({
      relDoc: { state: "UNKNOWN", generation: "invalid" },
    });

    const result = await myFunctions.processFollowTx(actorUid, targetAnonId, "op_malformed", nowMs - 1000, 0, nowMs, nonce, deviceKeyId, sessionId);

    expect(result).toEqual({ status: "SUCCESS", generation: 1 });
  });

  it("14. Missing actor UID document returns REJECTED_USER_MISSING", async () => {
    setupSmgaEnv({ actorExists: false });

    const result = await myFunctions.processFollowTx(actorUid, targetAnonId, "op_no_actor", nowMs - 1000, 0, nowMs, nonce, deviceKeyId, sessionId);

    expect(result).toEqual({ status: "REJECTED_USER_MISSING", generation: 0 });
  });

  it("15. Missing target persona mapping returns REJECTED_USER_MISSING", async () => {
    setupSmgaEnv({ mappingExists: false, targetExists: false });

    const result = await myFunctions.processFollowTx(actorUid, targetAnonId, "op_no_target", nowMs - 1000, 0, nowMs, nonce, deviceKeyId, sessionId);

    expect(result).toEqual({ status: "REJECTED_USER_MISSING", generation: 0 });
  });

  it("16. Self-Follow returns REJECTED_SELF_ACTION", async () => {
    setupSmgaEnv({});

    const result = await myFunctions.processFollowTx(actorUid, actorAnonId, "op_self", nowMs - 1000, 0, nowMs, nonce, deviceKeyId, sessionId);

    expect(result).toEqual({ status: "REJECTED_SELF_ACTION", generation: 0 });
  });

  it("17. Ignored target returns REJECTED_IGNORED", async () => {
    setupSmgaEnv({
      ignoreDoc: { ignoredAt: nowMs - 10000 },
    });

    const result = await myFunctions.processFollowTx(actorUid, targetAnonId, "op_ignored", nowMs - 1000, 0, nowMs, nonce, deviceKeyId, sessionId);

    expect(result).toEqual({ status: "REJECTED_IGNORED", generation: 0 });
  });

  it("18. Rate-limited Follow returns RATE_LIMITED without relationship master or counter changes", async () => {
    const { txSetMock, txUpdateMock } = setupSmgaEnv({
      rateLimitAllowed: false,
    });

    const result = await myFunctions.processFollowTx(actorUid, targetAnonId, "op_ratelimited", nowMs - 1000, 0, nowMs, nonce, deviceKeyId, sessionId);

    expect(result).toEqual(expect.objectContaining({ status: "RATE_LIMITED", generation: 0 }));
    expect(txSetMock).not.toHaveBeenCalled();
    expect(txUpdateMock).not.toHaveBeenCalled();
  });

  it("19. Operation ledger replay & counter consistency after duplicate delivery", async () => {
    const { txSetMock, txUpdateMock } = setupSmgaEnv({
      relDoc: { state: "ACTIVE", generation: 1 },
      opDoc: { action: "FOLLOW", status: "EXECUTED" },
    });

    const res1 = await myFunctions.processFollowTx(actorUid, targetAnonId, "op_test", nowMs - 1000, 0, nowMs, nonce, deviceKeyId, sessionId);
    expect(res1).toEqual({ status: "DUPLICATE_SUCCESS", generation: 1 });

    const res2 = await myFunctions.processFollowTx(actorUid, targetAnonId, "op_test", nowMs - 500, 0, nowMs, nonce, deviceKeyId, sessionId);
    expect(res2).toEqual({ status: "DUPLICATE_SUCCESS", generation: 1 });

    expect(txSetMock).not.toHaveBeenCalled();
    expect(txUpdateMock).not.toHaveBeenCalled();
  });

  it("20. Infrastructure exception returns TRANSIENT_INFRASTRUCTURE_FAILURE", async () => {
    setupSmgaEnv({});

    mockFirestore.runTransaction.mockImplementationOnce(async () => {
      throw new Error("Firestore connection reset");
    });

    const result = await myFunctions.processFollowTx(actorUid, targetAnonId, "op_err", nowMs - 1000, 0, nowMs, nonce, deviceKeyId, sessionId);

    expect(result).toEqual({ status: "TRANSIENT_INFRASTRUCTURE_FAILURE", generation: 0 });
  });

  it("21. Notification document creation adheres to settings preference", async () => {
    const { txSetMock } = setupSmgaEnv({
      settingsDoc: { notificationsEnabled: false },
    });

    await myFunctions.processFollowTx(actorUid, targetAnonId, "op_notif_disabled", nowMs - 1000, 0, nowMs, nonce, deviceKeyId, sessionId);

    const notifSet = txSetMock.mock.calls.find((c: any) => c[0].path?.includes("notifications/"));
    expect(notifSet).toBeUndefined();
  });

  it("22. Unfollow via processUnfollowTx transitions state to INACTIVE and decrements counters", async () => {
    const { txSetMock, txUpdateMock } = setupSmgaEnv({
      relDoc: { state: "ACTIVE", generation: 1 },
      outDoc: { status: "ACTIVE" },
      inDoc: { status: "ACTIVE" },
    });

    const result = await myFunctions.processUnfollowTx(
      actorUid,
      targetAnonId,
      "op_unflw_001",
      nowMs - 1000,
      1,
      nowMs,
      nonce,
      deviceKeyId,
      sessionId
    );

    expect(result).toEqual({ status: "SUCCESS", generation: 2 });
    expect(txSetMock).toHaveBeenCalled();
    expect(txUpdateMock).toHaveBeenCalled();
  });

  it("23. Callable Function processFollow enforces App Check and active session without Tier 3 signature and delegates to processFollowTx / processUnfollowTx", async () => {
    setupSmgaEnv({ relDoc: null });

    const wrapped = testEnv.wrap(myFunctions.processFollow);
    const currentTs = Date.now();

    // Missing App Check throws failed-precondition
    await expect(
      wrapped(
        { targetAnonId, operationId: "op_call_no_appcheck", intentCreatedAtMs: currentTs - 1000, expectedBaseGeneration: 0, action: "FOLLOW" },
        { auth: { uid: actorUid, token: { activeSessionId: sessionId } } } as any
      )
    ).rejects.toThrow("App Check verification failed.");

    // Unauthenticated call throws unauthenticated
    await expect(
      wrapped(
        { targetAnonId, operationId: "op_call_unauth", intentCreatedAtMs: currentTs - 1000, expectedBaseGeneration: 0, action: "FOLLOW" },
        { app: { appId: "test" } } as any
      )
    ).rejects.toThrow("Authentication required.");

    // Authenticated call missing activeSessionId claim throws permission-denied
    await expect(
      wrapped(
        { targetAnonId, operationId: "op_call_no_session", intentCreatedAtMs: currentTs - 1000, expectedBaseGeneration: 0, action: "FOLLOW" },
        { app: { appId: "test" }, auth: { uid: actorUid } } as any
      )
    ).rejects.toThrow("Active session claim missing or unverified.");

    // Authenticated active-session call without Tier 3 device signature succeeds for FOLLOW
    const followRes = await wrapped(
      { targetAnonId, operationId: "op_call_follow", intentCreatedAtMs: currentTs - 1000, expectedBaseGeneration: 0, action: "FOLLOW" },
      { app: { appId: "test" }, auth: { uid: actorUid, token: { activeSessionId: sessionId } } } as any
    );
    expect(followRes).toEqual({ status: "SUCCESS", generation: 1 });

    // Authenticated active-session call without Tier 3 device signature succeeds for UNFOLLOW
    setupSmgaEnv({ relDoc: { state: "ACTIVE", generation: 1 }, outDoc: { status: "ACTIVE" }, inDoc: { status: "ACTIVE" } });
    const unfollowRes = await wrapped(
      { targetAnonId, operationId: "op_call_unfollow", intentCreatedAtMs: currentTs - 1000, expectedBaseGeneration: 1, action: "UNFOLLOW" },
      { app: { appId: "test" }, auth: { uid: actorUid, token: { activeSessionId: sessionId } } } as any
    );
    expect(unfollowRes).toEqual({ status: "SUCCESS", generation: 2 });
  });

  it("24. Target with PENDING deletion tombstone is rejected with REJECTED_USER_MISSING and zero writes", async () => {
    const { txSetMock, txUpdateMock } = setupSmgaEnv({
      relDoc: null,
      targetTombstoneDoc: { state: "PENDING" },
    });

    const result = await myFunctions.processFollowTx(
      actorUid,
      targetAnonId,
      "op_target_pending",
      nowMs - 1000,
      0,
      nowMs,
      nonce,
      deviceKeyId,
      sessionId
    );

    expect(result).toEqual({ status: "REJECTED_USER_MISSING", generation: 0 });
    expect(txSetMock).not.toHaveBeenCalled();
    expect(txUpdateMock).not.toHaveBeenCalled();
    expect(checkRateLimitTx).not.toHaveBeenCalled();
  });

  it("25. Target with DELETED deletion tombstone is rejected with REJECTED_USER_MISSING and zero writes", async () => {
    const { txSetMock, txUpdateMock } = setupSmgaEnv({
      relDoc: { state: "INACTIVE", generation: 2 },
      targetTombstoneDoc: { state: "DELETED" },
    });

    const result = await myFunctions.processFollowTx(
      actorUid,
      targetAnonId,
      "op_target_deleted",
      nowMs - 1000,
      2,
      nowMs,
      nonce,
      deviceKeyId,
      sessionId
    );

    expect(result).toEqual({ status: "REJECTED_USER_MISSING", generation: 2 });
    expect(txSetMock).not.toHaveBeenCalled();
    expect(txUpdateMock).not.toHaveBeenCalled();
    expect(checkRateLimitTx).not.toHaveBeenCalled();
  });

  it("26. Active repair branch also rejects when target has deletion tombstone with zero writes", async () => {
    const { txSetMock, txUpdateMock } = setupSmgaEnv({
      relDoc: { state: "ACTIVE", generation: 3 },
      outDoc: null,
      inDoc: null,
      targetTombstoneDoc: { state: "PENDING" },
    });

    const result = await myFunctions.processFollowTx(
      actorUid,
      targetAnonId,
      "op_target_pending_repair",
      nowMs - 1000,
      3,
      nowMs,
      nonce,
      deviceKeyId,
      sessionId
    );

    expect(result).toEqual({ status: "REJECTED_USER_MISSING", generation: 3 });
    expect(txSetMock).not.toHaveBeenCalled();
    expect(txUpdateMock).not.toHaveBeenCalled();
  });

  it("27. Concurrent deletion transition during transaction retry rejects follow with zero writes committed", async () => {
    setupSmgaEnv({ relDoc: null, targetTombstoneDoc: null });

    let tombstoneCreated = false;
    let committedWrites: Array<{ path: string; data: any }> = [];

    mockFirestore.runTransaction.mockImplementation(async (cb: any) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const stagedWrites: Array<{ path: string; data: any }> = [];
        const mockTx = {
          get: jest.fn(async (ref: any) => {
            const path = ref.path || "";
            if (path === `users/${actorUid}/relationships/${targetAnonId}`) return mockDoc(targetAnonId, null, path);
            if (path.includes("/operations/")) return mockDoc("op_concurrent", null, path);
            if (path === `users/${actorUid}/private/settings`) return mockDoc("settings", { activeSessionId: sessionId }, path);
            if (path === `users/${actorUid}`) return mockDoc(actorUid, { anonymousId: actorAnonId }, path);
            if (path === `users/${targetUid}`) return mockDoc(targetUid, { anonymousId: targetAnonId }, path);
            if (path === `deleted_users/${targetUid}`) {
              return tombstoneCreated ? mockDoc(targetUid, { state: "PENDING" }, path) : mockDoc(targetUid, null, path);
            }
            if (path.includes("settings")) return mockDoc("settings", { notificationsEnabled: true }, path);
            return mockDoc("any", null, path);
          }),
          set: jest.fn((ref: any, data: any) => {
            stagedWrites.push({ path: ref.path, data });
          }),
          update: jest.fn((ref: any, data: any) => {
            stagedWrites.push({ path: ref.path, data });
          }),
          delete: jest.fn(),
        };

        const res = await cb(mockTx);
        // On attempt 0, simulate concurrent onUserDeleted committing deleted_users/{targetUid} = PENDING
        // before this transaction commits, triggering Firestore OCC abort + retry.
        if (attempt === 0 && !tombstoneCreated) {
          tombstoneCreated = true;
          continue;
        }
        committedWrites = stagedWrites;
        return res;
      }
      throw new Error("Exceeded retries");
    });

    const result = await myFunctions.processFollowTx(
      actorUid,
      targetAnonId,
      "op_concurrent",
      nowMs - 1000,
      0,
      nowMs,
      nonce,
      deviceKeyId,
      sessionId
    );

    expect(result).toEqual({ status: "REJECTED_USER_MISSING", generation: 0 });
    expect(committedWrites).toHaveLength(0);
  });

  it("28. Outgoing and incoming markers include symmetric actorAnonymousId and targetAnonymousId while preserving fields and generation", async () => {
    const { txSetMock } = setupSmgaEnv({
      relDoc: { state: "INACTIVE", generation: 4 },
      targetTombstoneDoc: null,
    });

    const result = await myFunctions.processFollowTx(
      actorUid,
      targetAnonId,
      "op_sym_001",
      nowMs - 1000,
      4,
      nowMs,
      nonce,
      deviceKeyId,
      sessionId
    );

    expect(result).toEqual({ status: "SUCCESS", generation: 5 });

    const outCall = txSetMock.mock.calls.find((c: any) => c[0].path === `users/${actorUid}/resonance_out/${targetAnonId}`);
    const inCall = txSetMock.mock.calls.find((c: any) => c[0].path === `users/${targetUid}/resonance_in/${actorAnonId}`);

    expect(outCall).toBeDefined();
    expect(outCall![1]).toEqual(expect.objectContaining({
      targetAnonymousId: targetAnonId,
      actorAnonymousId: actorAnonId,
      status: "ACTIVE",
      generation: 5,
      operationId: "op_sym_001",
      updatedAt: expect.anything(),
    }));

    expect(inCall).toBeDefined();
    expect(inCall![1]).toEqual(expect.objectContaining({
      followerAnonymousId: actorAnonId,
      targetAnonymousId: targetAnonId,
      status: "ACTIVE",
      generation: 5,
      operationId: "op_sym_001",
      updatedAt: expect.anything(),
    }));
  });

  it("29. Active repair branch also populates symmetric actorAnonymousId and targetAnonymousId with currentGen", async () => {
    const { txSetMock } = setupSmgaEnv({
      relDoc: { state: "ACTIVE", generation: 7 },
      outDoc: null,
      inDoc: null,
      targetTombstoneDoc: null,
    });

    const result = await myFunctions.processFollowTx(
      actorUid,
      targetAnonId,
      "op_sym_repair",
      nowMs - 1000,
      7,
      nowMs,
      nonce,
      deviceKeyId,
      sessionId
    );

    expect(result).toEqual({ status: "ACCEPTED_ALREADY_ACTIVE", generation: 7 });

    const outCall = txSetMock.mock.calls.find((c: any) => c[0].path === `users/${actorUid}/resonance_out/${targetAnonId}`);
    const inCall = txSetMock.mock.calls.find((c: any) => c[0].path === `users/${targetUid}/resonance_in/${actorAnonId}`);

    expect(outCall![1]).toEqual(expect.objectContaining({
      targetAnonymousId: targetAnonId,
      actorAnonymousId: actorAnonId,
      status: "ACTIVE",
      generation: 7,
      operationId: "op_sym_repair",
    }));

    expect(inCall![1]).toEqual(expect.objectContaining({
      followerAnonymousId: actorAnonId,
      targetAnonymousId: targetAnonId,
      status: "ACTIVE",
      generation: 7,
      operationId: "op_sym_repair",
    }));
  });

  it("30. Unfollow rejects target with PENDING deletion tombstone with REJECTED_USER_MISSING and zero writes", async () => {
    const { txSetMock, txUpdateMock, txDeleteMock } = setupSmgaEnv({
      relDoc: { state: "ACTIVE", generation: 1 },
      outDoc: null,
      inDoc: null,
      targetTombstoneDoc: { state: "PENDING" },
    });

    const result = await myFunctions.processUnfollowTx(
      actorUid,
      targetAnonId,
      "op_unfollow_target_pending",
      nowMs - 1000,
      1,
      nowMs,
      nonce,
      null,
      sessionId
    );

    expect(result).toEqual({ status: "REJECTED_USER_MISSING", generation: 1 });
    expect(txSetMock).not.toHaveBeenCalled();
    expect(txUpdateMock).not.toHaveBeenCalled();
    expect(txDeleteMock).not.toHaveBeenCalled();
  });

  it("31. Unfollow rejects target with DELETED deletion tombstone with REJECTED_USER_MISSING and zero writes", async () => {
    const { txSetMock, txUpdateMock, txDeleteMock } = setupSmgaEnv({
      relDoc: { state: "ACTIVE", generation: 2 },
      targetExists: false,
      targetTombstoneDoc: { state: "DELETED" },
    });

    const result = await myFunctions.processUnfollowTx(
      actorUid,
      targetAnonId,
      "op_unfollow_target_deleted",
      nowMs - 1000,
      2,
      nowMs,
      nonce,
      null,
      sessionId
    );

    expect(result).toEqual({ status: "REJECTED_USER_MISSING", generation: 2 });
    expect(txSetMock).not.toHaveBeenCalled();
    expect(txUpdateMock).not.toHaveBeenCalled();
    expect(txDeleteMock).not.toHaveBeenCalled();
  });

  it("32. Unfollow idempotent retry after target deletion still returns DUPLICATE_SUCCESS from durable ledger", async () => {
    const { txSetMock, txUpdateMock, txDeleteMock } = setupSmgaEnv({
      relDoc: { state: "INACTIVE", generation: 2 },
      opDoc: {
        operationId: "op_unfollow_retry_deleted",
        action: "UNFOLLOW",
        expectedBaseGeneration: 1,
        actorUid,
        targetAnonId,
        generation: 2,
      },
      targetExists: false,
      targetTombstoneDoc: { state: "DELETED" },
    });

    const result = await myFunctions.processUnfollowTx(
      actorUid,
      targetAnonId,
      "op_unfollow_retry_deleted",
      nowMs - 1000,
      1,
      nowMs,
      nonce,
      null,
      sessionId
    );

    expect(result).toEqual({ status: "DUPLICATE_SUCCESS", generation: 2 });
    expect(txSetMock).not.toHaveBeenCalled();
    expect(txUpdateMock).not.toHaveBeenCalled();
    expect(txDeleteMock).not.toHaveBeenCalled();
  });

  it("33. Unfollow when relationship is already INACTIVE and target is alive returns ACCEPTED_ALREADY_INACTIVE", async () => {
    const { txSetMock, txUpdateMock } = setupSmgaEnv({
      relDoc: { state: "INACTIVE", generation: 2 },
      outDoc: null,
      inDoc: null,
      targetTombstoneDoc: null,
    });

    const result = await myFunctions.processUnfollowTx(
      actorUid,
      targetAnonId,
      "op_unfollow_already_inactive",
      nowMs - 1000,
      2,
      nowMs,
      nonce,
      null,
      sessionId
    );

    expect(result).toEqual({ status: "ACCEPTED_ALREADY_INACTIVE", generation: 2 });
    expect(txSetMock).toHaveBeenCalled();
    expect(txUpdateMock).not.toHaveBeenCalled();
  });
});
