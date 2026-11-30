package com.kiosk

import com.kiosk.data.Transaction
import com.kiosk.data.TxStatus
import com.kiosk.network.EmployeeDto
import com.kiosk.network.KioskApi
import com.kiosk.network.LoginRequest
import com.kiosk.network.OpResult
import com.kiosk.network.PingResponse
import com.kiosk.network.SyncOperation
import com.kiosk.network.SyncRequest
import com.kiosk.network.SyncResponse
import com.kiosk.network.SyncTransaction
import com.kiosk.network.TxResult
import com.kiosk.sync.SyncEngine
import com.kiosk.sync.SyncStore
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Test

class SyncEngineTest {

    private class FakeStore(var txs: MutableList<Transaction>, var ops: MutableList<SyncOperation> = mutableListOf()) : SyncStore {
        val applied = mutableListOf<SyncResponse>()
        override var lastEmployeeSync = 0L
        override var lastProductSync = 0L
        override suspend fun pendingTransactions(limit: Int) = txs.filter { it.status == TxStatus.PENDING }.take(limit)
            .map { SyncTransaction(it.clientId, it.employeeId, null, it.productId, it.amountCents, it.timestamp) }
        override suspend fun pendingOperations(limit: Int) = ops.take(limit)
        override suspend fun apply(response: SyncResponse) {
            applied += response
            val done = response.operations.map { it.opId }.toSet()
            ops = ops.filter { it.opId !in done }.toMutableList()
            for (r in response.transactions) {
                txs = txs.map {
                    if (it.clientId != r.clientId) it
                    else it.copy(status = if (r.status == "accepted") TxStatus.SYNCED else TxStatus.REJECTED)
                }.toMutableList()
            }
        }
    }

    private class FakeApi(val reject: Set<String> = emptySet()) : KioskApi {
        val requests = mutableListOf<SyncRequest>()
        var now = 1_000L
        override suspend fun ping() = PingResponse(1, "Test", now)
        override suspend fun login(employeeId: Long, request: LoginRequest) = error("nicht im Test")
        override suspend fun sync(request: SyncRequest): SyncResponse {
            requests += request
            now += 1000
            return SyncResponse(
                serverTimestamp = now,
                operations = request.operations.map { OpResult(it.opId, "accepted") },
                transactions = request.transactions.map {
                    if (it.clientId in reject) TxResult(it.clientId, null, "rejected", "Kunde unbekannt")
                    else TxResult(it.clientId, 1, "accepted")
                },
                employees = listOf(EmployeeDto(1, "Max", 750, now, cards = listOf("04A1"))),
            )
        }
    }

    private fun tx(n: Int) = Transaction(
        clientId = "client-$n", employeeId = 1, productId = 1, label = "Kaffee", amountCents = 250, timestamp = n.toLong(),
    )

    @Test
    fun `gleicht auch ohne Buchungen ab und merkt sich den Serverstand`() = runTest {
        val store = FakeStore(mutableListOf())
        val api = FakeApi()
        val result = SyncEngine(api, store).syncAll()
        assertEquals(0, result.sent)
        assertEquals(1, api.requests.size)
        assertEquals(2_000L, store.lastEmployeeSync)
        assertEquals(2_000L, store.lastProductSync)
    }

    @Test
    fun `schickt Buchungen in Paketen bis keine mehr offen sind`() = runTest {
        val store = FakeStore((1..5).map(::tx).toMutableList())
        val api = FakeApi()
        val result = SyncEngine(api, store).syncAll(batchSize = 2)
        assertEquals(listOf(2, 2, 1), api.requests.map { it.transactions.size })
        assertEquals(5, result.accepted)
        assertEquals(0, store.txs.count { it.status == TxStatus.PENDING })
        // Jede Runde fragt mit dem Stand der vorherigen nach.
        assertEquals(listOf(0L, 2_000L, 3_000L), api.requests.map { it.lastEmployeeSync })
    }

    @Test
    fun `abgelehnte Buchungen werden nicht endlos wiederholt`() = runTest {
        val store = FakeStore(mutableListOf(tx(1), tx(2)))
        val api = FakeApi(reject = setOf("client-1"))
        val result = SyncEngine(api, store).syncAll()
        assertEquals(1, result.rejected)
        assertEquals(TxStatus.REJECTED, store.txs.first { it.clientId == "client-1" }.status)
        SyncEngine(api, store).syncAll()
        assertEquals(0, api.requests.last().transactions.size)
    }

    @Test
    fun `schickt Kontoänderungen mit und so lange, bis keine mehr offen sind`() = runTest {
        val ops = (1..3).map { SyncOperation.SetPin("op-$it", "hash", it.toLong(), employeeId = 1) }
        val store = FakeStore(mutableListOf(tx(1)), ops.toMutableList<SyncOperation>())
        val api = FakeApi()
        SyncEngine(api, store).syncAll(batchSize = 2)
        assertEquals(listOf(2, 1), api.requests.map { it.operations.size })
        assertEquals(0, store.ops.size)
    }
}
