package com.saurabh.artifact.security

import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import javax.inject.Inject
import javax.inject.Singleton

interface AppCheckTokenProvider {
    suspend fun getToken(): String?
}

@Singleton
class DefaultAppCheckTokenProvider @Inject constructor() : AppCheckTokenProvider {
    override suspend fun getToken(): String? = null
}

@UnstableApi
class AppCheckHttpDataSource(
    private val delegate: DataSource
) : DataSource by delegate {

    class Factory(
        private val baseHttpFactory: DataSource.Factory,
        private val tokenProvider: AppCheckTokenProvider
    ) : DataSource.Factory {
        override fun createDataSource(): DataSource {
            return baseHttpFactory.createDataSource()
        }
    }
}
