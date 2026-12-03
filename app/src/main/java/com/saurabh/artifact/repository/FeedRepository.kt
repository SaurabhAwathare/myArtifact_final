package com.saurabh.artifact.repository

import android.util.Log
import androidx.annotation.VisibleForTesting
import com.google.firebase.Timestamp
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.Filter
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.Query
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.model.*
import com.saurabh.artifact.service.RecommendationService
import com.saurabh.artifact.util.EmotionCategoryMapper
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import javax.inject.Inject
import javax.inject.Singleton

data class PaginatedArtifacts(
    val artifacts: List<Artifact>,
    val lastVisible: DocumentSnapshot?,
)

@Singleton
class FeedRepository @Inject constructor(
    private val firestore: FirebaseFirestore,
    private val artifactRepository: ArtifactRepository,
    private val recommendationService: RecommendationService,
    private val visibilityFilter: com.saurabh.artifact.domain.ArtifactVisibilityFilter,
    private val safetyPolicy: com.saurabh.artifact.domain.SafetyPolicy,
    private val diagnosticLogger: DiagnosticLogger
) {

    private companion object {
        /**
         * The maximum number of followed users to scan for the Resonating Feed.
         * Bounded optimization to prevent O(N) query growth while preserving meaningful connection.
         */
        const val MAX_RESONANCE_SCAN = 50

        /**
         * Default timeout in milliseconds for remote Firestore operations in feed fetching.
         * Capped at 5 seconds to prevent Home Feed from hanging indefinitely on skeleton placeholders.
         */
        const val DEFAULT_REMOTE_FETCH_TIMEOUT_MS = 5000L
    }

    suspend fun getResonatingArtifacts(
        userId: String, 
        limit: Int = 20,
        lastVisible: DocumentSnapshot? = null,
        emotion: String? = null,
        timeoutMs: Long = DEFAULT_REMOTE_FETCH_TIMEOUT_MS
    ): Result<PaginatedArtifacts> = withContext(Dispatchers.IO) {
        return@withContext try {
            val relatedEmotions = if (!emotion.isNullOrEmpty() && emotion != "All") {
                com.saurabh.artifact.util.EmotionCategoryMapper.getRelatedEmotions(emotion)
            } else null

            val remoteResult = withTimeoutOrNull(timeoutMs) {
                // Phase 3: Bounded Discovery
                // Fetch only the 50 most recent follows to keep query count stable
                val resonatedUserIds: List<String> = try {
                    firestore.collection("users")
                        .document(userId)
                        .collection("resonance_out")
                        .orderBy("createdAt", Query.Direction.DESCENDING)
                        .limit(MAX_RESONANCE_SCAN.toLong())
                        .get()
                        .await()
                        .documents
                        .map { it.id }
                } catch (e: Exception) {
                    if (e is com.google.firebase.firestore.FirebaseFirestoreException && e.code == com.google.firebase.firestore.FirebaseFirestoreException.Code.PERMISSION_DENIED) {
                        val currentUser = com.google.firebase.auth.FirebaseAuth.getInstance().currentUser
                        if (currentUser != null) {
                            runCatching { currentUser.getIdToken(true).await() }
                        }
                        runCatching {
                            firestore.collection("users")
                                .document(userId)
                                .collection("resonance_out")
                                .orderBy("createdAt", Query.Direction.DESCENDING)
                                .limit(MAX_RESONANCE_SCAN.toLong())
                                .get()
                                .await()
                                .documents
                                .map { it.id }
                        }.getOrDefault(emptyList())
                    } else {
                        emptyList()
                    }
                }

                if (resonatedUserIds.isEmpty()) return@withTimeoutOrNull PaginatedArtifacts(emptyList(), null)

                val suppressedIds = visibilityFilter.getSuppressedIdsSnapshot(userId)
                val ignoredUserIds = visibilityFilter.getIgnoredUserIdsSnapshot(userId)

                val chunks = resonatedUserIds.chunked(10)
                val allArtifacts = mutableListOf<Artifact>()
                var lastDocInBatch: DocumentSnapshot? = null

                for (chunk in chunks) {
                    var query = firestore.collection("artifacts")
                        .whereIn("userId", chunk)
                        .whereEqualTo("isPublic", true)
                        .whereEqualTo("status", ArtifactStatus.ACTIVE.name)
                        .orderBy("createdAt", Query.Direction.DESCENDING)
                        .limit(limit.toLong())
                    
                    lastVisible?.let {
                        query = query.startAfter(it)
                    }

                    val snapshot = query.get().await()
                    
                    val mappedChunk = snapshot.documents.mapNotNull { doc ->
                        val artifact = doc.toObject(Artifact::class.java)?.copy(id = doc.id)
                        if ((artifact == null) || artifact.audioUrl.isEmpty()) return@mapNotNull null
                        
                        // Filter by emotion locally if requested (Firestore limit: only one whereIn per query)
                        if (relatedEmotions != null) {
                            val matchesEmotion = artifact.effectiveEmotions.any { itemEmo ->
                                relatedEmotions.any { rel -> rel.equals(itemEmo, ignoreCase = true) }
                            }
                            if (!matchesEmotion) return@mapNotNull null
                        }

                        val reportCount = doc.getLong("reportCount") ?: 0L
                        val safetyConcernCount = doc.getLong("safetyConcernCount") ?: 0L
                        
                        val artifactSnapshot = artifact.copy(
                            reportCount = reportCount,
                            safetyConcernCount = safetyConcernCount,
                            reporterIds = emptyList() // Deprecated
                        )

                        val isEligible = safetyPolicy.isEligibleForDiscovery(
                            artifact = artifactSnapshot,
                            currentUserId = userId,
                            isSuppressedByUser = suppressedIds.contains(doc.id),
                            ignoredUserIds = ignoredUserIds
                        )
                        
                        if (isEligible) {
                            artifactSnapshot
                        } else {
                            null
                        }
                    }
                    allArtifacts.addAll(mappedChunk)
                    
                    if (snapshot.documents.isNotEmpty()) {
                        val currentLast = snapshot.documents.last()
                        if (lastDocInBatch == null || (currentLast.getTimestamp("createdAt") ?: Timestamp.now()) < (lastDocInBatch.getTimestamp("createdAt") ?: Timestamp.now())) {
                            lastDocInBatch = currentLast
                        }
                    }
                }
                
                val sorted = allArtifacts.asSequence().sortedByDescending { it.createdAt }.take(limit).toList()
                PaginatedArtifacts(sorted, lastDocInBatch)
            }

            if (remoteResult != null) {
                Result.success(remoteResult)
            } else {
                diagnosticLogger.warn(DiagnosticCategory.FEED, "FEED_RESONATING_FETCH_TIMED_OUT", mapOf("userId" to userId))
                Result.success(PaginatedArtifacts(emptyList(), lastVisible))
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.FEED, "FEED_RESONATING_FETCH_FAILED", throwable = e)
            Result.failure(AppError.from(e))
        }
    }

    private data class DiscoveryBufferKey(
        val userId: String?,
        val emotion: String?
    )

    private class DiscoveryCandidateBuffer {
        var key: DiscoveryBufferKey? = null
        val remainingCandidates = mutableListOf<Artifact>()
        var lastFirestoreSnapshotDoc: DocumentSnapshot? = null

        fun clear() {
            key = null
            remainingCandidates.clear()
            lastFirestoreSnapshotDoc = null
        }
    }

    private val discoveryBuffer = DiscoveryCandidateBuffer()
    private val discoveryBufferLock = Any()

    fun clearDiscoveryBuffer() {
        synchronized(discoveryBufferLock) {
            discoveryBuffer.clear()
        }
    }

    private suspend fun performRoomFallbackOrEmpty(
        userId: String?,
        emotion: String?,
        currentKey: DiscoveryBufferKey,
        limit: Int,
        fallbackCursorDoc: DocumentSnapshot?
    ): Pair<List<Artifact>, DocumentSnapshot?> {
        val cachedArtifacts = artifactRepository.getRecentCachedArtifacts(
            currentUserId = userId ?: "",
            emotion = emotion,
            limit = 50
        )
        val fallbackSuppressedIds = userId?.let { visibilityFilter.getSuppressedIdsSnapshot(it) } ?: emptySet()
        val fallbackIgnoredUserIds = userId?.let { visibilityFilter.getIgnoredUserIdsSnapshot(it) } ?: emptySet()

        val eligibleCached = cachedArtifacts.filter { artifact ->
            safetyPolicy.isEligibleForDiscovery(
                artifact = artifact,
                currentUserId = userId,
                isSuppressedByUser = fallbackSuppressedIds.contains(artifact.id),
                ignoredUserIds = fallbackIgnoredUserIds
            )
        }

        return if (eligibleCached.isNotEmpty()) {
            val ranked = recommendationService.rank(eligibleCached, userId)
            val candidatesToEmit: List<Artifact>
            synchronized(discoveryBufferLock) {
                discoveryBuffer.key = currentKey
                discoveryBuffer.remainingCandidates.clear()
                discoveryBuffer.remainingCandidates.addAll(ranked)
                discoveryBuffer.lastFirestoreSnapshotDoc = null

                val count = minOf(limit, discoveryBuffer.remainingCandidates.size)
                candidatesToEmit = discoveryBuffer.remainingCandidates.take(count)
                repeat(count) { discoveryBuffer.remainingCandidates.removeAt(0) }
            }
            candidatesToEmit to null
        } else {
            synchronized(discoveryBufferLock) {
                discoveryBuffer.key = currentKey
                discoveryBuffer.remainingCandidates.clear()
                discoveryBuffer.lastFirestoreSnapshotDoc = fallbackCursorDoc
            }
            emptyList<Artifact>() to fallbackCursorDoc
        }
    }

    /**
     * Fetches discovery candidates based on emotional compatibility with pagination.
     * Integrated with RecommendationService for ranking and diversity.
     */
    suspend fun getDiscoveryCandidates(
        userId: String? = null,
        limit: Int = 20,
        lastVisible: DocumentSnapshot? = null,
        emotion: String? = null,
        timeoutMs: Long = DEFAULT_REMOTE_FETCH_TIMEOUT_MS
    ): Result<PaginatedArtifacts> = withContext(Dispatchers.IO) {
        return@withContext try {
            val currentKey = DiscoveryBufferKey(userId, emotion)

            var candidatesToEmit: List<Artifact> = emptyList()
            var firestoreCursorToReturn: DocumentSnapshot? = null
            var needFirestoreFetch = false

            val suppressedIds = userId?.let { visibilityFilter.getSuppressedIdsSnapshot(it) } ?: emptySet()
            val ignoredUserIds = userId?.let { visibilityFilter.getIgnoredUserIdsSnapshot(it) } ?: emptySet()

            synchronized(discoveryBufferLock) {
                if (discoveryBuffer.key != currentKey) {
                    discoveryBuffer.clear()
                    discoveryBuffer.key = currentKey
                    needFirestoreFetch = true
                } else if (lastVisible == null && discoveryBuffer.lastFirestoreSnapshotDoc != null) {
                    discoveryBuffer.clear()
                    discoveryBuffer.key = currentKey
                    needFirestoreFetch = true
                } else if (discoveryBuffer.remainingCandidates.isEmpty()) {
                    needFirestoreFetch = true
                } else if (lastVisible != null && discoveryBuffer.lastFirestoreSnapshotDoc != null && lastVisible != discoveryBuffer.lastFirestoreSnapshotDoc) {
                    discoveryBuffer.clear()
                    discoveryBuffer.key = currentKey
                    needFirestoreFetch = true
                } else {
                    // Filter remaining candidates against latest suppression IDs and safety policy
                    discoveryBuffer.remainingCandidates.removeAll { candidate ->
                        !safetyPolicy.isEligibleForDiscovery(
                            artifact = candidate,
                            currentUserId = userId,
                            isSuppressedByUser = suppressedIds.contains(candidate.id),
                            ignoredUserIds = ignoredUserIds
                        )
                    }

                    if (discoveryBuffer.remainingCandidates.isEmpty()) {
                        needFirestoreFetch = true
                    } else {
                        val count = minOf(limit, discoveryBuffer.remainingCandidates.size)
                        candidatesToEmit = discoveryBuffer.remainingCandidates.take(count)
                        repeat(count) { discoveryBuffer.remainingCandidates.removeAt(0) }
                        firestoreCursorToReturn = discoveryBuffer.lastFirestoreSnapshotDoc
                    }
                }
            }

            if (needFirestoreFetch) {
                val remoteFetchResult = withTimeoutOrNull(timeoutMs) {
                    val poolSize = 50 // Fetch a larger pool for better ranking variety
                    val relatedEmotions = if (!emotion.isNullOrEmpty() && emotion != "All") {
                        EmotionCategoryMapper.getRelatedEmotions(emotion)
                    } else null

                    var query = firestore.collection("artifacts")
                        .whereEqualTo("isPublic", true)
                        .whereEqualTo("status", ArtifactStatus.ACTIVE.name)

                    if (relatedEmotions != null) {
                        query = query.where(
                            Filter.or(
                                Filter.inArray("emotion", relatedEmotions),
                                Filter.arrayContainsAny("emotions", relatedEmotions)
                            )
                        )
                    }

                    query = query.orderBy("createdAt", Query.Direction.DESCENDING)
                        .limit(poolSize.toLong())

                    if (lastVisible != null) {
                        query = query.startAfter(lastVisible)
                    }

                    val snapshot = try {
                        query.get().await()
                    } catch (e: com.google.firebase.firestore.FirebaseFirestoreException) {
                        if (e.code == com.google.firebase.firestore.FirebaseFirestoreException.Code.PERMISSION_DENIED) {
                            val currentUser = com.google.firebase.auth.FirebaseAuth.getInstance().currentUser
                            if (currentUser != null) {
                                runCatching { currentUser.getIdToken(true).await() }
                            }
                            query.get().await()
                        } else {
                            throw e
                        }
                    }

                    val rawArtifacts = snapshot.documents.mapNotNull { doc ->
                        val docStatusStr = doc.getString("status") ?: ""
                        val artifactObj = doc.toObject(Artifact::class.java)
                        val statusMapped = if (docStatusStr.equals("ACTIVE", ignoreCase = true)) ArtifactStatus.ACTIVE else artifactObj?.status ?: ArtifactStatus.DRAFT
                        val artifact = artifactObj?.copy(id = doc.id, status = statusMapped)
                        if ((artifact == null) || artifact.audioUrl.isEmpty()) return@mapNotNull null

                        // 2. Safety Invariant Check
                        val reportCount = doc.getLong("reportCount") ?: 0L
                        val safetyConcernCount = doc.getLong("safetyConcernCount") ?: 0L

                        val artifactSnapshot = artifact.copy(
                            reportCount = reportCount,
                            safetyConcernCount = safetyConcernCount,
                            reporterIds = emptyList() // Deprecated
                        )

                        val isEligible = safetyPolicy.isEligibleForDiscovery(
                            artifact = artifactSnapshot,
                            currentUserId = userId,
                            isSuppressedByUser = suppressedIds.contains(doc.id),
                            ignoredUserIds = ignoredUserIds
                        )

                        if (isEligible) {
                            artifactSnapshot.slimForFeed()
                        } else {
                            null
                        }
                    }

                    // Apply Recommendation Pipeline
                    val artifactIds = rawArtifacts.map { it.id }
                    val stats = artifactRepository.getArtifactStats(artifactIds)
                    val hydratedArtifacts = rawArtifacts.map { artifact ->
                        val artStats = stats[artifact.id]
                        if (artStats != null) {
                            artifact.copy(
                                resonanceDepth = artStats.calculateResonanceDepth(),
                                humanIntegrityFactor = artStats.calculateHumanIntegrityFactor()
                            )
                        } else {
                            artifact
                        }
                    }

                    val rankedArtifacts = recommendationService.rank(hydratedArtifacts, userId)
                    val lastDocInSnapshot = snapshot.documents.lastOrNull() ?: lastVisible

                    rankedArtifacts to lastDocInSnapshot
                }

                if (remoteFetchResult != null) {
                    val (rankedArtifacts, lastDocInSnapshot) = remoteFetchResult
                    if (rankedArtifacts.isEmpty()) {
                        performRoomFallbackOrEmpty(userId, emotion, currentKey, limit, lastDocInSnapshot)
                            .let { (emitted, cursor) ->
                                candidatesToEmit = emitted
                                firestoreCursorToReturn = cursor
                            }
                    } else {
                        synchronized(discoveryBufferLock) {
                            discoveryBuffer.key = currentKey
                            discoveryBuffer.remainingCandidates.clear()
                            discoveryBuffer.remainingCandidates.addAll(rankedArtifacts)
                            discoveryBuffer.lastFirestoreSnapshotDoc = lastDocInSnapshot

                            val count = minOf(limit, discoveryBuffer.remainingCandidates.size)
                            candidatesToEmit = discoveryBuffer.remainingCandidates.take(count)
                            repeat(count) { discoveryBuffer.remainingCandidates.removeAt(0) }
                            firestoreCursorToReturn = discoveryBuffer.lastFirestoreSnapshotDoc
                        }
                    }
                } else {
                    diagnosticLogger.warn(DiagnosticCategory.FEED, "FEED_DISCOVERY_FETCH_TIMED_OUT", mapOf("userId" to (userId ?: "")))
                    performRoomFallbackOrEmpty(userId, emotion, currentKey, limit, lastVisible)
                        .let { (emitted, cursor) ->
                            candidatesToEmit = emitted
                            firestoreCursorToReturn = cursor
                        }
                }
            }

            Result.success(PaginatedArtifacts(candidatesToEmit, firestoreCursorToReturn))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            android.util.Log.e("DISCOVERY_ERROR", "getDiscoveryCandidates failed: ${e.message}", e)
            diagnosticLogger.error(DiagnosticCategory.FEED, "FEED_DISCOVERY_FETCH_FAILED", throwable = e)
            val currentKey = DiscoveryBufferKey(userId, emotion)
            runCatching {
                val (emitted, cursor) = performRoomFallbackOrEmpty(userId, emotion, currentKey, limit, null)
                if (emitted.isNotEmpty()) {
                    Result.success(PaginatedArtifacts(emitted, cursor))
                } else {
                    Result.failure(AppError.from(e))
                }
            }.getOrElse {
                Result.failure(AppError.from(e))
            }
        }
    }

    /**
     * Fetches the user's emotional profile for ranking.
     */
    suspend fun getEmotionalProfile(userId: String): Result<EmotionalCompatibilityProfile> = withContext(Dispatchers.IO) {
        return@withContext try {
            val doc = firestore.collection("recommendation_profiles")
                .document(userId)
                .get()
                .await()
            
            val profile = doc.toObject(EmotionalCompatibilityProfile::class.java)
            if (profile != null) {
                Result.success(profile)
            } else {
                Result.failure(AppError.NotFound("EmotionalProfile", userId))
            }
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.FEED, "FEED_PROFILE_FETCH_FAILED", throwable = e)
            Result.failure(AppError.from(e))
        }
    }
}
