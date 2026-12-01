package com.saurabh.artifact.repository

import android.content.Context
import android.net.Uri
import android.util.Log
import androidx.core.net.toUri
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.functions.FirebaseFunctions
import com.google.firebase.storage.FirebaseStorage
import com.google.firebase.storage.StorageException
import com.google.firebase.storage.StorageMetadata
import com.google.firebase.storage.UploadTask
import com.saurabh.artifact.data.local.ArtifactDraftEntity
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.diagnostics.LogKeys
import com.saurabh.artifact.model.ArtifactConversationMetadata
import com.saurabh.artifact.model.ArtifactStatus
import com.saurabh.artifact.model.AuthorSnapshot
import com.saurabh.artifact.model.ModerationMetadata
import com.saurabh.artifact.model.ModerationStatus
import com.saurabh.artifact.model.ReactionVisibilityMode
import com.saurabh.artifact.model.TranscriptSegment
import com.saurabh.artifact.model.Visibility
import com.saurabh.artifact.security.SecurityArchitecture
import com.saurabh.artifact.util.NetworkUtils
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.launch
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import java.io.File
import java.io.FileOutputStream
import javax.inject.Inject
import javax.inject.Singleton
import kotlin.math.pow
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/**
 * Handles all active publishing and storage-related functionality.
 * This repository owns the lifecycle of an artifact from local draft to public document.
 */
@Singleton
class ArtifactPublishingRepository @Inject constructor(
    @param:ApplicationContext private val context: Context,
    private val firestore: FirebaseFirestore,
    private val storage: FirebaseStorage,
    private val functions: FirebaseFunctions,
    private val draftRepository: dagger.Lazy<DraftRepository>,
    private val storageManager: com.saurabh.artifact.util.StorageManager,
    private val diagnosticLogger: DiagnosticLogger,
    private val userSessionManager: com.saurabh.artifact.data.local.UserSessionManager
) {

    suspend fun uploadArtifactResumable(
        userId: String,
        draft: ArtifactDraftEntity,
        onProgress: suspend (Long, Long, Uri?) -> Unit = { _, _, _ -> }
    ): Result<String> = withContext(Dispatchers.IO) {
        val maxRetries = 3
        var currentRetry = 0
        
        // Phase 9: Session Invalidation for Format Migration (Encrypted -> Decrypted Upload)
        var workingDraft = draft
        if (workingDraft.uploadFormatVersion < CURRENT_UPLOAD_FORMAT_VERSION) {
            val hasActiveSession = workingDraft.uploadSessionUri != null || workingDraft.uploadedAudioUrl != null
            if (hasActiveSession) {
                diagnosticLogger.warn(
                    DiagnosticCategory.STORAGE,
                    "UPLOAD_SESSION_INVALIDATED",
                    mapOf(
                        LogKeys.DRAFT_ID to workingDraft.id,
                        "reason" to "Incompatible format (v${workingDraft.uploadFormatVersion} -> v$CURRENT_UPLOAD_FORMAT_VERSION)",
                        "previousSessionUriPresent" to (workingDraft.uploadSessionUri != null)
                    )
                )
                draftRepository.get().invalidateUploadSession(workingDraft.id, CURRENT_UPLOAD_FORMAT_VERSION).getOrThrow()
                // Refresh draft for the local scope to ensure we start from scratch
                workingDraft = draftRepository.get().getDraft(workingDraft.id).getOrThrow()
            } else {
                // No active session to clear, but mark version as migrated to prevent repeated DB hits
                draftRepository.get().invalidateUploadSession(workingDraft.id, CURRENT_UPLOAD_FORMAT_VERSION).getOrThrow()
                workingDraft = workingDraft.copy(uploadFormatVersion = CURRENT_UPLOAD_FORMAT_VERSION)
            }
        }

        var currentSessionUri = workingDraft.uploadSessionUri

        val originalFile = File(workingDraft.localAudioPath)
        if (!originalFile.exists()) return@withContext Result.failure(java.io.FileNotFoundException("File missing: ${workingDraft.localAudioPath}"))

        if (originalFile.length() == 0L) {
            return@withContext Result.failure(Exception("File is empty, aborting upload"))
        }

        // DECRYPTION: Create a unique temporary unencrypted file for upload
        // Defense-in-depth: Even if logical ownership fails, unique files prevent cross-process physical IO collision.
        val uniqueSuffix = java.util.UUID.randomUUID().toString().take(8)
        val tempFile = File(storageManager.tempUploadDirectory, "decrypted_${workingDraft.id}_$uniqueSuffix.m4a")
        
        var activeUploadTask: UploadTask? = null

        try {
            diagnosticLogger.debug(DiagnosticCategory.STORAGE, "DECRYPTION_FOR_UPLOAD_START", mapOf(LogKeys.DRAFT_ID to workingDraft.id))
            val inputStream = if (workingDraft.isEncrypted) {
                SecurityArchitecture.openDecryptingStream(context, originalFile)
            } else {
                originalFile.inputStream()
            }
            inputStream.use { input ->
                // Write to the unique temp file
                FileOutputStream(tempFile).use { output ->
                    input.copyTo(output)
                }
            }
            diagnosticLogger.debug(DiagnosticCategory.STORAGE, "DECRYPTION_FOR_UPLOAD_SUCCESS", mapOf(LogKeys.DRAFT_ID to workingDraft.id, "size" to tempFile.length()))

            val fileName = "artifacts/${workingDraft.id}.m4a"
            val fileRef = storage.reference.child(fileName)

            val metadata = StorageMetadata.Builder()
                .setCustomMetadata("draftId", workingDraft.id)
                .setCustomMetadata("checksum", workingDraft.checksum ?: "")
                .setContentType("audio/x-m4a")
                .build()

            while (currentRetry <= maxRetries) {
                diagnosticLogger.info(
                    DiagnosticCategory.STORAGE, 
                    "UPLOAD_ATTEMPT", 
                    mapOf(LogKeys.DRAFT_ID to workingDraft.id, "retry" to currentRetry, "hasSession" to (currentSessionUri != null))
                )

                try {
                    val uploadTask = if (currentSessionUri != null) {
                        fileRef.putFile(tempFile.toUri(), metadata, currentSessionUri.toUri())
                    } else {
                        fileRef.putFile(tempFile.toUri(), metadata)
                    }
                    activeUploadTask = uploadTask

                    val taskSnapshot = try {
                        uploadTask.addOnProgressListener { snapshot ->
                            launch {
                                onProgress(snapshot.bytesTransferred, snapshot.totalByteCount, snapshot.uploadSessionUri)
                            }
                        }.await()
                    } catch (e: StorageException) {
                        val httpCode = e.httpResultCode
                        val isTerminated = NetworkUtils.isServerTerminatedSession(e)
                        // Detect expired or server-terminated resumable session (404/410 or -13000 / terminated session message)
                        if (currentSessionUri != null && (httpCode == 404 || httpCode == 410 || isTerminated)) {
                            val logEvent = if (isTerminated) "UPLOAD_SESSION_TERMINATED" else "UPLOAD_SESSION_EXPIRED"
                            diagnosticLogger.warn(
                                DiagnosticCategory.STORAGE, 
                                logEvent, 
                                mapOf(
                                    LogKeys.DRAFT_ID to workingDraft.id, 
                                    "httpCode" to httpCode,
                                    "errorCode" to e.errorCode,
                                    "message" to (e.message ?: "")
                                )
                            )
                            // Clear session in DB and local state
                            draftRepository.get().updateUploadProgress(workingDraft.id, 0, workingDraft.totalBytes, null)
                            currentSessionUri = null
                            
                            // Throw transient error to trigger restart from scratch in next loop iteration
                            throw Exception("Resumable session expired or terminated by server, restarting upload")
                        } else {
                            throw e
                        }
                    }

                    return@withContext Result.success(taskSnapshot.storage.path)

                } catch (e: Exception) {
                    // Phase 8: Reliability - Ensure cancellation is never swallowed and active Firebase task is cleaned up
                    if (e is CancellationException) {
                        try {
                            if (activeUploadTask?.isInProgress == true) {
                                activeUploadTask?.cancel()
                            }
                        } catch (taskCancelEx: Exception) {
                            diagnosticLogger.warn(
                                DiagnosticCategory.STORAGE,
                                "UPLOAD_TASK_CANCEL_FAILED",
                                mapOf(LogKeys.DRAFT_ID to workingDraft.id),
                                taskCancelEx
                            )
                        }
                        throw e
                    }

                    val isSessionExpiredOrTerminated = e.message?.contains("Resumable session expired") == true ||
                            e.message?.contains("terminated by server") == true ||
                            (currentSessionUri != null && e is StorageException && NetworkUtils.isServerTerminatedSession(e))

                    if (currentSessionUri != null && e is StorageException && (e.httpResultCode == 404 || e.httpResultCode == 410 || NetworkUtils.isServerTerminatedSession(e))) {
                        diagnosticLogger.warn(
                            DiagnosticCategory.STORAGE, 
                            "UPLOAD_SESSION_INVALIDATED_OUTER", 
                            mapOf(LogKeys.DRAFT_ID to workingDraft.id, "httpCode" to e.httpResultCode, "errorCode" to e.errorCode)
                        )
                        draftRepository.get().updateUploadProgress(workingDraft.id, 0, workingDraft.totalBytes, null)
                        currentSessionUri = null
                    }
                    
                    if (!isTransientError(e) && !isSessionExpiredOrTerminated) {
                        diagnosticLogger.error(
                            DiagnosticCategory.STORAGE, 
                            "UPLOAD_FAILED_TERMINAL", 
                            mapOf(LogKeys.DRAFT_ID to workingDraft.id), 
                            e
                        )
                        return@withContext Result.failure(e)
                    } else {
                        currentRetry++
                        if (currentRetry > maxRetries) {
                            diagnosticLogger.error(
                                DiagnosticCategory.STORAGE, 
                                "UPLOAD_FAILED_MAX_RETRIES", 
                                mapOf(LogKeys.DRAFT_ID to workingDraft.id), 
                                e
                            )
                            return@withContext Result.failure(e)
                        } else {
                            val delayTime = (2.0.pow(currentRetry.toDouble()).toLong() * 1000L)
                            diagnosticLogger.warn(
                                DiagnosticCategory.STORAGE, 
                                "UPLOAD_RETRYING", 
                                mapOf(
                                    LogKeys.DRAFT_ID to workingDraft.id, 
                                    "retry" to currentRetry, 
                                    "delayMs" to delayTime,
                                    "reason" to (e.message ?: "Transient error")
                                )
                            )
                            // If session expired or terminated, restart quickly with fresh session
                            val effectiveDelay = if (isSessionExpiredOrTerminated) 500L else delayTime
                            delay(effectiveDelay.milliseconds)
                            // Continue to next attempt
                        }
                    }
                }
            }
            Result.failure(Exception("Upload failed after $maxRetries retries"))
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            diagnosticLogger.error(DiagnosticCategory.STORAGE, "DECRYPTION_FAILED_FOR_UPLOAD", mapOf(LogKeys.DRAFT_ID to workingDraft.id), e)
            Result.failure(e)
        } finally {
            try {
                if (activeUploadTask?.isInProgress == true) {
                    activeUploadTask?.cancel()
                }
            } catch (_: Exception) {}
            if (tempFile.exists()) {
                val deleted = tempFile.delete()
                diagnosticLogger.debug(DiagnosticCategory.STORAGE, "TEMP_FILE_CLEANUP", mapOf(LogKeys.DRAFT_ID to workingDraft.id, "success" to deleted))
            }
        }
    }

    /**
     * Determines if an error is transient (retriable) or terminal.
     */
    fun isTransientError(e: Throwable): Boolean {
        return NetworkUtils.isTransientError(e)
    }

    companion object {
        private const val CURRENT_UPLOAD_FORMAT_VERSION = 2
    }

    suspend fun reserveEpisode(draftId: String): Result<Long> = withContext(Dispatchers.IO) {
        return@withContext try {
            diagnosticLogger.debug(DiagnosticCategory.FIRESTORE, "RESERVE_EPISODE_CALLABLE_START", mapOf(LogKeys.DRAFT_ID to draftId))
            val data = mapOf("draftId" to draftId)
            val result = functions.getHttpsCallable("reserveEpisode").call(data).await()
            val resultMap = result.data as? Map<*, *>
            val episodeNumber = when (val raw = resultMap?.get("episodeNumber")) {
                is Number -> raw.toLong()
                is String -> raw.toLongOrNull()
                else -> null
            } ?: throw IllegalStateException("reserveEpisode response missing episodeNumber")

            val updateResult = draftRepository.get().updateEpisodeNumber(draftId, episodeNumber)
            if (updateResult.isFailure) {
                throw updateResult.exceptionOrNull() ?: IllegalStateException("Failed to update draft episodeNumber in Room")
            }

            diagnosticLogger.info(
                DiagnosticCategory.FIRESTORE,
                "RESERVE_EPISODE_CALLABLE_SUCCESS",
                mapOf(LogKeys.DRAFT_ID to draftId, "episodeNumber" to episodeNumber)
            )
            Result.success(episodeNumber)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "RESERVE_EPISODE_CALLABLE_FAILED", mapOf(LogKeys.DRAFT_ID to draftId), e)
            Result.failure(e)
        }
    }

    suspend fun preparePublish(draftId: String): Result<Unit> = withContext(Dispatchers.IO) {
        val draft = try {
            draftRepository.get().getDraft(draftId).getOrNull()
        } catch (_: Exception) {
            null
        }
        if (draft != null) {
            preparePublish(draft)
        } else {
            preparePublishInternal(draftId, null, emptyList(), null)
        }
    }

    suspend fun preparePublish(draft: ArtifactDraftEntity): Result<Unit> = withContext(Dispatchers.IO) {
        val effectiveDraftEmotions = if (draft.emotions.isNotEmpty()) {
            draft.emotions
        } else if (draft.emotion != null) {
            listOf(draft.emotion)
        } else {
            emptyList()
        }
        val emotionLabels = effectiveDraftEmotions.map { it.label }
        val title = draft.title ?: "Untitled Artifact"
        val transcriptDigest = com.saurabh.artifact.security.UploadGuard.computeTranscriptDigest(
            draft.frozenTranscriptJson?.toUnsecureString()
        ).takeIf { it.isNotBlank() }
        preparePublishInternal(draft.id, title, emotionLabels, transcriptDigest)
    }

    private suspend fun preparePublishInternal(
        draftId: String,
        title: String?,
        emotions: List<String>,
        transcriptDigest: String? = null
    ): Result<Unit> = withContext(Dispatchers.IO) {
        return@withContext try {
            diagnosticLogger.debug(DiagnosticCategory.FIRESTORE, "PREPARE_PUBLISH_CALLABLE_START", mapOf(LogKeys.DRAFT_ID to draftId))
            val data = mutableMapOf<String, Any>("draftId" to draftId)
            if (title != null) {
                data["title"] = title
            }
            if (emotions.isNotEmpty()) {
                data["emotions"] = emotions
                data["metadataDigest"] = com.saurabh.artifact.security.UploadGuard.computeMetadataDigest(title, emotions)
            }
            if (!transcriptDigest.isNullOrBlank()) {
                data["transcriptDigest"] = transcriptDigest
            }

            // Phase 3 Tier 3 P-256 Device Signature Integration — Fail-Closed Mandatory Signing
            val deviceSigner = com.saurabh.artifact.security.crypto.DeviceSigner()
            val uid = com.google.firebase.auth.FirebaseAuth.getInstance().currentUser?.uid ?: ""
            val currentSessionId = userSessionManager.localSessionId.firstOrNull() ?: ""
            val currentDeviceKeyId = userSessionManager.activeDeviceKeyId.firstOrNull() ?: "key_default"

            val timestamp = System.currentTimeMillis().toString()
            val nonce = java.util.UUID.randomUUID().toString()
            val payloadHash = com.saurabh.artifact.security.crypto.CanonicalJsonSerializer.computeDigest(data)

            val fields = com.saurabh.artifact.security.crypto.CanonicalTlvEncoder.Fields(
                uid = uid,
                activeSessionId = currentSessionId,
                deviceKeyId = currentDeviceKeyId,
                operationName = "PREPARE_PUBLISH",
                operationVersion = "v1",
                endpoint = "preparePublish",
                timestamp = timestamp,
                nonce = nonce,
                payloadHash = payloadHash
            )
            val tlvBytes = com.saurabh.artifact.security.crypto.CanonicalTlvEncoder.encode(fields)
            val sigBytes = deviceSigner.signCanonicalTlv(tlvBytes)
            val signatureBase64 = android.util.Base64.encodeToString(sigBytes, android.util.Base64.NO_WRAP)

            data["signature"] = signatureBase64
            data["signatureMetadata"] = hashMapOf(
                "deviceKeyId" to currentDeviceKeyId,
                "timestamp" to timestamp,
                "nonce" to nonce,
                "payloadHash" to payloadHash
            )

            val result = functions.getHttpsCallable("preparePublish").call(data).await()
            val rawData = result.data
            diagnosticLogger.info(
                DiagnosticCategory.FIRESTORE,
                "PREPARE_PUBLISH_RAW_RESPONSE",
                mapOf(
                    LogKeys.DRAFT_ID to draftId,
                    "rawData" to rawData.toString(),
                    "rawType" to (rawData?.javaClass?.name ?: "null")
                )
            )
            val resultMap = rawData as? Map<*, *>
            val episodeNumber = when (val raw = resultMap?.get("episodeNumber")) {
                is Number -> raw.toLong()
                is String -> raw.toLongOrNull()
                else -> null
            }

            if (episodeNumber == null || episodeNumber <= 0) {
                throw IllegalStateException("preparePublish response missing or invalid episodeNumber")
            }

            val updateResult = draftRepository.get().updateEpisodeNumber(draftId, episodeNumber)
            if (updateResult.isFailure) {
                throw updateResult.exceptionOrNull() ?: IllegalStateException("Failed to update draft episodeNumber in Room")
            }

            diagnosticLogger.info(
                DiagnosticCategory.FIRESTORE,
                "PREPARE_PUBLISH_CALLABLE_SUCCESS",
                mapOf(
                    LogKeys.DRAFT_ID to draftId,
                    "episodeNumber" to episodeNumber
                )
            )
            Result.success(Unit)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "PREPARE_PUBLISH_CALLABLE_FAILED", mapOf(LogKeys.DRAFT_ID to draftId), e)
            Result.failure(e)
        }
    }

    suspend fun finalizePublish(
        draft: ArtifactDraftEntity
    ): Result<String> = withContext(Dispatchers.IO) {
        return@withContext try {
            diagnosticLogger.debug(DiagnosticCategory.FIRESTORE, "FINALIZE_PUBLISH_CALLABLE_START", mapOf(LogKeys.DRAFT_ID to draft.id))
            val effectiveDraftEmotions = if (draft.emotions.isNotEmpty()) {
                draft.emotions
            } else if (draft.emotion != null) {
                listOf(draft.emotion)
            } else {
                emptyList()
            }
            val emotionLabels = effectiveDraftEmotions.map { it.label }
            val primaryLabel = emotionLabels.firstOrNull() ?: draft.emotion?.label ?: "Untitled"

            val payload = mutableMapOf<String, Any>(
                "draftId" to draft.id,
                "title" to (draft.title ?: "Untitled Artifact"),
                "description" to (draft.description ?: ""),
                "emotion" to primaryLabel,
                "emotions" to emotionLabels,
                "durationMs" to draft.durationMs,
                "amplitudeData" to draft.amplitudeData,
                "primaryStyle" to (draft.primaryStyle?.name ?: "REFLECTIVE"),
                "reactionVisibility" to (draft.reactionVisibility?.name ?: ReactionVisibilityMode.APPROXIMATE.name),
                "isPublic" to draft.isPublic
            )

            // Phase 3 Tier 3 P-256 Device Signature Integration — Fail-Closed Mandatory Signing
            val deviceSigner = com.saurabh.artifact.security.crypto.DeviceSigner()
            val uid = com.google.firebase.auth.FirebaseAuth.getInstance().currentUser?.uid ?: ""
            val currentSessionId = userSessionManager.localSessionId.firstOrNull() ?: ""
            val currentDeviceKeyId = userSessionManager.activeDeviceKeyId.firstOrNull() ?: "key_default"

            val timestamp = System.currentTimeMillis().toString()
            val nonce = java.util.UUID.randomUUID().toString()
            val payloadHash = com.saurabh.artifact.security.crypto.CanonicalJsonSerializer.computeDigest(payload)

            val fields = com.saurabh.artifact.security.crypto.CanonicalTlvEncoder.Fields(
                uid = uid,
                activeSessionId = currentSessionId,
                deviceKeyId = currentDeviceKeyId,
                operationName = "FINALIZE_PUBLISH",
                operationVersion = "v1",
                endpoint = "finalizePublish",
                timestamp = timestamp,
                nonce = nonce,
                payloadHash = payloadHash
            )
            val tlvBytes = com.saurabh.artifact.security.crypto.CanonicalTlvEncoder.encode(fields)
            val sigBytes = deviceSigner.signCanonicalTlv(tlvBytes)
            val signatureBase64 = android.util.Base64.encodeToString(sigBytes, android.util.Base64.NO_WRAP)

            payload["signature"] = signatureBase64
            payload["signatureMetadata"] = hashMapOf(
                "deviceKeyId" to currentDeviceKeyId,
                "timestamp" to timestamp,
                "nonce" to nonce,
                "payloadHash" to payloadHash
            )

            functions.getHttpsCallable("finalizePublish").call(payload).await()
            diagnosticLogger.info(DiagnosticCategory.FIRESTORE, "FINALIZE_PUBLISH_CALLABLE_SUCCESS", mapOf(LogKeys.DRAFT_ID to draft.id))
            Result.success(draft.id)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "FINALIZE_PUBLISH_CALLABLE_FAILED", mapOf(LogKeys.DRAFT_ID to draft.id), e)
            Result.failure(e)
        }
    }

    suspend fun finalizeArtifactDocument(
        artifactId: String,
        audioUrl: String,
        status: ArtifactStatus,
        isPublic: Boolean,
        transcriptUrl: String? = null
    ): Result<Unit> = withContext(Dispatchers.IO) {
        return@withContext try {
            val updates = mutableMapOf<String, Any>(
                "audioUrl" to audioUrl,
                "status" to status.name,
                "isDraft" to (status == ArtifactStatus.DRAFT || status == ArtifactStatus.PENDING_UPLOAD),
                "isPublic" to isPublic,
                "visibility" to if (isPublic) Visibility.PUBLIC.name else Visibility.PRIVATE.name
            )
            transcriptUrl?.let { updates["transcriptUrl"] = it }

            firestore.collection("artifacts").document(artifactId)
                .update(updates).await()
            Log.e("PHASE26_VERIFY", "FINALIZE SUCCESS for $artifactId")
            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "ARTIFACT_DOCUMENT_FINALIZE_FAILED", mapOf(LogKeys.ARTIFACT_ID to artifactId), e)
            Result.failure(e)
        }
    }
}
