package com.saurabh.artifact.model

import com.saurabh.artifact.model.sigil.SigilPalette
import com.saurabh.artifact.model.sigil.SigilStyle
import com.saurabh.artifact.model.sigil.SigilVariant
import kotlinx.serialization.Serializable

@Serializable
data class SigilConfig(
    val seed: String = "",
    val variant: SigilVariant = SigilVariant.LIGHT,
    val style: SigilStyle = SigilStyle.GEOMETRIC,
    val palette: SigilPalette = SigilPalette.OBSIDIAN,
    val weight: Float = 1.0f,
    val version: Int = 3,
    val faceShape: String = "",
    val skinTone: String = "",
    val hairStyle: String = "",
    val hairColor: String = "",
    val eyeStyle: String = "",
    val eyebrowStyle: String = "",
    val noseStyle: String = "",
    val mouthStyle: String = "",
    val accessory: String = "",
    val background: String = ""
) {
    fun withSafeFallbacks(validator: Any? = null): SigilConfig = this

    companion object {
        val DEFAULT = SigilConfig()

        fun fromMap(raw: Any?): SigilConfig {
            if (raw !is Map<*, *>) return DEFAULT
            val seed = raw["seed"] as? String ?: ""
            val variantStr = raw["variant"] as? String
            val variant = SigilVariant.entries.firstOrNull { it.name.equals(variantStr, ignoreCase = true) } ?: SigilVariant.LIGHT
            val styleStr = raw["style"] as? String
            val style = SigilStyle.entries.firstOrNull { it.name.equals(styleStr, ignoreCase = true) } ?: SigilStyle.GEOMETRIC
            val paletteStr = raw["palette"] as? String
            val palette = SigilPalette.entries.firstOrNull { it.name.equals(paletteStr, ignoreCase = true) } ?: SigilPalette.OBSIDIAN
            val weight = (raw["weight"] as? Number)?.toFloat() ?: 1.0f
            val version = (raw["version"] as? Number)?.toInt() ?: 3

            return SigilConfig(
                seed = seed,
                variant = variant,
                style = style,
                palette = palette,
                weight = weight,
                version = version,
                faceShape = raw["faceShape"] as? String ?: "",
                skinTone = raw["skinTone"] as? String ?: "",
                hairStyle = raw["hairStyle"] as? String ?: "",
                hairColor = raw["hairColor"] as? String ?: "",
                eyeStyle = raw["eyeStyle"] as? String ?: "",
                eyebrowStyle = raw["eyebrowStyle"] as? String ?: "",
                noseStyle = raw["noseStyle"] as? String ?: "",
                mouthStyle = raw["mouthStyle"] as? String ?: "",
                accessory = raw["accessory"] as? String ?: "",
                background = raw["background"] as? String ?: ""
            )
        }
    }
}
