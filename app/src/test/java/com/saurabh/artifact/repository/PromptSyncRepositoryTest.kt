package com.saurabh.artifact.repository

import android.content.Context
import com.google.android.gms.tasks.Task
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.google.firebase.firestore.CollectionReference
import com.google.firebase.firestore.DocumentReference
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.QuerySnapshot
import com.google.firebase.firestore.SetOptions
import com.saurabh.artifact.data.local.UserConsumedPromptDao
import com.saurabh.artifact.data.local.UserConsumedPromptEntity
import com.saurabh.artifact.diagnostics.ArtifactLogger
import com.saurabh.artifact.diagnostics.TestNoOpDiagnosticLogger
import io.mockk.*
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.tasks.await
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class PromptSyncRepositoryTest {

    private val context = mockk<Context>(relaxed = true)
    private val firestore = mockk<FirebaseFirestore>(relaxed = true)
    private val userConsumedPromptDao = mockk<UserConsumedPromptDao>(relaxed = true)
    private val firebaseAuth = mockk<FirebaseAuth>(relaxed = true)
    private val firebaseUser = mockk<FirebaseUser>(relaxed = true)

    @Before
    fun setup() {
        ArtifactLogger.init(TestNoOpDiagnosticLogger)
        mockkStatic(FirebaseAuth::class)
        mockkStatic("kotlinx.coroutines.tasks.TasksKt")
        every { FirebaseAuth.getInstance() } returns firebaseAuth
        every { firebaseAuth.currentUser } returns firebaseUser
    }

    @After
    fun tearDown() {
        unmockkStatic(FirebaseAuth::class)
        unmockkStatic("kotlinx.coroutines.tasks.TasksKt")
    }

    @Test
    fun `ensureHydrated fetches remote consumed prompts and populates Room table`() = runBlocking {
        val userId = "user_sync_123"
        val doc1 = mockk<DocumentSnapshot>()
        every { doc1.id } returns "B1_001"
        every { doc1.getLong("consumedAt") } returns 1000L

        val doc2 = mockk<DocumentSnapshot>()
        every { doc2.id } returns "B1_002"
        every { doc2.getLong("consumedAt") } returns 2000L

        val querySnapshot = mockk<QuerySnapshot>()
        every { querySnapshot.documents } returns listOf(doc1, doc2)
        every { querySnapshot.isEmpty } returns false

        val colRef = mockk<CollectionReference>()
        val docRef = mockk<DocumentReference>()
        val privateRef = mockk<DocumentReference>()
        val consumedRef = mockk<DocumentReference>()
        val promptsColRef = mockk<CollectionReference>()

        every { firestore.collection("users") } returns colRef
        every { colRef.document(userId) } returns docRef
        every { docRef.collection("private") } returns colRef
        every { colRef.document("consumed_prompts") } returns consumedRef
        every { consumedRef.collection("prompts") } returns promptsColRef

        val task = mockk<Task<QuerySnapshot>>()
        every { promptsColRef.get() } returns task
        coEvery { task.await() } returns querySnapshot

        val repo = PromptSyncRepository(
            context = context,
            firestore = { firestore },
            userConsumedPromptDao = { userConsumedPromptDao },
            diagnosticLogger = TestNoOpDiagnosticLogger
        )

        val state = repo.ensureHydrated(userId, forceRefresh = true)

        assertTrue(state is PromptHydrationState.Hydrated)
        val hydratedState = state as PromptHydrationState.Hydrated
        assertEquals(userId, hydratedState.userId)
        assertEquals(2, hydratedState.importedCount)

        val insertedEntities = mutableListOf<UserConsumedPromptEntity>()
        coVerify(exactly = 2) { userConsumedPromptDao.markConsumed(capture(insertedEntities)) }
        assertEquals("B1_001", insertedEntities[0].promptId)
        assertEquals("SYNCED", insertedEntities[0].syncState)
        assertEquals("B1_002", insertedEntities[1].promptId)
    }

    @Test
    fun `uploadPendingConsumptions uploads PENDING Room records to Firestore and updates syncState`() = runBlocking {
        val userId = "user_sync_123"
        every { firebaseUser.uid } returns userId

        val pendingRecord = UserConsumedPromptEntity(
            userId = userId,
            promptId = "B2_005",
            consumedAt = 5000L,
            syncState = "PENDING"
        )
        coEvery { userConsumedPromptDao.getPendingConsumedPrompts(userId) } returns listOf(pendingRecord)

        val colRef = mockk<CollectionReference>()
        val docRef = mockk<DocumentReference>()
        val consumedRef = mockk<DocumentReference>()
        val promptsColRef = mockk<CollectionReference>()
        val promptDocRef = mockk<DocumentReference>()

        every { firestore.collection("users") } returns colRef
        every { colRef.document(userId) } returns docRef
        every { docRef.collection("private") } returns colRef
        every { colRef.document("consumed_prompts") } returns consumedRef
        every { consumedRef.collection("prompts") } returns promptsColRef
        every { promptsColRef.document("B2_005") } returns promptDocRef

        val payloadSlot = slot<Map<String, Any>>()
        val setTask = mockk<Task<Void>>()
        every { promptDocRef.set(capture(payloadSlot), SetOptions.merge()) } returns setTask
        coEvery { setTask.await() } returns mockk()

        val repo = PromptSyncRepository(
            context = context,
            firestore = { firestore },
            userConsumedPromptDao = { userConsumedPromptDao },
            diagnosticLogger = TestNoOpDiagnosticLogger
        )

        val result = repo.uploadPendingConsumptions(userId)

        assertTrue(result.isSuccess)
        assertTrue(payloadSlot.isCaptured)
        assertEquals("B2_005", payloadSlot.captured["promptId"])
        assertEquals(5000L, payloadSlot.captured["consumedAt"])
        assertEquals(1, payloadSlot.captured["schemaVersion"])

        coVerify(exactly = 1) {
            userConsumedPromptDao.updateSyncState(
                userId = userId,
                promptId = "B2_005",
                syncState = "SYNCED",
                lastSyncSuccess = any()
            )
        }
    }
}
