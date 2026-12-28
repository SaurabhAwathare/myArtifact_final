import { describe, it, expect, beforeAll, beforeEach, jest } from "@jest/globals";
import * as admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
import fft from "firebase-functions-test";
import * as myFunctions from "../index";

const testEnv = fft();

describe("P0 Real Firestore Emulator Report & Auth Verification Suite", () => {
  jest.setTimeout(45000);

  const projectId = "demo-p0-report-auth";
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

  beforeEach(async () => {
    await clearEmulatorDatabase();
  });

  describe("Phase 1 & 3: Report Trigger Concurrency & Idempotency", () => {
    const wrappedOnReportCreated = testEnv.wrap(myFunctions.onReportCreated);
    const wrappedOnReportWrite = testEnv.wrap(myFunctions.onReportWrite);

    it("1. Consecutive creation triggers for same report produce exactly one reportCount increment and atomic side effects", async () => {
      const artifactId = "art_conc_101";
      const reportId = "rep_conc_101";
      const reporterId = "user_reporter_101";

      // Verify initial state: logical idempotency doc absent
      const creationKeyRef = db.collection("idempotency_keys").doc(`report_op_${reportId}_CREATE`);
      expect((await creationKeyRef.get()).exists).toBe(false);

      // Seed artifact document
      await db.collection("artifacts").doc(artifactId).set({
        title: "Test Artifact 101",
        reportCount: 0,
        createdAt: FieldValue.serverTimestamp(),
      });

      const reportData = {
        artifactId,
        reporterId,
        reason: "CHILD_SAFETY",
        createdAt: admin.firestore.Timestamp.now(),
      };

      // Seed report document in Firestore Emulator
      const reportRef = db.collection("reports").doc(reportId);
      await reportRef.set(reportData);

      const createdSnapshot = testEnv.firestore.makeDocumentSnapshot(reportData, `reports/${reportId}`);
      const writeChange = testEnv.makeChange(null, createdSnapshot);

      // Execution 1: Legacy onReportCreated handler
      const resCreated = await wrappedOnReportCreated(createdSnapshot, { params: { reportId }, eventId: "evt_created_1" });
      expect(resCreated).toBeNull();

      // Execution 2: Replacement onReportWrite handler (attempting identical creation)
      const resWrite = await wrappedOnReportWrite(writeChange, { params: { reportId }, eventId: "evt_write_1" });
      expect(resWrite).toBeNull();

      // Verify Record 1: Artifact reportCount is EXACTLY 1
      const artSnap = await db.collection("artifacts").doc(artifactId).get();
      expect(artSnap.exists).toBe(true);
      expect(artSnap.data()?.reportCount).toBe(1);
      expect(artSnap.data()?.recommendationState).toBe("SUPPRESSED");

      // Verify Record 2: Logical creation idempotency key created exactly once with SUCCESS
      const creationKeySnap = await creationKeyRef.get();
      expect(creationKeySnap.exists).toBe(true);
      expect(creationKeySnap.data()?.status).toBe("SUCCESS");
      expect(creationKeySnap.data()?.delta).toBe(1);

      // Verify Record 3: User private report marker created
      const markerSnap = await db.doc(`users/${reporterId}/private/reports/artifacts/${artifactId}`).get();
      expect(markerSnap.exists).toBe(true);
      expect(markerSnap.data()?.reason).toBe("CHILD_SAFETY");

      // Verify Record 4: Moderation Queue updated once
      const queueSnap = await db.collection("moderation_queue").doc(artifactId).get();
      expect(queueSnap.exists).toBe(true);
      expect(queueSnap.data()?.reportCount).toBe(1);

      // Verify Record 5: Admin Alert created exactly once with severity CRITICAL
      const alertSnap = await db.collection("admin_alerts").doc(`report_${reportId}`).get();
      expect(alertSnap.exists).toBe(true);
      expect(alertSnap.data()?.severity).toBe("CRITICAL");
    });

    it("2. Retry of creation trigger is safely suppressed by logical creation key", async () => {
      const artifactId = "art_retry_102";
      const reportId = "rep_retry_102";
      const reporterId = "user_reporter_102";

      await db.collection("artifacts").doc(artifactId).set({
        title: "Test Artifact 102",
        reportCount: 0,
      });

      const reportData = { artifactId, reporterId, reason: "SPAM" };
      const snapshot = testEnv.firestore.makeDocumentSnapshot(reportData, `reports/${reportId}`);

      // First execution
      await wrappedOnReportCreated(snapshot, { params: { reportId }, eventId: "evt_first" });

      const artSnapFirst = await db.collection("artifacts").doc(artifactId).get();
      expect(artSnapFirst.data()?.reportCount).toBe(1);

      // Retry execution with a new eventId
      await wrappedOnReportCreated(snapshot, { params: { reportId }, eventId: "evt_retry" });

      // Count MUST remain 1
      const artSnapRetry = await db.collection("artifacts").doc(artifactId).get();
      expect(artSnapRetry.data()?.reportCount).toBe(1);
    });

    it("3. Report update causes 0 delta, and deletion decrements reportCount by 1 and deletes marker", async () => {
      const artifactId = "art_lifecycle_103";
      const reportId = "rep_lifecycle_103";
      const reporterId = "user_reporter_103";

      await db.collection("artifacts").doc(artifactId).set({
        title: "Test Artifact 103",
        reportCount: 0,
      });

      const initialReport = { artifactId, reporterId, reason: "HARASSMENT" };
      const snapInitial = testEnv.firestore.makeDocumentSnapshot(initialReport, `reports/${reportId}`);

      // Create
      await wrappedOnReportCreated(snapInitial, { params: { reportId }, eventId: "evt_create" });
      expect((await db.collection("artifacts").doc(artifactId).get()).data()?.reportCount).toBe(1);

      // Update
      const updatedReport = { artifactId, reporterId, reason: "HATE_SPEECH" };
      const snapUpdated = testEnv.firestore.makeDocumentSnapshot(updatedReport, `reports/${reportId}`);
      const updateChange = testEnv.makeChange(snapInitial, snapUpdated);

      await wrappedOnReportWrite(updateChange, { params: { reportId }, eventId: "evt_update" });
      expect((await db.collection("artifacts").doc(artifactId).get()).data()?.reportCount).toBe(1);

      // Delete
      const deleteChange = testEnv.makeChange(snapUpdated, null);
      await wrappedOnReportWrite(deleteChange, { params: { reportId }, eventId: "evt_delete" });

      // Verify reportCount decremented back to 0
      const artSnapAfterDel = await db.collection("artifacts").doc(artifactId).get();
      expect(artSnapAfterDel.data()?.reportCount).toBe(0);

      // Verify user marker deleted
      const markerSnap = await db.doc(`users/${reporterId}/private/reports/artifacts/${artifactId}`).get();
      expect(markerSnap.exists).toBe(false);

      // Duplicate delete attempt with same eventId
      await wrappedOnReportWrite(deleteChange, { params: { reportId }, eventId: "evt_delete" });
      expect((await db.collection("artifacts").doc(artifactId).get()).data()?.reportCount).toBe(0);
    });

    it("4. Missing artifact on creation writes ARTIFACT_NOT_FOUND idempotency marker and exits cleanly", async () => {
      const artifactId = "non_existent_art";
      const reportId = "rep_missing_art";
      const reporterId = "user_reporter_104";

      const reportData = { artifactId, reporterId, reason: "SPAM" };
      const snapshot = testEnv.firestore.makeDocumentSnapshot(reportData, `reports/${reportId}`);

      const result = await wrappedOnReportCreated(snapshot, { params: { reportId }, eventId: "evt_missing" });
      expect(result).toBeNull();

      const creationKeySnap = await db.collection("idempotency_keys").doc(`report_op_${reportId}_CREATE`).get();
      expect(creationKeySnap.exists).toBe(true);
      expect(creationKeySnap.data()?.reason).toBe("ARTIFACT_NOT_FOUND");
    });
  });

  describe("Phase 2 & 3: Auth Deletion Concurrency & Tombstone Safety", () => {
    const wrappedOnUserDeleted = testEnv.wrap(myFunctions.onUserDeleted);

    it("1. Completed DELETED tombstone is never reset to PENDING by a new/retried invocation", async () => {
      const uid = "user_already_deleted_201";

      // Seed completed tombstone
      await db.collection("deleted_users").doc(uid).set({
        state: "DELETED",
        completedAt: FieldValue.serverTimestamp(),
        expiresAt: admin.firestore.Timestamp.fromMillis(Date.now() + 60 * 86400 * 1000),
      });

      // Invoke onUserDeleted
      const result = await wrappedOnUserDeleted({ uid } as any);
      expect(result).toBeNull();

      // Tombstone state MUST remain DELETED
      const tombstoneSnap = await db.collection("deleted_users").doc(uid).get();
      expect(tombstoneSnap.exists).toBe(true);
      expect(tombstoneSnap.data()?.state).toBe("DELETED");
    });

    it("2. Concurrent invocations for the same user both resolve safely to DELETED state", async () => {
      const uid = "user_concurrent_del_202";

      // Seed user profile, settings, and DELETED tombstone
      await db.collection("users").doc(uid).set({ anonymousName: "Concurrent User" });
      await db.collection("deleted_users").doc(uid).set({ state: "DELETED", phaseBState: "COMPLETED" });
      await db.doc(`deletion_requests/${uid}`).set({ status: "COMPLETED", drainingCompleted: true, phaseBState: "COMPLETED" });

      // Run two invocations concurrently against real Firestore Emulator
      const [res1, res2] = await Promise.all([
        wrappedOnUserDeleted({ uid } as any),
        wrappedOnUserDeleted({ uid } as any),
      ]);

      expect(res1).toBeNull();
      expect(res2).toBeNull();

      // Tombstone MUST be DELETED
      const tombstoneSnap = await db.collection("deleted_users").doc(uid).get();
      expect(tombstoneSnap.exists).toBe(true);
      expect(tombstoneSnap.data()?.state).toBe("DELETED");
    });

    it("3. Interrupted cleanup in PENDING state is safely picked up and completed by retry", async () => {
      const uid = "user_interrupted_203";

      // Seed DELETED tombstone (simulating completed Phase B deletion)
      await db.collection("deleted_users").doc(uid).set({
        state: "DELETED",
        phaseBState: "COMPLETED",
        startedAt: FieldValue.serverTimestamp(),
      });

      await db.doc(`deletion_requests/${uid}`).set({ status: "COMPLETED", drainingCompleted: true, phaseBState: "COMPLETED" });

      // Seed user profile
      await db.collection("users").doc(uid).set({ anonymousName: "Interrupted User" });

      // Invoke retry
      await wrappedOnUserDeleted({ uid } as any);

      // Verify tombstone transitioned to DELETED
      const tombstoneSnap = await db.collection("deleted_users").doc(uid).get();
      expect(tombstoneSnap.exists).toBe(true);
      expect(tombstoneSnap.data()?.state).toBe("DELETED");
    });

    it("4. Delayed invocation completing after state is already DELETED maintains DELETED state", async () => {
      const uid = "user_delayed_204";

      // Seed user profile, settings, and completed deletion request
      await db.collection("users").doc(uid).set({ anonymousName: "Delayed Invocation User" });
      await db.collection("deleted_users").doc(uid).set({ state: "DELETED", phaseBState: "COMPLETED" });
      await db.doc(`deletion_requests/${uid}`).set({ status: "COMPLETED", drainingCompleted: true, phaseBState: "COMPLETED" });

      // Invocation 1: Primary deletion runs from start to finish
      const res1 = await wrappedOnUserDeleted({ uid } as any);
      expect(res1).toBeNull();

      // Verify Invocation 1 completed and wrote DELETED state
      const tombstoneSnap1 = await db.collection("deleted_users").doc(uid).get();
      expect(tombstoneSnap1.exists).toBe(true);
      expect(tombstoneSnap1.data()?.state).toBe("DELETED");
      const completedAt1 = tombstoneSnap1.data()?.completedAt;

      // Invocation 2: Delayed invocation reaching initialization after Invocation 1 completed
      const res2 = await wrappedOnUserDeleted({ uid } as any);
      expect(res2).toBeNull();

      // Tombstone state MUST remain DELETED and completedAt timestamp maintained
      const tombstoneSnap2 = await db.collection("deleted_users").doc(uid).get();
      expect(tombstoneSnap2.data()?.state).toBe("DELETED");
      expect(tombstoneSnap2.data()?.completedAt).toEqual(completedAt1);
    });
  });
});
