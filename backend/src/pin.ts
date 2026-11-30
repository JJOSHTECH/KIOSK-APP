import { pbkdf2 as pbkdf2Cb, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { PoolClient } from 'pg';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const pbkdf2 = promisify(pbkdf2Cb);

export const PIN_PATTERN = /^\d{4,8}$/;
const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;

// Ab 1.4 prüfen die Tablets die PIN selbst (offline). Android kann PBKDF2 von Haus aus, scrypt nicht;
// darum dieses Format. Die Tablets erzeugen den Hash auch selbst, die PIN verlässt das Tablet nicht.
export const PBKDF2_ITERATIONS = 50_000;
export const PIN_HASH_PATTERN = /^pbkdf2-sha256\$\d{4,6}\$[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=$/;

export async function hashPin(pin: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await pbkdf2(pin, salt, PBKDF2_ITERATIONS, 32, 'sha256');
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

async function matches(pin: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts[0] === 'pbkdf2-sha256' && parts.length === 4) {
    const iterations = Number(parts[1]);
    const expected = Buffer.from(parts[3], 'base64');
    const actual = await pbkdf2(pin, Buffer.from(parts[2], 'base64'), iterations, expected.length, 'sha256');
    return timingSafeEqual(actual, expected);
  }
  // PINs aus 1.2/1.3; werden beim nächsten Treffer ins neue Format umgeschrieben.
  if (parts[0] === 'scrypt' && parts.length === 3) {
    const expected = Buffer.from(parts[2], 'base64');
    const actual = await scrypt(pin, Buffer.from(parts[1], 'base64'), expected.length);
    return timingSafeEqual(actual, expected);
  }
  return false;
}

export type PinCheck = 'ok' | 'no-pin' | 'wrong' | 'locked';

/**
 * Prüft die PIN eines Kontos und zählt Fehlversuche: nach fünf falschen ist das Konto
 * 15 Minuten gesperrt. Muss in einer Transaktion laufen, die die Zeile mit FOR UPDATE hält.
 */
export async function checkPin(client: PoolClient, employeeId: string, pin: string | undefined): Promise<PinCheck> {
  const { rows } = await client.query(
    `SELECT pin_hash, pin_failures, pin_locked_until > NOW() AS locked FROM employees WHERE id = $1`,
    [employeeId]
  );
  const row = rows[0];
  if (!row?.pin_hash) return 'no-pin';
  if (row.locked) return 'locked';
  if (pin && PIN_PATTERN.test(pin) && (await matches(pin, row.pin_hash))) {
    // Altes Format nebenbei umschreiben, damit die Tablets es offline prüfen können.
    const rehash = row.pin_hash.startsWith('pbkdf2-sha256$') ? null : await hashPin(pin);
    await client.query(
      'UPDATE employees SET pin_failures = 0, pin_locked_until = NULL, pin_hash = COALESCE($2, pin_hash) WHERE id = $1',
      [employeeId, rehash]
    );
    return 'ok';
  }
  const failures = row.pin_failures + 1;
  const lock = failures >= MAX_FAILURES;
  // Beim Sperren beginnt die Zählung danach von vorn.
  await client.query(
    `UPDATE employees SET pin_failures = $2,
       pin_locked_until = CASE WHEN $3 THEN NOW() + INTERVAL '${LOCK_MINUTES} minutes' END
     WHERE id = $1`,
    [employeeId, lock ? 0 : failures, lock]
  );
  return lock ? 'locked' : 'wrong';
}
