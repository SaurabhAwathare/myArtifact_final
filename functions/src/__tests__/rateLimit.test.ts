import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import { checkRateLimit, checkRateLimitTx, RateLimitConfig } from "../util/moderation/rateLimit";

const mockStatsDocRef = { id: "moderation_stats" };
const mockPrivateCollectionRef = {
  doc: jest.fn(() => mockStatsDocRef),
};
const mockUserDocRef = {
  collection: jest.fn(() => mockPrivateCollectionRef),
};
const mockUsersCollectionRef = {
  doc: jest.fn(() => mockUserDocRef),
};
const mockRunTransaction = jest.fn<any>();

const mockFirestore = {
  collection: jest.fn(() => mockUsersCollectionRef),
  doc: jest.fn(),
  runTransaction: mockRunTransaction,
};

jest.mock("firebase-admin", () => {
  return {
    initializeApp: jest.fn(),
    apps: [] as any[],
    firestore: Object.assign(() => mockFirestore, {
      FieldValue: {
        serverTimestamp: () => ({ timestamp: "SERVER_TIMESTAMP" }),
      },
    }),
  };
});

describe("Transactional Rate Limiter (checkRateLimitTx & checkRateLimit)", () => {
  const uid = "test_user_123";
  const commentConfig: RateLimitConfig = {
    maxCapacity: 10,
    refillRatePerMinute: 5,
    windowName: "comment",
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("1. Missing statistics document: defaults to maxCapacity and deducts 1 token", async () => {
    const mockTransaction = {
      get: jest.fn<any>().mockResolvedValue({
        exists: false,
        data: () => undefined,
      }),
      set: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    } as any;

    const nowMs = 1000000;
    const result = await checkRateLimitTx(mockTransaction, uid, commentConfig, nowMs);

    expect(result.allowed).toBe(true);
    expect(result.remainingTokens).toBe(9); // 10 - 1
    expect(result.waitTimeMs).toBe(0);
    // Rate limit reset to max (10 tokens): 1 token missing -> 12000ms
    expect(result.rateLimitResetAt).toBe(nowMs + 12000);

    // Verify read occurred through supplied transaction
    expect(mockTransaction.get).toHaveBeenCalledTimes(1);
    expect(mockTransaction.get).toHaveBeenCalledWith(mockStatsDocRef);
    // Verify write was staged in supplied transaction
    expect(mockTransaction.set).toHaveBeenCalledTimes(1);
    expect(mockTransaction.set).toHaveBeenCalledWith(
      mockStatsDocRef,
      expect.objectContaining({
        comment_tokens: 9,
      }),
      { merge: true }
    );
  });

  it("2. Existing token balance: reads stored tokens and deducts 1 token", async () => {
    const nowMs = 2000000;
    const mockTransaction = {
      get: jest.fn<any>().mockResolvedValue({
        exists: true,
        data: () => ({
          comment_tokens: 5,
          comment_lastAt: { toMillis: () => nowMs }, // zero elapsed time
        }),
      }),
      set: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    } as any;

    const result = await checkRateLimitTx(mockTransaction, uid, commentConfig, nowMs);

    expect(result.allowed).toBe(true);
    expect(result.remainingTokens).toBe(4); // 5 - 1
    expect(result.waitTimeMs).toBe(0);
    expect(mockTransaction.set).toHaveBeenCalledWith(
      mockStatsDocRef,
      expect.objectContaining({ comment_tokens: 4 }),
      { merge: true }
    );
  });

  it("3. Sufficient token capacity: exactly 1 token remaining -> allowed: true, remaining: 0", async () => {
    const nowMs = 3000000;
    const mockTransaction = {
      get: jest.fn<any>().mockResolvedValue({
        exists: true,
        data: () => ({
          comment_tokens: 1,
          comment_lastAt: { toMillis: () => nowMs },
        }),
      }),
      set: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    } as any;

    const result = await checkRateLimitTx(mockTransaction, uid, commentConfig, nowMs);

    expect(result.allowed).toBe(true);
    expect(result.remainingTokens).toBe(0);
    expect(result.waitTimeMs).toBe(0);
    expect(mockTransaction.set).toHaveBeenCalledWith(
      mockStatsDocRef,
      expect.objectContaining({ comment_tokens: 0 }),
      { merge: true }
    );
  });

  it("4. Insufficient token capacity: 0.4 tokens -> allowed: false, waitTime calculated", async () => {
    const nowMs = 4000000;
    const mockTransaction = {
      get: jest.fn<any>().mockResolvedValue({
        exists: true,
        data: () => ({
          comment_tokens: 0.4,
          comment_lastAt: { toMillis: () => nowMs },
        }),
      }),
      set: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    } as any;

    const result = await checkRateLimitTx(mockTransaction, uid, commentConfig, nowMs);

    expect(result.allowed).toBe(false);
    expect(result.remainingTokens).toBe(0.4);
    // Missing 0.6 tokens at 5 tokens/min (1 token per 12000ms) => 0.6 * 12000 = 7200ms
    expect(result.waitTimeMs).toBe(7200);
    expect(result.rateLimitResetAt).toBe(nowMs + 7200);

    // CRITICAL REQUIREMENT: No write staged when rate limited
    expect(mockTransaction.set).not.toHaveBeenCalled();
  });

  it("5. Correct refill calculation: 30s elapsed with 10 tokens/min refill adds 5 tokens", async () => {
    const lastAtMs = 1000000;
    const nowMs = 1030000; // +30 seconds
    const followConfig: RateLimitConfig = {
      maxCapacity: 20,
      refillRatePerMinute: 10,
      windowName: "follow",
    };

    const mockTransaction = {
      get: jest.fn<any>().mockResolvedValue({
        exists: true,
        data: () => ({
          follow_tokens: 2,
          follow_lastAt: { toMillis: () => lastAtMs },
        }),
      }),
      set: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    } as any;

    const result = await checkRateLimitTx(mockTransaction, uid, followConfig, nowMs);

    // Initial 2 + refill 5 = 7 tokens before spend. Spend 1 token => 6 remaining.
    expect(result.allowed).toBe(true);
    expect(result.remainingTokens).toBe(6);
    expect(mockTransaction.set).toHaveBeenCalledWith(
      mockStatsDocRef,
      expect.objectContaining({ follow_tokens: 6 }),
      { merge: true }
    );
  });

  it("6. Maximum capacity enforcement: refill cannot exceed maxCapacity", async () => {
    const lastAtMs = 1000000;
    const nowMs = 1000000 + 600000; // 10 minutes elapsed
    const mockTransaction = {
      get: jest.fn<any>().mockResolvedValue({
        exists: true,
        data: () => ({
          comment_tokens: 8,
          comment_lastAt: { toMillis: () => lastAtMs },
        }),
      }),
      set: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    } as any;

    const result = await checkRateLimitTx(mockTransaction, uid, commentConfig, nowMs);

    // Refill would be 8 + 50 = 58, but capped at 10. Deduct 1 token => 9.
    expect(result.allowed).toBe(true);
    expect(result.remainingTokens).toBe(9);
  });

  it("7. Correct wait-time calculation: rounds waitTimeMs up (Math.ceil)", async () => {
    const nowMs = 5000000;
    const mockTransaction = {
      get: jest.fn<any>().mockResolvedValue({
        exists: true,
        data: () => ({
          comment_tokens: 0,
          comment_lastAt: { toMillis: () => nowMs },
        }),
      }),
      set: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    } as any;

    const result = await checkRateLimitTx(mockTransaction, uid, commentConfig, nowMs);

    expect(result.allowed).toBe(false);
    // Missing 1.0 token at 5 tokens/min = 12000 ms
    expect(result.waitTimeMs).toBe(12000);
    expect(result.rateLimitResetAt).toBe(nowMs + 12000);
    expect(mockTransaction.set).not.toHaveBeenCalled();
  });

  it("8. No deduction when rate-limited: double check zero tokens", async () => {
    const nowMs = 6000000;
    const mockTransaction = {
      get: jest.fn<any>().mockResolvedValue({
        exists: true,
        data: () => ({
          comment_tokens: 0.1,
          comment_lastAt: { toMillis: () => nowMs },
        }),
      }),
      set: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    } as any;

    const result = await checkRateLimitTx(mockTransaction, uid, commentConfig, nowMs);

    expect(result.allowed).toBe(false);
    expect(result.remainingTokens).toBe(0.1);
    expect(mockTransaction.set).not.toHaveBeenCalled();
  });

  it("9. Fractional token handling: spends 1 token from 2.5, leaving 1.5", async () => {
    const nowMs = 7000000;
    const mockTransaction = {
      get: jest.fn<any>().mockResolvedValue({
        exists: true,
        data: () => ({
          comment_tokens: 2.5,
          comment_lastAt: { toMillis: () => nowMs },
        }),
      }),
      set: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    } as any;

    const result = await checkRateLimitTx(mockTransaction, uid, commentConfig, nowMs);

    expect(result.allowed).toBe(true);
    expect(result.remainingTokens).toBe(1.5);
    expect(mockTransaction.set).toHaveBeenCalledWith(
      mockStatsDocRef,
      expect.objectContaining({ comment_tokens: 1.5 }),
      { merge: true }
    );
  });

  it("10. Invalid numerical inputs: NaN values, negative elapsed time handled safely", async () => {
    const lastAtMs = 8000000;
    const nowMs = 7000000; // Negative elapsed time (clock skew)
    const mockTransaction = {
      get: jest.fn<any>().mockResolvedValue({
        exists: true,
        data: () => ({
          comment_tokens: NaN,
          comment_lastAt: { toMillis: () => lastAtMs },
        }),
      }),
      set: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    } as any;

    const result = await checkRateLimitTx(mockTransaction, uid, commentConfig, nowMs);

    // Corrupt tokens NaN defaults safely to maxCapacity (10), spend 1 -> 9
    expect(result.allowed).toBe(true);
    expect(result.remainingTokens).toBe(9);
    expect(mockTransaction.set).toHaveBeenCalledWith(
      mockStatsDocRef,
      expect.objectContaining({ comment_tokens: 9 }),
      { merge: true }
    );
  });

  it("11. Transaction callback retry behavior: re-evaluates updated snapshot on retry", async () => {
    let attempt = 0;
    const mockTransaction = {
      get: jest.fn<any>().mockImplementation(async () => {
        attempt++;
        if (attempt === 1) {
          // Attempt 1: 0 tokens (rate limited)
          return {
            exists: true,
            data: () => ({
              comment_tokens: 0,
              comment_lastAt: { toMillis: () => 1000000 },
            }),
          };
        } else {
          // Attempt 2 (retry): refilled to 5 tokens
          return {
            exists: true,
            data: () => ({
              comment_tokens: 5,
              comment_lastAt: { toMillis: () => 1000000 },
            }),
          };
        }
      }),
      set: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    } as any;

    // Attempt 1
    const res1 = await checkRateLimitTx(mockTransaction, uid, commentConfig, 1000000);
    expect(res1.allowed).toBe(false);

    // Attempt 2 (Simulated Retry)
    const res2 = await checkRateLimitTx(mockTransaction, uid, commentConfig, 1000000);
    expect(res2.allowed).toBe(true);
    expect(res2.remainingTokens).toBe(4);
  });

  it("12. Existing caller compatibility: checkRateLimit wrapper executes through db.runTransaction", async () => {
    const now = Date.now();
    mockRunTransaction.mockImplementationOnce(async (cb: any) => {
      const transaction = {
        get: jest.fn<any>().mockResolvedValue({
          exists: true,
          data: () => ({
            comment_tokens: 8,
            comment_lastAt: { toMillis: () => now },
          }),
        }),
        set: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      };
      return cb(transaction);
    });

    const result = await checkRateLimit(uid, commentConfig);

    expect(result.allowed).toBe(true);
    expect(result.remainingTokens).toBeCloseTo(7, 3);
    expect(result.waitTimeMs).toBe(0);
    expect(mockRunTransaction).toHaveBeenCalledTimes(1);
  });
});
