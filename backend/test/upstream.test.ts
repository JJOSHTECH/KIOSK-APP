// Abgleich v2 aus Sicht des Tablets (Betriebsmodi 4a): syncUpstream gegen einen echten HTTP-Server, zwei Tablets
// als eigene Datenbanken.
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Server } from 'node:http';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { hashKey, newDeviceKey } from '../src/auth.js';
import { refreshBalance } from '../src/balance.js';
import { refreshStockFromMovements } from '../src/inventory.js';
import { nodeId } from '../src/hlc.js';
import { BASELINE_START, baselineStamp, ensureBaseline, SYNC_V2_PAGE } from '../src/replication.js';
import { syncUpstream, upstreamStatus, UpstreamError, type UpstreamConfig } from '../src/upstream.js';

const url = process.env.TEST_DATABASE_URL;
const dbUrl = (name: string) => {
  const u = new URL(url!);
  u.pathname = `/${name}`;
  return u.toString();
};
const NAMES = ['kiosk_up_server', 'kiosk_up_a', 'kiosk_up_b'];

let server: pg.Pool;
let a: pg.Pool;
let b: pg.Pool;
let http: Server;
let base = '';
const cfg: Record<'a' | 'b', UpstreamConfig> = { a: { url: '', deviceKey: '' }, b: { url: '', deviceKey: '' } };

const one = async (db: pg.Pool, sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0];
const count = async (db: pg.Pool, tbl: string) => Number((await one(db, `SELECT COUNT(*) AS n FROM ${tbl}`)).n);

async function addDevice(name: string) {
  const key = newDeviceKey();
  await server.query(`INSERT INTO devices (name, api_key_hash, key_prefix) VALUES ($1, $2, $3)`, [name, hashKey(key), key.slice(0, 8)]);
  return key;
}

describe.skipIf(!url)('Abgleich v2 vom Tablet aus (Betriebsmodi 4a)', () => {
  beforeAll(async () => {
    const admin = new pg.Pool({ connectionString: url });
    const schema = fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8');
    for (const name of NAMES) {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.query(`CREATE DATABASE ${name}`);
      const p = new pg.Pool({ connectionString: dbUrl(name) });
      await p.query(schema);
      await p.query(schema); // zweimal: das Schema muss wiederholt einspielbar bleiben
      await p.end();
    }
    await admin.end();
    [server, a, b] = NAMES.map((n) => new pg.Pool({ connectionString: dbUrl(n) }));
    const app = createApp({ pool: server, adminToken: 'x'.repeat(32), apiLimit: 100_000, appReleasesUrl: null, activeActive: true });
    http = app.listen(0);
    await new Promise((r) => http.once('listening', r));
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  }, 60_000); // Datenbanken anlegen dauert, wenn die anderen Testdateien gleichzeitig ihre anlegen.
  afterAll(async () => {
    await new Promise((r) => http?.close(r));
    for (const p of [server, a, b]) await p?.end();
  });
  beforeEach(async () => {
    for (const p of [server, a, b]) {
      await p.query('TRUNCATE change_log, transactions, stock_movements, cards, employees, products, categories, devices, settings, admin_users RESTART IDENTITY CASCADE');
      await p.query(`UPDATE upstream_sync SET server_node = NULL, sent_seq = 0, server_seq = $1, deferred = '{}', clock_drift = false, last_ok_at = NULL, last_error = NULL, last_error_at = NULL`, [BASELINE_START]);
      await p.query('UPDATE node_clock SET baseline_at = NULL');
    }
    cfg.a = { url: base, deviceKey: await addDevice('Tablet A') };
    cfg.b = { url: base + '/', deviceKey: await addDevice('Tablet B') };
  }, 30_000); // TRUNCATE in drei Datenbanken, während die anderen Testdateien laufen.

  it('gleicht zwei Tablets über den Server ab, ohne Echo und ohne Doppeltes', async () => {
    await server.query(`INSERT INTO employees (name, email) VALUES ('Anna', 'anna@example.org')`);
    await server.query(`INSERT INTO products (name, price_cents) VALUES ('Mate', 150)`);
    expect(await syncUpstream(a, cfg.a)).toMatchObject({ sent: 0, received: 2 });
    expect(await syncUpstream(b, cfg.b)).toMatchObject({ sent: 0, received: 2 });
    expect((await one(a, `SELECT email FROM employees`)).email).toBeNull();

    // A verkauft, B benennt um, der Server ändert den Preis.
    const emp = await one(a, `SELECT id FROM employees`);
    const prod = await one(a, `SELECT id FROM products`);
    await a.query(`INSERT INTO transactions (employee_id, product_id, amount_cents, client_id) VALUES ($1, $2, 150, gen_random_uuid())`, [emp.id, prod.id]);
    await refreshBalance(a, emp.id);
    await b.query(`UPDATE products SET name = 'Club-Mate'`);
    await server.query(`UPDATE products SET price_cents = 160`);

    expect(await syncUpstream(a, cfg.a)).toMatchObject({ sent: 1, applied: 1, received: 1 });
    expect(await syncUpstream(b, cfg.b)).toMatchObject({ sent: 1, applied: 1, received: 2 }); // Verkauf von A, Preis
    expect(await syncUpstream(a, cfg.a)).toMatchObject({ sent: 0, received: 1 }); // Umbenennung von B

    for (const db of [server, a, b]) {
      expect(await one(db, `SELECT name, price_cents::int AS price_cents FROM products`)).toEqual({ name: 'Club-Mate', price_cents: 160 });
      expect(Number((await one(db, `SELECT balance_cents FROM employees`)).balance_cents)).toBe(-150);
      expect(await count(db, 'transactions')).toBe(1);
    }
    // Nichts Neues: beide Seiten leer, eine Anfrage.
    expect(await syncUpstream(a, cfg.a)).toMatchObject({ sent: 0, applied: 0, received: 0, requests: 1 });
    expect(await syncUpstream(b, cfg.b)).toMatchObject({ sent: 0, applied: 0, received: 0, requests: 1 });
    const st = await upstreamStatus(a);
    expect(st).toMatchObject({ server_node: await nodeId(server), deferred: 0, clock_drift: false, last_error: null });
    expect(st.last_ok_at).toBeTruthy();
  });

  it('holt den Grundbestand: Datensätze aus der Zeit vor dem Änderungsprotokoll (4b)', async () => {
    // Altbestand am Server: ohne Protokolleinträge, wie vor 2f.
    await server.query(`INSERT INTO settings (key, value) VALUES ('kiosk_name', '"Altbau"')`);
    await server.query(`INSERT INTO categories (name) VALUES ('Getränke')`);
    await server.query(`INSERT INTO products (name, price_cents, category_id) VALUES ('Mate', 150, 1), ('Cola', 120, 1)`);
    await server.query(`INSERT INTO employees (name, email) VALUES ('Anna', 'anna@example.org'), ('Ben', NULL)`);
    await server.query(`INSERT INTO cards (uid, employee_id) VALUES ('04AABB', 1)`);
    await server.query(`INSERT INTO transactions (employee_id, amount_cents, client_id) VALUES (1, -1000, gen_random_uuid())`);
    await server.query(`INSERT INTO transactions (employee_id, product_id, amount_cents, client_id) VALUES (1, 1, 150, gen_random_uuid())`);
    await server.query(`INSERT INTO transactions (employee_id, amount_cents, source, reverses_id, client_id) VALUES (1, -150, 'storno', 2, gen_random_uuid())`);
    await server.query(`INSERT INTO stock_movements (product_id, delta, stock_after, reason) VALUES (1, 24, 24, 'purchase')`);
    await refreshStockFromMovements(server, 1);
    await server.query(`UPDATE employees SET deleted_at = NOW() WHERE name = 'Ben'`);
    await server.query('TRUNCATE change_log');
    await refreshBalance(server, 1);
    // Nach 2f geändert: Preis von Mate. Das Protokoll hat dafür nur ein U, kein I.
    await server.query(`UPDATE products SET price_cents = 160 WHERE name = 'Mate'`);
    // Am Tablet steht schon eine Standard-Einstellung ohne Eintrag (wie nach dem Einspielen des Schemas).
    await a.query(`INSERT INTO settings (key, value) VALUES ('kiosk_name', '"Kiosk"')`);
    await a.query('TRUNCATE change_log');

    const r = await syncUpstream(a, cfg.a);
    expect(r.sent).toBe(0);
    expect(r.received).toBe(12); // 11 Datensätze + Preisänderung
    // Grundbestand liegt vor allen anderen Einträgen, mit dem ältesten Stempel.
    const log = (await server.query(`SELECT seq::int AS seq, hlc, tbl, op FROM change_log ORDER BY seq`)).rows;
    const stamp = baselineStamp(await nodeId(server));
    expect(log.map((x) => [x.tbl, x.op, x.seq < 0, x.hlc === stamp])).toEqual([
      ...['settings', 'categories', 'products', 'products', 'employees', 'employees', 'cards',
        'transactions', 'transactions', 'transactions', 'stock_movements'].map((t) => [t, 'I', true, true]),
      ['products', 'U', false, false],
    ]);
    expect(await ensureBaseline(server)).toBe(0); // nur einmal

    for (const db of [server, a]) {
      expect((await db.query(`SELECT name, price_cents::int AS p FROM products ORDER BY name`)).rows).toEqual([
        { name: 'Cola', p: 120 }, { name: 'Mate', p: 160 },
      ]);
      expect((await one(db, `SELECT value FROM settings WHERE key = 'kiosk_name'`)).value).toBe('Altbau');
      expect(await one(db, `SELECT e.name, e.balance_cents::int AS b, c.uid FROM employees e JOIN cards c ON c.employee_id = e.id`))
        .toEqual({ name: 'Anna', b: 1000, uid: '04AABB' });
      expect((await one(db, `SELECT deleted_at IS NOT NULL AS d FROM employees WHERE name = 'Ben'`)).d).toBe(true);
      expect((await one(db, `SELECT stock::int AS s FROM products WHERE name = 'Mate'`)).s).toBe(24);
      expect((await one(db, `SELECT r.amount_cents::int AS a FROM transactions s JOIN transactions r ON r.id = s.reverses_id`)).a).toBe(150);
    }
    expect((await one(a, `SELECT email FROM employees WHERE name = 'Anna'`)).email).toBeNull(); // E-Mail nie ans Tablet
    // Feldstempel auf beiden Seiten gleich: Ein älterer fremder Preis verliert hier wie dort.
    const stamps = async (db: pg.Pool) => (await db.query(
      `SELECT hlc FROM change_log WHERE tbl = 'products' AND data ? 'price_cents' ORDER BY hlc`)).rows.map((x) => x.hlc);
    expect(await stamps(a)).toEqual(await stamps(server));
    // Ein zweites Tablet bekommt dasselbe.
    expect(await syncUpstream(b, cfg.b)).toMatchObject({ received: 12 });
    expect(await count(b, 'transactions')).toBe(3);
    expect(await syncUpstream(a, cfg.a)).toMatchObject({ sent: 0, received: 0, requests: 1 });
  });

  it('schickt und holt große Stände seitenweise', async () => {
    await a.query(`INSERT INTO categories (name) SELECT 'A' || g FROM generate_series(1, $1::int) g`, [SYNC_V2_PAGE + 20]);
    await server.query(`INSERT INTO categories (name) SELECT 'S' || g FROM generate_series(1, $1::int) g`, [SYNC_V2_PAGE + 5]);
    const r = await syncUpstream(a, cfg.a);
    expect(r).toMatchObject({ sent: SYNC_V2_PAGE + 20, received: SYNC_V2_PAGE + 5 });
    expect(r.requests).toBeGreaterThanOrEqual(2);
    expect(await count(server, 'categories')).toBe(2 * SYNC_V2_PAGE + 25);
    expect(await count(a, 'categories')).toBe(2 * SYNC_V2_PAGE + 25);
    // Die übernommenen Server-Einträge stehen jetzt im Protokoll von A, gehen aber nicht zurück.
    expect(await syncUpstream(a, cfg.a)).toMatchObject({ sent: 0, received: 0, requests: 1 });
  });

  it('schickt zurückgestellte Einträge wieder, bis der Server sie annimmt (Uhrvorlauf)', async () => {
    await server.query(`INSERT INTO employees (name) VALUES ('Anna')`);
    await syncUpstream(a, cfg.a);
    const emp = await one(a, `SELECT id FROM employees`);
    // Uhr von A 10 min vor: neue Kategorie und ein Verkauf.
    await a.query(`UPDATE node_clock SET wall_ms = $1`, [Date.now() + 10 * 60_000]);
    await a.query(`INSERT INTO categories (name) VALUES ('Neu')`);
    await a.query(`INSERT INTO transactions (employee_id, amount_cents, client_id, source) VALUES ($1, 500, 'drift-1', 'topup')`, [emp.id]);
    await refreshBalance(a, emp.id);

    const r = await syncUpstream(a, cfg.a);
    expect(r).toMatchObject({ sent: 2, applied: 1, deferred: 1, clockDrift: true });
    expect(await count(server, 'transactions')).toBe(1);
    expect(await count(server, 'categories')).toBe(0);
    expect(await upstreamStatus(a)).toMatchObject({ deferred: 1, clock_drift: true });
    // Noch einmal: nur der zurückgestellte Eintrag geht wieder mit, der Verkauf nicht.
    expect(await syncUpstream(a, cfg.a)).toMatchObject({ sent: 1, applied: 0, deferred: 1 });
    expect(await count(server, 'transactions')).toBe(1);
    // Der Verkauf kam mit dem Stempel des Servers zurück und liegt am Tablet nur einmal vor.
    expect(await count(a, 'transactions')).toBe(1);

    // Die Zeit hat den Stempel eingeholt (hier: Stempel zurückgesetzt).
    await a.query(`UPDATE node_clock SET wall_ms = 0, counter = 0`);
    const own = await nodeId(a);
    await a.query(`UPDATE change_log SET hlc = kiosk_hlc_now() WHERE tbl = 'categories' AND hlc LIKE '%' || $1`, [own]);
    expect(await syncUpstream(a, cfg.a)).toMatchObject({ sent: 1, applied: 1, deferred: 0, clockDrift: false });
    expect(await count(server, 'categories')).toBe(1);
    expect(await upstreamStatus(a)).toMatchObject({ deferred: 0, clock_drift: false });
  });

  it('meldet Fehler, hält den Stand fest und übernimmt nichts von einem fremden Server', async () => {
    await a.query(`INSERT INTO categories (name) VALUES ('K')`);
    const wrong = { url: base, deviceKey: 'kio_falsch' };
    await expect(syncUpstream(a, wrong)).rejects.toMatchObject({ status: 401 });
    expect(await upstreamStatus(a)).toMatchObject({ sent_seq: 0, last_error: expect.stringContaining('401') });
    await expect(syncUpstream(a, { url: 'http://127.0.0.1:1', deviceKey: 'x' })).rejects.toBeInstanceOf(UpstreamError);

    // Ein zweiter Lauf, während einer läuft, startet keinen eigenen.
    const [r1, r2] = await Promise.all([syncUpstream(a, cfg.a), syncUpstream(a, cfg.a)]);
    expect(r1).toBe(r2);
    expect(await count(server, 'categories')).toBe(1);
    expect((await upstreamStatus(a)).last_error).toBeNull();

    // Anderer Server (z. B. neu aufgesetzt): Abbruch, nichts übernommen.
    await server.query(`INSERT INTO products (name, price_cents) VALUES ('Mate', 150)`);
    await a.query(`UPDATE upstream_sync SET server_node = gen_random_uuid()`);
    await expect(syncUpstream(a, cfg.a)).rejects.toThrow(/Anderer Server/);
    expect(await count(a, 'products')).toBe(0);
  });
});
