package com.saurabh.artifact.audio

import android.util.Log
import androidx.work.WorkInfo
import androidx.work.WorkManager
import kotlinx.coroutines.guava.await
import com.saurabh.artifact.data.local.DraftDao
import com.saurabh.artifact.util.WorkNames
import com.saurabh.artifact.repository.DraftRepository
import com.saurabh.artifact.domain.PublishingOrchestrator
import com.saurabh.artifact.model.*
import dagger.Lazy
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import javax.inject.Inject
import javax.inject.Singleton
import kotlin.time.Duration.Companion.minutes

/**
 * Orchestrates the unified publishing state by observing the local database,
 * active WorkManager jobs, and foreground service status.
 */
@Singleton
class PublishStateManager @Inject constructor(
    private val draftRepository: DraftRepository,
    private val draftDao: Lazy<DraftDao>,
    private val publishingOrchestrator: PublishingOrchestrator,
    private val authRepository: com.saurabh.artifact.repository.AuthRepository,
    private val workManager: WorkManager,
    private val databaseAccessCoordinator: Lazy<com.saurabh.artifact.security.DatabaseAccessCoordinator>? = null
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    private val _currentPublishState = MutableStateFlow<PublishState?>(null)
    val currentPublishState: StateFlow<PublishState?> = _currentPublishState.asStateFlow()

    init {
        observeActivity()
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    private fun observeActivity() {
        scope.launch {
            authRepository.currentUser
                .flatMapLatest { user ->
                    if (user == null) return@flatMapLatest flowOf(Triple(null, false, null))
                    
                    combine(
                        draftRepository.observeActivePublishingSessionWithUpload(),
                        UploadService.isServiceRunning,
                        UploadService.activeDraftId
                    ) { active, isServiceRunning, activeServiceDraftId ->
                        Triple(active, isServiceRunning, activeServiceDraftId)
                    }
                }
                .collect { (active, isServiceRunning, activeServiceDraftId) ->
                    if (active == null) {
                        _currentPublishState.value = null
                        return@collect
                    }

                val draft = active.draft
                val task = active.uploadTask
                
                // Persistent Dismissal Check
                if (draft.isDismissed) {
                    _currentPublishState.value = null
                    return@collect
                }

                val id = draft.id
                val title = draft.title ?: "Untitled Artifact"
                val syncStatus = task?.status ?: draft.status.publication
                val progress = (task ?: draft).progress

                // 1. Verify Actual Activity
                val isServiceActive = isServiceRunning && activeServiceDraftId == id
                val workInfos = try {
                    withContext(Dispatchers.IO) {
                        workManager.getWorkInfosByTag(WorkNames.forProcessing(id)).await() + 
                        workManager.getWorkInfosByTag(WorkNames.forPublishing(id)).await()
                    }
                } catch (_: Exception) {
                    emptyList()
                }
                
                val isWorkActive = workInfos.any { 
                    it.state == WorkInfo.State.ENQUEUED || 
                    it.state == WorkInfo.State.RUNNING || 
                    it.state == WorkInfo.State.BLOCKED 
                }

                // 2. Map to Granular State
                val newState = when {
                    syncStatus is SyncStatus.Failed -> 
                        PublishState.Error(draftId = id, title = title, message = syncStatus.error)

                    draft.lifecycle == ArtifactLifecycle.PUBLISHED -> 
                        PublishState.Published(draftId = id, title = title, artifactId = draft.remoteArtifactId ?: "")
                    
                    syncStatus is SyncStatus.WaitingForNetwork -> 
                        PublishState.Uploading(draftId = id, title = title, progress = progress, isWaitingForNetwork = true)
                    
                    syncStatus is SyncStatus.Uploading || syncStatus is SyncStatus.Finalizing -> {
                        if (isServiceActive || isWorkActive) {
                            if (progress < 0.95f && syncStatus !is SyncStatus.Finalizing) {
                                PublishState.Uploading(draftId = id, title = title, progress = progress)
                            } else {
                                PublishState.Finalizing(draftId = id, title = title)
                            }
                        } else {
                            PublishState.Preparing(draftId = id, title = title, displayStatus = "Waiting to publish...")
                        }
                    }
                    
                    draft.lifecycle == ArtifactLifecycle.PROCESSING -> {
                        val processing = draft.status.processing
                        if (processing is ProcessingStatus.Failed) {
                            PublishState.Error(draftId = id, title = title, message = "Audio processing failed")
                        } else {
                            val displayTitle = if (processing is ProcessingStatus.Active) {
                                when (processing.stage) {
                                    ProcessingStage.SAVING -> "Securing artifact..."
                                    ProcessingStage.TRANSCODING -> "Preparing audio..."
                                    ProcessingStage.NORMALIZING -> "Optimizing clarity..."
                                    ProcessingStage.WAVEFORM_GENERATION -> "Generating waveform..."
                                    ProcessingStage.TRANSCRIBING -> "Transcribing audio..."
                                    ProcessingStage.PRIVACY_SCANNING -> "Running privacy checks..."
                                    ProcessingStage.SAFETY_CHECK -> "Finalizing safety..."
                                    ProcessingStage.ENCRYPTING_BACKUP -> "Securing backup..."
                                }
                            } else "Creating a calm space..."
                            
                            PublishState.Preparing(draftId = id, title = title, displayStatus = displayTitle)
                        }
                    }

                    (draft.lifecycle == ArtifactLifecycle.READY_TO_PUBLISH && syncStatus !is SyncStatus.LocalOnly) || syncStatus is SyncStatus.Queued ->
                        PublishState.Preparing(draftId = id, title = title, displayStatus = "Waiting to publish...")
                    
                    else -> null
                }

                _currentPublishState.value = newState
            }
        }
        
        // Watchdog: Periodically clean up stale processing drafts
        scope.launch {
            while (isActive) {
                delay(10.minutes) // Every 10 minutes
                performWatchdogCleanup()
            }
        }
    }

    private suspend fun performWatchdogCleanup() {
        val staleThreshold = System.currentTimeMillis() - 24 * 60 * 60 * 1000 // 24 hours
        val drafts = draftDao.get().getAllDrafts().filter { 
            it.lifecycle == ArtifactLifecycle.PROCESSING && it.updatedAt < staleThreshold 
        }
        
        drafts.forEach { draft ->
            Log.w("PublishStateManager", "Watchdog: Marking stale draft as FAILED")
            draftRepository.updateStatus(draft.id) { 
                it.copy(processing = ProcessingStatus.Failed) 
            }
        }
    }

    fun dismissSession() {
        val current = _currentPublishState.value
        if (current != null) {
            val userId = authRepository.currentUserId
            if (userId.isEmpty()) return

            scope.launch {
                draftDao.get().dismissDraft(current.draftId, userId)
                _currentPublishState.value = null
            }
        }
    }

    fun retryPublish(draftId: String) {
        scope.launch {
            publishingOrchestrator.retryPublishing(draftId)
        }
    }

    fun cleanup() {
        scope.cancel()
    }
}
