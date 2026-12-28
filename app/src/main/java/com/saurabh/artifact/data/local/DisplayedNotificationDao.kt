package com.saurabh.artifact.data.local

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query

@Dao
interface DisplayedNotificationDao {
    @Query("SELECT * FROM displayed_notifications WHERE notificationId = :notificationId LIMIT 1")
    suspend fun getById(notificationId: String): DisplayedNotificationEntity?

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun insertDisplayedNotification(entity: DisplayedNotificationEntity): Long

    @Query("DELETE FROM displayed_notifications WHERE createdAt < :threshold")
    suspend fun deleteExpired(threshold: Long): Int
}
