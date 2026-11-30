// Einstellungen „Standard-Aufschläge“: globale Marge, Steuer und Pfand. Kategorien können sie überschreiben,
// Produkte erben sie, solange dort „Standard“ angehakt ist.
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Percent } from 'lucide-react';
import { Card, CardHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { api } from '@/lib/api';
import { SURCHARGE_KEYS, SURCHARGE_LABEL, type PricingDefaults, type SurchargeKey } from '@/lib/pricing';
import { SurchargeInput, surchargeFromText, textFromSurcharge, type SurchargeText } from '@/components/SurchargeInput';

const HINT: Record<SurchargeKey, string> = { margin: 'auf den Einkaufspreis', tax: 'auf das Netto, z. B. 19 oder 7 %', deposit: 'obendrauf, z. B. 0,25 €' };

export function PricingDefaultsCard() {
  const queryClient = useQueryClient();
  const { data } = useQuery({ queryKey: ['pricingDefaults'], queryFn: api.getPricingDefaults });
  const [texts, setTexts] = useState<Record<SurchargeKey, SurchargeText>>({
    margin: textFromSurcharge(null, 'pct'), tax: textFromSurcharge(null, 'pct'), deposit: textFromSurcharge(null, 'abs'),
  });
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    if (!data) return;
    setTexts({ margin: textFromSurcharge(data.margin, 'pct'), tax: textFromSurcharge(data.tax, 'pct'), deposit: textFromSurcharge(data.deposit, 'abs') });
  }, [data]);

  const parsed = Object.fromEntries(SURCHARGE_KEYS.map((k) => [k, surchargeFromText(texts[k])])) as Record<SurchargeKey, PricingDefaults[SurchargeKey] | undefined>;
  const ok = SURCHARGE_KEYS.every((k) => parsed[k] !== undefined);

  const save = useMutation({
    mutationFn: () => api.updatePricingDefaults(parsed as PricingDefaults),
    onSuccess: (d) => {
      const { repriced, ...defaults } = d;
      queryClient.setQueryData(['pricingDefaults'], defaults);
      queryClient.invalidateQueries({ queryKey: ['products'] });
      queryClient.invalidateQueries({ queryKey: ['categories'] });
      setResult(repriced ? `Gespeichert, ${repriced} ${repriced === 1 ? 'Preis' : 'Preise'} neu berechnet` : 'Gespeichert');
    },
  });

  return (
    <Card>
      <CardHeader
        title="Standard-Aufschläge"
        subtitle="Gelten für alle Produkte, die bei Marge, Steuer oder Pfand „Standard“ angehakt haben. Eine Kategorie kann eigene Werte haben."
        icon={Percent}
      />
      <div className="space-y-4 max-w-md">
        {SURCHARGE_KEYS.map((k) => (
          <SurchargeInput key={k} label={SURCHARGE_LABEL[k]} text={texts[k]} hint={HINT[k]}
            onChange={(t) => { setTexts({ ...texts, [k]: t }); setResult(null); }} />
        ))}
        <p className="text-xs text-kiosk-on-surface-variant">
          Leer bedeutet kein Aufschlag. Beim Speichern werden die berechneten Preise aller erbenden Produkte neu gerechnet
          (mit Rundung). Festpreise ändern sich nicht; dort zählen Steuer und Pfand nur für die Gewinnrechnung.
        </p>
        <div className="flex items-center gap-3">
          <Button onClick={() => save.mutate()} loading={save.isPending} disabled={!ok}>Speichern</Button>
          {result && <span className="text-sm text-green-400">{result}</span>}
          {save.isError && <span className="text-sm text-red-400">{(save.error as Error).message}</span>}
        </div>
      </div>
    </Card>
  );
}
