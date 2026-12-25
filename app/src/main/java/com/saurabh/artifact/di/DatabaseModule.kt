package com.saurabh.artifact.di

import com.saurabh.artifact.data.local.AppDatabase
import com.saurabh.artifact.data.local.AppDatabaseHolder
import com.saurabh.artifact.data.local.ArtifactDao
import com.saurabh.artifact.data.local.DeadLetterInteractionDao
import com.saurabh.artifact.data.local.DecoratedArtifactDao
import com.saurabh.artifact.data.local.DecoratedDeadLetterInteractionDao
import com.saurabh.artifact.data.local.DecoratedDisplayedNotificationDao
import com.saurabh.artifact.data.local.DecoratedDraftDao
import com.saurabh.artifact.data.local.DecoratedEngagementDao
import com.saurabh.artifact.data.local.DecoratedIgnoredUserDao
import com.saurabh.artifact.data.local.DecoratedPendingInteractionDao
import com.saurabh.artifact.data.local.DecoratedPendingQualifiedPlayDao
import com.saurabh.artifact.data.local.DecoratedPersonalQuestionDao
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
import com.saurabh.artifact.data.local.PersonalQuestionDao
import com.saurabh.artifact.data.local.PromptDao
import com.saurabh.artifact.data.local.ReportedArtifactDao
import com.saurabh.artifact.data.local.SuppressedArtifactDao
import com.saurabh.artifact.data.local.UploadTaskDao
import com.saurabh.artifact.data.local.UserConsumedPromptDao
import com.saurabh.artifact.data.local.UserDao
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.security.DatabaseAccessCoordinator
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.components.SingletonComponent
import javax.inject.Singleton

@Module
@InstallIn(SingletonComponent::class)
object DatabaseModule {

    @Provides
    @Singleton
    fun provideDatabaseAccessCoordinator(
        diagnosticLogger: DiagnosticLogger
    ): DatabaseAccessCoordinator {
        return DatabaseAccessCoordinator(diagnosticLogger)
    }

    /**
     * Unscoped fallback provider retained solely for legacy instrumented tests that field-inject
     * [AppDatabase] directly. All production components inject [AppDatabaseHolder] or decorated DAOs.
     */
    @Provides
    fun provideAppDatabase(
        databaseHolder: AppDatabaseHolder
    ): AppDatabase {
        return databaseHolder.getOrCreateDatabaseForCleanup()
    }

    @Provides
    @Singleton
    fun provideDraftDao(
        databaseHolder: AppDatabaseHolder,
        coordinator: DatabaseAccessCoordinator
    ): DraftDao {
        return DecoratedDraftDao({ databaseHolder.getDatabase().draftDao() }, coordinator)
    }

    @Provides
    @Singleton
    fun providePromptDao(
        databaseHolder: AppDatabaseHolder,
        coordinator: DatabaseAccessCoordinator
    ): PromptDao {
        return DecoratedPromptDao({ databaseHolder.getDatabase().promptDao() }, coordinator)
    }

    @Provides
    @Singleton
    fun provideEngagementDao(
        databaseHolder: AppDatabaseHolder,
        coordinator: DatabaseAccessCoordinator
    ): EngagementDao {
        return DecoratedEngagementDao({ databaseHolder.getDatabase().engagementDao() }, coordinator)
    }

    @Provides
    @Singleton
    fun provideArtifactDao(
        databaseHolder: AppDatabaseHolder,
        coordinator: DatabaseAccessCoordinator
    ): ArtifactDao {
        return DecoratedArtifactDao({ databaseHolder.getDatabase().artifactDao() }, coordinator)
    }

    @Provides
    @Singleton
    fun provideUploadTaskDao(
        databaseHolder: AppDatabaseHolder,
        coordinator: DatabaseAccessCoordinator
    ): UploadTaskDao {
        return DecoratedUploadTaskDao({ databaseHolder.getDatabase().uploadTaskDao() }, coordinator)
    }

    @Provides
    @Singleton
    fun providePendingInteractionDao(
        databaseHolder: AppDatabaseHolder,
        coordinator: DatabaseAccessCoordinator
    ): PendingInteractionDao {
        return DecoratedPendingInteractionDao({ databaseHolder.getDatabase().pendingInteractionDao() }, coordinator)
    }

    @Provides
    @Singleton
    fun provideDeadLetterInteractionDao(
        databaseHolder: AppDatabaseHolder,
        coordinator: DatabaseAccessCoordinator
    ): DeadLetterInteractionDao {
        return DecoratedDeadLetterInteractionDao({ databaseHolder.getDatabase().deadLetterInteractionDao() }, coordinator)
    }

    @Provides
    @Singleton
    fun provideUserDao(
        databaseHolder: AppDatabaseHolder,
        coordinator: DatabaseAccessCoordinator
    ): UserDao {
        return DecoratedUserDao({ databaseHolder.getDatabase().userDao() }, coordinator)
    }

    @Provides
    @Singleton
    fun provideReportedArtifactDao(
        databaseHolder: AppDatabaseHolder,
        coordinator: DatabaseAccessCoordinator
    ): ReportedArtifactDao {
        return DecoratedReportedArtifactDao({ databaseHolder.getDatabase().reportedArtifactDao() }, coordinator)
    }

    @Provides
    @Singleton
    fun provideIgnoredUserDao(
        databaseHolder: AppDatabaseHolder,
        coordinator: DatabaseAccessCoordinator
    ): IgnoredUserDao {
        return DecoratedIgnoredUserDao({ databaseHolder.getDatabase().ignoredUserDao() }, coordinator)
    }

    @Provides
    @Singleton
    fun provideUserConsumedPromptDao(
        databaseHolder: AppDatabaseHolder,
        coordinator: DatabaseAccessCoordinator
    ): UserConsumedPromptDao {
        return DecoratedUserConsumedPromptDao({ databaseHolder.getDatabase().userConsumedPromptDao() }, coordinator)
    }

    @Provides
    @Singleton
    fun provideDisplayedNotificationDao(
        databaseHolder: AppDatabaseHolder,
        coordinator: DatabaseAccessCoordinator
    ): DisplayedNotificationDao {
        return DecoratedDisplayedNotificationDao({ databaseHolder.getDatabase().displayedNotificationDao() }, coordinator)
    }

    @Provides
    @Singleton
    fun providePendingQualifiedPlayDao(
        databaseHolder: AppDatabaseHolder,
        coordinator: DatabaseAccessCoordinator
    ): PendingQualifiedPlayDao {
        return DecoratedPendingQualifiedPlayDao({ databaseHolder.getDatabase().pendingQualifiedPlayDao() }, coordinator)
    }

    @Provides
    @Singleton
    fun provideSuppressedArtifactDao(
        databaseHolder: AppDatabaseHolder,
        coordinator: DatabaseAccessCoordinator
    ): SuppressedArtifactDao {
        return DecoratedSuppressedArtifactDao({ databaseHolder.getDatabase().suppressedArtifactDao() }, coordinator)
    }

    @Provides
    @Singleton
    fun providePersonalQuestionDao(
        databaseHolder: AppDatabaseHolder,
        coordinator: DatabaseAccessCoordinator
    ): PersonalQuestionDao {
        return DecoratedPersonalQuestionDao({ databaseHolder.getDatabase().personalQuestionDao() }, coordinator)
    }
}
