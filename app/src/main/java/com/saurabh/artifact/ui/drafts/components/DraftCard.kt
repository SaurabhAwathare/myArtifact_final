package com.saurabh.artifact.ui.drafts.components

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

@Composable
fun DraftCard(
    modifier: Modifier = Modifier,
    draftWithUpload: Any? = null,
    draft: Any? = null,
    isPlaying: Boolean = false,
    isBuffering: Boolean = false,
    playbackProgress: Float = 0f,
    onPlayPauseClick: () -> Unit = {},
    onClick: () -> Unit = {},
    onEdit: () -> Unit = {},
    onPublish: () -> Unit = {},
    onDelete: () -> Unit = {},
    onRetryProcessing: () -> Unit = {},
    onCardClick: () -> Unit = {},
    onPublishClick: () -> Unit = {},
    onDiscardClick: () -> Unit = {}
) {
    Box(modifier = modifier.padding(8.dp))
}

@Composable
fun PublishingDraftCard(
    modifier: Modifier = Modifier,
    draftWithUpload: Any? = null,
    draft: Any? = null,
    onRetry: () -> Unit = {},
    onCancel: () -> Unit = {},
    onCardClick: () -> Unit = {},
    onRetryClick: () -> Unit = {},
    onCancelClick: () -> Unit = {}
) {
    Box(modifier = modifier.padding(8.dp))
}
