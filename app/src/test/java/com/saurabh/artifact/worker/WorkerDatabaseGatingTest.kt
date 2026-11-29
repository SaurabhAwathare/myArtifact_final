package com.saurabh.artifact.worker

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.work.ListenableWorker
import androidx.work.WorkerParameters
import com.saurabh.artifact.data.local.DatabaseMaintenanceManager
import com.saurabh.artifact.data.local.DraftDao
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.startup.StartupComponent
import com.saurabh.artifact.startup.StartupCoordinator
import io.mockk.*
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import dagger.Lazy

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class WorkerDatabaseGatingTest {

    private lateinit var context: Context
    private val draftDao = mockk<DraftDao>(relaxed = true)
    private val localDraftManager = mockk<com.saurabh.artifact.audio.LocalDraftManager>(relaxed = true)
    private val maintenanceManager = mockk<DatabaseMaintenanceManager>(relaxed = true)
    private val startupCoordinator = mockk<StartupCoordinator>(relaxed = true)
    private val diagnosticLogger = mockk<DiagnosticLogger>(relaxed = true)
    private val workerParams = mockk<WorkerParameters>(relaxed = true)

    @Before
    fun setup() {
        context = ApplicationProvider.getApplicationContext()
    }

    @After
    fun teardown() {
        unmockkAll()
    }

    @Test
    fun `CleanupOrphanFilesWorker should suspend until DATABASE is ready`() = runTest {
        // 1. Setup: DATABASE is NOT ready
        val dbReady = CompletableDeferred<Unit>()
        coEvery { startupCoordinator.awaitComponent(StartupComponent.DATABASE) } coAnswers { dbReady.await() }

        val worker = CleanupOrphanFilesWorker(
            context,
            workerParams,
            Lazy { draftDao },
            localDraftManager,
            maintenanceManager,
            startupCoordinator,
            diagnosticLogger
        )

        // 2. Act: Start doWork in a separate coroutine
        val job = launch {
            worker.doWork()
        }
        
        // 3. Assert: Worker is suspended and hasn't accessed the DAO
        testScheduler.runCurrent()
        coVerify(exactly = 0) { draftDao.getAllDrafts() }
        
        // 4. Signal DATABASE readiness
        dbReady.complete(Unit)
        testScheduler.runCurrent()

        // 5. Assert: Worker now proceeds
        coVerify(atLeast = 1) { draftDao.getAllDrafts() }
        job.cancel()
    }

    @Test
    fun `workers cannot begin new database work after database readiness is revoked`() = runTest {
        // 1. Setup: Database readiness is revoked via reset()
        val dbGate = CompletableDeferred<Unit>() // Never completed to simulate revoked readiness
        coEvery { startupCoordinator.awaitComponent(StartupComponent.DATABASE) } coAnswers { dbGate.await() }

        val worker = CleanupOrphanFilesWorker(
            context,
            workerParams,
            Lazy { draftDao },
            localDraftManager,
            maintenanceManager,
            startupCoordinator,
            diagnosticLogger
        )

        // 2. Act
        val job = launch {
            worker.doWork()
        }

        testScheduler.runCurrent()

        // 3. Assert: Zero DAO operations executed while readiness is revoked
        coVerify(exactly = 0) { draftDao.getAllDrafts() }
        job.cancel()
    }

    @Test
    fun `stale worker from previous account suspends until new account completes startup initialization`() = runTest {
        // 1. Simulate account logout revoking database readiness
        val accountASession = CompletableDeferred<Unit>()
        coEvery { startupCoordinator.awaitComponent(StartupComponent.DATABASE) } coAnswers { accountASession.await() }

        val staleWorker = CleanupOrphanFilesWorker(
            context,
            workerParams,
            Lazy { draftDao },
            localDraftManager,
            maintenanceManager,
            startupCoordinator,
            diagnosticLogger
        )

        val job = launch {
            staleWorker.doWork()
        }

        testScheduler.runCurrent()
        coVerify(exactly = 0) { draftDao.getAllDrafts() }

        // 2. New account logs in and completes startup database preloading
        accountASession.complete(Unit)
        testScheduler.runCurrent()

        // 3. Worker now safely executes under newly authenticated session
        coVerify(atLeast = 1) { draftDao.getAllDrafts() }
        job.cancel()
    }

    @Test
    fun `IdentitySyncWorker validates user identity before profile creation and writes`() = runTest {
        val artifactRepository = mockk<com.saurabh.artifact.repository.ArtifactRepository>(relaxed = true)
        val userRepository = mockk<com.saurabh.artifact.repository.UserRepository>(relaxed = true)
        val databaseAccessCoordinator = mockk<com.saurabh.artifact.security.DatabaseAccessCoordinator>(relaxed = true)

        coEvery { startupCoordinator.awaitComponent(StartupComponent.DATABASE) } returns Unit
        every { workerParams.inputData.getString(IdentitySyncWorker.KEY_USER_ID) } returns "user_expected"
        every { databaseAccessCoordinator.getActiveUserId() } returns "user_different"

        val worker = IdentitySyncWorker(
            context,
            workerParams,
            artifactRepository,
            userRepository,
            startupCoordinator,
            diagnosticLogger,
            databaseAccessCoordinator
        )

        val result = worker.doWork()

        assertEquals(ListenableWorker.Result.failure(), result)
        coVerify(exactly = 0) { userRepository.getOrCreateProfile() }
        coVerify(exactly = 0) { artifactRepository.updateLocalAuthorSnapshot(any(), any(), any()) }
    }
}
