import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Pool } from 'pg';

export interface DeviceRow {
  id: string;
  name: string;
}

declare module 'express-serve-static-core' {
  interface Request {
    device?: DeviceRow;
  }
}

export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export function newDeviceKey(): string {
  return `kio_${randomBytes(24).toString('base64url')}`;
}

function bearer(req: Request): string | null {
  const header = req.headers.authorization ?? '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : null;
}

function sameSecret(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

// Admin-Oberfläche: ein fester Token aus ADMIN_TOKEN.
export function requireAdmin(adminToken: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const token = bearer(req);
    if (!token || !sameSecret(token, adminToken)) {
      return res.status(401).json({ error: 'Admin-Token fehlt oder ist falsch' });
    }
    next();
  };
}

// Tablets: je Gerät ein eigener Schlüssel, gespeichert nur als Hash.
export function requireDevice(pool: Pool) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const token = bearer(req);
    if (!token) return res.status(401).json({ error: 'Geräteschlüssel fehlt' });
    try {
      const { rows } = await pool.query<DeviceRow>(
        'SELECT id, name FROM devices WHERE api_key_hash = $1 AND is_active AND deleted_at IS NULL',
        [hashKey(token)]
      );
      if (!rows[0]) return res.status(401).json({ error: 'Geräteschlüssel unbekannt oder gesperrt' });
      req.device = rows[0];
      next();
    } catch (err) {
      next(err);
    }
  };
}
