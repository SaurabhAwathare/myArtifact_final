package com.saurabh.artifact.domain.review.publishing

import com.saurabh.artifact.domain.review.ReviewPolicy
import com.saurabh.artifact.domain.review.ReviewTrackingVersion
import javax.inject.Inject

/**
 * Policy for what constitutes a "meaningful review" before an artifact can be published.
 * Configured for zero-friction Publishing Studio progression: 0% minCoverage required
 * and requireReachedEnd = false per product requirements.
 */
class PublishingReviewPolicy @Inject constructor(
    val minCoverage: Float = 0.0f,
    val requireReachedEnd: Boolean = false
) {
    /**
     * Reuse the segment sizing strategy from the base policy or define its own.
     */
    fun getSegmentSizeMs(durationMs: Long, version: ReviewTrackingVersion): Long {
        // For now, delegating to the existing shared logic to maintain initial behavior
        return ReviewPolicy().getSegmentSizeMs(durationMs, version)
    }
}
