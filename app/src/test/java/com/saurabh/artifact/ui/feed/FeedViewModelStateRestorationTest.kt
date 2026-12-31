package com.saurabh.artifact.ui.feed

import androidx.lifecycle.SavedStateHandle
import com.google.firebase.firestore.FirebaseFirestore
import com.saurabh.artifact.audio.PlaybackCoordinator
import com.saurabh.artifact.audio.PublishStateManager
import com.saurabh.artifact.domain.feed.GetFeedFlowUseCase
import com.saurabh.artifact.domain.feed.GetPersonalizedFeedFlowUseCase
import com.saurabh.artifact.domain.prompt.GetReflectionPromptUseCase
import com.saurabh.artifact.model.FeedTab
import com.saurabh.artifact.repository.*
import com.saurabh.artifact.service.AdManager
import com.saurabh.artifact.service.FeedComposer
import com.saurabh.artifact.service.FeedSeparatorMapper
import com.saurabh.artifact.service.PersonalizationEngine
import com.saurabh.artifact.security.UploadGuard
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.startup.StartupCoordinator
import com.saurabh.artifact.util.MemoryManager
import com.saurabh.artifact.util.OnboardingManager
import io.mockk.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.*
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class FeedViewModelStateRestorationTest {

    private val artifactRepository = mockk<ArtifactRepository>(relaxed = true)
    private val artifactEngagementRepository = mockk<ArtifactEngagementRepository>(relaxed = true)
    private val authRepository = mockk<AuthRepository>(relaxed = true)
    private val notificationRepository = mockk<NotificationRepository>(relaxed = true)
    private val communityRepository = mockk<CommunityRepository>(relaxed = true)
    private val personalizationEngine = mockk<PersonalizationEngine>(relaxed = true)
    private val adManager = mockk<AdManager>(relaxed = true)
    private val memoryManager = mockk<MemoryManager>(relaxed = true)
    private val onboardingManager = mockk<OnboardingManager>(relaxed = true)
    private val startupCoordinator = mockk<StartupCoordinator>(relaxed = true)
    private val savedArtifactManager = mockk<SavedArtifactManager>(relaxed = true)
    private val firestore = mockk<FirebaseFirestore>(relaxed = true)
    private val audioPlayer = mockk<PlaybackCoordinator>(relaxed = true)
    private val publishStateManager = mockk<PublishStateManager>(relaxed = true)
    private val uploadGuard = mockk<UploadGuard>(relaxed = true)
    private val feedComposer = mockk<FeedComposer>(relaxed = true)
    private val feedSeparatorMapper = mockk<FeedSeparatorMapper>(relaxed = true)
    private val getFeedFlowUseCase = mockk<GetFeedFlowUseCase>(relaxed = true)
    private val getPersonalizedFeedFlowUseCase = mockk<GetPersonalizedFeedFlowUseCase>(relaxed = true)
    private val getReflectionPromptUseCase = mockk<GetReflectionPromptUseCase>(relaxed = true)
    private val diagnosticLogger = mockk<DiagnosticLogger>(relaxed = true)

    private val testDispatcher = UnconfinedTestDispatcher()

    @Before
    fun setup() {
        Dispatchers.setMain(testDispatcher)
        
        every { authRepository.currentUser } returns MutableStateFlow(null)
        every { artifactRepository.moderationRepository.get().events } returns MutableSharedFlow()
        every { onboardingManager.isMnemonicSaved } returns MutableStateFlow(true)
        every { startupCoordinator.stage } returns MutableStateFlow(com.saurabh.artifact.startup.StartupStage.ARRIVAL)
        every { audioPlayer.currentArtifact } returns MutableStateFlow(null)
        every { audioPlayer.isPlaying } returns MutableStateFlow(false)
        every { audioPlayer.isBuffering } returns MutableStateFlow(false)
        every { audioPlayer.currentPosition } returns flowOf()
        every { audioPlayer.duration } returns flowOf()
        every { publishStateManager.currentPublishState } returns MutableStateFlow(null)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        unmockkAll()
    }

    private fun createViewModel(savedStateHandle: SavedStateHandle): FeedViewModel {
        return FeedViewModel(
            savedStateHandle = savedStateHandle,
            artifactRepository = artifactRepository,
            artifactEngagementRepository = artifactEngagementRepository,
            authRepository = authRepository,
            notificationRepository = notificationRepository,
            communityRepository = communityRepository,
            personalizationEngine = personalizationEngine,
            adManager = adManager,
            memoryManager = memoryManager,
            onboardingManager = onboardingManager,
            startupCoordinator = startupCoordinator,
            savedArtifactManager = savedArtifactManager,
            firestore = firestore,
            audioPlayer = audioPlayer,
            publishStateManager = publishStateManager,
            uploadGuard = uploadGuard,
            feedComposer = feedComposer,
            feedSeparatorMapper = feedSeparatorMapper,
            getFeedFlowUseCase = getFeedFlowUseCase,
            getPersonalizedFeedFlowUseCase = getPersonalizedFeedFlowUseCase,
            getReflectionPromptUseCase = getReflectionPromptUseCase,
            diagnosticLogger = diagnosticLogger
        )
    }

    @Test
    fun `initial restoration from SavedStateHandle is reflected in selectedTab`() {
        val savedStateHandle = SavedStateHandle(
            mapOf(
                "selected_tab" to FeedTab.RECENT.name
            )
        )
        val viewModel = createViewModel(savedStateHandle)

        assertEquals(FeedTab.RECENT, viewModel.selectedTab.value)
    }

    @Test
    fun `setting tab updates SavedStateHandle`() {
        val savedStateHandle = SavedStateHandle()
        val viewModel = createViewModel(savedStateHandle)
        
        viewModel.selectTab(FeedTab.RESONANT)
        
        assertEquals("RESONANT", savedStateHandle.get<String>("selected_tab"))
    }

    @Test
    fun `process recreation restores tab state correctly`() {
        val savedStateHandle = SavedStateHandle()
        val viewModel1 = createViewModel(savedStateHandle)
        
        viewModel1.selectTab(FeedTab.FOLLOWING)
        
        // Simulate process recreation by reusing the same SavedStateHandle
        val viewModel2 = createViewModel(savedStateHandle)

        assertEquals(FeedTab.FOLLOWING, viewModel2.selectedTab.value)
    }

    @Test
    fun `repeated tab updates result in final value in SavedStateHandle`() {
        val savedStateHandle = SavedStateHandle()
        val viewModel = createViewModel(savedStateHandle)

        viewModel.selectTab(FeedTab.RECENT)
        viewModel.selectTab(FeedTab.RESONANT)
        viewModel.selectTab(FeedTab.FOLLOWING)
        
        assertEquals("FOLLOWING", savedStateHandle.get<String>("selected_tab"))
        assertEquals(FeedTab.FOLLOWING, viewModel.selectedTab.value)
    }
}
