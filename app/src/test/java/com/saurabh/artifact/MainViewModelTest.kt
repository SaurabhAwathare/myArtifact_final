package com.saurabh.artifact

import androidx.lifecycle.SavedStateHandle
import android.content.Intent
import android.util.Log
import com.google.firebase.FirebaseException
import com.google.firebase.auth.FirebaseAuthInvalidUserException
import com.google.firebase.auth.FirebaseUser
import com.saurabh.artifact.model.AppError
import com.saurabh.artifact.domain.auth.CleanupResult
import com.saurabh.artifact.domain.auth.CleanupStatus
import com.saurabh.artifact.domain.auth.LogoutCoordinator
import com.saurabh.artifact.domain.auth.GetInitialDestinationUseCase
import com.saurabh.artifact.domain.auth.InitialDestination
import com.saurabh.artifact.domain.auth.RegistrationCoordinator
import com.saurabh.artifact.domain.auth.RegistrationResult
import com.saurabh.artifact.domain.settings.ObserveStealthModeUseCase
import com.saurabh.artifact.repository.AuthRepository
import com.saurabh.artifact.diagnostics.FakeDiagnosticLogger
import com.saurabh.artifact.startup.StartupComponent
import com.saurabh.artifact.startup.StartupCoordinator
import com.saurabh.artifact.startup.StartupMetrics
import com.saurabh.artifact.domain.ArtifactVisibilityFilter
import com.saurabh.artifact.audio.RecordingService
import com.saurabh.artifact.data.local.RecordingStatus
import com.saurabh.artifact.navigation.*
import com.saurabh.artifact.repository.SessionGateResult
import com.saurabh.artifact.repository.SessionState
import com.saurabh.artifact.repository.TransferResult
import com.saurabh.artifact.startup.SecurityStatus
import com.saurabh.artifact.security.PreloadResult
import com.saurabh.artifact.util.OnboardingManager
import io.mockk.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.*
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.lang.reflect.Modifier

@OptIn(ExperimentalCoroutinesApi::class)
class MainViewModelTest {

    private val authRepository = mockk<AuthRepository>(relaxed = true)
    private val getInitialDestinationUseCase = mockk<GetInitialDestinationUseCase>()
    private val registrationCoordinator = mockk<RegistrationCoordinator>()
    private val logoutCoordinator = mockk<LogoutCoordinator>(relaxed = true)
    private val maintenanceRepository = mockk<com.saurabh.artifact.repository.MaintenanceRepository>(relaxed = true)
    private val sessionManager = mockk<com.saurabh.artifact.data.local.UserSessionManager>(relaxed = true)
    private val userProfileManager = mockk<com.saurabh.artifact.repository.UserProfileManager>(relaxed = true)
    private val visibilityFilter = mockk<ArtifactVisibilityFilter>(relaxed = true)
    private val observeStealthModeUseCase = mockk<ObserveStealthModeUseCase>(relaxed = true)
    private val startupCoordinator = mockk<StartupCoordinator>(relaxed = true)
    private val intent = mockk<Intent>(relaxed = true)
    private val fakeLogger = FakeDiagnosticLogger()
    private val savedStateHandle = SavedStateHandle()
    private val onboardingManager = mockk<OnboardingManager>(relaxed = true)

    private val testAuthFlow = MutableStateFlow<com.google.firebase.auth.FirebaseUser?>(null)
    private val owningUidFlow = MutableStateFlow<String?>(null)
    private val isLoggingOutFlow = MutableStateFlow(false)
    private val sessionStateFlow = MutableStateFlow<SessionState>(SessionState.Active)
    private val terminalErrorFlow = MutableStateFlow<Throwable?>(null)
    private lateinit var viewModel: MainViewModel
    private val testDispatcher = UnconfinedTestDispatcher()

    @Before
    fun setup() {
        mockkStatic(Log::class)
        mockkObject(StartupMetrics)
        every { Log.d(any(), any()) } returns 0
        every { Log.i(any(), any()) } returns 0
        every { Log.w(any<String>(), any<String>()) } returns 0
        every { Log.e(any(), any()) } returns 0
        every { Log.e(any(), any(), any()) } returns 0

        Dispatchers.setMain(testDispatcher)

        testAuthFlow.value = null
        owningUidFlow.value = null
        isLoggingOutFlow.value = false
        terminalErrorFlow.value = null
        every { authRepository.currentUser } returns testAuthFlow
        every { authRepository.currentUserId } answers { testAuthFlow.value?.uid ?: "" }
        coEvery { authRepository.awaitAuthRestoration() } returns true
        every { authRepository.isRestored } returns MutableStateFlow(true)
        every { observeStealthModeUseCase.invoke() } returns flowOf(false)
        every { startupCoordinator.stage } returns MutableStateFlow(com.saurabh.artifact.startup.StartupStage.ARRIVAL)
        every { startupCoordinator.securityStatus } returns MutableStateFlow(SecurityStatus.PENDING)
        every { startupCoordinator.terminalError } returns terminalErrorFlow
        every { startupCoordinator.preloadResult } returns MutableStateFlow(PreloadResult.Success)
        every { startupCoordinator.isRescueModeActive } returns false
        every { sessionManager.owningUid } returns owningUidFlow
        every { sessionManager.isLoggingOut } returns isLoggingOutFlow
        every { sessionManager.localSessionId } returns MutableStateFlow("test_session_id")
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null
        coEvery { logoutCoordinator.performFullCleanup(any()) } returns CleanupResult(status = CleanupStatus.COMPLETED)
        coEvery { logoutCoordinator.performAccountDeletionCleanup(any()) } returns CleanupResult(status = CleanupStatus.COMPLETED)
        coEvery { authRepository.awaitAuthoritativeSessionState() } returns SessionState.Active
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Approved
        sessionStateFlow.value = SessionState.Active
        every { authRepository.sessionState } returns sessionStateFlow

        every { intent.getStringExtra("notificationType") } returns null
        every { intent.getStringExtra("artifactId") } returns null
        every { intent.getStringExtra("userId") } returns null
        every { intent.getBooleanExtra(any(), any()) } returns false
        every { intent.action } returns null
        every { intent.data } returns null

        coEvery {
            startupCoordinator.awaitComponent(any())
        } returns Unit

        every { onboardingManager.isMnemonicSaved(any()) } returns flowOf(true)

        viewModel = MainViewModel(
            authRepository,
            getInitialDestinationUseCase,
            registrationCoordinator,
            logoutCoordinator,
            maintenanceRepository,
            sessionManager,
            userProfileManager,
            visibilityFilter,
            observeStealthModeUseCase,
            startupCoordinator,
            savedStateHandle,
            fakeLogger,
            onboardingManager = onboardingManager
        )
    }

    @Test
    fun `startup with pending deletion should trigger comprehensive cleanup`() = runTest {
        // Setup: A deletion was interrupted
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns "user_to_delete"
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.UNAUTHENTICATED

        viewModel.start()
        advanceUntilIdle()

        // Verify cleanup was triggered immediately using dedicated account-deletion cleanup
        coVerify(exactly = 1) { logoutCoordinator.performAccountDeletionCleanup(any()) }
        // Verify maintenance lock was cleared
        coVerify { maintenanceRepository.setPendingDeletion(null) }
    }

    @Test
    fun `startup with owningUid mismatch should trigger cleanup before UI exposure`() = runTest {
        // Setup: Current user is B, but local data belongs to A
        val userB = mockk<FirebaseUser> { every { uid } returns "user_B" }
        testAuthFlow.value = userB
        owningUidFlow.value = "user_A"
        
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        coEvery { logoutCoordinator.performFullCleanup(any()) } coAnswers {
            delay(100)
            CleanupResult(status = CleanupStatus.COMPLETED)
        }

        viewModel.start()
        
        // Advance partially - check if cleanup is in progress
        advanceTimeBy(10)
        assertTrue(viewModel.isCleaning.value)
        coVerify(exactly = 1) { logoutCoordinator.performFullCleanup(any()) }

        advanceUntilIdle()
        
        // Verify registration check only happened AFTER cleanup
        coVerify(ordering = Ordering.SEQUENCE) {
            logoutCoordinator.performFullCleanup(any())
            registrationCoordinator.ensureProfileExists()
        }
    }

    @Test
    fun `startup logged out with dirty state should trigger cleanup`() = runTest {
        // Setup: No user logged in, but local state exists (dirty)
        testAuthFlow.value = null
        owningUidFlow.value = "some_user"
        
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.UNAUTHENTICATED

        viewModel.start()
        advanceUntilIdle()

        coVerify(exactly = 1) { logoutCoordinator.performFullCleanup(any()) }
        assertEquals(AppStartupState.Ready(Login), viewModel.startupState.value)
    }

    @Test
    fun `startup should signal AUTH readiness on successful authenticated startup`() = runTest {
        val user = mockk<com.google.firebase.auth.FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        every { onboardingManager.isMnemonicSaved("user123") } returns flowOf(true)

        viewModel.start()
        advanceUntilIdle()

        verify { startupCoordinator.emitReadiness(StartupComponent.AUTH) }
        verify { StartupMetrics.onAuthReady() }
        assertEquals(AppStartupState.Ready(startDestination = Home, securityStatus = SecurityStatus.PENDING), viewModel.startupState.value)
    }

    @Test
    fun `existing user with incomplete onboarding routes to MnemonicReveal`() = runTest {
        val user = mockk<FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        every { onboardingManager.isMnemonicSaved("user123") } returns flowOf(false)

        viewModel.start()
        advanceUntilIdle()

        verify { startupCoordinator.emitReadiness(StartupComponent.AUTH) }
        assertEquals(AppStartupState.Ready(startDestination = MnemonicReveal(), securityStatus = SecurityStatus.PENDING), viewModel.startupState.value)
    }

    @Test
    fun `existing user with incomplete onboarding and session gate conflict sets SessionConflict state`() = runTest {
        val user = mockk<FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        every { onboardingManager.isMnemonicSaved("user123") } returns flowOf(false)
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Conflict("Device_B")

        viewModel.start()
        advanceUntilIdle()

        assertEquals(AppStartupState.SessionConflict("Device_B"), viewModel.startupState.value)
    }

    @Test
    fun `process restoration should signal AUTH readiness`() = runTest {
        // Setup SavedState for restoration
        savedStateHandle["startup_completed"] = true
        savedStateHandle["resolved_destination_id"] = "HOME"
        savedStateHandle["resolved_uid"] = "user_restored"
        val user = mockk<com.google.firebase.auth.FirebaseUser> { every { uid } returns "user_restored" }
        every { authRepository.currentUserId } returns "user_restored"
        testAuthFlow.value = user

        viewModel.start()
        advanceUntilIdle()

        verify { startupCoordinator.emitReadiness(StartupComponent.AUTH) }
        verify { StartupMetrics.onAuthReady() }
    }

    @Test
    fun `guest startup should signal AUTH readiness`() = runTest {
        testAuthFlow.value = null
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.UNAUTHENTICATED

        viewModel.start()
        advanceUntilIdle()

        verify { startupCoordinator.emitReadiness(StartupComponent.AUTH) }
        verify { StartupMetrics.onAuthReady() }
    }

    private fun setRecordingServiceStatus(status: RecordingStatus) {
        val field = try {
            RecordingService::class.java.getDeclaredField("_recordingState")
        } catch (_: NoSuchFieldException) {
            RecordingService.Companion::class.java.getDeclaredField("_recordingState")
        }
        field.isAccessible = true
        val target = if (Modifier.isStatic(field.modifiers)) null else RecordingService.Companion
        @Suppress("UNCHECKED_CAST")
        val stateFlow = field.get(target) as MutableStateFlow<RecordingService.Companion.RecordingState>
        stateFlow.value = RecordingService.Companion.RecordingState(status = status)
    }

    @After
    fun tearDown() {
        setRecordingServiceStatus(RecordingStatus.IDLE)
        Dispatchers.resetMain()
        unmockkAll()
    }

    @Test
    fun `onLaunchIntent while ready and logged in should emit event immediately`() = runTest {
        // Setup: App is Ready and user is logged in
        val user = mockk<FirebaseUser>(relaxed = true)
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        setRecordingServiceStatus(RecordingStatus.RECORDING)
        
        viewModel.start()
        testScheduler.runCurrent() // Reach Ready state

        every { intent.getBooleanExtra("navigate_to_recording", false) } returns true
        every { intent.getStringExtra("artifactId") } returns null

        val navigationEvents = mutableListOf<Any>()
        val job = launch {
            viewModel.navigationEvent.collect { navigationEvents.add(it) }
        }

        viewModel.onLaunchIntent(intent)
        advanceUntilIdle()

        assertTrue(navigationEvents.any { it is InstantRecord })
        job.cancel()
    }

    @Test
    fun `onLaunchIntent while initializing should buffer event and deliver after start`() = runTest {
        // Setup: User is logged in, but app is still Initializing
        val user = mockk<FirebaseUser>(relaxed = true)
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser

        every { intent.getBooleanExtra("navigate_to_recording", false) } returns false
        every { intent.getStringExtra("artifactId") } returns "art123"
        every { intent.action } returns null

        // 1. Receive intent while Initializing
        viewModel.onLaunchIntent(intent)
        advanceUntilIdle()

        val navigationEvents = mutableListOf<Any>()
        val job = launch {
            viewModel.navigationEvent.collect { navigationEvents.add(it) }
        }

        // 2. Start initialization
        viewModel.start()
        advanceUntilIdle()

        // 3. Verify event delivered once Ready
        val event = navigationEvents.filterIsInstance<IncomingArtifact>().firstOrNull()
        assertEquals("art123", event?.artifactId)
        job.cancel()
    }

    @Test
    fun `onLaunchIntent with valid App Link URI while ready should emit IncomingArtifact`() = runTest {
        val user = mockk<FirebaseUser>(relaxed = true)
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        
        viewModel.start()
        testScheduler.runCurrent()

        val uri = mockk<android.net.Uri>()
        every { uri.scheme } returns "https"
        every { uri.pathSegments } returns listOf("a", "abc456")

        every { intent.action } returns Intent.ACTION_VIEW
        every { intent.data } returns uri
        every { intent.getBooleanExtra(any(), any()) } returns false
        every { intent.getStringExtra(any()) } returns null

        val navigationEvents = mutableListOf<Any>()
        val job = launch {
            viewModel.navigationEvent.collect { navigationEvents.add(it) }
        }

        viewModel.onLaunchIntent(intent)
        advanceUntilIdle()

        val event = navigationEvents.filterIsInstance<IncomingArtifact>().firstOrNull()
        assertEquals("abc456", event?.artifactId)
        job.cancel()
    }

    @Test
    fun `pending event should NOT be delivered while at Login`() = runTest {
        // Setup: User is NULL, app will go to Login
        testAuthFlow.value = null
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.UNAUTHENTICATED

        every { intent.getStringExtra("artifactId") } returns "secret"
        every { intent.getBooleanExtra(any(), any()) } returns false
        every { intent.action } returns null

        // 1. Buffer intent
        viewModel.onLaunchIntent(intent)
        
        val navigationEvents = mutableListOf<Any>()
        val job = launch {
            viewModel.navigationEvent.collect { navigationEvents.add(it) }
        }

        // 2. Start app
        viewModel.start()
        advanceUntilIdle()

        // 3. Verify event NOT delivered
        assertTrue(navigationEvents.isEmpty())
        job.cancel()
    }

    @Test
    fun `onLaunchIntent while logged out and ready should NOT emit event immediately`() = runTest {
        // Setup: App is Ready, but user is logged out
        testAuthFlow.value = null
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.UNAUTHENTICATED
        setRecordingServiceStatus(RecordingStatus.RECORDING)
        
        viewModel.start()
        testScheduler.runCurrent()

        every { intent.getBooleanExtra("navigate_to_recording", false) } returns true
        every { intent.getStringExtra("artifactId") } returns null
        every { intent.action } returns null

        val navigationEvents = mutableListOf<Any>()
        val job = launch {
            viewModel.navigationEvent.collect { navigationEvents.add(it) }
        }

        viewModel.onLaunchIntent(intent)
        advanceUntilIdle()

        assertTrue(navigationEvents.isEmpty())
        job.cancel()
    }

    @Test
    fun `recording notification with active recording should set startDestination to Home and emit InstantRecord event`() = runTest {
        val user = mockk<FirebaseUser>(relaxed = true)
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        setRecordingServiceStatus(RecordingStatus.RECORDING)

        every { intent.getBooleanExtra("navigate_to_recording", false) } returns true
        every { intent.getStringExtra("artifactId") } returns null

        viewModel.onLaunchIntent(intent)

        val navigationEvents = mutableListOf<Any>()
        val job = launch {
            viewModel.navigationEvent.collect { navigationEvents.add(it) }
        }

        viewModel.start()
        advanceUntilIdle()

        val state = viewModel.startupState.value
        assertTrue(state is AppStartupState.Ready)
        assertEquals(Home, (state as AppStartupState.Ready).startDestination)
        assertTrue(navigationEvents.any { it is InstantRecord })
        job.cancel()
    }

    @Test
    fun `recording notification with idle recording state should set startDestination to Home and NOT emit InstantRecord event`() = runTest {
        val user = mockk<FirebaseUser>(relaxed = true)
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        setRecordingServiceStatus(RecordingStatus.IDLE)

        every { intent.getBooleanExtra("navigate_to_recording", false) } returns true
        every { intent.getStringExtra("artifactId") } returns null

        viewModel.onLaunchIntent(intent)

        val navigationEvents = mutableListOf<Any>()
        val job = launch {
            viewModel.navigationEvent.collect { navigationEvents.add(it) }
        }

        viewModel.start()
        advanceUntilIdle()

        val state = viewModel.startupState.value
        assertTrue(state is AppStartupState.Ready)
        assertEquals(Home, (state as AppStartupState.Ready).startDestination)
        assertTrue(navigationEvents.none { it is InstantRecord })
        job.cancel()
    }

    @Test
    fun `recording notification when unauthenticated should set startDestination to Login and NOT emit InstantRecord event`() = runTest {
        testAuthFlow.value = null
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.UNAUTHENTICATED
        setRecordingServiceStatus(RecordingStatus.RECORDING)

        every { intent.getBooleanExtra("navigate_to_recording", false) } returns true
        every { intent.getStringExtra("artifactId") } returns null

        viewModel.onLaunchIntent(intent)

        val navigationEvents = mutableListOf<Any>()
        val job = launch {
            viewModel.navigationEvent.collect { navigationEvents.add(it) }
        }

        viewModel.start()
        advanceUntilIdle()

        val state = viewModel.startupState.value
        assertTrue(state is AppStartupState.Ready)
        assertEquals(Login, (state as AppStartupState.Ready).startDestination)
        assertTrue(navigationEvents.none { it is InstantRecord })
        job.cancel()
    }

    @Test
    fun `recording notification when unonboarded should set startDestination to Onboarding and NOT emit InstantRecord event`() = runTest {
        val user = mockk<FirebaseUser>(relaxed = true)
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.ONBOARDING
        setRecordingServiceStatus(RecordingStatus.RECORDING)

        every { intent.getBooleanExtra("navigate_to_recording", false) } returns true
        every { intent.getStringExtra("artifactId") } returns null

        viewModel.onLaunchIntent(intent)

        val navigationEvents = mutableListOf<Any>()
        val job = launch {
            viewModel.navigationEvent.collect { navigationEvents.add(it) }
        }

        viewModel.start()
        advanceUntilIdle()

        val state = viewModel.startupState.value
        assertTrue(state is AppStartupState.Ready)
        assertEquals(Onboarding, (state as AppStartupState.Ready).startDestination)
        assertTrue(navigationEvents.none { it is InstantRecord })
        job.cancel()
    }

    @Test
    fun `TEST 1 - startup proceeds to Ready(Home) when authenticated, App Check healthy, profile verification succeeds`() = runTest {
        val user = mockk<FirebaseUser>(relaxed = true)
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser

        viewModel.start()
        advanceUntilIdle()

        val state = viewModel.startupState.value
        assertTrue(state is AppStartupState.Ready)
        assertEquals(Home, (state as AppStartupState.Ready).startDestination)
    }

    @Test
    fun `TEST 2 - startup does not become terminal failure when authenticated and profile read returns PERMISSION_DENIED due to App Check unavailable`() = runTest {
        val user = mockk<FirebaseUser>(relaxed = true)
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        val permissionDeniedException = AppError.PermissionDenied("PERMISSION_DENIED")
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.Failure(permissionDeniedException)

        viewModel.start()
        advanceUntilIdle()

        val state = viewModel.startupState.value
        assertTrue("State should be Ready in degraded mode", state is AppStartupState.Ready)
        assertEquals(Home, (state as AppStartupState.Ready).startDestination)
        coVerify(exactly = 0) { logoutCoordinator.performFullCleanup(any()) }
    }

    @Test
    fun `TEST 3 - startup does not become terminal failure when authenticated and profile read returns PERMISSION_DENIED due to App Check throttled`() = runTest {
        val user = mockk<FirebaseUser>(relaxed = true)
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        val throttledException = AppError.PermissionDenied("429 Too Many Requests")
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.Failure(throttledException)

        viewModel.start()
        advanceUntilIdle()

        val state = viewModel.startupState.value
        assertTrue("State should be Ready in degraded mode", state is AppStartupState.Ready)
        assertEquals(Home, (state as AppStartupState.Ready).startDestination)
        coVerify(exactly = 0) { logoutCoordinator.performFullCleanup(any()) }
    }

    @Test
    fun `TEST 4 - startup handles non-fatal profile authorization failure by reaching degraded authenticated UI without false success classification`() = runTest {
        val user = mockk<FirebaseUser>(relaxed = true)
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        val securityFailure = AppError.PermissionDenied("Security rules denied access")
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.Failure(securityFailure)

        viewModel.start()
        advanceUntilIdle()

        val state = viewModel.startupState.value
        assertTrue(state is AppStartupState.Ready)
        assertEquals(Home, (state as AppStartupState.Ready).startDestination)
        coVerify(exactly = 1) { registrationCoordinator.ensureProfileExists() }
    }

    @Test
    fun `TEST 5 - startup routes to Login or Onboarding when no authenticated session exists`() = runTest {
        testAuthFlow.value = null
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.UNAUTHENTICATED

        viewModel.start()
        advanceUntilIdle()

        val state = viewModel.startupState.value
        assertTrue(state is AppStartupState.Ready)
        assertEquals(Login, (state as AppStartupState.Ready).startDestination)
    }

    @Test
    fun `TEST 6 - startup shows Error screen on genuine fatal infrastructure failure`() = runTest {
        val fatalException = RuntimeException("Fatal database encryption failure")
        terminalErrorFlow.value = fatalException

        advanceUntilIdle()

        val state = viewModel.startupState.value
        assertTrue(state is AppStartupState.Error)
        assertEquals("Fatal database encryption failure", (state as AppStartupState.Error).message)
    }

    @Test
    fun `startup should recover invalid session on FirebaseAuthInvalidUserException and transition to Ready(Login)`() = runTest {
        val user = mockk<FirebaseUser>(relaxed = true)
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        val invalidUserException = mockk<FirebaseAuthInvalidUserException>(relaxed = true)
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.Failure(invalidUserException)
        coEvery { logoutCoordinator.performFullCleanup(any()) } returns CleanupResult(status = CleanupStatus.COMPLETED)

        viewModel.start()
        advanceUntilIdle()

        val state = viewModel.startupState.value
        assertTrue(state is AppStartupState.Ready)
        assertEquals(Login, (state as AppStartupState.Ready).startDestination)
        coVerify(exactly = 1) { logoutCoordinator.performFullCleanup(any()) }
    }

    @Test
    fun `auth logout should trigger immediate transition to Login and run background cleanup`() = runTest(testDispatcher) {
        // Setup: App is ready and user is logged in
        val user = mockk<com.google.firebase.auth.FirebaseUser>(relaxed = true)
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        coEvery { logoutCoordinator.performFullCleanup(any()) } coAnswers {
            delay(100)
            CleanupResult(status = CleanupStatus.COMPLETED)
        }
        
        viewModel.start()
        advanceUntilIdle() // Reach Ready state
        
        // Trigger Logout: Firebase Auth currentUser becomes null
        testAuthFlow.value = null
        
        // Stage 8F requirement: State IMMEDIATELY updates to Ready(Login) without waiting for background cleanup
        val state = viewModel.startupState.value
        assertTrue(state is AppStartupState.Ready)
        assertEquals(Login, (state as AppStartupState.Ready).startDestination)
        
        // Allow background cleanup to finish
        advanceTimeBy(100)
        advanceUntilIdle()

        // Verify Cleanup was triggered
        coVerify(exactly = 1) { logoutCoordinator.performFullCleanup(any()) }
    }

    @Test
    fun `cold startup while logged out should NOT trigger cleanup`() = runTest(testDispatcher) {
        // Setup: Initial state is logged out
        testAuthFlow.value = null
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.UNAUTHENTICATED

        viewModel.start()
        advanceUntilIdle()

        // Verify we are at Login
        assertEquals(AppStartupState.Ready(Login), viewModel.startupState.value)

        // Verify NO cleanup was triggered
        coVerify(exactly = 0) { logoutCoordinator.performFullCleanup(any()) }
    }

    @Test
    fun `exception during cleanup should still result in login navigation`() = runTest(testDispatcher) {
        // Setup: App is ready and user is logged in
        val user = mockk<com.google.firebase.auth.FirebaseUser>(relaxed = true)
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        coEvery { logoutCoordinator.performFullCleanup(any()) } throws RuntimeException("Cleanup failed")
        
        viewModel.start()
        advanceUntilIdle()
        
        // Trigger Logout
        testAuthFlow.value = null
        advanceUntilIdle()
        
        // Verify destination is still Login despite failure
        assertEquals(AppStartupState.Ready(Login), viewModel.startupState.value)
    }

    @Test
    fun `cleanup already in progress should not block login navigation`() = runTest(testDispatcher) {
        // Setup: App is ready and user is logged in
        val user = mockk<com.google.firebase.auth.FirebaseUser>(relaxed = true)
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        coEvery { logoutCoordinator.performFullCleanup(any()) } returns CleanupResult(status = CleanupStatus.ALREADY_IN_PROGRESS)
        
        viewModel.start()
        advanceUntilIdle()
        
        // Trigger Logout
        testAuthFlow.value = null
        advanceUntilIdle()
        
        // Verify destination
        assertEquals(AppStartupState.Ready(Login), viewModel.startupState.value)
    }

    @Test
    fun `pending event should survive authentication and deliver after profile check`() = runTest {
        // Setup: App will go to Login initially
        testAuthFlow.value = null
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.UNAUTHENTICATED

        every { intent.getStringExtra("artifactId") } returns "deferred_123"
        every { intent.getBooleanExtra(any(), any()) } returns false
        every { intent.action } returns null

        val navigationEvents = mutableListOf<Any>()
        val job = launch {
            viewModel.navigationEvent.collect { navigationEvents.add(it) }
        }

        // 1. Buffer intent while logged out
        viewModel.onLaunchIntent(intent)
        
        // 2. Start app - goes to Login
        viewModel.start()
        advanceUntilIdle()
        
        assertEquals(AppStartupState.Ready(Login), viewModel.startupState.value)
        assertTrue(navigationEvents.isEmpty())

        // 3. Simulate Login
        val user = mockk<com.google.firebase.auth.FirebaseUser>(relaxed = true)
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        
        testAuthFlow.value = user
        viewModel.retryStartup() 
        
        advanceUntilIdle()

        // 4. Verify event delivered
        val event = navigationEvents.filterIsInstance<IncomingArtifact>().firstOrNull()
        assertEquals("deferred_123", event?.artifactId)
        job.cancel()
    }

    @Test
    fun `failed authentication should leave the event intact`() = runTest {
        testAuthFlow.value = null
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.UNAUTHENTICATED

        every { intent.getStringExtra("artifactId") } returns "survivor"
        every { intent.getBooleanExtra(any(), any()) } returns false
        every { intent.action } returns null

        val navigationEvents = mutableListOf<Any>()
        val job = launch {
            viewModel.navigationEvent.collect { navigationEvents.add(it) }
        }

        // 1. Buffer intent
        viewModel.onLaunchIntent(intent)
        viewModel.start()
        advanceUntilIdle()

        // 2. Simulate Failed Authentication (Stays at Login)
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.UNAUTHENTICATED
        viewModel.retryStartup()
        advanceUntilIdle()

        // 3. Verify event NOT consumed
        assertTrue(navigationEvents.isEmpty())

        // 4. Simulate Successful Authentication later
        val user = mockk<com.google.firebase.auth.FirebaseUser>(relaxed = true)
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        
        viewModel.retryStartup()
        advanceUntilIdle()

        // 5. Verify event delivered now
        val event = navigationEvents.filterIsInstance<IncomingArtifact>().firstOrNull()
        assertEquals("survivor", event?.artifactId)
        job.cancel()
    }

    @Test
    fun `warm start deferred link should deliver after login`() = runTest {
        // Setup: App is already Ready(Login)
        testAuthFlow.value = null
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.UNAUTHENTICATED
        
        viewModel.start()
        advanceUntilIdle()
        assertEquals(AppStartupState.Ready(Login), viewModel.startupState.value)

        val navigationEvents = mutableListOf<Any>()
        val job = launch {
            viewModel.navigationEvent.collect { navigationEvents.add(it) }
        }

        // 1. Receive intent while at Login (onNewIntent)
        every { intent.getStringExtra("artifactId") } returns "warm_123"
        every { intent.getBooleanExtra(any(), any()) } returns false
        every { intent.action } returns null

        viewModel.onLaunchIntent(intent)
        advanceUntilIdle()
        assertTrue(navigationEvents.isEmpty())

        // 2. Log in
        val user = mockk<com.google.firebase.auth.FirebaseUser>(relaxed = true)
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        
        testAuthFlow.value = user
        viewModel.retryStartup()
        advanceUntilIdle()

        // 3. Verify event delivered
        val event = navigationEvents.filterIsInstance<IncomingArtifact>().firstOrNull()
        assertEquals("warm_123", event?.artifactId)
        job.cancel()
    }

    @Test
    fun `duplicate navigation should be prevented on recomposition or auth changes`() = runTest {
        testAuthFlow.value = null
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.UNAUTHENTICATED

        every { intent.getStringExtra("artifactId") } returns "once_only"
        every { intent.getBooleanExtra(any(), any()) } returns false
        every { intent.action } returns null

        val navigationEvents = mutableListOf<Any>()
        val job = launch {
            viewModel.navigationEvent.collect { navigationEvents.add(it) }
        }

        // 1. Buffer and Login
        viewModel.onLaunchIntent(intent)
        val user = mockk<com.google.firebase.auth.FirebaseUser>(relaxed = true)
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        
        viewModel.start()
        advanceUntilIdle()

        // 2. Verify delivered once
        assertEquals(1, navigationEvents.filterIsInstance<IncomingArtifact>().size)

        // 3. Simulate another Auth change or Ready state re-emission
        // Manually trigger deferred observer again (though it should be finished)
        viewModel.retryStartup()
        advanceUntilIdle()

        // 4. Verify NOT delivered again
        assertEquals(1, navigationEvents.filterIsInstance<IncomingArtifact>().size)
        job.cancel()
    }

    @Test
    fun `process death restoration should await CORE and DATABASE before Ready`() = runTest {
        // 1. Setup SavedState for restoration
        savedStateHandle["startup_completed"] = true
        savedStateHandle["resolved_destination_id"] = "HOME"
        savedStateHandle["resolved_uid"] = "user_restored"
        
        val user = mockk<com.google.firebase.auth.FirebaseUser> { every { uid } returns "user_restored" }
        testAuthFlow.value = user

        // Use deferreds to control awaitComponent signals
        val coreReady = kotlinx.coroutines.CompletableDeferred<Unit>()
        val dbReady = kotlinx.coroutines.CompletableDeferred<Unit>()
        val preloadResultFlow = MutableStateFlow<com.saurabh.artifact.security.PreloadResult?>(null)

        coEvery { startupCoordinator.awaitComponent(StartupComponent.CORE) } coAnswers { coreReady.await() }
        coEvery { startupCoordinator.awaitComponent(StartupComponent.DATABASE) } coAnswers { dbReady.await() }
        every { startupCoordinator.preloadResult } returns preloadResultFlow

        // 2. Start restoration
        viewModel.start()
        
        // Assert: Initial state is Initializing
        assertEquals(AppStartupState.Initializing, viewModel.startupState.value)

        // 3. Signal CORE readiness
        coreReady.complete(Unit)
        testScheduler.runCurrent()
        
        // Assert: Still not ready (waiting for preload result)
        assertEquals(AppStartupState.Initializing, viewModel.startupState.value)

        // 4. Signal Successful Preload
        preloadResultFlow.value = com.saurabh.artifact.security.PreloadResult.Success
        testScheduler.runCurrent()

        // Assert: Still not ready (waiting for DATABASE)
        assertEquals(AppStartupState.Initializing, viewModel.startupState.value)

        // 5. Signal DATABASE readiness
        dbReady.complete(Unit)
        testScheduler.runCurrent()

        // Assert: Finally Ready
        assertTrue(viewModel.startupState.value is AppStartupState.Ready)
        assertEquals(Home, (viewModel.startupState.value as AppStartupState.Ready).startDestination)
        
        verify { startupCoordinator.emitReadiness(StartupComponent.AUTH) }
    }

    @Test
    fun `process death restoration should transition to Recovery if preload result is RecoveryRequired`() = runTest {
        // 1. Setup SavedState for restoration
        savedStateHandle["startup_completed"] = true
        savedStateHandle["resolved_destination_id"] = "HOME"
        savedStateHandle["resolved_uid"] = "user_recovery"
        
        val user = mockk<com.google.firebase.auth.FirebaseUser> { every { uid } returns "user_recovery" }
        testAuthFlow.value = user

        val coreReady = kotlinx.coroutines.CompletableDeferred<Unit>()
        val preloadResultFlow = MutableStateFlow<com.saurabh.artifact.security.PreloadResult?>(null)

        coEvery { startupCoordinator.awaitComponent(StartupComponent.CORE) } coAnswers { coreReady.await() }
        every { startupCoordinator.preloadResult } returns preloadResultFlow

        // 2. Start restoration
        viewModel.start()
        
        // 3. Signal CORE readiness
        coreReady.complete(Unit)
        testScheduler.runCurrent()

        // 4. Signal RecoveryRequired
        preloadResultFlow.value = com.saurabh.artifact.security.PreloadResult.RecoveryRequired
        testScheduler.runCurrent()

        // Assert: Transitions to Recovery state
        assertEquals(AppStartupState.Recovery, viewModel.startupState.value)
        
        // Verify DATABASE was NEVER awaited (Safe check)
        coVerify(exactly = 0) { startupCoordinator.awaitComponent(StartupComponent.DATABASE) }
        
        // Verify Ready was never emitted
        assertTrue(viewModel.startupState.value !is AppStartupState.Ready)
    }

    @Test
    fun `process death restoration should skip startup logic when already completed`() = runTest {
        // 1. Simulate previous successful startup
        val user = mockk<com.google.firebase.auth.FirebaseUser> { every { uid } returns "user_A" }
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        
        viewModel.start()
        advanceUntilIdle()
        
        // Verify state is Ready(Home) and SavedState is populated
        assertTrue(viewModel.startupState.value is AppStartupState.Ready)
        assertEquals(true, savedStateHandle.get<Boolean>("startup_completed"))
        assertEquals("HOME", savedStateHandle.get<String>("resolved_destination_id"))

        // 2. Simulate Process Death by creating a NEW ViewModel with SAME SavedStateHandle
        val newViewModel = MainViewModel(
            authRepository,
            getInitialDestinationUseCase,
            registrationCoordinator,
            logoutCoordinator,
            maintenanceRepository,
            sessionManager,
            userProfileManager,
            visibilityFilter,
            observeStealthModeUseCase,
            startupCoordinator,
            savedStateHandle,
            fakeLogger
        )

        // 3. Start the new ViewModel
        newViewModel.start()
        advanceUntilIdle()

        // 4. Verify technical startup was awaited but heavy business logic (profile check) was skipped
        coVerify(exactly = 2) { startupCoordinator.awaitComponent(StartupComponent.CORE) }
        coVerify(exactly = 1) { getInitialDestinationUseCase() } // Only called in the FIRST viewModel.start()
        
        assertTrue(newViewModel.startupState.value is AppStartupState.Ready)
        assertEquals(Home, (newViewModel.startupState.value as AppStartupState.Ready).startDestination)
    }

    @Test
    fun `process death restoration should NOT skip startup if user is logged out`() = runTest {
        // 1. Setup SavedState as if startup completed
        savedStateHandle["startup_completed"] = true
        savedStateHandle["resolved_destination_id"] = "HOME"
        
        // 2. Simulate Logged Out state
        testAuthFlow.value = null
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.UNAUTHENTICATED

        // 3. Start ViewModel
        viewModel.start()
        advanceUntilIdle()

        // 4. Verify full startup executed (auth check occurred)
        coVerify { getInitialDestinationUseCase() }
        assertEquals(AppStartupState.Ready(Login), viewModel.startupState.value)
    }

    @Test
    fun `restoration with invalid destination ID should trigger fresh startup`() = runTest {
        // 1. Setup SavedState with INVALID ID
        savedStateHandle["startup_completed"] = true
        savedStateHandle["resolved_destination_id"] = "INVALID_ID"
        
        val user = mockk<com.google.firebase.auth.FirebaseUser>(relaxed = true)
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser

        // 2. Start ViewModel
        viewModel.start()
        advanceUntilIdle()

        // 3. Verify full startup executed
        verify(exactly = 1) { startupCoordinator.start() }
        assertTrue(viewModel.startupState.value is AppStartupState.Ready)
    }

    @Test
    fun `pending startup event should survive process death`() = runTest {
        // 1. Buffer an event
        every { intent.getStringExtra("artifactId") } returns "survivor_123"
        every { intent.getStringExtra("recipientId") } returns "user_123"
        every { intent.getBooleanExtra(any(), any()) } returns false
        every { intent.action } returns null

        viewModel.onLaunchIntent(intent)
        
        // Verify it was persisted to SavedState
        val persistedQueue = savedStateHandle.get<List<String>>("pending_events_queue")
        assertTrue(persistedQueue != null && persistedQueue.any { it.contains("survivor_123") })

        // 2. Simulate Process Death
        val newViewModel = MainViewModel(
            authRepository,
            getInitialDestinationUseCase,
            registrationCoordinator,
            logoutCoordinator,
            maintenanceRepository,
            sessionManager,
            userProfileManager,
            visibilityFilter,
            observeStealthModeUseCase,
            startupCoordinator,
            savedStateHandle,
            fakeLogger
        )

        val navigationEvents = mutableListOf<Any>()
        val job = launch {
            newViewModel.navigationEvent.collect { navigationEvents.add(it) }
        }

        // 3. Restore startup state
        val user = mockk<FirebaseUser>(relaxed = true) { every { uid } returns "user_123" }
        testAuthFlow.value = user
        savedStateHandle["startup_completed"] = true
        savedStateHandle["resolved_destination_id"] = "HOME"
        savedStateHandle["resolved_uid"] = "user_123"
        
        newViewModel.start()
        advanceUntilIdle()

        // 4. Verify event delivered after restoration
        val event = navigationEvents.filterIsInstance<IncomingArtifact>().firstOrNull()
        assertEquals("survivor_123", event?.artifactId)
        
        // Verify SavedState cleared
        assertTrue(savedStateHandle.get<List<String>>("pending_events_queue") == null)
        job.cancel()
    }

    @Test
    fun `deferred observer should only run one instance`() = runTest {
        testAuthFlow.value = null
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.UNAUTHENTICATED

        val navigationEvents = mutableListOf<Any>()
        val job = launch {
            viewModel.navigationEvent.collect { navigationEvents.add(it) }
        }

        // 1. Send two intents while logged out
        every { intent.getStringExtra("artifactId") } returns "first"
        every { intent.getStringExtra("recipientId") } returns "user_123"
        every { intent.getBooleanExtra(any(), any()) } returns false
        every { intent.action } returns null

        val intent2 = mockk<Intent>(relaxed = true)
        every { intent2.getStringExtra("artifactId") } returns "second"
        every { intent2.getStringExtra("recipientId") } returns "user_123"
        every { intent2.action } returns null

        viewModel.onLaunchIntent(intent)
        viewModel.onLaunchIntent(intent2) // Retained in FIFO order

        // 2. Login
        val user = mockk<FirebaseUser>(relaxed = true) { every { uid } returns "user_123" }
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        
        viewModel.start()
        advanceUntilIdle()

        // 3. Verify both deliveries in FIFO order
        val artifacts = navigationEvents.filterIsInstance<IncomingArtifact>()
        assertEquals(2, artifacts.size)
        assertEquals("first", artifacts[0].artifactId)
        assertEquals("second", artifacts[1].artifactId)
        job.cancel()
    }

    @Test
    fun `process restoration with UID mismatch should ignore saved destination and trigger fresh startup`() = runTest {
        // 1. Setup SavedState for User A
        savedStateHandle["startup_completed"] = true
        savedStateHandle["resolved_destination_id"] = "HOME"
        savedStateHandle["resolved_uid"] = "user_A"

        // 2. Simulate User B is now logged in
        val userB = mockk<com.google.firebase.auth.FirebaseUser>(relaxed = true)
        every { userB.uid } returns "user_B"
        testAuthFlow.value = userB
        
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser

        // 3. Start ViewModel
        viewModel.start()
        advanceUntilIdle()

        // 4. Verify fresh startup executed (getInitialDestinationUseCase called)
        coVerify(exactly = 1) { getInitialDestinationUseCase() }
        
        // Verify state is Ready(Home) for User B (not restored from User A's stale completion state)
        assertTrue(viewModel.startupState.value is AppStartupState.Ready)
        assertEquals(Home, (viewModel.startupState.value as AppStartupState.Ready).startDestination)
        
        // Verify SavedState updated to User B
        assertEquals("user_B", savedStateHandle.get<String>("resolved_uid"))
    }

    @Test
    fun `direct User A to User B transition should trigger blocking cleanup`() = runTest {
        // 1. App starts with User A
        val userA = mockk<com.google.firebase.auth.FirebaseUser>(relaxed = true)
        every { userA.uid } returns "user_A"
        testAuthFlow.value = userA
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        
        viewModel.start()
        advanceUntilIdle()
        
        // 2. Transition directly to User B
        val userB = mockk<com.google.firebase.auth.FirebaseUser>(relaxed = true)
        every { userB.uid } returns "user_B"
        
        // Mock DataStore still belonging to A to trigger "dirty" cleanup check
        owningUidFlow.value = "user_A"
        
        testAuthFlow.value = userB
        advanceUntilIdle()

        // 3. Verify LogoutCoordinator was called to wipe User A's data
        coVerify(atLeast = 1) { logoutCoordinator.performFullCleanup(any()) }
    }

    @Test
    fun `User B initialization must wait for User A cleanup to complete`() = runTest {
        // 1. App starts with User A
        val userA = mockk<com.google.firebase.auth.FirebaseUser>(relaxed = true)
        every { userA.uid } returns "user_A"
        owningUidFlow.value = "user_A"
        testAuthFlow.value = userA
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        
        viewModel.start()
        advanceUntilIdle()

        // 2. Setup User B transition with SLOW cleanup
        val userB = mockk<com.google.firebase.auth.FirebaseUser>()
        every { userB.uid } returns "user_B"

        coEvery { logoutCoordinator.performFullCleanup(any()) } coAnswers {
            delay(1000) // Artificial delay
            owningUidFlow.value = "user_B"
            CleanupResult(status = CleanupStatus.COMPLETED)
        }

        // 3. Trigger transition
        testAuthFlow.value = userB
        
        // 4. Advance time partially
        advanceTimeBy(500)
        
        // Verify User B's safety sync has NOT started yet while cleaning
        coVerify(exactly = 0) { userProfileManager.initializeSafetySync("user_B") }
        assertTrue(viewModel.isCleaning.value)

        // 5. Complete cleanup
        advanceTimeBy(600)
        
        // 6. Verify User B's safety sync now proceeds
        coVerify(exactly = 1) { userProfileManager.initializeSafetySync("user_B") }
        assertTrue(!viewModel.isCleaning.value)
    }

    @Test
    fun `startup with NoActiveSession claims first device and reaches Home`() = runTest {
        val user = mockk<com.google.firebase.auth.FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Approved

        viewModel.start()
        advanceUntilIdle()

        coVerify { authRepository.resolveSessionGate(any()) }
        assertTrue(viewModel.startupState.value is AppStartupState.Ready)
        assertEquals(Home, (viewModel.startupState.value as AppStartupState.Ready).startDestination)
    }

    @Test
    fun `startup with SessionExistsOnOtherDevice reaches SessionConflict and blocks Home`() = runTest {
        val user = mockk<com.google.firebase.auth.FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Conflict("Pixel 9")

        viewModel.start()
        advanceUntilIdle()

        assertEquals(AppStartupState.SessionConflict("Pixel 9"), viewModel.startupState.value)
    }

    @Test
    fun `startup with Unavailable session state enters Ready(Home) in degraded mode`() = runTest {
        val user = mockk<com.google.firebase.auth.FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Failure(Exception("Server verification required"))

        viewModel.start()
        advanceUntilIdle()

        assertTrue(viewModel.startupState.value is AppStartupState.Ready)
        assertEquals(Home, (viewModel.startupState.value as AppStartupState.Ready).startDestination)
    }

    @Test
    fun `session revocation emission triggers LogoutCoordinator cleanup`() = runTest {
        val user = mockk<FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user

        sessionStateFlow.value = SessionState.Revoked
        advanceUntilIdle()

        coVerify { logoutCoordinator.performFullCleanup(any()) }
        assertEquals(AppStartupState.Ready(Login), viewModel.startupState.value)
    }

    @Test
    fun `transferActiveSession user action invokes repository`() = runTest {
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        coEvery { authRepository.transferActiveSession(any(), any()) } returns Result.success(
            TransferResult.Success)
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Approved

        viewModel.transferActiveSession()
        advanceUntilIdle()

        coVerify { authRepository.transferActiveSession(any(), any()) }
    }

    @Test
    fun `transferActiveSession retry preserves original correlation ID`() = runTest {
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser

        val correlationIdSlot1 = slot<String>()
        coEvery {
            authRepository.transferActiveSession(any(), capture(correlationIdSlot1))
        } returns Result.failure(Exception("Transfer failed"))

        viewModel.transferActiveSession()
        advanceUntilIdle()

        val firstCorrelationId = correlationIdSlot1.captured

        val correlationIdSlot2 = slot<String>()
        coEvery {
            authRepository.transferActiveSession(any(), capture(correlationIdSlot2))
        } returns Result.success(TransferResult.Success)

        viewModel.transferActiveSession()
        advanceUntilIdle()

        val secondCorrelationId = correlationIdSlot2.captured

        assertEquals("Correlation ID must be preserved across retries of the same transfer attempt", firstCorrelationId, secondCorrelationId)
    }

    @Test
    fun `token refresh failure after backend transfer does not cause premature Home navigation`() = runTest {
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser

        val tokenRefreshErr = Exception("Token refresh failed after transfer")
        coEvery { authRepository.transferActiveSession(any(), any()) } returns Result.failure(tokenRefreshErr)

        viewModel.transferActiveSession()
        advanceUntilIdle()

        assertTrue(viewModel.startupState.value is AppStartupState.Error)
        assertEquals("Token refresh failed after transfer", (viewModel.startupState.value as AppStartupState.Error).message)
    }

    @Test
    fun `BUG 2 TEST D - claimFirstDevice App Check 403 failure enters Ready(Home) in degraded mode without global error`() = runTest {
        val user = mockk<FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser

        val appCheck403Error = mockk<FirebaseException> {
            every { message } returns "Error returned from API. code: 403"
            every { cause } returns null
        }
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Failure(AppError.from(appCheck403Error))

        viewModel.start()
        advanceUntilIdle()

        assertTrue(viewModel.startupState.value is AppStartupState.Ready)
        assertEquals(Home, (viewModel.startupState.value as AppStartupState.Ready).startDestination)
    }

    @Test
    fun `BUG 2 TEST E - claimFirstDevice Too many attempts failure enters Ready(Home) in degraded mode without retry loop`() = runTest {
        val user = mockk<FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser

        val throttledError = mockk<FirebaseException> {
            every { message } returns "Too many attempts."
            every { cause } returns null
        }
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Failure(AppError.from(throttledError))

        viewModel.start()
        advanceUntilIdle()

        assertTrue(viewModel.startupState.value is AppStartupState.Ready)
        assertEquals(Home, (viewModel.startupState.value as AppStartupState.Ready).startDestination)
    }

    @Test
    fun `BUG 2 TEST F - claimFirstDevice genuine unrelated Cloud Function failure produces terminal AppStartupState Error`() = runTest {
        val user = mockk<FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser

        val internalError = RuntimeException("Database query failed")
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Failure(internalError)

        viewModel.start()
        advanceUntilIdle()

        assertTrue(viewModel.startupState.value is AppStartupState.Error)
        assertEquals("Database query failed", (viewModel.startupState.value as AppStartupState.Error).message)
    }

    @Test
    fun `BUG 2 TEST G - claimFirstDevice explicit session revocation cleans up session and routes to Login`() = runTest {
        val user = mockk<FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        coEvery { logoutCoordinator.performFullCleanup(any()) } returns CleanupResult(CleanupStatus.COMPLETED)

        val revokedError = mockk<FirebaseAuthInvalidUserException> {
            every { errorCode } returns "user-not-found"
            every { message } returns "User account disabled"
            every { cause } returns null
        }
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Failure(revokedError)

        viewModel.start()
        advanceUntilIdle()

        coVerify { logoutCoordinator.performFullCleanup(any()) }
        assertTrue(viewModel.startupState.value is AppStartupState.Ready)
        assertEquals(Login, (viewModel.startupState.value as AppStartupState.Ready).startDestination)
    }

    @Test
    fun `RETRY LOOP REGRESSION TEST - retryStartup resets coordinator and executes startup normally`() = runTest {
        val user = mockk<FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Approved

        viewModel.retryStartup()
        advanceUntilIdle()

        assertTrue(viewModel.startupState.value is AppStartupState.Ready)
        assertEquals(Home, (viewModel.startupState.value as AppStartupState.Ready).startDestination)
    }

    @Test
    fun `CANCELLATION SAFETY TEST - cancellation during checkLocalAccountBoundary propagates without terminal error`() = runTest {
        val user = mockk<FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        owningUidFlow.value = "differentUser" // trigger checkLocalAccountBoundary
        coEvery { logoutCoordinator.performFullCleanup(any()) } throws kotlinx.coroutines.CancellationException("Job cancelled")

        viewModel.start()
        advanceUntilIdle()

        assertTrue(
            "Cancellation must not produce AppStartupState.Error",
            viewModel.startupState.value !is AppStartupState.Error
        )
    }

    @Test
    fun `CANCELLATION SAFETY TEST - cancellation during claimFirstDevice propagates without terminal error`() = runTest {
        val user = mockk<FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        coEvery { authRepository.resolveSessionGate(any()) } throws kotlinx.coroutines.CancellationException("Job cancelled")

        viewModel.start()
        advanceUntilIdle()

        assertTrue(
            "Cancellation during claimFirstDevice must not produce AppStartupState.Error",
            viewModel.startupState.value !is AppStartupState.Error
        )
    }

    @Test
    fun `JOB OWNERSHIP TEST - retryStartup cancels previous executeStartup coroutine and prevents duplicate initial route execution`() = runTest {
        val user = mockk<FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Approved

        // Suspend initial startup execution at awaitComponent(DATABASE)
        val readyComponentsFlow = MutableStateFlow<Set<StartupComponent>>(setOf(StartupComponent.CORE))
        every { startupCoordinator.readyComponents } returns readyComponentsFlow
        coEvery { startupCoordinator.awaitComponent(StartupComponent.DATABASE) } coAnswers {
            readyComponentsFlow.first { it.contains(StartupComponent.DATABASE) }
        }

        viewModel.start()

        // Trigger retryStartup while executeStartup 1 is still suspended
        viewModel.retryStartup()

        // Unblock DATABASE component
        readyComponentsFlow.value = setOf(StartupComponent.CORE, StartupComponent.DATABASE)
        advanceUntilIdle()

        // Verify determineInitialRoute (via getInitialDestinationUseCase) was called only once for the active attempt
        coVerify(exactly = 1) { getInitialDestinationUseCase() }
    }

    @Test
    fun `STAGE 1 - cold start resolves session before profile access`() = runTest {
        val user = mockk<FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Approved
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        every { onboardingManager.isMnemonicSaved("user123") } returns flowOf(true)

        viewModel.start()
        advanceUntilIdle()

        coVerifyOrder {
            authRepository.resolveSessionGate(any())
            registrationCoordinator.ensureProfileExists()
        }
        assertEquals(
            AppStartupState.Ready(startDestination = Home, securityStatus = SecurityStatus.PENDING),
            viewModel.startupState.value
        )
    }

    @Test
    fun `STAGE 1 - conflict enters SessionConflict without profile initialization`() = runTest {
        val user = mockk<FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Conflict("Pixel 9 Pro")

        viewModel.start()
        advanceUntilIdle()

        coVerify(exactly = 0) { registrationCoordinator.ensureProfileExists() }
        assertEquals(AppStartupState.SessionConflict("Pixel 9 Pro"), viewModel.startupState.value)
    }

    @Test
    fun `STAGE 1 - explicit revocation from session gate performs full cleanup without profile access`() = runTest {
        val user = mockk<FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { logoutCoordinator.performFullCleanup(any()) } returns CleanupResult(CleanupStatus.COMPLETED)
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Failure(
            AppError.Unauthenticated("Session revoked")
        )

        viewModel.start()
        advanceUntilIdle()

        coVerify(exactly = 0) { registrationCoordinator.ensureProfileExists() }
        coVerify(exactly = 1) { logoutCoordinator.performFullCleanup(any()) }
        assertEquals(
            AppStartupState.Ready(startDestination = Login, securityStatus = SecurityStatus.PENDING),
            viewModel.startupState.value
        )
    }

    @Test
    fun `STAGE 1 - App Check degraded-mode fallback from session gate reaches Ready(Home) safely`() = runTest {
        val user = mockk<FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        val appCheckError = mockk<FirebaseException> {
            every { message } returns "AppCheck token unavailable (403)"
            every { cause } returns null
        }
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Failure(appCheckError)

        viewModel.start()
        advanceUntilIdle()

        coVerify(exactly = 0) { registrationCoordinator.ensureProfileExists() }
        coVerify(exactly = 0) { logoutCoordinator.performFullCleanup(any()) }
        assertEquals(
            AppStartupState.Ready(startDestination = Home, securityStatus = SecurityStatus.PENDING),
            viewModel.startupState.value
        )
    }

    @Test
    fun `STAGE 1 - successful session approval routes new user to IdentityReveal`() = runTest {
        val user = mockk<FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Approved
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessNewUser

        viewModel.start()
        advanceUntilIdle()

        coVerifyOrder {
            authRepository.resolveSessionGate(any())
            registrationCoordinator.ensureProfileExists()
        }
        assertEquals(
            AppStartupState.Ready(startDestination = IdentityReveal, securityStatus = SecurityStatus.PENDING),
            viewModel.startupState.value
        )
    }

    @Test
    fun `STAGE 4 - retryStartup resets session verification when sessionState is Unavailable`() = runTest {
        val user = mockk<FirebaseUser> { every { uid } returns "user123" }
        every { authRepository.currentUserId } returns "user123"
        testAuthFlow.value = user
        sessionStateFlow.value = SessionState.Unavailable(Exception("Callable timeout"))
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED
        coEvery { registrationCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Approved

        viewModel.retryStartup()
        advanceUntilIdle()

        verify(exactly = 1) { authRepository.resetSessionVerification() }
        assertTrue(viewModel.startupState.value is AppStartupState.Ready)
        assertEquals(Home, (viewModel.startupState.value as AppStartupState.Ready).startDestination)
    }

    @Test
    fun `STAGE 4 - pending-deletion rejection from session gate does not enter degraded Home`() = runTest {
        val user = mockk<FirebaseUser> { every { uid } returns "user_deleted" }
        every { authRepository.currentUserId } returns "user_deleted"
        testAuthFlow.value = user
        coEvery { getInitialDestinationUseCase() } returns InitialDestination.AUTHENTICATED

        val functionsErr = mockk<com.google.firebase.FirebaseException> {
            every { message } returns "PERMISSION_DENIED: User account deleted or deletion in progress."
            every { cause } returns null
        }
        coEvery { authRepository.resolveSessionGate(any()) } returns SessionGateResult.Failure(AppError.from(functionsErr))

        viewModel.start()
        advanceUntilIdle()

        coVerify(exactly = 0) { registrationCoordinator.ensureProfileExists() }
        assertTrue(viewModel.startupState.value is AppStartupState.Error)
    }
}
