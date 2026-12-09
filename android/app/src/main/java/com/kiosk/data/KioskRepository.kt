package com.kiosk.data

import androidx.room.withTransaction
import com.kiosk.network.AchievementDto
import com.kiosk.network.EmployeeDto
import com.kiosk.network.HttpKioskApi
import com.kiosk.network.SyncOperation
import com.kiosk.network.SyncResponse
import com.kiosk.network.SyncTransaction
import com.kiosk.settings.AppSettings
import com.kiosk.settings.CardWord
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import com.kiosk.sync.SyncStore
import com.kiosk.sync.cardEntities
import com.kiosk.sync.productEntities
import com.kiosk.sync.toEntity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.withContext
import java.util.UUID
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString

/** Kundenkonto mit dem Guthaben, das am Tablet gilt: Serverstand minus noch nicht abgeglichene Buchungen. */
data class EmployeeView(val employee: Employee, val pendingCents: Long) {
    val balanceCents get() = employee.balanceCents - pendingCents
}

sealed interface BookingResult {
    data class Booked(val newBalanceCents: Long) : BookingResult
    data object UnknownEmployee : BookingResult
}

sealed interface PinCheck {
    data object Ok : PinCheck
    data object Wrong : PinCheck
    data class Locked(val minutes: Long) : PinCheck
    /** PIN aus 1.2/1.3: nur der Server kann sie prüfen. */
    data object NeedsServer : PinCheck
}

/** Ein am Tablet angelegtes Konto hat jetzt seine Server-ID. */
data class IdChange(val from: Long, val to: Long)

class EmailTakenException : IllegalStateException("Diese E-Mail-Adresse ist schon registriert")

/**
 * Alles, was am Tablet passiert, geht zuerst in die lokale Datenbank und funktioniert damit auch ohne Netz.
 * Buchungen und Kontoänderungen (Registrierung, Karte, PIN) warten dort, bis der Abgleich sie zum Server bringt.
 */
class KioskRepository(private val db: KioskDatabase, private val settings: AppSettings) : SyncStore {
    private val employees = db.employeeDao()
    private val cards = db.cardDao()
    private val products = db.productDao()
    private val transactions = db.transactionDao()
    private val operations = db.operationDao()
    private val lockouts = db.pinLockoutDao()
    private val json = HttpKioskApi.json

    private val _cardWord = MutableStateFlow(settings.cardWord)
    /** Bezeichnung der Karte; kommt mit dem Abgleich, bleibt offline erhalten. */
    val cardWord: StateFlow<CardWord> = _cardWord.asStateFlow()
    private val _cardArrow = MutableStateFlow(settings.cardArrow)
    /** Wohin der Pfeil am Ruhebildschirm zeigt; kommt mit dem Abgleich, bleibt offline erhalten. */
    val cardArrow: StateFlow<String> = _cardArrow.asStateFlow()
    private val _cardArrowText = MutableStateFlow(settings.cardArrowText)
    /** Schrift am Pfeil; leer = Begriff + "hier". */
    val cardArrowText: StateFlow<String> = _cardArrowText.asStateFlow()
    private val achievementsJson = kotlinx.serialization.json.Json { ignoreUnknownKeys = true }
    private val _achievements = MutableStateFlow(
        runCatching {
            settings.achievementsJson?.let { achievementsJson.decodeFromString<Map<String, List<AchievementDto>>>(it) }
        }.getOrNull().orEmpty()
    )
    /** Erfolge je Kunde, Schlüssel = Kunden-id als Text; kommt mit dem Abgleich, bleibt offline erhalten. */
    val achievements: StateFlow<Map<String, List<AchievementDto>>> = _achievements.asStateFlow()
    private val _bestsellerIds = MutableStateFlow(settings.bestsellerIds)
    /** Bestseller, meistverkauftes zuerst; kommt mit dem Abgleich, bleibt offline erhalten. */
    val bestsellerIds: StateFlow<List<Long>> = _bestsellerIds.asStateFlow()
    private val _soldOutPlacement = MutableStateFlow(settings.soldOutPlacement)
    /** Wo ausverkaufte Produkte erscheinen; kommt mit dem Abgleich, bleibt offline erhalten. */
    val soldOutPlacement: StateFlow<String> = _soldOutPlacement.asStateFlow()
    private val _kioskName = MutableStateFlow(settings.kioskName)
    /** Name des Kiosks; kommt mit dem Abgleich, bleibt offline erhalten. */
    val kioskName: StateFlow<String> = _kioskName.asStateFlow()

    val allProducts: Flow<List<Product>> = products.observeAll()
    private val categoryDao = db.categoryDao()
    val allCategories: Flow<List<Category>> = categoryDao.observeAll()
    val allEmployees: Flow<List<Employee>> = employees.observeAll()
    /** Buchungen und Kontoänderungen, die noch zum Server müssen. */
    val pendingCount: Flow<Int> =
        combine(transactions.observePendingCount(), operations.observePendingCount()) { t, o -> t + o }
    val employeeCount: Flow<Int> = employees.count()

    private val _idChanges = MutableSharedFlow<IdChange>(extraBufferCapacity = 16)
    val idChanges: SharedFlow<IdChange> = _idChanges

    suspend fun findByCard(uid: String): Employee? = employees.byCard(uid.uppercase())

    suspend fun employee(id: Long): Employee? = employees.byId(id)

    fun observeEmployee(id: Long): Flow<EmployeeView?> =
        combine(employees.observe(id), transactions.observePendingSum(id)) { e, pending ->
            e?.let { EmployeeView(it, pending) }
        }

    fun recentTransactions(employeeId: Long, limit: Int = 8): Flow<List<Transaction>> =
        transactions.observeRecent(employeeId, limit)

    /** Kauf. Das Konto darf ins Minus gehen. */
    suspend fun purchase(employeeId: Long, product: Product): BookingResult = db.withTransaction {
        val employee = employees.byId(employeeId) ?: return@withTransaction BookingResult.UnknownEmployee
        val balance = employee.balanceCents - transactions.pendingSum(employeeId)
        transactions.insert(
            Transaction(
                clientId = UUID.randomUUID().toString(),
                employeeId = employeeId,
                productId = product.id,
                label = product.name,
                amountCents = product.priceCents,
                timestamp = System.currentTimeMillis(),
            ),
        )
        BookingResult.Booked(balance - product.priceCents)
    }

    /** Aufladung am Tablet (nur über das Admin-Menü erreichbar). */
    suspend fun topup(employeeId: Long, amountCents: Long): BookingResult = db.withTransaction {
        require(amountCents > 0)
        val employee = employees.byId(employeeId) ?: return@withTransaction BookingResult.UnknownEmployee
        transactions.insert(
            Transaction(
                clientId = UUID.randomUUID().toString(),
                employeeId = employeeId,
                productId = null,
                label = "Aufladung",
                amountCents = -amountCents,
                timestamp = System.currentTimeMillis(),
            ),
        )
        BookingResult.Booked(employee.balanceCents - transactions.pendingSum(employeeId))
    }

    // ===== Konten am Tablet (offline) =====

    /**
     * Neues Konto am Tablet. Doppelte Adressen fallen auch offline auf: gegen die Prüfsummen aller
     * bekannten Konten (vom Server, ohne die Adressen selbst) und die hier noch nicht abgeglichenen Registrierungen.
     */
    suspend fun register(name: String, email: String, cardUid: String?): Employee = db.withTransaction {
        val normalized = email.trim().lowercase()
        val salt = settings.emailHashSalt
        val hash = if (salt.isNotEmpty()) EmailHash.of(salt, normalized) else null
        val taken = (hash != null && employees.emailHashExists(hash)) ||
            operations.pending(Int.MAX_VALUE).map { decode(it.payload) }
                .any { it is SyncOperation.Register && it.email == normalized }
        if (taken) throw EmailTakenException()
        val clientId = UUID.randomUUID().toString()
        val employee = Employee(
            id = employees.nextLocalId(), name = name, balanceCents = 0, hasPin = false,
            updatedAt = 0, clientId = clientId, emailHash = hash,
        )
        employees.upsert(listOf(employee))
        enqueue(employee.id, SyncOperation.Register(newOpId(), clientId, name, normalized))
        if (cardUid != null) attachCard(employee, cardUid.uppercase())
        employee
    }

    /** Unbekannte Karte mit einem Konto verbinden. Die PIN (falls nötig) hat der Aufrufer geprüft. */
    suspend fun linkCard(employeeId: Long, cardUid: String): Employee? = db.withTransaction {
        val employee = employees.byId(employeeId) ?: return@withTransaction null
        attachCard(employee, cardUid.uppercase())
        employee
    }

    private suspend fun attachCard(employee: Employee, uid: String) {
        cards.upsert(listOf(Card(uid = uid, employeeId = employee.id)))
        enqueue(
            employee.id,
            SyncOperation.LinkCard(newOpId(), uid, employeeId = employee.serverId, employeeClientId = employee.localClientId),
        )
    }

    /** PIN setzen oder ändern. Wer das darf, hat der Aufrufer geprüft (Karte, gerade registriert oder alte PIN). */
    suspend fun setPin(employeeId: Long, pin: String) {
        require(PinHash.PIN.matches(pin))
        val hash = withContext(Dispatchers.Default) { PinHash.create(pin) }
        db.withTransaction {
            val employee = employees.byId(employeeId) ?: return@withTransaction
            employees.setPinHash(employeeId, hash)
            lockouts.clear(employeeId)
            enqueue(
                employeeId,
                SyncOperation.SetPin(
                    newOpId(), hash, System.currentTimeMillis(),
                    employeeId = employee.serverId, employeeClientId = employee.localClientId,
                ),
            )
        }
    }

    /** PIN am Tablet prüfen. Fünf falsche sperren das Konto an diesem Tablet für 15 Minuten. */
    suspend fun checkPin(employeeId: Long, pin: String): PinCheck {
        val employee = employees.byId(employeeId) ?: return PinCheck.Wrong
        val now = System.currentTimeMillis()
        val lock = lockouts.get(employeeId)
        if (lock != null && lock.lockedUntil > now) return PinCheck.Locked((lock.lockedUntil - now + 59_999) / 60_000)
        val ok = withContext(Dispatchers.Default) { PinHash.verify(pin, employee.pinHash) } ?: return PinCheck.NeedsServer
        return recordPinResult(employeeId, ok)
    }

    /** Ergebnis einer PIN-Prüfung zählen (auch die des Servers bei alten PINs). */
    suspend fun recordPinResult(employeeId: Long, ok: Boolean): PinCheck {
        if (ok) {
            lockouts.clear(employeeId)
            return PinCheck.Ok
        }
        val failures = (lockouts.get(employeeId)?.failures ?: 0) + 1
        return if (failures >= MAX_PIN_FAILURES) {
            lockouts.upsert(PinLockout(employeeId, 0, System.currentTimeMillis() + PIN_LOCK_MS))
            PinCheck.Locked(PIN_LOCK_MS / 60_000)
        } else {
            lockouts.upsert(PinLockout(employeeId, failures, 0))
            PinCheck.Wrong
        }
    }

    /** Antwort des Servers (Anmeldung mit alter PIN) sofort übernehmen. */
    suspend fun saveEmployee(dto: EmployeeDto) = db.withTransaction { storeEmployees(listOf(dto)) }

    private suspend fun enqueue(employeeId: Long, op: SyncOperation) {
        operations.insert(
            Operation(
                opId = op.opId, employeeId = employeeId, createdAt = System.currentTimeMillis(),
                payload = json.encodeToString(SyncOperation.serializer(), op),
            ),
        )
    }

    private fun decode(payload: String) = json.decodeFromString(SyncOperation.serializer(), payload)

    private fun newOpId() = UUID.randomUUID().toString()

    private val Employee.serverId get() = id.takeIf { it > 0 }
    private val Employee.localClientId get() = clientId.takeIf { isLocalOnly }

    private suspend fun storeEmployees(list: List<EmployeeDto>) {
        if (list.isEmpty()) return
        // Am Tablet angelegte Konten sind beim Server angekommen: lokale ID gegen die Server-ID tauschen.
        for (dto in list) {
            val local = dto.clientId?.let { employees.localByClientId(it) } ?: continue
            transactions.reassign(local.id, dto.id)
            cards.reassign(local.id, dto.id)
            operations.reassign(local.id, dto.id)
            lockouts.reassign(local.id, dto.id)
            employees.delete(listOf(local.id))
            _idChanges.tryEmit(IdChange(local.id, dto.id))
        }
        // Konten mit noch offenen Änderungen: PIN und Karten vom Tablet behalten, bis der Server sie bestätigt.
        val waiting = operations.pendingEmployeeIds().toSet()
        val (held, settled) = list.partition { it.id in waiting }
        employees.upsert(settled.map { it.toEntity() })
        for (dto in held) {
            val local = employees.byId(dto.id)
            employees.upsert(listOf(dto.toEntity().copy(hasPin = local?.hasPin ?: dto.hasPin, pinHash = local?.pinHash ?: dto.pinHash)))
        }
        // Die Kartenliste eines Kontos kommt immer vollständig; eine umgehängte Karte wandert per Upsert.
        cards.deleteForEmployees(settled.map { it.id })
        cards.upsert(list.flatMap { it.cardEntities() })
    }

    // ===== SyncStore =====
    override suspend fun pendingTransactions(limit: Int): List<SyncTransaction> =
        transactions.pending(limit).map { tx ->
            if (tx.employeeId > 0) {
                SyncTransaction(tx.clientId, tx.employeeId, null, tx.productId, tx.amountCents, tx.timestamp)
            } else {
                // Konto gibt es bisher nur am Tablet: der Server findet es über die UUID aus der Registrierung.
                val clientId = employees.byId(tx.employeeId)?.clientId
                SyncTransaction(tx.clientId, null, clientId, tx.productId, tx.amountCents, tx.timestamp)
            }
        }

    override suspend fun pendingOperations(limit: Int): List<SyncOperation> =
        operations.pending(limit).map { decode(it.payload) }

    override suspend fun apply(response: SyncResponse) = db.withTransaction {
        // Angenommen und Konflikt sind erledigt (bei Konflikt gilt der Server-Stand, der hier mitkommt).
        operations.delete(response.operations.filter { it.status != "rejected" }.map { it.opId })
        for (r in response.operations.filter { it.status == "rejected" }) operations.markRejected(r.opId, r.error)
        storeEmployees(response.employees)
        for (r in response.transactions) {
            if (r.status == "accepted") transactions.markSynced(r.clientId, r.serverId)
            else transactions.markRejected(r.clientId, r.error)
        }
        if (response.deletedEmployeeIds.isNotEmpty()) {
            cards.deleteForEmployees(response.deletedEmployeeIds)
            employees.delete(response.deletedEmployeeIds)
        }
        products.upsert(response.productEntities())
        response.categories?.let { list ->
            categoryDao.deleteAll()
            categoryDao.upsert(list.map { Category(it.id, it.name, it.sortOrder, it.imageUrl) })
        }
        if (response.deletedProductIds.isNotEmpty()) products.delete(response.deletedProductIds)
        // Abgeglichene Buchungen nach 30 Tagen weg; offene bleiben immer.
        val monthAgo = System.currentTimeMillis() - 30L * 24 * 3600 * 1000
        transactions.deleteSettledBefore(monthAgo)
        operations.deleteRejectedBefore(monthAgo)
        response.emailHashSalt?.takeIf { it.isNotBlank() && it != settings.emailHashSalt }?.let { settings.emailHashSalt = it }
        response.achievements?.let {
            if (it != _achievements.value) {
                settings.achievementsJson = achievementsJson.encodeToString(it)
                _achievements.value = it
            }
        }
        val texts = response.texts
        if (texts != null) {
            val word = CardWord.of(texts.cardTerm, texts.cardGender)
            if (word != _cardWord.value) {
                settings.cardWord = word
                _cardWord.value = word
            }
            texts.cartSeconds?.takeIf { it in 0..300 }?.let { if (it != settings.cartSeconds) settings.cartSeconds = it }
            texts.sessionSeconds?.takeIf { it in 10..600 }?.let { if (it != settings.sessionSeconds) settings.sessionSeconds = it }
            texts.cardArrow?.takeIf { it in setOf("none", "left", "right", "top", "bottom") }?.let {
                if (it != _cardArrow.value) { settings.cardArrow = it; _cardArrow.value = it }
            }
            // Texte kommen immer vollständig: fehlt der Pfeiltext, gilt wieder der Standard
            val arrowText = texts.cardArrowText?.lines()?.map { it.trim() }?.filter { it.isNotEmpty() }?.take(3)?.joinToString("\n")?.take(60).orEmpty()
            if (arrowText != _cardArrowText.value) { settings.cardArrowText = arrowText; _cardArrowText.value = arrowText }
            texts.bestsellerProductIds?.take(20)?.let {
                if (it != _bestsellerIds.value) { settings.bestsellerIds = it; _bestsellerIds.value = it }
            }
            texts.soldOutPlacement?.takeIf { it in setOf("inline", "start", "end", "hide") }?.let {
                if (it != _soldOutPlacement.value) { settings.soldOutPlacement = it; _soldOutPlacement.value = it }
            }
            val name = texts.kioskName?.trim()?.take(60)
            if (!name.isNullOrEmpty() && name != _kioskName.value) {
                settings.kioskName = name
                _kioskName.value = name
            }
        }
    }

    override var lastEmployeeSync: Long
        get() = settings.lastEmployeeSync
        set(v) { settings.lastEmployeeSync = v }

    override var lastProductSync: Long
        get() = settings.lastProductSync
        set(v) { settings.lastProductSync = v }

    /** Beim Wechsel auf einen anderen Server: Stammdaten verwerfen, offene Buchungen behalten. */
    suspend fun clearMasterData() = db.withTransaction {
        cards.deleteAll()
        employees.deleteAll()
        products.deleteAll()
    }

    private companion object {
        const val MAX_PIN_FAILURES = 5
        const val PIN_LOCK_MS = 15 * 60_000L
    }
}
