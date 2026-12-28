package com.saurabh.artifact.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.saurabh.artifact.model.SigilConfig

@Composable
fun ArtifactAvatar(
    modifier: Modifier = Modifier,
    config: SigilConfig = SigilConfig(),
    avatarConfig: SigilConfig? = null,
    sigilConfig: SigilConfig = avatarConfig ?: config,
    sigilSeed: String = "",
    size: Dp = 40.dp,
    contentDescription: String? = null
) {
    Box(
        modifier = modifier
            .size(size)
            .clip(CircleShape)
            .background(Color(0xFF4A90E2))
    )
}
