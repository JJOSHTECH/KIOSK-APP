// Erfolge (Achievements) für Kunden. Regeln: docs/ERFOLGE.md.
// computeAchievements ist rein (keine Datenbank, keine Uhr außer `now`) und braucht kein Intl (Tablet, Weg B).
import type { Pool, PoolClient } from 'pg';
import { liveTransactionSql } from './balance.js';
import { berlin, euro } from './lokal.js';

export type AchievementKind =
  | 'top_product' | 'loyal' | 'streak_day' | 'streak_week' | 'streak_month' | 'streak_year'
  | 'welcome_back' | 'rich_month' | 'explorer' | 'early_bird' | 'milestone';

export interface Achievement {
  key: string;
  kind: AchievementKind;
  title: string;
  detail: string;
  productId?: number;
}

export interface Purchase {
  employeeId: number;
  productId: number;
  amountCents: number;
  at: Date;
}

const DAY = 86_400_000;
const RICH = ['Richanuar', 'Richbruar', 'Richarz', 'Richpril', 'Richy', 'Richni', 'Richli', 'Richgust', 'Richtember', 'Richtober', 'Richvember', 'Richmas'];
const MONAT = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];

/** Kalendertag in Berlin als fortlaufende Zahl (Tage seit 1.1.1970), dazu Stunde, Monat, Jahr. */
function local(d: Date) {
  const b = berlin(d);
  const day = Math.round(Date.UTC(b.year, b.month - 1, b.day) / DAY);
  const weekday = (day + 4) % 7; // 0 = Sonntag (1.1.1970 war ein Donnerstag)
  const week = Math.floor((day + 3) / 7); // Wochen ab Montag
  return { day, weekday, week, month: b.year * 12 + b.month - 1, year: b.year, hour: b.hour };
}

/** Längste Folge aufeinanderfolgender Zahlen; bei Gleichstand die zuerst erreichte. */
function longestRun(values: Iterable<number>): { len: number; end: number } {
  const v = [...new Set(values)].sort((a, b) => a - b);
  let best = { len: 0, end: 0 };
  let len = 0;
  for (let i = 0; i < v.length; i++) {
    len = i > 0 && v[i] === v[i - 1] + 1 ? len + 1 : 1;
    if (len > best.len) best = { len, end: v[i] };
  }
  return best;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Alle Erfolge je Kunde. `purchases` sind die Käufe (nicht storniert, mit Produkt), `products` die Namen der
 * Produkte im Sortiment (Spitzenreiter nur für diese).
 */
export function computeAchievements(purchases: Purchase[], products: Map<number, string>, now = new Date()): Map<number, Achievement[]> {
  const out = new Map<number, Achievement[]>();
  const give = (id: number, a: Achievement) => {
    if (!out.has(id)) out.set(id, []);
    out.get(id)!.push(a);
  };
  const list = [...purchases].sort((a, b) => a.at.getTime() - b.at.getTime());
  const today = local(now);
  const byCustomer = new Map<number, Purchase[]>();
  for (const p of list) {
    if (!byCustomer.has(p.employeeId)) byCustomer.set(p.employeeId, []);
    byCustomer.get(p.employeeId)!.push(p);
  }

  // Spitzenreiter je Produkt: letzte 30 Tage, mindestens 2; Gleichstand: wer die Zahl zuerst erreicht hat.
  const since = now.getTime() - 30 * DAY;
  const counts = new Map<number, Map<number, { n: number; reached: number }>>();
  for (const p of list) {
    if (p.at.getTime() <= since || !products.has(p.productId)) continue;
    if (!counts.has(p.productId)) counts.set(p.productId, new Map());
    const c = counts.get(p.productId)!;
    const cur = c.get(p.employeeId) ?? { n: 0, reached: 0 };
    c.set(p.employeeId, { n: cur.n + 1, reached: p.at.getTime() });
  }
  for (const [productId, c] of counts) {
    let best: [number, { n: number; reached: number }] | null = null;
    for (const e of c) if (!best || e[1].n > best[1].n || (e[1].n === best[1].n && e[1].reached < best[1].reached)) best = e;
    if (best && best[1].n >= 2) {
      give(best[0], { key: `top_product:${productId}`, kind: 'top_product', productId,
        title: `Spitzenreiter ${products.get(productId)}`, detail: `${best[1].n}× in den letzten 30 Tagen` });
    }
  }

  // Längste Serien über alle Kunden: je Einheit ein Rekordhalter (mindestens 2).
  const units = [
    { kind: 'streak_day' as const, label: 'Werktage', one: 'Werktag', many: 'Werktage',
      of: (l: ReturnType<typeof local>) => (l.weekday === 0 || l.weekday === 6 ? null : l.week * 5 + (l.weekday - 1)) },
    { kind: 'streak_week' as const, label: 'Wochen', one: 'Woche', many: 'Wochen', of: (l: ReturnType<typeof local>) => l.week },
    { kind: 'streak_month' as const, label: 'Monate', one: 'Monat', many: 'Monate', of: (l: ReturnType<typeof local>) => l.month },
    { kind: 'streak_year' as const, label: 'Jahre', one: 'Jahr', many: 'Jahre', of: (l: ReturnType<typeof local>) => l.year },
  ];
  for (const u of units) {
    let holder: { id: number; len: number; end: number } | null = null;
    for (const [id, ps] of byCustomer) {
      const run = longestRun(ps.map((p) => u.of(local(p.at))).filter((x): x is number => x !== null));
      if (!holder || run.len > holder.len || (run.len === holder.len && run.end < holder.end)) holder = { id, ...run };
    }
    if (holder && holder.len >= 2) {
      give(holder.id, { key: u.kind, kind: u.kind, title: `Längste Serie: ${u.label}`,
        detail: `${plural(holder.len, u.one, u.many)} am Stück mit Kauf – Rekord` });
    }
  }

  // Rich<Monat>: höchster Einkaufswert je abgeschlossenem Monat; Gleichstand: wer zuerst dort war.
  const months = new Map<number, Map<number, { sum: number; last: number }>>();
  for (const p of list) {
    const m = local(p.at).month;
    if (m >= today.month) continue;
    if (!months.has(m)) months.set(m, new Map());
    const c = months.get(m)!;
    const cur = c.get(p.employeeId) ?? { sum: 0, last: 0 };
    c.set(p.employeeId, { sum: cur.sum + p.amountCents, last: p.at.getTime() });
  }
  for (const m of [...months.keys()].sort((a, b) => b - a)) {
    let best: [number, { sum: number; last: number }] | null = null;
    for (const e of months.get(m)!) if (!best || e[1].sum > best[1].sum || (e[1].sum === best[1].sum && e[1].last < best[1].last)) best = e;
    if (!best) continue;
    const year = Math.floor(m / 12);
    const mon = m % 12;
    give(best[0], { key: `rich_month:${year}-${String(mon + 1).padStart(2, '0')}`, kind: 'rich_month',
      title: `${RICH[mon]} ${year}`, detail: `Höchster Einkaufswert im ${MONAT[mon]} ${year}: ${euro(best[1].sum)}` });
  }

  for (const [id, ps] of byCustomer) {
    const days = ps.map((p) => local(p.at));

    // Treuer Kunde: letzte 4 abgeschlossene Wochen je mindestens 3 verschiedene Tage.
    const perWeek = new Map<number, Set<number>>();
    for (const l of days) {
      if (!perWeek.has(l.week)) perWeek.set(l.week, new Set());
      perWeek.get(l.week)!.add(l.day);
    }
    if ([1, 2, 3, 4].every((k) => (perWeek.get(today.week - k)?.size ?? 0) >= 3)) {
      give(id, { key: 'loyal', kind: 'loyal', title: 'Treuer Kunde', detail: '4 Wochen lang an mindestens 3 Tagen pro Woche gekauft' });
    }

    // Long time no see: zurück nach mindestens 30 Tagen Pause, Rückkehr in den letzten 14 Tagen.
    for (let i = ps.length - 1; i > 0; i--) {
      if (now.getTime() - ps[i].at.getTime() > 14 * DAY) break;
      const gap = days[i].day - days[i - 1].day;
      if (gap >= 30) {
        give(id, { key: 'welcome_back', kind: 'welcome_back', title: 'Long time no see', detail: `Nach ${gap} Tagen wieder da` });
        break;
      }
    }

    const distinct = new Set(ps.map((p) => p.productId)).size;
    if (distinct >= 10) give(id, { key: 'explorer', kind: 'explorer', title: 'Entdecker', detail: `${distinct} verschiedene Produkte probiert` });
    const early = days.filter((l) => l.hour < 8).length;
    if (early >= 10) give(id, { key: 'early_bird', kind: 'early_bird', title: 'Frühaufsteher', detail: `${early} Käufe vor 8 Uhr` });
    const level = [1000, 500, 100].find((n) => ps.length >= n);
    if (level) give(id, { key: `milestone:${level}`, kind: 'milestone', title: `Jubiläum: ${level} Käufe`, detail: `Schon ${ps.length} Käufe` });
  }
  return out;
}

type Db = Pool | PoolClient;

/** Erfolge aller (nicht gelöschten) Kunden aus der Datenbank. */
export async function loadAchievements(db: Db, now = new Date()): Promise<Map<number, Achievement[]>> {
  const { rows } = await db.query<{ employee_id: string; product_id: string; amount_cents: string; created_at: Date }>(
    `SELECT t.employee_id, t.product_id, t.amount_cents, t.created_at FROM transactions t
     JOIN employees e ON e.id = t.employee_id AND e.deleted_at IS NULL
     WHERE t.product_id IS NOT NULL AND t.amount_cents >= 0 AND ${liveTransactionSql('t')}`
  );
  const prods = await db.query<{ id: string; name: string }>(
    'SELECT id, name FROM products WHERE deleted_at IS NULL AND discontinued_at IS NULL'
  );
  return computeAchievements(
    rows.map((r) => ({ employeeId: Number(r.employee_id), productId: Number(r.product_id), amountCents: Number(r.amount_cents), at: new Date(r.created_at) })),
    new Map(prods.rows.map((p) => [Number(p.id), p.name])),
    now
  );
}

/** Für den Abgleich: alle Kunden, als Objekt { "<id>": [...] }. */
export async function achievementsByEmployee(db: Db, now = new Date()): Promise<Record<string, Achievement[]>> {
  return Object.fromEntries([...(await loadAchievements(db, now))].map(([id, a]) => [String(id), a]));
}
