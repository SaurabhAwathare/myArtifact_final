package com.saurabh.artifact.ui.notifications

class NotificationVisibilityTracker(
    private val dwellDurationMs: Long = 500L
) {
    fun onViewportItemsChanged(qualifyingIds: Set<String>, now: Long): Set<String> {
        return qualifyingIds
    }
}
