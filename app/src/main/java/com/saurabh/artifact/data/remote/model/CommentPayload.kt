package com.saurabh.artifact.data.remote.model

import com.saurabh.artifact.model.AuthorSnapshot
import com.saurabh.artifact.model.Comment
import kotlinx.serialization.Serializable
import kotlinx.serialization.Transient

@Serializable
data class CommentPayload(
    val commentId: String = "",
    val artifactId: String = "",
    val text: String = "",
    val intentSubmitted: Boolean = false,
    val intentStatus: String = "PENDING",
    val rateLimitResetAtMs: Long? = null,
    val lastConsumedRetryAtMs: Long? = null,
    @Transient val comment: Comment? = null
) {
    val id: String get() = commentId.ifBlank { comment?.id ?: "" }
    val author: AuthorSnapshot get() = comment?.author ?: AuthorSnapshot()

    fun toDomain(): Comment {
        return comment ?: Comment(
            id = commentId,
            artifactId = artifactId,
            text = text
        )
    }

    companion object {
        fun fromDomain(comment: Comment): CommentPayload {
            return CommentPayload(
                commentId = comment.id,
                artifactId = comment.artifactId,
                text = comment.text,
                comment = comment
            )
        }
    }
}
