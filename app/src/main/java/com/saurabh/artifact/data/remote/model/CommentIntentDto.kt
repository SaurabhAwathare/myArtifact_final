package com.saurabh.artifact.data.remote.model

import com.google.firebase.Timestamp
import com.google.firebase.firestore.Exclude
import com.google.firebase.firestore.ServerTimestamp
import com.saurabh.artifact.model.Comment

data class CommentIntentDto(
    @get:Exclude var id: String = "",
    var artifactId: String = "",
    var userId: String = "",
    var commentId: String = "",
    var status: String = "PENDING",
    var rateLimitResetAtMs: Long = 0L,
    var lastConsumedRetryAtMs: Long = 0L,
    @ServerTimestamp var createdAt: Timestamp? = null
) {
    constructor() : this("")

    companion object {
        fun fromDomain(comment: Comment): CommentIntentDto {
            return CommentIntentDto(
                id = comment.id,
                artifactId = comment.artifactId,
                commentId = comment.id,
                status = "PENDING"
            )
        }
    }
}
