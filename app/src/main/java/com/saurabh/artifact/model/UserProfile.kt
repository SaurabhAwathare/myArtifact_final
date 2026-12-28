package com.saurabh.artifact.model

import com.saurabh.artifact.model.avatar.AvatarConfiguration

/**
 * Represents the local, anonymous identity of the user.
 * This is the primary identity marker used before/during anonymous sessions.
 */
data class UserProfile(
    val anonymousId: String,
    val username: String = "Quiet Presence",
    val sigil: String = "",
    val sigilSeed: String = "",
    val sigilColor: String = "#FFD700",
    val sigilConfig: SigilConfig = SigilConfig(),
    val isAnonymous: Boolean = true,
    val resonanceInCount: Long = 0,
    val resonanceOutCount: Long = 0,
    val followersCount: Long = 0,
    val followingCount: Long = 0,
    val artifactsCount: Long = 0,
    val avatarConfig: AvatarConfiguration? = null
) {
    val personaId: String get() = anonymousId
}
