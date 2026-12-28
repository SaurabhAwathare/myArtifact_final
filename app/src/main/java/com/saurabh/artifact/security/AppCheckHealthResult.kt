package com.saurabh.artifact.security

import javax.inject.Inject
import javax.inject.Singleton

sealed interface AppCheckHealthResult {
    object Healthy : AppCheckHealthResult
    data class Unavailable(val cause: Throwable? = null) : AppCheckHealthResult
    object Throttled : AppCheckHealthResult
    object Expired : AppCheckHealthResult
}

@Singleton
class AppCheckStateTracker @Inject constructor() {
    fun probeHealth(): AppCheckHealthResult = AppCheckHealthResult.Healthy
}
