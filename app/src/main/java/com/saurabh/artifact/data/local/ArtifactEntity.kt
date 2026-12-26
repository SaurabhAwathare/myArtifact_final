package com.saurabh.artifact.data.local

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey
import com.saurabh.artifact.model.ArtifactStatus
import com.saurabh.artifact.model.ConversationStyle
import com.saurabh.artifact.model.Emotion
import com.saurabh.artifact.model.RecommendationState

@Entity(
    tableName = "artifacts",
    indices = [
        Index(value = ["recommendationState", "createdAt", "id"]),
        Index(value = ["emotion", "createdAt", "id"])
    ]
)
data class ArtifactEntity(
    @PrimaryKey val id: String,
    val userId: String,
    val authorAnonymousId: String,
    val authorName: String,
    val authorSigil: String,
    val authorSigilSeed: String,
    val authorSigilColor: String,
    val authorSigilConfigJson: String,
    val audioUrl: String,
    val createdAt: Long,
    val durationMs: Long,
    val title: String,
    val description: String,
    val emotion: Emotion,
    @ColumnInfo(defaultValue = "[]") val emotions: List<Emotion> = emptyList(),
    val primaryStyle: ConversationStyle? = null,
    val emotionTag: String,
    val playCount: Long,
    @ColumnInfo(defaultValue = "0") val qualifiedPlayCount: Long = 0L,
    val reactionCount: Long,
    val commentCount: Long = 0,
    @ColumnInfo(defaultValue = "0") val savedCount: Long = 0L,
    val reportCount: Long = 0,
    val safetyConcernCount: Long = 0,
    val reporterIds: List<String> = emptyList(),
    val amplitudeData: List<Float>,
    val transcriptUrl: String? = null,
    val status: ArtifactStatus = ArtifactStatus.ACTIVE,
    @ColumnInfo(defaultValue = "ACTIVE") val recommendationState: RecommendationState = RecommendationState.ACTIVE,
    val isDraft: Boolean = false,
    val isEncrypted: Boolean = false,
    @ColumnInfo(defaultValue = "0") val identityVersion: Long = 0,
    @ColumnInfo(defaultValue = "0") val identityPropagationVersion: Long = 0,
    @ColumnInfo(defaultValue = "0.0") val resonanceDepth: Float = 0f,
    @ColumnInfo(defaultValue = "1.0") val humanIntegrityFactor: Float = 1.0f,
    val lastUpdated: Long = System.currentTimeMillis(),
    val episodeNumber: Long? = null,
    @ColumnInfo(defaultValue = "[]") val chapters: List<com.saurabh.artifact.model.ArtifactChapter> = emptyList()
)
