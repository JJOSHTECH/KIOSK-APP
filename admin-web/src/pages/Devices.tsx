import type { CardArrow } from '@/types';
// ===== Geräte: Tablets/Handys mit der Kiosk-App, ihre Schlüssel, Texte und Abgleiche =====

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCreateDevice, useDevices, useSyncLogs, useUpdateDevice } from '@/hooks/useQueries';
import { api } from '@/lib/api';
import { Card, CardHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Table } from '@/components/ui/Table';
import { Modal } from '@/components/ui/Modal';
import { TabletTextsCard } from '@/components/TabletTextsCard';
import { formatRelativeTime, cn, isDeviceOnline } from '@/lib/utils';
import { Wifi, WifiOff, Loader2, Download } from 'lucide-react';

/** Knopf zur neuesten App-Version; unsichtbar, solange keine bekannt ist. */
function AppDownload({ size = 'sm' }: { size?: 'sm' | 'md' }) {
  const { data } = useQuery({ queryKey: ['appRelease'], queryFn: api.getAppRelease, staleTime: 10 * 60_000 });
  if (!data?.url) return null;
  return (
    <a href={data.url} download
      className={cn('inline-flex items-center gap-1.5 rounded-lg border border-kiosk-surface-variant text-white hover:bg-kiosk-surface-variant',
        size === 'sm' ? 'px-3 py-1.5 text-sm' : 'px-4 py-2')}>
      <Download className="w-4 h-4" /> App {data.version} herunterladen
    </a>
  );
}

export function DevicesPage() {
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [deviceName, setDeviceName] = useState('');
  const [editingDeviceId, setEditingDeviceId] = useState<number | null>(null);
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [newDeviceName, setNewDeviceName] = useState('');
  const [newDeviceKey, setNewDeviceKey] = useState<string | null>(null);
  const [rotatedFor, setRotatedFor] = useState<string | null>(null); // Name des Geräts mit neuem Schlüssel
  const queryClient = useQueryClient();
  const refreshDevices = () => queryClient.invalidateQueries({ queryKey: ['devices'] });

  const { data: devices = [] } = useDevices();
  const createDevice = useCreateDevice();
  const updateDevice = useUpdateDevice();
  const { data: syncLogs = [] } = useSyncLogs({ limit: 50 });

  const closeRename = () => { setIsModalOpen(false); setEditingDeviceId(null); setDeviceName(''); };
  const closeAdd = () => { setIsAddOpen(false); setNewDeviceName(''); setNewDeviceKey(null); setRotatedFor(null); };

  async function rotate(d: { id: number; name: string | null }) {
    if (!confirm(`Neuen Schlüssel für „${d.name || 'Unbenannt'}“ erzeugen? Der bisherige gilt sofort nicht mehr; das Gerät gleicht erst wieder ab, wenn der neue in der App eingetragen ist.`)) return;
    try {
      const res = await api.rotateDeviceKey(d.id);
      setRotatedFor(d.name || 'Unbenannt');
      setNewDeviceKey(res.apiKey);
      setIsAddOpen(true);
      refreshDevices();
    } catch (err) {
      alert('Fehlgeschlagen: ' + (err as Error).message);
    }
  }

  async function remove(d: { id: number; name: string | null }) {
    if (!confirm(`Gerät „${d.name || 'Unbenannt'}“ löschen? Sein Schlüssel gilt sofort nicht mehr. Noch nicht abgeglichene Buchungen auf dem Gerät gehen dabei verloren. Alte Buchungen behalten den Gerätenamen.`)) return;
    try {
      await api.deleteDevice(d.id);
      refreshDevices();
    } catch (err) {
      alert('Löschen gescheitert: ' + (err as Error).message);
    }
  }
  const activeCount = devices.filter((d) => d.is_active).length;
  const onlineCount = devices.filter((d) => isDeviceOnline(d)).length;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-white">Geräte</h1>
        <p className="text-kiosk-on-surface-variant">Tablets und Handys mit der Kiosk-App: Schlüssel, Freigabe, Texte, Abgleiche</p>
      </div>

          <Card>
            <CardHeader 
              title="Registrierte Geräte" 
              subtitle={`${onlineCount} online · ${activeCount} von ${devices.length} freigegeben (online = Abgleich in den letzten 5 Minuten)`}
              action={<div className="flex flex-wrap gap-2 justify-end"><AppDownload /><Button size="sm" onClick={() => setIsAddOpen(true)}>Gerät hinzufügen</Button></div>}
            />
            <Table
              columns={[
                { key: 'name', header: 'Name', render: (d) => d.name || <span className="text-kiosk-on-surface-variant italic">Unbenannt</span> },
                { key: 'device_id', header: 'ID', render: (d) => <code className="text-sm">{d.id}</code> },
                { key: 'online', header: 'Verbindung', render: (d) => (
                  <span className={cn(
                    'inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs',
                    isDeviceOnline(d) ? 'bg-green-500/20 text-green-400' : 'bg-kiosk-surface-variant text-kiosk-on-surface-variant'
                  )}>
                    {isDeviceOnline(d) ? <Wifi className="w-3 h-3" /> : <WifiOff className="w-3 h-3" />}
                    {isDeviceOnline(d) ? 'Online' : 'Offline'}
                  </span>
                )},
                { key: 'status', header: 'Zugang', render: (d) => (
                  <span className={cn(
                    'inline-flex px-2 py-0.5 rounded-full text-xs',
                    d.is_active ? 'bg-green-500/20 text-green-400' : 'bg-red-500/20 text-red-400'
                  )}>
                    {d.is_active ? 'Freigegeben' : 'Gesperrt'}
                  </span>
                )},
                { key: 'card_arrow', header: 'Karten-Pfeil', render: (d) => (
                  <select
                    className="bg-kiosk-surface-variant rounded px-2 py-1 text-sm"
                    title="Zeigt am Tablet, wo die Karte aufgelegt wird (dort sitzt die NFC-Antenne)"
                    value={d.card_arrow ?? 'none'}
                    onChange={(e) => updateDevice.mutate({ id: d.id, data: { cardArrow: e.target.value as CardArrow } })}
                  >
                    <option value="none">Kein Pfeil</option>
                    <option value="left">Links</option>
                    <option value="right">Rechts</option>
                    <option value="top">Oben</option>
                    <option value="bottom">Unten</option>
                  </select>
                )},
                { key: 'last_sync', header: 'Letzter Sync', render: (d) => d.last_sync_at ? formatRelativeTime(d.last_sync_at) : 'Nie' },
                { key: 'api_key', header: 'Schlüssel', render: (d) => d.api_key ? <code className="text-xs">{d.api_key}…</code> : <span className="text-kiosk-on-surface-variant">—</span> },
                { key: 'actions', header: 'Aktionen', render: (d) => (
                  <div className="flex gap-2">
                    <Button variant="ghost" size="sm" onClick={() => { setEditingDeviceId(d.id); setDeviceName(d.name || ''); setIsModalOpen(true); }}>
                      Umbenennen
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => updateDevice.mutate({ id: d.id, data: { isActive: !d.is_active } })}>
                      {d.is_active ? 'Sperren' : 'Freigeben'}
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => void rotate(d)} title="Neuen Schlüssel erzeugen, alter wird ungültig">
                      Neuer Schlüssel
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => void remove(d)} title="Gerät löschen">
                      <span className="text-red-400">Löschen</span>
                    </Button>
                  </div>
                )},
              ]}
              data={devices}
              keyExtractor={(d) => d.id.toString()}
              emptyMessage="Noch kein Gerät. Über „Gerät hinzufügen“ entsteht ein Schlüssel, den man in der App einträgt."
            />
          </Card>

          <TabletTextsCard />

          <Card>
            <CardHeader title="Übersicht" />
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-sm">
              <div className="p-4 bg-kiosk-surface-variant/50 rounded-lg">
                <p className="text-kiosk-on-surface-variant">Gesamt registriert</p>
                <p className="text-2xl font-bold text-white">{devices.length}</p>
              </div>
              <div className="p-4 bg-kiosk-surface-variant/50 rounded-lg">
                <p className="text-kiosk-on-surface-variant">Online</p>
                <p className="text-2xl font-bold text-green-400">{onlineCount}</p>
              </div>
              <div className="p-4 bg-kiosk-surface-variant/50 rounded-lg">
                <p className="text-kiosk-on-surface-variant">Gesperrt</p>
                <p className="text-2xl font-bold text-red-400">{devices.length - activeCount}</p>
              </div>
            </div>
          </Card>

          <Card>
            <CardHeader title="Letzte Abgleiche" subtitle="Die Geräte gleichen selbst ab: nach jeder Buchung, alle 2 Minuten bei laufender App, sonst alle 15 Minuten." />
            <Table
              columns={[
                { key: 'started_at', header: 'Zeit', render: (l) => formatRelativeTime(l.started_at) },
                { key: 'device', header: 'Gerät', render: (l) => devices.find((d) => d.id === l.device_id)?.name ?? '–' },
                { key: 'status', header: 'Status', render: (l) => (
                  <span className={cn(
                    'inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs',
                    l.status === 'success' ? 'bg-green-500/20 text-green-400' :
                    l.status === 'error' ? 'bg-red-500/20 text-red-400' :
                    'bg-yellow-500/20 text-yellow-400'
                  )}>
                    {l.status === 'success' && '✓'}
                    {l.status === 'error' && '✗'}
                    {l.status === 'processing' && <Loader2 className="w-3 h-3 animate-spin" />}
                    {l.status}
                  </span>
                )},
                { key: 'sent', header: 'Gesendet', render: (l) => l.transactions_sent },
                { key: 'accepted', header: 'Akzeptiert', render: (l) => l.transactions_accepted },
                { key: 'conflicts', header: 'Konflikte', render: (l) => l.transactions_conflicted },
                { key: 'error', header: 'Fehler', render: (l) => l.error_message || '—' },
              ]}
              data={syncLogs}
              keyExtractor={(l) => l.id.toString()}
              emptyMessage="Keine Sync-Logs verfügbar"
            />
          </Card>

      {/* Rename Device Modal */}
      <Modal isOpen={isModalOpen} onClose={closeRename} title="Gerät umbenennen">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (editingDeviceId !== null && deviceName.trim()) {
              await updateDevice.mutateAsync({ id: editingDeviceId, data: { name: deviceName.trim() } });
            }
            closeRename();
          }}
          className="space-y-4"
        >
          <Input
            label="Name"
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
            placeholder="z. B. Tablet Kantine, Handy Theke"
            autoFocus
          />
          <div className="flex justify-end gap-3 pt-4">
            <Button type="button" variant="secondary" onClick={closeRename}>Abbrechen</Button>
            <Button type="submit">Speichern</Button>
          </div>
        </form>
      </Modal>

      {/* Add Device Modal */}
      <Modal isOpen={isAddOpen} onClose={closeAdd} title={rotatedFor ? `Neuer Schlüssel: ${rotatedFor}` : 'Gerät hinzufügen'}>
        {newDeviceKey ? (
          <div className="space-y-4">
            <p className="text-sm text-kiosk-on-surface-variant">
              Diesen Schlüssel in der Kiosk-App unter „Einrichtung“ eintragen. Er wird nur jetzt angezeigt.
            </p>
            {!rotatedFor && <p className="text-sm text-kiosk-on-surface-variant">Noch keine App auf dem Gerät? APK herunterladen und installieren: <span className="inline-block mt-2"><AppDownload /></span></p>}
            <code className="block p-3 rounded-lg bg-kiosk-surface-variant text-white break-all select-all">{newDeviceKey}</code>
            <div className="flex justify-end gap-3 pt-2">
              <Button type="button" variant="secondary" onClick={() => navigator.clipboard?.writeText(newDeviceKey)}>Kopieren</Button>
              <Button type="button" onClick={closeAdd}>Fertig</Button>
            </div>
          </div>
        ) : (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!newDeviceName.trim()) return;
              const res = await createDevice.mutateAsync(newDeviceName.trim());
              setNewDeviceKey(res.apiKey);
            }}
            className="space-y-4"
          >
            <Input
              label="Name"
              value={newDeviceName}
              onChange={(e) => setNewDeviceName(e.target.value)}
              placeholder="z. B. Tablet Kantine"
              autoFocus
            />
            <div className="flex justify-end gap-3 pt-4">
              <Button type="button" variant="secondary" onClick={closeAdd}>Abbrechen</Button>
              <Button type="submit" disabled={createDevice.isPending}>Schlüssel erzeugen</Button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}
