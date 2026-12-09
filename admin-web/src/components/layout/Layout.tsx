// ===== Layout Components =====

import { Component, useEffect, useState, type ReactNode } from 'react';
import { Outlet, NavLink, useLocation } from 'react-router-dom';
import { cn } from '@/lib/utils';
import { useAuth } from '@/lib/auth';
import { useKioskName } from '@/lib/kioskName';
import { SicherungHinweis } from '@/components/SicherungCard';
import {
  LayoutDashboard,
  Users,
  Package,
  Receipt,
  Settings,
  BarChart3,
  LogOut,
  Menu,
  Store,
  Tablet,
  X,
  ShoppingCart,
  Boxes,
} from 'lucide-react';

const navigation = [
  { name: 'Dashboard', href: '/', icon: LayoutDashboard },
  { name: 'Kunden', href: '/customers', icon: Users },
  { name: 'Produkte', href: '/products', icon: Package },
  { name: 'Einkäufe', href: '/purchases', icon: ShoppingCart },
  { name: 'Lager', href: '/inventory', icon: Boxes },
  { name: 'Transaktionen', href: '/transactions', icon: Receipt },
  { name: 'Auswertungen', href: '/analytics', icon: BarChart3 },
  { name: 'Geräte', href: '/devices', icon: Tablet },
  { name: 'Einstellungen', href: '/settings', icon: Settings },
];

// Ab lg fest am Rand, darunter eine Schublade, die über das Menü-Symbol aufgeht.
export function Sidebar({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { status, logout } = useAuth();
  const user = status?.user;
  const kioskName = useKioskName('Verwaltung');
  return (
    <>
      <div
        className={cn(
          'fixed inset-0 z-40 bg-black/60 transition-opacity lg:hidden',
          open ? 'opacity-100' : 'pointer-events-none opacity-0'
        )}
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        className={cn(
          'fixed inset-y-0 left-0 z-50 w-64 max-w-[80vw] bg-kiosk-surface border-r border-kiosk-surface-variant flex flex-col',
          'transition-transform duration-200 lg:translate-x-0',
          open ? 'translate-x-0' : '-translate-x-full'
        )}
      >
        <div className="flex items-center justify-between h-16 px-6 border-b border-kiosk-surface-variant">
          <h1 className="flex items-center gap-2 text-xl font-bold text-kiosk-primary">
            <img src="/favicon.svg" alt="" className="w-8 h-8" />
            <span className="truncate">{kioskName}</span>
          </h1>
          <button
            type="button"
            onClick={onClose}
            className="lg:hidden p-2 -mr-2 text-kiosk-on-surface-variant hover:text-white"
            aria-label="Menü schließen"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        <nav className="flex-1 px-4 py-4 space-y-1 overflow-y-auto">
          {navigation.map((item) => (
            <NavLink
              key={item.name}
              to={item.href}
              end={item.href === '/'}
              className={({ isActive }) => cn(
                'flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-all',
                isActive
                  ? 'bg-kiosk-primary/20 text-kiosk-primary'
                  : 'text-kiosk-on-surface-variant hover:text-white hover:bg-kiosk-surface-variant'
              )}
            >
              <item.icon className="w-5 h-5 flex-shrink-0" aria-hidden="true" />
              {item.name}
            </NavLink>
          ))}
        </nav>
        <div className="p-4 border-t border-kiosk-surface-variant space-y-2">
          {user && (
            <p className="px-3 text-xs text-kiosk-on-surface-variant truncate" title={user.username}>
              Angemeldet als <span className="text-white">{user.displayName || user.username}</span>
            </p>
          )}
          <button
            type="button"
            onClick={() => void logout()}
            className="flex w-full items-center gap-3 px-3 py-2.5 rounded-lg text-sm text-kiosk-on-surface-variant hover:text-white hover:bg-kiosk-surface-variant"
          >
            <LogOut className="w-5 h-5" aria-hidden="true" />
            Abmelden
          </button>
        </div>
      </aside>
    </>
  );
}

export function Header({ onMenu }: { onMenu: () => void }) {
  return (
    <header className="sticky top-0 z-30 h-16 bg-kiosk-surface/80 backdrop-blur-sm border-b border-kiosk-surface-variant">
      <div className="h-full px-4 sm:px-6 flex items-center gap-3">
        <button
          type="button"
          onClick={onMenu}
          className="lg:hidden p-2 -ml-2 text-kiosk-on-surface-variant hover:text-white"
          aria-label="Menü öffnen"
        >
          <Menu className="w-6 h-6" />
        </button>
        <h2 className="text-lg font-semibold text-white truncate">Verwaltung</h2>
        <a
          href="/"
          className="ml-auto inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm text-kiosk-on-surface-variant hover:text-white hover:bg-kiosk-surface-variant"
          title="Zur Kundenseite"
        >
          <Store className="w-4 h-4" />
          <span className="hidden sm:inline">Kundenseite</span>
        </a>
      </div>
    </header>
  );
}

// Ein Fehler in einer Seite zeigt eine Meldung, statt die ganze Oberfläche zu leeren.
class PageErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-6 text-sm">
        <p className="font-semibold text-red-300">Diese Seite ist auf einen Fehler gestoßen.</p>
        <p className="mt-1 text-kiosk-on-surface-variant break-words">{this.state.error.message}</p>
        <button
          type="button"
          onClick={() => this.setState({ error: null })}
          className="mt-4 rounded-lg bg-kiosk-surface-variant px-3 py-2 text-white hover:bg-kiosk-primary/30"
        >
          Erneut versuchen
        </button>
      </div>
    );
  }
}

export function MainLayout() {
  const [menuOpen, setMenuOpen] = useState(false);
  const location = useLocation();

  // Nach dem Wechsel der Seite die Schublade wieder schließen.
  useEffect(() => setMenuOpen(false), [location.pathname]);

  return (
    <div className="min-h-screen bg-kiosk-background">
      <Sidebar open={menuOpen} onClose={() => setMenuOpen(false)} />
      <div className="lg:pl-64 flex flex-col min-h-screen min-w-0">
        <Header onMenu={() => setMenuOpen(true)} />
        <main className="flex-1 p-4 sm:p-6 lg:p-8 min-w-0 overflow-x-hidden">
          <SicherungHinweis />
          <PageErrorBoundary key={location.pathname}>
            <Outlet />
          </PageErrorBoundary>
        </main>
      </div>
    </div>
  );
}
