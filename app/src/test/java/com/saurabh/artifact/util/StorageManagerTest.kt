package com.saurabh.artifact.util

import android.content.Context
import io.mockk.every
import io.mockk.mockk
import org.junit.Assert.*
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException

class StorageManagerTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private lateinit var mockContext: Context
    private lateinit var storageManager: StorageManager
    
    private lateinit var filesDir: File
    private lateinit var cacheDir: File
    private lateinit var externalCacheDir: File

    @Before
    fun setup() {
        mockContext = mockk()
        
        filesDir = tempFolder.newFolder("files")
        cacheDir = tempFolder.newFolder("cache")
        externalCacheDir = tempFolder.newFolder("external_cache")
        
        every { mockContext.filesDir } returns filesDir
        every { mockContext.cacheDir } returns cacheDir
        every { mockContext.getExternalFilesDir(any()) } returns null
        every { mockContext.externalCacheDir } returns externalCacheDir
        
        storageManager = StorageManager(mockContext)
    }

    @Test
    fun `test clearUserStorage with preserveDrafts true preserves drafts`() = kotlinx.coroutines.test.runTest {
        val draftsDir = File(filesDir, "Artifact/Drafts").apply { mkdirs() }
        val recordingTemp = File(cacheDir, "recording_temp").apply { mkdirs() }

        File(draftsDir, "test.m4a").writeText("data")

        val result = storageManager.clearUserStorage(preserveDrafts = true)

        assertTrue(draftsDir.exists())
        assertFalse(recordingTemp.exists())

        assertTrue(result.skippedDirectories.contains("Drafts Root"))
        assertTrue(result.deletedDirectories.contains("Temp Recordings"))
    }

    @Test
    fun `test clearUserStorage with preserveDrafts false deletes target directories`() = kotlinx.coroutines.test.runTest {
        // Setup targets
        val draftsDir = File(filesDir, "Artifact/Drafts").apply { mkdirs() }
        val waveformsDir = File(filesDir, "waveforms").apply { mkdirs() }
        val transcriptsDir = File(filesDir, "transcripts").apply { mkdirs() }
        val recordingTemp = File(cacheDir, "recording_temp").apply { mkdirs() }
        
        File(draftsDir, "test.m4a").writeText("data")
        File(waveformsDir, "test.json").writeText("data")
        
        val result = storageManager.clearUserStorage(preserveDrafts = false)
        
        assertFalse(draftsDir.exists())
        assertFalse(waveformsDir.exists())
        assertFalse(transcriptsDir.exists())
        assertFalse(recordingTemp.exists())
        
        assertTrue(result.deletedDirectories.contains("Drafts Root"))
        assertTrue(result.deletedDirectories.contains("Waveforms"))
        assertTrue(result.deletedDirectories.contains("Temp Recordings"))
    }

    @Test
    fun `test clearUserStorage deletes media cache`() = kotlinx.coroutines.test.runTest {
        val mediaCache = File(cacheDir, "media_cache").apply { mkdirs() }
        File(mediaCache, "cached_audio.exo").writeText("audio data")
        
        val result = storageManager.clearUserStorage()
        
        assertFalse(mediaCache.exists())
        assertTrue(result.deletedDirectories.contains("Media Cache"))
    }

    @Test
    fun `test clearUserStorage skips missing directories`() = kotlinx.coroutines.test.runTest {
        val result = storageManager.clearUserStorage()
        
        assertTrue(result.skippedDirectories.contains("Drafts Root"))
        assertTrue(result.skippedDirectories.contains("Waveforms"))
        assertTrue(result.failures.isEmpty())
    }

    @Test
    fun `test clearUserStorage protects system whitelisted cache directories`() = kotlinx.coroutines.test.runTest {
        val imageCache = File(cacheDir, "image_cache").apply { mkdirs() }
        val otherCache = File(cacheDir, "other_cache").apply { mkdirs() }
        
        storageManager.clearUserStorage()
        
        assertTrue(imageCache.exists())
        assertTrue(otherCache.exists())
    }

    @Test
    fun `test clearUserStorage nested directory deletion`() = kotlinx.coroutines.test.runTest {
        val draftsRoot = File(filesDir, "Artifact/Drafts").apply { mkdirs() }
        val draft1 = File(draftsRoot, "draft_1").apply { mkdirs() }
        val draft1Audio = File(draft1, "audio.m4a").apply { writeText("audio") }
        val draft1Waveform = File(draft1, "waveform.json").apply { writeText("waveform") }
        
        val result = storageManager.clearUserStorage(preserveDrafts = false)
        
        assertFalse(draftsRoot.exists())
        assertFalse(draft1.exists())
        assertFalse(draft1Audio.exists())
        assertFalse(draft1Waveform.exists())
        
        assertTrue(result.deletedDirectories.contains("Drafts Root"))
    }

    @Test
    fun `test clearUserStorage handles partial failures`() = kotlinx.coroutines.test.runTest {
        val waveformsDir = File(filesDir, "waveforms").apply { mkdirs() }
        
        val result = storageManager.clearUserStorage(preserveDrafts = true)
        
        assertTrue(waveformsDir.exists())
        assertTrue(result.skippedDirectories.contains("Waveforms"))
        assertTrue(result.skippedDirectories.contains("Drafts Root"))
    }

    @Test
    fun `test getDraftDirectory falls back to internal storage when external storage is null`() {
        val draftDir = storageManager.getDraftDirectory("test_draft_123")
        assertTrue(draftDir.exists())
        assertTrue(draftDir.isDirectory)
        assertTrue(draftDir.absolutePath.contains(filesDir.absolutePath))
    }

    @Test
    fun `test getDraftDirectory prefers external storage when external storage is available and writable`() {
        val externalFilesDir = tempFolder.newFolder("external_files")
        every { mockContext.getExternalFilesDir(any()) } returns externalFilesDir

        val draftDir = storageManager.getDraftDirectory("test_draft_ext")
        assertTrue(draftDir.exists())
        assertTrue(draftDir.isDirectory)
        assertTrue(draftDir.absolutePath.contains(externalFilesDir.absolutePath))
    }

    @Test
    fun `test getDraftDirectory falls back to internal storage when external storage is unwritable`() {
        // Create external parent as a regular file so mkdirs() / writability probe fails
        val blockedExternalParent = File(tempFolder.root, "blocked_external").apply { createNewFile() }
        every { mockContext.getExternalFilesDir(any()) } returns blockedExternalParent

        val draftDir = storageManager.getDraftDirectory("test_draft_fallback")
        assertTrue(draftDir.exists())
        assertTrue(draftDir.isDirectory)
        assertTrue(draftDir.absolutePath.contains(filesDir.absolutePath))
    }

    @Test
    fun `test draftsRootDirectory falls back to internal storage when external storage is unwritable`() {
        val blockedExternalParent = File(tempFolder.root, "blocked_external_root").apply { createNewFile() }
        every { mockContext.getExternalFilesDir(any()) } returns blockedExternalParent

        val rootDir = storageManager.draftsRootDirectory
        assertTrue(rootDir.exists())
        assertTrue(rootDir.isDirectory)
        assertTrue(rootDir.absolutePath.contains(filesDir.absolutePath))
    }

    @Test(expected = IOException::class)
    fun `test getDraftDirectory throws IOException when directory creation fails`() {
        val invalidContext = mockk<Context>()
        every { invalidContext.getExternalFilesDir(any()) } returns null
        // Point filesDir to a file (not a directory) so mkdirs() fails
        val blockedFile = File(tempFolder.root, "blocked_file").apply { createNewFile() }
        every { invalidContext.filesDir } returns blockedFile

        val invalidStorageManager = StorageManager(invalidContext)
        invalidStorageManager.getDraftDirectory("test_draft_456")
    }
}
