package com.saurabh.artifact.repository

import android.content.Context
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.SetOptions
import com.saurabh.artifact.data.local.UserConsumedPromptDao
import com.saurabh.artifact.data.local.UserConsumedPromptEntity
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.diagnostics.LogKeys
import com.saurabh.artifact.worker.PromptSyncWorker
import dagger.Lazy
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import java.util.concurrent.ConcurrentHashMap
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class PromptSyncRepository @Inject constructor(
    @param:ApplicationContext private val context: Context,
    private val firestore: Lazy<FirebaseFirestore>,
    private val userConsumedPromptDao: Lazy<UserConsumedPromptDao>,
    private val diagnosticLogger: DiagnosticLogger
) {
    private val hydrationMap = ConcurrentHashMap<String, PromptHydrationState>()

    suspend fun ensureHydrated(userId: String, forceRefresh: Boolean = false): PromptHydrationState = withContext(Dispatchers.IO) {
        if (userId.isBlank()) {
            return@withContext PromptHydrationState.Hydrated(userId, 0, isEmptyDocument = true)
        }

        val cached = hydrationMap[userId]
        if (!forceRefresh && cached is PromptHydrationState.Hydrated) {
            return@withContext cached
        }

        try {
            diagnosticLogger.info(DiagnosticCategory.SYNC, "PROMPT_HYDRATION_START", mapOf(LogKeys.USER_ID to userId))
            val snapshot = firestore.get().collection("users")
                .document(userId)
                .collection("private")
                .document("consumed_prompts")
                .collection("prompts")
                .get()
                .await()

            var count = 0
            for (doc in snapshot.documents) {
                val promptId = doc.id
                val consumedAt = doc.getLong("consumedAt") ?: System.currentTimeMillis()

                userConsumedPromptDao.get().markConsumed(
                    UserConsumedPromptEntity(
                        userId = userId,
                        promptId = promptId,
                        consumedAt = consumedAt,
                        syncState = "SYNCED",
                        lastSyncSuccess = System.currentTimeMillis()
                    )
                )
                count++
            }

            val resultState = PromptHydrationState.Hydrated(userId, count, isEmptyDocument = snapshot.isEmpty)
            hydrationMap[userId] = resultState
            diagnosticLogger.info(
                DiagnosticCategory.SYNC,
                "PROMPT_HYDRATION_SUCCESS",
                mapOf(LogKeys.USER_ID to userId, "count" to count, "isEmpty" to snapshot.isEmpty)
            )
            resultState
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.SYNC, "PROMPT_HYDRATION_FAILED", mapOf(LogKeys.USER_ID to userId), e)
            val fallback = cached ?: PromptHydrationState.Hydrated(userId, 0, isEmptyDocument = false)
            fallback
        }
    }

    suspend fun uploadPendingConsumptions(userId: String): Result<Unit> = withContext(Dispatchers.IO) {
        if (userId.isBlank()) return@withContext Result.success(Unit)
        val firebaseUser = FirebaseAuth.getInstance().currentUser
        if (firebaseUser == null || firebaseUser.uid != userId) {
            diagnosticLogger.error(
                DiagnosticCategory.SYNC,
                "PROMPT_SYNC_UNAUTHENTICATED",
                mapOf(LogKeys.USER_ID to userId, "activeUser" to (firebaseUser?.uid ?: "null"))
            )
            return@withContext Result.failure(IllegalStateException("User unauthenticated or UID mismatch"))
        }

        try {
            val pendingList = userConsumedPromptDao.get().getPendingConsumedPrompts(userId)
            if (pendingList.isEmpty()) {
                return@withContext Result.success(Unit)
            }

            diagnosticLogger.info(
                DiagnosticCategory.SYNC,
                "PROMPT_SYNC_UPLOAD_START",
                mapOf(LogKeys.USER_ID to userId, "pendingCount" to pendingList.size)
            )

            for (entity in pendingList) {
                val payload = mapOf(
                    "promptId" to entity.promptId,
                    "consumedAt" to entity.consumedAt,
                    "schemaVersion" to 1
                )

                firestore.get().collection("users")
                    .document(userId)
                    .collection("private")
                    .document("consumed_prompts")
                    .collection("prompts")
                    .document(entity.promptId)
                    .set(payload, SetOptions.merge())
                    .await()

                val now = System.currentTimeMillis()
                userConsumedPromptDao.get().updateSyncState(
                    userId = userId,
                    promptId = entity.promptId,
                    syncState = "SYNCED",
                    lastSyncSuccess = now
                )
            }

            diagnosticLogger.info(
                DiagnosticCategory.SYNC,
                "PROMPT_SYNC_UPLOAD_SUCCESS",
                mapOf(LogKeys.USER_ID to userId, "uploadedCount" to pendingList.size)
            )
            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.SYNC, "PROMPT_SYNC_UPLOAD_FAILED", mapOf(LogKeys.USER_ID to userId), e)
            Result.failure(e)
        }
    }

    fun schedulePromptSync(userId: String) {
        if (userId.isNotBlank()) {
            PromptSyncWorker.schedule(context, userId)
        }
    }

    fun getHydrationState(userId: String): PromptHydrationState {
        return hydrationMap[userId] ?: PromptHydrationState.Hydrated(userId, 0, isEmptyDocument = false)
    }

    suspend fun isHydrationEstablished(userId: String): Boolean {
        val state = ensureHydrated(userId)
        return state is PromptHydrationState.Hydrated
    }

    fun resetHydrationState(userId: String? = null) {
        if (userId != null) {
            hydrationMap.remove(userId)
        } else {
            hydrationMap.clear()
        }
    }
}
