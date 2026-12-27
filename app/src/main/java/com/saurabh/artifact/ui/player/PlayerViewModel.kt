package com.saurabh.artifact.ui.player

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.saurabh.artifact.audio.PlaybackCoordinator
import com.saurabh.artifact.audio.ReviewSessionManager
import com.saurabh.artifact.audio.ReviewState
import com.saurabh.artifact.domain.feed.ReactionUseCase
import com.saurabh.artifact.domain.player.DeleteArtifactUseCase
import com.saurabh.artifact.domain.player.GetPlayerContextUseCase
import com.saurabh.artifact.domain.player.PlayerInteractionUseCase
import com.saurabh.artifact.domain.player.PlayerMetadata
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.diagnostics.LogKeys
import com.saurabh.artifact.model.*
import com.saurabh.artifact.repository.AuthRepository
import com.saurabh.artifact.repository.PlayableArtifactRepository
import com.saurabh.artifact.repository.UserRepository
import dagger.Lazy
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.retryWhen
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import javax.inject.Inject
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

@HiltViewModel
class PlayerViewModel @Inject constructor(
    private val savedStateHandle: SavedStateHandle,
    private val playbackCoordinator: PlaybackCoordinator,
    private val authRepository: AuthRepository,
    private val reactionUseCase: Lazy<ReactionUseCase>,
    private val playerInteractionUseCase: Lazy<PlayerInteractionUseCase>,
    getPlayerContextUseCase: GetPlayerContextUseCase,
    private val playableArtifactRepository: Lazy<PlayableArtifactRepository>,
    private val reviewSessionManager: ReviewSessionManager,
    private val deleteArtifactUseCase: Lazy<DeleteArtifactUseCase>,
    private val publishingPolicy: com.saurabh.artifact.domain.review.publishing.PublishingReviewPolicy,
    private val diagnosticLogger: DiagnosticLogger,
    private val userRepository: Lazy<UserRepository>? = null,
    private val sessionScopeManager: Lazy<com.saurabh.artifact.security.SessionScopeManager>? = null
) : ViewModel() {

    private var resolutionJob: kotlinx.coroutines.Job? = null

    private val _isExpanded = savedStateHandle.getStateFlow("is_expanded", false)
    private val _showAdvancedControls = MutableStateFlow(false)
    private val _showChapterSelector = MutableStateFlow(false)
    val showChapterSelector: StateFlow<Boolean> = _showChapterSelector.asStateFlow()

    private val _showDisagreeExplanationSheet = MutableStateFlow(false)
    val showDisagreeExplanationSheet: StateFlow<Boolean> = _showDisagreeExplanationSheet.asStateFlow()

    fun setShowChapterSelector(show: Boolean) {
        _showChapterSelector.value = show
    }

    fun setShowDisagreeExplanationSheet(show: Boolean) {
        _showDisagreeExplanationSheet.value = show
    }

    fun onDisagreeClick() {
        if (uiState.value.isOwner) return
        val artifactId = uiState.value.currentArtifact?.id ?: return
        val userId = authRepository.currentUser.value?.uid ?: return

        val wasDisliked = uiState.value.isDisliked
        toggleResonate(ReactionType.DISAGREE)
        if (!wasDisliked) {
            _showDisagreeExplanationSheet.value = true
        }
    }

    fun dismissDisagreeExplanationSheet() {
        _showDisagreeExplanationSheet.value = false
    }

    fun seekToChapter(chapter: ArtifactChapter) {
        seekTo(chapter.startTimeMs)
    }

    private val _interactionError = MutableSharedFlow<String>(replay = 0)
    val interactionError: SharedFlow<String> = _interactionError.asSharedFlow()

    private val _navigateToPublish = MutableSharedFlow<String>(replay = 0)
    val navigateToPublish: SharedFlow<String> = _navigateToPublish.asSharedFlow()

    private val _shareEvent = MutableSharedFlow<SharePayload>(replay = 0)
    val shareEvent: SharedFlow<SharePayload> = _shareEvent.asSharedFlow()

    private val _playerError = MutableStateFlow<String?>(null)

    private val _currentPlayableArtifact = MutableStateFlow<PlayableArtifact?>(null)
    private val _loadState = MutableStateFlow(PlayerLoadState.IDLE)

    // Consolidated metadata from UseCase - Live and Atomic
    private val metadata: StateFlow<PlayerMetadata> = getPlayerContextUseCase.execute(
        artifactFlow = playbackCoordinator.currentArtifact,
        isExpandedFlow = _isExpanded
    ).retryWhen { cause, _ ->
        reportError(cause.message ?: "Metadata synchronization error", DiagnosticCategory.PLAYER, cause)
        playbackCoordinator.currentArtifact.drop(1).map { true }.firstOrNull() ?: false
    }.catch { e ->
        reportError(e.message ?: "Metadata synchronization error", DiagnosticCategory.PLAYER, e)
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), PlayerMetadata())

    init {
        viewModelScope.launch {
            authRepository.currentUser.collect { user ->
                if (user == null) {
                    resetState()
                }
            }
        }

        viewModelScope.launch {
            playbackCoordinator.error.collect { errorMessage ->
                reportError(errorMessage, DiagnosticCategory.PLAYER)
            }
        }

        // Phase 1 & 7: State Synchronization and Debug Logging
        viewModelScope.launch {
            playbackCoordinator.currentArtifact
                .distinctUntilChanged { old, new -> old?.id == new?.id }
                .collect { artifact ->
                    val currentPlayable = _currentPlayableArtifact.value
                    
                    if (artifact != null && currentPlayable != null && artifact.id != currentPlayable.id) {
                        diagnosticLogger.info(DiagnosticCategory.SYNC, "PLAYER_ID_MISMATCH_PURGE", mapOf("staleId" to currentPlayable.id, "newId" to artifact.id))
                        _currentPlayableArtifact.value = null
                        _loadState.value = PlayerLoadState.IDLE
                    } else if (artifact == null && currentPlayable != null && _loadState.value != PlayerLoadState.LOADING && _loadState.value != PlayerLoadState.LOADED) {
                        _currentPlayableArtifact.value = null
                        _loadState.value = PlayerLoadState.IDLE
                    }
                }
        }
    }

    private fun resetState() {
        diagnosticLogger.info(DiagnosticCategory.PLAYER, "PLAYER_RESET_STATE")
        setExpanded(false)
        _showAdvancedControls.value = false
        _currentPlayableArtifact.value = null
        _loadState.value = PlayerLoadState.IDLE
        _playerError.value = null
        playbackCoordinator.stop()
    }

    private fun reportError(message: String, category: DiagnosticCategory, throwable: Throwable? = null) {
        diagnosticLogger.error(category, "PLAYER_ERROR_REPORTED", mapOf("message" to message), throwable)
        _playerError.value = message
        viewModelScope.launch {
            _interactionError.emit(message)
        }
    }

    private fun mapAppErrorToUserMessage(error: Throwable): String {
        return when (AppError.from(error)) {
            is AppError.NotFound -> "This artifact is no longer available."
            is AppError.PermissionDenied -> "This artifact isn't available to you."
            is AppError.NetworkFailure -> "Connection lost. Please check your network."
            is AppError.Unauthenticated -> "Please sign in to continue."
            else -> "Something went wrong. Please try again."
        }
    }

    // High-frequency playback state
    private val playbackState = combine(
        playbackCoordinator.currentArtifact,
        playbackCoordinator.isPlaying,
        playbackCoordinator.isBuffering,
        playbackCoordinator.smoothPosition,
        playbackCoordinator.duration,
        playbackCoordinator.playbackSpeed,
        playbackCoordinator.isSkipSilenceEnabled
    ) { params ->
        PlaybackSubState(
            artifact = params[0] as Artifact?,
            isPlaying = params[1] as Boolean,
            isBuffering = params[2] as Boolean,
            position = params[3] as Duration,
            duration = params[4] as Duration,
            speed = params[5] as Float,
            isSilenceSkipEnabled = params[6] as Boolean
        )
    }.distinctUntilChanged()

    // Isolated transcript lookup - Optimized with Binary Search and Distinct emission
    private val currentTranscriptSegment = combine(
        playbackCoordinator.currentArtifact,
        playbackCoordinator.smoothPosition
    ) { artifact, position ->
        artifact?.transcript?.findSegmentAt(position.inWholeMilliseconds)
    }.distinctUntilChanged { old, new ->
        old?.id == new?.id
    }

    private val userIdentityFlow = combine(
        authRepository.currentUser.map { it?.uid }.distinctUntilChanged(),
        authRepository.userData.map { it?.anonymousId }.distinctUntilChanged()
    ) { uid, anonymousId ->
        UserIdentity(uid = uid, anonymousId = anonymousId)
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    private val creatorProfileFlow: Flow<User?> = playbackCoordinator.currentArtifact
        .flatMapLatest { artifact ->
            if (artifact != null && userRepository != null) {
                userRepository.get().observeCreatorProfile(artifact.userId, artifact.author.anonymousId)
            } else {
                flowOf(null)
            }
        }

    private val resolvedPlayerArtifactFlow: Flow<Pair<Artifact?, PlayerArtifact?>> = combine(
        playbackCoordinator.currentArtifact,
        creatorProfileFlow
    ) { artifact: Artifact?, creatorProfile: User? ->
        if (artifact == null) return@combine null to null
        val resolved = ResolvedCreatorIdentity.resolve(artifact, creatorProfile)

        val playerArtifact = artifact.toPlayerArtifact().copy(
            author = AuthorSnapshot(
                anonymousId = resolved.personaId,
                name = resolved.name,
                sigil = resolved.sigil,
                sigilSeed = resolved.sigilSeed,
                sigilColor = resolved.sigilColor,
                sigilConfig = resolved.sigilConfig
            ),
            avatarConfig = resolved.avatarConfig
        )
        artifact to playerArtifact
    }

    private val staticState = combine(
        resolvedPlayerArtifactFlow,
        metadata,
        userIdentityFlow,
        _isExpanded,
        _showAdvancedControls
    ) { resolvedPair: Pair<Artifact?, PlayerArtifact?>, md: PlayerMetadata, identity: UserIdentity, expanded: Boolean, advanced: Boolean ->
        val (artifact, playerArtifact) = resolvedPair
        val currentUid = identity.uid
        val currentAnonId = identity.anonymousId
        val isOwner = artifact != null && (
            (artifact.userId.isNotEmpty() && currentUid != null && artifact.userId == currentUid) ||
            (artifact.author.anonymousId.isNotEmpty() && currentAnonId != null && artifact.author.anonymousId == currentAnonId)
        )
        val isMetadataSynced = artifact != null && md.artifactId == artifact.id
        val mode = when {
            artifact == null -> PlayerMode.HIDDEN
            expanded -> PlayerMode.FULLSCREEN
            else -> PlayerMode.MINI
        }

        val internalOwnerId = playerArtifact?.author?.anonymousId ?: artifact?.author?.anonymousId ?: ""
        val effectiveSavedCount = when {
            isMetadataSynced && md.savedCount > 0L -> md.savedCount
            artifact != null && artifact.savedCount > 0L -> artifact.savedCount
            isMetadataSynced -> md.savedCount
            else -> artifact?.savedCount ?: 0L
        }

        val syncedPlayerArtifact = playerArtifact?.copy(
            qualifiedPlayCount = if (isMetadataSynced) md.qualifiedPlayCount else (artifact?.qualifiedPlayCount ?: 0L),
            commentCount = if (isMetadataSynced) md.commentCount else (artifact?.commentCount ?: 0L),
            savedCount = effectiveSavedCount
        )

        PlayerStaticState(
            artifact = syncedPlayerArtifact,
            internalOwnerId = internalOwnerId,
            isOwner = isOwner,
            isDraft = artifact?.isDraft == true,
            recommendationState = artifact?.recommendationState ?: RecommendationState.ACTIVE,
            isResonated = if (isMetadataSynced) md.isResonated else false,
            resonanceSyncStatus = if (isMetadataSynced) md.resonanceSyncStatus else InteractionSyncStatus.SYNCED,
            selectedReactionType = md.selectedReactionType,
            isResonating = if (isMetadataSynced) md.isResonating else false,
            followSyncStatus = if (isMetadataSynced) md.followSyncStatus else InteractionSyncStatus.SYNCED,
            isSaved = if (isMetadataSynced) md.isSaved else false,
            saveSyncStatus = if (isMetadataSynced) md.saveSyncStatus else InteractionSyncStatus.SYNCED,
            resonanceSummary = if (isMetadataSynced) md.resonanceSummary else "",
            resonanceCount = if (isMetadataSynced) md.resonanceCount else 0,
            canShowResonators = if (isMetadataSynced) md.canShowResonators else false,
            qualifiedPlayCount = if (isMetadataSynced) md.qualifiedPlayCount else (artifact?.qualifiedPlayCount ?: 0L),
            commentCount = if (isMetadataSynced) md.commentCount else (artifact?.commentCount ?: 0L),
            savedCount = effectiveSavedCount,
            playerMode = mode,
            isExpanded = expanded,
            showAdvancedControls = advanced
        )
    }.distinctUntilChanged()

    private val dynamicState = combine(
        playbackState,
        reviewSessionManager.reviewProgress,
        currentTranscriptSegment,
        playbackCoordinator.sleepTimerRemaining
    ) { pb, reviewState, transcriptSegment, sleepTimer ->
        val progress = if (pb.duration > Duration.ZERO) (pb.position / pb.duration).toFloat() else 0f
        val furthestProgress = if (reviewState.artifactId == pb.artifact?.id) reviewState.progress else 0f

        PlayerDynamicState(
            isPlaying = pb.isPlaying,
            isBuffering = pb.isBuffering,
            currentPosition = pb.position.inWholeMilliseconds,
            durationMs = pb.duration.inWholeMilliseconds,
            playbackSpeed = pb.speed,
            playbackProgress = progress,
            listeningProgress = furthestProgress,
            isSilenceSkipEnabled = pb.isSilenceSkipEnabled,
            sleepTimerMillisRemaining = sleepTimer?.inWholeMilliseconds,
            currentTranscriptSegment = transcriptSegment
        )
    }.distinctUntilChanged()

    val uiState: StateFlow<PlayerUiState> = combine(
        staticState,
        dynamicState,
        reviewSessionManager.reviewProgress,
        playbackCoordinator.currentProgress,
        _loadState,
        _playerError,
        _currentPlayableArtifact,
        _showChapterSelector
    ) { params ->
        val static = params[0] as PlayerStaticState
        val dynamic = params[1] as PlayerDynamicState
        val review = params[2] as ReviewState
        val listenerReview = params[3] as com.saurabh.artifact.audio.validation.ReviewProgress?
        val loadState = params[4] as PlayerLoadState
        val loadError = params[5] as String?
        val playable = params[6] as PlayableArtifact?
        val showChapterSelector = params[7] as Boolean

        val artifact = static.artifact
        val chapters = artifact?.chapters ?: emptyList()
        val activeChapter = chapters.lastOrNull { dynamic.currentPosition >= it.startTimeMs } ?: chapters.firstOrNull()

        if (artifact != null && playable != null && playable.originalArtifact == null) {
            diagnosticLogger.trace(DiagnosticCategory.PLAYER, "PLAYER_PLAYABLE_ORIGINAL_MISSING", mapOf(LogKeys.ARTIFACT_ID to artifact.id))
        }

        val isReviewMatching = artifact != null && review.artifactId == artifact.id
        val isListenerReviewMatching = artifact != null && listenerReview?.artifactId == artifact.id

        val effectivePlayerMode = when {
            static.isExpanded -> {
                if (artifact != null || playable != null || loadState == PlayerLoadState.LOADING || loadState == PlayerLoadState.ERROR) {
                    PlayerMode.FULLSCREEN
                } else {
                    PlayerMode.HIDDEN
                }
            }
            artifact != null -> PlayerMode.MINI
            else -> PlayerMode.HIDDEN
        }
        
        PlayerUiState(
            currentArtifact = artifact,
            internalOwnerId = static.internalOwnerId,
            currentPlayableArtifact = playable,
            loadState = loadState,
            error = loadError,
            isPlaying = dynamic.isPlaying,
            isBuffering = dynamic.isBuffering,
            currentPosition = dynamic.currentPosition,
            durationMs = dynamic.durationMs,
            playbackSpeed = dynamic.playbackSpeed,
            playbackProgress = dynamic.playbackProgress,
            listeningProgress = dynamic.listeningProgress,
            isExpanded = static.isExpanded,
            playerMode = effectivePlayerMode,
            qualifiedPlayCount = static.qualifiedPlayCount,
            commentCount = static.commentCount,
            savedCount = static.savedCount,
            isResonated = static.isResonated && static.selectedReactionType != ReactionType.DISAGREE && static.selectedReactionType != ReactionType.RESPECTFUL_DISAGREEMENT,
            isDisliked = static.selectedReactionType == ReactionType.DISAGREE || static.selectedReactionType == ReactionType.RESPECTFUL_DISAGREEMENT,
            disagreeCount = (static.resonanceCount - 1).coerceAtLeast(0).toLong(),
            showDisagreeExplanationSheet = _showDisagreeExplanationSheet.value,
            resonanceSyncStatus = static.resonanceSyncStatus,
            selectedReactionType = static.selectedReactionType,
            isResonating = static.isResonating,
            followSyncStatus = static.followSyncStatus,
            isSaved = static.isSaved,
            saveSyncStatus = static.saveSyncStatus,
            isOwner = static.isOwner,
            recommendationState = static.recommendationState,
            resonanceCount = static.resonanceCount,
            resonanceSummary = static.resonanceSummary,
            canShowResonators = static.canShowResonators,
            isSilenceSkipEnabled = dynamic.isSilenceSkipEnabled,
            sleepTimerMillisRemaining = dynamic.sleepTimerMillisRemaining,
            currentTranscriptSegment = dynamic.currentTranscriptSegment,
            showAdvancedControls = static.showAdvancedControls,
            activeChapter = activeChapter,
            showChapterSelector = showChapterSelector,
            
            // DECISION: Map progress based on whether it's a draft review or a listener unlock
            coveragePercent = if (static.isDraft) {
                if (isReviewMatching) review.coveragePercent else 0f
            } else {
                if (isListenerReviewMatching) listenerReview?.coveragePercent ?: 0f else 0f
            },
            isThresholdMet = if (static.isDraft) {
                if (isReviewMatching) review.isThresholdMet else false
            } else {
                if (isListenerReviewMatching) listenerReview?.isValidationMet ?: false else false
            },
            isPlaybackEnded = if (static.isDraft) {
                if (isReviewMatching) review.isPlaybackEnded else false
            } else {
                if (isListenerReviewMatching) listenerReview?.hasReachedEnd ?: false else false
            },
            requiredCoverage = publishingPolicy.minCoverage,
            isReachedEndRequired = publishingPolicy.requireReachedEnd
        )
    }.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(5000),
        initialValue = PlayerUiState()
    )

    /**
     * Derived state for review interactions. Narrowed to prevent unnecessary recompositions 
     * in the ReviewInteractionLayer during playback position updates.
     */
    val reviewInteractionState: StateFlow<ReviewInteractionUiState> = uiState
        .map { state ->
            ReviewInteractionUiState(
                coveragePercent = state.coveragePercent,
                isThresholdMet = state.isThresholdMet,
                isPlaybackEnded = state.isPlaybackEnded,
                requiredCoverage = state.requiredCoverage,
                isReachedEndRequired = state.isReachedEndRequired
            )
        }
        .distinctUntilChanged()
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), ReviewInteractionUiState())

    init {
        // Structural Diagnostic Logging (Phase 1 Refinement)
        viewModelScope.launch {
            uiState.map { state ->
                PlayerDiagnosticState(
                    artifactId = state.currentArtifact?.id,
                    isExpanded = state.isExpanded,
                    playerMode = state.playerMode,
                    isOwner = state.isOwner,
                    isThresholdMet = state.isThresholdMet,
                    loadState = state.loadState
                )
            }
            .distinctUntilChanged()
            .collect { diagnosticState ->
                diagnosticLogger.debug(
                    DiagnosticCategory.PLAYER,
                    "PLAYER_UI_STRUCTURE_CHANGED",
                    mapOf(
                        LogKeys.ARTIFACT_ID to (diagnosticState.artifactId ?: "null"),
                        "isExpanded" to diagnosticState.isExpanded,
                        "playerMode" to diagnosticState.playerMode.name,
                        "isOwner" to diagnosticState.isOwner,
                        "isThresholdMet" to diagnosticState.isThresholdMet,
                        "loadState" to diagnosticState.loadState.name
                    )
                )
            }
        }

        viewModelScope.launch {
            reviewSessionManager.reviewProgress
                .map { it.artifactId to it.isThresholdMet }
                .distinctUntilChanged()
                .collect { (artifactId, isThresholdMet) ->
                    if (isThresholdMet && artifactId != null) {
                        val active = playbackCoordinator.activePlayback.value
                        diagnosticLogger.debug(
                            DiagnosticCategory.PLAYER, 
                            "NAVIGATE_TO_PUBLISH_CHECK", 
                            mapOf(
                                "playbackType" to (active?.playbackType?.name ?: "null"), 
                                LogKeys.ARTIFACT_ID to artifactId
                            )
                        )
                        
                        if (active?.artifactId == artifactId && 
                            active.playbackType == com.saurabh.artifact.audio.PlaybackType.DRAFT_PREVIEW &&
                            active.source != PlaybackSource.NOTIFICATION &&
                            active.source != PlaybackSource.REVIEW_DRAFT) {
                            _navigateToPublish.emit(artifactId)
                        }
                    }
                }
        }
    }

    fun toggleResonate(type: ReactionType = ReactionType.I_HEAR_YOU) {
        if (uiState.value.isOwner) return
        val artifactId = uiState.value.currentArtifact?.id ?: return
        val userId = authRepository.currentUser.value?.uid ?: return

        // REFACTOR: Optimistic state is now handled by ReactionRepository -> PendingInteractionDao -> UseCase
        viewModelScope.launch {
            reactionUseCase.get().toggleReaction(artifactId, userId, type).onFailure { error ->
                reportError(mapAppErrorToUserMessage(error), DiagnosticCategory.RESONATE, error)
            }
        }
    }

    fun toggleResonanceConnection() {
        if (uiState.value.currentArtifact == null) return
        val currentUserId = authRepository.currentUser.value?.uid ?: run {
            diagnosticLogger.warn(
                DiagnosticCategory.RESONANCE, 
                "RESONANCE_CONNECTION_BLOCKED", 
                mapOf("reason" to "USER_NULL")
            )
            return
        }
        if (uiState.value.isOwner) return

        val targetPersonaId = uiState.value.currentArtifact?.author?.anonymousId ?: uiState.value.internalOwnerId
        if (targetPersonaId.isBlank()) return

        val wasResonating = metadata.value.isResonating
        
        // REFACTOR: Optimistic state handled by interaction DAO layer
        viewModelScope.launch {
            playerInteractionUseCase.get().toggleResonanceConnection(currentUserId, targetPersonaId, wasResonating)
                .onFailure { error ->
                    reportError(mapAppErrorToUserMessage(error), DiagnosticCategory.RESONANCE, error)
                }
        }
    }

    fun toggleSave() {
        if (uiState.value.isOwner) return
        val artifact = playbackCoordinator.currentArtifact.value ?: return

        viewModelScope.launch {
            playerInteractionUseCase.get().toggleSave(artifact)
        }
    }

    fun playArtifact(artifact: Artifact, collection: List<Artifact> = emptyList(), source: PlaybackSource = PlaybackSource.FEED_PLAYBACK) {
        // 1. Guard against redundant resets for the SAME artifact
        val isAlreadyActive = playbackCoordinator.currentArtifact.value?.id == artifact.id
        
        if (isAlreadyActive && _loadState.value != PlayerLoadState.ERROR) {
            diagnosticLogger.debug(DiagnosticCategory.NAVIGATION, "PLAYER_RE-ENTRY_SKIPPED", mapOf("artifactId" to artifact.id, "source" to source.name))
            setExpanded(true)
            return
        }

        diagnosticLogger.debug(DiagnosticCategory.NAVIGATION, "PLAYER_SCREEN_ENTERED", mapOf("source" to "playArtifact", "artifactId" to artifact.id))
        setExpanded(true)
        _loadState.value = PlayerLoadState.LOADED
        if (_currentPlayableArtifact.value?.id != artifact.id) {
            _currentPlayableArtifact.value = null
        }
        playbackCoordinator.playArtifact(
            artifact = artifact,
            collection = collection,
            source = source
        )
    }

    fun playArtifactById(artifactId: String, source: PlaybackSource = PlaybackSource.FEED_PLAYBACK) {
        // 1. Guard against redundant resets for the SAME artifact
        // This prevents the UI from flickering back to LOADING when re-triggered by rotation or duplicate intents
        val isAlreadyActive = playbackCoordinator.currentArtifact.value?.id == artifactId
        
        if (isAlreadyActive && _loadState.value != PlayerLoadState.ERROR) {
            diagnosticLogger.debug(DiagnosticCategory.NAVIGATION, "PLAYER_ID_RE-ENTRY_SKIPPED", mapOf("artifactId" to artifactId, "source" to source.name))
            setExpanded(true)
            return
        }

        // 2. Cancel existing resolution to prevent races from rapid successive deep links
        resolutionJob?.cancel()
        
        resolutionJob = viewModelScope.launch {
            diagnosticLogger.debug(DiagnosticCategory.NAVIGATION, "PLAYER_SCREEN_ENTERED", mapOf("source" to "playArtifactById", "artifactId" to artifactId))
            setExpanded(true)
            _loadState.value = PlayerLoadState.LOADING
            _playerError.value = null
            
            playableArtifactRepository.get().resolveArtifact(artifactId, source).fold(
                onSuccess = { playable ->
                    _currentPlayableArtifact.value = playable
                    _loadState.value = PlayerLoadState.LOADED

                    // Track resolution success with source context
                    playbackCoordinator.trackPlayableStart(playable)
                    
                    if (playable.originalArtifact != null) {
                        playArtifact(playable.originalArtifact, source = source)
                    } else if (playable.originalDraft != null) {
                        // For drafts, we use the reviewSessionManager to handle progress tracking
                        reviewSessionManager.startReview(playable.id, source)
                    }
                },
                onFailure = { error ->
                    // Ignore cancellation errors as they are expected when a newer request arrives
                    if (error !is CancellationException) {
                        _loadState.value = PlayerLoadState.ERROR
                        reportError(mapAppErrorToUserMessage(error), DiagnosticCategory.PLAYER, error)
                    }
                }
            )
        }
    }

    fun togglePlayPause() {
        playbackCoordinator.togglePlayPause()
    }

    fun stop() {
        playbackCoordinator.stop()
    }

    fun seekTo(position: Long) {
        playbackCoordinator.seekTo(position.milliseconds)
        playbackCoordinator.updateScrubbingPosition(null)
    }

    fun onScrubbing(position: Long) {
        playbackCoordinator.updateScrubbingPosition(position.milliseconds)
    }

    fun setPlaybackSpeed(speed: Float) {
        playbackCoordinator.setPlaybackSpeed(speed)
    }

    fun toggleSilenceSkipping() {
        playbackCoordinator.setSkipSilenceEnabled(!playbackCoordinator.isSkipSilenceEnabled.value)
    }

    fun setExpanded(expanded: Boolean) {
        savedStateHandle["is_expanded"] = expanded
    }

    fun setShowAdvancedControls(show: Boolean) {
        _showAdvancedControls.value = show
    }

    fun rewind() {
        viewModelScope.launch {
            val currentPos = playbackCoordinator.smoothPosition.first()
            val newPos = (currentPos - 10.seconds).coerceAtLeast(Duration.ZERO)
            playbackCoordinator.seekTo(newPos)
        }
    }

    fun forward() {
        viewModelScope.launch {
            val currentPos = playbackCoordinator.smoothPosition.first()
            val duration = playbackCoordinator.duration.first()
            val newPos = (currentPos + 10.seconds).coerceAtMost(duration)
            playbackCoordinator.seekTo(newPos)
        }
    }

    fun deleteCurrentArtifact() {
        val artifact = playbackCoordinator.currentArtifact.value ?: return
        
        // Phase 6: Action Safety
        if (!artifact.isDraft) {
            diagnosticLogger.warn(
                DiagnosticCategory.PLAYER, 
                "DELETE_BLOCKED_PUBLISHED", 
                mapOf(LogKeys.ARTIFACT_ID to artifact.id)
            )
            return
        }

        viewModelScope.launch {
            deleteArtifactUseCase.get().execute(artifact)
                .onSuccess {
                    playbackCoordinator.stop()
                    setExpanded(false)
                }.onFailure { e ->
                    reportError(mapAppErrorToUserMessage(e), DiagnosticCategory.PLAYER, e)
                }
        }
    }

    fun onEditClick(onNavigate: (String) -> Unit) {
        val artifact = uiState.value.currentArtifact
        // Actually, we should use the internal state for safety
        val originalArtifact = playbackCoordinator.currentArtifact.value
        if (originalArtifact?.isDraft == true) {
            setExpanded(false)
            onNavigate(originalArtifact.id)
        } else {
            diagnosticLogger.warn(
                DiagnosticCategory.NAVIGATION, 
                "EDIT_NAVIGATION_BLOCKED", 
                mapOf(
                    LogKeys.ARTIFACT_ID to (artifact?.id ?: "null"), 
                    "reason" to "NON_DRAFT"
                )
            )
        }
    }

    fun onPublishClick(onNavigate: (String) -> Unit) {
        val originalArtifact = playbackCoordinator.currentArtifact.value
        val isThresholdMet = uiState.value.isThresholdMet
        if (originalArtifact?.isDraft == true && isThresholdMet) {
            setExpanded(false)
            onNavigate(originalArtifact.id)
        } else {
            diagnosticLogger.warn(
                DiagnosticCategory.NAVIGATION, 
                "PUBLISH_NAVIGATION_BLOCKED", 
                mapOf(
                    LogKeys.ARTIFACT_ID to (originalArtifact?.id ?: "null"), 
                    "isDraft" to (originalArtifact?.isDraft ?: false), 
                    "isThresholdMet" to isThresholdMet
                )
            )
        }
    }

    fun onShareClicked() {
        val artifact = uiState.value.currentArtifact ?: return
        
        // Phase 6: Safety check using centralized eligibility
        if (!com.saurabh.artifact.util.ShareEligibility.canShare(isPublic = true, isDraft = artifact.isDraft)) {
            return
        }

        viewModelScope.launch {
            _shareEvent.emit(
                SharePayload(
                    artifactId = artifact.id,
                    title = artifact.title,
                    authorName = artifact.author.name,
                    authorSigil = artifact.author.sigil,
                    shareUrl = com.saurabh.artifact.util.ShareUrlGenerator.generateArtifactUrl(artifact.id)
                )
            )
        }
    }

    fun startSleepTimer(minutes: Int) {
        playbackCoordinator.startSleepTimer(minutes.minutes)
    }
}

private data class UserIdentity(
    val uid: String? = null,
    val anonymousId: String? = null
)

private data class PlayerDiagnosticState(
    val artifactId: String?,
    val isExpanded: Boolean,
    val playerMode: PlayerMode,
    val isOwner: Boolean,
    val isThresholdMet: Boolean,
    val loadState: PlayerLoadState
)

private data class PlaybackSubState(
    val artifact: Artifact?,
    val isPlaying: Boolean,
    val isBuffering: Boolean,
    val position: Duration,
    val duration: Duration,
    val speed: Float,
    val isSilenceSkipEnabled: Boolean
)

private data class PlayerStaticState(
    val artifact: PlayerArtifact? = null,
    val internalOwnerId: String = "",
    val isOwner: Boolean = false,
    val isDraft: Boolean = false,
    val recommendationState: RecommendationState = RecommendationState.ACTIVE,
    val isResonated: Boolean = false,
    val resonanceSyncStatus: InteractionSyncStatus = InteractionSyncStatus.SYNCED,
    val selectedReactionType: ReactionType = ReactionType.I_HEAR_YOU,
    val isResonating: Boolean = false,
    val followSyncStatus: InteractionSyncStatus = InteractionSyncStatus.SYNCED,
    val isSaved: Boolean = false,
    val saveSyncStatus: InteractionSyncStatus = InteractionSyncStatus.SYNCED,
    val resonanceCount: Int = 0,
    val resonanceSummary: String = "",
    val canShowResonators: Boolean = false,
    val qualifiedPlayCount: Long = 0L,
    val commentCount: Long = 0L,
    val savedCount: Long = 0L,
    val playerMode: PlayerMode = PlayerMode.HIDDEN,
    val isExpanded: Boolean = false,
    val showAdvancedControls: Boolean = false
)

private data class PlayerDynamicState(
    val isPlaying: Boolean = false,
    val isBuffering: Boolean = false,
    val currentPosition: Long = 0,
    val durationMs: Long = 0,
    val playbackSpeed: Float = 1.0f,
    val playbackProgress: Float = 0f,
    val listeningProgress: Float = 0f,
    val isSilenceSkipEnabled: Boolean = false,
    val sleepTimerMillisRemaining: Long? = null,
    val currentTranscriptSegment: TranscriptSegment? = null
)
