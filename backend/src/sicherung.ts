// Sicherung im Betriebsmodus Standalone (Betriebsmodi-Konzept 3.5): Am Tablet gibt es nur eine Kopie der Daten.
// Der eingebettete Server sichert darum selbst, verschlüsselt, in einen Ordner, nach WebDAV/Nextcloud und/oder S3:
// nach Änderungen (höchstens alle 2 Minuten) und mindestens täglich. Je Tag eine Datei, 30 Tage werden behalten.
//
// Dateiformat (.kbak), auch von der App beim Wiederherstellen gelesen (com.kiosk.server.Restore):
//   "KIOSKBAK" | Version 1 (1 Byte) | PBKDF2-Runden (uint32 BE) | Salz (16) | IV (12) | AES-256-GCM(Daten) | Tag (16)
//   Schlüssel = PBKDF2-HMAC-SHA256(Sicherungspasswort, Salz, Runden, 32 Byte). Daten = PGlite-Datenverzeichnis (tar.gz).
// Nur aktiv, wenn start.mjs die Funktion zum Abziehen der Datenbank hereinreicht (am Hauptserver nie).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';

export const MAGIC = Buffer.from('KIOSKBAK');
const ITERATIONS = 200_000;
export const KEEP_DAYS = 30;
const MIN_PAUSE_MS = 2 * 60_000;
const RETRY_MS = 10 * 60_000;
const DAILY_MS = 24 * 3600_000;
export const WARN_DAYS = 7;

// ===== Verschlüsselung =====

export function encrypt(data: Buffer, password: string, iterations = ITERATIONS): Buffer {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(data), c.final()]);
  const head = Buffer.alloc(MAGIC.length + 5);
  MAGIC.copy(head);
  head[MAGIC.length] = 1;
  head.writeUInt32BE(iterations, MAGIC.length + 1);
  return Buffer.concat([head, salt, iv, body, c.getAuthTag()]);
}

export function decrypt(file: Buffer, password: string): Buffer {
  const h = MAGIC.length;
  if (file.length < h + 5 + 16 + 12 + 16 || !file.subarray(0, h).equals(MAGIC) || file[h] !== 1) {
    throw new Error('Keine Kiosk-Sicherung');
  }
  const iterations = file.readUInt32BE(h + 1);
  const salt = file.subarray(h + 5, h + 21);
  const iv = file.subarray(h + 21, h + 33);
  const tag = file.subarray(file.length - 16);
  const key = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  try {
    return Buffer.concat([d.update(file.subarray(h + 33, file.length - 16)), d.final()]);
  } catch {
    throw new Error('Falsches Passwort oder beschädigte Datei');
  }
}

// ===== Ziele =====

const Ordner = z.object({ type: z.literal('ordner'), pfad: z.string().trim().min(1).max(500) });
const WebDav = z.object({
  type: z.literal('webdav'),
  url: z.string().trim().url().max(500),
  benutzer: z.string().max(200).default(''),
  passwort: z.string().max(500).default(''),
});
const S3 = z.object({
  type: z.literal('s3'),
  endpoint: z.string().trim().url().max(500),
  region: z.string().trim().max(100).default('garage'),
  bucket: z.string().trim().min(1).max(200),
  prefix: z.string().trim().max(200).default(''),
  accessKey: z.string().trim().min(1).max(200),
  secretKey: z.string().max(500).default(''),
});
export const TargetSchema = z.discriminatedUnion('type', [Ordner, WebDav, S3]);
export type Target = z.infer<typeof TargetSchema>;

export interface BackupConfig {
  passwort: string | null;
  ziele: Target[];
}

/** Schreibt/löscht eine Datei am Ziel. Ordner: erst unter anderem Namen, dann umbenennen (nie halbe Dateien). */
export async function put(t: Target, name: string, data: Buffer): Promise<void> {
  if (t.type === 'ordner') {
    fs.mkdirSync(t.pfad, { recursive: true });
    const tmp = path.join(t.pfad, `.${name}.tmp`);
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, path.join(t.pfad, name));
    return;
  }
  const res = await request(t, 'PUT', name, data);
  if (!res.ok) throw new Error(`${res.status} ${await res.text().then((x) => x.slice(0, 200)).catch(() => '')}`.trim());
}

export async function remove(t: Target, name: string): Promise<void> {
  if (t.type === 'ordner') {
    fs.rmSync(path.join(t.pfad, name), { force: true });
    return;
  }
  const res = await request(t, 'DELETE', name);
  if (!res.ok && res.status !== 404) throw new Error(`Löschen ${res.status}`);
}

function request(t: Exclude<Target, { type: 'ordner' }>, method: string, name: string, body?: Buffer) {
  const signal = AbortSignal.timeout(120_000);
  if (t.type === 'webdav') {
    const url = t.url.replace(/\/*$/, '/') + encodeURIComponent(name);
    const headers: Record<string, string> = {};
    if (t.benutzer) headers.Authorization = 'Basic ' + Buffer.from(`${t.benutzer}:${t.passwort}`).toString('base64');
    return fetch(url, { method, headers, body, signal });
  }
  const key = [t.prefix.replace(/^\/+|\/+$/g, ''), name].filter(Boolean).join('/');
  const url = new URL(`${t.endpoint.replace(/\/+$/, '')}/${encodeURIComponent(t.bucket)}/${key.split('/').map(encodeURIComponent).join('/')}`);
  const headers = signS3({ method, url, region: t.region || 'garage', accessKey: t.accessKey, secretKey: t.secretKey, body: body ?? Buffer.alloc(0) });
  return fetch(url, { method, headers, body, signal });
}

const sha256 = (d: Buffer | string) => crypto.createHash('sha256').update(d).digest('hex');
const hmac = (k: Buffer | string, d: string) => crypto.createHmac('sha256', k).update(d).digest();

/** AWS Signatur V4 (Pfad-Stil, wie Garage/MinIO es erwarten). */
export function signS3(o: { method: string; url: URL; region: string; accessKey: string; secretKey: string; body: Buffer; now?: Date }) {
  const amzDate = (o.now ?? new Date()).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const payload = sha256(o.body);
  const headers: Record<string, string> = { host: o.url.host, 'x-amz-content-sha256': payload, 'x-amz-date': amzDate };
  const names = Object.keys(headers).sort();
  const query = [...o.url.searchParams].map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).sort().join('&');
  // Kopfzeilen je mit \n abgeschlossen, dadurch steht danach die vom Format verlangte Leerzeile
  const canonicalRequest = [o.method, o.url.pathname, query, names.map((n) => `${n}:${headers[n]}\n`).join(''), names.join(';'), payload].join('\n');
  const scope = `${day}/${o.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac('AWS4' + o.secretKey, day), o.region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(toSign).digest('hex');
  const { host: _host, ...rest } = headers;
  return { ...rest, Authorization: `AWS4-HMAC-SHA256 Credential=${o.accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
}

// ===== Zustand =====

export interface BackupStatus {
  letzteSicherung: string | null; // letzter vollständiger Erfolg (alle Ziele)
  letzterVersuch: string | null;
  fehler: string | null;
  seq: number | null; // Stand des Änderungsprotokolls bei der letzten erfolgreichen Sicherung
  groesse: number | null;
  /** Je Ziel (Schlüssel aus targetKey) die geschriebenen Dateien, zum Aufräumen nach KEEP_DAYS. */
  dateien: Record<string, string[]>;
}

const targetKey = (t: Target) => (t.type === 'ordner' ? `ordner:${t.pfad}` : t.type === 'webdav' ? `webdav:${t.url}` : `s3:${t.endpoint}/${t.bucket}/${t.prefix}`);
// Örtliches Datum JJJJ-MM-TT. Nicht toLocaleDateString: nodejs-mobile hat kein ICU und liefert dann „Sun Dec 06 2026“.
export const localDay = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fileName = (d: Date) => `kiosk-${localDay(d)}.kbak`; // ein Name je Tag
const fileDay = (n: string) => /^kiosk-(\d{4}-\d{2}-\d{2})\.kbak$/.exec(n)?.[1] ?? null;

export interface BackupOptions {
  pool: Pool;
  dataDir: string;
  /** Datenbank abziehen (start.mjs: PGlite dumpDataDir, tar.gz). */
  dump: () => Promise<Buffer>;
  /** Ordner, die die App vorschlägt (Speicherkarte, Tablet-Speicher). */
  folders?: string[];
  now?: () => Date;
  /** PBKDF2-Runden (Tests setzen weniger). */
  iterations?: number;
}

export class Backup {
  private running: Promise<BackupStatus> | null = null;
  constructor(private o: BackupOptions) {}

  private file(n: string) { return path.join(this.o.dataDir, n); }
  private read<T>(n: string, d: T): T {
    try { return { ...d, ...JSON.parse(fs.readFileSync(this.file(n), 'utf8')) }; } catch { return d; }
  }
  private write(n: string, v: unknown) {
    const f = this.file(n);
    fs.writeFileSync(f + '.tmp', JSON.stringify(v, null, 1), { mode: 0o600 });
    fs.renameSync(f + '.tmp', f);
  }
  config(): BackupConfig { return this.read<BackupConfig>('sicherung.json', { passwort: null, ziele: [] }); }
  /** Neue Einstellungen: alte Fehler gelten nicht mehr, die nächste Prüfung sichert gleich. */
  setConfig(c: BackupConfig) {
    this.write('sicherung.json', c);
    const st = this.status();
    if (st.fehler) this.setStatus({ ...st, fehler: null });
  }
  status(): BackupStatus {
    return this.read<BackupStatus>('sicherung-status.json', { letzteSicherung: null, letzterVersuch: null, fehler: null, seq: null, groesse: null, dateien: {} });
  }
  private setStatus(s: BackupStatus) { this.write('sicherung-status.json', s); }
  get folders() { return this.o.folders ?? []; }
  private now() { return this.o.now?.() ?? new Date(); }

  /** Datenbank konsistent abziehen und verschlüsseln. Hält dazu die einzige Verbindung (Pool max 1): keine offene Transaktion. */
  async snapshot(password: string): Promise<{ data: Buffer; seq: number }> {
    const client = await this.o.pool.connect();
    try {
      const { rows } = await client.query('SELECT COALESCE(MAX(seq), 0)::bigint AS seq FROM change_log');
      await client.query('CHECKPOINT').catch(() => undefined);
      const raw = await this.o.dump();
      return { data: encrypt(raw, password, this.o.iterations), seq: Number(rows[0].seq) };
    } finally {
      client.release();
    }
  }

  /** Sichert jetzt an alle Ziele (läuft schon eine, wird auf sie gewartet). */
  run(): Promise<BackupStatus> {
    this.running ??= this.doRun().finally(() => { this.running = null; });
    return this.running;
  }

  private async doRun(): Promise<BackupStatus> {
    const cfg = this.config();
    const st = this.status();
    const now = this.now();
    st.letzterVersuch = now.toISOString();
    if (!cfg.passwort || cfg.ziele.length === 0) {
      st.fehler = !cfg.passwort ? 'Kein Sicherungspasswort gesetzt' : 'Kein Ziel eingerichtet';
      this.setStatus(st);
      return st;
    }
    const fehler: string[] = [];
    try {
      const { data, seq } = await this.snapshot(cfg.passwort);
      const name = fileName(now);
      const cutoff = localDay(new Date(now.getTime() - KEEP_DAYS * DAILY_MS));
      for (const t of cfg.ziele) {
        const k = targetKey(t);
        try {
          await put(t, name, data);
          const known = new Set([...(st.dateien[k] ?? []), name]);
          if (t.type === 'ordner') for (const n of fs.readdirSync(t.pfad)) if (fileDay(n)) known.add(n);
          const keep: string[] = [];
          for (const n of known) {
            const d = fileDay(n);
            if (d && d < cutoff) await remove(t, n).catch(() => keep.push(n));
            else keep.push(n);
          }
          st.dateien[k] = keep.sort();
        } catch (e) {
          fehler.push(`${describe(t)}: ${(e as Error).message}`);
        }
      }
      st.groesse = data.length;
      if (fehler.length === 0) {
        st.letzteSicherung = now.toISOString();
        st.seq = seq;
      }
    } catch (e) {
      fehler.push((e as Error).message);
    }
    st.fehler = fehler.length ? fehler.join('; ') : null;
    // Ziele, die es nicht mehr gibt, vergessen
    const keys = new Set(cfg.ziele.map(targetKey));
    for (const k of Object.keys(st.dateien)) if (!keys.has(k)) delete st.dateien[k];
    this.setStatus(st);
    if (st.fehler) console.warn('Sicherung:', st.fehler);
    return st;
  }

  /** Fällig? Nach Änderungen (höchstens alle 2 min), sonst täglich; nach Fehlern alle 10 min neu. */
  async due(): Promise<boolean> {
    const cfg = this.config();
    if (!cfg.passwort || cfg.ziele.length === 0) return false;
    const st = this.status();
    const now = this.now().getTime();
    const last = st.letzterVersuch ? Date.parse(st.letzterVersuch) : 0;
    if (st.fehler) return now - last >= RETRY_MS;
    if (!st.letzteSicherung || now - Date.parse(st.letzteSicherung) >= DAILY_MS) return true;
    if (now - last < MIN_PAUSE_MS) return false;
    const { rows } = await this.o.pool.query('SELECT COALESCE(MAX(seq), 0)::bigint AS seq FROM change_log');
    return Number(rows[0].seq) !== st.seq;
  }

  start(intervalMs = 60_000) {
    const tick = async () => {
      try { if (await this.due()) await this.run(); } catch (e) { console.warn('Sicherung:', (e as Error).message); }
    };
    setTimeout(tick, 10_000);
    return setInterval(tick, intervalMs);
  }
}

function describe(t: Target) {
  return t.type === 'ordner' ? `Ordner ${t.pfad}` : t.type === 'webdav' ? `WebDAV ${new URL(t.url).host}` : `S3 ${t.bucket}`;
}

// ===== Verwaltung: /api/admin/sicherung =====

const SECRET: Record<Target['type'], string | null> = { ordner: null, webdav: 'passwort', s3: 'secretKey' };

/** Für die Verwaltung: Geheimnisse nie zurückgeben, nur ob gesetzt. */
function publicTarget(t: Target) {
  const f = SECRET[t.type];
  if (!f) return t;
  const v = (t as Record<string, unknown>)[f];
  return { ...t, [f]: '', geheimGesetzt: !!v };
}

const PutSchema = z.object({
  passwort: z.string().max(500).optional(), // leer/fehlt = bisheriges behalten
  ziele: z.array(TargetSchema).max(10),
});

type Handler = (req: express.Request, res: express.Response) => Promise<unknown>;
const wrap = (fn: Handler): express.RequestHandler => (req, res, next) => { fn(req, res).catch(next); };

export function backupRouter(b: Backup) {
  const r = express.Router();
  const view = () => {
    const cfg = b.config();
    const st = b.status();
    const last = st.letzteSicherung ? Date.parse(st.letzteSicherung) : null;
    return {
      passwortGesetzt: !!cfg.passwort,
      ziele: cfg.ziele.map(publicTarget),
      ordnerVorschlaege: b.folders,
      status: { letzteSicherung: st.letzteSicherung, letzterVersuch: st.letzterVersuch, fehler: st.fehler, groesse: st.groesse },
      // Warnung in der Verwaltung: nichts eingerichtet oder seit WARN_DAYS keine erfolgreiche Sicherung
      warnung: !cfg.passwort || cfg.ziele.length === 0 || last == null || Date.now() - last > WARN_DAYS * DAILY_MS,
      behalteTage: KEEP_DAYS,
    };
  };

  r.get('/sicherung', (_req, res) => { res.json(view()); });

  r.put('/sicherung', wrap(async (req, res) => {
    const body = PutSchema.parse(req.body);
    const old = b.config();
    if (body.passwort && body.passwort.length < 8) return res.status(400).json({ error: 'Sicherungspasswort: mindestens 8 Zeichen' });
    // Leeres Geheimnis = bisheriges des gleichen Ziels behalten
    const ziele = body.ziele.map((t) => {
      const f = SECRET[t.type];
      if (!f || (t as Record<string, unknown>)[f]) return t;
      const prev = old.ziele.find((o) => targetKey(o) === targetKey(t));
      return prev ? { ...t, [f]: (prev as Record<string, unknown>)[f] } : t;
    });
    b.setConfig({ passwort: body.passwort || old.passwort, ziele });
    res.json(view());
  }));

  r.post('/sicherung/jetzt', wrap(async (_req, res) => {
    await b.run();
    res.json(view());
  }));

  // Sicherung als Datei (zum Ablegen, wo man will; in der Tablet-App über „Speichern unter“)
  r.get('/sicherung/datei', wrap(async (_req, res) => {
    const cfg = b.config();
    if (!cfg.passwort) return res.status(409).json({ error: 'Erst ein Sicherungspasswort setzen' });
    const { data } = await b.snapshot(cfg.passwort);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName(new Date())}"`);
    res.send(data);
  }));

  return r;
}
