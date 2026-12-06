package com.saurabh.artifact.domain.profile

import com.saurabh.artifact.audio.ArtifactCleanupManager
import com.saurabh.artifact.repository.ArtifactRepository
import com.saurabh.artifact.repository.RecordingRepository
import com.saurabh.artifact.repository.UserRepository
import javax.inject.Inject

class ProfileInteractionUseCase @Inject constructor(
    private val artifactRepository: ArtifactRepository,
    private val recordingRepository: RecordingRepository,
    private val userRepository: UserRepository,
    private val cleanupManager: ArtifactCleanupManager
) {
    suspend fun toggleResonance(
        currentUserId: String,
        targetUserId: String,
        wasResonating: Boolean,
        expectedBaseGeneration: Long? = null
    ): Result<Unit> {
        val expectedGen = if (expectedBaseGeneration != null) {
            expectedBaseGeneration
        } else {
            val genResult = userRepository.fetchAuthoritativeRelationshipGeneration(currentUserId, targetUserId)
            genResult.getOrElse { return Result.failure(it) }
        }

        return if (wasResonating) {
            userRepository.stopResonatingWithUser(currentUserId, targetUserId, expectedBaseGeneration = expectedGen)
        } else {
            userRepository.resonateWithUser(currentUserId, targetUserId, expectedBaseGeneration = expectedGen)
        }
    }

    suspend fun renameDraft(draftId: String, newTitle: String): Result<Unit> {
        return recordingRepository.renameDraft(draftId, newTitle)
    }

    suspend fun deleteDraft(draftId: String): Result<Unit> {
        android.util.Log.d("ProfileInteractionUseCase", "Delegating draft deletion to CleanupManager: $draftId")
        return try {
            cleanupManager.deleteDraft(draftId)
            Result.success(Unit)
        } catch (e: Exception) {
            android.util.Log.e("ProfileInteractionUseCase", "Error during draft deletion: $draftId", e)
            Result.failure(com.saurabh.artifact.model.AppError.from(e))
        }
    }

    suspend fun renamePublishedArtifact(artifactId: String, newTitle: String): Result<Unit> {
        return artifactRepository.renamePublishedArtifact(artifactId, newTitle)
    }

    suspend fun deletePublishedArtifact(artifactId: String): Result<Unit> {
        android.util.Log.d("ProfileInteractionUseCase", "Delegating artifact deletion to CleanupManager: $artifactId")
        return cleanupManager.deleteArtifact(artifactId)
    }

    suspend fun updateBio(userId: String, rawBio: String): Result<String> {
        return userRepository.updateBio(userId, rawBio)
    }
}
