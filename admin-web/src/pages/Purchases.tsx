// ===== Einkäufe: Bons erfassen, Einkaufspreise protokollieren, Hinweise bei Verlust =====
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Plus, ShoppingCart, Trash2, TrendingDown } from 'lucide-react';
import { api } from '@/lib/api';
import { decomposePrice } from '@/lib/pricing';
import { useProducts } from '@/hooks/useQueries';
import { Card, CardHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Modal, ConfirmDialog } from '@/components/ui/Modal';
import { formatCurrency, generateClientId } from '@/lib/utils';
import type { Product, Purchase, PurchaseWarning } from '@/types';

interface Row {
  key: number;
  productId: number | null;
  quantity: string;
  mode: 'unit' | 'total'; // Stückpreis oder Gesamtpreis eingeben
  amount: string; // Euro
}
const euroToCents = (s: string) => {
  const v = parseFloat(s.replace(',', '.'));
  return Number.isFinite(v) && v >= 0 ? Math.round(v * 100) : null;
};
const today = () => new Date().toISOString().slice(0, 10);
let rowKey = 1;
const emptyRow = (): Row => ({ key: rowKey++, productId: null, quantity: '1', mode: 'unit', amount: '' });

/** Stückpreis einer Zeile (aus Stück- oder Gesamtpreis) */
function unitCost(r: Row): number | null {
  const a = euroToCents(r.amount);
  const q = parseInt(r.quantity, 10);
  if (a == null || !(q > 0)) return null;
  return r.mode === 'unit' ? a : Math.round(a / q);
}

/** Hinweis für eine Zeile gegen den aktuellen Verkaufspreis des Produkts */
function rowHint(p: Product | undefined, unit: number | null) {
  if (!p || unit == null) return null;
  const s = p.pricing ?? null;
  const net = decomposePrice(p.price_cents, s?.tax ?? null, s?.deposit ?? null).netCents;
  if (unit > p.price_cents) return { level: 'error' as const, text: `Einkaufspreis ${formatCurrency(unit)} liegt über dem Verkaufspreis ${formatCurrency(p.price_cents)}` };
  if (unit > net) return { level: 'warning' as const, text: `Nach Pfand und Steuer bleiben vom Verkaufspreis nur ${formatCurrency(net)}: jedes Stück macht ${formatCurrency(unit - net)} Verlust` };
  return { level: 'ok' as const, text: `Gewinn je Stück beim aktuellen Preis: ${formatCurrency(net - unit)}` };
}

export function PurchasesPage() {
  const queryClient = useQueryClient();
  const { data: purchases = [] } = useQuery({ queryKey: ['purchases'], queryFn: () => api.getPurchases() });
  const { data: products = [] } = useProducts({ limit: 1000 });
  const byId = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  const [open, setOpen] = useState(false);
  const [date, setDate] = useState(today());
  const [supplier, setSupplier] = useState('');
  const [note, setNote] = useState('');
  const [target, setTarget] = useState<'storage' | 'shelf'>('storage');
  const [rows, setRows] = useState<Row[]>([emptyRow()]);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<PurchaseWarning[] | null>(null);
  const [deleting, setDeleting] = useState<Purchase | null>(null);
  // eine ID je erfasstem Einkauf: nochmal abschicken nach einem Fehler bucht nicht doppelt
  const [clientId, setClientId] = useState(generateClientId);

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['purchases'] });
    queryClient.invalidateQueries({ queryKey: ['products'] });
    queryClient.invalidateQueries({ queryKey: ['inventory'] });
  };

  const save = useMutation({
    mutationFn: () => {
      const items = rows.filter((r) => r.productId != null).map((r) => {
        const q = parseInt(r.quantity, 10);
        const a = euroToCents(r.amount)!;
        return r.mode === 'unit'
          ? { productId: r.productId!, quantity: q, unitCostCents: a }
          : { productId: r.productId!, quantity: q, totalCents: a };
      });
      return api.createPurchase({
        purchasedAt: date === today() ? undefined : new Date(`${date}T12:00:00`).getTime(),
        supplier: supplier.trim() || null, note: note.trim() || null, target, items, clientId,
      });
    },
    onSuccess: (res) => {
      refresh();
      setOpen(false);
      setResult(res.warnings);
    },
    onError: (e: Error) => setError(e.message),
  });

  const del = useMutation({
    mutationFn: (id: number) => api.deletePurchase(id),
    onSuccess: () => { refresh(); setDeleting(null); },
  });

  const applySuggestion = useMutation({
    mutationFn: async (w: PurchaseWarning) => {
      const p = byId.get(w.product_id);
      if (p?.pricing) return api.updateProduct(w.product_id, { pricing: { ...p.pricing, purchasePriceCents: w.unit_cost_cents } });
      return api.updateProduct(w.product_id, { priceCents: w.suggested_price_cents });
    },
    onSuccess: (_p, w) => {
      refresh();
      setResult((r) => r?.filter((x) => x !== w) ?? null);
    },
  });

  const startNew = () => {
    setDate(today()); setSupplier(''); setNote(''); setTarget('storage'); setRows([emptyRow()]); setError(null);
    setClientId(generateClientId());
    setOpen(true);
  };
  const setRow = (key: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const valid = rows.some((r) => r.productId != null) &&
    rows.every((r) => r.productId == null || (parseInt(r.quantity, 10) > 0 && euroToCents(r.amount) != null));
  const total = rows.reduce((s, r) => {
    const u = unitCost(r); const q = parseInt(r.quantity, 10);
    if (r.mode === 'total') return s + (euroToCents(r.amount) ?? 0);
    return s + (u != null && q > 0 ? u * q : 0);
  }, 0);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white">Einkäufe</h1>
          <p className="text-kiosk-on-surface-variant">Einkaufspreise je Bon erfassen. Daraus kommen Preisvorschläge und der Lagerbestand.</p>
        </div>
        <Button onClick={startNew}><Plus className="w-4 h-4 mr-2" />Einkauf erfassen</Button>
      </div>

      {result && result.some((w) => w.loss) && (
        <Card>
          <CardHeader title="Preise prüfen" subtitle="Mit diesen Einkaufspreisen machen einzelne Produkte beim aktuellen Verkaufspreis Verlust." icon={TrendingDown} />
          <ul className="divide-y divide-kiosk-surface-variant">
            {result.filter((w) => w.loss).map((w) => (
              <li key={w.product_id} className="flex flex-wrap items-center gap-3 py-2">
                <span className="flex-1 min-w-[12rem] text-white">{w.product_name}</span>
                <span className="text-sm text-kiosk-on-surface-variant">
                  Einkauf {formatCurrency(w.unit_cost_cents)} · Preis {formatCurrency(w.price_cents)}{w.exceeds_price ? ' (darunter!)' : ''} · Vorschlag <b className="text-white">{formatCurrency(w.suggested_price_cents)}</b>
                </span>
                <Button size="sm" loading={applySuggestion.isPending && applySuggestion.variables === w} onClick={() => applySuggestion.mutate(w)}>Übernehmen</Button>
              </li>
            ))}
          </ul>
          <div className="mt-3 flex justify-end"><Button variant="secondary" size="sm" onClick={() => setResult(null)}>Ausblenden</Button></div>
        </Card>
      )}

      <Card>
        <CardHeader title="Bisherige Einkäufe" icon={ShoppingCart} />
        {purchases.length === 0 ? (
          <p className="text-sm text-kiosk-on-surface-variant">Noch keine Einkäufe erfasst.</p>
        ) : (
          <ul className="divide-y divide-kiosk-surface-variant">
            {purchases.map((pu) => (
              <li key={pu.id} className="py-3">
                <div className="flex flex-wrap items-baseline gap-x-3">
                  <span className="font-medium text-white">{new Date(pu.purchased_at).toLocaleDateString('de-DE')}</span>
                  {pu.supplier && <span className="text-kiosk-on-surface-variant">{pu.supplier}</span>}
                  <span className="ml-auto font-medium text-kiosk-primary">{formatCurrency(pu.total_cents)}</span>
                  <Button variant="ghost" size="sm" onClick={() => setDeleting(pu)} title="Einkauf löschen"><Trash2 className="w-4 h-4 text-red-400" /></Button>
                </div>
                <div className="mt-1 text-sm text-kiosk-on-surface-variant">
                  {pu.items.map((i) => `${i.quantity} × ${i.product_name ?? 'gelöschtes Produkt'} à ${formatCurrency(i.unit_cost_cents)}`).join(' · ')}
                </div>
                {pu.note && <div className="mt-1 text-xs text-kiosk-on-surface-variant">{pu.note}</div>}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Modal isOpen={open} onClose={() => setOpen(false)} title="Einkauf erfassen" size="xl">
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); setError(null); save.mutate(); }}>
          <div className="grid gap-3 sm:grid-cols-3">
            <Input label="Datum" type="date" value={date} max={today()} onChange={(e) => setDate(e.target.value)} />
            <Input label="Laden (optional)" value={supplier} maxLength={120} onChange={(e) => setSupplier(e.target.value)} placeholder="z. B. Getränkemarkt" />
            <div>
              <label className="block text-sm font-medium text-kiosk-on-surface mb-1.5">Ware kommt</label>
              <select className="input" value={target} onChange={(e) => setTarget(e.target.value as 'storage' | 'shelf')}>
                <option value="storage">ins Lager</option>
                <option value="shelf">direkt in den Verkaufsraum</option>
              </select>
            </div>
          </div>

          <div className="space-y-3">
            {rows.map((r) => {
              const p = r.productId != null ? byId.get(r.productId) : undefined;
              const hint = rowHint(p, unitCost(r));
              return (
                <div key={r.key} className="rounded-lg border border-kiosk-surface-variant p-3">
                  <div className="grid gap-2 sm:grid-cols-[1fr_6rem_9rem_8rem_auto] items-end">
                    <div>
                      <label className="block text-xs text-kiosk-on-surface-variant mb-1">Produkt</label>
                      <select className="input" value={r.productId ?? ''} onChange={(e) => setRow(r.key, { productId: e.target.value ? Number(e.target.value) : null })}>
                        <option value="">Produkt wählen …</option>
                        {products.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                      </select>
                    </div>
                    <Input label="Menge" inputMode="numeric" value={r.quantity} onChange={(e) => setRow(r.key, { quantity: e.target.value.replace(/[^0-9]/g, '') })} />
                    <div>
                      <label className="block text-xs text-kiosk-on-surface-variant mb-1">Preis</label>
                      <select className="input" value={r.mode} onChange={(e) => setRow(r.key, { mode: e.target.value as Row['mode'] })}>
                        <option value="unit">je Stück</option>
                        <option value="total">gesamt</option>
                      </select>
                    </div>
                    <Input label="Betrag (€)" inputMode="decimal" value={r.amount} onChange={(e) => setRow(r.key, { amount: e.target.value })} placeholder="0,00" />
                    <Button type="button" variant="ghost" size="sm" disabled={rows.length === 1} onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))} title="Zeile entfernen">
                      <Trash2 className="w-4 h-4" />
                    </Button>
                  </div>
                  {p && (
                    <p className="mt-2 text-xs text-kiosk-on-surface-variant">
                      Verkaufspreis {formatCurrency(p.price_cents)}
                      {p.economics?.cost_cents != null && <> · bisheriger Einkaufspreis {formatCurrency(p.economics.cost_cents)}</>}
                      {r.mode === 'total' && unitCost(r) != null && <> · je Stück {formatCurrency(unitCost(r)!)}</>}
                    </p>
                  )}
                  {hint && hint.level !== 'ok' && (
                    <p className={`mt-1 flex items-center gap-1 text-sm ${hint.level === 'error' ? 'text-red-400' : 'text-kiosk-secondary'}`}>
                      <AlertTriangle className="w-4 h-4 shrink-0" />{hint.text}
                    </p>
                  )}
                  {hint && hint.level === 'ok' && <p className="mt-1 text-xs text-green-400">{hint.text}</p>}
                </div>
              );
            })}
            <Button type="button" variant="secondary" size="sm" onClick={() => setRows((rs) => [...rs, emptyRow()])}><Plus className="w-4 h-4 mr-1" />Position</Button>
          </div>

          <Input label="Notiz (optional)" value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
          {error && <p className="text-sm text-red-400">{error}</p>}
          <div className="flex items-center justify-between gap-3 pt-2">
            <span className="text-kiosk-on-surface-variant">Summe <b className="text-white">{formatCurrency(total)}</b></span>
            <div className="flex gap-3">
              <Button type="button" variant="secondary" onClick={() => setOpen(false)}>Abbrechen</Button>
              <Button type="submit" loading={save.isPending} disabled={!valid}>Speichern</Button>
            </div>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        isOpen={!!deleting}
        onClose={() => setDeleting(null)}
        onConfirm={() => deleting && del.mutate(deleting.id)}
        title="Einkauf löschen"
        message="Den Einkauf wirklich löschen? Die Mengen gehen wieder vom Bestand ab, die Einkaufspreise verschwinden aus dem Verlauf."
        variant="danger"
        loading={del.isPending}
      />
    </div>
  );
}
