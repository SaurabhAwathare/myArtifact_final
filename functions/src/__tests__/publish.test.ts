import functionsTest from "firebase-functions-test";
import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import * as crypto from "crypto";
import { transferActiveSessionHandler } from "../session";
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

function signPrepare(payloadObj: any, uid = "user123", activeSessionId = "session_123") {
  const sig = generateSignature(
    keyMaterial.privateKey,
    uid,
    activeSessionId,
    keyMaterial.deviceKeyId,
    "PREPARE_PUBLISH",
    "preparePublish",
    String(Date.now()),
    "nonce_" + Math.random().toString(36).substring(2),
    payloadObj
  );
  return { ...payloadObj, ...sig };
}

function signFinalize(payloadObj: any, uid = "user123", activeSessionId = "session_123") {
  const sig = generateSignature(
    keyMaterial.privateKey,
    uid,
    activeSessionId,
    keyMaterial.deviceKeyId,
    "FINALIZE_PUBLISH",
    "finalizePublish",
    String(Date.now()),
    "nonce_" + Math.random().toString(36).substring(2),
    payloadObj
  );
  return { ...payloadObj, ...sig };
}

const testEnv = functionsTest({
  projectId: "myartifact-555e3",
});

const originalWrap = testEnv.wrap.bind(testEnv);
(testEnv as any).wrap = (fn: any) => {
  const wrappedFn = originalWrap(fn);
  if (fn === myFunctions.preparePublish) {
    return (data: any, context: any) => {
      if (context && context.auth && context.auth.uid && data && typeof data === "object" && !data.signature && !data.skipSignature) {
        const uid = context.auth.uid;
        const sessionId = context.auth.token?.activeSessionId || "session_123";
        const settings = mockFirestoreDocs.get(`users/${uid}/private/settings`) || {};
        if (!settings.activeDevicePublicKey) {
          mockFirestoreDocs.set(`users/${uid}/private/settings`, {
            ...settings,
            activeSessionId: settings.activeSessionId || sessionId,
            activeDeviceKeyId: keyMaterial.deviceKeyId,
            activeDevicePublicKey: keyMaterial.spkiBase64,
          });
        }
        const signedData = signPrepare(data, uid, sessionId);
        return wrappedFn(signedData, context);
      }
      return wrappedFn(data, context);
    };
  }
  if (fn === myFunctions.finalizePublish) {
    return (data: any, context: any) => {
      if (context && context.auth && context.auth.uid && data && typeof data === "object" && !data.signature && !data.skipSignature) {
        const uid = context.auth.uid;
        const sessionId = context.auth.token?.activeSessionId || "session_123";
        const settings = mockFirestoreDocs.get(`users/${uid}/private/settings`) || {};
        if (!settings.activeDevicePublicKey) {
          mockFirestoreDocs.set(`users/${uid}/private/settings`, {
            ...settings,
            activeSessionId: settings.activeSessionId || sessionId,
            activeDeviceKeyId: keyMaterial.deviceKeyId,
            activeDevicePublicKey: keyMaterial.spkiBase64,
          });
        }
        const signedData = signFinalize(data, uid, sessionId);
        return wrappedFn(signedData, context);
      }
      return wrappedFn(data, context);
    };
  }
  return wrappedFn;
};

// Mock state containers
const mockFirestoreDocs: Map<string, any> = new Map();
const mockStorageFiles: Map<string, { exists: boolean; metadata?: any; content?: string }> = new Map();
let transactionSetCalls: Array<{ refPath: string; payload: any; options?: any }> = [];

const mockTransaction = {
  get: jest.fn(async (ref: any) => {
    if (ref && typeof ref.get === "function") {
      return ref.get();
    }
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
  collection: jest.fn((collName: string) => {
    const filters: Array<{ field: string; op: string; val: any }> = [];
    let limitVal: number | null = null;
    const colObj: any = {
      doc: jest.fn((docId: string) => mockFirestore.doc(`${collName}/${docId}`)),
      where: jest.fn((field: string, op: string, val: any) => {
        filters.push({ field, op, val });
        return colObj;
      }),
      limit: jest.fn((n: number) => {
        limitVal = n;
        return colObj;
      }),
      get: jest.fn(async () => {
        const docs: any[] = [];
        for (const [p, d] of mockFirestoreDocs.entries()) {
          const subPath = p.substring(collName.length + 1);
          if (p.startsWith(collName + "/") && !subPath.includes("/")) {
            let match = true;
            for (const f of filters) {
              if (f.op === "==" && d[f.field] !== f.val) {
                match = false;
                break;
              }
            }
            if (match) {
              docs.push({ id: p.split("/").pop(), ref: { path: p }, data: () => d });
            }
          }
        }
        const sliced = limitVal !== null ? docs.slice(0, limitVal) : docs;
        return { docs: sliced, empty: sliced.length === 0 };
      }),
    };
    return colObj;
  }),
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
      download: jest.fn(async () => {
        const fileInfo = mockStorageFiles.get(filePath);
        return [
          fileInfo?.content !== undefined
            ? Buffer.from(fileInfo.content)
            : Buffer.from("[]"),
        ];
      }),
      copy: jest.fn(async (destFileObj: any) => {
        const destPath = typeof destFileObj === "string" ? destFileObj : (destFileObj?.filePath || destFileObj?.path || String(destFileObj));
        const srcInfo = mockStorageFiles.get(filePath) || { exists: true, metadata: {} };
        mockStorageFiles.set(destPath, {
          exists: true,
          metadata: srcInfo.metadata ? { ...srcInfo.metadata } : { size: "1024", generation: "500" },
        });
      }),
      delete: jest.fn(async () => {
        const cur = mockStorageFiles.get(filePath);
        if (cur) {
          mockStorageFiles.set(filePath, { exists: false, metadata: cur.metadata });
        }
        return {};
      }),
    };
  }),
};

jest.mock("firebase-admin", () => {
  return {
    initializeApp: jest.fn(),
    apps: [] as any[],
    firestore: Object.assign(() => mockFirestore, {
      FieldValue: {
        serverTimestamp: () => ({ _isServerTimestamp: true }),
        increment: (n: number) => ({ increment: n }),
      },
      Timestamp: { now: () => ({ seconds: 0, nanoseconds: 0 }) },
    }),
    storage: () => ({
      bucket: (name?: string) => mockBucket,
    }),
  };
});

import * as myFunctions from "../index";

describe("preparePublish and finalizePublish Callable Functions", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFirestoreDocs.clear();
    mockStorageFiles.clear();
    transactionSetCalls = [];
    mockFirestoreDocs.set("system/config", { publishingEnabled: true });
    mockFirestoreDocs.set("users/user123/private/settings", {
      activeSessionId: "session_123",
      activeDeviceKeyId: keyMaterial.deviceKeyId,
      activeDevicePublicKey: keyMaterial.spkiBase64,
    });
    mockFirestoreDocs.set("users/attacker_uid/private/settings", {
      activeSessionId: "session_attacker",
      activeDeviceKeyId: keyMaterial.deviceKeyId,
      activeDevicePublicKey: keyMaterial.spkiBase64,
    });
  });

  describe("reserveEpisode", () => {
    it("should throw unauthenticated if context.auth is missing", async () => {
      const wrapped = testEnv.wrap(myFunctions.reserveEpisode);
      await expect(
        wrapped({ draftId: "art_123" }, { app: { appId: "test" }, auth: null } as any)
      ).rejects.toThrow("Authentication required.");
    });

    it("should throw invalid-argument if draftId is missing or empty", async () => {
      const wrapped = testEnv.wrap(myFunctions.reserveEpisode);
      await expect(
        wrapped({ draftId: "" }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
      ).rejects.toThrow("Valid draftId is required.");
    });

    it("should reserve episode number 1 for first draft", async () => {
      const wrapped = testEnv.wrap(myFunctions.reserveEpisode);
      mockFirestoreDocs.set("users/user123", {
        anonymousId: "anon_123",
        anonymousName: "Echo",
        identityMetadata: { identityResetVersion: 2 },
      });

      const res = await wrapped({ draftId: "art_123" }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any);
      expect(res).toEqual({ status: "RESERVED", draftId: "art_123", episodeNumber: 1 });
      const doc = mockFirestoreDocs.get("users/user123/private/published_artifacts/artifacts/art_123");
      expect(doc).toBeDefined();
      expect(doc.episodeNumber).toBe(1);

      const seqDoc = mockFirestoreDocs.get("users/user123/private/sequence");
      expect(seqDoc).toBeDefined();
      expect(seqDoc.lastEpisodeNumber).toBe(1);
    });

    it("should return same episode number on repeated calls for same draftId without incrementing sequence", async () => {
      const wrapped = testEnv.wrap(myFunctions.reserveEpisode);
      mockFirestoreDocs.set("users/user123", {
        anonymousId: "anon_123",
        anonymousName: "Echo",
      });

      const res1 = await wrapped({ draftId: "draft_A" }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any);
      expect(res1).toEqual({ status: "RESERVED", draftId: "draft_A", episodeNumber: 1 });

      const res2 = await wrapped({ draftId: "draft_A" }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any);
      expect(res2).toEqual({ status: "RESERVED", draftId: "draft_A", episodeNumber: 1 });
      expect(mockFirestoreDocs.get("users/user123/private/sequence").lastEpisodeNumber).toBe(1);
    });
  });

  describe("preparePublish", () => {
    it("should throw unauthenticated if context.auth is missing", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      await expect(
        wrapped({ draftId: "art_123" }, { app: { appId: "test" }, auth: null } as any)
      ).rejects.toThrow("Authentication required.");
    });

    it("should throw invalid-argument if draftId is missing or empty", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      await expect(
        wrapped({ draftId: "" }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
      ).rejects.toThrow("Valid draftId is required.");
    });

    it("should preserve invalid-argument HttpsError code when title is provided but emotions is empty", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      mockFirestoreDocs.set("users/user123", {
        anonymousId: "anon_123",
        anonymousName: "Echo",
      });

      try {
        await wrapped(
          { draftId: "art_empty_emo", title: "Valid Title", emotions: [] },
          { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        );
        throw new Error("Expected preparePublish to throw");
      } catch (err: any) {
        expect(err.code).toBe("invalid-argument");
        expect(err.message).toBe("At least 1 emotion is required.");
      }
    });

    it("should correctly identify and format duck-typed HttpsErrors via isHttpsError and toHttpsError", () => {
      const standardErr = new (require("firebase-functions").https.HttpsError)("permission-denied", "Safe error");
      expect((myFunctions as any).isHttpsError(standardErr)).toBe(true);

      const duckTypedErr = { code: "permission-denied", message: "Duck typed permission denied", details: { foo: "bar" } };
      expect((myFunctions as any).isHttpsError(duckTypedErr)).toBe(true);
      const converted = (myFunctions as any).toHttpsError(duckTypedErr);
      expect(converted.code).toBe("permission-denied");
      expect(converted.message).toBe("Duck typed permission denied");
      expect(converted.details).toEqual({ foo: "bar" });

      const randomErr = new Error("Random internal failure");
      expect((myFunctions as any).isHttpsError(randomErr)).toBe(false);
    });

    it("should create private reservation document and assign episode number 1 for first draft", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      mockFirestoreDocs.set("users/user123", {
        anonymousId: "anon_123",
        anonymousName: "Echo",
        identityMetadata: { identityResetVersion: 2 },
      });

      const res = await wrapped({ draftId: "art_123" }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any);
      expect(res).toEqual({ status: "RESERVED", draftId: "art_123", episodeNumber: 1 });
      const doc = mockFirestoreDocs.get("users/user123/private/published_artifacts/artifacts/art_123");
      expect(doc).toBeDefined();
      expect(doc.episodeNumber).toBe(1);
      expect(doc.identityResetVersion).toBe(2);
      expect(doc.createdAt).toBeDefined();

      const seqDoc = mockFirestoreDocs.get("users/user123/private/sequence");
      expect(seqDoc).toBeDefined();
      expect(seqDoc.lastEpisodeNumber).toBe(1);
    });

    it("should allocate monotonically increasing episode numbers sequentially and remain idempotent for same draftId", async () => {
      const wrapped = testEnv.wrap(myFunctions.preparePublish);
      mockFirestoreDocs.set("users/user123", {
        anonymousId: "anon_123",
        anonymousName: "Echo",
      });

      // Draft A -> Episode 1
      const resA1 = await wrapped({ draftId: "draft_A" }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any);
      expect(resA1).toEqual({ status: "RESERVED", draftId: "draft_A", episodeNumber: 1 });

      // Draft A retry -> Episode 1 (idempotent, sequence unchanged)
      const resA2 = await wrapped({ draftId: "draft_A" }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any);
      expect(resA2).toEqual({ status: "RESERVED", draftId: "draft_A", episodeNumber: 1 });
      expect(mockFirestoreDocs.get("users/user123/private/sequence").lastEpisodeNumber).toBe(1);

      // Draft B -> Episode 2
      const resB = await wrapped({ draftId: "draft_B" }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any);
      expect(resB).toEqual({ status: "RESERVED", draftId: "draft_B", episodeNumber: 2 });
      expect(mockFirestoreDocs.get("users/user123/private/sequence").lastEpisodeNumber).toBe(2);
    });
  });

  describe("finalizePublish", () => {
    function setMockReservation(draftId: string, options: {
      userId?: string;
      title?: string;
      emotions?: string[];
      episodeNumber?: number;
      metadataDigest?: string;
      transcriptDigest?: string;
      createdAt?: any;
      identityResetVersion?: number;
    } = {}) {
      const uid = options.userId || "user123";
      const title = options.title !== undefined ? options.title : "Valid Title";
      const emotions = options.emotions ?? ["Untitled"];
      const metadataDigest = options.metadataDigest !== undefined ? options.metadataDigest : myFunctions.computeMetadataDigest(title, emotions);
      const resDocData = {
        status: "RESERVED",
        episodeNumber: options.episodeNumber !== undefined ? options.episodeNumber : 1,
        approvedTitle: title,
        approvedEmotions: emotions,
        metadataDigest,
        ...(options.transcriptDigest !== undefined ? { transcriptDigest: options.transcriptDigest } : {}),
        createdAt: options.createdAt ?? { _isServerTimestamp: true },
        ...(options.identityResetVersion !== undefined ? { identityResetVersion: options.identityResetVersion } : {}),
      };
      mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/draft_reservations/${draftId}`, resDocData);
      mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/artifacts/${draftId}`, resDocData);
    }
    it("should throw unauthenticated if context.auth is missing", async () => {
      const wrapped = testEnv.wrap(myFunctions.finalizePublish);
      await expect(
        wrapped({ draftId: "art_123", title: "Test" }, { app: { appId: "test" }, auth: null } as any)
      ).rejects.toThrow("Authentication required.");
    });

    it("should throw invalid-argument if title is empty or too long", async () => {
      const wrapped = testEnv.wrap(myFunctions.finalizePublish);
      await expect(
        wrapped({ draftId: "art_123", title: "" }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
      ).rejects.toThrow("Title is required and must not exceed 70 characters.");

      await expect(
        wrapped({ draftId: "art_123", title: "a".repeat(71) }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
      ).rejects.toThrow("Title is required and must not exceed 70 characters.");
    });

    it("should throw invalid-argument if durationMs is <= 0", async () => {
      const wrapped = testEnv.wrap(myFunctions.finalizePublish);
      await expect(
        wrapped({ draftId: "art_123", title: "Valid Title", durationMs: 0 }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
      ).rejects.toThrow("Valid positive durationMs is required.");
    });

    it("should fail if audio object is missing from Storage", async () => {
      const wrapped = testEnv.wrap(myFunctions.finalizePublish);
      await expect(
        wrapped({ draftId: "art_missing_file", title: "Valid Title", durationMs: 1000 }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
      ).rejects.toThrow("Audio object missing from Storage.");
    });

    it("should fail if audio object in Storage is empty (size 0)", async () => {
      const wrapped = testEnv.wrap(myFunctions.finalizePublish);
      mockStorageFiles.set("artifacts/art_empty.m4a", {
        exists: true,
        metadata: { size: "0" },
      });

      await expect(
        wrapped({ draftId: "art_empty", title: "Valid Title", durationMs: 1000 }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
      ).rejects.toThrow("Audio object in Storage is empty.");
    });

    it("should throw invalid-argument if emotions list is empty or invalid", async () => {
      const wrapped = testEnv.wrap(myFunctions.finalizePublish);
      await expect(
        wrapped({ draftId: "art_123", title: "Valid Title", durationMs: 1000, emotions: [] }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
      ).rejects.toThrow("At least 1 emotion is required.");

      await expect(
        wrapped({ draftId: "art_123", title: "Valid Title", durationMs: 1000, emotions: ["Happy", "Sad", "Angry", "Calm"] }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
      ).rejects.toThrow("Maximum 3 emotions allowed.");

      await expect(
        wrapped({ draftId: "art_123", title: "Valid Title", durationMs: 1000, emotions: ["InvalidEmotion"] }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
      ).rejects.toThrow("Invalid emotion value: InvalidEmotion");
    });

    // Objective 1: Server-Authoritative URL Behavior
    describe("Objective 1: Server-Authoritative URL Behavior", () => {
      it("should ignore malicious client audioUrl and transcriptUrl and use server-derived Storage URLs", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);

        // Setup storage
        mockStorageFiles.set("artifacts/art_malicious_test.m4a", {
          exists: true,
          metadata: { size: "5000", metadata: { firebaseStorageDownloadTokens: "audio-token-123" } },
        });
        const sampleSegments = [{ text: "Transcript text", startMs: 0, endMs: 1500 }];
        const transDigest = myFunctions.computeTranscriptDigest(sampleSegments);
        mockStorageFiles.set("transcripts/art_malicious_test.json", {
          exists: true,
          metadata: { size: "1000", metadata: { firebaseStorageDownloadTokens: "transcript-token-456" } },
          content: JSON.stringify(sampleSegments),
        });

        // Setup user & reservation docs
        setMockReservation("art_malicious_test", {
          title: "Safe Title",
          episodeNumber: 16,
          identityResetVersion: 1,
          transcriptDigest: transDigest,
        });
        mockFirestoreDocs.set("users/user123", {
          anonymousId: "anon_safe_1",
          anonymousName: "Safe Writer",
          identityMetadata: { identityResetVersion: 1 },
        });

        const maliciousPayload = {
          draftId: "art_malicious_test",
          title: "Safe Title",
          durationMs: 3000,
          audioUrl: "https://malicious.example/fake.mp3",
          transcriptUrl: "https://malicious.example/fake.json",
        };

        const res = await wrapped(maliciousPayload, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any);
        expect(res).toEqual({ status: "SUCCESS", artifactId: "art_malicious_test" });

        const setCall = transactionSetCalls.find((c) => c.refPath === "artifacts/art_malicious_test")!;
        expect(setCall).toBeDefined();

        const writtenPayload = setCall.payload;
        expect(writtenPayload.audioUrl).toBe(
          "https://firebasestorage.googleapis.com/v0/b/myartifact-555e3.firebasestorage.app/o/artifacts%2Fart_malicious_test.m4a?alt=media&token=audio-token-123"
        );
        expect(writtenPayload.transcriptUrl).toBe(
          "https://firebasestorage.googleapis.com/v0/b/myartifact-555e3.firebasestorage.app/o/transcripts%2Fart_malicious_test.json?alt=media&token=transcript-token-456"
        );
        expect(writtenPayload.episodeNumber).toBe(16);
        expect(writtenPayload.audioUrl).not.toContain("malicious.example");
        expect(writtenPayload.transcriptUrl).not.toContain("malicious.example");
      });

      it("should succeed when audioUrl and transcriptUrl are omitted entirely from client request payload", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);

        mockStorageFiles.set("artifacts/art_omit_test.m4a", {
          exists: true,
          metadata: { size: "2000" }, // No token in metadata
        });

        setMockReservation("art_omit_test", {
          title: "Omitted URLs Title",
          episodeNumber: 5,
        });
        mockFirestoreDocs.set("users/user123", {
          anonymousId: "anon_omit_1",
          anonymousName: "Omit Writer",
        });

        const payloadWithoutUrls = {
          draftId: "art_omit_test",
          title: "Omitted URLs Title",
          durationMs: 4000,
        };

        const res = await wrapped(payloadWithoutUrls, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any);
        expect(res).toEqual({ status: "SUCCESS", artifactId: "art_omit_test" });

        const writtenPayload = mockFirestoreDocs.get("artifacts/art_omit_test");
        expect(writtenPayload.audioUrl).toContain(
          "https://firebasestorage.googleapis.com/v0/b/myartifact-555e3.firebasestorage.app/o/artifacts%2Fart_omit_test.m4a?alt=media&token="
        );
      });
    });

    // Objective 2: Transcript Derivation
    describe("Objective 2: Transcript Derivation", () => {
      it("should include transcriptUrl when transcripts/{draftId}.json exists in Storage", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);

        mockStorageFiles.set("artifacts/art_trans_exists.m4a", {
          exists: true,
          metadata: { size: "1000" },
        });
        const sampleSegments = [{ text: "With transcript", startMs: 0, endMs: 1000 }];
        const transDigest = myFunctions.computeTranscriptDigest(sampleSegments);
        mockStorageFiles.set("transcripts/art_trans_exists.json", {
          exists: true,
          metadata: { size: "500", metadata: { firebaseStorageDownloadTokens: "trans-token-789" } },
          content: JSON.stringify(sampleSegments),
        });

        setMockReservation("art_trans_exists", { title: "With Transcript", transcriptDigest: transDigest });
        mockFirestoreDocs.set("users/user123", {
          anonymousId: "anon_t",
          anonymousName: "Transcript Writer",
        });

        await wrapped(
          { draftId: "art_trans_exists", title: "With Transcript", durationMs: 2000 },
          { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        );

        const writtenPayload = mockFirestoreDocs.get("artifacts/art_trans_exists");
        expect(writtenPayload.transcriptUrl).toBe(
          "https://firebasestorage.googleapis.com/v0/b/myartifact-555e3.firebasestorage.app/o/transcripts%2Fart_trans_exists.json?alt=media&token=trans-token-789"
        );
      });

      it("should omit transcriptUrl when transcripts/{draftId}.json does not exist in Storage", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);

        mockStorageFiles.set("artifacts/art_no_trans.m4a", {
          exists: true,
          metadata: { size: "1000" },
        });
        // Note: transcripts/art_no_trans.json is NOT in mockStorageFiles

        setMockReservation("art_no_trans", { title: "Without Transcript" });
        mockFirestoreDocs.set("users/user123", {
          anonymousId: "anon_nt",
          anonymousName: "No Transcript Writer",
        });

        await wrapped(
          { draftId: "art_no_trans", title: "Without Transcript", durationMs: 2000 },
          { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        );

        const writtenPayload = mockFirestoreDocs.get("artifacts/art_no_trans");
        expect(writtenPayload.transcriptUrl).toBeUndefined();
      });
    });

    // Objective 3: Fail-Closed Identity
    describe("Objective 3: Fail-Closed Identity", () => {
      beforeEach(() => {
        mockStorageFiles.set("artifacts/art_id_test.m4a", {
          exists: true,
          metadata: { size: "1000" },
        });
        setMockReservation("art_id_test", { title: "Title" });
      });

      it("A. should reject publication if anonymousId is missing", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);
        mockFirestoreDocs.set("users/user123", {
          anonymousName: "No ID Person",
        });

        await expect(
          wrapped({ draftId: "art_id_test", title: "Title", durationMs: 1000 }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
        ).rejects.toThrow("User profile has incomplete anonymous identity.");
      });

      it("B. should reject publication if anonymousName is missing", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);
        mockFirestoreDocs.set("users/user123", {
          anonymousId: "anon_only",
        });

        await expect(
          wrapped({ draftId: "art_id_test", title: "Title", durationMs: 1000 }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
        ).rejects.toThrow("User profile has incomplete anonymous identity.");
      });

      it("C. should reject publication if anonymousId is empty/blank", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);
        mockFirestoreDocs.set("users/user123", {
          anonymousId: "   ",
          anonymousName: "Valid Name",
        });

        await expect(
          wrapped({ draftId: "art_id_test", title: "Title", durationMs: 1000 }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
        ).rejects.toThrow("User profile has incomplete anonymous identity.");
      });

      it("D. should reject publication if anonymousName is empty/blank", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);
        mockFirestoreDocs.set("users/user123", {
          anonymousId: "anon_valid",
          anonymousName: "",
        });

        await expect(
          wrapped({ draftId: "art_id_test", title: "Title", durationMs: 1000 }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
        ).rejects.toThrow("User profile has incomplete anonymous identity.");
      });

      it("E. should proceed normally when valid anonymous identity is present", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);
        mockFirestoreDocs.set("users/user123", {
          anonymousId: "anon_valid_123",
          anonymousName: "Valid Poet",
        });

        const res = await wrapped(
          { draftId: "art_id_test", title: "Title", durationMs: 1000 },
          { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        );
        expect(res).toEqual({ status: "SUCCESS", artifactId: "art_id_test" });

        const writtenPayload = mockFirestoreDocs.get("artifacts/art_id_test");
        expect(writtenPayload.author).toEqual({
          anonymousId: "anon_valid_123",
          name: "Valid Poet",
          sigil: "",
          sigilSeed: "",
          sigilColor: "#FFD700",
          sigilConfig: {},
        });
      });

      it("F. should include complete AuthorSnapshot when full sigil identity fields are present", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);
        mockFirestoreDocs.set("users/user123", {
          anonymousId: "anon_full_123",
          anonymousName: "Full Poet",
          anonymousSigil: "sigil_wave_1",
          sigilSeed: "seed_999",
          sigilColor: "#336699",
          sigilConfig: { pattern: "geometric", symmetry: 4 },
        });

        const res = await wrapped(
          { draftId: "art_id_test", title: "Title", durationMs: 1000 },
          { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        );
        expect(res).toEqual({ status: "SUCCESS", artifactId: "art_id_test" });

        const writtenPayload = mockFirestoreDocs.get("artifacts/art_id_test");
        expect(writtenPayload.author).toEqual({
          anonymousId: "anon_full_123",
          name: "Full Poet",
          sigil: "sigil_wave_1",
          sigilSeed: "seed_999",
          sigilColor: "#336699",
          sigilConfig: { pattern: "geometric", symmetry: 4 },
        });
      });
    });

    // Objective 4: Idempotency Ownership
    describe("Objective 4: Idempotency Ownership", () => {
      beforeEach(() => {
        mockStorageFiles.set("artifacts/art_idem.m4a", {
          exists: true,
          metadata: { size: "1000" },
        });
        mockFirestoreDocs.set("users/user123", {
          anonymousId: "anon_idem",
          anonymousName: "Idem User",
        });
      });

      it("A. Caller has valid reservation + artifact already ACTIVE -> idempotent SUCCESS", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);

        mockFirestoreDocs.set("users/user123/private/published_artifacts/artifacts/art_idem", { episodeNumber: 1 });
        mockFirestoreDocs.set("artifacts/art_idem", {
          status: "ACTIVE",
          title: "Already Active Artifact",
        });

        const res = await wrapped(
          { draftId: "art_idem", title: "Title", durationMs: 1000 },
          { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        );
        expect(res).toEqual({ status: "SUCCESS", artifactId: "art_idem" });
        expect(transactionSetCalls.length).toBe(0); // No overwrite
      });

      it("B. Caller has NO reservation + same ACTIVE artifact exists -> must NOT return SUCCESS (throws permission-denied)", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);

        // NO reservation in users/attacker_uid/private/published_artifacts/artifacts/art_idem
        mockFirestoreDocs.set("artifacts/art_idem", {
          status: "ACTIVE",
          title: "Existing Active Artifact",
        });

        await expect(
          wrapped({ draftId: "art_idem", title: "Title", durationMs: 1000 }, { app: { appId: "test-app-id" }, auth: { uid: "attacker_uid", token: { activeSessionId: "session_attacker" } } } as any)
        ).rejects.toThrow("No publication reservation found for this user.");
      });

      it("C. Caller has reservation but artifact exists in non-ACTIVE state -> throws failed-precondition", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);

        mockFirestoreDocs.set("users/user123/private/published_artifacts/artifacts/art_idem", { episodeNumber: 1 });
        mockFirestoreDocs.set("artifacts/art_idem", {
          status: "FLAGGED",
          title: "Flagged Artifact",
        });

        await expect(
          wrapped({ draftId: "art_idem", title: "Title", durationMs: 1000 }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
        ).rejects.toThrow("Artifact art_idem exists in non-active state (FLAGGED).");
      });

      it("D. New artifact + valid reservation -> normal creation path", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);

        setMockReservation("art_idem", { title: "New Title" });
        // Artifact doc does NOT exist yet

        const res = await wrapped(
          { draftId: "art_idem", title: "New Title", durationMs: 1000 },
          { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        );

        expect(res).toEqual({ status: "SUCCESS", artifactId: "art_idem" });
        expect(transactionSetCalls.length).toBeGreaterThanOrEqual(2);
        const artCall = transactionSetCalls.find((c) => c.refPath === "artifacts/art_idem")!;
        expect(artCall.payload.status).toBe("ACTIVE");
      });
    });

    // Objective 5: Responsible Anonymity
    describe("Objective 5: Responsible Anonymity", () => {
      it("should ensure public artifact payload contains no Auth UID, no reservation path, no device ID, and uses identityResetVersion", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);

        mockStorageFiles.set("artifacts/art_anon_inspect.m4a", {
          exists: true,
          metadata: { size: "2000" },
        });

        setMockReservation("art_anon_inspect", { userId: "auth_uid_999", title: "Anonymity Test" });
        mockFirestoreDocs.set("users/auth_uid_999/private/settings", { activeSessionId: "session_999" });
        mockFirestoreDocs.set("users/auth_uid_999", {
          anonymousId: "public_anon_id_77",
          anonymousName: "Quiet Echo",
          identityMetadata: { identityResetVersion: 5 },
        });

        await wrapped(
          { draftId: "art_anon_inspect", title: "Anonymity Test", durationMs: 2500 },
          { app: { appId: "test-app-id" }, auth: { uid: "auth_uid_999", token: { activeSessionId: "session_999" } } } as any
        );

        const payload = mockFirestoreDocs.get("artifacts/art_anon_inspect");

        // Verify platform-authoritative ownership userId
        expect(payload.userId).toBe("auth_uid_999");

        // Verify absence of non-standard identity / internal fields
        expect(payload.uid).toBeUndefined();
        expect(payload.user_id).toBeUndefined();
        expect(payload.authUid).toBeUndefined();
        expect(payload.privateReservationPath).toBeUndefined();
        expect(payload.deviceId).toBeUndefined();

        // Verify public identity
        expect(payload.author).toEqual({
          anonymousId: "public_anon_id_77",
          name: "Quiet Echo",
          sigil: "",
          sigilSeed: "",
          sigilColor: "#FFD700",
          sigilConfig: {},
        });

        // Verify identity version matches authoritative user profile
        expect(payload.identityVersion).toBe(5);
        expect(payload.identityPropagationVersion).toBe(5);
      });

      it("should set payload.userId strictly to context.auth.uid even if client attempts to supply a custom userId parameter", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);

        mockStorageFiles.set("artifacts/art_spoof_user.m4a", {
          exists: true,
          metadata: { size: "2000" },
        });

        setMockReservation("art_spoof_user", { userId: "auth_uid_999", title: "Spoof Test" });
        mockFirestoreDocs.set("users/auth_uid_999/private/settings", {
          activeSessionId: "session_999",
        });
        mockFirestoreDocs.set("users/auth_uid_999", {
          anonymousId: "public_anon_id_77",
          anonymousName: "Quiet Echo",
        });

        await wrapped(
          { draftId: "art_spoof_user", title: "Spoof Test", durationMs: 2500, userId: "hacker_uid_666" },
          { app: { appId: "test-app-id" }, auth: { uid: "auth_uid_999", token: { activeSessionId: "session_999" } } } as any
        );

        const payload = mockFirestoreDocs.get("artifacts/art_spoof_user");
        expect(payload.userId).toBe("auth_uid_999");
        expect(payload.userId).not.toBe("hacker_uid_666");
      });
    });

    // Objective 6: Moderation Semantics
    describe("Objective 6: Moderation Semantics", () => {
      it("should preserve existing contract by initializing moderation status to SAFE", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);

        mockStorageFiles.set("artifacts/art_mod_test.m4a", {
          exists: true,
          metadata: { size: "1500" },
        });

        setMockReservation("art_mod_test", { title: "Moderation Test" });
        mockFirestoreDocs.set("users/user123", {
          anonymousId: "anon_mod",
          anonymousName: "Moderation Tester",
        });

        await wrapped(
          { draftId: "art_mod_test", title: "Moderation Test", durationMs: 1500 },
          { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        );

        const payload = mockFirestoreDocs.get("artifacts/art_mod_test");
        expect(payload.moderation).toBeDefined();
        expect(payload.moderation.status).toBe("SAFE");
        expect(payload.moderation.updatedAt).toBeDefined();
      });
    });

    // Objective 7: Fail-Closed Authoritative Episode Number
    describe("Objective 7: Fail-Closed Authoritative Episode Number", () => {
      beforeEach(() => {
        mockStorageFiles.set("artifacts/art_ep_test.m4a", {
          exists: true,
          metadata: { size: "1000" },
        });
        mockFirestoreDocs.set("users/user123", {
          anonymousId: "anon_ep_123",
          anonymousName: "Episode Poet",
        });
      });

      it("TEST A: reservation with valid episodeNumber 11 -> finalizePublish succeeds and includes episodeNumber 11", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);
        setMockReservation("art_ep_test", {
          episodeNumber: 11,
          title: "Episode 11 Title",
        });

        const res = await wrapped(
          { draftId: "art_ep_test", title: "Episode 11 Title", durationMs: 2000 },
          { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        );

        expect(res).toEqual({ status: "SUCCESS", artifactId: "art_ep_test" });
        const writtenPayload = mockFirestoreDocs.get("artifacts/art_ep_test");
        expect(writtenPayload.episodeNumber).toBe(11);
      });

      it("TEST B: reservation missing episodeNumber -> throws failed-precondition and creates no public artifact", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);
        mockFirestoreDocs.set("users/user123/private/published_artifacts/artifacts/art_ep_test", {
          createdAt: { _isServerTimestamp: true },
        });

        await expect(
          wrapped({ draftId: "art_ep_test", title: "Title", durationMs: 1000 }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
        ).rejects.toThrow("Reservation document missing authoritative episodeNumber");

        // Verify no public artifact was written
        expect(transactionSetCalls.filter(c => c.refPath === "artifacts/art_ep_test").length).toBe(0);
      });

      it("TEST C: reservation episodeNumber invalid type or value -> throws failed-precondition", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);

        // Case 1: String type
        setMockReservation("art_ep_test", {
          title: "Title",
          emotions: ["CALM"],
          episodeNumber: "11" as any,
        });

        await expect(
          wrapped({ draftId: "art_ep_test", title: "Title", emotions: ["CALM"], durationMs: 1000 }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
        ).rejects.toThrow("Reservation document missing authoritative episodeNumber");

        // Case 2: Negative number
        setMockReservation("art_ep_test", {
          title: "Title",
          emotions: ["CALM"],
          episodeNumber: -1,
        });

        await expect(
          wrapped({ draftId: "art_ep_test", title: "Title", emotions: ["CALM"], durationMs: 1000 }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
        ).rejects.toThrow("Reservation document missing authoritative episodeNumber");

        // Case 3: Null value
        setMockReservation("art_ep_test", {
          title: "Title",
          emotions: ["CALM"],
          episodeNumber: null as any,
        });

        await expect(
          wrapped({ draftId: "art_ep_test", title: "Title", emotions: ["CALM"], durationMs: 1000 }, { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any)
        ).rejects.toThrow("Reservation document missing authoritative episodeNumber");

        // Verify no public artifact was written
        expect(transactionSetCalls.filter(c => c.refPath === "artifacts/art_ep_test").length).toBe(0);
      });
    });

    // Standard Android No-Nonce finalizePublish Contract
    describe("Standard Android No-Nonce finalizePublish Contract", () => {
      beforeEach(() => {
        mockStorageFiles.set("artifacts/art_android_no_nonce.m4a", {
          exists: true,
          metadata: { size: "5000", metadata: { firebaseStorageDownloadTokens: "audio-token-android-123" } },
        });
        mockFirestoreDocs.set("users/user123", {
          anonymousId: "anon_android_1",
          anonymousName: "Android Publisher",
          identityMetadata: { identityResetVersion: 1 },
        });
      });

      it("succeeds and is idempotent when invoked with standard Android payload (omitting nonce and signatureMetadata)", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);

        setMockReservation("art_android_no_nonce", {
          title: "Standard Android Title",
          emotions: ["Calm"],
          episodeNumber: 1,
          identityResetVersion: 1,
        });

        // Standard Android finalizePublish payload contract (no nonce, no signature, no signatureMetadata)
        const androidPayload = {
          skipSignature: true, // Prevents test runner from automatically injecting signatureMetadata
          draftId: "art_android_no_nonce",
          title: "Standard Android Title",
          description: "Android standard finalize payload test",
          emotion: "Calm",
          emotions: ["Calm"],
          durationMs: 5000,
          amplitudeData: [0.1, 0.4, 0.8],
          primaryStyle: "REFLECTIVE",
          reactionVisibility: "APPROXIMATE",
          isPublic: true,
        };

        const authContext = {
          app: { appId: "test-app-id" },
          auth: { uid: "user123", token: { activeSessionId: "session_123" } },
        } as any;

        // 1. Confirm payload contains no nonce, signature, or signatureMetadata
        expect((androidPayload as any).signature).toBeUndefined();
        expect((androidPayload as any).signatureMetadata).toBeUndefined();
        expect((androidPayload as any).nonce).toBeUndefined();

        // 2. Execute finalizePublish with Android payload
        const res1 = await wrapped(androidPayload, authContext);
        expect(res1).toEqual({ status: "SUCCESS", artifactId: "art_android_no_nonce" });

        // 3. Verify reservation transitions correctly to PUBLISHED
        const reservationDoc = mockFirestoreDocs.get(
          "users/user123/private/published_artifacts/artifacts/art_android_no_nonce"
        );
        expect(reservationDoc).toBeDefined();
        expect(reservationDoc.status).toBe("PUBLISHED");

        // 4. Verify public Artifact document is created correctly
        const publicArtifact = mockFirestoreDocs.get("artifacts/art_android_no_nonce");
        expect(publicArtifact).toBeDefined();
        expect(publicArtifact.status).toBe("ACTIVE");
        expect(publicArtifact.title).toBe("Standard Android Title");
        expect(publicArtifact.emotions).toEqual(["Calm"]);
        expect(publicArtifact.durationMs).toBe(5000);
        expect(publicArtifact.episodeNumber).toBe(1);
        expect(publicArtifact.userId).toBe("user123");
        expect(publicArtifact.audioUrl).toContain("art_android_no_nonce.m4a");
        expect(publicArtifact.description).toBe("Android standard finalize payload test");

        // 5. Verify repeated finalizePublish request is idempotent without duplicate publication side effects
        const setCallsBefore = transactionSetCalls.length;
        const res2 = await wrapped(androidPayload, authContext);
        expect(res2).toEqual({ status: "SUCCESS", artifactId: "art_android_no_nonce" });

        const reservationDoc2 = mockFirestoreDocs.get(
          "users/user123/private/published_artifacts/artifacts/art_android_no_nonce"
        );
        expect(reservationDoc2.status).toBe("PUBLISHED");

        const publicArtifact2 = mockFirestoreDocs.get("artifacts/art_android_no_nonce");
        expect(publicArtifact2.status).toBe("ACTIVE");
        // Confirm no duplicate transaction set calls occurred on second execution
        expect(transactionSetCalls.length).toBe(setCallsBefore);
      });
    });

    // Backend-Enforced Emergency Publishing Pause (system/config)
    describe("Emergency Publishing Pause (system/config)", () => {
      beforeEach(() => {
        mockStorageFiles.set("artifacts/art_pause_test.m4a", {
          exists: true,
          metadata: { size: "2000" },
        });
        mockFirestoreDocs.set("users/user123", {
          anonymousId: "anon_pause",
          anonymousName: "Pause Tester",
        });
      });

      it("1. Publishing enabled: valid preparePublish and finalizePublish requests retain intended behavior", async () => {
        mockFirestoreDocs.set("system/config", { publishingEnabled: true });

        const wrappedPrepare = testEnv.wrap(myFunctions.preparePublish);
        const prepRes = await wrappedPrepare(
          { draftId: "art_pause_test", title: "Pause Test Title", emotions: ["Calm"] },
          { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        );
        expect(prepRes).toEqual({ status: "RESERVED", draftId: "art_pause_test", episodeNumber: 1 });

        const wrappedFinalize = testEnv.wrap(myFunctions.finalizePublish);
        const finRes = await wrappedFinalize(
          { draftId: "art_pause_test", title: "Pause Test Title", durationMs: 2000, emotions: ["Calm"] },
          { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        );
        expect(finRes).toEqual({ status: "SUCCESS", artifactId: "art_pause_test" });
      });

      it("2. Publishing disabled: preparePublish rejects without allocating episode or reservation", async () => {
        mockFirestoreDocs.set("system/config", { publishingEnabled: false });

        const wrappedPrepare = testEnv.wrap(myFunctions.preparePublish);
        await expect(
          wrappedPrepare(
            { draftId: "art_blocked_prepare" },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          )
        ).rejects.toThrow("Publishing is currently paused.");

        // Verify reservation doc and sequence counter were NOT modified or created
        expect(mockFirestoreDocs.get("users/user123/private/published_artifacts/artifacts/art_blocked_prepare")).toBeUndefined();
        expect(mockFirestoreDocs.get("users/user123/private/sequence")).toBeUndefined();
      });

      it("2b. Publishing disabled: reserveEpisode rejects without allocating episode or reservation", async () => {
        mockFirestoreDocs.set("system/config", { publishingEnabled: false });

        const wrappedReserve = testEnv.wrap(myFunctions.reserveEpisode);
        await expect(
          wrappedReserve(
            { draftId: "art_blocked_reserve" },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          )
        ).rejects.toThrow("Publishing is currently paused.");

        expect(mockFirestoreDocs.get("users/user123/private/published_artifacts/artifacts/art_blocked_reserve")).toBeUndefined();
        expect(mockFirestoreDocs.get("users/user123/private/sequence")).toBeUndefined();
      });

      it("3. Publishing disabled: finalizePublish cannot activate an unpublished Artifact", async () => {
        mockFirestoreDocs.set("system/config", { publishingEnabled: false });
        mockFirestoreDocs.set("users/user123/private/published_artifacts/artifacts/art_pause_test", { episodeNumber: 1 });

        const wrappedFinalize = testEnv.wrap(myFunctions.finalizePublish);
        await expect(
          wrappedFinalize(
            { draftId: "art_pause_test", title: "Blocked Finalize Title", durationMs: 2000 },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          )
        ).rejects.toThrow("Publishing is currently paused.");

        // Verify public artifact doc was NOT created
        expect(mockFirestoreDocs.get("artifacts/art_pause_test")).toBeUndefined();
      });

      it("4. Missing configuration: preparePublish and finalizePublish fail closed", async () => {
        mockFirestoreDocs.delete("system/config");
        mockFirestoreDocs.set("users/user123/private/published_artifacts/artifacts/art_pause_test", { episodeNumber: 1 });

        const wrappedPrepare = testEnv.wrap(myFunctions.preparePublish);
        await expect(
          wrappedPrepare(
            { draftId: "art_pause_missing" },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          )
        ).rejects.toThrow("Publishing is currently paused.");

        const wrappedFinalize = testEnv.wrap(myFunctions.finalizePublish);
        await expect(
          wrappedFinalize(
            { draftId: "art_pause_test", title: "Missing Config Title", durationMs: 2000 },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          )
        ).rejects.toThrow("Publishing is currently paused.");
      });

      it("4b. Malformed configuration: non-boolean or missing field fails closed", async () => {
        // String type
        mockFirestoreDocs.set("system/config", { publishingEnabled: "true" });

        const wrappedPrepare = testEnv.wrap(myFunctions.preparePublish);
        await expect(
          wrappedPrepare(
            { draftId: "art_malformed" },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          )
        ).rejects.toThrow("Publishing is currently paused.");

        // Empty object
        mockFirestoreDocs.set("system/config", {});

        const wrappedFinalize = testEnv.wrap(myFunctions.finalizePublish);
        await expect(
          wrappedFinalize(
            { draftId: "art_pause_test", title: "Malformed Config Title", durationMs: 2000 },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          )
        ).rejects.toThrow("Publishing is currently paused.");
      });

      it("5. Configuration read failure: checkPublishingEnabled handles errors and defaults to false", async () => {
        const dbMock = {
          doc: jest.fn(() => ({
            get: jest.fn(async () => {
              throw new Error("Firestore connection error");
            }),
          })),
        } as any;

        const isEnabled = await myFunctions.checkPublishingEnabled(dbMock);
        expect(isEnabled).toBe(false);
      });

      it("6. Existing authentication and active-session checks remain enforced", async () => {
        mockFirestoreDocs.set("system/config", { publishingEnabled: false });

        const wrappedPrepare = testEnv.wrap(myFunctions.preparePublish);
        await expect(
          wrappedPrepare({ draftId: "art_test" }, { app: { appId: "test" }, auth: null } as any)
        ).rejects.toThrow("Authentication required.");

        const wrappedFinalize = testEnv.wrap(myFunctions.finalizePublish);
        await expect(
          wrappedFinalize({ draftId: "art_test", title: "Title", durationMs: 1000 }, { app: { appId: "test" }, auth: null } as any)
        ).rejects.toThrow("Authentication required.");
      });

      it("7. An already-active Artifact remains consistent under repeated finalization attempts during pause", async () => {
        mockFirestoreDocs.set("system/config", { publishingEnabled: false });

        mockFirestoreDocs.set("users/user123/private/published_artifacts/artifacts/art_already_active", { episodeNumber: 1 });
        mockFirestoreDocs.set("artifacts/art_already_active", {
          status: "ACTIVE",
          userId: "user123",
          title: "Previously Published Active Artifact",
        });

        const wrappedFinalize = testEnv.wrap(myFunctions.finalizePublish);
        const res = await wrappedFinalize(
          { draftId: "art_already_active", title: "Title", durationMs: 2000 },
          { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        );

        expect(res).toEqual({ status: "SUCCESS", artifactId: "art_already_active" });
      });

      it("8. Upload blocked at finalization remains recoverable when publishing is re-enabled", async () => {
        // Step A: Prepare reservation and upload audio while publishing is enabled
        mockFirestoreDocs.set("system/config", { publishingEnabled: true });

        const wrappedPrepare = testEnv.wrap(myFunctions.preparePublish);
        await wrappedPrepare(
          { draftId: "art_recoverable", title: "Recoverable Title", emotions: ["Calm"] },
          { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        );

        mockStorageFiles.set("artifacts/art_recoverable.m4a", {
          exists: true,
          metadata: { size: "2000" },
        });

        // Step B: Operator pauses publishing
        mockFirestoreDocs.set("system/config", { publishingEnabled: false });

        const wrappedFinalize = testEnv.wrap(myFunctions.finalizePublish);
        await expect(
          wrappedFinalize(
            { draftId: "art_recoverable", title: "Recoverable Title", durationMs: 2000, emotions: ["Calm"] },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          )
        ).rejects.toThrow("Publishing is currently paused.");

        // Verify storage and reservation remain intact
        expect(mockStorageFiles.get("artifacts/art_recoverable.m4a")?.exists).toBe(true);
        expect(mockFirestoreDocs.get("users/user123/private/published_artifacts/artifacts/art_recoverable")).toBeDefined();
        expect(mockFirestoreDocs.get("artifacts/art_recoverable")).toBeUndefined();

        // Step C: Operator re-enables publishing
        mockFirestoreDocs.set("system/config", { publishingEnabled: true });

        const retryRes = await wrappedFinalize(
          { draftId: "art_recoverable", title: "Recoverable Title", durationMs: 2000, emotions: ["Calm"] },
          { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        );

        expect(retryRes).toEqual({ status: "SUCCESS", artifactId: "art_recoverable" });
        expect(mockFirestoreDocs.get("artifacts/art_recoverable")).toBeDefined();
        expect(mockFirestoreDocs.get("artifacts/art_recoverable").status).toBe("ACTIVE");
      });
    });

    // Phase 2.2D: Section 6 Required Regression Tests - Backend integrity
    describe("Phase 2.2D Backend Integrity (Approved Metadata Verification)", () => {
      beforeEach(() => {
        mockStorageFiles.set("artifacts/art_meta_test.m4a", {
          exists: true,
          metadata: { size: "2000" },
        });
        mockFirestoreDocs.set("users/user123", {
          anonymousId: "anon_meta",
          anonymousName: "Meta Poet",
        });
      });

      it("matching approved metadata is accepted", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);
        setMockReservation("art_meta_test", {
          title: "Approved Story Title",
          emotions: ["Calm", "Grateful"],
        });

        const res = await wrapped(
          {
            draftId: "art_meta_test",
            title: "Approved Story Title",
            emotions: ["Calm", "Grateful"],
            durationMs: 3000,
          },
          { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        );

        expect(res).toEqual({ status: "SUCCESS", artifactId: "art_meta_test" });
        const writtenPayload = mockFirestoreDocs.get("artifacts/art_meta_test");
        expect(writtenPayload.title).toBe("Approved Story Title");
        expect(writtenPayload.emotions).toEqual(["Calm", "Grateful"]);
      });

      it("modified title is rejected with failed-precondition", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);
        setMockReservation("art_meta_test", {
          title: "Approved Original Title",
          emotions: ["Calm"],
        });

        await expect(
          wrapped(
            {
              draftId: "art_meta_test",
              title: "Tampered Modified Title",
              emotions: ["Calm"],
              durationMs: 3000,
            },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          )
        ).rejects.toThrow("Publication title does not match approved reservation snapshot.");

        // Verify no artifact written
        expect(transactionSetCalls.filter((c) => c.refPath === "artifacts/art_meta_test").length).toBe(0);
      });

      it("modified emotions are rejected with failed-precondition", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);
        setMockReservation("art_meta_test", {
          title: "Approved Title",
          emotions: ["Calm"],
        });

        await expect(
          wrapped(
            {
              draftId: "art_meta_test",
              title: "Approved Title",
              emotions: ["Happy"],
              durationMs: 3000,
            },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          )
        ).rejects.toThrow("Publication emotions do not match approved reservation snapshot.");

        expect(transactionSetCalls.filter((c) => c.refPath === "artifacts/art_meta_test").length).toBe(0);
      });

      it("stale approval reference (missing approved snapshot) is rejected", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);
        // Stale modern reservation with metadataDigest but missing approved metadata snapshot fields
        mockFirestoreDocs.set("users/user123/private/published_artifacts/artifacts/art_meta_test", {
          episodeNumber: 1,
          metadataDigest: "stale_hash_without_approved_fields",
          createdAt: { _isServerTimestamp: true },
        });

        await expect(
          wrapped(
            {
              draftId: "art_meta_test",
              title: "Approved Title",
              emotions: ["Calm"],
              durationMs: 3000,
            },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          )
        ).rejects.toThrow("Publication reservation missing approved metadata snapshot or is stale.");
      });

      it("wrong user or draft reference is rejected with permission-denied", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);
        setMockReservation("art_meta_test", {
          userId: "user123",
          title: "Approved Title",
          emotions: ["Calm"],
        });

        await expect(
          wrapped(
            {
              draftId: "art_meta_test",
              title: "Approved Title",
              emotions: ["Calm"],
              durationMs: 3000,
            },
            { app: { appId: "test-app-id" }, auth: { uid: "attacker_uid", token: { activeSessionId: "session_attacker" } } } as any
          )
        ).rejects.toThrow("No publication reservation found for this user.");
      });

      it("duplicate finalization remains idempotent", async () => {
        const wrapped = testEnv.wrap(myFunctions.finalizePublish);
        setMockReservation("art_meta_test", {
          title: "Approved Title",
          emotions: ["Calm"],
        });

        const firstRes = await wrapped(
          {
            draftId: "art_meta_test",
            title: "Approved Title",
            emotions: ["Calm"],
            durationMs: 3000,
          },
          { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        );
        expect(firstRes).toEqual({ status: "SUCCESS", artifactId: "art_meta_test" });

        // Second call with same payload on active artifact
        const secondRes = await wrapped(
          {
            draftId: "art_meta_test",
            title: "Approved Title",
            emotions: ["Calm"],
            durationMs: 3000,
          },
          { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
        );
        expect(secondRes).toEqual({ status: "SUCCESS", artifactId: "art_meta_test" });
      });
    });

    // Phase 2.2F: Section 9 Required Regression Tests
    describe("Phase 2.2F: Server-Side Approval and Transcript Integrity Remediation", () => {
      beforeEach(() => {
        mockFirestoreDocs.set("system/config", { publishingEnabled: true });
        mockFirestoreDocs.set("users/user123/private/settings", { activeSessionId: "session_123" });
        mockFirestoreDocs.set("users/user123", {
          anonymousId: "anon_22f",
          anonymousName: "Integrity Author",
          identityMetadata: { identityResetVersion: 0 },
        });
        mockStorageFiles.set("artifacts/art_22f.m4a", {
          exists: true,
          metadata: { size: "2048", metadata: { firebaseStorageDownloadTokens: "audio-token-22f" } },
        });
      });

      describe("Priority 2: Reservation Immutability (Defect D3)", () => {
        it("first creation succeeds with full approved metadata and transcript digest", async () => {
          const wrapped = testEnv.wrap(myFunctions.preparePublish);
          const sampleSegments = [{ text: "Hello transcript", startMs: 0, endMs: 1000 }];
          const transDigest = myFunctions.computeTranscriptDigest(sampleSegments);

          const res = await wrapped(
            {
              draftId: "art_res_1",
              title: "Initial Title",
              emotions: ["Calm", "Grateful"],
              transcriptDigest: transDigest,
            },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          );

          expect(res).toEqual({ status: "RESERVED", draftId: "art_res_1", episodeNumber: 1 });
          const doc = mockFirestoreDocs.get("users/user123/private/published_artifacts/artifacts/art_res_1");
          expect(doc.approvedTitle).toBe("Initial Title");
          expect(doc.approvedEmotions).toEqual(["Calm", "Grateful"]);
          expect(doc.metadataDigest).toBe(myFunctions.computeMetadataDigest("Initial Title", ["Calm", "Grateful"]));
          expect(doc.transcriptDigest).toBe(transDigest);
        });

        it("repeated request with identical approved metadata is idempotent", async () => {
          const wrapped = testEnv.wrap(myFunctions.preparePublish);
          const sampleSegments = [{ text: "Hello transcript", startMs: 0, endMs: 1000 }];
          const transDigest = myFunctions.computeTranscriptDigest(sampleSegments);

          // First creation
          await wrapped(
            {
              draftId: "art_res_idem",
              title: "Immutable Title",
              emotions: ["Calm"],
              transcriptDigest: transDigest,
            },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          );

          // Identical retry
          const retryRes = await wrapped(
            {
              draftId: "art_res_idem",
              title: "Immutable Title",
              emotions: ["Calm"],
              transcriptDigest: transDigest,
            },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          );

          expect(retryRes).toEqual({ status: "RESERVED", draftId: "art_res_idem", episodeNumber: 1 });
        });

        it("repeated request with different title is rejected with failed-precondition", async () => {
          const wrapped = testEnv.wrap(myFunctions.preparePublish);
          await wrapped(
            { draftId: "art_res_mut", title: "Original Title", emotions: ["Calm"] },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          );

          await expect(
            wrapped(
              { draftId: "art_res_mut", title: "Tampered Title", emotions: ["Calm"] },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Publication reservation already exists with different approved title.");
        });

        it("repeated request with different emotions is rejected with failed-precondition", async () => {
          const wrapped = testEnv.wrap(myFunctions.preparePublish);
          await wrapped(
            { draftId: "art_res_emo", title: "Story Title", emotions: ["Calm"] },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          );

          await expect(
            wrapped(
              { draftId: "art_res_emo", title: "Story Title", emotions: ["Happy"] },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Publication reservation already exists with different approved emotions.");
        });

        it("repeated request with permuted emotion order is rejected with failed-precondition", async () => {
          const wrapped = testEnv.wrap(myFunctions.preparePublish);
          await wrapped(
            { draftId: "art_res_order", title: "Order Title", emotions: ["Calm", "Grateful"] },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          );

          // Same emotions, but reversed order
          await expect(
            wrapped(
              { draftId: "art_res_order", title: "Order Title", emotions: ["Grateful", "Calm"] },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Publication reservation already exists with different approved emotions.");
        });

        it("repeated request with different transcript digest is rejected with failed-precondition", async () => {
          const wrapped = testEnv.wrap(myFunctions.preparePublish);
          await wrapped(
            {
              draftId: "art_res_td",
              title: "Title",
              emotions: ["Calm"],
              transcriptDigest: "digest_original_aaa",
            },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          );

          await expect(
            wrapped(
              {
                draftId: "art_res_td",
                title: "Title",
                emotions: ["Calm"],
                transcriptDigest: "digest_tampered_bbb",
              },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Publication reservation already exists with different approved transcript digest.");
        });
      });

      describe("Priority 3: Backend Transcript Integrity (Defect D1)", () => {
        it("matching uploaded transcript is accepted and verified", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          const sampleSegments = [
            { text: "Approved line 1", startMs: 0, endMs: 1200 },
            { text: "Approved line 2", startMs: 1201, endMs: 2400 },
          ];
          const approvedDigest = myFunctions.computeTranscriptDigest(sampleSegments);

          setMockReservation("art_22f", {
            title: "Transcript Story",
            emotions: ["Calm"],
            transcriptDigest: approvedDigest,
          });

          mockStorageFiles.set("transcripts/art_22f.json", {
            exists: true,
            metadata: { size: "500", metadata: { firebaseStorageDownloadTokens: "trans-token-22f" } },
            content: JSON.stringify(sampleSegments),
          });

          const res = await wrapped(
            { draftId: "art_22f", title: "Transcript Story", emotions: ["Calm"], durationMs: 2500 },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          );

          expect(res).toEqual({ status: "SUCCESS", artifactId: "art_22f" });
          const payload = mockFirestoreDocs.get("artifacts/art_22f");
          expect(payload.transcriptUrl).toBe(
            "https://firebasestorage.googleapis.com/v0/b/myartifact-555e3.firebasestorage.app/o/transcripts%2Fart_22f.json?alt=media&token=trans-token-22f"
          );
        });

        it("modified transcript content in Storage is rejected with failed-precondition", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          const approvedSegments = [{ text: "Original authentic line", startMs: 0, endMs: 1000 }];
          const approvedDigest = myFunctions.computeTranscriptDigest(approvedSegments);

          setMockReservation("art_22f", {
            title: "Transcript Story",
            emotions: ["Calm"],
            transcriptDigest: approvedDigest,
          });

          // Attacker replaced transcript content in Storage with modified text
          const tamperedSegments = [{ text: "Tampered malicious line", startMs: 0, endMs: 1000 }];
          mockStorageFiles.set("transcripts/art_22f.json", {
            exists: true,
            metadata: { size: "500" },
            content: JSON.stringify(tamperedSegments),
          });

          await expect(
            wrapped(
              { draftId: "art_22f", title: "Transcript Story", emotions: ["Calm"], durationMs: 2500 },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Transcript digest does not match approved reservation snapshot.");

          expect(transactionSetCalls.length).toBe(0);
        });

        it("missing transcript in Storage when approved is rejected with failed-precondition", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          setMockReservation("art_22f", {
            title: "Transcript Story",
            emotions: ["Calm"],
            transcriptDigest: "approved_digest_123",
          });

          // File not uploaded to Storage (exists: false)

          await expect(
            wrapped(
              { draftId: "art_22f", title: "Transcript Story", emotions: ["Calm"], durationMs: 2500 },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Approved transcript missing from Storage.");
        });

        it("malformed JSON transcript in Storage is rejected with invalid-argument", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          setMockReservation("art_22f", {
            title: "Transcript Story",
            emotions: ["Calm"],
            transcriptDigest: "some_digest",
          });

          mockStorageFiles.set("transcripts/art_22f.json", {
            exists: true,
            metadata: { size: "100" },
            content: "{ invalid json: true, broken... ",
          });

          await expect(
            wrapped(
              { draftId: "art_22f", title: "Transcript Story", emotions: ["Calm"], durationMs: 2500 },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Malformed transcript JSON in Storage.");
        });

        it("non-array transcript JSON in Storage is rejected with invalid-argument", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          setMockReservation("art_22f", {
            title: "Transcript Story",
            emotions: ["Calm"],
            transcriptDigest: "some_digest",
          });

          mockStorageFiles.set("transcripts/art_22f.json", {
            exists: true,
            metadata: { size: "100" },
            content: JSON.stringify({ notAnArray: true }),
          });

          await expect(
            wrapped(
              { draftId: "art_22f", title: "Transcript Story", emotions: ["Calm"], durationMs: 2500 },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Transcript content must be an array of segments.");
        });

        it("oversized transcript (>5MB) in Storage is rejected with invalid-argument", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          setMockReservation("art_22f", {
            title: "Transcript Story",
            emotions: ["Calm"],
            transcriptDigest: "some_digest",
          });

          mockStorageFiles.set("transcripts/art_22f.json", {
            exists: true,
            metadata: { size: (6 * 1024 * 1024).toString() },
            content: "[]",
          });

          await expect(
            wrapped(
              { draftId: "art_22f", title: "Transcript Story", emotions: ["Calm"], durationMs: 2500 },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Transcript object exceeds 5MB size limit.");
        });

        it("unapproved transcript uploaded to Storage when no transcript approved is rejected", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          // Reservation with NO transcriptDigest approved
          setMockReservation("art_22f", {
            title: "Story Without Transcript",
            emotions: ["Calm"],
          });

          // Attacker sneaks a transcript into Storage
          mockStorageFiles.set("transcripts/art_22f.json", {
            exists: true,
            metadata: { size: "200" },
            content: JSON.stringify([{ text: "Sneaked", startMs: 0, endMs: 500 }]),
          });

          await expect(
            wrapped(
              { draftId: "art_22f", title: "Story Without Transcript", emotions: ["Calm"], durationMs: 2500 },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Unapproved transcript uploaded to Storage.");
        });

        it("artifact approved without transcript succeeds and omits transcriptUrl", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          setMockReservation("art_22f", {
            title: "Story Without Transcript",
            emotions: ["Calm"],
          });

          const res = await wrapped(
            { draftId: "art_22f", title: "Story Without Transcript", emotions: ["Calm"], durationMs: 2500 },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          );

          expect(res).toEqual({ status: "SUCCESS", artifactId: "art_22f" });
          const payload = transactionSetCalls[0].payload;
          expect(payload.transcriptUrl).toBeUndefined();
        });
      });

      describe("Priority 4: Emotion Order Integrity (Defect D4)", () => {
        it("preserves approved emotion order and primary emotion in public artifact document", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          setMockReservation("art_22f", {
            title: "Multi-Emotion Story",
            emotions: ["Calm", "Grateful"],
          });

          const res = await wrapped(
            { draftId: "art_22f", title: "Multi-Emotion Story", emotions: ["Calm", "Grateful"], durationMs: 3000 },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          );

          expect(res).toEqual({ status: "SUCCESS", artifactId: "art_22f" });
          const payload = mockFirestoreDocs.get("artifacts/art_22f");
          expect(payload.emotion).toBe("Calm");
          expect(payload.emotionTag).toBe("Calm");
          expect(payload.emotions).toEqual(["Calm", "Grateful"]);
        });

        it("rejects permuted emotions payload that alters primary emotion", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          setMockReservation("art_22f", {
            title: "Multi-Emotion Story",
            emotions: ["Calm", "Grateful"],
          });

          // Attacker submits payload with permuted emotions ["Grateful", "Calm"]
          await expect(
            wrapped(
              { draftId: "art_22f", title: "Multi-Emotion Story", emotions: ["Grateful", "Calm"], durationMs: 3000 },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Publication emotions do not match approved reservation snapshot.");
        });
      });

      describe("Priority 5: Canonicalization and Digest Equivalence (Defect D5)", () => {
        it("produces deterministic canonical digest for whitespace, unicode, and ordered emotions", () => {
          const d1 = myFunctions.computeMetadataDigest(" My Title ", ["Calm", "Grateful"]);
          const d2 = myFunctions.computeMetadataDigest("My Title", ["calm", "GRATEFUL"]);
          const dReversed = myFunctions.computeMetadataDigest("My Title", ["GRATEFUL", "calm"]);

          expect(d1).toBe(d2);
          expect(d1).not.toBe(dReversed);
        });

        it("transcript digest is deterministic and whitespace-normalized", () => {
          const segments1 = [
            { text: "  Hello world  ", startMs: 0, endMs: 1000 },
            { text: "Second sentence\n", startMs: 1001, endMs: 2000 },
          ];
          const segments2 = [
            { text: "Hello world", startMs: 0, endMs: 1000 },
            { text: "Second sentence", startMs: 1001, endMs: 2000 },
          ];

          const d1 = myFunctions.computeTranscriptDigest(segments1);
          const d2 = myFunctions.computeTranscriptDigest(segments2);
          expect(d1).toBe(d2);
          expect(d1.length).toBe(64); // SHA-256 hex string
        });
      });

      describe("Phase 2.2K: Limited Legacy Audio-Only Publishing Compatibility", () => {
        function setLegacyReservation(draftId: string, options: { episodeNumber?: number; userId?: string } = {}) {
          const uid = options.userId || "user123";
          mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/artifacts/${draftId}`, {
            draftId,
            episodeNumber: options.episodeNumber ?? 5,
            allocatedAt: { _isServerTimestamp: true },
            createdAt: { _isServerTimestamp: true },
            identityResetVersion: 0,
          });
          mockStorageFiles.set(`artifacts/${draftId}.m4a`, {
            exists: true,
            metadata: { size: 1024, metadata: { firebaseStorageDownloadTokens: "audio-token" } },
          });
        }

        it("1. Legacy audio-only publication succeeds", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          setLegacyReservation("draft_legacy_1", { episodeNumber: 7 });

          const res = await wrapped(
            {
              draftId: "draft_legacy_1",
              title: "Legacy Audio Episode",
              emotions: ["Calm", "Hopeful"],
              durationMs: 45000,
            },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          );

          expect(res).toEqual({ status: "SUCCESS", artifactId: "draft_legacy_1" });
          const createdArtifact = mockFirestoreDocs.get("artifacts/draft_legacy_1");
          expect(createdArtifact).toBeDefined();
          expect(createdArtifact.status).toBe("ACTIVE");
          expect(createdArtifact.title).toBe("Legacy Audio Episode");
          expect(createdArtifact.episodeNumber).toBe(7);
          expect(createdArtifact.emotion).toBe("Calm");
          expect(createdArtifact.emotions).toEqual(["Calm", "Hopeful"]);
          expect(createdArtifact.audioUrl).toContain("artifacts%2Fdraft_legacy_1.m4a");
          expect(createdArtifact.transcriptUrl).toBeUndefined();
        });

        it("2. Legacy transcript publication is rejected", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          setLegacyReservation("draft_legacy_2", { episodeNumber: 8 });
          mockStorageFiles.set("transcripts/draft_legacy_2.json", {
            exists: true,
            metadata: { size: 256 },
            content: JSON.stringify([{ text: "Forbidden transcript", startMs: 0, endMs: 1000 }]),
          });

          await expect(
            wrapped(
              {
                draftId: "draft_legacy_2",
                title: "Legacy Attempt With Transcript",
                emotions: ["Calm"],
                durationMs: 20000,
              },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Unapproved transcript uploaded to Storage.");

          expect(mockFirestoreDocs.get("artifacts/draft_legacy_2")).toBeUndefined();
        });

        it("3. Legacy invalid title is rejected", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          setLegacyReservation("draft_legacy_3");

          await expect(
            wrapped(
              { draftId: "draft_legacy_3", title: "   ", emotions: ["Calm"], durationMs: 10000 },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Title is required and must not exceed 70 characters.");

          await expect(
            wrapped(
              { draftId: "draft_legacy_3", title: "A".repeat(71), emotions: ["Calm"], durationMs: 10000 },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Title is required and must not exceed 70 characters.");

          expect(mockFirestoreDocs.get("artifacts/draft_legacy_3")).toBeUndefined();
        });

        it("4. Legacy invalid emotions are rejected", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          setLegacyReservation("draft_legacy_4");

          await expect(
            wrapped(
              { draftId: "draft_legacy_4", title: "Valid Title", emotions: ["DisallowedEmotion"], durationMs: 10000 },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Invalid emotion value: DisallowedEmotion");

          await expect(
            wrapped(
              { draftId: "draft_legacy_4", title: "Valid Title", emotions: [], durationMs: 10000 },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("At least 1 emotion is required.");

          await expect(
            wrapped(
              { draftId: "draft_legacy_4", title: "Valid Title", emotions: ["Calm", "Hopeful", "Joy", "Sadness"], durationMs: 10000 },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Maximum 3 emotions allowed.");

          expect(mockFirestoreDocs.get("artifacts/draft_legacy_4")).toBeUndefined();
        });

        it("5. Legacy primary emotion mismatch is rejected", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          setLegacyReservation("draft_legacy_5");

          await expect(
            wrapped(
              {
                draftId: "draft_legacy_5",
                title: "Valid Title",
                emotions: ["Calm", "Grateful"],
                emotion: "Grateful",
                durationMs: 10000,
              },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Primary emotion mismatch. Expected 'Calm', got 'Grateful'.");

          await expect(
            wrapped(
              {
                draftId: "draft_legacy_5",
                title: "Valid Title",
                emotions: ["Calm", "Grateful"],
                primaryEmotion: "Grateful",
                durationMs: 10000,
              },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Primary emotion mismatch. Expected 'Calm', got 'Grateful'.");

          expect(mockFirestoreDocs.get("artifacts/draft_legacy_5")).toBeUndefined();
        });

        it("6. Modern audio-only publishing remains successful", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          const title = "Modern Audio Only Story";
          const emotions = ["Calm", "Hopeful"];
          setMockReservation("draft_modern_audio", {
            title,
            emotions,
            episodeNumber: 12,
          });
          mockStorageFiles.set("artifacts/draft_modern_audio.m4a", {
            exists: true,
            metadata: { size: 2048, metadata: { firebaseStorageDownloadTokens: "audio-token" } },
          });

          const res = await wrapped(
            {
              draftId: "draft_modern_audio",
              title,
              emotions,
              durationMs: 30000,
            },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          );

          expect(res).toEqual({ status: "SUCCESS", artifactId: "draft_modern_audio" });
          const created = mockFirestoreDocs.get("artifacts/draft_modern_audio");
          expect(created).toBeDefined();
          expect(created.status).toBe("ACTIVE");
          expect(created.episodeNumber).toBe(12);
          expect(created.transcriptUrl).toBeUndefined();
        });

        it("7. Modern transcript publishing with matching digest succeeds", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          const segments = [{ text: "Valid transcript line", startMs: 0, endMs: 2000 }];
          const transcriptJson = JSON.stringify(segments);
          const digest = myFunctions.computeTranscriptDigest(segments);
          const title = "Modern With Transcript";
          const emotions = ["Calm"];

          setMockReservation("draft_modern_trans", {
            title,
            emotions,
            transcriptDigest: digest,
            episodeNumber: 15,
          });
          mockStorageFiles.set("artifacts/draft_modern_trans.m4a", {
            exists: true,
            metadata: { size: 2048, metadata: { firebaseStorageDownloadTokens: "audio-token" } },
          });
          mockStorageFiles.set("transcripts/draft_modern_trans.json", {
            exists: true,
            metadata: { size: transcriptJson.length, metadata: { firebaseStorageDownloadTokens: "t-token" } },
            content: transcriptJson,
          });

          const res = await wrapped(
            {
              draftId: "draft_modern_trans",
              title,
              emotions,
              durationMs: 2000,
            },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          );

          expect(res).toEqual({ status: "SUCCESS", artifactId: "draft_modern_trans" });
          const created = mockFirestoreDocs.get("artifacts/draft_modern_trans");
          expect(created.status).toBe("ACTIVE");
          expect(created.transcriptUrl).toContain("transcripts%2Fdraft_modern_trans.json");
        });

        it("8. Modern transcript tampering is rejected", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          const approvedSegments = [{ text: "Legitimate transcript", startMs: 0, endMs: 2000 }];
          const approvedDigest = myFunctions.computeTranscriptDigest(approvedSegments);
          const tamperedSegments = [{ text: "Tampered transcript text", startMs: 0, endMs: 2000 }];
          const tamperedJson = JSON.stringify(tamperedSegments);

          setMockReservation("draft_modern_tampered_t", {
            title: "Modern Story",
            emotions: ["Calm"],
            transcriptDigest: approvedDigest,
          });
          mockStorageFiles.set("artifacts/draft_modern_tampered_t.m4a", {
            exists: true,
            metadata: { size: 2048 },
          });
          mockStorageFiles.set("transcripts/draft_modern_tampered_t.json", {
            exists: true,
            metadata: { size: tamperedJson.length },
            content: tamperedJson,
          });

          await expect(
            wrapped(
              {
                draftId: "draft_modern_tampered_t",
                title: "Modern Story",
                emotions: ["Calm"],
                durationMs: 2000,
              },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Transcript digest does not match approved reservation snapshot.");

          expect(mockFirestoreDocs.get("artifacts/draft_modern_tampered_t")).toBeUndefined();
        });

        it("9. Modern metadata tampering is rejected", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          setMockReservation("draft_modern_meta_tamper", {
            title: "Approved Modern Title",
            emotions: ["Calm", "Hopeful"],
          });
          mockStorageFiles.set("artifacts/draft_modern_meta_tamper.m4a", {
            exists: true,
            metadata: { size: 1024 },
          });

          await expect(
            wrapped(
              { draftId: "draft_modern_meta_tamper", title: "Tampered Title", emotions: ["Calm", "Hopeful"], durationMs: 1000 },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Publication title does not match approved reservation snapshot.");

          await expect(
            wrapped(
              { draftId: "draft_modern_meta_tamper", title: "Approved Modern Title", emotions: ["Hopeful", "Calm"], durationMs: 1000 },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Publication emotions do not match approved reservation snapshot.");

          expect(mockFirestoreDocs.get("artifacts/draft_modern_meta_tamper")).toBeUndefined();
        });

        it("10. Modern reservations cannot fall back to legacy behavior when approval validation fails", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          setMockReservation("draft_no_fallback", {
            title: "Strict Approved Title",
            emotions: ["Calm"],
          });
          mockStorageFiles.set("artifacts/draft_no_fallback.m4a", {
            exists: true,
            metadata: { size: 1024 },
          });

          await expect(
            wrapped(
              { draftId: "draft_no_fallback", title: "Different Title", emotions: ["Calm"], durationMs: 5000 },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Publication title does not match approved reservation snapshot.");

          expect(mockFirestoreDocs.get("artifacts/draft_no_fallback")).toBeUndefined();
        });

        it("11. Failed finalization does not create a public Artifact", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          setLegacyReservation("draft_fail_verify");
          mockStorageFiles.set("transcripts/draft_fail_verify.json", {
            exists: true,
            metadata: { size: 100 },
            content: "[]",
          });

          await expect(
            wrapped(
              { draftId: "draft_fail_verify", title: "Valid Title", emotions: ["Calm"], durationMs: 5000 },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow();

          expect(mockFirestoreDocs.get("artifacts/draft_fail_verify")).toBeUndefined();
        });

        it("12. Retry and idempotency behavior remains correct", async () => {
          const wrapped = testEnv.wrap(myFunctions.finalizePublish);
          setLegacyReservation("draft_idem_legacy", { episodeNumber: 21 });

          const res1 = await wrapped(
            { draftId: "draft_idem_legacy", title: "Legacy Story", emotions: ["Calm"], durationMs: 10000 },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          );
          expect(res1).toEqual({ status: "SUCCESS", artifactId: "draft_idem_legacy" });

          const res2 = await wrapped(
            { draftId: "draft_idem_legacy", title: "Legacy Story", emotions: ["Calm"], durationMs: 10000 },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          );
          expect(res2).toEqual({ status: "SUCCESS", artifactId: "draft_idem_legacy" });
        });

        it("13. Episode sequence integrity remains correct", async () => {
          const wrappedPrepare = testEnv.wrap(myFunctions.preparePublish);
          const wrappedFinalize = testEnv.wrap(myFunctions.finalizePublish);

          mockFirestoreDocs.set("users/user123/private/sequence", { lastEpisodeNumber: 50 });
          mockFirestoreDocs.set("users/user123", {
            anonymousId: "anon_123",
            anonymousName: "Echo",
          });

          const prepRes = await wrappedPrepare(
            { draftId: "seq_test_1", title: "Seq Test", emotions: ["Calm"] },
            { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
          );
          expect(prepRes.episodeNumber).toBe(51);
          expect(mockFirestoreDocs.get("users/user123/private/sequence").lastEpisodeNumber).toBe(51);

          mockStorageFiles.set("artifacts/seq_test_1.m4a", { exists: true, metadata: { size: 1024 } });
          await expect(
            wrappedFinalize(
              { draftId: "seq_test_1", title: "Tampered Title", emotions: ["Calm"], durationMs: 5000 },
              { app: { appId: "test-app-id" }, auth: { uid: "user123", token: { activeSessionId: "session_123" } } } as any
            )
          ).rejects.toThrow("Publication title does not match approved reservation snapshot.");

          expect(mockFirestoreDocs.get("users/user123/private/sequence").lastEpisodeNumber).toBe(51);
        });

        describe("P0 Active Reservation Cap Concurrency & Lifecycle Verification", () => {
          it("1. Attempting to create 51st active RESERVED draft reservation throws resource-exhausted", async () => {
            const uid = "user_capped";
            mockFirestoreDocs.set(`users/${uid}`, {
              anonymousId: "anon_cap",
              anonymousName: "Cap User",
            });
            mockFirestoreDocs.set(`users/${uid}/private/settings`, {
              activeSessionId: "session_cap",
            });

            // Seed 50 active RESERVED reservations
            for (let i = 0; i < 50; i++) {
              mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/artifacts/draft_${i}`, {
                draftId: `draft_${i}`,
                ownerUid: uid,
                status: "RESERVED",
                episodeNumber: i + 1,
              });
            }

            const wrappedPrepare = testEnv.wrap(myFunctions.preparePublish);
            const context = { app: { appId: "test-app-id" }, auth: { uid, token: { activeSessionId: "session_cap" } } } as any;

            await expect(
              wrappedPrepare({ draftId: "draft_51", title: "Draft 51", emotions: ["Calm"] }, context)
            ).rejects.toThrow("Maximum active reservations limit reached (50). Please publish or cancel existing drafts.");

            expect(mockFirestoreDocs.get(`users/${uid}/private/published_artifacts/artifacts/draft_51`)).toBeUndefined();
          });

          it("2. Idempotent preparePublish for an existing RESERVED draft succeeds even when 50 active reservations exist", async () => {
            const uid = "user_capped_reuse";
            mockFirestoreDocs.set(`users/${uid}`, {
              anonymousId: "anon_reuse",
              anonymousName: "Reuse User",
            });
            mockFirestoreDocs.set(`users/${uid}/private/settings`, {
              activeSessionId: "session_reuse",
            });

            // Seed 50 active RESERVED reservations
            for (let i = 0; i < 50; i++) {
              mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/artifacts/draft_${i}`, {
                draftId: `draft_${i}`,
                ownerUid: uid,
                status: "RESERVED",
                episodeNumber: i + 1,
              });
            }

            const wrappedPrepare = testEnv.wrap(myFunctions.preparePublish);
            const context = { app: { appId: "test-app-id" }, auth: { uid, token: { activeSessionId: "session_reuse" } } } as any;

            // Re-using draft_0 (which is one of the 50 existing RESERVED drafts)
            const res = await wrappedPrepare({ draftId: "draft_0", title: "Draft 0 Updated", emotions: ["Calm"] }, context);

            expect(res.status).toBe("RESERVED");
            expect(res.episodeNumber).toBe(1);
            expect(mockFirestoreDocs.get(`users/${uid}/private/published_artifacts/artifacts/draft_0`).approvedTitle).toBe("Draft 0 Updated");
          });

          it("3. Concurrent preparePublish requests when 49 active reservations exist strictly enforce max 50 active reservations", async () => {
            const uid = "user_concurrent_cap";
            mockFirestoreDocs.set(`users/${uid}`, {
              anonymousId: "anon_conc",
              anonymousName: "Concurrent User",
            });
            mockFirestoreDocs.set(`users/${uid}/private/settings`, {
              activeSessionId: "session_conc",
            });
            mockFirestoreDocs.set(`users/${uid}/private/sequence`, { lastEpisodeNumber: 49 });

            // Seed 49 active RESERVED reservations
            for (let i = 0; i < 49; i++) {
              mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/artifacts/draft_${i}`, {
                draftId: `draft_${i}`,
                ownerUid: uid,
                status: "RESERVED",
                episodeNumber: i + 1,
              });
            }

            const wrappedPrepare = testEnv.wrap(myFunctions.preparePublish);
            const context = { app: { appId: "test-app-id" }, auth: { uid, token: { activeSessionId: "session_conc" } } } as any;

            // Simulate Request A and Request B executing concurrently
            // First request succeeds and creates draft_49 (making total 50)
            const resA = await wrappedPrepare({ draftId: "draft_49", title: "Draft 49", emotions: ["Calm"] }, context);
            expect(resA.status).toBe("RESERVED");
            expect(resA.episodeNumber).toBe(50);

            // Second concurrent request (draft_50) encounters 50 active reservations and is rejected
            await expect(
              wrappedPrepare({ draftId: "draft_50", title: "Draft 50", emotions: ["Calm"] }, context)
            ).rejects.toThrow("Maximum active reservations limit reached (50). Please publish or cancel existing drafts.");

            expect(mockFirestoreDocs.get(`users/${uid}/private/published_artifacts/artifacts/draft_50`)).toBeUndefined();
          });

          it("4. reserveEpisode also enforces 50 active reservation cap", async () => {
            const uid = "user_reserve_ep_cap";
            mockFirestoreDocs.set(`users/${uid}`, {
              anonymousId: "anon_ep_cap",
              anonymousName: "Ep Cap User",
            });
            mockFirestoreDocs.set(`users/${uid}/private/settings`, {
              activeSessionId: "session_ep_cap",
            });

            // Seed 50 active RESERVED reservations
            for (let i = 0; i < 50; i++) {
              mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/artifacts/draft_${i}`, {
                draftId: `draft_${i}`,
                ownerUid: uid,
                status: "RESERVED",
                episodeNumber: i + 1,
              });
            }

            const wrappedReserveEp = testEnv.wrap(myFunctions.reserveEpisode);
            const context = { app: { appId: "test-app-id" }, auth: { uid, token: { activeSessionId: "session_ep_cap" } } } as any;

            await expect(
              wrappedReserveEp({ draftId: "draft_ep_51" }, context)
            ).rejects.toThrow("Maximum active reservations limit reached (50). Please publish or cancel existing drafts.");
          });

          describe("P0 Reservation Reactivation & Session Transfer Race Invariants", () => {
            it("1. Existing RESERVED reservation reuse at the 50-reservation limit succeeds without increasing count", async () => {
              const uid = "user_p0_reuse_50";
              mockFirestoreDocs.set(`users/${uid}`, {
                anonymousId: "anon_p0_1",
                anonymousName: "User P0 One",
              });
              mockFirestoreDocs.set(`users/${uid}/private/settings`, {
                activeSessionId: "session_p0_1",
              });

              // Seed 50 active RESERVED reservations
              for (let i = 0; i < 50; i++) {
                mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/artifacts/draft_${i}`, {
                  draftId: `draft_${i}`,
                  ownerUid: uid,
                  status: "RESERVED",
                  episodeNumber: i + 1,
                });
              }

              const wrappedPrepare = testEnv.wrap(myFunctions.preparePublish);
              const context = { app: { appId: "test-app-id" }, auth: { uid, token: { activeSessionId: "session_p0_1" } } } as any;

              // Re-using draft_0 (already RESERVED) must succeed
              const res = await wrappedPrepare(
                { draftId: "draft_0", title: "Existing Draft 0 Title", emotions: ["Calm"] },
                context
              );
              expect(res.status).toBe("RESERVED");
              expect(res.episodeNumber).toBe(1);

              const doc = mockFirestoreDocs.get(`users/${uid}/private/published_artifacts/artifacts/draft_0`);
              expect(doc.status).toBe("RESERVED");
              expect(doc.approvedTitle).toBe("Existing Draft 0 Title");
            });

            it("2. Reactivation of a PUBLISHED reservation is rejected with failed-precondition even when 50 active reservations exist", async () => {
              const uid = "user_p0_pub_reactivate";
              mockFirestoreDocs.set(`users/${uid}`, {
                anonymousId: "anon_p0_2",
                anonymousName: "User P0 Two",
              });
              mockFirestoreDocs.set(`users/${uid}/private/settings`, {
                activeSessionId: "session_p0_2",
              });

              // Seed 50 active RESERVED reservations
              for (let i = 0; i < 50; i++) {
                mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/artifacts/draft_${i}`, {
                  draftId: `draft_${i}`,
                  ownerUid: uid,
                  status: "RESERVED",
                  episodeNumber: i + 1,
                });
              }

              // Seed a PUBLISHED reservation
              mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/artifacts/published_draft_100`, {
                draftId: "published_draft_100",
                ownerUid: uid,
                status: "PUBLISHED",
                episodeNumber: 100,
              });

              const wrappedPrepare = testEnv.wrap(myFunctions.preparePublish);
              const context = { app: { appId: "test-app-id" }, auth: { uid, token: { activeSessionId: "session_p0_2" } } } as any;

              await expect(
                wrappedPrepare({ draftId: "published_draft_100", title: "Reactivate Attempt", emotions: ["Calm"] }, context)
              ).rejects.toThrow("Publication reservation is already published.");

              const pubDoc = mockFirestoreDocs.get(`users/${uid}/private/published_artifacts/artifacts/published_draft_100`);
              expect(pubDoc.status).toBe("PUBLISHED");
            });

            it("3. Concurrent reactivation rejection and new reservation creation enforced strictly", async () => {
              const uid = "user_p0_concurrent_react";
              mockFirestoreDocs.set(`users/${uid}`, {
                anonymousId: "anon_p0_3",
                anonymousName: "User P0 Three",
              });
              mockFirestoreDocs.set(`users/${uid}/private/settings`, {
                activeSessionId: "session_p0_3",
              });

              // Seed 49 active RESERVED reservations
              for (let i = 0; i < 49; i++) {
                mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/artifacts/draft_${i}`, {
                  draftId: `draft_${i}`,
                  ownerUid: uid,
                  status: "RESERVED",
                  episodeNumber: i + 1,
                });
              }

              // Seed 1 PUBLISHED reservation
              mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/artifacts/pub_draft_99`, {
                draftId: "pub_draft_99",
                ownerUid: uid,
                status: "PUBLISHED",
                episodeNumber: 99,
              });

              const wrappedPrepare = testEnv.wrap(myFunctions.preparePublish);
              const context = { app: { appId: "test-app-id" }, auth: { uid, token: { activeSessionId: "session_p0_3" } } } as any;

              // Attempting to prepare publish for PUBLISHED reservation fails
              await expect(
                wrappedPrepare({ draftId: "pub_draft_99", title: "Fail Reactivate", emotions: ["Calm"] }, context)
              ).rejects.toThrow("Publication reservation is already published.");

              // Preparing publish for a new draft succeeds as 50th active reservation
              const newRes = await wrappedPrepare({ draftId: "draft_49", title: "New Draft 49", emotions: ["Calm"] }, context);
              expect(newRes.status).toBe("RESERVED");
              expect(newRes.episodeNumber).toBe(1);

              // 51st new draft fails with resource-exhausted
              await expect(
                wrappedPrepare({ draftId: "draft_50", title: "New Draft 50", emotions: ["Calm"] }, context)
              ).rejects.toThrow("Maximum active reservations limit reached (50). Please publish or cancel existing drafts.");
            });

            it("4. Publishing from Device A after Device B has transferred session is rejected inside transaction", async () => {
              const uid = "user_p0_session_revoke";
              mockFirestoreDocs.set(`users/${uid}`, {
                anonymousId: "anon_p0_4",
                anonymousName: "User P0 Four",
              });

              // Device A initial session was sess_A, but Device B transferred account to sess_B
              mockFirestoreDocs.set(`users/${uid}/private/settings`, {
                activeSessionId: "sess_B",
                activeDeviceName: "Device B",
              });

              const wrappedPrepare = testEnv.wrap(myFunctions.preparePublish);
              // Device A sends request with stale token sess_A
              const contextDeviceA = { app: { appId: "test-app-id" }, auth: { uid, token: { activeSessionId: "sess_A" } } } as any;

              await expect(
                wrappedPrepare({ draftId: "draft_dev_a", title: "Stale Session Draft", emotions: ["Calm"] }, contextDeviceA)
              ).rejects.toThrow("Session revoked or active session mismatch.");

              expect(mockFirestoreDocs.get(`users/${uid}/private/published_artifacts/artifacts/draft_dev_a`)).toBeUndefined();
            });

            it("5. Publishing commits before transfer and is correctly rebound by transfer transaction", async () => {
              const uid = "user_p0_rebind";
              mockFirestoreDocs.set(`users/${uid}`, {
                anonymousId: "anon_p0_5",
                anonymousName: "User P0 Five",
              });
              mockFirestoreDocs.set(`users/${uid}/private/settings`, {
                activeSessionId: "sess_A",
                activeDeviceName: "Device A",
              });

              const wrappedPrepare = testEnv.wrap(myFunctions.preparePublish);
              const contextDeviceA = { app: { appId: "test-app-id" }, auth: { uid, token: { activeSessionId: "sess_A" } } } as any;

              // Device A prepares publish under sess_A
              const prepRes = await wrappedPrepare(
                { draftId: "draft_to_rebind", title: "Draft To Rebind", emotions: ["Calm"] },
                contextDeviceA
              );
              expect(prepRes.status).toBe("RESERVED");

              const resBeforeTransfer = mockFirestoreDocs.get(`users/${uid}/private/published_artifacts/artifacts/draft_to_rebind`);
              expect(resBeforeTransfer.activeSessionId).toBe("sess_A");

              // Now Device B executes session transfer
              const xferData = { deviceName: "Device B", clientCorrelationId: "corr_p0_rebind", devicePublicKey: keyMaterial.spkiBase64 };
              const xferSig = generateSignature(
                keyMaterial.privateKey,
                uid,
                "sess_A",
                keyMaterial.deviceKeyId,
                "TRANSFER_ACTIVE_SESSION",
                "transferActiveSession",
                String(Date.now()),
                "nonce_" + Math.random().toString(36).substring(2),
                xferData
              );
              const transferRes = await transferActiveSessionHandler(
                { ...xferData, ...xferSig },
                contextDeviceA
              );
              expect(transferRes.status).toBe("TRANSFER_SUCCESS");

              const resAfterTransfer = mockFirestoreDocs.get(`users/${uid}/private/published_artifacts/artifacts/draft_to_rebind`);
              expect(resAfterTransfer.activeSessionId).toBe(transferRes.activeSessionId);
            });

            it("6. Transaction retry behavior when publishing and transfer overlap aborts on stale session", async () => {
              const uid = "user_p0_retry_overlap";
              mockFirestoreDocs.set(`users/${uid}`, {
                anonymousId: "anon_p0_6",
                anonymousName: "User P0 Six",
              });
              mockFirestoreDocs.set(`users/${uid}/private/settings`, {
                activeSessionId: "sess_A",
              });

              const contextDeviceA = { app: { appId: "test-app-id" }, auth: { uid, token: { activeSessionId: "sess_A" } } } as any;
              const wrappedPrepare = testEnv.wrap(myFunctions.preparePublish);

              // Simulate overlapping transaction:
              // Inside runTransaction, on first evaluation settings sees sess_A, but before commit, transfer updates settings to sess_B.
              // When runTransaction retries, settings now returns sess_B.
              let transactionAttempts = 0;
              const originalRunTx = mockFirestore.runTransaction;
              mockFirestore.runTransaction = jest.fn(async (cb: any) => {
                transactionAttempts++;
                if (transactionAttempts === 1) {
                  // Simulate concurrent transfer committing mid-transaction
                  mockFirestoreDocs.set(`users/${uid}/private/settings`, { activeSessionId: "sess_B" });
                }
                return cb(mockTransaction);
              });

              try {
                await expect(
                  wrappedPrepare({ draftId: "draft_retry_test", title: "Retry Draft", emotions: ["Calm"] }, contextDeviceA)
                ).rejects.toThrow("Session revoked or active session mismatch.");
              } finally {
                mockFirestore.runTransaction = originalRunTx;
              }

              expect(mockFirestoreDocs.get(`users/${uid}/private/published_artifacts/artifacts/draft_retry_test`)).toBeUndefined();
            });

        describe("Permanent Download Token Guarantee", () => {
          const uid = "token_user_1";
          const context = {
            app: { appId: "test-app-id" },
            auth: {
              uid,
              token: {
                firebase: { sign_in_provider: "custom" },
                activeSessionId: "sess_token_1",
              },
            },
          };

          beforeEach(() => {
            mockFirestoreDocs.set(`users/${uid}`, {
              anonymousId: "anon_token_1",
              anonymousName: "Token Tester",
              anonymousSigil: "Sigil",
              sigilSeed: "seed",
              sigilColor: "#FFD700",
              sigilConfig: {},
            });
            mockFirestoreDocs.set(`users/${uid}/private/settings`, {
              activeSessionId: "sess_token_1",
            });
            mockFirestoreDocs.set("system/config", {
              publishingEnabled: true,
            });
          });

          it("1. Destination object already has a download token: existing token is reused", async () => {
            const cleanDraftId = "draft_existing_token";
            const existingToken = "existing-uuid-token-9999";
            const digest = myFunctions.computeMetadataDigest("Token Title 1", ["Calm"]);

            mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/draft_reservations/${cleanDraftId}`, {
              status: "RESERVED",
              episodeNumber: 10,
              approvedTitle: "Token Title 1",
              approvedEmotions: ["Calm"],
              metadataDigest: digest,
            });

            mockStorageFiles.set(`staging/${uid}/${cleanDraftId}/audio.aac`, {
              exists: true,
              metadata: { size: "2048", metadata: { firebaseStorageDownloadTokens: existingToken } },
            });

            const wrapped = testEnv.wrap(myFunctions.finalizePublish);
            const res = await wrapped(
              { draftId: cleanDraftId, title: "Token Title 1", emotions: ["Calm"], durationMs: 5000 },
              context
            );

            expect(res.status).toBe("SUCCESS");
            expect(res.artifactId).toBe(cleanDraftId);

            const artDoc = mockFirestoreDocs.get(`artifacts/${cleanDraftId}`);
            expect(artDoc).toBeDefined();
            expect(artDoc.audioUrl).toContain(`token=${existingToken}`);

            const destFileMeta = mockStorageFiles.get(`artifacts/${cleanDraftId}.m4a`)?.metadata;
            expect(destFileMeta?.metadata?.firebaseStorageDownloadTokens).toBe(existingToken);
          });

          it("2. Destination object has no token: a new secure token is generated and persisted", async () => {
            const cleanDraftId = "draft_no_token";
            const digest = myFunctions.computeMetadataDigest("Token Title 2", ["Calm"]);

            mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/draft_reservations/${cleanDraftId}`, {
              status: "RESERVED",
              episodeNumber: 11,
              approvedTitle: "Token Title 2",
              approvedEmotions: ["Calm"],
              metadataDigest: digest,
            });

            mockStorageFiles.set(`staging/${uid}/${cleanDraftId}/audio.aac`, {
              exists: true,
              metadata: { size: "2048" },
            });

            const wrapped = testEnv.wrap(myFunctions.finalizePublish);
            const res = await wrapped(
              { draftId: cleanDraftId, title: "Token Title 2", emotions: ["Calm"], durationMs: 5000 },
              context
            );

            expect(res.status).toBe("SUCCESS");
            const artDoc = mockFirestoreDocs.get(`artifacts/${cleanDraftId}`);
            expect(artDoc).toBeDefined();

            const destFileMeta = mockStorageFiles.get(`artifacts/${cleanDraftId}.m4a`)?.metadata;
            const generatedToken = destFileMeta?.metadata?.firebaseStorageDownloadTokens;
            expect(typeof generatedToken).toBe("string");
            expect(generatedToken.length).toBeGreaterThan(10);
            expect(artDoc.audioUrl).toContain(`token=${generatedToken}`);
          });

          it("3. Existing custom metadata is preserved when token is added", async () => {
            const cleanDraftId = "draft_preserve_custom_meta";
            const digest = myFunctions.computeMetadataDigest("Token Title 3", ["Calm"]);

            mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/draft_reservations/${cleanDraftId}`, {
              status: "RESERVED",
              episodeNumber: 12,
              approvedTitle: "Token Title 3",
              approvedEmotions: ["Calm"],
              metadataDigest: digest,
            });

            mockStorageFiles.set(`staging/${uid}/${cleanDraftId}/audio.aac`, {
              exists: true,
              metadata: {
                size: "2048",
                metadata: {
                  customHeader: "value_123",
                  contentType: "audio/aac",
                },
              },
            });

            const wrapped = testEnv.wrap(myFunctions.finalizePublish);
            await wrapped(
              { draftId: cleanDraftId, title: "Token Title 3", emotions: ["Calm"], durationMs: 5000 },
              context
            );

            const destFileMeta = mockStorageFiles.get(`artifacts/${cleanDraftId}.m4a`)?.metadata;
            expect(destFileMeta?.metadata?.customHeader).toBe("value_123");
            expect(destFileMeta?.metadata?.contentType).toBe("audio/aac");
            expect(typeof destFileMeta?.metadata?.firebaseStorageDownloadTokens).toBe("string");
          });

          it("4. Firestore audioUrl contains the exact token persisted in GCS metadata", async () => {
            const cleanDraftId = "draft_exact_match";
            const digest = myFunctions.computeMetadataDigest("Token Title 4", ["Calm"]);

            mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/draft_reservations/${cleanDraftId}`, {
              status: "RESERVED",
              episodeNumber: 13,
              approvedTitle: "Token Title 4",
              approvedEmotions: ["Calm"],
              metadataDigest: digest,
            });

            mockStorageFiles.set(`staging/${uid}/${cleanDraftId}/audio.aac`, {
              exists: true,
              metadata: { size: "2048" },
            });

            const wrapped = testEnv.wrap(myFunctions.finalizePublish);
            await wrapped(
              { draftId: cleanDraftId, title: "Token Title 4", emotions: ["Calm"], durationMs: 5000 },
              context
            );

            const artDoc = mockFirestoreDocs.get(`artifacts/${cleanDraftId}`);
            const destFileMeta = mockStorageFiles.get(`artifacts/${cleanDraftId}.m4a`)?.metadata;
            const gcsToken = destFileMeta?.metadata?.firebaseStorageDownloadTokens;

            const urlObj = new URL(artDoc.audioUrl);
            const tokenInUrl = urlObj.searchParams.get("token");

            expect(tokenInUrl).toBe(gcsToken);
          });

          it("5. Retry after metadata update does not rotate the token", async () => {
            const cleanDraftId = "draft_retry_no_rotate";
            const initialToken = "stable-token-uuid-1111";
            const digest = myFunctions.computeMetadataDigest("Token Title 5", ["Calm"]);

            mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/draft_reservations/${cleanDraftId}`, {
              status: "PROMOTING",
              episodeNumber: 14,
              approvedTitle: "Token Title 5",
              approvedEmotions: ["Calm"],
              metadataDigest: digest,
            });

            mockStorageFiles.set(`artifacts/${cleanDraftId}.m4a`, {
              exists: true,
              metadata: {
                size: "2048",
                metadata: { firebaseStorageDownloadTokens: initialToken },
              },
            });

            const wrapped = testEnv.wrap(myFunctions.finalizePublish);
            await wrapped(
              { draftId: cleanDraftId, title: "Token Title 5", emotions: ["Calm"], durationMs: 5000 },
              context
            );

            const artDoc = mockFirestoreDocs.get(`artifacts/${cleanDraftId}`);
            expect(artDoc.audioUrl).toContain(`token=${initialToken}`);

            const destFileMeta = mockStorageFiles.get(`artifacts/${cleanDraftId}.m4a`)?.metadata;
            expect(destFileMeta?.metadata?.firebaseStorageDownloadTokens).toBe(initialToken);
          });

          it("6. Retry after object promotion remains safe", async () => {
            const cleanDraftId = "draft_retry_after_promo";
            const digest = myFunctions.computeMetadataDigest("Token Title 6", ["Calm"]);

            mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/draft_reservations/${cleanDraftId}`, {
              status: "PROMOTING",
              episodeNumber: 15,
              approvedTitle: "Token Title 6",
              approvedEmotions: ["Calm"],
              metadataDigest: digest,
              stagingSourceGeneration: "100",
            });

            mockStorageFiles.set(`artifacts/${cleanDraftId}.m4a`, {
              exists: true,
              metadata: { size: "2048", generation: "100" },
            });

            const wrapped = testEnv.wrap(myFunctions.finalizePublish);
            const res = await wrapped(
              { draftId: cleanDraftId, title: "Token Title 6", emotions: ["Calm"], durationMs: 5000 },
              context
            );

            expect(res.status).toBe("SUCCESS");
            const artDoc = mockFirestoreDocs.get(`artifacts/${cleanDraftId}`);
            expect(artDoc).toBeDefined();
            expect(artDoc.audioUrl).toContain("token=");
          });

          it("7. Metadata persistence failure prevents publication from being reported as successful", async () => {
            const cleanDraftId = "draft_meta_fail";
            const digest = myFunctions.computeMetadataDigest("Token Title 7", ["Calm"]);

            mockFirestoreDocs.set(`users/${uid}/private/published_artifacts/draft_reservations/${cleanDraftId}`, {
              status: "RESERVED",
              episodeNumber: 16,
              approvedTitle: "Token Title 7",
              approvedEmotions: ["Calm"],
              metadataDigest: digest,
            });

            mockStorageFiles.set(`staging/${uid}/${cleanDraftId}/audio.aac`, {
              exists: true,
              metadata: { size: "2048" },
            });

            const originalFile = mockBucket.file;
            mockBucket.file = jest.fn((filePath: string) => {
              const fileObj = originalFile(filePath);
              if (filePath === `artifacts/${cleanDraftId}.m4a`) {
                fileObj.setMetadata = jest.fn(async () => {
                  throw new Error("Simulated GCS metadata write error");
                });
              }
              return fileObj;
            });

            try {
              const wrapped = testEnv.wrap(myFunctions.finalizePublish);
              await expect(
                wrapped(
                  { draftId: cleanDraftId, title: "Token Title 7", emotions: ["Calm"], durationMs: 5000 },
                  context
                )
              ).rejects.toThrow("Failed to persist audio download token metadata.");

              const artDoc = mockFirestoreDocs.get(`artifacts/${cleanDraftId}`);
              expect(artDoc).toBeUndefined();

              const resDoc = mockFirestoreDocs.get(`users/${uid}/private/published_artifacts/draft_reservations/${cleanDraftId}`);
              expect(resDoc.status).toBe("PROMOTION_FAILED");
            } finally {
              mockBucket.file = originalFile;
            }
          });
        });
      });
    });
  });
});
});
});
