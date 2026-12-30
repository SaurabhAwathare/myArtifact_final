package com.saurabh.artifact.ui.avatar.renderer

import androidx.compose.ui.graphics.drawscope.DrawScope
import com.saurabh.artifact.model.SigilConfig

/**
 * Interface for procedural avatar rendering on a Compose Canvas.
 */
interface AvatarRenderer {
    fun DrawScope.render(config: SigilConfig, animationState: AvatarAnimationState)
}
