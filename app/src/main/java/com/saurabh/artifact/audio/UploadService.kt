package com.saurabh.artifact.audio

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.content.ContextCompat
import androidx.work.WorkManager
import com.saurabh.artifact.util.WorkNames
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
import com.saurabh.artifact.util.NotificationHelper
import dagger.Lazy
import dagger.hilt.android.AndroidEntryPoint
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import javax.inject.Inject

@AndroidEntryPoint
class UploadService : Service() {

    @Inject lateinit var publishingManager: PublishingManager
    @Inject lateinit var draftRepository: DraftRepository
    @Inject lateinit var authRepository: AuthRepository
    @Inject lateinit var uploadTaskDao: Lazy<UploadTaskDao>
    @Inject lateinit var databaseAccessCoordinator: Lazy<com.saurabh.artifact.security.DatabaseAccessCoordinator>
    @Inject lateinit var diagnosticLogger: DiagnosticLogger

    private val serviceScope = CoroutineScope(Dispatchers.Main + SupervisorJob())
    private var uploadJob: Job? = null
    
    private lateinit var attributionContext: Context

    override fun onCreate() {
        super.onCreate()
        _isServiceRunning.value = true
        _activeDraftId.value = null
        attributionContext = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            createAttributionContext("data_sync")
        } else {
            this
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        val draftId = intent?.getStringExtra(EXTRA_DRAFT_ID)

        if (draftId == null) {
            stopSelf()
            return START_NOT_STICKY
        }

        if (action == ACTION_CANCEL) {
            cancelUpload(draftId)
            return START_NOT_STICKY
        }

        startUpload(draftId)
        return START_NOT_STICKY
    }

    private fun startUpload(draftId: String) {
        if (uploadJob?.isActive == true) {
            diagnosticLogger.warn(DiagnosticCategory.PUBLISH, "UPLOAD_SERVICE_BUSY", mapOf(LogKeys.ARTIFACT_ID to draftId))
            return
        }

        val startUserId = authRepository.currentUserId
        if (startUserId.isEmpty()) {
            diagnosticLogger.error(DiagnosticCategory.PUBLISH, "UPLOAD_SERVICE_ABORT_UNAUTHENTICATED", mapOf(LogKeys.ARTIFACT_ID to draftId))
            stopSelf()
            return
        }

        _activeDraftId.value = draftId
        diagnosticLogger.info(DiagnosticCategory.PUBLISH, "UPLOAD_SERVICE_START", mapOf(LogKeys.ARTIFACT_ID to draftId))
        
        uploadJob = serviceScope.launch {
            // 0. Ownership & Session Monitoring
            launch {
                authRepository.currentUser.collect { user ->
                    if (user?.uid != startUserId) {
                        diagnosticLogger.info(DiagnosticCategory.PUBLISH, "UPLOAD_CANCELLED_BY_LOGOUT", mapOf(LogKeys.ARTIFACT_ID to draftId))
                        cancelUpload(draftId)
                    }
                }
            }

            // 1. Acquire Ownership (with 10 min timeout threshold)
            val timeoutThreshold = System.currentTimeMillis() - 10 * 60 * 1000L
            val acquisitionResult = withContext(Dispatchers.IO) {
                uploadTaskDao.get().tryAcquireOwnership(draftId, UploadOwner.SERVICE, timeoutThreshold)
            }

            if (acquisitionResult != AcquisitionResult.ACQUIRED) {
                diagnosticLogger.info(DiagnosticCategory.PUBLISH, "UPLOAD_SERVICE_OWNERSHIP_BLOCKED", mapOf(LogKeys.ARTIFACT_ID to draftId, "result" to acquisitionResult.name))
                stopSelf()
                return@launch
            }

            // 2. Start Foreground
            val notification = NotificationHelper.buildUploadProgressNotification(attributionContext, "Preparing...", 0)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(
                    NotificationHelper.UPLOAD_NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                )
            } else {
                startForeground(NotificationHelper.UPLOAD_NOTIFICATION_ID, notification)
            }

            try {
                // Phase 4: Explicit Ownership Verification before publishing Manager call
                val draft = draftRepository.getDraft(draftId).getOrNull()
                if (draft == null || draft.userId != startUserId) {
                    diagnosticLogger.error(
                        DiagnosticCategory.PUBLISH, 
                        "UPLOAD_SERVICE_OWNERSHIP_MISMATCH", 
                        mapOf(LogKeys.ARTIFACT_ID to draftId, "draftOwner" to (draft?.userId ?: "null"), "activeUser" to startUserId)
                    )
                    stopSelf()
                    return@launch
                }

                val title = draft.title ?: "Artifact"

                val publishResult = publishingManager.performPublish(
                    draftId = draftId,
                    expectedOwner = UploadOwner.SERVICE,
                    onProgress = { transferred, total, _ ->
                        val progress = (transferred * 100 / total).toInt()
                        NotificationHelper.updateUploadProgress(attributionContext, title, progress)
                    }
                )

                if (publishResult.isSuccess) {
                    diagnosticLogger.info(DiagnosticCategory.PUBLISH, "UPLOAD_SERVICE_SUCCESS", mapOf(LogKeys.ARTIFACT_ID to draftId))
                    NotificationHelper.showUploadSuccessNotification(attributionContext, title)
                    
                    // Optimization: Cancel redundant fallback worker
                    WorkManager.getInstance(attributionContext).cancelUniqueWork(WorkNames.forPublishing(draftId))
                } else {
                    val e = publishResult.exceptionOrNull() as? Exception ?: Exception("Upload failed")
                    diagnosticLogger.error(DiagnosticCategory.PUBLISH, "UPLOAD_SERVICE_FAILED", mapOf(LogKeys.ARTIFACT_ID to draftId), e)
                    handleFailure(draftId, e)
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                diagnosticLogger.error(DiagnosticCategory.PUBLISH, "UPLOAD_SERVICE_FATAL", mapOf(LogKeys.ARTIFACT_ID to draftId), e)
                handleFailure(draftId, e)
            } finally {
                withContext(Dispatchers.IO) {
                    uploadTaskDao.get().releaseOwnership(draftId)
                }
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
        }
    }

    private suspend fun handleFailure(draftId: String, e: Exception) {
        val isPermanent = publishingManager.isPermanentError(e)

        withContext(NonCancellable + Dispatchers.IO) {
            if (isPermanent) {
                draftRepository.updateUploadStatus(draftId, SyncStatus.Failed(e.message ?: "Permanent upload failure"))
                NotificationHelper.showUploadErrorNotification(this@UploadService, "Permanent failure")
            } else {
                val isNetworkError = publishingManager.isNetworkError(e)
                val nextStatus = if (isNetworkError) SyncStatus.WaitingForNetwork else SyncStatus.Queued
                draftRepository.updateUploadStatus(draftId, nextStatus)
            }
        }
    }

    private fun cancelUpload(draftId: String) {
        uploadJob?.cancel()
        serviceScope.launch(Dispatchers.IO) {
            uploadTaskDao.get().releaseOwnership(draftId)
            draftRepository.updateUploadStatus(draftId, SyncStatus.Queued)
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
        }
    }

    override fun onDestroy() {
        _isServiceRunning.value = false
        _activeDraftId.value = null
        serviceScope.cancel()
        super.onDestroy()
    }

    companion object {
        const val EXTRA_DRAFT_ID = "extra_draft_id"
        const val ACTION_CANCEL = "ACTION_CANCEL"

        private val _isServiceRunning = MutableStateFlow(false)
        val isServiceRunning: StateFlow<Boolean> = _isServiceRunning.asStateFlow()

        private val _activeDraftId = MutableStateFlow<String?>(null)
        val activeDraftId: StateFlow<String?> = _activeDraftId.asStateFlow()

        fun start(context: Context, draftId: String) {
            val intent = Intent(context, UploadService::class.java).apply {
                putExtra(EXTRA_DRAFT_ID, draftId)
            }
            ContextCompat.startForegroundService(context, intent)
        }
    }
}
