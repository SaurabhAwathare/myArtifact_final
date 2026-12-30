package com.saurabh.artifact.util

import com.saurabh.artifact.model.TranscriptSegment

object TranscriptRetimer {

    /**
     * Recalculates timestamps for all segments after a set of removal or edit operations.
     */
    fun retimeTranscript(
        originalSegments: List<TranscriptSegment>,
        removedSegmentIds: Set<String>
    ): List<TranscriptSegment> {
        if (removedSegmentIds.isEmpty()) return originalSegments

        val remainingSegments = originalSegments.filter { it.id !in removedSegmentIds }
        val sortedSegments = remainingSegments.sortedBy { it.startMs }

        val removedIntervals = originalSegments
            .filter { it.id in removedSegmentIds }
            .map { it.startMs to it.endMs }
            .sortedBy { it.first }

        return sortedSegments.map { segment ->
            val shiftForThisSegment = calculateShift(segment.startMs, removedIntervals)
            segment.copy(
                startMs = (segment.startMs - shiftForThisSegment).coerceAtLeast(0L),
                endMs = (segment.endMs - shiftForThisSegment).coerceAtLeast(0L)
            )
        }
    }

    private fun calculateShift(originalTime: Long, removedIntervals: List<Pair<Long, Long>>): Long {
        var totalShift = 0L
        for (interval in removedIntervals) {
            if (interval.second <= originalTime) {
                totalShift += (interval.second - interval.first)
            } else if (interval.first < originalTime) {
                totalShift += (originalTime - interval.first)
            }
        }
        return totalShift
    }
}
