package com.saurabh.artifact.ui.splash

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

@Composable
fun SessionConflictScreen(
    activeDeviceName: String,
    onTransferSession: () -> Unit,
    onSignOut: () -> Unit
) {
    Box(
        modifier = Modifier.fillMaxSize(),
        contentAlignment = Alignment.Center
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            modifier = Modifier.padding(24.dp)
        ) {
            Text(text = "Session Active on $activeDeviceName", style = MaterialTheme.typography.titleLarge)
            Spacer(modifier = Modifier.height(16.dp))
            Button(onClick = onTransferSession) {
                Text(text = "Transfer Session to This Device")
            }
            Spacer(modifier = Modifier.height(8.dp))
            OutlinedButton(onClick = onSignOut) {
                Text(text = "Sign Out")
            }
        }
    }
}
