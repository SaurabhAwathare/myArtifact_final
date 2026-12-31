package com.saurabh.artifact.worker

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import com.saurabh.artifact.repository.SettingsRepository
import com.saurabh.artifact.util.NotificationEngine
import com.saurabh.artifact.util.NotificationHelper
import androidx.hilt.work.HiltWorker
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import kotlinx.coroutines.flow.first

/**
 * A periodic worker that sends gentle, daily reflection reminders.
 * Part of the emotionally intelligent engagement infrastructure.
 */
@OptIn(UnstableApi::class)
@HiltWorker
class ReminderWorker @AssistedInject constructor(
    @Assisted context: Context,
    @Assisted workerParams: WorkerParameters,
    private val settingsRepository: SettingsRepository
) : CoroutineWorker(context, workerParams) {

    override suspend fun doWork(): Result {
        // 0. Check user preferences
        val settings = settingsRepository.userSettings.first()
        if (!settings.notificationsEnabled || !settings.smartRemindersEnabled) {
            return Result.success()
        }

        // 1. Retrieve emotional context (Mocked for now)
        val emotion = getUserDominantEmotion()

        // 2. Generate personalized, empathetic copy
        val (title, message) = NotificationEngine.generateMessage(
            emotion = emotion,
            safetyLevel = "LOW"
        )

        // 3. Show the non-intrusive reminder
        NotificationHelper.showReminderNotification(applicationContext, title, message)
        
        return Result.success()
    }

    /**
     * Placeholder: In production, this will pull from the EmotionProfiler/Repository.
     */
    private fun getUserDominantEmotion(): String {
        return listOf("Anxiety", "Sadness", "Joy", "Anger", "Peace").random()
    }
}
