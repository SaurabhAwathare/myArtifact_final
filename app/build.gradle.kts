import java.util.Properties
import org.gradle.api.tasks.testing.TestDescriptor
import org.gradle.api.tasks.testing.TestResult
import org.gradle.api.tasks.testing.TestListener

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.google.devtools.ksp)
    alias(libs.plugins.hilt)
    alias(libs.plugins.kotlin.serialization)

    alias(libs.plugins.google.services)
    alias(libs.plugins.firebase.perf)
    alias(libs.plugins.firebase.crashlytics)
    alias(libs.plugins.androidx.baselineprofile)
}

configure<com.android.build.api.dsl.ApplicationExtension> {
    namespace = "com.saurabh.artifact"
    compileSdk = 36

    val keystorePropertiesFile = rootProject.file("keystore.properties")
    val keystoreProperties = Properties()
    if (keystorePropertiesFile.exists()) {
        keystorePropertiesFile.inputStream().use { stream ->
            keystoreProperties.load(stream)
        }
    }

    val localPropertiesFile = rootProject.file("local.properties")
    val localProperties = Properties()
    if (localPropertiesFile.exists()) {
        localPropertiesFile.inputStream().use { stream ->
            localProperties.load(stream)
        }
    }

    fun getProp(name: String, envName: String): String? {
        return System.getenv(envName) ?: keystoreProperties.getProperty(name)
    }

    fun getSecretProp(name: String, envName: String): String? {
        return System.getenv(envName)
            ?: localProperties.getProperty(name)
            ?: keystoreProperties.getProperty(name)
    }

    val storeFilePath = getProp("storeFile", "ARTIFACT_RELEASE_STORE_FILE")
    val storePasswordValue = getProp("storePassword", "ARTIFACT_RELEASE_STORE_PASSWORD")
    val keyAliasValue = getProp("keyAlias", "ARTIFACT_RELEASE_KEY_ALIAS")
    val keyPasswordValue = getProp("keyPassword", "ARTIFACT_RELEASE_KEY_PASSWORD")
    val appCheckDebugSecret = getSecretProp("APP_CHECK_DEBUG_SECRET", "APP_CHECK_DEBUG_SECRET")
        ?.takeIf { it.isNotBlank() }
        ?: ""

    val storeFileObj = storeFilePath?.let {
        if (it.startsWith("/") || it.contains(":\\")) file(it) else rootProject.file(it)
    }
    val isSigningConfigured = (storeFileObj?.exists() == true) &&
            (storePasswordValue != null) &&
            (keyAliasValue != null) &&
            (keyPasswordValue != null)

    if (!isSigningConfigured) {
        logger.lifecycle(
            "WARNING: Release signing is not configured. " +
                    "Unsigned release artifacts may be generated and cannot be published to Google Play. " +
                    "Configure keystore.properties or the ARTIFACT_RELEASE_* environment variables to enable release signing.",
        )
    }

    defaultConfig {
        applicationId = "com.saurabh.artifact"
        minSdk = 24
        targetSdk = 36
        versionCode = 20
        versionName = "2.0.2"

        testInstrumentationRunner = "com.saurabh.artifact.HiltTestRunner"
    }

    signingConfigs {
        create("release") {
            if (isSigningConfigured) {
                storeFile = storeFileObj
                storePassword = storePasswordValue
                keyAlias = keyAliasValue
                keyPassword = keyPasswordValue
            }
        }
    }

    flavorDimensions += "environment"

    productFlavors {
        create("prod") {
            dimension = "environment"
            buildConfigField("String", "FIREBASE_ENV", "\"PROD\"")
            buildConfigField("String", "FIREBASE_PROJECT_ID", "\"myartifact-555e3\"")
            manifestPlaceholders["deepLinkHost"] = "myartifact-555e3.web.app"
            manifestPlaceholders["deepLinkSecondaryHost"] = "myartifact-555e3.firebaseapp.com"
        }
        create("staging") {
            dimension = "environment"
            applicationIdSuffix = ".staging"
            buildConfigField("String", "FIREBASE_ENV", "\"STAGING\"")
            buildConfigField("String", "FIREBASE_PROJECT_ID", "\"myartifact-staging\"")
            manifestPlaceholders["deepLinkHost"] = "myartifact-staging.web.app"
            manifestPlaceholders["deepLinkSecondaryHost"] = "myartifact-staging.firebaseapp.com"
            manifestPlaceholders["appLabel"] = "@string/app_name_staging"
        }
    }

    buildTypes {
        debug {
            isDebuggable = true
            applicationIdSuffix = ".debug"
            manifestPlaceholders["appLabel"] = "@string/app_name_debug"
            buildConfigField("String", "APP_CHECK_DEBUG_SECRET", "\"$appCheckDebugSecret\"")
        }
        release {
            signingConfig = signingConfigs.getByName("release")
            manifestPlaceholders["appLabel"] = "@string/app_name"
            buildConfigField("String", "APP_CHECK_DEBUG_SECRET", "\"\"")
            isMinifyEnabled = true
            isShrinkResources = true
            ndk {
                debugSymbolLevel = "FULL"
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_21
        targetCompatibility = JavaVersion.VERSION_21
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    sourceSets {
        getByName("androidTest").assets.srcDirs("$projectDir/schemas")
    }

    lint {
        warningsAsErrors = true
        abortOnError = false
        checkReleaseBuilds = true
        disable += "NewerVersionAvailable"
        disable += "GradleDependency"
    }

    testOptions {
        unitTests.isIncludeAndroidResources = true
    }
}

baselineProfile {
    filter {
        include("com.saurabh.artifact.**")
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
    }
}

ksp {
    arg("room.schemaLocation", "$projectDir/schemas")
}

dependencies {
    // Core Android
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.startup)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.core.splashscreen)

    // Compose
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.material.icons.core)
    implementation(libs.androidx.compose.material.icons.extended)

    // Material Components
    implementation(libs.material)

    // Navigation
    implementation(libs.androidx.navigation.compose)

    // Lifecycle
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)

    // Coroutines
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.coroutines.core)
    implementation(libs.kotlinx.coroutines.guava)

    // Image loading
    implementation(libs.coil.compose)

    // Permissions
    implementation(libs.accompanist.permissions)

    // Hilt
    implementation(libs.hilt.android)
    ksp(libs.hilt.compiler)
    implementation(libs.androidx.hilt.navigation.compose)

    // Firebase
    implementation(platform(libs.firebase.bom))
    implementation(libs.firebase.auth)
    implementation(libs.firebase.firestore)
    implementation(libs.firebase.storage)
    implementation(libs.firebase.functions)
    implementation(libs.firebase.messaging)
    implementation(libs.firebase.analytics)
    implementation(libs.firebase.appcheck.playintegrity)
    implementation(libs.firebase.appcheck.debug)
    implementation(libs.firebase.crashlytics)
    implementation(libs.firebase.perf)
    implementation(libs.firebase.ai)

    // Credential Manager
    implementation(libs.androidx.credentials)
    implementation(libs.androidx.credentials.play.services.auth)
    implementation(libs.googleid)
    implementation(libs.play.services.auth)
    implementation(libs.play.services.base)
    implementation(libs.play.services.auth.blockstore)

    // Media3
    implementation(libs.androidx.media3.exoplayer)
    implementation(libs.androidx.media3.ui)
    implementation(libs.androidx.media3.session)

    // Serialization
    implementation(libs.moshi.kotlin)
    ksp(libs.moshi.kotlin.codegen)
    implementation(libs.kotlinx.serialization.json)

    // DataStore
    implementation(libs.androidx.datastore.preferences)

    // Paging
    implementation(libs.androidx.paging.runtime)
    implementation(libs.androidx.paging.compose)
    testImplementation(libs.androidx.paging.testing)

    // Room
    implementation(libs.androidx.room.runtime)
    implementation(libs.androidx.room.ktx)
    implementation(libs.androidx.room.paging)
    ksp(libs.androidx.room.compiler)

    // AppSearch
    implementation(libs.androidx.appsearch)
    implementation(libs.androidx.appsearch.platform.storage)
    implementation(libs.androidx.appsearch.local.storage)
    ksp(libs.androidx.appsearch.compiler)

    // WorkManager
    implementation(libs.androidx.work.runtime.ktx)
    implementation(libs.androidx.hilt.work)
    ksp(libs.androidx.hilt.work.compiler)
    testImplementation(libs.androidx.work.testing)

    // Security
    implementation(libs.tink.android)
    implementation(libs.bip39)
    implementation(libs.sqlcipher)
    implementation(libs.mlkit.entity.extraction)
    implementation(libs.kotlinx.coroutines.play.services)

    // Testing
    implementation(libs.androidx.profileinstaller)
    testImplementation(libs.junit)
    testImplementation(libs.androidx.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.mockk)
    testImplementation(libs.robolectric)
    testImplementation(libs.androidx.test.core)
    testImplementation(libs.androidx.navigation.testing)
    testImplementation(libs.androidx.compose.ui.test.junit4)
    androidTestImplementation(platform(libs.androidx.compose.bom))
    androidTestImplementation(libs.androidx.junit)
    androidTestImplementation(libs.androidx.espresso.core)
    androidTestImplementation(libs.androidx.room.testing)
    androidTestImplementation(libs.androidx.compose.ui.test.junit4)
    androidTestImplementation(libs.hilt.android.testing)
    androidTestImplementation(libs.androidx.work.testing)
    kspAndroidTest(libs.hilt.compiler)

    debugImplementation(libs.androidx.compose.ui.tooling)
    debugImplementation(libs.androidx.compose.ui.test.manifest)
}

fun resolveGoogleServicesProjectId(flavor: String, buildType: String): String? {
    val candidates = listOf(
        file("src/$flavor/$buildType/google-services.json"),
        file("src/$buildType/$flavor/google-services.json"),
        file("src/$flavor/google-services.json"),
        file("src/$buildType/google-services.json"),
        file("google-services.json")
    )
    val jsonFile = candidates.firstOrNull { it.exists() } ?: return null
    val match = Regex("\"project_id\"\\s*:\\s*\"([^\"]+)\"").find(jsonFile.readText())
    return match?.groupValues?.get(1)
}

val validateEnvironmentSafetyTask = tasks.register("validateEnvironmentSafety") {
    group = "verification"
    description = "Enforces strict environment separation between Staging (myartifact-staging) and Production (myartifact-555e3)."

    doLast {
        val taskRequests = gradle.startParameter.taskNames.joinToString(" ")

        val isProdDebugRequested = taskRequests.contains("prodDebug", ignoreCase = true) ||
                (taskRequests.contains("assembleDebug") && !taskRequests.contains("staging", ignoreCase = true))

        if (isProdDebugRequested) {
            throw GradleException(
                "SECURITY VIOLATION: Development build variant 'prodDebug' connects to Production Firebase ('myartifact-555e3'). " +
                "All Android development, debugging, and testing MUST use 'stagingDebug' targeting 'myartifact-staging' to protect production data."
            )
        }

        val resolvedStagingProjectId = resolveGoogleServicesProjectId("staging", "debug")
        check(resolvedStagingProjectId == "myartifact-staging") {
            "ENVIRONMENT CONFIGURATION FAILURE: Resolved Firebase project ID for stagingDebug is '$resolvedStagingProjectId'. " +
            "Expected 'myartifact-staging' in app/src/staging/google-services.json."
        }
    }
}

tasks.named("preBuild").configure {
    dependsOn(validateEnvironmentSafetyTask)
}

tasks.configureEach {
    if (name.contains("Staging", ignoreCase = true) && name.contains("GoogleServices", ignoreCase = true)) {
        doFirst {
            val stagingConfigFile = file("src/staging/google-services.json")
            if (!stagingConfigFile.exists()) {
                throw GradleException(
                    "BUILD FAILED: Staging Firebase configuration is missing.\n" +
                    "Expected staging configuration file at: ${stagingConfigFile.absolutePath}\n" +
                    "Please create the staging Firebase project 'myartifact-staging' and place its google-services.json at app/src/staging/google-services.json."
                )
            }
        }
    }
}


