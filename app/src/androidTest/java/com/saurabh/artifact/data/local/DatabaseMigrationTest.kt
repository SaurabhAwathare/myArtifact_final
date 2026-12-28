package com.saurabh.artifact.data.local

import androidx.room.Room
import androidx.room.testing.MigrationTestHelper
import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.sqlite.db.SupportSQLiteOpenHelper
import androidx.sqlite.db.framework.FrameworkSQLiteOpenHelperFactory
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.IOException

@RunWith(AndroidJUnit4::class)
class DatabaseMigrationTest {
    private val TEST_DB = "migration-test"

    @get:Rule
    val helper: MigrationTestHelper = MigrationTestHelper(
        InstrumentationRegistry.getInstrumentation(),
        AppDatabase::class.java
    )

    private fun createStartingDatabase(name: String, version: Int, populate: (SupportSQLiteDatabase) -> Unit = {}) {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        context.deleteDatabase(name)
        val factory = FrameworkSQLiteOpenHelperFactory()
        val config = SupportSQLiteOpenHelper.Configuration.builder(context)
            .name(name)
            .callback(object : SupportSQLiteOpenHelper.Callback(version) {
                override fun onCreate(db: SupportSQLiteDatabase) {}
                override fun onUpgrade(db: SupportSQLiteDatabase, oldVersion: Int, newVersion: Int) {}
            })
            .build()
        val openHelper = factory.create(config)
        val db = openHelper.writableDatabase
        createBaseTablesForVersion(db, version)
        populate(db)
        db.version = version
        db.close()
    }

    private fun createBaseTablesForVersion(db: SupportSQLiteDatabase, version: Int) {
        val draftUserId = if (version >= 61) "`userId` TEXT NOT NULL DEFAULT 'LEGACY_UNKNOWN'," else ""
        val draftUploadFormatVersion = if (version >= 63) "`uploadFormatVersion` INTEGER NOT NULL DEFAULT 1," else ""
        val draftEmotions = if (version >= 72) "`emotions` TEXT NOT NULL DEFAULT '[]'," else ""
        val draftEpisodeNumber = if (version >= 73) "`episodeNumber` INTEGER," else ""
        val draftPromptId = if (version >= 75) "`promptId` TEXT DEFAULT NULL," else ""

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS `artifact_drafts` (
                `id` TEXT NOT NULL, 
                $draftUserId
                `localAudioPath` TEXT NOT NULL, 
                `rawPcmPath` TEXT, 
                `localTranscriptPath` TEXT, 
                `waveformPath` TEXT, 
                `title` TEXT, 
                `description` TEXT, 
                `emotion` TEXT, 
                $draftEmotions
                `isPublic` INTEGER NOT NULL, 
                `isListened` INTEGER NOT NULL, 
                `tags` TEXT NOT NULL, 
                `durationMs` INTEGER NOT NULL, 
                `createdAt` INTEGER NOT NULL, 
                `updatedAt` INTEGER NOT NULL, 
                `status` TEXT NOT NULL, 
                `lifecycle` TEXT NOT NULL, 
                `uploadedBytes` INTEGER NOT NULL, 
                `totalBytes` INTEGER NOT NULL, 
                `uploadSessionUri` TEXT, 
                `uploadAttemptCount` INTEGER NOT NULL, 
                `isEncrypted` INTEGER NOT NULL DEFAULT 0, 
                `encryptionIv` TEXT, 
                `checksum` TEXT, 
                `approvalToken` TEXT, 
                `deviceFingerprint` TEXT, 
                `publishApprovalTimestamp` INTEGER, 
                `reviewProgress` REAL NOT NULL,
                `deviceId` TEXT, 
                `transcriptionState` TEXT NOT NULL, 
                `remoteArtifactId` TEXT, 
                `emotionalTone` TEXT, 
                `primaryStyle` TEXT,
                `safetyAnalysis` TEXT, 
                `interruptionReason` TEXT, 
                `lastCheckpointTimestamp` INTEGER NOT NULL, 
                `durableBytes` INTEGER NOT NULL, 
                `isCorrupted` INTEGER NOT NULL, 
                `version` INTEGER NOT NULL DEFAULT 1, 
                $draftUploadFormatVersion
                `mimeType` TEXT NOT NULL, 
                `amplitudeData` TEXT NOT NULL, 
                `reactionVisibility` TEXT, 
                `uploadedAudioUrl` TEXT, 
                `frozenTranscriptJson` TEXT, 
                `frozenAudioPath` TEXT, 
                `transcriptSegmentsJson` TEXT, 
                `sensitiveEntitiesJson` TEXT, 
                `reviewCompleted` INTEGER NOT NULL,
                `titleCompleted` INTEGER NOT NULL,
                `emotionCompleted` INTEGER NOT NULL,
                `approvalCompleted` INTEGER NOT NULL,
                `lastRecoveryAttemptAt` INTEGER NOT NULL,
                `isDismissed` INTEGER NOT NULL,
                `localCleanupStatus` TEXT,
                `cleanupRetryCount` INTEGER NOT NULL,
                $draftEpisodeNumber
                $draftPromptId
                `frozenMetadataJson` TEXT,
                `snapshotHash` TEXT,
                PRIMARY KEY(`id`)
            )
            """.trimIndent()
        )
        if (version >= 61) {
            db.execSQL("CREATE INDEX IF NOT EXISTS `index_artifact_drafts_userId_updatedAt` ON `artifact_drafts` (`userId`, `updatedAt`)")
        }

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS `upload_tasks` (
                `draftId` TEXT NOT NULL,
                `workerId` TEXT,
                `status` TEXT NOT NULL,
                `uploadedBytes` INTEGER NOT NULL,
                `totalBytes` INTEGER NOT NULL,
                `sessionUri` TEXT,
                `audioUrl` TEXT,
                `owner` TEXT,
                `lastUpdated` INTEGER NOT NULL,
                PRIMARY KEY(`draftId`),
                FOREIGN KEY(`draftId`) REFERENCES `artifact_drafts`(`id`) ON UPDATE NO ACTION ON DELETE CASCADE
            )
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS `index_upload_tasks_draftId` ON `upload_tasks` (`draftId`)")

        val artifactIsEncrypted = if (version >= 62) "`isEncrypted` INTEGER NOT NULL DEFAULT 0," else ""
        val artifactIdentityProp = if (version >= 71) "`identityPropagationVersion` INTEGER NOT NULL DEFAULT 0," else ""
        val artifactEmotions = if (version >= 72) "`emotions` TEXT NOT NULL DEFAULT '[]'," else ""
        val artifactEpisodeNumber = if (version >= 73) "`episodeNumber` INTEGER," else ""
        val artifactQualifiedPlay = if (version >= 83) "`qualifiedPlayCount` INTEGER NOT NULL DEFAULT 0," else ""
        val artifactSavedCount = if (version >= 84) "`savedCount` INTEGER NOT NULL DEFAULT 0," else ""

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS `artifacts` (
                `id` TEXT NOT NULL, 
                `userId` TEXT NOT NULL, 
                `authorAnonymousId` TEXT NOT NULL, 
                `authorName` TEXT NOT NULL, 
                `authorSigil` TEXT NOT NULL, 
                `authorSigilSeed` TEXT NOT NULL, 
                `authorSigilColor` TEXT NOT NULL, 
                `authorSigilConfigJson` TEXT NOT NULL, 
                `audioUrl` TEXT NOT NULL, 
                `createdAt` INTEGER NOT NULL, 
                `durationMs` INTEGER NOT NULL, 
                `title` TEXT NOT NULL, 
                `description` TEXT NOT NULL, 
                `emotion` TEXT NOT NULL, 
                $artifactEmotions
                `primaryStyle` TEXT, 
                `emotionTag` TEXT NOT NULL, 
                `playCount` INTEGER NOT NULL, 
                $artifactQualifiedPlay
                `reactionCount` INTEGER NOT NULL, 
                `commentCount` INTEGER NOT NULL, 
                $artifactSavedCount
                `reportCount` INTEGER NOT NULL, 
                `safetyConcernCount` INTEGER NOT NULL, 
                `reporterIds` TEXT NOT NULL, 
                `amplitudeData` TEXT NOT NULL, 
                `transcriptUrl` TEXT, 
                `status` TEXT NOT NULL, 
                `recommendationState` TEXT NOT NULL DEFAULT 'ACTIVE', 
                `isDraft` INTEGER NOT NULL, 
                $artifactIsEncrypted
                `identityVersion` INTEGER NOT NULL, 
                $artifactIdentityProp
                $artifactEpisodeNumber
                `resonanceDepth` REAL NOT NULL DEFAULT 0.0, 
                `humanIntegrityFactor` REAL NOT NULL DEFAULT 1.0, 
                `lastUpdated` INTEGER NOT NULL,
                PRIMARY KEY(`id`)
            )
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS `index_artifacts_recommendationState_createdAt_id` ON `artifacts` (`recommendationState`, `createdAt`, `id`)")
        db.execSQL("CREATE INDEX IF NOT EXISTS `index_artifacts_emotion_createdAt_id` ON `artifacts` (`emotion`, `createdAt`, `id`)")

        val promptDepthLevel = if (version >= 64) "`depthLevel` INTEGER NOT NULL," else ""
        val promptIsConsumed = if (version >= 64) "`isConsumed` INTEGER NOT NULL," else ""
        val promptBatch = if (version >= 75) "`batchNumber` INTEGER NOT NULL," else ""
        val promptSectionIndex = if (version >= 75) "`sectionIndex` INTEGER NOT NULL," else ""
        val promptSectionTitle = if (version >= 75) "`sectionTitle` TEXT NOT NULL," else ""

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS `prompts` (
                `id` TEXT NOT NULL, 
                `question` TEXT NOT NULL, 
                `category` TEXT NOT NULL, 
                `tone` TEXT NOT NULL, 
                `mood` TEXT, 
                `isFavorite` INTEGER NOT NULL, 
                `usageCount` INTEGER NOT NULL, 
                `lastUsedTimestamp` INTEGER NOT NULL, 
                $promptDepthLevel
                $promptIsConsumed
                $promptBatch
                $promptSectionIndex
                $promptSectionTitle
                PRIMARY KEY(`id`)
            )
            """.trimIndent()
        )

        val profileCachedProgression = if (version >= 74) "`cachedProgressionCount` INTEGER NOT NULL," else ""
        val profileAvatarConfig = if (version >= 81) "`avatarConfigJson` TEXT," else ""

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS `current_user_profile` (
                `id` TEXT NOT NULL, 
                `anonymousId` TEXT NOT NULL, 
                `anonymousName` TEXT NOT NULL, 
                `anonymousSigil` TEXT NOT NULL, 
                `sigilSeed` TEXT NOT NULL, 
                `sigilColor` TEXT NOT NULL, 
                `sigilConfigJson` TEXT NOT NULL, 
                $profileCachedProgression
                `lastUpdated` INTEGER NOT NULL, 
                $profileAvatarConfig
                `followersCount` INTEGER NOT NULL,
                `followingCount` INTEGER NOT NULL,
                `artifactsCount` INTEGER NOT NULL,
                PRIMARY KEY(`id`)
            )
            """.trimIndent()
        )

        val pendingOccGen = if (version >= 79) "`expectedBaseGeneration` INTEGER NOT NULL," else ""

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS `pending_interactions` (
                `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, 
                `userId` TEXT NOT NULL, 
                `artifactId` TEXT NOT NULL, 
                `interactionType` TEXT NOT NULL, 
                `action` TEXT NOT NULL, 
                `metadata` TEXT, 
                $pendingOccGen
                `createdAt` INTEGER NOT NULL, 
                `correlationId` TEXT NOT NULL, 
                `workerId` TEXT, 
                `retryCount` INTEGER NOT NULL, 
                `lastError` TEXT
            )
            """.trimIndent()
        )

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS `dead_letter_interactions` (
                `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
                `userId` TEXT NOT NULL,
                `originalId` INTEGER NOT NULL,
                `artifactId` TEXT NOT NULL,
                `interactionType` TEXT NOT NULL,
                `action` TEXT NOT NULL,
                `metadata` TEXT,
                `createdAt` INTEGER NOT NULL,
                `correlationId` TEXT NOT NULL,
                `failedAt` INTEGER NOT NULL,
                `failureReason` TEXT,
                `failureType` TEXT NOT NULL,
                `retryCount` INTEGER NOT NULL
            )
            """.trimIndent()
        )

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS `artifact_engagement` (
                `userId` TEXT NOT NULL,
                `artifactId` TEXT NOT NULL,
                `engagementState` TEXT NOT NULL,
                `audioChecksum` TEXT NOT NULL,
                `versionTag` TEXT NOT NULL,
                `reviewTrackingVersion` INTEGER NOT NULL,
                `coverage` BLOB NOT NULL,
                `durationMs` INTEGER NOT NULL,
                `segmentSizeMs` INTEGER NOT NULL,
                `lastPositionMs` INTEGER NOT NULL,
                `furthestPositionMs` INTEGER NOT NULL,
                `hasReachedEnd` INTEGER NOT NULL,
                `isCommentUnlocked` INTEGER NOT NULL,
                `unlockTimestamp` INTEGER,
                `unlockReason` TEXT,
                `syncState` TEXT NOT NULL,
                `lastSyncAttempt` INTEGER NOT NULL,
                `lastSyncSuccess` INTEGER NOT NULL,
                `syncRetryCount` INTEGER NOT NULL,
                `lastSyncError` TEXT,
                `remoteUpdatedAt` INTEGER,
                `lastUpdated` INTEGER NOT NULL,
                PRIMARY KEY(`userId`, `artifactId`)
            )
            """.trimIndent()
        )

        if (version >= 68) {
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
            db.execSQL("CREATE INDEX IF NOT EXISTS `index_reported_artifacts_artifactId` ON `reported_artifacts` (`artifactId`)")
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

        if (version >= 75) {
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
            db.execSQL("CREATE INDEX IF NOT EXISTS `index_user_consumed_prompts_userId` ON `user_consumed_prompts` (`userId`)")
            db.execSQL("CREATE INDEX IF NOT EXISTS `index_user_consumed_prompts_userId_syncState` ON `user_consumed_prompts` (`userId`, `syncState`)")
        }

        if (version >= 80) {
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

        if (version >= 82) {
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

    @Test
    @Throws(IOException::class)
    fun migrateAll_60_to_84() {
        createStartingDatabase(TEST_DB, 60) { db ->
            db.execSQL(
                """
                INSERT INTO artifact_drafts (
                    id, localAudioPath, isPublic, isListened, tags, 
                    durationMs, createdAt, updatedAt, status, lifecycle, 
                    uploadedBytes, totalBytes, uploadAttemptCount, isEncrypted, 
                    reviewProgress, transcriptionState, lastCheckpointTimestamp, 
                    durableBytes, isCorrupted, version, mimeType, amplitudeData,
                    reviewCompleted, titleCompleted, emotionCompleted, approvalCompleted,
                    lastRecoveryAttemptAt, isDismissed, cleanupRetryCount
                ) VALUES (
                    'draft_60_84', '/path/60_84', 1, 0, '[]', 
                    0, 123456789, 123456789, 'LocalOnly', 'RECORDING', 
                    0, 0, 0, 0, 
                    0.0, 'IDLE', 123456789, 
                    0, 0, 1, 'audio/wav', '[]',
                    0, 0, 0, 0,
                    0, 0, 0
                )
                """.trimIndent()
            )
        }

        val db = helper.runMigrationsAndValidate(TEST_DB, 84, true, *DatabaseMigrations.ALL_MIGRATIONS)

        val draftCursor = db.query("SELECT * FROM artifact_drafts WHERE id = 'draft_60_84'")
        assert(draftCursor.moveToFirst())
        assertEquals("LEGACY_UNKNOWN", draftCursor.getString(draftCursor.getColumnIndexOrThrow("userId")))
        draftCursor.close()

        val roomDb = Room.databaseBuilder(
            InstrumentationRegistry.getInstrumentation().targetContext,
            AppDatabase::class.java,
            TEST_DB
        )
            .addMigrations(*DatabaseMigrations.ALL_MIGRATIONS)
            .allowMainThreadQueries()
            .build()

        try {
            runBlocking {
                val draft = roomDb.draftDao().getDraftById("draft_60_84", "LEGACY_UNKNOWN")
                assertNotNull(draft)
                assertEquals("LEGACY_UNKNOWN", draft?.userId)
            }
        } finally {
            roomDb.close()
        }
    }

    @Test
    @Throws(IOException::class)
    fun migrateAll_64_to_84() {
        createStartingDatabase(TEST_DB, 64) { db ->
            db.execSQL("INSERT INTO prompts (id, category, question, tone, isFavorite, usageCount, lastUsedTimestamp, depthLevel, isConsumed) VALUES ('p64', 'CALM', 'Text', 'Ctx', 0, 1, 100, 1, 1)")
        }

        val db = helper.runMigrationsAndValidate(TEST_DB, 84, true, *DatabaseMigrations.ALL_MIGRATIONS)

        val promptCursor = db.query("SELECT * FROM prompts WHERE id = 'p64'")
        assert(promptCursor.moveToFirst())
        assertEquals(1, promptCursor.getInt(promptCursor.getColumnIndexOrThrow("isConsumed")))
        promptCursor.close()
    }

    @Test
    @Throws(IOException::class)
    fun migrateAll_65_to_84() {
        createStartingDatabase(TEST_DB, 65)

        val db = helper.runMigrationsAndValidate(TEST_DB, 84, true, *DatabaseMigrations.ALL_MIGRATIONS)
        db.close()
    }

    @Test
    @Throws(IOException::class)
    fun migrateAll_66_to_84() {
        createStartingDatabase(TEST_DB, 66)

        val db = helper.runMigrationsAndValidate(TEST_DB, 84, true, *DatabaseMigrations.ALL_MIGRATIONS)
        db.close()
    }

    @Test
    @Throws(IOException::class)
    fun migrateAll_67_to_84() {
        createStartingDatabase(TEST_DB, 67)

        val db = helper.runMigrationsAndValidate(TEST_DB, 84, true, *DatabaseMigrations.ALL_MIGRATIONS)
        db.close()
    }

    @Test
    @Throws(IOException::class)
    fun migrateAll_70_to_84() {
        createStartingDatabase(TEST_DB, 70) { db ->
            db.execSQL("INSERT INTO reported_artifacts (userId, artifactId, reportedAt) VALUES ('u70', 'a70', 1000)")
        }

        val db = helper.runMigrationsAndValidate(TEST_DB, 84, true, *DatabaseMigrations.ALL_MIGRATIONS)

        val repCursor = db.query("SELECT * FROM reported_artifacts WHERE userId = 'u70'")
        assert(repCursor.moveToFirst())
        assertEquals("a70", repCursor.getString(repCursor.getColumnIndexOrThrow("artifactId")))
        repCursor.close()
    }

    @Test
    @Throws(IOException::class)
    fun migrateAll_71_to_84() {
        createStartingDatabase(TEST_DB, 71)

        val db = helper.runMigrationsAndValidate(TEST_DB, 84, true, *DatabaseMigrations.ALL_MIGRATIONS)
        db.close()
    }

    @Test
    @Throws(IOException::class)
    fun migrateAll_72_to_84() {
        createStartingDatabase(TEST_DB, 72)

        val db = helper.runMigrationsAndValidate(TEST_DB, 84, true, *DatabaseMigrations.ALL_MIGRATIONS)
        db.close()
    }

    @Test
    @Throws(IOException::class)
    fun migrateAll_73_to_84() {
        createStartingDatabase(TEST_DB, 73) { db ->
            db.execSQL("INSERT INTO current_user_profile (id, anonymousId, anonymousName, anonymousSigil, sigilSeed, sigilColor, sigilConfigJson, lastUpdated, followersCount, followingCount, artifactsCount) VALUES ('u73_84', 'anon73', 'Name', 'Sigil', 'Seed', 'Color', '{}', 1000, 0, 0, 0)")
        }

        val db = helper.runMigrationsAndValidate(TEST_DB, 84, true, *DatabaseMigrations.ALL_MIGRATIONS)

        val cursor = db.query("SELECT cachedProgressionCount FROM current_user_profile WHERE id = 'u73_84'")
        assert(cursor.moveToFirst())
        assertEquals(0, cursor.getInt(0))
        cursor.close()
    }
}
