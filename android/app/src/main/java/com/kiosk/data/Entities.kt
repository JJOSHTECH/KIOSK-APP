package com.kiosk.data

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

/**
 * Kundenkonto, wie der Server es zuletzt gemeldet hat, plus was am Tablet noch nicht abgeglichen ist.
 * Am Tablet offline registrierte Konten haben bis zum Abgleich eine negative ID und ihre [clientId].
 */
@Entity(tableName = "employees")
data class Employee(
    @PrimaryKey val id: Long,                          // Server-ID, negativ = nur am Tablet
    val name: String,
    /** Vom Server bestätigtes Guthaben, ohne die noch nicht abgeglichenen Buchungen dieses Tablets. */
    @ColumnInfo(name = "balance_cents") val balanceCents: Long,
    /** Konto ist mit PIN geschützt: anmelden ohne Karte und weitere Karten nur mit PIN. */
    @ColumnInfo(name = "has_pin") val hasPin: Boolean,
    @ColumnInfo(name = "updated_at") val updatedAt: Long,
    /** PBKDF2-Hash der PIN, damit das Tablet sie offline prüfen kann. Null bei alten PINs (nur online prüfbar). */
    @ColumnInfo(name = "pin_hash") val pinHash: String? = null,
    /** UUID, unter der ein am Tablet angelegtes Konto beim Server ankommt. */
    @ColumnInfo(name = "client_id") val clientId: String? = null,
    /** Prüfsumme der E-Mail (siehe EmailHash), damit doppelte Adressen offline auffallen. */
    @ColumnInfo(name = "email_hash") val emailHash: String? = null,
    /** Zuletzt gekaufte Produkte (vom Server, alle Wege), neuestes zuerst, als "id,id,…". */
    @ColumnInfo(name = "recent_products") val recentProducts: String? = null,
) {
    val recentProductIds: List<Long> get() = recentProducts?.split(',')?.mapNotNull { it.toLongOrNull() } ?: emptyList()

    val isLocalOnly get() = id < 0
}

/** NFC-Karte und das Konto, zu dem sie gehört. */
@Entity(tableName = "cards", indices = [Index("employee_id")])
data class Card(
    @PrimaryKey val uid: String,                       // Hex in Großbuchstaben
    @ColumnInfo(name = "employee_id") val employeeId: Long,
)

@Entity(tableName = "products")
data class Product(
    @PrimaryKey val id: Long,                          // Server-ID
    val name: String,
    @ColumnInfo(name = "price_cents") val priceCents: Long,
    @ColumnInfo(name = "updated_at") val updatedAt: Long,
    /** Bild relativ zum Server (/api/images/products/…?v=…), null = keins. */
    @ColumnInfo(name = "image_url") val imageUrl: String? = null,
    /** Kategorie (Server-ID), null = ohne. */
    @ColumnInfo(name = "category_id") val categoryId: Long? = null,
    /** Ab 1.13: Verkaufsraum laut Bestand leer - ausgegraut mit „Ausverkauft“, aber kaufbar. */
    @ColumnInfo(name = "sold_out", defaultValue = "0") val soldOut: Boolean = false,
)

/** Produktkategorie mit Symbol; kommt bei jedem Abgleich vollständig. */
@Entity(tableName = "categories")
data class Category(
    @PrimaryKey val id: Long,
    val name: String,
    @ColumnInfo(name = "sort_order") val sortOrder: Int,
    @ColumnInfo(name = "image_url") val imageUrl: String? = null,
)

enum class TxStatus { PENDING, SYNCED, REJECTED }

/**
 * Eine Buchung am Tablet (Outbox). amountCents positiv = Kauf, negativ = Aufladung.
 * PENDING-Buchungen sind im angezeigten Guthaben schon abgezogen und warten auf den Abgleich.
 */
@Entity(
    tableName = "transactions",
    indices = [Index(value = ["client_id"], unique = true), Index("employee_id"), Index("status")],
)
data class Transaction(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    @ColumnInfo(name = "client_id") val clientId: String,
    @ColumnInfo(name = "employee_id") val employeeId: Long,
    @ColumnInfo(name = "product_id") val productId: Long?,
    /** Name zum Zeitpunkt der Buchung, für die Anzeige auch nach Löschen des Produkts. */
    val label: String,
    @ColumnInfo(name = "amount_cents") val amountCents: Long,
    val timestamp: Long,
    val status: TxStatus = TxStatus.PENDING,
    @ColumnInfo(name = "server_id") val serverId: Long? = null,
    val error: String? = null,
)

enum class OpStatus { PENDING, REJECTED }

/**
 * Am Tablet erledigt, beim Server noch nicht angekommen: Registrierung, Karte verbinden, PIN setzen.
 * [payload] ist die fertige [com.kiosk.network.SyncOperation] als JSON. Angenommene Operationen werden gelöscht.
 */
@Entity(
    tableName = "operations",
    indices = [Index(value = ["op_id"], unique = true), Index("employee_id"), Index("status")],
)
data class Operation(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    @ColumnInfo(name = "op_id") val opId: String,
    /** Lokale Konto-ID, um offene Änderungen eines Kontos zu finden. */
    @ColumnInfo(name = "employee_id") val employeeId: Long,
    val payload: String,
    @ColumnInfo(name = "created_at") val createdAt: Long,
    val status: OpStatus = OpStatus.PENDING,
    val error: String? = null,
)

/** Falsche PINs an diesem Tablet: nach fünf ist das Konto hier 15 Minuten gesperrt. */
@Entity(tableName = "pin_lockouts")
data class PinLockout(
    @PrimaryKey @ColumnInfo(name = "employee_id") val employeeId: Long,
    val failures: Int,
    @ColumnInfo(name = "locked_until") val lockedUntil: Long,
)
