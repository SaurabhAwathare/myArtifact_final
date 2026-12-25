package com.saurabh.artifact.navigation

import kotlinx.serialization.Serializable

/**
 * Type-safe navigation routes using Kotlin Serialization.
 */

@Serializable
sealed interface Route

// --- Auth Routes ---

@Serializable
object Onboarding : Route

@Serializable
object Login : Route

@Serializable
object IdentityReveal : Route

@Serializable
data class MnemonicReveal(val originDraftId: String? = null) : Route

// --- Main / Feed Routes ---

@Serializable
object Home : Route

@Serializable
object Feed : Route

@Serializable
object Notifications : Route

// --- Profile Routes ---

@Serializable
data class Profile(
    val userId: String? = null,
    val personaId: String? = null
) : Route

@Serializable
data class ResonanceList(
    val userId: String? = null, 
    val type: String? = null, 
    val artifactId: String? = null,
    val isOwner: Boolean = false,
    val title: String? = "Resonators"
) : Route

@Serializable
object Settings : Route

@Serializable
object MyQuestionBank : Route

@Serializable
object DebugMenu : Route

@Serializable
object Moderation : Route

@Serializable
object IdentitySelection : Route

@Serializable
object AvatarCreator : Route

// --- Recording Routes ---

@Serializable
object DraftList : Route

@Serializable
data class DraftEdit(val draftId: String) : Route

@Serializable
data class PreRecordingWarning(
    val promptId: String? = null,
    val prompt: String? = null
) : Route

@Serializable
data class InstantRecord(
    val promptId: String? = null,
    val prompt: String? = null
) : Route

@Serializable
data class IncomingArtifact(
    val artifactId: String,
    val source: com.saurabh.artifact.model.PlaybackSource = com.saurabh.artifact.model.PlaybackSource.DEEP_LINK,
    val recipientId: String? = null,
    val actorId: String? = null
)

@Serializable
data class PostRecordingDecision(val draftId: String) : Route

@Serializable
data class PublishApproval(val draftId: String) : Route

@Serializable
data class PublishPreparation(val draftId: String) : Route

@Serializable
data class PublishingStudio(val draftId: String) : Route
