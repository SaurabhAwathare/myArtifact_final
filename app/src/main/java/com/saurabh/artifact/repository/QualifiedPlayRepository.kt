package com.saurabh.artifact.repository

import com.saurabh.artifact.data.local.PendingQualifiedPlayEntity
import com.saurabh.artifact.data.local.PendingQualifiedPlayDao
import javax.inject.Inject
import javax.inject.Singleton

interface QualifiedPlayRepository {
    suspend fun recordQualifiedPlay(event: PendingQualifiedPlayEntity): Result<Unit>
    suspend fun getPendingPlays(): List<PendingQualifiedPlayEntity>
    suspend fun getPendingPlaysForUser(userId: String): List<PendingQualifiedPlayEntity>
    suspend fun getPlayById(playId: String): PendingQualifiedPlayEntity?
    suspend fun updateSyncStatus(playId: String, status: String, retryCount: Int, lastError: String?)
    suspend fun deletePlay(playId: String)
    suspend fun deletePlaysForUser(userId: String): Int
    suspend fun reclaimOrphanedSyncs(): Int
}

@Singleton
class QualifiedPlayRepositoryImpl @Inject constructor(
    private val pendingQualifiedPlayDao: PendingQualifiedPlayDao
) : QualifiedPlayRepository {
    override suspend fun recordQualifiedPlay(event: PendingQualifiedPlayEntity): Result<Unit> {
        return try {
            pendingQualifiedPlayDao.insert(event)
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    override suspend fun getPendingPlays(): List<PendingQualifiedPlayEntity> {
        return pendingQualifiedPlayDao.getPendingPlays()
    }

    override suspend fun getPendingPlaysForUser(userId: String): List<PendingQualifiedPlayEntity> {
        return pendingQualifiedPlayDao.getPendingPlaysForUser(userId)
    }

    override suspend fun getPlayById(playId: String): PendingQualifiedPlayEntity? {
        return pendingQualifiedPlayDao.getPlayById(playId)
    }

    override suspend fun updateSyncStatus(playId: String, status: String, retryCount: Int, lastError: String?) {
        pendingQualifiedPlayDao.updateSyncStatus(playId, status, retryCount, lastError)
    }

    override suspend fun deletePlay(playId: String) {
        pendingQualifiedPlayDao.deletePlay(playId)
    }

    override suspend fun deletePlaysForUser(userId: String): Int {
        return pendingQualifiedPlayDao.deletePlaysForUser(userId)
    }

    override suspend fun reclaimOrphanedSyncs(): Int {
        return pendingQualifiedPlayDao.reclaimOrphanedSyncs()
    }
}
