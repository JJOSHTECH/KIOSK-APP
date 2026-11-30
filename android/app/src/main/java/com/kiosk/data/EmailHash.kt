package com.kiosk.data

import java.security.MessageDigest
import java.util.Base64

/**
 * Prüfsumme einer E-Mail-Adresse wie auf dem Server (backend/src/settings.ts: emailHash):
 * SHA-256(Salz ‖ Adresse kleingeschrieben), hex. Das Tablet kennt nur Prüfsummen, keine Adressen,
 * und erkennt damit offline, ob eine Adresse schon registriert ist.
 */
object EmailHash {
    fun of(saltBase64: String, email: String): String? {
        val salt = try { Base64.getDecoder().decode(saltBase64) } catch (e: IllegalArgumentException) { return null }
        if (salt.isEmpty()) return null
        val md = MessageDigest.getInstance("SHA-256")
        md.update(salt)
        md.update(email.trim().lowercase().toByteArray(Charsets.UTF_8))
        return md.digest().joinToString("") { "%02x".format(it) }
    }
}
