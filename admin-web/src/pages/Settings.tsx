// ===== Einstellungen: Allgemein, Admin-Konten, Zahlungsaufforderung (Geräte haben eine eigene Seite) =====

import { useEffect, useState } from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';
import { AdminUsersCard } from '@/components/AdminUsersCard';
import { RemindersCard } from '@/components/RemindersCard';
import { GeneralSettingsCard } from '@/components/GeneralSettingsCard';
import { InventorySettingsCard } from '@/components/InventorySettingsCard';
import { PricingDefaultsCard } from '@/components/PricingDefaultsCard';
import { SortimentCard } from '@/components/SortimentCard';
import { SicherungCard, useSicherung } from '@/components/SicherungCard';
import { cn } from '@/lib/utils';
import { Shield, Bell, Store, DatabaseBackup } from 'lucide-react';

const TABS = ['general', 'admins', 'reminders', 'sicherung'] as const;
type Tab = (typeof TABS)[number];

export function SettingsPage() {
  const [searchParams] = useSearchParams();
  const sicherung = useSicherung().data; // nur im Tablet (Standalone)
  // Link mit ?tab=… (z. B. aus dem Sicherungshinweis) auch dann befolgen, wenn die Seite schon offen ist
  useEffect(() => {
    const t = searchParams.get('tab');
    if (TABS.includes(t as Tab)) setActiveTab(t as Tab);
  }, [searchParams]);
  const [activeTab, setActiveTab] = useState<Tab>(() => {
    const t = searchParams.get('tab');
    return TABS.includes(t as Tab) ? (t as Tab) : 'general';
  });

  // Geräte und Abgleich hatten bis 1.10 hier einen Reiter; alte Links führen auf die eigene Seite.
  if (searchParams.get('tab') === 'devices' || searchParams.get('tab') === 'sync') return <Navigate to="/devices" replace />;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-white">Einstellungen</h1>
        <p className="text-kiosk-on-surface-variant">Name des Kiosks, Lager und Preise, Admin-Konten und Zahlungsaufforderung</p>
      </div>

      <div className="flex gap-1 bg-kiosk-surface-variant rounded-lg p-1 overflow-x-auto">
        {[
          { id: 'general', label: 'Allgemein', icon: Store },
          { id: 'admins', label: 'Admin-Konten', icon: Shield },
          { id: 'reminders', label: 'Zahlungsaufforderung', icon: Bell },
          ...(sicherung ? [{ id: 'sicherung', label: 'Sicherung', icon: DatabaseBackup }] : []),
        ].map((tab) => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id as Tab)}
            className={cn(
              'flex items-center gap-2 px-4 py-2 rounded-md text-sm font-medium transition-all whitespace-nowrap',
              activeTab === tab.id ? 'bg-kiosk-primary text-white shadow-lg' : 'text-kiosk-on-surface-variant hover:text-white'
            )}
          >
            <tab.icon className="w-4 h-4" />
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'general' && <div className="space-y-6"><GeneralSettingsCard /><PricingDefaultsCard /><InventorySettingsCard /><SortimentCard /></div>}
      {activeTab === 'admins' && <div className="space-y-6"><AdminUsersCard /></div>}
      {activeTab === 'reminders' && <div className="space-y-6"><RemindersCard /></div>}
      {activeTab === 'sicherung' && <div className="space-y-6"><SicherungCard /></div>}
    </div>
  );
}
