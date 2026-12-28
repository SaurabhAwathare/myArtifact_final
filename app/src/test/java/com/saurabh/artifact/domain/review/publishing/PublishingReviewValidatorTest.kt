package com.saurabh.artifact.domain.review.publishing

import com.saurabh.artifact.domain.review.EngagementEvidence
import com.saurabh.artifact.domain.review.ReviewTrackingVersion
import org.junit.Assert.*
import org.junit.Test
import java.util.BitSet

class PublishingReviewValidatorTest {

    private val validator = PublishingReviewValidator()
    private val defaultPolicy = PublishingReviewPolicy()
    private val strictPolicy = PublishingReviewPolicy(minCoverage = 0.95f, requireReachedEnd = true)

    @Test
    fun `default publishing policy allows 0 percent coverage and unreached end`() {
        val zeroCoverageUnreachedEndEvidence = EngagementEvidence(
            artifactId = "a",
            versionTag = "v1",
            durationMs = 10000L,
            coverage = BitSet(10), // 0% coverage
            hasReachedEnd = false,
            reviewTrackingVersion = ReviewTrackingVersion.FIXED_ONE_SECOND
        )

        val result = validator.validate(zeroCoverageUnreachedEndEvidence, defaultPolicy)
        assertTrue("Default PublishingReviewPolicy must allow 0% coverage and unreached end for Publishing Studio", result.isValid)
        assertEquals(0.0f, result.coveragePercent, 0.001f)
        assertFalse(result.reachedEnd)
    }

    @Test
    fun `default publishing policy allows partial coverage under 95 percent`() {
        val partialCoverageEvidence = EngagementEvidence(
            artifactId = "a",
            versionTag = "v1",
            durationMs = 10000L,
            coverage = BitSet(10).apply { set(0, 3) }, // 30% coverage
            hasReachedEnd = false,
            reviewTrackingVersion = ReviewTrackingVersion.FIXED_ONE_SECOND
        )

        val result = validator.validate(partialCoverageEvidence, defaultPolicy)
        assertTrue("Default PublishingReviewPolicy must allow partial coverage under 95% without requiring end to be reached", result.isValid)
    }

    @Test
    fun `custom strict policy requires high coverage and reaching end legacy`() {
        val evidence = EngagementEvidence(
            artifactId = "a",
            versionTag = "v1",
            durationMs = 10000L,
            coverage = BitSet(20).apply { set(0, 20) }, // 20 segments of 500ms = 10s
            hasReachedEnd = true,
            reviewTrackingVersion = ReviewTrackingVersion.LEGACY_BUCKETED
        )
        
        val result = validator.validate(evidence, strictPolicy)
        assertTrue(result.isValid)
    }

    @Test
    fun `custom strict policy requires high coverage and reaching end version 2`() {
        val evidence = EngagementEvidence(
            artifactId = "a",
            versionTag = "v1",
            durationMs = 10000L,
            coverage = BitSet(10).apply { set(0, 10) }, // 10 segments of 1000ms = 10s
            hasReachedEnd = true,
            reviewTrackingVersion = ReviewTrackingVersion.FIXED_ONE_SECOND
        )
        
        val result = validator.validate(evidence, strictPolicy)
        assertTrue(result.isValid)
    }

    @Test
    fun `custom strict policy fails if coverage under 95 percent`() {
        val evidence = EngagementEvidence(
            artifactId = "a",
            versionTag = "v1",
            durationMs = 10000L,
            coverage = BitSet(10).apply { set(0, 5) }, // 50%
            hasReachedEnd = true,
            reviewTrackingVersion = ReviewTrackingVersion.FIXED_ONE_SECOND
        )
        
        val result = validator.validate(evidence, strictPolicy)
        assertFalse("Strict policy should be invalid if coverage is 50%", result.isValid)
    }

    @Test
    fun `custom strict policy fails if end not reached`() {
        val evidence = EngagementEvidence(
            artifactId = "a",
            versionTag = "v1",
            durationMs = 10000L,
            coverage = BitSet(10).apply { set(0, 10) }, // 100%
            hasReachedEnd = false,
            reviewTrackingVersion = ReviewTrackingVersion.FIXED_ONE_SECOND
        )
        
        val result = validator.validate(evidence, strictPolicy)
        assertFalse("Strict policy should be invalid if reachedEnd is false", result.isValid)
    }
}
