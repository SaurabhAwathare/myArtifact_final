import * as crypto from "crypto";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12; // 96-bit IV for AES-GCM

/**
 * Returns a 32-byte (256-bit) Buffer derived from environment key or fallback server secret seed.
 */
function getMasterKey(): Buffer {
  const envKey = process.env.UPLOAD_REGISTRY_ENCRYPTION_KEY;
  if (envKey && envKey.trim().length > 0) {
    return crypto.createHash("sha256").update(envKey.trim()).digest();
  }
  // Deterministic fallback server seed for environment isolation
  const projectId = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "artifact_p0_default_key";
  return crypto.createHash("sha256").update(`p0_upload_registry_secret_seed_${projectId}`).digest();
}

/**
 * Encrypts a GCS resumable upload URI using AES-256-GCM.
 * Output format: <iv_hex>:<ciphertext_hex>:<auth_tag_hex>
 */
export function encryptResumableUri(uri: string): string {
  if (!uri || typeof uri !== "string" || uri.trim().length === 0) {
    throw new Error("URI must be a non-empty string.");
  }

  const key = getMasterKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  let encrypted = cipher.update(uri, "utf8", "hex");
  encrypted += cipher.final("hex");

  const authTag = cipher.getAuthTag().toString("hex");
  const ivHex = iv.toString("hex");

  return `${ivHex}:${encrypted}:${authTag}`;
}

/**
 * Decrypts an AES-256-GCM encrypted GCS resumable upload URI.
 * Expects input format: <iv_hex>:<ciphertext_hex>:<auth_tag_hex>
 */
export function decryptResumableUri(encryptedPayload: string): string {
  if (!encryptedPayload || typeof encryptedPayload !== "string") {
    throw new Error("Invalid encrypted payload.");
  }

  const parts = encryptedPayload.split(":");
  if (parts.length !== 3) {
    throw new Error("Malformed encrypted payload format. Expected iv:ciphertext:tag.");
  }

  const [ivHex, ciphertextHex, authTagHex] = parts;
  if (!ivHex || !ciphertextHex || !authTagHex) {
    throw new Error("Malformed encrypted payload component.");
  }

  const key = getMasterKey();
  const iv = Buffer.from(ivHex, "hex");
  const authTag = Buffer.from(authTagHex, "hex");
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);

  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(ciphertextHex, "hex", "utf8");
  decrypted += decipher.final("utf8");

  return decrypted;
}
