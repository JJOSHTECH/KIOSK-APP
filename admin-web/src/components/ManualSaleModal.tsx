// Verkauf von Hand nachtragen (z. B. Zettel, als das Tablet nicht ging). Bucht wie ein Kauf: Konto, Lager, Bausteine.
// Die Buchungen sind in den Transaktionen als „Von Hand nachgetragen“ markiert.
import { useMemo, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { api } from '@/lib/api';
import { formatCurrency, generateClientId } from '@/lib/utils';
import type { Employee, Product } from '@/types';

interface Row { productId: string; quantity: string; price: string } // price leer = aktueller Preis
const emptyRow = (): Row => ({ productId: '', quantity: '1', price: '' });
// datetime-local in Ortszeit, jetzt
const nowLocal = () => { const d = new Date(); d.setSeconds(0, 0); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
const euroToCents = (s: string) => { const n = parseFloat(s.replace(',', '.')); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null; };

export function ManualSaleModal({ isOpen, onClose, onDone, employees, products }: {
  isOpen: boolean; onClose: () => void; onDone: (msg: string) => void; employees: Employee[]; products: Product[];
}) {
  const [employeeId, setEmployeeId] = useState('');
  const [when, setWhen] = useState(nowLocal);
  const [rows, setRows] = useState<Row[]>([emptyRow()]);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // eine ID je geöffnetem Dialog: doppelt abgeschickt bucht nicht doppelt
  const [clientId, setClientId] = useState(generateClientId);

  const reset = () => { setEmployeeId(''); setWhen(nowLocal()); setRows([emptyRow()]); setNote(''); setError(null); setClientId(generateClientId()); };
  const close = () => { reset(); onClose(); };

  const productById = useMemo(() => new Map(products.map((p) => [String(p.id), p])), [products]);
  const lines = rows.map((r) => {
    const p = productById.get(r.productId);
    const qty = /^\d+$/.test(r.quantity) ? Number(r.quantity) : 0;
    const custom = r.price.trim() ? euroToCents(r.price) : undefined; // null = unlesbar
    const unit = custom ?? p?.price_cents ?? 0;
    return { r, p, qty, custom, unit, ok: !!p && qty >= 1 && qty <= 100 && custom !== null };
  });
  const filled = lines.filter((l) => l.r.productId);
  const total = filled.reduce((s, l) => s + l.qty * l.unit, 0);
  const soldAt = new Date(when).getTime();
  const whenOk = Number.isFinite(soldAt) && soldAt <= Date.now() + 5 * 60000;
  const employee = employees.find((e) => String(e.id) === employeeId);
  const ok = !!employee && filled.length > 0 && filled.every((l) => l.ok) && whenOk;

  const set = (i: number, patch: Partial<Row>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!ok) return;
    setBusy(true); setError(null);
    try {
      const out = await api.addManualSale({
        employeeId: Number(employeeId), soldAt, note: note.trim() || undefined, clientId,
        items: filled.map((l) => ({ productId: l.p!.id, quantity: l.qty, ...(l.custom != null ? { priceCents: l.custom } : {}) })),
      });
      onDone(`${out.count} ${out.count === 1 ? 'Kauf' : 'Käufe'} über ${formatCurrency(out.totalCents)} für ${employee!.name} nachgetragen`);
      close();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal isOpen={isOpen} onClose={close} title="Verkauf von Hand nachtragen" size="lg">
      <form className="space-y-4" onSubmit={submit}>
        <p className="text-sm text-kiosk-on-surface-variant">
          Für Käufe, die wegen technischer Probleme auf einem Zettel standen. Der Betrag geht vom Konto ab, der Bestand wird
          abgezogen, und die Buchung ist in den Transaktionen als <b>„Von Hand nachgetragen“</b> markiert.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-sm font-medium text-kiosk-on-surface mb-1.5">Kunde</label>
            <select className="input" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)} required>
              <option value="">Kunde wählen …</option>
              {[...employees].sort((a, b) => a.name.localeCompare(b.name, 'de')).map((e) => (
                <option key={e.id} value={e.id}>{e.name} ({formatCurrency(e.balance_cents)})</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-sm font-medium text-kiosk-on-surface mb-1.5">Wann gekauft (laut Zettel)</label>
            <input type="datetime-local" className="input" value={when} max={nowLocal()} onChange={(e) => setWhen(e.target.value)} />
            {!whenOk && <p className="mt-1 text-xs text-red-400">Zeitpunkt darf nicht in der Zukunft liegen</p>}
          </div>
        </div>

        <div className="space-y-2">
          <div className="grid grid-cols-[1fr_5rem_7rem_2.5rem] gap-2 text-xs text-kiosk-on-surface-variant">
            <span>Produkt</span><span>Menge</span><span>Preis/Stück €</span><span />
          </div>
          {lines.map((l, i) => (
            <div key={i} className="grid grid-cols-[1fr_5rem_7rem_2.5rem] gap-2 items-start">
              <select className="input" value={l.r.productId} onChange={(e) => set(i, { productId: e.target.value })}>
                <option value="">Produkt …</option>
                {products.map((p) => <option key={p.id} value={p.id}>{p.name} ({formatCurrency(p.price_cents)}){p.discontinued ? ' – nicht mehr im Sortiment' : ''}</option>)}
              </select>
              <input className="input" inputMode="numeric" value={l.r.quantity} onChange={(e) => set(i, { quantity: e.target.value.replace(/[^0-9]/g, '') })} />
              <div>
                <input className="input" inputMode="decimal" value={l.r.price} onChange={(e) => set(i, { price: e.target.value })}
                  placeholder={l.p ? (l.p.price_cents / 100).toFixed(2).replace('.', ',') : 'aktuell'} title="leer = aktueller Preis" />
                {l.custom === null && <p className="mt-1 text-xs text-red-400">keine Zahl</p>}
              </div>
              <Button type="button" variant="ghost" size="sm" disabled={rows.length === 1} onClick={() => setRows(rows.filter((_, j) => j !== i))} title="Zeile entfernen">
                <Trash2 className="w-4 h-4 text-red-400" />
              </Button>
            </div>
          ))}
          <Button type="button" variant="secondary" size="sm" onClick={() => setRows([...rows, emptyRow()])} disabled={rows.length >= 50}>
            <Plus className="w-4 h-4 mr-1" /> Produkt
          </Button>
          <p className="text-xs text-kiosk-on-surface-variant">Preis leer lassen = aktueller Preis. Abweichender Preis nur, wenn auf dem Zettel ein anderer stand.</p>
        </div>

        <div>
          <label className="block text-sm font-medium text-kiosk-on-surface mb-1.5">Vermerk (optional)</label>
          <input className="input" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} placeholder="z. B. Tablet ohne Strom, Zettel vom 07.11." />
        </div>

        <div className="flex items-center justify-between rounded-lg bg-kiosk-surface-variant/50 p-3 text-sm">
          <span>Summe{employee ? `, Konto danach ${formatCurrency(employee.balance_cents - total)}` : ''}</span>
          <span className="font-semibold text-white">{formatCurrency(total)}</span>
        </div>
        {error && <p className="text-sm text-red-400">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={close}>Abbrechen</Button>
          <Button type="submit" loading={busy} disabled={!ok}>Nachtragen</Button>
        </div>
      </form>
    </Modal>
  );
}
