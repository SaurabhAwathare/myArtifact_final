import * as admin from "firebase-admin";
import functionsTest from "firebase-functions-test";
import { FieldValue } from "firebase-admin/firestore";
import { describe, it, expect, beforeAll, afterAll, beforeEach, jest } from "@jest/globals";
import * as crypto from "crypto";
import { encodeCanonicalTlv } from "../util/canonicalTlvEncoder";
import { computeCanonicalJsonDigest } from "../util/canonicalJsonSerializer";
import {
  preparePublish,
  finalizePublish,
  reserveEpisode,
} from "../index";
import {
  transferActiveSessionHandler,
} from "../session";

const testEnv = functionsTest();

function generateTestSig(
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

  return {
    signature: sigDer.toString("base64"),
    signatureMetadata: {
      deviceKeyId,
      timestamp,
      nonce,
      payloadHash,
    },
  };
}

describe("P0 Real Firestore Emulator Verification Suite", () => {
  let db: admin.firestore.Firestore;
  let auth: admin.auth.Auth;

  beforeAll(() => {
    // Force connect to local Firestore & Auth emulators
    process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";

    if (admin.apps.length === 0) {
      admin.initializeApp({
        projectId: "myartifact-555e3",
      });
    }

    db = admin.firestore();
    auth = admin.auth();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    await db.doc("system/config").set({ publishingEnabled: true });
  });

  afterAll(async () => {
    testEnv.cleanup();
  });

  async function createOrResetAuthUser(uid: string, email: string = `${uid}@example.com`) {
    try {
      await auth.deleteUser(uid);
    } catch (_e) {
      // Ignore if user does not exist
    }
    await auth.createUser({
      uid,
      email,
    });
  }

  describe("Test A — Published Reservation Immutability", () => {
    it("A1: preparePublish on a PUBLISHED reservation fails with failed-precondition, preserves status and 50-cap", async () => {
      const uid = "user_test_a1";
      await createOrResetAuthUser(uid);

      const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const spkiDer = publicKey.export({ type: "spki", format: "der" });
      const spkiBase64 = spkiDer.toString("base64");
      const deviceKeyId = "key_" + crypto.createHash("sha256").update(spkiDer).digest("hex").substring(0, 16);

      await db.doc(`users/${uid}`).set({
        anonymousId: "anon_a1",
        anonymousName: "User A1",
        identityMetadata: { identityResetVersion: 0 },
      });

      await db.doc(`users/${uid}/private/settings`).set({
        activeSessionId: "sess_A1",
        activeDeviceName: "Device A1",
        activeDeviceKeyId: deviceKeyId,
        activeDevicePublicKey: spkiBase64,
      });

      const artifactsColl = db.collection(`users/${uid}/private/published_artifacts/artifacts`);

      // Seed 50 active RESERVED reservations
      for (let i = 0; i < 50; i++) {
        await artifactsColl.doc(`draft_active_${i}`).set({
          draftId: `draft_active_${i}`,
          ownerUid: uid,
          status: "RESERVED",
          episodeNumber: i + 1,
        });
      }

      // Seed 1 PUBLISHED reservation
      const pubDraftId = "draft_published_100";
      await artifactsColl.doc(pubDraftId).set({
        draftId: pubDraftId,
        ownerUid: uid,
        status: "PUBLISHED",
        episodeNumber: 100,
        approvedTitle: "Originally Published Title",
        approvedEmotions: ["Calm"],
        metadataDigest: "digest_100",
        createdAt: FieldValue.serverTimestamp(),
        publishedAt: FieldValue.serverTimestamp(),
      });

      const wrappedPrepare = testEnv.wrap(preparePublish);
      const context = { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "sess_A1" } } } as any;

      const payloadA1 = { draftId: pubDraftId, title: "Attempted Reactivation Title", emotions: ["Calm"] };
      const sigDataA1 = generateTestSig(
        privateKey,
        uid,
        "sess_A1",
        deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        "nonce_a1_pub",
        payloadA1
      );

      // Call preparePublish with published draft ID
      let err: any = null;
      try {
        await wrappedPrepare(
          { ...payloadA1, ...sigDataA1 },
          context
        );
      } catch (e) {
        err = e;
      }

      expect(err).not.toBeNull();
      expect(err.code).toBe("failed-precondition");
      expect(err.message).toBe("Publication reservation is already published.");

      // Verify Firestore document state
      const pubDocSnap = await artifactsColl.doc(pubDraftId).get();
      expect(pubDocSnap.exists).toBe(true);
      const pubData = pubDocSnap.data();
      expect(pubData?.status).toBe("PUBLISHED");
      expect(pubData?.approvedTitle).toBe("Originally Published Title");
      expect(pubData?.episodeNumber).toBe(100);

      // Verify active reservation count remains exactly 50
      const activeResSnap = await artifactsColl.where("status", "==", "RESERVED").get();
      expect(activeResSnap.size).toBe(50);
    });

    it("A2: reserveEpisode on a PUBLISHED reservation fails with failed-precondition, preserves status and 50-cap", async () => {
      const uid = "user_test_a2";
      await createOrResetAuthUser(uid);

      await db.doc(`users/${uid}`).set({
        anonymousId: "anon_a2",
        anonymousName: "User A2",
        identityMetadata: { identityResetVersion: 0 },
      });

      await db.doc(`users/${uid}/private/settings`).set({
        activeSessionId: "sess_A2",
      });

      const artifactsColl = db.collection(`users/${uid}/private/published_artifacts/artifacts`);

      // Seed 50 active RESERVED reservations
      for (let i = 0; i < 50; i++) {
        await artifactsColl.doc(`draft_active_${i}`).set({
          draftId: `draft_active_${i}`,
          ownerUid: uid,
          status: "RESERVED",
          episodeNumber: i + 1,
        });
      }

      // Seed 1 PUBLISHED reservation
      const pubDraftId = "draft_published_200";
      await artifactsColl.doc(pubDraftId).set({
        draftId: pubDraftId,
        ownerUid: uid,
        status: "PUBLISHED",
        episodeNumber: 200,
      });

      const wrappedReserve = testEnv.wrap(reserveEpisode);
      const context = { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "sess_A2" } } } as any;

      let err: any = null;
      try {
        await wrappedReserve({ draftId: pubDraftId }, context);
      } catch (e) {
        err = e;
      }

      expect(err).not.toBeNull();
      expect(err.code).toBe("failed-precondition");
      expect(err.message).toBe("Publication reservation is already published.");

      // Verify Firestore state
      const pubDocSnap = await artifactsColl.doc(pubDraftId).get();
      expect(pubDocSnap.data()?.status).toBe("PUBLISHED");

      const activeResSnap = await artifactsColl.where("status", "==", "RESERVED").get();
      expect(activeResSnap.size).toBe(50);
    });
  });

  describe("Test B — Concurrent Session Transfer and Publishing", () => {
    it("B: Concurrent preparePublish under sess_A and transferActiveSession to sess_B enforces fail-closed authorization", async () => {
      const uid = "user_test_b";
      await createOrResetAuthUser(uid);

      const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const spkiDer = publicKey.export({ type: "spki", format: "der" });
      const spkiBase64 = spkiDer.toString("base64");
      const deviceKeyId = "key_" + crypto.createHash("sha256").update(spkiDer).digest("hex").substring(0, 16);

      await db.doc(`users/${uid}`).set({
        anonymousId: "anon_b",
        anonymousName: "User B",
        identityMetadata: { identityResetVersion: 0 },
      });

      await db.doc(`users/${uid}/private/settings`).set({
        activeSessionId: "sess_A",
        activeDeviceName: "Device A",
        activeDeviceKeyId: deviceKeyId,
        activeDevicePublicKey: spkiBase64,
      });

      const contextDeviceA = { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "sess_A" } } } as any;
      const contextDeviceB = { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "sess_B_temp" } } } as any;

      const wrappedPrepare = testEnv.wrap(preparePublish);
      const draftId = "draft_dev_a_race";

      const payload = { draftId, title: "Dev A Concurrent Draft", emotions: ["Calm"] };
      const sigData = generateTestSig(
        privateKey,
        uid,
        "sess_A",
        deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        "nonce_b_race",
        payload
      );

      const transferPayload = { deviceName: "Device B", clientCorrelationId: "corr_transfer_b_race", devicePublicKey: spkiBase64 };
      const transferSigData = generateTestSig(
        privateKey,
        uid,
        "sess_A",
        deviceKeyId,
        "TRANSFER_ACTIVE_SESSION",
        "transferActiveSession",
        String(Date.now() + 1),
        "nonce_b_transfer",
        transferPayload
      );

      // Run preparePublish (Device A) and transferActiveSession (Device B) concurrently against real Firestore Emulator
      const results = await Promise.allSettled([
        wrappedPrepare(
          { ...payload, ...sigData },
          contextDeviceA
        ),
        transferActiveSessionHandler(
          { ...transferPayload, ...transferSigData },
          contextDeviceB
        ),
      ]);

      const prepareResult = results[0];
      const transferResult = results[1];

      // Device B transfer must succeed
      expect(transferResult.status).toBe("fulfilled");
      const transferData = (transferResult as PromiseFulfilledResult<any>).value;
      expect(transferData.status).toBe("TRANSFER_SUCCESS");
      const newActiveSession = transferData.activeSessionId;

      // Check final state in Firestore Emulator
      const settingsSnap = await db.doc(`users/${uid}/private/settings`).get();
      expect(settingsSnap.data()?.activeSessionId).toBe(newActiveSession);

      if (prepareResult.status === "rejected") {
        const err = (prepareResult as PromiseRejectedResult).reason;
        expect(err.message).toContain("Session revoked or active session mismatch");

        const draftSnap = await db.doc(`users/${uid}/private/published_artifacts/artifacts/${draftId}`).get();
        expect(draftSnap.exists).toBe(false);
      } else {
        const draftSnap = await db.doc(`users/${uid}/private/published_artifacts/artifacts/${draftId}`).get();
        expect(draftSnap.exists).toBe(true);
        expect(draftSnap.data()?.activeSessionId).toBe(newActiveSession);

        let err: any = null;
        try {
          await wrappedPrepare(
            { draftId: `${draftId}_subsequent`, title: "Subsequent Draft", emotions: ["Calm"], ...sigData },
            contextDeviceA
          );
        } catch (e) {
          err = e;
        }
        expect(err).not.toBeNull();
        expect(err.code).toBe("permission-denied");
      }
    });
  });

  describe("Test C — Reverse Transaction Ordering", () => {
    it("C: Reservation created under sess_A is rebound to sess_B on transfer; sess_A query yields 0", async () => {
      const uid = "user_test_c";
      await createOrResetAuthUser(uid);

      const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const spkiDer = publicKey.export({ type: "spki", format: "der" });
      const spkiBase64 = spkiDer.toString("base64");
      const deviceKeyId = "key_" + crypto.createHash("sha256").update(spkiDer).digest("hex").substring(0, 16);

      await db.doc(`users/${uid}`).set({
        anonymousId: "anon_c",
        anonymousName: "User C",
        identityMetadata: { identityResetVersion: 0 },
      });

      await db.doc(`users/${uid}/private/settings`).set({
        activeSessionId: "sess_A_rev",
        activeDeviceName: "Device A",
        activeDeviceKeyId: deviceKeyId,
        activeDevicePublicKey: spkiBase64,
      });

      const contextDeviceA = { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "sess_A_rev" } } } as any;

      const payloadC = { draftId: "draft_c_reverse", title: "Title Draft C", emotions: ["Calm"] };
      const sigDataC = generateTestSig(
        privateKey,
        uid,
        "sess_A_rev",
        deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        "nonce_c_prep",
        payloadC
      );

      // Step 1: Device A prepares a reservation under sess_A_rev
      const wrappedPrepare = testEnv.wrap(preparePublish);
      const prepRes = await wrappedPrepare(
        { ...payloadC, ...sigDataC },
        contextDeviceA
      );

      expect(prepRes.status).toBe("RESERVED");

      const resBefore = await db.doc(`users/${uid}/private/published_artifacts/artifacts/draft_c_reverse`).get();
      expect(resBefore.data()?.activeSessionId).toBe("sess_A_rev");
      expect(resBefore.data()?.status).toBe("RESERVED");

      const transferPayload = { deviceName: "Device B", clientCorrelationId: "corr_transfer_c_rev", devicePublicKey: spkiBase64 };
      const transferSigData = generateTestSig(
        privateKey,
        uid,
        "sess_A_rev",
        deviceKeyId,
        "TRANSFER_ACTIVE_SESSION",
        "transferActiveSession",
        String(Date.now() + 100),
        "nonce_c_trans",
        transferPayload
      );

      // Step 2: Device B transfers session
      const transferRes = await transferActiveSessionHandler(
        { ...transferPayload, ...transferSigData },
        { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "sess_A_rev" } } } as any
      );

      expect(transferRes.status).toBe("TRANSFER_SUCCESS");
      const sessB = transferRes.activeSessionId;

      // Step 3: Verify existing reservation was rebound to sess_B
      const resAfter = await db.doc(`users/${uid}/private/published_artifacts/artifacts/draft_c_reverse`).get();
      expect(resAfter.data()?.activeSessionId).toBe(sessB);
      expect(resAfter.data()?.status).toBe("RESERVED");

      // Step 4: Verify querying active reservations for sess_A returns 0
      const sessAQuery = await db
        .collection(`users/${uid}/private/published_artifacts/artifacts`)
        .where("activeSessionId", "==", "sess_A_rev")
        .get();

      expect(sessAQuery.size).toBe(0);

      // Verify querying for sess_B returns the 1 rebound reservation
      const sessBQuery = await db
        .collection(`users/${uid}/private/published_artifacts/artifacts`)
        .where("activeSessionId", "==", sessB)
        .get();

      expect(sessBQuery.size).toBe(1);
    });
  });

  describe("Test D — Finalize After Session Revocation", () => {
    it("D: finalizePublish under revoked token is rejected; Artifact doc not created; reservation remains RESERVED", async () => {
      const uid = "user_test_d";
      await createOrResetAuthUser(uid);

      const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const spkiDer = publicKey.export({ type: "spki", format: "der" });
      const spkiBase64 = spkiDer.toString("base64");
      const deviceKeyId = "key_" + crypto.createHash("sha256").update(spkiDer).digest("hex").substring(0, 16);

      await db.doc(`users/${uid}`).set({
        anonymousId: "anon_d",
        anonymousName: "User D",
        identityMetadata: { identityResetVersion: 0 },
      });

      await db.doc(`users/${uid}/private/settings`).set({
        activeSessionId: "sess_A_d",
        activeDeviceName: "Device A",
        activeDeviceKeyId: deviceKeyId,
        activeDevicePublicKey: spkiBase64,
      });

      const contextDeviceA = { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "sess_A_d" } } } as any;

      const payloadPrepD = { draftId: "draft_d_finalize", title: "Draft D Title", emotions: ["Calm"] };
      const sigDataPrepD = generateTestSig(
        privateKey,
        uid,
        "sess_A_d",
        deviceKeyId,
        "PREPARE_PUBLISH",
        "preparePublish",
        String(Date.now()),
        "nonce_d_prep",
        payloadPrepD
      );

      // Step 1: Device A prepares publication under sess_A_d
      const wrappedPrepare = testEnv.wrap(preparePublish);
      const prepRes = await wrappedPrepare(
        { ...payloadPrepD, ...sigDataPrepD },
        contextDeviceA
      );
      expect(prepRes.status).toBe("RESERVED");

      // Mock storage for finalizePublish audio file check
      const storageSpy = jest.spyOn(admin, "storage").mockReturnValue({
        bucket: () => ({
          file: (_filePath: string) => ({
            exists: async () => [true],
            getMetadata: async () => [{ size: "2048", metadata: { firebaseStorageDownloadTokens: "token_d" } }],
            download: async () => [Buffer.from("[]")],
          }),
        }),
      } as any);

      const transferPayloadD = { deviceName: "Device B", clientCorrelationId: "corr_transfer_d_fin", devicePublicKey: spkiBase64 };
      const transferSigDataD = generateTestSig(
        privateKey,
        uid,
        "sess_A_d",
        deviceKeyId,
        "TRANSFER_ACTIVE_SESSION",
        "transferActiveSession",
        String(Date.now() + 100),
        "nonce_d_trans",
        transferPayloadD
      );

      // Step 2: Device B transfers account to sess_B_d
      const transferRes = await transferActiveSessionHandler(
        { ...transferPayloadD, ...transferSigDataD },
        { app: { appId: "test" }, auth: { uid, token: { activeSessionId: "sess_A_d" } } } as any
      );

      expect(transferRes.status).toBe("TRANSFER_SUCCESS");
      const sessB = transferRes.activeSessionId;

      const payloadFinD = { draftId: "draft_d_finalize", title: "Draft D Title", emotions: ["Calm"], durationMs: 5000 };
      const sigDataFinD = generateTestSig(
        privateKey,
        uid,
        "sess_A_d",
        deviceKeyId,
        "FINALIZE_PUBLISH",
        "finalizePublish",
        String(Date.now() + 200),
        "nonce_d_fin",
        payloadFinD
      );

      // Step 3: Device A attempts to finalizePublish under revoked token sess_A_d
      const wrappedFinalize = testEnv.wrap(finalizePublish);
      let err: any = null;
      try {
        await wrappedFinalize(
          { ...payloadFinD, ...sigDataFinD },
          contextDeviceA
        );
      } catch (e) {
        err = e;
      }

      expect(err).not.toBeNull();
      expect(err.code).toBe("permission-denied");
      expect(err.message).toContain("Session revoked or active session mismatch");

      // Step 4: Verify public Artifact document was NOT created under /artifacts/draft_d_finalize
      const publicArtSnap = await db.doc(`artifacts/draft_d_finalize`).get();
      expect(publicArtSnap.exists).toBe(false);

      // Step 5: Verify reservation remains in RESERVED status and is rebound to sess_B
      const resSnap = await db.doc(`users/${uid}/private/published_artifacts/artifacts/draft_d_finalize`).get();
      expect(resSnap.exists).toBe(true);
      expect(resSnap.data()?.status).toBe("RESERVED");
      expect(resSnap.data()?.activeSessionId).toBe(sessB);

      storageSpy.mockRestore();
    });
  });
});
