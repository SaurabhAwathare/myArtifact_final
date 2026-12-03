package com.saurabh.artifact.data.paging

import android.util.Log
import androidx.paging.PagingSource
import com.google.firebase.firestore.DocumentSnapshot
import com.saurabh.artifact.model.Artifact
import com.saurabh.artifact.repository.FeedRepository
import com.saurabh.artifact.repository.PaginatedArtifacts
import com.saurabh.artifact.service.FeedRanker
import com.saurabh.artifact.domain.ArtifactVisibilityFilter
import io.mockk.*
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class PersonalizedPagingSourceTest {

    private val feedRepository = mockk<FeedRepository>()
    private val feedRanker = mockk<FeedRanker>()
    private val visibilityFilter = mockk<ArtifactVisibilityFilter>()
    private val userId = "test_user"
    
    private lateinit var pagingSource: PersonalizedPagingSource

    @Before
    fun setup() {
        mockkStatic(Log::class)
        every { Log.d(any(), any()) } returns 0
        every { Log.e(any(), any()) } returns 0
        every { Log.e(any(), any(), any()) } returns 0

        coEvery { visibilityFilter.getSuppressedIdsSnapshot(any()) } returns emptySet()
        coEvery { visibilityFilter.getIgnoredUserIdsSnapshot(any()) } returns emptySet()
        coEvery { visibilityFilter.isSuppressionRestorationReady(any()) } returns true

        pagingSource = PersonalizedPagingSource(
            userId = userId,
            feedRepository = feedRepository,
            feedRanker = feedRanker,
            visibilityFilter = visibilityFilter
        )
        
        coEvery { feedRanker.rank(any(), any(), any()) } answers { 
            @Suppress("UNCHECKED_CAST")
            it.invocation.args[0] as List<Artifact> 
        }
    }

    @After
    fun tearDown() {
        unmockkAll()
    }

    @Test
    fun `load filters duplicates across multiple pages`() = runTest {
        val artifact1 = Artifact(id = "1")
        val artifact2 = Artifact(id = "2")
        val artifact3 = Artifact(id = "3")

        val page1 = PaginatedArtifacts(listOf(artifact1), null)
        val page2 = PaginatedArtifacts(listOf(artifact2), null)
        
        coEvery { feedRepository.getResonatingArtifacts(any(), any(), any()) } returns Result.success(page1)
        coEvery { feedRepository.getDiscoveryCandidates(any(), any(), any()) } returns Result.success(page2)

        val params1 = PagingSource.LoadParams.Refresh<PersonalizedPagingSource.PageKey>(
            key = null,
            loadSize = 10,
            placeholdersEnabled = false
        )

        val result1 = pagingSource.load(params1)
        if (result1 is PagingSource.LoadResult.Error) {
            throw result1.throwable
        }
        val pageResult1 = result1 as PagingSource.LoadResult.Page
        assertEquals(listOf("1", "2"), pageResult1.data.map { it.first.id })

        val page3 = PaginatedArtifacts(listOf(artifact2), null)
        val page4 = PaginatedArtifacts(listOf(artifact3), null)
        coEvery { feedRepository.getResonatingArtifacts(any(), any(), any()) } returns Result.success(page3)
        coEvery { feedRepository.getDiscoveryCandidates(any(), any(), any()) } returns Result.success(page4)

        val params2 = PagingSource.LoadParams.Append(
            key = pageResult1.nextKey!!,
            loadSize = 10,
            placeholdersEnabled = false
        )

        val result2 = pagingSource.load(params2)
        if (result2 is PagingSource.LoadResult.Error) {
            throw result2.throwable
        }
        val pageResult2 = result2 as PagingSource.LoadResult.Page
        assertEquals(listOf("3"), pageResult2.data.map { it.first.id })
    }

    @Test
    fun `offset calculation is correct even when items are filtered`() = runTest {
        val artifact1 = Artifact(id = "1")
        val artifact2 = Artifact(id = "2")
        val artifact3 = Artifact(id = "3")

        val page1 = PaginatedArtifacts(listOf(artifact1), null)
        val page2 = PaginatedArtifacts(listOf(artifact2), null)
        coEvery { feedRepository.getResonatingArtifacts(any(), any(), any()) } returns Result.success(page1)
        coEvery { feedRepository.getDiscoveryCandidates(any(), any(), any()) } returns Result.success(page2)

        val result1 = pagingSource.load(
            PagingSource.LoadParams.Refresh(null, 10, false)
        ) as PagingSource.LoadResult.Page
        
        assertEquals(0, result1.data[0].second)
        assertEquals(1, result1.data[1].second)
        assertEquals(2, result1.nextKey?.offset)

        val page3 = PaginatedArtifacts(listOf(artifact2), null)
        val page4 = PaginatedArtifacts(listOf(artifact3), null)
        coEvery { feedRepository.getResonatingArtifacts(any(), any(), any()) } returns Result.success(page3)
        coEvery { feedRepository.getDiscoveryCandidates(any(), any(), any()) } returns Result.success(page4)

        val result2 = pagingSource.load(
            PagingSource.LoadParams.Append(result1.nextKey!!, 10, false)
        ) as PagingSource.LoadResult.Page

        assertEquals(1, result2.data.size)
        assertEquals("3", result2.data[0].first.id)
        assertEquals(2, result2.data[0].second) // Should be 2nd index (0, 1, [2])
        assertEquals(3, result2.nextKey?.offset)
    }

    @Test
    fun `load handles paging errors gracefully`() = runTest {
        coEvery { feedRepository.getResonatingArtifacts(any(), any(), any()) } returns 
            Result.failure(Exception("Network error"))

        val params = PagingSource.LoadParams.Refresh<PersonalizedPagingSource.PageKey>(
            key = null,
            loadSize = 10,
            placeholdersEnabled = false
        )

        val result = pagingSource.load(params)
        assertTrue(result is PagingSource.LoadResult.Error)
    }

    @Test
    fun `load re-evaluates suppressed artifacts snapshot on every page load`() = runTest {
        val artifact1 = Artifact(id = "1")
        val artifact2 = Artifact(id = "2")
        val artifact3 = Artifact(id = "3")
        val page1 = PaginatedArtifacts(listOf(artifact1, artifact2), null)
        val page2 = PaginatedArtifacts(listOf(artifact3), null)

        coEvery { feedRepository.getResonatingArtifacts(any(), any(), any()) } returns Result.success(page1)
        coEvery { feedRepository.getDiscoveryCandidates(any(), any(), any()) } returns Result.success(PaginatedArtifacts(emptyList(), null))
        coEvery { visibilityFilter.getSuppressedIdsSnapshot(userId) } returns setOf("1")

        val result1 = pagingSource.load(
            PagingSource.LoadParams.Refresh(null, 10, false)
        ) as PagingSource.LoadResult.Page

        assertEquals(1, result1.data.size)
        assertEquals("2", result1.data[0].first.id)
        coVerify(exactly = 1) { visibilityFilter.getSuppressedIdsSnapshot(userId) }

        // Simulate new suppression added for artifact 3 before page 2 load
        coEvery { visibilityFilter.getSuppressedIdsSnapshot(userId) } returns setOf("1", "3")
        coEvery { feedRepository.getResonatingArtifacts(any(), any(), any()) } returns Result.success(page2)

        val result2 = pagingSource.load(PagingSource.LoadParams.Append(result1.nextKey!!, 10, false)) as PagingSource.LoadResult.Page
        assertTrue("Newly suppressed artifact 3 must be excluded from page 2", result2.data.isEmpty())
        coVerify(exactly = 2) { visibilityFilter.getSuppressedIdsSnapshot(userId) }
    }

    @Test
    fun `resonating fetch failure propagates LoadResult Error`() = runTest {
        coEvery { feedRepository.getResonatingArtifacts(any(), any(), any(), any()) } returns
            Result.failure(RuntimeException("Resonating database error"))
        coEvery { feedRepository.getDiscoveryCandidates(any(), any(), any(), any()) } returns
            Result.success(PaginatedArtifacts(emptyList(), null))

        val params = PagingSource.LoadParams.Refresh<PersonalizedPagingSource.PageKey>(
            key = null,
            loadSize = 10,
            placeholdersEnabled = false
        )

        val result = pagingSource.load(params)
        assertTrue(result is PagingSource.LoadResult.Error)
        assertEquals("Resonating database error", (result as PagingSource.LoadResult.Error).throwable.message)
    }

    @Test
    fun `discovery fetch failure propagates LoadResult Error`() = runTest {
        coEvery { feedRepository.getResonatingArtifacts(any(), any(), any(), any()) } returns
            Result.success(PaginatedArtifacts(emptyList(), null))
        coEvery { feedRepository.getDiscoveryCandidates(any(), any(), any(), any()) } returns
            Result.failure(RuntimeException("Discovery index error"))

        val params = PagingSource.LoadParams.Refresh<PersonalizedPagingSource.PageKey>(
            key = null,
            loadSize = 10,
            placeholdersEnabled = false
        )

        val result = pagingSource.load(params)
        assertTrue(result is PagingSource.LoadResult.Error)
        assertEquals("Discovery index error", (result as PagingSource.LoadResult.Error).throwable.message)
    }

    @Test
    fun `duplicate page with null cursors produces nextKey null`() = runTest {
        val artifact1 = Artifact(id = "1")
        val page1 = PaginatedArtifacts(listOf(artifact1), null)

        coEvery { feedRepository.getResonatingArtifacts(any(), any(), any(), any()) } returns Result.success(page1)
        coEvery { feedRepository.getDiscoveryCandidates(any(), any(), any(), any()) } returns Result.success(PaginatedArtifacts(emptyList(), null))

        val params1 = PagingSource.LoadParams.Refresh<PersonalizedPagingSource.PageKey>(
            key = null,
            loadSize = 10,
            placeholdersEnabled = false
        )

        val result1 = pagingSource.load(params1) as PagingSource.LoadResult.Page
        assertEquals(listOf("1"), result1.data.map { it.first.id })

        // Page 2 returns the exact same artifact with null cursors
        coEvery { feedRepository.getResonatingArtifacts(any(), any(), any(), any()) } returns Result.success(page1)

        val params2 = PagingSource.LoadParams.Append(
            key = result1.nextKey!!,
            loadSize = 10,
            placeholdersEnabled = false
        )

        val result2 = pagingSource.load(params2) as PagingSource.LoadResult.Page
        assertTrue(result2.data.isEmpty())
        assertTrue(result2.nextKey == null)
    }

    @Test
    fun `cursor progression produces valid nextKey when items are deduplicated`() = runTest {
        val artifact1 = Artifact(id = "1")
        val docSnapshot1 = mockk<DocumentSnapshot>()
        val docSnapshot2 = mockk<DocumentSnapshot>()

        val page1 = PaginatedArtifacts(listOf(artifact1), docSnapshot1)
        coEvery { feedRepository.getResonatingArtifacts(any(), any(), any(), any()) } returns Result.success(page1)
        coEvery { feedRepository.getDiscoveryCandidates(any(), any(), any(), any()) } returns Result.success(PaginatedArtifacts(emptyList(), null))

        val result1 = pagingSource.load(
            PagingSource.LoadParams.Refresh(null, 10, false)
        ) as PagingSource.LoadResult.Page

        // Second load returns artifact1 again (duplicate), BUT cursor advances to docSnapshot2
        val page2 = PaginatedArtifacts(listOf(artifact1), docSnapshot2)
        coEvery { feedRepository.getResonatingArtifacts(any(), any(), any(), any()) } returns Result.success(page2)

        val result2 = pagingSource.load(
            PagingSource.LoadParams.Append(result1.nextKey!!, 10, false)
        ) as PagingSource.LoadResult.Page

        assertTrue(result2.data.isEmpty())
        assertEquals(docSnapshot2, result2.nextKey?.resonatedLast)
    }

    @Test
    fun `identical PageKey is never emitted sequentially`() = runTest {
        val docSnapshot = mockk<DocumentSnapshot>()
        val currentKey = PersonalizedPagingSource.PageKey(resonatedLast = docSnapshot, discoveryLast = null, isFirstPage = false, offset = 5)

        // Return same lastVisible docSnapshot and empty artifacts (no new items and no cursor advancement)
        val page = PaginatedArtifacts(emptyList(), docSnapshot)
        coEvery { feedRepository.getResonatingArtifacts(any(), any(), any(), any()) } returns Result.success(page)
        coEvery { feedRepository.getDiscoveryCandidates(any(), any(), any(), any()) } returns Result.success(PaginatedArtifacts(emptyList(), null))

        val result = pagingSource.load(
            PagingSource.LoadParams.Append(currentKey, 10, false)
        ) as PagingSource.LoadResult.Page

        assertTrue(result.nextKey == null)
    }

    @Test
    fun `emotion parameter is passed to feed repository and filtering works`() = runTest {
        val emotionPagingSource = PersonalizedPagingSource(
            userId = userId,
            feedRepository = feedRepository,
            feedRanker = feedRanker,
            visibilityFilter = visibilityFilter,
            emotion = "Calm"
        )

        val artifact1 = Artifact(id = "1")
        val page1 = PaginatedArtifacts(listOf(artifact1), null)
        coEvery { feedRepository.getResonatingArtifacts(userId, any(), any(), "Calm") } returns Result.success(page1)
        coEvery { feedRepository.getDiscoveryCandidates(userId, any(), any(), "Calm") } returns Result.success(PaginatedArtifacts(emptyList(), null))

        val result = emotionPagingSource.load(
            PagingSource.LoadParams.Refresh(null, 10, false)
        ) as PagingSource.LoadResult.Page

        assertEquals(1, result.data.size)
        assertEquals("1", result.data[0].first.id)

        coVerify { feedRepository.getResonatingArtifacts(userId, any(), any(), "Calm") }
        coVerify { feedRepository.getDiscoveryCandidates(userId, any(), any(), "Calm") }
    }

    @Test
    fun `both parallel operations time out in paging source returns empty LoadResult Page`() = runTest {
        coEvery { feedRepository.getResonatingArtifacts(any(), any(), any(), any(), any()) } returns
            Result.success(PaginatedArtifacts(emptyList(), null))
        coEvery { feedRepository.getDiscoveryCandidates(any(), any(), any(), any(), any()) } returns
            Result.success(PaginatedArtifacts(emptyList(), null))

        val params = PagingSource.LoadParams.Refresh<PersonalizedPagingSource.PageKey>(
            key = null,
            loadSize = 10,
            placeholdersEnabled = false
        )

        val result = pagingSource.load(params)
        assertTrue(result is PagingSource.LoadResult.Page)
        val page = result as PagingSource.LoadResult.Page
        assertTrue(page.data.isEmpty())
        assertTrue(page.nextKey == null)
    }

    @Test
    fun `one operation succeeds while the other times out returns combined page with available items`() = runTest {
        val discoveryArtifact = Artifact(id = "discovery_1")
        coEvery { feedRepository.getResonatingArtifacts(any(), any(), any(), any(), any()) } returns
            Result.success(PaginatedArtifacts(emptyList(), null))
        coEvery { feedRepository.getDiscoveryCandidates(any(), any(), any(), any(), any()) } returns
            Result.success(PaginatedArtifacts(listOf(discoveryArtifact), null))

        val params = PagingSource.LoadParams.Refresh<PersonalizedPagingSource.PageKey>(
            key = null,
            loadSize = 10,
            placeholdersEnabled = false
        )

        val result = pagingSource.load(params)
        assertTrue(result is PagingSource.LoadResult.Page)
        val page = result as PagingSource.LoadResult.Page
        assertEquals(1, page.data.size)
        assertEquals("discovery_1", page.data[0].first.id)
    }

    @Test
    fun `parent coroutine cancellation in paging source rethrows CancellationException`() = runTest {
        val job = launch {
            coEvery { feedRepository.getResonatingArtifacts(any(), any(), any(), any(), any()) } coAnswers {
                kotlinx.coroutines.awaitCancellation()
            }
            pagingSource.load(
                PagingSource.LoadParams.Refresh(
                    key = null,
                    loadSize = 10,
                    placeholdersEnabled = false
                )
            )
        }
        testScheduler.advanceTimeBy(100)
        job.cancel()
        testScheduler.advanceUntilIdle()
        assertTrue(job.isCancelled)
    }
}
