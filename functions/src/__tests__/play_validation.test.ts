import { describe, it, expect } from "@jest/globals";
import {
  isValidQualifiedCounter,
  isCounterExhausted,
  validateArtifactPlayEvent,
  MIN_QUALIFIED_PLAYBACK_MS,
  MAX_OFFLINE_SYNC_WINDOW_MS,
  MAX_FUTURE_CLOCK_SKEW_MS,
} from "../util/validation/play_event";

function createMockTimestamp(ms: number) {
  return {
    toMillis: () => ms,
    seconds: Math.floor(ms / 1000),
    nanoseconds: (ms % 1000) * 1e6,
  };
}

describe("Milestone 2: Counter Integrity & Event Validation", () => {
  describe("Counter Integrity (isValidQualifiedCounter & isCounterExhausted)", () => {
    it("handles missing counter (undefined) as valid (legacy compatibility)", () => {
      expect(isValidQualifiedCounter(undefined)).toBe(true);
    });

    it("handles zero (0) as valid", () => {
      expect(isValidQualifiedCounter(0)).toBe(true);
    });

    it("handles positive integer as valid", () => {
      expect(isValidQualifiedCounter(1)).toBe(true);
      expect(isValidQualifiedCounter(42)).toBe(true);
      expect(isValidQualifiedCounter(1000000)).toBe(true);
    });

    it("rejects negative integer", () => {
      expect(isValidQualifiedCounter(-1)).toBe(false);
      expect(isValidQualifiedCounter(-100)).toBe(false);
    });

    it("rejects fractional / floating point numbers", () => {
      expect(isValidQualifiedCounter(1.5)).toBe(false);
      expect(isValidQualifiedCounter(0.1)).toBe(false);
      expect(isValidQualifiedCounter(10.0001)).toBe(false);
    });

    it("rejects NaN", () => {
      expect(isValidQualifiedCounter(NaN)).toBe(false);
    });

    it("rejects Infinity and -Infinity", () => {
      expect(isValidQualifiedCounter(Infinity)).toBe(false);
      expect(isValidQualifiedCounter(-Infinity)).toBe(false);
    });

    it("rejects strings", () => {
      expect(isValidQualifiedCounter("0")).toBe(false);
      expect(isValidQualifiedCounter("10")).toBe(false);
      expect(isValidQualifiedCounter("")).toBe(false);
    });

    it("rejects booleans", () => {
      expect(isValidQualifiedCounter(true)).toBe(false);
      expect(isValidQualifiedCounter(false)).toBe(false);
    });

    it("rejects null", () => {
      expect(isValidQualifiedCounter(null)).toBe(false);
    });

    it("rejects objects and arrays", () => {
      expect(isValidQualifiedCounter({})).toBe(false);
      expect(isValidQualifiedCounter([])).toBe(false);
      expect(isValidQualifiedCounter([1])).toBe(false);
      expect(isValidQualifiedCounter({ count: 1 })).toBe(false);
    });

    it("validates maximum safe integer format but flags as exhausted before increment", () => {
      expect(isValidQualifiedCounter(Number.MAX_SAFE_INTEGER)).toBe(true);
      expect(isCounterExhausted(Number.MAX_SAFE_INTEGER)).toBe(true);
      expect(isCounterExhausted(Number.MAX_SAFE_INTEGER - 1)).toBe(false);
      expect(isCounterExhausted(0)).toBe(false);
    });
  });

  describe("Event Validation (validateArtifactPlayEvent)", () => {
    const fixedNowMs = 1700000000000;
    const validUserId = "user_123";
    const validArtifactId = "art_456";
    const validSessionIdentity = "session_789";
    const validPlayId = `play_${validUserId}_${validSessionIdentity}`;

    function createValidPayload(overrides?: Record<string, unknown>) {
      return {
        playId: validPlayId,
        userId: validUserId,
        artifactId: validArtifactId,
        sessionIdentity: validSessionIdentity,
        playbackDurationMs: MIN_QUALIFIED_PLAYBACK_MS,
        clientOccurredAt: createMockTimestamp(fixedNowMs - 60000), // 1 min ago
        serverReceivedAt: createMockTimestamp(fixedNowMs),
        ...overrides,
      };
    }

    it("accepts a completely valid event payload", () => {
      const payload = createValidPayload();
      const result = validateArtifactPlayEvent(validPlayId, payload, { nowMs: fixedNowMs });
      expect(result.valid).toBe(true);
      if (result.valid) {
        expect(result.data.playId).toBe(validPlayId);
        expect(result.data.playbackDurationMs).toBe(10000);
      }
    });

    it("rejects malformed payload (null, non-object, array)", () => {
      expect(validateArtifactPlayEvent(validPlayId, null).valid).toBe(false);
      expect(validateArtifactPlayEvent(validPlayId, "string").valid).toBe(false);
      expect(validateArtifactPlayEvent(validPlayId, [createValidPayload()]).valid).toBe(false);
    });

    it("rejects payload missing a required field", () => {
      const payload = createValidPayload();
      delete (payload as any).sessionIdentity;
      const result = validateArtifactPlayEvent(validPlayId, payload);
      expect(result.valid).toBe(false);
      expect((result as any).reason).toBe("EXACT_FIELD_SET_VIOLATION");
    });

    it("rejects payload with extra unexpected fields", () => {
      const payload = createValidPayload({ extraField: "not_allowed" });
      const result = validateArtifactPlayEvent(validPlayId, payload);
      expect(result.valid).toBe(false);
      expect((result as any).reason).toBe("EXACT_FIELD_SET_VIOLATION");
    });

    it("rejects incorrect document ID mismatch with data.playId", () => {
      const payload = createValidPayload();
      const result = validateArtifactPlayEvent("different_doc_id", payload);
      expect(result.valid).toBe(false);
      expect((result as any).reason).toBe("DOCUMENT_ID_MISMATCH");
    });

    it("rejects non-deterministic playId construction", () => {
      const badPlayId = "play_arbitrary_random_string";
      const payload = createValidPayload({ playId: badPlayId });
      const result = validateArtifactPlayEvent(badPlayId, payload);
      expect(result.valid).toBe(false);
      expect((result as any).reason).toBe("NON_DETERMINISTIC_PLAY_ID");
    });

    it("rejects invalid identifier characters and lengths", () => {
      // Empty string
      expect(validateArtifactPlayEvent("", createValidPayload({ playId: "", userId: "" })).valid).toBe(false);
      // Illegal characters (spaces, special chars)
      const badUser = "user with space";
      const id = `play_${badUser}_${validSessionIdentity}`;
      expect(validateArtifactPlayEvent(id, createValidPayload({ playId: id, userId: badUser })).valid).toBe(false);
      // Exceeds 128 characters
      const longId = "a".repeat(129);
      const longPlayId = `play_${longId}_${validSessionIdentity}`;
      expect(validateArtifactPlayEvent(longPlayId, createValidPayload({ playId: longPlayId, userId: longId })).valid).toBe(false);
    });

    it("rejects duration less than 10,000 milliseconds", () => {
      const payload = createValidPayload({ playbackDurationMs: 9999 });
      const result = validateArtifactPlayEvent(validPlayId, payload);
      expect(result.valid).toBe(false);
      expect((result as any).reason).toBe("INVALID_PLAYBACK_DURATION");
    });

    it("rejects fractional or non-safe integer duration", () => {
      expect(validateArtifactPlayEvent(validPlayId, createValidPayload({ playbackDurationMs: 10000.5 })).valid).toBe(false);
      expect(validateArtifactPlayEvent(validPlayId, createValidPayload({ playbackDurationMs: "10000" })).valid).toBe(false);
      expect(validateArtifactPlayEvent(validPlayId, createValidPayload({ playbackDurationMs: NaN })).valid).toBe(false);
    });

    it("rejects invalid timestamp types", () => {
      expect(validateArtifactPlayEvent(validPlayId, createValidPayload({ clientOccurredAt: "2026-01-01" })).valid).toBe(false);
      expect(validateArtifactPlayEvent(validPlayId, createValidPayload({ serverReceivedAt: 12345678 })).valid).toBe(false);
      expect(validateArtifactPlayEvent(validPlayId, createValidPayload({ clientOccurredAt: null })).valid).toBe(false);
    });

    it("rejects clientOccurredAt older than 30 days relative to serverReceivedAt", () => {
      const tooOldMs = fixedNowMs - (MAX_OFFLINE_SYNC_WINDOW_MS + 1000);
      const payload = createValidPayload({
        clientOccurredAt: createMockTimestamp(tooOldMs),
        serverReceivedAt: createMockTimestamp(fixedNowMs),
      });
      const result = validateArtifactPlayEvent(validPlayId, payload, { nowMs: fixedNowMs });
      expect(result.valid).toBe(false);
      expect((result as any).reason).toBe("CLIENT_OCCURRED_TOO_OLD");
    });

    it("rejects clientOccurredAt in future beyond 5 minutes clock skew relative to serverReceivedAt", () => {
      const tooFarFutureMs = fixedNowMs + (MAX_FUTURE_CLOCK_SKEW_MS + 1000);
      const payload = createValidPayload({
        clientOccurredAt: createMockTimestamp(tooFarFutureMs),
        serverReceivedAt: createMockTimestamp(fixedNowMs),
      });
      const result = validateArtifactPlayEvent(validPlayId, payload, { nowMs: fixedNowMs });
      expect(result.valid).toBe(false);
      expect((result as any).reason).toBe("CLIENT_OCCURRED_IN_FUTURE");
    });

    it("rejects serverReceivedAt in the future beyond clock skew", () => {
      const futureServerMs = fixedNowMs + (MAX_FUTURE_CLOCK_SKEW_MS + 5000);
      const payload = createValidPayload({
        clientOccurredAt: createMockTimestamp(futureServerMs),
        serverReceivedAt: createMockTimestamp(futureServerMs),
      });
      const result = validateArtifactPlayEvent(validPlayId, payload, { nowMs: fixedNowMs });
      expect(result.valid).toBe(false);
      expect((result as any).reason).toBe("SERVER_RECEIVED_IN_FUTURE");
    });
  });
});
