// Standalone (Betriebsmodi-Konzept Abschnitt 3): Der Server läuft im Tablet mit, die Tablet-App gleicht mit ihm ab
// wie mit einem entfernten Server. Ihren Geräteschlüssel erzeugt die App selbst und gibt ihn beim Start mit
// (KIOSK_LOCAL_DEVICE_KEY); hier wird das Gerät dazu angelegt bzw. wieder aktiviert. Am Hauptserver nicht gesetzt.
import type { Pool } from 'pg';
import { hashKey } from './auth.js';

export const LOCAL_DEVICE_NAME = 'Dieses Tablet';

export async function ensureLocalDevice(pool: Pool, key: string): Promise<number> {
  if (key.length < 32) throw new Error('KIOSK_LOCAL_DEVICE_KEY zu kurz (mindestens 32 Zeichen)');
  const hash = hashKey(key);
  const found = await pool.query<{ id: string }>(
    `UPDATE devices SET is_active = TRUE, deleted_at = NULL, updated_at = NOW() WHERE api_key_hash = $1 RETURNING id`, [hash]);
  if (found.rows[0]) return Number(found.rows[0].id);
  const ins = await pool.query<{ id: string }>(
    'INSERT INTO devices (name, api_key_hash, key_prefix) VALUES ($1, $2, $3) RETURNING id', [LOCAL_DEVICE_NAME, hash, key.slice(0, 8)]);
  return Number(ins.rows[0].id);
}
