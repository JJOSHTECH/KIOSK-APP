// Verkaufspreis aus Einkaufspreis, Marge, Steuer und Pfand. Jeder Aufschlag als Betrag (Cent) oder Prozent
// (Hundertstel: 1900 = 19 %). Reihenfolge: Marge auf den Einkaufspreis, Steuer auf das Netto,
// Pfand auf den Preis davor (als Prozent selten, aber möglich). Gerundet wird nur am Ende, auf den Cent.
import { z } from 'zod';

export const Surcharge = z.object({
  kind: z.enum(['abs', 'pct']),
  value: z.number().int().min(0).max(100_000_00),
});
export type Surcharge = z.infer<typeof Surcharge>;

export const PricingSchema = z.object({
  purchasePriceCents: z.number().int().min(0).max(100_000_00),
  margin: Surcharge.nullable().optional(),
  tax: Surcharge.nullable().optional(),
  deposit: Surcharge.nullable().optional(),
});
export type Pricing = z.infer<typeof PricingSchema>;

const add = (base: number, s: Surcharge | null | undefined) => (!s ? 0 : s.kind === 'abs' ? s.value : (base * s.value) / 10000);

export function computePrice(p: Pricing) {
  const margin = add(p.purchasePriceCents, p.margin);
  const net = p.purchasePriceCents + margin;
  const tax = add(net, p.tax);
  const gross = net + tax;
  const deposit = add(gross, p.deposit);
  const total = Math.round(gross + deposit);
  return {
    purchaseCents: p.purchasePriceCents,
    marginCents: Math.round(margin),
    netCents: Math.round(net),
    taxCents: Math.round(tax),
    depositCents: Math.round(deposit),
    totalCents: total,
  };
}

/** Spalten in products aus einer Preisangabe (null = Festpreis, Spalten leeren). */
export function pricingColumns(p: Pricing | null) {
  return [
    p?.purchasePriceCents ?? null,
    p?.margin?.kind ?? null, p?.margin?.value ?? null,
    p?.tax?.kind ?? null, p?.tax?.value ?? null,
    p?.deposit?.kind ?? null, p?.deposit?.value ?? null,
  ];
}

/** Preisangabe aus einer Zeile von products (null = Festpreis). */
export function pricingFromRow(r: Record<string, any>): Pricing | null {
  if (r.purchase_price_cents == null) return null;
  const s = (kind: string | null, value: unknown): Surcharge | null => (kind ? { kind: kind as 'abs' | 'pct', value: Number(value) } : null);
  return {
    purchasePriceCents: Number(r.purchase_price_cents),
    margin: s(r.margin_kind, r.margin_value),
    tax: s(r.tax_kind, r.tax_value),
    deposit: s(r.deposit_kind, r.deposit_value),
  };
}

/**
 * Umkehrung von computePrice: aus einem Verkaufspreis Pfand, Steuer und Netto herausrechnen, mit den
 * Aufschlägen des Produkts. Ohne Aufschläge (Festpreis) ist alles Netto. Gerundet wird auf den Cent.
 */
export function decomposePrice(priceCents: number, tax?: Surcharge | null, deposit?: Surcharge | null) {
  const gross = !deposit ? priceCents : deposit.kind === 'abs' ? priceCents - deposit.value : priceCents / (1 + deposit.value / 10000);
  const net = !tax ? gross : tax.kind === 'abs' ? gross - tax.value : gross / (1 + tax.value / 10000);
  const depositCents = Math.round(priceCents - gross);
  const taxCents = Math.round(gross - net);
  return { depositCents, taxCents, netCents: priceCents - depositCents - taxCents };
}

/** Aufschläge eines Produkts aus seiner Zeile (auch wenn kein Einkaufspreis gesetzt ist). */
export function surchargesFromRow(r: Record<string, any>) {
  const s = (kind: string | null, value: unknown): Surcharge | null => (kind ? { kind: kind as 'abs' | 'pct', value: Number(value) } : null);
  return { margin: s(r.margin_kind, r.margin_value), tax: s(r.tax_kind, r.tax_value), deposit: s(r.deposit_kind, r.deposit_value) };
}

// ===== Rundung des Verkaufspreises (Server 1.15) =====
/**
 * Rundungsregel: auf ein Vielfaches von step Cent, minus `minus` Cent (Preis „endet auf …“).
 *   step 5        -> 1,44 € wird 1,45 €        step 10, minus 1  -> 1,49 €
 *   step 10       -> 1,50 €                    step 100, minus 1 -> 1,99 €
 *   step 100      -> 2,00 €
 * Standard ist aufrunden; down = true rundet auf den nächstgelegenen Wert (kann den Preis senken).
 */
export const RoundingSchema = z
  .object({
    step: z.number().int().min(1).max(10_000),
    minus: z.number().int().min(0).max(9_999).default(0),
    down: z.boolean().default(false),
  })
  .refine((r) => r.minus < r.step, { message: '„Endet auf“ muss kleiner als der Schritt sein' });
export type Rounding = z.infer<typeof RoundingSchema>;

export function roundPrice(cents: number, r: Rounding | null | undefined): number {
  if (!r || (r.step <= 1 && r.minus === 0)) return cents;
  const up = Math.ceil((cents + r.minus) / r.step) * r.step - r.minus;
  if (!r.down) return up;
  const nearest = Math.round((cents + r.minus) / r.step) * r.step - r.minus;
  return nearest > 0 ? nearest : up;
}

/** Je Produkt: rounding_mode 'global' (Standard) | 'off' | 'custom' mit eigenen Werten. */
export function effectiveRounding(r: Record<string, any>, global: Rounding | null | undefined): Rounding | null {
  const mode = r.rounding_mode ?? 'global';
  if (mode === 'off') return null;
  if (mode === 'custom') {
    return r.rounding_step ? { step: Number(r.rounding_step), minus: Number(r.rounding_minus ?? 0), down: !!r.rounding_down } : null;
  }
  return global ?? null;
}

/**
 * Preisvorschlag aus der Kostenbasis.
 * - Berechneter Preis (Produkt hat einen Einkaufspreis): genau der Preis, der mit diesem Einkaufspreis und den
 *   Aufschlägen des Produkts herauskommt - also das, was nach „Übernehmen“ gilt. Nicht gerundet, wie sonst auch.
 * - Festpreis: Kostenbasis plus Standard-Marge, gerundet nach der Rundungsregel des Produkts (bzw. global);
 *   ist keine aktiv, aufgerundet auf roundCents (0 = auf den Cent).
 */
export function suggestPrice(costCents: number, r: Record<string, any>, defaultMarginPct: number, roundCents: number, globalRounding?: Rounding | null) {
  const s = surchargesFromRow(r);
  const rounding = effectiveRounding(r, globalRounding);
  if (r.purchase_price_cents != null) {
    // genau der Preis, der nach „Übernehmen“ gilt - mit derselben Rundung wie der Preis selbst
    return roundPrice(computePrice({ purchasePriceCents: costCents, margin: s.margin, tax: s.tax, deposit: s.deposit }).totalCents, rounding);
  }
  const exact = computePrice({ purchasePriceCents: costCents, margin: { kind: 'pct', value: defaultMarginPct } }).totalCents;
  if (rounding) return Math.max(1, roundPrice(exact, rounding));
  const step = roundCents > 0 ? roundCents : 1;
  return Math.max(step, Math.ceil(exact / step) * step);
}
