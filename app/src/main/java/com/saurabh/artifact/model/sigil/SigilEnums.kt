package com.saurabh.artifact.model.sigil

import kotlinx.serialization.Serializable

@Serializable
enum class SigilVariant {
    LIGHT,
    DARK,
    GHOST
}

@Serializable
enum class SigilStyle {
    GEOMETRIC,
    ORGANIC,
    MINIMAL,
    OUTLINE,
    FILLED
}

@Serializable
enum class SigilPalette {
    OBSIDIAN,
    AURORA,
    EMBER,
    CELESTIAL
}
