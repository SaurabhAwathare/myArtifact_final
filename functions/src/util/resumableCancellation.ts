import { logger } from "./logger";
import { decryptResumableUri } from "./resumableUriCrypto";

export type ResumableCancelResultType = "SUCCESS" | "PERMANENT" | "TRANSIENT";

export interface ResumableCancelResult {
  success: boolean;
  type?: ResumableCancelResultType;
  category?: string;
  message?: string;
  statusCode?: number;
  httpStatus?: number;
}

/**
 * Classifies an HTTP response status code into a structured ResumableCancelResult.
 */
export function classifyResumableCancelResponse(statusCode: number, errMessage?: string): ResumableCancelResult {
  if (statusCode === 200 || statusCode === 204 || statusCode === 404 || statusCode === 410) {
    return {
      success: true,
      type: "SUCCESS",
      category: "CANCELLED",
      message: errMessage || `HTTP ${statusCode} Cancelled`,
      statusCode,
      httpStatus: statusCode,
    };
  }
  if (statusCode >= 400 && statusCode < 500) {
    return {
      success: false,
      type: "PERMANENT",
      category: "HTTP_DELETE_FAILED_PERMANENT",
      message: errMessage || `Client error HTTP ${statusCode}`,
      statusCode,
      httpStatus: statusCode,
    };
  }
  return {
    success: false,
    type: "TRANSIENT",
    category: "HTTP_DELETE_FAILED_TRANSIENT",
    message: errMessage || `Server error HTTP ${statusCode}`,
    statusCode,
    httpStatus: statusCode,
  };
}

/**
 * Cancels a GCS Resumable Upload Session URI.
 * Accepts either an encrypted or raw HTTP/HTTPS URI, decrypts if necessary,
 * and issues an HTTP DELETE request to release GCS session resources.
 */
export async function cancelResumableUploadSession(encryptedOrRawUri: string): Promise<ResumableCancelResult> {
  if (!encryptedOrRawUri) {
    return {
      success: false,
      type: "PERMANENT",
      category: "MALFORMED_URI",
      message: "URI is empty",
      statusCode: 400,
      httpStatus: 400,
    };
  }

  let uriToCancel: string;
  try {
    if (encryptedOrRawUri.startsWith("http://") || encryptedOrRawUri.startsWith("https://")) {
      uriToCancel = encryptedOrRawUri;
    } else {
      uriToCancel = decryptResumableUri(encryptedOrRawUri);
    }
  } catch (decErr: any) {
    logger.error("[RESUMABLE_CANCELLATION] Decryption failed:", decErr);
    return {
      success: false,
      type: "PERMANENT",
      category: "DECRYPTION_FAILED",
      message: decErr?.message || "Decryption failed",
      statusCode: 400,
      httpStatus: 400,
    };
  }

  if (!uriToCancel || (!uriToCancel.startsWith("http://") && !uriToCancel.startsWith("https://"))) {
    return {
      success: false,
      type: "PERMANENT",
      category: "MALFORMED_URI",
      message: "Invalid URI scheme",
      statusCode: 400,
      httpStatus: 400,
    };
  }

  try {
    const resp = await globalThis.fetch(uriToCancel, { method: "DELETE" });
    return classifyResumableCancelResponse(resp.status);
  } catch (netErr: any) {
    logger.error(`[RESUMABLE_CANCELLATION] Network error cancelling GCS URI:`, netErr);
    return {
      success: false,
      type: "TRANSIENT",
      category: "NETWORK_ERROR",
      message: netErr?.message || "Network error",
      statusCode: 503,
      httpStatus: 503,
    };
  }
}
