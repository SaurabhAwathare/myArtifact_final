package com.saurabh.artifact.ui.components

import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.FormatListBulleted
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.KeyboardArrowUp
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.VisibilityOff
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.saurabh.artifact.R
import com.saurabh.artifact.model.Artifact
import com.saurabh.artifact.model.ArtifactChapter
import com.saurabh.artifact.model.ArtifactReactionCounts
import com.saurabh.artifact.model.AuthorSnapshot
import com.saurabh.artifact.model.ResolvedCreatorIdentity
import com.saurabh.artifact.util.ArtifactTitleFormatter
import com.saurabh.artifact.model.User
import com.saurabh.artifact.ui.components.motion.PressableScale
import com.saurabh.artifact.ui.feed.HydrationLevel
import com.saurabh.artifact.ui.theme.ArtifactTheme
import com.saurabh.artifact.ui.theme.CardShape
import com.saurabh.artifact.ui.theme.LocalStartupStage
import com.saurabh.artifact.ui.theme.Spacing
import com.saurabh.artifact.ui.util.FeedbackUtils
import com.saurabh.artifact.util.TimeUtils

/**
 * A premium, emotionally-focused card for displaying artifacts in the feed.
 * Supports a Compact mode for Profile sections to improve information density.
 * 
 * Performance Refactor: Now supports isHydrated flag to defer expensive UI elements.
 */
@Composable
fun ArtifactCard(
    artifact: Artifact,
    isPlaying: Boolean,
    onPlayClick: () -> Unit,
    modifier: Modifier = Modifier,
    isBuffering: Boolean = false,
    hydrationLevel: HydrationLevel = HydrationLevel.FULL,
    currentPosition: Long = 0,
    durationMs: Long = 0,
    onReportClick: () -> Unit = {},
    onFeedbackClick: () -> Unit = {},
    onSettingsClick: () -> Unit = {},
    onAuthorClick: (String) -> Unit = {},
    onResonatorsCountClick: ((String) -> Unit)? = null,
    currentUserId: String? = null,
    creatorProfile: User? = null,
    artifactDetail: com.saurabh.artifact.model.ArtifactDetail? = null,
    recommendationReason: com.saurabh.artifact.model.FeedRecommendationReason? = null,
    selectedEmotionFilter: String? = null,
    isChaptersExpanded: Boolean = false,
    onChapterCountClick: ((String) -> Unit)? = null,
    onChapterSelect: ((Artifact, ArtifactChapter) -> Unit)? = null,
) {
    if (hydrationLevel == HydrationLevel.SHELL) {
        LightweightArtifactCard(artifact, onPlayClick, modifier, creatorProfile, selectedEmotionFilter)
        return
    }

    var showOptionsSheet by remember { mutableStateOf(false) }
    var showWhySheet by remember { mutableStateOf(false) }
    val haptic = LocalHapticFeedback.current
    val context = LocalContext.current
    
    val isOwner = artifact.userId == currentUserId

    // Playback Haptic feedback
    LaunchedEffect(isPlaying) {
        if (isPlaying) {
            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
        }
    }

    val displayTitle = remember(artifact.title, artifact.episodeNumber) {
        ArtifactTitleFormatter.formatTitle(
            title = artifact.title,
            episodeNumber = artifact.episodeNumber,
            fallbackTitle = "A quiet moment shared..."
        )
    }
    
    val displayEmotions = remember(artifact.effectiveEmotions, selectedEmotionFilter) {
        if (!selectedEmotionFilter.isNullOrBlank()) {
            emptyList()
        } else {
            artifact.effectiveEmotions.take(3).mapNotNull { raw ->
                if (raw.isBlank()) return@mapNotNull null
                val emotionEnum = com.saurabh.artifact.model.Emotion.entries.find { 
                    it.label.equals(raw, ignoreCase = true) || 
                    it.name.equals(raw, ignoreCase = true) 
                }
                val displayLabel = emotionEnum?.label?.lowercase() ?: raw.trim().lowercase()
                val a11yLabel = emotionEnum?.label ?: raw.trim()
                if (displayLabel.isBlank()) null else displayLabel to a11yLabel
            }
        }
    }

    val resolvedIdentity = remember(artifact, creatorProfile) {
        ResolvedCreatorIdentity.resolve(artifact, creatorProfile)
    }

    val isPending = artifact.audioUrl.isEmpty() && artifact.status == com.saurabh.artifact.model.ArtifactStatus.PENDING_UPLOAD

    val effectiveDurationMs = if (artifact.durationMs > 0) artifact.durationMs else durationMs

    val progress by remember(currentPosition, effectiveDurationMs) {
        derivedStateOf { if (effectiveDurationMs > 0) currentPosition.toFloat() / effectiveDurationMs else 0f }
    }

    val configuration = LocalConfiguration.current
    val formattedDuration = remember(effectiveDurationMs, configuration) {
        TimeUtils.formatCompactDurationMillis(effectiveDurationMs, configuration)
    }

    val playActionLabel = when {
        isBuffering -> stringResource(R.string.cd_buffering_playback)
        isPlaying -> stringResource(R.string.cd_pause_playback)
        else -> stringResource(R.string.cd_play_artifact)
    }

    // Atmospheric Waveform Height Animation - GUARDED BY isPlaying and hydrationLevel
    val waveformHeight = if (isPlaying && hydrationLevel >= com.saurabh.artifact.ui.feed.HydrationLevel.FULL) {
        animateDpAsState(
            targetValue = 64.dp,
            animationSpec = tween(500),
            label = "WaveformBloom"
        ).value
    } else {
        40.dp
    }

    // Moderation Shield
    val isHidden = artifact.moderation.status == com.saurabh.artifact.model.ModerationStatus.HIDDEN

    // Optimized Modifier Chain
    val cardModifier = modifier
        .fillMaxWidth()
        .clip(CardShape)
        .background(ArtifactTheme.colors.surfaceHearth)
        .border(
            width = 1.dp,
            color = ArtifactTheme.colors.waveformInactive,
            shape = CardShape
        )

    PressableScale(
        onClick = {
            if (isPending) {
                FeedbackUtils.explainDisabledAction(context, haptic, "This reflection is still settling in the archive...")
            } else {
                onPlayClick()
            }
        },
        enabled = !isHidden, // Allow interaction when pending for feedback
        scaleDownTo = 0.98f,
        modifier = cardModifier.alpha(if (isPending) 0.6f else 1f)
    ) {
            Box(modifier = Modifier.fillMaxWidth()) {
                // Restrained Atmospheric Warmth: ONLY if playing and FULL hydration
                if (isPlaying && !isHidden && hydrationLevel >= com.saurabh.artifact.ui.feed.HydrationLevel.FULL) {
                    val activeColor = ArtifactTheme.colors.waveformActive
                    val radialWarmth = remember(activeColor) {
                        Brush.radialGradient(
                            colors = listOf(activeColor.copy(alpha = 0.07f), Color.Transparent),
                            radius = 450f
                        )
                    }
                    Box(
                        modifier = Modifier
                            .matchParentSize()
                            .background(radialWarmth)
                    )
                }

                Column(modifier = Modifier.padding(Spacing.Large)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        if (isHidden) {
                            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.weight(1f)) {
                                Icon(Icons.Rounded.VisibilityOff, null, tint = ArtifactTheme.colors.statusError)
                                Spacer(Modifier.width(Spacing.Small))
                                Text("Content Hidden", style = ArtifactTheme.typography.labelMedium, color = ArtifactTheme.colors.statusError)
                            }
                        } else {
                            val isAuthorClickable = resolvedIdentity.personaId.isNotBlank()
                            val authorClickAction: (() -> Unit)? = if (isAuthorClickable) {
                                { onAuthorClick(resolvedIdentity.personaId) }
                            } else null

                            val authorA11yDescription = remember(resolvedIdentity, artifact.createdAt, isPending) {
                                buildString {
                                    append(resolvedIdentity.name)
                                    append(", ")
                                    append(TimeUtils.getRelativeTime(artifact.createdAt))
                                    if (isPending) {
                                        append(", pending upload")
                                    }
                                }
                            }

                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier
                                    .weight(1f)
                                    .defaultMinSize(minHeight = 48.dp)
                                    .clip(MaterialTheme.shapes.small)
                                    .then(
                                        if (authorClickAction != null) {
                                            Modifier.clickable(
                                                role = Role.Button,
                                                onClickLabel = "View author profile",
                                                onClick = authorClickAction
                                            )
                                        } else {
                                            Modifier
                                        }
                                    )
                                    .semantics(mergeDescendants = true) {
                                        contentDescription = authorA11yDescription
                                    }
                            ) {
                                ArtifactAvatar(
                                    config = resolvedIdentity.avatarConfig,
                                    size = 48.dp
                                )
                                
                                Spacer(modifier = Modifier.width(12.dp))
                                
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = resolvedIdentity.name,
                                        style = ArtifactTheme.typography.titleSmall.copy(
                                            fontWeight = FontWeight.Medium,
                                            fontSize = 15.sp
                                        ),
                                        color = ArtifactTheme.colors.onSurfaceMain,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        Text(
                                            text = TimeUtils.getRelativeTime(artifact.createdAt),
                                            style = ArtifactTheme.typography.labelSmall,
                                            color = ArtifactTheme.colors.onSurfaceMuted,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                        if (isPending) {
                                            Spacer(modifier = Modifier.width(Spacing.Small))
                                            Text(
                                                text = "· Pending Upload...",
                                                style = ArtifactTheme.typography.labelSmall.copy(
                                                    fontStyle = FontStyle.Italic
                                                ),
                                                color = ArtifactTheme.colors.onSurfaceMuted,
                                                maxLines = 1
                                            )
                                        }
                                    }
                                }
                            }
                        }

                        IconButton(
                            onClick = { showOptionsSheet = true },
                            modifier = Modifier.size(48.dp)
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.MoreVert,
                                contentDescription = stringResource(R.string.cd_more_options),
                                tint = ArtifactTheme.colors.onSurfaceMuted,
                                modifier = Modifier.size(24.dp)
                            )
                        }
                    }

                    Spacer(modifier = Modifier.height(Spacing.Medium))

                    Text(
                        text = if (isHidden) "This reflection has been quieted." else displayTitle,
                        style = ArtifactTheme.typography.titleLarge,
                        color = if (isHidden) ArtifactTheme.colors.onSurfaceMuted else ArtifactTheme.colors.onSurfaceMain,
                        fontStyle = if (isHidden) FontStyle.Italic else FontStyle.Normal,
                        maxLines = 3,
                        overflow = TextOverflow.Ellipsis
                    )

                    if (!isHidden) {
                        if (displayEmotions.isNotEmpty()) {
                            Spacer(modifier = Modifier.height(Spacing.Small))
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                displayEmotions.forEach { (emotionLabel, a11yLabel) ->
                                    Box(
                                        modifier = Modifier
                                            .clip(MaterialTheme.shapes.small)
                                            .background(ArtifactTheme.colors.surfaceLoom)
                                            .border(
                                                width = 1.dp,
                                                color = ArtifactTheme.colors.waveformInactive.copy(alpha = 0.5f),
                                                shape = MaterialTheme.shapes.small
                                            )
                                            .padding(horizontal = 8.dp, vertical = 3.dp)
                                            .semantics {
                                                contentDescription = "Emotion: $a11yLabel"
                                            }
                                    ) {
                                        Text(
                                            text = emotionLabel,
                                            style = ArtifactTheme.typography.labelSmall,
                                            color = ArtifactTheme.colors.onSurfaceAura,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                    }
                                }
                            }
                        }

                        Spacer(modifier = Modifier.height(if (displayEmotions.isNotEmpty()) Spacing.Medium else Spacing.Large))

                        if (hydrationLevel >= com.saurabh.artifact.ui.feed.HydrationLevel.ENRICHED) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                IconButton(
                                    onClick = {
                                        if (isPending) {
                                            FeedbackUtils.explainDisabledAction(context, haptic, "This reflection is still settling in the archive...")
                                        } else {
                                            onPlayClick()
                                        }
                                    },
                                    modifier = Modifier
                                        .size(48.dp)
                                        .clip(CircleShape)
                                        .background(ArtifactTheme.colors.surfaceLoom)
                                        .border(
                                            width = 1.dp,
                                            color = ArtifactTheme.colors.waveformInactive.copy(alpha = 0.6f),
                                            shape = CircleShape
                                        )
                                        .semantics {
                                            contentDescription = playActionLabel
                                        }
                                ) {
                                    if (isBuffering) {
                                        CircularProgressIndicator(
                                            modifier = Modifier.size(20.dp),
                                            strokeWidth = 2.dp,
                                            color = ArtifactTheme.colors.waveformActive
                                        )
                                    } else {
                                        Icon(
                                            imageVector = if (isPlaying) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
                                            contentDescription = null,
                                            tint = ArtifactTheme.colors.waveformActive,
                                            modifier = Modifier.size(24.dp)
                                        )
                                    }
                                }

                                Spacer(modifier = Modifier.width(Spacing.Medium))

                                AmbientWaveform(
                                    amplitudes = artifactDetail?.amplitudeData?.takeIf { it.isNotEmpty() }
                                        ?: artifact.amplitudeData.takeIf { it.isNotEmpty() }
                                        ?: listOf(0.4f, 0.6f, 0.5f, 0.8f, 0.3f, 0.7f, 0.5f, 0.4f, 0.6f, 0.9f, 0.5f, 0.4f),
                                    progress = progress,
                                    modifier = Modifier.weight(1f).height(waveformHeight),
                                    isPaused = !isPlaying,
                                    isStatic = !isPlaying || hydrationLevel < com.saurabh.artifact.ui.feed.HydrationLevel.FULL,
                                    context = if (isPlaying) WaveformContext.Player else WaveformContext.Feed,
                                    id = artifact.id
                                )

                                if (formattedDuration != null) {
                                    Spacer(modifier = Modifier.width(Spacing.Medium))
                                    Text(
                                        text = formattedDuration,
                                        style = ArtifactTheme.typography.labelSmall,
                                        color = ArtifactTheme.colors.onSurfaceMuted,
                                        maxLines = 1
                                    )
                                }
                            }
                        } else {
                            // METADATA level: structural parity placeholder (prevents card height collapse)
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                val playLabel = stringResource(R.string.cd_play_artifact)
                                IconButton(
                                    onClick = onPlayClick,
                                    modifier = Modifier
                                        .size(48.dp)
                                        .clip(CircleShape)
                                        .background(ArtifactTheme.colors.surfaceLoom)
                                        .border(
                                            width = 1.dp,
                                            color = ArtifactTheme.colors.waveformInactive.copy(alpha = 0.6f),
                                            shape = CircleShape
                                        )
                                        .semantics {
                                            contentDescription = playLabel
                                        }
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.PlayArrow,
                                        contentDescription = null,
                                        tint = ArtifactTheme.colors.waveformActive,
                                        modifier = Modifier.size(24.dp)
                                    )
                                }

                                Spacer(modifier = Modifier.width(Spacing.Medium))

                                StaticWaveformPlaceholder(
                                    modifier = Modifier.weight(1f).height(40.dp),
                                    context = WaveformContext.Feed,
                                    id = artifact.id
                                )

                                if (formattedDuration != null) {
                                    Spacer(modifier = Modifier.width(Spacing.Medium))
                                    Text(
                                        text = formattedDuration,
                                        style = ArtifactTheme.typography.labelSmall,
                                        color = ArtifactTheme.colors.onSurfaceMuted,
                                        maxLines = 1
                                    )
                                }
                            }
                        }

                        val effectiveReactionCounts = remember(artifact, artifactDetail) {
                            val detailCounts = artifactDetail?.reactionCounts
                            if (detailCounts != null && detailCounts.totalCount > 0) {
                                detailCounts
                            } else {
                                ArtifactReactionCounts(
                                    artifactId = artifact.id,
                                    totalCount = artifact.reactionCount,
                                    visibility = artifact.reactionVisibility
                                )
                            }
                        }

                        val showResonance = hydrationLevel >= HydrationLevel.METADATA && effectiveReactionCounts.totalCount > 0
                        val hasChapters = hydrationLevel >= HydrationLevel.METADATA && artifact.chapters.size >= 2

                        if (showResonance || hasChapters) {
                            Spacer(modifier = Modifier.height(Spacing.Medium))
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                if (hasChapters) {
                                    ChapterCountControl(
                                        chapterCount = artifact.chapters.size,
                                        isExpanded = isChaptersExpanded,
                                        onClick = { onChapterCountClick?.invoke(artifact.id) }
                                    )
                                } else {
                                    Spacer(modifier = Modifier.width(1.dp))
                                }

                                if (showResonance) {
                                    ResonanceDisplay(
                                        counts = effectiveReactionCounts,
                                        isOwner = isOwner,
                                        onClick = onResonatorsCountClick?.let { cb -> { cb(artifact.id) } }
                                    )
                                }
                            }
                        }

                        if (hasChapters && isChaptersExpanded) {
                            Spacer(modifier = Modifier.height(Spacing.Medium))
                            ArtifactChapterCarousel(
                                chapters = artifact.chapters,
                                onChapterClick = { chapter ->
                                    onChapterSelect?.invoke(artifact, chapter)
                                },
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                    }
                }
            }
        }
    if (showOptionsSheet) {
        ArtifactOptionsSheet(
            isOwner = isOwner,
            isPublic = artifact.isPublic,
            isDraft = artifact.isDraft,
            onReportClick = onReportClick,
            onDismiss = { showOptionsSheet = false },
            showDelete = false,
            showSettings = true,
            onFeedbackClick = onFeedbackClick,
            onSettingsClick = onSettingsClick,
            onWhyThisClick = { showWhySheet = true },
            recommendationReason = recommendationReason,
            onShareClick = {
                val payload = com.saurabh.artifact.model.SharePayload(
                    artifactId = artifact.id,
                    title = artifact.title,
                    authorName = resolvedIdentity.name,
                    authorSigil = resolvedIdentity.sigil,
                    shareUrl = com.saurabh.artifact.util.ShareUrlGenerator.generateArtifactUrl(artifact.id)
                )
                val shareText = com.saurabh.artifact.util.ShareFormatter.formatShareText(payload)
                
                val sendIntent = android.content.Intent().apply {
                    action = android.content.Intent.ACTION_SEND
                    putExtra(android.content.Intent.EXTRA_TEXT, shareText)
                    type = "text/plain"
                }
                val shareIntent = android.content.Intent.createChooser(sendIntent, null)
                context.startActivity(shareIntent)
            }
        )
    }

    if (showWhySheet && recommendationReason != null) {
        RecommendationExplanationSheet(
            reason = recommendationReason,
            onDismiss = { showWhySheet = false }
        )
    }
}

/**
 * An extremely optimized, static-only version of the ArtifactCard for the first frame (SHELL hydration).
 * Maintains structural and height parity with hydrated states to prevent layout shifts.
 */
@Composable
private fun LightweightArtifactCard(
    artifact: Artifact,
    onPlayClick: () -> Unit,
    modifier: Modifier = Modifier,
    creatorProfile: User? = null,
    selectedEmotionFilter: String? = null
) {
    val displayTitle = remember(artifact.title, artifact.episodeNumber) {
        ArtifactTitleFormatter.formatTitle(
            title = artifact.title,
            episodeNumber = artifact.episodeNumber,
            fallbackTitle = "A quiet moment shared..."
        )
    }

    val displayEmotions = remember(artifact.effectiveEmotions, selectedEmotionFilter) {
        if (!selectedEmotionFilter.isNullOrBlank()) {
            emptyList()
        } else {
            artifact.effectiveEmotions.take(3).mapNotNull { raw ->
                if (raw.isBlank()) return@mapNotNull null
                val emotionEnum = com.saurabh.artifact.model.Emotion.entries.find { 
                    it.label.equals(raw, ignoreCase = true) || 
                    it.name.equals(raw, ignoreCase = true) 
                }
                val displayLabel = emotionEnum?.label?.lowercase() ?: raw.trim().lowercase()
                val a11yLabel = emotionEnum?.label ?: raw.trim()
                if (displayLabel.isBlank()) null else displayLabel to a11yLabel
            }
        }
    }

    val resolvedIdentity = remember(artifact, creatorProfile) {
        ResolvedCreatorIdentity.resolve(artifact, creatorProfile)
    }

    val configuration = LocalConfiguration.current
    val effectiveDurationMs = artifact.durationMs
    val formattedDuration = remember(effectiveDurationMs, configuration) {
        TimeUtils.formatCompactDurationMillis(effectiveDurationMs, configuration)
    }

    Box(
        modifier = modifier
            .fillMaxWidth()
            .clip(CardShape)
            .background(ArtifactTheme.colors.surfaceHearth)
            .border(
                width = 1.dp,
                color = ArtifactTheme.colors.waveformInactive,
                shape = CardShape
            )
            .padding(Spacing.Large)
    ) {
        Column {
            // Header Row: Sigil + Author Info + More Options reservation
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth()
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .weight(1f)
                        .defaultMinSize(minHeight = 48.dp)
                ) {
                    ArtifactAvatar(
                        config = resolvedIdentity.avatarConfig,
                        size = 48.dp
                    )
                    
                    Spacer(modifier = Modifier.width(12.dp))
                    
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = resolvedIdentity.name,
                            style = ArtifactTheme.typography.titleSmall.copy(
                                fontWeight = FontWeight.Medium,
                                fontSize = 15.sp
                            ),
                            color = ArtifactTheme.colors.onSurfaceMain,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                        Text(
                            text = TimeUtils.getRelativeTime(artifact.createdAt),
                            style = ArtifactTheme.typography.labelSmall,
                            color = ArtifactTheme.colors.onSurfaceMuted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }

                // 48dp target for layout reservation
                Box(
                    modifier = Modifier.size(48.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        imageVector = Icons.Rounded.MoreVert,
                        contentDescription = null,
                        tint = ArtifactTheme.colors.onSurfaceMuted,
                        modifier = Modifier.size(24.dp)
                    )
                }
            }

            Spacer(modifier = Modifier.height(Spacing.Medium))

            // Title: maxLines = 3 ensures identical height reservation for multi-line titles
            Text(
                text = displayTitle,
                style = ArtifactTheme.typography.titleLarge,
                color = ArtifactTheme.colors.onSurfaceMain,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis
            )

            if (displayEmotions.isNotEmpty()) {
                Spacer(modifier = Modifier.height(Spacing.Small))
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    displayEmotions.forEach { (emotionLabel, a11yLabel) ->
                        Box(
                            modifier = Modifier
                                .clip(MaterialTheme.shapes.small)
                                .background(ArtifactTheme.colors.surfaceLoom)
                                .border(
                                    width = 1.dp,
                                    color = ArtifactTheme.colors.waveformInactive.copy(alpha = 0.5f),
                                    shape = MaterialTheme.shapes.small
                                )
                                .padding(horizontal = 8.dp, vertical = 3.dp)
                                .semantics {
                                    contentDescription = "Emotion: $a11yLabel"
                                }
                        ) {
                            Text(
                                text = emotionLabel,
                                style = ArtifactTheme.typography.labelSmall,
                                color = ArtifactTheme.colors.onSurfaceAura,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }
                }
            }

            Spacer(modifier = Modifier.height(if (displayEmotions.isNotEmpty()) Spacing.Medium else Spacing.Large))

            // Playback Row: 48dp Play Button + 40dp Static Waveform + Duration
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth()
            ) {
                val playLabel = stringResource(R.string.cd_play_artifact)
                IconButton(
                    onClick = onPlayClick,
                    modifier = Modifier
                        .size(48.dp)
                        .clip(CircleShape)
                        .background(ArtifactTheme.colors.surfaceLoom)
                        .border(
                            width = 1.dp,
                            color = ArtifactTheme.colors.waveformInactive.copy(alpha = 0.6f),
                            shape = CircleShape
                        )
                        .semantics {
                            contentDescription = playLabel
                        }
                ) {
                    Icon(
                        imageVector = Icons.Rounded.PlayArrow,
                        contentDescription = null,
                        tint = ArtifactTheme.colors.waveformActive,
                        modifier = Modifier.size(24.dp)
                    )
                }

                Spacer(modifier = Modifier.width(Spacing.Medium))

                StaticWaveformPlaceholder(
                    modifier = Modifier.weight(1f).height(40.dp),
                    context = WaveformContext.Feed,
                    id = artifact.id
                )

                if (formattedDuration != null) {
                    Spacer(modifier = Modifier.width(Spacing.Medium))
                    Text(
                        text = formattedDuration,
                        style = ArtifactTheme.typography.labelSmall,
                        color = ArtifactTheme.colors.onSurfaceMuted,
                        maxLines = 1
                    )
                }
            }

            if (artifact.reactionCount > 0) {
                Spacer(modifier = Modifier.height(Spacing.Medium))
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.End,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    ResonanceDisplay(
                        counts = ArtifactReactionCounts(
                            artifactId = artifact.id,
                            totalCount = artifact.reactionCount,
                            visibility = artifact.reactionVisibility
                        ),
                        isOwner = false,
                        onClick = null
                    )
                }
            }
        }
    }
}

@Preview(showBackground = true, backgroundColor = 0xFF050505, widthDp = 320)
@Composable
fun PreviewArtifactCardNarrow() {
    androidx.compose.runtime.CompositionLocalProvider(LocalStartupStage provides com.saurabh.artifact.startup.StartupStage.STABLE) {
        ArtifactTheme {
            val mockArtifact = Artifact(
                id = "1",
                userId = "user_1",
                author = AuthorSnapshot(
                    name = "DeepThinker",
                    sigil = "◈"
                ),
                title = "Testing long username on narrow screen.",
                audioUrl = "",
                durationMs = 95000,
                emotion = "Overwhelmed"
            )
            ArtifactCard(
                artifact = mockArtifact,
                isPlaying = false,
                onPlayClick = {},
                modifier = Modifier.padding(Spacing.Medium)
            )
        }
    }
}

@Preview(showBackground = true, backgroundColor = 0xFF050505)
@Composable
fun PreviewArtifactCardWorstCase() {
    androidx.compose.runtime.CompositionLocalProvider(LocalStartupStage provides com.saurabh.artifact.startup.StartupStage.STABLE) {
        ArtifactTheme {
            val mockArtifact = Artifact(
                id = "1",
                userId = "user_1",
                author = AuthorSnapshot(
                    name = "DeepThinker",
                    sigil = "◈"
                ),
                title = "Worst case scenario with all elements present and very long content.",
                audioUrl = "",
                durationMs = 102000,
                emotion = "Overwhelmed"
            )
            ArtifactCard(
                artifact = mockArtifact,
                isPlaying = false,
                onPlayClick = {},
                modifier = Modifier.padding(Spacing.Medium)
            )
        }
    }
}

@Preview(showBackground = true, backgroundColor = 0xFF050505)
@Composable
fun PreviewArtifactCardAtmospheric() {
    androidx.compose.runtime.CompositionLocalProvider(LocalStartupStage provides com.saurabh.artifact.startup.StartupStage.STABLE) {
        ArtifactTheme {
            val mockArtifact = Artifact(
                id = "1",
                userId = "user_1",
                author = AuthorSnapshot(name = "QuietLoom"),
                title = "A reflection on the evening rain and the sound of silence.",
                audioUrl = "",
                durationMs = 120000,
                emotion = "Hopeful",
                reactionCount = 12
            )
            ArtifactCard(
                artifact = mockArtifact,
                isPlaying = true,
                onPlayClick = {},
                currentPosition = 30000,
                durationMs = 120000,
                currentUserId = "user_1",
                modifier = Modifier.padding(vertical = Spacing.Medium)
            )
        }
    }
}

/**
 * Compact interactive control displaying available chapter count.
 * Positioned in the card's bottom action bar to the left of ResonateDisplay.
 */
@Composable
fun ChapterCountControl(
    chapterCount: Int,
    isExpanded: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier
) {
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(12.dp),
        color = ArtifactTheme.colors.surfaceLoom,
        border = BorderStroke(
            width = 1.dp,
            color = if (isExpanded) {
                Color(0xFFFFB74D)
            } else {
                ArtifactTheme.colors.waveformInactive.copy(alpha = 0.5f)
            }
        ),
        modifier = modifier
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.Center
        ) {
            Icon(
                imageVector = Icons.AutoMirrored.Filled.FormatListBulleted,
                contentDescription = "$chapterCount Chapters",
                tint = if (isExpanded) Color(0xFFFFB74D) else ArtifactTheme.colors.onSurfaceAura,
                modifier = Modifier.size(14.dp)
            )
            Spacer(modifier = Modifier.width(6.dp))
            Text(
                text = "$chapterCount Chapters",
                style = ArtifactTheme.typography.labelSmall,
                color = if (isExpanded) Color(0xFFFFB74D) else ArtifactTheme.colors.onSurfaceAura,
                fontWeight = FontWeight.SemiBold
            )
            Spacer(modifier = Modifier.width(4.dp))
            Icon(
                imageVector = if (isExpanded) Icons.Rounded.KeyboardArrowUp else Icons.Rounded.KeyboardArrowDown,
                contentDescription = null,
                tint = if (isExpanded) Color(0xFFFFB74D) else ArtifactTheme.colors.onSurfaceMuted,
                modifier = Modifier.size(16.dp)
            )
        }
    }
}

/**
 * Horizontally swipeable chapter carousel expanded underneath ArtifactCard.
 * Displays one full card + next card partially visible (260dp width).
 */
@Composable
fun ArtifactChapterCarousel(
    chapters: List<ArtifactChapter>,
    onChapterClick: (ArtifactChapter) -> Unit,
    modifier: Modifier = Modifier
) {
    val configuration = LocalConfiguration.current

    LazyRow(
        contentPadding = PaddingValues(horizontal = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        modifier = modifier.fillMaxWidth()
    ) {
        itemsIndexed(chapters) { index, chapter ->
            val timeText = TimeUtils.formatDurationMillis(chapter.startTimeMs, configuration)

            Surface(
                onClick = { onChapterClick(chapter) },
                shape = RoundedCornerShape(14.dp),
                color = Color(0xFF1E1E24),
                border = BorderStroke(1.dp, Color(0xFFFFB74D).copy(alpha = 0.35f)),
                modifier = Modifier.width(260.dp)
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 12.dp)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = "CHAPTER ${index + 1}",
                            style = MaterialTheme.typography.labelSmall,
                            color = Color(0xFFFFB74D),
                            fontWeight = FontWeight.Bold,
                            letterSpacing = 0.8.sp
                        )
                        Text(
                            text = timeText,
                            style = MaterialTheme.typography.labelSmall,
                            color = Color.White.copy(alpha = 0.6f),
                            fontWeight = FontWeight.SemiBold
                        )
                    }

                    Spacer(modifier = Modifier.height(8.dp))

                    Text(
                        text = chapter.title,
                        style = MaterialTheme.typography.bodyMedium.copy(
                            lineHeight = 20.sp
                        ),
                        color = Color.White,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 4,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
        }
    }
}
