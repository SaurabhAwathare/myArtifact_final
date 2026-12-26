package com.saurabh.artifact.repository

import androidx.credentials.ClearCredentialStateRequest
import androidx.credentials.CredentialManager
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.google.firebase.auth.GoogleAuthProvider
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.MetadataChanges
import com.google.firebase.firestore.Source
import com.saurabh.artifact.diagnostics.ArtifactLogger
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.model.AppError
import com.saurabh.artifact.model.User
import com.saurabh.artifact.security.DatabaseAccessCoordinator
import com.saurabh.artifact.security.DatabaseEncryptionManager
import com.saurabh.artifact.security.PreloadResult
import com.saurabh.artifact.startup.StartupCoordinator
import com.saurabh.artifact.startup.StartupComponent
import com.saurabh.artifact.startup.StartupSessionAdmissionException
import com.saurabh.artifact.startup.StartupTimeoutException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import javax.inject.Inject
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.time.Duration.Companion.milliseconds
import javax.inject.Singleton

import android.os.Build
import android.util.Base64
import com.google.firebase.functions.FirebaseFunctions
import com.google.firebase.messaging.FirebaseMessaging
import com.saurabh.artifact.data.local.UserSessionManager
import com.saurabh.artifact.model.UserPrivateSettings
import com.saurabh.artifact.security.crypto.CanonicalTlvEncoder
import com.saurabh.artifact.security.crypto.DeviceSigner
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

sealed class RemoteProfileState {
    abstract val uid: String

    data class Loading(override val uid: String) : RemoteProfileState()
    data class CachedAvailable(override val uid: String, val user: User) : RemoteProfileState()
    data class Exists(override val uid: String, val user: User) : RemoteProfileState()
    data class Unreadable(override val uid: String, val cause: Throwable? = null) : RemoteProfileState()
    data class NotFound(override val uid: String) : RemoteProfileState()
    data class Unavailable(override val uid: String, val cause: Throwable? = null) : RemoteProfileState()
}

sealed class SessionState {
    object Uninitialized : SessionState()
    object PendingServerVerification : SessionState()
    object Active : SessionState()
    object NoActiveSession : SessionState()
    data class SessionExistsOnOtherDevice(val deviceName: String) : SessionState()
    object Revoked : SessionState()
    data class TokenRefreshFailed(val cause: Throwable) : SessionState()
    data class Unavailable(val cause: Throwable) : SessionState()
}

sealed class ClaimResult {
    object Success : ClaimResult()
    data class SessionExists(val activeDeviceName: String) : ClaimResult()
    data class Failure(val error: Throwable) : ClaimResult()
}

sealed class TransferResult {
    object Success : TransferResult()
    data class Failure(val error: Throwable) : TransferResult()
}

sealed class EnrollResult {
    object Success : EnrollResult()
    data class Failure(val error: Throwable) : EnrollResult()
}

sealed class RecoveryResult {
    data class Success(val recoveryFreezeUntil: Long) : RecoveryResult()
    data class Failure(val error: Throwable) : RecoveryResult()
}

sealed class SessionGateResult {
    object Approved : SessionGateResult()
    data class Conflict(val activeDeviceName: String) : SessionGateResult()
    data class Failure(val error: Throwable) : SessionGateResult()
}

@Singleton
class AuthRepository @Inject constructor(
    private val firebaseAuth: FirebaseAuth,
    private val firestore: FirebaseFirestore,
    private val credentialManager: CredentialManager,
    private val startupCoordinator: StartupCoordinator,
    private val firebaseFunctions: FirebaseFunctions? = null,
    private val userSessionManager: UserSessionManager? = null,
    private val databaseAccessCoordinator: dagger.Lazy<DatabaseAccessCoordinator>? = null,
    private val databaseEncryptionManager: DatabaseEncryptionManager? = null,
    private val deviceSigner: DeviceSigner = DeviceSigner(),
    @param:dagger.hilt.android.qualifiers.ApplicationContext private val context: android.content.Context? = null,
) {
    val authMutex = Mutex()
    private val claimMutex = Mutex()
    private val pendingClaimFallbackLock = Any()
    private var pendingClaimFallback: Pair<String, String>? = null

    private val repositoryScope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    private val _currentUser = MutableStateFlow(firebaseAuth.currentUser)
    val currentUser: StateFlow<FirebaseUser?> = _currentUser

    private val _isRestored = MutableStateFlow(false)
    val isRestored: StateFlow<Boolean> = _isRestored.asStateFlow()

    suspend fun awaitAuthRestoration(timeoutMs: Long = 5_000L): Boolean {
        if (_isRestored.value) return true
        return withTimeoutOrNull(timeoutMs) {
            _isRestored.first { it }
        } ?: false
    }

    private val _userData = MutableStateFlow<User?>(null)
    val userData: StateFlow<User?> = _userData

    private val _remoteProfileState = MutableStateFlow<RemoteProfileState?>(null)
    val remoteProfileState: StateFlow<RemoteProfileState?> = _remoteProfileState.asStateFlow()

    private val _privateSettings = MutableStateFlow<com.saurabh.artifact.model.UserPrivateSettings?>(null)
    val privateSettings: StateFlow<com.saurabh.artifact.model.UserPrivateSettings?> = _privateSettings

    private val _sessionState = MutableStateFlow<SessionState>(SessionState.Uninitialized)
    val sessionState: StateFlow<SessionState> = _sessionState.asStateFlow()

    internal fun setSessionStateForTesting(state: SessionState) {
        _sessionState.value = state
    }

    companion object {
        internal const val MAX_LISTENER_ATTEMPTS = 5
        internal const val INITIAL_BACKOFF_MS = 200L
        internal const val MAX_BACKOFF_MS = 1000L
    }

    internal var userDataListener: ListenerRegistration? = null
    internal var userDataListenerId: Int = -1
    private var userDataListenerCreatedAt: Long = 0
    internal var userDataRetryJob: Job? = null
    internal var activeUserDataUid: String? = null
    internal val activeUserDataListenerGeneration = AtomicInteger(0)

    internal var privateSettingsListener: ListenerRegistration? = null
    internal var privateSettingsRetryJob: Job? = null
    internal val activePrivateSettingsListenerGeneration = AtomicInteger(0)
    internal var authInitializationJob: Job? = null
    internal var activeAuthUid: String? = null
    private val listenerLock = Any()

    private val listenerIdGenerator = java.util.concurrent.atomic.AtomicInteger(0)

    private var lastToken: String? = null

    @set:androidx.annotation.VisibleForTesting
    var customOverrideUid: String? = null

    val currentUserId: String
        get() = customOverrideUid ?: firebaseAuth.currentUser?.uid ?: ""

    val currentAnonymousId: String
        get() = userData.value?.anonymousId ?: ""

    init {
        firebaseAuth.addAuthStateListener { auth ->
            val user = auth.currentUser
            ArtifactLogger.i(
                DiagnosticCategory.AUTH, 
                "AUTH_STATE_CHANGED", 
                mapOf("uid" to (user?.uid ?: "null"), "timestamp" to System.currentTimeMillis())
            )
            val previousUser = _currentUser.value
            _currentUser.value = user
            _isRestored.value = true
            if (user != null) {
                synchronized(listenerLock) {
                    val isNewUser = previousUser?.uid != user.uid || activeAuthUid != user.uid
                    if (isNewUser) {
                        _userData.value = null
                        _remoteProfileState.value = RemoteProfileState.Loading(user.uid)
                        cleanupListeners()
                    } else if (_userData.value != null && _userData.value?.id != user.uid) {
                        _userData.value = null
                        _remoteProfileState.value = RemoteProfileState.Loading(user.uid)
                    }

                    if (!isNewUser && (authInitializationJob?.isActive == true || (activeAuthUid == user.uid && (privateSettingsListener != null || userDataListener != null)))) {
                        ArtifactLogger.d(
                            DiagnosticCategory.AUTH,
                            "AUTH_STATE_CHANGED_DUPLICATE_CALLBACK_IGNORED",
                            mapOf("uid" to user.uid)
                        )
                        return@addAuthStateListener
                    }

                    activeAuthUid = user.uid
                    authInitializationJob?.cancel()
                    val targetUid = user.uid
                    authInitializationJob = repositoryScope.launch {
                        // 1. Validate Firebase UID & Check whether logout is in progress
                        if (targetUid.isBlank()) {
                            ArtifactLogger.w(DiagnosticCategory.AUTH, "AUTH_STATE_CHANGED_IGNORED_BLANK_UID")
                            return@launch
                        }

                        val isLoggingOut = try {
                            userSessionManager?.isLoggingOut?.first() ?: false
                        } catch (e: CancellationException) {
                            throw e
                        } catch (_: Exception) {
                            false
                        }
                        if (isLoggingOut) {
                            ArtifactLogger.w(DiagnosticCategory.AUTH, "AUTH_STATE_CHANGED_IGNORED_LOGGING_OUT")
                            return@launch
                        }

                        val coordinator = databaseAccessCoordinator?.get()
                        val currentActiveUser = coordinator?.getActiveUserId()
                        val currentActiveToken = coordinator?.getActiveSessionToken()
                        val storedSessionId = try {
                            userSessionManager?.localSessionId?.first()
                        } catch (e: CancellationException) {
                            throw e
                        } catch (_: Exception) {
                            null
                        }

                        if (currentActiveUser == null || currentActiveUser == "ANONYMOUS" || currentActiveUser != targetUid) {
                            val sessionId = storedSessionId ?: java.util.UUID.randomUUID().toString()

                            // Check again before expensive preload
                            val isStillLoggingOut = try {
                                userSessionManager?.isLoggingOut?.first() ?: false
                            } catch (e: CancellationException) {
                                throw e
                            } catch (_: Exception) {
                                false
                            }
                            if (isStillLoggingOut) {
                                ArtifactLogger.w(DiagnosticCategory.AUTH, "AUTH_PRELOAD_ABORTED_LOGOUT_IN_PROGRESS")
                                return@launch
                            }

                            // 2. Preload database encryption & verify readiness
                            val encManager = databaseEncryptionManager
                            if (encManager != null) {
                                val preloadResult = encManager.preload()
                                startupCoordinator.recordPreloadResult(preloadResult)
                                when (preloadResult) {
                                    is PreloadResult.RecoveryRequired,
                                    is PreloadResult.UnwrappedDatabaseRestored -> {
                                        ArtifactLogger.w(
                                            DiagnosticCategory.AUTH,
                                            "AUTH_PRELOAD_RECOVERY_REQUIRED_ABORTING_SESSION_OPEN",
                                            mapOf("result" to preloadResult.javaClass.simpleName)
                                        )
                                        return@launch
                                    }
                                    is PreloadResult.FatalFailure -> {
                                        ArtifactLogger.e(
                                            DiagnosticCategory.AUTH,
                                            "AUTH_PRELOAD_FATAL_FAILURE_ABORTING_SESSION_OPEN",
                                            throwable = preloadResult.throwable
                                        )
                                        return@launch
                                    }
                                    is PreloadResult.Success,
                                    is PreloadResult.InitialSetup -> {
                                        // Preload successful - safe to continue
                                    }
                                }

                                // 3. Verify session ownership and active logout state before unlock
                                val isLogoutDuringPreload = try {
                                    userSessionManager?.isLoggingOut?.first() ?: false
                                } catch (e: CancellationException) {
                                    throw e
                                } catch (_: Exception) {
                                    false
                                }
                                if (isLogoutDuringPreload) {
                                    ArtifactLogger.w(DiagnosticCategory.AUTH, "AUTH_UNLOCK_ABORTED_LOGOUT_IN_PROGRESS")
                                    return@launch
                                }

                                val isIdentityStillActive = synchronized(listenerLock) {
                                    firebaseAuth.currentUser?.uid == targetUid && activeAuthUid == targetUid
                                }
                                if (!isIdentityStillActive) {
                                    ArtifactLogger.w(DiagnosticCategory.AUTH, "AUTH_UNLOCK_ABORTED_STALE_IDENTITY")
                                    return@launch
                                }

                                // 4. Unlock encryption and verify
                                encManager.unlockForSession()
                                if (encManager.isLocked()) {
                                    ArtifactLogger.e(DiagnosticCategory.AUTH, "AUTH_ENCRYPTION_UNLOCK_FAILED_STILL_LOCKED")
                                    return@launch
                                }
                            }

                            // 5. Open DatabaseAccessCoordinator session
                            val sessionOpened = coordinator?.openSession(sessionId, targetUid) ?: false
                            if (!sessionOpened) {
                                ArtifactLogger.w(
                                    DiagnosticCategory.AUTH,
                                    "AUTH_SESSION_OPEN_REJECTED_ABORTING_INITIALIZATION"
                                )
                                // Roll back encryption if this job still owns the active identity
                                val isStillOwner = synchronized(listenerLock) {
                                    activeAuthUid == targetUid
                                }
                                if (isStillOwner && encManager != null) {
                                    try {
                                        encManager.clear()
                                    } catch (_: Exception) {}
                                }
                                return@launch
                            }

                            // 6. Restore required StartupCoordinator readiness
                            startupCoordinator.emitReadiness(StartupComponent.DATABASE)
                            startupCoordinator.emitReadiness(StartupComponent.CORE)

                            userSessionManager?.syncFromRemote(User(id = targetUid, anonymousId = targetUid, anonymousName = "User_${targetUid.take(4)}"))
                        } else if (!storedSessionId.isNullOrEmpty() && currentActiveToken != null && currentActiveToken != storedSessionId) {
                            coordinator?.promoteSessionToken(
                                expectedUserId = targetUid,
                                currentProvisionalToken = currentActiveToken,
                                newAuthoritativeToken = storedSessionId
                            )
                        }

                        var coreReady = false
                        while (true) {
                            try {
                                startupCoordinator.awaitComponent(StartupComponent.CORE)
                                coreReady = true
                                break
                            } catch (e: Exception) {
                                if (e is CancellationException) throw e
                                val terminalErr = startupCoordinator.terminalError.value
                                val isExpectedTerminalError = terminalErr != null ||
                                    e is StartupSessionAdmissionException ||
                                    e is StartupTimeoutException

                                if (isExpectedTerminalError) {
                                    ArtifactLogger.w(
                                        DiagnosticCategory.AUTH,
                                        "AUTH_WAIT_FOR_CORE_FAILED",
                                        mapOf("terminalError" to (terminalErr?.message ?: e.message ?: "null")),
                                        e
                                    )
                                    if (startupCoordinator.terminalError.value != null) {
                                        startupCoordinator.terminalError.first { it == null }
                                    }
                                } else {
                                    ArtifactLogger.e(
                                        DiagnosticCategory.AUTH,
                                        "AUTH_WAIT_FOR_CORE_UNEXPECTED_FAILURE",
                                        mapOf("error" to (e.message ?: "null")),
                                        e
                                    )
                                    break
                                }
                            }
                        }

                        if (!coreReady) {
                            ArtifactLogger.w(DiagnosticCategory.AUTH, "AUTH_INITIALIZATION_ABORTED_CORE_NOT_READY")
                            return@launch
                        }

                        synchronized(listenerLock) {
                            if (firebaseAuth.currentUser?.uid != targetUid || activeAuthUid != targetUid) {
                                ArtifactLogger.w(DiagnosticCategory.AUTH, "AUTH_LISTENERS_ABORTED_STALE_IDENTITY")
                                return@launch
                            }
                        }

                        clearPendingFirstDeviceClaimForDifferentUser(targetUid)
                        ArtifactLogger.d(DiagnosticCategory.AUTH, "AUTH_LISTENERS_STARTED")
                        observePrivateSettings(targetUid)
                    }
                }
            } else {
                synchronized(listenerLock) {
                    authInitializationJob?.cancel()
                    authInitializationJob = null
                    activeAuthUid = null
                    cleanupListeners()
                    _userData.value = null
                    _privateSettings.value = null
                    _sessionState.value = SessionState.NoActiveSession
                }
                val signedOutUid = previousUser?.uid
                repositoryScope.launch {
                    if (signedOutUid != null) {
                        clearPendingFirstDeviceClaim(signedOutUid)
                    } else if (firebaseAuth.currentUser == null) {
                        clearPendingFirstDeviceClaim(null)
                    }
                }
            }
        }

        firebaseAuth.addIdTokenListener(
            object : FirebaseAuth.IdTokenListener {
            override fun onIdTokenChanged(auth: FirebaseAuth) {
                val user = auth.currentUser
                user?.getIdToken(false)?.addOnSuccessListener { result ->
                    val token = result.token
                    val tokenChanged = token != lastToken
                    lastToken = token

                    ArtifactLogger.i(
                        DiagnosticCategory.AUTH,
                        "ID_TOKEN_METADATA",
                        mapOf(
                            "uid" to (user.uid),
                            "authTime" to result.authTimestamp,
                            "issuedAt" to result.issuedAtTimestamp,
                            "expiration" to result.expirationTimestamp,
                            "signInProvider" to (result.signInProvider ?: "unknown"),
                            "tokenChanged" to tokenChanged,
                            "timestamp" to System.currentTimeMillis()
                        )
                    )
                } ?: run {
                    ArtifactLogger.i(DiagnosticCategory.AUTH, "ID_TOKEN_NULL", mapOf("timestamp" to System.currentTimeMillis()))
                }
            }
        })
    }

    internal fun observeUserData(userId: String, attempt: Int = 1) {
        val listenerGen: Int
        val id = listenerIdGenerator.incrementAndGet()
        val createdAt = System.currentTimeMillis()

        synchronized(listenerLock) {
            userDataRetryJob?.cancel()
            userDataRetryJob = null

            if (firebaseAuth.currentUser?.uid != userId || _sessionState.value is SessionState.Revoked) {
                ArtifactLogger.w(DiagnosticCategory.AUTH, "USER_DATA_LISTEN_ABORTED_USER_MISMATCH")
                return
            }

            // Immediately invalidate Account A's in-memory userData if switching to Account B
            if (_userData.value != null && _userData.value?.id != userId) {
                _userData.value = null
            }

            if (attempt == 1) {
                _remoteProfileState.value = RemoteProfileState.Loading(userId)
                if (_userData.value?.id != userId) {
                    _userData.value = null
                }
            }

            activeUserDataUid = userId
            listenerGen = activeUserDataListenerGeneration.incrementAndGet()
        }

        ArtifactLogger.i(
            DiagnosticCategory.AUTH,
            "LISTENER_CREATED",
            mapOf(
                "listenerId" to id,
                "path" to "users/$userId",
                "attempt" to attempt,
                "generation" to listenerGen,
                "createdAt" to createdAt,
                "timestamp" to System.currentTimeMillis()
            )
        )

        firebaseAuth.currentUser?.getIdToken(false)

        val registration = firestore.collection("users").document(userId)
            .addSnapshotListener(MetadataChanges.INCLUDE) { snapshot, error ->
                synchronized(listenerLock) {
                    if (listenerGen != activeUserDataListenerGeneration.get() ||
                        firebaseAuth.currentUser?.uid != userId ||
                        _sessionState.value is SessionState.Revoked) {
                        ArtifactLogger.w(
                            DiagnosticCategory.AUTH,
                            "USER_DATA_CALLBACK_STALE_IGNORED",
                            mapOf(
                                "capturedGen" to listenerGen,
                                "activeGen" to activeUserDataListenerGeneration.get(),
                                "capturedUid" to userId,
                                "currentUid" to (firebaseAuth.currentUser?.uid ?: "null")
                            )
                        )
                        return@addSnapshotListener
                    }

                    if (error != null) {
                        ArtifactLogger.e(
                            DiagnosticCategory.AUTH,
                            "SNAPSHOT_CALLBACK_ERROR",
                            mapOf(
                                "listenerId" to id,
                                "path" to "users/$userId",
                                "code" to error.code.name,
                                "message" to (error.message ?: ""),
                                "cause" to (error.cause?.toString() ?: "null"),
                                "attempt" to attempt,
                                "timestamp" to System.currentTimeMillis()
                            ),
                            error
                        )

                        userDataListener?.remove()
                        userDataListener = null

                        _remoteProfileState.value = RemoteProfileState.Unavailable(userId, error)
                        // Preserve same-account in-memory profile during transient errors
                        if (firebaseAuth.currentUser?.uid != userId || _userData.value?.id != userId) {
                            _userData.value = null
                        }

                        val isRetryable = when (error.code) {
                            FirebaseFirestoreException.Code.PERMISSION_DENIED,
                            FirebaseFirestoreException.Code.UNAUTHENTICATED,
                            FirebaseFirestoreException.Code.UNAVAILABLE,
                            FirebaseFirestoreException.Code.DEADLINE_EXCEEDED -> true
                            else -> false
                        }

                        if (isRetryable && attempt < MAX_LISTENER_ATTEMPTS) {
                            val calculatedBackoff = INITIAL_BACKOFF_MS * (1 shl (attempt - 1))
                            val backoffMs = calculatedBackoff.coerceAtMost(MAX_BACKOFF_MS)
                            ArtifactLogger.w(
                                DiagnosticCategory.AUTH,
                                "USER_DATA_RETRYABLE_ERROR_SCHEDULING_RETRY",
                                mapOf("path" to "users/$userId", "code" to error.code.name, "attempt" to attempt, "backoffMs" to backoffMs)
                            )
                            userDataRetryJob?.cancel()
                            userDataRetryJob = repositoryScope.launch {
                                delay(backoffMs.milliseconds)
                                val shouldRetry = synchronized(listenerLock) {
                                    listenerGen == activeUserDataListenerGeneration.get() &&
                                        firebaseAuth.currentUser?.uid == userId &&
                                        _sessionState.value !is SessionState.Revoked
                                }
                                if (shouldRetry) {
                                    observeUserData(userId, attempt + 1)
                                } else {
                                    ArtifactLogger.w(
                                        DiagnosticCategory.AUTH,
                                        "USER_DATA_RETRY_STALE_IGNORED",
                                        mapOf(
                                            "capturedGen" to listenerGen,
                                            "activeGen" to activeUserDataListenerGeneration.get(),
                                            "capturedUid" to userId,
                                            "currentUid" to (firebaseAuth.currentUser?.uid ?: "null")
                                        )
                                    )
                                }
                            }
                        } else {
                            ArtifactLogger.e(
                                DiagnosticCategory.AUTH,
                                if (isRetryable) "USER_DATA_RETRY_EXHAUSTED" else "USER_DATA_NON_RETRYABLE_ERROR",
                                mapOf("path" to "users/$userId", "code" to error.code.name, "attempt" to attempt)
                            )
                        }
                        return@addSnapshotListener
                    }

                    if (snapshot == null) {
                        _remoteProfileState.value = RemoteProfileState.Unavailable(userId, Exception("Snapshot is null"))
                        if (firebaseAuth.currentUser?.uid != userId || _userData.value?.id != userId) {
                            _userData.value = null
                        }
                        return@addSnapshotListener
                    }

                    val isFromCache = snapshot.metadata.isFromCache

                    ArtifactLogger.i(
                        DiagnosticCategory.AUTH,
                        "SNAPSHOT_CALLBACK_SUCCESS",
                        mapOf(
                            "listenerId" to id,
                            "path" to "users/$userId",
                            "exists" to snapshot.exists(),
                            "fromCache" to isFromCache,
                            "hasPendingWrites" to snapshot.metadata.hasPendingWrites(),
                            "timestamp" to System.currentTimeMillis()
                        )
                    )

                    if (!snapshot.exists()) {
                        if (!isFromCache) {
                            _remoteProfileState.value = RemoteProfileState.NotFound(userId)
                            _userData.value = null
                        } else {
                            ArtifactLogger.d(DiagnosticCategory.AUTH, "USER_DATA_CACHE_MISS_WAITING_SERVER")
                        }
                        return@addSnapshotListener
                    }

                    val deserializedUser: User? = try {
                        snapshot.toObject(User::class.java)?.copy(id = snapshot.id)
                    } catch (e: Exception) {
                        ArtifactLogger.e(DiagnosticCategory.AUTH, "USER_DATA_DESERIALIZATION_FAILED", mapOf("uid" to userId), e)
                        null
                    }

                    if (deserializedUser == null) {
                        val cause = Exception("Failed to deserialize User model or document data is empty")
                        _remoteProfileState.value = RemoteProfileState.Unreadable(userId, cause)
                        _userData.value = null
                        return@addSnapshotListener
                    }

                    // Missing or blank required persona anchor (anonymousId) -> Unreadable
                    if (deserializedUser.anonymousId.isBlank()) {
                        val cause = Exception("Malformed User model: missing required persona anchor (anonymousId)")
                        _remoteProfileState.value = RemoteProfileState.Unreadable(userId, cause)
                        _userData.value = null
                        return@addSnapshotListener
                    }

                    // Valid document with blank anonymousName or incomplete Sigil config remains Exists/CachedAvailable
                    if (firebaseAuth.currentUser?.uid == userId && deserializedUser.id == userId) {
                        _userData.value = deserializedUser
                        if (isFromCache) {
                            _remoteProfileState.value = RemoteProfileState.CachedAvailable(userId, deserializedUser)
                        } else {
                            _remoteProfileState.value = RemoteProfileState.Exists(userId, deserializedUser)
                        }
                    }
                }
            }

        synchronized(listenerLock) {
            if (listenerGen == activeUserDataListenerGeneration.get() &&
                firebaseAuth.currentUser?.uid == userId &&
                _sessionState.value !is SessionState.Revoked) {

                userDataListener?.let { oldListener ->
                    val lifetime = System.currentTimeMillis() - userDataListenerCreatedAt
                    ArtifactLogger.i(
                        DiagnosticCategory.AUTH,
                        "LISTENER_REMOVED",
                        mapOf(
                            "path" to "users/$userId",
                            "listenerId" to userDataListenerId,
                            "lifetimeMs" to lifetime,
                            "reason" to "REPLACEMENT"
                        )
                    )
                    oldListener.remove()
                    ArtifactLogger.i(DiagnosticCategory.AUTH, "LISTENER_TERMINATED", mapOf("path" to "users/$userId"))
                }

                userDataListener = registration
                userDataListenerId = id
                userDataListenerCreatedAt = createdAt

                ArtifactLogger.i(
                    DiagnosticCategory.AUTH,
                    "LISTENER_INSTALLED",
                    mapOf(
                        "listenerId" to id,
                        "path" to "users/$userId",
                        "attempt" to attempt,
                        "generation" to listenerGen,
                        "createdAt" to createdAt,
                        "timestamp" to System.currentTimeMillis()
                    )
                )
            } else {
                ArtifactLogger.w(
                    DiagnosticCategory.AUTH,
                    "LISTENER_REGISTRATION_SUPERSEDED_REMOVED",
                    mapOf(
                        "capturedGen" to listenerGen,
                        "activeGen" to activeUserDataListenerGeneration.get(),
                        "capturedUid" to userId,
                        "currentUid" to (firebaseAuth.currentUser?.uid ?: "null")
                    )
                )
                registration.remove()
            }
        }
    }

    internal fun observePrivateSettings(userId: String, attempt: Int = 1) {
        val listenerGen: Int
        synchronized(listenerLock) {
            privateSettingsRetryJob?.cancel()
            privateSettingsRetryJob = null

            if (firebaseAuth.currentUser?.uid != userId) {
                ArtifactLogger.w(DiagnosticCategory.AUTH, "PRIVATE_SETTINGS_LISTEN_ABORTED_USER_MISMATCH")
                return
            }

            listenerGen = activePrivateSettingsListenerGeneration.incrementAndGet()
            _privateSettings.value = null
            _sessionState.value = SessionState.PendingServerVerification
        }

        firebaseAuth.currentUser?.getIdToken(false)

        // Guard per-listener generation so repeated snapshots never trigger an automatic retry loop
        val recoveryAttemptedForListener = AtomicBoolean(false)

        val registration = firestore.collection("users").document(userId)
            .collection("private").document("settings")
            .addSnapshotListener(MetadataChanges.INCLUDE) { snapshot, error ->
                synchronized(listenerLock) {
                    if (listenerGen != activePrivateSettingsListenerGeneration.get() ||
                        firebaseAuth.currentUser?.uid != userId) {
                        return@addSnapshotListener
                    }

                    if (error != null) {
                        ArtifactLogger.e(
                            DiagnosticCategory.AUTH,
                            "PRIVATE_SETTINGS_CALLBACK_ERROR",
                            mapOf(
                                "path" to "users/$userId/private/settings",
                                "code" to error.code.name,
                                "message" to (error.message ?: ""),
                                "attempt" to attempt,
                                "timestamp" to System.currentTimeMillis()
                            ),
                            error
                        )

                        privateSettingsListener?.remove()
                        privateSettingsListener = null

                        if (error.code == FirebaseFirestoreException.Code.PERMISSION_DENIED ||
                            error.code == FirebaseFirestoreException.Code.UNAUTHENTICATED) {
                            if (attempt < MAX_LISTENER_ATTEMPTS) {
                                val calculatedBackoff = INITIAL_BACKOFF_MS * (1 shl (attempt - 1))
                                val backoffMs = calculatedBackoff.coerceAtMost(MAX_BACKOFF_MS)
                                ArtifactLogger.w(
                                    DiagnosticCategory.AUTH,
                                    "PRIVATE_SETTINGS_PERMISSION_DENIED_RETRYING",
                                    mapOf("path" to "users/$userId/private/settings", "attempt" to attempt, "backoffMs" to backoffMs)
                                )
                                privateSettingsRetryJob?.cancel()
                                privateSettingsRetryJob = repositoryScope.launch {
                                    delay(backoffMs.milliseconds)
                                    val shouldRetry = synchronized(listenerLock) {
                                        listenerGen == activePrivateSettingsListenerGeneration.get() &&
                                            firebaseAuth.currentUser?.uid == userId &&
                                            (_sessionState.value is SessionState.PendingServerVerification || _sessionState.value is SessionState.Active)
                                    }
                                    if (shouldRetry) {
                                        observePrivateSettings(userId, attempt + 1)
                                    }
                                }
                            } else {
                                _sessionState.value = SessionState.Unavailable(error)
                                ArtifactLogger.e(
                                    DiagnosticCategory.AUTH,
                                    "PRIVATE_SETTINGS_PERMISSION_DENIED_PERSISTENT",
                                    mapOf("path" to "users/$userId/private/settings", "attempt" to attempt)
                                )
                            }
                        } else {
                            _sessionState.value = SessionState.Unavailable(error)
                        }
                        return@addSnapshotListener
                    }

                    if (snapshot == null || snapshot.metadata.isFromCache) {
                        if (snapshot?.metadata?.isFromCache == true) {
                            ArtifactLogger.w(DiagnosticCategory.AUTH, "PRIVATE_SETTINGS_SNAPSHOT_FROM_CACHE_IGNORED")
                        }
                        return@addSnapshotListener
                    }

                    ArtifactLogger.i(
                        DiagnosticCategory.AUTH,
                        "PRIVATE_SETTINGS_CALLBACK_SUCCESS",
                        mapOf(
                            "path" to "users/$userId/private/settings",
                            "exists" to snapshot.exists(),
                            "timestamp" to System.currentTimeMillis()
                        )
                    )

                    val settings = if (snapshot.exists()) snapshot.toObject(UserPrivateSettings::class.java) else null
                    _privateSettings.value = settings

                    val serverActiveSessionId = settings?.activeSessionId
                    val activeDeviceName = settings?.activeDeviceName ?: "Unknown Device"

                    repositoryScope.launch {
                        val isStaleBeforeWork = synchronized(listenerLock) {
                            listenerGen != activePrivateSettingsListenerGeneration.get() ||
                                firebaseAuth.currentUser?.uid != userId
                        }
                        if (isStaleBeforeWork) return@launch

                        val localSessionId = userSessionManager?.localSessionId?.first() ?: ""
                        var tokenVerified = false
                        if (serverActiveSessionId == localSessionId && localSessionId.isNotEmpty()) {
                            tokenVerified = verifyActiveSessionTokenClaim(localSessionId)
                            if (!tokenVerified) {
                                val refreshRes = refreshSession()
                                if (refreshRes.isSuccess) {
                                    tokenVerified = verifyActiveSessionTokenClaim(localSessionId)
                                }
                            }
                        }

                        val isDeviceBoundRecovery = if (localSessionId.isEmpty() && !serverActiveSessionId.isNullOrEmpty()) {
                            val refreshedTokenClaim = try {
                                firebaseAuth.currentUser?.getIdToken(false)?.await()?.claims?.get("activeSessionId") as? String
                            } catch (_: Exception) { null }
                            refreshedTokenClaim == serverActiveSessionId &&
                                verifyDeviceBindingOwnership(userId, settings?.activeDeviceKeyId)
                        } else {
                            false
                        }

                        val pendingClaim = if (!serverActiveSessionId.isNullOrEmpty() && localSessionId.isEmpty()) {
                            getPendingFirstDeviceClaim(userId)
                        } else {
                            null
                        }

                        var shouldStartUserData = false
                        var shouldStopUserData = false
                        var shouldClearPendingClaimUid: String? = null
                        var shouldAttemptRecovery: Pair<String, String?>? = null

                        synchronized(listenerLock) {
                            if (listenerGen != activePrivateSettingsListenerGeneration.get() ||
                                firebaseAuth.currentUser?.uid != userId) {
                                return@synchronized
                            }

                            when (_sessionState.value) {
                                is SessionState.PendingServerVerification,
                                is SessionState.Unavailable -> {
                                    if (!snapshot.exists() || serverActiveSessionId.isNullOrEmpty()) {
                                        _sessionState.value = SessionState.NoActiveSession
                                    } else if ((serverActiveSessionId == localSessionId && tokenVerified) || isDeviceBoundRecovery) {
                                        _sessionState.value = SessionState.Active
                                        shouldStartUserData = true
                                        shouldClearPendingClaimUid = userId
                                        repositoryScope.launch { synchronizeSessionToken(serverActiveSessionId) }
                                    } else if (serverActiveSessionId == localSessionId) {
                                        _sessionState.value = SessionState.PendingServerVerification
                                    } else if (localSessionId.isEmpty() && pendingClaim != null) {
                                        if (recoveryAttemptedForListener.compareAndSet(false, true)) {
                                            shouldAttemptRecovery = pendingClaim
                                        }
                                    } else {
                                        _sessionState.value = SessionState.SessionExistsOnOtherDevice(activeDeviceName)
                                    }
                                }
                                is SessionState.Active -> {
                                    if (!snapshot.exists() || serverActiveSessionId.isNullOrEmpty()) {
                                        _sessionState.value = SessionState.NoActiveSession
                                        shouldStopUserData = true
                                    } else if (serverActiveSessionId != localSessionId && !isDeviceBoundRecovery) {
                                        ArtifactLogger.w(
                                            DiagnosticCategory.AUTH,
                                            "SESSION_REVOCATION_DETECTED",
                                            mapOf("serverSession" to (serverActiveSessionId ?: ""), "localSession" to localSessionId)
                                        )
                                        _sessionState.value = SessionState.Revoked
                                        shouldStopUserData = true
                                    } else if (isDeviceBoundRecovery) {
                                        repositoryScope.launch { synchronizeSessionToken(serverActiveSessionId) }
                                    }
                                }
                                else -> {
                                    // Maintain current terminal state
                                }
                            }
                        }

                        if (shouldClearPendingClaimUid != null) {
                            clearPendingFirstDeviceClaim(shouldClearPendingClaimUid)
                        }
                        if (shouldStartUserData) {
                            ensureUserDataObserved(userId)
                        } else if (shouldStopUserData) {
                            stopUserDataObservation()
                        } else {
                            val recovery = shouldAttemptRecovery
                            if (recovery != null) {
                                val (correlationId, storedDeviceName) = recovery
                                val recoveryDeviceName = storedDeviceName ?: defaultDeviceName()
                                val recoveryResult = claimFirstDeviceInternal(
                                    deviceName = recoveryDeviceName,
                                    clientCorrelationId = correlationId,
                                    expectedUid = userId,
                                    expectedListenerGen = listenerGen
                                )
                                if (recoveryResult.isFailure) {
                                    val err = recoveryResult.exceptionOrNull()
                                        ?: Exception("First-device claim recovery failed")
                                    synchronized(listenerLock) {
                                        if (listenerGen == activePrivateSettingsListenerGeneration.get() &&
                                            firebaseAuth.currentUser?.uid == userId &&
                                            _sessionState.value is SessionState.PendingServerVerification) {
                                            _sessionState.value = SessionState.Unavailable(err)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

        synchronized(listenerLock) {
            if (listenerGen == activePrivateSettingsListenerGeneration.get() &&
                firebaseAuth.currentUser?.uid == userId) {

                privateSettingsListener?.let { oldListener ->
                    oldListener.remove()
                    ArtifactLogger.i(DiagnosticCategory.AUTH, "LISTENER_TERMINATED", mapOf("path" to "users/$userId/private/settings"))
                }
                privateSettingsListener = registration
            } else {
                ArtifactLogger.w(
                    DiagnosticCategory.AUTH,
                    "PRIVATE_SETTINGS_LISTENER_SUPERSEDED_REMOVED",
                    mapOf(
                        "capturedGen" to listenerGen,
                        "activeGen" to activePrivateSettingsListenerGeneration.get(),
                        "capturedUid" to userId,
                        "currentUid" to (firebaseAuth.currentUser?.uid ?: "null")
                    )
                )
                registration.remove()
            }
        }
    }

    internal suspend fun verifyActiveSessionTokenClaim(expectedSessionId: String): Boolean {
        if (expectedSessionId.isEmpty()) return false
        val user = firebaseAuth.currentUser ?: return false
        val tokenClaim = try {
            user.getIdToken(false).await().claims["activeSessionId"] as? String
        } catch (_: Exception) {
            null
        }
        return tokenClaim == expectedSessionId
    }

    internal suspend fun verifyDeviceBindingOwnership(targetUid: String, serverDeviceKeyId: String?): Boolean {
        if (targetUid.isBlank() || serverDeviceKeyId.isNullOrBlank()) return false
        if (!deviceSigner.hasKey()) return false
        return try {
            deviceSigner.getOrGenerateKeyPair()
            val publicKeyDer = deviceSigner.getPublicKeySpkiDer()
            val localDeviceKeyId = computeDeviceKeyId(publicKeyDer)
            if (localDeviceKeyId != serverDeviceKeyId) return false

            val timestamp = System.currentTimeMillis().toString()
            val nonce = UUID.randomUUID().toString()
            val tlvFields = CanonicalTlvEncoder.Fields(
                uid = targetUid,
                activeSessionId = "device_verify_probe",
                deviceKeyId = localDeviceKeyId,
                operationName = "VERIFY_DEVICE_BINDING",
                operationVersion = "v1",
                endpoint = "resolveSessionGate",
                timestamp = timestamp,
                nonce = nonce,
                payloadHash = null
            )
            val canonicalBytes = CanonicalTlvEncoder.encode(tlvFields)
            val signatureDerBytes = deviceSigner.signCanonicalTlv(canonicalBytes)
            signatureDerBytes.isNotEmpty()
        } catch (e: Exception) {
            ArtifactLogger.w(DiagnosticCategory.SECURITY, "DEVICE_BINDING_VERIFICATION_FAILED", throwable = e)
            false
        }
    }

    internal suspend fun synchronizeSessionToken(authoritativeSessionId: String): Boolean {
        if (authoritativeSessionId.isBlank()) return false
        val currentUid = firebaseAuth.currentUser?.uid ?: activeAuthUid ?: return false
        val coordinator = databaseAccessCoordinator?.get()
        val activeToken = coordinator?.getActiveSessionToken()

        userSessionManager?.setLocalSessionId(authoritativeSessionId)
        userSessionManager?.setLoggingOut(false)

        if (coordinator != null && activeToken != null && activeToken != authoritativeSessionId) {
            val activeUser = coordinator.getActiveUserId()
            if (activeUser == currentUid) {
                return coordinator.promoteSessionToken(
                    expectedUserId = currentUid,
                    currentProvisionalToken = activeToken,
                    newAuthoritativeToken = authoritativeSessionId
                )
            } else {
                ArtifactLogger.w(
                    DiagnosticCategory.SECURITY,
                    "SESSION_SYNC_REJECTED_USER_MISMATCH",
                    mapOf("activeUser" to (activeUser ?: ""), "currentUid" to currentUid)
                )
                return false
            }
        }
        return true
    }

    suspend fun awaitAuthoritativeSessionState(timeoutMs: Long = 10_000L): SessionState {
        val timeoutGen: Int
        val targetUserId: String?
        synchronized(listenerLock) {
            timeoutGen = activePrivateSettingsListenerGeneration.get()
            targetUserId = firebaseAuth.currentUser?.uid
        }

        // Fast-path: If network is unavailable, return immediately as SessionState.Unavailable rather than waiting 10 seconds for Firestore timeout
        val isOffline = context != null && !com.saurabh.artifact.util.NetworkUtils.isNetworkAvailable(context)
        if (isOffline) {
            val offlineState = SessionState.Unavailable(Exception("Network unavailable for authoritative session verification"))
            synchronized(listenerLock) {
                if (_sessionState.value is SessionState.PendingServerVerification || _sessionState.value is SessionState.Uninitialized) {
                    _sessionState.value = offlineState
                }
            }
            ArtifactLogger.i(
                DiagnosticCategory.AUTH,
                "AUTHORITATIVE_SESSION_STATE_OFFLINE_FAST_PATH",
                mapOf("userId" to (targetUserId ?: "null"))
            )
            return offlineState
        }

        val state = withTimeoutOrNull(timeoutMs.milliseconds) {
            _sessionState.first {
                it !is SessionState.Uninitialized && it !is SessionState.PendingServerVerification
            }
        }

        if (state != null) {
            return state
        }

        return synchronized(listenerLock) {
            if (timeoutGen == activePrivateSettingsListenerGeneration.get() &&
                firebaseAuth.currentUser?.uid == targetUserId &&
                _sessionState.value is SessionState.PendingServerVerification) {

                activePrivateSettingsListenerGeneration.incrementAndGet()
                privateSettingsListener?.remove()
                privateSettingsListener = null

                val timeoutState = SessionState.Unavailable(Exception("Authoritative session verification timed out"))
                _sessionState.value = timeoutState
                timeoutState
            } else {
                _sessionState.value
            }
        }
    }

    internal fun ensureUserDataObserved(userId: String) {
        if (userId.isBlank()) return
        val shouldStart = synchronized(listenerLock) {
            firebaseAuth.currentUser?.uid == userId &&
                _sessionState.value is SessionState.Active &&
                (userDataListener == null || activeUserDataUid != userId)
        }
        if (shouldStart) {
            observeUserData(userId, attempt = 1)
        }
    }

    internal fun stopUserDataObservation(reason: String = "SESSION_INVALIDATED") {
        synchronized(listenerLock) {
            userDataRetryJob?.cancel()
            userDataRetryJob = null

            if (userDataListener != null) {
                val lifetime = System.currentTimeMillis() - userDataListenerCreatedAt
                ArtifactLogger.i(
                    DiagnosticCategory.AUTH,
                    "LISTENER_REMOVED",
                    mapOf(
                        "path" to "userData",
                        "listenerId" to userDataListenerId,
                        "lifetimeMs" to lifetime,
                        "reason" to reason
                    )
                )
                userDataListener?.remove()
                ArtifactLogger.i(DiagnosticCategory.AUTH, "LISTENER_TERMINATED", mapOf("path" to "userData"))
            }
            userDataListener = null
            activeUserDataUid = null
            activeUserDataListenerGeneration.incrementAndGet()
            _remoteProfileState.value = null
            _userData.value = null
        }
    }

    private fun defaultDeviceName(): String {
        return Build.MODEL?.takeIf { it.isNotBlank() } ?: "Android Device"
    }

    private suspend fun getOrCreatePendingFirstDeviceClaimCorrelationId(uid: String, deviceName: String): String {
        val persisted = userSessionManager
            ?.getOrCreatePendingFirstDeviceClaimCorrelationId(uid, deviceName)
            ?.takeIf { it.isNotBlank() }
        if (persisted != null) {
            return persisted
        }
        return synchronized(pendingClaimFallbackLock) {
            val existing = pendingClaimFallback
            if (existing != null && existing.first == uid) {
                existing.second
            } else {
                val generated = UUID.randomUUID().toString()
                pendingClaimFallback = uid to generated
                generated
            }
        }
    }

    private suspend fun getPendingFirstDeviceClaim(uid: String): Pair<String, String?>? {
        val sessionManager = userSessionManager
        val persistedId = sessionManager
            ?.getPendingFirstDeviceClaimCorrelationId(uid)
            ?.takeIf { it.isNotBlank() }
        if (persistedId != null) {
            val persistedDeviceName = sessionManager
                .getPendingFirstDeviceClaimDeviceName(uid)
                ?.takeIf { it.isNotBlank() }
            return persistedId to persistedDeviceName
        }
        return synchronized(pendingClaimFallbackLock) {
            val existing = pendingClaimFallback
            if (existing != null && existing.first == uid) {
                existing.second to null
            } else {
                null
            }
        }
    }

    private suspend fun clearPendingFirstDeviceClaim(expectedUid: String? = null) {
        synchronized(pendingClaimFallbackLock) {
            if (expectedUid == null || pendingClaimFallback?.first == expectedUid) {
                pendingClaimFallback = null
            }
        }
        userSessionManager?.clearPendingFirstDeviceClaimCorrelationId(expectedUid)
    }

    private suspend fun clearPendingFirstDeviceClaimForDifferentUser(currentUid: String) {
        synchronized(pendingClaimFallbackLock) {
            if (pendingClaimFallback != null && pendingClaimFallback?.first != currentUid) {
                pendingClaimFallback = null
            }
        }
        userSessionManager?.clearPendingFirstDeviceClaimForDifferentUser(currentUid)
    }

    private suspend fun claimAndVerifyFirstDevice(
        user: FirebaseUser,
        deviceName: String
    ): SessionGateResult {
        val correlationId = getOrCreatePendingFirstDeviceClaimCorrelationId(user.uid, deviceName)
        val claimRes = claimFirstDeviceInternal(deviceName, correlationId)
        return if (claimRes.isSuccess) {
            when (val claimVal = claimRes.getOrNull()) {
                is ClaimResult.Success -> {
                    val localSessionId = userSessionManager?.localSessionId?.first() ?: ""
                    val tokenClaim = user.getIdToken(false).await().claims["activeSessionId"] as? String
                    if (tokenClaim == localSessionId && localSessionId.isNotEmpty()) {
                        ensureUserDataObserved(user.uid)
                        SessionGateResult.Approved
                    } else {
                        SessionGateResult.Failure(Exception("Token claim activeSessionId mismatch after claim"))
                    }
                }
                is ClaimResult.SessionExists -> {
                    SessionGateResult.Conflict(claimVal.activeDeviceName)
                }
                is ClaimResult.Failure -> {
                    SessionGateResult.Failure(claimVal.error)
                }
                null -> SessionGateResult.Failure(Exception("Unknown session claim result"))
            }
        } else {
            val err = claimRes.exceptionOrNull() ?: Exception("Failed to claim active session")
            SessionGateResult.Failure(err)
        }
    }

    suspend fun resolveSessionGate(deviceName: String): SessionGateResult = authMutex.withLock {
        val user = firebaseAuth.currentUser ?: return@withLock SessionGateResult.Failure(AppError.Unauthenticated())

        return@withLock try {
            val initialSessionState = _sessionState.value
            val session = awaitAuthoritativeSessionState()
            when (session) {
                is SessionState.Active -> {
                    val localSessionId = userSessionManager?.localSessionId?.first() ?: ""
                    var tokenResult = user.getIdToken(false).await()
                    var tokenClaim = tokenResult.claims["activeSessionId"] as? String

                    if (tokenClaim != localSessionId || tokenClaim.isNullOrEmpty()) {
                        val refreshResult = refreshSession()
                        if (refreshResult.isFailure) {
                            return@withLock SessionGateResult.Failure(
                                refreshResult.exceptionOrNull() ?: Exception("Token refresh failed")
                            )
                        }
                        tokenResult = user.getIdToken(false).await()
                        tokenClaim = tokenResult.claims["activeSessionId"] as? String
                    }

                    if (tokenClaim == localSessionId && localSessionId.isNotEmpty()) {
                        ensureUserDataObserved(user.uid)
                        SessionGateResult.Approved
                    } else if (localSessionId.isEmpty() && !tokenClaim.isNullOrEmpty()) {
                        val settingsRef = firestore.collection("users").document(user.uid)
                            .collection("private").document("settings")
                        val settingsSnap = runCatching { settingsRef.get(Source.SERVER).await() }.getOrNull()
                        val settings = settingsSnap?.toObject(UserPrivateSettings::class.java)
                        val serverActiveSessionId = settings?.activeSessionId
                        val serverDeviceKeyId = settings?.activeDeviceKeyId
                        val activeDeviceName = settings?.activeDeviceName ?: "Unknown Device"

                        if (tokenClaim == serverActiveSessionId &&
                            !serverActiveSessionId.isNullOrEmpty() &&
                            verifyDeviceBindingOwnership(user.uid, serverDeviceKeyId)
                        ) {
                            synchronizeSessionToken(serverActiveSessionId)
                            userSessionManager?.setActiveDeviceKeyInfo(serverDeviceKeyId, settings.activeDevicePublicKey)
                            clearPendingFirstDeviceClaim(user.uid)
                            _sessionState.value = SessionState.Active
                            ensureUserDataObserved(user.uid)
                            SessionGateResult.Approved
                        } else {
                            _sessionState.value = SessionState.SessionExistsOnOtherDevice(activeDeviceName)
                            SessionGateResult.Conflict(activeDeviceName)
                        }
                    } else {
                        SessionGateResult.Failure(Exception("Token claim activeSessionId mismatch"))
                    }
                }
                is SessionState.NoActiveSession -> {
                    claimAndVerifyFirstDevice(user, deviceName)
                }
                is SessionState.SessionExistsOnOtherDevice -> {
                    val localSessionId = userSessionManager?.localSessionId?.first() ?: ""
                    if (localSessionId.isEmpty()) {
                        val settingsRef = firestore.collection("users").document(user.uid)
                            .collection("private").document("settings")
                        val settingsSnap = runCatching { settingsRef.get(Source.SERVER).await() }.getOrNull()
                        val settings = settingsSnap?.toObject(UserPrivateSettings::class.java)
                        val serverActiveSessionId = settings?.activeSessionId
                        val serverDeviceKeyId = settings?.activeDeviceKeyId

                        if (!serverActiveSessionId.isNullOrEmpty()) {
                            val refreshedResult = runCatching { user.getIdToken(true).await() }.getOrNull()
                            val tokenClaim = refreshedResult?.claims?.get("activeSessionId") as? String
                            if (tokenClaim == serverActiveSessionId && verifyDeviceBindingOwnership(user.uid, serverDeviceKeyId)) {
                                synchronizeSessionToken(serverActiveSessionId)
                                userSessionManager?.setActiveDeviceKeyInfo(serverDeviceKeyId, settings.activeDevicePublicKey)
                                clearPendingFirstDeviceClaim(user.uid)
                                _sessionState.value = SessionState.Active
                                ensureUserDataObserved(user.uid)
                                return@withLock SessionGateResult.Approved
                            }
                        }
                    }
                    SessionGateResult.Conflict(session.deviceName)
                }
                is SessionState.Revoked -> {
                    stopUserDataObservation("SESSION_REVOKED")
                    SessionGateResult.Failure(AppError.Unauthenticated("Session revoked"))
                }
                is SessionState.TokenRefreshFailed -> {
                    val refreshResult = refreshSession()
                    if (refreshResult.isFailure) {
                        val cause = refreshResult.exceptionOrNull() ?: Exception("Token refresh failed")
                        _sessionState.value = SessionState.TokenRefreshFailed(cause)
                        return@withLock SessionGateResult.Failure(cause)
                    }

                    val settingsRef = firestore.collection("users").document(user.uid)
                        .collection("private").document("settings")
                    val settingsSnap = try {
                        settingsRef.get(Source.SERVER).await()
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        val err = if (e is FirebaseFirestoreException) e else AppError.from(e)
                        _sessionState.value = SessionState.TokenRefreshFailed(err)
                        return@withLock SessionGateResult.Failure(err)
                    }

                    val settings = if (settingsSnap.exists()) settingsSnap.toObject(UserPrivateSettings::class.java) else null
                    _privateSettings.value = settings

                    val serverActiveSessionId = settings?.activeSessionId
                    val activeDeviceName = settings?.activeDeviceName ?: "Unknown Device"
                    val localSessionId = userSessionManager?.localSessionId?.first() ?: ""

                    if (!settingsSnap.exists() || serverActiveSessionId.isNullOrEmpty()) {
                        _sessionState.value = SessionState.NoActiveSession
                        return@withLock claimAndVerifyFirstDevice(user, deviceName)
                    }

                    if (localSessionId.isEmpty() && getPendingFirstDeviceClaim(user.uid) != null) {
                        return@withLock claimAndVerifyFirstDevice(user, deviceName)
                    }

                    if (serverActiveSessionId != localSessionId || localSessionId.isEmpty()) {
                        if (localSessionId.isEmpty() && !serverActiveSessionId.isNullOrEmpty()) {
                            val refreshedResult = runCatching { user.getIdToken(true).await() }.getOrNull()
                            val refreshedClaim = refreshedResult?.claims?.get("activeSessionId") as? String
                            val serverDeviceKeyId = settings?.activeDeviceKeyId

                            if (refreshedClaim == serverActiveSessionId && verifyDeviceBindingOwnership(user.uid, serverDeviceKeyId)) {
                                synchronizeSessionToken(serverActiveSessionId)
                                userSessionManager?.setActiveDeviceKeyInfo(serverDeviceKeyId, settings.activeDevicePublicKey)
                                clearPendingFirstDeviceClaim(user.uid)
                                _sessionState.value = SessionState.Active
                                ensureUserDataObserved(user.uid)
                                return@withLock SessionGateResult.Approved
                            }
                        }
                        _sessionState.value = SessionState.SessionExistsOnOtherDevice(activeDeviceName)
                        return@withLock SessionGateResult.Conflict(activeDeviceName)
                    }

                    val tokenResult = user.getIdToken(false).await()
                    val tokenClaim = tokenResult.claims["activeSessionId"] as? String
                    if (tokenClaim == serverActiveSessionId) {
                        synchronizeSessionToken(localSessionId)
                        clearPendingFirstDeviceClaim(user.uid)
                        _sessionState.value = SessionState.Active
                        ensureUserDataObserved(user.uid)
                        SessionGateResult.Approved
                    } else {
                        val mismatchErr = Exception("Token claim activeSessionId mismatch")
                        _sessionState.value = SessionState.TokenRefreshFailed(mismatchErr)
                        SessionGateResult.Failure(mismatchErr)
                    }
                }
                is SessionState.Unavailable -> {
                    if (initialSessionState is SessionState.Unavailable && getPendingFirstDeviceClaim(user.uid) != null) {
                        claimAndVerifyFirstDevice(user, deviceName)
                    } else {
                        SessionGateResult.Failure(session.cause)
                    }
                }
                is SessionState.Uninitialized,
                is SessionState.PendingServerVerification -> {
                    SessionGateResult.Failure(Exception("Unresolved session state"))
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            ArtifactLogger.e(DiagnosticCategory.AUTH, "RESOLVE_SESSION_GATE_FAILED", throwable = e)
            SessionGateResult.Failure(AppError.from(e))
        }
    }

    fun resetSessionVerification() {
        val uid = firebaseAuth.currentUser?.uid
        if (uid != null) {
            observePrivateSettings(uid)
        } else {
            synchronized(listenerLock) {
                privateSettingsListener?.remove()
                privateSettingsListener = null
                _sessionState.value = SessionState.Uninitialized
            }
        }
    }

    internal fun cleanupListeners() {
        synchronized(listenerLock) {
            authInitializationJob?.cancel()
            authInitializationJob = null
            activeAuthUid = null

            stopUserDataObservation("CLEANUP")

            privateSettingsRetryJob?.cancel()
            privateSettingsRetryJob = null

            if (privateSettingsListener != null) {
                privateSettingsListener?.remove()
                ArtifactLogger.i(DiagnosticCategory.AUTH, "LISTENER_TERMINATED", mapOf("path" to "privateSettings"))
            }
            privateSettingsListener = null
            activePrivateSettingsListenerGeneration.incrementAndGet()
            _privateSettings.value = null
        }
    }

    suspend fun signInWithGoogle(idToken: String): Result<FirebaseUser?> = authMutex.withLock {
        try {
            val credential = GoogleAuthProvider.getCredential(idToken, null)
            val result = firebaseAuth.signInWithCredential(credential).await()
            Result.success(result.user)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun reauthenticateWithGoogle(idToken: String): Result<Unit> = authMutex.withLock {
        val user = firebaseAuth.currentUser ?: return@withLock Result.failure(AppError.Unauthenticated())
        try {
            val credential = GoogleAuthProvider.getCredential(idToken, null)
            user.reauthenticate(credential).await()
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    /**
     * Refreshes the current user's session. For anonymous users, this can help
     * satisfy "recent login" requirements for destructive operations.
     */
    suspend fun refreshSession(): Result<Unit> {
        val user = firebaseAuth.currentUser ?: return Result.failure(AppError.Unauthenticated())
        return try {
            user.getIdToken(true).await()
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun deleteCurrentUser(): Result<Unit> = authMutex.withLock {
        val user = firebaseAuth.currentUser ?: return@withLock Result.failure(AppError.Unauthenticated())
        val deletingUid = user.uid
        try {
            // Do not call clearFcmToken() here: SettingsRepository.deleteUserAccount() already clears
            // the remote FCM token before creating deleted_users/{uid} and deleting activeSessionId.
            // Once deletion state is active, Firestore rules deny updating fcmToken on private/settings.
            user.delete().await()
            clearPendingFirstDeviceClaim(deletingUid)
            Result.success(Unit)
        } catch (_: com.google.firebase.auth.FirebaseAuthRecentLoginRequiredException) {
            Result.failure(AppError.ReauthenticationRequired())
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun signOut(): Result<Unit> = authMutex.withLock {
        val signingOutUid = firebaseAuth.currentUser?.uid
        try {
            // Phase 2: Clear FCM token before signing out
            // Dependency: Requires active firebaseAuth.currentUser
            clearFcmToken()

            // Clear credential state (sign out from Google via Credential Manager)
            credentialManager.clearCredentialState(ClearCredentialStateRequest())
            // Clear UID-scoped pending first-device claim state before signing out
            if (signingOutUid != null) {
                clearPendingFirstDeviceClaim(signingOutUid)
            } else {
                clearPendingFirstDeviceClaim(null)
            }
            // Sign out from Firebase
            firebaseAuth.signOut()
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    /**
     * Executes remote Firebase sign-out ONLY IF the currently active Firebase session
     * still belongs to the specified [targetUid] and session instance ID.
     * Serialized under [authMutex] to prevent sign-in/sign-out race conditions.
     */
    suspend fun signOutAuthorized(
        targetUid: String,
        sessionInstanceId: String,
        getLocalSessionId: suspend () -> String?
    ): Result<Unit> = authMutex.withLock {
        try {
            val currentUid = firebaseAuth.currentUser?.uid
            val currentSessionId = getLocalSessionId()

            val isUidMatch = currentUid != null && currentUid == targetUid
            val isSessionMatch = currentSessionId == null || currentSessionId == sessionInstanceId

            if (!isUidMatch || !isSessionMatch) {
                ArtifactLogger.i(
                    DiagnosticCategory.AUTH,
                    "SIGNOUT_AUTHORIZED_SKIPPED_SUPERSEDED",
                    mapOf("targetUid" to targetUid, "currentUid" to (currentUid ?: "null"))
                )
                return@withLock Result.success(Unit)
            }

            clearFcmToken()
            credentialManager.clearCredentialState(ClearCredentialStateRequest())

            val finalUid = firebaseAuth.currentUser?.uid
            val finalSessionId = getLocalSessionId()
            val finalUidMatch = finalUid != null && finalUid == targetUid
            val finalSessionMatch = finalSessionId == null || finalSessionId == sessionInstanceId

            if (!finalUidMatch || !finalSessionMatch) {
                ArtifactLogger.i(
                    DiagnosticCategory.AUTH,
                    "SIGNOUT_AUTHORIZED_SKIPPED_FINAL_CHECK",
                    mapOf("targetUid" to targetUid, "finalUid" to (finalUid ?: "null"))
                )
                return@withLock Result.success(Unit)
            }

            clearPendingFirstDeviceClaim(targetUid)
            firebaseAuth.signOut()
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    /**
     * Removes the FCM token from the user's private settings in Firestore and invalidates it locally.
     * This is called during sign-out to ensure the device no longer receives notifications for this user.
     *
     * IMPORTANT: This MUST execute before [firebaseAuth.signOut] because the user's UID
     * is required for the Firestore path.
     */
    internal suspend fun callCallable(functionName: String, data: Map<String, Any>): Map<*, *>? {
        val functions = firebaseFunctions ?: return null
        val callable = functions.getHttpsCallable(functionName)
        val result = callable.call(data as Any).await()
        return result.data as? Map<*, *>
    }

    internal fun computeDeviceKeyId(spkiDerBytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(spkiDerBytes)
        val hex = DeviceSigner.bytesToHex(digest)
        return "key_${hex.take(16)}"
    }

    suspend fun ensureDeviceKeyEnrolled(
        deviceName: String,
        forceReenroll: Boolean = false
    ): Result<Unit> = authMutex.withLock {
        if (firebaseAuth.currentUser == null) return@withLock Result.failure(AppError.Unauthenticated())
        try {
            deviceSigner.getOrGenerateKeyPair()
            val publicKeyDer = deviceSigner.getPublicKeySpkiDer()
            val publicKeyBase64 = deviceSigner.getPublicKeySpkiBase64()
            val deviceKeyId = computeDeviceKeyId(publicKeyDer)

            val data = hashMapOf<String, Any>(
                "deviceName" to deviceName,
                "deviceKeyId" to deviceKeyId,
                "devicePublicKey" to publicKeyBase64,
                "forceReenroll" to forceReenroll
            )

            val resultMap = callCallable("enrollDevice", data)
            val status = resultMap?.get("status") as? String
            val activeSessionId = resultMap?.get("activeSessionId") as? String

            if (status == "ENROLLED" && !activeSessionId.isNullOrEmpty()) {
                userSessionManager?.setActiveDeviceKeyInfo(deviceKeyId, publicKeyBase64)
                Result.success(Unit)
            } else {
                Result.failure(Exception("Enrollment failed: status=$status"))
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            ArtifactLogger.e(DiagnosticCategory.AUTH, "ENSURE_DEVICE_KEY_ENROLLED_FAILED", throwable = e)
            Result.failure(AppError.from(e))
        }
    }

    suspend fun claimFirstDevice(deviceName: String, clientCorrelationId: String? = null): Result<ClaimResult> = authMutex.withLock {
        claimFirstDeviceInternal(deviceName, clientCorrelationId)
    }

    internal suspend fun claimFirstDeviceInternal(
        deviceName: String,
        clientCorrelationId: String? = null,
        expectedUid: String? = null,
        expectedListenerGen: Int? = null
    ): Result<ClaimResult> {
        val initialUser = firebaseAuth.currentUser ?: return Result.failure(AppError.Unauthenticated())
        val targetUid = expectedUid ?: initialUser.uid
        if (initialUser.uid != targetUid) {
            return Result.failure(AppError.Unauthenticated())
        }

        return claimMutex.withLock {
            val activeUserBefore = firebaseAuth.currentUser
            if (activeUserBefore == null || activeUserBefore.uid != targetUid) {
                return@withLock Result.failure(AppError.Unauthenticated())
            }

            try {
                val resolvedCorrelationId = clientCorrelationId?.takeIf { it.isNotBlank() }
                    ?: getOrCreatePendingFirstDeviceClaimCorrelationId(targetUid, deviceName)

                val data = hashMapOf<String, Any>(
                    "deviceName" to deviceName,
                    "clientCorrelationId" to resolvedCorrelationId
                )
                val resultMap = callCallable("claimFirstDevice", data)

                val activeUserAfterCall = firebaseAuth.currentUser
                if (activeUserAfterCall == null || activeUserAfterCall.uid != targetUid) {
                    ArtifactLogger.w(
                        DiagnosticCategory.AUTH,
                        "CLAIM_FIRST_DEVICE_STALE_UID_IGNORED",
                        mapOf("expectedUid" to targetUid, "currentUid" to (activeUserAfterCall?.uid ?: "null"))
                    )
                    return@withLock Result.failure(AppError.Unauthenticated("Authenticated user changed during claim"))
                }

                val status = resultMap?.get("status") as? String
                val activeSessionId = resultMap?.get("activeSessionId") as? String
                val activeDeviceName = (resultMap?.get("activeDeviceName") as? String) ?: "Unknown Device"

                if (status == "CLAIM_SUCCESS" && !activeSessionId.isNullOrEmpty()) {
                    synchronizeSessionToken(activeSessionId)
                    val refreshResult = refreshSession()
                    val claimVerified = refreshResult.isSuccess && verifyActiveSessionTokenClaim(activeSessionId)

                    val activeUserAfterVerify = firebaseAuth.currentUser
                    if (activeUserAfterVerify == null || activeUserAfterVerify.uid != targetUid) {
                        ArtifactLogger.w(
                            DiagnosticCategory.AUTH,
                            "CLAIM_FIRST_DEVICE_STALE_UID_POST_VERIFY",
                            mapOf("expectedUid" to targetUid, "currentUid" to (activeUserAfterVerify?.uid ?: "null"))
                        )
                        return@withLock Result.failure(AppError.Unauthenticated("Authenticated user changed during claim verification"))
                    }

                    if (claimVerified) {
                        clearPendingFirstDeviceClaim(targetUid)
                        synchronized(listenerLock) {
                            if (firebaseAuth.currentUser?.uid == targetUid) {
                                _sessionState.value = SessionState.Active
                            }
                        }
                        ensureUserDataObserved(targetUid)
                        Result.success(ClaimResult.Success)
                    } else {
                        val cause = refreshResult.exceptionOrNull() ?: Exception("Token refresh or claim verification failed")
                        synchronized(listenerLock) {
                            if (firebaseAuth.currentUser?.uid == targetUid &&
                                (expectedListenerGen == null || expectedListenerGen == activePrivateSettingsListenerGeneration.get())) {
                                _sessionState.value = SessionState.TokenRefreshFailed(cause)
                            }
                        }
                        Result.failure(cause)
                    }
                } else if (status == "SESSION_EXISTS") {
                    clearPendingFirstDeviceClaim(targetUid)
                    synchronized(listenerLock) {
                        if (firebaseAuth.currentUser?.uid == targetUid &&
                            (expectedListenerGen == null || expectedListenerGen == activePrivateSettingsListenerGeneration.get())) {
                            _sessionState.value = SessionState.SessionExistsOnOtherDevice(activeDeviceName)
                        }
                    }
                    Result.success(ClaimResult.SessionExists(activeDeviceName))
                } else {
                    Result.failure(Exception("Unknown claim status: $status"))
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                ArtifactLogger.e(DiagnosticCategory.AUTH, "CLAIM_FIRST_DEVICE_FAILED", throwable = e)
                Result.failure(AppError.from(e))
            }
        }
    }

    suspend fun enrollDevice(
        deviceName: String,
        forceReenroll: Boolean = false
    ): Result<EnrollResult> = authMutex.withLock {
        if (firebaseAuth.currentUser == null) return Result.failure(AppError.Unauthenticated())
        return try {
            deviceSigner.getOrGenerateKeyPair()
            val publicKeyDer = deviceSigner.getPublicKeySpkiDer()
            val publicKeyBase64 = deviceSigner.getPublicKeySpkiBase64()
            val deviceKeyId = computeDeviceKeyId(publicKeyDer)

            val data = hashMapOf<String, Any>(
                "deviceName" to deviceName,
                "deviceKeyId" to deviceKeyId,
                "devicePublicKey" to publicKeyBase64,
                "forceReenroll" to forceReenroll
            )
            val resultMap = callCallable("enrollDevice", data)
            val status = resultMap?.get("status") as? String
            val activeSessionId = resultMap?.get("activeSessionId") as? String

            if (status == "ENROLLED" && !activeSessionId.isNullOrEmpty()) {
                userSessionManager?.setActiveDeviceKeyInfo(deviceKeyId, publicKeyBase64)
                synchronizeSessionToken(activeSessionId)
                val refreshResult = refreshSession()
                if (refreshResult.isSuccess && verifyActiveSessionTokenClaim(activeSessionId)) {
                    _sessionState.value = SessionState.Active
                    firebaseAuth.currentUser?.uid?.let { ensureUserDataObserved(it) }
                    Result.success(EnrollResult.Success)
                } else {
                    val cause = refreshResult.exceptionOrNull() ?: Exception("Token refresh or claim verification failed")
                    _sessionState.value = SessionState.TokenRefreshFailed(cause)
                    Result.failure(cause)
                }
            } else {
                Result.failure(Exception("Enrollment failed: status=$status"))
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            ArtifactLogger.e(DiagnosticCategory.AUTH, "ENROLL_DEVICE_FAILED", throwable = e)
            Result.failure(AppError.from(e))
        }
    }

    suspend fun transferActiveSession(
        deviceName: String,
        clientCorrelationId: String
    ): Result<TransferResult> = authMutex.withLock {
        val currentUser = firebaseAuth.currentUser ?: return@withLock Result.failure(AppError.Unauthenticated())
        val targetUid = currentUser.uid
        try {
            val keyPair = deviceSigner.getOrGenerateKeyPair()
            val publicKeyDer = deviceSigner.getPublicKeySpkiDer()
            val publicKeyBase64 = deviceSigner.getPublicKeySpkiBase64()
            val deviceKeyId = computeDeviceKeyId(publicKeyDer)

            var serverActiveSessionId = _privateSettings.value?.activeSessionId
            if (serverActiveSessionId.isNullOrEmpty()) {
                val settingsRef = firestore.collection("users").document(targetUid)
                    .collection("private").document("settings")
                val settingsSnap = try {
                    settingsRef.get(Source.SERVER).await()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    null
                }
                serverActiveSessionId = settingsSnap?.getString("activeSessionId")
            }

            if (serverActiveSessionId.isNullOrEmpty()) {
                return@withLock Result.failure(Exception("No active session found for transfer."))
            }

            val timestamp = System.currentTimeMillis().toString()
            val nonce = UUID.randomUUID().toString()

            val tlvFields = CanonicalTlvEncoder.Fields(
                uid = targetUid,
                activeSessionId = serverActiveSessionId,
                deviceKeyId = deviceKeyId,
                operationName = "TRANSFER_ACTIVE_SESSION",
                operationVersion = "v1",
                endpoint = "transferActiveSession",
                timestamp = timestamp,
                nonce = nonce,
                payloadHash = null
            )

            val canonicalBytes = CanonicalTlvEncoder.encode(tlvFields)
            val signatureDerBytes = deviceSigner.signCanonicalTlv(canonicalBytes)
            val signatureBase64 = Base64.encodeToString(signatureDerBytes, Base64.NO_WRAP)

            val signatureMetadata = hashMapOf<String, Any?>(
                "deviceKeyId" to deviceKeyId,
                "timestamp" to timestamp,
                "nonce" to nonce,
                "payloadHash" to null
            )

            val data = hashMapOf<String, Any?>(
                "deviceName" to deviceName,
                "clientCorrelationId" to clientCorrelationId,
                "deviceKeyId" to deviceKeyId,
                "devicePublicKey" to publicKeyBase64,
                "signature" to signatureBase64,
                "signatureMetadata" to signatureMetadata
            )

            @Suppress("UNCHECKED_CAST")
            val resultMap = callCallable("transferActiveSession", data as Map<String, Any>)
            val status = resultMap?.get("status") as? String
            val activeSessionId = resultMap?.get("activeSessionId") as? String

            if (status == "TRANSFER_SUCCESS" && !activeSessionId.isNullOrEmpty()) {
                userSessionManager?.setActiveDeviceKeyInfo(deviceKeyId, publicKeyBase64)
                synchronizeSessionToken(activeSessionId)
                val refreshResult = refreshSession()
                if (refreshResult.isSuccess && verifyActiveSessionTokenClaim(activeSessionId)) {
                    if (firebaseAuth.currentUser?.uid == targetUid) {
                        clearPendingFirstDeviceClaim(targetUid)
                        _sessionState.value = SessionState.Active
                        ensureUserDataObserved(targetUid)
                    }
                    Result.success(TransferResult.Success)
                } else {
                    val cause = refreshResult.exceptionOrNull() ?: Exception("Token refresh or claim verification failed")
                    _sessionState.value = SessionState.TokenRefreshFailed(cause)
                    Result.failure(cause)
                }
            } else {
                Result.failure(Exception("Transfer failed: status=$status"))
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            ArtifactLogger.e(DiagnosticCategory.AUTH, "TRANSFER_ACTIVE_SESSION_FAILED", throwable = e)
            Result.failure(AppError.from(e))
        }
    }

    suspend fun recoverActiveSession(
        deviceName: String,
        clientCorrelationId: String
    ): Result<RecoveryResult> = authMutex.withLock {
        val currentUser = firebaseAuth.currentUser ?: return@withLock Result.failure(AppError.Unauthenticated())
        try {
            val data = hashMapOf<String, Any>(
                "deviceName" to deviceName,
                "clientCorrelationId" to clientCorrelationId
            )

            val resultMap = callCallable("recoverActiveSession", data)
            val status = resultMap?.get("status") as? String
            val activeSessionId = resultMap?.get("activeSessionId") as? String
            val recoveryFreezeUntil = (resultMap?.get("recoveryFreezeUntil") as? Number)?.toLong() ?: (System.currentTimeMillis() + 86400000L)

            if (status == "RECOVERY_SUCCESS" && !activeSessionId.isNullOrEmpty()) {
                synchronizeSessionToken(activeSessionId)
                userSessionManager?.setRecoveryFreezeUntil(recoveryFreezeUntil)
                val refreshResult = refreshSession()
                if (refreshResult.isSuccess && verifyActiveSessionTokenClaim(activeSessionId)) {
                    _sessionState.value = SessionState.Active
                    currentUser.uid.let { ensureUserDataObserved(it) }
                    Result.success(RecoveryResult.Success(recoveryFreezeUntil))
                } else {
                    val cause = refreshResult.exceptionOrNull() ?: Exception("Token refresh or claim verification failed")
                    _sessionState.value = SessionState.TokenRefreshFailed(cause)
                    Result.failure(cause)
                }
            } else {
                Result.failure(Exception("Recovery failed: status=$status"))
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            ArtifactLogger.e(DiagnosticCategory.AUTH, "RECOVER_ACTIVE_SESSION_FAILED", throwable = e)
            Result.failure(AppError.from(e))
        }
    }

    suspend fun clearFcmToken() {
        val uid = firebaseAuth.currentUser?.uid ?: return
        try {
            withTimeoutOrNull(2000.milliseconds) {
                coroutineScope {
                    val fcmJob = launch {
                        runCatching {
                            FirebaseMessaging.getInstance().deleteToken().await()
                        }.onFailure { e ->
                            if (e !is CancellationException) {
                                ArtifactLogger.e(DiagnosticCategory.AUTH, "FCM_TOKEN_DELETE_FAILED", throwable = e)
                            }
                        }
                    }

                    val firestoreJob = launch {
                        runCatching {
                            firestore.collection("users").document(uid)
                                .collection("private").document("settings")
                                .update("fcmToken", FieldValue.delete())
                                .await()
                        }.onFailure { e ->
                            if (e !is CancellationException) {
                                ArtifactLogger.e(DiagnosticCategory.AUTH, "FIRESTORE_FCM_TOKEN_CLEAR_FAILED", throwable = e)
                            }
                        }
                    }

                    joinAll(fcmJob, firestoreJob)
                }
            } ?: run {
                ArtifactLogger.w(DiagnosticCategory.AUTH, "FCM_TOKEN_CLEAR_TIMEOUT")
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            ArtifactLogger.e(DiagnosticCategory.AUTH, "FCM_TOKEN_CLEAR_FAILED", throwable = e)
        }
    }

    /**
     * Deletes only the local Firebase Messaging registration token without writing to Firestore.
     * Used during account-deletion recovery when the remote deletion tombstone already exists
     * and Firestore settings updates are blocked by security rules.
     */
    suspend fun clearLocalFcmToken() {
        try {
            withTimeoutOrNull(2000L) {
                runCatching {
                    FirebaseMessaging.getInstance().deleteToken().await()
                }.onFailure { e ->
                    if (e !is CancellationException) {
                        ArtifactLogger.e(DiagnosticCategory.AUTH, "FCM_TOKEN_DELETE_FAILED", throwable = e)
                    }
                }
            } ?: run {
                ArtifactLogger.w(DiagnosticCategory.AUTH, "FCM_LOCAL_TOKEN_CLEAR_TIMEOUT")
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            ArtifactLogger.e(DiagnosticCategory.AUTH, "FCM_LOCAL_TOKEN_CLEAR_FAILED", throwable = e)
        }
    }

    @Suppress("NewApi")
    private fun base64Encode(bytes: ByteArray): String {
        return try {
            java.util.Base64.getEncoder().encodeToString(bytes)
        } catch (e: Throwable) {
            android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
        }
    }

}
