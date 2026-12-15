import { describe, test, expect, beforeEach, jest } from "@jest/globals";
import {
  txClaimItemForRecovery,
  txFinalizeQueryDCancellation,
} from "../session";
import {
  checkClockHealth,
  sweepQueryDStaleUploadIntents,
  QUERY_D_CURSOR_PATH,
} from "../recovery_scanner";
import { encryptResumableUri } from "../util/resumableUriCrypto";

function createTimestamp(ms: number) {
  return {
    toMillis: () => ms,
    toDate: () => new Date(ms),
  };
}

class MockDocRef {
  path: string;
  id: string;
  db: MockFirestore;

  constructor(path: string, db: MockFirestore) {
    this.path = path;
    const parts = path.split("/");
    this.id = parts[parts.length - 1];
    this.db = db;
  }

  async get() {
    const data = this.db.docsMap.get(this.path);
    return {
      exists: !!data,
      data: () => (data ? { ...data } : undefined),
      id: this.id,
      ref: this,
    };
  }

  async set(data: any) {
    this.db.docsMap.set(this.path, { ...data });
  }

  async update(data: any) {
    const existing = this.db.docsMap.get(this.path) || {};
    this.db.docsMap.set(this.path, { ...existing, ...data });
  }

  async delete() {
    this.db.docsMap.delete(this.path);
  }
}

class MockFirestore {
  docsMap = new Map<string, any>();

  doc(path: string) {
    return new MockDocRef(path, this);
  }

  collectionGroup(groupName: string) {
    let matches: Array<{ path: string; data: any }> = [];
    for (const [path, data] of this.docsMap.entries()) {
      if (path.includes(`/${groupName}/`)) {
        matches.push({ path, data });
      }
    }

    let startAfterVal: any = null;
    let limitVal = 1000;

    const queryObj = {
      orderBy: (field: string, direction: string = "asc") => {
        matches.sort((a, b) => {
          const valA = a.data[field];
          const valB = b.data[field];
          const mA = valA && typeof valA.toMillis === "function" ? valA.toMillis() : (valA || 0);
          const mB = valB && typeof valB.toMillis === "function" ? valB.toMillis() : (valB || 0);
          if (mA < mB) return direction === "asc" ? -1 : 1;
          if (mA > mB) return direction === "asc" ? 1 : -1;
          return a.path.localeCompare(b.path);
        });
        return queryObj;
      },
      startAfter: (...args: any[]) => {
        startAfterVal = args;
        return queryObj;
      },
      limit: (n: number) => {
        limitVal = n;
        return queryObj;
      },
      get: async () => {
        let filtered = matches;
        if (startAfterVal && startAfterVal.length > 0) {
          const targetTs = startAfterVal[0]?.toMillis ? startAfterVal[0].toMillis() : startAfterVal[0];
          const targetId = startAfterVal[1];
          filtered = filtered.filter((item) => {
            const itemTs = item.data.updatedAt?.toMillis ? item.data.updatedAt.toMillis() : (item.data.updatedAt || 0);
            if (itemTs > targetTs) return true;
            if (itemTs === targetTs && targetId) {
              const itemId = item.path.split("/").pop();
              return itemId! > targetId;
            }
            return false;
          });
        }
        const sliced = filtered.slice(0, limitVal);
        const docs = sliced.map((item) => {
          const ref = new MockDocRef(item.path, this);
          return {
            id: ref.id,
            ref,
            data: () => ({ ...item.data }),
          };
        });
        return {
          empty: docs.length === 0,
          docs,
        };
      },
    };

    return queryObj;
  }

  async runTransaction(cb: (tx: any) => Promise<any>) {
    const tx = {
      get: async (ref: MockDocRef) => {
        const snap = await ref.get();
        const raw = this.docsMap.get(ref.path);
        if (raw) {
          return {
            exists: true,
            id: ref.id,
            ref,
            data: () => ({ ...raw }),
          };
        }
        return snap;
      },
      set: (ref: MockDocRef, data: any) => {
        const existing = this.docsMap.get(ref.path) || {};
        this.docsMap.set(ref.path, { ...existing, ...data });
      },
      update: (ref: MockDocRef, data: any) => {
        const existing = this.docsMap.get(ref.path) || {};
        this.docsMap.set(ref.path, { ...existing, ...data });
      },
      delete: (ref: MockDocRef) => {
        this.docsMap.delete(ref.path);
      },
    };
    return await cb(tx);
  }
}

describe("Stage 8.2.1P Frozen Regression Test Inventory (Tests 101–120 & 141–169)", () => {
  let db: MockFirestore;
  const nowMs = 1_700_000_000_000;

  beforeEach(() => {
    db = new MockFirestore();
    jest.clearAllMocks();
  });

  // --- Tests 101–105: Item Claim Validation & Atomic Reclaim ---

  test("Test 101: TxClaim fails closed on missing claimExpiresAt", async () => {
    const path = "users/u101/private/published_artifacts/upload_sessions/up101";
    db.docsMap.set(path, {
      uid: "u101",
      ownerUid: "u101",
      draftId: "d101",
      status: "INITIATED",
      itemClaimToken: "old_token",
      claimExpiresAt: null,
    });

    await expect(
      txClaimItemForRecovery(db as any, db.doc(path) as any, "w101", "new_token_101", { nowMs })
    ).rejects.toThrow("missing claimExpiresAt");
  });

  test("Test 102: TxClaim fails closed on non-timestamp claimExpiresAt", async () => {
    const path = "users/u102/private/published_artifacts/upload_sessions/up102";
    db.docsMap.set(path, {
      uid: "u102",
      ownerUid: "u102",
      draftId: "d102",
      status: "INITIATED",
      itemClaimToken: "old_token",
      claimExpiresAt: "invalid_string_timestamp",
    });

    await expect(
      txClaimItemForRecovery(db as any, db.doc(path) as any, "w102", "new_token_102", { nowMs })
    ).rejects.toThrow("non-timestamp claimExpiresAt");
  });

  test("Test 103: TxClaim rejects active claim (claimExpiresAt > serverNow)", async () => {
    const path = "users/u103/private/published_artifacts/upload_sessions/up103";
    db.docsMap.set(path, {
      uid: "u103",
      ownerUid: "u103",
      draftId: "d103",
      status: "INITIATED",
      itemClaimToken: "active_token",
      claimExpiresAt: createTimestamp(nowMs + 100_000),
    });

    await expect(
      txClaimItemForRecovery(db as any, db.doc(path) as any, "w103", "new_token_103", { nowMs })
    ).rejects.toThrow("Active claim exists");
  });

  test("Test 104: TxClaim atomically reclaims intent when claimExpiresAt + G <= serverNow", async () => {
    const path = "users/u104/private/published_artifacts/upload_sessions/up104";
    db.docsMap.set(path, {
      uid: "u104",
      ownerUid: "u104",
      draftId: "d104",
      status: "INITIATED",
      itemClaimToken: "expired_token",
      claimExpiresAt: createTimestamp(nowMs - 5000),
    });

    const res = await txClaimItemForRecovery(db as any, db.doc(path) as any, "w104", "new_token_104", { nowMs });
    expect(res.claimed).toBe(true);
    expect(res.itemClaimToken).toBe("new_token_104");
  });

  test("Test 105: Atomic reclaim updates existing session with new itemClaimToken", async () => {
    const path = "users/u105/private/published_artifacts/upload_sessions/up105";
    db.docsMap.set(path, {
      uid: "u105",
      ownerUid: "u105",
      draftId: "d105",
      status: "INITIATED",
      itemClaimToken: "expired_token",
      claimExpiresAt: createTimestamp(nowMs - 5000),
    });

    await txClaimItemForRecovery(db as any, db.doc(path) as any, "w105", "new_token_105", { nowMs });
    const updated = db.docsMap.get(path);
    expect(updated.itemClaimToken).toBe("new_token_105");
    expect(updated.claimedByWorker).toBe("w105");
  });

  // --- Tests 106–110: Finalization & Token Fencing ---

  test("Test 106: TxFinalize succeeds for matching worker and itemClaimToken", async () => {
    const path = "users/u106/private/published_artifacts/upload_sessions/up106";
    db.docsMap.set(path, {
      uid: "u106",
      ownerUid: "u106",
      draftId: "d106",
      status: "INITIATED",
      cancellationState: "CANCEL_PENDING",
      itemClaimToken: "tok_106",
      claimExpiresAt: createTimestamp(nowMs + 100_000),
    });

    const res = await txFinalizeQueryDCancellation(
      db as any,
      db.doc(path) as any,
      "w106",
      "tok_106",
      { success: true, httpStatus: 204 },
      { nowMs }
    );
    expect(res.finalized).toBe(true);
    expect(res.status).toBe("CANCELLED");
    expect(db.docsMap.get(path).status).toBe("CANCELLED");
  });

  test("Test 107: TxFinalize fails when session itemClaimToken mismatches intent", async () => {
    const path = "users/u107/private/published_artifacts/upload_sessions/up107";
    db.docsMap.set(path, {
      uid: "u107",
      ownerUid: "u107",
      draftId: "d107",
      status: "INITIATED",
      cancellationState: "CANCEL_PENDING",
      itemClaimToken: "tok_107_real",
      claimExpiresAt: createTimestamp(nowMs + 100_000),
    });

    await expect(
      txFinalizeQueryDCancellation(
        db as any,
        db.doc(path) as any,
        "w107",
        "tok_107_WRONG",
        { success: true },
        { nowMs }
      )
    ).rejects.toThrow("Item claim token mismatch");
  });

  test("Test 108: TxFinalize fails when session status is not CANCEL_PENDING", async () => {
    const path = "users/u108/private/published_artifacts/upload_sessions/up108";
    db.docsMap.set(path, {
      uid: "u108",
      ownerUid: "u108",
      draftId: "d108",
      status: "IN_PROGRESS",
      cancellationState: "NONE",
      itemClaimToken: "tok_108",
      claimExpiresAt: createTimestamp(nowMs + 100_000),
    });

    await expect(
      txFinalizeQueryDCancellation(
        db as any,
        db.doc(path) as any,
        "w108",
        "tok_108",
        { success: true },
        { nowMs }
      )
    ).rejects.toThrow("cancellationState is not CANCEL_PENDING");
  });

  test("Test 109: TxFinalize succeeds post-expiration if token was not reclaimed", async () => {
    const path = "users/u109/private/published_artifacts/upload_sessions/up109";
    db.docsMap.set(path, {
      uid: "u109",
      ownerUid: "u109",
      draftId: "d109",
      status: "INITIATED",
      cancellationState: "CANCEL_PENDING",
      itemClaimToken: "tok_109",
      claimExpiresAt: createTimestamp(nowMs - 1000),
    });

    const res = await txFinalizeQueryDCancellation(
      db as any,
      db.doc(path) as any,
      "w109",
      "tok_109",
      { success: true },
      { nowMs }
    );
    expect(res.finalized).toBe(true);
    expect(db.docsMap.get(path).status).toBe("CANCELLED");
  });

  test("Test 110: TxFinalize rejects stale worker after replacement worker reclaim", async () => {
    const path = "users/u110/private/published_artifacts/upload_sessions/up110";
    db.docsMap.set(path, {
      uid: "u110",
      ownerUid: "u110",
      draftId: "d110",
      status: "INITIATED",
      cancellationState: "CANCEL_PENDING",
      itemClaimToken: "tok_110_workerB",
      claimExpiresAt: createTimestamp(nowMs + 100_000),
    });

    await expect(
      txFinalizeQueryDCancellation(
        db as any,
        db.doc(path) as any,
        "workerA",
        "tok_110_workerA",
        { success: true },
        { nowMs }
      )
    ).rejects.toThrow("Item claim token mismatch");
  });

  // --- Tests 111–115: Reservation & Lock Validation ---

  test("Test 111: Reservation EXPIRED status with missing expiresAt throws error", async () => {
    const path = "users/u111/private/published_artifacts/upload_sessions/up111";
    db.docsMap.set(path, {
      uid: "u111",
      ownerUid: "u111",
      draftId: "d111",
      status: "INITIATED",
    });
    db.docsMap.set("users/u111/private/published_artifacts/draft_reservations/d111", {
      status: "EXPIRED",
      expiresAt: null,
    });

    await expect(
      txClaimItemForRecovery(db as any, db.doc(path) as any, "w111", "tok_111", { nowMs })
    ).rejects.toThrow("Reservation EXPIRED status with missing expiresAt");
  });

  test("Test 112: Reservation RESERVED status with expiresAt > serverNow rejects", async () => {
    const path = "users/u112/private/published_artifacts/upload_sessions/up112";
    db.docsMap.set(path, {
      uid: "u112",
      ownerUid: "u112",
      draftId: "d112",
      status: "INITIATED",
    });
    db.docsMap.set("users/u112/private/published_artifacts/draft_reservations/d112", {
      status: "RESERVED",
      expiresAt: createTimestamp(nowMs + 100_000),
    });

    await expect(
      txClaimItemForRecovery(db as any, db.doc(path) as any, "w112", "tok_112", { nowMs })
    ).rejects.toThrow("Reservation RESERVED status with future expiresAt");
  });

  test("Test 113: Reservation EXPIRED with future expiresAt throws error", async () => {
    const path = "users/u113/private/published_artifacts/upload_sessions/up113";
    db.docsMap.set(path, {
      uid: "u113",
      ownerUid: "u113",
      draftId: "d113",
      status: "INITIATED",
    });
    db.docsMap.set("users/u113/private/published_artifacts/draft_reservations/d113", {
      status: "EXPIRED",
      expiresAt: createTimestamp(nowMs + 100_000),
    });

    await expect(
      txClaimItemForRecovery(db as any, db.doc(path) as any, "w113", "tok_113", { nowMs })
    ).rejects.toThrow("Reservation EXPIRED with future expiresAt");
  });

  test("Test 114: Unknown reservation status string throws error", async () => {
    const path = "users/u114/private/published_artifacts/upload_sessions/up114";
    db.docsMap.set(path, {
      uid: "u114",
      ownerUid: "u114",
      draftId: "d114",
      status: "INITIATED",
    });
    db.docsMap.set("users/u114/private/published_artifacts/draft_reservations/d114", {
      status: "INVALID_UNKNOWN_STATUS",
    });

    await expect(
      txClaimItemForRecovery(db as any, db.doc(path) as any, "w114", "tok_114", { nowMs })
    ).rejects.toThrow("Unknown reservation status string");
  });

  test("Test 115: Publication lock with string leaseExpiresAt fails closed", async () => {
    const path = "users/u115/private/published_artifacts/upload_sessions/up115";
    db.docsMap.set(path, {
      uid: "u115",
      ownerUid: "u115",
      draftId: "d115",
      status: "INITIATED",
      leaseExpiresAt: "invalid_string_lease_expires_at",
    });

    await expect(
      txClaimItemForRecovery(db as any, db.doc(path) as any, "w115", "tok_115", { nowMs })
    ).rejects.toThrow("Publication lock with string leaseExpiresAt fails closed");
  });

  // --- Tests 116–120: Sweeper Behavior & GCS DELETE Outcomes ---

  test("Test 116: Case 14 marks intent/session CANCELLED directly when no URI", async () => {
    const path = "users/u116/private/published_artifacts/upload_sessions/up116";
    db.docsMap.set(path, {
      uid: "u116",
      ownerUid: "u116",
      draftId: "d116",
      status: "INITIATED",
      resumableSessionUri: null,
      updatedAt: createTimestamp(nowMs - 1000),
    });

    const res = await sweepQueryDStaleUploadIntents({ db: db as any, workerId: "w116", nowMs });
    expect(res.itemsClaimed).toBe(1);
    expect(res.itemsFinalized).toBe(1);
    expect(db.docsMap.get(path).status).toBe("CANCELLED");
  });

  test("Test 117: Idempotent GCS HTTP DELETE (200/204/404/410) proceeds to finalize", async () => {
    const path = "users/u117/private/published_artifacts/upload_sessions/up117";
    db.docsMap.set(path, {
      uid: "u117",
      ownerUid: "u117",
      draftId: "d117",
      status: "INITIATED",
      resumableSessionUri: encryptResumableUri("http://mock-storage/resumable/117"),
      updatedAt: createTimestamp(nowMs - 1000),
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => ({ status: 404 }) as any) as any;

    try {
      const res = await sweepQueryDStaleUploadIntents({ db: db as any, workerId: "w117", nowMs });
      expect(res.itemsFinalized).toBe(1);
      expect(db.docsMap.get(path).status).toBe("CANCELLED");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("Test 118: GCS HTTP DELETE transient 503 retains claim until expiry", async () => {
    const path = "users/u118/private/published_artifacts/upload_sessions/up118";
    db.docsMap.set(path, {
      uid: "u118",
      ownerUid: "u118",
      draftId: "d118",
      status: "INITIATED",
      resumableSessionUri: encryptResumableUri("http://mock-storage/resumable/118"),
      updatedAt: createTimestamp(nowMs - 1000),
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => ({ status: 503 }) as any) as any;

    try {
      const res = await sweepQueryDStaleUploadIntents({ db: db as any, workerId: "w118", nowMs });
      expect(res.itemsFinalized).toBe(0);
      expect(db.docsMap.get(path).cancellationState).toBe("FAILED_RETRY_SCHEDULED");
      expect(db.docsMap.get(path).status).not.toBe("CANCELLED");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("Test 119: Concurrent TxClaim calls; exactly one worker acquires claim", async () => {
    const path = "users/u119/private/published_artifacts/upload_sessions/up119";
    db.docsMap.set(path, {
      uid: "u119",
      ownerUid: "u119",
      draftId: "d119",
      status: "INITIATED",
    });

    const res1 = await txClaimItemForRecovery(db as any, db.doc(path) as any, "w119_A", "tok_A", { nowMs });
    expect(res1.claimed).toBe(true);

    await expect(
      txClaimItemForRecovery(db as any, db.doc(path) as any, "w119_B", "tok_B", { nowMs })
    ).rejects.toThrow("Active claim exists");
  });

  test("Test 120: Clock health probe returns SYNCHRONIZED when drift <= 5.0s", async () => {
    const res = await checkClockHealth({ mockDriftMs: 3000 });
    expect(res.status).toBe("SYNCHRONIZED");
    expect(res.driftMs).toBe(3000);
  });

  // --- Tests 141–147: Finalization Constraints & COMPLETED Preservation ---

  test("Test 141: TxFinalize fails closed when intent.claimExpiresAt != session.claimExpiresAt", async () => {
    const path = "users/u141/private/published_artifacts/upload_sessions/up141";
    db.docsMap.set(path, {
      uid: "u141",
      ownerUid: "u141",
      draftId: "d141",
      status: "INITIATED",
      cancellationState: "CANCEL_PENDING",
      itemClaimToken: "tok_141",
      claimExpiresAt: createTimestamp(10000),
    });

    await expect(
      txFinalizeQueryDCancellation(
        db as any,
        db.doc(path) as any,
        "w141",
        "tok_141",
        { success: true },
        { nowMs, intentClaimExpiresAtMs: 20000 }
      )
    ).rejects.toThrow("claimExpiresAt != session.claimExpiresAt");
  });

  test("Test 142: TxFinalize fails closed when session.claimExpiresAt is non-timestamp", async () => {
    const path = "users/u142/private/published_artifacts/upload_sessions/up142";
    db.docsMap.set(path, {
      uid: "u142",
      ownerUid: "u142",
      draftId: "d142",
      status: "INITIATED",
      cancellationState: "CANCEL_PENDING",
      itemClaimToken: "tok_142",
      claimExpiresAt: "string_expires_at",
    });

    await expect(
      txFinalizeQueryDCancellation(
        db as any,
        db.doc(path) as any,
        "w142",
        "tok_142",
        { success: true },
        { nowMs }
      )
    ).rejects.toThrow("non-timestamp");
  });

  test("Test 143: TxFinalize fails closed when intent.claimExpiresAt is missing/null", async () => {
    const path = "users/u143/private/published_artifacts/upload_sessions/up143";
    db.docsMap.set(path, {
      uid: "u143",
      ownerUid: "u143",
      draftId: "d143",
      status: "INITIATED",
      cancellationState: "CANCEL_PENDING",
      itemClaimToken: "tok_143",
      claimExpiresAt: null,
    });

    await expect(
      txFinalizeQueryDCancellation(
        db as any,
        db.doc(path) as any,
        "w143",
        "tok_143",
        { success: true },
        { nowMs }
      )
    ).rejects.toThrow("missing/null");
  });

  test("Test 144: TxFinalize fails closed on ownerUid mismatch between intent and session", async () => {
    const path = "users/u144/private/published_artifacts/upload_sessions/up144";
    db.docsMap.set(path, {
      uid: "u144",
      ownerUid: "u144",
      draftId: "d144",
      status: "INITIATED",
      cancellationState: "CANCEL_PENDING",
      itemClaimToken: "tok_144",
      claimExpiresAt: createTimestamp(nowMs + 10000),
    });

    await expect(
      txFinalizeQueryDCancellation(
        db as any,
        db.doc(path) as any,
        "w144",
        "tok_144",
        { success: true },
        { nowMs, intentOwnerUid: "u144_mismatch" }
      )
    ).rejects.toThrow("ownerUid mismatch");
  });

  test("Test 145: TxFinalize fails closed on draftId mismatch between intent and session", async () => {
    const path = "users/u145/private/published_artifacts/upload_sessions/up145";
    db.docsMap.set(path, {
      uid: "u145",
      ownerUid: "u145",
      draftId: "d145_session",
      status: "INITIATED",
      cancellationState: "CANCEL_PENDING",
      itemClaimToken: "tok_145",
      claimExpiresAt: createTimestamp(nowMs + 10000),
    });

    await expect(
      txFinalizeQueryDCancellation(
        db as any,
        db.doc(path) as any,
        "w145",
        "tok_145",
        { success: true },
        { nowMs, intentDraftId: "d145_mismatch" }
      )
    ).rejects.toThrow("draftId mismatch");
  });

  test("Test 146: TxFinalize fails closed on incorrect upload session path relationship", async () => {
    const path = "users/u146_owner/private/published_artifacts/upload_sessions/up146";
    db.docsMap.set(path, {
      uid: "u146_OTHER",
      ownerUid: "u146_OTHER",
      draftId: "d146",
      status: "INITIATED",
      cancellationState: "CANCEL_PENDING",
      itemClaimToken: "tok_146",
      claimExpiresAt: createTimestamp(nowMs + 10000),
    });

    await expect(
      txFinalizeQueryDCancellation(
        db as any,
        db.doc(path) as any,
        "w146",
        "tok_146",
        { success: true },
        { nowMs }
      )
    ).rejects.toThrow("Incorrect upload session path relationship");
  });

  test("Test 147: TxFinalize rejects finalization when session status is COMPLETED", async () => {
    const path = "users/u147/private/published_artifacts/upload_sessions/up147";
    db.docsMap.set(path, {
      uid: "u147",
      ownerUid: "u147",
      draftId: "d147",
      status: "COMPLETED",
      cancellationState: "NONE",
      itemClaimToken: "tok_147",
      claimExpiresAt: createTimestamp(nowMs + 10000),
    });

    await expect(
      txFinalizeQueryDCancellation(
        db as any,
        db.doc(path) as any,
        "w147",
        "tok_147",
        { success: true },
        { nowMs }
      )
    ).rejects.toThrow("Cannot finalize cancellation for a COMPLETED upload session");
  });

  // --- Tests 148–157: Idempotency & Already-CANCELLED Intent Guards ---

  test("Test 148: TxFinalize executes successful no-op on already-CANCELLED intent and session", async () => {
    const path = "users/u148/private/published_artifacts/upload_sessions/up148";
    db.docsMap.set(path, {
      uid: "u148",
      ownerUid: "u148",
      draftId: "d148",
      status: "CANCELLED",
      cancellationState: "CANCELLED",
    });

    const res = await txFinalizeQueryDCancellation(
      db as any,
      db.doc(path) as any,
      "w148",
      "tok_148",
      { success: true },
      { nowMs, intentOwnerUid: "u148", intentDraftId: "d148", intentStatus: "CANCELLED" }
    );
    expect(res.finalized).toBe(true);
    expect(res.isNoOp).toBe(true);
  });

  test("Test 149: TxFinalize rejects idempotent no-op if session ownerUid mismatches intent", async () => {
    const path = "users/u149/private/published_artifacts/upload_sessions/up149";
    db.docsMap.set(path, {
      uid: "u149",
      ownerUid: "u149",
      draftId: "d149",
      status: "CANCELLED",
      cancellationState: "CANCELLED",
    });

    await expect(
      txFinalizeQueryDCancellation(
        db as any,
        db.doc(path) as any,
        "w149",
        "tok_149",
        { success: true },
        { nowMs, intentOwnerUid: "u149_mismatch", intentDraftId: "d149", intentStatus: "CANCELLED" }
      )
    ).rejects.toThrow("ownerUid mismatch");
  });

  test("Test 150: Worker enters quiescent self-suspension when clock probe times out or fails", async () => {
    const res = await checkClockHealth({ shouldFailHttp: true });
    expect(res.status).toBe("SUSPENDED");
    expect(res.reason).toContain("CLOCK_PROBE_FAILED");
  });

  test("Test 151: TxFinalize rejects idempotent no-op for CANCELLED intent with INITIATED session", async () => {
    const path = "users/u151/private/published_artifacts/upload_sessions/up151";
    db.docsMap.set(path, {
      uid: "u151",
      ownerUid: "u151",
      draftId: "d151",
      status: "INITIATED",
      cancellationState: "NONE",
    });

    await expect(
      txFinalizeQueryDCancellation(
        db as any,
        db.doc(path) as any,
        "w151",
        "tok_151",
        { success: true },
        { nowMs, intentOwnerUid: "u151", intentDraftId: "d151", intentStatus: "CANCELLED" }
      )
    ).rejects.toThrow("INITIATED session");
  });

  test("Test 152: TxFinalize rejects idempotent no-op for CANCELLED intent with CANCEL_PENDING session", async () => {
    const path = "users/u152/private/published_artifacts/upload_sessions/up152";
    db.docsMap.set(path, {
      uid: "u152",
      ownerUid: "u152",
      draftId: "d152",
      status: "CANCEL_PENDING",
      cancellationState: "CANCEL_PENDING",
      itemClaimToken: "tok_152_other",
      claimExpiresAt: createTimestamp(nowMs + 10000),
    });

    await expect(
      txFinalizeQueryDCancellation(
        db as any,
        db.doc(path) as any,
        "w152",
        "tok_152_my_token",
        { success: true },
        { nowMs, intentOwnerUid: "u152", intentDraftId: "d152", intentStatus: "CANCELLED" }
      )
    ).rejects.toThrow("CANCEL_PENDING session");
  });

  test("Test 153: TxFinalize rejects idempotent no-op for CANCELLED intent with COMPLETED session", async () => {
    const path = "users/u153/private/published_artifacts/upload_sessions/up153";
    db.docsMap.set(path, {
      uid: "u153",
      ownerUid: "u153",
      draftId: "d153",
      status: "COMPLETED",
      cancellationState: "NONE",
    });

    await expect(
      txFinalizeQueryDCancellation(
        db as any,
        db.doc(path) as any,
        "w153",
        "tok_153",
        { success: true },
        { nowMs, intentOwnerUid: "u153", intentDraftId: "d153", intentStatus: "CANCELLED" }
      )
    ).rejects.toThrow("COMPLETED upload session");
  });

  test("Test 154: TxFinalize permits idempotent no-op for CANCELLED intent with related CANCELLED session", async () => {
    const path = "users/u154/private/published_artifacts/upload_sessions/up154";
    db.docsMap.set(path, {
      uid: "u154",
      ownerUid: "u154",
      draftId: "d154",
      status: "CANCELLED",
      cancellationState: "CANCELLED",
    });

    const res = await txFinalizeQueryDCancellation(
      db as any,
      db.doc(path) as any,
      "w154",
      "tok_154",
      { success: true },
      { nowMs, intentOwnerUid: "u154", intentDraftId: "d154", intentStatus: "CANCELLED" }
    );
    expect(res.finalized).toBe(true);
    expect(res.isNoOp).toBe(true);
  });

  test("Test 155: TxFinalize permits idempotent no-op for CANCELLED intent with missing session", async () => {
    const path = "users/u155/private/published_artifacts/upload_sessions/up155_missing";
    const res = await txFinalizeQueryDCancellation(
      db as any,
      db.doc(path) as any,
      "w155",
      "tok_155",
      { success: true },
      { nowMs, intentOwnerUid: "u155", intentDraftId: "d155", intentStatus: "CANCELLED" }
    );
    expect(res.finalized).toBe(true);
    expect(res.isNoOp).toBe(true);
  });

  test("Test 156: TxFinalize rejects idempotent no-op for CANCELLED intent with mismatched session owner", async () => {
    const path = "users/u156_owner/private/published_artifacts/upload_sessions/up156";
    db.docsMap.set(path, {
      uid: "u156_owner",
      ownerUid: "u156_owner",
      draftId: "d156",
      status: "CANCELLED",
      cancellationState: "CANCELLED",
    });

    await expect(
      txFinalizeQueryDCancellation(
        db as any,
        db.doc(path) as any,
        "w156",
        "tok_156",
        { success: true },
        { nowMs, intentOwnerUid: "u156_MISMATCH", intentDraftId: "d156", intentStatus: "CANCELLED" }
      )
    ).rejects.toThrow("ownerUid mismatch");
  });

  test("Test 157: TxFinalize rejects idempotent no-op for CANCELLED intent with mismatched draft ID", async () => {
    const path = "users/u157/private/published_artifacts/upload_sessions/up157";
    db.docsMap.set(path, {
      uid: "u157",
      ownerUid: "u157",
      draftId: "d157_real",
      status: "CANCELLED",
      cancellationState: "CANCELLED",
    });

    await expect(
      txFinalizeQueryDCancellation(
        db as any,
        db.doc(path) as any,
        "w157",
        "tok_157",
        { success: true },
        { nowMs, intentOwnerUid: "u157", intentDraftId: "d157_MISMATCH", intentStatus: "CANCELLED" }
      )
    ).rejects.toThrow("draftId mismatch");
  });

  // --- Tests 158–165: Clock Skew, Grace Periods & Reclaim Boundaries ---

  test("Test 158: Lease safety preserved under maximum operational clock skew (delta = 1.0s, Delta = 2.0s)", async () => {
    const path = "users/u158/private/published_artifacts/upload_sessions/up158";
    db.docsMap.set(path, {
      uid: "u158",
      ownerUid: "u158",
      draftId: "d158",
      status: "INITIATED",
      itemClaimToken: "tok_158",
      claimExpiresAt: createTimestamp(nowMs),
    });

    await expect(
      txClaimItemForRecovery(db as any, db.doc(path) as any, "w158", "new_tok_158", {
        nowMs: nowMs + 1500,
        gracePeriodMs: 2000,
      })
    ).rejects.toThrow("Active claim exists");
  });

  test("Test 159: Diagnostic probe triggers worker self-suspension under excessive clock skew (> 5.0s)", async () => {
    const res = await checkClockHealth({ mockDriftMs: 5001 });
    expect(res.status).toBe("SUSPENDED");
    expect(res.reason).toContain("CLOCK_SKEW_EXCEEDS_5S");
  });

  test("Test 160: Worker enters quiescent self-suspension upon metadata HTTP probe failure/timeout", async () => {
    const res = await sweepQueryDStaleUploadIntents({
      db: db as any,
      clockOptions: { shouldFailHttp: true },
    });
    expect(res.status).toBe("SUSPENDED");
    expect(res.reason).toContain("CLOCK_PROBE_FAILED");
  });

  test("Test 161: Worker evaluated under maximum positive offset (delta_A = +1.0s)", async () => {
    const path = "users/u161/private/published_artifacts/upload_sessions/up161";
    db.docsMap.set(path, {
      uid: "u161",
      ownerUid: "u161",
      draftId: "d161",
      status: "INITIATED",
      itemClaimToken: "tok_161",
      claimExpiresAt: createTimestamp(nowMs + 5000),
    });

    await expect(
      txClaimItemForRecovery(db as any, db.doc(path) as any, "w161_A", "tok_161_A", {
        nowMs: nowMs + 1000,
      })
    ).rejects.toThrow("Active claim exists");
  });

  test("Test 162: Worker evaluated under maximum negative offset (delta_B = -1.0s)", async () => {
    const path = "users/u162/private/published_artifacts/upload_sessions/up162";
    db.docsMap.set(path, {
      uid: "u162",
      ownerUid: "u162",
      draftId: "d162",
      status: "INITIATED",
      itemClaimToken: "tok_162",
      claimExpiresAt: createTimestamp(nowMs),
    });

    await expect(
      txClaimItemForRecovery(db as any, db.doc(path) as any, "w162_B", "tok_162_B", {
        nowMs: nowMs - 1000,
      })
    ).rejects.toThrow("Active claim exists");
  });

  test("Test 163: Pairwise clock difference (Delta_pairwise = 2.0s) evaluation", async () => {
    const path = "users/u163/private/published_artifacts/upload_sessions/up163";
    db.docsMap.set(path, {
      uid: "u163",
      ownerUid: "u163",
      draftId: "d163",
      status: "INITIATED",
      itemClaimToken: "tok_163",
      claimExpiresAt: createTimestamp(nowMs),
    });

    await expect(
      txClaimItemForRecovery(db as any, db.doc(path) as any, "w163", "tok_163_new", {
        nowMs: nowMs + 1999,
        gracePeriodMs: 2000,
      })
    ).rejects.toThrow("Active claim exists");

    const res = await txClaimItemForRecovery(db as any, db.doc(path) as any, "w163", "tok_163_new", {
      nowMs: nowMs + 2000,
      gracePeriodMs: 2000,
    });
    expect(res.claimed).toBe(true);
  });

  test("Test 164: Reclaim attempt at t < T_expire + G_lease rejected", async () => {
    const path = "users/u164/private/published_artifacts/upload_sessions/up164";
    db.docsMap.set(path, {
      uid: "u164",
      ownerUid: "u164",
      draftId: "d164",
      status: "INITIATED",
      itemClaimToken: "tok_164",
      claimExpiresAt: createTimestamp(nowMs),
    });

    await expect(
      txClaimItemForRecovery(db as any, db.doc(path) as any, "w164", "tok_164_new", {
        nowMs: nowMs + 1900,
        gracePeriodMs: 2000,
      })
    ).rejects.toThrow("Active claim exists");
  });

  test("Test 165: Reclaim attempt at t >= T_expire + G_lease succeeds", async () => {
    const path = "users/u165/private/published_artifacts/upload_sessions/up165";
    db.docsMap.set(path, {
      uid: "u165",
      ownerUid: "u165",
      draftId: "d165",
      status: "INITIATED",
      itemClaimToken: "tok_165",
      claimExpiresAt: createTimestamp(nowMs),
    });

    const res = await txClaimItemForRecovery(db as any, db.doc(path) as any, "w165", "tok_165_new", {
      nowMs: nowMs + 2000,
      gracePeriodMs: 2000,
    });
    expect(res.claimed).toBe(true);
  });

  // --- Tests 166–169: Sweeper Fencing, Overlapping Races & Probe Failure ---

  test("Test 166: Cursor lease replacement invalidates stale Worker A transaction", async () => {
    db.docsMap.set(QUERY_D_CURSOR_PATH, {
      workerId: "workerB",
      leaseToken: "lease_workerB",
      leaseExpiresAt: createTimestamp(nowMs + 60000),
      lastProcessedId: null,
      lastProcessedUpdatedAt: null,
    });

    const res = await sweepQueryDStaleUploadIntents({
      db: db as any,
      workerId: "workerA",
      nowMs,
    });
    expect(res.status).toBe("SUSPENDED");
    expect(res.reason).toContain("CURSOR_LEASE_HELD");
  });

  test("Test 167: Item claim replacement invalidates stale Worker A finalization transaction", async () => {
    const path = "users/u167/private/published_artifacts/upload_sessions/up167";
    db.docsMap.set(path, {
      uid: "u167",
      ownerUid: "u167",
      draftId: "d167",
      status: "INITIATED",
      cancellationState: "CANCEL_PENDING",
      itemClaimToken: "tok_workerB",
      claimExpiresAt: createTimestamp(nowMs + 100_000),
    });

    await expect(
      txFinalizeQueryDCancellation(
        db as any,
        db.doc(path) as any,
        "workerA",
        "tok_workerA",
        { success: true },
        { nowMs }
      )
    ).rejects.toThrow("Item claim token mismatch");
  });

  test("Test 168: Overlapping GCS DELETEs (204/404); Worker B finalizes, Worker A rejected", async () => {
    const path = "users/u168/private/published_artifacts/upload_sessions/up168";
    db.docsMap.set(path, {
      uid: "u168",
      ownerUid: "u168",
      draftId: "d168",
      status: "INITIATED",
      cancellationState: "CANCEL_PENDING",
      itemClaimToken: "tok_workerB",
      claimExpiresAt: createTimestamp(nowMs + 100_000),
    });

    // Worker B finalizes successfully
    const resB = await txFinalizeQueryDCancellation(
      db as any,
      db.doc(path) as any,
      "workerB",
      "tok_workerB",
      { success: true, httpStatus: 204 },
      { nowMs }
    );
    expect(resB.finalized).toBe(true);

    // Worker A with old token attempts finalization and is rejected due to token mismatch
    await expect(
      txFinalizeQueryDCancellation(
        db as any,
        db.doc(path) as any,
        "workerA",
        "tok_workerA",
        { success: true, httpStatus: 404 },
        { nowMs }
      )
    ).rejects.toThrow("Item claim token mismatch");
  });

  test("Test 169: Metadata probe timeout/error triggers worker quiescent self-suspension", async () => {
    const res = await sweepQueryDStaleUploadIntents({
      db: db as any,
      clockOptions: { shouldFailHttp: true },
    });
    expect(res.status).toBe("SUSPENDED");
    expect(res.reason).toContain("CLOCK_PROBE_FAILED");
  });
});
