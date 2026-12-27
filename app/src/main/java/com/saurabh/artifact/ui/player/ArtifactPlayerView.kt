package com.saurabh.artifact.ui.player

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.saurabh.artifact.ui.components.base.AppButton
import com.saurabh.artifact.ui.components.base.AppEmptyState
import com.saurabh.artifact.ui.components.motion.MotionTokens
import com.saurabh.artifact.ui.player.components.AdvancedControlsSheet
import com.saurabh.artifact.ui.theme.GoldAura400
import com.saurabh.artifact.ui.theme.Obsidian950
import com.saurabh.artifact.ui.theme.ZIndexTokens
import com.saurabh.artifact.ui.components.AppSnackbarHost

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ArtifactPlayerView(
    onNavigateToDraftEdit: (String) -> Unit = {},
    onNavigateToPublish: (String) -> Unit = {},
    onReportArtifact: (String) -> Unit = {},
    onAuthorClick: (String) -> Unit = {},
    onResonatorsCountClick: (String) -> Unit = {},
    viewModel: PlayerViewModel = hiltViewModel(),
) {
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val snackbarHostState = remember { SnackbarHostState() }
    val context = androidx.compose.ui.platform.LocalContext.current
    var showOptionsSheet by remember { mutableStateOf(false) }
    var showCommentSheet by remember { mutableStateOf(false) }

    // Observe interaction errors from the ViewModel
    LaunchedEffect(Unit) {
        viewModel.interactionError.collect { errorMessage ->
            snackbarHostState.showSnackbar(
                message = errorMessage,
                duration = SnackbarDuration.Short
            )
        }
    }

    LaunchedEffect(Unit) {
        viewModel.shareEvent.collect { payload ->
            val shareText = com.saurabh.artifact.util.ShareFormatter.formatShareText(payload)

            val sendIntent = android.content.Intent().apply {
                action = android.content.Intent.ACTION_SEND
                putExtra(android.content.Intent.EXTRA_TEXT, shareText)
                type = "text/plain"
            }

            val shareIntent = android.content.Intent.createChooser(sendIntent, null)
            context.startActivity(shareIntent)
        }
    }
    
    // Safety check: if nothing is playing and we're hidden, render nothing.
    if ((uiState.currentArtifact == null) && (uiState.playerMode == PlayerMode.HIDDEN)) return

    // Handle back press to minimize player if expanded
    BackHandler(enabled = uiState.playerMode == PlayerMode.FULLSCREEN) {
        viewModel.setExpanded(false)
    }

    Box(modifier = Modifier.fillMaxSize()) {
        // 0. LOADING & ERROR OVERLAYS
        if (uiState.loadState == PlayerLoadState.LOADING) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Obsidian950)
                    .zIndex(ZIndexTokens.FULL_SCREEN_OVERLAYS + 2f),
                contentAlignment = Alignment.Center
            ) {
                CircularProgressIndicator(color = GoldAura400)
            }
        }

        if (uiState.loadState == PlayerLoadState.ERROR) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Obsidian950)
                    .zIndex(ZIndexTokens.FULL_SCREEN_OVERLAYS + 2f),
                contentAlignment = Alignment.Center
            ) {
                AppEmptyState(
                    title = "Something went wrong",
                    description = uiState.error ?: "Failed to load artifact",
                    emoji = "🌑",
                    action = {
                        AppButton(
                            text = "Retry",
                            onClick = {
                                uiState.currentPlayableArtifact?.let { 
                                    viewModel.playArtifactById(it.id, it.sourceType)
                                }
                            }
                        )
                    }
                )
            }
        }

        // 1. FULLSCREEN IMMERSIVE PLAYER
        AnimatedVisibility(
            visible = uiState.playerMode == PlayerMode.FULLSCREEN,
            enter = slideInVertically(
                initialOffsetY = { it }, 
                animationSpec = tween(MotionTokens.DURATION_LONG)
            ),
            exit = slideOutVertically(
                targetOffsetY = { it }, 
                animationSpec = tween(MotionTokens.DURATION_LONG)
            ),
            modifier = Modifier.zIndex(ZIndexTokens.FULL_SCREEN_OVERLAYS)
        ) {
            val artifact = uiState.currentArtifact
            val playable = uiState.currentPlayableArtifact
            val reviewInteractionState by viewModel.reviewInteractionState.collectAsStateWithLifecycle()
            
            if (artifact != null || playable != null) {
                ImmersivePlayerScreen(
                    artifact = artifact,
                    playableArtifact = playable,
                    uiState = uiState,
                    reviewInteractionState = reviewInteractionState,
                    onCollapse = { viewModel.setExpanded(expanded = false) },
                    onTogglePlayback = { viewModel.togglePlayPause() },
                    onRewind = { viewModel.rewind() },
                    onForward = { viewModel.forward() },
                    onSpeedChange = { viewModel.setPlaybackSpeed(it) },
                    onSeek = { viewModel.seekTo((it * uiState.durationMs).toLong()) },
                    onScrubbing = { viewModel.onScrubbing((it * uiState.durationMs).toLong()) },
                    onResonateClick = { viewModel.toggleResonate(it) },
                    onResonateConnectionClick = { viewModel.toggleResonanceConnection() },
                    onResonatorsCountClick = onResonatorsCountClick,
                    onSaveClick = { viewModel.toggleSave() },
                    onEditClick = { viewModel.onEditClick(onNavigateToDraftEdit) },
                    onPublishClick = { viewModel.onPublishClick(onNavigateToPublish) },
                    onDeleteClick = {
                        // Phase 2: Action Safety - Only allow draft deletion from Player
                        // Published artifacts must be deleted from Profile
                        viewModel.deleteCurrentArtifact()
                    },
                    onCommentClick = { showCommentSheet = true },
                    onMoreClick = { showOptionsSheet = true },
                    onAuthorClick = onAuthorClick,
                    onChapterSelect = { chapter -> viewModel.seekToChapter(chapter) },
                    onToggleChapterSelector = { viewModel.setShowChapterSelector(!uiState.showChapterSelector) },
                    onDismissChapterSelector = { viewModel.setShowChapterSelector(false) },
                    onDisagreeClick = { viewModel.onDisagreeClick() }
                )
            }
        }

        // 1.5 DISAGREE EXPLANATION SHEET
        val currentArtifact = uiState.currentArtifact
        if (uiState.showDisagreeExplanationSheet && currentArtifact != null) {
            Box(modifier = Modifier.zIndex(ZIndexTokens.MODAL_OVERLAYS)) {
                com.saurabh.artifact.ui.components.DisagreeExplanationSheet(
                    onDismiss = { viewModel.dismissDisagreeExplanationSheet() },
                    onSubmitComment = { _ ->
                        // Submitting explanation creates a standard comment using existing comment pipeline
                        showCommentSheet = true
                    }
                )
            }
        }

        // 2. COMMENT SYSTEM
        if (showCommentSheet && currentArtifact != null) {
            Box(modifier = Modifier.zIndex(ZIndexTokens.MODAL_OVERLAYS)) {
                com.saurabh.artifact.ui.comment.components.CommentSheetHost(
                    artifactId = currentArtifact.id,
                    onDismiss = { showCommentSheet = false },
                    onNavigateToProfile = { userId ->
                        onAuthorClick(userId)
                        showCommentSheet = false
                    }
                )
            }
        }

        // 3. ARTIFACT OPTIONS (SHARE, REPORT, ETC)
        if (showOptionsSheet) {
            val artifact = uiState.currentArtifact
            if (artifact != null) {
                com.saurabh.artifact.ui.components.ArtifactOptionsSheet(
                    isOwner = uiState.isOwner,
                    isPublic = artifact.isPublic,
                    isDraft = uiState.isOwner && artifact.isDraft, // Only owner's drafts are drafts in this context
                    onReportClick = {
                        onReportArtifact(artifact.id)
                        showOptionsSheet = false
                    },
                    onDismiss = { showOptionsSheet = false },
                    showDelete = false, // Centralize management in Profile
                    showSettings = false,
                    onShareClick = {
                        viewModel.onShareClicked()
                    }
                )
            }
        }

        // 3. ADVANCED CONTROLS
        if (uiState.showAdvancedControls) {
            Box(modifier = Modifier.zIndex(ZIndexTokens.MODAL_OVERLAYS)) {
                AdvancedControlsSheet(
                    isSilenceSkipEnabled = uiState.isSilenceSkipEnabled,
                    onSilenceSkipToggle = { viewModel.toggleSilenceSkipping() },
                    sleepTimerMillisRemaining = uiState.sleepTimerMillisRemaining,
                    onSleepTimerSelected = { viewModel.startSleepTimer(it) },
                    currentSpeed = uiState.playbackSpeed,
                    onSpeedSelected = { viewModel.setPlaybackSpeed(it) },
                    onReportClick = {
                        uiState.currentArtifact?.let { onReportArtifact(it.id) }
                        viewModel.setShowAdvancedControls(false)
                    },
                    onDismiss = { viewModel.setShowAdvancedControls(false) }
                )
            }
        }

        // 4. Error Notifications
        AppSnackbarHost(
            hostState = snackbarHostState,
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .zIndex(ZIndexTokens.FULL_SCREEN_OVERLAYS + 1f)
        )
    }
}
