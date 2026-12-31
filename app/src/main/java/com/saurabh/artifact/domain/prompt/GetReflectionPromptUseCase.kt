package com.saurabh.artifact.domain.prompt

import com.saurabh.artifact.model.PromptSelectionResult
import com.saurabh.artifact.model.ReflectionPrompt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import javax.inject.Inject

data class PromptResult(
    val prompt: ReflectionPrompt?,
)

data class SessionPromptResult(
    val selectionResult: PromptSelectionResult,
)

class GetReflectionPromptUseCase @Inject constructor(
    private val reflectionPromptManager: ReflectionPromptManager,
) {
    /**
     * Account-scoped session prompt selection.
     */
    suspend fun getPromptForSession(
        userId: String,
        startBatchNumber: Int = 1,
        emotion: String? = null,
        context: String? = null,
    ): SessionPromptResult = withContext(Dispatchers.Default) {
        val selectionResult = reflectionPromptManager.getNextPromptForUser(
            userId = userId,
            startBatchNumber = startBatchNumber
        )

        SessionPromptResult(
            selectionResult = selectionResult,
        )
    }

    /**
     * Batch-locked prompt selection.
     * Does not advance session progression or consume the prompt.
     */
    suspend fun getPromptForBatch(
        userId: String,
        batchNumber: Int,
        emotion: String? = null,
        context: String? = null,
    ): SessionPromptResult = withContext(Dispatchers.Default) {
        val selectionResult = reflectionPromptManager.getPromptForBatch(
            userId = userId,
            batchNumber = batchNumber
        )

        SessionPromptResult(
            selectionResult = selectionResult,
        )
    }

    suspend operator fun invoke(
        progressionCount: Int,
        emotion: String?,
        context: String?,
    ): PromptResult = withContext(Dispatchers.Default) {
        val prompt = reflectionPromptManager.getSmartReflectionPrompt(
            progressionCount = progressionCount,
            emotion = emotion,
            context = context,
            timeOfDay = getTimeOfDayContext(),
        )

        PromptResult(
            prompt = prompt,
        )
    }

    private fun getTimeOfDayContext(): String {
        return when (java.util.Calendar.getInstance()[java.util.Calendar.HOUR_OF_DAY]) {
            in 5..11 -> "Morning"
            in 12..16 -> "Afternoon"
            in 17..21 -> "Evening"
            else -> "Night"
        }
    }
}
