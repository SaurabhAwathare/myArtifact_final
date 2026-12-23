package com.saurabh.artifact.data.local

import androidx.room.*
import com.saurabh.artifact.model.PromptCategory
import kotlinx.coroutines.flow.Flow

@Dao
interface PromptDao {
    @Query("SELECT * FROM prompts ORDER BY lastUsedTimestamp DESC")
    fun getAllPrompts(): Flow<List<PromptEntity>>

    @Query("SELECT * FROM prompts")
    suspend fun getAllPromptsList(): List<PromptEntity>

    @Query("SELECT * FROM prompts WHERE id = :id")
    suspend fun getPromptById(id: String): PromptEntity?

    @Query("SELECT * FROM prompts WHERE question = :text LIMIT 1")
    suspend fun getPromptByText(text: String): PromptEntity?

    @Query("SELECT * FROM prompts WHERE category = :category")
    fun getPromptsByCategory(category: PromptCategory): Flow<List<PromptEntity>>

    @Query("SELECT * FROM prompts WHERE isFavorite = 1")
    fun getFavoritePrompts(): Flow<List<PromptEntity>>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertPrompts(prompts: List<PromptEntity>)

    @Delete
    suspend fun deletePrompts(prompts: List<PromptEntity>)

    @Update
    suspend fun updatePrompts(prompts: List<PromptEntity>)

    @Transaction
    suspend fun syncPromptsTransaction(
        toDelete: List<PromptEntity>,
        toInsert: List<PromptEntity>,
        toUpdate: List<PromptEntity>,
    ) {
        if (toDelete.isNotEmpty()) {
            deletePrompts(toDelete)
        }
        if (toInsert.isNotEmpty()) {
            insertPrompts(toInsert)
        }
        if (toUpdate.isNotEmpty()) {
            updatePrompts(toUpdate)
        }
    }

    @Update
    suspend fun updatePrompt(prompt: PromptEntity)

    @Query("UPDATE prompts SET isFavorite = :isFavorite WHERE id = :id")
    suspend fun updateFavoriteStatus(id: String, isFavorite: Boolean)

    @Query("UPDATE prompts SET isConsumed = 1 WHERE id = :id")
    suspend fun markAsConsumed(id: String)

    @Query("UPDATE prompts SET isConsumed = 0")
    suspend fun resetConsumedPrompts()

    @Query("SELECT COUNT(*) FROM prompts WHERE isConsumed = 1")
    suspend fun getConsumedCount(): Int

    @Query("SELECT COUNT(*) FROM prompts WHERE isConsumed = 0")
    suspend fun getUnconsumedCount(): Int

    @Query("UPDATE prompts SET usageCount = usageCount + 1, lastUsedTimestamp = :timestamp WHERE id = :id")
    suspend fun recordUsage(id: String, timestamp: Long = System.currentTimeMillis())

    @Query("SELECT COUNT(*) FROM prompts")
    suspend fun getPromptCount(): Int

    @Query("SELECT * FROM prompts WHERE isConsumed = 0 ORDER BY RANDOM() LIMIT 1")
    suspend fun getRandomPrompt(): PromptEntity?

    @Query("SELECT * FROM prompts WHERE mood = :mood AND isConsumed = 0 ORDER BY RANDOM() LIMIT 1")
    suspend fun getRandomPromptByMood(mood: String): PromptEntity?

    @Query("SELECT * FROM prompts WHERE mood = :mood AND isConsumed = 0 ORDER BY lastUsedTimestamp ASC LIMIT 1")
    suspend fun getOldestPromptByMood(mood: String): PromptEntity?

    @Query("SELECT * FROM prompts WHERE isConsumed = 0 AND (:excludedPromptId IS NULL OR id != :excludedPromptId) ORDER BY lastUsedTimestamp ASC LIMIT 1")
    suspend fun getOldestPrompt(excludedPromptId: String? = null): PromptEntity?

    @Query("SELECT * FROM prompts WHERE isConsumed = 0 AND depthLevel <= :maxDepth AND (:excludedPromptId IS NULL OR id != :excludedPromptId) ORDER BY depthLevel DESC, RANDOM() LIMIT 1")
    suspend fun getNextEligiblePrompt(maxDepth: Int, excludedPromptId: String? = null): PromptEntity?

    @Query("SELECT COUNT(*) FROM prompts WHERE isConsumed = 0 AND depthLevel <= :maxDepth")
    suspend fun getUnconsumedCountByDepth(maxDepth: Int): Int

    @Query("SELECT COUNT(*) FROM prompts WHERE depthLevel <= :maxDepth")
    suspend fun getPromptCountByDepth(maxDepth: Int): Int

    @Query("UPDATE prompts SET isConsumed = 0 WHERE depthLevel <= :maxDepth")
    suspend fun resetConsumedPromptsForDepth(maxDepth: Int)

    @Query("SELECT * FROM prompts ORDER BY lastUsedTimestamp DESC LIMIT :limit")
    suspend fun getRecentPrompts(limit: Int): List<PromptEntity>

    @Query("""
        SELECT * FROM prompts 
        WHERE (batchNumber = :batchNumber OR id LIKE 'B' || :batchNumber || '_%')
          AND id NOT IN (SELECT promptId FROM user_consumed_prompts WHERE userId = :userId)
        ORDER BY sectionIndex ASC, id ASC 
        LIMIT 1
    """)
    suspend fun getNextUnconsumedPromptInBatch(userId: String, batchNumber: Int): PromptEntity?

    @Query("""
        SELECT * FROM prompts 
        WHERE id LIKE :prefix || '%' 
          AND id NOT IN (SELECT promptId FROM user_consumed_prompts WHERE userId = :userId)
        ORDER BY id ASC 
        LIMIT 1
    """)
    suspend fun getNextUnconsumedPromptByPrefix(userId: String, prefix: String): PromptEntity?

    @Query("""
        SELECT * FROM prompts 
        WHERE id NOT IN (SELECT promptId FROM user_consumed_prompts WHERE userId = :userId)
        ORDER BY id ASC 
        LIMIT 1
    """)
    suspend fun getAnyUnconsumedPrompt(userId: String): PromptEntity?

    @Query("""
        SELECT * FROM prompts 
        WHERE batchNumber = :batchNumber 
          AND id NOT IN (SELECT promptId FROM user_consumed_prompts WHERE userId = :userId)
          AND (
            sectionIndex > (SELECT sectionIndex FROM prompts WHERE id = :currentPromptId)
            OR (
              sectionIndex = (SELECT sectionIndex FROM prompts WHERE id = :currentPromptId)
              AND id > :currentPromptId
            )
          )
        ORDER BY sectionIndex ASC, id ASC 
        LIMIT 1
    """)
    suspend fun getNextUnconsumedPromptInBatchAfter(userId: String, batchNumber: Int, currentPromptId: String): PromptEntity?

    @Query("""
        SELECT COUNT(*) FROM prompts 
        WHERE id NOT IN (SELECT promptId FROM user_consumed_prompts WHERE userId = :userId)
    """)
    suspend fun getTotalUnconsumedCount(userId: String): Int

    @Query("""
        SELECT COUNT(*) FROM prompts 
        WHERE batchNumber = :batchNumber 
          AND id NOT IN (SELECT promptId FROM user_consumed_prompts WHERE userId = :userId)
    """)
    suspend fun getUnconsumedCountForBatch(userId: String, batchNumber: Int): Int

    @Query("SELECT COUNT(*) FROM prompts WHERE batchNumber = :batchNumber")
    suspend fun getPromptCountForBatch(batchNumber: Int): Int
}
