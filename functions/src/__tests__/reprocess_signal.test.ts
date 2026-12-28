import functionsTest from "firebase-functions-test";
import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import { parseTimestampKey, onEngagementUpdated } from "../index";
import { FieldValue } from "firebase-admin/firestore";

const testEnv = functionsTest();

const mockBatch = {
  update: jest.fn(),
  set: jest.fn(),
  commit: jest.fn<() => Promise<any>>().mockResolvedValue(true),
};

const mockEngagementRef = {
  update: jest.fn<() => Promise<any>>().mockResolvedValue(true),
  set: jest.fn<() => Promise<any>>().mockResolvedValue(true),
  delete: jest.fn<() => Promise<any>>().mockResolvedValue(true),
};

const createMockDocRef = (id: string) => ({
  id,
  exists: true,
  data: () => ({ createdAt: { toDate: () => new Date() } }),
  ref: { id },
  set: jest.fn(),
  get: jest.fn<() => Promise<any>>().mockResolvedValue({
    exists: true,
    data: () => ({
      durationMs: 60000,
      userId: "creator_123",
      createdAt: { toDate: () => new Date() },
    }),
  }),
  collection: jest.fn(() => ({
    doc: jest.fn((subId: string) => createMockDocRef(subId)),
  })),
});

const mockFirestore: any = {
  collection: jest.fn(() => ({
    doc: jest.fn((id: string) => createMockDocRef(id)),
  })),
  batch: jest.fn(() => mockBatch),
};

jest.mock("firebase-admin", () => {
  const actualAdmin = jest.requireActual("firebase-admin") as any;
  return {
    ...actualAdmin,
    initializeApp: jest.fn(),
    apps: [] as any[],
    firestore: Object.assign(() => mockFirestore, {
      FieldValue: actualAdmin.firestore.FieldValue,
    }),
  };
});

describe("Admin Reprocessing Signal (TEST-STATE-05E.5B)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe("parseTimestampKey Unit Tests", () => {
    it("1. should return null when timestamp is absent (null/undefined)", () => {
      expect(parseTimestampKey(null)).toBeNull();
      expect(parseTimestampKey(undefined)).toBeNull();
    });

    it("2. should parse Firestore Timestamp with seconds and nanoseconds", () => {
      const ts = { seconds: 1700000000, nanoseconds: 500000000 };
      expect(parseTimestampKey(ts)).toBe("1700000000.500000000");
    });

    it("3. should parse private _seconds and _nanoseconds properties", () => {
      const ts = { _seconds: 1700000000, _nanoseconds: 123456789 };
      expect(parseTimestampKey(ts)).toBe("1700000000.123456789");
    });

    it("4. should parse Timestamp/object with toMillis()", () => {
      const ts = { toMillis: () => 1700000000123 };
      expect(parseTimestampKey(ts)).toBe("1700000000123");
    });

    it("5. should parse JS Date objects", () => {
      const date = new Date(1700000000000);
      expect(parseTimestampKey(date)).toBe("1700000000000");
    });

    it("6. should parse numeric timestamps", () => {
      expect(parseTimestampKey(1700000000000)).toBe("1700000000000");
    });

    it("7. should return null for invalid types", () => {
      expect(parseTimestampKey("invalid_string")).toBeNull();
      expect(parseTimestampKey(true)).toBeNull();
      expect(parseTimestampKey([1, 2, 3])).toBeNull();
      expect(parseTimestampKey({ unknown: "prop" })).toBeNull();
      expect(parseTimestampKey(-100)).toBeNull();
      expect(parseTimestampKey(NaN)).toBeNull();
    });

    it("8. should yield identical keys for separate Timestamp objects with same value", () => {
      const ts1 = { seconds: 1700000000, nanoseconds: 500 };
      const ts2 = { seconds: 1700000000, nanoseconds: 500 };
      expect(parseTimestampKey(ts1)).toBe(parseTimestampKey(ts2));
    });

    it("9. should yield different keys for different Timestamp values", () => {
      const ts1 = { seconds: 1700000000, nanoseconds: 500 };
      const ts2 = { seconds: 1700000005, nanoseconds: 500 };
      expect(parseTimestampKey(ts1)).not.toBe(parseTimestampKey(ts2));
    });
  });

  describe("onEngagementUpdated Reprocessing Execution Guard", () => {
    it("1. Both timestamps absent -> return early null (No Reprocessing)", async () => {
      const change = {
        before: { data: () => ({ coverage: Buffer.from([0x00]), hasReachedEnd: false }) },
        after: { data: () => ({ coverage: Buffer.from([0x00]), hasReachedEnd: false }) },
      } as any;

      const wrapped = testEnv.wrap(onEngagementUpdated);
      const res = await wrapped(change, { params: { uid: "u1", artifactId: "a1" } });

      expect(res).toBeNull();
      expect(mockFirestore.collection).not.toHaveBeenCalled();
    });

    it("2. New timestamp added -> Reprocessing requested (executes validation pipeline)", async () => {
      // 100% valid coverage for 60s artifact (12 bits set in Policy V1)
      const validBuffer = Buffer.from([0xFF, 0x0F]);

      const change = {
        before: { data: () => ({ coverage: validBuffer, hasReachedEnd: true, isCommentUnlocked: false }) },
        after: {
          data: () => ({
            coverage: validBuffer,
            hasReachedEnd: true,
            isCommentUnlocked: false,
            reprocessRequestedAt: { seconds: 1700000000, nanoseconds: 0 },
          }),
          createTime: { toMillis: () => Date.now() - 10000 },
          ref: mockEngagementRef,
        },
      } as any;

      const wrapped = testEnv.wrap(onEngagementUpdated);
      await wrapped(change, { params: { uid: "u1", artifactId: "a1" } });

      expect(mockBatch.update).toHaveBeenCalled();
      const updates = mockBatch.update.mock.calls[0][1] as any;
      expect(updates.isCommentUnlocked).toBe(true);
      expect(updates.reprocessRequestedAt).toEqual(FieldValue.delete());
    });

    it("3. Same timestamp value in separate objects -> No Reprocessing (early return)", async () => {
      const tsVal = { seconds: 1700000000, nanoseconds: 0 };
      const change = {
        before: { data: () => ({ coverage: Buffer.from([0x00]), hasReachedEnd: false, reprocessRequestedAt: tsVal }) },
        after: { data: () => ({ coverage: Buffer.from([0x00]), hasReachedEnd: false, reprocessRequestedAt: { ...tsVal } }) },
      } as any;

      const wrapped = testEnv.wrap(onEngagementUpdated);
      const res = await wrapped(change, { params: { uid: "u1", artifactId: "a1" } });

      expect(res).toBeNull();
      expect(mockBatch.update).not.toHaveBeenCalled();
    });

    it("4. Different timestamp values -> Reprocessing requested", async () => {
      const validBuffer = Buffer.from([0xFF, 0x0F]);
      const change = {
        before: {
          data: () => ({
            coverage: validBuffer,
            hasReachedEnd: true,
            isCommentUnlocked: false,
            reprocessRequestedAt: { seconds: 1700000000, nanoseconds: 0 },
          }),
        },
        after: {
          data: () => ({
            coverage: validBuffer,
            hasReachedEnd: true,
            isCommentUnlocked: false,
            reprocessRequestedAt: { seconds: 1700000010, nanoseconds: 0 },
          }),
          createTime: { toMillis: () => Date.now() - 10000 },
          ref: mockEngagementRef,
        },
      } as any;

      const wrapped = testEnv.wrap(onEngagementUpdated);
      await wrapped(change, { params: { uid: "u1", artifactId: "a1" } });

      expect(mockBatch.update).toHaveBeenCalled();
      const updates = mockBatch.update.mock.calls[0][1] as any;
      expect(updates.reprocessRequestedAt).toEqual(FieldValue.delete());
    });

    it("5. Timestamp removed -> No Reprocessing (early return)", async () => {
      const change = {
        before: {
          data: () => ({
            coverage: Buffer.from([0x00]),
            hasReachedEnd: false,
            reprocessRequestedAt: { seconds: 1700000000, nanoseconds: 0 },
          }),
        },
        after: {
          data: () => ({
            coverage: Buffer.from([0x00]),
            hasReachedEnd: false,
          }),
        },
      } as any;

      const wrapped = testEnv.wrap(onEngagementUpdated);
      const res = await wrapped(change, { params: { uid: "u1", artifactId: "a1" } });

      expect(res).toBeNull();
      expect(mockBatch.update).not.toHaveBeenCalled();
    });

    it("6. Invalid timestamp type -> safely ignored / rejected (early return)", async () => {
      const change = {
        before: { data: () => ({ coverage: Buffer.from([0x00]), hasReachedEnd: false }) },
        after: {
          data: () => ({
            coverage: Buffer.from([0x00]),
            hasReachedEnd: false,
            reprocessRequestedAt: "invalid_string_timestamp",
          }),
        },
      } as any;

      const wrapped = testEnv.wrap(onEngagementUpdated);
      const res = await wrapped(change, { params: { uid: "u1", artifactId: "a1" } });

      expect(res).toBeNull();
      expect(mockBatch.update).not.toHaveBeenCalled();
    });

    it("7. Coverage changed without signal -> existing path preserved", async () => {
      const change = {
        before: { data: () => ({ coverage: Buffer.from([0x00]), hasReachedEnd: false }) },
        after: {
          data: () => ({
            coverage: Buffer.from([0xFF, 0x0F]),
            hasReachedEnd: true,
            isCommentUnlocked: false,
          }),
          createTime: { toMillis: () => Date.now() - 10000 },
          ref: mockEngagementRef,
        },
      } as any;

      const wrapped = testEnv.wrap(onEngagementUpdated);
      await wrapped(change, { params: { uid: "u1", artifactId: "a1" } });

      expect(mockBatch.update).toHaveBeenCalled();
      const updates = mockBatch.update.mock.calls[0][1] as any;
      expect(updates.isCommentUnlocked).toBe(true);
    });

    it("8. End state changed without signal -> existing path preserved", async () => {
      const validBuffer = Buffer.from([0xFF, 0x0F]);
      const change = {
        before: { data: () => ({ coverage: validBuffer, hasReachedEnd: false }) },
        after: {
          data: () => ({
            coverage: validBuffer,
            hasReachedEnd: true,
            isCommentUnlocked: false,
          }),
          createTime: { toMillis: () => Date.now() - 10000 },
          ref: mockEngagementRef,
        },
      } as any;

      const wrapped = testEnv.wrap(onEngagementUpdated);
      await wrapped(change, { params: { uid: "u1", artifactId: "a1" } });

      expect(mockBatch.update).toHaveBeenCalled();
    });

    it("9. Metadata-only update (e.g. lastPositionMs) -> early return preserved", async () => {
      const change = {
        before: { data: () => ({ coverage: Buffer.from([0x00]), hasReachedEnd: false, lastPositionMs: 1000 }) },
        after: { data: () => ({ coverage: Buffer.from([0x00]), hasReachedEnd: false, lastPositionMs: 2000 }) },
      } as any;

      const wrapped = testEnv.wrap(onEngagementUpdated);
      const res = await wrapped(change, { params: { uid: "u1", artifactId: "a1" } });

      expect(res).toBeNull();
      expect(mockBatch.update).not.toHaveBeenCalled();
    });

    it("10. Invalid evidence with reprocessing signal -> does NOT unlock comments, removes signal", async () => {
      // 0 coverage bytes (0%)
      const invalidBuffer = Buffer.from([0x00, 0x00]);
      const change = {
        before: { data: () => ({ coverage: invalidBuffer, hasReachedEnd: false, isCommentUnlocked: false }) },
        after: {
          data: () => ({
            coverage: invalidBuffer,
            hasReachedEnd: false,
            isCommentUnlocked: false,
            reprocessRequestedAt: { seconds: 1700000000, nanoseconds: 0 },
          }),
          createTime: { toMillis: () => Date.now() - 10000 },
          ref: mockEngagementRef,
        },
      } as any;

      const wrapped = testEnv.wrap(onEngagementUpdated);
      await wrapped(change, { params: { uid: "u1", artifactId: "a1" } });

      expect(mockBatch.update).toHaveBeenCalled();
      const updates = mockBatch.update.mock.calls[0][1] as any;

      // CRITICAL ASSERTION: isCommentUnlocked must NOT be true for invalid evidence!
      expect(updates.isCommentUnlocked).toBeUndefined();
      // Reprocessing signal MUST still be acknowledged and removed
      expect(updates.reprocessRequestedAt).toEqual(FieldValue.delete());
    });
  });
});
