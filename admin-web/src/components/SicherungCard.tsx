// Sicherung im Standalone-Betrieb (Verwaltung im Tablet, Betriebsmodi-Konzept 3.5). Am Server gibt es den
// Endpunkt nicht (404), dann erscheint weder die Karte noch der Hinweis.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, DatabaseBackup, Plus, Trash2 } from 'lucide-react';
import { Card, CardHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { api, ApiError } from '@/lib/api';
import { downloadUrl } from '@/lib/download';
import { formatDate } from '@/lib/utils';

type Ziel =
  | { type: 'ordner'; pfad: string }
  | { type: 'webdav'; url: string; benutzer: string; passwort: string; geheimGesetzt?: boolean }
  | { type: 's3'; endpoint: string; region: string; bucket: string; prefix: string; accessKey: string; secretKey: string; geheimGesetzt?: boolean };

export interface SicherungView {
  passwortGesetzt: boolean;
  ziele: Ziel[];
  ordnerVorschlaege: string[];
  status: { letzteSicherung: string | null; letzterVersuch: string | null; fehler: string | null; groesse: number | null };
  warnung: boolean;
  behalteTage: number;
}

const KEY = ['sicherung'];

/** null = keine Sicherung an diesem Server (Hauptserver). */
export function useSicherung() {
  return useQuery({
    queryKey: KEY,
    queryFn: () => api.request<SicherungView>('/sicherung').catch((e) => {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }),
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });
}

/** Deutlicher Hinweis oben in der Verwaltung, solange nicht gesichert wird. */
export function SicherungHinweis() {
  const { data } = useSicherung();
  if (!data?.warnung) return null;
  const text = !data.passwortGesetzt || data.ziele.length === 0
    ? 'Die Daten liegen nur auf diesem Tablet und werden nicht gesichert.'
    : data.status.letzteSicherung
      ? `Letzte Sicherung ${formatDate(data.status.letzteSicherung)}, seitdem schlägt sie fehl.`
      : 'Es gab noch keine erfolgreiche Sicherung.';
  return (
    <div className="mb-4 flex items-start gap-3 rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-300">
      <AlertTriangle className="w-5 h-5 shrink-0" />
      <div className="flex-1">
        {text} Geht das Tablet kaputt oder verloren, ist alles weg.{' '}
        <Link to="/settings?tab=sicherung" className="underline text-white">Sicherung einrichten</Link>
      </div>
    </div>
  );
}

const leer = (type: Ziel['type'], pfad = ''): Ziel =>
  type === 'ordner' ? { type, pfad }
    : type === 'webdav' ? { type, url: '', benutzer: '', passwort: '' }
      : { type, endpoint: '', region: 'garage', bucket: '', prefix: '', accessKey: '', secretKey: '' };

export function SicherungCard() {
  const qc = useQueryClient();
  const { data } = useSicherung();
  const [passwort, setPasswort] = useState('');
  const [ziele, setZiele] = useState<Ziel[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => { if (data) setZiele(data.ziele); }, [data]);

  const save = useMutation({
    mutationFn: () => api.request<SicherungView>('/sicherung', { method: 'PUT', body: JSON.stringify({ passwort: passwort || undefined, ziele }) }),
    onSuccess: (v) => { qc.setQueryData(KEY, v); setPasswort(''); setMsg('Gespeichert. Die erste Sicherung folgt gleich.'); },
  });
  const jetzt = useMutation({
    mutationFn: () => api.request<SicherungView>('/sicherung/jetzt', { method: 'POST' }),
    onSuccess: (v) => { qc.setQueryData(KEY, v); setMsg(v.status.fehler ? null : 'Gesichert.'); },
  });

  if (!data) return null;
  const set = (i: number, patch: Partial<Ziel>) => setZiele((z) => z.map((x, j) => (j === i ? ({ ...x, ...patch } as Ziel) : x)));
  const st = data.status;

  return (
    <Card>
      <CardHeader
        title="Sicherung"
        subtitle={`Die Daten liegen nur auf diesem Tablet. Gesichert wird verschlüsselt nach jeder Änderung (höchstens alle 2 Minuten) und mindestens täglich, je Tag eine Datei, ${data.behalteTage} Tage lang.`}
        icon={DatabaseBackup}
      />
      <div className="space-y-4">
        <div className="text-sm">
          {st.letzteSicherung
            ? <p className="text-green-400">Letzte Sicherung: {formatDate(st.letzteSicherung)}{st.groesse ? ` (${Math.round(st.groesse / 1024)} KB)` : ''}</p>
            : <p className="text-red-400">Noch nicht gesichert.</p>}
          {st.fehler && <p className="text-red-400">Fehler beim letzten Versuch ({st.letzterVersuch && formatDate(st.letzterVersuch)}): {st.fehler}</p>}
        </div>

        <Input
          type="password"
          label={data.passwortGesetzt ? 'Sicherungspasswort (leer lassen = bisheriges behalten)' : 'Sicherungspasswort (mindestens 8 Zeichen)'}
          value={passwort}
          onChange={(e) => setPasswort(e.target.value)}
          autoComplete="new-password"
          helperText="Ohne dieses Passwort lässt sich keine Sicherung öffnen. Gut aufbewahren, es steht nirgends sonst. Ältere Sicherungen bleiben mit ihrem Passwort."
        />

        {ziele.map((z, i) => (
          <div key={i} className="rounded-lg border border-kiosk-surface-variant p-3 space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-medium text-white">
                {z.type === 'ordner' ? 'Ordner auf dem Tablet / Speicherkarte' : z.type === 'webdav' ? 'Nextcloud / WebDAV' : 'S3 (z. B. Garage)'}
              </span>
              <Button variant="ghost" size="sm" onClick={() => setZiele((x) => x.filter((_, j) => j !== i))}>
                <Trash2 className="w-4 h-4 text-red-400" />
              </Button>
            </div>
            {z.type === 'ordner' && (
              <>
                <select className="w-full px-3 py-2 bg-kiosk-surface border border-kiosk-surface-variant rounded-lg text-white"
                  value={z.pfad} onChange={(e) => set(i, { pfad: e.target.value })}>
                  {[...new Set([...data.ordnerVorschlaege, z.pfad].filter(Boolean))].map((p, k) => (
                    <option key={p} value={p}>{k === 0 && p === data.ordnerVorschlaege[0] ? `Tablet-Speicher (${p})` : `Speicherkarte (${p})`}</option>
                  ))}
                </select>
                <p className="text-xs text-kiosk-on-surface-variant">
                  Wird beim Deinstallieren der App mit gelöscht. Hilft bei Fehlbedienung, nicht bei Verlust des Tablets;
                  dafür zusätzlich Nextcloud oder S3 einrichten oder die Speicherkarte herausnehmen und kopieren.
                </p>
              </>
            )}
            {z.type === 'webdav' && (
              <>
                <Input label="Ordner-Adresse" placeholder="https://cloud.example.org/remote.php/dav/files/NAME/Kiosk" value={z.url} onChange={(e) => set(i, { url: e.target.value })} />
                <div className="grid sm:grid-cols-2 gap-2">
                  <Input label="Benutzer" value={z.benutzer} onChange={(e) => set(i, { benutzer: e.target.value })} />
                  <Input label={z.geheimGesetzt ? 'App-Passwort (leer = bisheriges)' : 'App-Passwort'} type="password" value={z.passwort} onChange={(e) => set(i, { passwort: e.target.value })} />
                </div>
                <p className="text-xs text-kiosk-on-surface-variant">Der Ordner muss schon existieren. In Nextcloud unter Einstellungen → Sicherheit ein App-Passwort anlegen.</p>
              </>
            )}
            {z.type === 's3' && (
              <div className="grid sm:grid-cols-2 gap-2">
                <Input label="Endpunkt" placeholder="https://s3.example.org" value={z.endpoint} onChange={(e) => set(i, { endpoint: e.target.value })} />
                <Input label="Region" value={z.region} onChange={(e) => set(i, { region: e.target.value })} />
                <Input label="Bucket" value={z.bucket} onChange={(e) => set(i, { bucket: e.target.value })} />
                <Input label="Pfad im Bucket (optional)" value={z.prefix} onChange={(e) => set(i, { prefix: e.target.value })} />
                <Input label="Access Key" value={z.accessKey} onChange={(e) => set(i, { accessKey: e.target.value })} />
                <Input label={z.geheimGesetzt ? 'Secret Key (leer = bisheriger)' : 'Secret Key'} type="password" value={z.secretKey} onChange={(e) => set(i, { secretKey: e.target.value })} />
              </div>
            )}
          </div>
        ))}

        <div className="flex flex-wrap gap-2">
          {data.ordnerVorschlaege.length > 0 && (
            <Button variant="secondary" size="sm" onClick={() => setZiele((z) => [...z, leer('ordner', data.ordnerVorschlaege[data.ordnerVorschlaege.length - 1])])}>
              <Plus className="w-4 h-4 mr-1" /> Ordner
            </Button>
          )}
          <Button variant="secondary" size="sm" onClick={() => setZiele((z) => [...z, leer('webdav')])}><Plus className="w-4 h-4 mr-1" /> Nextcloud / WebDAV</Button>
          <Button variant="secondary" size="sm" onClick={() => setZiele((z) => [...z, leer('s3')])}><Plus className="w-4 h-4 mr-1" /> S3</Button>
        </div>

        <div className="flex flex-wrap gap-2 pt-2 border-t border-kiosk-surface-variant">
          <Button loading={save.isPending} onClick={() => { setMsg(null); save.mutate(); }}>Speichern</Button>
          <Button variant="secondary" loading={jetzt.isPending} disabled={!data.passwortGesetzt || data.ziele.length === 0}
            onClick={() => { setMsg(null); jetzt.mutate(); }}>Jetzt sichern</Button>
          <Button variant="secondary" disabled={!data.passwortGesetzt}
            onClick={() => { setMsg(null); downloadUrl('/api/admin/sicherung/datei', 'kiosk.kbak').catch((e: Error) => setMsg(e.message)); }}>
            Sicherung als Datei speichern …
          </Button>
        </div>
        {(save.error || jetzt.error) && <p className="text-sm text-red-400">{((save.error || jetzt.error) as Error).message}</p>}
        {msg && <p className="text-sm text-kiosk-on-surface-variant">{msg}</p>}
        <p className="text-xs text-kiosk-on-surface-variant">
          Wiederherstellen: Kiosk-App neu einrichten, „Nur dieses Tablet“ wählen, dann „Aus Sicherung wiederherstellen …“ und
          die .kbak-Datei mit dem Sicherungspasswort öffnen.
        </p>
      </div>
    </Card>
  );
}
