package com.saurabh.artifact.ui.player.components

import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier

@Composable
fun CreatorFollowButton(
    modifier: Modifier = Modifier,
    isFollowing: Boolean = false,
    syncStatus: Any? = null,
    onClick: () -> Unit = {},
    onFollowClick: () -> Unit = {}
) {
    Button(onClick = onClick, modifier = modifier) {
        Text(if (isFollowing) "Following" else "Follow")
    }
}
