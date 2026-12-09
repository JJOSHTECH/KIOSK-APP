import type { CardArrow } from '@/types';
// ===== API Client =====

import type { AdminUser, AuthStatus, CardConflict, Category, CostLogEntry, GeneralSettings, InventoryItem, InventorySettings, Purchase, PurchaseWarning, StockMovement, ImageKind, ProductImageInfo, ProductImageVariant, PaymentReminder, ReminderResult, ReminderSettings, DashboardStats, Device, Employee, Product, SyncLog, TabletTexts, Transaction } from '@/types';

const API_BASE = '/api/admin';

// Anmeldung über ein Sitzungs-Cookie (httpOnly); der Browser schickt es selbst mit.
// X-Kiosk weist ändernde Anfragen als eigene aus (Schutz gegen fremde Seiten).
export const UNAUTHORIZED_EVENT = 'kiosk-admin-unauthorized';

class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public details?: unknown
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(
  endpoint: string,
  options: RequestInit = {}
): Promise<T> {
  const url = `${API_BASE}${endpoint}`;
  
  const response = await fetch(url, {
    ...options,
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      'X-Kiosk': '1',
      ...options.headers,
    },
  });

  // Sitzung abgelaufen: die App zeigt wieder die Anmeldung.
  if (response.status === 401 && !endpoint.startsWith('/auth/')) {
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  }

  if (!response.ok) {
    let errorData: { error?: string; details?: unknown } = {};
    try {
      errorData = await response.json();
    } catch {
      // Ignore parse error
    }
    throw new ApiError(
      errorData.error || `HTTP ${response.status}`,
      response.status,
      errorData.details
    );
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return response.json();
}

/**
 * Buchungen (Aufladung, Nachtrag, Einkauf) tragen eine clientId; der Server zählt dieselbe ID nur einmal.
 * Deshalb ist Wiederholen sicher: bei Netzfehlern oder 5xx bis zu dreimal mit derselben Anfrage nachsenden,
 * damit eine Buchung nicht verloren geht, wenn z. B. die Antwort unterwegs abbricht.
 */
async function booking<T>(endpoint: string, body: unknown): Promise<T> {
  for (let n = 0; ; n++) {
    try {
      return await request<T>(endpoint, { method: 'POST', body: JSON.stringify(body) });
    } catch (e) {
      const retry = !(e instanceof ApiError) || e.status >= 500;
      if (!retry || n >= 3) {
        if (retry) throw new Error('Keine Verbindung zum Server. Nochmal abschicken bucht nicht doppelt.');
        throw e;
      }
      await new Promise((r) => setTimeout(r, 1000 * 2 ** n));
    }
  }
}

// ===== API Functions =====

export const api = {
  // Anmeldung und Admin-Konten
  authStatus: () => request<AuthStatus>('/auth/status'),
  /** Für Bereiche mit eigenen Typen (z. B. Sicherung im Tablet), Pfad unter /api/admin. */
  request: <T>(endpoint: string, options?: RequestInit) => request<T>(endpoint, options),
  login: (username: string, password: string) =>
    request<{ user: AdminUser }>('/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }),
  setup: (data: { setupToken: string; username: string; password: string; displayName: string; email: string }) =>
    request<{ user: AdminUser }>('/auth/setup', { method: 'POST', body: JSON.stringify(data) }),
  logout: () => request<{ success: boolean }>('/auth/logout', { method: 'POST' }),
  changeOwnPassword: (currentPassword: string, newPassword: string) =>
    request<{ success: boolean }>('/auth/password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) }),
  getAdminUsers: () => request<AdminUser[]>('/admin-users'),
  requestReset: (email: string) =>
    request<{ success: boolean; message: string }>('/auth/request-reset', { method: 'POST', body: JSON.stringify({ email }) }),
  checkReset: (token: string) => request<{ username: string }>(`/auth/reset?token=${encodeURIComponent(token)}`),
  reset: (token: string, password: string) =>
    request<{ user: AdminUser }>('/auth/reset', { method: 'POST', body: JSON.stringify({ token, password }) }),
  createAdminUser: (data: { username: string; password: string; displayName: string; email: string }) =>
    request<AdminUser>('/admin-users', { method: 'POST', body: JSON.stringify(data) }),
  updateAdminUser: (id: number, data: { displayName?: string; email?: string; isActive?: boolean; password?: string }) =>
    request<AdminUser>(`/admin-users/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),

  // Dashboard
  getDashboardStats: () => request<DashboardStats>('/stats/dashboard'),

  // Employees
  getEmployees: (params?: { since?: number; limit?: number; offset?: number }) => {
    const searchParams = new URLSearchParams();
    if (params?.since) searchParams.set('since', params.since.toString());
    if (params?.limit) searchParams.set('limit', params.limit.toString());
    if (params?.offset) searchParams.set('offset', params.offset.toString());
    return request<Employee[]>(`/customers?${searchParams.toString()}`);
  },

  // Hinweise zu gleichzeitig vergebenen Karten (Active-Active)
  getCardConflicts: () => request<CardConflict[]>('/card-conflicts'),
  resolveCardConflict: (id: number) => request<{ success: boolean }>(`/card-conflicts/${id}/resolve`, { method: 'POST' }),

  createEmployee: (data: { uid: string; name: string; email?: string; balanceCents?: number }) =>
    request<Employee>('/customers', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  updateEmployee: (id: number, data: Partial<{ name: string; uid: string; email: string }>) =>
    request<Employee>(`/customers/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  deleteEmployee: (id: number) =>
    request<{ success: boolean }>(`/customers/${id}`, {
      method: 'DELETE',
    }),

  topupEmployee: (id: number, amountCents: number, clientId: string) =>
    booking<{ success: boolean; newBalanceCents: number; transactionId: number | null }>(
      `/customers/by-id/${id}/topup`, { amountCents, clientId }),

  resetEmployeePin: (id: number) =>
    request<{ success: boolean }>(`/customers/${id}/pin`, { method: 'DELETE' }),

  removeCard: (uid: string) =>
    request<{ success: boolean }>(`/cards/${uid}`, { method: 'DELETE' }),

  // Products
  getProducts: (params?: { since?: number; limit?: number; offset?: number }) => {
    const searchParams = new URLSearchParams();
    if (params?.since) searchParams.set('since', params.since.toString());
    if (params?.limit) searchParams.set('limit', params.limit.toString());
    if (params?.offset) searchParams.set('offset', params.offset.toString());
    return request<Product[]>(`/products?${searchParams.toString()}`);
  },

  createProduct: (data: { name: string; priceCents?: number; pricing?: import('@/lib/pricing').Pricing | null; categoryId?: number | null; rounding?: import('@/lib/pricing').ProductRounding; inherit?: import('@/lib/pricing').Inherit }) =>
    request<Product>('/products', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  updateProduct: (id: number, data: Partial<{ name: string; priceCents: number; pricing: import('@/lib/pricing').Pricing | null; categoryId: number | null; rounding: import('@/lib/pricing').ProductRounding; inherit: import('@/lib/pricing').Inherit }>) =>
    request<Product>(`/products/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  deleteProduct: (id: number) =>
    request<{ success: boolean }>(`/products/${id}`, {
      method: 'DELETE',
    }),

  // Transactions
  getTransactions: (params?: {
    employee_id?: number;
    employee_uid?: string;
    start?: number;
    end?: number;
    limit?: number;
    offset?: number;
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.employee_id) searchParams.set('employee_id', params.employee_id.toString());
    if (params?.employee_uid) searchParams.set('employee_uid', params.employee_uid);
    if (params?.start) searchParams.set('start', params.start.toString());
    if (params?.end) searchParams.set('end', params.end.toString());
    if (params?.limit) searchParams.set('limit', params.limit.toString());
    if (params?.offset) searchParams.set('offset', params.offset.toString());
    return request<Transaction[]>(`/transactions?${searchParams.toString()}`);
  },

  // Bilder von Produkten und Kategorien
  getImage: (kind: ImageKind, id: number) => request<ProductImageInfo>(`/${kind}/${id}/image`),
  uploadImage: (kind: ImageKind, id: number, file: File) =>
    request<ProductImageInfo>(`/${kind}/${id}/image`, { method: 'POST', body: file, headers: { 'Content-Type': file.type || 'image/jpeg' } }),
  reprocessImage: (kind: ImageKind, id: number) => request<ProductImageInfo>(`/${kind}/${id}/image/reprocess`, { method: 'POST' }),
  setImageVariant: (kind: ImageKind, id: number, variant: ProductImageVariant) =>
    request<ProductImageInfo>(`/${kind}/${id}/image`, { method: 'PATCH', body: JSON.stringify({ variant }) }),
  deleteImage: (kind: ImageKind, id: number) => request<{ success: boolean }>(`/${kind}/${id}/image`, { method: 'DELETE' }),

  // Kategorien
  getCategories: () => request<Category[]>('/categories'),
  createCategory: (data: { name: string; sortOrder?: number; defaults?: Partial<import('@/lib/pricing').CategoryDefaults> }) =>
    request<Category>('/categories', { method: 'POST', body: JSON.stringify(data) }),
  updateCategory: (id: number, data: { name?: string; sortOrder?: number; defaults?: Partial<import('@/lib/pricing').CategoryDefaults> }) =>
    request<Category>(`/categories/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteCategory: (id: number) => request<{ success: boolean }>(`/categories/${id}`, { method: 'DELETE' }),

  // Allgemein
  getGeneralSettings: () => request<GeneralSettings>('/settings/general'),
  // Sortiment als Datei (Kategorien, Produkte, Bilder, Einstellungen); Import nur in ein leeres Sortiment
  importSortiment: (fileText: string, overwrite: boolean) =>
    request<{ added: number; restored: number; updated: number; unchanged: number; settings: boolean }>(
      `/sortiment/import${overwrite ? '?overwrite=1' : ''}`, { method: 'POST', body: fileText }),
  updateGeneralSettings: (data: GeneralSettings) =>
    request<GeneralSettings>('/settings/general', { method: 'PUT', body: JSON.stringify(data) }),

  // Zahlungsaufforderung
  getReminderSettings: () => request<ReminderSettings>('/settings/reminders'),
  updateReminderSettings: (data: ReminderSettings) =>
    request<ReminderSettings>('/settings/reminders', { method: 'PUT', body: JSON.stringify(data) }),
  sendReminders: (customerId?: number) =>
    request<ReminderResult>('/reminders/send', { method: 'POST', body: JSON.stringify(customerId ? { customerId } : {}) }),
  getReminders: () => request<PaymentReminder[]>('/reminders?limit=100'),

  // Texte am Tablet
  getTabletTexts: () => request<TabletTexts>('/settings/tablet-texts'),
  updateTabletTexts: (data: TabletTexts) =>
    request<TabletTexts>('/settings/tablet-texts', { method: 'PUT', body: JSON.stringify(data) }),

  // Devices
  getDevices: () => request<Device[]>('/devices'),
  /** Neueste App-Version zum Herunterladen; version null = keine bekannt. */
  getAppRelease: () => request<{ version: string | null; url: string | null; publishedAt: string | null }>('/app-release'),

  // Der Schlüssel kommt nur in dieser Antwort, der Server speichert ihn nicht.
  createDevice: (name: string) =>
    request<{ device: Device; apiKey: string }>('/devices', {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),

  deleteDevice: (id: number) => request<{ success: boolean }>(`/devices/${id}`, { method: 'DELETE' }),
  rotateDeviceKey: (id: number) => request<{ device: Device; apiKey: string }>(`/devices/${id}/rotate-key`, { method: 'POST' }),
  addManualSale: (data: { employeeId: number; soldAt: number; note?: string; clientId: string; items: Array<{ productId: number; quantity: number; priceCents?: number }> }) =>
    booking<{ success: boolean; count: number; totalCents: number; newBalanceCents: number }>('/transactions/manual', data),
  cancelTransaction: (id: number) =>
    request<{ success: boolean; newBalanceCents: number }>(`/transactions/${id}/cancel`, { method: 'POST' }),
  updateDevice: (id: number, data: { name?: string; isActive?: boolean; cardArrow?: CardArrow }) =>
    request<Device>(`/devices/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  // Einkäufe
  getPurchases: (params?: { productId?: number; limit?: number }) =>
    request<Purchase[]>(`/purchases?limit=${params?.limit ?? 200}${params?.productId ? `&product_id=${params.productId}` : ''}`),
  createPurchase: (data: {
    purchasedAt?: number; supplier?: string | null; note?: string | null; target: 'storage' | 'shelf'; clientId: string;
    items: Array<{ productId: number; quantity: number; unitCostCents?: number; totalCents?: number }>;
  }) => booking<{ purchase: Purchase; warnings: PurchaseWarning[] }>('/purchases', data),
  deletePurchase: (id: number) => request<{ success: boolean }>(`/purchases/${id}`, { method: 'DELETE' }),
  setDiscontinued: (id: number, discontinued: boolean) =>
    request<Product>(`/products/${id}/discontinued`, { method: 'PUT', body: JSON.stringify({ discontinued }) }),
  getProductCosts: (id: number) => request<CostLogEntry[]>(`/products/${id}/costs`),

  // Lager und Inventur
  getInventory: () => request<InventoryItem[]>('/inventory'),
  countInventory: (items: Array<{ productId: number; shelf: number; storage: number }>, note?: string) =>
    request<{ success: boolean }>('/inventory/count', { method: 'POST', body: JSON.stringify({ items, note: note || null }) }),
  setStockSettings: (id: number, data: { stockMin?: number | null; tracked?: boolean }) =>
    request<Product>(`/inventory/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  restock: (id: number, quantity: number) =>
    request<Product>(`/inventory/${id}/restock`, { method: 'POST', body: JSON.stringify({ quantity }) }),
  getMovements: (id: number) => request<StockMovement[]>(`/inventory/${id}/movements`),
  getPricingDefaults: () => request<import('@/lib/pricing').PricingDefaults>('/settings/pricing-defaults'),
  updatePricingDefaults: (data: import('@/lib/pricing').PricingDefaults) =>
    request<import('@/lib/pricing').PricingDefaults & { repriced: number }>('/settings/pricing-defaults', { method: 'PUT', body: JSON.stringify(data) }),
  getInventorySettings: () => request<InventorySettings>('/settings/inventory'),
  updateInventorySettings: (data: InventorySettings) =>
    request<InventorySettings>('/settings/inventory', { method: 'PUT', body: JSON.stringify(data) }),

  // Sync Logs
  getSyncLogs: (params?: { device_id?: number; limit?: number; offset?: number }) => {
    const searchParams = new URLSearchParams();
    if (params?.device_id) searchParams.set('device_id', params.device_id.toString());
    if (params?.limit) searchParams.set('limit', params.limit.toString());
    if (params?.offset) searchParams.set('offset', params.offset.toString());
    return request<SyncLog[]>(`/sync-logs?${searchParams.toString()}`);
  },
};

export { ApiError };