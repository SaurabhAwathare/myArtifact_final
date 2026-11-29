package com.saurabh.artifact.ui.comment

import android.util.Log
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.google.firebase.firestore.DocumentSnapshot
import com.saurabh.artifact.domain.artifact.ArtifactOwnershipAuthority
import com.saurabh.artifact.domain.comment.AddCommentUseCase
import com.saurabh.artifact.domain.comment.DeleteCommentUseCase
import com.saurabh.artifact.domain.comment.GetCommentsUseCase
import com.saurabh.artifact.domain.review.EngagementEvidence
import com.saurabh.artifact.repository.EngagementRepository
import com.saurabh.artifact.repository.AuthRepository
import com.saurabh.artifact.repository.ArtifactModerationRepository
import com.saurabh.artifact.model.AppError
import com.saurabh.artifact.model.Comment
import com.saurabh.artifact.model.ReportReason
import com.saurabh.artifact.model.SyncState
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.LogKeys
import com.saurabh.artifact.util.CommentPromptBank
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import com.saurabh.artifact.model.AuthorSnapshot
import com.saurabh.artifact.model.ResolvedCreatorIdentity
import com.saurabh.artifact.repository.UserRepository
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import com.saurabh.artifact.security.launchSessionBoundCollector
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.distinctUntilChanged
import com.saurabh.artifact.data.local.DeadLetterInteractionDao
import com.saurabh.artifact.data.local.DeadLetterInteractionEntity
import com.saurabh.artifact.data.local.InteractionType
import com.saurabh.artifact.data.remote.model.CommentPayload
import com.saurabh.artifact.model.CommentStatus
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import javax.inject.Inject

/**
 * ViewModel for managing artifact comments.
 * 
 * Orchestrates domain use cases and maintains [CommentUiState].
 * 
 * Assumes "artifactId" is passed via SavedStateHandle.
 */
@HiltViewModel
class CommentViewModel @Inject constructor(
    savedStateHandle: SavedStateHandle,
    private val getCommentsUseCase: GetCommentsUseCase,
    private val addCommentUseCase: AddCommentUseCase,
    private val deleteCommentUseCase: DeleteCommentUseCase,
    private val engagementRepository: EngagementRepository,
    private val moderationRepository: ArtifactModerationRepository,
    private val authRepository: AuthRepository,
    private val ownershipAuthority: ArtifactOwnershipAuthority,
    private val userRepository: UserRepository,
    private val deadLetterInteractionDao: DeadLetterInteractionDao,
    private val diagnosticLogger: DiagnosticLogger,
    private val sessionScopeManager: com.saurabh.artifact.security.SessionScopeManager = com.saurabh.artifact.security.SessionScopeManager()
) : ViewModel() {

    private var artifactId: String = savedStateHandle.get<String>("artifactId") ?: ""
    private var isOwner: Boolean = false
    private var currentUid: String? = null

    private val _uiState = MutableStateFlow(CommentUiState())
    val uiState: StateFlow<CommentUiState> = _uiState.asStateFlow()

    private val _events = MutableSharedFlow<CommentUiEvent>()
    val events: SharedFlow<CommentUiEvent> = _events.asSharedFlow()

    private var lastVisibleCursor: DocumentSnapshot? = null

    private var unlockObservationJob: Job? = null
    private var loadJob: Job? = null
    private var deadLetterObservationJob: Job? = null
    private val processedDeadLetterIds = mutableSetOf<Long>()
    private val json = Json { ignoreUnknownKeys = true }

    init {
        observeAuthChanges()
        if (artifactId.isNotEmpty()) {
            checkOwnershipAndInitialize()
        }
    }

    private fun observeAuthChanges() {
        viewModelScope.launch {
            authRepository.currentUser
                .map { it?.uid }
                .distinctUntilChanged()
                .collect { uid ->
                    if (currentUid != null && uid != currentUid) {
                        diagnosticLogger.info(
                            DiagnosticCategory.AUTH,
                            "COMMENT_VM_ACCOUNT_BOUNDARY_RESET",
                            mapOf("from" to (currentUid ?: "null"), "to" to (uid ?: "null"))
                        )
                        resetState()
                    }
                    currentUid = uid
                }
        }
    }

    private fun resetState() {
        loadJob?.cancel()
        unlockObservationJob?.cancel()
        deadLetterObservationJob?.cancel()
        processedDeadLetterIds.clear()
        lastVisibleCursor = null
        _uiState.update { 
            CommentUiState(
                unlockState = if (isOwner) CommentUnlockState.UNLOCKED else CommentUnlockState.LOCKED,
                reflectivePrompt = if (artifactId.isNotEmpty()) CommentPromptBank.getStablePrompt(artifactId) else null
            )
        }
    }

    /**
     * Initializes the ViewModel with a specific artifactId.
     * This is useful when the ViewModel is not created via a navigation route
     * that already contains the artifactId.
     *
     * @param id The artifact ID to load comments for.
     * @param forceRefresh If true, forces a re-fetch of comments even if the artifact ID
     *                     and current user session have not changed.
     */
    fun initialize(id: String, forceRefresh: Boolean = false) {
        Log.d("CommentVM", "initialize: current=$artifactId, new=$id, forceRefresh=$forceRefresh")
        val sessionUid = authRepository.currentUserId
        
        if (id.isEmpty()) {
            return
        }

        if (!forceRefresh && id == artifactId && sessionUid == currentUid) {
            android.util.Log.d("CommentVM", "initialize: skipping (id and session same)")
            return
        }
        
        // SYNCHRONOUS RESET: Clear old state before starting new load
        artifactId = id
        currentUid = sessionUid
        resetState()
        
        checkOwnershipAndInitialize()
    }

    private fun checkOwnershipAndInitialize() {
        viewModelScope.launch {
            isOwner = ownershipAuthority.isCurrentUserOwner(artifactId)
            android.util.Log.d("COMMENT_TRACE", "Ownership check: artifactId=$artifactId, isOwner=$isOwner")
            
            // Ensure unlock state reflects ownership immediately
            if (isOwner) {
                _uiState.update { it.copy(unlockState = CommentUnlockState.UNLOCKED) }
            }

            loadInitialComments()
            observeUnlockStatus()
            observeDeadLetters()
        }
    }

    /**
     * Observes the backend authoritative unlock state and local sync progress.
     */
    private fun observeUnlockStatus() {
        if (artifactId.isEmpty()) return

        android.util.Log.d("COMMENT_TRACE", "Cancelling unlock observation for artifactId=$artifactId")
        unlockObservationJob?.cancel()

        android.util.Log.d("COMMENT_TRACE", "Starting unlock observation for artifactId=$artifactId")
        unlockObservationJob = viewModelScope.launch {
            engagementRepository.observeEngagementEvidence(artifactId)
                .catch { e ->
                    diagnosticLogger.error(
                        DiagnosticCategory.COMMENT,
                        "UNLOCK_OBSERVATION_CRASH",
                        mapOf(LogKeys.ARTIFACT_ID to artifactId),
                        e
                    )
                    _uiState.update { it.copy(unlockState = CommentUnlockState.ERROR) }
                }
                .collectLatest { evidence ->
                    val newState = deriveUnlockState(evidence)
                    android.util.Log.d("COMMENT_TRACE", "Unlock state update: artifactId=$artifactId, newState=$newState")
                    _uiState.update { it.copy(unlockState = newState) }

                    if (newState == CommentUnlockState.VERIFYING) {
                        // Phase 8: Reliability - Implement timeout for backend verification
                        delay(30_000) // 30 second timeout

                        if (_uiState.value.unlockState == CommentUnlockState.VERIFYING) {
                            diagnosticLogger.warn(
                                DiagnosticCategory.COMMENT,
                                "COMMENT_UNLOCK_TIMEOUT",
                                mapOf(
                                    LogKeys.ARTIFACT_ID to artifactId,
                                    "timeoutMs" to 30000
                                )
                            )
                            _uiState.update { it.copy(unlockState = CommentUnlockState.TIMEOUT) }
                        }
                    }
                }
        }
    }

    /**
     * Observes dead-letter records for permanently failed comment sync attempts.
     */
    private fun observeDeadLetters() {
        val currentArtifactId = artifactId
        val userId = currentUid ?: authRepository.currentUserId
        if (currentArtifactId.isEmpty() || userId.isEmpty()) return

        deadLetterObservationJob?.cancel()
        deadLetterObservationJob = viewModelScope.launchSessionBoundCollector(sessionScopeManager) {
            deadLetterInteractionDao.observeDeadLettersForArtifact(
                artifactId = currentArtifactId,
                userId = userId,
                interactionType = InteractionType.COMMENT
            )
            .catch { e ->
                diagnosticLogger.error(
                    DiagnosticCategory.COMMENT,
                    "DEAD_LETTER_OBSERVATION_FAILED",
                    mapOf(LogKeys.ARTIFACT_ID to currentArtifactId),
                    e
                )
            }
            .collect { deadLetters ->
                reconcileDeadLetters(deadLetters)
            }
        }
    }

    private var lastObservedDeadLetters: List<DeadLetterInteractionEntity> = emptyList()

    private suspend fun reconcileDeadLetters(deadLetters: List<DeadLetterInteractionEntity>) {
        lastObservedDeadLetters = deadLetters
        val activeDlqCommentIds = deadLetters.mapNotNull { dl ->
            val metadata = dl.metadata
            if (metadata.isNullOrBlank()) null
            else {
                try {
                    json.decodeFromString(CommentPayload.serializer(), metadata).id
                } catch (_: Exception) {
                    null
                }
            }
        }.filter { it.isNotBlank() }.toSet()

        val currentDlqRowIds = deadLetters.map { it.id }.toSet()
        processedDeadLetterIds.retainAll(currentDlqRowIds)

        val newlyDiscoveredFailures = mutableListOf<String>()

        for (dl in deadLetters) {
            val isFirstTimeDiscovered = !processedDeadLetterIds.contains(dl.id)
            processedDeadLetterIds.add(dl.id)

            val metadata = dl.metadata
            if (metadata.isNullOrBlank()) continue

            val failedCommentId = try {
                json.decodeFromString(CommentPayload.serializer(), metadata).id
            } catch (_: Exception) {
                diagnosticLogger.warn(
                    DiagnosticCategory.COMMENT,
                    "DEAD_LETTER_METADATA_PARSE_FAILED",
                    mapOf("dlId" to dl.id.toString(), "metadata" to metadata)
                )
                null
            }

            if (failedCommentId.isNullOrBlank()) continue

            var commentFoundAndUpdated = false
            _uiState.update { currentState ->
                val updatedComments = currentState.comments.map { comment ->
                    if (comment.id == failedCommentId) {
                        commentFoundAndUpdated = true
                        comment.copy(status = CommentStatus.FAILED)
                    } else {
                        comment
                    }
                }
                if (commentFoundAndUpdated) {
                    currentState.copy(comments = updatedComments)
                } else {
                    currentState
                }
            }

            if (isFirstTimeDiscovered && commentFoundAndUpdated) {
                val failureReason = dl.failureReason ?: "Comment submission failed permanently."
                newlyDiscoveredFailures.add(failureReason)
            }
        }

        // Synchronize comment status with active DLQ set (FAILED for DLQ records, ACTIVE for recovered records)
        _uiState.update { currentState ->
            val updatedComments = currentState.comments.map { comment ->
                if (activeDlqCommentIds.contains(comment.id)) {
                    comment.copy(status = CommentStatus.FAILED)
                } else if (comment.status == CommentStatus.FAILED) {
                    comment.copy(status = CommentStatus.ACTIVE)
                } else {
                    comment
                }
            }
            currentState.copy(comments = updatedComments)
        }

        for (reason in newlyDiscoveredFailures) {
            _events.emit(CommentUiEvent.SubmissionFailed(reason))
        }
    }

    /**
     * Triggers a re-sync of engagement evidence after a timeout.
     */
    fun retryUnlock() {
        if (artifactId.isEmpty()) return
        
        viewModelScope.launch {
            diagnosticLogger.info(
                DiagnosticCategory.COMMENT,
                "COMMENT_UNLOCK_RETRY_CLICKED",
                mapOf(LogKeys.ARTIFACT_ID to artifactId)
            )
            // Reset to SYNCING locally to provide immediate feedback
            _uiState.update { it.copy(unlockState = CommentUnlockState.SYNCING) }
            engagementRepository.forceRetrySync(artifactId)
        }
    }

    /**
     * Derives the UI presentation state for comment unlocking.
     */
    private fun deriveUnlockState(evidence: EngagementEvidence?): CommentUnlockState {
        // 0. Owner Bypass: Owners are always unlocked
        if (isOwner) {
            return CommentUnlockState.UNLOCKED
        }

        if (evidence == null) return CommentUnlockState.LOCKED

        // 1. Authoritative Unlock (Backend Says YES)
        if (evidence.unlockStatus.isCommentUnlocked) {
            return CommentUnlockState.UNLOCKED
        }

        // 2. Local Sync in Progress (Evidence moving to server)
        if (evidence.syncState == SyncState.PENDING || evidence.syncState == SyncState.SYNCING) {
            return CommentUnlockState.SYNCING
        }

        // 3. Post-Sync Verification
        // If local state is SYNCED and we haven't unlocked yet:
        if (evidence.syncState == SyncState.SYNCED && !evidence.unlockStatus.isCommentUnlocked) {
            // If the authoritative remote snapshot has arrived and explicitly reports isCommentUnlocked == false,
            // the backend has explicitly confirmed the user is locked (e.g., incomplete listening evidence).
            if (evidence.unlockStatus.isAuthoritative) {
                return CommentUnlockState.LOCKED
            }
            // Only show VERIFYING when there is genuinely pending backend verification whose result has not yet arrived.
            return CommentUnlockState.VERIFYING
        }

        // 4. Fallback/Failure
        return if (evidence.syncState == SyncState.FAILED) {
            CommentUnlockState.ERROR
        } else {
            CommentUnlockState.LOCKED
        }
    }

    /**
     * Loads the first page of comments.
     */
    fun loadInitialComments() {
        android.util.Log.d("CommentVM", "loadInitialComments: artifactId=$artifactId, thread=${Thread.currentThread().name}")
        if (artifactId.isEmpty()) return

        loadJob?.cancel()
        loadJob = viewModelScope.launch {
            _uiState.update { it.copy(isInitialLoading = true, error = null) }
            
            val requestUid = currentUid
            getCommentsUseCase(artifactId)
                .onSuccess { paginatedComments ->
                    // IDENTITY GUARD: Only commit if the user hasn't changed since request started
                    if (currentUid != requestUid) {
                        diagnosticLogger.warn(DiagnosticCategory.COMMENT, "STALE_LOAD_REJECTED", mapOf("reason" to "uid_mismatch"))
                        return@launch
                    }

                    android.util.Log.d("CommentVM", "loadInitialComments success: count=${paginatedComments.comments.size}, artifactId=$artifactId")
                    lastVisibleCursor = paginatedComments.lastVisible
                    _uiState.update { 
                        it.copy(
                            comments = paginatedComments.comments,
                            isInitialLoading = false,
                            hasMorePages = paginatedComments.lastVisible != null
                        )
                    }
                    reconcileDeadLetters(lastObservedDeadLetters)
                    resolveIdentitiesForComments(paginatedComments.comments)
                }
                .onFailure { error ->
                    if (currentUid != requestUid) return@launch
                    _uiState.update { 
                        it.copy(
                            isInitialLoading = false,
                            error = AppError.from(error)
                        )
                    }
                }
        }
    }

    /**
     * Loads the next page of comments for pagination.
     */
    fun loadNextPage() {
        android.util.Log.d("CommentVM", "loadNextPage: artifactId=$artifactId, hasMore=${_uiState.value.hasMorePages}")
        if (artifactId.isEmpty() || 
            !_uiState.value.hasMorePages || 
            _uiState.value.isLoadingNextPage || 
            _uiState.value.isInitialLoading || 
            lastVisibleCursor == null) return

        viewModelScope.launch {
            _uiState.update { it.copy(isLoadingNextPage = true) }

            val requestUid = currentUid
            getCommentsUseCase(artifactId, lastVisible = lastVisibleCursor)
                .onSuccess { paginatedComments ->
                    if (currentUid != requestUid) return@launch

                    android.util.Log.d("CommentVM", "loadNextPage success: count=${paginatedComments.comments.size}, artifactId=$artifactId")
                    lastVisibleCursor = paginatedComments.lastVisible
                    _uiState.update { 
                        it.copy(
                            comments = (it.comments + paginatedComments.comments).distinctBy { comment -> comment.id },
                            isLoadingNextPage = false,
                            hasMorePages = paginatedComments.lastVisible != null
                        )
                    }
                    reconcileDeadLetters(lastObservedDeadLetters)
                    resolveIdentitiesForComments(paginatedComments.comments)
                }
                .onFailure { error ->
                    if (currentUid != requestUid) return@launch
                    _uiState.update { 
                        it.copy(
                            isLoadingNextPage = false,
                            error = AppError.from(error)
                        )
                    }
                }
        }
    }

    /**
     * Refreshes the comment list from the beginning.
     */
    fun refreshComments() {
        android.util.Log.d("CommentVM", "refreshComments: artifactId=$artifactId")
        if (artifactId.isEmpty()) return

        viewModelScope.launch {
            _uiState.update { it.copy(isRefreshing = true, error = null) }

            val requestUid = currentUid
            getCommentsUseCase(artifactId)
                .onSuccess { paginatedComments ->
                    if (currentUid != requestUid) return@launch

                    android.util.Log.d("CommentVM", "refreshComments success: count=${paginatedComments.comments.size}, artifactId=$artifactId")
                    lastVisibleCursor = paginatedComments.lastVisible
                    _uiState.update { 
                        it.copy(
                            comments = paginatedComments.comments,
                            isRefreshing = false,
                            hasMorePages = paginatedComments.lastVisible != null
                        )
                    }
                    reconcileDeadLetters(lastObservedDeadLetters)
                    resolveIdentitiesForComments(paginatedComments.comments)
                }
                .onFailure { error ->
                    if (currentUid != requestUid) return@launch
                    _uiState.update { 
                        it.copy(
                            isRefreshing = false,
                            error = AppError.from(error)
                        )
                    }
                }
        }
    }

    /**
     * Submits a new comment.
     * 
     * @param text The comment text to submit.
     */
    fun submitComment(text: String) {
        android.util.Log.d("CommentVM", "submitComment: text=$text, artifactId=$artifactId")
        if (artifactId.isEmpty()) return

        var admitted = false
        _uiState.update { currentState ->
            if (currentState.isSubmitting) {
                admitted = false
                currentState
            } else {
                admitted = true
                currentState.copy(isSubmitting = true, submissionError = null)
            }
        }

        if (!admitted) return

        val currentUnlockState = _uiState.value.unlockState
        if (!isOwner && currentUnlockState != CommentUnlockState.UNLOCKED) {
            _uiState.update { it.copy(isSubmitting = false) }
            diagnosticLogger.warn(
                DiagnosticCategory.COMMENT,
                "COMMENT_SUBMISSION_REJECTED_LOCKED",
                mapOf(LogKeys.ARTIFACT_ID to artifactId, "unlockState" to currentUnlockState.name, "isOwner" to isOwner)
            )
            viewModelScope.launch {
                _events.emit(CommentUiEvent.SubmissionFailed("Comments are locked until listening is complete."))
            }
            return
        }

        viewModelScope.launch {
            try {
                val requestUid = currentUid
                addCommentUseCase(artifactId, text)
                    .onSuccess { newComment ->
                        if (currentUid != requestUid) {
                            diagnosticLogger.warn(DiagnosticCategory.COMMENT, "STALE_SUBMISSION_REJECTED", mapOf("reason" to "uid_mismatch"))
                            _uiState.update { it.copy(isSubmitting = false) }
                            return@launch
                        }

                        Log.d("CommentVM", "submitComment success: id=${newComment.id}, artifactId=$artifactId")
                        // Opting for refreshing or merging? 
                        // To ensure consistency with Firestore ordering, merging at the top for immediate feedback
                        _uiState.update { 
                            it.copy(
                                comments = (listOf(newComment) + it.comments).distinctBy { comment -> comment.id },
                                isSubmitting = false
                            )
                        }
                        resolveIdentitiesForComments(listOf(newComment))
                        _events.emit(CommentUiEvent.CommentSubmitted)
                    }
                    .onFailure { error ->
                        if (currentUid != requestUid) {
                            _uiState.update { it.copy(isSubmitting = false) }
                            return@launch
                        }
                        val appError = AppError.from(error)
                        Log.e("CommentVM", "submitComment failed: artifactId=$artifactId, error=${appError.technicalMessage}", error)
                        
                        _uiState.update { 
                            it.copy(
                                isSubmitting = false,
                                submissionError = appError
                            )
                        }
                        _events.emit(CommentUiEvent.SubmissionFailed(appError.technicalMessage))
                    }
            } catch (e: Exception) {
                _uiState.update { it.copy(isSubmitting = false) }
                if (e is CancellationException) throw e
            }
        }
    }

    /**
     * Deletes an existing comment.
     * 
     * @param comment The comment to delete.
     */
    fun deleteComment(comment: Comment) {
        viewModelScope.launch {
            deleteCommentUseCase(comment)
                .onSuccess {
                    _uiState.update { currentState ->
                        currentState.copy(
                            comments = currentState.comments.filter { it.id != comment.id }
                        )
                    }
                    _events.emit(CommentUiEvent.CommentDeleted)
                }
                .onFailure { error ->
                    _uiState.update { it.copy(error = AppError.from(error)) }
                }
        }
    }

    /**
     * Submits a report for a specific comment.
     */
    fun reportComment(commentId: String, reason: ReportReason, optionalDescription: String) {
        if (artifactId.isEmpty() || commentId.isEmpty()) return

        viewModelScope.launch {
            moderationRepository.submitCommentReport(artifactId, commentId, reason, optionalDescription)
                .onSuccess {
                    _events.emit(CommentUiEvent.CommentReported)
                }
                .onFailure { error ->
                    _events.emit(CommentUiEvent.SubmissionFailed(error.message ?: "Failed to submit report"))
                }
        }
    }

    /**
     * Initiates navigation to a user's profile.
     * 
     * @param personaId The anonymous ID of the persona whose profile to navigate to.
     */
    fun onProfileClick(personaId: String) {
        if (personaId.isEmpty()) return
        
        viewModelScope.launch {
            _events.emit(CommentUiEvent.NavigateToProfile(personaId))
        }
    }

    private fun resolveIdentitiesForComments(comments: List<Comment>) {
        if (comments.isEmpty()) return
        val creatorPairs = comments
            .map { it.author.anonymousId }
            .filter { it.isNotBlank() }
            .distinct()
            .map { "" to it }

        val missingPairs = creatorPairs.filter { (_, anonId) ->
            !_uiState.value.resolvedIdentities.containsKey(anonId)
        }

        if (missingPairs.isEmpty()) return

        viewModelScope.launch {
            try {
                val resolvedProfiles = userRepository.resolveCreatorProfilesBatch(missingPairs)
                val newIdentitiesMap = mutableMapOf<String, ResolvedCreatorIdentity>()

                missingPairs.forEach { (_, anonId) ->
                    val profile = resolvedProfiles[anonId]
                    val sampleAuthor = comments.firstOrNull { it.author.anonymousId == anonId }?.author 
                        ?: AuthorSnapshot(anonymousId = anonId)
                    val resolvedIdentity = ResolvedCreatorIdentity.resolveForComment(sampleAuthor, profile)
                    newIdentitiesMap[anonId] = resolvedIdentity
                }

                if (newIdentitiesMap.isNotEmpty()) {
                    _uiState.update { current ->
                        current.copy(
                            resolvedIdentities = current.resolvedIdentities + newIdentitiesMap
                        )
                    }
                }
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.COMMENT, "COMMENT_IDENTITY_RESOLUTION_FAILED", emptyMap(), e)
            }
        }
    }
}
