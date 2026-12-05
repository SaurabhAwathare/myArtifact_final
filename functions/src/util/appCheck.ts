import * as functions from "firebase-functions/v1";

/**
 * Authoritatively verifies that the incoming request includes a valid Firebase App Check attestation token.
 * Throws HttpsError("failed-precondition", "App Check verification failed.") if context.app is missing or invalid.
 */
export function assertAppCheck(context: functions.https.CallableContext): void {
  if (!context.app) {
    throw new functions.https.HttpsError(
      "failed-precondition",
      "App Check verification failed."
    );
  }
}
