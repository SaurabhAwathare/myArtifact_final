package com.saurabh.artifact.repository

import android.content.Context
import com.google.android.gms.tasks.Task
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.functions.FirebaseFunctions
import com.google.firebase.storage.FirebaseStorage
import com.google.firebase.storage.StorageException
import com.saurabh.artifact.data.local.ArtifactDraftEntity
import com.saurabh.artifact.diagnostics.ArtifactLogger
import com.saurabh.artifact.diagnostics.TestNoOpDiagnosticLogger
import com.saurabh.artifact.security.DeviceSecurityManager
import com.saurabh.artifact.util.StorageManager
import io.mockk.*
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.tasks.await
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.assertFalse
import org.junit.Before
import org.junit.Test

import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class ArtifactPublishingRepositoryTest {

    private val context = mockk<Context>(relaxed = true)
    private val firestore = mockk<FirebaseFirestore>(relaxed = true)
    private val storage = mockk<FirebaseStorage>(relaxed = true)
    private val functions = mockk<FirebaseFunctions>(relaxed = true)
    private val draftRepository = mockk<DraftRepository>(relaxed = true)
    private val storageManager = mockk<StorageManager>(relaxed = true)
    private val authRepository = mockk<AuthRepository>(relaxed = true)

    @Before
    fun setup() {
        ArtifactLogger.init(TestNoOpDiagnosticLogger)
        mockkStatic("kotlinx.coroutines.tasks.TasksKt")
    }

    @After
    fun tearDown() {
        unmockkStatic("kotlinx.coroutines.tasks.TasksKt")
    }

    @Test
    fun `preparePublish includes device signature, signatureMetadata, and metadata fields`() = runBlocking {
        val draftId = "draft_test_sig_123"
        val uid = "user_prepare_sig"
        val mockUser = mockk<FirebaseUser>()
        every { mockUser.uid } returns uid
        every { authRepository.currentUser.value } returns mockUser
        every { authRepository.currentUserId } returns uid

        val privateSettingsFlow = kotlinx.coroutines.flow.MutableStateFlow<com.saurabh.artifact.model.UserPrivateSettings?>(null)
        every { authRepository.privateSettings } returns privateSettingsFlow
        val tokenResult = mockk<com.google.firebase.auth.GetTokenResult>()
        every { tokenResult.claims } returns mapOf("activeSessionId" to "session_active_777")
        val tokenTask = mockk<Task<com.google.firebase.auth.GetTokenResult>>()
        every { mockUser.getIdToken(false) } returns tokenTask
        coEvery { tokenTask.await() } returns tokenResult
        coEvery { draftRepository.updateEpisodeNumber(any(), any()) } returns Result.success(Unit)

        var capturedPayload: Map<String, Any?>? = null

        val deviceSecurityManager = DeviceSecurityManager()
        val repo = object : ArtifactPublishingRepository(
            context = context,
            firestore = firestore,
            storage = storage,
            functions = functions,
            draftRepository = { draftRepository },
            storageManager = storageManager,
            diagnosticLogger = TestNoOpDiagnosticLogger,
            authRepository = { authRepository },
            deviceSecurityManager = deviceSecurityManager
        ) {
            override suspend fun callCallable(functionName: String, data: Map<String, Any?>): Map<*, *>? {
                capturedPayload = data
                return mapOf("episodeNumber" to 5L)
            }
        }

        val draft = ArtifactDraftEntity(
            id = draftId,
            userId = uid,
            localAudioPath = "/tmp/audio.m4a",
            title = "Test Reflection Title",
            emotions = listOf(com.saurabh.artifact.model.Emotion.HOPEFUL)
        )

        val result = repo.preparePublish(draft)
        assertTrue(result.isSuccess)
        assertNotNull(capturedPayload)

        val payload = capturedPayload!!
        assertEquals(draftId, payload["draftId"])
        assertEquals("Test Reflection Title", payload["title"])
        assertNotNull(payload["metadataDigest"])
        assertNotNull(payload["devicePublicKey"])
        assertNotNull(payload["deviceKeyId"])
        assertNotNull(payload["signature"])

        @Suppress("UNCHECKED_CAST")
        val metadata = payload["signatureMetadata"] as? Map<String, Any?>
        assertNotNull(metadata)
        assertEquals(payload["deviceKeyId"], metadata!!["deviceKeyId"])
        assertNotNull(metadata["timestamp"])
        assertNotNull(metadata["nonce"])
    }

    @Test
    fun `isTransientError returns false for fresh HTTP 403 storage exception`() {
        val repo = ArtifactPublishingRepository(
            context = context,
            firestore = firestore,
            storage = storage,
            functions = functions,
            draftRepository = { draftRepository },
            storageManager = storageManager,
            diagnosticLogger = TestNoOpDiagnosticLogger,
            authRepository = { authRepository },
            deviceSecurityManager = DeviceSecurityManager()
        )

        val storageException = StorageException.fromExceptionAndHttpCode(null, 403)!!
        val isTransient = repo.isTransientError(storageException)

        assertFalse("Fresh HTTP 403 without existing session must NOT be treated as transient", isTransient)
    }

    @Test
    fun `ArtifactChapter serialization and Room converter test`() {
        val chapter = com.saurabh.artifact.model.ArtifactChapter(
            title = "Introduction",
            startTimeMs = 0L,
            promptId = "p123"
        )
        val json = kotlinx.serialization.json.Json.encodeToString(chapter)
        val decoded = kotlinx.serialization.json.Json.decodeFromString<com.saurabh.artifact.model.ArtifactChapter>(json)

        assertEquals("Introduction", decoded.title)
        assertEquals(0L, decoded.startTimeMs)
        assertEquals("p123", decoded.promptId)

        val converters = com.saurabh.artifact.data.local.Converters()
        val chapterList = listOf(chapter)
        val convertedString = converters.fromArtifactChapterList(chapterList)
        val restoredList = converters.toArtifactChapterList(convertedString)

        assertEquals(1, restoredList.size)
        assertEquals("Introduction", restoredList[0].title)
    }
}
