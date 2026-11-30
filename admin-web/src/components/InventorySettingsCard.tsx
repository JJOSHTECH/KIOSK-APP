// Einstellungen „Lager und Preise“: Meldung bei niedrigem Bestand, Empfänger, Preisvorschlag für Festpreise.
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Boxes } from 'lucide-react';
import { Card, CardHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { api } from '@/lib/api';
import type { InventorySettings } from '@/types';
import { presetKey, roundPrice, ROUNDING_PRESETS, type Rounding } from '@/lib/pricing';

const exampleLabel = (r: Rounding) => (roundPrice(144, r) / 100).toFixed(2).replace('.', ',') + ' €';

export function InventorySettingsCard() {
  const queryClient = useQueryClient();
  const { data } = useQuery({ queryKey: ['inventorySettings'], queryFn: api.getInventorySettings });
  const [alerts, setAlerts] = useState(true);
  const [recipients, setRecipients] = useState('');
  const [margin, setMargin] = useState('20');
  const [round, setRound] = useState('10');
  // globale Rundung berechneter Preise: '' = aus, sonst Schlüssel aus ROUNDING_PRESETS
  const [roundKey, setRoundKey] = useState('');
  const [roundDown, setRoundDown] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    if (!data) return;
    setAlerts(data.lowStockAlerts);
    setRecipients(data.recipients.join(', '));
    setMargin(String(data.suggestMarginPct / 100).replace('.', ','));
    setRound(String(data.suggestRoundCents));
    setRoundKey(presetKey(data.rounding));
    setRoundDown(!!data.rounding?.down);
  }, [data]);

  const list = recipients.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  const marginNum = parseFloat(margin.replace(',', '.'));
  const marginOk = Number.isFinite(marginNum) && marginNum >= 0 && marginNum <= 1000;
  const roundOk = /^\d+$/.test(round) && Number(round) <= 100;
  const mailsOk = list.every((m) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m)) && list.length <= 10;

  const preset = ROUNDING_PRESETS.find((p) => p.key === roundKey);
  const save = useMutation({
    mutationFn: () => {
      const s: InventorySettings = {
        lowStockAlerts: alerts,
        recipients: list,
        suggestMarginPct: Math.round(marginNum * 100),
        suggestRoundCents: Number(round),
        rounding: preset ? { step: preset.step, minus: preset.minus, down: roundDown } : null,
      };
      return api.updateInventorySettings(s);
    },
    onSuccess: (d) => {
      queryClient.setQueryData(['inventorySettings'], d);
      queryClient.invalidateQueries({ queryKey: ['products'] });
      setSaved(d.repriced ? `Gespeichert, ${d.repriced} ${d.repriced === 1 ? 'Preis' : 'Preise'} neu gerundet` : 'Gespeichert');
    },
  });
  const touch = () => setSaved(null);

  return (
    <Card>
      <CardHeader
        title="Lager, Rundung und Preisvorschläge"
        subtitle="Meldung bei niedrigem Bestand, Rundung berechneter Preise und Preisvorschläge für Festpreis-Produkte."
        icon={Boxes}
      />
      <div className="space-y-4 max-w-md">
        <label className="flex items-center gap-2 text-sm text-white">
          <input type="checkbox" checked={alerts} onChange={(e) => { setAlerts(e.target.checked); touch(); }} />
          E-Mail, wenn ein Produkt seinen Mindestbestand erreicht
        </label>
        <Input
          label="Empfänger (mehrere mit Komma)"
          value={recipients}
          onChange={(e) => { setRecipients(e.target.value); touch(); }}
          placeholder="leer = alle Admins mit E-Mail-Adresse"
          error={mailsOk ? undefined : 'Bitte gültige E-Mail-Adressen (höchstens 10)'}
          disabled={!alerts}
        />
        <p className="-mt-2 text-xs text-kiosk-on-surface-variant">
          Den Mindestbestand stellst du je Produkt auf der Seite „Lager“ ein. Die Meldung kommt je Produkt einmal und erst wieder,
          wenn der Bestand dazwischen darüber lag. Geprüft wird alle 5 Minuten.
        </p>
        <div className="space-y-2">
          <label htmlFor="global-rounding" className="block text-sm font-medium text-kiosk-on-surface">Berechnete Preise runden (global)</label>
          <select id="global-rounding" className="input" value={roundKey} onChange={(e) => { setRoundKey(e.target.value); touch(); }}>
            <option value="">nicht runden</option>
            {ROUNDING_PRESETS.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
          </select>
          {preset && (
            <label className="flex items-center gap-2 text-sm text-kiosk-on-surface">
              <input type="checkbox" checked={roundDown} onChange={(e) => { setRoundDown(e.target.checked); touch(); }} />
              auch abrunden (auf den nächstgelegenen Wert – kann einen kleinen Verlust bringen)
            </label>
          )}
          <p className="text-xs text-kiosk-on-surface-variant">
            Beispiel: aus 1,44 € wird {preset ? exampleLabel({ step: preset.step, minus: preset.minus, down: roundDown }) : '1,44 €'}.
            Gilt für alle Produkte mit „wie global“; jedes Produkt kann eine eigene Regel haben. Beim Speichern werden die Preise neu gerundet.
          </p>
        </div>
        <Input label="Marge für Preisvorschläge bei Festpreisen (%)" inputMode="decimal" value={margin}
          onChange={(e) => { setMargin(e.target.value); touch(); }} error={marginOk ? undefined : '0 bis 1000'} />
        <Input label="Vorschlag aufrunden auf (Cent)" inputMode="numeric" value={round}
          onChange={(e) => { setRound(e.target.value.replace(/[^0-9]/g, '')); touch(); }} error={roundOk ? undefined : '0 bis 100'} />
        <p className="-mt-2 text-xs text-kiosk-on-surface-variant">
          Produkte mit berechnetem Preis nutzen ihre eigene Marge, Steuer und Pfand; ihr Vorschlag ist genau der Preis, der mit dem
          jüngsten Einkaufspreis herauskommt.
        </p>
        <div className="flex items-center gap-3">
          <Button onClick={() => save.mutate()} loading={save.isPending} disabled={!marginOk || !roundOk || !mailsOk}>Speichern</Button>
          {saved && <span className="text-sm text-green-400">{saved}</span>}
          {save.isError && <span className="text-sm text-red-400">{(save.error as Error).message}</span>}
        </div>
      </div>
    </Card>
  );
}
