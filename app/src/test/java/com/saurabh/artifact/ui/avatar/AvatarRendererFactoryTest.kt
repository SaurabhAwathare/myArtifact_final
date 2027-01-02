package com.saurabh.artifact.ui.avatar

import com.saurabh.artifact.model.SigilConfig
import com.saurabh.artifact.ui.avatar.renderer.AvatarRendererFactory
import com.saurabh.artifact.ui.avatar.renderer.CartoonRenderer
import org.junit.Assert.assertTrue
import org.junit.Test

class AvatarRendererFactoryTest {

    @Test
    fun `AvatarRendererFactory should select CartoonRenderer when face features are configured`() {
        val config = SigilConfig(
            seed = "test_user",
            faceShape = "Round",
            skinTone = "#FFDBAC"
        )
        val renderer = AvatarRendererFactory.getRenderer(config)
        assertTrue("Expected CartoonRenderer for face features", renderer is CartoonRenderer)
    }

    @Test
    fun `AvatarRendererFactory should select CartoonRenderer for geometric style as sole official renderer`() {
        val config = SigilConfig(
            seed = "test_sigil",
            style = com.saurabh.artifact.model.sigil.SigilStyle.GEOMETRIC
        )
        val renderer = AvatarRendererFactory.getRenderer(config)
        assertTrue("Expected CartoonRenderer as sole official renderer", renderer is CartoonRenderer)
    }

    @Test
    fun `AvatarRendererFactory should default to CartoonRenderer for abstract seed`() {
        val config = SigilConfig(
            seed = "abstract_aura_seed",
            style = com.saurabh.artifact.model.sigil.SigilStyle.ORGANIC
        )
        val renderer = AvatarRendererFactory.getRenderer(config)
        assertTrue("Expected CartoonRenderer for abstract seed", renderer is CartoonRenderer)
    }

    @Test
    fun `AvatarRendererFactory should select CartoonRenderer for empty or default configuration`() {
        val config = SigilConfig.DEFAULT
        val renderer = AvatarRendererFactory.getRenderer(config)
        assertTrue("Expected CartoonRenderer for default configuration", renderer is CartoonRenderer)
    }
}
