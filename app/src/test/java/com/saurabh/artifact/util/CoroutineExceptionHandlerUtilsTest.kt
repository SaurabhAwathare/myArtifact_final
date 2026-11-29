package com.saurabh.artifact.util

import android.util.Log
import com.google.firebase.crashlytics.FirebaseCrashlytics
import com.saurabh.artifact.diagnostics.ArtifactLogger
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import io.mockk.every
import io.mockk.mockk
import io.mockk.mockkObject
import io.mockk.mockkStatic
import io.mockk.unmockkAll
import io.mockk.verify
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Before
import org.junit.Test

class CoroutineExceptionHandlerUtilsTest {

    private val crashlytics = mockk<FirebaseCrashlytics>(relaxed = true)

    @Before
    fun setup() {
        mockkStatic(Log::class)
        mockkStatic(FirebaseCrashlytics::class)
        mockkObject(ArtifactLogger)

        every { FirebaseCrashlytics.getInstance() } returns crashlytics
        
        // Mock Log methods to avoid real android implementation in unit tests
        every { Log.v(any(), any()) } returns 0
        every { Log.d(any(), any()) } returns 0
        every { Log.i(any(), any()) } returns 0
        every { Log.w(any(), any(), any()) } returns 0
        every { Log.e(any(), any(), any()) } returns 0

        every { ArtifactLogger.e(any(), any(), any(), any()) } returns Unit
    }

    @After
    fun tearDown() {
        unmockkAll()
    }

    @Test
    fun `handler should log exception to ArtifactLogger`() = runBlocking {
        val message = "Test Message"
        val exception = RuntimeException("Boom")
        val category = DiagnosticCategory.APP
        
        val handler = CoroutineExceptionHandlerUtils.create(category, message)
        
        // Use a separate scope to test the handler
        val scope = CoroutineScope(Dispatchers.Unconfined + handler)
        
        scope.launch {
            throw exception
        }.join()

        // Verify ArtifactLogger.e was called
        verify { ArtifactLogger.e(category, message, metadata = any(), throwable = exception) }
    }

    @Test
    fun `handler should trigger optional callback`() = runBlocking {
        var callbackCalled = false
        val exception = RuntimeException("Boom")
        
        val handler = CoroutineExceptionHandlerUtils.create(DiagnosticCategory.APP, "Msg") {
            callbackCalled = true
        }
        
        val scope = CoroutineScope(Dispatchers.Unconfined + handler)
        
        scope.launch {
            throw exception
        }.join()

        assert(callbackCalled)
    }
}
