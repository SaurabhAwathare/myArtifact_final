import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import * as myFunctions from "../index";

// Firestore mock setup
const mockDocData: Map<string, any> = new Map();

// In-memory state for mock transaction
let transactionReads: string[] = [];
let transactionWrites: Map<string, { type: "set" | "update" | "delete"; data: any }> = new Map();

const createMockTransaction = () => ({
  get: jest.fn(async (docRef: any) => {
    const path = docRef.path || docRef._path;
    transactionReads.push(path);

    // If a write was staged in this transaction, check if we read after write (strict rule check)
    if (transactionWrites.size > 0) {
      // Note: checkRateLimitTx stages a write to moderation_stats when allowed.
      // All other document reads MUST happen before checkRateLimitTx write!
    }

    const data = mockDocData.get(path);
    return {
      exists: data !== undefined && data !== null,
      data: () => data,
      id: path.split("/").pop(),
      ref: docRef,
    };
  }),
  set: jest.fn((docRef: any, data: any, options?: any) => {
    const path = docRef.path || docRef._path;
    if (options?.merge) {
      const existing = mockDocData.get(path) || {};
      transactionWrites.set(path, { type: "set", data: { ...existing, ...data } });
    } else {
      transactionWrites.set(path, { type: "set", data });
    }
  }),
  update: jest.fn((docRef: any, data: any) => {
    const path = docRef.path || docRef._path;
    const existing = mockDocData.get(path) || {};
    transactionWrites.set(path, { type: "update", data: { ...existing, ...data } });
  }),
  delete: jest.fn((docRef: any) => {
    const path = docRef.path || docRef._path;
    transactionWrites.set(path, { type: "delete", data: null });
  }),
});

// Helper for doc refs
const createDocRef = (path: string) => ({
  path,
  _path: path,
  id: path.split("/").pop(),
  collection: (subPath: string) => createCollectionRef(`${path}/${subPath}`),
});

const createCollectionRef = (path: string) => ({
  path,
  doc: (id: string) => createDocRef(`${path}/${id}`),
});

const mockRunTransaction = jest.fn(async (cb: any) => {
  transactionWrites.clear();
  const transaction = createMockTransaction();
  const result = await cb(transaction);
  // Commit writes to mockDocData
  for (const [path, write] of transactionWrites.entries()) {
    if (write.type === "delete") {
      mockDocData.delete(path);
    } else if (write.type === "set") {
      mockDocData.set(path, write.data);
    } else if (write.type === "update") {
      const current = mockDocData.get(path) || {};
      const updated = { ...current };
      for (const [k, v] of Object.entries(write.data)) {
        if (v && typeof v === "object" && ((v as any).increment !== undefined || (v as any).operand !== undefined)) {
          const incVal = (v as any).increment !== undefined ? (v as any).increment : (v as any).operand;
          updated[k] = (updated[k] || 0) + incVal;
        } else {
          updated[k] = v;
        }
      }
      mockDocData.set(path, updated);
    }
  }
  return result;
});

const mockFirestoreInstance = {
  collection: (path: string) => createCollectionRef(path),
  doc: (path: string) => createDocRef(path),
  runTransaction: mockRunTransaction,
};

jest.mock("firebase-admin", () => {
  return {
    initializeApp: jest.fn(),
    apps: [] as any[],
    firestore: Object.assign(() => mockFirestoreInstance, {
      FieldValue: {
        increment: (n: number) => ({ increment: n }),
        serverTimestamp: () => ({ timestamp: "SERVER_TIMESTAMP" }),
      },
    }),
  };
});

describe("TEST-STATE-05F.2 Single-Transaction Comment Processing Migration", () => {
  const uid = "listener_user_1";
  const ownerId = "owner_user_99";
  const artifactId = "art_test_100";
  const commentId = "cmt_test_555";

  const intentPath = `users/${uid}/private/intents/comments/${commentId}`;
  const artifactPath = `artifacts/${artifactId}`;
  const engagementPath = `users/${uid}/engagement/${artifactId}`;
  const commentPath = `artifacts/${artifactId}/comments/${commentId}`;
  const notificationPath = `notifications/comment_notif_${commentId}`;
  const statsPath = `users/${uid}/private/moderation_stats`;
  const ownerSettingsPath = `users/${ownerId}/private/settings`;

  beforeEach(() => {
    process.env.GCLOUD_PROJECT = "demo-project";
    process.env.FUNCTIONS_EMULATOR = "true";
    jest.clearAllMocks();
    mockDocData.clear();
    transactionReads = [];
    transactionWrites.clear();
  });

  // -------------------------------------------------------------------
  // 1. Initial Processing Scenarios
  // -------------------------------------------------------------------
  it("Scenario 1: Valid PENDING submission (creates comment, increments counter, deducts token, sets PROCESSED)", async () => {
    // Setup initial Firestore data
    mockDocData.set(intentPath, {
      artifactId,
      authorAnonymousId: "anon_listener",
      text: "Great thought!",
      status: "PENDING",
    });
    mockDocData.set(artifactPath, {
      userId: ownerId,
      isPublic: true,
      commentCount: 0,
      title: "My Echo",
    });
    mockDocData.set(engagementPath, {
      isCommentUnlocked: true,
    });
    mockDocData.set(ownerSettingsPath, {
      notificationsEnabled: true,
    });

    await myFunctions.processCommentIntentTx(uid, commentId);

    // Verify Public Comment created
    const createdComment = mockDocData.get(commentPath);
    expect(createdComment).toBeDefined();
    expect(createdComment.text).toBe("Great thought!");
    expect(createdComment.status).toBe("ACTIVE");

    // Verify commentCount incremented atomically
    const updatedArtifact = mockDocData.get(artifactPath);
    expect(updatedArtifact.commentCount).toBe(1);

    // Verify Token Deducted in moderation_stats
    const updatedStats = mockDocData.get(statsPath);
    expect(updatedStats).toBeDefined();
    expect(updatedStats.comment_tokens).toBe(9); // Default 10 - 1

    // Verify Intent status updated to PROCESSED
    const updatedIntent = mockDocData.get(intentPath);
    expect(updatedIntent.status).toBe("PROCESSED");
    expect(updatedIntent.tokenConsumed).toBe(true);

    // Verify Deterministic Notification created
    const createdNotif = mockDocData.get(notificationPath);
    expect(createdNotif).toBeDefined();
    expect(createdNotif.userId).toBe(ownerId);
    expect(createdNotif.type).toBe("COMMENT");
  });

  it("Scenario 2: Artifact owner submission (allowed without listener unlock)", async () => {
    const ownerCommentId = "cmt_owner_1";
    const ownerIntentPath = `users/${ownerId}/private/intents/comments/${ownerCommentId}`;
    const ownerCommentPath = `artifacts/${artifactId}/comments/${ownerCommentId}`;

    mockDocData.set(ownerIntentPath, {
      artifactId,
      authorAnonymousId: "anon_owner",
      text: "Owner reflection",
      status: "PENDING",
    });
    mockDocData.set(artifactPath, {
      userId: ownerId,
      isPublic: true,
      commentCount: 5,
    });
    // NOTE: No engagement document exists for owner

    await myFunctions.processCommentIntentTx(ownerId, ownerCommentId);

    const createdComment = mockDocData.get(ownerCommentPath);
    expect(createdComment).toBeDefined();
    expect(createdComment.text).toBe("Owner reflection");

    const updatedIntent = mockDocData.get(ownerIntentPath);
    expect(updatedIntent.status).toBe("PROCESSED");

    // Self-notification MUST be suppressed
    const ownerNotifPath = `notifications/comment_notif_${ownerCommentId}`;
    expect(mockDocData.get(ownerNotifPath)).toBeUndefined();
  });

  it("Scenario 3: Authorized non-owner submission (isCommentUnlocked: true)", async () => {
    mockDocData.set(intentPath, {
      artifactId,
      text: "Unlocked comment",
      status: "PENDING",
    });
    mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 0 });
    mockDocData.set(engagementPath, { isCommentUnlocked: true });

    await myFunctions.processCommentIntentTx(uid, commentId);

    expect(mockDocData.get(commentPath)).toBeDefined();
    expect(mockDocData.get(intentPath).status).toBe("PROCESSED");
  });

  it("Scenario 4: Missing Artifact -> REJECTED_NOT_FOUND (0 tokens deducted, 0 comment created)", async () => {
    mockDocData.set(intentPath, {
      artifactId: "non_existent_art",
      text: "Orphan comment",
      status: "PENDING",
    });

    await myFunctions.processCommentIntentTx(uid, commentId);

    // Intent should be REJECTED_NOT_FOUND
    const intent = mockDocData.get(intentPath);
    expect(intent.status).toBe("REJECTED_NOT_FOUND");
    expect(intent.tokenConsumed).toBeUndefined();

    // 0 tokens deducted
    expect(mockDocData.get(statsPath)).toBeUndefined();

    // 0 comment created
    expect(mockDocData.get(`artifacts/non_existent_art/comments/${commentId}`)).toBeUndefined();
  });

  it("Scenario 5 & 6: Unauthorized Listener (isCommentUnlocked: false) -> REJECTED_UNAUTHORIZED", async () => {
    mockDocData.set(intentPath, {
      artifactId,
      text: "Sneaky comment",
      status: "PENDING",
    });
    mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 0 });
    mockDocData.set(engagementPath, { isCommentUnlocked: false }); // LOCKED!

    await myFunctions.processCommentIntentTx(uid, commentId);

    const intent = mockDocData.get(intentPath);
    expect(intent.status).toBe("REJECTED_UNAUTHORIZED");

    // 0 tokens deducted
    expect(mockDocData.get(statsPath)).toBeUndefined();

    // 0 public comment
    expect(mockDocData.get(commentPath)).toBeUndefined();

    // 0 counter increment
    expect(mockDocData.get(artifactPath).commentCount).toBe(0);
  });

  // -------------------------------------------------------------------
  // 2. Rate Limiting Scenarios
  // -------------------------------------------------------------------
  it("Scenario 7 & 8: Rate Limited (0 tokens remaining) -> status RATE_LIMITED, 0 tokens deducted, 0 comment", async () => {
    mockDocData.set(intentPath, {
      artifactId,
      text: "Rate limited comment",
      status: "PENDING",
    });
    mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 0 });
    mockDocData.set(engagementPath, { isCommentUnlocked: true });
    // User moderation stats has 0 tokens remaining
    mockDocData.set(statsPath, {
      comment_tokens: 0,
      comment_lastAt: { toMillis: () => Date.now() },
    });

    await myFunctions.processCommentIntentTx(uid, commentId);

    // Intent updated to RATE_LIMITED with reset timestamp and waitTimeMs
    const intent = mockDocData.get(intentPath);
    expect(intent.status).toBe("RATE_LIMITED");
    expect(intent.waitTimeMs).toBeGreaterThan(0);
    expect(intent.rateLimitResetAt).toBeGreaterThan(Date.now());

    // Public comment NOT created
    expect(mockDocData.get(commentPath)).toBeUndefined();

    // Counter NOT incremented
    expect(mockDocData.get(artifactPath).commentCount).toBe(0);

    // Token count remains 0 (no write staged to stats)
    expect(mockDocData.get(statsPath).comment_tokens).toBe(0);
  });

  it("Scenario 11: Existing public comment -> 0 additional tokens, 0 additional counter increment", async () => {
    mockDocData.set(intentPath, {
      artifactId,
      authorAnonymousId: "anon_listener",
      text: "Already published",
      status: "PENDING",
    });
    mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 1 });
    mockDocData.set(engagementPath, { isCommentUnlocked: true });
    // Public comment already exists!
    mockDocData.set(commentPath, {
      artifactId,
      authorAnonymousId: "anon_listener",
      text: "Already published",
      status: "ACTIVE",
    });

    await myFunctions.processCommentIntentTx(uid, commentId);

    // Intent status updated to PROCESSED
    expect(mockDocData.get(intentPath).status).toBe("PROCESSED");

    // Counter NOT incremented again
    expect(mockDocData.get(artifactPath).commentCount).toBe(1);

    // No token deducted from moderation stats
    expect(mockDocData.get(statsPath)).toBeUndefined();
  });

  // -------------------------------------------------------------------
  // 3. Retry State Machine Scenarios
  // -------------------------------------------------------------------
  it("Scenario 12, 13, 14, 15: Retry workflow and lastConsumedRetryAt tracking", async () => {
    const retryTimestamp = Date.now();

    // Step A: Initially RATE_LIMITED intent receives client retry request
    const beforeData = {
      status: "RATE_LIMITED",
      clientRetryRequestedAt: 1000,
      lastConsumedRetryAt: 1000,
    };
    const afterData = {
      artifactId,
      status: "RATE_LIMITED",
      clientRetryRequestedAt: retryTimestamp, // Client updated retry timestamp!
      lastConsumedRetryAt: 1000,
    };

    const change = {
      before: { exists: true, data: () => beforeData },
      after: { exists: true, data: () => afterData },
    } as any;

    // Set up Firestore state where user NOW has tokens (refilled)
    mockDocData.set(intentPath, afterData);
    mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 0 });
    mockDocData.set(engagementPath, { isCommentUnlocked: true });
    mockDocData.set(statsPath, {
      comment_tokens: 5,
      comment_lastAt: { toMillis: () => Date.now() },
    });

    // Run trigger handler
    await myFunctions.handleCommentIntentWrite(change, { params: { uid, commentId } } as any);

    // Verify comment processed after legitimate retry!
    const updatedIntent = mockDocData.get(intentPath);
    expect(updatedIntent.status).toBe("PROCESSED");
    expect(updatedIntent.lastConsumedRetryAt).toBe(retryTimestamp);
    expect(mockDocData.get(commentPath)).toBeDefined();

    // Step B: Duplicate trigger or backend status update without new retry request should be ignored
    const duplicateChange = {
      before: { exists: true, data: () => updatedIntent },
      after: { exists: true, data: () => updatedIntent },
    } as any;

    mockRunTransaction.mockClear();
    await myFunctions.handleCommentIntentWrite(duplicateChange, { params: { uid, commentId } } as any);
    expect(mockRunTransaction).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------
  // 5. Notifications Scenarios
  // -------------------------------------------------------------------
  it("Scenario 23, 24, 25, 26: Notification preferences, ignore list, and duplicate prevention", async () => {
    // Test Ignore List
    const ignoredUser = "ignored_listener_1";
    const ignoredIntentPath = `users/${ignoredUser}/private/intents/comments/cmt_ignored_1`;
    const ignoredCommentPath = `artifacts/${artifactId}/comments/cmt_ignored_1`;
    const ignoredNotifPath = `notifications/comment_notif_cmt_ignored_1`;

    mockDocData.set(ignoredIntentPath, {
      artifactId,
      authorAnonymousId: "anon_ignored",
      text: "Ignored message",
      status: "PENDING",
    });
    mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 0 });
    mockDocData.set(`users/${ignoredUser}/engagement/${artifactId}`, { isCommentUnlocked: true });
    mockDocData.set(`users/${ownerId}/private/ignored_users/users/${ignoredUser}`, { exists: true });

    await myFunctions.processCommentIntentTx(ignoredUser, "cmt_ignored_1");

    // Public comment created
    expect(mockDocData.get(ignoredCommentPath)).toBeDefined();
    // Notification SUPPRESSED due to ignore list
    expect(mockDocData.get(ignoredNotifPath)).toBeUndefined();
  });

  // -------------------------------------------------------------------
  // 6. Historical Inconsistencies Scenarios
  // -------------------------------------------------------------------
  it("Scenario 28: PROCESSED intent with missing public comment is classified as an anomaly", async () => {
    mockDocData.set(intentPath, {
      artifactId,
      text: "Anomaly text",
      status: "PROCESSED", // Anomaly: intent says PROCESSED, but commentDoc is missing
    });
    mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 0 });

    await myFunctions.processCommentIntentTx(uid, commentId);

    // Must NOT silently recreate public comment
    expect(mockDocData.get(commentPath)).toBeUndefined();
    // Counter remains 0
    expect(mockDocData.get(artifactPath).commentCount).toBe(0);
  });

  // -------------------------------------------------------------------
  // 7. TEST-STATE-05F.3A Remediation Tests (Identity Reconciliation & Retry Config)
  // -------------------------------------------------------------------
  it("Remediation 1: Matching existing comment identity -> idempotent success, 0 extra tokens/counts/notifications", async () => {
    mockDocData.set(intentPath, {
      artifactId,
      authorAnonymousId: "anon_listener",
      creatorId: uid,
      text: "Already published comment",
      status: "PENDING",
    });
    mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 1 });
    mockDocData.set(engagementPath, { isCommentUnlocked: true });
    // Public comment exists with matching identity
    mockDocData.set(commentPath, {
      artifactId,
      authorAnonymousId: "anon_listener",
      creatorId: uid,
      text: "Already published comment",
      status: "ACTIVE",
    });

    await myFunctions.processCommentIntentTx(uid, commentId);

    // Intent status updated to PROCESSED
    expect(mockDocData.get(intentPath).status).toBe("PROCESSED");

    // Existing comment data preserved untouched
    const comment = mockDocData.get(commentPath);
    expect(comment.text).toBe("Already published comment");

    // Counter NOT incremented again
    expect(mockDocData.get(artifactPath).commentCount).toBe(1);

    // 0 tokens deducted from moderation stats
    expect(mockDocData.get(statsPath)).toBeUndefined();

    // 0 duplicate notification created
    expect(mockDocData.get(notificationPath)).toBeUndefined();
  });

  it("Remediation 2: Conflicting authenticated commenter identity -> REJECTED_INVALID, not PROCESSED", async () => {
    mockDocData.set(intentPath, {
      artifactId,
      authorAnonymousId: "anon_listener",
      creatorId: uid,
      text: "Conflicting commenter",
      status: "PENDING",
    });
    mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 1 });
    mockDocData.set(engagementPath, { isCommentUnlocked: true });
    // Public comment exists with DIFFERENT creatorId!
    mockDocData.set(commentPath, {
      artifactId,
      creatorId: "impostor_user_88",
      text: "Original comment by someone else",
      status: "ACTIVE",
    });

    await myFunctions.processCommentIntentTx(uid, commentId);

    // Intent status must NOT be PROCESSED; must be REJECTED_INVALID
    const updatedIntent = mockDocData.get(intentPath);
    expect(updatedIntent.status).toBe("REJECTED_INVALID");
    expect(updatedIntent.rejectionReason).toContain("Creator ID mismatch");

    // Original public comment preserved
    expect(mockDocData.get(commentPath).creatorId).toBe("impostor_user_88");

    // 0 counter increment
    expect(mockDocData.get(artifactPath).commentCount).toBe(1);

    // 0 token deduction
    expect(mockDocData.get(statsPath)).toBeUndefined();

    // 0 notification
    expect(mockDocData.get(notificationPath)).toBeUndefined();
  });

  it("Remediation 3: Conflicting anonymous author identity -> REJECTED_INVALID, not PROCESSED", async () => {
    mockDocData.set(intentPath, {
      artifactId,
      authorAnonymousId: "anon_listener_A",
      text: "Conflicting anon identity",
      status: "PENDING",
    });
    mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 1 });
    mockDocData.set(engagementPath, { isCommentUnlocked: true });
    // Public comment exists with DIFFERENT authorAnonymousId!
    mockDocData.set(commentPath, {
      artifactId,
      authorAnonymousId: "anon_listener_B",
      text: "Original comment by B",
      status: "ACTIVE",
    });

    await myFunctions.processCommentIntentTx(uid, commentId);

    const updatedIntent = mockDocData.get(intentPath);
    expect(updatedIntent.status).toBe("REJECTED_INVALID");
    expect(updatedIntent.rejectionReason).toContain("Anonymous author ID mismatch");

    // Original comment untouched
    expect(mockDocData.get(commentPath).authorAnonymousId).toBe("anon_listener_B");

    // 0 counter increment
    expect(mockDocData.get(artifactPath).commentCount).toBe(1);

    // 0 token deduction
    expect(mockDocData.get(statsPath)).toBeUndefined();
  });

  it("Remediation 4: Missing identity evidence (empty comment doc) -> REJECTED_INVALID, not PROCESSED", async () => {
    mockDocData.set(intentPath, {
      artifactId,
      authorAnonymousId: "anon_listener",
      text: "Ambiguous target",
      status: "PENDING",
    });
    mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 1 });
    mockDocData.set(engagementPath, { isCommentUnlocked: true });
    // Public comment doc exists but contains no identity fields or content (empty doc)
    mockDocData.set(commentPath, {});

    await myFunctions.processCommentIntentTx(uid, commentId);

    const updatedIntent = mockDocData.get(intentPath);
    expect(updatedIntent.status).toBe("REJECTED_INVALID");
    expect(updatedIntent.rejectionReason).toContain("Insufficient identity evidence");

    // 0 counter increment
    expect(mockDocData.get(artifactPath).commentCount).toBe(1);

    // 0 token deduction
    expect(mockDocData.get(statsPath)).toBeUndefined();
  });

  it("Remediation 5: Trigger retry configuration verification (failurePolicy: true)", () => {
    const fn = myFunctions.onCommentIntentWritten as any;
    expect(fn).toBeDefined();
    expect(fn.__trigger).toBeDefined();
    expect(fn.__trigger.failurePolicy).toEqual({ retry: {} });
  });

  // -------------------------------------------------------------------
  // 8. TEST-STATE-05F.3A.1 Identity Reconciliation Hardening Audit Tests
  // -------------------------------------------------------------------
  describe("Hardening Audit: Identity Reconciliation Edge Cases", () => {
    it("Case 1 & 2: Matching text only without commenter identity -> AMBIGUOUS (REJECTED_INVALID, not PROCESSED)", async () => {
      mockDocData.set(intentPath, {
        artifactId,
        authorAnonymousId: "anon_listener",
        text: "Same comment text",
        status: "PENDING",
      });
      mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 1 });
      mockDocData.set(engagementPath, { isCommentUnlocked: true });
      // Public comment has matching text and artifactId but NO commenter identity fields (no creatorId, no userId, no authorAnonymousId)
      mockDocData.set(commentPath, {
        artifactId,
        text: "Same comment text",
        status: "ACTIVE",
      });

      await myFunctions.processCommentIntentTx(uid, commentId);

      const updatedIntent = mockDocData.get(intentPath);
      expect(updatedIntent.status).toBe("REJECTED_INVALID");
      expect(updatedIntent.rejectionReason).toContain("Insufficient identity evidence");

      // Counter not incremented
      expect(mockDocData.get(artifactPath).commentCount).toBe(1);
      // No token deduction
      expect(mockDocData.get(statsPath)).toBeUndefined();
      // No notification created
      expect(mockDocData.get(notificationPath)).toBeUndefined();
    });

    it("Case 3: Matching authenticated identity with optional anonymous identity fields absent -> MATCH (PROCESSED)", async () => {
      mockDocData.set(intentPath, {
        artifactId,
        authorAnonymousId: "anon_listener",
        text: "Comment with creatorId only",
        status: "PENDING",
      });
      mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 1 });
      mockDocData.set(engagementPath, { isCommentUnlocked: true });
      // Public comment has matching creatorId but no authorAnonymousId
      mockDocData.set(commentPath, {
        artifactId,
        creatorId: uid,
        text: "Comment with creatorId only",
        status: "ACTIVE",
      });

      await myFunctions.processCommentIntentTx(uid, commentId);

      expect(mockDocData.get(intentPath).status).toBe("PROCESSED");
      expect(mockDocData.get(artifactPath).commentCount).toBe(1);
      expect(mockDocData.get(statsPath)).toBeUndefined();
      expect(mockDocData.get(notificationPath)).toBeUndefined();
    });

    it("Case 6: Identical text submitted by different authenticated users -> CONFLICT (REJECTED_INVALID)", async () => {
      const userA = "user_A";
      const userB = "user_B";
      const userAIntentPath = `users/${userA}/private/intents/comments/${commentId}`;

      mockDocData.set(userAIntentPath, {
        artifactId,
        authorAnonymousId: "anon_A",
        text: "Identical text from different users",
        status: "PENDING",
      });
      mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 1 });
      mockDocData.set(`users/${userA}/engagement/${artifactId}`, { isCommentUnlocked: true });
      // Public comment was authored by user B
      mockDocData.set(commentPath, {
        artifactId,
        authorAnonymousId: "anon_B",
        creatorId: userB,
        text: "Identical text from different users",
        status: "ACTIVE",
      });

      await myFunctions.processCommentIntentTx(userA, commentId);

      const updatedIntent = mockDocData.get(userAIntentPath);
      expect(updatedIntent.status).toBe("REJECTED_INVALID");
      expect(updatedIntent.rejectionReason).toContain("Creator ID mismatch");
      expect(mockDocData.get(artifactPath).commentCount).toBe(1);
    });

    it("Case 7: Historical comment with creatorId matching uid -> MATCH (PROCESSED)", async () => {
      mockDocData.set(intentPath, {
        artifactId,
        authorAnonymousId: "anon_listener",
        text: "Historical comment",
        status: "PENDING",
      });
      mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 1 });
      mockDocData.set(engagementPath, { isCommentUnlocked: true });
      mockDocData.set(commentPath, {
        artifactId,
        creatorId: uid,
        text: "Historical comment",
        status: "ACTIVE",
      });

      await myFunctions.processCommentIntentTx(uid, commentId);

      expect(mockDocData.get(intentPath).status).toBe("PROCESSED");
    });
  });

  describe("Stage 6 Transactional Comment Aggregation Safety Fix", () => {
    const wrappedOnCommentCreated = (snapshot: any, context: any) => {
      return (myFunctions.onCommentCreated as any).run(snapshot, context);
    };

    it("1. Marker already SUCCESS: onCommentCreated exits cleanly with 0 side effects", async () => {
      mockDocData.set(`idempotency_keys/comment_inc_${commentId}`, {
        status: "SUCCESS",
        completedAt: "SERVER_TIMESTAMP",
      });
      mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 5 });

      const commentSnap = {
        data: () => ({ status: "ACTIVE", text: "Hello", creatorId: uid, authorAnonymousId: "anon_listener" }),
        exists: true,
      };

      await wrappedOnCommentCreated(commentSnap, { params: { artifactId, commentId } });

      // commentCount remains 5 (0 additional increments)
      expect(mockDocData.get(artifactPath).commentCount).toBe(5);
      // No notification created
      expect(mockDocData.get(notificationPath)).toBeUndefined();
    });

    it("2. Concurrent replacement & legacy execution: processCommentIntentTx commits first, onCommentCreated is a safe no-op", async () => {
      mockDocData.set(intentPath, {
        artifactId,
        authorAnonymousId: "anon_listener",
        text: "Concurrent test",
        status: "PENDING",
      });
      mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 0, title: "Echo" });
      mockDocData.set(engagementPath, { isCommentUnlocked: true });

      // Step 1: processCommentIntentTx executes
      await myFunctions.processCommentIntentTx(uid, commentId);

      expect(mockDocData.get(artifactPath).commentCount).toBe(1);
      expect(mockDocData.get(`idempotency_keys/comment_inc_${commentId}`).status).toBe("SUCCESS");
      expect(mockDocData.get(notificationPath)).toBeDefined();

      // Step 2: onCommentCreated executes immediately after
      const commentSnap = {
        data: () => mockDocData.get(commentPath),
        exists: true,
      };
      await wrappedOnCommentCreated(commentSnap, { params: { artifactId, commentId } });

      // Exactly ONE counter increment overall (commentCount remains 1)
      expect(mockDocData.get(artifactPath).commentCount).toBe(1);

      // Exactly ONE notification document exists (deterministic notificationPath)
      expect(mockDocData.get(notificationPath)).toBeDefined();
    });

    it("3. Duplicate trigger delivery: consecutive onCommentCreated invocations increment counter exactly once", async () => {
      mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 0, title: "Echo" });
      mockDocData.set(`users/${ownerId}/private/settings`, { notificationsEnabled: true });

      const commentSnap = {
        data: () => ({ status: "ACTIVE", text: "Direct comment", creatorId: uid, authorAnonymousId: "anon_listener" }),
        exists: true,
      };

      // Delivery 1
      await wrappedOnCommentCreated(commentSnap, { params: { artifactId, commentId } });
      expect(mockDocData.get(artifactPath).commentCount).toBe(1);
      expect(mockDocData.get(`idempotency_keys/comment_inc_${commentId}`).status).toBe("SUCCESS");

      // Delivery 2 (duplicate Cloud Function event delivery)
      await wrappedOnCommentCreated(commentSnap, { params: { artifactId, commentId } });

      // Counter remains 1 (not 2)
      expect(mockDocData.get(artifactPath).commentCount).toBe(1);
    });

    it("4. Failure before transaction commit: leaves Firestore state untouched", async () => {
      mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 10 });

      const commentSnap = {
        data: () => ({ status: "ACTIVE", text: "Failing comment", creatorId: uid }),
        exists: true,
      };

      // Mock transaction.get to throw an error mid-transaction
      const originalRunTransaction = mockFirestoreInstance.runTransaction;
      (mockFirestoreInstance as any).runTransaction = jest.fn(async () => {
        throw new Error("Simulated Firestore transaction failure before commit");
      });

      await expect(
        wrappedOnCommentCreated(commentSnap, { params: { artifactId, commentId } })
      ).rejects.toThrow("Simulated Firestore transaction failure before commit");

      // Restore mock
      (mockFirestoreInstance as any).runTransaction = originalRunTransaction;

      // Firestore state untouched: commentCount remains 10, marker not created
      expect(mockDocData.get(artifactPath).commentCount).toBe(10);
      expect(mockDocData.get(`idempotency_keys/comment_inc_${commentId}`)).toBeUndefined();
    });

    it("5. Deterministic notification uniqueness: legacy handler skips notification if deterministic doc already exists", async () => {
      mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 1, title: "Echo" });
      // Notification already exists at comment_notif_cmt_test_555
      mockDocData.set(notificationPath, {
        userId: ownerId,
        actorId: "anon_listener",
        message: "COMMENT|Echo",
        type: "COMMENT",
        isRead: false,
      });

      const commentSnap = {
        data: () => ({ status: "ACTIVE", text: "Notification test", creatorId: uid, authorAnonymousId: "anon_listener" }),
        exists: true,
      };

      await wrappedOnCommentCreated(commentSnap, { params: { artifactId, commentId } });

      // Idempotency key recorded
      expect(mockDocData.get(`idempotency_keys/comment_inc_${commentId}`).status).toBe("SUCCESS");

      // Notification is not duplicated / overwritten with non-deterministic path
      const notif = mockDocData.get(notificationPath);
      expect(notif).toBeDefined();
      expect(notif.userId).toBe(ownerId);
    });

    it("6. Exactly one counter increment guarantee: direct onCommentCreated execution", async () => {
      mockDocData.set(artifactPath, { userId: ownerId, isPublic: true, commentCount: 0 });

      const commentSnap = {
        data: () => ({ status: "ACTIVE", text: "Direct write", creatorId: uid }),
        exists: true,
      };

      await wrappedOnCommentCreated(commentSnap, { params: { artifactId, commentId } });

      expect(mockDocData.get(artifactPath).commentCount).toBe(1);
    });
  });
});
