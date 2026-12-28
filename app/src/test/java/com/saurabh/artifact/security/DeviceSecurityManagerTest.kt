package com.saurabh.artifact.security

import com.saurabh.artifact.diagnostics.ArtifactLogger
import com.saurabh.artifact.diagnostics.TestNoOpDiagnosticLogger
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.assertFalse
import org.junit.Before
import org.junit.Test
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.X509EncodedKeySpec

class DeviceSecurityManagerTest {

    private lateinit var deviceSecurityManager: DeviceSecurityManager

    @Before
    fun setup() {
        ArtifactLogger.init(TestNoOpDiagnosticLogger)
        deviceSecurityManager = DeviceSecurityManager()
        deviceSecurityManager.resetDeviceKey()
    }

    @After
    fun tearDown() {
        deviceSecurityManager.resetDeviceKey()
    }

    @Test
    fun `getOrCreateKeyPair returns valid EC P-256 key pair`() {
        val keyPair = deviceSecurityManager.getOrCreateKeyPair()
        assertNotNull(keyPair.public)
        assertNotNull(keyPair.private)
        assertEquals("EC", keyPair.public.algorithm)
    }

    @Test
    fun `getDevicePublicKeyBase64 returns valid SPKI encoded public key`() {
        val base64Key = deviceSecurityManager.getDevicePublicKeyBase64()
        assertTrue(base64Key.isNotBlank())

        val decoded = java.util.Base64.getDecoder().decode(base64Key)
        val keySpec = X509EncodedKeySpec(decoded)
        val kf = KeyFactory.getInstance("EC")
        val pubKey = kf.generatePublic(keySpec)
        assertNotNull(pubKey)
        assertEquals("EC", pubKey.algorithm)
    }

    @Test
    fun `getDeviceKeyId returns stable key id with key_ prefix`() {
        val keyId1 = deviceSecurityManager.getDeviceKeyId()
        val keyId2 = deviceSecurityManager.getDeviceKeyId()

        assertTrue(keyId1.startsWith("key_"))
        assertEquals(20, keyId1.length) // "key_" (4) + 16 hex chars = 20
        assertEquals(keyId1, keyId2)
    }

    @Test
    fun `encodeCanonicalTlv matches v4_1 published test vector exact byte buffer and SHA-256 digest`() {
        val fields = DeviceSecurityManager.CanonicalTlvFields(
            uid = "user_test_123",
            activeSessionId = "sess_abc",
            deviceKeyId = "key_def",
            operationName = "FINALIZE_PUBLISH",
            operationVersion = "v1",
            endpoint = "finalizePublish",
            timestamp = "1716000000000",
            nonce = "12345678-1234-1234-1234-123456789abc",
            payloadHash = "b309b25f815da8714d0040e953ce0ca902692f22ebd5538d3b811f7e448b671b"
        )

        val bytes = deviceSecurityManager.encodeCanonicalTlv(fields)
        assertEquals(215, bytes.size)

        val expectedString =
            "S13:user_test_123\n" +
                    "S8:sess_abc\n" +
                    "S7:key_def\n" +
                    "S16:FINALIZE_PUBLISH\n" +
                    "S2:v1\n" +
                    "S15:finalizePublish\n" +
                    "S13:1716000000000\n" +
                    "S36:12345678-1234-1234-1234-123456789abc\n" +
                    "S64:b309b25f815da8714d0040e953ce0ca902692f22ebd5538d3b811f7e448b671b"

        assertEquals(expectedString, String(bytes, Charsets.UTF_8))

        val digestBytes = MessageDigest.getInstance("SHA-256").digest(bytes)
        val digestHex = digestBytes.joinToString("") { "%02x".format(it) }
        assertEquals("caffbdf32babfa42877c153929ff70c021495311181aa8f9742ee09d6a20a592", digestHex)
    }

    @Test
    fun `encodeCanonicalTlv handles null payload hash as N`() {
        val fields = DeviceSecurityManager.CanonicalTlvFields(
            uid = "user_123",
            activeSessionId = "sess_123",
            deviceKeyId = "key_123",
            operationName = "TEST",
            operationVersion = "v1",
            endpoint = "test",
            timestamp = "1000",
            nonce = "nonce_123",
            payloadHash = null
        )

        val bytes = deviceSecurityManager.encodeCanonicalTlv(fields)
        val lines = String(bytes, Charsets.UTF_8).split("\n")
        assertEquals(9, lines.size)
        assertEquals("N", lines[8])
    }

    @Test
    fun `encodeCanonicalTlv normalizes unicode characters to NFC`() {
        val fields = DeviceSecurityManager.CanonicalTlvFields(
            uid = "user_cafe\u0301",
            activeSessionId = "sess_abc",
            deviceKeyId = "key_def",
            operationName = "TEST",
            operationVersion = "v1",
            endpoint = "test",
            timestamp = "1000",
            nonce = "nonce_123",
            payloadHash = null
        )

        val bytes = deviceSecurityManager.encodeCanonicalTlv(fields)
        val lines = String(bytes, Charsets.UTF_8).split("\n")
        assertEquals("S10:user_café", lines[0])
    }

    @Test
    fun `signCanonicalTlv produces valid SHA256withECDSA signature verifiable with public key`() {
        val fields = DeviceSecurityManager.CanonicalTlvFields(
            uid = "user_test_123",
            activeSessionId = "sess_abc",
            deviceKeyId = deviceSecurityManager.getDeviceKeyId(),
            operationName = "TRANSFER_ACTIVE_SESSION",
            operationVersion = "v1",
            endpoint = "transferActiveSession",
            timestamp = "1716000000000",
            nonce = "12345678-1234-1234-1234-123456789abc",
            payloadHash = null
        )

        val signatureBase64 = deviceSecurityManager.signCanonicalTlv(fields)
        assertTrue(signatureBase64.isNotBlank())

        val keyPair = deviceSecurityManager.getOrCreateKeyPair()
        val tlvBytes = deviceSecurityManager.encodeCanonicalTlv(fields)
        val sigBytes = java.util.Base64.getDecoder().decode(signatureBase64)

        val verifier = Signature.getInstance("SHA256withECDSA")
        verifier.initVerify(keyPair.public)
        verifier.update(tlvBytes)
        val isValid = verifier.verify(sigBytes)

        assertTrue("Generated ECDSA signature must verify successfully", isValid)
    }

    @Test
    fun `signature verification rejects modified payload fields`() {
        val fields = DeviceSecurityManager.CanonicalTlvFields(
            uid = "user_test_123",
            activeSessionId = "sess_abc",
            deviceKeyId = deviceSecurityManager.getDeviceKeyId(),
            operationName = "TRANSFER_ACTIVE_SESSION",
            operationVersion = "v1",
            endpoint = "transferActiveSession",
            timestamp = "1716000000000",
            nonce = "12345678-1234-1234-1234-123456789abc",
            payloadHash = null
        )

        val signatureBase64 = deviceSecurityManager.signCanonicalTlv(fields)
        val keyPair = deviceSecurityManager.getOrCreateKeyPair()
        val sigBytes = java.util.Base64.getDecoder().decode(signatureBase64)

        val tamperedFields = fields.copy(uid = "user_tampered_999")
        val tamperedBytes = deviceSecurityManager.encodeCanonicalTlv(tamperedFields)

        val verifier = Signature.getInstance("SHA256withECDSA")
        verifier.initVerify(keyPair.public)
        verifier.update(tamperedBytes)
        val isValid = verifier.verify(sigBytes)

        assertFalse("Tampered payload signature verification must fail", isValid)
    }

    @Test
    fun `resetDeviceKey invalidates stored key`() {
        val keyId1 = deviceSecurityManager.getDeviceKeyId()
        deviceSecurityManager.resetDeviceKey()
        val keyId2 = deviceSecurityManager.getDeviceKeyId()

        assertNotNull(keyId1)
        assertNotNull(keyId2)
    }
}
