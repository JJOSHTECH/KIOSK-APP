// Eingebetteter Server für den Betriebsmodus Standalone (Betriebsmodi-Konzept Abschnitt 3): Kiosk-Backend mit
// eingebetteter PostgreSQL (PGlite) in nodejs-mobile, nur unter 127.0.0.1 erreichbar.
// Aufruf durch die App (com.kiosk.server.LocalServer): node start.mjs <Datenverzeichnis>
// Umgebung von der App: ADMIN_TOKEN (Einrichtung des ersten Admins), KIOSK_LOCAL_DEVICE_KEY (Schlüssel der App).
// Grundlage: experimente/weg-b-probelauf/nodejs-project/start.mjs (dort die Messungen und Hintergründe).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const hier = path.dirname(fileURLToPath(import.meta.url));
const daten = process.argv[2] || path.join(hier, '..', 'kiosk-daten');
fs.mkdirSync(daten, { recursive: true });
// Protokoll in eine Datei (die App zeigt es bei Fehlern), höchstens 1 MB, dann neu
const logDatei = path.join(daten, 'server.log');
try { if (fs.statSync(logDatei).size > 1_000_000) fs.renameSync(logDatei, logDatei + '.alt'); } catch {}
const protokoll = fs.createWriteStream(logDatei, { flags: 'a' });
for (const k of ['log', 'warn', 'error']) {
  const o = console[k];
  console[k] = (...a) => { protokoll.write(`${new Date().toISOString()} ${k} ${a.join(' ')}\n`); o(...a); };
}
process.on('uncaughtException', (e) => { console.error('Absturz:', e.stack || e); });
process.on('unhandledRejection', (e) => { console.error('Unbehandelt:', e?.stack || e); });

// Node 18 (nodejs-mobile) kennt CustomEvent noch nicht global, pglite-socket braucht es.
if (typeof globalThis.CustomEvent === 'undefined') {
  globalThis.CustomEvent = class CustomEvent extends Event {
    constructor(type, init) { super(type, init); this.detail = init?.detail ?? null; }
  };
}
// nodejs-mobile 18.20.4 (x86_64-Build, Emulator): Buffer#toString wirft bei jeder Kodierung außer reinem ASCII.
// Dann die Umwandlungen ersetzen; auf einem gesunden Node bleibt alles, wie es ist.
const bufferKaputt = (() => {
  try {
    const b = Buffer.from('Grüße');
    return b.toString() !== 'Grüße' || b.toString('hex') !== '4772c3bcc39f65' || b.toString('base64') !== 'R3LDvMOfZQ==';
  } catch { return true; }
})();
if (bufferKaputt) {
  const P = Buffer.prototype;
  const utf8 = new TextDecoder('utf-8');
  const stuecke = (buf, s, e, f) => { let r = ''; for (let i = s; i < e; i += 8192) r += f(buf.subarray(i, Math.min(e, i + 8192))); return r; };
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const base64 = (b, s = 0, e = b.length) => {
    let r = '';
    for (let i = s; i < e; i += 3) {
      const n = (b[i] << 16) | ((i + 1 < e ? b[i + 1] : 0) << 8) | (i + 2 < e ? b[i + 2] : 0);
      r += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < e ? B64[(n >> 6) & 63] : '=') + (i + 2 < e ? B64[n & 63] : '=');
    }
    return r;
  };
  const slices = {
    utf8: (b, s, e) => utf8.decode(b.subarray(s, e)),
    latin1: (b, s, e) => stuecke(b, s, e, (t) => String.fromCharCode.apply(null, t)),
    ascii: (b, s, e) => stuecke(b, s, e, (t) => String.fromCharCode.apply(null, Array.from(t, (x) => x & 0x7f))),
    hex: (b, s, e) => stuecke(b, s, e, (t) => Array.from(t, (x) => (x < 16 ? '0' : '') + x.toString(16)).join('')),
    ucs2: (b, s, e) => { let r = ''; for (let i = s; i + 1 < e; i += 2) r += String.fromCharCode(b[i] | (b[i + 1] << 8)); return r; },
    base64,
    base64url: (b, s, e) => base64(b, s, e).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  };
  const namen = { 'utf-8': 'utf8', binary: 'latin1', 'ucs-2': 'ucs2', utf16le: 'ucs2', 'utf-16le': 'ucs2' };
  for (const k of Object.keys(slices)) P[k + 'Slice'] = function (s = 0, e = this.length) { return slices[k](this, s, e); };
  P.toString = function (encoding, start, end) {
    const k = encoding === undefined ? 'utf8' : (namen[String(encoding).toLowerCase()] ?? String(encoding).toLowerCase());
    if (!slices[k]) throw new TypeError(`Unknown encoding: ${encoding}`);
    const s = Math.max(0, Math.min(this.length, start === undefined ? 0 : start | 0));
    const e = Math.max(s, Math.min(this.length, end === undefined ? this.length : end | 0));
    return slices[k](this, s, e);
  };
  P.toLocaleString = P.toString;
  // StringDecoder nicht anfassen: ohne ICU baut TextDecoder auf ihm auf (Ersatz gäbe eine Endlosschleife).
}
console.log('Server startet: Node', process.version, process.arch, 'Daten', daten, bufferKaputt ? '(Buffer ersetzt)' : '');

const { PGlite } = await import('@electric-sql/pglite');
const { PGLiteSocketServer } = await import('@electric-sql/pglite-socket');
// initdb scheitert in der Android-Sandbox (fsync auf ein Verzeichnis). Deshalb liegt eine beim Bau angelegte leere
// Datenbank bei, die beim ersten Start nur kopiert wird.
const pgdata = path.join(daten, 'pgdata');
if (!fs.existsSync(path.join(pgdata, 'PG_VERSION'))) {
  fs.rmSync(pgdata, { recursive: true, force: true });
  fs.cpSync(path.join(hier, 'pgdata-vorlage'), pgdata, { recursive: true });
  console.log('Datenbank aus Vorlage angelegt');
}
// Wiederherstellen: Die App hat die Sicherung entschlüsselt als wiederherstellen.tar.gz abgelegt (Einrichtung).
// Bisherige Datenbank bleibt als pgdata.vorher, bis die nächste Wiederherstellung sie ersetzt.
const rueck = path.join(daten, 'wiederherstellen.tar.gz');
const rueckFehler = path.join(daten, 'wiederherstellen.fehler');
let db;
if (fs.existsSync(rueck)) {
  const vorher = path.join(daten, 'pgdata.vorher');
  fs.rmSync(vorher, { recursive: true, force: true });
  fs.rmSync(rueckFehler, { force: true });
  fs.renameSync(pgdata, vorher);
  try {
    db = await PGlite.create({ dataDir: pgdata, loadDataDir: new Blob([fs.readFileSync(rueck)]) });
    await db.query('SELECT 1');
    console.log('Datenbank aus Sicherung wiederhergestellt');
  } catch (e) {
    console.error('Wiederherstellen fehlgeschlagen:', e?.stack || e);
    fs.writeFileSync(rueckFehler, String(e?.message || e));
    try { await db?.close(); } catch {}
    fs.rmSync(pgdata, { recursive: true, force: true });
    fs.renameSync(vorher, pgdata);
    db = await PGlite.create(pgdata);
  }
  fs.rmSync(rueck, { force: true });
} else {
  db = await PGlite.create(pgdata);
}
// Für die Sicherung (backend/src/sicherung.ts): Datenverzeichnis als tar.gz
globalThis.kioskDumpDataDir = async () => Buffer.from(await (await db.dumpDataDir('gzip')).arrayBuffer());
process.env.KIOSK_DATA_DIR = daten;
const DB_PORT = 55432;
const sockel = new PGLiteSocketServer({ db, port: DB_PORT, host: '127.0.0.1', maxConnections: 20 });
await sockel.start();
// Sauber beenden, damit PGlite seine Dateien schreibt
const ende = async () => { try { await sockel.stop(); await db.close(); } catch {} process.exit(0); };
process.on('SIGTERM', ende);
process.on('SIGINT', ende);

process.env.DATABASE_URL = `postgres://postgres:postgres@127.0.0.1:${DB_PORT}/postgres`;
process.env.PORT = process.env.PORT || '3000';
process.env.KIOSK_LISTEN_HOST = '127.0.0.1'; // nie im Netz erreichbar
// PGlite ist eine einzige Sitzung, mehrere Verbindungen vermischen ihre Transaktionen.
process.env.DATABASE_POOL_MAX = '1';
process.env.PUBLIC_URL = process.env.PUBLIC_URL || `http://127.0.0.1:${process.env.PORT}`;
process.env.STATIC_DIR = path.join(hier, 'public');
process.env.APP_RELEASES_URL = 'aus';
// Kein Imager-Container: Bilder unverändert übernehmen (die Verwaltung verkleinert sie vorher)
process.env.KIOSK_IMAGER = 'einfach';
if (!process.env.ADMIN_TOKEN) { console.error('ADMIN_TOKEN fehlt'); process.exit(1); }
await import('./dist/index.js');
