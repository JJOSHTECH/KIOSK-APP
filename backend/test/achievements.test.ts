// Erfolge: Regeln aus docs/ERFOLGE.md, rein gerechnet. "Heute" ist Mittwoch, 16.12.2026 (Winterzeit).
import { describe, expect, it } from 'vitest';
import { computeAchievements, type Purchase } from '../src/achievements.js';

const NOW = new Date('2026-12-16T12:00:00Z');
const at = (date: string, time = '12:00') => new Date(`${date}T${time}:00Z`); // Berlin = UTC+1
const buy = (employeeId: number, productId: number, date: string, amountCents = 100, time?: string): Purchase =>
  ({ employeeId, productId, amountCents, at: at(date, time) });
const PRODUCTS = new Map([[1, 'Mate'], [2, 'Keks'], [3, 'Kaffee']]);
const kinds = (m: Map<number, { kind: string; title: string }[]>, id: number) => (m.get(id) ?? []).map((a) => a.title);

describe('Erfolge', () => {
  it('Spitzenreiter je Produkt: letzte 30 Tage, mindestens 2, Gleichstand für den Früheren, nur Sortiment', () => {
    const r = computeAchievements([
      buy(1, 1, '2026-12-01'), buy(1, 1, '2026-12-02'), buy(1, 1, '2026-12-03'),
      buy(2, 1, '2026-12-04'), buy(2, 1, '2026-12-05'), buy(2, 1, '2026-12-06'), // gleich viele, aber später
      buy(2, 2, '2026-12-07'), // Keks nur 1×
      buy(3, 3, '2026-10-01'), buy(3, 3, '2026-10-02'), // zu alt
      buy(3, 9, '2026-12-08'), buy(3, 9, '2026-12-09'), // nicht im Sortiment
    ], PRODUCTS, NOW);
    expect(r.get(1)).toContainEqual({ key: 'top_product:1', kind: 'top_product', productId: 1, title: 'Spitzenreiter Mate', detail: '3× in den letzten 30 Tagen' });
    expect([...r.values()].flat().filter((a) => a.kind === 'top_product')).toHaveLength(1);
  });

  it('Treuer Kunde: letzte 4 abgeschlossene Wochen je an 3 Tagen', () => {
    const weeks = ['2026-11-16', '2026-11-23', '2026-11-30', '2026-12-07']; // Montage
    const plus = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);
    const treu = weeks.flatMap((w) => [0, 1, 2].map((n) => buy(1, 1, plus(w, n))));
    const fast = weeks.flatMap((w, i) => (i === 2 ? [0, 1] : [0, 1, 2]).map((n) => buy(2, 2, plus(w, n))));
    const r = computeAchievements([...treu, ...fast], PRODUCTS, NOW);
    expect(kinds(r, 1)).toContain('Treuer Kunde');
    expect(kinds(r, 2)).not.toContain('Treuer Kunde');
  });

  it('Längste Serie: Werktage über das Wochenende, je Einheit ein Rekordhalter', () => {
    const r = computeAchievements([
      buy(1, 1, '2026-12-03'), buy(1, 1, '2026-12-04'), buy(1, 1, '2026-12-07'), // Do, Fr, Mo = 3 Werktage
      buy(2, 1, '2026-12-09'), buy(2, 1, '2026-12-10'), // 2 Werktage
    ], PRODUCTS, NOW);
    expect(r.get(1)).toContainEqual(expect.objectContaining({ kind: 'streak_day', detail: '3 Werktage am Stück mit Kauf – Rekord' }));
    expect(r.get(1)).toContainEqual(expect.objectContaining({ kind: 'streak_week', detail: '2 Wochen am Stück mit Kauf – Rekord' }));
    expect(kinds(r, 2)).not.toContain('Längste Serie: Werktage');
  });

  it('Rich<Monat>: höchster Einkaufswert je abgeschlossenem Monat, der laufende zählt noch nicht', () => {
    const r = computeAchievements([
      buy(1, 1, '2026-11-03', 500), buy(2, 1, '2026-11-04', 300), buy(2, 2, '2026-11-20', 300),
      buy(1, 1, '2026-12-01', 5000), // Dezember läuft noch
    ], PRODUCTS, NOW);
    expect(r.get(2)).toContainEqual({ key: 'rich_month:2026-11', kind: 'rich_month', title: 'Richvember 2026',
      detail: expect.stringMatching(/^Höchster Einkaufswert im November 2026: 6,00\s€$/) });
    expect([...r.values()].flat().filter((a) => a.kind === 'rich_month')).toHaveLength(1);
  });

  it('Long time no see: zurück nach 30 Tagen, 14 Tage lang sichtbar', () => {
    const r = computeAchievements([
      buy(1, 1, '2026-10-01'), buy(1, 1, '2026-12-10'),
      buy(2, 1, '2026-09-01'), buy(2, 1, '2026-11-20'), // Rückkehr zu lange her
    ], PRODUCTS, NOW);
    expect(r.get(1)).toContainEqual({ key: 'welcome_back', kind: 'welcome_back', title: 'Long time no see', detail: 'Nach 70 Tagen wieder da' });
    expect(kinds(r, 2)).not.toContain('Long time no see');
  });

  it('Entdecker, Frühaufsteher, Jubiläum', () => {
    const many = Array.from({ length: 100 }, (_, i) => buy(1, (i % 12) + 1, '2026-12-01', 100, i < 10 ? '06:30' : '12:00'));
    const r = computeAchievements(many, PRODUCTS, NOW);
    expect(kinds(r, 1)).toEqual(expect.arrayContaining(['Entdecker', 'Frühaufsteher', 'Jubiläum: 100 Käufe']));
    expect(computeAchievements([buy(2, 1, '2026-12-01')], PRODUCTS, NOW).get(2)).toBeUndefined();
  });
});
