package com.saurabh.artifact.ui.avatar

import com.saurabh.artifact.model.SigilConfig
import com.saurabh.artifact.ui.avatar.renderer.AuricRenderer
import com.saurabh.artifact.ui.avatar.renderer.AvatarRendererFactory
import com.saurabh.artifact.ui.avatar.renderer.CartoonRenderer
import com.saurabh.artifact.ui.avatar.renderer.GeometricSigilRenderer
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
    fun `AvatarRendererFactory should select GeometricSigilRenderer for geometric style`() {
        val config = SigilConfig(
            seed = "test_sigil",
            style = com.saurabh.artifact.model.sigil.SigilStyle.GEOMETRIC
        )
        val renderer = AvatarRendererFactory.getRenderer(config)
        assertTrue("Expected GeometricSigilRenderer for GEOMETRIC style", renderer is GeometricSigilRenderer)
    }

    @Test
    fun `AvatarRendererFactory should default to AuricRenderer for abstract seed`() {
        val config = SigilConfig(
            seed = "abstract_aura_seed",
            style = com.saurabh.artifact.model.sigil.SigilStyle.ORGANIC
        )
        val renderer = AvatarRendererFactory.getRenderer(config)
        assertTrue("Expected AuricRenderer for organic abstract aura", renderer is AuricRenderer)
    }
}
