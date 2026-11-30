// Admin-Konten: Anmeldung, Ersteinrichtung und Verwaltung. Admins sind keine Kunden.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';
import type { Pool } from 'pg';
import { z } from 'zod';
import { Email } from './fields.js';
import type { Mailer } from './mail.js';
import { getGeneralSettings } from './settings.js';
import {
  endAllSessions,
  endSession,
  hashPassword,
  Password,
  requireAdminSession,
  sessionSubject,
  startSession,
  Username,
  verifyPassword,
} from './accounts.js';

const DisplayName = z.string().trim().max(255).default('');
// Pflicht. Gleiche Adresse wie ein Kundenkonto = dieser Kunde ist auch Admin (Link auf der Kundenseite).
const AdminEmail = Email;
const SetupSchema = z.object({ setupToken: z.string().min(1), username: Username, password: Password, displayName: DisplayName, email: AdminEmail });
const LoginSchema = z.object({ username: z.string().trim().min(1).max(64), password: z.string().min(1).max(200) });
const ChangePasswordSchema = z.object({ currentPassword: z.string().min(1).max(200), newPassword: Password });
const CreateAdminSchema = z.object({ username: Username, password: Password, displayName: DisplayName, email: AdminEmail });
const UpdateAdminSchema = z.object({
  displayName: z.string().trim().max(255).optional(),
  email: AdminEmail.optional(), // ändern ja, entfernen nein
  isActive: z.boolean().optional(),
  password: Password.optional(),
});

function sameSecret(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

type Handler = (req: express.Request, res: express.Response) => Promise<unknown>;
const wrap =
  (fn: Handler): express.RequestHandler =>
  (req, res, next) => {
    fn(req, res).catch(next);
  };

const adminDto = (r: Record<string, any>) => ({
  id: Number(r.id),
  username: r.username,
  displayName: r.display_name,
  email: r.email ?? null,
  isActive: r.is_active,
  createdAt: r.created_at,
  lastLoginAt: r.last_login_at,
});

/**
 * /api/admin/auth/*: ohne Anmeldung erreichbar (Status, Ersteinrichtung, Anmelden, Abmelden).
 * Das erste Konto legt an, wer den ADMIN_TOKEN aus der Server-Konfiguration kennt; danach nicht mehr.
 */
export function adminAuthRouter(pool: Pool, setupToken: string, loginLimitPerWindow = 10, mailer?: Mailer, publicUrl = '') {
  const r = express.Router();
  const limiter = rateLimit({
    windowMs: 15 * 60_000,
    max: loginLimitPerWindow,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Zu viele Anmeldeversuche, bitte 15 Minuten warten' },
  });

  r.get('/status', wrap(async (req, res) => {
    const count = await pool.query('SELECT COUNT(*)::int AS n FROM admin_users');
    const id = await sessionSubject(pool, req, 'admin');
    const user = id
      ? (await pool.query('SELECT id, username, display_name, email, is_active, created_at, last_login_at FROM admin_users WHERE id = $1 AND is_active', [id])).rows[0]
      : null;
    res.json({ setupRequired: count.rows[0].n === 0, user: user ? adminDto(user) : null });
  }));

  r.post('/setup', limiter, wrap(async (req, res) => {
    const body = SetupSchema.parse(req.body);
    if (!sameSecret(body.setupToken, setupToken)) return res.status(403).json({ error: 'Einrichtungsschlüssel falsch' });
    const hash = await hashPassword(body.password);
    // Nur solange es noch kein Konto gibt; die Sperre verhindert zwei gleichzeitige Ersteinrichtungen.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('LOCK TABLE admin_users IN EXCLUSIVE MODE');
      const count = await client.query('SELECT COUNT(*)::int AS n FROM admin_users');
      if (count.rows[0].n > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Es gibt schon ein Admin-Konto' });
      }
      const { rows } = await client.query(
        `INSERT INTO admin_users (username, display_name, password_hash, email, last_login_at) VALUES ($1, $2, $3, $4, NOW())
         RETURNING id, username, display_name, email, is_active, created_at, last_login_at`,
        [body.username, body.displayName, hash, body.email]
      );
      await client.query('COMMIT');
      // Über dieselbe Verbindung: Mit nur einer Verbindung im Pool (PGlite am Tablet) bliebe pool.query hier stehen.
      await startSession(client, req, res, 'admin', rows[0].id);
      res.status(201).json({ user: adminDto(rows[0]) });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }));

  r.post('/login', limiter, wrap(async (req, res) => {
    const body = LoginSchema.parse(req.body);
    const { rows } = await pool.query(
      'SELECT id, username, display_name, email, is_active, created_at, last_login_at, password_hash FROM admin_users WHERE lower(username) = lower($1)',
      [body.username]
    );
    const row = rows[0];
    const ok = await verifyPassword(body.password, row?.is_active ? row.password_hash : null);
    if (!ok) return res.status(401).json({ error: 'Benutzername oder Passwort falsch' });
    await pool.query('UPDATE admin_users SET last_login_at = NOW() WHERE id = $1', [row.id]);
    await startSession(pool, req, res, 'admin', row.id);
    res.json({ user: adminDto(row) });
  }));

  // ===== Passwort vergessen: Link per Mail an die Adresse des Admin-Kontos =====
  const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

  r.post('/request-reset', limiter, wrap(async (req, res) => {
    const email = z.object({ email: z.string().trim().max(320) }).parse(req.body).email;
    const ok = { success: true, message: 'Falls ein Admin-Konto diese Adresse hat, ist ein Link unterwegs.' };
    const { rows } = await pool.query(
      'SELECT id, username, display_name, email FROM admin_users WHERE lower(email) = lower($1) AND is_active',
      [email]
    );
    const a = rows[0];
    if (!a || !mailer) return res.json(ok);
    const recent = await pool.query(
      "SELECT COUNT(*)::int AS n FROM admin_reset_tokens WHERE admin_user_id = $1 AND created_at > NOW() - INTERVAL '1 hour'",
      [a.id]
    );
    if (recent.rows[0].n >= 3) return res.json(ok);
    const token = randomBytes(32).toString('base64url');
    await pool.query(
      "INSERT INTO admin_reset_tokens (token_hash, admin_user_id, expires_at) VALUES ($1, $2, NOW() + INTERVAL '60 minutes')",
      [hashToken(token), a.id]
    );
    const { kioskName } = await getGeneralSettings(pool);
    try {
      await mailer.send({
        to: a.email,
        subject: `${kioskName}: Neues Passwort für die Verwaltung`,
        text: [
          `Hallo ${a.display_name || a.username},`,
          '',
          `über diesen Link legst du ein neues Passwort für dein Admin-Konto „${a.username}“ fest:`,
          '',
          `${publicUrl}/admin/passwort?token=${token}`,
          '',
          'Der Link gilt 60 Minuten und nur einmal.',
          'Hast du ihn nicht angefordert, ignoriere diese Nachricht einfach; dein Passwort bleibt dann unverändert.',
          '',
          kioskName,
        ].join('\n'),
      });
    } catch (err) {
      console.error('Admin-Passwortlink:', (err as Error).message);
      return res.status(503).json({ error: 'Die E-Mail konnte gerade nicht verschickt werden. Bitte später erneut versuchen.' });
    }
    res.json(ok);
  }));

  r.get('/reset', wrap(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT a.username FROM admin_reset_tokens t JOIN admin_users a ON a.id = t.admin_user_id
       WHERE t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > NOW() AND a.is_active`,
      [hashToken(String(req.query.token ?? ''))]
    );
    if (!rows[0]) return res.status(410).json({ error: 'Der Link ist abgelaufen oder wurde schon benutzt.' });
    res.json({ username: rows[0].username });
  }));

  r.post('/reset', limiter, wrap(async (req, res) => {
    const body = z.object({ token: z.string().min(20).max(100), password: Password }).parse(req.body);
    const hash = await hashPassword(body.password);
    const client = await pool.connect();
    let adminId: string;
    try {
      await client.query('BEGIN');
      const t = await client.query(
        `UPDATE admin_reset_tokens t SET used_at = NOW() FROM admin_users a
         WHERE t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > NOW() AND a.id = t.admin_user_id AND a.is_active
         RETURNING t.admin_user_id`,
        [hashToken(body.token)]
      );
      if (!t.rows[0]) {
        await client.query('ROLLBACK');
        return res.status(410).json({ error: 'Der Link ist abgelaufen oder wurde schon benutzt.' });
      }
      adminId = t.rows[0].admin_user_id;
      await client.query('UPDATE admin_users SET password_hash = $2, last_login_at = NOW(), updated_at = NOW() WHERE id = $1', [adminId, hash]);
      await client.query('UPDATE admin_reset_tokens SET used_at = NOW() WHERE admin_user_id = $1 AND used_at IS NULL', [adminId]);
      await endAllSessions(client, 'admin', adminId);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    await startSession(pool, req, res, 'admin', adminId);
    const { rows } = await pool.query('SELECT id, username, display_name, email, is_active, created_at, last_login_at FROM admin_users WHERE id = $1', [adminId]);
    res.json({ user: adminDto(rows[0]) });
  }));

  r.post('/logout', wrap(async (req, res) => {
    await endSession(pool, req, res, 'admin');
    res.json({ success: true });
  }));

  // Eigenes Passwort ändern; andere Sitzungen dieses Kontos enden dabei.
  r.post('/password', requireAdminSession(pool), wrap(async (req, res) => {
    const body = ChangePasswordSchema.parse(req.body);
    const { rows } = await pool.query('SELECT password_hash FROM admin_users WHERE id = $1', [req.adminUser!.id]);
    if (!(await verifyPassword(body.currentPassword, rows[0]?.password_hash))) {
      return res.status(403).json({ error: 'Bisheriges Passwort falsch' });
    }
    await pool.query('UPDATE admin_users SET password_hash = $2, updated_at = NOW() WHERE id = $1', [
      req.adminUser!.id,
      await hashPassword(body.newPassword),
    ]);
    await endAllSessions(pool, 'admin', req.adminUser!.id, req);
    res.json({ success: true });
  }));

  return r;
}

/** /api/admin/admin-users: Admin-Konten verwalten (nur angemeldet). */
export function adminUsersRouter(pool: Pool) {
  const r = express.Router();

  r.get('/', wrap(async (_req, res) => {
    const { rows } = await pool.query(
      'SELECT id, username, display_name, email, is_active, created_at, last_login_at FROM admin_users ORDER BY lower(username)'
    );
    res.json(rows.map(adminDto));
  }));

  r.post('/', wrap(async (req, res) => {
    const body = CreateAdminSchema.parse(req.body);
    const { rows } = await pool.query(
      `INSERT INTO admin_users (username, display_name, password_hash, email) VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING
       RETURNING id, username, display_name, email, is_active, created_at, last_login_at`,
      [body.username, body.displayName, await hashPassword(body.password), body.email]
    );
    if (!rows[0]) return res.status(409).json({ error: 'Benutzername oder E-Mail gibt es schon' });
    res.status(201).json(adminDto(rows[0]));
  }));

  r.patch('/:id', wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'ungültige ID' });
    const body = UpdateAdminSchema.parse(req.body);
    if (body.isActive === false && id === req.adminUser!.id) {
      return res.status(400).json({ error: 'Das eigene Konto lässt sich nicht deaktivieren' });
    }
    const hash = body.password ? await hashPassword(body.password) : null;
    const { rows } = await pool.query(
      `UPDATE admin_users SET display_name = COALESCE($2, display_name), is_active = COALESCE($3, is_active),
         password_hash = COALESCE($4, password_hash),
         email = COALESCE($5, email), updated_at = NOW()
       WHERE id = $1 RETURNING id, username, display_name, email, is_active, created_at, last_login_at`,
      [id, body.displayName ?? null, body.isActive ?? null, hash, body.email ?? null]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Admin-Konto nicht gefunden' });
    // Deaktiviert oder neues Passwort: bestehende Anmeldungen dieses Kontos enden.
    if (body.isActive === false || hash) await endAllSessions(pool, 'admin', id, id === req.adminUser!.id ? req : undefined);
    res.json(adminDto(rows[0]));
  }));

  return r;
}
