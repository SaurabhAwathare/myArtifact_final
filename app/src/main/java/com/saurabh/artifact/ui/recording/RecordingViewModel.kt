package com.saurabh.artifact.ui.recording

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.diagnostics.LogKeys
import com.saurabh.artifact.audio.RecordingSessionManager
import com.saurabh.artifact.data.local.RecordingStatus
import com.saurabh.artifact.data.local.UserSessionManager
import com.saurabh.artifact.model.ArtifactLifecycle
import com.saurabh.artifact.model.PromptCategory
import com.saurabh.artifact.model.PromptSelectionResult
import com.saurabh.artifact.model.ReflectionPrompt
import com.saurabh.artifact.repository.ArtifactRepository
import com.saurabh.artifact.repository.AuthRepository
import com.saurabh.artifact.repository.PromptHydrationState
import com.saurabh.artifact.repository.PromptRepository
import com.saurabh.artifact.repository.UserRepository
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.launch
import javax.inject.Inject

@HiltViewModel
class RecordingViewModel @Inject constructor(
    private val authRepository: AuthRepository,
    private val userRepository: UserRepository,
    private val artifactRepository: ArtifactRepository,
    private val promptRepository: PromptRepository,
    private val promptManager: com.saurabh.artifact.domain.prompt.ReflectionPromptManager,
    private val userSessionManager: UserSessionManager,
    private val recordingSessionManager: RecordingSessionManager,
    private val savedStateHandle: SavedStateHandle,
    private val diagnosticLogger: DiagnosticLogger,
    private val sessionScopeManager: com.saurabh.artifact.security.SessionScopeManager = com.saurabh.artifact.security.SessionScopeManager(),
    private val settingsRepository: com.saurabh.artifact.repository.SettingsRepository? = null,
    private val personalQuestionRepository: com.saurabh.artifact.repository.PersonalQuestionRepository? = null
) : ViewModel() {

    private var currentSessionBatch: Int = 1

    private var sessionUserId: String? = null

    private val _uiState = MutableStateFlow(RecordingUiState())
    val uiState: StateFlow<RecordingUiState> = _uiState.asStateFlow()

    private val _events = Channel<RecordingEvent>(capacity = Channel.BUFFERED)
    val events = _events.receiveAsFlow()

    private val _navigationEvents = Channel<String>(capacity = Channel.BUFFERED)
    val navigationEvents = _navigationEvents.receiveAsFlow()

    init {
        viewModelScope.launch {
            try {
                promptRepository.initializeIfEmpty()
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.RECORDING, "PROMPT_DB_INIT_FAILED", mapOf("error" to (e.message ?: "unknown")), e)
            }
        }

        settingsRepository?.userSettings
            ?.map { it.questionSource }
            ?.distinctUntilChanged()
            ?.onEach {
                val currentUid = authRepository.currentUser.value?.uid
                if (!currentUid.isNullOrBlank()) {
                    loadInitialPrompt()
                }
            }
            ?.launchIn(viewModelScope)

        authRepository.currentUser
            .distinctUntilChangedBy { it?.uid }
            .onEach { user ->
                val uid = user?.uid
                if (uid.isNullOrBlank()) {
                    sessionUserId = null
                    diagnosticLogger.warn(DiagnosticCategory.AUTH, "RECORDING_BLOCKED_AUTH", mapOf("reason" to "USER_NULL"))
                    _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = false) }
                    userSessionManager.setActivePromptId(null)
                } else if (uid != sessionUserId) {
                    sessionUserId = uid
                    loadInitialPrompt()
                    observeRecordingSession()
                    observeEpisodePreview(uid)

                    _uiState.update { it.copy(flowState = RecordingFlowState.RECORDING) }
                    _events.send(RecordingEvent.RequestStart)
                }
            }
            .launchIn(viewModelScope)
    }

    private fun observeEpisodePreview(userId: String) {
        combine(
            artifactRepository.getMaxPublishedEpisodeNumber(userId),
            userRepository.streamUserProfile(userId)
        ) { maxLocalEpisode, userProfile ->
            val maxLocal = maxLocalEpisode ?: 0L
            val count = userProfile?.artifactsCount ?: 0L
            maxOf(maxLocal, count) + 1L
        }
        .onEach { preview ->
            _uiState.update { it.copy(nextEpisodeNumberPreview = preview) }
        }
        .catch { e ->
            diagnosticLogger.error(DiagnosticCategory.RECORDING, "EPISODE_PREVIEW_CALCULATION_FAILED", mapOf("userId" to userId), e)
        }
        .launchIn(viewModelScope)
    }

    private var hydrationJob: kotlinx.coroutines.Job? = null

    private fun loadInitialPrompt() {
        viewModelScope.launch {
            _uiState.update { it.copy(isPromptLoading = true, showPromptRetry = false) }
            try {
                promptRepository.initializeIfEmpty()

                val currentUser = authRepository.currentUser.value
                val currentUid = currentUser?.uid

                // Boundary check: must be authenticated
                if (currentUid.isNullOrBlank()) {
                    diagnosticLogger.warn(DiagnosticCategory.RECORDING, "PROMPT_LOAD_BLOCKED_UNAUTHENTICATED")
                    _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = false) }
                    userSessionManager.setActivePromptId(null)
                    return@launch
                }

                // If a prompt is already explicitly active in this session, verify and keep it!
                val existingPrompt = _uiState.value.currentPrompt
                if (existingPrompt != null) {
                    val isConsumed = if (existingPrompt.id.startsWith("pq_")) {
                        personalQuestionRepository?.isQuestionConsumed(currentUid, existingPrompt.id) ?: false
                    } else {
                        promptManager.isPromptConsumed(currentUid, existingPrompt.id)
                    }
                    if (!isConsumed) {
                        _uiState.update { it.copy(isPromptVisible = true, isPromptLoading = false, showPromptRetry = false) }
                        syncInitialChapterIfNecessary(currentUid, existingPrompt)
                        return@launch
                    }
                }
                sessionUserId = currentUid

                // Priority 0: Active recording draft restoration (Room is authoritative)
                val activeDraft = recordingSessionManager.getAuthoritativeActiveDraft(currentUid)
                    ?: recordingSessionManager.getActiveDraft()?.takeIf { it.userId == currentUid && it.lifecycle == ArtifactLifecycle.RECORDING }
                if (activeDraft != null && !activeDraft.promptId.isNullOrBlank()) {
                    val approvedPrompt = promptRepository.getApprovedPromptById(activeDraft.promptId)
                    if (approvedPrompt != null) {
                        diagnosticLogger.info(
                            DiagnosticCategory.RECORDING,
                            "PROMPT_RESTORED_FROM_ACTIVE_DRAFT",
                            mapOf("userId" to currentUid, "promptId" to approvedPrompt.id, "draftId" to activeDraft.id)
                        )
                        _uiState.update { it.copy(currentPrompt = approvedPrompt, isPromptVisible = true, showPromptRetry = false) }
                        currentSessionBatch = approvedPrompt.batchNumber
                        userSessionManager.setActivePromptId(approvedPrompt.id)
                        return@launch
                    }
                }

                val hydrationResult = try {
                    promptManager.ensureHydrated(currentUid)
                } catch (e: Exception) {
                    PromptHydrationState.Failed(e)
                }

                when (hydrationResult) {
                    is PromptHydrationState.Hydrated -> {
                        _uiState.update { it.copy(showPromptRetry = false) }
                        selectPromptAfterHydration(currentUid)
                    }
                    is PromptHydrationState.Failed -> {
                        val activeUid = authRepository.currentUser.value?.uid
                        if (activeUid.isNullOrBlank() || activeUid != currentUid) {
                            _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = false) }
                            userSessionManager.setActivePromptId(null)
                        } else {
                            _uiState.update { it.copy(showPromptRetry = false) }
                            selectPromptAfterHydration(currentUid)
                        }
                    }
                    is PromptHydrationState.OfflineUnavailable,
                    is PromptHydrationState.TimedOut,
                    PromptHydrationState.NotStarted,
                    PromptHydrationState.Hydrating -> {
                        val activeUid = authRepository.currentUser.value?.uid
                        if (activeUid.isNullOrBlank() || activeUid != currentUid) {
                            _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = false) }
                            userSessionManager.setActivePromptId(null)
                        } else {
                            val isEstablished = promptManager.isHydrationEstablished(currentUid)
                            if (isEstablished) {
                                _uiState.update { it.copy(showPromptRetry = false) }
                                selectPromptAfterHydration(currentUid)
                            } else {
                                _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = true) }
                                userSessionManager.setActivePromptId(null)
                            }
                        }
                    }
                }
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.RECORDING, "PROMPT_LOAD_FAILED", mapOf("reason" to (e.message ?: "unknown")), e)
                _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = true) }
            } finally {
                _uiState.update { it.copy(isPromptLoading = false) }
            }
        }
    }

    /**
     * Retries prompt hydration and initial prompt selection.
     */
    fun retryPromptHydration() {
        if (_uiState.value.isPromptLoading) return
        _uiState.update { it.copy(isPromptLoading = true, showPromptRetry = false) }
        viewModelScope.launch {
            try {
                val currentUser = authRepository.currentUser.value
                val currentUid = currentUser?.uid
                if (currentUid.isNullOrBlank()) {
                    _uiState.update { it.copy(showPromptRetry = true) }
                    return@launch
                }
                sessionUserId = currentUid

                promptRepository.syncPromptsFromAsset()

                val hydrationResult = try {
                    promptManager.ensureHydrated(currentUid, forceRefresh = true)
                } catch (e: Exception) {
                    PromptHydrationState.Failed(e)
                }

                when (hydrationResult) {
                    is PromptHydrationState.Hydrated -> {
                        _uiState.update { it.copy(showPromptRetry = false) }
                        selectPromptAfterHydration(currentUid)
                    }
                    is PromptHydrationState.Failed -> {
                        val activeUid = authRepository.currentUser.value?.uid
                        if (activeUid.isNullOrBlank() || activeUid != currentUid) {
                            _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = false) }
                            userSessionManager.setActivePromptId(null)
                        } else {
                            _uiState.update { it.copy(showPromptRetry = false) }
                            selectPromptAfterHydration(currentUid)
                        }
                    }
                    is PromptHydrationState.OfflineUnavailable,
                    is PromptHydrationState.TimedOut,
                    PromptHydrationState.NotStarted,
                    PromptHydrationState.Hydrating -> {
                        val activeUid = authRepository.currentUser.value?.uid
                        if (activeUid.isNullOrBlank() || activeUid != currentUid) {
                            _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = false) }
                            userSessionManager.setActivePromptId(null)
                        } else {
                            _uiState.update { it.copy(showPromptRetry = false) }
                            selectPromptAfterHydration(currentUid)
                        }
                    }
                }
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.RECORDING, "RETRY_PROMPT_FAILED", mapOf("reason" to (e.message ?: "unknown")), e)
                _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = true) }
            } finally {
                _uiState.update { it.copy(isPromptLoading = false) }
            }
        }
    }

    private suspend fun syncInitialChapterIfNecessary(userId: String, prompt: ReflectionPrompt?) {
        if (userId.isBlank() || prompt == null) return
        val activeDraft = recordingSessionManager.getAuthoritativeActiveDraft(userId)
        if (activeDraft != null && activeDraft.lifecycle == ArtifactLifecycle.RECORDING && activeDraft.chapters.isEmpty()) {
            recordingSessionManager.recordNextPromptChapter(prompt.id, prompt.question)
        }
    }

    private suspend fun selectPromptAfterHydration(currentUid: String) {
        // If current prompt is already present and unconsumed for currentUid, keep it!
        val existingPrompt = _uiState.value.currentPrompt
        if (existingPrompt != null) {
            val isConsumed = if (existingPrompt.id.startsWith("pq_")) {
                personalQuestionRepository?.isQuestionConsumed(currentUid, existingPrompt.id) ?: false
            } else {
                promptManager.isPromptConsumed(currentUid, existingPrompt.id)
            }
            if (!isConsumed) {
                _uiState.update { it.copy(isPromptVisible = true, isPromptLoading = false, showPromptRetry = false) }
                syncInitialChapterIfNecessary(currentUid, existingPrompt)
                return
            } else {
                _uiState.update { it.copy(currentPrompt = null) }
            }
        }

        // Priority 1: Navigation Argument (Must be approved canonical prompt OR personal question AND unconsumed for currentUid)
        val navPromptId = savedStateHandle.get<String>("promptId")?.takeIf { it.isNotBlank() }
        val navPromptText = savedStateHandle.get<String>("prompt")?.takeIf { it.isNotBlank() }

        if (navPromptId != null) {
            if (navPromptId.startsWith("pq_")) {
                val isConsumed = personalQuestionRepository?.isQuestionConsumed(currentUid, navPromptId) ?: false
                if (!isConsumed) {
                    val personalPrompt = ReflectionPrompt(
                        id = navPromptId,
                        category = PromptCategory.GENERAL,
                        question = navPromptText ?: "Personal Reflection",
                        sectionIndex = 1,
                        batchNumber = 0
                    )
                    diagnosticLogger.info(
                        DiagnosticCategory.RECORDING,
                        "PERSONAL_PROMPT_NAV_ACCEPTED",
                        mapOf("userId" to currentUid, "promptId" to navPromptId)
                    )
                    _uiState.update { it.copy(currentPrompt = personalPrompt, isPromptVisible = true, showPromptRetry = false) }
                    userSessionManager.setActivePromptId(personalPrompt.id)
                    syncInitialChapterIfNecessary(currentUid, personalPrompt)
                    return
                }
            } else {
                val approvedPrompt = promptRepository.getApprovedPromptById(navPromptId)
                if (approvedPrompt != null) {
                    val isConsumed = promptManager.isPromptConsumed(currentUid, approvedPrompt.id)
                    if (!isConsumed) {
                        diagnosticLogger.info(
                            DiagnosticCategory.RECORDING,
                            "PROMPT_NAV_ACCEPTED",
                            mapOf("userId" to currentUid, "promptId" to approvedPrompt.id)
                        )
                        _uiState.update { it.copy(currentPrompt = approvedPrompt, isPromptVisible = true, showPromptRetry = false) }
                        currentSessionBatch = approvedPrompt.batchNumber
                        userSessionManager.setActivePromptId(approvedPrompt.id)
                        syncInitialChapterIfNecessary(currentUid, approvedPrompt)
                        return
                    }
                }
            }
        }

        if (navPromptText != null) {
            val approvedPrompt = promptRepository.getApprovedPromptByText(navPromptText)
            if (approvedPrompt != null && approvedPrompt.id.isNotBlank() && promptRepository.isApprovedPrompt(approvedPrompt)) {
                val isConsumed = promptManager.isPromptConsumed(currentUid, approvedPrompt.id)
                if (!isConsumed) {
                    diagnosticLogger.info(
                        DiagnosticCategory.RECORDING,
                        "PROMPT_NAV_TEXT_ACCEPTED",
                        mapOf("userId" to currentUid, "promptId" to approvedPrompt.id)
                    )
                    _uiState.update { it.copy(currentPrompt = approvedPrompt, isPromptVisible = true, showPromptRetry = false) }
                    currentSessionBatch = approvedPrompt.batchNumber
                    userSessionManager.setActivePromptId(approvedPrompt.id)
                    syncInitialChapterIfNecessary(currentUid, approvedPrompt)
                    return
                }
            }
        }

        // Priority 2: Session-active prompt (if valid approved & unconsumed for current user)
        val activePromptId = userSessionManager.activePromptId.firstOrNull()
        if (activePromptId != null) {
            val existing = _uiState.value.currentPrompt
            if (existing != null && existing.id == activePromptId) {
                val isConsumed = if (existing.id.startsWith("pq_")) {
                    personalQuestionRepository?.isQuestionConsumed(currentUid, existing.id) ?: false
                } else {
                    promptManager.isPromptConsumed(currentUid, existing.id)
                }
                if (!isConsumed) {
                    _uiState.update { it.copy(isPromptVisible = true, showPromptRetry = false) }
                    syncInitialChapterIfNecessary(currentUid, existing)
                    return
                }
            } else if (activePromptId.startsWith("pq_")) {
                val isConsumed = personalQuestionRepository?.isQuestionConsumed(currentUid, activePromptId) ?: false
                if (!isConsumed) {
                    val personalPrompt = ReflectionPrompt(
                        id = activePromptId,
                        category = PromptCategory.GENERAL,
                        question = navPromptText ?: "Personal Reflection",
                        sectionIndex = 1,
                        batchNumber = 0
                    )
                    _uiState.update { it.copy(currentPrompt = personalPrompt, isPromptVisible = true, showPromptRetry = false) }
                    syncInitialChapterIfNecessary(currentUid, personalPrompt)
                    return
                }
            } else {
                val activePrompt = promptRepository.getApprovedPromptById(activePromptId)
                if (activePrompt != null) {
                    val isConsumed = promptManager.isPromptConsumed(currentUid, activePromptId)
                    if (!isConsumed) {
                        _uiState.update { it.copy(currentPrompt = activePrompt, isPromptVisible = true, showPromptRetry = false) }
                        currentSessionBatch = activePrompt.batchNumber
                        syncInitialChapterIfNecessary(currentUid, activePrompt)
                        return
                    }
                }
            }
        }

        val activeSource = settingsRepository?.userSettings?.first()?.questionSource
            ?: com.saurabh.artifact.model.QuestionSource.ARTIFACT_QUESTIONS

        if (activeSource == com.saurabh.artifact.model.QuestionSource.MY_QUESTIONS) {
            val progress = personalQuestionRepository?.getProgress(currentUid)
                ?: com.saurabh.artifact.repository.PersonalQuestionProgress()

            when (val personalResult = personalQuestionRepository?.getNextUnconsumedQuestion(currentUid)) {
                is PromptSelectionResult.Success -> {
                    _uiState.update {
                        it.copy(
                            questionSource = com.saurabh.artifact.model.QuestionSource.MY_QUESTIONS,
                            personalQuestionProgress = progress,
                            isPersonalBankEmpty = false,
                            isPersonalBankCompleted = false,
                            currentPrompt = personalResult.prompt,
                            isPromptVisible = true,
                            showPromptRetry = false
                        )
                    }
                    userSessionManager.setActivePromptId(personalResult.prompt.id)
                    syncInitialChapterIfNecessary(currentUid, personalResult.prompt)
                    return
                }
                is PromptSelectionResult.CatalogExhausted -> {
                    _uiState.update {
                        it.copy(
                            questionSource = com.saurabh.artifact.model.QuestionSource.MY_QUESTIONS,
                            personalQuestionProgress = progress,
                            isPersonalBankEmpty = false,
                            isPersonalBankCompleted = true,
                            currentPrompt = null,
                            isPromptVisible = false,
                            showPromptRetry = false
                        )
                    }
                    userSessionManager.setActivePromptId(null)
                    return
                }
                else -> {
                    _uiState.update {
                        it.copy(
                            questionSource = com.saurabh.artifact.model.QuestionSource.MY_QUESTIONS,
                            personalQuestionProgress = progress,
                            isPersonalBankEmpty = true,
                            isPersonalBankCompleted = false,
                            currentPrompt = null,
                            isPromptVisible = false,
                            showPromptRetry = false
                        )
                    }
                    userSessionManager.setActivePromptId(null)
                    return
                }
            }
        }

        // Priority 3: Fresh account-scoped prompt selection starting from Batch 1
        when (val result = promptManager.getNextPromptForUser(userId = currentUid, startBatchNumber = 1)) {
            is PromptSelectionResult.Success -> {
                _uiState.update { it.copy(currentPrompt = result.prompt, isPromptVisible = true, showPromptRetry = false) }
                currentSessionBatch = result.batchNumber
                userSessionManager.setActivePromptId(result.prompt.id)
                syncInitialChapterIfNecessary(currentUid, result.prompt)
            }
            is PromptSelectionResult.CatalogExhausted,
            is PromptSelectionResult.BatchExhausted,
            is PromptSelectionResult.Error -> {
                val fallback = promptRepository.getSmartFallback()
                if (fallback != null) {
                    _uiState.update { it.copy(currentPrompt = fallback, isPromptVisible = true, showPromptRetry = false) }
                    currentSessionBatch = fallback.batchNumber
                    userSessionManager.setActivePromptId(fallback.id)
                    syncInitialChapterIfNecessary(currentUid, fallback)
                } else {
                    diagnosticLogger.info(DiagnosticCategory.RECORDING, "PROMPT_CATALOG_EXHAUSTED", mapOf("userId" to currentUid))
                    _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = false) }
                    userSessionManager.setActivePromptId(null)
                }
            }
        }
    }

    private var recordingPromptSnapshot: ReflectionPrompt? = null

    private fun observeRecordingSession() {
        recordingSessionManager.sessionState
            .onEach { state ->
                val promptToConsume = recordingPromptSnapshot ?: uiState.value.currentPrompt
                val error = when (state.errorCode) {
                    "PERMISSION_DENIED" -> RecordingError.PermissionDenied
                    "HARDWARE_IN_USE" -> RecordingError.HardwareInUse
                    "STORAGE_FULL" -> RecordingError.StorageFull
                    "RESERVATION_FAILED" -> RecordingError.ReservationFailed
                    null -> if (state.status == RecordingStatus.FAILED) RecordingError.Unknown else null
                    else -> RecordingError.Unknown
                }

                if (state.status == RecordingStatus.RECORDING && recordingPromptSnapshot == null) {
                    recordingPromptSnapshot = promptToConsume
                }

                _uiState.update { current ->
                    val isServiceResetAfterFailure = state.status == RecordingStatus.IDLE &&
                            current.status == RecordingStatus.FAILED &&
                            current.error != null

                    val resolvedStatus = if (isServiceResetAfterFailure) RecordingStatus.FAILED else state.status
                    val resolvedError = if (isServiceResetAfterFailure) current.error else error

                    val isStoppedOrFailed = resolvedStatus == RecordingStatus.FAILED || resolvedStatus == RecordingStatus.IDLE
                    val resolvedAmplitudes = if (isStoppedOrFailed) emptyList() else state.amplitudes
                    val resolvedAmplitude = if (isStoppedOrFailed) 0f else current.currentAmplitude

                    current.copy(
                        status = resolvedStatus,
                        error = resolvedError,
                        durationSeconds = state.durationSeconds,
                        currentOutputFile = state.outputFile?.absolutePath ?: current.currentOutputFile,
                        amplitudes = resolvedAmplitudes,
                        currentAmplitude = resolvedAmplitude,
                        lastDraftPath = if (state.status == RecordingStatus.COMPLETED) state.outputFile?.absolutePath else current.lastDraftPath,
                        isStorageLow = state.isStorageLow,
                        episodeNumber = state.episodeNumber
                    )
                }

                if (state.status == RecordingStatus.COMPLETED && state.draftId.isNotEmpty()) {
                    diagnosticLogger.info(DiagnosticCategory.RECORDING, "RECORDING_FINALIZED", mapOf(LogKeys.DRAFT_ID to state.draftId))
                    val currentUid = authRepository.currentUser.value?.uid ?: sessionUserId
                    if (!currentUid.isNullOrBlank() && promptToConsume != null) {
                        viewModelScope.launch {
                            val consumeResult = if (promptToConsume.id.startsWith("pq_")) {
                                if (promptToConsume.id.startsWith("pq_${currentUid}_")) {
                                    personalQuestionRepository?.markQuestionConsumed(currentUid, promptToConsume.id)
                                        ?: Result.success(Unit)
                                } else {
                                    Result.success(Unit)
                                }
                            } else {
                                promptManager.markPromptConsumed(
                                    userId = currentUid,
                                    promptId = promptToConsume.id
                                )
                            }
                            if (consumeResult.isFailure) {
                                diagnosticLogger.error(
                                    DiagnosticCategory.RECORDING,
                                    "PROMPT_CONSUMPTION_FAILED_ON_FINALIZED",
                                    mapOf("userId" to currentUid, "promptId" to promptToConsume.id),
                                    consumeResult.exceptionOrNull()
                                )
                            }
                        }
                    }
                    recordingPromptSnapshot = null

                    viewModelScope.launch {
                        _navigationEvents.send(state.draftId)
                    }
                }
            }
            .launchIn(viewModelScope)

        recordingSessionManager.amplitude
            .onEach { rawAmplitude ->
                val normalized = (rawAmplitude.toFloat() / 32767f).coerceIn(0f, 1f)
                _uiState.update { current ->
                    val isStoppedOrFailed = current.status == RecordingStatus.FAILED || current.status == RecordingStatus.IDLE
                    current.copy(currentAmplitude = if (isStoppedOrFailed) 0f else normalized)
                }
            }
            .launchIn(viewModelScope)
    }

    fun startRecording() {
        viewModelScope.launch {
            diagnosticLogger.debug(DiagnosticCategory.RECORDING, "RECORDING_AUTO_START")
            _uiState.update { it.copy(error = null, status = RecordingStatus.IDLE) }
            val currentPrompt = uiState.value.currentPrompt
            recordingSessionManager.startNewSession(
                promptId = currentPrompt?.id,
                initialPromptText = currentPrompt?.question
            )
        }
    }

    fun stopRecording() {
        val currentPrompt = uiState.value.currentPrompt
        val currentUid = authRepository.currentUser.value?.uid ?: sessionUserId

        recordingSessionManager.stopSession()

        viewModelScope.launch {
            if (!currentUid.isNullOrBlank() && currentPrompt != null) {
                val consumeResult = if (currentPrompt.id.startsWith("pq_")) {
                    if (currentPrompt.id.startsWith("pq_${currentUid}_")) {
                        personalQuestionRepository?.markQuestionConsumed(currentUid, currentPrompt.id)
                            ?: Result.success(Unit)
                    } else {
                        Result.success(Unit)
                    }
                } else {
                    promptManager.markPromptConsumed(
                        userId = currentUid,
                        promptId = currentPrompt.id
                    )
                }
                if (consumeResult.isFailure) {
                    diagnosticLogger.error(
                        DiagnosticCategory.RECORDING,
                        "PROMPT_CONSUMPTION_FAILED_ON_STOP",
                        mapOf("userId" to currentUid, "promptId" to currentPrompt.id),
                        consumeResult.exceptionOrNull()
                    )
                }
            }
            userSessionManager.setActivePromptId(null)
        }
    }

    fun pauseRecording() {
        recordingSessionManager.pauseSession()
    }

    fun resumeRecording() {
        recordingSessionManager.resumeSession()
    }

    fun cancelRecording() {
        recordingSessionManager.cancelSession()
        viewModelScope.launch {
            userSessionManager.setActivePromptId(null)
            _uiState.update { it.copy(error = null, status = RecordingStatus.IDLE) }
        }
    }

    fun setInitialPrompt(promptId: String?, promptText: String?) {
        if (promptId.isNullOrBlank() && promptText.isNullOrBlank()) return
        viewModelScope.launch {
            val currentUser = authRepository.currentUser.value
            val currentUid = currentUser?.uid ?: return@launch

            if (!promptId.isNullOrBlank() && promptId.startsWith("pq_")) {
                val isConsumed = personalQuestionRepository?.isQuestionConsumed(currentUid, promptId) ?: false
                if (!isConsumed) {
                    val personalPrompt = ReflectionPrompt(
                        id = promptId,
                        category = PromptCategory.GENERAL,
                        question = promptText ?: "Personal Reflection",
                        sectionIndex = 1,
                        batchNumber = 0
                    )
                    _uiState.update {
                        it.copy(
                            currentPrompt = personalPrompt,
                            isPromptVisible = true,
                            showPromptRetry = false,
                            isPersonalBankEmpty = false,
                            isPersonalBankCompleted = false
                        )
                    }
                    userSessionManager.setActivePromptId(personalPrompt.id)
                    syncInitialChapterIfNecessary(currentUid, personalPrompt)
                    return@launch
                }
            }

            if (!promptId.isNullOrBlank()) {
                val approved = promptRepository.getApprovedPromptById(promptId)
                if (approved != null && !promptManager.isPromptConsumed(currentUid, approved.id)) {
                    _uiState.update {
                        it.copy(
                            currentPrompt = approved,
                            isPromptVisible = true,
                            showPromptRetry = false,
                            isPersonalBankEmpty = false,
                            isPersonalBankCompleted = false
                        )
                    }
                    currentSessionBatch = approved.batchNumber
                    userSessionManager.setActivePromptId(approved.id)
                    syncInitialChapterIfNecessary(currentUid, approved)
                    return@launch
                }
            }

            if (!promptText.isNullOrBlank()) {
                val approved = promptRepository.getApprovedPromptByText(promptText)
                if (approved != null && !promptManager.isPromptConsumed(currentUid, approved.id)) {
                    _uiState.update {
                        it.copy(
                            currentPrompt = approved,
                            isPromptVisible = true,
                            showPromptRetry = false,
                            isPersonalBankEmpty = false,
                            isPersonalBankCompleted = false
                        )
                    }
                    currentSessionBatch = approved.batchNumber
                    userSessionManager.setActivePromptId(approved.id)
                    syncInitialChapterIfNecessary(currentUid, approved)
                    return@launch
                }
            }
        }
    }

    fun nextPrompt() {
        if (uiState.value.isPromptLoading) return
        viewModelScope.launch {
            _uiState.update { it.copy(isPromptLoading = true) }
            try {
                val currentUser = authRepository.currentUser.value
                val currentUid = currentUser?.uid
                if (currentUid.isNullOrBlank() || (sessionUserId != null && currentUid != sessionUserId)) {
                    diagnosticLogger.warn(
                        DiagnosticCategory.RECORDING,
                        "NEXT_PROMPT_BLOCKED_ACCOUNT_MISMATCH",
                        mapOf("activeUser" to (currentUid ?: "null"), "sessionUser" to (sessionUserId ?: "null"))
                    )
                    return@launch
                }

                val currentPrompt = uiState.value.currentPrompt
                if (currentPrompt != null) {
                    val consumeResult = if (currentPrompt.id.startsWith("pq_")) {
                        personalQuestionRepository?.markQuestionConsumed(currentUid, currentPrompt.id)
                            ?: Result.success(Unit)
                    } else {
                        promptManager.markPromptConsumed(userId = currentUid, promptId = currentPrompt.id)
                    }
                    if (consumeResult.isFailure) {
                        diagnosticLogger.error(
                            DiagnosticCategory.RECORDING,
                            "PROMPT_CONSUMPTION_FAILED_ON_SKIP",
                            mapOf("userId" to currentUid, "promptId" to currentPrompt.id),
                            consumeResult.exceptionOrNull()
                        )
                        return@launch
                    }
                }

                val activeSource = settingsRepository?.userSettings?.first()?.questionSource
                    ?: com.saurabh.artifact.model.QuestionSource.ARTIFACT_QUESTIONS

                if (activeSource == com.saurabh.artifact.model.QuestionSource.MY_QUESTIONS) {
                    val progress = personalQuestionRepository?.getProgress(currentUid)
                        ?: com.saurabh.artifact.repository.PersonalQuestionProgress()

                    when (val personalResult = personalQuestionRepository?.getNextUnconsumedQuestion(currentUid)) {
                        is PromptSelectionResult.Success -> {
                            val updateResult = recordingSessionManager.recordNextPromptChapter(personalResult.prompt.id, personalResult.prompt.question)
                            if (updateResult.isSuccess) {
                                _uiState.update {
                                    it.copy(
                                        questionSource = com.saurabh.artifact.model.QuestionSource.MY_QUESTIONS,
                                        personalQuestionProgress = progress,
                                        isPersonalBankEmpty = false,
                                        isPersonalBankCompleted = false,
                                        currentPrompt = personalResult.prompt,
                                        isPromptVisible = true
                                    )
                                }
                                userSessionManager.setActivePromptId(personalResult.prompt.id)
                            } else {
                                _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false) }
                                userSessionManager.setActivePromptId(null)
                            }
                            return@launch
                        }
                        is PromptSelectionResult.CatalogExhausted -> {
                            _uiState.update {
                                it.copy(
                                    questionSource = com.saurabh.artifact.model.QuestionSource.MY_QUESTIONS,
                                    personalQuestionProgress = progress,
                                    isPersonalBankEmpty = false,
                                    isPersonalBankCompleted = true,
                                    currentPrompt = null,
                                    isPromptVisible = false
                                )
                            }
                            userSessionManager.setActivePromptId(null)
                            return@launch
                        }
                        else -> {
                            _uiState.update {
                                it.copy(
                                    questionSource = com.saurabh.artifact.model.QuestionSource.MY_QUESTIONS,
                                    personalQuestionProgress = progress,
                                    isPersonalBankEmpty = true,
                                    isPersonalBankCompleted = false,
                                    currentPrompt = null,
                                    isPromptVisible = false
                                )
                            }
                            userSessionManager.setActivePromptId(null)
                            return@launch
                        }
                    }
                }

                val nextBatch = if (currentSessionBatch < 8) currentSessionBatch + 1 else 1
                when (val result = promptManager.getNextPromptForUser(userId = currentUid, startBatchNumber = nextBatch)) {
                    is PromptSelectionResult.Success -> {
                        val updateResult = recordingSessionManager.recordNextPromptChapter(result.prompt.id, result.prompt.question)
                        if (updateResult.isFailure) {
                            diagnosticLogger.error(
                                DiagnosticCategory.RECORDING,
                                "NEXT_PROMPT_DRAFT_UPDATE_FAILED",
                                mapOf("userId" to currentUid, "promptId" to result.prompt.id),
                                updateResult.exceptionOrNull()
                            )
                            _uiState.update { it.copy(error = RecordingError.Unknown) }
                            return@launch
                        }

                        _uiState.update { it.copy(currentPrompt = result.prompt, isPromptVisible = true) }
                        currentSessionBatch = result.batchNumber
                        userSessionManager.setActivePromptId(result.prompt.id)
                    }
                    is PromptSelectionResult.CatalogExhausted,
                    is PromptSelectionResult.BatchExhausted -> {
                        val fallback = promptRepository.getSmartFallback()
                        if (fallback != null) {
                            val updateResult = recordingSessionManager.recordNextPromptChapter(fallback.id, fallback.question)
                            if (updateResult.isSuccess) {
                                _uiState.update { it.copy(currentPrompt = fallback, isPromptVisible = true) }
                                currentSessionBatch = fallback.batchNumber
                                userSessionManager.setActivePromptId(fallback.id)
                            } else {
                                _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false) }
                                userSessionManager.setActivePromptId(null)
                            }
                        } else {
                            diagnosticLogger.info(DiagnosticCategory.RECORDING, "PROMPT_CATALOG_EXHAUSTED_ON_NEXT", mapOf("userId" to currentUid))
                            _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false) }
                            userSessionManager.setActivePromptId(null)
                        }
                    }
                    is PromptSelectionResult.Error -> {
                        diagnosticLogger.error(
                            DiagnosticCategory.RECORDING,
                            "NEXT_PROMPT_LOADING_FAILED",
                            mapOf("userId" to currentUid, "currentPromptId" to (currentPrompt?.id ?: "none")),
                            result.cause
                        )
                        // Preserve existing prompt on error
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                diagnosticLogger.error(
                    DiagnosticCategory.RECORDING,
                    "NEXT_PROMPT_UNEXPECTED_ERROR",
                    mapOf("currentPromptId" to (uiState.value.currentPrompt?.id ?: "none")),
                    e
                )
            } finally {
                _uiState.update { it.copy(isPromptLoading = false) }
            }
        }
    }
}

data class RecordingUiState(
    val status: RecordingStatus = RecordingStatus.IDLE,
    val flowState: RecordingFlowState = RecordingFlowState.IDLE,
    val error: RecordingError? = null,
    val countdownSeconds: Int = 0,
    val durationSeconds: Long = 0,
    val currentOutputFile: String? = null,
    val lastDraftPath: String? = null,
    val isPromptVisible: Boolean = true,
    val currentPrompt: ReflectionPrompt? = null,
    val isPromptLoading: Boolean = false,
    val showPromptRetry: Boolean = false,
    val amplitudes: List<Float> = emptyList(),
    val currentAmplitude: Float = 0f,
    val isStorageLow: Boolean = false,
    val episodeNumber: Long? = null,
    val nextEpisodeNumberPreview: Long? = null,
    val questionSource: com.saurabh.artifact.model.QuestionSource = com.saurabh.artifact.model.QuestionSource.ARTIFACT_QUESTIONS,
    val personalQuestionProgress: com.saurabh.artifact.repository.PersonalQuestionProgress = com.saurabh.artifact.repository.PersonalQuestionProgress(),
    val isPersonalBankEmpty: Boolean = false,
    val isPersonalBankCompleted: Boolean = false
)

enum class RecordingFlowState {
    IDLE, RECORDING
}

sealed class RecordingEvent {
    object RequestStart : RecordingEvent()
}

sealed class RecordingError {
    object PermissionDenied : RecordingError()
    object HardwareInUse : RecordingError()
    object StorageFull : RecordingError()
    object ReservationFailed : RecordingError()
    object Unknown : RecordingError()
}
