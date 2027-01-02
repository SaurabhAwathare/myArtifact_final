package com.saurabh.artifact.repository

import android.content.Context
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.Query
import com.saurabh.artifact.data.local.IgnoredUserDao
import com.saurabh.artifact.data.remote.model.CommentDto
import com.saurabh.artifact.data.remote.model.CommentIntentDto
import com.saurabh.artifact.data.remote.model.CommentPayload
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.diagnostics.LogKeys
import com.saurabh.artifact.model.AppError
import com.saurabh.artifact.model.Comment
import com.saurabh.artifact.model.CommentStatus
import com.saurabh.artifact.model.toDomain
import com.saurabh.artifact.model.toDto
import com.saurabh.artifact.util.CommentConstants
import dagger.Lazy
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class FirestoreCommentRepository @Inject constructor(
    @param:ApplicationContext private val context: Context,
    private val firestore: FirebaseFirestore,
    private val ignoredUserDao: Lazy<IgnoredUserDao>,
    private val authRepository: AuthRepository,
    private val diagnosticLogger: DiagnosticLogger
) : CommentRepository {

    private val json = Json { ignoreUnknownKeys = true }
    private val activeIntentListeners = ConcurrentHashMap<String, ListenerRegistration>()
    private val repositoryScope = CoroutineScope(Dispatchers.IO)

    override suspend fun getComments(
        artifactId: String,
        limit: Int,
        lastVisible: DocumentSnapshot?
    ): Result<PaginatedComments> = withContext(Dispatchers.IO) {
        try {
            var query = firestore.collection(CommentConstants.getCommentsCollectionPath(artifactId))
                .whereIn("status", listOf(CommentStatus.ACTIVE.name, CommentStatus.MODERATED.name))
                .orderBy("createdAt", Query.Direction.DESCENDING)
                .limit(limit.toLong())

            lastVisible?.let {
                query = query.startAfter(it)
            }

            val snapshot = query.get().await()
            val currentUserId = authRepository.currentUserId
            val ignoredIds = if (currentUserId.isNotEmpty()) {
                ignoredUserDao.get().getAllIgnoredUserIds(currentUserId).toSet()
            } else emptySet()
            
            val comments = snapshot.documents.mapNotNull { doc ->
                val commentDto = doc.toObject(CommentDto::class.java)
                val authorAnonId = commentDto?.author?.anonymousId?.ifBlank { null }
                    ?: commentDto?.authorAnonymousId?.ifBlank { null }
                    ?: doc.getString("authorAnonymousId")
                
                // R068 FIX: Filter by persona ID consistently
                if (authorAnonId != null && ignoredIds.contains(authorAnonId)) return@mapNotNull null
                
                commentDto?.copy(id = doc.id)?.toDomain()
            }

            val nextLastVisible = if (snapshot.documents.size < limit) {
                null
            } else {
                snapshot.documents.lastOrNull()
            }

            Result.success(PaginatedComments(comments, nextLastVisible))
        } catch (e: Exception) {
            diagnosticLogger.error(
                DiagnosticCategory.FIRESTORE,
                "COMMENT_FETCH_FAILED",
                mapOf("artifactId" to artifactId),
                e
            )
            Result.failure(AppError.from(e))
        }
    }

    override suspend fun createComment(comment: Comment): Result<Comment> = withContext(Dispatchers.IO) {
        val currentUserId = authRepository.currentUserId
        if (currentUserId.isEmpty()) return@withContext Result.failure(AppError.Unauthenticated())

        try {
            diagnosticLogger.info(
                DiagnosticCategory.COMMENT, 
                "COMMENT_INTENT_SUBMIT_STARTED", 
                mapOf(LogKeys.ARTIFACT_ID to comment.artifactId)
            )
            
            val intentRef = firestore.collection("users").document(currentUserId)
                .collection("private").document("intents")
                .collection("comments").document(if (comment.id.isNotEmpty()) comment.id else UUID.randomUUID().toString())

            val dto = CommentIntentDto.fromDomain(comment)

            intentRef.set(dto).await()
            
            diagnosticLogger.info(
                DiagnosticCategory.COMMENT, 
                "COMMENT_INTENT_SUBMIT_SUCCESS", 
                mapOf(LogKeys.ARTIFACT_ID to comment.artifactId, "commentId" to intentRef.id)
            )
            
            Result.success(comment.copy(id = intentRef.id))
        } catch (e: Exception) {
            diagnosticLogger.error(
                DiagnosticCategory.COMMENT,
                "COMMENT_INTENT_SUBMIT_FAILED",
                mapOf(LogKeys.ARTIFACT_ID to comment.artifactId),
                e
            )
            Result.failure(AppError.from(e))
        }
    }

    override suspend fun enqueueComment(comment: Comment): Result<Unit> = withContext(Dispatchers.IO) {
        val currentUserId = authRepository.currentUserId
        if (currentUserId.isEmpty()) return@withContext Result.failure(AppError.Unauthenticated())

        try {
            val intentRef = firestore.collection("users").document(currentUserId)
                .collection("private").document("intents")
                .collection("comments").document(comment.id)

            val intentData = hashMapOf<String, Any?>(
                "artifactId" to comment.artifactId,
                "text" to comment.text,
                "authorAnonymousId" to comment.author.anonymousId,
                "author" to mapOf(
                    "anonymousId" to comment.author.anonymousId,
                    "name" to comment.author.name
                ),
                "identityVersion" to comment.identityVersion,
                "identityPropagationVersion" to comment.identityPropagationVersion,
                "status" to "PENDING"
            )

            intentRef.set(intentData).await()
            observeIntentStatus(currentUserId, comment.id, comment.artifactId)
            
            diagnosticLogger.info(
                DiagnosticCategory.COMMENT, 
                "COMMENT_INTENT_CREATED_DIRECT", 
                mapOf(LogKeys.ARTIFACT_ID to comment.artifactId, "commentId" to comment.id)
            )
            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(
                DiagnosticCategory.COMMENT,
                "COMMENT_SUBMIT_FAILED",
                mapOf(LogKeys.ARTIFACT_ID to comment.artifactId),
                e
            )
            Result.failure(AppError.from(e))
        }
    }

    override suspend fun deleteComment(
        artifactId: String,
        commentId: String
    ): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val docRef = firestore.collection(CommentConstants.getCommentsCollectionPath(artifactId))
                .document(commentId)

            // Soft delete by updating status
            docRef.update("status", CommentStatus.DELETED.name).await()
            
            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(
                DiagnosticCategory.FIRESTORE,
                "COMMENT_DELETE_FAILED",
                mapOf("artifactId" to artifactId, "commentId" to commentId),
                e
            )
            Result.failure(AppError.from(e))
        }
    }

    override suspend fun observeIntentStatus(userId: String, commentId: String, artifactId: String) {
        if (userId.isEmpty() || commentId.isEmpty()) return
        
        if (activeIntentListeners.containsKey(commentId)) return

        val currentAuthUid = authRepository.currentUserId
        if (currentAuthUid != userId) return

        val docRef = firestore.collection("users").document(userId)
            .collection("private").document("intents")
            .collection("comments").document(commentId)

        val listenerRegistration = docRef.addSnapshotListener { snapshot, error ->
            if (error != null) {
                diagnosticLogger.warn(
                    DiagnosticCategory.COMMENT,
                    "COMMENT_INTENT_LISTEN_ERROR",
                    mapOf("commentId" to commentId, "error" to (error.message ?: ""))
                )
                return@addSnapshotListener
            }

            if (snapshot == null || !snapshot.exists()) {
                diagnosticLogger.warn(
                    DiagnosticCategory.COMMENT,
                    "COMMENT_INTENT_DOC_MISSING",
                    mapOf("commentId" to commentId)
                )
                return@addSnapshotListener
            }

            val status = snapshot.getString("status") ?: "PENDING"
            
            repositoryScope.launch {
                handleIntentSnapshotUpdate(userId, commentId, artifactId, status, snapshot)
            }
        }

        activeIntentListeners[commentId] = listenerRegistration
    }

    private suspend fun handleIntentSnapshotUpdate(
        userId: String,
        commentId: String,
        artifactId: String,
        status: String,
        snapshot: DocumentSnapshot
    ) {
        if (authRepository.currentUserId != userId) {
            stopIntentObservation(commentId)
            return
        }

        when (status) {
            "PROCESSED", "REJECTED_NOT_FOUND", "REJECTED_UNAUTHORIZED", "REJECTED_INVALID" -> {
                stopIntentObservation(commentId)
            }
        }
    }

    override suspend fun requestCommentRetry(userId: String, commentId: String): Result<Unit> = withContext(Dispatchers.IO) {
        Result.success(Unit)
    }

    override suspend fun recoverEligibleDeadLetters(userId: String): Result<Int> = withContext(Dispatchers.IO) {
        Result.success(0)
    }

    override suspend fun syncPendingCommentIntents(userId: String) = withContext(Dispatchers.IO) {
        // Obsolete queue sync - no-op for direct online requests
    }

    override fun stopIntentObservation(commentId: String) {
        activeIntentListeners.remove(commentId)?.remove()
    }

    override fun stopAllIntentObservations() {
        val iterator = activeIntentListeners.entries.iterator()
        while (iterator.hasNext()) {
            val entry = iterator.next()
            entry.value.remove()
            iterator.remove()
        }
    }

    companion object {
        fun calculateClientRetryTimestamp(
            rateLimitResetAt: Long?,
            oldClientRetry: Long?,
            lastConsumed: Long?,
            localNowMs: Long = System.currentTimeMillis()
        ): Long {
            val prevMax = maxOf(oldClientRetry ?: 0L, lastConsumed ?: 0L)
            val candidate = maxOf(localNowMs, prevMax + 1L)
            return if (rateLimitResetAt != null && rateLimitResetAt > prevMax && candidate > rateLimitResetAt) {
                rateLimitResetAt
            } else {
                candidate
            }
        }
    }
}
