// ===== Lager: Bestand im Verkaufsraum und im Lager, Inventur, Auffüllen, Mindestbestand =====
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRightLeft, Boxes, ClipboardList, History, Search } from 'lucide-react';
import { api } from '@/lib/api';
import { useCategories } from '@/components/CategoriesCard';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { Table } from '@/components/ui/Table';
import type { InventoryItem, StockReason } from '@/types';

const REASON: Record<StockReason, string> = {
  sale: 'Verkauf', cancel: 'Storno', purchase: 'Einkauf', purchase_undo: 'Einkauf gelöscht', count: 'Inventur', restock: 'Aufgefüllt', untrack: 'Nicht mehr geführt', ausgleich: 'Ausgleich',
};
const num = (s: string) => (/^\d+$/.test(s.trim()) ? parseInt(s, 10) : null);
const datum = (s: string | null) => (s ? new Date(s).toLocaleDateString('de-DE') : '–');

export function InventoryPage() {
  const queryClient = useQueryClient();
  const { data: items = [], isLoading } = useQuery({ queryKey: ['inventory'], queryFn: api.getInventory });
  const { data: categories = [] } = useCategories();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'alle' | 'niedrig' | 'auffuellen' | 'ungezaehlt'>('alle');
  // Inventur: je Produkt [Verkaufsraum, Lager] als Text
  const [counting, setCounting] = useState<Record<number, [string, string]> | null>(null);
  const [note, setNote] = useState('');
  const [restockFor, setRestockFor] = useState<InventoryItem | null>(null);
  const [restockQty, setRestockQty] = useState('');
  const [historyFor, setHistoryFor] = useState<InventoryItem | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['inventory'] });
    queryClient.invalidateQueries({ queryKey: ['products'] });
    queryClient.invalidateQueries({ queryKey: ['dashboardStats'] });
  };

  const shown = useMemo(() => items.filter((i) =>
    i.name.toLowerCase().includes(search.toLowerCase()) &&
    (filter === 'alle' || (filter === 'niedrig' ? i.stock_low : filter === 'auffuellen' ? i.restock_needed : i.stock == null))
  ), [items, search, filter]);

  const startCount = () => {
    const m: Record<number, [string, string]> = {};
    for (const i of items) m[i.id] = [i.stock_shelf == null ? '' : String(i.stock_shelf), i.stock_storage == null ? '' : String(i.stock_storage)];
    setCounting(m); setNote(''); setError(null);
  };
  // Nur Zeilen, in denen beide Felder ausgefüllt sind und sich etwas geändert hat
  const changed = counting
    ? items.flatMap((i) => {
        const [s, l] = counting[i.id] ?? ['', ''];
        const shelf = num(s), storage = num(l);
        if (shelf == null || storage == null) return [];
        if (shelf === i.stock_shelf && storage === i.stock_storage) return [];
        return [{ productId: i.id, shelf, storage }];
      })
    : [];

  const saveCount = useMutation({
    mutationFn: () => api.countInventory(changed, note),
    onSuccess: () => { refresh(); setCounting(null); },
    onError: (e: Error) => setError(e.message),
  });
  const setMin = useMutation({
    mutationFn: ({ id, stockMin }: { id: number; stockMin: number | null }) => api.setStockSettings(id, { stockMin }),
    onSuccess: refresh,
  });
  const untrack = useMutation({
    mutationFn: (id: number) => api.setStockSettings(id, { tracked: false }),
    onSuccess: refresh,
  });
  const restock = useMutation({
    mutationFn: () => api.restock(restockFor!.id, num(restockQty)!),
    onSuccess: () => { refresh(); setRestockFor(null); },
    onError: (e: Error) => setError(e.message),
  });
  const { data: movements = [] } = useQuery({
    queryKey: ['movements', historyFor?.id],
    queryFn: () => api.getMovements(historyFor!.id),
    enabled: !!historyFor,
  });

  const counts = {
    niedrig: items.filter((i) => i.stock_low).length,
    auffuellen: items.filter((i) => i.restock_needed).length,
    ungezaehlt: items.filter((i) => i.stock == null).length,
  };
  const cat = (id: number | null) => categories.find((c) => c.id === id)?.name;

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white">Lager</h1>
          <p className="text-kiosk-on-surface-variant">Bestand im Verkaufsraum und im Lager. Verkäufe ziehen ab, Einkäufe kommen dazu.</p>
        </div>
        {counting ? (
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => setCounting(null)}>Abbrechen</Button>
            <Button loading={saveCount.isPending} disabled={!changed.length} onClick={() => saveCount.mutate()}>
              Inventur speichern ({changed.length})
            </Button>
          </div>
        ) : (
          <Button onClick={startCount}><ClipboardList className="w-4 h-4 mr-2" />Inventur</Button>
        )}
      </div>

      {counting && (
        <Card>
          <p className="text-sm text-kiosk-on-surface-variant">
            Gezählte Menge je Produkt im <b className="text-white">Verkaufsraum</b> und im <b className="text-white">Lager</b> eintragen.
            Gespeichert werden nur Produkte, bei denen beide Felder ausgefüllt sind und sich etwas geändert hat.
            Mit 0 im Verkaufsraum zeigen Tablets und Kundenseite das Produkt ausgegraut als „Ausverkauft“; kaufen geht trotzdem,
            die Buchung bekommt dann einen Vermerk.
          </p>
          <div className="mt-3 max-w-md"><Input label="Notiz zur Inventur (optional)" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></div>
          {error && <p className="mt-2 text-sm text-red-400">{error}</p>}
        </Card>
      )}

      <div className="flex flex-wrap gap-3">
        <div className="relative flex-1 min-w-[12rem] max-w-md">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-kiosk-on-surface-variant" />
          <input className="input pl-10" placeholder="Produkt suchen…" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <select className="input max-w-[16rem]" value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)} aria-label="Filter">
          <option value="alle">Alle Produkte</option>
          <option value="niedrig">Niedriger Bestand ({counts.niedrig})</option>
          <option value="auffuellen">Verkaufsraum leer ({counts.auffuellen})</option>
          <option value="ungezaehlt">Noch nicht gezählt ({counts.ungezaehlt})</option>
        </select>
      </div>

      <Card padding="none">
        <Table
          data={shown}
          keyExtractor={(i) => String(i.id)}
          emptyMessage={isLoading ? 'Lade …' : 'Keine Produkte'}
          columns={[
            { key: 'name', header: 'Produkt', render: (i) => (
              <div>
                <div className="text-white">{i.name}</div>
                <div className="text-xs text-kiosk-on-surface-variant">{cat(i.category_id) ?? 'Ohne Kategorie'}</div>
              </div>
            )},
            { key: 'shelf', header: 'Verkaufsraum', render: (i) => counting
              ? <input className="input w-20" inputMode="numeric" value={counting[i.id]?.[0] ?? ''} onChange={(e) => setCounting({ ...counting, [i.id]: [e.target.value.replace(/[^0-9]/g, ''), counting[i.id]?.[1] ?? ''] })} />
              : i.stock == null ? <span className="text-kiosk-on-surface-variant">–</span> : <span className={i.restock_needed ? 'text-kiosk-secondary' : ''}>{i.stock_shelf}</span> },
            { key: 'storage', header: 'Lager', render: (i) => counting
              ? <input className="input w-20" inputMode="numeric" value={counting[i.id]?.[1] ?? ''} onChange={(e) => setCounting({ ...counting, [i.id]: [counting[i.id]?.[0] ?? '', e.target.value.replace(/[^0-9]/g, '')] })} />
              : i.stock == null ? <span className="text-kiosk-on-surface-variant">–</span> : i.stock_storage },
            { key: 'total', header: 'Gesamt', render: (i) => i.stock == null
              ? <span className="text-xs text-kiosk-on-surface-variant">nicht gezählt</span>
              : <span className={i.stock_low ? 'font-semibold text-red-400' : 'font-semibold text-white'}>{i.stock}</span> },
            { key: 'min', header: 'Mindestbestand', render: (i) => (
              <input
                key={`${i.id}-${i.stock_min ?? ''}`}
                className="input w-20"
                inputMode="numeric"
                defaultValue={i.stock_min ?? ''}
                placeholder="–"
                title="Ab diesem Gesamtbestand kommt eine Meldung (leer = keine)"
                onBlur={(e) => {
                  const v = e.target.value.trim() === '' ? null : num(e.target.value);
                  if (e.target.value.trim() !== '' && v == null) { e.target.value = i.stock_min == null ? '' : String(i.stock_min); return; }
                  if (v !== i.stock_min) setMin.mutate({ id: i.id, stockMin: v });
                }}
              />
            )},
            { key: 'status', header: 'Hinweis', render: (i) => (
              <div className="flex flex-col gap-0.5 text-xs">
                {i.stock_low && <span className="text-red-400">Bestand niedrig{i.alert_sent_at ? ' (gemeldet)' : ''}</span>}
                {i.restock_needed && <span className="text-kiosk-secondary">Verkaufsraum auffüllen</span>}
                {i.sold_out && !i.discontinued && <span className="text-red-400">ausverkauft: Tablets und Kundenseite zeigen es ausgegraut</span>}
                {i.discontinued && <span className="text-kiosk-on-surface-variant">nicht mehr im Sortiment</span>}
                <span className="text-kiosk-on-surface-variant">{i.sold_30d} verkauft in 30 Tagen</span>
                <span className="text-kiosk-on-surface-variant">Inventur: {datum(i.last_count_at)}</span>
              </div>
            )},
            { key: 'actions', header: '', render: (i) => counting ? null : (
              <div className="flex gap-1">
                <Button variant="ghost" size="sm" title="Vom Lager in den Verkaufsraum" disabled={!i.stock_storage}
                  onClick={() => { setRestockFor(i); setRestockQty(String(i.stock_storage ?? '')); setError(null); }}>
                  <ArrowRightLeft className="w-4 h-4" />
                </Button>
                <Button variant="ghost" size="sm" title="Verlauf" onClick={() => setHistoryFor(i)}><History className="w-4 h-4" /></Button>
              </div>
            )},
          ]}
        />
      </Card>

      <Modal isOpen={!!restockFor} onClose={() => setRestockFor(null)} title={`Auffüllen: ${restockFor?.name ?? ''}`} size="sm">
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); restock.mutate(); }}>
          <p className="text-sm text-kiosk-on-surface-variant">
            Im Lager: {restockFor?.stock_storage ?? 0}, im Verkaufsraum: {restockFor?.stock_shelf ?? 0}. Der Gesamtbestand bleibt gleich.
          </p>
          <Input label="Stück in den Verkaufsraum" inputMode="numeric" value={restockQty} autoFocus
            onChange={(e) => setRestockQty(e.target.value.replace(/[^0-9]/g, ''))} error={error ?? undefined} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setRestockFor(null)}>Abbrechen</Button>
            <Button type="submit" loading={restock.isPending} disabled={!(num(restockQty)! > 0)}>Auffüllen</Button>
          </div>
        </form>
      </Modal>

      <Modal isOpen={!!historyFor} onClose={() => setHistoryFor(null)} title={`Verlauf: ${historyFor?.name ?? ''}`} size="lg">
        {movements.length === 0 ? (
          <p className="text-sm text-kiosk-on-surface-variant">Noch keine Bewegungen.</p>
        ) : (
          <ul className="max-h-[60vh] overflow-y-auto divide-y divide-kiosk-surface-variant text-sm">
            {movements.map((m) => (
              <li key={m.id} className="flex flex-wrap gap-x-3 py-1.5">
                <span className="w-32 text-kiosk-on-surface-variant">{new Date(m.created_at).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' })}</span>
                <span className="w-32 text-white">{REASON[m.reason]}</span>
                <span className="w-28">{m.delta > 0 ? `+${m.delta}` : m.delta} gesamt{m.shelf_delta ? ` (Raum ${m.shelf_delta > 0 ? '+' : ''}${m.shelf_delta})` : ''}</span>
                <span className="w-32 text-kiosk-on-surface-variant">→ {m.stock_after} (Raum {m.shelf_after ?? '–'})</span>
                <span className="flex-1 text-kiosk-on-surface-variant">
                  {[m.customer_name, m.supplier, m.admin_username, m.note].filter(Boolean).join(' · ')}
                </span>
              </li>
            ))}
          </ul>
        )}
        {historyFor && historyFor.stock != null && (
          <div className="mt-4 flex justify-end">
            <Button variant="secondary" size="sm" loading={untrack.isPending}
              onClick={() => { if (confirm('Bestand für dieses Produkt nicht mehr führen? Der Verlauf bleibt.')) { untrack.mutate(historyFor.id); setHistoryFor(null); } }}>
              <Boxes className="w-4 h-4 mr-1" />Bestand nicht mehr führen
            </Button>
          </div>
        )}
      </Modal>
    </div>
  );
}
