package com.saurabh.artifact.worker

import android.content.Context
import androidx.hilt.work.HiltWorker
import androidx.work.Constraints
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.BackoffPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import kotlin.Result as KResult
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseAuthInvalidUserException
import com.google.firebase.firestore.FirebaseFirestoreException
import com.saurabh.artifact.diagnostics.ArtifactLogger
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.data.local.*
import com.saurabh.artifact.data.remote.model.CommentPayload
import com.saurabh.artifact.domain.auth.SessionConstants
import com.saurabh.artifact.model.AppError
import com.saurabh.artifact.model.Comment
import com.saurabh.artifact.model.ReactionType
import com.saurabh.artifact.model.SyncState
import com.saurabh.artifact.repository.ArtifactLibraryRepository
import com.saurabh.artifact.repository.ArtifactRepository
import com.saurabh.artifact.repository.AuthRepository
import com.saurabh.artifact.repository.EngagementRepository
import com.saurabh.artifact.repository.FirestoreEngagementRepository
import com.saurabh.artifact.repository.ProcessFollowResponse
import com.saurabh.artifact.repository.ProcessFollowStatus
import com.saurabh.artifact.repository.ReactionRepository
import com.saurabh.artifact.repository.UserRepository
import com.saurabh.artifact.security.AppCheckHealthResult
import com.saurabh.artifact.startup.StartupCoordinator
import dagger.Lazy
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.json.Json
import java.util.UUID
import java.util.concurrent.TimeUnit

@HiltWorker
class InteractionSyncWorker @AssistedInject constructor(
    @Assisted private val appContext: Context,
    @Assisted workerParams: WorkerParameters,
    private val pendingInteractionDao: dagger.Lazy<PendingInteractionDao>,
    private val deadLetterInteractionDao: dagger.Lazy<DeadLetterInteractionDao>,
    private val reactionRepository: ReactionRepository,
    private val artifactLibraryRepository: ArtifactLibraryRepository,
    private val engagementRepository: EngagementRepository,
    private val firestoreEngagementRepository: FirestoreEngagementRepository,
    private val commentRepository: com.saurabh.artifact.repository.CommentRepository,
    private val userRepository: UserRepository,
    private val artifactEngagementRepository: com.saurabh.artifact.repository.ArtifactEngagementRepository,
    private val startupCoordinator: StartupCoordinator,
    private val errorClassifier: InteractionErrorClassifier,
    private val authRepository: Lazy<AuthRepository>,
    private val userSessionManager: Lazy<UserSessionManager>
) : CoroutineWorker(appContext, workerParams) {

    private val json = Json { ignoreUnknownKeys = true }

    private suspend fun ensureSessionReady(currentUserId: String): Boolean {
        val user = FirebaseAuth.getInstance().currentUser ?: return false
        val authRepo = try {
            authRepository.get()
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            null
        } ?: return false

        val sessionMgr = try {
            userSessionManager.get()
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            null
        } ?: return false

        val localSessionId = try {
            sessionMgr.localSessionId.firstOrNull()
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            null
        }

        if (localSessionId.isNullOrEmpty()) {
            ArtifactLogger.w(
                DiagnosticCategory.SYNC,
                "SESSION_LOCAL_ID_MISSING",
                mapOf("userId" to currentUserId)
            )
            return false
        }

        var tokenResult = try {
            user.getIdToken(false).await()
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            ArtifactLogger.w(
                DiagnosticCategory.SYNC,
                "SESSION_TOKEN_FETCH_FAILED",
                mapOf("userId" to currentUserId, "error" to (e.message ?: ""))
            )
            return false
        }

        var tokenClaim = tokenResult?.claims?.get("activeSessionId") as? String

        if (tokenClaim == localSessionId) {
            return true
        }

        ArtifactLogger.i(
            DiagnosticCategory.SYNC,
            "SESSION_TOKEN_STALE_REFRESHING",
            mapOf("tokenClaim" to (tokenClaim ?: "null"), "localSessionId" to localSessionId)
        )

        val refreshSuccess = try {
            authRepo.refreshSession().isSuccess
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            ArtifactLogger.w(
                DiagnosticCategory.SYNC,
                "SESSION_TOKEN_REFRESH_FAILED",
                mapOf("userId" to currentUserId, "error" to (e.message ?: ""))
            )
            false
        }

        if (!refreshSuccess) {
            return false
        }

        tokenResult = try {
            user.getIdToken(false).await()
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            ArtifactLogger.w(
                DiagnosticCategory.SYNC,
                "SESSION_TOKEN_POST_REFRESH_FETCH_FAILED",
                mapOf("userId" to currentUserId, "error" to (e.message ?: ""))
            )
            return false
        }

        tokenClaim = tokenResult?.claims?.get("activeSessionId") as? String

        if (tokenClaim != localSessionId) {
            ArtifactLogger.w(
                DiagnosticCategory.SYNC,
                "SESSION_TOKEN_STALE_AFTER_REFRESH",
                mapOf("tokenClaim" to (tokenClaim ?: "null"), "localSessionId" to localSessionId)
            )
            return false
        }

        return true
    }

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        // WORKER LOCK: Ensure database encryption is ready before proceeding
        startupCoordinator.awaitComponent(com.saurabh.artifact.startup.StartupComponent.DATABASE)

        val currentUserId = FirebaseAuth.getInstance().currentUser?.uid ?: return@withContext Result.failure()
        ArtifactLogger.i(DiagnosticCategory.WORKER, "SYNC_STARTED", mapOf("worker" to "InteractionSyncWorker", "uid" to currentUserId))
        
        if (!ensureSessionReady(currentUserId)) {
            ArtifactLogger.w(
                DiagnosticCategory.WORKER,
                "SYNC_RETRY_SESSION_NOT_READY",
                mapOf("worker" to "InteractionSyncWorker", "uid" to currentUserId)
            )
            return@withContext Result.retry()
        }

        // 0. Reclaim any records stuck in SYNCING state from a previous interrupted process
        val reclaimedCount = engagementRepository.reclaimOrphanedSyncs(currentUserId)
        if (reclaimedCount > 0) {
            ArtifactLogger.w(
                DiagnosticCategory.SYNC,
                "SYNC_RECLAMATION_PERFORMED",
                mapOf("reclaimedCount" to reclaimedCount, "reason" to "Stale SYNCING records detected from previous interrupted run")
            )
        }

        var isRetryRequired = false

        // 1. Sync Engagement Evidence (Phase 1)
        if (!syncEngagement(currentUserId)) {
            isRetryRequired = true
        }

        // 1B. Reconcile/Recover Pending Comment Intents
        try {
            commentRepository.syncPendingCommentIntents(currentUserId)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            ArtifactLogger.w(
                DiagnosticCategory.SYNC,
                "INTENT_SYNC_RECOVERY_ERROR",
                mapOf("userId" to currentUserId, "error" to (e.message ?: ""))
            )
        }

        // 2. Collapse duplicate/redundant interaction events before processing
        var hasInteractionTransientFailure = false
        val workerId = id.toString()
        val processedInBatch = mutableSetOf<Long>()

        while (!isStopped) {
            collapseEvents(currentUserId)

            val pending = pendingInteractionDao.get().getPendingForUser(currentUserId)
            val unprocessed = pending.filter { !processedInBatch.contains(it.id) }
            if (unprocessed.isEmpty()) break

            for (interaction in unprocessed) {
                processedInBatch.add(interaction.id)
                // R090: Logout/Account-Switch Boundary Guard
                // We verify three levels of integrity before each write:
                // 1. Worker not cancelled
                // 2. Authenticated user has not changed since worker started
                // 3. Current authenticated user matches the interaction owner
                val authUid = FirebaseAuth.getInstance().currentUser?.uid
                if (isStopped || authUid != currentUserId || interaction.userId != currentUserId) {
                    ArtifactLogger.w(
                        DiagnosticCategory.SYNC, 
                        "SYNC_LOOP_TERMINATED_OWNERSHIP_CHANGE", 
                        mapOf("interactionId" to interaction.id, "workerUid" to currentUserId, "authUid" to (authUid ?: "null"))
                    )
                    return@withContext Result.failure() // Stop processing this batch
                }

                val processingInteraction = interaction.copy(
                    workerId = workerId,
                    retryCount = interaction.retryCount + 1
                )
                
                ArtifactLogger.logInteraction(processingInteraction, "PROCESSING")

                if (interaction.interactionType == InteractionType.FOLLOW) {
                    when (processFollowInteraction(interaction, processingInteraction, currentUserId, workerId)) {
                        FollowSyncStepOutcome.Continue -> continue
                        FollowSyncStepOutcome.Retry -> {
                            hasInteractionTransientFailure = true
                            break
                        }
                        FollowSyncStepOutcome.AbortOwnershipChange -> {
                            return@withContext Result.failure()
                        }
                    }
                }

                val result = processInteraction(processingInteraction, currentUserId)
                if (result.isSuccess) {
                    ArtifactLogger.logInteraction(processingInteraction, "SUCCESS")
                    val isPendingIntentType = interaction.interactionType == InteractionType.COMMENT
                    if (!isPendingIntentType) {
                        pendingInteractionDao.get().delete(interaction)
                    }
                } else {
                    val error = result.exceptionOrNull() ?: Exception("Unknown error")
                    val classification = errorClassifier.classify(
                        error = error,
                        interactionType = interaction.interactionType
                    )

                    val errorInteraction = processingInteraction.copy(
                        lastError = error.message,
                        retryCount = processingInteraction.retryCount
                    )
                    
                    if (classification.isRetryable) {
                        if (errorInteraction.retryCount >= MAX_RETRIES) {
                            ArtifactLogger.logInteraction(
                                errorInteraction,
                                "RETRY_LIMIT_EXCEEDED",
                                mapOf(
                                    "error" to (error.message ?: ""),
                                    "exception" to error.javaClass.simpleName,
                                    "classification" to classification.javaClass.simpleName
                                )
                            )
                            moveToDeadLetterQueue(errorInteraction, "RETRY_LIMIT_EXCEEDED", error.message)
                        } else {
                            val logTag = when (classification) {
                                is InteractionErrorClassification.TransientAppCheckUnhealthy -> "RETRYABLE_APP_CHECK_UNHEALTHY"
                                is InteractionErrorClassification.TransientCommentLock -> "RETRYABLE_PERMISSION_DENIED"
                                else -> "TRANSIENT_FAILURE"
                            }
                            ArtifactLogger.logInteraction(
                                errorInteraction,
                                logTag,
                                mapOf(
                                    "error" to (error.message ?: ""),
                                    "exception" to error.javaClass.simpleName,
                                    "classification" to classification.javaClass.simpleName
                                )
                            )
                            // Update retry count and error in DB for the next run
                            pendingInteractionDao.get().insert(errorInteraction)
                            hasInteractionTransientFailure = true
                            
                            // CRITICAL: Break on transient failure to preserve sequential ordering.
                            break
                        }
                    } else {
                        // Permanent error (e.g. 404, 403, Security Rules PERMISSION_DENIED)
                        val failureType = if (classification is InteractionErrorClassification.PermanentSecurityRulesDenial) {
                            "SECURITY_RULES_DENIED"
                        } else {
                            "PERMANENT"
                        }
                        ArtifactLogger.logInteraction(
                            errorInteraction,
                            "PERMANENT_FAILURE",
                            mapOf(
                                "artifactId" to interaction.artifactId,
                                "error" to (error.message ?: ""),
                                "failureType" to failureType,
                                "classification" to classification.javaClass.simpleName
                            )
                        )
                        moveToDeadLetterQueue(errorInteraction, failureType, error.message)
                    }
                }
            }

            if (hasInteractionTransientFailure) {
                break
            }
        }

        when {
            isRetryRequired || hasInteractionTransientFailure -> {
                ArtifactLogger.w(DiagnosticCategory.WORKER, "SYNC_RETRY", mapOf("worker" to "InteractionSyncWorker"))
                Result.retry()
            }
            else -> {
                ArtifactLogger.i(DiagnosticCategory.WORKER, "SYNC_COMPLETED", mapOf("worker" to "InteractionSyncWorker"))
                Result.success() // Succeed even with terminal/DLQ failures to drain the queue
            }
        }
    }

    /**
     * Sweeps the engagement table for unsynced records and uploads them to Firestore.
     * Returns true if all processing completed (even if with terminal failures),
     * or false if a retry is required due to transient network issues.
     */
    private suspend fun syncEngagement(userId: String): Boolean {
        val authUidAtStart = FirebaseAuth.getInstance().currentUser?.uid
        if (isStopped || authUidAtStart != userId) {
            ArtifactLogger.w(
                DiagnosticCategory.SYNC,
                "ENGAGEMENT_SYNC_ABORTED_OWNERSHIP_CHANGE",
                mapOf("workerUid" to userId, "authUid" to (authUidAtStart ?: "null"))
            )
            return false
        }

        val pending = engagementRepository.getEngagementsRequiringSync(userId)
        if (pending.isEmpty()) return true

        var hasTransientFailure = false

        for (evidence in pending) {
            val authUidBeforeWrite = FirebaseAuth.getInstance().currentUser?.uid
            if (isStopped || authUidBeforeWrite != userId) {
                ArtifactLogger.w(
                    DiagnosticCategory.SYNC,
                    "ENGAGEMENT_SYNC_LOOP_TERMINATED_OWNERSHIP_CHANGE",
                    mapOf("artifactId" to evidence.artifactId, "workerUid" to userId, "authUid" to (authUidBeforeWrite ?: "null"))
                )
                return false
            }

            ArtifactLogger.i(DiagnosticCategory.SYNC, "ENGAGEMENT_SYNC_START", mapOf("artifactId" to evidence.artifactId))
            
            engagementRepository.updateSyncStatus(evidence.artifactId, userId, SyncState.SYNCING)
            
            val result = firestoreEngagementRepository.uploadEngagement(userId, evidence)
            
            if (result.isSuccess) {
                ArtifactLogger.i(DiagnosticCategory.SYNC, "ENGAGEMENT_SYNC_SUCCESS", mapOf<String, Any>("artifactId" to evidence.artifactId))
                val rows = engagementRepository.markEngagementSynced(evidence.artifactId, userId)
                if (rows == 0) {
                    ArtifactLogger.i(
                        DiagnosticCategory.SYNC,
                        "ENGAGEMENT_SYNC_SKIPPED_STALE",
                        mapOf(
                            "artifactId" to evidence.artifactId,
                            "operation" to "uploadEngagement",
                            "workerId" to id.toString(),
                            "rowsAffected" to 0,
                            "reason" to "State guard triggered: Local record no longer in SYNCING state (likely preempted by newer PENDING update)"
                        )
                    )
                }
            } else {
                val error = result.exceptionOrNull() ?: Exception("Unknown sync error")
                val classification = errorClassifier.classify(error)
                
                if (classification.isRetryable) {
                    ArtifactLogger.w(DiagnosticCategory.SYNC, "ENGAGEMENT_SYNC_TRANSIENT", mapOf<String, Any>("artifactId" to evidence.artifactId, "error" to (error.message ?: "unknown"), "classification" to classification.javaClass.simpleName))
                    engagementRepository.updateSyncStatus(evidence.artifactId, userId, SyncState.PENDING, error.message)
                    hasTransientFailure = true
                } else {
                    ArtifactLogger.e(DiagnosticCategory.SYNC, "ENGAGEMENT_SYNC_PERMANENT", mapOf<String, Any>("artifactId" to evidence.artifactId, "error" to (error.message ?: "unknown"), "classification" to classification.javaClass.simpleName))
                    engagementRepository.updateSyncStatus(evidence.artifactId, userId, SyncState.FAILED, error.message)
                }
            }
        }
        
        return !hasTransientFailure
    }

    private sealed interface FollowSyncStepOutcome {
        data object Continue : FollowSyncStepOutcome
        data object Retry : FollowSyncStepOutcome
        data object AbortOwnershipChange : FollowSyncStepOutcome
    }

    private suspend fun processFollowInteraction(
        interaction: PendingInteractionEntity,
        processingInteraction: PendingInteractionEntity,
        currentUserId: String,
        workerId: String
    ): FollowSyncStepOutcome {
        val now = System.currentTimeMillis()
        val freezeUntil = try {
            userSessionManager.get().recoveryFreezeUntil.firstOrNull()
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            null
        }
        if (freezeUntil != null && freezeUntil > now) {
            val delayMs = (freezeUntil - now).coerceAtLeast(1_000L)
            ArtifactLogger.w(
                DiagnosticCategory.SYNC,
                "FOLLOW_DEFERRED_RECOVERY_FREEZE",
                mapOf(
                    "correlationId" to interaction.correlationId,
                    "targetAnonId" to interaction.artifactId,
                    "delayMs" to delayMs
                )
            )
            scheduleDelayedFollowRetry(currentUserId, interaction.artifactId, delayMs)
            return FollowSyncStepOutcome.Retry
        }

        val appCheckHealth = errorClassifier.probeAppCheckHealth()
        if (appCheckHealth !is AppCheckHealthResult.Healthy) {
            ArtifactLogger.w(
                DiagnosticCategory.SYNC,
                "FOLLOW_DEFERRED_APP_CHECK_UNHEALTHY",
                mapOf(
                    "correlationId" to interaction.correlationId,
                    "targetAnonId" to interaction.artifactId,
                    "appCheckState" to appCheckHealth.javaClass.simpleName
                )
            )
            if (appCheckHealth is AppCheckHealthResult.Throttled &&
                appCheckHealth.retryAfterMillis != null &&
                appCheckHealth.retryAfterMillis > 0L
            ) {
                scheduleDelayedFollowRetry(currentUserId, interaction.artifactId, appCheckHealth.retryAfterMillis)
            }
            return FollowSyncStepOutcome.Retry
        }

        val preCallUid = FirebaseAuth.getInstance().currentUser?.uid
        if (isStopped || preCallUid != currentUserId || interaction.userId != currentUserId) {
            return FollowSyncStepOutcome.AbortOwnershipChange
        }

        val actionName = if (interaction.action == InteractionAction.ADD) "FOLLOW" else "UNFOLLOW"
        val callResult = userRepository.syncFollowViaCallable(
            currentUserId = currentUserId,
            targetAnonymousId = interaction.artifactId,
            operationId = interaction.correlationId,
            intentCreatedAtMs = interaction.createdAt,
            action = actionName,
            expectedBaseGeneration = interaction.expectedBaseGeneration
        )

        val postCallUid = FirebaseAuth.getInstance().currentUser?.uid
        if (postCallUid != currentUserId) {
            ArtifactLogger.w(
                DiagnosticCategory.SYNC,
                "FOLLOW_POST_CALL_ABORTED_OWNERSHIP_CHANGE",
                mapOf(
                    "correlationId" to interaction.correlationId,
                    "workerUid" to currentUserId,
                    "authUid" to (postCallUid ?: "null")
                )
            )
            return FollowSyncStepOutcome.AbortOwnershipChange
        }

        if (callResult.isSuccess) {
            return handleFollowCallableResponse(
                interaction = interaction,
                processingInteraction = processingInteraction,
                currentUserId = currentUserId,
                workerId = workerId,
                response = callResult.getOrThrow()
            )
        }

        return handleFollowCallableFailure(
            interaction = interaction,
            processingInteraction = processingInteraction,
            currentUserId = currentUserId,
            workerId = workerId,
            error = callResult.exceptionOrNull() ?: Exception("Unknown processFollow failure")
        )
    }

    private suspend fun handleFollowCallableResponse(
        interaction: PendingInteractionEntity,
        processingInteraction: PendingInteractionEntity,
        currentUserId: String,
        workerId: String,
        response: ProcessFollowResponse
    ): FollowSyncStepOutcome {
        return when {
            response.status.isSuccessEquivalent -> {
                ArtifactLogger.logInteraction(
                    processingInteraction,
                    "SUCCESS",
                    mapOf(
                        "processFollowStatus" to response.rawStatus,
                        "generation" to response.generation
                    )
                )
                val deletedRows = pendingInteractionDao.get().deleteIfMatchingCorrelationAndAction(
                    userId = currentUserId,
                    artifactId = interaction.artifactId,
                    interactionType = InteractionType.FOLLOW,
                    correlationId = interaction.correlationId,
                    action = interaction.action
                )
                if (deletedRows == 0) {
                    ArtifactLogger.i(
                        DiagnosticCategory.SYNC,
                        "FOLLOW_STALE_RESULT_IGNORED",
                        mapOf(
                            "correlationId" to interaction.correlationId,
                            "action" to interaction.action,
                            "targetAnonId" to interaction.artifactId
                        )
                    )
                }
                FollowSyncStepOutcome.Continue
            }

            response.status == ProcessFollowStatus.RATE_LIMITED -> {
                val now = System.currentTimeMillis()
                val delayMs = response.waitTimeMs?.coerceAtLeast(1_000L)
                    ?: response.rateLimitResetAt?.let { (it - now).coerceAtLeast(1_000L) }
                    ?: 10_000L
                val updated = pendingInteractionDao.get().updateRetryStateIfMatching(
                    userId = currentUserId,
                    artifactId = interaction.artifactId,
                    interactionType = InteractionType.FOLLOW,
                    correlationId = interaction.correlationId,
                    action = interaction.action,
                    workerId = workerId,
                    retryCount = interaction.retryCount, // Preserve retry budget on rate-limit
                    lastError = "RATE_LIMITED(waitTimeMs=$delayMs)"
                )
                if (updated == 0) {
                    ArtifactLogger.i(
                        DiagnosticCategory.SYNC,
                        "FOLLOW_RATE_LIMIT_STALE_ROW_IGNORED",
                        mapOf("correlationId" to interaction.correlationId, "targetAnonId" to interaction.artifactId)
                    )
                    return FollowSyncStepOutcome.Continue
                }
                ArtifactLogger.logInteraction(
                    interaction,
                    "FOLLOW_RATE_LIMITED",
                    mapOf("delayMs" to delayMs, "rateLimitResetAt" to (response.rateLimitResetAt ?: 0L))
                )
                scheduleDelayedFollowRetry(currentUserId, interaction.artifactId, delayMs)
                FollowSyncStepOutcome.Retry
            }

            response.status == ProcessFollowStatus.TRANSIENT_INFRASTRUCTURE_FAILURE -> {
                if (processingInteraction.retryCount >= MAX_RETRIES) {
                    moveMatchingFollowToDeadLetter(
                        interaction = interaction,
                        processingInteraction = processingInteraction,
                        currentUserId = currentUserId,
                        failureType = "RETRY_LIMIT_EXCEEDED",
                        reason = response.rawStatus
                    )
                    FollowSyncStepOutcome.Continue
                } else {
                    val updated = pendingInteractionDao.get().updateRetryStateIfMatching(
                        userId = currentUserId,
                        artifactId = interaction.artifactId,
                        interactionType = InteractionType.FOLLOW,
                        correlationId = interaction.correlationId,
                        action = interaction.action,
                        workerId = workerId,
                        retryCount = processingInteraction.retryCount,
                        lastError = response.rawStatus
                    )
                    if (updated == 0) FollowSyncStepOutcome.Continue else FollowSyncStepOutcome.Retry
                }
            }

            response.status == ProcessFollowStatus.REJECTED_STALE_BASE_GENERATION ||
                response.status == ProcessFollowStatus.INVALID_BASE_GENERATION -> {
                handleFollowGenerationConflict(
                    interaction = interaction,
                    processingInteraction = processingInteraction,
                    currentUserId = currentUserId,
                    response = response
                )
            }

            response.status == ProcessFollowStatus.OPERATION_ID_PAYLOAD_MISMATCH -> {
                moveMatchingFollowToDeadLetter(
                    interaction = interaction,
                    processingInteraction = processingInteraction,
                    currentUserId = currentUserId,
                    failureType = "OPERATION_ID_PAYLOAD_MISMATCH",
                    reason = "processFollow reported OPERATION_ID_PAYLOAD_MISMATCH for operationId=${interaction.correlationId}"
                )
                FollowSyncStepOutcome.Continue
            }

            response.status.isTerminalBusinessRejection -> {
                val failureType = response.rawStatus ?: response.status.name
                moveMatchingFollowToDeadLetter(
                    interaction = interaction,
                    processingInteraction = processingInteraction,
                    currentUserId = currentUserId,
                    failureType = failureType,
                    reason = "Terminal business rejection from processFollow: $failureType"
                )
                FollowSyncStepOutcome.Continue
            }

            else -> {
                val failureType = response.rawStatus ?: response.status.name
                moveMatchingFollowToDeadLetter(
                    interaction = interaction,
                    processingInteraction = processingInteraction,
                    currentUserId = currentUserId,
                    failureType = failureType,
                    reason = "Unhandled processFollow status: $failureType"
                )
                FollowSyncStepOutcome.Continue
            }
        }
    }

    private suspend fun handleFollowGenerationConflict(
        interaction: PendingInteractionEntity,
        processingInteraction: PendingInteractionEntity,
        currentUserId: String,
        response: ProcessFollowResponse
    ): FollowSyncStepOutcome {
        val currentPending = pendingInteractionDao.get()
            .getPendingByUserIdAndCorrelationId(currentUserId, interaction.correlationId)
        if (currentPending == null ||
            currentPending.artifactId != interaction.artifactId ||
            currentPending.interactionType != InteractionType.FOLLOW ||
            currentPending.action != interaction.action
        ) {
            ArtifactLogger.i(
                DiagnosticCategory.SYNC,
                "FOLLOW_STALE_GEN_IGNORED_NEWER_PENDING",
                mapOf("correlationId" to interaction.correlationId, "targetAnonId" to interaction.artifactId)
            )
            return FollowSyncStepOutcome.Continue
        }

        val authoritativeGen = when {
            response.generation >= 0L && response.generation != interaction.expectedBaseGeneration -> response.generation
            else -> userRepository.fetchAuthoritativeRelationshipGeneration(currentUserId, interaction.artifactId)
                .getOrNull()
                ?.takeIf { it >= 0L && it != interaction.expectedBaseGeneration }
        }

        if (authoritativeGen != null && processingInteraction.retryCount < MAX_RETRIES) {
            val newOperationId = UUID.randomUUID().toString()
            val auditEntry = DeadLetterInteractionEntity(
                userId = interaction.userId,
                originalId = interaction.id,
                artifactId = interaction.artifactId,
                interactionType = interaction.interactionType,
                action = interaction.action,
                metadata = interaction.metadata,
                createdAt = interaction.createdAt,
                correlationId = interaction.correlationId,
                failureReason = "Base generation ${interaction.expectedBaseGeneration} stale; reconciled to $authoritativeGen via replacement operation $newOperationId",
                failureType = "${response.status.name}_RECONCILED",
                retryCount = processingInteraction.retryCount
            )
            deadLetterInteractionDao.get().insert(auditEntry)

            val replacement = PendingInteractionEntity(
                userId = currentUserId,
                artifactId = interaction.artifactId,
                interactionType = InteractionType.FOLLOW,
                action = interaction.action,
                metadata = interaction.metadata,
                expectedBaseGeneration = authoritativeGen,
                createdAt = System.currentTimeMillis(),
                correlationId = newOperationId,
                workerId = null,
                retryCount = processingInteraction.retryCount,
                lastError = "${response.rawStatus}(reconciledFrom=${interaction.expectedBaseGeneration})"
            )

            val replaced = pendingInteractionDao.get().replacePendingIfMatching(
                userId = currentUserId,
                artifactId = interaction.artifactId,
                interactionType = InteractionType.FOLLOW,
                expectedCorrelationId = interaction.correlationId,
                expectedAction = interaction.action,
                replacement = replacement
            )
            return if (replaced) {
                ArtifactLogger.logInteraction(
                    replacement,
                    "FOLLOW_STALE_GENERATION_RECONCILED",
                    mapOf(
                        "previousOperationId" to interaction.correlationId,
                        "previousExpectedGen" to interaction.expectedBaseGeneration,
                        "authoritativeGen" to authoritativeGen
                    )
                )
                FollowSyncStepOutcome.Retry
            } else {
                FollowSyncStepOutcome.Continue
            }
        }

        val failureType = response.rawStatus ?: response.status.name
        moveMatchingFollowToDeadLetter(
            interaction = interaction,
            processingInteraction = processingInteraction,
            currentUserId = currentUserId,
            failureType = failureType,
            reason = "Unable to safely reconcile $failureType (expected=${interaction.expectedBaseGeneration}, reported=${response.generation}, retries=${processingInteraction.retryCount})"
        )
        return FollowSyncStepOutcome.Continue
    }

    private suspend fun handleFollowCallableFailure(
        interaction: PendingInteractionEntity,
        processingInteraction: PendingInteractionEntity,
        currentUserId: String,
        workerId: String,
        error: Throwable
    ): FollowSyncStepOutcome {
        val classification = errorClassifier.classify(
            error = error,
            interactionType = InteractionType.FOLLOW
        )

        if (classification is InteractionErrorClassification.TransientSessionRefreshRequired) {
            val authUid = FirebaseAuth.getInstance().currentUser?.uid
            if (authUid != currentUserId) {
                return FollowSyncStepOutcome.AbortOwnershipChange
            }
            val refreshResult = try {
                authRepository.get().refreshSession()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                KResult.failure(e)
            }
            val refreshErr = refreshResult.exceptionOrNull()
            if (refreshErr is AppError.Unauthenticated || refreshErr is FirebaseAuthInvalidUserException) {
                moveMatchingFollowToDeadLetter(
                    interaction = interaction,
                    processingInteraction = processingInteraction,
                    currentUserId = currentUserId,
                    failureType = "UNAUTHENTICATED_TERMINAL",
                    reason = refreshErr.message ?: error.message
                )
                return FollowSyncStepOutcome.Continue
            }
        }

        if (classification is InteractionErrorClassification.TransientRecoveryFreeze) {
            val now = System.currentTimeMillis()
            val freezeUntil = try {
                userSessionManager.get().recoveryFreezeUntil.firstOrNull()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                null
            }
            val updated = pendingInteractionDao.get().updateRetryStateIfMatching(
                userId = currentUserId,
                artifactId = interaction.artifactId,
                interactionType = InteractionType.FOLLOW,
                correlationId = interaction.correlationId,
                action = interaction.action,
                workerId = workerId,
                retryCount = interaction.retryCount, // Preserve retry budget during recovery freeze
                lastError = error.message
            )
            if (updated == 0) return FollowSyncStepOutcome.Continue
            if (freezeUntil != null && freezeUntil > now) {
                scheduleDelayedFollowRetry(currentUserId, interaction.artifactId, (freezeUntil - now).coerceAtLeast(1_000L))
            }
            return FollowSyncStepOutcome.Retry
        }

        val errorInteraction = processingInteraction.copy(
            lastError = error.message,
            retryCount = processingInteraction.retryCount
        )

        return if (classification.isRetryable) {
            if (errorInteraction.retryCount >= MAX_RETRIES) {
                ArtifactLogger.logInteraction(
                    errorInteraction,
                    "RETRY_LIMIT_EXCEEDED",
                    mapOf(
                        "error" to (error.message ?: ""),
                        "exception" to error.javaClass.simpleName,
                        "classification" to classification.javaClass.simpleName
                    )
                )
                moveMatchingFollowToDeadLetter(
                    interaction = interaction,
                    processingInteraction = errorInteraction,
                    currentUserId = currentUserId,
                    failureType = "RETRY_LIMIT_EXCEEDED",
                    reason = error.message
                )
                FollowSyncStepOutcome.Continue
            } else {
                val updated = pendingInteractionDao.get().updateRetryStateIfMatching(
                    userId = currentUserId,
                    artifactId = interaction.artifactId,
                    interactionType = InteractionType.FOLLOW,
                    correlationId = interaction.correlationId,
                    action = interaction.action,
                    workerId = workerId,
                    retryCount = errorInteraction.retryCount,
                    lastError = error.message
                )
                if (updated == 0) {
                    ArtifactLogger.i(
                        DiagnosticCategory.SYNC,
                        "FOLLOW_RETRY_STALE_ROW_IGNORED",
                        mapOf("correlationId" to interaction.correlationId, "targetAnonId" to interaction.artifactId)
                    )
                    FollowSyncStepOutcome.Continue
                } else {
                    FollowSyncStepOutcome.Retry
                }
            }
        } else {
            val failureType = if (classification is InteractionErrorClassification.PermanentSecurityRulesDenial) {
                "SECURITY_RULES_DENIED"
            } else {
                "PERMANENT"
            }
            ArtifactLogger.logInteraction(
                errorInteraction,
                "PERMANENT_FAILURE",
                mapOf(
                    "artifactId" to interaction.artifactId,
                    "error" to (error.message ?: ""),
                    "failureType" to failureType,
                    "classification" to classification.javaClass.simpleName
                )
            )
            moveMatchingFollowToDeadLetter(
                interaction = interaction,
                processingInteraction = errorInteraction,
                currentUserId = currentUserId,
                failureType = failureType,
                reason = error.message
            )
            FollowSyncStepOutcome.Continue
        }
    }

    private suspend fun moveMatchingFollowToDeadLetter(
        interaction: PendingInteractionEntity,
        processingInteraction: PendingInteractionEntity,
        currentUserId: String,
        failureType: String,
        reason: String?
    ) {
        val currentPending = pendingInteractionDao.get()
            .getPendingByUserIdAndCorrelationId(currentUserId, interaction.correlationId)
        if (currentPending != null &&
            currentPending.artifactId == interaction.artifactId &&
            currentPending.interactionType == InteractionType.FOLLOW &&
            currentPending.action == interaction.action
        ) {
            moveToDeadLetterQueue(
                interaction = processingInteraction,
                failureType = failureType,
                reason = reason,
                pendingToDelete = currentPending
            )
        } else {
            ArtifactLogger.i(
                DiagnosticCategory.SYNC,
                "FOLLOW_DLQ_SKIPPED_STALE_ROW",
                mapOf(
                    "correlationId" to interaction.correlationId,
                    "targetAnonId" to interaction.artifactId,
                    "failureType" to failureType
                )
            )
        }
    }

    private fun scheduleDelayedFollowRetry(
        userId: String,
        targetId: String,
        delayMs: Long
    ) {
        try {
            enqueueDelayed(
                context = appContext,
                delayMs = delayMs,
                userId = userId,
                targetId = targetId
            )
        } catch (e: Exception) {
            ArtifactLogger.w(
                DiagnosticCategory.WORKER,
                "FOLLOW_DELAYED_ENQUEUE_FALLBACK",
                mapOf("userId" to userId, "targetId" to targetId, "error" to (e.message ?: ""))
            )
        }
    }

    private suspend fun moveToDeadLetterQueue(
        interaction: PendingInteractionEntity,
        failureType: String,
        reason: String?,
        pendingToDelete: PendingInteractionEntity = interaction
    ) {
        val dlqEntry = DeadLetterInteractionEntity(
            userId = interaction.userId,
            originalId = interaction.id,
            artifactId = interaction.artifactId,
            interactionType = interaction.interactionType,
            action = interaction.action,
            metadata = interaction.metadata,
            createdAt = interaction.createdAt,
            correlationId = interaction.correlationId,
            failureReason = reason,
            failureType = failureType,
            retryCount = interaction.retryCount
        )
        deadLetterInteractionDao.get().moveToDeadLetter(dlqEntry, pendingToDelete)
        ArtifactLogger.w(DiagnosticCategory.SYNC, "DLQ_MOVE", mapOf("interactionId" to interaction.id, "failureType" to failureType, "reason" to (reason ?: "unknown")))
    }

    /**
     * Collapses redundant toggle events in the local queue to reduce write amplification.
     */
    internal suspend fun collapseEvents(userId: String) {
        val allPending = pendingInteractionDao.get().getPendingForUser(userId)
        if (allPending.isEmpty()) return

        // Group by target (artifactId) and interaction type
        val groups = allPending.groupBy { "${it.artifactId}_${it.interactionType}" }

        groups.forEach { (key, events) ->
            if (events.size <= 1) return@forEach

            // Check if this type is collapsible
            val type = events.first().interactionType
            if (!isCollapsible(type)) {
                ArtifactLogger.d(DiagnosticCategory.SYNC, "COLLAPSE_SKIPPED_NOT_COLLAPSIBLE", mapOf("type" to type, "key" to key))
                return@forEach
            }

            val first = events.first()
            val latest = events.last()
            val toDelete = events.dropLast(1)
            
            val isRedundantCycle = (events.size == 2) && 
                (first.action == InteractionAction.ADD) && 
                (latest.action == InteractionAction.REMOVE)

            if (isRedundantCycle) {
                // Perfect net-zero cycle [ADD, REMOVE]
                events.forEach { pendingInteractionDao.get().delete(it) }
                ArtifactLogger.i(DiagnosticCategory.SYNC, "COLLAPSE_CYCLE_CANCELLED", mapOf("key" to key))
            } else {
                // Collapse to the latest intent
                toDelete.forEach { pendingInteractionDao.get().delete(it) }
                ArtifactLogger.i(DiagnosticCategory.SYNC, "COLLAPSE_COMPLETED", mapOf("key" to key, "count" to events.size, "latestAction" to latest.action))
            }
        }
    }

    private fun isCollapsible(type: String): Boolean {
        return type == InteractionType.SAVE || 
               type == InteractionType.REACTION || 
               type == InteractionType.FOLLOW ||
               type == InteractionType.ARTIFACT_COUNT ||
               type == InteractionType.IGNORE ||
               type == InteractionType.NOT_FOR_ME
    }

    /**
     * Processes a single interaction by calling INTERNAL SYNC APIs.
     * ARCHITECTURAL INVARIANT: Must NEVER call a repository method that re-enqueues.
     */
    private suspend fun processInteraction(interaction: PendingInteractionEntity, userId: String): KResult<Unit> {
        return try {
            val result = when (interaction.interactionType) {
                InteractionType.NOT_FOR_ME -> {
                    if (interaction.action == InteractionAction.ADD) {
                        artifactEngagementRepository.syncSuppressionToFirestore(userId, interaction.artifactId)
                    } else {
                        artifactEngagementRepository.syncSuppressionRemovalFromFirestore(userId, interaction.artifactId)
                    }
                }
                InteractionType.REACTION -> {
                    if (interaction.action == InteractionAction.ADD) {
                        val type = interaction.metadata?.let { ReactionType.fromId(it) } ?: ReactionType.I_HEAR_YOU
                        reactionRepository.syncReactionToFirestore(interaction.artifactId, userId, type)
                    } else {
                        reactionRepository.syncReactionRemovalFromFirestore(interaction.artifactId, userId)
                    }
                }
                InteractionType.SAVE -> {
                    if (interaction.action == InteractionAction.ADD) {
                        artifactLibraryRepository.syncSave(
                            userId = userId,
                            artifactId = interaction.artifactId,
                            shelf = interaction.metadata ?: "Stayed With Me",
                        )
                    } else {
                        artifactLibraryRepository.syncUnsave(userId, interaction.artifactId)
                    }
                }
                InteractionType.ARTIFACT_COUNT -> {
                    if (interaction.action == InteractionAction.ADD) {
                        userRepository.incrementArtifactsCount(userId, interaction.artifactId)
                    } else {
                        userRepository.decrementArtifactsCount(userId, interaction.artifactId)
                    }
                }
                InteractionType.IGNORE -> {
                    val targetPersonaId = interaction.artifactId
                    if (interaction.action == InteractionAction.ADD) {
                        userRepository.syncIgnoreToFirestore(userId, targetPersonaId)
                    } else {
                        userRepository.syncUnignoreFromFirestore(userId, targetPersonaId)
                    }
                }
                InteractionType.COMMENT -> {
                    val commentJson = interaction.metadata ?: throw Exception("Comment metadata missing")
                    val payload = try {
                        json.decodeFromString(CommentPayload.serializer(), commentJson)
                    } catch (_: Exception) {
                        null
                    }

                    val comment = payload?.toDomain() ?: json.decodeFromString<Comment>(commentJson)

                    if (payload?.intentSubmitted == true) {
                        commentRepository.observeIntentStatus(userId, comment.id, comment.artifactId)
                        KResult.success(Unit)
                    } else {
                        val createResult = commentRepository.createComment(comment)
                        if (createResult.isSuccess) {
                            val updatedPayload = (payload ?: CommentPayload.fromDomain(comment)).copy(
                                intentSubmitted = true,
                                intentStatus = "PENDING"
                            )
                            val updatedJson = json.encodeToString(CommentPayload.serializer(), updatedPayload)
                            pendingInteractionDao.get().insert(interaction.copy(metadata = updatedJson))
                            commentRepository.observeIntentStatus(userId, comment.id, comment.artifactId)
                            KResult.success(Unit)
                        } else {
                            KResult.failure(createResult.exceptionOrNull() ?: Exception("Comment submission failed"))
                        }
                    }
                }
                else -> throw Exception("Unknown interaction type: ${interaction.interactionType}")
            }
            
            if (result.isSuccess) KResult.success(Unit) else KResult.failure(result.exceptionOrNull() ?: Exception("Sync failed"))
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            KResult.failure(e)
        }
    }
    
    companion object {
        const val TAG = "InteractionSyncWorker"
        const val MAX_RETRIES = 5

        fun enqueue(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()

            val request = OneTimeWorkRequestBuilder<InteractionSyncWorker>()
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                .addTag(TAG)
                .addTag(com.saurabh.artifact.domain.auth.SessionConstants.TAG_USER_SESSION_WORK)
                .build()

            WorkManager.getInstance(context).enqueueUniqueWork(
                TAG,
                ExistingWorkPolicy.KEEP,
                request,
            )
        }

        fun getUniqueWorkName(userId: String? = null, targetId: String? = null, workKey: String? = null): String {
            return when {
                !workKey.isNullOrBlank() -> "${TAG}_DELAYED_${workKey}"
                !userId.isNullOrBlank() && !targetId.isNullOrBlank() -> "FOLLOW_DELAYED_${userId}_${targetId}"
                !targetId.isNullOrBlank() -> "${TAG}_DELAYED_${targetId}"
                else -> "${TAG}_DELAYED"
            }
        }

        fun enqueueDelayed(
            context: Context,
            delayMs: Long,
            userId: String? = null,
            targetId: String? = null,
            workKey: String? = null
        ) {
            val initialDelayMs = maxOf(0L, delayMs)
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()

            val request = OneTimeWorkRequestBuilder<InteractionSyncWorker>()
                .setConstraints(constraints)
                .setInitialDelay(initialDelayMs, TimeUnit.MILLISECONDS)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                .addTag(TAG)
                .addTag(SessionConstants.TAG_USER_SESSION_WORK)
                .build()

            val uniqueWorkName = getUniqueWorkName(userId, targetId, workKey)

            WorkManager.getInstance(context).enqueueUniqueWork(
                uniqueWorkName,
                ExistingWorkPolicy.REPLACE,
                request,
            )
        }

        fun cancelDelayedWork(
            context: Context,
            userId: String? = null,
            targetId: String? = null,
            workKey: String? = null
        ) {
            val uniqueWorkName = getUniqueWorkName(userId, targetId, workKey)
            try {
                WorkManager.getInstance(context).cancelUniqueWork(uniqueWorkName)
            } catch (e: Exception) {
                ArtifactLogger.w(
                    DiagnosticCategory.WORKER,
                    "CANCEL_DELAYED_WORK_FAILED",
                    mapOf("uniqueWorkName" to uniqueWorkName, "error" to (e.message ?: ""))
                )
            }
        }
    }
}
