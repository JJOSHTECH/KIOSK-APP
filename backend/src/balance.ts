// Guthaben aus den Buchungen (Betriebsmodi-Konzept, Grundsatz 5.5 – Vorbereitung für Active-Active).
// Guthaben = minus Summe aller Buchungen (Kauf positiv, Aufladung negativ). Ein Storno ist seit 2c eine eigene
// Gegenbuchung (Quelle 'storno', reverses_id), die den Betrag aufhebt; Buchungen werden nie geändert.
// employees.balance_cents ist nur noch Zwischenspeicher: Jede Stelle, die Buchungen anlegt oder storniert,
// ruft danach refreshBalance auf, statt den Wert hoch- oder herunterzuzählen.
import type { Pool, PoolClient } from 'pg';

type Db = Pool | PoolClient;

/** SQL-Ausdruck: berechnetes Guthaben des Kunden mit der ID `employeeId` (Spalte oder Parameter). */
export const computedBalanceSql = (employeeId: string) =>
  `-COALESCE((SELECT SUM(t.amount_cents) FROM transactions t WHERE t.employee_id = ${employeeId}), 0)`;

/** SQL-Bedingung: Buchung `t` ist weder selbst ein Storno noch storniert (für Umsatz, Kurzwahl, Listen). */
export const liveTransactionSql = (t: string) =>
  `${t}.reverses_id IS NULL AND NOT EXISTS (SELECT 1 FROM transactions g WHERE g.reverses_id = ${t}.id)`;

/**
 * Setzt den Zwischenspeicher eines Kunden auf das berechnete Guthaben und liefert es.
 * Muss in der Datenbank-Transaktion laufen, die die Buchung angelegt hat. Die Kundenzeile wird zuerst in
 * einer eigenen Anweisung gesperrt: So sieht die Summe danach auch Buchungen, die eine gleichzeitige
 * Transaktion inzwischen festgeschrieben hat (READ COMMITTED nimmt je Anweisung einen neuen Stand).
 */
export async function refreshBalance(db: Db, employeeId: number | string): Promise<number> {
  await db.query('SELECT 1 FROM employees WHERE id = $1 FOR UPDATE', [employeeId]);
  const { rows } = await db.query<{ balance_cents: string }>(
    `UPDATE employees e SET balance_cents = ${computedBalanceSql('e.id')} WHERE e.id = $1 RETURNING balance_cents`,
    [employeeId]
  );
  return Number(rows[0]?.balance_cents ?? 0);
}

/** Kunden, deren Zwischenspeicher nicht zum berechneten Guthaben passt (sollte leer sein). */
export async function balanceMismatches(db: Db) {
  const { rows } = await db.query<{ id: string; stored: string; computed: string }>(
    `SELECT e.id, e.balance_cents AS stored, ${computedBalanceSql('e.id')} AS computed FROM employees e
     WHERE e.balance_cents <> ${computedBalanceSql('e.id')} ORDER BY e.id`
  );
  return rows.map((r) => ({ id: Number(r.id), stored: Number(r.stored), computed: Number(r.computed) }));
}
