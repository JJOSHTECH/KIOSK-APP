// Standard-Aufschläge (Marge, Steuer, Pfand): global -> Kategorie -> Produkt (Server 1.15).
//
// Am Produkt stehen in margin_*/tax_*/deposit_* immer die gerade gültigen Werte. Erbt ein Produkt (*_inherit), setzt
// applyDefaults sie aus der Kategorie bzw. global neu und rechnet berechnete Preise (inkl. Rundung) nach. So bleiben
// Gewinnrechnung, Vorschlag und Bausteine je Buchung unverändert: sie lesen einfach die Spalten des Produkts.
import { z } from 'zod';
import type { Pool, PoolClient } from 'pg';
import { computePrice, effectiveRounding, pricingFromRow, roundPrice, type Surcharge, Surcharge as SurchargeSchema } from './pricing.js';
import { getInventorySettings } from './inventory.js';

type Db = Pool | PoolClient;
export const KINDS = ['margin', 'tax', 'deposit'] as const;
export type Kind = (typeof KINDS)[number];

export const PricingDefaultsSchema = z.object({
  margin: SurchargeSchema.nullable().default(null),
  tax: SurchargeSchema.nullable().default(null),
  deposit: SurchargeSchema.nullable().default(null),
});
export type PricingDefaults = z.infer<typeof PricingDefaultsSchema>;

export async function getPricingDefaults(db: Db): Promise<PricingDefaults> {
  const { rows } = await db.query<{ value: unknown }>("SELECT value FROM settings WHERE key = 'pricing_defaults'");
  const parsed = PricingDefaultsSchema.safeParse(rows[0]?.value ?? {});
  return parsed.success ? parsed.data : { margin: null, tax: null, deposit: null };
}

export async function setPricingDefaults(db: Db, d: PricingDefaults) {
  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ('pricing_defaults', $1, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(d)]
  );
  return d;
}

const own = (r: Record<string, any>, k: Kind): Surcharge | null =>
  r[`${k}_kind`] ? { kind: r[`${k}_kind`], value: Number(r[`${k}_value`]) } : null;

/** Gültiger Standard für eine Kategorie (oder global, ohne Kategorie). */
export function categoryDefault(cat: Record<string, any> | null | undefined, global: PricingDefaults, k: Kind): Surcharge | null {
  if (cat && !cat[`${k}_inherit`]) return own(cat, k);
  return global[k];
}

/**
 * Erbende Aufschläge der Produkte neu setzen und berechnete Preise nachrechnen (mit Rundung).
 * productIds = nur diese, sonst alle. Liefert die Zahl der Produkte, deren Preis sich geändert hat.
 */
export async function applyDefaults(db: Db, productIds?: number[]): Promise<number> {
  const global = await getPricingDefaults(db);
  const inv = await getInventorySettings(db);
  const { rows } = await db.query(
    `SELECT p.*, row_to_json(c.*) AS cat FROM products p LEFT JOIN categories c ON c.id = p.category_id AND c.deleted_at IS NULL
     WHERE p.deleted_at IS NULL AND ($1::bigint[] IS NULL OR p.id = ANY($1::bigint[]))
       AND (p.margin_inherit OR p.tax_inherit OR p.deposit_inherit OR p.purchase_price_cents IS NOT NULL)`,
    [productIds ?? null]
  );
  let changed = 0;
  for (const r of rows) {
    const next: Record<string, any> = { ...r };
    for (const k of KINDS) {
      if (!r[`${k}_inherit`]) continue;
      const s = categoryDefault(r.cat, global, k);
      next[`${k}_kind`] = s?.kind ?? null;
      next[`${k}_value`] = s?.value ?? null;
    }
    const pricing = pricingFromRow(next);
    const price = pricing ? roundPrice(computePrice(pricing).totalCents, effectiveRounding(next, inv.rounding)) : Number(r.price_cents);
    const sameSurcharges = KINDS.every((k) => (r[`${k}_kind`] ?? null) === (next[`${k}_kind`] ?? null)
      && (r[`${k}_value`] == null ? null : Number(r[`${k}_value`])) === (next[`${k}_value`] == null ? null : Number(next[`${k}_value`])));
    if (sameSurcharges && price === Number(r.price_cents)) continue;
    if (price <= 0) continue; // ein Standard darf keinen Preis von 0 erzeugen; dann bleibt der alte
    await db.query(
      `UPDATE products SET margin_kind = $2, margin_value = $3, tax_kind = $4, tax_value = $5,
         deposit_kind = $6, deposit_value = $7, price_cents = $8 WHERE id = $1`,
      [r.id, next.margin_kind, next.margin_value, next.tax_kind, next.tax_value, next.deposit_kind, next.deposit_value, price]
    );
    if (price !== Number(r.price_cents)) changed++;
  }
  return changed;
}
