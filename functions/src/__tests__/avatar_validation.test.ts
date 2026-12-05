import { describe, it, expect } from "@jest/globals";
import {
  validateAvatarConfiguration,
  normalizeWithSafeFallbacks,
  resolveAvatarConfiguration,
  DEFAULT_AVATAR_CONFIGURATION,
  AVATAR_ASSET_IDS,
  AVATAR_SCHEMA_VERSION,
  MAX_AVATAR_PAYLOAD_BYTES,
  AvatarConfiguration,
} from "../util/validation/avatar";

describe("Avatar Configuration Validation & Normalization", () => {
  describe("Valid configurations", () => {
    it("accepts canonical default avatar configuration", () => {
      const result = validateAvatarConfiguration(DEFAULT_AVATAR_CONFIGURATION);
      expect(result.isValid).toBe(true);
      expect(result.errors).toHaveLength(0);
      expect(result.sanitizedConfig).toEqual(DEFAULT_AVATAR_CONFIGURATION);
    });

    it("accepts fully customized avatar configuration with supported assets", () => {
      const customConfig: AvatarConfiguration = {
        version: AVATAR_SCHEMA_VERSION,
        faceShape: AVATAR_ASSET_IDS.FACE_OVAL_01,
        skinTone: AVATAR_ASSET_IDS.SKIN_TONE_06,
        hairStyle: AVATAR_ASSET_IDS.HAIR_CURLY_01,
        hairColor: AVATAR_ASSET_IDS.HAIR_COLOR_SILVER,
        eyeStyle: AVATAR_ASSET_IDS.EYES_CHEERFUL_01,
        eyebrowStyle: AVATAR_ASSET_IDS.EYEBROWS_BOLD_01,
        noseStyle: AVATAR_ASSET_IDS.NOSE_CLASSIC_01,
        mouthStyle: AVATAR_ASSET_IDS.MOUTH_GRIN_01,
        accessory: AVATAR_ASSET_IDS.ACCESSORY_GLASSES_ROUND,
        background: AVATAR_ASSET_IDS.BG_TERRACOTTA_01,
      };

      const result = validateAvatarConfiguration(customConfig);
      expect(result.isValid).toBe(true);
      expect(result.errors).toHaveLength(0);
      expect(result.sanitizedConfig).toEqual(customConfig);
    });

    it("validates every supported asset category correctly", () => {
      const config1: AvatarConfiguration = {
        version: 1,
        faceShape: "face_round_01",
        skinTone: "skin_tone_01",
        hairStyle: "hair_short_01",
        hairColor: "hair_color_obsidian",
        eyeStyle: "eyes_soft_01",
        eyebrowStyle: "eyebrows_soft_arc_01",
        noseStyle: "nose_button_01",
        mouthStyle: "mouth_smile_01",
        accessory: "glasses_square_01",
        background: "bg_slate_01",
      };
      expect(validateAvatarConfiguration(config1).isValid).toBe(true);

      const config2: AvatarConfiguration = {
        version: 1,
        faceShape: "face_oval_01",
        skinTone: "skin_tone_04",
        hairStyle: "hair_bob_01",
        hairColor: "hair_color_chestnut",
        eyeStyle: "eyes_curious_01",
        eyebrowStyle: "eyebrows_flat_01",
        noseStyle: "nose_classic_01",
        mouthStyle: "mouth_calm_01",
        accessory: null,
        background: "bg_dusk_01",
      };
      expect(validateAvatarConfiguration(config2).isValid).toBe(true);
    });

    it("accepts optional accessory explicitly set to null or omitted as undefined", () => {
      const withNullAccessory = { ...DEFAULT_AVATAR_CONFIGURATION, accessory: null };
      const resultNull = validateAvatarConfiguration(withNullAccessory);
      expect(resultNull.isValid).toBe(true);
      expect(resultNull.sanitizedConfig?.accessory).toBeNull();

      const withUndefinedAccessory = { ...DEFAULT_AVATAR_CONFIGURATION, accessory: undefined };
      const resultUndefined = validateAvatarConfiguration(withUndefinedAccessory);
      expect(resultUndefined.isValid).toBe(true);
      expect(resultUndefined.sanitizedConfig?.accessory).toBeNull();
    });

    it("accepts supported configuration version", () => {
      expect(validateAvatarConfiguration({ ...DEFAULT_AVATAR_CONFIGURATION, version: 1 }).isValid).toBe(true);
    });
  });

  describe("Invalid configurations", () => {
    it("rejects unsupported versions", () => {
      expect(validateAvatarConfiguration({ ...DEFAULT_AVATAR_CONFIGURATION, version: 0 }).isValid).toBe(false);
      expect(validateAvatarConfiguration({ ...DEFAULT_AVATAR_CONFIGURATION, version: 2 }).isValid).toBe(false);
      expect(validateAvatarConfiguration({ ...DEFAULT_AVATAR_CONFIGURATION, version: -1 }).isValid).toBe(false);
      expect(validateAvatarConfiguration({ ...DEFAULT_AVATAR_CONFIGURATION, version: 1.5 }).isValid).toBe(false);
      expect(validateAvatarConfiguration({ ...DEFAULT_AVATAR_CONFIGURATION, version: "1" as any }).isValid).toBe(false);
    });

    it("rejects unknown face shape", () => {
      const result = validateAvatarConfiguration({ ...DEFAULT_AVATAR_CONFIGURATION, faceShape: "face_hexagon_99" });
      expect(result.isValid).toBe(false);
      expect(result.errors.some((e) => e.includes("Invalid faceShape"))).toBe(true);
    });

    it("rejects unknown skin tone", () => {
      const result = validateAvatarConfiguration({ ...DEFAULT_AVATAR_CONFIGURATION, skinTone: "skin_tone_neon_green" });
      expect(result.isValid).toBe(false);
      expect(result.errors.some((e) => e.includes("Invalid skinTone"))).toBe(true);
    });

    it("rejects unknown hairstyle", () => {
      const result = validateAvatarConfiguration({ ...DEFAULT_AVATAR_CONFIGURATION, hairStyle: "hair_mohawk_99" });
      expect(result.isValid).toBe(false);
      expect(result.errors.some((e) => e.includes("Invalid hairStyle"))).toBe(true);
    });

    it("rejects unknown hair color", () => {
      const result = validateAvatarConfiguration({ ...DEFAULT_AVATAR_CONFIGURATION, hairColor: "hair_color_rainbow" });
      expect(result.isValid).toBe(false);
      expect(result.errors.some((e) => e.includes("Invalid hairColor"))).toBe(true);
    });

    it("rejects unknown eye style", () => {
      const result = validateAvatarConfiguration({ ...DEFAULT_AVATAR_CONFIGURATION, eyeStyle: "eyes_laser_01" });
      expect(result.isValid).toBe(false);
      expect(result.errors.some((e) => e.includes("Invalid eyeStyle"))).toBe(true);
    });

    it("rejects unknown eyebrow style", () => {
      const result = validateAvatarConfiguration({ ...DEFAULT_AVATAR_CONFIGURATION, eyebrowStyle: "eyebrows_zigzag" });
      expect(result.isValid).toBe(false);
      expect(result.errors.some((e) => e.includes("Invalid eyebrowStyle"))).toBe(true);
    });

    it("rejects unknown nose style", () => {
      const result = validateAvatarConfiguration({ ...DEFAULT_AVATAR_CONFIGURATION, noseStyle: "nose_snout_01" });
      expect(result.isValid).toBe(false);
      expect(result.errors.some((e) => e.includes("Invalid noseStyle"))).toBe(true);
    });

    it("rejects unknown mouth style", () => {
      const result = validateAvatarConfiguration({ ...DEFAULT_AVATAR_CONFIGURATION, mouthStyle: "mouth_fangs_01" });
      expect(result.isValid).toBe(false);
      expect(result.errors.some((e) => e.includes("Invalid mouthStyle"))).toBe(true);
    });

    it("rejects invalid accessory", () => {
      const result = validateAvatarConfiguration({ ...DEFAULT_AVATAR_CONFIGURATION, accessory: "hat_top_01" });
      expect(result.isValid).toBe(false);
      expect(result.errors.some((e) => e.includes("Invalid accessory"))).toBe(true);
    });

    it("rejects invalid background", () => {
      const result = validateAvatarConfiguration({ ...DEFAULT_AVATAR_CONFIGURATION, background: "bg_stripes_rainbow" });
      expect(result.isValid).toBe(false);
      expect(result.errors.some((e) => e.includes("Invalid background"))).toBe(true);
    });

    it("rejects incorrect property types", () => {
      const wrongTypes = {
        ...DEFAULT_AVATAR_CONFIGURATION,
        faceShape: 12345 as any,
        skinTone: true as any,
        hairStyle: ["hair_short_01"] as any,
        accessory: { id: "glasses_round_01" } as any,
      };
      const result = validateAvatarConfiguration(wrongTypes);
      expect(result.isValid).toBe(false);
      expect(result.errors.length).toBeGreaterThanOrEqual(4);
    });

    it("rejects unexpected properties", () => {
      const withExtra = {
        ...DEFAULT_AVATAR_CONFIGURATION,
        arbitraryUrl: "https://evil.com/pic.png",
        bio: "hacker",
        isAdmin: true,
      };
      const result = validateAvatarConfiguration(withExtra);
      expect(result.isValid).toBe(false);
      expect(result.errors.some((e) => e.includes("Unexpected property"))).toBe(true);
    });

    it("rejects arbitrary URLs and script injection patterns", () => {
      const withUrl = {
        ...DEFAULT_AVATAR_CONFIGURATION,
        faceShape: "https://malicious-site.com/face.svg",
      };
      const resultUrl = validateAvatarConfiguration(withUrl);
      expect(resultUrl.isValid).toBe(false);
      expect(resultUrl.errors.some((e) => e.includes("Forbidden content") || e.includes("Invalid faceShape"))).toBe(true);

      const withScript = {
        ...DEFAULT_AVATAR_CONFIGURATION,
        hairStyle: "<script>alert('xss')</script>",
      };
      const resultScript = validateAvatarConfiguration(withScript);
      expect(resultScript.isValid).toBe(false);
    });

    it("rejects oversized payloads", () => {
      const oversized = {
        ...DEFAULT_AVATAR_CONFIGURATION,
        extraLargeField: "A".repeat(MAX_AVATAR_PAYLOAD_BYTES + 100),
      };
      const result = validateAvatarConfiguration(oversized);
      expect(result.isValid).toBe(false);
      expect(result.errors.some((e) => e.includes("maximum allowed size"))).toBe(true);
    });

    it("rejects malformed objects and non-objects", () => {
      expect(validateAvatarConfiguration(null).isValid).toBe(false);
      expect(validateAvatarConfiguration(undefined).isValid).toBe(false);
      expect(validateAvatarConfiguration("avatar_string").isValid).toBe(false);
      expect(validateAvatarConfiguration(12345).isValid).toBe(false);
      expect(validateAvatarConfiguration([]).isValid).toBe(false);
      expect(validateAvatarConfiguration({}).isValid).toBe(false);
    });
  });

  describe("Safe normalization & Canonical default resolution", () => {
    it("resolves null or undefined to canonical DEFAULT_AVATAR_CONFIGURATION", () => {
      expect(resolveAvatarConfiguration(null)).toEqual(DEFAULT_AVATAR_CONFIGURATION);
      expect(resolveAvatarConfiguration(undefined)).toEqual(DEFAULT_AVATAR_CONFIGURATION);
    });

    it("resolves primitive or malformed values to canonical DEFAULT_AVATAR_CONFIGURATION", () => {
      expect(resolveAvatarConfiguration("malicious")).toEqual(DEFAULT_AVATAR_CONFIGURATION);
      expect(resolveAvatarConfiguration([1, 2, 3])).toEqual(DEFAULT_AVATAR_CONFIGURATION);
      expect(resolveAvatarConfiguration({ injection: "<script>" })).toEqual(DEFAULT_AVATAR_CONFIGURATION);
    });

    it("resolves valid configuration identically", () => {
      const valid: AvatarConfiguration = {
        version: 1,
        faceShape: "face_oval_01",
        skinTone: "skin_tone_02",
        hairStyle: "hair_wavy_01",
        hairColor: "hair_color_amber",
        eyeStyle: "eyes_curious_01",
        eyebrowStyle: "eyebrows_bold_01",
        noseStyle: "nose_classic_01",
        mouthStyle: "mouth_calm_01",
        accessory: "glasses_square_01",
        background: "bg_sage_01",
      };
      expect(resolveAvatarConfiguration(valid)).toEqual(valid);
    });

    it("safely normalizes unknown individual properties using safe fallbacks", () => {
      const partiallyInvalid = {
        version: 1,
        faceShape: "face_oval_01", // valid
        skinTone: "skin_tone_unknown", // invalid -> fallback to skin_tone_03
        hairStyle: "hair_wavy_01", // valid
        hairColor: "hair_color_honey", // valid
        eyeStyle: "eyes_unknown", // invalid -> fallback to eyes_soft_01
        eyebrowStyle: "eyebrows_soft_arc_01", // valid
        noseStyle: "nose_button_01", // valid
        mouthStyle: "mouth_smile_01", // valid
        accessory: "invalid_accessory", // invalid -> fallback to null
        background: "bg_amber_01", // valid
        arbitraryField: "strip_me", // extra field stripped
      };

      const normalized = normalizeWithSafeFallbacks(partiallyInvalid);
      expect(normalized.faceShape).toBe("face_oval_01");
      expect(normalized.skinTone).toBe(DEFAULT_AVATAR_CONFIGURATION.skinTone);
      expect(normalized.hairStyle).toBe("hair_wavy_01");
      expect(normalized.eyeStyle).toBe(DEFAULT_AVATAR_CONFIGURATION.eyeStyle);
      expect(normalized.accessory).toBeNull();
      expect((normalized as any).arbitraryField).toBeUndefined();
    });
  });
});
