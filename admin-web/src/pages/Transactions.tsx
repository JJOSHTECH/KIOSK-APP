// ===== Transactions Page =====

import { useState, useMemo } from 'react';
import { useTransactions, useEmployees, useProducts } from '@/hooks/useQueries';
import { Table } from '@/components/ui/Table';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';
import { Card, CardHeader } from '@/components/ui/Card';
import { formatCurrency, formatDate, cn, parseUid } from '@/lib/utils';
import { Search, Filter, Download, Calendar, User, Package, ArrowUp, ArrowDown, Minus, Undo2, PenLine } from 'lucide-react';
import { ManualSaleModal } from '@/components/ManualSaleModal';
import { api } from '@/lib/api';

export function TransactionsPage() {
  const [search, setSearch] = useState('');
  const [employeeFilter, setEmployeeFilter] = useState<string>('all');
  const [productFilter, setProductFilter] = useState<string>('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [page, setPage] = useState(1);
  const [manualOpen, setManualOpen] = useState(false);
  const [onlyManual, setOnlyManual] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [sortConfig, setSortConfig] = useState<{ key: string; direction: 'asc' | 'desc' }>({ key: 'created_at', direction: 'desc' });

  const { data: transactions = [], isLoading, refetch } = useTransactions({ 
    limit: 100, 
    offset: (page - 1) * 100,
    start: dateFrom ? new Date(dateFrom).getTime() : undefined,
    end: dateTo ? new Date(dateTo + 'T23:59:59').getTime() : undefined,
  });
  const { data: employees = [] } = useEmployees({ limit: 1000 });
  const { data: products = [] } = useProducts({ limit: 1000 });

  const employeeMap = useMemo(() => new Map(employees.map(e => [e.id, e])), [employees]);
  const productMap = useMemo(() => new Map(products.map(p => [p.id, p])), [products]);

  const filteredTransactions = useMemo(() => {
    let result = [...transactions];
    
    if (search) {
      const s = search.toLowerCase();
      result = result.filter(t => 
        t.client_id.toLowerCase().includes(s) ||
        employeeMap.get(t.employee_id)?.name.toLowerCase().includes(s) ||
        (t.product_id !== null && productMap.get(t.product_id)?.name.toLowerCase().includes(s))
      );
    }
    
    if (employeeFilter !== 'all') {
      result = result.filter(t => t.employee_id.toString() === employeeFilter);
    }
    
    if (onlyManual) result = result.filter((t) => t.source === 'manual');

    if (productFilter !== 'all') {
      result = result.filter(t => String(t.product_id) === productFilter);
    }

    // Sort
    result.sort((a, b) => {
      const aVal = a[sortConfig.key as keyof typeof a] ?? '';
      const bVal = b[sortConfig.key as keyof typeof b] ?? '';
      if (aVal < bVal) return sortConfig.direction === 'asc' ? -1 : 1;
      if (aVal > bVal) return sortConfig.direction === 'asc' ? 1 : -1;
      return 0;
    });

    return result;
  }, [transactions, search, employeeFilter, productFilter, onlyManual, sortConfig]);

  const handleSort = (key: string) => {
    setSortConfig(prev => ({
      key,
      direction: prev.key === key && prev.direction === 'asc' ? 'desc' : 'asc'
    }));
  };

  const SortIcon = ({ key }: { key: string }) => {
    if (sortConfig.key !== key) return <Minus className="w-4 h-4 text-kiosk-on-surface-variant" />;
    return sortConfig.direction === 'asc' ? <ArrowUp className="w-4 h-4" /> : <ArrowDown className="w-4 h-4" />;
  };

  // Kauf: positiver Betrag oder ein Produkt (kostenlose Produkte buchen 0)
  const isSale = (t: { amount_cents: number; product_id: number | null }) => t.amount_cents > 0 || t.product_id != null;
  // Ausgleichsbuchungen (Umstellung auf berechnete Guthaben) sind weder Umsatz noch Aufladung.
  const totalRevenue = filteredTransactions
    .filter(t => t.amount_cents > 0 && t.source !== 'ausgleich')
    .reduce((sum, t) => sum + t.amount_cents, 0);
  // Gewinn: nur nicht stornierte Käufe mit bekanntem Einkaufspreis (Buchungen ab Server 1.13)
  const live = filteredTransactions.filter((t) => isSale(t) && !t.cancelled_at);
  const totalProfit = live.reduce((s, t) => s + (t.profit_cents ?? 0), 0);
  const unknownProfit = live.filter((t) => t.product_id != null && t.profit_cents == null).length;

  // CSV mit allen Bausteinen (Semikolon und Dezimalkomma, wie Excel es in Deutschland erwartet)
  const exportCsv = () => {
    const eur = (c: number | null | undefined) => (c == null ? '' : (c / 100).toFixed(2).replace('.', ','));
    const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
    const head = ['Zeit', 'Kunde', 'Produkt', 'Quelle', 'Betrag', 'Listenpreis', 'Einkauf', 'Pfand', 'Steuer', 'Netto', 'Gewinn', 'Storniert', 'Vermerk', 'Client-ID'];
    const lines = filteredTransactions.map((t) => {
      const prod = t.product_id != null ? (productMap.get(t.product_id) ?? t.products)?.name ?? `ID ${t.product_id}` : 'Aufladung';
      const quelle = t.device_name ? `Gerät ${t.device_name}` : t.source === 'manual' ? `Von Hand nachgetragen (${t.admin_username ?? 'Verwaltung'})` : t.source === 'admin' ? 'Verwaltung' : t.source === 'web' ? 'Webseite' : t.source === 'ausgleich' ? 'Ausgleich' : t.source ?? '';
      return [
        new Date(t.created_at).toLocaleString('de-DE'), q(t.employees?.name ?? ''), q(prod), q(quelle), eur(t.amount_cents),
        eur(t.list_price_cents), eur(t.cost_cents), eur(t.deposit_cents), eur(t.tax_cents), eur(t.net_cents), eur(t.profit_cents),
        t.cancelled_at ? new Date(t.cancelled_at).toLocaleString('de-DE') : '', q(t.note ?? ''), t.client_id,
      ].join(';');
    });
    const blob = new Blob(['\ufeff' + [head.join(';'), ...lines].join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `transaktionen-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const totalTopups = filteredTransactions
    .filter(t => t.amount_cents < 0 && t.source !== 'ausgleich')
    .reduce((sum, t) => sum + Math.abs(t.amount_cents), 0);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white">Transaktionen</h1>
          <p className="text-kiosk-on-surface-variant">Alle Buchungen und Aufladungen einsehen</p>
        </div>
        <div className="flex gap-2">
          <Button onClick={() => { setNotice(null); setManualOpen(true); }} title="Käufe vom Zettel nachtragen, wenn das Tablet nicht ging">
            <PenLine className="w-4 h-4 mr-2" />
            Verkauf nachtragen
          </Button>
          <Button variant="secondary" onClick={exportCsv} disabled={!filteredTransactions.length}>
            <Download className="w-4 h-4 mr-2" />
            Export CSV
          </Button>
        </div>
      </div>

      {notice && <div className="rounded-lg border border-green-700 bg-green-900/30 p-3 text-sm text-green-300">{notice}</div>}
      <ManualSaleModal isOpen={manualOpen} onClose={() => setManualOpen(false)} employees={employees} products={products}
        onDone={(msg) => { setNotice(msg); refetch(); }} />

      {/* Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <Card className="p-4">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm text-kiosk-on-surface-variant">Umsatz (Käufe)</p>
              <p className="text-2xl font-bold text-green-400">{formatCurrency(totalRevenue)}</p>
            </div>
            <ArrowUp className="w-8 h-8 text-green-400" />
          </div>
        </Card>
        <Card className="p-4">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm text-kiosk-on-surface-variant">Aufladungen</p>
              <p className="text-2xl font-bold text-blue-400">{formatCurrency(totalTopups)}</p>
            </div>
            <ArrowDown className="w-8 h-8 text-blue-400" />
          </div>
        </Card>
        <Card className="p-4">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm text-kiosk-on-surface-variant">Gewinn (nach Einkauf, Pfand, Steuer)</p>
              <p className={cn('text-2xl font-bold', totalProfit < 0 ? 'text-red-400' : 'text-white')}>{formatCurrency(totalProfit)}</p>
              {unknownProfit > 0 && <p className="text-xs text-kiosk-on-surface-variant">{unknownProfit} Käufe ohne bekannten Einkaufspreis</p>}
            </div>
          </div>
        </Card>
        <Card className="p-4">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm text-kiosk-on-surface-variant">Anzahl Buchungen</p>
              <p className="text-2xl font-bold text-white">{filteredTransactions.length}</p>
            </div>
            <Package className="w-8 h-8 text-kiosk-primary" />
          </div>
        </Card>
      </div>

      {/* Filters */}
      <Card className="p-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-kiosk-on-surface-variant" />
            <input
              type="text"
              placeholder="Suche (Name, UID, Client-ID)…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="input pl-10"
            />
          </div>
          <div>
            <label className="block text-sm text-kiosk-on-surface-variant mb-1">Kunde</label>
            <select value={employeeFilter} onChange={(e) => setEmployeeFilter(e.target.value)} className="input">
              <option value="all">Alle Kunden</option>
              {employees.map(e => <option key={e.id} value={e.id.toString()}>{e.name}{e.uid ? ` (${parseUid(e.uid)})` : ''}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-sm text-kiosk-on-surface-variant mb-1">Produkt</label>
            <select value={productFilter} onChange={(e) => setProductFilter(e.target.value)} className="input">
              <option value="all">Alle Produkte</option>
              {products.map(p => <option key={p.id} value={p.id.toString()}>{p.name} ({formatCurrency(p.price_cents)})</option>)}
            </select>
          </div>
          <div>
            <label className="block text-sm text-kiosk-on-surface-variant mb-1">Von</label>
            <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="input" />
          </div>
          <div>
            <label className="block text-sm text-kiosk-on-surface-variant mb-1">Bis</label>
            <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="input" />
          </div>
        </div>
        <label className="mt-3 flex items-center gap-2 text-sm text-kiosk-on-surface-variant">
          <input type="checkbox" checked={onlyManual} onChange={(e) => setOnlyManual(e.target.checked)} />
          nur von Hand nachgetragene Verkäufe
        </label>
      </Card>

      {/* Table */}
      <Card>
        <Table
          columns={[
            { 
              key: 'created_at', 
              header: (
                <button onClick={() => handleSort('created_at')} className="flex items-center gap-1 hover:text-white">
                  Datum <SortIcon key="created_at" />
                </button>
              ),
              render: (t) => formatDate(t.created_at) 
            },
            { 
              key: 'employee', 
              header: 'Kunde',
              render: (t) => {
                const emp = employeeMap.get(t.employee_id);
                return emp ? (
                  <div>
                    <p className="font-medium">{emp.name}</p>
                    {emp.uid && <p className="text-xs text-kiosk-on-surface-variant font-mono">{parseUid(emp.uid)}</p>}
                  </div>
                ) : 'Unbekannt';
              } 
            },
            { 
              key: 'product', 
              header: 'Produkt / Typ',
              render: (t) => {
                if (t.product_id === null) return <span className="text-blue-400">Aufladung</span>;
                // Gelöschte Produkte stehen nicht mehr in der Liste, wohl aber in der Buchung.
                const prod = productMap.get(t.product_id) ?? t.products;
                return prod ? prod.name : `ID: ${t.product_id}`;
              } 
            },
            { 
              key: 'amount', 
              header: (
                <button onClick={() => handleSort('amount_cents')} className="flex items-center gap-1 hover:text-white">
                  Betrag <SortIcon key="amount_cents" />
                </button>
              ),
              render: (t) => (
                <span className="flex flex-col">
                  <span className={cn('font-medium', t.cancelled_at ? 'line-through text-kiosk-on-surface-variant' : isSale(t) ? 'text-red-400' : 'text-green-400')}>
                    {isSale(t) ? '-' : '+'}{formatCurrency(Math.abs(t.amount_cents))}
                  </span>
                  {t.note && <span className="text-xs text-kiosk-secondary">{t.note}</span>}
                  {t.cancelled_at && (
                    <span className="text-xs text-yellow-300" title={`storniert ${formatDate(t.cancelled_at)}`}>
                      storniert{t.cancelled_by_username ? ` (${t.cancelled_by_username})` : ''}
                    </span>
                  )}
                </span>
              ) 
            },
            { key: 'parts', header: 'Aufschlüsselung', render: (t) => isSale(t) && t.net_cents != null ? (
              <span className="text-xs text-kiosk-on-surface-variant" title="Einkauf · Pfand · Steuer · Gewinn">
                {t.cost_cents != null ? `EK ${formatCurrency(t.cost_cents)}` : 'EK ?'}
                {t.deposit_cents ? ` · Pfand ${formatCurrency(t.deposit_cents)}` : ''}
                {t.tax_cents ? ` · St. ${formatCurrency(t.tax_cents)}` : ''}
                {t.profit_cents != null && (
                  <span className={t.profit_cents < 0 ? 'text-red-400' : 'text-green-400'}> · {t.profit_cents < 0 ? 'Verlust' : 'Gewinn'} {formatCurrency(t.profit_cents)}</span>
                )}
              </span>
            ) : <span className="text-kiosk-on-surface-variant">–</span> },
            { key: 'source', header: 'Quelle', render: (t) => (
              <span className="text-sm text-kiosk-on-surface-variant">
                {t.device_name ? `Gerät ${t.device_name}`
                  : t.source === 'manual' ? (
                    <span className="inline-flex flex-col">
                      <span className="inline-flex w-fit items-center gap-1 rounded bg-amber-500/20 px-1.5 py-0.5 text-xs font-medium text-amber-300">
                        <PenLine className="w-3 h-3" /> von Hand
                      </span>
                      {t.admin_username && <span className="text-xs">{t.admin_username}</span>}
                    </span>
                  )
                  : t.source === 'admin' ? `Verwaltung${t.admin_username ? ` (${t.admin_username})` : ''}`
                  : t.source === 'web' ? 'Webseite'
                  : t.source === 'online' ? 'Online-Zahlung'
                  : t.source === 'ausgleich' ? 'Ausgleich'
                  : '–'}
              </span>
            )},
            { key: 'client_id', header: 'Client-ID', render: (t) => (
              <code className="text-xs font-mono text-kiosk-on-surface-variant">{t.client_id.slice(0, 8)}…</code>
            )},
            { key: 'cancel', header: '', render: (t) => !t.cancelled_at && (
              <Button
                variant="ghost"
                size="sm"
                title="Stornieren: Betrag geht aufs Konto zurück"
                onClick={async () => {
                  const was = isSale(t) ? 'Kauf' : 'Aufladung';
                  if (!confirm(`${was} über ${formatCurrency(Math.abs(t.amount_cents))} stornieren? ${isSale(t) ? 'Der Betrag wird dem Konto gutgeschrieben.' : 'Der Betrag wird vom Konto wieder abgezogen.'}`)) return;
                  try {
                    await api.cancelTransaction(t.id);
                    refetch();
                  } catch (err) {
                    alert('Storno gescheitert: ' + (err as Error).message);
                  }
                }}
              >
                <Undo2 className="w-4 h-4" />
              </Button>
            )},
          ]}
          data={filteredTransactions}
          keyExtractor={(t) => t.id.toString()}
          emptyMessage="Keine Transaktionen gefunden"
        />
      </Card>

      {/* Pagination */}
      <div className="flex justify-center">
        <Button variant="ghost" onClick={() => setPage(p => p - 1)} disabled={page <= 1}>Vorherige</Button>
        <span className="flex items-center px-4 text-kiosk-on-surface-variant">Seite {page}</span>
        <Button variant="ghost" onClick={() => setPage(p => p + 1)} disabled={filteredTransactions.length < 100}>Nächste</Button>
      </div>
    </div>
  );
}