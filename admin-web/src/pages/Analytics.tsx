// ===== Analytics Page =====

import { useTransactions, useEmployees, useProducts } from '@/hooks/useQueries';
import { Card } from '@/components/ui/Card';
import { formatCurrency } from '@/lib/utils';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
  LineChart, Line, AreaChart, Area, PieChart, Pie, Cell
} from 'recharts';
import { format } from 'date-fns';
import { de } from 'date-fns/locale';
import { BarChart3, Receipt, TrendingUp, Wallet } from 'lucide-react';

// "2026-11-04" -> "04.11." bzw. "04.11.2026"; Unbrauchbares bleibt, wie es ist (format wirft sonst).
function dayLabel(day: unknown, pattern: string) {
  const d = new Date(String(day));
  return Number.isNaN(d.getTime()) ? String(day) : format(d, pattern, { locale: de });
}

const COLORS = ['#E5584A', '#F2B741', '#4FB3A9', '#FFF6E5', '#D4961F', '#F08A7E', '#8FD3C9', '#B8E0D9'];

export function AnalyticsPage() {
  const { data: allTransactions = [] } = useTransactions({ limit: 5000 });
  // Stornierte zählen nicht
  const transactions = useMemo(() => allTransactions.filter((t) => !t.cancelled_at && t.source !== 'ausgleich'), [allTransactions]); // Ausgleich ist weder Umsatz noch Aufladung
  const { data: employees = [] } = useEmployees({ limit: 1000 });
  const { data: products = [] } = useProducts({ limit: 1000 });

  const employeeMap = new Map(employees.map(e => [e.id, e]));
  const productMap = new Map(products.map(p => [p.id, p]));

  // Prepare chart data
  const dailyRevenue = useMemo(() => {
    const map = new Map<string, { revenue: number; topups: number; count: number }>();
    transactions.forEach(t => {
      const date = format(new Date(t.created_at), 'yyyy-MM-dd', { locale: de });
      const curr = map.get(date) || { revenue: 0, topups: 0, count: 0 };
      if (t.amount_cents > 0) curr.revenue += t.amount_cents;
      else curr.topups += Math.abs(t.amount_cents);
      curr.count += 1;
      map.set(date, curr);
    });
    return Array.from(map.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(-30)
      .map(([day, data]) => ({
        day,
        revenue: data.revenue / 100,
        topups: data.topups / 100,
        count: data.count
      }));
  }, [transactions]);

  const topProducts = useMemo(() => {
    const map = new Map<number, { name: string; count: number; revenue: number }>();
    transactions
      .filter((t): t is typeof t & { product_id: number } => t.amount_cents >= 0 && t.product_id !== null)
      .forEach(t => {
        const prod = productMap.get(t.product_id);
        const curr = map.get(t.product_id) || { name: prod?.name || `ID ${t.product_id}`, count: 0, revenue: 0 };
        curr.count += 1;
        curr.revenue += t.amount_cents;
        map.set(t.product_id, curr);
      });
    return Array.from(map.values())
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 8);
  }, [transactions, productMap]);

  const topEmployees = useMemo(() => {
    const map = new Map<number, { name: string; count: number; spending: number }>();
    transactions
      .filter(t => t.amount_cents > 0)
      .forEach(t => {
        const emp = employeeMap.get(t.employee_id);
        const curr = map.get(t.employee_id) || { name: emp?.name || `ID ${t.employee_id}`, count: 0, spending: 0 };
        curr.count += 1;
        curr.spending += t.amount_cents;
        map.set(t.employee_id, curr);
      });
    return Array.from(map.values())
      .sort((a, b) => b.spending - a.spending)
      .slice(0, 10);
  }, [transactions, employeeMap]);

  const hourlyDistribution = useMemo(() => {
    const hours = Array.from({ length: 24 }, (_, i) => i);
    return hours.map(hour => {
      const count = transactions.filter(t => new Date(t.created_at).getHours() === hour).length;
      return { hour: `${hour}:00`, count };
    });
  }, [transactions]);

  const totalRevenue = transactions.filter(t => t.amount_cents > 0).reduce((s, t) => s + t.amount_cents, 0);
  const totalTopups = transactions.filter(t => t.amount_cents < 0).reduce((s, t) => s + Math.abs(t.amount_cents), 0);
  const avgTransaction = transactions.filter(t => t.amount_cents > 0).length > 0 
    ? totalRevenue / transactions.filter(t => t.amount_cents > 0).length 
    : 0;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-white">Auswertungen</h1>
        <p className="text-kiosk-on-surface-variant">Umsatz, Top-Produkte und Nutzerverhalten</p>
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-1 sm:grid-cols-4 gap-6">
        <Card className="p-6">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm text-kiosk-on-surface-variant">Gesamtumsatz</p>
              <p className="text-3xl font-bold text-green-400">{formatCurrency(totalRevenue)}</p>
            </div>
            <div className="p-3 bg-green-500/20 rounded-xl text-green-400">
              <TrendingUp className="w-8 h-8" />
            </div>
          </div>
        </Card>
        <Card className="p-6">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm text-kiosk-on-surface-variant">Aufladungen</p>
              <p className="text-3xl font-bold text-blue-400">{formatCurrency(totalTopups)}</p>
            </div>
            <div className="p-3 bg-blue-500/20 rounded-xl text-blue-400">
              <Wallet className="w-8 h-8" />
            </div>
          </div>
        </Card>
        <Card className="p-6">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm text-kiosk-on-surface-variant">Ø Transaktion</p>
              <p className="text-3xl font-bold text-white">{formatCurrency(Math.round(avgTransaction))}</p>
            </div>
            <div className="p-3 bg-kiosk-primary/20 rounded-xl text-kiosk-primary">
              <Receipt className="w-8 h-8" />
            </div>
          </div>
        </Card>
        <Card className="p-6">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm text-kiosk-on-surface-variant">Transaktionen gesamt</p>
              <p className="text-3xl font-bold text-white">{transactions.length.toLocaleString('de-DE')}</p>
            </div>
            <div className="p-3 bg-kiosk-secondary/20 rounded-xl text-kiosk-secondary">
              <BarChart3 className="w-8 h-8" />
            </div>
          </div>
        </Card>
      </div>

      {/* Charts */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Daily Revenue */}
        <Card>
          <h3 className="text-lg font-semibold mb-4">Täglicher Umsatz (letzte 30 Tage)</h3>
          <ResponsiveContainer width="100%" height={300}>
            <AreaChart data={dailyRevenue} margin={{ top: 10, right: 30, left: 0, bottom: 0 }}>
              <defs>
                <linearGradient id="colorRevenue" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#F2B741" stopOpacity={0.3}/>
                  <stop offset="95%" stopColor="#F2B741" stopOpacity={0}/>
                </linearGradient>
                <linearGradient id="colorTopups" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#4FB3A9" stopOpacity={0.3}/>
                  <stop offset="95%" stopColor="#4FB3A9" stopOpacity={0}/>
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke="#1F6B65" vertical={false} />
              <XAxis dataKey="day" stroke="#86AFA9" fontSize={12} tickLine={false} axisLine={false} tickFormatter={v => dayLabel(v, 'dd.MM.')} />
              <YAxis stroke="#86AFA9" fontSize={12} tickLine={false} axisLine={false} tickFormatter={v => `${v}€`} />
              <Tooltip 
                contentStyle={{ backgroundColor: '#0F4743', border: '1px solid #1F6B65', borderRadius: '8px' }}
                labelFormatter={v => dayLabel(v, 'dd.MM.yyyy')}
                formatter={(v: number, name: string) => [v.toFixed(2) + ' €', name === 'revenue' ? 'Umsatz' : 'Aufladungen']}
              />
              <Area type="monotone" dataKey="revenue" stroke="#F2B741" fillOpacity={1} fill="url(#colorRevenue)" strokeWidth={2} />
              <Area type="monotone" dataKey="topups" stroke="#4FB3A9" fillOpacity={1} fill="url(#colorTopups)" strokeWidth={2} />
            </AreaChart>
          </ResponsiveContainer>
        </Card>

        {/* Hourly Distribution */}
        <Card>
          <h3 className="text-lg font-semibold mb-4">Verteilung nach Uhrzeit</h3>
          <ResponsiveContainer width="100%" height={300}>
            <BarChart data={hourlyDistribution} margin={{ top: 10, right: 30, left: 0, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#1F6B65" vertical={false} />
              <XAxis dataKey="hour" stroke="#86AFA9" fontSize={11} tickLine={false} axisLine={false} interval={2} />
              <YAxis stroke="#86AFA9" fontSize={12} tickLine={false} axisLine={false} />
              <Tooltip contentStyle={{ backgroundColor: '#0F4743', border: '1px solid #1F6B65', borderRadius: '8px' }} />
              <Bar dataKey="count" fill="#E5584A" radius={[4, 4, 0, 0]} maxBarSize={30} />
            </BarChart>
          </ResponsiveContainer>
        </Card>

        {/* Top Products */}
        <Card>
          <h3 className="text-lg font-semibold mb-4">Top Produkte (nach Umsatz)</h3>
          <ResponsiveContainer width="100%" height={350}>
            <BarChart data={topProducts} layout="vertical" margin={{ top: 10, right: 30, left: 10, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#1F6B65" horizontal={false} />
              <XAxis type="number" stroke="#86AFA9" fontSize={12} tickLine={false} axisLine={false} tickFormatter={v => `${(v/100).toFixed(0)}€`} />
              <YAxis type="category" dataKey="name" width={140} stroke="#86AFA9" fontSize={12} tickLine={false} axisLine={false} />
              <Tooltip contentStyle={{ backgroundColor: '#0F4743', border: '1px solid #1F6B65', borderRadius: '8px' }} formatter={(v: number) => [formatCurrency(v), 'Umsatz']} />
              <Bar dataKey="revenue" fill="#E5584A" radius={[0, 4, 4, 0]} maxBarSize={40}>
                {topProducts.map((_, i) => <Cell key={`cell-${i}`} fill={COLORS[i % COLORS.length]} />)}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </Card>

        {/* Top Employees */}
        <Card>
          <h3 className="text-lg font-semibold mb-4">Top Kunden (nach Ausgaben)</h3>
          <div className="space-y-3 max-h-96 overflow-y-auto">
            {topEmployees.map((emp, i) => (
              <div key={emp.name} className="flex items-center gap-3 p-3 bg-kiosk-surface-variant/50 rounded-lg">
                <span className="w-8 text-center text-kiosk-primary font-bold">{i + 1}</span>
                <div className="flex-1 min-w-0">
                  <p className="font-medium truncate">{emp.name}</p>
                  <p className="text-xs text-kiosk-on-surface-variant">{emp.count} Käufe</p>
                </div>
                <span className="text-right">
                  <p className="font-semibold text-green-400">{formatCurrency(emp.spending)}</p>
                  <p className="text-xs text-kiosk-on-surface-variant">Ø {formatCurrency(Math.round(emp.spending / emp.count))}</p>
                </span>
              </div>
            ))}
            {topEmployees.length === 0 && (
              <p className="text-center text-kiosk-on-surface-variant py-8">Keine Daten verfügbar</p>
            )}
          </div>
        </Card>
      </div>
    </div>
  );
}

import { useMemo } from 'react';