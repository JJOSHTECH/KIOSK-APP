package com.kiosk

import com.kiosk.data.EmailHash
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class EmailHashTest {
    // Gleicher Wert wie auf dem Server: SHA-256(Salz ‖ "max@example.org"), Salz = Bytes 0..15.
    @Test
    fun wieDerServer() {
        val salt = "AAECAwQFBgcICQoLDA0ODw=="
        val expected = "b76330dfe9349a61246421ab0e0c5dedb1ea3fb2f67d6325ed61c8749a3230cd"
        assertEquals(expected, EmailHash.of(salt, "max@example.org"))
        assertEquals(expected, EmailHash.of(salt, "  Max@Example.ORG "))
    }

    @Test
    fun ohneBrauchbaresSalzKeinePruefsumme() {
        assertNull(EmailHash.of("", "max@example.org"))
        assertNull(EmailHash.of("%%%", "max@example.org"))
    }
}
