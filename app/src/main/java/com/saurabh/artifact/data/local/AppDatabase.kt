package com.saurabh.artifact.data.local

import androidx.room.AutoMigration
import androidx.room.Database
import androidx.room.RoomDatabase
import androidx.room.TypeConverters

@Database(
    entities = [
        PromptEntity::class, 
        ArtifactEngagement::class, 
        ArtifactEntity::class,
        ArtifactDraftEntity::class,
        UploadTaskEntity::class,
        PendingInteractionEntity::class,
        UserLocalEntity::class,
        DeadLetterInteractionEntity::class,
        ReportedArtifactEntity::class,
        IgnoredUserEntity::class,
        UserConsumedPromptEntity::class,
        DisplayedNotificationEntity::class,
        PendingQualifiedPlayEntity::class,
        SuppressedArtifactEntity::class,
        PersonalQuestionEntity::class,
    ],
    version = 91,
    autoMigrations = [
        AutoMigration(from = 64, to = 65),
        AutoMigration(from = 65, to = 66),
        AutoMigration(from = 66, to = 67),
        AutoMigration(from = 67, to = 68),
        AutoMigration(from = 70, to = 71),
        AutoMigration(from = 71, to = 72),
        AutoMigration(from = 72, to = 73),
        AutoMigration(from = 86, to = 87),
        AutoMigration(from = 87, to = 88),
        AutoMigration(from = 88, to = 89),
        AutoMigration(from = 90, to = 91)
    ],
    exportSchema = true,
)
@TypeConverters(Converters::class)
abstract class AppDatabase : RoomDatabase() {
    abstract fun promptDao(): PromptDao
    abstract fun engagementDao(): EngagementDao
    abstract fun artifactDao(): ArtifactDao
    abstract fun draftDao(): DraftDao
    abstract fun uploadTaskDao(): UploadTaskDao
    abstract fun pendingInteractionDao(): PendingInteractionDao
    abstract fun deadLetterInteractionDao(): DeadLetterInteractionDao
    abstract fun userDao(): UserDao
    abstract fun reportedArtifactDao(): ReportedArtifactDao
    abstract fun ignoredUserDao(): IgnoredUserDao
    abstract fun userConsumedPromptDao(): UserConsumedPromptDao
    abstract fun displayedNotificationDao(): DisplayedNotificationDao
    abstract fun pendingQualifiedPlayDao(): PendingQualifiedPlayDao
    abstract fun suppressedArtifactDao(): SuppressedArtifactDao
    abstract fun personalQuestionDao(): PersonalQuestionDao

    /**
     * Clears transient session, feed, and cache tables during logout,
     * while explicitly preserving account-scoped offline interaction and local data tables:
     * [PendingQualifiedPlayEntity] (`pending_qualified_plays`),
     * [PendingInteractionEntity] (`pending_interactions`), [DeadLetterInteractionEntity] (`dead_letter_interactions`),
     * [ArtifactEngagement] (`artifact_engagement`), [ArtifactDraftEntity] (`artifact_drafts`),
     * and [UserConsumedPromptEntity] (`user_consumed_prompts`).
     */
    open fun clearSessionTables() {
        runInTransaction {
            val db = openHelper.writableDatabase
            db.execSQL("DELETE FROM prompts")
            db.execSQL("DELETE FROM artifacts")
            db.execSQL("DELETE FROM upload_tasks")
            db.execSQL("DELETE FROM current_user_profile")
            db.execSQL("DELETE FROM reported_artifacts")
            db.execSQL("DELETE FROM ignored_users")
            db.execSQL("DELETE FROM suppressed_artifacts")
        }
    }

    /**
     * Clears transient session tables AND account-scoped persistent tables during permanent
     * account deletion, leaving no preserved drafts or pending account data.
     *
     * When [targetUid] is valid (non-blank and not "UNKNOWN"), deletes on user-keyed tables are
     * scoped to that UID so cross-account cleanup never strips another active account's rows.
     */
    open fun clearAccountDeletionTables(targetUid: String? = null) {
        val scopedUid = targetUid?.takeIf { it.isNotBlank() && it != "UNKNOWN" }
        runInTransaction {
            val db = openHelper.writableDatabase
            db.execSQL("DELETE FROM prompts")
            db.execSQL("DELETE FROM artifacts")
            db.execSQL("DELETE FROM upload_tasks")
            db.execSQL("DELETE FROM current_user_profile")
            db.execSQL("DELETE FROM reported_artifacts")
            db.execSQL("DELETE FROM ignored_users")
            db.execSQL("DELETE FROM suppressed_artifacts")
            db.execSQL("DELETE FROM displayed_notifications")

            if (scopedUid != null) {
                db.execSQL("DELETE FROM artifact_drafts WHERE userId = ?", arrayOf(scopedUid))
                db.execSQL("DELETE FROM pending_interactions WHERE userId = ?", arrayOf(scopedUid))
                db.execSQL("DELETE FROM dead_letter_interactions WHERE userId = ?", arrayOf(scopedUid))
                db.execSQL("DELETE FROM artifact_engagement WHERE userId = ?", arrayOf(scopedUid))
                db.execSQL("DELETE FROM user_consumed_prompts WHERE userId = ?", arrayOf(scopedUid))
                db.execSQL("DELETE FROM pending_qualified_plays WHERE userId = ?", arrayOf(scopedUid))
                db.execSQL("DELETE FROM personal_questions WHERE userId = ?", arrayOf(scopedUid))
            } else {
                db.execSQL("DELETE FROM artifact_drafts")
                db.execSQL("DELETE FROM pending_interactions")
                db.execSQL("DELETE FROM dead_letter_interactions")
                db.execSQL("DELETE FROM artifact_engagement")
                db.execSQL("DELETE FROM user_consumed_prompts")
                db.execSQL("DELETE FROM pending_qualified_plays")
                db.execSQL("DELETE FROM personal_questions")
            }
        }
    }
}
