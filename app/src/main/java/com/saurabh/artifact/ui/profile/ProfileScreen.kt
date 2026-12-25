package com.saurabh.artifact.ui.profile

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.*
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.paging.compose.collectAsLazyPagingItems
import com.saurabh.artifact.ui.profile.components.BioEditorSheet
import com.saurabh.artifact.ui.profile.components.ProfileHeader
import com.saurabh.artifact.ui.profile.components.draftSection
import com.saurabh.artifact.ui.profile.components.userArtifactsList
import com.saurabh.artifact.ui.components.AppSnackbarHost
import com.saurabh.artifact.ui.components.base.AppEmptyState
import com.saurabh.artifact.ui.theme.ArtifactTheme
import com.saurabh.artifact.ui.theme.Spacing

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ProfileScreen(
    onBack: () -> Unit,
    onEditIdentity: () -> Unit,
    onNavigateToSettings: () -> Unit,
    onNavigateToReview: (String) -> Unit,
    onNavigateToPublish: (String) -> Unit = {},
    onNavigateToResonanceList: (String, String, String) -> Unit = { _, _, _ -> },
    onNavigateToArtifactResonators: ((String, Boolean) -> Unit)? = null,
    onSaveBio: ((String) -> Unit)? = null,
    onRemoveBio: (() -> Unit)? = null,
    viewModel: ProfileViewModel = hiltViewModel()
) {
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val savedIds by viewModel.savedIds.collectAsStateWithLifecycle(emptySet())
    val savedArtifacts = viewModel.savedArtifacts.collectAsLazyPagingItems()
    val savedCreatorProfiles by viewModel.savedCreatorProfiles.collectAsStateWithLifecycle()
    val expandedChapterArtifactId by viewModel.expandedChapterArtifactId.collectAsStateWithLifecycle()

    LaunchedEffect(savedArtifacts.itemSnapshotList.items) {
        viewModel.resolveSavedCreators(savedArtifacts.itemSnapshotList.items)
    }
    
    val snackbarHostState = remember { SnackbarHostState() }
    val context = LocalContext.current

    LaunchedEffect(uiState.message) {
        uiState.message?.let { uiText ->
            snackbarHostState.showSnackbar(uiText.asString(context))
            viewModel.clearMessage()
        }
    }

    Scaffold(
        topBar = {
            CenterAlignedTopAppBar(
                title = { 
                    Text(
                        when {
                            uiState.isLoading -> "Profile"
                            uiState.isSelf -> "My Journey"
                            else -> uiState.userProfile?.anonymousName ?: "Profile"
                        },
                        fontWeight = FontWeight.Bold
                    ) 
                },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = "Back")
                    }
                },
                actions = {
                    if (uiState.isSelf) {
                        IconButton(onClick = onNavigateToSettings) {
                            Icon(Icons.Rounded.Settings, contentDescription = "Settings")
                        }
                    } else if (!uiState.isLoading) {
                        var menuExpanded by remember { mutableStateOf(false) }
                        Box {
                            IconButton(onClick = { menuExpanded = true }) {
                                Icon(Icons.Rounded.MoreVert, contentDescription = "More Options")
                            }
                            DropdownMenu(
                                expanded = menuExpanded,
                                onDismissRequest = { menuExpanded = false }
                            ) {
                                DropdownMenuItem(
                                    text = { 
                                        Text(if (uiState.isIgnored) "Stop Ignoring" else "Ignore Presence") 
                                    },
                                    leadingIcon = {
                                        Icon(
                                            imageVector = if (uiState.isIgnored) Icons.Rounded.Visibility else Icons.Rounded.VisibilityOff,
                                            contentDescription = null
                                        )
                                    },
                                    onClick = {
                                        menuExpanded = false
                                        viewModel.toggleIgnore()
                                    }
                                )
                            }
                        }
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = Color.Transparent
                )
            )
        },
        snackbarHost = { AppSnackbarHost(hostState = snackbarHostState) }
    ) { innerPadding ->
        Box(modifier = Modifier.fillMaxSize().padding(innerPadding)) {
            PullToRefreshBox(
                isRefreshing = uiState.isRefreshing,
                onRefresh = { viewModel.refresh() },
                modifier = Modifier.fillMaxSize()
            ) {
                LazyColumn(
                    modifier = Modifier.fillMaxSize()
                ) {
                    if (uiState.isLoading || uiState.isActionLoading) {
                        item {
                            LinearProgressIndicator(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(2.dp),
                                color = MaterialTheme.colorScheme.primary.copy(alpha = 0.5f)
                            )
                        }
                    }

                    item {
                        ProfileHeader(
                            user = uiState.userProfile,
                            sigilConfig = uiState.sigilConfig,
                            isSelf = uiState.isSelf,
                            isResonating = uiState.isResonating,
                            onResonateClick = { viewModel.toggleResonance() },
                            onEditClick = onEditIdentity,
                            onResonatorsClick = {
                                uiState.userProfile?.id?.let { id ->
                                    onNavigateToResonanceList(id, "resonance_in", "Resonators")
                                }
                            },
                            onResonatingClick = {
                                uiState.userProfile?.id?.let { id ->
                                    onNavigateToResonanceList(id, "resonance_out", "Following")
                                }
                            },
                            onEditBioClick = {
                                viewModel.openBioEditor()
                            },
                            isLoading = uiState.isLoading,
                            isActionLoading = uiState.isActionLoading
                        )
                    }

                    item {
                        val visibleTabs = remember(uiState.isSelf) {
                            if (uiState.isSelf) {
                                listOf(ProfileTab.PUBLISHED, ProfileTab.DRAFTS, ProfileTab.SAVED)
                            } else {
                                listOf(ProfileTab.PUBLISHED)
                            }
                        }
                        val selectedTabIndex = remember(visibleTabs, uiState.selectedTab) {
                            val index = visibleTabs.indexOf(uiState.selectedTab)
                            if (index in visibleTabs.indices) index else 0
                        }

                        SecondaryTabRow(
                            selectedTabIndex = selectedTabIndex,
                            containerColor = Color.Transparent,
                            contentColor = MaterialTheme.colorScheme.primary,
                            divider = {},
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 20.dp)
                                .padding(top = Spacing.Small, bottom = Spacing.Small)
                        ) {
                            visibleTabs.forEach { tab ->
                                Tab(
                                    selected = uiState.selectedTab == tab,
                                    onClick = { viewModel.selectTab(tab) },
                                    selectedContentColor = MaterialTheme.colorScheme.primary,
                                    unselectedContentColor = ArtifactTheme.colors.onSurfaceMuted,
                                    text = { 
                                        Text(
                                            text = tab.title,
                                            style = MaterialTheme.typography.titleSmall,
                                            fontWeight = if (uiState.selectedTab == tab) FontWeight.Bold else FontWeight.Normal,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.padding(vertical = Spacing.Small)
                                        ) 
                                    }
                                )
                            }
                        }
                    }

                    when (uiState.selectedTab) {
                        ProfileTab.PUBLISHED -> {
                            if (uiState.isError) {
                                item {
                                    AppEmptyState(
                                        title = "Unable to load profile",
                                        description = "Something went wrong while fetching reflections. Please try again.",
                                        action = {
                                            OutlinedButton(onClick = { viewModel.refresh() }) {
                                                Text("Retry")
                                            }
                                        }
                                    )
                                }
                            } else {
                                val viewedPersonaId = uiState.userProfile?.anonymousId?.takeIf { it.isNotBlank() }
                                val viewedUid = if (uiState.isSelf) {
                                    viewModel.currentUserId?.takeIf { it.isNotBlank() }
                                        ?: uiState.userProfile?.id?.takeIf {
                                            it.isNotBlank() && !it.startsWith("usr_") && it != viewedPersonaId
                                        }
                                } else {
                                    uiState.userProfile?.id?.takeIf {
                                        it.isNotBlank() && !it.startsWith("usr_") && it != viewedPersonaId
                                    }
                                }

                                userArtifactsList(
                                    artifacts = uiState.publishedArtifacts,
                                    currentlyPlayingArtifact = uiState.currentlyPlayingArtifact,
                                    isPlaying = uiState.isPlaying,
                                    isBuffering = uiState.isBuffering,
                                    currentPosition = uiState.currentPosition,
                                    duration = uiState.durationMs,
                                    isSelf = uiState.isSelf,
                                    currentUserId = viewModel.currentUserId,
                                    savedIds = savedIds,
                                    onPlayClick = { viewModel.playAudio(it) },
                                    onRename = { artifact, newTitle -> 
                                        viewModel.renamePublishedArtifact(artifact.id, newTitle)
                                    },
                                    onDelete = { artifact -> 
                                        viewModel.deletePublishedArtifact(artifact.id)
                                    },
                                    onSaveClick = { viewModel.toggleSave(it) },
                                    emptyMessage = if (uiState.isSelf) "You haven't shared any reflections yet." else "This journey is just beginning.",
                                    onResonatorsCountClick = onNavigateToArtifactResonators?.let { cb ->
                                        { artifact ->
                                            cb(artifact.id, artifact.userId == viewModel.currentUserId || uiState.isSelf)
                                        }
                                    },
                                    onLoadMore = { viewModel.loadMorePublished() },
                                    isLoadingMore = uiState.isMorePublishedLoading,
                                    hasMore = uiState.hasMorePublished,
                                    creatorProfile = if (!uiState.isSelf) uiState.userProfile else null,
                                    viewedPersonaId = viewedPersonaId,
                                    viewedUid = viewedUid,
                                    isPublishedList = true,
                                    expandedChapterArtifactId = expandedChapterArtifactId,
                                    onChapterCountClick = { viewModel.toggleChapterCarousel(it) },
                                    onChapterSelect = { artifact, chapter -> viewModel.playAudio(artifact, initialPositionMs = chapter.startTimeMs) }
                                )
                            }
                        }
                        ProfileTab.DRAFTS -> {
                            if (uiState.isSelf) {
                                draftSection(
                                    drafts = uiState.localDrafts,
                                    currentlyPlayingId = uiState.currentlyPlayingArtifact?.id,
                                    isPlaying = uiState.isPlaying,
                                    isBuffering = uiState.isBuffering,
                                    onPlayClick = { id -> onNavigateToReview(id) },
                                    onRename = { id, newTitle -> 
                                        viewModel.renameDraft(id, newTitle)
                                    },
                                    onPublishClick = { id -> onNavigateToPublish(id) },
                                    onDelete = { id -> 
                                        viewModel.deleteDraft(id)
                                    },
                                    onNavigateToSettings = onNavigateToSettings
                                )

                                if (uiState.cloudDrafts.isNotEmpty()) {
                                    userArtifactsList(
                                        artifacts = uiState.cloudDrafts,
                                        currentlyPlayingArtifact = uiState.currentlyPlayingArtifact,
                                        isPlaying = uiState.isPlaying,
                                        isBuffering = uiState.isBuffering,
                                        currentPosition = uiState.currentPosition,
                                        duration = uiState.durationMs,
                                        isSelf = true,
                                        currentUserId = viewModel.currentUserId,
                                        onPlayClick = { viewModel.playAudio(it) },
                                        onRename = { artifact, newTitle -> 
                                            viewModel.renamePublishedArtifact(artifact.id, newTitle)
                                        },
                                        onDelete = { artifact -> 
                                            viewModel.deletePublishedArtifact(artifact.id)
                                        },
                                        expandedChapterArtifactId = expandedChapterArtifactId,
                                        onChapterCountClick = { viewModel.toggleChapterCarousel(it) },
                                        onChapterSelect = { artifact, chapter -> viewModel.playAudio(artifact, initialPositionMs = chapter.startTimeMs) }
                                    )
                                }

                                if (uiState.localDrafts.isEmpty() && uiState.cloudDrafts.isEmpty()) {
                                    item {
                                        Box(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(vertical = 64.dp, horizontal = 32.dp),
                                            contentAlignment = androidx.compose.ui.Alignment.Center
                                        ) {
                                            Text(
                                                text = "No drafts waiting to be shared.",
                                                style = ArtifactTheme.typography.bodyLarge,
                                                color = ArtifactTheme.colors.onSurfaceMuted,
                                                textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                                                modifier = Modifier.alpha(0.6f)
                                            )
                                        }
                                    }
                                }
                            }
                        }
                        ProfileTab.SAVED -> {
                            userArtifactsList(
                                artifacts = savedArtifacts,
                                currentlyPlayingArtifact = uiState.currentlyPlayingArtifact,
                                isPlaying = uiState.isPlaying,
                                isBuffering = uiState.isBuffering,
                                currentPosition = uiState.currentPosition,
                                duration = uiState.durationMs,
                                isSelf = uiState.isSelf,
                                currentUserId = viewModel.currentUserId,
                                savedIds = savedIds,
                                onPlayClick = { viewModel.playAudio(it) },
                                onRename = { artifact, newTitle -> 
                                    viewModel.renamePublishedArtifact(artifact.id, newTitle)
                                },
                                onDelete = { artifact -> 
                                    viewModel.deletePublishedArtifact(artifact.id)
                                },
                                onSaveClick = { viewModel.toggleSave(it) },
                                emptyMessage = "Moments that resonate with you will stay here.",
                                onResonatorsCountClick = onNavigateToArtifactResonators?.let { cb ->
                                    { artifact ->
                                        cb(artifact.id, artifact.userId == viewModel.currentUserId || uiState.isSelf)
                                    }
                                },
                                creatorProfiles = savedCreatorProfiles,
                                expandedChapterArtifactId = expandedChapterArtifactId,
                                onChapterCountClick = { viewModel.toggleChapterCarousel(it) },
                                onChapterSelect = { artifact, chapter -> viewModel.playAudio(artifact, initialPositionMs = chapter.startTimeMs) }
                            )
                        }
                    }

                    item { Spacer(modifier = Modifier.height(100.dp)) }
                }
            }
        }
    }

    val activeUser = uiState.userProfile
    if (uiState.isBioEditorVisible && uiState.isSelf && activeUser != null) {
        BioEditorSheet(
            initialBio = activeUser.bio,
            isSaving = uiState.isBioSaving,
            saveErrorMessage = uiState.bioSaveError?.asString(context),
            onSave = { sanitizedBio ->
                onSaveBio?.invoke(sanitizedBio)
                viewModel.saveBio(sanitizedBio)
            },
            onRemove = {
                onRemoveBio?.invoke()
                viewModel.removeBio()
            },
            onDismiss = {
                viewModel.dismissBioEditor()
            },
        )
    }
}
