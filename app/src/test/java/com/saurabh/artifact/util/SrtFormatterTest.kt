package com.saurabh.artifact.util

import com.saurabh.artifact.model.TranscriptSegment
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SrtFormatterTest {

    @Test
    fun `format should generate valid SRT string`() {
        val segments = listOf(
            TranscriptSegment(id = "s1", startMs = 0L, endMs = 2500L, text = "Hello world"),
            TranscriptSegment(id = "s2", startMs = 2500L, endMs = 5000L, text = "This is a test reflection")
        )

        val srtOutput = SrtFormatter.format(segments)

        assertTrue(srtOutput.contains("1"))
        assertTrue(srtOutput.contains("00:00:00,000 --> 00:00:02,500"))
        assertTrue(srtOutput.contains("Hello world"))
        assertTrue(srtOutput.contains("2"))
        assertTrue(srtOutput.contains("00:00:02,500 --> 00:00:05,000"))
        assertTrue(srtOutput.contains("This is a test reflection"))
    }

    @Test
    fun `segmentLine should split long text cleanly at maxChars threshold`() {
        val longText = "This is a very long reflection text that should be split into multiple shorter subtitle lines for better readability."
        val lines = SrtFormatter.segmentLine(longText, maxChars = 30)

        assertTrue(lines.size > 1)
        lines.forEach { line ->
            assertTrue("Line length should not exceed 30 chars", line.length <= 30)
        }
    }
}
