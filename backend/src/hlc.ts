import type { Pool, PoolClient } from 'pg';

/**
 * Hybride Uhr (HLC) dieses Knotens, Betriebsmodi-Konzept Grundsatz 5.1. Die Uhr selbst lebt in der Datenbank
 * (Tabelle node_clock, Funktionen kiosk_hlc_now/kiosk_hlc_receive in schema.sql), damit Server und Tablet
 * (Weg B, gleiche Datenbank) dieselbe Umsetzung nutzen und Trigger sie aufrufen können.
 *
 * Format: '<ms 12 hex>-<Zähler 4 hex>-<Knoten-UUID>'. Wegen der festen Breite ordnet ein einfacher
 * Textvergleich wie die Uhr: erst Zeit, dann Zähler, dann Knoten.
 */
export const HLC_PATTERN = /^[0-9a-f]{12}-[0-9a-f]{4}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Höchstens so weit darf die Uhr eines anderen Knotens vorgehen (Grundsatz 5.3). */
export const MAX_CLOCK_DRIFT_MS = 5 * 60 * 1000;

export interface Hlc {
  ms: number;
  counter: number;
  node: string;
}

export function parseHlc(s: string): Hlc {
  if (!HLC_PATTERN.test(s)) throw new Error(`Ungültiger HLC-Zeitstempel: ${s}`);
  return { ms: parseInt(s.slice(0, 12), 16), counter: parseInt(s.slice(13, 17), 16), node: s.slice(18) };
}

export function formatHlc(h: Hlc): string {
  return `${h.ms.toString(16).padStart(12, '0')}-${h.counter.toString(16).padStart(4, '0')}-${h.node}`;
}

/** < 0, wenn a früher ist als b; 0 bei Gleichheit. */
export function compareHlc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Die Uhr des anderen Knotens geht mehr als MAX_CLOCK_DRIFT_MS vor. */
export class ClockDriftError extends Error {}

/** Zeitstempel für eine Änderung auf diesem Knoten. */
export async function hlcNow(db: Pool | PoolClient): Promise<string> {
  const { rows } = await db.query<{ hlc: string }>('SELECT kiosk_hlc_now() AS hlc');
  return rows[0].hlc;
}

/** Zeitstempel eines anderen Knotens übernehmen (Abgleich); die eigene Uhr rückt dahinter. */
export async function hlcReceive(db: Pool | PoolClient, remote: string): Promise<string> {
  try {
    const { rows } = await db.query<{ hlc: string }>('SELECT kiosk_hlc_receive($1, $2) AS hlc', [remote, MAX_CLOCK_DRIFT_MS]);
    return rows[0].hlc;
  } catch (e) {
    if ((e as { code?: string }).code === 'KH001') throw new ClockDriftError((e as Error).message);
    throw e;
  }
}

/** Knoten-ID dieser Datenbank. */
export async function nodeId(db: Pool | PoolClient): Promise<string> {
  const { rows } = await db.query<{ node_id: string }>('SELECT node_id FROM node_clock');
  return rows[0].node_id;
}
