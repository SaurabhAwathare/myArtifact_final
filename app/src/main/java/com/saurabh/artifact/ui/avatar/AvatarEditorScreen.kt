package com.saurabh.artifact.ui.avatar

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.core.graphics.toColorInt
import androidx.hilt.navigation.compose.hiltViewModel
import com.saurabh.artifact.model.SigilConfig
import com.saurabh.artifact.ui.components.ArtifactAvatar
import com.saurabh.artifact.ui.identity.IdentityViewModel

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AvatarEditorScreen(
    onBack: () -> Unit,
    onComplete: () -> Unit,
    viewModel: IdentityViewModel = hiltViewModel()
) {
    val currentConfig by viewModel.sigilConfig.collectAsState()
    var editingConfig by remember(currentConfig) { mutableStateOf(currentConfig) }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Design Your Avatar", style = MaterialTheme.typography.titleLarge) },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = "Back")
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Transparent)
            )
        },
        bottomBar = {
            Box(
                modifier = Modifier
                    .padding(24.dp)
                    .navigationBarsPadding()
            ) {
                Button(
                    onClick = {
                        viewModel.updateSigilConfig(editingConfig)
                        onComplete()
                    },
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(56.dp),
                    shape = RoundedCornerShape(16.dp)
                ) {
                    Text("Save Avatar", style = MaterialTheme.typography.titleMedium)
                }
            }
        }
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            // Sticky Avatar Preview
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(240.dp)
                    .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.3f)),
                contentAlignment = Alignment.Center
            ) {
                ArtifactAvatar(
                    config = editingConfig,
                    size = 180.dp
                )
            }

            // Scrollable Editor Options
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 24.dp)
            ) {
                Spacer(modifier = Modifier.height(16.dp))

                EditorSection("Face Shape") {
                    val shapes = listOf("Round", "Oval", "Square")
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        items(shapes) { shape ->
                            OptionChip(
                                label = shape,
                                selected = editingConfig.faceShape.equals(shape, ignoreCase = true)
                            ) {
                                editingConfig = editingConfig.copy(faceShape = shape)
                            }
                        }
                    }
                }

                EditorSection("Eyes") {
                    val eyeStyles = listOf("Neutral", "Happy", "Surprised", "Wink")
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        items(eyeStyles) { eye ->
                            OptionChip(
                                label = eye,
                                selected = editingConfig.eyeStyle.equals(eye, ignoreCase = true)
                            ) {
                                editingConfig = editingConfig.copy(eyeStyle = eye)
                            }
                        }
                    }
                }

                EditorSection("Mouth") {
                    val mouthStyles = listOf("Neutral", "Smile", "Laugh", "Sad")
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        items(mouthStyles) { mouth ->
                            OptionChip(
                                label = mouth,
                                selected = editingConfig.mouthStyle.equals(mouth, ignoreCase = true)
                            ) {
                                editingConfig = editingConfig.copy(mouthStyle = mouth)
                            }
                        }
                    }
                }

                EditorSection("Hair Style") {
                    val hairStyles = listOf("None", "Short", "Long", "Spiky")
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        items(hairStyles) { hair ->
                            OptionChip(
                                label = hair,
                                selected = editingConfig.hairStyle.equals(hair, ignoreCase = true)
                            ) {
                                editingConfig = editingConfig.copy(hairStyle = hair)
                            }
                        }
                    }
                }

                EditorSection("Accessories") {
                    val accessories = listOf("None", "Glasses", "Sunglasses")
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        items(accessories) { acc ->
                            OptionChip(
                                label = acc,
                                selected = editingConfig.accessory.equals(acc, ignoreCase = true)
                            ) {
                                editingConfig = editingConfig.copy(accessory = acc)
                            }
                        }
                    }
                }

                EditorSection("Skin Tone") {
                    val colors = listOf("#FFDBAC", "#F1C27D", "#E0AC69", "#8D5524")
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        items(colors) { colorHex ->
                            ColorOption(
                                colorHex = colorHex,
                                selected = editingConfig.skinTone.equals(colorHex, ignoreCase = true)
                            ) {
                                editingConfig = editingConfig.copy(skinTone = colorHex)
                            }
                        }
                    }
                }

                Spacer(modifier = Modifier.height(32.dp))
            }
        }
    }
}

@Composable
private fun EditorSection(
    title: String,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit
) {
    Column(modifier = modifier.padding(vertical = 12.dp)) {
        Text(
            text = title,
            style = MaterialTheme.typography.titleSmall,
            fontWeight = FontWeight.Bold,
            color = MaterialTheme.colorScheme.onSurface
        )
        Spacer(modifier = Modifier.height(8.dp))
        content()
    }
}

@Composable
private fun OptionChip(
    label: String,
    selected: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit
) {
    FilterChip(
        selected = selected,
        onClick = onClick,
        label = { Text(label) },
        colors = FilterChipDefaults.filterChipColors(
            selectedContainerColor = MaterialTheme.colorScheme.primary,
            selectedLabelColor = MaterialTheme.colorScheme.onPrimary
        ),
        modifier = modifier
    )
}

@Composable
private fun ColorOption(
    colorHex: String,
    selected: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit
) {
    Box(
        modifier = modifier
            .size(40.dp)
            .clip(CircleShape)
            .background(
                try {
                    Color(colorHex.toColorInt())
                } catch (_: Exception) {
                    Color.Gray
                }
            )
            .clickable { onClick() },
        contentAlignment = Alignment.Center
    ) {
        if (selected) {
            Box(
                modifier = Modifier
                    .size(8.dp)
                    .background(Color.White, CircleShape)
            )
        }
    }
}
