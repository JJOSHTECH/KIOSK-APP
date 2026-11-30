package com.kiosk.data

import androidx.room.Dao
import androidx.room.Query
import androidx.room.Upsert
import kotlinx.coroutines.flow.Flow

@Dao
interface EmployeeDao {
    @Query("SELECT * FROM employees WHERE id = :id")
    suspend fun byId(id: Long): Employee?

    @Query("SELECT e.* FROM employees e JOIN cards c ON c.employee_id = e.id WHERE c.uid = :uid")
    suspend fun byCard(uid: String): Employee?

    @Query("SELECT * FROM employees WHERE client_id = :clientId AND id < 0")
    suspend fun localByClientId(clientId: String): Employee?

    /** Nächste freie ID für ein Konto, das es bisher nur am Tablet gibt. */
    @Query("SELECT MIN(COALESCE(MIN(id), 0), 0) - 1 FROM employees")
    suspend fun nextLocalId(): Long

    @Query("SELECT EXISTS(SELECT 1 FROM employees WHERE email_hash = :hash)")
    suspend fun emailHashExists(hash: String): Boolean

    @Query("UPDATE employees SET pin_hash = :pinHash, has_pin = 1 WHERE id = :id")
    suspend fun setPinHash(id: Long, pinHash: String)

    @Query("SELECT * FROM employees WHERE id = :id")
    fun observe(id: Long): Flow<Employee?>

    @Query("SELECT * FROM employees ORDER BY name COLLATE NOCASE")
    fun observeAll(): Flow<List<Employee>>

    @Upsert
    suspend fun upsert(employees: List<Employee>)

    @Query("DELETE FROM employees WHERE id IN (:ids)")
    suspend fun delete(ids: List<Long>)

    @Query("SELECT COUNT(*) FROM employees")
    fun count(): Flow<Int>

    @Query("DELETE FROM employees")
    suspend fun deleteAll()
}

@Dao
interface CardDao {
    @Upsert
    suspend fun upsert(cards: List<Card>)

    @Query("DELETE FROM cards WHERE employee_id IN (:employeeIds)")
    suspend fun deleteForEmployees(employeeIds: List<Long>)

    @Query("DELETE FROM cards WHERE uid IN (:uids)")
    suspend fun delete(uids: List<String>)

    @Query("UPDATE cards SET employee_id = :to WHERE employee_id = :from")
    suspend fun reassign(from: Long, to: Long)

    @Query("DELETE FROM cards")
    suspend fun deleteAll()
}

@Dao
interface ProductDao {
    @Query("SELECT * FROM products ORDER BY name COLLATE NOCASE")
    fun observeAll(): Flow<List<Product>>

    @Upsert
    suspend fun upsert(products: List<Product>)

    @Query("DELETE FROM products WHERE id IN (:ids)")
    suspend fun delete(ids: List<Long>)

    @Query("DELETE FROM products")
    suspend fun deleteAll()
}

@Dao
interface CategoryDao {
    @Query("SELECT * FROM categories ORDER BY sort_order, name COLLATE NOCASE")
    fun observeAll(): Flow<List<Category>>

    @Query("DELETE FROM categories")
    suspend fun deleteAll()

    @Upsert
    suspend fun upsert(categories: List<Category>)
}

@Dao
interface TransactionDao {
    @androidx.room.Insert
    suspend fun insert(tx: Transaction): Long

    @Query("SELECT * FROM transactions WHERE status = 'PENDING' ORDER BY timestamp LIMIT :limit")
    suspend fun pending(limit: Int): List<Transaction>

    @Query("SELECT COUNT(*) FROM transactions WHERE status = 'PENDING'")
    fun observePendingCount(): Flow<Int>

    @Query("SELECT COALESCE(SUM(amount_cents), 0) FROM transactions WHERE status = 'PENDING' AND employee_id = :employeeId")
    fun observePendingSum(employeeId: Long): Flow<Long>

    @Query("SELECT COALESCE(SUM(amount_cents), 0) FROM transactions WHERE status = 'PENDING' AND employee_id = :employeeId")
    suspend fun pendingSum(employeeId: Long): Long

    @Query("SELECT * FROM transactions WHERE employee_id = :employeeId ORDER BY timestamp DESC LIMIT :limit")
    fun observeRecent(employeeId: Long, limit: Int): Flow<List<Transaction>>

    @Query("UPDATE transactions SET status = 'SYNCED', server_id = :serverId, error = NULL WHERE client_id = :clientId")
    suspend fun markSynced(clientId: String, serverId: Long?)

    @Query("UPDATE transactions SET status = 'REJECTED', error = :error WHERE client_id = :clientId")
    suspend fun markRejected(clientId: String, error: String?)

    @Query("DELETE FROM transactions WHERE status != 'PENDING' AND timestamp < :before")
    suspend fun deleteSettledBefore(before: Long)

    @Query("UPDATE transactions SET employee_id = :to WHERE employee_id = :from")
    suspend fun reassign(from: Long, to: Long)
}

@Dao
interface OperationDao {
    @androidx.room.Insert
    suspend fun insert(op: Operation): Long

    @Query("SELECT * FROM operations WHERE status = 'PENDING' ORDER BY id LIMIT :limit")
    suspend fun pending(limit: Int): List<Operation>

    @Query("SELECT DISTINCT employee_id FROM operations WHERE status = 'PENDING'")
    suspend fun pendingEmployeeIds(): List<Long>

    @Query("SELECT COUNT(*) FROM operations WHERE status = 'PENDING'")
    fun observePendingCount(): Flow<Int>

    @Query("DELETE FROM operations WHERE op_id IN (:opIds)")
    suspend fun delete(opIds: List<String>)

    @Query("UPDATE operations SET status = 'REJECTED', error = :error WHERE op_id = :opId")
    suspend fun markRejected(opId: String, error: String?)

    @Query("UPDATE operations SET employee_id = :to WHERE employee_id = :from")
    suspend fun reassign(from: Long, to: Long)

    @Query("DELETE FROM operations WHERE status = 'REJECTED' AND created_at < :before")
    suspend fun deleteRejectedBefore(before: Long)
}

@Dao
interface PinLockoutDao {
    @Query("SELECT * FROM pin_lockouts WHERE employee_id = :employeeId")
    suspend fun get(employeeId: Long): PinLockout?

    @Upsert
    suspend fun upsert(lockout: PinLockout)

    @Query("DELETE FROM pin_lockouts WHERE employee_id = :employeeId")
    suspend fun clear(employeeId: Long)

    @Query("UPDATE pin_lockouts SET employee_id = :to WHERE employee_id = :from")
    suspend fun reassign(from: Long, to: Long)
}
