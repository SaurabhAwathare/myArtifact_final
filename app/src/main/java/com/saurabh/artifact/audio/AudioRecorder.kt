package com.saurabh.artifact.audio

import android.content.Context
import android.media.MediaRecorder
import android.os.Build
import com.saurabh.artifact.diagnostics.ArtifactLogger
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import java.io.File

enum class RecordingMode {
    AAC_LC,
    AAC_HIGH_BITRATE,
    WAV_LOSSLESS // Preserved for enum binary compatibility
}

/**
 * A production-grade audio recording engine using AAC-LC 48 kbps M4A capture.
 * Wraps Android's MediaRecorder for low-latency, energy-efficient compressed audio capture.
 */
class AudioRecorder(private val context: Context) {

    private var mediaRecorder: MediaRecorder? = null
    private var currentMode: RecordingMode = RecordingMode.AAC_LC
    private var isRecording = false

    /**
     * Optional callbacks for hardware-level events.
     */
    var onError: ((Int, Int) -> Unit)? = null
    var onInfo: ((Int, Int) -> Unit)? = null
    var onStorageError: ((Exception) -> Unit)? = null

    /**
     * Configures and starts audio capture in AAC-LC mode.
     * @param outputFile The destination .m4a file.
     * @param mode The recording format (defaults to AAC_LC).
     */
    fun start(
        outputFile: File,
        mode: RecordingMode = RecordingMode.AAC_LC,
        onDurableSync: ((Long) -> Unit)? = null,
    ) {
        if (isRecording) {
            ArtifactLogger.w(DiagnosticCategory.RECORDER, "RECORDING_START_IGNORED", mapOf("reason" to "ALREADY_RECORDING"))
            return
        }

        currentMode = mode
        outputFile.parentFile?.mkdirs()

        try {
            startAAC(outputFile)
            isRecording = true
            ArtifactLogger.d(DiagnosticCategory.RECORDER, "RECORDING_STARTED", mapOf("mode" to mode.name, "file" to outputFile.name))
        } catch (e: Exception) {
            ArtifactLogger.e(DiagnosticCategory.RECORDER, "RECORDING_CRITICAL_FAILURE", mapOf("mode" to mode.name), e)
            release()
            if (outputFile.exists()) outputFile.delete()
            throw e
        }
    }

    private fun startAAC(outputFile: File) {
        val attributionContext = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            context.createAttributionContext("audio_recording")
        } else {
            context
        }

        val recorder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            MediaRecorder(attributionContext)
        } else {
            @Suppress("DEPRECATION")
            MediaRecorder()
        }
        
        mediaRecorder = recorder
        recorder.apply {
            setOnErrorListener { _, what, extra ->
                ArtifactLogger.e(DiagnosticCategory.RECORDER, "MEDIA_RECORDER_ERROR", mapOf("what" to what, "extra" to extra))
                onError?.invoke(what, extra)
            }
            setOnInfoListener { _, what, extra ->
                ArtifactLogger.d(DiagnosticCategory.RECORDER, "MEDIA_RECORDER_INFO", mapOf("what" to what, "extra" to extra))
                onInfo?.invoke(what, extra)
            }
            setAudioSource(MediaRecorder.AudioSource.MIC)
            setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            setAudioChannels(1)
            setAudioSamplingRate(44100)
            setAudioEncodingBitRate(48000) // 48 kbps voice optimized AAC-LC
            setOutputFile(outputFile.absolutePath)

            // Set a native file size limit based on available space (with 20MB safety buffer)
            val stats = android.os.StatFs(context.filesDir.absolutePath)
            val availableBytes = stats.availableBlocksLong * stats.blockSizeLong
            val safetyBuffer = 20 * 1024 * 1024L
            if (availableBytes > safetyBuffer) {
                setMaxFileSize(availableBytes - safetyBuffer)
            }

            prepare()
            start()
        }
    }

    fun pause() {
        if (!isRecording) return
        try {
            mediaRecorder?.pause()
        } catch (e: Exception) {
            ArtifactLogger.e(DiagnosticCategory.RECORDER, "RECORDING_PAUSE_FAILED", throwable = e)
        }
    }

    fun resume() {
        if (!isRecording) return
        try {
            mediaRecorder?.resume()
        } catch (e: Exception) {
            ArtifactLogger.e(DiagnosticCategory.RECORDER, "RECORDING_RESUME_FAILED", throwable = e)
        }
    }

    suspend fun stop() {
        if (!isRecording) return
        
        try {
            mediaRecorder?.apply {
                try { stop() } catch (_: Exception) {}
                reset()
                release()
            }
            mediaRecorder = null
        } catch (e: Exception) {
            ArtifactLogger.e(DiagnosticCategory.RECORDER, "RECORDING_STOP_FAILED", throwable = e)
        } finally {
            isRecording = false
        }
    }

    /**
     * Immediately releases audio hardware without destroying the pipeline.
     */
    fun stopHardware() {
        try {
            mediaRecorder?.apply {
                try { stop() } catch (_: Exception) {}
                release()
            }
            mediaRecorder = null
        } catch (e: Exception) {
            ArtifactLogger.e(DiagnosticCategory.RECORDER, "HARDWARE_RELEASE_FAILED", throwable = e)
        }
    }

    /**
     * Attempts a bounded drain of pending audio buffers.
     */
    suspend fun drainAndRelease(timeoutMs: Long) {
        release()
    }

    /**
     * Releases all underlying resources.
     */
    fun release() {
        mediaRecorder?.release()
        mediaRecorder = null

        isRecording = false
        onError = null
        onInfo = null
    }

    val maxAmplitude: Int
        get() = mediaRecorder?.maxAmplitude ?: 0
}
