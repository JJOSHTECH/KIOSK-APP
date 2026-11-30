import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { refreshBalance } from './balance.js';
import { ClockDriftError, hlcReceive, HLC_PATTERN, nodeId } from './hlc.js';
import { refreshStockFromMovements } from './inventory.js';

/**
 * Abgleich Active-Active (Protokoll v2), Betriebsmodi-Konzept Abschnitt 3. Hier: Einträge des Änderungsprotokolls
 * (change_log) für den Versand an einen anderen Knoten aufbereiten (exportChanges, 3a) und empfangene Einträge
 * übernehmen (importChanges, 3b).
 *
 * Im Protokoll stehen Verweise als örtliche ids (employee_id = 17). Die gelten nur auf diesem Knoten. Für den
 * Versand werden sie in die globale uuid des Ziels übersetzt; der Empfänger übersetzt zurück in seine ids.
 * Die Spaltennamen bleiben, nur der Wert wird zur uuid (bzw. null).
 */

/** Abgeglichene Tabellen: globaler Schlüssel und Verweise (Spalte → Zieltabelle). */
export const REPLICATED_TABLES: Record<string, { key: string; refs: Record<string, string> }> = {
  employees: { key: 'uuid', refs: {} },
  products: { key: 'uuid', refs: { category_id: 'categories' } },
  categories: { key: 'uuid', refs: {} },
  admin_users: { key: 'uuid', refs: {} },
  transactions: {
    key: 'uuid',
    refs: { employee_id: 'employees', product_id: 'products', admin_user_id: 'admin_users', cancelled_by: 'admin_users', reverses_id: 'transactions' },
  },
  stock_movements: {
    key: 'uuid',
    refs: { product_id: 'products', transaction_id: 'transactions', purchase_item_id: 'purchase_items', admin_user_id: 'admin_users' },
  },
  purchases: { key: 'uuid', refs: { admin_user_id: 'admin_users' } },
  purchase_items: { key: 'uuid', refs: { purchase_id: 'purchases', product_id: 'products' } },
  product_cost_log: { key: 'uuid', refs: { product_id: 'products', purchase_item_id: 'purchase_items', admin_user_id: 'admin_users' } },
  payment_reminders: { key: 'uuid', refs: { employee_id: 'employees', admin_user_id: 'admin_users' } },
  cards: { key: 'uid', refs: { employee_id: 'employees' } },
  settings: { key: 'key', refs: {} },
};

/**
 * Verweise auf Geräte gehen nicht mit: Geräte gibt es nur am Server (5.2), das Tablet kennt nur sich selbst.
 * Der Server setzt beim Empfang das sendende Gerät ein (Abschnitt 3b).
 */
export const LOCAL_ONLY_COLUMNS: Record<string, string[]> = {
  employees: ['registered_by_device'],
  transactions: ['device_id'],
  cards: ['device_id'],
};

/**
 * Spalten, die das Änderungsprotokoll nicht erfasst (Trigger-Argumente in schema.sql, Abschnitt 2f): Schlüssel,
 * Zwischenspeicher und rein örtlicher Zustand. Sie dürfen beim Empfang nicht vorkommen.
 */
export const NOT_LOGGED_COLUMNS: Record<string, string[]> = {
  employees: ['balance_cents', 'pin_failures', 'pin_locked_until'],
  products: ['stock', 'stock_shelf', 'stock_alert_at'],
  admin_users: ['last_login_at'],
};
const ALWAYS_SKIPPED = ['id', 'uuid', 'updated_at'];

export interface WireChange {
  seq: number;
  hlc: string;
  table: string;
  key: string;
  op: 'I' | 'U' | 'D';
  data: Record<string, unknown> | null;
}

interface LogRow {
  seq: string;
  hlc: string;
  tbl: string;
  row_key: string;
  op: 'I' | 'U' | 'D';
  data: Record<string, unknown> | null;
}

/**
 * Einträge nach afterSeq, höchstens limit, mit Verweisen als uuid. lastSeq = seq des letzten Eintrags (bzw.
 * afterSeq, wenn keiner kam); der Empfänger fragt beim nächsten Mal ab dort.
 *
 * Verweist ein Eintrag auf einen Datensatz, den es hier nicht mehr gibt (endgültig gelöscht), wird der Verweis null.
 */
export async function exportChanges(db: Pool | PoolClient, afterSeq: number, limit = 500): Promise<{ changes: WireChange[]; lastSeq: number }> {
  const { rows } = await db.query<LogRow>(
    'SELECT seq, hlc, tbl, row_key, op, data FROM change_log WHERE seq > $1 ORDER BY seq LIMIT $2',
    [afterSeq, limit],
  );

  // Alle örtlichen ids je Zieltabelle sammeln und mit einer Abfrage je Tabelle übersetzen.
  const wanted = new Map<string, Set<number>>();
  for (const r of rows) {
    const refs = REPLICATED_TABLES[r.tbl]?.refs ?? {};
    for (const [col, target] of Object.entries(refs)) {
      const v = r.data?.[col];
      if (v === null || v === undefined) continue;
      if (!wanted.has(target)) wanted.set(target, new Set());
      wanted.get(target)!.add(Number(v));
    }
  }
  const uuidOf = new Map<string, Map<number, string>>();
  for (const [target, ids] of wanted) {
    // target stammt aus REPLICATED_TABLES, nie aus Eingaben.
    const res = await db.query<{ id: string; uuid: string }>(`SELECT id, uuid FROM ${target} WHERE id = ANY($1::bigint[])`, [[...ids]]);
    uuidOf.set(target, new Map(res.rows.map((x) => [Number(x.id), x.uuid])));
  }

  const changes = rows.map((r): WireChange => {
    let data = r.data;
    if (data) {
      data = { ...data };
      for (const col of LOCAL_ONLY_COLUMNS[r.tbl] ?? []) delete data[col];
      for (const [col, target] of Object.entries(REPLICATED_TABLES[r.tbl]?.refs ?? {})) {
        if (!(col in data)) continue;
        const v = data[col];
        data[col] = v === null || v === undefined ? null : uuidOf.get(target)?.get(Number(v)) ?? null;
      }
      // Ein U, das nur örtliche Spalten änderte, trägt nach dem Entfernen nichts mehr.
      if (r.op === 'U' && Object.keys(data).length === 0) data = null;
    }
    return { seq: Number(r.seq), hlc: r.hlc, table: r.tbl, key: r.row_key, op: r.op, data };
  });
  // Leere Änderungen (s. o.) nicht verschicken, aber lastSeq trotzdem weiterrücken.
  const lastSeq = rows.length ? Number(rows[rows.length - 1].seq) : afterSeq;
  return { changes: changes.filter((c) => !(c.op === 'U' && c.data === null)), lastSeq };
}

/** Eine empfangene Änderung passt nicht zu diesem Knoten (unbekannte Tabelle/Spalte, Verweis ins Leere …). */
export class ReplicationError extends Error {}

export interface ImportResult {
  /** Änderungen, die hier etwas bewirkt haben (ganz oder für einzelne Felder). */
  applied: number;
  /** Schon bekannt oder hier jünger überschrieben (oder zurückgestellt, siehe deferred). */
  skipped: number;
  /** seq der Einträge, die wegen Uhrvorlaufs des Senders nicht übernommen wurden (nur mit deferDrifted). */
  deferred: number[];
  /** Mindestens ein Stempel des Senders lag mehr als 5 min vor der eigenen Uhr. */
  clockDrift: boolean;
  /** Karten, die beide Knoten gleichzeitig verschiedenen Konten zugeordnet hatten (Hinweis in card_conflicts). */
  cardConflicts: number;
}

/**
 * Bewegungen, die auch bei falsch gehender Uhr des Senders angenommen werden (Grundsatz 5.3: Verkäufe laufen
 * weiter). Nur Tabellen, deren Zeilen nicht nachträglich geändert oder gelöscht werden: Einkäufe und Mahnungen
 * werden gelöscht bzw. geändert, ein Eintrag mit falschem Stempel könnte dort eine spätere Änderung verdrängen.
 */
export const DRIFT_TOLERANT_TABLES = new Set(['transactions', 'stock_movements']);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;

/**
 * Empfangene Änderungen eines anderen Knotens übernehmen (Abschnitt 3b), alle in einer Datenbank-Transaktion:
 * Geht eine schief, bleibt alles beim Alten und der Sender schickt sie beim nächsten Abgleich wieder.
 *
 * - Verweise kommen als uuid und werden in örtliche ids übersetzt. Ein Verweis auf einen hier unbekannten
 *   Datensatz ist ein Fehler (der Sender schickt in seq-Reihenfolge, das Ziel kommt also immer vorher).
 * - Je Feld gewinnt der jüngste Stand (Grundsatz 5.1.3): Ein Feld wird nur übernommen, wenn hier keine Änderung
 *   dieses Felds mit gleichem oder jüngerem Stempel protokolliert ist. Felder ohne Eintrag gelten als älter.
 * - Übernommene Änderungen landen mit dem fremden Stempel im eigenen Protokoll (SET LOCAL kiosk.hlc). Darum ist
 *   der Empfang idempotent: Dieselbe Änderung ein zweites Mal findet ihren eigenen Stempel und verliert.
 * - Bewegungen (Buchungen, Lagerbewegungen …) werden nie geändert, kommen also nur als I. Eine Buchung, deren
 *   client_id es hier schon gibt (über den alten Abgleich angekommen), wird nicht doppelt angelegt.
 * - Endgültiges Löschen (D: Karten, Einkäufe, Mahnungen; Abschnitt 3d) gewinnt gegen gleichzeitige Änderungen:
 *   Ein U zu einem hier gelöschten Datensatz wird übergangen, ein D löscht auch, wenn hier jüngere U stehen. Nur
 *   eine jüngere Neuanlage (I mit demselben Schlüssel, z. B. die Karte wird wieder vergeben) gewinnt gegen das D.
 *   So kommen beide Knoten zum selben Ergebnis, egal in welcher Reihenfolge.
 * - Markiert Gelöschtes (deleted_at: Kunden, Produkte, Kategorien) ist ein gewöhnliches Feld: Eine Änderung
 *   anderer Felder belebt nicht wieder, Wiederherstellen ist deleted_at = NULL mit jüngerem Stempel.
 * - Verweise auf Geräte setzt der Empfänger: beim Anlegen deviceId (das sendende Tablet), sonst null.
 * - Danach werden Guthaben und Bestand der betroffenen Kunden und Produkte neu berechnet.
 *
 * Uhr des Senders (Grundsatz 5.3, Abschnitt 3d): Ein Stempel darf höchstens 5 min vor der eigenen Uhr liegen.
 * - Neue Buchungen und Lagerbewegungen (DRIFT_TOLERANT_TABLES, nur I) werden trotzdem übernommen, aber mit
 *   eigenem Stempel. So gelangt der falsche Stempel nicht ins Protokoll und nicht weiter an andere Knoten.
 * - Alles andere ist ein ClockDriftError; mit deferDrifted wird der Eintrag stattdessen zurückgestellt (seq in
 *   deferred), der Sender schickt ihn wieder, wenn seine Uhr stimmt. Ebenso zurückgestellt werden Einträge, die
 *   einen zurückgestellten Datensatz betreffen oder auf ihn verweisen (z. B. Verkauf eines neuen Produkts).
 *
 * Karten (Regel 5.2, Abschnitt 3d): Eine Karte gehört genau einem Konto. Kommt eine Zuordnung zu einem anderen
 * Konto als hier, gilt sie als Nachfolger, wenn das Konto hier gelöscht ist und das Löschen älter ist als die
 * Zuordnung (so wandert eine Karte auch heute: nur von gelöschten Konten weg). Sonst haben beide Knoten die Karte
 * gleichzeitig vergeben: Die frühere Zuordnung gewinnt (kleinerer Stempel; eine Zuordnung ohne Protokolleintrag
 * ist älter als alles), und card_conflicts hält einen Hinweis für die Verwaltung fest. Beide Seiten kommen so zum
 * selben Ergebnis, egal in welcher Reihenfolge sie die Einträge sehen.
 *
 * Die Sonderregel für E-Mail-Adressen folgt in 3d (wartet auf JJOSHTECHs Entscheidung).
 */
export async function importChanges(
  pool: Pool,
  changes: WireChange[],
  opts: { deviceId?: number | null; deferDrifted?: boolean } = {}
): Promise<ImportResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await importInTransaction(client, changes, opts.deviceId ?? null, opts.deferDrifted ?? false);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

async function importInTransaction(db: PoolClient, changes: WireChange[], deviceId: number | null, deferDrifted: boolean): Promise<ImportResult> {
  const allowedOf = new Map<string, Set<string>>();
  const allowedColumns = async (tbl: string) => {
    if (!allowedOf.has(tbl)) {
      const { rows } = await db.query<{ c: string }>(
        `SELECT column_name AS c FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`, [tbl]
      );
      const skip = new Set([...ALWAYS_SKIPPED, ...(NOT_LOGGED_COLUMNS[tbl] ?? []), ...(LOCAL_ONLY_COLUMNS[tbl] ?? [])]);
      allowedOf.set(tbl, new Set(rows.map((r) => r.c).filter((c) => !skip.has(c))));
    }
    return allowedOf.get(tbl)!;
  };
  const idOf = new Map<string, number>(); // 'tabelle/uuid' → örtliche id
  const localId = async (target: string, uuid: string): Promise<number> => {
    const k = `${target}/${uuid}`;
    if (!idOf.has(k)) {
      if (!UUID_PATTERN.test(uuid)) throw new ReplicationError(`Verweis auf ${target} ist keine uuid: ${uuid}`);
      const { rows } = await db.query<{ id: string }>(`SELECT id FROM ${q(target)} WHERE uuid = $1`, [uuid]);
      if (!rows[0]) throw new ReplicationError(`Verweis auf unbekannten Datensatz ${target} ${uuid}`);
      idOf.set(k, Number(rows[0].id));
    }
    return idOf.get(k)!;
  };

  const employees = new Set<number>();
  const products = new Set<number>();
  let applied = 0;
  const deferred: number[] = [];
  const deferredRows = new Set<string>(); // 'tabelle/schlüssel' zurückgestellter Datensätze
  let clockDrift = false;
  let cardConflicts = 0;

  for (const c of changes) {
    const meta = Object.prototype.hasOwnProperty.call(REPLICATED_TABLES, c.table) ? REPLICATED_TABLES[c.table] : undefined;
    if (!meta) throw new ReplicationError(`Unbekannte Tabelle: ${c.table}`);
    if (!['I', 'U', 'D'].includes(c.op)) throw new ReplicationError(`Unbekannte Art: ${c.op}`);
    if (typeof c.key !== 'string' || !c.key || (meta.key === 'uuid' && !UUID_PATTERN.test(c.key))) {
      throw new ReplicationError(`Ungültiger Schlüssel für ${c.table}: ${c.key}`);
    }
    if (typeof c.hlc !== 'string' || !HLC_PATTERN.test(c.hlc)) throw new ReplicationError(`Ungültiger Stempel: ${c.hlc}`);
    const defer = () => {
      deferred.push(c.seq);
      deferredRows.add(`${c.table}/${c.key}`);
    };
    if (
      deferredRows.has(`${c.table}/${c.key}`) ||
      Object.entries(meta.refs).some(([col, target]) => c.data?.[col] != null && deferredRows.has(`${target}/${String(c.data[col])}`))
    ) {
      defer();
      continue;
    }
    // Ein Fehler bricht in PostgreSQL die Transaktion ab; der Sicherungspunkt hält sie nach Uhrvorlauf benutzbar.
    let ownStamp = false;
    await db.query('SAVEPOINT hlc_receive');
    try {
      await hlcReceive(db, c.hlc);
      await db.query('RELEASE SAVEPOINT hlc_receive');
    } catch (e) {
      await db.query('ROLLBACK TO SAVEPOINT hlc_receive');
      await db.query('RELEASE SAVEPOINT hlc_receive');
      if (!(e instanceof ClockDriftError)) throw e;
      clockDrift = true;
      if (c.op === 'I' && DRIFT_TOLERANT_TABLES.has(c.table)) ownStamp = true;
      else if (deferDrifted) {
        defer();
        continue;
      } else throw e;
    }

    const tbl = q(c.table);
    const keyCol = q(meta.key);
    const existing = (await db.query(`SELECT * FROM ${tbl} WHERE ${keyCol} = $1 FOR UPDATE`, [c.key])).rows[0] as Record<string, unknown> | undefined;

    // Jüngster örtlicher Stempel je Feld; '' = Löschen, '*' = irgendeine Änderung am Datensatz.
    const stamps = new Map<string, string>(
      (await db.query<{ k: string; hlc: string }>(
        `SELECT k, MAX(hlc) AS hlc FROM (
           SELECT jsonb_object_keys(data) AS k, hlc FROM change_log WHERE tbl = $1 AND row_key = $2 AND data IS NOT NULL
           UNION ALL SELECT '', hlc FROM change_log WHERE tbl = $1 AND row_key = $2 AND op = 'D'
           UNION ALL SELECT '*', hlc FROM change_log WHERE tbl = $1 AND row_key = $2
           UNION ALL SELECT '+', hlc FROM change_log WHERE tbl = $1 AND row_key = $2 AND op = 'I'
         ) x GROUP BY k`, [c.table, c.key]
      )).rows.map((r) => [r.k, r.hlc])
    );
    const newer = (k: string) => !stamps.has(k) || stamps.get(k)! < c.hlc;

    let did = false;
    await db.query(`SELECT set_config('kiosk.hlc', $1, true)`, [ownStamp ? '' : c.hlc]);
    if (c.op === 'D') {
      // Löschen gewinnt gegen gleichzeitige Änderungen (die Gegenseite übergeht sie, s. u.), nur nicht gegen eine
      // jüngere Neuanlage desselben Schlüssels: Die ist das ausdrückliche Wiederherstellen.
      if (existing && newer('+')) {
        await db.query(`DELETE FROM ${tbl} WHERE ${keyCol} = $1`, [c.key]);
        did = true;
      }
    } else {
      if (!c.data || typeof c.data !== 'object' || Array.isArray(c.data)) throw new ReplicationError(`${c.op} ohne Felder: ${c.table} ${c.key}`);
      const allowed = await allowedColumns(c.table);
      const data: Record<string, unknown> = {};
      for (const [col, v] of Object.entries(c.data)) {
        if (!allowed.has(col)) throw new ReplicationError(`Spalte ${c.table}.${col} wird nicht abgeglichen`);
        const target = meta.refs[col];
        data[col] = target && v !== null && v !== undefined ? await localId(target, String(v)) : v;
      }
      if (meta.key !== 'uuid' && data[meta.key] !== undefined && data[meta.key] !== c.key) {
        throw new ReplicationError(`Schlüssel passt nicht zu den Feldern: ${c.table} ${c.key}`);
      }

      const card = existing && c.table === 'cards' ? await cardRule(db, existing, data, c.hlc, stamps.get('employee_id') ?? '') : 'normal';
      if (card === 'kept' || card === 'moved') cardConflicts++;

      if (existing && c.op === 'I' && DRIFT_TOLERANT_TABLES.has(c.table)) {
        // Bewegung schon da (Wiederholung): Bewegungen werden nie geändert (Grundsatz 5.1.4).
      } else if (card === 'kept') {
        // Gleichzeitig vergeben, die Zuordnung hier ist früher: bleibt, die empfangene verliert ganz.
      } else if (existing) {
        // Gleichzeitig vergeben, die empfangene Zuordnung ist früher: gilt mit allen Feldern, auch gegen jüngere hier.
        const cols = card === 'moved' ? Object.keys(data) : Object.keys(data).filter((col) => newer(col));
        if (cols.length) {
          const list = cols.map(q).join(', ');
          const res = await db.query(
            `UPDATE ${tbl} SET (${list}) = (SELECT ${list} FROM jsonb_populate_record(NULL::${tbl}, $1::jsonb)) WHERE ${keyCol} = $2 RETURNING *`,
            [JSON.stringify(data), c.key]
          );
          did = true;
          noteCaches(c.table, res.rows[0], employees, products);
          // Felder, die hier schon den Wert hatten, protokolliert der Trigger nicht. Ihr Stempel muss trotzdem
          // stehen, sonst entscheidet ein späterer Konflikt hier anders als beim Sender (z. B. Grundbestand
          // mit dem Endstand, danach das U dazu).
          if (!ownStamp) {
            const logged = new Set(
              (await db.query<{ k: string }>(
                `SELECT jsonb_object_keys(data) AS k FROM change_log WHERE tbl = $1 AND row_key = $2 AND hlc = $3 AND data IS NOT NULL`,
                [c.table, c.key, c.hlc]
              )).rows.map((r) => r.k)
            );
            const missing = cols.filter((col) => !logged.has(col));
            if (missing.length) {
              await db.query(`INSERT INTO change_log (hlc, tbl, row_key, op, data) VALUES ($1, $2, $3, 'U', $4::jsonb)`, [
                c.hlc,
                c.table,
                c.key,
                JSON.stringify(Object.fromEntries(missing.map((col) => [col, data[col] ?? null]))),
              ]);
            }
          }
        }
      } else if (newer('') && c.op === 'I') {
        const row: Record<string, unknown> = { ...data, [meta.key]: c.key };
        for (const col of LOCAL_ONLY_COLUMNS[c.table] ?? []) row[col] = deviceId;
        const list = Object.keys(row).map(q).join(', ');
        // Buchungen: client_id ist eindeutig; gibt es sie schon (alter Abgleich), ist es dieselbe Buchung.
        const onConflict = c.table === 'transactions' ? ' ON CONFLICT (client_id) DO NOTHING' : '';
        const res = await db.query(
          `INSERT INTO ${tbl} (${list}) SELECT ${list} FROM jsonb_populate_record(NULL::${tbl}, $1::jsonb)${onConflict} RETURNING *`,
          [JSON.stringify(row)]
        );
        if (res.rows[0]) {
          did = true;
          noteCaches(c.table, res.rows[0], employees, products);
        }
      } else if (!stamps.has('*')) {
        // U zu einem Datensatz, den es hier nie gab: Der Sender hat etwas verschickt, das er nicht angelegt hat.
        throw new ReplicationError(`Änderung an unbekanntem Datensatz: ${c.table} ${c.key}`);
      }
      // Sonst: hier endgültig gelöscht. Ein U (oder ein I, das älter ist als das Löschen) belebt nicht wieder,
      // auch wenn es jünger ist; die Gegenseite löscht dafür trotz ihrer Änderung (s. o.), beide bleiben gleich.
    }
    await db.query(`SELECT set_config('kiosk.hlc', '', true)`);
    if (did) applied++;
  }

  // Zwischenspeicher nachziehen, ohne eigenen Protokolleintrag (die Spalten werden nicht protokolliert).
  for (const id of employees) await refreshBalance(db, id);
  for (const id of products) await refreshStockFromMovements(db, id);
  return { applied, skipped: changes.length - applied, deferred, clockDrift, cardConflicts };
}

/**
 * Kartenregel (siehe importChanges): 'normal' = keine gleichzeitige Vergabe, je Feld jüngster Stand;
 * 'kept' = die Zuordnung hier bleibt; 'moved' = die empfangene, frühere Zuordnung gilt. Bei 'kept'/'moved' wird
 * ein Hinweis in card_conflicts angelegt (nur einmal, solange er offen ist).
 */
async function cardRule(
  db: PoolClient,
  existing: Record<string, unknown>,
  data: Record<string, unknown>,
  hlc: string,
  localStamp: string
): Promise<'normal' | 'kept' | 'moved'> {
  if (data.employee_id == null || Number(data.employee_id) === Number(existing.employee_id)) return 'normal';
  const owner = (await db.query<{ uuid: string; deleted_at: Date | null }>('SELECT uuid, deleted_at FROM employees WHERE id = $1', [existing.employee_id])).rows[0];
  if (owner?.deleted_at) {
    const del = (await db.query<{ hlc: string | null }>(
      `SELECT MAX(hlc) AS hlc FROM change_log WHERE tbl = 'employees' AND row_key = $1 AND data ? 'deleted_at'`, [owner.uuid]
    )).rows[0].hlc ?? '';
    if (del < hlc) return 'normal'; // Nachfolger: Das Konto war schon gelöscht, die Karte durfte wandern.
  }
  const moved = hlc < localStamp;
  const [kept, lost] = moved ? [data.employee_id, existing.employee_id] : [existing.employee_id, data.employee_id];
  await db.query(
    `INSERT INTO card_conflicts (uid, kept_employee_id, lost_employee_id)
     SELECT $1::varchar, $2::bigint, $3::bigint WHERE NOT EXISTS (
       SELECT 1 FROM card_conflicts WHERE uid = $1 AND kept_employee_id = $2 AND lost_employee_id = $3 AND resolved_at IS NULL)`,
    [existing.uid, kept, lost]
  );
  return moved ? 'moved' : 'kept';
}

function noteCaches(table: string, row: Record<string, unknown> | undefined, employees: Set<number>, products: Set<number>) {
  if (!row) return;
  if (table === 'transactions') employees.add(Number(row.employee_id));
  if (table === 'stock_movements' && row.product_id != null) products.add(Number(row.product_id));
}

// ===== Endpunkt /api/device/sync/v2 (Abschnitt 3c) =====

/**
 * E-Mail-Adressen gehen nicht an Tablets (JJOSHTECHs Vorgabe). Ob das im Active-Active-Modus so bleibt
 * (Betriebsmodi-Konzept 7 sieht sie auf dem Tablet vor), wird in 3d entschieden; bis dahin bleiben sie am Server.
 */
export const SERVER_ONLY_COLUMNS: Record<string, string[]> = {
  employees: ['email', 'email_conflict'],
  admin_users: ['email'],
};

/** afterSeq eines Tablets, das noch nichts hat: vor dem Grundbestand (Default von upstream_sync.server_seq). */
export const BASELINE_START = Number.MIN_SAFE_INTEGER;

/** Reihenfolge des Grundbestands: Verweise zeigen immer auf etwas, das vorher kommt. Sortierspalte je Tabelle. */
export const BASELINE_ORDER: [table: string, order: string][] = [
  ['settings', 'key'],
  ['admin_users', 'id'],
  ['categories', 'id'],
  ['products', 'id'],
  ['employees', 'id'],
  ['cards', 'created_at, uid'],
  ['transactions', 'id'], // reverses_id zeigt auf eine ältere Buchung
  ['purchases', 'id'],
  ['purchase_items', 'id'],
  ['stock_movements', 'id'],
  ['product_cost_log', 'id'],
  ['payment_reminders', 'id'],
];

/** Stempel des Grundbestands: älter als jede echte Änderung, wie bisher „kein Eintrag“. */
export function baselineStamp(node: string): string {
  return `000000000000-0000-${node}`;
}

/**
 * Grundbestand (Betriebsmodi 4b): Datensätze aus der Zeit vor dem Änderungsprotokoll haben keinen Eintrag I und
 * kämen nie zu einem neuen Tablet. Einmalig bekommt jeder solche Datensatz einen Eintrag I mit allen
 * protokollierten Feldern (wie der Trigger) und dem ältesten Stempel, mit negativer seq vor allen anderen
 * Einträgen. So bekommt ein neues Tablet erst den Grundbestand und danach die späteren Änderungen. Die
 * Feldstempel sind auf beiden Knoten gleich, weil der Server dieselben Einträge in seinem Protokoll hat.
 *
 * Nur am Hauptserver, beim ersten Abgleich v2 (runSyncV2). Ein Tablet legt nie einen an: Dessen
 * Standard-Einstellungen sollen gegen die des Servers verlieren. Mehrfach aufgerufen ohne Wirkung.
 */
export async function ensureBaseline(pool: Pool): Promise<number> {
  // Schneller Weg ohne Sperre: meist längst erledigt.
  if ((await pool.query('SELECT baseline_at FROM node_clock')).rows[0]?.baseline_at) return 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Sperrt auch gleichzeitige Abgleiche, bis der Grundbestand steht.
    const clock = (await client.query<{ node_id: string; baseline_at: Date | null }>(
      'SELECT node_id, baseline_at FROM node_clock FOR UPDATE'
    )).rows[0];
    let n = 0;
    if (!clock.baseline_at) {
      const parts = BASELINE_ORDER.map(([tbl, order], i) => {
        const key = REPLICATED_TABLES[tbl].key;
        const skip = [...ALWAYS_SKIPPED, ...(NOT_LOGGED_COLUMNS[tbl] ?? [])];
        // tbl, key und order stammen aus den Konstanten oben, nie aus Eingaben.
        return `SELECT ${i} AS ord, row_number() OVER (ORDER BY ${order}) AS pos, '${tbl}'::text AS tbl,
                       t.${key}::text AS k, to_jsonb(t) - '{${skip.join(',')}}'::text[] AS data
                  FROM ${tbl} t
                 WHERE NOT EXISTS (SELECT 1 FROM change_log c WHERE c.tbl = '${tbl}' AND c.row_key = t.${key}::text AND c.op = 'I')`;
      });
      const res = await client.query(
        `WITH b AS (${parts.join('\n UNION ALL ')}),
              r AS (SELECT b.*, row_number() OVER (ORDER BY ord, pos) AS rn, count(*) OVER () AS total FROM b),
              lo AS (SELECT LEAST(COALESCE(MIN(seq), 0), 0) AS m FROM change_log)
         INSERT INTO change_log (seq, hlc, tbl, row_key, op, data)
         SELECT lo.m - r.total - 1 + r.rn, $1, r.tbl, r.k, 'I', r.data FROM r, lo`,
        [baselineStamp(clock.node_id)]
      );
      n = res.rowCount ?? 0;
      await client.query('UPDATE node_clock SET baseline_at = NOW()');
    }
    await client.query('COMMIT');
    return n;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Höchstens so viele Änderungen je Anfrage, in beide Richtungen (das Tablet schickt seine seitenweise). */
export const SYNC_V2_PAGE = 500;

export const SyncV2RequestSchema = z.object({
  /** Knoten-ID des Tablets (node_clock); seine eigenen Änderungen bekommt es nicht zurück. */
  nodeId: z.string().regex(UUID_PATTERN),
  /**
   * Bis zu dieser seq des Servers hat das Tablet schon alles übernommen. Der Grundbestand (4b) hat negative seq;
   * ein neues Tablet schickt darum BASELINE_START (ältere Tablets 0: dann ohne Grundbestand).
   */
  afterSeq: z.number().int().min(Number.MIN_SAFE_INTEGER),
  /** Neue Einträge aus dem Änderungsprotokoll des Tablets, in seq-Reihenfolge. */
  changes: z
    .array(
      z.object({
        seq: z.number().int(),
        hlc: z.string(),
        table: z.string(),
        key: z.string(),
        op: z.enum(['I', 'U', 'D']),
        data: z.record(z.unknown()).nullable(),
      })
    )
    .max(SYNC_V2_PAGE)
    .default([]),
});
export type SyncV2Request = z.infer<typeof SyncV2RequestSchema>;

export interface SyncV2Response {
  /** Knoten-ID des Servers. */
  nodeId: string;
  /** Wirkung der Änderungen des Tablets (importChanges). */
  applied: number;
  skipped: number;
  /**
   * Die Uhr des Tablets geht mehr als 5 min vor: Die App warnt. Verkäufe sind trotzdem übernommen, Stammdaten
   * nicht; deren seq stehen in deferred und müssen beim nächsten Abgleich wieder mitgeschickt werden.
   */
  clockDrift: boolean;
  deferred: number[];
  /** So viele Karten hatten Tablet und Server gleichzeitig verschiedenen Konten gegeben; die frühere gilt. */
  cardConflicts: number;
  /** Änderungen des Servers nach afterSeq, ohne die des Tablets selbst. */
  changes: WireChange[];
  /** Beim nächsten Mal als afterSeq schicken. */
  lastSeq: number;
  /** Es liegen noch weitere Änderungen bereit: gleich noch einmal fragen. */
  more: boolean;
}

/**
 * Ein Abgleich v2: erst die Änderungen des Tablets übernehmen (alles oder nichts), dann die des Servers seit
 * afterSeq ausliefern. Da das Übernommene im Protokoll des Servers landet, würde es zurückkommen; Einträge mit dem
 * Stempel des Tablets (Knoten-ID im HLC) werden darum ausgelassen, lastSeq rückt trotzdem weiter.
 */
export async function runSyncV2(pool: Pool, deviceId: number, req: SyncV2Request): Promise<SyncV2Response> {
  const nodeIdTablet = req.nodeId.toLowerCase();
  const server = await nodeId(pool);
  if (nodeIdTablet === server) throw new ReplicationError('Das Tablet hat dieselbe Knoten-ID wie der Server');
  const result = req.changes.length
    ? await importChanges(pool, req.changes as WireChange[], { deviceId, deferDrifted: true })
    : { applied: 0, skipped: 0, deferred: [], clockDrift: false, cardConflicts: 0 };

  await ensureBaseline(pool);
  const page = await exportChanges(pool, req.afterSeq, SYNC_V2_PAGE);
  const changes = page.changes
    .filter((c) => !c.hlc.endsWith(nodeIdTablet))
    .map((c) => {
      const hidden = SERVER_ONLY_COLUMNS[c.table];
      if (!hidden || !c.data) return c;
      const data = { ...c.data };
      for (const col of hidden) delete data[col];
      return { ...c, data };
    })
    // Ein U, das nur E-Mail-Felder betraf, ist für das Tablet leer.
    .filter((c) => !(c.op === 'U' && Object.keys(c.data ?? {}).length === 0));
  const { rows } = await pool.query<{ n: string | null }>('SELECT MAX(seq) AS n FROM change_log');
  return { nodeId: server, ...result, changes, lastSeq: page.lastSeq, more: page.lastSeq < Number(rows[0].n ?? 0) };
}
