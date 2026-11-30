// Anmeldung mit Benutzername/E-Mail und Passwort für Admins und Kunden (Webseite).
// Sitzungen liegen in der Datenbank, im Browser nur ein zufälliges Cookie (httpOnly, SameSite=Strict).
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';

// ===== Passwörter =====
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const PREFIX = 'scrypt-n32768-r8-p1';

function scrypt(password: string, salt: Buffer, len: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(password.normalize('NFC'), salt, len, SCRYPT, (err, key) => (err ? reject(err) : resolve(key)))
  );
}

export const Password = z
  .string()
  .min(10, 'Passwort: mindestens 10 Zeichen')
  .max(200, 'Passwort: höchstens 200 Zeichen');

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 32);
  return `${PREFIX}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

// Vergleichswert, damit eine unbekannte Anmeldung gleich lange dauert wie eine bekannte.
let dummyHash: Promise<string> | null = null;

export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  if (!stored) {
    dummyHash ??= hashPassword('kein-konto-vorhanden');
    await verifyPassword(password, await dummyHash);
    return false;
  }
  const [prefix, salt, hash] = stored.split('$');
  if (prefix !== PREFIX || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), expected.length);
  return timingSafeEqual(actual, expected);
}

// ===== Sitzungen =====
export type SessionKind = 'admin' | 'customer';

const COOKIE: Record<SessionKind, string> = { admin: 'kiosk_admin', customer: 'kiosk_kunde' };
// Ohne Bedienung läuft eine Sitzung nach IDLE ab, spätestens nach MAX.
const IDLE: Record<SessionKind, string> = { admin: '12 hours', customer: '30 days' };
const MAX: Record<SessionKind, string> = { admin: '7 days', customer: '180 days' };

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function setCookie(req: Request, res: Response, name: string, value: string, maxAgeSeconds: number) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAgeSeconds}`];
  if (req.secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

export async function startSession(pool: Pool | PoolClient, req: Request, res: Response, kind: SessionKind, subjectId: number | string) {
  const token = randomBytes(32).toString('base64url');
  await pool.query(
    `INSERT INTO sessions (token_hash, kind, subject_id, expires_at) VALUES ($1, $2, $3, NOW() + $4::interval)`,
    [tokenHash(token), kind, subjectId, IDLE[kind]]
  );
  // Das Cookie hält so lange wie die längste mögliche Sitzung; die Datenbank entscheidet.
  setCookie(req, res, COOKIE[kind], token, kind === 'admin' ? 7 * 86400 : 180 * 86400);
}

export async function endSession(pool: Pool, req: Request, res: Response, kind: SessionKind) {
  const token = readCookie(req, COOKIE[kind]);
  if (token) await pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash(token)]);
  setCookie(req, res, COOKIE[kind], '', 0);
}

export async function endAllSessions(db: Pool | import('pg').PoolClient, kind: SessionKind, subjectId: number | string, exceptReq?: Request) {
  const keep = exceptReq ? readCookie(exceptReq, COOKIE[kind]) : null;
  await db.query('DELETE FROM sessions WHERE kind = $1 AND subject_id = $2 AND token_hash <> $3', [
    kind,
    subjectId,
    keep ? tokenHash(keep) : '',
  ]);
}

/** Nur lesen: gibt es im Browser eine gültige Sitzung dieser Art? (verlängert nichts) */
export async function hasSession(pool: Pool, req: Request, kind: SessionKind): Promise<boolean> {
  const token = readCookie(req, COOKIE[kind]);
  if (!token) return false;
  const { rows } = await pool.query(
    kind === 'admin'
      ? `SELECT 1 FROM sessions s JOIN admin_users a ON a.id = s.subject_id AND a.is_active
         WHERE s.token_hash = $1 AND s.kind = 'admin' AND s.expires_at > NOW()`
      : `SELECT 1 FROM sessions s WHERE s.token_hash = $1 AND s.kind = 'customer' AND s.expires_at > NOW()`,
    [tokenHash(token)]
  );
  return rows.length > 0;
}

/** Liefert die ID des angemeldeten Admins bzw. Kunden, verlängert die Sitzung und räumt Abgelaufenes auf. */
export async function sessionSubject(pool: Pool, req: Request, kind: SessionKind): Promise<string | null> {
  const token = readCookie(req, COOKIE[kind]);
  if (!token) return null;
  const { rows } = await pool.query<{ subject_id: string }>(
    `UPDATE sessions SET last_seen_at = NOW(),
       expires_at = LEAST(created_at + $3::interval, NOW() + $2::interval)
     WHERE token_hash = $1 AND kind = $4 AND expires_at > NOW()
     RETURNING subject_id`,
    [tokenHash(token), IDLE[kind], MAX[kind], kind]
  );
  if (Math.random() < 0.01) await pool.query('DELETE FROM sessions WHERE expires_at < NOW()');
  return rows[0]?.subject_id ?? null;
}

/**
 * Schutz gegen Cross-Site-Requests: ändernde Anfragen müssen den Kopf X-Kiosk tragen.
 * Fremde Seiten können ihn ohne CORS-Freigabe nicht setzen (dazu SameSite=Strict am Cookie).
 */
export function requireCsrfHeader(req: Request, res: Response, next: NextFunction) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (req.get('X-Kiosk') !== '1') return res.status(403).json({ error: 'Anfrage abgelehnt (X-Kiosk fehlt)' });
  next();
}

// ===== Admin-Konten =====
export interface AdminUser {
  id: number;
  username: string;
  displayName: string;
}

declare module 'express-serve-static-core' {
  interface Request {
    adminUser?: AdminUser;
    customerId?: number;
  }
}

export const Username = z
  .string()
  .trim()
  .min(3, 'Benutzername: mindestens 3 Zeichen')
  .max(64)
  .regex(/^[A-Za-z0-9._-]+$/, 'Benutzername: nur Buchstaben, Ziffern, Punkt, Binde- und Unterstrich');

export function requireAdminSession(pool: Pool) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = await sessionSubject(pool, req, 'admin');
      if (!id) return res.status(401).json({ error: 'Nicht angemeldet' });
      const { rows } = await pool.query(
        'SELECT id, username, display_name FROM admin_users WHERE id = $1 AND is_active',
        [id]
      );
      if (!rows[0]) return res.status(401).json({ error: 'Nicht angemeldet' });
      req.adminUser = { id: Number(rows[0].id), username: rows[0].username, displayName: rows[0].display_name };
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireCustomerSession(pool: Pool) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = await sessionSubject(pool, req, 'customer');
      if (!id) return res.status(401).json({ error: 'Nicht angemeldet' });
      const { rows } = await pool.query('SELECT id FROM employees WHERE id = $1 AND deleted_at IS NULL', [id]);
      if (!rows[0]) return res.status(401).json({ error: 'Nicht angemeldet' });
      req.customerId = Number(rows[0].id);
      next();
    } catch (err) {
      next(err);
    }
  };
}
