package com.saurabh.artifact.ui.avatar.creator

import androidx.compose.runtime.Composable
import com.saurabh.artifact.ui.avatar.AvatarEditorScreen

@Composable
fun AvatarCreatorScreen(
    onNavigateBack: () -> Unit = {}
) {
    AvatarEditorScreen(
        onBack = onNavigateBack,
        onComplete = onNavigateBack
    )
}
