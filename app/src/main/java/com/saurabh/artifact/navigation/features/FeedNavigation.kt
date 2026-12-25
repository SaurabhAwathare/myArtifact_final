package com.saurabh.artifact.navigation.features

import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import com.saurabh.artifact.audio.RecordingSessionManager
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.navigation.*
import com.saurabh.artifact.model.NotificationType
import com.saurabh.artifact.ui.feed.FeedScreen
import com.saurabh.artifact.ui.notifications.NotificationScreen

fun NavGraphBuilder.feedNavigation(
    navController: NavHostController,
    recordingSessionManager: RecordingSessionManager,
    onReportArtifact: (String) -> Unit,
    onPlayArtifactById: (String) -> Unit,
    diagnosticLogger: DiagnosticLogger
) {
    val onNavigateToDebugMenu = {
        navController.navigate(DebugMenu)
    }

    val onNavigateToMyQuestionBank = {
        navController.navigate(MyQuestionBank) {
            launchSingleTop = true
        }
    }

    composable<Home> {
        diagnosticLogger.debug(DiagnosticCategory.NAVIGATION, "NAVIGATE_TO_FEED", mapOf("source" to "Home"))
        val recordingState by recordingSessionManager.sessionState.collectAsStateWithLifecycle()
        val onNavigateToProfile = remember(navController) {
            {
                navController.navigate(Profile()) {
                    launchSingleTop = true
                }
            }
        }

        val onNavigateToNotifications = remember(navController) {
            {
                navController.navigate(Notifications) {
                    launchSingleTop = true
                }
            }
        }

        FeedScreen(
            onNavigateToRecord = { promptId, promptText ->
                if (recordingSessionManager.isRecordingActive()) {
                    navController.navigate(InstantRecord(promptId = promptId, prompt = promptText)) {
                        launchSingleTop = true
                    }
                } else {
                    navController.navigate(PreRecordingWarning(promptId = promptId, prompt = promptText)) {
                        launchSingleTop = true
                    }
                }
            },
            onNavigateToProfile = onNavigateToProfile,
            onNavigateToNotifications = onNavigateToNotifications,
            onNavigateToDebugMenu = onNavigateToDebugMenu,
            onReportArtifact = onReportArtifact,
            onAuthorClick = { personaId ->
                navController.navigate(Profile(personaId = personaId)) {
                    launchSingleTop = true
                }
            },
            onResonatorsCountClick = { artifactId ->
                navController.navigate(ResonanceList(artifactId = artifactId, title = "Resonators")) {
                    launchSingleTop = true
                }
            },
            onNavigateToSecurity = {
                navController.navigate(MnemonicReveal())
            },
            onNavigateToMyQuestionBank = onNavigateToMyQuestionBank,
            recordingStatus = recordingState.status
        )
    }

    composable<Feed> {
        diagnosticLogger.debug(DiagnosticCategory.NAVIGATION, "NAVIGATE_TO_FEED", mapOf("source" to "Feed"))
        val recordingState by recordingSessionManager.sessionState.collectAsStateWithLifecycle()
        val onNavigateToProfile = remember(navController) {
            {
                navController.navigate(Profile()) {
                    launchSingleTop = true
                }
            }
        }

        val onNavigateToNotifications = remember(navController) {
            {
                navController.navigate(Notifications) {
                    launchSingleTop = true
                }
            }
        }

        FeedScreen(
            onNavigateToRecord = { promptId, promptText ->
                if (recordingSessionManager.isRecordingActive()) {
                    navController.navigate(InstantRecord(promptId = promptId, prompt = promptText)) {
                        launchSingleTop = true
                    }
                } else {
                    navController.navigate(PreRecordingWarning(promptId = promptId, prompt = promptText)) {
                        launchSingleTop = true
                    }
                }
            },
            onNavigateToProfile = onNavigateToProfile,
            onNavigateToNotifications = onNavigateToNotifications,
            onNavigateToDebugMenu = onNavigateToDebugMenu,
            onReportArtifact = onReportArtifact,
            onAuthorClick = { personaId ->
                navController.navigate(Profile(personaId = personaId)) {
                    launchSingleTop = true
                }
            },
            onResonatorsCountClick = { artifactId ->
                navController.navigate(ResonanceList(artifactId = artifactId, title = "Resonators")) {
                    launchSingleTop = true
                }
            },
            onNavigateToSecurity = {
                navController.navigate(MnemonicReveal())
            },
            onNavigateToMyQuestionBank = onNavigateToMyQuestionBank,
            recordingStatus = recordingState.status
        )
    }

    composable<Notifications> {
        NotificationScreen(
            onBackClick = { navController.popBackStack() },
            onNotificationClick = { notification ->
                when (notification.type) {
                    NotificationType.FOLLOW -> {
                        if (notification.followerId.isNotEmpty()) {
                            navController.navigate(Profile(personaId = notification.followerId)) {
                                launchSingleTop = true
                            }
                        }
                    }
                    NotificationType.COMMENT, NotificationType.RESONANCE, NotificationType.SAVED -> {
                        if (notification.artifactId.isNotEmpty()) {
                            onPlayArtifactById(notification.artifactId)
                            navController.popBackStack() // Return to feed to see the player
                        }
                    }
                    else -> {
                        // Fallback or other types (SYSTEM, etc.)
                        if (notification.artifactId.isNotEmpty()) {
                            onPlayArtifactById(notification.artifactId)
                            navController.popBackStack()
                        }
                    }
                }
            }
        )
    }
}
