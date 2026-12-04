// Sortiment exportieren und in einen zweiten, leeren Server importieren (zwei eigene Datenbanken).
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { MemoryMailer } from '../src/mail.js';

const url = process.env.TEST_DATABASE_URL;
const ADMIN = 'test-admin-token-0123456789abcdef';
const dbUrl = (db: string) => { const u = new URL(url!); u.pathname = '/' + db; return u.toString(); };
const imager = { async process() { return { original: Buffer.from('JPEG'), cutout: Buffer.from('PNG-cut'), styled: Buffer.from('PNG-style') }; } };
const cookieOf = (res: request.Response) => ((res.headers['set-cookie'] as unknown as string[]) ?? []).map((c) => c.split(';')[0]).join('; ');

interface Server { pool: pg.Pool; app: ReturnType<typeof createApp>; cookie: string }
const servers: Record<string, Server> = {};
const as = (s: Server, r: request.Test) => r.set('Cookie', s.cookie).set('X-Kiosk', '1');

async function server(db: string): Promise<Server> {
  const root = new pg.Client({ connectionString: url });
  await root.connect();
  await root.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  await root.query(`CREATE DATABASE ${db}`);
  await root.end();
  const pool = new pg.Pool({ connectionString: dbUrl(db) });
  await pool.query(fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8'));
  const app = createApp({ pool, adminToken: ADMIN, loginLimit: 1000, apiLimit: 100_000, mailer: new MemoryMailer(),
    publicUrl: 'https://kiosk.test', imager, appReleasesUrl: null });
  const setup = await request(app).post('/api/admin/auth/setup').set('X-Kiosk', '1')
    .send({ setupToken: ADMIN, username: 'chef', password: 'geheim-genug-123', displayName: 'Chef', email: 'chef@example.org' });
  expect(setup.status).toBe(201);
  return { pool, app, cookie: cookieOf(setup) };
}

describe.skipIf(!url)('Sortiment', () => {
  beforeAll(async () => {
    servers.a = await server('kiosk_test_sort_a');
    servers.b = await server('kiosk_test_sort_b');
  });
  afterAll(async () => {
    for (const s of Object.values(servers)) await s.pool.end();
    const root = new pg.Client({ connectionString: url });
    await root.connect();
    for (const db of ['kiosk_test_sort_a', 'kiosk_test_sort_b']) await root.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await root.end();
  });

  it('exportiert Kategorien, Produkte, Bilder und Einstellungen und spielt sie in einen leeren Server ein', async () => {
    const { a, b } = servers;
    const pct = (value: number) => ({ kind: 'pct', value });
    await as(a, request(a.app).put('/api/admin/settings/pricing-defaults')).send({ margin: pct(2000), tax: pct(1900), deposit: null });
    await as(a, request(a.app).put('/api/admin/settings/general')).send({ kioskName: 'Snackbar', cartSeconds: 12, sessionSeconds: 30, soldOutPlacement: 'end' });
    await as(a, request(a.app).put('/api/admin/settings/reminders')).send({ monthlyEnabled: true, paymentInfo: 'IBAN DE00 1234' });
    const inv = (await as(a, request(a.app).get('/api/admin/settings/inventory'))).body;
    await as(a, request(a.app).put('/api/admin/settings/inventory')).send({ ...inv, recipients: ['chef@example.org'] });
    const cat = (await as(a, request(a.app).post('/api/admin/categories')).send({
      name: 'Getränke', defaults: { deposit: { inherit: false, value: { kind: 'abs', value: 25 } } } })).body;
    await as(a, request(a.app).post(`/api/admin/categories/${cat.id}/image`)).set('Content-Type', 'image/jpeg').send(Buffer.from('x'));
    const inherit = { margin: true, tax: true, deposit: true };
    const mate = (await as(a, request(a.app).post('/api/admin/products')).send({ name: 'Mate', categoryId: cat.id, pricing: { purchasePriceCents: 100 }, inherit })).body;
    await as(a, request(a.app).post(`/api/admin/products/${mate.id}/image`)).set('Content-Type', 'image/jpeg').send(Buffer.from('x'));
    await as(a, request(a.app).put(`/api/admin/inventory/${mate.id}`)).send({ stockMin: 5 });
    await a.pool.query('UPDATE products SET stock = 17, stock_shelf = 4 WHERE id = $1', [mate.id]);
    const alt = (await as(a, request(a.app).post('/api/admin/products')).send({ name: 'Alt', priceCents: 90 })).body;
    await as(a, request(a.app).put(`/api/admin/products/${alt.id}/discontinued`)).send({ discontinued: true });
    const weg = (await as(a, request(a.app).post('/api/admin/products')).send({ name: 'Weg', priceCents: 90 })).body;
    await as(a, request(a.app).delete(`/api/admin/products/${weg.id}`));

    const ex = await as(a, request(a.app).get('/api/admin/sortiment/export'));
    expect(ex.status).toBe(200);
    expect(ex.headers['content-disposition']).toMatch(/attachment; filename="sortiment-\d{4}-\d\d-\d\d\.json"/);
    const datei = JSON.stringify(ex.body);
    expect(datei).not.toContain('chef@example.org'); // keine E-Mail-Adressen
    expect(ex.body.products.map((p: { name: string }) => p.name)).toEqual(['Mate', 'Alt']);

    const im = await as(b, request(b.app).post('/api/admin/sortiment/import')).send(ex.body);
    expect(im.status).toBe(200);
    expect(im.body).toEqual({ added: 3, restored: 0, updated: 0, unchanged: 0, settings: true });

    const prods = (await as(b, request(b.app).get('/api/admin/products'))).body;
    const m = prods.find((p: { name: string }) => p.name === 'Mate');
    expect(m).toMatchObject({ price_cents: mate.price_cents, margin_value: 2000, tax_value: 1900, deposit_value: 25, inherit });
    const row = (await b.pool.query("SELECT stock, stock_shelf, stock_min FROM products WHERE name = 'Mate'")).rows[0];
    expect(row).toEqual({ stock: null, stock_shelf: null, stock_min: 5 });
    expect((await b.pool.query("SELECT discontinued_at IS NOT NULL AS d FROM products WHERE name = 'Alt'")).rows[0].d).toBe(true);
    expect((await request(b.app).get(`/api/images/products/${m.id}?variant=cutout`)).body.toString()).toBe('PNG-cut');
    const cats = (await as(b, request(b.app).get('/api/admin/categories'))).body;
    expect(cats).toMatchObject([{ name: 'Getränke', product_count: 1, defaults: { deposit: { inherit: false, value: { kind: 'abs', value: 25 } } } }]);
    expect(cats[0].image_url).toBeTruthy();
    expect((await as(b, request(b.app).get('/api/admin/settings/general'))).body.kioskName).toBe('Snackbar');
    expect((await as(b, request(b.app).get('/api/admin/settings/reminders'))).body.paymentInfo).toBe('IBAN DE00 1234');
    expect((await as(b, request(b.app).get('/api/admin/settings/inventory'))).body.recipients).toEqual([]);
    for (const t of ['employees', 'transactions', 'devices', 'stock_movements', 'product_cost_log'])
      expect(Number((await b.pool.query(`SELECT COUNT(*) AS n FROM ${t}`)).rows[0].n)).toBe(0);

    // Zweites Mal: nichts doppelt, Vorhandenes und Einstellungen bleiben
    await as(b, request(b.app).put('/api/admin/settings/general')).send({ kioskName: 'Snacks', cartSeconds: 12, sessionSeconds: 30, soldOutPlacement: 'end' });
    const nochmal = await as(b, request(b.app).post('/api/admin/sortiment/import')).send(ex.body);
    expect(nochmal.body).toEqual({ added: 0, restored: 0, updated: 0, unchanged: 3, settings: false });
    expect(Number((await b.pool.query('SELECT COUNT(*) AS n FROM products')).rows[0].n)).toBe(2);
    expect((await as(b, request(b.app).get('/api/admin/settings/general'))).body.kioskName).toBe('Snacks');
  });

  it('Reimport stellt versehentlich Gelöschtes wieder her; mit overwrite gilt die Datei', async () => {
    const { b } = servers;
    const ex = (await as(b, request(b.app).get('/api/admin/sortiment/export'))).body;
    const ids = async () => Object.fromEntries((await b.pool.query('SELECT name, id, category_id, price_cents, deleted_at FROM products')).rows.map((r) => [r.name, r]));
    const vorher = await ids();
    const cat = (await b.pool.query("SELECT id FROM categories WHERE name = 'Getränke'")).rows[0].id;
    await b.pool.query("UPDATE products SET stock = 3 WHERE name = 'Mate'");
    await as(b, request(b.app).delete(`/api/admin/products/${vorher.Mate.id}`));
    await as(b, request(b.app).delete(`/api/admin/categories/${cat}`));
    await as(b, request(b.app).patch(`/api/admin/products/${vorher.Alt.id}`)).send({ priceCents: 999 });

    const re = await as(b, request(b.app).post('/api/admin/sortiment/import')).send(ex);
    expect(re.body).toEqual({ added: 0, restored: 2, updated: 0, unchanged: 1, settings: false });
    const nach = await ids();
    expect(nach.Mate).toMatchObject({ id: vorher.Mate.id, category_id: cat, deleted_at: null }); // gleiche IDs
    expect((await b.pool.query("SELECT stock FROM products WHERE name = 'Mate'")).rows[0].stock).toBe(3); // Bestand bleibt
    expect(nach.Alt.price_cents).toBe('999'); // ohne overwrite unverändert

    const ow = await as(b, request(b.app).post('/api/admin/sortiment/import?overwrite=1')).send(ex);
    expect(ow.body).toEqual({ added: 0, restored: 0, updated: 3, unchanged: 0, settings: true });
    expect((await ids()).Alt.price_cents).toBe(vorher.Alt.price_cents);
  });

  it('Import ohne Anmeldung, mit kaputter Datei oder über 1 MB', async () => {
    const { b } = servers;
    expect((await request(b.app).post('/api/admin/sortiment/import').set('X-Kiosk', '1').send({})).status).toBe(401);
    expect((await as(b, request(b.app).post('/api/admin/sortiment/import')).send({ format: 'anders' })).status).toBe(400);
    // Großer Body (Bilder) geht durch das eigene Limit (kein 413)
    const gross = { format: 'kiosk-sortiment', version: 1, exportedAt: '', settings: {}, categories: [],
      products: [{ name: 'Groß', price_cents: 1, category: null, purchase_price_cents: null, margin_kind: null, margin_value: null,
        margin_inherit: false, tax_kind: null, tax_value: null, tax_inherit: false, deposit_kind: null, deposit_value: null,
        deposit_inherit: false, stock_min: null, rounding_mode: 'global', rounding_step: null, rounding_minus: 0, rounding_down: false,
        discontinued: false, image: { variant: 'styled', original: Buffer.alloc(3_000_000).toString('base64'), cutout: '', styled: '' } }] };
    expect((await as(b, request(b.app).post('/api/admin/sortiment/import')).send(gross)).body).toMatchObject({ added: 1 });
  });
});
