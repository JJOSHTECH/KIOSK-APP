package com.kiosk.data

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

@Database(
    entities = [Employee::class, Card::class, Product::class, Category::class, Transaction::class, Operation::class, PinLockout::class],
    version = 8,
    exportSchema = true,
)
abstract class KioskDatabase : RoomDatabase() {
    abstract fun employeeDao(): EmployeeDao
    abstract fun cardDao(): CardDao
    abstract fun productDao(): ProductDao
    abstract fun categoryDao(): CategoryDao
    abstract fun transactionDao(): TransactionDao
    abstract fun operationDao(): OperationDao
    abstract fun pinLockoutDao(): PinLockoutDao

    companion object {
        fun create(context: Context): KioskDatabase =
            Room.databaseBuilder(context, KioskDatabase::class.java, "kiosk.db")
                .addMigrations(MIGRATION_1_2, MIGRATION_2_3, MIGRATION_3_4, MIGRATION_4_5, MIGRATION_5_6, MIGRATION_6_7, MIGRATION_7_8)
                .build()
    }
}

/**
 * 1.1 -> 1.2: Kunden hingen an genau einer Karte (uid als Schlüssel), jetzt Konto + Karten.
 * Offene Buchungen bleiben erhalten und zeigen danach auf die Konto-ID.
 */
val MIGRATION_1_2 = object : Migration(1, 2) {
    override fun migrate(db: SupportSQLiteDatabase) {
        MIGRATION_1_2_SQL.forEach(db::execSQL)
    }
}

// Die CREATE-Anweisungen entsprechen app/schemas/.../2.json (von Room erzeugt).
val MIGRATION_1_2_SQL = listOf(
    "CREATE TABLE IF NOT EXISTS `cards` (`uid` TEXT NOT NULL, `employee_id` INTEGER NOT NULL, PRIMARY KEY(`uid`))",
    "CREATE INDEX IF NOT EXISTS `index_cards_employee_id` ON `cards` (`employee_id`)",
    "INSERT INTO `cards` (`uid`, `employee_id`) SELECT `uid`, `server_id` FROM `employees`",

    "CREATE TABLE IF NOT EXISTS `transactions_new` (`id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, `client_id` TEXT NOT NULL, `employee_id` INTEGER NOT NULL, `product_id` INTEGER, `label` TEXT NOT NULL, `amount_cents` INTEGER NOT NULL, `timestamp` INTEGER NOT NULL, `status` TEXT NOT NULL, `server_id` INTEGER, `error` TEXT)",
    // Buchungen, deren Karte keinem bekannten Konto gehört, kann der Server ohnehin nicht zuordnen.
    "INSERT INTO `transactions_new` (`id`, `client_id`, `employee_id`, `product_id`, `label`, `amount_cents`, `timestamp`, `status`, `server_id`, `error`) " +
        "SELECT t.`id`, t.`client_id`, e.`server_id`, t.`product_id`, t.`label`, t.`amount_cents`, t.`timestamp`, t.`status`, t.`server_id`, t.`error` " +
        "FROM `transactions` t JOIN `employees` e ON e.`uid` = t.`employee_uid`",
    "DROP TABLE `transactions`",
    "ALTER TABLE `transactions_new` RENAME TO `transactions`",
    "CREATE UNIQUE INDEX IF NOT EXISTS `index_transactions_client_id` ON `transactions` (`client_id`)",
    "CREATE INDEX IF NOT EXISTS `index_transactions_employee_id` ON `transactions` (`employee_id`)",
    "CREATE INDEX IF NOT EXISTS `index_transactions_status` ON `transactions` (`status`)",

    "CREATE TABLE IF NOT EXISTS `employees_new` (`id` INTEGER NOT NULL, `name` TEXT NOT NULL, `balance_cents` INTEGER NOT NULL, `has_pin` INTEGER NOT NULL, `updated_at` INTEGER NOT NULL, PRIMARY KEY(`id`))",
    // updated_at = 0: beim nächsten Abgleich kommen alle Konten frisch vom Server (mit PIN-Status).
    "INSERT OR REPLACE INTO `employees_new` (`id`, `name`, `balance_cents`, `has_pin`, `updated_at`) SELECT `server_id`, `name`, `balance_cents`, 0, 0 FROM `employees`",
    "DROP TABLE `employees`",
    "ALTER TABLE `employees_new` RENAME TO `employees`",
)

/** 1.3 -> 1.4: PIN-Hash und Client-ID am Konto, Warteschlange für Offline-Aktionen, PIN-Sperre am Tablet. */
val MIGRATION_2_3 = object : Migration(2, 3) {
    override fun migrate(db: SupportSQLiteDatabase) {
        MIGRATION_2_3_SQL.forEach(db::execSQL)
    }
}

// Die CREATE-Anweisungen entsprechen app/schemas/.../3.json (von Room erzeugt).
val MIGRATION_2_3_SQL = listOf(
    "ALTER TABLE `employees` ADD COLUMN `pin_hash` TEXT",
    "ALTER TABLE `employees` ADD COLUMN `client_id` TEXT",
    "CREATE TABLE IF NOT EXISTS `operations` (`id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, `op_id` TEXT NOT NULL, `employee_id` INTEGER NOT NULL, `payload` TEXT NOT NULL, `created_at` INTEGER NOT NULL, `status` TEXT NOT NULL, `error` TEXT)",
    "CREATE UNIQUE INDEX IF NOT EXISTS `index_operations_op_id` ON `operations` (`op_id`)",
    "CREATE INDEX IF NOT EXISTS `index_operations_employee_id` ON `operations` (`employee_id`)",
    "CREATE INDEX IF NOT EXISTS `index_operations_status` ON `operations` (`status`)",
    "CREATE TABLE IF NOT EXISTS `pin_lockouts` (`employee_id` INTEGER NOT NULL, `failures` INTEGER NOT NULL, `locked_until` INTEGER NOT NULL, PRIMARY KEY(`employee_id`))",
)

/** 1.6 -> 1.7: Prüfsumme der E-Mail je Kunde (doppelte Adressen offline erkennen). */
val MIGRATION_3_4 = object : Migration(3, 4) {
    override fun migrate(db: SupportSQLiteDatabase) {
        MIGRATION_3_4_SQL.forEach(db::execSQL)
    }
}

val MIGRATION_3_4_SQL = listOf(
    "ALTER TABLE `employees` ADD COLUMN `email_hash` TEXT",
)

/** 1.7 -> 1.8: Produktbilder (Adresse je Produkt). */
val MIGRATION_4_5 = object : Migration(4, 5) {
    override fun migrate(db: SupportSQLiteDatabase) {
        MIGRATION_4_5_SQL.forEach(db::execSQL)
    }
}

val MIGRATION_4_5_SQL = listOf(
    "ALTER TABLE `products` ADD COLUMN `image_url` TEXT",
)

/** 1.8 -> 1.9: Produktkategorien. */
val MIGRATION_5_6 = object : Migration(5, 6) {
    override fun migrate(db: SupportSQLiteDatabase) {
        MIGRATION_5_6_SQL.forEach(db::execSQL)
    }
}

// Entspricht app/schemas/.../6.json (von Room erzeugt).
val MIGRATION_5_6_SQL = listOf(
    "ALTER TABLE `products` ADD COLUMN `category_id` INTEGER",
    "CREATE TABLE IF NOT EXISTS `categories` (`id` INTEGER NOT NULL, `name` TEXT NOT NULL, `sort_order` INTEGER NOT NULL, `image_url` TEXT, PRIMARY KEY(`id`))",
)

/** 1.9 -> 1.10: zuletzt gekaufte Produkte je Kunde (Kurzwahl). */
val MIGRATION_6_7 = object : Migration(6, 7) {
    override fun migrate(db: SupportSQLiteDatabase) {
        MIGRATION_6_7_SQL.forEach(db::execSQL)
    }
}

val MIGRATION_6_7_SQL = listOf(
    "ALTER TABLE `employees` ADD COLUMN `recent_products` TEXT",
)

/** 1.12 -> 1.13: ausverkaufte Produkte (Verkaufsraum leer) werden ausgegraut angezeigt. */
val MIGRATION_7_8 = object : Migration(7, 8) {
    override fun migrate(db: SupportSQLiteDatabase) {
        MIGRATION_7_8_SQL.forEach(db::execSQL)
    }
}

val MIGRATION_7_8_SQL = listOf(
    "ALTER TABLE `products` ADD COLUMN `sold_out` INTEGER NOT NULL DEFAULT 0",
)
