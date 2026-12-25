package com.saurabh.artifact.domain.prompt

import com.saurabh.artifact.model.PromptCategory
import com.saurabh.artifact.model.PromptSelectionResult
import com.saurabh.artifact.model.ReflectionPrompt
import com.saurabh.artifact.service.AdManager
import com.saurabh.artifact.service.SafetyEvaluator
import com.saurabh.artifact.service.SafetyLevel
import com.saurabh.artifact.service.SafetyResult
import io.mockk.*
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class GetReflectionPromptUseCaseTest {

    private val reflectionPromptManager = mockk<ReflectionPromptManager>()
    private val safetyEvaluator = mockk<SafetyEvaluator>()
    private val adManager = mockk<AdManager>(relaxed = true)
    
    private lateinit var useCase: GetReflectionPromptUseCase

    @Before
    fun setup() {
        useCase = GetReflectionPromptUseCase(reflectionPromptManager, safetyEvaluator, adManager)
    }

    @Test
    fun `invoke with high risk context returns safety prompt immediately`() = runTest {
        // Arrange
        val context = "I want to end it all"
        val safetyPrompt = ReflectionPrompt(id = "safety", question = "Help is here", category = PromptCategory.GENERAL)
        val safetyResult = SafetyResult(
            level = SafetyLevel.HIGH,
            isCrisis = true,
            suggestedPrompt = safetyPrompt
        )
        
        // Mock combined input: "I want to end it all" (emotion is null)
        every { safetyEvaluator.evaluate("I want to end it all") } returns safetyResult
        
        // Act
        val result = useCase.invoke(progressionCount = 0, emotion = null, context = context)
        
        // Assert
        assertEquals(safetyPrompt, result.prompt)
        assertEquals(SafetyLevel.HIGH, result.safetyLevel)
        assertTrue(result.isCrisis)
        
        // Verify ReflectionPromptManager was NEVER called
        coVerify(exactly = 0) { reflectionPromptManager.getSmartReflectionPrompt(any(), any(), any(), any()) }
    }

    @Test
    fun `invoke with low risk context calls ReflectionPromptManager`() = runTest {
        // Arrange
        val emotion = "Joy"
        val context = "I had a great day at the park"
        val aiPrompt = ReflectionPrompt(id = "ai", question = "What made it great?", category = PromptCategory.AI_GUIDED)
        val safetyResult = SafetyResult(level = SafetyLevel.LOW, isCrisis = false)
        
        // Mock combined input: "Joy I had a great day at the park"
        every { safetyEvaluator.evaluate("Joy I had a great day at the park") } returns safetyResult
        coEvery { reflectionPromptManager.getSmartReflectionPrompt(5, "Joy", context, any()) } returns aiPrompt
        
        // Act
        val result = useCase.invoke(progressionCount = 5, emotion = emotion, context = context)
        
        // Assert
        assertEquals(aiPrompt, result.prompt)
        assertEquals(SafetyLevel.LOW, result.safetyLevel)
        assertEquals(false, result.isCrisis)
        
        // Verify ReflectionPromptManager WAS called with progressionCount
        coVerify(exactly = 1) { reflectionPromptManager.getSmartReflectionPrompt(5, "Joy", context, any()) }
    }

    @Test
    fun `invoke with crisis in emotion is caught even if context is safe`() = runTest {
        // Arrange
        val emotion = "suicidal"
        val context = "I am at the park"
        val safetyPrompt = ReflectionPrompt(id = "safety", question = "Help is here", category = PromptCategory.GENERAL)
        val safetyResult = SafetyResult(
            level = SafetyLevel.HIGH,
            isCrisis = true,
            suggestedPrompt = safetyPrompt
        )
        
        // Mock combined input: "suicidal I am at the park"
        every { safetyEvaluator.evaluate("suicidal I am at the park") } returns safetyResult
        
        // Act
        val result = useCase.invoke(progressionCount = 0, emotion = emotion, context = context)
        
        // Assert
        assertEquals(safetyPrompt, result.prompt)
        assertEquals(SafetyLevel.HIGH, result.safetyLevel)
        assertTrue(result.isCrisis)
        
        // Verify ReflectionPromptManager was NEVER called
        coVerify(exactly = 0) { reflectionPromptManager.getSmartReflectionPrompt(any(), any(), any(), any()) }
    }

    @Test
    fun `invoke with medium risk context and suggestion returns suggestion`() = runTest {
        // Arrange
        val context = "I feel so alone"
        val safetyPrompt = ReflectionPrompt(id = "safety_med", question = "Who can you reach out to?", category = PromptCategory.GENERAL)
        val safetyResult = SafetyResult(
            level = SafetyLevel.MEDIUM,
            isCrisis = false,
            suggestedPrompt = safetyPrompt
        )
        
        // Mock combined input: "I feel so alone" (emotion is null)
        every { safetyEvaluator.evaluate("I feel so alone") } returns safetyResult
        
        // Act
        val result = useCase.invoke(progressionCount = 0, emotion = null, context = context)
        
        // Assert
        assertEquals(safetyPrompt, result.prompt)
        assertEquals(SafetyLevel.MEDIUM, result.safetyLevel)
        
        // Verify ReflectionPromptManager was NEVER called because we had a suggestion
        coVerify(exactly = 0) { reflectionPromptManager.getSmartReflectionPrompt(any(), any(), any(), any()) }
    }

    @Test
    fun `getPromptForBatch with low risk calls reflectionPromptManager getPromptForBatch`() = runTest {
        val prompt = ReflectionPrompt(id = "B1_001", question = "Batch 1 Q", category = PromptCategory.GENERAL, batchNumber = 1)
        val selectionResult = PromptSelectionResult.Success(prompt, 1)
        val safetyResult = SafetyResult(level = SafetyLevel.LOW, isCrisis = false)

        every { safetyEvaluator.evaluate("") } returns safetyResult
        coEvery { reflectionPromptManager.getPromptForBatch("user_123", 1, any()) } returns selectionResult

        val result = useCase.getPromptForBatch("user_123", 1, currentPromptId = "B1_001")

        assertEquals(selectionResult, result.selectionResult)
        assertEquals(SafetyLevel.LOW, result.safetyLevel)
        assertEquals(false, result.isCrisis)
        coVerify(exactly = 1) { reflectionPromptManager.getPromptForBatch("user_123", 1, "B1_001") }
    }

    @Test
    fun `getPromptForBatch with crisis short-circuits safety prompt without calling manager`() = runTest {
        val safetyPrompt = ReflectionPrompt(id = "safety", question = "Help is here", category = PromptCategory.GENERAL)
        val safetyResult = SafetyResult(level = SafetyLevel.HIGH, isCrisis = true, suggestedPrompt = safetyPrompt)

        every { safetyEvaluator.evaluate("suicidal") } returns safetyResult

        val result = useCase.getPromptForBatch("user_123", 1, emotion = "suicidal")

        assertTrue(result.selectionResult is PromptSelectionResult.Success)
        val success = result.selectionResult as PromptSelectionResult.Success
        assertEquals(safetyPrompt, success.prompt)
        assertEquals(1, success.batchNumber)
        assertEquals(SafetyLevel.HIGH, result.safetyLevel)
        assertTrue(result.isCrisis)

        coVerify(exactly = 0) { reflectionPromptManager.getPromptForBatch(any(), any(), any()) }
    }

    @Test
    fun `getPromptForDiscovery with low risk calls reflectionPromptManager getPromptForDiscovery`() = runTest {
        val prompt = ReflectionPrompt(id = "B3_002", question = "Batch 3 Q", category = PromptCategory.GENERAL, batchNumber = 3)
        val selectionResult = PromptSelectionResult.Success(prompt, 3)
        val safetyResult = SafetyResult(level = SafetyLevel.LOW, isCrisis = false)

        every { safetyEvaluator.evaluate("") } returns safetyResult
        coEvery { reflectionPromptManager.getPromptForDiscovery("user_123", "B3_001") } returns selectionResult

        val result = useCase.getPromptForDiscovery("user_123", currentPromptId = "B3_001")

        assertEquals(selectionResult, result.selectionResult)
        assertEquals(SafetyLevel.LOW, result.safetyLevel)
        assertEquals(false, result.isCrisis)
        coVerify(exactly = 1) { reflectionPromptManager.getPromptForDiscovery("user_123", "B3_001") }
    }
}
