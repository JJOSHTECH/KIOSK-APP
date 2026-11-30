// Ein Aufschlag als Text (Komma erlaubt, leer = keiner) mit Umschalter € / %.
import type { Surcharge, SurchargeKind } from '@/lib/pricing';

export interface SurchargeText { value: string; kind: SurchargeKind }

export const textFromSurcharge = (s: Surcharge | null | undefined, fallback: SurchargeKind): SurchargeText =>
  ({ value: s ? String(s.value / 100).replace('.', ',') : '', kind: s?.kind ?? fallback });

/** null = leer (kein Aufschlag), undefined = nicht lesbar */
export function surchargeFromText(t: SurchargeText): Surcharge | null | undefined {
  if (!t.value.trim()) return null;
  const n = parseFloat(t.value.replace(',', '.'));
  if (!Number.isFinite(n) || n < 0 || n > 100000) return undefined;
  return { kind: t.kind, value: Math.round(n * 100) };
}

export function SurchargeInput({ label, text, onChange, disabled, hint }: {
  label: string; text: SurchargeText; onChange: (t: SurchargeText) => void; disabled?: boolean; hint?: string;
}) {
  const bad = surchargeFromText(text) === undefined;
  return (
    <div>
      <label className="block text-sm font-medium text-kiosk-on-surface mb-1.5">{label}</label>
      <div className="flex gap-2">
        <input className="input flex-1 disabled:opacity-60" inputMode="decimal" value={text.value} disabled={disabled}
          placeholder="keiner" onChange={(e) => onChange({ ...text, value: e.target.value })} />
        <div className="flex rounded-lg border border-kiosk-surface-variant overflow-hidden">
          {(['abs', 'pct'] as const).map((k) => (
            <button key={k} type="button" disabled={disabled} onClick={() => onChange({ ...text, kind: k })}
              className={text.kind === k ? 'px-3 bg-kiosk-primary text-white' : 'px-3 text-kiosk-on-surface-variant hover:text-white'}>
              {k === 'abs' ? '€' : '%'}
            </button>
          ))}
        </div>
      </div>
      {bad ? <p className="mt-1 text-xs text-red-400">Bitte eine Zahl eingeben</p>
        : hint && <p className="mt-1 text-xs text-kiosk-on-surface-variant">{hint}</p>}
    </div>
  );
}
