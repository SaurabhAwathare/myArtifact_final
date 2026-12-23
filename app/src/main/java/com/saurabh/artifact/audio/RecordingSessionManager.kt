package com.saurabh.artifact.audio

import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat
import com.saurabh.artifact.data.local.ArtifactDraftEntity
import com.saurabh.artifact.data.local.DraftDao
import com.saurabh.artifact.data.local.RecordingStatus
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.diagnostics.LogKeys
import com.saurabh.artifact.repository.ArtifactPublishingRepository
import com.saurabh.artifact.repository.RecordingRepository
import com.saurabh.artifact.model.ArtifactLifecycle
import dagger.Lazy
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.UUID
import javax.inject.Inject
import javax.inject.Singleton
import kotlin.time.Duration.Companion.seconds

/**
 * Unified Facade for the Recording Lifecycle.
 * This class is the Single Source of Truth for the UI and other components
 * to interact with and observe the recording process.
 */
@OptIn(ExperimentalCoroutinesApi::class)
@Singleton
class RecordingSessionManager @Inject constructor(
    @param:ApplicationContext private val context: Context,
    private val playbackCoordinator: PlaybackCoordinator,
    private val recordingRepository: RecordingRepository,
    private val userRepository: com.saurabh.artifact.repository.UserRepository,
    private val authRepository: com.saurabh.artifact.repository.AuthRepository,
    private val localDraftManager: LocalDraftManager,
    private val draftDao: Lazy<DraftDao>,
    private val publishingRepository: Lazy<ArtifactPublishingRepository>,
    private val cleanupManager: ArtifactCleanupManager,
    private val diagnosticLogger: DiagnosticLogger,
    private val databaseAccessCoordinator: Lazy<com.saurabh.artifact.security.DatabaseAccessCoordinator>? = null
) {
    private val managerScope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val sessionMutex = Mutex()

    // 1. Raw state from the Service
    private val _rawServiceState = RecordingService.recordingState
    val amplitude = RecordingService.amplitude

    // 2. Local metadata state
    private val _activeDraft = MutableStateFlow<ArtifactDraftEntity?>(null)

    private val _ritualSeconds = MutableStateFlow(0)
    private var ritualJob: Job? = null
    private val _reservationError = MutableStateFlow<String?>(null)

    // 3. Unified Session State for the UI
    val sessionState: StateFlow<SessionState> = combine(
        _rawServiceState,
        _activeDraft,
        _ritualSeconds,
        _reservationError
    ) { serviceState, draft, ritualSecs, resErr ->
        SessionState(
            status = if (ritualSecs > 0) RecordingStatus.COUNTDOWN else serviceState.status,
            durationSeconds = serviceState.durationSeconds,
            amplitudes = serviceState.amplitudes,
            draftId = serviceState.draftId.ifEmpty { draft?.id ?: "" },
            outputFile = serviceState.outputFile,
            errorCode = resErr ?: serviceState.errorCode,
            ritualRemainingSeconds = ritualSecs,
            isStorageLow = serviceState.isStorageLow,
            episodeNumber = draft?.episodeNumber
        )
    }.stateIn(
        scope = managerScope,
        started = SharingStarted.Eagerly,
        initialValue = SessionState()
    )

    init {
        // Sync activeDraft metadata when service state changes (e.g. recovery after process death)
        managerScope.launch {
            _rawServiceState.collect { serviceState ->
                if (serviceState.draftId.isNotEmpty() && _activeDraft.value?.id != serviceState.draftId) {
                    val userId = userRepository.getCurrentUserId()
                    if (userId != null) {
                        val draft = draftDao.get().getDraftById(serviceState.draftId, userId)
                        _activeDraft.value = draft
                    }
                } else if (serviceState.status == RecordingStatus.IDLE) {
                    _activeDraft.value = null
                }
            }
        }

        // PERSONA RESET PROTECTION: Monitor identity version changes. 
        // If a version increase is detected (indicating a Same-UID persona swap)
        // while a recording is active, we authoritatively cancel the session.
        // This ensures the "Clean Break" invariant: Persona A's actions do not leak to Persona B.
        authRepository.currentUser
            .map { it?.uid }
            .distinctUntilChanged()
            .flatMapLatest { uid ->
                if (uid == null) flowOf(null)
                else userRepository.streamUserProfile(uid)
                    .map { it?.identityMetadata?.identityResetVersion }
                    .distinctUntilChanged()
            }
            .drop(1) // Ignore first emission
            .onEach { _ ->
                if (isRecordingActive()) {
                    diagnosticLogger.warn(DiagnosticCategory.RECORDING, "SESSION_CANCELLED_IDENTITY_RESET")
                    cancelSession()
                }
            }
            .launchIn(managerScope)
    }

    /**
     * Prepares for a new recording session by stopping any active playback.
     */
    fun prepareForRecording() {
        if (playbackCoordinator.isPlaying.value) {
            playbackCoordinator.stop()
        }
    }

    fun startRitual(seconds: Int = 10) {
        // If a ritual is already running, we might still want to update the time if it's vastly different
        // but for now, we just ensure the state is consistent.
        if (ritualJob?.isActive == true) {
            _ritualSeconds.value = seconds
            return
        }
        
        _ritualSeconds.value = seconds
        ritualJob = managerScope.launch {
            while (_ritualSeconds.value > 0) {
                delay(1.seconds)
                _ritualSeconds.update { (it - 1).coerceAtLeast(0) }
            }
        }
    }

    fun skipRitual() {
        ritualJob?.cancel()
        _ritualSeconds.value = 0
    }

    fun cancelRitual() {
        ritualJob?.cancel()
        _ritualSeconds.value = 0
    }

    suspend fun startNewSession(
        explicitDraftId: String? = null,
        promptId: String? = null,
        initialPromptText: String? = null
    ): Result<Unit> = sessionMutex.withLock {
        val currentStatus = _rawServiceState.value.status
        if (currentStatus != RecordingStatus.IDLE && currentStatus != RecordingStatus.FAILED && currentStatus != RecordingStatus.COMPLETED) {
            diagnosticLogger.warn(DiagnosticCategory.RECORDING, "SESSION_START_IGNORED", mapOf("currentStatus" to currentStatus.name))
            return@withLock Result.success(Unit)
        }

        val userId = userRepository.getCurrentUserId() ?: run {
            diagnosticLogger.error(DiagnosticCategory.RECORDING, "SESSION_START_FAILED_UNAUTHENTICATED")
            _reservationError.value = "UNAUTHENTICATED"
            return@withLock Result.failure(IllegalStateException("User unauthenticated"))
        }

        _reservationError.value = null
        prepareForRecording()

        val draftId = explicitDraftId
            ?: _activeDraft.value?.id
            ?: UUID.randomUUID().toString()

        try {
            // Ensure draft exists in DB if we're starting fresh
            var draft = draftDao.get().getDraftById(draftId, userId)
            if (draft == null) {
                val file = withContext(Dispatchers.IO) {
                    localDraftManager.createDraftFile(draftId, "wav")
                }
                val initialText = initialPromptText ?: "Reflection Prompt"
                val initialChapters = if (!promptId.isNullOrBlank() || !initialPromptText.isNullOrBlank()) {
                    listOf(com.saurabh.artifact.model.ArtifactChapter(title = initialText, startTimeMs = 0L, promptId = promptId))
                } else {
                    emptyList()
                }

                recordingRepository.createDraft(
                    id = draftId,
                    path = file.absolutePath,
                    durationMs = 0,
                    promptId = promptId,
                    chapters = initialChapters
                ).getOrThrow()
                draft = draftDao.get().getDraftById(draftId, userId)

                diagnosticLogger.info(
                    DiagnosticCategory.DRAFT,
                    "DRAFT_SAVED",
                    mapOf(LogKeys.DRAFT_ID to draftId)
                )
            }

            _activeDraft.value = draft

            val intent = Intent(context, RecordingService::class.java).apply {
                action = RecordingService.ACTION_START
                putExtra("draft_id", draftId)
                if (!promptId.isNullOrBlank()) {
                    putExtra("prompt_id", promptId)
                }
            }
            ContextCompat.startForegroundService(context, intent)
            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.RECORDING, "SESSION_START_FAILED", mapOf(LogKeys.DRAFT_ID to draftId), e)
            _activeDraft.value = null
            _reservationError.value = "STORAGE_ERROR"
            Result.failure(e)
        }
    }

    fun stopSession() {
        val intent = Intent(context, RecordingService::class.java).apply {
            action = RecordingService.ACTION_STOP
        }
        context.startService(intent)
    }

    fun pauseSession() {
        val intent = Intent(context, RecordingService::class.java).apply {
            action = RecordingService.ACTION_PAUSE
        }
        context.startService(intent)
    }

    fun resumeSession() {
        val intent = Intent(context, RecordingService::class.java).apply {
            action = RecordingService.ACTION_RESUME
        }
        context.startService(intent)
    }

    fun cancelSession() {
        val intent = Intent(context, RecordingService::class.java).apply {
            action = RecordingService.ACTION_CANCEL
        }
        context.startService(intent)

        val draftId = _activeDraft.value?.id
        if (draftId != null) {
            managerScope.launch {
                cleanupManager.deleteDraft(draftId)
            }
        }
        _activeDraft.value = null
        _reservationError.value = null
    }

    suspend fun updateActiveDraftPrompt(newPromptId: String, newPromptText: String? = null): Result<Unit> {
        val effectiveText = newPromptText ?: newPromptId
        return recordNextPromptChapter(newPromptId, effectiveText)
    }

    suspend fun recordNextPromptChapter(
        newPromptId: String,
        newPromptText: String
    ): Result<Unit> = sessionMutex.withLock {
        val userId = userRepository.getCurrentUserId() ?: run {
            diagnosticLogger.error(DiagnosticCategory.RECORDING, "UPDATE_DRAFT_CHAPTERS_FAILED_UNAUTHENTICATED")
            return@withLock Result.failure(IllegalStateException("User unauthenticated"))
        }

        val draftId = _activeDraft.value?.id ?: _rawServiceState.value.draftId.takeIf { it.isNotEmpty() }
        if (draftId.isNullOrEmpty()) {
            return@withLock Result.success(Unit)
        }

        try {
            val currentDraft = _activeDraft.value ?: draftDao.get().getDraftById(draftId, userId)
            val currentPosMs = _rawServiceState.value.durationSeconds * 1000L
            val existingChapters = currentDraft?.chapters?.toMutableList() ?: mutableListOf()

            val MIN_CHAPTER_INTERVAL_MS = 1000L

            if (existingChapters.isEmpty()) {
                existingChapters.add(
                    com.saurabh.artifact.model.ArtifactChapter(
                        title = newPromptText,
                        startTimeMs = 0L,
                        promptId = newPromptId
                    )
                )
            } else {
                val lastChapter = existingChapters.last()
                val timeSinceLastChapter = currentPosMs - lastChapter.startTimeMs

                if (lastChapter.startTimeMs == 0L && currentPosMs == 0L) {
                    // Edge Case 1: Unanswered initial prompt skipped before recording audio (at t=0ms)
                    existingChapters[existingChapters.lastIndex] = com.saurabh.artifact.model.ArtifactChapter(
                        title = newPromptText,
                        startTimeMs = 0L,
                        promptId = newPromptId
                    )
                } else if (timeSinceLastChapter < MIN_CHAPTER_INTERVAL_MS) {
                    // Edge Case 2: Debounce rapid repeated Next Prompt clicks
                    existingChapters[existingChapters.lastIndex] = lastChapter.copy(
                        title = newPromptText,
                        promptId = newPromptId
                    )
                } else {
                    // Normal case: Append new timestamped chapter
                    existingChapters.add(
                        com.saurabh.artifact.model.ArtifactChapter(
                            title = newPromptText,
                            startTimeMs = currentPosMs,
                            promptId = newPromptId
                        )
                    )
                }
            }

            val updatedChapters = existingChapters.toList()
            val rowsUpdated = draftDao.get().updateDraftChapters(
                id = draftId,
                userId = userId,
                chapters = updatedChapters,
                promptId = newPromptId,
                expectedLifecycle = ArtifactLifecycle.RECORDING
            )

            if (rowsUpdated <= 0) {
                diagnosticLogger.error(
                    DiagnosticCategory.RECORDING,
                    "UPDATE_DRAFT_CHAPTERS_FAILED_NO_ROWS",
                    mapOf(LogKeys.DRAFT_ID to draftId, "userId" to userId, "promptId" to newPromptId)
                )
                return@withLock Result.failure(IllegalStateException("Failed to update chapters for draft $draftId (affected 0 rows)"))
            }

            val updatedDraft = currentDraft?.copy(
                chapters = updatedChapters,
                promptId = newPromptId,
                updatedAt = System.currentTimeMillis()
            )
            _activeDraft.value = updatedDraft

            if (currentDraft != null) {
                localDraftManager.writeManifest(
                    draftId = draftId,
                    userId = userId,
                    createdAt = currentDraft.createdAt,
                    mimeType = currentDraft.mimeType,
                    title = currentDraft.title,
                    emotion = currentDraft.emotion,
                    emotions = currentDraft.emotions,
                    promptId = newPromptId,
                    chapters = updatedChapters
                )
            }

            diagnosticLogger.info(
                DiagnosticCategory.RECORDING,
                "ACTIVE_DRAFT_CHAPTERS_UPDATED",
                mapOf(LogKeys.DRAFT_ID to draftId, "promptId" to newPromptId, "chapterCount" to updatedChapters.size)
            )

            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(
                DiagnosticCategory.RECORDING,
                "UPDATE_DRAFT_CHAPTERS_EXCEPTION",
                mapOf(LogKeys.DRAFT_ID to draftId, "promptId" to newPromptId),
                e
            )
            Result.failure(e)
        }
    }

    fun getActiveDraft(): ArtifactDraftEntity? = _activeDraft.value

    /**
     * Resolves the authoritative active recording draft for [userId].
     * Reads directly from the Room database (DraftDao) to ensure persisted draft state
     * takes precedence over any stale in-memory or navigation state.
     */
    suspend fun getAuthoritativeActiveDraft(userId: String): ArtifactDraftEntity? {
        if (userId.isBlank()) return null
        val targetDraftId = _rawServiceState.value.draftId.takeIf { it.isNotEmpty() }
            ?: _activeDraft.value?.id
        if (targetDraftId != null) {
            val dbDraft = draftDao.get().getDraftById(targetDraftId, userId)
            if (dbDraft != null && dbDraft.lifecycle == ArtifactLifecycle.RECORDING) {
                _activeDraft.value = dbDraft
                return dbDraft
            }
        }
        val activeRecordings = draftDao.get().getActiveRecordings(userId)
        val activeFromDb = activeRecordings.firstOrNull()
        if (activeFromDb != null) {
            _activeDraft.value = activeFromDb
            return activeFromDb
        }
        val inMemory = _activeDraft.value
        if (inMemory != null && inMemory.userId == userId && inMemory.lifecycle == ArtifactLifecycle.RECORDING) {
            return inMemory
        }
        return null
    }

    fun isRecordingActive(): Boolean {
        val status = _rawServiceState.value.status
        return status == RecordingStatus.RECORDING || 
               status == RecordingStatus.PAUSED ||
               status == RecordingStatus.PREPARING
    }

    data class SessionState(
        val status: RecordingStatus = RecordingStatus.IDLE,
        val durationSeconds: Long = 0,
        val amplitudes: List<Float> = emptyList(),
        val draftId: String = "",
        val outputFile: java.io.File? = null,
        val errorCode: String? = null,
        val ritualRemainingSeconds: Int = 0,
        val isStorageLow: Boolean = false,
        val episodeNumber: Long? = null
    )
}
