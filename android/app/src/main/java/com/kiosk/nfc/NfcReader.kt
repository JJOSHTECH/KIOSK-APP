package com.kiosk.nfc

import android.app.Activity
import android.nfc.NfcAdapter
import android.nfc.Tag

/**
 * Liest die UID von NFC-Karten (Mifare DESFire, Classic, Ultralight, ISO 14443/15693).
 * Reader-Mode statt Foreground-Dispatch: kein Intent, kein Systemton, keine andere App reagiert.
 */
class NfcReader(private val activity: Activity, private val onUid: (String) -> Unit) {
    private val adapter: NfcAdapter? = NfcAdapter.getDefaultAdapter(activity)

    val isAvailable get() = adapter != null
    val isEnabled get() = adapter?.isEnabled == true

    /** Zuletzt gelesene Karte; nach einem Neustart des Lesers meldet sich eine liegende Karte sonst sofort erneut. */
    @Volatile var lastReadAt = 0L
        private set
    @Volatile private var lastUid: String? = null
    /** Zeitpunkt des letzten stillen (zyklischen) Neustarts; nach Entsperren usw. wird nie etwas ignoriert. */
    @Volatile private var silentRefreshAt = 0L

    private fun deliver(uid: String) {
        val now = System.currentTimeMillis()
        // Nur eine Karte, die schon vor dem stillen Neustart las und seitdem aufliegt, meldet sich erneut: ignorieren.
        val stillLying = uid == lastUid && now - silentRefreshAt < 3000 && silentRefreshAt - lastReadAt in 0..25_000
        lastUid = uid
        lastReadAt = now
        if (stillLying) return NfcLog.add("Karte …${uid.takeLast(4)} liegt noch auf, nicht erneut angemeldet")
        NfcLog.card(uid, "Leser")
        onUid(uid)
    }

    private val callback = NfcAdapter.ReaderCallback { tag: Tag -> uidOf(tag)?.let { uid -> activity.runOnUiThread { deliver(uid) } } }

    fun enable() {
        val a = adapter ?: return NfcLog.add("Kein NFC im Gerät")
        if (!a.isEnabled) NfcLog.add("NFC ist in Android aus")
        runCatching { a.enableReaderMode(activity, callback, FLAGS, null) }.onSuccess { NfcLog.add("Leser an") }.onFailure { NfcLog.add("Leser ließ sich nicht einschalten: ${it.message}") }
    }

    /** Aus und wieder an: Nach dem Entsperren (Samsung, Android 11) liest ein vorher eingeschalteter Leser sonst nicht mehr. */
    fun refresh(why: String?) {
        val a = adapter ?: return
        if (!a.isEnabled) return
        if (why != null) NfcLog.add("Leser neu starten: $why") else silentRefreshAt = System.currentTimeMillis()
        a.disableReaderMode(activity)
        if (why != null) enable() else runCatching { a.enableReaderMode(activity, callback, FLAGS, null) }
    }

    fun disable() {
        adapter?.disableReaderMode(activity)
        NfcLog.add("Leser aus (App nicht mehr vorne)")
    }

    companion object {
        private const val FLAGS = NfcAdapter.FLAG_READER_NFC_A or NfcAdapter.FLAG_READER_NFC_B or
            NfcAdapter.FLAG_READER_NFC_F or NfcAdapter.FLAG_READER_NFC_V or NfcAdapter.FLAG_READER_SKIP_NDEF_CHECK

        fun uidOf(tag: Tag): String? = tag.id?.takeIf { it.isNotEmpty() }?.let(::toHex)

        fun toHex(bytes: ByteArray): String = bytes.joinToString("") { "%02X".format(it) }
    }
}
