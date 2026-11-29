# Stage 8F Implementation Plan — SEC-03-B Final Concurrency, Inventory, and Passphrase Ownership Reconciliation

Comprehensive architectural implementation plan for Stage 8F, incorporating atomic SessionScopeManager collector registration/shutdown coordination, reconciled production source file inventory (41 direct DAO callers across 5 categories + 3 structural infrastructure files), explicit passphrase ByteArray ownership contracts for SafeSupportOpenHelper, and deterministic unit/integration test specifications.

---

## 1. Executive Summary & Core Architectural Guarantees

Stage 8F establishes strict security, coroutine concurrency, and lifecycle guarantees across the local SQLite database layer, coroutine scopes, and authentication session boundaries.

> [!IMPORTANT]
> **Key Architectural Mandates in Stage 8F:**
> 1. **Inherited-Ticket Non-Fallback:** An inherited `DatabaseAdmissionElement` that fails validation is **never** converted into a new top-level admission. If an inherited element is present but invalid, `withAccess` rejects immediately with `DatabaseLockedException`, preventing detached coroutines from executing as newly admitted top-level operations.
> 2. **Atomic Session Collector Coordination:** `SessionScopeManager` enforces an atomic state machine (`ACTIVE`, `SHUTTING_DOWN`, `CLOSED`). Collector registration is permitted ONLY while state is `ACTIVE`. Initiating shutdown atomically closes registration; any registration racing with shutdown is either included in the teardown snapshot or rejected and cancelled immediately. `LogoutCoordinator` Phase 2 joins ALL registered collectors before clearing the registry and before database closure (`AppDatabase.close()`).
> 3. **Reconciled Production Source Inventory (41 Direct DAO Callers):** Resolves prior listing discrepancies. Formally categorizes all **41 direct DAO caller production source files** across 5 distinct categories (14 workers + 14 repositories + 6 audio services/session managers + 6 Category 4 data/domain/paging/security/util callers + 1 UI caller), with 3 structural infrastructure files (`DatabaseModule.kt`, `LogoutCoordinator.kt`, `AppDatabase.kt`) separately identified.
> 4. **Passphrase ByteArray Ownership & Key Protection:** Specifies the explicit ownership contract for `passphraseProvider()`: it returns a fresh, caller-owned `ByteArray` copy. `SafeSupportOpenHelper` uses this returned array directly as its defensive copy (avoiding a second heap allocation) and zero-fills that exact array in `finally`. The manager's retained/cached passphrase is never modified by the helper.
> 5. **Deterministic Test Suite:** Provides complete unit and integration test specifications covering dual-lifecycle teardown, admission fallback prevention, open helper lifecycle/retry/ownership logic, atomic registration racing, and full 41-file inventory verification.

---

## 2. Re-Entrant Scope Admission & Non-Fallback Security Algorithm

### 2.1 The Inherited-Ticket Fallback Vulnerability

In Kotlin Coroutines, `DatabaseAdmissionElement(ticket)` is inherited across child coroutines. If a parent database operation completes (marking its `OperationRecord` as `COMPLETED` and removing it from `activeOperations`), a detached child coroutine retaining the old `DatabaseAdmissionElement` might attempt database access later.

Under prior flawed logic, if ticket validation failed, the call fell back to Branch B (the top-level admission path). If the coordinator remained `OPEN` and valid session credentials were supplied, the invalid inherited ticket was mistakenly admitted as a brand-new top-level operation. This allowed detached operations to bypass structural parent lifecycle bounds.

### 2.2 Rejection-First Admission Algorithm

To eliminate this vulnerability, `DatabaseAccessCoordinator.withAccess` strictly separates the presence of an inherited element from new top-level requests:

```
                                  [withAccess Invoked]
                                           |
                    +----------------------+----------------------+
                    |                                             |
     [DatabaseAdmissionElement Present?]             [DatabaseAdmissionElement Absent?]
                    |                                             |
            YES     v                                     NO      v
       +----------------------------+                   +----------------------------+
       | Perform Validation Checks: |                   | Branch B: Top-Level Path   |
       | 1. Operation Record Active |                   | 1. Coordinator OPEN?       |
       | 2. Session & Gen Match     |                   | 2. Session Credentials OK? |
       | 3. Parent Job Ancestry OK  |                   | 3. Register Operation      |
       +--------------+-------------+                   +--------------+-------------+
                      |                                                |
         +------------+------------+                                   |
         |                         |                                   |
    ALL PASS                 ANY FAIL                                 |
         |                         |                                   |
         v                         v                                   v
  [Execute Nested Op]  [REJECT IMMEDIATELY]                   [Execute Top-Level Op]
  (Inherit Parent Op)  (DatabaseLockedException)               (Create New Op Record)
                       *NO FALLBACK TO BRANCH B!*
```

#### Detailed Algorithm Steps:

1. **Context Ticket Lookup:**
   `val parentElement = coroutineContext[DatabaseAdmissionElement]`

2. **Branch A: Inherited Ticket Present (`parentElement != null`)**
   - Extract `ticket = parentElement.ticket`.
   - Perform the following 3 validation checks:
     - **Check 1 (Record Existence & Active Status):** Query `activeRecord = activeOperations[ticket.operationId]`. If `activeRecord == null` or `activeRecord.status.get() != OperationStatus.ACTIVE`, validation fails.
     - **Check 2 (Session & Generation Matching):** Verify `ticket.generation == currentGeneration.get()`, `ticket.sessionToken == activeSessionToken`, and `ticket.userId == activeUserId`. If mismatched, validation fails.
     - **Check 3 (Structural Job Ancestry):** Retrieve `currentJob = coroutineContext[Job]`. Verify that `activeRecord.parentJob.isActive` is `true` AND `currentJob` is a structural descendant of (or identical to) `activeRecord.parentJob`. If detached, validation fails.
   - **Enforcement Rule:**
     - **If ALL checks pass:** Allow the legitimate nested operation under the active parent operation.
     - **If ANY check fails:** **REJECT IMMEDIATELY** by throwing `DatabaseLockedException("Invalid inherited admission ticket [opId=${ticket.operationId}]; parent operation completed, revoked, or detached")`.
     - **CRITICAL:** An invalid inherited ticket MUST NEVER fall back to Branch B or be converted into a new top-level admission.

3. **Branch B: No Inherited Ticket (`parentElement == null`)**
   - **Check 1 (Shutdown State):** If coordinator state is `SHUTTING_DOWN` or `CLOSED`, reject immediately with `DatabaseLockedException("Database is shutting down; new top-level operations rejected")`.
   - **Check 2 (Active Session Verification):** Verify caller's `sessionToken == activeSessionToken` and `userId == activeUserId`.
   - **Operation Registration & Execution:**
     - Allocate `newOpId = operationIdSequence.getAndIncrement()`.
     - Obtain current coroutine's job: `val callerJob = coroutineContext[Job] ?: Job()`.
     - Create and store `OperationRecord(newOpId, currentGeneration.get(), sessionToken, userId, callerJob, AtomicReference(OperationStatus.ACTIVE))` in `activeOperations`.
     - Inject `DatabaseAdmissionElement(newTicket)` into the child coroutine context.
     - Execute the database block inside `try ... finally`, marking status as `COMPLETED` and removing `newOpId` from `activeOperations` upon exit.

---

## 3. Dual ViewModel & Session Lifecycle Architecture & Atomic Teardown Barrier

### 3.1 Problem Statement & Registration Race Elimination

Moving database-backed collectors exclusively into `SessionScopeManager.sessionScope` guarantees session cancellation, but creates a secondary defect: collectors remain active after their parent `ViewModel` is destroyed if the session continues. Conversely, keeping collectors exclusively in `viewModelScope` causes Room `InvalidationTracker` queries on a closing database if the session logs out while the ViewModel is alive.

Furthermore, a naive registry implementation introduces a shutdown race condition:
1. `LogoutCoordinator` Phase 2 snapshots `activeCollectors`.
2. A new collector registers immediately after the snapshot.
3. Logout cancels and joins only the original snapshot.
4. Logout clears the registry.
5. The newly registered collector remains active while Room closes.

### 3.2 Atomic SessionScopeManager Architecture

To eliminate this race, `SessionScopeManager` enforces an atomic state machine (`ACTIVE`, `SHUTTING_DOWN`, `CLOSED`) guarded by a internal monitor lock `stateLock`.

```kotlin
class SessionScopeManager @Inject constructor() {

    private enum class SessionState { ACTIVE, SHUTTING_DOWN, CLOSED }

    private val stateLock = Any()
    private var state = SessionState.ACTIVE
    private val activeCollectors = mutableSetOf<Job>()

    /**
     * Registers a collector job if the session is currently accepting collectors.
     * Atomically coordinates with shutdown.
     */
    fun registerCollectorJob(job: Job): DisposableHandle {
        synchronized(stateLock) {
            if (state != SessionState.ACTIVE) {
                // Shutdown in progress or session closed: reject registration and cancel job immediately
                job.cancel(CancellationException("Session is shutting down or closed"))
                return DisposableHandle { }
            }
            activeCollectors.add(job)
            return DisposableHandle {
                synchronized(stateLock) {
                    activeCollectors.remove(job)
                }
            }
        }
    }

    /**
     * Phase 2 Teardown Barrier: Atomically closes registration, cancels, and joins ALL registered collectors.
     */
    suspend fun cancelAndJoinSessionCollectors() {
        val targets: List<Job>
        synchronized(stateLock) {
            if (state == SessionState.CLOSED) return
            state = SessionState.SHUTTING_DOWN
            targets = activeCollectors.toList()
        }

        // Cancel all target jobs outside the lock to avoid holding stateLock during suspension
        targets.forEach { it.cancel() }
        // Join all target jobs to ensure coroutine completion before DB close
        targets.forEach { it.join() }

        synchronized(stateLock) {
            activeCollectors.removeAll(targets.toSet())
            state = SessionState.CLOSED
        }
    }

    /**
     * Resets the session state for a newly authenticated user session.
     * Guarantees that a new session receives a fresh registration state and inherits no old jobs.
     */
    fun resetSession() {
        synchronized(stateLock) {
            check(state == SessionState.CLOSED || activeCollectors.isEmpty()) {
                "Cannot reset active session with unjoined collectors"
            }
            activeCollectors.clear()
            state = SessionState.ACTIVE
        }
    }
}
```

#### Lock Ordering & Atomic Strategy Guarantees:

1. **Top-Level Lock Rule:** `stateLock` is strictly internal to `SessionScopeManager`.
2. **No Suspension Under Lock:** `stateLock` is never held across coroutine suspension points (`suspend` functions, `Job.join()`, etc.).
3. **Registration Racing Coordination:**
   - If `registerCollectorJob` acquires `stateLock` BEFORE shutdown transitions state to `SHUTTING_DOWN`: `job` is added to `activeCollectors` and will be included in `targets` during `cancelAndJoinSessionCollectors()`.
   - If `registerCollectorJob` acquires `stateLock` AFTER shutdown transitions state: `state != SessionState.ACTIVE`, registration is rejected, and `job.cancel()` is called immediately.
   - Result: Every registration racing with shutdown is either joined in the teardown barrier or rejected and cancelled. No collector job escapes.
4. **Registry Integrity:** `activeCollectors` is never cleared while unjoined collectors remain. Joined jobs are removed only after `join()` completes.
5. **Session Scope Isolation:** `resetSession()` provides a fresh `ACTIVE` state and empty collector set for new sessions. Old collector jobs cannot be inherited.

---

### 3.3 Dual Ownership Mechanism (`launchSessionBoundCollector`)

Every ViewModel database `Flow` collector must be launched using an explicit dual-binding coroutine extension:

```kotlin
/**
 * Launches a coroutine bound to BOTH the ViewModel scope and the active SessionScopeManager.
 * The collector coroutine is cancelled if EITHER:
 * 1. The ViewModel is cleared (viewModelScope cancelled).
 * 2. The authenticated session is terminated (session logout).
 */
fun CoroutineScope.launchSessionBoundCollector(
    sessionScopeManager: SessionScopeManager,
    block: suspend CoroutineScope.() -> Unit
): Job {
    val parentVmJob = coroutineContext[Job]
    val collectorJob = Job(parent = parentVmJob)

    val sessionRegistration = sessionScopeManager.registerCollectorJob(collectorJob)

    collectorJob.invokeOnCompletion {
        sessionRegistration.dispose()
    }

    return CoroutineScope(coroutineContext + collectorJob).launch {
        block()
    }
}
```

---

### 3.4 ViewModel Flow Collector Mapping

| ViewModel File | Observed Database Flow Source | Current Scope | Target Dual-Scope Binding | Teardown & Barrier Mechanics |
| :--- | :--- | :--- | :--- | :--- |
| [`DraftListViewModel.kt`](file:///F:/Android%20Project/01/app/src/main/java/com/saurabh/artifact/ui/drafts/list/DraftListViewModel.kt) | `draftRepository.observeActiveDraftsWithUploads()`, `draftRepository.observePublishingDraftsWithUploads()` | `viewModelScope` | `viewModelScope.launchSessionBoundCollector(sessionScopeManager)` | Cancelled on VM clear or session logout; joined in Phase 2 before DB close. |
| [`CommentViewModel.kt`](file:///F:/Android%20Project/01/app/src/main/java/com/saurabh/artifact/ui/comment/CommentViewModel.kt) | `deadLetterInteractionDao.observeDeadLettersForArtifact()`, `engagementRepository.observeEngagementEvidence()` | `viewModelScope` | `viewModelScope.launchSessionBoundCollector(sessionScopeManager)` | Cancelled on VM clear or session logout; joined in Phase 2 before DB close. |
| [`NotificationViewModel.kt`](file:///F:/Android%20Project/01/app/src/main/java/com/saurabh/artifact/ui/notifications/NotificationViewModel.kt) | `userRepository.observeIgnoredUsers()`, `userRepository.streamUserProfile()` | `viewModelScope` | `viewModelScope.launchSessionBoundCollector(sessionScopeManager)` | Cancelled on VM clear or session logout; joined in Phase 2 before DB close. |
| [`PlayerViewModel.kt`](file:///F:/Android%20Project/01/app/src/main/java/com/saurabh/artifact/ui/player/PlayerViewModel.kt) | `getPlayerContextUseCase.execute()`, `userRepository.observeCreatorProfile()` | `viewModelScope` | `viewModelScope.launchSessionBoundCollector(sessionScopeManager)` | Cancelled on VM clear or session logout; joined in Phase 2 before DB close. |
| [`ProfileViewModel.kt`](file:///F:/Android%20Project/01/app/src/main/java/com/saurabh/artifact/ui/profile/ProfileViewModel.kt) | `draftRepository.observeDrafts()` (`unfinishedDraftCount`) | `viewModelScope` | `viewModelScope.launchSessionBoundCollector(sessionScopeManager)` | Cancelled on VM clear or session logout; joined in Phase 2 before DB close. |
| [`SettingsViewModel.kt`](file:///F:/Android%20Project/01/app/src/main/java/com/saurabh/artifact/ui/settings/SettingsViewModel.kt) | `draftRepository.observeDrafts()` (`unfinishedDraftCount`) | `viewModelScope` | `viewModelScope.launchSessionBoundCollector(sessionScopeManager)` | Cancelled on VM clear or session logout; joined in Phase 2 before DB close. |
| [`ResonanceListViewModel.kt`](file:///F:/Android%20Project/01/app/src/main/java/com/saurabh/artifact/ui/profile/ResonanceListViewModel.kt) | `userRepository.observeResonatingWithIds()` | `viewModelScope` | `viewModelScope.launchSessionBoundCollector(sessionScopeManager)` | Cancelled on VM clear or session logout; joined in Phase 2 before DB close. |
| [`PublishingStudioViewModel.kt`](file:///F:/Android%20Project/01/app/src/main/java/com/saurabh/artifact/ui/publish/studio/PublishingStudioViewModel.kt) | `recordingRepository.observeDraft()`, `recordingRepository.observeRecoveryState()` | `viewModelScope` | `viewModelScope.launchSessionBoundCollector(sessionScopeManager)` | Cancelled on VM clear or session logout; joined in Phase 2 before DB close. |
| [`RecordingViewModel.kt`](file:///F:/Android%20Project/01/app/src/main/java/com/saurabh/artifact/ui/recording/RecordingViewModel.kt) | `artifactRepository.getMaxPublishedEpisodeNumber()`, `userRepository.streamUserProfile()` | `viewModelScope` | `viewModelScope.launchSessionBoundCollector(sessionScopeManager)` | Cancelled on VM clear or session logout; joined in Phase 2 before DB close. |
| [`MainViewModel.kt`](file:///F:/Android%20Project/01/app/src/main/java/com/saurabh/artifact/MainViewModel.kt) | `visibilityFilter.observeIgnoredUserIds()`, `observeStealthModeUseCase()` | `viewModelScope` | `viewModelScope.launchSessionBoundCollector(sessionScopeManager)` | Cancelled on VM clear or session logout; joined in Phase 2 before DB close. |

---

## 4. Reconciled Production Source Inventory (41 Direct DAO Callers)

### 4.1 Definitive Arithmetic and Category Summary

The production source codebase contains **41 direct DAO caller files** categorized across 5 functional areas, plus **3 structural infrastructure files**:

$$\text{Total Direct DAO Callers} = 14 \text{ Workers} + 14 \text{ Repositories} + 6 \text{ Audio Services} + 6 \text{ Data/Domain/Security/Utils} + 1 \text{ UI Caller} = \mathbf{41}$$

---

### 4.2 Categorized 41-File Production Inventory

#### Category 1: Background Workers (14 Files)
1. `com/saurabh/artifact/worker/AudioNormalizationWorker.kt`
2. `com/saurabh/artifact/worker/CleanupOrphanFilesWorker.kt`
3. `com/saurabh/artifact/worker/CleanupWorker.kt`
4. `com/saurabh/artifact/worker/IdentitySyncWorker.kt`
5. `com/saurabh/artifact/worker/InteractionSyncWorker.kt`
6. `com/saurabh/artifact/worker/ProcessingFinalizerWorker.kt`
7. `com/saurabh/artifact/worker/PromptSyncWorker.kt`
8. `com/saurabh/artifact/worker/PublishingRecoveryWorker.kt`
9. `com/saurabh/artifact/worker/PublishingWorker.kt`
10. `com/saurabh/artifact/worker/QualifiedPlaySyncWorker.kt`
11. `com/saurabh/artifact/worker/RecoveryWorker.kt`
12. `com/saurabh/artifact/worker/ReminderWorker.kt`
13. `com/saurabh/artifact/worker/TranscodingWorker.kt`
14. `com/saurabh/artifact/worker/WaveformWorker.kt`

#### Category 2: Repositories (14 Files)
15. `com/saurabh/artifact/repository/ArtifactEngagementRepository.kt`
16. `com/saurabh/artifact/repository/ArtifactLibraryRepository.kt`
17. `com/saurabh/artifact/repository/ArtifactModerationRepository.kt`
18. `com/saurabh/artifact/repository/ArtifactRepository.kt`
19. `com/saurabh/artifact/repository/EngagementRepository.kt`
20. `com/saurabh/artifact/repository/FirestoreCommentRepository.kt`
21. `com/saurabh/artifact/repository/PlayableArtifactRepository.kt`
22. `com/saurabh/artifact/repository/PromptRepository.kt`
23. `com/saurabh/artifact/repository/PromptSyncRepository.kt`
24. `com/saurabh/artifact/repository/PublishApprovalRepository.kt`
25. `com/saurabh/artifact/repository/QualifiedPlayRepository.kt`
26. `com/saurabh/artifact/repository/ReactionRepository.kt`
27. `com/saurabh/artifact/repository/RecordingRepository.kt`
28. `com/saurabh/artifact/repository/UserRepository.kt`

#### Category 3: Audio Services & Session Managers (6 Files)
29. `com/saurabh/artifact/audio/ArtifactCleanupManager.kt`
30. `com/saurabh/artifact/audio/RecordingService.kt`
31. `com/saurabh/artifact/audio/RecordingSessionManager.kt`
32. `com/saurabh/artifact/audio/ReviewSessionManager.kt`
33. `com/saurabh/artifact/audio/UploadService.kt`
34. `com/saurabh/artifact/audio/UploadSessionManager.kt`

#### Category 4: Data, Domain, Paging, Security & Utilities Direct Callers (6 Files)
35. `com/saurabh/artifact/data/local/DatabaseMaintenanceManager.kt`
36. `com/saurabh/artifact/data/paging/ArtifactRemoteMediator.kt`
37. `com/saurabh/artifact/domain/ArtifactVisibilityFilter.kt`
38. `com/saurabh/artifact/domain/player/GetPlayerContextUseCase.kt` (Accesses `PendingInteractionDao` directly)
39. `com/saurabh/artifact/security/DataExportManager.kt`
40. `com/saurabh/artifact/util/NotificationHelper.kt` (Accesses `DisplayedNotificationDao` directly via Hilt EntryPoint)

#### Category 5: UI Layer Direct DAO Callers (1 File)
41. `com/saurabh/artifact/ui/comment/CommentViewModel.kt` (Accesses `DeadLetterInteractionDao` directly for DLQ recovery)

---

### 4.3 Structural & Infrastructure Accounting (3 Files)

The following 3 files manage structural infrastructure and are tracked separately from application DAO callers:

| File Path | Role | Category | Accounting Rationale |
| :--- | :--- | :--- | :--- |
| `com/saurabh/artifact/di/DatabaseModule.kt` | DI Provider Module | Structural Infrastructure | Constructs and provides `AppDatabase`, `DatabaseAccessCoordinator`, and DAO singletons via Dagger Hilt. Contains no query call sites. |
| `com/saurabh/artifact/domain/auth/LogoutCoordinator.kt` | Session Teardown Manager | Structural Infrastructure | Executes multi-phase teardown: Phase 2 collector join barrier, Phase 3 `awaitShutdown()`, Phase 4 `AppDatabase.close()`. |
| `com/saurabh/artifact/data/local/AppDatabase.kt` | Room Abstract Database | Database Definition | Defines Room abstract DAO accessors and database schema configuration. |

---

## 5. SafeSupportOpenHelper Passphrase Ownership & Key Protection

### 5.1 Passphrase Ownership Contract

To prevent JVM heap cleartext leaks and eliminate unnecessary byte array copies:
1. `passphraseProvider(): () -> ByteArray` is contracted to return a **fresh, caller-owned `ByteArray` copy**.
2. `DatabaseEncryptionManager` retains its own secure internal byte array and **never** returns a direct reference to its internal cached array.
3. `SafeSupportOpenHelper` takes sole ownership of the returned `ByteArray` as its defensive copy.
4. `SafeSupportOpenHelper` passes this returned `ByteArray` directly to `delegateFactory(passphrase)`, avoiding a redundant second copy.
5. In `finally`, `SafeSupportOpenHelper` zero-fills that exact caller-owned array (`passphrase.fill(0.toByte())`).
6. `DatabaseEncryptionManager`'s internal cached passphrase is never modified or cleared when `SafeSupportOpenHelper` zero-fills its copy.

---

### 5.2 Helper Implementation (`readableDatabase` and `writableDatabase`)

```kotlin
package com.saurabh/artifact.data.local.security

import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.sqlite.db.SupportSQLiteOpenHelper

class SafeSupportOpenHelper(
    private val configuration: SupportSQLiteOpenHelper.Configuration,
    private val passphraseProvider: () -> ByteArray, // Ownership Contract: returns a fresh caller-owned ByteArray
    private val delegateFactory: (ByteArray) -> SupportSQLiteOpenHelper
) : SupportSQLiteOpenHelper {

    private val openLock = Any()
    @Volatile private var delegate: SupportSQLiteOpenHelper? = null
    @Volatile private var isClosed: Boolean = false

    override val databaseName: String?
        get() = configuration.name

    override fun setWriteAheadLoggingEnabled(enabled: Boolean) {
        synchronized(openLock) {
            delegate?.setWriteAheadLoggingEnabled(enabled)
        }
    }

    override val writableDatabase: SupportSQLiteDatabase
        get() = getDatabaseInstance { it.writableDatabase }

    override val readableDatabase: SupportSQLiteDatabase
        get() = getDatabaseInstance { it.readableDatabase }

    /**
     * Unified, synchronized helper accessor for both readable and writable databases.
     */
    private inline fun getDatabaseInstance(
        accessBlock: (SupportSQLiteOpenHelper) -> SupportSQLiteDatabase
    ): SupportSQLiteDatabase {
        synchronized(openLock) {
            if (isClosed) {
                throw IllegalStateException("SafeSupportOpenHelper is closed")
            }

            // 1. Delegate Retention & Reuse (Fast Path)
            val currentDelegate = delegate
            if (currentDelegate != null) {
                return accessBlock(currentDelegate)
            }

            // 2. Caller-Owned Passphrase Acquisition
            // passphraseProvider() MUST return a fresh, caller-owned ByteArray copy.
            val passphrase = passphraseProvider()
            var createdDelegate: SupportSQLiteOpenHelper? = null

            try {
                // 3. Delegate Factory Construction (uses passphrase directly without second copy)
                createdDelegate = delegateFactory(passphrase)
                val db = accessBlock(createdDelegate)

                // Retain successfully opened delegate
                delegate = createdDelegate
                return db
            } catch (e: Throwable) {
                // 4. Failed Opening Cleanup: Close partially created delegate before discarding
                try {
                    createdDelegate?.close()
                } catch (closeException: Throwable) {
                    e.addSuppressed(closeException)
                }
                delegate = null
                throw e
            } finally {
                // 5. Zero-filling Helper-Owned JVM Heap Array
                // Clears the exact returned array; DatabaseEncryptionManager's retained passphrase remains intact.
                passphrase.fill(0.toByte())
            }
        }
    }

    override fun close() {
        synchronized(openLock) {
            isClosed = true
            try {
                delegate?.close()
            } finally {
                delegate = null
            }
        }
    }
}
```

---

## 6. Comprehensive Deterministic Test Specifications

The test suite in `app/src/test/java/com/saurabh/artifact/` covers all security, lifecycle, inventory, atomic registration, and open helper requirements:

### 6.1 Admission & Non-Fallback Tests

1. `test_invalid_inherited_ticket_cannot_fall_back_to_top_level_admission()`:
   - Invokes `withAccess` top-level block (status `ACTIVE`).
   - Captures inherited `DatabaseAdmissionElement`.
   - Exits parent `withAccess` block (`OperationRecord` marked `COMPLETED` and removed).
   - While coordinator status is `OPEN` and session credentials are valid, invokes `withAccess` using the expired `DatabaseAdmissionElement` from a detached context.
   - **Assertion:** Throws `DatabaseLockedException` immediately. Asserts that the operation is **NOT** converted into a new top-level admission.
2. `test_invalid_inherited_ticket_rejected_while_shutting_down()`:
   - Captures `DatabaseAdmissionElement` from parent block.
   - Parent completes. Coordinator transitions to `SHUTTING_DOWN`.
   - Invokes `withAccess` with expired ticket.
   - **Assertion:** Throws `DatabaseLockedException`.
3. `test_legitimate_nested_operation_succeeds_during_shutdown()`:
   - Invokes parent `withAccess` (status `ACTIVE`).
   - Coordinator transitions to `SHUTTING_DOWN` while parent is running.
   - Parent invokes nested `withAccess` via structured child coroutine (`coroutineScope { launch { ... } }`).
   - **Assertion:** Checks pass; nested operation completes successfully.

---

### 6.2 Atomic Collector Registration & Teardown Barrier Tests

4. `test_registration_immediately_before_shutdown()`:
   - Registers a collector job right before calling `cancelAndJoinSessionCollectors()`.
   - **Assertion:** Collector is captured in the teardown target snapshot, cancelled, and joined before teardown returns.
5. `test_registration_concurrently_with_shutdown()`:
   - Fires concurrent registration and `cancelAndJoinSessionCollectors()` tasks across threads.
   - **Assertion:** Every registration is either included in the joined teardown targets or rejected with immediate job cancellation. Zero collectors remain active.
6. `test_registration_after_shutdown_begins()`:
   - Initiates `cancelAndJoinSessionCollectors()`. While in `SHUTTING_DOWN` or `CLOSED` state, attempts `registerCollectorJob`.
   - **Assertion:** Registration is rejected; returned `DisposableHandle` is no-op, and the job is cancelled immediately.
7. `test_all_accepted_registrations_joined_before_database_closure()`:
   - Registers collectors across all 10 mapped ViewModels using `launchSessionBoundCollector`.
   - Executes `LogoutCoordinator.executeLogout()`.
   - **Assertion:** Verifies `activeCollectors.isEmpty()` in Phase 2 **before** `AppDatabase.close()` is invoked in Phase 4.
8. `test_new_session_registration_after_previous_session_closed()`:
   - Closes Session 1 via teardown. Calls `resetSession()`. Registers a new collector in Session 2.
   - **Assertion:** Session 2 accepts registration, maintains an empty initial state, and does not inherit Session 1's collector jobs.

---

### 6.3 SafeSupportOpenHelper Passphrase & Inventory Tests

9. `test_passphrase_array_zero_filled_after_success()`:
   - Calls `writableDatabase` with a test `passphraseProvider()`.
   - **Assertion:** The exact `ByteArray` returned by `passphraseProvider()` is filled with zeros after `writableDatabase` returns.
10. `test_passphrase_array_zero_filled_after_failure()`:
    - Configures `delegateFactory` to throw an exception. Calls `writableDatabase`.
    - **Assertion:** Catches exception; verifies the returned `ByteArray` is filled with zeros in `finally`.
11. `test_manager_retained_passphrase_not_accidentally_zero_filled()`:
    - Mocks `DatabaseEncryptionManager` to return a fresh copy while retaining its internal passphrase array. Executes helper access.
    - **Assertion:** Helper-owned array is zeroed out; manager's internal array remains non-zero and valid.
12. `test_retry_obtains_fresh_valid_caller_owned_array()`:
    - First call fails. Second call succeeds.
    - **Assertion:** Second attempt invokes `passphraseProvider()` to receive a fresh valid `ByteArray`, which opens successfully and is subsequently zeroed.
13. `test_unique_inventory_coverage_for_all_41_direct_dao_callers()`:
    - Reflection unit test verifying that all 41 direct DAO caller files and 3 structural files match the explicit inventory path registry.

---

## 7. Architectural Guarantees vs. Runtime Confirmation Properties

| Property / Guarantee | Architectural Status | Resolution & Verification Method |
| :--- | :--- | :--- |
| **Non-Fallback Ticket Admission** | **Formally Guaranteed** | Architectural invariant enforced by rejection-first Branch A check in `withAccess`. |
| **Atomic Collector Shutdown & Join** | **Formally Guaranteed** | Atomic state transition under `stateLock` guarantees no registration escapes teardown or survives DB close. |
| **Passphrase Heap Zero-Filling** | **Formally Guaranteed** | Helper-owned `ByteArray` zeroed in `finally`. Manager retained array protected by ownership contract. |
| **Complete 41-File DAO Accounting** | **Formally Guaranteed** | Fully reconciled inventory with 41 direct DAO callers + 3 structural files explicitly mapped. |
| **Native SQLCipher C-Heap Memory Cleanup** | **Runtime Confirmation** | Governed by native C `sqlite3_key` lifecycle in SQLCipher library; confirmed via native profiling. |
| **GC Garbage Collection & Timing Contention** | **Runtime Confirmation** | High-contention multi-threaded coroutine execution verified via deterministic stress test suite. |
