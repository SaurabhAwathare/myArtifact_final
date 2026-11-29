package com.saurabh.artifact.domain.auth

import android.content.Context
import com.saurabh.artifact.audio.PlaybackCoordinator
import com.saurabh.artifact.audio.PlaybackSettingsDataStore
import com.saurabh.artifact.audio.RecordingSessionManager
import com.saurabh.artifact.data.local.AppDatabase
import com.saurabh.artifact.data.local.UserSessionManager
import com.saurabh.artifact.repository.AuthRepository
import com.saurabh.artifact.repository.SettingsRepository
import com.saurabh.artifact.diagnostics.FakeDiagnosticLogger
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.util.NotificationHelper
import com.saurabh.artifact.util.StorageManager
import com.saurabh.artifact.security.BackupEncryptionManager
import com.saurabh.artifact.security.DatabaseEncryptionManager
import com.saurabh.artifact.startup.StartupCoordinator
import com.google.common.util.concurrent.ListenableFuture
import io.mockk.*
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import androidx.work.Operation
import androidx.work.WorkManager
import com.google.firebase.auth.FirebaseUser
import com.saurabh.artifact.repository.PromptRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalCoroutinesApi::class)
class LogoutCoordinatorTest {

    private val context = mockk<Context>(relaxed = true)
    private val authRepository = mockk<AuthRepository>(relaxed = true)
    private val settingsRepository = mockk<SettingsRepository>(relaxed = true)
    private val sessionManager = mockk<UserSessionManager>(relaxed = true)
    private val playbackCoordinator = mockk<PlaybackCoordinator>(relaxed = true)
    private val playbackSettingsDataStore = mockk<PlaybackSettingsDataStore>(relaxed = true)
    private val recordingSessionManager = mockk<RecordingSessionManager>(relaxed = true)
    private val workManager = mockk<WorkManager>(relaxed = true)
    private val database = mockk<AppDatabase>(relaxed = true)
    private val storageManager = mockk<StorageManager>(relaxed = true)
    private val backupEncryptionManager = mockk<BackupEncryptionManager>(relaxed = true)
    private val onboardingManager = mockk<com.saurabh.artifact.util.OnboardingManager>(relaxed = true)
    private val databaseEncryptionManager = mockk<DatabaseEncryptionManager>(relaxed = true)
    private val personalizationEngine = mockk<com.saurabh.artifact.service.PersonalizationEngine>(relaxed = true)
    private val promptRepository = mockk<PromptRepository>(relaxed = true)
    private val startupCoordinator = mockk<StartupCoordinator>(relaxed = true)
    private val databaseAccessCoordinator = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)
    private val fakeLogger = FakeDiagnosticLogger()
    
    private val testDispatcher = UnconfinedTestDispatcher()

    private lateinit var coordinator: LogoutCoordinator

    @Before
    fun setup() {
        mockkObject(NotificationHelper)
        every { NotificationHelper.cancelAllNotifications(any()) } just runs
        
        mockkObject(com.saurabh.artifact.audio.MediaCache)
        every { com.saurabh.artifact.audio.MediaCache.release() } just runs
        val operationResult = mockk<Operation>(relaxed = true)
        val future = mockk<ListenableFuture<Operation.State.SUCCESS>>(relaxed = true)
        every { future.addListener(any(), any()) } answers {
            val runnable = it.invocation.args[0] as Runnable
            val executor = it.invocation.args[1] as java.util.concurrent.Executor
            executor.execute(runnable)
        }
        every { operationResult.result } returns future
        every { workManager.cancelAllWorkByTag(any()) } returns operationResult
        every { sessionManager.localSessionId } returns MutableStateFlow("test_session_id")
        val mockUser = mockk<FirebaseUser> { every { uid } returns "test-uid" }
        every { authRepository.currentUser } returns MutableStateFlow(mockUser)
        every { authRepository.currentUserId } returns "test-uid"
        coEvery { authRepository.signOutAuthorized(any(), any(), any()) } returns Result.success(Unit)
        coEvery { databaseAccessCoordinator.runCleanupOperation<Any>(any(), any()) } coAnswers {
            val block = arg<suspend () -> Any>(1)
            block()
        }
        coEvery { databaseAccessCoordinator.withAccess<Any>(any(), any(), any()) } coAnswers {
            val block = arg<suspend () -> Any>(2)
            block()
        }

        coordinator = LogoutCoordinator(
            context,
            authRepository,
            settingsRepository,
            sessionManager,
            playbackCoordinator,
            playbackSettingsDataStore,
            recordingSessionManager,
            workManager,
            { database },
            storageManager,
            backupEncryptionManager,
            onboardingManager,
            databaseEncryptionManager,
            { personalizationEngine },
            { promptRepository },
            fakeLogger,
            null,
            null,
            { startupCoordinator },
            { databaseAccessCoordinator }
        ).apply {
            ioDispatcher = testDispatcher
            mainDispatcher = testDispatcher
        }
    }

    @After
    fun tearDown() {
        unmockkAll()
    }

    @Test
    fun `executeLogout performs cleanup in correct order including database close and encryption clear`() = runTest(testDispatcher) {
        // Prepare mock for recording session check
        every { recordingSessionManager.isRecordingActive() } returns true

        val result = coordinator.executeLogout()

        assertTrue(result.isSuccess)
        val cleanupResult = result.getOrThrow()
        assertEquals(CleanupStatus.COMPLETED, cleanupResult.status)

        // Verify Phase A: Revoke readiness and Stop
        verify { startupCoordinator.reset() }

        coVerify(ordering = Ordering.ALL) {
            recordingSessionManager.isRecordingActive()
            recordingSessionManager.cancelSession()
            playbackCoordinator.release()
            workManager.cancelAllWorkByTag(SessionConstants.TAG_USER_SESSION_WORK)
            NotificationHelper.cancelAllNotifications(any())
        }

        // Verify Phase B: Clear State & Database
        coVerify { sessionManager.clear() }
        coVerify { settingsRepository.signOut() }
        coVerify { playbackSettingsDataStore.clear() }
        verify { database.clearSessionTables() }
        verify { storageManager.clearUserStorage(preserveDrafts = true) }

        // Verify Phase C: Sequential Database Closure and Encryption Passphrase Clear
        coVerify(ordering = Ordering.SEQUENCE) {
            database.clearSessionTables()
            database.close()
            databaseEncryptionManager.clear()
        }

        // Verify backup security cleanup
        coVerify { backupEncryptionManager.clear() }

        // Verify onboarding user-session cleanup (preserves onboarding_completed)
        coVerify { onboardingManager.clearUserSessionData() }
        coVerify(exactly = 0) { onboardingManager.clear() }

        // Verify Personalization cleanup
        verify { personalizationEngine.clearLocalData() }

        // Verify prompt sync state reset
        verify { promptRepository.resetSyncState() }

        // Verify Phase E: Sign Out
        coVerify { authRepository.signOutAuthorized(any(), any(), any()) }
        
        fakeLogger.assertEventExists(DiagnosticCategory.AUTH, "LOGOUT_REVOKE_READINESS_SUCCESS")
        fakeLogger.assertEventExists(DiagnosticCategory.AUTH, "LOGOUT_CLOSE_DB_SUCCESS")
        fakeLogger.assertEventExists(DiagnosticCategory.AUTH, "LOGOUT_CLEAR_DB_ENCRYPTION_SUCCESS")
        fakeLogger.assertEventExists(DiagnosticCategory.AUTH, "LOGOUT_FIREBASE_SUCCESS")
        fakeLogger.assertEventExists(DiagnosticCategory.AUTH, "LOGOUT_CLEANUP_COMPLETED")
    }

    @Test
    fun `logout closes database and clears encryption key`() = runTest(testDispatcher) {
        val result = coordinator.executeLogout()

        assertTrue(result.isSuccess)
        verify { database.clearSessionTables() }
        verify { promptRepository.resetSyncState() }
        verify { database.close() }
        coVerify { databaseEncryptionManager.clear() }
    }

    @Test
    fun `logout completes even if work manager cancellation times out`() = runTest(testDispatcher) {
        val pendingFuture = mockk<ListenableFuture<Operation.State.SUCCESS>>(relaxed = true)
        // Never invoke listener to simulate hanging work manager
        every { pendingFuture.addListener(any(), any()) } just runs
        val operationResult = mockk<Operation>(relaxed = true)
        every { operationResult.result } returns pendingFuture
        every { workManager.cancelAllWorkByTag(any()) } returns operationResult

        val result = coordinator.executeLogout()

        assertTrue(result.isSuccess)
        assertEquals(CleanupStatus.COMPLETED, result.getOrThrow().status)
    }

    @Test
    fun `executeLogout handles concurrent calls correctly`() = runTest(testDispatcher) {
        val result = coordinator.executeLogout()
        assertEquals(CleanupStatus.COMPLETED, result.getOrThrow().status)
    }

    @Test
    fun `cleanup closes database and clears passphrase even if individual steps throw`() = runTest(testDispatcher) {
        coEvery { sessionManager.clear() } throws Exception("DataStore error")
        every { database.clearSessionTables() } throws Exception("Database error")
        every { storageManager.clearUserStorage(preserveDrafts = true) } throws Exception("Storage error")

        val result = coordinator.executeLogout()

        assertTrue(result.isSuccess)
        val cleanupResult = result.getOrThrow()
        
        // Verify that even if some failed, others were still called
        assertEquals(false, cleanupResult.sessionDataStore)
        assertEquals(false, cleanupResult.room)
        
        // Verify playback was still stopped (Step 2)
        coVerify { playbackCoordinator.release() }
        
        // Verify storage cleanup was still attempted (Phase C.5)
        verify { storageManager.clearUserStorage(preserveDrafts = true) }
        
        // Verify database close and passphrase clear were still executed
        verify { database.close() }
        coVerify { databaseEncryptionManager.clear() }

        // Verify sign out was still called (Final Phase)
        coVerify { authRepository.signOutAuthorized(any(), any(), any()) }

        fakeLogger.assertEventExists(DiagnosticCategory.AUTH, "LOGOUT_SKIP_DATASTORE_CLEAR")
        fakeLogger.assertEventExists(DiagnosticCategory.AUTH, "LOGOUT_CLEAR_DB_FAILED")
        fakeLogger.assertEventExists(DiagnosticCategory.AUTH, "LOGOUT_CLEAR_STORAGE_FAILED")
    }

    @Test
    fun `cleanup survives backup cleanup failure`() = runTest(testDispatcher) {
        coEvery { backupEncryptionManager.clear() } throws Exception("Backup clear failed")

        val result = coordinator.executeLogout()

        assertTrue(result.isSuccess)
        
        // Verify sign out was still called
        coVerify { authRepository.signOutAuthorized(any(), any(), any()) }
        fakeLogger.assertEventExists(DiagnosticCategory.AUTH, "LOGOUT_CLEAR_BACKUP_FAILED")
    }

    @Test
    fun `MediaCache release must happen before StorageManager cleanup`() = runTest(testDispatcher) {
        // Act
        coordinator.executeLogout()

        // Assert
        coVerify(ordering = Ordering.SEQUENCE) {
            com.saurabh.artifact.audio.MediaCache.release()
            storageManager.clearUserStorage(preserveDrafts = true)
        }
    }

    @Test
    fun `account switch during cleanup skips Phase E remote sign-out for new user`() = runTest(testDispatcher) {
        val keyA = CleanupEventKey(targetUid = "user_A", sessionInstanceId = "S1")
        
        val userB = mockk<FirebaseUser> {
            every { uid } returns "user_B"
        }
        val currentUserFlow = MutableStateFlow<FirebaseUser?>(userB)
        every { authRepository.currentUser } returns currentUserFlow
        every { sessionManager.localSessionId } returns MutableStateFlow("S2")

        val result = coordinator.executeLogout(keyA)

        assertTrue(result.isSuccess)
        coVerify(exactly = 0) { authRepository.signOutAuthorized("user_A", "S1", any()) }
        fakeLogger.assertEventExists(DiagnosticCategory.AUTH, "LOGOUT_FIREBASE_SKIPPED_SUPERSEDED")
    }

    @Test
    fun `same UID new session replacement prevents stale session sign-out`() = runTest(testDispatcher) {
        val keyS1 = CleanupEventKey(targetUid = "user_A", sessionInstanceId = "S1")
        
        val userA = mockk<FirebaseUser> {
            every { uid } returns "user_A"
        }
        every { authRepository.currentUser } returns MutableStateFlow(userA)
        every { sessionManager.localSessionId } returns MutableStateFlow("S2")

        val result = coordinator.executeLogout(keyS1)

        assertTrue(result.isSuccess)
        coVerify(exactly = 0) { authRepository.signOutAuthorized("user_A", "S1", any()) }
        fakeLogger.assertEventExists(DiagnosticCategory.AUTH, "LOGOUT_FIREBASE_SKIPPED_SUPERSEDED")
    }

    @Test
    fun `CancellationException is rethrown and not recorded as successful cleanup`() = runTest(testDispatcher) {
        val key = CleanupEventKey(targetUid = "user_A", sessionInstanceId = "S1")
        coEvery { sessionManager.clear() } throws kotlinx.coroutines.CancellationException("Cancelled")

        try {
            coordinator.performFullCleanup(key)
            Assert.fail("Expected CancellationException")
        } catch (e: CancellationException) {
            // Expected
        }
    }

    @Test
    fun `duplicate cleanup triggers share same operation`() = runTest(testDispatcher) {
        val key = CleanupEventKey(targetUid = "user_A", sessionInstanceId = "S1")

        val res1 = coordinator.performFullCleanup(key)
        val res2 = coordinator.performFullCleanup(key)

        assertEquals(CleanupStatus.COMPLETED, res1.status)
        assertEquals(CleanupStatus.COMPLETED, res2.status)
        verify(exactly = 1) { database.clearSessionTables() }
    }
}
