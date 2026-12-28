package com.saurabh.artifact.model.avatar

import com.saurabh.artifact.model.SigilConfig

typealias AvatarConfiguration = SigilConfig

val SigilConfig.faceShape: String get() = ""
val SigilConfig.skinTone: String get() = ""
val SigilConfig.hairStyle: String get() = ""
val SigilConfig.hairColor: String get() = ""
val SigilConfig.eyeStyle: String get() = ""
val SigilConfig.eyebrowStyle: String get() = ""
val SigilConfig.noseStyle: String get() = ""
val SigilConfig.mouthStyle: String get() = ""
val SigilConfig.accessory: String get() = ""
val SigilConfig.background: String get() = ""

object AvatarAssetIds {
    const val FACE_OVAL_01 = "face_oval_01"
    const val HAIR_BOB_01 = "hair_bob_01"
}

object DefaultAvatarAssetValidator
