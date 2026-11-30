// Abgleich zwischen zwei Knoten (Betriebsmodi 3b): zwei eigene Datenbanken, damit jede ihre eigene Uhr, ids und
// ihr eigenes Änderungsprotokoll hat – wie Server und Tablet.
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { exportChanges, importChanges, NOT_LOGGED_COLUMNS, REPLICATED_TABLES, ReplicationError } from '../src/replication.js';
import { balanceMismatches } from '../src/balance.js';
import { countStock, moveStock, stockMismatches, untrackStock } from '../src/inventory.js';

const url = process.env.TEST_DATABASE_URL;
const dbUrl = (name: string) => {
  const u = new URL(url!);
  u.pathname = `/${name}`;
  return u.toString();
};

let a: pg.Pool;
let b: pg.Pool;
let deviceB = 0;
const seen = new Map<pg.Pool, number>(); // bis wohin der andere Knoten schon geholt hat

/** Alles Neue von `from` nach `to` übertragen. */
async function push(from: pg.Pool, to: pg.Pool, deviceId: number | null = null) {
  const { changes, lastSeq } = await exportChanges(from, seen.get(from) ?? 0, 10_000);
  const res = await importChanges(to, changes, { deviceId });
  seen.set(from, lastSeq);
  return res;
}
const one = async (db: pg.Pool, sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0];
const pause = () => new Promise((r) => setTimeout(r, 5));

describe.skipIf(!url)('Abgleich zwischen zwei Knoten (Betriebsmodi 3b)', () => {
  beforeAll(async () => {
    const admin = new pg.Pool({ connectionString: url });
    const schema = fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8');
    for (const name of ['kiosk_repl_a', 'kiosk_repl_b']) {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.query(`CREATE DATABASE ${name}`);
      const p = new pg.Pool({ connectionString: dbUrl(name) });
      await p.query(schema);
      await p.end();
    }
    await admin.end();
    a = new pg.Pool({ connectionString: dbUrl('kiosk_repl_a') });
    b = new pg.Pool({ connectionString: dbUrl('kiosk_repl_b') });
  }, 60_000); // Datenbanken anlegen dauert, wenn die anderen Testdateien gleichzeitig ihre anlegen.
  afterAll(async () => {
    await a?.end();
    await b?.end();
  });
  beforeEach(async () => {
    for (const p of [a, b]) {
      await p.query('TRUNCATE change_log, transactions, stock_movements, cards, employees, products, categories, devices, settings RESTART IDENTITY CASCADE');
    }
    seen.clear();
    // Auf B eine Zeile vorweg, damit die ids der beiden Knoten verschieden sind.
    await b.query(`INSERT INTO categories (name) VALUES ('nur auf B')`);
    deviceB = Number((await one(b, `INSERT INTO devices (name, api_key_hash, key_prefix) VALUES ('Tablet', repeat('b', 64), 'kio_b') RETURNING id`)).id);
  });

  it('kennt alle nicht protokollierten Spalten der Trigger', async () => {
    const { rows } = await a.query(`SELECT c.relname AS t, encode(g.tgargs, 'escape') AS args FROM pg_trigger g
      JOIN pg_class c ON c.oid = g.tgrelid WHERE g.tgname = 'kiosk_change_log'`);
    for (const r of rows) {
      const args = (r.args as string).split('\\000').filter(Boolean);
      expect(args[0]).toBe(REPLICATED_TABLES[r.t].key);
      expect(args.slice(1).filter((c) => c !== 'uuid').sort()).toEqual((NOT_LOGGED_COLUMNS[r.t] ?? []).slice().sort());
    }
  });

  it('überträgt Stammdaten und Bewegungen, Verweise über uuid, und ist idempotent', async () => {
    const cat = await one(a, `INSERT INTO categories (name) VALUES ('Getränke') RETURNING id, uuid`);
    const prod = await one(a, `INSERT INTO products (name, price_cents, category_id) VALUES ('Mate', 150, $1) RETURNING id, uuid`, [cat.id]);
    const emp = await one(a, `INSERT INTO employees (name) VALUES ('Ida') RETURNING id, uuid`);
    await a.query(`INSERT INTO cards (uid, employee_id) VALUES ('0AAA', $1)`, [emp.id]);
    const tx = await one(a, `INSERT INTO transactions (employee_id, product_id, amount_cents, client_id) VALUES ($1, $2, 150, 'cl-1') RETURNING id, uuid`, [emp.id, prod.id]);
    await a.query(`INSERT INTO transactions (employee_id, amount_cents, reverses_id, source, client_id) VALUES ($1, -150, $2, 'storno', 'cl-1-storno')`, [emp.id, tx.id]);
    await a.query(`INSERT INTO transactions (employee_id, product_id, amount_cents, client_id) VALUES ($1, $2, 150, 'cl-2')`, [emp.id, prod.id]);
    await countStock(a, Number(prod.id), 3, 7, null, null);
    await moveStock(a, Number(prod.id), -1, 'sale');
    await a.query(`INSERT INTO settings (key, value) VALUES ('kiosk_name', '"Kantine"')`);

    const res = await push(a, b, deviceB);
    expect(res.skipped).toBe(0);

    const pB = await one(b, `SELECT p.id, p.name, p.price_cents, p.stock, p.stock_shelf, c.name AS cat, c.id AS cat_id FROM products p JOIN categories c ON c.id = p.category_id WHERE p.uuid = $1`, [prod.uuid]);
    expect(pB).toMatchObject({ name: 'Mate', price_cents: '150', stock: 9, stock_shelf: 2, cat: 'Getränke' });
    const eB = await one(b, `SELECT id, name, balance_cents FROM employees WHERE uuid = $1`, [emp.uuid]);
    expect(eB).toMatchObject({ name: 'Ida', balance_cents: '-150' });
    expect(Number(pB.cat_id)).not.toBe(Number(cat.id)); // eigene ids auf B (dort gab es schon eine Kategorie)
    expect(await one(b, `SELECT employee_id, device_id FROM cards WHERE uid = '0AAA'`)).toEqual({ employee_id: eB.id, device_id: String(deviceB) });
    const stB = await one(b, `SELECT r.uuid FROM transactions s JOIN transactions r ON r.id = s.reverses_id WHERE s.client_id = 'cl-1-storno'`);
    expect(stB.uuid).toBe(tx.uuid);
    expect(await one(b, `SELECT value FROM settings WHERE key = 'kiosk_name'`)).toEqual({ value: 'Kantine' });
    expect(await balanceMismatches(b)).toEqual([]);
    expect(await stockMismatches(b)).toEqual([]);

    // Übernommen mit den Stempeln von A.
    const logA = (await a.query('SELECT hlc, tbl, row_key FROM change_log ORDER BY seq')).rows;
    const logB = (await b.query(`SELECT hlc, tbl, row_key FROM change_log WHERE tbl <> 'categories' OR row_key <> (SELECT uuid::text FROM categories WHERE name = 'nur auf B') ORDER BY seq`)).rows;
    expect(logB).toEqual(logA);

    // Dasselbe noch einmal: nichts passiert.
    const again = await importChanges(b, (await exportChanges(a, 0, 10_000)).changes, { deviceId: deviceB });
    expect(again.applied).toBe(0);
    expect(Number((await one(b, 'SELECT COUNT(*) AS n FROM transactions')).n)).toBe(3);
    // Echo: B schickt das von A Übernommene zurück, A ändert sich nicht.
    const seqA = (await one(a, 'SELECT MAX(seq) AS s FROM change_log')).s;
    const echo = await push(b, a);
    expect(echo.applied).toBe(1); // nur die Kategorie, die es bisher nur auf B gab
    expect((await one(a, `SELECT COUNT(*) AS n FROM change_log WHERE seq > $1`, [seqA])).n).toBe('1');
  });

  it('je Feld gewinnt der jüngste Stand', async () => {
    const prod = await one(a, `INSERT INTO products (name, price_cents) VALUES ('Mate', 150) RETURNING uuid`);
    await push(a, b);
    await push(b, a);

    // Gleichzeitig: A ändert den Preis, B den Namen. Beide bleiben.
    await a.query(`UPDATE products SET price_cents = 170 WHERE uuid = $1`, [prod.uuid]);
    await b.query(`UPDATE products SET name = 'Club-Mate' WHERE uuid = $1`, [prod.uuid]);
    // Dasselbe Feld auf beiden: Der jüngere Stempel gewinnt überall, egal wer zuerst abgleicht.
    await b.query(`UPDATE products SET rounding_minus = 2 WHERE uuid = $1`, [prod.uuid]);
    await pause();
    await a.query(`UPDATE products SET rounding_minus = 1 WHERE uuid = $1`, [prod.uuid]);
    await push(b, a);
    await push(a, b);
    const fields = 'SELECT name, price_cents, rounding_minus FROM products WHERE uuid = $1';
    const ra = await one(a, fields, [prod.uuid]);
    const rb = await one(b, fields, [prod.uuid]);
    expect(ra).toEqual(rb);
    expect(ra).toMatchObject({ name: 'Club-Mate', price_cents: '170', rounding_minus: 1 });

    // Älterer Stand verliert: B hält eine alte Änderung zurück und schickt sie nach einer jüngeren von A.
    await b.query(`UPDATE products SET price_cents = 190 WHERE uuid = $1`, [prod.uuid]);
    await pause();
    await a.query(`UPDATE products SET price_cents = 200 WHERE uuid = $1`, [prod.uuid]);
    await push(a, b);
    expect((await one(b, fields, [prod.uuid])).price_cents).toBe('200');
    await push(b, a);
    expect((await one(a, fields, [prod.uuid])).price_cents).toBe('200');
  });

  it('endgültiges Löschen gewinnt gegen gleichzeitige Änderungen, nicht gegen eine Neuanlage (3d)', async () => {
    const emp = await one(a, `INSERT INTO employees (name) VALUES ('Ida') RETURNING id, uuid`);
    await a.query(`INSERT INTO cards (uid, employee_id) VALUES ('0AAA', $1), ('0BBB', $1), ('0CCC', $1)`, [emp.id]);
    await push(a, b);
    await a.query(`DELETE FROM cards WHERE uid = '0AAA'`);
    await push(a, b);
    const uids = async (db: pg.Pool) => (await db.query(`SELECT uid FROM cards ORDER BY uid`)).rows.map((r) => r.uid);
    expect(await uids(b)).toEqual(['0BBB', '0CCC']);

    // A löscht 0BBB, B fasst die Karte gleichzeitig (sogar später) an. In beiden Reihenfolgen: überall gelöscht.
    await a.query(`DELETE FROM cards WHERE uid = '0BBB'`);
    await pause();
    await b.query(`UPDATE cards SET created_at = NOW() WHERE uid = '0BBB'`);
    await push(a, b);
    await push(b, a);
    expect(await uids(a)).toEqual(['0CCC']);
    expect(await uids(b)).toEqual(['0CCC']);
    // Umgekehrte Reihenfolge: B löscht 0CCC, A ändert danach; erst B nach A, dann A nach B.
    await b.query(`DELETE FROM cards WHERE uid = '0CCC'`);
    await pause();
    await a.query(`UPDATE cards SET created_at = NOW() WHERE uid = '0CCC'`);
    await push(b, a);
    await push(a, b);
    expect(await uids(a)).toEqual([]);
    expect(await uids(b)).toEqual([]);

    // Wiederherstellen = Neuanlage: B vergibt 0AAA neu, A löscht gleichzeitig eine ältere Fassung, die es dort noch
    // gab. Die jüngere Neuanlage gewinnt auf beiden Knoten.
    await a.query(`INSERT INTO cards (uid, employee_id) VALUES ('0DDD', $1)`, [emp.id]);
    await push(a, b);
    const empB = (await one(b, 'SELECT id FROM employees WHERE uuid = $1', [emp.uuid])).id;
    await b.query(`DELETE FROM cards WHERE uid = '0DDD'`);
    await pause();
    await a.query(`DELETE FROM cards WHERE uid = '0DDD'`);
    await pause();
    await b.query(`INSERT INTO cards (uid, employee_id) VALUES ('0DDD', $1)`, [empB]);
    await push(a, b);
    await push(b, a);
    expect(await uids(a)).toEqual(['0DDD']);
    expect(await uids(b)).toEqual(['0DDD']);
    // Ist das Löschen jünger als die Neuanlage, bleibt die Karte überall gelöscht.
    await b.query(`DELETE FROM cards WHERE uid = '0DDD'`);
    await pause();
    await b.query(`INSERT INTO cards (uid, employee_id) VALUES ('0DDD', $1)`, [empB]);
    await pause();
    await a.query(`DELETE FROM cards WHERE uid = '0DDD'`);
    await push(b, a);
    await push(a, b);
    expect(await uids(a)).toEqual([]);
    expect(await uids(b)).toEqual([]);

    // Wiederholung ändert nichts.
    seen.clear();
    await push(a, b);
    await push(b, a);
    expect(await uids(a)).toEqual([]);
    expect(await uids(b)).toEqual([]);
  });

  it('markiert Gelöschtes: Änderung belebt nicht, deleted_at = NULL stellt wieder her (3d)', async () => {
    const prod = await one(a, `INSERT INTO products (name, price_cents) VALUES ('Mate', 150) RETURNING uuid`);
    await push(a, b);
    const state = (db: pg.Pool) => one(db, `SELECT name, (deleted_at IS NOT NULL) AS deleted FROM products WHERE uuid = $1`, [prod.uuid]);

    // A löscht, B benennt danach um: gelöscht und umbenannt, überall.
    await a.query(`UPDATE products SET deleted_at = NOW() WHERE uuid = $1`, [prod.uuid]);
    await pause();
    await b.query(`UPDATE products SET name = 'Club-Mate' WHERE uuid = $1`, [prod.uuid]);
    await push(b, a);
    await push(a, b);
    expect(await state(a)).toEqual({ name: 'Club-Mate', deleted: true });
    expect(await state(b)).toEqual({ name: 'Club-Mate', deleted: true });

    // B stellt wieder her, A löscht gleichzeitig, aber früher: das Wiederherstellen gewinnt.
    await a.query(`UPDATE products SET deleted_at = NOW() WHERE uuid = $1`, [prod.uuid]);
    await pause();
    await b.query(`UPDATE products SET deleted_at = NULL WHERE uuid = $1`, [prod.uuid]);
    await push(a, b);
    await push(b, a);
    expect(await state(a)).toEqual({ name: 'Club-Mate', deleted: false });
    expect(await state(b)).toEqual({ name: 'Club-Mate', deleted: false });
  });

  it('übernimmt Bestandsführung und alte Buchungen ohne Doppelung', async () => {
    const prod = await one(a, `INSERT INTO products (name, price_cents) VALUES ('Mate', 150) RETURNING id, uuid`);
    const emp = await one(a, `INSERT INTO employees (name) VALUES ('Ida') RETURNING id, uuid`);
    await countStock(a, Number(prod.id), 2, 3, null, null);
    await push(a, b);
    expect((await one(b, 'SELECT stock FROM products WHERE uuid = $1', [prod.uuid])).stock).toBe(5);
    await untrackStock(a, Number(prod.id), null);
    await push(a, b);
    expect(await one(b, 'SELECT stock, stock_shelf FROM products WHERE uuid = $1', [prod.uuid])).toEqual({ stock: null, stock_shelf: null });

    // Dieselbe Buchung kam auf B schon über den alten Abgleich an (gleiche client_id, andere uuid).
    const empB = await one(b, 'SELECT id FROM employees WHERE uuid = $1', [emp.uuid]);
    await b.query(`INSERT INTO transactions (employee_id, amount_cents, client_id) VALUES ($1, 100, 'cl-alt')`, [empB.id]);
    await a.query(`INSERT INTO transactions (employee_id, amount_cents, client_id) VALUES ($1, 100, 'cl-alt')`, [emp.id]);
    await push(a, b);
    expect((await one(b, `SELECT COUNT(*) AS n FROM transactions WHERE client_id = 'cl-alt'`)).n).toBe('1');
  });

  it('lehnt Unpassendes ab und übernimmt dann gar nichts', async () => {
    const emp = await one(a, `INSERT INTO employees (name) VALUES ('Ida') RETURNING uuid`);
    const { changes } = await exportChanges(a, 0);
    const bad = (extra: object) => importChanges(b, [...changes, { ...changes[0], seq: 99, ...extra }]);
    await expect(bad({ op: 'U', data: { balance_cents: 500 } })).rejects.toThrow(ReplicationError);
    await expect(bad({ op: 'U', data: { 'name" = 1; --': 'x' } })).rejects.toThrow(ReplicationError);
    await expect(bad({ table: 'sessions' })).rejects.toThrow(ReplicationError);
    await expect(bad({ table: 'cards', key: '0CCC', op: 'I', data: { uid: '0CCC', employee_id: '00000000-0000-7000-8000-000000000000' } })).rejects.toThrow(/unbekannten Datensatz/);
    await expect(bad({ op: 'U', key: '00000000-0000-7000-8000-000000000001', data: { name: 'x' } })).rejects.toThrow(/unbekanntem Datensatz/);
    const future = `${(Date.now() + 10 * 60_000).toString(16).padStart(12, '0')}-0000-00000000-0000-4000-8000-000000000009`;
    await expect(bad({ hlc: future })).rejects.toThrow(/vor/);
    expect(await one(b, 'SELECT COUNT(*) AS n FROM employees WHERE uuid = $1', [emp.uuid])).toEqual({ n: '0' });
  });

  describe('Karten (3d): frühere Zuordnung gewinnt', () => {
    /** Ida auf A, Bo auf B anlegen und beiden Knoten bekannt machen. Ergebnis: ids je Knoten. */
    async function zweiKunden() {
      const ida = await one(a, `INSERT INTO employees (name) VALUES ('Ida') RETURNING uuid`);
      const bo = await one(b, `INSERT INTO employees (name) VALUES ('Bo') RETURNING uuid`);
      await push(a, b, deviceB);
      await push(b, a);
      const ids = async (db: pg.Pool) => ({
        ida: (await one(db, 'SELECT id FROM employees WHERE uuid = $1', [ida.uuid])).id as string,
        bo: (await one(db, 'SELECT id FROM employees WHERE uuid = $1', [bo.uuid])).id as string,
      });
      return { onA: await ids(a), onB: await ids(b) };
    }
    const owner = async (db: pg.Pool) => (await one(db, `SELECT employee_id FROM cards WHERE uid = '0CAF'`))?.employee_id;
    const hints = async (db: pg.Pool) =>
      (await db.query('SELECT uid, kept_employee_id AS kept, lost_employee_id AS lost FROM card_conflicts ORDER BY id')).rows;

    for (const order of ['A zuerst nach B', 'B zuerst nach A'] as const) {
      it(`gleichzeitig vergeben: beide Knoten behalten die frühere, mit Hinweis (${order})`, async () => {
        const { onA, onB } = await zweiKunden();
        await a.query(`INSERT INTO cards (uid, employee_id) VALUES ('0CAF', $1)`, [onA.ida]); // früher
        await pause();
        await b.query(`INSERT INTO cards (uid, employee_id) VALUES ('0CAF', $1)`, [onB.bo]);

        const first = order === 'A zuerst nach B' ? () => push(a, b, deviceB) : () => push(b, a);
        const second = order === 'A zuerst nach B' ? () => push(b, a) : () => push(a, b, deviceB);
        expect((await first()).cardConflicts).toBe(1);
        expect((await second()).cardConflicts).toBe(1);

        expect(await owner(a)).toBe(onA.ida);
        expect(await owner(b)).toBe(onB.ida);
        expect(await hints(a)).toEqual([{ uid: '0CAF', kept: onA.ida, lost: onA.bo }]);
        expect(await hints(b)).toEqual([{ uid: '0CAF', kept: onB.ida, lost: onB.bo }]);

        // Alles noch einmal: nichts ändert sich, kein zweiter Hinweis.
        seen.clear();
        await push(a, b, deviceB);
        await push(b, a);
        expect(await owner(a)).toBe(onA.ida);
        expect(await owner(b)).toBe(onB.ida);
        expect(await hints(a)).toHaveLength(1);
        expect(await hints(b)).toHaveLength(1);
      });
    }

    it('wandert ohne Hinweis von einem vorher gelöschten Konto', async () => {
      const { onA, onB } = await zweiKunden();
      await a.query(`INSERT INTO cards (uid, employee_id) VALUES ('0CAF', $1)`, [onA.ida]);
      await push(a, b, deviceB);
      await pause();
      await a.query('UPDATE employees SET deleted_at = NOW() WHERE id = $1', [onA.ida]);
      await a.query(`UPDATE cards SET employee_id = $1, created_at = NOW() WHERE uid = '0CAF'`, [onA.bo]);
      const res = await push(a, b, deviceB);
      expect(res.cardConflicts).toBe(0);
      expect(await owner(b)).toBe(onB.bo);
      expect(await hints(b)).toEqual([]);
    });

    it('eine Zuordnung ohne Protokolleintrag (vor Active-Active) ist die frühere', async () => {
      const { onA, onB } = await zweiKunden();
      await b.query(`INSERT INTO cards (uid, employee_id) VALUES ('0CAF', $1)`, [onB.bo]);
      await b.query(`DELETE FROM change_log WHERE tbl = 'cards'`); // wie Altbestand
      await a.query(`INSERT INTO cards (uid, employee_id) VALUES ('0CAF', $1)`, [onA.ida]);
      expect((await push(a, b, deviceB)).cardConflicts).toBe(1);
      expect(await owner(b)).toBe(onB.bo);
      expect(await hints(b)).toEqual([{ uid: '0CAF', kept: onB.bo, lost: onB.ida }]);
    });
  });
});
