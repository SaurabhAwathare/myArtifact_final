package com.saurabh.artifact.repository

import android.content.Context
import android.text.TextUtils
import com.google.android.gms.tasks.Task
import com.google.firebase.Timestamp
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseAuthInvalidUserException
import com.google.firebase.auth.FirebaseUser
import com.google.firebase.firestore.*
import com.google.firebase.functions.FirebaseFunctions
import com.google.firebase.functions.HttpsCallableReference
import com.google.firebase.functions.HttpsCallableResult
import com.saurabh.artifact.data.local.InteractionAction
import com.saurabh.artifact.data.local.InteractionType
import com.saurabh.artifact.data.local.PendingInteractionDao
import com.saurabh.artifact.data.local.PendingInteractionEntity
import com.saurabh.artifact.data.local.UserDao
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import com.saurabh.artifact.domain.IdentityProtectionPolicy
import com.saurabh.artifact.domain.auth.RegistrationCoordinator
import com.saurabh.artifact.domain.auth.RegistrationResult
import com.saurabh.artifact.model.AppError
import com.saurabh.artifact.model.Artifact
import com.saurabh.artifact.model.AuthorSnapshot
import com.saurabh.artifact.model.SigilConfig
import com.saurabh.artifact.model.User
import com.saurabh.artifact.model.avatar.AvatarConfiguration
import com.saurabh.artifact.worker.InteractionSyncWorker
import dagger.Lazy
import io.mockk.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.tasks.await
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class UserRepositoryTest {
    private val context = mockk<Context>()
    private val auth = mockk<FirebaseAuth>()
    private val firestore = mockk<FirebaseFirestore>()
    private val userDao = mockk<UserDao>(relaxed = true)
    private val pendingInteractionDao = mockk<PendingInteractionDao>(relaxed = true)
    private val identityPolicy = mockk<IdentityProtectionPolicy>()
    private val regCoordinator = mockk<RegistrationCoordinator>()
    private val logger = mockk<DiagnosticLogger>(relaxed = true)
    private val authRepository = mockk<AuthRepository>(relaxed = true)

    private val mockColl = mockk<CollectionReference>(relaxed = true)
    private val mockDoc = mockk<DocumentReference>(relaxed = true)

    private lateinit var repository: UserRepository

    @Before
    fun setup() {
        mockkStatic("kotlinx.coroutines.tasks.TasksKt")
        mockkStatic(TextUtils::class)
        every { TextUtils.isEmpty(any()) } answers {
            val arg = firstArg<CharSequence?>()
            arg == null || arg.isEmpty()
        }

        val mockSnapshot = mockk<DocumentSnapshot>(relaxed = true)
        
        coEvery { any<Task<DocumentSnapshot>>().await() } returns mockSnapshot
        coEvery { any<Task<QuerySnapshot>>().await() } returns mockk(relaxed = true)
        coEvery { any<Task<Void>>().await() } returns mockk(relaxed = true)
        coEvery { any<Task<Any>>().await() } returns mockk(relaxed = true)

        every { mockDoc.get() } returns mockk(relaxed = true)
        every { mockColl.document(any()) } returns mockDoc
        every { mockColl.get() } returns mockk(relaxed = true)
        
        every { firestore.collection(any()) } returns mockColl
        every { identityPolicy.isWithinWindow(any()) } returns false
        
        repository = UserRepository(
            context, auth, firestore,
            Lazy { userDao },
            identityPolicy,
            Lazy { regCoordinator },
            Lazy { pendingInteractionDao },
            mockk(relaxed = true),
            logger,
            functions = Lazy { mockk(relaxed = true) },
            authRepository = Lazy { authRepository }
        )
    }

    @Test
    fun `getOrCreateProfile repairs Zombie Profile missing identity fields`() = runBlocking {
        val userId = "user123"
        val firebaseUser = mockk<FirebaseUser>()
        every { firebaseUser.uid } returns userId
        every { firebaseUser.email } returns "test@example.com"
        every { firebaseUser.displayName } returns "Test User"
        every { firebaseUser.reload() } returns mockk(relaxed = true)
        every { auth.currentUser } returns firebaseUser

        val userRef = mockk<DocumentReference>(relaxed = true)
        val snapshot = mockk<DocumentSnapshot>()
        
        val incompleteUser = User(id = userId, anonymousName = "", anonymousId = "", anonymousSigil = "", sigilSeed = "")
        every { snapshot.exists() } returns true
        every { snapshot.toObject(User::class.java) } returns incompleteUser
        every { snapshot.id } returns userId
        every { snapshot.get(any<String>()) } returns null
        
        val transaction = mockk<Transaction>(relaxed = true)
        every { transaction.get(any<DocumentReference>()) } returns snapshot
        
        every { firestore.runTransaction<Any>(any()) } answers {
            val block = firstArg<Transaction.Function<Any>>()
            val result = block.apply(transaction)
            val task = mockk<Task<Any>>(relaxed = true)
            coEvery { task.await() } returns (result ?: mockk())
            task
        }
        
        val result = repository.getOrCreateProfile()
        
        val repairedUser = result.getOrNull()?.user
        assertTrue("Repair should have occurred", repairedUser != null && repairedUser.anonymousName.isNotEmpty())
        
        unmockkStatic("kotlinx.coroutines.tasks.TasksKt")
    }

    @Test
    fun `getOrCreateProfile reconciles mismatched legacy identity seeds`() = runBlocking {
        val userId = "user123"
        val firebaseUser = mockk<FirebaseUser>()
        every { firebaseUser.uid } returns userId
        every { firebaseUser.email } returns "test@example.com"
        every { firebaseUser.displayName } returns "Test User"
        every { firebaseUser.reload() } returns mockk(relaxed = true)
        every { auth.currentUser } returns firebaseUser

        val snapshot = mockk<DocumentSnapshot>()
        val mismatchedUser = User(
            id = userId,
            anonymousName = "Valid Name",
            anonymousId = "usr_123",
            anonymousSigil = "23",
            sigilSeed = "seed_A",
            sigilConfig = SigilConfig(seed = "seed_B")
        )
        every { snapshot.exists() } returns true
        every { snapshot.toObject(User::class.java) } returns mismatchedUser
        every { snapshot.id } returns userId
        every { snapshot.get(any<String>()) } returns null

        val transaction = mockk<Transaction>(relaxed = true)
        every { transaction.get(any<DocumentReference>()) } returns snapshot

        every { firestore.runTransaction<Any>(any()) } answers {
            val block = firstArg<Transaction.Function<Any>>()
            val result = block.apply(transaction)
            val task = mockk<Task<Any>>(relaxed = true)
            coEvery { task.await() } returns (result ?: mockk())
            task
        }

        val result = repository.getOrCreateProfile()

        val repairedUser = result.getOrNull()?.user
        assertNotNull(repairedUser)
        assertEquals("seed_B", repairedUser!!.sigilSeed)
        assertEquals("seed_B", repairedUser.sigilConfig.seed)

        unmockkStatic("kotlinx.coroutines.tasks.TasksKt")
    }

    @Test
    fun `updateSigilConfig writes matching sigilConfig seed and top-level sigilSeed`() = runBlocking {
        coEvery { regCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser
        val userId = "user123"
        val userRef = mockk<DocumentReference>(relaxed = true)
        every { mockColl.document(userId) } returns userRef

        val existingUser = User(id = userId, anonymousName = "Existing", sigilSeed = "old_seed", sigilConfig = SigilConfig(seed = "old_seed"))
        val snapshot = mockk<DocumentSnapshot>()
        every { snapshot.toObject(User::class.java) } returns existingUser
        every { snapshot.id } returns userId
        every { snapshot.exists() } returns true
        
        coEvery { any<Task<DocumentSnapshot>>().await() } returns snapshot

        val updateMapSlot = slot<Map<String, Any>>()
        val updateTask = mockk<Task<Void>>(relaxed = true)
        every { userRef.update(capture(updateMapSlot)) } returns updateTask
        coEvery { updateTask.await() } returns mockk(relaxed = true)

        val newConfig = SigilConfig(seed = "new_seed_123", version = 3)
        val result = repository.updateSigilConfig(userId, newConfig)

        assertTrue(result.isSuccess)
        assertEquals(newConfig, updateMapSlot.captured["sigilConfig"])
        assertEquals("new_seed_123", updateMapSlot.captured["sigilSeed"])

        unmockkStatic("kotlinx.coroutines.tasks.TasksKt")
    }

    @Test
    fun `existing artifact fallback rendering behavior remains intact`() {
        val artifactWithConfig = Artifact(
            id = "art_1",
            author = AuthorSnapshot(sigilSeed = "seed_snapshot", sigilConfig = SigilConfig(seed = "seed_config"))
        )
        assertEquals("seed_config", artifactWithConfig.authorSigilConfig.seed)

        val artifactFallbackToSigilSeed = Artifact(
            id = "art_2",
            author = AuthorSnapshot(sigilSeed = "seed_snapshot", sigilConfig = SigilConfig(seed = ""))
        )
        assertEquals("seed_snapshot", artifactFallbackToSigilSeed.authorSigilConfig.seed)

        val artifactFallbackToAnonymousId = Artifact(
            id = "art_3",
            author = AuthorSnapshot(anonymousId = "usr_99", sigilSeed = "", sigilConfig = SigilConfig(seed = ""))
        )
        assertEquals("usr_99", artifactFallbackToAnonymousId.authorSigilConfig.seed)

        val artifactFallbackToArtifactId = Artifact(
            id = "art_4",
            author = AuthorSnapshot(anonymousId = "", sigilSeed = "", sigilConfig = SigilConfig(seed = ""))
        )
        assertEquals("art_4", artifactFallbackToArtifactId.authorSigilConfig.seed)
    }

    @Test
    fun `getOrCreateProfile signs out on FirebaseAuthInvalidUserException during reload`() = runBlocking {
        val userId = "user123"
        val firebaseUser = mockk<FirebaseUser>()
        every { firebaseUser.uid } returns userId
        
        val reloadTask = mockk<Task<Void>>(relaxed = true)
        every { firebaseUser.reload() } returns reloadTask
        
        val authException = mockk<FirebaseAuthInvalidUserException>(relaxed = true)
        coEvery { reloadTask.await() } throws authException
        
        every { auth.currentUser } returns firebaseUser
        coEvery { authRepository.signOut() } returns Result.success(Unit)

        repository.getOrCreateProfile()

        coVerify(exactly = 1) { authRepository.signOut() }
        unmockkStatic("kotlinx.coroutines.tasks.TasksKt")
    }

    @Test
    fun `getOrCreateProfile retries on PERMISSION_DENIED and succeeds without getIdToken(true)`() = runBlocking {
        val userId = "user123"
        val firebaseUser = mockk<FirebaseUser>()
        every { firebaseUser.uid } returns userId
        every { firebaseUser.email } returns "test@example.com"
        every { firebaseUser.displayName } returns "Test User"
        every { firebaseUser.reload() } returns mockk(relaxed = true)
        every { auth.currentUser } returns firebaseUser

        val snapshot = mockk<DocumentSnapshot>()
        val user = User(id = userId, anonymousName = "Name", anonymousId = "usr_123", anonymousSigil = "23", sigilSeed = "seed", sigilConfig = SigilConfig(seed = "seed", version = 3))
        every { snapshot.exists() } returns true
        every { snapshot.toObject(User::class.java) } returns user
        every { snapshot.id } returns userId
        every { snapshot.get(any<String>()) } returns null

        val transaction = mockk<Transaction>(relaxed = true)
        every { transaction.get(any<DocumentReference>()) } returns snapshot

        val permissionDenied = FirebaseFirestoreException("Permission denied", FirebaseFirestoreException.Code.PERMISSION_DENIED)
        var callCount = 0

        every { firestore.runTransaction<Any>(any()) } answers {
            callCount++
            if (callCount == 1) {
                val failedTask = mockk<Task<Any>>()
                coEvery { failedTask.await() } throws permissionDenied
                failedTask
            } else {
                val block = firstArg<Transaction.Function<Any>>()
                val result = block.apply(transaction)
                val successTask = mockk<Task<Any>>(relaxed = true)
                coEvery { successTask.await() } returns (result ?: mockk())
                successTask
            }
        }

        val result = repository.getOrCreateProfile()

        assertTrue("Should succeed on retry", result.isSuccess)
        assertEquals(2, callCount)
        verify(exactly = 0) { firebaseUser.getIdToken(any()) }

        unmockkStatic("kotlinx.coroutines.tasks.TasksKt")
    }

    @Test
    fun `getOrCreateProfile fails after bounded retries on persistent PERMISSION_DENIED`() = runBlocking {
        val userId = "user123"
        val firebaseUser = mockk<FirebaseUser>()
        every { firebaseUser.uid } returns userId
        every { firebaseUser.email } returns "test@example.com"
        every { firebaseUser.displayName } returns "Test User"
        every { firebaseUser.reload() } returns mockk(relaxed = true)
        every { auth.currentUser } returns firebaseUser

        val permissionDenied = FirebaseFirestoreException("Permission denied", FirebaseFirestoreException.Code.PERMISSION_DENIED)

        every { firestore.runTransaction<Any>(any()) } answers {
            val failedTask = mockk<Task<Any>>()
            coEvery { failedTask.await() } throws permissionDenied
            failedTask
        }

        val result = repository.getOrCreateProfile()

        assertTrue("Should fail on persistent permission denied", result.isFailure)
        verify(exactly = 5) { firestore.runTransaction<Any>(any()) }
        verify(exactly = 0) { firebaseUser.getIdToken(any()) }

        unmockkStatic("kotlinx.coroutines.tasks.TasksKt")
    }

    @Test
    fun `resonateWithUser fails when currentUserId or targetUserId is blank`() = runBlocking {
        val res1 = repository.resonateWithUser("", "target123", expectedBaseGeneration = 0L)
        assertTrue(res1.isFailure)

        val res2 = repository.resonateWithUser("user123", "   ", expectedBaseGeneration = 0L)
        assertTrue(res2.isFailure)
    }

    @Test
    fun `resonateWithUser fails when currentUserId equals targetUserId`() = runBlocking {
        val res = repository.resonateWithUser("user123", "user123", expectedBaseGeneration = 0L)
        assertTrue(res.isFailure)
        assertEquals("Cannot resonate with yourself", res.exceptionOrNull()?.message)
    }

    @Test
    fun `resonateWithUser deletes prior pending follow and enqueues ADD interaction`() = runBlocking {
        mockkObject(InteractionSyncWorker.Companion)
        every { InteractionSyncWorker.enqueue(any()) } just Runs

        val capturedPending = slot<PendingInteractionEntity>()
        coEvery { pendingInteractionDao.replacePendingInteraction(capture(capturedPending)) } just Runs

        val result = repository.resonateWithUser("  user123  ", "  target123  ", expectedBaseGeneration = 5L)

        assertTrue(result.isSuccess)
        coVerify(exactly = 1) { pendingInteractionDao.replacePendingInteraction(any()) }
        verify(exactly = 1) { InteractionSyncWorker.enqueue(context) }

        assertEquals("user123", capturedPending.captured.userId)
        assertEquals("target123", capturedPending.captured.artifactId)
        assertEquals(InteractionType.FOLLOW, capturedPending.captured.interactionType)
        assertEquals(InteractionAction.ADD, capturedPending.captured.action)
        assertEquals(5L, capturedPending.captured.expectedBaseGeneration)

        unmockkObject(InteractionSyncWorker.Companion)
    }

    @Test
    fun `resonateWithUser returns failure when DAO operation throws exception`() = runBlocking {
        coEvery { pendingInteractionDao.replacePendingInteraction(any()) } throws RuntimeException("DB error")

        val result = repository.resonateWithUser("user123", "target123", expectedBaseGeneration = 0L)

        assertTrue(result.isFailure)
        assertEquals("DB error", result.exceptionOrNull()?.message)
    }

    @Test
    fun `stopResonatingWithUser fails when currentUserId or targetUserId is blank`() = runBlocking {
        val res1 = repository.stopResonatingWithUser("", "target123", expectedBaseGeneration = 0L)
        assertTrue(res1.isFailure)

        val res2 = repository.stopResonatingWithUser("user123", "   ", expectedBaseGeneration = 0L)
        assertTrue(res2.isFailure)
    }

    @Test
    fun `stopResonatingWithUser fails when currentUserId equals targetUserId`() = runBlocking {
        val res = repository.stopResonatingWithUser("user123", "user123", expectedBaseGeneration = 0L)
        assertTrue(res.isFailure)
        assertEquals("Cannot resonate with yourself", res.exceptionOrNull()?.message)
    }

    @Test
    fun `stopResonatingWithUser deletes prior pending follow and enqueues REMOVE interaction`() = runBlocking {
        mockkObject(InteractionSyncWorker.Companion)
        every { InteractionSyncWorker.enqueue(any()) } just Runs

        val capturedPending = slot<PendingInteractionEntity>()
        coEvery { pendingInteractionDao.replacePendingInteraction(capture(capturedPending)) } just Runs

        val result = repository.stopResonatingWithUser("user123", "target123", expectedBaseGeneration = 7L)

        assertTrue(result.isSuccess)
        coVerify(exactly = 1) { pendingInteractionDao.replacePendingInteraction(any()) }
        verify(exactly = 1) { InteractionSyncWorker.enqueue(context) }

        assertEquals("user123", capturedPending.captured.userId)
        assertEquals("target123", capturedPending.captured.artifactId)
        assertEquals(InteractionType.FOLLOW, capturedPending.captured.interactionType)
        assertEquals(InteractionAction.REMOVE, capturedPending.captured.action)
        assertEquals(7L, capturedPending.captured.expectedBaseGeneration)

        unmockkObject(InteractionSyncWorker.Companion)
    }

    @Test
    fun `syncFollowViaCallable fails validation for blank inputs, self-follow, invalid action, or uid mismatch`() = runBlocking {
        val firebaseUser = mockk<FirebaseUser>()
        every { firebaseUser.uid } returns "user123"
        every { auth.currentUser } returns firebaseUser

        assertTrue(repository.syncFollowViaCallable("", "target123", "op1", 1000L, "FOLLOW", 0L).isFailure)
        assertTrue(repository.syncFollowViaCallable("user123", "  ", "op1", 1000L, "FOLLOW", 0L).isFailure)
        assertTrue(repository.syncFollowViaCallable("user123", "user123", "op1", 1000L, "FOLLOW", 0L).isFailure)
        assertTrue(repository.syncFollowViaCallable("user123", "target123", "op1", 1000L, "INVALID", 0L).isFailure)

        every { firebaseUser.uid } returns "other_user"
        val mismatchResult = repository.syncFollowViaCallable("user123", "target123", "op1", 1000L, "FOLLOW", 0L)
        assertTrue(mismatchResult.isFailure)
        assertTrue(mismatchResult.exceptionOrNull() is AppError.Unauthenticated)
    }

    @Test
    fun `syncFollowViaCallable invokes processFollow with exact contract and omits actorUid and nonce`() = runBlocking {
        val mockFunctions = mockk<FirebaseFunctions>()
        val callableRef = mockk<HttpsCallableReference>(relaxed = true)
        val callableTask = mockk<Task<HttpsCallableResult>>(relaxed = true)
        val callableResult = mockk<HttpsCallableResult>(relaxed = true)

        val firebaseUser = mockk<FirebaseUser>()
        every { firebaseUser.uid } returns "user123"
        every { auth.currentUser } returns firebaseUser

        val payloadSlot = slot<Any>()
        every { mockFunctions.getHttpsCallable("processFollow") } returns callableRef
        every { callableRef.call(capture(payloadSlot)) } returns callableTask
        coEvery { callableTask.await() } returns callableResult
        every { callableResult.getData() } returns mapOf("status" to "SUCCESS", "generation" to 1L)

        val testRepo = UserRepository(
            context, auth, firestore,
            Lazy { userDao },
            identityPolicy,
            Lazy { regCoordinator },
            Lazy { pendingInteractionDao },
            mockk(relaxed = true),
            logger,
            functions = Lazy { mockFunctions },
            authRepository = Lazy { authRepository }
        )

        val result = testRepo.syncFollowViaCallable(
            currentUserId = "user123",
            targetAnonymousId = "target123",
            operationId = "op-123",
            intentCreatedAtMs = 1_700_000_000_000L,
            action = "FOLLOW",
            expectedBaseGeneration = 0L
        )

        assertTrue(result.isSuccess)
        val response = result.getOrThrow()
        assertEquals(ProcessFollowStatus.SUCCESS, response.status)
        assertEquals(1L, response.generation)

        val sentPayload = payloadSlot.captured as Map<*, *>
        assertEquals("target123", sentPayload["targetAnonId"])
        assertEquals("op-123", sentPayload["operationId"])
        assertEquals(1_700_000_000_000L, sentPayload["intentCreatedAtMs"])
        assertEquals("FOLLOW", sentPayload["action"])
        assertEquals(0L, sentPayload["expectedBaseGeneration"])
        assertFalse(sentPayload.containsKey("actorUid"))
        assertFalse(sentPayload.containsKey("nonce"))
    }

    @Test
    fun `syncFollowViaCallable invokes processFollow for UNFOLLOW and parses RATE_LIMITED fields`() = runBlocking {
        val mockFunctions = mockk<FirebaseFunctions>()
        val callableRef = mockk<HttpsCallableReference>(relaxed = true)
        val callableTask = mockk<Task<HttpsCallableResult>>(relaxed = true)
        val callableResult = mockk<HttpsCallableResult>(relaxed = true)

        val firebaseUser = mockk<FirebaseUser>()
        every { firebaseUser.uid } returns "user123"
        every { auth.currentUser } returns firebaseUser

        val payloadSlot = slot<Any>()
        every { mockFunctions.getHttpsCallable("processFollow") } returns callableRef
        every { callableRef.call(capture(payloadSlot)) } returns callableTask
        coEvery { callableTask.await() } returns callableResult
        every { callableResult.getData() } returns mapOf(
            "status" to "RATE_LIMITED",
            "generation" to 4L,
            "waitTimeMs" to 15_000L,
            "rateLimitResetAt" to 1_700_000_015_000L
        )

        val testRepo = UserRepository(
            context, auth, firestore,
            Lazy { userDao },
            identityPolicy,
            Lazy { regCoordinator },
            Lazy { pendingInteractionDao },
            mockk(relaxed = true),
            logger,
            functions = Lazy { mockFunctions },
            authRepository = Lazy { authRepository }
        )

        val result = testRepo.syncFollowViaCallable(
            currentUserId = "user123",
            targetAnonymousId = "target123",
            operationId = "op-unfollow-1",
            intentCreatedAtMs = 1_700_000_000_500L,
            action = "UNFOLLOW",
            expectedBaseGeneration = 4L
        )

        assertTrue(result.isSuccess)
        val response = result.getOrThrow()
        assertEquals(ProcessFollowStatus.RATE_LIMITED, response.status)
        assertEquals(4L, response.generation)
        assertEquals(15_000L, response.waitTimeMs)
        assertEquals(1_700_000_015_000L, response.rateLimitResetAt)

        val sentPayload = payloadSlot.captured as Map<*, *>
        assertEquals("UNFOLLOW", sentPayload["action"])
        assertEquals(4L, sentPayload["expectedBaseGeneration"])
    }

    @Test
    fun `resolveRelationshipGenerationForEnqueue uses cached relationship generation when offline`() = runBlocking {
        mockkObject(com.saurabh.artifact.util.NetworkUtils)
        every { com.saurabh.artifact.util.NetworkUtils.isNetworkAvailable(any()) } returns false

        val userDoc = mockk<DocumentReference>(relaxed = true)
        val relColl = mockk<CollectionReference>(relaxed = true)
        val targetRelDoc = mockk<DocumentReference>(relaxed = true)
        val cacheTask = mockk<Task<DocumentSnapshot>>(relaxed = true)
        val cacheSnap = mockk<DocumentSnapshot>(relaxed = true)

        every { mockColl.document("user123") } returns userDoc
        every { userDoc.collection("relationships") } returns relColl
        every { relColl.document("target123") } returns targetRelDoc
        every { targetRelDoc.get(Source.CACHE) } returns cacheTask
        coEvery { cacheTask.await() } returns cacheSnap
        every { cacheSnap.exists() } returns true
        every { cacheSnap.contains("generation") } returns true
        every { cacheSnap.get("generation") } returns 6L

        val result = repository.resolveRelationshipGenerationForEnqueue("user123", "target123")

        assertTrue(result.isSuccess)
        assertEquals(6L, result.getOrNull())
        verify(exactly = 0) { targetRelDoc.get(Source.SERVER) }
        unmockkObject(com.saurabh.artifact.util.NetworkUtils)
    }

    @Test
    fun `resolveRelationshipGenerationForEnqueue falls back to 0L when offline with no cache`() = runBlocking {
        mockkObject(com.saurabh.artifact.util.NetworkUtils)
        every { com.saurabh.artifact.util.NetworkUtils.isNetworkAvailable(any()) } returns false

        val userDoc = mockk<DocumentReference>(relaxed = true)
        val relColl = mockk<CollectionReference>(relaxed = true)
        val targetRelDoc = mockk<DocumentReference>(relaxed = true)
        val outColl = mockk<CollectionReference>(relaxed = true)
        val outDoc = mockk<DocumentReference>(relaxed = true)
        val missingCacheTask = mockk<Task<DocumentSnapshot>>(relaxed = true)
        val missingSnap = mockk<DocumentSnapshot>(relaxed = true)

        every { mockColl.document("user123") } returns userDoc
        every { userDoc.collection("relationships") } returns relColl
        every { relColl.document("target123") } returns targetRelDoc
        every { userDoc.collection("resonance_out") } returns outColl
        every { outColl.document("target123") } returns outDoc
        every { targetRelDoc.get(Source.CACHE) } returns missingCacheTask
        every { outDoc.get(Source.CACHE) } returns missingCacheTask
        coEvery { missingCacheTask.await() } returns missingSnap
        every { missingSnap.exists() } returns false
        coEvery { pendingInteractionDao.getPendingByType("target123", "user123", InteractionType.FOLLOW) } returns emptyList()

        val result = repository.resolveRelationshipGenerationForEnqueue("user123", "target123")

        assertTrue(result.isSuccess)
        assertEquals(0L, result.getOrNull())
        unmockkObject(com.saurabh.artifact.util.NetworkUtils)
    }

    @Test
    fun `isResonating returns false when inputs are blank`() = runBlocking {
        val res = repository.isResonating("", "target123")
        assertFalse(res)
    }

    @Test
    fun `isResonating returns true when modern resonance_out document exists`() = runBlocking {
        val userDoc = mockk<DocumentReference>(relaxed = true)
        val resonanceColl = mockk<CollectionReference>(relaxed = true)
        val targetDoc = mockk<DocumentReference>(relaxed = true)
        val mockTask = mockk<Task<DocumentSnapshot>>(relaxed = true)
        val snapshot = mockk<DocumentSnapshot>()

        every { mockColl.document("user123") } returns userDoc
        every { userDoc.collection("resonance_out") } returns resonanceColl
        every { resonanceColl.document("target123") } returns targetDoc
        every { targetDoc.get() } returns mockTask
        coEvery { mockTask.await() } returns snapshot
        every { snapshot.exists() } returns true

        val res = repository.isResonating("user123", "target123")
        assertTrue(res)
    }

    @Test
    fun `isUsernameAvailable normalizes username and checks document existence`() = runBlocking {
        val usernameDoc = mockk<DocumentReference>(relaxed = true)
        val snapshot = mockk<DocumentSnapshot>()
        val mockTask = mockk<Task<DocumentSnapshot>>(relaxed = true)

        every { mockColl.document("pro zach 627") } returns usernameDoc
        every { usernameDoc.get() } returns mockTask
        coEvery { mockTask.await() } returns snapshot
        every { snapshot.exists() } returns false

        val result = repository.isUsernameAvailable("  Pro Zach 627  ")

        assertTrue(result.isSuccess)
        assertEquals(true, result.getOrNull())
        verify(exactly = 1) { mockColl.document("pro zach 627") }
    }

    @Test
    fun `isUsernameAvailable returns false when username reservation exists`() = runBlocking {
        val usernameDoc = mockk<DocumentReference>(relaxed = true)
        val snapshot = mockk<DocumentSnapshot>()
        val mockTask = mockk<Task<DocumentSnapshot>>(relaxed = true)

        every { mockColl.document("takenuser") } returns usernameDoc
        every { usernameDoc.get() } returns mockTask
        coEvery { mockTask.await() } returns snapshot
        every { snapshot.exists() } returns true

        val result = repository.isUsernameAvailable("takenuser")

        assertTrue(result.isSuccess)
        assertEquals(false, result.getOrNull())
    }

    @Test
    fun `createUsername writes privacy-safe schema without uid or userId fields`() = runBlocking {
        every { auth.currentUser } returns mockk(relaxed = true)
        coEvery { regCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser

        val userId = "user123"
        val userRef = mockk<DocumentReference>(relaxed = true)
        val userSnap = mockk<DocumentSnapshot>()
        val existingUser = User(id = userId, anonymousName = "Old Name")
        every { mockColl.document(userId) } returns userRef
        every { userSnap.exists() } returns true
        every { userSnap.toObject(User::class.java) } returns existingUser
        every { userSnap.id } returns userId
        
        val userGetTask = mockk<Task<DocumentSnapshot>>(relaxed = true)
        every { userRef.get() } returns userGetTask
        coEvery { userGetTask.await() } returns userSnap

        val usernameRef = mockk<DocumentReference>(relaxed = true)
        every { mockColl.document("newname") } returns usernameRef

        val usernameSnap = mockk<DocumentSnapshot>()
        every { usernameSnap.exists() } returns false

        val oldUsernameRef = mockk<DocumentReference>(relaxed = true)
        every { mockColl.document("old name") } returns oldUsernameRef

        val userDocInTx = mockk<DocumentSnapshot>()
        every { userDocInTx.getString("anonymousName") } returns "Old Name"

        val oldUsernameDocInTx = mockk<DocumentSnapshot>()
        every { oldUsernameDocInTx.exists() } returns true
        val createdAtTs = mockk<Timestamp>()
        every { oldUsernameDocInTx.get("createdAt") } returns createdAtTs

        val transaction = mockk<Transaction>(relaxed = true)
        every { transaction.get(usernameRef) } returns usernameSnap
        every { transaction.get(userRef) } returns userDocInTx
        every { transaction.get(oldUsernameRef) } returns oldUsernameDocInTx

        val setMapSlot = slot<Map<String, Any>>()
        every { transaction.set(eq(usernameRef), capture(setMapSlot)) } returns transaction

        val retiredSetMapSlot = slot<Map<String, Any>>()
        every { transaction.set(eq(oldUsernameRef), capture(retiredSetMapSlot)) } returns transaction

        every { firestore.runTransaction<Unit>(any()) } answers {
            val block = firstArg<Transaction.Function<Unit>>()
            block.apply(transaction)
            val task = mockk<Task<Unit>>(relaxed = true)
            coEvery { task.await() } returns Unit
            task
        }

        val result = repository.createUsername(userId, "NewName")

        assertTrue(result.isSuccess)
        val mapWritten = setMapSlot.captured
        assertEquals(true, mapWritten["reserved"])
        assertEquals("ACTIVE", mapWritten["status"])
        assertFalse("Written schema must NOT contain uid", mapWritten.containsKey("uid"))
        assertFalse("Written schema must NOT contain userId", mapWritten.containsKey("userId"))

        val retiredMapWritten = retiredSetMapSlot.captured
        assertEquals(true, retiredMapWritten["reserved"])
        assertEquals("RETIRED", retiredMapWritten["status"])
        assertEquals(createdAtTs, retiredMapWritten["createdAt"])
        assertTrue(retiredMapWritten.containsKey("retiredAt"))

        verify(exactly = 0) { transaction.delete(any()) }
    }

    @Test
    fun `getOrCreateProfile lastSeen migration succeeds`() = runBlocking {
        val userId = "user123"
        val firebaseUser = mockk<FirebaseUser>()
        every { firebaseUser.uid } returns userId
        every { firebaseUser.email } returns "test@example.com"
        every { firebaseUser.displayName } returns "Test User"
        every { firebaseUser.reload() } returns mockk(relaxed = true)
        every { auth.currentUser } returns firebaseUser

        val snapshot = mockk<DocumentSnapshot>()
        val user = User(id = userId, anonymousName = "Name", anonymousId = "usr_123", anonymousSigil = "23", sigilSeed = "seed", sigilConfig = SigilConfig(seed = "seed", version = 3))
        every { snapshot.exists() } returns true
        every { snapshot.toObject(User::class.java) } returns user
        every { snapshot.id } returns userId
        
        val rootData = mapOf("lastSeen" to 123456789L, "email" to "test@example.com")
        every { snapshot.get(any<String>()) } answers {
            val key = firstArg<String>()
            rootData[key]
        }

        val privateSnapshot = mockk<DocumentSnapshot>()
        every { privateSnapshot.exists() } returns true

        val transaction = mockk<Transaction>(relaxed = true)
        val fieldsMovedSlot = slot<Map<String, Any>>()
        val deletionsSlot = slot<Map<String, Any>>()

        every { transaction.get(any<DocumentReference>()) } answers {
            val ref = firstArg<DocumentReference>()
            if (ref.path.contains("private")) privateSnapshot else snapshot
        }
        every { transaction.set(any(), capture(fieldsMovedSlot), any()) } returns transaction
        every { transaction.update(any<DocumentReference>(), capture(deletionsSlot)) } returns transaction

        every { firestore.runTransaction<Any>(any()) } answers {
            val block = firstArg<Transaction.Function<Any>>()
            val result = block.apply(transaction)
            val successTask = mockk<Task<Any>>(relaxed = true)
            coEvery { successTask.await() } returns (result ?: mockk())
            successTask
        }

        val result = repository.getOrCreateProfile()

        assertTrue(result.isSuccess)
        assertEquals(123456789L, fieldsMovedSlot.captured["lastSeen"])
        assertEquals("test@example.com", fieldsMovedSlot.captured["email"])
        assertFalse(fieldsMovedSlot.captured.containsKey("isAdmin"))
        assertFalse(fieldsMovedSlot.captured.containsKey("accountStatus"))
        assertFalse(fieldsMovedSlot.captured.containsKey("admin"))
        assertTrue(deletionsSlot.captured.containsKey("lastSeen"))
        assertTrue(deletionsSlot.captured.containsKey("email"))

        unmockkStatic("kotlinx.coroutines.tasks.TasksKt")
    }

    @Test
    fun `getOrCreateProfile excludes protected fields from fieldsToMove and preserves them on userRef`() = runBlocking {
        val userId = "user123"
        val firebaseUser = mockk<FirebaseUser>()
        every { firebaseUser.uid } returns userId
        every { firebaseUser.email } returns "test@example.com"
        every { firebaseUser.displayName } returns "Test User"
        every { firebaseUser.reload() } returns mockk(relaxed = true)
        every { auth.currentUser } returns firebaseUser

        val snapshot = mockk<DocumentSnapshot>()
        val user = User(id = userId, anonymousName = "Name", anonymousId = "usr_123", anonymousSigil = "23", sigilSeed = "seed", sigilConfig = SigilConfig(seed = "seed", version = 3))
        every { snapshot.exists() } returns true
        every { snapshot.toObject(User::class.java) } returns user
        every { snapshot.id } returns userId

        val rootData = mapOf("isAdmin" to true, "accountStatus" to "ACTIVE", "admin" to true, "lastSeen" to 999999L)
        every { snapshot.get(any<String>()) } answers {
            val key = firstArg<String>()
            rootData[key]
        }

        val privateSnapshot = mockk<DocumentSnapshot>()
        every { privateSnapshot.exists() } returns true

        val transaction = mockk<Transaction>(relaxed = true)
        val fieldsMovedSlot = slot<Map<String, Any>>()
        val deletionsSlot = slot<Map<String, Any>>()

        every { transaction.get(any<DocumentReference>()) } answers {
            val ref = firstArg<DocumentReference>()
            if (ref.path.contains("private")) privateSnapshot else snapshot
        }
        every { transaction.set(any(), capture(fieldsMovedSlot), any()) } returns transaction
        every { transaction.update(any<DocumentReference>(), capture(deletionsSlot)) } returns transaction

        every { firestore.runTransaction<Any>(any()) } answers {
            val block = firstArg<Transaction.Function<Any>>()
            val result = block.apply(transaction)
            val successTask = mockk<Task<Any>>(relaxed = true)
            coEvery { successTask.await() } returns (result ?: mockk())
            successTask
        }

        val result = repository.getOrCreateProfile()

        assertTrue(result.isSuccess)
        val fieldsToMove = fieldsMovedSlot.captured
        assertEquals(999999L, fieldsToMove["lastSeen"])
        assertFalse("isAdmin must not be in fieldsToMove", fieldsToMove.containsKey("isAdmin"))
        assertFalse("accountStatus must not be in fieldsToMove", fieldsToMove.containsKey("accountStatus"))
        assertFalse("admin must not be in fieldsToMove", fieldsToMove.containsKey("admin"))

        val deletions = deletionsSlot.captured
        assertTrue("lastSeen should be deleted from root doc", deletions.containsKey("lastSeen"))
        assertFalse("isAdmin must NOT be deleted from root doc", deletions.containsKey("isAdmin"))
        assertFalse("accountStatus must NOT be deleted from root doc", deletions.containsKey("accountStatus"))
        assertFalse("admin must NOT be deleted from root doc", deletions.containsKey("admin"))

        unmockkStatic("kotlinx.coroutines.tasks.TasksKt")
    }

    @Test
    fun `getOrCreateProfile does not attempt private settings updates when document only contains protected fields`() = runBlocking {
        val userId = "user123"
        val firebaseUser = mockk<FirebaseUser>()
        every { firebaseUser.uid } returns userId
        every { firebaseUser.email } returns "test@example.com"
        every { firebaseUser.displayName } returns "Test User"
        every { firebaseUser.reload() } returns mockk(relaxed = true)
        every { auth.currentUser } returns firebaseUser

        val snapshot = mockk<DocumentSnapshot>()
        val user = User(id = userId, anonymousName = "Name", anonymousId = "usr_123", anonymousSigil = "23", sigilSeed = "seed", sigilConfig = SigilConfig(seed = "seed", version = 3))
        every { snapshot.exists() } returns true
        every { snapshot.toObject(User::class.java) } returns user
        every { snapshot.id } returns userId

        val rootData = mapOf("isAdmin" to true, "accountStatus" to "ACTIVE", "admin" to true)
        every { snapshot.get(any<String>()) } answers {
            val key = firstArg<String>()
            rootData[key]
        }

        val privateSnapshot = mockk<DocumentSnapshot>()
        every { privateSnapshot.exists() } returns true

        val transaction = mockk<Transaction>(relaxed = true)

        every { transaction.get(any<DocumentReference>()) } answers {
            val ref = firstArg<DocumentReference>()
            if (ref.path.contains("private")) privateSnapshot else snapshot
        }

        every { firestore.runTransaction<Any>(any()) } answers {
            val block = firstArg<Transaction.Function<Any>>()
            val result = block.apply(transaction)
            val successTask = mockk<Task<Any>>(relaxed = true)
            coEvery { successTask.await() } returns (result ?: mockk())
            successTask
        }

        val result = repository.getOrCreateProfile()

        assertTrue(result.isSuccess)
        verify(exactly = 0) { transaction.set(any(), any(), any()) }
        verify(exactly = 0) { transaction.update(any<DocumentReference>(), any()) }

        unmockkStatic("kotlinx.coroutines.tasks.TasksKt")
    }

    @Test
    fun `new profile creates an ACTIVE username reservation`() = runBlocking {
        val userId = "user_new_123"
        val firebaseUser = mockk<FirebaseUser>()
        every { firebaseUser.uid } returns userId
        every { firebaseUser.email } returns "new@example.com"
        every { firebaseUser.displayName } returns "New User"
        every { firebaseUser.reload() } returns mockk(relaxed = true)
        every { auth.currentUser } returns firebaseUser

        val userRef = mockk<DocumentReference>(relaxed = true)
        val privateRef = mockk<DocumentReference>(relaxed = true)
        every { mockColl.document(userId) } returns userRef
        every { userRef.collection("private").document("settings") } returns privateRef

        val snapshot = mockk<DocumentSnapshot>()
        every { snapshot.exists() } returns false

        val usernameSnap = mockk<DocumentSnapshot>()
        every { usernameSnap.exists() } returns false

        val transaction = mockk<Transaction>(relaxed = true)
        every { transaction.get(userRef) } returns snapshot
        every { transaction.get(any<DocumentReference>()) } returns usernameSnap

        val setMapSlots = mutableListOf<Map<String, Any>>()
        val setDocRefs = mutableListOf<DocumentReference>()
        every { transaction.set(capture(setDocRefs), capture(setMapSlots)) } returns transaction

        every { firestore.runTransaction<Any>(any()) } answers {
            val block = firstArg<Transaction.Function<Any>>()
            val result = block.apply(transaction)
            val task = mockk<Task<Any>>(relaxed = true)
            coEvery { task.await() } returns (result ?: mockk())
            task
        }

        val result = repository.getOrCreateProfile()

        assertTrue(result.isSuccess)
        assertTrue("isNewUser should be true", result.getOrNull()?.isNewUser == true)

        val usernameReservationIndex = setMapSlots.indexOfFirst { it["status"] == "ACTIVE" && it["reserved"] == true }
        assertTrue("ACTIVE username reservation map should be written", usernameReservationIndex >= 0)
        val reservationMap = setMapSlots[usernameReservationIndex]
        assertEquals(true, reservationMap["reserved"])
        assertEquals("ACTIVE", reservationMap["status"])
        assertTrue("createdAt timestamp should be set", reservationMap.containsKey("createdAt"))

        unmockkStatic("kotlinx.coroutines.tasks.TasksKt")
    }

    @Test
    fun `existing profile missing a reservation receives a lazy ACTIVE reservation`() = runBlocking {
        val userId = "user_existing_123"
        val firebaseUser = mockk<FirebaseUser>()
        every { firebaseUser.uid } returns userId
        every { firebaseUser.email } returns "existing@example.com"
        every { firebaseUser.displayName } returns "Existing User"
        every { firebaseUser.reload() } returns mockk(relaxed = true)
        every { auth.currentUser } returns firebaseUser

        val userRef = mockk<DocumentReference>(relaxed = true)
        val privateRef = mockk<DocumentReference>(relaxed = true)
        val usernameRef = mockk<DocumentReference>(relaxed = true)

        every { mockColl.document(userId) } returns userRef
        every { userRef.collection("private").document("settings") } returns privateRef
        every { mockColl.document("existing_name") } returns usernameRef

        val snapshot = mockk<DocumentSnapshot>()
        val existingUser = User(id = userId, anonymousName = "existing_name", anonymousId = "usr_123", anonymousSigil = "23", sigilSeed = "seed", sigilConfig = SigilConfig(seed = "seed", version = 3))
        every { snapshot.exists() } returns true
        every { snapshot.toObject(User::class.java) } returns existingUser
        every { snapshot.id } returns userId
        every { snapshot.get(any<String>()) } returns null

        val privateSnapshot = mockk<DocumentSnapshot>()
        every { privateSnapshot.exists() } returns true

        val usernameSnap = mockk<DocumentSnapshot>()
        every { usernameSnap.exists() } returns false // Missing reservation document!

        val transaction = mockk<Transaction>(relaxed = true)
        every { transaction.get(userRef) } returns snapshot
        every { transaction.get(privateRef) } returns privateSnapshot
        every { transaction.get(usernameRef) } returns usernameSnap

        val setMapSlots = mutableListOf<Map<String, Any>>()
        val setDocRefs = mutableListOf<DocumentReference>()
        every { transaction.set(capture(setDocRefs), capture(setMapSlots)) } returns transaction

        every { firestore.runTransaction<Any>(any()) } answers {
            val block = firstArg<Transaction.Function<Any>>()
            val result = block.apply(transaction)
            val task = mockk<Task<Any>>(relaxed = true)
            coEvery { task.await() } returns (result ?: mockk())
            task
        }

        val result = repository.getOrCreateProfile()

        assertTrue(result.isSuccess)
        val lazyReservationIndex = setMapSlots.indexOfFirst { it["status"] == "ACTIVE" && it["reserved"] == true }
        assertTrue("Lazy ACTIVE reservation should be created", lazyReservationIndex >= 0)
        val reservationMap = setMapSlots[lazyReservationIndex]
        assertEquals(true, reservationMap["reserved"])
        assertEquals("ACTIVE", reservationMap["status"])
        assertTrue(reservationMap.containsKey("createdAt"))

        unmockkStatic("kotlinx.coroutines.tasks.TasksKt")
    }

    @Test
    fun `normal identity change retires old ACTIVE reservation and creates new ACTIVE reservation`() = runBlocking {
        every { auth.currentUser } returns mockk(relaxed = true)
        coEvery { regCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser

        val userId = "user123"
        val userRef = mockk<DocumentReference>(relaxed = true)
        val userSnap = mockk<DocumentSnapshot>()
        val existingUser = User(id = userId, anonymousName = "Old Name")
        every { mockColl.document(userId) } returns userRef
        every { userSnap.exists() } returns true
        every { userSnap.toObject(User::class.java) } returns existingUser
        every { userSnap.id } returns userId

        val userGetTask = mockk<Task<DocumentSnapshot>>(relaxed = true)
        every { userRef.get() } returns userGetTask
        coEvery { userGetTask.await() } returns userSnap

        val newUsernameRef = mockk<DocumentReference>(relaxed = true)
        every { mockColl.document("newname") } returns newUsernameRef

        val newUsernameSnap = mockk<DocumentSnapshot>()
        every { newUsernameSnap.exists() } returns false

        val oldUsernameRef = mockk<DocumentReference>(relaxed = true)
        every { mockColl.document("old name") } returns oldUsernameRef

        val userDocInTx = mockk<DocumentSnapshot>()
        every { userDocInTx.getString("anonymousName") } returns "Old Name"

        val oldUsernameDocInTx = mockk<DocumentSnapshot>()
        every { oldUsernameDocInTx.exists() } returns true
        val createdAtTs = mockk<Timestamp>()
        every { oldUsernameDocInTx.get("createdAt") } returns createdAtTs

        val transaction = mockk<Transaction>(relaxed = true)
        every { transaction.get(newUsernameRef) } returns newUsernameSnap
        every { transaction.get(userRef) } returns userDocInTx
        every { transaction.get(oldUsernameRef) } returns oldUsernameDocInTx

        val newSetMapSlot = slot<Map<String, Any>>()
        every { transaction.set(eq(newUsernameRef), capture(newSetMapSlot)) } returns transaction

        val oldSetMapSlot = slot<Map<String, Any>>()
        every { transaction.set(eq(oldUsernameRef), capture(oldSetMapSlot)) } returns transaction

        every { firestore.runTransaction<Unit>(any()) } answers {
            val block = firstArg<Transaction.Function<Unit>>()
            block.apply(transaction)
            val task = mockk<Task<Unit>>(relaxed = true)
            coEvery { task.await() } returns Unit
            task
        }

        val result = repository.createUsername(userId, "NewName")

        assertTrue(result.isSuccess)
        assertEquals("ACTIVE", newSetMapSlot.captured["status"])
        assertEquals(true, newSetMapSlot.captured["reserved"])

        assertEquals("RETIRED", oldSetMapSlot.captured["status"])
        assertEquals(true, oldSetMapSlot.captured["reserved"])
        assertEquals(createdAtTs, oldSetMapSlot.captured["createdAt"])
    }

    @Test
    fun `identity change with missing legacy old reservation succeeds without PERMISSION_DENIED`() = runBlocking {
        every { auth.currentUser } returns mockk(relaxed = true)
        coEvery { regCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser

        val userId = "user123"
        val userRef = mockk<DocumentReference>(relaxed = true)
        val userSnap = mockk<DocumentSnapshot>()
        val existingUser = User(id = userId, anonymousName = "Legacy Old Name")
        every { mockColl.document(userId) } returns userRef
        every { userSnap.exists() } returns true
        every { userSnap.toObject(User::class.java) } returns existingUser
        every { userSnap.id } returns userId

        val userGetTask = mockk<Task<DocumentSnapshot>>(relaxed = true)
        every { userRef.get() } returns userGetTask
        coEvery { userGetTask.await() } returns userSnap

        val newUsernameRef = mockk<DocumentReference>(relaxed = true)
        every { mockColl.document("newname") } returns newUsernameRef

        val newUsernameSnap = mockk<DocumentSnapshot>()
        every { newUsernameSnap.exists() } returns false

        val oldUsernameRef = mockk<DocumentReference>(relaxed = true)
        every { mockColl.document("legacy old name") } returns oldUsernameRef

        val userDocInTx = mockk<DocumentSnapshot>()
        every { userDocInTx.getString("anonymousName") } returns "Legacy Old Name"

        val oldUsernameDocInTx = mockk<DocumentSnapshot>()
        every { oldUsernameDocInTx.exists() } returns false

        val transaction = mockk<Transaction>(relaxed = true)
        every { transaction.get(newUsernameRef) } returns newUsernameSnap
        every { transaction.get(userRef) } returns userDocInTx
        every { transaction.get(oldUsernameRef) } returns oldUsernameDocInTx

        val newSetMapSlot = slot<Map<String, Any>>()
        every { transaction.set(eq(newUsernameRef), capture(newSetMapSlot)) } returns transaction

        every { firestore.runTransaction<Unit>(any()) } answers {
            val block = firstArg<Transaction.Function<Unit>>()
            block.apply(transaction)
            val task = mockk<Task<Unit>>(relaxed = true)
            coEvery { task.await() } returns Unit
            task
        }

        val result = repository.createUsername(userId, "NewName")

        assertTrue("Update must succeed even when old username reservation doc is missing", result.isSuccess)
        assertEquals("ACTIVE", newSetMapSlot.captured["status"])
        verify(exactly = 0) { transaction.set(eq(oldUsernameRef), any()) }
    }

    @Test
    fun `createUsername with leading and trailing whitespace stores trimmed anonymousName`() = runBlocking {
        every { auth.currentUser } returns mockk(relaxed = true)
        coEvery { regCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser

        val userId = "user123"
        val userRef = mockk<DocumentReference>(relaxed = true)
        val userSnap = mockk<DocumentSnapshot>()
        val existingUser = User(id = userId, anonymousName = "OldName")
        every { mockColl.document(userId) } returns userRef
        every { userSnap.exists() } returns true
        every { userSnap.toObject(User::class.java) } returns existingUser
        every { userSnap.id } returns userId

        val userGetTask = mockk<Task<DocumentSnapshot>>(relaxed = true)
        every { userRef.get() } returns userGetTask
        coEvery { userGetTask.await() } returns userSnap

        val newUsernameRef = mockk<DocumentReference>(relaxed = true)
        every { mockColl.document("paddedname") } returns newUsernameRef

        val newUsernameSnap = mockk<DocumentSnapshot>()
        every { newUsernameSnap.exists() } returns false

        val oldUsernameRef = mockk<DocumentReference>(relaxed = true)
        every { mockColl.document("oldname") } returns oldUsernameRef

        val userDocInTx = mockk<DocumentSnapshot>()
        every { userDocInTx.getString("anonymousName") } returns "OldName"

        val oldUsernameDocInTx = mockk<DocumentSnapshot>()
        every { oldUsernameDocInTx.exists() } returns true
        every { oldUsernameDocInTx.get("createdAt") } returns null

        val transaction = mockk<Transaction>(relaxed = true)
        every { transaction.get(newUsernameRef) } returns newUsernameSnap
        every { transaction.get(userRef) } returns userDocInTx
        every { transaction.get(oldUsernameRef) } returns oldUsernameDocInTx

        val newSetMapSlot = slot<Map<String, Any>>()
        every { transaction.set(eq(newUsernameRef), capture(newSetMapSlot)) } returns transaction

        val oldSetMapSlot = slot<Map<String, Any>>()
        every { transaction.set(eq(oldUsernameRef), capture(oldSetMapSlot)) } returns transaction

        val userUpdateSlot = slot<Map<String, Any>>()
        every { transaction.update(eq(userRef), capture(userUpdateSlot)) } returns transaction

        every { firestore.runTransaction<Unit>(any()) } answers {
            val block = firstArg<Transaction.Function<Unit>>()
            block.apply(transaction)
            val task = mockk<Task<Unit>>(relaxed = true)
            coEvery { task.await() } returns Unit
            task
        }

        val result = repository.createUsername(userId, "  PaddedName  ")

        assertTrue(result.isSuccess)
        assertEquals("PaddedName", userUpdateSlot.captured["anonymousName"])
    }

    @Test
    fun `legacy padded Jonathan profile is repaired before identity retirement and Jonathan reservation is retired`() = runBlocking {
        every { auth.currentUser } returns mockk(relaxed = true)
        coEvery { regCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser

        val userId = "user_jonathan"
        val userRef = mockk<DocumentReference>(relaxed = true)
        val userSnap = mockk<DocumentSnapshot>()
        val legacyUser = User(id = userId, anonymousName = "Jonathan ")
        every { mockColl.document(userId) } returns userRef
        every { userSnap.exists() } returns true
        every { userSnap.toObject(User::class.java) } returns legacyUser
        every { userSnap.id } returns userId

        val userGetTask = mockk<Task<DocumentSnapshot>>(relaxed = true)
        every { userRef.get() } returns userGetTask
        coEvery { userGetTask.await() } returns userSnap

        val repairUpdateTask = mockk<Task<Void>>(relaxed = true)
        every { userRef.update("anonymousName", "Jonathan") } returns repairUpdateTask
        coEvery { repairUpdateTask.await() } returns mockk(relaxed = true)

        val newUsernameRef = mockk<DocumentReference>(relaxed = true)
        every { mockColl.document("newidentity") } returns newUsernameRef

        val newUsernameSnap = mockk<DocumentSnapshot>()
        every { newUsernameSnap.exists() } returns false

        val oldUsernameRef = mockk<DocumentReference>(relaxed = true)
        every { mockColl.document("jonathan") } returns oldUsernameRef

        val userDocInTx = mockk<DocumentSnapshot>()
        every { userDocInTx.getString("anonymousName") } returns "Jonathan"

        val oldUsernameDocInTx = mockk<DocumentSnapshot>()
        every { oldUsernameDocInTx.exists() } returns true
        val createdAtTs = mockk<Timestamp>()
        every { oldUsernameDocInTx.get("createdAt") } returns createdAtTs

        val transaction = mockk<Transaction>(relaxed = true)
        every { transaction.get(newUsernameRef) } returns newUsernameSnap
        every { transaction.get(userRef) } returns userDocInTx
        every { transaction.get(oldUsernameRef) } returns oldUsernameDocInTx

        val newSetMapSlot = slot<Map<String, Any>>()
        every { transaction.set(eq(newUsernameRef), capture(newSetMapSlot)) } returns transaction

        val oldSetMapSlot = slot<Map<String, Any>>()
        every { transaction.set(eq(oldUsernameRef), capture(oldSetMapSlot)) } returns transaction

        every { firestore.runTransaction<Unit>(any()) } answers {
            val block = firstArg<Transaction.Function<Unit>>()
            block.apply(transaction)
            val task = mockk<Task<Unit>>(relaxed = true)
            coEvery { task.await() } returns Unit
            task
        }

        val result = repository.createUsername(userId, "NewIdentity")

        assertTrue(result.isSuccess)
        verify { userRef.update("anonymousName", "Jonathan") }
        assertEquals("RETIRED", oldSetMapSlot.captured["status"])
        assertEquals(true, oldSetMapSlot.captured["reserved"])
        assertEquals("ACTIVE", newSetMapSlot.captured["status"])
    }

    @Test
    fun `legacy reservation without status field can still be retired`() = runBlocking {
        every { auth.currentUser } returns mockk(relaxed = true)
        coEvery { regCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser

        val userId = "user123"
        val userRef = mockk<DocumentReference>(relaxed = true)
        val userSnap = mockk<DocumentSnapshot>()
        val existingUser = User(id = userId, anonymousName = "LegacyName")
        every { mockColl.document(userId) } returns userRef
        every { userSnap.exists() } returns true
        every { userSnap.toObject(User::class.java) } returns existingUser
        every { userSnap.id } returns userId

        val userGetTask = mockk<Task<DocumentSnapshot>>(relaxed = true)
        every { userRef.get() } returns userGetTask
        coEvery { userGetTask.await() } returns userSnap

        val newUsernameRef = mockk<DocumentReference>(relaxed = true)
        every { mockColl.document("nextname") } returns newUsernameRef

        val newUsernameSnap = mockk<DocumentSnapshot>()
        every { newUsernameSnap.exists() } returns false

        val oldUsernameRef = mockk<DocumentReference>(relaxed = true)
        every { mockColl.document("legacyname") } returns oldUsernameRef

        val userDocInTx = mockk<DocumentSnapshot>()
        every { userDocInTx.getString("anonymousName") } returns "LegacyName"

        val oldUsernameDocInTx = mockk<DocumentSnapshot>()
        every { oldUsernameDocInTx.exists() } returns true
        every { oldUsernameDocInTx.getString("status") } returns null
        every { oldUsernameDocInTx.get("createdAt") } returns null

        val transaction = mockk<Transaction>(relaxed = true)
        every { transaction.get(newUsernameRef) } returns newUsernameSnap
        every { transaction.get(userRef) } returns userDocInTx
        every { transaction.get(oldUsernameRef) } returns oldUsernameDocInTx

        val newSetMapSlot = slot<Map<String, Any>>()
        every { transaction.set(eq(newUsernameRef), capture(newSetMapSlot)) } returns transaction

        val oldSetMapSlot = slot<Map<String, Any>>()
        every { transaction.set(eq(oldUsernameRef), capture(oldSetMapSlot)) } returns transaction

        every { firestore.runTransaction<Unit>(any()) } answers {
            val block = firstArg<Transaction.Function<Unit>>()
            block.apply(transaction)
            val task = mockk<Task<Unit>>(relaxed = true)
            coEvery { task.await() } returns Unit
            task
        }

        val result = repository.createUsername(userId, "NextName")

        assertTrue(result.isSuccess)
        assertEquals("RETIRED", oldSetMapSlot.captured["status"])
        assertEquals(true, oldSetMapSlot.captured["reserved"])
    }

    @Test
    fun `permanent RETIRED identities remain unavailable`() = runBlocking {
        every { auth.currentUser } returns mockk(relaxed = true)
        coEvery { regCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser

        val usernameRef = mockk<DocumentReference>(relaxed = true)
        val usernameSnap = mockk<DocumentSnapshot>()
        every { usernameSnap.exists() } returns true
        every { usernameSnap.getString("status") } returns "RETIRED"
        
        val getTask = mockk<Task<DocumentSnapshot>>(relaxed = true)
        every { usernameRef.get() } returns getTask
        coEvery { getTask.await() } returns usernameSnap
        every { mockColl.document("retiredname") } returns usernameRef

        val availResult = repository.isUsernameAvailable("retiredname")
        assertTrue(availResult.isSuccess)
        assertFalse("Retired username must NOT be available", availResult.getOrThrow())
    }

    @Test
    fun `repair failure prevents identity transaction from executing`() = runBlocking {
        every { auth.currentUser } returns mockk(relaxed = true)
        coEvery { regCoordinator.ensureProfileExists() } returns RegistrationResult.SuccessExistingUser

        val userId = "user123"
        val userRef = mockk<DocumentReference>(relaxed = true)
        val userSnap = mockk<DocumentSnapshot>()
        val legacyUser = User(id = userId, anonymousName = "Jonathan ")
        every { mockColl.document(userId) } returns userRef
        every { userSnap.exists() } returns true
        every { userSnap.toObject(User::class.java) } returns legacyUser
        every { userSnap.id } returns userId

        val userGetTask = mockk<Task<DocumentSnapshot>>(relaxed = true)
        every { userRef.get() } returns userGetTask
        coEvery { userGetTask.await() } returns userSnap

        val repairUpdateTask = mockk<Task<Void>>(relaxed = true)
        every { userRef.update("anonymousName", "Jonathan") } returns repairUpdateTask
        coEvery { repairUpdateTask.await() } throws FirebaseFirestoreException("Permission denied", FirebaseFirestoreException.Code.PERMISSION_DENIED)

        val result = repository.createUsername(userId, "NewName")

        assertTrue(result.isFailure)
        verify(exactly = 0) { firestore.runTransaction<Unit>(any()) }
    }

    @Test
    fun `streamUserProfile emits mapped user for existing public profile`() = runBlocking {
        val personaId = "usr_ALICE"
        val mockProfilesColl = mockk<CollectionReference>(relaxed = true)
        val mockProfileDocRef = mockk<DocumentReference>(relaxed = true)
        every { firestore.collection("profiles") } returns mockProfilesColl
        every { mockProfilesColl.document(personaId) } returns mockProfileDocRef

        val listenerSlot = slot<EventListener<DocumentSnapshot>>()
        every { mockProfileDocRef.addSnapshotListener(capture(listenerSlot)) } returns mockk(relaxed = true)

        var emittedUser: User? = null
        val flow = repository.streamUserProfile(personaId)
        val job = launch(Dispatchers.Unconfined) {
            flow.collect { user ->
                emittedUser = user
            }
        }

        val snapshot = mockk<DocumentSnapshot>()
        every { snapshot.exists() } returns true
        every { snapshot.getString("name") } returns "Alice"
        every { snapshot.getString("sigil") } returns "sigil_a"
        every { snapshot.getString("sigilSeed") } returns "seed_a"
        every { snapshot.getString("sigilColor") } returns "#FFD700"
        every { snapshot.getString("bio") } returns "Listening quietly at dawn."
        every { snapshot.getLong(any()) } returns 5L
        every { snapshot.get("avatarConfig") } returns null

        listenerSlot.captured.onEvent(snapshot, null)

        assertNotNull(emittedUser)
        assertEquals(personaId, emittedUser?.id)
        assertEquals("Alice", emittedUser?.anonymousName)
        assertEquals("Listening quietly at dawn.", emittedUser?.bio)
        assertEquals(AvatarConfiguration.DEFAULT, emittedUser?.avatarConfig)

        job.cancel()

        verify(exactly = 0) { firestore.collection("persona_mapping") }
    }

    @Test
    fun `streamUserProfile emits null for missing public profile without reading persona_mapping or users`() = runBlocking {
        val personaId = "usr_MISSING"
        val mockProfilesColl = mockk<CollectionReference>(relaxed = true)
        val mockProfileDocRef = mockk<DocumentReference>(relaxed = true)
        every { firestore.collection("profiles") } returns mockProfilesColl
        every { mockProfilesColl.document(personaId) } returns mockProfileDocRef

        val listenerSlot = slot<EventListener<DocumentSnapshot>>()
        every { mockProfileDocRef.addSnapshotListener(capture(listenerSlot)) } returns mockk(relaxed = true)

        var emittedValue: User? = User(id = "sentinel")
        val flow = repository.streamUserProfile(personaId)
        val job = launch(Dispatchers.Unconfined) {
            flow.collect { emittedValue = it }
        }

        val snapshot = mockk<DocumentSnapshot>()
        every { snapshot.exists() } returns false

        listenerSlot.captured.onEvent(snapshot, null)

        assertEquals(null, emittedValue)
        job.cancel()

        verify(exactly = 0) { firestore.collection("persona_mapping") }
    }

    @Test
    fun `streamUserProfile cleans up profile listener on cancellation`() = runBlocking {
        val personaId = "usr_BOB"
        val mockProfilesColl = mockk<CollectionReference>(relaxed = true)
        val mockProfileDocRef = mockk<DocumentReference>(relaxed = true)
        val mockRegistration = mockk<ListenerRegistration>(relaxed = true)

        every { firestore.collection("profiles") } returns mockProfilesColl
        every { mockProfilesColl.document(personaId) } returns mockProfileDocRef
        every { mockProfileDocRef.addSnapshotListener(any()) } returns mockRegistration

        val flow = repository.streamUserProfile(personaId)
        val job = launch(Dispatchers.Unconfined) {
            flow.collect {}
        }

        job.cancel()

        verify(exactly = 1) { mockRegistration.remove() }
    }

    @Test
    fun `getArtifactResonators resolves public profiles in order and omits missing profiles without querying persona_mapping`() = runBlocking {
        val artifactId = "art123"

        val mockReactionsColl = mockk<CollectionReference>(relaxed = true)
        val mockQuery = mockk<Query>(relaxed = true)
        val reactionSnapshot = mockk<QuerySnapshot>()
        
        val doc1 = mockk<QueryDocumentSnapshot>()
        val doc2 = mockk<QueryDocumentSnapshot>()
        val doc3 = mockk<QueryDocumentSnapshot>()

        every { doc1.getString("authorAnonymousId") } returns "usr_1"
        every { doc2.getString("authorAnonymousId") } returns "usr_2"
        every { doc3.getString("authorAnonymousId") } returns "usr_3"
        every { reactionSnapshot.documents } returns listOf(doc1, doc2, doc3)
        every { reactionSnapshot.isEmpty } returns false

        every { firestore.collection("artifact_reactions") } returns mockReactionsColl
        every { mockReactionsColl.whereEqualTo("artifactId", artifactId) } returns mockQuery
        every { mockQuery.orderBy("createdAt", Query.Direction.DESCENDING) } returns mockQuery
        every { mockQuery.limit(20L) } returns mockQuery

        val reactionGetTask = mockk<Task<QuerySnapshot>>(relaxed = true)
        every { mockQuery.get() } returns reactionGetTask
        coEvery { reactionGetTask.await() } returns reactionSnapshot

        val mockProfilesColl = mockk<CollectionReference>(relaxed = true)
        val mockProfileWhereQuery = mockk<Query>(relaxed = true)
        val profilesSnapshot = mockk<QuerySnapshot>()

        val profileDoc1 = mockk<QueryDocumentSnapshot>(relaxed = true)
        every { profileDoc1.id } returns "usr_1"
        every { profileDoc1.getString("name") } returns "User One"

        val profileDoc3 = mockk<QueryDocumentSnapshot>(relaxed = true)
        every { profileDoc3.id } returns "usr_3"
        every { profileDoc3.getString("name") } returns "User Three"

        // usr_2 is missing from profilesSnapshot
        every { profilesSnapshot.documents } returns listOf(profileDoc1, profileDoc3)

        every { firestore.collection("profiles") } returns mockProfilesColl
        every { mockProfilesColl.whereIn(any<FieldPath>(), listOf("usr_1", "usr_2", "usr_3")) } returns mockProfileWhereQuery

        val profilesGetTask = mockk<Task<QuerySnapshot>>(relaxed = true)
        every { mockProfileWhereQuery.get() } returns profilesGetTask
        coEvery { profilesGetTask.await() } returns profilesSnapshot

        val result = repository.getArtifactResonators(artifactId)

        assertTrue(result.isSuccess)
        val (users, lastVisible) = result.getOrThrow()

        assertEquals(2, users.size)
        assertEquals("usr_1", users[0].anonymousId)
        assertEquals("usr_3", users[1].anonymousId)
        assertEquals(doc3, lastVisible)

        verify(exactly = 0) { firestore.collection("persona_mapping") }
    }

    @Test
    fun `getArtifactResonators supports pagination with lastVisible cursor`() = runBlocking {
        val artifactId = "art123"
        val cursorDoc = mockk<DocumentSnapshot>()

        val mockReactionsColl = mockk<CollectionReference>(relaxed = true)
        val mockQuery = mockk<Query>(relaxed = true)
        val emptySnapshot = mockk<QuerySnapshot>()
        every { emptySnapshot.isEmpty } returns true

        every { firestore.collection("artifact_reactions") } returns mockReactionsColl
        every { mockReactionsColl.whereEqualTo("artifactId", artifactId) } returns mockQuery
        every { mockQuery.orderBy("createdAt", Query.Direction.DESCENDING) } returns mockQuery
        every { mockQuery.limit(20L) } returns mockQuery
        every { mockQuery.startAfter(cursorDoc) } returns mockQuery

        val task = mockk<Task<QuerySnapshot>>(relaxed = true)
        every { mockQuery.get() } returns task
        coEvery { task.await() } returns emptySnapshot

        val result = repository.getArtifactResonators(artifactId, lastVisible = cursorDoc)

        assertTrue(result.isSuccess)
        verify { mockQuery.startAfter(cursorDoc) }
    }

    @Test
    fun `fetchAuthoritativeRelationshipGeneration returns 0L when relationship document does not exist`() = runBlocking {
        val actorUid = "actor_1"
        val targetAnonId = "target_1"
        val userDoc = mockk<DocumentReference>(relaxed = true)
        val relColl = mockk<CollectionReference>(relaxed = true)
        val relDoc = mockk<DocumentReference>(relaxed = true)
        val snapshot = mockk<DocumentSnapshot>()
        val getTask = mockk<Task<DocumentSnapshot>>(relaxed = true)

        every { mockColl.document(actorUid) } returns userDoc
        every { userDoc.collection("relationships") } returns relColl
        every { relColl.document(targetAnonId) } returns relDoc
        every { relDoc.get(Source.SERVER) } returns getTask
        coEvery { getTask.await() } returns snapshot
        every { snapshot.exists() } returns false

        val result = repository.fetchAuthoritativeRelationshipGeneration(actorUid, targetAnonId)

        assertTrue(result.isSuccess)
        assertEquals(0L, result.getOrThrow())
    }

    @Test
    fun `fetchAuthoritativeRelationshipGeneration returns 0L when existing document has generation zero`() = runBlocking {
        val actorUid = "actor_1"
        val targetAnonId = "target_1"
        val userDoc = mockk<DocumentReference>(relaxed = true)
        val relColl = mockk<CollectionReference>(relaxed = true)
        val relDoc = mockk<DocumentReference>(relaxed = true)
        val snapshot = mockk<DocumentSnapshot>()
        val getTask = mockk<Task<DocumentSnapshot>>(relaxed = true)

        every { mockColl.document(actorUid) } returns userDoc
        every { userDoc.collection("relationships") } returns relColl
        every { relColl.document(targetAnonId) } returns relDoc
        every { relDoc.get(Source.SERVER) } returns getTask
        coEvery { getTask.await() } returns snapshot
        every { snapshot.exists() } returns true
        every { snapshot.contains("generation") } returns true
        every { snapshot.get("generation") } returns 0L

        val result = repository.fetchAuthoritativeRelationshipGeneration(actorUid, targetAnonId)

        assertTrue(result.isSuccess)
        assertEquals(0L, result.getOrThrow())
    }

    @Test
    fun `fetchAuthoritativeRelationshipGeneration returns 5L when existing document has generation 5`() = runBlocking {
        val actorUid = "actor_1"
        val targetAnonId = "target_1"
        val userDoc = mockk<DocumentReference>(relaxed = true)
        val relColl = mockk<CollectionReference>(relaxed = true)
        val relDoc = mockk<DocumentReference>(relaxed = true)
        val snapshot = mockk<DocumentSnapshot>()
        val getTask = mockk<Task<DocumentSnapshot>>(relaxed = true)

        every { mockColl.document(actorUid) } returns userDoc
        every { userDoc.collection("relationships") } returns relColl
        every { relColl.document(targetAnonId) } returns relDoc
        every { relDoc.get(Source.SERVER) } returns getTask
        coEvery { getTask.await() } returns snapshot
        every { snapshot.exists() } returns true
        every { snapshot.contains("generation") } returns true
        every { snapshot.get("generation") } returns 5L

        val result = repository.fetchAuthoritativeRelationshipGeneration(actorUid, targetAnonId)

        assertTrue(result.isSuccess)
        assertEquals(5L, result.getOrThrow())
    }

    @Test
    fun `fetchAuthoritativeRelationshipGeneration returns DataCorruption when existing document missing generation field`() = runBlocking {
        val actorUid = "actor_1"
        val targetAnonId = "target_1"
        val userDoc = mockk<DocumentReference>(relaxed = true)
        val relColl = mockk<CollectionReference>(relaxed = true)
        val relDoc = mockk<DocumentReference>(relaxed = true)
        val snapshot = mockk<DocumentSnapshot>()
        val getTask = mockk<Task<DocumentSnapshot>>(relaxed = true)

        every { mockColl.document(actorUid) } returns userDoc
        every { userDoc.collection("relationships") } returns relColl
        every { relColl.document(targetAnonId) } returns relDoc
        every { relDoc.get(Source.SERVER) } returns getTask
        coEvery { getTask.await() } returns snapshot
        every { snapshot.exists() } returns true
        every { snapshot.contains("generation") } returns false
        every { snapshot.get("generation") } returns null

        val result = repository.fetchAuthoritativeRelationshipGeneration(actorUid, targetAnonId)

        assertTrue(result.isFailure)
        val exc = result.exceptionOrNull()
        assertTrue("Error must be AppError.DataCorruption", exc is AppError.DataCorruption)
        assertTrue(exc?.message?.contains("generation field is missing") == true)
    }

    @Test
    fun `fetchAuthoritativeRelationshipGeneration returns DataCorruption when existing document has string generation`() = runBlocking {
        val actorUid = "actor_1"
        val targetAnonId = "target_1"
        val userDoc = mockk<DocumentReference>(relaxed = true)
        val relColl = mockk<CollectionReference>(relaxed = true)
        val relDoc = mockk<DocumentReference>(relaxed = true)
        val snapshot = mockk<DocumentSnapshot>()
        val getTask = mockk<Task<DocumentSnapshot>>(relaxed = true)

        every { mockColl.document(actorUid) } returns userDoc
        every { userDoc.collection("relationships") } returns relColl
        every { relColl.document(targetAnonId) } returns relDoc
        every { relDoc.get(Source.SERVER) } returns getTask
        coEvery { getTask.await() } returns snapshot
        every { snapshot.exists() } returns true
        every { snapshot.contains("generation") } returns true
        every { snapshot.get("generation") } returns "five"

        val result = repository.fetchAuthoritativeRelationshipGeneration(actorUid, targetAnonId)

        assertTrue(result.isFailure)
        val exc = result.exceptionOrNull()
        assertTrue("Error must be AppError.DataCorruption", exc is AppError.DataCorruption)
        assertTrue(exc?.message?.contains("invalid type") == true)
    }

    @Test
    fun `fetchAuthoritativeRelationshipGeneration returns DataCorruption when existing document has double generation 5_5`() = runBlocking {
        val actorUid = "actor_1"
        val targetAnonId = "target_1"
        val userDoc = mockk<DocumentReference>(relaxed = true)
        val relColl = mockk<CollectionReference>(relaxed = true)
        val relDoc = mockk<DocumentReference>(relaxed = true)
        val snapshot = mockk<DocumentSnapshot>()
        val getTask = mockk<Task<DocumentSnapshot>>(relaxed = true)

        every { mockColl.document(actorUid) } returns userDoc
        every { userDoc.collection("relationships") } returns relColl
        every { relColl.document(targetAnonId) } returns relDoc
        every { relDoc.get(Source.SERVER) } returns getTask
        coEvery { getTask.await() } returns snapshot
        every { snapshot.exists() } returns true
        every { snapshot.contains("generation") } returns true
        every { snapshot.get("generation") } returns 5.5

        val result = repository.fetchAuthoritativeRelationshipGeneration(actorUid, targetAnonId)

        assertTrue(result.isFailure)
        val exc = result.exceptionOrNull()
        assertTrue("Error must be AppError.DataCorruption", exc is AppError.DataCorruption)
        assertTrue(exc?.message?.contains("unsupported numeric representation") == true)
    }

    @Test
    fun `fetchAuthoritativeRelationshipGeneration returns DataCorruption when existing document has negative generation`() = runBlocking {
        val actorUid = "actor_1"
        val targetAnonId = "target_1"
        val userDoc = mockk<DocumentReference>(relaxed = true)
        val relColl = mockk<CollectionReference>(relaxed = true)
        val relDoc = mockk<DocumentReference>(relaxed = true)
        val snapshot = mockk<DocumentSnapshot>()
        val getTask = mockk<Task<DocumentSnapshot>>(relaxed = true)

        every { mockColl.document(actorUid) } returns userDoc
        every { userDoc.collection("relationships") } returns relColl
        every { relColl.document(targetAnonId) } returns relDoc
        every { relDoc.get(Source.SERVER) } returns getTask
        coEvery { getTask.await() } returns snapshot
        every { snapshot.exists() } returns true
        every { snapshot.contains("generation") } returns true
        every { snapshot.get("generation") } returns -1L

        val result = repository.fetchAuthoritativeRelationshipGeneration(actorUid, targetAnonId)

        assertTrue(result.isFailure)
        val exc = result.exceptionOrNull()
        assertTrue("Error must be AppError.DataCorruption", exc is AppError.DataCorruption)
        assertTrue(exc?.message?.contains("cannot be negative") == true)
    }

    @Test
    fun `fetchAuthoritativeRelationshipGeneration returns original failure when Firestore server read fails`() = runBlocking {
        val actorUid = "actor_1"
        val targetAnonId = "target_1"
        val userDoc = mockk<DocumentReference>(relaxed = true)
        val relColl = mockk<CollectionReference>(relaxed = true)
        val relDoc = mockk<DocumentReference>(relaxed = true)
        val getTask = mockk<Task<DocumentSnapshot>>(relaxed = true)
        val firestoreError = FirebaseFirestoreException("Unavailable", FirebaseFirestoreException.Code.UNAVAILABLE)

        every { mockColl.document(actorUid) } returns userDoc
        every { userDoc.collection("relationships") } returns relColl
        every { relColl.document(targetAnonId) } returns relDoc
        every { relDoc.get(Source.SERVER) } returns getTask
        coEvery { getTask.await() } throws firestoreError

        val result = repository.fetchAuthoritativeRelationshipGeneration(actorUid, targetAnonId)

        assertTrue(result.isFailure)
        assertEquals(firestoreError, result.exceptionOrNull())
    }
}

