package com.saurabh.artifact.worker

import javax.inject.Inject
import javax.inject.Singleton

sealed class InteractionErrorClassification(
    open val isRetryable: Boolean = true,
    open val isTerminal: Boolean = false
) {
    object TransientAppCheckUnhealthy : InteractionErrorClassification(isRetryable = true)
    object TransientCommentLock : InteractionErrorClassification(isRetryable = true)
    object PermanentSecurityRulesDenial : InteractionErrorClassification(isRetryable = false, isTerminal = true)
    data class Generic(override val isRetryable: Boolean) : InteractionErrorClassification(isRetryable = isRetryable)
}

@Singleton
class InteractionErrorClassifier @Inject constructor() {
    fun classify(error: Throwable, interactionType: String? = null): InteractionErrorClassification {
        return InteractionErrorClassification.Generic(isRetryable = true)
    }
}
