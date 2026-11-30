// Allgemeine Einstellungen: Name des Kiosks.
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Store } from 'lucide-react';
import { Card, CardHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { api } from '@/lib/api';
import type { SoldOutPlacement } from '@/types';
import { KIOSK_NAME_KEY } from '@/lib/kioskName';

export function GeneralSettingsCard() {
  const queryClient = useQueryClient();
  const { data } = useQuery({ queryKey: ['generalSettings'], queryFn: api.getGeneralSettings });
  const [name, setName] = useState('');
  const [seconds, setSeconds] = useState('10');
  const [session, setSession] = useState('30');
  const [soldOut, setSoldOut] = useState<SoldOutPlacement>('inline');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (data) { setName(data.kioskName); setSeconds(String(data.cartSeconds)); setSession(String(data.sessionSeconds)); setSoldOut(data.soldOutPlacement ?? 'inline'); }
  }, [data]);

  const save = useMutation({
    mutationFn: () => api.updateGeneralSettings({ kioskName: name.trim(), cartSeconds: Number(seconds), sessionSeconds: Number(session), soldOutPlacement: soldOut }),
    onSuccess: (d) => {
      queryClient.setQueryData(['generalSettings'], d);
      queryClient.setQueryData(KIOSK_NAME_KEY, d.kioskName);
      setSaved(true);
    },
  });
  const secondsOk = /^\d+$/.test(seconds) && Number(seconds) <= 300;
  const sessionOk = /^\d+$/.test(session) && Number(session) >= 10 && Number(session) <= 600;
  const changed = !!data && (name.trim() !== data.kioskName || Number(seconds) !== data.cartSeconds || Number(session) !== data.sessionSeconds || soldOut !== (data.soldOutPlacement ?? 'inline'));

  return (
    <Card>
      <CardHeader
        title="Allgemein"
        subtitle="Steht auf der Kundenseite, in der Verwaltung, in den E-Mails und oben auf den Geräten (ab App 1.6.1, nach dem nächsten Abgleich)."
        icon={Store}
      />
      <div className="space-y-4 max-w-md">
        <Input
          label="Name"
          value={name}
          maxLength={60}
          placeholder="z. B. JJOSHTECH Kiosk"
          onChange={(e) => { setName(e.target.value); setSaved(false); }}
          error={save.isError ? (save.error as Error).message : undefined}
        />
        <Input
          label="Warenkorb: automatisch kaufen nach … Sekunden"
          inputMode="numeric"
          value={seconds}
          onChange={(e) => { setSeconds(e.target.value.replace(/[^0-9]/g, '')); setSaved(false); }}
          error={secondsOk ? undefined : '0 bis 300'}
        />
        <p className="-mt-2 text-xs text-kiosk-on-surface-variant">
          Am Gerät und auf der Kundenseite läuft nach jeder Änderung am Warenkorb ein Countdown; danach wird gekauft.
          0 = nie automatisch, nur über „Kaufen“. Gilt nach dem nächsten Abgleich (App ab 1.11).
        </p>
        <Input
          label="Gerät: Kunde abmelden nach … Sekunden ohne Bedienung"
          inputMode="numeric"
          value={session}
          onChange={(e) => { setSession(e.target.value.replace(/[^0-9]/g, '')); setSaved(false); }}
          error={sessionOk ? undefined : '10 bis 600'}
        />
        <p className="-mt-2 text-xs text-kiosk-on-surface-variant">
          Danach zeigt das Gerät wieder „Karte auflegen“. Ein laufender Warenkorb-Countdown wird abgewartet. Gilt nach dem nächsten Abgleich (App ab 1.12).
        </p>
        <label className="block text-sm">
          <span className="mb-1 block text-kiosk-on-surface">Ausverkaufte Produkte</span>
          <select
            className="w-full bg-kiosk-surface-variant rounded px-3 py-2"
            value={soldOut}
            onChange={(e) => { setSoldOut(e.target.value as SoldOutPlacement); setSaved(false); }}
          >
            <option value="inline">Wie sortiert (ausgegraut)</option>
            <option value="start">Am Anfang</option>
            <option value="end">Am Ende</option>
            <option value="hide">Ausblenden</option>
          </select>
        </label>
        <p className="-mt-2 text-xs text-kiosk-on-surface-variant">
          Gilt an den Geräten (App ab 1.14, nach dem nächsten Abgleich) und auf der Kundenseite. Ausverkauft heißt: Verkaufsraum laut Bestand leer.
        </p>
        <div className="flex items-center gap-3">
          <Button onClick={() => save.mutate()} loading={save.isPending} disabled={!changed || !name.trim() || !secondsOk || !sessionOk}>Speichern</Button>
          {saved && !changed && <span className="text-sm text-green-400">Gespeichert</span>}
        </div>
      </div>
    </Card>
  );
}
