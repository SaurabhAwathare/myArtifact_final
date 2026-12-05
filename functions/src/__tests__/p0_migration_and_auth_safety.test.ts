import * as admin from "firebase-admin";
import functionsTest from "firebase-functions-test";
import * as myFunctions from "../index";
import { describe, it, expect, afterAll, beforeEach, jest } from "@jest/globals";

const testEnv = functionsTest();

// In-Memory Firestore Mock for Deterministic Concurrency and State Inspection
class MockDocRef {
  constructor(public path: string, public store: Map<string, any>) {}

  get id(): string {
    const parts = this.path.split("/");
    return parts[parts.length - 1];
  }

  collection(collectionName: string): MockCollectionRef {
    return new MockCollectionRef(`${this.path}/${collectionName}`, this.store);
  }

  async get(): Promise<any> {
    const data = this.store.get(this.path);
    return {
      exists: data !== undefined,
      data: () => (data !== undefined ? JSON.parse(JSON.stringify(data)) : undefined),
      id: this.id,
      ref: this,
    };
  }

  async set(data: any, options?: any): Promise<void> {
    if (options?.merge) {
      const existing = this.store.get(this.path) || {};
      this.store.set(this.path, { ...existing, ...JSON.parse(JSON.stringify(data)) });
    } else {
      this.store.set(this.path, JSON.parse(JSON.stringify(data)));
    }
  }

  async update(data: any): Promise<void> {
    const existing = this.store.get(this.path) || {};
    this.store.set(this.path, { ...existing, ...JSON.parse(JSON.stringify(data)) });
  }

  async delete(): Promise<void> {
    this.store.delete(this.path);
  }
}

class MockCollectionRef {
  constructor(public path: string, public store: Map<string, any>) {}

  doc(docId: string): MockDocRef {
    return new MockDocRef(`${this.path}/${docId}`, this.store);
  }

  where(): any {
    return this;
  }

  limit(): any {
    return this;
  }

  async get(): Promise<any> {
    const docs: any[] = [];
    const prefix = `${this.path}/`;
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) {
        const remaining = key.substring(prefix.length);
        if (!remaining.includes("/")) {
          docs.push(new MockDocRef(key, this.store));
        }
      }
    }
    return {
      empty: docs.length === 0,
      size: docs.length,
      docs: docs.map((d) => ({
        id: d.id,
        ref: d,
        data: () => this.store.get(d.path),
      })),
    };
  }
}

describe("P0 Migration Idempotency & Auth Deletion Safety Suite", () => {
  let store: Map<string, any>;
  let db: any;

  beforeEach(() => {
    store = new Map<string, any>();

    const getDocRef = (path: string) => new MockDocRef(path, store);
    const getCollectionRef = (path: string) => new MockCollectionRef(path, store);

    db = {
      collection: (name: string) => getCollectionRef(name),
      doc: (path: string) => getDocRef(path),
      collectionGroup: (name: string) => getCollectionRef(name),
      runTransaction: async (cb: any) => {
        const transactionStore = new Map<string, any>();
        for (const [k, v] of store.entries()) {
          transactionStore.set(k, JSON.parse(JSON.stringify(v)));
        }

        const writes: Array<() => void> = [];

        const tx = {
          get: async (ref: MockDocRef) => {
            const data = transactionStore.get(ref.path);
            return {
              exists: data !== undefined,
              data: () => (data !== undefined ? JSON.parse(JSON.stringify(data)) : undefined),
              id: ref.id,
              ref: ref,
            };
          },
          set: (ref: MockDocRef, data: any, options?: any) => {
            writes.push(() => {
              if (options?.merge) {
                const existing = store.get(ref.path) || {};
                store.set(ref.path, { ...existing, ...JSON.parse(JSON.stringify(data)) });
              } else {
                store.set(ref.path, JSON.parse(JSON.stringify(data)));
              }
            });
          },
          update: (ref: MockDocRef, data: any) => {
            writes.push(() => {
              const existing = store.get(ref.path) || {};
              store.set(ref.path, { ...existing, ...JSON.parse(JSON.stringify(data)) });
            });
          },
          delete: (ref: MockDocRef) => {
            writes.push(() => {
              store.delete(ref.path);
            });
          },
        };

        const result = await cb(tx);
        for (const writeOp of writes) {
          writeOp();
        }
        return result;
      },
      batch: () => ({
        set: (ref: MockDocRef, data: any, options?: any) => {
          if (options?.merge) {
            const existing = store.get(ref.path) || {};
            store.set(ref.path, { ...existing, ...JSON.parse(JSON.stringify(data)) });
          } else {
            store.set(ref.path, JSON.parse(JSON.stringify(data)));
          }
        },
        update: (ref: MockDocRef, data: any) => {
          const existing = store.get(ref.path) || {};
          store.set(ref.path, { ...existing, ...JSON.parse(JSON.stringify(data)) });
        },
        delete: (ref: MockDocRef) => store.delete(ref.path),
        commit: async () => Promise.resolve(),
      }),
      recursiveDelete: async () => Promise.resolve(),
      bulkWriter: () => ({
        delete: (ref: any) => store.delete(ref.path || ref.id),
        update: (ref: any, data: any) => {
          const path = ref.path || ref;
          const existing = store.get(path) || {};
          store.set(path, { ...existing, ...JSON.parse(JSON.stringify(data)) });
        },
        close: async () => Promise.resolve(),
      }),
    };

    jest.spyOn(admin, "firestore").mockReturnValue(db as any);
  });

  afterAll(() => {
    testEnv.cleanup();
    jest.restoreAllMocks();
  });

  describe("Phase 1 — Report Migration Idempotency", () => {
    const artifactId = "art_p0_1";
    const reporterId = "user_reporter_1";
    const reportId = `${reporterId}_${artifactId}`;

    beforeEach(() => {
      // Seed initial artifact
      store.set(`artifacts/${artifactId}`, {
        reportCount: 0,
        recommendationState: "ACTIVE",
      });
    });

    it("1. Legacy handler executes first; replacement handler executes second", async () => {
      const wrappedCreated = testEnv.wrap(myFunctions.onReportCreated);
      const wrappedWrite = testEnv.wrap(myFunctions.onReportWrite);

      const reportSnapshot = {
        data: () => ({
          artifactId,
          reporterId,
          reason: "CHILD_SAFETY",
          createdAt: { toMillis: () => 1000 },
        }),
        exists: true,
      };

      // Execution 1: Legacy onReportCreated
      await wrappedCreated(reportSnapshot as any, {
        params: { reportId },
        eventId: "event_legacy_1",
      });

      // Verify legacy execution applied side effects
      const artDoc1 = store.get(`artifacts/${artifactId}`);
      expect(artDoc1.reportCount).toBe(1);
      expect(artDoc1.recommendationState).toBe("SUPPRESSED");
      expect(store.has(`idempotency_keys/report_op_${reportId}_CREATE`)).toBe(true);
      expect(store.has(`admin_alerts/report_${reportId}`)).toBe(true);
      expect(store.has(`users/${reporterId}/private/reports/artifacts/${artifactId}`)).toBe(true);

      // Execution 2: Replacement onReportWrite for the exact same creation
      const writeChange = {
        before: { exists: false, data: () => null } as any,
        after: reportSnapshot as any,
      };

      await wrappedWrite(writeChange as any, {
        params: { reportId },
        eventId: "event_write_1",
      });

      // Verify reportCount is still 1 (not 2) and side effects were not duplicated
      const artDoc2 = store.get(`artifacts/${artifactId}`);
      expect(artDoc2.reportCount).toBe(1);
    });

    it("2. Replacement handler executes first; legacy handler executes second", async () => {
      const wrappedCreated = testEnv.wrap(myFunctions.onReportCreated);
      const wrappedWrite = testEnv.wrap(myFunctions.onReportWrite);

      const reportSnapshot = {
        data: () => ({
          artifactId,
          reporterId,
          reason: "SPAM",
          createdAt: { toMillis: () => 1000 },
        }),
        exists: true,
      };

      const writeChange = {
        before: { exists: false, data: () => null } as any,
        after: reportSnapshot as any,
      };

      // Execution 1: Replacement onReportWrite
      await wrappedWrite(writeChange as any, {
        params: { reportId },
        eventId: "event_write_2",
      });

      const artDoc1 = store.get(`artifacts/${artifactId}`);
      expect(artDoc1.reportCount).toBe(1);
      expect(store.has(`idempotency_keys/report_op_${reportId}_CREATE`)).toBe(true);

      // Execution 2: Legacy onReportCreated
      await wrappedCreated(reportSnapshot as any, {
        params: { reportId },
        eventId: "event_legacy_2",
      });

      const artDoc2 = store.get(`artifacts/${artifactId}`);
      expect(artDoc2.reportCount).toBe(1);
    });

    it("3. Both handlers execute concurrently for the same report creation", async () => {
      const wrappedCreated = testEnv.wrap(myFunctions.onReportCreated);
      const wrappedWrite = testEnv.wrap(myFunctions.onReportWrite);

      const reportSnapshot = {
        data: () => ({
          artifactId,
          reporterId,
          reason: "CHILD_SAFETY",
          createdAt: { toMillis: () => 1000 },
        }),
        exists: true,
      };

      const writeChange = {
        before: { exists: false, data: () => null } as any,
        after: reportSnapshot as any,
      };

      // Execute concurrently using Promise.all
      await Promise.all([
        wrappedCreated(reportSnapshot as any, { params: { reportId }, eventId: "event_c1" }),
        wrappedWrite(writeChange as any, { params: { reportId }, eventId: "event_c2" }),
      ]);

      const artDoc = store.get(`artifacts/${artifactId}`);
      expect(artDoc.reportCount).toBe(1);
      expect(store.has(`idempotency_keys/report_op_${reportId}_CREATE`)).toBe(true);
    });

    it("4. Retrying either handler does not duplicate the creation effect", async () => {
      const wrappedWrite = testEnv.wrap(myFunctions.onReportWrite);

      const reportSnapshot = {
        data: () => ({
          artifactId,
          reporterId,
          reason: "HARASSMENT",
          createdAt: { toMillis: () => 1000 },
        }),
        exists: true,
      };

      const writeChange = {
        before: { exists: false, data: () => null } as any,
        after: reportSnapshot as any,
      };

      await wrappedWrite(writeChange as any, { params: { reportId }, eventId: "event_retry_1" });
      expect(store.get(`artifacts/${artifactId}`).reportCount).toBe(1);

      // Retry exact same handler with same or different eventId
      await wrappedWrite(writeChange as any, { params: { reportId }, eventId: "event_retry_1" });
      await wrappedWrite(writeChange as any, { params: { reportId }, eventId: "event_retry_2" });

      expect(store.get(`artifacts/${artifactId}`).reportCount).toBe(1);
    });

    it("5. A report update does not change reportCount", async () => {
      const wrappedWrite = testEnv.wrap(myFunctions.onReportWrite);

      // Set initial state with reportCount = 1
      store.set(`artifacts/${artifactId}`, { reportCount: 1, recommendationState: "ACTIVE" });

      const beforeDoc = {
        data: () => ({ artifactId, reporterId, reason: "SPAM" }),
        exists: true,
      };
      const afterDoc = {
        data: () => ({ artifactId, reporterId, reason: "HARASSMENT" }),
        exists: true,
      };

      await wrappedWrite(
        { before: beforeDoc as any, after: afterDoc as any },
        { params: { reportId }, eventId: "event_update_1" }
      );

      expect(store.get(`artifacts/${artifactId}`).reportCount).toBe(1);
    });

    it("6. A report deletion decrements the count exactly once", async () => {
      const wrappedWrite = testEnv.wrap(myFunctions.onReportWrite);

      store.set(`artifacts/${artifactId}`, { reportCount: 1, recommendationState: "ACTIVE" });
      store.set(`users/${reporterId}/private/reports/artifacts/${artifactId}`, { reason: "SPAM" });

      const beforeDoc = {
        data: () => ({ artifactId, reporterId, reason: "SPAM" }),
        exists: true,
      };

      await wrappedWrite(
        { before: beforeDoc as any, after: { exists: false, data: () => null } as any },
        { params: { reportId }, eventId: "event_delete_1" }
      );

      expect(store.get(`artifacts/${artifactId}`).reportCount).toBe(0);
      expect(store.has(`users/${reporterId}/private/reports/artifacts/${artifactId}`)).toBe(false);
    });

    it("7. Moderation queue and admin alert side effects are not duplicated", async () => {
      const wrappedCreated = testEnv.wrap(myFunctions.onReportCreated);
      const wrappedWrite = testEnv.wrap(myFunctions.onReportWrite);

      const reportSnapshot = {
        data: () => ({
          artifactId,
          reporterId,
          reason: "CHILD_SAFETY",
          createdAt: { toMillis: () => 1000 },
        }),
        exists: true,
      };

      const writeChange = {
        before: { exists: false, data: () => null } as any,
        after: reportSnapshot as any,
      };

      await wrappedCreated(reportSnapshot as any, { params: { reportId }, eventId: "e1" });
      await wrappedWrite(writeChange as any, { params: { reportId }, eventId: "e2" });

      const alertDoc = store.get(`admin_alerts/report_${reportId}`);
      expect(alertDoc).toBeDefined();
      expect(alertDoc.severity).toBe("CRITICAL");

      const queueDoc = store.get(`moderation_queue/${artifactId}`);
      expect(queueDoc).toBeDefined();
      expect(queueDoc.reportCount).toBe(1);
    });
  });

  describe("Phase 2 — Auth Deletion State-Machine Safety", () => {
    const uid = "user_auth_safety_test";

    it("1. A tombstone already in DELETED is never changed back to PENDING", async () => {
      const wrappedUserDeleted = testEnv.wrap(myFunctions.onUserDeleted);

      store.set(`deleted_users/${uid}`, {
        state: "DELETED",
        completedAt: { seconds: 100 },
      });

      await wrappedUserDeleted({ uid } as any);

      const tombstone = store.get(`deleted_users/${uid}`);
      expect(tombstone.state).toBe("DELETED");
      expect(tombstone.completedAt.seconds).toBe(100);
    });

    it("2. Two concurrent invocations cannot produce a final PENDING state after successful deletion", async () => {
      const wrappedUserDeleted = testEnv.wrap(myFunctions.onUserDeleted);

      await Promise.all([
        wrappedUserDeleted({ uid } as any),
        wrappedUserDeleted({ uid } as any),
      ]);

      const tombstone = store.get(`deleted_users/${uid}`);
      expect(tombstone.state).toBe("DELETED");
    });

    it("3. A delayed invocation that reaches initialization after deletion completes exits safely", async () => {
      const wrappedUserDeleted = testEnv.wrap(myFunctions.onUserDeleted);

      // Invocation 1 completes deletion
      await wrappedUserDeleted({ uid } as any);
      expect(store.get(`deleted_users/${uid}`).state).toBe("DELETED");

      // Delayed Invocation 2 reaches initialization
      const result = await wrappedUserDeleted({ uid } as any);
      expect(result).toBeNull();
      expect(store.get(`deleted_users/${uid}`).state).toBe("DELETED");
    });

    it("4. A failed cleanup can be retried without corrupting the tombstone", async () => {
      const wrappedUserDeleted = testEnv.wrap(myFunctions.onUserDeleted);

      // Interrupted state: tombstone stuck in PENDING
      store.set(`deleted_users/${uid}`, {
        state: "PENDING",
        startedAt: { seconds: 50 },
      });

      // Retried execution
      await wrappedUserDeleted({ uid } as any);

      const tombstone = store.get(`deleted_users/${uid}`);
      expect(tombstone.state).toBe("DELETED");
      expect(tombstone.completedAt).toBeDefined();
    });

    it("5. The exported Auth trigger remains in us-east1", () => {
      const trigger = (myFunctions.onUserDeleted as any).__trigger;
      expect(trigger).toBeDefined();
      expect(trigger.regions).toContain("us-east1");
    });
  });
});
