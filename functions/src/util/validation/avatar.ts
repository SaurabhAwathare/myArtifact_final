/**
 * Canonical server-side Avatar asset registry and validation utilities for Artifact.
 *
 * Synchronized with Android client models:
 * - com.saurabh.artifact.model.avatar.AvatarConfiguration
 * - com.saurabh.artifact.model.avatar.AvatarAssetIds
 * - com.saurabh.artifact.model.avatar.DefaultAvatarAssetValidator
 */

export const AVATAR_SCHEMA_VERSION = 1;
export const MAX_AVATAR_PAYLOAD_BYTES = 2048;

export const AVATAR_ASSET_IDS = {
  // Face shapes
  FACE_ROUND_01: "face_round_01",
  FACE_OVAL_01: "face_oval_01",

  // Skin tones
  SKIN_TONE_01: "skin_tone_01",
  SKIN_TONE_02: "skin_tone_02",
  SKIN_TONE_03: "skin_tone_03",
  SKIN_TONE_04: "skin_tone_04",
  SKIN_TONE_05: "skin_tone_05",
  SKIN_TONE_06: "skin_tone_06",

  // Hairstyles
  HAIR_SHORT_01: "hair_short_01",
  HAIR_WAVY_01: "hair_wavy_01",
  HAIR_BOB_01: "hair_bob_01",
  HAIR_CURLY_01: "hair_curly_01",

  // Hair colors
  HAIR_COLOR_OBSIDIAN: "hair_color_obsidian",
  HAIR_COLOR_CHESTNUT: "hair_color_chestnut",
  HAIR_COLOR_HONEY: "hair_color_honey",
  HAIR_COLOR_AMBER: "hair_color_amber",
  HAIR_COLOR_SILVER: "hair_color_silver",

  // Eye styles
  EYES_SOFT_01: "eyes_soft_01",
  EYES_CURIOUS_01: "eyes_curious_01",
  EYES_CHEERFUL_01: "eyes_cheerful_01",

  // Eyebrow styles
  EYEBROWS_SOFT_ARC_01: "eyebrows_soft_arc_01",
  EYEBROWS_BOLD_01: "eyebrows_bold_01",
  EYEBROWS_FLAT_01: "eyebrows_flat_01",

  // Nose styles
  NOSE_BUTTON_01: "nose_button_01",
  NOSE_CLASSIC_01: "nose_classic_01",

  // Mouth styles
  MOUTH_SMILE_01: "mouth_smile_01",
  MOUTH_CALM_01: "mouth_calm_01",
  MOUTH_GRIN_01: "mouth_grin_01",

  // Accessories
  ACCESSORY_GLASSES_ROUND: "glasses_round_01",
  ACCESSORY_GLASSES_SQUARE: "glasses_square_01",

  // Backgrounds
  BG_AMBER_01: "bg_amber_01",
  BG_OBSIDIAN_01: "bg_obsidian_01",
  BG_SAGE_01: "bg_sage_01",
  BG_DUSK_01: "bg_dusk_01",
  BG_TERRACOTTA_01: "bg_terracotta_01",
  BG_SLATE_01: "bg_slate_01",
} as const;

export const SUPPORTED_FACE_SHAPES = new Set<string>([
  AVATAR_ASSET_IDS.FACE_ROUND_01,
  AVATAR_ASSET_IDS.FACE_OVAL_01,
]);

export const SUPPORTED_SKIN_TONES = new Set<string>([
  AVATAR_ASSET_IDS.SKIN_TONE_01,
  AVATAR_ASSET_IDS.SKIN_TONE_02,
  AVATAR_ASSET_IDS.SKIN_TONE_03,
  AVATAR_ASSET_IDS.SKIN_TONE_04,
  AVATAR_ASSET_IDS.SKIN_TONE_05,
  AVATAR_ASSET_IDS.SKIN_TONE_06,
]);

export const SUPPORTED_HAIR_STYLES = new Set<string>([
  AVATAR_ASSET_IDS.HAIR_SHORT_01,
  AVATAR_ASSET_IDS.HAIR_WAVY_01,
  AVATAR_ASSET_IDS.HAIR_BOB_01,
  AVATAR_ASSET_IDS.HAIR_CURLY_01,
]);

export const SUPPORTED_HAIR_COLORS = new Set<string>([
  AVATAR_ASSET_IDS.HAIR_COLOR_OBSIDIAN,
  AVATAR_ASSET_IDS.HAIR_COLOR_CHESTNUT,
  AVATAR_ASSET_IDS.HAIR_COLOR_HONEY,
  AVATAR_ASSET_IDS.HAIR_COLOR_AMBER,
  AVATAR_ASSET_IDS.HAIR_COLOR_SILVER,
]);

export const SUPPORTED_EYE_STYLES = new Set<string>([
  AVATAR_ASSET_IDS.EYES_SOFT_01,
  AVATAR_ASSET_IDS.EYES_CURIOUS_01,
  AVATAR_ASSET_IDS.EYES_CHEERFUL_01,
]);

export const SUPPORTED_EYEBROW_STYLES = new Set<string>([
  AVATAR_ASSET_IDS.EYEBROWS_SOFT_ARC_01,
  AVATAR_ASSET_IDS.EYEBROWS_BOLD_01,
  AVATAR_ASSET_IDS.EYEBROWS_FLAT_01,
]);

export const SUPPORTED_NOSE_STYLES = new Set<string>([
  AVATAR_ASSET_IDS.NOSE_BUTTON_01,
  AVATAR_ASSET_IDS.NOSE_CLASSIC_01,
]);

export const SUPPORTED_MOUTH_STYLES = new Set<string>([
  AVATAR_ASSET_IDS.MOUTH_SMILE_01,
  AVATAR_ASSET_IDS.MOUTH_CALM_01,
  AVATAR_ASSET_IDS.MOUTH_GRIN_01,
]);

export const SUPPORTED_ACCESSORIES = new Set<string>([
  AVATAR_ASSET_IDS.ACCESSORY_GLASSES_ROUND,
  AVATAR_ASSET_IDS.ACCESSORY_GLASSES_SQUARE,
]);

export const SUPPORTED_BACKGROUNDS = new Set<string>([
  AVATAR_ASSET_IDS.BG_AMBER_01,
  AVATAR_ASSET_IDS.BG_OBSIDIAN_01,
  AVATAR_ASSET_IDS.BG_SAGE_01,
  AVATAR_ASSET_IDS.BG_DUSK_01,
  AVATAR_ASSET_IDS.BG_TERRACOTTA_01,
  AVATAR_ASSET_IDS.BG_SLATE_01,
]);

export const ALLOWED_AVATAR_PROPERTY_NAMES = new Set<string>([
  "version",
  "faceShape",
  "skinTone",
  "hairStyle",
  "hairColor",
  "eyeStyle",
  "eyebrowStyle",
  "noseStyle",
  "mouthStyle",
  "accessory",
  "background",
]);

export interface AvatarConfiguration {
  version: number;
  faceShape: string;
  skinTone: string;
  hairStyle: string;
  hairColor: string;
  eyeStyle: string;
  eyebrowStyle: string;
  noseStyle: string;
  mouthStyle: string;
  accessory: string | null;
  background: string;
}

export const DEFAULT_AVATAR_CONFIGURATION: Readonly<AvatarConfiguration> = Object.freeze({
  version: AVATAR_SCHEMA_VERSION,
  faceShape: AVATAR_ASSET_IDS.FACE_ROUND_01,
  skinTone: AVATAR_ASSET_IDS.SKIN_TONE_03,
  hairStyle: AVATAR_ASSET_IDS.HAIR_SHORT_01,
  hairColor: AVATAR_ASSET_IDS.HAIR_COLOR_OBSIDIAN,
  eyeStyle: AVATAR_ASSET_IDS.EYES_SOFT_01,
  eyebrowStyle: AVATAR_ASSET_IDS.EYEBROWS_SOFT_ARC_01,
  noseStyle: AVATAR_ASSET_IDS.NOSE_BUTTON_01,
  mouthStyle: AVATAR_ASSET_IDS.MOUTH_SMILE_01,
  accessory: null,
  background: AVATAR_ASSET_IDS.BG_AMBER_01,
});

export interface AvatarValidationResult {
  isValid: boolean;
  errors: string[];
  warnings: string[];
  sanitizedConfig: AvatarConfiguration | null;
}

const SUSPICIOUS_PATTERN = /(https?:\/\/|data:|base64|<script|<\/script>|\0)/i;

/**
 * Validates an incoming avatar configuration against canonical schema and asset IDs.
 * Strictly verifies types, allowed properties, maximum payload length, and asset identifiers.
 */
export function validateAvatarConfiguration(raw: any): AvatarValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (raw === null || raw === undefined) {
    return {
      isValid: false,
      errors: ["Avatar configuration is missing or null"],
      warnings: [],
      sanitizedConfig: null,
    };
  }

  if (typeof raw !== "object" || Array.isArray(raw)) {
    return {
      isValid: false,
      errors: ["Avatar configuration must be a non-array object"],
      warnings: [],
      sanitizedConfig: null,
    };
  }

  let serialized = "";
  try {
    serialized = JSON.stringify(raw);
  } catch {
    return {
      isValid: false,
      errors: ["Avatar configuration cannot be serialized to JSON"],
      warnings: [],
      sanitizedConfig: null,
    };
  }

  if (serialized.length > MAX_AVATAR_PAYLOAD_BYTES) {
    return {
      isValid: false,
      errors: [`Avatar configuration exceeds maximum allowed size of ${MAX_AVATAR_PAYLOAD_BYTES} bytes`],
      warnings: [],
      sanitizedConfig: null,
    };
  }

  // Check for unexpected extra properties
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_AVATAR_PROPERTY_NAMES.has(key)) {
      errors.push(`Unexpected property in avatar configuration: '${key}'`);
    }
  }

  // Inspect string properties for suspicious payload injection
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === "string") {
      if (SUSPICIOUS_PATTERN.test(val)) {
        errors.push(`Forbidden content or pattern detected in property '${key}'`);
      }
      if (val.length > 64) {
        errors.push(`Property '${key}' exceeds maximum allowed length of 64 characters`);
      }
    }
  }

  // Version check
  if (typeof raw.version !== "number" || !Number.isInteger(raw.version) || raw.version !== AVATAR_SCHEMA_VERSION) {
    errors.push(`Unsupported configuration version: ${raw.version} (supported: ${AVATAR_SCHEMA_VERSION})`);
  }

  // Face shape
  if (typeof raw.faceShape !== "string" || !SUPPORTED_FACE_SHAPES.has(raw.faceShape)) {
    errors.push(`Invalid faceShape: '${raw.faceShape}'`);
  }

  // Skin tone
  if (typeof raw.skinTone !== "string" || !SUPPORTED_SKIN_TONES.has(raw.skinTone)) {
    errors.push(`Invalid skinTone: '${raw.skinTone}'`);
  }

  // Hair style
  if (typeof raw.hairStyle !== "string" || !SUPPORTED_HAIR_STYLES.has(raw.hairStyle)) {
    errors.push(`Invalid hairStyle: '${raw.hairStyle}'`);
  }

  // Hair color
  if (typeof raw.hairColor !== "string" || !SUPPORTED_HAIR_COLORS.has(raw.hairColor)) {
    errors.push(`Invalid hairColor: '${raw.hairColor}'`);
  }

  // Eye style
  if (typeof raw.eyeStyle !== "string" || !SUPPORTED_EYE_STYLES.has(raw.eyeStyle)) {
    errors.push(`Invalid eyeStyle: '${raw.eyeStyle}'`);
  }

  // Eyebrow style
  if (typeof raw.eyebrowStyle !== "string" || !SUPPORTED_EYEBROW_STYLES.has(raw.eyebrowStyle)) {
    errors.push(`Invalid eyebrowStyle: '${raw.eyebrowStyle}'`);
  }

  // Nose style
  if (typeof raw.noseStyle !== "string" || !SUPPORTED_NOSE_STYLES.has(raw.noseStyle)) {
    errors.push(`Invalid noseStyle: '${raw.noseStyle}'`);
  }

  // Mouth style
  if (typeof raw.mouthStyle !== "string" || !SUPPORTED_MOUTH_STYLES.has(raw.mouthStyle)) {
    errors.push(`Invalid mouthStyle: '${raw.mouthStyle}'`);
  }

  // Accessory (optional)
  let normalizedAccessory: string | null = null;
  if (raw.accessory === null || raw.accessory === undefined) {
    normalizedAccessory = null;
  } else if (typeof raw.accessory === "string") {
    if (SUPPORTED_ACCESSORIES.has(raw.accessory)) {
      normalizedAccessory = raw.accessory;
    } else {
      errors.push(`Invalid accessory: '${raw.accessory}'`);
    }
  } else {
    errors.push("Property 'accessory' must be a string or null");
  }

  // Background
  if (typeof raw.background !== "string" || !SUPPORTED_BACKGROUNDS.has(raw.background)) {
    errors.push(`Invalid background: '${raw.background}'`);
  }

  if (errors.length > 0) {
    return {
      isValid: false,
      errors,
      warnings,
      sanitizedConfig: null,
    };
  }

  const sanitizedConfig: AvatarConfiguration = {
    version: raw.version,
    faceShape: raw.faceShape,
    skinTone: raw.skinTone,
    hairStyle: raw.hairStyle,
    hairColor: raw.hairColor,
    eyeStyle: raw.eyeStyle,
    eyebrowStyle: raw.eyebrowStyle,
    noseStyle: raw.noseStyle,
    mouthStyle: raw.mouthStyle,
    accessory: normalizedAccessory,
    background: raw.background,
  };

  return {
    isValid: true,
    errors: [],
    warnings,
    sanitizedConfig,
  };
}

/**
 * Returns a safe AvatarConfiguration where invalid, missing, or unknown individual
 * fields are replaced with their canonical defaults, mirroring Android's AvatarConfiguration.withSafeFallbacks().
 * If the input is completely malformed, oversized, or contains forbidden patterns, returns DEFAULT_AVATAR_CONFIGURATION.
 */
export function normalizeWithSafeFallbacks(raw: any): AvatarConfiguration {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_AVATAR_CONFIGURATION };
  }

  let serialized = "";
  try {
    serialized = JSON.stringify(raw);
  } catch {
    return { ...DEFAULT_AVATAR_CONFIGURATION };
  }

  if (serialized.length > MAX_AVATAR_PAYLOAD_BYTES) {
    return { ...DEFAULT_AVATAR_CONFIGURATION };
  }

  for (const val of Object.values(raw)) {
    if (typeof val === "string" && SUSPICIOUS_PATTERN.test(val)) {
      return { ...DEFAULT_AVATAR_CONFIGURATION };
    }
  }

  const version = (typeof raw.version === "number" && Number.isInteger(raw.version) && raw.version === AVATAR_SCHEMA_VERSION) ?
    raw.version :
    DEFAULT_AVATAR_CONFIGURATION.version;

  const faceShape = (typeof raw.faceShape === "string" && SUPPORTED_FACE_SHAPES.has(raw.faceShape)) ?
    raw.faceShape :
    DEFAULT_AVATAR_CONFIGURATION.faceShape;

  const skinTone = (typeof raw.skinTone === "string" && SUPPORTED_SKIN_TONES.has(raw.skinTone)) ?
    raw.skinTone :
    DEFAULT_AVATAR_CONFIGURATION.skinTone;

  const hairStyle = (typeof raw.hairStyle === "string" && SUPPORTED_HAIR_STYLES.has(raw.hairStyle)) ?
    raw.hairStyle :
    DEFAULT_AVATAR_CONFIGURATION.hairStyle;

  const hairColor = (typeof raw.hairColor === "string" && SUPPORTED_HAIR_COLORS.has(raw.hairColor)) ?
    raw.hairColor :
    DEFAULT_AVATAR_CONFIGURATION.hairColor;

  const eyeStyle = (typeof raw.eyeStyle === "string" && SUPPORTED_EYE_STYLES.has(raw.eyeStyle)) ?
    raw.eyeStyle :
    DEFAULT_AVATAR_CONFIGURATION.eyeStyle;

  const eyebrowStyle = (typeof raw.eyebrowStyle === "string" && SUPPORTED_EYEBROW_STYLES.has(raw.eyebrowStyle)) ?
    raw.eyebrowStyle :
    DEFAULT_AVATAR_CONFIGURATION.eyebrowStyle;

  const noseStyle = (typeof raw.noseStyle === "string" && SUPPORTED_NOSE_STYLES.has(raw.noseStyle)) ?
    raw.noseStyle :
    DEFAULT_AVATAR_CONFIGURATION.noseStyle;

  const mouthStyle = (typeof raw.mouthStyle === "string" && SUPPORTED_MOUTH_STYLES.has(raw.mouthStyle)) ?
    raw.mouthStyle :
    DEFAULT_AVATAR_CONFIGURATION.mouthStyle;

  const accessory = (typeof raw.accessory === "string" && SUPPORTED_ACCESSORIES.has(raw.accessory)) ?
    raw.accessory :
    null;

  const background = (typeof raw.background === "string" && SUPPORTED_BACKGROUNDS.has(raw.background)) ?
    raw.background :
    DEFAULT_AVATAR_CONFIGURATION.background;

  return {
    version,
    faceShape,
    skinTone,
    hairStyle,
    hairColor,
    eyeStyle,
    eyebrowStyle,
    noseStyle,
    mouthStyle,
    accessory,
    background,
  };
}

/**
 * Resolves an authoritative Avatar configuration for public projection.
 *
 * Conforms to the canonical default policy:
 * - If raw is valid, returns the sanitized AvatarConfiguration.
 * - If raw is null, missing, or malformed, returns DEFAULT_AVATAR_CONFIGURATION.
 */
export function resolveAvatarConfiguration(raw: any): AvatarConfiguration {
  if (raw === null || raw === undefined) {
    return { ...DEFAULT_AVATAR_CONFIGURATION };
  }
  const result = validateAvatarConfiguration(raw);
  if (result.isValid && result.sanitizedConfig) {
    return result.sanitizedConfig;
  }
  // Safely normalize malformed input using safe fallbacks
  return normalizeWithSafeFallbacks(raw);
}
