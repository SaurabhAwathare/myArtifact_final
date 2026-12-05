import * as crypto from "crypto";

/**
 * Implements deterministic RFC 8259 JSON serialization and canonical SHA-256 payload hashing
 * per the v4.1 specification.
 */

export function serializeCanonicalJson(val: any): string {
  return serializeValue(val);
}

export function serializeCanonicalJsonToBuffer(val: any): Buffer {
  return Buffer.from(serializeCanonicalJson(val), "utf8");
}

export function computeCanonicalJsonDigest(val: any): string {
  const buf = serializeCanonicalJsonToBuffer(val);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function serializeValue(val: any): string {
  if (val === null || val === undefined) {
    return "null";
  }
  if (typeof val === "boolean") {
    return val ? "true" : "false";
  }
  if (typeof val === "string") {
    return serializeString(val);
  }
  if (typeof val === "number") {
    return serializeNumber(val);
  }
  if (Array.isArray(val)) {
    return serializeArray(val);
  }
  if (typeof val === "object") {
    return serializeObject(val);
  }
  throw new Error(`Unsupported data type for canonical JSON serialization: ${typeof val}`);
}

function serializeString(str: string): string {
  const nfc = str.normalize("NFC");
  let out = '"';
  for (let i = 0; i < nfc.length; i++) {
    const ch = nfc[i];
    const code = ch.charCodeAt(0);
    switch (ch) {
      case '"':
        out += '\\"';
        break;
      case "\\":
        out += "\\\\";
        break;
      case "\b":
        out += "\\b";
        break;
      case "\f":
        out += "\\f";
        break;
      case "\n":
        out += "\\n";
        break;
      case "\r":
        out += "\\r";
        break;
      case "\t":
        out += "\\t";
        break;
      default:
        if (code < 0x20) {
          out += "\\u" + code.toString(16).padStart(4, "0");
        } else {
          out += ch;
        }
        break;
    }
  }
  out += '"';
  return out;
}

function serializeNumber(num: number): string {
  if (!Number.isFinite(num)) {
    throw new Error("Non-finite numeric values (NaN/Infinity) are not allowed in canonical JSON.");
  }
  if (Object.is(num, -0) || num === 0) {
    return "0";
  }
  return num.toString();
}

function serializeObject(obj: Record<string, any>): string {
  const normalizedEntries: Array<{ key: string; val: any }> = [];
  const seenKeys = new Set<string>();

  for (const rawKey of Object.keys(obj)) {
    const nfcKey = rawKey.normalize("NFC");
    if (seenKeys.has(nfcKey)) {
      throw new Error(`Duplicate normalized key detected: '${nfcKey}'`);
    }
    seenKeys.add(nfcKey);
    normalizedEntries.push({ key: nfcKey, val: obj[rawKey] });
  }

  // Sort by UTF-16 code units ascending
  normalizedEntries.sort((a, b) => {
    if (a.key < b.key) return -1;
    if (a.key > b.key) return 1;
    return 0;
  });

  const parts: string[] = [];
  for (const entry of normalizedEntries) {
    parts.push(`${serializeString(entry.key)}:${serializeValue(entry.val)}`);
  }
  return `{${parts.join(",")}}`;
}

function serializeArray(arr: any[]): string {
  const parts = arr.map((item) => serializeValue(item));
  return `[${parts.join(",")}]`;
}
