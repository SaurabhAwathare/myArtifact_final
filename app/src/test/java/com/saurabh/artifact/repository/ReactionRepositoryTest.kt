package com.saurabh.artifact.repository

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.work.testing.WorkManagerTestInitHelper
import com.google.android.gms.tasks.Tasks
import com.google.firebase.firestore.CollectionReference
import com.google.firebase.firestore.DocumentReference
import com.google.firebase.firestore.FirebaseFirestore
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
    private val ownershipAuthority = mockk<ArtifactOwnershipAuthority>(relaxed = true)
    private val mockColl = mockk<CollectionReference>(relaxed = true)
    private val mockDoc = mockk<DocumentReference>(relaxed = true)

    private lateinit var repository: ReactionRepository

    @Before
    fun setup() {
        context = ApplicationProvider.getApplicationContext()
        WorkManagerTestInitHelper.initializeTestWorkManager(context)
        ArtifactLogger.init(TestNoOpDiagnosticLogger)

        every { firestore.collection(any()) } returns mockColl
        every { mockColl.document(any()) } returns mockDoc
        every { mockDoc.collection(any()) } returns mockColl
        every { mockDoc.delete() } returns Tasks.forResult(null)
        every { mockDoc.set(any()) } returns Tasks.forResult(null)

        repository = ReactionRepository(
            context = context,
            firestore = firestore,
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
    }

    @Test
    fun `reactToArtifact executes direct online reaction for non-owned artifact`() = runBlocking {
        val artifactId = "art_listener_1"
        val userId = "user_listener_1"
        coEvery { ownershipAuthority.isOwnerResult(artifactId, userId) } returns Result.success(false)

        val result = repository.reactToArtifact(artifactId, userId, ReactionType.RESPECTFUL_DISAGREEMENT)
        assertTrue(result.isSuccess)
    }

    @Test
    fun `removeReaction executes direct online removal`() = runBlocking {
        val artifactId = "art_listener_1"
        val userId = "user_listener_1"

        val result = repository.removeReaction(artifactId, userId)
        assertTrue(result.isSuccess)
    }
}
