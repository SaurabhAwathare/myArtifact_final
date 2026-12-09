package com.saurabh.artifact.worker

import android.content.Context
import androidx.hilt.work.HiltWorker
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.saurabh.artifact.audio.DraftDeletionManager
import com.saurabh.artifact.audio.MediaCache
import com.saurabh.artifact.audio.RetentionPolicy
import com.saurabh.artifact.data.local.AppDatabase
import com.saurabh.artifact.data.local.AppDatabaseHolder
import com.saurabh.artifact.data.local.DraftDao
import com.saurabh.artifact.data.local.ArtifactDao
import com.saurabh.artifact.data.local.UploadTaskDao
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.diagnostics.LogKeys
import com.saurabh.artifact.domain.auth.SessionConstants
import com.saurabh.artifact.model.ArtifactLifecycle
import com.saurabh.artifact.model.LocalCleanupStatus
import com.saurabh.artifact.repository.ArtifactRepository
import com.saurabh.artifact.util.StorageManager
import dagger.Lazy
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import androidx.room.withTransaction
import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import kotlinx.coroutines.withTimeout
import kotlin.time.Duration.Companion.seconds

/**
 * Background worker for reliable local file cleanup after an artifact is deleted
 * or when retention period expires.
 * 
 * Authoritatively owns the localCleanupStatus state machine and physical asset removal.
 */
@OptIn(UnstableApi::class)
@HiltWorker
class CleanupWorker @AssistedInject constructor(
    @Assisted private val context: Context,
    @Assisted params: WorkerParameters,
    private val draftDao: Lazy<DraftDao>,
    private val artifactDao: Lazy<ArtifactDao>,
    private val uploadTaskDao: Lazy<UploadTaskDao>,
    private val databaseHolder: Lazy<AppDatabaseHolder>,
    private val deletionManager: DraftDeletionManager,
    private val storageManager: StorageManager,
    private val artifactRepository: ArtifactRepository,
    private val authRepository: Lazy<com.saurabh.artifact.repository.AuthRepository>,
    private val maintenanceRepository: Lazy<com.saurabh.artifact.repository.MaintenanceRepository>,
    private val startupCoordinator: com.saurabh.artifact.startup.StartupCoordinator,
    private val diagnosticLogger: DiagnosticLogger,
    private val databaseAccessCoordinator: Lazy<com.saurabh.artifact.security.DatabaseAccessCoordinator>? = null
) : CoroutineWorker(context, params) {

    constructor(
        context: Context,
        params: WorkerParameters,
        draftDao: Lazy<DraftDao>,
        artifactDao: Lazy<ArtifactDao>,
        uploadTaskDao: Lazy<UploadTaskDao>,
        database: Lazy<AppDatabase>,
        deletionManager: DraftDeletionManager,
        storageManager: StorageManager,
        artifactRepository: ArtifactRepository,
        authRepository: Lazy<com.saurabh.artifact.repository.AuthRepository>,
        maintenanceRepository: Lazy<com.saurabh.artifact.repository.MaintenanceRepository>,
        startupCoordinator: com.saurabh.artifact.startup.StartupCoordinator,
        diagnosticLogger: DiagnosticLogger,
        databaseAccessCoordinator: Lazy<com.saurabh.artifact.security.DatabaseAccessCoordinator>? = null,
        _deprecatedMarker: Unit = Unit
    ) : this(
        context = context,
        params = params,
        draftDao = draftDao,
        artifactDao = artifactDao,
        uploadTaskDao = uploadTaskDao,
        databaseHolder = Lazy { AppDatabaseHolder.forTesting(database.get()) },
        deletionManager = deletionManager,
        storageManager = storageManager,
        artifactRepository = artifactRepository,
        authRepository = authRepository,
        maintenanceRepository = maintenanceRepository,
        startupCoordinator = startupCoordinator,
        diagnosticLogger = diagnosticLogger,
        databaseAccessCoordinator = databaseAccessCoordinator
    )

    override suspend fun doWork(): Result {
        // WORKER LOCK: Ensure database encryption and auth restoration are ready before proceeding
        try {
            withTimeout(30.seconds) {
                startupCoordinator.awaitComponent(com.saurabh.artifact.startup.StartupComponent.DATABASE)
            }
            authRepository.get().awaitAuthRestoration(10_000L)
        } catch (e: kotlinx.coroutines.TimeoutCancellationException) {
            diagnosticLogger.warn(
                DiagnosticCategory.WORKMANAGER, 
                "CLEANUP_DATABASE_TIMEOUT", 
                mapOf("reason" to "database_locked_recovery")
            )
            return Result.retry()
        }

        val isEmergency = inputData.getBoolean(KEY_EMERGENCY_MODE, false)
        
        if (isEmergency) {
            return performEmergencyCleanup()
        }

        val artifactId = inputData.getString(KEY_ARTIFACT_ID) ?: return Result.failure()
        val purgeRemote = inputData.getBoolean(KEY_PURGE_REMOTE, false)
        
        diagnosticLogger.info(
            DiagnosticCategory.WORKMANAGER, 
            "CLEANUP_STARTED", 
            mapOf(LogKeys.ARTIFACT_ID to artifactId, "purgeRemote" to purgeRemote)
        )
        
        return try {
            // 1. Find the draft in local database (Robust Lookup - System Agnostic for Maintenance)
            var draft = draftDao.get().internalGetDraftByIdAgnostic(artifactId)
            if (draft == null) {
                draft = draftDao.get().internalGetDraftByArtifactIdAgnostic(artifactId)
            }
            
            if (draft == null) {
                // This is an expected idempotent condition. The draft may have been removed already.
                diagnosticLogger.info(
                    DiagnosticCategory.WORKMANAGER, 
                    "CLEANUP_DRAFT_NOT_FOUND", 
                    mapOf(LogKeys.ARTIFACT_ID to artifactId, "reason" to "idempotent_skip")
                )
                // Also ensure feed record is gone even if draft record is missing
                artifactDao.get().deleteById(artifactId)
                return Result.success()
            }

            // AUTHORITATIVE OWNERSHIP GATE (INITIAL CHECK)
            val authenticatedUid = authRepository.get().currentUserId
            val pendingDeletionUid = maintenanceRepository.get().getPendingDeletionUid()

            val isAuthorized = (authenticatedUid.isNotEmpty() && authenticatedUid == draft.userId) ||
                    (authenticatedUid.isEmpty() && pendingDeletionUid != null && pendingDeletionUid.isNotEmpty() && pendingDeletionUid == draft.userId)

            if (!isAuthorized) {
                diagnosticLogger.warn(
                    DiagnosticCategory.WORKMANAGER,
                    "CLEANUP_UNAUTHORIZED_ACCOUNT_MISMATCH",
                    mapOf(
                        LogKeys.ARTIFACT_ID to artifactId,
                        "draftOwner" to draft.userId,
                        "authenticatedUid" to authenticatedUid,
                        "pendingDeletionUid" to (pendingDeletionUid ?: ""),
                        "reason" to "wrong_account_ownership"
                    )
                )
                // Safe abort: wrong account execution must not mutate another user's draft or execute destructive side effects
                return Result.failure()
            }

            val authorizedUid = if (authenticatedUid.isNotEmpty()) authenticatedUid else pendingDeletionUid!!

            // 2. Wrap physical purge and state transitions inside DatabaseAccessCoordinator lease for user
            val coordinator = databaseAccessCoordinator?.get()
            if (coordinator != null) {
                coordinator.withAccess(userId = authorizedUid) {
                    executeCleanupPurge(draft, artifactId, purgeRemote)
                }
            } else {
                executeCleanupPurge(draft, artifactId, purgeRemote)
            }
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            if (e is com.saurabh.artifact.security.DatabaseLockedException) {
                diagnosticLogger.warn(
                    DiagnosticCategory.WORKMANAGER,
                    "CLEANUP_DATABASE_LOCKED",
                    mapOf(LogKeys.ARTIFACT_ID to artifactId, "reason" to (e.message ?: "database_locked"))
                )
                return Result.failure()
            }
            diagnosticLogger.error(DiagnosticCategory.WORKMANAGER, "CLEANUP_FAILED", mapOf(LogKeys.ARTIFACT_ID to artifactId), e)
            
            // 6. Handle Retries with Ownership Protection
            val draft = draftDao.get().internalGetDraftByIdAgnostic(artifactId) 
                ?: draftDao.get().internalGetDraftByArtifactIdAgnostic(artifactId)
            
            if (draft != null) {
                if (isOwnershipValid(draft.userId)) {
                    val newRetryCount = draft.cleanupRetryCount + 1
                    if (newRetryCount >= MAX_RETRIES) {
                        draftDao.get().updateLocalCleanupStatus(draft.id, draft.userId, LocalCleanupStatus.FAILED_TERMINAL)
                        return Result.failure()
                    } else {
                        draftDao.get().updateCleanupRetryCount(draft.id, draft.userId, newRetryCount)
                        draftDao.get().updateLocalCleanupStatus(draft.id, draft.userId, LocalCleanupStatus.FAILED_RETRYABLE)
                        return Result.retry()
                    }
                } else {
                    val currentUid = authRepository.get().currentUserId
                    diagnosticLogger.warn(
                        DiagnosticCategory.WORKMANAGER,
                        "CLEANUP_RETRY_SKIPPED_WRONG_ACCOUNT",
                        mapOf(LogKeys.ARTIFACT_ID to artifactId, "draftOwner" to draft.userId, "currentUid" to currentUid)
                    )
                    return Result.failure()
                }
            }
            Result.failure()
        }
    }

    private suspend fun executeCleanupPurge(
        draft: com.saurabh.artifact.data.local.ArtifactDraftEntity,
        artifactId: String,
        purgeRemote: Boolean
    ): Result {
        // Ensure remote deletion is complete for published artifacts
        // Only perform remote delete if explicitly requested (Manual Delete path)
        if (purgeRemote && draft.remoteArtifactId != null) {
            if (!isOwnershipValid(draft.userId)) {
                return handleSessionChangedAbort("before_remote_delete", artifactId, draft.userId)
            }

            diagnosticLogger.info(DiagnosticCategory.WORKMANAGER, "CLEANUP_REMOTE_VERIFY", mapOf(LogKeys.ARTIFACT_ID to artifactId))
            val remoteResult = artifactRepository.performRemoteDelete(draft.remoteArtifactId)
            if (remoteResult.isFailure) {
                diagnosticLogger.warn(DiagnosticCategory.WORKMANAGER, "CLEANUP_REMOTE_RETRY_FAILED", mapOf(LogKeys.ARTIFACT_ID to artifactId))
                if (!isOwnershipValid(draft.userId)) {
                    return handleSessionChangedAbort("after_remote_delete_failure", artifactId, draft.userId)
                }
                val newRetryCount = draft.cleanupRetryCount + 1
                if (newRetryCount >= MAX_RETRIES) {
                    draftDao.get().updateLocalCleanupStatus(draft.id, draft.userId, LocalCleanupStatus.FAILED_TERMINAL)
                    return Result.failure()
                } else {
                    draftDao.get().updateCleanupRetryCount(draft.id, draft.userId, newRetryCount)
                    draftDao.get().updateLocalCleanupStatus(draft.id, draft.userId, LocalCleanupStatus.FAILED_RETRYABLE)
                    return Result.retry()
                }
            }
        } else if (!purgeRemote && draft.remoteArtifactId != null) {
            // Retention Cleanup path: Explicitly avoid remote deletion
            diagnosticLogger.info(
                DiagnosticCategory.WORKMANAGER, 
                "CLEANUP_REMOTE_SKIP_RETENTION", 
                mapOf(LogKeys.ARTIFACT_ID to artifactId)
            )
        }

        // 3. Transition to CLEANING state
        if (!isOwnershipValid(draft.userId)) {
            return handleSessionChangedAbort("before_status_cleaning", artifactId, draft.userId)
        }
        draftDao.get().updateLocalCleanupStatus(draft.id, draft.userId, LocalCleanupStatus.CLEANING)

        // 4. Authoritative physical purge
        val currentUid = authRepository.get().currentUserId
        diagnosticLogger.info(DiagnosticCategory.WORKMANAGER, "CLEANUP_OWNERSHIP_CHECK", mapOf("draftId" to draft.id, "draftOwner" to draft.userId, "currentUid" to currentUid))
        if (!isOwnershipValid(draft.userId)) {
            return handleSessionChangedAbort("before_physical_purge", artifactId, draft.userId)
        }
        deletionManager.performPhysicalPurge(draft)

        // 5. Purge MediaCache if URL is present
        if (!isOwnershipValid(draft.userId)) {
            return handleSessionChangedAbort("before_media_cache_eviction", artifactId, draft.userId)
        }
        MediaCache.removeResource(draft.uploadedAudioUrl)

        // 6. Hard Delete: Finalize state and remove DB records
        if (!isOwnershipValid(draft.userId)) {
            return handleSessionChangedAbort("before_db_hard_delete", artifactId, draft.userId)
        }
        databaseHolder.get().getDatabase().withTransaction {
            draftDao.get().updateLocalCleanupStatus(draft.id, draft.userId, LocalCleanupStatus.COMPLETED)
            uploadTaskDao.get().deleteByDraftId(draft.id)
            artifactDao.get().deleteById(artifactId) // Clear feed record
            draftDao.get().deleteById(draft.id, draft.userId)
        }

        diagnosticLogger.info(DiagnosticCategory.WORKMANAGER, "CLEANUP_SUCCESS", mapOf(LogKeys.ARTIFACT_ID to artifactId))
        return Result.success()
    }

    private suspend fun isOwnershipValid(draftUserId: String): Boolean {
        val currentUid = authRepository.get().currentUserId
        val pendingUid = maintenanceRepository.get().getPendingDeletionUid()
        return (currentUid.isNotEmpty() && currentUid == draftUserId) ||
                (currentUid.isEmpty() && pendingUid != null && pendingUid.isNotEmpty() && pendingUid == draftUserId)
    }

    private fun handleSessionChangedAbort(phase: String, artifactId: String, draftUserId: String): Result {
        diagnosticLogger.warn(
            DiagnosticCategory.WORKMANAGER,
            "CLEANUP_ABORTED_SESSION_CHANGED",
            mapOf(LogKeys.ARTIFACT_ID to artifactId, "phase" to phase, "draftOwner" to draftUserId)
        )
        return Result.failure()
    }

    private suspend fun performEmergencyCleanup(): Result {
        diagnosticLogger.info(DiagnosticCategory.STORAGE, "EMERGENCY_CLEANUP_STARTED")
        
        val availableMb = storageManager.availableStorageMb
        if (availableMb > RetentionPolicy.EMERGENCY_STORAGE_THRESHOLD_MB) {
            diagnosticLogger.debug(DiagnosticCategory.STORAGE, "EMERGENCY_CLEANUP_SKIPPED", mapOf("availableMb" to availableMb))
            return Result.success()
        }

        return try {
            // Find all published artifacts that still have local files
            val publishedDrafts = draftDao.get().getDraftsByLifecycleAgnostic(ArtifactLifecycle.PUBLISHED)
            diagnosticLogger.info(DiagnosticCategory.STORAGE, "EMERGENCY_CLEANUP_PURGING", mapOf("count" to publishedDrafts.size))
            
            publishedDrafts.forEach { draft ->
                val coordinator = databaseAccessCoordinator?.get()
                val purgeBlock = suspend {
                    deletionManager.performPhysicalPurge(draft)
                }
                if (coordinator != null) {
                    coordinator.withAccess(userId = draft.userId) { purgeBlock() }
                } else {
                    purgeBlock()
                }
            }
            
            diagnosticLogger.info(DiagnosticCategory.STORAGE, "EMERGENCY_CLEANUP_SUCCESS")
            Result.success()
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            diagnosticLogger.error(DiagnosticCategory.STORAGE, "EMERGENCY_CLEANUP_FAILED", throwable = e)
            Result.retry()
        }
    }

    companion object {
        const val KEY_ARTIFACT_ID = "artifact_id"
        const val KEY_EMERGENCY_MODE = "emergency_mode"
        const val KEY_PURGE_REMOTE = "purge_remote"
        private const val MAX_RETRIES = 5
    }
}
