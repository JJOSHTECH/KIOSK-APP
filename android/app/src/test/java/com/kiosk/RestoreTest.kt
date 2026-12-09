package com.kiosk

import com.kiosk.server.Restore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

/** Datei vom Backend erzeugt (backend/src/sicherung.ts, encrypt mit 1000 Runden): gleiches Format auf beiden Seiten. */
class RestoreTest {
    private val file = javaClass.classLoader!!.getResourceAsStream("sicherung-beispiel.kbak")!!.readBytes()

    @Test fun entschluesseltSicherungDesServers() {
        assertEquals("Grüße aus dem Kiosk", String(Restore.decrypt(file, "sicher-123")))
    }

    @Test fun falschesPasswort() {
        val e = assertThrows(Restore.RestoreException::class.java) { Restore.decrypt(file, "falsch") }
        assertEquals("Falsches Passwort oder beschädigte Datei", e.message)
    }

    @Test fun fremdeDatei() {
        assertThrows(Restore.RestoreException::class.java) { Restore.decrypt(ByteArray(100), "x") }
    }
}
