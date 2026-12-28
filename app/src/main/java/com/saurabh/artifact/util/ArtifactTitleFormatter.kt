package com.saurabh.artifact.util

object ArtifactTitleFormatter {
    operator fun invoke(title: String?): String = format(title)
    fun format(title: String?, fallbackTitle: String? = null): String {
        return title?.ifBlank { fallbackTitle ?: "Untitled Artifact" } ?: fallbackTitle ?: "Untitled Artifact"
    }
    fun formatTitle(title: String?, episodeNumber: Long? = null, fallbackTitle: String? = null): String {
        return format(title, fallbackTitle)
    }
}
