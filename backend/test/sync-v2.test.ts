// Endpunkt /api/device/sync/v2 (Betriebsmodi 3c): Server über HTTP, Tablet als zweite Datenbank, die mit
// exportChanges/importChanges arbeitet – so wie es das Tablet (Weg B) später tut.
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { hashKey, newDeviceKey } from '../src/auth.js';
import { nodeId } from '../src/hlc.js';
import { refreshBalance } from '../src/balance.js';
import { exportChanges, importChanges, SYNC_V2_PAGE, type WireChange } from '../src/replication.js';

const url = process.env.TEST_DATABASE_URL;
const dbUrl = (name: string) => {
  const u = new URL(url!);
  u.pathname = `/${name}`;
  return u.toString();
};

let server: pg.Pool;
let tablet: pg.Pool;
let app: ReturnType<typeof createApp>;
let key = '';
let deviceId = 0;
let tabletNode = '';
// Stand des Tablets: bis wohin es eigene Einträge geschickt und Server-Einträge übernommen hat.
let sentSeq = 0;
let serverSeq = 0;

const one = async (db: pg.Pool, sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0];
const post = (body: Record<string, unknown>, k = key, a = app) =>
  request(a).post('/api/device/sync/v2').set('Authorization', `Bearer ${k}`).send(body);

/** Ein vollständiger Abgleich aus Sicht des Tablets, mit Nachfragen, solange der Server more meldet. */
async function syncTablet() {
  const mine = await exportChanges(tablet, sentSeq, SYNC_V2_PAGE);
  let res = await post({ nodeId: tabletNode, afterSeq: serverSeq, changes: mine.changes });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  sentSeq = mine.lastSeq;
  const first = res.body;
  for (;;) {
    await importChanges(tablet, res.body.changes as WireChange[]);
    serverSeq = res.body.lastSeq;
    if (!res.body.more) break;
    res = await post({ nodeId: tabletNode, afterSeq: serverSeq, changes: [] });
    expect(res.status).toBe(200);
  }
  return first;
}

describe.skipIf(!url)('Abgleich v2 über /api/device/sync/v2 (Betriebsmodi 3c)', () => {
  beforeAll(async () => {
    const admin = new pg.Pool({ connectionString: url });
    const schema = fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8');
    for (const name of ['kiosk_v2_server', 'kiosk_v2_tablet']) {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.query(`CREATE DATABASE ${name}`);
      const p = new pg.Pool({ connectionString: dbUrl(name) });
      await p.query(schema);
      await p.end();
    }
    await admin.end();
    server = new pg.Pool({ connectionString: dbUrl('kiosk_v2_server') });
    tablet = new pg.Pool({ connectionString: dbUrl('kiosk_v2_tablet') });
    app = createApp({ pool: server, adminToken: 'x'.repeat(32), apiLimit: 100_000, appReleasesUrl: null, activeActive: true });
    tabletNode = await nodeId(tablet);
  }, 60_000); // Datenbanken anlegen dauert, wenn die anderen Testdateien gleichzeitig ihre anlegen.
  afterAll(async () => {
    await server?.end();
    await tablet?.end();
  });
  beforeEach(async () => {
    for (const p of [server, tablet]) {
      await p.query('TRUNCATE change_log, transactions, stock_movements, cards, employees, products, categories, devices, settings, admin_users RESTART IDENTITY CASCADE');
    }
    sentSeq = 0;
    serverSeq = 0;
    key = newDeviceKey();
    deviceId = Number((await one(server, `INSERT INTO devices (name, api_key_hash, key_prefix) VALUES ('Tablet', $1, $2) RETURNING id`, [hashKey(key), key.slice(0, 8)])).id);
  });

  it('ist ohne Schalter gesperrt und braucht den Geräteschlüssel', async () => {
    const off = createApp({ pool: server, adminToken: 'x'.repeat(32), apiLimit: 100_000, appReleasesUrl: null });
    expect((await post({ nodeId: tabletNode, afterSeq: 0, changes: [] }, key, off)).status).toBe(403);
    expect((await post({ nodeId: tabletNode, afterSeq: 0, changes: [] }, 'kio_falsch')).status).toBe(401);
    await server.query('UPDATE devices SET is_active = false WHERE id = $1', [deviceId]);
    expect((await post({ nodeId: tabletNode, afterSeq: 0, changes: [] })).status).toBe(401);
  });

  it('prüft die Eingabe', async () => {
    expect((await post({ nodeId: 'kein-uuid', afterSeq: 0 })).status).toBe(400);
    expect((await post({ nodeId: tabletNode, afterSeq: 1.5 })).status).toBe(400);
    // Die eigene Knoten-ID des Servers darf ein Tablet nicht haben.
    expect((await post({ nodeId: await nodeId(server), afterSeq: 0 })).status).toBe(422);
    // Unbekannte Tabelle: 422, nichts übernommen.
    const bad = await post({ nodeId: tabletNode, afterSeq: 0, changes: [{ seq: 1, hlc: '0'.repeat(12) + '-0000-' + tabletNode, table: 'devices', key: tabletNode, op: 'I', data: {} }] });
    expect(bad.status).toBe(422);
  });

  it('bringt Änderungen in beide Richtungen, ohne Echo, und Buchungen mit dem Gerät', async () => {
    await server.query(`INSERT INTO employees (name, email) VALUES ('Anna', 'anna@example.org')`);
    await server.query(`INSERT INTO products (name, price_cents) VALUES ('Mate', 150)`);
    let first = await syncTablet();
    expect(first.applied).toBe(0);
    const anna = await one(tablet, `SELECT * FROM employees WHERE name = 'Anna'`);
    expect(anna).toBeTruthy();
    // E-Mail-Adressen gehen nicht an das Tablet.
    expect(anna.email).toBeNull();
    expect((await one(tablet, `SELECT price_cents::int AS price_cents FROM products WHERE name = 'Mate'`)).price_cents).toBe(150);

    // Tablet verkauft und benennt um; Server ändert gleichzeitig den Preis.
    const emp = await one(tablet, `SELECT id FROM employees WHERE name = 'Anna'`);
    const prod = await one(tablet, `SELECT id FROM products WHERE name = 'Mate'`);
    await tablet.query(
      `INSERT INTO transactions (employee_id, product_id, amount_cents, client_id) VALUES ($1, $2, 150, gen_random_uuid())`,
      [emp.id, prod.id]
    );
    await refreshBalance(tablet, emp.id); // wie der Verkauf am Knoten selbst
    await tablet.query(`UPDATE products SET name = 'Club-Mate' WHERE id = $1`, [prod.id]);
    await server.query(`UPDATE products SET price_cents = 160 WHERE name = 'Mate'`);
    first = await syncTablet();
    expect(first.applied).toBe(2);
    // Zurück kommt nur die Preisänderung, nicht das eben Geschickte.
    expect(first.changes.map((c: WireChange) => `${c.table} ${c.op} ${Object.keys(c.data ?? {}).join(',')}`)).toEqual(['products U price_cents']);

    for (const db of [server, tablet]) {
      const p = await one(db, `SELECT name, price_cents::int AS price_cents FROM products`);
      expect(p).toEqual({ name: 'Club-Mate', price_cents: 160 });
      expect(Number((await one(db, `SELECT balance_cents FROM employees`)).balance_cents)).toBe(-150);
    }
    expect(Number((await one(server, `SELECT device_id FROM transactions`)).device_id)).toBe(deviceId);
    // E-Mail bleibt am Server erhalten.
    expect((await one(server, `SELECT email FROM employees`)).email).toBe('anna@example.org');

    // Ein zweiter Abgleich ohne Neues ist leer; dieselben Änderungen noch einmal schicken bewirkt nichts.
    const again = await post({ nodeId: tabletNode, afterSeq: serverSeq, changes: (await exportChanges(tablet, 0)).changes });
    expect(again.body).toMatchObject({ applied: 0, changes: [], more: false });
    expect(Number((await one(server, `SELECT COUNT(*) AS n FROM transactions`)).n)).toBe(1);
  });

  it('liefert große Stände seitenweise (more)', async () => {
    await server.query(`INSERT INTO categories (name) SELECT 'K' || g FROM generate_series(1, $1::int) g`, [SYNC_V2_PAGE + 20]);
    const first = await syncTablet();
    expect(first.more).toBe(true);
    expect(first.changes).toHaveLength(SYNC_V2_PAGE);
    expect(Number((await one(tablet, `SELECT COUNT(*) AS n FROM categories`)).n)).toBe(SYNC_V2_PAGE + 20);
  });

  it('nimmt bei mehr als 5 Minuten Uhrvorlauf nur Verkäufe an und stellt Stammdaten zurück (3d)', async () => {
    await server.query(`INSERT INTO employees (name) VALUES ('Anna')`);
    await server.query(`INSERT INTO products (name, price_cents) VALUES ('Mate', 150)`);
    await syncTablet();
    const emp = await one(tablet, `SELECT id FROM employees`);
    const mate = await one(tablet, `SELECT id FROM products WHERE name = 'Mate'`);
    // Am Tablet: neue Kategorie mit neuem Produkt, ein Verkauf davon und einer von Mate (mit Lagerbewegung).
    const cat = await one(tablet, `INSERT INTO categories (name) VALUES ('Neu') RETURNING id`);
    const neu = await one(tablet, `INSERT INTO products (name, price_cents, category_id) VALUES ('Neu-Cola', 120, $1) RETURNING id`, [cat.id]);
    const sale = await one(tablet, `INSERT INTO transactions (employee_id, product_id, amount_cents, client_id) VALUES ($1, $2, 150, 'drift-1') RETURNING id`, [emp.id, mate.id]);
    await tablet.query(`INSERT INTO stock_movements (product_id, delta, stock_after, reason, transaction_id) VALUES ($1, -1, -1, 'sale', $2)`, [mate.id, sale.id]);
    await tablet.query(`INSERT INTO transactions (employee_id, product_id, amount_cents, client_id) VALUES ($1, $2, 120, 'drift-2')`, [emp.id, neu.id]);

    // Die Uhr des Tablets geht 10 min vor: Stempel entsprechend verschieben.
    // (Nur die eigenen; die vom Server übernommenen Einträge tragen dessen Stempel.)
    const mine = (await exportChanges(tablet, 0)).changes.filter((c) => c.hlc.endsWith(tabletNode));
    const ahead = (Date.now() + 10 * 60_000).toString(16).padStart(12, '0');
    const drifted = mine.map((c) => ({ ...c, hlc: ahead + c.hlc.slice(12) }));
    const seqOf = (tbl: string, pred: (c: WireChange) => boolean = () => true) => mine.filter((c) => c.table === tbl && pred(c)).map((c) => c.seq);
    const res = await post({ nodeId: tabletNode, afterSeq: serverSeq, changes: drifted });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.clockDrift).toBe(true);
    // Zurückgestellt: Kategorie und Produkt (Stammdaten) und der Verkauf des neuen Produkts (verweist darauf).
    const expected = [...seqOf('categories'), ...seqOf('products'), ...seqOf('transactions', (c) => c.data?.client_id === 'drift-2')].sort((x, y) => x - y);
    expect(res.body.deferred).toEqual(expected);
    expect(res.body.applied).toBe(2); // Verkauf von Mate und seine Lagerbewegung
    expect(Number((await one(server, `SELECT balance_cents FROM employees`)).balance_cents)).toBe(-150);
    expect(Number((await one(server, `SELECT stock FROM products WHERE name = 'Mate'`)).stock)).toBe(-1);
    expect(Number((await one(server, `SELECT COUNT(*) AS n FROM categories`)).n)).toBe(0);
    // Der falsche Stempel landet nicht im Protokoll des Servers, seine Uhr bleibt unberührt.
    const serverNode = await nodeId(server);
    const log = (await server.query(`SELECT hlc FROM change_log WHERE tbl IN ('transactions', 'stock_movements')`)).rows;
    expect(log).toHaveLength(2);
    for (const r of log) {
      expect(r.hlc.endsWith(serverNode)).toBe(true);
      expect(r.hlc < ahead).toBe(true);
    }

    // Dieselben Einträge noch einmal: kein zweiter Verkauf.
    const again = await post({ nodeId: tabletNode, afterSeq: serverSeq, changes: drifted });
    expect(again.body).toMatchObject({ applied: 0, clockDrift: true, deferred: expected });
    expect(Number((await one(server, `SELECT COUNT(*) AS n FROM transactions`)).n)).toBe(1);

    // Der Verkauf kommt mit dem Stempel des Servers zurück und wird am Tablet nicht doppelt angelegt.
    const back = await post({ nodeId: tabletNode, afterSeq: serverSeq, changes: [] });
    await importChanges(tablet, back.body.changes as WireChange[]);
    expect(Number((await one(tablet, `SELECT COUNT(*) AS n FROM transactions`)).n)).toBe(2);

    // Uhr stimmt wieder: Die zurückgestellten Einträge gehen durch.
    const later = await post({ nodeId: tabletNode, afterSeq: back.body.lastSeq, changes: mine.filter((c) => expected.includes(c.seq)) });
    expect(later.body).toMatchObject({ applied: 3, clockDrift: false, deferred: [] });
    expect(Number((await one(server, `SELECT balance_cents FROM employees`)).balance_cents)).toBe(-270);
    expect((await one(server, `SELECT c.name FROM products p JOIN categories c ON c.id = p.category_id WHERE p.name = 'Neu-Cola'`)).name).toBe('Neu');
  });
});
