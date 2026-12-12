package com.kiosk.settings

/**
 * Ruhemodus am Anmeldebildschirm, je Tablet im Admin-Menü: nach [seconds] ohne Bedienung abdunkeln auf [dimPercent]
 * oder das Tablet sperren. [motionWake]: beim Abdunkeln mit der Frontkamera auf Bewegung achten und wieder aufhellen.
 */
data class IdleSettings(
    val mode: String = OFF,
    val seconds: Int = 30,
    val dimPercent: Int = 10,
    val motionWake: Boolean = false,
) {
    companion object {
        const val OFF = "off"
        const val DIM = "dim"
        const val LOCK = "lock"
    }
}
