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
import com.saurabh.artifact.model.PromptSelectionResult
import com.saurabh.artifact.model.ReflectionPrompt
import com.saurabh.artifact.repository.ArtifactRepository
import com.saurabh.artifact.repository.AuthRepository
import com.saurabh.artifact.repository.PromptHydrationState
import com.saurabh.artifact.repository.PromptRepository
import com.saurabh.artifact.repository.SettingsRepository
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
    private val settingsRepository: SettingsRepository? = null,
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
        val currentUser = authRepository.currentUser.value
        if (currentUser == null) {
            diagnosticLogger.warn(DiagnosticCategory.AUTH, "RECORDING_BLOCKED_AUTH", mapOf("reason" to "USER_NULL"))
            _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = false) }
            viewModelScope.launch {
                userSessionManager.setActivePromptId(null)
            }
        } else {
            sessionUserId = currentUser.uid
            loadInitialPrompt()
            observeRecordingSession()
            observeEpisodePreview(currentUser.uid)
            
            // Immediate start for InstantRecord flow
            _uiState.update { it.copy(flowState = RecordingFlowState.RECORDING) }
            
            viewModelScope.launch {
                _events.send(RecordingEvent.RequestStart)
            }
        }

        authRepository.currentUser
            .drop(1)
            .distinctUntilChangedBy { it?.uid }
            .onEach { newUser ->
                val newUid = newUser?.uid
                if (newUid == null) {
                    sessionUserId = null
                    _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = false) }
                    userSessionManager.setActivePromptId(null)
                } else if (newUid != sessionUserId) {
                    sessionUserId = newUid
                    _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = false) }
                    userSessionManager.setActivePromptId(null)
                    loadInitialPrompt()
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

                // Inbound Hydration Gate: Ensure remote consumption history is retrieved and merged before prompt selection
                val hydrationResult = promptManager.ensureHydrated(currentUid)
                val isHydrationEstablished = promptManager.isHydrationEstablished(currentUid)

                when (hydrationResult) {
                    is PromptHydrationState.Hydrated -> {
                        diagnosticLogger.info(
                            DiagnosticCategory.RECORDING,
                            "PROMPT_HYDRATION_GATE_SUCCESS",
                            mapOf("userId" to currentUid, "importedCount" to hydrationResult.importedCount)
                        )
                        selectPromptAfterHydration(currentUid)
                    }
                    is PromptHydrationState.OfflineUnavailable -> {
                        if (isHydrationEstablished) {
                            diagnosticLogger.warn(
                                DiagnosticCategory.RECORDING,
                                "PROMPT_HYDRATION_GATE_OFFLINE_FALLBACK_ESTABLISHED",
                                mapOf("userId" to currentUid, "reason" to hydrationResult.message)
                            )
                            selectPromptAfterHydration(currentUid)
                        } else {
                            diagnosticLogger.warn(
                                DiagnosticCategory.RECORDING,
                                "PROMPT_HYDRATION_GATE_OFFLINE_BLOCKED_UNESTABLISHED",
                                mapOf("userId" to currentUid, "reason" to hydrationResult.message)
                            )
                            _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = true) }
                            userSessionManager.setActivePromptId(null)
                        }
                    }
                    is PromptHydrationState.TimedOut -> {
                        if (isHydrationEstablished) {
                            diagnosticLogger.warn(
                                DiagnosticCategory.RECORDING,
                                "PROMPT_HYDRATION_GATE_TIMEOUT_FALLBACK_ESTABLISHED",
                                mapOf("userId" to currentUid, "timeoutMs" to hydrationResult.timeoutMs)
                            )
                            selectPromptAfterHydration(currentUid)
                        } else {
                            diagnosticLogger.warn(
                                DiagnosticCategory.RECORDING,
                                "PROMPT_HYDRATION_GATE_TIMEOUT_BLOCKED_UNESTABLISHED",
                                mapOf("userId" to currentUid, "timeoutMs" to hydrationResult.timeoutMs)
                            )
                            _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = true) }
                            userSessionManager.setActivePromptId(null)
                        }
                    }
                    is PromptHydrationState.Failed -> {
                        diagnosticLogger.error(
                            DiagnosticCategory.RECORDING,
                            "PROMPT_HYDRATION_GATE_FAILED",
                            mapOf("userId" to currentUid, "isAuth" to hydrationResult.isAuthOrSecurity),
                            hydrationResult.cause
                        )
                        if (hydrationResult.isAuthOrSecurity) {
                            _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = false) }
                            userSessionManager.setActivePromptId(null)
                            return@launch
                        } else if (isHydrationEstablished) {
                            diagnosticLogger.info(
                                DiagnosticCategory.RECORDING,
                                "PROMPT_HYDRATION_GATE_LOCAL_FALLBACK_ESTABLISHED",
                                mapOf("userId" to currentUid)
                            )
                            selectPromptAfterHydration(currentUid)
                        } else {
                            _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = true) }
                            userSessionManager.setActivePromptId(null)
                        }
                    }
                    PromptHydrationState.NotStarted,
                    PromptHydrationState.Hydrating -> {
                        if (isHydrationEstablished) {
                            selectPromptAfterHydration(currentUid)
                        } else {
                            _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = true) }
                            userSessionManager.setActivePromptId(null)
                        }
                    }
                }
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
        _uiState.update { it.copy(isPromptLoading = true) }
        viewModelScope.launch {
            try {
                val currentUser = authRepository.currentUser.value
                val currentUid = currentUser?.uid
                if (currentUid.isNullOrBlank()) {
                    _uiState.update { it.copy(showPromptRetry = true) }
                    return@launch
                }
                sessionUserId = currentUid

                // Priority 0: Active recording draft restoration (Room is authoritative)
                val activeDraft = recordingSessionManager.getAuthoritativeActiveDraft(currentUid)
                    ?: recordingSessionManager.getActiveDraft()?.takeIf { it.userId == currentUid && it.lifecycle == ArtifactLifecycle.RECORDING }
                if (activeDraft != null && !activeDraft.promptId.isNullOrBlank()) {
                    val approvedPrompt = promptRepository.getApprovedPromptById(activeDraft.promptId)
                    if (approvedPrompt != null) {
                        _uiState.update { it.copy(currentPrompt = approvedPrompt, isPromptVisible = true, showPromptRetry = false) }
                        currentSessionBatch = approvedPrompt.batchNumber
                        userSessionManager.setActivePromptId(approvedPrompt.id)
                        return@launch
                    }
                }

                val hydrationResult = promptManager.ensureHydrated(currentUid, forceRefresh = true)
                val isHydrationEstablished = promptManager.isHydrationEstablished(currentUid)

                when (hydrationResult) {
                    is PromptHydrationState.Hydrated -> {
                        _uiState.update { it.copy(showPromptRetry = false) }
                        selectPromptAfterHydration(currentUid)
                    }
                    is PromptHydrationState.Failed -> {
                        if (hydrationResult.isAuthOrSecurity) {
                            _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = false) }
                            userSessionManager.setActivePromptId(null)
                        } else if (isHydrationEstablished) {
                            _uiState.update { it.copy(showPromptRetry = false) }
                            selectPromptAfterHydration(currentUid)
                        } else {
                            _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = true) }
                            userSessionManager.setActivePromptId(null)
                        }
                    }
                    is PromptHydrationState.OfflineUnavailable,
                    is PromptHydrationState.TimedOut,
                    PromptHydrationState.NotStarted,
                    PromptHydrationState.Hydrating -> {
                        if (isHydrationEstablished) {
                            _uiState.update { it.copy(showPromptRetry = false) }
                            selectPromptAfterHydration(currentUid)
                        } else {
                            _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = true) }
                            userSessionManager.setActivePromptId(null)
                        }
                    }
                }
            } finally {
                _uiState.update { it.copy(isPromptLoading = false) }
            }
        }
    }

    private suspend fun selectPromptAfterHydration(currentUid: String) {
        // If current prompt is already present, verify it is approved and unconsumed for currentUid
        val existingPrompt = _uiState.value.currentPrompt
        if (existingPrompt != null) {
            val isApproved = promptRepository.isApprovedPrompt(existingPrompt)
            val isConsumed = promptManager.isPromptConsumed(currentUid, existingPrompt.id)
            if (isApproved && !isConsumed) {
                _uiState.update { it.copy(isPromptVisible = true, showPromptRetry = false) }
                return
            } else {
                _uiState.update { it.copy(currentPrompt = null) }
            }
        }

        // Priority 1: Navigation Argument (Must be approved canonical prompt AND unconsumed for currentUid)
        val navPromptId = savedStateHandle.get<String>("promptId")?.takeIf { it.isNotBlank() }
        if (navPromptId != null) {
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
                    return
                } else {
                    diagnosticLogger.warn(
                        DiagnosticCategory.RECORDING,
                        "PROMPT_NAV_REJECTED_CONSUMED",
                        mapOf("userId" to currentUid, "promptId" to approvedPrompt.id)
                    )
                }
            } else {
                diagnosticLogger.warn(
                    DiagnosticCategory.RECORDING,
                    "PROMPT_NAV_REJECTED_UNAPPROVED",
                    mapOf("userId" to currentUid, "promptId" to navPromptId)
                )
            }
        }

        // Priority 1.5: Personal Question Bank Selection
        val navQuestionSource = savedStateHandle.get<String>("questionSource")?.uppercase()
        val configuredSource = settingsRepository?.questionSource?.firstOrNull()?.uppercase() ?: "DEFAULT"
        val activeQuestionSource = navQuestionSource ?: configuredSource

        if (activeQuestionSource == "PERSONAL") {
            val personalPrompts = promptRepository.getPersonalPromptsForUser(currentUid)
            if (personalPrompts.isNotEmpty()) {
                val personalPrompt = personalPrompts.first()
                diagnosticLogger.info(
                    DiagnosticCategory.RECORDING,
                    "PERSONAL_QUESTION_SELECTED",
                    mapOf("userId" to currentUid, "promptId" to personalPrompt.id)
                )
                _uiState.update { it.copy(currentPrompt = personalPrompt, isPromptVisible = true, showPromptRetry = false) }
                userSessionManager.setActivePromptId(personalPrompt.id)
                return
            } else {
                diagnosticLogger.info(
                    DiagnosticCategory.RECORDING,
                    "PERSONAL_QUESTION_BANK_EMPTY",
                    mapOf("userId" to currentUid)
                )
            }
        }

        // Priority 2: Session-active prompt (if valid approved & unconsumed for current user)
        val activePromptId = userSessionManager.activePromptId.firstOrNull()
        if (activePromptId != null) {
            val activePrompt = promptRepository.getApprovedPromptById(activePromptId)
            if (activePrompt != null) {
                val isConsumed = promptManager.isPromptConsumed(currentUid, activePromptId)
                if (!isConsumed) {
                    _uiState.update { it.copy(currentPrompt = activePrompt, isPromptVisible = true, showPromptRetry = false) }
                    currentSessionBatch = activePrompt.batchNumber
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
            }
            is PromptSelectionResult.CatalogExhausted -> {
                diagnosticLogger.info(DiagnosticCategory.RECORDING, "PROMPT_CATALOG_EXHAUSTED", mapOf("userId" to currentUid))
                _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = false) }
                userSessionManager.setActivePromptId(null)
            }
            is PromptSelectionResult.BatchExhausted -> {
                _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = false) }
                userSessionManager.setActivePromptId(null)
            }
            is PromptSelectionResult.Error -> {
                diagnosticLogger.error(
                    DiagnosticCategory.RECORDING,
                    "PROMPT_LOADING_FAILED",
                    mapOf("userId" to currentUid),
                    result.cause
                )
                _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false, showPromptRetry = false) }
                userSessionManager.setActivePromptId(null)
            }
        }
    }

    private fun observeRecordingSession() {
        recordingSessionManager.sessionState
            .onEach { state ->
                val error = when (state.errorCode) {
                    "PERMISSION_DENIED" -> RecordingError.PermissionDenied
                    "HARDWARE_IN_USE" -> RecordingError.HardwareInUse
                    "STORAGE_FULL" -> RecordingError.StorageFull
                    "RESERVATION_FAILED" -> RecordingError.ReservationFailed
                    null -> if (state.status == RecordingStatus.FAILED) RecordingError.Unknown else null
                    else -> RecordingError.Unknown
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
            val promptId = uiState.value.currentPrompt?.id
            recordingSessionManager.startNewSession(promptId = promptId)
        }
    }

    fun stopRecording() {
        recordingSessionManager.stopSession()
        viewModelScope.launch {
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

                val nextBatch = if (currentSessionBatch < 8) currentSessionBatch + 1 else 1
                when (val result = promptManager.getNextPromptForUser(userId = currentUid, startBatchNumber = nextBatch)) {
                    is PromptSelectionResult.Success -> {
                        val currentPositionMs = recordingSessionManager.getRecordedPositionMs()
                        val updateResult = recordingSessionManager.updateActiveDraftPrompt(
                            newPromptId = result.prompt.id,
                            newPromptTitle = result.prompt.question,
                            positionMs = currentPositionMs
                        )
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

                        // Consume replaced prompt ONLY after chapter & draft update succeeds
                        if (currentPrompt != null) {
                            val consumeResult = promptManager.markPromptConsumed(userId = currentUid, promptId = currentPrompt.id)
                            if (consumeResult.isFailure) {
                                diagnosticLogger.error(
                                    DiagnosticCategory.RECORDING,
                                    "PROMPT_CONSUMPTION_FAILED_ON_SKIP",
                                    mapOf("userId" to currentUid, "promptId" to currentPrompt.id),
                                    consumeResult.exceptionOrNull()
                                )
                            }
                        }

                        _uiState.update { it.copy(currentPrompt = result.prompt, isPromptVisible = true) }
                        currentSessionBatch = result.batchNumber
                        userSessionManager.setActivePromptId(result.prompt.id)
                    }
                    is PromptSelectionResult.CatalogExhausted -> {
                        diagnosticLogger.info(DiagnosticCategory.RECORDING, "PROMPT_CATALOG_EXHAUSTED_ON_NEXT", mapOf("userId" to currentUid))
                        _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false) }
                        userSessionManager.setActivePromptId(null)
                    }
                    is PromptSelectionResult.BatchExhausted -> {
                        _uiState.update { it.copy(currentPrompt = null, isPromptVisible = false) }
                        userSessionManager.setActivePromptId(null)
                    }
                    is PromptSelectionResult.Error -> {
                        diagnosticLogger.error(
                            DiagnosticCategory.RECORDING,
                            "NEXT_PROMPT_LOADING_FAILED",
                            mapOf("userId" to currentUid, "currentPromptId" to (currentPrompt?.id ?: "none")),
                            result.cause
                        )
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
    val nextEpisodeNumberPreview: Long? = null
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
