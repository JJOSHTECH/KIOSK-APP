// Wie die Tablets die Karte nennen ("Kundenkarte", "Ausweis" …), mit Vorschau der Sätze am Tablet.
// Die Grammatik muss zu android/.../ui/CardWord.kt passen.

import { useEffect, useState } from 'react';
import { CreditCard } from 'lucide-react';
import { Card, CardHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { useTabletTexts, useUpdateTabletTexts } from '@/hooks/useQueries';
import type { CardGender } from '@/types';

const FORMS: Record<CardGender, { nom: string; acc: string; diesAcc: string; einAcc: string; deinAcc: string; deinDat: string; eigenAcc: string; aufgelegt: string }> = {
  f: { nom: 'die', acc: 'die', diesAcc: 'Diese', einAcc: 'eine', deinAcc: 'deine', deinDat: 'deiner', eigenAcc: 'die eigene', aufgelegt: 'Die aufgelegte' },
  m: { nom: 'der', acc: 'den', diesAcc: 'Diesen', einAcc: 'einen', deinAcc: 'deinen', deinDat: 'deinem', eigenAcc: 'den eigenen', aufgelegt: 'Der aufgelegte' },
  n: { nom: 'das', acc: 'das', diesAcc: 'Dieses', einAcc: 'ein', deinAcc: 'dein', deinDat: 'deinem', eigenAcc: 'das eigene', aufgelegt: 'Das aufgelegte' },
};

function previewSentences(term: string, gender: CardGender): string[] {
  const t = term.trim() || '…';
  const f = FORMS[gender];
  return [
    `${t} auflegen`,
    `${t} an das Tablet halten`,
    `${f.diesAcc} ${t} kennt das System noch nicht`,
    `Wähle dein Konto, um ${f.acc} ${t} damit zu verbinden.`,
    `${f.aufgelegt} ${t} wird mit deinem neuen Konto verbunden.`,
    `Zum Festlegen der PIN ${f.eigenAcc} ${t} auflegen`,
    `Mit ${f.deinDat} ${t} bezahlst du weiter ohne PIN.`,
  ];
}

const TERM_PATTERN = /^\p{L}[\p{L} -]*$/u;

export function TabletTextsCard() {
  const { data, isLoading } = useTabletTexts();
  const update = useUpdateTabletTexts();
  const [term, setTerm] = useState('');
  const [gender, setGender] = useState<CardGender>('f');
  const [arrowText, setArrowText] = useState('');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (data) {
      setTerm(data.cardTerm);
      setGender(data.cardGender);
      setArrowText(data.cardArrowText ?? '');
    }
  }, [data]);

  const trimmed = term.trim();
  const error =
    trimmed.length < 2 ? 'Mindestens 2 Zeichen'
    : trimmed.length > 30 ? 'Höchstens 30 Zeichen'
    : !TERM_PATTERN.test(trimmed) ? 'Nur Buchstaben, Leerzeichen und Bindestrich'
    : undefined;
  const arrowClean = arrowText.split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
  const arrowError = arrowClean.length > 60 ? 'Höchstens 60 Zeichen' : arrowClean.split('\n').length > 3 ? 'Höchstens 3 Zeilen' : undefined;
  const changed = !!data && (trimmed !== data.cardTerm || gender !== data.cardGender || arrowClean !== (data.cardArrowText ?? ''));

  const save = () => {
    setSaved(false);
    update.mutate({ cardTerm: trimmed, cardGender: gender, cardArrowText: arrowClean || undefined }, { onSuccess: () => setSaved(true) });
  };

  return (
    <Card>
      <CardHeader
        title="Bezeichnung der Karte"
        subtitle="So nennen die Geräte die Karte. Gilt ab App 1.5, nach dem nächsten Abgleich."
        icon={CreditCard}
      />
      <div className="grid gap-6 md:grid-cols-2">
        <div className="space-y-4">
          <Input
            label="Begriff"
            value={term}
            onChange={(e) => { setTerm(e.target.value); setSaved(false); }}
            placeholder="z. B. Kundenkarte, Ausweis, Chip"
            maxLength={30}
            error={term && error ? error : undefined}
            disabled={isLoading}
          />
          <div>
            <label htmlFor="card-gender" className="block text-sm font-medium text-kiosk-on-surface mb-1.5">
              Artikel
            </label>
            <select
              id="card-gender"
              className="input max-w-xs"
              value={gender}
              onChange={(e) => { setGender(e.target.value as CardGender); setSaved(false); }}
              disabled={isLoading}
            >
              <option value="f">die (die Kundenkarte)</option>
              <option value="m">der (der Ausweis)</option>
              <option value="n">das (das Badge)</option>
            </select>
          </div>
          <div>
            <label htmlFor="card-arrow-text" className="block text-sm font-medium text-kiosk-on-surface mb-1.5">
              Text am Karten-Pfeil
            </label>
            <textarea
              id="card-arrow-text"
              className="input"
              rows={3}
              value={arrowText}
              onChange={(e) => { setArrowText(e.target.value); setSaved(false); }}
              placeholder={`${trimmed || 'Kundenkarte'}\nhier`}
              disabled={isLoading}
            />
            <p className={`mt-1 text-xs ${arrowError ? 'text-red-400' : 'text-kiosk-on-surface-variant'}`}>
              {arrowError ?? 'Steht neben dem Pfeil, der zeigt, wo die Karte aufgelegt wird (Pfeil je Tablet unter Geräte). Höchstens 3 Zeilen. Leer = Begriff + „hier“. Ab App 1.20.'}
            </p>
          </div>
          <div className="flex items-center gap-3">
            <Button onClick={save} disabled={!changed || !!error || !!arrowError} loading={update.isPending}>
              Speichern
            </Button>
            {saved && !changed && <span className="text-sm text-green-400">Gespeichert</span>}
            {update.isError && <span className="text-sm text-red-400">{(update.error as Error).message}</span>}
          </div>
        </div>
        <div>
          <p className="text-sm font-medium text-kiosk-on-surface mb-2">Vorschau am Gerät</p>
          <ul className="space-y-1.5 text-sm text-kiosk-on-surface-variant">
            {previewSentences(term, gender).map((s) => (
              <li key={s} className="rounded-md bg-kiosk-surface-variant/50 px-3 py-1.5">{s}</li>
            ))}
          </ul>
        </div>
      </div>
    </Card>
  );
}
