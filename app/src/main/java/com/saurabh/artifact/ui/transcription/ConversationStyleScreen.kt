package com.saurabh.artifact.ui.transcription

import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.saurabh.artifact.model.ConversationStyle
import com.saurabh.artifact.ui.theme.GoldAura500
import com.saurabh.artifact.ui.theme.Obsidian950

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ConversationStyleScreen(
    modifier: Modifier = Modifier,
    initialStyle: ConversationStyle = ConversationStyle.REFLECTIVE,
    onStyleConfirmed: (ConversationStyle) -> Unit,
    onBack: () -> Unit
) {
    var selectedStyle by remember { mutableStateOf(initialStyle) }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Conversation Style", color = Color.White) },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.Default.Close, contentDescription = "Close", tint = Color.White)
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = Obsidian950)
            )
        },
        bottomBar = {
            Button(
                onClick = { onStyleConfirmed(selectedStyle) },
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(24.dp)
                    .height(56.dp),
                colors = ButtonDefaults.buttonColors(containerColor = GoldAura500),
                shape = RoundedCornerShape(28.dp)
            ) {
                Text("Confirm Style", color = Color.Black, fontWeight = FontWeight.Bold)
            }
        },
        containerColor = Obsidian950,
        modifier = modifier
    ) { padding ->
        Column(
            modifier = Modifier
                .padding(padding)
                .fillMaxSize()
                .padding(horizontal = 20.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            Spacer(modifier = Modifier.height(16.dp))

            Text(
                text = "Choose the conversational tone that best describes your reflection.",
                style = MaterialTheme.typography.bodyMedium,
                color = Color.White.copy(alpha = 0.7f)
            )

            ConversationStyle.entries.forEach { style ->
                val isSelected = selectedStyle == style
                StyleCard(
                    style = style,
                    isSelected = isSelected,
                    onClick = { selectedStyle = style }
                )
            }
        }
    }
}

@Composable
fun StyleCard(
    style: ConversationStyle,
    isSelected: Boolean,
    onClick: () -> Unit
) {
    Surface(
        onClick = onClick,
        color = if (isSelected) GoldAura500 else Color(0xFF1E1E24),
        shape = RoundedCornerShape(16.dp),
        border = if (isSelected) null else BorderStroke(1.dp, Color(0xFF333333)),
        modifier = Modifier
            .fillMaxWidth()
            .animateContentSize()
    ) {
        Column(modifier = Modifier.padding(20.dp)) {
            Text(
                text = style.name,
                style = MaterialTheme.typography.titleMedium,
                color = if (isSelected) Color.Black else Color.White,
                fontWeight = FontWeight.Bold
            )
            Spacer(modifier = Modifier.height(4.dp))
            Text(
                text = style.description,
                style = MaterialTheme.typography.bodySmall,
                color = if (isSelected) Color.Black.copy(alpha = 0.8f) else Color.White.copy(alpha = 0.6f)
            )
        }
    }
}
