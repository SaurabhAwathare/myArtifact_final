package com.saurabh.artifact.ui.profile.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.saurabh.artifact.model.SigilConfig
import com.saurabh.artifact.model.User
import com.saurabh.artifact.model.avatar.AvatarConfiguration
import com.saurabh.artifact.ui.components.ArtifactAvatar
import com.saurabh.artifact.ui.components.state.LoadingPlaceholder
import com.saurabh.artifact.ui.theme.ArtifactTheme
import com.saurabh.artifact.ui.theme.GoldAura400
import com.saurabh.artifact.ui.theme.GoldAura500
import com.saurabh.artifact.ui.theme.Obsidian950
import com.saurabh.artifact.ui.theme.Spacing

/**
 * Refined ProfileHeader adhering to Stage 3.10.4 + Profile Header & Public Bio Stage 1 requirements:
 * - Avatar (80dp interactive/accessible) and anonymous name arranged with clear visual breathing room.
 * - Username and compact Follow/Following pill arranged via FlowRow for natural side-by-side placement and wrapping.
 * - Public bio limited to 3 lines with ellipsis and restrained typography; owner Edit/Add bio affordances with >= 48dp touch targets.
 * - Follow / Following pill satisfying 48dp minimum interactive touch target requirement.
 * - Stats (Artifacts, Following, Resonators) evenly spaced with 48dp touch targets.
 */
@Composable
fun ProfileHeader(
    user: User?,
    sigilConfig: SigilConfig,
    isSelf: Boolean,
    isResonating: Boolean,
    onResonateClick: () -> Unit,
    onEditClick: () -> Unit,
    modifier: Modifier = Modifier,
    onResonatorsClick: () -> Unit = {},
    onResonatingClick: () -> Unit = {},
    onEditBioClick: () -> Unit = {},
    isLoading: Boolean = false,
    isActionLoading: Boolean = false,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 20.dp, vertical = Spacing.Medium),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        // Top Row: Avatar on the left, Profile Name & Compact Follow Pill on the right
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.Start
        ) {
            val isSigilEditable = isSelf && !isLoading && user != null
            // Avatar (80.dp size, minimum 48dp touch target satisfied)
            Box(
                modifier = Modifier
                    .size(80.dp)
                    .then(
                        if (isSigilEditable) {
                            Modifier
                                .semantics {
                                    contentDescription = "Edit identity"
                                }
                                .clickable(
                                    role = Role.Button,
                                    onClickLabel = "Edit identity",
                                    onClick = onEditClick
                                )
                        } else {
                            Modifier
                        }
                    ),
                contentAlignment = Alignment.Center
            ) {
                if (isLoading || user == null) {
                    LoadingPlaceholder(
                        modifier = Modifier.testTag("profile_avatar_loading_placeholder"),
                        height = 80.dp,
                        width = Modifier.size(80.dp),
                        shape = CircleShape
                    )
                } else {
                    ArtifactAvatar(
                        config = user.avatarConfig ?: AvatarConfiguration.DEFAULT,
                        size = 80.dp,
                        contentDescription = "User avatar"
                    )
                }
            }

            Spacer(modifier = Modifier.width(Spacing.Medium))

            // Username and Follow/Following pill in a responsive FlowRow
            FlowRow(
                modifier = Modifier
                    .weight(1f)
                    .testTag("profile_header_identity_flow"),
                horizontalArrangement = Arrangement.spacedBy(Spacing.Small),
                verticalArrangement = Arrangement.spacedBy(Spacing.ExtraSmall),
                itemVerticalAlignment = Alignment.CenterVertically
            ) {
                if (isLoading || user == null) {
                    LoadingPlaceholder(
                        height = 20.dp,
                        width = Modifier.width(120.dp),
                        shape = RoundedCornerShape(4.dp)
                    )
                } else {
                    Text(
                        text = user.anonymousName.ifBlank { "quiet presence" },
                        style = ArtifactTheme.typography.titleLarge,
                        fontWeight = FontWeight.Bold,
                        color = ArtifactTheme.colors.onSurfaceMain,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.testTag("profile_header_username")
                    )
                }

                if (!isSelf) {
                    ProfileFollowPill(
                        isResonating = isResonating,
                        isLoading = isLoading,
                        isActionLoading = isActionLoading,
                        hasUser = user != null,
                        onClick = onResonateClick
                    )
                }
            }
        }

        // Public Bio Section (hidden while loading or unresolved)
        if (!isLoading && user != null) {
            val bio = user.bio.trim().takeIf { it.isNotEmpty() }
            if (bio != null) {
                Spacer(modifier = Modifier.height(Spacing.Medium))
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = Spacing.ExtraSmall),
                    horizontalAlignment = Alignment.Start
                ) {
                    Text(
                        text = bio,
                        style = ArtifactTheme.typography.bodySmall,
                        color = ArtifactTheme.colors.onSurfaceMuted,
                        maxLines = 3,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("profile_bio_text")
                    )

                    if (isSelf) {
                        Spacer(modifier = Modifier.height(Spacing.ExtraSmall))
                        BioActionChip(
                            label = "Edit bio",
                            icon = Icons.Rounded.Edit,
                            onClick = onEditBioClick,
                            testTag = "profile_bio_edit_button"
                        )
                    }
                }
            } else if (isSelf) {
                Spacer(modifier = Modifier.height(Spacing.Small))
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = Spacing.ExtraSmall),
                    contentAlignment = Alignment.CenterStart
                ) {
                    BioActionChip(
                        label = "Add bio",
                        icon = Icons.Rounded.Add,
                        onClick = onEditBioClick,
                        testTag = "profile_bio_add_button"
                    )
                }
            }
        }

        Spacer(modifier = Modifier.height(Spacing.Large))

        // Stats Row (Artifacts, Following, Resonators)
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceEvenly,
            verticalAlignment = Alignment.CenterVertically
        ) {
            if (isLoading) {
                repeat(3) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        LoadingPlaceholder(height = 18.dp, width = Modifier.width(30.dp))
                        Spacer(Modifier.height(4.dp))
                        LoadingPlaceholder(height = 12.dp, width = Modifier.width(60.dp))
                    }
                }
            } else {
                val resonatorsCount = when {
                    user == null -> 0L
                    user.resonanceInCount > 0 -> user.resonanceInCount
                    else -> user.followersCount
                }
                val followingCount = when {
                    user == null -> 0L
                    user.resonanceOutCount > 0 -> user.resonanceOutCount
                    else -> user.followingCount
                }

                StatItem(
                    label = "artifacts",
                    displayValue = (user?.artifactsCount ?: 0L).toString(),
                    onClick = null
                )
                StatItem(
                    label = "following",
                    displayValue = followingCount.toString(),
                    onClick = onResonatingClick,
                    enabled = isSelf
                )
                StatItem(
                    label = "resonators",
                    displayValue = resonatorsCount.toString(),
                    onClick = onResonatorsClick,
                    enabled = isSelf
                )
            }
        }
    }
}

@Composable
private fun ProfileFollowPill(
    isResonating: Boolean,
    isLoading: Boolean,
    isActionLoading: Boolean,
    hasUser: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier
) {
    val enabled = !isLoading && !isActionLoading && hasUser
    val showActionProgress = isActionLoading && !isLoading && hasUser

    val containerColor = when {
        enabled && isResonating -> GoldAura400.copy(alpha = 0.12f)
        enabled && !isResonating -> GoldAura500
        showActionProgress && isResonating -> GoldAura400.copy(alpha = 0.12f)
        showActionProgress -> GoldAura500.copy(alpha = 0.7f)
        else -> ArtifactTheme.colors.surfaceHearth.copy(alpha = 0.5f)
    }

    val contentColor = when {
        enabled && isResonating -> GoldAura400
        enabled && !isResonating -> Obsidian950
        showActionProgress && isResonating -> GoldAura400.copy(alpha = 0.85f)
        showActionProgress -> Obsidian950.copy(alpha = 0.85f)
        else -> ArtifactTheme.colors.onSurfaceMuted.copy(alpha = 0.5f)
    }

    val border = if (isResonating && !isLoading && hasUser) {
        BorderStroke(1.dp, GoldAura400.copy(alpha = 0.30f))
    } else {
        null
    }

    val label = if (isResonating) "Following" else "Follow"
    val clickLabel = if (isResonating) "Unfollow" else "Follow"

    Box(
        modifier = modifier
            .defaultMinSize(minWidth = 48.dp, minHeight = 48.dp)
            .clip(CircleShape)
            .semantics(mergeDescendants = true) {}
            .clickable(
                enabled = enabled,
                role = Role.Button,
                onClickLabel = clickLabel,
                onClick = onClick
            )
            .testTag("profile_follow_button"),
        contentAlignment = Alignment.Center
    ) {
        Surface(
            shape = CircleShape,
            color = containerColor,
            contentColor = contentColor,
            border = border
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.Center,
                modifier = Modifier.padding(
                    horizontal = if (isResonating || showActionProgress) 12.dp else 14.dp,
                    vertical = 6.dp
                )
            ) {
                if (showActionProgress) {
                    CircularProgressIndicator(
                        modifier = Modifier
                            .size(14.dp)
                            .testTag("profile_follow_action_progress"),
                        color = contentColor,
                        strokeWidth = 2.dp
                    )
                    Spacer(modifier = Modifier.width(6.dp))
                } else if (isResonating) {
                    Icon(
                        imageVector = Icons.Rounded.Check,
                        contentDescription = null,
                        tint = contentColor,
                        modifier = Modifier
                            .size(14.dp)
                            .testTag("profile_following_check_icon")
                    )
                    Spacer(modifier = Modifier.width(4.dp))
                }

                Text(
                    text = label,
                    style = MaterialTheme.typography.labelMedium,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = contentColor,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
    }
}

@Composable
private fun BioActionChip(
    label: String,
    icon: ImageVector,
    onClick: () -> Unit,
    testTag: String,
    modifier: Modifier = Modifier
) {
    Box(
        modifier = modifier
            .defaultMinSize(minWidth = 48.dp, minHeight = 48.dp)
            .clip(CircleShape)
            .semantics(mergeDescendants = true) {}
            .clickable(
                role = Role.Button,
                onClickLabel = label,
                onClick = onClick
            )
            .testTag(testTag),
        contentAlignment = Alignment.CenterStart
    ) {
        Surface(
            shape = CircleShape,
            color = ArtifactTheme.colors.surfaceHearth,
            border = BorderStroke(1.dp, ArtifactTheme.colors.waveformInactive)
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
            ) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = ArtifactTheme.colors.goldAura,
                    modifier = Modifier.size(14.dp)
                )
                Text(
                    text = label,
                    style = ArtifactTheme.typography.labelMedium,
                    color = ArtifactTheme.colors.onSurfaceMain,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
    }
}

@Composable
private fun StatItem(
    label: String,
    displayValue: String,
    onClick: (() -> Unit)? = null,
    enabled: Boolean = (onClick != null)
) {
    val isInteractive = enabled && onClick != null
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        modifier = Modifier
            .defaultMinSize(minWidth = 64.dp, minHeight = 48.dp)
            .then(
                if (isInteractive) {
                    Modifier.clickable(
                        role = Role.Button,
                        onClick = onClick
                    )
                } else {
                    Modifier
                }
            )
            .padding(horizontal = Spacing.Small, vertical = Spacing.ExtraSmall),
        verticalArrangement = Arrangement.Center
    ) {
        Text(
            text = displayValue,
            style = ArtifactTheme.typography.titleMedium,
            fontWeight = FontWeight.Bold,
            color = ArtifactTheme.colors.onSurfaceMain
        )
        Spacer(modifier = Modifier.height(2.dp))
        Text(
            text = label.lowercase(),
            style = ArtifactTheme.typography.labelSmall,
            color = ArtifactTheme.colors.onSurfaceMuted,
            modifier = Modifier.alpha(0.7f)
        )
    }
}

@Preview(name = "Own Profile Header - With Bio")
@Composable
private fun ProfileHeaderSelfPreview() {
    ArtifactTheme {
        Surface(color = ArtifactTheme.colors.surfaceLoom) {
            ProfileHeader(
                user = User(
                    anonymousName = "Quiet Wanderer",
                    anonymousSigil = "PHX-77",
                    bio = "Listening to the echoes of dawn across the quiet valley.",
                    artifactsCount = 12,
                    followingCount = 4,
                    followersCount = 28
                ),
                sigilConfig = SigilConfig(seed = "sample"),
                isSelf = true,
                isResonating = false,
                onResonateClick = {},
                onEditClick = {}
            )
        }
    }
}

@Preview(name = "Own Profile Header - Empty Bio")
@Composable
private fun ProfileHeaderSelfEmptyBioPreview() {
    ArtifactTheme {
        Surface(color = ArtifactTheme.colors.surfaceLoom) {
            ProfileHeader(
                user = User(
                    anonymousName = "Quiet Wanderer",
                    anonymousSigil = "PHX-77",
                    bio = "",
                    artifactsCount = 12,
                    followingCount = 4,
                    followersCount = 28
                ),
                sigilConfig = SigilConfig(seed = "sample"),
                isSelf = true,
                isResonating = false,
                onResonateClick = {},
                onEditClick = {}
            )
        }
    }
}

@Preview(name = "External Profile Header - Not Following")
@Composable
private fun ProfileHeaderExternalPreview() {
    ArtifactTheme {
        Surface(color = ArtifactTheme.colors.surfaceLoom) {
            ProfileHeader(
                user = User(
                    anonymousName = "Luminous Spirit",
                    anonymousSigil = "LUM-09",
                    bio = "Archiving ambient thoughts and rainy morning echoes.",
                    artifactsCount = 5,
                    followingCount = 2,
                    followersCount = 19
                ),
                sigilConfig = SigilConfig(seed = "luminous"),
                isSelf = false,
                isResonating = false,
                onResonateClick = {},
                onEditClick = {}
            )
        }
    }
}

@Preview(name = "External Profile Header - Following")
@Composable
private fun ProfileHeaderFollowingPreview() {
    ArtifactTheme {
        Surface(color = ArtifactTheme.colors.surfaceLoom) {
            ProfileHeader(
                user = User(
                    anonymousName = "Luminous Spirit",
                    anonymousSigil = "LUM-09",
                    bio = "Archiving ambient thoughts and rainy morning echoes.",
                    artifactsCount = 5,
                    followingCount = 2,
                    followersCount = 20
                ),
                sigilConfig = SigilConfig(seed = "luminous"),
                isSelf = false,
                isResonating = true,
                onResonateClick = {},
                onEditClick = {}
            )
        }
    }
}

@Preview(name = "Profile Header - Loading")
@Composable
private fun ProfileHeaderLoadingPreview() {
    ArtifactTheme {
        Surface(color = ArtifactTheme.colors.surfaceLoom) {
            ProfileHeader(
                user = null,
                sigilConfig = SigilConfig(),
                isSelf = false,
                isResonating = false,
                onResonateClick = {},
                onEditClick = {},
                isLoading = true
            )
        }
    }
}

@Preview(name = "External Profile Header - Narrow 320dp", widthDp = 320)
@Composable
private fun ProfileHeaderNarrowPreview() {
    ArtifactTheme {
        Surface(color = ArtifactTheme.colors.surfaceLoom) {
            ProfileHeader(
                user = User(
                    anonymousName = "Luminous Spirit of the Valley",
                    anonymousSigil = "LUM-09",
                    bio = "Archiving ambient thoughts and rainy morning echoes.",
                    artifactsCount = 5,
                    followingCount = 2,
                    followersCount = 20
                ),
                sigilConfig = SigilConfig(seed = "luminous"),
                isSelf = false,
                isResonating = true,
                onResonateClick = {},
                onEditClick = {}
            )
        }
    }
}

@Preview(name = "External Profile Header - Action Loading")
@Composable
private fun ProfileHeaderActionLoadingPreview() {
    ArtifactTheme {
        Surface(color = ArtifactTheme.colors.surfaceLoom) {
            ProfileHeader(
                user = User(
                    anonymousName = "Luminous Spirit",
                    anonymousSigil = "LUM-09",
                    bio = "Archiving ambient thoughts and rainy morning echoes.",
                    artifactsCount = 5,
                    followingCount = 2,
                    followersCount = 20
                ),
                sigilConfig = SigilConfig(seed = "luminous"),
                isSelf = false,
                isResonating = true,
                onResonateClick = {},
                onEditClick = {},
                isActionLoading = true
            )
        }
    }
}

