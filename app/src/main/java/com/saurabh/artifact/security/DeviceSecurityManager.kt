package com.saurabh.artifact.security

import android.util.Base64
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import com.saurabh.artifact.diagnostics.ArtifactLogger
import com.saurabh.artifact.diagnostics.DiagnosticCategory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.text.Normalizer
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Provides Android Keystore EC P-256 device key management, canonical TLV encoding,
 * and ECDSA (SHA256withECDSA) signature creation for P0 device-bound session enforcement.
 */
@Singleton
class DeviceSecurityManager @Inject constructor() {

    companion object {
        private const val KEY_ALIAS = "artifact_device_binding_key_p256"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val SIGNATURE_ALGORITHM = "SHA256withECDSA"
        private const val EC_CURVE = "secp256r1"

        // In-memory fallback key pair for unit tests running outside Android runtime
        private var inMemorySoftwareKeyPair: KeyPair? = null
    }

    data class CanonicalTlvFields(
        val uid: String,
        val activeSessionId: String,
        val deviceKeyId: String,
        val operationName: String,
        val operationVersion: String = "v1",
        val endpoint: String,
        val timestamp: String,
        val nonce: String,
        val payloadHash: String? = null
    )

    /**
     * Retrieves existing EC P-256 key pair from Android Keystore, or generates a new one.
     * In non-Android JVM unit test environments, falls back to standard Java EC provider.
     */
    @Synchronized
    fun getOrCreateKeyPair(): KeyPair {
        return try {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE)
            keyStore.load(null)

            if (keyStore.containsAlias(KEY_ALIAS)) {
                val entry = keyStore.getEntry(KEY_ALIAS, null) as? KeyStore.PrivateKeyEntry
                if (entry != null && entry.certificate != null && entry.certificate.publicKey != null) {
                    return KeyPair(entry.certificate.publicKey, entry.privateKey)
                }
                ArtifactLogger.w(DiagnosticCategory.SECURITY, "KEYSTORE_ENTRY_INVALID_REGENERATING")
                keyStore.deleteEntry(KEY_ALIAS)
            }

            generateKeystoreKeyPair()
        } catch (e: Exception) {
            ArtifactLogger.w(
                DiagnosticCategory.SECURITY,
                "ANDROID_KEYSTORE_UNAVAILABLE_FALLBACK_TO_SOFTWARE",
                throwable = e
            )
            getOrCreateSoftwareKeyPair()
        }
    }

    private fun generateKeystoreKeyPair(): KeyPair {
        val kpg = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, ANDROID_KEYSTORE)
        val parameterSpec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY
        )
            .setDigests(KeyProperties.DIGEST_SHA256)
            .setAlgorithmParameterSpec(ECGenParameterSpec(EC_CURVE))
            .build()
        kpg.initialize(parameterSpec)
        return kpg.generateKeyPair()
    }

    private fun getOrCreateSoftwareKeyPair(): KeyPair {
        inMemorySoftwareKeyPair?.let { return it }
        val kpg = KeyPairGenerator.getInstance("EC")
        kpg.initialize(ECGenParameterSpec(EC_CURVE))
        val newKeyPair = kpg.generateKeyPair()
        inMemorySoftwareKeyPair = newKeyPair
        return newKeyPair
    }

    /**
     * Returns Base64-encoded X.509 SPKI public key representation.
     */
    fun getDevicePublicKeyBase64(): String {
        val keyPair = getOrCreateKeyPair()
        return encodeBase64NoWrap(keyPair.public.encoded)
    }

    /**
     * Generates a deterministic deviceKeyId formatted as "key_<sha256_hex_16_chars>".
     */
    fun getDeviceKeyId(): String {
        val keyPair = getOrCreateKeyPair()
        val digest = MessageDigest.getInstance("SHA-256").digest(keyPair.public.encoded)
        val hexString = digest.joinToString("") { "%02x".format(it) }
        return "key_" + hexString.take(16)
    }

    /**
     * Encodes 9 canonical TLV fields into UTF-8 byte array per v4.1 specification.
     */
    fun encodeCanonicalTlv(fields: CanonicalTlvFields): ByteArray {
        val f1 = encodeField(fields.uid, "uid")
        val f2 = encodeField(fields.activeSessionId, "activeSessionId")
        val f3 = encodeField(fields.deviceKeyId, "deviceKeyId")
        val f4 = encodeField(fields.operationName, "operationName")
        val f5 = encodeField(fields.operationVersion, "operationVersion")
        val f6 = encodeField(fields.endpoint, "endpoint")
        val f7 = encodeField(fields.timestamp, "timestamp")
        val f8 = encodeField(fields.nonce, "nonce")
        val f9 = encodePayloadHashField(fields.payloadHash)

        val text = "$f1\n$f2\n$f3\n$f4\n$f5\n$f6\n$f7\n$f8\n$f9"
        return text.toByteArray(Charsets.UTF_8)
    }

    private fun encodeField(value: String, fieldName: String): String {
        requireNotNull(value) { "Field '$fieldName' cannot be null in canonical TLV buffer." }
        val nfcValue = Normalizer.normalize(value, Normalizer.Form.NFC)
        val byteLen = nfcValue.toByteArray(Charsets.UTF_8).size
        return "S$byteLen:$nfcValue"
    }

    private fun encodePayloadHashField(payloadHash: String?): String {
        if (payloadHash.isNullOrBlank() || payloadHash.trim().lowercase() == "null") {
            return "N"
        }
        val trimmed = payloadHash.trim()
        val nfcValue = Normalizer.normalize(trimmed, Normalizer.Form.NFC)
        val byteLen = nfcValue.toByteArray(Charsets.UTF_8).size
        return "S$byteLen:$nfcValue"
    }

    /**
     * Signs the 9-tuple canonical TLV fields using SHA256withECDSA over the device private key.
     * Returns a Base64-encoded ASN.1 DER signature string.
     */
    fun signCanonicalTlv(
        fields: CanonicalTlvFields,
        privateKeyOverride: PrivateKey? = null
    ): String {
        val tlvBytes = encodeCanonicalTlv(fields)
        val privateKey = privateKeyOverride ?: getOrCreateKeyPair().private

        val signer = Signature.getInstance(SIGNATURE_ALGORITHM)
        signer.initSign(privateKey)
        signer.update(tlvBytes)
        val signatureBytes = signer.sign()
        return encodeBase64NoWrap(signatureBytes)
    }

    @Suppress("NewApi")
    private fun encodeBase64NoWrap(bytes: ByteArray): String {
        return try {
            Base64.encodeToString(bytes, Base64.NO_WRAP).trim()
        } catch (_: Throwable) {
            java.util.Base64.getEncoder().encodeToString(bytes).trim()
        }
    }

    /**
     * Safely resets/deletes the stored device key alias in case of security invalidation.
     */
    @Synchronized
    fun resetDeviceKey() {
        try {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE)
            keyStore.load(null)
            if (keyStore.containsAlias(KEY_ALIAS)) {
                keyStore.deleteEntry(KEY_ALIAS)
            }
        } catch (e: Exception) {
            ArtifactLogger.w(DiagnosticCategory.SECURITY, "RESET_DEVICE_KEY_FAILED", throwable = e)
        }
        inMemorySoftwareKeyPair = null
    }
}
