package com.saurabh.artifact.model

import com.google.firebase.Timestamp

/**
 * Navigation tabs for the homepage community feed.
 */
enum class FeedTab(val title: String) {
    FOR_YOU("For You"),
    RECENT("Recent"),
    RESONANT("Resonant"),
    FOLLOWING("Following")
}

/**
 * A wrapper for Artifacts appearing in the feed, including recommendation metadata.
 */
data class FeedArtifact(
    val artifact: Artifact,
    val reason: FeedRecommendationReason = FeedRecommendationReason.DISCOVERY,
    val compatibilityScore: Float = 0f
)

/**
 * Reasons why an artifact was recommended to the user.
 */
enum class FeedRecommendationReason(val label: String, val explanation: String) {
    RESONATING_PRESENCE(
        label = "From a presence you resonate with",
        explanation = "This presence often shares moments that resonate with your journey."
    ),
    EMOTIONAL_RESONANCE(
        label = "Resonates with your mood",
        explanation = "This artifact aligns with the emotional themes you've been exploring recently."
    ),
    DISCOVERY(
        label = "A voice you might connect with",
        explanation = "A voice from the community that we thought you might connect with."
    )
}

/**
 * Defines the user's current "listening mood" and preferences.
 */
data class EmotionalCompatibilityProfile(
    val userId: String = "",
    val preferredEmotions: List<String> = emptyList(),
    val intensityThreshold: Float = 0.5f, // 0.0 (Calm) to 1.0 (Intense)
    val lastUpdated: Timestamp = Timestamp.now()
)

/**
 * Sealed class representing items that can be displayed in the main feed.
 */
sealed class FeedDisplayItem {
    abstract val id: String
    
    data class ArtifactItem(
        val artifact: Artifact,
        val absoluteIndex: Int = 0
    ) : FeedDisplayItem() {
        override val id: String = artifact.id
    }
    
    data class BreakItem(override val id: String) : FeedDisplayItem()
}

/**
 * State of the feed composition.
 */
sealed class FeedCompositionState {
    object Loading : FeedCompositionState()
    data class Success(val artifacts: List<FeedArtifact>) : FeedCompositionState()
    data class Error(val message: String) : FeedCompositionState()
}
