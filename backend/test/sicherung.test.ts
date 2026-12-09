// Sicherung im Standalone-Betrieb (Betriebsmodi-Konzept 3.5): Verschlüsselung, Ziele, Aufräumen, Fälligkeit, Verwaltung.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { MemoryMailer } from '../src/mail.js';
import { Backup, decrypt, encrypt, KEEP_DAYS, signS3 } from '../src/sicherung.js';

describe('Sicherungsdatei', () => {
  it('verschlüsselt und entschlüsselt; falsches Passwort und fremde Dateien werden erkannt', () => {
    const data = Buffer.from('Grüße aus dem Kiosk '.repeat(100));
    const f = encrypt(data, 'geheim123', 1000);
    expect(f.subarray(0, 8).toString()).toBe('KIOSKBAK');
    expect(f.includes(Buffer.from('Kiosk '))).toBe(false);
    expect(decrypt(f, 'geheim123').equals(data)).toBe(true);
    expect(() => decrypt(f, 'falsch123')).toThrow('Falsches Passwort');
    const kaputt = Buffer.from(f); kaputt[60] ^= 1;
    expect(() => decrypt(kaputt, 'geheim123')).toThrow('Falsches Passwort');
    expect(() => decrypt(Buffer.from('irgendwas, keine Sicherung, aber lang genug für den Kopf'), 'x')).toThrow('Keine Kiosk-Sicherung');
  });

  it('S3-Signatur V4 wie botocore (gegengerechnet mit S3SigV4Auth, gleicher Zeitpunkt)', () => {
    const h = signS3({
      method: 'PUT', url: new URL('http://garage.example:3900/kiosk/tablet/a/kiosk-2026-12-06.kbak'), region: 'garage',
      accessKey: 'GKabc', secretKey: 'geheim/x+y', body: Buffer.from('inhalt'), now: new Date('2026-12-06T07:07:27Z'),
    });
    expect(h['x-amz-date']).toBe('20261206T070727Z');
    expect(h.Authorization).toBe('AWS4-HMAC-SHA256 Credential=GKabc/20261206/garage/s3/aws4_request, ' +
      'SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=ee8196e1982d7644de8cd24633ba77089f03ff9aa3824b25408f689013ca228b');
  });
});

const url = process.env.TEST_DATABASE_URL;
const DB = 'kiosk_test_sicherung';
let pool: pg.Pool;

describe.skipIf(!url)('Sicherung am Tablet', () => {
  let dir: string;
  let dav: http.Server;
  let davUrl: string;
  const davFiles = new Map<string, Buffer>();
  const davAuth: string[] = [];

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: url });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await root.query(`CREATE DATABASE ${DB}`);
    await root.end();
    const u = new URL(url!); u.pathname = '/' + DB;
    pool = new pg.Pool({ connectionString: u.toString(), max: 1 });
    await pool.query(fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8'));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sicherung-'));
    // Kleiner WebDAV-Ersatz: PUT legt ab, DELETE entfernt
    dav = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        davAuth.push(req.headers.authorization ?? '');
        const name = decodeURIComponent(req.url!.split('/').pop()!);
        if (req.method === 'PUT') { davFiles.set(name, Buffer.concat(chunks)); res.statusCode = 201; }
        else if (req.method === 'DELETE') { res.statusCode = davFiles.delete(name) ? 204 : 404; }
        else res.statusCode = 405;
        res.end();
      });
    });
    await new Promise<void>((r) => dav.listen(0, '127.0.0.1', r));
    davUrl = `http://127.0.0.1:${(dav.address() as { port: number }).port}/remote.php/dav/files/kiosk/Sicherung`;
  });
  afterAll(async () => {
    dav?.close();
    await pool.end();
    const root = new pg.Client({ connectionString: url });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await root.end();
  });

  it('sichert verschlüsselt in Ordner und WebDAV, je Tag eine Datei, räumt nach 30 Tagen auf', async () => {
    let now = new Date('2026-12-06T10:00:00');
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'daten-'));
    const ordner = path.join(dir, 'karte');
    const b = new Backup({ pool, dataDir: data, iterations: 1000, dump: async () => Buffer.from('DATENBANK ' + now.toISOString()), now: () => now });
    expect(await b.due()).toBe(false); // nichts eingerichtet
    expect((await b.run()).fehler).toBe('Kein Sicherungspasswort gesetzt');

    b.setConfig({ passwort: 'sicher-123', ziele: [{ type: 'ordner', pfad: ordner }, { type: 'webdav', url: davUrl, benutzer: 'kiosk', passwort: 'pw' }] });
    expect(await b.due()).toBe(true); // neue Einstellungen: Fehler von eben gilt nicht mehr
    now = new Date('2026-12-06T10:11:00');
    expect(await b.due()).toBe(true);
    const st = await b.run();
    expect(st.fehler).toBeNull();
    expect(st.letzteSicherung).toBe(now.toISOString());
    const f = fs.readFileSync(path.join(ordner, 'kiosk-2026-12-06.kbak'));
    expect(decrypt(f, 'sicher-123').toString()).toBe('DATENBANK ' + now.toISOString());
    expect(decrypt(davFiles.get('kiosk-2026-12-06.kbak')!, 'sicher-123').toString()).toBe('DATENBANK ' + now.toISOString());
    expect(davAuth.at(-1)).toBe('Basic ' + Buffer.from('kiosk:pw').toString('base64'));
    expect(fs.readdirSync(ordner).filter((n) => n.startsWith('.'))).toEqual([]); // keine halben Dateien

    // Ohne Änderung nicht fällig, nach einer Änderung (und 2 min Pause) schon
    now = new Date('2026-12-06T10:20:00');
    expect(await b.due()).toBe(false);
    await pool.query(`INSERT INTO categories (name) VALUES ('Getränke')`);
    expect(await b.due()).toBe(true);
    await b.run();
    expect(await b.due()).toBe(false);
    // Höchstens alle 2 Minuten
    await pool.query(`INSERT INTO categories (name) VALUES ('Snacks')`);
    now = new Date('2026-12-06T10:21:00');
    expect(await b.due()).toBe(false);
    now = new Date('2026-12-06T10:22:00');
    expect(await b.due()).toBe(true);
    await b.run();

    // Täglich auch ohne Änderung; nach KEEP_DAYS weg
    for (let d = 1; d <= KEEP_DAYS + 2; d++) {
      now = new Date(2026, 11, 6 + d, 11, 0);
      expect(await b.due()).toBe(true);
      expect((await b.run()).fehler).toBeNull();
    }
    const tage = fs.readdirSync(ordner).sort();
    expect(tage.length).toBe(KEEP_DAYS + 1);
    expect(tage[0]).toBe('kiosk-2026-12-08.kbak');
    expect([...davFiles.keys()].sort()).toEqual(tage);
  });

  it('meldet Fehler eines Ziels, sichert die anderen trotzdem', async () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'daten-'));
    const ordner = path.join(dir, 'zweit');
    const b = new Backup({ pool, dataDir: data, iterations: 1000, dump: async () => Buffer.from('x') });
    b.setConfig({ passwort: 'sicher-123', ziele: [{ type: 'webdav', url: 'http://127.0.0.1:1/nix', benutzer: '', passwort: '' }, { type: 'ordner', pfad: ordner }] });
    const st = await b.run();
    expect(st.fehler).toMatch(/^WebDAV 127\.0\.0\.1:1: /);
    expect(st.letzteSicherung).toBeNull();
    expect(fs.readdirSync(ordner).length).toBe(1);
  });

  it('Verwaltung: einrichten ohne Geheimnisse zurückzugeben, jetzt sichern, Datei herunterladen', async () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'daten-'));
    const ordner = path.join(dir, 'admin');
    const backup = new Backup({ pool, dataDir: data, iterations: 1000, dump: async () => Buffer.from('DB'), folders: ['/sdcard/x'] });
    const app = createApp({ pool, adminToken: 't'.repeat(32), mailer: new MemoryMailer(), loginLimit: 1000, apiLimit: 100000, backup });
    const agent = request.agent(app);
    const h = { 'X-Kiosk': '1' };
    await agent.post('/api/admin/auth/setup').set(h).send({ setupToken: 't'.repeat(32), username: 'admin', password: 'admin-passwort-1', displayName: 'Admin', email: 'a@example.org' }).expect(201);

    let r = await agent.get('/api/admin/sicherung').expect(200);
    expect(r.body).toMatchObject({ passwortGesetzt: false, ziele: [], warnung: true, ordnerVorschlaege: ['/sdcard/x'] });
    await agent.put('/api/admin/sicherung').set(h).send({ passwort: 'kurz', ziele: [] }).expect(400);
    await agent.get('/api/admin/sicherung/datei').expect(409);
    r = await agent.put('/api/admin/sicherung').set(h).send({
      passwort: 'sicher-123',
      ziele: [{ type: 'ordner', pfad: ordner }, { type: 's3', endpoint: 'https://s3.example', bucket: 'b', accessKey: 'AK', secretKey: 'SK' }],
    }).expect(200);
    expect(r.body.passwortGesetzt).toBe(true);
    expect(r.body.ziele[1]).toMatchObject({ type: 's3', secretKey: '', geheimGesetzt: true, region: 'garage' });
    expect(JSON.stringify(r.body)).not.toContain('sicher-123');
    // Speichern ohne Geheimnis behält es
    await agent.put('/api/admin/sicherung').set(h).send({ ziele: r.body.ziele.map((z: Record<string, unknown>) => ({ ...z, geheimGesetzt: undefined })) }).expect(200);
    expect(backup.config()).toMatchObject({ passwort: 'sicher-123', ziele: [{ pfad: ordner }, { secretKey: 'SK' }] });

    // Nur Ordner: jetzt sichern
    await agent.put('/api/admin/sicherung').set(h).send({ ziele: [{ type: 'ordner', pfad: ordner }] }).expect(200);
    r = await agent.post('/api/admin/sicherung/jetzt').set(h).expect(200);
    expect(r.body.status.fehler).toBeNull();
    expect(r.body.warnung).toBe(false);
    const d = await agent.get('/api/admin/sicherung/datei').buffer(true).parse((res, cb) => {
      const c: Buffer[] = []; res.on('data', (x: Buffer) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c)));
    }).expect(200);
    expect(d.headers['content-disposition']).toMatch(/kiosk-\d{4}-\d{2}-\d{2}\.kbak/);
    expect(decrypt(d.body as Buffer, 'sicher-123').toString()).toBe('DB');
  });

  it('ohne Sicherung (Hauptserver) gibt es den Endpunkt nicht', async () => {
    const app = createApp({ pool, adminToken: 't'.repeat(32), mailer: new MemoryMailer(), loginLimit: 1000, apiLimit: 100000 });
    const agent = request.agent(app);
    await agent.post('/api/admin/auth/login').set({ 'X-Kiosk': '1' }).send({ username: 'admin', password: 'admin-passwort-1' }).expect(200);
    await agent.get('/api/admin/sicherung').expect(404);
  });
});
