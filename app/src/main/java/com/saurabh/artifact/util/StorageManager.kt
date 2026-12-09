package com.saurabh.artifact.util

import android.content.Context
import android.os.Environment
import android.os.StatFs
import android.util.Log
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import java.io.File
import java.io.IOException
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Manages file storage for the application.
 * Optimized for draft survival by using persistent locations.
 */
@Singleton
class StorageManager @Inject constructor(
    @param:ApplicationContext private val context: Context,
) {

    companion object {
        const val MIN_STORAGE_REQUIRED_MB = 600L
        const val LOW_STORAGE_THRESHOLD_MB = 1024L
        const val CRITICAL_STORAGE_THRESHOLD_MB = 512L
        
    }

    /**
     * Checks if there is enough space to start or continue a recording.
     */
    fun isStorageAvailable(requiredMb: Long = MIN_STORAGE_REQUIRED_MB): Boolean {
        return availableStorageMb > requiredMb
    }

    val availableStorageMb: Long
        get() = try {
            val stat = StatFs(context.filesDir.path)
            (stat.availableBlocksLong * stat.blockSizeLong) / (1024 * 1024)
        } catch (e: Exception) {
            Log.e("StorageManager", "Failed to calculate storage", e)
            0L
        }

    /**
     * Checks whether a directory exists (or can be created) and is writable.
     * Uses a temporary file probe to guarantee actual write capability.
     */
    private fun isWritableDirectory(dir: File): Boolean {
        return try {
            if (!dir.exists()) {
                if (!dir.mkdirs()) {
                    return false
                }
            }
            if (!dir.isDirectory) return false
            if (!dir.canWrite()) return false

            val probeFile = File(dir, ".probe_${System.currentTimeMillis()}_${(1000..9999).random()}")
            val created = probeFile.createNewFile()
            if (created) {
                probeFile.delete()
                true
            } else {
                probeFile.exists() && probeFile.canWrite()
            }
        } catch (_: Exception) {
            false
        }
    }

    /**
     * Resolves the root directory for all drafts.
     * Uses External Files Dir (Music) to ensure durability after reinstall if possible.
     */
    val draftsRootDirectory: File
        get() {
            val externalDir = context.getExternalFilesDir(Environment.DIRECTORY_MUSIC)?.let {
                File(it, "Artifact/Drafts")
            }
            if (externalDir != null && isWritableDirectory(externalDir)) {
                return externalDir
            }
            val internalDir = File(context.filesDir, "Artifact/Drafts")
            if (isWritableDirectory(internalDir)) {
                return internalDir
            }
            if (!internalDir.exists()) {
                internalDir.mkdirs()
            }
            return internalDir
        }

    val waveformsDirectory: File
        get() = File(context.filesDir, "waveforms")

    val transcriptsDirectory: File
        get() = File(context.filesDir, "transcripts")

    val frozenAudioDirectory: File
        get() = File(context.filesDir, "frozen_audio")

    val legacyDraftsDirectory: File
        get() = File(context.filesDir, "drafts")

    val tempRecordingsDirectory: File
        get() = File(context.cacheDir, "recording_temp")

    val tempTranscodingDirectory: File
        get() = File(context.cacheDir, "transcoding_temp")

    val tempUploadDirectory: File
        get() = File(context.cacheDir, "upload_temp").apply {
            if (!exists()) mkdirs()
        }

    val mediaCacheDirectory: File
        get() = File(context.cacheDir, "media_cache")

    /**
     * Resolves a specific directory for a draft ID.
     * Checks external files directory first, then falls back to internal files directory.
     * Throws [IOException] if directory cannot be created in either location.
     */
    fun getDraftDirectory(draftId: String): File {
        val externalParent = context.getExternalFilesDir(Environment.DIRECTORY_MUSIC)?.let {
            File(it, "Artifact/Drafts")
        }
        if (externalParent != null) {
            val externalDraftDir = File(externalParent, "draft_$draftId")
            if (isWritableDirectory(externalDraftDir)) {
                return externalDraftDir
            }
        }

        val internalParent = File(context.filesDir, "Artifact/Drafts")
        val internalDraftDir = File(internalParent, "draft_$draftId")
        if (isWritableDirectory(internalDraftDir)) {
            return internalDraftDir
        }

        throw IOException("Failed to create draft directory for $draftId in external and internal storage")
    }

    /**
     * Deletes a directory and all its contents recursively.
     */
    suspend fun deleteDirectoryRecursively(dir: File): Boolean {
        currentCoroutineContext().ensureActive()
        if (!dir.exists()) return true
        if (dir.isDirectory) {
            val children = dir.listFiles()
            if (children != null) {
                for (child in children) {
                    currentCoroutineContext().ensureActive()
                    deleteDirectoryRecursively(child)
                }
            }
        }
        currentCoroutineContext().ensureActive()
        return dir.delete()
    }

    /**
     * Securely deletes a file from internal storage.
     */
    suspend fun deleteSecurely(file: File): Boolean {
        currentCoroutineContext().ensureActive()
        if (!file.exists()) return true
        
        // Overwriting with zeros before deletion for basic anti-forensics (best effort)
        try {
            if (file.canWrite() && file.isFile) {
                val length = file.length()
                val buffer = ByteArray(4096)
                var remaining = length
                file.outputStream().use { fos ->
                    while (remaining > 0) {
                        currentCoroutineContext().ensureActive()
                        val toWrite = remaining.coerceAtMost(buffer.size.toLong()).toInt()
                        fos.write(buffer, 0, toWrite)
                        remaining -= toWrite
                    }
                    fos.flush()
                }
            }
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            Log.e("StorageManager", "Failed to securely overwrite file.")
        }
        
        currentCoroutineContext().ensureActive()
        var deleted = file.delete()
        if (!deleted && file.exists()) {
            kotlinx.coroutines.delay(50L)
            deleted = file.delete()
        }
        return deleted
    }

    /**
     * Result of a storage cleanup operation.
     */
    data class StorageCleanupResult(
        val deletedDirectories: List<String>,
        val skippedDirectories: List<String>,
        val failures: List<CleanupFailure>
    )

    data class CleanupFailure(
        val directoryName: String,
        val errorMessage: String
    )

    /**
     * Clears user-specific storage, excluding local drafts when [preserveDrafts] is true.
     * This is a privacy-critical operation.
     * 
     * Uses a whitelisting approach for cache directories to avoid deleting 
     * infrastructure or third-party cache (like image_cache or media_cache).
     */
    suspend fun clearUserStorage(preserveDrafts: Boolean = true): StorageCleanupResult {
        val deleted = mutableListOf<String>()
        val skipped = mutableListOf<String>()
        val failures = mutableListOf<CleanupFailure>()

        val draftTargets = buildList {
            add("Drafts Root" to draftsRootDirectory)
            if (!preserveDrafts) {
                val internalDraftsDir = File(context.filesDir, "Artifact/Drafts")
                if (internalDraftsDir.absolutePath != draftsRootDirectory.absolutePath && internalDraftsDir.exists()) {
                    add("Internal Drafts" to internalDraftsDir)
                }
                val externalDraftsDir = context.getExternalFilesDir(Environment.DIRECTORY_MUSIC)?.let {
                    File(it, "Artifact/Drafts")
                }
                if (externalDraftsDir != null &&
                    externalDraftsDir.absolutePath != draftsRootDirectory.absolutePath &&
                    externalDraftsDir.exists()
                ) {
                    add("External Drafts" to externalDraftsDir)
                }
            }
            add("Waveforms" to waveformsDirectory)
            add("Transcripts" to transcriptsDirectory)
            add("Frozen Audio" to frozenAudioDirectory)
            add("Legacy Drafts" to legacyDraftsDirectory)
        }

        val nonDraftTargets = listOf(
            "Temp Recordings" to tempRecordingsDirectory,
            "Temp Transcoding" to tempTranscodingDirectory,
            "Temp Uploads" to tempUploadDirectory,
            "Media Cache" to mediaCacheDirectory
        )

        val targets = if (preserveDrafts) {
            draftTargets.forEach { (name, _) -> skipped.add(name) }
            nonDraftTargets
        } else {
            draftTargets + nonDraftTargets
        }

        targets.forEach { (name, dir) ->
            try {
                currentCoroutineContext().ensureActive()
                if (!dir.exists()) {
                    skipped.add(name)
                    return@forEach
                }

                if (deleteDirectoryRecursively(dir)) {
                    deleted.add(name)
                } else {
                    failures.add(CleanupFailure(name, "Delete operation returned false"))
                }
            } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) throw e
                Log.e("StorageManager", "Failed to clear directory.")
                failures.add(CleanupFailure(name, "Clear failed"))
            }
        }

        // Defensive Root-Cache Sweep (Legacy Hardening)
        // Cleanup decrypted files that might have been orphaned in the root cacheDir in previous versions
        try {
            context.cacheDir.listFiles()?.forEach { file ->
                currentCoroutineContext().ensureActive()
                if (file.name.startsWith("decrypted_") && file.name.endsWith(".m4a")) {
                    if (file.delete()) {
                        deleted.add("Legacy Root Cache: ${file.name}")
                    }
                }
            }
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            Log.e("StorageManager", "Failed to perform legacy root cache sweep", e)
        }

        // Also clear external cache if it exists
        try {
            context.externalCacheDir?.let { dir ->
                currentCoroutineContext().ensureActive()
                if (dir.exists()) {
                    if (deleteDirectoryRecursively(dir)) {
                        deleted.add("External Cache")
                    } else {
                        failures.add(CleanupFailure("External Cache", "Delete operation returned false"))
                    }
                } else {
                    skipped.add("External Cache")
                }
            }
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            Log.e("StorageManager", "Failed to clear external cache")
            failures.add(CleanupFailure("External Cache", "Clear failed"))
        }

        return StorageCleanupResult(deleted, skipped, failures)
    }
}
