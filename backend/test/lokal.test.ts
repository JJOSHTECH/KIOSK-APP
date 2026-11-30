// Die Ersatzwege aus lokal.ts (für Node ohne ICU, z. B. auf dem Tablet) müssen dasselbe liefern wie Intl.
import { describe, expect, it } from 'vitest';
import { NAME_ERSATZ, berlinErsatz, euroErsatz, vergleicheDeErsatz } from '../src/lokal.js';

describe('lokal: Ersatz ohne Intl', () => {
  it('Euro wie Intl.NumberFormat de-DE', () => {
    const intl = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
    for (const c of [0, 1, 5, 99, 100, 150, 1234, 99999, 100000, 123456789, -1, -150, -100000, -123456789]) {
      expect(euroErsatz(c), String(c)).toBe(intl.format(c / 100));
    }
  });

  it('Ortszeit Berlin wie Intl, stündlich über zwei Jahre mit allen Zeitumstellungen', () => {
    const intl = new Intl.DateTimeFormat('de-DE', {
      timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2028, 0, 1); t += 3600_000 + 17 * 60_000) {
      const d = new Date(t);
      const p = Object.fromEntries(intl.formatToParts(d).map((x) => [x.type, Number(x.value)]));
      expect(berlinErsatz(d), d.toISOString()).toEqual({ year: p.year, month: p.month, day: p.day, hour: p.hour, minute: p.minute });
    }
  });

  it('deutsche Sortierung wie localeCompare(…, "de")', () => {
    const woerter = ['Zebra', 'Äpfel', 'apfel', 'Apfel', 'äpfel', 'Öl', 'Ofen', 'Übung', 'Uhu', 'Straße', 'Strasse', 'strasse',
      'Müller', 'Mueller', 'Muller', 'Club-Mate', 'Cola', 'cola light', 'Eis', 'Éclair', 'Kaffee', 'kaffee', 'Kakao'];
    const erwartet = [...woerter].sort((a, b) => a.localeCompare(b, 'de'));
    expect([...woerter].sort(vergleicheDeErsatz)).toEqual(erwartet);
  });

  it('Buchstaben-Prüfung wie \\p{L}', () => {
    const p = /^\p{L}[\p{L} -]*$/u;
    for (const s of ['Karte', 'Chip', 'Müller', 'Straße', 'Ausweis-Karte', 'Карта', 'Κάρτα', 'Élan', 'Œuvre', '1Karte', 'Karte!', ' Karte', '-Karte', 'Kar_te']) {
      expect(NAME_ERSATZ.test(s), s).toBe(p.test(s));
    }
  });
});
