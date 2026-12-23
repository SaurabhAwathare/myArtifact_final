package com.saurabh.artifact.ui.player

import androidx.compose.runtime.Immutable
import com.saurabh.artifact.model.AuthorSnapshot
import com.saurabh.artifact.model.TranscriptSegment
import com.saurabh.artifact.model.RecommendationState
import com.saurabh.artifact.model.avatar.AvatarConfiguration
import com.google.firebase.Timestamp

/**
 * A projection model specifically for the Player component.
 * Contains only the fields required for playback and UI display.
 * Sensitive fields like userId, reporterIds, and moderation flags are excluded.
 */
@Immutable
data class PlayerArtifact(
    val id: String,
    val title: String,
    val author: AuthorSnapshot,
    val audioUrl: String,
    val durationMs: Long,
    val amplitudeData: List<Float>,
    val emotion: String,
    val emotions: List<String> = emptyList(),
    val createdAt: Timestamp,
    val transcript: List<TranscriptSegment>,
    val recommendationState: RecommendationState = RecommendationState.ACTIVE,
    val isPublic: Boolean,
    val isDraft: Boolean,
    val episodeNumber: Long? = null,
    val avatarConfig: AvatarConfiguration = AvatarConfiguration.DEFAULT,
    val qualifiedPlayCount: Long = 0L,
    val commentCount: Long = 0L,
    val savedCount: Long = 0L,
    val chapters: List<com.saurabh.artifact.model.ArtifactChapter> = emptyList()
) {
    val effectiveEmotions: List<String>
        get() = emotions.ifEmpty { if (emotion.isNotBlank()) listOf(emotion) else emptyList() }
}
