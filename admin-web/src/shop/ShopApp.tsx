// Kundenseite: Guthaben, Einkaufen wie am Tablet, letzte Buchungen. Fürs Handy gebaut.
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import pokal from './pokal.png'; // Bestseller-Symbol (JJOSHTECH)
import { Navigate, Route, Routes, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Compass, Crown, Flame, Gem, Hand, Heart, History, KeyRound, LogOut, PartyPopper, Settings, ShoppingBag, Sunrise, Trophy, Wallet, X } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { cn, formatCurrency, formatDate } from '@/lib/utils';
import { ShopError, shopApi, UNAUTHORIZED_EVENT, type Achievement, type Customer, type ShopProduct } from './api';
import { useCartSeconds, useKioskName, useSoldOutPlacement } from '@/lib/kioskName';
import { generateClientId } from '@/lib/utils';

const uuid = generateClientId;

export function ShopApp() {
  const [customer, setCustomer] = useState<Customer | null | undefined>(undefined);
  const [offline, setOffline] = useState(false);
  const queryClient = useQueryClient();

  const load = useCallback(() => {
    shopApi.status().then(
      (s) => { setCustomer(s.customer); setOffline(false); },
      () => setOffline(true)
    );
  }, []);

  useEffect(() => {
    load();
    const onUnauthorized = () => { queryClient.clear(); setCustomer(null); };
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, [load, queryClient]);

  const logout = async () => {
    await shopApi.logout().catch(() => undefined);
    queryClient.clear();
    setCustomer(null);
  };

  if (customer === undefined) {
    return <Center>{offline ? 'Der Kiosk-Server ist gerade nicht erreichbar.' : 'Lade …'}</Center>;
  }
  return (
    <Routes>
      <Route path="/passwort" element={<SetPasswordPage onDone={setCustomer} />} />
      <Route path="/" element={customer ? <Home customer={customer} onLogout={logout} /> : <LoginPage onLogin={setCustomer} />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

function Center({ children }: { children: ReactNode }) {
  return <div className="min-h-screen flex items-center justify-center p-6 text-center text-kiosk-on-surface-variant">{children}</div>;
}

function Brand({ small = false }: { small?: boolean }) {
  const kioskName = useKioskName();
  return (
    <div className="flex items-center gap-3">
      <img src="/favicon.svg" alt="" className={small ? 'w-9 h-9' : 'w-14 h-14'} />
      <span className={cn('font-bold text-white truncate', small ? 'text-lg' : 'text-2xl')}>{kioskName}</span>
    </div>
  );
}

// Oben rechts auf jeder Seite: zur Verwaltung (eigene Anmeldung, nur für Admins).
function AdminLink() {
  return (
    <a
      href="/admin/"
      className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm text-kiosk-on-surface-variant hover:text-white hover:bg-kiosk-surface-variant"
      title="Zur Verwaltung (Admin-Anmeldung)"
    >
      <Settings className="w-4 h-4" />
      <span className="hidden sm:inline">Verwaltung</span>
    </a>
  );
}

function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('rounded-2xl bg-kiosk-surface border border-kiosk-surface-variant p-5', className)}>{children}</div>;
}

// ===== Anmeldung =====
function LoginPage({ onLogin }: { onLogin: (c: Customer) => void }) {
  const [mode, setMode] = useState<'login' | 'link'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      if (mode === 'login') onLogin((await shopApi.login(email.trim(), password)).customer);
      else setInfo((await shopApi.requestLink(email.trim())).message);
    } catch (err) {
      setError((err as Error).message);
      setPassword('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen flex flex-col items-center justify-center p-5 gap-6">
      <div className="fixed top-3 right-3"><AdminLink /></div>
      <Brand />
      <Panel className="w-full max-w-sm">
        <form onSubmit={submit} className="space-y-4">
          <h1 className="text-xl font-semibold text-white">{mode === 'login' ? 'Anmelden' : 'Anmeldelink anfordern'}</h1>
          {mode === 'link' && (
            <p className="text-sm text-kiosk-on-surface-variant">
              Zum ersten Mal hier oder Passwort vergessen? Gib die E-Mail-Adresse deines Kontos ein. Du bekommst
              einen Link, über den du dein Passwort festlegst.
            </p>
          )}
          <Input label="E-Mail" type="email" autoComplete="email" inputMode="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
          {mode === 'login' && (
            <Input label="Passwort" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          )}
          {error && <p className="text-sm text-red-400" role="alert">{error}</p>}
          {info && <p className="text-sm text-green-400" role="status">{info}</p>}
          <Button type="submit" loading={busy} disabled={!email.trim() || (mode === 'login' && !password)} className="w-full">
            {mode === 'login' ? 'Anmelden' : 'Link schicken'}
          </Button>
        </form>
        <button
          type="button"
          onClick={() => { setMode(mode === 'login' ? 'link' : 'login'); setError(null); setInfo(null); }}
          className="mt-4 w-full text-center text-sm text-kiosk-secondary hover:underline"
        >
          {mode === 'login' ? 'Zum ersten Mal hier oder Passwort vergessen?' : 'Zurück zur Anmeldung'}
        </button>
      </Panel>
    </div>
  );
}

// ===== Passwort festlegen (Seite hinter dem Link aus der Mail) =====
function SetPasswordPage({ onDone }: { onDone: (c: Customer) => void }) {
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const navigate = useNavigate();
  const link = useQuery({ queryKey: ['link', token], queryFn: () => shopApi.checkLink(token), enabled: !!token, retry: false });
  const [pw, setPw] = useState('');
  const [repeat, setRepeat] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (pw !== repeat) return setError('Die Passwörter stimmen nicht überein.');
    setBusy(true);
    setError(null);
    try {
      onDone((await shopApi.setPassword(token, pw)).customer);
      navigate('/', { replace: true });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen flex flex-col items-center justify-center p-5 gap-6">
      <Brand />
      <Panel className="w-full max-w-sm">
        {!token || link.isError ? (
          <div className="space-y-4">
            <p className="text-white">Der Link ist abgelaufen oder wurde schon benutzt.</p>
            <Button className="w-full" onClick={() => navigate('/', { replace: true })}>Neuen Link anfordern</Button>
          </div>
        ) : link.isLoading ? (
          <p className="text-kiosk-on-surface-variant">Prüfe den Link …</p>
        ) : (
          <form onSubmit={submit} className="space-y-4">
            <h1 className="text-xl font-semibold text-white">Hallo {link.data!.name.split(' ')[0]}</h1>
            <p className="text-sm text-kiosk-on-surface-variant">
              {link.data!.hasPassword ? 'Lege ein neues Passwort fest.' : 'Lege dein Passwort fest. Damit meldest du dich künftig an.'}
            </p>
            <Input label="Passwort (mind. 10 Zeichen)" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus />
            <Input label="Passwort wiederholen" type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} />
            {error && <p className="text-sm text-red-400" role="alert">{error}</p>}
            <Button type="submit" loading={busy} disabled={pw.length < 10 || !repeat} className="w-full">Speichern und anmelden</Button>
          </form>
        )}
      </Panel>
    </div>
  );
}

// ===== Angemeldet =====
function Home({ customer, onLogout }: { customer: Customer; onLogout: () => void }) {
  const queryClient = useQueryClient();
  const me = useQuery({ queryKey: ['me'], queryFn: shopApi.me, initialData: customer, refetchInterval: 60_000 });
  const products = useQuery({ queryKey: ['products'], queryFn: shopApi.products });
  const categories = useQuery({ queryKey: ['categories'], queryFn: shopApi.categories });
  // Produkte nach Kategorie in deren Reihenfolge; ohne Kategorie zuletzt unter „Sonstiges“.
  const soldOutPlacement = useSoldOutPlacement();
  const groups = (() => {
    // Ausverkaufte: wie sortiert, zuerst, zuletzt (je Gruppe) oder ganz ausgeblendet
    const all = products.data ?? [];
    const list = soldOutPlacement === 'hide' ? all.filter((p) => !p.soldOut) : all;
    const arrange = <T extends { soldOut?: boolean }>(items: T[]): T[] =>
      soldOutPlacement === 'start' ? [...items.filter((p) => p.soldOut), ...items.filter((p) => !p.soldOut)]
      : soldOutPlacement === 'end' ? [...items.filter((p) => !p.soldOut), ...items.filter((p) => p.soldOut)]
      : items;
    const cats = categories.data ?? [];
    // Kurzwahl: zuletzt gekaufte Produkte zuerst (vom Server, alle Wege)
    const recentIds = (me.data ?? customer).recentProductIds ?? [];
    const recent = recentIds.map((id) => list.find((p) => p.id === id)).filter((p): p is ShopProduct => !!p);
    // Bestseller: meistverkauft der letzten 30 Tage über alle Kunden
    const bestIds = (me.data ?? customer).bestsellerProductIds ?? [];
    const best = bestIds.map((id) => list.find((p) => p.id === id)).filter((p): p is ShopProduct => !!p);
    const head = [
      ...(recent.length ? [{ key: 'zuletzt', name: 'Zuletzt gekauft' as string | null, imageUrl: null as string | null, items: recent }] : []),
      ...(best.length ? [{ key: 'bestseller', name: 'Bestseller' as string | null, imageUrl: pokal as string | null, items: best }] : []),
    ];
    if (cats.length === 0) return [...head, { key: 'alle', name: (head.length ? 'Alle Produkte' : null) as string | null, imageUrl: null as string | null, items: arrange(list) }];
    const out = cats.map((c) => ({ key: String(c.id), name: c.name as string | null, imageUrl: c.imageUrl, items: arrange(list.filter((p) => p.categoryId === c.id)) }));
    out.push({ key: 'sonst', name: 'Sonstiges', imageUrl: null, items: arrange(list.filter((p) => !p.categoryId || !cats.some((c) => c.id === p.categoryId))) });
    return [...head, ...out.filter((g) => g.items.length > 0)];
  })();
  const txs = useQuery({ queryKey: ['transactions'], queryFn: shopApi.transactions });
  const [done, setDone] = useState<string | null>(null);
  const [account, setAccount] = useState(false);

  // Warenkorb: Antippen legt hinein; „Kaufen“ oder der Countdown schließt ihn ab.
  const cartSeconds = useCartSeconds();
  const [cart, setCart] = useState<{ product: ShopProduct; quantity: number }[]>([]);
  const [cartId, setCartId] = useState(uuid);
  const [left, setLeft] = useState<number | null>(null);
  const changeCart = (fn: (c: typeof cart) => typeof cart) => {
    setCart((c) => fn(c).filter((x) => x.quantity > 0));
    setLeft(cartSeconds > 0 ? cartSeconds : null); // jede Änderung startet den Countdown neu
  };
  const add = (p: ShopProduct) =>
    changeCart((c) => (c.some((x) => x.product.id === p.id) ? c.map((x) => (x.product.id === p.id ? { ...x, quantity: x.quantity + 1 } : x)) : [...c, { product: p, quantity: 1 }]));
  const cartTotal = cart.reduce((sum, x) => sum + x.product.priceCents * x.quantity, 0);

  const buy = useMutation({
    mutationFn: () => shopApi.checkout(cartId, cart.map((x) => ({ productId: x.product.id, quantity: x.quantity }))),
    onSuccess: (c) => {
      queryClient.setQueryData(['me'], c);
      queryClient.invalidateQueries({ queryKey: ['transactions'] });
      const count = cart.reduce((n, x) => n + x.quantity, 0);
      setDone(count === 1 ? `${cart[0].product.name} gekauft` : `${count} Produkte gekauft`);
      setTimeout(() => setDone(null), 3000);
      setCart([]);
      setCartId(uuid());
      setLeft(null);
    },
    // Keine Verbindung oder Serverfehler (z. B. Datenbank startet neu): selbst noch dreimal versuchen (1, 2, 4 s).
    // Gleiche cartId, der Server zählt Wiederholungen nur einmal. Ablehnungen (4xx) nicht wiederholen.
    retry: (n, err) => n < 3 && err instanceof ShopError && (err.status === 0 || err.status >= 500),
    retryDelay: (n) => 1000 * 2 ** n,
    onError: () => setLeft(null), // danach nicht endlos weiter; Warenkorb und cartId bleiben, „Kaufen“ versucht es erneut
  });

  // Countdown: jede Sekunde runter, bei 0 kaufen
  useEffect(() => {
    if (left === null || cart.length === 0 || buy.isPending) return;
    if (left <= 0) { buy.mutate(); return; }
    const t = setTimeout(() => setLeft((x) => (x === null ? null : x - 1)), 1000);
    return () => clearTimeout(t);
  }, [left, cart.length, buy.isPending]);

  const balance = me.data?.balanceCents ?? customer.balanceCents;

  return (
    <div className={cn('min-h-screen', cart.length ? 'pb-72' : 'pb-10')}>
      <header className="sticky top-0 z-20 bg-kiosk-background/90 backdrop-blur border-b border-kiosk-surface-variant">
        <div className="mx-auto max-w-2xl px-4 h-16 flex items-center justify-between">
          <Brand small />
          <div className="flex items-center gap-1">
            {(me.data ?? customer).isAdmin && <AdminLink />}
            <button type="button" onClick={() => setAccount(true)} className="p-2 text-kiosk-on-surface-variant hover:text-white" aria-label="Konto">
              <KeyRound className="w-5 h-5" />
            </button>
            <button type="button" onClick={onLogout} className="p-2 text-kiosk-on-surface-variant hover:text-white" aria-label="Abmelden">
              <LogOut className="w-5 h-5" />
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-2xl px-4 pt-5 space-y-5">
        <Panel>
          <p className="text-sm text-kiosk-on-surface-variant">Hallo {customer.name.split(' ')[0]}, dein Guthaben</p>
          <p className={cn('mt-1 text-4xl font-bold', balance < 0 ? 'text-red-400' : 'text-white')}>{formatCurrency(balance)}</p>
          {balance < 0 && <p className="mt-2 text-sm text-red-300">Dein Konto ist im Minus. Bitte gleiche den Betrag aus.</p>}
          <div className="mt-4 flex items-center gap-2 text-xs text-kiosk-on-surface-variant">
            <Wallet className="w-4 h-4" />
            Aufladen bisher vor Ort; online aufladen folgt.
          </div>
        </Panel>

        <Achievements items={(me.data ?? customer).achievements ?? []} products={products.data ?? []} />

        <section>
          <h2 className="mb-3 flex items-center gap-2 text-lg font-semibold text-white"><ShoppingBag className="w-5 h-5" /> Einkaufen</h2>
          {products.isLoading ? (
            <p className="text-kiosk-on-surface-variant">Lade Produkte …</p>
          ) : (products.data ?? []).length === 0 ? (
            <p className="text-kiosk-on-surface-variant">Noch keine Produkte.</p>
          ) : (
            <div className="space-y-5">
            {groups.map((g) => (
            <div key={g.key}>
              {g.name && (
                <h3 className="mb-2 flex items-center gap-2 text-base font-semibold text-kiosk-on-surface">
                  {g.key === 'zuletzt' && <History className="h-5 w-5 text-kiosk-secondary" />}
                  {g.imageUrl && <img src={g.imageUrl} alt="" className="h-8 w-8 rounded-lg object-contain" />}
                  {g.name}
                </h3>
              )}
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {g.items.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => { buy.reset(); add(p); }}
                  className="rounded-2xl bg-kiosk-surface border border-kiosk-surface-variant p-4 text-left hover:border-kiosk-primary active:scale-[0.98] transition"
                >
                  {/* Ausverkauft: ausgegraut, aber kaufbar - vielleicht liegt doch noch eins da */}
                  <span className={p.soldOut ? 'block opacity-40' : 'block'}>
                    {p.imageUrl && (
                      <img src={p.imageUrl} alt="" loading="lazy" className="mb-3 aspect-square w-full rounded-xl object-contain" />
                    )}
                    <span className="block text-white font-medium leading-tight">{p.name}</span>
                    <span className="mt-2 block text-xl font-bold text-kiosk-primary">{formatCurrency(p.priceCents)}</span>
                  </span>
                  {p.soldOut && <span className="mt-1 block text-sm font-bold text-red-500">Ausverkauft</span>}
                </button>
              ))}
            </div>
            </div>
            ))}
            </div>
          )}
        </section>

        <section>
          <h2 className="mb-3 text-lg font-semibold text-white">Letzte Buchungen</h2>
          <Panel className="p-0 divide-y divide-kiosk-surface-variant">
            {(txs.data ?? []).length === 0 ? (
              <p className="p-5 text-kiosk-on-surface-variant">{txs.isLoading ? 'Lade …' : 'Noch keine Buchungen.'}</p>
            ) : (
              txs.data!.map((t) => (
                <div key={t.id} className="flex items-center justify-between gap-3 px-5 py-3">
                  <div className="min-w-0">
                    <p className={cn('truncate', t.cancelled ? 'text-kiosk-on-surface-variant line-through' : 'text-white')}>{t.amountCents < 0 ? 'Aufladung' : t.productName ?? 'Kauf'}</p>
                    <p className="text-xs text-kiosk-on-surface-variant">{formatDate(t.createdAt)} · {t.channel}{t.cancelled ? ' · storniert' : ''}</p>
                  </div>
                  <span className={cn('font-semibold whitespace-nowrap', t.amountCents < 0 ? 'text-green-400' : 'text-white')}>
                    {t.amountCents < 0 ? '+' : '−'}{formatCurrency(Math.abs(t.amountCents))}
                  </span>
                </div>
              ))
            )}
          </Panel>
        </section>
      </main>

      {done && (
        <div className="fixed inset-x-0 bottom-6 flex justify-center px-4 z-30" role="status">
          <div className="flex items-center gap-2 rounded-full bg-green-600 px-5 py-3 text-white shadow-lg">
            <CheckCircle2 className="w-5 h-5" /> {done}
          </div>
        </div>
      )}

      {cart.length > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-kiosk-surface-variant bg-kiosk-surface/95 backdrop-blur">
          <div className="mx-auto max-w-2xl px-4 py-3 space-y-2">
            <ul className="max-h-40 overflow-y-auto divide-y divide-kiosk-surface-variant">
              {cart.map((x) => (
                <li key={x.product.id} className="flex items-center gap-2 py-1.5">
                  <span className="flex-1 min-w-0 truncate text-white">{x.product.name}</span>
                  <button type="button" aria-label="weniger" className="h-8 w-8 rounded-full bg-kiosk-surface-variant text-white"
                    onClick={() => changeCart((c) => c.map((y) => (y.product.id === x.product.id ? { ...y, quantity: y.quantity - 1 } : y)))}>−</button>
                  <span className="w-6 text-center text-white">{x.quantity}</span>
                  <button type="button" aria-label="mehr" className="h-8 w-8 rounded-full bg-kiosk-surface-variant text-white" onClick={() => add(x.product)}>+</button>
                  <span className="w-20 text-right text-kiosk-on-surface">{formatCurrency(x.product.priceCents * x.quantity)}</span>
                  <button type="button" aria-label="entfernen" className="p-1 text-kiosk-on-surface-variant hover:text-red-400"
                    onClick={() => changeCart((c) => c.filter((y) => y.product.id !== x.product.id))}>
                    <X className="w-4 h-4" />
                  </button>
                </li>
              ))}
            </ul>
            {buy.isError && <p className="text-sm text-red-400">{(buy.error as Error).message}</p>}
            <div className="flex items-center gap-2">
              <Button variant="secondary" onClick={() => { setCart([]); setLeft(null); }}>Leeren</Button>
              <Button className="flex-1" loading={buy.isPending} onClick={() => buy.mutate()}>
                {formatCurrency(cartTotal)} kaufen{left !== null && !buy.isPending ? ` (${left} s)` : ''}
              </Button>
            </div>
            <p className="text-xs text-kiosk-on-surface-variant">Danach: {formatCurrency(balance - cartTotal)}</p>
          </div>
        </div>
      )}

      <AccountModal open={account} onClose={() => setAccount(false)} customer={me.data ?? customer} />
    </div>
  );
}

const ACHIEVEMENT_ICON: Record<Achievement['kind'], typeof Crown> = {
  top_product: Crown, loyal: Heart, streak_day: Flame, streak_week: Flame, streak_month: Flame, streak_year: Flame,
  welcome_back: Hand, rich_month: Gem, explorer: Compass, early_bird: Sunrise, milestone: PartyPopper,
};

/** Erfolge: Spitzenreiter mit Krone auf dem Produktbild, ohne Bild mit dem Produktnamen. */
function Achievements({ items, products }: { items: Achievement[]; products: ShopProduct[] }) {
  if (items.length === 0) return null;
  return (
    <section>
      <h2 className="mb-3 flex items-center gap-2 text-lg font-semibold text-white"><Trophy className="w-5 h-5" /> Deine Erfolge</h2>
      <ul className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        {items.map((a) => {
          const Icon = ACHIEVEMENT_ICON[a.kind] ?? Trophy;
          const product = a.productId != null ? products.find((p) => p.id === a.productId) : undefined;
          return (
            <li key={a.key} className="flex items-center gap-3 rounded-xl bg-kiosk-surface p-3">
              {a.kind === 'top_product' && product?.imageUrl ? (
                <span className="relative shrink-0">
                  <img src={product.imageUrl} alt={product.name} className="h-12 w-12 rounded-lg object-cover" />
                  <Crown className="absolute -top-3 -right-2 h-6 w-6 text-yellow-400 drop-shadow" aria-hidden />
                </span>
              ) : (
                <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-kiosk-surface-variant">
                  <Icon className="h-6 w-6 text-yellow-400" aria-hidden />
                </span>
              )}
              <span className="min-w-0">
                <span className="block font-semibold text-white truncate">{a.title}</span>
                <span className="block text-sm text-kiosk-on-surface-variant">{a.detail}</span>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function AccountModal({ open, onClose, customer }: { open: boolean; onClose: () => void; customer: Customer }) {
  const [form, setForm] = useState({ current: '', next: '', repeat: '' });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (form.next !== form.repeat) return setMsg({ ok: false, text: 'Die neuen Passwörter stimmen nicht überein.' });
    setBusy(true);
    try {
      await shopApi.changePassword(form.current, form.next);
      setForm({ current: '', next: '', repeat: '' });
      setMsg({ ok: true, text: 'Passwort geändert.' });
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal isOpen={open} onClose={onClose} title="Dein Konto" size="sm">
      <div className="space-y-4">
        <div className="text-sm text-kiosk-on-surface-variant space-y-1">
          <p><span className="text-white">{customer.name}</span></p>
          <p>{customer.email}</p>
          <p>{customer.cardCount === 1 ? '1 Karte verbunden' : `${customer.cardCount} Karten verbunden`} · PIN am Tablet {customer.hasPin ? 'gesetzt' : 'nicht gesetzt'}</p>
        </div>
        <form onSubmit={submit} className="space-y-3 border-t border-kiosk-surface-variant pt-4">
          <p className="font-medium text-white">Passwort ändern</p>
          <Input label="Bisheriges Passwort" type="password" autoComplete="current-password" value={form.current} onChange={(e) => setForm({ ...form, current: e.target.value })} />
          <Input label="Neues Passwort (mind. 10 Zeichen)" type="password" autoComplete="new-password" value={form.next} onChange={(e) => setForm({ ...form, next: e.target.value })} />
          <Input label="Wiederholen" type="password" autoComplete="new-password" value={form.repeat} onChange={(e) => setForm({ ...form, repeat: e.target.value })} />
          {msg && <p className={cn('text-sm', msg.ok ? 'text-green-400' : 'text-red-400')}>{msg.text}</p>}
          <Button type="submit" loading={busy} disabled={!form.current || form.next.length < 10} className="w-full">Passwort ändern</Button>
        </form>
      </div>
    </Modal>
  );
}
