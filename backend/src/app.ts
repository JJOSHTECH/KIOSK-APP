import { randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';
import type { Pool } from 'pg';
import { z } from 'zod';
import { hashKey, newDeviceKey, requireDevice } from './auth.js';
import { requireAdminSession, requireCsrfHeader } from './accounts.js';
import { applyDefaults, getPricingDefaults, PricingDefaultsSchema, setPricingDefaults } from './defaults.js';
import { adminAuthRouter, adminUsersRouter } from './admin-auth.js';
import { DisabledMailer, type Mailer } from './mail.js';
import { shopRouter } from './shop.js';
import { adminImageRouter, type Imager, imageUrl, productImageUrl, publicImageRouter } from './images.js';
import { getReminderSettings, ReminderSettingsSchema, sendReminders, setReminderSettings } from './reminders.js';
import { EMPLOYEE_COLUMNS, employeeDto, runSync, SyncRequestSchema } from './sync.js';
import { checkPin, hashPin } from './pin.js';
import { ReplicationError, runSyncV2, SyncV2RequestSchema } from './replication.js';
import { ClockDriftError } from './hlc.js';
import { liveTransactionSql, refreshBalance } from './balance.js';
import { appReleaseSource, DEFAULT_APP_RELEASES_URL } from './app-release.js';
import { CardUid, Email, FullName, Pin } from './fields.js';
import { computePrice, decomposePrice, effectiveRounding, type Pricing, PricingSchema, pricingColumns, pricingFromRow, type Rounding, RoundingSchema, roundPrice, suggestPrice, surchargesFromRow } from './pricing.js';
import {
  COST_BASIS_SQL, countStock, DEFAULT_INVENTORY, getInventorySettings, InventorySettingsSchema,
  type InventorySettings, logManualCost, moveStock, untrackStock, setInventorySettings, saleBreakdown, breakdownValues,
} from './inventory.js';
import { exportSortiment, importSortiment, SortimentError, SortimentSchema } from './sortiment.js';
import { Backup, backupRouter } from './sicherung.js';
import { GeneralSettingsSchema, getGeneralSettings, getTabletTexts, setGeneralSettings, setTabletTexts, TabletTextsSchema } from './settings.js';

export interface AppOptions {
  pool: Pool;
  /** Nur noch für die Ersteinrichtung: wer ihn kennt, legt das erste Admin-Konto an. */
  adminToken: string;
  /** Anmeldeversuche je IP in 15 Minuten (Tests setzen mehr). */
  loginLimit?: number;
  /** Anfragen je Minute und Adresse unter /api/ (Standard 600; Tests setzen es höher). */
  apiLimit?: number;
  /** Versand von Anmeldelinks und Zahlungsaufforderungen. */
  mailer?: Mailer;
  /** Öffentliche Adresse für Links in Mails, z. B. https://kiosk.example.org */
  publicUrl?: string;
  /** Bildverarbeitung für Produktbilder (Imager-Container); ohne keine Uploads. */
  imager?: Imager | null;
  corsOrigin?: string;
  staticDir?: string; // gebaute Oberflächen: Kundenseite unter /, Verwaltung unter /admin
  logRequests?: boolean;
  /** Releases der App für den Download-Knopf; null = keiner. Standard: GitHub-Repo (DEFAULT_APP_RELEASES_URL). */
  appReleasesUrl?: string | null;
  /** Absender der Mails, nur zur Anzeige in der Verwaltung (MAIL_FROM bzw. SMTP_USER); null = kein Versand. */
  mailFrom?: string | null;
  /**
   * Abgleich Active-Active (/api/device/sync/v2, Betriebsmodi-Konzept Abschnitt 3c) freigeben. Standard aus: Dann dürfen
   * Tablets keine Stammdaten ändern (Hub-Spoke, Abschnitt 7). Am Server über KIOSK_ACTIVE_ACTIVE=1.
   */
  activeActive?: boolean;
  /** Standalone am Tablet: Sicherung der eingebetteten Datenbank (sicherung.ts); sonst gibt es /sicherung nicht. */
  backup?: Backup | null;
}

// ===== Validierung =====
// E-Mail ist Pflicht (Anmeldelink, Zahlungsaufforderung). Nur offline am Tablet mit schon vergebener
// Adresse registrierte Konten haben vorübergehend keine (email_conflict).
const EmployeeCreateSchema = z.object({
  uid: z.union([CardUid, z.literal('')]).optional(), // ohne Karte: wird am Tablet verbunden
  name: z.string().trim().min(1).max(255),
  email: Email,
  balanceCents: z.number().int().default(0),
});
const EmployeeUpdateSchema = z.object({
  name: z.string().trim().min(1).max(255).optional(),
  email: Email.optional(), // ändern ja, entfernen nein
  uid: z.union([CardUid, z.literal('')]).optional(), // ersetzt alle Karten; '' entfernt sie
});
const LinkCardSchema = z.object({ cardUid: CardUid, employeeId: z.number().int().positive(), pin: z.string().max(8).optional() });
const SetPinSchema = z.object({ cardUid: CardUid.optional(), pin: Pin, currentPin: z.string().max(8).optional() });
const RegisterSchema = z.object({ name: FullName, email: Email, cardUid: CardUid.optional() });
const LoginSchema = z.object({ pin: z.string().max(8).optional() });
const AddCardSchema = z.object({ uid: CardUid });
const ManualSaleSchema = z.object({
  employeeId: z.number().int().positive(),
  items: z.array(z.object({
    productId: z.number().int().positive(),
    quantity: z.number().int().min(1).max(100),
    priceCents: z.number().int().min(0).max(100_000_00).optional(), // abweichender Preis laut Zettel (0 = umsonst)
  })).min(1).max(50),
  soldAt: z.number().int().positive().optional(), // ms; Zeitpunkt laut Zettel, sonst jetzt
  note: z.string().trim().max(200).optional(),
  clientId: z.string().min(8).max(64), // gegen doppeltes Abschicken
});
const TopupSchema = z.object({
  amountCents: z.number().int().positive().max(100_000_00),
  clientId: z.string().min(8).max(64).optional(),
});
// Rundung je Produkt: wie global, aus, oder eigene Regel
const ProductRoundingSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('global') }),
  z.object({ mode: z.literal('off') }),
  z.object({ mode: z.literal('custom'), rule: RoundingSchema }),
]);
type ProductRounding = z.infer<typeof ProductRoundingSchema>;
const roundingColumns = (r: ProductRounding) =>
  r.mode === 'custom' ? ['custom', r.rule.step, r.rule.minus, r.rule.down] : [r.mode, null, 0, false];
// Preis: entweder fest (priceCents) oder berechnet aus Einkaufspreis, Marge, Steuer, Pfand (pricing).
const ProductCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(255),
    priceCents: z.number().int().min(0).optional(), // 0 = kostenlos
    pricing: PricingSchema.nullable().optional(),
    rounding: ProductRoundingSchema.optional(),
    inherit: z.object({ margin: z.boolean(), tax: z.boolean(), deposit: z.boolean() }).partial().optional(),
  })
  .refine((p) => p.priceCents != null || p.pricing, { message: 'Preis oder Einkaufspreis angeben', path: ['priceCents'] });
// Je Aufschlag: Standard (aus Kategorie bzw. global) statt eigenem Wert
const InheritSchema = z.object({ margin: z.boolean(), tax: z.boolean(), deposit: z.boolean() }).partial();
const ProductUpdateSchema = z.object({
  inherit: InheritSchema.optional(),
  rounding: ProductRoundingSchema.optional(),
  name: z.string().trim().min(1).max(255).optional(),
  priceCents: z.number().int().min(0).optional(), // Festpreis (0 = kostenlos); setzt die Berechnung zurück
  pricing: PricingSchema.nullable().optional(), // berechnet; null = Berechnung entfernen, Preis bleibt
});

function priceFrom(pricing: Pricing, rounding?: Rounding | null): number {
  const total = roundPrice(computePrice(pricing).totalCents, rounding);
  if (total <= 0) throw new HttpError(400, 'Der berechnete Verkaufspreis muss größer als 0 sein');
  return total;
}

/** Produkt für die Verwaltung: Spalten plus Preisangabe und Aufschlüsselung (bei berechnetem Preis). */
function productDto(row: Record<string, any>, inv: InventorySettings = DEFAULT_INVENTORY) {
  const { image_updated_at, image_variant, cost_basis, last_purchase_at, avg_cost_cents, last_count_at, ...p } = row;
  const pricing = pricingFromRow(p);
  // Wirtschaftlichkeit: was bleibt vom aktuellen Preis nach Pfand und Steuer, gegen die Kostenbasis
  const s = surchargesFromRow(p);
  const parts = decomposePrice(Number(p.price_cents), s.tax, s.deposit);
  const cost = cost_basis != null ? Number(cost_basis) : p.purchase_price_cents != null ? Number(p.purchase_price_cents) : null;
  const profit = cost == null ? null : parts.netCents - cost;
  const stock = p.stock == null ? null : Number(p.stock);
  const stockMin = p.stock_min == null ? null : Number(p.stock_min);
  return {
    ...numberize(p),
    stock,
    stock_shelf: stock == null ? null : Number(p.stock_shelf ?? 0),
    stock_storage: stock == null ? null : stock - Number(p.stock_shelf ?? 0),
    stock_min: stockMin,
    stock_low: stock != null && stockMin != null && stock <= stockMin,
    // ausverkauft (Verkaufsraum leer): an Tablets und Kundenseite ausgegraut, kaufbar
    sold_out: stock != null && Number(p.stock_shelf ?? 0) <= 0,
    discontinued: p.discontinued_at != null,
    last_count_at: last_count_at ?? null,
    image_url: productImageUrl(p.id, image_updated_at),
    pricing,
    breakdown: pricing ? (() => {
      const b = computePrice(pricing);
      // gespeicherter Preis ist gerundet; Unterschied zur exakten Rechnung
      return { ...b, roundedCents: Number(p.price_cents), roundingCents: Number(p.price_cents) - b.totalCents };
    })() : null,
    // je Aufschlag: Standard (Kategorie bzw. global) statt eigenem Wert
    inherit: { margin: !!p.margin_inherit, tax: !!p.tax_inherit, deposit: !!p.deposit_inherit },
    rounding: {
      mode: p.rounding_mode ?? 'global',
      rule: p.rounding_mode === 'custom' && p.rounding_step
        ? { step: Number(p.rounding_step), minus: Number(p.rounding_minus ?? 0), down: !!p.rounding_down } : null,
      effective: effectiveRounding(p, inv.rounding),
    },
    economics: {
      cost_cents: cost,
      deposit_cents: parts.depositCents,
      tax_cents: parts.taxCents,
      net_cents: parts.netCents,
      profit_cents: profit,
      loss: profit != null && profit < 0,
      suggested_price_cents: cost == null ? null : suggestPrice(cost, p, inv.suggestMarginPct, inv.suggestRoundCents, inv.rounding),
      avg_cost_cents: avg_cost_cents == null ? null : Number(avg_cost_cents),
      last_purchase_at: last_purchase_at ?? null,
    },
  };
}

// Produkt mit Kostenbasis, Durchschnitt der letzten 5 Einkäufe und letzter Inventur.
const PRODUCT_SELECT = `SELECT p.*, img.updated_at AS image_updated_at, img.variant AS image_variant,
    ${COST_BASIS_SQL} AS cost_basis, lp.last_purchase_at, lp.avg_cost_cents,
    (SELECT MAX(m.created_at) FROM stock_movements m WHERE m.product_id = p.id AND m.reason = 'count') AS last_count_at
  FROM products p
  LEFT JOIN product_images img ON img.product_id = p.id
  LEFT JOIN LATERAL (
    SELECT MAX(pu.purchased_at) AS last_purchase_at,
           ROUND(SUM(x.total_cents)::numeric / NULLIF(SUM(x.quantity), 0)) AS avg_cost_cents
    FROM (SELECT * FROM purchase_items i WHERE i.product_id = p.id ORDER BY i.id DESC LIMIT 5) x
    JOIN purchases pu ON pu.id = x.purchase_id
  ) lp ON TRUE`;
// Kategorie eines Produkts: ID oder null (keine)
const CategoryRef = z.object({ categoryId: z.number().int().positive().nullable().optional() });
// Standard je Aufschlag in der Kategorie: wie global (inherit) oder eigener Wert (null = kein Aufschlag)
const CategoryDefault = z.object({ inherit: z.boolean(), value: PricingSchema.shape.margin.unwrap().nullable() });
const CategoryDefaultsSchema = z.object({ margin: CategoryDefault, tax: CategoryDefault, deposit: CategoryDefault }).partial();
const CategoryCreateSchema = z.object({
  name: z.string().trim().min(1, 'Name fehlt').max(80),
  sortOrder: z.number().int().min(-10000).max(10000).optional(),
  defaults: CategoryDefaultsSchema.optional(),
});
const CategoryUpdateSchema = CategoryCreateSchema.partial();
const DeviceCreateSchema = z.object({ name: z.string().trim().min(1).max(255) });
const DeviceUpdateSchema = z.object({
  name: z.string().trim().min(1).max(255).optional(),
  isActive: z.boolean().optional(),
  cardArrow: z.enum(['none', 'left', 'right', 'top', 'bottom']).optional(),
});

// ===== Hilfen =====
type Handler = (req: express.Request, res: express.Response) => Promise<unknown>;
const wrap =
  (fn: Handler): express.RequestHandler =>
  (req, res, next) => {
    fn(req, res).catch(next);
  };

function paging(query: express.Request['query'], max = 1000) {
  const limit = Math.min(Math.max(parseInt(String(query.limit ?? '100'), 10) || 100, 1), max);
  const offset = Math.max(parseInt(String(query.offset ?? '0'), 10) || 0, 0);
  return { limit, offset };
}

function idParam(req: express.Request): number {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new z.ZodError([{ code: 'custom', path: ['id'], message: 'ungültige ID' }]);
  return id;
}

function msParam(value: unknown): Date | null {
  if (value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? new Date(n) : null;
}

// Admin-Sicht auf Kunden: wie EMPLOYEE_COLUMNS, dazu Zeitstempel; uid = erste Karte.
const ADMIN_EMPLOYEE_SELECT = `SELECT ${EMPLOYEE_COLUMNS}, e.created_at, e.email, e.email_conflict, e.registered_by_device,
  e.web_password_hash IS NOT NULL AS has_web_login,
  (SELECT MAX(r.sent_at) FROM payment_reminders r WHERE r.employee_id = e.id AND r.error IS NULL) AS last_reminder_at
  FROM employees e`;
function adminEmployee(row: Record<string, any>) {
  const cards = (row.cards ?? []) as string[];
  return {
    id: Number(row.id),
    uid: cards[0] ?? null,
    cards,
    name: row.name,
    email: row.email ?? null,
    // Offline registriert mit einer Adresse, die schon ein anderes Konto hat.
    email_conflict: row.email_conflict ?? null,
    self_registered: row.registered_by_device !== null && row.registered_by_device !== undefined,
    balance_cents: Number(row.balance_cents),
    has_pin: Boolean(row.has_pin),
    // Hat sich schon auf der Kundenseite ein Passwort gesetzt.
    has_web_login: Boolean(row.has_web_login),
    last_reminder_at: row.last_reminder_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    deleted_at: row.deleted_at,
  };
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

type Db = Pool | import('pg').PoolClient;

// Karte einem Konto zuordnen. Gehört sie einem gelöschten Konto, wandert sie; sonst 409.
async function attachCard(db: Db, employeeId: number | string, uid: string, deviceId: string | null = null) {
  const { rows } = await db.query(
    `INSERT INTO cards (uid, employee_id, device_id) VALUES ($1, $2, $3)
     ON CONFLICT (uid) DO UPDATE SET employee_id = EXCLUDED.employee_id, device_id = EXCLUDED.device_id, created_at = NOW()
       WHERE (SELECT deleted_at FROM employees WHERE id = cards.employee_id) IS NOT NULL
     RETURNING uid`,
    [uid, employeeId, deviceId]
  );
  if (!rows[0]) throw new HttpError(409, 'Diese Karte ist schon einem Kunden zugeordnet');
}

// Kartenänderungen zählen als Änderung des Kontos, damit die Tablets sie im Delta bekommen.
async function touchEmployee(db: Db, employeeId: number | string) {
  await db.query('UPDATE employees SET name = name WHERE id = $1', [employeeId]);
}

async function inTransaction<T>(pool: Pool, fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export function createApp(opts: AppOptions) {
  const { pool } = opts;
  const app = express();
  app.set('trust proxy', 1);
  app.use(helmet({ contentSecurityPolicy: false }));
  if (opts.corsOrigin) app.use(cors({ origin: opts.corsOrigin.split(','), credentials: false }));
  // Sortiment-Import bringt Bilder mit und hat darum ein eigenes, größeres Limit (nur angemeldete Admins).
  const json = express.json({ limit: '1mb' });
  app.use((req, res, next) => (req.path === '/api/admin/sortiment/import' ? next() : json(req, res, next)));
  if (opts.logRequests) app.use(morgan('combined'));

  app.get('/health', wrap(async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  }));

  // Öffentlich: Name des Kiosks für Anmeldeseiten und Seitentitel.
  app.get('/api/info', wrap(async (_req, res) => {
    const g = await getGeneralSettings(pool);
    res.json({ kioskName: g.kioskName, cartSeconds: g.cartSeconds, soldOutPlacement: g.soldOutPlacement });
  }));

  app.use('/api/', rateLimit({ windowMs: 60_000, max: opts.apiLimit ?? 600, standardHeaders: true, legacyHeaders: false }));

  // ===== Tablets =====
  const device = express.Router();
  device.use(requireDevice(pool));
  device.get('/ping', (req, res) => {
    res.json({ deviceId: Number(req.device!.id), name: req.device!.name, serverTimestamp: Date.now() });
  });
  device.post('/sync', wrap(async (req, res) => {
    const body = SyncRequestSchema.parse(req.body);
    res.json(await runSync(pool, req.device!.id, body));
  }));
  // Abgleich Active-Active (Protokoll v2): Änderungsprotokolle in beide Richtungen.
  device.post('/sync/v2', wrap(async (req, res) => {
    if (!opts.activeActive) throw new HttpError(403, 'Der Abgleich Active-Active ist am Server nicht eingeschaltet');
    const body = SyncV2RequestSchema.parse(req.body);
    res.json(await runSyncV2(pool, Number(req.device!.id), body));
  }));
  // Unbekannte Karte am Tablet: der Kunde wählt sein Konto und verbindet die Karte.
  // Ist das Konto mit PIN geschützt, braucht es die PIN.
  device.post('/cards', wrap(async (req, res) => {
    const body = LinkCardSchema.parse(req.body);
    const outcome = await inTransaction(pool, async (client) => {
      const emp = await client.query('SELECT id FROM employees WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [body.employeeId]);
      if (!emp.rows[0]) throw new HttpError(404, 'Konto nicht gefunden');
      const pin = await checkPin(client, emp.rows[0].id, body.pin);
      // Fehlversuche bleiben gezählt, darum hier ohne Rollback antworten.
      if (pin === 'wrong') return { status: 403, error: 'PIN falsch' };
      if (pin === 'locked') return { status: 423, error: 'Zu viele falsche PINs, Konto 15 Minuten gesperrt' };
      await attachCard(client, emp.rows[0].id, body.cardUid, req.device!.id);
      await touchEmployee(client, emp.rows[0].id);
      const row = await client.query(`SELECT ${EMPLOYEE_COLUMNS} FROM employees e WHERE e.id = $1`, [emp.rows[0].id]);
      return { status: 200, employee: employeeDto(row.rows[0]) };
    });
    if (outcome.status !== 200) return res.status(outcome.status).json({ error: outcome.error });
    res.json(outcome.employee);
  }));

  // PIN setzen oder ändern. Wer es darf, belegt die aufgelegte Karte des Kontos;
  // eine bestehende PIN muss zusätzlich angegeben werden.
  device.post('/employees/:id/pin', wrap(async (req, res) => {
    const id = idParam(req);
    const body = SetPinSchema.parse(req.body);
    const outcome = await inTransaction(pool, async (client) => {
      const emp = await client.query(
        `SELECT e.id, e.pin_hash IS NOT NULL AS has_pin,
                EXISTS (SELECT 1 FROM cards c WHERE c.employee_id = e.id AND c.uid = $2) AS card_ok,
                (e.registered_by_device = $3 AND e.created_at > NOW() - INTERVAL '15 minutes') AS fresh
         FROM employees e WHERE e.id = $1 AND e.deleted_at IS NULL FOR UPDATE`,
        [id, body.cardUid ?? null, req.device!.id]
      );
      const row = emp.rows[0];
      if (!row) return { status: 404, error: 'Konto nicht gefunden' };
      // Erste PIN: nur mit der Karte des Kontos oder direkt nach der Registrierung an diesem Tablet.
      // Bestehende PIN ändern: mit der bisherigen PIN.
      if (!row.has_pin && !row.card_ok && !row.fresh) {
        return { status: 403, error: 'Zum Festlegen der PIN die eigene Karte auflegen' };
      }
      const pin = await checkPin(client, row.id, body.currentPin);
      if (pin === 'wrong') return { status: 403, error: 'Bisherige PIN falsch' };
      if (pin === 'locked') return { status: 423, error: 'Zu viele falsche PINs, Konto 15 Minuten gesperrt' };
      await client.query('UPDATE employees SET pin_hash = $2, pin_changed_at = NOW(), pin_failures = 0, pin_locked_until = NULL WHERE id = $1', [
        row.id,
        await hashPin(body.pin),
      ]);
      const updated = await client.query(`SELECT ${EMPLOYEE_COLUMNS} FROM employees e WHERE e.id = $1`, [row.id]);
      return { status: 200, employee: employeeDto(updated.rows[0]) };
    });
    if (outcome.status !== 200) return res.status(outcome.status).json({ error: outcome.error });
    res.json(outcome.employee);
  }));

  // Konto direkt auswählen (ohne Karte): bei Konten mit PIN nur mit PIN.
  device.post('/employees/:id/login', wrap(async (req, res) => {
    const id = idParam(req);
    const body = LoginSchema.parse(req.body ?? {});
    const outcome = await inTransaction(pool, async (client) => {
      const emp = await client.query('SELECT id FROM employees WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id]);
      if (!emp.rows[0]) return { status: 404, error: 'Konto nicht gefunden' };
      const pin = await checkPin(client, emp.rows[0].id, body.pin);
      if (pin === 'wrong') return { status: 403, error: 'PIN falsch' };
      if (pin === 'locked') return { status: 423, error: 'Zu viele falsche PINs, Konto 15 Minuten gesperrt' };
      const row = await client.query(`SELECT ${EMPLOYEE_COLUMNS} FROM employees e WHERE e.id = $1`, [emp.rows[0].id]);
      return { status: 200, employee: employeeDto(row.rows[0]) };
    });
    if (outcome.status !== 200) return res.status(outcome.status).json({ error: outcome.error });
    res.json(outcome.employee);
  }));

  // Selbstregistrierung am Tablet; eine gerade aufgelegte unbekannte Karte wird gleich verbunden.
  device.post('/employees', wrap(async (req, res) => {
    const body = RegisterSchema.parse(req.body);
    const employee = await inTransaction(pool, async (client) => {
      const { rows } = await client.query(
        'INSERT INTO employees (name, email, registered_by_device) VALUES ($1, $2, $3) RETURNING id',
        [body.name, body.email, req.device!.id]
      );
      if (body.cardUid) await attachCard(client, rows[0].id, body.cardUid, req.device!.id);
      const row = await client.query(`SELECT ${EMPLOYEE_COLUMNS} FROM employees e WHERE e.id = $1`, [rows[0].id]);
      return employeeDto(row.rows[0]);
    });
    res.status(201).json(employee);
  }));

  app.use('/api/device', device);
  // Alter Pfad aus der ersten Version der App.
  app.post('/api/sync', requireDevice(pool), wrap(async (req, res) => {
    const body = SyncRequestSchema.parse(req.body);
    res.json(await runSync(pool, req.device!.id, body));
  }));

  // ===== Admin =====
  const mailer = opts.mailer ?? new DisabledMailer();
  const publicUrl = (opts.publicUrl ?? 'http://localhost:3000').replace(/\/+$/, '');

  // ===== Produktbilder (öffentlich lesbar) =====
  app.use('/api/images', publicImageRouter(pool));

  // ===== Kundenseite =====
  app.use('/api/shop', requireCsrfHeader, shopRouter({ pool, mailer, publicUrl, limit: opts.loginLimit }));

  // Alles unter /api/admin; Anmeldung per Sitzung (Cookie), ändernde Anfragen brauchen X-Kiosk.
  app.use('/api/admin', requireCsrfHeader);
  app.use('/api/admin/auth', adminAuthRouter(pool, opts.adminToken, opts.loginLimit, mailer, publicUrl));
  const admin = express.Router();
  admin.use(requireAdminSession(pool));
  admin.use('/admin-users', adminUsersRouter(pool));
  admin.use(adminImageRouter(pool, opts.imager ?? null));

  // Kunden
  admin.get('/customers', wrap(async (req, res) => {
    const { limit, offset } = paging(req.query);
    const since = msParam(req.query.since);
    const { rows } = await pool.query(
      `${ADMIN_EMPLOYEE_SELECT} WHERE e.deleted_at IS NULL AND ($1::timestamptz IS NULL OR e.updated_at > $1)
       ORDER BY e.name LIMIT $2 OFFSET $3`,
      [since, limit, offset]
    );
    res.json(rows.map(adminEmployee));
  }));

  admin.post('/customers', wrap(async (req, res) => {
    const body = EmployeeCreateSchema.parse(req.body);
    const employee = await inTransaction(pool, async (client) => {
      const { rows } = await client.query('INSERT INTO employees (name, email) VALUES ($1, $2) RETURNING id', [
        body.name,
        body.email,
      ]);
      const id = rows[0].id;
      if (body.uid) await attachCard(client, id, body.uid);
      if (body.balanceCents !== 0) {
        // Startguthaben läuft als Buchung, damit der Kontostand nachvollziehbar bleibt.
        await client.query(
          `INSERT INTO transactions (employee_id, amount_cents, client_id, source, admin_user_id) VALUES ($1, $2, $3, 'admin', $4)`,
          [id, -body.balanceCents, `admin-${randomUUID()}`, req.adminUser!.id]
        );
        await refreshBalance(client, id);
      }
      const row = await client.query(`${ADMIN_EMPLOYEE_SELECT} WHERE e.id = $1`, [id]);
      return adminEmployee(row.rows[0]);
    });
    res.status(201).json(employee);
  }));

  admin.patch('/customers/:id', wrap(async (req, res) => {
    const id = idParam(req);
    if ('balanceCents' in (req.body ?? {})) {
      return res.status(400).json({ error: 'Guthaben nur über Aufladung ändern (POST /api/admin/customers/:uid/topup)' });
    }
    const body = EmployeeUpdateSchema.parse(req.body);
    const employee = await inTransaction(pool, async (client) => {
      const upd = await client.query(
        `UPDATE employees SET name = COALESCE($2, name),
           email = CASE WHEN $3::boolean THEN NULLIF($4, '') ELSE email END,
           email_conflict = CASE WHEN $3::boolean THEN NULL ELSE email_conflict END
         WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
        [id, body.name ?? null, body.email !== undefined, body.email ?? null]
      );
      if (!upd.rows[0]) throw new HttpError(404, 'Kunde nicht gefunden');
      if (body.uid !== undefined) {
        await client.query('DELETE FROM cards WHERE employee_id = $1 AND uid <> $2', [id, body.uid]);
        if (body.uid) {
          const own = await client.query('SELECT 1 FROM cards WHERE uid = $1 AND employee_id = $2', [body.uid, id]);
          if (!own.rows[0]) await attachCard(client, id, body.uid);
        }
      }
      const row = await client.query(`${ADMIN_EMPLOYEE_SELECT} WHERE e.id = $1`, [id]);
      return adminEmployee(row.rows[0]);
    });
    res.json(employee);
  }));

  admin.post('/customers/:id/cards', wrap(async (req, res) => {
    const id = idParam(req);
    const body = AddCardSchema.parse(req.body);
    const employee = await inTransaction(pool, async (client) => {
      const emp = await client.query('SELECT id FROM employees WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id]);
      if (!emp.rows[0]) throw new HttpError(404, 'Kunde nicht gefunden');
      await attachCard(client, id, body.uid);
      await touchEmployee(client, id);
      const row = await client.query(`${ADMIN_EMPLOYEE_SELECT} WHERE e.id = $1`, [id]);
      return adminEmployee(row.rows[0]);
    });
    res.status(201).json(employee);
  }));

  admin.delete('/cards/:uid', wrap(async (req, res) => {
    const uid = String(req.params.uid).toUpperCase();
    const { rows } = await pool.query('DELETE FROM cards WHERE uid = $1 RETURNING employee_id', [uid]);
    if (!rows[0]) return res.status(404).json({ error: 'Karte nicht gefunden' });
    await touchEmployee(pool, rows[0].employee_id);
    res.json({ success: true });
  }));

  // Active-Active: dieselbe Karte wurde auf zwei Knoten gleichzeitig verschiedenen Konten zugeordnet. Die frühere
  // Zuordnung hat gewonnen (replication.ts); die Hinweise zeigt die Verwaltung, bis ein Admin sie erledigt.
  admin.get('/card-conflicts', wrap(async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT k.id, k.uid, k.created_at,
              k.kept_employee_id, ke.name AS kept_name, (ke.deleted_at IS NOT NULL) AS kept_deleted,
              k.lost_employee_id, le.name AS lost_name, (le.deleted_at IS NOT NULL) AS lost_deleted,
              c.employee_id AS current_employee_id
         FROM card_conflicts k
         LEFT JOIN employees ke ON ke.id = k.kept_employee_id
         LEFT JOIN employees le ON le.id = k.lost_employee_id
         LEFT JOIN cards c ON c.uid = k.uid
        WHERE k.resolved_at IS NULL
        ORDER BY k.created_at, k.id`
    );
    res.json(rows.map((r) => ({
      id: Number(r.id),
      uid: r.uid,
      createdAt: r.created_at,
      kept: r.kept_employee_id == null ? null : { id: Number(r.kept_employee_id), name: r.kept_name, deleted: r.kept_deleted },
      lost: r.lost_employee_id == null ? null : { id: Number(r.lost_employee_id), name: r.lost_name, deleted: r.lost_deleted },
      currentEmployeeId: r.current_employee_id == null ? null : Number(r.current_employee_id),
    })));
  }));

  admin.post('/card-conflicts/:id/resolve', wrap(async (req, res) => {
    const id = idParam(req);
    const { rowCount } = await pool.query(
      'UPDATE card_conflicts SET resolved_at = NOW() WHERE id = $1 AND resolved_at IS NULL',
      [id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Hinweis nicht gefunden oder schon erledigt' });
    res.json({ success: true });
  }));

  // PIN vergessen: Admin entfernt sie, der Kunde kann am Tablet eine neue setzen.
  admin.delete('/customers/:id/pin', wrap(async (req, res) => {
    const id = idParam(req);
    const { rowCount } = await pool.query(
      'UPDATE employees SET pin_hash = NULL, pin_changed_at = NOW(), pin_failures = 0, pin_locked_until = NULL WHERE id = $1 AND deleted_at IS NULL',
      [id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Kunde nicht gefunden' });
    res.json({ success: true });
  }));

  admin.delete('/customers/:id', wrap(async (req, res) => {
    const id = idParam(req);
    // Karten werden frei und lassen sich einem anderen Konto zuordnen.
    const found = await inTransaction(pool, async (client) => {
      const { rowCount } = await client.query(
        'UPDATE employees SET deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL',
        [id]
      );
      if (rowCount) await client.query('DELETE FROM cards WHERE employee_id = $1', [id]);
      return Boolean(rowCount);
    });
    if (!found) return res.status(404).json({ error: 'Kunde nicht gefunden' });
    res.json({ success: true });
  }));

  async function topup(res: express.Response, adminId: number, employeeSql: string, key: string | number, body: z.infer<typeof TopupSchema>) {
    const clientId = body.clientId ?? `admin-${randomUUID()}`;
    const result = await inTransaction(pool, async (client) => {
      const emp = await client.query(employeeSql, [key]);
      if (!emp.rows[0]) return null;
      const ins = await client.query(
        `INSERT INTO transactions (employee_id, amount_cents, client_id, source, admin_user_id) VALUES ($1, $2, $3, 'admin', $4)
         ON CONFLICT (client_id) DO NOTHING RETURNING id`,
        [emp.rows[0].id, -body.amountCents, clientId, adminId]
      );
      const balance = await refreshBalance(client, emp.rows[0].id);
      return { balance, txId: ins.rows[0] ? Number(ins.rows[0].id) : null };
    });
    if (!result) return res.status(404).json({ success: false, error: 'Kunde nicht gefunden' });
    res.json({ success: true, newBalanceCents: result.balance, transactionId: result.txId });
  }

  admin.post('/customers/by-id/:id/topup', wrap(async (req, res) => {
    const id = idParam(req);
    await topup(res, req.adminUser!.id, 'SELECT id FROM employees WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', id, TopupSchema.parse(req.body));
  }));

  admin.post('/customers/:uid/topup', wrap(async (req, res) => {
    await topup(
      res,
      req.adminUser!.id,
      `SELECT e.id FROM employees e JOIN cards c ON c.employee_id = e.id
       WHERE c.uid = $1 AND e.deleted_at IS NULL FOR UPDATE OF e`,
      String(req.params.uid).toUpperCase(),
      TopupSchema.parse(req.body)
    );
  }));

  // Produkte
  admin.get('/products', wrap(async (req, res) => {
    const { limit, offset } = paging(req.query);
    const since = msParam(req.query.since);
    const { rows } = await pool.query(
      `${PRODUCT_SELECT}
       WHERE p.deleted_at IS NULL AND ($1::timestamptz IS NULL OR p.updated_at > $1)
       ORDER BY p.name LIMIT $2 OFFSET $3`,
      [since, limit, offset]
    );
    const inv = await getInventorySettings(pool);
    res.json(rows.map((r) => productDto(r, inv)));
  }));

  async function loadProduct(id: number) {
    const { rows } = await pool.query(`${PRODUCT_SELECT} WHERE p.id = $1`, [id]);
    return rows[0] ? productDto(rows[0], await getInventorySettings(pool)) : null;
  }

  async function checkCategory(categoryId: number | null | undefined) {
    if (categoryId == null) return;
    const { rows } = await pool.query('SELECT 1 FROM categories WHERE id = $1 AND deleted_at IS NULL', [categoryId]);
    if (!rows[0]) throw new HttpError(400, 'Kategorie gibt es nicht');
  }

  admin.post('/products', wrap(async (req, res) => {
    const body = ProductCreateSchema.and(CategoryRef).parse(req.body);
    await checkCategory(body.categoryId);
    const pricing = body.pricing ?? null;
    const rc = roundingColumns(body.rounding ?? { mode: 'global' });
    const rounding = effectiveRounding({ rounding_mode: rc[0], rounding_step: rc[1], rounding_minus: rc[2], rounding_down: rc[3] },
      (await getInventorySettings(pool)).rounding);
    const price = pricing ? priceFrom(pricing, rounding) : body.priceCents!;
    const { rows } = await pool.query(
      `INSERT INTO products (name, price_cents, category_id, purchase_price_cents, margin_kind, margin_value,
         tax_kind, tax_value, deposit_kind, deposit_value, rounding_mode, rounding_step, rounding_minus, rounding_down)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *`,
      [body.name, price, body.categoryId ?? null, ...pricingColumns(pricing), ...rc]
    );
    const newId = Number(rows[0].id);
    if (body.inherit) {
      await pool.query(
        'UPDATE products SET margin_inherit = $2, tax_inherit = $3, deposit_inherit = $4 WHERE id = $1',
        [newId, !!body.inherit.margin, !!body.inherit.tax, !!body.inherit.deposit]
      );
    }
    await applyDefaults(pool, [newId]); // erbende Aufschläge und Preis (mit Rundung) setzen
    await logManualCost(pool, newId, pricing?.purchasePriceCents, req.adminUser!.id);
    res.status(201).json(await loadProduct(newId));
  }));

  admin.patch('/products/:id', wrap(async (req, res) => {
    const id = idParam(req);
    const body = ProductUpdateSchema.merge(CategoryRef).parse(req.body);
    await checkCategory(body.categoryId);
    const cur = (await pool.query('SELECT * FROM products WHERE id = $1 AND deleted_at IS NULL', [id])).rows[0];
    if (!cur) return res.status(404).json({ error: 'Produkt nicht gefunden' });
    // Berechnung neu (pricing), entfernen (pricing: null) oder Festpreis (priceCents ohne pricing); sonst wie bisher.
    const setPricing = body.pricing !== undefined || body.priceCents !== undefined;
    const pricing = setPricing ? body.pricing ?? null : pricingFromRow(cur);
    const rc = body.rounding ? roundingColumns(body.rounding)
      : [cur.rounding_mode ?? 'global', cur.rounding_step, cur.rounding_minus ?? 0, !!cur.rounding_down];
    const rounding = effectiveRounding({ rounding_mode: rc[0], rounding_step: rc[1], rounding_minus: rc[2], rounding_down: rc[3] },
      (await getInventorySettings(pool)).rounding);
    // Berechneter Preis wird (neu) gerechnet - auch wenn sich nur die Rundung geändert hat
    const price = pricing ? priceFrom(pricing, rounding) : body.priceCents ?? Number(cur.price_cents);
    await pool.query(
      `UPDATE products SET name = COALESCE($2, name), price_cents = $3,
         category_id = CASE WHEN $4::boolean THEN $5::bigint ELSE category_id END,
         purchase_price_cents = $6, margin_kind = $7, margin_value = $8, tax_kind = $9, tax_value = $10,
         deposit_kind = $11, deposit_value = $12,
         rounding_mode = $13, rounding_step = $14, rounding_minus = $15, rounding_down = $16
       WHERE id = $1`,
      [id, body.name ?? null, price, body.categoryId !== undefined, body.categoryId ?? null, ...pricingColumns(pricing), ...rc]
    );
    if (body.inherit) {
      await pool.query(
        `UPDATE products SET margin_inherit = COALESCE($2, margin_inherit), tax_inherit = COALESCE($3, tax_inherit),
           deposit_inherit = COALESCE($4, deposit_inherit) WHERE id = $1`,
        [id, body.inherit.margin ?? null, body.inherit.tax ?? null, body.inherit.deposit ?? null]
      );
    }
    await applyDefaults(pool, [id]); // erbende Aufschläge und Preis neu (auch nach Kategoriewechsel)
    if (setPricing && body.pricing) await logManualCost(pool, id, body.pricing.purchasePriceCents, req.adminUser!.id);
    res.json(await loadProduct(id));
  }));

  // Nicht mehr im Sortiment: Tablets und Kundenseite zeigen es nicht mehr, die Verwaltung schon (wieder aufnehmbar)
  const DiscontinueSchema = z.object({ discontinued: z.boolean() });
  admin.put('/products/:id/discontinued', wrap(async (req, res) => {
    const id = idParam(req);
    const { discontinued } = DiscontinueSchema.parse(req.body);
    const { rowCount } = await pool.query(
      `UPDATE products SET discontinued_at = CASE WHEN $2::boolean THEN COALESCE(discontinued_at, NOW()) ELSE NULL END
       WHERE id = $1 AND deleted_at IS NULL`,
      [id, discontinued]
    );
    if (!rowCount) return res.status(404).json({ error: 'Produkt nicht gefunden' });
    res.json(await loadProduct(id));
  }));

  // Kategorien (Reihenfolge per sort_order, dann Name)
  const categoryDto = (c: Record<string, any>) => ({
    id: Number(c.id),
    name: c.name,
    sort_order: c.sort_order,
    product_count: Number(c.product_count ?? 0),
    image_url: imageUrl('categories', c.id, c.image_updated_at),
    image_variant: c.image_variant ?? null,
    updated_at: c.updated_at,
    // Standard-Aufschläge der Kategorie: inherit = wie global
    defaults: Object.fromEntries((['margin', 'tax', 'deposit'] as const).map((k) => [k, {
      inherit: c[`${k}_inherit`] !== false,
      value: c[`${k}_kind`] ? { kind: c[`${k}_kind`], value: Number(c[`${k}_value`]) } : null,
    }])),
  });
  async function saveCategoryDefaults(id: number, d: z.infer<typeof CategoryDefaultsSchema> | undefined) {
    if (!d) return;
    for (const k of ['margin', 'tax', 'deposit'] as const) {
      const v = d[k];
      if (!v) continue;
      await pool.query(
        `UPDATE categories SET ${k}_inherit = $2, ${k}_kind = $3, ${k}_value = $4 WHERE id = $1`,
        [id, v.inherit, v.inherit ? null : v.value?.kind ?? null, v.inherit ? null : v.value?.value ?? null]
      );
    }
    const prods = await pool.query('SELECT id FROM products WHERE category_id = $1 AND deleted_at IS NULL', [id]);
    if (prods.rows.length) await applyDefaults(pool, prods.rows.map((r) => Number(r.id)));
  }
  const CATEGORY_SELECT = `SELECT c.*, ci.updated_at AS image_updated_at, ci.variant AS image_variant,
      (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id AND p.deleted_at IS NULL) AS product_count
    FROM categories c LEFT JOIN category_images ci ON ci.category_id = c.id`;

  admin.get('/categories', wrap(async (_req, res) => {
    const { rows } = await pool.query(`${CATEGORY_SELECT} WHERE c.deleted_at IS NULL ORDER BY c.sort_order, lower(c.name)`);
    res.json(rows.map(categoryDto));
  }));

  admin.post('/categories', wrap(async (req, res) => {
    const body = CategoryCreateSchema.parse(req.body);
    const ins = await pool.query(
      `INSERT INTO categories (name, sort_order)
       VALUES ($1, COALESCE($2, (SELECT COALESCE(MAX(sort_order), 0) + 10 FROM categories WHERE deleted_at IS NULL)))
       ON CONFLICT DO NOTHING RETURNING id`,
      [body.name, body.sortOrder ?? null]
    );
    if (!ins.rows[0]) return res.status(409).json({ error: 'Diese Kategorie gibt es schon' });
    await saveCategoryDefaults(Number(ins.rows[0].id), body.defaults);
    const { rows } = await pool.query(`${CATEGORY_SELECT} WHERE c.id = $1`, [ins.rows[0].id]);
    res.status(201).json(categoryDto(rows[0]));
  }));

  admin.patch('/categories/:id', wrap(async (req, res) => {
    const id = idParam(req);
    const body = CategoryUpdateSchema.parse(req.body);
    const upd = await pool.query(
      `UPDATE categories SET name = COALESCE($2, name), sort_order = COALESCE($3, sort_order)
       WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
      [id, body.name ?? null, body.sortOrder ?? null]
    );
    if (!upd.rows[0]) return res.status(404).json({ error: 'Kategorie nicht gefunden' });
    await saveCategoryDefaults(id, body.defaults);
    const { rows } = await pool.query(`${CATEGORY_SELECT} WHERE c.id = $1`, [id]);
    res.json(categoryDto(rows[0]));
  }));

  // Löschen: Produkte bleiben, nur ohne Kategorie (und gelten als geändert, damit die Tablets es mitbekommen).
  admin.delete('/categories/:id', wrap(async (req, res) => {
    const id = idParam(req);
    const found = await inTransaction(pool, async (client) => {
      const { rowCount } = await client.query('UPDATE categories SET deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL', [id]);
      if (rowCount) await client.query('UPDATE products SET category_id = NULL WHERE category_id = $1', [id]);
      return Boolean(rowCount);
    });
    if (!found) return res.status(404).json({ error: 'Kategorie nicht gefunden' });
    await applyDefaults(pool); // Produkte ohne Kategorie erben jetzt global
    res.json({ success: true });
  }));

  admin.delete('/products/:id', wrap(async (req, res) => {
    const id = idParam(req);
    const { rowCount } = await pool.query(
      'UPDATE products SET deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL',
      [id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Produkt nicht gefunden' });
    res.json({ success: true });
  }));

  // ===== Einkäufe (Server 1.13) =====
  // Stückpreis oder Gesamtpreis der Position; der jeweils andere wird gerechnet.
  const PurchaseItemSchema = z
    .object({
      productId: z.number().int().positive(),
      quantity: z.number().int().min(1, 'Menge mindestens 1').max(100_000),
      unitCostCents: z.number().int().min(0).max(100_000_00).optional(),
      totalCents: z.number().int().min(0).max(100_000_000).optional(),
    })
    .refine((i) => i.unitCostCents != null || i.totalCents != null, { message: 'Stückpreis oder Gesamtpreis fehlt' });
  const PurchaseSchema = z.object({
    purchasedAt: z.number().int().positive().optional(), // ms; ohne = jetzt
    supplier: z.string().trim().max(120).nullable().optional(),
    note: z.string().trim().max(1000).nullable().optional(),
    items: z.array(PurchaseItemSchema).min(1, 'Mindestens eine Position').max(200),
    // wohin die Ware kommt: ins Lager (Standard) oder direkt in den Verkaufsraum
    target: z.enum(['storage', 'shelf']).default('storage'),
    clientId: z.string().min(8).max(64).optional(), // gleiche ID = derselbe Einkauf
  });

  const purchaseDto = (r: Record<string, any>) => ({
    id: Number(r.id),
    purchased_at: r.purchased_at,
    supplier: r.supplier,
    note: r.note,
    admin_username: r.admin_username,
    created_at: r.created_at,
    total_cents: (r.items ?? []).reduce((s: number, i: any) => s + Number(i.total_cents ?? 0), 0),
    items: (r.items ?? []).filter((i: any) => i.id != null).map((i: any) => ({
      ...i, id: Number(i.id), product_id: Number(i.product_id), unit_cost_cents: Number(i.unit_cost_cents), total_cents: Number(i.total_cents),
    })),
  });
  async function loadPurchase(id: number) {
    const { rows } = await pool.query(
      `SELECT pu.*, a.username AS admin_username,
         json_agg(json_build_object('id', i.id, 'product_id', i.product_id, 'product_name', p.name, 'quantity', i.quantity,
           'unit_cost_cents', i.unit_cost_cents, 'total_cents', i.total_cents) ORDER BY i.id) AS items
       FROM purchases pu
       LEFT JOIN admin_users a ON a.id = pu.admin_user_id
       LEFT JOIN purchase_items i ON i.purchase_id = pu.id
       LEFT JOIN products p ON p.id = i.product_id
       WHERE pu.id = $1 GROUP BY pu.id, a.username`,
      [id]
    );
    return rows[0] ? purchaseDto(rows[0]) : null;
  }

  admin.get('/purchases', wrap(async (req, res) => {
    const { limit, offset } = paging(req.query, 500);
    const productId = req.query.product_id ? Number(req.query.product_id) : null;
    const { rows } = await pool.query(
      `SELECT pu.*, a.username AS admin_username,
         json_agg(json_build_object('id', i.id, 'product_id', i.product_id, 'product_name', p.name, 'quantity', i.quantity,
           'unit_cost_cents', i.unit_cost_cents, 'total_cents', i.total_cents) ORDER BY i.id) AS items
       FROM purchases pu
       LEFT JOIN admin_users a ON a.id = pu.admin_user_id
       LEFT JOIN purchase_items i ON i.purchase_id = pu.id
       LEFT JOIN products p ON p.id = i.product_id
       WHERE ($3::bigint IS NULL OR EXISTS (SELECT 1 FROM purchase_items x WHERE x.purchase_id = pu.id AND x.product_id = $3))
       GROUP BY pu.id, a.username
       ORDER BY pu.purchased_at DESC, pu.id DESC LIMIT $1 OFFSET $2`,
      [limit, offset, productId]
    );
    res.json(rows.map(purchaseDto));
  }));

  /** Hinweise zu einer Position gegen den aktuellen Verkaufspreis des Produkts. */
  function purchaseWarning(product: Record<string, any>, unitCost: number, inv: InventorySettings) {
    const s = surchargesFromRow(product);
    const price = Number(product.price_cents);
    const parts = decomposePrice(price, s.tax, s.deposit);
    return {
      product_id: Number(product.id),
      product_name: product.name,
      unit_cost_cents: unitCost,
      price_cents: price,
      net_cents: parts.netCents,
      // Einkaufspreis über dem Verkaufspreis / über dem, was nach Pfand und Steuer bleibt
      exceeds_price: unitCost > price,
      loss: unitCost > parts.netCents,
      suggested_price_cents: suggestPrice(unitCost, product, inv.suggestMarginPct, inv.suggestRoundCents, inv.rounding),
    };
  }

  admin.post('/purchases', wrap(async (req, res) => {
    const body = PurchaseSchema.parse(req.body);
    const inv = await getInventorySettings(pool);
    const purchasedAt = body.purchasedAt ? new Date(Math.min(body.purchasedAt, Date.now() + 60_000)) : new Date();
    const out = await inTransaction(pool, async (client) => {
      const pu = await client.query<{ id: string }>(
        `INSERT INTO purchases (purchased_at, supplier, note, admin_user_id, client_id) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (client_id) DO NOTHING RETURNING id`,
        [purchasedAt, body.supplier || null, body.note || null, req.adminUser!.id, body.clientId ?? null]
      );
      if (!pu.rows[0]) { // schon gebucht (Wiederholung): den vorhandenen zurückgeben
        const old = await client.query<{ id: string }>('SELECT id FROM purchases WHERE client_id = $1', [body.clientId]);
        return { purchaseId: Number(old.rows[0].id), warnings: [] };
      }
      const purchaseId = Number(pu.rows[0].id);
      const warnings = [];
      for (const item of body.items) {
        const prod = await client.query('SELECT * FROM products WHERE id = $1 AND deleted_at IS NULL', [item.productId]);
        if (!prod.rows[0]) throw new HttpError(400, `Produkt ${item.productId} gibt es nicht`);
        const unit = item.unitCostCents ?? Math.round(item.totalCents! / item.quantity);
        const total = item.totalCents ?? unit * item.quantity;
        const it = await client.query<{ id: string }>(
          'INSERT INTO purchase_items (purchase_id, product_id, quantity, unit_cost_cents, total_cents) VALUES ($1, $2, $3, $4, $5) RETURNING id',
          [purchaseId, item.productId, item.quantity, unit, total]
        );
        const itemId = Number(it.rows[0].id);
        // Verlauf: zum Kaufdatum, damit ein nachgetragener alter Bon nicht die jüngere Kostenbasis überschreibt
        await client.query(
          "INSERT INTO product_cost_log (product_id, cost_cents, source, purchase_item_id, admin_user_id, created_at) VALUES ($1, $2, 'purchase', $3, $4, $5)",
          [item.productId, unit, itemId, req.adminUser!.id, purchasedAt]
        );
        await moveStock(client, item.productId, item.quantity, 'purchase', {
          purchaseItemId: itemId, adminUserId: req.adminUser!.id, shelfDelta: body.target === 'shelf' ? item.quantity : 0,
        });
        warnings.push(purchaseWarning(prod.rows[0], unit, inv));
      }
      return { purchaseId, warnings };
    });
    res.status(201).json({ purchase: await loadPurchase(out.purchaseId), warnings: out.warnings });
  }));

  // Einkauf löschen (z. B. vertippt): Bestand wieder abziehen, Verlaufseinträge fallen mit weg.
  admin.delete('/purchases/:id', wrap(async (req, res) => {
    const id = idParam(req);
    const found = await inTransaction(pool, async (client) => {
      const items = await client.query(
        `SELECT i.id, i.product_id, i.quantity FROM purchase_items i
         WHERE i.purchase_id = $1 FOR UPDATE`,
        [id]
      );
      const pu = await client.query('SELECT 1 FROM purchases WHERE id = $1', [id]);
      if (!pu.rows[0]) return false;
      for (const i of items.rows) {
        const counted = await client.query("SELECT 1 FROM stock_movements WHERE purchase_item_id = $1 AND reason = 'purchase'", [i.id]);
        if (counted.rows[0]) {
          await moveStock(client, Number(i.product_id), -Number(i.quantity), 'purchase_undo', {
            adminUserId: req.adminUser!.id, note: `Einkauf ${id} gelöscht`,
          });
        }
      }
      await client.query('DELETE FROM purchases WHERE id = $1', [id]);
      return true;
    });
    if (!found) return res.status(404).json({ error: 'Einkauf nicht gefunden' });
    res.json({ success: true });
  }));

  // Einkaufspreis-Verlauf eines Produkts
  admin.get('/products/:id/costs', wrap(async (req, res) => {
    const id = idParam(req);
    const { rows } = await pool.query(
      `SELECT l.id, l.cost_cents, l.source, l.created_at, a.username AS admin_username,
              pu.id AS purchase_id, pu.supplier, i.quantity
       FROM product_cost_log l
       LEFT JOIN admin_users a ON a.id = l.admin_user_id
       LEFT JOIN purchase_items i ON i.id = l.purchase_item_id
       LEFT JOIN purchases pu ON pu.id = i.purchase_id
       WHERE l.product_id = $1 ORDER BY l.created_at DESC, l.id DESC LIMIT 200`,
      [id]
    );
    res.json(rows.map(numberize));
  }));

  // ===== Lager und Inventur =====
  admin.get('/inventory', wrap(async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT p.id, p.name, p.category_id, p.stock, p.stock_shelf, p.stock_min, p.stock_alert_at, p.discontinued_at,
              (SELECT MAX(m.created_at) FROM stock_movements m WHERE m.product_id = p.id AND m.reason = 'count') AS last_count_at,
              (SELECT MAX(m.created_at) FROM stock_movements m WHERE m.product_id = p.id) AS last_movement_at,
              (SELECT COUNT(*) FROM transactions t WHERE t.product_id = p.id AND t.amount_cents >= 0 AND ${liveTransactionSql('t')}
                 AND t.created_at >= NOW() - INTERVAL '30 days') AS sold_30d
       FROM products p WHERE p.deleted_at IS NULL ORDER BY p.name`
    );
    res.json(rows.map((r) => ({
      id: Number(r.id), name: r.name, category_id: r.category_id == null ? null : Number(r.category_id),
      stock: r.stock == null ? null : Number(r.stock), stock_min: r.stock_min == null ? null : Number(r.stock_min),
      stock_shelf: r.stock == null ? null : Number(r.stock_shelf ?? 0),
      stock_storage: r.stock == null ? null : Number(r.stock) - Number(r.stock_shelf ?? 0),
      // Verkaufsraum leer, im Lager liegt noch etwas
      restock_needed: r.stock != null && Number(r.stock_shelf ?? 0) <= 0 && Number(r.stock) > 0,
      // Verkaufsraum leer: Tablets und Kundenseite zeigen es ausgegraut mit „Ausverkauft“
      sold_out: r.stock != null && Number(r.stock_shelf ?? 0) <= 0,
      discontinued: r.discontinued_at != null,
      stock_low: r.stock != null && r.stock_min != null && Number(r.stock) <= Number(r.stock_min),
      alert_sent_at: r.stock_alert_at, last_count_at: r.last_count_at, last_movement_at: r.last_movement_at,
      sold_30d: Number(r.sold_30d),
    })));
  }));

  const CountSchema = z.object({
    note: z.string().trim().max(500).nullable().optional(),
    // je Produkt die gezählte Menge im Verkaufsraum und im Lager
    items: z.array(z.object({
      productId: z.number().int().positive(),
      shelf: z.number().int().min(0).max(1_000_000),
      storage: z.number().int().min(0).max(1_000_000),
    })).min(1).max(1000),
  });
  admin.post('/inventory/count', wrap(async (req, res) => {
    const body = CountSchema.parse(req.body);
    const changes = await inTransaction(pool, async (client) => {
      const out = [];
      for (const i of body.items) {
        const r = await countStock(client, i.productId, i.shelf, i.storage, req.adminUser!.id, body.note || null);
        if (!r) throw new HttpError(400, `Produkt ${i.productId} gibt es nicht`);
        out.push({ productId: i.productId, ...r });
      }
      return out;
    });
    res.json({ success: true, changes });
  }));

  // Mindestbestand setzen (null = keine Meldung); tracked: false = Bestand nicht mehr führen
  const StockSettingSchema = z.object({
    stockMin: z.number().int().min(0).max(1_000_000).nullable().optional(),
    tracked: z.boolean().optional(),
  });
  admin.put('/inventory/:id', wrap(async (req, res) => {
    const id = idParam(req);
    const body = StockSettingSchema.parse(req.body);
    const found = await inTransaction(pool, async (client) => {
      const { rowCount } = await client.query(
        `UPDATE products SET stock_min = CASE WHEN $2::boolean THEN $3::int ELSE stock_min END
         WHERE id = $1 AND deleted_at IS NULL`,
        [id, body.stockMin !== undefined, body.stockMin ?? null]
      );
      if (!rowCount) return false;
      // Bestand nicht mehr führen: Gegenbewegung auf 0 (Bestand = Summe der Bewegungen)
      if (body.tracked === false) await untrackStock(client, id, req.adminUser!.id);
      return true;
    });
    if (!found) return res.status(404).json({ error: 'Produkt nicht gefunden' });
    res.json(await loadProduct(id));
  }));

  // Auffüllen: n Stück vom Lager in den Verkaufsraum (Gesamtbestand bleibt gleich)
  const RestockSchema = z.object({ quantity: z.number().int().min(1).max(1_000_000) });
  admin.post('/inventory/:id/restock', wrap(async (req, res) => {
    const id = idParam(req);
    const { quantity } = RestockSchema.parse(req.body);
    const err = await inTransaction(pool, async (client) => {
      const { rows } = await client.query('SELECT stock, stock_shelf FROM products WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id]);
      if (!rows[0]) return { status: 404, error: 'Produkt nicht gefunden' };
      if (rows[0].stock == null) return { status: 409, error: 'Für dieses Produkt wird noch kein Bestand geführt (erst zählen)' };
      const storage = Number(rows[0].stock) - Number(rows[0].stock_shelf ?? 0);
      if (quantity > storage) return { status: 400, error: `Im Lager sind nur ${storage} Stück` };
      await moveStock(client, id, 0, 'restock', { shelfDelta: quantity, adminUserId: req.adminUser!.id });
      return null;
    });
    if (err) return res.status(err.status).json({ error: err.error });
    res.json(await loadProduct(id));
  }));

  admin.get('/inventory/:id/movements', wrap(async (req, res) => {
    const id = idParam(req);
    const { rows } = await pool.query(
      `SELECT m.*, a.username AS admin_username, e.name AS customer_name, pu.supplier, pu.id AS purchase_id
       FROM stock_movements m
       LEFT JOIN admin_users a ON a.id = m.admin_user_id
       LEFT JOIN transactions t ON t.id = m.transaction_id
       LEFT JOIN employees e ON e.id = t.employee_id
       LEFT JOIN purchase_items i ON i.id = m.purchase_item_id
       LEFT JOIN purchases pu ON pu.id = i.purchase_id
       WHERE m.product_id = $1 ORDER BY m.created_at DESC, m.id DESC LIMIT 300`,
      [id]
    );
    res.json(rows.map(numberize));
  }));

  admin.get('/settings/inventory', wrap(async (_req, res) => {
    res.json(await getInventorySettings(pool));
  }));
  admin.put('/settings/inventory', wrap(async (req, res) => {
    const s = await setInventorySettings(pool, InventorySettingsSchema.parse(req.body));
    const repriced = await applyDefaults(pool); // Rundung kann sich geändert haben
    res.json({ ...s, repriced });
  }));

  // Globale Standard-Aufschläge (Marge, Steuer, Pfand) für Produkte, die erben
  admin.get('/settings/pricing-defaults', wrap(async (_req, res) => {
    res.json(await getPricingDefaults(pool));
  }));
  admin.put('/settings/pricing-defaults', wrap(async (req, res) => {
    const d = await setPricingDefaults(pool, PricingDefaultsSchema.parse(req.body));
    res.json({ ...d, repriced: await applyDefaults(pool) });
  }));



  // Buchungen
  admin.get('/transactions', wrap(async (req, res) => {
    const { limit, offset } = paging(req.query, 5000);
    const employeeId = req.query.employee_id ? Number(req.query.employee_id) : null;
    const employeeUid = req.query.employee_uid ? String(req.query.employee_uid).toUpperCase() : null;
    const { rows } = await pool.query(
      `SELECT t.*,
              json_build_object('id', e.id, 'name', e.name,
                'uid', (SELECT c.uid FROM cards c WHERE c.employee_id = e.id ORDER BY c.created_at LIMIT 1)) AS employees,
              CASE WHEN p.id IS NULL THEN NULL
                   ELSE json_build_object('id', p.id, 'name', p.name, 'price_cents', p.price_cents) END AS products,
              d.name AS device_name,
              a.username AS admin_username,
              s.created_at AS storno_at,
              sa.username AS storno_by_username
       FROM transactions t
       JOIN employees e ON e.id = t.employee_id
       LEFT JOIN products p ON p.id = t.product_id
       LEFT JOIN devices d ON d.id = t.device_id
       LEFT JOIN admin_users a ON a.id = t.admin_user_id
       LEFT JOIN transactions s ON s.reverses_id = t.id
       LEFT JOIN admin_users sa ON sa.id = s.admin_user_id
       WHERE t.reverses_id IS NULL -- Gegenbuchungen erscheinen nur als „storniert“ an der Buchung selbst
         AND ($1::bigint IS NULL OR t.employee_id = $1)
         AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM cards c WHERE c.employee_id = e.id AND c.uid = $2))
         AND ($3::timestamptz IS NULL OR t.created_at >= $3)
         AND ($4::timestamptz IS NULL OR t.created_at <= $4)
       ORDER BY t.created_at DESC LIMIT $5 OFFSET $6`,
      [employeeId, employeeUid, msParam(req.query.start), msParam(req.query.end), limit, offset]
    );
    // cancelled_at/cancelled_by_username wie bisher, aber aus der Gegenbuchung (die alte Spalte wird nicht mehr geschrieben)
    res.json(rows.map(({ storno_at, storno_by_username, cancelled_by: _, ...t }) =>
      numberize({ ...t, cancelled_at: storno_at, cancelled_by_username: storno_by_username })));
  }));

  // Verkauf von Hand nachtragen (z. B. Zettel bei technischen Problemen): bucht wie ein Kauf am Tablet
  // (Konto, Lager, Bausteine), Quelle 'manual', mit Admin und Vermerk. Je Stück eine Buchung wie im Warenkorb.
  admin.post('/transactions/manual', wrap(async (req, res) => {
    const body = ManualSaleSchema.parse(req.body);
    const soldAt = body.soldAt ? new Date(body.soldAt) : new Date();
    if (soldAt.getTime() > Date.now() + 5 * 60_000) throw new HttpError(400, 'Der Zeitpunkt liegt in der Zukunft');
    if (soldAt.getTime() < Date.now() - 366 * 86_400_000) throw new HttpError(400, 'Der Zeitpunkt liegt mehr als ein Jahr zurück');
    const note = `Von Hand nachgetragen${body.note ? `: ${body.note}` : ''}`;
    const out = await inTransaction(pool, async (client) => {
      const emp = await client.query('SELECT id FROM employees WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [body.employeeId]);
      if (!emp.rows[0]) throw new HttpError(404, 'Kunde nicht gefunden');
      let total = 0, count = 0;
      for (const [n, item] of body.items.entries()) {
        const prod = await client.query('SELECT price_cents FROM products WHERE id = $1 AND deleted_at IS NULL', [item.productId]);
        if (!prod.rows[0]) throw new HttpError(400, `Produkt ${item.productId} gibt es nicht`); // alles zurückrollen
        const price = item.priceCents ?? Number(prod.rows[0].price_cents);
        const parts = breakdownValues(await saleBreakdown(client, item.productId, price));
        for (let i = 0; i < item.quantity; i++) {
          const ins = await client.query(
            `INSERT INTO transactions (employee_id, product_id, amount_cents, client_id, source, admin_user_id, created_at,
               list_price_cents, cost_cents, deposit_cents, tax_cents, net_cents, profit_cents, note)
             VALUES ($1, $2, $3, $4, 'manual', $5, $6, $7, $8, $9, $10, $11, $12, $13)
             ON CONFLICT (client_id) DO NOTHING RETURNING id`,
            [body.employeeId, item.productId, price, `manual-${body.clientId}-${n}-${i}`, req.adminUser!.id, soldAt, ...parts, note]
          );
          total += price; count++; // auch bei Wiederholung: die Antwort beschreibt den ganzen Nachtrag
          if (!ins.rows[0]) continue; // schon gebucht (doppelt abgeschickt)
          await moveStock(client, item.productId, -1, 'sale', { transactionId: Number(ins.rows[0].id), adminUserId: req.adminUser!.id });
        }
      }
      return { count, total, balance: await refreshBalance(client, body.employeeId) };
    });
    res.status(201).json({ success: true, count: out.count, totalCents: out.total, newBalanceCents: out.balance });
  }));

  // Storno: Gegenbuchung mit umgekehrtem Betrag (Grundsatz 5.4, Buchungen werden nie geändert). Die Buchung bleibt
  // sichtbar (storniert), der Betrag geht aufs Konto zurück; beide zählen nirgends mehr.
  admin.post('/transactions/:id/cancel', wrap(async (req, res) => {
    const id = idParam(req);
    const out = await inTransaction(pool, async (client) => {
      const { rows } = await client.query('SELECT employee_id, product_id, amount_cents, reverses_id FROM transactions WHERE id = $1 FOR UPDATE', [id]);
      if (!rows[0]) return { status: 404, error: 'Buchung nicht gefunden' };
      if (rows[0].reverses_id != null) return { status: 400, error: 'Ein Storno kann nicht storniert werden' };
      const ins = await client.query(
        `INSERT INTO transactions (employee_id, product_id, amount_cents, client_id, source, admin_user_id, reverses_id, note)
         VALUES ($1, $2, $3, $4, 'storno', $5, $6, $7) ON CONFLICT DO NOTHING RETURNING id`,
        [rows[0].employee_id, rows[0].product_id, -Number(rows[0].amount_cents), `storno-${id}`, req.adminUser!.id, id, `Storno von Buchung ${id}`]
      );
      if (!ins.rows[0]) return { status: 409, error: 'Diese Buchung ist schon storniert' };
      // Storno eines Kaufs: das Stück kommt zurück ins Lager (nur bei gezählten Produkten)
      if (rows[0].product_id != null && Number(rows[0].amount_cents) >= 0) {
        await moveStock(client, Number(rows[0].product_id), 1, 'cancel', { transactionId: id, adminUserId: req.adminUser!.id });
      }
      // Kauf (positiv) zurückerstatten, Aufladung (negativ) wieder abziehen
      return { status: 200, balance: await refreshBalance(client, rows[0].employee_id) };
    });
    if (out.status !== 200) return res.status(out.status).json({ error: out.error });
    res.json({ success: true, newBalanceCents: out.balance });
  }));

  // Kennzahlen
  admin.get('/stats/dashboard', wrap(async (_req, res) => {
    const { rows } = await pool.query(`
      SELECT
        (SELECT COALESCE(SUM(t.amount_cents), 0) FROM transactions t
          WHERE t.amount_cents >= 0 AND t.product_id IS NOT NULL AND ${liveTransactionSql('t')} AND t.created_at >= date_trunc('day', NOW())) AS revenue_today,
        (SELECT COALESCE(SUM(balance_cents), 0) FROM employees WHERE deleted_at IS NULL) AS total_balance,
        (SELECT COUNT(*) FROM employees WHERE deleted_at IS NULL) AS active_employees,
        (SELECT COUNT(*) FROM products WHERE deleted_at IS NULL) AS total_products,
        (SELECT COUNT(*) FROM devices WHERE is_active
          AND (last_sync_at IS NULL OR last_sync_at < NOW() - INTERVAL '1 hour')) AS stale_devices`);
    const r = rows[0];
    const low = await pool.query(
      `SELECT id, name, stock, stock_min FROM products
       WHERE deleted_at IS NULL AND stock IS NOT NULL AND stock_min IS NOT NULL AND stock <= stock_min ORDER BY stock - stock_min, name`
    );
    res.json({
      totalRevenueTodayCents: Number(r.revenue_today),
      totalBalanceCents: Number(r.total_balance),
      activeEmployees: Number(r.active_employees),
      totalProducts: Number(r.total_products),
      // Ausstehende Buchungen liegen auf den Tablets; sichtbar sind nur Geräte ohne frischen Abgleich.
      pendingSyncCount: Number(r.stale_devices),
      lowStock: low.rows.map((x) => ({ id: Number(x.id), name: x.name, stock: Number(x.stock), stock_min: Number(x.stock_min) })),
    });
  }));

  // Tablets
  // Neueste App-Version zum Herunterladen; version null = keine bekannt.
  const latestApp = appReleaseSource(opts.appReleasesUrl === undefined ? DEFAULT_APP_RELEASES_URL : opts.appReleasesUrl);
  admin.get('/app-release', wrap(async (_req, res) => {
    res.json((await latestApp()) ?? { version: null, url: null, publishedAt: null });
  }));

  admin.get('/devices', wrap(async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT id, name, key_prefix, is_active, card_arrow, last_sync_at, created_at, updated_at
       FROM devices WHERE deleted_at IS NULL ORDER BY last_sync_at DESC NULLS LAST, id`
    );
    res.json(rows.map((d) => ({ ...numberize(d), device_id: String(d.id), api_key: d.key_prefix })));
  }));

  admin.post('/devices', wrap(async (req, res) => {
    const body = DeviceCreateSchema.parse(req.body);
    const key = newDeviceKey();
    const { rows } = await pool.query(
      `INSERT INTO devices (name, api_key_hash, key_prefix) VALUES ($1, $2, $3)
       RETURNING id, name, key_prefix, is_active, last_sync_at, created_at, updated_at`,
      [body.name, hashKey(key), key.slice(0, 8)]
    );
    // Der Schlüssel wird nur dieses eine Mal ausgegeben.
    res.status(201).json({ device: numberize(rows[0]), apiKey: key });
  }));

  admin.patch('/devices/:id', wrap(async (req, res) => {
    const id = idParam(req);
    const body = DeviceUpdateSchema.parse(req.body);
    const { rows } = await pool.query(
      `UPDATE devices SET name = COALESCE($2, name), is_active = COALESCE($3, is_active), card_arrow = COALESCE($4, card_arrow)
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING id, name, key_prefix, is_active, card_arrow, last_sync_at, created_at, updated_at`,
      [id, body.name ?? null, body.isActive ?? null, body.cardArrow ?? null]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Tablet nicht gefunden' });
    res.json(numberize(rows[0]));
  }));

  // Sortiment als Datei: Kategorien, Produkte, Bilder und Einstellungen. Import gleicht über den Namen ab (?overwrite=1: Vorhandenes überschreiben).
  admin.get('/sortiment/export', wrap(async (_req, res) => {
    const data = await exportSortiment(pool);
    res.setHeader('Content-Disposition', `attachment; filename="sortiment-${data.exportedAt.slice(0, 10)}.json"`);
    res.json(data);
  }));
  admin.post('/sortiment/import', express.json({ limit: '200mb' }), wrap(async (req, res) => {
    const data = SortimentSchema.parse(req.body);
    try {
      res.json(await inTransaction(pool, (client) => importSortiment(client, data, { overwrite: req.query.overwrite === '1' })));
    } catch (e) {
      if (e instanceof SortimentError) return res.status(409).json({ error: e.message });
      throw e;
    }
  }));

  admin.get('/settings/general', wrap(async (_req, res) => {
    res.json(await getGeneralSettings(pool));
  }));

  admin.put('/settings/general', wrap(async (req, res) => {
    res.json(await setGeneralSettings(pool, GeneralSettingsSchema.parse(req.body)));
  }));

  // Neuer Schlüssel für ein Gerät (verloren, weitergegeben): der alte gilt sofort nicht mehr.
  admin.post('/devices/:id/rotate-key', wrap(async (req, res) => {
    const id = idParam(req);
    const key = newDeviceKey();
    const { rows } = await pool.query(
      `UPDATE devices SET api_key_hash = $2, key_prefix = $3 WHERE id = $1 AND deleted_at IS NULL
       RETURNING id, name, key_prefix, is_active, last_sync_at, created_at, updated_at`,
      [id, hashKey(key), key.slice(0, 8)]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Gerät nicht gefunden' });
    res.json({ device: numberize(rows[0]), apiKey: key });
  }));

  // Löschen: Gerät verschwindet, Schlüssel wird ungültig; der Name bleibt für alte Buchungen und Abgleiche.
  admin.delete('/devices/:id', wrap(async (req, res) => {
    const id = idParam(req);
    const { rowCount } = await pool.query(
      `UPDATE devices SET deleted_at = NOW(), is_active = FALSE, api_key_hash = $2 WHERE id = $1 AND deleted_at IS NULL`,
      [id, hashKey(newDeviceKey())]
    );
    if (!rowCount) return res.status(404).json({ error: 'Gerät nicht gefunden' });
    res.json({ success: true });
  }));

  // Texte am Tablet (Bezeichnung der Karte); die Tablets holen sie mit jedem Abgleich.
  admin.get('/settings/tablet-texts', wrap(async (_req, res) => {
    res.json(await getTabletTexts(pool));
  }));

  admin.put('/settings/tablet-texts', wrap(async (req, res) => {
    res.json(await setTabletTexts(pool, TabletTextsSchema.parse(req.body)));
  }));

  // Zahlungsaufforderung: Einstellungen und Versand von Hand (alle im Minus oder ein Kunde).
  admin.get('/settings/reminders', wrap(async (_req, res) => {
    res.json({ ...(await getReminderSettings(pool)), mailFrom: opts.mailFrom ?? null });
  }));

  admin.put('/settings/reminders', wrap(async (req, res) => {
    res.json({ ...(await setReminderSettings(pool, ReminderSettingsSchema.parse(req.body))), mailFrom: opts.mailFrom ?? null });
  }));

  admin.post('/reminders/send', wrap(async (req, res) => {
    const body = z.object({ customerId: z.number().int().positive().optional() }).parse(req.body ?? {});
    if (body.customerId) {
      const { rows } = await pool.query('SELECT email, balance_cents FROM employees WHERE id = $1 AND deleted_at IS NULL', [body.customerId]);
      if (!rows[0]) return res.status(404).json({ error: 'Kunde nicht gefunden' });
      if (!rows[0].email) return res.status(400).json({ error: 'Der Kunde hat keine E-Mail-Adresse' });
      if (Number(rows[0].balance_cents) >= 0) return res.status(400).json({ error: 'Das Konto ist nicht im Minus' });
    }
    const result = await sendReminders(pool, mailer, publicUrl, { period: null, customerId: body.customerId, adminUserId: req.adminUser!.id });
    if (body.customerId && result.failed) return res.status(502).json({ error: 'Versand gescheitert', ...result });
    res.json(result);
  }));

  admin.get('/reminders', wrap(async (req, res) => {
    const { limit, offset } = paging(req.query, 500);
    const { rows } = await pool.query(
      `SELECT r.id, r.employee_id, e.name AS employee_name, r.period, r.balance_cents, r.sent_at, r.error, a.username AS admin_username
       FROM payment_reminders r JOIN employees e ON e.id = r.employee_id LEFT JOIN admin_users a ON a.id = r.admin_user_id
       ORDER BY r.sent_at DESC LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    res.json(rows.map(numberize));
  }));

  admin.get('/sync-logs', wrap(async (req, res) => {
    const { limit, offset } = paging(req.query);
    const deviceId = req.query.device_id ? Number(req.query.device_id) : null;
    const { rows } = await pool.query(
      `SELECT * FROM sync_logs WHERE ($1::bigint IS NULL OR device_id = $1)
       ORDER BY started_at DESC LIMIT $2 OFFSET $3`,
      [deviceId, limit, offset]
    );
    res.json(rows.map(numberize));
  }));

  if (opts.backup) admin.use(backupRouter(opts.backup));
  app.use('/api/admin', admin);

  // ===== Oberflächen: Verwaltung unter /admin, Kundenseite unter / =====
  if (opts.staticDir && fs.existsSync(path.join(opts.staticDir, 'admin', 'index.html'))) {
    const dir = opts.staticDir;
    const shop = fs.existsSync(path.join(dir, 'index.html'));
    app.use(express.static(dir, { index: false }));
    app.get(/^\/admin(\/.*)?$/, (_req, res) => res.sendFile(path.join(dir, 'admin', 'index.html')));
    // Bis 1.6 lag die Verwaltung unter /; alte Lesezeichen führen dorthin.
    for (const old of ['customers', 'employees', 'products', 'transactions', 'analytics', 'settings']) {
      app.get(`/${old}`, (req, res) => res.redirect(301, `/admin/${old === 'employees' ? 'customers' : old}${req.url.slice(old.length + 1)}`));
    }
    app.get(/^\/(?!api\/|health$).*/, (_req, res) =>
      shop ? res.sendFile(path.join(dir, 'index.html')) : res.redirect(302, '/admin/')
    );
  }

  app.use('/api', (_req, res) => res.status(404).json({ error: 'Nicht gefunden' }));

  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if ((err as { constraint?: string }).constraint === 'idx_employees_email') {
      return res.status(409).json({ error: 'Diese E-Mail-Adresse ist schon registriert' });
    }
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message });
    }
    if (err instanceof ReplicationError) {
      return res.status(422).json({ error: err.message });
    }
    if (err instanceof ClockDriftError) {
      return res.status(409).json({ error: 'Die Uhr des Tablets geht mehr als 5 Minuten vor', code: 'clock_drift' });
    }
    if (err instanceof z.ZodError) {
      return res.status(400).json({ error: 'Ungültige Eingabe', details: err.errors });
    }
    if (err instanceof SyntaxError && 'body' in err) {
      return res.status(400).json({ error: 'Ungültiges JSON' });
    }
    console.error(err);
    res.status(500).json({ error: 'Interner Fehler' });
  });

  return app;
}

// pg liefert BIGINT als String; die Oberfläche rechnet mit Zahlen.
const NUMERIC_KEYS = new Set([
  'id', 'employee_id', 'product_id', 'device_id', 'balance_cents', 'price_cents', 'amount_cents', 'admin_user_id', 'category_id', 'purchase_price_cents', 'margin_value', 'tax_value', 'deposit_value',
  'list_price_cents', 'cost_cents', 'deposit_cents', 'tax_cents', 'net_cents', 'profit_cents', 'purchase_id', 'unit_cost_cents', 'total_cents',
  'transaction_id', 'purchase_item_id', 'shelf_delta', 'shelf_after', 'stock_after', 'delta', 'quantity',
]);
function numberize<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = { ...row };
  for (const k of Object.keys(out)) {
    if (NUMERIC_KEYS.has(k) && typeof out[k] === 'string') out[k] = Number(out[k]);
  }
  return out as T;
}
