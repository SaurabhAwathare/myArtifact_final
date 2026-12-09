package com.saurabh.artifact.repository

import android.content.Context
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.preferencesDataStore
import androidx.datastore.preferences.core.emptyPreferences
import com.google.firebase.firestore.FirebaseFirestore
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
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.collectLatest
import com.saurabh.artifact.domain.auth.CleanupEventKey
import com.saurabh.artifact.data.local.UserSessionManager
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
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
    private val qualifiedPlayRepository: dagger.Lazy<com.saurabh.artifact.repository.QualifiedPlayRepository>
) {
    // Secondary constructor for backward compatibility with tests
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
    private val anonymousModeKey = booleanPreferencesKey("anonymous_mode")
    private val notificationsKey = booleanPreferencesKey("notifications_enabled")
    private val smartRemindersKey = booleanPreferencesKey("smart_reminders_enabled")
    private val emotionalSafetyKey = booleanPreferencesKey("emotional_safety_enabled")
    private val dataConsentKey = booleanPreferencesKey("data_collection_consent")
    private val biometricLockKey = booleanPreferencesKey("biometric_lock_enabled")
    private val autoLockKey = booleanPreferencesKey("auto_lock_enabled")
    private val stealthModeKey = booleanPreferencesKey("stealth_mode_enabled")

    val userSettings: Flow<UserSettings> = context.dataStore.data
        .catch { exception ->
            if (exception is IOException) emit(emptyPreferences()) else throw exception
        }
        .map { preferences ->
            UserSettings(
                isAnonymousMode = preferences[anonymousModeKey] ?: true,
                notificationsEnabled = preferences[notificationsKey] ?: true,
                smartRemindersEnabled = preferences[smartRemindersKey] ?: true,
                emotionalSafetyEnabled = preferences[emotionalSafetyKey] ?: true,
                dataCollectionConsent = preferences[dataConsentKey] ?: false,
                biometricLockEnabled = preferences[biometricLockKey] ?: false,
                autoLockEnabled = preferences[autoLockKey] ?: true,
                stealthModeEnabled = preferences[stealthModeKey] ?: false
            )
        }

    // Remote settings synchronization
    private var remoteListener: com.google.firebase.firestore.ListenerRegistration? = null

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
                        kotlinx.coroutines.delay(1000)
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

    private suspend fun updateLocalSettings(settings: UserSettings) {
        context.dataStore.edit { preferences ->
            preferences[anonymousModeKey] = settings.isAnonymousMode
            preferences[notificationsKey] = settings.notificationsEnabled
            preferences[smartRemindersKey] = settings.smartRemindersEnabled
            preferences[emotionalSafetyKey] = settings.emotionalSafetyEnabled
            preferences[dataConsentKey] = settings.dataCollectionConsent
            preferences[biometricLockKey] = settings.biometricLockEnabled
            preferences[autoLockKey] = settings.autoLockEnabled
            preferences[stealthModeKey] = settings.stealthModeEnabled
        }
    }

    suspend fun updateSettings(settings: UserSettings) {
        context.dataStore.edit { preferences ->
            preferences[anonymousModeKey] = settings.isAnonymousMode
            preferences[notificationsKey] = settings.notificationsEnabled
            preferences[smartRemindersKey] = settings.smartRemindersEnabled
            preferences[emotionalSafetyKey] = settings.emotionalSafetyEnabled
            preferences[dataConsentKey] = settings.dataCollectionConsent
            preferences[biometricLockKey] = settings.biometricLockEnabled
            preferences[autoLockKey] = settings.autoLockEnabled
            preferences[stealthModeKey] = settings.stealthModeEnabled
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
            // Clear local preferences (Settings)
            context.dataStore.edit { it.clear() }
            
            // Note: Broader session cleanup and Auth signOut is now handled by LogoutCoordinator.
            // We only clear our own DataStore here for separation of concerns.
            
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    suspend fun deleteUserAccount(): Result<Unit> = deleteUserAccountInternal(skipRemoteFcmClear = false)

    private suspend fun deleteUserAccountInternal(skipRemoteFcmClear: Boolean): Result<Unit> {
        val userId = authRepository.currentUser.value?.uid ?: return Result.failure(Exception("Not logged in"))
        val coordinator = logoutCoordinator.get()
        coordinator.beginAccountDeletion(userId)

        return try {
            val sessionId = userSessionManager.localSessionId.first() ?: "UNKNOWN"
            val key = CleanupEventKey(targetUid = userId, sessionInstanceId = sessionId)

            // 1. Clear FCM token while the account is still authenticated and not yet marked pending deletion;
            //    if tombstone already exists during recovery, only delete the local token to avoid unauthorized Firestore writes.
            if (skipRemoteFcmClear) {
                authRepository.clearLocalFcmToken()
            } else {
                authRepository.clearFcmToken()
            }

            // 2. Persist the local deletion-pending UID
            maintenanceRepository.setPendingDeletion(userId)

            // 3. Purge private suppression subcollection documents BEFORE tombstone & activeSessionId invalidation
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

            // 4. Atomically read both documents before any writes, then create/verify PENDING_DELETION tombstone
            //    and invalidate activeSessionId in settings
            val tombstoneRef = firestore.collection("deleted_users").document(userId)
            val settingsRef = firestore.collection("users").document(userId).collection("private").document("settings")

            firestore.runTransaction { transaction ->
                val tombstoneDoc = transaction.get(tombstoneRef)
                val settingsDoc = transaction.get(settingsRef)

                if (!tombstoneDoc.exists()) {
                    val tombstoneData = mapOf(
                        "state" to "PENDING_DELETION",
                        "initiatedAt" to com.google.firebase.firestore.FieldValue.serverTimestamp()
                    )
                    transaction.set(tombstoneRef, tombstoneData)
                }
                if (settingsDoc.exists()) {
                    transaction.update(settingsRef, "activeSessionId", com.google.firebase.firestore.FieldValue.delete())
                }
            }.await()

            // 5. Delete the Firebase Authentication account (authoritative point of no return)
            authRepository.deleteCurrentUser().getOrThrow()
            coordinator.markAccountDeletionAuthDeleted(userId)

            // 6. Purge only the deleting account's pending Qualified Play records BEFORE Room is closed
            try {
                qualifiedPlayRepository.get().deletePlaysForUser(userId)
            } catch (e: Exception) {
                Log.e("SettingsRepository", "Failed to purge pending qualified plays during account deletion for $userId", e)
                throw e
            }

            // 7. Complete dedicated local account-deletion cleanup (purges account-scoped Room tables,
            //    drafts, media/cache files, DataStores, BlockStore, then closes Room and clears encryption key)
            val cleanupResult = coordinator.performAccountDeletionCleanup(key)
            if (!cleanupResult.isFullySuccessful) {
                throw IllegalStateException("Local cleanup incomplete: ${cleanupResult.status}")
            }

            // 8. Clear local deletion marker only after successful cleanup
            maintenanceRepository.setPendingDeletion(null)
            coordinator.markAccountDeletionCleanupCompleted(userId)

            Result.success(Unit)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Log.e("SettingsRepository", "Account deletion sequence failed", e)
            Result.failure(e)
        } finally {
            withContext(NonCancellable) {
                coordinator.endAccountDeletion(userId)
            }
        }
    }

    /**
     * Verifies that a PENDING_DELETION tombstone exists for [userId] in the deleted_users collection.
     */
    suspend fun verifyDeletionTombstone(userId: String): Result<Unit> {
        return try {
            val tombstoneRef = firestore.collection("deleted_users").document(userId)
            val tombstoneDoc = tombstoneRef.get().await()
            if (!tombstoneDoc.exists()) {
                return Result.failure(TombstoneMissingException(userId))
            }
            val state = tombstoneDoc.getString("state")
            if (state != "PENDING_DELETION" && state != "PENDING" && state != "DELETED") {
                return Result.failure(IllegalStateException("Account deletion tombstone has unexpected state: $state"))
            }
            Result.success(Unit)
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
            // 2. Confirm existing PENDING_DELETION tombstone is present and belongs to that UID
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
            withContext(NonCancellable) {
                coordinator.endAccountDeletion(currentUid)
            }
        }
    }
}
