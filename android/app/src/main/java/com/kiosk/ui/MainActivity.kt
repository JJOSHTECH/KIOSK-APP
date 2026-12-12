package com.kiosk.ui

import android.app.ActivityManager
import android.app.admin.DevicePolicyManager
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.IntentFilter
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import android.content.Intent
import android.nfc.NfcAdapter
import android.nfc.Tag
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.viewModels
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.kiosk.admin.KioskAdminReceiver
import com.kiosk.nfc.NfcLog
import com.kiosk.nfc.NfcReader

class MainActivity : ComponentActivity() {
    private val vm: MainViewModel by viewModels()
    private lateinit var nfc: NfcReader
    private lateinit var idle: IdleController
    private var nfcState by mutableStateOf(NfcState(available = false, enabled = false))
    private val main = Handler(Looper.getMainLooper())

    /** Leser neu starten, aber nur wenn die App vorne ist (sonst lehnt Android ab). Kurz verzögert, bis der Sperrbildschirm weg ist. */
    private fun refreshNfc(why: String) {
        main.postDelayed({
            if (lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
                nfc.refresh(why)
                nfcState = NfcState(nfc.isAvailable, nfc.isEnabled)
            }
        }, 400)
    }

    /** Zyklisch alle 10 s neu starten, solange die App vorne ist (ob der Leser hängt, verrät Android nicht). */
    private val periodic = object : Runnable {
        override fun run() {
            if (nfc.isEnabled && System.currentTimeMillis() - nfc.lastReadAt > 10_000) nfc.refresh(null)
            main.postDelayed(this, 10_000)
        }
    }

    private val screenEvents = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.action) {
                Intent.ACTION_USER_PRESENT -> refreshNfc("entsperrt")
                Intent.ACTION_SCREEN_ON -> refreshNfc("Bildschirm an")
                NfcAdapter.ACTION_ADAPTER_STATE_CHANGED ->
                    if (intent.getIntExtra(NfcAdapter.EXTRA_ADAPTER_STATE, 0) == NfcAdapter.STATE_ON) refreshNfc("NFC wieder an")
                    else nfcState = NfcState(nfc.isAvailable, nfc.isEnabled)
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        idle = IdleController(this, { vm.idle.value }, { vm.onIdleScreen })
        nfc = NfcReader(this) { idle.activity(); vm.onCardRead(it) }
        if (savedInstanceState == null) readCardIntent(intent)
        ContextCompat.registerReceiver(this, screenEvents, IntentFilter().apply {
            addAction(Intent.ACTION_USER_PRESENT)
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(NfcAdapter.ACTION_ADAPTER_STATE_CHANGED)
        }, ContextCompat.RECEIVER_NOT_EXPORTED)
        setContent {
            KioskTheme {
                KioskApp(vm, nfcState, onExitKiosk = ::exitKiosk)
            }
        }
    }

    override fun onResume() {
        super.onResume()
        hideSystemBars()
        NfcLog.add("App vorne, Sperre: " + when (getSystemService(ActivityManager::class.java).lockTaskModeState) {
            ActivityManager.LOCK_TASK_MODE_LOCKED -> "Kiosk (Gerätebesitzer)"
            ActivityManager.LOCK_TASK_MODE_PINNED -> "angeheftet"
            else -> "keine"
        })
        nfc.enable()
        nfcState = NfcState(nfc.isAvailable, nfc.isEnabled)
        main.removeCallbacks(periodic)
        if (nfc.isAvailable) main.postDelayed(periodic, 10_000)
        startLockTaskIfOwner()
        idle.start()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        readCardIntent(intent)
    }

    /** Karte über den Manifest-Filter (App war nicht vorne, siehe AndroidManifest). */
    private fun readCardIntent(intent: Intent?) {
        if (intent?.action != NfcAdapter.ACTION_TECH_DISCOVERED && intent?.action != NfcAdapter.ACTION_TAG_DISCOVERED) return
        @Suppress("DEPRECATION")
        val tag = intent.getParcelableExtra<Tag>(NfcAdapter.EXTRA_TAG) ?: return
        NfcReader.uidOf(tag)?.let { NfcLog.card(it, "über Android"); idle.activity(); vm.onCardRead(it) }
        intent.action = null // nicht noch einmal lesen (z. B. nach Drehen)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        NfcLog.add(if (hasFocus) "Fenster hat Fokus" else "Fenster ohne Fokus (etwas liegt darüber)")
        // Fokus zurück, z. B. nach dem Sperrbildschirm oder einem fremden Fenster darüber
        if (hasFocus) refreshNfc("Fokus zurück")
    }

    override fun onDestroy() {
        unregisterReceiver(screenEvents)
        main.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    override fun onPause() {
        idle.stop()
        main.removeCallbacks(periodic)
        nfc.disable()
        super.onPause()
    }

    override fun onUserInteraction() {
        super.onUserInteraction()
        idle.activity()
        vm.touch()
    }

    private fun hideSystemBars() {
        WindowInsetsControllerCompat(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
    }

    /** Echter Kiosk-Modus nur, wenn die App Device Owner ist (siehe KioskAdminReceiver). */
    private fun startLockTaskIfOwner() {
        val dpm = getSystemService(DevicePolicyManager::class.java)
        if (!dpm.isDeviceOwnerApp(packageName)) return
        dpm.setLockTaskPackages(ComponentName(this, KioskAdminReceiver::class.java), arrayOf(packageName))
        val am = getSystemService(ActivityManager::class.java)
        if (am.lockTaskModeState == ActivityManager.LOCK_TASK_MODE_NONE) startLockTask()
    }

    private fun exitKiosk() {
        vm.closeAdmin()
        val am = getSystemService(ActivityManager::class.java)
        if (am.lockTaskModeState != ActivityManager.LOCK_TASK_MODE_NONE) stopLockTask()
        finishAndRemoveTask()
    }
}
