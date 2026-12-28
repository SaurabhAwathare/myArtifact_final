package com.saurabh.artifact.audio

import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.cache.CacheKeyFactory

@UnstableApi
object ArtifactCacheKeyFactory : CacheKeyFactory {
    override fun buildCacheKey(dataSpec: DataSpec): String {
        return dataSpec.key ?: dataSpec.uri.toString()
    }
}
