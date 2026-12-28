package com.saurabh.artifact.data.local

import androidx.room.Entity
import androidx.room.PrimaryKey

@Entity(tableName = "current_user_profile")
data class UserLocalEntity(
    @PrimaryKey val id: String,
    val anonymousId: String,
    val anonymousName: String,
    val anonymousSigil: String,
    val sigilSeed: String,
    val sigilColor: String,
    val sigilConfigJson: String,
    val cachedProgressionCount: Int = 0,
    val lastUpdated: Long = System.currentTimeMillis(),
    val avatarConfigJson: String? = null,
    val followersCount: Long = 0,
    val followingCount: Long = 0,
    val artifactsCount: Long = 0
)
