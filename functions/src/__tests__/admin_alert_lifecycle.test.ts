import * as admin from "firebase-admin";
import functionsTest from "firebase-functions-test";
import * as myFunctions from "../index";
import { describe, it, expect, beforeAll, afterAll, beforeEach, jest } from "@jest/globals";

const testEnv = functionsTest();

// In-Memory Firestore State
const alertStore = new Map<string, any>();
const settingsStore = new Map<string, any>();

let mockSettingsDocsList: any[] = [];
const mockSendEachForMulticast = jest.fn();

const mockAdminSettingsDoc: any = {
  ref: {
    path: "users/admin1/private/settings",
    update: jest.fn((data: any) => {
      const existing = settingsStore.get("users/admin1/private/settings") || {};
      if (data.fcmToken && data.fcmToken.delete) {
        delete existing.fcmToken;
      } else {
        Object.assign(existing, data);
      }
      settingsStore.set("users/admin1/private/settings", existing);
      return Promise.resolve({});
    }),
  },
  data: jest.fn(() => settingsStore.get("users/admin1/private/settings")),
};

const mockAlertDocRef = (alertId: string): any => ({
  id: alertId,
  path: `admin_alerts/${alertId}`,
  update: jest.fn((updates: any) => {
    const existing = alertStore.get(alertId) || {};
    Object.assign(existing, updates);
    alertStore.set(alertId, existing);
    return Promise.resolve({});
  }),
});

const mockCollectionGroupQuery: any = {
  where: jest.fn().mockReturnThis(),
  get: jest.fn(() => Promise.resolve({
    docs: mockSettingsDocsList,
    forEach: (cb: any) => mockSettingsDocsList.forEach(cb),
  })),
};

const mockAlertCollectionQuery: any = {
  doc: jest.fn((id: string) => mockAlertDocRef(id)),
  where: jest.fn().mockReturnThis(),
  get: jest.fn(() => {
    const docs = Array.from(alertStore.entries()).map(([id, data]) => ({
      id,
      data: () => data,
      ref: mockAlertDocRef(id),
    }));
    return Promise.resolve({
      docs,
      forEach: (cb: any) => docs.forEach(cb),
    });
  }),
};

const executeTransaction = async (cb: (tx: any) => Promise<any>) => {
  const tx = {
    get: jest.fn(async (ref: any) => {
      const id = ref.id || ref.path?.replace("admin_alerts/", "");
      const data = alertStore.get(id);
      return {
        exists: !!data,
        data: () => data,
        ref,
      };
    }),
    update: jest.fn((ref: any, updates: any) => {
      const id = ref.id || ref.path?.replace("admin_alerts/", "");
      const existing = alertStore.get(id) || {};
      Object.assign(existing, updates);
      alertStore.set(id, existing);
    }),
    set: jest.fn((ref: any, data: any) => {
      const id = ref.id || ref.path?.replace("admin_alerts/", "");
      alertStore.set(id, data);
    }),
  };
  return cb(tx);
};

const mockFirestore = {
  collection: jest.fn(() => mockAlertCollectionQuery),
  collectionGroup: jest.fn(() => mockCollectionGroupQuery),
  doc: jest.fn((path: string) => {
    const alertId = path.replace("admin_alerts/", "");
    return mockAlertDocRef(alertId);
  }),
  runTransaction: jest.fn(executeTransaction),
};

jest.mock("firebase-admin", () => {
  return {
    initializeApp: jest.fn(),
    apps: [] as any[],
    messaging: () => ({
      sendEachForMulticast: mockSendEachForMulticast,
    }),
    firestore: Object.assign(() => mockFirestore, {
      FieldValue: {
        serverTimestamp: () => ({ timestamp: "now" }),
        delete: () => ({ delete: true }),
      },
      Timestamp: {
        now: () => ({ toMillis: () => Date.now() }),
      },
    }),
  };
});

describe("Admin Alert Lifecycle & Dispatcher (Refactored Reliability Pipeline)", () => {
  beforeAll(() => {
    admin.firestore();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    alertStore.clear();
    settingsStore.clear();

    mockFirestore.runTransaction.mockImplementation(executeTransaction);

    settingsStore.set("users/admin1/private/settings", {
      isAdmin: true,
      fcmToken: "valid_admin_token_123",
    });

    mockAdminSettingsDoc.data = jest.fn(() => settingsStore.get("users/admin1/private/settings"));
    mockAdminSettingsDoc.ref.update.mockImplementation((data: any) => {
      const existing = settingsStore.get("users/admin1/private/settings") || {};
      if (data.fcmToken && data.fcmToken.delete) {
        delete existing.fcmToken;
      } else {
        Object.assign(existing, data);
      }
      settingsStore.set("users/admin1/private/settings", existing);
      return Promise.resolve({});
    });

    mockSettingsDocsList = [mockAdminSettingsDoc];

    mockSendEachForMulticast.mockReset();
    mockSendEachForMulticast.mockImplementation(() => Promise.resolve({
      successCount: 1,
      failureCount: 0,
      responses: [{ success: true }],
    }));

    // Setup default alert
    alertStore.set("report_rep123", {
      alertId: "report_rep123",
      reportId: "rep123",
      artifactId: "art123",
      reason: "CHILD_SAFETY",
      severity: "CRITICAL",
      dispatchState: "PENDING",
      dispatchAttempts: 0,
    });
  });

  afterAll(() => {
    testEnv.cleanup();
  });

  it("1. Two concurrent dispatch attempts result in only one active claim", async () => {
    await Promise.all([
      myFunctions.dispatchAdminAlert(admin.firestore(), "report_rep123"),
      myFunctions.dispatchAdminAlert(admin.firestore(), "report_rep123"),
    ]);

    // Only one FCM send should be performed
    expect(mockSendEachForMulticast).toHaveBeenCalledTimes(1);

    const alert = alertStore.get("report_rep123");
    expect(alert.dispatchState).toBe("DISPATCHED");
    expect(alert.dispatchAttempts).toBe(1);
  });

  it("2. An active claim prevents the scheduled sweep from sending concurrently", async () => {
    // Set alert to CLAIMED with recent claim time
    alertStore.set("report_rep123", {
      alertId: "report_rep123",
      dispatchState: "CLAIMED",
      claimedAt: Date.now(),
      claimId: "active_claim_999",
      dispatchAttempts: 0,
    });

    const wrapped = testEnv.wrap(myFunctions.sweepPendingAdminAlerts);
    await wrapped({} as any);

    // FCM should NOT be called because active claim prevents sweep dispatch
    expect(mockSendEachForMulticast).not.toHaveBeenCalled();
    const alert = alertStore.get("report_rep123");
    expect(alert.dispatchState).toBe("CLAIMED");
  });

  it("3. An abandoned claim becomes recoverable after its timeout", async () => {
    // Set alert to CLAIMED with stale timestamp (10 minutes ago, timeout is 5 minutes)
    const staleTime = Date.now() - 10 * 60 * 1000;
    alertStore.set("report_rep123", {
      alertId: "report_rep123",
      dispatchState: "CLAIMED",
      claimedAt: staleTime,
      claimId: "stale_claim_111",
      dispatchAttempts: 0,
    });

    await myFunctions.dispatchAdminAlert(admin.firestore(), "report_rep123");

    // FCM SHOULD be called and alert state set to DISPATCHED
    expect(mockSendEachForMulticast).toHaveBeenCalledTimes(1);
    const alert = alertStore.get("report_rep123");
    expect(alert.dispatchState).toBe("DISPATCHED");
    expect(alert.dispatchAttempts).toBe(1);
  });

  it("4. Concurrent attempts cannot overwrite dispatch counters", async () => {
    // Set alert with dispatchAttempts: 1
    alertStore.set("report_rep123", {
      alertId: "report_rep123",
      dispatchState: "FAILED",
      dispatchAttempts: 1,
    });

    await myFunctions.dispatchAdminAlert(admin.firestore(), "report_rep123");

    const alert = alertStore.get("report_rep123");
    // Attempts must atomically increment from 1 to 2
    expect(alert.dispatchAttempts).toBe(2);
    expect(alert.dispatchState).toBe("DISPATCHED");
  });

  it("5. Only canonical users/{uid}/private/settings documents are eligible recipients", async () => {
    const nonCanonicalDoc1 = {
      ref: { path: "projects/p1/settings", update: jest.fn() },
      data: () => ({ isAdmin: true, fcmToken: "token_project_settings" }),
    };
    const nonCanonicalDoc2 = {
      ref: { path: "users/admin1/settings", update: jest.fn() }, // missing 'private'
      data: () => ({ isAdmin: true, fcmToken: "token_no_private" }),
    };
    const canonicalNonAdminDoc = {
      ref: { path: "users/user2/private/settings", update: jest.fn() },
      data: () => ({ isAdmin: false, fcmToken: "token_user" }),
    };

    mockSettingsDocsList = [
      mockAdminSettingsDoc,
      nonCanonicalDoc1,
      nonCanonicalDoc2,
      canonicalNonAdminDoc,
    ];

    await myFunctions.dispatchAdminAlert(admin.firestore(), "report_rep123");

    // FCM payload should contain ONLY the token from canonical admin doc
    expect(mockSendEachForMulticast).toHaveBeenCalledWith(expect.objectContaining({
      tokens: ["valid_admin_token_123"],
    }));
  });

  it("6. Invalid-token cleanup cannot modify unrelated settings documents", async () => {
    const nonCanonicalDoc = {
      ref: { path: "projects/p1/settings", update: jest.fn() },
      data: () => ({ isAdmin: true, fcmToken: "invalid_project_token" }),
    };

    mockSettingsDocsList = [mockAdminSettingsDoc, nonCanonicalDoc];

    mockSendEachForMulticast.mockImplementation(() => Promise.resolve({
      successCount: 0,
      failureCount: 1,
      responses: [{
        success: false,
        error: { code: "messaging/registration-token-not-registered", message: "Not registered" },
      }],
    }));

    await myFunctions.dispatchAdminAlert(admin.firestore(), "report_rep123");

    // Token update (deletion) should be called ONLY on canonical admin doc ref
    expect(mockAdminSettingsDoc.ref.update).toHaveBeenCalled();
    expect(nonCanonicalDoc.ref.update).not.toHaveBeenCalled();
  });

  it("7. Missing-recipient alerts remain recoverable when a valid admin token is later registered", async () => {
    // Step A: No valid admin tokens
    mockSettingsDocsList = [];

    await myFunctions.dispatchAdminAlert(admin.firestore(), "report_rep123");

    let alert = alertStore.get("report_rep123");
    expect(alert.dispatchState).toBe("NO_RECIPIENT");
    expect(alert.dispatchAttempts).toBe(0); // Attempts not incremented
    expect(alert.failureReason).toBe("NO_VALID_RECIPIENT_TOKENS");

    // Step B: Admin registers token later
    mockSettingsDocsList = [mockAdminSettingsDoc];

    const wrapped = testEnv.wrap(myFunctions.sweepPendingAdminAlerts);
    await wrapped({} as any);

    expect(mockSendEachForMulticast).toHaveBeenCalledTimes(1);
    alert = alertStore.get("report_rep123");
    expect(alert.dispatchState).toBe("DISPATCHED");
    expect(alert.dispatchAttempts).toBe(1);
  });

  it("8. Transient FCM failures preserve valid tokens", async () => {
    mockSendEachForMulticast.mockImplementation(() => Promise.resolve({
      successCount: 0,
      failureCount: 1,
      responses: [{
        success: false,
        error: { code: "messaging/server-unavailable", message: "Server unavailable" },
      }],
    }));

    await myFunctions.dispatchAdminAlert(admin.firestore(), "report_rep123");

    // Token must NOT be deleted
    expect(mockAdminSettingsDoc.ref.update).not.toHaveBeenCalled();

    const alert = alertStore.get("report_rep123");
    expect(alert.dispatchState).toBe("FAILED");
    expect(alert.dispatchAttempts).toBe(1);
  });

  it("9. FCM success followed by a failed Firestore status update preserves at-least-once behavior", async () => {
    let txCount = 0;
    mockFirestore.runTransaction.mockImplementation(async (cb: any) => {
      txCount++;
      if (txCount > 1) {
        // Fail any post-FCM status update transaction (simulating process/network crash)
        throw new Error("Firestore connection lost post-FCM");
      }
      return executeTransaction(cb);
    });

    await myFunctions.dispatchAdminAlert(admin.firestore(), "report_rep123").catch(() => {});

    // FCM message was sent
    expect(mockSendEachForMulticast).toHaveBeenCalledTimes(1);

    // Alert document remains in CLAIMED state because the status update failed
    const alert = alertStore.get("report_rep123");
    expect(alert.dispatchState).toBe("CLAIMED");

    // Simulate recovery sweep after claim timeout (> 5 minutes)
    alert.claimedAt = Date.now() - 10 * 60 * 1000;
    mockFirestore.runTransaction.mockImplementation(executeTransaction);

    await myFunctions.dispatchAdminAlert(admin.firestore(), "report_rep123");

    // FCM is called again (at-least-once delivery) and state is updated to DISPATCHED
    expect(mockSendEachForMulticast).toHaveBeenCalledTimes(2);
    expect(alert.dispatchState).toBe("DISPATCHED");
  });

  it("10. Helper isCanonicalAdminSettingsPath correctly validates canonical user settings paths", () => {
    expect(myFunctions.isCanonicalAdminSettingsPath("users/admin123/private/settings")).toBe(true);
    expect(myFunctions.isCanonicalAdminSettingsPath("users/user_abc/private/settings")).toBe(true);

    expect(myFunctions.isCanonicalAdminSettingsPath("projects/p1/settings")).toBe(false);
    expect(myFunctions.isCanonicalAdminSettingsPath("users/admin123/settings")).toBe(false);
    expect(myFunctions.isCanonicalAdminSettingsPath("users/admin123/private/settings/sub")).toBe(false);
    expect(myFunctions.isCanonicalAdminSettingsPath("users//private/settings")).toBe(false);
  });
});
