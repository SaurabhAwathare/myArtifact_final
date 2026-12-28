package com.saurabh.artifact

import android.app.Application
import android.content.Context
import androidx.test.runner.AndroidJUnitRunner
import dagger.hilt.android.testing.HiltTestApplication

/**
 * A custom [AndroidJUnitRunner] that uses [HiltTestApplication] as the application class
 * for instrumented tests that require dependency injection.
 */
class HiltTestRunner : AndroidJUnitRunner() {
    override fun newApplication(
        cl: ClassLoader?,
        className: String?,
        context: Context?
    ): Application {
        val app = super.newApplication(cl, HiltTestApplication::class.java.name, context)
        try {
            val config = androidx.work.Configuration.Builder().build()
            androidx.work.WorkManager.initialize(app, config)
        } catch (_: Exception) {}
        return app
    }
}
