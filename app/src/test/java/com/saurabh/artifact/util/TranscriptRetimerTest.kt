package com.saurabh.artifact.util

import com.saurabh.artifact.model.TranscriptSegment
import org.junit.Assert.assertEquals
import org.junit.Test

class TranscriptRetimerTest {

    @Test
    fun `retimeTranscript should adjust timestamps after removing a segment`() {
        val segments = listOf(
            TranscriptSegment(id = "s1", startMs = 0L, endMs = 2000L, text = "First segment"),
            TranscriptSegment(id = "s2", startMs = 2000L, endMs = 5000L, text = "Removed segment"),
            TranscriptSegment(id = "s3", startMs = 5000L, endMs = 8000L, text = "Third segment")
        )

        val retimed = TranscriptRetimer.retimeTranscript(segments, removedSegmentIds = setOf("s2"))

        assertEquals(2, retimed.size)
        assertEquals("s1", retimed[0].id)
        assertEquals(0L, retimed[0].startMs)
        assertEquals(2000L, retimed[0].endMs)

        assertEquals("s3", retimed[1].id)
        assertEquals(2000L, retimed[1].startMs) // 5000 - 3000ms removed
        assertEquals(5000L, retimed[1].endMs)  // 8000 - 3000ms removed
    }
}
