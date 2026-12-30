package com.saurabh.artifact.ui.transcription

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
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
import com.saurabh.artifact.model.TranscriptSegment
import com.saurabh.artifact.ui.theme.GoldAura500
import com.saurabh.artifact.ui.theme.Obsidian950

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TranscriptReviewScreen(
    segments: List<TranscriptSegment>,
    onBack: () -> Unit,
    onConfirmPublish: () -> Unit,
    onUpdateSegment: (String, String) -> Unit,
    modifier: Modifier = Modifier
) {
    var isPlaying by remember { mutableStateOf(false) }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Review Transcript", color = Color.White) },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back", tint = Color.White)
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = Obsidian950)
            )
        },
        bottomBar = {
            ReviewBottomBar(
                isPlaying = isPlaying,
                onTogglePlayback = { isPlaying = !isPlaying },
                onPublish = onConfirmPublish
            )
        },
        containerColor = Obsidian950,
        modifier = modifier
    ) { padding ->
        Column(
            modifier = Modifier
                .padding(padding)
                .fillMaxSize()
        ) {
            LazyColumn(
                modifier = Modifier
                    .weight(1f)
                    .padding(horizontal = 20.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
                contentPadding = PaddingValues(vertical = 24.dp)
            ) {
                items(
                    items = segments,
                    key = { it.id }
                ) { segment ->
                    ReviewSegmentItem(
                        segment = segment,
                        onEdit = { id, text -> onUpdateSegment(id, text) }
                    )
                }
            }
        }
    }
}

@Composable
fun ReviewSegmentItem(
    segment: TranscriptSegment,
    onEdit: (String, String) -> Unit
) {
    var isEditing by remember { mutableStateOf(false) }
    var text by remember(segment.text) { mutableStateOf(segment.text) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(Color(0xFF1E1E24))
            .border(1.dp, Color(0xFF333333), RoundedCornerShape(12.dp))
            .padding(16.dp)
    ) {
        Text(
            text = formatTime(segment.startMs),
            style = MaterialTheme.typography.labelSmall,
            color = GoldAura500
        )

        Spacer(modifier = Modifier.height(8.dp))

        if (isEditing) {
            OutlinedTextField(
                value = text,
                onValueChange = { text = it },
                modifier = Modifier.fillMaxWidth()
            )
            TextButton(onClick = {
                onEdit(segment.id, text)
                isEditing = false
            }) {
                Text("Save", color = GoldAura500)
            }
        } else {
            Text(
                text = segment.text,
                style = MaterialTheme.typography.bodyLarge,
                color = Color.White,
                modifier = Modifier.clickable { isEditing = true }
            )
        }
    }
}

@Composable
fun ReviewBottomBar(
    isPlaying: Boolean,
    onTogglePlayback: () -> Unit,
    onPublish: () -> Unit
) {
    Surface(
        color = Color(0xFF1A1A1A),
        tonalElevation = 8.dp
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(20.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            IconButton(
                onClick = onTogglePlayback,
                modifier = Modifier
                    .size(56.dp)
                    .background(GoldAura500, RoundedCornerShape(28.dp))
            ) {
                Icon(
                    imageVector = if (isPlaying) Icons.Default.Pause else Icons.Default.PlayArrow,
                    contentDescription = "Playback",
                    tint = Color.Black
                )
            }

            Button(
                onClick = onPublish,
                colors = ButtonDefaults.buttonColors(containerColor = GoldAura500),
                modifier = Modifier.height(56.dp),
                shape = RoundedCornerShape(28.dp)
            ) {
                Text("Confirm & Publish", color = Color.Black, fontWeight = FontWeight.Bold)
            }
        }
    }
}

private fun formatTime(ms: Long): String {
    val sec = (ms / 1000) % 60
    val min = (ms / (1000 * 60)) % 60
    return "%d:%02d".format(min, sec)
}
