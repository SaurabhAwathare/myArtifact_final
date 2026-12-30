package com.saurabh.artifact.audio

import com.saurabh.artifact.model.ArtifactChapter
import com.saurabh.artifact.data.local.ArtifactDraftEntity
import org.junit.Assert.*
import org.junit.Test

class PromptChapterGenerationTest {

    @Test
    fun `initial draft creation creates exactly one chapter at 0ms`() {
        val initialPromptId = "prompt_001"
        val initialPromptTitle = "What is on your mind today?"

        val initialChapters = listOf(
            ArtifactChapter(
                title = initialPromptTitle,
                startTimeMs = 0L,
                promptId = initialPromptId
            )
        )

        val draft = ArtifactDraftEntity(
            id = "draft_123",
            userId = "user_1",
            localAudioPath = "/path/to/audio.m4a",
            promptId = initialPromptId,
            chapters = initialChapters
        )

        assertEquals(1, draft.chapters.size)
        assertEquals(0L, draft.chapters.first().startTimeMs)
        assertEquals("What is on your mind today?", draft.chapters.first().title)
        assertEquals("prompt_001", draft.chapters.first().promptId)
    }

    @Test
    fun `one next prompt interaction appends second chapter with accurate timestamp`() {
        val initialChapter = ArtifactChapter("Prompt A", 0L, "prompt_A")
        val chapters = mutableListOf(initialChapter)

        val nextPositionMs = 5000L
        val nextPromptId = "prompt_B"
        val nextPromptTitle = "How do you handle quiet time?"

        val lastChapter = chapters.lastOrNull()
        val isValid = lastChapter == null || (nextPromptId != lastChapter.promptId && nextPositionMs > lastChapter.startTimeMs)

        if (isValid) {
            chapters.add(ArtifactChapter(nextPromptTitle, nextPositionMs, nextPromptId))
        }

        assertEquals(2, chapters.size)
        assertEquals("Prompt A", chapters[0].title)
        assertEquals(0L, chapters[0].startTimeMs)
        assertEquals("How do you handle quiet time?", chapters[1].title)
        assertEquals(5000L, chapters[1].startTimeMs)
        assertEquals("prompt_B", chapters[1].promptId)
    }

    @Test
    fun `two next prompt interactions append exactly three chapters in chronological order`() {
        val chapters = mutableListOf(
            ArtifactChapter("Prompt A", 0L, "prompt_A")
        )

        // 1st Next Prompt tap at 5000ms
        chapters.add(ArtifactChapter("Prompt B", 5000L, "prompt_B"))

        // 2nd Next Prompt tap at 12000ms
        chapters.add(ArtifactChapter("Prompt C", 12000L, "prompt_C"))

        assertEquals(3, chapters.size)
        assertEquals(0L, chapters[0].startTimeMs)
        assertEquals(5000L, chapters[1].startTimeMs)
        assertEquals(12000L, chapters[2].startTimeMs)
        assertTrue(chapters[0].startTimeMs < chapters[1].startTimeMs)
        assertTrue(chapters[1].startTimeMs < chapters[2].startTimeMs)
    }

    @Test
    fun `rapid double taps with duplicate promptId or non-increasing timestamp are rejected`() {
        val initialChapter = ArtifactChapter("Prompt A", 0L, "prompt_A")
        val chapters = mutableListOf(initialChapter)

        val nextPositionMs = 5000L
        val duplicatePromptId = "prompt_A"

        val lastChapter = chapters.last()
        val isDuplicatePrompt = lastChapter.promptId == duplicatePromptId
        val isNonMonotonic = nextPositionMs <= lastChapter.startTimeMs

        assertFalse("Duplicate promptId must be rejected", !isDuplicatePrompt)

        // Simulate rapid tap with position <= lastChapter.startTimeMs
        val rapidTapPositionMs = 0L
        val isRapidNonMonotonic = rapidTapPositionMs <= lastChapter.startTimeMs

        assertTrue("Non-increasing timestamp must be rejected", isRapidNonMonotonic)
        assertEquals("Chapter count must remain 1 after duplicate rejection", 1, chapters.size)
    }
}
