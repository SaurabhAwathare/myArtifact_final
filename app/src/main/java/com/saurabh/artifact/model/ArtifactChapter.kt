package com.saurabh.artifact.model

import kotlinx.serialization.Serializable

@Serializable
data class ArtifactChapter(
    val title: String,
    val startTimeMs: Long,
    val promptId: String? = null,
)
