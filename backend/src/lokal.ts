// Deutsche Formate und Unicode-Prüfungen, auch ohne Intl/ICU.
//
// Das Backend läuft im Betriebsmodus Standalone/Active-Active auch auf dem Tablet, in nodejs-mobile. Das ist ohne
// ICU gebaut: kein Intl, kein \p{…} in regulären Ausdrücken, localeCompare nur nach Codepunkten, normalize tut
// nichts (gemessen 21.11.2026, siehe Betriebsmodi-Konzept). Ist Intl da (Server), wird es benutzt; sonst gleiche
// Ergebnisse auf eigenem Weg. Die Ersatzwege sind einzeln exportiert, damit die Tests sie gegen Intl prüfen.

const hatIntl = typeof Intl !== 'undefined';

// Buchstaben ohne \p{L}: lateinisch mit Akzenten und Erweiterungen, griechisch, kyrillisch.
const BUCHSTABE = 'A-Za-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u024F\\u0370-\\u03FF\\u0400-\\u04FF\\u1E00-\\u1EFF';
export const NAME_ERSATZ = new RegExp(`^[${BUCHSTABE}][${BUCHSTABE} -]*$`);

function unicodeRegex(quelle: string, ersatz: RegExp): RegExp {
  try {
    return new RegExp(quelle, 'u');
  } catch {
    return ersatz;
  }
}

/** Ein Wort aus Buchstaben, Leerzeichen und Bindestrich, beginnend mit einem Buchstaben. */
export const NUR_BUCHSTABEN = unicodeRegex('^\\p{L}[\\p{L} -]*$', NAME_ERSATZ);

/** Betrag in Cent als „1.234,50 €“ (wie Intl.NumberFormat de-DE, mit geschütztem Leerzeichen vor €). */
export function euroErsatz(cents: number): string {
  const minus = cents < 0 ? '-' : '';
  const [ganz, nach] = (Math.abs(cents) / 100).toFixed(2).split('.');
  return `${minus}${ganz.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${nach} €`;
}

export function euro(cents: number): string {
  return hatIntl
    ? new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(cents / 100)
    : euroErsatz(cents);
}

// Mitteleuropäische Zeit: MEZ (+1), Sommerzeit (+2) vom letzten Sonntag im März 01:00 UTC
// bis zum letzten Sonntag im Oktober 01:00 UTC (EU-Regel seit 1996).
function letzterSonntag(jahr: number, monat: number): number {
  const ende = new Date(Date.UTC(jahr, monat + 1, 0, 1)); // letzter Tag des Monats, 01:00 UTC
  ende.setUTCDate(ende.getUTCDate() - ende.getUTCDay());
  return ende.getTime();
}

/** Ortszeit Europe/Berlin als UTC-Felder eines verschobenen Datums. */
export function berlinErsatz(d: Date): { year: number; month: number; day: number; hour: number; minute: number } {
  const t = d.getTime();
  const j = d.getUTCFullYear();
  const sommer = t >= letzterSonntag(j, 2) && t < letzterSonntag(j, 9);
  const o = new Date(t + (sommer ? 2 : 1) * 3600_000);
  return { year: o.getUTCFullYear(), month: o.getUTCMonth() + 1, day: o.getUTCDate(), hour: o.getUTCHours(), minute: o.getUTCMinutes() };
}

/** Datum und Stunde in Europe/Berlin. */
export function berlin(d = new Date()): { year: number; month: number; day: number; hour: number; minute: number } {
  if (!hatIntl) return berlinErsatz(d);
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('de-DE', {
      timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(d).map((x) => [x.type, x.value])
  );
  return { year: Number(p.year), month: Number(p.month), day: Number(p.day), hour: Number(p.hour), minute: Number(p.minute) };
}

// Deutsche Sortierung (DIN 5007-1): Umlaute wie ihr Grundbuchstabe, ß wie ss, Groß/klein erst danach.
function sortierSchluessel(s: string): string {
  return s.toLowerCase().replace(/ä/g, 'a').replace(/ö/g, 'o').replace(/ü/g, 'u').replace(/ß/g, 'ss')
    .replace(/[àáâã]/g, 'a').replace(/[èéêë]/g, 'e').replace(/[ìíîï]/g, 'i').replace(/[òóôõ]/g, 'o').replace(/[ùúû]/g, 'u');
}

export function vergleicheDeErsatz(a: string, b: string): number {
  // wie ICU in drei Stufen: Grundbuchstabe, dann Akzent (ohne vor mit), dann Groß/klein (klein vor groß)
  const stufen: [string, string][] = [
    [sortierSchluessel(a), sortierSchluessel(b)],
    [a.toLowerCase(), b.toLowerCase()],
    [a.replace(/[A-ZÀ-Þ]/g, (c) => '\uffff' + c), b.replace(/[A-ZÀ-Þ]/g, (c) => '\uffff' + c)],
  ];
  for (const [x, y] of stufen) if (x !== y) return x < y ? -1 : 1;
  return 0;
}

/** Vergleich für sort() nach deutscher Sortierung. */
export function vergleicheDe(a: string, b: string): number {
  return hatIntl ? a.localeCompare(b, 'de') : vergleicheDeErsatz(a, b);
}
