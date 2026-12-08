package com.saurabh.artifact.data.local

import androidx.room.*
import kotlinx.coroutines.flow.Flow

@Dao
interface PendingInteractionDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insert(interaction: PendingInteractionEntity)

    @Delete
    suspend fun delete(interaction: PendingInteractionEntity)

    @Query("SELECT * FROM pending_interactions WHERE userId = :userId ORDER BY createdAt ASC")
    suspend fun getPendingForUser(userId: String): List<PendingInteractionEntity>

    @Query("SELECT * FROM pending_interactions WHERE artifactId = :artifactId AND userId = :userId")
    fun observePendingForArtifact(artifactId: String, userId: String): Flow<List<PendingInteractionEntity>>

    @Query("DELETE FROM pending_interactions WHERE artifactId = :artifactId AND userId = :userId AND interactionType = :type")
    suspend fun deleteByType(artifactId: String, userId: String, type: String)

    @Query("SELECT * FROM pending_interactions WHERE artifactId = :artifactId AND userId = :userId AND interactionType = :type")
    suspend fun getPendingByType(artifactId: String, userId: String, type: String): List<PendingInteractionEntity>

    @Query("SELECT COUNT(*) FROM pending_interactions WHERE userId = :userId")
    fun getCount(userId: String): Flow<Int>

    @Query("SELECT * FROM pending_interactions WHERE userId = :userId AND correlationId = :correlationId")
    suspend fun getPendingByUserIdAndCorrelationId(userId: String, correlationId: String): PendingInteractionEntity?

    @Query("SELECT * FROM pending_interactions WHERE userId = :userId AND interactionType = :type ORDER BY createdAt ASC")
    fun observePendingByTypeForUser(userId: String, type: String): Flow<List<PendingInteractionEntity>>

    @Query("DELETE FROM pending_interactions WHERE userId = :userId AND artifactId = :artifactId AND interactionType = :interactionType AND correlationId = :correlationId AND `action` = :action")
    suspend fun deleteIfMatchingCorrelationAndAction(
        userId: String,
        artifactId: String,
        interactionType: String,
        correlationId: String,
        action: String
    ): Int

    @Query("UPDATE pending_interactions SET workerId = :workerId, retryCount = :retryCount, lastError = :lastError WHERE userId = :userId AND artifactId = :artifactId AND interactionType = :interactionType AND correlationId = :correlationId AND `action` = :action")
    suspend fun updateRetryStateIfMatching(
        userId: String,
        artifactId: String,
        interactionType: String,
        correlationId: String,
        action: String,
        workerId: String?,
        retryCount: Int,
        lastError: String?
    ): Int

    /**
     * Atomically replaces any existing pending interaction for the given user, artifact, and interaction type.
     * Guarantees that delete-then-insert occurs within a single Room transaction.
     */
    @Transaction
    suspend fun replacePendingInteraction(interaction: PendingInteractionEntity) {
        deleteByType(interaction.artifactId, interaction.userId, interaction.interactionType)
        insert(interaction)
    }

    /**
     * Atomically replaces the matching pending interaction only if the stored row still matches
     * [expectedCorrelationId] and [expectedAction]. Prevents an older worker result from overwriting
     * a newer user action queued while the previous request was in flight.
     */
    @Transaction
    suspend fun replacePendingIfMatching(
        userId: String,
        artifactId: String,
        interactionType: String,
        expectedCorrelationId: String,
        expectedAction: String,
        replacement: PendingInteractionEntity
    ): Boolean {
        val deleted = deleteIfMatchingCorrelationAndAction(
            userId = userId,
            artifactId = artifactId,
            interactionType = interactionType,
            correlationId = expectedCorrelationId,
            action = expectedAction
        )
        return if (deleted > 0) {
            insert(replacement)
            true
        } else {
            false
        }
    }
}
