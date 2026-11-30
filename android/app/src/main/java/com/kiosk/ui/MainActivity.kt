package com.kiosk.ui

import android.app.ActivityManager
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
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
        setContent {
            KioskTheme {
                KioskApp(vm, nfcState, onExitKiosk = ::exitKiosk)
            }
        }
    }

    override fun onResume() {
        super.onResume()
        hideSystemBars()
        nfc.enable()
        nfcState = NfcState(nfc.isAvailable, nfc.isEnabled)
        startLockTaskIfOwner()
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
