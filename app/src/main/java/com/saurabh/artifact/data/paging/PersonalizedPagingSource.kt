package com.saurabh.artifact.data.paging

import androidx.paging.PagingSource
import androidx.paging.PagingState
import com.saurabh.artifact.diagnostics.ArtifactLogger
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.google.firebase.firestore.DocumentSnapshot
import com.saurabh.artifact.model.Artifact
import com.saurabh.artifact.repository.FeedRepository
import com.saurabh.artifact.service.FeedRanker
import com.saurabh.artifact.domain.ArtifactVisibilityFilter
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext

class PersonalizedPagingSource(
    private val userId: String,
    private val feedRepository: FeedRepository,
    private val feedRanker: FeedRanker,
    private val visibilityFilter: ArtifactVisibilityFilter,
    private val emotion: String? = null,
) : PagingSource<PersonalizedPagingSource.PageKey, Pair<Artifact, Int>>() {

    private val emittedIds = mutableSetOf<String>()

    data class PageKey(
        val resonatedLast: DocumentSnapshot? = null,
        val discoveryLast: DocumentSnapshot? = null,
        val isFirstPage: Boolean = false,
        val offset: Int = 0
    )

    override fun getRefreshKey(state: PagingState<PageKey, Pair<Artifact, Int>>): PageKey? {
        return null // Always refresh from start
    }

    override suspend fun load(params: LoadParams<PageKey>): LoadResult<PageKey, Pair<Artifact, Int>> {
        return withContext(Dispatchers.IO) {
            try {
                val isReady = visibilityFilter.isSuppressionRestorationReady(userId)
                ArtifactLogger.i(DiagnosticCategory.FEED, "PAGING_SOURCE_STARTING_LOAD", mapOf("userId" to userId))
                if (!isReady) {
                    ArtifactLogger.i(DiagnosticCategory.FEED, "PAGING_SOURCE_LOAD_BLOCKED", mapOf("userId" to userId, "reason" to "Suppression restoration not ready"))
                    val state = visibilityFilter.getSuppressionRestorationState(userId)
                    val error = if (state is com.saurabh.artifact.repository.SuppressionRestorationState.Failed && state.userId == userId) {
                        state.error
                    } else {
                        com.saurabh.artifact.model.AppError.SuppressionRestorationPendingException("Suppression restoration in progress for user $userId")
                    }
                    return@withContext LoadResult.Error(error)
                }

                val key = params.key ?: PageKey(isFirstPage = true)
                val pageSize = maxOf(1, params.loadSize / 2) // Split between two sources

                val (resonatedResult, discoveryResult) = coroutineScope {
                    val resonatedDeferred = async {
                        feedRepository.getResonatingArtifacts(
                            userId = userId,
                            limit = pageSize,
                            lastVisible = key.resonatedLast,
                            emotion = emotion
                        )
                    }
                    val discoveryDeferred = async {
                        feedRepository.getDiscoveryCandidates(
                            userId = userId,
                            limit = pageSize,
                            lastVisible = key.discoveryLast,
                            emotion = emotion
                        )
                    }
                    resonatedDeferred.await().getOrThrow() to discoveryDeferred.await().getOrThrow()
                }

                ArtifactLogger.i(DiagnosticCategory.FEED, "PAGING_SOURCE_LOAD", mapOf("offset" to key.offset, "resonatedCount" to resonatedResult.artifacts.size, "discoveryCount" to discoveryResult.artifacts.size))

                val suppressed = visibilityFilter.getSuppressedIdsSnapshot(userId)
                val ignored = visibilityFilter.getIgnoredUserIdsSnapshot(userId)

                val combined = (resonatedResult.artifacts + discoveryResult.artifacts)
                    .asSequence()
                    .filter { (it.id !in emittedIds) && (it.id !in suppressed) && (it.author.anonymousId !in ignored) }
                    .distinctBy { it.id }
                    .toList()

                emittedIds.addAll(combined.map { it.id })

                ArtifactLogger.i(DiagnosticCategory.FEED, "PAGING_SOURCE_COMBINED", mapOf("count" to combined.size))

                val ranked = if (combined.isNotEmpty()) {
                    feedRanker.rank(combined, user = null, currentMood = emotion)
                } else {
                    emptyList()
                }

                val resonatedLast = resonatedResult.lastVisible ?: key.resonatedLast
                val discoveryLast = discoveryResult.lastVisible ?: key.discoveryLast

                val cursorAdvanced = (resonatedLast != key.resonatedLast) || (discoveryLast != key.discoveryLast)
                val hasNewItems = ranked.isNotEmpty()

                val candidateNextKey = if (resonatedResult.artifacts.isEmpty() && discoveryResult.artifacts.isEmpty()) {
                    null
                } else if (!hasNewItems && !cursorAdvanced) {
                    null
                } else {
                    PageKey(
                        resonatedLast = resonatedLast,
                        discoveryLast = discoveryLast,
                        isFirstPage = false,
                        offset = key.offset + ranked.size
                    )
                }

                val nextKey = if (candidateNextKey == key) null else candidateNextKey

                android.util.Log.e("PAGING_TEST", "PAGING_SOURCE_RESULT: combined=${combined.size}, ranked=${ranked.size}")
                ArtifactLogger.i(DiagnosticCategory.FEED, "PAGING_SOURCE_PAGE_EMITTED", mapOf("rankedCount" to ranked.size))

                LoadResult.Page(
                    data = ranked.mapIndexed { i, artifact -> artifact to (key.offset + i) },
                    prevKey = null,
                    nextKey = nextKey
                )
            } catch (e: kotlinx.coroutines.CancellationException) {
                android.util.Log.e("PAGING_TEST", "PAGING_SOURCE_LOAD_CANCELLED: userId=$userId")
                ArtifactLogger.w(DiagnosticCategory.FEED, "PAGING_SOURCE_LOAD_CANCELLED", mapOf("userId" to userId))
                throw e
            } catch (e: Exception) {
                android.util.Log.e("PAGING_TEST", "PAGING_SOURCE_LOAD_ERROR", e)
                ArtifactLogger.e(DiagnosticCategory.FEED, "PAGING_SOURCE_LOAD_ERROR", mapOf("userId" to userId), e)
                LoadResult.Error(e)
            }
        }
    }
}
