package com.saurabh.artifact.startup

import android.content.Context
import android.util.Log
import android.os.SystemClock
import android.text.TextUtils
import com.google.android.gms.tasks.Tasks
import com.google.firebase.appcheck.AppCheckToken
import com.google.firebase.appcheck.FirebaseAppCheck
import com.saurabh.artifact.repository.MaintenanceRepository
import com.saurabh.artifact.security.DatabaseEncryptionManager
import com.saurabh.artifact.util.EnvironmentProvider
import com.saurabh.artifact.util.RescueTracker
import com.saurabh.artifact.util.StartupTracer
import io.mockk.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import androidx.work.WorkManager
import com.saurabh.artifact.data.local.UserSessionManager
import com.saurabh.artifact.domain.auth.LogoutCoordinator
import com.google.android.gms.common.GoogleApiAvailability
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.security.ProviderInstaller
import com.google.firebase.FirebaseException
import com.saurabh.artifact.security.PreloadResult
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.io.IOException

@OptIn(ExperimentalCoroutinesApi::class)
class StartupCoordinatorTest {

    private val context = mockk<Context>(relaxed = true)
    private val workManager = mockk<WorkManager>(relaxed = true)
    private val encryptionManager = mockk<DatabaseEncryptionManager>(relaxed = true)
    private val environmentProvider = mockk<EnvironmentProvider>(relaxed = true)
    private val cleanupManager = mockk<com.saurabh.artifact.audio.ArtifactCleanupManager>(relaxed = true)
    private val maintenanceRepository = mockk<MaintenanceRepository>(relaxed = true)
    private val userSessionManager = mockk<UserSessionManager>(relaxed = true)
    private val logoutCoordinator = mockk<LogoutCoordinator>(relaxed = true)
    private val qualifiedPlayRepository = mockk<com.saurabh.artifact.repository.QualifiedPlayRepository>(relaxed = true)
    private val databaseAccessCoordinator = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)
    
    private val firebaseAppCheck = mockk<FirebaseAppCheck>()
    private val googleApiAvailability = mockk<GoogleApiAvailability>()
    
    private lateinit var coordinator: StartupCoordinator
    private val testDispatcher = StandardTestDispatcher()

    @Before
    fun setup() {
        mockkStatic(Log::class)
        every { Log.d(any(), any()) } returns 0
        every { Log.i(any(), any()) } returns 0
        every { Log.w(any<String>(), any<String>()) } returns 0
        every { Log.e(any(), any()) } returns 0

        every { databaseAccessCoordinator.openSession(any(), any()) } returns true

        mockkStatic(TextUtils::class)
        every { TextUtils.isEmpty(any()) } answers { firstArg<CharSequence?>().isNullOrEmpty() }

        mockkStatic(SystemClock::class)
        every { SystemClock.elapsedRealtime() } returns 1000L

        mockkStatic(FirebaseAppCheck::class)
        every { FirebaseAppCheck.getInstance() } returns firebaseAppCheck
        val mockAppCheckToken = mockk<AppCheckToken>()
        every { mockAppCheckToken.token } returns "mock-valid-appcheck-token"
        every { firebaseAppCheck.getAppCheckToken(false) } returns Tasks.forResult(mockAppCheckToken)

        every { context.applicationContext } returns context

        mockkObject(RescueTracker.Companion)
        val mockRescueTracker = mockk<RescueTracker>(relaxed = true)
        every { RescueTracker.getInstance(any()) } returns mockRescueTracker
        every { mockRescueTracker.isRescueModeRequired() } returns false

        mockkObject(StartupTracer)
        every { StartupTracer.mark(any()) } just Runs

        mockkStatic(GoogleApiAvailability::class)
        every { GoogleApiAvailability.getInstance() } returns googleApiAvailability
        every { googleApiAvailability.isGooglePlayServicesAvailable(any()) } returns ConnectionResult.SUCCESS

        mockkStatic(ProviderInstaller::class)
        every { ProviderInstaller.installIfNeededAsync(any(), any()) } answers {
            val listener = secondArg<ProviderInstaller.ProviderInstallListener>()
            listener.onProviderInstalled()
        }

        Dispatchers.setMain(testDispatcher)

        coordinator = StartupCoordinator(
            context,
            workManager,
            encryptionManager,
            environmentProvider,
            { cleanupManager },
            maintenanceRepository,
            userSessionManager,
            { logoutCoordinator },
            { qualifiedPlayRepository },
            { databaseAccessCoordinator }
        )
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        unmockkAll()
    }

    @Test
    fun `App Check readiness preserves pending status for lazy SDK retrieval`() = runTest(testDispatcher) {
        coEvery { encryptionManager.preload() } returns com.saurabh.artifact.security.PreloadResult.Success
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null
        
        coordinator.start()
        advanceUntilIdle()
        
        assertEquals(SecurityStatus.PENDING, coordinator.securityStatus.value)
    }

    @Test
    fun `global startup timeout emits terminal error when stable is not reached`() = runTest(testDispatcher) {
        coEvery { encryptionManager.preload() } coAnswers { delay(30000); PreloadResult.Success }
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        // Start coordinator
        coordinator.start()
        
        // The global timeout is 20s. We advance time by 21 seconds.
        testScheduler.advanceTimeBy(21000)
        
        val error = coordinator.terminalError.value
        assert(error is StartupTimeoutException)
        assertEquals("Startup initialization timed out. Please check your connection and try again.", error?.message)
    }

    @Test
    fun `cold start follows full staggered delay sequence`() = runTest(testDispatcher) {
        coEvery { encryptionManager.preload() } returns com.saurabh.artifact.security.PreloadResult.Success
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        coordinator.start()
        
        // At t=0, stage is ARRIVAL
        assertEquals(StartupStage.ARRIVAL, coordinator.stage.value)
        
        // Core initialization happens (App Check + Security + Preload)
        // Then delay(200) -> PRESENCE
        testScheduler.advanceTimeBy(250) 
        assertEquals(StartupStage.PRESENCE, coordinator.stage.value)
        
        // Signal AUTH to move to DISCOVERY
        coordinator.emitReadiness(StartupComponent.AUTH)
        testScheduler.advanceTimeBy(250)
        assertEquals(StartupStage.DISCOVERY, coordinator.stage.value)
        
        // IMMERSION (300ms), RITUAL (500ms), STABLE (500ms)
        testScheduler.advanceTimeBy(1350)
        assertEquals(StartupStage.STABLE, coordinator.stage.value)
    }

    @Test
    fun `warm start accelerates to STABLE in 200ms`() = runTest(testDispatcher) {
        // 1. Initial Cold Start to reach STABLE
        coEvery { encryptionManager.preload() } returns com.saurabh.artifact.security.PreloadResult.Success
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        coordinator.start()
        coordinator.emitReadiness(StartupComponent.AUTH)
        advanceUntilIdle()
        assertEquals(StartupStage.STABLE, coordinator.stage.value)
        
        // 2. Trigger second start (Warm Start)
        val isStartedField = coordinator.javaClass.getDeclaredField("isStarted")
        isStartedField.isAccessible = true
        isStartedField.set(coordinator, false)

        coordinator.start()
        
        // Warm start sequence completes
        testScheduler.advanceTimeBy(500)
        assertEquals(StartupStage.STABLE, coordinator.stage.value)
    }

    @Test
    fun `TEST 1 - App Check token acquisition succeeds - startup succeeds`() = runTest(testDispatcher) {
        val mockToken = mockk<AppCheckToken>()
        every { mockToken.token } returns "valid-debug-token"
        every { firebaseAppCheck.getAppCheckToken(false) } returns Tasks.forResult(mockToken)
        coEvery { encryptionManager.preload() } returns PreloadResult.Success
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        coordinator.start()
        coordinator.emitReadiness(StartupComponent.AUTH)
        advanceUntilIdle()

        assertEquals(StartupStage.STABLE, coordinator.stage.value)
        assertEquals(null, coordinator.terminalError.value)
    }

    @Test
    fun `TEST 2 - App Check token acquisition throws Too Many Attempts - startup succeeds non-blockingly`() = runTest(testDispatcher) {
        val appCheckError = FirebaseException("Too many attempts")
        every { firebaseAppCheck.getAppCheckToken(false) } returns Tasks.forException(appCheckError)
        coEvery { encryptionManager.preload() } returns PreloadResult.Success
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        coordinator.start()
        coordinator.emitReadiness(StartupComponent.AUTH)
        advanceUntilIdle()

        assertEquals(StartupStage.STABLE, coordinator.stage.value)
        assertEquals(null, coordinator.terminalError.value)
    }

    @Test
    fun `TEST 3 - App Check token acquisition throws 403 App attestation failed - startup succeeds non-blockingly`() = runTest(testDispatcher) {
        val appCheckError = FirebaseException("Error returned from API. code: 403 body: App attestation failed.")
        every { firebaseAppCheck.getAppCheckToken(false) } returns Tasks.forException(appCheckError)
        coEvery { encryptionManager.preload() } returns PreloadResult.Success
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        coordinator.start()
        coordinator.emitReadiness(StartupComponent.AUTH)
        advanceUntilIdle()

        assertEquals(StartupStage.STABLE, coordinator.stage.value)
        assertEquals(null, coordinator.terminalError.value)
    }

    @Test
    fun `TEST 4 - App Check network failure - startup remains usable and succeeds`() = runTest(testDispatcher) {
        val appCheckError = IOException("Network timeout acquiring App Check token")
        every { firebaseAppCheck.getAppCheckToken(false) } returns Tasks.forException(appCheckError)
        coEvery { encryptionManager.preload() } returns PreloadResult.Success
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        coordinator.start()
        coordinator.emitReadiness(StartupComponent.AUTH)
        advanceUntilIdle()

        assertEquals(StartupStage.STABLE, coordinator.stage.value)
        assertEquals(null, coordinator.terminalError.value)
    }

    @Test
    fun `TEST 5 - Genuine unrelated startup failure - terminal error is set`() = runTest(testDispatcher) {
        val fatalDbException = RuntimeException("Database corrupted")
        coEvery { encryptionManager.preload() } returns PreloadResult.FatalFailure(fatalDbException)
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        coordinator.start()
        advanceUntilIdle()

        val terminalErr = coordinator.terminalError.value
        assertEquals("Database corrupted", terminalErr?.message)
    }

    @Test
    fun `ProviderInstaller callback succeeds - security initialization completes without blocking startup`() = runTest(testDispatcher) {
        coEvery { encryptionManager.preload() } returns PreloadResult.Success
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        every { ProviderInstaller.installIfNeededAsync(any(), any()) } answers {
            val listener = secondArg<ProviderInstaller.ProviderInstallListener>()
            listener.onProviderInstalled()
        }

        coordinator.start()
        coordinator.awaitComponent(StartupComponent.SECURITY)
        coordinator.emitReadiness(StartupComponent.AUTH)
        advanceUntilIdle()

        assertEquals(StartupStage.STABLE, coordinator.stage.value)
        assertEquals(null, coordinator.terminalError.value)
    }

    @Test
    fun `ProviderInstaller callback fails - startup continues and CORE is emitted`() = runTest(testDispatcher) {
        coEvery { encryptionManager.preload() } returns PreloadResult.Success
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        every { ProviderInstaller.installIfNeededAsync(any(), any()) } answers {
            val listener = secondArg<ProviderInstaller.ProviderInstallListener>()
            listener.onProviderInstallFailed(2, null)
        }

        coordinator.start()
        coordinator.awaitComponent(StartupComponent.CORE)
        coordinator.emitReadiness(StartupComponent.AUTH)
        advanceUntilIdle()

        assertEquals(StartupStage.STABLE, coordinator.stage.value)
        assertEquals(null, coordinator.terminalError.value)
    }

    @Test
    fun `ProviderInstaller callback never arrives - operation times out and CORE is emitted`() = runTest(testDispatcher) {
        coEvery { encryptionManager.preload() } returns PreloadResult.Success
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        every { ProviderInstaller.installIfNeededAsync(any(), any()) } answers {
            // Callback never invoked
        }

        coordinator.start()
        coordinator.awaitComponent(StartupComponent.CORE)

        testScheduler.advanceTimeBy(4000)

        coordinator.emitReadiness(StartupComponent.AUTH)
        advanceUntilIdle()

        assertEquals(StartupStage.STABLE, coordinator.stage.value)
        assertEquals(null, coordinator.terminalError.value)
    }

    @Test
    fun `ProviderInstaller late callback - no crash or double resume`() = runTest(testDispatcher) {
        coEvery { encryptionManager.preload() } returns PreloadResult.Success
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        var capturedListener: ProviderInstaller.ProviderInstallListener? = null
        every { ProviderInstaller.installIfNeededAsync(any(), any()) } answers {
            capturedListener = secondArg()
        }

        coordinator.start()
        coordinator.awaitComponent(StartupComponent.CORE)

        testScheduler.advanceTimeBy(4000)

        // Late callback invocation
        capturedListener?.onProviderInstalled()
        advanceUntilIdle()

        assertEquals(null, coordinator.terminalError.value)
    }

    @Test
    fun `CORE readiness is emitted independently of ProviderInstaller completion`() = runTest(testDispatcher) {
        coEvery { encryptionManager.preload() } returns PreloadResult.Success
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        every { ProviderInstaller.installIfNeededAsync(any(), any()) } answers { }

        coordinator.start()

        // CORE is emitted immediately after App Check & Preload.
        coordinator.awaitComponent(StartupComponent.CORE)

        // Advance 250ms to cross the 200ms delay for PRESENCE stage transition (well before the 3s ProviderInstaller timeout)
        testScheduler.advanceTimeBy(250)

        assertEquals(StartupStage.PRESENCE, coordinator.stage.value)
    }

    @Test
    fun `BUG 1 TEST A - cancelling startup job propagates CancellationException without setting terminalError`() = runTest(testDispatcher) {
        coEvery { encryptionManager.preload() } coAnswers { delay(5000); PreloadResult.Success }
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        coordinator.start()
        testScheduler.advanceTimeBy(100)

        val startupJobField = coordinator.javaClass.getDeclaredField("startupJob")
        startupJobField.isAccessible = true
        val job = startupJobField.get(coordinator) as? Job

        job?.cancel(kotlinx.coroutines.CancellationException("Test Cancellation"))
        advanceUntilIdle()

        assertEquals(null, coordinator.terminalError.value)
    }

    @Test
    fun `BUG 1 TEST B - calling reset while suspended cancels job without terminal error and allows restart`() = runTest(testDispatcher) {
        coEvery { encryptionManager.preload() } coAnswers { delay(5000); PreloadResult.Success }
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        coordinator.start()
        testScheduler.advanceTimeBy(100)

        coordinator.reset()
        advanceUntilIdle()

        assertEquals(null, coordinator.terminalError.value)

        // Subsequent start executes normally
        coEvery { encryptionManager.preload() } returns PreloadResult.Success
        coordinator.start()
        coordinator.emitReadiness(StartupComponent.AUTH)
        advanceUntilIdle()

        assertEquals(StartupStage.STABLE, coordinator.stage.value)
        assertEquals(null, coordinator.terminalError.value)
    }

    @Test
    fun `BUG 1 TEST C - genuine non-cancellation startup exception still becomes terminal error`() = runTest(testDispatcher) {
        val fatalException = RuntimeException("Fatal initialization error")
        coEvery { encryptionManager.preload() } returns PreloadResult.FatalFailure(fatalException)
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        coordinator.start()
        advanceUntilIdle()

        assertEquals("Fatal initialization error", coordinator.terminalError.value?.message)
    }

    @Test
    fun `interrupted account deletion recovery purges pending plays and clears marker`() = runTest(testDispatcher) {
        val pendingUid = "pending_deletion_user_999"
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns pendingUid
        every { userSessionManager.isLoggingOut } returns MutableStateFlow(false)
        every { userSessionManager.localSessionId } returns MutableStateFlow("test_session_id")
        coEvery { logoutCoordinator.performAccountDeletionCleanup(any()) } returns com.saurabh.artifact.domain.auth.CleanupResult(status = com.saurabh.artifact.domain.auth.CleanupStatus.COMPLETED)
        coEvery { qualifiedPlayRepository.deletePlaysForUser(pendingUid) } returns 2
        coEvery { maintenanceRepository.setPendingDeletion(null) } returns Unit
        coEvery { encryptionManager.preload() } returns PreloadResult.Success

        coordinator.start()
        coordinator.emitReadiness(StartupComponent.AUTH)
        advanceUntilIdle()

        coVerifyOrder {
            qualifiedPlayRepository.deletePlaysForUser(pendingUid)
            logoutCoordinator.performAccountDeletionCleanup(any())
            maintenanceRepository.setPendingDeletion(null)
        }
    }

    @Test
    fun `cold start when openSession returns false aborts startup without signaling database readiness`() = runTest(testDispatcher) {
        val mockCoordinator = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)
        every { mockCoordinator.openSession(any(), any()) } returns false
        coEvery { encryptionManager.preload() } returns PreloadResult.Success
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        val startupWithCoordinator = StartupCoordinator(
            context,
            workManager,
            encryptionManager,
            environmentProvider,
            { cleanupManager },
            maintenanceRepository,
            userSessionManager,
            { logoutCoordinator },
            { qualifiedPlayRepository },
            { mockCoordinator }
        )

        startupWithCoordinator.start()
        advanceUntilIdle()

        assertEquals(false, startupWithCoordinator.readyComponents.value.contains(StartupComponent.DATABASE))
        assertEquals(false, startupWithCoordinator.readyComponents.value.contains(StartupComponent.CORE))
        assertEquals(StartupStage.ARRIVAL, startupWithCoordinator.stage.value)
        assert(startupWithCoordinator.terminalError.value is StartupSessionAdmissionException)
        verify(exactly = 0) { encryptionManager.unlockForSession() }
    }

    @Test
    fun `warm start when openSession returns false aborts startup without signaling database readiness`() = runTest(testDispatcher) {
        val mockCoordinator = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)
        every { mockCoordinator.openSession(any(), any()) } returns true
        coEvery { encryptionManager.preload() } returns PreloadResult.Success
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        val startupWithCoordinator = StartupCoordinator(
            context,
            workManager,
            encryptionManager,
            environmentProvider,
            { cleanupManager },
            maintenanceRepository,
            userSessionManager,
            { logoutCoordinator },
            { qualifiedPlayRepository },
            { mockCoordinator }
        )

        // Initial cold start succeeds to STABLE
        startupWithCoordinator.start()
        startupWithCoordinator.emitReadiness(StartupComponent.AUTH)
        advanceUntilIdle()
        assertEquals(StartupStage.STABLE, startupWithCoordinator.stage.value)

        // Now mock openSession to return false on warm start
        every { mockCoordinator.openSession(any(), any()) } returns false

        val isStartedField = startupWithCoordinator.javaClass.getDeclaredField("isStarted")
        isStartedField.isAccessible = true
        isStartedField.set(startupWithCoordinator, false)

        val startupJobField = startupWithCoordinator.javaClass.getDeclaredField("startupJob")
        startupJobField.isAccessible = true
        startupJobField.set(startupWithCoordinator, null)

        startupWithCoordinator.start()
        advanceUntilIdle()

        assert(startupWithCoordinator.terminalError.value is StartupSessionAdmissionException)
        verify(exactly = 1) { encryptionManager.unlockForSession() } // Only from initial cold start
    }

    @Test
    fun `cold-start admission rejection does not log STARTUP_SUCCESS and records explicit outcome`() = runTest(testDispatcher) {
        val mockLogger = mockk<com.saurabh.artifact.diagnostics.DiagnosticLogger>(relaxed = true)
        com.saurabh.artifact.diagnostics.ArtifactLogger.init(mockLogger)

        val mockCoordinator = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)
        every { mockCoordinator.openSession(any(), any()) } returns false
        coEvery { encryptionManager.preload() } returns PreloadResult.Success
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        val startupWithCoordinator = StartupCoordinator(
            context,
            workManager,
            encryptionManager,
            environmentProvider,
            { cleanupManager },
            maintenanceRepository,
            userSessionManager,
            { logoutCoordinator },
            { qualifiedPlayRepository },
            { mockCoordinator }
        )

        startupWithCoordinator.start()
        advanceUntilIdle()

        verify(exactly = 0) { mockLogger.log(com.saurabh.artifact.diagnostics.DiagnosticCategory.STARTUP, "STARTUP_SUCCESS", any(), any(), any()) }
        verify(exactly = 1) { mockLogger.log(com.saurabh.artifact.diagnostics.DiagnosticCategory.STARTUP, "STARTUP_SESSION_OPEN_REJECTED_COLD_START", any(), any(), any()) }

        val error = startupWithCoordinator.terminalError.value
        assert(error is StartupSessionAdmissionException)
        assertEquals("Database session admission rejected during cold start.", error?.message)
    }

    @Test
    fun `warm-start admission rejection does not log STARTUP_SUCCESS and records explicit outcome`() = runTest(testDispatcher) {
        val mockLogger = mockk<com.saurabh.artifact.diagnostics.DiagnosticLogger>(relaxed = true)
        com.saurabh.artifact.diagnostics.ArtifactLogger.init(mockLogger)

        val mockCoordinator = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)
        every { mockCoordinator.openSession(any(), any()) } returns true
        coEvery { encryptionManager.preload() } returns PreloadResult.Success
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        val startupWithCoordinator = StartupCoordinator(
            context,
            workManager,
            encryptionManager,
            environmentProvider,
            { cleanupManager },
            maintenanceRepository,
            userSessionManager,
            { logoutCoordinator },
            { qualifiedPlayRepository },
            { mockCoordinator }
        )

        // Initial cold start succeeds to STABLE
        startupWithCoordinator.start()
        startupWithCoordinator.emitReadiness(StartupComponent.AUTH)
        advanceUntilIdle()
        assertEquals(StartupStage.STABLE, startupWithCoordinator.stage.value)

        // Clear logger verification for initial cold start
        clearMocks(mockLogger)

        // Mock openSession to return false on warm start
        every { mockCoordinator.openSession(any(), any()) } returns false

        val isStartedField = startupWithCoordinator.javaClass.getDeclaredField("isStarted")
        isStartedField.isAccessible = true
        isStartedField.set(startupWithCoordinator, false)

        startupWithCoordinator.start()
        advanceUntilIdle()

        verify(exactly = 0) { mockLogger.log(com.saurabh.artifact.diagnostics.DiagnosticCategory.STARTUP, "STARTUP_SUCCESS", any(), any(), any()) }
        verify(exactly = 1) { mockLogger.log(com.saurabh.artifact.diagnostics.DiagnosticCategory.STARTUP, "STARTUP_SESSION_OPEN_REJECTED_WARM_START", any(), any(), any()) }

        val error = startupWithCoordinator.terminalError.value
        assert(error is StartupSessionAdmissionException)
        assertEquals("Database session admission rejected during warm start.", error?.message)
    }

    @Test
    fun `awaitComponent unblocks with defined exception outcome when session admission is rejected`() = runTest(testDispatcher) {
        val mockCoordinator = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)
        every { mockCoordinator.openSession(any(), any()) } returns false
        coEvery { encryptionManager.preload() } returns PreloadResult.Success
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        val startupWithCoordinator = StartupCoordinator(
            context,
            workManager,
            encryptionManager,
            environmentProvider,
            { cleanupManager },
            maintenanceRepository,
            userSessionManager,
            { logoutCoordinator },
            { qualifiedPlayRepository },
            { mockCoordinator }
        )

        var dbException: Throwable? = null
        var coreException: Throwable? = null

        val dbJob = launch {
            try {
                startupWithCoordinator.awaitComponent(StartupComponent.DATABASE)
            } catch (e: Throwable) {
                dbException = e
            }
        }

        val coreJob = launch {
            try {
                startupWithCoordinator.awaitComponent(StartupComponent.CORE)
            } catch (e: Throwable) {
                coreException = e
            }
        }

        startupWithCoordinator.start()
        advanceUntilIdle()

        assert(dbJob.isCompleted)
        assert(coreJob.isCompleted)
        assert(dbException is StartupSessionAdmissionException)
        assert(coreException is StartupSessionAdmissionException)
        assertEquals(false, startupWithCoordinator.readyComponents.value.contains(StartupComponent.DATABASE))
        assertEquals(false, startupWithCoordinator.readyComponents.value.contains(StartupComponent.CORE))
    }

    @Test
    fun `reset and retry after session admission rejection restores clean startup execution`() = runTest(testDispatcher) {
        val mockCoordinator = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)
        every { mockCoordinator.openSession(any(), any()) } returns false
        coEvery { encryptionManager.preload() } returns PreloadResult.Success
        coEvery { maintenanceRepository.getPendingDeletionUid() } returns null

        val startupWithCoordinator = StartupCoordinator(
            context,
            workManager,
            encryptionManager,
            environmentProvider,
            { cleanupManager },
            maintenanceRepository,
            userSessionManager,
            { logoutCoordinator },
            { qualifiedPlayRepository },
            { mockCoordinator }
        )

        // 1. Initial attempt rejected
        startupWithCoordinator.start()
        advanceUntilIdle()

        assert(startupWithCoordinator.terminalError.value is StartupSessionAdmissionException)
        assertEquals(false, startupWithCoordinator.readyComponents.value.contains(StartupComponent.DATABASE))

        // 2. Reset coordinator state
        startupWithCoordinator.reset()

        assertEquals(null, startupWithCoordinator.terminalError.value)
        assertEquals(emptySet<StartupComponent>(), startupWithCoordinator.readyComponents.value)
        assertEquals(StartupStage.ARRIVAL, startupWithCoordinator.stage.value)

        // 3. Retry after previous session reaches CLOSED (openSession returns true)
        every { mockCoordinator.openSession(any(), any()) } returns true

        startupWithCoordinator.start()
        startupWithCoordinator.emitReadiness(StartupComponent.AUTH)
        advanceUntilIdle()

        assertEquals(null, startupWithCoordinator.terminalError.value)
        assertEquals(true, startupWithCoordinator.readyComponents.value.contains(StartupComponent.DATABASE))
        assertEquals(true, startupWithCoordinator.readyComponents.value.contains(StartupComponent.CORE))
        assertEquals(StartupStage.STABLE, startupWithCoordinator.stage.value)
        verify(exactly = 1) { encryptionManager.unlockForSession() }
    }
}
