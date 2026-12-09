// Läuft gegen eine echte, leere PostgreSQL-Datenbank (TEST_DATABASE_URL).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { hashPin } from '../src/pin.js';
import { MemoryMailer } from '../src/mail.js';
import { balanceMismatches, refreshBalance } from '../src/balance.js';
import { countStock, stockMismatches } from '../src/inventory.js';
import { exportChanges, LOCAL_ONLY_COLUMNS, REPLICATED_TABLES } from '../src/replication.js';
import { ClockDriftError, compareHlc, formatHlc, hlcNow, hlcReceive, nodeId, parseHlc } from '../src/hlc.js';

const url = process.env.TEST_DATABASE_URL;
const ADMIN = 'test-admin-token-0123456789abcdef';
const pool = new pg.Pool({ connectionString: url });
const mailer = new MemoryMailer();
// Bildverarbeitung im Test: liefert feste Bytes statt den Imager-Container aufzurufen.
const fakeImager = {
  calls: 0,
  async process(data: Buffer) {
    this.calls++;
    if (data.toString() === 'kaputt') throw new (await import('../src/images.js')).ImagerError('Kein Objekt erkannt', 422);
    return { original: Buffer.from('JPEG'), cutout: Buffer.from('PNG-cut'), styled: Buffer.from('PNG-style') };
  },
};
const app = createApp({ pool, adminToken: ADMIN, loginLimit: 1000, apiLimit: 100_000, mailer, publicUrl: 'https://kiosk.test', imager: fakeImager, appReleasesUrl: null });
// Angemeldeter Admin (Sitzungs-Cookie aus der Ersteinrichtung); ändernde Anfragen brauchen X-Kiosk.
let adminCookie = '';
const admin = (r: request.Test) => r.set('Cookie', adminCookie).set('X-Kiosk', '1');
const cookieOf = (res: request.Response) => ((res.headers['set-cookie'] as unknown as string[]) ?? []).map((c) => c.split(';')[0]).join('; ');

let deviceKey = '';

async function sync(body: Record<string, unknown>, key = deviceKey) {
  return request(app)
    .post('/api/device/sync')
    .set('Authorization', `Bearer ${key}`)
    .send({ clientTimestamp: Date.now(), lastEmployeeSync: 0, lastProductSync: 0, transactions: [], ...body });
}

afterAll(async () => pool.end());

describe.skipIf(!url)('Kiosk-API', () => {
  beforeAll(async () => {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await pool.query(fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8'));
    const setup = await request(app).post('/api/admin/auth/setup').set('X-Kiosk', '1')
      .send({ setupToken: ADMIN, username: 'chef', password: 'geheim-genug-123', displayName: 'Chef', email: 'chef@example.org' });
    expect(setup.status).toBe(201);
    adminCookie = cookieOf(setup);
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE transactions, sync_logs, cards, employees, products, product_images, categories, devices, settings RESTART IDENTITY CASCADE');
    const res = await admin(request(app).post('/api/admin/devices')).send({ name: 'Tablet Kantine' });
    deviceKey = res.body.apiKey;
  });

  describe('Zugang', () => {
    it('lehnt Admin-Aufrufe ohne oder mit falschem Token ab', async () => {
      expect((await request(app).get('/api/admin/customers')).status).toBe(401);
      expect((await request(app).get('/api/admin/customers').set('Cookie', 'kiosk_admin=falsch')).status).toBe(401);
      // Der frühere Admin-Token öffnet nichts mehr.
      expect((await request(app).get('/api/admin/customers').set('Authorization', `Bearer ${ADMIN}`)).status).toBe(401);
      expect((await admin(request(app).get('/api/admin/customers'))).status).toBe(200);
      // Alte Pfade ohne /admin gibt es nicht mehr.
      expect((await request(app).get('/api/customers').set('Cookie', adminCookie)).status).toBe(404);
    });

    it('lehnt Abgleich ohne gültigen Geräteschlüssel ab', async () => {
      expect((await sync({}, 'kio_unbekannt')).status).toBe(401);
      expect((await request(app).post('/api/device/sync').send({})).status).toBe(401);
    });

    it('ein Geräteschlüssel öffnet keine Admin-Endpunkte', async () => {
      const res = await request(app).get('/api/admin/customers').set('Authorization', `Bearer ${deviceKey}`);
      expect(res.status).toBe(401);
    });

    it('ein gesperrtes Tablet kommt nicht mehr durch', async () => {
      const devices = await admin(request(app).get('/api/admin/devices'));
      expect(devices.body[0].api_key).toBe(deviceKey.slice(0, 8));
      await admin(request(app).patch(`/api/admin/devices/${devices.body[0].id}`)).send({ isActive: false });
      expect((await sync({})).status).toBe(401);
    });

    it('ping meldet den Gerätenamen', async () => {
      const res = await request(app).get('/api/device/ping').set('Authorization', `Bearer ${deviceKey}`);
      expect(res.body.name).toBe('Tablet Kantine');
    });
  });

  describe('Abgleich', () => {
    let productId = 0;
    beforeEach(async () => {
      await admin(request(app).post('/api/admin/customers')).send({ email: 'k1@example.org', uid: '04a1b2c3', name: 'Max', balanceCents: 1000 });
      productId = (await admin(request(app).post('/api/admin/products')).send({ name: 'Kaffee', priceCents: 250 })).body.id;
    });

    it('liefert beim ersten Abgleich alle Kunden und Produkte', async () => {
      const res = await sync({});
      expect(res.status).toBe(200);
      expect(res.body.employees).toEqual([
        expect.objectContaining({ uid: '04A1B2C3', name: 'Max', balanceCents: 1000 }),
      ]);
      expect(res.body.products).toEqual([expect.objectContaining({ id: productId, priceCents: 250 })]);
    });

    it('bucht einen Kauf vom Guthaben ab', async () => {
      const clientId = randomUUID();
      const res = await sync({
        transactions: [{ clientId, employeeUid: '04A1B2C3', productId, amountCents: 250, timestamp: Date.now() }],
      });
      expect(res.body.transactions).toEqual([{ clientId, serverId: expect.any(Number), status: 'accepted' }]);
      expect(res.body.employees[0].balanceCents).toBe(750);
    });

    it('zählt dieselbe Buchung nur einmal', async () => {
      const tx = { clientId: randomUUID(), employeeUid: '04A1B2C3', productId, amountCents: 250, timestamp: Date.now() };
      const first = await sync({ transactions: [tx] });
      const second = await sync({ transactions: [tx] });
      expect(second.body.transactions[0].serverId).toBe(first.body.transactions[0].serverId);
      expect(second.body.employees[0].balanceCents).toBe(750);
    });

    it('nimmt Aufladungen vom Tablet an', async () => {
      const res = await sync({
        transactions: [{ clientId: randomUUID(), employeeUid: '04A1B2C3', productId: null, amountCents: -500, timestamp: Date.now() }],
      });
      expect(res.body.transactions[0].status).toBe('accepted');
      expect(res.body.employees[0].balanceCents).toBe(1500);
    });

    it('weist widersprüchliche oder unbekannte Buchungen einzeln ab', async () => {
      const ok = randomUUID();
      const res = await sync({
        transactions: [
          { clientId: randomUUID(), employeeUid: 'FFFF0000', productId, amountCents: 250, timestamp: Date.now() },
          { clientId: randomUUID(), employeeUid: '04A1B2C3', productId: null, amountCents: 250, timestamp: Date.now() },
          { clientId: randomUUID(), employeeUid: '04A1B2C3', productId: 9999, amountCents: 250, timestamp: Date.now() },
          { clientId: ok, employeeUid: '04A1B2C3', productId, amountCents: 250, timestamp: Date.now() },
        ],
      });
      expect(res.body.transactions.map((t: { status: string }) => t.status)).toEqual([
        'rejected', 'rejected', 'rejected', 'accepted',
      ]);
      expect(res.body.employees[0].balanceCents).toBe(750);
    });

    it('meldet Löschungen im Delta', async () => {
      const first = await sync({});
      const employees = await admin(request(app).get('/api/admin/customers'));
      await admin(request(app).delete(`/api/admin/customers/${employees.body[0].id}`));
      await admin(request(app).delete(`/api/admin/products/${productId}`));
      const res = await sync({ lastEmployeeSync: first.body.serverTimestamp, lastProductSync: first.body.serverTimestamp });
      expect(res.body.deletedEmployeeIds).toEqual([employees.body[0].id]);
      expect(res.body.deletedProductIds).toEqual([productId]);
      expect(res.body.employees).toEqual([]);
    });

    it('protokolliert den Abgleich', async () => {
      await sync({ transactions: [{ clientId: randomUUID(), employeeUid: '04A1B2C3', productId, amountCents: 250, timestamp: Date.now() }] });
      const logs = await admin(request(app).get('/api/admin/sync-logs'));
      expect(logs.body[0]).toMatchObject({ status: 'success', transactions_sent: 1, transactions_accepted: 1 });
      const devices = await admin(request(app).get('/api/admin/devices'));
      expect(devices.body[0].last_sync_at).not.toBeNull();
    });
  });

  describe('Admin', () => {
    it('Guthaben nur über Aufladung, nicht per PATCH', async () => {
      const emp = (await admin(request(app).post('/api/admin/customers')).send({ email: 'k2@example.org', uid: 'AABBCCDD', name: 'Eva' })).body;
      const patch = await admin(request(app).patch(`/api/admin/customers/${emp.id}`)).send({ balanceCents: 99999 });
      expect(patch.status).toBe(400);
      const topup = await admin(request(app).post('/api/admin/customers/aabbccdd/topup')).send({ amountCents: 2000 });
      expect(topup.body).toMatchObject({ success: true, newBalanceCents: 2000 });
      const txs = await admin(request(app).get('/api/admin/transactions'));
      expect(txs.body[0]).toMatchObject({ amount_cents: -2000, product_id: null, employees: { name: 'Eva' } });
    });

    it('lehnt doppelte Karten ab, belebt gelöschte wieder', async () => {
      const emp = (await admin(request(app).post('/api/admin/customers')).send({ email: 'k3@example.org', uid: 'AABBCCDD', name: 'Eva' })).body;
      expect((await admin(request(app).post('/api/admin/customers')).send({ email: 'k4@example.org', uid: 'aabbccdd', name: 'X' })).status).toBe(409);
      await admin(request(app).delete(`/api/admin/customers/${emp.id}`));
      const again = await admin(request(app).post('/api/admin/customers')).send({ email: 'k5@example.org', uid: 'AABBCCDD', name: 'Eva Neu' });
      expect(again.status).toBe(201);
      expect(again.body.name).toBe('Eva Neu');
    });

    it('Kennzahlen rechnen Käufe von heute', async () => {
      await admin(request(app).post('/api/admin/customers')).send({ email: 'k6@example.org', uid: '04A1B2C3', name: 'Max', balanceCents: 1000 });
      const p = (await admin(request(app).post('/api/admin/products')).send({ name: 'Wasser', priceCents: 120 })).body;
      await sync({ transactions: [{ clientId: randomUUID(), employeeUid: '04A1B2C3', productId: p.id, amountCents: 120, timestamp: Date.now() }] });
      const stats = await admin(request(app).get('/api/admin/stats/dashboard'));
      expect(stats.body).toMatchObject({ totalRevenueTodayCents: 120, totalBalanceCents: 880, activeEmployees: 1, totalProducts: 1 });
    });
  });

  describe('Admin-Konten', () => {
    const login = (username: string, password: string) =>
      request(app).post('/api/admin/auth/login').set('X-Kiosk', '1').send({ username, password });

    it('Ersteinrichtung nur einmal, Anmeldung mit Benutzername und Passwort', async () => {
      const again = await request(app).post('/api/admin/auth/setup').set('X-Kiosk', '1')
        .send({ setupToken: ADMIN, username: 'zweiter', password: 'geheim-genug-123', email: 'zweiter@example.org' });
      expect(again.status).toBe(409);
      expect((await request(app).get('/api/admin/auth/status')).body).toEqual({ setupRequired: false, user: null });

      expect((await login('chef', 'falsch-falsch')).status).toBe(401);
      expect((await login('niemand', 'geheim-genug-123')).status).toBe(401);
      const ok = await login('CHEF', 'geheim-genug-123');
      expect(ok.status).toBe(200);
      const cookie = cookieOf(ok);
      expect(ok.headers['set-cookie'][0]).toMatch(/HttpOnly; SameSite=Strict/);
      const status = await request(app).get('/api/admin/auth/status').set('Cookie', cookie);
      expect(status.body.user).toMatchObject({ username: 'chef', displayName: 'Chef' });

      await request(app).post('/api/admin/auth/logout').set('Cookie', cookie).set('X-Kiosk', '1');
      expect((await request(app).get('/api/admin/customers').set('Cookie', cookie)).status).toBe(401);
    });

    it('ändernde Anfragen ohne X-Kiosk werden abgelehnt', async () => {
      const res = await request(app).post('/api/admin/products').set('Cookie', adminCookie).send({ name: 'X', priceCents: 1 });
      expect(res.status).toBe(403);
    });

    it('weitere Admins anlegen, deaktivieren beendet ihre Sitzung', async () => {
      const created = await admin(request(app).post('/api/admin/admin-users')).send({ username: 'anna', password: 'auch-geheim-456', displayName: 'Anna', email: 'anna@example.org' });
      expect(created.status).toBe(201);
      expect((await admin(request(app).post('/api/admin/admin-users')).send({ username: 'Anna', password: 'auch-geheim-456', email: 'anna2@example.org' })).status).toBe(409);
      expect((await admin(request(app).post('/api/admin/admin-users')).send({ username: 'kurz', password: 'zu-kurz', email: 'kurz@example.org' })).status).toBe(400);
      // ohne E-Mail nicht
      expect((await admin(request(app).post('/api/admin/admin-users')).send({ username: 'ohnemail', password: 'auch-geheim-456' })).status).toBe(400);

      const anna = cookieOf(await login('anna', 'auch-geheim-456'));
      expect((await request(app).get('/api/admin/customers').set('Cookie', anna)).status).toBe(200);

      const me = (await request(app).get('/api/admin/auth/status').set('Cookie', adminCookie)).body.user;
      expect((await admin(request(app).patch(`/api/admin/admin-users/${me.id}`)).send({ isActive: false })).status).toBe(400);
      await admin(request(app).patch(`/api/admin/admin-users/${created.body.id}`)).send({ isActive: false });
      expect((await request(app).get('/api/admin/customers').set('Cookie', anna)).status).toBe(401);
      expect((await login('anna', 'auch-geheim-456')).status).toBe(401);
    });

    it('Aufladungen merken sich den Admin', async () => {
      const emp = (await admin(request(app).post('/api/admin/customers')).send({ email: 'k7@example.org', name: 'Eva' })).body;
      await admin(request(app).post(`/api/admin/customers/by-id/${emp.id}/topup`)).send({ amountCents: 500 });
      expect((await admin(request(app).get('/api/admin/transactions'))).body[0]).toMatchObject({ source: 'admin', admin_username: 'chef' });
    });

    it('Passwort vergessen: Link per Mail, nur einmal, alte Sitzungen enden', async () => {
      await admin(request(app).post('/api/admin/admin-users')).send({ username: 'carla', password: 'altes-passwort-1', email: 'carla@example.org' });
      const old = cookieOf(await login('carla', 'altes-passwort-1'));
      mailer.sent = [];
      const ask = (email: string) => request(app).post('/api/admin/auth/request-reset').set('X-Kiosk', '1').send({ email });
      expect((await ask('niemand@example.org')).body).toEqual((await ask('Carla@Example.org')).body);
      expect(mailer.sent).toHaveLength(1);
      expect(mailer.sent[0]).toMatchObject({ to: 'carla@example.org' });
      const token = /token=([A-Za-z0-9_-]+)/.exec(mailer.sent[0].text)![1];
      expect(mailer.sent[0].text).toContain('/admin/passwort?token=');
      expect((await request(app).get(`/api/admin/auth/reset?token=${token}`)).body).toEqual({ username: 'carla' });
      const reset = await request(app).post('/api/admin/auth/reset').set('X-Kiosk', '1').send({ token, password: 'neues-passwort-2' });
      expect(reset.status).toBe(200);
      expect(reset.body.user.username).toBe('carla');
      expect((await request(app).post('/api/admin/auth/reset').set('X-Kiosk', '1').send({ token, password: 'drittes-passwort-3' })).status).toBe(410);
      expect((await request(app).get('/api/admin/customers').set('Cookie', old)).status).toBe(401);
      expect((await login('carla', 'neues-passwort-2')).status).toBe(200);
    });

    it('eigenes Passwort ändern', async () => {
      await admin(request(app).post('/api/admin/admin-users')).send({ username: 'ben', password: 'erstes-passwort-1', email: 'ben@example.org' });
      const ben = cookieOf(await login('ben', 'erstes-passwort-1'));
      const pw = (body: object) => request(app).post('/api/admin/auth/password').set('Cookie', ben).set('X-Kiosk', '1').send(body);
      expect((await pw({ currentPassword: 'falsch-falsch', newPassword: 'zweites-passwort-2' })).status).toBe(403);
      expect((await pw({ currentPassword: 'erstes-passwort-1', newPassword: 'zweites-passwort-2' })).status).toBe(200);
      expect((await login('ben', 'erstes-passwort-1')).status).toBe(401);
      expect((await login('ben', 'zweites-passwort-2')).status).toBe(200);
    });
  });

  describe('E-Mail ist Pflicht', () => {
    it('neue Kunden nur mit Adresse, entfernen geht nicht', async () => {
      expect((await admin(request(app).post('/api/admin/customers')).send({ name: 'Ohne' })).status).toBe(400);
      expect((await admin(request(app).post('/api/admin/customers')).send({ name: 'Leer', email: '' })).status).toBe(400);
      const emp = (await admin(request(app).post('/api/admin/customers')).send({ name: 'Mit', email: 'mit@example.org' })).body;
      expect(emp.email).toBe('mit@example.org');
      expect((await admin(request(app).patch(`/api/admin/customers/${emp.id}`)).send({ email: '' })).status).toBe(400);
      expect((await admin(request(app).patch(`/api/admin/customers/${emp.id}`)).send({ email: 'neu@example.org' })).body.email).toBe('neu@example.org');
    });
  });

  describe('Name des Kiosks', () => {
    it('Standard Kiosk, einstellbar, öffentlich lesbar, kommt in Mails und zu den Tablets', async () => {
      expect((await request(app).get('/api/info')).body).toEqual({ kioskName: 'Kiosk', cartSeconds: 10, soldOutPlacement: 'inline' });
      expect((await admin(request(app).put('/api/admin/settings/general')).send({ kioskName: '' })).status).toBe(400);
      const put = await admin(request(app).put('/api/admin/settings/general')).send({ kioskName: '  JJOSHTECH Kiosk ' });
      expect(put.body).toEqual({ kioskName: 'JJOSHTECH Kiosk', cartSeconds: 10, sessionSeconds: 30, soldOutPlacement: 'inline' });
      expect((await request(app).get('/api/info')).body).toEqual({ kioskName: 'JJOSHTECH Kiosk', cartSeconds: 10, soldOutPlacement: 'inline' });
      expect((await sync({})).body.texts.kioskName).toBe('JJOSHTECH Kiosk');
      expect((await request(app).put('/api/admin/settings/general').set('X-Kiosk', '1').send({ kioskName: 'X' })).status).toBe(401);

      mailer.sent = [];
      await admin(request(app).post('/api/admin/customers')).send({ name: 'Nina Name', email: 'nina@example.org' });
      await request(app).post('/api/shop/auth/request-link').set('X-Kiosk', '1').send({ email: 'nina@example.org' });
      expect(mailer.sent[0].subject).toBe('JJOSHTECH Kiosk: Dein Anmeldelink');
      expect(mailer.sent[0].text).toMatch(/Viele Grüße\nJJOSHTECH Kiosk/);
    });
  });

  describe('E-Mail-Prüfsummen für die Tablets', () => {
    it('Tablets bekommen Salz und Prüfsumme, nie die Adresse', async () => {
      const { createHash } = await import('node:crypto');
      await admin(request(app).post('/api/admin/customers')).send({ name: 'Paul Prüf', email: 'Paul@Example.org' });
      const res = await sync({});
      const salt = res.body.emailHashSalt as string;
      expect(Buffer.from(salt, 'base64')).toHaveLength(16);
      const expected = createHash('sha256').update(Buffer.from(salt, 'base64')).update('paul@example.org').digest('hex');
      expect(res.body.employees[0].emailHash).toBe(expected);
      expect(JSON.stringify(res.body)).not.toContain('example.org');
      // Salz bleibt gleich
      expect((await sync({})).body.emailHashSalt).toBe(salt);
    });
  });

  describe('Produktbilder', () => {
    it('hochladen, Variante wählen, ausliefern, löschen', async () => {
      const p = (await admin(request(app).post('/api/admin/products')).send({ name: 'Mate', priceCents: 200 })).body;
      const up = await admin(request(app).post(`/api/admin/products/${p.id}/image`)).set('Content-Type', 'image/jpeg').send(Buffer.from('foto'));
      expect(up.status).toBe(200);
      expect(up.body.variant).toBe('styled');
      const list = (await admin(request(app).get('/api/admin/products'))).body;
      expect(list[0].image_url).toMatch(new RegExp(`^/api/images/products/${p.id}\\?v=\\d+$`));
      // Tablets bekommen die Adresse im Abgleich
      expect((await sync({})).body.products[0].imageUrl).toBe(list[0].image_url);
      // öffentlich lesbar, mit langem Cache
      const img = await request(app).get(list[0].image_url);
      expect(img.headers['content-type']).toBe('image/png');
      expect(img.headers['cache-control']).toContain('immutable');
      expect(img.body.toString()).toBe('PNG-style');
      // Neu berechnen aus dem gespeicherten Original: neue Version, gleiche Variante
      const before = fakeImager.calls;
      const re = await admin(request(app).post(`/api/admin/products/${p.id}/image/reprocess`));
      expect(re.status).toBe(200);
      expect(fakeImager.calls).toBe(before + 1);
      await admin(request(app).patch(`/api/admin/products/${p.id}/image`)).send({ variant: 'original' });
      const orig = await request(app).get(`/api/images/products/${p.id}`);
      expect(orig.headers['content-type']).toBe('image/jpeg');
      expect(orig.body.toString()).toBe('JPEG');
      expect((await request(app).get(`/api/images/products/${p.id}?variant=cutout`)).body.toString()).toBe('PNG-cut');
      await admin(request(app).delete(`/api/admin/products/${p.id}/image`));
      expect((await request(app).get(`/api/images/products/${p.id}`)).status).toBe(404);
      expect((await admin(request(app).get('/api/admin/products'))).body[0].image_url).toBeNull();
    });

    it('lehnt Unbrauchbares ab', async () => {
      const p = (await admin(request(app).post('/api/admin/products')).send({ name: 'Keks', priceCents: 100 })).body;
      expect((await admin(request(app).post(`/api/admin/products/${p.id}/image`)).set('Content-Type', 'text/plain').send('x')).status).toBe(400);
      expect((await admin(request(app).post(`/api/admin/products/${p.id}/image`)).set('Content-Type', 'image/png').send(Buffer.from('kaputt'))).status).toBe(422);
      expect((await admin(request(app).post('/api/admin/products/999/image')).set('Content-Type', 'image/png').send(Buffer.from('x'))).status).toBe(404);
      expect((await request(app).post(`/api/admin/products/${p.id}/image`).set('X-Kiosk', '1').set('Content-Type', 'image/png').send(Buffer.from('x'))).status).toBe(401);
    });
  });

  describe('Preisberechnung', () => {
    it('Einkaufspreis + Marge + Steuer + Pfand, je Betrag oder Prozent', async () => {
      const { computePrice } = await import('../src/pricing.js');
      // 1,00 € EK, 30 % Marge, 19 % Steuer, 0,25 € Pfand: 1,00 + 0,30 = 1,30; *1,19 = 1,547; + 0,25 = 1,797 -> 1,80 €
      expect(computePrice({ purchasePriceCents: 100, margin: { kind: 'pct', value: 3000 }, tax: { kind: 'pct', value: 1900 }, deposit: { kind: 'abs', value: 25 } }))
        .toEqual({ purchaseCents: 100, marginCents: 30, netCents: 130, taxCents: 25, depositCents: 25, totalCents: 180 });
      // Marge als Betrag, ohne Steuer, Pfand als Prozent
      expect(computePrice({ purchasePriceCents: 80, margin: { kind: 'abs', value: 20 }, deposit: { kind: 'pct', value: 1000 } }).totalCents).toBe(110);
      expect(computePrice({ purchasePriceCents: 99 }).totalCents).toBe(99);

      const p = (await admin(request(app).post('/api/admin/products')).send({
        name: 'Mate', pricing: { purchasePriceCents: 100, margin: { kind: 'pct', value: 3000 }, tax: { kind: 'pct', value: 1900 }, deposit: { kind: 'abs', value: 25 } },
      })).body;
      expect(p).toMatchObject({ price_cents: 180, purchase_price_cents: 100, margin_kind: 'pct', margin_value: 3000 });
      expect(p.breakdown).toMatchObject({ totalCents: 180, depositCents: 25 });
      // Tablets bekommen nur den Verkaufspreis
      expect((await sync({})).body.products[0].priceCents).toBe(180);

      // Einkaufspreis ändern -> neuer Verkaufspreis
      const upd = await admin(request(app).patch(`/api/admin/products/${p.id}`)).send({ pricing: { ...p.pricing, purchasePriceCents: 120 } });
      expect(upd.body.price_cents).toBe(211); // 1,20 * 1,30 = 1,56; * 1,19 = 1,8564; + 0,25 = 2,1064
    });

    it('Festpreis bleibt möglich und hebt die Berechnung auf', async () => {
      const p = (await admin(request(app).post('/api/admin/products')).send({ name: 'Keks', pricing: { purchasePriceCents: 50, margin: { kind: 'abs', value: 20 } } })).body;
      expect(p.price_cents).toBe(70);
      const fest = (await admin(request(app).patch(`/api/admin/products/${p.id}`)).send({ priceCents: 100 })).body;
      expect(fest).toMatchObject({ price_cents: 100, purchase_price_cents: null, pricing: null, breakdown: null });
      expect((await admin(request(app).post('/api/admin/products')).send({ name: 'Ohne' })).status).toBe(400);
      expect((await admin(request(app).post('/api/admin/products')).send({ name: 'Null', pricing: { purchasePriceCents: 0 } })).status).toBe(400);
    });
  });

  describe('Einkäufe, Kosten und Lager (1.13)', () => {
    const mateBody = {
      name: 'Mate',
      pricing: { purchasePriceCents: 100, margin: { kind: 'pct', value: 3000 }, tax: { kind: 'pct', value: 1900 }, deposit: { kind: 'abs', value: 25 } },
    };
    const product = async (id: number) =>
      (await admin(request(app).get('/api/admin/products'))).body.find((p: { id: number }) => p.id === id);

    it('Einkauf protokolliert den Einkaufspreis, warnt bei Verlust und schlägt einen Preis vor', async () => {
      const mate = (await admin(request(app).post('/api/admin/products')).send(mateBody)).body;
      expect(mate.price_cents).toBe(180);
      // 1,80 € - 0,25 € Pfand = 1,55 €; / 1,19 = 1,3025 € netto -> Steuer 0,25 €, Netto 1,30 €
      expect(mate.economics).toMatchObject({ cost_cents: 100, deposit_cents: 25, tax_cents: 25, net_cents: 130, profit_cents: 30, loss: false });

      // 24 Stück für 28,80 € (Gesamtpreis) -> 1,20 € je Stück
      const e1 = await admin(request(app).post('/api/admin/purchases')).send({ supplier: 'Getränkemarkt', items: [{ productId: mate.id, quantity: 24, totalCents: 2880 }] });
      expect(e1.status).toBe(201);
      expect(e1.body.purchase).toMatchObject({ supplier: 'Getränkemarkt', total_cents: 2880, items: [{ product_id: mate.id, quantity: 24, unit_cost_cents: 120 }] });
      // Vorschlag (berechneter Preis): 1,20 * 1,30 * 1,19 + 0,25 = 2,1064 -> 2,11 € wie nach „Übernehmen“
      expect(e1.body.warnings[0]).toMatchObject({ unit_cost_cents: 120, price_cents: 180, net_cents: 130, exceeds_price: false, loss: false, suggested_price_cents: 211 });
      let p = await product(mate.id);
      expect(p.economics).toMatchObject({ cost_cents: 120, profit_cents: 10, loss: false, suggested_price_cents: 211, avg_cost_cents: 120 });
      // Verkaufspreis ändert sich nicht von selbst
      expect(p.price_cents).toBe(180);
      // Einkauf beginnt die Bestandsführung, Ware liegt im Lager
      expect(p).toMatchObject({ stock: 24, stock_shelf: 0, stock_storage: 24 });

      // Teurer eingekauft: Verlust
      const e2 = await admin(request(app).post('/api/admin/purchases')).send({ target: 'shelf', items: [{ productId: mate.id, quantity: 6, unitCostCents: 140 }] });
      expect(e2.body.warnings[0]).toMatchObject({ unit_cost_cents: 140, exceeds_price: false, loss: true });
      p = await product(mate.id);
      expect(p.economics).toMatchObject({ cost_cents: 140, profit_cents: -10, loss: true, avg_cost_cents: 124 }); // (2880+840)/30
      expect(p).toMatchObject({ stock: 30, stock_shelf: 6, stock_storage: 24 });

      // Über dem Verkaufspreis
      const e3 = await admin(request(app).post('/api/admin/purchases')).send({ items: [{ productId: mate.id, quantity: 1, unitCostCents: 200 }] });
      expect(e3.body.warnings[0]).toMatchObject({ exceeds_price: true, loss: true });

      // Verlauf: von Hand 1,00 €, dann die drei Einkäufe (neueste zuerst)
      const costs = (await admin(request(app).get(`/api/admin/products/${mate.id}/costs`))).body;
      expect(costs.map((c: { cost_cents: number; source: string }) => [c.cost_cents, c.source])).toEqual([[200, 'purchase'], [140, 'purchase'], [120, 'purchase'], [100, 'manual']]);

      // Einkauf löschen: Bestand und Kostenbasis gehen zurück
      expect((await admin(request(app).delete(`/api/admin/purchases/${e3.body.purchase.id}`))).body).toEqual({ success: true });
      p = await product(mate.id);
      expect(p).toMatchObject({ stock: 30 });
      expect(p.economics.cost_cents).toBe(140);
      expect((await admin(request(app).get('/api/admin/purchases'))).body).toHaveLength(2);

      // Doppelt abgeschickt (Wiederholung nach Netzfehler): gleicher Einkauf, Bestand nur einmal
      const twice = { clientId: 'einkauf-0001', items: [{ productId: mate.id, quantity: 5, unitCostCents: 140 }] };
      const t1 = await admin(request(app).post('/api/admin/purchases')).send(twice);
      const t2 = await admin(request(app).post('/api/admin/purchases')).send(twice);
      expect(t2.status).toBe(201);
      expect(t2.body.purchase.id).toBe(t1.body.purchase.id);
      expect((await product(mate.id)).stock).toBe(35);
      expect((await admin(request(app).delete(`/api/admin/purchases/${t1.body.purchase.id}`))).status).toBe(200);

      // Fehler: unbekanntes Produkt, keine Positionen, Preis fehlt
      expect((await admin(request(app).post('/api/admin/purchases')).send({ items: [{ productId: 9999, quantity: 1, unitCostCents: 1 }] })).status).toBe(400);
      expect((await admin(request(app).post('/api/admin/purchases')).send({ items: [] })).status).toBe(400);
      expect((await admin(request(app).post('/api/admin/purchases')).send({ items: [{ productId: mate.id, quantity: 1 }] })).status).toBe(400);
    });

    it('Buchungen speichern ihre Bausteine; Verkauf, Storno und Auffüllen bewegen Verkaufsraum und Lager', async () => {
      const mate = (await admin(request(app).post('/api/admin/products')).send(mateBody)).body;
      await admin(request(app).post('/api/admin/purchases')).send({ items: [{ productId: mate.id, quantity: 10, unitCostCents: 140 }] });
      // Inventur: 5 im Verkaufsraum, 19 im Lager
      const cnt = await admin(request(app).post('/api/admin/inventory/count')).send({ items: [{ productId: mate.id, shelf: 5, storage: 19 }] });
      expect(cnt.body.changes[0]).toMatchObject({ before: 10, after: 24, shelf: 5, storage: 19 });

      const emp = (await admin(request(app).post('/api/admin/customers')).send({ name: 'Lena', email: 'lena@example.org', balanceCents: 1000 })).body;
      await sync({ transactions: [{ clientId: randomUUID(), employeeId: emp.id, productId: mate.id, amountCents: 180, timestamp: Date.now() }] });
      const tx = (await admin(request(app).get('/api/admin/transactions'))).body.find((t: { product_id: number | null }) => t.product_id === mate.id);
      expect(tx).toMatchObject({ amount_cents: 180, list_price_cents: 180, cost_cents: 140, deposit_cents: 25, tax_cents: 25, net_cents: 130, profit_cents: -10 });
      let p = await product(mate.id);
      expect(p).toMatchObject({ stock: 23, stock_shelf: 4, stock_storage: 19 });

      // Storno: zurück in den Verkaufsraum
      await admin(request(app).post(`/api/admin/transactions/${tx.id}/cancel`));
      p = await product(mate.id);
      expect(p).toMatchObject({ stock: 24, stock_shelf: 5 });

      // Auffüllen: 10 vom Lager in den Verkaufsraum, mehr als im Lager geht nicht
      const r = await admin(request(app).post(`/api/admin/inventory/${mate.id}/restock`)).send({ quantity: 10 });
      expect(r.body).toMatchObject({ stock: 24, stock_shelf: 15, stock_storage: 9 });
      expect((await admin(request(app).post(`/api/admin/inventory/${mate.id}/restock`)).send({ quantity: 10 })).status).toBe(400);

      // Verkauf bei leerem Verkaufsraum geht vom Lager ab
      await admin(request(app).post('/api/admin/inventory/count')).send({ items: [{ productId: mate.id, shelf: 0, storage: 3 }] });
      await sync({ transactions: [{ clientId: randomUUID(), employeeId: emp.id, productId: mate.id, amountCents: 180, timestamp: Date.now() }] });
      expect(await product(mate.id)).toMatchObject({ stock: 2, stock_shelf: 0, stock_storage: 2 });

      // Bewegungen: neueste zuerst
      const mv = (await admin(request(app).get(`/api/admin/inventory/${mate.id}/movements`))).body;
      expect(mv.map((m: { reason: string }) => m.reason)).toEqual(['sale', 'count', 'restock', 'cancel', 'sale', 'count', 'purchase']);
      expect(mv[4]).toMatchObject({ reason: 'sale', delta: -1, shelf_delta: -1, customer_name: 'Lena' });

      // Nicht gezählte Produkte: Verkauf ändert nichts
      const keks = (await admin(request(app).post('/api/admin/products')).send({ name: 'Keks', priceCents: 100 })).body;
      // Festpreis: Vorschlag mit Standard-Marge 20 %, auf 10 ct aufgerundet: 0,87 € * 1,2 = 1,044 -> 1,10 €
      await admin(request(app).post('/api/admin/purchases')).send({ items: [{ productId: keks.id, quantity: 1, unitCostCents: 87 }] });
      expect((await product(keks.id)).economics).toMatchObject({ cost_cents: 87, suggested_price_cents: 110, profit_cents: 13 });
      await admin(request(app).put(`/api/admin/inventory/${keks.id}`)).send({ tracked: false });
      await sync({ transactions: [{ clientId: randomUUID(), employeeId: emp.id, productId: keks.id, amountCents: 100, timestamp: Date.now() }] });
      expect(await product(keks.id)).toMatchObject({ stock: null, stock_shelf: null });
      const ktx = (await admin(request(app).get('/api/admin/transactions'))).body.find((t: { product_id: number | null }) => t.product_id === keks.id);
      // Festpreis: alles netto, Gewinn gegen den Einkauf zu 0,87 €
      expect(ktx).toMatchObject({ cost_cents: 87, deposit_cents: 0, tax_cents: 0, net_cents: 100, profit_cents: 13 });
      // Produkt ganz ohne Einkaufspreis: Gewinn unbekannt
      const tee = (await admin(request(app).post('/api/admin/products')).send({ name: 'Tee', priceCents: 50 })).body;
      await sync({ transactions: [{ clientId: randomUUID(), employeeId: emp.id, productId: tee.id, amountCents: 50, timestamp: Date.now() }] });
      const ttx = (await admin(request(app).get('/api/admin/transactions'))).body.find((t: { product_id: number | null }) => t.product_id === tee.id);
      expect(ttx).toMatchObject({ cost_cents: null, net_cents: 50, profit_cents: null });
      expect((await product(tee.id)).economics).toMatchObject({ cost_cents: null, profit_cents: null, loss: false, suggested_price_cents: null });
    });

    it('meldet niedrigen Bestand einmal per Mail, bis der Bestand wieder darüber lag', async () => {
      const { checkLowStock } = await import('../src/inventory.js');
      const mate = (await admin(request(app).post('/api/admin/products')).send(mateBody)).body;
      await admin(request(app).put('/api/admin/settings/inventory')).send({ lowStockAlerts: true, recipients: ['lager@example.org'], suggestMarginPct: 2000, suggestRoundCents: 10 });
      await admin(request(app).post('/api/admin/inventory/count')).send({ items: [{ productId: mate.id, shelf: 2, storage: 1 }] });
      await admin(request(app).put(`/api/admin/inventory/${mate.id}`)).send({ stockMin: 3 });
      mailer.sent.length = 0;
      expect((await checkLowStock(pool, mailer, 'https://kiosk.test')).products).toEqual(['Mate']);
      expect(mailer.sent).toHaveLength(1);
      expect(mailer.sent[0]).toMatchObject({ to: 'lager@example.org' });
      expect(mailer.sent[0].text).toContain('Mate: noch 3 (Mindestbestand 3)');
      expect(mailer.sent[0].text).toContain('https://kiosk.test/admin/inventory');
      // nicht noch einmal
      expect((await checkLowStock(pool, mailer, 'https://kiosk.test')).sent).toBe(0);
      expect((await admin(request(app).get('/api/admin/stats/dashboard'))).body.lowStock).toEqual([{ id: mate.id, name: 'Mate', stock: 3, stock_min: 3 }]);
      // aufgefüllt (Einkauf) -> scharf; wieder unterschritten -> neue Mail
      await admin(request(app).post('/api/admin/purchases')).send({ items: [{ productId: mate.id, quantity: 5, unitCostCents: 100 }] });
      await checkLowStock(pool, mailer, 'https://kiosk.test');
      await admin(request(app).post('/api/admin/inventory/count')).send({ items: [{ productId: mate.id, shelf: 1, storage: 0 }] });
      await checkLowStock(pool, mailer, 'https://kiosk.test');
      expect(mailer.sent).toHaveLength(2);
      // abgeschaltet: keine Mail
      await admin(request(app).put('/api/admin/settings/inventory')).send({ lowStockAlerts: false, recipients: [], suggestMarginPct: 2000, suggestRoundCents: 10 });
      await admin(request(app).post('/api/admin/purchases')).send({ items: [{ productId: mate.id, quantity: 5, unitCostCents: 100 }] });
      await checkLowStock(pool, mailer, 'https://kiosk.test');
      await admin(request(app).post('/api/admin/inventory/count')).send({ items: [{ productId: mate.id, shelf: 0, storage: 0 }] });
      expect((await checkLowStock(pool, mailer, 'https://kiosk.test')).sent).toBe(0);
      // Bestand nicht mehr führen
      const off = await admin(request(app).put(`/api/admin/inventory/${mate.id}`)).send({ tracked: false });
      expect(off.body).toMatchObject({ stock: null, stock_shelf: null, stock_min: 3 });
      // Wieder zählen: beginnt bei 0, Bestand = Summe der Bewegungen (Betriebsmodi 2b)
      await admin(request(app).post('/api/admin/purchases')).send({ items: [{ productId: mate.id, quantity: 4, unitCostCents: 100 }] });
      await admin(request(app).put(`/api/admin/inventory/${mate.id}`)).send({ tracked: false });
      await admin(request(app).post('/api/admin/inventory/count')).send({ items: [{ productId: mate.id, shelf: 2, storage: 5 }] });
      expect(await product(mate.id)).toMatchObject({ stock: 7, stock_shelf: 2 });
      const mv = (await admin(request(app).get(`/api/admin/inventory/${mate.id}/movements`))).body;
      expect(mv.slice(0, 3).map((m: { reason: string; delta: number }) => [m.reason, m.delta])).toEqual([['count', 7], ['untrack', -4], ['purchase', 4]]);
      expect(await stockMismatches(pool)).toEqual([]);
    });
  });

  describe('Rundung des Verkaufspreises (1.15)', () => {
    // 1,00 € + 20 % Marge = 1,20 € + 20 % Steuer = 1,44 €
    const body144 = { pricing: { purchasePriceCents: 100, margin: { kind: 'pct', value: 2000 }, tax: { kind: 'pct', value: 2000 } } };
    const setInv = (rounding: unknown) => admin(request(app).put('/api/admin/settings/inventory'))
      .send({ lowStockAlerts: true, recipients: [], suggestMarginPct: 2000, suggestRoundCents: 10, rounding });

    it('je Produkt: auf 5 ct, 10 ct, endet auf 9, volle Euro, endet auf 99, abrunden', async () => {
      const p = (await admin(request(app).post('/api/admin/products')).send({ name: 'Riegel', ...body144 })).body;
      expect(p.price_cents).toBe(144); // global aus: keine Rundung
      const custom = async (rule: Record<string, unknown>) =>
        (await admin(request(app).patch(`/api/admin/products/${p.id}`)).send({ rounding: { mode: 'custom', rule } })).body.price_cents;
      expect(await custom({ step: 5 })).toBe(145);
      expect(await custom({ step: 10 })).toBe(150);
      expect(await custom({ step: 10, minus: 1 })).toBe(149);
      expect(await custom({ step: 100 })).toBe(200);
      expect(await custom({ step: 100, minus: 1 })).toBe(199);
      expect(await custom({ step: 10, down: true })).toBe(140); // abgerundet, kleiner Verlust möglich
      expect(await custom({ step: 5, down: true })).toBe(145);
      const r = (await admin(request(app).patch(`/api/admin/products/${p.id}`)).send({ rounding: { mode: 'custom', rule: { step: 10, minus: 1 } } })).body;
      expect(r.breakdown).toMatchObject({ totalCents: 144, roundedCents: 149, roundingCents: 5 });
      expect(r.rounding).toMatchObject({ mode: 'custom', rule: { step: 10, minus: 1, down: false } });
      // ungültig: endet auf >= Schritt
      expect((await admin(request(app).patch(`/api/admin/products/${p.id}`)).send({ rounding: { mode: 'custom', rule: { step: 10, minus: 10 } } })).status).toBe(400);
    });

    it('global: gilt für „wie global“, rechnet beim Ändern neu; „keine Rundung“ und Festpreise bleiben', async () => {
      const a = (await admin(request(app).post('/api/admin/products')).send({ name: 'A', ...body144 })).body;
      const b = (await admin(request(app).post('/api/admin/products')).send({ name: 'B', ...body144, rounding: { mode: 'off' } })).body;
      const fest = (await admin(request(app).post('/api/admin/products')).send({ name: 'Fest', priceCents: 144 })).body;
      const price = async (id: number) => (await admin(request(app).get('/api/admin/products'))).body.find((x: { id: number }) => x.id === id).price_cents;
      const s = await setInv({ step: 10, minus: 1 });
      expect(s.body).toMatchObject({ rounding: { step: 10, minus: 1, down: false }, repriced: 1 });
      expect([await price(a.id), await price(b.id), await price(fest.id)]).toEqual([149, 144, 144]);
      // neues Produkt bekommt die globale Rundung gleich mit
      expect((await admin(request(app).post('/api/admin/products')).send({ name: 'C', ...body144 })).body.price_cents).toBe(149);
      // Tablets bekommen den gerundeten Preis
      expect((await sync({})).body.products.find((x: { id: number }) => x.id === a.id).priceCents).toBe(149);
      // Vorschlag nach Einkauf: genau der gerundete Preis mit dem neuen Einkaufspreis (1,10 * 1,2 * 1,2 = 1,584 -> 1,59)
      await admin(request(app).post('/api/admin/purchases')).send({ items: [{ productId: a.id, quantity: 1, unitCostCents: 110 }] });
      expect((await admin(request(app).get('/api/admin/products'))).body.find((x: { id: number }) => x.id === a.id).economics.suggested_price_cents).toBe(159);
      // Festpreis-Vorschlag folgt ebenfalls der globalen Rundung: 1,00 * 1,2 = 1,20 -> 1,29
      await admin(request(app).post('/api/admin/purchases')).send({ items: [{ productId: fest.id, quantity: 1, unitCostCents: 100 }] });
      expect((await admin(request(app).get('/api/admin/products'))).body.find((x: { id: number }) => x.id === fest.id).economics.suggested_price_cents).toBe(129);
      // global wieder aus
      await setInv(null);
      expect(await price(a.id)).toBe(144);
    });
  });

  describe('Standard-Aufschläge global -> Kategorie -> Produkt (1.15)', () => {
    it('erbt Marge, Steuer und Pfand; eigener Wert gewinnt; Änderungen rechnen Preise neu', async () => {
      const pct = (value: number) => ({ kind: 'pct', value });
      // global: 20 % Marge, 19 % Steuer, kein Pfand
      const g = await admin(request(app).put('/api/admin/settings/pricing-defaults')).send({ margin: pct(2000), tax: pct(1900), deposit: null });
      expect(g.body).toMatchObject({ margin: pct(2000), tax: pct(1900), deposit: null, repriced: 0 });
      // Kategorie Getränke: Pfand 0,25 €, Steuer eigener Wert 7 %, Marge wie global
      const cat = (await admin(request(app).post('/api/admin/categories')).send({
        name: 'Getränke',
        defaults: { deposit: { inherit: false, value: { kind: 'abs', value: 25 } }, tax: { inherit: false, value: pct(700) }, margin: { inherit: true, value: null } },
      })).body;
      expect(cat.defaults).toMatchObject({ margin: { inherit: true }, tax: { inherit: false, value: pct(700) }, deposit: { inherit: false, value: { kind: 'abs', value: 25 } } });
      const inheritAll = { margin: true, tax: true, deposit: true };
      // Produkt in der Kategorie, alles geerbt: 1,00 * 1,2 = 1,20 * 1,07 = 1,284 + 0,25 = 1,534 -> 1,53
      const mate = (await admin(request(app).post('/api/admin/products')).send({ name: 'Mate', categoryId: cat.id, pricing: { purchasePriceCents: 100 }, inherit: inheritAll })).body;
      expect(mate).toMatchObject({ price_cents: 153, inherit: inheritAll, margin_value: 2000, tax_value: 700, deposit_value: 25 });
      // Produkt ohne Kategorie: global (1,00 * 1,2 * 1,19 = 1,428 -> 1,43)
      const keks = (await admin(request(app).post('/api/admin/products')).send({ name: 'Keks', pricing: { purchasePriceCents: 100 }, inherit: inheritAll })).body;
      expect(keks.price_cents).toBe(143);
      // eigene Marge am Produkt gewinnt (50 %): 1,50 * 1,07 + 0,25 = 1,855 -> 1,86
      const own = (await admin(request(app).patch(`/api/admin/products/${mate.id}`)).send({
        pricing: { purchasePriceCents: 100, margin: pct(5000) }, inherit: { margin: false, tax: true, deposit: true },
      })).body;
      expect(own.price_cents).toBe(186);
      // globale Marge ändern: Keks erbt -> neu; Mate hat eigene Marge -> bleibt
      const g2 = await admin(request(app).put('/api/admin/settings/pricing-defaults')).send({ margin: pct(3000), tax: pct(1900), deposit: null });
      expect(g2.body.repriced).toBe(1);
      const price = async (id: number) => (await admin(request(app).get('/api/admin/products'))).body.find((x: { id: number }) => x.id === id).price_cents;
      expect(await price(keks.id)).toBe(155); // 1,30 * 1,19 = 1,547
      expect(await price(mate.id)).toBe(186);
      // Kategorie-Steuer auf "wie global": Mate bekommt 19 % -> 1,50 * 1,19 + 0,25 = 2,035 -> 2,04 (gerundet auf den Cent: 203 oder 204)
      await admin(request(app).patch(`/api/admin/categories/${cat.id}`)).send({ defaults: { tax: { inherit: true, value: null } } });
      expect(await price(mate.id)).toBe(Math.round(150 * 1.19 + 25));
      // Produkt wechselt in keine Kategorie: Pfand kommt jetzt global (keins)
      await admin(request(app).patch(`/api/admin/products/${mate.id}`)).send({ categoryId: null });
      expect(await price(mate.id)).toBe(Math.round(150 * 1.19));
      // bestehende Produkte ohne Erben bleiben unberührt
      const alt = (await admin(request(app).post('/api/admin/products')).send({ name: 'Alt', pricing: { purchasePriceCents: 100 } })).body;
      expect(alt).toMatchObject({ price_cents: 100, inherit: { margin: false, tax: false, deposit: false } });
    });
  });

  describe('Guthaben aus den Buchungen (Betriebsmodi 2a)', () => {
    it('kostenlose Produkte (Preis 0): anlegen, am Tablet kaufen, Bestand, Storno; Aufladung über 0 bleibt verboten', async () => {
      const emp = (await admin(request(app).post('/api/admin/customers')).send({ email: 'gratis@example.org', uid: '0F0E0D0C', name: 'Gratis', balanceCents: 300 })).body;
      const p = await admin(request(app).post('/api/admin/products')).send({ name: 'Wasser gratis', priceCents: 0 });
      expect(p.status).toBe(201);
      expect(p.body.price_cents).toBe(0);
      await admin(request(app).post('/api/admin/purchases')).send({ items: [{ productId: p.body.id, quantity: 10, unitCostCents: 20 }] });
      const buy = await sync({ transactions: [{ clientId: randomUUID(), employeeUid: '0F0E0D0C', productId: p.body.id, amountCents: 0, timestamp: Date.now() }] });
      expect(buy.body.transactions[0]).toMatchObject({ status: 'accepted' });
      expect(buy.body.employees[0].balanceCents).toBe(300);
      expect((await pool.query('SELECT stock, profit_cents FROM products, transactions WHERE products.id = $1 AND transactions.id = $2', [p.body.id, buy.body.transactions[0].serverId])).rows[0])
        .toEqual({ stock: 9, profit_cents: '-20' });
      const cancel = await admin(request(app).post(`/api/admin/transactions/${buy.body.transactions[0].serverId}/cancel`));
      expect(cancel.body).toMatchObject({ success: true, newBalanceCents: 300 });
      expect((await pool.query('SELECT stock FROM products WHERE id = $1', [p.body.id])).rows[0].stock).toBe(10);
      const zero = await sync({ transactions: [{ clientId: randomUUID(), employeeUid: '0F0E0D0C', productId: null, amountCents: 0, timestamp: Date.now() }] });
      expect(zero.body.transactions[0]).toMatchObject({ status: 'rejected' });
      expect((await admin(request(app).patch(`/api/admin/products/${p.body.id}`)).send({ priceCents: -1 })).status).toBe(400);
      expect(await balanceMismatches(pool)).toEqual([]);
      void emp;
    });

    it('passt nach Startguthaben, Tablet-Kauf, Aufladung, Nachtrag und Storno zur Summe der Buchungen', async () => {
      const emp = (await admin(request(app).post('/api/admin/customers')).send({ email: 'g1@example.org', uid: '0A0B0C0D', name: 'Gina', balanceCents: 1000 })).body;
      const p = (await admin(request(app).post('/api/admin/products')).send({ name: 'Kaffee', priceCents: 250 })).body;
      const buy = await sync({ transactions: [{ clientId: randomUUID(), employeeUid: '0A0B0C0D', productId: p.id, amountCents: 250, timestamp: Date.now() }] });
      expect(buy.body.employees[0].balanceCents).toBe(750);
      expect((await admin(request(app).post(`/api/admin/customers/by-id/${emp.id}/topup`)).send({ amountCents: 500, clientId: 'g1-aufladung' })).body.newBalanceCents).toBe(1250);
      // doppelt abgeschickt: zählt einmal
      expect((await admin(request(app).post(`/api/admin/customers/by-id/${emp.id}/topup`)).send({ amountCents: 500, clientId: 'g1-aufladung' })).body.newBalanceCents).toBe(1250);
      const manual = await admin(request(app).post('/api/admin/transactions/manual'))
        .send({ employeeId: emp.id, soldAt: Date.now() - 60_000, clientId: 'g1-zettel', items: [{ productId: p.id, quantity: 2 }] });
      expect(manual.body.newBalanceCents).toBe(750);
      const cancel = await admin(request(app).post(`/api/admin/transactions/${buy.body.transactions[0].serverId}/cancel`));
      expect(cancel.body.newBalanceCents).toBe(1000);
      expect(await balanceMismatches(pool)).toEqual([]);
    });

    it('verliert bei gleichzeitigen Buchungen nichts', async () => {
      const emp = (await admin(request(app).post('/api/admin/customers')).send({ email: 'g2@example.org', uid: '0A0B0C0E', name: 'Gero' })).body;
      const p = (await admin(request(app).post('/api/admin/products')).send({ name: 'Mate', priceCents: 200 })).body;
      await admin(request(app).post('/api/admin/inventory/count')).send({ items: [{ productId: p.id, shelf: 10, storage: 10 }] });
      await Promise.all([
        ...Array.from({ length: 8 }, () => admin(request(app).post(`/api/admin/customers/by-id/${emp.id}/topup`)).send({ amountCents: 100 })),
        ...Array.from({ length: 8 }, () => sync({ transactions: [{ clientId: randomUUID(), employeeUid: '0A0B0C0E', productId: p.id, amountCents: 200, timestamp: Date.now() }] })),
      ]);
      const { rows } = await pool.query('SELECT balance_cents FROM employees WHERE id = $1', [emp.id]);
      expect(Number(rows[0].balance_cents)).toBe(8 * 100 - 8 * 200);
      expect(await balanceMismatches(pool)).toEqual([]);
      // Bestand ebenso (Betriebsmodi 2b)
      const st = await pool.query('SELECT stock, stock_shelf FROM products WHERE id = $1', [p.id]);
      expect(st.rows[0]).toEqual({ stock: 12, stock_shelf: 2 });
      expect(await stockMismatches(pool)).toEqual([]);
    });
  });

  describe('Verkauf von Hand nachtragen', () => {
    it('bucht wie ein Kauf, mit Quelle manual, Admin, Vermerk und Zeitpunkt vom Zettel', async () => {
      const emp = (await admin(request(app).post('/api/admin/customers')).send({ email: 'zettel@example.org', name: 'Zora', balanceCents: 1000 })).body;
      const mate = (await admin(request(app).post('/api/admin/products')).send({ name: 'Mate', priceCents: 200 })).body;
      const keks = (await admin(request(app).post('/api/admin/products')).send({ name: 'Keks', priceCents: 100 })).body;
      await admin(request(app).post('/api/admin/inventory/count')).send({ items: [{ productId: mate.id, shelf: 5, storage: 5 }] });
      const soldAt = Date.now() - 3 * 86_400_000;
      const body = { employeeId: emp.id, soldAt, note: 'Tablet aus, Zettel vom Kühlschrank', clientId: 'zettel-0001',
        items: [{ productId: mate.id, quantity: 2 }, { productId: keks.id, quantity: 1, priceCents: 80 }] };
      const r = await admin(request(app).post('/api/admin/transactions/manual')).send(body);
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ count: 3, totalCents: 480, newBalanceCents: 520 });
      // doppelt abgeschickt: nichts passiert
      const again = await admin(request(app).post('/api/admin/transactions/manual')).send(body);
      expect(again.body).toMatchObject({ count: 3, totalCents: 480, newBalanceCents: 520 }); // gleiche Antwort, nichts neu gebucht
      const manual = async () => (await admin(request(app).get(`/api/admin/transactions?employee_id=${emp.id}`))).body.filter((x: { source: string }) => x.source === 'manual');
      const tx = await manual();
      expect(tx).toHaveLength(3);
      for (const t of tx) {
        expect(t).toMatchObject({ source: 'manual', admin_username: expect.any(String), note: 'Von Hand nachgetragen: Tablet aus, Zettel vom Kühlschrank' });
        expect(Math.abs(new Date(t.created_at).getTime() - soldAt)).toBeLessThan(1000);
      }
      expect(tx.find((t: { product_id: number }) => t.product_id === keks.id)).toMatchObject({ amount_cents: 80, list_price_cents: 100 });
      const inv = (await admin(request(app).get('/api/admin/inventory'))).body;
      expect(inv.find((i: { id: number }) => i.id === mate.id)).toMatchObject({ stock: 8, stock_shelf: 3 });
      // unbekanntes Produkt: alles zurückgerollt, Zukunft abgelehnt
      const bad = await admin(request(app).post('/api/admin/transactions/manual')).send({ ...body, clientId: 'zettel-0002', items: [{ productId: mate.id, quantity: 1 }, { productId: 999999, quantity: 1 }] });
      expect(bad.status).toBe(400);
      expect(await manual()).toHaveLength(3);
      const future = await admin(request(app).post('/api/admin/transactions/manual')).send({ ...body, clientId: 'zettel-0003', soldAt: Date.now() + 86_400_000 });
      expect(future.status).toBe(400);
      // Storno geht wie bei jedem Kauf
      const one = tx[0];
      expect((await admin(request(app).post(`/api/admin/transactions/${one.id}/cancel`))).status).toBe(200);
    });
  });

  describe('Storno, Geräte, Warenkorb', () => {
    it('Storno gibt den Betrag zurück, zählt nicht mehr, nur einmal', async () => {
      const emp = (await admin(request(app).post('/api/admin/customers')).send({ name: 'Sven', email: 'sven@example.org', balanceCents: 1000 })).body;
      const prod = (await admin(request(app).post('/api/admin/products')).send({ name: 'Kaffee', priceCents: 250 })).body;
      await sync({ transactions: [{ clientId: randomUUID(), employeeId: emp.id, productId: prod.id, amountCents: 250, timestamp: Date.now() }] });
      const tx = (await admin(request(app).get('/api/admin/transactions'))).body.find((t: { product_id: number | null }) => t.product_id === prod.id);
      expect((await admin(request(app).get('/api/admin/stats/dashboard'))).body.totalRevenueTodayCents).toBe(250);
      const c = await admin(request(app).post(`/api/admin/transactions/${tx.id}/cancel`));
      expect(c.body).toEqual({ success: true, newBalanceCents: 1000 });
      expect((await admin(request(app).post(`/api/admin/transactions/${tx.id}/cancel`))).status).toBe(409);
      expect((await admin(request(app).get('/api/admin/stats/dashboard'))).body.totalRevenueTodayCents).toBe(0);
      const after = (await admin(request(app).get('/api/admin/transactions'))).body.find((t: { id: number }) => t.id === tx.id);
      expect(after).toMatchObject({ cancelled_by_username: 'chef', amount_cents: 250 });
      expect(after.cancelled_at).toBeTruthy();
      // Gegenbuchung statt Änderung: Buchung unverändert, Storno als eigene Buchung, nicht in der Liste
      const rows = (await pool.query('SELECT id, amount_cents, source, reverses_id, cancelled_at FROM transactions WHERE employee_id = $1 AND product_id = $2 ORDER BY id', [emp.id, prod.id])).rows;
      expect(rows.map((r) => [Number(r.amount_cents), r.reverses_id == null ? null : Number(r.reverses_id), r.cancelled_at])).toEqual([[250, null, null], [-250, tx.id, null]]);
      expect(rows[1].source).toBe('storno');
      const list = (await admin(request(app).get(`/api/admin/transactions?employee_id=${emp.id}`))).body;
      expect(list.filter((t: { source: string }) => t.source === 'storno')).toEqual([]);
      // Ein Storno selbst lässt sich nicht stornieren
      expect((await admin(request(app).post(`/api/admin/transactions/${rows[1].id}/cancel`))).status).toBe(400);
      expect(await balanceMismatches(pool)).toEqual([]);
      // Tablet bekommt den neuen Stand, die Kurzwahl kennt den stornierten Kauf nicht mehr
      const e = (await sync({})).body.employees.find((x: { id: number }) => x.id === emp.id);
      expect(e).toMatchObject({ balanceCents: 1000, recentProductIds: [] });
    });

    it('Gerät löschen und Schlüssel neu ausrollen', async () => {
      const created = (await admin(request(app).post('/api/admin/devices')).send({ name: 'Ersatz' })).body;
      const rot = await admin(request(app).post(`/api/admin/devices/${created.device.id}/rotate-key`));
      expect(rot.body.apiKey).toMatch(/^kio_/);
      expect((await sync({}, created.apiKey)).status).toBe(401);
      expect((await sync({}, rot.body.apiKey)).status).toBe(200);
      await admin(request(app).delete(`/api/admin/devices/${created.device.id}`));
      expect((await sync({}, rot.body.apiKey)).status).toBe(401);
      expect((await admin(request(app).get('/api/admin/devices'))).body.map((d: { id: number }) => d.id)).not.toContain(created.device.id);
      expect((await admin(request(app).post(`/api/admin/devices/${created.device.id}/rotate-key`))).status).toBe(404);
    });

    it('Countdown einstellbar, kommt zu Tablets und Kundenseite', async () => {
      expect((await admin(request(app).put('/api/admin/settings/general')).send({ kioskName: 'K', cartSeconds: 400 })).status).toBe(400);
      await admin(request(app).put('/api/admin/settings/general')).send({ kioskName: 'K', cartSeconds: 15 });
      expect((await request(app).get('/api/info')).body.cartSeconds).toBe(15);
      expect((await sync({})).body.texts.cartSeconds).toBe(15);
      expect((await admin(request(app).put('/api/admin/settings/general')).send({ kioskName: 'K', soldOutPlacement: 'kaputt' })).status).toBe(400);
      await admin(request(app).put('/api/admin/settings/general')).send({ kioskName: 'K', soldOutPlacement: 'end' });
      expect((await sync({})).body.texts.soldOutPlacement).toBe('end');
      expect((await request(app).get('/api/info')).body.soldOutPlacement).toBe('end');
      // Abmeldezeit am Gerät: 10 bis 600 s
      expect((await admin(request(app).put('/api/admin/settings/general')).send({ kioskName: 'K', sessionSeconds: 5 })).status).toBe(400);
      await admin(request(app).put('/api/admin/settings/general')).send({ kioskName: 'K', sessionSeconds: 45 });
      expect((await sync({})).body.texts.sessionSeconds).toBe(45);
      await admin(request(app).put('/api/admin/settings/general')).send({ kioskName: 'Kiosk' });
      expect((await request(app).get('/api/info')).body.cartSeconds).toBe(10);
    });
  });

  describe('Zuletzt gekauft', () => {
    it('Tablets und Kundenseite bekommen die letzten Produkte je Kunde, neuestes zuerst', async () => {
      const emp = (await admin(request(app).post('/api/admin/customers')).send({ name: 'Ria', email: 'ria@example.org' })).body;
      const ids: number[] = [];
      for (const name of ['Kaffee', 'Mate', 'Keks']) ids.push((await admin(request(app).post('/api/admin/products')).send({ name, priceCents: 100 })).body.id);
      const t0 = Date.now() - 60_000;
      const buy = (productId: number, ts: number) => ({ clientId: randomUUID(), employeeId: emp.id, productId, amountCents: 100, timestamp: ts });
      await sync({ transactions: [buy(ids[0], t0), buy(ids[1], t0 + 1000), buy(ids[0], t0 + 2000), buy(ids[2], t0 + 3000)] });
      await admin(request(app).post(`/api/admin/customers/by-id/${emp.id}/topup`)).send({ amountCents: 500 });
      const me = (await sync({})).body.employees.find((e: { id: number }) => e.id === emp.id);
      expect(me.recentProductIds).toEqual([ids[2], ids[0], ids[1]]);
      // gelöschte Produkte fallen heraus
      await admin(request(app).delete(`/api/admin/products/${ids[2]}`));
      await admin(request(app).post(`/api/admin/customers/by-id/${emp.id}/topup`)).send({ amountCents: 1 });
      expect((await sync({})).body.employees.find((e: { id: number }) => e.id === emp.id).recentProductIds).toEqual([ids[0], ids[1]]);
    });
  });

  describe('Bestseller', () => {
    it('meistverkauft der letzten 30 Tage über alle Kunden, ohne Stornos, Alte und Ausgemusterte', async () => {
      const ria = (await admin(request(app).post('/api/admin/customers')).send({ name: 'Ria', email: 'ria@example.org' })).body;
      const tom = (await admin(request(app).post('/api/admin/customers')).send({ name: 'Tom', email: 'tom@example.org' })).body;
      const ids: number[] = [];
      for (const name of ['Kaffee', 'Mate', 'Keks', 'Alt', 'Weg']) ids.push((await admin(request(app).post('/api/admin/products')).send({ name, priceCents: 100 })).body.id);
      const [kaffee, mate, keks, alt, weg] = ids;
      const now = Date.now() - 60_000;
      const buy = (employeeId: number, productId: number, ts = now) => ({ clientId: randomUUID(), employeeId, productId, amountCents: 100, timestamp: ts });
      const res = await sync({ transactions: [
        buy(ria.id, mate), buy(tom.id, mate), buy(tom.id, mate), // Mate 3x
        buy(ria.id, kaffee), buy(tom.id, kaffee),                 // Kaffee 2x
        buy(ria.id, keks), buy(ria.id, keks), buy(ria.id, keks),  // Keks 3x, davon 2 storniert
        buy(tom.id, weg), buy(tom.id, weg), buy(tom.id, weg), buy(tom.id, weg), // ausgemustert
      ] });
      const kekse = res.body.transactions.slice(5, 7).map((t: { serverId: number }) => t.serverId);
      for (const id of kekse) await admin(request(app).post(`/api/admin/transactions/${id}/cancel`));
      // Vor 40 Tagen viel „Alt“ – zählt nicht mehr.
      await pool.query(`INSERT INTO transactions (employee_id, product_id, amount_cents, client_id, created_at)
        SELECT $1, $2, 100, 'alt-' || g, NOW() - INTERVAL '40 days' FROM generate_series(1, 5) g`, [ria.id, alt]);
      await pool.query('UPDATE products SET discontinued_at = NOW() WHERE id = $1', [weg]);

      const expected = [mate, kaffee, keks];
      expect((await sync({})).body.texts.bestsellerProductIds).toEqual(expected);
    });
  });

  describe('Kategorien', () => {
    it('anlegen, sortieren, Produkte zuordnen, löschen; Tablets und Kundenseite bekommen sie', async () => {
      const getr = (await admin(request(app).post('/api/admin/categories')).send({ name: 'Getränke' })).body;
      const snack = (await admin(request(app).post('/api/admin/categories')).send({ name: 'Snacks', sortOrder: 5 })).body;
      expect((await admin(request(app).post('/api/admin/categories')).send({ name: 'getränke' })).status).toBe(409);
      expect((await admin(request(app).get('/api/admin/categories'))).body.map((c: { name: string }) => c.name)).toEqual(['Snacks', 'Getränke']);

      const p = (await admin(request(app).post('/api/admin/products')).send({ name: 'Mate', priceCents: 200, categoryId: getr.id })).body;
      expect(p.category_id).toBe(getr.id);
      expect((await admin(request(app).post('/api/admin/products')).send({ name: 'X', priceCents: 1, categoryId: 999 })).status).toBe(400);
      expect((await admin(request(app).patch(`/api/admin/products/${p.id}`)).send({ categoryId: snack.id })).body.category_id).toBe(snack.id);
      expect((await admin(request(app).patch(`/api/admin/products/${p.id}`)).send({ name: 'Mate 0,5' })).body.category_id).toBe(snack.id);

      // Symbol der Kategorie wie Produktbilder
      await admin(request(app).post(`/api/admin/categories/${snack.id}/image`)).set('Content-Type', 'image/png').send(Buffer.from('foto'));
      const cats = (await admin(request(app).get('/api/admin/categories'))).body;
      expect(cats[0]).toMatchObject({ name: 'Snacks', product_count: 1 });
      expect(cats[0].image_url).toMatch(new RegExp(`^/api/images/categories/${snack.id}\\?v=`));
      expect((await request(app).get(cats[0].image_url)).body.toString()).toBe('PNG-style');

      const res = await sync({});
      expect(res.body.categories).toEqual([
        { id: snack.id, name: 'Snacks', sortOrder: 5, imageUrl: cats[0].image_url },
        { id: getr.id, name: 'Getränke', sortOrder: getr.sort_order, imageUrl: null },
      ]);
      expect(res.body.products[0].categoryId).toBe(snack.id);

      await admin(request(app).delete(`/api/admin/categories/${snack.id}`));
      expect((await admin(request(app).get('/api/admin/products'))).body[0].category_id).toBeNull();
      expect((await sync({ lastProductSync: res.body.serverTimestamp })).body.products[0]).toMatchObject({ id: p.id, categoryId: null });
      expect((await sync({})).body.categories.map((c: { name: string }) => c.name)).toEqual(['Getränke']);
    });
  });

  describe('Texte am Tablet', () => {
    it('Standard ist Kundenkarte, Änderung kommt mit dem nächsten Abgleich', async () => {
      expect((await admin(request(app).get('/api/admin/settings/tablet-texts'))).body).toEqual({ cardTerm: 'Kundenkarte', cardGender: 'f' });
      expect((await sync({})).body.texts).toEqual({ cardTerm: 'Kundenkarte', cardGender: 'f', kioskName: 'Kiosk', cartSeconds: 10, sessionSeconds: 30, soldOutPlacement: 'inline', cardArrow: 'none', bestsellerProductIds: [] });

      const put = await admin(request(app).put('/api/admin/settings/tablet-texts')).send({ cardTerm: '  Ausweis ', cardGender: 'm' });
      expect(put.status).toBe(200);
      expect(put.body).toEqual({ cardTerm: 'Ausweis', cardGender: 'm' });
      expect((await sync({})).body.texts).toEqual({ cardTerm: 'Ausweis', cardGender: 'm', kioskName: 'Kiosk', cartSeconds: 10, sessionSeconds: 30, soldOutPlacement: 'inline', cardArrow: 'none', bestsellerProductIds: [] });
    });

    it('Text am Karten-Pfeil: bereinigt, begrenzt, leer = Standard', async () => {
      const put = await admin(request(app).put('/api/admin/settings/tablet-texts')).send({ cardTerm: 'Ausweis', cardGender: 'm', cardArrowText: '  Ausweis \r\n\n  rechts auflegen ' });
      expect(put.status).toBe(200);
      expect(put.body.cardArrowText).toBe('Ausweis\nrechts auflegen');
      expect((await sync({})).body.texts.cardArrowText).toBe('Ausweis\nrechts auflegen');
      expect((await admin(request(app).put('/api/admin/settings/tablet-texts')).send({ cardTerm: 'Ausweis', cardGender: 'm', cardArrowText: 'a\nb\nc\nd' })).status).toBe(400);
      expect((await admin(request(app).put('/api/admin/settings/tablet-texts')).send({ cardTerm: 'Ausweis', cardGender: 'm', cardArrowText: 'x'.repeat(61) })).status).toBe(400);
      const leer = await admin(request(app).put('/api/admin/settings/tablet-texts')).send({ cardTerm: 'Ausweis', cardGender: 'm', cardArrowText: '  \n ' });
      expect(leer.body).toEqual({ cardTerm: 'Ausweis', cardGender: 'm' });
      expect((await sync({})).body.texts.cardArrowText).toBeUndefined();
    });

    it('lehnt unbrauchbare Begriffe ab und verlangt Admin', async () => {
      for (const body of [
        { cardTerm: 'A', cardGender: 'f' },
        { cardTerm: '<b>Karte</b>', cardGender: 'f' },
        { cardTerm: 'Karte', cardGender: 'x' },
        { cardTerm: 'Karte' },
      ]) {
        expect((await admin(request(app).put('/api/admin/settings/tablet-texts')).send(body)).status).toBe(400);
      }
      expect((await request(app).put('/api/admin/settings/tablet-texts').set('X-Kiosk', '1').send({ cardTerm: 'Chip', cardGender: 'm' })).status).toBe(401);
      expect((await admin(request(app).get('/api/admin/settings/tablet-texts'))).body.cardTerm).toBe('Kundenkarte');
    });
  });

  describe('Karten und PIN', () => {
    let linkable = 0;
    const link = (body: Record<string, unknown>) =>
      request(app).post('/api/device/cards').set('Authorization', `Bearer ${deviceKey}`).send(body);
    const setPin = (id: number, body: Record<string, unknown>) =>
      request(app).post(`/api/device/employees/${id}/pin`).set('Authorization', `Bearer ${deviceKey}`).send(body);

    beforeEach(async () => {
      linkable = (await admin(request(app).post('/api/admin/customers')).send({ email: 'k8@example.org', name: 'Lena', balanceCents: 500 })).body.id;
    });

    it('Konten ohne Karte kommen beim Abgleich mit, ohne PIN-Hash', async () => {
      const res = await sync({});
      expect(res.body.employees).toEqual([
        { id: linkable, uid: null, cards: [], name: 'Lena', balanceCents: 500, hasPin: false, pinHash: null, clientId: null, emailHash: expect.stringMatching(/^[0-9a-f]{64}$/), updatedAt: expect.any(Number), recentProductIds: [] },
      ]);
      const list = await admin(request(app).get('/api/admin/customers'));
      expect(list.body[0]).not.toHaveProperty('pin_hash');
      expect(list.body[0]).toMatchObject({ uid: null, cards: [], has_pin: false });
    });

    it('verbindet eine unbekannte Karte am Tablet und meldet sie im nächsten Abgleich', async () => {
      const first = await sync({});
      const res = await link({ cardUid: 'a1b2c3d4', employeeId: linkable });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: linkable, uid: 'A1B2C3D4', cards: ['A1B2C3D4'], hasPin: false });
      const next = await sync({ lastEmployeeSync: first.body.serverTimestamp });
      expect(next.body.employees[0].cards).toEqual(['A1B2C3D4']);
    });

    it('eine schon vergebene Karte lässt sich nicht umhängen', async () => {
      const other = (await admin(request(app).post('/api/admin/customers')).send({ email: 'k9@example.org', name: 'Tom', uid: 'A1B2C3D4' })).body.id;
      const res = await link({ cardUid: 'A1B2C3D4', employeeId: linkable });
      expect(res.status).toBe(409);
      const tom = (await admin(request(app).get('/api/admin/customers'))).body.find((e: { id: number }) => e.id === other);
      expect(tom.cards).toEqual(['A1B2C3D4']);
    });

    it('PIN setzen braucht die Karte des Kontos, ändern die alte PIN', async () => {
      await link({ cardUid: 'A1B2C3D4', employeeId: linkable });
      expect((await setPin(linkable, { cardUid: 'FFFF0000', pin: '1234' })).status).toBe(403);
      const set = await setPin(linkable, { cardUid: 'A1B2C3D4', pin: '1234' });
      expect(set.status).toBe(200);
      expect(set.body.hasPin).toBe(true);
      expect((await setPin(linkable, { cardUid: 'A1B2C3D4', pin: '9999' })).status).toBe(403);
      expect((await setPin(linkable, { cardUid: 'A1B2C3D4', pin: '9999', currentPin: '1234' })).status).toBe(200);
      expect((await setPin(linkable, { cardUid: 'A1B2C3D4', pin: '12' })).status).toBe(400);
    });

    it('ein Konto mit PIN nimmt eine zweite Karte nur mit PIN an', async () => {
      await link({ cardUid: 'A1B2C3D4', employeeId: linkable });
      await setPin(linkable, { cardUid: 'A1B2C3D4', pin: '4711' });
      expect((await link({ cardUid: 'BEEF0001', employeeId: linkable })).status).toBe(403);
      expect((await link({ cardUid: 'BEEF0001', employeeId: linkable, pin: '0000' })).status).toBe(403);
      const ok = await link({ cardUid: 'BEEF0001', employeeId: linkable, pin: '4711' });
      expect(ok.status).toBe(200);
      expect(ok.body.cards).toEqual(['A1B2C3D4', 'BEEF0001']);
    });

    it('sperrt das Konto nach fünf falschen PINs', async () => {
      await link({ cardUid: 'A1B2C3D4', employeeId: linkable });
      await setPin(linkable, { cardUid: 'A1B2C3D4', pin: '4711' });
      const codes = [];
      for (let i = 0; i < 5; i++) codes.push((await link({ cardUid: 'BEEF0001', employeeId: linkable, pin: '0000' })).status);
      expect(codes).toEqual([403, 403, 403, 403, 423]);
      // Auch die richtige PIN hilft während der Sperre nicht.
      expect((await link({ cardUid: 'BEEF0001', employeeId: linkable, pin: '4711' })).status).toBe(423);
      // Admin setzt die PIN zurück, danach geht es wieder ohne.
      await admin(request(app).delete(`/api/admin/customers/${linkable}/pin`));
      expect((await link({ cardUid: 'BEEF0001', employeeId: linkable })).status).toBe(200);
    });

    it('bucht über die Konto-ID (App ab 1.2)', async () => {
      const p = (await admin(request(app).post('/api/admin/products')).send({ name: 'Tee', priceCents: 150 })).body.id;
      const res = await sync({
        transactions: [{ clientId: randomUUID(), employeeId: linkable, productId: p, amountCents: 150, timestamp: Date.now() }],
      });
      expect(res.body.transactions[0]).toEqual({ clientId: expect.any(String), serverId: expect.any(Number), status: 'accepted' });
      expect(res.body.employees.find((e: { id: number }) => e.id === linkable).balanceCents).toBe(350);
    });

    it('gelöschte Konten geben ihre Karten frei', async () => {
      await link({ cardUid: 'A1B2C3D4', employeeId: linkable });
      await admin(request(app).delete(`/api/admin/customers/${linkable}`));
      const neu = (await admin(request(app).post('/api/admin/customers')).send({ email: 'k10@example.org', name: 'Neu', uid: 'A1B2C3D4' }));
      expect(neu.status).toBe(201);
      const res = await sync({});
      expect(res.body.deletedEmployeeIds).toContain(linkable);
    });

    it('Admin verwaltet Karten und lädt über die ID auf', async () => {
      const add = await admin(request(app).post(`/api/admin/customers/${linkable}/cards`)).send({ uid: 'cafe0001' });
      expect(add.body.cards).toEqual(['CAFE0001']);
      const top = await admin(request(app).post(`/api/admin/customers/by-id/${linkable}/topup`)).send({ amountCents: 100 });
      expect(top.body.newBalanceCents).toBe(600);
      expect((await admin(request(app).delete('/api/admin/cards/cafe0001'))).status).toBe(200);
      const emp = (await admin(request(app).get('/api/admin/customers'))).body[0];
      expect(emp.cards).toEqual([]);
    });
  });

  it('zeigt Hinweise zu gleichzeitig vergebenen Karten, bis sie erledigt sind (Betriebsmodi 3d)', async () => {
    const mk = async (name: string) =>
      Number((await pool.query('INSERT INTO employees (name) VALUES ($1) RETURNING id', [name])).rows[0].id);
    const anna = await mk('Anna');
    const bert = await mk('Bert');
    await pool.query(`INSERT INTO cards (uid, employee_id) VALUES ('0AAA', $1)`, [anna]);
    await pool.query(
      `INSERT INTO card_conflicts (uid, kept_employee_id, lost_employee_id) VALUES ('0AAA', $1, $2), ('0BBB', $2, NULL)`,
      [anna, bert]
    );
    await pool.query(`UPDATE employees SET deleted_at = NOW() WHERE id = $1`, [bert]);

    expect((await request(app).get('/api/admin/card-conflicts')).status).toBe(401);
    const list = await admin(request(app).get('/api/admin/card-conflicts'));
    expect(list.status).toBe(200);
    expect(list.body).toEqual([
      expect.objectContaining({ uid: '0AAA', kept: { id: anna, name: 'Anna', deleted: false }, lost: { id: bert, name: 'Bert', deleted: true }, currentEmployeeId: anna }),
      expect.objectContaining({ uid: '0BBB', kept: { id: bert, name: 'Bert', deleted: true }, lost: null, currentEmployeeId: null }),
    ]);

    const id = list.body[0].id;
    expect((await request(app).post(`/api/admin/card-conflicts/${id}/resolve`).set('Cookie', adminCookie)).status).toBe(403);
    expect((await admin(request(app).post(`/api/admin/card-conflicts/${id}/resolve`))).status).toBe(200);
    expect((await admin(request(app).post(`/api/admin/card-conflicts/${id}/resolve`))).status).toBe(404);
    const rest = await admin(request(app).get('/api/admin/card-conflicts'));
    expect(rest.body.map((c: { uid: string }) => c.uid)).toEqual(['0BBB']);
    // Erledigen ändert die Karte nicht.
    expect((await pool.query(`SELECT employee_id FROM cards WHERE uid = '0AAA'`)).rows[0].employee_id).toBe(String(anna));
  });
});

describe.skipIf(!url)('Registrierung und direkte Anmeldung', () => {
  const dev = (r: request.Test) => r.set('Authorization', `Bearer ${deviceKey}`);
  const register = (body: Record<string, unknown>) => dev(request(app).post('/api/device/employees')).send(body);

  beforeEach(async () => {
    await pool.query('TRUNCATE transactions, sync_logs, cards, employees, products, product_images, categories, devices, settings RESTART IDENTITY CASCADE');
    deviceKey = (await admin(request(app).post('/api/admin/devices')).send({ name: 'Tablet' })).body.apiKey;
  });

  it('registriert mit vollem Namen und E-Mail, verbindet die aufgelegte Karte', async () => {
    const res = await register({ name: 'Lena Schmidt', email: 'Lena@Example.org', cardUid: 'abcd1234' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: 'Lena Schmidt', cards: ['ABCD1234'], hasPin: false, balanceCents: 0 });
    expect(res.body).not.toHaveProperty('email'); // E-Mail bleibt auf dem Server
    const list = (await admin(request(app).get('/api/admin/customers'))).body;
    expect(list[0]).toMatchObject({ email: 'lena@example.org', self_registered: true });
  });

  it('verlangt Vor- und Nachnamen und eine gültige, freie E-Mail', async () => {
    expect((await register({ name: 'Lena', email: 'lena@example.org' })).status).toBe(400);
    expect((await register({ name: 'Lena Schmidt', email: 'keine-mail' })).status).toBe(400);
    expect((await register({ name: 'Lena Schmidt' })).status).toBe(400);
    expect((await register({ name: 'Lena Schmidt', email: 'lena@example.org' })).status).toBe(201);
    const dup = await register({ name: 'Lena Zwei', email: 'LENA@example.org' });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatch(/schon registriert/);
  });

  it('nach der Registrierung darf dasselbe Tablet ohne Karte die erste PIN setzen, ein anderes nicht', async () => {
    const id = (await register({ name: 'Lena Schmidt', email: 'lena@example.org' })).body.id;
    const otherKey = (await admin(request(app).post('/api/admin/devices')).send({ name: 'Anderes' })).body.apiKey;
    const other = await request(app).post(`/api/device/employees/${id}/pin`).set('Authorization', `Bearer ${otherKey}`).send({ pin: '1234' });
    expect(other.status).toBe(403);
    const own = await dev(request(app).post(`/api/device/employees/${id}/pin`)).send({ pin: '1234' });
    expect(own.status).toBe(200);
    expect(own.body.hasPin).toBe(true);
    // Danach nur noch mit der bisherigen PIN.
    expect((await dev(request(app).post(`/api/device/employees/${id}/pin`)).send({ pin: '5678' })).status).toBe(403);
    expect((await dev(request(app).post(`/api/device/employees/${id}/pin`)).send({ pin: '5678', currentPin: '1234' })).status).toBe(200);
  });

  it('direkte Anmeldung: ohne PIN frei, mit PIN nur mit der richtigen', async () => {
    const free = (await admin(request(app).post('/api/admin/customers')).send({ email: 'k11@example.org', name: 'Tom Frei' })).body.id;
    expect((await dev(request(app).post(`/api/device/employees/${free}/login`)).send({})).status).toBe(200);
    const id = (await register({ name: 'Lena Schmidt', email: 'lena@example.org' })).body.id;
    await dev(request(app).post(`/api/device/employees/${id}/pin`)).send({ pin: '4711' });
    expect((await dev(request(app).post(`/api/device/employees/${id}/login`)).send({})).status).toBe(403);
    expect((await dev(request(app).post(`/api/device/employees/${id}/login`)).send({ pin: '0000' })).status).toBe(403);
    const ok = await dev(request(app).post(`/api/device/employees/${id}/login`)).send({ pin: '4711' });
    expect(ok.status).toBe(200);
    expect(ok.body.name).toBe('Lena Schmidt');
  });

  it('Guthaben darf negativ werden', async () => {
    const id = (await register({ name: 'Lena Schmidt', email: 'lena@example.org' })).body.id;
    const p = (await admin(request(app).post('/api/admin/products')).send({ name: 'Kaffee', priceCents: 250 })).body.id;
    const res = await sync({ transactions: [{ clientId: randomUUID(), employeeId: id, productId: p, amountCents: 250, timestamp: Date.now() }] });
    expect(res.body.transactions[0].status).toBe('accepted');
    expect(res.body.employees.find((e: { id: number }) => e.id === id).balanceCents).toBe(-250);
  });

  it('Admin pflegt die E-Mail', async () => {
    const emp = (await admin(request(app).post('/api/admin/customers')).send({ name: 'Tom Frei', email: 'tom@example.org' })).body;
    expect(emp.email).toBe('tom@example.org');
    // Entfernen geht nicht mehr (Pflichtfeld), ändern ja; ein Namenswechsel lässt sie stehen.
    expect((await admin(request(app).patch(`/api/admin/customers/${emp.id}`)).send({ email: '' })).status).toBe(400);
    const name = await admin(request(app).patch(`/api/admin/customers/${emp.id}`)).send({ name: 'Tom Neu' });
    expect(name.body).toMatchObject({ name: 'Tom Neu', email: 'tom@example.org' });
  });
});

describe.skipIf(!url)('Offline am Tablet (ab 1.4)', () => {
  const dev = (r: request.Test) => r.set('Authorization', `Bearer ${deviceKey}`);
  let productId = 0;

  beforeEach(async () => {
    await pool.query('TRUNCATE transactions, sync_logs, cards, employees, products, product_images, categories, devices, settings RESTART IDENTITY CASCADE');
    deviceKey = (await admin(request(app).post('/api/admin/devices')).send({ name: 'Tablet' })).body.apiKey;
    productId = (await admin(request(app).post('/api/admin/products')).send({ name: 'Kaffee', priceCents: 250 })).body.id;
  });

  it('offline registriert, Karte verbunden, PIN gesetzt und gekauft: alles in einem Abgleich, auch doppelt geschickt', async () => {
    const clientId = randomUUID();
    const pinHash = await hashPin('4711');
    const body = {
      operations: [
        { type: 'register', opId: 'op-reg-0001', clientId, name: 'Lena Schmidt', email: 'Lena@Example.org' },
        { type: 'linkCard', opId: 'op-card-0001', cardUid: 'abcd1234', employeeClientId: clientId },
        { type: 'setPin', opId: 'op-pin-00001', employeeClientId: clientId, pinHash, changedAt: Date.now() },
      ],
      // Die App schickt leere Felder als null.
      transactions: [{ clientId: 'tx-offline-1', employeeId: null, employeeClientId: clientId, productId, amountCents: 250, timestamp: Date.now() }],
    };
    const first = await sync(body);
    expect(first.status).toBe(200);
    expect(first.body.operations.map((o: { status: string }) => o.status)).toEqual(['accepted', 'accepted', 'accepted']);
    expect(first.body.transactions[0].status).toBe('accepted');
    const emp = first.body.employees.find((e: { clientId: string }) => e.clientId === clientId);
    expect(emp).toMatchObject({ name: 'Lena Schmidt', cards: ['ABCD1234'], hasPin: true, pinHash, balanceCents: -250 });

    const again = await sync(body);
    expect(again.body.operations.map((o: { status: string }) => o.status)).toEqual(['accepted', 'accepted', 'accepted']);
    const list = await admin(request(app).get('/api/admin/customers'));
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ email: 'lena@example.org', balance_cents: -250, self_registered: true });

    // Die PIN vom Tablet gilt auch online (Apps 1.3).
    expect((await dev(request(app).post(`/api/device/employees/${emp.id}/login`)).send({ pin: '4711' })).status).toBe(200);
  });

  it('offline mit vergebener E-Mail registriert: Konto entsteht, Admin sieht den Konflikt', async () => {
    await admin(request(app).post('/api/admin/customers')).send({ name: 'Lena Alt', email: 'lena@example.org' });
    const res = await sync({ operations: [{ type: 'register', opId: 'op-reg-0002', clientId: randomUUID(), name: 'Lena Neu', email: 'LENA@example.org' }] });
    expect(res.body.operations[0]).toMatchObject({ status: 'accepted', error: 'E-Mail-Adresse war schon vergeben' });
    const neu = (await admin(request(app).get('/api/admin/customers'))).body.find((e: { name: string }) => e.name === 'Lena Neu');
    expect(neu).toMatchObject({ email: null, email_conflict: 'lena@example.org' });
    const fixed = await admin(request(app).patch(`/api/admin/customers/${neu.id}`)).send({ email: 'lena.neu@example.org' });
    expect(fixed.body).toMatchObject({ email: 'lena.neu@example.org', email_conflict: null });
  });

  it('eine offline verbundene Karte, die inzwischen ein anderes Konto hat, bleibt dort', async () => {
    const a = (await admin(request(app).post('/api/admin/customers')).send({ email: 'k12@example.org', name: 'Anna', uid: 'BEEF0001' })).body.id;
    const b = (await admin(request(app).post('/api/admin/customers')).send({ email: 'k13@example.org', name: 'Ben' })).body.id;
    const res = await sync({ lastEmployeeSync: Date.now() + 120_000, operations: [{ type: 'linkCard', opId: 'op-card-0002', cardUid: 'beef0001', employeeId: b }] });
    expect(res.body.operations[0]).toMatchObject({ status: 'conflict', employeeId: b });
    // Das betroffene Konto kommt mit, auch wenn das Delta sonst nichts liefern würde.
    expect(res.body.employees.map((e: { id: number }) => e.id).sort()).toEqual([a, b].sort());
    const cards = await pool.query('SELECT employee_id FROM cards WHERE uid = $1', ['BEEF0001']);
    expect(Number(cards.rows[0].employee_id)).toBe(a);
  });

  it('PIN: die zuletzt vorgenommene Änderung gewinnt, auch gegen das Zurücksetzen im Admin', async () => {
    const id = (await admin(request(app).post('/api/admin/customers')).send({ email: 'k14@example.org', name: 'Tom' })).body.id;
    const old = Date.now() - 60_000;
    await admin(request(app).delete(`/api/admin/customers/${id}/pin`));
    const res = await sync({ operations: [{ type: 'setPin', opId: 'op-pin-00002', employeeId: id, pinHash: await hashPin('1111'), changedAt: old }] });
    expect(res.body.operations[0].status).toBe('conflict');
    expect(res.body.employees[0]).toMatchObject({ id, hasPin: false, pinHash: null });
    const later = await sync({ operations: [{ type: 'setPin', opId: 'op-pin-00003', employeeId: id, pinHash: await hashPin('2222'), changedAt: Date.now() }] });
    expect(later.body.operations[0].status).toBe('accepted');
    expect(later.body.employees[0].hasPin).toBe(true);
  });

  it('lehnt PIN-Hashes in fremdem Format einzeln ab, ohne den Abgleich zu blockieren', async () => {
    const id = (await admin(request(app).post('/api/admin/customers')).send({ email: 'k15@example.org', name: 'Tom' })).body.id;
    for (const pinHash of ['4711', 'pbkdf2-sha256$99999999$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=']) {
      const res = await sync({ operations: [{ type: 'setPin', opId: 'op-pin-00004', employeeId: id, pinHash, changedAt: Date.now() }] });
      expect(res.status).toBe(200);
      expect(res.body.operations[0]).toMatchObject({ opId: 'op-pin-00004', status: 'rejected' });
    }
  });

  it('alte scrypt-PINs gehen nicht an die Tablets und werden bei der nächsten Online-Prüfung umgeschrieben', async () => {
    const id = (await admin(request(app).post('/api/admin/customers')).send({ email: 'k16@example.org', name: 'Tom' })).body.id;
    // Format aus 1.2/1.3 für PIN 4711
    const { scryptSync, randomBytes } = await import('node:crypto');
    const salt = randomBytes(16);
    const legacy = `scrypt$${salt.toString('base64')}$${scryptSync('4711', salt, 32).toString('base64')}`;
    await pool.query('UPDATE employees SET pin_hash = $2 WHERE id = $1', [id, legacy]);
    expect((await sync({})).body.employees[0]).toMatchObject({ hasPin: true, pinHash: null });
    expect((await dev(request(app).post(`/api/device/employees/${id}/login`)).send({ pin: '4711' })).status).toBe(200);
    expect((await sync({})).body.employees[0].pinHash).toMatch(/^pbkdf2-sha256\$/);
  });
});

describe.skipIf(!url)('Kundenseite', () => {
  const shop = (r: request.Test, cookie = '') => r.set('X-Kiosk', '1').set('Cookie', cookie);
  const linkFrom = (text: string) => /token=([A-Za-z0-9_-]+)/.exec(text)![1];
  let evaId = 0;
  let productId = 0;

  beforeEach(async () => {
    await pool.query('TRUNCATE transactions, sync_logs, cards, employees, products, product_images, categories, devices, settings RESTART IDENTITY CASCADE');
    mailer.sent = [];
    mailer.fail = false;
    evaId = (await admin(request(app).post('/api/admin/customers')).send({ name: 'Eva Muster', email: 'eva@example.org', balanceCents: 1000 })).body.id;
    productId = (await admin(request(app).post('/api/admin/products')).send({ name: 'Kaffee', priceCents: 250 })).body.id;
  });

  async function firstLogin(password = 'mein-passwort-1') {
    expect((await shop(request(app).post('/api/shop/auth/request-link')).send({ email: 'EVA@example.org' })).status).toBe(200);
    const token = linkFrom(mailer.sent.at(-1)!.text);
    const res = await shop(request(app).post('/api/shop/auth/set-password')).send({ token, password });
    expect(res.status).toBe(200);
    return cookieOf(res);
  }

  it('erstes Mal per Anmeldelink, danach mit Passwort', async () => {
    // Ohne Passwort keine Anmeldung, mit Hinweis auf den Link.
    const before = await shop(request(app).post('/api/shop/auth/login')).send({ email: 'eva@example.org', password: 'irgendwas-123' });
    expect(before.status).toBe(401);
    expect(before.body.error).toMatch(/Anmeldelink/);

    const cookie = await firstLogin();
    expect(mailer.sent[0]).toMatchObject({ to: 'eva@example.org', subject: 'Kiosk: Dein Anmeldelink' });
    expect(mailer.sent[0].text).toContain('https://kiosk.test/passwort?token=');
    expect((await shop(request(app).get('/api/shop/me'), cookie)).body).toMatchObject({ name: 'Eva Muster', balanceCents: 1000 });

    // Link nur einmal
    const token = linkFrom(mailer.sent[0].text);
    expect((await shop(request(app).post('/api/shop/auth/set-password')).send({ token, password: 'anderes-pass-2' })).status).toBe(410);

    const login = await shop(request(app).post('/api/shop/auth/login')).send({ email: 'Eva@Example.org', password: 'mein-passwort-1' });
    expect(login.status).toBe(200);
    expect((await shop(request(app).post('/api/shop/auth/login')).send({ email: 'eva@example.org', password: 'falsch-falsch' })).status).toBe(401);

    // Verwaltung sieht, dass der Kunde ein Web-Passwort hat.
    const list = await admin(request(app).get('/api/admin/customers'));
    expect(list.body[0]).toMatchObject({ has_web_login: true });
  });

  it('verrät nicht, welche Adressen ein Konto haben', async () => {
    const unknown = await shop(request(app).post('/api/shop/auth/request-link')).send({ email: 'niemand@example.org' });
    const known = await shop(request(app).post('/api/shop/auth/request-link')).send({ email: 'eva@example.org' });
    expect(unknown.body).toEqual(known.body);
    expect(mailer.sent).toHaveLength(1);
  });

  it('Firmennetz: viele Kunden hinter einer IP kommen rein, Raten beim selben Konto wird gebremst', async () => {
    const tight = createApp({ pool, adminToken: ADMIN, loginLimit: 3, mailer, publicUrl: 'https://kiosk.test', imager: fakeImager, appReleasesUrl: null });
    const pw = 'mein-passwort-1';
    for (let i = 0; i < 6; i++) {
      await admin(request(app).post('/api/admin/customers')).send({ name: `Kollege ${i}`, email: `k${i}@firma.example` });
      expect((await shop(request(tight).post('/api/shop/auth/request-link')).send({ email: `k${i}@firma.example` })).status).toBe(200);
      const res = await shop(request(tight).post('/api/shop/auth/set-password')).send({ token: linkFrom(mailer.sent.at(-1)!.text), password: pw });
      expect(res.status).toBe(200);
    }
    // Erfolgreiche Anmeldungen zählen nicht: mehr als 3 hintereinander von derselben IP gehen.
    for (let i = 0; i < 6; i++) {
      expect((await shop(request(tight).post('/api/shop/auth/login')).send({ email: `k${i}@firma.example`, password: pw })).status).toBe(200);
    }
    // Falsche Passwörter für ein Konto: nach 3 Fehlversuchen gesperrt, auch mit dem richtigen.
    for (let i = 0; i < 3; i++) {
      expect((await shop(request(tight).post('/api/shop/auth/login')).send({ email: 'k0@firma.example', password: `falsch-${i}-xyz` })).status).toBe(401);
    }
    expect((await shop(request(tight).post('/api/shop/auth/login')).send({ email: 'k0@firma.example', password: pw })).status).toBe(429);
    // Andere Konten derselben IP sind davon nicht betroffen.
    expect((await shop(request(tight).post('/api/shop/auth/login')).send({ email: 'k1@firma.example', password: pw })).status).toBe(200);
  });

  it('höchstens drei Links je Stunde', async () => {
    for (let i = 0; i < 5; i++) await shop(request(app).post('/api/shop/auth/request-link')).send({ email: 'eva@example.org' });
    expect(mailer.sent).toHaveLength(3);
  });

  it('einkaufen wie am Tablet, auch ins Minus, Wiederholung zählt einmal', async () => {
    const cookie = await firstLogin();
    expect((await shop(request(app).get('/api/shop/products'), cookie)).body).toEqual([{ id: productId, name: 'Kaffee', priceCents: 250, imageUrl: null, categoryId: null, soldOut: false }]);
    const clientId = randomUUID();
    for (let i = 0; i < 2; i++) {
      const buy = await shop(request(app).post('/api/shop/buy'), cookie).send({ productId, clientId });
      expect(buy.body.balanceCents).toBe(750);
    }
    for (let i = 0; i < 4; i++) await shop(request(app).post('/api/shop/buy'), cookie).send({ productId, clientId: randomUUID() });
    expect((await shop(request(app).get('/api/shop/me'), cookie)).body.balanceCents).toBe(-250);
    expect((await shop(request(app).get('/api/shop/me'), cookie)).body.bestsellerProductIds).toEqual([productId]);
    // 5 Kaffee in 30 Tagen → Spitzenreiter, auf der Kundenseite und im Abgleich
    const top = { key: `top_product:${productId}`, kind: 'top_product', productId, title: 'Spitzenreiter Kaffee', detail: '5× in den letzten 30 Tagen' };
    expect((await shop(request(app).get('/api/shop/me'), cookie)).body.achievements).toEqual([top]);
    const txs = (await shop(request(app).get('/api/shop/transactions'), cookie)).body;
    expect(txs[0]).toMatchObject({ amountCents: 250, productName: 'Kaffee', channel: 'Webseite' });
    // Das Tablet bekommt den neuen Kontostand im Abgleich.
    const key = (await admin(request(app).post('/api/admin/devices')).send({ name: 'T' })).body.apiKey;
    expect((await sync({}, key)).body.employees[0]).toMatchObject({ id: evaId, balanceCents: -250 });
    expect((await sync({}, key)).body.achievements).toEqual({ [String(evaId)]: [top] });
  });

  it('ausverkauft: ausgegraut angeboten, kaufbar mit Vermerk; nicht mehr im Sortiment: ausgeblendet', async () => {
    const cookie = await firstLogin();
    const key = (await admin(request(app).post('/api/admin/devices')).send({ name: 'T' })).body.apiKey;
    const shopList = async () => (await shop(request(app).get('/api/shop/products'), cookie)).body as Array<{ id: number; soldOut: boolean }>;
    expect(await shopList()).toEqual([expect.objectContaining({ id: productId, soldOut: false })]); // nicht gezählt
    // Inventur: Verkaufsraum leer, 3 im Lager -> ausverkauft
    const t0 = Date.now();
    await admin(request(app).post('/api/admin/inventory/count')).send({ items: [{ productId, shelf: 0, storage: 3 }] });
    expect(await shopList()).toEqual([expect.objectContaining({ id: productId, soldOut: true })]);
    let s = (await sync({ lastProductSync: t0 - 1000 }, key)).body;
    expect(s.products).toEqual([expect.objectContaining({ id: productId, soldOut: true })]);
    expect(s.deletedProductIds).toEqual([]);
    // Kauf trotzdem möglich, mit Vermerk (Kundenseite und Tablet)
    expect((await shop(request(app).post('/api/shop/buy'), cookie).send({ productId, clientId: randomUUID() })).status).toBe(200);
    await sync({ transactions: [{ clientId: randomUUID(), employeeId: evaId, productId, amountCents: 250, timestamp: Date.now() }] }, key);
    const txs = (await admin(request(app).get('/api/admin/transactions'))).body.filter((x: { product_id: number }) => x.product_id === productId);
    expect(txs.map((x: { note: string | null }) => x.note)).toEqual(['Gekauft trotz ausverkauftem Produkt Kaffee', 'Gekauft trotz ausverkauftem Produkt Kaffee']);
    // Auffüllen: nicht mehr ausverkauft, Käufe ohne Vermerk; das letzte Stück wird noch normal verkauft
    await admin(request(app).post(`/api/admin/inventory/${productId}/restock`)).send({ quantity: 1 });
    expect(await shopList()).toEqual([expect.objectContaining({ soldOut: false })]);
    await shop(request(app).post('/api/shop/checkout'), cookie).send({ clientId: randomUUID(), items: [{ productId, quantity: 2 }] });
    const notes = (await admin(request(app).get('/api/admin/transactions'))).body
      .filter((x: { product_id: number }) => x.product_id === productId).slice(0, 2).map((x: { note: string | null }) => x.note).sort();
    expect(notes).toEqual(['Gekauft trotz ausverkauftem Produkt Kaffee', null].sort());
    // Nicht mehr im Sortiment: weg von Kundenseite und Tablet, Kauf auf der Kundenseite abgelehnt, Verwaltung sieht es
    const off = await admin(request(app).put(`/api/admin/products/${productId}/discontinued`)).send({ discontinued: true });
    expect(off.body).toMatchObject({ discontinued: true });
    expect(await shopList()).toEqual([]);
    expect((await shop(request(app).post('/api/shop/buy'), cookie).send({ productId, clientId: randomUUID() })).status).toBe(409);
    s = (await sync({ lastProductSync: t0 - 1000 }, key)).body;
    expect(s.products).toEqual([]);
    expect(s.deletedProductIds).toEqual([productId]);
    expect((await admin(request(app).get('/api/admin/products'))).body.map((x: { id: number }) => x.id)).toContain(productId);
    // wieder ins Sortiment
    await admin(request(app).put(`/api/admin/products/${productId}/discontinued`)).send({ discontinued: false });
    expect((await shopList()).map((x) => x.id)).toEqual([productId]);
    expect((await sync({ lastProductSync: t0 - 1000 }, key)).body.products.map((x: { id: number }) => x.id)).toEqual([productId]);
  });

  it('Link zur Verwaltung nur für Kunden, die auch Admin sind', async () => {
    const cookie = await firstLogin();
    expect((await shop(request(app).get('/api/shop/me'), cookie)).body.isAdmin).toBe(false);
    // Im selben Browser in der Verwaltung angemeldet
    expect((await shop(request(app).get('/api/shop/me'), `${cookie}; ${adminCookie}`)).body.isAdmin).toBe(true);
    // Admin-Konto mit derselben E-Mail
    const a = await admin(request(app).post('/api/admin/admin-users')).send({ username: 'eva-admin', password: 'admin-passwort-1', email: 'EVA@example.org' });
    expect(a.body.email).toBe('eva@example.org');
    expect((await shop(request(app).get('/api/shop/me'), cookie)).body.isAdmin).toBe(true);
    await admin(request(app).patch(`/api/admin/admin-users/${a.body.id}`)).send({ isActive: false });
    expect((await shop(request(app).get('/api/shop/me'), cookie)).body.isAdmin).toBe(false);
    // E-Mail ist Pflicht: entfernen geht nicht, ändern ja.
    expect((await admin(request(app).patch(`/api/admin/admin-users/${a.body.id}`)).send({ email: '' })).status).toBe(400);
    await admin(request(app).patch(`/api/admin/admin-users/${a.body.id}`)).send({ isActive: true, email: 'anders@example.org' });
    expect((await shop(request(app).get('/api/shop/me'), cookie)).body.isAdmin).toBe(false);
  });

  it('ohne Anmeldung oder ohne X-Kiosk nichts', async () => {
    const cookie = await firstLogin();
    expect((await request(app).get('/api/shop/me')).status).toBe(401);
    expect((await request(app).post('/api/shop/buy').set('Cookie', cookie).send({ productId, clientId: randomUUID() })).status).toBe(403);
    // Admin-Sitzung öffnet die Kundenseite nicht und umgekehrt.
    expect((await shop(request(app).get('/api/shop/me'), adminCookie)).status).toBe(401);
    expect((await request(app).get('/api/admin/customers').set('Cookie', cookie)).status).toBe(401);
  });

  it('Warenkorb auf einmal kaufen, Wiederholung zählt einmal', async () => {
    const cookie = await firstLogin();
    const mate = (await admin(request(app).post('/api/admin/products')).send({ name: 'Mate', priceCents: 200 })).body.id;
    const clientId = randomUUID();
    const items = [{ productId, quantity: 2 }, { productId: mate, quantity: 1 }];
    for (let i = 0; i < 2; i++) {
      const r = await shop(request(app).post('/api/shop/checkout'), cookie).send({ clientId, items });
      expect(r.body.balanceCents).toBe(1000 - 2 * 250 - 200);
    }
    expect((await shop(request(app).get('/api/shop/transactions'), cookie)).body.filter((t: { amountCents: number }) => t.amountCents > 0)).toHaveLength(3);
    expect((await shop(request(app).post('/api/shop/checkout'), cookie).send({ clientId: randomUUID(), items: [{ productId: 9999, quantity: 1 }] })).status).toBe(404);
    expect((await shop(request(app).get('/api/shop/me'), cookie)).body.balanceCents).toBe(300);
  });

  it('neues Passwort per Link beendet alte Anmeldungen', async () => {
    const cookie = await firstLogin();
    await shop(request(app).post('/api/shop/auth/request-link')).send({ email: 'eva@example.org' });
    expect(mailer.sent.at(-1)!.subject).toBe('Kiosk: Neues Passwort');
    await shop(request(app).post('/api/shop/auth/set-password')).send({ token: linkFrom(mailer.sent.at(-1)!.text), password: 'neues-passwort-3' });
    expect((await shop(request(app).get('/api/shop/me'), cookie)).status).toBe(401);
  });
});

describe.skipIf(!url)('Zahlungsaufforderung', () => {
  beforeEach(async () => {
    await pool.query('TRUNCATE transactions, sync_logs, cards, employees, products, product_images, categories, devices, settings RESTART IDENTITY CASCADE');
    mailer.sent = [];
    mailer.fail = false;
  });

  const customer = async (name: string, email: string | undefined, balanceCents: number) => {
    if (email) return (await admin(request(app).post('/api/admin/customers')).send({ name, email, balanceCents })).body.id as number;
    // Ohne Adresse gibt es nur noch Altkonten bzw. offline registrierte mit doppelter Adresse.
    const { rows } = await pool.query('INSERT INTO employees (name, balance_cents) VALUES ($1, $2) RETURNING id', [name, balanceCents]);
    return Number(rows[0].id);
  };

  it('Einstellungen zeigen den Absender aus der Konfiguration (ohne: null)', async () => {
    expect((await admin(request(app).get('/api/admin/settings/reminders'))).body.mailFrom).toBeNull();
    const mit = createApp({ pool, adminToken: ADMIN, apiLimit: 100_000, mailer, publicUrl: 'https://kiosk.test', imager: fakeImager, appReleasesUrl: null, mailFrom: 'Kiosk <kiosk@example.org>' });
    const res = await admin(request(mit).get('/api/admin/settings/reminders'));
    expect(res.body).toMatchObject({ mailFrom: 'Kiosk <kiosk@example.org>' });
  });

  it('von Hand an alle im Minus, mit Zahlungshinweis', async () => {
    await admin(request(app).put('/api/admin/settings/reminders')).send({ monthlyEnabled: true, paymentInfo: 'Bitte bar beim Kiosk-Team zahlen.' });
    await customer('Max Minus', 'max@example.org', -1250);
    await customer('Ohne Mail', undefined, -300);
    await customer('Ina Plus', 'ina@example.org', 500);
    const res = await admin(request(app).post('/api/admin/reminders/send')).send({});
    expect(res.body).toEqual({ sent: 1, skippedNoEmail: 1, failed: 0, alreadySent: 0 });
    expect(mailer.sent[0].to).toBe('max@example.org');
    expect(mailer.sent[0].subject).toBe('Kiosk: Dein Konto steht bei -12,50 €');
    expect(mailer.sent[0].text).toContain('Hallo Max,');
    expect(mailer.sent[0].text).toContain('Bitte bar beim Kiosk-Team zahlen.');
    const list = await admin(request(app).get('/api/admin/reminders'));
    expect(list.body[0]).toMatchObject({ employee_name: 'Max Minus', balance_cents: -1250, admin_username: 'chef', period: null });
    expect((await admin(request(app).get('/api/admin/customers'))).body.find((c: { name: string }) => c.name === 'Max Minus').last_reminder_at).toBeTruthy();
  });

  it('einzeln: nur mit E-Mail und nur im Minus', async () => {
    const plus = await customer('Ina Plus', 'ina@example.org', 500);
    const noMail = await customer('Ohne Mail', undefined, -300);
    const minus = await customer('Max Minus', 'max@example.org', -100);
    expect((await admin(request(app).post('/api/admin/reminders/send')).send({ customerId: plus })).status).toBe(400);
    expect((await admin(request(app).post('/api/admin/reminders/send')).send({ customerId: noMail })).status).toBe(400);
    expect((await admin(request(app).post('/api/admin/reminders/send')).send({ customerId: minus })).body.sent).toBe(1);
    mailer.fail = true;
    expect((await admin(request(app).post('/api/admin/reminders/send')).send({ customerId: minus })).status).toBe(502);
  });

  it('Monatslauf schickt je Kunde und Monat nur einmal und wiederholt gescheiterte', async () => {
    const { sendReminders } = await import('../src/reminders.js');
    await customer('Max Minus', 'max@example.org', -100);
    mailer.fail = true;
    expect((await sendReminders(pool, mailer, 'https://kiosk.test', { period: '2026-12' })).failed).toBe(1);
    mailer.fail = false;
    expect((await sendReminders(pool, mailer, 'https://kiosk.test', { period: '2026-12' })).sent).toBe(1);
    expect((await sendReminders(pool, mailer, 'https://kiosk.test', { period: '2026-12' })).alreadySent).toBe(1);
    expect(mailer.sent).toHaveLength(1);
  });
});

describe.skipIf(!url)('Migration', () => {
  it('belegt alte Kontostände mit einer Ausgleichsbuchung, ohne sie zu ändern (Betriebsmodi 2a)', async () => {
    const schema = fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8');
    const before = schema.split('-- ===== Betriebsmodi, Abschnitt 2a')[0];
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await pool.query(before);
    // Alt: 700 ohne Buchung; Teil: 300 Guthaben, aber nur 200 aufgeladen; Passt: stimmt schon.
    const ids = (await pool.query(`INSERT INTO employees (name, balance_cents) VALUES ('Alt', 700), ('Teil', 300), ('Passt', 150) RETURNING id`)).rows.map((r) => r.id);
    await pool.query(`INSERT INTO transactions (employee_id, amount_cents, client_id) VALUES ($1, -200, 'teil-1'), ($2, -150, 'passt-1')`, [ids[1], ids[2]]);
    await pool.query(schema);
    await pool.query(schema); // zweimal: keine zweite Ausgleichsbuchung
    const fix = await pool.query(`SELECT e.name, t.amount_cents, t.note FROM transactions t JOIN employees e ON e.id = t.employee_id
      WHERE t.source = 'ausgleich' ORDER BY e.id`);
    expect(fix.rows.map((r) => [r.name, Number(r.amount_cents)])).toEqual([['Alt', -700], ['Teil', -100]]);
    expect(fix.rows[0].note).toMatch(/Ausgleich/);
    const bal = await pool.query('SELECT name, balance_cents FROM employees ORDER BY id');
    expect(bal.rows.map((r) => [r.name, Number(r.balance_cents)])).toEqual([['Alt', 700], ['Teil', 300], ['Passt', 150]]);
    expect(await balanceMismatches(pool)).toEqual([]);
  });

  it('belegt alte Bestände mit einer Ausgleichsbewegung, ohne sie zu ändern (Betriebsmodi 2b)', async () => {
    const schema = fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8');
    const before = schema.split('-- ===== Betriebsmodi, Abschnitt 2b')[0];
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await pool.query(before);
    // Alt: 10/3 ohne Bewegung; Teil: 5/1, Bewegungen nur 4/0; Passt: stimmt; Aus: nicht geführt, aber Bewegungen 2
    const ids = (await pool.query(`INSERT INTO products (name, price_cents, stock, stock_shelf) VALUES
      ('Alt', 100, 10, 3), ('Teil', 100, 5, 1), ('Passt', 100, 2, 2), ('Aus', 100, NULL, NULL) RETURNING id`)).rows.map((r) => r.id);
    await pool.query(`INSERT INTO stock_movements (product_id, delta, stock_after, shelf_delta, shelf_after, reason) VALUES
      ($1, 4, 4, 0, 0, 'purchase'), ($2, 2, 2, 2, 2, 'count'), ($3, 2, 2, 0, 0, 'purchase')`, [ids[1], ids[2], ids[3]]);
    await pool.query(schema);
    await pool.query(schema); // zweimal: keine zweite Ausgleichsbewegung
    const fix = await pool.query(`SELECT p.name, m.delta, m.shelf_delta FROM stock_movements m JOIN products p ON p.id = m.product_id
      WHERE m.reason = 'ausgleich' ORDER BY p.id`);
    expect(fix.rows.map((r) => [r.name, r.delta, r.shelf_delta])).toEqual([['Alt', 10, 3], ['Teil', 1, 1], ['Aus', -2, 0]]);
    const st = await pool.query('SELECT name, stock, stock_shelf FROM products ORDER BY id');
    expect(st.rows.map((r) => [r.name, r.stock, r.stock_shelf])).toEqual([['Alt', 10, 3], ['Teil', 5, 1], ['Passt', 2, 2], ['Aus', null, null]]);
    expect(await stockMismatches(pool)).toEqual([]);
  });

  it('macht aus alten Stornos eine Gegenbuchung, ohne das Guthaben zu ändern (Betriebsmodi 2c)', async () => {
    const schema = fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8');
    const before = schema.split('-- ===== Betriebsmodi, Abschnitt 2c')[0];
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await pool.query(before);
    const emp = (await pool.query(`INSERT INTO employees (name, balance_cents) VALUES ('Alt', 500) RETURNING id`)).rows[0].id;
    const chef = (await pool.query(`INSERT INTO admin_users (username, password_hash) VALUES ('alt-chef', 'x') RETURNING id`)).rows[0].id;
    // Aufladung 800, Kauf 300; ein weiterer Kauf 200 wurde früher über cancelled_at storniert
    await pool.query(`INSERT INTO transactions (employee_id, amount_cents, client_id) VALUES ($1, -800, 'a'), ($1, 300, 'b')`, [emp]);
    const old = (await pool.query(`INSERT INTO transactions (employee_id, amount_cents, client_id, cancelled_at, cancelled_by)
      VALUES ($1, 200, 'c', '2026-11-01T10:00:00Z', $2) RETURNING id`, [emp, chef])).rows[0].id;
    await pool.query(schema);
    await pool.query(schema); // zweimal: keine zweite Gegenbuchung, kein Ausgleich
    const st = await pool.query(`SELECT amount_cents, source, reverses_id, admin_user_id, created_at FROM transactions WHERE source IN ('storno', 'ausgleich')`);
    expect(st.rows).toHaveLength(1);
    expect(st.rows[0]).toMatchObject({ source: 'storno', reverses_id: old, admin_user_id: chef });
    expect(Number(st.rows[0].amount_cents)).toBe(-200);
    expect(new Date(st.rows[0].created_at).toISOString()).toBe('2026-11-01T10:00:00.000Z');
    expect(Number((await pool.query('SELECT balance_cents FROM employees WHERE id = $1', [emp])).rows[0].balance_cents)).toBe(500);
    expect(await balanceMismatches(pool)).toEqual([]);
  });

  it('gibt allen abzugleichenden Datensätzen eine UUID v7 zum Entstehungszeitpunkt (Betriebsmodi 2d)', async () => {
    const schema = fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8');
    const before = schema.split('-- ===== Betriebsmodi, Abschnitt 2d')[0];
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await pool.query(before);
    const emp = (await pool.query(`INSERT INTO employees (name, created_at, updated_at) VALUES ('Alt', '2025-03-04T05:06:07.890Z', '2025-06-01T00:00:00Z') RETURNING id`)).rows[0].id;
    const prod = (await pool.query(`INSERT INTO products (name, price_cents, created_at, updated_at) VALUES ('Mate', 150, '2025-01-01T00:00:00Z', '2025-02-01T00:00:00Z') RETURNING id`)).rows[0].id;
    await pool.query(`INSERT INTO transactions (employee_id, product_id, amount_cents, client_id, created_at) VALUES ($1, $2, 150, 'k1', '2025-04-01T12:00:00Z'), ($1, NULL, -150, 'k2', '2025-04-01T11:00:00Z')`, [emp, prod]);
    const pur = (await pool.query(`INSERT INTO purchases (created_at) VALUES ('2025-05-05T00:00:00Z') RETURNING id`)).rows[0].id;
    await pool.query(`INSERT INTO purchase_items (purchase_id, product_id, quantity, unit_cost_cents, total_cents) VALUES ($1, $2, 2, 50, 100)`, [pur, prod]);
    await pool.query(schema);
    const first = await pool.query('SELECT uuid FROM employees');
    await pool.query(schema); // zweimal: UUIDs bleiben
    expect((await pool.query('SELECT uuid FROM employees')).rows).toEqual(first.rows);

    const msOf = (u: string) => parseInt(u.replace(/-/g, '').slice(0, 12), 16);
    const v7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const e = (await pool.query('SELECT uuid, updated_at FROM employees')).rows[0];
    expect(e.uuid).toMatch(v7);
    expect(msOf(e.uuid)).toBe(Date.parse('2025-03-04T05:06:07.890Z'));
    // Der Trigger war aus: Tablets sehen keine Änderung.
    expect(new Date(e.updated_at).toISOString()).toBe('2025-06-01T00:00:00.000Z');
    const p = (await pool.query('SELECT uuid, updated_at FROM products')).rows[0];
    expect(new Date(p.updated_at).toISOString()).toBe('2025-02-01T00:00:00.000Z');
    // Zeitlich sortierbar: nach uuid sortiert = nach Entstehung sortiert.
    const tx = await pool.query('SELECT client_id FROM transactions ORDER BY uuid');
    expect(tx.rows.map((r) => r.client_id)).toEqual(['k2', 'k1']);
    const item = (await pool.query('SELECT uuid FROM purchase_items')).rows[0];
    expect(msOf(item.uuid)).toBe(Date.parse('2025-05-05T00:00:00Z'));

    // Neue Datensätze bekommen die UUID von selbst, eindeutig und jetzt.
    const t0 = Date.now();
    const fresh = await pool.query(`INSERT INTO employees (name) VALUES ('Neu1'), ('Neu2') RETURNING uuid`);
    for (const r of fresh.rows) {
      expect(r.uuid).toMatch(v7);
      expect(Math.abs(msOf(r.uuid) - t0)).toBeLessThan(5000);
    }
    expect(fresh.rows[0].uuid).not.toBe(fresh.rows[1].uuid);
    for (const tbl of ['employees', 'products', 'categories', 'admin_users', 'transactions', 'stock_movements', 'purchases',
      'purchase_items', 'product_cost_log', 'payment_reminders']) {
      const col = await pool.query(`SELECT is_nullable FROM information_schema.columns WHERE table_name = $1 AND column_name = 'uuid'`, [tbl]);
      expect([tbl, col.rows[0]?.is_nullable]).toEqual([tbl, 'NO']);
    }
  });

  it('führt eine hybride Uhr je Knoten (Betriebsmodi 2e)', async () => {
    const schema = fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8');
    const node = await nodeId(pool);
    await pool.query(schema); // zweimal: Knoten-ID bleibt
    expect(await nodeId(pool)).toBe(node);
    expect((await pool.query('SELECT count(*)::int AS n FROM node_clock')).rows[0].n).toBe(1);

    // Normalfall: Wanduhr, Zähler 0, eigene Knoten-ID; danach streng steigend.
    const t0 = Date.now();
    const a = parseHlc(await hlcNow(pool));
    expect(a.node).toBe(node);
    expect(Math.abs(a.ms - t0)).toBeLessThan(5000);
    const many = await Promise.all(Array.from({ length: 20 }, () => hlcNow(pool)));
    expect(new Set(many).size).toBe(20);
    let prev = await hlcNow(pool);
    for (let i = 0; i < 5; i++) {
      const next = await hlcNow(pool);
      expect(compareHlc(prev, next)).toBe(-1);
      prev = next;
    }

    // Wanduhr springt zurück (Uhr steht in der Zukunft): Zeit bleibt, Zähler zählt.
    const future = t0 + 60_000;
    await pool.query('UPDATE node_clock SET wall_ms = $1, counter = 7', [future]);
    expect(parseHlc(await hlcNow(pool))).toMatchObject({ ms: future, counter: 8 });
    // Zählerüberlauf: logische Zeit rückt 1 ms vor.
    await pool.query('UPDATE node_clock SET counter = 65535');
    expect(parseHlc(await hlcNow(pool))).toMatchObject({ ms: future + 1, counter: 0 });

    // Empfang: Die eigene Uhr rückt hinter den fremden Zeitstempel.
    await pool.query('UPDATE node_clock SET wall_ms = 0, counter = 0');
    const other = '00000000-0000-4000-8000-000000000001';
    const remote = formatHlc({ ms: Date.now() + 120_000, counter: 3, node: other });
    const got = await hlcReceive(pool, remote);
    expect(parseHlc(got)).toMatchObject({ ms: parseHlc(remote).ms, counter: 4, node });
    expect(compareHlc(remote, got)).toBe(-1);
    expect(compareHlc(got, await hlcNow(pool))).toBe(-1);
    // Älterer fremder Stempel: eigene Zeit bleibt, Zähler zählt weiter.
    const old = formatHlc({ ms: 1000, counter: 9, node: other });
    expect(parseHlc(await hlcReceive(pool, old))).toMatchObject({ ms: parseHlc(remote).ms, counter: 6 });

    // Uhr des anderen Knotens geht mehr als 5 Minuten vor: abgelehnt, eigene Uhr unverändert.
    const before = (await pool.query('SELECT wall_ms, counter FROM node_clock')).rows[0];
    await expect(hlcReceive(pool, formatHlc({ ms: Date.now() + 6 * 60_000, counter: 0, node: other }))).rejects.toBeInstanceOf(ClockDriftError);
    expect((await pool.query('SELECT wall_ms, counter FROM node_clock')).rows[0]).toEqual(before);
    await expect(hlcReceive(pool, 'kaputt')).rejects.toMatchObject({ code: '22023' });
  });

  it('protokolliert jede Änderung mit HLC-Stempel (Betriebsmodi 2f)', async () => {
    const schema = fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8');
    await pool.query(schema); // zweimal: Trigger nur einmal
    const start = Number((await pool.query('SELECT COALESCE(MAX(seq), 0) AS s FROM change_log')).rows[0].s);
    const log = async () => (await pool.query('SELECT hlc, tbl, row_key, op, data FROM change_log WHERE seq > $1 ORDER BY seq', [start])).rows;
    const node = await nodeId(pool);

    const emp = (await pool.query(`INSERT INTO employees (name, balance_cents) VALUES ('Ida', 0) RETURNING id, uuid`)).rows[0];
    await pool.query('UPDATE employees SET balance_cents = 500, pin_failures = 2 WHERE id = $1', [emp.id]); // nur Zwischenspeicher/örtlich
    await pool.query(`UPDATE employees SET name = 'Ida B.' WHERE id = $1`, [emp.id]);
    await pool.query('UPDATE employees SET name = name WHERE id = $1', [emp.id]); // keine Änderung
    await pool.query('UPDATE employees SET deleted_at = NOW() WHERE id = $1', [emp.id]);
    await pool.query(`INSERT INTO cards (uid, employee_id) VALUES ('0AAA', $1)`, [emp.id]);
    await pool.query(`UPDATE cards SET uid = '0BBB' WHERE uid = '0AAA'`);
    await pool.query(`DELETE FROM cards WHERE uid = '0BBB'`);
    await pool.query(`INSERT INTO settings (key, value) VALUES ('probe', '"a"')`);

    const rows = await log();
    expect(rows.map((r) => [r.tbl, r.op, r.row_key])).toEqual([
      ['employees', 'I', emp.uuid],
      ['employees', 'U', emp.uuid],
      ['employees', 'U', emp.uuid],
      ['cards', 'I', '0AAA'],
      ['cards', 'D', '0AAA'],
      ['cards', 'I', '0BBB'],
      ['cards', 'D', '0BBB'],
      ['settings', 'I', 'probe'],
    ]);
    expect(rows[0].data).toMatchObject({ name: 'Ida', deleted_at: null });
    for (const k of ['id', 'uuid', 'updated_at', 'balance_cents', 'pin_failures']) expect(rows[0].data).not.toHaveProperty(k);
    expect(rows[1].data).toEqual({ name: 'Ida B.' });
    expect(Object.keys(rows[2].data)).toEqual(['deleted_at']);
    expect(rows[4].data).toBeNull();
    expect(rows[5].data).toMatchObject({ uid: '0BBB', employee_id: Number(emp.id) });
    expect(rows[7].data).toMatchObject({ key: 'probe', value: 'a' });
    // Eigene Stempel: dieser Knoten, streng steigend in der Reihenfolge der Einträge.
    for (let i = 0; i < rows.length; i++) {
      expect(parseHlc(rows[i].hlc).node).toBe(node);
      if (i > 0) expect(compareHlc(rows[i - 1].hlc, rows[i].hlc)).toBe(-1);
    }

    // Fremde Änderung übernehmen: Eintrag trägt den fremden Stempel, die eigene Uhr bleibt davon unberührt.
    const remote = formatHlc({ ms: Date.now() - 1000, counter: 5, node: '00000000-0000-4000-8000-000000000002' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('kiosk.hlc', $1, true)`, [remote]);
      await client.query(`UPDATE settings SET value = '"b"' WHERE key = 'probe'`);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    await pool.query(`UPDATE settings SET value = '"c"' WHERE key = 'probe'`); // nach der Transaktion wieder eigener Stempel
    const tail = (await log()).slice(-2);
    expect(tail[0]).toMatchObject({ hlc: remote, op: 'U', data: { value: 'b' } });
    expect(parseHlc(tail[1].hlc).node).toBe(node);

    // Buchung und Zählung: Guthaben und Bestand werden neu berechnet, das erzeugt aber keinen Eintrag am Kunden
    // bzw. Produkt, nur die Buchung und die Lagerbewegung selbst.
    const cust = (await pool.query(`INSERT INTO employees (name) VALUES ('Max') RETURNING id`)).rows[0];
    const prod = (await pool.query(`INSERT INTO products (name, price_cents) VALUES ('Mate', 150) RETURNING id`)).rows[0];
    const mark = Number((await pool.query('SELECT MAX(seq) AS s FROM change_log')).rows[0].s);
    const tx = (await pool.query(`INSERT INTO transactions (employee_id, product_id, amount_cents, client_id) VALUES ($1, $2, 150, 'cl-1') RETURNING uuid`, [cust.id, prod.id])).rows[0];
    expect(await refreshBalance(pool, cust.id)).toBe(-150);
    await countStock(pool, Number(prod.id), 3, 7, null, null);
    const later = (await pool.query('SELECT tbl, op, row_key, data FROM change_log WHERE seq > $1 ORDER BY seq', [mark])).rows;
    expect(later.map((r) => [r.tbl, r.op])).toEqual([['transactions', 'I'], ['stock_movements', 'I']]);
    expect(later[0]).toMatchObject({ row_key: tx.uuid, data: { client_id: 'cl-1', amount_cents: 150 } });
    expect(later[1].data).toMatchObject({ delta: 10, shelf_delta: 3, reason: 'count' });
  });

  it('bereitet das Änderungsprotokoll für den Versand auf, Verweise als uuid (Betriebsmodi 3a)', async () => {
    // Zuordnung vollständig: jede abgeglichene Tabelle hat den Trigger, und jeder Fremdschlüssel ist entweder
    // als Verweis übersetzt oder als örtlich ausgenommen. Schützt davor, eine neue Spalte zu vergessen.
    const trig = (await pool.query(`SELECT event_object_table AS t FROM information_schema.triggers WHERE trigger_name = 'kiosk_change_log' GROUP BY 1`)).rows.map((r) => r.t).sort();
    expect(trig).toEqual(Object.keys(REPLICATED_TABLES).sort());
    const fks = (await pool.query(`
      SELECT c.conrelid::regclass::text AS t, a.attname AS col, c.confrelid::regclass::text AS target
      FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND c.conrelid::regclass::text = ANY($1)`, [trig])).rows;
    for (const fk of fks) {
      if (fk.target === 'devices') expect(LOCAL_ONLY_COLUMNS[fk.t]).toContain(fk.col);
      else expect(REPLICATED_TABLES[fk.t].refs[fk.col]).toBe(fk.target);
    }
    expect(fks.length).toBe(Object.values(REPLICATED_TABLES).reduce((n, t) => n + Object.keys(t.refs).length, 0)
      + Object.values(LOCAL_ONLY_COLUMNS).reduce((n, c) => n + c.length, 0));

    const start = Number((await pool.query('SELECT COALESCE(MAX(seq), 0) AS s FROM change_log')).rows[0].s);
    const dev = (await pool.query(`INSERT INTO devices (name, api_key_hash, key_prefix) VALUES ('Probe-3a', repeat('3', 64), 'kio_3a') RETURNING id`)).rows[0].id;
    const cat = (await pool.query(`INSERT INTO categories (name) VALUES ('Getränke') RETURNING id, uuid`)).rows[0];
    const prod = (await pool.query(`INSERT INTO products (name, price_cents, category_id) VALUES ('Mate', 150, $1) RETURNING id, uuid`, [cat.id])).rows[0];
    const emp = (await pool.query(`INSERT INTO employees (name, registered_by_device) VALUES ('Ida', $1) RETURNING id, uuid`, [dev])).rows[0];
    await pool.query(`INSERT INTO cards (uid, employee_id, device_id) VALUES ('0CCC', $1, $2)`, [emp.id, dev]);
    const tx = (await pool.query(`INSERT INTO transactions (employee_id, product_id, amount_cents, device_id, client_id) VALUES ($1, $2, 150, $3, 'cl-3a') RETURNING id, uuid`, [emp.id, prod.id, dev])).rows[0];
    const st = (await pool.query(`INSERT INTO transactions (employee_id, amount_cents, reverses_id, source, client_id) VALUES ($1, -150, $2, 'storno', 'cl-3a-storno') RETURNING uuid`, [emp.id, tx.id])).rows[0];
    await pool.query('UPDATE products SET category_id = NULL WHERE id = $1', [prod.id]);
    await pool.query('UPDATE employees SET registered_by_device = NULL WHERE id = $1', [emp.id]); // nur örtlich: geht nicht mit

    const all = await exportChanges(pool, start);
    expect(all.changes.map((c) => [c.table, c.op, c.key])).toEqual([
      ['categories', 'I', cat.uuid],
      ['products', 'I', prod.uuid],
      ['employees', 'I', emp.uuid],
      ['cards', 'I', '0CCC'],
      ['transactions', 'I', tx.uuid],
      ['transactions', 'I', st.uuid],
      ['products', 'U', prod.uuid],
    ]);
    const [, p, e, c, t, s, pu] = all.changes;
    expect(p.data).toMatchObject({ name: 'Mate', category_id: cat.uuid });
    expect(e.data).not.toHaveProperty('registered_by_device');
    expect(c.data).toEqual(expect.objectContaining({ uid: '0CCC', employee_id: emp.uuid }));
    expect(c.data).not.toHaveProperty('device_id');
    expect(t.data).toMatchObject({ employee_id: emp.uuid, product_id: prod.uuid, admin_user_id: null, client_id: 'cl-3a' });
    expect(t.data).not.toHaveProperty('device_id');
    expect(s.data).toMatchObject({ reverses_id: tx.uuid, product_id: null });
    expect(pu.data).toEqual({ category_id: null });
    expect(all.lastSeq).toBe(Number((await pool.query('SELECT MAX(seq) AS s FROM change_log')).rows[0].s));
    for (const ch of all.changes) expect(ch.seq).toBeGreaterThan(start);

    // Seitenweise: lastSeq ist der Startpunkt der nächsten Seite; am Ende bleibt lastSeq stehen.
    const p1 = await exportChanges(pool, start, 3);
    expect(p1.changes.length).toBe(3);
    const p2 = await exportChanges(pool, p1.lastSeq, 100);
    expect([...p1.changes, ...p2.changes]).toEqual(all.changes);
    expect(await exportChanges(pool, all.lastSeq)).toEqual({ changes: [], lastSeq: all.lastSeq });
  });

  it('macht aus der alten Einzel-UID eine Karte', async () => {
    const schema = fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8');
    const oldSchema = schema.split('-- ===== Karten und Konto-PIN')[0];
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await pool.query(oldSchema);
    await pool.query(`INSERT INTO employees (uid, name, balance_cents) VALUES ('04A1B2C3', 'Alt', 700)`);
    await pool.query(schema);
    await pool.query(schema); // zweimal: muss idempotent sein
    const { rows } = await pool.query('SELECT c.uid, e.name, e.uid AS old_uid FROM cards c JOIN employees e ON e.id = c.employee_id');
    expect(rows).toEqual([{ uid: '04A1B2C3', name: 'Alt', old_uid: null }]);
  });
});
