import functionsTest from "firebase-functions-test";
import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";
import * as crypto from "crypto";
import { encodeCanonicalTlv } from "../util/canonicalTlvEncoder";
import { computeCanonicalJsonDigest } from "../util/canonicalJsonSerializer";

function createTestKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const spkiBase64 = spkiDer.toString("base64");
  const deviceKeyId = "key_" + crypto.createHash("sha256").update(spkiDer).digest("hex").substring(0, 16);
  return { publicKey, privateKey, spkiBase64, deviceKeyId };
}

function generateSignature(
  privateKey: crypto.KeyObject,
  uid: string,
  activeSessionId: string,
  deviceKeyId: string,
  operationName: string,
  endpoint: string,
  timestamp: string,
  nonce: string,
  payloadObj?: any
) {
  let payloadHash: string | null = null;
  if (payloadObj !== undefined && payloadObj !== null) {
    payloadHash = computeCanonicalJsonDigest(payloadObj);
  }

  const tlvBuf = encodeCanonicalTlv({
    uid,
    activeSessionId,
    deviceKeyId,
    operationName,
    operationVersion: "v1",
    endpoint,
    timestamp,
    nonce,
    payloadHash,
  });

  const signer = crypto.createSign("sha256");
  signer.update(tlvBuf);
  const sigDer = signer.sign(privateKey);
  const signatureBase64 = sigDer.toString("base64");

  return {
    signature: signatureBase64,
    signatureMetadata: {
      deviceKeyId,
      timestamp,
      nonce,
      payloadHash,
    },
  };
}

const keyMaterial = createTestKeyPair();

function signPayload(
  payloadObj: any,
  uid = "user123",
  activeSessionId = "session_123",
  opName = "FINALIZE_PUBLISH",
  endpoint = "finalizePublish"
) {
  const sig = generateSignature(
    keyMaterial.privateKey,
    uid,
    activeSessionId,
    keyMaterial.deviceKeyId,
    opName,
    endpoint,
    String(Date.now()),
    "nonce_" + Math.random().toString(36).substring(2),
    payloadObj
  );
  return { ...payloadObj, ...sig };
}

// Mock state containers
const mockFirestoreDocs: Map<string, any> = new Map();
const mockStorageFiles: Map<string, { exists: boolean; metadata?: any }> = new Map();
let transactionSetCalls: Array<{ refPath: string; payload: any; options?: any }> = [];

const mockTransaction = {
  get: jest.fn(async (ref: any) => {
    const path = ref.path || ref;
    const docData = mockFirestoreDocs.get(path);
    if (docData !== undefined) {
      return {
        exists: true,
        data: () => docData,
        ref,
      };
    }
    return { exists: false, data: () => undefined, ref };
  }),
  set: jest.fn((ref: any, payload: any, options?: any) => {
    const path = ref.path || ref;
    const existing = mockFirestoreDocs.get(path) || {};
    const newDoc = options?.merge ? { ...existing, ...payload } : payload;
    mockFirestoreDocs.set(path, newDoc);
    transactionSetCalls.push({ refPath: path, payload, options });
  }),
  update: jest.fn(),
  delete: jest.fn(),
};

const mockFirestore = {
  doc: jest.fn((path: string) => ({
    path,
    get: jest.fn(async () => {
      const docData = mockFirestoreDocs.get(path);
      if (docData !== undefined) {
        return { exists: true, data: () => docData, ref: { path } };
      }
      return { exists: false, data: () => undefined, ref: { path } };
    }),
    set: jest.fn(async (data: any) => {
      mockFirestoreDocs.set(path, data);
    }),
  })),
  runTransaction: jest.fn(async (cb: any) => {
    return cb(mockTransaction);
  }),
};

const mockBucket = {
  file: jest.fn((filePath: string) => {
    return {
      filePath,
      exists: jest.fn(async () => {
        const fileInfo = mockStorageFiles.get(filePath);
        return [fileInfo?.exists ?? false];
      }),
      getMetadata: jest.fn(async () => {
        const fileInfo = mockStorageFiles.get(filePath);
        return [fileInfo?.metadata || {}];
      }),
      setMetadata: jest.fn(async (newMetadataObj: any) => {
        const cur = mockStorageFiles.get(filePath) || { exists: true, metadata: {} };
        const updatedCustomMetadata = {
          ...(cur.metadata?.metadata || {}),
          ...(newMetadataObj?.metadata || {}),
        };
        const mergedMetadata = {
          ...cur.metadata,
          ...newMetadataObj,
          metadata: updatedCustomMetadata,
        };
        mockStorageFiles.set(filePath, { ...cur, metadata: mergedMetadata });
        return [{ metadata: mergedMetadata }];
      }),
    };
  }),
};

jest.mock("firebase-admin", () => {
  return {
    initializeApp: jest.fn(),
    apps: [] as any[],
    app: () => ({
      options: {},
    }),
    firestore: Object.assign(() => mockFirestore, {
      FieldValue: {
        serverTimestamp: () => ({ _isServerTimestamp: true }),
        increment: (n: number) => ({ increment: n }),
      },
      Timestamp: { now: () => ({ seconds: 0, nanoseconds: 0 }) },
    }),
    storage: () => ({
      bucket: (name?: string) => ({
        name,
        ...mockBucket,
      }),
    }),
  };
});

import { resolveStorageBucket } from "../util/storage";
import * as myFunctions from "../index";

const testEnv = functionsTest();

describe("Storage Bucket Isolation & Resolution Tests", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    mockFirestoreDocs.clear();
    mockStorageFiles.clear();
    transactionSetCalls = [];

    process.env = { ...originalEnv };
    delete process.env.STORAGE_BUCKET;
    delete process.env.FIREBASE_CONFIG;
    delete process.env.GCLOUD_PROJECT;
    delete process.env.GCP_PROJECT;

    mockFirestoreDocs.set("system/config", { publishingEnabled: true });
    mockFirestoreDocs.set("users/user123/private/settings", {
      activeSessionId: "session_123",
      activeDeviceKeyId: keyMaterial.deviceKeyId,
      activeDevicePublicKey: keyMaterial.spkiBase64,
    });
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe("resolveStorageBucket Unit Tests", () => {
    it("1. Correct staging bucket accepted: staging project 'myartifact-staging' resolves 'myartifact-staging.firebasestorage.app'", () => {
      process.env.GCLOUD_PROJECT = "myartifact-staging";

      const { bucketName } = resolveStorageBucket();
      expect(bucketName).toBe("myartifact-staging.firebasestorage.app");
    });

    it("2. Correct production bucket accepted: production project 'myartifact-555e3' resolves 'myartifact-555e3.firebasestorage.app'", () => {
      process.env.GCLOUD_PROJECT = "myartifact-555e3";

      const { bucketName } = resolveStorageBucket();
      expect(bucketName).toBe("myartifact-555e3.firebasestorage.app");
    });

    it("3. Staging project cannot resolve production bucket: staging project 'myartifact-staging' rejects 'myartifact-555e3.firebasestorage.app'", () => {
      process.env.GCLOUD_PROJECT = "myartifact-staging";
      process.env.STORAGE_BUCKET = "myartifact-555e3.firebasestorage.app";

      expect(() => resolveStorageBucket()).toThrow(
        "Storage bucket cross-environment mismatch: bucket 'myartifact-555e3.firebasestorage.app' does not match active project 'myartifact-staging'."
      );
    });

    it("4. Production project cannot resolve staging bucket: production project 'myartifact-555e3' rejects 'myartifact-staging.firebasestorage.app'", () => {
      process.env.GCLOUD_PROJECT = "myartifact-555e3";
      process.env.STORAGE_BUCKET = "myartifact-staging.firebasestorage.app";

      expect(() => resolveStorageBucket()).toThrow(
        "Storage bucket cross-environment mismatch: bucket 'myartifact-staging.firebasestorage.app' does not match active project 'myartifact-555e3'."
      );
    });

    it("5. Arbitrary domains beginning with the project ID are rejected: 'myartifact-555e3.malicious-example.com' rejected for 'myartifact-555e3'", () => {
      process.env.GCLOUD_PROJECT = "myartifact-555e3";
      process.env.STORAGE_BUCKET = "myartifact-555e3.malicious-example.com";

      expect(() => resolveStorageBucket()).toThrow(
        "Storage bucket cross-environment mismatch: bucket 'myartifact-555e3.malicious-example.com' does not match active project 'myartifact-555e3'."
      );
    });

    it("6. Malformed bucket names are rejected: project 'myartifact-staging' rejects 'myartifact-staging-malicious.appspot.com'", () => {
      process.env.GCLOUD_PROJECT = "myartifact-staging";
      process.env.STORAGE_BUCKET = "myartifact-staging-malicious.appspot.com";

      expect(() => resolveStorageBucket()).toThrow(
        "Storage bucket cross-environment mismatch: bucket 'myartifact-staging-malicious.appspot.com' does not match active project 'myartifact-staging'."
      );
    });

    it("7. Unknown custom buckets fail closed: project 'myartifact-555e3' rejects 'unknown-custom-bucket.com'", () => {
      process.env.GCLOUD_PROJECT = "myartifact-555e3";
      process.env.STORAGE_BUCKET = "unknown-custom-bucket.com";

      expect(() => resolveStorageBucket()).toThrow(
        "Storage bucket cross-environment mismatch: bucket 'unknown-custom-bucket.com' does not match active project 'myartifact-555e3'."
      );
    });

    it("8. Existing legitimate legacy bucket names remain supported only if explicitly approved: 'myartifact-555e3.appspot.com' accepted for 'myartifact-555e3', unapproved legacy names rejected", () => {
      process.env.GCLOUD_PROJECT = "myartifact-555e3";
      process.env.STORAGE_BUCKET = "myartifact-555e3.appspot.com";

      const { bucketName } = resolveStorageBucket();
      expect(bucketName).toBe("myartifact-555e3.appspot.com");

      process.env.STORAGE_BUCKET = "other-project.appspot.com";
      expect(() => resolveStorageBucket()).toThrow(
        "Storage bucket cross-environment mismatch: bucket 'other-project.appspot.com' does not match active project 'myartifact-555e3'."
      );
    });

    it("9. Missing or invalid bucket configuration: throws failed-precondition when no environment or project info exists", () => {
      expect(() => resolveStorageBucket()).toThrow("Storage bucket configuration is missing or invalid.");
    });
  });

  describe("finalizePublish Storage Isolation Integration Tests", () => {
    it("1. Staging deployment: derives staging download URL and avoids production bucket host", async () => {
      process.env.GCLOUD_PROJECT = "myartifact-staging";

      mockStorageFiles.set("artifacts/art_staging_1.m4a", {
        exists: true,
        metadata: { size: "1000", metadata: { firebaseStorageDownloadTokens: "token-stg" } },
      });

      mockFirestoreDocs.set("users/user123/private/published_artifacts/artifacts/art_staging_1", {
        episodeNumber: 10,
        approvedTitle: "Staging Artifact",
        approvedEmotions: ["Untitled"],
        metadataDigest: myFunctions.computeMetadataDigest("Staging Artifact", ["Untitled"]),
      });
      mockFirestoreDocs.set("users/user123", {
        anonymousId: "anon_stg",
        anonymousName: "Staging User",
      });

      const wrapped = testEnv.wrap(myFunctions.finalizePublish);
      const res = await wrapped(
        signPayload({ draftId: "art_staging_1", title: "Staging Artifact", durationMs: 5000 }),
        { app: { appId: "test" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
      );

      expect(res).toEqual({ status: "SUCCESS", artifactId: "art_staging_1" });
      const writtenPayload = mockFirestoreDocs.get("artifacts/art_staging_1");

      expect(writtenPayload.audioUrl).toBe(
        "https://firebasestorage.googleapis.com/v0/b/myartifact-staging.firebasestorage.app/o/artifacts%2Fart_staging_1.m4a?alt=media&token=token-stg"
      );
      expect(writtenPayload.audioUrl).not.toContain("myartifact-555e3");
    });

    it("2. Misconfigured staging deployment referencing prod bucket fails closed at finalizePublish", async () => {
      process.env.GCLOUD_PROJECT = "myartifact-staging";
      process.env.STORAGE_BUCKET = "myartifact-555e3.firebasestorage.app";

      mockStorageFiles.set("artifacts/art_bad_stg.m4a", {
        exists: true,
        metadata: { size: "1000" },
      });

      const wrapped = testEnv.wrap(myFunctions.finalizePublish);
      await expect(
        wrapped(
          signPayload({ draftId: "art_bad_stg", title: "Blocked Staging", durationMs: 5000 }),
          { app: { appId: "test" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        )
      ).rejects.toThrow("Storage bucket cross-environment mismatch");
    });

    it("3. Missing storage configuration fails closed at finalizePublish", async () => {
      // Unset all environment variables
      delete process.env.GCLOUD_PROJECT;
      delete process.env.GCP_PROJECT;
      delete process.env.STORAGE_BUCKET;
      delete process.env.FIREBASE_CONFIG;

      const wrapped = testEnv.wrap(myFunctions.finalizePublish);
      await expect(
        wrapped(
          signPayload({ draftId: "art_no_cfg", title: "Missing Config", durationMs: 5000 }),
          { app: { appId: "test" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        )
      ).rejects.toThrow("Storage bucket configuration is missing or invalid.");
    });
  });
});
