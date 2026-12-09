package com.kiosk.ui

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.util.Base64
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.kiosk.server.LocalServer

/**
 * Verwaltung im Tablet (Betriebsmodus Standalone): die Admin-Oberfläche des eingebetteten Servers als Webansicht,
 * bildschirmfüllend über dem Kiosk. Erreichbar nur über das Admin-Menü (Admin-PIN), dazu eigene Anmeldung.
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun AdminWebScreen(adminToken: String, onClose: () -> Unit) {
    val context = LocalContext.current
    // Bildauswahl (<input type=file>): Ergebnis geht an den wartenden Callback der Webansicht
    val pendingChooser = remember { arrayOfNulls<ValueCallback<Array<Uri>>>(1) }
    val chooser = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        pendingChooser[0]?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(r.resultCode, r.data))
        pendingChooser[0] = null
    }
    // „Speichern unter“ für Exporte (die Webansicht kann selbst nicht herunterladen)
    val pendingSave = remember { arrayOfNulls<ByteArray>(1) }
    val saver = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val bytes = pendingSave[0]
        pendingSave[0] = null
        val uri = r.data?.data
        if (r.resultCode == Activity.RESULT_OK && uri != null && bytes != null) {
            runCatching { context.contentResolver.openOutputStream(uri)?.use { it.write(bytes) } }
                .onFailure { android.widget.Toast.makeText(context, "Speichern fehlgeschlagen: ${it.message}", android.widget.Toast.LENGTH_LONG).show() }
        }
    }
    val bridge = remember {
        object {
            @JavascriptInterface
            fun saveFile(name: String, mime: String, base64: String) {
                pendingSave[0] = Base64.decode(base64, Base64.DEFAULT)
                val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType(mime.substringBefore(';')).putExtra(Intent.EXTRA_TITLE, name)
                android.os.Handler(android.os.Looper.getMainLooper()).post { saver.launch(intent) }
            }
        }
    }
    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false, dismissOnClickOutside = false)) {
        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
            Column(Modifier.fillMaxSize()) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("Verwaltung", style = MaterialTheme.typography.titleLarge)
                        // Für das erste Admin-Konto fragt die Verwaltung nach diesem Code
                        SelectionContainer {
                            Text("Einrichtungs-Code: $adminToken", style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                    Button(onClick = onClose) { Text("Zurück zum Kiosk") }
                }
                AndroidView(
                    modifier = Modifier.fillMaxSize(),
                    factory = { ctx ->
                        CookieManager.getInstance().setAcceptCookie(true)
                        WebView(ctx).apply {
                            settings.javaScriptEnabled = true
                            settings.domStorageEnabled = true
                            // Nur der eigene Server; alles andere nicht in der Verwaltung öffnen
                            webViewClient = object : WebViewClient() {
                                override fun shouldOverrideUrlLoading(view: WebView, request: android.webkit.WebResourceRequest) =
                                    !request.url.toString().startsWith(LocalServer.URL)
                            }
                            // Ohne WebChromeClient gibt es weder Dateiauswahl noch Bestätigungsdialoge (confirm)
                            webChromeClient = object : WebChromeClient() {
                                override fun onShowFileChooser(
                                    view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams,
                                ): Boolean {
                                    pendingChooser[0]?.onReceiveValue(null)
                                    pendingChooser[0] = callback
                                    return runCatching { chooser.launch(params.createIntent()); true }.getOrElse {
                                        pendingChooser[0] = null
                                        false
                                    }
                                }
                            }
                            addJavascriptInterface(bridge, "KioskApp")
                            loadUrl("${LocalServer.URL}/admin/")
                        }
                    },
                    onRelease = { it.destroy() },
                )
            }
        }
    }
}
