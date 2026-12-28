package com.saurabh.artifact.data.local

import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

@Entity(
    tableName = "pending_qualified_plays",
    indices = [
        Index(value = ["userId"]),
        Index(value = ["artifactId"]),
        Index(value = ["syncStatus"])
    ]
)
data class PendingQualifiedPlayEntity(
    @PrimaryKey
    val playId: String,
    val userId: String,
    val artifactId: String,
    val sessionIdentity: String,
    val playbackDurationMs: Long,
    val clientOccurredAt: Long,
    val createdAt: Long,
    val syncStatus: String = "PENDING",
    val retryCount: Int = 0,
    val lastError: String? = null
)
