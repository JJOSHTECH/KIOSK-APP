package com.kiosk.sync

import com.kiosk.data.Card
import com.kiosk.data.Employee
import com.kiosk.network.EmployeeDto
import com.kiosk.data.Product
import com.kiosk.network.KioskApi
import com.kiosk.network.SyncOperation
import com.kiosk.network.SyncRequest
import com.kiosk.network.SyncResponse
import com.kiosk.network.SyncTransaction

/** Was der Abgleich vom lokalen Speicher braucht (Room in der App, Fake im Test). */
interface SyncStore {
    suspend fun pendingTransactions(limit: Int): List<SyncTransaction>
    /** Kontoänderungen vom Tablet; der Server wendet sie vor den Buchungen an. */
    suspend fun pendingOperations(limit: Int): List<SyncOperation>
    /** Wendet eine Server-Antwort atomar an. */
    suspend fun apply(response: SyncResponse)
    var lastEmployeeSync: Long
    var lastProductSync: Long
}

data class SyncResult(val sent: Int, val accepted: Int, val rejected: Int)

class SyncEngine(private val api: KioskApi, private val store: SyncStore) {

    /**
     * Schickt alle ausstehenden Kontoänderungen und Buchungen in Paketen und holt dabei die
     * geänderten Kunden und Produkte. Läuft mindestens einmal, auch wenn nichts offen ist.
     */
    suspend fun syncAll(batchSize: Int = 100, maxRounds: Int = 50): SyncResult {
        var sent = 0
        var accepted = 0
        var rejected = 0
        var round = 0
        do {
            val ops = store.pendingOperations(batchSize)
            val batch = store.pendingTransactions(batchSize)
            val response = api.sync(
                SyncRequest(
                    clientTimestamp = System.currentTimeMillis(),
                    transactions = batch,
                    lastEmployeeSync = store.lastEmployeeSync,
                    lastProductSync = store.lastProductSync,
                    operations = ops,
                ),
            )
            store.apply(response)
            store.lastEmployeeSync = response.serverTimestamp
            store.lastProductSync = response.serverTimestamp
            sent += batch.size
            accepted += response.transactions.count { it.status == "accepted" }
            rejected += response.transactions.count { it.status != "accepted" }
            round++
        } while ((batch.size == batchSize || ops.size == batchSize) && round < maxRounds)
        return SyncResult(sent, accepted, rejected)
    }
}

fun EmployeeDto.toEntity() = Employee(
    id = id, name = name, balanceCents = balanceCents, hasPin = hasPin, updatedAt = updatedAt,
    pinHash = pinHash, clientId = clientId, emailHash = emailHash,
    recentProducts = recentProductIds.joinToString(",").ifEmpty { null },
)

fun EmployeeDto.cardEntities() = cards.map { Card(uid = it.uppercase(), employeeId = id) }

fun SyncResponse.productEntities() = products.map {
    Product(id = it.id, name = it.name, priceCents = it.priceCents, updatedAt = it.updatedAt, imageUrl = it.imageUrl, categoryId = it.categoryId, soldOut = it.soldOut)
}
