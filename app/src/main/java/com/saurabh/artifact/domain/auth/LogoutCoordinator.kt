package com.saurabh.artifact.domain.auth

import android.content.Context
import android.content.Intent
import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import androidx.work.WorkManager
import com.google.firebase.auth.FirebaseUser
import com.saurabh.artifact.audio.MediaCache
import com.saurabh.artifact.audio.MediaPreCacher
import com.saurabh.artifact.audio.PlaybackCoordinator
import com.saurabh.artifact.audio.PlaybackService
import com.saurabh.artifact.audio.PlaybackSettingsDataStore
import com.saurabh.artifact.audio.RecordingSessionManager
import com.saurabh.artifact.audio.UploadService
import com.saurabh.artifact.data.local.AppDatabase
import com.saurabh.artifact.data.local.AppDatabaseHolder
import com.saurabh.artifact.data.local.UserSessionManager
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.diagnostics.SessionManager
import com.saurabh.artifact.repository.AuthRepository
import com.saurabh.artifact.repository.PromptRepository
import com.saurabh.artifact.repository.SettingsRepository
import com.saurabh.artifact.security.BackupEncryptionManager
import com.saurabh.artifact.security.DatabaseEncryptionManager
import com.saurabh.artifact.security.ExportService
import com.saurabh.artifact.service.PersonalizationEngine
import com.saurabh.artifact.util.NotificationHelper
import com.saurabh.artifact.util.OnboardingManager
import com.saurabh.artifact.util.StorageManager
import dagger.Lazy
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.guava.await
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.time.Duration.Companion.milliseconds
import javax.inject.Inject
import javax.inject.Singleton

@OptIn(UnstableApi::class)
@Singleton
class LogoutCoordinator @Inject constructor(
    @ApplicationContext private val context: Context,
    private val authRepository: AuthRepository,
    private val settingsRepository: SettingsRepository,
    private val sessionManager: UserSessionManager,
    private val playbackCoordinator: PlaybackCoordinator,
    private val playbackSettingsDataStore: PlaybackSettingsDataStore,
    private val recordingSessionManager: RecordingSessionManager,
    private val workManager: WorkManager,
    private val databaseHolder: Lazy<AppDatabaseHolder>,
    private val storageManager: StorageManager,
    private val backupEncryptionManager: BackupEncryptionManager,
    private val onboardingManager: OnboardingManager,
    private val databaseEncryptionManager: DatabaseEncryptionManager,
    private val personalizationEngine: Lazy<PersonalizationEngine>,
    private val promptRepository: Lazy<PromptRepository>,
    private val diagnosticLogger: DiagnosticLogger,
    private val diagnosticSessionManager: SessionManager? = null,
    private val promptSyncRepository: Lazy<com.saurabh.artifact.repository.PromptSyncRepository>? = null,
    private val startupCoordinator: Lazy<com.saurabh.artifact.startup.StartupCoordinator>? = null,
    private val databaseAccessCoordinator: Lazy<com.saurabh.artifact.security.DatabaseAccessCoordinator>? = null,
    private val sessionScopeManager: Lazy<com.saurabh.artifact.security.SessionScopeManager>? = null
) {
    // Dispatchers can be overridden for testing
    var ioDispatcher: CoroutineDispatcher = Dispatchers.IO
    var mainDispatcher: CoroutineDispatcher = Dispatchers.Main

    private val stateMutex = Mutex()
    private val cleanupExecutionMutex = Mutex()

    @Volatile
    private var isDatabaseClosedByCleanup = false

    private data class CleanupScopeKey(
        val eventKey: CleanupEventKey,
        val isAccountDeletion: Boolean,
        val isRecoverableError: Boolean = false
    )

    private data class AccountDeletionRegistration(
        val completion: CompletableDeferred<Unit> = CompletableDeferred(),
        var depth: Int = 1,
        var authDeleted: Boolean = false,
        var cleanupCompleted: Boolean = false
    )

    private val activeAccountDeletions = mutableMapOf<String, AccountDeletionRegistration>()
    private val incompletePostAuthDeletions = mutableSetOf<String>()
    private val activeOperations = mutableMapOf<CleanupScopeKey, Deferred<CleanupResult>>()
    private val activePhaseEOperations = mutableMapOf<CleanupEventKey, Deferred<Result<Unit>>>()

    private class BoundedLruMap<K, V>(private val maxSize: Int = 10) :
        LinkedHashMap<K, V>(maxSize, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<K, V>?): Boolean {
            return size > maxSize
        }
    }

    private val localCompletionRecords = BoundedLruMap<CleanupScopeKey, CleanupResult>(10)
    private val completionRecords = BoundedLruMap<CleanupEventKey, CleanupCompletionRecord>(10)

    suspend fun createEventKey(targetUid: String? = null, sessionInstanceId: String? = null): CleanupEventKey {
        val uid = targetUid
            ?: (authRepository.currentUser.value as? FirebaseUser)?.uid
            ?: authRepository.currentUserId
        
        val sessionId = sessionInstanceId
            ?: try {
                withTimeoutOrNull(200.milliseconds) { sessionManager.localSessionId.first() }
            } catch (_: Exception) {
                null
            }
            ?: "UNKNOWN"

        return CleanupEventKey(targetUid = uid, sessionInstanceId = sessionId)
    }

    /**
     * Executes the comprehensive logout sequence.
     * Hardens the application by establishing session boundary, stopping active services,
     * executing authorized Firebase remote sign-out, and completing local teardown in background.
     */
    suspend fun executeLogout(key: CleanupEventKey? = null): Result<CleanupResult> {
        val eventKey = key ?: createEventKey()
        val confirmTime = System.currentTimeMillis()
        diagnosticLogger.info(
            DiagnosticCategory.AUTH,
            "LOGOUT_CONFIRMED",
            mapOf("targetUid" to eventKey.targetUid, "sessionInstanceId" to eventKey.sessionInstanceId, "timestamp" to confirmTime)
        )

        return try {
            // STEP 1: Session Boundary Closure
            try {
                sessionManager.setLoggingOut(true)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                diagnosticLogger.warn(DiagnosticCategory.AUTH, "LOGOUT_FLAG_SET_FAILED", throwable = e)
            }

            val effectiveToken = if (eventKey.sessionInstanceId == "UNKNOWN" || eventKey.sessionInstanceId.isBlank()) {
                databaseAccessCoordinator?.get()?.getActiveSessionToken() ?: eventKey.sessionInstanceId
            } else {
                eventKey.sessionInstanceId
            }

            val shutdownInitiated = databaseAccessCoordinator?.get()?.beginShutdown(effectiveToken) ?: true
            if (!shutdownInitiated) {
                throw IllegalStateException("Database shutdown rejected: beginShutdown failed due to session token mismatch")
            }

            try {
                startupCoordinator?.get()?.reset()
                diagnosticLogger.info(DiagnosticCategory.AUTH, "LOGOUT_REVOKE_READINESS_SUCCESS")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                diagnosticLogger.warn(DiagnosticCategory.AUTH, "LOGOUT_REVOKE_READINESS_FAILED", throwable = e)
            }

            val boundaryClosedTime = System.currentTimeMillis()
            diagnosticLogger.info(
                DiagnosticCategory.AUTH,
                "LOGOUT_SESSION_BOUNDARY_CLOSED",
                mapOf("durationMs" to (boundaryClosedTime - confirmTime))
            )

            // STEP 2: Stop Active Services
            stopActiveServicesPhaseA()
            val servicesStoppedTime = System.currentTimeMillis()
            diagnosticLogger.info(
                DiagnosticCategory.AUTH,
                "LOGOUT_SERVICES_STOPPED",
                mapOf("durationMs" to (servicesStoppedTime - boundaryClosedTime))
            )

            // STEP 3: Authorized Firebase Sign-out
            val phaseEResult = executePhaseE(eventKey)
            val firebaseSignOutTime = System.currentTimeMillis()
            diagnosticLogger.info(
                DiagnosticCategory.AUTH,
                "LOGOUT_FIREBASE_SIGNOUT_COMPLETED",
                mapOf("durationMs" to (firebaseSignOutTime - servicesStoppedTime))
            )

            if (phaseEResult.isFailure) {
                diagnosticLogger.warn(
                    DiagnosticCategory.AUTH,
                    "LOGOUT_PHASE_E_FAILED",
                    mapOf("targetUid" to eventKey.targetUid)
                )
            }

            // STEP 5: Launch remaining local teardown independently in background
            val bgStartedTime = System.currentTimeMillis()
            diagnosticLogger.info(
                DiagnosticCategory.AUTH,
                "LOGOUT_BACKGROUND_CLEANUP_STARTED",
                mapOf("timestamp" to bgStartedTime)
            )

            val bgScope = CoroutineScope(ioDispatcher + SupervisorJob())
            bgScope.launch {
                try {
                    performFullCleanup(eventKey)
                    val bgCompletedTime = System.currentTimeMillis()
                    diagnosticLogger.info(
                        DiagnosticCategory.AUTH,
                        "LOGOUT_BACKGROUND_CLEANUP_COMPLETED",
                        mapOf("durationMs" to (bgCompletedTime - bgStartedTime))
                    )
                } catch (e: Exception) {
                    diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_BACKGROUND_CLEANUP_FAILED", throwable = e)
                }
            }

            Result.success(CleanupResult(status = CleanupStatus.COMPLETED))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_FATAL_ERROR", throwable = e)
            Result.failure(e)
        }
    }

    /**
     * Invalidates any completion records for a specific [CleanupEventKey].
     * Ensures that new sessions are never suppressed by stale completion records.
     */
    suspend fun invalidateCompletionRecord(key: CleanupEventKey) {
        if (!key.isKnown) return
        stateMutex.withLock {
            val logoutScope = CleanupScopeKey(eventKey = key, isAccountDeletion = false)
            val deletionScope = CleanupScopeKey(eventKey = key, isAccountDeletion = true)
            localCompletionRecords.remove(logoutScope)
            localCompletionRecords.remove(deletionScope)
            completionRecords.remove(key)
        }
    }

    suspend fun invalidateSessionCompletion(targetUid: String, sessionInstanceId: String) {
        val key = CleanupEventKey(targetUid = targetUid, sessionInstanceId = sessionInstanceId)
        invalidateCompletionRecord(key)
    }

    private suspend fun stopActiveServicesPhaseA() {
        // 4a. Stop active data export
        try {
            context.stopService(Intent(context, ExportService::class.java))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_STOP_EXPORT_FAILED", throwable = e)
        }

        // 4b. Stop active recording
        try {
            withContext(mainDispatcher) {
                if (recordingSessionManager.isRecordingActive()) {
                    diagnosticLogger.info(DiagnosticCategory.AUTH, "LOGOUT_STOP_RECORDING")
                    recordingSessionManager.cancelSession()
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_STOP_RECORDING_FAILED", throwable = e)
        }

        // 4c. Release playback and pre-cache resources
        try {
            withContext(mainDispatcher) {
                playbackCoordinator.release()
                MediaPreCacher.cancelAll()
                context.stopService(Intent(context, PlaybackService::class.java))
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_STOP_PLAYBACK_FAILED", throwable = e)
        }

        // 4d. Stop background upload service
        try {
            context.stopService(Intent(context, UploadService::class.java))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_STOP_UPLOAD_FAILED", throwable = e)
        }

        // 4e. Cancel user-scoped background workers
        try {
            withTimeoutOrNull(1000) {
                workManager.cancelAllWorkByTag(SessionConstants.TAG_USER_SESSION_WORK).result.await()
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_STOP_WORKERS_FAILED", throwable = e)
        }

        // 4f. Cancel notifications
        try {
            NotificationHelper.cancelAllNotifications(context)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_STOP_NOTIFICATIONS_FAILED", throwable = e)
        }

        // 4g. Release Media Cache handles
        try {
            MediaCache.release()
            diagnosticLogger.info(DiagnosticCategory.AUTH, "LOGOUT_RELEASE_CACHE_SUCCESS")
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_RELEASE_CACHE_FAILED", throwable = e)
        }
    }

    /**
     * Clears local user data and stops active media for ordinary logout (preserving drafts and
     * offline account-scoped records).
     * Executed in deterministic phases: Phase A (Stop), Phase B (Clear State), Phase C (Database), Phase D (Finalize).
     * Deduplicated using immutable CleanupEventKey.
     */
    suspend fun performFullCleanup(key: CleanupEventKey? = null): CleanupResult {
        return performScopedCleanup(key = key, isAccountDeletion = false, isRecoverableError = false)
    }

    /**
     * Dedicated local cleanup for recoverable authentication/registration failures
     * (e.g. STARTUP_SESSION_INVALID_RECOVERING).
     * Clears cached identity state while preserving LOCAL_SESSION_ID and device key info
     * for the same user, preventing indiscriminate session wiping on transient errors.
     */
    suspend fun performRecoverableErrorCleanup(key: CleanupEventKey? = null): CleanupResult {
        return performScopedCleanup(key = key, isAccountDeletion = false, isRecoverableError = true)
    }

    /**
     * Dedicated local cleanup for permanent account deletion and interrupted account-deletion recovery.
     * Purges all account-scoped Room tables (including drafts, pending interactions, dead-letter interactions,
     * engagement records, consumed prompts, displayed notifications, and pending qualified plays), deletes
     * local draft/waveform/transcript/frozen-audio/legacy draft files, and clears user-scoped DataStores,
     * BlockStore, prompt hydration state, and recovery wrappers while preserving app-wide configuration.
     */
    suspend fun performAccountDeletionCleanup(key: CleanupEventKey? = null): CleanupResult {
        return performScopedCleanup(key = key, isAccountDeletion = true, isRecoverableError = false)
    }

    /**
     * Registers explicit in-process permanent account-deletion ownership for [targetUid].
     * Supports reentrant nesting (e.g. recoverAccountDeletion -> deleteUserAccountInternal).
     * Must be invoked before any operation that can trigger authentication-boundary or session invalidation cleanup.
     */
    suspend fun beginAccountDeletion(targetUid: String) {
        if (targetUid.isBlank() || targetUid == "UNKNOWN") return
        val isInitialRegistration = stateMutex.withLock {
            incompletePostAuthDeletions.remove(targetUid)
            val existing = activeAccountDeletions[targetUid]
            if (existing != null) {
                existing.depth += 1
                false
            } else {
                activeAccountDeletions[targetUid] = AccountDeletionRegistration()
                true
            }
        }
        if (isInitialRegistration) {
            diagnosticLogger.info(
                DiagnosticCategory.AUTH,
                "ACCOUNT_DELETION_OWNERSHIP_BEGIN",
                mapOf("targetUid" to targetUid)
            )
        }
    }

    /**
     * Marks that Firebase Auth deletion succeeded during the active in-process deletion for [targetUid].
     * Used solely to distinguish post-Auth local cleanup failures from pre-Auth deletion failures
     * without treating the durable DataStore marker as proof of active deletion.
     */
    suspend fun markAccountDeletionAuthDeleted(targetUid: String) {
        if (targetUid.isBlank() || targetUid == "UNKNOWN") return
        stateMutex.withLock {
            activeAccountDeletions[targetUid]?.authDeleted = true
        }
    }

    /**
     * Marks that post-Auth local cleanup and durable marker clearing succeeded for [targetUid].
     */
    suspend fun markAccountDeletionCleanupCompleted(targetUid: String) {
        if (targetUid.isBlank() || targetUid == "UNKNOWN") return
        stateMutex.withLock {
            activeAccountDeletions[targetUid]?.cleanupCompleted = true
            incompletePostAuthDeletions.remove(targetUid)
        }
    }

    /**
     * Returns true if an in-process deletion for [targetUid] deleted Firebase Auth but ended
     * before completing local cleanup. Strictly in-memory; never consults DataStore.
     */
    suspend fun hasIncompletePostAuthDeletion(targetUid: String): Boolean {
        if (targetUid.isBlank() || targetUid == "UNKNOWN") return false
        return stateMutex.withLock {
            incompletePostAuthDeletions.contains(targetUid)
        }
    }

    /**
     * Releases in-process permanent account-deletion ownership for [targetUid] using [NonCancellable]
     * completion signalling so coroutine cancellation cannot abandon waiting observers.
     */
    suspend fun endAccountDeletion(targetUid: String) {
        if (targetUid.isBlank() || targetUid == "UNKNOWN") return
        withContext(NonCancellable + Dispatchers.Unconfined) {
            var completed = false
            stateMutex.withLock {
                val existing = activeAccountDeletions[targetUid] ?: return@withLock
                existing.depth -= 1
                if (existing.depth <= 0) {
                    activeAccountDeletions.remove(targetUid)
                    if (existing.authDeleted && !existing.cleanupCompleted) {
                        incompletePostAuthDeletions.add(targetUid)
                    } else {
                        incompletePostAuthDeletions.remove(targetUid)
                    }
                    existing.completion.complete(Unit)
                    completed = true
                }
            }
            if (completed) {
                diagnosticLogger.info(
                    DiagnosticCategory.AUTH,
                    "ACCOUNT_DELETION_OWNERSHIP_END",
                    mapOf("targetUid" to targetUid)
                )
            }
        }
    }

    /**
     * Suspends if an active in-process permanent account deletion owns [targetUid] until that
     * deletion lifecycle finishes. Returns true if an active deletion was awaited, false otherwise.
     * Does not consult durable recovery markers (such as deletion_pending_uid).
     */
    suspend fun awaitAccountDeletionIfInProgress(targetUid: String): Boolean {
        if (targetUid.isBlank() || targetUid == "UNKNOWN") return false
        val deferred = stateMutex.withLock {
            activeAccountDeletions[targetUid]?.completion
        } ?: return false
        diagnosticLogger.info(
            DiagnosticCategory.AUTH,
            "ACCOUNT_DELETION_AWAIT_STARTED",
            mapOf("targetUid" to targetUid)
        )
        deferred.await()
        diagnosticLogger.info(
            DiagnosticCategory.AUTH,
            "ACCOUNT_DELETION_AWAIT_COMPLETED",
            mapOf("targetUid" to targetUid)
        )
        return true
    }

    private suspend fun performScopedCleanup(
        key: CleanupEventKey?,
        isAccountDeletion: Boolean,
        isRecoverableError: Boolean = false
    ): CleanupResult {
        val cleanupKey = key ?: createEventKey()
        val isKnown = cleanupKey.isKnown
        val scopeKey = CleanupScopeKey(
            eventKey = cleanupKey,
            isAccountDeletion = isAccountDeletion,
            isRecoverableError = isRecoverableError
        )

        if (isKnown) {
            val (existingResult, activeDeferred) = stateMutex.withLock {
                val cached = localCompletionRecords[scopeKey]
                if (cached != null) {
                    Pair(cached, null)
                } else {
                    val deferred = activeOperations[scopeKey]
                    Pair(null, deferred)
                }
            }

            if (existingResult != null) {
                diagnosticLogger.info(
                    DiagnosticCategory.AUTH,
                    if (isAccountDeletion) "ACCOUNT_DELETION_CLEANUP_CACHED" else "LOGOUT_CLEANUP_CACHED",
                    mapOf("targetUid" to cleanupKey.targetUid, "sessionInstanceId" to cleanupKey.sessionInstanceId)
                )
                return existingResult
            }

            if (activeDeferred != null) {
                diagnosticLogger.info(
                    DiagnosticCategory.AUTH,
                    if (isAccountDeletion) "ACCOUNT_DELETION_CLEANUP_JOINED" else "LOGOUT_CLEANUP_JOINED",
                    mapOf("targetUid" to cleanupKey.targetUid, "sessionInstanceId" to cleanupKey.sessionInstanceId)
                )
                val joinedResult = activeDeferred.await()
                if (isAccountDeletion || joinedResult.isFullySuccessful) {
                    return joinedResult
                }
            }
        }

        val deferred = CompletableDeferred<CleanupResult>()
        if (isKnown) {
            val (shouldExecute, existingCompleted, existingInFlight) = stateMutex.withLock {
                val cached = localCompletionRecords[scopeKey]
                if (cached != null) {
                    Triple(false, cached, null)
                } else {
                    val inFlight = activeOperations[scopeKey]
                    if (inFlight != null) {
                        Triple(false, null, inFlight)
                    } else {
                        activeOperations[scopeKey] = deferred
                        Triple(true, null, null)
                    }
                }
            }

            if (!shouldExecute) {
                if (existingCompleted != null) return existingCompleted
                if (existingInFlight != null) {
                    val joined = existingInFlight.await()
                    if (isAccountDeletion || joined.isFullySuccessful) {
                        return joined
                    }
                }
                return CleanupResult(status = CleanupStatus.COMPLETED)
            }
        }

        try {
            val result = cleanupExecutionMutex.withLock {
                val postLockCached = if (isKnown) {
                    stateMutex.withLock { localCompletionRecords[scopeKey] }
                } else null

                if (postLockCached != null) {
                    diagnosticLogger.info(
                        DiagnosticCategory.AUTH,
                        if (isAccountDeletion) "ACCOUNT_DELETION_CLEANUP_CACHED" else "LOGOUT_CLEANUP_CACHED",
                        mapOf("targetUid" to cleanupKey.targetUid, "sessionInstanceId" to cleanupKey.sessionInstanceId)
                    )
                    postLockCached
                } else {
                    val executed = runLocalCleanup(
                        cleanupKey,
                        isAccountDeletion = isAccountDeletion,
                        isRecoverableError = isRecoverableError
                    )
                    if (isKnown) {
                        stateMutex.withLock {
                            // Only cache fully successful local cleanups so partial failures can safely retry.
                            if (executed.isFullySuccessful) {
                                localCompletionRecords[scopeKey] = executed
                                if (isAccountDeletion) {
                                    activeAccountDeletions[cleanupKey.targetUid]?.cleanupCompleted = true
                                    incompletePostAuthDeletions.remove(cleanupKey.targetUid)
                                }
                            }
                            val record = completionRecords[cleanupKey] ?: CleanupCompletionRecord(
                                key = cleanupKey,
                                localCleanupCompleted = executed.isFullySuccessful,
                                remoteSignOutCompleted = false
                            )
                            completionRecords[cleanupKey] = record.copy(
                                localCleanupCompleted = record.localCleanupCompleted || executed.isFullySuccessful
                            )
                        }
                    }
                    executed
                }
            }
            deferred.complete(result)
            return result
        } catch (e: CancellationException) {
            deferred.completeExceptionally(e)
            throw e
        } catch (e: Exception) {
            deferred.completeExceptionally(e)
            throw e
        } finally {
            if (isKnown) {
                withContext(NonCancellable) {
                    stateMutex.withLock {
                        activeOperations.remove(scopeKey)
                        Unit
                    }
                }
            }
        }
    }

    suspend fun isRemoteSignOutEligible(key: CleanupEventKey): Boolean {
        val currentFirebaseUid = (authRepository.currentUser.value as? FirebaseUser)?.uid
            ?: authRepository.currentUserId.ifEmpty { null }
        val currentLocalSessionId = try {
            withTimeoutOrNull(200.milliseconds) { sessionManager.localSessionId.first() }
        } catch (_: Exception) {
            null
        }

        val isUidMatch = currentFirebaseUid != null && currentFirebaseUid == key.targetUid
        val isSessionMatch = currentLocalSessionId == null || currentLocalSessionId == key.sessionInstanceId

        return isUidMatch && isSessionMatch
    }

    private suspend fun executePhaseE(key: CleanupEventKey): Result<Unit> {
        val (isDone, activeDeferred) = stateMutex.withLock {
            val record = completionRecords[key]
            if (record?.remoteSignOutCompleted == true || record?.isRemoteSignOutSuperseded == true) {
                Pair(true, null)
            } else {
                val deferred = activePhaseEOperations[key]
                Pair(false, deferred)
            }
        }

        if (isDone) {
            val record = stateMutex.withLock { completionRecords[key] }
            if (record?.isRemoteSignOutSuperseded == true) {
                diagnosticLogger.info(
                    DiagnosticCategory.AUTH,
                    "LOGOUT_FIREBASE_SKIPPED_SUPERSEDED",
                    mapOf(
                        "targetUid" to key.targetUid,
                        "sessionInstanceId" to key.sessionInstanceId
                    )
                )
            }
            return Result.success(Unit)
        }

        if (activeDeferred != null) {
            return activeDeferred.await()
        }

        val deferred = CompletableDeferred<Result<Unit>>()
        val shouldExecute = stateMutex.withLock {
            val record = completionRecords[key]
            if (record?.remoteSignOutCompleted == true || record?.isRemoteSignOutSuperseded == true) {
                false
            } else if (activePhaseEOperations.containsKey(key)) {
                false
            } else {
                activePhaseEOperations[key] = deferred
                true
            }
        }

        if (!shouldExecute) {
            val inFlight = stateMutex.withLock { activePhaseEOperations[key] }
            return inFlight?.await() ?: Result.success(Unit)
        }

        try {
            if (!isRemoteSignOutEligible(key)) {
                diagnosticLogger.info(
                    DiagnosticCategory.AUTH,
                    "LOGOUT_FIREBASE_SKIPPED_SUPERSEDED",
                    mapOf(
                        "targetUid" to key.targetUid,
                        "currentUid" to (authRepository.currentUser.value?.uid ?: "null"),
                        "sessionInstanceId" to key.sessionInstanceId
                    )
                )
                stateMutex.withLock {
                    val record = completionRecords[key] ?: CleanupCompletionRecord(
                        key = key,
                        localCleanupCompleted = true,
                        remoteSignOutCompleted = false
                    )
                    completionRecords[key] = record.copy(isRemoteSignOutSuperseded = true)
                }
                try {
                    sessionManager.setLoggingOut(false)
                } catch (_: Exception) {}
                val res = Result.success(Unit)
                deferred.complete(res)
                return res
            }

            val result = authRepository.signOutAuthorized(
                targetUid = key.targetUid,
                sessionInstanceId = key.sessionInstanceId,
                getLocalSessionId = {
                    try {
                        withTimeoutOrNull(200.milliseconds) { sessionManager.localSessionId.first() }
                    } catch (_: Exception) {
                        null
                    }
                }
            )

            stateMutex.withLock {
                val record = completionRecords[key] ?: CleanupCompletionRecord(
                    key = key,
                    localCleanupCompleted = true,
                    remoteSignOutCompleted = false
                )
                if (result.isSuccess) {
                    completionRecords[key] = record.copy(remoteSignOutCompleted = true)
                    diagnosticLogger.info(DiagnosticCategory.AUTH, "LOGOUT_FIREBASE_SUCCESS")
                } else {
                    diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_FIREBASE_FAILED", throwable = result.exceptionOrNull())
                }
            }
            deferred.complete(result)
            return result
        } catch (e: CancellationException) {
            deferred.completeExceptionally(e)
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_FIREBASE_FAILED", throwable = e)
            val failure = Result.failure<Unit>(e)
            deferred.complete(failure)
            return failure
        } finally {
            withContext(NonCancellable) {
                stateMutex.withLock {
                    activePhaseEOperations.remove(key)
                    Unit
                }
            }
        }
    }

    private suspend fun runLocalCleanup(
        key: CleanupEventKey,
        isAccountDeletion: Boolean = false,
        isRecoverableError: Boolean = false
    ): CleanupResult = withContext(ioDispatcher) {
        diagnosticLogger.info(
            DiagnosticCategory.AUTH,
            if (isAccountDeletion) "ACCOUNT_DELETION_CLEANUP_STARTED" else "LOGOUT_CLEANUP_STARTED",
            mapOf("targetUid" to key.targetUid, "sessionInstanceId" to key.sessionInstanceId)
        )

        // Check if session instance was superseded before clearing state
        try {
            val currentSessionId = withTimeoutOrNull(200) { sessionManager.localSessionId.first() }
            if (currentSessionId != null && currentSessionId != key.sessionInstanceId) {
                stateMutex.withLock {
                    val record = completionRecords[key] ?: CleanupCompletionRecord(
                        key = key,
                        localCleanupCompleted = false,
                        remoteSignOutCompleted = false
                    )
                    completionRecords[key] = record.copy(isRemoteSignOutSuperseded = true)
                }
            }
        } catch (_: Exception) {}

        // STEP 1: Mark Session as Logging Out
        try {
            sessionManager.setLoggingOut(true)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.warn(DiagnosticCategory.AUTH, "LOGOUT_FLAG_SET_FAILED", throwable = e)
        }

        // STEP 2: Begin DatabaseAccessCoordinator Shutdown
        val effectiveToken = if (key.sessionInstanceId == "UNKNOWN" || key.sessionInstanceId.isBlank()) {
            databaseAccessCoordinator?.get()?.getActiveSessionToken() ?: key.sessionInstanceId
        } else {
            key.sessionInstanceId
        }
        var shutdownInitiated = true
        try {
            shutdownInitiated = databaseAccessCoordinator?.get()?.beginShutdown(effectiveToken) ?: true
            if (shutdownInitiated) {
                diagnosticLogger.info(DiagnosticCategory.AUTH, "LOGOUT_COORDINATOR_BEGIN_SHUTDOWN_SUCCESS")
            } else {
                diagnosticLogger.warn(DiagnosticCategory.AUTH, "LOGOUT_COORDINATOR_BEGIN_SHUTDOWN_REJECTED")
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.warn(DiagnosticCategory.AUTH, "LOGOUT_COORDINATOR_BEGIN_SHUTDOWN_FAILED", throwable = e)
            shutdownInitiated = false
        }

        // STEP 3: Revoke StartupCoordinator Database Readiness
        try {
            startupCoordinator?.get()?.reset()
            diagnosticLogger.info(DiagnosticCategory.AUTH, "LOGOUT_REVOKE_READINESS_SUCCESS")
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.warn(DiagnosticCategory.AUTH, "LOGOUT_REVOKE_READINESS_FAILED", throwable = e)
        }

        var recordingSuccess = true
        var playbackSuccess = true
        var uploadsSuccess = true
        var workersSuccess = true
        var notificationsSuccess = true
        var roomSuccess = true
        var sessionDSSuccess = true
        var settingsDSSuccess = true
        var mediaCacheSuccess = true
        var storageSuccess = true

        // STEP 4: Request Cancellation of User-Scoped Workers and Stop Services
        diagnosticLogger.debug(DiagnosticCategory.AUTH, "LOGOUT_CLEANUP_PHASE_A")

        // 4a. Stop active data export
        try {
            context.stopService(Intent(context, ExportService::class.java))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_STOP_EXPORT_FAILED", throwable = e)
        }

        // 4b. Stop active recording
        try {
            withContext(mainDispatcher) {
                if (recordingSessionManager.isRecordingActive()) {
                    diagnosticLogger.info(DiagnosticCategory.AUTH, "LOGOUT_STOP_RECORDING")
                    recordingSessionManager.cancelSession()
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_STOP_RECORDING_FAILED", throwable = e)
            recordingSuccess = false
        }

        // 4c. Release playback and pre-cache resources
        try {
            withContext(mainDispatcher) {
                playbackCoordinator.release()
                MediaPreCacher.cancelAll()
                context.stopService(Intent(context, PlaybackService::class.java))
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_STOP_PLAYBACK_FAILED", throwable = e)
            playbackSuccess = false
        }

        // 4d. Stop background upload service
        try {
            context.stopService(Intent(context, UploadService::class.java))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_STOP_UPLOAD_FAILED", throwable = e)
            uploadsSuccess = false
        }

        // 4e. Cancel user-scoped background workers
        try {
            withTimeoutOrNull(1000.milliseconds) {
                workManager.cancelAllWorkByTag(SessionConstants.TAG_USER_SESSION_WORK).result.await()
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_STOP_WORKERS_FAILED", throwable = e)
            workersSuccess = false
        }

        // 4f. Cancel notifications
        try {
            NotificationHelper.cancelAllNotifications(context)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_STOP_NOTIFICATIONS_FAILED", throwable = e)
            notificationsSuccess = false
        }

        // 4g. Release Media Cache handles
        try {
            MediaCache.release()
            diagnosticLogger.info(DiagnosticCategory.AUTH, "LOGOUT_RELEASE_CACHE_SUCCESS")
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_RELEASE_CACHE_FAILED", throwable = e)
            mediaCacheSuccess = false
        }

        // STEP 5: Cancel and Join Registered Session Collectors, and Drain Normal DB Operations
        try {
            sessionScopeManager?.get()?.cancelAndJoinSessionCollectors()
            if (!shutdownInitiated) {
                throw IllegalStateException("Database shutdown rejected: beginShutdown failed due to session token mismatch")
            }
            databaseAccessCoordinator?.get()?.awaitShutdown(10000L)
            diagnosticLogger.info(DiagnosticCategory.AUTH, "LOGOUT_DRAIN_DB_SUCCESS")
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_DRAIN_DB_FAILED", throwable = e)
            throw e // SAFE FAILURE: Abort shutdown if draining fails or times out
        }

        // STEP 6: Execute Room cleanup Through Authorized runCleanupOperation() Path BEFORE Room Closure
        diagnosticLogger.debug(DiagnosticCategory.AUTH, "LOGOUT_CLEANUP_PHASE_B")
        val scopedUid = key.targetUid.takeIf { it.isNotBlank() && it != "UNKNOWN" }
        val coordinator = databaseAccessCoordinator?.get()
        val coordinatorState = coordinator?.currentState()
        if (coordinatorState != null && coordinatorState != com.saurabh.artifact.security.DatabaseAccessState.CLOSED) {
            isDatabaseClosedByCleanup = false
        }
        val roomAlreadyClosed = isDatabaseClosedByCleanup &&
            coordinatorState == com.saurabh.artifact.security.DatabaseAccessState.CLOSED

        if (roomAlreadyClosed) {
            diagnosticLogger.warn(
                DiagnosticCategory.AUTH,
                "LOGOUT_SKIP_ROOM_ALREADY_CLOSED",
                mapOf("targetUid" to key.targetUid, "sessionInstanceId" to key.sessionInstanceId)
            )
        } else {
            try {
                val activeDb = databaseHolder.get().getOrCreateDatabaseForCleanup()
                if (coordinator != null && coordinatorState != com.saurabh.artifact.security.DatabaseAccessState.CLOSED) {
                    coordinator.runCleanupOperation(effectiveToken) {
                        if (isAccountDeletion) {
                            activeDb.clearAccountDeletionTables(scopedUid)
                        } else {
                            activeDb.clearSessionTables()
                        }
                    }
                } else {
                    if (isAccountDeletion) {
                        activeDb.clearAccountDeletionTables(scopedUid)
                    } else {
                        activeDb.clearSessionTables()
                    }
                }
                diagnosticLogger.info(
                    DiagnosticCategory.AUTH,
                    if (isAccountDeletion) "ACCOUNT_DELETION_CLEAR_DB_SUCCESS" else "LOGOUT_CLEAR_DB_SUCCESS"
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_CLEAR_DB_FAILED", throwable = e)
                roomSuccess = false
            }
        }

        // STEP 7: Complete Storage Cleanup (delete drafts for account deletion; preserve drafts for ordinary logout)
        try {
            val storageResult = storageManager.clearUserStorage(preserveDrafts = !isAccountDeletion)
            if (isAccountDeletion && storageResult.failures.isNotEmpty()) {
                diagnosticLogger.error(
                    DiagnosticCategory.AUTH,
                    "ACCOUNT_DELETION_STORAGE_PARTIAL_FAILURE",
                    mapOf("failures" to storageResult.failures.joinToString { "${it.directoryName}:${it.errorMessage}" })
                )
                storageSuccess = false
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_CLEAR_STORAGE_FAILED", throwable = e)
            if (isAccountDeletion) {
                storageSuccess = false
            }
        }

        diagnosticLogger.debug(DiagnosticCategory.AUTH, "LOGOUT_CLEANUP_PHASE_C")

        if (roomSuccess) {
            try {
                if (isRecoverableError) {
                    sessionManager.clearIdentityCacheAndSession(
                        expectedUid = key.targetUid,
                        preserveLocalSessionId = true
                    )
                } else {
                    sessionManager.clear()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_CLEAR_SESSION_FAILED", throwable = e)
                sessionDSSuccess = false
            }

            try {
                settingsRepository.signOut()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_CLEAR_SETTINGS_FAILED", throwable = e)
                settingsDSSuccess = false
            }

            try {
                personalizationEngine.get().clearLocalData()
                diagnosticLogger.info(DiagnosticCategory.AUTH, "LOGOUT_CLEAR_PERSONALIZATION_SUCCESS")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_CLEAR_PERSONALIZATION_FAILED", throwable = e)
            }

            try {
                playbackSettingsDataStore.clear()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_CLEAR_PLAYBACK_DS_FAILED", throwable = e)
            }

            try {
                backupEncryptionManager.clear()
                if (isAccountDeletion && scopedUid != null) {
                    backupEncryptionManager.deleteMnemonicForUser(scopedUid)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_CLEAR_BACKUP_FAILED", throwable = e)
            }

            try {
                if (isAccountDeletion) {
                    onboardingManager.clearAccountDeletionData(scopedUid)
                } else {
                    onboardingManager.clearUserSessionData()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_CLEAR_ONBOARDING_FAILED", throwable = e)
            }

            try {
                promptRepository.get().resetSyncState()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_CLEAR_PROMPT_SYNC_FAILED", throwable = e)
            }

            try {
                if (isAccountDeletion) {
                    promptSyncRepository?.get()?.clearUserHydrationData(scopedUid)
                } else {
                    promptSyncRepository?.get()?.resetHydrationState()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_CLEAR_PROMPT_HYDRATION_FAILED", throwable = e)
            }

            if (isAccountDeletion && scopedUid != null) {
                try {
                    databaseEncryptionManager.deleteRecoveryWrapperForUser(scopedUid)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    diagnosticLogger.error(DiagnosticCategory.AUTH, "ACCOUNT_DELETION_CLEAR_WRAPPER_FAILED", throwable = e)
                }
            }
        } else {
            diagnosticLogger.warn(DiagnosticCategory.AUTH, "LOGOUT_SKIP_DATASTORE_CLEAR", mapOf("reason" to "DB cleanup failed"))
            sessionDSSuccess = false
        }

        // STEP 8-10: Close Room Database, clear encryption passphrase, and complete shutdown.
        // For account deletion, if Room cleanup failed, keep Room open/unlocked so in-process retry can succeed.
        if (roomAlreadyClosed) {
            diagnosticLogger.warn(
                DiagnosticCategory.AUTH,
                "LOGOUT_SKIP_CLOSE_ALREADY_CLOSED",
                mapOf("targetUid" to key.targetUid, "sessionInstanceId" to key.sessionInstanceId)
            )
        } else if (!isAccountDeletion || roomSuccess) {
            try {
                withContext(NonCancellable) {
                    try {
                        databaseHolder.get().closeDatabase()
                    } catch (_: Throwable) {}
                }
                isDatabaseClosedByCleanup = true
                diagnosticLogger.info(DiagnosticCategory.AUTH, "LOGOUT_CLOSE_DB_SUCCESS")
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_CLOSE_DB_FAILED", throwable = e)
            }

            try {
                databaseEncryptionManager.clear()
                diagnosticLogger.info(DiagnosticCategory.AUTH, "LOGOUT_CLEAR_DB_ENCRYPTION_SUCCESS")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.AUTH, "LOGOUT_CLEAR_DB_ENCRYPTION_FAILED", throwable = e)
            }

            try {
                databaseAccessCoordinator?.get()?.completeShutdown(effectiveToken)
                diagnosticLogger.info(DiagnosticCategory.AUTH, "LOGOUT_COORDINATOR_COMPLETE_SHUTDOWN_SUCCESS")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                diagnosticLogger.warn(DiagnosticCategory.AUTH, "LOGOUT_COORDINATOR_COMPLETE_SHUTDOWN_FAILED", throwable = e)
            }
        } else {
            diagnosticLogger.warn(DiagnosticCategory.AUTH, "ACCOUNT_DELETION_DEFER_DB_CLOSE_FOR_RETRY")
        }

        // PHASE D: Finalize
        diagnosticLogger.debug(DiagnosticCategory.AUTH, "LOGOUT_CLEANUP_PHASE_D")
        diagnosticSessionManager?.rotateSession()
        try {
            sessionManager.setLoggingOut(false)
        } catch (_: Exception) {}

        CleanupResult(
            status = CleanupStatus.COMPLETED,
            recording = recordingSuccess,
            playback = playbackSuccess,
            uploads = uploadsSuccess,
            workers = workersSuccess,
            notifications = notificationsSuccess,
            room = roomSuccess,
            sessionDataStore = sessionDSSuccess,
            settingsDataStore = settingsDSSuccess,
            mediaCache = mediaCacheSuccess,
            storage = storageSuccess
        ).also {
            diagnosticLogger.info(
                DiagnosticCategory.AUTH,
                if (isAccountDeletion) "ACCOUNT_DELETION_CLEANUP_COMPLETED" else "LOGOUT_CLEANUP_COMPLETED"
            )
            diagnosticLogger.debug(DiagnosticCategory.AUTH, "SESSION_CLEANUP_COMPLETED")
        }
    }
}
