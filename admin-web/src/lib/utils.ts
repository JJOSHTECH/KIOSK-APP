// ===== Utils =====

import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatCurrency(cents: number): string {
  const euros = Math.floor(Math.abs(cents) / 100);
  const centsRemainder = Math.abs(cents) % 100;
  const sign = cents < 0 ? '-' : '';
  return `${sign}${euros},${centsRemainder.toString().padStart(2, '0')} €`;
}

export function formatDate(dateString: string): string {
  const date = new Date(dateString);
  return date.toLocaleDateString('de-DE', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatDateShort(dateString: string): string {
  const date = new Date(dateString);
  return date.toLocaleDateString('de-DE', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

export function formatRelativeTime(dateString: string): string {
  const date = new Date(dateString);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return 'gerade eben';
  if (diffMins < 60) return `vor ${diffMins} Min`;
  if (diffHours < 24) return `vor ${diffHours} Std`;
  if (diffDays < 7) return `vor ${diffDays} Tagen`;
  return formatDateShort(dateString);
}

/**
 * Zufällige UUID v4. `crypto.randomUUID` gibt es nur in sicheren Kontexten (HTTPS) und neueren Browsern;
 * auf älteren Tablets bzw. über http:// fehlt es ("crypto.randomUUID is not a function").
 * `crypto.getRandomValues` ist dagegen überall vorhanden.
 */
export function generateClientId(): string {
  const c: Crypto | undefined = typeof globalThis.crypto !== 'undefined' ? globalThis.crypto : undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function parseUid(uid: string): string {
  // Format UID for display: 04:A1:B2:C3:D4
  return uid.match(/.{2}/g)?.join(':').toUpperCase() || uid;
}

export function validateUid(uid: string): boolean {
  // Hex string, 4-32 chars
  return /^[0-9A-Fa-f]{4,32}$/.test(uid);
}
// Ein laufendes Tablet gleicht alle 2 Minuten ab; ohne Abgleich seit 5 Minuten gilt es als offline.
export const DEVICE_ONLINE_WINDOW_MS = 5 * 60_000;
export function isDeviceOnline(d: { is_active: boolean; last_sync_at: string | null }, now = Date.now()): boolean {
  return d.is_active && !!d.last_sync_at && now - new Date(d.last_sync_at).getTime() <= DEVICE_ONLINE_WINDOW_MS;
}

/** Euro-Text („1,50“ oder „1.50“) in Cent; null bei ungültiger oder negativer Eingabe. */
export function euroToCents(s: string): number | null {
  const v = parseFloat(s.trim().replace(',', '.'));
  return Number.isFinite(v) && v >= 0 ? Math.round(v * 100) : null;
}
