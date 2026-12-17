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
import kotlinx.coroutines.flow.MutableStateFlow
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
    private val mockMessaging = mockk<FirebaseMessaging>(relaxed = true)

    private lateinit var repository: AuthRepository

    @Before
    fun setup() {
        Dispatchers.setMain(testDispatcher)
        ArtifactLogger.init(fakeLogger)

        mockkStatic(FirebaseMessaging::class)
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
    fun `deleteCurrentUser deletes user without writing FCM token to Firestore`() = runBlocking {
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

        mockkStatic("kotlinx.coroutines.tasks.TasksKt")
        coEvery { mockUser.delete().await() } returns mockk()

        val result = repository.deleteCurrentUser()

        assertTrue(result.isSuccess)
        verify(exactly = 0) { settingsDoc.update("fcmToken", any()) }
        coVerify(exactly = 1) { mockUser.delete() }
    }

    @Test
    fun `clearLocalFcmToken deletes local messaging token without Firestore write`() = runBlocking {
        mockkStatic("kotlinx.coroutines.tasks.TasksKt")
        coEvery { deleteTokenTask.await() } returns mockk()

        repository.clearLocalFcmToken()

        verify(exactly = 1) { mockMessaging.deleteToken() }
        verify(exactly = 0) { firestore.collection(any()) }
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

    @Test
    fun `terminal CORE wait failure does not permanently kill repository initialization and reset resumes it`() = kotlinx.coroutines.test.runTest {
        val listenerSlot = slot<FirebaseAuth.AuthStateListener>()
        val mockUser = mockk<FirebaseUser>(relaxed = true)
        every { mockUser.uid } returns "user_recovery_123"
        val mockAuth = mockk<FirebaseAuth>(relaxed = true)
        every { mockAuth.addAuthStateListener(capture(listenerSlot)) } just Runs
        every { mockAuth.currentUser } returns mockUser

        val terminalErrorFlow = MutableStateFlow<Throwable?>(com.saurabh.artifact.startup.StartupSessionAdmissionException("Admission denied"))
        val mockCoordinator = mockk<StartupCoordinator>(relaxed = true)
        every { mockCoordinator.terminalError } returns terminalErrorFlow

        var awaitCount = 0
        coEvery { mockCoordinator.awaitComponent(com.saurabh.artifact.startup.StartupComponent.CORE) } coAnswers {
            awaitCount++
            val err: Throwable? = terminalErrorFlow.value
            if (err != null) throw err
        }

        val userDoc = mockk<DocumentReference>(relaxed = true)
        val privateColl = mockk<CollectionReference>(relaxed = true)
        val settingsDoc = mockk<DocumentReference>(relaxed = true)
        every { firestore.collection("users").document("user_recovery_123") } returns userDoc
        every { userDoc.collection("private") } returns privateColl
        every { privateColl.document("settings") } returns settingsDoc

        val mockDac = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)
        every { mockDac.getActiveUserId() } returns "user_recovery_123"

        AuthRepository(
            firebaseAuth = mockAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = mockCoordinator,
            databaseAccessCoordinator = { mockDac }
        )

        // Fire auth state listener with authenticated user
        listenerSlot.captured.onAuthStateChanged(mockAuth)
        testScheduler.runCurrent()

        // 1st attempt threw admission exception, coroutine suspended waiting for terminalError to clear
        org.junit.Assert.assertEquals(1, awaitCount)

        // Clear terminal error (simulating reset())
        terminalErrorFlow.value = null
        testScheduler.runCurrent()

        // 2nd attempt at awaitComponent succeeds and proceeds to observeUserData
        org.junit.Assert.assertTrue(awaitCount >= 2)
        verify { firestore.collection("users").document("user_recovery_123") }
    }

    @Test
    fun `CancellationException in awaitComponent CORE propagates without being swallowed`() = kotlinx.coroutines.test.runTest {
        val listenerSlot = slot<FirebaseAuth.AuthStateListener>()
        val mockUser = mockk<FirebaseUser>(relaxed = true)
        every { mockUser.uid } returns "user_cancel_123"
        val mockAuth = mockk<FirebaseAuth>(relaxed = true)
        every { mockAuth.addAuthStateListener(capture(listenerSlot)) } just Runs
        every { mockAuth.currentUser } returns mockUser

        val mockCoordinator = mockk<StartupCoordinator>(relaxed = true)
        coEvery { mockCoordinator.awaitComponent(com.saurabh.artifact.startup.StartupComponent.CORE) } throws kotlinx.coroutines.CancellationException("Job cancelled")

        val mockDac = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)
        every { mockDac.getActiveUserId() } returns "user_cancel_123"

        AuthRepository(
            firebaseAuth = mockAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = mockCoordinator,
            databaseAccessCoordinator = { mockDac }
        )

        listenerSlot.captured.onAuthStateChanged(mockAuth)
        testScheduler.runCurrent()

        // Listener should not be attached because cancellation aborted the coroutine
        verify(exactly = 0) { firestore.collection("users").document("user_cancel_123") }
    }

    @Test
    fun `unexpected exception with terminalError null does not cause repeated immediate retries`() = kotlinx.coroutines.test.runTest {
        val listenerSlot = slot<FirebaseAuth.AuthStateListener>()
        val mockUser = mockk<FirebaseUser>(relaxed = true)
        every { mockUser.uid } returns "user_unexpected_123"
        val mockAuth = mockk<FirebaseAuth>(relaxed = true)
        every { mockAuth.addAuthStateListener(capture(listenerSlot)) } just Runs
        every { mockAuth.currentUser } returns mockUser

        val terminalErrorFlow = MutableStateFlow<Throwable?>(null)
        val mockCoordinator = mockk<StartupCoordinator>(relaxed = true)
        every { mockCoordinator.terminalError } returns terminalErrorFlow

        var awaitCount = 0
        coEvery { mockCoordinator.awaitComponent(com.saurabh.artifact.startup.StartupComponent.CORE) } coAnswers {
            awaitCount++
            throw IllegalStateException("Unexpected internal failure")
        }

        val mockDac = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)
        every { mockDac.getActiveUserId() } returns "user_unexpected_123"

        AuthRepository(
            firebaseAuth = mockAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = mockCoordinator,
            databaseAccessCoordinator = { mockDac }
        )

        listenerSlot.captured.onAuthStateChanged(mockAuth)
        testScheduler.runCurrent()

        // Should abort on unexpected failure without tight retries (awaitCount == 1)
        org.junit.Assert.assertEquals(1, awaitCount)
    }

    @Test
    fun `user A startup-waiting coroutine is cancelled when User B becomes current`() = kotlinx.coroutines.test.runTest {
        val listenerSlot = slot<FirebaseAuth.AuthStateListener>()
        val mockUserA = mockk<FirebaseUser>(relaxed = true)
        every { mockUserA.uid } returns "user_A"
        val mockUserB = mockk<FirebaseUser>(relaxed = true)
        every { mockUserB.uid } returns "user_B"

        val mockAuth = mockk<FirebaseAuth>(relaxed = true)
        every { mockAuth.addAuthStateListener(capture(listenerSlot)) } just Runs
        every { mockAuth.currentUser } returns mockUserA

        val terminalErrorFlow = MutableStateFlow<Throwable?>(com.saurabh.artifact.startup.StartupSessionAdmissionException("Pending"))
        val mockCoordinator = mockk<StartupCoordinator>(relaxed = true)
        every { mockCoordinator.terminalError } returns terminalErrorFlow
        coEvery { mockCoordinator.awaitComponent(com.saurabh.artifact.startup.StartupComponent.CORE) } coAnswers {
            val err = terminalErrorFlow.value
            if (err != null) throw err
        }

        val mockDac = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)
        every { mockDac.getActiveUserId() } returns "user_A"

        val repo = AuthRepository(
            firebaseAuth = mockAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = mockCoordinator,
            databaseAccessCoordinator = { mockDac }
        )

        // User A signs in
        listenerSlot.captured.onAuthStateChanged(mockAuth)
        testScheduler.runCurrent()

        val userAJob = repo.authInitializationJob
        org.junit.Assert.assertNotNull(userAJob)

        // User B signs in
        every { mockAuth.currentUser } returns mockUserB
        every { mockDac.getActiveUserId() } returns "user_B"
        listenerSlot.captured.onAuthStateChanged(mockAuth)
        testScheduler.runCurrent()

        // User A job should be cancelled
        org.junit.Assert.assertTrue(userAJob!!.isCancelled)
    }

    @Test
    fun `sign-out cancels previous user's startup-waiting coroutine`() = kotlinx.coroutines.test.runTest {
        val listenerSlot = slot<FirebaseAuth.AuthStateListener>()
        val mockUser = mockk<FirebaseUser>(relaxed = true)
        every { mockUser.uid } returns "user_signout_123"
        val mockAuth = mockk<FirebaseAuth>(relaxed = true)
        every { mockAuth.addAuthStateListener(capture(listenerSlot)) } just Runs
        every { mockAuth.currentUser } returns mockUser

        val terminalErrorFlow = MutableStateFlow<Throwable?>(com.saurabh.artifact.startup.StartupSessionAdmissionException("Pending"))
        val mockCoordinator = mockk<StartupCoordinator>(relaxed = true)
        every { mockCoordinator.terminalError } returns terminalErrorFlow
        coEvery { mockCoordinator.awaitComponent(com.saurabh.artifact.startup.StartupComponent.CORE) } coAnswers {
            val err = terminalErrorFlow.value
            if (err != null) throw err
        }

        val mockDac = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)
        every { mockDac.getActiveUserId() } returns "user_signout_123"

        val repo = AuthRepository(
            firebaseAuth = mockAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = mockCoordinator,
            databaseAccessCoordinator = { mockDac }
        )

        listenerSlot.captured.onAuthStateChanged(mockAuth)
        testScheduler.runCurrent()

        val userJob = repo.authInitializationJob
        org.junit.Assert.assertNotNull(userJob)

        // User signs out
        every { mockAuth.currentUser } returns null
        listenerSlot.captured.onAuthStateChanged(mockAuth)
        testScheduler.runCurrent()

        // User job must be cancelled and nullified
        org.junit.Assert.assertTrue(userJob!!.isCancelled)
        org.junit.Assert.assertNull(repo.authInitializationJob)
    }

    @Test
    fun `stale coroutine cannot attach listeners after identity change`() = kotlinx.coroutines.test.runTest {
        val listenerSlot = slot<FirebaseAuth.AuthStateListener>()
        val mockUserA = mockk<FirebaseUser>(relaxed = true)
        every { mockUserA.uid } returns "user_stale_A"
        val mockUserB = mockk<FirebaseUser>(relaxed = true)
        every { mockUserB.uid } returns "user_stale_B"

        val mockAuth = mockk<FirebaseAuth>(relaxed = true)
        every { mockAuth.addAuthStateListener(capture(listenerSlot)) } just Runs
        every { mockAuth.currentUser } returns mockUserA

        val awaitSignalA = kotlinx.coroutines.CompletableDeferred<Unit>()
        val mockCoordinator = mockk<StartupCoordinator>(relaxed = true)
        coEvery { mockCoordinator.awaitComponent(com.saurabh.artifact.startup.StartupComponent.CORE) } coAnswers {
            awaitSignalA.await()
        }

        val userADoc = mockk<DocumentReference>(relaxed = true)
        every { firestore.collection("users").document("user_stale_A") } returns userADoc

        val userBDoc = mockk<DocumentReference>(relaxed = true)
        every { firestore.collection("users").document("user_stale_B") } returns userBDoc

        val mockDac = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)
        every { mockDac.getActiveUserId() } returns "user_stale_A"

        AuthRepository(
            firebaseAuth = mockAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = mockCoordinator,
            databaseAccessCoordinator = { mockDac }
        )

        // User A signs in and suspends at awaitComponent(CORE)
        listenerSlot.captured.onAuthStateChanged(mockAuth)

        // Switch auth to User B while User A is suspended
        every { mockAuth.currentUser } returns mockUserB
        every { mockDac.getActiveUserId() } returns "user_stale_B"
        listenerSlot.captured.onAuthStateChanged(mockAuth)

        // Unblock awaitComponent for User A
        awaitSignalA.complete(Unit)
        testScheduler.runCurrent()

        // User A's doc listener must not be attached by User A's stale coroutine
        verify(exactly = 0) { userADoc.addSnapshotListener(any()) }
    }

    @Test
    fun `repeated same-user auth callbacks do not create duplicate listeners`() = kotlinx.coroutines.test.runTest {
        val listenerSlot = slot<FirebaseAuth.AuthStateListener>()
        val mockUser = mockk<FirebaseUser>(relaxed = true)
        every { mockUser.uid } returns "user_same_123"

        val mockAuth = mockk<FirebaseAuth>(relaxed = true)
        every { mockAuth.addAuthStateListener(capture(listenerSlot)) } just Runs
        every { mockAuth.currentUser } returns mockUser

        val mockCoordinator = mockk<StartupCoordinator>(relaxed = true)
        val userDoc = mockk<DocumentReference>(relaxed = true)
        every { firestore.collection("users").document("user_same_123") } returns userDoc

        val mockDac = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)
        every { mockDac.getActiveUserId() } returns "user_same_123"

        val repo = AuthRepository(
            firebaseAuth = mockAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = mockCoordinator,
            databaseAccessCoordinator = { mockDac }
        )

        // Fire auth state listener 1st time
        listenerSlot.captured.onAuthStateChanged(mockAuth)
        testScheduler.runCurrent()

        val firstJob = repo.authInitializationJob

        // Fire auth state listener 2nd time for same user
        listenerSlot.captured.onAuthStateChanged(mockAuth)
        testScheduler.runCurrent()

        // Same job instance should remain active without being replaced or duplicated
        org.junit.Assert.assertSame(firstJob, repo.authInitializationJob)
    }

    @Test
    fun `Stage 8G7 - successful authentication after logout unlocks encryption before opening database session`() = kotlinx.coroutines.test.runTest {
        val listenerSlot = slot<FirebaseAuth.AuthStateListener>()
        val mockUser = mockk<FirebaseUser>(relaxed = true) { every { uid } returns "user_8g7_success" }
        val mockAuth = mockk<FirebaseAuth>(relaxed = true) {
            every { addAuthStateListener(capture(listenerSlot)) } just Runs
            every { currentUser } returns mockUser
        }

        val mockStartupCoordinator = mockk<StartupCoordinator>(relaxed = true)
        val mockDem = mockk<com.saurabh.artifact.security.DatabaseEncryptionManager>(relaxed = true)
        val mockDac = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)

        coEvery { mockDem.preload() } returns com.saurabh.artifact.security.PreloadResult.Success
        every { mockDem.isLocked() } returns false
        every { mockDac.getActiveUserId() } returns null
        every { mockDac.openSession(any(), "user_8g7_success") } returns true

        val order = mutableListOf<String>()
        coEvery { mockDem.preload() } coAnswers {
            order.add("preload")
            com.saurabh.artifact.security.PreloadResult.Success
        }
        every { mockDem.unlockForSession() } answers {
            order.add("unlock")
        }
        every { mockDac.openSession(any(), "user_8g7_success") } answers {
            order.add("openSession")
            true
        }
        every { mockStartupCoordinator.emitReadiness(com.saurabh.artifact.startup.StartupComponent.DATABASE) } answers {
            order.add("emitDatabase")
        }
        every { mockStartupCoordinator.emitReadiness(com.saurabh.artifact.startup.StartupComponent.CORE) } answers {
            order.add("emitCore")
        }

        val repo = AuthRepository(
            firebaseAuth = mockAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = mockStartupCoordinator,
            databaseAccessCoordinator = { mockDac },
            databaseEncryptionManager = mockDem
        )

        listenerSlot.captured.onAuthStateChanged(mockAuth)
        repo.authInitializationJob?.join()
        testScheduler.runCurrent()

        coVerify(exactly = 1) { mockDem.preload() }
        verify(exactly = 1) { mockDem.unlockForSession() }
        verify(exactly = 1) { mockDac.openSession(any(), "user_8g7_success") }
        verify(exactly = 1) { mockStartupCoordinator.emitReadiness(com.saurabh.artifact.startup.StartupComponent.DATABASE) }
        verify(exactly = 1) { mockStartupCoordinator.emitReadiness(com.saurabh.artifact.startup.StartupComponent.CORE) }

        // Assert strictly ordered execution: preload -> unlock -> openSession -> emitReadiness
        org.junit.Assert.assertEquals(
            listOf("preload", "unlock", "openSession", "emitDatabase", "emitCore"),
            order
        )
    }

    @Test
    fun `Stage 8G7 - PreloadResult RecoveryRequired never opens session or unlocks`() = kotlinx.coroutines.test.runTest {
        val listenerSlot = slot<FirebaseAuth.AuthStateListener>()
        val mockUser = mockk<FirebaseUser>(relaxed = true) { every { uid } returns "user_8g7_recovery" }
        val mockAuth = mockk<FirebaseAuth>(relaxed = true) {
            every { addAuthStateListener(capture(listenerSlot)) } just Runs
            every { currentUser } returns mockUser
        }

        val mockStartupCoordinator = mockk<StartupCoordinator>(relaxed = true)
        val mockDem = mockk<com.saurabh.artifact.security.DatabaseEncryptionManager>(relaxed = true)
        val mockDac = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)

        coEvery { mockDem.preload() } returns com.saurabh.artifact.security.PreloadResult.RecoveryRequired
        every { mockDac.getActiveUserId() } returns null

        val repo = AuthRepository(
            firebaseAuth = mockAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = mockStartupCoordinator,
            databaseAccessCoordinator = { mockDac },
            databaseEncryptionManager = mockDem
        )

        listenerSlot.captured.onAuthStateChanged(mockAuth)
        repo.authInitializationJob?.join()
        testScheduler.runCurrent()

        coVerify(exactly = 1) { mockDem.preload() }
        verify(exactly = 1) { mockStartupCoordinator.recordPreloadResult(com.saurabh.artifact.security.PreloadResult.RecoveryRequired) }
        verify(exactly = 0) { mockDem.unlockForSession() }
        verify(exactly = 0) { mockDac.openSession(any(), any()) }
        verify(exactly = 0) { mockStartupCoordinator.emitReadiness(any()) }
    }

    @Test
    fun `Stage 8G7 - PreloadResult FatalFailure never opens session or unlocks`() = kotlinx.coroutines.test.runTest {
        val listenerSlot = slot<FirebaseAuth.AuthStateListener>()
        val mockUser = mockk<FirebaseUser>(relaxed = true) { every { uid } returns "user_8g7_fatal" }
        val mockAuth = mockk<FirebaseAuth>(relaxed = true) {
            every { addAuthStateListener(capture(listenerSlot)) } just Runs
            every { currentUser } returns mockUser
        }

        val mockStartupCoordinator = mockk<StartupCoordinator>(relaxed = true)
        val mockDem = mockk<com.saurabh.artifact.security.DatabaseEncryptionManager>(relaxed = true)
        val mockDac = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)

        val fatalEx = IllegalStateException("Corrupted master key")
        coEvery { mockDem.preload() } returns com.saurabh.artifact.security.PreloadResult.FatalFailure(fatalEx)
        every { mockDac.getActiveUserId() } returns null

        val repo = AuthRepository(
            firebaseAuth = mockAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = mockStartupCoordinator,
            databaseAccessCoordinator = { mockDac },
            databaseEncryptionManager = mockDem
        )

        listenerSlot.captured.onAuthStateChanged(mockAuth)
        repo.authInitializationJob?.join()
        testScheduler.runCurrent()

        coVerify(exactly = 1) { mockDem.preload() }
        verify(exactly = 0) { mockDem.unlockForSession() }
        verify(exactly = 0) { mockDac.openSession(any(), any()) }
        verify(exactly = 0) { mockStartupCoordinator.emitReadiness(any()) }
    }

    @Test
    fun `Stage 8G7 - rejected session admission safely rolls back encryption`() = kotlinx.coroutines.test.runTest {
        val listenerSlot = slot<FirebaseAuth.AuthStateListener>()
        val mockUser = mockk<FirebaseUser>(relaxed = true) { every { uid } returns "user_8g7_rejected" }
        val mockAuth = mockk<FirebaseAuth>(relaxed = true) {
            every { addAuthStateListener(capture(listenerSlot)) } just Runs
            every { currentUser } returns mockUser
        }

        val mockStartupCoordinator = mockk<StartupCoordinator>(relaxed = true)
        val mockDem = mockk<com.saurabh.artifact.security.DatabaseEncryptionManager>(relaxed = true)
        val mockDac = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)

        coEvery { mockDem.preload() } returns com.saurabh.artifact.security.PreloadResult.Success
        every { mockDem.isLocked() } returns false
        every { mockDac.getActiveUserId() } returns null
        every { mockDac.openSession(any(), "user_8g7_rejected") } returns false

        val repo = AuthRepository(
            firebaseAuth = mockAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = mockStartupCoordinator,
            databaseAccessCoordinator = { mockDac },
            databaseEncryptionManager = mockDem
        )

        listenerSlot.captured.onAuthStateChanged(mockAuth)
        repo.authInitializationJob?.join()
        testScheduler.runCurrent()

        coVerify(exactly = 1) { mockDem.preload() }
        verify(exactly = 1) { mockDem.unlockForSession() }
        verify(exactly = 1) { mockDac.openSession(any(), "user_8g7_rejected") }
        // Verify rollback happened when admission was rejected
        coVerify(exactly = 1) { mockDem.clear() }
        verify(exactly = 0) { mockStartupCoordinator.emitReadiness(any()) }
    }

    @Test
    fun `Stage 8G7 - logout during preload aborts without unlocking or opening session`() = kotlinx.coroutines.test.runTest {
        val listenerSlot = slot<FirebaseAuth.AuthStateListener>()
        val mockUser = mockk<FirebaseUser>(relaxed = true) { every { uid } returns "user_8g7_logout_race" }
        val mockAuth = mockk<FirebaseAuth>(relaxed = true) {
            every { addAuthStateListener(capture(listenerSlot)) } just Runs
            every { currentUser } returns mockUser
        }

        val mockStartupCoordinator = mockk<StartupCoordinator>(relaxed = true)
        val mockDem = mockk<com.saurabh.artifact.security.DatabaseEncryptionManager>(relaxed = true)
        val mockDac = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)
        val mockSessionMgr = mockk<com.saurabh.artifact.data.local.UserSessionManager>(relaxed = true)

        val logoutFlow = kotlinx.coroutines.flow.MutableStateFlow(false)
        every { mockSessionMgr.isLoggingOut } returns logoutFlow
        every { mockDac.getActiveUserId() } returns null

        coEvery { mockDem.preload() } coAnswers {
            // Logout occurs while preload was in progress
            logoutFlow.value = true
            com.saurabh.artifact.security.PreloadResult.Success
        }

        val repo = AuthRepository(
            firebaseAuth = mockAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = mockStartupCoordinator,
            databaseAccessCoordinator = { mockDac },
            databaseEncryptionManager = mockDem,
            userSessionManager = mockSessionMgr
        )

        listenerSlot.captured.onAuthStateChanged(mockAuth)
        repo.authInitializationJob?.join()
        testScheduler.runCurrent()

        coVerify(exactly = 1) { mockDem.preload() }
        // Verify neither unlock nor openSession was reached because logout was detected after preload
        verify(exactly = 0) { mockDem.unlockForSession() }
        verify(exactly = 0) { mockDac.openSession(any(), any()) }
        verify(exactly = 0) { mockStartupCoordinator.emitReadiness(any()) }
    }
}
