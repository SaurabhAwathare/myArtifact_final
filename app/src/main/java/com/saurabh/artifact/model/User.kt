package com.saurabh.artifact.model

import com.google.firebase.Timestamp
import com.google.firebase.firestore.Exclude
import com.google.firebase.firestore.IgnoreExtraProperties
import com.google.firebase.firestore.PropertyName
import com.google.firebase.firestore.ServerTimestamp
import com.saurabh.artifact.model.avatar.AvatarConfiguration
import com.saurabh.artifact.util.SecureString

/**
 * Represents the public profile of a user.
 * 
 * NOTE: Sensitive account fields (email, realName, fcmToken, isAdmin, accountStatus) 
 * have been migrated to [UserPrivateSettings] under the users/{uid}/private/settings 
 * sub-collection to ensure strict privacy and simplified security rules.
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

    // Public Stats
    val artifactsCount: Long = 0,
    val totalContributions: Long = 0,
    val lastPromptId: String = "",
    val identityMetadata: IdentityMetadata = IdentityMetadata(),
    val schemaVersion: Int = 2,
    val avatarConfig: AvatarConfiguration? = null
) {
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
    val resetCompletedAt: Timestamp? = null
) {
    /**
     * Helper to determine if a privacy synchronization is currently pending.
     */
    @get:Exclude
    val isIdentitySyncPending: Boolean
        get() = identityResetVersion > lastCompletedIdentityVersion
}

/**
 * Sensitive data stored in users/{uid}/private/settings
 * This is NEVER exposed to other users via Firestore rules.
 */
@IgnoreExtraProperties
data class UserPrivateSettings(
    @get:Exclude @set:Exclude
    var secureEmail: SecureString = SecureString.empty(),
    @get:Exclude @set:Exclude
    var secureRealName: SecureString = SecureString.empty(),
    
    val fcmToken: String? = null,
    @get:PropertyName("isAdmin")
    val isAdmin: Boolean = false,
    val accountStatus: String = "ACTIVE", // ACTIVE, SHADOW_BANNED, BANNED
    val emotionPreferences: Map<String, Long> = emptyMap(),
    val lastActivityTimestamp: Timestamp? = null,
    val softStreakCount: Long = 0,
    val lastSeen: Timestamp? = null,
    val metadata: Map<String, Any> = emptyMap(),

    // One Active Device Per Account fields
    val activeSessionId: String? = null,
    val activeDeviceName: String? = null,
    val activeDeviceKeyId: String? = null,
    val activeDevicePublicKey: String? = null,
    val activeSessionCreatedAt: Timestamp? = null,
    val activeSessionUpdatedAt: Timestamp? = null,
    val lastTransferCorrelationId: String? = null,
    val lastTransferTimestamp: Timestamp? = null
) {
    // Firestore compatibility properties
    @get:PropertyName("email")
    @set:PropertyName("email")
    var email: String
        get() = secureEmail.toUnsecureString()
        set(value) { secureEmail = SecureString.fromString(value) }

    @get:PropertyName("realName")
    @set:PropertyName("realName")
    var realName: String
        get() = secureRealName.toUnsecureString()
        set(value) { secureRealName = SecureString.fromString(value) }
}
