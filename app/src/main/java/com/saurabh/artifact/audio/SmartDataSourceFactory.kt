package com.saurabh.artifact.audio

import android.content.Context
import android.net.Uri
import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.TransferListener
import androidx.media3.datasource.cache.CacheDataSource
import com.saurabh.artifact.diagnostics.ArtifactLogger
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.security.AppCheckHttpDataSource
import com.saurabh.artifact.security.AppCheckTokenProvider
import com.saurabh.artifact.security.DefaultAppCheckTokenProvider
import android.os.SystemClock

/**
 * A DataSource.Factory that intelligently chooses between the standard local/network data source
 * and the EncryptedFileDataSource based on the file path.
 */
@OptIn(UnstableApi::class)
class SmartDataSourceFactory(
    private val context: Context,
    tokenProvider: AppCheckTokenProvider = DefaultAppCheckTokenProvider(),
) : DataSource.Factory {

    private val baseHttpFactory = DefaultHttpDataSource.Factory()
    private val appCheckHttpFactory = AppCheckHttpDataSource.Factory(baseHttpFactory, tokenProvider)
    private val instrumentedHttpFactory = DataSource.Factory {
        DiagnosticDataSource(appCheckHttpFactory.createDataSource(), "HTTP")
    }
    private val defaultDataSourceFactory = DefaultDataSource.Factory(context, instrumentedHttpFactory)
    private val encryptedDataSourceFactory = EncryptedFileDataSource.Factory(context)

    private class DiagnosticDataSource(
        private val delegate: DataSource,
        private val tag: String
    ) : DataSource {
        private var isFirstRead = true

        override fun addTransferListener(transferListener: TransferListener) {
            delegate.addTransferListener(transferListener)
        }

        override fun open(dataSpec: DataSpec): Long {
            ArtifactLogger.v(DiagnosticCategory.NETWORK, "${tag}_OPEN_START", mapOf("uri" to dataSpec.uri.toString()))
            val startTime = SystemClock.elapsedRealtime()
            try {
                val result = delegate.open(dataSpec)
                val elapsed = SystemClock.elapsedRealtime() - startTime
                ArtifactLogger.v(DiagnosticCategory.NETWORK, "${tag}_OPEN_END", mapOf("elapsed" to elapsed))
                return result
            } catch (e: Exception) {
                val elapsed = SystemClock.elapsedRealtime() - startTime
                ArtifactLogger.e(DiagnosticCategory.NETWORK, "${tag}_OPEN_FAILED", mapOf("elapsed" to elapsed), e)
                throw e
            }
        }

        override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
            if (isFirstRead && length > 0) {
                val startTime = SystemClock.elapsedRealtime()
                val result = delegate.read(buffer, offset, length)
                val elapsed = SystemClock.elapsedRealtime() - startTime
                ArtifactLogger.v(DiagnosticCategory.NETWORK, "${tag}_FIRST_READ", mapOf("elapsed" to elapsed, "result" to result))
                isFirstRead = false
                return result
            }
            return delegate.read(buffer, offset, length)
        }

        override fun getUri(): Uri? = delegate.uri
        override fun getResponseHeaders(): Map<String, List<String>> = delegate.responseHeaders
        override fun close() = delegate.close()
    }

    override fun createDataSource(): DataSource {
        return object : DataSource {
            private var currentDataSource: DataSource? = null
            private val listeners = mutableListOf<TransferListener>()
            
            private var totalBytesRead = 0L
            private var networkBytesRead = 0L
            private var cacheBytesRead = 0L

            private val internalTransferListener = object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                    totalBytesRead += bytesTransferred
                    if (isNetwork) {
                        networkBytesRead += bytesTransferred
                    } else {
                        cacheBytesRead += bytesTransferred
                    }
                }
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
            }

            private fun createCachedDataSource(): DataSource {
                val upstreamFactory = DataSource.Factory {
                    DiagnosticDataSource(defaultDataSourceFactory.createDataSource(), "UPSTREAM")
                }
                
                val cacheDataSource = CacheDataSource.Factory()
                    .setCache(MediaCache.getInstance(context))
                    .setUpstreamDataSourceFactory(upstreamFactory)
                    .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
                    .setCacheKeyFactory(ArtifactCacheKeyFactory)
                    .createDataSource()
                
                return DiagnosticDataSource(cacheDataSource, "CACHE").also { 
                    it.addTransferListener(internalTransferListener)
                    listeners.forEach { listener -> it.addTransferListener(listener) }
                }
            }

            private fun createEncryptedDataSource(): DataSource {
                return encryptedDataSourceFactory.createDataSource()
                    .also { 
                        listeners.forEach { listener -> it.addTransferListener(listener) }
                    }
            }

            override fun addTransferListener(transferListener: TransferListener) {
                listeners.add(transferListener)
                currentDataSource?.addTransferListener(transferListener)
            }

            override fun open(dataSpec: DataSpec): Long {
                val selectionStartTime = SystemClock.elapsedRealtime()
                val path = dataSpec.uri.path ?: ""
                
                ArtifactLogger.d(DiagnosticCategory.NETWORK, "SMART_OPEN_START", mapOf("uri" to dataSpec.uri.toString()))
                
                // Authoritative encryption signal via query parameter
                val isEncryptedParam = dataSpec.uri.getQueryParameter("encrypted") == "true"
                
                // Legacy path-based heuristic (fallback for older MediaItems or different storage locations)
                val isEncryptedPath = path.contains("encrypted_drafts") || 
                                     (path.startsWith(this@SmartDataSourceFactory.context.filesDir.absolutePath) && !path.endsWith(".wav"))

                val isEncrypted = isEncryptedParam || isEncryptedPath
                
                currentDataSource = if (isEncrypted) {
                    createEncryptedDataSource()
                } else {
                    createCachedDataSource()
                }
                
                val selectionElapsed = SystemClock.elapsedRealtime() - selectionStartTime
                ArtifactLogger.d(DiagnosticCategory.NETWORK, "SMART_SELECTION", mapOf("elapsed" to selectionElapsed))

                val artifactId = dataSpec.uri.getQueryParameter("artifact_id") ?: dataSpec.uri.lastPathSegment ?: "unknown"
                ArtifactLogger.d(
                    DiagnosticCategory.NETWORK,
                    "CURRENT_DATASOURCE",
                    mapOf(
                        "class" to (currentDataSource?.javaClass?.name ?: "null"),
                        "isDiagnostic" to (currentDataSource is DiagnosticDataSource),
                        "isEncrypted" to isEncrypted,
                        "artifactId" to artifactId,
                        "identity" to System.identityHashCode(currentDataSource)
                    )
                )

                val startTime = SystemClock.elapsedRealtime()
                try {
                    val result = currentDataSource!!.open(dataSpec)
                    val elapsed = SystemClock.elapsedRealtime() - startTime
                    
                    val range = "bytes=${dataSpec.position}-${if (dataSpec.length != -1L) dataSpec.position + dataSpec.length - 1 else ""}"
                    
                    ArtifactLogger.i(
                        DiagnosticCategory.NETWORK,
                        "SMART_OPEN_END",
                        mapOf(
                            "artifact" to artifactId,
                            "uri" to dataSpec.uri.toString(),
                            "elapsed" to elapsed,
                            "range" to range,
                            "isEncrypted" to isEncrypted
                        )
                    )
                    return result
                } catch (e: Exception) {
                    val elapsed = SystemClock.elapsedRealtime() - startTime
                    ArtifactLogger.e(
                        DiagnosticCategory.NETWORK,
                        "DATASOURCE_OPEN_FAILED",
                        mapOf(
                            "uri" to dataSpec.uri.toString(),
                            "elapsed" to elapsed
                        ),
                        e
                    )
                    throw e
                }
            }

            override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
                return currentDataSource?.read(buffer, offset, length) ?: -1
            }

            override fun getUri(): Uri? {
                return currentDataSource?.uri
            }

            override fun getResponseHeaders(): Map<String, List<String>> {
                return currentDataSource?.responseHeaders ?: emptyMap()
            }

            override fun close() {
                try {
                    if (totalBytesRead > 0) {
                        ArtifactLogger.i(
                            DiagnosticCategory.NETWORK,
                            "CACHE_EFFECTIVENESS",
                            mapOf(
                                "totalBytes" to totalBytesRead,
                                "cacheBytes" to cacheBytesRead,
                                "networkBytes" to networkBytesRead,
                                "hitRatio" to if (totalBytesRead > 0) cacheBytesRead.toDouble() / totalBytesRead else 0.0
                            )
                        )
                    }
                    currentDataSource?.close()
                } finally {
                    currentDataSource = null
                }
            }
        }
    }
}
