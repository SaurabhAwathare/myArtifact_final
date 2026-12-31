package com.saurabh.artifact.domain.prompt

import com.saurabh.artifact.model.PromptCategory
import com.saurabh.artifact.model.PromptSelectionResult
import com.saurabh.artifact.model.ReflectionPrompt
import io.mockk.*
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test

class GetReflectionPromptUseCaseTest {

    private val reflectionPromptManager = mockk<ReflectionPromptManager>()
    private lateinit var useCase: GetReflectionPromptUseCase

    @Before
    fun setup() {
        useCase = GetReflectionPromptUseCase(reflectionPromptManager)
    }

    @Test
    fun `invoke calls ReflectionPromptManager`() = runTest {
        val emotion = "Joy"
        val context = "I had a great day at the park"
        val prompt = ReflectionPrompt(id = "p1", question = "What made it great?", category = PromptCategory.GENERAL)
        
        coEvery { reflectionPromptManager.getSmartReflectionPrompt(5, "Joy", context, any()) } returns prompt
        
        val result = useCase.invoke(progressionCount = 5, emotion = emotion, context = context)

        assertEquals(prompt, result.prompt)
        coVerify(exactly = 1) { reflectionPromptManager.getSmartReflectionPrompt(5, "Joy", context, any()) }
    }

    @Test
    fun `getPromptForBatch calls reflectionPromptManager getPromptForBatch`() = runTest {
        val prompt = ReflectionPrompt(id = "B1_001", question = "Batch 1 Q", category = PromptCategory.GENERAL, batchNumber = 1)
        val selectionResult = PromptSelectionResult.Success(prompt, 1)

        coEvery { reflectionPromptManager.getPromptForBatch("user_123", 1) } returns selectionResult

        val result = useCase.getPromptForBatch("user_123", 1)

        assertEquals(selectionResult, result.selectionResult)
        coVerify(exactly = 1) { reflectionPromptManager.getPromptForBatch("user_123", 1) }
    }
}
