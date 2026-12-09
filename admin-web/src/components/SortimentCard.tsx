// Sortiment als Datei: herunterladen, auf einem anderen Server einspielen oder hier Gelöschtes wiederherstellen.
import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftRight } from 'lucide-react';
import { Card, CardHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { api } from '@/lib/api';
import { downloadUrl } from '@/lib/download';

export function SortimentCard() {
  const queryClient = useQueryClient();
  const file = useRef<HTMLInputElement>(null);
  const [overwrite, setOverwrite] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  const imp = useMutation({
    mutationFn: async (f: File) => api.importSortiment(await f.text(), overwrite),
    onSuccess: (r) => {
      const teile = [
        r.added && `${r.added} neu`,
        r.restored && `${r.restored} wiederhergestellt`,
        r.updated && `${r.updated} aktualisiert`,
        r.unchanged && `${r.unchanged} unverändert`,
      ].filter(Boolean);
      setDone(`Kategorien und Produkte: ${teile.join(', ') || 'nichts'}.${r.settings ? ' Einstellungen übernommen.' : ''}`);
      queryClient.invalidateQueries();
    },
  });

  return (
    <Card>
      <CardHeader
        title="Sortiment exportieren / importieren"
        subtitle="Kategorien, Produkte mit Bildern, Preisbausteinen und Mindestbestand sowie die Einstellungen. Ohne Kunden, Buchungen, Geräte, Admins und Bestand. Zum Übertragen auf einen zweiten Kiosk oder um versehentlich Gelöschtes zurückzuholen."
        icon={ArrowLeftRight}
      />
      <div className="space-y-3">
        <div className="flex flex-wrap gap-3">
          {/* Antwort kommt als Anhang: der Browser lädt herunter und bleibt auf der Seite */}
          <Button type="button" variant="secondary" onClick={() => { downloadUrl('/api/admin/sortiment/export', 'sortiment.json').catch((e: Error) => setDone(e.message)); }}>Exportieren</Button>
          <Button type="button" loading={imp.isPending} onClick={() => file.current?.click()}>Importieren …</Button>
        </div>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />
          <span>Vorhandenes mit der Datei überschreiben (Preise, Bilder, Einstellungen)</span>
        </label>
        <p className="text-xs text-kiosk-on-surface-variant">
          Abgeglichen wird über den Namen. Fehlendes kommt dazu, hier Gelöschtes wird wiederhergestellt (mit Verlauf und
          Bestand). Ohne Haken bleibt alles Vorhandene, wie es ist. Ist das Sortiment hier noch leer, werden auch die
          Einstellungen übernommen.
        </p>
        <input
          ref={file}
          type="file"
          accept="application/json,.json"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            setDone(null);
            const was = overwrite ? 'Vorhandene Produkte, Kategorien und Einstellungen werden mit der Datei überschrieben.' : 'Vorhandenes bleibt unverändert.';
            if (f && window.confirm(`„${f.name}“ importieren? ${was}`)) imp.mutate(f);
          }}
        />
      </div>
      {imp.isError && <p className="mt-3 text-sm text-red-400">{(imp.error as Error).message}</p>}
      {done && <p className="mt-3 text-sm text-kiosk-on-surface-variant">{done}</p>}
    </Card>
  );
}
