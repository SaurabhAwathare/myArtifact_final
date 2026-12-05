import { describe, it, expect, beforeAll, beforeEach, jest } from "@jest/globals";
import * as admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
import fft from "firebase-functions-test";
import {
  preparePublish,
  reserveEpisode,
  finalizePublish,
} from "../index";
import {
  transferActiveSessionHandler,
} from "../session";

const testEnv = fft();

describe("P0 Real Firestore Emulator Verification Suite", () => {
  jest.setTimeout(45000);

  const projectId = "demo-p0-verification";
  let db: admin.firestore.Firestore;

  beforeAll(() => {
    if (!process.env.FIRESTORE_EMULATOR_HOST) {
      process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
    }
    if (!process.env.FIREBASE_AUTH_EMULATOR_HOST) {
      process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
    }
    process.env.GCLOUD_PROJECT = projectId;
    process.env.STORAGE_BUCKET = `${projectId}.appspot.com`;

    if (!admin.apps.length) {
      admin.initializeApp({ projectId });
    }
    db = admin.firestore();
  });

  async function clearEmulatorDatabase() {
    const host = process.env.FIRESTORE_EMULATOR_HOST;
    const url = `http://${host}/emulator/v1/projects/${projectId}/databases/(default)/documents`;
    try {
      await fetch(url, { method: "DELETE" });
    } catch {
      // Ignored
    }
  }

  async function createOrResetAuthUser(uid: string) {
    try {
      await admin.auth().deleteUser(uid);
    } catch {
      // Ignored if user does not exist
    }
    await admin.auth().createUser({ uid, email: `${uid}@example.com` });
  }

  beforeEach(async () => {
    await clearEmulatorDatabase();

    // Enable publishing in system config
    await db.doc("system/config").set({ publishingEnabled: true });
  });

  describe("Test A — Published Reservation Immutability", () => {
    it("A1: preparePublish on a PUBLISHED reservation fails with failed-precondition, preserves status and 50-cap", async () => {
      const uid = "user_test_a1";
      await createOrResetAuthUser(uid);

      // Seed user profile
      await db.doc(`users/${uid}`).set({
        anonymousId: "anon_a1",
        anonymousName: "User A1",
        identityMetadata: { identityResetVersion: 0 },
      });

      // Seed active session
      await db.doc(`users/${uid}/private/settings`).set({
        activeSessionId: "sess_A1",
        activeDeviceName: "Device A1",
      });

      // Seed 50 active RESERVED reservations
      const artifactsColl = db.collection(`users/${uid}/private/published_artifacts/artifacts`);
      for (let i = 0; i < 50; i++) {
        await artifactsColl.doc(`draft_active_${i}`).set({
          draftId: `draft_active_${i}`,
          ownerUid: uid,
          status: "RESERVED",
          episodeNumber: i + 1,
          createdAt: FieldValue.serverTimestamp(),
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
      const context = { auth: { uid, token: { activeSessionId: "sess_A1" } } } as any;

      // Call preparePublish with published draft ID
      let err: any = null;
      try {
        await wrappedPrepare(
          { draftId: pubDraftId, title: "Attempted Reactivation Title", emotions: ["Calm"] },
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
      const context = { auth: { uid, token: { activeSessionId: "sess_A2" } } } as any;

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

      await db.doc(`users/${uid}`).set({
        anonymousId: "anon_b",
        anonymousName: "User B",
        identityMetadata: { identityResetVersion: 0 },
      });

      await db.doc(`users/${uid}/private/settings`).set({
        activeSessionId: "sess_A",
        activeDeviceName: "Device A",
      });

      const contextDeviceA = { auth: { uid, token: { activeSessionId: "sess_A" } } } as any;
      const contextDeviceB = { auth: { uid, token: { activeSessionId: "sess_B_temp" } } } as any;

      const wrappedPrepare = testEnv.wrap(preparePublish);
      const draftId = "draft_dev_a_race";

      // Run preparePublish (Device A) and transferActiveSession (Device B) concurrently against real Firestore Emulator
      const results = await Promise.allSettled([
        wrappedPrepare(
          { draftId, title: "Dev A Concurrent Draft", emotions: ["Calm"] },
          contextDeviceA
        ),
        transferActiveSessionHandler(
          { deviceName: "Device B", clientCorrelationId: "corr_transfer_b_race" },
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

      // If preparePublish was rejected during race or succeeded before transfer:
      if (prepareResult.status === "rejected") {
        const err = (prepareResult as PromiseRejectedResult).reason;
        expect(err.message).toContain("Session revoked or active session mismatch");

        // Verify draft document was not created under sess_A
        const draftSnap = await db.doc(`users/${uid}/private/published_artifacts/artifacts/${draftId}`).get();
        expect(draftSnap.exists).toBe(false);
      } else {
        // If preparePublish committed before transfer, verify it was rebound to sess_B by transfer transaction
        const draftSnap = await db.doc(`users/${uid}/private/published_artifacts/artifacts/${draftId}`).get();
        expect(draftSnap.exists).toBe(true);
        expect(draftSnap.data()?.activeSessionId).toBe(newActiveSession);

        // Submitting any subsequent operation under revoked token sess_A must fail
        let err: any = null;
        try {
          await wrappedPrepare(
            { draftId: `${draftId}_subsequent`, title: "Subsequent Draft", emotions: ["Calm"] },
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

      await db.doc(`users/${uid}`).set({
        anonymousId: "anon_c",
        anonymousName: "User C",
        identityMetadata: { identityResetVersion: 0 },
      });

      await db.doc(`users/${uid}/private/settings`).set({
        activeSessionId: "sess_A_rev",
        activeDeviceName: "Device A",
      });

      const contextDeviceA = { auth: { uid, token: { activeSessionId: "sess_A_rev" } } } as any;

      // Step 1: Device A prepares a reservation under sess_A_rev
      const wrappedPrepare = testEnv.wrap(preparePublish);
      const prepRes = await wrappedPrepare(
        { draftId: "draft_c_reverse", title: "Title Draft C", emotions: ["Calm"] },
        contextDeviceA
      );

      expect(prepRes.status).toBe("RESERVED");

      const resBefore = await db.doc(`users/${uid}/private/published_artifacts/artifacts/draft_c_reverse`).get();
      expect(resBefore.data()?.activeSessionId).toBe("sess_A_rev");
      expect(resBefore.data()?.status).toBe("RESERVED");

      // Step 2: Device B transfers session
      const transferRes = await transferActiveSessionHandler(
        { deviceName: "Device B", clientCorrelationId: "corr_transfer_c_rev" },
        { auth: { uid, token: { activeSessionId: "sess_B_rev" } } } as any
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

      await db.doc(`users/${uid}`).set({
        anonymousId: "anon_d",
        anonymousName: "User D",
        identityMetadata: { identityResetVersion: 0 },
      });

      await db.doc(`users/${uid}/private/settings`).set({
        activeSessionId: "sess_A_d",
        activeDeviceName: "Device A",
      });

      const contextDeviceA = { auth: { uid, token: { activeSessionId: "sess_A_d" } } } as any;

      // Step 1: Device A prepares publication under sess_A_d
      const wrappedPrepare = testEnv.wrap(preparePublish);
      const prepRes = await wrappedPrepare(
        { draftId: "draft_d_finalize", title: "Draft D Title", emotions: ["Calm"] },
        contextDeviceA
      );
      expect(prepRes.status).toBe("RESERVED");

      // Mock storage for finalizePublish audio file check
      const storageSpy = jest.spyOn(admin, "storage").mockReturnValue({
        bucket: () => ({
          file: (filePath: string) => ({
            exists: async () => [true],
            getMetadata: async () => [{ size: "2048", metadata: { firebaseStorageDownloadTokens: "token_d" } }],
            download: async () => [Buffer.from("[]")],
          }),
        }),
      } as any);

      // Step 2: Device B transfers account to sess_B_d
      const transferRes = await transferActiveSessionHandler(
        { deviceName: "Device B", clientCorrelationId: "corr_transfer_d_fin" },
        { auth: { uid, token: { activeSessionId: "sess_B_d" } } } as any
      );

      expect(transferRes.status).toBe("TRANSFER_SUCCESS");
      const sessB = transferRes.activeSessionId;

      // Step 3: Device A attempts finalizePublish using revoked token (sess_A_d)
      const wrappedFinalize = testEnv.wrap(finalizePublish);
      let finErr: any = null;
      try {
        await wrappedFinalize(
          {
            draftId: "draft_d_finalize",
            title: "Draft D Title",
            emotions: ["Calm"],
            durationMs: 4000,
          },
          contextDeviceA
        );
      } catch (e) {
        finErr = e;
      } finally {
        storageSpy.mockRestore();
      }

      // Step 4: Confirm finalizePublish is rejected
      expect(finErr).not.toBeNull();
      expect(finErr.code).toBe("permission-denied");
      expect(finErr.message).toBe("Session revoked or active session mismatch.");

      // Step 5: Confirm Artifact document was NOT created (does not exist in ACTIVE state)
      const publicArtifactSnap = await db.doc("artifacts/draft_d_finalize").get();
      expect(publicArtifactSnap.exists).toBe(false);

      // Step 6: Confirm reservation state remains consistent (status = RESERVED, activeSessionId = sess_B)
      const reservationSnap = await db
        .doc(`users/${uid}/private/published_artifacts/artifacts/draft_d_finalize`)
        .get();

      expect(reservationSnap.exists).toBe(true);
      expect(reservationSnap.data()?.status).toBe("RESERVED");
      expect(reservationSnap.data()?.activeSessionId).toBe(sessB);
    });
  });
});
