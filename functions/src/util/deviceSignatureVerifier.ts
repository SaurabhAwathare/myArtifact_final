import * as crypto from "crypto";

/**
 * Verifies an ASN.1 DER-encoded SHA256withECDSA signature over a canonical 9-tuple TLV message buffer
 * against an X.509 SPKI P-256 (secp256r1) public key per the v4.1 specification.
 */
export function verifyDeviceSignature(
  tlvBuffer: Buffer,
  publicKeyPemOrDer: string | Buffer,
  signatureDerBuffer: Buffer
): boolean {
  try {
    if (!tlvBuffer || !Buffer.isBuffer(tlvBuffer) || tlvBuffer.length === 0) {
      return false;
    }
    if (!signatureDerBuffer || !Buffer.isBuffer(signatureDerBuffer) || signatureDerBuffer.length === 0) {
      return false;
    }

    let keyObject: crypto.KeyObject;

    if (typeof publicKeyPemOrDer === "string") {
      const trimmedKey = publicKeyPemOrDer.trim();
      if (trimmedKey.startsWith("-----BEGIN")) {
        keyObject = crypto.createPublicKey({
          key: trimmedKey,
          format: "pem",
        });
      } else if (/^[0-9a-fA-F]+$/.test(trimmedKey) && trimmedKey.length % 2 === 0) {
        const keyDerBuffer = Buffer.from(trimmedKey, "hex");
        keyObject = crypto.createPublicKey({
          key: keyDerBuffer,
          format: "der",
          type: "spki",
        });
      } else {
        const keyDerBuffer = Buffer.from(trimmedKey, "base64");
        keyObject = crypto.createPublicKey({
          key: keyDerBuffer,
          format: "der",
          type: "spki",
        });
      }
    } else if (Buffer.isBuffer(publicKeyPemOrDer)) {
      keyObject = crypto.createPublicKey({
        key: publicKeyPemOrDer,
        format: "der",
        type: "spki",
      });
    } else {
      return false;
    }

    const verifier = crypto.createVerify("sha256");
    verifier.update(tlvBuffer);
    return verifier.verify(
      {
        key: keyObject,
        dsaEncoding: "der",
      },
      signatureDerBuffer
    );
  } catch (error) {
    return false;
  }
}
