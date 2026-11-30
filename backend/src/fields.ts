import { z } from 'zod';
import { PIN_HASH_PATTERN, PIN_PATTERN } from './pin.js';

// Felder, die Admin-API und Tablet-Abgleich gleich prüfen.
export const CardUid = z.string().min(4).max(32).regex(/^[0-9A-Fa-f]+$/, 'UID muss hexadezimal sein').transform((v) => v.toUpperCase());
export const Email = z.string().trim().toLowerCase().email('E-Mail-Adresse ungültig').max(320);
export const Pin = z.string().regex(PIN_PATTERN, 'PIN: 4 bis 8 Ziffern');
export const PinHash = z.string().regex(PIN_HASH_PATTERN, 'PIN-Hash im falschen Format');
// "Voller Name": mindestens Vor- und Nachname.
export const FullName = z.string().trim().max(255).refine((v) => v.split(/\s+/).filter(Boolean).length >= 2, 'Bitte Vor- und Nachnamen angeben');
