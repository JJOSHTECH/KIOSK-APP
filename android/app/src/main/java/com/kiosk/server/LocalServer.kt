package com.kiosk.server

import android.content.Context
import android.system.Os
import android.util.Log
import com.kiosk.BuildConfig
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.zip.ZipInputStream
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext

/**
 * Eingebetteter Server für den Betriebsmodus Standalone (Betriebsmodi-Konzept Abschnitt 3).
 *
 * Nur in der Bauvariante mit Server (BuildConfig.VOLL). Das Kiosk-Backend läuft mit eingebetteter Datenbank in
 * nodejs-mobile im App-Prozess und ist nur unter 127.0.0.1 erreichbar. Die App gleicht mit ihm ab wie mit einem
 * entfernten Server (Geräteschlüssel erzeugt die App selbst), die Verwaltung öffnet sich als Webansicht.
 * Node lässt sich je Prozess nur einmal starten; endet es, startet die App beim nächsten Mal neu.
 */
object LocalServer {
    const val PORT = 3000
    const val URL = "http://127.0.0.1:$PORT"
    private const val TAG = "KioskServer"

    @Volatile private var started = false

    /** Läuft der Server in diesem Prozess schon? (Node lässt sich je Prozess nur einmal starten.) */
    val isStarted: Boolean get() = started

    val available: Boolean get() = BuildConfig.VOLL

    private external fun startNode(arguments: Array<String>): Int

    /** Datenverzeichnis (Datenbank, Protokoll). Bleibt bei App-Updates erhalten. */
    fun dataDir(context: Context) = File(context.filesDir, "kiosk-daten")

    /** Startet den Server, falls noch nicht geschehen. Kehrt sofort zurück; bereit ist er, wenn [waitReady] true liefert. */
    @Synchronized
    fun start(context: Context, adminToken: String, deviceKey: String) {
        if (!available || started) return
        started = true
        val app = context.applicationContext
        Thread({
            try {
                val project = unpack(app)
                Os.setenv("ADMIN_TOKEN", adminToken, true)
                Os.setenv("KIOSK_LOCAL_DEVICE_KEY", deviceKey, true)
                Os.setenv("PORT", PORT.toString(), true)
                Os.setenv("TZ", "Europe/Berlin", true)
                // Ordner für die Sicherung, die der Server vorschlägt (Tablet-Speicher, Speicherkarte); bleiben bis zur Deinstallation
                Os.setenv("KIOSK_BACKUP_DIRS", backupDirs(app).joinToString("|"), true)
                System.loadLibrary("node")
                System.loadLibrary("kioskserver")
                val code = startNode(arrayOf("node", File(project, "start.mjs").absolutePath, dataDir(app).absolutePath))
                Log.e(TAG, "Server beendet mit Code $code")
            } catch (e: Throwable) {
                Log.e(TAG, "Server konnte nicht starten", e)
            }
        }, "kiosk-server").apply { isDaemon = true }.start()
    }

    /** Wartet, bis /health antwortet (höchstens [timeoutMs]). */
    suspend fun waitReady(timeoutMs: Long = 60_000): Boolean = withContext(Dispatchers.IO) {
        val end = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < end) {
            try {
                val c = URL("$URL/health").openConnection() as HttpURLConnection
                c.connectTimeout = 1000; c.readTimeout = 2000
                val ok = c.responseCode == 200
                c.disconnect()
                if (ok) return@withContext true
            } catch (_: Exception) {}
            delay(300)
        }
        false
    }

    /** App-eigene Ordner auf Tablet-Speicher und Speicherkarte (ohne Berechtigung beschreibbar). */
    fun backupDirs(context: Context): List<String> =
        context.getExternalFilesDirs(null).filterNotNull().map { File(it, "Sicherung").absolutePath }

    /** Entschlüsselte Sicherung ablegen; start.mjs übernimmt sie beim nächsten Start (bisherige Daten bleiben als pgdata.vorher). */
    fun prepareRestore(context: Context, tarGz: ByteArray) {
        val dir = dataDir(context).apply { mkdirs() }
        File(dir, "wiederherstellen.fehler").delete()
        val tmp = File(dir, "wiederherstellen.tmp")
        tmp.writeBytes(tarGz)
        if (!tmp.renameTo(File(dir, "wiederherstellen.tar.gz"))) throw IllegalStateException("Sicherung ließ sich nicht ablegen")
    }

    /** Fehler der letzten Wiederherstellung (null = keiner); start.mjs schreibt ihn, die alten Daten bleiben dann. */
    fun restoreError(context: Context): String? =
        File(dataDir(context), "wiederherstellen.fehler").takeIf { it.exists() }?.readText()?.ifBlank { "unbekannter Fehler" }

    /** Letzte Zeilen des Server-Protokolls (für Fehlermeldungen in der App). */
    fun logTail(context: Context, lines: Int = 20): String =
        File(dataDir(context), "server.log").takeIf { it.exists() }?.readLines()?.takeLast(lines)?.joinToString("\n").orEmpty()

    /** Entpackt den Server aus den Assets, wenn diese App-Version ihn noch nicht entpackt hat. */
    private fun unpack(context: Context): File {
        val target = File(context.filesDir, "nodejs-project")
        val stamp = File(target, ".version")
        val version = "${BuildConfig.VERSION_CODE}-${context.packageManager.getPackageInfo(context.packageName, 0).lastUpdateTime}"
        if (stamp.exists() && stamp.readText() == version) return target
        target.deleteRecursively()
        target.mkdirs()
        context.assets.open("nodejs-project.zip").use { input ->
            ZipInputStream(input.buffered()).use { zip ->
                val root = target.canonicalPath + File.separator
                while (true) {
                    val e = zip.nextEntry ?: break
                    val f = File(target, e.name)
                    if (!f.canonicalPath.startsWith(root)) continue
                    if (e.isDirectory) f.mkdirs() else { f.parentFile?.mkdirs(); f.outputStream().use { zip.copyTo(it) } }
                }
            }
        }
        stamp.writeText(version)
        return target
    }
}
