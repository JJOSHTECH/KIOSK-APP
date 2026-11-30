package com.kiosk

import com.kiosk.network.ApiException
import com.kiosk.network.HttpKioskApi
import com.kiosk.network.LoginRequest
import com.kiosk.network.SyncOperation
import com.kiosk.network.SyncRequest
import com.kiosk.network.SyncTransaction
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test

class HttpKioskApiTest {
    private lateinit var server: MockWebServer

    @Before fun start() { server = MockWebServer().apply { start() } }
    @After fun stop() = server.shutdown()

    private fun api(key: String = "kio_test") = HttpKioskApi(server.url("/").toString(), key)

    @Test
    fun `sync schickt Schluessel und Buchungen und liest die Antwort`() = runTest {
        server.enqueue(
            MockResponse().setBody(
                """{"serverTimestamp":5,"transactions":[{"clientId":"a","serverId":7,"status":"accepted"}],
                   "employees":[{"id":1,"uid":"04A1","cards":["04A1"],"name":"Max","balanceCents":750,"hasPin":true,"updatedAt":4,"neu":true}],
                   "products":[],"deletedEmployeeIds":[9],"deletedEmployeeUids":[],"deletedProductIds":[3]}""",
            ),
        )
        val res = api().sync(SyncRequest(1, listOf(SyncTransaction("a", 1, null, null, -500, 2)), 0, 0))
        val req = server.takeRequest()
        assertEquals("/api/device/sync", req.path)
        assertEquals("Bearer kio_test", req.getHeader("Authorization"))
        val body = req.body.readUtf8()
        assertTrue(body, body.contains("\"productId\":null") && body.contains("\"amountCents\":-500") && body.contains("\"employeeId\":1"))
        assertEquals(750L, res.employees.single().balanceCents)
        assertTrue(res.employees.single().hasPin)
        assertEquals(listOf(9L), res.deletedEmployeeIds)
        assertEquals(listOf(3L), res.deletedProductIds)
    }

    @Test
    fun `401 wird als abgelehnter Schluessel erkannt`() = runTest {
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"Geräteschlüssel unbekannt oder gesperrt"}"""))
        try {
            api().ping()
            fail("erwartet ApiException")
        } catch (e: ApiException) {
            assertTrue(e.unauthorized)
            assertEquals("Geräteschlüssel unbekannt oder gesperrt", e.message)
        }
    }

    @Test
    fun `Offline-Aktionen gehen mit Typ und ohne leere Felder zum Server`() = runTest {
        server.enqueue(
            MockResponse().setBody(
                """{"serverTimestamp":5,"operations":[{"opId":"op-1","status":"accepted","employeeId":6},
                   {"opId":"op-2","status":"conflict","error":"Karte gehört schon einem anderen Konto"}],
                   "employees":[{"id":6,"cards":[],"name":"Lena Schmidt","balanceCents":0,"hasPin":true,
                   "pinHash":"pbkdf2-sha256${'$'}50000${'$'}x${'$'}y","clientId":"c-1","updatedAt":4}]}""",
            ),
        )
        val res = api().sync(
            SyncRequest(
                1, listOf(SyncTransaction("t", null, "c-1", 3, 250, 2)), 0, 0,
                operations = listOf(
                    SyncOperation.Register("op-1", "c-1", "Lena Schmidt", "lena@example.org"),
                    SyncOperation.LinkCard("op-2", "A1B2", employeeClientId = "c-1"),
                    SyncOperation.SetPin("op-3", "hash", 9, employeeId = 6),
                ),
            ),
        )
        val body = server.takeRequest().body.readUtf8()
        assertTrue(body, body.contains("""{"type":"register","opId":"op-1","clientId":"c-1","name":"Lena Schmidt","email":"lena@example.org"}"""))
        assertTrue(body, body.contains("""{"type":"linkCard","opId":"op-2","cardUid":"A1B2","employeeClientId":"c-1"}"""))
        assertTrue(body, body.contains("""{"type":"setPin","opId":"op-3","pinHash":"hash","changedAt":9,"employeeId":6}"""))
        assertTrue(body, body.contains(""""employeeId":null,"employeeClientId":"c-1"""))
        assertEquals(listOf("accepted", "conflict"), res.operations.map { it.status })
        assertEquals("c-1", res.employees.single().clientId)
        assertTrue(res.employees.single().pinHash!!.startsWith("pbkdf2-sha256"))
    }

    @Test
    fun `Anmeldung mit alter PIN fragt den Server`() = runTest {
        server.enqueue(MockResponse().setBody("""{"id":6,"cards":[],"name":"Lena","balanceCents":0,"hasPin":true,"updatedAt":1}"""))
        api().login(6, LoginRequest("4711"))
        val login = server.takeRequest()
        assertEquals("/api/device/employees/6/login", login.path)
        assertEquals("""{"pin":"4711"}""", login.body.readUtf8())
    }

    @Test
    fun `Serveradresse wird vereinheitlicht`() {
        assertEquals("https://kiosk.example.org/api/", HttpKioskApi.normalizeBaseUrl("kiosk.example.org"))
        assertEquals("https://kiosk.example.org/api/", HttpKioskApi.normalizeBaseUrl("https://kiosk.example.org/"))
        assertEquals("http://10.0.0.5:3000/api/", HttpKioskApi.normalizeBaseUrl("http://10.0.0.5:3000/api/"))
    }

    @Test
    fun bildadresseAusServeradresse() {
        val path = "/api/images/products/7?v=123"
        for (server in listOf("kiosk.example.org", "https://kiosk.example.org/", "https://kiosk.example.org/api")) {
            assertEquals("https://kiosk.example.org/api/images/products/7?v=123", HttpKioskApi.absoluteUrl(server, path))
        }
        assertEquals(null, HttpKioskApi.absoluteUrl("https://kiosk.example.org", null))
        assertEquals(null, HttpKioskApi.absoluteUrl("", path))
    }
}
