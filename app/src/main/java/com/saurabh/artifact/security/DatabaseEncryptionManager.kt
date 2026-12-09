package com.saurabh.artifact.security

import android.content.Context
import android.util.Base64
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import com.google.crypto.tink.Aead
import com.google.crypto.tink.KeyTemplates
import com.google.crypto.tink.aead.AeadConfig
import com.google.crypto.tink.integration.android.AndroidKeysetManager
import com.google.crypto.tink.subtle.AesGcmJce
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import com.saurabh.artifact.diagnostics.DiagnosticLogger
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import androidx.sqlite.db.SupportSQLiteOpenHelper
import com.saurabh.artifact.data.local.security.SafeSupportOpenHelper
import net.zetetic.database.sqlcipher.SQLiteDatabase
import net.zetetic.database.sqlcipher.SupportOpenHelperFactory
import java.io.File
import java.security.SecureRandom
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import javax.inject.Inject
import javax.inject.Named
import javax.inject.Singleton

sealed class PreloadResult {
    data object Success : PreloadResult()
    data object RecoveryRequired : PreloadResult()
    data object UnwrappedDatabaseRestored : PreloadResult()
    data object InitialSetup : PreloadResult()
    data class FatalFailure(val throwable: Throwable) : PreloadResult()
}

@Singleton
class DatabaseEncryptionManager @Inject constructor(
    @param:ApplicationContext private val context: Context,
    @Named("dbEncryptionDataStore") private val dataStore: DataStore<Preferences>,
    private val diagnosticLogger: DiagnosticLogger
) {
    private val googleAEAD: Aead by lazy {
        AeadConfig.register()
        AndroidKeysetManager.Builder()
            .withSharedPref(context, "master_keyset", "master_key_preference")
            .withKeyTemplate(KeyTemplates.get("AES256_GCM"))
            .withMasterKeyUri("android-keystore://db_master_key")
            .build()
            .keysetHandle
            .getPrimitive(Aead::class.java)
    }

    @Volatile
    private var cachedPassphrase: ByteArray? = null

    @Volatile
    private var isLocked: Boolean = false

    private val passphraseLock = Any()

    private fun userWrapperKey(uid: String) = stringPreferencesKey("recovery_passphrase_wrapper_$uid")

    /**
     * Checks if a recovery wrapper exists for the given UID or as legacy key.
     */
    fun isRecoverySetupForUser(uid: String?): Flow<Boolean> = dataStore.data
        .map { preferences ->
            if (uid != null) {
                if (preferences[userWrapperKey(uid)] != null) {
                    true
                } else {
                    val hasAnyUidKey = preferences.asMap().keys.any { it.name.startsWith("recovery_passphrase_wrapper_") }
                    if (!hasAnyUidKey) preferences[RECOVERY_WRAPPER_KEY] != null else false
                }
            } else {
                preferences[RECOVERY_WRAPPER_KEY] != null || preferences.asMap().keys.any { it.name.startsWith("recovery_passphrase_wrapper") }
            }
        }

    /**
     * Checks if any recovery wrapper exists in the local DataStore.
     */
    val isRecoverySetup: Flow<Boolean> = dataStore.data
        .map { preferences ->
            preferences[RECOVERY_WRAPPER_KEY] != null || preferences.asMap().keys.any { it.name.startsWith("recovery_passphrase_wrapper") }
        }

    /**
     * Returns true if the encryption manager is currently locked (e.g., after logout/cleanup).
     */
    fun isLocked(): Boolean = synchronized(passphraseLock) { isLocked }

    /**
     * Unlocks the encryption manager for a new authorized session.
     */
    fun unlockForSession() {
        synchronized(passphraseLock) {
            isLocked = false
        }
    }

    /**
     * Preloads and validates the database passphrase on a background thread.
     * Must be called during the startup sequence before the database is accessed.
     */
    suspend fun preload(): PreloadResult = withContext(Dispatchers.IO) {
        val wasLockedOnEntry = synchronized(passphraseLock) {
            if (cachedPassphrase != null && !isLocked) return@withContext PreloadResult.Success
            isLocked
        }

        try {
            val dbFile = context.getDatabasePath("artifact_db")
            val dbExists = dbFile.exists()

            val prefs = dataStore.data.first()
            val encryptedPassphrase = prefs[DB_PASSPHRASE_KEY]
            val recoveryWrapper = prefs[RECOVERY_WRAPPER_KEY] ?: prefs.asMap().keys.firstOrNull { it.name.startsWith("recovery_passphrase_wrapper") }

            if (encryptedPassphrase == null) {
                // If no passphrase but a recovery wrapper exists, this is a restore state requiring recovery
                if (recoveryWrapper != null) {
                    return@withContext PreloadResult.RecoveryRequired
                }
                
                // If an existing database file is present on disk without passphrase/wrapper preferences
                if (dbExists) {
                    diagnosticLogger.warn(DiagnosticCategory.SECURITY, "DB_UNWRAPPED_DATABASE_FOUND_MISSING_PASSPHRASE")
                    return@withContext PreloadResult.UnwrappedDatabaseRestored
                }

                // Pure new installation with no database file on disk
                val newPassphrase = generateAndStoreNewPassphrase()
                synchronized(passphraseLock) {
                    if (!wasLockedOnEntry && isLocked) {
                        newPassphrase.fill(0)
                        return@withContext PreloadResult.FatalFailure(DatabaseLockedException("Database was locked during preload"))
                    }
                    cachedPassphrase = newPassphrase
                }
                return@withContext PreloadResult.InitialSetup
            }

            try {
                val encryptedBytes = Base64.decode(encryptedPassphrase, Base64.DEFAULT)
                val decrypted = googleAEAD.decrypt(encryptedBytes, null)
                
                // VALIDATION: Check if this passphrase can actually open the database
                if (!validatePassphrase(decrypted)) {
                    diagnosticLogger.error(DiagnosticCategory.SECURITY, "DB_PASSPHRASE_VALIDATION_FAILED")
                    // If we have a recovery wrapper, offer recovery instead of wiping
                    if (recoveryWrapper != null) {
                        return@withContext PreloadResult.RecoveryRequired
                    }
                    if (dbExists) {
                        return@withContext PreloadResult.UnwrappedDatabaseRestored
                    }
                    val newPassphrase = generateAndStoreNewPassphrase()
                    synchronized(passphraseLock) {
                        if (!wasLockedOnEntry && isLocked) {
                            newPassphrase.fill(0)
                            return@withContext PreloadResult.FatalFailure(DatabaseLockedException("Database was locked during preload"))
                        }
                        cachedPassphrase = newPassphrase
                    }
                } else {
                    synchronized(passphraseLock) {
                        if (!wasLockedOnEntry && isLocked) {
                            decrypted.fill(0)
                            return@withContext PreloadResult.FatalFailure(DatabaseLockedException("Database was locked during preload"))
                        }
                        cachedPassphrase = decrypted
                    }
                }
            } catch (e: Exception) {
                diagnosticLogger.warn(DiagnosticCategory.SECURITY, "DB_DECRYPTION_FAILED", mapOf("reason" to (e.message ?: "unknown")))
                
                // If decryption fails (likely device change) and we have a wrapper, STOP and require recovery.
                if (recoveryWrapper != null) {
                    return@withContext PreloadResult.RecoveryRequired
                }
                
                if (dbExists) {
                    return@withContext PreloadResult.UnwrappedDatabaseRestored
                }

                // Pure new installation or missing file: Fallback to generating new passphrase.
                val newPassphrase = generateAndStoreNewPassphrase()
                synchronized(passphraseLock) {
                    if (!wasLockedOnEntry && isLocked) {
                        newPassphrase.fill(0)
                        return@withContext PreloadResult.FatalFailure(DatabaseLockedException("Database was locked during preload"))
                    }
                    cachedPassphrase = newPassphrase
                }
            }

            PreloadResult.Success
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.SECURITY, "DB_PRELOAD_FATAL_ERROR", throwable = e)
            PreloadResult.FatalFailure(e)
        }
    }

    /**
     * Attempts to recover the database passphrase using a mnemonic phrase for a user.
     * If successful, the passphrase is re-bound to the current device's Keystore.
     */
    suspend fun tryRecovery(uid: String?, mnemonic: String): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val prefs = dataStore.data.first()
            val userKey = if (!uid.isNullOrBlank()) userWrapperKey(uid) else null
            val hasAnyUidKey = prefs.asMap().keys.any { it.name.startsWith("recovery_passphrase_wrapper_") }
            val wrapper: String? = when {
                userKey != null && prefs[userKey] != null -> prefs[userKey]
                !hasAnyUidKey && prefs[RECOVERY_WRAPPER_KEY] != null -> prefs[RECOVERY_WRAPPER_KEY]
                else -> null
            }

            if (wrapper == null) {
                val errorMsg = if (uid.isNullOrBlank() && hasAnyUidKey) {
                    "Account UID required for recovery"
                } else {
                    "No recovery wrapper found for specified account"
                }
                return@withContext Result.failure(IllegalStateException(errorMsg))
            }

            val isLegacy = !uid.isNullOrBlank() && userKey != null && prefs[userKey] == null && prefs[RECOVERY_WRAPPER_KEY] != null

            // 1. Derive Recovery Key
            val salt = RECOVERY_SALT.toByteArray(Charsets.UTF_8)
            val recoveryKeyBytes = SecurityArchitecture.deriveKey(mnemonic, salt)
            
            // 2. Unwrap Passphrase
            val cipher = AesGcmJce(recoveryKeyBytes)
            val encryptedBytes = Base64.decode(wrapper, Base64.DEFAULT)
            val rawPassphrase = cipher.decrypt(encryptedBytes, null)
            
            // 3. Verify Passphrase against restored database
            if (!validatePassphrase(rawPassphrase)) {
                return@withContext Result.failure(Exception("Incorrect recovery phrase or database mismatch"))
            }
            
            // 4. Re-bind to current device Keystore
            saveEncryptedPassphrase(rawPassphrase)
            synchronized(passphraseLock) {
                cachedPassphrase = rawPassphrase
                isLocked = false
            }

            // Non-destructive legacy migration if applicable
            if (isLegacy && userKey != null) {
                try {
                    // 1. Persist UID-scoped wrapper
                    dataStore.edit { preferences ->
                        preferences[userKey] = wrapper
                        preferences[RECOVERY_VERSION_KEY] = CURRENT_RECOVERY_VERSION
                    }
                    // 2. Validate UID-scoped wrapper after persist
                    val updatedPrefs = dataStore.data.first()
                    val persistedWrapper = updatedPrefs[userKey]
                    if (persistedWrapper != null) {
                        val checkBytes = Base64.decode(persistedWrapper, Base64.DEFAULT)
                        val checkPassphrase = cipher.decrypt(checkBytes, null)
                        if (validatePassphrase(checkPassphrase)) {
                            // 3. Only after confirming UID wrapper is valid, remove legacy wrapper
                            dataStore.edit { preferences ->
                                preferences.remove(RECOVERY_WRAPPER_KEY)
                            }
                        }
                    }
                } catch (e: Exception) {
                    diagnosticLogger.warn(DiagnosticCategory.SECURITY, "DB_WRAPPER_MIGRATION_FAILED", mapOf("reason" to (e.message ?: "unknown")))
                }
            }
            
            diagnosticLogger.info(DiagnosticCategory.SECURITY, "DB_RECOVERY_SUCCESS")
            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.SECURITY, "DB_RECOVERY_FAILED", throwable = e)
            Result.failure(e)
        }
    }

    suspend fun tryRecovery(mnemonic: String): Result<Unit> = tryRecovery(null, mnemonic)

    /**
     * Verifies whether the provided mnemonic phrase can successfully decrypt the recovery wrapper
     * and validate against the current database passphrase without modifying any state.
     * Performs non-destructive migration from legacy wrapper to UID-scoped wrapper upon successful validation.
     */
    suspend fun validateRecoveryPhrase(uid: String?, mnemonic: String): Boolean = withContext(Dispatchers.IO) {
        try {
            val prefs = dataStore.data.first()
            val userKey = if (!uid.isNullOrBlank()) userWrapperKey(uid) else null
            val hasAnyUidKey = prefs.asMap().keys.any { it.name.startsWith("recovery_passphrase_wrapper_") }
            val wrapper: String? = when {
                userKey != null && prefs[userKey] != null -> prefs[userKey]
                !hasAnyUidKey && prefs[RECOVERY_WRAPPER_KEY] != null -> prefs[RECOVERY_WRAPPER_KEY]
                else -> null
            }
            if (wrapper == null) return@withContext false

            val isLegacy = !uid.isNullOrBlank() && userKey != null && prefs[userKey] == null && prefs[RECOVERY_WRAPPER_KEY] != null

            val salt = RECOVERY_SALT.toByteArray(Charsets.UTF_8)
            val recoveryKeyBytes = SecurityArchitecture.deriveKey(mnemonic, salt)
            val cipher = AesGcmJce(recoveryKeyBytes)
            val encryptedBytes = Base64.decode(wrapper, Base64.DEFAULT)
            val rawPassphrase = cipher.decrypt(encryptedBytes, null)
            val isValid = validatePassphrase(rawPassphrase)

            // NON-DESTRUCTIVE LEGACY MIGRATION (Safety Condition 3)
            if (isValid && isLegacy && userKey != null) {
                try {
                    // 1. Persist UID-scoped wrapper
                    dataStore.edit { preferences ->
                        preferences[userKey] = wrapper
                        preferences[RECOVERY_VERSION_KEY] = CURRENT_RECOVERY_VERSION
                    }
                    // 2. Validate UID-scoped wrapper after persist
                    val updatedPrefs = dataStore.data.first()
                    val persistedWrapper = updatedPrefs[userKey]
                    if (persistedWrapper != null) {
                        val checkBytes = Base64.decode(persistedWrapper, Base64.DEFAULT)
                        val checkPassphrase = cipher.decrypt(checkBytes, null)
                        if (validatePassphrase(checkPassphrase)) {
                            // 3. Only after confirming UID wrapper is valid, remove legacy wrapper
                            dataStore.edit { preferences ->
                                preferences.remove(RECOVERY_WRAPPER_KEY)
                            }
                        }
                    }
                } catch (e: Exception) {
                    diagnosticLogger.warn(DiagnosticCategory.SECURITY, "DB_WRAPPER_MIGRATION_FAILED", mapOf("reason" to (e.message ?: "unknown")))
                }
            }

            isValid
        } catch (e: Exception) {
            diagnosticLogger.warn(
                DiagnosticCategory.SECURITY,
                "RECOVERY_PHRASE_VALIDATION_FAILED",
                mapOf("reason" to (e.message ?: "unknown"))
            )
            false
        }
    }

    suspend fun validateRecoveryPhrase(mnemonic: String): Boolean = validateRecoveryPhrase(null, mnemonic)

    /**
     * Creates a recovery wrapper for the current database passphrase, scoped to a specific UID.
     * Validates the created wrapper before completing.
     */
    suspend fun createRecoveryWrapper(uid: String, mnemonic: String): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val currentPassphrase = getDatabasePassphrase()
            
            val salt = RECOVERY_SALT.toByteArray(Charsets.UTF_8)
            val recoveryKeyBytes = SecurityArchitecture.deriveKey(mnemonic, salt)
            
            val cipher = AesGcmJce(recoveryKeyBytes)
            val wrapped = cipher.encrypt(currentPassphrase, null)
            val encoded = Base64.encodeToString(wrapped, Base64.DEFAULT)
            
            val userKey = userWrapperKey(uid)
            dataStore.edit { preferences ->
                preferences[userKey] = encoded
                preferences[RECOVERY_WRAPPER_KEY] = encoded
                preferences[RECOVERY_VERSION_KEY] = CURRENT_RECOVERY_VERSION
            }

            // Validate that the persisted wrapper can decrypt correctly
            val checkPrefs = dataStore.data.first()
            val checkWrapper = checkPrefs[userKey] ?: return@withContext Result.failure(IllegalStateException("Failed to verify saved wrapper"))
            val checkEncryptedBytes = Base64.decode(checkWrapper, Base64.DEFAULT)
            val checkPassphrase = cipher.decrypt(checkEncryptedBytes, null)
            if (!validatePassphrase(checkPassphrase)) {
                return@withContext Result.failure(IllegalStateException("Persisted recovery wrapper validation failed"))
            }
            
            diagnosticLogger.info(DiagnosticCategory.SECURITY, "DB_RECOVERY_WRAPPER_CREATED")
            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.SECURITY, "DB_WRAPPER_CREATION_FAILED", throwable = e)
            Result.failure(e)
        }
    }

    suspend fun createRecoveryWrapper(mnemonic: String): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val currentPassphrase = getDatabasePassphrase()
            
            val salt = RECOVERY_SALT.toByteArray(Charsets.UTF_8)
            val recoveryKeyBytes = SecurityArchitecture.deriveKey(mnemonic, salt)
            
            val cipher = AesGcmJce(recoveryKeyBytes)
            val wrapped = cipher.encrypt(currentPassphrase, null)
            val encoded = Base64.encodeToString(wrapped, Base64.DEFAULT)
            
            dataStore.edit { preferences ->
                preferences[RECOVERY_WRAPPER_KEY] = encoded
                preferences[RECOVERY_VERSION_KEY] = CURRENT_RECOVERY_VERSION
            }
            
            diagnosticLogger.info(DiagnosticCategory.SECURITY, "DB_RECOVERY_WRAPPER_CREATED")
            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.SECURITY, "DB_WRAPPER_CREATION_FAILED", throwable = e)
            Result.failure(e)
        }
    }

    /**
     * Deletes the recovery wrapper for a specific UID.
     */
    suspend fun deleteRecoveryWrapperForUser(uid: String) {
        try {
            dataStore.edit { preferences ->
                preferences.remove(userWrapperKey(uid))
            }
        } catch (_: Exception) {}
    }

    /**
     * Gets or creates a high-entropy passphrase for the database.
     * 
     * WARNING: If [preload] has not been called, this will trigger a synchronous
     * runBlocking operation which may cause ANRs on the Main Thread.
     */
    /**
     * Gets the active database passphrase.
     * 
     * If the database is locked (e.g. during/after logout or unauthenticated shutdown),
     * or if no valid passphrase is present, throws [DatabaseLockedException].
     * Passphrase generation is strictly restricted to initial startup preloading.
     */
    fun getDatabasePassphrase(): ByteArray {
        val cached = cachedPassphrase
        if (cached != null && !isLocked) {
            return cached.copyOf()
        }

        synchronized(passphraseLock) {
            if (isLocked) {
                throw DatabaseLockedException("Database is locked: logout or account shutdown is in progress.")
            }

            cachedPassphrase?.let { return it.copyOf() }

            diagnosticLogger.warn(DiagnosticCategory.SECURITY, "DB_PASSPHRASE_SYNC_FETCH", mapOf("thread" to Thread.currentThread().name))

            val passphrase = runBlocking {
                val prefs = dataStore.data.first()
                val encryptedPassphrase = prefs[DB_PASSPHRASE_KEY]
                val recoveryWrapper = prefs[RECOVERY_WRAPPER_KEY] ?: prefs.asMap().keys.firstOrNull { it.name.startsWith("recovery_passphrase_wrapper") }

                if (encryptedPassphrase != null) {
                    try {
                        val encryptedBytes = Base64.decode(encryptedPassphrase, Base64.DEFAULT)
                        val decrypted = googleAEAD.decrypt(encryptedBytes, null)
                        
                        if (!validatePassphrase(decrypted)) {
                            diagnosticLogger.error(DiagnosticCategory.SECURITY, "DB_PASSPHRASE_VALIDATION_FAILED")
                            throw DatabaseLockedException("Database locked: passphrase validation failed.")
                        } else {
                            decrypted
                        }
                    } catch (e: Exception) {
                        if (e is DatabaseLockedException) throw e
                        diagnosticLogger.error(DiagnosticCategory.SECURITY, "DB_DECRYPTION_FAILED", throwable = e)
                        throw DatabaseLockedException("Database locked: decryption failed.")
                    }
                } else {
                    if (recoveryWrapper != null) {
                        throw DatabaseLockedException("Database locked: restore pending.")
                    }
                    throw DatabaseLockedException("Database locked: no passphrase present.")
                }
            }
            
            cachedPassphrase = passphrase
            return passphrase.copyOf()
        }
    }

    /**
     * Re-encrypts the existing passphrase with the current TINK Master Key.
     * Use this when TINK keys have rotated but the database passphrase itself is fine.
     */
    fun refreshEncryptionMetadata(): Result<Unit> {
        return try {
            val currentPassphrase = getDatabasePassphrase()
            runBlocking {
                saveEncryptedPassphrase(currentPassphrase)
            }
            diagnosticLogger.info(DiagnosticCategory.SECURITY, "DB_ENCRYPTION_METADATA_REFRESHED")
            Result.success(Unit)
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.SECURITY, "DB_ENCRYPTION_METADATA_REFRESH_FAILED", throwable = e)
            Result.failure(e)
        }
    }

    internal suspend fun saveEncryptedPassphrase(passphrase: ByteArray) {
        val encryptedBytes = googleAEAD.encrypt(passphrase, null)
        val encryptedEncoded = Base64.encodeToString(encryptedBytes, Base64.DEFAULT)
        
        dataStore.edit { preferences ->
            preferences[DB_PASSPHRASE_KEY] = encryptedEncoded
        }
    }

    private fun generateSecureRandomPassphrase(): ByteArray {
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        return bytes
    }

    /**
     * Attempts to open the database with the given passphrase to verify its validity.
     */
    internal fun validatePassphrase(passphrase: ByteArray): Boolean {
        val dbFile = context.getDatabasePath("artifact_db")
        if (!dbFile.exists()) return true // No database yet, passphrase is "valid"

        return try {
            SQLiteDatabase.openDatabase(
                dbFile.absolutePath,
                passphrase,
                null,
                SQLiteDatabase.OPEN_READONLY,
                null
            ).use { db ->
                db.rawExecSQL("SELECT COUNT(*) FROM sqlite_schema")
            }
            true
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.SECURITY, "DB_VALIDATION_ERROR", throwable = e)
            false
        }
    }

    internal suspend fun generateAndStoreNewPassphrase(): ByteArray {
        val newPassphrase = generateSecureRandomPassphrase()
        saveEncryptedPassphrase(newPassphrase)

        // CRITICAL: If we've generated a NEW passphrase, the old database file is now
        // permanently unrecoverable by the current app instance.
        // We RENAME it instead of deleting it for safety.
        renameCorruptedDatabase()
        
        return newPassphrase
    }

    /**
     * Renames the local database files to "corrupted" to allow for recovery and avoid blocking the app.
     */
    internal fun renameCorruptedDatabase() {
        try {
            val dbFile = context.getDatabasePath("artifact_db")
            if (dbFile.exists()) {
                val timestamp = SimpleDateFormat("yyyyMMdd_HHmmss", Locale.getDefault()).format(Date())
                val corruptedDbFile = File(dbFile.absolutePath + "_corrupted_$timestamp")
                dbFile.renameTo(corruptedDbFile)
                
                // Also rename sidecar files if they exist
                renameFile(File(dbFile.absolutePath + "-journal"), timestamp)
                renameFile(File(dbFile.absolutePath + "-shm"), timestamp)
                renameFile(File(dbFile.absolutePath + "-wal"), timestamp)
                
                diagnosticLogger.warn(DiagnosticCategory.SECURITY, "DB_CORRUPTED_RENAMED", mapOf("newName" to corruptedDbFile.name))
            }
        } catch (e: Exception) {
            diagnosticLogger.error(DiagnosticCategory.SECURITY, "DB_RENAME_FAILED", throwable = e)
        }
    }

    private fun renameFile(file: File, timestamp: String) {
        if (file.exists()) {
            file.renameTo(File(file.absolutePath + "_corrupted_$timestamp"))
        }
    }

    /**
     * Creates a lazy SQLCipher helper factory wrapped in SafeSupportOpenHelper with the persistent passphrase.
     * Passphrase acquisition is deferred until Room physically opens the database connection on a background thread.
     */
    fun getEncryptionFactory(): SupportSQLiteOpenHelper.Factory {
        return SupportSQLiteOpenHelper.Factory { configuration ->
            SafeSupportOpenHelper(
                configuration = configuration,
                passphraseProvider = { getDatabasePassphrase() },
                delegateFactory = { passphrase ->
                    SupportOpenHelperFactory(passphrase).create(configuration)
                }
            )
        }
    }

    /**
     * Clears the in-memory passphrase cache by zero-filling byte memory and locking the manager.
     * Optionally clears the encrypted passphrase preference when explicitly requested by lifecycle.
     */
    suspend fun clear(clearDiskPassphrase: Boolean = false) {
        synchronized(passphraseLock) {
            isLocked = true
            cachedPassphrase?.fill(0)
            cachedPassphrase = null
        }
        if (clearDiskPassphrase) {
            try {
                dataStore.edit { it.clear() }
            } catch (e: Exception) {
                diagnosticLogger.warn(DiagnosticCategory.SECURITY, "DB_PASSPHRASE_CLEAR_FAILED", mapOf("reason" to (e.message ?: "unknown")))
            }
        }
    }

    suspend fun clear() {
        clear(clearDiskPassphrase = false)
    }

    companion object {
        private val DB_PASSPHRASE_KEY = stringPreferencesKey("db_passphrase")
        private val RECOVERY_WRAPPER_KEY = stringPreferencesKey("recovery_passphrase_wrapper")
        private val RECOVERY_VERSION_KEY = intPreferencesKey("recovery_version")
        
        private const val RECOVERY_SALT = "artifact_db_recovery_v1"
        private const val CURRENT_RECOVERY_VERSION = 1
    }
}
