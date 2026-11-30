// Zahlungsaufforderung an Kunden mit negativem Guthaben: monatlich automatisch und von Hand aus der Verwaltung.
import type { Pool } from 'pg';
import { z } from 'zod';
import { euro, type Mailer } from './mail.js';
import { berlin } from './lokal.js';
import { getGeneralSettings } from './settings.js';

export const ReminderSettingsSchema = z.object({
  // Monatlich am 1. ab 9 Uhr (Europe/Berlin) an alle im Minus.
  monthlyEnabled: z.boolean(),
  // Wie man bezahlt (Bankverbindung, PayPal, bar beim Admin …); steht in jeder Aufforderung.
  paymentInfo: z.string().trim().max(2000),
});
export type ReminderSettings = z.infer<typeof ReminderSettingsSchema>;
const DEFAULTS: ReminderSettings = { monthlyEnabled: true, paymentInfo: '' };

export async function getReminderSettings(db: Pool): Promise<ReminderSettings> {
  const { rows } = await db.query<{ value: unknown }>("SELECT value FROM settings WHERE key = 'reminders'");
  const parsed = ReminderSettingsSchema.safeParse(rows[0]?.value);
  return parsed.success ? parsed.data : DEFAULTS;
}

export async function setReminderSettings(db: Pool, s: ReminderSettings): Promise<ReminderSettings> {
  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ('reminders', $1, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(s)]
  );
  return s;
}

interface Debtor {
  id: string;
  name: string;
  email: string | null;
  balance_cents: string;
}

export function reminderMail(d: { name: string; balanceCents: number }, paymentInfo: string, publicUrl: string, kioskName = 'Kiosk') {
  const first = d.name.split(/\s+/)[0] || d.name;
  return {
    subject: `${kioskName}: Dein Konto steht bei ${euro(d.balanceCents)}`,
    text: [
      `Hallo ${first},`,
      '',
      `dein Konto bei ${kioskName} steht derzeit bei ${euro(d.balanceCents)}. Bitte gleiche den Betrag aus.`,
      ...(paymentInfo ? ['', paymentInfo] : []),
      '',
      `Kontostand und Buchungen siehst du unter ${publicUrl}/ .`,
      '',
      'Viele Grüße',
      kioskName,
      '',
      '-- ',
      'Diese Nachricht wurde automatisch verschickt.',
    ].join('\n'),
  };
}

export interface ReminderResult {
  sent: number;
  skippedNoEmail: number;
  failed: number;
  alreadySent: number;
}

/**
 * Verschickt Aufforderungen. period = 'YYYY-MM' beim monatlichen Lauf (je Kunde und Monat höchstens eine),
 * null beim Versand von Hand (immer). customerId begrenzt auf einen Kunden.
 */
export async function sendReminders(
  pool: Pool,
  mailer: Mailer,
  publicUrl: string,
  opts: { period: string | null; customerId?: number; adminUserId?: number }
): Promise<ReminderResult> {
  const settings = await getReminderSettings(pool);
  const { kioskName } = await getGeneralSettings(pool);
  const { rows } = await pool.query<Debtor>(
    `SELECT id, name, email, balance_cents FROM employees
     WHERE deleted_at IS NULL AND balance_cents < 0 AND ($1::bigint IS NULL OR id = $1)
     ORDER BY id`,
    [opts.customerId ?? null]
  );
  const result: ReminderResult = { sent: 0, skippedNoEmail: 0, failed: 0, alreadySent: 0 };
  for (const d of rows) {
    if (!d.email) {
      result.skippedNoEmail++;
      continue;
    }
    const balanceCents = Number(d.balance_cents);
    // Erst eintragen (beim Monatslauf eindeutig je Monat), dann verschicken: kein Doppelversand bei Wiederholung.
    const ins = await pool.query<{ id: string }>(
      `INSERT INTO payment_reminders (employee_id, period, balance_cents, admin_user_id) VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING RETURNING id`,
      [d.id, opts.period, balanceCents, opts.adminUserId ?? null]
    );
    if (!ins.rows[0]) {
      result.alreadySent++;
      continue;
    }
    try {
      const mail = reminderMail({ name: d.name, balanceCents }, settings.paymentInfo, publicUrl, kioskName);
      await mailer.send({ to: d.email, ...mail });
      result.sent++;
    } catch (err) {
      result.failed++;
      if (opts.period) {
        // Monatslauf: Eintrag zurücknehmen, der nächste Durchlauf (15 min) versucht es erneut.
        await pool.query('DELETE FROM payment_reminders WHERE id = $1', [ins.rows[0].id]);
      } else {
        await pool.query('UPDATE payment_reminders SET error = $2 WHERE id = $1', [ins.rows[0].id, String((err as Error).message).slice(0, 500)]);
      }
    }
  }
  return result;
}

/** Datum und Stunde in Europe/Berlin. */
function berlinNow(now = new Date()) {
  const b = berlin(now);
  return { period: `${b.year}-${String(b.month).padStart(2, '0')}`, day: b.day, hour: b.hour };
}

/** Prüft alle 15 Minuten, ob der Monatslauf fällig ist (am 1. ab 9 Uhr, einmal je Monat und Kunde). */
export function startReminderScheduler(pool: Pool, mailer: Mailer, publicUrl: string) {
  const tick = async () => {
    try {
      const now = berlinNow();
      if (now.day !== 1 || now.hour < 9) return;
      if (!(await getReminderSettings(pool)).monthlyEnabled) return;
      const r = await sendReminders(pool, mailer, publicUrl, { period: now.period });
      if (r.sent || r.failed) console.log(`Zahlungsaufforderungen ${now.period}: ${r.sent} verschickt, ${r.failed} gescheitert, ${r.skippedNoEmail} ohne E-Mail`);
    } catch (err) {
      console.error('Zahlungsaufforderungen:', err);
    }
  };
  setTimeout(tick, 60_000);
  return setInterval(tick, 15 * 60_000);
}
