package com.saurabh.artifact.ui.avatar.renderer

import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import com.saurabh.artifact.model.SigilConfig

/**
 * Procedural Cartoon Avatar Renderer.
 * Draws face shapes, eyes, mouth, hair, and accessories dynamically.
 */
class CartoonRenderer : AvatarRenderer {

    override fun DrawScope.render(config: SigilConfig, animationState: AvatarAnimationState) {
        val scale = size.minDimension / 100f

        drawFace(config, scale)
        drawEyes(config, scale)
        drawMouth(config, scale)
        drawHair(config, scale)
        drawAccessories(config, scale)
    }

    private fun DrawScope.drawFace(config: SigilConfig, scale: Float) {
        val color = parseHexColor(config.skinTone, Color(0xFFFFDBAC))

        when (config.faceShape.lowercase()) {
            "oval" -> {
                drawOval(
                    color = color,
                    topLeft = Offset(15f * scale, 10f * scale),
                    size = Size(70f * scale, 85f * scale)
                )
            }
            "square" -> {
                drawRoundRect(
                    color = color,
                    topLeft = Offset(15f * scale, 15f * scale),
                    size = Size(70f * scale, 75f * scale),
                    cornerRadius = CornerRadius(10f * scale)
                )
            }
            else -> { // Default Round
                drawCircle(color = color, center = center, radius = 40f * scale)
            }
        }
    }

    private fun DrawScope.drawEyes(config: SigilConfig, scale: Float) {
        val eyeColor = Color.Black
        val eyeY = 45f * scale
        val leftEyeX = 35f * scale
        val rightEyeX = 65f * scale
        val eyeSize = 6f * scale

        when (config.eyeStyle.lowercase()) {
            "happy" -> {
                drawArc(
                    color = eyeColor,
                    startAngle = 180f,
                    sweepAngle = 180f,
                    useCenter = false,
                    topLeft = Offset(leftEyeX - eyeSize, eyeY - eyeSize),
                    size = Size(eyeSize * 2, eyeSize * 2),
                    style = Stroke(width = 2f * scale)
                )
                drawArc(
                    color = eyeColor,
                    startAngle = 180f,
                    sweepAngle = 180f,
                    useCenter = false,
                    topLeft = Offset(rightEyeX - eyeSize, eyeY - eyeSize),
                    size = Size(eyeSize * 2, eyeSize * 2),
                    style = Stroke(width = 2f * scale)
                )
            }
            "surprised" -> {
                drawCircle(color = eyeColor, radius = eyeSize * 1.5f, center = Offset(leftEyeX, eyeY), style = Stroke(width = 2f * scale))
                drawCircle(color = eyeColor, radius = eyeSize * 1.5f, center = Offset(rightEyeX, eyeY), style = Stroke(width = 2f * scale))
            }
            "wink" -> {
                drawCircle(color = eyeColor, radius = eyeSize, center = Offset(leftEyeX, eyeY))
                drawArc(
                    color = eyeColor,
                    startAngle = 0f,
                    sweepAngle = 180f,
                    useCenter = false,
                    topLeft = Offset(rightEyeX - eyeSize, eyeY - eyeSize),
                    size = Size(eyeSize * 2, eyeSize * 2),
                    style = Stroke(width = 2f * scale)
                )
            }
            else -> { // Neutral
                drawCircle(color = eyeColor, radius = eyeSize, center = Offset(leftEyeX, eyeY))
                drawCircle(color = eyeColor, radius = eyeSize, center = Offset(rightEyeX, eyeY))
            }
        }
    }

    private fun DrawScope.drawMouth(config: SigilConfig, scale: Float) {
        val mouthY = 70f * scale
        val mouthWidth = 20f * scale
        val mouthColor = Color.Black

        when (config.mouthStyle.lowercase()) {
            "smile" -> {
                drawArc(
                    color = mouthColor,
                    startAngle = 0f,
                    sweepAngle = 180f,
                    useCenter = false,
                    topLeft = Offset(50f * scale - mouthWidth / 2, mouthY - 5f * scale),
                    size = Size(mouthWidth, 10f * scale),
                    style = Stroke(width = 2f * scale)
                )
            }
            "laugh" -> {
                drawArc(
                    color = mouthColor,
                    startAngle = 0f,
                    sweepAngle = 180f,
                    useCenter = true,
                    topLeft = Offset(50f * scale - mouthWidth / 2, mouthY - 5f * scale),
                    size = Size(mouthWidth, 15f * scale)
                )
            }
            "sad" -> {
                drawArc(
                    color = mouthColor,
                    startAngle = 180f,
                    sweepAngle = 180f,
                    useCenter = false,
                    topLeft = Offset(50f * scale - mouthWidth / 2, mouthY),
                    size = Size(mouthWidth, 10f * scale),
                    style = Stroke(width = 2f * scale)
                )
            }
            else -> { // Neutral
                drawLine(
                    color = mouthColor,
                    start = Offset(50f * scale - mouthWidth / 2, mouthY),
                    end = Offset(50f * scale + mouthWidth / 2, mouthY),
                    strokeWidth = 2f * scale
                )
            }
        }
    }

    private fun DrawScope.drawHair(config: SigilConfig, scale: Float) {
        if (config.hairStyle.isBlank() || config.hairStyle.equals("none", ignoreCase = true)) return

        val hairColor = parseHexColor(config.hairColor, Color(0xFF4A3728))

        when (config.hairStyle.lowercase()) {
            "short" -> {
                drawArc(
                    color = hairColor,
                    startAngle = 180f,
                    sweepAngle = 180f,
                    useCenter = true,
                    topLeft = Offset(15f * scale, 10f * scale),
                    size = Size(70f * scale, 40f * scale)
                )
            }
            "long" -> {
                drawRect(
                    color = hairColor,
                    topLeft = Offset(15f * scale, 20f * scale),
                    size = Size(15f * scale, 60f * scale)
                )
                drawRect(
                    color = hairColor,
                    topLeft = Offset(70f * scale, 20f * scale),
                    size = Size(15f * scale, 60f * scale)
                )
                drawArc(
                    color = hairColor,
                    startAngle = 180f,
                    sweepAngle = 180f,
                    useCenter = true,
                    topLeft = Offset(15f * scale, 10f * scale),
                    size = Size(70f * scale, 40f * scale)
                )
            }
            "spiky" -> {
                val path = Path().apply {
                    moveTo(20f * scale, 40f * scale)
                    lineTo(25f * scale, 10f * scale)
                    lineTo(35f * scale, 30f * scale)
                    lineTo(50f * scale, 5f * scale)
                    lineTo(65f * scale, 30f * scale)
                    lineTo(75f * scale, 10f * scale)
                    lineTo(80f * scale, 40f * scale)
                    close()
                }
                drawPath(path = path, color = hairColor)
            }
            else -> {
                drawArc(
                    color = hairColor,
                    startAngle = 180f,
                    sweepAngle = 180f,
                    useCenter = true,
                    topLeft = Offset(15f * scale, 10f * scale),
                    size = Size(70f * scale, 40f * scale)
                )
            }
        }
    }

    private fun DrawScope.drawAccessories(config: SigilConfig, scale: Float) {
        if (config.accessory.isBlank() || config.accessory.equals("none", ignoreCase = true)) return
        val accColor = Color.DarkGray
        val eyeY = 45f * scale

        when (config.accessory.lowercase()) {
            "glasses" -> {
                drawCircle(color = accColor, radius = 10f * scale, center = Offset(35f * scale, eyeY), style = Stroke(width = 2f * scale))
                drawCircle(color = accColor, radius = 10f * scale, center = Offset(65f * scale, eyeY), style = Stroke(width = 2f * scale))
                drawLine(color = accColor, start = Offset(45f * scale, eyeY), end = Offset(55f * scale, eyeY), strokeWidth = 2f * scale)
            }
            "sunglasses" -> {
                drawCircle(color = Color.Black, radius = 10f * scale, center = Offset(35f * scale, eyeY))
                drawCircle(color = Color.Black, radius = 10f * scale, center = Offset(65f * scale, eyeY))
                drawLine(color = Color.Black, start = Offset(45f * scale, eyeY), end = Offset(55f * scale, eyeY), strokeWidth = 4f * scale)
            }
        }
    }

    private fun parseHexColor(hex: String, fallback: Color): Color {
        if (hex.isBlank()) return fallback
        return try {
            val cleanHex = hex.removePrefix("#")
            val colorInt = cleanHex.toLong(16).toInt()
            if (cleanHex.length == 6) {
                Color(colorInt or 0xFF000000.toInt())
            } else {
                Color(colorInt)
            }
        } catch (_: Exception) {
            fallback
        }
    }
}
