import { describe, it, expect } from "@jest/globals";
import { encodeCanonicalTlv, CanonicalTlvFields } from "../util/canonicalTlvEncoder";
import { verifyDeviceSignature } from "../util/deviceSignatureVerifier";
import {
  serializeCanonicalJson,
  serializeCanonicalJsonToBuffer,
  computeCanonicalJsonDigest,
} from "../util/canonicalJsonSerializer";
import * as crypto from "crypto";

describe("P0 Phase 1 Cross-Runtime Parity Verification", () => {
  const testVectorPublicKeyBase64 =
    "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEUVw9brnjlrkE0/7Kf1T9zQzB6Ze/N13KUVrQpsO0A19FNr46UPMY+/mlR1kCoiFQK+8NV+CMU7LMClbxfZ+TVA==";

  const testVectorSignatureBase64 =
    "MEYCIQDbtVbVecn1H2qjfsIPXe8bynx8oGuyNYiaRIBGEteeGQIhAIUITCDAqnJw3QSxpioWl8DWdGKRa1hpfbxoXHRGoURQ";

  const testVectorFields: CanonicalTlvFields = {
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

  it("1. TLV Byte Buffer matches bit-for-bit with Java/Kotlin output", () => {
    const buf = encodeCanonicalTlv(testVectorFields);
    expect(buf.length).toBe(215);

    const hexBuf = buf.toString("hex");
    const expectedHex =
      "5331333a757365725f746573745f3132330a53383a736573735f6162630a53373a6b65795f6465660a5331363a46494e414c495a455f5055424c4953480a53323a76310a5331353a66696e616c697a655075626c6973680a5331333a313731363030303030303030300a5333363a31323334353637382d313233342d313233342d313233342d3132333435363738396162630a5336343a62333039623235663831356461383731346430303430653935336365306361393032363932663232656264353533386433623831316637653434386236373162";

    expect(hexBuf).toBe(expectedHex);
  });

  it("2. TLV SHA-256 digest matches bit-for-bit with Java/Kotlin output", () => {
    const buf = encodeCanonicalTlv(testVectorFields);
    const digest = crypto.createHash("sha256").update(buf).digest("hex");
    expect(digest).toBe("caffbdf32babfa42877c153929ff70c021495311181aa8f9742ee09d6a20a592");
  });

  it("3. Node.js verifier validates exact Android/Java P-256 signature", () => {
    const buf = encodeCanonicalTlv(testVectorFields);
    const sigBuf = Buffer.from(testVectorSignatureBase64, "base64");
    const result = verifyDeviceSignature(buf, testVectorPublicKeyBase64, sigBuf);
    expect(result).toBe(true);
  });

  it("4. Canonical JSON Vectors D1, D2, D3 match Java/Kotlin outputs bit-for-bit", () => {
    // D1
    const d1Payload = { title: "cafe\u0301", author: "Jose\u0301" };
    expect(serializeCanonicalJson(d1Payload)).toBe('{"author":"José","title":"café"}');
    expect(serializeCanonicalJsonToBuffer(d1Payload).length).toBe(34);
    expect(computeCanonicalJsonDigest(d1Payload)).toBe("1fdd5e2b67578976314593775330672a50200357e84faf6c5e90a0c089d5fc61");

    // D2
    const d2Payload = { text: "Line1\nLine2\tTabbed", path: "C:\\Program Files\\App" };
    expect(serializeCanonicalJson(d2Payload)).toBe('{"path":"C:\\\\Program Files\\\\App","text":"Line1\\nLine2\\tTabbed"}');
    expect(serializeCanonicalJsonToBuffer(d2Payload).length).toBe(63);
    expect(computeCanonicalJsonDigest(d2Payload)).toBe("705000ed68c9ab72ffb6fc7dc0bff25c8f7a8b3a2dd2f95028ba035efd526f97");

    // D3
    const d3Payload = { val1: -0, val2: 9007199254740991, val3: 100.0 };
    expect(serializeCanonicalJson(d3Payload)).toBe('{"val1":0,"val2":9007199254740991,"val3":100}');
    expect(serializeCanonicalJsonToBuffer(d3Payload).length).toBe(45);
    expect(computeCanonicalJsonDigest(d3Payload)).toBe("25c0d27d70cc7cc80d6cd43aa5daa5b673038d2e7c48ea0ad9878ebf42f29c7f");
  });
});
