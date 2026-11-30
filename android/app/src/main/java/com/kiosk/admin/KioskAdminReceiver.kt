package com.kiosk.admin

import android.app.admin.DeviceAdminReceiver

/**
 * Nötig für den echten Kiosk-Modus (Lock Task). Einrichtung am frisch zurückgesetzten Tablet:
 *   adb shell dpm set-device-owner com.kiosk/.admin.KioskAdminReceiver
 */
class KioskAdminReceiver : DeviceAdminReceiver()
