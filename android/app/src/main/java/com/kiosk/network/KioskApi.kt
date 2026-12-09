package com.kiosk.network

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.util.concurrent.TimeUnit

/** Konto: Server-ID, oder solange es nur am Tablet existiert, seine UUID. */
@Serializable
data class SyncTransaction(
    val clientId: String,
    val employeeId: Long?,
    val employeeClientId: String? = null,
    val productId: Long?,
    val amountCents: Long,
    val timestamp: Long,
)

/** Am Tablet offline erledigt, wird beim Abgleich nachgereicht (Server: SyncOperationSchema). */
@Serializable
sealed class SyncOperation {
    abstract val opId: String

    @Serializable
    @SerialName("register")
    data class Register(override val opId: String, val clientId: String, val name: String, val email: String) : SyncOperation()

    @Serializable
    @SerialName("linkCard")
    data class LinkCard(
        override val opId: String,
        val cardUid: String,
        val employeeId: Long? = null,
        val employeeClientId: String? = null,
    ) : SyncOperation()

    @Serializable
    @SerialName("setPin")
    data class SetPin(
        override val opId: String,
        val pinHash: String,
        val changedAt: Long,
        val employeeId: Long? = null,
        val employeeClientId: String? = null,
    ) : SyncOperation()
}

@Serializable
data class SyncRequest(
    val clientTimestamp: Long,
    val transactions: List<SyncTransaction>,
    val lastEmployeeSync: Long,
    val lastProductSync: Long,
    val operations: List<SyncOperation> = emptyList(),
)

@Serializable
data class TxResult(val clientId: String, val serverId: Long? = null, val status: String, val error: String? = null)

/** status: accepted, conflict (Server-Stand gilt und kommt mit) oder rejected. */
@Serializable
data class OpResult(val opId: String, val status: String, val error: String? = null, val employeeId: Long? = null)

@Serializable
data class EmployeeDto(
    val id: Long,
    val name: String,
    val balanceCents: Long,
    val updatedAt: Long,
    val cards: List<String> = emptyList(),
    val hasPin: Boolean = false,
    val pinHash: String? = null,
    val clientId: String? = null,
    val emailHash: String? = null,
    val recentProductIds: List<Long> = emptyList(),
)

@Serializable
data class LoginRequest(val pin: String? = null)

@Serializable
data class ProductDto(val id: Long, val name: String, val priceCents: Long, val updatedAt: Long, val imageUrl: String? = null, val categoryId: Long? = null, val soldOut: Boolean = false)

@Serializable
data class CategoryDto(val id: Long, val name: String, val sortOrder: Int = 0, val imageUrl: String? = null)

@Serializable
data class SyncResponse(
    val serverTimestamp: Long,
    val transactions: List<TxResult> = emptyList(),
    val operations: List<OpResult> = emptyList(),
    val employees: List<EmployeeDto> = emptyList(),
    val products: List<ProductDto> = emptyList(),
    val deletedEmployeeIds: List<Long> = emptyList(),
    val deletedProductIds: List<Long> = emptyList(),
    /** Ab Server mit Einstellungen; fehlt bei älteren Servern. */
    val texts: TabletTexts? = null,
    /** Salz der E-Mail-Prüfsummen (ab Server 1.7). */
    val emailHashSalt: String? = null,
    /** Alle Kategorien (ab Server 1.9); null = älterer Server, Liste am Tablet nicht anfassen. */
    val categories: List<CategoryDto>? = null,
    /** Erfolge aller Kunden, immer vollständig: Kunden-id -> Liste (ab neuerem Server, App ab 1.17). */
    val achievements: Map<String, List<AchievementDto>>? = null,
)

/** Ein Erfolg eines Kunden (Regeln: docs/ERFOLGE.md); productId bei Spitzenreitern (Bild). */
@Serializable
data class AchievementDto(
    val key: String,
    val kind: String,
    val title: String,
    val detail: String = "",
    val productId: Long? = null,
)

/** Texte am Tablet, in der Admin-Oberfläche einstellbar. */
@Serializable
data class TabletTexts(
    val cardTerm: String? = null,
    val cardGender: String? = null,
    /** Schrift am Karten-Pfeil; fehlt = Begriff + "hier" (ab App 1.20). */
    val cardArrowText: String? = null,
    val kioskName: String? = null,
    /** Warenkorb: automatisch kaufen nach … Sekunden (0 = nie). */
    val cartSeconds: Int? = null,
    /** Kunde nach … Sekunden ohne Bedienung abmelden. */
    val sessionSeconds: Int? = null,
    /** Pfeil zur Kartenposition: none, left, right, top, bottom (ab neuerem Server). */
    val cardArrow: String? = null,
    /** Ausverkaufte Produkte: inline, start, end, hide (ab neuerem Server, App ab 1.14). */
    val soldOutPlacement: String? = null,
    /** Bestseller: meistverkauft der letzten 30 Tage über alle Kunden, meistverkauftes zuerst (ab neuerem Server, App ab 1.16). */
    val bestsellerProductIds: List<Long>? = null,
)

@Serializable
data class PingResponse(val deviceId: Long, val name: String, val serverTimestamp: Long)

/** Fehler vom Server; [unauthorized] heißt: Geräteschlüssel falsch oder Tablet gesperrt. */
class ApiException(val code: Int, message: String) : IOException(message) {
    val unauthorized get() = code == 401
}

interface KioskApi {
    suspend fun ping(): PingResponse
    suspend fun sync(request: SyncRequest): SyncResponse
    /** Nur noch für PINs aus 1.2/1.3, die das Tablet nicht selbst prüfen kann; der Server schreibt sie dabei um. */
    suspend fun login(employeeId: Long, request: LoginRequest): EmployeeDto
}

class HttpKioskApi(
    baseUrl: String,
    private val deviceKey: String,
    private val client: OkHttpClient = defaultClient,
) : KioskApi {
    private val apiBase = normalizeBaseUrl(baseUrl)

    override suspend fun ping(): PingResponse = call(Request.Builder().url(apiBase + "device/ping").get())

    override suspend fun sync(request: SyncRequest): SyncResponse = call(
        Request.Builder().url(apiBase + "device/sync")
            .post(json.encodeToString(request).toRequestBody(JSON_TYPE)),
    )

    override suspend fun login(employeeId: Long, request: LoginRequest): EmployeeDto = call(
        Request.Builder().url(apiBase + "device/employees/$employeeId/login")
            .post(json.encodeToString(request).toRequestBody(JSON_TYPE)),
    )

    private suspend inline fun <reified T> call(builder: Request.Builder): T = withContext(Dispatchers.IO) {
        val request = builder.header("Authorization", "Bearer $deviceKey").header("Accept", "application/json").build()
        client.newCall(request).execute().use { res ->
            val body = res.body?.string().orEmpty()
            if (!res.isSuccessful) {
                val msg = runCatching { json.decodeFromString<ErrorBody>(body).error }.getOrNull()
                throw ApiException(res.code, msg ?: "HTTP ${res.code}")
            }
            json.decodeFromString<T>(body)
        }
    }

    @Serializable
    private data class ErrorBody(val error: String? = null)

    companion object {
        private val JSON_TYPE = "application/json".toMediaType()
        val json = Json { ignoreUnknownKeys = true }
        private val defaultClient = OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .build()

        /** "kiosk.example.org" oder "https://kiosk.example.org/" -> "https://kiosk.example.org/api/" */
        /** Bildadresse vom Server (beginnt mit /api/…) zur vollen URL machen. */
        fun absoluteUrl(serverUrl: String, path: String?): String? {
            if (path.isNullOrBlank() || serverUrl.isBlank()) return null
            return try { java.net.URI(normalizeBaseUrl(serverUrl)).resolve(path).toString() } catch (e: IllegalArgumentException) { null }
        }

        fun normalizeBaseUrl(input: String): String {
            var url = input.trim().trimEnd('/')
            if (!url.startsWith("http://") && !url.startsWith("https://")) url = "https://$url"
            if (!url.endsWith("/api")) url += "/api"
            return "$url/"
        }
    }
}
