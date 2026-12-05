import { describe, it, expect } from "@jest/globals";
import { encryptResumableUri, decryptResumableUri } from "../util/resumableUriCrypto";

describe("Resumable URI AES-256-GCM Cryptographic Unit Tests", () => {
  const sampleUri = "https://storage.googleapis.com/upload/storage/v1/b/my-bucket/o?upload_id=AFy3sg2-P7gIZBLNp4PejF-IIETxlmb6o70MhBM2Xt6Kv5cB3rLqRPwc2sDKjvrUt9Mj5V4Zveu2";

  it("1. Encrypts and decrypts resumable URI cleanly", () => {
    const encrypted = encryptResumableUri(sampleUri);
    expect(encrypted).toBeDefined();
    expect(encrypted).not.toEqual(sampleUri);
    expect(encrypted.split(":").length).toBe(3);

    const decrypted = decryptResumableUri(encrypted);
    expect(decrypted).toEqual(sampleUri);
  });

  it("2. Produces unique IV for separate encryptions of identical URI", () => {
    const enc1 = encryptResumableUri(sampleUri);
    const enc2 = encryptResumableUri(sampleUri);

    expect(enc1).not.toEqual(enc2);
    expect(decryptResumableUri(enc1)).toEqual(sampleUri);
    expect(decryptResumableUri(enc2)).toEqual(sampleUri);
  });

  it("3. Rejects tampered ciphertext with decryption failure", () => {
    const encrypted = encryptResumableUri(sampleUri);
    const parts = encrypted.split(":");
    // Tamper single byte in ciphertext hex
    const tamperedCiphertext = parts[1].substring(0, parts[1].length - 2) + "ff";
    const tampered = `${parts[0]}:${tamperedCiphertext}:${parts[2]}`;

    expect(() => decryptResumableUri(tampered)).toThrow();
  });

  it("4. Rejects malformed payload formats", () => {
    expect(() => decryptResumableUri("invalid_payload")).toThrow();
    expect(() => decryptResumableUri("part1:part2")).toThrow();
  });
});
