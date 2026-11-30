import type { Pool } from 'pg';
import { ClockDriftError, nodeId } from './hlc.js';
import { exportChanges, importChanges, SYNC_V2_PAGE, type SyncV2Response, type WireChange } from './replication.js';

/**
 * Abgleich v2 aus Sicht des Tablets (Betriebsmodi Abschnitt 4a): Der eingebettete Server am Tablet (Weg B) schickt
 * sein Änderungsprotokoll an den Hauptserver (POST /api/device/sync/v2) und übernimmt dessen Änderungen.
 *
 * - Geschickt werden nur eigene Einträge (Stempel mit der eigenen Knoten-ID). Was vom Server oder über ihn von
 *   einem anderen Tablet kam, hat der Server schon.
 * - Vom Server zurückgestellte Einträge (deferred, Uhr dieses Tablets geht vor) werden bei jedem Abgleich wieder
 *   mitgeschickt, bis er sie annimmt.
 * - Der Stand steht in upstream_sync und wird nach jedem Schritt gespeichert. Bricht ein Abgleich ab (Netz weg,
 *   Absturz), wiederholt der nächste höchstens schon Übernommenes; das ist auf beiden Seiten ohne Wirkung.
 * - Geht die Uhr dieses Tablets mehr als 5 min nach, lehnt die eigene Datenbank die Server-Einträge ab
 *   (ClockDriftError). Dann bleibt server_seq stehen, der Fehler steht in last_error, eigene Änderungen sind
 *   trotzdem geschickt.
 * - Meldet sich ein anderer Server (andere Knoten-ID) als beim ersten Abgleich, wird nichts übernommen.
 */

export class UpstreamError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

export interface UpstreamConfig {
  /** Adresse des Hauptservers, z. B. https://kiosk.example.org */
  url: string;
  /** Geräteschlüssel dieses Tablets (wie beim Abgleich v1). */
  deviceKey: string;
  /** Zum Testen austauschbar. */
  fetch?: typeof fetch;
  /** Zeitlimit je Anfrage. */
  timeoutMs?: number;
}

export interface UpstreamResult {
  /** Eigene Einträge, die an den Server gingen (auch erneut geschickte). */
  sent: number;
  /** Davon beim Server wirksam. */
  applied: number;
  /** Server-Einträge, die hier etwas bewirkt haben. */
  received: number;
  /** Eigene Einträge, die der Server wegen Uhrvorlaufs zurückgestellt hat. */
  deferred: number;
  clockDrift: boolean;
  cardConflicts: number;
  /** Anzahl Anfragen an den Server. */
  requests: number;
}

interface State {
  server_node: string | null;
  sent_seq: string;
  server_seq: string;
  deferred: string[];
}

/** Höchstens so viele Anfragen je Abgleich (Schutz gegen eine Endlosschleife bei einem fehlerhaften Server). */
const MAX_REQUESTS = 1000;

const running = new WeakMap<Pool, Promise<UpstreamResult>>();

/** Ein vollständiger Abgleich. Läuft schon einer, wird auf ihn gewartet statt einen zweiten zu starten. */
export function syncUpstream(pool: Pool, cfg: UpstreamConfig): Promise<UpstreamResult> {
  const busy = running.get(pool);
  if (busy) return busy;
  const run = (async () => {
    try {
      const result = await runUpstream(pool, cfg);
      await pool.query(
        'UPDATE upstream_sync SET clock_drift = $1, last_ok_at = NOW(), last_error = NULL, last_error_at = NULL',
        [result.clockDrift]
      );
      return result;
    } catch (e) {
      await pool.query('UPDATE upstream_sync SET last_error = $1, last_error_at = NOW()', [(e as Error).message]).catch(() => {});
      throw e;
    } finally {
      running.delete(pool);
    }
  })();
  running.set(pool, run);
  return run;
}

async function runUpstream(pool: Pool, cfg: UpstreamConfig): Promise<UpstreamResult> {
  const own = await nodeId(pool);
  const st = (await pool.query<State>('SELECT server_node, sent_seq, server_seq, deferred FROM upstream_sync')).rows[0];
  if (!st) throw new UpstreamError('upstream_sync fehlt (Schema nicht eingespielt)');
  let sentSeq = Number(st.sent_seq);
  let serverSeq = Number(st.server_seq);
  // Zurückgestellte Einträge, die in diesem Abgleich noch nicht wieder geschickt wurden, und neu zurückgestellte.
  const oldDeferred = new Set(st.deferred.map(Number));
  const newDeferred: number[] = [];
  // Ab hier wird das eigene Protokoll gelesen: beim ältesten zurückgestellten Eintrag, sonst nach sent_seq.
  let cursor = oldDeferred.size ? Math.min(...oldDeferred) - 1 : sentSeq;
  const result: UpstreamResult = { sent: 0, applied: 0, received: 0, deferred: 0, clockDrift: false, cardConflicts: 0, requests: 0 };

  for (;;) {
    const page = await exportChanges(pool, cursor, SYNC_V2_PAGE);
    const changes = page.changes.filter((c) => c.hlc.endsWith(own) && (c.seq > sentSeq || oldDeferred.has(c.seq)));
    if (result.requests >= MAX_REQUESTS) throw new UpstreamError('Abgleich bricht ab: zu viele Anfragen');
    const res = await post(cfg, { nodeId: own, afterSeq: serverSeq, changes });
    result.requests++;
    if (st.server_node && res.nodeId !== st.server_node) {
      throw new UpstreamError(`Anderer Server (Knoten ${res.nodeId}, erwartet ${st.server_node}); nichts übernommen`);
    }
    st.server_node = res.nodeId;

    // Geschickt: Stand vor dem Übernehmen sichern, damit ein Fehler dort nichts doppelt schicken lässt.
    for (const c of changes) oldDeferred.delete(c.seq);
    newDeferred.push(...res.deferred);
    cursor = page.lastSeq;
    sentSeq = Math.max(sentSeq, page.lastSeq);
    result.sent += changes.length;
    result.applied += res.applied;
    result.clockDrift ||= res.clockDrift;
    result.cardConflicts += res.cardConflicts;
    await pool.query('UPDATE upstream_sync SET server_node = $1, sent_seq = $2, deferred = $3', [
      res.nodeId,
      sentSeq,
      [...oldDeferred, ...newDeferred].sort((a, b) => a - b),
    ]);

    if (res.changes.length) {
      try {
        const imp = await importChanges(pool, res.changes);
        result.received += imp.applied;
        result.cardConflicts += imp.cardConflicts;
      } catch (e) {
        if (e instanceof ClockDriftError) {
          throw new UpstreamError(`Die Uhr dieses Tablets geht nach, Änderungen des Servers nicht übernommen: ${e.message}`);
        }
        throw e;
      }
    }
    serverSeq = res.lastSeq;
    await pool.query('UPDATE upstream_sync SET server_seq = $1', [serverSeq]);

    // Weiter, solange eigene Einträge ungelesen sind oder der Server noch mehr hat. Das Übernehmen hängt neue
    // (fremde) Einträge an das eigene Protokoll; sie werden gelesen und übergangen.
    const { rows } = await pool.query<{ n: string | null }>('SELECT MAX(seq) AS n FROM change_log');
    if (!res.more && cursor >= Number(rows[0].n ?? 0)) break;
  }
  result.deferred = newDeferred.length + oldDeferred.size;
  return result;
}

async function post(cfg: UpstreamConfig, body: { nodeId: string; afterSeq: number; changes: WireChange[] }): Promise<SyncV2Response> {
  const f = cfg.fetch ?? fetch;
  const url = `${cfg.url.replace(/\/+$/, '')}/api/device/sync/v2`;
  let res: Response;
  try {
    res = await f(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.deviceKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 60_000),
    });
  } catch (e) {
    throw new UpstreamError(`Server nicht erreichbar: ${(e as Error).message}`);
  }
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (!res.ok) {
    const msg = (json as { error?: string } | null)?.error ?? text.slice(0, 200);
    throw new UpstreamError(`Server antwortet ${res.status}: ${msg}`, res.status);
  }
  const r = json as SyncV2Response | null;
  if (!r || typeof r.nodeId !== 'string' || !Array.isArray(r.changes) || typeof r.lastSeq !== 'number' || !Array.isArray(r.deferred)) {
    throw new UpstreamError('Unerwartete Antwort des Servers');
  }
  return r;
}

/** Stand für die Anzeige (Verwaltung am Tablet, später Abschnitt 7). */
export async function upstreamStatus(pool: Pool) {
  const { rows } = await pool.query(
    `SELECT server_node, sent_seq::float8 AS sent_seq, server_seq::float8 AS server_seq, cardinality(deferred) AS deferred,
            clock_drift, last_ok_at, last_error, last_error_at FROM upstream_sync`
  );
  return rows[0];
}

/**
 * Regelmäßig abgleichen (alle intervalMs, Fehler nur protokolliert). Gibt eine Funktion zum Beenden zurück.
 * Gestartet wird das am Tablet, wenn KIOSK_UPSTREAM_URL gesetzt ist (index.ts).
 */
export function startUpstreamSync(pool: Pool, cfg: UpstreamConfig, intervalMs = 30_000): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async () => {
    try {
      await syncUpstream(pool, cfg);
    } catch (e) {
      console.warn(`Abgleich mit ${cfg.url}: ${(e as Error).message}`);
    }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };
  timer = setTimeout(tick, 0);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
