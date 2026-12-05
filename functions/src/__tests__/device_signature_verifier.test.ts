import { describe, it, expect } from "@jest/globals";
import { verifyDeviceSignature } from "../util/deviceSignatureVerifier";
import { encodeCanonicalTlv, CanonicalTlvFields } from "../util/canonicalTlvEncoder";
import * as crypto from "crypto";

describe("Device Signature Verifier", () => {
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

  it("1. Positive test - verifies exact published v4_1 cryptographic test vector", () => {
    const tlvBuf = encodeCanonicalTlv(testVectorFields);
    const sigBuf = Buffer.from(testVectorSignatureBase64, "base64");
    const verified = verifyDeviceSignature(tlvBuf, testVectorPublicKeyBase64, sigBuf);
    expect(verified).toBe(true);
  });

  it("2. Negative test 1 - modified uid rejects signature", () => {
    const tlvBuf = encodeCanonicalTlv({ ...testVectorFields, uid: "user_test_124" });
    const sigBuf = Buffer.from(testVectorSignatureBase64, "base64");
    expect(verifyDeviceSignature(tlvBuf, testVectorPublicKeyBase64, sigBuf)).toBe(false);
  });

  it("3. Negative test 2 - modified activeSessionId rejects signature", () => {
    const tlvBuf = encodeCanonicalTlv({ ...testVectorFields, activeSessionId: "sess_abd" });
    const sigBuf = Buffer.from(testVectorSignatureBase64, "base64");
    expect(verifyDeviceSignature(tlvBuf, testVectorPublicKeyBase64, sigBuf)).toBe(false);
  });

  it("4. Negative test 3 - modified deviceKeyId rejects signature", () => {
    const tlvBuf = encodeCanonicalTlv({ ...testVectorFields, deviceKeyId: "key_deg" });
    const sigBuf = Buffer.from(testVectorSignatureBase64, "base64");
    expect(verifyDeviceSignature(tlvBuf, testVectorPublicKeyBase64, sigBuf)).toBe(false);
  });

  it("5. Negative test 4 - modified operationName rejects signature", () => {
    const tlvBuf = encodeCanonicalTlv({ ...testVectorFields, operationName: "FINALIZE_PUBLISH_2" });
    const sigBuf = Buffer.from(testVectorSignatureBase64, "base64");
    expect(verifyDeviceSignature(tlvBuf, testVectorPublicKeyBase64, sigBuf)).toBe(false);
  });

  it("6. Negative test 5 - modified endpoint rejects signature", () => {
    const tlvBuf = encodeCanonicalTlv({ ...testVectorFields, endpoint: "finalizePublishV2" });
    const sigBuf = Buffer.from(testVectorSignatureBase64, "base64");
    expect(verifyDeviceSignature(tlvBuf, testVectorPublicKeyBase64, sigBuf)).toBe(false);
  });

  it("7. Negative test 6 - modified timestamp rejects signature", () => {
    const tlvBuf = encodeCanonicalTlv({ ...testVectorFields, timestamp: "1716000000001" });
    const sigBuf = Buffer.from(testVectorSignatureBase64, "base64");
    expect(verifyDeviceSignature(tlvBuf, testVectorPublicKeyBase64, sigBuf)).toBe(false);
  });

  it("8. Negative test 7 - modified nonce rejects signature", () => {
    const tlvBuf = encodeCanonicalTlv({ ...testVectorFields, nonce: "12345678-1234-1234-1234-123456789abd" });
    const sigBuf = Buffer.from(testVectorSignatureBase64, "base64");
    expect(verifyDeviceSignature(tlvBuf, testVectorPublicKeyBase64, sigBuf)).toBe(false);
  });

  it("9. Negative test 8 - modified payloadHash rejects signature", () => {
    const tlvBuf = encodeCanonicalTlv({ ...testVectorFields, payloadHash: "b309b25f815da8714d0040e953ce0ca902692f22ebd5538d3b811f7e448b671c" });
    const sigBuf = Buffer.from(testVectorSignatureBase64, "base64");
    expect(verifyDeviceSignature(tlvBuf, testVectorPublicKeyBase64, sigBuf)).toBe(false);
  });

  it("10. Negative test 9 - corrupted signature byte rejects signature", () => {
    const tlvBuf = encodeCanonicalTlv(testVectorFields);
    const sigBuf = Buffer.from(testVectorSignatureBase64, "base64");
    sigBuf[sigBuf.length - 1] ^= 0xff;
    expect(verifyDeviceSignature(tlvBuf, testVectorPublicKeyBase64, sigBuf)).toBe(false);
  });

  it("11. Negative test 10 - alternate P-256 public key rejects signature", () => {
    const tlvBuf = encodeCanonicalTlv(testVectorFields);
    const sigBuf = Buffer.from(testVectorSignatureBase64, "base64");

    const altKeyPair = crypto.generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
      publicKeyEncoding: { type: "spki", format: "der" },
    });

    expect(verifyDeviceSignature(tlvBuf, altKeyPair.publicKey, sigBuf)).toBe(false);
  });

  it("12. Negative test 11 - malformed DER signature rejects signature", () => {
    const tlvBuf = encodeCanonicalTlv(testVectorFields);
    const malformedSig = Buffer.from([0x30, 0x04, 0x02, 0x01, 0x00]);
    expect(verifyDeviceSignature(tlvBuf, testVectorPublicKeyBase64, malformedSig)).toBe(false);
  });

  it("13. Negative test 12 - invalid public key encoding rejects signature", () => {
    const tlvBuf = encodeCanonicalTlv(testVectorFields);
    const sigBuf = Buffer.from(testVectorSignatureBase64, "base64");
    const invalidKey = "NOT_A_VALID_KEY_OR_HEX_OR_BASE64_DER_BUFFER_!!!";
    expect(verifyDeviceSignature(tlvBuf, invalidKey, sigBuf)).toBe(false);
  });
});
