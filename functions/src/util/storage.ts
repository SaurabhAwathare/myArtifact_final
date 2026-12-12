import * as admin from "firebase-admin";
import * as functions from "firebase-functions/v1";

export interface ResolvedStorageBucket {
  bucket: any;
  bucketName: string;
}

/**
 * Authoritatively resolves and validates the Storage bucket for the current environment.
 * Enforces strict environment isolation between production and staging environments.
 * Prevents unintended fallback to production Storage buckets from staging functions.
 */
export function resolveStorageBucket(): ResolvedStorageBucket {
  // 1. Determine active project ID if available from environment or Admin SDK
  let projectId = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT;
  if (!projectId && process.env.FIREBASE_CONFIG) {
    try {
      const cfg = JSON.parse(process.env.FIREBASE_CONFIG);
      if (cfg.projectId && typeof cfg.projectId === "string") {
        projectId = cfg.projectId.trim();
      }
    } catch (e) {
      // Ignore JSON parse error
    }
  }

  // 2. Resolve candidate bucket name in strict order of precedence
  let candidateName = process.env.STORAGE_BUCKET?.trim();

  if (!candidateName) {
    try {
      const adminBucket = admin.storage().bucket();
      if (adminBucket && typeof adminBucket.name === "string" && adminBucket.name.trim().length > 0) {
        candidateName = adminBucket.name.trim();
      }
    } catch (e) {
      // Ignore error when admin.storage().bucket() cannot resolve default bucket
    }
  }

  if (!candidateName) {
    try {
      const appBucket = admin.app().options.storageBucket;
      if (appBucket && typeof appBucket === "string" && appBucket.trim().length > 0) {
        candidateName = appBucket.trim();
      }
    } catch (e) {
      // Ignore error if admin.app() is not initialized yet
    }
  }

  if (!candidateName && process.env.FIREBASE_CONFIG) {
    try {
      const cfg = JSON.parse(process.env.FIREBASE_CONFIG);
      if (cfg.storageBucket && typeof cfg.storageBucket === "string" && cfg.storageBucket.trim().length > 0) {
        candidateName = cfg.storageBucket.trim();
      }
    } catch (e) {
      // Ignore
    }
  }

  if (!candidateName && projectId) {
    candidateName = `${projectId}.firebasestorage.app`;
  }

  // 3. Fail Closed if no bucket name could be resolved
  if (!candidateName || candidateName.trim().length === 0) {
    throw new functions.https.HttpsError(
      "failed-precondition",
      "Storage bucket configuration is missing or invalid."
    );
  }

  // 4. Validate Cross-Environment Isolation:
  // Ensure candidate bucket matches exact approved bucket identity for the active project
  if (projectId) {
    const isExactMatch =
      candidateName === `${projectId}.firebasestorage.app` ||
      candidateName === `${projectId}.appspot.com`;
    if (!isExactMatch) {
      throw new functions.https.HttpsError(
        "failed-precondition",
        `Storage bucket cross-environment mismatch: bucket '${candidateName}' does not match active project '${projectId}'.`
      );
    }
  } else {
    // If active project ID is unknown, candidate bucket must still conform to approved Firebase bucket domains
    const isApprovedFormat =
      candidateName.endsWith(".firebasestorage.app") ||
      candidateName.endsWith(".appspot.com");
    if (!isApprovedFormat) {
      throw new functions.https.HttpsError(
        "failed-precondition",
        `Storage bucket cross-environment mismatch: bucket '${candidateName}' is not an approved Firebase Storage bucket.`
      );
    }
  }

  const bucket = admin.storage().bucket(candidateName);
  return { bucket, bucketName: candidateName };
}
