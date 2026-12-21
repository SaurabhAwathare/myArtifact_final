package com.saurabh.artifact.domain

import android.content.Context
import android.util.Log
import androidx.work.*
import kotlinx.coroutines.guava.await
import com.saurabh.artifact.audio.UploadService
import com.saurabh.artifact.data.local.ArtifactDraftEntity
import com.saurabh.artifact.util.WorkNames
import com.saurabh.artifact.model.*
import com.saurabh.artifact.security.UploadGuard
import com.saurabh.artifact.repository.AuthRepository
import com.saurabh.artifact.domain.auth.SessionConstants
import com.saurabh.artifact.worker.PublishingWorker
import dagger.Lazy
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.TimeUnit
import javax.inject.Inject
import javax.inject.Singleton
import kotlin.time.Duration

@Singleton
class PublishingOrchestrator @Inject constructor(
    @param:ApplicationContext private val context: Context,
    private val draftRepository: com.saurabh.artifact.repository.DraftRepository,
    private val approvalRepository: com.saurabh.artifact.repository.PublishApprovalRepository,
    private val connectivityObserver: com.saurabh.artifact.util.ConnectivityObserver,
    private val uploadGuard: UploadGuard,
    private val authRepository: AuthRepository,
    private val workManager: WorkManager,
    private val userSessionManager: Lazy<com.saurabh.artifact.data.local.UserSessionManager>? = null
) {

    suspend fun startProcessing(draftId: String) = withContext(Dispatchers.IO) {
        // Optimistic status update: preserve draft lifecycle while marking processing stage
        draftRepository.updateStatus(draftId) { status ->
            status.copy(
                processing = ProcessingStatus.Active(ProcessingStage.TRANSCODING)
            )
        }

        val inputData = workDataOf("key_draft_id" to draftId)

        val transcodingWork = OneTimeWorkRequestBuilder<com.saurabh.artifact.worker.TranscodingWorker>()
            .setInputData(inputData)
            .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            .addTag(SessionConstants.TAG_USER_SESSION_WORK)
            .build()

        val normalizationWork = OneTimeWorkRequestBuilder<com.saurabh.artifact.worker.AudioNormalizationWorker>()
            .setInputData(inputData)
            .addTag(SessionConstants.TAG_USER_SESSION_WORK)
            .build()

        val waveformWork = OneTimeWorkRequestBuilder<com.saurabh.artifact.worker.WaveformWorker>()
            .setInputData(inputData)
            .addTag(SessionConstants.TAG_USER_SESSION_WORK)
            .build()

        val finalStateWork = OneTimeWorkRequestBuilder<com.saurabh.artifact.worker.ProcessingFinalizerWorker>()
            .setInputData(inputData)
            .addTag(SessionConstants.TAG_USER_SESSION_WORK)
            .build()

        workManager.beginUniqueWork(
            WorkNames.forProcessing(draftId),
            ExistingWorkPolicy.REPLACE,
            transcodingWork
        )
        .then(normalizationWork)
        .then(waveformWork)
        .then(finalStateWork)
        .enqueue()
    }

    /**
     * Checks if a processing chain for the given draft is currently active.
     */
    suspend fun isProcessingActive(draftId: String): Boolean = withContext(Dispatchers.IO) {
        val workInfos = workManager.getWorkInfosForUniqueWork(WorkNames.forProcessing(draftId)).await()
        workInfos.any { it.state == WorkInfo.State.ENQUEUED || it.state == WorkInfo.State.RUNNING }
    }

    /**
     * Ensures that processing is active for the given draft idempotently.
     * If processing work is already ENQUEUED or RUNNING, does nothing.
     * If processing work is missing, FAILED, or CANCELLED, enqueues the processing chain using [startProcessing].
     */
    suspend fun ensureProcessingActive(draftId: String) = withContext(Dispatchers.IO) {
        if (!isProcessingActive(draftId)) {
            startProcessing(draftId)
        }
    }


    suspend fun approvePublishing(draftId: String): Result<PublishingResult> = withContext(Dispatchers.IO) {
        val deletionStatus = userSessionManager?.get()?.rawPreferences?.firstOrNull()?.get(com.saurabh.artifact.data.local.UserSessionManager.PreferencesKeys.DELETION_REQUEST_STATUS)
        if (deletionStatus == "DRAINING" || deletionStatus == "COMPLETED" || deletionStatus == "DELETED") {
            Log.w("PublishingOrchestrator", "Blocked approvePublishing for draft $draftId because account deletion is in progress ($deletionStatus).")
            return@withContext Result.failure(Exception("Account deletion in progress. New publishing is blocked."))
        }

        var draft = draftRepository.getDraft(draftId).getOrNull() ?: return@withContext Result.failure(Exception("Draft not found"))

        // 1. Check if already publishing to avoid double enqueuing
        if (draft.lifecycle == ArtifactLifecycle.PUBLISHED) {
            return@withContext Result.success(PublishingResult.ALREADY_IN_PROGRESS)
        }

        // 1.5 Publish Safety Gate: Ensure audio transcoding & encryption is complete before uploading
        if (!draft.isEncrypted || draft.status.processing is ProcessingStatus.Active) {
            Log.i("PublishingOrchestrator", "Audio processing in progress. Awaiting completion before upload...")
            ensureProcessingActive(draftId)

            val processingResult: Result<ArtifactDraftEntity> = withTimeoutOrNull(30000L) {
                draftRepository.observeDrafts()
                    .map { list -> list.find { it.id == draftId } }
                    .filterNotNull()
                    .mapNotNull { updated ->
                        when (updated.status.processing) {
                            is ProcessingStatus.Active -> null
                            is ProcessingStatus.Failed -> Result.failure<ArtifactDraftEntity>(
                                Exception("Audio processing failed. Please try again.")
                            )
                            is ProcessingStatus.Idle -> {
                                if (updated.isEncrypted) {
                                    Result.success(updated)
                                } else {
                                    Result.failure<ArtifactDraftEntity>(
                                        Exception("Required audio processing/encryption is incomplete or unavailable.")
                                    )
                                }
                            }
                        }
                    }
                    .first()
            } ?: Result.failure(Exception("Audio processing timed out. Please try again."))

            if (processingResult.isFailure) {
                return@withContext Result.failure(processingResult.exceptionOrNull() ?: Exception("Audio processing failed"))
            }

            draft = draftRepository.getDraft(draftId).getOrNull() ?: return@withContext Result.failure(Exception("Draft not found after processing"))
        }

        // 0. Security Validation: Ensure tokens are present and valid
        val userId = authRepository.currentUserId
        if (!uploadGuard.validateApproval(draft, userId)) {
            Log.i("PublishingOrchestrator", "Security validation failed or missing. Re-approving.")
            val reApproveResult = approvalRepository.approveAndFreezeAuto(draftId)
            if (reApproveResult.isFailure) {
                Log.e("PublishingOrchestrator", "Failed to auto-approve draft.")
                return@withContext Result.failure(reApproveResult.exceptionOrNull() ?: Exception("Auto-approval failed"))
            }
            draft = draftRepository.getDraft(draftId).getOrNull()
                ?: return@withContext Result.failure(Exception("Draft not found after auto-approval"))
        }
        
        // 0.1 Strict Validation: Metadata & Approval Required
        if (draft.lifecycle != ArtifactLifecycle.READY_TO_PUBLISH && draft.lifecycle != ArtifactLifecycle.METADATA_REQUIRED) {
            Log.e("PublishingOrchestrator", "Attempted to publish draft in invalid lifecycle state: ${draft.lifecycle}")
            return@withContext Result.failure(Exception("Metadata required before publishing."))
        }

        // 2. Transition to READY_TO_PUBLISH + SyncStatus.Queued or SyncStatus.WaitingForNetwork
        val isOnline = connectivityObserver.isOnline()
        val initialStatus = if (isOnline) {
            SyncStatus.Queued
        } else {
            SyncStatus.WaitingForNetwork
        }
        
        draftRepository.prepareForPublishing(draftId, initialStatus)
        
        // 3. Trigger Publishing Hybrid Solution
        // Immediate Start via Service
        UploadService.start(context, draftId)
        
        // Trigger Publishing Worker as fallback
        enqueuePublishingWork(draftId)

        val result = if (isOnline) PublishingResult.UPLOAD_STARTED else PublishingResult.QUEUED_OFFLINE
        Result.success(result)
    }

    private fun enqueuePublishingWork(draftId: String, replaceExisting: Boolean = false) {
        val inputData = workDataOf(PublishingWorker.KEY_DRAFT_ID to draftId)
        
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()

        val publishingWork = OneTimeWorkRequestBuilder<PublishingWorker>()
            .setInputData(inputData)
            .setConstraints(constraints)
            .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
            .addTag(WorkNames.forPublishing(draftId))
            .addTag(SessionConstants.TAG_USER_SESSION_WORK)
            .build()

        val policy = if (replaceExisting) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP

        workManager.enqueueUniqueWork(
            WorkNames.forPublishing(draftId),
            policy,
            publishingWork
        )
        Log.d("PUBLISH_TRACE", "Publishing worker enqueued with policy $policy.")
    }

    suspend fun retryPublishing(draftId: String) = withContext(Dispatchers.IO) {
        var draft = draftRepository.getDraft(draftId).getOrNull() ?: return@withContext

        // 0. Security Validation: Regenerate tokens if validation fails
        val userId = authRepository.currentUserId
        if (!uploadGuard.validateApproval(draft, userId)) {
            Log.i("PublishingOrchestrator", "Retrying draft with invalid security state. Re-approving.")
            approvalRepository.approveAndFreezeAuto(draftId)
            draft = draftRepository.getDraft(draftId).getOrNull() ?: return@withContext
        }

        if (draft.status.publication is SyncStatus.Failed || draft.lifecycle == ArtifactLifecycle.READY_TO_PUBLISH) {
            draftRepository.updateUploadStatus(draftId, SyncStatus.Queued)
            UploadService.start(context, draftId)
            enqueuePublishingWork(draftId, replaceExisting = true)
        }
    }
}
