package com.kiosk.nfc

import androidx.compose.runtime.mutableStateListOf
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Was zuletzt mit dem Kartenleser passiert ist (nur im Speicher), im Admin-Menü sichtbar. Hilft, wenn Karten nicht
 * ankommen, z. B. unter Fully Kiosk: Ist der Leser an? Ist die App vorne? Kommt überhaupt eine Karte an?
 */
object NfcLog {
    val events = mutableStateListOf<String>()
    private val fmt = SimpleDateFormat("HH:mm:ss", Locale.GERMANY)

    fun add(text: String) {
        events.add(0, "${fmt.format(Date())} $text")
        while (events.size > 12) events.removeAt(events.lastIndex)
    }

    /** Nur die letzten Stellen der Karten-ID, die volle gehört nicht auf den Bildschirm. */
    fun card(uid: String, way: String) = add("Karte …${uid.takeLast(4)} ($way)")
}
