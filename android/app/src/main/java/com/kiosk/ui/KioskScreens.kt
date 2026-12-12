@file:OptIn(ExperimentalMaterial3Api::class)

package com.kiosk.ui

import androidx.compose.animation.core.animateFloat
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Contactless
import androidx.compose.material.icons.filled.History
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.LockOpen
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.PersonAdd
import androidx.compose.material.icons.filled.CloudDone
import androidx.compose.material.icons.filled.CloudOff
import androidx.compose.material.icons.filled.CloudSync
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.kiosk.data.Employee
import com.kiosk.data.EmployeeView
import com.kiosk.data.Product
import com.kiosk.data.Transaction
import com.kiosk.data.TxStatus
import com.kiosk.settings.CardWord
import com.kiosk.settings.IdleSettings
import androidx.compose.ui.platform.LocalContext
import kotlin.math.roundToInt
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.compositionLocalOf
import coil.compose.AsyncImage
import com.kiosk.data.Category
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.layout.ContentScale
import java.text.DateFormat
import java.util.Date

val Success = Color(0xFF8BD17C)

/** Bezeichnung der Karte für alle Texte; kommt vom Server, Standard "die Kundenkarte". */
val LocalCardWord = compositionLocalOf { CardWord.DEFAULT }

@Composable
fun KioskApp(vm: MainViewModel, nfcState: NfcState, onExitKiosk: () -> Unit) {
    val state by vm.state.collectAsStateWithLifecycle()
    val cardWord by vm.cardWord.collectAsStateWithLifecycle()
    CompositionLocalProvider(LocalCardWord provides cardWord) {
        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
            if (!state.configured || state.editingSetup) {
                SetupScreen(vm, canCancel = state.configured)
            } else {
                KioskScreen(vm, state, nfcState, onExitKiosk)
            }
        }
    }
}

// ===== Einrichtung =====

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SetupScreen(vm: MainViewModel, canCancel: Boolean) {
    val form by vm.setup.collectAsStateWithLifecycle()
    Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
        Card(Modifier.widthIn(max = 560.dp).fillMaxWidth()) {
            Column(
                Modifier.padding(24.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text("Kiosk einrichten", style = MaterialTheme.typography.headlineMedium)
                // Zusätzlicher Betriebsmodus nur in der Bauvariante mit Server; Standard bleibt „Mit Server“.
                if (com.kiosk.server.LocalServer.available) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        FilterChip(selected = !form.standalone, onClick = { vm.updateSetup { it.copy(standalone = false) } },
                            label = { Text("Mit Server") })
                        FilterChip(selected = form.standalone, onClick = { vm.updateSetup { it.copy(standalone = true) } },
                            label = { Text("Nur dieses Tablet (ohne Server)") })
                    }
                }
                if (form.standalone) {
                    Text(
                        "Kunden, Produkte und Buchungen liegen nur auf diesem Tablet. Die Verwaltung öffnest du über das " +
                            "Admin-Menü (Zahnrad) → „Verwaltung öffnen“. Es gibt keine Kundenseite im Web und nur dieses eine Tablet.",
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    // Neues oder ersetztes Tablet: Daten aus einer Sicherung (.kbak) übernehmen
                    val ctx = androidx.compose.ui.platform.LocalContext.current
                    val pick = androidx.activity.compose.rememberLauncherForActivityResult(
                        androidx.activity.result.contract.ActivityResultContracts.OpenDocument(),
                    ) { uri ->
                        if (uri != null) {
                            val name = runCatching {
                                ctx.contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)
                                    ?.use { c -> if (c.moveToFirst()) c.getString(0) else null }
                            }.getOrNull() ?: "Sicherung"
                            vm.updateSetup { it.copy(restoreUri = uri.toString(), restoreName = name) }
                        }
                    }
                    if (form.restoreUri == null) {
                        TextButton(onClick = { pick.launch(arrayOf("*/*")) }) { Text("Aus Sicherung wiederherstellen …") }
                    } else {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text("Wiederherstellen aus „${form.restoreName}“", Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                            TextButton(onClick = { vm.updateSetup { it.copy(restoreUri = null, restoreName = null, restorePassword = "") } }) {
                                Text("Nicht wiederherstellen")
                            }
                        }
                        OutlinedTextField(
                            value = form.restorePassword,
                            onValueChange = { v -> vm.updateSetup { it.copy(restorePassword = v) } },
                            label = { Text("Sicherungspasswort") },
                            singleLine = true,
                            visualTransformation = PasswordVisualTransformation(),
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                            modifier = Modifier.fillMaxWidth(),
                        )
                        if (canCancel) Text(
                            "Die Daten auf diesem Tablet werden durch die Sicherung ersetzt; die App startet dazu neu.",
                            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error,
                        )
                    }
                } else {
                Text(
                    "Serveradresse und Geräteschlüssel stehen in der Admin-Oberfläche unter " +
                        "Einstellungen → Tablets → „Tablet hinzufügen“.",
                    style = MaterialTheme.typography.bodyMedium,
                )
                OutlinedTextField(
                    value = form.serverUrl,
                    onValueChange = { v -> vm.updateSetup { it.copy(serverUrl = v) } },
                    label = { Text("Serveradresse") },
                    placeholder = { Text("https://kiosk.example.org") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = form.deviceKey,
                    onValueChange = { v -> vm.updateSetup { it.copy(deviceKey = v) } },
                    label = { Text("Geräteschlüssel") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                }
                Text(
                    if (canCancel) "Admin-PIN (leer lassen = bisherige behalten)" else "Admin-PIN für das Menü am Tablet",
                    style = MaterialTheme.typography.labelLarge,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    PinField(form.pin, "PIN", Modifier.weight(1f)) { v -> vm.updateSetup { it.copy(pin = v) } }
                    PinField(form.pinRepeat, "PIN wiederholen", Modifier.weight(1f)) { v ->
                        vm.updateSetup { it.copy(pinRepeat = v) }
                    }
                }
                form.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Button(onClick = vm::saveSetup, enabled = !form.busy) { Text(if (!form.standalone) "Verbinden und speichern" else if (form.restoreUri != null) "Wiederherstellen" else "Einrichten") }
                    if (canCancel) TextButton(onClick = vm::cancelSetup) { Text("Abbrechen") }
                    if (form.busy) CircularProgressIndicator(Modifier.size(24.dp))
                }
            }
        }
    }
}

@Composable
private fun PinField(value: String, label: String, modifier: Modifier, onChange: (String) -> Unit) {
    OutlinedTextField(
        value = value,
        onValueChange = { v -> onChange(v.filter(Char::isDigit).take(8)) },
        label = { Text(label) },
        singleLine = true,
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
        modifier = modifier,
    )
}

// ===== Kiosk =====

data class NfcState(val available: Boolean, val enabled: Boolean)

@Composable
fun KioskScreen(vm: MainViewModel, state: UiState, nfc: NfcState, onExitKiosk: () -> Unit) {
    val employee by vm.employee.collectAsStateWithLifecycle()
    val allProducts by vm.products.collectAsStateWithLifecycle()
    val soldOutPlacement by vm.soldOutPlacement.collectAsStateWithLifecycle()
    val products = remember(allProducts, soldOutPlacement) { arrangeSoldOut(allProducts, soldOutPlacement) }
    val categories by vm.categories.collectAsStateWithLifecycle()
    val selectedCategory by vm.selectedCategory.collectAsStateWithLifecycle()
    val recentAll by vm.recentProducts.collectAsStateWithLifecycle()
    val recentProducts = remember(recentAll, soldOutPlacement) { if (soldOutPlacement == "hide") recentAll.filter { !it.soldOut } else recentAll }
    val achievements by vm.achievements.collectAsStateWithLifecycle()
    val bestsellerAll by vm.bestsellerProducts.collectAsStateWithLifecycle()
    val bestsellerProducts = remember(bestsellerAll, soldOutPlacement) { if (soldOutPlacement == "hide") bestsellerAll.filter { !it.soldOut } else bestsellerAll }
    val cart by vm.cart.collectAsStateWithLifecycle()
    val cartLeft by vm.cartLeft.collectAsStateWithLifecycle()
    val sessionLeft by vm.sessionLeft.collectAsStateWithLifecycle()
    val recent by vm.recent.collectAsStateWithLifecycle()
    val pending by vm.pendingCount.collectAsStateWithLifecycle()
    var askPin by remember { mutableStateOf(false) }

    Column(Modifier.fillMaxSize()) {
        val kioskName by vm.kioskName.collectAsStateWithLifecycle()
        TopBar(kioskName, vm.deviceName, pending, vm.lastSyncError, onSettings = { askPin = true })
        state.notice?.let { NoticeBanner(it) }
        Box(Modifier.weight(1f).fillMaxWidth()) {
            val e = employee
            when {
                state.registering -> RegisterScreen(vm, state)
                state.unknownUid != null || state.choosingAccount -> AccountPickerScreen(vm, state)
                state.currentId != null && e != null -> EmployeeScreen(
                    e, products, recent, imageUrl = vm::imageUrl,
                    categories = categories, selectedCategory = selectedCategory, onCategory = vm::selectCategory,
                    recentProducts = recentProducts,
                    bestsellerProducts = bestsellerProducts,
                    achievements = achievements,
                    categoryImageUrl = vm::categoryImageUrl,
                    canSetPin = state.currentCard != null || state.justRegistered || e.employee.hasPin,
                    onBuy = vm::addToCart,
                    onDone = vm::finish,
                    cart = cart, cartLeft = cartLeft, sessionLeft = sessionLeft,
                    onCartMore = vm::addToCart, onCartLess = vm::decreaseInCart, onCartRemove = vm::removeFromCart,
                    onCheckout = { vm.checkout() }, onCartClear = vm::clearCart,
                    onTouch = vm::touch,
                    onPin = { vm.openPinDialog(if (e.employee.hasPin) PinDialog.CHANGE else PinDialog.SET) },
                )
                else -> {
                    val arrow by vm.cardArrow.collectAsStateWithLifecycle()
                    val arrowText by vm.cardArrowText.collectAsStateWithLifecycle()
                    Box(Modifier.fillMaxSize()) {
                        IdleScreen(nfc, productCount = products.size, onChoose = vm::startChoosingAccount, onRegister = vm::startRegistration)
                        CardArrowHint(arrow, arrowText)
                    }
                }
            }
        }
    }

    state.linkTarget?.let { target ->
        LinkPinDialog(target.name, state.linkBusy, state.linkError,
            onDismiss = vm::cancelLinkTarget,
            onOk = { pin -> vm.confirmPin(target, pin) })
    }
    state.pinDialog?.let { mode ->
        AccountPinDialog(mode, state.pinError,
            onDismiss = vm::closePinDialog,
            onYes = { vm.openPinDialog(PinDialog.SET) },
            onSave = vm::savePin)
    }

    if (askPin) {
        PinDialog(
            check = vm::checkPin,
            onDismiss = { askPin = false },
            onOk = { askPin = false; vm.openAdmin() },
        )
    }
    if (state.adminOpen) {
        AdminDialog(vm, state, employee, pending, onExitKiosk)
    }
    if (state.adminWebOpen) {
        AdminWebScreen(adminToken = vm.localAdminToken, onClose = vm::closeAdminWeb)
    }
}

@Composable
private fun TopBar(kioskName: String, deviceName: String, pending: Int, syncError: String?, onSettings: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surface).padding(horizontal = 20.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(kioskName, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (deviceName.isNotBlank()) {
            Text("  ·  $deviceName", style = MaterialTheme.typography.titleMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Spacer(Modifier.weight(1f))
        val (icon, text, tint) = when {
            syncError != null -> Triple(Icons.Filled.CloudOff, "Offline", MaterialTheme.colorScheme.error)
            pending > 0 -> Triple(Icons.Filled.CloudSync, "$pending offen", MaterialTheme.colorScheme.secondary)
            else -> Triple(Icons.Filled.CloudDone, "Abgeglichen", Success)
        }
        Icon(icon, contentDescription = null, tint = tint)
        Text(" $text", color = tint, style = MaterialTheme.typography.bodyMedium)
        IconButton(onClick = onSettings) { Icon(Icons.Filled.Settings, contentDescription = "Admin") }
    }
}

@Composable
private fun NoticeBanner(notice: Notice) {
    val (bg, fg, text) = when (notice) {
        is Notice.Success -> Triple(Success, Color(0xFF0A3532), notice.text)
        is Notice.Error -> Triple(MaterialTheme.colorScheme.error, Color.White, notice.text)
    }
    Text(
        text,
        modifier = Modifier.fillMaxWidth().background(bg).padding(14.dp),
        color = fg,
        fontSize = 22.sp,
        fontWeight = FontWeight.SemiBold,
        textAlign = TextAlign.Center,
    )
}

@Composable
private fun IdleScreen(nfc: NfcState, productCount: Int, onChoose: () -> Unit, onRegister: () -> Unit) {
    val w = LocalCardWord.current
    // Auf Handys im Querformat sind nur gut 300 dp Höhe frei: dann kleiner, und notfalls scrollbar,
    // damit die Knöpfe nie unter dem Bildrand verschwinden.
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val compact = maxHeight < 520.dp
        val narrow = maxWidth < 560.dp
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(if (compact) 16.dp else 32.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Icon(
                Icons.Filled.Contactless,
                contentDescription = null,
                modifier = Modifier.size(if (compact) 56.dp else 160.dp),
                tint = MaterialTheme.colorScheme.primary,
            )
            Spacer(Modifier.height(if (compact) 8.dp else 24.dp))
            Text("${w.term} auflegen", fontSize = if (compact) 28.sp else 48.sp, fontWeight = FontWeight.Bold)
            Spacer(Modifier.height(if (compact) 4.dp else 12.dp))
            val hintSize = if (compact) 16.sp else 20.sp
            when {
                !nfc.available -> Text("Dieses Gerät hat kein NFC.", color = MaterialTheme.colorScheme.error, fontSize = hintSize, textAlign = TextAlign.Center)
                !nfc.enabled -> Text("NFC ist ausgeschaltet – bitte in den Einstellungen einschalten.", color = MaterialTheme.colorScheme.error, fontSize = hintSize, textAlign = TextAlign.Center)
                productCount == 0 -> Text("Noch keine Produkte – Abgleich mit dem Server läuft.", color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = hintSize, textAlign = TextAlign.Center)
                else -> Text("${w.term} an das Tablet halten", color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = hintSize, textAlign = TextAlign.Center)
            }
            Spacer(Modifier.height(if (compact) 12.dp else 40.dp))
            Text("oder", color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = if (compact) 14.sp else 18.sp)
            Spacer(Modifier.height(if (compact) 8.dp else 16.dp))
            val buttonHeight = if (compact) 52.dp else 64.dp
            val labelSize = if (compact) 18.sp else 20.sp
            val choose: @Composable () -> Unit = {
                FilledTonalButton(onClick = onChoose, modifier = Modifier.height(buttonHeight)) {
                    Icon(Icons.Filled.Person, contentDescription = null)
                    Text("  Konto auswählen", fontSize = labelSize)
                }
            }
            val register: @Composable () -> Unit = {
                OutlinedButton(onClick = onRegister, modifier = Modifier.height(buttonHeight)) {
                    Icon(Icons.Filled.PersonAdd, contentDescription = null)
                    Text("  Neu registrieren", fontSize = labelSize)
                }
            }
            if (narrow) {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) { choose(); register() }
            } else {
                Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) { choose(); register() }
            }
        }
    }
}

@Composable
private fun EmployeeScreen(
    e: EmployeeView,
    products: List<Product>,
    recent: List<Transaction>,
    imageUrl: (Product) -> String?,
    categories: List<Category>,
    selectedCategory: Long?,
    onCategory: (Long?) -> Unit,
    recentProducts: List<Product>,
    bestsellerProducts: List<Product>,
    achievements: List<com.kiosk.network.AchievementDto>,
    categoryImageUrl: (Category) -> String?,
    canSetPin: Boolean,
    onBuy: (Product) -> Unit,
    onDone: () -> Unit,
    cart: List<CartLine>,
    cartLeft: Int?,
    sessionLeft: Int?,
    onCartMore: (Product) -> Unit,
    onCartLess: (Product) -> Unit,
    onCartRemove: (Product) -> Unit,
    onCheckout: () -> Unit,
    onCartClear: () -> Unit,
    onTouch: () -> Unit,
    onPin: () -> Unit,
) {
    BoxWithConstraints(Modifier.fillMaxSize()) {
    // Handy im Querformat: kein Platz für "Letzte Buchungen", alles etwas kleiner.
    val compact = maxHeight < 520.dp
    Row(Modifier.fillMaxSize().padding(if (compact) 8.dp else 16.dp), horizontalArrangement = Arrangement.spacedBy(if (compact) 8.dp else 16.dp)) {
        Column(Modifier.width(if (compact) 260.dp else 320.dp).fillMaxHeight(), verticalArrangement = Arrangement.spacedBy(if (compact) 8.dp else 16.dp)) {
            Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.primaryContainer)) {
                Column(Modifier.fillMaxWidth().padding(if (compact) 12.dp else 20.dp)) {
                    Text(e.employee.name, fontSize = if (compact) 20.sp else 28.sp, fontWeight = FontWeight.Bold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    Spacer(Modifier.height(8.dp))
                    Text("Guthaben", color = MaterialTheme.colorScheme.onPrimaryContainer.copy(alpha = 0.7f))
                    Text(
                        formatEuro(e.balanceCents),
                        fontSize = if (compact) 28.sp else 40.sp,
                        fontWeight = FontWeight.Bold,
                        color = if (e.balanceCents < 0) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onPrimaryContainer,
                    )
                    if (canSetPin) {
                        TextButton(onClick = onPin, contentPadding = androidx.compose.foundation.layout.PaddingValues(0.dp)) {
                            Icon(if (e.employee.hasPin) Icons.Filled.Lock else Icons.Filled.LockOpen, contentDescription = null, modifier = Modifier.size(18.dp))
                            Text(if (e.employee.hasPin) "  PIN ändern" else "  Konto mit PIN schützen")
                        }
                    }
                    if (achievements.isNotEmpty()) {
                        Spacer(Modifier.height(if (compact) 4.dp else 8.dp))
                        AchievementRow(achievements, products, imageUrl, compact)
                    }
                }
            }
            if (cart.isNotEmpty()) {
                CartCard(cart, cartLeft, compact, e.balanceCents, onCartMore, onCartLess, onCartRemove, onCheckout, onCartClear, Modifier.weight(1f).fillMaxWidth())
            } else if (compact) Spacer(Modifier.weight(1f)) else Card(Modifier.weight(1f).fillMaxWidth()) {
                Column(Modifier.padding(16.dp)) {
                    Text("Letzte Buchungen", style = MaterialTheme.typography.titleMedium)
                    Spacer(Modifier.height(8.dp))
                    if (recent.isEmpty()) Text("Noch keine an diesem Tablet", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    LazyColumn(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        items(recent, key = { it.id }) { RecentRow(it) }
                    }
                }
            }
            if (cart.isEmpty()) {
                // Zähler bis zur automatischen Abmeldung; jede Bedienung setzt ihn zurück.
                Button(onClick = onDone, modifier = Modifier.fillMaxWidth().height(if (compact) 48.dp else 64.dp)) {
                    Text("Fertig" + (sessionLeft?.let { " ($it s)" } ?: ""), fontSize = if (compact) 18.sp else 22.sp)
                }
            }
        }
        // Kategorien als Leiste über den Produkten (nur wenn es welche gibt); „Sonstiges“ = ohne Kategorie.
        val withoutCategory = products.any { p -> p.categoryId == null || categories.none { it.id == p.categoryId } }
        // „Zuletzt gekauft“ ist vorausgewählt; ohne bisherige Käufe gilt „Alle“.
        val selected = when {
            selectedCategory == RECENT && recentProducts.isEmpty() -> null
            selectedCategory == BESTSELLER && bestsellerProducts.isEmpty() -> null
            else -> selectedCategory
        }
        val shown = when (selected) {
            null -> products
            RECENT -> recentProducts
            BESTSELLER -> bestsellerProducts
            -1L -> products.filter { p -> p.categoryId == null || categories.none { it.id == p.categoryId } }
            else -> products.filter { it.categoryId == selectedCategory }
        }
        Column(Modifier.weight(1f).fillMaxHeight()) {
        if (categories.isNotEmpty() || recentProducts.isNotEmpty() || bestsellerProducts.isNotEmpty()) {
            LazyRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.fillMaxWidth().padding(bottom = if (compact) 6.dp else 12.dp),
            ) {
                if (recentProducts.isNotEmpty()) item {
                    CategoryChip("Zuletzt gekauft", null, selected == RECENT, compact, icon = Icons.Filled.History) { onTouch(); onCategory(RECENT) }
                }
                if (bestsellerProducts.isNotEmpty()) item {
                    CategoryChip("Bestseller", null, selected == BESTSELLER, compact, iconRes = com.kiosk.R.drawable.pokal_bestseller) { onTouch(); onCategory(BESTSELLER) }
                }
                item { CategoryChip("Alle", null, selected == null, compact) { onTouch(); onCategory(null) } }
                items(categories, key = { it.id }) { c ->
                    CategoryChip(c.name, categoryImageUrl(c), selected == c.id, compact) { onTouch(); onCategory(c.id) }
                }
                if (withoutCategory && categories.isNotEmpty()) item { CategoryChip("Sonstiges", null, selected == -1L, compact) { onTouch(); onCategory(-1L) } }
            }
        }
        LazyVerticalGrid(
            columns = GridCells.Adaptive(minSize = if (compact) 140.dp else 180.dp),
            modifier = Modifier.weight(1f).fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            items(shown, key = { it.id }) { p ->
                // Das Konto darf ins Minus gehen; jedes Produkt bleibt wählbar - auch ausverkaufte
                // (ausgegraut): vielleicht liegt doch noch eins da. Der Server vermerkt das an der Buchung.
                val url = imageUrl(p)
                val dim = if (p.soldOut) 0.4f else 1f
                Card(
                    onClick = { onTouch(); onBuy(p) },
                    modifier = Modifier.height(
                        when {
                            url == null -> if (compact) 100.dp else 140.dp
                            compact -> 170.dp
                            else -> 230.dp
                        },
                    ),
                    shape = RoundedCornerShape(16.dp),
                ) {
                    Column(
                        Modifier.fillMaxSize().padding(if (url != null) 10.dp else 16.dp),
                        verticalArrangement = Arrangement.Center,
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        if (url != null) {
                            // Bild aus dem Plattenspeicher, auch offline; fehlt es, bleibt die Fläche leer.
                            AsyncImage(
                                model = url,
                                contentDescription = null,
                                contentScale = ContentScale.Fit,
                                modifier = Modifier.weight(1f).fillMaxWidth().clip(RoundedCornerShape(12.dp)).alpha(dim),
                            )
                            Spacer(Modifier.height(6.dp))
                        }
                        Text(p.name, fontSize = 22.sp, fontWeight = FontWeight.Medium, textAlign = TextAlign.Center, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.alpha(dim))
                        Spacer(Modifier.height(8.dp))
                        Text(formatEuro(p.priceCents), fontSize = 24.sp, fontWeight = FontWeight.Bold, color = MaterialTheme.colorScheme.primary, modifier = Modifier.alpha(dim))
                        if (p.soldOut) {
                            Text("Ausverkauft", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = Color(0xFFE53935))
                        }
                    }
                }
            }
        }
        }
    }
}
}

/** Warenkorb links unter dem Konto: Zeilen mit −/+/×, Summe, „Kaufen“ mit Countdown. */
@Composable
private fun CartCard(
    cart: List<CartLine>, left: Int?, compact: Boolean, balanceCents: Long,
    onMore: (Product) -> Unit, onLess: (Product) -> Unit, onRemove: (Product) -> Unit,
    onCheckout: () -> Unit, onClear: () -> Unit, modifier: Modifier,
) {
    val total = cart.sumOf { it.product.priceCents * it.quantity }
    Card(modifier, colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant)) {
        Column(Modifier.fillMaxSize().padding(if (compact) 8.dp else 12.dp)) {
            Text("Warenkorb", style = MaterialTheme.typography.titleMedium)
            LazyColumn(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                items(cart, key = { it.product.id }) { line ->
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(line.product.name, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        IconButton(onClick = { onLess(line.product) }, modifier = Modifier.size(36.dp)) { Text("−", fontSize = 22.sp) }
                        Text("${line.quantity}", fontWeight = FontWeight.Bold)
                        IconButton(onClick = { onMore(line.product) }, modifier = Modifier.size(36.dp)) { Text("+", fontSize = 22.sp) }
                        IconButton(onClick = { onRemove(line.product) }, modifier = Modifier.size(36.dp)) {
                            Icon(Icons.Filled.Close, contentDescription = "entfernen", tint = MaterialTheme.colorScheme.error)
                        }
                    }
                }
            }
            // Summe über dem Knopf; im Knopf nur „Kaufen“ und der Countdown (mit Betrag war dafür kein Platz).
            Row(verticalAlignment = Alignment.Bottom) {
                Text("Summe", Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                Text(formatEuro(total), fontSize = if (compact) 18.sp else 22.sp, fontWeight = FontWeight.Bold)
            }
            Text(
                "Danach: ${formatEuro(balanceCents - total)}",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.height(4.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                OutlinedButton(onClick = onClear) { Text("Leeren") }
                Button(
                    onClick = onCheckout,
                    modifier = Modifier.weight(1f).height(if (compact) 48.dp else 60.dp),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 2.dp),
                ) {
                    Text(
                        "Kaufen" + (left?.let { " ($it s)" } ?: ""),
                        fontSize = if (compact) 16.sp else 20.sp, fontWeight = FontWeight.Bold, maxLines = 1,
                    )
                }
            }
        }
    }
}

/** Kategorie-Knopf in der Leiste über den Produkten: Symbol (falls vorhanden) und Name. */
@Composable
private fun CategoryChip(
    name: String, image: String?, selected: Boolean, compact: Boolean,
    icon: androidx.compose.ui.graphics.vector.ImageVector? = null,
    iconRes: Int? = null, // farbiges Bild statt Symbol (Pokal für Bestseller)
    onClick: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(50),
        color = if (selected) colors.primary else colors.surfaceVariant,
        contentColor = if (selected) colors.onPrimary else colors.onSurface,
    ) {
        Row(
            // Feste Höhe: Chips mit Kategoriebild sind sonst höher als reine Text-Chips.
            Modifier.height(if (compact) 40.dp else 52.dp)
                .padding(start = if (image != null) 6.dp else if (icon != null || iconRes != null) 12.dp else 16.dp, end = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (icon != null) {
                Icon(icon, contentDescription = null, modifier = Modifier.size(if (compact) 20.dp else 24.dp))
                Spacer(Modifier.width(6.dp))
            }
            if (iconRes != null) {
                androidx.compose.foundation.Image(
                    androidx.compose.ui.res.painterResource(iconRes), contentDescription = null,
                    modifier = Modifier.size(if (compact) 22.dp else 28.dp),
                )
                Spacer(Modifier.width(6.dp))
            }
            if (image != null) {
                AsyncImage(
                    model = image,
                    contentDescription = null,
                    contentScale = ContentScale.Fit,
                    modifier = Modifier.size(if (compact) 28.dp else 40.dp).clip(RoundedCornerShape(10.dp)),
                )
                Spacer(Modifier.width(8.dp))
            }
            Text(name, fontSize = if (compact) 15.sp else 18.sp, fontWeight = FontWeight.Medium, maxLines = 1)
        }
    }
}

@Composable
private fun RecentRow(tx: Transaction) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(tx.label, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(
                DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(tx.timestamp)) + when (tx.status) {
                    TxStatus.PENDING -> " · wartet auf Abgleich"
                    TxStatus.REJECTED -> " · abgelehnt: ${tx.error ?: ""}"
                    TxStatus.SYNCED -> ""
                },
                style = MaterialTheme.typography.bodySmall,
                color = if (tx.status == TxStatus.REJECTED) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Text(
            formatEuro(-tx.amountCents),
            fontWeight = FontWeight.SemiBold,
            color = if (tx.amountCents < 0) Success else MaterialTheme.colorScheme.onSurface,
        )
    }
}

// ===== Konto wählen (unbekannte Karte oder ohne Karte) =====

@Composable
private fun AccountPickerScreen(vm: MainViewModel, state: UiState) {
    val w = LocalCardWord.current
    val employees by vm.allEmployees.collectAsStateWithLifecycle()
    var query by remember(state.unknownUid) { mutableStateOf("") }
    val shown = employees.filter { it.name.contains(query.trim(), ignoreCase = true) }

    BoxWithConstraints(Modifier.fillMaxSize()) {
    // Handy im Querformat: kleiner Kopf, damit für die Liste Platz bleibt.
    val compact = maxHeight < 520.dp
    val titleSize = if (compact) 20.sp else 30.sp
    val textSize = if (compact) 14.sp else 18.sp
    Column(Modifier.fillMaxSize().padding(if (compact) 8.dp else 24.dp), verticalArrangement = Arrangement.spacedBy(if (compact) 6.dp else 12.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                if (state.unknownUid != null) {
                    Text("${w.diesAcc} ${w.term} kennt das System noch nicht", fontSize = titleSize, fontWeight = FontWeight.Bold)
                    Text(
                        if (compact) "Wähle dein Konto, um ${w.acc} ${w.term} damit zu verbinden."
                        else "Wähle dein Konto, um ${w.acc} ${w.term} damit zu verbinden. Danach reicht ${w.nom} ${w.term} zum Bezahlen. " +
                            "Noch kein Konto? Dann registriere dich.",
                        fontSize = textSize, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                } else {
                    Text("Wähle dein Konto", fontSize = titleSize, fontWeight = FontWeight.Bold)
                    Text(
                        "Konten mit Schloss fragen nach der PIN.",
                        fontSize = textSize, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            OutlinedButton(onClick = vm::startRegistration) { Text("Neu registrieren") }
            Spacer(Modifier.width(8.dp))
            OutlinedButton(onClick = vm::done) { Text("Abbrechen") }
        }
        OutlinedTextField(
            value = query,
            onValueChange = { query = it; vm.touch() },
            label = { Text("Name suchen") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth().widthIn(max = 520.dp),
        )
        state.linkError?.takeIf { state.linkTarget == null }?.let {
            Text(it, color = MaterialTheme.colorScheme.error, fontSize = 18.sp)
        }
        if (state.linkBusy && state.linkTarget == null) CircularProgressIndicator()
        if (employees.isEmpty()) {
            Text("Noch keine Konten vorhanden – über „Neu registrieren“ ein Konto anlegen.", color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        LazyVerticalGrid(
            columns = GridCells.Adaptive(minSize = if (compact) 180.dp else 220.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier.weight(1f),
        ) {
            items(shown, key = { it.id }) { emp ->
                Card(onClick = { vm.chooseAccount(emp) }, enabled = !state.linkBusy, modifier = Modifier.height(if (compact) 56.dp else 72.dp)) {
                    Row(Modifier.fillMaxSize().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(emp.name, fontSize = 20.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                        if (emp.hasPin) Icon(Icons.Filled.Lock, contentDescription = "mit PIN geschützt", tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
        }
    }
}
}

@Composable
private fun RegisterScreen(vm: MainViewModel, state: UiState) {
    val w = LocalCardWord.current
    var first by remember { mutableStateOf("") }
    var last by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.TopCenter) {
        Card(Modifier.widthIn(max = 640.dp).fillMaxWidth()) {
            Column(Modifier.padding(24.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("Neu registrieren", style = MaterialTheme.typography.headlineMedium)
                Text(
                    if (state.unknownUid != null) "${w.aufgelegt} ${w.term} wird mit deinem neuen Konto verbunden."
                    else "Danach kannst du dein Konto auswählen oder ${w.einAcc} ${w.term} damit verbinden.",
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    OutlinedTextField(
                        value = first, onValueChange = { first = it; vm.touch() }, label = { Text("Vorname") }, singleLine = true,
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Words), modifier = Modifier.weight(1f),
                    )
                    OutlinedTextField(
                        value = last, onValueChange = { last = it; vm.touch() }, label = { Text("Nachname") }, singleLine = true,
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Words), modifier = Modifier.weight(1f),
                    )
                }
                OutlinedTextField(
                    value = email, onValueChange = { email = it; vm.touch() }, label = { Text("E-Mail-Adresse") }, singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email), modifier = Modifier.fillMaxWidth(),
                )
                state.linkError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Button(onClick = { vm.register(first, last, email) }, enabled = !state.linkBusy) { Text("Registrieren") }
                    TextButton(onClick = vm::cancelRegistration) { Text("Zurück") }
                    if (state.linkBusy) CircularProgressIndicator(Modifier.size(24.dp))
                }
            }
        }
    }
}

@Composable
private fun LinkPinDialog(name: String, busy: Boolean, error: String?, onDismiss: () -> Unit, onOk: (String) -> Unit) {
    var pin by remember { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("PIN für $name") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Dieses Konto ist mit einer PIN geschützt.")
                PinField(pin, "PIN", Modifier.fillMaxWidth()) { pin = it }
                error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = { Button(onClick = { onOk(pin); pin = "" }, enabled = !busy && pin.length >= 4) { Text("Weiter") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Abbrechen") } },
    )
}

@Composable
private fun AccountPinDialog(
    mode: PinDialog,
    error: String?,
    onDismiss: () -> Unit,
    onYes: () -> Unit,
    onSave: (pin: String, repeat: String, current: String?) -> Unit,
) {
    val w = LocalCardWord.current
    if (mode == PinDialog.OFFER) {
        AlertDialog(
            onDismissRequest = onDismiss,
            title = { Text("Konto mit PIN schützen?") },
            text = {
                Text("Mit PIN kann niemand ohne ${w.deinAcc} ${w.term} auf dein Konto einkaufen oder ${w.fremdAcc} ${w.term} " +
                    "damit verbinden. Mit ${w.deinDat} ${w.term} bezahlst du weiter ohne PIN.")
            },
            confirmButton = { Button(onClick = onYes) { Text("PIN festlegen") } },
            dismissButton = { TextButton(onClick = onDismiss) { Text("Nein, danke") } },
        )
        return
    }
    var current by remember { mutableStateOf("") }
    var pin by remember { mutableStateOf("") }
    var repeat by remember { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(if (mode == PinDialog.CHANGE) "PIN ändern" else "PIN festlegen") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (mode == PinDialog.CHANGE) PinField(current, "Bisherige PIN", Modifier.fillMaxWidth()) { current = it }
                PinField(pin, "Neue PIN (4–8 Ziffern)", Modifier.fillMaxWidth()) { pin = it }
                PinField(repeat, "Neue PIN wiederholen", Modifier.fillMaxWidth()) { repeat = it }
                error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = {
            Button(onClick = { onSave(pin, repeat, current.takeIf { mode == PinDialog.CHANGE }) }) { Text("Speichern") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Abbrechen") } },
    )
}

// ===== Admin =====

@Composable
private fun PinDialog(check: (String) -> Boolean, onDismiss: () -> Unit, onOk: () -> Unit) {
    var pin by remember { mutableStateOf("") }
    var wrong by remember { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Admin-PIN") },
        text = {
            Column {
                PinField(pin, "PIN", Modifier.fillMaxWidth()) { pin = it; wrong = false }
                if (wrong) Text("Falsche PIN", color = MaterialTheme.colorScheme.error)
            }
        },
        confirmButton = { Button(onClick = { if (check(pin)) onOk() else { wrong = true; pin = "" } }) { Text("OK") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Abbrechen") } },
    )
}

@Composable
private fun AdminDialog(vm: MainViewModel, state: UiState, employee: EmployeeView?, pending: Int, onExitKiosk: () -> Unit) {
    val w = LocalCardWord.current
    val employeeCount by vm.employeeCount.collectAsStateWithLifecycle()
    var topupText by remember { mutableStateOf("") }
    val fmt = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT)
    AlertDialog(
        onDismissRequest = vm::closeAdmin,
        title = { Text("Admin") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("Tablet: ${vm.deviceName}")
                Text("Letzter Abgleich: " + if (vm.lastSyncAt > 0) fmt.format(Date(vm.lastSyncAt)) else "noch nie")
                vm.lastSyncError?.let { Text("Fehler: $it", color = MaterialTheme.colorScheme.error) }
                Text("Noch nicht abgeglichen: $pending · Kunden: $employeeCount")
                Row(verticalAlignment = Alignment.CenterVertically) {
                    FilledTonalButton(onClick = vm::syncNowAndReport, enabled = !state.syncing) { Text("Jetzt abgleichen") }
                    if (state.syncing) CircularProgressIndicator(Modifier.padding(start = 12.dp).size(24.dp))
                }
                HorizontalDivider()
                if (employee == null) {
                    Text("Zum Aufladen erst das Konto öffnen (${w.term} oder „Konto auswählen“), dann das Menü öffnen.")
                } else {
                    Text("Guthaben aufladen für ${employee.employee.name} (jetzt ${formatEuro(employee.balanceCents)})")
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        listOf(500L, 1000L, 2000L, 5000L).forEach { c ->
                            OutlinedButton(onClick = { vm.topup(c); vm.closeAdmin() }) { Text(formatEuro(c)) }
                        }
                    }
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(
                            value = topupText,
                            onValueChange = { topupText = it },
                            label = { Text("Betrag in €") },
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
                            modifier = Modifier.width(160.dp),
                        )
                        val cents = parseEuro(topupText)
                        Button(onClick = { cents?.let { vm.topup(it); vm.closeAdmin() } }, enabled = cents != null && cents > 0) {
                            Text("Aufladen")
                        }
                    }
                }
                HorizontalDivider()
                if (vm.standalone) {
                    HorizontalDivider()
                    Button(onClick = vm::openAdminWeb) { Text("Verwaltung öffnen") }
                }
                HorizontalDivider()
                IdleSection(vm)
                HorizontalDivider()
                var showNfc by remember { mutableStateOf(false) }
                TextButton(onClick = { showNfc = !showNfc }) { Text(if (showNfc) "Kartenleser-Protokoll ausblenden" else "Kartenleser-Protokoll") }
                if (showNfc) {
                    Text("Neueste zuerst. Karte auflegen, dann hier nachsehen.", style = MaterialTheme.typography.bodySmall)
                    if (com.kiosk.nfc.NfcLog.events.isEmpty()) Text("Noch nichts", style = MaterialTheme.typography.bodySmall)
                    com.kiosk.nfc.NfcLog.events.forEach { Text(it, style = MaterialTheme.typography.bodySmall, fontFamily = androidx.compose.ui.text.font.FontFamily.Monospace) }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = vm::editSetup) { Text("Einrichtung ändern") }
                    OutlinedButton(onClick = onExitKiosk) { Text("Kiosk beenden") }
                }
            }
        },
        confirmButton = { TextButton(onClick = vm::closeAdmin) { Text("Schließen") } },
        dismissButton = {
            Text("App ${com.kiosk.BuildConfig.VERSION_NAME}", style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(top = 14.dp))
        },
    )
}


/**
 * Pfeil an den Bildschirmrand, hinter dem die NFC-Antenne sitzt. Nur der Pfeil (JJOSHTECHs gelber Pfeil,
 * res/drawable-nodpi/pfeil_karte.png, zeigt nach rechts und wird je Richtung gedreht) bewegt sich sanft nach
 * außen; die Schrift steht still. "none" zeigt nichts.
 */
@Composable
private fun BoxScope.CardArrowHint(direction: String, text: String) {
    if (direction !in setOf("left", "right", "top", "bottom")) return
    val w = LocalCardWord.current
    val shift by androidx.compose.animation.core.rememberInfiniteTransition(label = "pfeil").animateFloat(
        initialValue = 0f, targetValue = 1f,
        animationSpec = androidx.compose.animation.core.infiniteRepeatable(
            androidx.compose.animation.core.tween(900), androidx.compose.animation.core.RepeatMode.Reverse,
        ),
        label = "pfeil",
    )
    val weite = (shift * 14).dp
    val (ausrichtung, drehung, versatz) = when (direction) {
        "left" -> Triple(Alignment.CenterStart, 180f, Modifier.offset(x = -weite))
        "right" -> Triple(Alignment.CenterEnd, 0f, Modifier.offset(x = weite))
        "top" -> Triple(Alignment.TopCenter, -90f, Modifier.offset(y = -weite))
        else -> Triple(Alignment.BottomCenter, 90f, Modifier.offset(y = weite))
    }
    val waagerecht = direction == "left" || direction == "right"
    val pfeil: @Composable () -> Unit = {
        androidx.compose.foundation.Image(
            androidx.compose.ui.res.painterResource(com.kiosk.R.drawable.pfeil_karte),
            contentDescription = text.ifBlank { "${w.term} hier auflegen" }.replace('\n', ' '),
            modifier = Modifier.then(versatz).size(80.dp).rotate(drehung),
        )
    }
    val schrift: @Composable () -> Unit = {
        Text(text.ifBlank { "${w.term}\nhier" }, color = MaterialTheme.colorScheme.secondary, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center, fontSize = 18.sp)
    }
    Box(Modifier.align(ausrichtung).padding(12.dp)) {
        if (waagerecht) {
            Column(horizontalAlignment = Alignment.CenterHorizontally) { pfeil(); schrift() }
        } else {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) { pfeil(); schrift() }
        }
    }
}

/** Ruhemodus im Admin-Menü: aus, abdunkeln (mit Helligkeit und Kamera) oder sperren, nach … Sekunden. */
@Composable
private fun IdleSection(vm: MainViewModel) {
    val s by vm.idle.collectAsStateWithLifecycle()
    val activity = LocalContext.current as android.app.Activity
    var lockOk by remember { mutableStateOf(IdleController.lockAllowed(activity)) }
    var cameraOk by remember { mutableStateOf(IdleController.cameraAllowed(activity)) }
    val askCamera = androidx.activity.compose.rememberLauncherForActivityResult(
        androidx.activity.result.contract.ActivityResultContracts.RequestPermission(),
    ) { ok -> cameraOk = ok; vm.setIdle(vm.idle.value.copy(motionWake = ok)) }
    val askAdmin = androidx.activity.compose.rememberLauncherForActivityResult(
        androidx.activity.result.contract.ActivityResultContracts.StartActivityForResult(),
    ) { lockOk = IdleController.lockAllowed(activity) }

    Text("Ruhemodus am Anmeldebildschirm", style = MaterialTheme.typography.titleSmall)
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        listOf(IdleSettings.OFF to "Aus", IdleSettings.DIM to "Abdunkeln", IdleSettings.LOCK to "Sperren").forEach { (mode, label) ->
            FilterChip(selected = s.mode == mode, onClick = { vm.setIdle(s.copy(mode = mode)) }, label = { Text(label) })
        }
    }
    if (s.mode != IdleSettings.OFF) {
        Text("Nach ${s.seconds} s ohne Bedienung")
        androidx.compose.material3.Slider(
            value = s.seconds.toFloat(), onValueChange = { vm.setIdle(s.copy(seconds = (it / 5).roundToInt() * 5)) },
            valueRange = 10f..300f,
        )
    }
    if (s.mode == IdleSettings.DIM) {
        Text("Helligkeit abgedunkelt: ${s.dimPercent} %")
        androidx.compose.material3.Slider(
            value = s.dimPercent.toFloat(), onValueChange = { vm.setIdle(s.copy(dimPercent = it.roundToInt())) },
            valueRange = 0f..80f,
        )
        Row(verticalAlignment = Alignment.CenterVertically) {
            androidx.compose.material3.Switch(checked = s.motionWake && cameraOk, onCheckedChange = { on ->
                if (on && !cameraOk) askCamera.launch(android.Manifest.permission.CAMERA) else vm.setIdle(s.copy(motionWake = on))
            })
            Spacer(Modifier.width(8.dp))
            Text("Bei Bewegung vor dem Tablet aufhellen (Frontkamera)")
        }
        if (s.motionWake && cameraOk) Text(
            "Die Kamera läuft nur, solange abgedunkelt ist. Bilder werden nicht gespeichert, nur grob auf Veränderung verglichen.",
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
    if (s.mode == IdleSettings.LOCK) {
        Text(
            "Schaltet den Bildschirm aus. Aufwecken mit der Ein-Taste; Karten liest das Tablet erst nach dem Entsperren.",
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (!lockOk) {
            Text("Dazu muss die App das Tablet sperren dürfen (Geräteadministrator). Bis dahin wird nur abgedunkelt.",
                color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
            OutlinedButton(onClick = {
                askAdmin.launch(
                    android.content.Intent(android.app.admin.DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
                        .putExtra(android.app.admin.DevicePolicyManager.EXTRA_DEVICE_ADMIN, IdleController.admin(activity))
                        .putExtra(android.app.admin.DevicePolicyManager.EXTRA_ADD_EXPLANATION, "Damit der Kiosk das Tablet nach einer Weile ohne Bedienung sperren kann."),
                )
            }) { Text("Sperren erlauben") }
        }
    }
}

/** Symbol je Erfolg; Spitzenreiter bekommen die Krone auf das Produktbild. */
internal fun achievementEmoji(kind: String): String = when (kind) {
    "top_product" -> "\uD83D\uDC51" // Krone
    "loyal" -> "\u2764\uFE0F"
    "streak_day", "streak_week", "streak_month", "streak_year" -> "\uD83D\uDD25"
    "welcome_back" -> "\uD83D\uDC4B"
    "rich_month" -> "\uD83D\uDC8E"
    "explorer" -> "\uD83E\uDDED"
    "early_bird" -> "\uD83C\uDF05"
    "milestone" -> "\uD83C\uDF89"
    else -> "\uD83C\uDFC6"
}

/** Erfolge des Kunden als waagerecht scrollbare Abzeichen; kompakt nur eine Zeile Titel. */
@Composable
private fun AchievementRow(items: List<com.kiosk.network.AchievementDto>, products: List<Product>, imageUrl: (Product) -> String?, compact: Boolean) {
    // Nur die Symbole; Antippen zeigt darunter, was es für ein Erfolg ist (nochmal antippen blendet aus).
    var shown by remember(items) { mutableStateOf<String?>(null) }
    Column {
        androidx.compose.foundation.lazy.LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            items(items, key = { it.key }) { a ->
                val product = a.productId?.let { id -> products.find { it.id == id } }
                val url = product?.let(imageUrl)
                Surface(
                    onClick = { shown = if (shown == a.key) null else a.key },
                    shape = RoundedCornerShape(12.dp),
                    color = if (shown == a.key) MaterialTheme.colorScheme.surface.copy(alpha = 0.7f) else MaterialTheme.colorScheme.surface.copy(alpha = 0.35f),
                ) {
                    Box(Modifier.padding(if (compact) 6.dp else 8.dp).size(if (compact) 28.dp else 36.dp), contentAlignment = Alignment.Center) {
                        if (a.kind == "top_product" && url != null) {
                            AsyncImage(model = url, contentDescription = a.title, modifier = Modifier.fillMaxSize().clip(RoundedCornerShape(6.dp)))
                            Text("\uD83D\uDC51", fontSize = if (compact) 11.sp else 14.sp, modifier = Modifier.align(Alignment.TopEnd).offset(x = 6.dp, y = (-8).dp))
                        } else {
                            Text(achievementEmoji(a.kind), fontSize = if (compact) 18.sp else 24.sp)
                        }
                    }
                }
            }
        }
        items.find { it.key == shown }?.let { a ->
            Spacer(Modifier.height(4.dp))
            Text(a.title, fontSize = if (compact) 13.sp else 15.sp, fontWeight = FontWeight.SemiBold)
            if (a.detail.isNotBlank()) {
                Text(a.detail, fontSize = if (compact) 12.sp else 13.sp, color = MaterialTheme.colorScheme.onPrimaryContainer.copy(alpha = 0.8f))
            }
        }
    }
}

/** Ausverkaufte Produkte je Einstellung: zuerst, zuletzt (Reihenfolge sonst stabil) oder ausgeblendet. */
internal fun arrangeSoldOut(products: List<Product>, placement: String): List<Product> = when (placement) {
    "hide" -> products.filter { !it.soldOut }
    "start" -> products.filter { it.soldOut } + products.filter { !it.soldOut }
    "end" -> products.filter { !it.soldOut } + products.filter { it.soldOut }
    else -> products
}
