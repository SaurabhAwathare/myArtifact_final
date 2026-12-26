package com.saurabh.artifact.data.local

import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

/**
 * Centrally managed database migrations for AppDatabase.
 * Each migration is documented with its business and technical purpose.
 *
 * Current baseline is established at Version 60.
 * Historical migrations (1-59) have been archived for the first production release.
 */
object DatabaseMigrations {

    /**
     * Migration 60 -> 61: User-Anchored Draft Ownership.
     * Adds 'userId' column to 'artifact_drafts' to isolate local data between accounts.
     * Includes a composite index on (userId, updatedAt) for optimized feed performance.
     */
    val MIGRATION_60_61 = object : Migration(60, 61) {
        override fun migrate(db: SupportSQLiteDatabase) {
            // 1. Add non-nullable userId column with legacy default
            db.execSQL("ALTER TABLE artifact_drafts ADD COLUMN userId TEXT NOT NULL DEFAULT 'LEGACY_UNKNOWN'")
            
            // 2. Create composite index for ownership isolation performance
            db.execSQL("CREATE INDEX IF NOT EXISTS index_artifact_drafts_userId_updatedAt ON artifact_drafts (userId, updatedAt)")
        }
    }

    /**
     * Migration 61 -> 62: Encryption Metadata for Cached Artifacts.
     * Adds 'isEncrypted' column to 'artifacts' table to prevent data loss 
     * when playing encrypted remote artifacts from local cache.
     */
    val MIGRATION_61_62 = object : Migration(61, 62) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL("ALTER TABLE artifacts ADD COLUMN isEncrypted INTEGER NOT NULL DEFAULT 0")
        }
    }

    /**
     * Migration 62 -> 63: Upload Session Invalidation.
     * Adds 'uploadFormatVersion' to 'artifact_drafts' to track the content format
     * associated with a resumable upload session (Encrypted vs Decrypted).
     */
    val MIGRATION_62_63 = object : Migration(62, 63) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL("ALTER TABLE artifact_drafts ADD COLUMN uploadFormatVersion INTEGER NOT NULL DEFAULT 1")
        }
    }

    /**
     * Migration 63 -> 64: Prompt Depth and Consumption Tracking.
     * Adds 'depthLevel' and 'isConsumed' to 'prompts' table.
     * Preserves existing history by marking prompts with usageCount > 0 as consumed.
     */
    val MIGRATION_63_64 = object : Migration(63, 64) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL("ALTER TABLE prompts ADD COLUMN depthLevel INTEGER NOT NULL DEFAULT 1")
            db.execSQL("ALTER TABLE prompts ADD COLUMN isConsumed INTEGER NOT NULL DEFAULT 0")
            db.execSQL("UPDATE prompts SET isConsumed = 1 WHERE usageCount > 0")
        }
    }
    
    /**
     * Migration 68 -> 69: Hard Account Isolation for Engagement and Moderation.
     * Scopes 'artifact_engagement' and 'ignored_users' by current authenticated user.
     * Legacy global records are discarded to prevent cross-account contamination.
     */
    val MIGRATION_68_69 = object : Migration(68, 69) {
        override fun migrate(db: SupportSQLiteDatabase) {
            // R011: artifact_engagement - Recreate with (userId, artifactId) PK
            db.execSQL("DROP TABLE IF EXISTS `artifact_engagement` ")
            db.execSQL("""
                CREATE TABLE `artifact_engagement` (
                    `userId` TEXT NOT NULL, 
                    `artifactId` TEXT NOT NULL, 
                    `versionTag` TEXT NOT NULL, 
                    `durationMs` INTEGER NOT NULL, 
                    `audioChecksum` TEXT NOT NULL, 
                    `coverage` BLOB NOT NULL, 
                    `lastPositionMs` INTEGER NOT NULL, 
                    `furthestPositionMs` INTEGER NOT NULL, 
                    `hasReachedEnd` INTEGER NOT NULL, 
                    `lastUpdated` INTEGER NOT NULL, 
                    `syncState` TEXT NOT NULL, 
                    `lastSyncAttempt` INTEGER NOT NULL, 
                    `lastSyncSuccess` INTEGER NOT NULL, 
                    `syncRetryCount` INTEGER NOT NULL, 
                    `lastSyncError` TEXT, 
                    `isCommentUnlocked` INTEGER NOT NULL, 
                    `unlockTimestamp` INTEGER, 
                    `engagementState` TEXT NOT NULL, 
                    `unlockReason` TEXT, 
                    `remoteUpdatedAt` INTEGER, 
                    `reviewTrackingVersion` INTEGER NOT NULL, 
                    `segmentSizeMs` INTEGER NOT NULL, 
                    PRIMARY KEY(`userId`, `artifactId`)
                )
            """)

            // R021: ignored_users - Recreate with (ownerUserId, userId) PK
            db.execSQL("DROP TABLE IF EXISTS `ignored_users` ")
            db.execSQL("""
                CREATE TABLE `ignored_users` (
                    `ownerUserId` TEXT NOT NULL, 
                    `userId` TEXT NOT NULL, 
                    `createdAt` INTEGER NOT NULL, 
                    PRIMARY KEY(`ownerUserId`, `userId`)
                )
            """)
        }
    }

    /**
     * Migration 69 -> 70: Schema Repair for Moderation Tables.
     * Idempotently restores 'reported_artifacts' and 'ignored_users' tables and
     * the required 'index_reported_artifacts_artifactId' index if missing.
     * Preserves all existing populated tables including 'artifact_drafts'.
     */
    val MIGRATION_69_70 = object : Migration(69, 70) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `reported_artifacts` (
                    `userId` TEXT NOT NULL, 
                    `artifactId` TEXT NOT NULL, 
                    `reportedAt` INTEGER NOT NULL, 
                    PRIMARY KEY(`userId`, `artifactId`)
                )
                """.trimIndent()
            )

            db.execSQL(
                """
                CREATE INDEX IF NOT EXISTS `index_reported_artifacts_artifactId` 
                ON `reported_artifacts` (`artifactId`)
                """.trimIndent()
            )

            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `ignored_users` (
                    `ownerUserId` TEXT NOT NULL, 
                    `userId` TEXT NOT NULL, 
                    `createdAt` INTEGER NOT NULL, 
                    PRIMARY KEY(`ownerUserId`, `userId`)
                )
                """.trimIndent()
            )
        }
    }

    /**
     * Migration 73 -> 74: Adaptive Question Bank Progression Cache.
     * Adds 'cachedProgressionCount' column to 'current_user_profile' table to maintain
     * monotonic local high-water mark for question bank progression offline.
     */
    val MIGRATION_73_74 = object : Migration(73, 74) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL("ALTER TABLE current_user_profile ADD COLUMN cachedProgressionCount INTEGER NOT NULL DEFAULT 0")
        }
    }

    /**
     * Migration 74 -> 75: Artifact Prompt System Phase 1.
     * Creates 'user_consumed_prompts' table to record account-scoped prompt consumption.
     * Adds 'batchNumber', 'sectionIndex', and 'sectionTitle' to 'prompts' table.
     * Adds 'promptId' to 'artifact_drafts' table.
     */
    val MIGRATION_74_75 = object : Migration(74, 75) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `user_consumed_prompts` (
                    `userId` TEXT NOT NULL,
                    `promptId` TEXT NOT NULL,
                    `consumedAt` INTEGER NOT NULL,
                    `syncState` TEXT NOT NULL,
                    `lastSyncAttempt` INTEGER NOT NULL,
                    `lastSyncSuccess` INTEGER NOT NULL,
                    PRIMARY KEY(`userId`, `promptId`)
                )
                """.trimIndent()
            )

            db.execSQL(
                """
                CREATE INDEX IF NOT EXISTS `index_user_consumed_prompts_userId` 
                ON `user_consumed_prompts` (`userId`)
                """.trimIndent()
            )

            db.execSQL(
                """
                CREATE INDEX IF NOT EXISTS `index_user_consumed_prompts_userId_syncState` 
                ON `user_consumed_prompts` (`userId`, `syncState`)
                """.trimIndent()
            )

            db.execSQL("ALTER TABLE prompts ADD COLUMN batchNumber INTEGER NOT NULL DEFAULT 1")
            db.execSQL("ALTER TABLE prompts ADD COLUMN sectionIndex INTEGER NOT NULL DEFAULT 1")
            db.execSQL("ALTER TABLE prompts ADD COLUMN sectionTitle TEXT NOT NULL DEFAULT ''")

            db.execSQL("ALTER TABLE artifact_drafts ADD COLUMN promptId TEXT DEFAULT NULL")
        }
    }

    /**
     * Migration 75 -> 76: DLQ Recovery Concurrency Protection.
     * Creates a UNIQUE index on 'correlationId' in 'pending_interactions' table to prevent
     * concurrent recovery operations from creating duplicate pending interactions.
     * Backfills any missing/blank correlationIds on pre-existing records with random UUIDs.
     */
    val MIGRATION_75_76 = object : Migration(75, 76) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL(
                """
                UPDATE pending_interactions 
                SET correlationId = (hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))
                WHERE correlationId IS NULL OR correlationId = ''
                """.trimIndent()
            )

            db.execSQL(
                """
                CREATE UNIQUE INDEX IF NOT EXISTS `index_pending_interactions_correlationId` 
                ON `pending_interactions` (`correlationId`)
                """.trimIndent()
            )
        }
    }

    /**
     * Migration 76 -> 77: Composite Unique Correlation ID Index for DLQ Recovery.
     * Replaces the single-column 'correlationId' unique index with a composite unique index
     * on (userId, correlationId) in 'pending_interactions' to allow different UIDs to have
     * distinct pending records while ensuring unique correlation IDs per UID.
     */
    val MIGRATION_76_77 = object : Migration(76, 77) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL("DROP INDEX IF EXISTS `index_pending_interactions_correlationId`")
            db.execSQL(
                """
                CREATE UNIQUE INDEX IF NOT EXISTS `index_pending_interactions_userId_correlationId` 
                ON `pending_interactions` (`userId`, `correlationId`)
                """.trimIndent()
            )
        }
    }

    /**
     * Migration 77 -> 78: Composite Index on (userId, artifactId, interactionType).
     * Adds index_pending_interactions_userId_artifactId_interactionType to optimize
     * lookup and atomic replacement of pending interactions by user, artifact and type.
     */
    val MIGRATION_77_78 = object : Migration(77, 78) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL(
                """
                CREATE INDEX IF NOT EXISTS `index_pending_interactions_userId_artifactId_interactionType` 
                ON `pending_interactions` (`userId`, `artifactId`, `interactionType`)
                """.trimIndent()
            )
        }
    }

    /**
     * Migration 78 -> 79: Add OCC expectedBaseGeneration persistence to pending_interactions.
     * Adds 'expectedBaseGeneration' (INTEGER NOT NULL DEFAULT 0) column to 'pending_interactions' table
     * for SMGA optimistic concurrency control tracking.
     * Invalidates legacy pending FOLLOW interactions that lack an authoritative generation to prevent
     * legacy un-fenced operations from submitting fabricated OCC generations.
     * All non-relationship pending interactions and unrelated tables are preserved.
     */
    val MIGRATION_78_79 = object : Migration(78, 79) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL("ALTER TABLE pending_interactions ADD COLUMN expectedBaseGeneration INTEGER NOT NULL DEFAULT 0")
            db.execSQL("DELETE FROM pending_interactions WHERE interactionType = 'FOLLOW'")
        }
    }

    /**
     * Migration 79 -> 80: Durable Notification Presentation Deduplication.
     * Creates 'displayed_notifications' table with primary key 'notificationId'
     * and timestamp 'createdAt' for process-death safe FCM deduplication.
     */
    val MIGRATION_79_80 = object : Migration(79, 80) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `displayed_notifications` (
                    `notificationId` TEXT NOT NULL,
                    `createdAt` INTEGER NOT NULL,
                    PRIMARY KEY(`notificationId`)
                )
                """.trimIndent()
            )
        }
    }

    /**
     * Migration 80 -> 81: Avatar Creator persistence.
     * Adds nullable 'avatarConfigJson' TEXT column to 'current_user_profile' table.
     * Existing records receive NULL, preserving all existing profile progression counters and sigil data.
     */
    val MIGRATION_80_81 = object : Migration(80, 81) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL("ALTER TABLE `current_user_profile` ADD COLUMN `avatarConfigJson` TEXT DEFAULT NULL")
        }
    }

    /**
     * Migration 81 -> 82: Durable Qualified Play Session Event Capture.
     * Creates 'pending_qualified_plays' table with primary key 'playId',
     * capturing qualified listening sessions at the 10,000 ms threshold.
     */
    val MIGRATION_81_82 = object : Migration(81, 82) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `pending_qualified_plays` (
                    `playId` TEXT NOT NULL,
                    `userId` TEXT NOT NULL,
                    `artifactId` TEXT NOT NULL,
                    `sessionIdentity` TEXT NOT NULL,
                    `playbackDurationMs` INTEGER NOT NULL,
                    `clientOccurredAt` INTEGER NOT NULL,
                    `createdAt` INTEGER NOT NULL,
                    `syncStatus` TEXT NOT NULL,
                    `retryCount` INTEGER NOT NULL,
                    `lastError` TEXT,
                    PRIMARY KEY(`playId`)
                )
                """.trimIndent()
            )
            db.execSQL("CREATE INDEX IF NOT EXISTS `index_pending_qualified_plays_userId` ON `pending_qualified_plays` (`userId`)")
            db.execSQL("CREATE INDEX IF NOT EXISTS `index_pending_qualified_plays_artifactId` ON `pending_qualified_plays` (`artifactId`)")
            db.execSQL("CREATE INDEX IF NOT EXISTS `index_pending_qualified_plays_syncStatus` ON `pending_qualified_plays` (`syncStatus`)")
        }
    }

    /**
     * Migration 82 -> 83: Qualified Play Count Persistence in Artifacts Cache.
     * Adds 'qualifiedPlayCount' column to 'artifacts' table with default 0 so
     * authoritative Firestore qualifiedPlayCount survives Room caching and feed pagination.
     */
    val MIGRATION_82_83 = object : Migration(82, 83) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL("ALTER TABLE artifacts ADD COLUMN qualifiedPlayCount INTEGER NOT NULL DEFAULT 0")
        }
    }

    /**
     * Migration 83 -> 84: Saved Listener Count Persistence in Artifacts Cache.
     * Adds 'savedCount' column to 'artifacts' table with default 0 so
     * authoritative Firestore savedCount survives Room caching and feed pagination.
     * Preserves all existing artifact rows, indexes, and constraints.
     */
    val MIGRATION_83_84 = object : Migration(83, 84) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL("ALTER TABLE artifacts ADD COLUMN savedCount INTEGER NOT NULL DEFAULT 0")
        }
    }

    /**
     * Migration 84 -> 85: Account-scoped Local Artifact Suppression Persistence.
     * Creates 'suppressed_artifacts' table with composite primary key (userId, artifactId)
     * and 'suppressedAt' timestamp for durable "Not for me" local feed suppression.
     */
    val MIGRATION_84_85 = object : Migration(84, 85) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `suppressed_artifacts` (
                    `userId` TEXT NOT NULL,
                    `artifactId` TEXT NOT NULL,
                    `suppressedAt` INTEGER NOT NULL,
                    PRIMARY KEY(`userId`, `artifactId`)
                )
                """.trimIndent()
            )
            db.execSQL("CREATE INDEX IF NOT EXISTS `index_suppressed_artifacts_userId` ON `suppressed_artifacts` (`userId`)")
            db.execSQL("CREATE INDEX IF NOT EXISTS `index_suppressed_artifacts_artifactId` ON `suppressed_artifacts` (`artifactId`)")
        }
    }

    /**
     * Migration 85 -> 86: Public Profile Bio Persistence in Local User Cache.
     * Adds 'bio' TEXT column with NOT NULL DEFAULT '' to 'current_user_profile' table
     * so owner and cached public profile bios survive offline/cache reconstruction while
     * existing legacy profile rows receive an empty string default.
     */
    val MIGRATION_85_86 = object : Migration(85, 86) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL("ALTER TABLE `current_user_profile` ADD COLUMN `bio` TEXT NOT NULL DEFAULT ''")
        }
    }

    /**
     * Migration 86 -> 87: Redaction Transcript Backup Persistence.
     * Adds 'unredactedTranscriptJson' TEXT column to 'artifact_drafts' table
     * so original unredacted transcript survives mute operations and restores
     * complete transcript text and word tokens upon Undo Changes.
     */
    val MIGRATION_86_87 = object : Migration(86, 87) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL("ALTER TABLE `artifact_drafts` ADD COLUMN `unredactedTranscriptJson` TEXT DEFAULT NULL")
        }
    }

    /**
     * Migration 87 -> 88: Automatic Chapters Persistence.
     * Adds 'chapters' TEXT column (default '[]') to 'artifact_drafts' table.
     */
    val MIGRATION_87_88 = object : Migration(87, 88) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL("ALTER TABLE `artifact_drafts` ADD COLUMN `chapters` TEXT NOT NULL DEFAULT '[]'")
        }
    }

    /**
     * Migration 89 -> 90: Profile Bio Removal.
     * Safely recreates 'current_user_profile' table without the obsolete 'bio' column.
     * Preserves all user profile identity records, progression counters, sigil configurations,
     * and avatar data during migration.
     */
    val MIGRATION_89_90 = object : Migration(89, 90) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `_current_user_profile_new` (
                    `id` TEXT NOT NULL,
                    `anonymousId` TEXT NOT NULL,
                    `anonymousName` TEXT NOT NULL,
                    `anonymousSigil` TEXT NOT NULL,
                    `sigilSeed` TEXT NOT NULL,
                    `sigilColor` TEXT NOT NULL,
                    `sigilConfigJson` TEXT NOT NULL,
                    `cachedProgressionCount` INTEGER NOT NULL,
                    `lastUpdated` INTEGER NOT NULL,
                    `avatarConfigJson` TEXT,
                    PRIMARY KEY(`id`)
                )
                """.trimIndent()
            )
            db.execSQL(
                """
                INSERT INTO `_current_user_profile_new` (
                    `id`, `anonymousId`, `anonymousName`, `anonymousSigil`, `sigilSeed`,
                    `sigilColor`, `sigilConfigJson`, `cachedProgressionCount`, `lastUpdated`, `avatarConfigJson`
                )
                SELECT `id`, `anonymousId`, `anonymousName`, `anonymousSigil`, `sigilSeed`,
                       `sigilColor`, `sigilConfigJson`, `cachedProgressionCount`, `lastUpdated`, `avatarConfigJson`
                FROM `current_user_profile`
                """.trimIndent()
            )
            db.execSQL("DROP TABLE `current_user_profile`")
            db.execSQL("ALTER TABLE `_current_user_profile_new` RENAME TO `current_user_profile`")
        }
    }

    /**
     * Migration 90 -> 91: Published Artifact Chapter Persistence.
     * Adds 'chapters' TEXT column (default '[]') to 'artifacts' table.
     */
    val MIGRATION_90_91 = object : Migration(90, 91) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL("ALTER TABLE `artifacts` ADD COLUMN `chapters` TEXT NOT NULL DEFAULT '[]'")
        }
    }

    val ALL_MIGRATIONS = arrayOf(
        MIGRATION_60_61,
        MIGRATION_61_62,
        MIGRATION_62_63,
        MIGRATION_63_64,
        MIGRATION_68_69,
        MIGRATION_69_70,
        MIGRATION_73_74,
        MIGRATION_74_75,
        MIGRATION_75_76,
        MIGRATION_76_77,
        MIGRATION_77_78,
        MIGRATION_78_79,
        MIGRATION_79_80,
        MIGRATION_80_81,
        MIGRATION_81_82,
        MIGRATION_82_83,
        MIGRATION_83_84,
        MIGRATION_84_85,
        MIGRATION_85_86,
        MIGRATION_86_87,
        MIGRATION_87_88,
        MIGRATION_89_90,
        MIGRATION_90_91
    )
}
