package com.kiosk.settings

import android.content.Context
import java.security.MessageDigest
import java.security.SecureRandom

/** Einrichtung des Tablets: Server, Geräteschlüssel, Admin-PIN und Stand des Abgleichs. */
class AppSettings(context: Context) {
    private val prefs = context.getSharedPreferences("kiosk_settings", Context.MODE_PRIVATE)

    val isConfigured get() = serverUrl.isNotBlank() && deviceKey.isNotBlank() && prefs.contains(KEY_PIN_HASH)

    var serverUrl: String
        get() = prefs.getString(KEY_SERVER, "").orEmpty()
        set(v) = prefs.edit().putString(KEY_SERVER, v.trim()).apply()

    var deviceKey: String
        get() = prefs.getString(KEY_DEVICE_KEY, "").orEmpty()
        set(v) = prefs.edit().putString(KEY_DEVICE_KEY, v.trim()).apply()

    var deviceName: String
        get() = prefs.getString(KEY_DEVICE_NAME, "").orEmpty()
        set(v) = prefs.edit().putString(KEY_DEVICE_NAME, v).apply()

    var lastEmployeeSync: Long
        get() = prefs.getLong(KEY_LAST_EMP, 0)
        set(v) = prefs.edit().putLong(KEY_LAST_EMP, v).apply()

    var lastProductSync: Long
        get() = prefs.getLong(KEY_LAST_PROD, 0)
        set(v) = prefs.edit().putLong(KEY_LAST_PROD, v).apply()

    var lastSyncAt: Long
        get() = prefs.getLong(KEY_LAST_SYNC_AT, 0)
        set(v) = prefs.edit().putLong(KEY_LAST_SYNC_AT, v).apply()

    var lastSyncError: String?
        get() = prefs.getString(KEY_LAST_ERROR, null)
        set(v) = prefs.edit().putString(KEY_LAST_ERROR, v).apply()

    /** Wie das Tablet die Karte nennt (vom Server, gilt auch offline weiter). */
    var cardWord: CardWord
        get() = CardWord.of(prefs.getString(KEY_CARD_TERM, null) ?: CardWord.DEFAULT_TERM, prefs.getString(KEY_CARD_GENDER, null) ?: CardWord.DEFAULT_GENDER)
        set(v) = prefs.edit().putString(KEY_CARD_TERM, v.term).putString(KEY_CARD_GENDER, v.gender.name.lowercase()).apply()

    /** Ausverkaufte Produkte: inline (wie sortiert), start, end, hide - aus der Verwaltung. */
    var soldOutPlacement: String
        get() = prefs.getString("sold_out_placement", null) ?: "inline"
        set(v) = prefs.edit().putString("sold_out_placement", v).apply()

    /** Erfolge aller Kunden vom Server als JSON, offline gespeichert. */
    var achievementsJson: String?
        get() = prefs.getString("achievements", null)
        set(v) = prefs.edit().putString("achievements", v).apply()

    /** Bestseller vom Server, meistverkauftes zuerst; offline gespeichert. */
    var bestsellerIds: List<Long>
        get() = prefs.getString("bestseller_ids", null).orEmpty().split(',').mapNotNull { it.trim().toLongOrNull() }
        set(v) = prefs.edit().putString("bestseller_ids", v.joinToString(",")).apply()

    /** Pfeil zur Kartenposition (none/left/right/top/bottom), je Gerät in der Verwaltung. */
    var cardArrow: String
        get() = prefs.getString("card_arrow", null) ?: "none"
        set(v) = prefs.edit().putString("card_arrow", v).apply()

    /** Ruhemodus am Anmeldebildschirm (nur dieses Tablet). */
    var idleSettings: IdleSettings
        get() = IdleSettings(
            mode = prefs.getString("idle_mode", null) ?: IdleSettings.OFF,
            seconds = prefs.getInt("idle_seconds", 30),
            dimPercent = prefs.getInt("idle_dim_percent", 10),
            motionWake = prefs.getBoolean("idle_motion", false),
        )
        set(v) = prefs.edit().putString("idle_mode", v.mode).putInt("idle_seconds", v.seconds)
            .putInt("idle_dim_percent", v.dimPercent).putBoolean("idle_motion", v.motionWake).apply()

    /** Schrift am Karten-Pfeil aus der Verwaltung; leer = Begriff + "hier". */
    var cardArrowText: String
        get() = prefs.getString("card_arrow_text", null).orEmpty()
        set(v) = prefs.edit().putString("card_arrow_text", v).apply()

    /** Name des Kiosks aus der Verwaltung (Einstellungen → Allgemein); oben in der Kopfzeile. */
    var kioskName: String
        get() = prefs.getString(KEY_KIOSK_NAME, null)?.takeIf { it.isNotBlank() } ?: "Kiosk"
        set(v) = prefs.edit().putString(KEY_KIOSK_NAME, v).apply()

    /** Warenkorb: automatisch kaufen nach … Sekunden ohne Änderung (0 = nie), aus der Verwaltung. */
    var cartSeconds: Int
        get() = prefs.getInt(KEY_CART_SECONDS, 10)
        set(v) = prefs.edit().putInt(KEY_CART_SECONDS, v).apply()

    /** Kunde nach … Sekunden ohne Bedienung abmelden (aus der Verwaltung, 10–600). */
    var sessionSeconds: Int
        get() = prefs.getInt(KEY_SESSION_SECONDS, 30)
        set(v) = prefs.edit().putInt(KEY_SESSION_SECONDS, v).apply()

    /** Salz der E-Mail-Prüfsummen vom Server; leer = noch nie abgeglichen (dann keine Prüfung). */
    var emailHashSalt: String
        get() = prefs.getString(KEY_EMAIL_SALT, "").orEmpty()
        set(v) = prefs.edit().putString(KEY_EMAIL_SALT, v).apply()

    /** Stand der lokalen Daten; bei Änderungen am Datenmodell beginnt der Abgleich von vorn. */
    var dataVersion: Int
        get() = prefs.getInt(KEY_DATA_VERSION, 1)
        set(v) = prefs.edit().putInt(KEY_DATA_VERSION, v).apply()

    /**
     * Betriebsmodus Standalone (nur Bauvariante mit Server): Der Server läuft im Tablet, die App gleicht mit ihm
     * unter 127.0.0.1 ab. false = wie bisher mit einem entfernten Server (Hub-Spoke).
     */
    var standalone: Boolean
        get() = prefs.getBoolean(KEY_STANDALONE, false)
        set(v) = prefs.edit().putBoolean(KEY_STANDALONE, v).apply()

    /** Geheimnisse für den eingebetteten Server; einmal zufällig erzeugt und dann fest. */
    val localDeviceKey: String get() = secret(KEY_LOCAL_DEVICE_KEY)
    val localAdminToken: String get() = secret(KEY_LOCAL_ADMIN_TOKEN)

    /** Wiederherstellung angestoßen; nach dem Serverstart wird das Ergebnis gemeldet (überlebt den Neustart der App). */
    var restorePending: Boolean
        get() = prefs.getBoolean(KEY_RESTORE_PENDING, false)
        set(v) { prefs.edit().putBoolean(KEY_RESTORE_PENDING, v).commit() }

    private fun secret(key: String): String = prefs.getString(key, null) ?: ByteArray(32).also { SecureRandom().nextBytes(it) }
        .toHex().also { prefs.edit().putString(key, it).commit() }

    fun setPin(pin: String) {
        val salt = ByteArray(16).also { SecureRandom().nextBytes(it) }.toHex()
        prefs.edit().putString(KEY_PIN_SALT, salt).putString(KEY_PIN_HASH, hash(salt, pin)).apply()
    }

    fun checkPin(pin: String): Boolean {
        val salt = prefs.getString(KEY_PIN_SALT, null) ?: return false
        return MessageDigest.isEqual(
            hash(salt, pin).toByteArray(),
            prefs.getString(KEY_PIN_HASH, "").orEmpty().toByteArray(),
        )
    }

    /** Neuer Server oder Schlüssel: Abgleich beginnt von vorn. */
    fun resetSyncState() {
        prefs.edit().remove(KEY_LAST_EMP).remove(KEY_LAST_PROD).remove(KEY_LAST_SYNC_AT).remove(KEY_LAST_ERROR).apply()
    }

    private fun hash(salt: String, pin: String): String {
        // PINs sind kurz; die Wiederholungen bremsen nur das Durchprobieren einer kopierten Datei.
        var bytes = (salt + pin).toByteArray()
        val md = MessageDigest.getInstance("SHA-256")
        repeat(50_000) { bytes = md.digest(bytes) }
        return bytes.toHex()
    }

    private fun ByteArray.toHex() = joinToString("") { "%02x".format(it) }

    private companion object {
        const val KEY_STANDALONE = "standalone"
        const val KEY_LOCAL_DEVICE_KEY = "local_device_key"
        const val KEY_LOCAL_ADMIN_TOKEN = "local_admin_token"
        const val KEY_RESTORE_PENDING = "restore_pending"
        const val KEY_SERVER = "server_url"
        const val KEY_DEVICE_KEY = "device_key"
        const val KEY_DEVICE_NAME = "device_name"
        const val KEY_PIN_HASH = "pin_hash"
        const val KEY_PIN_SALT = "pin_salt"
        const val KEY_LAST_EMP = "last_employee_sync"
        const val KEY_LAST_PROD = "last_product_sync"
        const val KEY_LAST_SYNC_AT = "last_sync_at"
        const val KEY_LAST_ERROR = "last_sync_error"
        const val KEY_DATA_VERSION = "data_version"
        const val KEY_CARD_TERM = "card_term"
        const val KEY_CARD_GENDER = "card_gender"
        const val KEY_KIOSK_NAME = "kiosk_name"
        const val KEY_EMAIL_SALT = "email_hash_salt"
        const val KEY_CART_SECONDS = "cart_seconds"
        const val KEY_SESSION_SECONDS = "session_seconds"
    }
}
