package com.saurabh.artifact.ui.profile.components

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.layout.size
import androidx.paging.compose.LazyPagingItems
import androidx.paging.compose.itemKey
import com.saurabh.artifact.model.Artifact
import com.saurabh.artifact.model.User

internal fun resolveReliableViewedUid(
    explicitUid: String?,
    creatorProfile: User?
): String? {
    val explicit = explicitUid?.trim()?.takeIf { it.isNotBlank() && !it.startsWith("usr_") }
    if (explicit != null) return explicit

    val profile = creatorProfile ?: return null
    val profileId = profile.id.trim()
    if (profileId.isBlank() || profileId.startsWith("usr_")) return null

    val profilePersonaId = profile.anonymousId.trim()
    if (profilePersonaId.isNotBlank() && profileId == profilePersonaId) return null

    return profileId
}

internal fun doesArtifactBelongToProfile(
    artifact: Artifact,
    viewedPersonaId: String?,
    viewedUid: String?
): Boolean {
    val normalizedPersonaId = viewedPersonaId?.trim()?.takeIf { it.isNotBlank() }
    val normalizedUid = viewedUid?.trim()?.takeIf { it.isNotBlank() && !it.startsWith("usr_") }

    val artifactPersonaId = artifact.author.anonymousId.trim()
    val matchesPersona = normalizedPersonaId != null &&
        artifactPersonaId.isNotBlank() &&
        artifactPersonaId == normalizedPersonaId

    val artifactUid = artifact.userId.trim()
    val matchesUid = normalizedUid != null &&
        artifactUid.isNotBlank() &&
        artifactUid == normalizedUid

    return matchesPersona || matchesUid
}

fun LazyListScope.userArtifactsList(
    artifacts: List<Artifact>,
    currentlyPlayingArtifact: Artifact?,
    isPlaying: Boolean,
    isBuffering: Boolean,
    currentPosition: Long,
    duration: Long,
    isSelf: Boolean,
    currentUserId: String? = null,
    onPlayClick: (Artifact) -> Unit,
    onRename: (Artifact, String) -> Unit,
    onDelete: (Artifact) -> Unit,
    onSaveClick: (Artifact) -> Unit = {},
    savedIds: Set<String> = emptySet(),
    emptyMessage: String? = null,
    onResonatorsCountClick: ((Artifact) -> Unit)? = null,
    onLoadMore: () -> Unit = {},
    isLoadingMore: Boolean = false,
    hasMore: Boolean = false,
    creatorProfile: User? = null,
    creatorProfiles: Map<String, User> = emptyMap(),
    viewedPersonaId: String? = null,
    viewedUid: String? = null,
    isPublishedList: Boolean = false,
    expandedChapterArtifactId: String? = null,
    onChapterCountClick: ((String) -> Unit)? = null,
    onChapterSelect: ((Artifact, com.saurabh.artifact.model.ArtifactChapter) -> Unit)? = null,
) {
    val effectiveViewedPersonaId = viewedPersonaId?.trim()?.takeIf { it.isNotBlank() }
        ?: creatorProfile?.anonymousId?.trim()?.takeIf { it.isNotBlank() }
    val effectiveViewedUid = resolveReliableViewedUid(
        explicitUid = viewedUid,
        creatorProfile = creatorProfile
    )

    if (artifacts.isNotEmpty()) {
        items(artifacts, key = { it.id }) { artifact ->
            val index = artifacts.indexOf(artifact)
            if (index >= artifacts.size - 3 && hasMore && !isLoadingMore) {
                LaunchedEffect(artifacts.size) {
                    onLoadMore()
                }
            }

            val isCurrent = currentlyPlayingArtifact?.id == artifact.id
            val isSaved = savedIds.contains(artifact.id)
            val isOwner = currentUserId != null && artifact.userId == currentUserId
            val progress by remember(isCurrent, currentPosition, duration) {
                derivedStateOf { 
                    if (isCurrent && duration > 0) currentPosition.toFloat() / duration else 0f 
                }
            }
            val mappedCreatorProfile = creatorProfiles[artifact.userId]
                ?: creatorProfiles[artifact.author.anonymousId]
            val effectiveCreatorProfile = mappedCreatorProfile ?: creatorProfile?.takeIf { profile ->
                doesArtifactBelongToProfile(
                    artifact = artifact,
                    viewedPersonaId = profile.anonymousId,
                    viewedUid = resolveReliableViewedUid(explicitUid = null, creatorProfile = profile)
                )
            }
            val belongsToViewedProfile = (isPublishedList && isSelf) ||
                doesArtifactBelongToProfile(
                    artifact = artifact,
                    viewedPersonaId = effectiveViewedPersonaId,
                    viewedUid = effectiveViewedUid
                )

            Box(modifier = Modifier.padding(horizontal = 20.dp)) {
                ProfileArtifactCard(
                    artifact = artifact,
                    isDraft = false,
                    isOwner = isOwner || isSelf, // if isSelf is true, we assume ownership of published/draft lists
                    isPlaying = isCurrent && isPlaying,
                    isBuffering = isCurrent && isBuffering,
                    isSaved = isSaved,
                    progress = progress,
                    onPlayClick = { onPlayClick(artifact) },
                    onRename = { newTitle -> onRename(artifact, newTitle) },
                    onDelete = { onDelete(artifact) },
                    onUnsave = { onSaveClick(artifact) },
                    onResonatorsCountClick = onResonatorsCountClick?.let { cb -> { cb(artifact) } },
                    creatorProfile = effectiveCreatorProfile,
                    showCreatorIdentity = !belongsToViewedProfile,
                    isChaptersExpanded = expandedChapterArtifactId == artifact.id,
                    onChapterCountClick = onChapterCountClick,
                    onChapterSelect = onChapterSelect
                )
            }
        }

        if (isLoadingMore) {
            item {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(16.dp),
                    contentAlignment = androidx.compose.ui.Alignment.Center
                ) {
                    androidx.compose.material3.CircularProgressIndicator(
                        modifier = Modifier.size(24.dp),
                        strokeWidth = 2.dp
                    )
                }
            }
        }
    } else if (emptyMessage != null) {
        item {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 64.dp, horizontal = 32.dp),
                contentAlignment = androidx.compose.ui.Alignment.Center
            ) {
                androidx.compose.material3.Text(
                    text = emptyMessage,
                    style = com.saurabh.artifact.ui.theme.ArtifactTheme.typography.bodyLarge,
                    color = com.saurabh.artifact.ui.theme.ArtifactTheme.colors.onSurfaceMuted,
                    textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                    modifier = Modifier.alpha(0.6f)
                )
            }
        }
    }
}

fun LazyListScope.userArtifactsList(
    artifacts: LazyPagingItems<Artifact>,
    currentlyPlayingArtifact: Artifact?,
    isPlaying: Boolean,
    isBuffering: Boolean,
    currentPosition: Long,
    duration: Long,
    isSelf: Boolean,
    currentUserId: String? = null,
    onPlayClick: (Artifact) -> Unit,
    onRename: (Artifact, String) -> Unit,
    onDelete: (Artifact) -> Unit,
    onSaveClick: (Artifact) -> Unit = {},
    savedIds: Set<String> = emptySet(),
    emptyMessage: String? = null,
    onResonatorsCountClick: ((Artifact) -> Unit)? = null,
    creatorProfile: User? = null,
    creatorProfiles: Map<String, User> = emptyMap(),
    viewedPersonaId: String? = null,
    viewedUid: String? = null,
    isPublishedList: Boolean = false,
    expandedChapterArtifactId: String? = null,
    onChapterCountClick: ((String) -> Unit)? = null,
    onChapterSelect: ((Artifact, com.saurabh.artifact.model.ArtifactChapter) -> Unit)? = null,
) {
    val effectiveViewedPersonaId = viewedPersonaId?.trim()?.takeIf { it.isNotBlank() }
        ?: creatorProfile?.anonymousId?.trim()?.takeIf { it.isNotBlank() }
    val effectiveViewedUid = resolveReliableViewedUid(
        explicitUid = viewedUid,
        creatorProfile = creatorProfile
    )

    if (artifacts.itemCount > 0) {
        items(
            count = artifacts.itemCount,
            key = artifacts.itemKey { it.id }
        ) { index ->
            val artifact = artifacts[index] ?: return@items

            val isCurrent = currentlyPlayingArtifact?.id == artifact.id
            val isSaved = savedIds.contains(artifact.id)
            val isOwner = currentUserId != null && artifact.userId == currentUserId
            val progress by remember(isCurrent, currentPosition, duration) {
                derivedStateOf { 
                    if (isCurrent && duration > 0) currentPosition.toFloat() / duration else 0f 
                }
            }
            val mappedCreatorProfile = creatorProfiles[artifact.userId]
                ?: creatorProfiles[artifact.author.anonymousId]
            val effectiveCreatorProfile = mappedCreatorProfile ?: creatorProfile?.takeIf { profile ->
                doesArtifactBelongToProfile(
                    artifact = artifact,
                    viewedPersonaId = profile.anonymousId,
                    viewedUid = resolveReliableViewedUid(explicitUid = null, creatorProfile = profile)
                )
            }
            val belongsToViewedProfile = (isPublishedList && isSelf) ||
                doesArtifactBelongToProfile(
                    artifact = artifact,
                    viewedPersonaId = effectiveViewedPersonaId,
                    viewedUid = effectiveViewedUid
                )

            Box(modifier = Modifier.padding(horizontal = 20.dp)) {
                ProfileArtifactCard(
                    artifact = artifact,
                    isDraft = false,
                    isOwner = isOwner || isSelf,
                    isPlaying = isCurrent && isPlaying,
                    isBuffering = isCurrent && isBuffering,
                    isSaved = isSaved,
                    progress = progress,
                    onPlayClick = { onPlayClick(artifact) },
                    onRename = { newTitle -> onRename(artifact, newTitle) },
                    onDelete = { onDelete(artifact) },
                    onUnsave = { onSaveClick(artifact) },
                    onResonatorsCountClick = onResonatorsCountClick?.let { cb -> { cb(artifact) } },
                    creatorProfile = effectiveCreatorProfile,
                    showCreatorIdentity = !belongsToViewedProfile,
                    isChaptersExpanded = expandedChapterArtifactId == artifact.id,
                    onChapterCountClick = onChapterCountClick,
                    onChapterSelect = onChapterSelect
                )
            }
        }

        val loadState = artifacts.loadState
        if (loadState.append is androidx.paging.LoadState.Loading) {
            item {
                Box(
                    modifier = Modifier.fillMaxWidth().padding(16.dp),
                    contentAlignment = androidx.compose.ui.Alignment.Center
                ) {
                    androidx.compose.material3.CircularProgressIndicator(
                        modifier = Modifier.size(24.dp),
                        strokeWidth = 2.dp
                    )
                }
            }
        }
    } else if (artifacts.loadState.refresh is androidx.paging.LoadState.NotLoading && emptyMessage != null) {
        item {
            Box(
                modifier = Modifier.fillMaxWidth().padding(vertical = 64.dp, horizontal = 32.dp),
                contentAlignment = androidx.compose.ui.Alignment.Center
            ) {
                androidx.compose.material3.Text(
                    text = emptyMessage,
                    style = com.saurabh.artifact.ui.theme.ArtifactTheme.typography.bodyLarge,
                    color = com.saurabh.artifact.ui.theme.ArtifactTheme.colors.onSurfaceMuted,
                    textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                    modifier = Modifier.alpha(0.6f)
                )
            }
        }
    }
}
