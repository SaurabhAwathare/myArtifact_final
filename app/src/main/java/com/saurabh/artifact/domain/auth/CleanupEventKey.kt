package com.saurabh.artifact.domain.auth

data class CleanupEventKey(
    val targetUid: String = "",
    val sessionInstanceId: String = ""
)
