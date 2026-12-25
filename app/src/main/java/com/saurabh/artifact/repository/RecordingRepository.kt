package com.saurabh.artifact.repository

import androidx.room.withTransaction
import androidx.work.WorkInfo
import androidx.work.WorkManager
import com.saurabh.artifact.util.WorkNames
import androidx.lifecycle.asFlow
import com.saurabh.artifact.audio.ArtifactCleanupManager
import com.saurabh.artifact.audio.LocalDraftManager
import com.saurabh.artifact.audio.WavHeaderUtils
import com.saurabh.artifact.audio.WavRecoveryManager
import com.saurabh.artifact.data.local.AppDatabaseHolder
import com.saurabh.artifact.data.local.ArtifactDraftEntity
import com.saurabh.artifact.data.local.DraftDao
import com.saurabh.artifact.data.local.UserSessionManager
import com.saurabh.artifact.security.DatabaseAccessCoordinator
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.diagnostics.LogKeys
import com.saurabh.artifact.model.*
import android.media.MediaMetadataRetriever
import com.saurabh.artifact.domain.PublishingOrchestrator
import dagger.Lazy
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.withContext
import java.io.File
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class RecordingRepository @Inject constructor(
    private val draftDao: Lazy<DraftDao>,
    private val userRepository: UserRepository,
    private val localDraftManager: LocalDraftManager,
    private val wavRecoveryManager: WavRecoveryManager,
    private val cleanupManager: ArtifactCleanupManager,
    private val userSessionManager: UserSessionManager,
    private val databaseHolder: Lazy<AppDatabaseHolder>,
    private val diagnosticLogger: DiagnosticLogger,
    private val publishingOrchestrator: Lazy<PublishingOrchestrator>,
    private val databaseAccessCoordinator: Lazy<DatabaseAccessCoordinator>? = null,
    private val artifactRepository: Lazy<ArtifactRepository>? = null
) {
    constructor(
        draftDao: dagger.Lazy<DraftDao>,
        userRepository: UserRepository,
        localDraftManager: LocalDraftManager,
        wavRecoveryManager: WavRecoveryManager,
        cleanupManager: ArtifactCleanupManager,
        userSessionManager: UserSessionManager,
        draftsDatabase: dagger.Lazy<com.saurabh.artifact.data.local.AppDatabase>,
        diagnosticLogger: DiagnosticLogger,
        publishingOrchestrator: Lazy<PublishingOrchestrator>,
        databaseAccessCoordinator: dagger.Lazy<com.saurabh.artifact.security.DatabaseAccessCoordinator>? = null,
        artifactRepository: dagger.Lazy<ArtifactRepository>? = null,
        _deprecatedMarker: Unit = Unit
    ) : this(
        draftDao = draftDao,
        userRepository = userRepository,
        localDraftManager = localDraftManager,
        wavRecoveryManager = wavRecoveryManager,
        cleanupManager = cleanupManager,
        userSessionManager = userSessionManager,
        databaseHolder = dagger.Lazy { com.saurabh.artifact.data.local.AppDatabaseHolder.forTesting(draftsDatabase.get()) },
        diagnosticLogger = diagnosticLogger,
        publishingOrchestrator = publishingOrchestrator,
        databaseAccessCoordinator = databaseAccessCoordinator,
        artifactRepository = artifactRepository
    )
    
    suspend fun createDraft(
        id: String,
        path: String,
        durationMs: Long,
        checksum: String? = null,
        isEncrypted: Boolean = false,
        mimeType: String = "audio/wav",
        promptId: String? = null,
        chapters: List<ArtifactChapter> = emptyList()
    ): Result<String> = withContext(Dispatchers.IO) {
        try {
            val currentUserId = userRepository.getCurrentUserId() 
                ?: return@withContext Result.failure(AppError.Unauthenticated())

            val deletionStatus = userSessionManager.rawPreferences.firstOrNull()?.get(UserSessionManager.PreferencesKeys.DELETION_REQUEST_STATUS)
            if (deletionStatus == "DRAINING" || deletionStatus == "COMPLETED" || deletionStatus == "DELETED") {
                diagnosticLogger.warn(
                    DiagnosticCategory.RECORDER,
                    "CREATE_DRAFT_REJECTED_DRAINING",
                    mapOf("id" to id, "status" to deletionStatus)
                )
                return@withContext Result.failure(Exception("Account deletion in progress. Recording and draft creation are disabled."))
            }

            val draft = ArtifactDraftEntity(
                id = id,
                userId = currentUserId,
                localAudioPath = path,
                rawPcmPath = path, // Track durable source
                durationMs = durationMs,
                checksum = checksum,
                isEncrypted = isEncrypted,
                uploadFormatVersion = 2, // Current version for new recordings
                lifecycle = if (durationMs > 0) ArtifactLifecycle.REVIEW_REQUIRED else ArtifactLifecycle.RECORDING,
                mimeType = mimeType,
                promptId = promptId,
                chapters = chapters,
                status = DraftStatus(
                    publication = SyncStatus.LocalOnly
                ),
                createdAt = System.currentTimeMillis(),
                updatedAt = System.currentTimeMillis()
            )
            
            // Phase 11: Write ownership manifest to filesystem for resilience
            localDraftManager.writeManifest(
                draftId = id, 
                userId = currentUserId, 
                createdAt = draft.createdAt, 
                mimeType = mimeType,
                title = null,
                emotion = null,
                promptId = promptId,
                chapters = chapters
            ).getOrThrow()
            
            draftDao.get().insert(draft)
            
            Result.success(id)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun updateRecordingProgress(
        id: String,
        durationMs: Long,
        amplitudes: List<Float>,
        durableBytes: Long = 0
    ): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            draftDao.get().updateRecordingCheckpoint(
                id = id,
                userId = userId,
                durationMs = durationMs,
                amplitudes = amplitudes,
                checkpointTimestamp = System.currentTimeMillis(),
                durableBytes = durableBytes
            )
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    fun observeDrafts(): Flow<List<ArtifactDraftEntity>> {
        val userId = userRepository.getCurrentUserId() ?: return flowOf(emptyList())
        return draftDao.get().observeDrafts(userId)
    }

    fun observeDraft(id: String): Flow<ArtifactDraftEntity?> {
        val userId = userRepository.getCurrentUserId() ?: return flowOf(null)
        return draftDao.get().observeDraftById(id, userId)
            .distinctUntilChanged()
            .onEach { draft ->
                if (draft != null) {
                    diagnosticLogger.trace(
                        DiagnosticCategory.DATABASE,
                        "DRAFT_OBSERVE_EMISSION",
                        mapOf(
                            LogKeys.DRAFT_ID to draft.id,
                            "lifecycle" to draft.lifecycle.name,
                            "reviewProgress" to draft.reviewProgress
                        )
                    )
                } else {
                    diagnosticLogger.trace(DiagnosticCategory.DATABASE, "DRAFT_OBSERVE_NULL", mapOf(LogKeys.DRAFT_ID to id))
                }
            }
    }

    suspend fun getDraft(id: String): Result<ArtifactDraftEntity> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            val draft = draftDao.get().getDraftById(id, userId)
            if (draft != null) {
                Result.success(draft)
            } else {
                Result.failure(AppError.NotFound("Draft", id))
            }
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun getDraftByPath(path: String): Result<ArtifactDraftEntity> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            val draft = draftDao.get().getDraftByPath(path, userId)
            if (draft != null) {
                Result.success(draft)
            } else {
                Result.failure(AppError.NotFound("Draft", path))
            }
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun updateDraft(draft: ArtifactDraftEntity): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            draftDao.get().update(draft.copy(updatedAt = System.currentTimeMillis()))
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun renameDraft(id: String, newTitle: String?): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            val trimmedTitle = newTitle?.trim()
            if (trimmedTitle != null && (trimmedTitle.isEmpty() || trimmedTitle.length > 70)) {
                return@withContext Result.failure(AppError.InvalidInput("Title length must be 1-70 characters"))
            }
            
            draftDao.get().updateTitle(id, userId, trimmedTitle)
            
            // R089: Sync metadata to filesystem manifest for recovery resilience
            draftDao.get().getDraftById(id, userId)?.let { draft ->
                localDraftManager.writeManifest(
                    draftId = draft.id,
                    userId = userId,
                    createdAt = draft.createdAt,
                    mimeType = draft.mimeType,
                    title = draft.title,
                    emotion = draft.emotion,
                    promptId = draft.promptId
                ).getOrThrow()
            }

            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun updateDraftMetadata(id: String, title: String?, emotions: List<Emotion>): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            val primaryEmotion = emotions.firstOrNull()
            draftDao.get().updateMetadata(id, userId, title, primaryEmotion, emotions)

            // R089: Sync metadata to filesystem manifest
            draftDao.get().getDraftById(id, userId)?.let { draft ->
                localDraftManager.writeManifest(
                    draftId = draft.id,
                    userId = userId,
                    createdAt = draft.createdAt,
                    mimeType = draft.mimeType,
                    title = draft.title,
                    emotion = draft.emotion,
                    emotions = draft.emotions,
                    promptId = draft.promptId
                ).getOrThrow()
            }

            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun updateDraftMetadata(id: String, title: String?, emotion: Emotion?): Result<Unit> {
        return updateDraftMetadata(id, title, if (emotion != null) listOf(emotion) else emptyList())
    }

    suspend fun updateLifecycle(id: String, lifecycle: ArtifactLifecycle, isRecovery: Boolean = false): Result<Unit> = withContext(Dispatchers.IO) {
        diagnosticLogger.debug(
            DiagnosticCategory.DATABASE,
            "DRAFT_LIFECYCLE_UPDATE",
            mapOf(LogKeys.DRAFT_ID to id, "lifecycle" to lifecycle.name, "isRecovery" to isRecovery)
        )
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            draftDao.get().updateLifecycle(id, userId, lifecycle, isRecovery = isRecovery)
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun markReviewStepCompleted(id: String): Result<Unit> = withContext(Dispatchers.IO) {
        diagnosticLogger.debug(
            DiagnosticCategory.DATABASE,
            "MARK_REVIEW_STEP_COMPLETED",
            mapOf(LogKeys.DRAFT_ID to id)
        )
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            draftDao.get().markReviewStepCompleted(id, userId)
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun finalizeProcessing(id: String): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            draftDao.get().finalizeProcessing(id, userId)
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun updateStudioState(
        id: String,
        title: Boolean,
        emotion: Boolean,
        approval: Boolean
    ): Result<Unit> = withContext(Dispatchers.IO) {
        diagnosticLogger.debug(
            DiagnosticCategory.DATABASE,
            "DRAFT_STUDIO_STATE_UPDATE",
            mapOf(LogKeys.DRAFT_ID to id, "title" to title, "emotion" to emotion, "approval" to approval)
        )
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            draftDao.get().updateStudioState(id, userId, title, emotion, approval)
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    /**
     * Atomically finalizes a recording session according to the
     * [Publishing Flow Invariants](file:///docs/architecture/PublishingFlowInvariants.md).
     *
     * This method is idempotent: if the draft is already beyond the RECORDING stage
     * with identical duration/bytes, it performs no action.
     *
     * It ensures durationMs, durableBytes, lifecycle, and updatedAt are updated in one transaction.
     */
    suspend fun finalizeRecording(
        id: String,
        durationMs: Long,
        durableBytes: Long,
        targetLifecycle: ArtifactLifecycle = ArtifactLifecycle.REVIEW_REQUIRED
    ): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            val coordinator = databaseAccessCoordinator?.get()
            val transactionBlock = suspend {
                databaseHolder.get().getDatabase().withTransaction {
                    val existing = draftDao.get().getDraftById(id, userId) ?: throw Exception("Draft not found")

                    // Idempotency check: Don't regress or duplicate work if data already matches
                    val isSameState = existing.lifecycle == targetLifecycle && 
                                     existing.durationMs == durationMs && 
                                     existing.durableBytes == durableBytes
                    
                    if (isSameState) return@withTransaction

                    if (!existing.lifecycle.canTransitionTo(targetLifecycle)) {
                        // Block the transition if it's a regression
                        throw Exception("Cannot finalize recording: Invalid transition from ${existing.lifecycle} to $targetLifecycle")
                    }

                    // Update all finalization fields together
                    val updated = existing.copy(
                        durationMs = durationMs,
                        durableBytes = durableBytes,
                        lifecycle = targetLifecycle,
                        updatedAt = System.currentTimeMillis()
                    )
                    draftDao.get().update(updated)
                }
            }
            if (coordinator != null) {
                coordinator.withAccess { transactionBlock() }
            } else {
                transactionBlock()
            }
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun recoverInterruptedDrafts(): Result<List<ArtifactDraftEntity>> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.success(emptyList())
            
            diagnosticLogger.info(DiagnosticCategory.RECORDING, "INTERRUPTED_DRAFTS_RECOVERY_STARTED", mapOf(LogKeys.USER_ID to userId))
            
            // Phase 11: Filesystem Discovery (Metadata Resilience)
            // Attempt to re-index any drafts that exist on disk but are missing from the DB.
            reindexOrphanedDrafts(userId)

            val now = System.currentTimeMillis()
            
            // Phase 10: Active Draft Protection - Never recover the draft currently in use.
            val activeDraftId = userSessionManager.activeDraftId.first()

            // 1. Recover interrupted recordings (RECORDING lifecycle)
            val recordings = draftDao.get().getActiveRecordings(userId)
            val interrupted = mutableListOf<ArtifactDraftEntity>()
            
            recordings.forEach { draft ->
                // CRITICAL: Skip the active recording even if metadata is stale (e.g. long AAC session)
                if (draft.id == activeDraftId) return@forEach

                // If no checkpoint for > 10s, consider it interrupted
                if ((now - draft.lastCheckpointTimestamp) > 10_000) {
                    val file = File(draft.localAudioPath)
                    
                    // Durability Drift Logging
                    if (file.exists()) {
                        val drift = file.length() - draft.durableBytes
                        if (drift < 0) {
                            diagnosticLogger.error(
                                DiagnosticCategory.RECORDING,
                                "RECOVERY_SILENT_TRUNCATION",
                                mapOf(LogKeys.DRAFT_ID to draft.id, "expectedBytes" to draft.durableBytes, "actualBytes" to file.length())
                            )
                        } else {
                            diagnosticLogger.debug(
                                DiagnosticCategory.RECORDING,
                                "RECOVERY_DRIFT_DETECTED",
                                mapOf(LogKeys.DRAFT_ID to draft.id, "driftBytes" to drift)
                            )
                        }
                    }

                    // Phase 10: Format-Aware Recovery
                    val isWav = draft.mimeType == "audio/wav" || draft.localAudioPath.endsWith(".wav", ignoreCase = true)
                    
                    val recoveryInfo = if (isWav) {
                        val recoveryResult = wavRecoveryManager.recover(file, lastDurableBytes = draft.durableBytes)
                        
                        val (lifecycle, status) = when (recoveryResult) {
                            WavRecoveryManager.RecoveryResult.REPAIRED,
                            WavRecoveryManager.RecoveryResult.FULLY_RECOVERED,
                            WavRecoveryManager.RecoveryResult.TRUNCATED -> 
                                ArtifactLifecycle.REVIEW_REQUIRED to ProcessingStatus.Idle
                            else -> 
                                ArtifactLifecycle.DELETED to ProcessingStatus.Failed
                        }

                        val audioBytes = file.length() - WavHeaderUtils.HEADER_SIZE
                        val duration = WavHeaderUtils.calculateDurationMs(
                            audioDataLength = audioBytes.coerceAtLeast(0),
                            sampleRate = 44100,
                            channels = 1,
                            bitsPerSample = 16
                        )
                        
                        RecoveryInfo(lifecycle, status, duration, audioBytes.coerceAtLeast(0))
                    } else {
                        // AAC/M4A Path - Non-destructive metadata check
                        val (lifecycle, status, duration) = recoverAAC(file, draft.durableBytes)
                        RecoveryInfo(lifecycle, status, duration, file.length())
                    }

                    val updated = draft.copy(
                        status = draft.status.copy(processing = recoveryInfo.status),
                        lifecycle = recoveryInfo.lifecycle,
                        durationMs = if (recoveryInfo.lifecycle != ArtifactLifecycle.DELETED) recoveryInfo.duration else draft.durationMs,
                        durableBytes = if (recoveryInfo.lifecycle != ArtifactLifecycle.DELETED) recoveryInfo.durableBytes else draft.durableBytes,
                        updatedAt = System.currentTimeMillis()
                    )
                    draftDao.get().update(updated, isRecovery = true)
                    interrupted.add(updated)
                    
                    diagnosticLogger.info(
                        DiagnosticCategory.RECORDING,
                        "RECOVERY_DRAFT_PROCESSED",
                        mapOf(LogKeys.DRAFT_ID to draft.id, "format" to (if (isWav) "WAV" else "AAC"), "newLifecycle" to recoveryInfo.lifecycle.name)
                    )
                }
            }

            // 2. Recover stalled processing (PROCESSING lifecycle)
            val processingDrafts = draftDao.get().getDraftsByLifecycle(ArtifactLifecycle.PROCESSING, userId)
            processingDrafts.forEach { draft ->
                val isStale = (now - draft.updatedAt) > STALE_PROCESSING_TIMEOUT_MS
                val isCooldownOver = (now - draft.lastRecoveryAttemptAt) > RECOVERY_COOLDOWN_MS
                
                if (isStale && isCooldownOver) {
                    diagnosticLogger.info(DiagnosticCategory.RECORDING, "RECOVERY_STALLED_PROCESSING", mapOf(LogKeys.DRAFT_ID to draft.id))
                    interrupted.add(draft)
                }
            }

            // 3. Storage Reconciliation
            try {
                val allDrafts = draftDao.get().getAllDrafts()
                localDraftManager.reconcileStorage(allDrafts)
                
                // Trigger emergency cleanup if storage is critically low
                cleanupManager.triggerEmergencyCleanup()

                // 4. Authoritative cleanup for DELETING drafts
                val deletingDrafts = draftDao.get().getDraftsByLifecycle(ArtifactLifecycle.DELETING, userId)
                deletingDrafts.forEach { draft ->
                    diagnosticLogger.debug(DiagnosticCategory.RECORDING, "RECOVERY_RESUMING_DELETION", mapOf(LogKeys.DRAFT_ID to draft.id))
                    cleanupManager.deleteDraft(draft.id)
                }

                // 5. Purge Genuinely Abandoned Zombies
                // This runs AFTER recovery attempts to ensure recordings with data are preserved.
                purgeZombieDrafts()
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.RECORDING, "RECOVERY_CLEANUP_FAILED", throwable = e)
            }

            Result.success(interrupted)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.RECORDING, "RECOVERY_FATAL_ERROR", throwable = e)
            Result.failure(AppError.from(e))
        }
    }

    /**
     * Updates the recovery attempt timestamp to prevent rapid retry loops.
     */
    suspend fun markRecoveryAttempt(id: String): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            val draft = draftDao.get().getDraftById(id, userId) ?: return@withContext Result.failure(AppError.NotFound("Draft", id))
            draftDao.get().update(draft.copy(lastRecoveryAttemptAt = System.currentTimeMillis()))
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    /**
     * Observes the recovery state of a specific draft.
     */
    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    fun observeRecoveryState(draftId: String, workManager: WorkManager): Flow<Boolean> {
        return observeDraft(draftId).map { draft ->
            if (draft == null) return@map false
            val hasRecoveryMetadata = draft.lifecycle == ArtifactLifecycle.PROCESSING && 
                                    draft.lastRecoveryAttemptAt > draft.updatedAt
            hasRecoveryMetadata
        }.flatMapLatest { isMarkedRecovering ->
            if (!isMarkedRecovering) return@flatMapLatest flowOf(value = false)
            workManager.getWorkInfosForUniqueWorkLiveData(WorkNames.forProcessing(draftId)).asFlow().map { workInfos ->
                workInfos.any { it.state == WorkInfo.State.ENQUEUED || it.state == WorkInfo.State.RUNNING }
            }
        }
    }

    /**
     * Identifies and purges "zombie" drafts: abandoned recordings with no duration/data.
     * 
     * Phase 10: Active Draft Protection - Never purges the draft currently in use.
     */
    private suspend fun purgeZombieDrafts() {
        val now = System.currentTimeMillis()
        val zombieThreshold = 30 * 60 * 1000L // 30 minutes
        
        // Safety: Retrieve the active session ID to prevent purging active recordings
        val activeDraftId = userSessionManager.activeDraftId.first()

        // Purge is system-wide maintenance (unfiltered)
        val activeDrafts = draftDao.get().getAllDrafts().filter {
            it.lifecycle == ArtifactLifecycle.RECORDING || it.lifecycle == ArtifactLifecycle.PROCESSING 
        }
        
        activeDrafts.forEach { draft ->
            // CRITICAL: Skip the active recording even if metadata is stale (e.g. long AAC session)
            if (draft.id == activeDraftId) return@forEach

            val isZombieCandidate = draft.durationMs == 0L || draft.durableBytes == 0L
            val isOldEnough = (now - draft.updatedAt) > zombieThreshold
            
            if (isZombieCandidate && isOldEnough) {
                diagnosticLogger.info(DiagnosticCategory.RECORDING, "PURGING_ZOMBIE_DRAFT", mapOf(LogKeys.DRAFT_ID to draft.id, "lifecycle" to draft.lifecycle.name))
                cleanupManager.deleteDraft(draft.id)
            }
        }
    }

    /**
     * Identifies draft directories on the filesystem that lack database metadata
     * and re-inserts them if they possess a valid encrypted ownership manifest.
     */
    private suspend fun reindexOrphanedDrafts(userId: String) {
        val knownIds = draftDao.get().getAllDraftsByUserId(userId).map { it.id }.toSet()
        val orphanedIds = localDraftManager.findOrphanedDraftDirectories(knownIds)
        
        if (orphanedIds.isEmpty()) return
        
        diagnosticLogger.info(DiagnosticCategory.RECORDING, "REINDEX_SCAN_STARTED", mapOf("orphanedCount" to orphanedIds.size))
        
        orphanedIds.forEach { draftId ->
            try {
                val manifest = localDraftManager.readManifest(draftId)
                
                // STRICT OWNERSHIP VALIDATION: Authenticated UID must match the manifest.
                if (manifest != null && manifest.userId == userId) {
                    val wavFile = localDraftManager.createDraftFile(draftId, "wav")
                    val m4aFile = localDraftManager.createDraftFile(draftId, "m4a")
                    
                    val path = when {
                        m4aFile.exists() -> m4aFile.absolutePath
                        wavFile.exists() -> wavFile.absolutePath
                        else -> null
                    }
                    
                    if (path != null) {
                        // 1. Direct manifest check for confirmed publication
                        var isPublished = manifest.isPublished || manifest.remoteArtifactId != null
                        var remoteArtifactId = manifest.remoteArtifactId ?: draftId

                        // 2. Remote check if manifest does not contain confirmed publication info
                        if (!isPublished && artifactRepository != null) {
                            try {
                                val remoteResult = artifactRepository.get().getArtifact(draftId)
                                val remoteArtifact = remoteResult.getOrNull()
                                if (remoteArtifact != null && (remoteArtifact.status == ArtifactStatus.ACTIVE || remoteArtifact.status == ArtifactStatus.DRAFT)) {
                                    isPublished = true
                                    remoteArtifactId = remoteArtifact.id
                                    localDraftManager.markManifestAsPublished(draftId, remoteArtifactId)
                                }
                            } catch (e: Exception) {
                                // Safe handling: Unavailable connection MUST NOT be treated as proof that an artifact is published or unpublished
                                diagnosticLogger.warn(DiagnosticCategory.RECORDING, "REINDEX_REMOTE_CHECK_FAILED", mapOf(LogKeys.DRAFT_ID to draftId), e)
                            }
                        }

                        if (isPublished) {
                            diagnosticLogger.info(DiagnosticCategory.RECORDING, "PUBLISHED_DRAFT_REINDEXED", mapOf(LogKeys.DRAFT_ID to draftId))
                            val draft = ArtifactDraftEntity(
                                id = draftId,
                                userId = userId,
                                localAudioPath = path,
                                rawPcmPath = if (wavFile.exists()) path else null,
                                durationMs = 0,
                                mimeType = manifest.mimeType,
                                title = manifest.title,
                                emotion = manifest.emotion,
                                promptId = manifest.promptId,
                                isEncrypted = m4aFile.exists(),
                                uploadFormatVersion = 2,
                                lifecycle = ArtifactLifecycle.PUBLISHED,
                                remoteArtifactId = remoteArtifactId,
                                status = DraftStatus(publication = SyncStatus.Synced),
                                createdAt = manifest.createdAt,
                                updatedAt = System.currentTimeMillis()
                            )
                            draftDao.get().insert(draft)
                            return@forEach
                        }

                        diagnosticLogger.info(DiagnosticCategory.RECORDING, "DRAFT_REINDEXED", mapOf(LogKeys.DRAFT_ID to draftId))
                        
                        // Re-insert as active draft for legitimate unpublished recording.
                        val draft = ArtifactDraftEntity(
                            id = draftId,
                            userId = userId,
                            localAudioPath = path,
                            rawPcmPath = if (wavFile.exists()) path else null,
                            durationMs = 0,
                            mimeType = manifest.mimeType,
                            title = manifest.title,
                            emotion = manifest.emotion,
                            promptId = manifest.promptId,
                            isEncrypted = m4aFile.exists(),
                            uploadFormatVersion = 2,
                            lifecycle = ArtifactLifecycle.REVIEW_REQUIRED,
                            status = DraftStatus(publication = SyncStatus.LocalOnly),
                            createdAt = manifest.createdAt,
                            updatedAt = System.currentTimeMillis()
                        )
                        draftDao.get().insert(draft)
                        publishingOrchestrator.get().ensureProcessingActive(draftId)
                    }
                }
            } catch (e: Exception) {
                diagnosticLogger.warn(DiagnosticCategory.RECORDING, "REINDEX_FAILED", mapOf(LogKeys.DRAFT_ID to draftId), e)
            }
        }
    }

    private fun recoverAAC(file: File, lastDurableBytes: Long): Triple<ArtifactLifecycle, ProcessingStatus, Long> {
        if (!file.exists() || file.length() == 0L) {
            return Triple(ArtifactLifecycle.DELETED, ProcessingStatus.Failed, 0L)
        }

        // Safety check: if file is significantly smaller than last checkpoint, something is wrong
        if (file.length() < lastDurableBytes) {
            diagnosticLogger.warn(DiagnosticCategory.RECORDING, "AAC_RECOVERY_TRUNCATED", mapOf("file" to file.name, "expected" to lastDurableBytes, "actual" to file.length()))
        }

        val retriever = MediaMetadataRetriever()
        return try {
            retriever.setDataSource(file.absolutePath)
            val hasAudio = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO)
            val durationStr = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)
            val durationMs = durationStr?.toLong() ?: 0L

            if (hasAudio == "yes" && durationMs > 0) {
                Triple(ArtifactLifecycle.REVIEW_REQUIRED, ProcessingStatus.Idle, durationMs)
            } else {
                Triple(ArtifactLifecycle.DELETED, ProcessingStatus.Failed, 0L)
            }
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.RECORDING, "AAC_RECOVERY_FAILED", mapOf("file" to file.name), e)
            Triple(ArtifactLifecycle.DELETED, ProcessingStatus.Failed, 0L)
        } finally {
            try {
                retriever.release()
            } catch (_: Exception) {}
        }
    }

    private data class RecoveryInfo(
        val lifecycle: ArtifactLifecycle,
        val status: ProcessingStatus,
        val duration: Long,
        val durableBytes: Long
    )

    companion object {
        private const val STALE_PROCESSING_TIMEOUT_MS = 15 * 60 * 1000L
        private const val RECOVERY_COOLDOWN_MS = 5 * 60 * 1000L
    }
}
