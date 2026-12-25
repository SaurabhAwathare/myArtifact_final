package com.saurabh.artifact.ui.components

import androidx.compose.animation.*
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.EditNote
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.saurabh.artifact.model.QuestionSource
import com.saurabh.artifact.model.ReflectionPrompt
import com.saurabh.artifact.repository.PersonalQuestionProgress
import com.saurabh.artifact.service.SafetyLevel
import com.saurabh.artifact.ui.theme.ArtifactTheme
import com.saurabh.artifact.ui.theme.CardShape

private val AmberAccent = Color(0xFFFFDE59)

@Composable
fun ReflectionPromptCard(
    prompt: ReflectionPrompt?,
    isLoading: Boolean,
    onUse: (promptId: String, promptText: String) -> Unit,
    onRefresh: () -> Unit,
    modifier: Modifier = Modifier,
    safetyLevel: SafetyLevel = SafetyLevel.LOW,
    questionSource: QuestionSource = QuestionSource.ARTIFACT_QUESTIONS,
    personalProgress: PersonalQuestionProgress = PersonalQuestionProgress(),
    isPersonalBankEmpty: Boolean = false,
    isPersonalBankCompleted: Boolean = false,
    onManagePersonalBank: (() -> Unit)? = null
) {
    if (prompt == null && !isLoading && !isPersonalBankEmpty && !isPersonalBankCompleted) return

    val containerColor = when (safetyLevel) {
        SafetyLevel.HIGH -> MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.1f)
        SafetyLevel.MEDIUM -> MaterialTheme.colorScheme.tertiaryContainer.copy(alpha = 0.15f)
        SafetyLevel.LOW -> MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.2f)
    }

    val tintColor = when (safetyLevel) {
        SafetyLevel.HIGH -> MaterialTheme.colorScheme.error
        SafetyLevel.MEDIUM -> MaterialTheme.colorScheme.tertiary
        SafetyLevel.LOW -> if (questionSource == QuestionSource.MY_QUESTIONS) AmberAccent else MaterialTheme.colorScheme.primary
    }

    val badgeText = if (questionSource == QuestionSource.MY_QUESTIONS) {
        if (personalProgress.populatedCount > 0) {
            "MY QUESTION (${personalProgress.consumedCount}/${personalProgress.populatedCount})"
        } else {
            "MY QUESTION BANK"
        }
    } else {
        prompt?.category?.displayName?.uppercase() ?: "REFLECTING"
    }

    AnimatedContent(
        targetState = prompt to isLoading,
        transitionSpec = {
            fadeIn() + expandVertically() togetherWith fadeOut() + shrinkVertically()
        },
        label = "PromptAnimation"
    ) { (currentPrompt, loading) ->
        Surface(
            color = containerColor,
            shape = CardShape,
            border = BorderStroke(1.dp, ArtifactTheme.colors.waveformInactive.copy(alpha = 0.5f)),
            modifier = modifier.fillMaxWidth()
        ) {
            Box(contentAlignment = Alignment.Center) {
                Column(
                    modifier = Modifier
                        .padding(16.dp)
                        .alpha(if (loading) 0.5f else 1f)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Surface(
                            color = tintColor.copy(alpha = 0.1f),
                            shape = RoundedCornerShape(8.dp),
                            modifier = Modifier.weight(1f, fill = false)
                        ) {
                            Text(
                                text = badgeText,
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.Bold,
                                color = tintColor,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp)
                            )
                        }

                        Spacer(modifier = Modifier.width(8.dp))
                        
                        if (questionSource == QuestionSource.ARTIFACT_QUESTIONS || (currentPrompt != null && !isPersonalBankCompleted && !isPersonalBankEmpty)) {
                            IconButton(
                                onClick = onRefresh,
                                enabled = !loading,
                                modifier = Modifier.size(48.dp)
                            ) {
                                Icon(
                                    Icons.Rounded.Refresh,
                                    contentDescription = "Another prompt",
                                    tint = tintColor,
                                    modifier = Modifier.size(16.dp)
                                )
                            }
                        }
                    }

                    Spacer(modifier = Modifier.height(8.dp))

                    val promptText = if (isPersonalBankEmpty) {
                        "Your personal question bank is currently empty. Add your first question to begin."
                    } else if (isPersonalBankCompleted) {
                        "All personal questions completed! (${personalProgress.consumedCount}/${personalProgress.populatedCount})"
                    } else {
                        currentPrompt?.question ?: "Finding the right question for you..."
                    }

                    Text(
                        text = promptText,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.Medium,
                        color = MaterialTheme.colorScheme.onSurface,
                        modifier = Modifier.fillMaxWidth()
                    )

                    Spacer(modifier = Modifier.height(12.dp))

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.End
                    ) {
                        if (isPersonalBankEmpty || isPersonalBankCompleted) {
                            Button(
                                onClick = { onManagePersonalBank?.invoke() },
                                shape = RoundedCornerShape(12.dp),
                                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = AmberAccent,
                                    contentColor = Color.Black
                                ),
                                modifier = Modifier.defaultMinSize(minHeight = 48.dp)
                            ) {
                                Icon(
                                    Icons.Rounded.EditNote,
                                    contentDescription = null,
                                    modifier = Modifier.size(18.dp)
                                )
                                Spacer(modifier = Modifier.width(8.dp))
                                Text(
                                    text = if (isPersonalBankEmpty) "Add Questions" else "Manage Question Bank",
                                    style = MaterialTheme.typography.labelLarge,
                                    fontWeight = FontWeight.Bold
                                )
                            }
                        } else {
                            Button(
                                onClick = { currentPrompt?.let { onUse(it.id, it.question) } },
                                enabled = !loading && currentPrompt != null,
                                shape = RoundedCornerShape(12.dp),
                                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = tintColor,
                                    contentColor = if (safetyLevel == SafetyLevel.LOW) {
                                        if (questionSource == QuestionSource.MY_QUESTIONS) Color.Black else MaterialTheme.colorScheme.onPrimary
                                    } else MaterialTheme.colorScheme.onTertiary
                                ),
                                modifier = Modifier.defaultMinSize(minHeight = 48.dp)
                            ) {
                                Icon(
                                    Icons.Rounded.AutoAwesome,
                                    contentDescription = null,
                                    modifier = Modifier.size(16.dp)
                                )
                                Spacer(modifier = Modifier.width(8.dp))
                                Text(
                                    text = if (safetyLevel == SafetyLevel.HIGH) "I hear you" else "Reflect on this",
                                    style = MaterialTheme.typography.labelLarge,
                                    fontWeight = FontWeight.Bold
                                )
                            }
                        }
                    }
                }

                if (loading) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(24.dp),
                        strokeWidth = 2.dp,
                        color = tintColor
                    )
                }
            }
        }
    }
}
