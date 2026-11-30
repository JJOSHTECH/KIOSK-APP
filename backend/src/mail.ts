// Mailversand (Anmeldelink, Zahlungsaufforderung) über das Postfach aus MAIL_FROM bzw. SMTP_USER.
import nodemailer from 'nodemailer';

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  send(mail: Mail): Promise<void>;
}

/** Ohne SMTP-Konfiguration: nichts verschicken, aber laut scheitern, damit es auffällt. */
export class DisabledMailer implements Mailer {
  async send(): Promise<void> {
    throw new Error('Mailversand ist nicht eingerichtet (SMTP_HOST fehlt)');
  }
}

/** Für Tests: sammelt die Mails. */
export class MemoryMailer implements Mailer {
  sent: Mail[] = [];
  fail = false;
  async send(mail: Mail): Promise<void> {
    if (this.fail) throw new Error('Testfehler beim Versand');
    this.sent.push(mail);
  }
}

export function mailerFromEnv(env: NodeJS.ProcessEnv): Mailer {
  if (!env.SMTP_HOST) return new DisabledMailer();
  const port = Number(env.SMTP_PORT || 587);
  const transport = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port,
    secure: port === 465,
    requireTLS: port !== 465,
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
    // Verbindung per IP, Zertifikat lautet auf den Namen des Mailservers.
    tls: env.SMTP_SERVERNAME ? { servername: env.SMTP_SERVERNAME } : undefined,
  });
  const from = env.MAIL_FROM || env.SMTP_USER;
  return {
    async send(mail) {
      await transport.sendMail({ from, to: mail.to, subject: mail.subject, text: mail.text });
    },
  };
}

export { euro } from './lokal.js';
