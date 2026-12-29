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
        Index(value = ["recommendationState", "createdAt", "id"], orders = [Index.Order.ASC, Index.Order.ASC, Index.Order.ASC]),
        Index(value = ["emotion", "createdAt", "id"], orders = [Index.Order.ASC, Index.Order.ASC, Index.Order.ASC])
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
    @ColumnInfo(defaultValue = "[]") val emotions: String = "[]",
    val primaryStyle: ConversationStyle? = null,
    val emotionTag: String,
    val playCount: Long,
    val qualifiedPlayCount: Long = 0,
    val reactionCount: Long,
    val commentCount: Long,
    val savedCount: Long = 0,
    val reportCount: Int = 0,
    val safetyConcernCount: Int = 0,
    val reporterIds: String = "[]",
    val amplitudeData: String = "[]",
    val transcriptUrl: String? = null,
    val status: ArtifactStatus = ArtifactStatus.ACTIVE,
    val recommendationState: RecommendationState = RecommendationState.ACTIVE,
    val isDraft: Boolean = false,
    val isEncrypted: Boolean = false,
    val identityVersion: Int = 1,
    val identityPropagationVersion: Long = 0,
    val episodeNumber: Long? = null,
    val resonanceDepth: Double = 0.0,
    val humanIntegrityFactor: Double = 1.0,
    val lastUpdated: Long = System.currentTimeMillis(),
    @ColumnInfo(defaultValue = "[]") val chapters: List<com.saurabh.artifact.model.ArtifactChapter> = emptyList()
)
