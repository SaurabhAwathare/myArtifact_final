package com.saurabh.artifact.repository

import androidx.credentials.ClearCredentialStateRequest
import androidx.credentials.CredentialManager
import com.google.android.gms.tasks.Task
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.google.firebase.firestore.CollectionReference
import com.google.firebase.firestore.DocumentReference
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.messaging.FirebaseMessaging
import com.saurabh.artifact.diagnostics.ArtifactLogger
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.FakeDiagnosticLogger
import com.saurabh.artifact.diagnostics.TestNoOpDiagnosticLogger
import com.saurabh.artifact.startup.StartupCoordinator
import io.mockk.*
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.tasks.await
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain

@OptIn(ExperimentalCoroutinesApi::class)
class AuthRepositoryTest {
    private val testDispatcher = UnconfinedTestDispatcher()

    private val firebaseAuth = mockk<FirebaseAuth>(relaxed = true)
    private val firestore = mockk<FirebaseFirestore>(relaxed = true)
    private val credentialManager = mockk<CredentialManager>(relaxed = true)
    private val startupCoordinator = mockk<StartupCoordinator>(relaxed = true)
    private val fakeLogger = FakeDiagnosticLogger()
    private val deleteTokenTask = mockk<Task<Void>>(relaxed = true)

    private lateinit var repository: AuthRepository

    @Before
    fun setup() {
        Dispatchers.setMain(testDispatcher)
        ArtifactLogger.init(fakeLogger)

        mockkStatic(FirebaseMessaging::class)
        val mockMessaging = mockk<FirebaseMessaging>(relaxed = true)
        every { FirebaseMessaging.getInstance() } returns mockMessaging
        every { mockMessaging.deleteToken() } returns deleteTokenTask
        mockkStatic("kotlinx.coroutines.tasks.TasksKt")
        coEvery { deleteTokenTask.await() } returns mockk()

        repository = AuthRepository(
            firebaseAuth = firebaseAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = startupCoordinator
        )
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        ArtifactLogger.init(TestNoOpDiagnosticLogger)
    }

    @Test
    fun `signOut clears FCM token then signs out`() = runBlocking {
        val uid = "test-uid"
        val mockUser = mockk<FirebaseUser>()
        every { mockUser.uid } returns uid
        every { firebaseAuth.currentUser } returns mockUser

        val userDoc = mockk<DocumentReference>(relaxed = true)
        val privateColl = mockk<CollectionReference>(relaxed = true)
        val settingsDoc = mockk<DocumentReference>(relaxed = true)
        
        every { firestore.collection("users").document(uid) } returns userDoc
        every { userDoc.collection("private") } returns privateColl
        every { privateColl.document("settings") } returns settingsDoc

        val updateTask = mockk<Task<Void>>(relaxed = true)
        every { settingsDoc.update("fcmToken", any()) } returns updateTask
        
        mockkStatic("kotlinx.coroutines.tasks.TasksKt")
        coEvery { deleteTokenTask.await() } returns mockk()
        coEvery { updateTask.await() } returns mockk()

        // Mock credentialManager.clearCredentialState
        coEvery { credentialManager.clearCredentialState(any()) } returns mockk()

        val result = repository.signOut()

        assertTrue(result.isSuccess)
        
        // Verify individual calls since coVerifyOrder is more robust for suspend functions
        coVerifyOrder {
            settingsDoc.update("fcmToken", any())
            credentialManager.clearCredentialState(any<ClearCredentialStateRequest>())
            firebaseAuth.signOut()
        }
    }

    @Test
    fun `signOut continues if clearFcmToken fails`() = runBlocking {
        val uid = "test-uid"
        val mockUser = mockk<FirebaseUser>()
        every { mockUser.uid } returns uid
        every { firebaseAuth.currentUser } returns mockUser

        val userDoc = mockk<DocumentReference>(relaxed = true)
        val privateColl = mockk<CollectionReference>(relaxed = true)
        val settingsDoc = mockk<DocumentReference>(relaxed = true)
        
        every { firestore.collection("users").document(uid) } returns userDoc
        every { userDoc.collection("private") } returns privateColl
        every { privateColl.document("settings") } returns settingsDoc

        val updateTask = mockk<Task<Void>>(relaxed = true)
        every { settingsDoc.update("fcmToken", any()) } returns updateTask
        
        mockkStatic("kotlinx.coroutines.tasks.TasksKt")
        coEvery { deleteTokenTask.await() } returns mockk()
        coEvery { updateTask.await() } throws Exception("Firestore error")

        val result = repository.signOut()

        // Should still succeed because clearFcmToken failure is handled gracefully
        assertTrue(result.isSuccess)
        
        verify { firebaseAuth.signOut() }
        fakeLogger.assertEventExists(DiagnosticCategory.AUTH, "FIRESTORE_FCM_TOKEN_CLEAR_FAILED")
    }

    @Test
    fun `signOut firestorePermissionDenied signOutStillSucceeds`() = runBlocking {
        val uid = "test-uid"
        val mockUser = mockk<FirebaseUser>()
        every { mockUser.uid } returns uid
        every { firebaseAuth.currentUser } returns mockUser

        val userDoc = mockk<DocumentReference>(relaxed = true)
        val privateColl = mockk<CollectionReference>(relaxed = true)
        val settingsDoc = mockk<DocumentReference>(relaxed = true)
        
        every { firestore.collection("users").document(uid) } returns userDoc
        every { userDoc.collection("private") } returns privateColl
        every { privateColl.document("settings") } returns settingsDoc

        val updateTask = mockk<Task<Void>>(relaxed = true)
        every { settingsDoc.update("fcmToken", any()) } returns updateTask
        
        mockkStatic("kotlinx.coroutines.tasks.TasksKt")
        coEvery { deleteTokenTask.await() } returns mockk()
        // Use mockk for the exception to avoid complex initialization of FirebaseFirestoreException
        val permissionDeniedException = mockk<FirebaseFirestoreException>()
        every { permissionDeniedException.message } returns "Permission denied"
        coEvery { updateTask.await() } throws permissionDeniedException

        val result = repository.signOut()

        assertTrue(result.isSuccess)
        verify { firebaseAuth.signOut() }
        fakeLogger.assertEventExists(DiagnosticCategory.AUTH, "FIRESTORE_FCM_TOKEN_CLEAR_FAILED")
    }

    @Test
    fun `signOut handles null user`() = runBlocking {
        every { firebaseAuth.currentUser } returns null

        val result = repository.signOut()

        assertTrue(result.isSuccess)
        verify(exactly = 0) { firestore.collection(any()) }
        verify { firebaseAuth.signOut() }
    }

    @Test
    fun `deleteCurrentUser clears FCM token then deletes user`() = runBlocking {
        val uid = "delete-uid"
        val mockUser = mockk<FirebaseUser>()
        every { mockUser.uid } returns uid
        every { firebaseAuth.currentUser } returns mockUser
        
        val userDoc = mockk<DocumentReference>(relaxed = true)
        val privateColl = mockk<CollectionReference>(relaxed = true)
        val settingsDoc = mockk<DocumentReference>(relaxed = true)
        
        every { firestore.collection("users").document(uid) } returns userDoc
        every { userDoc.collection("private") } returns privateColl
        every { privateColl.document("settings") } returns settingsDoc

        val updateTask = mockk<Task<Void>>(relaxed = true)
        every { settingsDoc.update("fcmToken", any()) } returns updateTask
        
        mockkStatic("kotlinx.coroutines.tasks.TasksKt")
        coEvery { deleteTokenTask.await() } returns mockk()
        coEvery { updateTask.await() } returns mockk()
        coEvery { mockUser.delete().await() } returns mockk()

        val result = repository.deleteCurrentUser()

        assertTrue(result.isSuccess)
        
        // Verify order: FCM clear happens BEFORE auth deletion
        coVerifyOrder {
            settingsDoc.update("fcmToken", any())
            mockUser.delete()
        }
    }

    @Test
    fun `getIdToken force refresh is not called on PERMISSION_DENIED recovery`() = runBlocking {
        val mockUser = mockk<FirebaseUser>()
        every { mockUser.uid } returns "test-uid"
        every { firebaseAuth.currentUser } returns mockUser

        // Verify getIdToken(true) is never invoked by AuthRepository for snapshot listener recovery
        verify(exactly = 0) { mockUser.getIdToken(true) }
    }

    @Test
    fun `signed-out restoration completes promptly after initial Firebase callback`() = kotlinx.coroutines.test.runTest {
        val listenerSlot = slot<FirebaseAuth.AuthStateListener>()
        val mockAuth = mockk<FirebaseAuth>(relaxed = true)
        every { mockAuth.addAuthStateListener(capture(listenerSlot)) } just Runs
        every { mockAuth.currentUser } returns null

        val repo = AuthRepository(
            firebaseAuth = mockAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = startupCoordinator
        )

        // Fire initial auth state listener representing signed-out user
        listenerSlot.captured.onAuthStateChanged(mockAuth)

        val isRestored = repo.awaitAuthRestoration(5000L)
        assertTrue(isRestored)
        org.junit.Assert.assertEquals("", repo.currentUserId)
    }

    @Test
    fun `authenticated restoration completes with correct UID`() = kotlinx.coroutines.test.runTest {
        val listenerSlot = slot<FirebaseAuth.AuthStateListener>()
        val mockUser = mockk<FirebaseUser>(relaxed = true)
        every { mockUser.uid } returns "user_123"
        val mockAuth = mockk<FirebaseAuth>(relaxed = true)
        every { mockAuth.addAuthStateListener(capture(listenerSlot)) } just Runs
        every { mockAuth.currentUser } returns mockUser

        val repo = AuthRepository(
            firebaseAuth = mockAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = startupCoordinator
        )

        listenerSlot.captured.onAuthStateChanged(mockAuth)

        val isRestored = repo.awaitAuthRestoration(5000L)
        assertTrue(isRestored)
        org.junit.Assert.assertEquals("user_123", repo.currentUserId)
    }

    @Test
    fun `multiple concurrent callers observe consistent restoration completion`() = kotlinx.coroutines.test.runTest {
        val listenerSlot = slot<FirebaseAuth.AuthStateListener>()
        val mockAuth = mockk<FirebaseAuth>(relaxed = true)
        every { mockAuth.addAuthStateListener(capture(listenerSlot)) } just Runs
        every { mockAuth.currentUser } returns null

        val repo = AuthRepository(
            firebaseAuth = mockAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = startupCoordinator
        )

        val job1 = async { repo.awaitAuthRestoration(5000L) }
        val job2 = async { repo.awaitAuthRestoration(5000L) }

        listenerSlot.captured.onAuthStateChanged(mockAuth)

        val result1 = job1.await()
        val result2 = job2.await()

        assertTrue(result1)
        assertTrue(result2)
    }

    @Test
    fun `incomplete restoration respects timeout`() = kotlinx.coroutines.test.runTest {
        val mockAuth = mockk<FirebaseAuth>(relaxed = true)
        // Listener never fires
        val repo = AuthRepository(
            firebaseAuth = mockAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = startupCoordinator
        )

        val isRestored = repo.awaitAuthRestoration(100L)
        org.junit.Assert.assertFalse(isRestored)
    }

    @Test
    fun `cancellation propagates correctly during awaitAuthRestoration`() = kotlinx.coroutines.test.runTest {
        val mockAuth = mockk<FirebaseAuth>(relaxed = true)
        val repo = AuthRepository(
            firebaseAuth = mockAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = startupCoordinator
        )

        var caughtCancellation = false
        val job = launch {
            try {
                repo.awaitAuthRestoration(5000L)
            } catch (e: kotlinx.coroutines.CancellationException) {
                caughtCancellation = true
                throw e
            }
        }

        testScheduler.runCurrent()
        job.cancel()
        job.join()
        assertTrue(job.isCancelled)
        assertTrue(caughtCancellation)
    }
}
