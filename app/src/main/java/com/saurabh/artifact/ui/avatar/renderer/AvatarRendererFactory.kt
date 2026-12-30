package com.saurabh.artifact.ui.avatar.renderer

import com.saurabh.artifact.model.SigilConfig

/**
 * Factory providing the appropriate procedural renderer based on configuration.
 */
object AvatarRendererFactory {
    private val auricRenderer = AuricRenderer()
    private val cartoonRenderer = CartoonRenderer()
    private val geometricRenderer = GeometricSigilRenderer()

    fun getRenderer(config: SigilConfig): AvatarRenderer {
        return when {
            config.faceShape.isNotBlank() || config.skinTone.isNotBlank() || config.hairStyle.isNotBlank() -> cartoonRenderer
            config.style.name.equals("GEOMETRIC", ignoreCase = true) || config.style.name.equals("MINIMAL", ignoreCase = true) -> geometricRenderer
            else -> auricRenderer
        }
    }
}
