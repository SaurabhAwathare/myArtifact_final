package com.saurabh.artifact.repository

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.work.testing.WorkManagerTestInitHelper
import com.google.firebase.firestore.FirebaseFirestore
import com.saurabh.artifact.data.local.InteractionAction
import com.saurabh.artifact.data.local.InteractionType
import com.saurabh.artifact.data.local.PendingInteractionDao
import com.saurabh.artifact.data.local.PendingInteractionEntity
import com.saurabh.artifact.diagnostics.ArtifactLogger
import com.saurabh.artifact.diagnostics.TestNoOpDiagnosticLogger
import com.saurabh.artifact.domain.artifact.ArtifactOwnershipAuthority
import com.saurabh.artifact.model.ReactionType
import io.mockk.*
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class ReactionRepositoryTest {

    private lateinit var context: Context
    private val firestore = mockk<FirebaseFirestore>(relaxed = true)
    private val pendingInteractionDao = mockk<PendingInteractionDao>(relaxed = true)
    private val ownershipAuthority = mockk<ArtifactOwnershipAuthority>(relaxed = true)

    private lateinit var repository: ReactionRepository

    @Before
    fun setup() {
        context = ApplicationProvider.getApplicationContext()
        WorkManagerTestInitHelper.initializeTestWorkManager(context)
        ArtifactLogger.init(TestNoOpDiagnosticLogger)
        repository = ReactionRepository(
            context = context,
            firestore = firestore,
            pendingInteractionDao = { pendingInteractionDao },
            ownershipAuthority = { ownershipAuthority }
        )
    }

    @After
    fun tearDown() {
        clearAllMocks()
    }

    @Test
    fun `reactToArtifact rejects self-reaction on owned artifact`() = runBlocking {
        val artifactId = "art_owner_1"
        val userId = "user_owner_1"
        coEvery { ownershipAuthority.isOwnerResult(artifactId, userId) } returns Result.success(true)

        val result = repository.reactToArtifact(artifactId, userId, ReactionType.RESPECTFUL_DISAGREEMENT)

        assertTrue(result.isFailure)
        assertTrue(result.exceptionOrNull() is IllegalArgumentException)
        coVerify(exactly = 0) { pendingInteractionDao.replacePendingInteraction(any()) }
    }

    @Test
    fun `reactToArtifact enqueues DISAGREE reaction for non-owned artifact`() = runBlocking {
        val artifactId = "art_listener_1"
        val userId = "user_listener_1"
        coEvery { ownershipAuthority.isOwnerResult(artifactId, userId) } returns Result.success(false)

        val pendingSlot = slot<PendingInteractionEntity>()
        coEvery { pendingInteractionDao.replacePendingInteraction(capture(pendingSlot)) } returns Unit

        val result = repository.reactToArtifact(artifactId, userId, ReactionType.RESPECTFUL_DISAGREEMENT)

        assertTrue(result.isSuccess)
        assertTrue(pendingSlot.isCaptured)
        val entity = pendingSlot.captured
        assertEquals(userId, entity.userId)
        assertEquals(artifactId, entity.artifactId)
        assertEquals(InteractionType.REACTION, entity.interactionType)
        assertEquals(InteractionAction.ADD, entity.action)
        assertEquals("respectfully_disagree", entity.metadata)
    }

    @Test
    fun `removeReaction enqueues REMOVE interaction`() = runBlocking {
        val artifactId = "art_listener_1"
        val userId = "user_listener_1"

        val pendingSlot = slot<PendingInteractionEntity>()
        coEvery { pendingInteractionDao.replacePendingInteraction(capture(pendingSlot)) } returns Unit

        val result = repository.removeReaction(artifactId, userId)

        assertTrue(result.isSuccess)
        assertTrue(pendingSlot.isCaptured)
        val entity = pendingSlot.captured
        assertEquals(userId, entity.userId)
        assertEquals(artifactId, entity.artifactId)
        assertEquals(InteractionType.REACTION, entity.interactionType)
        assertEquals(InteractionAction.REMOVE, entity.action)
    }
}
