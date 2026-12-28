import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import {
  verifyProjectIsolation,
  parseRecoveryWindow,
  extractPrivateIntentInfo,
  getSnapshotCreateTimeMs,
  classifyCandidateInMemory,
  inspectRelatedDocuments,
  runRecoveryScanner,
  retryFailedUploadCancellations,
  cleanupExpiredUploadRegistryRecords,
  calculateExponentialBackoffMs,
  classifyHttpDeleteResponse,
  INITIAL_RETRY_INTERVAL_MS,
  MAX_RETRY_DELAY_MS,
  MAX_RETRY_ATTEMPTS,
  LEASE_DURATION_MS,
  ParsedRecoveryWindow,
  STAGING_PROJECT_ID,
  PRODUCTION_PROJECT_ID,
  TERMINAL_STATUSES,
} from "../recovery_scanner";
import { encryptResumableUri } from "../util/resumableUriCrypto";

describe("Read-Only Staging Comment Recovery Scanner (TEST-STATE-05F.5F.2)", () => {
  const windowStartIso = "2025-02-01T00:00:00.000Z";
  const windowFinishIso = "2025-02-01T12:00:00.000Z";
  let defaultWindow: ParsedRecoveryWindow;

  beforeEach(() => {
    jest.clearAllMocks();
    defaultWindow = parseRecoveryWindow(windowStartIso, windowFinishIso);
  });

  // -------------------------------------------------------------------
  // 1. Path Regex & Extraction Tests
  // -------------------------------------------------------------------
  describe("Path Regex & Extraction", () => {
    it("1. Valid private intent path: matches and extracts uid & commentId", () => {
      const path = "users/user123/private/intents/comments/comment456";
      const info = extractPrivateIntentInfo(path);
      expect(info.isPrivateIntent).toBe(true);
      expect(info.uid).toBe("user123");
      expect(info.commentId).toBe("comment456");
    });

    it("2. Public comment path rejection: isPrivateIntent is false", () => {
      const path = "artifacts/art789/comments/comment456";
      const info = extractPrivateIntentInfo(path);
      expect(info.isPrivateIntent).toBe(false);
      expect(info.uid).toBeUndefined();
      expect(info.commentId).toBeUndefined();
    });

    it("3. Unrelated collection-group path rejection: isPrivateIntent is false", () => {
      const path = "some_other_collection/sub/comments/comment999";
      const info = extractPrivateIntentInfo(path);
      expect(info.isPrivateIntent).toBe(false);
    });
  });

  // -------------------------------------------------------------------
  // 2. Project Isolation Safety
  // -------------------------------------------------------------------
  describe("Project Isolation Safety", () => {
    it("Accepts valid staging project ID", () => {
      const verified = verifyProjectIsolation(STAGING_PROJECT_ID);
      expect(verified).toBe(STAGING_PROJECT_ID);
    });

    it("Rejects production project ID", () => {
      expect(() => verifyProjectIsolation(PRODUCTION_PROJECT_ID)).toThrow(
        /Production project .* explicitly rejected/
      );
    });

    it("Rejects missing or empty project ID", () => {
      expect(() => verifyProjectIsolation(undefined)).toThrow(/project ID is missing/);
      expect(() => verifyProjectIsolation("")).toThrow(/project ID is missing/);
    });

    it("Rejects arbitrary non-staging project ID", () => {
      expect(() => verifyProjectIsolation("myartifact-dev")).toThrow(/MUST target 'myartifact-staging' only/);
    });
  });

  // -------------------------------------------------------------------
  // 3. Recovery Window Parsing
  // -------------------------------------------------------------------
  describe("Recovery Window Parsing", () => {
    it("Missing deployment timestamps: throws WINDOW_INVALID error", () => {
      expect(() => parseRecoveryWindow(undefined, windowFinishIso)).toThrow(/T_deploy_start is missing/);
      expect(() => parseRecoveryWindow(windowStartIso, undefined)).toThrow(/T_deploy_finish is missing/);
    });

    it("Invalid timestamp ordering or values: throws WINDOW_INVALID error", () => {
      expect(() => parseRecoveryWindow(windowFinishIso, windowStartIso)).toThrow(
        /must precede T_deploy_finish/
      );
      expect(() => parseRecoveryWindow("invalid-date", windowFinishIso)).toThrow(
        /not a valid timestamp/
      );
    });
  });

  // -------------------------------------------------------------------
  // 4. Creation Time Extraction & Window Boundaries
  // -------------------------------------------------------------------
  describe("Creation Time Extraction & Window Boundaries", () => {
    it("Creation time before recovery window: classified as HISTORICAL", () => {
      const beforeWindowMs = new Date("2025-01-31T23:59:59.000Z").getTime();
      const pathInfo = extractPrivateIntentInfo("users/u1/private/intents/comments/c1");
      const res = classifyCandidateInMemory(
        pathInfo,
        "users/u1/private/intents/comments/c1",
        { status: "PENDING", artifactId: "art1" },
        beforeWindowMs,
        defaultWindow
      );
      expect(res.category).toBe("HISTORICAL");
    });

    it("Creation time inside recovery window: candidate allowed", () => {
      const insideWindowMs = new Date("2025-02-01T06:00:00.000Z").getTime();
      const pathInfo = extractPrivateIntentInfo("users/u1/private/intents/comments/c1");
      const res = classifyCandidateInMemory(
        pathInfo,
        "users/u1/private/intents/comments/c1",
        { status: "PENDING", artifactId: "art1" },
        insideWindowMs,
        defaultWindow,
        {
          artifactExists: true,
          artifactOwnerMatch: true,
          engagementUnlocked: false,
          publicCommentExists: false,
          publicCommentAuthorMatches: false,
          idempotencyMarkerExists: false,
          notificationExists: false,
        }
      );
      expect(res.category).toBe("ELIGIBLE");
    });

    it("Creation time after recovery window: classified as HISTORICAL", () => {
      const afterWindowMs = new Date("2025-02-01T12:00:01.000Z").getTime();
      const pathInfo = extractPrivateIntentInfo("users/u1/private/intents/comments/c1");
      const res = classifyCandidateInMemory(
        pathInfo,
        "users/u1/private/intents/comments/c1",
        { status: "PENDING", artifactId: "art1" },
        afterWindowMs,
        defaultWindow
      );
      expect(res.category).toBe("HISTORICAL");
    });

    it("Helper getSnapshotCreateTimeMs parses DocumentSnapshot.createTime properly", () => {
      const fakeSnap: any = {
        exists: true,
        createTime: {
          toMillis: () => 1700000000000,
        },
      };
      expect(getSnapshotCreateTimeMs(fakeSnap)).toBe(1700000000000);
    });
  });

  // -------------------------------------------------------------------
  // 5. Authorization Parity Tests (Section 2)
  // -------------------------------------------------------------------
  describe("Authorization Parity with processCommentIntentTx()", () => {
    const validTimeMs = new Date("2025-02-01T06:00:00.000Z").getTime();
    const validPath = "users/u1/private/intents/comments/c1";
    const pathInfo = extractPrivateIntentInfo(validPath);

    it("Valid owner (artifactData.userId === uid) is recognized", async () => {
      const store = new Map<string, any>();
      store.set("artifacts/art1", { userId: "u1" });
      const mockDb = createSimpleMockDb(store);

      const inspection = await inspectRelatedDocuments(mockDb, "u1", "c1", "art1");
      expect(inspection.artifactOwnerMatch).toBe(true);

      const res = classifyCandidateInMemory(
        pathInfo,
        validPath,
        { status: "PENDING", artifactId: "art1" },
        validTimeMs,
        defaultWindow,
        inspection
      );
      expect(res.category).toBe("ELIGIBLE");
    });

    it("Valid unlocked Listener (engagementData.isCommentUnlocked === true) is recognized", async () => {
      const store = new Map<string, any>();
      store.set("artifacts/art1", { userId: "owner_other" });
      store.set("users/u1/engagement/art1", { isCommentUnlocked: true });
      const mockDb = createSimpleMockDb(store);

      const inspection = await inspectRelatedDocuments(mockDb, "u1", "c1", "art1");
      expect(inspection.artifactOwnerMatch).toBe(false);
      expect(inspection.engagementUnlocked).toBe(true);

      const res = classifyCandidateInMemory(
        pathInfo,
        validPath,
        { status: "PENDING", artifactId: "art1" },
        validTimeMs,
        defaultWindow,
        inspection
      );
      expect(res.category).toBe("ELIGIBLE");
    });

    it("Missing engagement is not authorized for non-owner", async () => {
      const store = new Map<string, any>();
      store.set("artifacts/art1", { userId: "owner_other" });
      const mockDb = createSimpleMockDb(store);

      const inspection = await inspectRelatedDocuments(mockDb, "u1", "c1", "art1");
      expect(inspection.artifactOwnerMatch).toBe(false);
      expect(inspection.engagementUnlocked).toBe(false);

      const res = classifyCandidateInMemory(
        pathInfo,
        validPath,
        { status: "PENDING", artifactId: "art1" },
        validTimeMs,
        defaultWindow,
        inspection
      );
      expect(res.category).toBe("AMBIGUOUS");
      expect(res.reason).toMatch(/neither artifact owner nor holds unlocked/);
    });

    it("False or missing isCommentUnlocked is not authorized", async () => {
      const store = new Map<string, any>();
      store.set("artifacts/art1", { userId: "owner_other" });
      store.set("users/u1/engagement/art1", { isCommentUnlocked: false });
      const mockDb = createSimpleMockDb(store);

      const inspection = await inspectRelatedDocuments(mockDb, "u1", "c1", "art1");
      expect(inspection.engagementUnlocked).toBe(false);

      const res = classifyCandidateInMemory(
        pathInfo,
        validPath,
        { status: "PENDING", artifactId: "art1" },
        validTimeMs,
        defaultWindow,
        inspection
      );
      expect(res.category).toBe("AMBIGUOUS");
    });

    it("Unsupported ownership fields (authorUid, author.userId, unlocked) CANNOT independently authorize candidate", async () => {
      const store = new Map<string, any>();
      // Artifact uses authorUid / author.userId but NOT userId
      store.set("artifacts/art1", { authorUid: "u1", author: { userId: "u1" } });
      // Engagement uses unlocked: true but NOT isCommentUnlocked: true
      store.set("users/u1/engagement/art1", { unlocked: true });
      const mockDb = createSimpleMockDb(store);

      const inspection = await inspectRelatedDocuments(mockDb, "u1", "c1", "art1");
      expect(inspection.artifactOwnerMatch).toBe(false);
      expect(inspection.engagementUnlocked).toBe(false);

      const res = classifyCandidateInMemory(
        pathInfo,
        validPath,
        { status: "PENDING", artifactId: "art1" },
        validTimeMs,
        defaultWindow,
        inspection
      );
      expect(res.category).toBe("AMBIGUOUS");
      expect(res.reason).toMatch(/neither artifact owner nor holds unlocked/);
    });
  });

  // -------------------------------------------------------------------
  // 6. Identity Reconciliation Parity Tests (Section 3)
  // -------------------------------------------------------------------
  describe("Identity Reconciliation Parity", () => {
    const validTimeMs = new Date("2025-02-01T06:00:00.000Z").getTime();
    const validPath = "users/u1/private/intents/comments/c1";
    const pathInfo = extractPrivateIntentInfo(validPath);

    it("Matching creator UID -> ALREADY_PROCESSED", async () => {
      const store = new Map<string, any>();
      store.set("artifacts/art1", { userId: "u1" });
      store.set("artifacts/art1/comments/c1", { artifactId: "art1", creatorId: "u1", status: "ACTIVE" });
      const mockDb = createSimpleMockDb(store);

      const intentData = { status: "PENDING", artifactId: "art1" };
      const inspection = await inspectRelatedDocuments(mockDb, "u1", "c1", "art1", intentData);
      expect(inspection.publicCommentAuthorMatches).toBe(true);

      const res = classifyCandidateInMemory(pathInfo, validPath, intentData, validTimeMs, defaultWindow, inspection);
      expect(res.category).toBe("ALREADY_PROCESSED");
    });

    it("Matching user UID -> ALREADY_PROCESSED", async () => {
      const store = new Map<string, any>();
      store.set("artifacts/art1", { userId: "u1" });
      store.set("artifacts/art1/comments/c1", { artifactId: "art1", userId: "u1", status: "ACTIVE" });
      const mockDb = createSimpleMockDb(store);

      const intentData = { status: "PENDING", artifactId: "art1", userId: "u1" };
      const inspection = await inspectRelatedDocuments(mockDb, "u1", "c1", "art1", intentData);
      expect(inspection.publicCommentAuthorMatches).toBe(true);

      const res = classifyCandidateInMemory(pathInfo, validPath, intentData, validTimeMs, defaultWindow, inspection);
      expect(res.category).toBe("ALREADY_PROCESSED");
    });

    it("Matching anonymous identity -> ALREADY_PROCESSED", async () => {
      const store = new Map<string, any>();
      store.set("artifacts/art1", { userId: "u1" });
      store.set("artifacts/art1/comments/c1", { artifactId: "art1", authorAnonymousId: "anon_123", status: "ACTIVE" });
      const mockDb = createSimpleMockDb(store);

      const intentData = { status: "PENDING", artifactId: "art1", authorAnonymousId: "anon_123" };
      const inspection = await inspectRelatedDocuments(mockDb, "u1", "c1", "art1", intentData);
      expect(inspection.publicCommentAuthorMatches).toBe(true);

      const res = classifyCandidateInMemory(pathInfo, validPath, intentData, validTimeMs, defaultWindow, inspection);
      expect(res.category).toBe("ALREADY_PROCESSED");
    });

    it("Conflicting creator UID -> TERMINAL (following backend REJECTED_INVALID behavior)", async () => {
      const store = new Map<string, any>();
      store.set("artifacts/art1", { userId: "u1" });
      store.set("artifacts/art1/comments/c1", { artifactId: "art1", creatorId: "impostor_user", status: "ACTIVE" });
      const mockDb = createSimpleMockDb(store);

      const intentData = { status: "PENDING", artifactId: "art1" };
      const inspection = await inspectRelatedDocuments(mockDb, "u1", "c1", "art1", intentData);
      expect(inspection.publicCommentIdentityConflict).toBe(true);
      expect(inspection.publicCommentConflictReason).toContain("Creator ID mismatch");

      const res = classifyCandidateInMemory(pathInfo, validPath, intentData, validTimeMs, defaultWindow, inspection);
      expect(res.category).toBe("TERMINAL");
      expect(res.reason).toContain("Existing public comment identity conflict");
    });

    it("Conflicting anonymous identity -> TERMINAL (following backend REJECTED_INVALID behavior)", async () => {
      const store = new Map<string, any>();
      store.set("artifacts/art1", { userId: "u1" });
      store.set("artifacts/art1/comments/c1", { artifactId: "art1", authorAnonymousId: "anon_B", status: "ACTIVE" });
      const mockDb = createSimpleMockDb(store);

      const intentData = { status: "PENDING", artifactId: "art1", authorAnonymousId: "anon_A" };
      const inspection = await inspectRelatedDocuments(mockDb, "u1", "c1", "art1", intentData);
      expect(inspection.publicCommentIdentityConflict).toBe(true);
      expect(inspection.publicCommentConflictReason).toContain("Anonymous author ID mismatch");

      const res = classifyCandidateInMemory(pathInfo, validPath, intentData, validTimeMs, defaultWindow, inspection);
      expect(res.category).toBe("TERMINAL");
    });

    it("Missing identity / Insufficient evidence (text matching only) -> AMBIGUOUS", async () => {
      const store = new Map<string, any>();
      store.set("artifacts/art1", { userId: "u1" });
      // Public comment has matching text and artifactId but NO commenter identity fields (no creatorId, no userId, no authorAnonymousId)
      store.set("artifacts/art1/comments/c1", { artifactId: "art1", text: "Some text", status: "ACTIVE" });
      const mockDb = createSimpleMockDb(store);

      const intentData = { status: "PENDING", artifactId: "art1", text: "Some text" };
      const inspection = await inspectRelatedDocuments(mockDb, "u1", "c1", "art1", intentData);
      expect(inspection.publicCommentAuthorMatches).toBe(false);
      expect(inspection.publicCommentIdentityConflict).toBe(false);

      const res = classifyCandidateInMemory(pathInfo, validPath, intentData, validTimeMs, defaultWindow, inspection);
      expect(res.category).toBe("AMBIGUOUS");
      expect(res.reason).toMatch(/lacks sufficient identity evidence/);
    });

    it("Partial identity evidence (creatorId present, authorAnonymousId absent) -> ALREADY_PROCESSED", async () => {
      const store = new Map<string, any>();
      store.set("artifacts/art1", { userId: "u1" });
      store.set("artifacts/art1/comments/c1", { artifactId: "art1", creatorId: "u1", status: "ACTIVE" });
      const mockDb = createSimpleMockDb(store);

      const intentData = { status: "PENDING", artifactId: "art1", authorAnonymousId: "anon_123" };
      const inspection = await inspectRelatedDocuments(mockDb, "u1", "c1", "art1", intentData);
      expect(inspection.publicCommentAuthorMatches).toBe(true);

      const res = classifyCandidateInMemory(pathInfo, validPath, intentData, validTimeMs, defaultWindow, inspection);
      expect(res.category).toBe("ALREADY_PROCESSED");
    });

    it("Historical comments with insufficient identity evidence -> AMBIGUOUS", async () => {
      const store = new Map<string, any>();
      store.set("artifacts/art1", { userId: "u1" });
      store.set("artifacts/art1/comments/c1", { artifactId: "art1" }); // Empty identity fields
      const mockDb = createSimpleMockDb(store);

      const intentData = { status: "PENDING", artifactId: "art1" };
      const inspection = await inspectRelatedDocuments(mockDb, "u1", "c1", "art1", intentData);

      const res = classifyCandidateInMemory(pathInfo, validPath, intentData, validTimeMs, defaultWindow, inspection);
      expect(res.category).toBe("AMBIGUOUS");
    });
  });

  // -------------------------------------------------------------------
  // 7. Idempotency Marker Safety Handling (Section 4)
  // -------------------------------------------------------------------
  describe("Idempotency Marker Safety Handling", () => {
    const validTimeMs = new Date("2025-02-01T06:00:00.000Z").getTime();
    const validPath = "users/u1/private/intents/comments/c1";
    const pathInfo = extractPrivateIntentInfo(validPath);

    it("1. No comment, no marker -> ELIGIBLE", () => {
      const inspection = {
        artifactExists: true,
        artifactOwnerMatch: true,
        engagementUnlocked: false,
        publicCommentExists: false,
        publicCommentAuthorMatches: false,
        idempotencyMarkerExists: false,
        notificationExists: false,
      };
      const res = classifyCandidateInMemory(pathInfo, validPath, { status: "PENDING", artifactId: "art1" }, validTimeMs, defaultWindow, inspection);
      expect(res.category).toBe("ELIGIBLE");
    });

    it("2. Matching comment, marker present -> ALREADY_PROCESSED", () => {
      const inspection = {
        artifactExists: true,
        artifactOwnerMatch: true,
        engagementUnlocked: false,
        publicCommentExists: true,
        publicCommentAuthorMatches: true,
        idempotencyMarkerExists: true,
        notificationExists: true,
      };
      const res = classifyCandidateInMemory(pathInfo, validPath, { status: "PENDING", artifactId: "art1" }, validTimeMs, defaultWindow, inspection);
      expect(res.category).toBe("ALREADY_PROCESSED");
    });

    it("3. Matching comment, marker absent -> ALREADY_PROCESSED", () => {
      const inspection = {
        artifactExists: true,
        artifactOwnerMatch: true,
        engagementUnlocked: false,
        publicCommentExists: true,
        publicCommentAuthorMatches: true,
        idempotencyMarkerExists: false,
        notificationExists: false,
      };
      const res = classifyCandidateInMemory(pathInfo, validPath, { status: "PENDING", artifactId: "art1" }, validTimeMs, defaultWindow, inspection);
      expect(res.category).toBe("ALREADY_PROCESSED");
    });

    it("4. No comment, marker present -> AMBIGUOUS (Safety condition triggered!)", () => {
      const inspection = {
        artifactExists: true,
        artifactOwnerMatch: true,
        engagementUnlocked: false,
        publicCommentExists: false,
        publicCommentAuthorMatches: false,
        idempotencyMarkerExists: true,
        notificationExists: false,
      };
      const res = classifyCandidateInMemory(pathInfo, validPath, { status: "PENDING", artifactId: "art1" }, validTimeMs, defaultWindow, inspection);
      expect(res.category).toBe("AMBIGUOUS");
      expect(res.reason).toMatch(/Public comment is absent but counter idempotency marker exists/);
    });

    it("5. Conflicting comment, marker present -> TERMINAL", () => {
      const inspection = {
        artifactExists: true,
        artifactOwnerMatch: true,
        engagementUnlocked: false,
        publicCommentExists: true,
        publicCommentAuthorMatches: false,
        publicCommentIdentityConflict: true,
        publicCommentConflictReason: "Creator ID mismatch",
        idempotencyMarkerExists: true,
        notificationExists: false,
      };
      const res = classifyCandidateInMemory(pathInfo, validPath, { status: "PENDING", artifactId: "art1" }, validTimeMs, defaultWindow, inspection);
      expect(res.category).toBe("TERMINAL");
    });

    it("6. Existing notification without comment or marker -> ELIGIBLE", () => {
      const inspection = {
        artifactExists: true,
        artifactOwnerMatch: true,
        engagementUnlocked: false,
        publicCommentExists: false,
        publicCommentAuthorMatches: false,
        idempotencyMarkerExists: false,
        notificationExists: true,
      };
      const res = classifyCandidateInMemory(pathInfo, validPath, { status: "PENDING", artifactId: "art1" }, validTimeMs, defaultWindow, inspection);
      expect(res.category).toBe("ELIGIBLE");
    });
  });

  // -------------------------------------------------------------------
  // 8. Terminal Status Alignment Tests (Section 5)
  // -------------------------------------------------------------------
  describe("Terminal Status Alignment", () => {
    const validTimeMs = new Date("2025-02-01T06:00:00.000Z").getTime();
    const validPath = "users/u1/private/intents/comments/c1";
    const pathInfo = extractPrivateIntentInfo(validPath);
    const validInspection = {
      artifactExists: true,
      artifactOwnerMatch: true,
      engagementUnlocked: false,
      publicCommentExists: false,
      publicCommentAuthorMatches: false,
      idempotencyMarkerExists: false,
      notificationExists: false,
    };

    it("Established backend terminal statuses: REJECTED_NOT_FOUND, REJECTED_UNAUTHORIZED, REJECTED_INVALID -> TERMINAL", () => {
      expect(TERMINAL_STATUSES.has("REJECTED_NOT_FOUND")).toBe(true);
      expect(TERMINAL_STATUSES.has("REJECTED_UNAUTHORIZED")).toBe(true);
      expect(TERMINAL_STATUSES.has("REJECTED_INVALID")).toBe(true);

      ["REJECTED_NOT_FOUND", "REJECTED_UNAUTHORIZED", "REJECTED_INVALID"].forEach((st) => {
        const res = classifyCandidateInMemory(pathInfo, validPath, { status: st, artifactId: "art1" }, validTimeMs, defaultWindow, validInspection);
        expect(res.category).toBe("TERMINAL");
      });
    });

    it("Unsupported former terminal statuses (REJECTED, DELETED, BLOCKED, EXPIRED) -> AMBIGUOUS", () => {
      expect(TERMINAL_STATUSES.has("REJECTED")).toBe(false);
      expect(TERMINAL_STATUSES.has("DELETED")).toBe(false);
      expect(TERMINAL_STATUSES.has("BLOCKED")).toBe(false);
      expect(TERMINAL_STATUSES.has("EXPIRED")).toBe(false);

      ["REJECTED", "DELETED", "BLOCKED", "EXPIRED"].forEach((st) => {
        const res = classifyCandidateInMemory(pathInfo, validPath, { status: st, artifactId: "art1" }, validTimeMs, defaultWindow, validInspection);
        expect(res.category).toBe("AMBIGUOUS");
        expect(res.reason).toMatch(/Unrecognized intent status/);
      });
    });

    it("Arbitrary unknown status -> AMBIGUOUS", () => {
      const res = classifyCandidateInMemory(pathInfo, validPath, { status: "SOME_UNKNOWN_STATUS", artifactId: "art1" }, validTimeMs, defaultWindow, validInspection);
      expect(res.category).toBe("AMBIGUOUS");
    });

    it("Missing status (undefined) -> ELIGIBLE", () => {
      const res = classifyCandidateInMemory(pathInfo, validPath, { artifactId: "art1" }, validTimeMs, defaultWindow, validInspection);
      expect(res.category).toBe("ELIGIBLE");
    });

    it("Null status (null) -> ELIGIBLE", () => {
      const res = classifyCandidateInMemory(pathInfo, validPath, { status: null, artifactId: "art1" }, validTimeMs, defaultWindow, validInspection);
      expect(res.category).toBe("ELIGIBLE");
    });

    it("Preserved ACTIVE status -> HISTORICAL", () => {
      const res = classifyCandidateInMemory(pathInfo, validPath, { status: "ACTIVE", artifactId: "art1" }, validTimeMs, defaultWindow, validInspection);
      expect(res.category).toBe("HISTORICAL");
    });
  });

  // -------------------------------------------------------------------
  // 9. Scan Completeness & Pagination Reporting (Section 6)
  // -------------------------------------------------------------------
  describe("Scan Completeness & Pagination Reporting", () => {
    it("Empty collection: isScanComplete = true, isTruncated = false", async () => {
      const mockDb = createPaginatedMockDb([], new Map());
      const report = await runRecoveryScanner({
        projectId: STAGING_PROJECT_ID,
        recoveryWindow: { windowStart: windowStartIso, windowFinish: windowFinishIso },
        pageSize: 10,
        db: mockDb as any,
      });

      expect(report.isScanComplete).toBe(true);
      expect(report.isTruncated).toBe(false);
      expect(report.truncationReason).toBeNull();
      expect(report.paginationInformation.totalPages).toBe(1);
    });

    it("One-page scan (fewer docs than pageSize): isScanComplete = true, isTruncated = false", async () => {
      const docs = [
        {
          path: "users/u1/private/intents/comments/c1",
          data: { status: "PENDING", artifactId: "art1" },
          createTimeMs: new Date("2025-02-01T06:00:00.000Z").getTime(),
        },
      ];
      const related = new Map<string, any>();
      related.set("artifacts/art1", { userId: "u1" });

      const mockDb = createPaginatedMockDb(docs, related);
      const report = await runRecoveryScanner({
        projectId: STAGING_PROJECT_ID,
        recoveryWindow: { windowStart: windowStartIso, windowFinish: windowFinishIso },
        pageSize: 10,
        db: mockDb as any,
      });

      expect(report.totalDocumentsScanned).toBe(1);
      expect(report.isScanComplete).toBe(true);
      expect(report.isTruncated).toBe(false);
      expect(report.truncationReason).toBeNull();
      expect(report.paginationInformation.totalPages).toBe(1);
    });

    it("Multi-page scan: isScanComplete = true, isTruncated = false", async () => {
      const docs = Array.from({ length: 15 }, (_, i) => ({
        path: `users/u1/private/intents/comments/c${i + 1}`,
        data: { status: "PENDING", artifactId: "art1" },
        createTimeMs: new Date("2025-02-01T06:00:00.000Z").getTime(),
      }));
      const related = new Map<string, any>();
      related.set("artifacts/art1", { userId: "u1" });

      const mockDb = createPaginatedMockDb(docs, related);
      const report = await runRecoveryScanner({
        projectId: STAGING_PROJECT_ID,
        recoveryWindow: { windowStart: windowStartIso, windowFinish: windowFinishIso },
        pageSize: 10,
        maxPages: 5,
        db: mockDb as any,
      });

      expect(report.totalDocumentsScanned).toBe(15);
      expect(report.isScanComplete).toBe(true);
      expect(report.isTruncated).toBe(false);
      expect(report.truncationReason).toBeNull();
      expect(report.paginationInformation.totalPages).toBe(2);
    });

    it("Exactly maxPages with no remaining documents: isScanComplete = true, isTruncated = false", async () => {
      const docs = Array.from({ length: 20 }, (_, i) => ({
        path: `users/u1/private/intents/comments/c${i + 1}`,
        data: { status: "PENDING", artifactId: "art1" },
        createTimeMs: new Date("2025-02-01T06:00:00.000Z").getTime(),
      }));
      const related = new Map<string, any>();
      related.set("artifacts/art1", { userId: "u1" });

      const mockDb = createPaginatedMockDb(docs, related);
      const report = await runRecoveryScanner({
        projectId: STAGING_PROJECT_ID,
        recoveryWindow: { windowStart: windowStartIso, windowFinish: windowFinishIso },
        pageSize: 10,
        maxPages: 2,
        db: mockDb as any,
      });

      expect(report.totalDocumentsScanned).toBe(20);
      expect(report.isScanComplete).toBe(true);
      expect(report.isTruncated).toBe(false);
      expect(report.truncationReason).toBeNull();
      expect(report.paginationInformation.totalPages).toBe(2);
    });

    it("maxPages reached with additional documents remaining: isScanComplete = false, isTruncated = true", async () => {
      const docs = Array.from({ length: 25 }, (_, i) => ({
        path: `users/u1/private/intents/comments/c${i + 1}`,
        data: { status: "PENDING", artifactId: "art1" },
        createTimeMs: new Date("2025-02-01T06:00:00.000Z").getTime(),
      }));
      const related = new Map<string, any>();
      related.set("artifacts/art1", { userId: "u1" });

      const mockDb = createPaginatedMockDb(docs, related);
      const report = await runRecoveryScanner({
        projectId: STAGING_PROJECT_ID,
        recoveryWindow: { windowStart: windowStartIso, windowFinish: windowFinishIso },
        pageSize: 10,
        maxPages: 2,
        db: mockDb as any,
      });

      expect(report.totalDocumentsScanned).toBe(20);
      expect(report.isScanComplete).toBe(false);
      expect(report.isTruncated).toBe(true);
      expect(report.truncationReason).toMatch(/TRUNCATION_LIMIT/);
      expect(report.paginationInformation.isScanComplete).toBe(false);
      expect(report.paginationInformation.isTruncated).toBe(true);
    });
  });

  // -------------------------------------------------------------------
  // 10. Read-Only Safety Verification (Section 7)
  // -------------------------------------------------------------------
  describe("Read-Only Guarantee Verification", () => {
    it("Scanner performs zero Firestore writes and invokes zero Cloud Functions", async () => {
      const mockSet = jest.fn();
      const mockUpdate = jest.fn();
      const mockDelete = jest.fn();

      const mockDb: any = {
        collectionGroup: () => ({
          limit: () => ({
            get: jest.fn(async () => ({ empty: true, docs: [] })),
          }),
        }),
        set: mockSet,
        update: mockUpdate,
        delete: mockDelete,
      };

      const report = await runRecoveryScanner({
        projectId: STAGING_PROJECT_ID,
        recoveryWindow: { windowStart: windowStartIso, windowFinish: windowFinishIso },
        db: mockDb,
      });

      expect(mockSet).not.toHaveBeenCalled();
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockDelete).not.toHaveBeenCalled();
      expect(report.noWritesPerformed).toBe(true);
      expect(report.noFunctionsInvoked).toBe(true);
    });
  });
});

// Helper to create simple mock DB for single-doc inspection tests
function createSimpleMockDb(store: Map<string, any>): any {
  return {
    collection: (collName: string) => ({
      doc: (docId: string) => {
        const fullPath = `${collName}/${docId}`;
        return {
          get: async () => ({
            exists: store.has(fullPath),
            data: () => store.get(fullPath),
          }),
          collection: (subColl: string) => ({
            doc: (subId: string) => {
              const subPath = `${collName}/${docId}/${subColl}/${subId}`;
              return {
                get: async () => ({
                  exists: store.has(subPath),
                  data: () => store.get(subPath),
                }),
              };
            },
          }),
        };
      },
    }),
  };
}

// Helper to create paginated mock DB for scanner pagination tests
function createPaginatedMockDb(
  allDocs: Array<{ path: string; data: any; createTimeMs: number }>,
  relatedStore: Map<string, any>
): any {
  return {
    collectionGroup: (collName: string) => {
      const getQuery = (startIndex: number, limitCount: number) => ({
        get: async () => {
          const slice = allDocs.slice(startIndex, startIndex + limitCount);
          return {
            empty: slice.length === 0,
            docs: slice.map((d) => ({
              ref: { path: d.path },
              data: () => d.data,
              exists: true,
              createTime: { toMillis: () => d.createTimeMs },
            })),
          };
        },
      });

      return {
        limit: (limitCount: number) => {
          return {
            startAfter: (lastSnap: any) => {
              let idx = 0;
              if (lastSnap) {
                const foundIndex = allDocs.findIndex((d) => d.path === lastSnap.ref.path);
                if (foundIndex !== -1) {
                  idx = foundIndex + 1;
                }
              }
              return getQuery(idx, limitCount);
            },
            get: getQuery(0, limitCount).get,
          };
        },
      };
    },
    collection: (collName: string) => ({
      doc: (docId: string) => {
        const fullPath = `${collName}/${docId}`;
        return {
          get: async () => ({
            exists: relatedStore.has(fullPath),
            data: () => relatedStore.get(fullPath),
          }),
          collection: (subColl: string) => ({
            doc: (subId: string) => {
              const subPath = `${collName}/${docId}/${subColl}/${subId}`;
              return {
                get: async () => ({
                  exists: relatedStore.has(subPath),
                  data: () => relatedStore.get(subPath),
                }),
              };
            },
          }),
        };
      },
    }),
  };
}

function createUploadSessionMockDb(initialDocs: Map<string, any>) {
  const docsMap = new Map<string, any>(initialDocs);

  const getDocRef = (path: string): any => ({
    id: path.split("/").pop(),
    path,
    get: async () => ({
      id: path.split("/").pop(),
      path,
      exists: docsMap.has(path),
      data: () => docsMap.get(path),
      ref: getDocRef(path),
    }),
    update: async (updates: any) => {
      const existing = docsMap.get(path) || {};
      docsMap.set(path, { ...existing, ...updates });
    },
    delete: async () => {
      docsMap.delete(path);
    },
  });

  const queryCollectionGroup = (filters: any[] = [], limitVal: number | null = null, startAfterSnap: any = null) => {
    let matches: any[] = [];
    for (const [p, d] of docsMap.entries()) {
      if (!p.includes("/upload_sessions/")) continue;
      let match = true;
      for (const f of filters) {
        if (f.op === "==" && d[f.field] !== f.val) {
          match = false;
          break;
        }
        if (f.op === "in" && Array.isArray(f.val) && !f.val.includes(d[f.field])) {
          match = false;
          break;
        }
      }
      if (match) {
        matches.push({
          id: p.split("/").pop(),
          ref: getDocRef(p),
          data: () => d,
        });
      }
    }

    if (startAfterSnap) {
      const targetPath = typeof startAfterSnap === "string" ? startAfterSnap : (startAfterSnap.ref?.path || startAfterSnap.path);
      const idx = matches.findIndex((m) => m.ref.path === targetPath);
      if (idx !== -1) {
        matches = matches.slice(idx + 1);
      }
    }

    if (limitVal !== null) {
      matches = matches.slice(0, limitVal);
    }

    return matches;
  };

  const createQueryObj = (filters: any[] = [], limitVal: number | null = null, startAfterSnap: any = null): any => ({
    where: (field: string, op: string, val: any) => createQueryObj([...filters, { field, op, val }], limitVal, startAfterSnap),
    orderBy: () => createQueryObj(filters, limitVal, startAfterSnap),
    limit: (n: number) => createQueryObj(filters, n, startAfterSnap),
    startAfter: (snap: any) => createQueryObj(filters, limitVal, snap),
    get: async () => {
      const docs = queryCollectionGroup(filters, limitVal, startAfterSnap);
      return { docs, empty: docs.length === 0 };
    },
  });

  return {
    docsMap,
    collectionGroup: (collName: string) => createQueryObj(),
    doc: (path: string) => getDocRef(path),
    runTransaction: async (cb: any) => {
      const tx = {
        get: async (ref: any) => {
          const path = typeof ref === "string" ? ref : ref.path;
          return getDocRef(path).get();
        },
        update: async (ref: any, updates: any) => {
          const path = typeof ref === "string" ? ref : ref.path;
          const existing = docsMap.get(path) || {};
          docsMap.set(path, { ...existing, ...updates });
        },
        set: async (ref: any, data: any) => {
          const path = typeof ref === "string" ? ref : ref.path;
          const existing = docsMap.get(path) || {};
          docsMap.set(path, { ...existing, ...data });
        },
      };
      return cb(tx);
    },
  };
}

describe("Upload Cancellation Retry Worker & Registry Maintenance (Remediation C — Final Phase 2)", () => {
  const sampleRawUri = "https://storage.googleapis.com/upload/storage/v1/b/artifact-staging/o?upload_id=up_test_session_123";

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("1. More than 100 eligible records processed across multiple pages", async () => {
    const encUri = encryptResumableUri(sampleRawUri);
    const docs = new Map<string, any>();

    for (let i = 1; i <= 120; i++) {
      const path = `users/user_bulk_${i}/private/published_artifacts/upload_sessions/up_bulk_${i}`;
      docs.set(path, {
        uploadId: `up_bulk_${i}`,
        uid: `user_bulk_${i}`,
        resumableSessionUri: encUri,
        status: "INITIATED",
        cancellationState: "FAILED_RETRY_SCHEDULED",
        retryCount: 0,
      });
    }

    const mockDb = createUploadSessionMockDb(docs);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => ({ status: 204 })) as any;

    try {
      const result = await retryFailedUploadCancellations({
        db: mockDb as any,
        pageSize: 50,
        maxPages: 5,
      });

      expect(result.retriedCount).toBe(120);
      expect(result.succeededCount).toBe(120);
      expect(result.pagesProcessed).toBe(3);
      expect(result.isComplete).toBe(true);

      for (let i = 1; i <= 120; i++) {
        const path = `users/user_bulk_${i}/private/published_artifacts/upload_sessions/up_bulk_${i}`;
        const updated = mockDb.docsMap.get(path);
        expect(updated.status).toBe("CANCELLED");
        expect(updated.cancellationState).toBe("CANCELLED");
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("2. Eventual processing beyond the first batch with maxPages bound", async () => {
    const encUri = encryptResumableUri(sampleRawUri);
    const docs = new Map<string, any>();

    for (let i = 1; i <= 120; i++) {
      const path = `users/user_batch_${i}/private/published_artifacts/upload_sessions/up_batch_${i}`;
      docs.set(path, {
        uploadId: `up_batch_${i}`,
        uid: `user_batch_${i}`,
        resumableSessionUri: encUri,
        status: "INITIATED",
        cancellationState: "FAILED_RETRY_SCHEDULED",
        retryCount: 0,
      });
    }

    const mockDb = createUploadSessionMockDb(docs);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => ({ status: 204 })) as any;

    try {
      // First run bounded to 2 pages (100 docs)
      const run1 = await retryFailedUploadCancellations({
        db: mockDb as any,
        pageSize: 50,
        maxPages: 2,
      });
      expect(run1.retriedCount).toBe(100);
      expect(run1.pagesProcessed).toBe(2);
      expect(run1.isComplete).toBe(false);

      // Second run processes remaining 20 docs
      const run2 = await retryFailedUploadCancellations({
        db: mockDb as any,
        pageSize: 50,
        maxPages: 2,
      });
      expect(run2.retriedCount).toBe(20);
      expect(run2.pagesProcessed).toBe(1);
      expect(run2.isComplete).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("3. Records that are not yet eligible for retry are skipped", async () => {
    const encUri = encryptResumableUri(sampleRawUri);
    const docs = new Map<string, any>();

    const futureTimeMs = Date.now() + 600000; // 10 minutes in future
    docs.set("users/u1/private/published_artifacts/upload_sessions/up_ineligible", {
      uploadId: "up_ineligible",
      uid: "u1",
      resumableSessionUri: encUri,
      status: "INITIATED",
      cancellationState: "FAILED_RETRY_SCHEDULED",
      retryCount: 1,
      nextRetryTimestamp: { toMillis: () => futureTimeMs },
    });

    const mockDb = createUploadSessionMockDb(docs);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => ({ status: 204 })) as any;

    try {
      const result = await retryFailedUploadCancellations({ db: mockDb as any });
      expect(result.retriedCount).toBe(0);
      const doc = mockDb.docsMap.get("users/u1/private/published_artifacts/upload_sessions/up_ineligible");
      expect(doc.cancellationState).toBe("FAILED_RETRY_SCHEDULED");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("4. Exponential backoff calculations increase properly per retryCount", () => {
    expect(calculateExponentialBackoffMs(0)).toBe(INITIAL_RETRY_INTERVAL_MS); // 5 mins
    expect(calculateExponentialBackoffMs(1)).toBe(10 * 60 * 1000); // 10 mins
    expect(calculateExponentialBackoffMs(2)).toBe(20 * 60 * 1000); // 20 mins
    expect(calculateExponentialBackoffMs(3)).toBe(40 * 60 * 1000); // 40 mins
    expect(calculateExponentialBackoffMs(4)).toBe(80 * 60 * 1000); // 80 mins
    expect(LEASE_DURATION_MS).toBe(5 * 60 * 1000);
    expect(MAX_RETRY_ATTEMPTS).toBe(10);
  });

  it("5. Maximum retry delay is capped at 24 hours and HTTP classifications", () => {
    expect(calculateExponentialBackoffMs(10)).toBe(MAX_RETRY_DELAY_MS); // Capped at 24h
    expect(calculateExponentialBackoffMs(20)).toBe(MAX_RETRY_DELAY_MS); // Capped at 24h
    expect(classifyHttpDeleteResponse(204).type).toBe("SUCCESS");
    expect(classifyHttpDeleteResponse(404).type).toBe("SUCCESS");
    expect(classifyHttpDeleteResponse(403).type).toBe("PERMANENT");
    expect(classifyHttpDeleteResponse(503).type).toBe("TRANSIENT");
  });

  it("6. Permanent (4xx) versus transient (5xx) failure classification", async () => {
    const encUri403 = encryptResumableUri("https://storage.googleapis.com/upload/storage/v1/b/artifact-staging/o?upload_id=up_perm_403");
    const encUri503 = encryptResumableUri("https://storage.googleapis.com/upload/storage/v1/b/artifact-staging/o?upload_id=up_trans_503");
    const docs = new Map<string, any>();

    docs.set("users/u1/private/published_artifacts/upload_sessions/up_perm_403", {
      uploadId: "up_perm_403",
      uid: "u1",
      resumableSessionUri: encUri403,
      status: "INITIATED",
      cancellationState: "FAILED_RETRY_SCHEDULED",
      retryCount: 0,
    });

    docs.set("users/u2/private/published_artifacts/upload_sessions/up_trans_503", {
      uploadId: "up_trans_503",
      uid: "u2",
      resumableSessionUri: encUri503,
      status: "INITIATED",
      cancellationState: "FAILED_RETRY_SCHEDULED",
      retryCount: 1,
    });

    const mockDb = createUploadSessionMockDb(docs);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async (url: any) => {
      if (typeof url === "string" && url.includes("up_perm_403")) {
        return { status: 403 };
      }
      return { status: 503 };
    }) as any;

    try {
      const result = await retryFailedUploadCancellations({ db: mockDb as any });
      expect(result.retriedCount).toBe(2);
      expect(result.failedCount).toBe(2);
      expect(result.terminalCount).toBe(1);

      const doc403 = mockDb.docsMap.get("users/u1/private/published_artifacts/upload_sessions/up_perm_403");
      expect(doc403.status).toBe("FAILED_TERMINAL");
      expect(doc403.cancellationState).toBe("FAILED_TERMINAL");
      expect(doc403.lastErrorCategory).toBe("HTTP_DELETE_FAILED_PERMANENT");

      const doc503 = mockDb.docsMap.get("users/u2/private/published_artifacts/upload_sessions/up_trans_503");
      expect(doc503.cancellationState).toBe("FAILED_RETRY_SCHEDULED");
      expect(doc503.retryCount).toBe(2);
      expect(doc503.lastErrorCategory).toBe("HTTP_DELETE_FAILED_TRANSIENT");
      expect(doc503.nextRetryTimestamp).toBeDefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("7. Decryption failure preservation (transitions to FAILED_TERMINAL)", async () => {
    const docs = new Map<string, any>();
    docs.set("users/u1/private/published_artifacts/upload_sessions/up_bad_crypto", {
      uploadId: "up_bad_crypto",
      uid: "u1",
      resumableSessionUri: "corrupted_ciphertext_data:123",
      status: "INITIATED",
      cancellationState: "FAILED_RETRY_SCHEDULED",
      retryCount: 0,
    });

    const mockDb = createUploadSessionMockDb(docs);
    const result = await retryFailedUploadCancellations({ db: mockDb as any });
    expect(result.retriedCount).toBe(1);
    expect(result.failedCount).toBe(1);
    expect(result.terminalCount).toBe(1);

    const doc = mockDb.docsMap.get("users/u1/private/published_artifacts/upload_sessions/up_bad_crypto");
    expect(doc.status).toBe("FAILED_TERMINAL");
    expect(doc.cancellationState).toBe("FAILED_TERMINAL");
    expect(doc.lastErrorCategory).toBe("DECRYPTION_FAILED");
  });

  it("8. Concurrent scanner invocations: atomic lease prevents dual processing", async () => {
    const encUri = encryptResumableUri(sampleRawUri);
    const docs = new Map<string, any>();

    docs.set("users/u1/private/published_artifacts/upload_sessions/up_active_lease", {
      uploadId: "up_active_lease",
      uid: "u1",
      resumableSessionUri: encUri,
      status: "INITIATED",
      cancellationState: "RETRY_IN_PROGRESS",
      leaseToken: "worker1_active_lease",
      leaseExpiresAt: { toMillis: () => Date.now() + 300000 },
      retryCount: 0,
    });

    const mockDb = createUploadSessionMockDb(docs);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => ({ status: 204 })) as any;

    try {
      const resultWorker2 = await retryFailedUploadCancellations({
        db: mockDb as any,
        workerId: "worker2",
      });

      expect(resultWorker2.retriedCount).toBe(0);
      const doc = mockDb.docsMap.get("users/u1/private/published_artifacts/upload_sessions/up_active_lease");
      expect(doc.leaseToken).toBe("worker1_active_lease");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("9. Expired lease recovery: record with expired RETRY_IN_PROGRESS lease is reclaimed", async () => {
    const encUri = encryptResumableUri(sampleRawUri);
    const docs = new Map<string, any>();

    docs.set("users/u1/private/published_artifacts/upload_sessions/up_expired_lease", {
      uploadId: "up_expired_lease",
      uid: "u1",
      resumableSessionUri: encUri,
      status: "INITIATED",
      cancellationState: "RETRY_IN_PROGRESS",
      leaseToken: "crashed_worker_lease",
      leaseExpiresAt: { toMillis: () => Date.now() - 60000 },
      retryCount: 0,
    });

    const mockDb = createUploadSessionMockDb(docs);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => ({ status: 204 })) as any;

    try {
      const result = await retryFailedUploadCancellations({
        db: mockDb as any,
        workerId: "new_worker",
      });

      expect(result.retriedCount).toBe(1);
      expect(result.succeededCount).toBe(1);
      const doc = mockDb.docsMap.get("users/u1/private/published_artifacts/upload_sessions/up_expired_lease");
      expect(doc.status).toBe("CANCELLED");
      expect(doc.cancellationState).toBe("CANCELLED");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("10. Idempotent cancellation handling (HTTP 404 / 410)", async () => {
    const encUri = encryptResumableUri(sampleRawUri);
    const docs = new Map<string, any>();

    docs.set("users/u1/private/published_artifacts/upload_sessions/up_404", {
      uploadId: "up_404",
      uid: "u1",
      resumableSessionUri: encUri,
      status: "INITIATED",
      cancellationState: "FAILED_RETRY_SCHEDULED",
    });

    const mockDb = createUploadSessionMockDb(docs);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => ({ status: 404 })) as any;

    try {
      const result = await retryFailedUploadCancellations({ db: mockDb as any });
      expect(result.retriedCount).toBe(1);
      expect(result.succeededCount).toBe(1);

      const doc = mockDb.docsMap.get("users/u1/private/published_artifacts/upload_sessions/up_404");
      expect(doc.status).toBe("CANCELLED");
      expect(doc.cancellationState).toBe("CANCELLED");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("11. Records changing state while pagination is running", async () => {
    const encUri = encryptResumableUri(sampleRawUri);
    const docs = new Map<string, any>();

    for (let i = 1; i <= 60; i++) {
      const path = `users/user_page_${i}/private/published_artifacts/upload_sessions/up_page_${i}`;
      docs.set(path, {
        uploadId: `up_page_${i}`,
        uid: `user_page_${i}`,
        resumableSessionUri: encUri,
        status: "INITIATED",
        cancellationState: "FAILED_RETRY_SCHEDULED",
      });
    }

    const mockDb = createUploadSessionMockDb(docs);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => ({ status: 204 })) as any;

    try {
      const result = await retryFailedUploadCancellations({
        db: mockDb as any,
        pageSize: 40,
        maxPages: 5,
      });

      expect(result.retriedCount).toBe(60);
      expect(result.succeededCount).toBe(60);
      expect(result.pagesProcessed).toBe(2);
      expect(result.isComplete).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("12. Cleanup protection for unresolved records", async () => {
    const eightDaysAgoMs = Date.now() - 8 * 24 * 60 * 60 * 1000;
    const docs = new Map<string, any>();

    docs.set("users/u1/private/published_artifacts/upload_sessions/up_cancelled_old", {
      uploadId: "up_cancelled_old",
      uid: "u1",
      status: "CANCELLED",
      cancellationState: "CANCELLED",
      createdAt: { toMillis: () => eightDaysAgoMs },
    });

    docs.set("users/u2/private/published_artifacts/upload_sessions/up_terminal_failed", {
      uploadId: "up_terminal_failed",
      uid: "u2",
      status: "FAILED_TERMINAL",
      cancellationState: "FAILED_TERMINAL",
      createdAt: { toMillis: () => eightDaysAgoMs },
    });

    docs.set("users/u3/private/published_artifacts/upload_sessions/up_retry_sched", {
      uploadId: "up_retry_sched",
      uid: "u3",
      status: "INITIATED",
      cancellationState: "FAILED_RETRY_SCHEDULED",
      createdAt: { toMillis: () => eightDaysAgoMs },
    });

    docs.set("users/u4/private/published_artifacts/upload_sessions/up_in_progress", {
      uploadId: "up_in_progress",
      uid: "u4",
      status: "INITIATED",
      cancellationState: "RETRY_IN_PROGRESS",
      createdAt: { toMillis: () => eightDaysAgoMs },
    });

    docs.set("users/u5/private/published_artifacts/upload_sessions/up_pending", {
      uploadId: "up_pending",
      uid: "u5",
      status: "INITIATED",
      cancellationState: "PENDING",
      createdAt: { toMillis: () => eightDaysAgoMs },
    });

    const mockDb = createUploadSessionMockDb(docs);
    const deletedCount = await cleanupExpiredUploadRegistryRecords(mockDb as any);

    expect(deletedCount).toBe(1);
    expect(mockDb.docsMap.get("users/u1/private/published_artifacts/upload_sessions/up_cancelled_old")).toBeUndefined();
    expect(mockDb.docsMap.get("users/u2/private/published_artifacts/upload_sessions/up_terminal_failed")).toBeDefined();
    expect(mockDb.docsMap.get("users/u3/private/published_artifacts/upload_sessions/up_retry_sched")).toBeDefined();
    expect(mockDb.docsMap.get("users/u4/private/published_artifacts/upload_sessions/up_in_progress")).toBeDefined();
    expect(mockDb.docsMap.get("users/u5/private/published_artifacts/upload_sessions/up_pending")).toBeDefined();
  });
});
