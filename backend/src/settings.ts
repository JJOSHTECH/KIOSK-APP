import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { NUR_BUCHSTABEN } from './lokal.js';
import type { Pool, PoolClient } from 'pg';

/**
 * Wie die Tablets die Karte nennen ("Kundenkarte", "Ausweis", "Chip" …). Mit Geschlecht, damit
 * die App Artikel und Endungen richtig setzt: "Dieser Ausweis", "die eigene Karte".
 */
export const TabletTextsSchema = z.object({
  cardTerm: z
    .string()
    .trim()
    .min(2, 'Mindestens 2 Zeichen')
    .max(30, 'Höchstens 30 Zeichen')
    .regex(NUR_BUCHSTABEN, 'Nur Buchstaben, Leerzeichen und Bindestrich'),
  cardGender: z.enum(['f', 'm', 'n']),
  // Schrift neben dem Pfeil zur Kartenposition; fehlt sie, zeigt die App „<Begriff>\nhier“. Ab App 1.20.
  cardArrowText: z
    .string()
    .transform((s) => s.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean).join('\n'))
    .pipe(z.string().max(60, 'Höchstens 60 Zeichen').refine((s) => s.split('\n').length <= 3, 'Höchstens 3 Zeilen'))
    .optional()
    .transform((s) => s || undefined),
});
export type TabletTexts = z.infer<typeof TabletTextsSchema>;

export const DEFAULT_TABLET_TEXTS: TabletTexts = { cardTerm: 'Kundenkarte', cardGender: 'f' };

const KEY = 'tablet_texts';

export async function getTabletTexts(db: Pool | PoolClient): Promise<TabletTexts> {
  const { rows } = await db.query<{ value: unknown }>('SELECT value FROM settings WHERE key = $1', [KEY]);
  const parsed = TabletTextsSchema.safeParse(rows[0]?.value);
  return parsed.success ? parsed.data : DEFAULT_TABLET_TEXTS;
}

export async function setTabletTexts(db: Pool | PoolClient, texts: TabletTexts): Promise<TabletTexts> {
  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [KEY, JSON.stringify(texts)]
  );
  return texts;
}

// ===== Allgemein: Name des Kiosks (Kundenseite, Verwaltung, Mails, Tablets) =====
export const GeneralSettingsSchema = z.object({
  kioskName: z.string().trim().min(1, 'Name fehlt').max(60, 'Höchstens 60 Zeichen'),
  // Warenkorb: nach so vielen Sekunden ohne Änderung wird automatisch gekauft (0 = nie, nur über „Kaufen“).
  cartSeconds: z.number().int().min(0).max(300).default(10),
  // Gerät: Kunde wird nach so vielen Sekunden ohne Bedienung abgemeldet.
  sessionSeconds: z.number().int().min(10).max(600).default(30),
  // Ausverkaufte Produkte: inline = wie sortiert (ausgegraut), start = zuerst, end = zuletzt, hide = ausgeblendet.
  soldOutPlacement: z.enum(['inline', 'start', 'end', 'hide']).default('inline'),
});
export type GeneralSettings = z.infer<typeof GeneralSettingsSchema>;
export const DEFAULT_GENERAL: GeneralSettings = { kioskName: 'Kiosk', cartSeconds: 10, sessionSeconds: 30, soldOutPlacement: 'inline' };

export async function getGeneralSettings(db: Pool | PoolClient): Promise<GeneralSettings> {
  const { rows } = await db.query<{ value: unknown }>("SELECT value FROM settings WHERE key = 'general'");
  const parsed = GeneralSettingsSchema.safeParse(rows[0]?.value);
  return parsed.success ? parsed.data : DEFAULT_GENERAL;
}

export async function setGeneralSettings(db: Pool | PoolClient, s: GeneralSettings): Promise<GeneralSettings> {
  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ('general', $1, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(s)]
  );
  return s;
}

// ===== Salz für E-Mail-Prüfsummen an die Tablets (je Installation zufällig, einmal erzeugt) =====
// Die Tablets bekommen je Kunde nur SHA-256(Salz ‖ E-Mail kleingeschrieben), nie die Adresse, und
// erkennen damit offline, ob eine Adresse schon registriert ist.
export async function getEmailHashSalt(db: Pool | PoolClient): Promise<string> {
  const salt = randomBytes(16).toString('base64');
  await db.query(
    `INSERT INTO settings (key, value) VALUES ('email_hash_salt', $1) ON CONFLICT (key) DO NOTHING`,
    [JSON.stringify({ salt })]
  );
  const { rows } = await db.query<{ value: { salt: string } }>("SELECT value FROM settings WHERE key = 'email_hash_salt'");
  return rows[0].value.salt;
}

export function emailHash(saltB64: string, email: string | null | undefined): string | null {
  if (!email) return null;
  return createHash('sha256').update(Buffer.from(saltB64, 'base64')).update(email.trim().toLowerCase(), 'utf8').digest('hex');
}
