package com.saurabh.artifact

import com.saurabh.artifact.BuildConfig
import android.os.Build
import android.content.Context
import dagger.hilt.android.qualifiers.ApplicationContext
import com.saurabh.artifact.worker.InteractionSyncWorker
import com.saurabh.artifact.worker.QualifiedPlaySyncWorker
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.media3.common.util.UnstableApi
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.navigation.*
import com.saurabh.artifact.model.PlaybackSource
import com.saurabh.artifact.domain.ArtifactVisibilityFilter
import com.saurabh.artifact.domain.auth.CleanupEventKey
import com.saurabh.artifact.domain.auth.GetInitialDestinationUseCase
import com.saurabh.artifact.domain.auth.InitialDestination
import com.saurabh.artifact.domain.auth.RegistrationResult
import com.saurabh.artifact.domain.settings.ObserveStealthModeUseCase
import com.saurabh.artifact.startup.StartupComponent
import com.saurabh.artifact.startup.StartupCoordinator
import com.saurabh.artifact.startup.SecurityStatus
import com.saurabh.artifact.startup.StartupMetrics
import com.saurabh.artifact.security.PreloadResult
import com.saurabh.artifact.util.OnboardingManager
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import java.util.concurrent.atomic.AtomicBoolean
import javax.inject.Inject
import androidx.annotation.OptIn
import com.google.firebase.auth.FirebaseAuthInvalidUserException
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.functions.FirebaseFunctionsException
import com.saurabh.artifact.audio.PlaybackService
import com.saurabh.artifact.security.AppCheckHealthResult
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.withLock
import com.saurabh.artifact.audio.RecordingService
import com.saurabh.artifact.data.local.RecordingStatus
import com.saurabh.artifact.model.AppError
import com.saurabh.artifact.model.ArtifactLifecycle
import com.saurabh.artifact.repository.ClaimResult
import com.saurabh.artifact.repository.DraftRepository
import com.saurabh.artifact.repository.SessionGateResult
import com.saurabh.artifact.repository.SessionState
import com.saurabh.artifact.security.AppCheckStateTracker
import dagger.Lazy
import java.util.UUID

sealed class AppStartupState {
    object Initializing : AppStartupState()
    object Unauthenticated : AppStartupState()
    object Registering : AppStartupState()
    object Rescue : AppStartupState()
    object Recovery : AppStartupState()
    object UnwrappedDatabase : AppStartupState()
    data class DeletionRecovery(val pendingUid: String) : AppStartupState()
    data class SessionConflict(val activeDeviceName: String) : AppStartupState()
    data class Ready(
        val startDestination: Any,
        val startupAction: Any? = null,
        val securityStatus: SecurityStatus = SecurityStatus.PENDING
    ) : AppStartupState()
    data class Error(val message: String) : AppStartupState()
}

data class DeletionRecoveryUiState(
    val isLoading: Boolean = false,
    val errorMessage: String? = null
)

@OptIn(UnstableApi::class, ExperimentalCoroutinesApi::class)
@HiltViewModel
class MainViewModel @Inject constructor(
    private val authRepository: com.saurabh.artifact.repository.AuthRepository,
    private val getInitialDestinationUseCase: GetInitialDestinationUseCase,
    private val registrationCoordinator: com.saurabh.artifact.domain.auth.RegistrationCoordinator,
    private val logoutCoordinator: com.saurabh.artifact.domain.auth.LogoutCoordinator,
    private val maintenanceRepository: com.saurabh.artifact.repository.MaintenanceRepository,
    private val sessionManager: com.saurabh.artifact.data.local.UserSessionManager,
    private val userProfileManager: com.saurabh.artifact.repository.UserProfileManager,
    private val visibilityFilter: ArtifactVisibilityFilter,
    observeStealthModeUseCase: ObserveStealthModeUseCase,
    private val startupCoordinator: StartupCoordinator,
    private val savedStateHandle: SavedStateHandle,
    private val diagnosticLogger: DiagnosticLogger,
    private val appCheckStateTracker: Lazy<AppCheckStateTracker>? = null,
    private val draftRepository: Lazy<DraftRepository>? = null,
    private val onboardingManager: OnboardingManager? = null,
    @param:ApplicationContext private val context: Context? = null,
    private val promptSyncRepository: Lazy<com.saurabh.artifact.repository.PromptSyncRepository>? = null,
    val credentialHelper: com.saurabh.artifact.auth.CredentialHelper? = null,
    private val settingsRepository: Lazy<com.saurabh.artifact.repository.SettingsRepository>? = null,
    private val sessionScopeManager: Lazy<com.saurabh.artifact.security.SessionScopeManager>? = null,
    private val qualifiedPlayRepository: Lazy<com.saurabh.artifact.repository.QualifiedPlayRepository>? = null
) : ViewModel() {

    companion object {
        private const val KEY_STARTUP_COMPLETED = "startup_completed"
        private const val KEY_RESOLVED_DESTINATION_ID = "resolved_destination_id"
        private const val KEY_RESOLVED_UID = "resolved_uid"
        private const val KEY_PENDING_EVENTS_QUEUE = "pending_events_queue"
        
        private const val MAX_PENDING_EVENTS = 5

        private const val ID_HOME = "HOME"
        private const val ID_LOGIN = "LOGIN"
        private const val ID_ONBOARDING = "ONBOARDING"
        private const val ID_IDENTITY_REVEAL = "IDENTITY_REVEAL"
        private const val ID_MNEMONIC_REVEAL = "MNEMONIC_REVEAL"
    }

    private val _startupState = MutableStateFlow<AppStartupState>(AppStartupState.Initializing)
    val startupState = _startupState.asStateFlow()

    private val _deletionRecoveryState = MutableStateFlow(DeletionRecoveryUiState())
    val deletionRecoveryState = _deletionRecoveryState.asStateFlow()

    private val _isCleaning = MutableStateFlow(value = false)
    val isCleaning = _isCleaning.asStateFlow()

    private val _reportingArtifactId = MutableStateFlow<String?>(null)
    val reportingArtifactId = _reportingArtifactId.asStateFlow()

    val startupStage = startupCoordinator.stage
    val securityStatus = startupCoordinator.securityStatus

    val isStealthModeEnabled = observeStealthModeUseCase()
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), false)

    private val ignoredUsers = combine(
        authRepository.currentUser,
        startupCoordinator.preloadResult
    ) { user, preloadResult ->
        if (user != null && (preloadResult is PreloadResult.Success || preloadResult is PreloadResult.InitialSetup)) {
            user.uid
        } else {
            null
        }
    }.flatMapLatest { uid ->
        if (uid != null) {
            visibilityFilter.observeIgnoredUserIds(uid)
        } else {
            flowOf(emptySet())
        }
    }.stateIn(viewModelScope, SharingStarted.Eagerly, emptySet())

    private val _isCurrentScreenSensitive = MutableStateFlow(false)

    val isSecureFlagRequired = combine(
        isStealthModeEnabled,
        _isCurrentScreenSensitive
    ) { _, _ -> false }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), false)

    private val _navigationEvent = Channel<Any>(capacity = Channel.BUFFERED)
    val navigationEvent = _navigationEvent.receiveAsFlow()

    private val pendingStartupEvents = mutableListOf<Any>()
    private var deferredNavigationJob: Job? = null
    private var executeStartupJob: Job? = null

    private val started = AtomicBoolean(false)
    private val lastActiveSessionIds = java.util.concurrent.ConcurrentHashMap<String, String>()
    @Volatile
    private var lastActiveUid: String? = null

    private var remoteSyncJob: Job? = null
    private var activeSyncSessionKey: String? = null
    private val syncMutex = kotlinx.coroutines.sync.Mutex()

    private fun cancelRemoteSync() {
        viewModelScope.launch {
            syncMutex.withLock {
                remoteSyncJob?.cancel()
                remoteSyncJob = null
                activeSyncSessionKey = null
            }
        }
    }

    init {
        // Restore pending events from SavedState
        restorePendingEventsFromSavedState()

        // Reactive Safety Sync Lifecycle Management
        // Ensures synchronization is established for every authenticated session
        // only after session gate approval (SessionState.Active) and ID token claim verification,
        // and respects the cleanup barrier.
        combine(
            authRepository.currentUser,
            authRepository.sessionState,
            sessionManager.owningUid,
            isCleaning
        ) { user, sessionState, owningUid, cleaning ->
            val uid = user?.uid
            val isSessionActive = sessionState is SessionState.Active
            val isMismatched = uid != null && owningUid != null && owningUid != uid
            val shouldSync = uid != null && isSessionActive && !cleaning && !isMismatched
            val shouldStop = uid == null || !isSessionActive || isMismatched

            Triple(uid, shouldSync, shouldStop)
        }
        .distinctUntilChanged()
        .onEach { (uid, shouldSync, shouldStop) ->
            if (shouldSync && uid != null) {
                userProfileManager.initializeSafetySync(uid)
                context?.let { ctx ->
                    InteractionSyncWorker.enqueue(ctx)
                    QualifiedPlaySyncWorker.enqueue(ctx)
                }
            } else if (shouldStop) {
                userProfileManager.stopSafetySync()
                cancelRemoteSync()
            }
        }
        .launchIn(viewModelScope)

        // Comprehensive Auth Boundary & Cleanup Observation
        // If the UID changes (direct swap or transition to/from null), 
        // we detect if the local state belongs to a different user and trigger cleanup.
        viewModelScope.launch {
            authRepository.currentUser
                .scan(null to null) { acc: Pair<com.google.firebase.auth.FirebaseUser?, com.google.firebase.auth.FirebaseUser?>, value ->
                    acc.second to value
                }
                .collect { (previous, current) ->
                    val previousUid = previous?.uid
                    val currentUid = current?.uid

                    if (current != null) {
                        lastActiveUid = current.uid
                        val activeSessionId = try {
                            sessionManager.localSessionId.first()
                        } catch (e: CancellationException) {
                            throw e
                        } catch (_: Exception) {
                            null
                        }
                        if (!activeSessionId.isNullOrBlank()) {
                            lastActiveSessionIds[current.uid] = activeSessionId
                        }
                    }

                    val isUidChange = (previousUid != currentUid)
                    val isTransitionToUnauthenticated = (previousUid != null && currentUid == null)

                    if (isUidChange && started.get() && _startupState.value !is AppStartupState.Initializing) {
                        _isCleaning.value = true
                        var shouldTransitionToLogin = true
                        var isCancelled = false
                        try {
                            val initialOwningUid = try {
                                sessionManager.owningUid.first()
                            } catch (e: CancellationException) {
                                throw e
                            } catch (_: Exception) {
                                null
                            }
                            val initialLocalSessionId = try {
                                sessionManager.localSessionId.first()
                            } catch (e: CancellationException) {
                                throw e
                            } catch (_: Exception) {
                                null
                            }

                            var deletionOwned = false
                            var ownedTargetUid = ""
                            val deletionCandidates = listOfNotNull(previousUid, initialOwningUid)
                                .filter { it.isNotBlank() }
                                .distinct()
                            for (candidate in deletionCandidates) {
                                if (logoutCoordinator.awaitAccountDeletionIfInProgress(candidate)) {
                                    deletionOwned = true
                                    ownedTargetUid = candidate
                                    break
                                }
                            }

                            if (deletionOwned) {
                                val postWaitUid = authRepository.currentUser.value?.uid
                                val isPostAuthIncomplete = logoutCoordinator.hasIncompletePostAuthDeletion(ownedTargetUid)

                                if (postWaitUid == null) {
                                    if (isPostAuthIncomplete) {
                                        // Auth deletion succeeded, local cleanup failed -> keep durable marker and UI error state
                                        shouldTransitionToLogin = false
                                        diagnosticLogger.warn(
                                            DiagnosticCategory.AUTH,
                                            "ACCOUNT_DELETION_POST_AUTH_CLEANUP_INCOMPLETE",
                                            mapOf("targetUid" to ownedTargetUid)
                                        )
                                    }
                                } else {
                                    shouldTransitionToLogin = false
                                    val postWaitOwningUid = try {
                                        sessionManager.owningUid.first()
                                    } catch (e: CancellationException) {
                                        throw e
                                    } catch (_: Exception) {
                                        null
                                    }
                                    if (postWaitOwningUid != null &&
                                        postWaitOwningUid != postWaitUid &&
                                        !logoutCoordinator.hasIncompletePostAuthDeletion(postWaitOwningUid)
                                    ) {
                                        val targetUid = postWaitOwningUid
                                        val resolvedSessionId = initialLocalSessionId
                                            ?: (try { sessionManager.localSessionId.first() } catch (_: Exception) { null })
                                            ?: lastActiveSessionIds[targetUid]
                                            ?: "UNKNOWN"
                                        val key = CleanupEventKey(
                                            targetUid = targetUid,
                                            sessionInstanceId = resolvedSessionId
                                        )
                                        val result = logoutCoordinator.performFullCleanup(key)
                                        if (result.isFullySuccessful) {
                                            diagnosticLogger.info(DiagnosticCategory.AUTH, "ACCOUNT_CLEANUP_COMPLETED")
                                        } else {
                                            diagnosticLogger.error(DiagnosticCategory.AUTH, "ACCOUNT_CLEANUP_INCOMPLETE", mapOf("result" to result.toString()))
                                        }
                                    }
                                }
                            } else {
                                val isPostAuthIncompleteDeletion = isTransitionToUnauthenticated &&
                                    deletionCandidates.any { logoutCoordinator.hasIncompletePostAuthDeletion(it) }

                                if (isPostAuthIncompleteDeletion) {
                                    shouldTransitionToLogin = false
                                    diagnosticLogger.warn(
                                        DiagnosticCategory.AUTH,
                                        "ACCOUNT_DELETION_POST_AUTH_CLEANUP_INCOMPLETE",
                                        mapOf("targetUid" to (deletionCandidates.firstOrNull() ?: ""))
                                    )
                                } else {
                                    val isUserSwap = (currentUid != null && initialOwningUid != null && initialOwningUid != currentUid)

                                    if (isTransitionToUnauthenticated) {
                                        diagnosticLogger.info(DiagnosticCategory.AUTH, "ACCOUNT_BOUNDARY_DETECTED", mapOf("from" to (previousUid ?: "null"), "to" to (currentUid ?: "null")))

                                        val targetUid = initialOwningUid ?: previousUid ?: ""
                                        val resolvedSessionId = initialLocalSessionId
                                            ?: (try { sessionManager.localSessionId.first() } catch (_: Exception) { null })
                                            ?: (if (targetUid.isNotBlank()) lastActiveSessionIds[targetUid] else null)
                                            ?: "UNKNOWN"
                                        val key = CleanupEventKey(
                                            targetUid = targetUid,
                                            sessionInstanceId = resolvedSessionId
                                        )

                                        val navTime = System.currentTimeMillis()
                                        diagnosticLogger.info(
                                            DiagnosticCategory.AUTH,
                                            "LOGOUT_LOGIN_NAVIGATION_COMPLETED",
                                            mapOf("timestamp" to navTime)
                                        )

                                        _startupState.value = AppStartupState.Ready(
                                            startDestination = Login,
                                            securityStatus = startupCoordinator.securityStatus.value
                                        )

                                        viewModelScope.launch(kotlinx.coroutines.Dispatchers.IO) {
                                            try {
                                                logoutCoordinator.performFullCleanup(key)
                                            } catch (e: Exception) {
                                                diagnosticLogger.error(DiagnosticCategory.AUTH, "ACCOUNT_CLEANUP_FAILED", throwable = e)
                                            }
                                        }
                                    } else if (isUserSwap) {
                                        diagnosticLogger.info(DiagnosticCategory.AUTH, "ACCOUNT_BOUNDARY_DETECTED", mapOf("from" to (previousUid ?: "null"), "to" to (currentUid ?: "null")))

                                        val targetUid = initialOwningUid ?: previousUid ?: ""
                                        val resolvedSessionId = initialLocalSessionId
                                            ?: (try { sessionManager.localSessionId.first() } catch (_: Exception) { null })
                                            ?: (if (targetUid.isNotBlank()) lastActiveSessionIds[targetUid] else null)
                                            ?: "UNKNOWN"
                                        val key = CleanupEventKey(
                                            targetUid = targetUid,
                                            sessionInstanceId = resolvedSessionId
                                        )
                                        val result = logoutCoordinator.performFullCleanup(key)
                                        if (result.isFullySuccessful) {
                                            diagnosticLogger.info(DiagnosticCategory.AUTH, "ACCOUNT_CLEANUP_COMPLETED")
                                        } else {
                                            diagnosticLogger.error(DiagnosticCategory.AUTH, "ACCOUNT_CLEANUP_INCOMPLETE", mapOf("result" to result.toString()))
                                        }
                                    }
                                }
                            }
                        } catch (e: CancellationException) {
                            isCancelled = true
                            throw e
                        } catch (_: Exception) {
                            diagnosticLogger.error(DiagnosticCategory.AUTH, "ACCOUNT_CLEANUP_FAILED")
                        } finally {
                            _isCleaning.value = false
                            if (!isCancelled) {
                                val latestUid = authRepository.currentUser.value?.uid
                                if (latestUid == null && shouldTransitionToLogin) {
                                    // Hard Reset to Login screen only if we are now logged out
                                    _startupState.value = AppStartupState.Ready(
                                        startDestination = Login,
                                        securityStatus = startupCoordinator.securityStatus.value
                                    )
                                }
                            }
                        }
                    }
                }
        }

        // Session State Observation (Revocation & Conflict)
        viewModelScope.launch {
            authRepository.sessionState.collect { sessionState ->
                when (sessionState) {
                    is SessionState.Revoked -> {
                        diagnosticLogger.warn(DiagnosticCategory.AUTH, "SESSION_REVOKED_EMITTED")
                        cancelRemoteSync()
                        _isCleaning.value = true
                        var shouldTransitionToLogin = true
                        var isCancelled = false
                        try {
                            val currentUserUid = authRepository.currentUser.value?.uid
                                ?: authRepository.currentUserId.ifBlank { null }
                            val owningUid = try {
                                sessionManager.owningUid.first()
                            } catch (e: CancellationException) {
                                throw e
                            } catch (_: Exception) {
                                null
                            }
                            val localSessionId = try {
                                sessionManager.localSessionId.first()
                            } catch (e: CancellationException) {
                                throw e
                            } catch (_: Exception) {
                                null
                            }

                            val targetUid = currentUserUid ?: owningUid ?: lastActiveUid ?: ""
                            val resolvedSessionId = localSessionId
                                ?: (if (targetUid.isNotBlank()) lastActiveSessionIds[targetUid] else null)
                                ?: "UNKNOWN"

                            val deletionOwned = if (targetUid.isNotBlank()) {
                                logoutCoordinator.awaitAccountDeletionIfInProgress(targetUid)
                            } else {
                                false
                            }

                            if (deletionOwned) {
                                val pendingMarkerUid = maintenanceRepository.getPendingDeletionUid()
                                val currentAuthUid = authRepository.currentUser.value?.uid
                                val isPostAuthIncomplete = logoutCoordinator.hasIncompletePostAuthDeletion(targetUid)

                                if (currentAuthUid != null && currentAuthUid != targetUid) {
                                    // Account switched while deletion was active
                                    shouldTransitionToLogin = false
                                } else if (pendingMarkerUid == null) {
                                    // Account deletion and local cleanup completed successfully
                                    shouldTransitionToLogin = true
                                } else if (isPostAuthIncomplete) {
                                    // Deletion cleanup incomplete -> preserve state for recovery
                                    shouldTransitionToLogin = false
                                } else {
                                    // Deletion failed before completion and session is revoked -> proceed with revocation cleanup
                                    val key = CleanupEventKey(
                                        targetUid = targetUid,
                                        sessionInstanceId = resolvedSessionId
                                    )
                                    logoutCoordinator.performFullCleanup(key)
                                }
                            } else {
                                val latestUid = authRepository.currentUser.value?.uid
                                val isPostAuthIncompleteDeletion = latestUid == null &&
                                    targetUid.isNotBlank() &&
                                    logoutCoordinator.hasIncompletePostAuthDeletion(targetUid)

                                if (isPostAuthIncompleteDeletion) {
                                    shouldTransitionToLogin = false
                                } else {
                                    val key = CleanupEventKey(
                                        targetUid = targetUid,
                                        sessionInstanceId = resolvedSessionId
                                    )
                                    logoutCoordinator.performFullCleanup(key)
                                }
                            }
                        } catch (e: CancellationException) {
                            isCancelled = true
                            throw e
                        } catch (e: Exception) {
                            diagnosticLogger.error(DiagnosticCategory.AUTH, "REVOCATION_CLEANUP_FAILED", throwable = e)
                        } finally {
                            _isCleaning.value = false
                            if (!isCancelled && shouldTransitionToLogin) {
                                _startupState.value = AppStartupState.Ready(
                                    startDestination = Login,
                                    securityStatus = startupCoordinator.securityStatus.value
                                )
                            }
                        }
                    }
                    is SessionState.SessionExistsOnOtherDevice -> {
                        diagnosticLogger.warn(DiagnosticCategory.AUTH, "SESSION_CONFLICT_DETECTED", mapOf("device" to sessionState.deviceName))
                        _startupState.value = AppStartupState.SessionConflict(sessionState.deviceName)
                    }
                    else -> {}
                }
            }
        }

        // Single observation of terminal startup errors
        startupCoordinator.terminalError
            .filterNotNull()
            .onEach { error ->
                diagnosticLogger.error(DiagnosticCategory.STARTUP, "STARTUP_TERMINAL_FAILURE", throwable = error)
                val message = error.message ?: "Security initialization failed."
                _startupState.value = AppStartupState.Error(message)
            }
            .launchIn(viewModelScope)
    }

    /**
     * Executes the session-aware startup sequence.
     * Determines the initial route BEFORE the UI is allowed to transition from the Splash Screen.
     */
    fun start() {
        if (started.getAndSet(true)) return
        
        // --- PROCESS DEATH RESTORATION ---
        val wasCompleted = savedStateHandle.get<Boolean>(KEY_STARTUP_COMPLETED) ?: false
        val destinationId = savedStateHandle.get<String>(KEY_RESOLVED_DESTINATION_ID)
        val resolvedUid = savedStateHandle.get<String>(KEY_RESOLVED_UID)
        val currentUid = authRepository.currentUser.value?.uid

        // BLOCKER FIX: Verify that the restored state belongs to the currently logged-in user.
        // If UIDs mismatch (User B resuming User A's process), discard and force fresh startup.
        if (wasCompleted && destinationId != null && currentUid != null && currentUid == resolvedUid) {
            val restoredDestination = mapIdToRoute(destinationId)
            if (restoredDestination != null) {
                viewModelScope.launch {
                    // Safe Restoration: Await technical readiness before exposing UI
                    // Guard 1: Core Security (App Check)
                    startupCoordinator.awaitComponent(StartupComponent.CORE)

                    // Guard 2: Preload Result Inspection (Detect recovery before database lock)
                    val result = startupCoordinator.preloadResult.first { it != null }
                    if (result is PreloadResult.RecoveryRequired) {
                        diagnosticLogger.warn(DiagnosticCategory.STARTUP, "RESTORATION_RECOVERY_TRIGGERED")
                        _startupState.value = AppStartupState.Recovery
                        return@launch
                    }
                    if (result is PreloadResult.UnwrappedDatabaseRestored) {
                        diagnosticLogger.warn(DiagnosticCategory.STARTUP, "RESTORATION_UNWRAPPED_DB_TRIGGERED")
                        _startupState.value = AppStartupState.UnwrappedDatabase
                        return@launch
                    }

                    // Guard 3: Database Readiness
                    startupCoordinator.awaitComponent(StartupComponent.DATABASE)

                    diagnosticLogger.info(DiagnosticCategory.STARTUP, "STARTUP_RESTORED", mapOf("destination" to destinationId, "uid" to currentUid))
                    _startupState.value = AppStartupState.Ready(
                        startDestination = restoredDestination,
                        securityStatus = startupCoordinator.securityStatus.value
                    )
                    
                    // Process Restoration implies identity stability
                    markAuthReady()

                    // If there's a pending event (restored in init), start the observer
                    if (pendingStartupEvents.isNotEmpty()) {
                        startDeferredNavigationObserver()
                    }
                }
                return
            }
        } else if (wasCompleted && resolvedUid != null && currentUid != resolvedUid) {
            diagnosticLogger.warn(DiagnosticCategory.STARTUP, "RESTORATION_UID_MISMATCH", mapOf("saved" to resolvedUid, "current" to (currentUid ?: "null")))
            // Continue to normal startup to re-validate User B
        }
        // ---------------------------------

        diagnosticLogger.info(DiagnosticCategory.STARTUP, "STARTUP_BEGIN")

        executeStartup()
    }

    /**
     * Proactively verifies that the local data boundary is intact during startup.
     * Triggers a comprehensive cleanup if a pending deletion or account mismatch is detected.
     * Returns true if the boundary is clean (either no cleanup needed or successful cleanup),
     * or false if a critical failure occurred that must block startup.
     */
    private suspend fun checkLocalAccountBoundary(): Boolean {
        authRepository.awaitAuthRestoration()
        val currentUid = authRepository.currentUserId
        val owningUid = sessionManager.owningUid.first()
        val pendingDeletionUid = maintenanceRepository.getPendingDeletionUid()
        val isLoggingOut = sessionManager.isLoggingOut.first()
        
        // Scenario 1: Interrupted deletion detected (Maintenance Lock)
        val isDeletionInterrupted = pendingDeletionUid != null
        
        // Scenario 2: owningUid mismatch (dirty state from a previous user detected)
        val isUidMismatch = currentUid.isNotEmpty() && owningUid != null && owningUid != currentUid
        
        // Scenario 3: App started logged-out but local account state exists (Dirty Logged Out)
        val isDirtyLoggedOut = currentUid.isEmpty() && owningUid != null

        if (isDeletionInterrupted || isUidMismatch || isDirtyLoggedOut || isLoggingOut) {
            if (isDeletionInterrupted && currentUid.isNotEmpty()) {
                if (currentUid == pendingDeletionUid) {
                    diagnosticLogger.warn(DiagnosticCategory.AUTH, "STARTUP_PENDING_DELETION_AUTH_ACTIVE", mapOf("uid" to currentUid))
                    _startupState.value = AppStartupState.DeletionRecovery(currentUid)
                    return false
                } else {
                    // Account identity mismatch: pending UID differs from currently authenticated UID
                    // Clean up only the stale pending UID's local data where safe, clear stale marker after successful cleanup,
                    // and preserve active account's session and startup flow.
                    diagnosticLogger.warn(
                        DiagnosticCategory.AUTH,
                        "STARTUP_PENDING_DELETION_UID_MISMATCH_ISOLATED_CLEANUP",
                        mapOf("currentUid" to currentUid, "pendingUid" to pendingDeletionUid)
                    )
                    return try {
                        _isCleaning.value = true
                        val localSessionId = sessionManager.localSessionId.first()
                        val key = CleanupEventKey(
                            targetUid = pendingDeletionUid,
                            sessionInstanceId = localSessionId ?: "UNKNOWN"
                        )
                        // Purge pending qualified plays BEFORE performAccountDeletionCleanup closes Room
                        var playsPurged = true
                        try {
                            qualifiedPlayRepository?.get()?.deletePlaysForUser(pendingDeletionUid)
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            diagnosticLogger.error(DiagnosticCategory.AUTH, "QUALIFIED_PLAY_CLEANUP_FAILED_MISMATCH", throwable = e)
                            playsPurged = false
                        }

                        val cleanupResult = logoutCoordinator.performAccountDeletionCleanup(key)

                        if (playsPurged && cleanupResult.isFullySuccessful) {
                            maintenanceRepository.setPendingDeletion(null)
                            diagnosticLogger.info(DiagnosticCategory.AUTH, "STALE_PENDING_DELETION_MARKER_CLEARED", mapOf("staleUid" to pendingDeletionUid))
                        } else {
                            diagnosticLogger.error(DiagnosticCategory.AUTH, "STALE_PENDING_DELETION_CLEANUP_INCOMPLETE", mapOf("staleUid" to pendingDeletionUid))
                        }
                        true // Active user's session and startup flow are preserved!
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        diagnosticLogger.error(DiagnosticCategory.AUTH, "STALE_PENDING_DELETION_CLEANUP_FAILED", throwable = e)
                        true // Active user's session preserved
                    } finally {
                        _isCleaning.value = false
                    }
                }
            }

            // If current user is validly authenticated and matches owningUid, a leftover isLoggingOut flag is stale.
            if (isLoggingOut && currentUid.isNotEmpty() && !isDeletionInterrupted && !isUidMismatch && !isDirtyLoggedOut) {
                diagnosticLogger.info(
                    DiagnosticCategory.AUTH,
                    "STALE_LOGOUT_FLAG_CLEARED_FOR_ACTIVE_USER",
                    mapOf("uid" to currentUid)
                )
                sessionManager.setLoggingOut(false)
            } else {
                // Auth absent (currentUid is empty) OR logout / dirty state
                val targetUid = when {
                    pendingDeletionUid != null -> pendingDeletionUid
                    owningUid != null -> owningUid
                    else -> ""
                }

                val reason = when {
                    isDeletionInterrupted -> "pending_deletion_auth_absent"
                    isLoggingOut -> "interrupted_logout"
                    isUidMismatch -> "uid_mismatch"
                    else -> "dirty_logged_out"
                }

                diagnosticLogger.info(
                    DiagnosticCategory.AUTH, 
                    "STARTUP_BOUNDARY_CLEANUP_TRIGGERED", 
                    mapOf("reason" to reason, "targetUid" to targetUid)
                )

                return try {
                _isCleaning.value = true
                val localSessionId = sessionManager.localSessionId.first()
                val key = CleanupEventKey(
                    targetUid = targetUid,
                    sessionInstanceId = localSessionId ?: "UNKNOWN"
                )
                if (isDeletionInterrupted) {
                    // Purge pending qualified plays BEFORE performAccountDeletionCleanup closes Room
                    var playsPurged = true
                    try {
                        qualifiedPlayRepository?.get()?.deletePlaysForUser(targetUid)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        diagnosticLogger.error(DiagnosticCategory.AUTH, "QUALIFIED_PLAY_CLEANUP_FAILED_AUTH_ABSENT", throwable = e)
                        playsPurged = false
                    }

                    val result = logoutCoordinator.performAccountDeletionCleanup(key)

                    if (playsPurged && result.isFullySuccessful) {
                        maintenanceRepository.setPendingDeletion(null)
                        true
                    } else {
                        diagnosticLogger.error(DiagnosticCategory.AUTH, "STARTUP_CLEANUP_INCOMPLETE", mapOf("result" to result.toString()))
                        _startupState.value = AppStartupState.Error("Data maintenance required. Please restart the app.")
                        false
                    }
                } else {
                    // Ordinary logout / dirty logged-out / UID mismatch without pending deletion: preserve drafts
                    val result = logoutCoordinator.performFullCleanup(key)
                    if (result.isFullySuccessful) {
                        true
                    } else {
                        diagnosticLogger.error(DiagnosticCategory.AUTH, "STARTUP_CLEANUP_INCOMPLETE", mapOf("result" to result.toString()))
                        _startupState.value = AppStartupState.Error("Data maintenance required. Please restart the app.")
                        false
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.AUTH, "STARTUP_CLEANUP_FAILED", throwable = e)
                _startupState.value = AppStartupState.Error("Security boundary violation. Please contact support.")
                false
            } finally {
                _isCleaning.value = false
            }
            }
        }
        return true
    }

    private fun mapIdToRoute(id: String): Any? {
        return when (id) {
            ID_HOME -> Home
            ID_LOGIN -> Login
            ID_ONBOARDING -> Onboarding
            ID_IDENTITY_REVEAL -> IdentityReveal
            ID_MNEMONIC_REVEAL -> MnemonicReveal()
            else -> null
        }
    }

    private fun mapRouteToId(route: Any): String? {
        return when (route) {
            Home -> ID_HOME
            Login -> ID_LOGIN
            Onboarding -> ID_ONBOARDING
            IdentityReveal -> ID_IDENTITY_REVEAL
            is MnemonicReveal -> ID_MNEMONIC_REVEAL
            else -> null
        }
    }

    fun retryStartup() {
        diagnosticLogger.info(DiagnosticCategory.STARTUP, "STARTUP_RETRY_TRIGGERED")
        _startupState.value = AppStartupState.Initializing
        executeStartupJob?.cancel()
        startupCoordinator.reset()
        if (authRepository.sessionState.value is SessionState.Unavailable) {
            authRepository.resetSessionVerification()
        }
        executeStartup()
    }

    private fun executeStartup() {
        executeStartupJob?.cancel()
        executeStartupJob = viewModelScope.launch {
            try {
                // BLOCKER FIX: Proactively detect and clear stale local state or interrupted deletions
                // before any system initialization occurs. This ensures no data leakage to new accounts.
                if (!checkLocalAccountBoundary()) {
                    return@launch // Abort on critical cleanup failure
                }

                // BLOCKER FIX: Wait for any cross-account cleanup to finish before initializing the new session.
                // This ensures User B never sees User A's cached DataStore/Room identity.
                isCleaning.first { !it }

                // --- RESCUE MODE HARDENING ---
                // We check for Rescue Mode AFTER the account boundary is verified.
                // This ensures that even in Rescue Mode, we don't expose stale user data.
                if (startupCoordinator.isRescueModeActive) {
                    diagnosticLogger.warn(DiagnosticCategory.STARTUP, "STARTUP_RESCUE_MODE_DETECTED")
                    _startupState.value = AppStartupState.Rescue
                    return@launch
                }

                startupCoordinator.start()
                
                // BLOCKING: Wait for Core/Security readiness (including App Check)
                startupCoordinator.awaitComponent(StartupComponent.CORE)

                // WAIT FOR Preload Result
                val result = startupCoordinator.preloadResult.first { it != null }
                if (result is PreloadResult.RecoveryRequired) {
                    _startupState.value = AppStartupState.Recovery
                    return@launch
                }
                if (result is PreloadResult.UnwrappedDatabaseRestored) {
                    _startupState.value = AppStartupState.UnwrappedDatabase
                    return@launch
                }

                // BLOCKING: Wait for Database/Encryption readiness (off main thread)
                startupCoordinator.awaitComponent(StartupComponent.DATABASE)
                
                // Only proceed if no terminal error occurred
                if (_startupState.value !is AppStartupState.Error) {
                    determineInitialRoute()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.STARTUP, "STARTUP_CRITICAL_FAILURE", throwable = e)
                _startupState.value = AppStartupState.Error("An unexpected error occurred during startup.")
                startupCoordinator.completeAll()
            }
        }
    }

    private suspend fun isAppCheckOrDegradedClaimError(err: Throwable): Boolean {
        val rootCause = getRootCause(err)
        val msg = rootCause.message.orEmpty()
        val errStr = err.message.orEmpty()
        val combinedMsg = "$msg $errStr"

        // Pending-deletion or deleted-account rejections must never enter degraded Home mode.
        if (combinedMsg.contains("deletion in progress", ignoreCase = true) ||
            combinedMsg.contains("User account deleted", ignoreCase = true)
        ) {
            return false
        }

        if (rootCause is FirebaseFirestoreException && rootCause.code == FirebaseFirestoreException.Code.PERMISSION_DENIED) {
            return true
        }

        if (rootCause is FirebaseFunctionsException) {
            val codeName = rootCause.code.name
            if (codeName == "PERMISSION_DENIED" ||
                codeName == "UNAUTHENTICATED" ||
                codeName == "RESOURCE_EXHAUSTED" ||
                codeName == "UNAVAILABLE"
            ) {
                return true
            }
        }

        if (combinedMsg.contains("403") ||
            combinedMsg.contains("429") ||
            combinedMsg.contains("Too many attempts", ignoreCase = true) ||
            combinedMsg.contains("AppCheck", ignoreCase = true) ||
            combinedMsg.contains("App Check", ignoreCase = true) ||
            combinedMsg.contains("app check", ignoreCase = true) ||
            combinedMsg.contains("RESOURCE_EXHAUSTED", ignoreCase = true) ||
            combinedMsg.contains("UNAUTHENTICATED", ignoreCase = true) ||
            combinedMsg.contains("PERMISSION_DENIED", ignoreCase = true) ||
            combinedMsg.contains("verification", ignoreCase = true) ||
            combinedMsg.contains("timed out", ignoreCase = true) ||
            combinedMsg.contains("unavailable", ignoreCase = true)
        ) {
            return true
        }

        val tracker = appCheckStateTracker?.get() ?: return false
        val healthResult = try {
            tracker.probeHealth()
        } catch (e: Exception) {
            AppCheckHealthResult.Unavailable(e)
        }

        return healthResult !is AppCheckHealthResult.Healthy
    }

    private fun isExplicitSessionRevocation(err: Throwable): Boolean {
        if (err is FirebaseAuthInvalidUserException ||
            err is AppError.ReauthenticationRequired ||
            err is AppError.Unauthenticated
        ) {
            return true
        }
        val rootCause = getRootCause(err)
        if (rootCause is FirebaseAuthInvalidUserException ||
            rootCause is AppError.ReauthenticationRequired ||
            rootCause is AppError.Unauthenticated
        ) {
            return true
        }
        val msg = "${rootCause.message} ${err.message}"
        return msg.contains("terminated", ignoreCase = true) ||
               msg.contains("Session revoked", ignoreCase = true) ||
               msg.contains("user-not-found", ignoreCase = true) ||
               msg.contains("user-disabled", ignoreCase = true)
    }

    private fun getRootCause(throwable: Throwable): Throwable {
        var cause: Throwable = throwable
        if (cause is AppError.Unknown) {
            cause = cause.original
        }
        val visited = HashSet<Throwable>()
        var depth = 0
        while (depth < 16 && visited.add(cause)) {
            val next = cause.cause ?: break
            if (next === cause) break
            cause = next
            depth++
        }
        return cause
    }

    private suspend fun determineInitialRoute() {
        // TERMINAL GUARD: If a timeout or other terminal failure occurred while we were waiting
        // for database readiness, abort determination to prevent UI flickering or invalid states.
        if (startupCoordinator.terminalError.value != null) {
            diagnosticLogger.warn(DiagnosticCategory.STARTUP, "STARTUP_DETERMINATION_ABORTED_ERROR")
            return
        }

        val destination = getInitialDestinationUseCase()
        diagnosticLogger.info(DiagnosticCategory.STARTUP, "STARTUP_DESTINATION_RESOLVED", mapOf("destination" to destination.name))

        val baseDestination: Any = when (destination) {
            InitialDestination.ONBOARDING -> Onboarding
            InitialDestination.UNAUTHENTICATED -> Login
            InitialDestination.AUTHENTICATED -> {
                _startupState.value = AppStartupState.Registering

                val deviceName = Build.MODEL ?: "Android Device"
                val gateResult = authRepository.resolveSessionGate(deviceName)
                diagnosticLogger.info(DiagnosticCategory.AUTH, "SESSION_GATE_RESOLVED", mapOf("result" to gateResult.javaClass.simpleName))

                when (gateResult) {
                    is SessionGateResult.Approved -> {
                        val profileResult = registrationCoordinator.ensureProfileExists()
                        val currentUid = authRepository.currentUserId
                        val isOnboardingComplete = if (currentUid.isNotEmpty() && onboardingManager != null) {
                            onboardingManager.isMnemonicSaved(currentUid).first()
                        } else {
                            true
                        }

                        val targetDestination = when (profileResult) {
                            RegistrationResult.SuccessExistingUser -> {
                                if (isOnboardingComplete) Home else MnemonicReveal()
                            }
                            RegistrationResult.SuccessNewUser -> IdentityReveal
                            is RegistrationResult.Failure -> {
                                diagnosticLogger.error(DiagnosticCategory.STARTUP, "STARTUP_REGISTRATION_FAILED", throwable = profileResult.exception)

                                if (isExplicitSessionRevocation(profileResult.exception)) {
                                    diagnosticLogger.warn(DiagnosticCategory.STARTUP, "STARTUP_SESSION_INVALID_RECOVERING")
                                    try {
                                        _isCleaning.value = true
                                        val key = CleanupEventKey(
                                            targetUid = authRepository.currentUserId,
                                            sessionInstanceId = sessionManager.localSessionId.first() ?: "UNKNOWN"
                                        )
                                        logoutCoordinator.performRecoverableErrorCleanup(key)
                                    } catch (cleanupErr: Exception) {
                                        diagnosticLogger.error(DiagnosticCategory.STARTUP, "STARTUP_SESSION_CLEANUP_FAILED", throwable = cleanupErr)
                                    } finally {
                                        _isCleaning.value = false
                                    }
                                    Login
                                } else {
                                    // DEGRADED AUTHENTICATED STATE:
                                    // Remote profile verification failed (e.g. PERMISSION_DENIED due to App Check failure/unavailability or network issue),
                                    // but the local FirebaseAuth session is valid and not revoked/terminated.
                                    // Do NOT block the authenticated user with a global terminal StartupErrorScreen ("The path is blocked").
                                    // Proceed to Home (the authenticated UI) in degraded mode.
                                    diagnosticLogger.warn(
                                        DiagnosticCategory.STARTUP,
                                        "STARTUP_PROFILE_VERIFICATION_DEGRADED",
                                        mapOf("reason" to (profileResult.exception.message ?: "Unknown remote failure"))
                                    )
                                    Home
                                }
                            }
                        }

                        if (targetDestination != Login) {
                            val promptUid = authRepository.currentUser.value?.uid ?: authRepository.currentUserId
                            if (promptUid.isNotBlank()) {
                                viewModelScope.launch {
                                    try {
                                        promptSyncRepository?.get()?.ensureHydrated(promptUid)
                                    } catch (_: Exception) {}
                                    try {
                                        promptSyncRepository?.get()?.schedulePromptSync(promptUid)
                                    } catch (_: Exception) {}
                                }
                            }
                        }
                        targetDestination
                    }
                    is SessionGateResult.Conflict -> {
                        _startupState.value = AppStartupState.SessionConflict(gateResult.activeDeviceName)
                        startupCoordinator.completeAll()
                        return
                    }
                    is SessionGateResult.Failure -> {
                        val err = gateResult.error
                        if (isExplicitSessionRevocation(err)) {
                            diagnosticLogger.warn(DiagnosticCategory.AUTH, "STARTUP_SESSION_REVOKED", throwable = err)
                            _isCleaning.value = true
                            try {
                                val key = CleanupEventKey(
                                    targetUid = authRepository.currentUserId,
                                    sessionInstanceId = sessionManager.localSessionId.first() ?: "UNKNOWN"
                                )
                                logoutCoordinator.performRecoverableErrorCleanup(key)
                            } catch (cleanupErr: Exception) {
                                diagnosticLogger.error(DiagnosticCategory.STARTUP, "STARTUP_SESSION_CLEANUP_FAILED", throwable = cleanupErr)
                            } finally {
                                _isCleaning.value = false
                            }
                            Login
                        } else if (isAppCheckOrDegradedClaimError(err)) {
                            diagnosticLogger.warn(DiagnosticCategory.AUTH, "STARTUP_SESSION_GATE_DEGRADED", throwable = err)
                            Home
                        } else {
                            _startupState.value = AppStartupState.Error(err.message ?: "Failed to resolve session gate.")
                            startupCoordinator.completeAll()
                            return
                        }
                    }
                }
            }
        }

        // Integration of Deep Link Intent into the first Ready state
        val lastRouteIndex = pendingStartupEvents.indexOfLast { it is Route && it !is InstantRecord }
        val candidateRoute = if (lastRouteIndex != -1 && destination == InitialDestination.AUTHENTICATED) {
            pendingStartupEvents[lastRouteIndex] as Route
        } else null

        val finalDestination = if (candidateRoute != null) {
            if (candidateRoute is PublishingStudio) {
                if (isValidReviewDraft(candidateRoute.draftId)) {
                    pendingStartupEvents.removeAt(lastRouteIndex)
                    candidateRoute
                } else {
                    diagnosticLogger.warn(DiagnosticCategory.NAV, "COLD_START_REVIEW_RESTORATION_REJECTED", mapOf("draftId" to candidateRoute.draftId))
                    pendingStartupEvents.removeAt(lastRouteIndex)
                    baseDestination
                }
            } else {
                pendingStartupEvents.removeAt(lastRouteIndex)
                candidateRoute
            }
        } else {
            baseDestination
        }

        updateStartupState(AppStartupState.Ready(
            startDestination = finalDestination, 
            startupAction = null,
            securityStatus = startupCoordinator.securityStatus.value
        ))
        markAuthReady()

        if (pendingStartupEvents.isNotEmpty()) {
            startDeferredNavigationObserver()
        }
    }

    private suspend fun isValidReviewDraft(draftId: String): Boolean {
        val repository = draftRepository?.get() ?: return false
        val currentUid = authRepository.currentUserId
        if (currentUid.isBlank()) return false
        val draft = repository.getDraft(draftId).getOrNull() ?: return false
        if (draft.userId != currentUid) return false
        return draft.lifecycle == ArtifactLifecycle.REVIEW_REQUIRED ||
               draft.lifecycle == ArtifactLifecycle.METADATA_REQUIRED ||
               draft.lifecycle == ArtifactLifecycle.READY_TO_PUBLISH
    }

    private var pendingTransferCorrelationId: String? = null

    fun transferActiveSession() {
        viewModelScope.launch {
            diagnosticLogger.info(DiagnosticCategory.AUTH, "USER_INITIATED_SESSION_TRANSFER")
            val deviceName = Build.MODEL ?: "Android Device"
            val correlationId = pendingTransferCorrelationId ?: UUID.randomUUID().toString().also {
                pendingTransferCorrelationId = it
            }
            val result = authRepository.transferActiveSession(deviceName, correlationId)
            if (result.isSuccess) {
                pendingTransferCorrelationId = null
                determineInitialRoute()
            } else {
                val err = result.exceptionOrNull()
                diagnosticLogger.error(DiagnosticCategory.AUTH, "SESSION_TRANSFER_FAILED", throwable = err)
                _startupState.value = AppStartupState.Error(err?.message ?: "Session transfer failed. Please try again.")
            }
        }
    }

    fun signOut() {
        viewModelScope.launch {
            pendingTransferCorrelationId = null
            _isCleaning.value = true
            try {
                val key = CleanupEventKey(
                    targetUid = authRepository.currentUserId,
                    sessionInstanceId = sessionManager.localSessionId.first() ?: "UNKNOWN"
                )
                logoutCoordinator.executeLogout(key)
            } finally {
                val navTime = System.currentTimeMillis()
                diagnosticLogger.info(
                    DiagnosticCategory.AUTH,
                    "LOGOUT_LOGIN_NAVIGATION_COMPLETED",
                    mapOf("timestamp" to navTime)
                )
                _isCleaning.value = false
                _startupState.value = AppStartupState.Ready(
                    startDestination = Login,
                    securityStatus = startupCoordinator.securityStatus.value
                )
            }
        }
    }

    fun completeDeletionRecovery(context: Context, serverClientId: String) {
        if (_deletionRecoveryState.value.isLoading) return

        viewModelScope.launch {
            _deletionRecoveryState.value = DeletionRecoveryUiState(isLoading = true, errorMessage = null)

            // Step 1: Verify current authenticated UID matches pending deletion UID
            val currentUid = authRepository.currentUserId
            val pendingUid = maintenanceRepository.getPendingDeletionUid()
            if (currentUid.isEmpty() || pendingUid == null || currentUid != pendingUid) {
                diagnosticLogger.error(
                    DiagnosticCategory.AUTH,
                    "DELETION_RECOVERY_UID_MISMATCH",
                    mapOf("currentUid" to currentUid, "pendingUid" to (pendingUid ?: "null"))
                )
                _deletionRecoveryState.value = DeletionRecoveryUiState(
                    isLoading = false,
                    errorMessage = "Account identity mismatch. Recovery cannot proceed."
                )
                return@launch
            }

            // Step 2: Confirm existing PENDING_DELETION tombstone is present and belongs to UID
            val settingsRepo = settingsRepository?.get()
            if (settingsRepo != null) {
                val tombstoneResult = settingsRepo.verifyDeletionTombstone(currentUid)
                if (tombstoneResult.isFailure) {
                    val err = tombstoneResult.exceptionOrNull()
                    if (err is com.saurabh.artifact.repository.TombstoneMissingException) {
                        diagnosticLogger.warn(DiagnosticCategory.AUTH, "DELETION_RECOVERY_TOMBSTONE_MISSING_PROCEEDING")
                        // Allow recovery execution when tombstone is absent (Interruption State 1)
                    } else {
                        diagnosticLogger.error(DiagnosticCategory.AUTH, "DELETION_RECOVERY_TOMBSTONE_INVALID", throwable = err)
                        val message = when (err) {
                            is IllegalStateException -> err.message ?: "Account deletion tombstone is missing or invalid."
                            is java.io.IOException -> "Network unavailable. Please check your connection and try again."
                            else -> err?.message ?: "Failed to verify account status. Please try again."
                        }
                        _deletionRecoveryState.value = DeletionRecoveryUiState(
                            isLoading = false,
                            errorMessage = message
                        )
                        return@launch
                    }
                }
            }

            // Step 3: Obtain fresh Google credentials using existing Credential Manager integration
            val helper = credentialHelper
            if (helper == null) {
                _deletionRecoveryState.value = DeletionRecoveryUiState(
                    isLoading = false,
                    errorMessage = "Credential service unavailable. Please restart the app."
                )
                return@launch
            }

            val credentialResult = helper.getGoogleCredential(
                context = context,
                serverClientId = serverClientId,
                filterByAuthorizedAccounts = false
            )

            val idToken = when (credentialResult) {
                is com.saurabh.artifact.auth.CredentialResult.Success -> credentialResult.idToken
                is com.saurabh.artifact.auth.CredentialResult.Canceled -> {
                    diagnosticLogger.info(DiagnosticCategory.AUTH, "DELETION_RECOVERY_CREDENTIAL_CANCELED")
                    _deletionRecoveryState.value = DeletionRecoveryUiState(
                        isLoading = false,
                        errorMessage = "Reauthentication was canceled. Tap 'Complete Deletion' to try again."
                    )
                    return@launch
                }
                is com.saurabh.artifact.auth.CredentialResult.Failure -> {
                    diagnosticLogger.error(
                        DiagnosticCategory.AUTH,
                        "DELETION_RECOVERY_CREDENTIAL_FAILED",
                        mapOf("message" to credentialResult.message.asString(context)),
                        credentialResult.throwable
                    )
                    val isNetwork = credentialResult.throwable is java.io.IOException ||
                        credentialResult.throwable?.message?.contains("network", ignoreCase = true) == true
                    val message = if (isNetwork) {
                        "Network unavailable. Please check your connection and try again."
                    } else {
                        credentialResult.message.asString(context)
                    }
                    _deletionRecoveryState.value = DeletionRecoveryUiState(
                        isLoading = false,
                        errorMessage = message
                    )
                    return@launch
                }
            }

            // Step 4-9: Reauthenticate and complete deletion sequence
            completeDeletionRecoveryWithToken(idToken)
        }
    }

    suspend fun completeDeletionRecoveryWithToken(idToken: String) {
        _deletionRecoveryState.value = _deletionRecoveryState.value.copy(isLoading = true, errorMessage = null)
        val settingsRepo = settingsRepository?.get()
        if (settingsRepo == null) {
            _deletionRecoveryState.value = DeletionRecoveryUiState(
                isLoading = false,
                errorMessage = "Settings service unavailable. Please restart the app."
            )
            return
        }

        val result = settingsRepo.recoverAccountDeletion(idToken)
        if (result.isSuccess) {
            diagnosticLogger.info(DiagnosticCategory.AUTH, "DELETION_RECOVERY_COMPLETED")
            _deletionRecoveryState.value = DeletionRecoveryUiState(isLoading = false, errorMessage = null)
            _startupState.value = AppStartupState.Ready(
                startDestination = Login,
                securityStatus = startupCoordinator.securityStatus.value
            )
        } else {
            val err = result.exceptionOrNull()
            diagnosticLogger.error(DiagnosticCategory.AUTH, "DELETION_RECOVERY_FAILED", throwable = err)
            val message = when (err) {
                is AppError.ReauthenticationRequired -> "Recent login required. Please reauthenticate again."
                is java.io.IOException -> "Network error during account deletion. Please try again."
                else -> err?.message ?: "Account deletion failed. Please try again."
            }
            _deletionRecoveryState.value = DeletionRecoveryUiState(
                isLoading = false,
                errorMessage = message
            )
        }
    }

    private fun updateStartupState(state: AppStartupState.Ready) {
        // TERMINAL GUARD: Ensure we don't transition to Ready if a terminal error was just emitted.
        if (startupCoordinator.terminalError.value != null) return

        _startupState.value = state
        
        // Persist for Process Death Recovery
        val destination = state.startDestination
        val destinationId = mapRouteToId(destination)
        val currentUid = authRepository.currentUser.value?.uid

        if (destinationId != null && currentUid != null) {
            savedStateHandle[KEY_STARTUP_COMPLETED] = true
            savedStateHandle[KEY_RESOLVED_DESTINATION_ID] = destinationId
            savedStateHandle[KEY_RESOLVED_UID] = currentUid
        }
    }

    private fun markAuthReady() {
        startupCoordinator.emitReadiness(StartupComponent.AUTH)
        StartupMetrics.onAuthReady()
        viewModelScope.launch {
            val uid = authRepository.currentUserId
            if (uid.isBlank()) return@launch

            val sessionId = try {
                sessionManager.localSessionId.first() ?: "DEFAULT_SESSION"
            } catch (_: Exception) {
                "DEFAULT_SESSION"
            }
            val sessionKey = "$uid:$sessionId"

            syncMutex.withLock {
                if (remoteSyncJob?.isActive == true && activeSyncSessionKey == sessionKey) {
                    return@withLock
                }

                remoteSyncJob?.cancel()
                activeSyncSessionKey = sessionKey

                remoteSyncJob = viewModelScope.launch {
                    val currentUid = authRepository.currentUserId
                    if (currentUid.isBlank()) return@launch

                    launch { visibilityFilter.syncIgnoredUsersFromRemote(currentUid, this).collect() }
                    launch { visibilityFilter.syncReportsFromRemote(currentUid, this).collect() }
                }
            }

            // Drain pending interaction queue on authenticated startup (outside remoteSyncJob)
            context?.let { ctx ->
                InteractionSyncWorker.enqueue(ctx)
                QualifiedPlaySyncWorker.enqueue(ctx)
            }
        }
    }

    fun onLaunchIntent(intent: android.content.Intent?) {
        val event = parseIntent(intent) ?: return
        
        // IGNORE GUARD: Block navigation from ignored actors
        val actorId = when (event) {
            is Profile -> (event.userId ?: event.personaId)
            is IncomingArtifact -> event.actorId
            else -> null
        }
        
        if (actorId != null && ignoredUsers.value.contains(actorId)) {
            diagnosticLogger.warn(DiagnosticCategory.AUTH, "NAVIGATION_REJECTED_IGNORED_ACTOR", mapOf("actorId" to actorId))
            return
        }

        val currentState = _startupState.value
        if (currentState is AppStartupState.Ready && authRepository.currentUser.value != null) {
            // Warm Start: Application is already ready, deliver via standard channel
            if (event is PublishingStudio) {
                viewModelScope.launch {
                    if (isValidReviewDraft(event.draftId)) {
                        diagnosticLogger.info(DiagnosticCategory.NAV, "WARM_START_REVIEW_RESTORATION_DELIVERED", mapOf("draftId" to event.draftId))
                        emitNavigationEvent(event)
                    } else {
                        diagnosticLogger.warn(DiagnosticCategory.NAV, "WARM_START_REVIEW_RESTORATION_REJECTED", mapOf("draftId" to event.draftId))
                    }
                }
                return
            }
            diagnosticLogger.info(DiagnosticCategory.NAV, "WARM_START_INTENT_DELIVERY", mapOf("event" to event.javaClass.simpleName))
            emitNavigationEvent(event)
        } else {
            // Cold Start / Initializing: Buffer for determineInitialRoute()
            diagnosticLogger.info(DiagnosticCategory.NAV, "COLD_START_INTENT_BUFFERED", mapOf("event" to event.javaClass.simpleName))
            
            if (event is Route) {
                pendingStartupEvents.removeAll { it is Route }
            }

            // BOUNDED FIFO QUEUE: Ensure no data loss while maintaining memory safety
            if (pendingStartupEvents.size >= MAX_PENDING_EVENTS) {
                pendingStartupEvents.removeAt(0)
                diagnosticLogger.warn(DiagnosticCategory.NAV, "PENDING_EVENTS_QUEUE_OVERFLOW")
            }
            pendingStartupEvents.add(event)
            
            // Persist queue for state restoration
            savePendingEventsToSavedState()
            
            // If already Ready (but maybe not authenticated or just entered Ready), the observer will pick it up
            startDeferredNavigationObserver()
        }
    }

    private fun isRecordingActive(): Boolean {
        val status = RecordingService.recordingState.value.status
        return status == RecordingStatus.RECORDING ||
               status == RecordingStatus.PAUSED ||
               status == RecordingStatus.PREPARING ||
               status == RecordingStatus.COUNTDOWN
    }

    private fun startDeferredNavigationObserver() {
        val job = deferredNavigationJob
        if (job != null && job.isActive) return
        
        deferredNavigationJob = viewModelScope.launch {
            // 1. Wait until App is Ready AND Authenticated (Home/IdentityReveal)
            // This implicitly waits for profile validation/repair performed in determineInitialRoute()
            _startupState.first { state ->
                state is AppStartupState.Ready && 
                state.startDestination !is Login && 
                state.startDestination !is Onboarding
            }

            // 2. Deliver all queued events exactly once
            val eventsToDeliver = ArrayList(pendingStartupEvents)
            pendingStartupEvents.clear()
            savedStateHandle.remove<List<String>>(KEY_PENDING_EVENTS_QUEUE)

            eventsToDeliver.forEach { event ->
                // IGNORE GUARD: Re-verify against latest ignored list
                val actorId = when (event) {
                    is Profile -> (event.userId ?: event.personaId)
                    is IncomingArtifact -> event.actorId
                    else -> null
                }

                if (actorId != null && ignoredUsers.value.contains(actorId)) {
                    diagnosticLogger.warn(DiagnosticCategory.AUTH, "STARTUP_NAVIGATION_REJECTED_IGNORED_ACTOR", mapOf("actorId" to actorId))
                    return@forEach
                }

                if (event is InstantRecord && !isRecordingActive()) {
                    diagnosticLogger.warn(
                        DiagnosticCategory.RECORDING,
                        "DEFERRED_INSTANT_RECORD_REJECTED_INACTIVE",
                        mapOf("status" to RecordingService.recordingState.value.status.name)
                    )
                    return@forEach
                }

                if (event is IncomingArtifact && event.source == PlaybackSource.NOTIFICATION) {
                    val currentUid = authRepository.currentUserId
                    // RECIPIENT HARDENING: Fail closed if recipientId is missing or mismatched
                    // Backend contract (functions/src/index.ts) guarantees recipientId for new notifications.
                    if (event.recipientId == null || event.recipientId != currentUid) {
                        diagnosticLogger.error(
                            DiagnosticCategory.AUTH, 
                            "NOTIFICATION_REJECTED_INVALID_RECIPIENT", 
                            mapOf("recipientId" to (event.recipientId ?: "null"), "currentUserId" to currentUid)
                        )
                        return@forEach
                    }
                }

                if (event is PublishingStudio) {
                    if (!isValidReviewDraft(event.draftId)) {
                        diagnosticLogger.warn(DiagnosticCategory.NAV, "DEFERRED_REVIEW_RESTORATION_REJECTED", mapOf("draftId" to event.draftId))
                        return@forEach
                    }
                }

                diagnosticLogger.info(DiagnosticCategory.NAV, "DEEP_LINK_DELIVERED", mapOf("event" to event.javaClass.simpleName))
                emitNavigationEvent(event)
            }
        }
    }

    private fun parseIntent(intent: android.content.Intent?): Any? {
        if (intent == null) return null

        // 1. Handle Review Draft Restoration from Media Notification
        if (intent.getBooleanExtra(PlaybackService.EXTRA_RESTORE_REVIEW_DRAFT, false)) {
            val draftId = intent.getStringExtra(PlaybackService.EXTRA_REVIEW_DRAFT_ID)
            if (!draftId.isNullOrBlank()) {
                return PublishingStudio(draftId)
            } else {
                diagnosticLogger.warn(DiagnosticCategory.NAV, "REVIEW_RESTORATION_INTENT_REJECTED_MALFORMED")
                return null
            }
        }

        // 2. Handle Recording Shortcut
        if (intent.getBooleanExtra("navigate_to_recording", false)) {
            return InstantRecord()
        }

        // 2. Resolve Navigation Target from Notification Extras (Higher precedence)
        val type = intent.getStringExtra("notificationType")
        val artifactId = intent.getStringExtra("artifactId")
        val userId = intent.getStringExtra("userId")
        val recipientId = intent.getStringExtra("recipientId")

        if (type == "FOLLOW" && !userId.isNullOrBlank()) {
            return Profile(personaId = userId)
        }

        if (!artifactId.isNullOrBlank()) {
            return IncomingArtifact(
                artifactId = artifactId, 
                source = PlaybackSource.NOTIFICATION,
                recipientId = recipientId,
                actorId = userId // userId in FCM payload is the actorId
            )
        }

        // 3. Handle Action View (App Links / URIs)
        if (intent.action == android.content.Intent.ACTION_VIEW) {
            val data: android.net.Uri? = intent.data
            if (data != null && (data.scheme == "http" || data.scheme == "https")) {
                // Canonical Pattern: /a/{artifactId}
                val pathSegments = data.pathSegments
                if (pathSegments.size >= 2 && pathSegments[0] == "a") {
                    val artifactId = pathSegments[1]
                    if (artifactId.isNotBlank()) {
                        return IncomingArtifact(artifactId, PlaybackSource.DEEP_LINK)
                    }
                }
            }
        }

        return null
    }

    private fun emitNavigationEvent(event: Any) {
        if (authRepository.currentUser.value == null) {
            diagnosticLogger.warn(DiagnosticCategory.AUTH, "NAVIGATION_EVENT_REJECTED_UNAUTHENTICATED")
            return
        }

        if (event is InstantRecord) {
            if (!isRecordingActive()) {
                diagnosticLogger.warn(
                    DiagnosticCategory.RECORDING,
                    "INSTANT_RECORD_NAVIGATION_REJECTED_INACTIVE",
                    mapOf("status" to RecordingService.recordingState.value.status.name)
                )
                return
            }
            val currentState = _startupState.value
            if (currentState is AppStartupState.Ready && 
                (currentState.startDestination is Onboarding || currentState.startDestination is Login)) {
                diagnosticLogger.warn(DiagnosticCategory.NAV, "INSTANT_RECORD_REJECTED_ONBOARDING_OR_LOGIN")
                return
            }
        }

        if (event is IncomingArtifact && event.source == PlaybackSource.NOTIFICATION) {
            val currentUid = authRepository.currentUserId
            // RECIPIENT HARDENING: Fail closed if recipientId is missing or mismatched (Warm Start)
            if (event.recipientId == null || event.recipientId != currentUid) {
                diagnosticLogger.error(
                    DiagnosticCategory.AUTH, 
                    "NOTIFICATION_REJECTED_INVALID_RECIPIENT_WARM", 
                    mapOf("recipientId" to (event.recipientId ?: "null"), "currentUserId" to currentUid)
                )
                return
            }
        }
        
        viewModelScope.launch {
            _navigationEvent.send(event)
        }
    }

    private fun savePendingEventsToSavedState() {
        val strings = pendingStartupEvents.mapNotNull { event ->
            try {
                when (event) {
                    is IncomingArtifact -> "PLAY:" + Json.encodeToString(event)
                    is Route -> "NAV:" + Json.encodeToString<Route>(event)
                    else -> null
                }
            } catch (_: Exception) { null }
        }
        savedStateHandle[KEY_PENDING_EVENTS_QUEUE] = ArrayList(strings)
    }

    private fun restorePendingEventsFromSavedState() {
        savedStateHandle.get<List<String>>(KEY_PENDING_EVENTS_QUEUE)?.forEach { encoded ->
            try {
                val event = when {
                    encoded.startsWith("PLAY:") -> Json.decodeFromString<IncomingArtifact>(encoded.substring(5))
                    encoded.startsWith("NAV:") -> Json.decodeFromString<Route>(encoded.substring(4))
                    else -> null
                }
                event?.let { pendingStartupEvents.add(it) }
            } catch (_: Exception) {}
        }
        if (pendingStartupEvents.isNotEmpty()) {
            diagnosticLogger.info(DiagnosticCategory.STARTUP, "STARTUP_EVENTS_RESTORED", mapOf("count" to pendingStartupEvents.size))
        }
    }

    fun showReportSheet(artifactId: String) {
        _reportingArtifactId.value = artifactId
    }

    fun dismissReportSheet() {
        _reportingArtifactId.value = null
    }

    /**
     * Updates whether the currently visible route is considered sensitive.
     * Sensitive screens automatically trigger FLAG_SECURE regardless of global stealth mode.
     */
    fun updateSecurityStatus(route: String?) {
        diagnosticLogger.debug(DiagnosticCategory.NAV, "SCREEN_ENTERED", mapOf("route" to (route ?: "null")))
        val sensitiveRoutes = listOf(
            "com.saurabh.artifact.navigation.Settings",
            "com.saurabh.artifact.navigation.DraftList",
            "com.saurabh.artifact.navigation.DraftEdit",
            "com.saurabh.artifact.navigation.PublishPreparation",
            "com.saurabh.artifact.navigation.InstantRecord",
            "com.saurabh.artifact.navigation.IdentitySelection",
            "com.saurabh.artifact.navigation.Moderation",
            "com.saurabh.artifact.navigation.DebugMenu"
        )
        // Check if current route matches any sensitive route identifiers
        _isCurrentScreenSensitive.value = route != null && sensitiveRoutes.any { route.contains(it) }
    }
}
