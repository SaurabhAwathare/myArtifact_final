package com.saurabh.artifact.audio

import com.saurabh.artifact.model.Artifact
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class QualifiedPlaySessionTracker @Inject constructor() {
    fun onUserChanged(uid: String?) {}
    fun onIsPlayingChanged(isPlaying: Boolean) {}
    fun onPlaybackStateChanged(state: Int) {}
    fun onPositionDiscontinuity(reason: Int) {}
    fun onPlayerError() {}
    fun onArtifactSelected(artifact: Artifact?, currentUid: String? = null, isExplicitReplay: Boolean = false) {}
    fun onArtifactSelected(artifact: Artifact?, currentUid: String? = null, currentUserId: String? = null, isExplicitReplay: Boolean = false) {}
    fun startExplicitReplay(artifact: Artifact?, currentUid: String? = null, currentUserId: String? = null) {}
    fun onSeek() {}
    fun onPlaybackStopped() {}
    fun onPlaybackTick() {}
}

interface QualifiedPlayEligibilityChecker {
    fun isEligible(): Boolean
}

@Singleton
class QualifiedPlayEligibilityCheckerImpl @Inject constructor() : QualifiedPlayEligibilityChecker {
    override fun isEligible(): Boolean = true
}
