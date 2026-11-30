// Active-Active (Betriebsmodi-Konzept, 3d): Wurde dieselbe Karte auf zwei Knoten gleichzeitig verschiedenen Konten
// zugeordnet, behält das Konto mit der früheren Zuordnung sie. Hier sieht der Admin die Fälle und erledigt sie.
// Ohne offene Hinweise erscheint nichts.

import { AlertTriangle, Check } from 'lucide-react';
import { Card, CardHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { useCardConflicts, useResolveCardConflict } from '@/hooks/useQueries';
import { formatDate, parseUid } from '@/lib/utils';
import type { CardConflictParty } from '@/types';

function party(p: CardConflictParty | null) {
  if (!p) return <span className="italic">gelöschtes Konto</span>;
  return (
    <>
      <span className="font-medium text-white">{p.name}</span>
      {p.deleted && <span className="text-kiosk-on-surface-variant"> (gelöscht)</span>}
    </>
  );
}

export function CardConflictsCard() {
  const { data: conflicts = [] } = useCardConflicts();
  const resolve = useResolveCardConflict();
  if (!conflicts.length) return null;

  return (
    <Card className="border border-yellow-500/30">
      <CardHeader
        title={conflicts.length === 1 ? 'Karte doppelt vergeben' : `${conflicts.length} Karten doppelt vergeben`}
        subtitle="Zwei Geräte haben dieselbe Karte gleichzeitig verschiedenen Konten zugeordnet. Die frühere Zuordnung gilt. Bei Bedarf die Karte unten umhängen, dann erledigen."
        icon={AlertTriangle}
      />
      <ul className="divide-y divide-kiosk-surface-variant">
        {conflicts.map((c) => {
          const moved = c.currentEmployeeId !== (c.kept?.id ?? null);
          return (
            <li key={c.id} className="flex flex-col sm:flex-row sm:items-center gap-2 py-2">
              <div className="flex-1 text-sm text-kiosk-on-surface">
                <code className="font-mono text-kiosk-primary">{parseUid(c.uid)}</code>
                {' bleibt bei '}{party(c.kept)}
                {', '}{party(c.lost)}{' hat sie nicht bekommen.'}
                {moved && <span className="text-kiosk-on-surface-variant"> Inzwischen anders zugeordnet.</span>}
                <span className="block text-xs text-kiosk-on-surface-variant">{formatDate(c.createdAt)}</span>
              </div>
              <Button
                variant="secondary"
                size="sm"
                disabled={resolve.isPending}
                onClick={() => resolve.mutate(c.id)}
              >
                <Check className="w-4 h-4 mr-1" />
                Erledigt
              </Button>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
