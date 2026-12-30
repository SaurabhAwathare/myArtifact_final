package com.saurabh.artifact.repository

import android.content.Context
import com.saurabh.artifact.data.local.PromptDao
import com.saurabh.artifact.data.local.PromptEntity
import com.saurabh.artifact.data.local.UserConsumedPromptDao
import com.saurabh.artifact.model.EmotionalTone
import com.saurabh.artifact.model.PromptCategory
import dagger.Lazy
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class PersonalQuestionBankTest {

    private val promptDao = mockk<PromptDao>(relaxed = true)
    private val userConsumedPromptDao = mockk<UserConsumedPromptDao>(relaxed = true)
    private val context = mockk<Context>(relaxed = true)
    private val settingsRepository = mockk<SettingsRepository>(relaxed = true)

    private lateinit var promptRepository: PromptRepository

    @Before
    fun setup() {
        promptRepository = PromptRepository(
            promptDao = Lazy { promptDao },
            userConsumedPromptDao = Lazy { userConsumedPromptDao },
            context = context,
            settingsRepository = Lazy { settingsRepository }
        )
    }

    @Test
    fun `addPersonalQuestion should reject blank question`() = runTest {
        val result = promptRepository.addPersonalQuestion("user_1", "   ")
        assertTrue(result.isFailure)
        assertEquals("Question text cannot be empty", result.exceptionOrNull()?.message)
    }

    @Test
    fun `addPersonalQuestion should reject when 50 questions limit reached`() = runTest {
        coEvery { promptDao.getPersonalPromptsCount() } returns 50

        val result = promptRepository.addPersonalQuestion("user_1", "What is my goal today?")
        assertTrue(result.isFailure)
        assertTrue(result.exceptionOrNull()?.message?.contains("50 max") == true)
    }

    @Test
    fun `addPersonalQuestion should insert valid custom prompt`() = runTest {
        coEvery { promptDao.getPersonalPromptsCount() } returns 2
        coEvery { promptDao.getFavoritePrompts() } returns flowOf(emptyList())

        val result = promptRepository.addPersonalQuestion("user_1", "What am I grateful for?")
        assertTrue(result.isSuccess)
        val prompt = result.getOrNull()
        assertEquals("What am I grateful for?", prompt?.question)
        assertTrue(prompt?.id?.startsWith("custom_") == true)

        coVerify { promptDao.insertPrompts(match { it.first().question == "What am I grateful for?" }) }
    }

    @Test
    fun `deletePersonalQuestion should trigger fallback to DEFAULT when remaining count is zero`() = runTest {
        val customPrompt = PromptEntity(
            id = "custom_123",
            question = "Custom question",
            category = PromptCategory.GENERAL,
            tone = EmotionalTone.REFLECTIVE,
            isFavorite = true
        )
        coEvery { promptDao.getPromptById("custom_123") } returns customPrompt
        coEvery { promptDao.deletePersonalPromptById("custom_123") } returns 1
        coEvery { promptDao.getPersonalPromptsCount() } returns 0

        val result = promptRepository.deletePersonalQuestion("user_1", "custom_123")
        assertTrue(result.isSuccess)
        assertEquals(0, result.getOrNull())

        coVerify { settingsRepository.setQuestionSource("DEFAULT") }
    }
}
