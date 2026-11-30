// Preis aus Einkaufspreis, Marge, Steuer und Pfand; jeder Aufschlag als € oder %.
import { formatCurrency } from '@/lib/utils';
import { computePrice, roundPrice, roundingLabel, surchargeLabel, type Inherit, type PricingDefaults, type Pricing, type Rounding, type SurchargeKey, type SurchargeKind } from '@/lib/pricing';

// Eingabe als Text, damit Komma und leere Felder gehen; umgerechnet erst beim Speichern.
export interface PricingForm {
  purchase: string;
  margin: string; marginKind: SurchargeKind;
  tax: string; taxKind: SurchargeKind;
  deposit: string; depositKind: SurchargeKind;
}

export const EMPTY_PRICING: PricingForm = { purchase: '', margin: '', marginKind: 'pct', tax: '', taxKind: 'pct', deposit: '', depositKind: 'abs' };

const num = (s: string) => {
  const n = parseFloat(s.replace(',', '.'));
  return Number.isFinite(n) && n >= 0 ? n : null;
};
const fmt = (n: number) => String(Math.round(n * 100) / 100).replace('.', ',');

export function formFromPricing(p: Pricing | null | undefined): PricingForm {
  if (!p) return EMPTY_PRICING;
  const v = (s: Pricing['margin'], fallback: SurchargeKind) => ({ value: s ? fmt(s.value / 100) : '', kind: s?.kind ?? fallback });
  const m = v(p.margin, 'pct'), t = v(p.tax, 'pct'), d = v(p.deposit, 'abs');
  return { purchase: fmt(p.purchasePriceCents / 100), margin: m.value, marginKind: m.kind, tax: t.value, taxKind: t.kind, deposit: d.value, depositKind: d.kind };
}

/** null, solange der Einkaufspreis fehlt oder etwas nicht als Zahl lesbar ist. */
export function pricingFromForm(f: PricingForm): Pricing | null {
  const purchase = num(f.purchase);
  if (purchase === null) return null;
  const s = (value: string, kind: SurchargeKind) => {
    if (!value.trim()) return null;
    const n = num(value);
    return n === null ? undefined : { kind, value: Math.round(n * 100) }; // € -> Cent, % -> Hundertstel
  };
  const margin = s(f.margin, f.marginKind), tax = s(f.tax, f.taxKind), deposit = s(f.deposit, f.depositKind);
  if (margin === undefined || tax === undefined || deposit === undefined) return null;
  return { purchasePriceCents: Math.round(purchase * 100), margin, tax, deposit };
}

/** Geerbte Aufschläge durch den gültigen Standard ersetzen (Anzeige und Speichern rechnen mit demselben Formular). */
export function withInherit(f: PricingForm, inherit?: Inherit, defaults?: PricingDefaults): PricingForm {
  if (!inherit || !defaults) return f;
  const out = { ...f };
  for (const k of ['margin', 'tax', 'deposit'] as SurchargeKey[]) {
    if (!inherit[k]) continue;
    const s = defaults[k];
    out[k] = s ? fmt(s.value / 100) : '';
    out[`${k}Kind`] = s?.kind ?? (k === 'deposit' ? 'abs' : 'pct');
  }
  return out;
}

function Row({ label, value, kind, onValue, onKind, hint, inherited, onInherit, standard }: {
  label: string; value: string; kind?: SurchargeKind; onValue: (v: string) => void; onKind?: (k: SurchargeKind) => void; hint?: string;
  inherited?: boolean; onInherit?: (on: boolean) => void; standard?: string;
}) {
  return (
    <div>
      <label className="block text-sm font-medium text-kiosk-on-surface mb-1.5">{label}</label>
      {onInherit && (
        <label className="mb-1.5 flex items-center gap-1.5 text-xs text-kiosk-on-surface-variant" title={`Standard: ${standard}`}>
          <input type="checkbox" checked={!!inherited} onChange={(e) => onInherit(e.target.checked)} />
          Standard ({standard})
        </label>
      )}
      <div className="flex gap-2">
        <input className="input flex-1 disabled:opacity-60" inputMode="decimal" value={value} disabled={inherited}
          placeholder={kind === 'pct' ? '0' : '0,00'} onChange={(e) => onValue(e.target.value)} />
        {onKind && !inherited && (
          <div className="flex rounded-lg border border-kiosk-surface-variant overflow-hidden">
            {(['abs', 'pct'] as const).map((k) => (
              <button key={k} type="button" onClick={() => onKind(k)}
                className={kind === k ? 'px-3 bg-kiosk-primary text-white' : 'px-3 text-kiosk-on-surface-variant hover:text-white'}>
                {k === 'abs' ? '€' : '%'}
              </button>
            ))}
          </div>
        )}
        {!onKind && <span className="flex items-center px-3 text-kiosk-on-surface-variant">€</span>}
      </div>
      {hint && <p className="mt-1 text-xs text-kiosk-on-surface-variant">{hint}</p>}
    </div>
  );
}

export function PricingFields({ form: raw, onChange, rounding, inherit, defaults, onInherit }: {
  form: PricingForm; onChange: (f: PricingForm) => void; rounding?: Rounding | null;
  // Standard-Aufschläge: inherit je Aufschlag, defaults = gültiger Standard für die gewählte Kategorie
  inherit?: Inherit; defaults?: PricingDefaults; onInherit?: (i: Inherit) => void;
}) {
  const form = withInherit(raw, inherit, defaults);
  const set = (patch: Partial<PricingForm>) => onChange({ ...raw, ...patch });
  const std = (k: SurchargeKey) => onInherit && inherit && defaults ? {
    inherited: inherit[k],
    standard: surchargeLabel(defaults[k]),
    // beim Abschalten den Standard als Startwert übernehmen
    onInherit: (on: boolean) => { if (!on) onChange(withInherit(raw, { ...inherit, [k]: true }, defaults)); onInherit({ ...inherit, [k]: on }); },
  } : {};
  const p = pricingFromForm(form);
  const b = p ? computePrice(p) : null;
  const rounded = b ? roundPrice(b.totalCents, rounding) : null;
  return (
    <div className="space-y-3">
      <Row label="Einkaufspreis" value={form.purchase} onValue={(v) => set({ purchase: v })} />
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <Row label="Marge" {...std('margin')} value={form.margin} kind={form.marginKind} onValue={(v) => set({ margin: v })} onKind={(k) => set({ marginKind: k })} hint="auf den Einkaufspreis" />
        <Row label="Steuer" {...std('tax')} value={form.tax} kind={form.taxKind} onValue={(v) => set({ tax: v })} onKind={(k) => set({ taxKind: k })} hint="auf das Netto" />
        <Row label="Pfand" {...std('deposit')} value={form.deposit} kind={form.depositKind} onValue={(v) => set({ deposit: v })} onKind={(k) => set({ depositKind: k })} hint="obendrauf" />
      </div>
      {b ? (
        <div className="rounded-lg bg-kiosk-surface-variant/50 p-3 text-sm">
          <div className="flex justify-between"><span>Einkaufspreis</span><span>{formatCurrency(b.purchaseCents)}</span></div>
          {b.marginCents !== 0 && <div className="flex justify-between"><span>+ Marge</span><span>{formatCurrency(b.marginCents)}</span></div>}
          <div className="flex justify-between text-kiosk-on-surface-variant"><span>= Netto</span><span>{formatCurrency(b.netCents)}</span></div>
          {b.taxCents !== 0 && <div className="flex justify-between"><span>+ Steuer</span><span>{formatCurrency(b.taxCents)}</span></div>}
          {b.depositCents !== 0 && <div className="flex justify-between"><span>+ Pfand</span><span>{formatCurrency(b.depositCents)}</span></div>}
          {rounded !== null && rounded !== b.totalCents && (
            <div className="flex justify-between text-kiosk-on-surface-variant">
              <span>{rounded > b.totalCents ? '+' : '−'} Rundung ({roundingLabel(rounding)})</span>
              <span className={rounded < b.totalCents ? 'text-kiosk-secondary' : ''}>{formatCurrency(Math.abs(rounded - b.totalCents))}</span>
            </div>
          )}
          <div className="mt-1 flex justify-between border-t border-kiosk-surface-variant pt-1 font-semibold text-white">
            <span>Verkaufspreis</span><span className="text-kiosk-primary">{formatCurrency(rounded ?? b.totalCents)}</span>
          </div>
        </div>
      ) : (
        <p className="text-sm text-kiosk-on-surface-variant">Einkaufspreis eingeben, dann erscheint hier der Verkaufspreis.</p>
      )}
    </div>
  );
}
