import functionsTest from "firebase-functions-test";
import * as myFunctions from "../index";
import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import { DEFAULT_AVATAR_CONFIGURATION, AVATAR_ASSET_IDS } from "../util/validation/avatar";

const testEnv = functionsTest();

let docStore: Map<string, any>;

const createDocRef = (path: string) => ({
  id: path.split("/").pop() || "",
  path,
  get: jest.fn(async () => {
    if (docStore.has(path)) {
      return { exists: true, data: () => docStore.get(path) };
    }
    return { exists: false, data: () => null };
  }),
  set: jest.fn((data: any) => {
    docStore.set(path, data);
  }),
  collection: jest.fn((subCol: string) => ({
    doc: jest.fn((subId: string) => createDocRef(`${path}/${subCol}/${subId}`)),
  })),
});

const mockFirestore: any = {
  collection: jest.fn((colName: string) => ({
    doc: jest.fn((docId: string) => createDocRef(`${colName}/${docId}`)),
  })),
  runTransaction: jest.fn(async (cb: any) => {
    const mockTx = {
      get: jest.fn(async (docRef: any) => {
        const path = docRef.path;
        if (docStore.has(path)) {
          return {
            exists: true,
            data: () => docStore.get(path),
          };
        }
        return { exists: false, data: () => null };
      }),
      set: jest.fn((docRef: any, data: any, opts: any) => {
        const path = docRef.path;
        const existing = docStore.get(path) || {};
        if (opts && opts.merge) {
          docStore.set(path, { ...existing, ...data });
        } else {
          docStore.set(path, data);
        }
      }),
    };
    return cb(mockTx);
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
        fromDate: (d: Date) => ({ toMillis: () => d.getTime() }),
      },
    }),
  };
});

describe("onUserProfileUpdated - Phase 1 Public Profile Sync", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    docStore = new Map<string, any>();
  });

  const createFakeChange = (beforeData: any, afterData: any, updateTimeMillis = 1000) => {
    return {
      before: {
        exists: !!beforeData,
        data: () => beforeData,
        updateTime: { toMillis: () => updateTimeMillis },
      },
      after: {
        exists: !!afterData,
        data: () => afterData,
        updateTime: { toMillis: () => updateTimeMillis },
      },
    } as any;
  };

  it("1. Initial creation: syncs sanitized public profile, persona mapping, and identity history", async () => {
    const uid = "user_abc";
    const anonId = "persona_100";
    const change = createFakeChange(null, {
      anonymousId: anonId,
      anonymousName: "Gentle Breeze",
      anonymousSigil: "sigil_sun",
      sigilColor: "#123456",
      identityMetadata: { identityResetVersion: 1 },
      email: "private@example.com",
      artifactsCount: 42,
    }, 2000);

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(change, { params: { uid } });

    const profile = docStore.get(`profiles/${anonId}`);
    expect(profile).toBeDefined();
    expect(profile.id).toBe(anonId);
    expect(profile.name).toBe("Gentle Breeze");
    expect(profile.sigil).toBe("sigil_sun");
    expect(profile.identityVersion).toBe(1);
    expect(profile.updatedAt.toMillis()).toBe(2000);

    expect(profile.email).toBeUndefined();
    expect(profile.artifactsCount).toBeUndefined();

    const mapping = docStore.get(`persona_mapping/${anonId}`);
    expect(mapping).toBeDefined();
    expect(mapping.userId).toBe(uid);
    expect(mapping.updatedAt.toMillis()).toBe(2000);

    const history = docStore.get(`users/${uid}/private/identity_history/personas/${anonId}`);
    expect(history).toBeDefined();
    expect(history.anonymousId).toBe(anonId);
    expect(history.addedAt.toMillis()).toBe(2000);
  });

  it("2. Profile update: updates public profile with newer event fields", async () => {
    const uid = "user_abc";
    const anonId = "persona_100";

    docStore.set(`profiles/${anonId}`, {
      id: anonId,
      name: "Old Name",
      identityVersion: 1,
      updatedAt: { toMillis: () => 1000 },
    });

    const change = createFakeChange(
      { anonymousId: anonId, anonymousName: "Old Name" },
      { anonymousId: anonId, anonymousName: "New Name", identityMetadata: { identityResetVersion: 1 } },
      2000
    );

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(change, { params: { uid } });

    const profile = docStore.get(`profiles/${anonId}`);
    expect(profile.name).toBe("New Name");
    expect(profile.updatedAt.toMillis()).toBe(2000);
  });

  it("3. Repeated delivery: identical event timestamp is suppressed as duplicate/stale", async () => {
    const uid = "user_abc";
    const anonId = "persona_100";

    docStore.set(`profiles/${anonId}`, {
      id: anonId,
      name: "Name at T2000",
      identityVersion: 1,
      updatedAt: { toMillis: () => 2000 },
    });

    const change = createFakeChange(
      { anonymousId: anonId, anonymousName: "Name at T2000" },
      { anonymousId: anonId, anonymousName: "Name at T2000 Mod", identityMetadata: { identityResetVersion: 1 } },
      2000
    );

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(change, { params: { uid } });

    const profile = docStore.get(`profiles/${anonId}`);
    expect(profile.name).toBe("Name at T2000");
  });

  it("4. Write failure: error in transaction propagates so failurePolicy retry triggers", async () => {
    const uid = "user_abc";
    const anonId = "persona_100";

    mockFirestore.runTransaction.mockImplementationOnce(async () => {
      throw new Error("Firestore transaction timeout");
    });

    const change = createFakeChange(null, { anonymousId: anonId, anonymousName: "Test" }, 1000);

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await expect(wrapped(change, { params: { uid } })).rejects.toThrow("Firestore transaction timeout");
  });

  it("5. Partial failure safety: atomic transaction guarantees all-or-nothing writes", async () => {
    const uid = "user_abc";
    const anonId = "persona_100";

    mockFirestore.runTransaction.mockImplementationOnce(async (cb: any) => {
      const mockTx = {
        get: jest.fn(async () => ({ exists: false, data: () => null })),
        set: jest.fn(() => {
          throw new Error("Disk full or network dropped mid-transaction");
        }),
      };
      return cb(mockTx);
    });

    const change = createFakeChange(null, { anonymousId: anonId, anonymousName: "Test" }, 1000);

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await expect(wrapped(change, { params: { uid } })).rejects.toThrow();

    expect(docStore.get(`profiles/${anonId}`)).toBeUndefined();
    expect(docStore.get(`persona_mapping/${anonId}`)).toBeUndefined();
  });

  it("6. Stale event: older event (t=1000) cannot overwrite newer profile (t=2000)", async () => {
    const uid = "user_abc";
    const anonId = "persona_100";

    docStore.set(`profiles/${anonId}`, {
      id: anonId,
      name: "Newer Name",
      identityVersion: 1,
      updatedAt: { toMillis: () => 2000 },
    });

    const change = createFakeChange(
      { anonymousId: anonId, anonymousName: "Stale Name" },
      { anonymousId: anonId, anonymousName: "Stale Name", identityMetadata: { identityResetVersion: 1 } },
      1000
    );

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(change, { params: { uid } });

    const profile = docStore.get(`profiles/${anonId}`);
    expect(profile.name).toBe("Newer Name");
  });

  it("7. Identity change: stale event from old identity version cannot replace current user profile", async () => {
    const uid = "user_abc";
    const oldAnonId = "persona_old";
    const currentAnonId = "persona_new";

    docStore.set(`users/${uid}`, {
      anonymousId: currentAnonId,
      identityMetadata: { identityResetVersion: 2 },
    });

    const change = createFakeChange(
      { anonymousId: oldAnonId, identityMetadata: { identityResetVersion: 1 } },
      { anonymousId: oldAnonId, anonymousName: "Old Persona Name", identityMetadata: { identityResetVersion: 1 } },
      1500
    );

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(change, { params: { uid } });

    expect(docStore.get(`persona_mapping/${oldAnonId}`)).toBeUndefined();
    expect(docStore.get(`profiles/${oldAnonId}`)).toBeUndefined();
  });

  it("8. Privacy: public profile payload strictly excludes credentials and internal fields", async () => {
    const uid = "user_abc";
    const anonId = "persona_100";

    const change = createFakeChange(null, {
      anonymousId: anonId,
      anonymousName: "Privacy User",
      email: "sensitive@user.com",
      phoneNumber: "+1234567890",
      uid: "user_abc",
      authProvider: "google",
      identityMetadata: { identityResetVersion: 1 },
    }, 1000);

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(change, { params: { uid } });

    const profile = docStore.get(`profiles/${anonId}`);
    expect(profile.name).toBe("Privacy User");
    expect(profile.email).toBeUndefined();
    expect(profile.phoneNumber).toBeUndefined();
    expect(profile.uid).toBeUndefined();
    expect(profile.authProvider).toBeUndefined();
  });

  it("9. Legacy data: handles missing updatedAt or identityVersion safely", async () => {
    const uid = "user_abc";
    const anonId = "persona_legacy";

    docStore.set(`profiles/${anonId}`, {
      id: anonId,
      name: "Legacy Name",
    });

    const change = createFakeChange(
      { anonymousId: anonId, anonymousName: "Legacy Name" },
      { anonymousId: anonId, anonymousName: "Updated Legacy Name" },
      3000
    );

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(change, { params: { uid } });

    const profile = docStore.get(`profiles/${anonId}`);
    expect(profile.name).toBe("Updated Legacy Name");
    expect(profile.identityVersion).toBe(0);
    expect(profile.updatedAt.toMillis()).toBe(3000);
  });

  it("10. Avatar projection: valid customized avatar projects to profiles/{anonymousId}.avatarConfig", async () => {
    const uid = "user_avatar_1";
    const anonId = "persona_avatar_1";
    const customAvatar = {
      version: 1,
      faceShape: AVATAR_ASSET_IDS.FACE_OVAL_01,
      skinTone: AVATAR_ASSET_IDS.SKIN_TONE_05,
      hairStyle: AVATAR_ASSET_IDS.HAIR_BOB_01,
      hairColor: AVATAR_ASSET_IDS.HAIR_COLOR_AMBER,
      eyeStyle: AVATAR_ASSET_IDS.EYES_CURIOUS_01,
      eyebrowStyle: AVATAR_ASSET_IDS.EYEBROWS_BOLD_01,
      noseStyle: AVATAR_ASSET_IDS.NOSE_CLASSIC_01,
      mouthStyle: AVATAR_ASSET_IDS.MOUTH_CALM_01,
      accessory: AVATAR_ASSET_IDS.ACCESSORY_GLASSES_ROUND,
      background: AVATAR_ASSET_IDS.BG_SAGE_01,
    };

    const change = createFakeChange(null, {
      anonymousId: anonId,
      anonymousName: "Luminous Horizon",
      anonymousSigil: "sigil_moon",
      sigilColor: "#990000",
      avatarConfig: customAvatar,
      identityMetadata: { identityResetVersion: 1 },
    }, 4000);

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(change, { params: { uid } });

    const profile = docStore.get(`profiles/${anonId}`);
    expect(profile).toBeDefined();
    expect(profile.avatarConfig).toEqual(customAvatar);
    expect(profile.name).toBe("Luminous Horizon");
    expect(profile.sigil).toBe("sigil_moon");
    expect(profile.sigilColor).toBe("#990000");
    expect(profile.identityVersion).toBe(1);
    expect(profile.updatedAt.toMillis()).toBe(4000);
  });

  it("11. Avatar-only update: changes avatarConfig on public profile while preserving other fields", async () => {
    const uid = "user_avatar_2";
    const anonId = "persona_avatar_2";

    docStore.set(`profiles/${anonId}`, {
      id: anonId,
      name: "Existing Persona",
      sigil: "sigil_star",
      sigilColor: "#00FF00",
      identityVersion: 1,
      avatarConfig: DEFAULT_AVATAR_CONFIGURATION,
      updatedAt: { toMillis: () => 1000 },
    });

    const updatedAvatar = {
      version: 1,
      faceShape: AVATAR_ASSET_IDS.FACE_ROUND_01,
      skinTone: AVATAR_ASSET_IDS.SKIN_TONE_02,
      hairStyle: AVATAR_ASSET_IDS.HAIR_SHORT_01,
      hairColor: AVATAR_ASSET_IDS.HAIR_COLOR_OBSIDIAN,
      eyeStyle: AVATAR_ASSET_IDS.EYES_SOFT_01,
      eyebrowStyle: AVATAR_ASSET_IDS.EYEBROWS_SOFT_ARC_01,
      noseStyle: AVATAR_ASSET_IDS.NOSE_BUTTON_01,
      mouthStyle: AVATAR_ASSET_IDS.MOUTH_SMILE_01,
      accessory: null,
      background: AVATAR_ASSET_IDS.BG_OBSIDIAN_01,
    };

    const change = createFakeChange(
      { anonymousId: anonId, anonymousName: "Existing Persona", avatarConfig: DEFAULT_AVATAR_CONFIGURATION },
      { anonymousId: anonId, anonymousName: "Existing Persona", avatarConfig: updatedAvatar, identityMetadata: { identityResetVersion: 1 } },
      2500
    );

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(change, { params: { uid } });

    const profile = docStore.get(`profiles/${anonId}`);
    expect(profile.avatarConfig).toEqual(updatedAvatar);
    expect(profile.name).toBe("Existing Persona");
    expect(profile.updatedAt.toMillis()).toBe(2500);
  });

  it("12. Missing avatarConfig: safely defaults to canonical DEFAULT_AVATAR_CONFIGURATION", async () => {
    const uid = "user_no_avatar";
    const anonId = "persona_no_avatar";

    const change = createFakeChange(null, {
      anonymousId: anonId,
      anonymousName: "Default Avatar User",
      identityMetadata: { identityResetVersion: 1 },
    }, 1000);

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(change, { params: { uid } });

    const profile = docStore.get(`profiles/${anonId}`);
    expect(profile).toBeDefined();
    expect(profile.avatarConfig).toEqual(DEFAULT_AVATAR_CONFIGURATION);
  });

  it("13. Null avatarConfig: safely defaults to canonical DEFAULT_AVATAR_CONFIGURATION", async () => {
    const uid = "user_null_avatar";
    const anonId = "persona_null_avatar";

    const change = createFakeChange(null, {
      anonymousId: anonId,
      anonymousName: "Null Avatar User",
      avatarConfig: null,
      identityMetadata: { identityResetVersion: 1 },
    }, 1000);

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(change, { params: { uid } });

    const profile = docStore.get(`profiles/${anonId}`);
    expect(profile).toBeDefined();
    expect(profile.avatarConfig).toEqual(DEFAULT_AVATAR_CONFIGURATION);
  });

  it("14. Malformed/invalid avatarConfig: safely normalizes and cannot pollute public profile", async () => {
    const uid = "user_hacker";
    const anonId = "persona_hacker";

    const maliciousAvatar = {
      version: 999,
      faceShape: "<script>alert('xss')</script>",
      imageUrl: "https://evil.com/exploit.png",
      base64: "data:image/png;base64,AAAA",
      extraAdminField: true,
    };

    const change = createFakeChange(null, {
      anonymousId: anonId,
      anonymousName: "Malicious Attempt",
      avatarConfig: maliciousAvatar,
      identityMetadata: { identityResetVersion: 1 },
    }, 1000);

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(change, { params: { uid } });

    const profile = docStore.get(`profiles/${anonId}`);
    expect(profile).toBeDefined();
    // Must normalize to safe canonical default values, zero injected properties
    expect(profile.avatarConfig).toEqual(DEFAULT_AVATAR_CONFIGURATION);
    expect(profile.avatarConfig.imageUrl).toBeUndefined();
    expect(profile.avatarConfig.base64).toBeUndefined();
    expect(profile.avatarConfig.extraAdminField).toBeUndefined();
  });

  it("15. Stale event protection: older avatar update cannot overwrite newer avatar", async () => {
    const uid = "user_stale_avatar";
    const anonId = "persona_stale_avatar";

    const newerAvatar = {
      ...DEFAULT_AVATAR_CONFIGURATION,
      background: AVATAR_ASSET_IDS.BG_TERRACOTTA_01,
    };
    const olderAvatar = {
      ...DEFAULT_AVATAR_CONFIGURATION,
      background: AVATAR_ASSET_IDS.BG_SLATE_01,
    };

    docStore.set(`profiles/${anonId}`, {
      id: anonId,
      name: "Current Persona",
      avatarConfig: newerAvatar,
      identityVersion: 1,
      updatedAt: { toMillis: () => 5000 },
    });

    const staleChange = createFakeChange(
      { anonymousId: anonId, avatarConfig: olderAvatar },
      { anonymousId: anonId, avatarConfig: olderAvatar, identityMetadata: { identityResetVersion: 1 } },
      3000
    );

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(staleChange, { params: { uid } });

    const profile = docStore.get(`profiles/${anonId}`);
    // Stale event suppressed; newer avatar preserved
    expect(profile.avatarConfig).toEqual(newerAvatar);
    expect(profile.updatedAt.toMillis()).toBe(5000);
  });

  it("16. Idempotency: duplicate avatar write with equal timestamp is suppressed", async () => {
    const uid = "user_idem_avatar";
    const anonId = "persona_idem_avatar";

    const avatarA = { ...DEFAULT_AVATAR_CONFIGURATION, background: AVATAR_ASSET_IDS.BG_AMBER_01 };
    const avatarB = { ...DEFAULT_AVATAR_CONFIGURATION, background: AVATAR_ASSET_IDS.BG_SAGE_01 };

    docStore.set(`profiles/${anonId}`, {
      id: anonId,
      name: "Existing Persona",
      avatarConfig: avatarA,
      identityVersion: 1,
      updatedAt: { toMillis: () => 4000 },
    });

    const duplicateChange = createFakeChange(
      { anonymousId: anonId, avatarConfig: avatarA },
      { anonymousId: anonId, avatarConfig: avatarB, identityMetadata: { identityResetVersion: 1 } },
      4000
    );

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(duplicateChange, { params: { uid } });

    const profile = docStore.get(`profiles/${anonId}`);
    expect(profile.avatarConfig).toEqual(avatarA);
  });

  it("17. Privacy: fcmToken, moderation fields, and private settings never leak into public profile", async () => {
    const uid = "user_privacy_check";
    const anonId = "persona_privacy_check";

    const change = createFakeChange(null, {
      anonymousId: anonId,
      anonymousName: "Privacy Preserved",
      avatarConfig: DEFAULT_AVATAR_CONFIGURATION,
      fcmToken: "fcm_token_secret_12345",
      isAdmin: true,
      accountStatus: "ACTIVE",
      privateSettings: { realName: "Secret Name", email: "secret@test.com" },
      identityMetadata: { identityResetVersion: 1 },
    }, 1000);

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(change, { params: { uid } });

    const profile = docStore.get(`profiles/${anonId}`);
    expect(profile.avatarConfig).toBeDefined();
    expect(profile.fcmToken).toBeUndefined();
    expect(profile.isAdmin).toBeUndefined();
    expect(profile.accountStatus).toBeUndefined();
    expect(profile.privateSettings).toBeUndefined();
    expect(profile.email).toBeUndefined();
  });

  it("18. Bio projection: bio projects to profiles/{anonymousId}.bio and preserves other fields on bio-only update", async () => {
    const uid = "user_bio_1";
    const anonId = "persona_bio_1";

    docStore.set(`profiles/${anonId}`, {
      id: anonId,
      name: "Quiet Listener",
      sigil: "sigil_moon",
      sigilColor: "#112233",
      bio: "",
      identityVersion: 1,
      updatedAt: { toMillis: () => 1000 },
    });

    const change = createFakeChange(
      { anonymousId: anonId, anonymousName: "Quiet Listener", bio: "" },
      {
        anonymousId: anonId,
        anonymousName: "Quiet Listener",
        anonymousSigil: "sigil_moon",
        sigilColor: "#112233",
        bio: "Listening to night rain.",
        identityMetadata: { identityResetVersion: 1 },
      },
      2000
    );

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(change, { params: { uid } });

    const profile = docStore.get(`profiles/${anonId}`);
    expect(profile.bio).toBe("Listening to night rain.");
    expect(profile.name).toBe("Quiet Listener");
    expect(profile.sigil).toBe("sigil_moon");
    expect(profile.updatedAt.toMillis()).toBe(2000);
  });

  it("19. Bio removal: empty string clears public profile bio", async () => {
    const uid = "user_bio_remove";
    const anonId = "persona_bio_remove";

    docStore.set(`profiles/${anonId}`, {
      id: anonId,
      name: "Quiet Listener",
      bio: "Old bio text",
      identityVersion: 1,
      updatedAt: { toMillis: () => 1000 },
    });

    const change = createFakeChange(
      { anonymousId: anonId, anonymousName: "Quiet Listener", bio: "Old bio text" },
      {
        anonymousId: anonId,
        anonymousName: "Quiet Listener",
        bio: "",
        identityMetadata: { identityResetVersion: 1 },
      },
      2500
    );

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(change, { params: { uid } });

    const profile = docStore.get(`profiles/${anonId}`);
    expect(profile.bio).toBe("");
    expect(profile.updatedAt.toMillis()).toBe(2500);
  });

  it("20. Missing bio fallback: legacy users without bio normalize to empty string", async () => {
    const uid = "user_bio_legacy";
    const anonId = "persona_bio_legacy";

    const change = createFakeChange(null, {
      anonymousId: anonId,
      anonymousName: "Legacy Listener",
      identityMetadata: { identityResetVersion: 1 },
    }, 1000);

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(change, { params: { uid } });

    const profile = docStore.get(`profiles/${anonId}`);
    expect(profile.bio).toBe("");
  });

  it("21. Bio whitespace normalization: trims leading/trailing whitespace and normalizes whitespace-only to empty", async () => {
    const uid = "user_bio_ws";
    const anonId = "persona_bio_ws";

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);

    await wrapped(
      createFakeChange(null, {
        anonymousId: anonId,
        anonymousName: "Trimmed Listener",
        bio: "   \n  Morning fog over hills. \t  ",
        identityMetadata: { identityResetVersion: 1 },
      }, 1000),
      { params: { uid } }
    );

    expect(docStore.get(`profiles/${anonId}`).bio).toBe("Morning fog over hills.");

    await wrapped(
      createFakeChange(
        { anonymousId: anonId, bio: "Morning fog over hills." },
        {
          anonymousId: anonId,
          anonymousName: "Trimmed Listener",
          bio: "   \n\t   ",
          identityMetadata: { identityResetVersion: 1 },
        },
        2000
      ),
      { params: { uid } }
    );

    expect(docStore.get(`profiles/${anonId}`).bio).toBe("");
  });

  it("22. Bio max length enforcement: truncates over-160-char bio safely without splitting surrogate pairs", async () => {
    const uid = "user_bio_len";
    const anonId = "persona_bio_len";
    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);

    const overLimitAscii = "a".repeat(180);
    await wrapped(
      createFakeChange(null, {
        anonymousId: anonId,
        anonymousName: "Long Bio",
        bio: overLimitAscii,
        identityMetadata: { identityResetVersion: 1 },
      }, 1000),
      { params: { uid } }
    );

    expect(docStore.get(`profiles/${anonId}`).bio).toBe("a".repeat(160));
    expect(docStore.get(`profiles/${anonId}`).bio.length).toBe(160);

    // 159 ASCII chars + 2-unit emoji ("🌅") = 161 UTF-16 code units; must not leave orphaned high surrogate
    const emojiBoundary = "b".repeat(159) + "🌅";
    await wrapped(
      createFakeChange(null, {
        anonymousId: anonId,
        anonymousName: "Emoji Boundary",
        bio: emojiBoundary,
        identityMetadata: { identityResetVersion: 1 },
      }, 2000),
      { params: { uid } }
    );

    const boundaryBio = docStore.get(`profiles/${anonId}`).bio;
    expect(boundaryBio).toBe("b".repeat(159));
    expect(boundaryBio.length).toBe(159);
  });

  it("23. Bio Unicode preservation: preserves CJK, Devanagari, accented Latin, and emojis", async () => {
    const uid = "user_bio_unicode";
    const anonId = "persona_bio_unicode";
    const unicodeBio = "夜明けの静けさ — 🌅✨ शांति और ध्वनि! Café, naïve & résumé.";

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(
      createFakeChange(null, {
        anonymousId: anonId,
        anonymousName: "Unicode Listener",
        bio: `  ${unicodeBio}  `,
        identityMetadata: { identityResetVersion: 1 },
      }, 1000),
      { params: { uid } }
    );

    expect(docStore.get(`profiles/${anonId}`).bio).toBe(unicodeBio);
  });

  it("24. Bio privacy: private user fields remain excluded when bio is projected", async () => {
    const uid = "user_bio_privacy";
    const anonId = "persona_bio_privacy";

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(
      createFakeChange(null, {
        anonymousId: anonId,
        anonymousName: "Private Check",
        bio: "Public bio only.",
        email: "hidden@example.com",
        realName: "Hidden Name",
        fcmToken: "secret_token",
        isAdmin: true,
        accountStatus: "ACTIVE",
        identityMetadata: { identityResetVersion: 1 },
      }, 1000),
      { params: { uid } }
    );

    const profile = docStore.get(`profiles/${anonId}`);
    expect(profile.bio).toBe("Public bio only.");
    expect(profile.email).toBeUndefined();
    expect(profile.realName).toBeUndefined();
    expect(profile.fcmToken).toBeUndefined();
    expect(profile.isAdmin).toBeUndefined();
    expect(profile.accountStatus).toBeUndefined();
  });

  it("25. Bio stale-write protection: older bio update cannot overwrite newer profile bio", async () => {
    const uid = "user_bio_stale";
    const anonId = "persona_bio_stale";

    docStore.set(`profiles/${anonId}`, {
      id: anonId,
      name: "Current Listener",
      bio: "Newer authoritative bio",
      identityVersion: 1,
      updatedAt: { toMillis: () => 5000 },
    });

    const wrapped = testEnv.wrap(myFunctions.onUserProfileUpdated);
    await wrapped(
      createFakeChange(
        { anonymousId: anonId, bio: "Old bio" },
        {
          anonymousId: anonId,
          anonymousName: "Current Listener",
          bio: "Stale older bio",
          identityMetadata: { identityResetVersion: 1 },
        },
        3000
      ),
      { params: { uid } }
    );

    const profile = docStore.get(`profiles/${anonId}`);
    expect(profile.bio).toBe("Newer authoritative bio");
    expect(profile.updatedAt.toMillis()).toBe(5000);
  });
});


