// Schnittstelle der Kundenseite (/api/shop). Anmeldung per Sitzungs-Cookie, ändernde Anfragen mit X-Kiosk.

export interface Customer {
  id: number;
  name: string;
  email: string | null;
  balanceCents: number;
  hasPin: boolean;
  cardCount: number;
  isAdmin: boolean; // auch Admin: Link zur Verwaltung anzeigen
  recentProductIds: number[]; // zuletzt gekauft, neuestes zuerst (Kurzwahl)
  bestsellerProductIds?: number[]; // meistverkauft der letzten 30 Tage, alle Kunden
  achievements?: Achievement[]; // Erfolge, Regeln: docs/ERFOLGE.md
}

export interface Achievement {
  key: string;
  kind: 'top_product' | 'loyal' | 'streak_day' | 'streak_week' | 'streak_month' | 'streak_year'
    | 'welcome_back' | 'rich_month' | 'explorer' | 'early_bird' | 'milestone';
  title: string;
  detail: string;
  productId?: number; // Spitzenreiter: Bild des Produkts
}

export interface ShopProduct {
  id: number;
  name: string;
  priceCents: number;
  imageUrl: string | null;
  categoryId: number | null;
  soldOut?: boolean; // Verkaufsraum laut Bestand leer: ausgegraut, aber kaufbar
}

export interface ShopCategory {
  id: number;
  name: string;
  sortOrder: number;
  imageUrl: string | null;
}

export interface ShopTransaction {
  id: number;
  amountCents: number; // positiv = Kauf, negativ = Aufladung
  createdAt: string;
  productName: string | null;
  channel: string;
  cancelled: boolean;
}

export const UNAUTHORIZED_EVENT = 'kiosk-shop-unauthorized';

export class ShopError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/shop${path}`, {
      ...init,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Kiosk': '1', ...init.headers },
    });
  } catch {
    throw new ShopError('Keine Verbindung zum Kiosk-Server', 0);
  }
  if (res.status === 401 && !path.startsWith('/auth/')) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ShopError(body.error || `Fehler ${res.status}`, res.status);
  return body as T;
}

const post = <T>(path: string, data: unknown = {}) => request<T>(path, { method: 'POST', body: JSON.stringify(data) });

export const shopApi = {
  status: () => request<{ customer: Customer | null }>('/auth/status'),
  login: (email: string, password: string) => post<{ customer: Customer }>('/auth/login', { email, password }),
  requestLink: (email: string) => post<{ success: boolean; message: string }>('/auth/request-link', { email }),
  checkLink: (token: string) => request<{ name: string; hasPassword: boolean }>(`/auth/link?token=${encodeURIComponent(token)}`),
  setPassword: (token: string, password: string) => post<{ customer: Customer }>('/auth/set-password', { token, password }),
  logout: () => post<{ success: boolean }>('/auth/logout'),
  changePassword: (currentPassword: string, newPassword: string) => post<{ success: boolean }>('/auth/password', { currentPassword, newPassword }),
  me: () => request<Customer>('/me'),
  products: () => request<ShopProduct[]>('/products'),
  categories: () => request<ShopCategory[]>('/categories'),
  buy: (productId: number, clientId: string) => post<Customer>('/buy', { productId, clientId }),
  checkout: (clientId: string, items: { productId: number; quantity: number }[]) => post<Customer>('/checkout', { clientId, items }),
  transactions: () => request<ShopTransaction[]>('/transactions?limit=30'),
};
