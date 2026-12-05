import { describe, it, expect } from "@jest/globals";
import {
  serializeCanonicalJson,
  serializeCanonicalJsonToBuffer,
  computeCanonicalJsonDigest,
} from "../util/canonicalJsonSerializer";

describe("Canonical JSON Serializer", () => {
  it("vector D1 - combining characters and NFC normalization", () => {
    const payload = {
      title: "cafe\u0301",
      author: "Jose\u0301",
    };

    const json = serializeCanonicalJson(payload);
    expect(json).toBe('{"author":"José","title":"café"}');

    const buf = serializeCanonicalJsonToBuffer(payload);
    expect(buf.length).toBe(34);

    const digest = computeCanonicalJsonDigest(payload);
    expect(digest).toBe("1fdd5e2b67578976314593775330672a50200357e84faf6c5e90a0c089d5fc61");
  });

  it("vector D2 - control characters and RFC 8259 escaping", () => {
    const payload = {
      text: "Line1\nLine2\tTabbed",
      path: "C:\\Program Files\\App",
    };

    const json = serializeCanonicalJson(payload);
    expect(json).toBe('{"path":"C:\\\\Program Files\\\\App","text":"Line1\\nLine2\\tTabbed"}');

    const buf = serializeCanonicalJsonToBuffer(payload);
    expect(buf.length).toBe(63);

    const digest = computeCanonicalJsonDigest(payload);
    expect(digest).toBe("705000ed68c9ab72ffb6fc7dc0bff25c8f7a8b3a2dd2f95028ba035efd526f97");
  });

  it("vector D3 - numeric boundaries and negative zero normalization", () => {
    const payload = {
      val1: -0,
      val2: 9007199254740991,
      val3: 100.0,
    };

    const json = serializeCanonicalJson(payload);
    expect(json).toBe('{"val1":0,"val2":9007199254740991,"val3":100}');

    const buf = serializeCanonicalJsonToBuffer(payload);
    expect(buf.length).toBe(45);

    const digest = computeCanonicalJsonDigest(payload);
    expect(digest).toBe("25c0d27d70cc7cc80d6cd43aa5daa5b673038d2e7c48ea0ad9878ebf42f29c7f");
  });

  it("rejects duplicate normalized keys", () => {
    const payload = {
      café: 1,
      "cafe\u0301": 2,
    };

    expect(() => serializeCanonicalJson(payload)).toThrow(/Duplicate normalized key/);
  });

  it("preserves slashes unescaped", () => {
    const payload = { url: "https://example.com/path/to/resource" };
    expect(serializeCanonicalJson(payload)).toBe('{"url":"https://example.com/path/to/resource"}');
  });

  it("rejects NaN and Infinity values", () => {
    expect(() => serializeCanonicalJson({ val: NaN })).toThrow(/Non-finite numeric values/);
    expect(() => serializeCanonicalJson({ val: Infinity })).toThrow(/Non-finite numeric values/);
  });

  it("sorts nested object keys using UTF-16 code units", () => {
    const payload = {
      b: { z: 1, a: 2 },
      a: [null, true, false, 12.34],
    };
    expect(serializeCanonicalJson(payload)).toBe('{"a":[null,true,false,12.34],"b":{"a":2,"z":1}}');
  });
});
