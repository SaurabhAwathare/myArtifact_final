/**
 * Encodes the 9 canonical Tag-Length-Value (TLV) fields for P0 Device-Bound Session Enforcement
 * into bit-identical UTF-8 byte buffers per the v4.1 specification.
 */

export interface CanonicalTlvFields {
  uid: string;
  activeSessionId: string;
  deviceKeyId: string;
  operationName: string;
  operationVersion: string;
  endpoint: string;
  timestamp: string;
  nonce: string;
  payloadHash: string | null;
}

export function encodeCanonicalTlv(fields: CanonicalTlvFields): Buffer {
  const f1 = encodeField(fields.uid, "uid");
  const f2 = encodeField(fields.activeSessionId, "activeSessionId");
  const f3 = encodeField(fields.deviceKeyId, "deviceKeyId");
  const f4 = encodeField(fields.operationName, "operationName");
  const f5 = encodeField(fields.operationVersion, "operationVersion");
  const f6 = encodeField(fields.endpoint, "endpoint");
  const f7 = encodeField(fields.timestamp, "timestamp");
  const f8 = encodeField(fields.nonce, "nonce");
  const f9 = encodePayloadHashField(fields.payloadHash);

  const text = `${f1}\n${f2}\n${f3}\n${f4}\n${f5}\n${f6}\n${f7}\n${f8}\n${f9}`;
  return Buffer.from(text, "utf8");
}

function encodeField(value: string, fieldName: string): string {
  if (value === null || value === undefined) {
    throw new Error(`Field '${fieldName}' cannot be null or undefined in canonical TLV buffer.`);
  }
  const nfcValue = String(value).normalize("NFC");
  const byteLen = Buffer.byteLength(nfcValue, "utf8");
  return `S${byteLen}:${nfcValue}`;
}

function encodePayloadHashField(payloadHash: string | null): string {
  if (payloadHash === null || payloadHash === undefined) {
    return "N";
  }
  const trimmed = String(payloadHash).trim();
  if (trimmed === "" || trimmed.toLowerCase() === "null") {
    return "N";
  }
  const nfcValue = trimmed.normalize("NFC");
  const byteLen = Buffer.byteLength(nfcValue, "utf8");
  return `S${byteLen}:${nfcValue}`;
}
