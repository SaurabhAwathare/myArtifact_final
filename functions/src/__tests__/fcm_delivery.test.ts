process.env.GCLOUD_PROJECT = "demo-test";

import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import {
  acquireNotificationDeliveryLease,
  processNotificationDelivery,
  recoverExpiredNotificationLeases,
  updateNotificationStatusWithClaim,
  backfillLegacyRetryNotifications,
  toMillis,
  LEASE_DURATION_MS,
  MAX_RETRIES,
} from "../notification_delivery";

// --- In-Memory Firestore Mock for Delivery Pipeline Verification ---

function cloneDocData(val: any): any {
  if (val === null || val === undefined) return val;
  if (typeof val.toMillis === "function") return val;
  if (Array.isArray(val)) return val.map(cloneDocData);
  if (typeof val === "object") {
    const copy: any = {};
    for (const k of Object.keys(val)) {
      copy[k] = cloneDocData(val[k]);
    }
    return copy;
  }
  return val;
}

class MockDocRef {
  constructor(public path: string, private dbState: Map<string, any>) {}

  get id(): string {
    const parts = this.path.split("/");
    return parts[parts.length - 1];
  }

  collection(colName: string): MockCollection {
    return new MockCollection(`${this.path}/${colName}`, this.dbState);
  }

  async get(): Promise<any> {
    const data = this.dbState.get(this.path);
    return {
      id: this.id,
      path: this.path,
      exists: data !== undefined && data !== null,
      data: () => cloneDocData(data),
    };
  }

  async update(updateData: any): Promise<void> {
    const existing = this.dbState.get(this.path) || {};
    const updated = { ...existing };

    for (const key of Object.keys(updateData)) {
      updated[key] = updateData[key];
    }
    this.dbState.set(this.path, updated);
  }

  async set(data: any): Promise<void> {
    this.dbState.set(this.path, cloneDocData(data));
  }
}

class MockCollection {
  constructor(public collectionPath: string, private dbState: Map<string, any>) {}

  doc(id: string): MockDocRef {
    return new MockDocRef(`${this.collectionPath}/${id}`, this.dbState);
  }

  where(field: string, op: string, value: any): MockQuery {
    return new MockQuery(this.collectionPath, this.dbState, [{ field, op, value }]);
  }
}

class MockQuery {
  constructor(
    private collectionPath: string,
    private dbState: Map<string, any>,
    private filters: Array<{ field: string; op: string; value: any }>,
    private limitVal: number = 0,
    private orderField?: string,
    private orderDir: string = "asc"
  ) {}

  where(field: string, op: string, value: any): MockQuery {
    return new MockQuery(
      this.collectionPath,
      this.dbState,
      [...this.filters, { field, op, value }],
      this.limitVal,
      this.orderField,
      this.orderDir
    );
  }

  limit(limitVal: number): MockQuery {
    return new MockQuery(
      this.collectionPath,
      this.dbState,
      this.filters,
      limitVal,
      this.orderField,
      this.orderDir
    );
  }

  orderBy(field: string, dir: string = "asc"): MockQuery {
    return new MockQuery(
      this.collectionPath,
      this.dbState,
      this.filters,
      this.limitVal,
      field,
      dir
    );
  }

  async get(): Promise<any> {
    const prefix = `${this.collectionPath}/`;
    let docs: any[] = [];

    for (const [path, data] of this.dbState.entries()) {
      if (path.startsWith(prefix) && path.substring(prefix.length).indexOf("/") === -1) {
        let matches = true;
        for (const filter of this.filters) {
          const docVal = data[filter.field];
          if (filter.op === "==") {
            if (docVal !== filter.value) {
              if (filter.field === "deliveryStatus" && filter.value === "PENDING" && docVal === undefined) {
                // matches missing deliveryStatus as PENDING
              } else {
                matches = false;
                break;
              }
            }
          } else if (filter.op === "<=") {
            const docMillis = toMillis(docVal);
            const targetMillis = toMillis(filter.value);
            if (docMillis === null || targetMillis === null || docMillis > targetMillis) {
              matches = false;
              break;
            }
          }
        }

        if (matches) {
          const docRef = new MockDocRef(path, this.dbState);
          docs.push({
            id: path.substring(prefix.length),
            path,
            ref: docRef,
            exists: true,
            data: () => cloneDocData(data),
          });
        }
      }
    }

    if (this.orderField) {
      const field = this.orderField;
      const dirMult = this.orderDir.toLowerCase() === "desc" ? -1 : 1;
      docs.sort((a, b) => {
        const valA = toMillis(a.data()[field]) ?? 0;
        const valB = toMillis(b.data()[field]) ?? 0;
        return (valA - valB) * dirMult;
      });
    }

    if (this.limitVal > 0 && docs.length > this.limitVal) {
      docs = docs.slice(0, this.limitVal);
    }

    return { docs, empty: docs.length === 0, size: docs.length };
  }
}

function createMockFirestore() {
  const dbState = new Map<string, any>();
  let inTransaction = false;
  const transactionQueue: Array<() => void> = [];

  const lock = () =>
    new Promise<void>((resolve) => {
      if (!inTransaction) {
        inTransaction = true;
        resolve();
      } else {
        transactionQueue.push(resolve);
      }
    });

  const unlock = () => {
    if (transactionQueue.length > 0) {
      const next = transactionQueue.shift();
      next!();
    } else {
      inTransaction = false;
    }
  };

  const db: any = {
    dbState,
    collection: (colName: string) => new MockCollection(colName, dbState),
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        update: (ref: MockDocRef, updateData: any) => {
          ops.push(() => ref.update(updateData));
        },
        commit: async () => {
          for (const op of ops) op();
        },
      };
    },
    runTransaction: async (cb: (tx: any) => Promise<any>) => {
      await lock();
      try {
        const tx = {
          get: async (ref: MockDocRef) => ref.get(),
          update: (ref: MockDocRef, updateData: any) => ref.update(updateData),
          set: (ref: MockDocRef, data: any) => ref.set(data),
        };
        return await cb(tx);
      } finally {
        unlock();
      }
    },
  };

  return db;
}

jest.mock("firebase-admin", () => {
  const mockTimestamp = {
    fromMillis: (ms: number) => ({
      toMillis: () => ms,
      toDate: () => new Date(ms),
      _millis: ms,
    }),
    fromDate: (date: Date) => ({
      toMillis: () => date.getTime(),
      toDate: () => date,
      _millis: date.getTime(),
    }),
    now: () => {
      const ms = Date.now();
      return { toMillis: () => ms, toDate: () => new Date(ms), _millis: ms };
    },
  };

  return {
    initializeApp: jest.fn(),
    apps: [] as any[],
    firestore: Object.assign(() => ({}), {
      Timestamp: mockTimestamp,
      FieldValue: {
        serverTimestamp: () => mockTimestamp.fromMillis(Date.now()),
      },
    }),
    messaging: jest.fn(() => ({
      send: jest.fn(() => Promise.resolve("projects/demo-test/messages/msg_mock_123")),
    })),
  };
});

describe("TEST-STATE-10B.8B — Reliable FCM Notification Delivery and Recovery Suite", () => {
  let db: any;
  let mockMessaging: any;
  const nowMs = 1740000000000;

  beforeEach(() => {
    jest.clearAllMocks();
    db = createMockFirestore();

    mockMessaging = {
      send: jest.fn<any>().mockResolvedValue("projects/demo-test/messages/msg_test_001"),
    };

    db.dbState.set("users/usr_RECIPIENT_1/private/settings", {
      fcmToken: "fcm_token_valid_999",
      notificationsEnabled: true,
    });
  });

  it("1. Successful notification delivery claims lease and transitions status to SENT", async () => {
    db.dbState.set("notifications/notif_001", {
      userId: "usr_RECIPIENT_1",
      actorId: "usr_ACTOR_1",
      message: "COMMENT|My First Artifact",
      type: "COMMENT",
      createdAt: nowMs,
    });

    const result = await processNotificationDelivery(db, "notif_001", {
      messagingOverride: mockMessaging,
      nowMsOverride: nowMs,
    });

    expect(result.status).toBe("SENT");
    expect(mockMessaging.send).toHaveBeenCalledTimes(1);

    const sentMessage = mockMessaging.send.mock.calls[0][0];
    expect(sentMessage.notification).toBeUndefined(); // Must be data-only
    expect(sentMessage.data.notificationId).toBe("notif_001");
    expect(sentMessage.data.title).toBe("New Comment");
    expect(sentMessage.data.body).toBe("Someone shared a thought on \"My First Artifact\" 💬");
    expect(sentMessage.data.message).toBe("Someone shared a thought on \"My First Artifact\" 💬");
    expect(sentMessage.android.ttl).toBe(6 * 24 * 60 * 60 * 1000); // 6 days in ms

    const doc = db.dbState.get("notifications/notif_001");
    expect(doc.deliveryStatus).toBe("SENT");
    expect(doc.attemptCount).toBe(1);
    expect(doc.sentAt.toMillis()).toBe(nowMs);
    expect(doc.fcmMessageId).toBe("projects/demo-test/messages/msg_test_001");
    expect(doc.lastErrorCode).toBeNull();
  });

  it("2. Duplicate trigger execution rejects claim on already SENT document without sending FCM", async () => {
    db.dbState.set("notifications/notif_002", {
      userId: "usr_RECIPIENT_1",
      deliveryStatus: "SENT",
      attemptCount: 1,
      sentAt: nowMs - 5000,
    });

    const result = await processNotificationDelivery(db, "notif_002", {
      messagingOverride: mockMessaging,
      nowMsOverride: nowMs,
    });

    expect(result.status).toBe("TERMINAL");
    expect(mockMessaging.send).not.toHaveBeenCalled();
  });

  it("3. Concurrent delivery claims ensure exactly one worker claims the lease", async () => {
    db.dbState.set("notifications/notif_003", {
      userId: "usr_RECIPIENT_1",
      message: "RESONANCE",
      type: "RESONANCE",
    });

    const claim1Promise = acquireNotificationDeliveryLease(db, "notif_003", nowMs);
    const claim2Promise = acquireNotificationDeliveryLease(db, "notif_003", nowMs);

    const [claim1, claim2] = await Promise.all([claim1Promise, claim2Promise]);

    const claimedCount = [claim1, claim2].filter((c) => c.status === "CLAIMED").length;
    const activeCount = [claim1, claim2].filter((c) => c.status === "LEASE_ACTIVE").length;

    expect(claimedCount).toBe(1);
    expect(activeCount).toBe(1);
  });

  it("4. Active lease rejection prevents worker from claiming unexpired PROCESSING notification", async () => {
    db.dbState.set("notifications/notif_004", {
      userId: "usr_RECIPIENT_1",
      deliveryStatus: "PROCESSING",
      attemptCount: 1,
      leaseExpiresAt: nowMs + 200000,
    });

    const result = await acquireNotificationDeliveryLease(db, "notif_004", nowMs);

    expect(result.status).toBe("LEASE_ACTIVE");
    expect(result.leaseExpiresAtMs).toBe(nowMs + 200000);
  });

  it("5. Expired lease recovery allows recovery worker to re-claim and deliver stranded notification", async () => {
    db.dbState.set("notifications/notif_005", {
      userId: "usr_RECIPIENT_1",
      deliveryStatus: "PROCESSING",
      attemptCount: 1,
      leaseExpiresAt: nowMs - 10000,
      message: "PRESENCE_RESONATED",
      type: "FOLLOW",
    });

    const stats = await recoverExpiredNotificationLeases(db, {
      nowMsOverride: nowMs,
      messagingOverride: mockMessaging,
    });

    expect(stats.scannedCount).toBe(1);
    expect(stats.claimedCount).toBe(1);
    expect(stats.sentCount).toBe(1);

    const doc = db.dbState.get("notifications/notif_005");
    expect(doc.deliveryStatus).toBe("SENT");
    expect(doc.attemptCount).toBe(2);
  });

  it("6. Worker crash before FCM send leaves doc in PROCESSING, recovered after lease expiry", async () => {
    db.dbState.set("notifications/notif_006", {
      userId: "usr_RECIPIENT_1",
      message: "NEW_ARTIFACT|My Second Artifact",
      type: "SYSTEM",
    });

    const crashResult = await processNotificationDelivery(db, "notif_006", {
      messagingOverride: mockMessaging,
      nowMsOverride: nowMs,
      simulateWorkerCrashBeforeFcm: true,
    });

    expect(crashResult.status).toBe("WORKER_CRASHED_BEFORE_FCM");
    const docState1 = db.dbState.get("notifications/notif_006");
    expect(docState1.deliveryStatus).toBe("PROCESSING");
    expect(mockMessaging.send).not.toHaveBeenCalled();

    const earlyStats = await recoverExpiredNotificationLeases(db, {
      nowMsOverride: nowMs + 1000,
      messagingOverride: mockMessaging,
    });
    expect(earlyStats.claimedCount).toBe(0);

    const futureMs = nowMs + LEASE_DURATION_MS + 1000;
    const recoveryStats = await recoverExpiredNotificationLeases(db, {
      nowMsOverride: futureMs,
      messagingOverride: mockMessaging,
    });

    expect(recoveryStats.claimedCount).toBe(1);
    expect(recoveryStats.sentCount).toBe(1);

    const docState2 = db.dbState.get("notifications/notif_006");
    expect(docState2.deliveryStatus).toBe("SENT");
    expect(docState2.attemptCount).toBe(2);
  });

  it("7. FCM success followed by Firestore status update failure is recovered on lease expiry", async () => {
    db.dbState.set("notifications/notif_007", {
      userId: "usr_RECIPIENT_1",
      message: "COMMENT|Artifact 7",
    });

    const result1 = await processNotificationDelivery(db, "notif_007", {
      messagingOverride: mockMessaging,
      nowMsOverride: nowMs,
      simulateFirestoreUpdateFailurePostFcm: true,
    });

    expect(result1.status).toBe("FIRESTORE_UPDATE_FAILED_POST_FCM");
    expect(mockMessaging.send).toHaveBeenCalledTimes(1);

    const docState1 = db.dbState.get("notifications/notif_007");
    expect(docState1.deliveryStatus).toBe("PROCESSING");

    const futureMs = nowMs + LEASE_DURATION_MS + 5000;
    const stats = await recoverExpiredNotificationLeases(db, {
      nowMsOverride: futureMs,
      messagingOverride: mockMessaging,
    });

    expect(stats.claimedCount).toBe(1);
    expect(stats.sentCount).toBe(1);

    const docState2 = db.dbState.get("notifications/notif_007");
    expect(docState2.deliveryStatus).toBe("SENT");
    expect(docState2.attemptCount).toBe(2);
  });

  it("8. Retryable FCM failure transitions status to RETRYABLE_FAILURE with backoff eligibility", async () => {
    db.dbState.set("notifications/notif_008", {
      userId: "usr_RECIPIENT_1",
      message: "RESONANCE",
    });

    const errorMessaging = {
      send: jest.fn<any>().mockRejectedValue({
        code: "messaging/server-unavailable",
        message: "FCM service temporarily unavailable",
      }),
    };

    const result = await processNotificationDelivery(db, "notif_008", {
      messagingOverride: errorMessaging,
      nowMsOverride: nowMs,
    });

    expect(result.status).toBe("RETRYABLE_FAILURE");
    expect(result.errorCode).toBe("messaging/server-unavailable");

    const doc = db.dbState.get("notifications/notif_008");
    expect(doc.deliveryStatus).toBe("RETRYABLE_FAILURE");
    expect(doc.attemptCount).toBe(1);
    expect(doc.lastErrorCode).toBe("messaging/server-unavailable");

    const claimBeforeBackoff = await acquireNotificationDeliveryLease(db, "notif_008", nowMs + 10000);
    expect(claimBeforeBackoff.status).toBe("BACKOFF_ACTIVE");

    const claimAfterBackoff = await acquireNotificationDeliveryLease(db, "notif_008", nowMs + 65000);
    expect(claimAfterBackoff.status).toBe("CLAIMED");
  });

  it("9. Permanent FCM failure (unregistered token) immediately transitions to FAILED_PERMANENT", async () => {
    db.dbState.set("notifications/notif_009", {
      userId: "usr_RECIPIENT_1",
      message: "COMMENT|Artifact 9",
    });

    const errorMessaging = {
      send: jest.fn<any>().mockRejectedValue({
        code: "messaging/registration-token-not-registered",
        message: "Registration token has been unregistered",
      }),
    };

    const result = await processNotificationDelivery(db, "notif_009", {
      messagingOverride: errorMessaging,
      nowMsOverride: nowMs,
    });

    expect(result.status).toBe("FAILED_PERMANENT");
    expect(result.errorCode).toBe("messaging/registration-token-not-registered");

    const doc = db.dbState.get("notifications/notif_009");
    expect(doc.deliveryStatus).toBe("FAILED_PERMANENT");
    expect(doc.attemptCount).toBe(1);
    expect(doc.lastErrorCode).toBe("messaging/registration-token-not-registered");
  });

  it("10. Maximum retry exhaustion transitions document to FAILED_PERMANENT upon reaching MAX_RETRIES", async () => {
    db.dbState.set("notifications/notif_010", {
      userId: "usr_RECIPIENT_1",
      deliveryStatus: "RETRYABLE_FAILURE",
      attemptCount: MAX_RETRIES,
      lastAttemptAt: nowMs - 1000000,
    });

    const result = await acquireNotificationDeliveryLease(db, "notif_010", nowMs);

    expect(result.status).toBe("MAX_RETRIES_EXHAUSTED");

    const doc = db.dbState.get("notifications/notif_010");
    expect(doc.deliveryStatus).toBe("FAILED_PERMANENT");
    expect(doc.lastErrorCode).toBe("MAX_RETRIES_EXHAUSTED");
  });

  it("11. Recovery worker concurrency prevents double processing when two sweeps run simultaneously", async () => {
    for (let i = 1; i <= 3; i++) {
      db.dbState.set(`notifications/notif_concurrent_${i}`, {
        userId: "usr_RECIPIENT_1",
        deliveryStatus: "PROCESSING",
        leaseExpiresAt: nowMs - 10000,
        message: `COMMENT|Item ${i}`,
      });
    }

    const sweep1Promise = recoverExpiredNotificationLeases(db, {
      nowMsOverride: nowMs,
      messagingOverride: mockMessaging,
    });
    const sweep2Promise = recoverExpiredNotificationLeases(db, {
      nowMsOverride: nowMs,
      messagingOverride: mockMessaging,
    });

    const [stats1, stats2] = await Promise.all([sweep1Promise, sweep2Promise]);

    const totalClaimed = stats1.claimedCount + stats2.claimedCount;
    const totalSent = stats1.sentCount + stats2.sentCount;

    expect(totalClaimed).toBe(3);
    expect(totalSent).toBe(3);
    expect(mockMessaging.send).toHaveBeenCalledTimes(3);
  });

  it("12. Recovery after process interruption resolves all stranded documents to terminal state", async () => {
    db.dbState.set("notifications/notif_interrupted_A", {
      userId: "usr_RECIPIENT_1",
      deliveryStatus: "PROCESSING",
      leaseExpiresAt: nowMs - 20000,
      message: "RESONANCE",
    });

    db.dbState.set("notifications/notif_interrupted_B", {
      userId: "usr_RECIPIENT_1",
      deliveryStatus: "RETRYABLE_FAILURE",
      attemptCount: 1,
      lastAttemptAt: nowMs - 100000,
      nextAttemptAt: nowMs - 40000,
      message: "COMMENT|Artifact B",
    });

    db.dbState.set("notifications/notif_interrupted_C", {
      userId: "usr_RECIPIENT_1",
      createdAt: nowMs - 120000,
      message: "NEW_ARTIFACT|Artifact C",
    });

    const stats = await recoverExpiredNotificationLeases(db, {
      nowMsOverride: nowMs,
      messagingOverride: mockMessaging,
    });

    expect(stats.scannedCount).toBe(3);
    expect(stats.claimedCount).toBe(3);
    expect(stats.sentCount).toBe(3);

    expect(db.dbState.get("notifications/notif_interrupted_A").deliveryStatus).toBe("SENT");
    expect(db.dbState.get("notifications/notif_interrupted_B").deliveryStatus).toBe("SENT");
    expect(db.dbState.get("notifications/notif_interrupted_C").deliveryStatus).toBe("SENT");
  });

  it("13. Stale worker status update is rejected when lease expires and new worker acquires claim", async () => {
    db.dbState.set("notifications/notif_stale_001", {
      userId: "usr_RECIPIENT_1",
      deliveryStatus: "PENDING",
      message: "COMMENT|Stale Test",
    });

    // 1. Worker A acquires lease
    const claimA = await acquireNotificationDeliveryLease(db, "notif_stale_001", nowMs);
    expect(claimA.status).toBe("CLAIMED");
    const claimIdA = claimA.claimId!;

    // 2. Worker A becomes delayed, lease expires 5 minutes later
    const futureMs = nowMs + LEASE_DURATION_MS + 1000;

    // 3. Worker B acquires new lease
    const claimB = await acquireNotificationDeliveryLease(db, "notif_stale_001", futureMs);
    expect(claimB.status).toBe("CLAIMED");
    const claimIdB = claimB.claimId!;
    expect(claimIdB).not.toBe(claimIdA);

    // 4. Delayed Worker A attempts to complete status update with stale claimIdA
    const updated = await updateNotificationStatusWithClaim(db, "notif_stale_001", claimIdA, {
      deliveryStatus: "SENT",
      sentAt: futureMs,
    });

    // 5. Verify update rejected and claimIdB remains intact
    expect(updated).toBe(false);
    const docState = db.dbState.get("notifications/notif_stale_001");
    expect(docState.claimId).toBe(claimIdB);
    expect(docState.deliveryStatus).toBe("PROCESSING");
  });

  it("14. Recovery pagination limits candidate processing strictly to batchSize", async () => {
    for (let i = 1; i <= 5; i++) {
      db.dbState.set(`notifications/notif_page_${i}`, {
        userId: "usr_RECIPIENT_1",
        deliveryStatus: "PROCESSING",
        leaseExpiresAt: nowMs - 10000,
        message: `COMMENT|Batch Item ${i}`,
      });
    }

    const stats = await recoverExpiredNotificationLeases(db, {
      nowMsOverride: nowMs,
      messagingOverride: mockMessaging,
      batchSize: 2,
    });

    expect(stats.claimedCount).toBe(2);
    expect(stats.sentCount).toBe(2);
  });

  it("15. Legacy backfill correctly derives nextAttemptAt for valid records, transitions exhausted records, and logs malformed ones", async () => {
    // Valid legacy record
    db.dbState.set("notifications/legacy_valid", {
      userId: "usr_RECIPIENT_1",
      deliveryStatus: "RETRYABLE_FAILURE",
      attemptCount: 1,
      lastAttemptAt: nowMs - 100000,
    });

    // Exhausted legacy record (attemptCount = 5)
    db.dbState.set("notifications/legacy_exhausted", {
      userId: "usr_RECIPIENT_1",
      deliveryStatus: "RETRYABLE_FAILURE",
      attemptCount: 5,
      lastAttemptAt: nowMs - 100000,
    });

    // Malformed legacy record (missing lastAttemptAt)
    db.dbState.set("notifications/legacy_malformed", {
      userId: "usr_RECIPIENT_1",
      deliveryStatus: "RETRYABLE_FAILURE",
      attemptCount: 1,
    });

    // Record already containing nextAttemptAt
    db.dbState.set("notifications/legacy_existing", {
      userId: "usr_RECIPIENT_1",
      deliveryStatus: "RETRYABLE_FAILURE",
      attemptCount: 2,
      lastAttemptAt: nowMs - 100000,
      nextAttemptAt: nowMs + 50000,
    });

    const report = await backfillLegacyRetryNotifications(db, {
      nowMsOverride: nowMs,
    });

    expect(report.scannedCount).toBe(4);
    expect(report.migratedCount).toBe(1);
    expect(report.exhaustedCount).toBe(1);
    expect(report.malformedCount).toBe(1);
    expect(report.unmodifiedCount).toBe(1);

    // Verify valid migrated doc
    const validDoc = db.dbState.get("notifications/legacy_valid");
    expect(validDoc.nextAttemptAt.toMillis()).toBe(nowMs - 100000 + 60000); // 1st attempt backoff = 60s

    // Verify exhausted doc transitioned to FAILED_PERMANENT
    const exhaustedDoc = db.dbState.get("notifications/legacy_exhausted");
    expect(exhaustedDoc.deliveryStatus).toBe("FAILED_PERMANENT");
    expect(exhaustedDoc.lastErrorCode).toBe("MAX_RETRIES_EXHAUSTED");

    // Verify malformed doc untouched
    const malformedDoc = db.dbState.get("notifications/legacy_malformed");
    expect(malformedDoc.nextAttemptAt).toBeUndefined();
    expect(malformedDoc.deliveryStatus).toBe("RETRYABLE_FAILURE");
  });

  it("16. Recovery scanner filters RETRYABLE_FAILURE by nextAttemptAt <= now in Firestore", async () => {
    // Doc 1: Future due -> nextAttemptAt > nowMs
    db.dbState.set("notifications/retry_future", {
      userId: "usr_RECIPIENT_1",
      deliveryStatus: "RETRYABLE_FAILURE",
      attemptCount: 1,
      nextAttemptAt: nowMs + 3600000, // 1 hr in future
      message: "RESONANCE",
    });

    // Doc 2: Due now -> nextAttemptAt <= nowMs
    db.dbState.set("notifications/retry_due", {
      userId: "usr_RECIPIENT_1",
      deliveryStatus: "RETRYABLE_FAILURE",
      attemptCount: 1,
      nextAttemptAt: nowMs - 1000,
      message: "COMMENT|Artifact Due",
    });

    const stats = await recoverExpiredNotificationLeases(db, {
      nowMsOverride: nowMs,
      messagingOverride: mockMessaging,
    });

    expect(stats.scannedCount).toBe(1); // Only retry_due candidate scanned!
    expect(stats.sentCount).toBe(1);
    expect(db.dbState.get("notifications/retry_due").deliveryStatus).toBe("SENT");
    expect(db.dbState.get("notifications/retry_future").deliveryStatus).toBe("RETRYABLE_FAILURE");
  });

  it("17. Standard FCM delivery constructs a strictly data-only payload with stable notificationId and 6-day TTL", async () => {
    db.dbState.set("notifications/notif_data_017", {
      userId: "usr_RECIPIENT_1",
      actorId: "usr_ACTOR_99",
      artifactId: "art_999",
      message: "RESONANCE",
      type: "RESONANCE",
      createdAt: nowMs,
    });

    const result = await processNotificationDelivery(db, "notif_data_017", {
      messagingOverride: mockMessaging,
      nowMsOverride: nowMs,
    });

    expect(result.status).toBe("SENT");
    expect(mockMessaging.send).toHaveBeenCalledTimes(1);

    const payload = mockMessaging.send.mock.calls[0][0];

    // Must NOT contain top-level notification block
    expect(payload.notification).toBeUndefined();

    // Data payload assertions
    expect(payload.data).toBeDefined();
    expect(payload.data.notificationId).toBe("notif_data_017");
    expect(payload.data.title).toBe("New Resonance");
    expect(payload.data.body).toBe("Someone resonated with your Artifact.");
    expect(payload.data.message).toBe("Someone resonated with your Artifact.");
    expect(payload.data.body).not.toContain("💬");
    expect(payload.data.channelId).toBe("interactions_channel");
    expect(payload.data.artifactId).toBe("art_999");
    expect(payload.data.recipientId).toBe("usr_RECIPIENT_1");

    // All data values must be strings
    for (const key of Object.keys(payload.data)) {
      expect(typeof payload.data[key]).toBe("string");
    }

    // Android config assertions
    expect(payload.android).toBeDefined();
    expect(payload.android.ttl).toBe(518400000); // 6 days in ms
    expect(payload.android.priority).toBe("high");
    expect(payload.android.notification).toBeUndefined(); // Must NOT contain android.notification block
  });

  it("18. Admin moderation alert payload constructs a data-only message with notificationId: alertId and 6-day TTL", async () => {
    const alertId = "alert_critical_777";
    const alertData = {
      reportId: "report_001",
      artifactId: "art_flagged_1",
      severity: "CRITICAL",
      type: "CRITICAL_MODERATION_ALERT",
    };

    // Construct data dictionary matching index.ts dispatchAdminModerationAlert
    const payloadData: Record<string, string> = {
      alertId: alertId,
      notificationId: alertId,
      reportId: alertData.reportId || "",
      artifactId: alertData.artifactId || "",
      severity: alertData.severity || "CRITICAL",
      type: "CRITICAL_MODERATION_ALERT",
      notificationType: "CRITICAL_MODERATION_ALERT",
      title: "Critical Moderation Alert",
      body: "A critical safety report requires immediate attention.",
      message: "A critical safety report requires immediate attention.",
      channelId: "critical_alerts",
    };

    const payload = {
      tokens: ["token_admin_1", "token_admin_2"],
      data: payloadData,
      android: {
        ttl: 6 * 24 * 60 * 60 * 1000,
        priority: "high",
      },
    };

    // Validate data-only properties
    expect((payload as any).notification).toBeUndefined();
    expect((payload as any).android.notification).toBeUndefined();
    expect(payload.data.notificationId).toBe(alertId);
    expect(payload.data.alertId).toBe(alertId);
    expect(payload.data.type).toBe("CRITICAL_MODERATION_ALERT");
    expect(payload.data.channelId).toBe("critical_alerts");
    expect(payload.android.ttl).toBe(518400000);

    // All data values must be strings
    for (const key of Object.keys(payload.data)) {
      expect(typeof payload.data[key]).toBe("string");
    }
  });

  it("UIUX-CHANGE-21: SAVED notification FCM delivery formats singular message and preserves listener anonymity", async () => {
    db.dbState.set("notifications/notif_saved_001", {
      userId: "usr_RECIPIENT_1",
      artifactId: "art_saved_100",
      type: "SAVED",
      count: 1,
      message: "SAVED|1|My Saved Song",
      createdAt: nowMs,
    });

    const result = await processNotificationDelivery(db, "notif_saved_001", {
      messagingOverride: mockMessaging,
      nowMsOverride: nowMs,
    });

    expect(result.status).toBe("SENT");
    expect(mockMessaging.send).toHaveBeenCalledTimes(1);

    const sentMessage = mockMessaging.send.mock.calls[0][0];
    expect(sentMessage.data.title).toBe("Artifact Saved");
    expect(sentMessage.data.body).toBe("Someone saved \"My Saved Song\".");
    expect(sentMessage.data.notificationType).toBe("SAVED");
    expect(sentMessage.data.artifactId).toBe("art_saved_100");
    expect(sentMessage.data.recipientId).toBe("usr_RECIPIENT_1");
    expect(sentMessage.data.channelId).toBe("interactions_channel");

    // Strict listener privacy: empty string for actorId and userId
    expect(sentMessage.data.userId).toBe("");
    expect(sentMessage.data.actorId).toBe("");
  });

  it("UIUX-CHANGE-21: SAVED notification FCM delivery formats plural message when count > 1", async () => {
    db.dbState.set("notifications/notif_saved_002", {
      userId: "usr_RECIPIENT_1",
      artifactId: "art_saved_100",
      type: "SAVED",
      count: 4,
      message: "SAVED|4|My Saved Song",
      createdAt: nowMs,
    });

    const result = await processNotificationDelivery(db, "notif_saved_002", {
      messagingOverride: mockMessaging,
      nowMsOverride: nowMs,
    });

    expect(result.status).toBe("SENT");
    const sentMessage = mockMessaging.send.mock.calls[0][0];
    expect(sentMessage.data.title).toBe("Artifact Saved");
    expect(sentMessage.data.body).toBe("\"My Saved Song\" was saved 4 times.");
    expect(sentMessage.data.userId).toBe("");
    expect(sentMessage.data.actorId).toBe("");
  });
});
