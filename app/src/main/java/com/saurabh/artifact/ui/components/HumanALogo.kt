package com.saurabh.artifact.ui.components

import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.saurabh.artifact.R

@Composable
fun HumanALogo(
    modifier: Modifier = Modifier,
    size: Dp = 96.dp,
    isPulsing: Boolean = true,
) {
    Image(
        painter = painterResource(id = R.drawable.ic_logo),
        contentDescription = "Artifact Logo",
        modifier = modifier.size(size),
        contentScale = ContentScale.Fit,
        alpha = if (isPulsing) 1.0f else 0.85f,
    )
}
