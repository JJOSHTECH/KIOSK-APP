package com.kiosk.sync

import android.content.Context
import android.util.Log
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.kiosk.kiosk
import com.kiosk.network.ApiException
import java.util.concurrent.TimeUnit

class SyncWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val app = applicationContext.kiosk
        if (!app.settings.isConfigured) return Result.success()
        return try {
            val result = app.syncEngine().syncAll()
            app.settings.lastSyncAt = System.currentTimeMillis()
            app.settings.lastSyncError = null
            Log.i(TAG, "Abgleich: $result")
            Result.success()
        } catch (e: ApiException) {
            app.settings.lastSyncError = if (e.unauthorized) "Geräteschlüssel abgelehnt" else e.message
            Log.w(TAG, "Abgleich abgelehnt", e)
            // Ein falscher Schlüssel wird durch Wiederholen nicht richtig.
            if (e.unauthorized || e.code in 400..499) Result.failure() else Result.retry()
        } catch (e: Exception) {
            app.settings.lastSyncError = e.message ?: e.javaClass.simpleName
            Log.w(TAG, "Abgleich fehlgeschlagen", e)
            Result.retry()
        }
    }

    private companion object { const val TAG = "SyncWorker" }
}

object SyncScheduler {
    private const val PERIODIC = "kiosk-sync-periodic"
    private const val NOW = "kiosk-sync-now"
    private val network = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

    fun schedulePeriodic(context: Context) {
        val request = PeriodicWorkRequestBuilder<SyncWorker>(15, TimeUnit.MINUTES)
            .setConstraints(network)
            .build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP, request)
    }

    /** Sofort abgleichen, z. B. nach einer Buchung. Läuft schon einer, wird dieser danach angehängt. */
    fun syncNow(context: Context) {
        val request = OneTimeWorkRequestBuilder<SyncWorker>().setConstraints(network).build()
        WorkManager.getInstance(context).enqueueUniqueWork(NOW, ExistingWorkPolicy.APPEND_OR_REPLACE, request)
    }

    fun cancelAll(context: Context) {
        WorkManager.getInstance(context).cancelUniqueWork(PERIODIC)
        WorkManager.getInstance(context).cancelUniqueWork(NOW)
    }
}
