package com.saurabh.artifact.ui.splash

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

@Composable
fun DeletionRecoveryScreen(
    isLoading: Boolean,
    errorMessage: String?,
    onCompleteDeletion: () -> Unit
) {
    Box(
        modifier = Modifier.fillMaxSize(),
        contentAlignment = Alignment.Center
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            modifier = Modifier.padding(24.dp)
        ) {
            Text(text = "Account Deletion Pending", style = MaterialTheme.typography.titleLarge)
            if (errorMessage != null) {
                Spacer(modifier = Modifier.height(8.dp))
                Text(text = errorMessage, color = MaterialTheme.colorScheme.error)
            }
            Spacer(modifier = Modifier.height(16.dp))
            Button(onClick = onCompleteDeletion, enabled = !isLoading) {
                Text(text = if (isLoading) "Processing..." else "Complete Account Deletion")
            }
        }
    }
}
