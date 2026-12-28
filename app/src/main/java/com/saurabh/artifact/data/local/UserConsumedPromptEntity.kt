package com.saurabh.artifact.data.local

import androidx.room.Entity
import androidx.room.Index

@Entity(
    tableName = "user_consumed_prompts",
    primaryKeys = ["userId", "promptId"],
    indices = [
        Index(value = ["userId"]),
        Index(value = ["userId", "syncState"])
    ]
)
data class UserConsumedPromptEntity(
    val userId: String,
    val promptId: String,
    val consumedAt: Long,
    val syncState: String = "PENDING",
    val lastSyncAttempt: Long = 0L,
    val lastSyncSuccess: Long = 0L
)
