package com.saurabh.artifact.di

import com.saurabh.artifact.service.EntityExtractorWrapper
import com.saurabh.artifact.service.MlKitEntityExtractorWrapper
import dagger.Binds
import dagger.Module
import dagger.hilt.InstallIn
import dagger.hilt.components.SingletonComponent
import javax.inject.Singleton

@Module
@InstallIn(SingletonComponent::class)
@Suppress("unused")
abstract class ServiceModule {

    @Binds
    @Singleton
    @Suppress("unused")
    abstract fun bindEntityExtractorWrapper(
        mlKitEntityExtractorWrapper: MlKitEntityExtractorWrapper,
    ): EntityExtractorWrapper
}
