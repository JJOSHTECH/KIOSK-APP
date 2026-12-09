// Produktbilder: Hochladen in der Verwaltung, Verarbeitung im Imager-Container (freistellen + Stil des Symbols),
// Ablage in der Datenbank (mit im Backup), Auslieferung mit Versionsparameter für langes Cachen.
import express from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';

export const IMAGE_VARIANTS = ['styled', 'cutout', 'original'] as const;
export type ImageVariant = (typeof IMAGE_VARIANTS)[number];

export interface Imager {
  process(data: Buffer, contentType: string): Promise<{ original: Buffer; cutout: Buffer; styled: Buffer }>;
}

export class ImagerError extends Error {
  constructor(message: string, public status = 502) {
    super(message);
  }
}

/** HTTP-Client für den Imager; immer nur ein Bild zur Zeit (wenig RAM auf dem Server). */
export function httpImager(baseUrl: string): Imager {
  let queue: Promise<unknown> = Promise.resolve();
  return {
    process(data, contentType) {
      const run = async () => {
        let res: Response;
        try {
          res = await fetch(`${baseUrl.replace(/\/+$/, '')}/process`, {
            method: 'POST',
            headers: { 'Content-Type': contentType },
            body: data,
            signal: AbortSignal.timeout(180_000),
          });
        } catch {
          throw new ImagerError('Bildverarbeitung nicht erreichbar', 503);
        }
        const body = (await res.json().catch(() => ({}))) as Record<string, string>;
        if (!res.ok) throw new ImagerError(body.error || 'Bild ließ sich nicht verarbeiten', res.status === 422 ? 422 : 502);
        return {
          original: Buffer.from(body.original, 'base64'),
          cutout: Buffer.from(body.cutout, 'base64'),
          styled: Buffer.from(body.styled, 'base64'),
        };
      };
      const p = queue.then(run, run);
      queue = p.catch(() => undefined);
      return p;
    },
  };
}

/**
 * Ohne Imager-Container (Standalone am Tablet, KIOSK_IMAGER=einfach): Das Bild wird unverändert für alle drei
 * Varianten übernommen. Die Verwaltung verkleinert es dort vorher selbst.
 */
export function simpleImager(): Imager {
  return { process: async (data) => ({ original: data, cutout: data, styled: data }) };
}

const isPng = (b: Buffer) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47;

// Bilder gibt es für Produkte und Kategorien; gleiche Verarbeitung, eigene Tabellen.
export const IMAGE_KINDS = {
  products: { table: 'product_images', key: 'product_id', owner: 'products', label: 'Produkt' },
  categories: { table: 'category_images', key: 'category_id', owner: 'categories', label: 'Kategorie' },
} as const;
export type ImageKind = keyof typeof IMAGE_KINDS;

/** Pfad, unter dem das gewählte Bild liegt; ändert sich mit jedem neuen Bild (Cache). */
export function imageUrl(kind: ImageKind, id: number | string, version: Date | string | null | undefined): string | null {
  if (!version) return null;
  return `/api/images/${kind}/${id}?v=${new Date(version).getTime()}`;
}

export function productImageUrl(productId: number | string, version: Date | string | null | undefined): string | null {
  return imageUrl('products', productId, version);
}

type Handler = (req: express.Request, res: express.Response) => Promise<unknown>;
const wrap =
  (fn: Handler): express.RequestHandler =>
  (req, res, next) => {
    fn(req, res).catch(next);
  };

function entityId(req: express.Request): number {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new z.ZodError([{ code: 'custom', path: ['id'], message: 'ungültige ID' }]);
  return id;
}

/** /api/admin/{products|categories}/:id/image (Verwaltung, angemeldet). */
export function adminImageRouter(pool: Pool, imager: Imager | null) {
  const r = express.Router();
  const raw = express.raw({ type: ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'], limit: '15mb' });

  for (const kind of Object.keys(IMAGE_KINDS) as ImageKind[]) {
    const k = IMAGE_KINDS[kind];
    const touch = (id: number) => pool.query(`UPDATE ${k.owner} SET name = name WHERE id = $1`, [id]);

    r.post(`/${kind}/:id/image`, raw, wrap(async (req, res) => {
      const id = entityId(req);
      if (!imager) return res.status(503).json({ error: 'Bildverarbeitung ist nicht eingerichtet (IMAGER_URL fehlt)' });
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return res.status(400).json({ error: 'Bild fehlt (JPEG, PNG oder WebP, höchstens 15 MB)' });
      }
      const exists = await pool.query(`SELECT 1 FROM ${k.owner} WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!exists.rows[0]) return res.status(404).json({ error: `${k.label} nicht gefunden` });
      let out;
      try {
        out = await imager.process(req.body, req.get('Content-Type') || 'application/octet-stream');
      } catch (err) {
        if (err instanceof ImagerError) return res.status(err.status).json({ error: err.message });
        throw err;
      }
      // Neues Bild: Stil-Variante vorausgewählt; Besitzer anfassen, damit Tablets und Kundenseite es mitbekommen.
      await pool.query(
        `INSERT INTO ${k.table} (${k.key}, original, cutout, styled, variant, updated_at)
         VALUES ($1, $2, $3, $4, 'styled', NOW())
         ON CONFLICT (${k.key}) DO UPDATE SET original = EXCLUDED.original, cutout = EXCLUDED.cutout,
           styled = EXCLUDED.styled, variant = 'styled', updated_at = NOW()`,
        [id, out.original, out.cutout, out.styled]
      );
      await touch(id);
      res.json(await imageInfo(pool, kind, id));
    }));

    // Aus dem gespeicherten Original neu berechnen (nach Verbesserungen am Bildstil, ohne neues Foto).
    r.post(`/${kind}/:id/image/reprocess`, wrap(async (req, res) => {
      const id = entityId(req);
      if (!imager) return res.status(503).json({ error: 'Bildverarbeitung ist nicht eingerichtet (IMAGER_URL fehlt)' });
      const { rows } = await pool.query(`SELECT original FROM ${k.table} WHERE ${k.key} = $1`, [id]);
      if (!rows[0]) return res.status(404).json({ error: 'Kein Bild' });
      let out;
      try {
        out = await imager.process(rows[0].original, 'image/jpeg');
      } catch (err) {
        if (err instanceof ImagerError) return res.status(err.status).json({ error: err.message });
        throw err;
      }
      await pool.query(`UPDATE ${k.table} SET cutout = $2, styled = $3, updated_at = NOW() WHERE ${k.key} = $1`, [id, out.cutout, out.styled]);
      await touch(id);
      res.json(await imageInfo(pool, kind, id));
    }));

    r.get(`/${kind}/:id/image`, wrap(async (req, res) => {
      const info = await imageInfo(pool, kind, entityId(req));
      if (!info) return res.status(404).json({ error: 'Kein Bild' });
      res.json(info);
    }));

    r.patch(`/${kind}/:id/image`, wrap(async (req, res) => {
      const id = entityId(req);
      const { variant } = z.object({ variant: z.enum(IMAGE_VARIANTS) }).parse(req.body);
      const { rowCount } = await pool.query(`UPDATE ${k.table} SET variant = $2, updated_at = NOW() WHERE ${k.key} = $1`, [id, variant]);
      if (!rowCount) return res.status(404).json({ error: 'Kein Bild' });
      await touch(id);
      res.json(await imageInfo(pool, kind, id));
    }));

    r.delete(`/${kind}/:id/image`, wrap(async (req, res) => {
      const id = entityId(req);
      await pool.query(`DELETE FROM ${k.table} WHERE ${k.key} = $1`, [id]);
      await touch(id);
      res.json({ success: true });
    }));
  }

  return r;
}

async function imageInfo(pool: Pool, kind: ImageKind, id: number) {
  const k = IMAGE_KINDS[kind];
  const { rows } = await pool.query(`SELECT variant, updated_at FROM ${k.table} WHERE ${k.key} = $1`, [id]);
  if (!rows[0]) return null;
  const v = new Date(rows[0].updated_at).getTime();
  return {
    variant: rows[0].variant as ImageVariant,
    url: imageUrl(kind, id, rows[0].updated_at),
    // Alle drei zur Auswahl in der Verwaltung
    variants: Object.fromEntries(IMAGE_VARIANTS.map((x) => [x, `/api/images/${kind}/${id}?variant=${x}&v=${v}`])),
  };
}

/**
 * GET /api/images/{products|categories}/:id — gewählte Variante (oder ?variant=…). Ohne Anmeldung: Tablets,
 * Kundenseite und Verwaltung brauchen die Bilder, sie verraten nichts. Mit Versionsparameter ein Jahr cachebar.
 */
export function publicImageRouter(pool: Pool) {
  const r = express.Router();
  r.get('/:kind/:id', wrap(async (req, res) => {
    const kind = req.params.kind as ImageKind;
    if (!(kind in IMAGE_KINDS)) return res.status(404).json({ error: 'Nicht gefunden' });
    const k = IMAGE_KINDS[kind];
    const id = entityId(req);
    const wanted = IMAGE_VARIANTS.includes(req.query.variant as ImageVariant) ? (req.query.variant as ImageVariant) : null;
    const { rows } = await pool.query(
      `SELECT variant, CASE COALESCE($2, variant) WHEN 'original' THEN original WHEN 'cutout' THEN cutout ELSE styled END AS data
       FROM ${k.table} WHERE ${k.key} = $1`,
      [id, wanted]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Kein Bild' });
    const variant = wanted ?? rows[0].variant;
    // Imager: Original JPEG, sonst PNG; einfacher Imager: alles wie hochgeladen
    res.setHeader('Content-Type', isPng(rows[0].data) ? 'image/png' : variant === 'original' ? 'image/jpeg' : 'image/png');
    res.setHeader('Cache-Control', req.query.v ? 'public, max-age=31536000, immutable' : 'public, max-age=60');
    res.send(rows[0].data);
  }));
  return r;
}
