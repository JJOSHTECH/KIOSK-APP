package com.kiosk.ui

import android.app.AlarmManager
import android.app.Application
import android.app.PendingIntent
import android.content.Intent
import android.net.Uri
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.kiosk.server.LocalServer
import com.kiosk.server.Restore
import com.kiosk.data.BookingResult
import com.kiosk.data.EmailTakenException
import com.kiosk.data.Employee
import com.kiosk.data.EmployeeView
import com.kiosk.data.PinCheck
import com.kiosk.data.PinHash
import com.kiosk.data.Product
import com.kiosk.data.Category
import com.kiosk.data.Transaction
import com.kiosk.kiosk
import com.kiosk.network.ApiException
import com.kiosk.network.HttpKioskApi
import com.kiosk.network.LoginRequest
import com.kiosk.sync.SyncScheduler
import coil.imageLoader
import coil.request.ImageRequest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlin.coroutines.cancellation.CancellationException

sealed interface Notice {
    data class Success(val text: String) : Notice
    data class Error(val text: String) : Notice
}

data class SetupForm(
    val serverUrl: String = "",
    val deviceKey: String = "",
    val pin: String = "",
    val pinRepeat: String = "",
    /** Betriebsmodus Standalone: Server im Tablet statt Serveradresse und Schlüssel (nur Bauvariante mit Server). */
    val standalone: Boolean = false,
    /** Standalone: aus dieser Sicherungsdatei (.kbak) wiederherstellen, statt leer zu beginnen. */
    val restoreUri: String? = null,
    val restoreName: String? = null,
    val restorePassword: String = "",
    val busy: Boolean = false,
    val error: String? = null,
)

/** Welcher PIN-Dialog gerade offen ist. */
enum class PinDialog { OFFER, SET, CHANGE }

data class UiState(
    val configured: Boolean,
    val editingSetup: Boolean = false,
    val currentId: Long? = null,
    /** Karte, mit der die aktuelle Sitzung begann (belegt beim PIN-Setzen den Besitz). */
    val currentCard: String? = null,
    /** Unbekannte Karte: Auswahl "Wer bist du?" ist offen. */
    val unknownUid: String? = null,
    /** Konto ohne Karte auswählen ist offen. */
    val choosingAccount: Boolean = false,
    /** Registrierung ist offen (mit oder ohne unbekannte Karte). */
    val registering: Boolean = false,
    /** Gerade registriert: erste PIN geht auch ohne Karte. */
    val justRegistered: Boolean = false,
    /** Konto mit PIN gewählt, PIN-Eingabe (Karte verbinden oder anmelden) offen. */
    val linkTarget: Employee? = null,
    val linkBusy: Boolean = false,
    val linkError: String? = null,
    val pinDialog: PinDialog? = null,
    val pinError: String? = null,
    val notice: Notice? = null,
    val adminOpen: Boolean = false,
    /** Verwaltung als Webansicht (nur Standalone). */
    val adminWebOpen: Boolean = false,
    val syncing: Boolean = false,
)

@OptIn(ExperimentalCoroutinesApi::class)
class MainViewModel(app: Application) : AndroidViewModel(app) {
    private val kiosk = app.kiosk
    private val settings = kiosk.settings
    private val repo = kiosk.repository

    private val _state = MutableStateFlow(UiState(configured = settings.isConfigured))
    val state: StateFlow<UiState> = _state.asStateFlow()

    private val _setup = MutableStateFlow(SetupForm(serverUrl = settings.serverUrl))
    val setup: StateFlow<SetupForm> = _setup.asStateFlow()

    val products: StateFlow<List<Product>> =
        repo.allProducts.stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())
    val categories: StateFlow<List<Category>> =
        repo.allCategories.stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())
    /**
     * Kurzwahl: zuletzt gekaufte Produkte des angemeldeten Kunden, neuestes zuerst. Erst die Käufe an diesem
     * Tablet (auch noch nicht abgeglichene), dann die Liste vom Server (alle Wege). Höchstens 8.
     */
    val recentProducts: StateFlow<List<Product>> by lazy {
        kotlinx.coroutines.flow.combine(employee, recent, products) { e, local, all ->
            if (e == null) return@combine emptyList()
            val ids = (local.filter { it.amountCents >= 0 }.sortedByDescending { it.timestamp }.mapNotNull { it.productId } +
                e.employee.recentProductIds).distinct()
            ids.mapNotNull { id -> all.find { it.id == id } }.take(8)
        }.stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())
    }

    /** Erfolge des angemeldeten Kunden, vom Server; offline der letzte Stand. */
    val achievements: StateFlow<List<com.kiosk.network.AchievementDto>> by lazy {
        kotlinx.coroutines.flow.combine(employee, repo.achievements) { e, all ->
            if (e == null) emptyList() else all[e.employee.id.toString()].orEmpty()
        }.stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())
    }

    /** Bestseller: meistverkauft der letzten 30 Tage über alle Kunden, vom Server; offline der letzte Stand. */
    val bestsellerProducts: StateFlow<List<Product>> by lazy {
        kotlinx.coroutines.flow.combine(repo.bestsellerIds, products) { ids, all ->
            ids.mapNotNull { id -> all.find { it.id == id } }.take(8)
        }.stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())
    }

    /** Gewählte Kategorie am Tablet: null = alle, -1 = ohne Kategorie, -2 = zuletzt gekauft, -3 = Bestseller. */
    private val _category = MutableStateFlow<Long?>(null)
    val selectedCategory: StateFlow<Long?> = _category.asStateFlow()
    fun selectCategory(id: Long?) { _category.value = id; touch() }
    fun categoryImageUrl(category: Category): String? = HttpKioskApi.absoluteUrl(settings.serverUrl, category.imageUrl)
    val pendingCount: StateFlow<Int> = repo.pendingCount.stateIn(viewModelScope, SharingStarted.Eagerly, 0)
    val employeeCount: StateFlow<Int> = repo.employeeCount.stateIn(viewModelScope, SharingStarted.Eagerly, 0)

    val allEmployees: StateFlow<List<Employee>> =
        repo.allEmployees.stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())

    private val currentId = MutableStateFlow<Long?>(null)
    val employee: StateFlow<EmployeeView?> = currentId
        .flatMapLatest { id -> if (id == null) flowOf(null) else repo.observeEmployee(id) }
        .stateIn(viewModelScope, SharingStarted.Eagerly, null)
    val recent: StateFlow<List<Transaction>> = currentId
        .flatMapLatest { id -> if (id == null) flowOf(emptyList()) else repo.recentTransactions(id) }
        .stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())

    /** Volle Adresse des Produktbilds (null = keins). */
    fun imageUrl(product: Product): String? = HttpKioskApi.absoluteUrl(settings.serverUrl, product.imageUrl)

    val deviceName get() = settings.deviceName
    /** Wie das Tablet die Karte nennt (Admin-Oberfläche → Einstellungen → Tablets). */
    val cardWord = repo.cardWord
    val kioskName = repo.kioskName
    val cardArrow = repo.cardArrow
    val cardArrowText = repo.cardArrowText

    private val _idle = MutableStateFlow(settings.idleSettings)
    /** Ruhemodus am Anmeldebildschirm (Admin-Menü). */
    val idle: StateFlow<com.kiosk.settings.IdleSettings> = _idle.asStateFlow()
    fun setIdle(s: com.kiosk.settings.IdleSettings) { settings.idleSettings = s; _idle.value = s }

    /** Anmeldebildschirm ohne offenes Konto, Dialog oder Verwaltung: nur hier greift der Ruhemodus. */
    val onIdleScreen: Boolean get() = _state.value.let {
        it.configured && !it.editingSetup && it.currentId == null && it.unknownUid == null && !it.choosingAccount &&
            !it.registering && it.linkTarget == null && it.pinDialog == null && !it.adminOpen && !it.adminWebOpen
    }
    val soldOutPlacement = repo.soldOutPlacement
    val lastSyncAt get() = settings.lastSyncAt
    val lastSyncError get() = settings.lastSyncError

    private var idleJob: Job? = null
    private var noticeJob: Job? = null

    init {
        // Produktbilder gleich nach dem Abgleich vorladen, damit sie auch offline da sind,
        // selbst wenn das Produkt noch nie angezeigt wurde. Schon gespeicherte lädt Coil nicht erneut.
        viewModelScope.launch {
            val loaded = mutableSetOf<String>()
            kotlinx.coroutines.flow.combine(products, categories) { p, c -> p.mapNotNull { imageUrl(it) } + c.mapNotNull { categoryImageUrl(it) } }.collect { urls ->
                for (url in urls) {
                    if (loaded.add(url)) getApplication<Application>().imageLoader.enqueue(
                        ImageRequest.Builder(getApplication()).data(url).build()
                    )
                }
            }
        }
        // Ein am Tablet angelegtes Konto hat beim Abgleich seine Server-ID bekommen: Sitzung mitnehmen.
        viewModelScope.launch {
            repo.idChanges.collect { change ->
                if (currentId.value == change.from) {
                    currentId.value = change.to
                    _state.update { it.copy(currentId = change.to) }
                }
            }
        }
        // Nach Neustart wegen Wiederherstellung: Ergebnis melden, sobald der Server im Tablet läuft
        if (settings.restorePending && standalone) viewModelScope.launch { if (LocalServer.waitReady(180_000)) reportRestore() }
        // Stammdaten frisch halten, solange die App läuft (WorkManager kann nur alle 15 Minuten).
        viewModelScope.launch {
            while (true) {
                if (settings.isConfigured) SyncScheduler.syncNow(getApplication())
                delay(SYNC_INTERVAL_MS)
            }
        }
    }

    // ===== Karte =====
    fun onCardRead(uid: String) {
        if (!_state.value.configured || _state.value.editingSetup) return
        if (_state.value.linkBusy) return
        viewModelScope.launch {
            val employee = repo.findByCard(uid)
            if (employee == null) {
                currentId.value = null
                _state.update {
                    it.copy(
                        currentId = null, currentCard = null, unknownUid = uid, choosingAccount = false, registering = false,
                        linkTarget = null, linkError = null, pinDialog = null,
                    )
                }
                // Vielleicht ist das Konto gerade erst angelegt oder die Karte woanders verbunden worden.
                SyncScheduler.syncNow(getApplication())
            } else {
                openSession(employee.id, uid)
            }
            touch()
        }
    }

    private fun openSession(employeeId: Long, cardUid: String?, justRegistered: Boolean = false) {
        currentId.value = employeeId
        // Kurzwahl vorauswählen; hat der Kunde noch nichts gekauft, zeigt die Oberfläche „Alle“.
        _category.value = RECENT
        _state.update {
            it.copy(
                currentId = employeeId, currentCard = cardUid, justRegistered = justRegistered,
                unknownUid = null, choosingAccount = false, registering = false,
                linkTarget = null, linkError = null, pinDialog = null,
            )
        }
    }

    // ===== Konto wählen: mit unbekannter Karte verbinden oder direkt anmelden =====
    fun startChoosingAccount() {
        _state.update { it.copy(choosingAccount = true, linkError = null) }
        touch()
    }

    fun chooseAccount(employee: Employee) {
        touch()
        when {
            employee.hasPin -> _state.update { it.copy(linkTarget = employee, linkError = null) }
            _state.value.unknownUid != null -> linkCard(employee)
            else -> openSession(employee.id, cardUid = null)
        }
    }

    /** PIN eines geschützten Kontos: das Tablet prüft selbst, auch ohne Netz. */
    fun confirmPin(employee: Employee, pin: String) {
        viewModelScope.launch {
            _state.update { it.copy(linkBusy = true, linkError = null) }
            try {
                when (val result = verifyPin(employee, pin)) {
                    PinCheck.Ok -> if (_state.value.unknownUid != null) linkCard(employee) else openSession(employee.id, cardUid = null)
                    PinCheck.Wrong -> _state.update { it.copy(linkError = "PIN falsch") }
                    is PinCheck.Locked -> _state.update { it.copy(linkError = "Zu viele falsche PINs – Konto ${result.minutes} Minuten gesperrt") }
                    PinCheck.NeedsServer -> _state.update {
                        it.copy(linkError = "Diese PIN stammt aus einer älteren Version und lässt sich nur einmal mit Netz prüfen")
                    }
                }
            } finally {
                _state.update { it.copy(linkBusy = false) }
                touch()
            }
        }
    }

    fun cancelLinkTarget() = _state.update { it.copy(linkTarget = null, linkError = null) }

    /**
     * Prüft die PIN am Tablet. Nur PINs aus 1.2/1.3 (anderes Format) fragt es einmal beim Server nach;
     * der schreibt sie dabei um, danach geht auch diese offline.
     */
    private suspend fun verifyPin(employee: Employee, pin: String): PinCheck {
        val local = repo.checkPin(employee.id, pin)
        if (local != PinCheck.NeedsServer || employee.isLocalOnly) return local
        return try {
            repo.saveEmployee(kiosk.api().login(employee.id, LoginRequest(pin)))
            repo.recordPinResult(employee.id, ok = true)
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            when (e.code) {
                403 -> repo.recordPinResult(employee.id, ok = false)
                423 -> PinCheck.Locked(15)
                else -> PinCheck.NeedsServer
            }
        } catch (e: Exception) {
            PinCheck.NeedsServer
        }
    }

    // ===== Registrierung =====
    fun startRegistration() {
        _state.update { it.copy(registering = true, linkError = null) }
        touch()
    }

    fun cancelRegistration() {
        _state.update { it.copy(registering = false, linkError = null) }
        touch()
    }

    fun register(firstName: String, lastName: String, email: String) {
        val name = "${firstName.trim()} ${lastName.trim()}".trim()
        val error = when {
            firstName.isBlank() || lastName.isBlank() -> "Bitte Vor- und Nachnamen angeben"
            !isValidEmail(email) -> "E-Mail-Adresse ungültig"
            else -> null
        }
        if (error != null) {
            _state.update { it.copy(linkError = error) }
            return
        }
        val card = _state.value.unknownUid
        viewModelScope.launch {
            try {
                val employee = repo.register(name, email.trim(), card)
                openSession(employee.id, card, justRegistered = true)
                showNotice(Notice.Success("Willkommen, ${employee.name}!"))
                _state.update { it.copy(pinDialog = PinDialog.OFFER) }
                SyncScheduler.syncNow(getApplication())
            } catch (e: EmailTakenException) {
                _state.update { it.copy(linkError = e.message) }
            } finally {
                touch()
            }
        }
    }

    /** Unbekannte Karte mit dem gewählten Konto verbinden; eine nötige PIN ist schon geprüft. */
    private fun linkCard(employee: Employee) {
        val uid = _state.value.unknownUid ?: return
        viewModelScope.launch {
            val linked = repo.linkCard(employee.id, uid)
            if (linked == null) {
                _state.update { it.copy(linkError = "Konto nicht mehr vorhanden") }
                return@launch
            }
            openSession(linked.id, uid)
            showNotice(Notice.Success("${cardWord.value.term} mit ${linked.name} verbunden"))
            // Ungeschützte Konten: anbieten, eine PIN zu setzen.
            if (!linked.hasPin) _state.update { it.copy(pinDialog = PinDialog.OFFER) }
            SyncScheduler.syncNow(getApplication())
            touch()
        }
    }

    // ===== Konto-PIN =====
    fun openPinDialog(mode: PinDialog) = _state.update { it.copy(pinDialog = mode, pinError = null) }

    fun closePinDialog() {
        _state.update { it.copy(pinDialog = null, pinError = null) }
        touch()
    }

    fun savePin(pin: String, repeat: String, currentPin: String?) {
        val s = _state.value
        val id = s.currentId ?: return
        val current = employee.value?.employee ?: return
        val error = when {
            s.currentCard == null && !s.justRegistered && !current.hasPin -> cardWord.value.let { "Zum Festlegen der PIN ${it.eigenAcc} ${it.term} auflegen" }
            !PinHash.PIN.matches(pin) -> "PIN: 4 bis 8 Ziffern"
            pin != repeat -> "PINs stimmen nicht überein"
            else -> null
        }
        if (error != null) {
            _state.update { it.copy(pinError = error) }
            return
        }
        viewModelScope.launch {
            try {
                // Bestehende PIN ändern: die bisherige muss stimmen.
                if (current.hasPin) {
                    val check = verifyPin(current, currentPin.orEmpty())
                    val msg = when (check) {
                        PinCheck.Ok -> null
                        PinCheck.Wrong -> "Bisherige PIN falsch"
                        is PinCheck.Locked -> "Zu viele falsche PINs – Konto ${check.minutes} Minuten gesperrt"
                        PinCheck.NeedsServer -> "Die bisherige PIN lässt sich nur einmal mit Netz prüfen"
                    }
                    if (msg != null) {
                        _state.update { it.copy(pinError = msg) }
                        return@launch
                    }
                }
                repo.setPin(id, pin)
                _state.update { it.copy(pinDialog = null, pinError = null) }
                showNotice(Notice.Success("PIN gespeichert"))
                SyncScheduler.syncNow(getApplication())
            } finally {
                touch()
            }
        }
    }

    // ===== Warenkorb: Antippen legt hinein; „Kaufen“ oder der Countdown bucht =====
    private val _cart = MutableStateFlow<List<CartLine>>(emptyList())
    val cart: StateFlow<List<CartLine>> = _cart.asStateFlow()
    /** Sekunden bis zum automatischen Kauf; null = kein Countdown (leer oder abgeschaltet). */
    private val _cartLeft = MutableStateFlow<Int?>(null)
    val cartLeft: StateFlow<Int?> = _cartLeft.asStateFlow()
    private var cartJob: Job? = null
    private var buying = false

    fun addToCart(product: Product) = changeCart { c ->
        if (c.any { it.product.id == product.id }) c.map { if (it.product.id == product.id) it.copy(quantity = it.quantity + 1) else it }
        else c + CartLine(product, 1)
    }

    fun decreaseInCart(product: Product) = changeCart { c ->
        c.map { if (it.product.id == product.id) it.copy(quantity = it.quantity - 1) else it }
    }

    fun removeFromCart(product: Product) = changeCart { c -> c.filter { it.product.id != product.id } }

    fun clearCart() {
        cartJob?.cancel()
        _cart.value = emptyList()
        _cartLeft.value = null
        touch()
    }

    /** Jede Änderung startet den Countdown neu (Einstellung aus der Verwaltung, 0 = nie automatisch). */
    private fun changeCart(fn: (List<CartLine>) -> List<CartLine>) {
        if (buying) return
        _cart.value = fn(_cart.value).filter { it.quantity > 0 }
        touch()
        cartJob?.cancel()
        val seconds = settings.cartSeconds
        if (_cart.value.isEmpty() || seconds <= 0) {
            _cartLeft.value = null
            return
        }
        cartJob = viewModelScope.launch {
            for (left in seconds downTo 1) {
                _cartLeft.value = left
                delay(1000)
            }
            _cartLeft.value = null
            checkout()
        }
    }

    /** Warenkorb buchen: je Stück eine Buchung (wie bisher ein Tipp), offline in die Outbox. */
    fun checkout(then: (() -> Unit)? = null) {
        val id = currentId.value ?: return
        val lines = _cart.value
        cartJob?.cancel()
        _cartLeft.value = null
        if (lines.isEmpty()) { then?.invoke(); return }
        buying = true
        viewModelScope.launch {
            try {
                var balance: Long? = null
                for (line in lines) repeat(line.quantity) {
                    when (val r = repo.purchase(id, line.product)) {
                        is BookingResult.Booked -> balance = r.newBalanceCents
                        BookingResult.UnknownEmployee -> { showNotice(Notice.Error("Konto nicht mehr vorhanden")); return@launch }
                    }
                }
                _cart.value = emptyList()
                val count = lines.sumOf { it.quantity }
                val what = if (count == 1) lines[0].product.name else "$count Produkte"
                showNotice(Notice.Success("$what gebucht · Guthaben ${formatEuro(balance ?: 0)}"))
                SyncScheduler.syncNow(getApplication())
            } finally {
                buying = false
                touch()
                then?.invoke()
            }
        }
    }

    fun topup(amountCents: Long) {
        val id = currentId.value ?: return
        viewModelScope.launch {
            when (val r = repo.topup(id, amountCents)) {
                is BookingResult.Booked -> {
                    showNotice(Notice.Success("${formatEuro(amountCents)} aufgeladen · Guthaben ${formatEuro(r.newBalanceCents)}"))
                    SyncScheduler.syncNow(getApplication())
                }
                else -> showNotice(Notice.Error("Aufladen nicht möglich"))
            }
            touch()
        }
    }

    /** „Fertig“: ein voller Warenkorb wird erst gekauft (wie nach dem Countdown), dann abgemeldet. */
    fun finish() {
        if (_cart.value.isNotEmpty()) checkout { done() } else done()
    }

    fun done() {
        idleJob?.cancel()
        _sessionLeft.value = null
        // Ohne Bestätigung nichts kaufen: was beim Abmelden ohne „Kaufen“ noch im Korb liegt, verfällt.
        cartJob?.cancel()
        _cart.value = emptyList()
        _cartLeft.value = null
        _category.value = null
        idleJob?.cancel()
        currentId.value = null
        _state.update {
            it.copy(
                currentId = null, currentCard = null, justRegistered = false, unknownUid = null, choosingAccount = false,
                registering = false, linkTarget = null, linkError = null, pinDialog = null, pinError = null,
            )
        }
    }

    /** Jede Bedienung verlängert die Sitzung; danach zurück zu "Karte auflegen". */
    /** Sekunden bis zur automatischen Abmeldung (im „Fertig“-Knopf sichtbar); null = keine Sitzung. */
    private val _sessionLeft = MutableStateFlow<Int?>(null)
    val sessionLeft: StateFlow<Int?> = _sessionLeft.asStateFlow()

    fun touch() {
        idleJob?.cancel()
        idleJob = viewModelScope.launch {
            for (left in settings.sessionSeconds downTo 1) {
                _sessionLeft.value = left
                delay(1000)
            }
            // Läuft der Warenkorb-Countdown noch, wartet die Sitzung auf ihn.
            if (_cartLeft.value != null || buying) touch()
            else if (!_state.value.adminOpen && !_state.value.adminWebOpen && !_state.value.linkBusy) done()
            else touch()
        }
    }

    private fun showNotice(notice: Notice) {
        noticeJob?.cancel()
        _state.update { it.copy(notice = notice) }
        noticeJob = viewModelScope.launch {
            delay(NOTICE_MS)
            _state.update { it.copy(notice = null) }
        }
    }

    // ===== Admin =====
    fun checkPin(pin: String) = settings.checkPin(pin)

    fun openAdmin() = _state.update { it.copy(adminOpen = true) }

    // ===== Verwaltung im Tablet (Standalone) =====
    val standalone get() = settings.standalone && LocalServer.available
    val localAdminToken get() = settings.localAdminToken
    fun openAdminWeb() = _state.update { it.copy(adminOpen = false, adminWebOpen = true) }
    fun closeAdminWeb() {
        _state.update { it.copy(adminWebOpen = false) }
        // Änderungen aus der Verwaltung gleich aufs Tablet holen
        SyncScheduler.syncNow(getApplication())
        touch()
    }

    fun closeAdmin() {
        _state.update { it.copy(adminOpen = false) }
        touch()
    }

    fun syncNowAndReport() {
        viewModelScope.launch {
            _state.update { it.copy(syncing = true) }
            try {
                val r = kiosk.syncEngine().syncAll()
                settings.lastSyncAt = System.currentTimeMillis()
                settings.lastSyncError = null
                showNotice(Notice.Success("Abgleich fertig: ${r.accepted} Buchungen übertragen" +
                    if (r.rejected > 0) ", ${r.rejected} abgelehnt" else ""))
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val msg = if (e is ApiException && e.unauthorized) "Geräteschlüssel abgelehnt" else e.message ?: "Fehler"
                settings.lastSyncError = msg
                showNotice(Notice.Error("Abgleich fehlgeschlagen: $msg"))
            } finally {
                _state.update { it.copy(syncing = false) }
            }
        }
    }

    fun editSetup() {
        _setup.value = if (settings.standalone) SetupForm(standalone = true)
        else SetupForm(serverUrl = settings.serverUrl, deviceKey = settings.deviceKey)
        _state.update { it.copy(adminOpen = false, editingSetup = true) }
    }

    fun cancelSetup() = _state.update { it.copy(editingSetup = false) }

    // ===== Einrichtung =====
    fun updateSetup(f: (SetupForm) -> SetupForm) = _setup.update { f(it).copy(error = null) }

    fun saveSetup() {
        val form = _setup.value
        val keepPin = _state.value.configured && form.pin.isEmpty()
        val standalone = form.standalone && LocalServer.available
        val error = when {
            !standalone && form.serverUrl.isBlank() -> "Serveradresse fehlt"
            !standalone && form.deviceKey.isBlank() -> "Geräteschlüssel fehlt"
            standalone && form.restoreUri != null && form.restorePassword.isEmpty() -> "Sicherungspasswort fehlt"
            !keepPin && !form.pin.matches(Regex("\\d{4,8}")) -> "PIN: 4 bis 8 Ziffern"
            !keepPin && form.pin != form.pinRepeat -> "PINs stimmen nicht überein"
            else -> null
        }
        if (error != null) {
            _setup.update { it.copy(error = error) }
            return
        }
        viewModelScope.launch {
            _setup.update { it.copy(busy = true) }
            try {
                // Standalone: Server im Tablet starten (falls noch nicht) und mit ihm wie mit einem entfernten verbinden
                val url = if (standalone) LocalServer.URL else form.serverUrl
                val key = if (standalone) settings.localDeviceKey else form.deviceKey
                // Anderer Server: Nicht abgeglichene Buchungen gehören zum bisherigen, sie dürfen nicht verloren gehen
                if (settings.isConfigured && url.trim() != settings.serverUrl && pendingCount.value > 0) {
                    _setup.update { it.copy(busy = false, error = "Erst abgleichen: ${pendingCount.value} Buchungen sind noch nicht beim bisherigen Server") }
                    return@launch
                }
                val restore = if (standalone) form.restoreUri else null
                if (restore != null) {
                    val ctx = getApplication<Application>()
                    val bytes = withContext(Dispatchers.IO) {
                        ctx.contentResolver.openInputStream(Uri.parse(restore))?.use { it.readBytes() }
                    } ?: throw Restore.RestoreException("Datei nicht lesbar")
                    val tar = withContext(Dispatchers.Default) { Restore.decrypt(bytes, form.restorePassword) }
                    withContext(Dispatchers.IO) { LocalServer.prepareRestore(ctx, tar) }
                    settings.restorePending = true
                    // Der Server läuft schon (Node nur einmal je Prozess): Einstellungen sichern, App neu starten
                    if (LocalServer.isStarted) {
                        settings.serverUrl = url
                        settings.deviceKey = key
                        settings.standalone = true
                        if (!keepPin) settings.setPin(form.pin)
                        settings.resetSyncState()
                        repo.clearMasterData()
                        delay(500) // Einstellungen (apply) auf die Platte, bevor der Prozess endet
                        restartApp()
                        return@launch
                    }
                }
                if (standalone) {
                    LocalServer.start(getApplication(), settings.localAdminToken, key)
                    if (!LocalServer.waitReady()) {
                        throw IllegalStateException("Server im Tablet startet nicht. " + LocalServer.logTail(getApplication(), 5))
                    }
                    reportRestore()
                }
                val ping = HttpKioskApi(url, key).ping()
                val serverChanged = url.trim() != settings.serverUrl || key.trim() != settings.deviceKey || restore != null
                settings.serverUrl = url
                settings.deviceKey = key
                settings.standalone = standalone
                settings.deviceName = ping.name
                if (!keepPin) settings.setPin(form.pin)
                if (serverChanged) {
                    settings.resetSyncState()
                    repo.clearMasterData()
                }
                SyncScheduler.schedulePeriodic(getApplication())
                SyncScheduler.syncNow(getApplication())
                _setup.value = SetupForm(serverUrl = settings.serverUrl)
                _state.update { it.copy(configured = true, editingSetup = false) }
                showNotice(Notice.Success("Verbunden als „${ping.name}“"))
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val msg = when {
                    e is Restore.RestoreException -> e.message ?: "Wiederherstellen fehlgeschlagen"
                    e is ApiException && e.unauthorized -> "Geräteschlüssel abgelehnt"
                    e is ApiException -> "Server antwortet mit Fehler ${e.code}"
                    else -> "Server nicht erreichbar: ${e.message ?: e.javaClass.simpleName}"
                }
                _setup.update { it.copy(busy = false, error = msg) }
            }
        }
    }

    /** Nach einer Wiederherstellung (auch nach Neustart der App): Ergebnis aus start.mjs melden. */
    private fun reportRestore() {
        if (!settings.restorePending) return
        settings.restorePending = false
        val err = LocalServer.restoreError(getApplication())
        showNotice(if (err == null) Notice.Success("Daten aus der Sicherung wiederhergestellt")
            else Notice.Error("Wiederherstellen fehlgeschlagen, bisherige Daten bleiben: $err"))
    }

    /** Prozess neu starten (Node lässt sich nur einmal je Prozess starten); die Aktivität öffnet sich gleich wieder. */
    private fun restartApp() {
        val ctx = getApplication<Application>()
        val intent = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)!!
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        val pi = PendingIntent.getActivity(ctx, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_CANCEL_CURRENT)
        ctx.getSystemService(AlarmManager::class.java).set(AlarmManager.RTC, System.currentTimeMillis() + 800, pi)
        Runtime.getRuntime().exit(0)
    }

    private companion object {
        const val NOTICE_MS = 4_000L
        const val SYNC_INTERVAL_MS = 120_000L
    }
}

// Dieselbe Regel wie z.string().email() (zod 3.25) am Server: was das Tablet offline annimmt,
// darf der Server beim Abgleich nicht ablehnen.
private val EMAIL = Regex("^(?!\\.)(?!.*\\.\\.)([A-Z0-9_'+\\-.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9\\-]*\\.)+[A-Z]{2,}$", RegexOption.IGNORE_CASE)

fun isValidEmail(input: String) = EMAIL.matches(input.trim())

fun formatEuro(cents: Long): String {
    val sign = if (cents < 0) "-" else ""
    val abs = kotlin.math.abs(cents)
    return "%s%d,%02d €".format(sign, abs / 100, abs % 100)
}

/** "5", "5,50", "5.5" -> Cent; null bei Unsinn. */
fun parseEuro(input: String): Long? {
    val m = Regex("^\\s*(\\d{1,5})(?:[.,](\\d{1,2}))?\\s*(?:€)?\\s*$").find(input) ?: return null
    val euros = m.groupValues[1].toLong()
    val cents = m.groupValues[2].padEnd(2, '0').ifEmpty { "00" }.toLong()
    return euros * 100 + cents
}

/** Auswahl „Zuletzt gekauft“ in der Kategorienleiste. */
const val RECENT = -2L

/** Auswahl „Bestseller“ in der Kategorienleiste. */
const val BESTSELLER = -3L

/** Eine Zeile im Warenkorb am Tablet. */
data class CartLine(val product: Product, val quantity: Int)
