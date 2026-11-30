package com.kiosk

import com.kiosk.ui.formatEuro
import com.kiosk.ui.isValidEmail
import com.kiosk.ui.parseEuro
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class FormatTest {
    @Test
    fun `Betraege werden deutsch formatiert`() {
        assertEquals("2,50 €", formatEuro(250))
        assertEquals("-0,05 €", formatEuro(-5))
        assertEquals("1234,00 €", formatEuro(123400))
    }

    @Test
    fun `Eingaben in Euro werden zu Cent`() {
        assertEquals(500L, parseEuro("5"))
        assertEquals(550L, parseEuro("5,5"))
        assertEquals(505L, parseEuro("5.05 €"))
        assertNull(parseEuro("5,555"))
        assertNull(parseEuro("abc"))
        assertNull(parseEuro("-5"))
    }

    @Test
    fun `E-Mail wie der Server prüfen`() {
        // Erwartung jeweils mit zod 3.25 am Server ermittelt.
        val cases = mapOf(
            "a@b.de" to true, "a.b@c-d.example.org" to true, "a+b@x.io" to true, "a'b@x.de" to true, "a@b-.de" to true,
            "ä@b.de" to false, "a@b" to false, "a..b@c.de" to false, ".a@b.de" to false, "a@b.c" to false, "a@-b.de" to false,
        )
        for ((email, valid) in cases) assertEquals(email, valid, isValidEmail(email))
    }
}
