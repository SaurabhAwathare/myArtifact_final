package com.saurabh.artifact.di

import android.content.Context
import androidx.room.Room
import com.saurabh.artifact.data.local.AppDatabase
import com.saurabh.artifact.data.local.ArtifactDao
import com.saurabh.artifact.data.local.DatabaseMigrations
import com.saurabh.artifact.data.local.DeadLetterInteractionDao
import com.saurabh.artifact.data.local.DecoratedArtifactDao
import com.saurabh.artifact.data.local.DecoratedDeadLetterInteractionDao
import com.saurabh.artifact.data.local.DecoratedDisplayedNotificationDao
import com.saurabh.artifact.data.local.DecoratedDraftDao
import com.saurabh.artifact.data.local.DecoratedEngagementDao
import com.saurabh.artifact.data.local.DecoratedIgnoredUserDao
import com.saurabh.artifact.data.local.DecoratedPendingInteractionDao
import com.saurabh.artifact.data.local.DecoratedPendingQualifiedPlayDao
import com.saurabh.artifact.data.local.DecoratedPromptDao
import com.saurabh.artifact.data.local.DecoratedReportedArtifactDao
import com.saurabh.artifact.data.local.DecoratedSuppressedArtifactDao
import com.saurabh.artifact.data.local.DecoratedUploadTaskDao
import com.saurabh.artifact.data.local.DecoratedUserConsumedPromptDao
import com.saurabh.artifact.data.local.DecoratedUserDao
import com.saurabh.artifact.data.local.DisplayedNotificationDao
import com.saurabh.artifact.data.local.DraftDao
import com.saurabh.artifact.data.local.EngagementDao
import com.saurabh.artifact.data.local.IgnoredUserDao
import com.saurabh.artifact.data.local.PendingInteractionDao
import com.saurabh.artifact.data.local.PendingQualifiedPlayDao
import com.saurabh.artifact.data.local.PromptDao
import com.saurabh.artifact.data.local.ReportedArtifactDao
import com.saurabh.artifact.data.local.SuppressedArtifactDao
import com.saurabh.artifact.data.local.UploadTaskDao
import com.saurabh.artifact.data.local.UserConsumedPromptDao
import com.saurabh.artifact.data.local.UserDao
import com.saurabh.artifact.security.DatabaseAccessCoordinator
import com.saurabh.artifact.security.DatabaseEncryptionManager
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import javax.inject.Singleton

@Module
@InstallIn(SingletonComponent::class)
object DatabaseModule {

    @Provides
    @Singleton
    fun provideDatabaseAccessCoordinator(
        diagnosticLogger: com.saurabh.artifact.diagnostics.DiagnosticLogger
    ): DatabaseAccessCoordinator {
        return DatabaseAccessCoordinator(diagnosticLogger)
    }

    @Provides
    @Singleton
    fun provideAppDatabase(
        @ApplicationContext context: Context,
        encryptionManager: DatabaseEncryptionManager
    ): AppDatabase {
        return Room.databaseBuilder(
            context,
            AppDatabase::class.java,
            "artifact_db",
        ).openHelperFactory(encryptionManager.getEncryptionFactory())
            .addMigrations(*DatabaseMigrations.ALL_MIGRATIONS)
            .build()
    }

    // -------------------------------------------------------------------------
    // 1. DraftDao
    // -------------------------------------------------------------------------

    @Provides
    @Singleton
    @RawDao
    fun provideRawDraftDao(database: AppDatabase): DraftDao {
        return database.draftDao()
    }

    @Provides
    @Singleton
    fun provideDraftDao(
        @RawDao rawDao: DraftDao,
        coordinator: DatabaseAccessCoordinator
    ): DraftDao {
        return DecoratedDraftDao(rawDao, coordinator)
    }

    // -------------------------------------------------------------------------
    // 2. PromptDao
    // -------------------------------------------------------------------------

    @Provides
    @Singleton
    @RawDao
    fun provideRawPromptDao(database: AppDatabase): PromptDao {
        return database.promptDao()
    }

    @Provides
    @Singleton
    fun providePromptDao(
        @RawDao rawDao: PromptDao,
        coordinator: DatabaseAccessCoordinator
    ): PromptDao {
        return DecoratedPromptDao(rawDao, coordinator)
    }

    // -------------------------------------------------------------------------
    // 3. EngagementDao
    // -------------------------------------------------------------------------

    @Provides
    @Singleton
    @RawDao
    fun provideRawEngagementDao(database: AppDatabase): EngagementDao {
        return database.engagementDao()
    }

    @Provides
    @Singleton
    fun provideEngagementDao(
        @RawDao rawDao: EngagementDao,
        coordinator: DatabaseAccessCoordinator
    ): EngagementDao {
        return DecoratedEngagementDao(rawDao, coordinator)
    }

    // -------------------------------------------------------------------------
    // 4. ArtifactDao
    // -------------------------------------------------------------------------

    @Provides
    @Singleton
    @RawDao
    fun provideRawArtifactDao(database: AppDatabase): ArtifactDao {
        return database.artifactDao()
    }

    @Provides
    @Singleton
    fun provideArtifactDao(
        @RawDao rawDao: ArtifactDao,
        coordinator: DatabaseAccessCoordinator
    ): ArtifactDao {
        return DecoratedArtifactDao(rawDao, coordinator)
    }

    // -------------------------------------------------------------------------
    // 5. UploadTaskDao
    // -------------------------------------------------------------------------

    @Provides
    @Singleton
    @RawDao
    fun provideRawUploadTaskDao(database: AppDatabase): UploadTaskDao {
        return database.uploadTaskDao()
    }

    @Provides
    @Singleton
    fun provideUploadTaskDao(
        @RawDao rawDao: UploadTaskDao,
        coordinator: DatabaseAccessCoordinator
    ): UploadTaskDao {
        return DecoratedUploadTaskDao(rawDao, coordinator)
    }

    // -------------------------------------------------------------------------
    // 6. PendingInteractionDao
    // -------------------------------------------------------------------------

    @Provides
    @Singleton
    @RawDao
    fun provideRawPendingInteractionDao(database: AppDatabase): PendingInteractionDao {
        return database.pendingInteractionDao()
    }

    @Provides
    @Singleton
    fun providePendingInteractionDao(
        @RawDao rawDao: PendingInteractionDao,
        coordinator: DatabaseAccessCoordinator
    ): PendingInteractionDao {
        return DecoratedPendingInteractionDao(rawDao, coordinator)
    }

    // -------------------------------------------------------------------------
    // 7. DeadLetterInteractionDao
    // -------------------------------------------------------------------------

    @Provides
    @Singleton
    @RawDao
    fun provideRawDeadLetterInteractionDao(database: AppDatabase): DeadLetterInteractionDao {
        return database.deadLetterInteractionDao()
    }

    @Provides
    @Singleton
    fun provideDeadLetterInteractionDao(
        @RawDao rawDao: DeadLetterInteractionDao,
        coordinator: DatabaseAccessCoordinator
    ): DeadLetterInteractionDao {
        return DecoratedDeadLetterInteractionDao(rawDao, coordinator)
    }

    // -------------------------------------------------------------------------
    // 8. UserDao
    // -------------------------------------------------------------------------

    @Provides
    @Singleton
    @RawDao
    fun provideRawUserDao(database: AppDatabase): UserDao {
        return database.userDao()
    }

    @Provides
    @Singleton
    fun provideUserDao(
        @RawDao rawDao: UserDao,
        coordinator: DatabaseAccessCoordinator
    ): UserDao {
        return DecoratedUserDao(rawDao, coordinator)
    }

    // -------------------------------------------------------------------------
    // 9. ReportedArtifactDao
    // -------------------------------------------------------------------------

    @Provides
    @Singleton
    @RawDao
    fun provideRawReportedArtifactDao(database: AppDatabase): ReportedArtifactDao {
        return database.reportedArtifactDao()
    }

    @Provides
    @Singleton
    fun provideReportedArtifactDao(
        @RawDao rawDao: ReportedArtifactDao,
        coordinator: DatabaseAccessCoordinator
    ): ReportedArtifactDao {
        return DecoratedReportedArtifactDao(rawDao, coordinator)
    }

    // -------------------------------------------------------------------------
    // 10. IgnoredUserDao
    // -------------------------------------------------------------------------

    @Provides
    @Singleton
    @RawDao
    fun provideRawIgnoredUserDao(database: AppDatabase): IgnoredUserDao {
        return database.ignoredUserDao()
    }

    @Provides
    @Singleton
    fun provideIgnoredUserDao(
        @RawDao rawDao: IgnoredUserDao,
        coordinator: DatabaseAccessCoordinator
    ): IgnoredUserDao {
        return DecoratedIgnoredUserDao(rawDao, coordinator)
    }

    // -------------------------------------------------------------------------
    // 11. UserConsumedPromptDao
    // -------------------------------------------------------------------------

    @Provides
    @Singleton
    @RawDao
    fun provideRawUserConsumedPromptDao(database: AppDatabase): UserConsumedPromptDao {
        return database.userConsumedPromptDao()
    }

    @Provides
    @Singleton
    fun provideUserConsumedPromptDao(
        @RawDao rawDao: UserConsumedPromptDao,
        coordinator: DatabaseAccessCoordinator
    ): UserConsumedPromptDao {
        return DecoratedUserConsumedPromptDao(rawDao, coordinator)
    }

    // -------------------------------------------------------------------------
    // 12. DisplayedNotificationDao
    // -------------------------------------------------------------------------

    @Provides
    @Singleton
    @RawDao
    fun provideRawDisplayedNotificationDao(database: AppDatabase): DisplayedNotificationDao {
        return database.displayedNotificationDao()
    }

    @Provides
    @Singleton
    fun provideDisplayedNotificationDao(
        @RawDao rawDao: DisplayedNotificationDao,
        coordinator: DatabaseAccessCoordinator
    ): DisplayedNotificationDao {
        return DecoratedDisplayedNotificationDao(rawDao, coordinator)
    }

    // -------------------------------------------------------------------------
    // 13. PendingQualifiedPlayDao
    // -------------------------------------------------------------------------

    @Provides
    @Singleton
    @RawDao
    fun provideRawPendingQualifiedPlayDao(database: AppDatabase): PendingQualifiedPlayDao {
        return database.pendingQualifiedPlayDao()
    }

    @Provides
    @Singleton
    fun providePendingQualifiedPlayDao(
        @RawDao rawDao: PendingQualifiedPlayDao,
        coordinator: DatabaseAccessCoordinator
    ): PendingQualifiedPlayDao {
        return DecoratedPendingQualifiedPlayDao(rawDao, coordinator)
    }

    // -------------------------------------------------------------------------
    // 14. SuppressedArtifactDao
    // -------------------------------------------------------------------------

    @Provides
    @Singleton
    @RawDao
    fun provideRawSuppressedArtifactDao(database: AppDatabase): SuppressedArtifactDao {
        return database.suppressedArtifactDao()
    }

    @Provides
    @Singleton
    fun provideSuppressedArtifactDao(
        @RawDao rawDao: SuppressedArtifactDao,
        coordinator: DatabaseAccessCoordinator
    ): SuppressedArtifactDao {
        return DecoratedSuppressedArtifactDao(rawDao, coordinator)
    }
}
