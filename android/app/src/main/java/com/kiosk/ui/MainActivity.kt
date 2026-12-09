package com.kiosk.ui

import android.app.ActivityManager
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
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
    private var nfcState by mutableStateOf(NfcState(available = false, enabled = false))

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        nfc = NfcReader(this, vm::onCardRead)
        if (savedInstanceState == null) readCardIntent(intent)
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
        startLockTaskIfOwner()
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
        NfcReader.uidOf(tag)?.let { NfcLog.card(it, "über Android"); vm.onCardRead(it) }
        intent.action = null // nicht noch einmal lesen (z. B. nach Drehen)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        NfcLog.add(if (hasFocus) "Fenster hat Fokus" else "Fenster ohne Fokus (etwas liegt darüber)")
    }

    override fun onPause() {
        nfc.disable()
        super.onPause()
    }

    override fun onUserInteraction() {
        super.onUserInteraction()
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
