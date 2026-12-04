// leaderPool: Repliken beim Verbinden meiden, nach 25006 Verbindung verwerfen und pool.query einmal wiederholen.
// Die "Replik" wird über eine Sequenz gespielt: Die ersten n neuen Verbindungen melden sich als Replik.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { leaderPool } from '../src/db.js';

const url = process.env.TEST_DATABASE_URL;
const DB = 'kiosk_test_leader';
const dbUrl = () => { const u = new URL(url!); u.pathname = '/' + DB; return u.toString(); };

describe.skipIf(!url)('leaderPool', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    const c = new pg.Client({ connectionString: dbUrl() });
    await c.connect();
    await c.query(`CREATE SEQUENCE replik; CREATE SEQUENCE ro;
      CREATE FUNCTION nur_lesend_einmal() RETURNS int LANGUAGE plpgsql AS $$
      BEGIN IF nextval('ro') = 1 THEN RAISE EXCEPTION 'cannot execute INSERT in a read-only transaction' USING ERRCODE = '25006'; END IF;
      RETURN pg_backend_pid(); END $$;`);
    await c.end();
  });
  afterAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.end();
  });

  it('normales Postgres: arbeitet wie pg.Pool', async () => {
    const pool = leaderPool({ connectionString: dbUrl(), max: 2 });
    expect((await pool.query('SELECT 1 AS x')).rows[0].x).toBe(1);
    const c = await pool.connect();
    expect((await c.query('SELECT 2 AS x')).rows[0].x).toBe(2);
    c.release();
    await pool.end();
  });

  it('verwirft Repliken beim Verbinden, bis ein Leader kommt', async () => {
    const pool = leaderPool({ connectionString: dbUrl(), max: 1, leaderPauseMs: 10,
      recoveryQuery: "SELECT nextval('replik') <= 3 AS r" });
    expect((await pool.query('SELECT 1 AS x')).rows[0].x).toBe(1);
    expect((await pool.query("SELECT last_value FROM replik")).rows[0].last_value).toBe('4');
    await pool.end();
  });

  it('gibt nach zu vielen Repliken auf', async () => {
    const pool = leaderPool({ connectionString: dbUrl(), leaderAttempts: 2, leaderPauseMs: 10,
      recoveryQuery: 'SELECT true AS r' });
    await expect(pool.query('SELECT 1')).rejects.toThrow(/Lese-Replik/);
    await pool.end();
  });

  it('25006: pool.query wiederholt einmal auf neuer Verbindung', async () => {
    const pool = leaderPool({ connectionString: dbUrl(), max: 1 });
    const vorher = (await pool.query('SELECT pg_backend_pid() AS p')).rows[0].p;
    const pid = (await pool.query('SELECT nur_lesend_einmal() AS p')).rows[0].p;
    expect(pid).not.toBe(vorher);
    await pool.end();
  });

  it('25006 in einer Transaktion: Fehler an den Aufrufer, Verbindung fliegt beim release raus', async () => {
    const reset = new pg.Client({ connectionString: dbUrl() });
    await reset.connect(); await reset.query("SELECT setval('ro', 1, false)"); await reset.end();
    const pool = leaderPool({ connectionString: dbUrl(), max: 1 });
    const c = await pool.connect();
    const vorher = (await c.query('SELECT pg_backend_pid() AS p')).rows[0].p;
    await expect(c.query('SELECT nur_lesend_einmal()')).rejects.toMatchObject({ code: '25006' });
    c.release();
    const c2 = await pool.connect();
    expect((await c2.query('SELECT pg_backend_pid() AS p')).rows[0].p).not.toBe(vorher);
    c2.release();
    await pool.end();
  });
});

describe.skipIf(!url)('leaderPool: Datenbank startet neu', () => {
  const root = async (sql: string) => {
    const c = new pg.Client({ connectionString: url }); await c.connect(); await c.query(sql); await c.end();
  };
  beforeAll(() => root(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE); CREATE DATABASE ${DB}`).catch(async () => {
    await root(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`); await root(`CREATE DATABASE ${DB}`);
  }));
  afterAll(() => root(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`));
  const kill = async (pid: number) => {
    const c = new pg.Client({ connectionString: dbUrl() });
    await c.connect(); await c.query('SELECT pg_terminate_backend($1)', [pid]); await c.end();
  };
  const wait = () => new Promise((r) => setTimeout(r, 200));

  it('ruhende Verbindung wird beendet (57P01): kein Absturz, nächste Anfrage geht', async () => {
    const pool = leaderPool({ connectionString: dbUrl(), max: 1 });
    const pid = (await pool.query('SELECT pg_backend_pid() AS p')).rows[0].p;
    await kill(pid);
    await wait();
    expect((await pool.query('SELECT pg_backend_pid() AS p')).rows[0].p).not.toBe(pid);
    await pool.end();
  });

  it('ausgeliehene Verbindung wird beendet: kein Absturz, Fehler an den Aufrufer, danach neue Verbindung', async () => {
    const pool = leaderPool({ connectionString: dbUrl(), max: 1 });
    const c = await pool.connect();
    const pid = (await c.query('SELECT pg_backend_pid() AS p')).rows[0].p;
    await kill(pid);
    await wait();
    await expect(c.query('SELECT 1')).rejects.toThrow();
    c.release();
    const c2 = await pool.connect();
    expect((await c2.query('SELECT pg_backend_pid() AS p')).rows[0].p).not.toBe(pid);
    c2.release();
    await pool.end();
  });

  it('57P01 bei einer Anfrage: einmal wiederholt', async () => {
    const setup = new pg.Client({ connectionString: dbUrl() });
    await setup.connect();
    await setup.query(`CREATE SEQUENCE IF NOT EXISTS admin_cmd; CREATE OR REPLACE FUNCTION beendet_einmal() RETURNS int LANGUAGE plpgsql AS $$
      BEGIN IF nextval('admin_cmd') = 1 THEN RAISE EXCEPTION 'terminating connection due to administrator command' USING ERRCODE = '57P01'; END IF;
      RETURN 1; END $$;`);
    await setup.end();
    const pool = leaderPool({ connectionString: dbUrl(), max: 1 });
    expect((await pool.query('SELECT beendet_einmal() AS x')).rows[0].x).toBe(1);
    await pool.end();
  });
});
