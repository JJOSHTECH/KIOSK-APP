package com.kiosk

import com.kiosk.network.HttpKioskApi
import com.kiosk.network.SyncResponse
import com.kiosk.settings.CardWord
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class CardWordTest {
    @Test
    fun formenJeGeschlecht() {
        val m = CardWord.of("Ausweis", "m")
        assertEquals("Diesen Ausweis", "${m.diesAcc} ${m.term}")
        assertEquals("den eigenen Ausweis", "${m.eigenAcc} ${m.term}")
        assertEquals("einen fremden Ausweis", "${m.fremdAcc} ${m.term}")
        assertEquals("deinem Ausweis", "${m.deinDat} ${m.term}")

        val n = CardWord.of("Badge", "n")
        assertEquals("Dieses Badge", "${n.diesAcc} ${n.term}")
        assertEquals("ein fremdes Badge", "${n.fremdAcc} ${n.term}")

        val f = CardWord.of(" Kundenkarte ", "f")
        assertEquals("Die aufgelegte Kundenkarte", "${f.aufgelegt} ${f.term}")
        assertEquals("deine Kundenkarte", "${f.deinAcc} ${f.term}")
    }

    @Test
    fun unbrauchbaresErgibtStandard() {
        for ((t, g) in listOf(null to null, "Ausweis" to "x", "A" to "m", "<b>" to "f", "x".repeat(31) to "f")) {
            assertEquals(CardWord.DEFAULT, CardWord.of(t, g))
        }
    }

    @Test
    fun abgleichMitUndOhneTexte() {
        val alt = HttpKioskApi.json.decodeFromString(SyncResponse.serializer(), """{"serverTimestamp":1}""")
        assertNull(alt.texts)
        val neu = HttpKioskApi.json.decodeFromString(
            SyncResponse.serializer(),
            """{"serverTimestamp":1,"texts":{"cardTerm":"Chip","cardGender":"m","kioskName":"JJOSHTECH Kiosk"}}""",
        )
        assertEquals(CardWord("Chip", CardWord.Gender.M), CardWord.of(neu.texts?.cardTerm, neu.texts?.cardGender))
        assertEquals("JJOSHTECH Kiosk", neu.texts?.kioskName)
    }
}
