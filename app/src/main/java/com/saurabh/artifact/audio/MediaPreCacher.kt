package com.saurabh.artifact.audio

import android.content.Context
import android.util.Log
import androidx.annotation.OptIn
import androidx.core.net.toUri
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.cache.CacheDataSource
import androidx.media3.datasource.cache.CacheWriter
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.security.AppCheckHttpDataSource
import com.saurabh.artifact.security.AppCheckTokenProvider
import com.saurabh.artifact.security.DefaultAppCheckTokenProvider
import com.saurabh.artifact.util.CoroutineExceptionHandlerUtils
import kotlinx.coroutines.*
import java.util.concurrent.ConcurrentHashMap

/**
 * Utility to pre-cache media files in the background using Media3's CacheWriter.
 * This allows downloading content into [MediaCache] without requiring an active ExoPlayer.
 */
@OptIn(UnstableApi::class)
object MediaPreCacher {
    private val scope = CoroutineScope(
        SupervisorJob() + 
        Dispatchers.IO + 
        CoroutineExceptionHandlerUtils.create(DiagnosticCategory.PLAYER, "Caching failure")
    )
    private val activeJobs = ConcurrentHashMap<String, Job>()

    /**
     * Starts a background job to cache the given URL.
     * If a job is already running for this URL, it does nothing.
     */
    fun preCache(
        context: Context,
        url: String,
        tokenProvider: AppCheckTokenProvider = DefaultAppCheckTokenProvider()
    ) {
        if (url.isBlank()) return
        if (activeJobs.containsKey(url)) return

        val job = scope.launch {
            try {
                val cache = MediaCache.getInstance(context)
                val dataSpec = DataSpec(url.toUri())
                
                val baseHttpFactory = DefaultHttpDataSource.Factory()
                val appCheckHttpFactory = AppCheckHttpDataSource.Factory(baseHttpFactory, tokenProvider)

                // Create a CacheDataSource that writes to our SimpleCache
                val dataSource = CacheDataSource.Factory()
                    .setCache(cache)
                    .setUpstreamDataSourceFactory(appCheckHttpFactory)
                    .setCacheKeyFactory(ArtifactCacheKeyFactory)
                    .createDataSource()
                
                Log.d("MediaPreCacher", "Starting pre-cache for: $url")
                
                val cacheWriter = CacheWriter(
                    dataSource,
                    dataSpec,
                    null,
                    null // No progress listener for now to keep it simple
                )
                
                cacheWriter.cache()
                Log.d("MediaPreCacher", "Successfully pre-cached: $url")
            } catch (e: Exception) {
                if (e is CancellationException) {
                    Log.d("MediaPreCacher", "Pre-cache canceled for: $url")
                } else {
                    Log.e("MediaPreCacher", "Failed to pre-cache: $url", e)
                }
            } finally {
                activeJobs.remove(url)
            }
        }
        activeJobs[url] = job
    }

    /**
     * Cancels all active background caching jobs and waits for them to complete.
     * This is critical to ensure no CacheWriter is active when MediaCache is released.
     */
    suspend fun cancelAll() {
        Log.d("MediaPreCacher", "Canceling all active pre-cache jobs...")
        val jobs = activeJobs.values.toList()
        activeJobs.clear()
        
        // Wait for all individual jobs to finish cancellation
        jobs.forEach { it.cancelAndJoin() }
        
        // Ensure the scope itself is cleaned up
        scope.coroutineContext.cancelChildren()
        
        // Wait for any remaining children in the job hierarchy
        scope.coroutineContext.job.children.forEach { it.join() }
        
        Log.d("MediaPreCacher", "All pre-cache jobs cancelled and joined.")
    }
}
