package com.saurabh.artifact.audio

import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import com.saurabh.artifact.diagnostics.ArtifactLogger
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.max
import kotlin.math.sqrt

/**
 * Production-grade, bounded-memory audio decoder that converts AAC-LC / M4A compressed audio
 * into genuine decoded PCM samples and extracts RMS energy peaks.
 *
 * Safety & Performance Guarantees:
 * 1. Bounded memory: Decodes in small output buffer chunks (no full-file heap accumulation).
 * 2. Strict format inspection: Inspects `KEY_PCM_ENCODING`, sample rate, and channels dynamically.
 * 3. Resource leak safety: Wraps `MediaExtractor` and `MediaCodec` in strict `try-finally` blocks.
 * 4. Safe error handling: Returns `null` on decoding failures, preventing callers from treating
 *    compressed bytes as PCM samples.
 */
object M4aAudioDecoder {

    private const val TIMEOUT_US = 10000L

    /**
     * Decodes an M4A/AAC file and extracts a list of [targetSize] normalized RMS peaks.
     * Returns `null` if the file is invalid, unsupported, or if decoding fails.
     */
    fun decodeToPcmPeaks(m4aFile: File, targetSize: Int): List<Float>? {
        if (!m4aFile.exists() || m4aFile.length() <= 0L || targetSize <= 0) {
            return null
        }

        var extractor: MediaExtractor? = null
        var decoder: MediaCodec? = null

        try {
            extractor = MediaExtractor()
            extractor.setDataSource(m4aFile.absolutePath)

            var audioTrackIndex = -1
            var format: MediaFormat? = null

            for (i in 0 until extractor.trackCount) {
                val trackFormat = extractor.getTrackFormat(i)
                val mime = trackFormat.getString(MediaFormat.KEY_MIME) ?: ""
                if (mime.startsWith("audio/")) {
                    audioTrackIndex = i
                    format = trackFormat
                    break
                }
            }

            if (audioTrackIndex < 0 || format == null) {
                ArtifactLogger.w(DiagnosticCategory.RECORDER, "M4A_DECODER_NO_AUDIO_TRACK", mapOf("path" to m4aFile.name))
                return null
            }

            extractor.selectTrack(audioTrackIndex)

            val mimeType = format.getString(MediaFormat.KEY_MIME) ?: ""
            decoder = MediaCodec.createDecoderByType(mimeType)
            decoder.configure(format, null, null, 0)
            decoder.start()

            val durationUs = if (format.containsKey(MediaFormat.KEY_DURATION)) {
                format.getLong(MediaFormat.KEY_DURATION)
            } else {
                0L
            }

            var sampleRate = if (format.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                format.getInteger(MediaFormat.KEY_SAMPLE_RATE)
            } else {
                44100
            }

            var channelCount = if (format.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                format.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
            } else {
                1
            }

            var pcmEncoding = if (format.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
                format.getInteger(MediaFormat.KEY_PCM_ENCODING)
            } else {
                AudioFormat.ENCODING_PCM_16BIT
            }

            val estimatedTotalSamples = if (durationUs > 0) {
                ((durationUs / 1000000.0) * sampleRate).toLong()
            } else {
                0L
            }

            val samplesPerPeak = max(1L, if (estimatedTotalSamples > 0) estimatedTotalSamples / targetSize else 441L)

            val peaks = mutableListOf<Float>()
            var sumSquares = 0.0
            var samplesInCurrentWindow = 0L
            var isInputEof = false
            var isOutputEof = false
            val bufferInfo = MediaCodec.BufferInfo()

            while (!isOutputEof && peaks.size < targetSize) {
                // 1. Feed Input Buffers
                if (!isInputEof) {
                    val inputBufferIndex = decoder.dequeueInputBuffer(TIMEOUT_US)
                    if (inputBufferIndex >= 0) {
                        val inputBuffer = decoder.getInputBuffer(inputBufferIndex)
                        if (inputBuffer != null) {
                            val sampleSize = extractor.readSampleData(inputBuffer, 0)
                            if (sampleSize < 0) {
                                decoder.queueInputBuffer(
                                    inputBufferIndex,
                                    0,
                                    0,
                                    0L,
                                    MediaCodec.BUFFER_FLAG_END_OF_STREAM
                                )
                                isInputEof = true
                            } else {
                                val sampleTimeUs = extractor.sampleTime
                                decoder.queueInputBuffer(inputBufferIndex, 0, sampleSize, sampleTimeUs, 0)
                                extractor.advance()
                            }
                        }
                    }
                }

                // 2. Drain Output Buffers
                val outputBufferIndex = decoder.dequeueOutputBuffer(bufferInfo, TIMEOUT_US)
                when {
                    outputBufferIndex >= 0 -> {
                        val outputBuffer = decoder.getOutputBuffer(outputBufferIndex)
                        if (outputBuffer != null && bufferInfo.size > 0) {
                            outputBuffer.position(bufferInfo.offset)
                            outputBuffer.limit(bufferInfo.offset + bufferInfo.size)

                            // Process PCM samples based on output format encoding
                            val processed = processPcmBuffer(
                                buffer = outputBuffer,
                                pcmEncoding = pcmEncoding,
                                channelCount = channelCount,
                                samplesPerPeak = samplesPerPeak,
                                currentSumSquares = sumSquares,
                                currentSamplesInWindow = samplesInCurrentWindow,
                                peaks = peaks,
                                targetSize = targetSize
                            )

                            sumSquares = processed.first
                            samplesInCurrentWindow = processed.second
                        }

                        decoder.releaseOutputBuffer(outputBufferIndex, false)

                        if ((bufferInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                            isOutputEof = true
                        }
                    }
                    outputBufferIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                        val newFormat = decoder.outputFormat
                        if (newFormat.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                            sampleRate = newFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                        }
                        if (newFormat.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                            channelCount = newFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                        }
                        if (newFormat.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
                            pcmEncoding = newFormat.getInteger(MediaFormat.KEY_PCM_ENCODING)
                        }
                        ArtifactLogger.d(
                            DiagnosticCategory.RECORDER,
                            "DECODER_FORMAT_CHANGED",
                            mapOf("sampleRate" to sampleRate, "channels" to channelCount, "pcmEncoding" to pcmEncoding)
                        )
                    }
                }
            }

            // Flush remaining window if we haven't reached targetSize
            if (samplesInCurrentWindow > 0 && peaks.size < targetSize) {
                val rms = sqrt(sumSquares / samplesInCurrentWindow).toFloat()
                peaks.add(rms)
            }

            // Return extracted peaks (guarantee non-empty result)
            return if (peaks.isEmpty()) null else peaks
        } catch (e: Exception) {
            ArtifactLogger.e(DiagnosticCategory.RECORDER, "M4A_DECODING_FAILED", mapOf("file" to m4aFile.name), e)
            return null
        } finally {
            try {
                decoder?.stop()
                decoder?.release()
            } catch (_: Exception) {}
            try {
                extractor?.release()
            } catch (_: Exception) {}
        }
    }

    /**
     * Bounded-memory PCM buffer processor.
     * Decodes raw PCM bytes according to encoding (16-bit, 8-bit, float) and channels.
     */
    private fun processPcmBuffer(
        buffer: ByteBuffer,
        pcmEncoding: Int,
        channelCount: Int,
        samplesPerPeak: Long,
        currentSumSquares: Double,
        currentSamplesInWindow: Long,
        peaks: MutableList<Float>,
        targetSize: Int
    ): Pair<Double, Long> {
        var sumSquares = currentSumSquares
        var samplesInWindow = currentSamplesInWindow
        val byteOrderBuffer = buffer.order(ByteOrder.LITTLE_ENDIAN)

        when (pcmEncoding) {
            AudioFormat.ENCODING_PCM_16BIT -> {
                val shortBuffer = byteOrderBuffer.asShortBuffer()
                val step = max(1, channelCount)
                var idx = 0
                val totalShorts = shortBuffer.remaining()

                while (idx < totalShorts && peaks.size < targetSize) {
                    val sampleShort = shortBuffer.get(idx)
                    val normalizedSample = sampleShort.toFloat() / 32768f
                    sumSquares += (normalizedSample * normalizedSample)
                    samplesInWindow++

                    if (samplesInWindow >= samplesPerPeak && peaks.size < targetSize) {
                        val rms = sqrt(sumSquares / samplesInWindow).toFloat()
                        peaks.add(rms)
                        sumSquares = 0.0
                        samplesInWindow = 0L
                    }

                    idx += step
                }
            }
            AudioFormat.ENCODING_PCM_FLOAT -> {
                val floatBuffer = byteOrderBuffer.asFloatBuffer()
                val step = max(1, channelCount)
                var idx = 0
                val totalFloats = floatBuffer.remaining()

                while (idx < totalFloats && peaks.size < targetSize) {
                    val sampleFloat = floatBuffer.get(idx).coerceIn(-1.0f, 1.0f)
                    sumSquares += (sampleFloat * sampleFloat)
                    samplesInWindow++

                    if (samplesInWindow >= samplesPerPeak && peaks.size < targetSize) {
                        val rms = sqrt(sumSquares / samplesInWindow).toFloat()
                        peaks.add(rms)
                        sumSquares = 0.0
                        samplesInWindow = 0L
                    }

                    idx += step
                }
            }
            AudioFormat.ENCODING_PCM_8BIT -> {
                val step = max(1, channelCount)
                var idx = buffer.position()
                val limit = buffer.limit()

                while (idx < limit && peaks.size < targetSize) {
                    val unsignedByte = buffer.get(idx).toInt() and 0xff
                    val normalizedSample = (unsignedByte - 128).toFloat() / 128f
                    sumSquares += (normalizedSample * normalizedSample)
                    samplesInWindow++

                    if (samplesInWindow >= samplesPerPeak && peaks.size < targetSize) {
                        val rms = sqrt(sumSquares / samplesInWindow).toFloat()
                        peaks.add(rms)
                        sumSquares = 0.0
                        samplesInWindow = 0L
                    }

                    idx += step
                }
            }
            else -> {
                // Default 16-bit Little Endian fallback
                val shortBuffer = byteOrderBuffer.asShortBuffer()
                val step = max(1, channelCount)
                var idx = 0
                val totalShorts = shortBuffer.remaining()

                while (idx < totalShorts && peaks.size < targetSize) {
                    val sampleShort = shortBuffer.get(idx)
                    val normalizedSample = sampleShort.toFloat() / 32768f
                    sumSquares += (normalizedSample * normalizedSample)
                    samplesInWindow++

                    if (samplesInWindow >= samplesPerPeak && peaks.size < targetSize) {
                        val rms = sqrt(sumSquares / samplesInWindow).toFloat()
                        peaks.add(rms)
                        sumSquares = 0.0
                        samplesInWindow = 0L
                    }

                    idx += step
                }
            }
        }

        return Pair(sumSquares, samplesInWindow)
    }
}
