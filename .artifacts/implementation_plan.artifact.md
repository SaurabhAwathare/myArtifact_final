# Stage 8G.8.3.2 — Correct Incomplete Session-Owned Firestore Synchronization: Implementation Plan

## 1. Problem Statement & Background
The previous implementation of session-owned Firestore synchronization declared properties for `remoteSyncJob` and session tracking in `MainViewModel`, but `markAuthReady()` still launched unmanaged child coroutines. This plan details the exact wiring required to make `markAuthReady()` session-aware, manage duplicate readiness events, and ensure prompt cancellation upon logout, session revocation, and account switching.

## 2. User Review Required
> [!IMPORTANT]
> This plan wires `remoteSyncJob` and `activeSyncSessionKey` directly into `MainViewModel.markAuthReady()` and auth boundary cancellation handlers. No Firestore Security Rules or database coordinators are modified.

## 3. Proposed Changes

### MainViewModel
#### [MODIFY] [MainViewModel.kt](file:///F:/Android_Project/01/app/src/main/java/com/saurabh/artifact/MainViewModel.kt)
- Add `private var remoteSyncJob: Job? = null` and `private var activeSyncSessionKey: String? = null` (mutex-guarded or synchronized access if needed).
- Update `markAuthReady()` to:
  - Retrieve current UID and local session ID (`sessionManager.localSessionId.first()`).
  - Form session key `uid:sessionId`.
  - Check if `remoteSyncJob?.isActive == true` and session key matches. If so, retain job.
  - Otherwise, cancel `remoteSyncJob`, start new job assigned to `remoteSyncJob`, and record `activeSyncSessionKey`.
- Update logout and session revocation observation blocks to explicitly cancel `remoteSyncJob` and clear `activeSyncSessionKey`.

## 4. Verification Plan
### Automated Tests
- Run existing unit/integration tests and review behavior.
- Ensure no compilation errors.
