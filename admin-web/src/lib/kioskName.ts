// Name des Kiosks (Einstellungen → Allgemein), öffentlich unter /api/info; setzt auch den Seitentitel.
import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';

export const KIOSK_NAME_KEY = ['kioskName'];

async function fetchKioskName(): Promise<string> {
  const res = await fetch('/api/info', { credentials: 'same-origin' });
  if (!res.ok) return 'Kiosk';
  const body = (await res.json()) as { kioskName?: string };
  return body.kioskName || 'Kiosk';
}

/** Wo ausverkaufte Produkte erscheinen (inline/start/end/hide). */
export function useSoldOutPlacement(): 'inline' | 'start' | 'end' | 'hide' {
  const { data } = useQuery({
    queryKey: ['info'],
    queryFn: async () => ((await (await fetch('/api/info', { credentials: 'same-origin' })).json()) as { soldOutPlacement?: 'inline' | 'start' | 'end' | 'hide' }),
    staleTime: 60_000,
  });
  return data?.soldOutPlacement ?? 'inline';
}

/** Sekunden bis zum automatischen Kauf des Warenkorbs (0 = nie). */
export function useCartSeconds(): number {
  const { data } = useQuery({
    queryKey: ['info'],
    queryFn: async () => ((await (await fetch('/api/info', { credentials: 'same-origin' })).json()) as { cartSeconds?: number }),
    staleTime: 60_000,
  });
  return data?.cartSeconds ?? 10;
}

export function useKioskName(titleSuffix?: string): string {
  const { data } = useQuery({ queryKey: KIOSK_NAME_KEY, queryFn: fetchKioskName, staleTime: 5 * 60_000 });
  const name = data ?? 'Kiosk';
  useEffect(() => {
    document.title = titleSuffix ? `${name} – ${titleSuffix}` : name;
  }, [name, titleSuffix]);
  return name;
}
