package com.saurabh.artifact.ui.profile

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.navigation.toRoute
import androidx.paging.PagingData
import androidx.paging.cachedIn
import androidx.paging.map
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.diagnostics.LogKeys
import com.saurabh.artifact.audio.PlaybackCoordinator
import com.saurabh.artifact.data.mapper.DraftToArtifactMapper
import com.saurabh.artifact.model.Artifact
import com.saurabh.artifact.model.AuthorSnapshot
import com.saurabh.artifact.model.PlaybackSource
import com.saurabh.artifact.model.SigilConfig
import com.saurabh.artifact.model.User
import com.saurabh.artifact.repository.*
import com.saurabh.artifact.ui.profile.models.DraftUiModel
import com.saurabh.artifact.ui.util.UiText
import com.saurabh.artifact.ui.util.ErrorMessageMapper
import com.saurabh.artifact.util.TimeUtils
import com.saurabh.artifact.R
import com.saurabh.artifact.data.local.UserSessionManager
import com.saurabh.artifact.domain.auth.CleanupEventKey
import com.saurabh.artifact.domain.profile.BioValidator
import com.saurabh.artifact.domain.profile.ProfileData
import com.saurabh.artifact.model.ArtifactLifecycle
import com.saurabh.artifact.navigation.Profile
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.launch
import javax.inject.Inject
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

enum class ProfileTab(val title: String) {
    PUBLISHED("Published"),
    DRAFTS("Drafts"),
    SAVED("Stayed With Me")
}

data class ProfileUiState(
    val userProfile: User? = null,
    val sigilConfig: SigilConfig = SigilConfig(),
    val isSelf: Boolean = false,
    val isResonating: Boolean = false,
    val isIgnored: Boolean = false,
    val selectedTab: ProfileTab = ProfileTab.PUBLISHED,
    val publishedArtifacts: List<Artifact> = emptyList(),
    val cloudDrafts: List<Artifact> = emptyList(),
    val localDrafts: List<DraftUiModel> = emptyList(),
    val logoutState: LogoutState = LogoutState.Idle,
    val message: UiText? = null,
    val isLoading: Boolean = true,
    val isActionLoading: Boolean = false,
    val isRefreshing: Boolean = false,
    val isMorePublishedLoading: Boolean = false,
    val hasMorePublished: Boolean = true,
    val currentlyPlayingArtifact: Artifact? = null,
    val isPlaying: Boolean = false,
    val isBuffering: Boolean = false,
    val currentPosition: Long = 0,
    val durationMs: Long = 0,
    val isError: Boolean = false,
    val isBioSaving: Boolean = false,
    val isBioEditorVisible: Boolean = false,
    val bioSaveError: UiText? = null,
)

private data class BioUiState(
    val isSaving: Boolean = false,
    val isEditorVisible: Boolean = false,
    val saveError: UiText? = null,
    val confirmedBioOverride: Pair<String, String>? = null,
)

private data class ProfileContent(
    val data: ProfileData?,
    val sigilConfig: SigilConfig,
    val selectedTab: ProfileTab,
    val logoutState: LogoutState,
    val message: UiText?,
    val isActionLoading: Boolean,
    val isRefreshing: Boolean,
    val isMorePublishedLoading: Boolean,
    val hasMorePublished: Boolean,
    val mappedLocalDrafts: List<DraftUiModel>,
    val mappedPublishedArtifacts: List<Artifact>,
    val mappedCloudDrafts: List<Artifact>,
    val isError: Boolean = false,
)

private data class PlaybackState(
    val currentlyPlaying: Artifact?,
    val isPlaying: Boolean,
    val isBuffering: Boolean,
    val position: Duration,
    val duration: Duration
)

@OptIn(ExperimentalCoroutinesApi::class)
@HiltViewModel
class ProfileViewModel @Inject constructor(
    private val savedStateHandle: SavedStateHandle,
    private val authRepository: AuthRepository,
    private val artifactRepository: ArtifactRepository,
    private val userRepository: UserRepository,
    userProfileManager: UserProfileManager,
    private val savedArtifactManager: SavedArtifactManager,
    private val playbackCoordinator: PlaybackCoordinator,
    getProfileDataUseCase: com.saurabh.artifact.domain.profile.GetProfileDataUseCase,
    private val profileInteractionUseCase: com.saurabh.artifact.domain.profile.ProfileInteractionUseCase,
    private val logoutCoordinator: com.saurabh.artifact.domain.auth.LogoutCoordinator,
    private val sessionManager: UserSessionManager,
    private val diagnosticLogger: DiagnosticLogger,
    private val draftMapper: DraftToArtifactMapper,
    private val draftRepository: DraftRepository,
    private val sessionScopeManager: com.saurabh.artifact.security.SessionScopeManager = com.saurabh.artifact.security.SessionScopeManager()
) : ViewModel() {

    val unfinishedDraftCount: StateFlow<Int> = draftRepository.observeDrafts()
        .map { drafts -> drafts.count { it.lifecycle != ArtifactLifecycle.PUBLISHED } }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), 0)

    val currentUserId: String? get() = authRepository.currentUser.value?.uid
    val savedIds = savedArtifactManager.savedIds

    private val profileRoute = runCatching { savedStateHandle.toRoute<Profile>() }.getOrNull()
    private val _targetUserId = savedStateHandle.getStateFlow("userId", profileRoute?.userId)
    private val _targetPersonaId = savedStateHandle.getStateFlow("personaId", profileRoute?.personaId)
    
    private val _selectedTab = MutableStateFlow(ProfileTab.PUBLISHED)
    private val _logoutState = MutableStateFlow<LogoutState>(LogoutState.Idle)
    private val _message = MutableStateFlow<UiText?>(null)
    private val _isActionLoading = MutableStateFlow(value = false)
    private val _isRefreshing = MutableStateFlow(value = false)
    private val _refreshTrigger = MutableStateFlow(0)
    private val _isBioSaving = MutableStateFlow(false)
    private val _isBioEditorVisible = MutableStateFlow(false)
    private val _bioSaveError = MutableStateFlow<UiText?>(null)
    private val _confirmedBioOverride = MutableStateFlow<Pair<String, String>?>(null)

    private val _savedCreatorProfiles = MutableStateFlow<Map<String, User>>(emptyMap())
    val savedCreatorProfiles: StateFlow<Map<String, User>> = _savedCreatorProfiles.asStateFlow()

    @OptIn(ExperimentalCoroutinesApi::class)
    val savedArtifacts: Flow<PagingData<Artifact>> = _targetUserId.flatMapLatest { userId ->
        _savedCreatorProfiles.value = emptyMap()
        val finalId = userId ?: currentUserId
        if (finalId != null && (userId == null || userId == currentUserId)) {
            artifactRepository.getSavedArtifactsPager(finalId)
                .map { pagingData ->
                    pagingData.map { artifact ->
                        if (artifact.id == _editingId.value && _titleInput.value != null) {
                            artifact.copy(title = _titleInput.value!!)
                        } else {
                            artifact
                        }
                    }
                }
        } else {
            flowOf(PagingData.empty())
        }
    }.cachedIn(viewModelScope)

    fun resolveSavedCreators(artifacts: List<Artifact>) {
        if (artifacts.isEmpty()) return
        val pairs = artifacts
            .map { it.userId to it.author.anonymousId }
            .filter { it.first.isNotBlank() || it.second.isNotBlank() }
            .distinct()
            .filter { (uid, anonId) ->
                !_savedCreatorProfiles.value.containsKey(uid) && !_savedCreatorProfiles.value.containsKey(anonId)
            }
        if (pairs.isEmpty()) return

        viewModelScope.launch {
            try {
                val profiles = userRepository.resolveCreatorProfilesBatch(pairs)
                if (profiles.isNotEmpty()) {
                    _savedCreatorProfiles.update { it + profiles }
                }
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.PROFILE, "SAVED_CREATORS_RESOLUTION_FAILED", emptyMap(), e)
            }
        }
    }

    // Phase 1: Pagination state
    private val _additionalPublishedArtifacts = MutableStateFlow<List<Artifact>>(emptyList())
    private val _lastArtifactDocument = MutableStateFlow<com.google.firebase.firestore.DocumentSnapshot?>(null)
    private val _isMorePublishedLoading = MutableStateFlow(false)
    private val _hasMorePublished = MutableStateFlow(true)

    // Phase 4: Temporary memory buffers for input fields (Invariant 8)
    private val _editingId = MutableStateFlow<String?>(null)
    private val _titleInput = MutableStateFlow<String?>(null)
    private var renameDebounceJob: kotlinx.coroutines.Job? = null

    private var hasLoadedSuccessfully = false
    private var lastKnownHeadPublished = emptyList<Artifact>()

    private val profileDataFlow = combine(_targetUserId, _targetPersonaId, _refreshTrigger) { targetUserId, targetPersonaId, _ ->
        targetUserId to targetPersonaId
    }.flatMapLatest { (targetUserId, targetPersonaId) ->
        hasLoadedSuccessfully = false
        lastKnownHeadPublished = emptyList()
        getProfileDataUseCase(targetUserId, targetPersonaId)
    }

    private val profileContentFlow = combine(
        profileDataFlow.onEach { data ->
            data?.let {
                diagnosticLogger.info(DiagnosticCategory.PROFILE, "PROFILE_LOADED", mapOf("isSelf" to it.isSelf, "publishedCount" to it.publishedArtifacts.size))
            }
        },
        userProfileManager.activeSigilConfig,
        _selectedTab,
        _logoutState,
        _message,
        _isActionLoading,
        _isRefreshing,
        _additionalPublishedArtifacts,
        _isMorePublishedLoading,
        _hasMorePublished,
        _editingId,
        _titleInput
    ) { params ->
        val data = params[0] as ProfileData?
        val sigilConfig = params[1] as SigilConfig
        val selectedTab = params[2] as ProfileTab
        val logoutState = params[3] as LogoutState
        val message = params[4] as UiText?
        val isActionLoading = params[5] as Boolean
        val isRefreshing = params[6] as Boolean
        val additionalPublished = params[7] as List<Artifact>
        val isMoreLoading = params[8] as Boolean
        val hasMore = params[9] as Boolean
        val editingId = params[10] as String?
        val titleInput = params[11] as String?

        // Sync the last document from the live head
        if (data?.lastArtifactDocument != null && _lastArtifactDocument.value == null) {
            _lastArtifactDocument.value = data.lastArtifactDocument
        }

        fun mapArtifact(artifact: Artifact): Artifact {
            return if (artifact.id == editingId && (titleInput != null)) {
                artifact.copy(title = titleInput)
            } else {
                artifact
            }
        }

        val mappedLocalDrafts = data?.localDrafts?.map { draft ->
            val author = data.userProfile?.let { AuthorSnapshot.fromUser(it) } 
                ?: AuthorSnapshot(name = "Private Draft")
            
            val effectiveDraft = if (draft.title.isNullOrBlank()) draft.copy(title = null) else draft

            val artifact = draftMapper.map(
                draft = effectiveDraft,
                author = author,
                fallbackTitle = TimeUtils.formatDraftTitle(draft.createdAt)
            )
            
            DraftUiModel(
                artifact = mapArtifact(artifact),
                reviewProgress = draft.reviewProgress,
                isListened = draft.lifecycle == com.saurabh.artifact.model.ArtifactLifecycle.READY_TO_PUBLISH
            )
        } ?: emptyList()

        var isError = false
        val headPublished: List<Artifact>
        if (data != null) {
            val err = data.artifactsError
            if (err == null) {
                hasLoadedSuccessfully = true
                lastKnownHeadPublished = data.publishedArtifacts
                headPublished = data.publishedArtifacts
                isError = false
            } else {
                if (hasLoadedSuccessfully) {
                    headPublished = lastKnownHeadPublished
                    isError = false
                    if (message == null) {
                        _message.value = ErrorMessageMapper.map(err)
                    }
                } else {
                    headPublished = emptyList()
                    isError = true
                    if (message == null) {
                        _message.value = ErrorMessageMapper.map(err)
                    }
                }
            }
        } else {
            headPublished = emptyList()
            isError = false
        }

        val mappedPublished = (headPublished + additionalPublished)
            .distinctBy { it.id } // Prevent duplicates if item moves between pages
            .map { mapArtifact(it) }

        val mappedCloudDrafts = data?.cloudDrafts?.map { mapArtifact(it) } ?: emptyList()

        ProfileContent(
            data = data,
            sigilConfig = sigilConfig,
            selectedTab = selectedTab,
            logoutState = logoutState,
            message = message,
            isActionLoading = isActionLoading,
            isRefreshing = isRefreshing,
            isMorePublishedLoading = isMoreLoading,
            hasMorePublished = hasMore,
            mappedLocalDrafts = mappedLocalDrafts,
            mappedPublishedArtifacts = mappedPublished,
            mappedCloudDrafts = mappedCloudDrafts,
            isError = isError
        )
    }

    private val playbackStateFlow = combine(
        playbackCoordinator.currentArtifact,
        playbackCoordinator.isPlaying,
        playbackCoordinator.isBuffering,
        playbackCoordinator.currentPosition,
        playbackCoordinator.duration,
    ) { currentlyPlaying, isPlaying, isBuffering, currentPosition, duration ->
        PlaybackState(
            currentlyPlaying = currentlyPlaying,
            isPlaying = isPlaying,
            isBuffering = isBuffering,
            position = currentPosition,
            duration = duration
        )
    }

    private val bioStateFlow = combine(
        _isBioSaving,
        _isBioEditorVisible,
        _bioSaveError,
        _confirmedBioOverride
    ) { isSaving, isEditorVisible, saveError, confirmedBioOverride ->
        BioUiState(
            isSaving = isSaving,
            isEditorVisible = isEditorVisible,
            saveError = saveError,
            confirmedBioOverride = confirmedBioOverride
        )
    }

    val uiState: StateFlow<ProfileUiState> = combine(
        profileContentFlow,
        playbackStateFlow,
        bioStateFlow,
        _targetUserId,
        _targetPersonaId
    ) { content, playback, bioState, targetUserId, targetPersonaId ->
        val data = content.data
        val currentUid = authRepository.currentUser.value?.uid
        
        // SELF DETECTION: True if it matches current UID or matches current user's active persona
        val isActuallySelf = (targetUserId == null && targetPersonaId == null) || 
                            (targetUserId != null && targetUserId == currentUid) ||
                            (data?.isSelf == true)

        val isLoading = data == null

        val effectiveSelectedTab = if (isActuallySelf) {
            content.selectedTab
        } else {
            ProfileTab.PUBLISHED
        }

        val baseUser = data?.userProfile
        val bioOverride = bioState.confirmedBioOverride
        val effectiveUser = if (
            isActuallySelf &&
            baseUser != null &&
            bioOverride != null &&
            (baseUser.id == bioOverride.first || currentUid == bioOverride.first)
        ) {
            if (baseUser.bio == bioOverride.second) {
                _confirmedBioOverride.compareAndSet(bioOverride, null)
                baseUser
            } else {
                baseUser.copy(bio = bioOverride.second)
            }
        } else {
            baseUser
        }

        ProfileUiState(
            userProfile = effectiveUser,
            sigilConfig = content.sigilConfig,
            isSelf = isActuallySelf,
            isResonating = data?.isResonating ?: false,
            isIgnored = data?.isIgnored ?: false,
            selectedTab = effectiveSelectedTab,
            publishedArtifacts = content.mappedPublishedArtifacts,
            cloudDrafts = content.mappedCloudDrafts,
            localDrafts = content.mappedLocalDrafts,
            logoutState = content.logoutState,
            message = content.message,
            isLoading = isLoading,
            isActionLoading = content.isActionLoading,
            isRefreshing = content.isRefreshing,
            isMorePublishedLoading = content.isMorePublishedLoading,
            hasMorePublished = content.hasMorePublished,
            currentlyPlayingArtifact = playback.currentlyPlaying,
            isPlaying = playback.isPlaying,
            isBuffering = playback.isBuffering,
            currentPosition = playback.position.inWholeMilliseconds,
            durationMs = playback.duration.inWholeMilliseconds,
            isError = content.isError,
            isBioSaving = bioState.isSaving,
            isBioEditorVisible = isActuallySelf && bioState.isEditorVisible,
            bioSaveError = bioState.saveError,
        )
    }.catch { e ->
        _message.value = ErrorMessageMapper.map(e)
    }.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(5.seconds),
        initialValue = ProfileUiState(),
    )

    fun refresh() {
        viewModelScope.launch {
            _isRefreshing.value = true
            
            // Reset pagination and confirmed bio override so authoritative refresh takes precedence
            _additionalPublishedArtifacts.value = emptyList()
            _lastArtifactDocument.value = null
            _hasMorePublished.value = true
            _confirmedBioOverride.value = null
            
            _refreshTrigger.value += 1
            delay(800.milliseconds)
            _isRefreshing.value = false
        }
    }

    fun loadMorePublished() {
        val isSelf = uiState.value.isSelf
        val queryId = if (isSelf) {
            currentUserId ?: return
        } else {
            _targetPersonaId.value?.ifBlank { null }
                ?: uiState.value.userProfile?.anonymousId?.ifBlank { null }
                ?: return // Stop immediately: never fall back to targetUserId or currentUserId for other creators
        }

        if (_isMorePublishedLoading.value || !_hasMorePublished.value) return

        val lastDoc = _lastArtifactDocument.value ?: return

        viewModelScope.launch {
            _isMorePublishedLoading.value = true
            
            val result = artifactRepository.getUserArtifactsPage(
                userId = queryId,
                limit = 20,
                lastVisible = lastDoc,
                onlyActive = !isSelf,
                isSelf = isSelf
            )

            result.onSuccess { (newArtifacts, newLastDoc) ->
                if (newArtifacts.isEmpty()) {
                    _hasMorePublished.value = false
                } else {
                    _additionalPublishedArtifacts.value += newArtifacts
                    _lastArtifactDocument.value = newLastDoc
                    if (newArtifacts.size < 20) {
                        _hasMorePublished.value = false
                    }
                }
            }.onFailure { e ->
                diagnosticLogger.error(DiagnosticCategory.PROFILE, "LOAD_MORE_FAILED", throwable = e)
                _message.value = ErrorMessageMapper.map(e)
            }

            _isMorePublishedLoading.value = false
        }
    }

    fun selectTab(tab: ProfileTab) {
        if (!uiState.value.isSelf && tab != ProfileTab.PUBLISHED) {
            return
        }
        _selectedTab.value = tab
    }

    fun setTarget(userId: String?, personaId: String?) {
        _isBioEditorVisible.value = false
        _bioSaveError.value = null
        _confirmedBioOverride.value = null
        savedStateHandle["userId"] = userId
        savedStateHandle["personaId"] = personaId
    }

    fun openBioEditor() {
        if (!uiState.value.isSelf || uiState.value.isLoading || uiState.value.userProfile == null) return
        _bioSaveError.value = null
        _isBioEditorVisible.value = true
    }

    fun dismissBioEditor() {
        if (_isBioSaving.value) return
        _isBioEditorVisible.value = false
        _bioSaveError.value = null
    }

    fun saveBio(rawBio: String) {
        if (!uiState.value.isSelf) return
        val validation = BioValidator().validate(rawBio)
        if (!validation.isValid) {
            _bioSaveError.value = UiText.DynamicString(validation.errorMessage ?: "Invalid bio")
            return
        }
        val uid = currentUserId?.takeIf { it.isNotBlank() }
        if (uid == null) {
            _bioSaveError.value = UiText.StringResource(R.string.unauthenticated_presence)
            return
        }
        if (!_isBioSaving.compareAndSet(false, true)) return

        _bioSaveError.value = null
        viewModelScope.launch {
            try {
                val sanitizedBio = validation.sanitizedBio
                profileInteractionUseCase.updateBio(uid, sanitizedBio)
                    .onSuccess { persistedBio ->
                        _confirmedBioOverride.value = uid to persistedBio
                        _isBioEditorVisible.value = false
                        _bioSaveError.value = null
                        _message.value = if (persistedBio.isEmpty()) {
                            UiText.StringResource(R.string.bio_removed)
                        } else {
                            UiText.StringResource(R.string.bio_saved)
                        }
                    }
                    .onFailure { e ->
                        diagnosticLogger.error(DiagnosticCategory.PROFILE, "BIO_SAVE_FAILED", mapOf(LogKeys.USER_ID to uid), e)
                        _bioSaveError.value = ErrorMessageMapper.map(e)
                    }
            } finally {
                _isBioSaving.value = false
            }
        }
    }

    fun removeBio() {
        saveBio("")
    }

    fun toggleResonance() {
        val currentId = currentUserId ?: return
        val targetPersonaId = _targetPersonaId.value 
            ?: uiState.value.userProfile?.anonymousId?.ifBlank { null }
            ?: return

        if (targetPersonaId == currentId || uiState.value.isSelf) return

        viewModelScope.launch {
            _isActionLoading.value = true
            try {
                profileInteractionUseCase.toggleResonance(currentId, targetPersonaId, uiState.value.isResonating)
                    .onSuccess {
                        _message.value = if (uiState.value.isResonating) 
                            UiText.StringResource(R.string.unfollowed) 
                        else 
                            UiText.StringResource(R.string.now_following)
                    }
                    .onFailure { e ->
                        _message.value = ErrorMessageMapper.map(e)
                    }
            } finally {
                _isActionLoading.value = false
            }
        }
    }

    /**
     * Toggles the "Silent Ignore" state for the target profile.
     */
    fun toggleIgnore() {
        val resolvedTargetId = uiState.value.userProfile?.anonymousId?.takeIf { it.startsWith("usr_") }
            ?: _targetPersonaId.value?.takeIf { it.startsWith("usr_") }
            ?: _targetUserId.value?.takeIf { it.startsWith("usr_") }
            ?: _targetPersonaId.value
            ?: _targetUserId.value
            ?: return

        val currentId = currentUserId ?: return
        if (resolvedTargetId == currentId) return

        val wasIgnored = uiState.value.isIgnored

        viewModelScope.launch {
            _isActionLoading.value = true
            if (wasIgnored) {
                userRepository.unignoreUser(resolvedTargetId)
            } else {
                userRepository.ignoreUser(resolvedTargetId)
            }
            _isActionLoading.value = false
        }
    }

    private val _expandedChapterArtifactId = MutableStateFlow<String?>(null)
    val expandedChapterArtifactId: StateFlow<String?> = _expandedChapterArtifactId.asStateFlow()

    fun toggleChapterCarousel(artifactId: String) {
        _expandedChapterArtifactId.value = if (_expandedChapterArtifactId.value == artifactId) null else artifactId
    }

    fun playAudio(artifact: Artifact, initialPositionMs: Long? = null) {
        if (artifact.audioUrl.isEmpty()) {
            _message.value = UiText.StringResource(R.string.no_voice_yet)
            return
        }

        val currentActive = playbackCoordinator.currentArtifact.value
        if (currentActive?.id == artifact.id) {
            if (initialPositionMs != null) {
                playbackCoordinator.seekTo(initialPositionMs.milliseconds)
                if (!playbackCoordinator.isPlaying.value) {
                    playbackCoordinator.togglePlayPause()
                }
            } else {
                playbackCoordinator.togglePlayPause()
            }
        } else {
            playbackCoordinator.playArtifact(
                artifact = artifact,
                initialPosition = (initialPositionMs ?: 0L).milliseconds,
                source = PlaybackSource.PROFILE_PLAYBACK
            )
        }
    }

    fun togglePlayback() {
        playbackCoordinator.togglePlayPause()
    }

    fun toggleSave(artifact: Artifact) {
        val isSaved = savedIds.value.contains(artifact.id)
        savedArtifactManager.toggleSave(artifact)
        if (!isSaved) {
            _message.value = UiText.StringResource(R.string.saved_to_journey)
        } else {
            _message.value = UiText.StringResource(R.string.removed_from_journey)
        }
    }

    fun renameDraft(draftId: String, newTitle: String) {
        // Update local buffer immediately for zero-latency UI
        _editingId.value = draftId
        _titleInput.value = newTitle

        renameDebounceJob?.cancel()
        renameDebounceJob = viewModelScope.launch {
            delay(500.milliseconds)
            
            diagnosticLogger.info(DiagnosticCategory.PROFILE, "DRAFT_RENAME_STARTED", mapOf(LogKeys.DRAFT_ID to draftId, "newTitle" to newTitle))
            profileInteractionUseCase.renameDraft(draftId, newTitle)
                .onSuccess {
                    _message.value = UiText.StringResource(R.string.draft_renamed)
                    // Clear buffer ONLY after successful persistence to let Room take authority back
                    if (_editingId.value == draftId) {
                        _editingId.value = null
                        _titleInput.value = null
                    }
                }
                .onFailure { e ->
                    _message.value = ErrorMessageMapper.map(e)
                    // Also clear on failure to revert to Room truth
                    if (_editingId.value == draftId) {
                        _editingId.value = null
                        _titleInput.value = null
                    }
                }
        }
    }

    fun deleteDraft(draftId: String) {
        diagnosticLogger.info(DiagnosticCategory.PROFILE, "DRAFT_DELETE_STARTED", mapOf(LogKeys.DRAFT_ID to draftId))
        viewModelScope.launch {
            _isActionLoading.value = true
            profileInteractionUseCase.deleteDraft(draftId)
                .onSuccess {
                    diagnosticLogger.info(DiagnosticCategory.PROFILE, "DRAFT_DELETE_SUCCESS", mapOf(LogKeys.DRAFT_ID to draftId))
                    _message.value = UiText.StringResource(R.string.draft_deleted)
                }
                .onFailure { e ->
                    diagnosticLogger.error(DiagnosticCategory.PROFILE, "DRAFT_DELETE_FAILED", mapOf(LogKeys.DRAFT_ID to draftId), e)
                    _message.value = ErrorMessageMapper.map(e)
                }
            _isActionLoading.value = false
        }
    }

    fun renamePublishedArtifact(artifactId: String, newTitle: String) {
        // Update local buffer immediately for zero-latency UI
        _editingId.value = artifactId
        _titleInput.value = newTitle

        renameDebounceJob?.cancel()
        renameDebounceJob = viewModelScope.launch {
            delay(500.milliseconds)
            
            diagnosticLogger.info(DiagnosticCategory.PROFILE, "ARTIFACT_RENAME_STARTED", mapOf(LogKeys.ARTIFACT_ID to artifactId, "newTitle" to newTitle))
            profileInteractionUseCase.renamePublishedArtifact(artifactId, newTitle)
                .onSuccess {
                    _message.value = UiText.StringResource(R.string.reflection_renamed)
                    // Clear buffer ONLY after successful persistence to let Room take authority back
                    if (_editingId.value == artifactId) {
                        _editingId.value = null
                        _titleInput.value = null
                    }
                }
                .onFailure { e ->
                    _message.value = ErrorMessageMapper.map(e)
                    // Also clear on failure to revert to Room truth
                    if (_editingId.value == artifactId) {
                        _editingId.value = null
                        _titleInput.value = null
                    }
                }
        }
    }

    fun deletePublishedArtifact(artifactId: String) {
        diagnosticLogger.info(DiagnosticCategory.PROFILE, "ARTIFACT_DELETE_STARTED", mapOf(LogKeys.ARTIFACT_ID to artifactId))
        viewModelScope.launch {
            _isActionLoading.value = true
            profileInteractionUseCase.deletePublishedArtifact(artifactId)
                .onSuccess {
                    diagnosticLogger.info(DiagnosticCategory.PROFILE, "ARTIFACT_DELETE_SUCCESS", mapOf(LogKeys.ARTIFACT_ID to artifactId))
                    _message.value = UiText.StringResource(R.string.reflection_deleted)
                }
                .onFailure { e ->
                    diagnosticLogger.error(DiagnosticCategory.PROFILE, "ARTIFACT_DELETE_FAILED", mapOf(LogKeys.ARTIFACT_ID to artifactId), e)
                    _message.value = ErrorMessageMapper.map(e)
                }
            _isActionLoading.value = false
        }
    }

    fun clearMessage() {
        _message.value = null
    }

    fun logout() {
        viewModelScope.launch {
            _logoutState.value = LogoutState.Loading
            val key = CleanupEventKey(
                targetUid = authRepository.currentUser.value?.uid ?: "",
                sessionInstanceId = sessionManager.localSessionId.first() ?: "UNKNOWN"
            )
            logoutCoordinator.executeLogout(key)
                .onSuccess {
                    _logoutState.value = LogoutState.Success
                }
                .onFailure { e ->
                    _logoutState.value = LogoutState.Error(ErrorMessageMapper.map(e))
                }
        }
    }

    fun resetLogoutState() {
        _logoutState.value = LogoutState.Idle
    }
}


sealed class LogoutState {
    data object Idle : LogoutState()
    data object Loading : LogoutState()
    data object Success : LogoutState()
    data class Error(val message: UiText) : LogoutState()
}
