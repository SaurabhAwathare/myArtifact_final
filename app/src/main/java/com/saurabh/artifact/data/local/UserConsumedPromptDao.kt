package com.saurabh.artifact.data.local

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query

@Dao
interface UserConsumedPromptDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun markConsumed(entity: UserConsumedPromptEntity)

    @Query("SELECT EXISTS(SELECT 1 FROM user_consumed_prompts WHERE userId = :userId AND promptId = :promptId)")
    suspend fun isPromptConsumed(userId: String, promptId: String): Boolean

    @Query("SELECT promptId FROM user_consumed_prompts WHERE userId = :userId")
    suspend fun getConsumedPromptIds(userId: String): List<String>

    @Query("SELECT * FROM user_consumed_prompts WHERE userId = :userId AND syncState = 'PENDING'")
    suspend fun getPendingConsumedPrompts(userId: String): List<UserConsumedPromptEntity>

    @Query("UPDATE user_consumed_prompts SET syncState = :syncState, lastSyncSuccess = :lastSyncSuccess WHERE userId = :userId AND promptId = :promptId")
    suspend fun updateSyncState(userId: String, promptId: String, syncState: String, lastSyncSuccess: Long)
}
