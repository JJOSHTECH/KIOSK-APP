// Gleiche Rechnung wie backend/src/pricing.ts (Vorschau in der Verwaltung; maßgeblich rechnet der Server).
export type SurchargeKind = 'abs' | 'pct';
export interface Surcharge { kind: SurchargeKind; value: number } // abs: Cent, pct: Hundertstel-Prozent
export interface Pricing {
  purchasePriceCents: number;
  margin?: Surcharge | null;
  tax?: Surcharge | null;
  deposit?: Surcharge | null;
}

const add = (base: number, s?: Surcharge | null) => (!s ? 0 : s.kind === 'abs' ? s.value : (base * s.value) / 10000);

export function computePrice(p: Pricing) {
  const margin = add(p.purchasePriceCents, p.margin);
  const net = p.purchasePriceCents + margin;
  const tax = add(net, p.tax);
  const gross = net + tax;
  const deposit = add(gross, p.deposit);
  return {
    purchaseCents: p.purchasePriceCents,
    marginCents: Math.round(margin),
    netCents: Math.round(net),
    taxCents: Math.round(tax),
    depositCents: Math.round(deposit),
    totalCents: Math.round(gross + deposit),
  };
}

/** Umkehrung: was vom Verkaufspreis nach Pfand und Steuer netto bleibt (wie backend/src/pricing.ts). */
export function decomposePrice(priceCents: number, tax?: Surcharge | null, deposit?: Surcharge | null) {
  const gross = !deposit ? priceCents : deposit.kind === 'abs' ? priceCents - deposit.value : priceCents / (1 + deposit.value / 10000);
  const net = !tax ? gross : tax.kind === 'abs' ? gross - tax.value : gross / (1 + tax.value / 10000);
  const depositCents = Math.round(priceCents - gross);
  const taxCents = Math.round(gross - net);
  return { depositCents, taxCents, netCents: priceCents - depositCents - taxCents };
}

// ===== Rundung (wie backend/src/pricing.ts) =====
export interface Rounding { step: number; minus: number; down: boolean }
export type ProductRounding = { mode: 'global' } | { mode: 'off' } | { mode: 'custom'; rule: Rounding };

export function roundPrice(cents: number, r: Rounding | null | undefined): number {
  if (!r || (r.step <= 1 && r.minus === 0)) return cents;
  const up = Math.ceil((cents + r.minus) / r.step) * r.step - r.minus;
  if (!r.down) return up;
  const nearest = Math.round((cents + r.minus) / r.step) * r.step - r.minus;
  return nearest > 0 ? nearest : up;
}

export function effectiveRounding(r: ProductRounding, global: Rounding | null | undefined): Rounding | null {
  return r.mode === 'off' ? null : r.mode === 'custom' ? r.rule : global ?? null;
}

/** Auswahl in Produkt und Einstellungen; das Beispiel zeigt, was aus 1,44 € wird. */
export const ROUNDING_PRESETS: Array<{ key: string; label: string; step: number; minus: number }> = [
  { key: '5', label: 'auf 5 ct', step: 5, minus: 0 },
  { key: '10', label: 'auf 10 ct', step: 10, minus: 0 },
  { key: '10-1', label: 'endet auf 9 ct', step: 10, minus: 1 },
  { key: '50', label: 'auf 50 ct', step: 50, minus: 0 },
  { key: '100-1', label: 'endet auf 99 ct', step: 100, minus: 1 },
  { key: '100', label: 'auf volle Euro', step: 100, minus: 0 },
];
export const presetKey = (r: Rounding | null | undefined) =>
  ROUNDING_PRESETS.find((p) => r && p.step === r.step && p.minus === r.minus)?.key ?? '';
export function roundingLabel(r: Rounding | null | undefined): string {
  if (!r) return 'keine Rundung';
  const p = ROUNDING_PRESETS.find((x) => x.step === r.step && x.minus === r.minus);
  return `${p ? p.label : `auf ${r.step} ct − ${r.minus} ct`}${r.down ? ', auch abrunden' : ''}`;
}

// ===== Standard-Aufschläge: global -> Kategorie -> Produkt (wie backend/src/defaults.ts) =====
export type SurchargeKey = 'margin' | 'tax' | 'deposit';
export const SURCHARGE_KEYS: SurchargeKey[] = ['margin', 'tax', 'deposit'];
export const SURCHARGE_LABEL: Record<SurchargeKey, string> = { margin: 'Marge', tax: 'Steuer', deposit: 'Pfand' };
export type PricingDefaults = Record<SurchargeKey, Surcharge | null>;
export type Inherit = Record<SurchargeKey, boolean>;
export interface CategoryDefault { inherit: boolean; value: Surcharge | null }
export type CategoryDefaults = Record<SurchargeKey, CategoryDefault>;

/** Gültiger Standard für ein Produkt in dieser Kategorie (oder ohne Kategorie: global). */
export function defaultFor(k: SurchargeKey, global: PricingDefaults | null | undefined, cat?: { defaults?: CategoryDefaults } | null): Surcharge | null {
  const d = cat?.defaults?.[k];
  if (d && !d.inherit) return d.value;
  return global?.[k] ?? null;
}

export function surchargeLabel(s: Surcharge | null | undefined): string {
  if (!s) return 'keiner';
  const n = (s.value / 100).toLocaleString('de-DE', { maximumFractionDigits: 2 });
  return s.kind === 'pct' ? `${n} %` : `${n} €`;
}
