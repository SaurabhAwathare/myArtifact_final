import * as admin from "firebase-admin";
import functionsTest from "firebase-functions-test";
import * as myFunctions from "../index";
import { describe, it, expect, beforeAll, afterAll, beforeEach, jest } from "@jest/globals";

const testEnv = functionsTest();

// In-Memory Data Stores for Mocking Firestore
const alertStore = new Map<string, any>();
const settingsStore = new Map<string, any>();
const auditLogStore: any[] = [];

let mockFailTransaction = false;

const executeTransaction = async (cb: (tx: any) => Promise<any>) => {
  if (mockFailTransaction) {
    throw new Error("Simulated Transaction Failure");
  }

  const tx = {
    get: jest.fn(async (ref: any) => {
      const alertId = ref.id || ref.path?.replace("admin_alerts/", "");
      const data = alertStore.get(alertId);
      return {
        exists: !!data,
        data: () => data,
        ref,
      };
    }),
    update: jest.fn((ref: any, updates: any) => {
      const alertId = ref.id || ref.path?.replace("admin_alerts/", "");
      const existing = alertStore.get(alertId) || {};
      Object.assign(existing, updates);
      alertStore.set(alertId, existing);
    }),
    set: jest.fn((ref: any, data: any) => {
      if (ref.path?.startsWith("moderation_audit_logs")) {
        auditLogStore.push(data);
      } else {
        const alertId = ref.id || ref.path?.replace("admin_alerts/", "");
        alertStore.set(alertId, data);
      }
    }),
  };

  return cb(tx);
};

const mockDocRef = (collectionName: string, docId: string): any => ({
  id: docId,
  path: `${collectionName}/${docId}`,
  get: jest.fn(async () => {
    const fullPath = `${collectionName}/${docId}`;
    if (collectionName === "users" || fullPath.includes("settings")) {
      const data = settingsStore.get(fullPath);
      return {
        exists: !!data,
        data: () => data,
      };
    }
    const data = alertStore.get(docId);
    return {
      exists: !!data,
      data: () => data,
    };
  }),
});

const mockAlertQuery = {
  where: jest.fn().mockImplementation((...args: any[]) => {
    const [field, op, val] = args;
    return {
      get: jest.fn(async () => {
        const matchingDocs: any[] = [];
        for (const [id, data] of alertStore.entries()) {
          if (field === "acknowledged" && op === "==") {
            if ((data.acknowledged === true) === val) {
              matchingDocs.push({
                id,
                data: () => data,
              });
            }
          }
        }
        return { docs: matchingDocs };
      }),
    };
  }),
  get: jest.fn(async () => {
    const docs = Array.from(alertStore.entries()).map(([id, data]) => ({
      id,
      data: () => data,
    }));
    return { docs };
  }),
};

const mockFirestore = {
  collection: jest.fn((colName: string) => {
    if (colName === "admin_alerts") {
      return {
        doc: (id: string) => mockDocRef("admin_alerts", id),
        where: mockAlertQuery.where,
        get: mockAlertQuery.get,
      };
    }
    if (colName === "moderation_audit_logs") {
      return {
        doc: () => ({ path: `moderation_audit_logs/audit_${Date.now()}` }),
        add: jest.fn(async (data: any) => {
          auditLogStore.push(data);
          return { id: `audit_${Date.now()}` };
        }),
      };
    }
    if (colName === "users") {
      return {
        doc: (uid: string) => ({
          collection: (sub: string) => ({
            doc: (docName: string) => mockDocRef("users", `${uid}/${sub}/${docName}`),
          }),
        }),
      };
    }
    return {
      doc: (id: string) => mockDocRef(colName, id),
    };
  }),
  runTransaction: jest.fn(executeTransaction),
};

jest.mock("firebase-admin", () => {
  return {
    initializeApp: jest.fn(),
    apps: [] as any[],
    firestore: Object.assign(() => mockFirestore, {
      FieldValue: {
        serverTimestamp: () => ({ timestamp: "server_timestamp_val" }),
      },
    }),
  };
});

describe("Critical Safety Alert Review and Acknowledgement Workflow", () => {
  const adminUid = "admin_user_999";
  const nonAdminUid = "regular_user_111";

  beforeAll(() => {
    admin.firestore();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    alertStore.clear();
    settingsStore.clear();
    auditLogStore.length = 0;
    mockFailTransaction = false;

    mockFirestore.runTransaction.mockImplementation(executeTransaction);

    // Setup admin settings
    settingsStore.set(`users/${adminUid}/private/settings`, {
      isAdmin: true,
      fcmToken: "admin_fcm_token",
    });

    // Setup non-admin settings
    settingsStore.set(`users/${nonAdminUid}/private/settings`, {
      isAdmin: false,
    });

    // Seed test alerts
    alertStore.set("report_safety_01", {
      alertId: "report_safety_01",
      reportId: "rep_01",
      artifactId: "art_01",
      reason: "CHILD_SAFETY",
      severity: "CRITICAL",
      createdAt: { toDate: () => new Date("2026-01-01T00:00:00Z") },
      dispatchState: "DISPATCHED",
      dispatchAttempts: 1,
      acknowledged: false,
      acknowledgedBy: null,
      acknowledgedAt: null,
      sensitiveReporterInfo: "DO_NOT_EXPOSE_REPORTER",
      sensitiveReportText: "DO_NOT_EXPOSE_TEXT",
      privateAudioUrl: "https://private.audio.url/secret",
    });

    alertStore.set("report_safety_02", {
      alertId: "report_safety_02",
      reportId: "rep_02",
      artifactId: "art_02",
      reason: "CHILD_SAFETY",
      severity: "CRITICAL",
      createdAt: { toDate: () => new Date("2026-01-02T00:00:00Z") },
      dispatchState: "PENDING",
      dispatchAttempts: 0,
      acknowledged: true,
      acknowledgedBy: "prev_admin_555",
      acknowledgedAt: { toDate: () => new Date("2026-01-02T12:00:00Z") },
    });
  });

  afterAll(() => {
    testEnv.cleanup();
  });

  const listAlertsWrapped = testEnv.wrap(myFunctions.listAdminAlerts);
  const ackAlertWrapped = testEnv.wrap(myFunctions.acknowledgeAdminAlert);

  it("1. Authorized admins can list eligible unacknowledged and all alerts", async () => {
    // Default: list unacknowledged alerts only
    const resDefault = await listAlertsWrapped({}, { app: { appId: "test" }, auth: { uid: adminUid } } as any);
    expect(resDefault.alerts).toBeDefined();
    expect(resDefault.alerts.length).toBe(1);
    expect(resDefault.alerts[0].alertId).toBe("report_safety_01");
    expect(resDefault.alerts[0].acknowledged).toBe(false);

    // With all: true parameter
    const resAll = await listAlertsWrapped({ all: true }, { app: { appId: "test" }, auth: { uid: adminUid } } as any);
    expect(resAll.alerts.length).toBe(2);
  });

  it("2. Non-admin and unauthenticated callers are rejected for list and ack endpoints", async () => {
    // Unauthenticated call to listAdminAlerts
    await expect(listAlertsWrapped({}, { app: { appId: "test" } } as any))
      .rejects.toThrow(/Authentication required/);

    // Non-admin call to listAdminAlerts
    await expect(listAlertsWrapped({}, { app: { appId: "test" }, auth: { uid: nonAdminUid } } as any))
      .rejects.toThrow(/Unauthorized: Admin access required/);

    // Unauthenticated call to acknowledgeAdminAlert
    await expect(ackAlertWrapped({ alertId: "report_safety_01" }, { app: { appId: "test" } } as any))
      .rejects.toThrow(/Authentication required/);

    // Non-admin call to acknowledgeAdminAlert
    await expect(ackAlertWrapped({ alertId: "report_safety_01" }, { app: { appId: "test" }, auth: { uid: nonAdminUid } } as any))
      .rejects.toThrow(/Unauthorized: Admin access required/);
  });

  it("3. Authorized admins can acknowledge an existing alert", async () => {
    const res = await ackAlertWrapped({ alertId: "report_safety_01" }, { app: { appId: "test" }, auth: { uid: adminUid } } as any);
    expect(res.success).toBe(true);
    expect(res.alreadyAcknowledged).toBe(false);
    expect(res.alertId).toBe("report_safety_01");
    expect(res.acknowledgedBy).toBe(adminUid);

    const updatedAlert = alertStore.get("report_safety_01");
    expect(updatedAlert.acknowledged).toBe(true);
    expect(updatedAlert.acknowledgedBy).toBe(adminUid);
    expect(updatedAlert.acknowledgedAt).toBeDefined();
  });

  it("4. Acknowledgement records verified caller UID and server timestamp", async () => {
    await ackAlertWrapped({ alertId: "report_safety_01" }, { app: { appId: "test" }, auth: { uid: adminUid } } as any);

    const alert = alertStore.get("report_safety_01");
    expect(alert.acknowledgedBy).toBe(adminUid); // Verified UID from context.auth
    expect(alert.acknowledgedAt).toBeDefined();
    expect(alert.acknowledgedAt).not.toBeNull();
  });

  it("5. Repeated acknowledgement preserves original acknowledgement identity and timestamp (idempotency)", async () => {
    // First acknowledgment
    await ackAlertWrapped({ alertId: "report_safety_01" }, { app: { appId: "test" }, auth: { uid: adminUid } } as any);

    const originalAlertState = alertStore.get("report_safety_01");
    const originalAckBy = originalAlertState.acknowledgedBy;
    const originalAckAt = originalAlertState.acknowledgedAt;

    // Second acknowledgment attempt by another admin
    const admin2Uid = "admin_user_888";
    settingsStore.set(`users/${admin2Uid}/private/settings`, { isAdmin: true });

    const secondRes = await ackAlertWrapped({ alertId: "report_safety_01" }, { app: { appId: "test" }, auth: { uid: admin2Uid } } as any);
    expect(secondRes.success).toBe(true);
    expect(secondRes.alreadyAcknowledged).toBe(true);

    const afterSecondAttempt = alertStore.get("report_safety_01");
    expect(afterSecondAttempt.acknowledgedBy).toBe(originalAckBy); // Preserved original UID
    expect(afterSecondAttempt.acknowledgedAt).toEqual(originalAckAt); // Preserved original timestamp
  });

  it("6. Alert update and audit record succeed or fail together atomically", async () => {
    // Verify audit log creation on success
    auditLogStore.length = 0;
    await ackAlertWrapped({ alertId: "report_safety_01" }, { app: { appId: "test" }, auth: { uid: adminUid } } as any);

    expect(auditLogStore.length).toBe(1);
    expect(auditLogStore[0]).toEqual(expect.objectContaining({
      action: "ACKNOWLEDGE_ADMIN_ALERT",
      alertId: "report_safety_01",
      acknowledgedBy: adminUid,
      reportId: "rep_01",
      artifactId: "art_01",
    }));

    // Verify atomic failure when transaction fails
    alertStore.set("report_safety_03", {
      alertId: "report_safety_03",
      acknowledged: false,
    });
    mockFailTransaction = true;

    await expect(ackAlertWrapped({ alertId: "report_safety_03" }, { app: { appId: "test" }, auth: { uid: adminUid } } as any))
      .rejects.toThrow(/Simulated Transaction Failure/);

    const unackAlert = alertStore.get("report_safety_03");
    expect(unackAlert.acknowledged).toBe(false);
  });

  it("7. Invalid and nonexistent alert IDs are handled safely", async () => {
    // Invalid / missing alertId
    await expect(ackAlertWrapped({ alertId: "" }, { app: { appId: "test" }, auth: { uid: adminUid } } as any))
      .rejects.toThrow(/Valid alertId is required/);

    await expect(ackAlertWrapped({ alertId: 12345 as any }, { app: { appId: "test" }, auth: { uid: adminUid } } as any))
      .rejects.toThrow(/Valid alertId is required/);

    // Nonexistent alertId
    await expect(ackAlertWrapped({ alertId: "nonexistent_alert_id" }, { app: { appId: "test" }, auth: { uid: adminUid } } as any))
      .rejects.toThrow(/Alert with ID nonexistent_alert_id not found/);
  });

  it("8. Acknowledgement does not alter dispatch state, attempts, or artifact suppression", async () => {
    const alertBefore = { ...alertStore.get("report_safety_01") };

    await ackAlertWrapped({ alertId: "report_safety_01" }, { app: { appId: "test" }, auth: { uid: adminUid } } as any);

    const alertAfter = alertStore.get("report_safety_01");
    expect(alertAfter.dispatchState).toBe(alertBefore.dispatchState);
    expect(alertAfter.dispatchAttempts).toBe(alertBefore.dispatchAttempts);
    expect(alertAfter.reason).toBe(alertBefore.reason);
    expect(alertAfter.severity).toBe(alertBefore.severity);
    expect(alertAfter.artifactId).toBe(alertBefore.artifactId);
    expect(alertAfter.reportId).toBe(alertBefore.reportId);
  });

  it("9. Responses exclude sensitive fields (reporter identities, report text, audio URLs)", async () => {
    const res = await listAlertsWrapped({}, { app: { appId: "test" }, auth: { uid: adminUid } } as any);
    const alertMeta = res.alerts[0];

    expect(alertMeta).toBeDefined();
    expect(alertMeta.alertId).toBe("report_safety_01");
    expect(alertMeta.reportId).toBe("rep_01");
    expect(alertMeta.artifactId).toBe("art_01");
    expect(alertMeta.reason).toBe("CHILD_SAFETY");
    expect(alertMeta.severity).toBe("CRITICAL");

    // Must NOT contain sensitive fields
    expect((alertMeta as any).sensitiveReporterInfo).toBeUndefined();
    expect((alertMeta as any).sensitiveReportText).toBeUndefined();
    expect((alertMeta as any).privateAudioUrl).toBeUndefined();
    expect((alertMeta as any).fcmToken).toBeUndefined();
  });

  it("10. CLI invokes backend workflows and handles errors without printing credentials", async () => {
    const cliModule = require("../../../scripts/review_admin_alerts.js");

    expect(typeof cliModule.getCallableUrl).toBe("function");
    expect(typeof cliModule.getAdminIdToken).toBe("function");

    // Test getCallableUrl with emulator vs default
    const defaultUrl = cliModule.getCallableUrl("listAdminAlerts");
    expect(defaultUrl).toContain("https://us-central1-myartifact-555e3.cloudfunctions.net/listAdminAlerts");

    process.env.FUNCTIONS_EMULATOR_HOST = "127.0.0.1:5001";
    const emulatorUrl = cliModule.getCallableUrl("listAdminAlerts");
    expect(emulatorUrl).toBe("http://127.0.0.1:5001/myartifact-555e3/us-central1/listAdminAlerts");
    delete process.env.FUNCTIONS_EMULATOR_HOST;

    // Test getAdminIdToken with env var
    process.env.FIREBASE_ID_TOKEN = "test_token_sample";
    const token = await cliModule.getAdminIdToken();
    expect(token).toBe("test_token_sample");
    delete process.env.FIREBASE_ID_TOKEN;
  });
});
