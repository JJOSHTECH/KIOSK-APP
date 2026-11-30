// Angemeldeter Admin für die ganze Oberfläche.
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, UNAUTHORIZED_EVENT } from '@/lib/api';
import type { AdminUser, AuthStatus } from '@/types';

interface AuthState {
  status: AuthStatus | null;
  error: string | null;
  setUser: (user: AdminUser) => void;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const queryClient = useQueryClient();

  const load = useCallback(() => {
    api.authStatus().then(
      (s) => { setStatus(s); setError(null); },
      () => setError('Server nicht erreichbar.')
    );
  }, []);

  useEffect(() => {
    load();
    // Sitzung abgelaufen oder Konto deaktiviert: zurück zur Anmeldung, Daten verwerfen.
    const onUnauthorized = () => {
      queryClient.clear();
      setStatus((s) => (s ? { ...s, user: null } : s));
    };
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, [load, queryClient]);

  const setUser = useCallback((user: AdminUser) => setStatus({ setupRequired: false, user }), []);
  const logout = useCallback(async () => {
    await api.logout().catch(() => undefined);
    queryClient.clear();
    setStatus((s) => (s ? { ...s, user: null } : s));
  }, [queryClient]);

  return <AuthContext.Provider value={{ status, error, setUser, logout }}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth ausserhalb von AuthProvider');
  return ctx;
}
