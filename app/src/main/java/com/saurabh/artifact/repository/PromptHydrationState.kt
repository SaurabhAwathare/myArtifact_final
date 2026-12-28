package com.saurabh.artifact.repository

sealed interface PromptHydrationState {
    object NotStarted : PromptHydrationState
    object Hydrating : PromptHydrationState
    data class Hydrated(val userId: String = "", val importedCount: Int = 0, val isEmptyDocument: Boolean = false) : PromptHydrationState
    data class OfflineUnavailable(val message: String = "") : PromptHydrationState
    data class TimedOut(val timeoutMs: Long = 0L, val message: String = "") : PromptHydrationState
    data class Failed(val cause: Throwable? = null, val isAuthOrSecurity: Boolean = false, val message: String = "") : PromptHydrationState
}
