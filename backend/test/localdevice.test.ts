// Standalone: das Tablet legt sich beim Start des eingebetteten Servers selbst als Gerät an.
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { ensureLocalDevice } from '../src/localdevice.js';
import { MemoryMailer } from '../src/mail.js';

const url = process.env.TEST_DATABASE_URL;
const DB = 'kiosk_test_localdevice';
let pool: pg.Pool;

describe.skipIf(!url)('Gerät „Dieses Tablet“ (Standalone)', () => {
  beforeAll(async () => {
    const root = new pg.Client({ connectionString: url });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await root.query(`CREATE DATABASE ${DB}`);
    await root.end();
    const u = new URL(url!); u.pathname = '/' + DB;
    pool = new pg.Pool({ connectionString: u.toString() });
    await pool.query(fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8'));
  });
  afterAll(async () => {
    await pool.end();
    const root = new pg.Client({ connectionString: url });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await root.end();
  });

  it('legt das Gerät einmal an, aktiviert es wieder und der Schlüssel gilt für den Abgleich', async () => {
    const key = 'lokal-' + 'x'.repeat(40);
    const id = await ensureLocalDevice(pool, key);
    expect(await ensureLocalDevice(pool, key)).toBe(id);
    expect(Number((await pool.query('SELECT COUNT(*) AS n FROM devices')).rows[0].n)).toBe(1);
    await pool.query('UPDATE devices SET is_active = FALSE WHERE id = $1', [id]);
    expect(await ensureLocalDevice(pool, key)).toBe(id);
    const app = createApp({ pool, adminToken: 'test-admin-token-0123456789abcdef', mailer: new MemoryMailer(), publicUrl: 'http://127.0.0.1:3000', imager: null, appReleasesUrl: null });
    const ping = await request(app).get('/api/device/ping').set('Authorization', `Bearer ${key}`);
    expect(ping.status).toBe(200);
    expect(ping.body.name).toBe('Dieses Tablet');
    await expect(ensureLocalDevice(pool, 'kurz')).rejects.toThrow();
  });
});
