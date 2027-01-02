package com.saurabh.artifact.audio

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class M4aAudioDecoderTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun `decodeToPcmPeaks returns null for non-existent file`() {
        val missingFile = File(tempFolder.root, "missing_audio.m4a")
        val peaks = M4aAudioDecoder.decodeToPcmPeaks(missingFile, targetSize = 100)
        assertNull(peaks)
    }

    @Test
    fun `decodeToPcmPeaks returns null for zero length file`() {
        val emptyFile = tempFolder.newFile("empty_audio.m4a")
        val peaks = M4aAudioDecoder.decodeToPcmPeaks(emptyFile, targetSize = 100)
        assertNull(peaks)
    }

    @Test
    fun `decodeToPcmPeaks returns null for invalid targetSize`() {
        val audioFile = tempFolder.newFile("test_audio.m4a")
        audioFile.writeBytes(byteArrayOf(0x00, 0x01, 0x02))

        val peaksZero = M4aAudioDecoder.decodeToPcmPeaks(audioFile, targetSize = 0)
        assertNull(peaksZero)

        val peaksNegative = M4aAudioDecoder.decodeToPcmPeaks(audioFile, targetSize = -10)
        assertNull(peaksNegative)
    }
}
