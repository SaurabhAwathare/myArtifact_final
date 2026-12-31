package com.saurabh.artifact.repository

import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.saurabh.artifact.diagnostics.ArtifactLogger
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.diagnostics.LogKeys
import com.saurabh.artifact.model.AppError
import com.saurabh.artifact.model.FeedbackType
import com.saurabh.artifact.service.PersonalizationEngine
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Handles all user engagement, playback recording, and personalization signals.
 * This repository owns the interaction data that drives the Artifact personalization loop.
 */
@Singleton
class ArtifactEngagementRepository @Inject constructor(
    private val firestore: FirebaseFirestore,
    private val personalizationEngine: dagger.Lazy<PersonalizationEngine>,
    private val settingsRepository: dagger.Lazy<SettingsRepository>,
    private val diagnosticLogger: DiagnosticLogger
) {

    /**
     * Records a playback event for an artifact.
     * Updates local personalization state and remote emotion preferences if consent is given.
     */
    suspend fun recordPlay(userId: String?, artifactId: String, emotion: String): Result<Unit> = withContext(Dispatchers.IO) {
        if (emotion.isEmpty()) return@withContext Result.success(Unit)
        
        try {
            ArtifactLogger.d(DiagnosticCategory.RESONANCE, "PLAY_RECORD_STARTED", mapOf(LogKeys.ARTIFACT_ID to artifactId))
            
            val hasConsent = settingsRepository.get().userSettings.first().dataCollectionConsent

            // 1. Persist locally for immediate personalization (AppSearch) if consent given
            if (hasConsent) {
                personalizationEngine.get().recordInteraction(emotion)
            }

            // 2. Persist to Firestore if authenticated AND consent given
            if (userId == null || !hasConsent) return@withContext Result.success(Unit)

            // [REMOVED - Phase 2.15C.3.1]: Legacy unqualified daily play event recording to artifact_plays is eliminated.
            // Qualified play events are now durably tracked via QualifiedPlaySessionTracker and persisted locally to Room
            // upon reaching the 10,000 ms elapsed listening threshold.

            // Update user preferences (Private Signal)
            val settingsRef = firestore.collection("users").document(userId)
                .collection("private").document("settings")
            
            firestore.runTransaction { transaction ->
                val settingsDoc = transaction[settingsRef]
                if (settingsDoc.exists()) {
                    @Suppress("UNCHECKED_CAST")
                    val currentPrefs = settingsDoc["emotionPreferences"] as? Map<String, Long> ?: emptyMap()
                    val newCount = (currentPrefs[emotion] ?: 0L) + 1
                    val newPrefs = currentPrefs.toMutableMap().apply { put(emotion, newCount) }
                    
                    transaction.update(settingsRef, mapOf(
                        "emotionPreferences" to newPrefs,
                        "lastActivityTimestamp" to FieldValue.serverTimestamp()
                    ))

                    // Optional: Sync derived dominant emotion back to public profile for coarse personalization
                    // Only if it actually changes.
                    val newDominant = newPrefs.maxByOrNull { it.value }?.key
                    if (newDominant != null) {
                        val userRef = firestore.collection("users").document(userId)
                        transaction.update(userRef, "dominantEmotion", newDominant)
                    }
                }
            }.await()
            
            ArtifactLogger.i(DiagnosticCategory.RESONANCE, "PLAY_RECORD_SUCCESS", mapOf(LogKeys.ARTIFACT_ID to artifactId))
            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.RESONANCE, "PLAY_RECORD_FAILED", mapOf("emotion" to emotion, LogKeys.ARTIFACT_ID to artifactId), e)
            Result.failure(AppError.from(e))
        }
    }

    /**
     * Submits private feedback that is hidden from the public and the author.
     * Used for personalization and safety monitoring.
     */
    suspend fun submitPrivateFeedback(
        artifactId: String,
        userId: String,
        type: FeedbackType
    ): Result<Unit> = withContext(Dispatchers.IO) {
        return@withContext try {
            com.saurabh.artifact.diagnostics.ArtifactLogger.i(DiagnosticCategory.FIRESTORE, "PRIVATE_FEEDBACK_STARTED", mapOf(LogKeys.ARTIFACT_ID to artifactId, "type" to type.name))

            val artifactDoc = try {
                firestore.collection("artifacts").document(artifactId).get().await()
            } catch (e: Exception) {
                null
            }
            val creatorId = artifactDoc?.getString("userId") ?: artifactDoc?.getString("authorId") ?: ""
            if (creatorId.isBlank()) {
                diagnosticLogger.warn(DiagnosticCategory.FIRESTORE, "MISSING_CREATOR_ID_ON_FEEDBACK", mapOf(LogKeys.ARTIFACT_ID to artifactId))
            }

            val feedbackId = "${userId}_${artifactId}_${type.name}"
            val feedbackRef = firestore.collection("feedback_private").document(feedbackId)

            firestore.runTransaction { transaction ->
                val feedbackData = mutableMapOf<String, Any>(
                    "userId" to userId,
                    "artifactId" to artifactId,
                    "type" to type.name,
                    "createdAt" to FieldValue.serverTimestamp()
                )
                if (creatorId.isNotBlank()) {
                    feedbackData["creatorId"] = creatorId
                }
                transaction[feedbackRef] = feedbackData
            }.await()

            com.saurabh.artifact.diagnostics.ArtifactLogger.i(DiagnosticCategory.FIRESTORE, "PRIVATE_FEEDBACK_SUCCESS", mapOf(LogKeys.ARTIFACT_ID to artifactId, "type" to type.name))
            
            // Trigger local re-ranking if it's "Not for me"
            if (type == FeedbackType.NOT_FOR_ME) {
                val hasConsent = settingsRepository.get().userSettings.first().dataCollectionConsent
                if (hasConsent) {
                    val emotion = artifactDoc?.getString("emotion") ?: ""
                    if (emotion.isNotEmpty()) {
                        personalizationEngine.get().recordInteraction(emotion, weight = -1.0f)
                    }
                    if (creatorId.isNotBlank()) {
                        personalizationEngine.get().recordCreatorInteraction(creatorId, weight = -1.0f)
                    }
                }
            }

            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(
                DiagnosticCategory.FIRESTORE, 
                "PRIVATE_FEEDBACK_FAILED", 
                mapOf(LogKeys.ARTIFACT_ID to artifactId, "type" to type.name), 
                e
            )
            Result.failure(e)
        }
    }
}
