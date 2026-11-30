package com.kiosk

import com.kiosk.data.PinHash
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PinHashTest {
    @Test
    fun `prüft Hashes, die der Server erzeugt hat`() {
        // Mit Node crypto.pbkdf2Sync("4711", 16 x 0x07, 50000, 32, "sha256") erzeugt, wie backend/src/pin.ts.
        val fromServer = "pbkdf2-sha256\$50000\$BwcHBwcHBwcHBwcHBwcHBw==\$tQXkDXqp5boRdLvBut6ysZZRB8E7nh1L/3/Fi/2caJc="
        assertEquals(true, PinHash.verify("4711", fromServer))
        assertEquals(false, PinHash.verify("4712", fromServer))
    }

    @Test
    fun `erzeugt Hashes im Format, das der Server annimmt`() {
        val hash = PinHash.create("123456")
        // Dieselbe Regel wie PIN_HASH_PATTERN in backend/src/pin.ts
        assertTrue(Regex("^pbkdf2-sha256\\$\\d{4,6}\\$[A-Za-z0-9+/]{22}==\\$[A-Za-z0-9+/]{43}=$").matches(hash))
        assertEquals(true, PinHash.verify("123456", hash))
        assertEquals(false, PinHash.verify("654321", hash))
    }

    @Test
    fun `alte scrypt-PINs kann das Tablet nicht prüfen`() {
        assertNull(PinHash.verify("4711", "scrypt\$abc\$def"))
        assertNull(PinHash.verify("4711", null))
    }
}
