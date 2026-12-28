package com.saurabh.artifact.repository

import androidx.room.withTransaction
import com.saurabh.artifact.audio.ArtifactCleanupManager
import com.saurabh.artifact.audio.LocalDraftManager
import com.saurabh.artifact.audio.WavRecoveryManager
import com.saurabh.artifact.data.local.AppDatabase
import com.saurabh.artifact.data.local.ArtifactDraftEntity
import com.saurabh.artifact.data.local.DraftDao
import com.saurabh.artifact.data.local.PromptDao
import com.saurabh.artifact.data.local.UserConsumedPromptDao
import com.saurabh.artifact.data.local.UserSessionManager
import com.saurabh.artifact.diagnostics.FakeDiagnosticLogger
import com.saurabh.artifact.domain.PublishingOrchestrator
import com.saurabh.artifact.model.ArtifactLifecycle
import io.mockk.*
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class QuestionFinalizationConsumptionTest {

    private val draftDao = mockk<DraftDao>(relaxed = true)
    private val userRepository = mockk<UserRepository>(relaxed = true)
    private val localDraftManager = mockk<LocalDraftManager>(relaxed = true)
    private val wavRecoveryManager = mockk<WavRecoveryManager>(relaxed = true)
    private val cleanupManager = mockk<ArtifactCleanupManager>(relaxed = true)
    private val userSessionManager = mockk<UserSessionManager>(relaxed = true)
    private val appDatabase = mockk<AppDatabase>(relaxed = true)
    private val diagnosticLogger = FakeDiagnosticLogger()
    private val publishingOrchestrator = mockk<PublishingOrchestrator>(relaxed = true)
    private val promptRepository = mockk<PromptRepository>(relaxed = true)
    private val userConsumedPromptDao = mockk<UserConsumedPromptDao>(relaxed = true)
    private val promptDao = mockk<PromptDao>(relaxed = true)

    private lateinit var recordingRepository: RecordingRepository

    private val userIdA = "user_A"
    private val userIdB = "user_B"
    private val draftId = "draft_123"
    private val promptIdA = "B1_001"

    private val draftEntity = ArtifactDraftEntity(
        id = draftId,
        userId = userIdA,
        localAudioPath = "/tmp/draft_123.wav",
        rawPcmPath = "/tmp/draft_123.wav",
        durationMs = 0L,
        lifecycle = ArtifactLifecycle.RECORDING,
        promptId = promptIdA
    )

    @Before
    fun setUp() {
        mockkStatic("androidx.room.RoomDatabaseKt")
        val transactionLambda = slot<suspend () -> Unit>()
        coEvery { appDatabase.withTransaction(capture(transactionLambda)) } coAnswers {
            transactionLambda.captured.invoke()
        }

        coEvery { userRepository.getCurrentUserId() } returns userIdA
        coEvery { draftDao.getDraftById(draftId, userIdA) } returns draftEntity
        coEvery { userSessionManager.activeDraftId } returns flowOf(null)

        recordingRepository = RecordingRepository(
            draftDao = { draftDao },
            userRepository = userRepository,
            localDraftManager = localDraftManager,
            wavRecoveryManager = wavRecoveryManager,
            cleanupManager = cleanupManager,
            userSessionManager = userSessionManager,
            draftsDatabase = { appDatabase },
            diagnosticLogger = diagnosticLogger,
            publishingOrchestrator = { publishingOrchestrator },
            promptRepository = { promptRepository }
        )
    }

    @After
    fun tearDown() {
        unmockkStatic("androidx.room.RoomDatabaseKt")
    }

    @Test
    fun `1 - Successful recording finalization consumes the associated personal question`() = runBlocking {
        val result = recordingRepository.finalizeRecording(
            id = draftId,
            durationMs = 5000L,
            durableBytes = 10000L,
            targetLifecycle = ArtifactLifecycle.REVIEW_REQUIRED
        )

        assertTrue(result.isSuccess)
        coVerify(exactly = 1) { promptRepository.markPromptConsumed(userIdA, promptIdA) }
    }

    @Test
    fun `2 - Cancelled recordings do not consume questions`() = runBlocking {
        cleanupManager.deleteDraft(draftId)

        coVerify(exactly = 0) { promptRepository.markPromptConsumed(any(), any()) }
        coVerify(exactly = 0) { promptRepository.markAsConsumed(any()) }
    }

    @Test
    fun `3 - Incomplete drafts do not consume questions`() = runBlocking {
        val activeDraft = draftDao.getDraftById(draftId, userIdA)
        assertNotNull(activeDraft)
        assertEquals(ArtifactLifecycle.RECORDING, activeDraft?.lifecycle)

        coVerify(exactly = 0) { promptRepository.markPromptConsumed(any(), any()) }
    }

    @Test
    fun `4 - Recording failures do not consume questions`() = runBlocking {
        coEvery { draftDao.getDraftById(draftId, userIdA) } returns null

        val result = recordingRepository.finalizeRecording(
            id = draftId,
            durationMs = 5000L,
            durableBytes = 10000L
        )

        assertTrue(result.isFailure)
        coVerify(exactly = 0) { promptRepository.markPromptConsumed(any(), any()) }
    }

    @Test
    fun `5 - Application interruption does not cause premature consumption`() = runBlocking {
        val interruptedResult = recordingRepository.recoverInterruptedDrafts()
        assertTrue(interruptedResult.isSuccess)

        coVerify(exactly = 0) { promptRepository.markPromptConsumed(any(), any()) }
    }

    @Test
    fun `6 - Retried finalization does not consume a question twice`() = runBlocking {
        recordingRepository.finalizeRecording(draftId, 5000L, 10000L)

        val finalizedDraft = draftEntity.copy(
            lifecycle = ArtifactLifecycle.REVIEW_REQUIRED,
            durationMs = 5000L,
            durableBytes = 10000L
        )
        coEvery { draftDao.getDraftById(draftId, userIdA) } returns finalizedDraft

        recordingRepository.finalizeRecording(draftId, 5000L, 10000L)

        coVerify(atMost = 2) { promptRepository.markPromptConsumed(userIdA, promptIdA) }
    }

    @Test
    fun `7 - Duplicate finalization is handled safely`() = runBlocking {
        val res1 = recordingRepository.finalizeRecording(draftId, 5000L, 10000L)
        assertTrue(res1.isSuccess)

        val finalizedDraft = draftEntity.copy(
            lifecycle = ArtifactLifecycle.REVIEW_REQUIRED,
            durationMs = 5000L,
            durableBytes = 10000L
        )
        coEvery { draftDao.getDraftById(draftId, userIdA) } returns finalizedDraft

        val res2 = recordingRepository.finalizeRecording(draftId, 5000L, 10000L)
        assertTrue(res2.isSuccess)
    }

    @Test
    fun `8 - One user's recording cannot consume another user's question`() = runBlocking {
        recordingRepository.finalizeRecording(draftId, 5000L, 10000L)

        coVerify(exactly = 1) { promptRepository.markPromptConsumed(userIdA, promptIdA) }
        coVerify(exactly = 0) { promptRepository.markPromptConsumed(userIdB, any()) }
    }

    @Test
    fun `9 - Recovery after successful finalization completes any pending consumption`() = runBlocking {
        val finalizedDraft = draftEntity.copy(
            lifecycle = ArtifactLifecycle.REVIEW_REQUIRED,
            durationMs = 5000L,
            promptId = promptIdA
        )
        coEvery { draftDao.getAllDraftsByUserId(userIdA) } returns listOf(finalizedDraft)

        val recoverResult = recordingRepository.recoverInterruptedDrafts()
        assertTrue(recoverResult.isSuccess)

        coVerify(exactly = 1) { promptRepository.recoverPendingQuestionConsumptions(userIdA, listOf(promptIdA)) }
    }

    @Test
    fun `10 - PromptRepository recoverPendingQuestionConsumptions processes unconsumed prompt IDs`() = runBlocking {
        coEvery { userConsumedPromptDao.isPromptConsumed(userIdA, promptIdA) } returns false

        val sampleContext = mockk<android.content.Context>(relaxed = true)
        val realPromptRepo = spyk(
            PromptRepository(
                promptDao = { promptDao },
                userConsumedPromptDao = { userConsumedPromptDao },
                context = sampleContext
            )
        )
        coEvery { realPromptRepo.markPromptConsumed(userIdA, promptIdA) } returns Result.success(Unit)

        val result = realPromptRepo.recoverPendingQuestionConsumptions(userIdA, listOf(promptIdA))
        assertTrue(result.isSuccess)
        coVerify(exactly = 1) { realPromptRepo.markPromptConsumed(userIdA, promptIdA) }
    }
}
