/**
 * Datenbank-Pool, der nur mit dem Leader schreibt.
 *
 * Steht vor der Datenbank ein reiner TCP-Lastverteiler über einen Postgres-Cluster (z. B. Patroni: ein Leader, sonst
 * Lese-Repliken), landet eine neue Verbindung auch auf einer Replik. Darum:
 * - Jede neue Verbindung fragt `pg_is_in_recovery()`. Replik → Verbindung verwerfen, kurz warten, neu verbinden.
 * - Fehler 25006 (read-only transaction, z. B. nach einem Leader-Wechsel): Die Verbindung fliegt aus dem Pool;
 *   `pool.query` wiederholt die Anfrage einmal. Transaktionen über `pool.connect()` werden nicht wiederholt (sie
 *   bekommen den Fehler), ihre Verbindung wird beim Zurückgeben aber ebenfalls verworfen.
 * - Neustart oder Leader-Wechsel (57P01/57P02/57P03): wie 25006, die Anfrage ist sicher nicht ausgeführt worden.
 *   Bricht eine Verbindung ohne Antwort ab (ECONNRESET, „Connection terminated“), fliegt sie raus, die Anfrage wird
 *   aber nicht wiederholt: Ob sie noch ausgeführt wurde, ist dann unklar (z. B. eine Buchung).
 * - Fehler an ruhenden oder ausgeliehenen Verbindungen werden protokolliert, nie ein Absturz (sonst „Unhandled 'error'
 *   event“ und Exit 1, sobald die Datenbank neu startet).
 * - Neue Verbindungen: Startet die Datenbank gerade (57P03) oder ist sie nicht erreichbar, wird wie bei einer Replik
 *   neu versucht.
 * Mit einem einzelnen normalen Postgres ändert sich nichts außer einer kurzen Abfrage je neuer Verbindung.
 */
import pg from 'pg';

const REPLIK = 'KIOSK_REPLIK';
const READ_ONLY = '25006';
/** Der Server hat die Anfrage sicher nicht ausgeführt: Verbindung verwerfen, Anfrage wiederholen. */
const RETRY = new Set([READ_ONLY, '57P01', '57P02', '57P03']);
/** Beim Verbinden: nichts ausgeführt, also neu versuchen. */
const CONNECT_RETRY = new Set([REPLIK, '57P01', '57P02', '57P03', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EHOSTUNREACH']);
const connectionLost = (e: unknown) => /Connection terminated|connection timeout/i.test((e as Error | null)?.message ?? '');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const code = (e: unknown) => (e as { code?: string } | null)?.code;

export interface LeaderPoolOptions extends pg.PoolConfig {
  /** Abfrage, die eine Spalte r liefert: true = Replik. Nur für Tests änderbar. */
  recoveryQuery?: string;
  /** Versuche, bis ein Leader gefunden ist (Standard 10), und Pause dazwischen (Standard 500 ms). */
  leaderAttempts?: number;
  leaderPauseMs?: number;
}

type Cb = (err: Error | undefined, client?: pg.PoolClient, done?: (release?: unknown) => void) => void;

/** pg.Pool mit Leader-Prüfung; Typ und Verhalten sonst wie pg.Pool. */
export function leaderPool(opts: LeaderPoolOptions = {}): pg.Pool {
  const { recoveryQuery = 'SELECT pg_is_in_recovery() AS r', leaderAttempts = 10, leaderPauseMs = 500, ...rest } = opts;
  const pool = new pg.Pool({
    ...rest,
    verify: (client: pg.PoolClient, done: (err?: Error) => void) => {
      client.query(recoveryQuery).then(
        (res) => done(res.rows[0]?.r ? Object.assign(new Error('Datenbank ist eine Lese-Replik'), { code: REPLIK }) : undefined),
        // Kennt die Datenbank die Funktion nicht (42883, z. B. eingebettetes Postgres), ist sie kein Cluster: annehmen.
        (e) => done(code(e) === '42883' ? undefined : e),
      );
    },
  } as pg.PoolConfig);
  // Ruhende Verbindung abgebrochen (Neustart der Datenbank): pg-pool hat sie schon entfernt, nur protokollieren.
  pool.on('error', (e) => console.warn(`Datenbank: ruhende Verbindung verloren (${code(e) ?? ''} ${e.message})`));
  const connect = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
  const query = pool.query.bind(pool) as (...a: unknown[]) => Promise<unknown>;

  const leader = async (): Promise<pg.PoolClient> => {
    for (let i = 1; ; i++) {
      try {
        return watch(await connect());
      } catch (e) {
        if (!(CONNECT_RETRY.has(code(e) ?? '') || connectionLost(e)) || i >= leaderAttempts) throw e;
        await sleep(leaderPauseMs);
      }
    }
  };
  // pg-pool ruft intern this.connect(callback) auf (pool.query); darum beide Formen.
  (pool as unknown as { connect: unknown }).connect = (cb?: Cb) => {
    const p = leader();
    if (!cb) return p;
    p.then((c) => cb(undefined, c, c.release as (r?: unknown) => void), (e) => cb(e as Error));
    return undefined;
  };
  (pool as unknown as { query: unknown }).query = (...args: unknown[]) => {
    if (args.some((a) => typeof a === 'function')) return query(...args); // Callback-Form unverändert (nutzt der Code nicht)
    return query(...args).catch((e) => (RETRY.has(code(e) ?? '') ? query(...args) : Promise.reject(e)));
  };
  return pool;
}

/** Merkt sich 25006/57P0x und Abbrüche an der Verbindung und verwirft sie dann beim release(). */
function watch(client: pg.PoolClient): pg.PoolClient {
  const c = client as pg.PoolClient & { __kioskKaputt?: boolean; __kioskWatched?: boolean; __kioskAus?: boolean };
  if (!c.__kioskWatched) {
    c.__kioskWatched = true;
    // Abbruch, während die Verbindung ausgeliehen ist (z. B. in einer Transaktion zwischen zwei Abfragen): nicht abstürzen.
    c.on('error', (e) => {
      if (!c.__kioskAus) return; // ruhend: meldet der Pool selbst
      c.__kioskKaputt = true;
      console.warn(`Datenbank: ausgeliehene Verbindung verloren (${code(e) ?? ''} ${e.message})`);
    });
    const query = c.query.bind(c) as (...a: unknown[]) => unknown;
    (c as { query: unknown }).query = (...a: unknown[]) => {
      const r = query(...a);
      if (r && typeof (r as Promise<unknown>).then === 'function') {
        (r as Promise<unknown>).catch((e) => { if (RETRY.has(code(e) ?? '') || connectionLost(e)) c.__kioskKaputt = true; });
      }
      return r;
    };
  }
  c.__kioskAus = true;
  const release = c.release;
  c.release = (err?: Error | boolean) => {
    c.__kioskAus = false;
    return release(err || (c.__kioskKaputt ? Object.assign(new Error('Verbindung unbrauchbar'), { code: READ_ONLY }) : undefined));
  };
  return c;
}
