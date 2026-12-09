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

    fun enable() {
        val a = adapter ?: return NfcLog.add("Kein NFC im Gerät")
        if (!a.isEnabled) NfcLog.add("NFC ist in Android aus")
        runCatching { a.enableReaderMode(
            activity,
            { tag: Tag -> uidOf(tag)?.let { uid -> activity.runOnUiThread { NfcLog.card(uid, "Leser"); onUid(uid) } } },
            NfcAdapter.FLAG_READER_NFC_A or NfcAdapter.FLAG_READER_NFC_B or
                NfcAdapter.FLAG_READER_NFC_F or NfcAdapter.FLAG_READER_NFC_V or
                NfcAdapter.FLAG_READER_SKIP_NDEF_CHECK,
            null,
        ) }.onSuccess { NfcLog.add("Leser an") }.onFailure { NfcLog.add("Leser ließ sich nicht einschalten: ${it.message}") }
    }

    fun disable() {
        adapter?.disableReaderMode(activity)
        NfcLog.add("Leser aus (App nicht mehr vorne)")
    }

    companion object {
        fun uidOf(tag: Tag): String? = tag.id?.takeIf { it.isNotEmpty() }?.let(::toHex)

        fun toHex(bytes: ByteArray): String = bytes.joinToString("") { "%02X".format(it) }
    }
}
