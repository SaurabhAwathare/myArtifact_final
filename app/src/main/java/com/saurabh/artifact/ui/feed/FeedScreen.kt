package com.saurabh.artifact.ui.feed

import android.content.Intent
import androidx.core.net.toUri
import androidx.compose.animation.*
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.paging.compose.collectAsLazyPagingItems
import androidx.paging.compose.itemKey
import kotlinx.coroutines.delay
import androidx.compose.ui.zIndex
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.ui.components.ArtifactCard
import com.saurabh.artifact.ui.components.AmbientUploadBar
import com.saurabh.artifact.ui.components.HumanALogo
import com.saurabh.artifact.ui.components.CrisisSupportCard
import com.saurabh.artifact.ui.components.EmotionList
import com.saurabh.artifact.ui.components.state.EmptyFeedState
import com.saurabh.artifact.ui.components.state.FeedErrorState
import com.saurabh.artifact.domain.feed.FeedErrorClassification
import com.saurabh.artifact.ui.components.ReflectionPromptCard
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import com.saurabh.artifact.ui.components.motion.FadeInContent
import com.saurabh.artifact.ui.components.state.LoadingPlaceholder
import com.saurabh.artifact.ui.theme.Spacing
import com.saurabh.artifact.ui.components.recording.AuraDock
import com.saurabh.artifact.ui.components.AppSnackbarHost
import com.saurabh.artifact.data.local.RecordingStatus
import com.saurabh.artifact.startup.StartupStage
import com.saurabh.artifact.startup.StartupMetrics
import com.saurabh.artifact.ui.components.PetalChip
import com.saurabh.artifact.model.avatar.AvatarConfiguration
import com.saurabh.artifact.ui.components.ArtifactAvatar
import com.saurabh.artifact.ui.theme.ArtifactTheme
import com.saurabh.artifact.ui.theme.CardShape
import com.saurabh.artifact.ui.theme.GoldAura500
import com.saurabh.artifact.util.StartupTracer
import com.saurabh.artifact.ui.components.BrandTitle
import com.saurabh.artifact.model.Artifact
import com.saurabh.artifact.model.FeedArtifact
import com.saurabh.artifact.model.FeedDisplayItem
import com.saurabh.artifact.model.ReflectionPrompt
import com.saurabh.artifact.model.FeedbackType
import com.saurabh.artifact.BuildConfig
import androidx.activity.ComponentActivity
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.paging.LoadState
import androidx.paging.compose.LazyPagingItems
import kotlin.time.Duration.Companion.milliseconds

/**
 * Determines AuraDock visibility on the Feed screen.
 * MiniRecorder is the sole persistent recording entry point during RECORDING and PAUSED states.
 * AuraDock is only visible during non-recording entry states: IDLE, PREPARING, and COUNTDOWN.
 */
fun isAuraDockVisible(recordingStatus: RecordingStatus): Boolean = recordingStatus in listOf(
    RecordingStatus.IDLE,
    RecordingStatus.PREPARING,
    RecordingStatus.COUNTDOWN,
)

/**
 * Calculates the bottom content padding for the Feed LazyColumn.
 * When AuraDock is visible, 120dp padding clears the dock.
 * When AuraDock is hidden (RECORDING, PAUSED, etc.), 20dp baseline padding is used.
 */
fun calculateFeedBottomPadding(recordingStatus: RecordingStatus): Dp =
    if (isAuraDockVisible(recordingStatus)) {
        120.dp
    } else {
        20.dp
    }

@OptIn(ExperimentalMaterial3Api::class, kotlinx.coroutines.FlowPreview::class, ExperimentalFoundationApi::class)
@Composable
fun FeedScreen(
    onNavigateToRecord: (promptId: String?, promptText: String?) -> Unit,
    onNavigateToProfile: () -> Unit,
    onNavigateToNotifications: () -> Unit,
    onNavigateToDebugMenu: () -> Unit,
    onReportArtifact: (String) -> Unit,
    onAuthorClick: (String) -> Unit = {},
    onResonatorsCountClick: ((String) -> Unit)? = null,
    onNavigateToSecurity: () -> Unit = {},
    onNavigateToMyQuestionBank: () -> Unit = {},
    recordingStatus: RecordingStatus = RecordingStatus.IDLE,
    viewModel: FeedViewModel = hiltViewModel(),
    listState: LazyListState = rememberLazyListState(),
) {
    val logger = ArtifactTheme.logger
    logger.trace(DiagnosticCategory.FEED, "FEED_SCREEN_COMPOSITION")
    
    val recentArtifacts = viewModel.artifacts.collectAsLazyPagingItems()
    
    val isRankedLoading by viewModel.isRankedLoading.collectAsStateWithLifecycle()
    val stage by viewModel.startupStage.collectAsStateWithLifecycle()
    
    val selectedEmotion by viewModel.selectedEmotion.collectAsStateWithLifecycle()
    val publishState by viewModel.currentPublishState.collectAsStateWithLifecycle()
    val isSuppressionReady by viewModel.isSuppressionReady.collectAsStateWithLifecycle()

    val refreshState = recentArtifacts.loadState.refresh
    var committedEmotion by remember { mutableStateOf(selectedEmotion) }

    LaunchedEffect(isSuppressionReady) {
        if (isSuppressionReady && recentArtifacts.loadState.refresh is LoadState.Error) {
            recentArtifacts.retry()
        }
    }

    LaunchedEffect(refreshState, selectedEmotion) {
        if (selectedEmotion != committedEmotion && refreshState !is LoadState.Loading) {
            committedEmotion = selectedEmotion
        }
    }

    val isTransitioning = selectedEmotion != committedEmotion

    val feedUiState by viewModel.uiState.collectAsStateWithLifecycle()
    val reflectionPrompt by viewModel.reflectionPrompt.collectAsStateWithLifecycle()
    val isRefreshing by viewModel.isRefreshing.collectAsStateWithLifecycle()
    val hasNewContent by viewModel.hasNewContent.collectAsStateWithLifecycle()

    // New Viewport-aware Hydration Logic
    ViewportCoordinator(state = listState, viewModel = viewModel)

    LaunchedEffect(Unit) {
        // Wait for first frame and navigation to settle
        withFrameNanos { }
        delay(100.milliseconds) // Reduced from 300ms for faster hydration
        logger.debug(DiagnosticCategory.FEED, "FEED_START_TRIGGERED")
        StartupTracer.mark("FeedScreen: viewModel.start() triggered")
        viewModel.start()
    }

    val error by viewModel.error.collectAsStateWithLifecycle()
    val snackbarHostState = remember { SnackbarHostState() }

    val context = LocalContext.current
    LaunchedEffect(error) {
        error?.let { uiError ->
            val result = snackbarHostState.showSnackbar(
                message = uiError.message.asString(context),
                actionLabel = uiError.actionLabel?.asString(context),
                duration = if (uiError.actionLabel != null) SnackbarDuration.Indefinite else SnackbarDuration.Short,
            )
            if (result == SnackbarResult.ActionPerformed) {
                uiError.onAction?.invoke()
            }
            viewModel.clearError()
        }
    }

    Scaffold(
        modifier = Modifier.fillMaxSize(),
        containerColor = MaterialTheme.colorScheme.background,
        contentWindowInsets = WindowInsets.systemBars,
        topBar = {
            FeedTopBar(
                viewModel = viewModel,
                onNavigateToNotifications = onNavigateToNotifications,
                onNavigateToProfile = onNavigateToProfile,
                onNavigateToDebugMenu = onNavigateToDebugMenu
            )
        },
        snackbarHost = { AppSnackbarHost(snackbarHostState) },
        floatingActionButton = {
            val isAuraDockVisible = isAuraDockVisible(recordingStatus)
            AuraDock(
                onInitiate = { onNavigateToRecord(null, null) },
                status = recordingStatus,
                isVisible = isAuraDockVisible,
                modifier = Modifier.padding(bottom = 16.dp)
            )
        },
        floatingActionButtonPosition = FabPosition.End
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
        ) {
            FeedVibeHeader(
                selectedEmotion = selectedEmotion,
                onEmotionSelect = { viewModel.setEmotionFilter(it) },
                isTransitioning = isTransitioning
            )

            AmbientUploadBar(
                state = publishState,
                onRetry = { viewModel.retryPublish(it) }
            ) { viewModel.cancelPublish() }

            Box(modifier = Modifier.weight(1f)) {
                PullToRefreshBox(
                    isRefreshing = isRefreshing,
                    onRefresh = { viewModel.refreshFeed() },
                    indicator = {
                        PullToRefreshDefaults.Indicator(
                            state = rememberPullToRefreshState(),
                            isRefreshing = isRefreshing,
                            modifier = Modifier.align(Alignment.TopCenter),
                            containerColor = MaterialTheme.colorScheme.surface,
                            color = Color(0xFFFFB84D) // Warm Amber
                        )
                    }
                ) {
                    FeedContent(
                        isRankedLoading = isRankedLoading,
                        artifacts = recentArtifacts,
                        listState = listState,
                        viewModel = viewModel,
                        reflectionPrompt = reflectionPrompt,
                        stage = stage,
                        onNavigateToRecord = onNavigateToRecord,
                        onReportClick = onReportArtifact,
                        onAuthorClick = onAuthorClick,
                        onResonatorsCountClick = onResonatorsCountClick,
                        onNavigateToSecurity = onNavigateToSecurity,
                        onNavigateToMyQuestionBank = onNavigateToMyQuestionBank,
                        selectedEmotion = selectedEmotion,
                        committedEmotion = committedEmotion,
                        recordingStatus = recordingStatus
                    )
                }

                // Floating New Content Indicator - Moved outside PullToRefreshBox to avoid ColumnScope issues
                NewContentOverlay(
                    visible = hasNewContent && !isRefreshing,
                    onRefresh = { viewModel.refreshFeed() },
                    modifier = Modifier
                        .align(Alignment.TopCenter)
                        .padding(top = 12.dp)
                        .zIndex(1f)
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)
@Composable
internal fun FeedTopBar(
    viewModel: FeedViewModel,
    onNavigateToNotifications: () -> Unit,
    onNavigateToProfile: () -> Unit,
    onNavigateToDebugMenu: () -> Unit,
    modifier: Modifier = Modifier
) {
    val currentUser = ArtifactTheme.currentUser

    CenterAlignedTopAppBar(
        title = {
            BrandTitle(
                style = MaterialTheme.typography.titleLarge,
                modifier = Modifier
                    .alpha(0.8f)
                    .then(
                        if (BuildConfig.DEBUG) {
                            Modifier.combinedClickable(
                                onClick = {},
                                onLongClick = onNavigateToDebugMenu
                            )
                        } else {
                            Modifier
                        }
                    )
            )
        },
        actions = {
            val unreadCount by viewModel.unreadCount.collectAsStateWithLifecycle()

            IconButton(onClick = onNavigateToNotifications) {
                BadgedBox(
                    badge = {
                        if (unreadCount > 0) {
                            Badge(
                                containerColor = Color(0xFFFFB84D), // Warm Amber
                                modifier = Modifier.size(6.dp)
                            )
                        }
                    }
                ) {
                    Icon(
                        Icons.Rounded.Notifications,
                        contentDescription = if (unreadCount > 0)
                            "New activity available"
                        else "Notifications"
                    )
                }
            }
            IconButton(
                onClick = onNavigateToProfile,
                modifier = Modifier.semantics {
                    contentDescription = "Inner Space"
                }
            ) {
                if (currentUser != null) {
                    ArtifactAvatar(
                        config = currentUser.avatarConfig ?: AvatarConfiguration.DEFAULT,
                        size = 32.dp
                    )
                } else {
                    Icon(Icons.Rounded.Person, contentDescription = null)
                }
            }
        },
        colors = TopAppBarDefaults.topAppBarColors(
            containerColor = MaterialTheme.colorScheme.background.copy(alpha = 0.95f),
            titleContentColor = MaterialTheme.colorScheme.onBackground,
            actionIconContentColor = MaterialTheme.colorScheme.onBackground.copy(alpha = 0.7f)
        ),
        modifier = modifier
    )
}

@Composable
private fun FeedVibeHeader(
    selectedEmotion: String?,
    onEmotionSelect: (String?) -> Unit,
    modifier: Modifier = Modifier,
    isTransitioning: Boolean = false
) {
    Column(modifier = modifier.padding(bottom = 4.dp)) {
        LazyRow(
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 4.dp),
            contentPadding = PaddingValues(horizontal = 20.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            item {
                PetalChip(
                    label = "All",
                    selected = selectedEmotion == null,
                    onClick = { onEmotionSelect(null) }
                )
            }
            items(EmotionList) { emotion ->
                PetalChip(
                    label = emotion.label,
                    selected = selectedEmotion == emotion.label,
                    onClick = { onEmotionSelect(emotion.label) }
                )
            }
        }

        // Fixed-height indicator container prevents layout jumps during filter transitions
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(6.dp)
                .padding(top = 2.dp),
            contentAlignment = Alignment.Center
        ) {
            if (isTransitioning) {
                LinearProgressIndicator(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 20.dp)
                        .height(2.dp),
                    color = Color(0xFFFFB84D), // Warm Amber
                    trackColor = Color.Transparent
                )
            }
        }
    }
}

@Composable
internal fun FeedContent(
    artifacts: LazyPagingItems<FeedDisplayItem>,
    isRankedLoading: Boolean,
    listState: LazyListState,
    viewModel: FeedViewModel,
    reflectionPrompt: ReflectionPrompt?,
    stage: StartupStage,
    onNavigateToRecord: (promptId: String?, promptText: String?) -> Unit,
    onReportClick: (String) -> Unit,
    onAuthorClick: (String) -> Unit,
    onNavigateToSecurity: () -> Unit,
    modifier: Modifier = Modifier,
    onResonatorsCountClick: ((String) -> Unit)? = null,
    onNavigateToMyQuestionBank: () -> Unit = {},
    selectedEmotion: String? = null,
    committedEmotion: String? = null,
    recordingStatus: RecordingStatus = RecordingStatus.IDLE
) {
    val refreshState = artifacts.loadState.refresh

    val isTransitioning = selectedEmotion != committedEmotion
    var expandedChapterArtifactId by rememberSaveable { mutableStateOf<String?>(null) }
    val isRestorationPending = (refreshState as? LoadState.Error)?.error is com.saurabh.artifact.model.AppError.SuppressionRestorationPendingException
    val isInitialLoading = (refreshState is LoadState.Loading || isRestorationPending) && artifacts.itemCount == 0
    val isError = (refreshState is LoadState.Error && !isRestorationPending) && artifacts.itemCount == 0
    val isEmpty = !isTransitioning && refreshState !is LoadState.Loading && !isRestorationPending && artifacts.itemCount == 0
    val showOverlay = isInitialLoading || isError || isEmpty

    val feedErrorClassification by produceState<FeedErrorClassification?>(
        initialValue = null,
        key1 = refreshState
    ) {
        val error = (refreshState as? LoadState.Error)?.error
        value = if (error != null) {
            viewModel.classifyFeedError(error)
        } else {
            null
        }
    }

    val bottomPadding = calculateFeedBottomPadding(recordingStatus)

    Box(modifier = modifier) {
        // ALWAYS keep LazyColumn in composition tree to preserve scroll restoration anchor.
        // Even if empty, the Paging library will soon populate it from Room if SKIP_INITIAL_REFRESH was used.
        LazyColumn(
            state = listState,
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(20.dp, 0.dp, 20.dp, bottomPadding),
            verticalArrangement = Arrangement.spacedBy(24.dp)
        ) {
            item(key = "header") {
                FeedHeader(
                    viewModel = viewModel, 
                    reflectionPrompt = reflectionPrompt, 
                    stage = stage, 
                    onNavigateToRecord = onNavigateToRecord, 
                    onNavigateToSecurity = onNavigateToSecurity,
                    onNavigateToMyQuestionBank = onNavigateToMyQuestionBank,
                    selectedEmotion = committedEmotion
                )
            }

            items(
                count = artifacts.itemCount,
                key = artifacts.itemKey { it.id }
            ) { index ->
                val item = artifacts[index]
                when (item) {
                    is FeedDisplayItem.ArtifactItem -> {
                        ArtifactItem(
                            artifactId = item.artifact.id,
                            viewModel = viewModel,
                            onReportClick = onReportClick,
                            onAuthorClick = onAuthorClick,
                            onResonatorsCountClick = onResonatorsCountClick,
                            feedArtifact = FeedArtifact(item.artifact),
                            selectedEmotionFilter = committedEmotion,
                            isChaptersExpanded = (expandedChapterArtifactId == item.artifact.id),
                            onChapterCountClick = { targetId ->
                                expandedChapterArtifactId = if (expandedChapterArtifactId == targetId) null else targetId
                            },
                            onChapterSelect = { artifact, chapter ->
                                expandedChapterArtifactId = null
                                viewModel.playAudio(artifact, initialPositionMs = chapter.startTimeMs)
                                viewModel.onArtifactFocused(artifact.id)
                            }
                        )
                    }
                    is FeedDisplayItem.BreakItem -> {
                        BreathBreakItem()
                    }
                    null -> { /* Paging placeholder */ }
                }
            }

            if (artifacts.loadState.append is LoadState.Loading) {
                item(key = "loading_indicator") { LoadingIndicator() }
            }

            if (artifacts.itemCount > 0) {
                item(key = "drawn_signal") {
                    val context = LocalContext.current
                    LaunchedEffect(Unit) {
                        (context as? ComponentActivity)?.reportFullyDrawn()
                    }
                }
            }
        }

        // Overlay loading, error, or empty states when the paging items are empty.
        // Preserves existing content during filter transitions without flashing skeleton.
        if (showOverlay) {
            FadeInContent(
                visible = true,
                modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)
            ) {
                when {
                    isInitialLoading -> {
                        FeedLoadingState(modifier = Modifier.fillMaxSize())
                    }
                    isError -> {
                        FeedErrorState(
                            onRetry = {
                                viewModel.refreshFeed()
                                artifacts.retry()
                            },
                            classification = feedErrorClassification,
                            modifier = Modifier.fillMaxSize()
                        )
                    }
                    else -> {
                        EmptyFeedState(
                            onRecordClick = { onNavigateToRecord(null, null) },
                            selectedEmotion = committedEmotion
                        )
                    }
                }
            }
        }
    }
}

@Composable
fun FeedHeader(
    viewModel: FeedViewModel, 
    reflectionPrompt: ReflectionPrompt?, 
    stage: StartupStage,
    onNavigateToRecord: (promptId: String?, promptText: String?) -> Unit,
    modifier: Modifier = Modifier,
    onNavigateToSecurity: () -> Unit = {},
    onNavigateToMyQuestionBank: () -> Unit = {},
    selectedEmotion: String? = null
) {
    val logger = ArtifactTheme.logger
    val feedUiState by viewModel.uiState.collectAsStateWithLifecycle()
    val isPromptLoading by viewModel.isPromptLoading.collectAsStateWithLifecycle()
    val safetyLevel by viewModel.safetyLevel.collectAsStateWithLifecycle()
    val isCrisis by viewModel.isCrisis.collectAsStateWithLifecycle()
    val isMnemonicSaved by viewModel.isMnemonicSaved.collectAsStateWithLifecycle()
    val recoveryStatus by viewModel.recoveryStatus.collectAsStateWithLifecycle()
    val context = LocalContext.current
    
    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(16.dp)
    ) {
        if (isCrisis) {
            CrisisSupportCard(
                onCallHelp = { 
                    try {
                        val intent = Intent(Intent.ACTION_DIAL).apply {
                            data = "tel:988".toUri()
                        }
                        context.startActivity(intent)
                    } catch (e: Exception) {
                        logger.error(DiagnosticCategory.FEED, "DIALER_LAUNCH_FAILED", throwable = e)
                    }
                },
                onContinue = { viewModel.dismissCrisis() }
            )
        }

        if (selectedEmotion == null) {
            if (!isMnemonicSaved && recoveryStatus != com.saurabh.artifact.security.AccountRecoveryStatus.UNEVALUATED && recoveryStatus != com.saurabh.artifact.security.AccountRecoveryStatus.UNAVAILABLE && (stage >= StartupStage.IMMERSION)) {
                SecurityNudgeCard(onClick = onNavigateToSecurity)
            }

            // Defer heavy prompt card rendering until IMMERSION stage
            val isPromptVisible = stage >= StartupStage.IMMERSION && 
                (reflectionPrompt != null || feedUiState.isPersonalBankEmpty || feedUiState.isPersonalBankCompleted)

            FadeInContent(visible = isPromptVisible) {
                ReflectionPromptCard(
                    prompt = reflectionPrompt,
                    isLoading = isPromptLoading,
                    safetyLevel = safetyLevel,
                    questionSource = feedUiState.questionSource,
                    personalProgress = feedUiState.personalQuestionProgress,
                    isPersonalBankEmpty = feedUiState.isPersonalBankEmpty,
                    isPersonalBankCompleted = feedUiState.isPersonalBankCompleted,
                    onUse = { promptId, promptText -> onNavigateToRecord(promptId, promptText) },
                    onRefresh = { viewModel.refreshReflectionPrompt() },
                    onManagePersonalBank = onNavigateToMyQuestionBank
                )
            }
        }
    }
}

@Composable
fun ArtifactItem(
    artifactId: String,
    viewModel: FeedViewModel,
    onReportClick: (String) -> Unit,
    onAuthorClick: (String) -> Unit,
    modifier: Modifier = Modifier,
    onResonatorsCountClick: ((String) -> Unit)? = null,
    feedArtifact: FeedArtifact? = null,
    selectedEmotionFilter: String? = null,
    isChaptersExpanded: Boolean = false,
    onChapterCountClick: ((String) -> Unit)? = null,
    onChapterSelect: ((Artifact, com.saurabh.artifact.model.ArtifactChapter) -> Unit)? = null
) {
    // Isolated State Collection: This item ONLY recomposes when its specific artifact data or status changes
    val artifact by remember(viewModel, artifactId) {
        viewModel.getArtifactFlow(artifactId)
    }.collectAsStateWithLifecycle(initialValue = null)

    val artifactDetail by remember(viewModel, artifactId) {
        viewModel.getArtifactDetailFlow(artifactId)
    }.collectAsStateWithLifecycle(initialValue = null)

    val reason by remember(viewModel, artifactId) {
        viewModel.getRecommendationReason(artifactId)
    }.collectAsStateWithLifecycle(initialValue = null)

    val isPlaying by remember(viewModel, artifactId) {
        viewModel.isArtifactPlaying(artifactId)
    }.collectAsStateWithLifecycle(initialValue = false)

    val isCurrentBuffering by remember(viewModel, artifactId) {
        viewModel.isArtifactBuffering(artifactId)
    }.collectAsStateWithLifecycle(initialValue = false)

    val hydrationLevel by remember(viewModel, artifactId) {
        viewModel.getHydrationLevel(artifactId)
    }.collectAsStateWithLifecycle(initialValue = HydrationLevel.SHELL)
    
    val effectiveArtifact = artifact ?: feedArtifact?.artifact
    
    effectiveArtifact?.let { art ->
        val effectiveReason = reason ?: feedArtifact?.reason ?: com.saurabh.artifact.model.FeedRecommendationReason.DISCOVERY
        val creatorProfileFlow = remember(art.userId, art.author.anonymousId) {
            viewModel.observeCreatorProfile(art.userId, art.author.anonymousId)
        }
        val creatorProfile by creatorProfileFlow.collectAsStateWithLifecycle(initialValue = null)

        LaunchedEffect(Unit) {
            StartupMetrics.onFirstArtifactRendered()
            viewModel.recordImpression(art.id, effectiveReason)
        }

        ArtifactCard(
            artifact = art,
            isPlaying = isPlaying,
            isBuffering = isCurrentBuffering,
            hydrationLevel = hydrationLevel,
            creatorProfile = creatorProfile,
            selectedEmotionFilter = selectedEmotionFilter,
            isChaptersExpanded = isChaptersExpanded,
            onChapterCountClick = onChapterCountClick,
            onChapterSelect = onChapterSelect,
            onPlayClick = { 
                viewModel.playAudio(art, effectiveReason) 
                viewModel.onArtifactFocused(artifactId)
            },
            onReportClick = { onReportClick(artifactId) },
            onFeedbackClick = { viewModel.submitFeedback(artifactId, FeedbackType.NOT_FOR_ME) },
            onSettingsClick = { viewModel.showSettingsComingSoon() },
            onAuthorClick = onAuthorClick,
            onResonatorsCountClick = onResonatorsCountClick,
            currentUserId = viewModel.currentUserId,
            artifactDetail = artifactDetail,
            recommendationReason = effectiveReason,
            modifier = modifier
        )
    }
}

@Composable
fun BreathBreakItem(modifier: Modifier = Modifier) {
    Box(
        modifier = modifier
            .fillMaxWidth()
            .padding(vertical = 48.dp),
        contentAlignment = Alignment.Center
    ) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            HumanALogo(size = 24.dp, isPulsing = true)
            Spacer(Modifier.height(12.dp))
            Text(
                "take a breath",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.4f)
            )
        }
    }
}

@Composable
fun FeedLoadingState(modifier: Modifier = Modifier) {
    Column(
        modifier = modifier.padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(24.dp)
    ) {
        repeat(3) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(200.dp)
                    .clip(MaterialTheme.shapes.medium)
                    .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.1f))
                    .padding(Spacing.Large)
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(Spacing.Medium)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(Spacing.Medium)) {
                        LoadingPlaceholder(height = 40.dp, width = Modifier.size(40.dp))
                        LoadingPlaceholder(height = 20.dp, width = Modifier.width(120.dp))
                    }
                    LoadingPlaceholder(height = 20.dp)
                    LoadingPlaceholder(height = 20.dp, width = Modifier.fillMaxWidth(0.6f))
                }
            }
        }
    }
}

@Composable
private fun NewContentOverlay(
    visible: Boolean,
    onRefresh: () -> Unit,
    modifier: Modifier = Modifier
) {
    AnimatedVisibility(
        visible = visible,
        enter = fadeIn() + expandVertically(expandFrom = Alignment.Top),
        exit = fadeOut() + shrinkVertically(shrinkTowards = Alignment.Top),
        modifier = modifier
    ) {
        NewContentIndicator(onClick = onRefresh)
    }
}

@Composable
internal fun NewContentIndicator(
    onClick: () -> Unit
) {
    Surface(
        onClick = onClick,
        shape = CircleShape,
        color = Color(0xFFFFB84D), // Warm Amber
        contentColor = Color.White,
        tonalElevation = 4.dp,
        shadowElevation = 6.dp,
        modifier = Modifier.defaultMinSize(minHeight = 48.dp)
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Icon(
                Icons.Rounded.Refresh,
                contentDescription = null,
                modifier = Modifier.size(18.dp)
            )
            Text(
                "New Artifacts",
                style = MaterialTheme.typography.labelLarge,
                modifier = Modifier.padding(bottom = 1.dp)
            )
        }
    }
}

@Composable
fun SecurityNudgeCard(onClick: () -> Unit) {
    Card(
        onClick = onClick,
        modifier = Modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(containerColor = ArtifactTheme.colors.surfaceHearth),
        shape = CardShape,
        border = BorderStroke(1.dp, ArtifactTheme.colors.waveformInactive.copy(alpha = 0.5f))
    ) {
        Row(
            modifier = Modifier.padding(16.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Icon(
                Icons.Rounded.Lock,
                contentDescription = null,
                tint = GoldAura500,
                modifier = Modifier.size(24.dp)
            )
            Spacer(Modifier.width(16.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    "Secure Your Journey",
                    style = MaterialTheme.typography.titleSmall,
                    color = ArtifactTheme.colors.onSurfaceMain,
                    fontWeight = FontWeight.Bold
                )
                Text(
                    "Set up your recovery phrase to ensure you never lose your artifacts.",
                    style = MaterialTheme.typography.bodySmall,
                    color = ArtifactTheme.colors.onSurfaceMuted
                )
            }
            Icon(
                Icons.Rounded.ChevronRight,
                contentDescription = null,
                tint = ArtifactTheme.colors.onSurfaceMuted
            )
        }
    }
}

@Composable
fun LoadingIndicator(
    modifier: Modifier = Modifier
) {
    Box(
        modifier = modifier
            .fillMaxWidth()
            .padding(16.dp),
        contentAlignment = Alignment.Center
    ) {
        CircularProgressIndicator(
            modifier = Modifier.size(24.dp),
            strokeWidth = 2.dp,
            color = MaterialTheme.colorScheme.primary.copy(alpha = 0.5f)
        )
    }
}
