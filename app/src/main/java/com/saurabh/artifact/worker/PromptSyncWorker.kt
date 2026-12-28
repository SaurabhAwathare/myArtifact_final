package com.saurabh.artifact.worker

import android.content.Context
import androidx.hilt.work.HiltWorker
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.diagnostics.LogKeys
import com.saurabh.artifact.repository.AuthRepository
import com.saurabh.artifact.repository.PromptSyncRepository
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

@HiltWorker
class PromptSyncWorker @AssistedInject constructor(
    @Assisted private val appContext: Context,
    @Assisted workerParams: WorkerParameters,
    private val promptSyncRepository: PromptSyncRepository,
    private val authRepository: AuthRepository,
    private val diagnosticLogger: DiagnosticLogger
) : CoroutineWorker(appContext, workerParams) {

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val targetUserId = inputData.getString(KEY_USER_ID) ?: authRepository.currentUserId
        if (targetUserId.isBlank()) {
            return@withContext Result.success()
        }

        diagnosticLogger.info(DiagnosticCategory.SYNC, "PROMPT_SYNC_WORKER_STARTED", mapOf(LogKeys.USER_ID to targetUserId))
        val syncResult = promptSyncRepository.uploadPendingConsumptions(targetUserId)

        if (syncResult.isSuccess) {
            diagnosticLogger.info(DiagnosticCategory.SYNC, "PROMPT_SYNC_WORKER_SUCCESS", mapOf(LogKeys.USER_ID to targetUserId))
            Result.success()
        } else {
            val exception = syncResult.exceptionOrNull()
            diagnosticLogger.warn(DiagnosticCategory.SYNC, "PROMPT_SYNC_WORKER_RETRY", mapOf(LogKeys.USER_ID to targetUserId), exception)
            Result.retry()
        }
    }

    companion object {
        const val KEY_USER_ID = "key_user_id"
        private const val WORK_NAME_PREFIX = "prompt_sync_work_"

        fun enqueue(context: Context, userId: String = "", isInitialSetup: Boolean = false) {
            val policy = if (isInitialSetup) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP
            enqueue(context, userId, policy)
        }

        fun enqueue(context: Context, userId: String = "", policy: ExistingWorkPolicy = ExistingWorkPolicy.KEEP) {
            if (userId.isBlank()) return
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()

            val workRequest = OneTimeWorkRequestBuilder<PromptSyncWorker>()
                .setConstraints(constraints)
                .setInputData(workDataOf(KEY_USER_ID to userId))
                .build()

            WorkManager.getInstance(context).enqueueUniqueWork(
                "$WORK_NAME_PREFIX$userId",
                policy,
                workRequest
            )
        }

        fun schedule(context: Context, userId: String = "") {
            enqueue(context, userId, ExistingWorkPolicy.KEEP)
        }
    }
}
