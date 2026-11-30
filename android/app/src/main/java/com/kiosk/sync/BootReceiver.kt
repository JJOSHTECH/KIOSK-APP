package com.kiosk.sync

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.kiosk.kiosk

/** Plant den Abgleich nach einem Neustart neu. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED && context.kiosk.settings.isConfigured) {
            SyncScheduler.schedulePeriodic(context)
            SyncScheduler.syncNow(context)
        }
    }
}
