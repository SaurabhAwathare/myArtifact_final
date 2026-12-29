package com.saurabh.artifact.ui.components

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.saurabh.artifact.model.SigilConfig
import com.saurabh.artifact.ui.avatar.renderer.AvatarAnimationState
import com.saurabh.artifact.ui.avatar.renderer.AvatarRendererFactory

@Composable
fun ArtifactAvatar(
    modifier: Modifier = Modifier,
    config: SigilConfig = SigilConfig(),
    avatarConfig: SigilConfig? = null,
    sigilConfig: SigilConfig = avatarConfig ?: config,
    sigilSeed: String = "",
    size: Dp = 40.dp,
    contentDescription: String? = null,
) {
    val effectiveConfig = remember(sigilConfig, sigilSeed) {
        if (sigilSeed.isNotBlank() && sigilConfig.seed.isBlank()) {
            sigilConfig.copy(seed = sigilSeed)
        } else {
            sigilConfig
        }
    }

    val renderer = remember(effectiveConfig) {
        AvatarRendererFactory.getRenderer(effectiveConfig)
    }

    Box(
        modifier = modifier
            .size(size)
            .clip(CircleShape),
    ) {
        Canvas(modifier = Modifier.size(size)) {
            with(renderer) {
                render(effectiveConfig, AvatarAnimationState())
            }
        }
    }
}
