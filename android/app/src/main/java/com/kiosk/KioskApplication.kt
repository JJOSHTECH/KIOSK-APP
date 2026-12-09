package com.kiosk

import coil.ImageLoader
import coil.ImageLoaderFactory
import coil.disk.DiskCache

import android.app.Application
import com.kiosk.data.KioskDatabase
import com.kiosk.data.KioskRepository
import com.kiosk.network.HttpKioskApi
import com.kiosk.network.KioskApi
import com.kiosk.settings.AppSettings
import com.kiosk.sync.SyncEngine
import com.kiosk.sync.SyncScheduler

class KioskApplication : Application(), ImageLoaderFactory {
    lateinit var settings: AppSettings
        private set
    lateinit var repository: KioskRepository
        private set

    override fun onCreate() {
        super.onCreate()
        settings = AppSettings(this)
        repository = KioskRepository(KioskDatabase.create(this), settings)
        if (settings.dataVersion < DATA_VERSION) {
            // 1.2: Konten und Karten getrennt; 1.4: PIN-Hashes für die Offline-Prüfung - alle Konten einmal neu holen.
            settings.lastEmployeeSync = 0
            settings.lastProductSync = 0
            settings.dataVersion = DATA_VERSION
        }
        // Standalone: Server im Tablet starten, die App gleicht dann mit ihm ab (nur Bauvariante mit Server)
        if (settings.standalone && com.kiosk.server.LocalServer.available) {
            com.kiosk.server.LocalServer.start(this, settings.localAdminToken, settings.localDeviceKey)
        }
        if (settings.isConfigured) SyncScheduler.schedulePeriodic(this)
    }

    fun api(): KioskApi = HttpKioskApi(settings.serverUrl, settings.deviceKey)

    /**
     * Produktbilder: eigener Plattenspeicher, Cache-Header des Servers ignorieren. Die Adressen tragen eine
     * Version und ändern sich mit jedem neuen Bild, ein gespeichertes Bild gilt also für immer (auch offline).
     */
    override fun newImageLoader(): ImageLoader = ImageLoader.Builder(this)
        .diskCache { DiskCache.Builder().directory(filesDir.resolve("produktbilder")).maxSizeBytes(200L * 1024 * 1024).build() }
        .respectCacheHeaders(false)
        .crossfade(true)
        .build()

    fun syncEngine() = SyncEngine(api(), repository)

    private companion object { const val DATA_VERSION = 7 }
}

val android.content.Context.kiosk get() = applicationContext as KioskApplication
