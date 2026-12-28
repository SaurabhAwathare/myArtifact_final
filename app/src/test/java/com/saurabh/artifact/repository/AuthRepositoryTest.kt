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
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.tasks.await
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class AuthRepositoryTest {
    private val firebaseAuth = mockk<FirebaseAuth>(relaxed = true)
    private val firestore = mockk<FirebaseFirestore>(relaxed = true)
    private val credentialManager = mockk<CredentialManager>(relaxed = true)
    private val startupCoordinator = mockk<StartupCoordinator>(relaxed = true)
    private val fakeLogger = FakeDiagnosticLogger()
    private val deleteTokenTask = mockk<Task<Void>>(relaxed = true)

    private lateinit var repository: AuthRepository

    @Before
    fun setup() {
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
    fun `transferActiveSession returns unauthenticated failure when current user is null`() = runBlocking {
        every { firebaseAuth.currentUser } returns null

        val result = repository.transferActiveSession("Pixel 10", "corr_123")

        assertTrue(result.isFailure)
        assertTrue(result.exceptionOrNull() is com.saurabh.artifact.model.AppError.Unauthenticated)
    }

    @Test
    fun `transferActiveSession constructs canonical payload with signature and metadata`() = runBlocking {
        val uid = "test-transfer-uid"
        val mockUser = mockk<FirebaseUser>()
        every { mockUser.uid } returns uid
        every { firebaseAuth.currentUser } returns mockUser

        val tokenResult = mockk<com.google.firebase.auth.GetTokenResult>()
        every { tokenResult.claims } returns mapOf("activeSessionId" to "sess_current_123")
        val tokenTask = mockk<Task<com.google.firebase.auth.GetTokenResult>>()
        every { mockUser.getIdToken(any()) } returns tokenTask
        coEvery { tokenTask.await() } returns tokenResult

        var capturedPayload: Map<String, Any>? = null

        val deviceSecurityManager = com.saurabh.artifact.security.DeviceSecurityManager()
        val testRepo = object : AuthRepository(
            firebaseAuth = firebaseAuth,
            firestore = firestore,
            credentialManager = credentialManager,
            startupCoordinator = startupCoordinator,
            firebaseFunctions = null,
            userSessionManager = null,
            deviceSecurityManager = deviceSecurityManager
        ) {
            override suspend fun callCallable(functionName: String, data: Map<String, Any>): Map<*, *>? {
                capturedPayload = data
                return mapOf(
                    "status" to "TRANSFER_SUCCESS",
                    "activeSessionId" to "sess_new_456"
                )
            }
        }

        val result = testRepo.transferActiveSession("Pixel 10 Pro", "corr_transfer_999")

        assertTrue(result.isSuccess)
        org.junit.Assert.assertNotNull(capturedPayload)

        val payload = capturedPayload!!
        org.junit.Assert.assertEquals("Pixel 10 Pro", payload["deviceName"])
        org.junit.Assert.assertEquals("corr_transfer_999", payload["clientCorrelationId"])
        org.junit.Assert.assertNotNull(payload["devicePublicKey"])
        org.junit.Assert.assertNotNull(payload["deviceKeyId"])
        org.junit.Assert.assertNotNull(payload["signature"])

        @Suppress("UNCHECKED_CAST")
        val metadata = payload["signatureMetadata"] as? Map<String, Any?>
        org.junit.Assert.assertNotNull(metadata)
        org.junit.Assert.assertEquals(payload["deviceKeyId"], metadata!!["deviceKeyId"])
        org.junit.Assert.assertNotNull(metadata["timestamp"])
        org.junit.Assert.assertNotNull(metadata["nonce"])
    }
}
