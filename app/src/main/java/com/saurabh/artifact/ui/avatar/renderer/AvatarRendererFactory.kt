package com.saurabh.artifact.ui.avatar.renderer

import com.saurabh.artifact.model.SigilConfig

/**
 * Factory providing the Cartoon Avatar procedural renderer.
 * CartoonRenderer is established as the sole official avatar system.
 */
object AvatarRendererFactory {
    private val cartoonRenderer = CartoonRenderer()

    fun getRenderer(config: SigilConfig): AvatarRenderer {
        return cartoonRenderer
    }
}
