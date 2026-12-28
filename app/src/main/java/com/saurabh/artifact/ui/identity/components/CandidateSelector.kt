package com.saurabh.artifact.ui.identity.components

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

@Composable
fun CandidateSelector(
    candidatesState: Any?,
    selectedCandidate: Any?,
    onCandidateSelected: (String) -> Unit,
    onShowDifferentClick: () -> Unit,
    onRetryClick: () -> Unit,
    modifier: Modifier = Modifier
) {
    Box(modifier = modifier.padding(16.dp))
}
