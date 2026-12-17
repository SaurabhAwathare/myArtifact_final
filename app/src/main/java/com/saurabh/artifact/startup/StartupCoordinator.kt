package com.saurabh.artifact.startup

import android.content.Context
import com.saurabh.artifact.diagnostics.ArtifactLogger
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.LogKeys
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.android.gms.security.ProviderInstaller
import android.content.Intent
import com.saurabh.artifact.security.PreloadResult
import com.saurabh.artifact.util.CoroutineExceptionHandlerUtils
import com.saurabh.artifact.util.StartupTracer
import com.saurabh.artifact.domain.auth.SessionConstants
import com.saurabh.artifact.worker.ReminderWorker
import com.saurabh.artifact.worker.RecoveryWorker
import com.saurabh.artifact.worker.CleanupOrphanFilesWorker
import com.saurabh.artifact.worker.PublishingRecoveryWorker
import com.saurabh.artifact.util.RescueTracker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.ExistingWorkPolicy
import com.google.firebase.appcheck.FirebaseAppCheck
import com.saurabh.artifact.BuildConfig
import com.saurabh.artifact.domain.auth.CleanupEventKey
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.tasks.await
import java.util.UUID
import kotlin.coroutines.resume
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.inject.Inject
import javax.inject.Singleton

class StartupTimeoutException(message: String) : Exception(message)
class StartupSessionAdmissionException(message: String) : Exception(message)

/**
 * Defines the technical components that must be ready for the app to function.
 */
enum class StartupComponent {
    CORE,
    AUTH,
    DATABASE,
    SECURITY,
    APP_CHECK,
    RECOVERY,
    FILESYSTEM_DISCOVERY
}

/**
 * Defines the security status of the device/app based on App Check.
 */
enum class SecurityStatus {
    PENDING,
    VERIFIED,
    UNVERIFIED
}

/**
 * Centralized orchestrator for the Startup Island Architecture.
 * Manages the transition between startup stages to ensure smooth user perception.
 */
@Singleton
class StartupCoordinator @Inject constructor(
    @param:ApplicationContext private val context: Context,
    private val workManager: WorkManager,
    private val encryptionManager: com.saurabh.artifact.security.DatabaseEncryptionManager,
    private val environmentProvider: com.saurabh.artifact.util.EnvironmentProvider,
    private val cleanupManager: dagger.Lazy<com.saurabh.artifact.audio.ArtifactCleanupManager>,
    private val maintenanceRepository: com.saurabh.artifact.repository.MaintenanceRepository,
    private val userSessionManager: com.saurabh.artifact.data.local.UserSessionManager,
    private val logoutCoordinator: dagger.Lazy<com.saurabh.artifact.domain.auth.LogoutCoordinator>,
    private val qualifiedPlayRepository: dagger.Lazy<com.saurabh.artifact.repository.QualifiedPlayRepository>,
    private val databaseAccessCoordinator: dagger.Lazy<com.saurabh.artifact.security.DatabaseAccessCoordinator>
) {
    // Secondary constructor for backward compatibility with existing tests
    constructor(
        context: Context,
        workManager: WorkManager,
        encryptionManager: com.saurabh.artifact.security.DatabaseEncryptionManager,
        environmentProvider: com.saurabh.artifact.util.EnvironmentProvider,
        cleanupManager: dagger.Lazy<com.saurabh.artifact.audio.ArtifactCleanupManager>,
        maintenanceRepository: com.saurabh.artifact.repository.MaintenanceRepository,
        userSessionManager: com.saurabh.artifact.data.local.UserSessionManager,
        logoutCoordinator: dagger.Lazy<com.saurabh.artifact.domain.auth.LogoutCoordinator>,
        databaseAccessCoordinator: dagger.Lazy<com.saurabh.artifact.security.DatabaseAccessCoordinator>
    ) : this(
        context = context,
        workManager = workManager,
        encryptionManager = encryptionManager,
        environmentProvider = environmentProvider,
        cleanupManager = cleanupManager,
        maintenanceRepository = maintenanceRepository,
        userSessionManager = userSessionManager,
        logoutCoordinator = logoutCoordinator,
        qualifiedPlayRepository = dagger.Lazy {
            object : com.saurabh.artifact.repository.QualifiedPlayRepository {
                override suspend fun recordQualifiedPlay(event: com.saurabh.artifact.data.local.PendingQualifiedPlayEntity) = Result.success(Unit)
                override suspend fun getPendingPlays() = emptyList<com.saurabh.artifact.data.local.PendingQualifiedPlayEntity>()
                override suspend fun getPendingPlaysForUser(userId: String) = emptyList<com.saurabh.artifact.data.local.PendingQualifiedPlayEntity>()
                override suspend fun getPlayById(playId: String) = null
                override suspend fun updateSyncStatus(playId: String, status: String, retryCount: Int, lastError: String?) {}
                override suspend fun deletePlay(playId: String) {}
                override suspend fun deletePlaysForUser(userId: String) = 0
                override suspend fun reclaimOrphanedSyncs() = 0
            }
        },
        databaseAccessCoordinator = databaseAccessCoordinator
    )
    private val scope = CoroutineScope(
        Dispatchers.Main + 
        SupervisorJob() + 
        CoroutineExceptionHandlerUtils.create(DiagnosticCategory.STARTUP, "Orchestrator failure")
    )
    
    private val _stage = MutableStateFlow(StartupStage.ARRIVAL)
    val stage = _stage.asStateFlow()

    private val _securityStatus = MutableStateFlow(SecurityStatus.PENDING)
    val securityStatus = _securityStatus.asStateFlow()

    private val _readyComponents = MutableStateFlow<Set<StartupComponent>>(emptySet())
    val readyComponents = _readyComponents.asStateFlow()
    
    private val _terminalError = MutableStateFlow<Throwable?>(null)
    val terminalError = _terminalError.asStateFlow()

    private val _preloadResult = MutableStateFlow<PreloadResult?>(null)
    val preloadResult = _preloadResult.asStateFlow()

    companion object {
        private val GLOBAL_STARTUP_TIMEOUT = 20.seconds
        private val PROVIDER_INSTALLER_TIMEOUT = 3.seconds
    }

    private var isStarted = false
    private var startupJob: Job? = null
    private var providerInstallerJob: Job? = null
    
    private var _isRescueModeActive = false
    val isRescueModeActive: Boolean get() = _isRescueModeActive

    /**
     * Records the preload result from post-logout re-authentication or session initialization
     * without re-running full application startup.
     */
    fun recordPreloadResult(result: PreloadResult) {
        _preloadResult.value = result
    }

    /**
     * Signals that a technical component is ready.
     */
    fun emitReadiness(component: StartupComponent) {
        ArtifactLogger.d(DiagnosticCategory.STARTUP, "READINESS_SIGNALED", mapOf("component" to component.name))
        _readyComponents.update { it + component }
    }

    /**
     * Force completes all readiness signals to unblock the sequence.
     * Use this when a terminal failure occurs.
     */
    fun completeAll() {
        ArtifactLogger.w(DiagnosticCategory.STARTUP, "FORCE_COMPLETING_READINESS")
        _readyComponents.update { it + StartupComponent.entries.toSet() }
    }

    /**
     * Resets the coordinator state to allow for a retry.
     */
    fun reset() {
        ArtifactLogger.i(DiagnosticCategory.STARTUP, "COORDINATOR_RESET")
        startupJob?.cancel()
        startupJob = null
        providerInstallerJob?.cancel()
        providerInstallerJob = null
        isStarted = false
        _readyComponents.value = emptySet()
        _terminalError.value = null
        _stage.value = StartupStage.ARRIVAL
        _preloadResult.value = null
    }

    /**
     * Suspends until the specified technical component is ready.
     */
    suspend fun awaitComponent(component: StartupComponent) {
        combine(_readyComponents, _terminalError) { readySet, error ->
            if (error != null) {
                throw error
            }
            readySet.contains(component)
        }.first { isReady -> isReady }
    }

    private suspend fun awaitReadiness(component: StartupComponent) {
        try {
            withTimeout(15.seconds) {
                awaitComponent(component)
            }
            ArtifactLogger.d(DiagnosticCategory.STARTUP, "READINESS_CONFIRMED", mapOf("component" to component.name))
        } catch (e: kotlinx.coroutines.TimeoutCancellationException) {
            ArtifactLogger.e(DiagnosticCategory.STARTUP, "READINESS_TIMEOUT", mapOf("component" to component.name))
            // We proceed anyway to avoid permanent splash screen
        }
    }

    /**
     * Advances the startup sequence through its emotional stages.
     * Uses intentional staggered delays combined with technical readiness signals.
     */
    fun start() {
        if (startupJob?.isActive == true) return
        
        isStarted = true

        val rescueTracker = RescueTracker.getInstance(context)
        _isRescueModeActive = rescueTracker.isRescueModeRequired()

        startupJob = scope.launch {
            val isWarmStart = _stage.value == StartupStage.STABLE
            ArtifactLogger.d(DiagnosticCategory.STARTUP, "SEQUENCE_STARTING", mapOf("stage" to _stage.value.name, "warm" to isWarmStart, "rescue" to _isRescueModeActive))
            StartupTracer.mark("Startup Sequence Started")
            
            if (_isRescueModeActive) {
                initializeRescueMode()
                return@launch
            }

            // Phase 10: Clear stale recording session ID if the service is not active.
            // This ensures that an interrupted recording (due to crash) can be recovered.
            if (com.saurabh.artifact.audio.RecordingService.recordingState.value.status == com.saurabh.artifact.data.local.RecordingStatus.IDLE) {
                ArtifactLogger.i(DiagnosticCategory.STARTUP, "STALE_DRAFT_ID_CLEARED")
                userSessionManager.setActiveDraftId(null)
            }

            // DURABLE RECOVERY: Check for interrupted account deletion or logout
            try {
                val pendingUid = maintenanceRepository.getPendingDeletionUid()
                val isLoggingOut = userSessionManager.isLoggingOut.first()

                if (pendingUid != null || isLoggingOut) {
                    val currentUser = try {
                        com.google.firebase.auth.FirebaseAuth.getInstance().currentUser
                    } catch (e: Exception) {
                        null
                    }

                    if (pendingUid != null && currentUser != null && currentUser.uid == pendingUid) {
                        ArtifactLogger.w(DiagnosticCategory.STARTUP, "INTERRUPTED_DELETION_AUTH_PENDING", mapOf(LogKeys.USER_ID to pendingUid))
                        _stage.value = StartupStage.DELETION_CLEANUP
                        return@launch
                    }

                    ArtifactLogger.w(DiagnosticCategory.STARTUP, "INTERRUPTED_CLEANUP_DETECTED", mapOf(LogKeys.USER_ID to (pendingUid ?: "unknown"), "isLogout" to isLoggingOut))
                    _stage.value = StartupStage.DELETION_CLEANUP
                    
                    val recoveryUid = pendingUid ?: "UNKNOWN"
                    val sessionId = userSessionManager.localSessionId.first() ?: ("RECOVERY_" + UUID.randomUUID().toString().take(8))
                    val key = CleanupEventKey(targetUid = recoveryUid, sessionInstanceId = sessionId)

                    if (pendingUid != null) {
                        // Purge pending qualified plays BEFORE performAccountDeletionCleanup closes Room
                        try {
                            qualifiedPlayRepository.get().deletePlaysForUser(pendingUid)
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            ArtifactLogger.e(DiagnosticCategory.STARTUP, "QUALIFIED_PLAY_DELETION_CLEANUP_FAILED", mapOf("uid" to pendingUid), e)
                            _terminalError.value = Exception("Account deletion recovery failed. Please contact support.", e)
                            return@launch
                        }

                        val result = logoutCoordinator.get().performAccountDeletionCleanup(key)
                        if (result.isFullySuccessful) {
                            ArtifactLogger.i(DiagnosticCategory.STARTUP, "RECOVERY_CLEANUP_SUCCESS")
                            maintenanceRepository.setPendingDeletion(null)
                            _stage.value = StartupStage.ARRIVAL
                        } else {
                            ArtifactLogger.e(DiagnosticCategory.STARTUP, "RECOVERY_CLEANUP_FAILED", mapOf("result" to result.toString()))
                            _terminalError.value = Exception("Account deletion recovery failed. Please contact support.")
                            return@launch
                        }
                    } else {
                        // Interrupted ordinary logout: preserve drafts and account-scoped offline data
                        val result = logoutCoordinator.get().performFullCleanup(key)
                        if (result.isFullySuccessful) {
                            ArtifactLogger.i(DiagnosticCategory.STARTUP, "RECOVERY_CLEANUP_SUCCESS")
                            _stage.value = StartupStage.ARRIVAL
                        } else {
                            ArtifactLogger.e(DiagnosticCategory.STARTUP, "RECOVERY_CLEANUP_FAILED", mapOf("result" to result.toString()))
                            _terminalError.value = Exception("Session cleanup recovery failed. Please restart the app.")
                            return@launch
                        }
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                ArtifactLogger.e(DiagnosticCategory.STARTUP, "MAINTENANCE_CHECK_FAILED", throwable = e)
            }

            try {
                val isSuccessful = withTimeout(GLOBAL_STARTUP_TIMEOUT) {
                    val isWarmStart = _stage.value == StartupStage.STABLE
                    
                    if (isWarmStart) {
                        ArtifactLogger.i(DiagnosticCategory.STARTUP, "ACCELERATED_WARM_START")
                        StartupTracer.mark("Warm Start Sequence Initiated")
                        
                        providerInstallerJob?.cancel()
                        providerInstallerJob = scope.launch {
                            initializeSecurityProviderAsync()
                        }

                        // In a warm start, tech components are usually already ready, 
                        // but we re-verify just in case of transient process states.
                        awaitAppCheckReadiness()
                        
                        val result = encryptionManager.preload()
                        if (result is PreloadResult.RecoveryRequired || result is PreloadResult.UnwrappedDatabaseRestored) {
                            emitReadiness(StartupComponent.CORE)
                            return@withTimeout false
                        }
                        
                        val warmSessionId = try { userSessionManager.localSessionId.first() } catch (_: Exception) { null } ?: UUID.randomUUID().toString()
                        val warmUserId = try { userSessionManager.owningUid.first() } catch (_: Exception) { null } ?: "ANONYMOUS"
                        val warmSessionOpened = databaseAccessCoordinator.get().openSession(warmSessionId, warmUserId)
                        if (!warmSessionOpened) {
                            ArtifactLogger.w(DiagnosticCategory.STARTUP, "STARTUP_SESSION_OPEN_REJECTED_WARM_START")
                            _terminalError.value = StartupSessionAdmissionException("Database session admission rejected during warm start.")
                            return@withTimeout false
                        }
                        encryptionManager.unlockForSession()

                        emitReadiness(StartupComponent.DATABASE)
                        initializeCore()
                        emitReadiness(StartupComponent.CORE)
                        
                        // Compressed "Calm Transition" for Warm Start
                        delay(200.milliseconds)
                        _stage.value = StartupStage.STABLE
                        StartupTracer.mark("Warm Start Complete")
                        true
                    } else {
                        // PHASE 1: Mandatory Core Security (Critical for UI and Backend)
                        // Note: initializeAppCheck() must be called in Application.onCreate()
                        providerInstallerJob?.cancel()
                        providerInstallerJob = scope.launch {
                            initializeSecurityProviderAsync()
                        }

                        awaitAppCheckReadiness()

                        // Preload database encryption before signaling CORE
                        val result = encryptionManager.preload()
                        _preloadResult.value = result

                        if (result is PreloadResult.RecoveryRequired || result is PreloadResult.UnwrappedDatabaseRestored) {
                            ArtifactLogger.w(DiagnosticCategory.STARTUP, "DATABASE_RECOVERY_REQUIRED", mapOf("result" to result.javaClass.simpleName))
                            // UNBLOCK UI: Signal that core technical evaluation is done
                            emitReadiness(StartupComponent.CORE)
                            // Do NOT signal DATABASE readiness yet. UI will handle navigation to Recovery.
                            return@withTimeout false
                        }

                        if (result is PreloadResult.FatalFailure) {
                            throw result.throwable
                        }

                        val coldSessionId = try { userSessionManager.localSessionId.first() } catch (_: Exception) { null } ?: UUID.randomUUID().toString()
                        val coldUserId = try { userSessionManager.owningUid.first() } catch (_: Exception) { null } ?: "ANONYMOUS"
                        val coldSessionOpened = databaseAccessCoordinator.get().openSession(coldSessionId, coldUserId)
                        if (!coldSessionOpened) {
                            ArtifactLogger.w(DiagnosticCategory.STARTUP, "STARTUP_SESSION_OPEN_REJECTED_COLD_START")
                            _terminalError.value = StartupSessionAdmissionException("Database session admission rejected during cold start.")
                            return@withTimeout false
                        }
                        encryptionManager.unlockForSession()

                        emitReadiness(StartupComponent.DATABASE)

                        initializeCore() 
                        emitReadiness(StartupComponent.CORE)
                        ArtifactLogger.d(DiagnosticCategory.STARTUP, "CORE_READY")
                        
                        // STAGGER 1: Move to Presence after initial frame
                        delay(200.milliseconds) 
                        _stage.value = StartupStage.PRESENCE
                        StartupTracer.mark("Transition: PRESENCE")
                        
                        // PHASE 2: Deferred & Background Initialization
                        launch(Dispatchers.Default) {
                            // BACKGROUND: Schedule tasks away from Main
                            initializeBackground()
                            StartupTracer.mark("Non-critical Services Initialized (Background)")
                        }

                        // WAIT FOR AUTH before moving to Discovery
                        awaitReadiness(StartupComponent.AUTH)

                        // STAGGER 2: Discovery (Partial Feed)
                        delay(200.milliseconds)
                        _stage.value = StartupStage.DISCOVERY
                        StartupTracer.mark("Transition: DISCOVERY")

                        // OPTIMIZATION: Removed redundant DATABASE wait here as it's guaranteed by CORE/DATABASE prerequisite.

                        // STAGGER 3: Immersion (Social/Reactions)
                        delay(300.milliseconds)
                        _stage.value = StartupStage.IMMERSION
                        StartupTracer.mark("Transition: IMMERSION")

                        // STAGGER 4: Ritual (Media/Player)
                        delay(500.milliseconds)
                        _stage.value = StartupStage.RITUAL
                        StartupTracer.mark("Transition: RITUAL")

                        // STAGGER 5: Stable (Full Fidelity)
                        delay(500.milliseconds)
                        _stage.value = StartupStage.STABLE
                        StartupTracer.mark("Transition: STABLE")
                        true
                    }
                }

                if (isSuccessful) {
                    // PHASE 4: Late Post-UI (Execution outside global timeout safety net)
                    initializePostUI()
                    
                    val totalDuration = com.saurabh.artifact.util.StartupTracer.getElapsed()
                    com.saurabh.artifact.diagnostics.ArtifactLogger.i(
                        com.saurabh.artifact.diagnostics.DiagnosticCategory.STARTUP, 
                        "STARTUP_SUCCESS", 
                        mapOf("totalDuration" to totalDuration)
                    )
                }
            } catch (e: TimeoutCancellationException) {
                // RACE GUARD: If we reached STABLE but the timeout triggered just as the block was exiting,
                // we prioritize the success state to prevent false error screens.
                if (_stage.value == StartupStage.STABLE) {
                    ArtifactLogger.i(DiagnosticCategory.STARTUP, "STABLE_REACHED_BEFORE_TIMEOUT")
                    return@launch
                }

                ArtifactLogger.e(
                    DiagnosticCategory.STARTUP, 
                    "STARTUP_TIMEOUT", 
                    mapOf("limit" to GLOBAL_STARTUP_TIMEOUT.toString())
                )
                _terminalError.value = StartupTimeoutException("Startup initialization timed out. Please check your connection and try again.")
                // Force unblock any awaiters to allow error state to propagate
                completeAll()
            } catch (e: CancellationException) {
                ArtifactLogger.d(DiagnosticCategory.STARTUP, "STARTUP_CANCELLED")
                throw e
            } catch (e: Exception) {
                ArtifactLogger.e(
                    DiagnosticCategory.STARTUP, 
                    "STARTUP_FAILED", 
                    throwable = e
                )
                _terminalError.value = e
                // Force unblock any awaiters to allow error state to propagate
                completeAll()
            }
        }
    }

    private fun initializeCore() {
        ArtifactLogger.i(DiagnosticCategory.STARTUP, "ENVIRONMENT_INFO", mapOf("env" to environmentProvider.environment, "projectId" to environmentProvider.firebaseProjectId))
    }

    private fun awaitAppCheckReadiness() {
        ArtifactLogger.d(DiagnosticCategory.STARTUP, "APP_CHECK_READINESS_CHECK_STARTED")
        // App Check provider is installed synchronously in SecurityInitializer.
        // Token acquisition is network-dependent and MUST NOT block or fail application startup.
        emitReadiness(StartupComponent.APP_CHECK)

        scope.launch(Dispatchers.IO) {
            val provider = if (BuildConfig.DEBUG) "debug" else "play_integrity"
            try {
                val appCheck = FirebaseAppCheck.getInstance()
                val tokenResult = appCheck.getAppCheckToken(false).await()
                val token = tokenResult?.token.orEmpty()
                if (token.isBlank()) {
                    ArtifactLogger.w(
                        DiagnosticCategory.STARTUP,
                        "APP_CHECK_STARTUP_NON_BLOCKING",
                        mapOf(
                            "message" to "App Check token acquisition returned an empty token, proceeding non-blockingly.",
                            "provider" to provider,
                            "isFixedSecretConfigured" to BuildConfig.APP_CHECK_DEBUG_SECRET.isNotBlank()
                        )
                    )
                } else {
                    ArtifactLogger.i(
                        DiagnosticCategory.STARTUP,
                        if (BuildConfig.DEBUG) "APP_CHECK_TOKEN_ACQUIRED_DEBUG" else "APP_CHECK_TOKEN_ACQUIRED",
                        mapOf(
                            "provider" to provider,
                            "isFixedSecretConfigured" to BuildConfig.APP_CHECK_DEBUG_SECRET.isNotBlank()
                        )
                    )
                }
            } catch (e: Exception) {
                ArtifactLogger.w(
                    DiagnosticCategory.STARTUP,
                    "APP_CHECK_STARTUP_NON_BLOCKING",
                    mapOf(
                        "message" to "Firebase App Check token acquisition failed during startup, proceeding non-blockingly.",
                        "provider" to provider,
                        "isFixedSecretConfigured" to BuildConfig.APP_CHECK_DEBUG_SECRET.isNotBlank()
                    ),
                    throwable = e
                )
            }
        }
    }

    private suspend fun initializeSecurityProviderAsync() {
        ArtifactLogger.d(DiagnosticCategory.STARTUP, "SECURITY_PROVIDER_INIT_START")
        val availability = GoogleApiAvailability.getInstance()
        val resultCode = availability.isGooglePlayServicesAvailable(context)

        if (resultCode != ConnectionResult.SUCCESS) {
            ArtifactLogger.w(DiagnosticCategory.STARTUP, "PLAY_SERVICES_UNAVAILABLE", mapOf("resultCode" to resultCode))
            emitReadiness(StartupComponent.SECURITY)
            return
        }

        val hasResumed = AtomicBoolean(false)
        try {
            withTimeout(PROVIDER_INSTALLER_TIMEOUT) {
                suspendCancellableCoroutine<Unit> { continuation ->
                    ProviderInstaller.installIfNeededAsync(context, object : ProviderInstaller.ProviderInstallListener {
                        override fun onProviderInstalled() {
                            ArtifactLogger.d(DiagnosticCategory.STARTUP, "SECURITY_PROVIDER_READY")
                            emitReadiness(StartupComponent.SECURITY)
                            if (continuation.isActive && hasResumed.compareAndSet(false, true)) {
                                continuation.resume(Unit)
                            }
                        }

                        override fun onProviderInstallFailed(errorCode: Int, recoveryIntent: Intent?) {
                            ArtifactLogger.w(DiagnosticCategory.STARTUP, "SECURITY_PROVIDER_FAILED", mapOf("errorCode" to errorCode))
                            emitReadiness(StartupComponent.SECURITY)
                            if (continuation.isActive && hasResumed.compareAndSet(false, true)) {
                                continuation.resume(Unit)
                            }
                        }
                    })
                }
            }
        } catch (e: TimeoutCancellationException) {
            ArtifactLogger.w(DiagnosticCategory.STARTUP, "SECURITY_PROVIDER_TIMEOUT")
            emitReadiness(StartupComponent.SECURITY)
        } catch (e: Exception) {
            ArtifactLogger.w(DiagnosticCategory.STARTUP, "SECURITY_PROVIDER_ERROR", throwable = e)
            emitReadiness(StartupComponent.SECURITY)
        }
    }

    private fun initializeBackground() {
        ArtifactLogger.d(DiagnosticCategory.STARTUP, "BACKGROUND_INIT_START")
        scheduleDailyReminder()
        scheduleOrphanCleanup()
        schedulePublishingRecovery()
        
        // Phase 2: Resume any interrupted artifact cleanups
        cleanupManager.get().resumeUnfinishedCleanups()
        
        // STABILIZATION: Cleanup any stale temporary decrypted files from cache
        cleanupManager.get().cleanStaleTempFiles(context.cacheDir)
        
        StartupTracer.mark("Background Services Ready")
    }

    private fun scheduleDailyReminder() {
        val reminderRequest = PeriodicWorkRequestBuilder<ReminderWorker>(24, TimeUnit.HOURS)
            .setInitialDelay(24, TimeUnit.HOURS)
            .addTag("daily_reminder")
            .addTag(SessionConstants.TAG_USER_SESSION_WORK)
            .build()

        workManager.enqueueUniquePeriodicWork(
            "daily_reflection_reminder",
            ExistingPeriodicWorkPolicy.KEEP,
            reminderRequest
        )
    }

    private fun scheduleOrphanCleanup() {
        // Run orphan cleanup every 24 hours
        val cleanupRequest = PeriodicWorkRequestBuilder<CleanupOrphanFilesWorker>(24, TimeUnit.HOURS)
            .setInitialDelay(30, TimeUnit.SECONDS) // Run soon after startup
            .addTag("orphan_cleanup")
            .addTag(SessionConstants.TAG_USER_SESSION_WORK)
            .build()

        workManager.enqueueUniquePeriodicWork(
            "orphan_media_cleanup",
            ExistingPeriodicWorkPolicy.KEEP,
            cleanupRequest
        )
    }

    private fun schedulePublishingRecovery() {
        // Run publishing recovery every 1 hour
        val recoveryRequest = PeriodicWorkRequestBuilder<PublishingRecoveryWorker>(1, TimeUnit.HOURS)
            .setInitialDelay(1, TimeUnit.MINUTES)
            .addTag("publishing_recovery")
            .addTag(SessionConstants.TAG_USER_SESSION_WORK)
            .build()

        workManager.enqueueUniquePeriodicWork(
            "publishing_recovery_job",
            ExistingPeriodicWorkPolicy.KEEP,
            recoveryRequest
        )
    }

    private suspend fun initializePostUI() {
        ArtifactLogger.d(DiagnosticCategory.STARTUP, "POST_UI_INIT_START")
        delay(5.seconds)
        
        // Trigger automated recovery worker
        val recoveryRequest = OneTimeWorkRequestBuilder<RecoveryWorker>()
            .setInitialDelay(5, TimeUnit.SECONDS)
            .addTag("startup_recovery")
            .addTag(SessionConstants.TAG_USER_SESSION_WORK)
            .build()
            
        workManager.enqueueUniqueWork(
            "startup_recovery_job",
            ExistingWorkPolicy.KEEP,
            recoveryRequest
        )
    }

    private fun initializeRescueMode() {
        ArtifactLogger.w(DiagnosticCategory.STARTUP, "RESCUE_MODE_ACTIVE")
        
        // Skip background tasks, skip most stagings
        // Only initialize absolute minimum for the Rescue UI
        scope.launch {
            initializeCore()
            emitReadiness(StartupComponent.CORE)
            
            // Advance to a state where UI can bind
            delay(200.milliseconds)
            _stage.value = StartupStage.PRESENCE
            
            // Signal that we are ready for the Rescue Screen
            emitReadiness(StartupComponent.RECOVERY)
            ArtifactLogger.d(DiagnosticCategory.STARTUP, "RESCUE_MODE_READY")
        }
    }
}
