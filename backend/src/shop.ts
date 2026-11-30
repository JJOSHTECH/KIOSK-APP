// Kundenseite (/api/shop): Anmeldung mit E-Mail und eigenem Passwort, beim ersten Mal per Anmeldelink.
// Kunden kaufen hier wie am Tablet; Buchungen laufen mit source = 'web'.
import { createHash, randomBytes } from 'node:crypto';
import { breakdownValues, listedSql, moveStock, saleBreakdown, soldOutNote, soldOutSql } from './inventory.js';
import { refreshBalance } from './balance.js';
import express from 'express';
import rateLimit from 'express-rate-limit';
import type { Pool } from 'pg';
import { z } from 'zod';
import {
  endAllSessions,
  endSession,
  hasSession,
  hashPassword,
  Password,
  requireCustomerSession,
  sessionSubject,
  startSession,
  verifyPassword,
} from './accounts.js';
import { Email } from './fields.js';
import type { Mailer } from './mail.js';
import { getGeneralSettings } from './settings.js';
import { bestsellerProducts, recentProducts } from './sync.js';
import { loadAchievements } from './achievements.js';
import { imageUrl, productImageUrl } from './images.js';

const LINK_MINUTES = 60;
const tokenHash = (t: string) => createHash('sha256').update(t).digest('hex');

const RequestLinkSchema = z.object({ email: z.string().trim().max(320) });
const SetPasswordSchema = z.object({ token: z.string().min(20).max(100), password: Password });
const LoginSchema = z.object({ email: z.string().trim().max(320), password: z.string().min(1).max(200) });
const ChangePasswordSchema = z.object({ currentPassword: z.string().min(1).max(200), newPassword: Password });
const BuySchema = z.object({ productId: z.number().int().positive(), clientId: z.string().uuid() });
// Warenkorb: mehrere Produkte mit Menge in einem Zug; clientId macht Wiederholungen harmlos.
const CheckoutSchema = z.object({
  clientId: z.string().uuid(),
  items: z.array(z.object({ productId: z.number().int().positive(), quantity: z.number().int().min(1).max(20) })).min(1).max(30),
});

type Handler = (req: express.Request, res: express.Response) => Promise<unknown>;
const wrap =
  (fn: Handler): express.RequestHandler =>
  (req, res, next) => {
    fn(req, res).catch(next);
  };

export interface ShopOptions {
  pool: Pool;
  mailer: Mailer;
  publicUrl: string;
  /** Anmelde- und Link-Anfragen je IP in 15 Minuten. */
  limit?: number;
}

// isAdmin: ein aktives Admin-Konto trägt dieselbe E-Mail, oder der Browser ist gerade in der Verwaltung angemeldet.
// Nur dann zeigt die Kundenseite den Link zur Verwaltung.
async function customerDto(pool: Pool, id: number, req: express.Request) {
  const { rows } = await pool.query(
    `SELECT e.id, e.name, e.email, e.balance_cents, e.pin_hash IS NOT NULL AS has_pin,
            (SELECT COUNT(*)::int FROM cards c WHERE c.employee_id = e.id) AS card_count,
            EXISTS (SELECT 1 FROM admin_users a WHERE a.is_active AND e.email IS NOT NULL AND lower(a.email) = lower(e.email)) AS admin_by_email
     FROM employees e WHERE e.id = $1`,
    [id]
  );
  const r = rows[0];
  const recent = await recentProducts(pool, [id]);
  return {
    id: Number(r.id), name: r.name, email: r.email, balanceCents: Number(r.balance_cents), hasPin: r.has_pin, cardCount: r.card_count,
    recentProductIds: recent.get(String(id)) ?? [],
    bestsellerProductIds: await bestsellerProducts(pool),
    achievements: (await loadAchievements(pool)).get(Number(id)) ?? [],
    isAdmin: r.admin_by_email || (await hasSession(pool, req, 'admin')),
  };
}

export function shopRouter(opts: ShopOptions) {
  const { pool, mailer, publicUrl } = opts;
  const r = express.Router();
  // Begrenzung der Anmeldung: Kunden sitzen oft gemeinsam hinter einer Firmen-IP. Früher galten 10 Anfragen
  // je 15 Minuten für die ganze IP (auch erfolgreiche Anmeldungen), dann war morgens für alle Schluss.
  // Jetzt: je Konto und IP 10 (beim Login zählen nur Fehlversuche), je IP insgesamt das 20-Fache.
  const perAccount = opts.limit ?? 10;
  const limitOpts = {
    windowMs: 15 * 60_000,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Zu viele Versuche, bitte 15 Minuten warten' },
  } as const;
  const perIp = rateLimit({ ...limitOpts, max: perAccount * 20 });
  const accountKey = (req: express.Request) => `${req.ip}|${String(req.body?.email ?? '').trim().toLowerCase()}`;
  const perEmail = rateLimit({ ...limitOpts, max: perAccount, keyGenerator: accountKey });
  const failedLogins = rateLimit({ ...limitOpts, max: perAccount, keyGenerator: accountKey, skipSuccessfulRequests: true });

  // ===== Anmeldung =====
  r.get('/auth/status', wrap(async (req, res) => {
    const id = await sessionSubject(pool, req, 'customer');
    if (!id) return res.json({ customer: null });
    const alive = await pool.query('SELECT 1 FROM employees WHERE id = $1 AND deleted_at IS NULL', [id]);
    res.json({ customer: alive.rows[0] ? await customerDto(pool, Number(id), req) : null });
  }));

  // Anmeldelink anfordern (erstes Mal oder Passwort vergessen). Antwortet immer gleich,
  // damit niemand herausfinden kann, welche Adressen ein Konto haben.
  r.post('/auth/request-link', perIp, perEmail, wrap(async (req, res) => {
    const { email } = RequestLinkSchema.parse(req.body);
    const ok = { success: true, message: 'Falls es ein Konto mit dieser Adresse gibt, ist ein Anmeldelink unterwegs.' };
    if (!Email.safeParse(email).success) return res.json(ok);
    const { rows } = await pool.query(
      'SELECT id, name, email, web_password_hash IS NOT NULL AS has_password FROM employees WHERE lower(email) = lower($1) AND deleted_at IS NULL',
      [email]
    );
    const c = rows[0];
    if (!c) return res.json(ok);
    // Höchstens 3 Links je Stunde und Konto.
    const recent = await pool.query(
      "SELECT COUNT(*)::int AS n FROM login_tokens WHERE employee_id = $1 AND created_at > NOW() - INTERVAL '1 hour'",
      [c.id]
    );
    if (recent.rows[0].n >= 3) return res.json(ok);
    const token = randomBytes(32).toString('base64url');
    await pool.query(
      `INSERT INTO login_tokens (token_hash, employee_id, expires_at) VALUES ($1, $2, NOW() + INTERVAL '${LINK_MINUTES} minutes')`,
      [tokenHash(token), c.id]
    );
    const first = String(c.name).split(/\s+/)[0] || c.name;
    const { kioskName } = await getGeneralSettings(pool);
    const link = `${publicUrl}/passwort?token=${token}`;
    try {
      await mailer.send({
        to: c.email,
        subject: c.has_password ? `${kioskName}: Neues Passwort` : `${kioskName}: Dein Anmeldelink`,
        text: [
          `Hallo ${first},`,
          '',
          c.has_password
            ? `über diesen Link legst du ein neues Passwort für dein Konto bei ${kioskName} fest:`
            : `über diesen Link legst du dein Passwort für dein Konto bei ${kioskName} fest und bist danach angemeldet:`,
          '',
          link,
          '',
          `Der Link gilt ${LINK_MINUTES} Minuten und nur einmal.`,
          'Hast du ihn nicht angefordert, ignoriere diese Nachricht einfach.',
          '',
          'Viele Grüße',
          kioskName,
        ].join('\n'),
      });
    } catch (err) {
      console.error('Anmeldelink:', (err as Error).message);
      return res.status(503).json({ error: 'Die E-Mail konnte gerade nicht verschickt werden. Bitte später erneut versuchen.' });
    }
    res.json(ok);
  }));

  // Für die Seite hinter dem Link: gilt er noch, für wen?
  r.get('/auth/link', wrap(async (req, res) => {
    const token = String(req.query.token ?? '');
    const { rows } = await pool.query(
      `SELECT e.name, e.web_password_hash IS NOT NULL AS has_password FROM login_tokens t JOIN employees e ON e.id = t.employee_id
       WHERE t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > NOW() AND e.deleted_at IS NULL`,
      [tokenHash(token)]
    );
    if (!rows[0]) return res.status(410).json({ error: 'Der Link ist abgelaufen oder wurde schon benutzt.' });
    res.json({ name: rows[0].name, hasPassword: rows[0].has_password });
  }));

  r.post('/auth/set-password', perIp, wrap(async (req, res) => {
    const body = SetPasswordSchema.parse(req.body);
    const hash = await hashPassword(body.password);
    const client = await pool.connect();
    let employeeId: number;
    try {
      await client.query('BEGIN');
      const t = await client.query(
        `UPDATE login_tokens t SET used_at = NOW() FROM employees e
         WHERE t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > NOW() AND e.id = t.employee_id AND e.deleted_at IS NULL
         RETURNING t.employee_id`,
        [tokenHash(body.token)]
      );
      if (!t.rows[0]) {
        await client.query('ROLLBACK');
        return res.status(410).json({ error: 'Der Link ist abgelaufen oder wurde schon benutzt.' });
      }
      employeeId = Number(t.rows[0].employee_id);
      await client.query('UPDATE employees SET web_password_hash = $2 WHERE id = $1', [employeeId, hash]);
      // Ältere Links verfallen, bestehende Anmeldungen enden.
      await client.query('UPDATE login_tokens SET used_at = NOW() WHERE employee_id = $1 AND used_at IS NULL', [employeeId]);
      await endAllSessions(client, 'customer', employeeId);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    await startSession(pool, req, res, 'customer', employeeId);
    res.json({ customer: await customerDto(pool, employeeId, req) });
  }));

  r.post('/auth/login', perIp, failedLogins, wrap(async (req, res) => {
    const body = LoginSchema.parse(req.body);
    const { rows } = await pool.query(
      'SELECT id, web_password_hash FROM employees WHERE lower(email) = lower($1) AND deleted_at IS NULL',
      [body.email]
    );
    const ok = await verifyPassword(body.password, rows[0]?.web_password_hash ?? null);
    if (!ok) {
      return res.status(401).json({
        error: rows[0] && !rows[0].web_password_hash
          ? 'Für dieses Konto gibt es noch kein Passwort. Fordere unten einen Anmeldelink an.'
          : 'E-Mail oder Passwort falsch',
      });
    }
    await startSession(pool, req, res, 'customer', rows[0].id);
    res.json({ customer: await customerDto(pool, Number(rows[0].id), req) });
  }));

  r.post('/auth/logout', wrap(async (req, res) => {
    await endSession(pool, req, res, 'customer');
    res.json({ success: true });
  }));

  // ===== Angemeldet =====
  const me = express.Router();
  me.use(requireCustomerSession(pool));

  me.post('/auth/password', wrap(async (req, res) => {
    const body = ChangePasswordSchema.parse(req.body);
    const { rows } = await pool.query('SELECT web_password_hash FROM employees WHERE id = $1', [req.customerId]);
    if (!(await verifyPassword(body.currentPassword, rows[0]?.web_password_hash))) {
      return res.status(403).json({ error: 'Bisheriges Passwort falsch' });
    }
    await pool.query('UPDATE employees SET web_password_hash = $2 WHERE id = $1', [req.customerId, await hashPassword(body.newPassword)]);
    await endAllSessions(pool, 'customer', req.customerId!, req);
    res.json({ success: true });
  }));

  me.get('/me', wrap(async (req, res) => {
    res.json(await customerDto(pool, req.customerId!, req));
  }));

  me.get('/products', wrap(async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT p.id, p.name, p.price_cents, p.category_id, pi.updated_at AS image_updated_at, ${soldOutSql('p')} AS sold_out
       FROM products p LEFT JOIN product_images pi ON pi.product_id = p.id
       WHERE p.deleted_at IS NULL AND ${listedSql('p')} ORDER BY p.name`
    );
    // Ausverkaufte kommen mit (ausgegraut, kaufbar); nicht mehr im Sortiment geführte nicht.
    res.json(rows.map((p) => ({
      id: Number(p.id), name: p.name, priceCents: Number(p.price_cents), imageUrl: productImageUrl(p.id, p.image_updated_at),
      categoryId: p.category_id == null ? null : Number(p.category_id), soldOut: !!p.sold_out,
    })));
  }));

  me.get('/categories', wrap(async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT c.id, c.name, c.sort_order, ci.updated_at AS image_updated_at
       FROM categories c LEFT JOIN category_images ci ON ci.category_id = c.id
       WHERE c.deleted_at IS NULL ORDER BY c.sort_order, lower(c.name)`
    );
    res.json(rows.map((c) => ({ id: Number(c.id), name: c.name, sortOrder: c.sort_order, imageUrl: imageUrl('categories', c.id, c.image_updated_at) })));
  }));

  // Kauf wie am Tablet: Preis geht vom Guthaben ab (darf ins Minus). clientId macht Wiederholungen harmlos.
  me.post('/buy', wrap(async (req, res) => {
    const body = BuySchema.parse(req.body);
    const clientId = `web-${body.clientId}`;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM employees WHERE id = $1 FOR UPDATE', [req.customerId]);
      const prod = await client.query(`SELECT id, name, price_cents, ${listedSql('products')} AS listed FROM products WHERE id = $1 AND deleted_at IS NULL`, [body.productId]);
      if (!prod.rows[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Produkt nicht gefunden' });
      }
      if (!prod.rows[0].listed) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: `${prod.rows[0].name} gibt es nicht mehr im Sortiment` });
      }
      const price = Number(prod.rows[0].price_cents);
      const ins = await client.query(
        `INSERT INTO transactions (employee_id, product_id, amount_cents, client_id, source,
           list_price_cents, cost_cents, deposit_cents, tax_cents, net_cents, profit_cents, note)
         VALUES ($1, $2, $3, $4, 'web', $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (client_id) DO NOTHING RETURNING id`,
        [req.customerId, body.productId, price, clientId, ...breakdownValues(await saleBreakdown(client, body.productId, price)),
         await soldOutNote(client, body.productId)]
      );
      if (ins.rows[0]) {
        await refreshBalance(client, req.customerId!);
        await moveStock(client, body.productId, -1, 'sale', { transactionId: Number(ins.rows[0].id) });
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    res.json(await customerDto(pool, req.customerId!, req));
  }));

  me.post('/checkout', wrap(async (req, res) => {
    const body = CheckoutSchema.parse(req.body);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM employees WHERE id = $1 FOR UPDATE', [req.customerId]);
      let total = 0;
      for (const item of body.items) {
        const prod = await client.query(`SELECT name, price_cents, ${listedSql('products')} AS listed FROM products WHERE id = $1 AND deleted_at IS NULL`, [item.productId]);
        if (!prod.rows[0]) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'Ein Produkt im Warenkorb gibt es nicht mehr' });
        }
        if (!prod.rows[0].listed) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: `${prod.rows[0].name} gibt es nicht mehr im Sortiment` });
        }
        const price = Number(prod.rows[0].price_cents);
        const parts = breakdownValues(await saleBreakdown(client, item.productId, price));
        for (let i = 0; i < item.quantity; i++) {
          // Vermerk je Stück: das zweite kann ausverkauft sein, wenn das erste das letzte war
          const ins = await client.query(
            `INSERT INTO transactions (employee_id, product_id, amount_cents, client_id, source,
               list_price_cents, cost_cents, deposit_cents, tax_cents, net_cents, profit_cents, note)
             VALUES ($1, $2, $3, $4, 'web', $5, $6, $7, $8, $9, $10, $11)
             ON CONFLICT (client_id) DO NOTHING RETURNING id`,
            [req.customerId, item.productId, price, `web-${body.clientId}-${item.productId}-${i}`, ...parts,
             await soldOutNote(client, item.productId)]
          );
          if (ins.rows[0]) {
            total += price;
            await moveStock(client, item.productId, -1, 'sale', { transactionId: Number(ins.rows[0].id) });
          }
        }
      }
      if (total) await refreshBalance(client, req.customerId!);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    res.json(await customerDto(pool, req.customerId!, req));
  }));

  me.get('/transactions', wrap(async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const { rows } = await pool.query(
      `SELECT t.id, t.amount_cents, t.created_at, t.source, p.name AS product_name, d.name AS device_name,
              EXISTS (SELECT 1 FROM transactions g WHERE g.reverses_id = t.id) AS cancelled
       FROM transactions t LEFT JOIN products p ON p.id = t.product_id LEFT JOIN devices d ON d.id = t.device_id
       WHERE t.employee_id = $1 AND t.reverses_id IS NULL ORDER BY t.created_at DESC LIMIT $2`,
      [req.customerId, limit]
    );
    res.json(
      rows.map((t) => ({
        id: Number(t.id),
        amountCents: Number(t.amount_cents),
        createdAt: t.created_at,
        productName: t.product_name,
        cancelled: t.cancelled,
        // Wo gebucht: Tablet, Webseite, Verwaltung (Aufladung) oder Online-Zahlung.
        channel: t.device_name ? `Gerät ${t.device_name}` : t.source === 'web' ? 'Webseite' : t.source === 'online' ? 'Online-Zahlung' : t.source === 'ausgleich' ? 'Ausgleich' : 'Verwaltung',
      }))
    );
  }));

  r.use(me);
  return r;
}
