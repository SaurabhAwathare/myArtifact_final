package com.saurabh.artifact.model

data class ResolvedCreatorIdentity(
    val name: String = NEUTRAL_NAME,
    val sigil: String = "",
    val sigilSeed: String = "",
    val sigilColor: String = "",
    val sigilConfig: SigilConfig = SigilConfig(),
    val avatarConfig: SigilConfig = sigilConfig,
    val personaId: String = "",
    val userId: String = ""
) {
    companion object {
        const val NEUTRAL_NAME = "Anonymous"

        fun resolve(artifact: Artifact, creatorProfile: UserProfile?): ResolvedCreatorIdentity {
            val name = creatorProfile?.username?.ifBlank { null }
                ?: artifact.author.name.ifBlank { NEUTRAL_NAME }
            val sigil = creatorProfile?.sigil?.ifBlank { null }
                ?: artifact.author.sigil
            val sigilSeed = creatorProfile?.sigilSeed?.ifBlank { null }
                ?: artifact.author.sigilSeed
            val sigilColor = creatorProfile?.sigilColor?.ifBlank { null }
                ?: artifact.author.sigilColor
            val config = creatorProfile?.sigilConfig
                ?: artifact.author.sigilConfig
            return ResolvedCreatorIdentity(
                name = name,
                sigil = sigil,
                sigilSeed = sigilSeed,
                sigilColor = sigilColor,
                sigilConfig = config,
                avatarConfig = config,
                personaId = creatorProfile?.personaId ?: artifact.author.anonymousId,
                userId = creatorProfile?.anonymousId ?: artifact.userId
            )
        }

        fun resolve(artifact: Artifact, user: User?): ResolvedCreatorIdentity {
            val name = user?.anonymousName?.ifBlank { null }
                ?: artifact.author.name.ifBlank { NEUTRAL_NAME }
            val sigil = user?.anonymousSigil?.ifBlank { null }
                ?: artifact.author.sigil
            val sigilSeed = user?.sigilSeed?.ifBlank { null }
                ?: artifact.author.sigilSeed
            val sigilColor = user?.sigilColor?.ifBlank { null }
                ?: artifact.author.sigilColor
            val config = user?.sigilConfig
                ?: artifact.author.sigilConfig
            return ResolvedCreatorIdentity(
                name = name,
                sigil = sigil,
                sigilSeed = sigilSeed,
                sigilColor = sigilColor,
                sigilConfig = config,
                avatarConfig = config,
                personaId = user?.personaId ?: artifact.author.anonymousId,
                userId = user?.id ?: artifact.userId
            )
        }

        fun resolveForComment(author: AuthorSnapshot?, profile: UserProfile?): ResolvedCreatorIdentity {
            val name = profile?.username?.ifBlank { null }
                ?: author?.name?.ifBlank { NEUTRAL_NAME }
                ?: NEUTRAL_NAME
            val sigil = profile?.sigil?.ifBlank { null }
                ?: author?.sigil ?: ""
            val sigilSeed = profile?.sigilSeed?.ifBlank { null }
                ?: author?.sigilSeed ?: ""
            val sigilColor = profile?.sigilColor?.ifBlank { null }
                ?: author?.sigilColor ?: ""
            val config = profile?.sigilConfig
                ?: author?.sigilConfig ?: SigilConfig()
            return ResolvedCreatorIdentity(
                name = name,
                sigil = sigil,
                sigilSeed = sigilSeed,
                sigilColor = sigilColor,
                sigilConfig = config,
                avatarConfig = config,
                personaId = profile?.personaId ?: author?.anonymousId ?: "",
                userId = profile?.anonymousId ?: ""
            )
        }

        fun resolveForComment(author: AuthorSnapshot?, user: User?): ResolvedCreatorIdentity {
            val name = user?.anonymousName?.ifBlank { null }
                ?: author?.name?.ifBlank { NEUTRAL_NAME }
                ?: NEUTRAL_NAME
            val sigil = user?.anonymousSigil?.ifBlank { null }
                ?: author?.sigil ?: ""
            val sigilSeed = user?.sigilSeed?.ifBlank { null }
                ?: author?.sigilSeed ?: ""
            val sigilColor = user?.sigilColor?.ifBlank { null }
                ?: author?.sigilColor ?: ""
            val config = user?.sigilConfig
                ?: author?.sigilConfig ?: SigilConfig()
            return ResolvedCreatorIdentity(
                name = name,
                sigil = sigil,
                sigilSeed = sigilSeed,
                sigilColor = sigilColor,
                sigilConfig = config,
                avatarConfig = config,
                personaId = user?.personaId ?: author?.anonymousId ?: "",
                userId = user?.id ?: ""
            )
        }
    }
}
