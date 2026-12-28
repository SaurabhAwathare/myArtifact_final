package com.saurabh.artifact.data.local

import androidx.room.Entity
import androidx.room.PrimaryKey

@Entity(tableName = "displayed_notifications")
data class DisplayedNotificationEntity(
    @PrimaryKey
    val notificationId: String,
    val createdAt: Long
)
