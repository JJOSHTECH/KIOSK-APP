import { Link } from 'react-router-dom';
// ===== Dashboard Page =====

import { useDashboardStats, useDevices, useSyncLogs } from '@/hooks/useQueries';
import { StatCard } from '@/components/ui/Card';
import { Card, CardHeader } from '@/components/ui/Card';
import { Table } from '@/components/ui/Table';
import { formatCurrency, formatRelativeTime, cn, isDeviceOnline } from '@/lib/utils';
import {
  Users,
  Package,
  Euro,
  RefreshCw as Sync,
  Wifi,
  WifiOff,
  CheckCircle,
  AlertCircle,
  Clock,
  TrendingUp,
} from 'lucide-react';

export function Dashboard() {
  const { data: stats, isLoading: statsLoading } = useDashboardStats();
  const { data: devices = [], isLoading: devicesLoading } = useDevices();
  const { data: syncLogs = [], isLoading: logsLoading } = useSyncLogs({ limit: 10 });

  if (statsLoading) {
    return <DashboardSkeleton />;
  }

  const onlineDevices = devices.filter((d) => isDeviceOnline(d)).length;
  const activeDevices = devices.filter((d) => d.is_active).length;
  const lastSyncLog = syncLogs[0];

  return (
    <div className="space-y-6">
      {/* Stats Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
        <StatCard
          title="Kunden"
          value={stats?.activeEmployees || 0}
          icon={Users}
          trend={{ value: 0, label: 'vs. Vormonat', positive: true }}
        />
        <StatCard
          title="Produkte"
          value={stats?.totalProducts || 0}
          icon={Package}
        />
        <StatCard
          title="Umsatz heute"
          value={formatCurrency(stats?.totalRevenueTodayCents || 0)}
          icon={Euro}
          trend={{ value: 12, label: 'vs. Vortag', positive: true }}
        />
        <StatCard
          title="Gesamtguthaben"
          value={formatCurrency(stats?.totalBalanceCents || 0)}
          icon={Euro}
        />
      </div>

      {/* Niedriger Bestand (nur wenn es etwas zu melden gibt) */}
      {!!stats?.lowStock?.length && (
        <Card>
          <CardHeader
            title="Niedriger Bestand"
            subtitle={`${stats.lowStock.length} ${stats.lowStock.length === 1 ? 'Produkt hat' : 'Produkte haben'} den Mindestbestand erreicht`}
            action={<Link to="/inventory" className="text-sm text-kiosk-secondary hover:underline">Zum Lager</Link>}
          />
          <ul className="divide-y divide-kiosk-surface-variant">
            {stats.lowStock.map((p) => (
              <li key={p.id} className="flex items-center justify-between py-1.5 text-sm">
                <span className="text-white">{p.name}</span>
                <span className="text-red-400">noch {p.stock} <span className="text-kiosk-on-surface-variant">(Mindestbestand {p.stock_min})</span></span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {/* Devices & Recent Sync Logs */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Geräte */}
        <Card>
          <CardHeader 
            title="Geräte" 
            subtitle={`${onlineDevices} von ${devices.length} online`}
            action={
              <span className={cn(
                'px-2 py-1 rounded-full text-xs font-medium',
                onlineDevices === devices.length && devices.length > 0
                  ? 'bg-green-500/20 text-green-400'
                  : 'bg-yellow-500/20 text-yellow-400'
              )}>
                {activeDevices === 0 ? 'Keine Geräte' : onlineDevices === activeDevices ? 'Alle online' : onlineDevices === 0 ? 'Alle offline' : 'Teilweise offline'}
              </span>
            }
          />
          <Table
            columns={[
              { key: 'name', header: 'Name', render: (d) => d.name || 'Unbenannt' },
              { key: 'device_id', header: 'Geräte-ID', render: (d) => d.device_id.slice(0, 12) + '…' },
              { key: 'status', header: 'Status', render: (d) => (
                <span className={cn(
                  'inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs',
                  !d.is_active ? 'bg-red-500/20 text-red-400'
                    : isDeviceOnline(d) ? 'bg-green-500/20 text-green-400' : 'bg-kiosk-surface-variant text-kiosk-on-surface-variant'
                )}>
                  {d.is_active && isDeviceOnline(d) ? <Wifi className="w-3 h-3" /> : <WifiOff className="w-3 h-3" />}
                  {!d.is_active ? 'Gesperrt' : isDeviceOnline(d) ? 'Online' : 'Offline'}
                </span>
              )},
              { key: 'last_sync', header: 'Letzter Sync', render: (d) => 
                d.last_sync_at ? formatRelativeTime(d.last_sync_at) : 'Nie' },
            ]}
            data={devices}
            keyExtractor={(d) => d.id.toString()}
            emptyMessage="Keine Geräte registriert"
          />
        </Card>

        {/* Recent Sync Logs */}
        <Card>
          <CardHeader title="Letzte Synchronisationen" />
          <Table
            columns={[
              { key: 'started_at', header: 'Zeit', render: (l) => formatRelativeTime(l.started_at) },
              { key: 'type', header: 'Typ', render: (l) => (
                <span className="capitalize">{l.sync_type}</span>
              )},
              { key: 'status', header: 'Status', render: (l) => (
                <span className={cn(
                  'inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs',
                  l.status === 'success' ? 'bg-green-500/20 text-green-400' :
                  l.status === 'error' ? 'bg-red-500/20 text-red-400' :
                  'bg-yellow-500/20 text-yellow-400'
                )}>
                  {l.status === 'success' && <CheckCircle className="w-3 h-3" />}
                  {l.status === 'error' && <AlertCircle className="w-3 h-3" />}
                  {l.status === 'processing' && <Clock className="w-3 h-3 animate-spin" />}
                  {l.status}
                </span>
              )},
              { key: 'sent', header: 'Gesendet', render: (l) => l.transactions_sent },
              { key: 'accepted', header: 'Akzeptiert', render: (l) => l.transactions_accepted },
              { key: 'duration', header: 'Dauer', render: (l) => 
                l.completed_at 
                  ? `${((new Date(l.completed_at).getTime() - new Date(l.started_at).getTime()) / 1000).toFixed(1)}s`
                  : '...' },
            ]}
            data={syncLogs}
            keyExtractor={(l) => l.id.toString()}
            emptyMessage="Keine Sync-Logs verfügbar"
          />
        </Card>
      </div>

      {/* Quick Actions */}
      <Card>
        <CardHeader title="Schnellzugriff" />
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <QuickActionCard 
            title="Neuer Kunde" 
            icon={Users} 
            href="/customers?new=true"
            description="Kundenkonto anlegen"
          />
          <QuickActionCard 
            title="Neues Produkt" 
            icon={Package} 
            href="/products?new=true"
            description="Artikel hinzufügen"
          />
          <QuickActionCard 
            title="Guthaben aufladen" 
            icon={Euro} 
            href="/customers?action=topup"
            description="Guthaben eines Kunden erhöhen"
          />
          <QuickActionCard 
            title="Abgleiche" 
            icon={Sync} 
            href="/devices"
            description="Letzte Abgleiche der Geräte"
          />
        </div>
      </Card>
    </div>
  );
}

function QuickActionCard({ title, icon: Icon, href, description }: { 
  title: string; 
  icon: React.ComponentType<{ className?: string }>;
  href: string;
  description: string;
}) {
  return (
    <Link to={href} className="card p-4 hover:bg-kiosk-surface-variant/50 transition-colors group">
      <div className="flex items-start gap-4">
        <div className="p-3 bg-kiosk-primary/20 rounded-xl text-kiosk-primary group-hover:bg-kiosk-primary/30 transition-colors">
          <Icon className="w-6 h-6" />
        </div>
        <div>
          <h3 className="font-medium text-white">{title}</h3>
          <p className="text-sm text-kiosk-on-surface-variant mt-0.5">{description}</p>
        </div>
      </div>
    </Link>
  );
}

function DashboardSkeleton() {
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
        {[1,2,3,4].map(i => (
          <div key={i} className="card p-6 animate-pulse">
            <div className="h-4 bg-kiosk-surface-variant rounded w-3/4 mb-2" />
            <div className="h-8 bg-kiosk-surface-variant rounded w-1/2" />
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {[1,2].map(i => (
          <div key={i} className="card p-6 animate-pulse">
            <div className="h-5 bg-kiosk-surface-variant rounded w-1/4 mb-4" />
            <div className="space-y-3">
              {[1,2,3].map(j => (
                <div key={j} className="h-10 bg-kiosk-surface-variant rounded" />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}