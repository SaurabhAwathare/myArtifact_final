package com.saurabh.artifact.repository

import android.net.Uri
import android.util.Log
import androidx.paging.Pager
import androidx.paging.PagingConfig
import androidx.paging.PagingData
import androidx.paging.map
import com.google.firebase.Timestamp
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.FieldPath
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.Query
import com.google.firebase.storage.FirebaseStorage
import com.google.firebase.storage.StorageMetadata
import com.saurabh.artifact.data.local.AppDatabase
import com.saurabh.artifact.data.local.AppDatabaseHolder
import com.saurabh.artifact.data.local.ArtifactDao
import com.saurabh.artifact.data.local.ArtifactDraftEntity
import com.saurabh.artifact.data.local.ArtifactEntity
import com.saurabh.artifact.data.local.DraftDao
import com.saurabh.artifact.data.paging.ArtifactRemoteMediator
import com.saurabh.artifact.model.AppError
import com.saurabh.artifact.model.Artifact
import com.saurabh.artifact.model.ArtifactConversationMetadata
import com.saurabh.artifact.model.ArtifactDetail
import com.saurabh.artifact.model.ArtifactReactionCounts
import com.saurabh.artifact.model.ArtifactStatus
import com.saurabh.artifact.model.ArtifactStats
import com.saurabh.artifact.model.EvidenceRevealResponse
import com.saurabh.artifact.model.AuthorSnapshot
import com.saurabh.artifact.model.SigilConfig
import com.saurabh.artifact.model.Emotion
import com.saurabh.artifact.model.FeedbackType
import com.saurabh.artifact.model.ModerationMetadata
import com.saurabh.artifact.model.ModerationStatus
import com.saurabh.artifact.model.PromptCategory
import com.saurabh.artifact.model.ReactionVisibilityMode
import com.saurabh.artifact.model.ReflectionPrompt
import com.saurabh.artifact.model.ReportReason
import com.saurabh.artifact.model.ReportStatus
import com.saurabh.artifact.model.TranscriptSegment
import com.saurabh.artifact.model.UserReport
import com.saurabh.artifact.model.Visibility
import com.saurabh.artifact.domain.prompt.ReflectionPromptManager
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.diagnostics.LogKeys
import com.google.firebase.firestore.FirebaseFirestoreException
import com.saurabh.artifact.audio.LocalDraftManager
import com.saurabh.artifact.util.CoroutineExceptionHandlerUtils
import com.saurabh.artifact.util.EmotionCategoryMapper
import com.saurabh.artifact.util.NetworkUtils
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import java.io.File
import java.util.UUID
import javax.inject.Inject
import javax.inject.Singleton
import kotlin.math.pow
import kotlin.time.Duration.Companion.milliseconds
import com.google.firebase.functions.FirebaseFunctions
import com.google.firebase.functions.FirebaseFunctionsException
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

@Suppress("SameParameterValue")
@Singleton
class ArtifactRepository @Inject constructor(
    private val auth: FirebaseAuth,
    private val firestore: FirebaseFirestore,
    private val storage: FirebaseStorage,
    private val functions: FirebaseFunctions,
    private val draftDao: dagger.Lazy<DraftDao>,
    private val userRepository: dagger.Lazy<UserRepository>,
    private val artifactDao: dagger.Lazy<ArtifactDao>,
    private val databaseHolder: dagger.Lazy<AppDatabaseHolder>,
    private val artifactLibraryRepository: dagger.Lazy<ArtifactLibraryRepository>,
    private val localDraftManager: LocalDraftManager,
    val moderationRepository: dagger.Lazy<ArtifactModerationRepository>,
    private val publishingRepository: dagger.Lazy<ArtifactPublishingRepository>,
    private val artifactEngagementRepository: dagger.Lazy<ArtifactEngagementRepository>,
    private val reflectionPromptManager: dagger.Lazy<ReflectionPromptManager>,
    private val visibilityFilter: dagger.Lazy<com.saurabh.artifact.domain.ArtifactVisibilityFilter>,
    private val safetyPolicy: com.saurabh.artifact.domain.SafetyPolicy,
    private val diagnosticLogger: DiagnosticLogger,
) {
    constructor(
        auth: FirebaseAuth,
        firestore: FirebaseFirestore,
        storage: FirebaseStorage,
        functions: FirebaseFunctions,
        draftDao: dagger.Lazy<DraftDao>,
        userRepository: dagger.Lazy<UserRepository>,
        artifactDao: dagger.Lazy<ArtifactDao>,
        database: dagger.Lazy<AppDatabase>,
        artifactLibraryRepository: dagger.Lazy<ArtifactLibraryRepository>,
        localDraftManager: LocalDraftManager,
        moderationRepository: dagger.Lazy<ArtifactModerationRepository>,
        publishingRepository: dagger.Lazy<ArtifactPublishingRepository>,
        artifactEngagementRepository: dagger.Lazy<ArtifactEngagementRepository>,
        reflectionPromptManager: dagger.Lazy<ReflectionPromptManager>,
        visibilityFilter: dagger.Lazy<com.saurabh.artifact.domain.ArtifactVisibilityFilter>,
        safetyPolicy: com.saurabh.artifact.domain.SafetyPolicy,
        diagnosticLogger: DiagnosticLogger,
        _deprecatedMarker: Unit = Unit
    ) : this(
        auth = auth,
        firestore = firestore,
        storage = storage,
        functions = functions,
        draftDao = draftDao,
        userRepository = userRepository,
        artifactDao = artifactDao,
        databaseHolder = dagger.Lazy { AppDatabaseHolder.forTesting(database.get()) },
        artifactLibraryRepository = artifactLibraryRepository,
        localDraftManager = localDraftManager,
        moderationRepository = moderationRepository,
        publishingRepository = publishingRepository,
        artifactEngagementRepository = artifactEngagementRepository,
        reflectionPromptManager = reflectionPromptManager,
        visibilityFilter = visibilityFilter,
        safetyPolicy = safetyPolicy,
        diagnosticLogger = diagnosticLogger,
    )
    private val repositoryScope = CoroutineScope(
        SupervisorJob() + 
        Dispatchers.Main + 
        CoroutineExceptionHandlerUtils.create(DiagnosticCategory.DATABASE, "RepositoryScope failure")
    )

    suspend fun getArtifact(artifactId: String): Result<Artifact> = withContext(Dispatchers.IO) {
        try {
            val snapshot = firestore.collection("artifacts").document(artifactId).get().await()
            val artifact = snapshot.toObject(Artifact::class.java)?.copy(id = snapshot.id)
            if (artifact != null) {
                Result.success(artifact)
            } else {
                Result.failure(Exception("Artifact not found"))
            }
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    /**
     * Fetches listening depth statistics for a batch of artifacts.
     * Uses the summary document directly to minimize read amplification (1 read per artifact).
     */
    suspend fun getArtifactStats(artifactIds: List<String>): Map<String, ArtifactStats> = withContext(Dispatchers.IO) {
        if (artifactIds.isEmpty()) return@withContext emptyMap()
        
        try {
            val chunks = artifactIds.chunked(10)
            val chunkResults = kotlinx.coroutines.withTimeoutOrNull(5000L) {
                coroutineScope {
                    chunks.map { chunk ->
                        async {
                            val snapshot = firestore.collection("artifact_stats")
                                .whereIn(FieldPath.documentId(), chunk)
                                .get()
                                .await()
                            snapshot.documents.mapNotNull { doc ->
                                doc.toObject(ArtifactStats::class.java)?.let { stats ->
                                    doc.id to stats
                                }
                            }
                        }
                    }.awaitAll()
                }
            } ?: emptyList()
            val allStats = mutableMapOf<String, ArtifactStats>()
            chunkResults.forEach { list ->
                list.forEach { (id, stats) ->
                    allStats[id] = stats
                }
            }
            allStats
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "STATS_FETCH_FAILED", mapOf("count" to artifactIds.size), e)
            emptyMap()
        }
    }

    suspend fun runCacheCleanup(): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            // Keep artifacts from the last 14 days
            val twoWeeksAgo = System.currentTimeMillis() - (14 * 24 * 60 * 60 * 1000L)
            artifactDao.get().deleteOldArtifacts(twoWeeksAgo)
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    suspend fun getArtifactDetail(artifactId: String): Result<ArtifactDetail> = withContext(Dispatchers.IO) {
        try {
            val doc = firestore.collection("artifacts").document(artifactId).get().await()
            if (!doc.exists()) {
                return@withContext Result.failure(AppError.NotFound("ArtifactDetail", artifactId))
            }
            Result.success(mapDocumentToArtifactDetail(doc))
        } catch (e: Exception) {
            Result.failure(AppError.from(e))
        }
    }

    private suspend fun mapDocumentToArtifactDetail(doc: com.google.firebase.firestore.DocumentSnapshot): ArtifactDetail = withContext(Dispatchers.Default) {
        // Mandatory Fix: Downsample amplitudes to 64 points (from 128) to stay well within limits
        val rawAmplitudes = (doc["amplitudeData"] as? List<*>) ?: emptyList<Any>()
        val downsampledAmplitudes = downsampleAmplitudes(rawAmplitudes, 64)

        // Fetch Reaction Counts - Still IO
        // HARDENING: Treat reaction counts as optional metadata to allow offline access to details
        val reactionCounts = try {
            val reactionCountsDoc = firestore.collection("artifact_reaction_counts").document(doc.id).get().await()
            reactionCountsDoc.toObject(ArtifactReactionCounts::class.java)?.copy(artifactId = doc.id)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            
            diagnosticLogger.warn(
                category = DiagnosticCategory.FIRESTORE,
                eventName = "DETAIL_REACTION_COUNTS_CACHE_MISS",
                metadata = mapOf(
                    LogKeys.ARTIFACT_ID to doc.id,
                    LogKeys.EXCEPTION_CLASS to e.javaClass.simpleName,
                    LogKeys.ERROR_CODE to (e as? FirebaseFirestoreException)?.code?.name.orEmpty()
                )
            )
            // Return default counts to prevent failing the entire detail request
            ArtifactReactionCounts(artifactId = doc.id)
        }

        return@withContext ArtifactDetail(
            id = doc.id,
            amplitudeData = downsampledAmplitudes,
            reactionCounts = reactionCounts
        )
    }

    /**
     * Streams an artifact's metadata from Firestore for live updates (counts, status, etc.).
     */
    fun observeArtifact(artifactId: String): Flow<Artifact?> = callbackFlow {
        val docRef = firestore.collection("artifacts").document(artifactId)
        val subscription = docRef.addSnapshotListener { snapshot, error ->
            if (error != null) {
                if (error.code == FirebaseFirestoreException.Code.PERMISSION_DENIED) {
                    diagnosticLogger.warn(DiagnosticCategory.FIRESTORE, "ARTIFACT_OBSERVE_DENIED", mapOf(LogKeys.ARTIFACT_ID to artifactId))
                } else {
                    diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "ARTIFACT_OBSERVE_FAILED", mapOf(LogKeys.ARTIFACT_ID to artifactId), error)
                }
                close(error)
                return@addSnapshotListener
            }
            if ((snapshot != null) && snapshot.exists()) {
                val artifact = snapshot.toObject(Artifact::class.java)?.copy(id = snapshot.id)
                trySend(artifact)
            } else {
                trySend(null)
            }
        }
        awaitClose { subscription.remove() }
    }

    suspend fun getArtifactById(artifactId: String, forceRefresh: Boolean = false): Result<Artifact> = withContext(Dispatchers.IO) {
        try {
            // 1. Try local cache first if not forcing refresh
            if (!forceRefresh) {
                val local = artifactDao.get().getArtifactById(artifactId)
                if (local != null) {
                    // R051 HARDENING: Authoritative Status Verification
                    // If the artifact is cached as ACTIVE, we must still respect 
                    // potential remote moderation changes (HIDDEN/DELETED).
                    // We use a shorter TTL for ACTIVE items to ensure safety updates propagate.
                    val ttl = if (local.status == ArtifactStatus.ACTIVE) 30 * 60 * 1000L else 2 * 60 * 60 * 1000L
                    
                    if ((System.currentTimeMillis() - local.lastUpdated) < ttl) {
                        return@withContext Result.success(mapArtifactEntityToArtifact(local))
                    } else {
                        diagnosticLogger.debug(DiagnosticCategory.DATABASE, "ARTIFACT_CACHE_EXPIRED_OR_ACTIVE_REVERIFY", mapOf(LogKeys.ARTIFACT_ID to artifactId))
                    }
                }
            }

            // 2. Fallback to Firestore (or forced refresh)
            // This is the authoritative path. If the document is missing or status changed,
            // the local cache will be updated or the fetch will fail (404/403).
            val doc = firestore.collection("artifacts").document(artifactId).get().await()
            if (doc.exists()) {
                val artifact = doc.toObject(Artifact::class.java)?.copy(id = doc.id)
                if (artifact != null) {
                    // Update local cache
                    artifactDao.get().insertAll(listOf(mapArtifactToEntity(artifact)))
                    Result.success(artifact)
                } else {
                    val error = AppError.NotFound("Artifact", artifactId)
                    diagnosticLogger.error(
                        category = DiagnosticCategory.FIRESTORE,
                        eventName = "ARTIFACT_FETCH_FAILED",
                        metadata = mapOf(
                            LogKeys.ARTIFACT_ID to artifactId,
                            "source" to "Firestore",
                            "reason" to "Deserialization failed",
                            "exceptionClass" to "NullArtifact"
                        )
                    )
                    Result.failure(error)
                }
            } else {
                val error = AppError.NotFound("Artifact", artifactId)
                diagnosticLogger.error(
                    category = DiagnosticCategory.FIRESTORE,
                    eventName = "ARTIFACT_FETCH_FAILED",
                    metadata = mapOf(
                        LogKeys.ARTIFACT_ID to artifactId,
                        "source" to "Firestore",
                        "reason" to "Document does not exist",
                        "exceptionClass" to "NotFound"
                    )
                )
                Result.failure(error)
            }
        } catch (e: Exception) {
            val error = AppError.from(e)
            diagnosticLogger.error(
                category = DiagnosticCategory.FIRESTORE,
                eventName = "ARTIFACT_FETCH_FAILED",
                metadata = mutableMapOf(
                    LogKeys.ARTIFACT_ID to artifactId,
                    "source" to "Firestore",
                    "exceptionClass" to e.javaClass.simpleName,
                    "message" to (e.message ?: "No message"),
                    "stackTrace" to e.stackTraceToString(),
                    "causeClass" to (e.cause?.javaClass?.simpleName ?: "None"),
                    "causeMessage" to (e.cause?.message ?: "None")
                ).apply {
                    if (e is FirebaseFirestoreException) {
                        put("errorCode", e.code.name)
                    }
                }
            )
            Result.failure(error)
        }
    }

    /**
     * Optimized batch fetch for hydration (e.g., playback resumption).
     * Uses local cache first, then fetches missing items from Firestore in chunks.
     */
    suspend fun getArtifactsByIds(ids: List<String>): Result<List<Artifact>> = withContext(Dispatchers.IO) {
        if (ids.isEmpty()) return@withContext Result.success(emptyList())
        
        try {
            // 1. Fetch all from local Room
            val localEntities = artifactDao.get().getArtifactsByIds(ids)
            val twoHoursMillis = 2 * 60 * 60 * 1000L
            val currentTime = System.currentTimeMillis()
            
            val validLocal = localEntities.filter { currentTime - it.lastUpdated < twoHoursMillis }
                .associateBy { it.id }
            
            val missingIds = ids.filter { !validLocal.containsKey(it) }.distinct()
            
            if (missingIds.isEmpty()) {
                val ordered = ids.mapNotNull { id -> validLocal[id]?.let { mapArtifactEntityToArtifact(it) } }
                return@withContext Result.success(ordered)
            }

            // 2. Fetch missing from Firestore using individual document GETs to satisfy security rules
            val fetchedRemote = mutableMapOf<String, Artifact>()
            coroutineScope {
                missingIds.map { id ->
                    async {
                        try {
                            val doc = firestore.collection("artifacts").document(id).get().await()
                            if (doc.exists()) {
                                doc.toObject(Artifact::class.java)?.copy(id = doc.id)
                            } else {
                                null
                            }
                        } catch (e: Exception) {
                            diagnosticLogger.warn(
                                DiagnosticCategory.FIRESTORE,
                                "ARTIFACT_SINGLE_FETCH_FAILED",
                                mapOf("artifactId" to id),
                                e
                            )
                            null
                        }
                    }
                }.awaitAll().filterNotNull().forEach { artifact ->
                    fetchedRemote[artifact.id] = artifact
                }
            }

            // 3. Update local cache with new results
            if (fetchedRemote.isNotEmpty()) {
                artifactDao.get().insertAll(fetchedRemote.values.map { mapArtifactToEntity(it) })
            }

            // 4. Combine and maintain original ID order
            val results = ids.mapNotNull { id ->
                val artifact = validLocal[id]?.let { mapArtifactEntityToArtifact(it) } ?: fetchedRemote[id]
                artifact
            }
            
            Result.success(results)
        } catch (e: Exception) {
            diagnosticLogger.error(
                DiagnosticCategory.FIRESTORE, 
                "ARTIFACT_BATCH_FETCH_FAILED", 
                mapOf("count" to ids.size), 
                e
            )
            Result.failure(AppError.from(e))
        }
    }

    suspend fun getPendingReports(): Result<List<UserReport>> = 
        moderationRepository.get().getPendingReports()

    suspend fun resolveReport(
        reportId: String,
        artifactId: String,
        action: ModerationAction
    ): Result<Unit> = moderationRepository.get().resolveReport(reportId, artifactId, action)

    suspend fun revealModerationEvidence(artifactId: String): Result<EvidenceRevealResponse> =
        moderationRepository.get().revealModerationEvidence(artifactId)

    enum class ModerationAction {
        HIDE_ARTIFACT,
        DISMISS,
        PLACE_ON_LEGAL_HOLD
    }

    private fun downsampleAmplitudes(data: List<*>, target: Int): List<Float> {
        if (data.size <= target) return data.mapNotNull { (it as? Number)?.toFloat() }
        
        val step = data.size.toFloat() / target
        return (0 until target).map { i ->
            val index = (i * step).toInt().coerceIn(0, data.size - 1)
            (data[index] as? Number)?.toFloat() ?: 0f
        }
    }

    fun getUserArtifacts(
        userId: String, 
        isSelf: Boolean? = null,
        onlyActive: Boolean = false, 
        limit: Int = 20
    ): Flow<Result<Pair<List<Artifact>, DocumentSnapshot?>>> = callbackFlow {
        val currentUserId = auth.currentUser?.uid
        val resolvedIsSelf = isSelf ?: (userId.isNotEmpty() && userId == currentUserId)

        if (resolvedIsSelf) {
            val authenticatedUid = currentUserId ?: userId
            // SELF PATH: Fetch strictly from private ownership registry
            val registryQuery = firestore.collection("users").document(authenticatedUid)
                .collection("private").document("published_artifacts")
                .collection("artifacts")
                .orderBy("createdAt", Query.Direction.DESCENDING)
                .limit(limit.toLong())

            val subscription = registryQuery.addSnapshotListener { registrySnapshot, error ->
                if (error != null) {
                    diagnosticLogger.error(DiagnosticCategory.PROFILE, "SELF_REGISTRY_QUERY_FAILED", mapOf("userId" to authenticatedUid), error)
                    trySend(Result.failure(AppError.from(error)))
                    return@addSnapshotListener
                }

                if (registrySnapshot == null || registrySnapshot.isEmpty) {
                    trySend(Result.success(emptyList<Artifact>() to null))
                    return@addSnapshotListener
                }

                repositoryScope.launch(Dispatchers.IO) {
                    try {
                        val artifactIds = registrySnapshot.documents.map { it.id }.take(limit.coerceAtMost(30))
                        val artifacts: List<Artifact> = coroutineScope {
                            artifactIds.map { id ->
                                async {
                                    try {
                                        val doc = firestore.collection("artifacts").document(id).get().await()
                                        if (doc.exists()) {
                                            doc.toObject(Artifact::class.java)?.copy(
                                                id = doc.id,
                                                userId = authenticatedUid
                                            )
                                        } else null
                                    } catch (e: Exception) {
                                        if (e is CancellationException) throw e
                                        diagnosticLogger.warn(DiagnosticCategory.PROFILE, "SELF_ARTIFACT_SINGLE_FETCH_FAILED", mapOf("artifactId" to id), e)
                                        null
                                    }
                                }
                            }.awaitAll().filterNotNull()
                        }.sortedByDescending { it.createdAt }

                        trySend(Result.success(artifacts to registrySnapshot.documents.lastOrNull()))
                    } catch (e: Exception) {
                        if (e is CancellationException) throw e
                        diagnosticLogger.error(DiagnosticCategory.PROFILE, "SELF_ARTIFACT_BATCH_FETCH_FAILED", mapOf("userId" to authenticatedUid), e)
                        trySend(Result.failure(AppError.from(e)))
                    }
                }
            }
            awaitClose { subscription.remove() }
        } else {
            // OTHER PATH: Query by anonymous persona ID (Responsible Anonymity)
            var query = firestore.collection("artifacts")
                .whereEqualTo("author.anonymousId", userId)
                .whereEqualTo("isPublic", true)

            if (onlyActive) {
                query = query.whereEqualTo("status", ArtifactStatus.ACTIVE.name)
            }
            
            query = query.orderBy("createdAt", Query.Direction.DESCENDING)
                .limit(limit.toLong())

            val subscription = query.addSnapshotListener { snapshot, error ->
                if (error != null) {
                    diagnosticLogger.error(
                        category = DiagnosticCategory.PROFILE,
                        eventName = "PROFILE_ARTIFACT_QUERY_FAILED",
                        metadata = mapOf(
                            "personaId" to userId,
                            "errorCode" to error.code.name,
                            "errorMessage" to error.message.orEmpty()
                        ),
                        throwable = error
                    )
                    trySend(Result.failure(AppError.from(error)))
                    return@addSnapshotListener
                }
                
                repositoryScope.launch(Dispatchers.Default) {
                    try {
                        val suppressedIds = currentUserId?.let { 
                            visibilityFilter.get().getSuppressedIdsSnapshot(it)
                        } ?: emptySet()

                        val artifacts = snapshot?.documents?.mapNotNull { doc ->
                            try {
                                val artifact = doc.toObject(Artifact::class.java)?.copy(id = doc.id)
                                if (artifact == null) return@mapNotNull null

                                // Apply safety policy for other-user profile view
                                val reportCount = doc.getLong("reportCount") ?: 0L
                                val safetyConcernCount = doc.getLong("safetyConcernCount") ?: 0L
                                
                                val artifactSnapshot = artifact.copy(
                                    reportCount = reportCount,
                                    safetyConcernCount = safetyConcernCount,
                                    reporterIds = emptyList() // Deprecated
                                )

                                val isEligible = safetyPolicy.isEligibleForDiscovery(
                                    artifact = artifactSnapshot,
                                    currentUserId = currentUserId,
                                    isSuppressedByUser = suppressedIds.contains(doc.id)
                                )
                                
                                if (isEligible) artifactSnapshot else null
                            } catch (e: Exception) {
                                if (e is CancellationException) throw e
                                diagnosticLogger.error(
                                    category = DiagnosticCategory.PROFILE,
                                    eventName = "ARTIFACT_DESERIALIZATION_FAILED",
                                    metadata = mapOf(
                                        LogKeys.ARTIFACT_ID to doc.id,
                                        "userId" to userId,
                                        "context" to "getUserArtifacts"
                                    ),
                                    throwable = e
                                )
                                null
                            }
                        } ?: emptyList()
                        
                        trySend(Result.success(artifacts to snapshot?.documents?.lastOrNull()))
                    } catch (e: Exception) {
                        if (e is CancellationException) throw e
                        diagnosticLogger.error(
                            category = DiagnosticCategory.PROFILE,
                            eventName = "PROFILE_ARTIFACT_PROCESSING_FAILED",
                            metadata = mapOf("personaId" to userId),
                            throwable = e
                        )
                        trySend(Result.failure(AppError.from(e)))
                    }
                }
            }
            awaitClose { subscription.remove() }
        }
    }

    /**
     * Fetches a single page of artifacts for a user.
     * Used for incremental loading (pagination) in the profile.
     */
    suspend fun getUserArtifactsPage(
        userId: String,
        limit: Int = 20,
        lastVisible: DocumentSnapshot? = null,
        onlyActive: Boolean = false,
        isSelf: Boolean? = null
    ): Result<Pair<List<Artifact>, DocumentSnapshot?>> = withContext(Dispatchers.IO) {
        try {
            val currentUserId = auth.currentUser?.uid
            val resolvedIsSelf = isSelf ?: (userId.isNotEmpty() && userId == currentUserId)

            if (resolvedIsSelf) {
                val authenticatedUid = currentUserId ?: userId
                // SELF PATH: Fetch strictly from private ownership registry
                var registryQuery = firestore.collection("users").document(authenticatedUid)
                    .collection("private").document("published_artifacts")
                    .collection("artifacts")
                    .orderBy("createdAt", Query.Direction.DESCENDING)
                    .limit(limit.toLong())

                if (lastVisible != null) {
                    registryQuery = registryQuery.startAfter(lastVisible)
                }

                val registrySnapshot = registryQuery.get().await()
                if (registrySnapshot.isEmpty) {
                    return@withContext Result.success(emptyList<Artifact>() to null)
                }

                val artifactIds = registrySnapshot.documents.map { it.id }
                val artifactsResult = getArtifactsByIds(artifactIds)
                val artifacts = artifactsResult.getOrDefault(emptyList()).map { artifact ->
                    artifact.copy(userId = authenticatedUid)
                }.sortedByDescending { it.createdAt }

                return@withContext Result.success(artifacts to registrySnapshot.documents.lastOrNull())
            }

            // PUBLIC PATH: Query by anonymous persona ID
            var query = firestore.collection("artifacts")
                .whereEqualTo("author.anonymousId", userId) // userId is personaId here
                .whereEqualTo("isPublic", true)

            if (onlyActive) {
                query = query.whereEqualTo("status", ArtifactStatus.ACTIVE.name)
            }
            
            query = query.orderBy("createdAt", Query.Direction.DESCENDING)
                .limit(limit.toLong())

            if (lastVisible != null) {
                query = query.startAfter(lastVisible)
            }

            val snapshot = query.get().await()
            val suppressedIds = currentUserId?.let { 
                visibilityFilter.get().getSuppressedIdsSnapshot(it)
            } ?: emptySet()

            val artifacts = snapshot.documents.mapNotNull { doc ->
                val artifact = doc.toObject(Artifact::class.java)?.copy(id = doc.id)
                if (artifact == null) return@mapNotNull null

                // Apply safety policy for other-user profile view
                val reportCount = doc.getLong("reportCount") ?: 0L
                val safetyConcernCount = doc.getLong("safetyConcernCount") ?: 0L
                
                val artifactSnapshot = artifact.copy(
                    reportCount = reportCount,
                    safetyConcernCount = safetyConcernCount,
                    reporterIds = emptyList() // Deprecated
                )

                val isEligible = safetyPolicy.isEligibleForDiscovery(
                    artifact = artifactSnapshot,
                    currentUserId = currentUserId,
                    isSuppressedByUser = suppressedIds.contains(doc.id)
                )
                
                if (isEligible) artifactSnapshot else null
            }

            Result.success(artifacts to snapshot.documents.lastOrNull())
        } catch (e: Exception) {
            diagnosticLogger.error(
                DiagnosticCategory.FIRESTORE,
                "USER_ARTIFACTS_PAGE_FETCH_FAILED",
                mapOf("userId" to userId),
                e
            )
            Result.failure(AppError.from(e))
        }
    }

    /**
     * Submits a user report for an artifact.
     * Uses device hash for privacy-preserving reporting.
     * Prevents duplicate reports from the same user.
     */
    suspend fun submitReport(
        artifactId: String,
        reason: ReportReason,
        optionalDescription: String,
        deviceIdHash: Int
    ): Result<Unit> = withContext(Dispatchers.IO) {
        // Bridge to ArtifactModerationRepository for business logic
        val result = moderationRepository.get().submitReport(artifactId, reason, optionalDescription, deviceIdHash)
        
        // Phase 2 Compliance: No longer performing direct local cache eviction here.
        // Hiding/Deletion of local cached artifact should be driven by status updates 
        // or delegated to ArtifactCleanupManager if a full purge is required.
        
        result
    }

    @OptIn(androidx.paging.ExperimentalPagingApi::class)
    fun getArtifactsPager(emotion: String?): Flow<PagingData<Pair<Artifact, Int>>> {
        val currentUserId = auth.currentUser?.uid ?: ""
        
        return Pager(
            config = PagingConfig(
                pageSize = 10,
                prefetchDistance = 2,
                initialLoadSize = 5,
                enablePlaceholders = false,
                maxSize = 30
            ),
            remoteMediator = ArtifactRemoteMediator(
                firestore = firestore,
                databaseHolder = databaseHolder.get(),
                artifactDao = artifactDao.get(),
                emotion = emotion
            )
        ) { 
            val relatedEmotionEnums = if (!emotion.isNullOrEmpty() && emotion != "All") {
                    com.saurabh.artifact.util.EmotionCategoryMapper.getRelatedEmotions(emotion).mapNotNull { label ->
                        Emotion.entries.find { it.label.equals(label, ignoreCase = true) }
                    }
                } else null

                if (relatedEmotionEnums != null) {
                    val searchPattern = relatedEmotionEnums.firstOrNull()?.label ?: ""
                    artifactDao.get().getArtifactsPagedFiltered(currentUserId, relatedEmotionEnums, searchPattern)
                } else {
                    artifactDao.get().getArtifactsPaged(currentUserId)
                }
            }.flow.map { pagingData: PagingData<ArtifactEntity> ->
            var index = 0
            pagingData.map { entity -> 
                mapArtifactEntityToArtifact(entity) to index++
            }
        }
    }

    suspend fun getRecentCachedArtifacts(currentUserId: String, emotion: String? = null, limit: Int = 30): List<Artifact> {
        val dao = artifactDao.get()
        val relatedEmotionEnums = if (!emotion.isNullOrEmpty() && emotion != "All") {
            EmotionCategoryMapper.getRelatedEmotions(emotion).mapNotNull { label ->
                Emotion.entries.find { it.label.equals(label, ignoreCase = true) || it.name.equals(label, ignoreCase = true) }
            }
        } else null

        val entities = if (relatedEmotionEnums != null) {
            val searchPattern = relatedEmotionEnums.firstOrNull()?.label ?: ""
            dao.getRecentCachedArtifactsFiltered(currentUserId, relatedEmotionEnums, searchPattern, limit)
        } else {
            dao.getRecentCachedArtifacts(currentUserId, limit)
        }

        return entities.map { mapArtifactEntityToArtifact(it) }
    }

    @androidx.annotation.VisibleForTesting
    internal fun mapArtifactEntityToArtifact(entity: ArtifactEntity): Artifact {
        val emotionLabels = if (entity.emotions.isNotEmpty()) entity.emotions.map { it.label } else emptyList()
        return Artifact(
            id = entity.id,
            userId = entity.userId,
            author = AuthorSnapshot(
                anonymousId = entity.authorAnonymousId,
                name = entity.authorName,
                sigil = entity.authorSigil,
                sigilSeed = entity.authorSigilSeed,
                sigilColor = entity.authorSigilColor,
                sigilConfig = try {
                    kotlinx.serialization.json.Json.decodeFromString(entity.authorSigilConfigJson)
                } catch (_: Exception) {
                    SigilConfig(seed = entity.authorSigilSeed)
                }
            ),
            audioUrl = entity.audioUrl,
            createdAt = Timestamp(java.util.Date(entity.createdAt)),
            durationMs = entity.durationMs,
            title = entity.title,
            description = entity.description,
            emotion = entity.emotion.label,
            emotions = emotionLabels,
            emotionTag = entity.emotionTag,
            playCount = entity.playCount,
            qualifiedPlayCount = entity.qualifiedPlayCount,
            reactionCount = entity.reactionCount,
            commentCount = entity.commentCount,
            savedCount = entity.savedCount,
            reportCount = entity.reportCount,
            safetyConcernCount = entity.safetyConcernCount,
            reporterIds = entity.reporterIds,
            amplitudeData = entity.amplitudeData,
            transcriptUrl = entity.transcriptUrl,
            status = entity.status,
            recommendationState = entity.recommendationState,
            isDraftField = entity.isDraft,
            isEncrypted = entity.isEncrypted,
            identityVersion = entity.identityVersion,
            identityPropagationVersion = entity.identityPropagationVersion,
            resonanceDepth = entity.resonanceDepth,
            humanIntegrityFactor = entity.humanIntegrityFactor,
            conversationMetadata = ArtifactConversationMetadata(
                primaryStyle = entity.primaryStyle
            ),
            episodeNumber = entity.episodeNumber
        )
    }

    @androidx.annotation.VisibleForTesting
    internal fun mapArtifactToEntity(artifact: Artifact): ArtifactEntity {
        val selectedEmotions = artifact.effectiveEmotions.mapNotNull { label ->
            Emotion.entries.find { 
                it.label.equals(label, ignoreCase = true) ||
                it.name.equals(label, ignoreCase = true)
            }
        }
        val primaryEmotion = selectedEmotions.firstOrNull() ?: Emotion.entries.find { 
            it.label.equals(artifact.emotion, ignoreCase = true) ||
            it.name.equals(artifact.emotion, ignoreCase = true)
        } ?: Emotion.NEUTRAL

        return ArtifactEntity(
            id = artifact.id,
            userId = artifact.userId,
            authorAnonymousId = artifact.author.anonymousId,
            authorName = artifact.author.name,
            authorSigil = artifact.author.sigil,
            authorSigilSeed = artifact.author.sigilSeed,
            authorSigilColor = artifact.author.sigilColor,
            authorSigilConfigJson = kotlinx.serialization.json.Json.encodeToString(artifact.author.sigilConfig),
            audioUrl = artifact.audioUrl,
            createdAt = artifact.createdAt.toDate().time,
            durationMs = artifact.durationMs,
            title = artifact.title,
            description = artifact.description,
            emotion = primaryEmotion,
            emotions = selectedEmotions,
            primaryStyle = artifact.conversationMetadata.primaryStyle,
            emotionTag = artifact.emotionTag,
            playCount = artifact.playCount,
            qualifiedPlayCount = artifact.qualifiedPlayCount,
            reactionCount = artifact.reactionCount,
            commentCount = artifact.commentCount,
            savedCount = artifact.savedCount,
            reportCount = artifact.reportCount,
            safetyConcernCount = artifact.safetyConcernCount,
            reporterIds = artifact.reporterIds,
            amplitudeData = artifact.amplitudeData,
            transcriptUrl = artifact.transcriptUrl,
            status = artifact.status,
            recommendationState = artifact.recommendationState,
            isDraft = artifact.isDraft,
            isEncrypted = artifact.isEncrypted,
            identityVersion = artifact.identityVersion,
            identityPropagationVersion = artifact.identityPropagationVersion,
            resonanceDepth = artifact.resonanceDepth,
            humanIntegrityFactor = artifact.humanIntegrityFactor,
            lastUpdated = System.currentTimeMillis(),
            episodeNumber = artifact.episodeNumber
        )
    }

    /**
     * Generates a contextually relevant reflection prompt using the AI service.
     * Bridge to ReflectionPromptManager.
     */
    suspend fun getSmartReflectionPrompt(
        progressionCount: Int,
        emotion: String?,
        context: String?,
        timeOfDay: String?
    ): ReflectionPrompt? = reflectionPromptManager.get().getSmartReflectionPrompt(progressionCount, emotion, context, timeOfDay)

    /**
     * Records a playback event for an artifact.
     * Bridge to ArtifactEngagementRepository.
     */
    suspend fun recordPlay(userId: String?, artifactId: String, emotion: String): Result<Unit> = 
        artifactEngagementRepository.get().recordPlay(userId, artifactId, emotion)

    fun getMaxPublishedEpisodeNumber(userId: String): Flow<Long?> {
        return artifactDao.get().getMaxPublishedEpisodeNumber(userId)
    }

    /**
     * Persists a private emotional bookmark for an artifact.
     * Bridge to ArtifactLibraryRepository.
     */
    suspend fun saveArtifact(
        userId: String,
        artifact: Artifact,
        shelf: String = "Stayed With Me"
    ): Result<Unit> = artifactLibraryRepository.get().saveArtifact(userId, artifact, shelf)

    /**
     * Removes a private emotional bookmark.
     * Bridge to ArtifactLibraryRepository.
     */
    suspend fun unsaveArtifact(userId: String, artifactId: String): Result<Unit> = 
        artifactLibraryRepository.get().unsaveArtifact(userId, artifactId)

    /**
     * Internal synchronization method for artifact saving.
     * Bridge to ArtifactLibraryRepository.
     */
    internal suspend fun saveArtifactToFirestore(userId: String, artifactId: String, shelf: String = "Stayed With Me"): Result<Unit> = 
        artifactLibraryRepository.get().syncSave(userId, artifactId, shelf)

    /**
     * Streams the current user's saved artifact IDs for global UI synchronization.
     * Bridge to ArtifactLibraryRepository.
     */
    fun getSavedArtifactIds(userId: String): Flow<Set<String>> = 
        artifactLibraryRepository.get().getSavedArtifactIds(userId)

    /**
     * Provides a paginated stream of artifacts saved by the user.
     * Bridge to ArtifactLibraryRepository.
     */
    fun getSavedArtifactsPager(userId: String): Flow<PagingData<Artifact>> =
        artifactLibraryRepository.get().getSavedArtifactsPager(userId)

    /**
     * Uploads an artifact audio file to Firebase Storage with resumable support.
     * Bridge: Delegated to ArtifactPublishingRepository.
     */
    suspend fun uploadArtifactResumable(
        userId: String,
        draft: ArtifactDraftEntity,
        onProgress: suspend (Long, Long, Uri?) -> Unit = { _, _, _ -> }
    ): Result<String> = publishingRepository.get().uploadArtifactResumable(userId, draft, onProgress)

    /**
     * Finalizes a pre-registered artifact by adding the audio URL and marking it as ACTIVE.
     * Bridge: Delegated to ArtifactPublishingRepository.
     */
    suspend fun finalizeArtifactDocument(
        artifactId: String,
        audioUrl: String,
        status: ArtifactStatus,
        isPublic: Boolean,
        transcriptUrl: String? = null
    ): Result<Unit> = publishingRepository.get().finalizeArtifactDocument(
        artifactId, audioUrl, status, isPublic, transcriptUrl
    )

    suspend fun reserveEpisode(draftId: String): Result<Long> =
        publishingRepository.get().reserveEpisode(draftId)

    suspend fun preparePublish(draftId: String): Result<Unit> =
        publishingRepository.get().preparePublish(draftId)

    suspend fun preparePublish(draft: ArtifactDraftEntity): Result<Unit> =
        publishingRepository.get().preparePublish(draft)

    suspend fun finalizePublish(
        draft: ArtifactDraftEntity
    ): Result<String> = publishingRepository.get().finalizePublish(draft)

    /**
     * LEGACY COMPATIBILITY: Uploads a transcript to Firebase Storage.
     * Remove after legacy transcript support is retired.
     */
    suspend fun uploadTranscript(
        userId: String,
        draftId: String,
        transcriptJson: String
    ): Result<String> = withContext(Dispatchers.IO) {
        try {
            val fileName = "transcripts/$draftId.json"
            val fileRef = storage.reference.child(fileName)
            
            val metadata = StorageMetadata.Builder()
                .setContentType("application/json")
                .setCustomMetadata("draftId", draftId)
                .build()

            diagnosticLogger.debug(DiagnosticCategory.STORAGE, "TRANSCRIPT_UPLOAD_STARTING", mapOf(LogKeys.DRAFT_ID to draftId, "path" to fileName))
            
            fileRef.putBytes(transcriptJson.toByteArray(), metadata).await()
            
            Result.success(fileRef.path)
        } catch (e: Exception) {
            val extraParams = mutableMapOf<String, Any>(
                LogKeys.DRAFT_ID to draftId,
                "userId" to userId,
                "path" to "transcripts/$draftId.json",
                "exceptionType" to e.javaClass.name
            )

            if (e is com.google.firebase.storage.StorageException) {
                extraParams["errorCode"] = e.errorCode
                extraParams["httpCode"] = e.httpResultCode
                extraParams["message"] = e.message ?: "null"
                extraParams["localizedMessage"] = e.localizedMessage ?: "null"
            }

            // Capture complete exception chain
            val exceptionChain = mutableListOf<Map<String, String>>()
            var currentCause: Throwable? = e
            while (currentCause != null) {
                exceptionChain.add(
                    mapOf(
                        "class" to currentCause.javaClass.name,
                    "message" to (currentCause.message ?: "null"),
                    "stackTrace" to currentCause.stackTraceToString()
                ))
                currentCause = currentCause.cause
            }
            extraParams["exceptionChain"] = exceptionChain
            
            diagnosticLogger.error(DiagnosticCategory.STORAGE, "TRANSCRIPT_UPLOAD_FAILED", extraParams, e)
            Result.failure(e)
        }
    }

    /**
     * LEGACY COMPATIBILITY: Fetches a transcript from Firebase Storage.
     * Remove after legacy transcript support is retired.
     */
    suspend fun fetchTranscript(url: String): Result<List<TranscriptSegment>> = withContext(Dispatchers.IO) {
        try {
            val ref = storage.getReferenceFromUrl(url)
            val bytes = ref.getBytes(1024 * 1024).await() // 1MB limit for transcript JSON
            val json = String(bytes)
            val transcript = kotlinx.serialization.json.Json.decodeFromString<List<TranscriptSegment>>(json)
            Result.success(transcript)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.STORAGE, "TRANSCRIPT_FETCH_FAILED", mapOf("url" to url), e)
            Result.failure(e)
        }
    }

    /**
     * Renames a published artifact in Firestore.
     * Includes validation, history tracking, and local sync.
     */
    suspend fun renamePublishedArtifact(artifactId: String, newTitle: String): Result<Unit> = withContext(Dispatchers.IO) {
        val trimmedTitle = newTitle.trim()
        if (trimmedTitle.isEmpty() || trimmedTitle.length > 70) {
            return@withContext Result.failure(IllegalArgumentException("Title must be between 1 and 70 characters"))
        }

        return@withContext try {
            val docRef = firestore.collection("artifacts").document(artifactId)
            
            firestore.runTransaction { transaction ->
                val snapshot = transaction[docRef]
                val currentTitle = snapshot.getString("title") ?: ""
                
                if (currentTitle != trimmedTitle) {
                    val history = snapshot["titleHistory"] as? List<*>
                    val newHistory = (history?.filterIsInstance<String>() ?: emptyList()) + currentTitle
                    
                    transaction.update(docRef, "title", trimmedTitle)
                    transaction.update(docRef, "titleHistory", newHistory.distinct().takeLast(5))
                }
            }.await()

            // Sync with local draft if it exists
            draftDao.get().internalGetDraftByArtifactIdAgnostic(artifactId)?.let { draft ->
                draftDao.get().updateTitle(draft.id, draft.userId, trimmedTitle)
                
                // R089: Sync metadata to filesystem manifest for recovery resilience
                localDraftManager.writeManifest(
                    draftId = draft.id,
                    userId = draft.userId,
                    createdAt = draft.createdAt,
                    mimeType = draft.mimeType,
                    title = trimmedTitle,
                    emotion = draft.emotion
                ).onFailure { e ->
                    Log.w("ArtifactRepository", "Failed to sync manifest for draft ${draft.id}", e)
                }
            }

            // Sync with local ArtifactEntity cache
            artifactDao.get().getArtifactById(artifactId)?.let { entity ->
                artifactDao.get().insertAll(listOf(entity.copy(title = trimmedTitle, lastUpdated = System.currentTimeMillis())))
            }

            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "ARTIFACT_RENAME_FAILED", mapOf(LogKeys.ARTIFACT_ID to artifactId), e)
            Result.failure(e)
        }
    }

    /**
     * Determines if the current authenticated user has administrative privileges.
     * Bridge to ArtifactModerationRepository.
     */
    suspend fun isCurrentUserAdmin(): Boolean = moderationRepository.get().isCurrentUserAdmin()

    /**
     * Authoritatively performs remote deletion of a published artifact via the deleteArtifact Callable Cloud Function.
     * The Cloud Function resolves server-side ownership (canonical userId, persona_mapping, identity_history)
     * and sets status = DELETED via Admin SDK, triggering onArtifactCleanupTrigger for cascading physical purge.
     * Local asset & Room DB cleanup is handled by the ArtifactCleanupManager pipeline.
     */
    suspend fun performRemoteDelete(artifactId: String): Result<Unit> = withContext(Dispatchers.IO) {
        return@withContext try {
            val currentUserId = auth.currentUser?.uid ?: return@withContext Result.failure(Exception("Unauthenticated"))

            val data = hashMapOf("artifactId" to artifactId)

            try {
                functions
                    .getHttpsCallable("deleteArtifact")
                    .call(data)
                    .await()
            } catch (e: Exception) {
                val isNotFound = (e as? FirebaseFunctionsException)?.code?.name == "NOT_FOUND" ||
                        e.message?.contains("NOT_FOUND", ignoreCase = true) == true
                val isPermDenied = (e as? FirebaseFunctionsException)?.code?.name == "PERMISSION_DENIED" ||
                        e.message?.contains("Unauthorized", ignoreCase = true) == true ||
                        e.message?.contains("PERMISSION_DENIED", ignoreCase = true) == true

                if (isNotFound) {
                    diagnosticLogger.warn(DiagnosticCategory.FIRESTORE, "ARTIFACT_DELETE_NOT_FOUND", mapOf(LogKeys.ARTIFACT_ID to artifactId))
                    return@withContext Result.success(Unit)
                }
                if (isPermDenied) {
                    diagnosticLogger.warn(DiagnosticCategory.FIRESTORE, "ARTIFACT_DELETE_UNAUTHORIZED", mapOf(LogKeys.ARTIFACT_ID to artifactId, LogKeys.USER_ID to currentUserId))
                    return@withContext Result.failure(Exception("Unauthorized: You do not own this reflection"))
                }
                throw e
            }

            diagnosticLogger.info(DiagnosticCategory.FIRESTORE, "ARTIFACT_SOFT_DELETED", mapOf(LogKeys.ARTIFACT_ID to artifactId))

            // Decrement artifactsCount asynchronously
            userRepository.get().enqueueArtifactCountDecrement(currentUserId, artifactId)

            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "ARTIFACT_DELETE_FAILED", mapOf(LogKeys.ARTIFACT_ID to artifactId), e)
            Result.failure(e)
        }
    }


    companion object {
        fun isTransientError(e: Throwable): Boolean {
            return NetworkUtils.isTransientError(e)
        }
    }

    /**
     * Optimistically updates the local Room database with new author identity information.
     * This ensures the Home Feed reflects changes immediately without waiting for a full reload.
     */
    suspend fun updateLocalAuthorSnapshot(userId: String, snapshot: AuthorSnapshot, identityPropagationVersion: Long) = withContext(Dispatchers.IO) {
        try {
            artifactDao.get().updateAuthorInfo(
                userId = userId,
                anonymousId = snapshot.anonymousId,
                name = snapshot.name,
                sigil = snapshot.sigil,
                seed = snapshot.sigilSeed,
                color = snapshot.sigilColor,
                configJson = kotlinx.serialization.json.Json.encodeToString(snapshot.sigilConfig),
                identityPropagationVersion = identityPropagationVersion
            )
            diagnosticLogger.debug(DiagnosticCategory.DATABASE, "AUTHOR_SNAPSHOT_UPDATED", mapOf(LogKeys.USER_ID to userId, "propagationVersion" to identityPropagationVersion))
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.DATABASE, "AUTHOR_SNAPSHOT_UPDATE_FAILED", mapOf(LogKeys.USER_ID to userId), e)
        }
    }
}
