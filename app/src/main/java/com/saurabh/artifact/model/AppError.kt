package com.saurabh.artifact.model

import com.google.firebase.firestore.FirebaseFirestoreException
import com.saurabh.artifact.BuildConfig

/**
 * Represents a domain-specific error within the Artifact application.
 * Designed to separate user-facing messages from internal debugging details.
 */
sealed class AppError : Exception() {
    
    abstract val technicalMessage: String
    override val message: String? get() = technicalMessage

    /**
     * Defines a path for user recovery from this error.
     */
    sealed class RecoveryPath {
        object Retry : RecoveryPath()
        object Reauthenticate : RecoveryPath()
        object Support : RecoveryPath()
    }

    abstract val recoveryPath: RecoveryPath?

    data class PermissionDenied(
        override val technicalMessage: String = "Permission denied",
        override val recoveryPath: RecoveryPath? = RecoveryPath.Support,
    ) : AppError()

    data class Unauthenticated(
        override val technicalMessage: String = "User is not authenticated",
        override val recoveryPath: RecoveryPath? = RecoveryPath.Reauthenticate,
    ) : AppError()

    data class UsernameTaken(
        val username: String,
        override val technicalMessage: String = "Username '$username' is already taken",
        override val recoveryPath: RecoveryPath? = null,
    ) : AppError()

    data class UserNotFound(
        val userId: String,
        override val technicalMessage: String = "User with ID '$userId' not found",
        override val recoveryPath: RecoveryPath? = null,
    ) : AppError()

    data class NetworkFailure(
        override val technicalMessage: String = "Network failure",
        override val recoveryPath: RecoveryPath? = RecoveryPath.Retry,
    ) : AppError()

    data class SuppressionRestorationPendingException(
        override val technicalMessage: String = "Suppression restoration in progress",
        override val recoveryPath: RecoveryPath? = RecoveryPath.Retry,
    ) : AppError()

    data class NotFound(
        val type: String,
        val id: String,
        override val technicalMessage: String = "$type with ID '$id' not found",
        override val recoveryPath: RecoveryPath? = null,
    ) : AppError()

    data class Unknown(
        val original: Throwable,
        override val technicalMessage: String = original.message ?: "An unknown error occurred",
        override val recoveryPath: RecoveryPath? = RecoveryPath.Retry,
    ) : AppError()

    data class InvalidInput(
        val details: String,
        override val technicalMessage: String = "Invalid input: $details",
        override val recoveryPath: RecoveryPath? = null,
    ) : AppError()

    data class DataCorruption(
        val details: String = "Corrupted data detected",
        override val technicalMessage: String = "Data corruption: $details",
        override val recoveryPath: RecoveryPath? = RecoveryPath.Support,
    ) : AppError()

    data class ReauthenticationRequired(
        override val technicalMessage: String = "Recent login required for this operation",
        override val recoveryPath: RecoveryPath? = RecoveryPath.Reauthenticate,
    ) : AppError()

    data class OwnershipMismatch(
        override val technicalMessage: String = "Ownership verification failed: This draft belongs to another account",
        override val recoveryPath: RecoveryPath? = null,
    ) : AppError()

    data class StaleBaseGeneration(
        override val technicalMessage: String = "Operation rejected due to stale base generation",
        override val recoveryPath: RecoveryPath? = RecoveryPath.Support,
    ) : AppError()

    companion object {
        fun from(e: Throwable): AppError = when (e) {
            is com.google.firebase.auth.FirebaseAuthRecentLoginRequiredException -> ReauthenticationRequired()
            is com.google.firebase.auth.FirebaseAuthInvalidUserException -> Unauthenticated("Session invalid: ${e.errorCode}")
            is com.google.firebase.FirebaseNetworkException -> NetworkFailure()
            is com.google.firebase.firestore.FirebaseFirestoreException -> {
                when (e.code) {
                    FirebaseFirestoreException.Code.PERMISSION_DENIED -> {
                        val msg = if (BuildConfig.DEBUG) {
                            "Permission denied (DEBUG: Verify Firebase App Check debug token is registered in Firebase Console)"
                        } else {
                            "Permission denied"
                        }
                        PermissionDenied(technicalMessage = msg)
                    }
                    com.google.firebase.firestore.FirebaseFirestoreException.Code.UNAVAILABLE -> NetworkFailure()
                    else -> {
                        if (e.message?.contains("REJECTED_STALE_BASE_GENERATION") == true || e.message?.contains("STALE_BASE_GENERATION") == true) {
                            StaleBaseGeneration(technicalMessage = e.message ?: "Stale base generation")
                        } else {
                            Unknown(e)
                        }
                    }
                }
            }
            is AppError -> e
            else -> {
                if (e.message?.contains("REJECTED_STALE_BASE_GENERATION") == true || e.message?.contains("STALE_BASE_GENERATION") == true) {
                    StaleBaseGeneration(technicalMessage = e.message ?: "Stale base generation")
                } else {
                    Unknown(e)
                }
            }
        }
    }
}
