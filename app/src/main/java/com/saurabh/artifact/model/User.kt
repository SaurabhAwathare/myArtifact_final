package com.saurabh.artifact.model

import com.google.firebase.Timestamp
import com.google.firebase.firestore.PropertyName
import com.google.firebase.firestore.ServerTimestamp
import com.saurabh.artifact.model.avatar.AvatarConfiguration

/**
 * Domain representation of a user profile in Artifact.
 * Designed for Firestore mapping and offline persistence.
 */
data class User(
    val id: String = "",
    val anonymousId: String = "", // Short ID like usr_9F3A2
    val anonymousName: String = "",
    val anonymousSigil: String = "", // Added for soft uniqueness
    val sigilSeed: String = "",
    val sigilColor: String = "#FFD700",
    val sigilConfig: SigilConfig = SigilConfig(),
    val emotionalProfile: String = "Quiet Observer",
    @get:PropertyName("isAnonymous")
    val isAnonymous: Boolean = true,
    val dominantEmotion: String? = null,
    val usernameUpdatedAt: Timestamp? = null,
    @ServerTimestamp val createdAt: Timestamp? = null,
    
    // Resonance & Profile
    val bio: String = "",
    val resonanceInCount: Long = 0,
    val resonanceOutCount: Long = 0,
    val followersCount: Long = 0, // Keep for backward compatibility/migration
    val followingCount: Long = 0, // Keep for backward compatibility/migration
    val artifactsCount: Long = 0,
    val totalContributions: Long = 0,
    val lastPromptId: String = "",
    val identityMetadata: IdentityMetadata = IdentityMetadata(),
    val schemaVersion: Int = 2,
    val avatarConfig: AvatarConfiguration? = null
) {
    val personaId: String get() = anonymousId

    /**
     * Derives the user's current dominant emotion based on interaction history.
     */
    fun deriveDominantEmotion(privateSettings: UserPrivateSettings? = null): String? {
        val prefs = privateSettings?.emotionPreferences ?: emptyMap()
        return prefs.maxByOrNull { it.value }?.key
    }
}

/**
 * Metadata tracking identity changes for abuse prevention and privacy protection.
 */
data class IdentityMetadata(
    val lastIdentityChangeAt: Timestamp? = null,
    val identityChangeCount30Days: Int = 0,
    val emergencyResetCount: Int = 0,
    val identityResetVersion: Long = 0,
    val lastCompletedIdentityVersion: Long = 0,
    val resetStartedAt: Timestamp? = null,
    val resetCompletedAt: Timestamp? = null,
    val isIdentitySyncPending: Boolean = false
)
