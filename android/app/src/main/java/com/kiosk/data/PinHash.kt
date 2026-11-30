package com.kiosk.data

import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec

/**
 * Konto-PINs im selben Format wie der Server (backend/src/pin.ts):
 * `pbkdf2-sha256$<Runden>$<Salz base64>$<Hash base64>`. Das Tablet prüft und erzeugt sie selbst,
 * damit PIN-Anmeldung, Karte verbinden und PIN setzen auch ohne Netz gehen. Die PIN selbst verlässt das Tablet nie.
 */
object PinHash {
    const val ITERATIONS = 50_000
    private const val PREFIX = "pbkdf2-sha256"
    val PIN = Regex("\\d{4,8}")

    fun create(pin: String, iterations: Int = ITERATIONS): String {
        val salt = ByteArray(16).also { SecureRandom().nextBytes(it) }
        val b64 = Base64.getEncoder()
        return "$PREFIX\$$iterations\$${b64.encodeToString(salt)}\$${b64.encodeToString(derive(pin, salt, iterations, 32))}"
    }

    /** true/false; null, wenn der Hash nicht in diesem Format ist (alte PIN, nur online prüfbar). */
    fun verify(pin: String, stored: String?): Boolean? {
        val parts = stored?.split('$') ?: return null
        if (parts.size != 4 || parts[0] != PREFIX) return null
        val iterations = parts[1].toIntOrNull() ?: return null
        return try {
            val expected = Base64.getDecoder().decode(parts[3])
            val actual = derive(pin, Base64.getDecoder().decode(parts[2]), iterations, expected.size)
            MessageDigest.isEqual(actual, expected)
        } catch (e: IllegalArgumentException) {
            null
        }
    }

    fun canVerifyOffline(stored: String?) = stored?.startsWith("$PREFIX\$") == true

    private fun derive(pin: String, salt: ByteArray, iterations: Int, bytes: Int): ByteArray {
        val spec = PBEKeySpec(pin.toCharArray(), salt, iterations, bytes * 8)
        try {
            return SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).encoded
        } finally {
            spec.clearPassword()
        }
    }
}
