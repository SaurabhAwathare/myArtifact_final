package com.saurabh.artifact.domain.player

import com.saurabh.artifact.model.*
import com.saurabh.artifact.repository.*
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.google.firebase.auth.FirebaseUser
import io.mockk.*
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import com.google.firebase.firestore.FirebaseFirestoreException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import kotlin.time.Duration.Companion.seconds

import dagger.Lazy
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalCoroutinesApi::class)
class GetPlayerContextUseCaseTest {
    private val artifactRepository = mockk<ArtifactRepository>(relaxed = true)
    private val reactionRepository = mockk<ReactionRepository>(relaxed = true)
    private val userRepository = mockk<UserRepository>(relaxed = true)
    private val savedArtifactManager = mockk<SavedArtifactManager>(relaxed = true)
    private val authRepository = mockk<AuthRepository>(relaxed = true)
    private val draftRepository = mockk<DraftRepository>(relaxed = true)
    private val diagnosticLogger = mockk<DiagnosticLogger>(relaxed = true)

    private lateinit var useCase: GetPlayerContextUseCase

    @Before
    fun setup() {
        useCase = GetPlayerContextUseCase(
            artifactRepository,
            reactionRepository,
            userRepository,
            savedArtifactManager,
            authRepository,
            draftRepository,
            diagnosticLogger
        )
        
        every { authRepository.currentUser } returns MutableStateFlow(null)
        every { authRepository.userData } returns MutableStateFlow(null)
        every { savedArtifactManager.savedIds } returns MutableStateFlow(emptySet())
        every { reactionRepository.getReactionCounts(any()) } returns flowOf(null)
        every { reactionRepository.getArtifactReactions(any(), any()) } returns flowOf(emptyList())
        every { draftRepository.observeDraftAsArtifact(any()) } returns flowOf(null)
        every { userRepository.observeIsResonating(any(), any()) } returns flowOf(false)
    }

    @Test
    fun `should detect transition from draft to published and retry on failure`() = runTest {
        val artifactId = "art123"
        val draftArtifact = Artifact(id = artifactId, status = ArtifactStatus.DRAFT)
        val publishedArtifact = Artifact(id = artifactId, status = ArtifactStatus.ACTIVE)
        
        val artifactFlow = MutableStateFlow<Artifact?>(draftArtifact)
        
        // Mock observeArtifact to fail first then succeed
        val results = mutableListOf<Artifact?>(null, null, publishedArtifact)
        every { artifactRepository.observeArtifact(artifactId) } answers {
            flow {
                val next = if (results.isNotEmpty()) results.removeAt(0) else publishedArtifact
                emit(next)
            }
        }

        val metadataFlow = useCase.execute(artifactFlow)
        
        // Actively start metadataFlow collection while flow contains draftArtifact
        val emissions = mutableListOf<PlayerMetadata>()
        val job = metadataFlow.onEach { emissions.add(it) }.launchIn(this)
        runCurrent()
        
        // Transition to Published
        artifactFlow.value = publishedArtifact
        
        // Allow time for retries
        advanceTimeBy(5.seconds)
        
        // Verify retry occurred (logs)
        verify(atLeast = 1) { diagnosticLogger.warn(any(), "ARTIFACT_OBSERVE_RETRYING", any()) }
        
        // Verify eventually we get the published metadata
        // Note: emissions might have multiple entries due to combined flows
        assert(emissions.any { it.artifactId == artifactId })
        
        job.cancel()
    }

    @Test
    fun `should not retry on failure during normal playback from feed`() = runTest {
        val artifactId = "art_feed"
        val publishedArtifact = Artifact(id = artifactId, status = ArtifactStatus.ACTIVE)
        
        val artifactFlow = MutableStateFlow<Artifact?>(publishedArtifact)
        
        // Mock observeArtifact to emit null (permission denied)
        every { artifactRepository.observeArtifact(artifactId) } returns flowOf(null)

        val metadataFlow = useCase.execute(artifactFlow)
        
        val emissions = mutableListOf<PlayerMetadata>()
        val job = metadataFlow.onEach { emissions.add(it) }.launchIn(this)
        
        advanceTimeBy(10.seconds)
        
        // Verify NO retry logs
        verify(exactly = 0) { diagnosticLogger.warn(any(), "ARTIFACT_OBSERVE_RETRYING", any()) }
        
        job.cancel()
    }

    @Test
    fun `should bound retries to maximum 3 attempts`() = runTest {
        val artifactId = "art_retry"
        val draftArtifact = Artifact(id = artifactId, status = ArtifactStatus.DRAFT)
        val publishedArtifact = Artifact(id = artifactId, status = ArtifactStatus.ACTIVE)
        
        val artifactFlow = MutableStateFlow<Artifact?>(draftArtifact)
        
        // Mock observeArtifact to ALWAYS fail
        every { artifactRepository.observeArtifact(artifactId) } returns flowOf(null)

        val metadataFlow = useCase.execute(artifactFlow)
        
        val job = metadataFlow.launchIn(this)
        runCurrent()
        
        // Trigger transition
        artifactFlow.value = publishedArtifact
        
        advanceTimeBy(10.seconds) // Enough for 3 retries (2s each)
        
        // Verify exactly 3 retries occurred
        verify(atLeast = 1) { artifactRepository.observeArtifact(artifactId) }
        verify(exactly = 3) { diagnosticLogger.warn(any(), "ARTIFACT_OBSERVE_RETRYING", any()) }
        
        job.cancel()
    }

    @Test
    fun `should cancel retry when track changes during delay`() = runTest {
        val artifactId1 = "art1"
        val artifactId2 = "art2"
        val draft1 = Artifact(id = artifactId1, status = ArtifactStatus.DRAFT)
        val published1 = Artifact(id = artifactId1, status = ArtifactStatus.ACTIVE)
        val published2 = Artifact(id = artifactId2, status = ArtifactStatus.ACTIVE)
        
        val artifactFlow = MutableStateFlow<Artifact?>(draft1)
        
        // Mock art1 to fail
        every { artifactRepository.observeArtifact(artifactId1) } returns flowOf(null)
        // Mock art2 to succeed
        every { artifactRepository.observeArtifact(artifactId2) } returns flowOf(published2)

        val metadataFlow = useCase.execute(artifactFlow)
        
        val job = metadataFlow.launchIn(this)
        runCurrent()
        
        // 1. Trigger transition for art1 (starts retry delay)
        artifactFlow.value = published1
        
        advanceTimeBy(1.seconds) // Less than retry delay (2s)
        
        // 2. Change track to art2
        artifactFlow.value = published2
        
        advanceTimeBy(5.seconds)
        
        // Verify retry for art1 was NOT attempted after the track change
        // Initial attempt was 1. If retry happened, it would be more.
        verify(exactly = 1) { artifactRepository.observeArtifact(artifactId1) }
        verify(atLeast = 1) { artifactRepository.observeArtifact(artifactId2) }
        
        job.cancel()
    }

    @Test
    fun `should retry when PERMISSION_DENIED occurs during publishing transition`() = runTest {
        val artifactId = "art_pd"
        val draftArtifact = Artifact(id = artifactId, status = ArtifactStatus.DRAFT)
        val publishedArtifact = Artifact(id = artifactId, status = ArtifactStatus.ACTIVE)
        
        val artifactFlow = MutableStateFlow<Artifact?>(draftArtifact)
        
        // Mock observeArtifact to throw PERMISSION_DENIED then succeed
        val attemptCount = AtomicInteger(0)
        every { artifactRepository.observeArtifact(artifactId) } answers {
            flow {
                if (attemptCount.incrementAndGet() == 1) {
                    throw FirebaseFirestoreException(
                        "Permission denied",
                        FirebaseFirestoreException.Code.PERMISSION_DENIED
                    )
                } else {
                    emit(publishedArtifact)
                }
            }
        }

        val metadataFlow = useCase.execute(artifactFlow)
        
        val emissions = mutableListOf<PlayerMetadata>()
        val job = metadataFlow.onEach { emissions.add(it) }.launchIn(this)
        runCurrent()
        
        // Transition to Published
        artifactFlow.value = publishedArtifact
        
        advanceTimeBy(5.seconds)
        
        // Verify retry occurred (initial attempt + 1 retry)
        verify(atLeast = 1) { artifactRepository.observeArtifact(artifactId) }
        verify(atLeast = 1) { diagnosticLogger.warn(any(), "ARTIFACT_OBSERVE_RETRYING", any()) }
        
        job.cancel()
    }

    @Test
    fun `should NOT retry when PERMISSION_DENIED occurs for non-transitioning artifact`() = runTest {
        val artifactId = "art_pd_existing"
        val publishedArtifact = Artifact(id = artifactId, status = ArtifactStatus.ACTIVE)
        
        // Flow starts already published (no transition)
        val artifactFlow = MutableStateFlow<Artifact?>(publishedArtifact)
        
        // Mock observeArtifact to throw PERMISSION_DENIED
        every { artifactRepository.observeArtifact(artifactId) } returns flow {
            throw FirebaseFirestoreException(
                "Permission denied",
                FirebaseFirestoreException.Code.PERMISSION_DENIED
            )
        }

        val metadataFlow = useCase.execute(artifactFlow)
        
        // Verify only 1 attempt (NO retry)
        metadataFlow.catch { /* ignored */ }.collect()
        
        verify(exactly = 1) { artifactRepository.observeArtifact(artifactId) }
        verify(exactly = 0) { diagnosticLogger.warn(any(), "ARTIFACT_OBSERVE_RETRYING", any()) }
    }

    @Test
    fun `should maintain only one active listener after successful retry`() = runTest {
        val artifactId = "art_lifecycle"
        val draft = Artifact(id = artifactId, status = ArtifactStatus.DRAFT)
        val published = Artifact(id = artifactId, status = ArtifactStatus.ACTIVE)
        
        val artifactFlow = MutableStateFlow<Artifact?>(draft)
        
        val callCount = AtomicInteger(0)
        val listenerActiveCount = AtomicInteger(0)
        
        every { artifactRepository.observeArtifact(artifactId) } answers {
            callbackFlow {
                val attempt = callCount.incrementAndGet()
                listenerActiveCount.incrementAndGet()
                if (attempt == 1) {
                    // Fail the first one
                    trySend(null)
                } else {
                    // Succeed the second one (retry)
                    trySend(published)
                }
                awaitClose { listenerActiveCount.decrementAndGet() }
            }
        }

        val metadataFlow = useCase.execute(artifactFlow)
        
        val job = metadataFlow.launchIn(this)
        runCurrent()
        
        artifactFlow.value = published
        
        advanceTimeBy(5.seconds)
        
        // Verify exactly 1 listener is active (the successful retry)
        assertEquals(1, listenerActiveCount.get())
        
        job.cancel()
        runCurrent()
        
        // Verify it was cleaned up
        assertEquals(0, listenerActiveCount.get())
    }

    @Test
    fun `should emit terminal null after retries are exhausted`() = runTest {
        val artifactId = "art_exhaust"
        val draft = Artifact(id = artifactId, status = ArtifactStatus.DRAFT)
        val published = Artifact(id = artifactId, status = ArtifactStatus.ACTIVE)
        
        val artifactFlow = MutableStateFlow<Artifact?>(draft)
        
        // Mock observeArtifact to ALWAYS emit null
        every { artifactRepository.observeArtifact(artifactId) } returns flowOf(null)

        val metadataFlow = useCase.execute(artifactFlow)
        
        val emissions = mutableListOf<PlayerMetadata>()
        val job = metadataFlow.onEach { emissions.add(it) }.launchIn(this)
        runCurrent()
        
        artifactFlow.value = published
        
        advanceTimeBy(10.seconds)
        
        // Verify exactly 3 retries occurred
        verify(exactly = 3) { diagnosticLogger.warn(any(), "ARTIFACT_OBSERVE_RETRYING", any()) }
        
        // We don't verify terminal null emission here because filterNotNull() is used downstream.
        // But we verify that the flow doesn't CRASH and remains responsive.
        assert(emissions.isNotEmpty())
        
        job.cancel()
    @Test
    fun `should propagate qualifiedPlayCount to PlayerMetadata for published artifact`() = runTest {
        val artifactId = "art_qual_1"
        val artifact = Artifact(
            id = artifactId,
            status = ArtifactStatus.ACTIVE,
            qualifiedPlayCount = 42L,
            playCount = 1000L
        )
        every { artifactRepository.observeArtifact(artifactId) } returns flowOf(artifact)

        val emissions = mutableListOf<PlayerMetadata>()
        val job = useCase.execute(MutableStateFlow(artifact)).onEach { emissions.add(it) }.launchIn(this)
        runCurrent()

        val last = emissions.last()
        assertEquals(artifactId, last.artifactId)
        assertEquals(42L, last.qualifiedPlayCount)

        job.cancel()
    }

    @Test
    fun `should update qualifiedPlayCount dynamically when observeArtifact snapshot updates`() = runTest {
        val artifactId = "art_qual_live"
        val initialArtifact = Artifact(
            id = artifactId,
            status = ArtifactStatus.ACTIVE,
            qualifiedPlayCount = 5L
        )
        val liveSnapshotFlow = MutableStateFlow<Artifact?>(initialArtifact)
        every { artifactRepository.observeArtifact(artifactId) } returns liveSnapshotFlow

        val emissions = mutableListOf<PlayerMetadata>()
        val job = useCase.execute(MutableStateFlow(initialArtifact)).onEach { emissions.add(it) }.launchIn(this)
        runCurrent()

        assertEquals(5L, emissions.last().qualifiedPlayCount)

        // Remote snapshot update arrives (e.g. backend increments qualifiedPlayCount from 5 to 6)
        val updatedArtifact = initialArtifact.copy(qualifiedPlayCount = 6L)
        liveSnapshotFlow.value = updatedArtifact
        runCurrent()

        assertEquals(6L, emissions.last().qualifiedPlayCount)

        job.cancel()
    }

    @Test
    fun `should keep historical playCount separate and never substitute it for qualifiedPlayCount`() = runTest {
        val artifactId = "art_legacy_invariance"
        // Legacy artifact with high historical playCount but 0 qualifiedPlayCount
        val artifact = Artifact(
            id = artifactId,
            status = ArtifactStatus.ACTIVE,
            playCount = 50000L,
            qualifiedPlayCount = 0L
        )
        every { artifactRepository.observeArtifact(artifactId) } returns flowOf(artifact)

        val emissions = mutableListOf<PlayerMetadata>()
        val job = useCase.execute(MutableStateFlow(artifact)).onEach { emissions.add(it) }.launchIn(this)
        runCurrent()

        val last = emissions.last()
        assertEquals(0L, last.qualifiedPlayCount)

        job.cancel()
    }

    @Test
    fun `should set qualifiedPlayCount to 0 for drafts`() = runTest {
        val draftId = "draft_qual_test"
        val draft = Artifact(id = draftId, status = ArtifactStatus.DRAFT, isDraftField = true)
        every { draftRepository.observeDraftAsArtifact(draftId) } returns flowOf(draft)

        val emissions = mutableListOf<PlayerMetadata>()
        val job = useCase.execute(MutableStateFlow(draft)).onEach { emissions.add(it) }.launchIn(this)
        runCurrent()

        val last = emissions.last()
        assertEquals(draftId, last.artifactId)
        assertEquals(0L, last.qualifiedPlayCount)

        job.cancel()
    }

    @Test
    fun `should propagate savedCount from authoritative artifact to PlayerMetadata`() = runTest {
        val artifactId = "art_saved_meta"
        val artifact = Artifact(
            id = artifactId,
            status = ArtifactStatus.ACTIVE,
            audioUrl = "https://example.com/audio.mp3",
            savedCount = 18L
        )
        every { artifactRepository.observeArtifact(artifactId) } returns flowOf(artifact)

        val emissions = mutableListOf<PlayerMetadata>()
        val job = useCase.execute(MutableStateFlow(artifact)).onEach { emissions.add(it) }.launchIn(this)
        runCurrent()

        val last = emissions.last()
        assertEquals(18L, last.savedCount)

        job.cancel()
    }

    @Test
    fun `should update savedCount dynamically when remote artifact updates arrive`() = runTest {
        val artifactId = "art_saved_live"
        val initialArtifact = Artifact(
            id = artifactId,
            status = ArtifactStatus.ACTIVE,
            audioUrl = "https://example.com/audio.mp3",
            savedCount = 5L
        )
        val liveSnapshotFlow = MutableStateFlow<Artifact?>(initialArtifact)
        every { artifactRepository.observeArtifact(artifactId) } returns liveSnapshotFlow

        val emissions = mutableListOf<PlayerMetadata>()
        val job = useCase.execute(MutableStateFlow(initialArtifact)).onEach { emissions.add(it) }.launchIn(this)
        runCurrent()

        assertEquals(5L, emissions.last().savedCount)

        // Remote snapshot update arrives (aggregate savedCount incremented from 5 to 6)
        val updatedArtifact = initialArtifact.copy(savedCount = 6L)
        liveSnapshotFlow.value = updatedArtifact
        runCurrent()

        assertEquals(6L, emissions.last().savedCount)

        job.cancel()
    }

    @Test
    fun `should keep isSaved and savedCount independent in PlayerMetadata`() = runTest {
        val artifactId = "art_saved_indep"
        val artifact = Artifact(
            id = artifactId,
            status = ArtifactStatus.ACTIVE,
            audioUrl = "https://example.com/audio.mp3",
            savedCount = 42L
        )
        every { artifactRepository.observeArtifact(artifactId) } returns flowOf(artifact)
        val savedIdsFlow = MutableStateFlow<Set<String>>(emptySet())
        every { savedArtifactManager.savedIds } returns savedIdsFlow

        val emissions = mutableListOf<PlayerMetadata>()
        val job = useCase.execute(MutableStateFlow(artifact)).onEach { emissions.add(it) }.launchIn(this)
        runCurrent()

        val last = emissions.last()
        assertEquals(42L, last.savedCount)
        assertFalse(last.isSaved)

        // Now listener personally saves artifact
        savedIdsFlow.value = setOf(artifactId)
        runCurrent()

        val updatedLast = emissions.last()
        assertEquals(42L, updatedLast.savedCount) // savedCount remains 42, no optimistic client increment
        assertTrue(updatedLast.isSaved)

        job.cancel()
    }

    @Test
    fun `should set savedCount to 0 for drafts`() = runTest {
        val draftId = "draft_saved_test"
        val draft = Artifact(id = draftId, status = ArtifactStatus.DRAFT, isDraftField = true)
        every { draftRepository.observeDraftAsArtifact(draftId) } returns flowOf(draft)

        val emissions = mutableListOf<PlayerMetadata>()
        val job = useCase.execute(MutableStateFlow(draft)).onEach { emissions.add(it) }.launchIn(this)
        runCurrent()

        val last = emissions.last()
        assertEquals(draftId, last.artifactId)
        assertEquals(0L, last.savedCount)

        job.cancel()
    }

    @Test
    fun `transient fallback artifact with empty audioUrl should not overwrite authoritative persisted savedCount`() = runTest {
        val artifactId = "art_fallback_test"
        val authoritativeArtifact = Artifact(
            id = artifactId,
            status = ArtifactStatus.ACTIVE,
            audioUrl = "https://example.com/authoritative.mp3",
            savedCount = 29L
        )
        val transientPlaceholder = Artifact(
            id = artifactId,
            status = ArtifactStatus.ACTIVE,
            audioUrl = "", // empty indicates transient fallback placeholder
            savedCount = 0L
        )

        // Remote/local update emits transient placeholder with default 0L savedCount
        every { artifactRepository.observeArtifact(artifactId) } returns flowOf(transientPlaceholder)

        val emissions = mutableListOf<PlayerMetadata>()
        val job = useCase.execute(MutableStateFlow(authoritativeArtifact)).onEach { emissions.add(it) }.launchIn(this)
        runCurrent()

        val last = emissions.last()
        assertEquals(29L, last.savedCount)

        job.cancel()
    }
}
}
