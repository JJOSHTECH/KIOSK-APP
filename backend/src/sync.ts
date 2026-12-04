import type { Pool, PoolClient } from 'pg';
import { breakdownValues, listedSql, moveStock, saleBreakdown, soldOutNote, soldOutSql } from './inventory.js';
import { emailHash, getEmailHashSalt, getGeneralSettings, getTabletTexts } from './settings.js';
import { imageUrl, productImageUrl } from './images.js';
import { liveTransactionSql, refreshBalance } from './balance.js';
import { achievementsByEmployee } from './achievements.js';
import { z } from 'zod';
import { CardUid, Email, FullName, PinHash } from './fields.js';

export const SyncTransactionSchema = z.object({
  clientId: z.string().min(8).max(64),
  // Ab App 1.2 das Konto; ältere Apps schicken die Karten-UID.
  // Ab 1.4 für offline angelegte, noch nicht abgeglichene Konten deren UUID.
  employeeId: z.number().int().positive().nullish(),
  employeeClientId: z.string().uuid().nullish(),
  employeeUid: z.string().min(1).max(32).nullish(),
  // Kauf: Produkt-ID > 0 und Betrag >= 0 (0 = kostenloses Produkt). Aufladung: productId null/0 und Betrag < 0.
  productId: z.number().int().nullable().optional(),
  amountCents: z.number().int(), // 0 ohne Produkt lehnt processTransaction einzeln ab
  timestamp: z.number().int().positive(),
}).refine(
  (t) => t.employeeId != null || t.employeeClientId != null || t.employeeUid != null,
  'employeeId, employeeClientId oder employeeUid fehlt'
);

// Was ein Tablet offline erledigt hat und beim Abgleich nachreicht (ab 1.4).
// Ein Konto wird über die Server-ID oder, solange es nur am Tablet existiert, über seine UUID benannt.
const EmployeeRef = {
  employeeId: z.number().int().positive().nullish(),
  employeeClientId: z.string().uuid().nullish(),
};
type Ref = { employeeId?: number | null; employeeClientId?: string | null };
const hasRef = (o: Ref) => o.employeeId != null || o.employeeClientId != null;
const OpId = z.string().min(8).max(64);
export const SyncOperationSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('register'), opId: OpId, clientId: z.string().uuid(), name: FullName, email: Email }),
  z.object({ type: z.literal('linkCard'), opId: OpId, cardUid: CardUid, ...EmployeeRef }),
  z.object({ type: z.literal('setPin'), opId: OpId, pinHash: PinHash, changedAt: z.number().int().positive(), ...EmployeeRef }),
]).refine((op) => op.type === 'register' || hasRef(op), 'Konto fehlt');

export const SyncRequestSchema = z.object({
  clientTimestamp: z.number().int().nonnegative(),
  transactions: z.array(SyncTransactionSchema).max(200),
  // Einzeln geprüft: eine kaputte Operation wird abgelehnt, statt den Abgleich des Tablets zu blockieren.
  operations: z.array(z.unknown()).max(200).default([]),
  lastEmployeeSync: z.number().int().nonnegative(),
  lastProductSync: z.number().int().nonnegative(),
});

export type SyncRequest = z.infer<typeof SyncRequestSchema>;
type SyncTx = z.infer<typeof SyncTransactionSchema>;
type SyncOp = z.infer<typeof SyncOperationSchema>;

export interface OpResult {
  opId: string;
  // conflict: der Server hatte schon einen anderen Stand; der kommt mit der Antwort zurück.
  status: 'accepted' | 'conflict' | 'rejected';
  error?: string;
  employeeId?: number;
  ownerId?: number; // nur intern: bisheriger Besitzer einer umstrittenen Karte, kommt ebenfalls mit
}

export interface TxResult {
  clientId: string;
  serverId: number | null;
  status: 'accepted' | 'rejected';
  error?: string;
  employeeId?: number; // nur intern, damit das Konto im Delta mitkommt
}

// Spalten für die Kunden-Antwort an Tablets: Karten als Liste. Den PIN-Hash brauchen die Tablets,
// um die PIN offline zu prüfen.
export const EMPLOYEE_COLUMNS = `e.id, e.name, e.balance_cents, e.updated_at, e.deleted_at, e.client_id, e.pin_hash, e.email AS email_for_hash,
  e.pin_hash IS NOT NULL AS has_pin,
  COALESCE((SELECT array_agg(c.uid ORDER BY c.created_at) FROM cards c WHERE c.employee_id = e.id), '{}') AS cards`;

export function employeeDto(e: Record<string, any>, salt?: string) {
  const cards = (e.cards ?? []) as string[];
  return {
    id: Number(e.id),
    uid: cards[0] ?? null, // erste Karte, für Apps vor 1.2
    cards,
    name: e.name as string,
    balanceCents: Number(e.balance_cents),
    hasPin: Boolean(e.has_pin),
    // Nur das Format, das die Tablets selbst prüfen können; alte PINs prüft weiter der Server.
    pinHash: typeof e.pin_hash === 'string' && e.pin_hash.startsWith('pbkdf2-sha256$') ? e.pin_hash : null,
    clientId: (e.client_id as string | null) ?? null,
    // Prüfsumme statt Adresse (ab App 1.7): das Tablet erkennt doppelte Adressen offline.
    emailHash: salt ? emailHash(salt, e.email_for_hash) : null,
    updatedAt: new Date(e.updated_at).getTime(),
  };
}

// Zeitstempel vom Tablet nur übernehmen, wenn er plausibel ist (Uhr kann falsch gehen).
function bookingTime(ts: number): Date {
  const now = Date.now();
  return ts > now + 5 * 60_000 || ts < now - 365 * 86_400_000 ? new Date(now) : new Date(ts);
}

async function applyTransaction(
  client: PoolClient,
  deviceId: string,
  tx: SyncTx
): Promise<TxResult> {
  const existing = await client.query<{ id: string; employee_id: string }>(
    'SELECT id, employee_id FROM transactions WHERE client_id = $1',
    [tx.clientId]
  );
  if (existing.rows[0]) {
    const row = existing.rows[0];
    return { clientId: tx.clientId, serverId: Number(row.id), status: 'accepted', employeeId: Number(row.employee_id) };
  }

  const isTopup = tx.amountCents < 0;
  const productId = tx.productId && tx.productId > 0 ? tx.productId : null;
  if (isTopup === (productId !== null)) {
    return {
      clientId: tx.clientId,
      serverId: null,
      status: 'rejected',
      error: 'Kauf braucht ein Produkt und einen Betrag ab 0, Aufladung keins und einen negativen',
    };
  }

  // Gelöschte Kunden und Produkte werden trotzdem gebucht: der Verkauf hat stattgefunden.
  const emp = tx.employeeId != null
    ? await client.query<{ id: string }>('SELECT id FROM employees WHERE id = $1 FOR UPDATE', [tx.employeeId])
    : tx.employeeClientId != null
    ? await client.query<{ id: string }>('SELECT id FROM employees WHERE client_id = $1 FOR UPDATE', [tx.employeeClientId])
    : await client.query<{ id: string }>(
        'SELECT e.id FROM employees e JOIN cards c ON c.employee_id = e.id WHERE c.uid = $1 FOR UPDATE OF e',
        [tx.employeeUid!.toUpperCase()]
      );
  if (!emp.rows[0]) {
    return { clientId: tx.clientId, serverId: null, status: 'rejected', error: 'Kunde unbekannt' };
  }
  if (productId !== null) {
    const prod = await client.query('SELECT 1 FROM products WHERE id = $1', [productId]);
    if (!prod.rows[0]) {
      return { clientId: tx.clientId, serverId: null, status: 'rejected', error: 'Produkt unbekannt' };
    }
  }

  const employeeId = Number(emp.rows[0].id);
  // Bausteine (Listenpreis, Einkauf, Pfand, Steuer, Netto, Gewinn) zum Zeitpunkt des Eingangs festhalten.
  const parts = await saleBreakdown(client, productId, tx.amountCents);
  const note = !isTopup ? await soldOutNote(client, productId) : null;
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO transactions (employee_id, product_id, device_id, amount_cents, client_id, created_at,
       list_price_cents, cost_cents, deposit_cents, tax_cents, net_cents, profit_cents, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
    [emp.rows[0].id, productId, deviceId, tx.amountCents, tx.clientId, bookingTime(tx.timestamp), ...breakdownValues(parts), note]
  );
  // Lager: ein Stück weniger (nur bei gezählten Produkten; Aufladungen haben kein Produkt)
  if (productId !== null && !isTopup) {
    await moveStock(client, productId, -1, 'sale', { transactionId: Number(inserted.rows[0].id) });
  }
  await refreshBalance(client, emp.rows[0].id);
  return { clientId: tx.clientId, serverId: Number(inserted.rows[0].id), status: 'accepted', employeeId };
}

async function findEmployee(client: PoolClient, ref: Ref) {
  const { rows } = ref.employeeId != null
    ? await client.query('SELECT id, deleted_at FROM employees WHERE id = $1 FOR UPDATE', [ref.employeeId])
    : await client.query('SELECT id, deleted_at FROM employees WHERE client_id = $1 FOR UPDATE', [ref.employeeClientId]);
  return rows[0] as { id: string; deleted_at: Date | null } | undefined;
}

// Jede Operation darf mehrfach ankommen (Antwort verloren, Tablet schickt erneut) und wirkt nur einmal.
async function applyOperation(client: PoolClient, deviceId: string, op: SyncOp): Promise<OpResult> {
  if (op.type === 'register') {
    const known = await client.query('SELECT id FROM employees WHERE client_id = $1', [op.clientId]);
    if (known.rows[0]) return { opId: op.opId, status: 'accepted', employeeId: Number(known.rows[0].id) };
    // Offline ließ sich nicht prüfen, ob die Adresse frei ist. Ist sie vergeben, entsteht das Konto
    // trotzdem (es hat vielleicht schon Käufe), ohne E-Mail und mit Hinweis für den Admin.
    const taken = await client.query('SELECT 1 FROM employees WHERE lower(email) = $1 AND deleted_at IS NULL', [op.email]);
    const { rows } = await client.query(
      `INSERT INTO employees (name, email, email_conflict, registered_by_device, client_id)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [op.name, taken.rows[0] ? null : op.email, taken.rows[0] ? op.email : null, deviceId, op.clientId]
    );
    return taken.rows[0]
      ? { opId: op.opId, status: 'accepted', employeeId: Number(rows[0].id), error: 'E-Mail-Adresse war schon vergeben' }
      : { opId: op.opId, status: 'accepted', employeeId: Number(rows[0].id) };
  }

  const emp = await findEmployee(client, op as Ref);
  if (!emp || emp.deleted_at) return { opId: op.opId, status: 'rejected', error: 'Konto nicht gefunden' };
  const employeeId = Number(emp.id);

  if (op.type === 'linkCard') {
    const owner = await client.query(
      `SELECT c.employee_id, e.deleted_at FROM cards c JOIN employees e ON e.id = c.employee_id WHERE c.uid = $1`,
      [op.cardUid]
    );
    const current = owner.rows[0];
    if (current && Number(current.employee_id) === employeeId) return { opId: op.opId, status: 'accepted', employeeId };
    if (current && !current.deleted_at) {
      // Ein anderes Tablet war schneller; der Server-Stand gilt und kommt mit der Antwort.
      // Beide Konten mitschicken: das Tablet hat die Karte lokal schon umgehängt.
      await client.query('UPDATE employees SET name = name WHERE id = ANY($1::bigint[])', [[employeeId, current.employee_id]]);
      return { opId: op.opId, status: 'conflict', error: 'Karte gehört schon einem anderen Konto', employeeId, ownerId: Number(current.employee_id) };
    }
    await client.query(
      `INSERT INTO cards (uid, employee_id, device_id) VALUES ($1, $2, $3)
       ON CONFLICT (uid) DO UPDATE SET employee_id = EXCLUDED.employee_id, device_id = EXCLUDED.device_id, created_at = NOW()`,
      [op.cardUid, employeeId, deviceId]
    );
    await client.query('UPDATE employees SET name = name WHERE id = $1', [employeeId]);
    return { opId: op.opId, status: 'accepted', employeeId };
  }

  // setPin: die zuletzt vorgenommene Änderung gewinnt, auch gegen ein Zurücksetzen im Admin.
  const changedAt = bookingTime(op.changedAt);
  const upd = await client.query(
    `UPDATE employees SET pin_hash = $2, pin_changed_at = $3, pin_failures = 0, pin_locked_until = NULL
     WHERE id = $1 AND (pin_changed_at IS NULL OR pin_changed_at <= $3) RETURNING id`,
    [employeeId, op.pinHash, changedAt]
  );
  if (!upd.rows[0]) {
    await client.query('UPDATE employees SET name = name WHERE id = $1', [employeeId]);
    return { opId: op.opId, status: 'conflict', error: 'PIN wurde inzwischen anderswo geändert', employeeId };
  }
  return { opId: op.opId, status: 'accepted', employeeId };
}

// Überlappung beim Delta-Abgleich: fängt Änderungen ab, die während eines Abgleichs
// committet wurden. Doppelt gelieferte Datensätze schaden nicht (Upsert am Tablet).
const DELTA_OVERLAP_MS = 60_000;

export async function runSync(pool: Pool, deviceId: string, req: SyncRequest) {
  const client = await pool.connect();
  const log = await client.query<{ id: string }>(
    `INSERT INTO sync_logs (device_id, status, transactions_sent) VALUES ($1, 'processing', $2) RETURNING id`,
    [deviceId, req.transactions.length]
  );
  const logId = log.rows[0].id;
  try {
    const serverTimestamp = Date.now();
    const salt = await getEmailHashSalt(client);
    // Erst die Konten (Registrierung, Karten, PIN), dann die Buchungen, die sich auf sie beziehen.
    const opResults: OpResult[] = [];
    for (const raw of req.operations) {
      const parsed = SyncOperationSchema.safeParse(raw);
      if (!parsed.success) {
        const opId = (raw as { opId?: unknown } | null)?.opId;
        opResults.push({ opId: typeof opId === 'string' ? opId : '', status: 'rejected', error: parsed.error.issues[0]?.message ?? 'ungültig' });
        continue;
      }
      await client.query('BEGIN');
      try {
        opResults.push(await applyOperation(client, deviceId, parsed.data));
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
    const results: TxResult[] = [];
    for (const tx of req.transactions) {
      // Jede Buchung in eigener Transaktion: eine fehlerhafte blockiert nicht den Rest.
      await client.query('BEGIN');
      try {
        results.push(await applyTransaction(client, deviceId, tx));
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    const empSince = new Date(Math.max(0, req.lastEmployeeSync - DELTA_OVERLAP_MS));
    const prodSince = new Date(Math.max(0, req.lastProductSync - DELTA_OVERLAP_MS));
    // Betroffene Konten immer mitschicken, auch wenn ihr Stand älter ist als der letzte Abgleich.
    const touchedIds = [
      ...[...results, ...opResults].filter((r) => r.employeeId).map((r) => r.employeeId!),
      ...opResults.filter((r) => r.ownerId).map((r) => r.ownerId!),
    ];
    const employees = await client.query(
      `SELECT ${EMPLOYEE_COLUMNS} FROM employees e
       WHERE e.updated_at > $1 OR e.id = ANY($2::bigint[]) ORDER BY e.updated_at`,
      [empSince, touchedIds]
    );
    const recent = await recentProducts(client, employees.rows.filter((e) => !e.deleted_at).map((e) => e.id));
    const products = await client.query(
      `SELECT id, name, price_cents, updated_at, deleted_at, category_id, ${listedSql('products')} AS listed,
              ${soldOutSql('products')} AS sold_out,
              (SELECT pi.updated_at FROM product_images pi WHERE pi.product_id = products.id) AS image_updated_at
       FROM products
       WHERE updated_at > $1 ORDER BY updated_at`,
      [prodSince]
    );

    const response = {
      serverTimestamp,
      transactions: results.map(({ employeeId: _, ...r }) => r),
      operations: opResults.map(({ ownerId: _, ...r }) => r),
      employees: employees.rows.filter((e) => !e.deleted_at).map((e) => ({
        ...employeeDto(e, salt),
        // Ab App 1.10: zuletzt gekaufte Produkte (alle Wege), neuestes zuerst - Kurzwahl am Tablet
        recentProductIds: recent.get(String(e.id)) ?? [],
      })),
      emailHashSalt: salt,
      // Ab App 1.9: alle Kategorien, immer vollständig (wenige; ersetzt die Liste am Tablet)
      categories: (
        await client.query(
          `SELECT c.id, c.name, c.sort_order, ci.updated_at AS image_updated_at
           FROM categories c LEFT JOIN category_images ci ON ci.category_id = c.id
           WHERE c.deleted_at IS NULL ORDER BY c.sort_order, lower(c.name)`
        )
      ).rows.map((c) => ({ id: Number(c.id), name: c.name, sortOrder: c.sort_order, imageUrl: imageUrl('categories', c.id, c.image_updated_at) })),
      // „Nicht mehr im Sortiment“: Tablets bekommen das Produkt als gelöscht. Ausverkaufte kommen mit soldOut
      // (ab App 1.13 ausgegraut, kaufbar). Jede Bestandsänderung setzt updated_at, der Stand kommt also mit.
      products: products.rows
        .filter((p) => !p.deleted_at && p.listed)
        .map((p) => ({
          id: Number(p.id),
          name: p.name,
          priceCents: Number(p.price_cents),
          // Ab App 1.8: Bild relativ zur Serveradresse (null = keins)
          imageUrl: productImageUrl(p.id, p.image_updated_at),
          categoryId: p.category_id == null ? null : Number(p.category_id),
          soldOut: !!p.sold_out,
          updatedAt: new Date(p.updated_at).getTime(),
        })),
      // Ab App 1.17: Erfolge aller Kunden, immer vollständig ({ "<id>": [...] }).
      achievements: await achievementsByEmployee(client),
      deletedEmployeeIds: employees.rows.filter((e) => e.deleted_at).map((e) => Number(e.id)),
      // Für Apps vor 1.2, die Kunden über die Karte führen.
      deletedEmployeeUids: employees.rows.filter((e) => e.deleted_at).flatMap((e) => e.cards as string[]),
      deletedProductIds: products.rows.filter((p) => p.deleted_at || !p.listed).map((p) => Number(p.id)),
      // Ab App 1.5: Texte am Tablet, immer vollständig (klein, und so greift eine Änderung beim nächsten Abgleich).
      texts: await (async () => {
        const g = await getGeneralSettings(client);
        // Ab App 1.14: Pfeil zur Kartenposition, je Gerät.
        const d = await client.query<{ card_arrow: string }>('SELECT card_arrow FROM devices WHERE id = $1', [deviceId]);
        return {
          ...(await getTabletTexts(client)), kioskName: g.kioskName, cartSeconds: g.cartSeconds, sessionSeconds: g.sessionSeconds, soldOutPlacement: g.soldOutPlacement,
          cardArrow: d.rows[0]?.card_arrow ?? 'none',
          // Ab App 1.16: Bestseller-Kategorie, meistverkauft zuerst.
          bestsellerProductIds: await bestsellerProducts(client),
        };
      })(),
    };

    const accepted = results.filter((r) => r.status === 'accepted').length;
    await client.query(
      `UPDATE sync_logs SET status = $2, completed_at = NOW(), transactions_accepted = $3,
         transactions_conflicted = $4, employees_updated = $5, products_updated = $6 WHERE id = $1`,
      [
        logId,
        accepted === results.length ? 'success' : 'partial',
        accepted,
        results.length - accepted,
        response.employees.length + response.deletedEmployeeIds.length,
        response.products.length + response.deletedProductIds.length,
      ]
    );
    await client.query('UPDATE devices SET last_sync_at = NOW() WHERE id = $1', [deviceId]);
    return response;
  } catch (err) {
    await client
      .query(`UPDATE sync_logs SET status = 'error', completed_at = NOW(), error_message = $2 WHERE id = $1`, [
        logId,
        err instanceof Error ? err.message : String(err),
      ])
      .catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Bestseller: die meistverkauften Produkte aller Kunden der letzten `days` Tage, meistverkauftes zuerst
 * (bei Gleichstand das zuletzt gekaufte). Nur nicht stornierte Käufe, nur Produkte im Sortiment.
 */
export async function bestsellerProducts(db: PoolClient | Pool, limit = 8, days = 30): Promise<number[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT t.product_id AS id FROM transactions t
     JOIN products p ON p.id = t.product_id AND p.deleted_at IS NULL AND ${listedSql('p')}
     WHERE t.product_id IS NOT NULL AND t.amount_cents >= 0 AND ${liveTransactionSql('t')}
       AND t.created_at > NOW() - make_interval(days => $2::int)
     GROUP BY t.product_id ORDER BY COUNT(*) DESC, MAX(t.created_at) DESC, t.product_id LIMIT $1`,
    [limit, days]
  );
  return rows.map((r) => Number(r.id));
}

/** Je Kunde die zuletzt gekauften Produkte (verschieden, neuestes zuerst, höchstens `limit`); nur Käufe. */
export async function recentProducts(db: PoolClient | Pool, employeeIds: (string | number)[], limit = 8): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  if (employeeIds.length === 0) return out;
  const { rows } = await db.query<{ employee_id: string; ids: string[] }>(
    `SELECT employee_id, array_agg(product_id ORDER BY last DESC) AS ids FROM (
       SELECT t.employee_id, t.product_id, MAX(t.created_at) AS last
       FROM transactions t JOIN products p ON p.id = t.product_id AND p.deleted_at IS NULL
       WHERE t.employee_id = ANY($1::bigint[]) AND t.product_id IS NOT NULL AND t.amount_cents >= 0 AND ${liveTransactionSql('t')}
       GROUP BY t.employee_id, t.product_id
     ) x GROUP BY employee_id`,
    [employeeIds]
  );
  for (const r of rows) out.set(String(r.employee_id), r.ids.slice(0, limit).map(Number));
  return out;
}
