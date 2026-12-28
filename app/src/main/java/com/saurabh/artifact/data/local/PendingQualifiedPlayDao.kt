package com.saurabh.artifact.data.local

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query

@Dao
interface PendingQualifiedPlayDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insert(event: PendingQualifiedPlayEntity)

    @Query("SELECT * FROM pending_qualified_plays WHERE syncStatus = 'PENDING' ORDER BY createdAt ASC")
    suspend fun getPendingPlays(): List<PendingQualifiedPlayEntity>

    @Query("SELECT * FROM pending_qualified_plays WHERE userId = :userId AND syncStatus = 'PENDING' ORDER BY createdAt ASC")
    suspend fun getPendingPlaysForUser(userId: String): List<PendingQualifiedPlayEntity>

    @Query("SELECT * FROM pending_qualified_plays WHERE playId = :playId LIMIT 1")
    suspend fun getPlayById(playId: String): PendingQualifiedPlayEntity?

    @Query("UPDATE pending_qualified_plays SET syncStatus = :status, retryCount = :retryCount, lastError = :lastError WHERE playId = :playId")
    suspend fun updateSyncStatus(playId: String, status: String, retryCount: Int, lastError: String?)

    @Query("DELETE FROM pending_qualified_plays WHERE playId = :playId")
    suspend fun deletePlay(playId: String)

    @Query("DELETE FROM pending_qualified_plays WHERE userId = :userId")
    suspend fun deletePlaysForUser(userId: String): Int

    @Query("UPDATE pending_qualified_plays SET syncStatus = 'PENDING' WHERE syncStatus = 'IN_PROGRESS'")
    suspend fun reclaimOrphanedSyncs(): Int
}
