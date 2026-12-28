package com.saurabh.artifact.ui.recording

import androidx.lifecycle.SavedStateHandle
import com.google.firebase.auth.FirebaseUser
import com.saurabh.artifact.audio.RecordingSessionManager
import com.saurabh.artifact.data.local.UserSessionManager
import com.saurabh.artifact.diagnostics.FakeDiagnosticLogger
import com.saurabh.artifact.model.EmotionalTone
import com.saurabh.artifact.model.PromptCategory
import com.saurabh.artifact.model.ReflectionPrompt
import com.saurabh.artifact.model.User
import com.saurabh.artifact.repository.ArtifactRepository
import com.saurabh.artifact.repository.AuthRepository
import com.saurabh.artifact.repository.PromptRepository
import com.saurabh.artifact.repository.SettingsRepository
import com.saurabh.artifact.repository.UserRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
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
class RecordingViewModelPersonalQuestionTest {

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

    private val mockFirebaseUserA = mockk<FirebaseUser>(relaxed = true) {
        every { uid } returns "user_A"
    }

    private val personalPromptA = ReflectionPrompt(
        id = "B1_001",
        question = "What made you smile today, User A?",
        category = PromptCategory.SELF_REFLECTION,
        tone = EmotionalTone.REFLECTIVE
    )

    private val personalPromptB = ReflectionPrompt(
        id = "B1_002",
        question = "What are you grateful for, User B?",
        category = PromptCategory.GRATITUDE,
        tone = EmotionalTone.REFLECTIVE
    )

    @Before
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
        every { authRepository.currentUser } returns MutableStateFlow(mockFirebaseUserA)
        coEvery { recordingSessionManager.sessionState } returns MutableStateFlow(RecordingSessionManager.SessionState())
        coEvery { recordingSessionManager.amplitude } returns MutableStateFlow(0)
        coEvery { promptManager.ensureHydrated(any(), any()) } returns com.saurabh.artifact.repository.PromptHydrationState.Hydrated("user_A", 0, false)
        coEvery { promptManager.isHydrationEstablished(any()) } returns true
        coEvery { promptManager.isPromptConsumed(any(), any()) } returns false
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun `1 - Personal Questions source is detected correctly when nav argument is PERSONAL`() = runTest {
        val savedStateHandle = SavedStateHandle(mapOf("questionSource" to "PERSONAL"))
        coEvery { promptRepository.getPersonalPromptsForUser("user_A") } returns listOf(personalPromptA)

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

        val currentPrompt = viewModel.uiState.value.currentPrompt
        assertNotNull(currentPrompt)
        assertEquals(personalPromptA.id, currentPrompt?.id)
        assertEquals(personalPromptA.question, currentPrompt?.question)
    }

    @Test
    fun `2 - Only authenticated user's questions are retrieved`() = runTest {
        val savedStateHandle = SavedStateHandle(mapOf("questionSource" to "PERSONAL"))
        coEvery { promptRepository.getPersonalPromptsForUser("user_A") } returns listOf(personalPromptA)
        coEvery { promptRepository.getPersonalPromptsForUser("user_B") } returns listOf(personalPromptB)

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

        assertEquals("What made you smile today, User A?", viewModel.uiState.value.currentPrompt?.question)
        coVerify(exactly = 1) { promptRepository.getPersonalPromptsForUser("user_A") }
        coVerify(exactly = 0) { promptRepository.getPersonalPromptsForUser("user_B") }
    }

    @Test
    fun `3 - Another user's questions are never displayed`() = runTest {
        val savedStateHandle = SavedStateHandle(mapOf("questionSource" to "PERSONAL"))
        coEvery { promptRepository.getPersonalPromptsForUser("user_A") } returns emptyList()
        coEvery { promptRepository.getPersonalPromptsForUser("user_B") } returns listOf(personalPromptB)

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

        val currentPrompt = viewModel.uiState.value.currentPrompt
        if (currentPrompt != null) {
            assertTrue(currentPrompt.id != personalPromptB.id)
        }
    }

    @Test
    fun `4 - An empty question bank is handled gracefully without crashing`() = runTest {
        val savedStateHandle = SavedStateHandle(mapOf("questionSource" to "PERSONAL"))
        coEvery { promptRepository.getPersonalPromptsForUser("user_A") } returns emptyList()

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

        assertNotNull(viewModel.uiState.value)
    }

    @Test
    fun `5 - Existing default question source still works`() = runTest {
        val savedStateHandle = SavedStateHandle(mapOf("questionSource" to "DEFAULT"))
        every { settingsRepository.questionSource } returns flowOf("DEFAULT")
        coEvery { promptManager.getNextPromptForUser("user_A", 1) } returns com.saurabh.artifact.model.PromptSelectionResult.Success(
            personalPromptA, 1
        )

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
        coVerify { promptManager.getNextPromptForUser("user_A", 1) }
    }

    @Test
    fun `6 - Selected question remains unchanged during recomposition`() = runTest {
        val savedStateHandle = SavedStateHandle(mapOf("questionSource" to "PERSONAL"))
        coEvery { promptRepository.getPersonalPromptsForUser("user_A") } returns listOf(personalPromptA)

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
        val promptBefore = viewModel.uiState.value.currentPrompt

        viewModel.startRecording()
        testDispatcher.scheduler.advanceUntilIdle()

        val promptAfter = viewModel.uiState.value.currentPrompt
        assertEquals(promptBefore?.id, promptAfter?.id)
        assertEquals(promptBefore?.question, promptAfter?.question)
    }

    @Test
    fun `7 - Selected question remains unchanged during pause and resume`() = runTest {
        val savedStateHandle = SavedStateHandle(mapOf("questionSource" to "PERSONAL"))
        coEvery { promptRepository.getPersonalPromptsForUser("user_A") } returns listOf(personalPromptA)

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
        val initialPrompt = viewModel.uiState.value.currentPrompt

        viewModel.pauseRecording()
        testDispatcher.scheduler.advanceUntilIdle()
        assertEquals(initialPrompt?.id, viewModel.uiState.value.currentPrompt?.id)

        viewModel.resumeRecording()
        testDispatcher.scheduler.advanceUntilIdle()
        assertEquals(initialPrompt?.id, viewModel.uiState.value.currentPrompt?.id)
    }

    @Test
    fun `8 - Cancelling a recording does not consume a question`() = runTest {
        val savedStateHandle = SavedStateHandle(mapOf("questionSource" to "PERSONAL"))
        coEvery { promptRepository.getPersonalPromptsForUser("user_A") } returns listOf(personalPromptA)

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

        coVerify(exactly = 0) { promptManager.markPromptConsumed(any(), any()) }
        coVerify(exactly = 0) { promptRepository.markAsConsumed(any()) }
    }

    @Test
    fun `9 - Recording interruption does not consume a question`() = runTest {
        val savedStateHandle = SavedStateHandle(mapOf("questionSource" to "PERSONAL"))
        coEvery { promptRepository.getPersonalPromptsForUser("user_A") } returns listOf(personalPromptA)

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

        viewModel.pauseRecording()
        testDispatcher.scheduler.advanceUntilIdle()

        coVerify(exactly = 0) { promptManager.markPromptConsumed(any(), any()) }
        coVerify(exactly = 0) { promptRepository.markAsConsumed(any()) }
    }
}
