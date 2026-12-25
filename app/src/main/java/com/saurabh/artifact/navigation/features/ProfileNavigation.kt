package com.saurabh.artifact.navigation.features

import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import androidx.navigation.toRoute
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.navigation.*
import com.saurabh.artifact.ui.identity.IdentitySelectionScreen
import com.saurabh.artifact.ui.moderation.ModerationScreen
import com.saurabh.artifact.ui.profile.ProfileScreen
import com.saurabh.artifact.ui.profile.ResonanceListScreen
import com.saurabh.artifact.ui.settings.SettingsScreen
import com.saurabh.artifact.ui.player.PlayerViewModel
import com.saurabh.artifact.navigation.registerDebugRoutes

fun NavGraphBuilder.profileNavigation(
    navController: NavHostController,
    playerViewModel: PlayerViewModel,
    diagnosticLogger: DiagnosticLogger
) {
    val onBack = {
        navController.popBackStack()
        Unit
    }

    val onNavigateToIdentity = {
        navController.navigate(IdentitySelection)
    }

    val onNavigateToSettings = {
        navController.navigate(Settings)
    }

    val onNavigateToAvatarCreator = {
        navController.navigate(AvatarCreator) {
            launchSingleTop = true
        }
    }

    composable<Profile> { backStackEntry ->
        val profile = backStackEntry.toRoute<Profile>()
        backStackEntry.savedStateHandle["userId"] = profile.userId
        backStackEntry.savedStateHandle["personaId"] = profile.personaId
        diagnosticLogger.debug(DiagnosticCategory.NAVIGATION, "NAVIGATE_TO_PROFILE", mapOf("targetUserId" to (profile.userId ?: "self")))
        ProfileScreen(
            onBack = onBack,
            onEditIdentity = onNavigateToIdentity,
            onNavigateToSettings = onNavigateToSettings,
            onNavigateToReview = { draftId ->
                navController.navigate(PublishingStudio(draftId))
            },
            onNavigateToPublish = { draftId ->
                navController.navigate(PublishingStudio(draftId))
            },
            onNavigateToResonanceList = { id, type, title ->
                navController.navigate(ResonanceList(userId = id, type = type, title = title))
            },
            onNavigateToArtifactResonators = { artifactId, isOwner ->
                navController.navigate(ResonanceList(artifactId = artifactId, isOwner = isOwner, title = "Resonators")) {
                    launchSingleTop = true
                }
            }
        )
    }

    composable<ResonanceList> {
        ResonanceListScreen(
            onBack = onBack,
            onUserClick = { clickedUserId ->
                // clickedUserId from resonance list is a personaId (Responsible Anonymity)
                navController.navigate(Profile(personaId = clickedUserId))
            }
        )
    }

    val onNavigateToMyQuestionBank = {
        navController.navigate(MyQuestionBank) {
            launchSingleTop = true
        }
    }

    composable<Settings> {
        // Logout navigation is authoritatively handled by MainViewModel's global
        // authentication state observer (AppStartupState.Ready(startDestination = Login)).
        // Local navController.navigate(Login) is omitted to prevent race conditions and
        // double-navigation attempts against a disposed NavController.
        SettingsScreen(
            onBackClick = onBack,
            onLogoutSuccess = {},
            onNavigateToIdentity = onNavigateToIdentity,
            onCustomizeAvatar = onNavigateToIdentity,
            onNavigateToMyQuestionBank = onNavigateToMyQuestionBank
        )
    }

    composable<MyQuestionBank> {
        com.saurabh.artifact.ui.settings.questionbank.MyQuestionBankScreen(
            onBackClick = onBack
        )
    }

    registerDebugRoutes(
        navController = navController,
        onBack = onBack
    )

    composable<Moderation> {
        ModerationScreen(
            onBack = onBack
        )
    }

    composable<IdentitySelection> {
        IdentitySelectionScreen(
            onComplete = onBack,
            onBack = onBack,
            onCustomizeAvatar = onNavigateToAvatarCreator
        )
    }

    composable<AvatarCreator> {
        com.saurabh.artifact.ui.avatar.creator.AvatarCreatorScreen(
            onNavigateBack = onBack
        )
    }
}
