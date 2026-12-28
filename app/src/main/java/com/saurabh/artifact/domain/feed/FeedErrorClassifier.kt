package com.saurabh.artifact.domain.feed

import javax.inject.Inject
import javax.inject.Singleton

sealed interface FeedErrorClassification {
    object AppCheckDegraded : FeedErrorClassification
    object SecurityRulesDenial : FeedErrorClassification
    object NetworkFailure : FeedErrorClassification
    data class Generic(val error: Throwable) : FeedErrorClassification
}

@Singleton
class FeedErrorClassifier @Inject constructor() {
    fun classify(error: Throwable): FeedErrorClassification = FeedErrorClassification.Generic(error)
}
