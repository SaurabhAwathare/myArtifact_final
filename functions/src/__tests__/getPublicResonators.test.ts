import functionsTest from "firebase-functions-test";
import * as myFunctions from "../index";
import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import { DEFAULT_AVATAR_CONFIGURATION, AVATAR_ASSET_IDS } from "../util/validation/avatar";

const testEnv = functionsTest();

let docStore: Map<string, any>;
let queryStore: Map<string, any[]>;

const createMockDocSnap = (id: string, data: any) => ({
  id,
  exists: !!data,
  data: () => data,
});

const mockFirestore: any = {
  collection: jest.fn((colName: string) => ({
    doc: jest.fn((docId: string) => {
      const fullPath = `${colName}/${docId}`;
      return {
        id: docId,
        path: fullPath,
        get: jest.fn(async () => {
          if (docStore.has(fullPath)) {
            return createMockDocSnap(docId, docStore.get(fullPath));
          }
          return createMockDocSnap(docId, null);
        }),
        collection: jest.fn((subCol: string) => ({
          orderBy: jest.fn(() => ({
            limit: jest.fn((n: number) => ({
              startAfter: jest.fn(() => ({
                get: jest.fn(async () => {
                  const items = queryStore.get(`${fullPath}/${subCol}`) || [];
                  return {
                    empty: items.length === 0,
                    docs: items.map((it) => ({
                      id: it.id,
                      data: () => it.data,
                    })),
                  };
                }),
              })),
              get: jest.fn(async () => {
                const items = queryStore.get(`${fullPath}/${subCol}`) || [];
                return {
                  empty: items.length === 0,
                  docs: items.slice(0, n).map((it) => ({
                    id: it.id,
                    data: () => it.data,
                  })),
                };
              }),
            })),
          })),
        })),
      };
    }),
    where: jest.fn(() => ({
      limit: jest.fn(() => ({
        get: jest.fn(async () => ({ empty: true, docs: [] })),
      })),
    })),
  })),
  getAll: jest.fn(async (...docRefs: any[]) => {
    return docRefs.map((ref) => {
      const path = ref.path;
      const data = docStore.get(path);
      return createMockDocSnap(ref.id, data);
    });
  }),
};

jest.mock("firebase-admin", () => {
  return {
    initializeApp: jest.fn(),
    apps: [] as any[],
    firestore: Object.assign(() => mockFirestore, {
      FieldValue: {
        serverTimestamp: () => ({ timestamp: "now", toMillis: () => 1000 }),
      },
      Timestamp: {
        now: () => ({ toMillis: () => 1000 }),
        fromMillis: (ms: number) => ({ toMillis: () => ms }),
        fromDate: (d: Date) => ({ toMillis: () => d.getTime() }),
      },
    }),
  };
});

describe("getPublicResonators - Avatar & Presence Projection", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    docStore = new Map<string, any>();
    queryStore = new Map<string, any[]>();
  });

  it("requires authentication", async () => {
    const wrapped = testEnv.wrap(myFunctions.getPublicResonators);
    await expect(wrapped({ targetPersonaId: "target_1", type: "in" }, { auth: undefined as any })).rejects.toThrow(
      "Authentication required."
    );
  });

  it("validates input arguments", async () => {
    const wrapped = testEnv.wrap(myFunctions.getPublicResonators);
    await expect(wrapped({ targetPersonaId: "", type: "in" }, { auth: { uid: "caller_1" }, app: { appId: "test-app-id" } } as any)).rejects.toThrow(
      "Valid targetPersonaId is required."
    );
    await expect(wrapped({ targetPersonaId: "target_1", type: "invalid" }, { auth: { uid: "caller_1" }, app: { appId: "test-app-id" } } as any)).rejects.toThrow(
      "Type must be 'in' or 'out'."
    );
  });

  it("projects validated avatarConfig and preserves all public fields for resonators", async () => {
    const targetPersonaId = "creator_persona_1";
    const targetUid = "creator_uid_1";
    const resonatorPersonaId = "resonator_persona_100";

    // Setup persona_mapping
    docStore.set(`persona_mapping/${targetPersonaId}`, { userId: targetUid });

    // Setup social graph doc
    queryStore.set(`users/${targetUid}/resonance_in`, [
      { id: resonatorPersonaId, data: { createdAt: { toMillis: () => 2000 } } },
    ]);

    // Setup public profile with custom avatar
    const customAvatar = {
      version: 1,
      faceShape: AVATAR_ASSET_IDS.FACE_OVAL_01,
      skinTone: AVATAR_ASSET_IDS.SKIN_TONE_04,
      hairStyle: AVATAR_ASSET_IDS.HAIR_WAVY_01,
      hairColor: AVATAR_ASSET_IDS.HAIR_COLOR_CHESTNUT,
      eyeStyle: AVATAR_ASSET_IDS.EYES_CURIOUS_01,
      eyebrowStyle: AVATAR_ASSET_IDS.EYEBROWS_BOLD_01,
      noseStyle: AVATAR_ASSET_IDS.NOSE_CLASSIC_01,
      mouthStyle: AVATAR_ASSET_IDS.MOUTH_CALM_01,
      accessory: AVATAR_ASSET_IDS.ACCESSORY_GLASSES_SQUARE,
      background: AVATAR_ASSET_IDS.BG_DUSK_01,
    };

    docStore.set(`profiles/${resonatorPersonaId}`, {
      id: resonatorPersonaId,
      name: "Resonator Echo",
      sigil: "sigil_wave",
      sigilSeed: "seed_wave",
      sigilColor: "#336699",
      artifactsCount: 5,
      resonanceInCount: 12,
      followersCount: 12,
      avatarConfig: customAvatar,
      email: "should_not_leak@example.com",
      userId: "should_not_leak_uid",
    });

    const wrapped = testEnv.wrap(myFunctions.getPublicResonators);
    const result = await wrapped(
      { targetPersonaId, type: "resonance_in", limit: 10 },
      { auth: { uid: "caller_1" }, app: { appId: "test-app-id" } } as any
    );

    expect(result).toBeDefined();
    expect(result.users).toHaveLength(1);

    const user = result.users[0];
    expect(user.id).toBe(resonatorPersonaId);
    expect(user.anonymousId).toBe(resonatorPersonaId);
    expect(user.anonymousName).toBe("Resonator Echo");
    expect(user.anonymousSigil).toBe("sigil_wave");
    expect(user.sigilSeed).toBe("seed_wave");
    expect(user.sigilColor).toBe("#336699");
    expect(user.artifactsCount).toBe(5);
    expect(user.resonanceInCount).toBe(12);
    expect(user.followersCount).toBe(12);
    expect(user.avatarConfig).toEqual(customAvatar);

    // Verify privacy: private fields must never leak
    expect(user.email).toBeUndefined();
    expect(user.userId).toBeUndefined();
  });

  it("safely normalizes missing avatarConfig to DEFAULT_AVATAR_CONFIGURATION in getPublicResonators", async () => {
    const targetPersonaId = "creator_persona_2";
    const targetUid = "creator_uid_2";
    const legacyPersonaId = "legacy_persona_200";

    docStore.set(`persona_mapping/${targetPersonaId}`, { userId: targetUid });
    queryStore.set(`users/${targetUid}/resonance_in`, [
      { id: legacyPersonaId, data: { createdAt: { toMillis: () => 3000 } } },
    ]);

    docStore.set(`profiles/${legacyPersonaId}`, {
      id: legacyPersonaId,
      name: "Legacy Resonator",
      sigil: "sigil_circle",
    });

    const wrapped = testEnv.wrap(myFunctions.getPublicResonators);
    const result = await wrapped(
      { targetPersonaId, type: "in", limit: 10 },
      { auth: { uid: "caller_1" }, app: { appId: "test-app-id" } } as any
    );

    expect(result.users).toHaveLength(1);
    const user = result.users[0];
    expect(user.avatarConfig).toEqual(DEFAULT_AVATAR_CONFIGURATION);
  });
});
