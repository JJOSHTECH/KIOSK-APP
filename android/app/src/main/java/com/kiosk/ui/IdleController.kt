package com.kiosk.ui

import android.Manifest
import android.app.Activity
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.WindowManager
import com.kiosk.admin.KioskAdminReceiver
import com.kiosk.nfc.NfcLog
import com.kiosk.settings.IdleSettings

/**
 * Ruhemodus: Auf dem Anmeldebildschirm nach einer Weile ohne Bedienung abdunkeln (Helligkeit nur für dieses Fenster,
 * keine Berechtigung nötig) oder sperren (Geräteadministrator, DevicePolicyManager.lockNow). Berührung, Karte oder
 * Bewegung vor der Kamera hellt wieder auf.
 */
class IdleController(
    private val activity: Activity,
    private val settings: () -> IdleSettings,
    private val onIdleScreen: () -> Boolean,
) {
    private val handler = Handler(Looper.getMainLooper())
    private var last = SystemClock.elapsedRealtime()
    private var dimmed = false
    private var motion: MotionDetector? = null

    private val tick = object : Runnable {
        override fun run() {
            check()
            handler.postDelayed(this, 1000)
        }
    }

    fun start() {
        last = SystemClock.elapsedRealtime()
        handler.removeCallbacks(tick)
        handler.post(tick)
    }

    fun stop() {
        handler.removeCallbacks(tick)
        wake()
    }

    /** Bedienung, Karte oder Bewegung. */
    fun activity() {
        last = SystemClock.elapsedRealtime()
        if (dimmed) wake()
    }

    private fun check() {
        val s = settings()
        val now = SystemClock.elapsedRealtime()
        if (s.mode == IdleSettings.OFF || !onIdleScreen()) {
            if (dimmed) wake()
            last = now
            return
        }
        if (dimmed || now - last < s.seconds * 1000L) return
        if (s.mode == IdleSettings.LOCK && lockAllowed(activity)) {
            last = now
            runCatching { activity.getSystemService(DevicePolicyManager::class.java).lockNow() }
                .onFailure { NfcLog.add("Sperren ging nicht: ${it.message}"); dim(s) }
        } else {
            dim(s)
        }
    }

    private fun dim(s: IdleSettings) {
        setBrightness((s.dimPercent / 100f).coerceIn(0.01f, 1f))
        dimmed = true
        if (s.motionWake && cameraAllowed(activity)) {
            motion = MotionDetector(onMotion = { handler.post { activity() } }, log = NfcLog::add).also { it.start() }
        }
    }

    private fun wake() {
        setBrightness(WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE)
        motion?.stop()
        motion = null
        dimmed = false
    }

    private fun setBrightness(v: Float) {
        val lp = activity.window.attributes
        if (lp.screenBrightness == v) return
        lp.screenBrightness = v
        activity.window.attributes = lp
    }

    companion object {
        fun admin(activity: Activity) = ComponentName(activity, KioskAdminReceiver::class.java)

        fun lockAllowed(activity: Activity) =
            activity.getSystemService(DevicePolicyManager::class.java).isAdminActive(admin(activity))

        fun cameraAllowed(activity: Activity) =
            activity.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
    }
}
