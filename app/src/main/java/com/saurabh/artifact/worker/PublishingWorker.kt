package com.saurabh.artifact.worker

import android.content.Context
import androidx.hilt.work.HiltWorker
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkerParameters
import com.saurabh.artifact.data.local.AcquisitionResult
import com.saurabh.artifact.data.local.UploadOwner
import com.saurabh.artifact.data.local.UploadTaskDao
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.diagnostics.LogKeys
import com.saurabh.artifact.domain.PublishingManager
import com.saurabh.artifact.model.SyncStatus
import com.saurabh.artifact.repository.DraftRepository
import com.saurabh.artifact.repository.AuthRepository
import com.saurabh.artifact.startup.StartupComponent
import com.saurabh.artifact.startup.StartupCoordinator
import com.saurabh.artifact.util.NotificationHelper
import dagger.Lazy
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext

@HiltWorker
class PublishingWorker @AssistedInject constructor(
    @Assisted private val appContext: Context,
    @Assisted workerParams: WorkerParameters,
    private val publishingManager: PublishingManager,
    private val draftRepository: DraftRepository,
    private val authRepository: AuthRepository,
    private val uploadTaskDao: Lazy<UploadTaskDao>,
    private val startupCoordinator: StartupCoordinator,
    private val diagnosticLogger: DiagnosticLogger
) : CoroutineWorker(appContext, workerParams) {

    private var startTime = System.currentTimeMillis()
    private var lastProgressUpdateTime = 0L

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        // WORKER LOCK: Ensure database encryption is ready before proceeding
        startupCoordinator.awaitComponent(StartupComponent.DATABASE)

        val draftId = inputData.getString(KEY_DRAFT_ID) ?: return@withContext Result.failure()
        diagnosticLogger.info(DiagnosticCategory.PUBLISH, "PUBLISHING_WORKER_STARTED", mapOf(LogKeys.DRAFT_ID to draftId))
        
        startTime = System.currentTimeMillis()

        // 0.2 Acquire Ownership (with 10 min timeout threshold)
        val timeoutThreshold = System.currentTimeMillis() - 10 * 60 * 1000L
        val acquisitionResult = withContext(Dispatchers.IO) {
            uploadTaskDao.get().tryAcquireOwnership(draftId, UploadOwner.WORKER, timeoutThreshold)
        }

        when (acquisitionResult) {
            AcquisitionResult.ACQUIRED -> {
                try {
                    // 0. Initialize Foreground Service for long-running upload
                    // This worker has successfully acquired the lock, so it is the authoritative owner.
                    try {
                        setForeground(getForegroundInfo())
                        diagnosticLogger.debug(DiagnosticCategory.WORKMANAGER, "PUBLISHING_FOREGROUND_SET", mapOf(LogKeys.DRAFT_ID to draftId))
                    } catch (e: Exception) {
                        diagnosticLogger.warn(DiagnosticCategory.WORKMANAGER, "PUBLISHING_FOREGROUND_FAILED", mapOf(LogKeys.DRAFT_ID to draftId), e)
                    }

                    // Phase 4: Explicit Ownership Verification
                    val draft = draftRepository.getDraft(draftId).getOrNull()
                    val currentUserId = authRepository.currentUserId

                    if (draft == null || currentUserId.isEmpty() || draft.userId != currentUserId) {
                        diagnosticLogger.error(
                            DiagnosticCategory.PUBLISH, 
                            "PUBLISHING_WORKER_OWNERSHIP_FAILED", 
                            mapOf(
                                LogKeys.DRAFT_ID to draftId, 
                                "draftOwner" to (draft?.userId ?: "null"), 
                                "activeUser" to currentUserId
                            )
                        )
                        return@withContext Result.failure()
                    }
                    diagnosticLogger.info(DiagnosticCategory.PUBLISH, "PUBLISHING_WORKER_OWNERSHIP_VERIFIED", mapOf(LogKeys.DRAFT_ID to draftId))

                    val title = draft.title ?: "Artifact"

                    val result = publishingManager.performPublish(
                        draftId = draftId,
                        expectedOwner = UploadOwner.WORKER,
                        onProgress = { transferred, total, _ ->
                            val now = System.currentTimeMillis()
                            if (now - lastProgressUpdateTime > 500L || transferred == total) {
                                lastProgressUpdateTime = now
                                updateNotificationIfNeeded(title, transferred, total)
                            }
                        }
                    )

                    if (result.isSuccess) {
                        diagnosticLogger.info(DiagnosticCategory.PUBLISH, "PUBLISHING_WORKER_SUCCESS", mapOf(LogKeys.DRAFT_ID to draftId))
                        NotificationHelper.showUploadSuccessNotification(appContext, title)
                        Result.success()
                    } else {
                        val exception = result.exceptionOrNull() ?: Exception("Publish failed")
                        diagnosticLogger.error(DiagnosticCategory.PUBLISH, "PUBLISHING_WORKER_FAILED", mapOf(LogKeys.DRAFT_ID to draftId), exception)
                        handleFailure(draftId, exception)
                    }
                } finally {
                    withContext(NonCancellable + Dispatchers.IO) {
                        uploadTaskDao.get().releaseOwnership(draftId)
                    }
                }
            }
            AcquisitionResult.LOCKED -> {
                diagnosticLogger.debug(
                    DiagnosticCategory.PUBLISH, 
                    "PUBLISHING_OWNERSHIP_BLOCKED", 
                    mapOf(LogKeys.DRAFT_ID to draftId, "reason" to "Owned by other component")
                )
                Result.retry() // Let WorkManager back off and try again if the other component fails
            }
            AcquisitionResult.MISSING -> {
                diagnosticLogger.info(
                    DiagnosticCategory.PUBLISH, 
                    "PUBLISHING_WORKER_SKIPPED", 
                    mapOf(LogKeys.DRAFT_ID to draftId, "reason" to "Task already completed or deleted")
                )
                Result.success() // Terminal result - no more retries
            }
        }
    }

    private suspend fun handleFailure(draftId: String, e: Throwable): Result {
        val attempts = runAttemptCount
        val isPermanent = publishingManager.isPermanentError(e)
        val isExhausted = attempts >= MAX_RETRIES
        val isTerminal = isPermanent || isExhausted

        val isNetwork = if (!isTerminal) publishingManager.isNetworkError(e) else false
        val classification = when {
            isPermanent -> "PERMANENT"
            isExhausted -> "EXHAUSTED_RETRIES"
            isNetwork -> "TRANSIENT_NETWORK"
            else -> "TRANSIENT_OTHER"
        }

        val failureMessage = when {
            isPermanent -> e.message ?: "Permanent upload failure"
            isExhausted -> "Publishing failed after maximum retry attempts: ${e.message ?: "Transient error"}"
            else -> e.message ?: "Publishing error"
        }

        val nextStatus = if (isTerminal) {
            SyncStatus.Failed(failureMessage)
        } else if (isNetwork) {
            SyncStatus.WaitingForNetwork
        } else {
            SyncStatus.Queued
        }
        val workerResult = if (isTerminal) "FAILURE" else "RETRY"

        diagnosticLogger.error(
            DiagnosticCategory.PUBLISH,
            "PUBLISH_FAILURE_CLASSIFIED",
            mapOf(
                LogKeys.DRAFT_ID to draftId,
                "type" to e.javaClass.simpleName,
                "classification" to classification,
                "attempts" to attempts,
                "status" to nextStatus.javaClass.simpleName,
                "workerResult" to workerResult
            ),
            e
        )

        return withContext(NonCancellable) {
            draftRepository.updateUploadStatus(draftId, nextStatus)
            if (isTerminal) {
                NotificationHelper.showUploadErrorNotification(appContext, failureMessage)
                Result.failure()
            } else {
                Result.retry()
            }
        }
    }

    override suspend fun getForegroundInfo(): ForegroundInfo {
        return NotificationHelper.getUploadForegroundInfo(
            appContext,
            "Artifact",
            0
        )
    }

    private suspend fun updateNotificationIfNeeded(title: String, transferred: Long, total: Long) {
        val now = System.currentTimeMillis()
        val duration = now - startTime
        
        if (duration > 5000) {
            val progress = (transferred * 100 / total).toInt()
            NotificationHelper.updateUploadProgress(appContext, title, progress)
        }
    }

    companion object {
        const val KEY_DRAFT_ID = "key_draft_id"
        const val MAX_RETRIES = 3
    }
}
