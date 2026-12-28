import * as admin from "firebase-admin";
import {FieldValue} from "firebase-admin/firestore";
import {logger} from "../logger";

export interface RateLimitConfig {
  maxCapacity: number;
  refillRatePerMinute: number;
  windowName: string;
}

export interface RateLimitResult {
  allowed: boolean;
  remainingTokens: number;
  waitTimeMs: number;
  rateLimitResetAt: number;
}

/**
 * Transaction-aware rate limiter helper using a Token Bucket algorithm.
 * Operates within an externally supplied Firestore transaction.
 * Stores/updates state in users/{uid}/private/moderation_stats.
 *
 * TRANSACTION READ/WRITE CONTRACT FOR CALLERS:
 * Firestore transactions require all reads across all target documents to be executed
 * before any write operations (set/update/delete) are staged. Calling `checkRateLimitTx`
 * stages a transaction write to the user's moderation_stats document when `allowed` is true.
 * Therefore, future callers MUST complete all other document reads in the transaction
 * (e.g., comment intent, artifact, engagement evidence, public comment, notification)
 * BEFORE invoking `checkRateLimitTx`.
 *
 * @param transaction Supplied Firestore transaction (caller-managed)
 * @param uid User ID for whom rate limit is enforced
 * @param config Rate limit configuration (maxCapacity, refillRatePerMinute, windowName)
 * @param nowMs Optional current timestamp in milliseconds (defaults to Date.now())
 * @returns RateLimitResult with allowed status, remaining tokens, wait time, and reset timestamp.
 */
export async function checkRateLimitTx(
  transaction: admin.firestore.Transaction,
  uid: string,
  config: RateLimitConfig,
  nowMs: number = Date.now()
): Promise<RateLimitResult> {
  const db = admin.firestore();
  const statsRef = db.collection("users").doc(uid)
    .collection("private").doc("moderation_stats");

  // Mandatory requirement: Read moderation statistics through supplied transaction
  const snapshot = await transaction.get(statsRef);
  const data = snapshot.exists ? snapshot.data() : undefined;

  // Defensive numerical sanitization
  const maxCapacity = (typeof config.maxCapacity === "number" && !isNaN(config.maxCapacity) && config.maxCapacity > 0)
    ? config.maxCapacity
    : 10;
  const refillRatePerMinute = (typeof config.refillRatePerMinute === "number" && !isNaN(config.refillRatePerMinute) && config.refillRatePerMinute > 0)
    ? config.refillRatePerMinute
    : 5;
  const windowName = config.windowName || "default";

  const lastUpdateTimestamp = data?.[`${windowName}_lastAt`]?.toMillis();
  const lastUpdate = (typeof lastUpdateTimestamp === "number" && !isNaN(lastUpdateTimestamp) && lastUpdateTimestamp > 0)
    ? lastUpdateTimestamp
    : 0;

  const rawTokens = data?.[`${windowName}_tokens`];
  let storedTokens: number;
  if (typeof rawTokens === "number" && !isNaN(rawTokens) && isFinite(rawTokens)) {
    storedTokens = Math.min(maxCapacity, Math.max(0, rawTokens));
  } else {
    storedTokens = maxCapacity;
  }

  // Refill calculation preserving existing policy
  let currentTokens: number;
  if (lastUpdate === 0) {
    // Missing document or missing lastAt timestamp -> default to full capacity
    currentTokens = maxCapacity;
  } else {
    const elapsedMs = Math.max(0, nowMs - lastUpdate);
    const refill = (elapsedMs / 60000) * refillRatePerMinute;
    currentTokens = Math.min(maxCapacity, storedTokens + refill);
  }

  if (isNaN(currentTokens) || !isFinite(currentTokens)) {
    currentTokens = maxCapacity;
  }

  // Token Bucket Evaluation
  if (currentTokens >= 1) {
    // 1 token available: spend 1 token
    const remainingTokens = Math.max(0, currentTokens - 1);

    // Stage token deduction write in the caller's transaction
    transaction.set(statsRef, {
      [`${windowName}_tokens`]: remainingTokens,
      [`${windowName}_lastAt`]: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});

    // Reset timestamp when bucket reaches full maxCapacity
    const missingForFull = Math.max(0, maxCapacity - remainingTokens);
    const timeToFullMs = Math.ceil((missingForFull / refillRatePerMinute) * 60000);
    const rateLimitResetAt = nowMs + timeToFullMs;

    return {
      allowed: true,
      remainingTokens,
      waitTimeMs: 0,
      rateLimitResetAt,
    };
  } else {
    // Rate-limited: insufficient tokens available
    const missing = 1 - currentTokens;
    const waitTimeMs = Math.ceil((missing / refillRatePerMinute) * 60000);
    const rateLimitResetAt = nowMs + waitTimeMs;

    logger.warn(`[RATE_LIMIT] Blocked ${windowName} for UID=${uid} | Wait=${waitTimeMs}ms`);

    // Mandatory requirement: Do NOT stage a write when rate-limited
    return {
      allowed: false,
      remainingTokens: Math.max(0, currentTokens),
      waitTimeMs,
      rateLimitResetAt,
    };
  }
}

/**
 * Authoritative UID-scoped rate limiter using a Token Bucket algorithm.
 * Standalone wrapper maintaining backward compatibility for existing callers.
 * Creates an independent transaction for legacy non-transactional contexts.
 */
export async function checkRateLimit(
  uid: string,
  config: RateLimitConfig
): Promise<RateLimitResult> {
  const db = admin.firestore();
  try {
    return await db.runTransaction(async (transaction) => {
      return await checkRateLimitTx(transaction, uid, config);
    });
  } catch (e) {
    logger.error(`[RATE_LIMIT] Error for ${config.windowName} | UID=${uid}:`, e);
    // Fail safe: allow the request if the rate limiter itself fails
    return {
      allowed: true,
      remainingTokens: config.maxCapacity,
      waitTimeMs: 0,
      rateLimitResetAt: Date.now(),
    };
  }
}
