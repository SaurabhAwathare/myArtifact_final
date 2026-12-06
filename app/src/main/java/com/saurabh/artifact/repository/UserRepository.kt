package com.saurabh.artifact.repository

import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseAuthInvalidUserException
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.functions.FirebaseFunctions
import com.google.firebase.firestore.CollectionReference
import com.google.firebase.firestore.DocumentReference
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.Query
import com.google.firebase.firestore.FieldPath
import com.google.firebase.firestore.Source
import com.saurabh.artifact.data.local.UserSessionManager
import com.saurabh.artifact.domain.profile.BioValidator
import com.saurabh.artifact.model.avatar.AvatarConfiguration
import com.saurabh.artifact.model.avatar.DefaultAvatarAssetValidator
import kotlinx.coroutines.Job
import com.saurabh.artifact.model.AppError
import com.saurabh.artifact.model.User
import com.saurabh.artifact.model.SigilConfig
import com.saurabh.artifact.model.UserPrivateSettings
import com.saurabh.artifact.util.SecureString
import com.saurabh.artifact.util.UsernameGenerator
import com.saurabh.artifact.data.local.UserDao
import com.saurabh.artifact.data.local.UserLocalEntity
import android.content.Context
import com.google.firebase.auth.FirebaseUser
import com.saurabh.artifact.worker.IdentitySyncWorker
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import kotlinx.coroutines.flow.firstOrNull
import com.saurabh.artifact.diagnostics.LogKeys
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.serialization.decodeFromString
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import androidx.room.withTransaction
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeout
import dagger.Lazy
import javax.inject.Inject
import javax.inject.Singleton
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.SetOptions
import com.saurabh.artifact.data.local.DeadLetterInteractionDao
import com.saurabh.artifact.data.local.DeadLetterInteractionEntity
import com.saurabh.artifact.data.local.InteractionAction
import com.saurabh.artifact.data.local.InteractionType
import com.saurabh.artifact.data.local.PendingInteractionEntity
import com.saurabh.artifact.model.sigil.SigilPalette
import com.saurabh.artifact.model.sigil.SigilStyle
import com.saurabh.artifact.model.sigil.SigilVariant
import com.saurabh.artifact.worker.InteractionSyncWorker
import kotlinx.coroutines.delay
import kotlinx.serialization.json.Json
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

@Singleton
open class UserRepository @Inject constructor(
    @param:ApplicationContext private val context: Context,
    private val auth: FirebaseAuth,
    private val firestore: FirebaseFirestore,
    private val userDao: Lazy<UserDao>,
    private val identityProtectionPolicy: com.saurabh.artifact.domain.IdentityProtectionPolicy,
    private val registrationCoordinator: Lazy<com.saurabh.artifact.domain.auth.RegistrationCoordinator>,
    private val pendingInteractionDao: Lazy<com.saurabh.artifact.data.local.PendingInteractionDao>,
    private val ignoredUserDao: Lazy<com.saurabh.artifact.data.local.IgnoredUserDao>,
    private val diagnosticLogger: DiagnosticLogger,
    private val functions: Lazy<FirebaseFunctions> = Lazy { FirebaseFunctions.getInstance() },
    private val authRepository: Lazy<AuthRepository>,
    private val deadLetterInteractionDao: Lazy<DeadLetterInteractionDao> = Lazy { error("DeadLetterInteractionDao not provided") },
    private val appDatabase: Lazy<com.saurabh.artifact.data.local.AppDatabase> = Lazy { error("AppDatabase not provided") },
    private val databaseAccessCoordinator: Lazy<com.saurabh.artifact.security.DatabaseAccessCoordinator>? = null,
    private val userSessionManager: Lazy<UserSessionManager>? = null
) {
    private suspend fun <T> runInTransaction(block: suspend () -> T): T {
        val coordinator = databaseAccessCoordinator?.get()
        return if (coordinator != null) {
            coordinator.withAccess {
                appDatabase.get().withTransaction { block() }
            }
        } else {
            appDatabase.get().withTransaction { block() }
        }
    }

    companion object {
        const val CREATOR_PROFILE_CACHE_TTL_MS: Long = 24 * 60 * 60 * 1000L // 24 hours
    }

    private val repositoryScope = CoroutineScope(
        SupervisorJob() + Dispatchers.IO
    )

    private val activeRefreshesMutex = Mutex()
    private val bioUpdateMutex = Mutex()
    private val activeRefreshes = mutableMapOf<String, Deferred<User?>>()
    private val activeFollowIntentListeners = ConcurrentHashMap<String, ListenerRegistration>()
    private val activeFollowRetryTimerJobs = ConcurrentHashMap<String, Job>()

    private fun scheduleFollowRetryTimer(userId: String, targetAnonymousId: String, delayMs: Long) {
        val key = "${userId}_$targetAnonymousId"
        activeFollowRetryTimerJobs[key]?.cancel()
        activeFollowRetryTimerJobs[key] = repositoryScope.launch {
            delay(delayMs)
            val pendingList = pendingInteractionDao.get().getPendingByType(
                artifactId = targetAnonymousId,
                userId = userId,
                type = InteractionType.FOLLOW
            )
            val hasPendingAdd = pendingList.any { it.action == InteractionAction.ADD }
            if (hasPendingAdd) {
                val docRef = usersCollection.document(userId)
                    .collection("private").document("intents")
                    .collection("follow").document(targetAnonymousId)
                val snapshot = try {
                    docRef.get(Source.SERVER).await()
                } catch (_: Exception) {
                    try { docRef.get(Source.CACHE).await() } catch (_: Exception) { null }
                }
                if (snapshot != null && snapshot.exists() && snapshot.getString("status") == "RATE_LIMITED") {
                    val rateLimitResetAt = snapshot.getLong("rateLimitResetAt") ?: 0L
                    val lastRetryReq = snapshot.getLong("clientRetryRequestedAt") ?: 0L
                    if (!snapshot.metadata.hasPendingWrites() && System.currentTimeMillis() >= rateLimitResetAt && lastRetryReq < rateLimitResetAt) {
                        requestFollowRetry(userId, targetAnonymousId)
                    }
                }
            }
        }
    }

    private fun cancelFollowRetryTimer(userId: String, targetAnonymousId: String) {
        val key = "${userId}_$targetAnonymousId"
        activeFollowRetryTimerJobs.remove(key)?.cancel()
    }

    private val usersCollection = firestore.collection("users")
    private val usernamesCollection = firestore.collection("usernames")

    /**
     * Returns the current authenticated user's ID.
     */
    open fun getCurrentUserId(): String? = auth.currentUser?.uid

    /**
     * Creates or updates a unique username (and optional sigil config) for the user.
     * Uses a transaction to ensure uniqueness across the platform.
     */
    suspend fun createUsername(userId: String, username: String, sigilConfig: SigilConfig? = null): Result<Unit> = withContext(Dispatchers.IO) {
        if (userId.isBlank()) return@withContext Result.failure(AppError.InvalidInput("User ID cannot be blank"))
        
        // SELF-HEALING: Ensure profile exists before update
        registrationCoordinator.get().ensureProfileExists()

        val trimmedUsername = username.trim()
        val normalizedUsername = trimmedUsername.lowercase()
        try {
            val userRef = try {
                usersCollection.document(userId.trim())
            } catch (e: Exception) {
                return@withContext Result.failure(AppError.from(e))
            }

            val userSnapshot = userRef.get().await()
            val user = userSnapshot.toObject(User::class.java)?.copy(id = userSnapshot.id)
                ?: return@withContext Result.failure(AppError.NotFound("User", userId))

            // Check for legacy leading/trailing whitespace in anonymousName and repair before identity transaction
            val rawOldName = user.anonymousName
            val trimmedOldName = rawOldName.trim()
            if (rawOldName != trimmedOldName && trimmedOldName.isNotBlank()) {
                try {
                    userRef.update("anonymousName", trimmedOldName).await()
                    getCachedProfile(userId.trim())?.let { cached ->
                        insertProfilePreservingProgression(cached.copy(anonymousName = trimmedOldName))
                    }
                } catch (e: Exception) {
                    diagnosticLogger.error(
                        DiagnosticCategory.FIRESTORE,
                        "REPAIR_ANONYMOUS_NAME_FAILED",
                        mapOf(LogKeys.USER_ID to userId, "rawOldName" to rawOldName),
                        e
                    )
                    return@withContext Result.failure(AppError.from(e))
                }
            }
            
            val isWithinWindow = identityProtectionPolicy.isWithinWindow(user.identityMetadata.lastIdentityChangeAt)
            val newCount = if (isWithinWindow) user.identityMetadata.identityChangeCount30Days + 1 else 1

            val normalizedCandidateName = normalizedUsername
            val candidateName = trimmedUsername
            val normalizedOldName = rawOldName.lowercase().trim()

            var oldDocExists = false
            var oldDocStatus = "NON_EXISTENT"
            if (normalizedOldName.isNotBlank()) {
                try {
                    val oldDoc = usernamesCollection.document(normalizedOldName).get().await()
                    oldDocExists = oldDoc.exists()
                    if (oldDocExists) {
                        oldDocStatus = oldDoc.getString("status") ?: "NO_STATUS"
                    }
                } catch (e: Exception) {
                    oldDocStatus = "FETCH_ERROR: ${e.message}"
                }
            }

            var candDocExists = false
            var candDocStatus = "NON_EXISTENT"
            if (normalizedCandidateName.isNotBlank()) {
                try {
                    val candDoc = usernamesCollection.document(normalizedCandidateName).get().await()
                    candDocExists = candDoc.exists()
                    if (candDocExists) {
                        candDocStatus = candDoc.getString("status") ?: "NO_STATUS"
                    }
                } catch (e: Exception) {
                    candDocStatus = "FETCH_ERROR: ${e.message}"
                }
            }

            diagnosticLogger.info(
                DiagnosticCategory.FIRESTORE,
                "IDENTITY_DIAGNOSTIC_BEFORE_TX",
                mapOf(
                    "normalizedOldName" to normalizedOldName,
                    "candidate" to candidateName,
                    "normalizedCandidateName" to normalizedCandidateName,
                    "oldDocExists" to oldDocExists,
                    "oldDocStatus" to oldDocStatus,
                    "oldNameMatchesProfile" to (user.anonymousName.lowercase().trim() == normalizedOldName),
                    "candDocExists" to candDocExists,
                    "candDocStatus" to candDocStatus,
                    "identityResetVersion" to user.identityMetadata.identityResetVersion,
                    "lastCompletedIdentityVersion" to user.identityMetadata.lastCompletedIdentityVersion
                )
            )

            var newSigilForCache: String? = null

            firestore.runTransaction { transaction ->
                val userDoc = transaction[userRef]
                val oldUsername = userDoc.getString("anonymousName")?.lowercase()?.trim()

                val usernameRef = usernamesCollection.document(normalizedUsername)

                // 1. Check if the username is already taken by another profile
                val usernameDoc = transaction[usernameRef]
                if (usernameDoc.exists() && oldUsername != normalizedUsername) {
                    throw AppError.UsernameTaken(normalizedUsername)
                }

                // 2. Read old username document if changing identity (read before write)
                val oldUsernameRef = if (oldUsername != null && oldUsername != normalizedUsername) {
                    usernamesCollection.document(oldUsername)
                } else null
                val oldUsernameDoc = oldUsernameRef?.let { transaction[it] }

                // 3. Reserve the new username (Privacy-safe reservation schema)
                transaction[usernameRef] = mapOf(
                    "reserved" to true,
                    "status" to "ACTIVE",
                    "createdAt" to FieldValue.serverTimestamp()
                )

                // 4. Update the user profile
                val userUpdates = mutableMapOf<String, Any>(
                    "anonymousName" to trimmedUsername,
                    "isAnonymous" to false,
                    "usernameUpdatedAt" to FieldValue.serverTimestamp(),
                    "identityMetadata.lastIdentityChangeAt" to FieldValue.serverTimestamp(),
                    "identityMetadata.identityChangeCount30Days" to newCount,
                    "identityMetadata.identityResetVersion" to FieldValue.increment(1) // Trigger backend propagation
                )
                if (sigilConfig != null) {
                    val computedSigil = UsernameGenerator.deriveSigil(sigilConfig.seed.ifBlank { user.anonymousId.ifBlank { userId } })
                    userUpdates["sigilConfig"] = sigilConfig
                    userUpdates["sigilSeed"] = sigilConfig.seed
                    userUpdates["anonymousSigil"] = computedSigil
                    newSigilForCache = computedSigil
                }

                transaction.update(userRef, userUpdates)

                // 5. Transition old username to RETIRED atomically (only if old reservation doc exists)
                if (oldUsernameRef != null && oldUsernameDoc?.exists() == true) {
                    val oldCreatedAt = oldUsernameDoc.get("createdAt")
                    val retiredData = mutableMapOf<String, Any>(
                        "reserved" to true,
                        "status" to "RETIRED",
                        "retiredAt" to FieldValue.serverTimestamp()
                    )
                    if (oldCreatedAt != null) {
                        retiredData["createdAt"] = oldCreatedAt
                    }
                    transaction.set(oldUsernameRef, retiredData)
                }
            }.await()

            // Zero-Trust: Notification handled by backend (optional/future)
            // notificationRepository.createNotification(
            //     userId = userId,
            //     message = "USERNAME_UPDATED|$username"
            // )

            // Update cache
            val targetUserId = userId.trim()
            val cached = getCachedProfile(targetUserId) ?: getCachedProfile(user.anonymousId.trim())
            val updated = (cached ?: user).copy(
                anonymousName = trimmedUsername,
                isAnonymous = false,
                sigilConfig = sigilConfig ?: (cached ?: user).sigilConfig,
                sigilSeed = sigilConfig?.seed ?: (cached ?: user).sigilSeed,
                anonymousSigil = newSigilForCache ?: (cached ?: user).anonymousSigil
            )
            insertProfilePreservingProgression(updated)

            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(
                DiagnosticCategory.FIRESTORE,
                "IDENTITY_CHANGE_DIAGNOSTIC_ERROR",
                mapOf(
                    "exceptionClass" to e.javaClass.name,
                    "errorMessage" to (e.message ?: "none"),
                    "firestoreCode" to ((e as? FirebaseFirestoreException)?.code?.name ?: "N/A")
                ),
                e
            )
            diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "USERNAME_CREATE_FAILED", mapOf(LogKeys.USER_ID to userId, "username" to username), e)
            Result.failure(AppError.from(e))
        }
    }

    /**
     * Checks if a username is available in Firestore.
     * Lightweight read-only check.
     */
    suspend fun isUsernameAvailable(username: String): Result<Boolean> = withContext(Dispatchers.IO) {
        if (username.isBlank()) return@withContext Result.success(true)
        try {
            val doc = usernamesCollection.document(username.lowercase().trim()).get().await()
            Result.success(!doc.exists())
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "USERNAME_AVAILABILITY_CHECK_FAILED", mapOf("username" to username), e)
            Result.failure(AppError.from(e))
        }
    }

    private suspend fun executeProfileTransaction(
        userRef: DocumentReference,
        privateRef: DocumentReference,
        currentUser: FirebaseUser
    ): ProfileResult = firestore.runTransaction { transaction ->
        val snapshot = transaction[userRef]
        
        if (snapshot.exists()) {
            diagnosticLogger.debug(DiagnosticCategory.FIRESTORE, "USER_PROFILE_EXISTS", mapOf(LogKeys.USER_ID to currentUser.uid))
            
            val user = snapshot.toObject(User::class.java)?.copy(id = snapshot.id)
                ?: throw IllegalStateException("Failed to deserialize existing User profile")
            
            val privateSnapshot = transaction[privateRef]
            val privateMissing = !privateSnapshot.exists()

            // PHASE 1: Sensitive Data Migration (Atomic & Idempotent)
            // Note: Protected/server-controlled fields ("isAdmin", "admin", "accountStatus") must NEVER
            // be included in fieldsToMove sent to private/settings during client profile migration.
            val sensitiveFields = listOf(
                "email", "realName", "fcmToken",
                "emotionPreferences", "lastActivityTimestamp", "softStreakCount", "lastSeen"
            )
            val fieldsToMove = mutableMapOf<String, Any>()
            sensitiveFields.forEach { field ->
                snapshot.get(field)?.let { value ->
                    fieldsToMove[field] = value
                }
            }

            if (fieldsToMove.isNotEmpty() || privateMissing) {
                diagnosticLogger.info(DiagnosticCategory.AUTH, "USER_PROFILE_NORMALIZED", mapOf(LogKeys.USER_ID to currentUser.uid))

                if (fieldsToMove.isNotEmpty()) {
                    // 1. Move fields to private settings (Merge to preserve existing data)
                    transaction.set(privateRef, fieldsToMove, SetOptions.merge())
                    
                    // 2. Remove from root document
                    val deletions = fieldsToMove.keys.associateWith { FieldValue.delete() }
                    transaction.update(userRef, deletions)
                    
                    diagnosticLogger.info(DiagnosticCategory.AUTH, "SENSITIVE_DATA_MIGRATED", mapOf(LogKeys.USER_ID to currentUser.uid, "fields" to fieldsToMove.keys.toList()))
                }

                if (privateMissing && fieldsToMove.isEmpty()) {
                    // Standard initialization for new users or missing private doc
                    val defaultPrivateMap = mapOf(
                        "email" to (currentUser.email ?: ""),
                        "realName" to (currentUser.displayName ?: ""),
                        "isAdmin" to false,
                        "accountStatus" to "ACTIVE"
                    )
                    transaction.set(privateRef, defaultPrivateMap, SetOptions.merge())
                }
            }

            // PHASE 2: Identity Repair (Atomic & Idempotent)
            // Verified Fix for "Zombie Profile" condition where identity fields are missing/blank/mismatched or contain leading/trailing whitespace.
            val canonicalSeed = user.sigilConfig.seed.ifEmpty { user.sigilSeed }
            val hasWhitespaceAnonName = user.anonymousName != user.anonymousName.trim()
            val isIdentityIncomplete = user.anonymousId.isBlank() || 
                                      user.anonymousName.isBlank() || 
                                      hasWhitespaceAnonName ||
                                      user.anonymousSigil.isBlank() ||
                                      user.sigilSeed.isBlank() ||
                                      user.sigilSeed != canonicalSeed ||
                                      user.sigilConfig.seed != canonicalSeed
            
            val repairedUser = if (isIdentityIncomplete) {
                diagnosticLogger.info(DiagnosticCategory.AUTH, "USER_PROFILE_REPAIR_TRIGGERED", mapOf(LogKeys.USER_ID to currentUser.uid))
                
                val newAnonId = if (user.anonymousId.isBlank()) "usr_${UUID.randomUUID().toString().take(5).uppercase()}" else user.anonymousId
                val trimmedAnonName = user.anonymousName.trim()
                val newName = if (trimmedAnonName.isBlank()) UsernameGenerator.generate().trim() else trimmedAnonName
                val newSigil = if (user.anonymousSigil.isBlank()) UsernameGenerator.deriveSigil(newAnonId) else user.anonymousSigil
                val newSeed = if (user.sigilSeed.isBlank() && user.sigilConfig.seed.isBlank()) UUID.randomUUID().toString() else canonicalSeed
                
                val updates = mutableMapOf<String, Any>()
                if (user.anonymousId.isBlank()) updates["anonymousId"] = newAnonId
                if (user.anonymousName != newName) updates["anonymousName"] = newName
                if (user.anonymousSigil.isBlank()) updates["anonymousSigil"] = newSigil
                if (user.sigilSeed != newSeed) updates["sigilSeed"] = newSeed
                if (user.sigilConfig.seed != newSeed) updates["sigilConfig.seed"] = newSeed
                
                if (updates.isNotEmpty()) {
                    transaction.update(userRef, updates)
                    diagnosticLogger.info(DiagnosticCategory.AUTH, "USER_PROFILE_REPAIRED", mapOf(LogKeys.USER_ID to currentUser.uid, "fields" to updates.keys.toList()))
                }
                
                user.copy(
                    anonymousId = newAnonId,
                    anonymousName = newName,
                    anonymousSigil = newSigil,
                    sigilSeed = newSeed,
                    sigilConfig = user.sigilConfig.copy(seed = newSeed)
                )
            } else {
                user
            }

            // Lazy username reservation check for existing/legacy profiles (read before write)
            val currentAnonName = repairedUser.anonymousName.lowercase().trim()
            val existingUsernameRef = if (currentAnonName.isNotBlank()) usernamesCollection.document(currentAnonName) else null
            val existingUsernameDoc = existingUsernameRef?.let { transaction[it] }

            if (existingUsernameRef != null && existingUsernameDoc?.exists() == false) {
                transaction[existingUsernameRef] = mapOf(
                    "reserved" to true,
                    "status" to "ACTIVE",
                    "createdAt" to FieldValue.serverTimestamp()
                )
            }

            ProfileResult(user = repairedUser, isNewUser = false)
        } else {
            val anonymousId = "usr_${UUID.randomUUID().toString().take(5).uppercase()}"
            val anonymousName = UsernameGenerator.generate().trim()
            val anonymousSigil = UsernameGenerator.deriveSigil(anonymousId)
            val seed = UUID.randomUUID().toString()
            
            val newProfile = User(
                id = currentUser.uid,
                anonymousId = anonymousId,
                anonymousName = anonymousName,
                anonymousSigil = anonymousSigil,
                sigilSeed = seed,
                sigilConfig = SigilConfig(
                    seed = seed,
                    version = 3
                ),
                isAnonymous = true,
                emotionalProfile = "New Soul"
            )

            val privateSettingsMap = mapOf(
                "email" to (currentUser.email ?: ""),
                "realName" to (currentUser.displayName ?: "")
            )

            val newUsernameRef = usernamesCollection.document(anonymousName.lowercase().trim())
            transaction[newUsernameRef]

            transaction[userRef] = newProfile
            transaction.set(privateRef, privateSettingsMap, SetOptions.merge())
            transaction[newUsernameRef] = mapOf(
                "reserved" to true,
                "status" to "ACTIVE",
                "createdAt" to FieldValue.serverTimestamp()
            )
            
            ProfileResult(user = newProfile, isNewUser = true)
        }
    }.await()

    suspend fun getOrCreateProfile(): Result<ProfileResult> = withContext(Dispatchers.IO) {
        // 1. Ensure Auth
        val initialUser = auth.currentUser ?: return@withContext Result.failure(AppError.Unauthenticated())
        
        try {
            try {
                withTimeout(5.seconds) {
                    initialUser.reload().await()
                }
            } catch (e: Exception) {
                diagnosticLogger.warn(DiagnosticCategory.AUTH, "USER_RELOAD_FAILED", mapOf(LogKeys.USER_ID to initialUser.uid), e)
                
                // CRITICAL FIX: Only sign out if the error clearly indicates the account is invalid/revoked.
                // Network failures or timeouts must NOT trigger a logout, as this would cause permanent
                // local data loss in the LogoutCoordinator.
                if (e is FirebaseAuthInvalidUserException) {
                    diagnosticLogger.error(DiagnosticCategory.AUTH, "AUTH_SESSION_REVOKED", mapOf(LogKeys.USER_ID to initialUser.uid))
                    authRepository.get().signOut()
                    return@withContext Result.failure(AppError.Unauthenticated("Session revoked: ${e.errorCode}"))
                }
                
                // For all other errors (Network, Timeout, etc.), we proceed using the existing local session.
                // Firebase SDK will handle token refresh retries automatically when connectivity returns.
                diagnosticLogger.info(DiagnosticCategory.AUTH, "RELOAD_SKIPPED_FOR_TRANSIENT_ERROR", mapOf("errorType" to e.javaClass.simpleName))
            }

            val currentUser = auth.currentUser ?: return@withContext Result.failure(AppError.Unauthenticated())
            val targetUserId = currentUser.uid
            val userRef = usersCollection.document(targetUserId)
            val privateRef = userRef.collection("private").document("settings")

            // 2. Atomic Check & Create via Transaction with bounded fast retry for PERMISSION_DENIED
            val maxAttempts = 5
            val initialBackoffMs = 200L
            val maxBackoffMs = 1000L

            var lastException: Exception? = null
            var profileResult: ProfileResult? = null

            for (attempt in 1..maxAttempts) {
                if (auth.currentUser?.uid != targetUserId) {
                    return@withContext Result.failure(AppError.Unauthenticated("User changed or signed out during profile creation"))
                }

                if (attempt > 1) {
                    val calculatedBackoff = initialBackoffMs * (1 shl (attempt - 2))
                    val backoffMs = calculatedBackoff.coerceAtMost(maxBackoffMs)
                    delay(Duration.parse("${backoffMs}ms"))
                }

                if (auth.currentUser?.uid != targetUserId) {
                    return@withContext Result.failure(AppError.Unauthenticated("User changed or signed out during profile creation"))
                }

                try {
                    profileResult = withTimeout(15.seconds) {
                        executeProfileTransaction(userRef, privateRef, currentUser)
                    }
                    break
                } catch (e: FirebaseFirestoreException) {
                    diagnosticLogger.error(
                        DiagnosticCategory.AUTH,
                        "EXECUTE_PROFILE_TX_FIRESTORE_EX",
                        mapOf(LogKeys.USER_ID to targetUserId, "code" to e.code.name, "msg" to (e.message ?: "")),
                        e
                    )
                    if (e.code == FirebaseFirestoreException.Code.PERMISSION_DENIED) {
                        lastException = e
                    } else {
                        throw e
                    }
                } catch (e: Exception) {
                    diagnosticLogger.error(
                        DiagnosticCategory.AUTH,
                        "EXECUTE_PROFILE_TX_EX",
                        mapOf(LogKeys.USER_ID to targetUserId, "msg" to (e.message ?: "")),
                        e
                    )
                    throw e
                }
            }

            if (profileResult == null) {
                val persistentEx = lastException ?: FirebaseFirestoreException(
                    "PERMISSION_DENIED after retries",
                    FirebaseFirestoreException.Code.PERMISSION_DENIED
                )
                diagnosticLogger.error(
                    DiagnosticCategory.AUTH,
                    "REGISTRATION_PERMISSION_DENIED_PERSISTENT",
                    mapOf(LogKeys.USER_ID to targetUserId),
                    persistentEx
                )
                return@withContext Result.failure(AppError.Unauthenticated("Session unauthorized: PERMISSION_DENIED"))
            }
            
            // Cache the profile locally
            try {
                insertProfilePreservingProgression(profileResult.user)
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.DATABASE, "USER_PROFILE_CACHE_FAILED", mapOf(LogKeys.USER_ID to profileResult.user.id), e)
            }

            Result.success(profileResult)
        } catch (e: kotlinx.coroutines.TimeoutCancellationException) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "REGISTRATION_TIMEOUT", throwable = e)
            Result.failure(AppError.from(e))
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "REGISTRATION_FAILED", throwable = e)
            Result.failure(AppError.from(e))
        }
    }

    /**
     * Fetches the user profile from the local cache.
     * Useful for offline-first scenarios or when network is unavailable.
     */
    suspend fun getCachedProfile(userId: String? = null): User? = withContext(Dispatchers.IO) {
        val targetUserId = userId ?: auth.currentUser?.uid ?: return@withContext null
        return@withContext try {
            userDao.get().getProfile(targetUserId)?.let { mapLocalToUser(it) }
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.DATABASE, "USER_PROFILE_FETCH_CACHED_FAILED", mapOf(LogKeys.USER_ID to targetUserId), e)
            null
        }
    }

    /**
     * Resolves the current Creator profile for a given user/persona ID.
     * Checks local Room cache first. If missing or stale, fetches from Firestore and caches in Room.
     */
    suspend fun getCreatorProfile(userId: String, anonymousId: String = ""): User? = withContext(Dispatchers.IO) {
        val targetId = userId.ifBlank { anonymousId }
        if (targetId.isBlank()) return@withContext null

        try {
            val local = userDao.get().getProfile(targetId)
            if (local != null && local.anonymousName.isNotBlank()) {
                val user = mapLocalToUser(local)
                val isFresh = (System.currentTimeMillis() - local.lastUpdated) < CREATOR_PROFILE_CACHE_TTL_MS
                if (isFresh) {
                    return@withContext user
                } else {
                    // Stale profile: return cached profile immediately + trigger non-blocking background refresh
                    triggerBackgroundCreatorProfileRefresh(userId, anonymousId)
                    return@withContext user
                }
            }
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.DATABASE, "CREATOR_PROFILE_LOCAL_FETCH_FAILED", mapOf("targetId" to targetId), e)
        }

        fetchAndCacheRemoteCreatorProfile(userId, anonymousId)
    }

    /**
     * Triggers a non-blocking background refresh for a single creator profile.
     */
    fun triggerBackgroundCreatorProfileRefresh(userId: String, anonymousId: String = "") {
        repositoryScope.launch(Dispatchers.IO) {
            try {
                fetchAndCacheRemoteCreatorProfile(userId, anonymousId)
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "CREATOR_PROFILE_BG_REFRESH_FAILED", mapOf("userId" to userId, "anonymousId" to anonymousId), e)
            }
        }
    }

    /**
     * Fetches creator profile from Firestore users/{uid} or profiles/{personaId} and caches in Room.
     * Uses in-flight deduplication to ensure concurrent callers share the same active remote fetch.
     */
    suspend fun fetchAndCacheRemoteCreatorProfile(userId: String, anonymousId: String = ""): User? = withContext(Dispatchers.IO) {
        val uid = userId.trim()
        val anonId = anonymousId.trim()
        val key = anonId.ifBlank { uid }
        if (key.isBlank()) return@withContext null

        val deferred = activeRefreshesMutex.withLock {
            activeRefreshes[key] ?: repositoryScope.async(Dispatchers.IO) {
                try {
                    executeFetchAndCacheRemoteCreatorProfile(uid, anonId)
                } finally {
                    activeRefreshesMutex.withLock {
                        activeRefreshes.remove(key)
                    }
                }
            }.also { activeRefreshes[key] = it }
        }

        deferred.await()
    }

    private suspend fun executeFetchAndCacheRemoteCreatorProfile(uid: String, anonId: String): User? {
        try {
            var user: User? = null
            val targetAnonId = anonId.trim().ifBlank {
                if (uid.startsWith("usr_")) uid.trim() else ""
            }

            if (targetAnonId.isNotBlank()) {
                val profileDoc = firestore.collection("profiles").document(targetAnonId).get().await()
                if (profileDoc.exists()) {
                    user = User(
                        id = uid.ifBlank { targetAnonId },
                        anonymousId = targetAnonId,
                        anonymousName = profileDoc.getString("name") ?: "",
                        anonymousSigil = profileDoc.getString("sigil") ?: "",
                        sigilSeed = profileDoc.getString("sigilSeed") ?: "",
                        sigilColor = profileDoc.getString("sigilColor") ?: "#FFD700",
                        bio = profileDoc.getString("bio")?.trim() ?: "",
                        avatarConfig = decodeAvatarConfig(profileDoc.get("avatarConfig"))
                    )
                }
            }

            if (user != null && user.anonymousName.isNotBlank()) {
                insertProfilePreservingProgression(user)
                return user
            }
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "CREATOR_PROFILE_REMOTE_FETCH_FAILED", mapOf("uid" to uid, "anonId" to anonId), e)
        }

        return null
    }

    /**
     * Efficiently batch resolves missing Creator profiles from Room cache and Firestore profiles.
     * Prevents N+1 Firestore reads by batching missing public persona IDs with whereIn.
     * Stale profiles are returned immediately from cache and refreshed asynchronously in background.
     */
    suspend fun resolveCreatorProfilesBatch(creators: List<Pair<String, String>>): Map<String, User> = withContext(Dispatchers.IO) {
        val result = mutableMapOf<String, User>()
        if (creators.isEmpty()) return@withContext result

        val validCreators = creators.filter { it.first.isNotBlank() || it.second.isNotBlank() }
        if (validCreators.isEmpty()) return@withContext result

        val keys = validCreators.flatMap { listOf(it.first, it.second) }.filter { it.isNotBlank() }.distinct()
        val staleCreatorsToRefresh = mutableListOf<Pair<String, String>>()
        val now = System.currentTimeMillis()

        try {
            val locals = userDao.get().getProfiles(keys)
            locals.forEach { local ->
                val user = mapLocalToUser(local)
                if (local.id.isNotBlank()) result[local.id] = user
                if (local.anonymousId.isNotBlank()) result[local.anonymousId] = user

                val isFresh = (now - local.lastUpdated) < CREATOR_PROFILE_CACHE_TTL_MS
                if (!isFresh) {
                    staleCreatorsToRefresh.add(local.id to local.anonymousId)
                }
            }
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.DATABASE, "BATCH_CREATOR_PROFILES_LOCAL_FAILED", emptyMap(), e)
        }

        if (staleCreatorsToRefresh.isNotEmpty()) {
            triggerBackgroundBatchRefresh(staleCreatorsToRefresh)
        }

        val missingCreators = validCreators.filter { (uid, anonId) ->
            !result.containsKey(uid) && !result.containsKey(anonId)
        }

        if (missingCreators.isNotEmpty()) {
            executeBatchRemoteFetch(missingCreators, result)
        }

        result
    }

    private fun triggerBackgroundBatchRefresh(staleCreators: List<Pair<String, String>>) {
        repositoryScope.launch(Dispatchers.IO) {
            try {
                val creatorsToFetch = activeRefreshesMutex.withLock {
                    staleCreators.filter { (uid, anonId) ->
                        val key = anonId.trim().ifBlank { uid.trim() }
                        !activeRefreshes.containsKey(key)
                    }
                }
                if (creatorsToFetch.isNotEmpty()) {
                    executeBatchRemoteFetch(creatorsToFetch, mutableMapOf())
                }
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "BATCH_BG_REFRESH_FAILED", mapOf("count" to staleCreators.size), e)
            }
        }
    }

    private suspend fun executeBatchRemoteFetch(
        creatorsToFetch: List<Pair<String, String>>,
        result: MutableMap<String, User>
    ) {
        val missingAnonIds = creatorsToFetch.map { it.second.trim() }
            .filter { it.isNotBlank() }
            .distinct()

        val fetchedUsers = mutableListOf<User>()

        for (chunk in missingAnonIds.chunked(30)) {
            try {
                val snapshots = firestore.collection("profiles").whereIn(FieldPath.documentId(), chunk).get().await()
                snapshots.documents.forEach { doc ->
                    val anonId = doc.id
                    val matchingUid = creatorsToFetch.firstOrNull { it.second.trim() == anonId }?.first?.trim() ?: anonId
                    val u = User(
                        id = matchingUid,
                        anonymousId = anonId,
                        anonymousName = doc.getString("name") ?: "",
                        anonymousSigil = doc.getString("sigil") ?: "",
                        sigilSeed = doc.getString("sigilSeed") ?: "",
                        sigilColor = doc.getString("sigilColor") ?: "#FFD700",
                        bio = doc.getString("bio")?.trim() ?: "",
                        avatarConfig = decodeAvatarConfig(doc.get("avatarConfig"))
                    )
                    if (u.anonymousName.isNotBlank()) fetchedUsers.add(u)
                }
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "BATCH_FETCH_PROFILES_FAILED", mapOf("count" to chunk.size), e)
            }
        }

        if (fetchedUsers.isNotEmpty()) {
            insertProfilesPreservingProgression(fetchedUsers)

            fetchedUsers.forEach { user ->
                if (user.id.isNotBlank()) result[user.id] = user
                if (user.anonymousId.isNotBlank()) result[user.anonymousId] = user
            }
        }
    }

    /**
     * Observes the current Creator profile reactively from Room cache.
     * Triggers a non-blocking background fetch if missing or stale.
     */
    fun observeCreatorProfile(userId: String, anonymousId: String = ""): Flow<User?> {
        val targetId = userId.ifBlank { anonymousId }
        if (targetId.isBlank()) return flowOf(null)

        return userDao.get().observeProfile(targetId)
            .map { local ->
                if (local != null && local.anonymousName.isNotBlank()) {
                    val user = mapLocalToUser(local)
                    val isFresh = (System.currentTimeMillis() - local.lastUpdated) < CREATOR_PROFILE_CACHE_TTL_MS
                    if (!isFresh) {
                        triggerBackgroundCreatorProfileRefresh(userId, anonymousId)
                    }
                    user
                } else {
                    triggerBackgroundCreatorProfileRefresh(userId, anonymousId)
                    null
                }
            }
            .distinctUntilChanged()
    }

    internal fun mapUserToLocal(user: User, cachedProgressionCount: Int = 0): UserLocalEntity {
        return UserLocalEntity(
            id = user.id,
            anonymousId = user.anonymousId,
            anonymousName = user.anonymousName,
            anonymousSigil = user.anonymousSigil,
            sigilSeed = user.sigilSeed,
            sigilColor = user.sigilColor,
            sigilConfigJson = Json.encodeToString(user.sigilConfig),
            cachedProgressionCount = cachedProgressionCount,
            avatarConfigJson = user.avatarConfig?.let { Json.encodeToString(it) },
            bio = user.bio.trim()
        )
    }

    internal suspend fun insertProfilePreservingProgression(user: User) {
        val targetId = user.id.trim()
        val targetAnonId = user.anonymousId.trim()
        val existingLocal = (if (targetId.isNotBlank()) userDao.get().getProfile(targetId) else null)
            ?: (if (targetAnonId.isNotBlank()) userDao.get().getProfile(targetAnonId) else null)
        val existingCount = existingLocal?.cachedProgressionCount ?: 0

        userDao.get().deleteProfileByKey(targetId, targetAnonId)
        userDao.get().insertProfile(mapUserToLocal(user, cachedProgressionCount = existingCount))
    }

    suspend fun invalidateLocalProfile(userId: String) {
        val targetId = userId.trim()
        if (targetId.isNotBlank()) {
            userDao.get().deleteProfileByKey(targetId)
        }
    }

    internal suspend fun insertProfilesPreservingProgression(users: List<User>) {
        if (users.isEmpty()) return
        val userKeys = users.flatMap { listOf(it.id.trim(), it.anonymousId.trim()) }.filter { it.isNotBlank() }
        val existingProfiles = if (userKeys.isNotEmpty()) {
            userDao.get().getProfiles(userKeys).let { list ->
                val map = mutableMapOf<String, UserLocalEntity>()
                list.forEach { entity ->
                    if (entity.id.isNotBlank()) map[entity.id] = entity
                    if (entity.anonymousId.isNotBlank()) map[entity.anonymousId] = entity
                }
                map
            }
        } else emptyMap()

        val localsToInsert = users.map { user ->
            val existing = existingProfiles[user.id.trim()] ?: existingProfiles[user.anonymousId.trim()]
            val existingCount = existing?.cachedProgressionCount ?: 0
            mapUserToLocal(user, cachedProgressionCount = existingCount)
        }
        userDao.get().insertProfiles(localsToInsert)
    }

    internal fun mapLocalToUser(local: UserLocalEntity): User {
        return User(
            id = local.id,
            anonymousId = local.anonymousId,
            anonymousName = local.anonymousName,
            anonymousSigil = local.anonymousSigil,
            sigilSeed = local.sigilSeed,
            sigilColor = local.sigilColor,
            bio = local.bio.trim(),
            sigilConfig = try {
                kotlinx.serialization.json.Json.decodeFromString(local.sigilConfigJson)
            } catch (_: Exception) {
                SigilConfig(seed = local.sigilSeed)
            },
            avatarConfig = local.avatarConfigJson?.let {
                try {
                    kotlinx.serialization.json.Json.decodeFromString<AvatarConfiguration>(it)
                        .withSafeFallbacks(DefaultAvatarAssetValidator)
                } catch (_: Exception) {
                    null
                }
            }
        )
    }

    internal fun decodeAvatarConfig(raw: Any?): AvatarConfiguration {
        return AvatarConfiguration.fromMap(raw)
    }

    fun streamPublicProfile(personaId: String): Flow<User?> = callbackFlow<User?> {
        if (personaId.isBlank()) {
            trySend(null)
            close()
            return@callbackFlow
        }

        val docRef = firestore.collection("profiles").document(personaId.trim())
        val subscription = docRef.addSnapshotListener { snapshot, _ ->
            if (snapshot != null && snapshot.exists()) {
                val user = User(
                    id = personaId,
                    anonymousId = personaId,
                    anonymousName = snapshot.getString("name") ?: "quiet presence",
                    anonymousSigil = snapshot.getString("sigil") ?: "",
                    sigilSeed = snapshot.getString("sigilSeed") ?: "",
                    sigilColor = snapshot.getString("sigilColor") ?: "#FFD700",
                    bio = snapshot.getString("bio")?.trim() ?: "",
                    artifactsCount = snapshot.getLong("artifactsCount") ?: 0L,
                    resonanceInCount = snapshot.getLong("resonanceInCount") ?: 0L,
                    resonanceOutCount = snapshot.getLong("resonanceOutCount") ?: 0L,
                    followersCount = snapshot.getLong("followersCount") ?: 0L,
                    followingCount = snapshot.getLong("followingCount") ?: 0L,
                    avatarConfig = decodeAvatarConfig(snapshot.get("avatarConfig"))
                )
                trySend(user)
            } else {
                trySend(null)
            }
        }
        awaitClose { subscription.remove() }
    }

    fun streamUserProfile(userId: String?): Flow<User?> = callbackFlow<User?> {
        if (userId.isNullOrBlank()) {
            trySend(null)
            close()
            return@callbackFlow
        }

        if (userId.startsWith("usr_")) {
            val docRef = firestore.collection("profiles").document(userId.trim())
            val profileRegistration = docRef.addSnapshotListener { snapshot, error ->
                if (error != null) {
                    trySend(null)
                    return@addSnapshotListener
                }

                if (snapshot != null && snapshot.exists()) {
                    val user = User(
                        id = userId,
                        anonymousId = userId,
                        anonymousName = snapshot.getString("name") ?: "quiet presence",
                        anonymousSigil = snapshot.getString("sigil") ?: "",
                        sigilSeed = snapshot.getString("sigilSeed") ?: "",
                        sigilColor = snapshot.getString("sigilColor") ?: "#FFD700",
                        bio = snapshot.getString("bio")?.trim() ?: "",
                        artifactsCount = snapshot.getLong("artifactsCount") ?: 0L,
                        resonanceInCount = snapshot.getLong("resonanceInCount") ?: 0L,
                        resonanceOutCount = snapshot.getLong("resonanceOutCount") ?: 0L,
                        followersCount = snapshot.getLong("followersCount") ?: 0L,
                        followingCount = snapshot.getLong("followingCount") ?: 0L,
                        avatarConfig = decodeAvatarConfig(snapshot.get("avatarConfig"))
                    )
                    trySend(user)
                } else {
                    trySend(null)
                }
            }
            awaitClose {
                profileRegistration.remove()
            }
            return@callbackFlow
        }

        val docRef = usersCollection.document(userId.trim())
        val registration = docRef.addSnapshotListener { snapshot, error ->
            if (error != null) {
                trySend(null)
                return@addSnapshotListener
            }

            if (snapshot != null && snapshot.exists()) {
                try {
                    val rawAvatar = snapshot.get("avatarConfig")
                    val avatarConfig = rawAvatar?.let { decodeAvatarConfig(it) }
                    val parsed = snapshot.toObject(User::class.java)
                    val user = parsed?.copy(
                        id = snapshot.id,
                        bio = parsed.bio.trim(),
                        avatarConfig = avatarConfig ?: parsed.avatarConfig
                    )
                    trySend(user)
                } catch (_: Exception) {
                    trySend(null)
                }
            } else {
                trySend(null)
            }
        }
        awaitClose { registration.remove() }
    }.catch { emit(null) }

    /**
     * Fetches the authoritative relationship generation from the server canonical master document
     * at `users/{actorUid}/relationships/{targetAnonId}`.
     *
     * Returns:
     * - Success(generation) if the relationship document exists and has a valid non-negative integer generation.
     * - Success(0L) if the relationship document does NOT exist (Case A initial generation).
     * - Failure(DataCorruption) if the document exists but generation is missing, invalid type, negative, or unsupported numeric representation.
     * - Failure(exception) if the server cannot be reached, network is unavailable, or auth fails.
     */
    suspend fun fetchAuthoritativeRelationshipGeneration(
        actorUid: String,
        targetAnonId: String
    ): Result<Long> = withContext(Dispatchers.IO) {
        val aId = actorUid.trim()
        val tId = targetAnonId.trim()
        if (aId.isBlank() || tId.isBlank()) {
            return@withContext Result.failure(AppError.InvalidInput("User IDs cannot be blank"))
        }
        if (aId == tId) {
            return@withContext Result.failure(AppError.InvalidInput("Cannot resonate with yourself"))
        }

        try {
            val relDocRef = usersCollection.document(aId)
                .collection("relationships")
                .document(tId)
            val snapshot = relDocRef.get(Source.SERVER).await()
            if (!snapshot.exists()) {
                Result.success(0L)
            } else if (!snapshot.contains("generation") || snapshot.get("generation") == null) {
                Result.failure(AppError.DataCorruption("Relationship document exists but generation field is missing"))
            } else {
                val rawVal = snapshot.get("generation")
                when (rawVal) {
                    is Number -> {
                        val doubleVal = rawVal.toDouble()
                        val longVal = rawVal.toLong()
                        if (doubleVal != longVal.toDouble()) {
                            Result.failure(
                                AppError.DataCorruption("Relationship generation has unsupported numeric representation: $rawVal")
                            )
                        } else if (longVal < 0L) {
                            Result.failure(
                                AppError.DataCorruption("Relationship generation cannot be negative: $longVal")
                            )
                        } else {
                            Result.success(longVal)
                        }
                    }
                    else -> {
                        Result.failure(
                            AppError.DataCorruption("Relationship generation has invalid type: ${rawVal?.javaClass?.simpleName ?: "null"}")
                        )
                    }
                }
            }
        } catch (e: Exception) {
            diagnosticLogger.error(
                DiagnosticCategory.RESONANCE,
                "FETCH_RELATIONSHIP_GENERATION_FAILED",
                mapOf("actorUid" to aId, "targetAnonId" to tId),
                e
            )
            Result.failure(e)
        }
    }

    /**
     * Establishes a resonance relationship between two presences atomically.
     * PUBLIC API: Used by ViewModels. Enqueues interaction if unified queue is enabled.
     */
    suspend fun resonateWithUser(
        currentUserId: String,
        targetUserId: String,
        expectedBaseGeneration: Long
    ): Result<Unit> = withContext(Dispatchers.IO) {
        val cId = currentUserId.trim()
        val tId = targetUserId.trim()
        if (cId.isBlank() || tId.isBlank()) {
            return@withContext Result.failure(AppError.InvalidInput("User IDs cannot be blank"))
        }
        if (cId == tId) return@withContext Result.failure(Exception("Cannot resonate with yourself"))

        try {
            val pending = PendingInteractionEntity(
                userId = cId,
                artifactId = tId, // Using artifactId field for targetUserId
                interactionType = InteractionType.FOLLOW,
                action = InteractionAction.ADD,
                metadata = cId,
                expectedBaseGeneration = expectedBaseGeneration
            )
            pendingInteractionDao.get().replacePendingInteraction(pending)
            InteractionSyncWorker.enqueue(context)
            
            diagnosticLogger.info(DiagnosticCategory.RESONANCE, "FOLLOW_QUEUED", mapOf("targetUserId" to tId, "expectedBaseGeneration" to expectedBaseGeneration))
            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.RESONANCE, "FOLLOW_QUEUE_FAILED", mapOf("targetUserId" to tId), e)
            Result.failure(e)
        }
    }

    /**
     * Removes a resonance relationship between two presences atomically.
     * PUBLIC API: Used by ViewModels. Enqueues interaction if unified queue is enabled.
     */
    suspend fun stopResonatingWithUser(
        currentUserId: String,
        targetUserId: String,
        expectedBaseGeneration: Long
    ): Result<Unit> = withContext(Dispatchers.IO) {
        val cId = currentUserId.trim()
        val tId = targetUserId.trim()
        if (cId.isBlank() || tId.isBlank()) {
            return@withContext Result.failure(AppError.InvalidInput("User IDs cannot be blank"))
        }
        if (cId == tId) return@withContext Result.failure(Exception("Cannot resonate with yourself"))

        try {
            stopFollowIntentObservation(tId)
            cancelFollowRetryTimer(cId, tId)
            InteractionSyncWorker.cancelDelayedWork(context, cId, tId)

            val pending = PendingInteractionEntity(
                userId = cId,
                artifactId = tId,
                interactionType = InteractionType.FOLLOW,
                action = InteractionAction.REMOVE,
                metadata = cId,
                expectedBaseGeneration = expectedBaseGeneration
            )
            pendingInteractionDao.get().replacePendingInteraction(pending)
            InteractionSyncWorker.enqueue(context)
            
            diagnosticLogger.info(DiagnosticCategory.RESONANCE, "UNFOLLOW_QUEUED", mapOf("targetUserId" to tId, "expectedBaseGeneration" to expectedBaseGeneration))
            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.RESONANCE, "UNFOLLOW_QUEUE_FAILED", mapOf("targetUserId" to tId), e)
            Result.failure(e)
        }
    }

    /**
     * Internal synchronization method for follow.
     * INTERNAL SYNC API: Intended exclusively for InteractionSyncWorker.
     * Performs direct Firestore write without enqueuing. Sets explicit status = PENDING.
     */
    internal suspend fun syncFollowToFirestore(currentUserId: String, targetAnonymousId: String): Result<Unit> = withContext(Dispatchers.IO) {
        val cId = currentUserId.trim()
        val tId = targetAnonymousId.trim()
        if (cId.isBlank() || tId.isBlank()) {
            return@withContext Result.failure(AppError.InvalidInput("User IDs cannot be blank"))
        }

        try {
            val intentRef = usersCollection.document(cId)
                .collection("private").document("intents")
                .collection("follow").document(tId)

            intentRef.set(mapOf(
                "targetAnonymousId" to tId,
                "action" to "FOLLOW",
                "status" to "PENDING",
                "createdAt" to FieldValue.serverTimestamp(),
                "timestamp" to FieldValue.serverTimestamp(),
                "version" to 1
            )).await()

            diagnosticLogger.info(DiagnosticCategory.RESONANCE, "FOLLOW_INTENT_CREATED", mapOf("targetAnonymousId" to tId))
            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.RESONANCE, "FOLLOW_INTENT_WRITE_FAILED", mapOf("targetAnonymousId" to tId), e)
            Result.failure(e)
        }
    }

    open suspend fun observeFollowIntentStatus(userId: String, targetAnonymousId: String) {
        if (userId.isEmpty() || targetAnonymousId.isEmpty()) return
        if (activeFollowIntentListeners.containsKey(targetAnonymousId)) return

        val currentAuthUid = authRepository.get().currentUserId
        if (currentAuthUid != userId) return

        val docRef = usersCollection.document(userId)
            .collection("private").document("intents")
            .collection("follow").document(targetAnonymousId)

        val listenerRegistration = docRef.addSnapshotListener { snapshot, error ->
            if (error != null) {
                diagnosticLogger.warn(
                    DiagnosticCategory.RESONANCE,
                    "FOLLOW_INTENT_LISTEN_ERROR",
                    mapOf("targetAnonymousId" to targetAnonymousId, "error" to (error.message ?: ""))
                )
                return@addSnapshotListener
            }

            if (snapshot == null || !snapshot.exists()) {
                diagnosticLogger.info(
                    DiagnosticCategory.RESONANCE,
                    "FOLLOW_INTENT_DOC_REMOVED",
                    mapOf("targetAnonymousId" to targetAnonymousId)
                )
                stopFollowIntentObservation(targetAnonymousId)
                cancelFollowRetryTimer(userId, targetAnonymousId)
                InteractionSyncWorker.cancelDelayedWork(context, userId, targetAnonymousId)
                return@addSnapshotListener
            }

            val status = snapshot.getString("status") ?: "PENDING"
            repositoryScope.launch {
                handleFollowIntentSnapshotUpdate(userId, targetAnonymousId, status, snapshot)
            }
        }

        activeFollowIntentListeners[targetAnonymousId] = listenerRegistration
    }

    fun stopFollowIntentObservation(targetAnonymousId: String) {
        activeFollowIntentListeners.remove(targetAnonymousId)?.remove()
        activeFollowRetryTimerJobs.keys.filter { it.endsWith("_$targetAnonymousId") || it == targetAnonymousId }.forEach { k ->
            activeFollowRetryTimerJobs.remove(k)?.cancel()
        }
    }

    private suspend fun handleFollowIntentSnapshotUpdate(
        userId: String,
        targetAnonymousId: String,
        status: String,
        snapshot: DocumentSnapshot
    ) {
        if (authRepository.get().currentUserId != userId) {
            stopFollowIntentObservation(targetAnonymousId)
            cancelFollowRetryTimer(userId, targetAnonymousId)
            return
        }

        val pendingList = pendingInteractionDao.get().getPendingByType(
            artifactId = targetAnonymousId,
            userId = userId,
            type = InteractionType.FOLLOW
        )

        val matchingInteraction = pendingList.firstOrNull { it.action == InteractionAction.ADD }

        when (status) {
            "PROCESSED" -> {
                diagnosticLogger.info(
                    DiagnosticCategory.RESONANCE,
                    "FOLLOW_INTENT_PROCESSED_SUCCESS",
                    mapOf("targetAnonymousId" to targetAnonymousId)
                )
                stopFollowIntentObservation(targetAnonymousId)
                cancelFollowRetryTimer(userId, targetAnonymousId)
                InteractionSyncWorker.cancelDelayedWork(context, userId, targetAnonymousId)
                if (matchingInteraction != null) {
                    pendingInteractionDao.get().delete(matchingInteraction)
                }
            }

            "RATE_LIMITED" -> {
                val rateLimitResetAt = snapshot.getLong("rateLimitResetAt")
                val waitTimeMs = snapshot.getLong("waitTimeMs") ?: 0L

                diagnosticLogger.warn(
                    DiagnosticCategory.RESONANCE,
                    "FOLLOW_INTENT_RATE_LIMITED",
                    mapOf("targetAnonymousId" to targetAnonymousId, "resetAt" to (rateLimitResetAt ?: 0L), "waitTimeMs" to waitTimeMs)
                )

                if (matchingInteraction != null) {
                    val updatedInteraction = matchingInteraction.copy(
                        lastError = "RATE_LIMITED: wait $waitTimeMs ms"
                    )
                    pendingInteractionDao.get().insert(updatedInteraction)
                }

                if (rateLimitResetAt != null && rateLimitResetAt > 0) {
                    val delayMs = maxOf(0L, rateLimitResetAt - System.currentTimeMillis())
                    InteractionSyncWorker.enqueueDelayed(context, delayMs, userId = userId, targetId = targetAnonymousId)
                    if (delayMs > 0) {
                        scheduleFollowRetryTimer(userId, targetAnonymousId, delayMs)
                    } else {
                        val lastRetryReq = snapshot.getLong("clientRetryRequestedAt") ?: 0L
                        if (!snapshot.metadata.hasPendingWrites() && lastRetryReq < rateLimitResetAt) {
                            requestFollowRetry(userId, targetAnonymousId)
                        }
                    }
                }
            }

            "REJECTED_NOT_FOUND", "REJECTED_UNAUTHORIZED", "REJECTED_INVALID" -> {
                val rejectionReason = snapshot.getString("rejectionReason") ?: "Follow intent rejected: $status"
                diagnosticLogger.error(
                    DiagnosticCategory.RESONANCE,
                    "FOLLOW_INTENT_TERMINAL_REJECTION",
                    mapOf("targetAnonymousId" to targetAnonymousId, "status" to status, "reason" to rejectionReason),
                    null
                )
                stopFollowIntentObservation(targetAnonymousId)
                cancelFollowRetryTimer(userId, targetAnonymousId)
                InteractionSyncWorker.cancelDelayedWork(context, userId, targetAnonymousId)

                if (matchingInteraction != null) {
                    val dlqEntry = DeadLetterInteractionEntity(
                        userId = userId,
                        originalId = matchingInteraction.id,
                        artifactId = targetAnonymousId,
                        interactionType = InteractionType.FOLLOW,
                        action = matchingInteraction.action,
                        metadata = matchingInteraction.metadata,
                        createdAt = matchingInteraction.createdAt,
                        correlationId = matchingInteraction.correlationId,
                        failureReason = rejectionReason,
                        failureType = status,
                        retryCount = matchingInteraction.retryCount
                    )
                    try {
                        deadLetterInteractionDao.get().moveToDeadLetter(dlqEntry, matchingInteraction)
                    } catch (_: Exception) {
                        pendingInteractionDao.get().delete(matchingInteraction)
                    }
                }
            }

            "PENDING" -> {
                // Awaiting backend processing
            }
        }
    }

    open suspend fun requestFollowRetry(userId: String, targetAnonymousId: String): Result<Unit> = withContext(Dispatchers.IO) {
        if (userId.isEmpty() || targetAnonymousId.isEmpty()) return@withContext Result.failure(AppError.Unauthenticated())

        val currentAuthUid = authRepository.get().currentUserId
        if (currentAuthUid != userId) return@withContext Result.failure(AppError.Unauthenticated("Auth UID mismatch"))

        try {
            val docRef = usersCollection.document(userId)
                .collection("private").document("intents")
                .collection("follow").document(targetAnonymousId)

            val snapshot = try {
                docRef.get(Source.SERVER).await()
            } catch (_: Exception) {
                try {
                    docRef.get(Source.CACHE).await()
                } catch (_: Exception) {
                    null
                }
            }

            if (snapshot == null || !snapshot.exists()) {
                return@withContext Result.failure(AppError.NotFound("FollowIntent", targetAnonymousId))
            }

            val status = snapshot.getString("status")
            if (status != "RATE_LIMITED") {
                diagnosticLogger.info(
                    DiagnosticCategory.RESONANCE,
                    "FOLLOW_RETRY_SKIPPED_NOT_RATE_LIMITED",
                    mapOf("targetAnonymousId" to targetAnonymousId, "status" to (status ?: "null"))
                )
                return@withContext Result.success(Unit)
            }

            val oldClientRetry = snapshot.getLong("clientRetryRequestedAt")
            val lastConsumed = snapshot.getLong("lastConsumedRetryAt")
            val rateLimitResetAt = snapshot.getLong("rateLimitResetAt")

            val baseTime = rateLimitResetAt ?: System.currentTimeMillis()
            val lastReq = maxOf(oldClientRetry ?: 0L, lastConsumed ?: 0L)
            val retryTimestamp = maxOf(System.currentTimeMillis(), maxOf(baseTime, lastReq + 1L))

            docRef.update("clientRetryRequestedAt", retryTimestamp).await()

            diagnosticLogger.info(
                DiagnosticCategory.RESONANCE,
                "FOLLOW_RETRY_REQUESTED_SUCCESS",
                mapOf("targetAnonymousId" to targetAnonymousId, "retryTimestamp" to retryTimestamp)
            )

            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(
                DiagnosticCategory.RESONANCE,
                "FOLLOW_RETRY_REQUEST_FAILED",
                mapOf("targetAnonymousId" to targetAnonymousId),
                e
            )
            Result.failure(AppError.from(e))
        }
    }

    open suspend fun syncPendingFollowIntents(userId: String) = withContext(Dispatchers.IO) {
        if (userId.isEmpty()) return@withContext
        val currentAuthUid = authRepository.get().currentUserId
        if (currentAuthUid != userId) return@withContext

        val pendingList = pendingInteractionDao.get().getPendingForUser(userId)
        val pendingFollows = pendingList.filter {
            it.interactionType == InteractionType.FOLLOW && it.action == InteractionAction.ADD
        }

        for (interaction in pendingFollows) {
            val targetAnonId = interaction.artifactId
            val docRef = usersCollection.document(userId)
                .collection("private").document("intents")
                .collection("follow").document(targetAnonId)

            val snapshot = try {
                docRef.get(Source.SERVER).await()
            } catch (_: Exception) {
                try {
                    docRef.get(Source.CACHE).await()
                } catch (_: Exception) {
                    null
                }
            }

            if (snapshot != null && snapshot.exists()) {
                val status = snapshot.getString("status") ?: "PENDING"
                if (status == "PROCESSED") {
                    stopFollowIntentObservation(targetAnonId)
                    cancelFollowRetryTimer(userId, targetAnonId)
                    InteractionSyncWorker.cancelDelayedWork(context, userId, targetAnonId)
                    pendingInteractionDao.get().delete(interaction)
                } else if (status == "RATE_LIMITED") {
                    val rateLimitResetAt = snapshot.getLong("rateLimitResetAt") ?: 0L
                    val delayMs = maxOf(0L, rateLimitResetAt - System.currentTimeMillis())
                    if (delayMs == 0L) {
                        val lastRetryReq = snapshot.getLong("clientRetryRequestedAt") ?: 0L
                        if (!snapshot.metadata.hasPendingWrites() && lastRetryReq < rateLimitResetAt) {
                            requestFollowRetry(userId, targetAnonId)
                        }
                    } else {
                        InteractionSyncWorker.enqueueDelayed(context, delayMs, userId = userId, targetId = targetAnonId)
                        scheduleFollowRetryTimer(userId, targetAnonId, delayMs)
                    }
                    observeFollowIntentStatus(userId, targetAnonId)
                } else if (status == "PENDING") {
                    observeFollowIntentStatus(userId, targetAnonId)
                }
            }
        }
    }

    /**
     * Internal synchronization method for unfollow.
     * INTERNAL SYNC API: Intended exclusively for InteractionSyncWorker.
     * Performs direct Firestore write without enqueuing.
     */
    internal suspend fun syncUnfollowFromFirestore(currentUserId: String, targetAnonymousId: String): Result<Unit> = withContext(Dispatchers.IO) {
        val cId = currentUserId.trim()
        val tId = targetAnonymousId.trim()
        if (cId.isBlank() || tId.isBlank()) {
            return@withContext Result.failure(AppError.InvalidInput("User IDs cannot be blank"))
        }

        try {
            stopFollowIntentObservation(tId)
            cancelFollowRetryTimer(cId, tId)
            InteractionSyncWorker.cancelDelayedWork(context, cId, tId)

            val intentRef = usersCollection.document(cId)
                .collection("private").document("intents")
                .collection("follow").document(tId)

            intentRef.delete().await()

            diagnosticLogger.info(DiagnosticCategory.RESONANCE, "FOLLOW_INTENT_REMOVED", mapOf("targetAnonymousId" to tId))
            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.RESONANCE, "FOLLOW_INTENT_REMOVE_FAILED", mapOf("targetAnonymousId" to tId), e)
            Result.failure(e)
        }
    }

    /**
     * Streams the resonance relationship status between two users.
     * Upgraded to be fully reactive across both modern and legacy collections.
     */
    fun observeIsResonating(currentUserId: String, targetPersonaId: String): Flow<Boolean> {
        if (currentUserId.isBlank() || targetPersonaId.isBlank()) {
            return flowOf(value = false)
        }

        val cId = currentUserId.trim()
        val tId = targetPersonaId.trim()

        val modernRef = usersCollection.document(cId)
            .collection("resonance_out").document(tId)

        val legacyRef = usersCollection.document(cId)
            .collection("following").document(tId)

        val intentRef = usersCollection.document(cId)
            .collection("private").document("intents")
            .collection("follow").document(tId)

        val pendingFlow = pendingInteractionDao.get().observePendingForArtifact(tId, cId)

        return combine(
            observeDocumentExists(modernRef),
            observeDocumentExists(legacyRef),
            observeDocumentExists(intentRef),
            pendingFlow
        ) { modern, legacy, intent, pendingList ->
            val followPending = pendingList.filter { it.interactionType == InteractionType.FOLLOW }
            val pendingAdd = followPending.any { it.action == InteractionAction.ADD }
            val pendingRemove = followPending.any { it.action == InteractionAction.REMOVE }

            when {
                pendingAdd -> true
                pendingRemove -> false
                else -> modern || legacy || intent
            }
        }
    }

    fun observeResonatingWithIds(userId: String): Flow<Set<String>> {
        if (userId.isBlank()) return flowOf(emptySet())
        
        val modernRef = usersCollection.document(userId).collection("resonance_out")
        val legacyRef = usersCollection.document(userId).collection("following")
        
        return combine(
            observeCollectionIds(modernRef),
            observeCollectionIds(legacyRef)
        ) { modern, legacy ->
            modern + legacy
        }
    }

    private fun observeCollectionIds(collectionRef: CollectionReference): Flow<Set<String>> = callbackFlow {
        val subscription = collectionRef.addSnapshotListener { snapshot, error ->
            if (error != null) {
                close(error)
                return@addSnapshotListener
            }
            val ids = snapshot?.documents?.map { it.id }?.toSet() ?: emptySet()
            trySend(ids)
        }
        awaitClose { subscription.remove() }
    }

    private fun observeDocumentExists(docRef: DocumentReference): Flow<Boolean> = callbackFlow {
        diagnosticLogger.info(
            DiagnosticCategory.FIRESTORE,
            "FIRESTORE_LISTENER_REGISTERED",
            mapOf(
                "path" to docRef.path,
                "uid" to (auth.currentUser?.uid ?: "null"),
                "thread" to Thread.currentThread().name,
                "timestamp" to System.currentTimeMillis()
            )
        )

        val registration = docRef.addSnapshotListener { snapshot, error ->
            if (error != null) {
                diagnosticLogger.error(
                    DiagnosticCategory.FIRESTORE,
                    "SNAPSHOT_CALLBACK",
                    mapOf(
                        "path" to docRef.path,
                        "type" to "ERROR",
                        "code" to error.code.name,
                        "message" to (error.message ?: ""),
                        "cause" to (error.cause?.toString() ?: "null"),
                        "timestamp" to System.currentTimeMillis()
                    ),
                    error
                )
                // HARDENING: Do not crash or hang on error (e.g. Permission Denied)
                // Just assume document doesn't exist/isn't accessible
                trySend(element = false)
                return@addSnapshotListener
            }

            diagnosticLogger.info(
                DiagnosticCategory.FIRESTORE,
                "SNAPSHOT_CALLBACK",
                mapOf(
                    "path" to docRef.path,
                    "type" to "SUCCESS",
                    "exists" to (snapshot?.exists() ?: false),
                    "timestamp" to System.currentTimeMillis()
                )
            )

            trySend(element = snapshot?.exists() ?: false)
        }
        awaitClose { 
            diagnosticLogger.info(DiagnosticCategory.FIRESTORE, "LISTENER_TERMINATED", mapOf("path" to docRef.path, "timestamp" to System.currentTimeMillis()))
            registration.remove() 
        }
    }

    /**
     * Checks if the current user is resonating with the target user.
     */
    suspend fun isResonating(currentUserId: String, targetUserId: String): Boolean {
        if (currentUserId.isBlank() || targetUserId.isBlank()) return false
        return try {
            val doc = usersCollection.document(currentUserId.trim())
                .collection("resonance_out").document(targetUserId.trim())
                .get().await()
            if (doc.exists()) return true
            
            // Fallback to legacy
            usersCollection.document(currentUserId.trim())
                .collection("following").document(targetUserId.trim())
                .get().await().exists()
        } catch (_: Exception) {
            false
        }
    }

    suspend fun updateSigilConfig(userId: String, config: SigilConfig): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            // SELF-HEALING: Ensure profile exists before update
            registrationCoordinator.get().ensureProfileExists()

            val userRef = usersCollection.document(userId)
            val userSnapshot = userRef.get().await()
            val user = userSnapshot.toObject(User::class.java)?.copy(id = userSnapshot.id)
                ?: return@withContext Result.failure(AppError.NotFound("User", userId))
            
            val isWithinWindow = identityProtectionPolicy.isWithinWindow(user.identityMetadata.lastIdentityChangeAt)
            val newCount = if (isWithinWindow) user.identityMetadata.identityChangeCount30Days + 1 else 1

            val newSigil = UsernameGenerator.deriveSigil(config.seed.ifBlank { user.anonymousId.ifBlank { userId } })

            userRef.update(
                mapOf(
                    "sigilConfig" to config,
                    "sigilSeed" to config.seed,
                    "anonymousSigil" to newSigil,
                    "usernameUpdatedAt" to FieldValue.serverTimestamp(),
                    "identityMetadata.lastIdentityChangeAt" to FieldValue.serverTimestamp(),
                    "identityMetadata.identityChangeCount30Days" to newCount,
                    "identityMetadata.identityResetVersion" to FieldValue.increment(1) // Trigger backend propagation
                )
            ).await()

            // Update cache
            val targetUserId = userId.trim()
            getCachedProfile(targetUserId)?.let { cached ->
                val updated = cached.copy(
                    sigilConfig = config,
                    sigilSeed = config.seed,
                    anonymousSigil = newSigil
                )
                insertProfilePreservingProgression(updated)
            }

            diagnosticLogger.info(DiagnosticCategory.AUTH, "SIGIL_CONFIG_UPDATED", mapOf(LogKeys.USER_ID to userId))
            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "SIGIL_CONFIG_UPDATE_FAILED", mapOf(LogKeys.USER_ID to userId), e)
            Result.failure(AppError.from(e))
        }
    }

    /**
     * Updates the user's avatar configuration using offline-first persistence:
     * 1. Validates the expected authenticated UID.
     * 2. Sanitizes the avatar configuration using the canonical asset validator.
     * 3. Promptly issues the Firestore write to the local mutation queue without awaiting remote acknowledgement.
     * 4. Updates DataStore through UserSessionManager if provided.
     * 5. Updates Room cache while strictly preserving progression counters.
     */
    suspend fun updateAvatarConfig(
        userId: String,
        config: AvatarConfiguration?,
        sessionManager: UserSessionManager? = null
    ): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val targetUserId = userId.trim()
            val currentUid = auth.currentUser?.uid ?: authRepository.get().currentUserId
            if (targetUserId.isBlank() || targetUserId != currentUid) {
                diagnosticLogger.warn(
                    DiagnosticCategory.AUTH,
                    "AVATAR_UPDATE_UNAUTHORIZED",
                    mapOf("targetUserId" to targetUserId, "currentUid" to currentUid)
                )
                return@withContext Result.failure(AppError.Unauthenticated("Account ownership mismatch"))
            }

            val sanitized = config?.withSafeFallbacks(DefaultAvatarAssetValidator)

            // 1. Issue Firestore write promptly to local write queue without awaiting remote acknowledgement
            val userRef = usersCollection.document(targetUserId)
            val updateData: Map<String, Any> = if (sanitized != null) {
                mapOf(
                    "avatarConfig" to mapOf(
                        "version" to sanitized.version,
                        "faceShape" to sanitized.faceShape,
                        "skinTone" to sanitized.skinTone,
                        "hairStyle" to sanitized.hairStyle,
                        "hairColor" to sanitized.hairColor,
                        "eyeStyle" to sanitized.eyeStyle,
                        "eyebrowStyle" to sanitized.eyebrowStyle,
                        "noseStyle" to sanitized.noseStyle,
                        "mouthStyle" to sanitized.mouthStyle,
                        "accessory" to sanitized.accessory,
                        "background" to sanitized.background
                    )
                )
            } else {
                mapOf("avatarConfig" to FieldValue.delete())
            }

            try {
                userRef.set(updateData, SetOptions.merge())
                    .addOnSuccessListener {
                        diagnosticLogger.info(
                            DiagnosticCategory.FIRESTORE,
                            "AVATAR_REMOTE_SYNC_ACKNOWLEDGED",
                            mapOf(LogKeys.USER_ID to targetUserId)
                        )
                    }
                    .addOnFailureListener { e ->
                        diagnosticLogger.error(
                            DiagnosticCategory.FIRESTORE,
                            "AVATAR_REMOTE_SYNC_FAILED",
                            mapOf(LogKeys.USER_ID to targetUserId),
                            e
                        )
                    }
            } catch (e: Exception) {
                diagnosticLogger.error(
                    DiagnosticCategory.FIRESTORE,
                    "AVATAR_LOCAL_WRITE_FAILED",
                    mapOf(LogKeys.USER_ID to targetUserId),
                    e
                )
                return@withContext Result.failure(AppError.from(e))
            }

            // 2. Update DataStore through sessionManager
            sessionManager?.updateAvatarConfig(sanitized, expectedUid = targetUserId)

            // 3. Update Room cache preserving progression counters
            val cached = getCachedProfile(targetUserId)
            val updatedUser = cached?.copy(avatarConfig = sanitized)
                ?: User(id = targetUserId, anonymousId = targetUserId, avatarConfig = sanitized)
            insertProfilePreservingProgression(updatedUser)

            diagnosticLogger.info(DiagnosticCategory.AUTH, "AVATAR_CONFIG_SAVED_LOCALLY", mapOf(LogKeys.USER_ID to targetUserId))
            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.AUTH, "AVATAR_CONFIG_UPDATE_FAILED", mapOf(LogKeys.USER_ID to userId), e)
            Result.failure(AppError.from(e))
        }
    }

    /**
     * Updates the owner's public bio on their authoritative users/{uid} document.
     * - Updates ONLY the `bio` field without modifying identity metadata or unrelated fields.
     * - Allows empty string `""` to remove the bio.
     * - Rejects concurrent duplicate submissions via [bioUpdateMutex].
     * - Updates Room cache and DataStore session cache only after Firestore persistence succeeds.
     */
    suspend fun updateBio(
        userId: String,
        rawBio: String,
        sessionManager: UserSessionManager? = null,
    ): Result<String> = withContext(Dispatchers.IO) {
        val targetUserId = userId.trim()
        val currentUid = auth.currentUser?.uid ?: authRepository.get().currentUserId
        if (targetUserId.isBlank() || targetUserId != currentUid) {
            diagnosticLogger.warn(
                DiagnosticCategory.AUTH,
                "BIO_UPDATE_UNAUTHORIZED",
                mapOf("targetUserId" to targetUserId, "currentUid" to currentUid)
            )
            return@withContext Result.failure(AppError.Unauthenticated("Account ownership mismatch"))
        }

        val validation = BioValidator().validate(rawBio)
        if (!validation.isValid) {
            return@withContext Result.failure(
                AppError.InvalidInput(validation.errorMessage ?: "Invalid bio")
            )
        }
        val sanitizedBio = validation.sanitizedBio

        if (!bioUpdateMutex.tryLock()) {
            return@withContext Result.failure(
                AppError.InvalidInput("Bio update already in progress")
            )
        }

        try {
            val userRef = usersCollection.document(targetUserId)
            userRef.update(mapOf("bio" to sanitizedBio)).await()

            // Refresh or update local Room cache preserving progression counters and all unrelated fields
            val cached = getCachedProfile(targetUserId)
            if (cached != null) {
                insertProfilePreservingProgression(cached.copy(bio = sanitizedBio))
            } else {
                val snapshot = runCatching { userRef.get().await() }.getOrNull()
                if (snapshot != null && snapshot.exists()) {
                    val authoritative = snapshot.toObject(User::class.java)?.copy(
                        id = snapshot.id,
                        bio = sanitizedBio
                    )
                    if (authoritative != null && authoritative.anonymousId.isNotBlank()) {
                        insertProfilePreservingProgression(authoritative)
                    }
                }
            }

            // Update DataStore session cache if available
            val effectiveSessionManager = sessionManager ?: userSessionManager?.get()
            effectiveSessionManager?.updateBio(sanitizedBio, expectedUid = targetUserId)

            diagnosticLogger.info(
                DiagnosticCategory.PROFILE,
                "BIO_UPDATED",
                mapOf(LogKeys.USER_ID to targetUserId, "isRemoved" to sanitizedBio.isEmpty())
            )
            Result.success(sanitizedBio)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            diagnosticLogger.error(
                DiagnosticCategory.FIRESTORE,
                "BIO_UPDATE_FAILED",
                mapOf(LogKeys.USER_ID to targetUserId),
                e
            )
            Result.failure(AppError.from(e))
        } finally {
            bioUpdateMutex.unlock()
        }
    }

    /**
     * Fetches a paginated list of users who are either "resonators" (resonance_in)
     * or being "resonated with" (resonance_out) by the target user.
     * Uses anonymous personas for public decoupling.
     */
    suspend fun getResonanceUsers(
        userId: String, // This may be UID (self) or anonymousId (others)
        type: String, // "resonance_in" or "resonance_out"
        limit: Int = 20,
        lastVisible: Any? = null
    ): Result<Pair<List<User>, Any?>> {
        return withContext(Dispatchers.IO) {
            try {
                val currentUid = auth.currentUser?.uid ?: ""
                val ownProfile = userDao.get().getProfile(currentUid)
                val isSelf = (userId == currentUid) || (ownProfile != null && userId == ownProfile.anonymousId)

                if (isSelf && currentUid.isNotEmpty()) {
                    // OWN SOCIAL GRAPH: Direct Firestore query authorized for owner
                    var query = usersCollection.document(currentUid).collection(type)
                        .orderBy("createdAt", Query.Direction.DESCENDING)
                        .limit(limit.toLong())

                    val docCursor = lastVisible as? DocumentSnapshot
                    docCursor?.let { query = query.startAfter(it) }

                    val snapshot = query.get().await()
                    if (snapshot.isEmpty) return@withContext Result.success(emptyList<User>() to null)

                    val personaIds = snapshot.documents.map { it.id }
                    val users = mutableListOf<User>()
                    for (chunk in personaIds.chunked(10)) {
                        val profileSnapshot = firestore.collection("profiles")
                            .whereIn(FieldPath.documentId(), chunk).get().await()

                        users.addAll(profileSnapshot.documents.mapNotNull { doc ->
                            User(
                                id = doc.id,
                                anonymousId = doc.id,
                                anonymousName = doc.getString("name") ?: "quiet presence",
                                anonymousSigil = doc.getString("sigil") ?: "",
                                sigilSeed = doc.getString("sigilSeed") ?: "",
                                sigilColor = doc.getString("sigilColor") ?: "#FFD700",
                                bio = doc.getString("bio")?.trim() ?: "",
                                artifactsCount = doc.getLong("artifactsCount") ?: 0L,
                                resonanceInCount = doc.getLong("resonanceInCount") ?: 0L,
                                resonanceOutCount = doc.getLong("resonanceOutCount") ?: 0L,
                                followersCount = doc.getLong("followersCount") ?: 0L,
                                followingCount = doc.getLong("followingCount") ?: 0L,
                                avatarConfig = decodeAvatarConfig(doc.get("avatarConfig"))
                            )
                        })
                    }

                    val orderedUsers = personaIds.mapNotNull { id -> users.find { it.anonymousId == id } }
                    return@withContext Result.success(orderedUsers to snapshot.documents.lastOrNull())
                }

                // ANOTHER USER'S PUBLIC SOCIAL GRAPH: Server-mediated Callable Function
                val pageToken = lastVisible as? String
                val payload = mapOf(
                    "targetPersonaId" to userId,
                    "type" to type,
                    "limit" to limit,
                    "pageToken" to pageToken
                )

                val callResult = functions.get().getHttpsCallable("getPublicResonators").call(payload).await()
                val data = callResult.data as? Map<*, *> 
                    ?: return@withContext Result.success(emptyList<User>() to null)

                val usersList = (data["users"] as? List<*>)?.mapNotNull { raw ->
                    val map = raw as? Map<*, *> ?: return@mapNotNull null
                    val id = map["id"] as? String ?: return@mapNotNull null
                    User(
                        id = id,
                        anonymousId = map["anonymousId"] as? String ?: id,
                        anonymousName = map["anonymousName"] as? String ?: "quiet presence",
                        anonymousSigil = map["anonymousSigil"] as? String ?: "",
                        sigilSeed = map["sigilSeed"] as? String ?: "",
                        sigilColor = map["sigilColor"] as? String ?: "#FFD700",
                        bio = (map["bio"] as? String)?.trim() ?: "",
                        artifactsCount = (map["artifactsCount"] as? Number)?.toLong() ?: 0L,
                        resonanceInCount = (map["resonanceInCount"] as? Number)?.toLong() ?: 0L,
                        resonanceOutCount = (map["resonanceOutCount"] as? Number)?.toLong() ?: 0L,
                        followersCount = (map["followersCount"] as? Number)?.toLong() ?: 0L,
                        followingCount = (map["followingCount"] as? Number)?.toLong() ?: 0L,
                        avatarConfig = decodeAvatarConfig(map["avatarConfig"])
                    )
                } ?: emptyList()

                val nextPageToken = data["nextPageToken"] as? String
                Result.success(usersList to nextPageToken)
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "RESONANCE_USERS_FETCH_FAILED", mapOf(LogKeys.USER_ID to userId, "type" to type), e)
                Result.failure(e)
            }
        }
    }

    /**
     * Fetches a paginated list of users who resonated with a specific artifact.
     * Sanitized: Maps authorAnonymousId to public profile documents.
     */
    suspend fun getArtifactResonators(
        artifactId: String,
        isOwner: Boolean = false,
        limit: Int = 20,
        lastVisible: DocumentSnapshot? = null
    ): Result<Pair<List<User>, DocumentSnapshot?>> {
        return withContext(Dispatchers.IO) {
            try {
                var query = firestore.collection("artifact_reactions")
                    .whereEqualTo("artifactId", artifactId)
                    .orderBy("createdAt", Query.Direction.DESCENDING)
                    .limit(limit.toLong())

                lastVisible?.let { query = query.startAfter(it) }

                val snapshot = query.get().await()
                if (snapshot.isEmpty) return@withContext Result.success(emptyList<User>() to null)

                // Extract unique anonymousIds
                val personaIds = snapshot.documents.mapNotNull { it.getString("authorAnonymousId") }.distinct()
                
                if (personaIds.isEmpty()) {
                    return@withContext Result.success(emptyList<User>() to snapshot.documents.lastOrNull())
                }

                // Batch fetch from 'profiles'
                val users = mutableListOf<User>()
                for (chunk in personaIds.chunked(10)) {
                    val profileSnapshot = firestore.collection("profiles")
                        .whereIn(FieldPath.documentId(), chunk).get().await()
                    
                    val foundUsers = profileSnapshot.documents.mapNotNull { doc ->
                        User(
                            id = doc.id,
                            anonymousId = doc.id,
                            anonymousName = doc.getString("name") ?: "quiet presence",
                            anonymousSigil = doc.getString("sigil") ?: "",
                            sigilSeed = doc.getString("sigilSeed") ?: "",
                            sigilColor = doc.getString("sigilColor") ?: "#FFD700",
                            bio = doc.getString("bio")?.trim() ?: "",
                            artifactsCount = doc.getLong("artifactsCount") ?: 0L,
                            resonanceInCount = doc.getLong("resonanceInCount") ?: 0L,
                            resonanceOutCount = doc.getLong("resonanceOutCount") ?: 0L,
                            followersCount = doc.getLong("followersCount") ?: 0L,
                            followingCount = doc.getLong("followingCount") ?: 0L,
                            avatarConfig = decodeAvatarConfig(doc.get("avatarConfig"))
                        )
                    }
                    users.addAll(foundUsers)
                }

                // Maintain original order
                val orderedUsers = personaIds.mapNotNull { id -> users.find { it.anonymousId == id } }

                Result.success(orderedUsers to snapshot.documents.lastOrNull())
            } catch (e: Exception) {
                diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "ARTIFACT_RESONATORS_FETCH_FAILED", mapOf(LogKeys.ARTIFACT_ID to artifactId), e)
                Result.failure(e)
            }
        }
    }

    /**
     * Enqueues an artifact count increment operation to be processed asynchronously.
     */
    suspend fun enqueueArtifactCountIncrement(userId: String, artifactId: String) {
        val interaction = com.saurabh.artifact.data.local.PendingInteractionEntity(
            userId = userId,
            artifactId = artifactId,
            interactionType = com.saurabh.artifact.data.local.InteractionType.ARTIFACT_COUNT,
            action = com.saurabh.artifact.data.local.InteractionAction.ADD
        )
        pendingInteractionDao.get().insert(interaction)
        com.saurabh.artifact.worker.InteractionSyncWorker.enqueue(context)
    }

    /**
     * Enqueues an artifact count decrement operation to be processed asynchronously.
     * Hardened against duplicates to prevent double-decrementing user profile metadata.
     */
    suspend fun enqueueArtifactCountDecrement(userId: String, artifactId: String) {
        val type = com.saurabh.artifact.data.local.InteractionType.ARTIFACT_COUNT
        val action = com.saurabh.artifact.data.local.InteractionAction.REMOVE

        // Concurrency Guard: Check for existing pending decrement for this specific artifact
        val existing = pendingInteractionDao.get().getPendingByType(artifactId, userId, type)
        if (existing.any { it.action == action }) {
            diagnosticLogger.info(
                DiagnosticCategory.SYNC,
                "DECREMENT_ENQUEUE_SKIPPED_DUPLICATE",
                mapOf(LogKeys.ARTIFACT_ID to artifactId)
            )
            return
        }

        val interaction = com.saurabh.artifact.data.local.PendingInteractionEntity(
            userId = userId,
            artifactId = artifactId,
            interactionType = type,
            action = action
        )
        pendingInteractionDao.get().insert(interaction)
        com.saurabh.artifact.worker.InteractionSyncWorker.enqueue(context)
    }

    /**
     * Increments the artifact count for a user idempotently.
     * Uses a marker document in users/{userId}/counters/{artifactId} to ensure
     * that a retry of the same operation doesn't increment twice.
     */
    suspend fun incrementArtifactsCount(userId: String, artifactId: String): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            firestore.runTransaction { transaction ->
                val userRef = usersCollection.document(userId)
                val counterRef = userRef.collection("counters").document(artifactId)
                
                val counterSnapshot = transaction.get(counterRef)
                val isCounted = counterSnapshot.getBoolean("counted") ?: false
                
                if (!isCounted) {
                    transaction.update(userRef, "artifactsCount", FieldValue.increment(1))
                    transaction.set(counterRef, mapOf("counted" to true, "updatedAt" to FieldValue.serverTimestamp()))
                }
            }.await()
            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "INCREMENT_ARTIFACTS_COUNT_FAILED", mapOf(LogKeys.USER_ID to userId, LogKeys.ARTIFACT_ID to artifactId), e)
            Result.failure(e)
        }
    }

    /**
     * Decrements the artifact count for a user idempotently.
     */
    suspend fun decrementArtifactsCount(userId: String, artifactId: String): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            firestore.runTransaction { transaction ->
                val userRef = usersCollection.document(userId)
                val counterRef = userRef.collection("counters").document(artifactId)
                
                val counterSnapshot = transaction.get(counterRef)
                val isCounted = counterSnapshot.getBoolean("counted") ?: false
                
                if (isCounted) {
                    transaction.update(userRef, "artifactsCount", FieldValue.increment(-1))
                    // We delete the marker to allow re-increment if ever published again (unlikely but safe)
                    // or just set to false. Deleting is cleaner for storage.
                    transaction.delete(counterRef)
                }
            }.await()
            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.FIRESTORE, "DECREMENT_ARTIFACTS_COUNT_FAILED", mapOf(LogKeys.USER_ID to userId, LogKeys.ARTIFACT_ID to artifactId), e)
            Result.failure(e)
        }
    }

    /**
     * Privately ignores a Presence (Persona) offline-first.
     * Atomically records the local ignored state and replaces the IGNORE pending interaction within a Room transaction.
     * Enqueues WorkManager only after the transaction commits.
     */
    suspend fun ignoreUser(targetAnonymousId: String): Result<Unit> = withContext(Dispatchers.IO) {
        val currentUserId = getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
        val rawTarget = targetAnonymousId.trim()
        if (rawTarget.isBlank()) {
            return@withContext Result.failure(AppError.InvalidInput("Target ID cannot be blank"))
        }

        // Canonical Persona ID resolution: must be or resolve to "usr_..."
        val resolvedPersonaId = if (rawTarget.startsWith("usr_")) {
            rawTarget
        } else {
            getCreatorProfile(rawTarget)?.anonymousId?.takeIf { it.startsWith("usr_") }
        }

        if (resolvedPersonaId.isNullOrBlank() || !resolvedPersonaId.startsWith("usr_")) {
            diagnosticLogger.warn(DiagnosticCategory.RESONANCE, "USER_IGNORE_INVALID_TARGET", mapOf("target" to rawTarget))
            return@withContext Result.failure(IllegalArgumentException("Invalid target: Must be or resolve to a canonical persona ID starting with 'usr_'"))
        }

        // Self-ignore guard
        val currentPersonaId = userDao.get().getProfile(currentUserId)?.anonymousId
        if (resolvedPersonaId == currentUserId || (currentPersonaId != null && resolvedPersonaId == currentPersonaId)) {
            return@withContext Result.failure(IllegalArgumentException("Cannot ignore yourself"))
        }

        try {
            // Atomic local persistence within Room transaction with admission control
            runInTransaction {
                ignoredUserDao.get().insert(
                    com.saurabh.artifact.data.local.IgnoredUserEntity(ownerUserId = currentUserId, userId = resolvedPersonaId)
                )
                val pending = PendingInteractionEntity(
                    userId = currentUserId,
                    artifactId = resolvedPersonaId,
                    interactionType = InteractionType.IGNORE,
                    action = InteractionAction.ADD,
                    metadata = resolvedPersonaId
                )
                pendingInteractionDao.get().replacePendingInteraction(pending)
            }

            // Enqueue WorkManager ONLY after transaction commits
            InteractionSyncWorker.enqueue(context)

            diagnosticLogger.info(
                DiagnosticCategory.RESONANCE,
                "USER_IGNORED_LOCALLY",
                mapOf("targetPersonaId" to resolvedPersonaId, "userId" to currentUserId)
            )
            Result.success(Unit)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            diagnosticLogger.error(
                DiagnosticCategory.RESONANCE,
                "USER_IGNORE_FAILED",
                mapOf("targetPersonaId" to resolvedPersonaId),
                e
            )
            Result.failure(AppError.from(e))
        }
    }

    /**
     * Removes an ignore relationship privately offline-first.
     * Atomically removes the local ignored state and replaces the IGNORE pending interaction within a Room transaction.
     * Enqueues WorkManager only after the transaction commits.
     */
    suspend fun unignoreUser(targetAnonymousId: String): Result<Unit> = withContext(Dispatchers.IO) {
        val currentUserId = getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())
        val rawTarget = targetAnonymousId.trim()
        if (rawTarget.isBlank()) {
            return@withContext Result.failure(AppError.InvalidInput("Target ID cannot be blank"))
        }

        // Canonical Persona ID resolution: must be or resolve to "usr_..."
        val resolvedPersonaId = if (rawTarget.startsWith("usr_")) {
            rawTarget
        } else {
            getCreatorProfile(rawTarget)?.anonymousId?.takeIf { it.startsWith("usr_") }
        }

        if (resolvedPersonaId.isNullOrBlank() || !resolvedPersonaId.startsWith("usr_")) {
            diagnosticLogger.warn(DiagnosticCategory.RESONANCE, "USER_UNIGNORE_INVALID_TARGET", mapOf("target" to rawTarget))
            return@withContext Result.failure(IllegalArgumentException("Invalid target: Must be or resolve to a canonical persona ID starting with 'usr_'"))
        }

        try {
            // Atomic local persistence within Room transaction with admission control
            runInTransaction {
                ignoredUserDao.get().delete(resolvedPersonaId, currentUserId)
                val pending = PendingInteractionEntity(
                    userId = currentUserId,
                    artifactId = resolvedPersonaId,
                    interactionType = InteractionType.IGNORE,
                    action = InteractionAction.REMOVE,
                    metadata = resolvedPersonaId
                )
                pendingInteractionDao.get().replacePendingInteraction(pending)
            }

            // Enqueue WorkManager ONLY after transaction commits
            InteractionSyncWorker.enqueue(context)

            diagnosticLogger.info(
                DiagnosticCategory.RESONANCE,
                "USER_UNIGNORED_LOCALLY",
                mapOf("targetPersonaId" to resolvedPersonaId, "userId" to currentUserId)
            )
            Result.success(Unit)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            diagnosticLogger.error(
                DiagnosticCategory.RESONANCE,
                "USER_UNIGNORE_FAILED",
                mapOf("targetPersonaId" to resolvedPersonaId),
                e
            )
            Result.failure(AppError.from(e))
        }
    }

    /**
     * Internal synchronization method for IGNORE (ADD).
     * INTERNAL SYNC API: Intended exclusively for InteractionSyncWorker.
     * Performs direct Firestore write without enqueuing.
     */
    internal suspend fun syncIgnoreToFirestore(userId: String, targetPersonaId: String): Result<Unit> = withContext(Dispatchers.IO) {
        val uid = userId.trim()
        val targetId = targetPersonaId.trim()
        if (uid.isBlank() || targetId.isBlank()) {
            return@withContext Result.failure(AppError.InvalidInput("User IDs cannot be blank"))
        }

        // Account-Switch Isolation Guard
        val currentAuthUid = auth.currentUser?.uid ?: authRepository.get().currentUserId
        if (currentAuthUid != uid) {
            diagnosticLogger.warn(
                DiagnosticCategory.SYNC,
                "SYNC_IGNORE_ABORTED_OWNERSHIP_MISMATCH",
                mapOf("targetPersonaId" to targetId, "workerUid" to uid, "currentAuthUid" to currentAuthUid)
            )
            return@withContext Result.failure(AppError.Unauthenticated())
        }

        try {
            usersCollection.document(uid)
                .collection("private").document("ignored_users")
                .collection("users").document(targetId)
                .set(mapOf("ignoredAt" to FieldValue.serverTimestamp()))
                .await()

            diagnosticLogger.info(
                DiagnosticCategory.RESONANCE,
                "USER_IGNORE_SYNCED_TO_FIRESTORE",
                mapOf("targetPersonaId" to targetId, "userId" to uid)
            )
            Result.success(Unit)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            diagnosticLogger.error(
                DiagnosticCategory.RESONANCE,
                "USER_IGNORE_SYNC_TO_FIRESTORE_FAILED",
                mapOf("targetPersonaId" to targetId, "userId" to uid),
                e
            )
            Result.failure(e)
        }
    }

    /**
     * Internal synchronization method for UNIGNORE (REMOVE).
     * INTERNAL SYNC API: Intended exclusively for InteractionSyncWorker.
     * Performs direct Firestore delete without enqueuing.
     */
    internal suspend fun syncUnignoreFromFirestore(userId: String, targetPersonaId: String): Result<Unit> = withContext(Dispatchers.IO) {
        val uid = userId.trim()
        val targetId = targetPersonaId.trim()
        if (uid.isBlank() || targetId.isBlank()) {
            return@withContext Result.failure(AppError.InvalidInput("User IDs cannot be blank"))
        }

        // Account-Switch Isolation Guard
        val currentAuthUid = auth.currentUser?.uid ?: authRepository.get().currentUserId
        if (currentAuthUid != uid) {
            diagnosticLogger.warn(
                DiagnosticCategory.SYNC,
                "SYNC_UNIGNORE_ABORTED_OWNERSHIP_MISMATCH",
                mapOf("targetPersonaId" to targetId, "workerUid" to uid, "currentAuthUid" to currentAuthUid)
            )
            return@withContext Result.failure(AppError.Unauthenticated())
        }

        try {
            usersCollection.document(uid)
                .collection("private").document("ignored_users")
                .collection("users").document(targetId)
                .delete()
                .await()

            diagnosticLogger.info(
                DiagnosticCategory.RESONANCE,
                "USER_UNIGNORE_SYNCED_FROM_FIRESTORE",
                mapOf("targetPersonaId" to targetId, "userId" to uid)
            )
            Result.success(Unit)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            diagnosticLogger.error(
                DiagnosticCategory.RESONANCE,
                "USER_UNIGNORE_SYNC_FROM_FIRESTORE_FAILED",
                mapOf("targetPersonaId" to targetId, "userId" to uid),
                e
            )
            Result.failure(e)
        }
    }

    /**
     * Synchronizes the user's private ignore list from Firestore to Room.
     * Accounts for pending local operations to avoid overwriting uncommitted offline changes.
     */
    suspend fun syncIgnoredUsers(): Result<Unit> = withContext(Dispatchers.IO) {
        val userId = getCurrentUserId() ?: return@withContext Result.failure(AppError.Unauthenticated())

        try {
            val snapshot = usersCollection.document(userId)
                .collection("private").document("ignored_users")
                .collection("users")
                .get()
                .await()

            val remoteIgnoredUserIds = snapshot.documents.map { it.id }.toSet()

            // Atomic Refresh protecting pending operations with admission control
            runInTransaction {
                val pendingIgnores = pendingInteractionDao.get().getPendingForUser(userId)
                    .filter { it.interactionType == InteractionType.IGNORE }
                val pendingAdds = pendingIgnores.filter { it.action == InteractionAction.ADD }.map { it.artifactId }.toSet()
                val pendingRemoves = pendingIgnores.filter { it.action == InteractionAction.REMOVE }.map { it.artifactId }.toSet()

                val effectiveIgnoredIds = (remoteIgnoredUserIds - pendingRemoves) + pendingAdds

                val dao = ignoredUserDao.get()
                dao.deleteAll(userId)
                effectiveIgnoredIds.forEach { targetId ->
                    dao.insert(com.saurabh.artifact.data.local.IgnoredUserEntity(userId, targetId))
                }
            }

            diagnosticLogger.info(DiagnosticCategory.RESONANCE, "IGNORED_USERS_SYNCED", mapOf("count" to remoteIgnoredUserIds.size))
            Result.success(Unit)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            diagnosticLogger.error(DiagnosticCategory.RESONANCE, "IGNORED_USERS_SYNC_FAILED", throwable = e)
            Result.failure(AppError.from(e))
        }
    }

    /**
     * Streams the set of ignored user IDs for the current user.
     */
    fun observeIgnoredUsers(): Flow<Set<String>> {
        val userId = getCurrentUserId() ?: return flowOf(emptySet())
        return ignoredUserDao.get().observeAllIgnoredUserIds(userId).map { it.toSet() }
    }

    /**
     * Reads the owner-accessible remote sequence number from Firestore `/users/{uid}/private/sequence`.
     * Returns null if document is missing, unreadable, or device is offline.
     */
    suspend fun fetchRemoteSequenceNumber(userId: String): Int? = withContext(Dispatchers.IO) {
        if (userId.isBlank()) return@withContext null
        try {
            val doc = usersCollection.document(userId.trim()).collection("private").document("sequence").get().await()
            if (doc.exists()) {
                doc.getLong("lastEpisodeNumber")?.toInt()
            } else {
                null
            }
        } catch (e: Exception) {
            diagnosticLogger.warn(DiagnosticCategory.FIRESTORE, "FETCH_SEQUENCE_NUMBER_FAILED", mapOf(LogKeys.USER_ID to userId), e)
            null
        }
    }

    /**
     * Maintains a monotonic high-water mark for user progression count,
     * resolved as maxOf(localCached, sequenceLastEpisodeNumber, activeArtifactsCount).
     * Strictly isolated per authenticated UID.
     * Known limitation: For legacy accounts created before sequence tracking whose deleted
     * historical Artifacts cannot be reconstructed and have no local cache, the account safely
     * initializes at active artifactsCount and writes to cachedProgressionCount for that UID,
     * guaranteeing zero future regressions.
     */
    open fun getUserProgressionCount(userId: String): Flow<Int> = flow {
        if (userId.isBlank()) {
            emit(0)
            return@flow
        }

        val localEntity = userDao.get().getProfile(userId)
        val localCached = localEntity?.cachedProgressionCount ?: 0

        val cachedUser = getCachedProfile(userId)
        val activeCount = (cachedUser?.artifactsCount ?: 0L).toInt()

        val sequenceVal = fetchRemoteSequenceNumber(userId)

        val resolvedProgression = maxOf(localCached, sequenceVal ?: 0, activeCount)

        if (localEntity != null && resolvedProgression > localEntity.cachedProgressionCount) {
            userDao.get().updateCachedProgression(localEntity.id, resolvedProgression)
        }

        emit(resolvedProgression)
    }.catch { emit(0) }.distinctUntilChanged()
}
