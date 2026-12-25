package com.saurabh.artifact.repository

import android.content.Context
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.preferencesDataStore
import androidx.datastore.preferences.core.emptyPreferences
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.FirebaseFirestoreException
import android.util.Log
import com.saurabh.artifact.model.UserSettings
import dagger.hilt.android.qualifiers.ApplicationContext
import com.saurabh.artifact.startup.StartupCoordinator
import com.saurabh.artifact.startup.StartupComponent
import com.saurabh.artifact.startup.StartupSessionAdmissionException
import com.saurabh.artifact.startup.StartupTimeoutException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlin.time.Duration.Companion.milliseconds
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import com.saurabh.artifact.domain.auth.CleanupEventKey
import com.saurabh.artifact.data.local.UserSessionManager
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import java.io.IOException
import javax.inject.Inject
import javax.inject.Singleton

private val Context.dataStore by preferencesDataStore(name = "settings")

class TombstoneMissingException(userId: String) : IllegalStateException("Account deletion tombstone is missing for user: $userId")

@Singleton
class SettingsRepository @Inject constructor(
    @param:ApplicationContext private val context: Context,
    private val firestore: FirebaseFirestore,
    private val authRepository: AuthRepository,
    private val startupCoordinator: StartupCoordinator,
    private val maintenanceRepository: MaintenanceRepository,
    private val userSessionManager: UserSessionManager,
    private val logoutCoordinator: dagger.Lazy<com.saurabh.artifact.domain.auth.LogoutCoordinator>,
    private val qualifiedPlayRepository: dagger.Lazy<com.saurabh.artifact.repository.QualifiedPlayRepository>,
    private val accountDeletionRepository: dagger.Lazy<AccountDeletionRepository>
) {
    // 8-parameter secondary constructor for test compatibility
    constructor(
        context: Context,
        firestore: FirebaseFirestore,
        authRepository: AuthRepository,
        startupCoordinator: StartupCoordinator,
        maintenanceRepository: MaintenanceRepository,
        userSessionManager: UserSessionManager,
        logoutCoordinator: dagger.Lazy<com.saurabh.artifact.domain.auth.LogoutCoordinator>,
        qualifiedPlayRepository: dagger.Lazy<com.saurabh.artifact.repository.QualifiedPlayRepository>
    ) : this(
        context = context,
        firestore = firestore,
        authRepository = authRepository,
        startupCoordinator = startupCoordinator,
        maintenanceRepository = maintenanceRepository,
        userSessionManager = userSessionManager,
        logoutCoordinator = logoutCoordinator,
        qualifiedPlayRepository = qualifiedPlayRepository,
        accountDeletionRepository = dagger.Lazy {
            object : AccountDeletionRepository(
                userSessionManager,
                authRepository,
                dagger.Lazy { error("No FirebaseFunctions") },
                object : com.saurabh.artifact.diagnostics.DiagnosticLogger {
                    override fun log(
                        category: com.saurabh.artifact.diagnostics.DiagnosticCategory,
                        eventName: String,
                        level: com.saurabh.artifact.diagnostics.DiagnosticLogger.Level,
                        metadata: Map<String, Any>,
                        throwable: Throwable?
                    ) {}
                }
            ) {
                override suspend fun requestAccountDeletion(reason: String?, clientVersion: String?): Result<AccountDeletionStatus> {
                    return Result.success(AccountDeletionStatus.DRAINING)
                }
            }
        }
    )

    // 7-parameter secondary constructor for test compatibility
    constructor(
        context: Context,
        firestore: FirebaseFirestore,
        authRepository: AuthRepository,
        startupCoordinator: StartupCoordinator,
        maintenanceRepository: MaintenanceRepository,
        userSessionManager: UserSessionManager,
        logoutCoordinator: dagger.Lazy<com.saurabh.artifact.domain.auth.LogoutCoordinator>
    ) : this(
        context = context,
        firestore = firestore,
        authRepository = authRepository,
        startupCoordinator = startupCoordinator,
        maintenanceRepository = maintenanceRepository,
        userSessionManager = userSessionManager,
        logoutCoordinator = logoutCoordinator,
        qualifiedPlayRepository = dagger.Lazy {
            object : com.saurabh.artifact.repository.QualifiedPlayRepository {
                override suspend fun recordQualifiedPlay(event: com.saurabh.artifact.data.local.PendingQualifiedPlayEntity) = Result.success(Unit)
                override suspend fun getPendingPlays() = emptyList<com.saurabh.artifact.data.local.PendingQualifiedPlayEntity>()
                override suspend fun getPendingPlaysForUser(userId: String) = emptyList<com.saurabh.artifact.data.local.PendingQualifiedPlayEntity>()
                override suspend fun getPlayById(playId: String) = null
                override suspend fun updateSyncStatus(playId: String, status: String, retryCount: Int, lastError: String?) {}
                override suspend fun deletePlay(playId: String) {}
                override suspend fun deletePlaysForUser(userId: String) = 0
                override suspend fun reclaimOrphanedSyncs() = 0
            }
        }
    )
    private val repositoryScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    fun clearForTesting() {
        repositoryScope.cancel()
    }
    private val anonymousModeKey = booleanPreferencesKey("anonymous_mode")
    private val notificationsKey = booleanPreferencesKey("notifications_enabled")
    private val smartRemindersKey = booleanPreferencesKey("smart_reminders_enabled")
    private val emotionalSafetyKey = booleanPreferencesKey("emotional_safety_enabled")
    private val dataConsentKey = booleanPreferencesKey("data_collection_consent")
    private val biometricLockKey = booleanPreferencesKey("biometric_lock_enabled")
    private val autoLockKey = booleanPreferencesKey("auto_lock_enabled")
    private val stealthModeKey = booleanPreferencesKey("stealth_mode_enabled")

    private fun getQuestionSourceKey(userId: String?): androidx.datastore.preferences.core.Preferences.Key<String>? {
        if (userId.isNullOrBlank()) return null
        return androidx.datastore.preferences.core.stringPreferencesKey("question_source_$userId")
    }

    val userSettings: Flow<UserSettings> = combine(
        context.dataStore.data.catch { if (it is IOException) emit(emptyPreferences()) else throw it },
        authRepository.currentUser
    ) { preferences, currentUser ->
        val uid = currentUser?.uid?.takeIf { it.isNotBlank() } ?: authRepository.currentUserId.takeIf { it.isNotBlank() }
        val sourceKey = getQuestionSourceKey(uid)
        val sourceStr = if (sourceKey != null) preferences[sourceKey] else null
        val source = sourceStr?.let {
            runCatching { com.saurabh.artifact.model.QuestionSource.valueOf(it) }.getOrNull()
        } ?: com.saurabh.artifact.model.QuestionSource.ARTIFACT_QUESTIONS

        UserSettings(
            isAnonymousMode = preferences[anonymousModeKey] ?: true,
            notificationsEnabled = preferences[notificationsKey] ?: true,
            smartRemindersEnabled = preferences[smartRemindersKey] ?: true,
            emotionalSafetyEnabled = preferences[emotionalSafetyKey] ?: true,
            dataCollectionConsent = preferences[dataConsentKey] ?: false,
            biometricLockEnabled = preferences[biometricLockKey] ?: false,
            autoLockEnabled = preferences[autoLockKey] ?: true,
            stealthModeEnabled = preferences[stealthModeKey] ?: false,
            questionSource = source
        )
    }

    // Remote settings synchronization
    private var remoteListener: com.google.firebase.firestore.ListenerRegistration? = null

    fun stopRemoteSync() {
        remoteListener?.remove()
        remoteListener = null
        repositoryScope.coroutineContext.cancelChildren()
    }

    init {
        repositoryScope.launch {
            // Wait for security (App Check) to be ready before starting any remote sync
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
                        Log.w("SettingsRepository", "Failed waiting for CORE component readiness: ${e.message}", e)
                        if (startupCoordinator.terminalError.value != null) {
                            startupCoordinator.terminalError.first { it == null }
                        }
                    } else {
                        Log.e("SettingsRepository", "Unexpected failure waiting for CORE component readiness: ${e.message}", e)
                        break
                    }
                }
            }
            
            if (!coreReady) {
                Log.w("SettingsRepository", "Settings synchronization aborted: CORE component not ready.")
                return@launch
            }
            
            authRepository.currentUser.collectLatest { user ->
                remoteListener?.remove()
                if (user != null) {
                    // HARDENING: Wait for profile to be fully ready before subscribing
                    // This prevents PERMISSION_DENIED spam during registration/recovery
                    var retryCount = 0
                    while (retryCount < 5) {
                        try {
                            val snapshot = firestore.collection("users").document(user.uid).get().await()
                            if (snapshot.exists()) break
                        } catch (e: Exception) {
                            try { Log.d("SettingsRepository", "Profile not ready yet, retrying... (${e.message})") } catch (_: Throwable) {}
                        }
                        delay(1000.milliseconds)
                        retryCount++
                    }

                    remoteListener = firestore.collection("users").document(user.uid)
                        .collection("private").document("settings")
                        .addSnapshotListener { snapshot, error ->
                            if (error != null) {
                                try {
                                    if (error.code == com.google.firebase.firestore.FirebaseFirestoreException.Code.PERMISSION_DENIED) {
                                        Log.d("SettingsRepository", "Settings access denied. Profile might still be initializing.")
                                    } else {
                                        Log.e("SettingsRepository", "Error observing settings: ${error.message}")
                                    }
                                } catch (_: Throwable) {}
                                return@addSnapshotListener
                            }
                            if (snapshot == null || !snapshot.exists()) return@addSnapshotListener
                            val remoteSettings = snapshot.toObject(UserSettings::class.java) ?: return@addSnapshotListener
                            repositoryScope.launch {
                                updateLocalSettings(remoteSettings)
                            }
                        }
                }
            }
        }
    }

    @androidx.annotation.VisibleForTesting
    internal suspend fun updateLocalSettings(settings: UserSettings) {
        context.dataStore.edit { preferences ->
            preferences[anonymousModeKey] = settings.isAnonymousMode
            preferences[notificationsKey] = settings.notificationsEnabled
            preferences[smartRemindersKey] = settings.smartRemindersEnabled
            preferences[emotionalSafetyKey] = settings.emotionalSafetyEnabled
            preferences[dataConsentKey] = settings.dataCollectionConsent
            preferences[biometricLockKey] = settings.biometricLockEnabled
            preferences[autoLockKey] = settings.autoLockEnabled
            preferences[stealthModeKey] = settings.stealthModeEnabled
            // NOTE: questionSource is local-only and excluded from Firestore sync (@Exclude).
            // Do NOT overwrite local DataStore sourceKey from remoteSettings!
        }
    }

    suspend fun updateSettings(settings: UserSettings) {
        val uid = authRepository.currentUser.value?.uid?.takeIf { it.isNotBlank() } ?: authRepository.currentUserId.takeIf { it.isNotBlank() }
        val sourceKey = getQuestionSourceKey(uid)
        context.dataStore.edit { preferences ->
            preferences[anonymousModeKey] = settings.isAnonymousMode
            preferences[notificationsKey] = settings.notificationsEnabled
            preferences[smartRemindersKey] = settings.smartRemindersEnabled
            preferences[emotionalSafetyKey] = settings.emotionalSafetyEnabled
            preferences[dataConsentKey] = settings.dataCollectionConsent
            preferences[biometricLockKey] = settings.biometricLockEnabled
            preferences[autoLockKey] = settings.autoLockEnabled
            preferences[stealthModeKey] = settings.stealthModeEnabled
            if (sourceKey != null) {
                preferences[sourceKey] = settings.questionSource.name
            }
        }
        syncToRemote(settings)
    }

    private suspend fun syncToRemote(settings: UserSettings) {
        val userId = authRepository.currentUser.value?.uid ?: return
        try {
            firestore.collection("users").document(userId)
                .collection("private").document("settings")
                .set(settings.copy(lastSyncTimestamp = System.currentTimeMillis()), com.google.firebase.firestore.SetOptions.merge())
                .await()
        } catch (_: Exception) {
            // Handle failure (e.g., log or retry later)
        }
    }

    suspend fun signOut(): Result<Unit> {
        return try {
            // Clear transient local preferences while preserving UID-scoped local preferences
            context.dataStore.edit { preferences ->
                preferences.remove(anonymousModeKey)
                preferences.remove(notificationsKey)
                preferences.remove(smartRemindersKey)
                preferences.remove(emotionalSafetyKey)
                preferences.remove(dataConsentKey)
                preferences.remove(biometricLockKey)
                preferences.remove(autoLockKey)
                preferences.remove(stealthModeKey)
            }
            
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    suspend fun deleteUserAccount(): Result<Unit> = deleteUserAccountInternal(skipRemoteFcmClear = false)

    private suspend fun deleteUserAccountInternal(skipRemoteFcmClear: Boolean): Result<Unit> {
        val userId = authRepository.currentUser.value?.uid ?: authRepository.currentUserId
        if (userId.isEmpty()) return Result.failure(Exception("Not logged in"))
        val coordinator = logoutCoordinator.get()
        coordinator.beginAccountDeletion(userId)

        // Clear UID-scoped question source preference on account deletion
        val sourceKey = getQuestionSourceKey(userId)
        if (sourceKey != null) {
            try {
                context.dataStore.edit { preferences ->
                    preferences.remove(sourceKey)
                }
            } catch (_: Exception) {}
        }

        return try {
            val sessionId = userSessionManager.localSessionId.first() ?: "UNKNOWN"
            val key = CleanupEventKey(targetUid = userId, sessionInstanceId = sessionId)

            // 1. Mandatory entry point: Initiate Phase A backend deletion via AccountDeletionRepository
            val deletionRepo = accountDeletionRepository.get()
            val requestResult = deletionRepo.requestAccountDeletion(reason = "user_initiated")
            if (requestResult.isFailure) {
                val err = requestResult.exceptionOrNull()
                Log.e("SettingsRepository", "Backend requestAccountDeletion failed", err)
                return Result.failure(err ?: Exception("Account deletion request failed."))
            }

            val status = requestResult.getOrDefault(AccountDeletionStatus.DRAINING)
            stopRemoteSync()

            // 2. Clear FCM token
            if (skipRemoteFcmClear) {
                authRepository.clearLocalFcmToken()
            } else {
                authRepository.clearFcmToken()
            }

            // 3. Persist local deletion-pending state and status
            maintenanceRepository.setPendingDeletion(userId)
            userSessionManager.setDeletionRequestStatus(status.name, System.currentTimeMillis())

            // 4. Purge private suppression subcollection documents BEFORE activeSessionId invalidation
            val suppressionDocs = try {
                firestore.collection("users").document(userId)
                    .collection("private").document("suppressions")
                    .collection("artifacts").get().await()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Log.w("SettingsRepository", "Suppression fetch during deletion failed: ${e.message}")
                null
            }

            if (suppressionDocs != null && !suppressionDocs.isEmpty) {
                val chunks = suppressionDocs.documents.chunked(500)
                for (chunk in chunks) {
                    val batch = firestore.batch()
                    for (doc in chunk) {
                        batch.delete(doc.reference)
                    }
                    batch.commit().await()
                }
            }

            // 5. Session cleanup ownership:
            // Phase B (backend executePhaseBFirestoreCleanupEngine) owns full deletion of users/{uid}/private/settings
            // and activeSessionId. The client does not mutate system-managed activeSessionId during Phase A.

            // NOTE: NO DIRECT FIREBASE AUTH DELETION AND NO DIRECT TOMBSTONE WRITING!
            // Phase B permanent Auth & data deletion is backend-controlled.

            // 6. Purge pending qualified play records BEFORE Room is closed
            try {
                qualifiedPlayRepository.get().deletePlaysForUser(userId)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Log.e("SettingsRepository", "Failed to purge pending qualified plays during account deletion for $userId", e)
                throw e
            }

            // 7. Observe authoritative backend Phase A completion
            observeBackendPhaseADraining(userId, status)

            // 8. Complete local account-deletion cleanup
            val cleanupResult = coordinator.performAccountDeletionCleanup(key)
            if (!cleanupResult.isFullySuccessful) {
                throw IllegalStateException("Local cleanup incomplete: ${cleanupResult.status}")
            }

            // 9. Clear local deletion marker and update status
            stopRemoteSync()
            maintenanceRepository.setPendingDeletion(null)
            userSessionManager.setDeletionRequestStatus(AccountDeletionStatus.COMPLETED.name, System.currentTimeMillis())
            coordinator.markAccountDeletionCleanupCompleted(userId)

            Result.success(Unit)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Log.e("SettingsRepository", "Account deletion sequence failed", e)
            Result.failure(e)
        } finally {
            try {
                coordinator.endAccountDeletion(userId)
            } catch (_: Throwable) {}
        }
    }

    suspend fun observeBackendPhaseADraining(
        userId: String,
        initialStatus: AccountDeletionStatus,
        timeoutMs: Long = 30_000L,
        pollIntervalMs: Long = 200L
    ) {
        if (initialStatus == AccountDeletionStatus.COMPLETED || initialStatus == AccountDeletionStatus.DELETED) {
            return
        }

        val docRef = firestore.collection("deletion_requests").document(userId)

        try {
            withTimeout(timeoutMs) {
                val completionChannel = Channel<Boolean>(Channel.CONFLATED)

                val listenerRegistration = try {
                    docRef.addSnapshotListener { snapshot, error ->
                        if (error != null) {
                            Log.w("SettingsRepository", "Phase A draining snapshot listener error: ${error.message}")
                            return@addSnapshotListener
                        }
                        if (snapshot != null && snapshot.exists()) {
                            if (isPhaseACompletionPredicateSatisfied(snapshot)) {
                                completionChannel.trySend(true)
                            }
                        }
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    Log.w("SettingsRepository", "Failed to register snapshot listener for Phase A draining: ${e.message}")
                    null
                }

                try {
                    while (isActive) {
                        val isCompletedFromListener = completionChannel.tryReceive().getOrNull()
                        if (isCompletedFromListener == true) {
                            return@withTimeout
                        }

                        val snapshot = try {
                            docRef.get().await()
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: FirebaseFirestoreException) {
                            if (e.code == FirebaseFirestoreException.Code.PERMISSION_DENIED ||
                                e.code == FirebaseFirestoreException.Code.UNAUTHENTICATED
                            ) {
                                throw e
                            }
                            Log.w("SettingsRepository", "Phase A draining poll get failed: ${e.message}")
                            null
                        } catch (e: Exception) {
                            Log.w("SettingsRepository", "Phase A draining poll get failed: ${e.message}")
                            null
                        }

                        if (snapshot != null && snapshot.exists() && isPhaseACompletionPredicateSatisfied(snapshot)) {
                            return@withTimeout
                        }

                        delay(pollIntervalMs)
                    }
                } finally {
                    listenerRegistration?.remove()
                }
            }
        } catch (e: TimeoutCancellationException) {
            throw IllegalStateException("Backend Phase A draining did not complete within timeout for user: $userId", e)
        } catch (e: CancellationException) {
            throw e
        }
    }

    private fun isPhaseACompletionPredicateSatisfied(snapshot: com.google.firebase.firestore.DocumentSnapshot): Boolean {
        if (!snapshot.exists()) return false
        val statusStr = snapshot.getString("status")
        val drainingCompleted = snapshot.getBoolean("drainingCompleted") ?: false
        val outstandingCount = snapshot.getLong("outstandingOperationsCount") ?: 0L

        return (statusStr == "COMPLETED" || statusStr == "DELETED") &&
            drainingCompleted &&
            (outstandingCount <= 0L)
    }

    /**
     * Verifies that a PENDING_DELETION tombstone or deletion request exists for [userId].
     */
    suspend fun verifyDeletionTombstone(userId: String): Result<Unit> {
        return try {
            val tombstoneRef = firestore.collection("deleted_users").document(userId)
            val tombstoneDoc = tombstoneRef.get().await()

            if (tombstoneDoc.exists()) {
                val state = tombstoneDoc.getString("state")
                if (state != "PENDING_DELETION" && state != "PENDING" && state != "DELETED") {
                    return Result.failure(IllegalStateException("Account deletion tombstone has unexpected state: $state"))
                }
                return Result.success(Unit)
            }

            val reqRef = firestore.collection("deletion_requests").document(userId)
            val reqDoc = reqRef.get().await()

            if (reqDoc.exists()) {
                val status = reqDoc.getString("status")
                if (status != "DRAINING" && status != "COMPLETED" && status != "DELETED") {
                    return Result.failure(IllegalStateException("Account deletion request has unexpected status: $status"))
                }
                return Result.success(Unit)
            }
            Result.failure(TombstoneMissingException(userId))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    /**
     * Completes an interrupted account deletion by verifying the pending deletion marker and tombstone,
     * reauthenticating the user with the provided [idToken], and invoking [deleteUserAccount].
     */
    suspend fun recoverAccountDeletion(idToken: String): Result<Unit> {
        val currentUid = authRepository.currentUser.value?.uid ?: authRepository.currentUserId
        if (currentUid.isEmpty()) {
            return Result.failure(IllegalStateException("No authenticated user found for deletion recovery."))
        }
        val pendingUid = maintenanceRepository.getPendingDeletionUid()
            ?: return Result.failure(IllegalStateException("No pending deletion found."))

        // 1. Verify current authenticated UID matches pending deletion UID
        if (currentUid != pendingUid) {
            return Result.failure(IllegalStateException("Authenticated UID ($currentUid) does not match pending deletion UID ($pendingUid)."))
        }

        val coordinator = logoutCoordinator.get()
        coordinator.beginAccountDeletion(currentUid)
        return try {
            // 2. Confirm existing PENDING_DELETION tombstone or request is present and belongs to that UID
            val tombstoneVerification = verifyDeletionTombstone(currentUid)
            if (tombstoneVerification.isFailure) {
                val err = tombstoneVerification.exceptionOrNull()
                if (err is TombstoneMissingException) {
                    Log.w("SettingsRepository", "Tombstone missing during deletion recovery for $currentUid; proceeding with reauthentication and deletion sequence", err)
                } else {
                    return tombstoneVerification
                }
            }

            // 3. Reauthenticate existing Firebase Authentication user
            val reauthResult = authRepository.reauthenticateWithGoogle(idToken)
            if (reauthResult.isFailure) {
                return Result.failure(reauthResult.exceptionOrNull() ?: Exception("Reauthentication failed."))
            }

            // 4. Retry existing account-deletion operation (skipping remote FCM clear if tombstone already exists)
            deleteUserAccountInternal(skipRemoteFcmClear = tombstoneVerification.isSuccess)
        } finally {
            withContext(NonCancellable + Dispatchers.Unconfined) {
                coordinator.endAccountDeletion(currentUid)
            }
        }
    }
}
