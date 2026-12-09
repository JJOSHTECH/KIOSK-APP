package com.kiosk.server

import java.nio.ByteBuffer
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

/**
 * Sicherungsdatei des eingebetteten Servers (.kbak, backend/src/sicherung.ts) entschlüsseln:
 * "KIOSKBAK" | Version 1 | PBKDF2-Runden (uint32 BE) | Salz (16) | IV (12) | AES-256-GCM-Daten mit Tag (16).
 * Ergebnis ist das Datenverzeichnis als tar.gz, das start.mjs beim nächsten Start lädt.
 */
object Restore {
    private val MAGIC = "KIOSKBAK".toByteArray()

    class RestoreException(message: String) : Exception(message)

    fun decrypt(file: ByteArray, password: String): ByteArray {
        val h = MAGIC.size
        if (file.size < h + 5 + 16 + 12 + 16 || !file.copyOfRange(0, h).contentEquals(MAGIC) || file[h].toInt() != 1) {
            throw RestoreException("Keine Kiosk-Sicherung")
        }
        val iterations = ByteBuffer.wrap(file, h + 1, 4).int
        if (iterations <= 0 || iterations > 10_000_000) throw RestoreException("Keine Kiosk-Sicherung")
        val salt = file.copyOfRange(h + 5, h + 21)
        val iv = file.copyOfRange(h + 21, h + 33)
        val key = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
            .generateSecret(PBEKeySpec(password.toCharArray(), salt, iterations, 256)).encoded
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, iv))
        return try {
            cipher.doFinal(file, h + 33, file.size - h - 33)
        } catch (e: AEADBadTagException) {
            throw RestoreException("Falsches Passwort oder beschädigte Datei")
        }
    }
}
