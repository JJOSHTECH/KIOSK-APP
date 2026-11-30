// Einkäufe, Kostenbasis, Bausteine je Buchung und Lager (Server 1.13).
//
// Kostenbasis eines Produkts = jüngster Eintrag in product_cost_log (Einkauf oder von Hand gesetzt), sonst
// products.purchase_price_cents, sonst unbekannt. Daraus: Gewinn je Stück, Verlust-Hinweis, Preisvorschlag
// und die Bausteine, die mit jeder Buchung gespeichert werden.
import { z } from 'zod';
import type { Pool, PoolClient } from 'pg';
import { RoundingSchema } from './pricing.js';
import { decomposePrice, surchargesFromRow } from './pricing.js';
import type { Mailer } from './mail.js';
import { vergleicheDe } from './lokal.js';
import { getGeneralSettings } from './settings.js';

type Db = Pool | PoolClient;

// ===== Einstellungen =====
export const InventorySettingsSchema = z.object({
  // Mail bei niedrigem Bestand (je Produkt einmal, bis der Bestand wieder über dem Mindestbestand liegt)
  lowStockAlerts: z.boolean().default(true),
  // Empfänger; leer = alle aktiven Admins mit E-Mail
  recipients: z.array(z.string().trim().email('Ungültige E-Mail-Adresse').max(320)).max(10).default([]),
  // Preisvorschlag für Produkte ohne eigene Marge (Festpreis): Marge in Hundertstel-Prozent (2000 = 20 %)
  suggestMarginPct: z.number().int().min(0).max(100_000).default(2000),
  // Vorschlag aufrunden auf ein Vielfaches davon (Cent); 0 = auf den Cent genau. Nur, solange keine Rundung aktiv ist.
  suggestRoundCents: z.number().int().min(0).max(100).default(10),
  // Globale Rundung berechneter Verkaufspreise (Server 1.15); null = aus. Gilt für Produkte mit „wie global“.
  rounding: RoundingSchema.nullable().default(null),
});
export type InventorySettings = z.infer<typeof InventorySettingsSchema>;
export const DEFAULT_INVENTORY: InventorySettings = { lowStockAlerts: true, recipients: [], suggestMarginPct: 2000, suggestRoundCents: 10, rounding: null };

export async function getInventorySettings(db: Db): Promise<InventorySettings> {
  const { rows } = await db.query<{ value: unknown }>("SELECT value FROM settings WHERE key = 'inventory'");
  const parsed = InventorySettingsSchema.safeParse(rows[0]?.value ?? {});
  return parsed.success ? parsed.data : DEFAULT_INVENTORY;
}

export async function setInventorySettings(db: Db, s: InventorySettings): Promise<InventorySettings> {
  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ('inventory', $1, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(s)]
  );
  return s;
}

// ===== Kostenbasis =====
/** SQL-Ausdruck: Kostenbasis eines Produkts p (jüngster Verlaufseintrag, sonst Einkaufspreis). */
export const COST_BASIS_SQL = `COALESCE(
  (SELECT l.cost_cents FROM product_cost_log l WHERE l.product_id = p.id ORDER BY l.created_at DESC, l.id DESC LIMIT 1),
  p.purchase_price_cents)`;

export async function costBasis(db: Db, productId: number): Promise<number | null> {
  const { rows } = await db.query(`SELECT ${COST_BASIS_SQL} AS cost FROM products p WHERE p.id = $1`, [productId]);
  return rows[0]?.cost == null ? null : Number(rows[0].cost);
}

/** Einkaufspreis von Hand geändert: in den Verlauf (nur wenn er sich von der Kostenbasis unterscheidet). */
export async function logManualCost(db: Db, productId: number, costCents: number | null | undefined, adminUserId: number | null) {
  if (costCents == null) return;
  const current = await costBasis(db, productId);
  const { rows } = await db.query('SELECT 1 FROM product_cost_log WHERE product_id = $1 LIMIT 1', [productId]);
  if (current === costCents && rows[0]) return;
  await db.query(
    "INSERT INTO product_cost_log (product_id, cost_cents, source, admin_user_id) VALUES ($1, $2, 'manual', $3)",
    [productId, costCents, adminUserId]
  );
}

// ===== Angebot: Sortiment und „ausverkauft“ =====
/**
 * Im Sortiment: wird an Tablets und Kundenseite angeboten. „Nicht mehr im Sortiment“ (discontinued_at) blendet ein
 * Produkt dort aus; die Verwaltung zeigt es weiter (JJOSHTECH 08.11.2026).
 */
export const listedSql = (a = 'p') => `(${a}.discontinued_at IS NULL)`;
/**
 * Ausverkauft: Bestand wird geführt und der Verkaufsraum ist leer. Tablets und Kundenseite zeigen es ausgegraut mit
 * „Ausverkauft“, kaufen geht trotzdem - vielleicht liegt doch noch eins da (JJOSHTECH 08.11.2026).
 */
export const soldOutSql = (a = 'p') => `(${a}.stock IS NOT NULL AND COALESCE(${a}.stock_shelf, 0) <= 0)`;

/** Vermerk für eine Buchung, wenn das Produkt beim Kauf laut Bestand ausverkauft war (vor dem Abbuchen prüfen). */
export async function soldOutNote(db: Db, productId: number | null): Promise<string | null> {
  if (productId == null) return null;
  const { rows } = await db.query(`SELECT name, ${soldOutSql('products')} AS sold_out FROM products WHERE id = $1`, [productId]);
  return rows[0]?.sold_out ? `Gekauft trotz ausverkauftem Produkt ${rows[0].name}` : null;
}

// ===== Bausteine je Buchung =====
export interface SaleBreakdown {
  list_price_cents: number | null;
  cost_cents: number | null;
  deposit_cents: number | null;
  tax_cents: number | null;
  net_cents: number | null;
  profit_cents: number | null;
}
export const BREAKDOWN_COLUMNS = ['list_price_cents', 'cost_cents', 'deposit_cents', 'tax_cents', 'net_cents', 'profit_cents'] as const;

/** Bausteine eines Kaufs über amountCents: Pfand und Steuer nach den Aufschlägen des Produkts, Gewinn gegen die Kostenbasis. */
export async function saleBreakdown(db: Db, productId: number | null, amountCents: number): Promise<SaleBreakdown> {
  const empty: SaleBreakdown = { list_price_cents: null, cost_cents: null, deposit_cents: null, tax_cents: null, net_cents: null, profit_cents: null };
  if (productId == null || amountCents <= 0) return empty;
  const { rows } = await db.query(`SELECT p.*, ${COST_BASIS_SQL} AS cost_basis FROM products p WHERE p.id = $1`, [productId]);
  const r = rows[0];
  if (!r) return empty;
  const s = surchargesFromRow(r);
  const d = decomposePrice(amountCents, s.tax, s.deposit);
  const cost = r.cost_basis == null ? null : Number(r.cost_basis);
  return {
    list_price_cents: Number(r.price_cents),
    cost_cents: cost,
    deposit_cents: d.depositCents,
    tax_cents: d.taxCents,
    net_cents: d.netCents,
    profit_cents: cost == null ? null : d.netCents - cost,
  };
}

export const breakdownValues = (b: SaleBreakdown) => BREAKDOWN_COLUMNS.map((c) => b[c]);

// ===== Lager =====
// Bestand aus den Lagerbewegungen (Betriebsmodi-Konzept, Grundsatz 5.5, Abschnitt 2b): Gesamtbestand = Summe von
// delta, Verkaufsraum = Summe von shelf_delta. products.stock/stock_shelf sind nur Zwischenspeicher; stock NULL heißt
// weiterhin „Bestand wird nicht geführt“. Wird die Führung beendet, bringt eine Bewegung 'untrack' die Summen auf 0,
// damit eine spätere Zählung wieder bei 0 beginnt.
export type StockReason = 'sale' | 'cancel' | 'purchase' | 'purchase_undo' | 'count' | 'restock' | 'untrack' | 'ausgleich';

/** SQL-Ausdrücke: berechneter Gesamtbestand bzw. Verkaufsraum des Produkts `productId` (Spalte oder Parameter). */
export const computedStockSql = (productId: string) =>
  `COALESCE((SELECT SUM(m.delta) FROM stock_movements m WHERE m.product_id = ${productId}), 0)`;
export const computedShelfSql = (productId: string) =>
  `COALESCE((SELECT SUM(m.shelf_delta) FROM stock_movements m WHERE m.product_id = ${productId}), 0)`;

/**
 * Sperrt das Produkt und liefert, ob der Bestand geführt wird, und die berechneten Summen. Sperre in eigener
 * Anweisung: So sieht die Summe danach auch Bewegungen gleichzeitiger, inzwischen festgeschriebener Transaktionen.
 */
async function lockStock(db: Db, productId: number) {
  const lock = await db.query<{ stock: number | null }>('SELECT stock FROM products WHERE id = $1 FOR UPDATE', [productId]);
  if (!lock.rows[0]) return null;
  const { rows } = await db.query<{ stock: string; shelf: string }>(
    `SELECT ${computedStockSql('$1')} AS stock, ${computedShelfSql('$1')} AS shelf`, [productId]
  );
  return { tracked: lock.rows[0].stock != null, stock: Number(rows[0].stock), shelf: Number(rows[0].shelf) };
}

/** Setzt den Zwischenspeicher auf die Summen der Bewegungen (nur bei geführtem Bestand). */
async function refreshStock(db: Db, productId: number) {
  await db.query(
    `UPDATE products p SET stock = ${computedStockSql('p.id')}, stock_shelf = ${computedShelfSql('p.id')}
     WHERE p.id = $1 AND p.stock IS NOT NULL`, [productId]
  );
}

/**
 * Bestand ändern = Bewegung hinzufügen. delta = gesamt, shelfDelta = Verkaufsraum (Standard: Verkauf und
 * Storno betreffen den Verkaufsraum, alles andere das Lager). Der Verkaufsraum bleibt zwischen 0 und dem Gesamtbestand:
 * wird verkauft, obwohl er laut Zählung leer ist, geht es eben vom Lager ab (die Bewegung hält den echten Anteil fest).
 * Nicht gezählte Produkte (stock NULL) bleiben unberührt, außer beim Einkauf: dann beginnt die Bestandsführung.
 */
export async function moveStock(
  db: Db,
  productId: number,
  delta: number,
  reason: StockReason,
  refs: { transactionId?: number | null; purchaseItemId?: number | null; adminUserId?: number | null; note?: string | null; shelfDelta?: number } = {}
): Promise<{ stock: number; shelf: number } | null> {
  const cur = await lockStock(db, productId);
  if (!cur) return null;
  if (!cur.tracked && reason !== 'purchase') return null;
  const shelfDelta = refs.shelfDelta ?? (reason === 'sale' || reason === 'cancel' ? delta : 0);
  const stock = cur.stock + delta;
  const shelf = Math.min(Math.max(cur.shelf + shelfDelta, 0), Math.max(stock, 0));
  if (!cur.tracked) await db.query('UPDATE products SET stock = 0, stock_shelf = 0 WHERE id = $1', [productId]);
  await db.query(
    `INSERT INTO stock_movements (product_id, delta, stock_after, shelf_delta, shelf_after, reason, transaction_id, purchase_item_id, admin_user_id, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [productId, delta, stock, shelf - cur.shelf, shelf, reason, refs.transactionId ?? null, refs.purchaseItemId ?? null,
     refs.adminUserId ?? null, refs.note ?? (cur.tracked ? null : 'Bestand wird ab diesem Einkauf geführt')]
  );
  await refreshStock(db, productId);
  return { stock, shelf };
}

/** Inventur: gezählte Mengen im Verkaufsraum und im Lager setzen (Bewegung = Unterschied zum bisherigen Stand). */
export async function countStock(db: Db, productId: number, shelf: number, storage: number, adminUserId: number | null, note: string | null) {
  const cur = await lockStock(db, productId);
  if (!cur) return null;
  const before = cur.tracked ? cur.stock : null;
  const total = shelf + storage;
  if (!cur.tracked) await db.query('UPDATE products SET stock = 0, stock_shelf = 0 WHERE id = $1', [productId]);
  await db.query(
    `INSERT INTO stock_movements (product_id, delta, stock_after, shelf_delta, shelf_after, reason, admin_user_id, note)
     VALUES ($1, $2, $3, $4, $5, 'count', $6, $7)`,
    [productId, total - cur.stock, total, shelf - cur.shelf, shelf, adminUserId, note ?? (before == null ? 'Erste Zählung' : null)]
  );
  await refreshStock(db, productId);
  return { before, after: total, shelf, storage };
}

/** Bestand nicht mehr führen: Gegenbewegung auf 0, dann stock NULL. Liefert false, wenn es das Produkt nicht gibt. */
export async function untrackStock(db: Db, productId: number, adminUserId: number | null): Promise<boolean> {
  const cur = await lockStock(db, productId);
  if (!cur) return false;
  if (cur.stock !== 0 || cur.shelf !== 0) {
    await db.query(
      `INSERT INTO stock_movements (product_id, delta, stock_after, shelf_delta, shelf_after, reason, admin_user_id, note)
       VALUES ($1, $2, 0, $3, 0, 'untrack', $4, 'Bestand wird nicht mehr geführt')`,
      [productId, -cur.stock, -cur.shelf, adminUserId]
    );
  }
  await db.query('UPDATE products SET stock = NULL, stock_shelf = NULL, stock_alert_at = NULL WHERE id = $1', [productId]);
  return true;
}

/**
 * Für den Abgleich (Betriebsmodi 3b): Zwischenspeicher allein aus den Bewegungen. Geführt ist der Bestand, wenn die
 * letzte Bewegung nicht 'untrack' ist; nur für Produkte aufrufen, für die gerade Bewegungen angekommen sind.
 */
export async function refreshStockFromMovements(db: Db, productId: number) {
  await db.query('SELECT 1 FROM products WHERE id = $1 FOR UPDATE', [productId]);
  await db.query(
    `UPDATE products p SET
       stock = CASE WHEN t.tracked THEN ${computedStockSql('p.id')} END,
       stock_shelf = CASE WHEN t.tracked THEN ${computedShelfSql('p.id')} END,
       stock_alert_at = CASE WHEN t.tracked THEN p.stock_alert_at END
     FROM (SELECT COALESCE((SELECT m.reason <> 'untrack' FROM stock_movements m WHERE m.product_id = $1
                            ORDER BY m.created_at DESC, m.id DESC LIMIT 1), FALSE) AS tracked) t
     WHERE p.id = $1`, [productId]
  );
}

/** Produkte, deren Zwischenspeicher nicht zu den Bewegungen passt (sollte leer sein). Nicht geführt = Summe 0. */
export async function stockMismatches(db: Db) {
  const { rows } = await db.query<{ id: string; stock: number | null; shelf: number | null; computed: string; computed_shelf: string }>(
    `SELECT p.id, p.stock, p.stock_shelf AS shelf, ${computedStockSql('p.id')} AS computed, ${computedShelfSql('p.id')} AS computed_shelf
     FROM products p
     WHERE COALESCE(p.stock, 0) <> ${computedStockSql('p.id')} OR COALESCE(p.stock_shelf, 0) <> ${computedShelfSql('p.id')}
     ORDER BY p.id`
  );
  return rows.map((r) => ({ id: Number(r.id), stock: r.stock, shelf: r.shelf, computed: Number(r.computed), computedShelf: Number(r.computed_shelf) }));
}

// ===== Meldung bei niedrigem Bestand =====
/**
 * Verschickt eine Mail für alle Produkte, deren Bestand den Mindestbestand erreicht oder unterschritten hat
 * und für die noch keine Meldung ging; setzt die Marke zurück, wenn der Bestand wieder darüber liegt.
 */
export async function checkLowStock(pool: Pool, mailer: Mailer, publicUrl: string): Promise<{ sent: number; products: string[] }> {
  await pool.query('UPDATE products SET stock_alert_at = NULL WHERE stock_alert_at IS NOT NULL AND (stock_min IS NULL OR stock IS NULL OR stock > stock_min)');
  const settings = await getInventorySettings(pool);
  if (!settings.lowStockAlerts) return { sent: 0, products: [] };
  let to = settings.recipients;
  if (!to.length) {
    const admins = await pool.query("SELECT email FROM admin_users WHERE is_active AND email IS NOT NULL AND email <> ''");
    to = admins.rows.map((a) => a.email);
  }
  if (!to.length) return { sent: 0, products: [] };
  // Atomar beanspruchen: laufen zwei Prüfungen gleichzeitig, meldet jede nur die Produkte, die sie selbst markiert hat.
  const { rows } = await pool.query(
    `UPDATE products SET stock_alert_at = NOW()
     WHERE deleted_at IS NULL AND stock IS NOT NULL AND stock_min IS NOT NULL AND stock <= stock_min AND stock_alert_at IS NULL
     RETURNING id, name, stock, stock_min`
  );
  if (!rows.length) return { sent: 0, products: [] };
  rows.sort((x, y) => vergleicheDe(String(x.name), String(y.name)));
  const { kioskName } = await getGeneralSettings(pool);
  const lines = rows.map((r) => `- ${r.name}: noch ${r.stock} (Mindestbestand ${r.stock_min})`);
  const text = [
    `Hallo,`,
    ``,
    `bei ${kioskName} wird der Bestand knapp:`,
    ``,
    ...lines,
    ``,
    `Lager: ${publicUrl.replace(/\/$/, '')}/admin/inventory`,
    ``,
    `Diese Meldung kommt je Produkt einmal und erst wieder, wenn der Bestand dazwischen über dem Mindestbestand lag.`,
  ].join('\n');
  try {
    for (const addr of to) {
      await mailer.send({ to: addr, subject: `${kioskName}: Bestand niedrig (${rows.length} ${rows.length === 1 ? 'Produkt' : 'Produkte'})`, text });
    }
  } catch (err) {
    // Versand gescheitert: Markierung zurück, beim nächsten Lauf neu versuchen
    await pool.query('UPDATE products SET stock_alert_at = NULL WHERE id = ANY($1::bigint[])', [rows.map((r) => r.id)]);
    throw err;
  }
  return { sent: to.length, products: rows.map((r) => r.name) };
}

/** Prüft alle 5 Minuten (Verkäufe vom Tablet kommen beim Abgleich, ohne eigenen Anlass für eine Prüfung). */
export function startLowStockScheduler(pool: Pool, mailer: Mailer, publicUrl: string) {
  const run = () =>
    checkLowStock(pool, mailer, publicUrl).catch((err) => console.error('Bestandsmeldung fehlgeschlagen:', (err as Error).message));
  setTimeout(run, 30_000);
  return setInterval(run, 5 * 60_000);
}

