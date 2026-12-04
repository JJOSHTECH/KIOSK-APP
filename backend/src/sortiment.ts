// Sortiment exportieren / importieren: Kategorien, Produkte (mit Bildern, Preisbausteinen, Rundung, Mindestbestand)
// und die Einstellungen, die zum Sortiment gehören. Für einen zweiten Server mit gleichem Angebot.
// Nicht dabei: Kunden, Admins, Geräte, Buchungen, Einkäufe, Kostenverlauf, Lagerbewegungen und Bestand (bleibt leer),
// die Empfänger der Bestandsmail (E-Mail-Adressen der Admins) und das Salz für E-Mail-Prüfsummen.
import { z } from 'zod';
import type { Pool, PoolClient } from 'pg';
import { applyDefaults, PricingDefaultsSchema } from './defaults.js';
import { InventorySettingsSchema } from './inventory.js';
import { ReminderSettingsSchema } from './reminders.js';
import { GeneralSettingsSchema, TabletTextsSchema } from './settings.js';

export const SORTIMENT_FORMAT = 'kiosk-sortiment';

const Kind = z.enum(['abs', 'pct']).nullable();
const Int = z.number().int();
const Surcharges = {
  margin_kind: Kind, margin_value: Int.nullable(), margin_inherit: z.boolean(),
  tax_kind: Kind, tax_value: Int.nullable(), tax_inherit: z.boolean(),
  deposit_kind: Kind, deposit_value: Int.nullable(), deposit_inherit: z.boolean(),
};
// Eigene Prüfung statt z.string().base64(): dessen Regex läuft bei Bildern von einigen MB über.
const B64 = z.string().max(30_000_000).refine((v) => v.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(v), 'kein Base64');
const Image = z.object({
  variant: z.enum(['styled', 'cutout', 'original']),
  original: B64, cutout: B64, styled: B64,
}).nullable();

const CategorySchema = z.object({
  ref: Int, name: z.string().trim().min(1).max(80), sort_order: Int, ...Surcharges, image: Image,
});
const ProductSchema = z.object({
  name: z.string().trim().min(1).max(255), price_cents: Int.min(0), category: Int.nullable(),
  purchase_price_cents: Int.nullable(), ...Surcharges,
  stock_min: Int.min(0).nullable(),
  rounding_mode: z.string().max(8), rounding_step: Int.min(1).nullable(), rounding_minus: Int.min(0), rounding_down: z.boolean(),
  discontinued: z.boolean(), image: Image,
});
export const SortimentSchema = z.object({
  format: z.literal(SORTIMENT_FORMAT),
  version: z.literal(1),
  exportedAt: z.string(),
  settings: z.object({
    general: GeneralSettingsSchema.optional(),
    pricing_defaults: PricingDefaultsSchema.optional(),
    tablet_texts: TabletTextsSchema.optional(),
    inventory: InventorySettingsSchema.optional(),
    reminders: ReminderSettingsSchema.optional(),
  }),
  categories: z.array(CategorySchema).max(1000),
  products: z.array(ProductSchema).max(10000),
});
export type Sortiment = z.infer<typeof SortimentSchema>;

const SURCHARGE_COLS = Object.keys(Surcharges);
const CAT_COLS = ['name', 'sort_order', ...SURCHARGE_COLS];
const PROD_COLS = ['name', 'price_cents', 'purchase_price_cents', ...SURCHARGE_COLS, 'stock_min',
  'rounding_mode', 'rounding_step', 'rounding_minus', 'rounding_down'];
const SETTING_KEYS = ['general', 'pricing_defaults', 'tablet_texts', 'inventory', 'reminders'] as const;

const num = (v: unknown) => (v == null ? null : Number(v));
const pick = (r: Record<string, any>, cols: string[]) =>
  Object.fromEntries(cols.map((c) => [c, typeof r[c] === 'string' && /_(cents|value)$/.test(c) ? num(r[c]) : r[c]]));
const image = (r: Record<string, any>) => (r.variant ? {
  variant: r.variant, original: r.original.toString('base64'), cutout: r.cutout.toString('base64'), styled: r.styled.toString('base64'),
} : null);

export async function exportSortiment(pool: Pool): Promise<Sortiment> {
  const settings: Record<string, unknown> = {};
  const { rows: set } = await pool.query('SELECT key, value FROM settings WHERE key = ANY($1)', [SETTING_KEYS]);
  for (const s of set) settings[s.key] = s.value;
  // Empfänger der Bestandsmail sind Adressen der Admins dieses Servers: nicht mitnehmen.
  if (settings.inventory) settings.inventory = { ...(settings.inventory as object), recipients: [] };

  const { rows: cats } = await pool.query(
    `SELECT c.*, i.variant, i.original, i.cutout, i.styled FROM categories c LEFT JOIN category_images i ON i.category_id = c.id
     WHERE c.deleted_at IS NULL ORDER BY c.sort_order, c.id`);
  const { rows: prods } = await pool.query(
    `SELECT p.*, i.variant, i.original, i.cutout, i.styled FROM products p LEFT JOIN product_images i ON i.product_id = p.id
     WHERE p.deleted_at IS NULL ORDER BY p.id`);
  const known = new Set(cats.map((c) => Number(c.id)));
  return {
    format: SORTIMENT_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: settings as Sortiment['settings'],
    categories: cats.map((c) => ({ ref: Number(c.id), ...pick(c, CAT_COLS), image: image(c) }) as Sortiment['categories'][number]),
    products: prods.map((p) => ({
      ...pick(p, PROD_COLS),
      category: p.category_id != null && known.has(Number(p.category_id)) ? Number(p.category_id) : null,
      discontinued: p.discontinued_at != null,
      image: image(p),
    }) as Sortiment['products'][number]),
  };
}

export class SortimentError extends Error {}

export interface ImportResult { added: number; restored: number; updated: number; unchanged: number; settings: boolean }
type Img = Sortiment['products'][number]['image'];

/**
 * Spielt ein Sortiment ein und gleicht dabei über den Namen (ohne Groß/Klein) mit dem vorhandenen ab:
 * - fehlt etwas: neu anlegen. Wurde es hier gelöscht: wiederherstellen (gleiche ID, Verlauf und Bestand bleiben)
 *   und mit den Werten aus der Datei füllen.
 * - gibt es es schon: lassen, nur eine fehlende Kategorie am Produkt wird ergänzt. Mit overwrite: Werte und Bild
 *   aus der Datei übernehmen.
 * - Einstellungen: nur mit overwrite oder wenn das Sortiment hier leer ist (neuer Server).
 * Bestand wird nie angefasst. Alles in einer Transaktion (client).
 */
export async function importSortiment(client: PoolClient, data: Sortiment, opts: { overwrite?: boolean } = {}): Promise<ImportResult> {
  const refs = new Set(data.categories.map((c) => c.ref));
  if (refs.size !== data.categories.length) throw new SortimentError('Kategorie doppelt in der Datei');
  for (const p of data.products) if (p.category != null && !refs.has(p.category)) throw new SortimentError(`Kategorie zu „${p.name}“ fehlt in der Datei`);
  const { rows: cnt } = await client.query(
    `SELECT (SELECT COUNT(*) FROM products WHERE deleted_at IS NULL) + (SELECT COUNT(*) FROM categories WHERE deleted_at IS NULL) AS n`);
  const empty = Number(cnt[0].n) === 0;
  const r: ImportResult = { added: 0, restored: 0, updated: 0, unchanged: 0, settings: false };

  if (opts.overwrite || empty) {
    for (const key of SETTING_KEYS) {
      const value = data.settings[key];
      if (value === undefined) continue;
      await client.query(
        `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [key, JSON.stringify(key === 'inventory' ? { ...value, recipients: [] } : value)]);
      r.settings = true;
    }
  }

  /** Vorhandene Zeile zum Namen: aktive vor gelöschten, sonst die zuletzt gelöschte. */
  const find = async (table: string, name: string) => (await client.query(
    `SELECT id, deleted_at, ${table === 'products' ? 'category_id' : 'NULL AS category_id'} FROM ${table}
     WHERE lower(name) = lower($1) ORDER BY deleted_at IS NOT NULL, deleted_at DESC, id LIMIT 1`, [name])).rows[0];
  const write = async (table: string, cols: string[], row: Record<string, unknown>, extra: Record<string, unknown>, id?: number) => {
    const all = [...cols, ...Object.keys(extra)];
    const vals = [...cols.map((c) => row[c]), ...Object.values(extra)];
    if (id == null) {
      const ins = await client.query(
        `INSERT INTO ${table} (${all.join(', ')}) VALUES (${all.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, vals);
      return Number(ins.rows[0].id);
    }
    await client.query(`UPDATE ${table} SET ${all.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...vals]);
    return id;
  };
  const saveImage = async (table: string, key: string, id: number, img: Img) => {
    if (!img) return;
    await client.query(
      `INSERT INTO ${table} (${key}, original, cutout, styled, variant) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (${key}) DO UPDATE SET original = EXCLUDED.original, cutout = EXCLUDED.cutout,
         styled = EXCLUDED.styled, variant = EXCLUDED.variant, updated_at = NOW()`,
      [id, Buffer.from(img.original, 'base64'), Buffer.from(img.cutout, 'base64'), Buffer.from(img.styled, 'base64'), img.variant]);
  };
  /** Ein Eintrag: anlegen, wiederherstellen, überschreiben oder lassen. Liefert die ID. */
  const one = async (table: 'categories' | 'products', cols: string[], row: Record<string, any>, extra: Record<string, unknown>,
    image: Img, fillCategory: number | null = null) => {
    const [imgTable, imgKey] = table === 'products' ? ['product_images', 'product_id'] : ['category_images', 'category_id'];
    const cur = await find(table, row.name);
    if (!cur) {
      const id = await write(table, cols, row, extra);
      await saveImage(imgTable, imgKey, id, image);
      r.added++;
      return id;
    }
    const id = Number(cur.id);
    if (cur.deleted_at || opts.overwrite) {
      await write(table, cols, row, { ...extra, deleted_at: null }, id);
      await saveImage(imgTable, imgKey, id, image);
      if (cur.deleted_at) r.restored++; else r.updated++;
    } else if (fillCategory != null && cur.category_id == null) {
      await client.query('UPDATE products SET category_id = $2 WHERE id = $1', [id, fillCategory]);
      r.updated++;
    } else r.unchanged++;
    return id;
  };

  const catIds = new Map<number, number>();
  for (const c of data.categories) catIds.set(c.ref, await one('categories', CAT_COLS, c, {}, c.image));
  const prodIds: number[] = [];
  for (const p of data.products) {
    const categoryId = p.category == null ? null : catIds.get(p.category)!;
    prodIds.push(await one('products', PROD_COLS, p, {
      category_id: categoryId,
      discontinued_at: p.discontinued ? new Date() : null,
    }, p.image, categoryId));
  }
  if (prodIds.length) await applyDefaults(client, prodIds); // Preise mit den gültigen Standards nachrechnen
  return r;
}
