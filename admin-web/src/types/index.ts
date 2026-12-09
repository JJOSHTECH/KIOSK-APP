// ===== Types =====

export interface Employee {
  id: number;
  uid: string | null; // erste Karte; null = noch keine Karte verbunden
  cards: string[];
  has_pin: boolean;
  name: string;
  email: string | null;
  email_conflict: string | null; // offline mit vergebener Adresse registriert
  self_registered: boolean;
  has_web_login: boolean; // hat auf der Kundenseite ein Passwort gesetzt
  last_reminder_at: string | null; // letzte Zahlungsaufforderung
  balance_cents: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

/** Active-Active: Karte auf zwei Knoten gleichzeitig vergeben, die frühere Zuordnung hat gewonnen. */
export interface CardConflictParty { id: number; name: string; deleted: boolean }
export interface CardConflict {
  id: number;
  uid: string;
  createdAt: string;
  kept: CardConflictParty | null; // behält die Karte (null = Konto endgültig gelöscht)
  lost: CardConflictParty | null; // wollte sie auch, hat sie jetzt nicht
  currentEmployeeId: number | null; // wem die Karte jetzt gehört (kann inzwischen geändert sein)
}

export type ProductImageVariant = 'styled' | 'cutout' | 'original';
export interface ProductImageInfo {
  variant: ProductImageVariant;
  url: string;
  variants: Record<ProductImageVariant, string>;
}

export interface Product {
  id: number;
  name: string;
  price_cents: number;
  image_url?: string | null; // gewählte Variante; null = kein Bild
  category_id?: number | null;
  purchase_price_cents?: number | null; // gesetzt = Preis wird berechnet
  pricing?: import('@/lib/pricing').Pricing | null;
  breakdown?: { purchaseCents: number; marginCents: number; netCents: number; taxCents: number; depositCents: number; totalCents: number; roundedCents?: number; roundingCents?: number } | null;
  // Rundung des berechneten Preises: wie global, aus oder eigene Regel; effective = was gerade gilt
  inherit?: import('@/lib/pricing').Inherit; // je Aufschlag: Standard aus Kategorie bzw. global
  rounding?: { mode: 'global' | 'off' | 'custom'; rule: import('@/lib/pricing').Rounding | null; effective: import('@/lib/pricing').Rounding | null };
  // Lager: null = (noch) nicht gezählt; Verkaufsraum + Lager = gesamt
  stock?: number | null;
  stock_shelf?: number | null;
  stock_storage?: number | null;
  stock_min?: number | null;
  stock_low?: boolean;
  sold_out?: boolean; // Verkaufsraum leer: an Tablets und Kundenseite ausgegraut, kaufbar
  discontinued?: boolean; // nicht mehr im Sortiment: an Tablets und Kundenseite ausgeblendet
  last_count_at?: string | null;
  // Wirtschaftlichkeit gegen die Kostenbasis (jüngster Einkaufspreis)
  economics?: ProductEconomics;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface ProductEconomics {
  cost_cents: number | null; // Kostenbasis: jüngster Einkaufspreis
  deposit_cents: number;
  tax_cents: number;
  net_cents: number; // was vom Preis nach Pfand und Steuer bleibt
  profit_cents: number | null;
  loss: boolean;
  suggested_price_cents: number | null;
  avg_cost_cents: number | null; // Durchschnitt der letzten 5 Einkäufe
  last_purchase_at: string | null;
}

export interface PurchaseItem {
  id: number;
  product_id: number;
  product_name: string | null;
  quantity: number;
  unit_cost_cents: number;
  total_cents: number;
}
export interface Purchase {
  id: number;
  purchased_at: string;
  supplier: string | null;
  note: string | null;
  admin_username: string | null;
  created_at: string;
  total_cents: number;
  items: PurchaseItem[];
}
export interface PurchaseWarning {
  product_id: number;
  product_name: string;
  unit_cost_cents: number;
  price_cents: number;
  net_cents: number;
  exceeds_price: boolean;
  loss: boolean;
  suggested_price_cents: number;
}
export interface CostLogEntry {
  id: number;
  cost_cents: number;
  source: 'purchase' | 'manual';
  created_at: string;
  admin_username: string | null;
  purchase_id: number | null;
  supplier: string | null;
  quantity: number | null;
}

export interface InventoryItem {
  id: number;
  name: string;
  category_id: number | null;
  stock: number | null;
  stock_shelf: number | null;
  stock_storage: number | null;
  stock_min: number | null;
  stock_low: boolean;
  restock_needed: boolean; // Verkaufsraum leer, im Lager liegt noch etwas
  sold_out: boolean; // Verkaufsraum leer: an Tablets und Kundenseite ausgegraut
  discontinued: boolean; // nicht mehr im Sortiment
  alert_sent_at: string | null;
  last_count_at: string | null;
  last_movement_at: string | null;
  sold_30d: number;
}
export type StockReason = 'sale' | 'cancel' | 'purchase' | 'purchase_undo' | 'count' | 'restock' | 'untrack' | 'ausgleich';
export interface StockMovement {
  id: number;
  product_id: number;
  delta: number;
  stock_after: number;
  shelf_delta: number;
  shelf_after: number | null;
  reason: StockReason;
  note: string | null;
  created_at: string;
  admin_username: string | null;
  customer_name: string | null;
  supplier: string | null;
  purchase_id: number | null;
}
export interface InventorySettings {
  lowStockAlerts: boolean;
  recipients: string[];
  suggestMarginPct: number; // Hundertstel-Prozent: 2000 = 20 %
  suggestRoundCents: number;
  rounding: import('@/lib/pricing').Rounding | null; // globale Rundung berechneter Preise; null = aus
  repriced?: number; // nach dem Speichern: so viele Preise wurden neu gerundet
}

export interface Transaction {
  id: number;
  employee_id: number;
  product_id: number | null; // null bei Aufladungen
  device_id?: number | null;
  device_name?: string | null;
  // admin = Aufladung in der Verwaltung, web = Kauf über die Kundenseite, online = Online-Zahlung
  source?: 'admin' | 'web' | 'online' | 'manual' | 'ausgleich' | null;
  admin_username?: string | null;
  cancelled_at?: string | null; // storniert: Betrag ging aufs Konto zurück
  cancelled_by_username?: string | null;
  amount_cents: number;
  // Bausteine eines Kaufs (ab Server 1.13; ältere Buchungen: null)
  list_price_cents?: number | null;
  cost_cents?: number | null;
  deposit_cents?: number | null;
  tax_cents?: number | null;
  net_cents?: number | null;
  profit_cents?: number | null;
  note?: string | null; // z. B. „Gekauft trotz ausverkauftem Produkt Mate“
  client_id: string;
  created_at: string;
  synced_at: string;
  employees?: Employee;
  products?: Product;
}

export interface Device {
  id: number;
  device_id: string;
  name: string | null;
  last_sync_at: string | null;
  api_key: string | null; // nur die ersten Zeichen des Schlüssels
  key_prefix?: string;
  is_active: boolean;
  /** Pfeil am Tablet, wo die Karte aufgelegt wird. */
  card_arrow?: CardArrow;
  created_at: string;
  updated_at: string;
}

export type CardArrow = 'none' | 'left' | 'right' | 'top' | 'bottom';

export interface SyncLog {
  id: number;
  device_id: number | null;
  sync_type: string;
  status: string;
  transactions_sent: number;
  transactions_accepted: number;
  transactions_conflicted: number;
  employees_updated: number;
  products_updated: number;
  error_message: string | null;
  started_at: string;
  completed_at: string | null;
}

export interface DashboardStats {
  totalRevenueTodayCents: number;
  totalBalanceCents: number;
  activeEmployees: number;
  totalProducts: number;
  pendingSyncCount: number;
  lowStock?: Array<{ id: number; name: string; stock: number; stock_min: number }>;
}

export interface SyncResponse {
  serverTimestamp: number;
  transactions: Array<{
    clientId: string;
    serverId: number | null;
    status: 'accepted' | 'conflict' | 'error';
    error?: string;
  }>;
  employees: Array<{
    id: number;
    uid: string;
    name: string;
    balanceCents: number;
    updatedAt: number;
  }>;
  products: Array<{
    id: number;
    name: string;
    priceCents: number;
    updatedAt: number;
  }>;
  deletedEmployeeUids: string[];
  deletedProductIds: number[];
}

export interface PaginatedResponse<T> {
  data: T[];
  count: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

// API Error
export interface ApiError {
  error: string;
  details?: unknown;
}
// Wie die Tablets die Karte nennen; Geschlecht für Artikel und Endungen.
export type CardGender = 'f' | 'm' | 'n';
export interface TabletTexts {
  cardTerm: string;
  cardGender: CardGender;
  /** Schrift neben dem Karten-Pfeil; fehlt = „<Begriff> hier“. */
  cardArrowText?: string;
}

export interface AdminUser {
  id: number;
  username: string;
  displayName: string;
  email: string | null; // Pflicht; null nur bei Konten von vor 1.6
  isActive: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface AuthStatus {
  setupRequired: boolean;
  user: AdminUser | null;
}

export interface ReminderSettings {
  monthlyEnabled: boolean;
  paymentInfo: string;
  /** Absender laut Server (MAIL_FROM); null = Mailversand nicht eingerichtet. Ältere Server: fehlt. */
  mailFrom?: string | null;
}

export interface ReminderResult {
  sent: number;
  skippedNoEmail: number;
  failed: number;
  alreadySent: number;
}

export interface PaymentReminder {
  id: number;
  employee_id: number;
  employee_name: string;
  period: string | null;
  balance_cents: number;
  sent_at: string;
  error: string | null;
  admin_username: string | null;
}

export type SoldOutPlacement = 'inline' | 'start' | 'end' | 'hide';

export interface GeneralSettings {
  kioskName: string;
  cartSeconds: number; // Warenkorb: automatisch kaufen nach … Sekunden (0 = nie)
  sessionSeconds: number; // Gerät: abmelden nach … Sekunden ohne Bedienung (10–600)
  soldOutPlacement: SoldOutPlacement; // Ausverkaufte Produkte
}

export type ImageKind = 'products' | 'categories';

export interface Category {
  id: number;
  name: string;
  sort_order: number;
  product_count: number;
  image_url: string | null;
  image_variant: ProductImageVariant | null;
  defaults?: import('@/lib/pricing').CategoryDefaults; // Standard-Aufschläge; inherit = wie global
}
