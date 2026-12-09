import 'dotenv/config';
import { ensureLocalDevice } from './localdevice.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { mailerFromEnv } from './mail.js';
import { startReminderScheduler } from './reminders.js';
import { startLowStockScheduler } from './inventory.js';
import { httpImager, simpleImager } from './images.js';
import { startUpstreamSync } from './upstream.js';
import { leaderPool } from './db.js';
import { Backup } from './sicherung.js';

const here = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 3000);
const DATABASE_URL = process.env.DATABASE_URL;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;

if (!DATABASE_URL) {
  console.error('DATABASE_URL fehlt');
  process.exit(1);
}
if (!ADMIN_TOKEN || ADMIN_TOKEN.length < 24) {
  console.error('ADMIN_TOKEN fehlt oder ist kürzer als 24 Zeichen');
  process.exit(1);
}

// PGlite am Tablet (Weg B) ist eine einzige Sitzung: Mehrere Verbindungen darauf vermischen ihre Transaktionen.
// Dort darum DATABASE_POOL_MAX=1, am Server bleibt es bei 10.
const POOL_MAX = Math.max(1, Number(process.env.DATABASE_POOL_MAX) || 10);
// leaderPool: hinter einem Lastverteiler über einen Postgres-Cluster nur mit dem Leader arbeiten (siehe db.ts).
// Versuche bis ein Leader erreichbar ist: Standard 10 × 500 ms; bei einem Cluster mit langem Failover (Patroni-TTL 30 s) höher.
const envInt = (v: string | undefined, d: number) => (v && Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : d);
const pool = leaderPool({ connectionString: DATABASE_URL, max: POOL_MAX,
  leaderAttempts: envInt(process.env.DATABASE_LEADER_ATTEMPTS, 10), leaderPauseMs: envInt(process.env.DATABASE_LEADER_PAUSE_MS, 500) });

async function migrate() {
  const schema = fs.readFileSync(path.join(here, '..', 'database', 'schema.sql'), 'utf8');
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query(schema);
      return;
    } catch (err) {
      if (attempt >= 30) throw err;
      console.log(`Datenbank noch nicht bereit (${(err as Error).message}), neuer Versuch ...`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

await migrate();
// Standalone: das Tablet selbst als Gerät (Schlüssel kommt von der App)
if (process.env.KIOSK_LOCAL_DEVICE_KEY) await ensureLocalDevice(pool, process.env.KIOSK_LOCAL_DEVICE_KEY);
const mailer = mailerFromEnv(process.env);
const publicUrl = process.env.PUBLIC_URL || `http://localhost:${PORT}`;
if (!process.env.SMTP_HOST) console.warn('SMTP_HOST fehlt: Anmeldelinks und Zahlungsaufforderungen werden nicht verschickt');
startReminderScheduler(pool, mailer, publicUrl);
// Meldung bei niedrigem Bestand: alle 5 Minuten (Verkäufe vom Tablet kommen erst beim Abgleich)
startLowStockScheduler(pool, mailer, publicUrl);
// Standalone am Tablet: start.mjs reicht das Abziehen der eingebetteten Datenbank herein, dann sichert der Server selbst
const dump = (globalThis as { kioskDumpDataDir?: () => Promise<Buffer> }).kioskDumpDataDir;
const backup = dump && process.env.KIOSK_DATA_DIR
  ? new Backup({ pool, dataDir: process.env.KIOSK_DATA_DIR, dump, folders: (process.env.KIOSK_BACKUP_DIRS || '').split('|').filter(Boolean) })
  : null;
backup?.start();
const app = createApp({
  pool,
  mailer,
  publicUrl,
  imager: process.env.IMAGER_URL ? httpImager(process.env.IMAGER_URL) : process.env.KIOSK_IMAGER === 'einfach' ? simpleImager() : null,
  adminToken: ADMIN_TOKEN,
  corsOrigin: process.env.CORS_ORIGIN || undefined,
  staticDir: process.env.STATIC_DIR || path.join(here, '..', 'public'),
  logRequests: process.env.NODE_ENV === 'production',
  activeActive: process.env.KIOSK_ACTIVE_ACTIVE === '1',
  // Download-Knopf: leer = GitHub-Releases (Standard), "aus" = kein Knopf
  appReleasesUrl: process.env.APP_RELEASES_URL === 'aus' ? null : process.env.APP_RELEASES_URL || undefined,
  backup,
  mailFrom: process.env.SMTP_HOST ? process.env.MAIL_FROM || process.env.SMTP_USER || null : null,
});
// Tablet (Weg B, Active-Active): mit dem Hauptserver abgleichen (Betriebsmodi 4a). Am Hauptserver nicht gesetzt.
if (process.env.KIOSK_UPSTREAM_URL) {
  if (!process.env.KIOSK_UPSTREAM_KEY) {
    console.error('KIOSK_UPSTREAM_KEY fehlt (Geräteschlüssel für den Abgleich mit KIOSK_UPSTREAM_URL)');
    process.exit(1);
  }
  startUpstreamSync(pool, { url: process.env.KIOSK_UPSTREAM_URL, deviceKey: process.env.KIOSK_UPSTREAM_KEY }, Number(process.env.KIOSK_UPSTREAM_INTERVAL_MS || 30_000));
}
// KIOSK_LISTEN_HOST: nur an diese Adresse binden (Standalone am Tablet: 127.0.0.1); ohne = alle Adressen wie bisher
const HOST = process.env.KIOSK_LISTEN_HOST || undefined;
if (HOST) app.listen(PORT, HOST, () => console.log(`Kiosk-Backend lauscht auf ${HOST}:${PORT}`));
else app.listen(PORT, () => console.log(`Kiosk-Backend lauscht auf Port ${PORT}`));
