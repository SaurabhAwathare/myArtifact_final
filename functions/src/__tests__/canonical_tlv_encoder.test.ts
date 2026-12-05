import { describe, it, expect } from "@jest/globals";
import { encodeCanonicalTlv, CanonicalTlvFields } from "../util/canonicalTlvEncoder";
import * as crypto from "crypto";

describe("Canonical TLV Encoder", () => {
  it("encodes verified v4_1 test vector with exact 215 byte length and SHA-256 digest", () => {
    const fields: CanonicalTlvFields = {
      uid: "user_test_123",
      activeSessionId: "sess_abc",
      deviceKeyId: "key_def",
      operationName: "FINALIZE_PUBLISH",
      operationVersion: "v1",
      endpoint: "finalizePublish",
      timestamp: "1716000000000",
      nonce: "12345678-1234-1234-1234-123456789abc",
      payloadHash: "b309b25f815da8714d0040e953ce0ca902692f22ebd5538d3b811f7e448b671b",
    };

    const buf = encodeCanonicalTlv(fields);
    expect(buf.length).toBe(215);

    const expectedString =
      "S13:user_test_123\n" +
      "S8:sess_abc\n" +
      "S7:key_def\n" +
      "S16:FINALIZE_PUBLISH\n" +
      "S2:v1\n" +
      "S15:finalizePublish\n" +
      "S13:1716000000000\n" +
      "S36:12345678-1234-1234-1234-123456789abc\n" +
      "S64:b309b25f815da8714d0040e953ce0ca902692f22ebd5538d3b811f7e448b671b";

    expect(buf.toString("utf8")).toBe(expectedString);

    const digest = crypto.createHash("sha256").update(buf).digest("hex");
    expect(digest).toBe("caffbdf32babfa42877c153929ff70c021495311181aa8f9742ee09d6a20a592");
  });

  it("encodes null payload hash as N", () => {
    const fields: CanonicalTlvFields = {
      uid: "user_123",
      activeSessionId: "sess_123",
      deviceKeyId: "key_123",
      operationName: "TEST",
      operationVersion: "v1",
      endpoint: "test",
      timestamp: "1000",
      nonce: "nonce_123",
      payloadHash: null,
    };

    const buf = encodeCanonicalTlv(fields);
    const lines = buf.toString("utf8").split("\n");
    expect(lines.length).toBe(9);
    expect(lines[8]).toBe("N");
  });

  it("normalizes Unicode combining characters to NFC in TLV fields", () => {
    const fields: CanonicalTlvFields = {
      uid: "user_cafe\u0301",
      activeSessionId: "sess_abc",
      deviceKeyId: "key_def",
      operationName: "TEST",
      operationVersion: "v1",
      endpoint: "test",
      timestamp: "1000",
      nonce: "nonce_123",
      payloadHash: null,
    };

    const buf = encodeCanonicalTlv(fields);
    const lines = buf.toString("utf8").split("\n");
    expect(lines[0]).toBe("S10:user_café");
  });
});
