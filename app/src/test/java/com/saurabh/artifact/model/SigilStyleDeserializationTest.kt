package com.saurabh.artifact.model

import com.saurabh.artifact.model.sigil.SigilPalette
import com.saurabh.artifact.model.sigil.SigilStyle
import com.saurabh.artifact.model.sigil.SigilVariant
import org.junit.Assert.assertEquals
import org.junit.Test

class SigilStyleDeserializationTest {

    @Test
    fun `SigilStyle enum contains all expected values including OUTLINE and FILLED`() {
        val styles = SigilStyle.entries
        assertEquals(5, styles.size)
        assertEquals(SigilStyle.GEOMETRIC, SigilStyle.valueOf("GEOMETRIC"))
        assertEquals(SigilStyle.ORGANIC, SigilStyle.valueOf("ORGANIC"))
        assertEquals(SigilStyle.MINIMAL, SigilStyle.valueOf("MINIMAL"))
        assertEquals(SigilStyle.OUTLINE, SigilStyle.valueOf("OUTLINE"))
        assertEquals(SigilStyle.FILLED, SigilStyle.valueOf("FILLED"))
    }

    @Test
    fun `SigilConfig default values remain unchanged`() {
        val defaultConfig = SigilConfig()
        assertEquals(SigilStyle.GEOMETRIC, defaultConfig.style)
        assertEquals(SigilVariant.LIGHT, defaultConfig.variant)
        assertEquals(SigilPalette.OBSIDIAN, defaultConfig.palette)
    }

    @Test
    fun `SigilConfig supports OUTLINE and FILLED style construction`() {
        val outlineConfig = SigilConfig(style = SigilStyle.OUTLINE)
        assertEquals(SigilStyle.OUTLINE, outlineConfig.style)

        val filledConfig = SigilConfig(style = SigilStyle.FILLED)
        assertEquals(SigilStyle.FILLED, filledConfig.style)
    }

    @Test
    fun `SigilConfig fromMap deserializes FILLED and OUTLINE and handles unknown styles safely`() {
        val filledMap = mapOf("style" to "FILLED", "seed" to "seed123")
        val parsedFilled = SigilConfig.fromMap(filledMap)
        assertEquals(SigilStyle.FILLED, parsedFilled.style)
        assertEquals("seed123", parsedFilled.seed)

        val outlineMap = mapOf("style" to "OUTLINE", "seed" to "seed456")
        val parsedOutline = SigilConfig.fromMap(outlineMap)
        assertEquals(SigilStyle.OUTLINE, parsedOutline.style)

        val unknownMap = mapOf("style" to "UNKNOWN_FUTURE_STYLE")
        val parsedUnknown = SigilConfig.fromMap(unknownMap)
        assertEquals(SigilStyle.GEOMETRIC, parsedUnknown.style)
    }
}
