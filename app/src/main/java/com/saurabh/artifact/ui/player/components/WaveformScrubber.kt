package com.saurabh.artifact.ui.player.components

import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.setProgress
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.saurabh.artifact.ui.components.AmbientWaveform
import com.saurabh.artifact.ui.components.WaveformContext
import com.saurabh.artifact.ui.theme.GoldAura400
import kotlin.math.abs

/**
 * WaveformScrubber - A cinematic, interactive waveform for seeking and audio redaction selection.
 * Intelligently adapts its height to available viewport constraints.
 */
@android.annotation.SuppressLint("ConfigurationScreenWidthHeight")
@Composable
fun WaveformScrubber(
    amplitudes: List<Float>,
    progress: Float,
    isPaused: Boolean,
    onSeek: (Float) -> Unit,
    modifier: Modifier = Modifier,
    onScrubbing: (Float) -> Unit = {},
    waveformHeight: Dp? = null,
    isRedactionActive: Boolean = false,
    selectionStartProgress: Float = 0f,
    selectionEndProgress: Float = 0.5f,
    onSelectionRangeChange: ((start: Float, end: Float) -> Unit)? = null,
    durationMs: Long = 0L,
    zoomLevel: Float = 1f,
    chapters: List<com.saurabh.artifact.model.ArtifactChapter> = emptyList()
) {
    var isDragging by remember { mutableStateOf(false) }
    var dragProgress by remember { mutableFloatStateOf(progress) }
    val currentProgress = if (isDragging) dragProgress else progress
    val scrollState = rememberScrollState()

    // Track active handle being dragged during redaction range selection (0 = start, 1 = end)
    var activeHandleIndex by remember { mutableIntStateOf(-1) }

    val configuration = androidx.compose.ui.platform.LocalConfiguration.current
    val density = LocalDensity.current
    val windowInfo = LocalWindowInfo.current
    val resolvedHeight = waveformHeight ?: with(density) {
        val heightDp = windowInfo.containerSize.height.toDp().takeIf { it > 0.dp } ?: configuration.screenHeightDp.dp
        when {
            heightDp < 560.dp -> 54.dp
            heightDp < 640.dp -> 64.dp
            heightDp < 800.dp -> 84.dp
            else -> 110.dp
        }
    }

    val currentPositionMs = (currentProgress * durationMs).toLong().coerceAtLeast(0L)
    val currentPositionText = com.saurabh.artifact.util.TimeUtils.formatDurationMillis(currentPositionMs, configuration)
    val totalDurationText = com.saurabh.artifact.util.TimeUtils.formatDurationMillis(durationMs.coerceAtLeast(0L), configuration)

    val minRangeGap = 0.005f // Allow flexible selection down to 0.5% duration

    // Auto-scroll viewport to focus active position when zoomLevel changes
    LaunchedEffect(zoomLevel) {
        if (zoomLevel > 1f) {
            val maxScrollPx = scrollState.maxValue
            if (maxScrollPx > 0) {
                val focusProgress = if (isRedactionActive) (selectionStartProgress + selectionEndProgress) / 2f else progress
                val targetScrollPx = (focusProgress * maxScrollPx).toInt().coerceIn(0, maxScrollPx)
                scrollState.animateScrollTo(targetScrollPx)
            }
        }
    }

    BoxWithConstraints(
        modifier = modifier
            .fillMaxWidth()
            .height(resolvedHeight)
    ) {
        val viewportWidthPx = constraints.maxWidth.toFloat()
        val totalWidthPx = viewportWidthPx * zoomLevel
        val totalWidthDp = with(density) { totalWidthPx.toDp() }

        Box(
            modifier = Modifier
                .fillMaxHeight()
                .width(totalWidthDp)
                .then(if (zoomLevel > 1f) Modifier.horizontalScroll(scrollState) else Modifier)
                .semantics(mergeDescendants = true) {
                    progressBarRangeInfo = ProgressBarRangeInfo(
                        current = currentProgress,
                        range = 0f..1f,
                        steps = 0
                    )
                    contentDescription = if (isRedactionActive) "Audio redaction selection waveform" else "Audio playback position"
                    stateDescription = if (isRedactionActive) {
                        "${(selectionStartProgress * 100).toInt()}% to ${(selectionEndProgress * 100).toInt()}%"
                    } else {
                        "$currentPositionText of $totalDurationText"
                    }
                    setProgress { targetProgress ->
                        val coerced = targetProgress.coerceIn(0f, 1f)
                        if (coerced != currentProgress) {
                            onSeek(coerced)
                            true
                        } else {
                            false
                        }
                    }
                }
                .pointerInput(isRedactionActive, selectionStartProgress, selectionEndProgress, zoomLevel) {
                    if (isRedactionActive && onSelectionRangeChange != null) {
                        detectTapGestures { offset ->
                            val tapFraction = (offset.x / totalWidthPx).coerceIn(0f, 1f)
                            val distToStart = abs(tapFraction - selectionStartProgress)
                            val distToEnd = abs(tapFraction - selectionEndProgress)

                            if (distToStart <= distToEnd) {
                                val newStart = tapFraction.coerceIn(0f, selectionEndProgress - minRangeGap)
                                onSelectionRangeChange(newStart, selectionEndProgress)
                            } else {
                                val newEnd = tapFraction.coerceIn(selectionStartProgress + minRangeGap, 1f)
                                onSelectionRangeChange(selectionStartProgress, newEnd)
                            }
                        }
                    } else {
                        detectTapGestures { offset ->
                            val newProgress = (offset.x / totalWidthPx).coerceIn(0f, 1f)
                            onScrubbing(newProgress)
                            onSeek(newProgress)
                        }
                    }
                }
                .pointerInput(isRedactionActive, selectionStartProgress, selectionEndProgress, zoomLevel) {
                    if (isRedactionActive && onSelectionRangeChange != null) {
                        detectDragGestures(
                            onDragStart = { offset ->
                                val startPx = selectionStartProgress * totalWidthPx
                                val endPx = selectionEndProgress * totalWidthPx
                                val hitThresholdPx = 40.dp.toPx() // Generous 40dp touch target

                                val distToStart = abs(offset.x - startPx)
                                val distToEnd = abs(offset.x - endPx)

                                activeHandleIndex = when {
                                    distToStart <= hitThresholdPx && distToStart <= distToEnd -> 0
                                    distToEnd <= hitThresholdPx -> 1
                                    distToStart <= distToEnd -> 0
                                    else -> 1
                                }
                            },
                            onDragEnd = { activeHandleIndex = -1 },
                            onDragCancel = { activeHandleIndex = -1 },
                            onDrag = { change, _ ->
                                val dragFraction = (change.position.x / totalWidthPx).coerceIn(0f, 1f)
                                if (activeHandleIndex == 0) {
                                    val newStart = dragFraction.coerceIn(0f, selectionEndProgress - minRangeGap)
                                    onSelectionRangeChange(newStart, selectionEndProgress)
                                } else if (activeHandleIndex == 1) {
                                    val newEnd = dragFraction.coerceIn(selectionStartProgress + minRangeGap, 1f)
                                    onSelectionRangeChange(selectionStartProgress, newEnd)
                                }
                                change.consume()
                            }
                        )
                    } else {
                        detectDragGestures(
                            onDragStart = {
                                isDragging = true
                                dragProgress = progress
                            },
                            onDragEnd = {
                                isDragging = false
                                onSeek(dragProgress)
                            },
                            onDragCancel = {
                                isDragging = false
                                onScrubbing(progress)
                                onSeek(progress)
                            },
                            onDrag = { change, _ ->
                                dragProgress = (change.position.x / totalWidthPx).coerceIn(0f, 1f)
                                onScrubbing(dragProgress)
                                change.consume()
                            }
                        )
                    }
                }
                .drawWithContent {
                    drawContent()
                    
                    // Redaction Selection Overlay
                    if (isRedactionActive) {
                        val startX = selectionStartProgress * size.width
                        val endX = selectionEndProgress * size.width

                        // Draw shaded selection area with top/bottom accent lines
                        drawRect(
                            color = GoldAura400.copy(alpha = 0.35f),
                            topLeft = Offset(startX, 0f),
                            size = Size(endX - startX, size.height)
                        )
                        drawRect(
                            color = GoldAura400,
                            topLeft = Offset(startX, 0f),
                            size = Size(endX - startX, 2.dp.toPx())
                        )
                        drawRect(
                            color = GoldAura400,
                            topLeft = Offset(startX, size.height - 2.dp.toPx()),
                            size = Size(endX - startX, 2.dp.toPx())
                        )

                        // Draw Start Handle (Bright Gold Pill with dark core and outer glow)
                        val handleRadius = 11.dp.toPx()
                        drawRect(
                            color = GoldAura400,
                            topLeft = Offset(startX - 1.5.dp.toPx(), 0f),
                            size = Size(3.dp.toPx(), size.height)
                        )
                        drawCircle(
                            color = GoldAura400.copy(alpha = 0.3f),
                            radius = handleRadius + 4.dp.toPx(),
                            center = Offset(startX, size.height / 2f)
                        )
                        drawCircle(
                            color = GoldAura400,
                            radius = handleRadius,
                            center = Offset(startX, size.height / 2f)
                        )
                        drawCircle(
                            color = Color(0xFF0F0F11),
                            radius = 4.dp.toPx(),
                            center = Offset(startX, size.height / 2f)
                        )

                        // Draw End Handle (Bright Warm Amber Pill with dark core and outer glow)
                        val endHandleColor = Color(0xFFFFB74D) // Warm Amber
                        drawRect(
                            color = endHandleColor,
                            topLeft = Offset(endX - 1.5.dp.toPx(), 0f),
                            size = Size(3.dp.toPx(), size.height)
                        )
                        drawCircle(
                            color = endHandleColor.copy(alpha = 0.3f),
                            radius = handleRadius + 4.dp.toPx(),
                            center = Offset(endX, size.height / 2f)
                        )
                        drawCircle(
                            color = endHandleColor,
                            radius = handleRadius,
                            center = Offset(endX, size.height / 2f)
                        )
                        drawCircle(
                            color = Color(0xFF0F0F11),
                            radius = 4.dp.toPx(),
                            center = Offset(endX, size.height / 2f)
                        )
                    } else {
                        // Draw Chapter Start Markers on Scrubber
                        if (chapters.size >= 2 && durationMs > 0L) {
                            chapters.drop(1).forEach { chapter ->
                                val fraction = (chapter.startTimeMs.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f)
                                val markerX = fraction * size.width
                                drawLine(
                                    color = Color(0xFFFFB74D).copy(alpha = 0.75f),
                                    start = Offset(markerX, 0f),
                                    end = Offset(markerX, size.height),
                                    strokeWidth = 1.5.dp.toPx()
                                )
                            }
                        }

                        // Draw Standard Playhead
                        val currentProgress = if (isDragging) dragProgress else progress
                        val playheadX = currentProgress * size.width

                        drawRect(
                            color = Color.White,
                            topLeft = Offset(playheadX - 1.dp.toPx(), 0f),
                            size = Size(2.dp.toPx(), size.height)
                        )

                        drawCircle(
                            color = GoldAura400,
                            radius = 6.dp.toPx(),
                            center = Offset(playheadX, size.height / 2f)
                        )
                    }
                }
        ) {
            AmbientWaveform(
                amplitudes = amplitudes,
                progress = if (isDragging) dragProgress else progress,
                isPaused = isPaused,
                isStatic = isDragging || isRedactionActive,
                context = WaveformContext.Player,
                waveformHeight = resolvedHeight,
                modifier = Modifier
                    .fillMaxWidth()
                    .fillMaxHeight()
            )
        }
    }
}
