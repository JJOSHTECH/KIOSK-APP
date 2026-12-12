package com.kiosk.ui

import android.graphics.SurfaceTexture
import android.hardware.Camera
import kotlin.math.abs

/**
 * Grobe Bewegungserkennung mit der Frontkamera, solange der Bildschirm abgedunkelt ist. Bilder bleiben im Speicher:
 * je Bild nur 16×12 Helligkeitsmittel, verglichen mit dem vorigen. Alte Kamera-API, weil sie ohne Vorschaufläche
 * und ohne zusätzliche Bibliothek auskommt.
 */
@Suppress("DEPRECATION")
class MotionDetector(private val onMotion: () -> Unit, private val log: (String) -> Unit) {
    private var camera: Camera? = null
    private var texture: SurfaceTexture? = null
    private var prev: IntArray? = null
    private var frame = 0
    private var warmup = 0

    fun start() {
        runCatching {
            val info = Camera.CameraInfo()
            val id = (0 until Camera.getNumberOfCameras()).firstOrNull { Camera.getCameraInfo(it, info); info.facing == Camera.CameraInfo.CAMERA_FACING_FRONT } ?: 0
            val cam = Camera.open(id)
            val p = cam.parameters
            val size = p.supportedPreviewSizes.minByOrNull { abs(it.width * it.height - 320 * 240) } ?: error("keine Vorschaugröße")
            p.setPreviewSize(size.width, size.height)
            cam.parameters = p
            texture = SurfaceTexture(10).also(cam::setPreviewTexture)
            // Etwa 5 Bilder je Sekunde auswerten
            cam.setPreviewCallback { data, _ -> if (frame++ % 6 == 0 && data != null) analyse(data, size.width, size.height) }
            cam.startPreview()
            camera = cam
        }.onFailure { log("Kamera ließ sich nicht starten: ${it.message}"); stop() }
    }

    fun stop() {
        camera?.let { runCatching { it.setPreviewCallback(null); it.stopPreview(); it.release() } }
        camera = null
        texture?.release()
        texture = null
        prev = null
        warmup = 0
    }

    private fun analyse(y: ByteArray, w: Int, h: Int) {
        val gx = 16; val gy = 12
        val cells = IntArray(gx * gy)
        val counts = IntArray(gx * gy)
        // Nur jeden 4. Bildpunkt in jeder 4. Zeile (Y-Ebene liegt bei NV21 vorne)
        var row = 0
        while (row < h) {
            val cy = row * gy / h
            var col = 0
            while (col < w) {
                val i = cy * gx + col * gx / w
                cells[i] += y[row * w + col].toInt() and 0xFF
                counts[i]++
                col += 4
            }
            row += 4
        }
        for (i in cells.indices) if (counts[i] > 0) cells[i] /= counts[i]
        val last = prev
        prev = cells
        // Die ersten Bilder regelt die Belichtung noch nach
        if (last == null || warmup++ < 3) return
        val changed = cells.indices.count { abs(cells[it] - last[it]) > 14 }
        if (changed >= 4) onMotion()
    }
}
