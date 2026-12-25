package com.saurabh.artifact.repository

import androidx.room.withTransaction
import com.saurabh.artifact.data.local.*
import com.saurabh.artifact.data.mapper.DraftToArtifactMapper
import com.saurabh.artifact.diagnostics.ArtifactLogger
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.LogKeys
import com.saurabh.artifact.model.*
import com.saurabh.artifact.audio.AudioRedactor
import com.saurabh.artifact.util.WorkNames
import com.saurabh.artifact.util.WaveformProcessor
import com.saurabh.artifact.util.SecureString
import androidx.work.WorkManager
import dagger.Lazy
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext
import java.io.File
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class DraftRepository @Inject constructor(
    private val draftDao: Lazy<DraftDao>,
    private val uploadTaskDao: Lazy<UploadTaskDao>,
    private val databaseHolder: Lazy<AppDatabaseHolder>,
    private val draftToArtifactMapper: DraftToArtifactMapper,
    private val userRepository: UserRepository,
    private val databaseAccessCoordinator: Lazy<com.saurabh.artifact.security.DatabaseAccessCoordinator>? = null,
    private val audioRedactor: AudioRedactor = AudioRedactor(),
    private val publishingOrchestrator: Lazy<com.saurabh.artifact.domain.PublishingOrchestrator>? = null,
    private val workManager: Lazy<WorkManager>? = null,
    private val localDraftManager: Lazy<com.saurabh.artifact.audio.LocalDraftManager>? = null
) {
    constructor(
        draftDao: Lazy<DraftDao>,
        uploadTaskDao: Lazy<UploadTaskDao>,
        draftsDatabase: Lazy<AppDatabase>,
        draftToArtifactMapper: DraftToArtifactMapper,
        userRepository: UserRepository,
        databaseAccessCoordinator: Lazy<com.saurabh.artifact.security.DatabaseAccessCoordinator>? = null,
        audioRedactor: AudioRedactor = AudioRedactor(),
        publishingOrchestrator: Lazy<com.saurabh.artifact.domain.PublishingOrchestrator>? = null,
        workManager: Lazy<WorkManager>? = null,
        _deprecatedMarker: Unit = Unit
    ) : this(
        draftDao = draftDao,
        uploadTaskDao = uploadTaskDao,
        databaseHolder = Lazy { AppDatabaseHolder.forTesting(draftsDatabase.get()) },
        draftToArtifactMapper = draftToArtifactMapper,
        userRepository = userRepository,
        databaseAccessCoordinator = databaseAccessCoordinator,
        audioRedactor = audioRedactor,
        publishingOrchestrator = publishingOrchestrator,
        workManager = workManager,
        localDraftManager = null
    )

    private suspend fun <T> runInTransaction(block: suspend () -> T): T {
        val coordinator = databaseAccessCoordinator?.get()
        return if (coordinator != null) {
            coordinator.withAccess {
                databaseHolder.get().getDatabase().withTransaction { block() }
            }
        } else {
            databaseHolder.get().getDatabase().withTransaction { block() }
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

    fun observeDrafts(): Flow<List<ArtifactDraftEntity>> {
        val userId = userRepository.getCurrentUserId() ?: return flowOf(emptyList())
        return draftDao.get().observeDrafts(userId)
    }

    /**
     * Observes a single draft and maps it to a domain Artifact.
     * Combines with the user profile to ensure correct author identity.
     */
    fun observeDraftAsArtifact(id: String): Flow<Artifact?> {
        val currentUserId = userRepository.getCurrentUserId() ?: return flowOf(null)

        val optimizedDraftFlow = draftDao.get().observeDraftById(id, currentUserId)
            .distinctUntilChanged { old, new ->
                PlaybackKey.from(old) == PlaybackKey.from(new)
            }

        return combine(
            optimizedDraftFlow,
            userRepository.streamUserProfile(currentUserId)
        ) { draft, user ->
            if (draft == null || user == null || draft.lifecycle == ArtifactLifecycle.DELETING || draft.lifecycle == ArtifactLifecycle.DELETED) {
                null
            } else {
                val artifact = draftToArtifactMapper.map(
                    draft = draft,
                    author = AuthorSnapshot.fromUser(user),
                    fallbackTitle = "Untitled"
                )
                
                ArtifactLogger.d(
                    DiagnosticCategory.DATABASE, 
                    "TRANSCRIPT_DRAFT_EMITTED", 
                    mapOf(
                        LogKeys.DRAFT_ID to draft.id,
                        "segmentCount" to artifact.transcript.size
                    )
                )
                
                artifact
            }
        }
    }

    /**
     * Observes local drafts that are actively in progress (not yet published).
     */
    fun observeActiveDrafts(): Flow<List<ArtifactDraftEntity>> {
        return observeDrafts().map { drafts ->
            drafts.filter { 
                it.lifecycle != ArtifactLifecycle.PUBLISHED && 
                it.lifecycle != ArtifactLifecycle.READY_TO_PUBLISH 
            }
        }
    }

    /**
     * Observes drafts that are currently in the publishing pipeline.
     */
    fun observePublishingDrafts(): Flow<List<ArtifactDraftEntity>> {
        return observeDrafts().map { drafts ->
            drafts.filter { it.lifecycle == ArtifactLifecycle.READY_TO_PUBLISH }
                .sortedByDescending { it.updatedAt }
        }
    }

    /**
     * Observes the most relevant publishing/processing session for global UI progress indicators.
     * Centralizes the priority logic to ensure a single source of truth.
     */
    fun observeActivePublishingSessionWithUpload(): Flow<DraftWithUpload?> {
        return observeDraftsWithUploads().map { list ->
            // Priority 1: Actively publishing or finalizing (READY_TO_PUBLISH)
            val publishing = list.filter { it.draft.lifecycle == ArtifactLifecycle.READY_TO_PUBLISH }
                .maxByOrNull { it.draft.updatedAt }
            if (publishing != null) return@map publishing

            // Priority 2: Actively processing (RECORDING/PROCESSING)
            val processing = list.filter { 
                val sync = it.uploadTask?.status ?: it.draft.status.publication
                it.draft.lifecycle == ArtifactLifecycle.PROCESSING || 
                sync is SyncStatus.Uploading || 
                sync is SyncStatus.Finalizing 
            }.maxByOrNull { it.draft.updatedAt }
            
            processing
        }
    }

    fun observeAllUploadTasks(): Flow<List<UploadTaskEntity>> = uploadTaskDao.get().observeAllTasks()

    /**
     * Combined flow for UI to show drafts with their active upload progress.
     */
    fun observeDraftsWithUploads(): Flow<List<DraftWithUpload>> {
        return combine(observeDrafts(), observeAllUploadTasks()) { drafts, tasks ->
            val taskMap = tasks.associateBy { it.draftId }
            drafts.map { DraftWithUpload(it, taskMap[it.id]) }
        }
    }

    fun observeActiveDraftsWithUploads(): Flow<List<DraftWithUpload>> {
        return combine(observeActiveDrafts(), observeAllUploadTasks()) { drafts, tasks ->
            val taskMap = tasks.associateBy { it.draftId }
            drafts.map { DraftWithUpload(it, taskMap[it.id]) }
        }
    }

    fun observePublishingDraftsWithUploads(): Flow<List<DraftWithUpload>> {
        return combine(observePublishingDrafts(), observeAllUploadTasks()) { drafts, tasks ->
            val taskMap = tasks.associateBy { it.draftId }
            drafts.map { DraftWithUpload(it, taskMap[it.id]) }
        }
    }

    suspend fun prepareForPublishing(draftId: String, initialStatus: SyncStatus): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            runInTransaction {
                val draft = draftDao.get().getDraftById(draftId, userId) ?: throw Exception("Draft not found")
                
                // Concurrency Defense: Check for an existing active ownership lock.
                // We must not destroy a lock belonging to a currently running Service or Worker.
                val existingTask = uploadTaskDao.get().getTaskByDraftId(draftId)
                val isAlreadyOwned = existingTask != null && 
                                    existingTask.owner != null && 
                                    existingTask.status !is SyncStatus.Failed

                // 1. Calculate actual size for early progress accuracy
                val actualSize = File(draft.frozenAudioPath ?: draft.localAudioPath).length()

                // 2. Update Draft lifecycle to locking state
                draftDao.get().updateStatusAndLifecycle(draftId, userId, draft.status.copy(publication = initialStatus), ArtifactLifecycle.READY_TO_PUBLISH)

                // Sync the actual size to the main draft table too
                draftDao.get().updateSyncProgress(draftId, userId, 0, actualSize, draft.uploadSessionUri)
                
                // 3. Initialize or Update the separated upload task
                if (!isAlreadyOwned) {
                    // Safe to (re)initialize since no active owner is holding the lock
                    uploadTaskDao.get().insert(UploadTaskEntity(
                        draftId = draftId,
                        workerId = null,
                        status = initialStatus,
                        uploadedBytes = 0,
                        totalBytes = actualSize,
                        sessionUri = draft.uploadSessionUri,
                        audioUrl = draft.uploadedAudioUrl
                    ))
                } else {
                    // IDEMPOTENCY: An active process is already publishing.
                    // We update the status if requested, but MUST PRESERVE the owner and existing progress.
                    uploadTaskDao.get().updateStatus(draftId, initialStatus)
                }
            }
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun getUploadTask(draftId: String): UploadTaskEntity? = withContext(Dispatchers.IO) {
        uploadTaskDao.get().getTaskByDraftId(draftId)
    }

    suspend fun updateDraft(draftId: String, transform: (ArtifactDraftEntity) -> ArtifactDraftEntity): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            runInTransaction {
                draftDao.get().getDraftById(draftId, userId)?.let { draft ->
                    val updated = transform(draft)
                    draftDao.get().update(updated)
                }
            }
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun updateStatus(draftId: String, transform: (DraftStatus) -> DraftStatus): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            runInTransaction {
                draftDao.get().getDraftById(draftId, userId)?.let { draft ->
                    val newStatus = transform(draft.status)
                    draftDao.get().updateStatus(draftId, userId, newStatus)
                }
            }
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun updateUploadProgress(draftId: String, uploaded: Long, total: Long, sessionUri: String?): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            runInTransaction {
                uploadTaskDao.get().updateProgress(draftId, uploaded, total, sessionUri)
                draftDao.get().updateSyncProgress(draftId, userId, uploaded, total, sessionUri)
            }
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun updateUploadStatus(draftId: String, status: SyncStatus): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            runInTransaction {
                uploadTaskDao.get().updateStatus(draftId, status)
                // Synchronize with Draft status for UI observers that look at the draft directly
                draftDao.get().getDraftById(draftId, userId)?.let { draft ->
                    draftDao.get().updateStatus(draftId, userId, draft.status.copy(publication = status))
                }
            }
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun updateUploadedAudioUrl(draftId: String, url: String): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            runInTransaction {
                draftDao.get().updateUploadCheckpoint(draftId, userId, url)
                uploadTaskDao.get().updateAudioUrl(draftId, url)
            }
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun updateEpisodeNumber(draftId: String, episodeNumber: Long?): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            draftDao.get().updateEpisodeNumber(draftId, userId, episodeNumber)
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    /**
     * Invalidate any existing resumable upload session due to a change in the
     * underlying file format (e.g., from Encrypted to Decrypted).
     */
    suspend fun invalidateUploadSession(draftId: String, version: Int): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            runInTransaction {
                draftDao.get().invalidateUploadSession(draftId, userId, version)
                uploadTaskDao.get().invalidateTask(draftId, SyncStatus.Queued)
            }
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun markAsPublished(draftId: String, remoteId: String): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
            runInTransaction {
                draftDao.get().markAsPublished(draftId, userId, remoteId)
                uploadTaskDao.get().deleteByDraftId(draftId)
            }
            localDraftManager?.get()?.markManifestAsPublished(draftId, remoteId)
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    /**
     * Applies a mute redaction to [draftId] over time range [startMs, endMs].
     * Preserves unredacted backup PCM file, zeroes PCM samples in the window,
     * invalidates publishing tokens/snapshots, masks transcript segments,
     * resets listening coverage, and re-triggers transcoding pipeline.
     */
    suspend fun applyMuteRedaction(
        draftId: String,
        startMs: Long,
        endMs: Long
    ): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId()
                ?: return@withContext Result.failure(AppError.Unauthenticated())

            val draft = draftDao.get().getDraftById(draftId, userId)
                ?: return@withContext Result.failure(AppError.NotFound("Draft", draftId))

            // 1. Validate PCM Format Eligibility
            val rawPcmPath = draft.rawPcmPath
            val isWavPcm = rawPcmPath != null && (draft.mimeType == "audio/wav" || rawPcmPath.endsWith(".wav", ignoreCase = true))
            if (!isWavPcm) {
                return@withContext Result.failure(AppError.InvalidInput("Redaction is only supported for WAV PCM recordings"))
            }

            val rawPcmFile = File(rawPcmPath)
            if (!rawPcmFile.exists() || rawPcmFile.length() == 0L) {
                return@withContext Result.failure(AppError.InvalidInput("PCM audio recording file is missing or empty"))
            }

            // 2. Concurrency & Active Publishing Safeguards (CRITICAL REQUIREMENT)
            workManager?.get()?.let { wm ->
                try {
                    wm.cancelUniqueWork(WorkNames.forProcessing(draftId))
                    wm.cancelUniqueWork(WorkNames.forPublishing(draftId))
                } catch (e: Exception) {
                    ArtifactLogger.w(DiagnosticCategory.WORKMANAGER, "CANCEL_WORK_BEFORE_REDACTION_FAILED", mapOf("draftId" to draftId), e)
                }
            }

            // Acquire DB ownership check to ensure active publishing worker is blocked
            val taskDao = uploadTaskDao.get()
            val existingTask = taskDao.getTaskByDraftId(draftId)
            if (existingTask != null && (existingTask.owner == UploadOwner.WORKER || existingTask.owner == UploadOwner.SERVICE)) {
                return@withContext Result.failure(IllegalStateException("Cannot redact audio while active publishing is in progress"))
            }

            // 2.5 Invalidate existing approval snapshot in DB BEFORE mutating audio on disk
            val originalTranscriptJson = draft.unredactedTranscriptJson ?: draft.transcriptSegmentsJson
            if (draft.approvalToken != null || draft.frozenAudioPath != null || draft.lifecycle == ArtifactLifecycle.READY_TO_PUBLISH) {
                draftDao.get().updateRedactionResult(
                    id = draftId,
                    userId = userId,
                    amplitudeData = draft.amplitudeData,
                    transcriptJson = draft.transcriptSegmentsJson,
                    unredactedTranscriptJson = originalTranscriptJson
                )
            }

            // 3. Mute PCM sample window using AudioRedactor
            val backupFile = File(rawPcmFile.parentFile ?: rawPcmFile.absoluteFile.parentFile, "${rawPcmFile.name}.bak")
            val muteResult = audioRedactor.muteRange(rawPcmFile, backupFile, startMs, endMs)
            if (muteResult.isFailure) {
                return@withContext Result.failure(muteResult.exceptionOrNull() ?: Exception("Mute redaction failed"))
            }

            // 4. Waveform Re-Extraction
            val updatedAmplitudes = WaveformProcessor.extractFromPcm(rawPcmFile, targetSize = 100)

            // 5. Transcript Masking
            // Preserve original unredacted transcript on FIRST redaction; do not overwrite on subsequent mute operations
            val updatedTranscriptJson = redactTranscriptSegments(draft.transcriptSegmentsJson, startMs, endMs)

            // 6. Delete outdated encrypted audio file
            if (draft.localAudioPath.isNotEmpty() && draft.localAudioPath != rawPcmPath) {
                val encryptedFile = File(draft.localAudioPath)
                if (encryptedFile.exists()) {
                    try {
                        encryptedFile.delete()
                    } catch (e: Exception) {
                        ArtifactLogger.w(DiagnosticCategory.DATABASE, "DELETE_OLD_ENCRYPTED_M4A_FAILED", mapOf("draftId" to draftId), e)
                    }
                }
            }

            // 7. Atomic DB Invalidation & Review Reset
            draftDao.get().updateRedactionResult(
                id = draftId,
                userId = userId,
                amplitudeData = updatedAmplitudes,
                transcriptJson = updatedTranscriptJson,
                unredactedTranscriptJson = originalTranscriptJson
            )

            // 8. Re-Enqueue Processing Chain to generate new encrypted M4A and checksum
            publishingOrchestrator?.get()?.startProcessing(draftId)

            ArtifactLogger.i(
                DiagnosticCategory.DATABASE,
                "MUTE_REDACTION_APPLIED_SUCCESS",
                mapOf("draftId" to draftId, "startMs" to startMs, "endMs" to endMs)
            )

            Result.success(Unit)
        } catch (e: Exception) {
            ArtifactLogger.e(DiagnosticCategory.DATABASE, "MUTE_REDACTION_FAILED", mapOf("draftId" to draftId), e)
            Result.failure(e)
        }
    }

    /**
     * Restores unredacted original audio and transcript from backup for [draftId].
     */
    suspend fun undoRedaction(draftId: String): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val userId = userRepository.getCurrentUserId()
                ?: return@withContext Result.failure(AppError.Unauthenticated())

            val draft = draftDao.get().getDraftById(draftId, userId)
                ?: return@withContext Result.failure(AppError.NotFound("Draft", draftId))

            val rawPcmPath = draft.rawPcmPath
                ?: return@withContext Result.failure(AppError.InvalidInput("PCM audio recording file missing"))

            val rawPcmFile = File(rawPcmPath)
            val backupFile = File(rawPcmFile.parentFile ?: rawPcmFile.absoluteFile.parentFile, "${rawPcmFile.name}.bak")

            if (!backupFile.exists()) {
                return@withContext Result.failure(AppError.InvalidInput("No redaction backup available to restore"))
            }

            // 1. Cancel WorkManager jobs
            workManager?.get()?.let { wm ->
                try {
                    wm.cancelUniqueWork(WorkNames.forProcessing(draftId))
                    wm.cancelUniqueWork(WorkNames.forPublishing(draftId))
                } catch (_: Exception) {}
            }

            // 2. Restore backup via AudioRedactor
            val restoreResult = audioRedactor.restoreBackup(rawPcmFile, backupFile)
            if (restoreResult.isFailure) {
                return@withContext Result.failure(restoreResult.exceptionOrNull() ?: Exception("Failed to restore backup"))
            }

            // 3. Re-Extract Waveform
            val restoredAmplitudes = WaveformProcessor.extractFromPcm(rawPcmFile, targetSize = 100)

            // 4. Delete encrypted audio M4A
            if (draft.localAudioPath.isNotEmpty() && draft.localAudioPath != rawPcmPath) {
                val encryptedFile = File(draft.localAudioPath)
                if (encryptedFile.exists()) {
                    try { encryptedFile.delete() } catch (_: Exception) {}
                }
            }

            // 5. Invalidate DB Snapshots, Restore Original Transcript & Reset Review
            val restoredTranscriptJson = draft.unredactedTranscriptJson ?: draft.transcriptSegmentsJson

            draftDao.get().updateRedactionResult(
                id = draftId,
                userId = userId,
                amplitudeData = restoredAmplitudes,
                transcriptJson = restoredTranscriptJson,
                unredactedTranscriptJson = null
            )

            // 6. Re-Enqueue Processing Chain
            publishingOrchestrator?.get()?.startProcessing(draftId)

            ArtifactLogger.i(DiagnosticCategory.DATABASE, "UNDO_REDACTION_SUCCESS", mapOf("draftId" to draftId))
            Result.success(Unit)
        } catch (e: Exception) {
            ArtifactLogger.e(DiagnosticCategory.DATABASE, "UNDO_REDACTION_FAILED", mapOf("draftId" to draftId), e)
            Result.failure(e)
        }
    }

    private fun redactTranscriptSegments(
        transcriptJson: SecureString?,
        startMs: Long,
        endMs: Long
    ): SecureString? {
        if (transcriptJson == null) return null
        val rawJson = transcriptJson.toUnsecureString()
        if (rawJson.isBlank()) return transcriptJson

        return try {
            val segments = kotlinx.serialization.json.Json.decodeFromString<List<TranscriptSegment>>(rawJson)
            val updatedSegments = segments.map { segment ->
                val overlaps = segment.startMs < endMs && segment.endMs > startMs
                if (!overlaps) {
                    segment
                } else {
                    val updatedWords = segment.words.map { word ->
                        val wordOverlaps = word.startMs < endMs && word.endMs > startMs
                        if (wordOverlaps) {
                            word.copy(word = "[Redacted]")
                        } else {
                            word
                        }
                    }
                    val isFullyContained = segment.startMs >= startMs && segment.endMs <= endMs
                    val updatedText = if (isFullyContained) {
                        "[Redacted]"
                    } else if (updatedWords.isNotEmpty()) {
                        updatedWords.joinToString(" ") { it.word }
                    } else {
                        "[Redacted]"
                    }
                    segment.copy(text = updatedText, words = updatedWords)
                }
            }
            val encoded = kotlinx.serialization.json.Json.encodeToString(updatedSegments)
            SecureString.fromString(encoded)
        } catch (e: Exception) {
            android.util.Log.w("DraftRepository", "Transcript redaction parsing failed", e)
            transcriptJson
        }
    }
}

data class DraftWithUpload(
    val draft: ArtifactDraftEntity,
    val uploadTask: UploadTaskEntity?
)

/**
 * Internal key used to detect structural changes relevant to playback.
 * Filtering based on this key prevents redundant transcript decoding during
 * high-frequency progress updates.
 */
private data class PlaybackKey(
    val id: String?,
    val title: String?,
    val transcriptContent: String?,
    val emotion: Emotion?,
    val durationMs: Long,
    val amplitudeData: List<Float>,
    val lifecycle: ArtifactLifecycle?
) {
    companion object {
        fun from(entity: ArtifactDraftEntity?): PlaybackKey? {
            if (entity == null) return null
            return PlaybackKey(
                id = entity.id,
                title = entity.title,
                // We use the unsecure string for comparison as SecureString doesn't override equals
                transcriptContent = entity.transcriptSegmentsJson?.toUnsecureString(),
                emotion = entity.emotion,
                durationMs = entity.durationMs,
                amplitudeData = entity.amplitudeData,
                lifecycle = entity.lifecycle
            )
        }
    }
}
