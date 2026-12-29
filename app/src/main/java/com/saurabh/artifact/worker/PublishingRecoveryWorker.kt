package com.saurabh.artifact.worker

import android.content.Context
import androidx.hilt.work.HiltWorker
import androidx.work.*
import com.saurabh.artifact.data.local.DraftDao
import com.saurabh.artifact.util.WorkNames
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.diagnostics.LogKeys
import com.saurabh.artifact.domain.auth.SessionConstants
import com.saurabh.artifact.model.ArtifactLifecycle
import com.saurabh.artifact.repository.PromptRepository
import dagger.Lazy
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import kotlinx.coroutines.guava.await
import java.util.concurrent.TimeUnit

/**
 * Periodically scans for "stuck" or queued publications and re-triggers the PublishingWorker.
 * A publication is considered stuck if it's in READY_TO_PUBLISH state but hasn't been updated recently.
 */
@HiltWorker
class PublishingRecoveryWorker @AssistedInject constructor(
    @Assisted private val context: Context,
    @Assisted params: WorkerParameters,
    private val uploadTaskDao: dagger.Lazy<com.saurabh.artifact.data.local.UploadTaskDao>,
    private val draftDao: Lazy<DraftDao>,
    private val promptRepository: Lazy<PromptRepository>,
    private val workManager: WorkManager,
    private val startupCoordinator: com.saurabh.artifact.startup.StartupCoordinator,
    private val diagnosticLogger: DiagnosticLogger
) : CoroutineWorker(context, params) {

    override suspend fun doWork(): Result {
        // WORKER LOCK: Ensure database encryption is ready before proceeding
        startupCoordinator.awaitComponent(com.saurabh.artifact.startup.StartupComponent.DATABASE)

        diagnosticLogger.info(DiagnosticCategory.WORKMANAGER, "PUBLISHING_RECOVERY_STARTED")

        // Reconcile missing prompt consumption for published drafts
        try {
            val publishedDrafts = draftDao.get().getDraftsByLifecycleAgnostic(ArtifactLifecycle.PUBLISHED)
            for (draft in publishedDrafts) {
                val promptId = draft.promptId
                if (!promptId.isNullOrBlank()) {
                    if (!promptRepository.get().isPromptConsumed(draft.userId, promptId)) {
                        diagnosticLogger.info(
                            DiagnosticCategory.PUBLISH,
                            "PUBLISHING_RECOVERY_PROMPT_RECONCILED",
                            mapOf(LogKeys.DRAFT_ID to draft.id, "promptId" to promptId)
                        )
                        promptRepository.get().markPromptConsumed(draft.userId, promptId)
                    }
                }
            }
        } catch (e: Exception) {
            diagnosticLogger.warn(DiagnosticCategory.WORKMANAGER, "PUBLISHING_RECOVERY_PROMPT_RECONCILIATION_FAILED", throwable = e)
        }
        
        val now = System.currentTimeMillis()
        val oneHourAgo = now - TimeUnit.HOURS.toMillis(1)

        val pendingTasks = uploadTaskDao.get().getAllTasks().filter { 
            it.lastUpdated < oneHourAgo
        }

        if (pendingTasks.isEmpty()) {
            diagnosticLogger.info(DiagnosticCategory.WORKMANAGER, "PUBLISHING_RECOVERY_NO_STUCK_TASKS")
            return Result.success()
        }

        diagnosticLogger.info(DiagnosticCategory.PUBLISH, "PUBLISHING_RECOVERY_RETRIGGER", mapOf("count" to pendingTasks.size))

        for (task in pendingTasks) {
            diagnosticLogger.debug(DiagnosticCategory.PUBLISH, "PUBLISHING_RECOVERY_TASK", mapOf(LogKeys.DRAFT_ID to task.draftId))
            
            val workInfos = try {
                workManager.getWorkInfosForUniqueWork(WorkNames.forPublishing(task.draftId)).await()
            } catch (_: Exception) {
                emptyList()
            }
            val isCurrentlyRunning = workInfos.any { it.state == WorkInfo.State.RUNNING }

            if (!isCurrentlyRunning) {
                val inputData = workDataOf(PublishingWorker.KEY_DRAFT_ID to task.draftId)
                
                val constraints = Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build()

                val publishingWork = OneTimeWorkRequestBuilder<PublishingWorker>()
                    .setInputData(inputData)
                    .setConstraints(constraints)
                    .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
                    .addTag(WorkNames.forPublishing(task.draftId))
                    .addTag(SessionConstants.TAG_USER_SESSION_WORK)
                    .build()

                workManager.enqueueUniqueWork(
                    WorkNames.forPublishing(task.draftId),
                    ExistingWorkPolicy.REPLACE, // Safely replace stalled or abandoned unique work
                    publishingWork
                )
            } else {
                diagnosticLogger.info(
                    DiagnosticCategory.PUBLISH,
                    "PUBLISHING_RECOVERY_SKIP_RUNNING",
                    mapOf(LogKeys.DRAFT_ID to task.draftId)
                )
            }
        }

        return Result.success()
    }
}
