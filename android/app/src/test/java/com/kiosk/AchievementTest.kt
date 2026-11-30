package com.kiosk

import com.kiosk.network.HttpKioskApi
import com.kiosk.network.SyncResponse
import com.kiosk.ui.achievementEmoji
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Erfolge im Abgleich: alter Server ohne Feld, neuer Server mit Kunden-id -> Liste. */
class AchievementTest {
    @Test
    fun abgleichMitUndOhneErfolge() {
        val alt = HttpKioskApi.json.decodeFromString(SyncResponse.serializer(), """{"serverTimestamp":1}""")
        assertNull(alt.achievements)
        val neu = HttpKioskApi.json.decodeFromString(
            SyncResponse.serializer(),
            """{"serverTimestamp":1,"achievements":{"7":[
              {"key":"top_product:3","kind":"top_product","title":"Spitzenreiter Mate","detail":"5× in den letzten 30 Tagen","productId":3},
              {"key":"loyal","kind":"loyal","title":"Treuer Kunde","neuesFeld":1}]}}""",
        )
        val liste = neu.achievements!!["7"]!!
        assertEquals(listOf("top_product:3", "loyal"), liste.map { it.key })
        assertEquals(3L, liste[0].productId)
        assertNull(liste[1].productId)
        assertEquals("", liste[1].detail)
    }

    @Test
    fun unbekannteArtBekommtPokal() {
        assertEquals("🏆", achievementEmoji("gibts_noch_nicht"))
        assertEquals("🔥", achievementEmoji("streak_week"))
    }
}
