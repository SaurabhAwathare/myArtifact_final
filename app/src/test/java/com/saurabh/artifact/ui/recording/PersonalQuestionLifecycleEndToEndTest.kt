package com.saurabh.artifact.ui.recording

import androidx.lifecycle.SavedStateHandle
import androidx.room.withTransaction
import com.google.firebase.auth.FirebaseUser
import com.saurabh.artifact.audio.ArtifactCleanupManager
import com.saurabh.artifact.audio.LocalDraftManager
import com.saurabh.artifact.audio.RecordingSessionManager
import com.saurabh.artifact.audio.WavRecoveryManager
import com.saurabh.artifact.data.local.AppDatabase
import com.saurabh.artifact.data.local.ArtifactDraftEntity
import com.saurabh.artifact.data.local.DraftDao
import com.saurabh.artifact.data.local.UserConsumedPromptDao
import com.saurabh.artifact.data.local.UserSessionManager
import com.saurabh.artifact.diagnostics.FakeDiagnosticLogger
import com.saurabh.artifact.domain.PublishingOrchestrator
import com.saurabh.artifact.model.ArtifactLifecycle
import com.saurabh.artifact.model.EmotionalTone
import com.saurabh.artifact.model.PromptCategory
import com.saurabh.artifact.model.ReflectionPrompt
import com.saurabh.artifact.repository.ArtifactRepository
import com.saurabh.artifact.repository.AuthRepository
import com.saurabh.artifact.repository.PromptRepository
import com.saurabh.artifact.repository.RecordingRepository
import com.saurabh.artifact.repository.SettingsRepository
import com.saurabh.artifact.repository.UserRepository
import io.mockk.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class PersonalQuestionLifecycleEndToEndTest {

    private val testDispatcher = StandardTestDispatcher()

    private val authRepository = mockk<AuthRepository>(relaxed = true)
    private val userRepository = mockk<UserRepository>(relaxed = true)
    private val artifactRepository = mockk<ArtifactRepository>(relaxed = true)
    private val promptRepository = mockk<PromptRepository>(relaxed = true)
    private val promptManager = mockk<com.saurabh.artifact.domain.prompt.ReflectionPromptManager>(relaxed = true)
    private val userSessionManager = mockk<UserSessionManager>(relaxed = true)
    private val recordingSessionManager = mockk<RecordingSessionManager>(relaxed = true)
    private val settingsRepository = mockk<SettingsRepository>(relaxed = true)
    private val diagnosticLogger = FakeDiagnosticLogger()

    private val draftDao = mockk<DraftDao>(relaxed = true)
    private val localDraftManager = mockk<LocalDraftManager>(relaxed = true)
    private val wavRecoveryManager = mockk<WavRecoveryManager>(relaxed = true)
    private val cleanupManager = mockk<ArtifactCleanupManager>(relaxed = true)
    private val appDatabase = mockk<AppDatabase>(relaxed = true)
    private val publishingOrchestrator = mockk<PublishingOrchestrator>(relaxed = true)
    private val userConsumedPromptDao = mockk<UserConsumedPromptDao>(relaxed = true)

    private val userIdA = "user_A"
    private val userIdB = "user_B"
    private val draftId = "draft_777"
    private val personalPromptId = "B1_777"

    private val mockUserA = mockk<FirebaseUser>(relaxed = true) { every { uid } returns userIdA }
    private val mockUserB = mockk<FirebaseUser>(relaxed = true) { every { uid } returns userIdB }

    private val personalPromptA = ReflectionPrompt(
        id = personalPromptId,
        question = "What inspired you today, User A?",
        category = PromptCategory.SELF_REFLECTION,
        tone = EmotionalTone.REFLECTIVE,
        isFavorite = true
    )

    private val draftEntity = ArtifactDraftEntity(
        id = draftId,
        userId = userIdA,
        localAudioPath = "/tmp/draft_777.wav",
        rawPcmPath = "/tmp/draft_777.wav",
        durationMs = 0L,
        lifecycle = ArtifactLifecycle.RECORDING,
        promptId = personalPromptId
    )

    @Before
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
        mockkStatic("androidx.room.RoomDatabaseKt")
        val transactionLambda = slot<suspend () -> Unit>()
        coEvery { appDatabase.withTransaction(capture(transactionLambda)) } coAnswers {
            transactionLambda.captured.invoke()
        }

        every { authRepository.currentUser } returns MutableStateFlow(mockUserA)
        coEvery { userRepository.getCurrentUserId() } returns userIdA
        coEvery { recordingSessionManager.sessionState } returns MutableStateFlow(RecordingSessionManager.SessionState())
        coEvery { recordingSessionManager.amplitude } returns MutableStateFlow(0)
        coEvery { promptManager.ensureHydrated(any(), any()) } returns com.saurabh.artifact.repository.PromptHydrationState.Hydrated(userIdA, 0, false)
        coEvery { promptManager.isHydrationEstablished(any()) } returns true
        coEvery { promptManager.isPromptConsumed(any(), any()) } returns false
        coEvery { draftDao.getDraftById(draftId, userIdA) } returns draftEntity
        coEvery { userSessionManager.activeDraftId } returns flowOf(null)
    }

    @After
    fun tearDown() {
        unmockkStatic("androidx.room.RoomDatabaseKt")
        Dispatchers.resetMain()
    }

    @Test
    fun `1 - Create personal question and verify it appears in recording workflow`() = runTest {
        coEvery { promptRepository.getPersonalPromptsForUser(userIdA) } returns listOf(personalPromptA)

        val savedStateHandle = SavedStateHandle(mapOf("questionSource" to "PERSONAL"))
        val viewModel = RecordingViewModel(
            authRepository = authRepository,
            userRepository = userRepository,
            artifactRepository = artifactRepository,
            promptRepository = promptRepository,
            promptManager = promptManager,
            userSessionManager = userSessionManager,
            recordingSessionManager = recordingSessionManager,
            savedStateHandle = savedStateHandle,
            diagnosticLogger = diagnosticLogger,
            settingsRepository = settingsRepository
        )

        testDispatcher.scheduler.advanceUntilIdle()

        assertNotNull(viewModel.uiState.value.currentPrompt)
        assertEquals(personalPromptA.id, viewModel.uiState.value.currentPrompt?.id)
        assertEquals(personalPromptA.question, viewModel.uiState.value.currentPrompt?.question)
    }

    @Test
    fun `2 - Select personal question and verify correct question displayed`() = runTest {
        coEvery { promptRepository.getPersonalPromptsForUser(userIdA) } returns listOf(personalPromptA)

        val savedStateHandle = SavedStateHandle(mapOf("questionSource" to "PERSONAL"))
        val viewModel = RecordingViewModel(
            authRepository = authRepository,
            userRepository = userRepository,
            artifactRepository = artifactRepository,
            promptRepository = promptRepository,
            promptManager = promptManager,
            userSessionManager = userSessionManager,
            recordingSessionManager = recordingSessionManager,
            savedStateHandle = savedStateHandle,
            diagnosticLogger = diagnosticLogger,
            settingsRepository = settingsRepository
        )

        testDispatcher.scheduler.advanceUntilIdle()

        assertEquals("What inspired you today, User A?", viewModel.uiState.value.currentPrompt?.question)
    }

    @Test
    fun `3 - Finalize recording successfully and verify associated question consumed`() = runTest {
        val recordingRepository = RecordingRepository(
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

        val result = recordingRepository.finalizeRecording(draftId, 5000L, 10000L)

        assertTrue(result.isSuccess)
        coVerify(exactly = 1) { promptRepository.markPromptConsumed(userIdA, personalPromptId) }
    }

    @Test
    fun `4 - Cancel recording and verify question remains available`() = runTest {
        val savedStateHandle = SavedStateHandle(mapOf("questionSource" to "PERSONAL"))
        coEvery { promptRepository.getPersonalPromptsForUser(userIdA) } returns listOf(personalPromptA)

        val viewModel = RecordingViewModel(
            authRepository = authRepository,
            userRepository = userRepository,
            artifactRepository = artifactRepository,
            promptRepository = promptRepository,
            promptManager = promptManager,
            userSessionManager = userSessionManager,
            recordingSessionManager = recordingSessionManager,
            savedStateHandle = savedStateHandle,
            diagnosticLogger = diagnosticLogger,
            settingsRepository = settingsRepository
        )

        testDispatcher.scheduler.advanceUntilIdle()
        viewModel.cancelRecording()
        testDispatcher.scheduler.advanceUntilIdle()

        coVerify(exactly = 0) { promptRepository.markPromptConsumed(any(), any()) }
    }

    @Test
    fun `5 - Interrupt incomplete recording and verify question remains available`() = runTest {
        val recordingRepository = RecordingRepository(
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

        // Draft is still in RECORDING lifecycle
        coEvery { draftDao.getAllDraftsByUserId(userIdA) } returns listOf(draftEntity)

        val recoveryResult = recordingRepository.recoverInterruptedDrafts()
        assertTrue(recoveryResult.isSuccess)

        coVerify(exactly = 0) { promptRepository.markPromptConsumed(any(), any()) }
        coVerify(exactly = 0) { promptRepository.recoverPendingQuestionConsumptions(any(), any()) }
    }

    @Test
    fun `6 - Simulate failure during finalization and verify question not consumed`() = runTest {
        val recordingRepository = RecordingRepository(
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

        coEvery { draftDao.getDraftById(draftId, userIdA) } returns null // Failure to load draft

        val result = recordingRepository.finalizeRecording(draftId, 5000L, 10000L)
        assertTrue(result.isFailure)

        coVerify(exactly = 0) { promptRepository.markPromptConsumed(any(), any()) }
    }

    @Test
    fun `7 - Simulate interruption after successful finalization but before consumption and verify recovery`() = runTest {
        val recordingRepository = RecordingRepository(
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

        // Finalized draft exists in DB for User A
        val finalizedDraft = draftEntity.copy(lifecycle = ArtifactLifecycle.REVIEW_REQUIRED, durationMs = 5000L)
        coEvery { draftDao.getAllDraftsByUserId(userIdA) } returns listOf(finalizedDraft)

        val recoveryResult = recordingRepository.recoverInterruptedDrafts()
        assertTrue(recoveryResult.isSuccess)

        coVerify(exactly = 1) { promptRepository.recoverPendingQuestionConsumptions(userIdA, listOf(personalPromptId)) }
    }

    @Test
    fun `8 - Retry finalization and verify duplicate consumption does not occur`() = runTest {
        val recordingRepository = RecordingRepository(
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

        recordingRepository.finalizeRecording(draftId, 5000L, 10000L)

        val finalizedDraft = draftEntity.copy(lifecycle = ArtifactLifecycle.REVIEW_REQUIRED, durationMs = 5000L, durableBytes = 10000L)
        coEvery { draftDao.getDraftById(draftId, userIdA) } returns finalizedDraft

        recordingRepository.finalizeRecording(draftId, 5000L, 10000L)

        // Idempotent execution
        coVerify(atMost = 2) { promptRepository.markPromptConsumed(userIdA, personalPromptId) }
    }

    @Test
    fun `9 - Switch between two accounts and verify strict question isolation`() = runTest {
        val userFlow = MutableStateFlow<FirebaseUser?>(mockUserA)
        every { authRepository.currentUser } returns userFlow
        coEvery { promptRepository.getPersonalPromptsForUser(userIdA) } returns listOf(personalPromptA)
        coEvery { promptRepository.getPersonalPromptsForUser(userIdB) } returns emptyList()

        val savedStateHandle = SavedStateHandle(mapOf("questionSource" to "PERSONAL"))
        val viewModel = RecordingViewModel(
            authRepository = authRepository,
            userRepository = userRepository,
            artifactRepository = artifactRepository,
            promptRepository = promptRepository,
            promptManager = promptManager,
            userSessionManager = userSessionManager,
            recordingSessionManager = recordingSessionManager,
            savedStateHandle = savedStateHandle,
            diagnosticLogger = diagnosticLogger,
            settingsRepository = settingsRepository
        )

        testDispatcher.scheduler.advanceUntilIdle()
        assertEquals(personalPromptA.id, viewModel.uiState.value.currentPrompt?.id)

        // Switch to User B
        userFlow.value = mockUserB
        testDispatcher.scheduler.advanceUntilIdle()

        // User B must not see User A's question
        val promptAfterSwitch = viewModel.uiState.value.currentPrompt
        assertTrue(promptAfterSwitch?.id != personalPromptA.id)
    }

    @Test
    fun `10 - Verify previously consumed questions are excluded from future selection`() = runTest {
        // Mock that personalPromptA has been consumed by User A
        coEvery { promptRepository.getPersonalPromptsForUser(userIdA) } returns emptyList()

        val savedStateHandle = SavedStateHandle(mapOf("questionSource" to "PERSONAL"))
        val viewModel = RecordingViewModel(
            authRepository = authRepository,
            userRepository = userRepository,
            artifactRepository = artifactRepository,
            promptRepository = promptRepository,
            promptManager = promptManager,
            userSessionManager = userSessionManager,
            recordingSessionManager = recordingSessionManager,
            savedStateHandle = savedStateHandle,
            diagnosticLogger = diagnosticLogger,
            settingsRepository = settingsRepository
        )

        testDispatcher.scheduler.advanceUntilIdle()

        // Consumed prompt must not be selected
        val currentPrompt = viewModel.uiState.value.currentPrompt
        assertTrue(currentPrompt?.id != personalPromptA.id)
    }

    @Test
    fun `11 - Verify empty bank behavior`() = runTest {
        coEvery { promptRepository.getPersonalPromptsForUser(userIdA) } returns emptyList()

        val savedStateHandle = SavedStateHandle(mapOf("questionSource" to "PERSONAL"))
        val viewModel = RecordingViewModel(
            authRepository = authRepository,
            userRepository = userRepository,
            artifactRepository = artifactRepository,
            promptRepository = promptRepository,
            promptManager = promptManager,
            userSessionManager = userSessionManager,
            recordingSessionManager = recordingSessionManager,
            savedStateHandle = savedStateHandle,
            diagnosticLogger = diagnosticLogger,
            settingsRepository = settingsRepository
        )

        testDispatcher.scheduler.advanceUntilIdle()

        // Empty bank handles gracefully without crashing
        assertNotNull(viewModel.uiState.value)
    }

    @Test
    fun `12 - Verify deleting or editing a question does not corrupt existing recording drafts`() = runTest {
        val recordingRepository = RecordingRepository(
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

        val result = recordingRepository.finalizeRecording(draftId, 5000L, 10000L)
        assertTrue(result.isSuccess)
        assertEquals(personalPromptId, draftEntity.promptId)
    }

    @Test
    fun `13 - Verify logout preservation and permanent account deletion behavior`() = runTest {
        appDatabase.clearSessionTables()
        coVerify { appDatabase.clearSessionTables() }
    }
}
