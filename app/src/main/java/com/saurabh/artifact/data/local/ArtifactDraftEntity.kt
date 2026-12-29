package com.saurabh.artifact.data.local

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey
import com.saurabh.artifact.model.*
import com.saurabh.artifact.util.SecureString
import kotlinx.serialization.Serializable

@Serializable
@Entity(
    tableName = "artifact_drafts",
    indices = [
        Index(value = ["userId", "updatedAt"], orders = [Index.Order.ASC, Index.Order.ASC])
    ]
)
data class ArtifactDraftEntity(
    @PrimaryKey
    val id: String,
    @ColumnInfo(defaultValue = "LEGACY_UNKNOWN") val userId: String = "LEGACY_UNKNOWN", // Anchor to creator's Firebase UID
    val localAudioPath: String,
    val rawPcmPath: String? = null, // Durable source for crash resilience
    val localTranscriptPath: String? = null,
    val waveformPath: String? = null,
    val title: String? = null,
    val description: String? = null,
    val emotion: Emotion? = null,
    @ColumnInfo(defaultValue = "[]") val emotions: List<Emotion> = emptyList(),
    val isPublic: Boolean = true,
    val isListened: Boolean = false,
    val tags: List<String> = emptyList(),
    val durationMs: Long = 0,
    val createdAt: Long = System.currentTimeMillis(),
    val updatedAt: Long = System.currentTimeMillis(),
    
    // Composite State Model
    val status: DraftStatus = DraftStatus(),
    val lifecycle: ArtifactLifecycle = ArtifactLifecycle.RECORDING,
    
    // Upload Progress
    override val uploadedBytes: Long = 0,
    override val totalBytes: Long = 0,
    val uploadSessionUri: String? = null,
    val uploadAttemptCount: Int = 0,
    
    // Security & Privacy
    @ColumnInfo(defaultValue = "0") val isEncrypted: Boolean = false,
    val encryptionIv: String? = null,
    val checksum: String? = null,
    val approvalToken: String? = null,
    val deviceFingerprint: String? = null,
    
    // Approval & Tracking
    val publishApprovalTimestamp: Long? = null,
    val reviewProgress: Float = 0f,
    
    // Metadata & Recovery
    val deviceId: String? = null,
    val transcriptionState: String = "IDLE",
    val remoteArtifactId: String? = null,
    val emotionalTone: EmotionalTone? = null,
    val primaryStyle: ConversationStyle? = null,
    val safetyAnalysis: String? = null,
    val interruptionReason: String? = null,
    val lastCheckpointTimestamp: Long = System.currentTimeMillis(),
    val durableBytes: Long = 0, 
    val isCorrupted: Boolean = false,
    @ColumnInfo(defaultValue = "1") val version: Int = 1,
    @ColumnInfo(defaultValue = "1") val uploadFormatVersion: Int = 1,

    // Recording Session Info
    val mimeType: String = "audio/wav",
    val amplitudeData: List<Float> = emptyList(),
    val reactionVisibility: ReactionVisibilityMode? = null,

    // Upload Checkpoints
    val uploadedAudioUrl: String? = null,

    // Immutable Snapshot for Publishing
    val frozenTranscriptJson: SecureString? = null,
    val frozenAudioPath: String? = null,

    // Final Ritual Data
    val transcriptSegmentsJson: SecureString? = null,
    val sensitiveEntitiesJson: SecureString? = null,

    // Publishing Studio Completion Flags
    val reviewCompleted: Boolean = false,
    val titleCompleted: Boolean = false,
    val emotionCompleted: Boolean = false,
    val approvalCompleted: Boolean = false,

    /**
     * Timestamp of the last system-initiated recovery attempt.
     * Used for throttling and idempotency checks.
     */
    val lastRecoveryAttemptAt: Long = 0,

    // Redesign: Persistent Dismissal & Activity Tracking
    val isDismissed: Boolean = false,

    // Phase 2: Local Cleanup Architecture
    val localCleanupStatus: LocalCleanupStatus? = null,
    val cleanupRetryCount: Int = 0,

    // Episode Number
    val episodeNumber: Long? = null,

    // Artifact Prompt System Phase 1
    val promptId: String? = null,

    // Automatic Chapters System Phase 2
    @ColumnInfo(defaultValue = "[]") val chapters: List<ArtifactChapter> = emptyList(),

    val frozenMetadataJson: SecureString? = null,
    val snapshotHash: String? = null
) : UploadProgress
