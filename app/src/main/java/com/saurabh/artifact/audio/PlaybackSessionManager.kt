package com.saurabh.artifact.audio

import androidx.core.net.toUri
import android.content.ComponentName
import android.content.Context
import android.os.Bundle
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import com.google.common.util.concurrent.ListenableFuture
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.diagnostics.LogKeys
import com.saurabh.artifact.model.Artifact
import com.saurabh.artifact.model.ResolvedCreatorIdentity
import com.saurabh.artifact.repository.ArtifactRepository
import com.saurabh.artifact.repository.PlayableArtifactRepository
import com.saurabh.artifact.repository.EngagementRepository
import com.saurabh.artifact.repository.UserRepository
import com.saurabh.artifact.repository.DraftRepository
import com.saurabh.artifact.model.ArtifactLifecycle
import com.saurabh.artifact.util.CoroutineExceptionHandlerUtils
import dagger.Lazy
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.guava.await
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.cancelChildren
import javax.inject.Inject
import javax.inject.Singleton
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

/**
 * Single global owner of the playback session.
 * Responsible for:
 * - ExoPlayer/MediaController lifecycle
 * - Global playback state
 * - Ensuring only one audio source plays at a time
 * - Queue management and persistence
 */
@Singleton
class PlaybackSessionManager @Inject constructor(
    @param:ApplicationContext private val context: Context,
    private val engagementRepository: EngagementRepository,
    private val cleanupManager: Lazy<ArtifactCleanupManager>,
    private val settingsDataStore: PlaybackSettingsDataStore,
    private val analytics: PlaybackAnalyticsManager,
    private val playableArtifactRepository: Lazy<PlayableArtifactRepository>,
    private val artifactRepository: Lazy<ArtifactRepository>,
    private val userRepository: Lazy<UserRepository>,
    private val diagnosticLogger: DiagnosticLogger,
    private val qualifiedPlaySessionTracker: Lazy<QualifiedPlaySessionTracker>,
    private val authRepository: Lazy<com.saurabh.artifact.repository.AuthRepository>,
    private val draftRepository: Lazy<DraftRepository>,
) {
    private val scope = CoroutineScope(
        SupervisorJob() + 
        Dispatchers.Main + 
        CoroutineExceptionHandlerUtils.create(DiagnosticCategory.PLAYER, "Playback scope failure")
    )
    private val controllerLock = Mutex()
    
    data class PositionSync(
        val positionMs: Long = 0L,
        val timestampMs: Long = android.os.SystemClock.elapsedRealtime(),
        val speed: Float = 1f,
        val isPlaying: Boolean = false,
    )

    private var controller: MediaController? = null
    private var controllerFuture: ListenableFuture<MediaController>? = null

    private val _activePlayback = MutableStateFlow<ActivePlayback?>(null)
    val activePlayback: StateFlow<ActivePlayback?> = _activePlayback.asStateFlow()
    
    private val _currentArtifact = MutableStateFlow<Artifact?>(null)
    val currentArtifact: StateFlow<Artifact?> = _currentArtifact.asStateFlow()

    private var transcriptFetchJob: Job? = null

    private val _isPlaying = MutableStateFlow(value = false)
    val isPlaying: StateFlow<Boolean> = _isPlaying.asStateFlow()

    private val _currentPosition = MutableStateFlow(0L)
    val currentPosition: StateFlow<Long> = _currentPosition.asStateFlow()

    private val _positionSync = MutableStateFlow(PositionSync())
    val positionSync: StateFlow<PositionSync> = _positionSync.asStateFlow()

    private val _playbackState = MutableStateFlow(value = Player.STATE_IDLE)
    val playbackState: StateFlow<Int> = _playbackState.asStateFlow()

    private val _durationMs = MutableStateFlow(0L)
    val durationMs: StateFlow<Long> = _durationMs.asStateFlow()

    private val _playbackSpeed = MutableStateFlow(value = 1.0f)
    val playbackSpeed: StateFlow<Float> = _playbackSpeed.asStateFlow()

    private val _isSkipSilenceEnabled = MutableStateFlow(value = false)
    val isSkipSilenceEnabled: StateFlow<Boolean> = _isSkipSilenceEnabled.asStateFlow()

    private var positionUpdateJob: Job? = null
    private var cleanupSyncJob: Job? = null
    private var currentPlayJob: Job? = null
    private var currentSyncJob: Job? = null
    
    private var errorRetryCount = 0
    private val maxRetries = 3

    private val _isBuffering = MutableStateFlow(value = false)
    val isBuffering: StateFlow<Boolean> = _isBuffering.asStateFlow()

    private val _playbackCompletedEvent = MutableSharedFlow<String>(replay = 0)
    val playbackCompletedEvent: SharedFlow<String> = _playbackCompletedEvent.asSharedFlow()

    private val _seekEvent = MutableSharedFlow<Long>()
    val seekEvent: SharedFlow<Long> = _seekEvent.asSharedFlow()

    private val _error = MutableSharedFlow<String>(replay = 0)
    val error: SharedFlow<String> = _error.asSharedFlow()

    private val _queue = MutableStateFlow<List<Artifact>>(emptyList())

    init {
        // Sync settings from DataStore
        scope.launch {
            settingsDataStore.playbackSpeed.collectLatest { speed ->
                // Only apply global speed updates if no playback is active 
                // or if the active playback is a standard artifact
                val activeType = _activePlayback.value?.playbackType
                if ((activeType == null) || (activeType == PlaybackType.ARTIFACT)) {
                    _playbackSpeed.value = speed
                    controller?.setPlaybackSpeed(speed)
                }
            }
        }
        scope.launch {
            settingsDataStore.skipSilenceEnabled.collectLatest { enabled ->
                _isSkipSilenceEnabled.value = enabled
                setSkipSilenceInController(enabled)
            }
        }
        scope.launch {
            authRepository.get().currentUser.collect { user ->
                qualifiedPlaySessionTracker.get().onUserChanged(user?.uid)
            }
        }
        scope.launch {
            activePlayback.collectLatest { active ->
                if (active != null && active.playbackType == PlaybackType.DRAFT_PREVIEW) {
                    val draftId = active.artifactId
                    draftRepository.get().observeDrafts().collect { drafts ->
                        val draft = drafts.find { it.id == draftId }
                        if (draft == null || draft.lifecycle == ArtifactLifecycle.PUBLISHED) {
                            diagnosticLogger.info(
                                DiagnosticCategory.PLAYER,
                                "DRAFT_PREVIEW_TERMINATED_LIFECYCLE_CHANGED",
                                mapOf(LogKeys.ARTIFACT_ID to (draftId as Any), "lifecycle" to ((draft?.lifecycle?.name ?: "DELETED") as Any))
                            )
                            stop()
                        }
                    }
                }
            }
        }
    }

    private val playerListener = object : Player.Listener {
        override fun onIsPlayingChanged(isPlaying: Boolean) {
            _isPlaying.value = isPlaying
            updatePositionSync()
            scope.launch {
                qualifiedPlaySessionTracker.get().onIsPlayingChanged(isPlaying)
            }
            if (isPlaying) {
                startPositionUpdates()
                _currentArtifact.value?.let { analytics.trackPlaybackStart(it) }
            } else {
                stopPositionUpdates()
                _currentArtifact.value?.let { analytics.trackPlaybackPause(it, _currentPosition.value) }
            }
        }

        override fun onPlaybackStateChanged(state: Int) {
            _isBuffering.value = state == Player.STATE_BUFFERING
            scope.launch {
                qualifiedPlaySessionTracker.get().onPlaybackStateChanged(state)
            }
            if (state == Player.STATE_READY) {
                _durationMs.value = controller?.duration?.coerceAtLeast(0) ?: 0
                errorRetryCount = 0 // Reset retry count on success
                updatePositionSync()
            }
            if (state == Player.STATE_ENDED) {
                updatePositionSync()
                _currentArtifact.value?.let { artifact ->
                    analytics.trackPlaybackComplete(artifact)
                    // Clear saved position on completion
                    scope.launch {
                        engagementRepository.updateLastPosition(artifact.id, 0L)
                    }
                    scope.launch {
                        _playbackCompletedEvent.emit(artifact.id)
                    }
                }
            }
            _playbackState.value = state
        }

        override fun onPositionDiscontinuity(
            oldPosition: Player.PositionInfo,
            newPosition: Player.PositionInfo,
            reason: Int
        ) {
            updatePositionSync()
            scope.launch {
                qualifiedPlaySessionTracker.get().onPositionDiscontinuity(reason)
            }
            
            // R041: Capture system-level seeks (notifications, bluetooth, etc.) 
            // and forward them to the engagement tracker to prevent false coverage.
            if (reason == Player.DISCONTINUITY_REASON_SEEK) {
                scope.launch {
                    _seekEvent.emit(newPosition.positionMs)
                }
            }
        }

        override fun onPlaybackParametersChanged(playbackParameters: androidx.media3.common.PlaybackParameters) {
            _playbackSpeed.value = playbackParameters.speed
            updatePositionSync()
        }

        override fun onPlayerError(error: androidx.media3.common.PlaybackException) {
            scope.launch {
                qualifiedPlaySessionTracker.get().onPlayerError()
            }
            val message = when (error.errorCode) {
                androidx.media3.common.PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED -> {
                    if (errorRetryCount < maxRetries) {
                        attemptRetry()
                        "Searching for connection... (${errorRetryCount + 1})"
                    } else {
                        "Your connection seems to have drifted away."
                    }
                }
                androidx.media3.common.PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS -> {
                    // This often covers 404 (Not Found) or 403 (Forbidden)
                    "This artifact's link has become inaccessible."
                }
                androidx.media3.common.PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND -> 
                    "The audio file could not be found."
                androidx.media3.common.PlaybackException.ERROR_CODE_DECODING_FAILED -> 
                    "This artifact's voice is unclear (decoding error)."
                else -> "A quiet moment was interrupted by a system error."
            }
            analytics.trackPlaybackError(_currentArtifact.value, message)
            scope.launch {
                _error.emit(message)
            }
        }

        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
            val artifact = _queue.value.find { it.id == mediaItem?.mediaId }
            _currentArtifact.value = artifact
            
            if (artifact != null) {
                if (reason != Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT) {
                    val currentUid = authRepository.get().currentUser.value?.uid ?: ""
                    scope.launch {
                        qualifiedPlaySessionTracker.get().onArtifactSelected(
                            artifact = artifact,
                            currentUserId = currentUid,
                            isExplicitReplay = false
                        )
                    }
                }

                // Lazy load transcript if missing
                if (artifact.transcript.isEmpty() && !artifact.transcriptUrl.isNullOrEmpty()) {
                    loadTranscriptLazy(artifact)
                }

                scope.launch {
                    settingsDataStore.updateLastArtifactId(artifact.id)
                    val index = controller?.currentMediaItemIndex ?: 0
                    settingsDataStore.updateQueue(_queue.value.map { it.id }, index)
                }
            }
        }
    }

    private fun loadTranscriptLazy(artifact: Artifact) {
        transcriptFetchJob?.cancel()
        transcriptFetchJob = scope.launch(Dispatchers.IO) {
            val url = artifact.transcriptUrl ?: return@launch
            artifactRepository.get().fetchTranscript(url).onSuccess { segments ->
                withContext(Dispatchers.Main) {
                    // Update the current artifact if it's still the one playing
                    if (_currentArtifact.value?.id == artifact.id) {
                        _currentArtifact.value = _currentArtifact.value?.copy(transcript = segments)
                    }
                    // Update the artifact in the queue as well
                    _queue.value = _queue.value.map { 
                        if (it.id == artifact.id) it.copy(transcript = segments) else it 
                    }
                }
            }
        }
    }

    private suspend fun getController(): MediaController? {
        if (controller != null) return controller
        
        // Start cleanup synchronization once the manager is active
        startCleanupSync()

        return controllerLock.withLock {
            if (controller != null) return@withLock controller
            
            val sessionToken = SessionToken(context, ComponentName(context, PlaybackService::class.java))
            val future = MediaController.Builder(context, sessionToken).buildAsync()
            
            try {
                val instance = future.await()
                instance.addListener(playerListener)
                controller = instance
                controllerFuture = future
                _isPlaying.value = controller?.isPlaying ?: false
                _durationMs.value = controller?.duration?.coerceAtLeast(0) ?: 0
                // Restore speed/skip silence on init
                controller?.setPlaybackSpeed(_playbackSpeed.value)
                setSkipSilenceInController(_isSkipSilenceEnabled.value)
                
                // Attempt to restore previous playback state if current player is idle
                controller?.let { syncWithController(it) }
                
                controller
            } catch (e: CancellationException) {
                diagnosticLogger.debug(DiagnosticCategory.PLAYER, "CONTROLLER_INIT_CANCELLED")
                throw e
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.PLAYER, "CONTROLLER_INIT_FAILED", throwable = e)
                null
            }
        }
    }

    private fun syncWithController(controller: MediaController) {
        val currentMediaItem = controller.currentMediaItem
        _isPlaying.value = controller.isPlaying
        _playbackState.value = controller.playbackState
        _durationMs.value = controller.duration.coerceAtLeast(0)
        _currentPosition.value = controller.currentPosition

        if (currentMediaItem != null) {
            currentSyncJob?.cancel()
            currentSyncJob = scope.launch {
                // 1. Extract all media IDs in controller order
                val mediaIds = (0 until controller.mediaItemCount).map { i ->
                    controller.getMediaItemAt(i).mediaId
                }

                // 2. Perform a single batch fetch for efficiency
                val artifactsResult = playableArtifactRepository.get().resolveArtifactsByIds(mediaIds)
                val artifacts = artifactsResult.getOrDefault(emptyList())

                // 3. Reconstruct the queue in the exact order defined by the controller
                // We map from the IDs back to the fetched objects to ensure order is preserved
                val artifactMap = artifacts.associateBy { it.id }
                
                // R037: Handle partial or complete resolution failure
                val orderedQueue = mediaIds.map { id -> 
                    artifactMap[id] ?: createPlaceholderArtifact(controller, id)
                }

                // 4. Update state atomically to prevent transient UI blanking
                val syncedCurrent = artifactMap[currentMediaItem.mediaId] ?: orderedQueue.find { it.id == currentMediaItem.mediaId }
                _currentArtifact.value = syncedCurrent
                _queue.value = orderedQueue

                if (syncedCurrent != null &&
                    controller.playbackState != Player.STATE_IDLE &&
                    controller.currentMediaItem?.mediaId == syncedCurrent.id
                ) {
                    val currentUid = authRepository.get().currentUser.value?.uid ?: ""
                    val tracker = qualifiedPlaySessionTracker.get()
                    tracker.onArtifactSelected(syncedCurrent, currentUid, isExplicitReplay = false)
                    tracker.onPlaybackStateChanged(controller.playbackState)
                    tracker.onIsPlayingChanged(controller.isPlaying)
                }
                
                diagnosticLogger.debug(
                    DiagnosticCategory.PLAYER, 
                    "SESSION_SYNCED_WITH_CONTROLLER", 
                    mapOf(
                        "queueSize" to orderedQueue.size, 
                        "currentId" to currentMediaItem.mediaId,
                        "resolvedCount" to artifacts.size
                    )
                )
            }
        }
    }

    /**
     * Creates a lightweight placeholder artifact using metadata available in the MediaController.
     * Used as a fallback when repository resolution fails during foreground synchronization.
     */
    private fun createPlaceholderArtifact(controller: MediaController, id: String): Artifact {
        for (i in 0 until controller.mediaItemCount) {
            val item = controller.getMediaItemAt(i)
            if (item.mediaId == id) {
                val metadata = item.mediaMetadata
                return Artifact(
                    id = id,
                    title = metadata.title?.toString() ?: "Artifact",
                    author = com.saurabh.artifact.model.AuthorSnapshot(
                        name = metadata.artist?.toString() ?: "Presence"
                    )
                )
            }
        }
        return Artifact(id = id, title = "Artifact")
    }

    fun play(
        artifact: Artifact, 
        collection: List<Artifact> = emptyList(),
        initialPosition: Long = 0L,
        playbackType: PlaybackType = PlaybackType.ARTIFACT,
        source: com.saurabh.artifact.model.PlaybackSource = com.saurabh.artifact.model.PlaybackSource.FEED_PLAYBACK
    ) {
        diagnosticLogger.debug(
            DiagnosticCategory.PLAYER, "PLAY_INVOKED", mapOf(
                "artifactId" to artifact.id,
            "type" to playbackType.name,
            "source" to source.name,
            "initialPos" to initialPosition
        ))
        
        // Update active state immediately to provide synchronous feedback to state-aware guard logic
        _activePlayback.value = ActivePlayback(artifact.id, playbackType, source)

        currentSyncJob?.cancel()
        currentPlayJob?.cancel()
        currentPlayJob = scope.launch {
            val player = getController() ?: return@launch
            val currentUid = authRepository.get().currentUser.value?.uid ?: ""
            
            // Check if we are already playing this exact artifact to avoid redundant resets
            if ((player.currentMediaItem?.mediaId == artifact.id) && (player.playbackState != Player.STATE_IDLE)) {
                // Ensure domain state is restored even if Media3 item is already loaded.
                // This handles cases where the domain model might have been cleared while 
                // the player remained in a non-idle state (e.g. paused or ended).
                _currentArtifact.value = artifact
                val isExplicitReplay = (player.playbackState == Player.STATE_ENDED)
                qualifiedPlaySessionTracker.get().onArtifactSelected(artifact, currentUid, isExplicitReplay)
                
                if (isExplicitReplay && initialPosition == 0L) {
                    player.seekTo(0L)
                } else if ((initialPosition > 0) && (kotlin.math.abs(player.currentPosition - initialPosition) > 2000)) {
                    player.seekTo(initialPosition)
                }
                player.play()
                return@launch
            }

            // If a collection is provided, it becomes the new queue.
            // Otherwise, we just play the single artifact (wrapping it in a list).
            val newQueue = if (collection.isNotEmpty()) {
                if (collection.any { it.id == artifact.id }) collection else listOf(artifact) + collection
            } else {
                listOf(artifact)
            }
            
            _queue.value = newQueue
            _currentArtifact.value = artifact

            val startIndex = newQueue.indexOfFirst { it.id == artifact.id }.coerceAtLeast(0)

            val restoredPosition = if (initialPosition == 0L) {
                engagementRepository.getEngagement(artifact.id).getOrNull()?.lastPositionMs ?: 0L
            } else {
                initialPosition
            }

            val mediaItems = newQueue.map { createMediaItem(it) }
            
            val savedSpeed = settingsDataStore.playbackSpeed.first()
            val targetSpeed = if (playbackType == PlaybackType.ARTIFACT) savedSpeed else 1.0f

            qualifiedPlaySessionTracker.get().onArtifactSelected(artifact, currentUid, isExplicitReplay = false)
            player.setMediaItems(mediaItems, startIndex, restoredPosition)
            player.setPlaybackSpeed(targetSpeed)
            _playbackSpeed.value = targetSpeed
            
            player.prepare()
            player.play()
            
            settingsDataStore.updateLastArtifactId(artifact.id)
            settingsDataStore.updateQueue(newQueue.map { it.id }, startIndex)
        }
    }

    /**
     * Pre-loads an artifact into the cache in the background.
     */
    @androidx.annotation.OptIn(UnstableApi::class)
    fun preCache(artifact: Artifact) {
        MediaPreCacher.preCache(context, artifact.audioUrl)
        diagnosticLogger.debug(DiagnosticCategory.PLAYER, "PRE_CACHE_ENQUEUED", mapOf(LogKeys.ARTIFACT_ID to artifact.id))
    }

    private suspend fun createMediaItem(
        artifact: Artifact,
        preResolvedProfile: com.saurabh.artifact.model.User? = null
    ): MediaItem {
        val creatorProfile = preResolvedProfile
            ?: userRepository.get().getCachedProfile(artifact.userId)
            ?: userRepository.get().getCachedProfile(artifact.author.anonymousId)
        val resolved = ResolvedCreatorIdentity.resolve(artifact, creatorProfile)

        val uri = artifact.audioUrl.toUri()
            .buildUpon()
            .appendQueryParameter("artifact_id", artifact.id)
            .appendQueryParameter("encrypted", artifact.isEncrypted.toString())
            .build()
            
        return MediaItem.Builder()
            .setUri(uri)
            .setMediaId(artifact.id)
            .setMediaMetadata(
                androidx.media3.common.MediaMetadata.Builder()
                    .setTitle(artifact.title)
                    .setArtist(resolved.name)
                    .setAlbumTitle("Reflections")
                    .setGenre(artifact.emotion)
                    .setExtras(
                        Bundle().apply {
                            putString("author_sigil", resolved.sigil)
                            putString("sigil_seed", resolved.sigilSeed) // Canonical identity key

                            /**
                             * TODO: Retire "avatar_seed" once all external controllers (Wear OS, Auto) 
                             * have been updated to consume "sigil_seed". 
                             * Status: Deprecated for backward compatibility.
                             */
                            putString("avatar_seed", resolved.sigilSeed)
                            putString("avatar_config_json", kotlinx.serialization.json.Json.encodeToString(resolved.avatarConfig))
                        }
                    )
                    .build()
            )
            .build()
    }

    fun setPlaybackSpeed(speed: Float) {
        scope.launch {
            val player = getController()
            player?.setPlaybackSpeed(speed)
            _playbackSpeed.value = speed
            // updatePositionSync() is now called from onPlaybackParametersChanged

            // Only persist to DataStore if we are playing a standard artifact
            if (_activePlayback.value?.playbackType == PlaybackType.ARTIFACT) {
                settingsDataStore.updatePlaybackSpeed(speed)
            }
        }
    }

    fun setSkipSilenceEnabled(enabled: Boolean) {
        scope.launch {
            settingsDataStore.updateSkipSilenceEnabled(enabled)
        }
    }

    private fun setSkipSilenceInController(enabled: Boolean) {
        scope.launch {
            getController()?.sendCustomCommand(
                androidx.media3.session.SessionCommand(
                    "SET_SKIP_SILENCE",
                    android.os.Bundle().apply {
                        putBoolean("enabled", enabled)
                    }
                ),
                android.os.Bundle.EMPTY
            )
        }
    }

    /**
     * Updates the metadata for the active playback session without interrupting audio.
     * Useful for synchronizing navigation context (sources) when audio is already playing.
     */
    fun updateActivePlaybackContext(source: com.saurabh.artifact.model.PlaybackSource) {
        val current = _activePlayback.value ?: return
        if (current.source != source) {
            _activePlayback.value = current.copy(source = source)
            diagnosticLogger.debug(DiagnosticCategory.PLAYER, "PLAYBACK_CONTEXT_UPDATED", mapOf("source" to source.name))
        }
    }

    fun togglePlayPause() {
        scope.launch {
            val player = getController() ?: return@launch
            if (player.isPlaying) {
                player.pause()
            } else {
                if (player.playbackState == Player.STATE_ENDED) {
                    val currentUid = authRepository.get().currentUser.value?.uid ?: ""
                    val artifact = _currentArtifact.value
                        ?: player.currentMediaItem?.mediaId?.let { mediaId ->
                            _queue.value.find { it.id == mediaId }
                        }
                    if (artifact != null) {
                        qualifiedPlaySessionTracker.get().startExplicitReplay(artifact, currentUid)
                    }
                    player.seekTo(0L)
                }
                player.play()
            }
        }
    }

    fun seekTo(position: Long) {
        scope.launch {
            val player = getController() ?: return@launch
            if (player.playbackState != Player.STATE_IDLE) {
                qualifiedPlaySessionTracker.get().onSeek()
            }
            player.seekTo(position)
            _currentPosition.value = position
            updatePositionSync()
            _seekEvent.emit(position)
        }
    }

    fun stop() {
        diagnosticLogger.info(DiagnosticCategory.PLAYER, "PLAYBACK_STOP_REQUESTED")
        scope.launch {
            qualifiedPlaySessionTracker.get().onPlaybackStopped()
        }
        // Synchronously clear state to prevent race conditions in UI/Navigation
        _currentArtifact.value = null
        _activePlayback.value = null
        _isPlaying.value = false
        _queue.value = emptyList()
        
        scope.launch {
            val c = getController()
            c?.stop()
            c?.clearMediaItems()
        }
    }

    private fun startPositionUpdates() {
        positionUpdateJob?.cancel()
        positionUpdateJob = scope.launch {
            while (isActive) {
                controller?.let { p ->
                    val pos = p.currentPosition
                    val dur = p.duration.coerceAtLeast(0)
                    _currentPosition.value = pos
                    _durationMs.value = dur
                    updatePositionSync()
                    qualifiedPlaySessionTracker.get().onPlaybackTick()
                }
                delay(100.milliseconds)
            }
        }
    }

    private fun updatePositionSync() {
        val p = controller ?: return
        val pos = p.currentPosition
        _currentPosition.value = pos
        _positionSync.value = PositionSync(
            positionMs = pos,
            timestampMs = android.os.SystemClock.elapsedRealtime(),
            speed = _playbackSpeed.value,
            isPlaying = p.isPlaying
        )
    }

    private fun startCleanupSync() {
        if (cleanupSyncJob?.isActive == true) return
        cleanupSyncJob = scope.launch {
            cleanupManager.get().deletingArtifactIds.collect { deletingIds ->
                val currentId = _currentArtifact.value?.id ?: return@collect
                if (currentId in deletingIds) {
                    diagnosticLogger.info(DiagnosticCategory.SYNC, "PLAYBACK_STOP_CLEANUP_SYNC", mapOf(LogKeys.ARTIFACT_ID to currentId))
                    stop()
                }
            }
        }
    }

    private fun stopPositionUpdates() {
        positionUpdateJob?.cancel()
    }

    private fun attemptRetry() {
        errorRetryCount++
        scope.launch {
            delay((2 * errorRetryCount).seconds) // Exponential backoff
            controller?.prepare()
            controller?.play()
        }
    }

    fun release() {
        cleanupSyncJob?.cancel()
        positionUpdateJob?.cancel()
        currentPlayJob?.cancel()
        currentSyncJob?.cancel()
        transcriptFetchJob?.cancel()
        controller?.removeListener(playerListener)
        controllerFuture?.let { 
            try {
                MediaController.releaseFuture(it) 
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.PLAYER, "CONTROLLER_RELEASE_FAILED", throwable = e)
            }
        }
        controller = null
        controllerFuture = null
        scope.coroutineContext.cancelChildren() // Cancel existing tasks before launching stop cleanup
        scope.launch {
            qualifiedPlaySessionTracker.get().onPlaybackStopped()
        }
    }

    @androidx.annotation.VisibleForTesting
    internal fun attachControllerForTest(mediaController: MediaController) {
        mediaController.addListener(playerListener)
        controller = mediaController
    }
}
