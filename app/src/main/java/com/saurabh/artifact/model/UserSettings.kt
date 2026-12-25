package com.saurabh.artifact.model

import androidx.annotation.Keep
import com.google.firebase.firestore.Exclude
import com.google.firebase.firestore.IgnoreExtraProperties
import com.google.firebase.firestore.PropertyName

@Keep
enum class QuestionSource(val displayName: String, val description: String) {
    ARTIFACT_QUESTIONS("Artifact Questions", "Use the original curated Artifact question system"),
    MY_QUESTIONS("My Questions", "Use questions personally entered into My Question Bank")
}

@Keep
@IgnoreExtraProperties
data class UserSettings(
    @get:PropertyName("anonymousMode")
    @set:PropertyName("anonymousMode")
    var isAnonymousMode: Boolean = true,
    val notificationsEnabled: Boolean = true,
    val smartRemindersEnabled: Boolean = true,
    val emotionalSafetyEnabled: Boolean = true,
    val dataCollectionConsent: Boolean = false,
    val biometricLockEnabled: Boolean = false,
    val autoLockEnabled: Boolean = true,
    val stealthModeEnabled: Boolean = false,
    val preferredLanguage: String = "en",
    val lastSyncTimestamp: Long = 0L,
    @get:Exclude
    @set:Exclude
    var questionSource: QuestionSource = QuestionSource.ARTIFACT_QUESTIONS
) {
    // Empty constructor for Firestore
    constructor() : this(
        isAnonymousMode = true,
        notificationsEnabled = true,
        smartRemindersEnabled = true,
        emotionalSafetyEnabled = true,
        dataCollectionConsent = false,
        biometricLockEnabled = false,
        autoLockEnabled = true,
        stealthModeEnabled = false,
        preferredLanguage = "en",
        lastSyncTimestamp = 0L,
        questionSource = QuestionSource.ARTIFACT_QUESTIONS
    )
}
